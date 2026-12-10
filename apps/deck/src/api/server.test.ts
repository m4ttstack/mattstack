import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';

import { brand } from '@mattstack/brand/names';
import { commit, gitRepo } from '../../test/git-fixture.ts';

const dir = mkdtempSync(join(tmpdir(), 'local-api-'));
process.env.LOCAL_REGISTRY_PATH = join(dir, 'registry.json');
process.env.LOCAL_STATE_DIR = dir;
process.env.LOCAL_APPS_ROUTES_PATH = join(dir, 'routes.json');
// managed/reresolve reads installed plists back off disk; point it at a
// throwaway dir so the diff never sees (or writes near) real launchd agents.
process.env.LOCAL_AGENTS_DIR = join(dir, 'agents-not-present');
process.env.LOCAL_APPS_SETTINGS_PATH = join(dir, 'settings.json');
process.env.LOCAL_PLATFORM_SETTINGS_PATH = join(dir, 'platform.json');
process.env.LOCAL_LAUNCHCTL_PIDS = ''; // fixture plists carry real labels; never read the machine's launchctl
// deck.platform reads through rt-client, which resolves HOME at call time (not overridable
// via a LOCAL_*_PATH var) -- must be faked here too, or this test touches the real ~/.mattstack.
process.env.HOME = dir;
writeFileSync(process.env.LOCAL_APPS_ROUTES_PATH, '[]');

const { startApi } = await import('./server.ts');
const { FakeServiceManager } = await import('../services/fake.ts');
const { FakeEdgeProxy } = await import('../edge/portless.ts');
const { FakeTunnelDriver } = await import('../edge/tunnel.ts');
const { FakeCfDns } = await import('../../test/fixture/remote.ts');
const { reloadRegistry, getRecord, putRecord, deleteRecord } =
  await import('../registry/records.ts');
const { reloadPlatformSettings } = await import('./platform-settings.ts');
const { setLive, clearLive, setPublished } =
  await import('../../core/settings.ts');

const PORT = 18917;
let server: ReturnType<typeof startApi>;
let manager: InstanceType<typeof FakeServiceManager>;
let edge: InstanceType<typeof FakeEdgeProxy>;

const DOMAIN_PORT = 18919;
let domainServer: ReturnType<typeof startApi>;
let domainCfDir: string;

// A third server whose Cloudflare Access driver is a canned success, so the
// happy path (sync, then persist, then read it back on a row) can be asserted
// end to end. The other two servers have no accessFetch, which is what makes
// every sign-in gate on them fail.
const CF_PORT = 18921;
let cfServer: ReturnType<typeof startApi>;
const cfCalls: { method: string; url: string }[] = [];
const cannedAccessFetch = (async (
  url: string | URL | Request,
  init?: RequestInit
) => {
  const u = String(url);
  const method = init?.method ?? 'GET';
  cfCalls.push({ method, url: u });
  if (method === 'GET' && u.endsWith('/access/apps'))
    return Response.json({ success: true, result: [] });
  if (method === 'POST' && u.endsWith('/access/apps')) {
    return Response.json({ success: true, result: { id: 'app-1' } });
  }
  return Response.json({ success: true, result: { id: 'pol-1' } });
}) as typeof fetch;

// A dev-gated server: devMode: () => true unlocks the action-command routes,
// which a test process (never inside mattstack-dev.app) would otherwise refuse.
const DEV_PORT = 18923;
let devServer: ReturnType<typeof startApi>;

beforeAll(() => {
  manager = new FakeServiceManager();
  edge = new FakeEdgeProxy();
  server = startApi({
    manager,
    edge,
    port: PORT,
    canaryPort: PORT + 1,
    freshness: () => 'unknown',
    autoHeal: () => null,
    onRouteWrite: () => {},
    tunnel: new FakeTunnelDriver(),
    devMode: () => false,
  });

  devServer = startApi({
    manager: new FakeServiceManager(),
    edge: new FakeEdgeProxy(),
    port: DEV_PORT,
    canaryPort: DEV_PORT + 1,
    freshness: () => 'unknown',
    autoHeal: () => null,
    onRouteWrite: () => {},
    tunnel: new FakeTunnelDriver(),
    devMode: () => true,
  });

  domainCfDir = mkdtempSync(join(tmpdir(), 'local-cfdir-'));
  domainServer = startApi({
    manager: new FakeServiceManager(),
    edge: new FakeEdgeProxy(),
    port: DOMAIN_PORT,
    canaryPort: DOMAIN_PORT + 1,
    freshness: () => 'unknown',
    autoHeal: () => null,
    onRouteWrite: () => {},
    tunnel: new FakeTunnelDriver(domainCfDir),
    cloudflaredDir: domainCfDir,
    dns: new FakeCfDns(),
    resolveCloudflared: () => '/opt/homebrew/bin/cloudflared',
  });

  cfServer = startApi({
    manager: new FakeServiceManager(),
    edge: new FakeEdgeProxy(),
    port: CF_PORT,
    canaryPort: CF_PORT + 1,
    freshness: () => 'unknown',
    autoHeal: () => null,
    onRouteWrite: () => {},
    tunnel: new FakeTunnelDriver(),
    accessFetch: cannedAccessFetch,
    // Stands in for the rt daemon: CF creds now come from secrets:read, not
    // a PUT to /api/v1/settings.
    deckSecrets: {
      readApiToken: () => 'tok',
      post: async () => ({
        ok: true,
        data: { cfApiToken: 'cf-tok', cfZoneId: 'z1' },
      }),
    },
  });
});
afterAll(() => {
  server.stop(true);
  domainServer.stop(true);
  cfServer.stop(true);
  devServer.stop(true);
  rmSync(dir, { recursive: true, force: true });
  rmSync(domainCfDir, { recursive: true, force: true });
});
beforeEach(() => {
  rmSync(process.env.LOCAL_REGISTRY_PATH!, { force: true });
  reloadRegistry();
  rmSync(process.env.LOCAL_PLATFORM_SETTINGS_PATH!, { force: true });
  // A fresh HOME per test, not just per file: deck.platform's migrated fields
  // now live in the machine settings STORE (~/.mattstack), which the file
  // reset above never touches — without this, one test's setSetting leaks
  // into every later test in this file.
  process.env.HOME = mkdtempSync(join(tmpdir(), 'local-api-home-'));
  reloadPlatformSettings();
});

const api = (path: string, init?: RequestInit) =>
  fetch(`http://127.0.0.1:${PORT}${path}`, init);
const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
) =>
  api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
// prodPost is the default (devMode: () => false) server: used where a test
// specifically needs the production gate rather than any of the other servers.
const prodPost = post;

const devApi = (path: string, init?: RequestInit) =>
  fetch(`http://127.0.0.1:${DEV_PORT}${path}`, init);
const devPost = (
  path: string,
  body: unknown,
  headers: Record<string, string> = {}
) =>
  devApi(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('healthz answers ok (health contract)', async () => {
  const res = await api('/healthz');
  expect(await res.text()).toBe('ok');
});

test('healthz names the answering process, so a deploy restart verifies against it rather than a stale api.json read', async () => {
  // Asserting 'standalone' needs a clean slate: an inherited shim env would
  // otherwise report 'source' or 'pinned' and fail this on a dev machine.
  delete process.env.DECK_RUN_MODE;
  delete process.env.DECK_RUN_REASON;
  const res = await api('/healthz');
  expect(res.headers.get('x-deck-pid')).toBe(String(process.pid));
  expect(res.headers.get('x-deck-run-mode')).toBe('standalone');
});

test('register -> list -> get -> delete round-trip through HTTP', async () => {
  const created = await post('/api/v1/apps', {
    name: 't1',
    command: ['bun', 's.ts'],
    workingDirectory: '/tmp',
  });
  expect(created.status).toBe(201);
  const list = await (await api('/api/v1/apps')).json();
  expect(list.apps.map((a: any) => a.name)).toContain('t1');
  const one = await api('/api/v1/apps/t1');
  expect(one.status).toBe(200);
  const del = await api('/api/v1/apps/t1', { method: 'DELETE' });
  expect(del.status).toBe(200);
  expect((await api('/api/v1/apps/t1')).status).toBe(404);
});

test('a freshly-registered app with no route yet shows up in the list without leaking secrets', async () => {
  const created = await post('/api/v1/apps', {
    name: 'secretful',
    command: ['bun', 's.ts'],
    workingDirectory: '/tmp/secret-dir',
    env: { API_KEY: 'shh-do-not-leak' },
  });
  expect(created.status).toBe(201);
  const list = await (await api('/api/v1/apps')).json();
  const row = list.apps.find((a: any) => a.name === 'secretful');
  expect(row).toBeDefined();
  // Same safe shape a StatusRow normally carries, e.g. still has managedBy.
  expect(row.managedBy).toBe('user');
  // Never the raw AppRecord: command/env/workingDirectory must not leak.
  expect(row.command).toBeUndefined();
  expect(row.env).toBeUndefined();
  expect(row.workingDirectory).toBeUndefined();
  // The WHOLE serialized list, not named keys: env values must not appear at
  // any nesting depth (a past regression hid one inside row.record).
  expect(JSON.stringify(list)).not.toContain('shh-do-not-leak');
});

test("a public host gets the row's record shape redacted; a local one still pre-fills the edit dialog", async () => {
  const secretDir = mkdtempSync(join(tmpdir(), 'secret-dir-'));
  const created = await post('/api/v1/apps', {
    name: 'secretful',
    command: ['bun', 's.ts'],
    workingDirectory: secretDir,
    env: { API_KEY: 'shh-do-not-leak' },
  });
  expect(created.status).toBe(201);

  const pubHeaders = { 'x-forwarded-host': 'apps.example.dev' };
  const pubRaw = await (
    await api('/api/v1/apps', { headers: pubHeaders })
  ).text();
  // Whole-body assertions: a leak that sinks one level deeper must still fail.
  expect(pubRaw).not.toContain(secretDir);
  expect(pubRaw).not.toContain('shh-do-not-leak');
  const pubRow = JSON.parse(pubRaw).apps.find(
    (a: any) => a.name === 'secretful'
  );
  expect(pubRow.record).toEqual({
    kind: 'service',
    command: null,
    workingDirectory: null,
  });

  // The single-record endpoint's `row` half goes through the same redaction.
  const oneRaw = await (
    await api('/api/v1/apps/secretful', { headers: pubHeaders })
  ).text();
  expect(oneRaw).not.toContain(secretDir);
  expect(JSON.parse(oneRaw).row.record).toEqual({
    kind: 'service',
    command: null,
    workingDirectory: null,
  });

  // Locally the edit dialog needs the real values, so they survive there.
  const local: any = await (await api('/api/v1/apps')).json();
  const localRow = local.apps.find((a: any) => a.name === 'secretful');
  expect(localRow.record).toEqual({
    kind: 'service',
    command: ['bun', 's.ts'],
    workingDirectory: secretDir,
  });
});

test('the single-record endpoint redacts the record too (secrets never transit)', async () => {
  const created = await post('/api/v1/apps', {
    name: 'secretful',
    command: ['bun', 's.ts'],
    workingDirectory: '/tmp/secret-dir',
    env: { API_KEY: 'shh-do-not-leak' },
  });
  expect(created.status).toBe(201);
  const res = await api('/api/v1/apps/secretful');
  expect(res.status).toBe(200);
  const raw = await res.text();
  // The whole body: neither `record` nor `row` may carry the secret.
  expect(raw).not.toContain('shh-do-not-leak');
  const one = JSON.parse(raw);
  expect(one.record.env).toBeUndefined();
  expect(one.record.command).toBeUndefined();
  expect(one.record.workingDirectory).toBeUndefined();
  // Redacted, not dropped: the caller still learns which vars are set.
  expect(one.record.envKeys).toEqual(['API_KEY']);
  // The safe fields survive, and the row is the same shape the list returns.
  expect(one.record.name).toBe('secretful');
  expect(one.record.managedBy).toBe('user');
  expect(one.record.port).toBeGreaterThan(0);
  expect(one.row.name).toBe('secretful');
  expect(one.row.managedBy).toBe('user');
});

test('caller header drives the 409; ?force=true is the escape hatch', async () => {
  await post(
    '/api/v1/apps',
    { name: 'g', command: ['x'], workingDirectory: '/tmp' },
    { 'x-local-caller': 'rt' }
  );
  const denied = await api('/api/v1/apps/g', { method: 'DELETE' }); // default caller "user"
  expect(denied.status).toBe(409);
  expect((await denied.json()).escapeHatch).toBe('?force=true');
  const rtDel = await api('/api/v1/apps/g?force=true', { method: 'DELETE' });
  expect(rtDel.status).toBe(200);
});

test('restart 404s on an unknown app, kickstarts a known service record', async () => {
  expect((await post('/api/v1/apps/ghost/restart', {})).status).toBe(404);
  await post('/api/v1/apps', {
    name: 'r1',
    command: ['x'],
    workingDirectory: '/tmp',
  });
  const res = await post('/api/v1/apps/r1/restart', {});
  expect(res.status).toBe(200);
  expect(manager.kickstarts).toContain('com.mattstack.deck.r1');
});

test('managed/reresolve answers 200 with the ok/restarted/unchanged/failed body shape', async () => {
  await post(
    '/api/v1/apps',
    { name: 'rr1', command: ['bun', 's.ts'], workingDirectory: '/tmp' },
    { 'x-local-caller': 'rt' }
  );
  // A managed row only resolves via a link (or a bundle): link a manifest so
  // reresolve finds a source shape instead of failing on the legacy command.
  const rrDir = mkdtempSync(join(tmpdir(), 'rr1-'));
  writeFileSync(
    join(rrDir, 'mattstack.deck.json'),
    JSON.stringify({ name: 'rr1', dev: { start: 'bun s.ts' } })
  );
  await api('/api/v1/apps/rr1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dev: { workingDirectory: rrDir } }),
  });
  const res = await post('/api/v1/apps/managed/reresolve', {});
  expect(res.status).toBe(200);
  const body = await res.json();
  // No plist exists on disk for this in-memory fake manager, so the resolved
  // command always reads as changed here; the diff itself is register.test.ts's job.
  expect(body).toMatchObject({
    ok: true,
    restarted: ['rr1'],
    unchanged: [],
    failed: [],
  });
});

test('managed/remove/<name> removes only that managed row', async () => {
  for (const [name, port] of [
    ['mr-one', 12101],
    ['mr-two', 12102],
  ] as const)
    putRecord({
      name,
      managedBy: 'rt',
      port,
      kind: 'external',
      createdAt: '2026-09-25T00:00:00Z',
    });
  putRecord({
    name: 'mr-mine',
    managedBy: 'user',
    port: 12103,
    kind: 'external',
    createdAt: '2026-09-25T00:00:00Z',
  });

  const one = await api('/api/v1/apps/managed/remove/mr-one', {
    method: 'POST',
  });
  expect(one.status).toBe(200);
  expect(await one.json()).toMatchObject({
    ok: true,
    removed: ['mr-one'],
    failed: [],
  });
  expect(getRecord('mr-one')).toBeUndefined();
  expect(getRecord('mr-two')).toBeDefined();

  const ghost = await api('/api/v1/apps/managed/remove/mr-ghost', {
    method: 'POST',
  });
  expect(ghost.status).toBe(404);
  const mine = await api('/api/v1/apps/managed/remove/mr-mine', {
    method: 'POST',
  });
  expect(mine.status).toBe(409);
  expect(getRecord('mr-two')).toBeDefined();
  expect(getRecord('mr-mine')).toBeDefined();
});

test('managed/remove refuses a name in its body instead of removing every managed row', async () => {
  for (const [name, port] of [
    ['mb-one', 12111],
    ['mb-two', 12112],
  ] as const)
    putRecord({
      name,
      managedBy: 'rt',
      port,
      kind: 'external',
      createdAt: '2026-09-25T00:00:00Z',
    });

  const res = await post('/api/v1/apps/managed/remove', { name: 'mb-one' });

  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    '/api/v1/apps/managed/remove/<name>'
  );
  expect(getRecord('mb-one')).toBeDefined();
  expect(getRecord('mb-two')).toBeDefined();
});

describe('/api/apps during the boot sweep', () => {
  const BOOT_PORT = 18927;

  function bootingServer(bootSweep: Promise<void>, bootSweepWaitMs: number) {
    return startApi({
      manager: new FakeServiceManager(),
      edge: new FakeEdgeProxy(),
      port: BOOT_PORT,
      canaryPort: BOOT_PORT + 1,
      freshness: () => 'unknown',
      autoHeal: () => null,
      onRouteWrite: () => {},
      tunnel: new FakeTunnelDriver(),
      bootSweep,
      bootSweepWaitMs,
    });
  }

  async function appNames(res: Response): Promise<string[]> {
    const body = (await res.json()) as { apps: Array<{ name: string }> };
    return body.apps.map(a => a.name);
  }

  function sweptApp(): void {
    putRecord({
      name: 'bs-app',
      managedBy: 'rt',
      port: 12120,
      kind: 'external',
      createdAt: '2026-09-25T00:00:00Z',
    });
    writeFileSync(
      process.env.LOCAL_APPS_ROUTES_PATH!,
      JSON.stringify([{ hostname: 'bs-app.localhost', port: 12120, pid: 0 }])
    );
  }

  test('answers 503 with no app list while the sweep runs past the wait, then the list once it settles', async () => {
    const sweep = Promise.withResolvers<void>();
    const booting = bootingServer(sweep.promise, 20);
    try {
      const waiting = await fetch(`http://127.0.0.1:${BOOT_PORT}/api/apps`);
      expect(waiting.status).toBe(503);
      expect(await waiting.json()).not.toHaveProperty('apps');

      sweptApp();
      sweep.resolve();
      const ready = await fetch(`http://127.0.0.1:${BOOT_PORT}/api/apps`);
      expect(ready.status).toBe(200);
      expect(await appNames(ready)).toEqual(['bs-app']);
    } finally {
      booting.stop(true);
      writeFileSync(process.env.LOCAL_APPS_ROUTES_PATH!, '[]');
    }
  });

  test('a request that arrives mid-sweep waits for the rows the sweep creates', async () => {
    const sweep = Promise.withResolvers<void>();
    const booting = bootingServer(sweep.promise, 10_000);
    try {
      const pending = fetch(`http://127.0.0.1:${BOOT_PORT}/api/apps`);
      await Bun.sleep(20);
      sweptApp();
      sweep.resolve();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await appNames(res)).toEqual(['bs-app']);
    } finally {
      booting.stop(true);
      writeFileSync(process.env.LOCAL_APPS_ROUTES_PATH!, '[]');
    }
  });

  test('/api/v1/apps answers 503 past the wait, then the rows the sweep created', async () => {
    const sweep = Promise.withResolvers<void>();
    const booting = bootingServer(sweep.promise, 20);
    try {
      const waiting = await fetch(`http://127.0.0.1:${BOOT_PORT}/api/v1/apps`);
      expect(waiting.status).toBe(503);
      expect(waiting.headers.get('retry-after')).toBe('1');
      expect(await waiting.json()).toEqual({
        error: 'deck is still starting its apps',
      });

      sweptApp();
      sweep.resolve();
      const ready = await fetch(`http://127.0.0.1:${BOOT_PORT}/api/v1/apps`);
      expect(ready.status).toBe(200);
      expect(await appNames(ready)).toEqual(['bs-app']);
    } finally {
      booting.stop(true);
      writeFileSync(process.env.LOCAL_APPS_ROUTES_PATH!, '[]');
    }
  });

  test('/api/v1/apps mid-sweep waits for the rows the sweep creates', async () => {
    const sweep = Promise.withResolvers<void>();
    const booting = bootingServer(sweep.promise, 10_000);
    try {
      const pending = fetch(`http://127.0.0.1:${BOOT_PORT}/api/v1/apps`);
      await Bun.sleep(20);
      sweptApp();
      sweep.resolve();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await appNames(res)).toEqual(['bs-app']);
    } finally {
      booting.stop(true);
      writeFileSync(process.env.LOCAL_APPS_ROUTES_PATH!, '[]');
    }
  });
});

test('publish flips settings through the versioned path', async () => {
  writeFileSync(
    process.env.LOCAL_APPS_ROUTES_PATH!,
    JSON.stringify([{ hostname: 'p1.localhost', port: 12000, pid: 0 }])
  );
  const res = await api('/api/v1/apps/p1/publish', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ published: false }),
  });
  expect(res.status).toBe(200);
  const status = await (await api('/api/v1/status')).json();
  expect(status.apps.find((a: any) => a.name === 'p1').published).toBe(false);
});

test('publish on is refused with no domain connected, and off still works', async () => {
  writeFileSync(
    process.env.LOCAL_APPS_ROUTES_PATH!,
    JSON.stringify([{ hostname: 'p2.localhost', port: 12001, pid: 0 }])
  );
  const put = (published: boolean) =>
    api('/api/v1/apps/p2/publish', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ published }),
    });
  const on = await put(true);
  expect(on.status).toBe(409);
  expect(await on.json()).toEqual({
    error: 'no domain connected; run deck domain <domain> first',
  });
  expect((await put(false)).status).toBe(200);
  const status = await (await api('/api/v1/status')).json();
  expect(status.publicDomainBound).toBe(false);
  expect(status.apps.find((a: any) => a.name === 'p2').published).toBe(false);
});

test('publish on is refused for a mattstack app, and off still works', async () => {
  putRecord({
    name: 'owned-pub',
    managedBy: 'rt',
    port: 18098,
    kind: 'service',
    createdAt: '',
  });
  const put = (published: boolean) =>
    api('/api/v1/apps/owned-pub/publish', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ published }),
    });
  const on = await put(true);
  expect(on.status).toBe(409);
  expect(await on.json()).toEqual({
    error: `${brand.displayName} apps cannot be public`,
  });
  expect((await put(false)).status).toBe(200);
});

test('PUT override is refused while the app is live', async () => {
  putRecord({
    name: 'livey',
    managedBy: 'rt',
    port: 18099,
    kind: 'service',
    createdAt: '',
  });
  setLive('livey', { source: '/x', branch: 'main', startedAt: 'x' });
  const res = await api('/api/v1/apps/livey/override', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ devPort: 5173 }),
  });
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    error: 'live mode owns this route; stop live first',
  });
  clearLive('livey');
});

test('clearing an override restores every host of the app', async () => {
  const routesFile = join(dir, 'routes.json');
  writeFileSync(
    routesFile,
    JSON.stringify([
      { hostname: 'ov.localhost', port: 18101, pid: 0 },
      { hostname: 'ov.mattstack', port: 18101, pid: 0 },
    ])
  );
  putRecord({
    name: 'ov',
    managedBy: 'rt',
    port: 18101,
    kind: 'service',
    createdAt: '',
  });
  const override = (devPort: number | null) =>
    api('/api/v1/apps/ov/override', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ devPort }),
    });
  expect((await override(5174)).status).toBe(200);
  // portless alias writes every TLD the proxy runs, so an edit during an override moves both hosts.
  writeFileSync(
    routesFile,
    JSON.stringify([
      { hostname: 'ov.localhost', port: 5174, pid: 0 },
      { hostname: 'ov.mattstack', port: 5174, pid: 0 },
    ])
  );

  expect((await override(null)).status).toBe(200);

  const routes = JSON.parse(readFileSync(routesFile, 'utf8'));
  expect(routes.map((r: { port: number }) => r.port)).toEqual([18101, 18101]);
});

test('mutations through a public host are forbidden', async () => {
  const res = await post(
    '/api/v1/apps',
    { name: 'evil', staticPort: 1 },
    { 'x-forwarded-host': 'apps.example.dev' }
  );
  expect(res.status).toBe(403);
});

test('a public host cannot claim locality through x-forwarded-host', async () => {
  const forged = {
    host: 'deck.example.dev',
    'x-forwarded-host': 'deck.mattstack',
  };
  const status = await (
    await api('/api/v1/status', { headers: forged })
  ).json();
  expect(status.canManage).toBe(false);
  expect(status.canRestart).toBe(false);
  const res = await post(
    '/api/v1/apps',
    { name: 'evil', staticPort: 1 },
    forged
  );
  expect(res.status).toBe(403);
});

test('mutations need positive proof of locality, not just a local-looking host', async () => {
  const edges: Record<string, string>[] = [
    { 'x-mattstack-edge': 'public' },
    { 'cf-connecting-ip': '203.0.113.9' },
    { 'tailscale-funnel-request': '?1' },
    { 'x-forwarded-for': '203.0.113.9' },
  ];
  for (const edge of edges) {
    const headers = { host: 'deck.mattstack', ...edge };
    const res = await post(
      '/api/v1/apps',
      { name: 'evil', staticPort: 1 },
      headers
    );
    expect({ edge, status: res.status }).toEqual({ edge, status: 403 });
    const status = await (await api('/api/v1/status', { headers })).json();
    expect({ edge, canManage: status.canManage }).toEqual({
      edge,
      canManage: false,
    });
  }
});

test('a cross-site write from a page in the local browser is forbidden', async () => {
  const res = await post(
    '/api/v1/apps',
    { name: 'evil', staticPort: 1 },
    { host: 'deck.mattstack', origin: 'https://evil.example.dev' }
  );
  expect(res.status).toBe(403);
});

test("the board's own same-origin write still passes the origin gate", async () => {
  const res = await post(
    '/api/v1/apps/nope-missing/restart',
    {},
    { host: 'deck.mattstack', origin: 'https://deck.mattstack' }
  );
  expect(res.status).not.toBe(403);
});

test('legacy /api/status still answers with the board document', async () => {
  const legacy = await (await api('/api/status')).json();
  expect(legacy).toHaveProperty('apps');
  expect(legacy).toHaveProperty('proxyStale');
});

test('platform settings: PUT rejects a CF secret in the payload with a directed message, not a silent drop', async () => {
  const put = await api('/api/v1/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cfApiToken: 'tok-abc123' }),
  });
  expect(put.status).toBe(400);
  const putBody = (await put.json()) as { message?: string };
  expect(putBody.message).toContain('rt secrets set deck cfApiToken');
  expect(putBody.message).toContain('rt secrets set deck cfZoneId');
  const getRaw = await (await api('/api/v1/settings')).text();
  expect(getRaw).not.toContain('tok-abc123');
  expect(getRaw).not.toContain('hasCfToken');
});

test('a sign-in gate is synced to Cloudflare BEFORE it is persisted; a failed sync changes nothing', async () => {
  await post('/api/v1/apps', {
    name: 'gated1',
    command: ['bun', 's.ts'],
    workingDirectory: '/tmp',
  });
  // No Cloudflare token is configured (beforeEach wipes platform settings), so
  // syncOAuth fails for lack of credentials.
  const before = await (await api('/api/v1/apps/gated1')).json();
  expect(before.row.oauth).toEqual({ mode: 'off' });

  const put = await api('/api/v1/apps/gated1/access', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'emails', emails: ['m@x.dev'] }),
  });
  // Not a 200/ok response: the sync failure must surface loudly, not as
  // {ok:true, cfSynced:false} buried in a 200.
  expect(put.status).toBe(502);
  const putBody = await put.json();
  expect(putBody.ok).toBeUndefined();
  expect(putBody.error).toBe('cloudflare-sync-failed');

  const after = await (await api('/api/v1/apps/gated1')).json();
  expect(after.row.oauth).toEqual({ mode: 'off' });

  const list = await (await api('/api/v1/apps')).json();
  const row = list.apps.find((a: any) => a.name === 'gated1');
  expect(row.oauth).toEqual({ mode: 'off' });
});

test('a password is not a precondition for a sign-in gate', async () => {
  // The old API answered 409 when the password tier was selected with no
  // password set. The two are independent axes now, so setting one must never
  // depend on the other. The app is registered (and left with no password)
  // so the request reaches the access handler instead of bouncing off the
  // unknown-app 404, which would make this assertion vacuous.
  await post('/api/v1/apps', {
    name: 'gated2',
    command: ['bun', 's.ts'],
    workingDirectory: '/tmp',
  });
  const res = await api('/api/v1/apps/gated2/access', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'domains', domains: ['corp.com'] }),
  });
  // Asserted exactly, not as "anything but 409": this server has no Cloudflare
  // credentials, so the request gets all the way to the sync and fails there.
  // A 400 or a 404 would mean it never reached the password question at all.
  expect(res.status).toBe(502);
  const failure = (await res.json()) as { error?: string };
  expect(failure.error).toBe('cloudflare-sync-failed');
});

test('a successful Cloudflare sync persists the rule and reports it back on the row', async () => {
  // The failure path above would pass identically if the store never persisted
  // anything, so the success path needs its own end-to-end assertion: sync,
  // persist, and read the rule back off a status row.
  const cfApi = (path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${CF_PORT}${path}`, init);
  const putJson = (path: string, payload: unknown) =>
    cfApi(path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

  await putJson('/api/v1/settings', { publicDomain: 'example.dev' });
  await cfApi('/api/v1/apps', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'gatedok',
      command: ['bun', 's.ts'],
      workingDirectory: '/tmp',
    }),
  });
  cfCalls.length = 0;

  const rule = { mode: 'domains', domains: ['corp.com'] };
  const put = await putJson('/api/v1/apps/gatedok/access', rule);
  expect(put.status).toBe(200);
  expect(await put.json()).toEqual({ ok: true, oauth: rule, cfSynced: true });

  // cfSynced: true is only honest if Cloudflare was actually driven.
  expect(
    cfCalls.some(c => c.method === 'POST' && c.url.endsWith('/access/apps'))
  ).toBe(true);
  expect(cfCalls.some(c => c.url.includes('/access/apps/app-1/policies'))).toBe(
    true
  );

  const after = (await (await cfApi('/api/v1/apps/gatedok')).json()) as any;
  expect(after.row.oauth).toEqual(rule);
  const list = (await (await cfApi('/api/v1/apps')).json()) as any;
  expect(list.apps.find((a: any) => a.name === 'gatedok').oauth).toEqual(rule);
});

test('the old tier vocabulary is rejected, not translated', async () => {
  // Registered so the 400 is asserted for the reason this test claims (the
  // body fails parseOAuth), not merely because the app happens to be unknown.
  await post('/api/v1/apps', {
    name: 'gated3',
    command: ['bun', 's.ts'],
    workingDirectory: '/tmp',
  });
  const res = await api('/api/v1/apps/gated3/access', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tier: 'only-me', email: 'm@x.dev' }),
  });
  expect(res.status).toBe(400);
});

test('platform settings: PUT rejects cfZoneId too, and rejects null/empty forms of either key, not just a real value', async () => {
  // A non-null publicDomain must still land: the rejection is scoped to the
  // CF keys, not the whole request.
  const put1 = await api('/api/v1/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      publicDomain: 'example.test',
      cfZoneId: 'zone-real-value',
    }),
  });
  expect(put1.status).toBe(400);
  const get1 = await (await api('/api/v1/settings')).json();
  expect(get1.publicDomain).toBeNull(); // rejected, so nothing in the payload was applied

  for (const payload of [
    { cfApiToken: null },
    { cfApiToken: '' },
    { cfZoneId: null },
    { cfZoneId: '' },
  ]) {
    const put = await api('/api/v1/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    expect(put.status).toBe(400);
  }
});

test('legacy POST endpoints are gone (board speaks /api/v1 now)', async () => {
  for (const path of [
    '/restart',
    '/publish',
    '/password',
    '/devport',
    '/publicdev',
  ]) {
    const res = await api(path, {
      method: 'POST',
      body: new URLSearchParams({ app: 'x' }),
    });
    expect(res.status).toBe(404);
  }
  // /api/status stays for one release as a status alias
  expect((await api('/api/status')).status).toBe(200);
});

test('POST /api/v1/migrate without convert runs the adopt-in-place flow', async () => {
  const res = await post('/api/v1/migrate', {});
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  // migrate()'s result shape (adopted/skipped), not convert()'s
  // (converted/rolledBack/skipped): pins the request to the OLD route.
  expect(Object.keys(body).sort()).toEqual(['adopted', 'skipped']);
});

test('POST /api/v1/migrate with convert:true runs the convert batch instead', async () => {
  // Nothing legacy-prefixed registered: an empty, instant batch, which proves
  // the request routed to convert() (its own result shape) rather than migrate().
  const res = await post('/api/v1/migrate', { convert: true });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toEqual({ converted: [], rolledBack: [], skipped: [] });
});

test('POST /api/v1/migrate with convert:true skips a non-service (external) record without touching the manager', async () => {
  await post('/api/v1/apps', { name: 'static-app', staticPort: 4321 });
  const res = await post('/api/v1/migrate', { convert: true });
  const body = (await res.json()) as { skipped: string[]; converted: string[] };
  expect(body.skipped).toContain('static-app');
  expect(body.converted).not.toContain('static-app');
  // external records have no launchd label at all: convert() never calls the
  // manager for them, under any label naming this app.
  expect(
    [...manager.installed.keys()].some(label => label.includes('static-app'))
  ).toBe(false);
});

test('domain flow: bind, show reports identity + edge, unbind refuses served apps then forces', async () => {
  const domainApi = (path: string, init?: RequestInit) =>
    fetch(`http://127.0.0.1:${DOMAIN_PORT}${path}`, init);
  const domainPost = (path: string, body: unknown) =>
    domainApi(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const before = await (await domainApi('/api/v1/domain')).json();
  expect(before).toMatchObject({ domain: null, tunnel: null, edge: null });

  writeFileSync(join(domainCfDir, 'cert.pem'), 'x');
  const bind = await domainPost('/api/v1/domain/bind', {
    domain: 'example.dev',
  });
  expect(bind.status).toBe(200);
  const shown = await (await domainApi('/api/v1/domain')).json();
  expect(shown.domain).toBe('example.dev');
  expect(shown.tunnel.name).toMatch(/^deck-edge-/);
  expect(shown.edge.state).toBe('stopped'); // fake manager installs without a pid

  // Seed a published, non-remote record so the unforced unbind deterministically
  // 409s (apps-will-go-offline) instead of depending on incidental suite state.
  await domainPost('/api/v1/apps', {
    name: 'domain-flow-served',
    staticPort: 41999,
  });
  const published = await domainApi('/api/v1/apps/domain-flow-served/publish', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ published: true }),
  });
  expect(published.status).toBe(200);

  const refused = await domainPost('/api/v1/domain/unbind', {});
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toBe('apps-will-go-offline');

  const unbind = await domainPost('/api/v1/domain/unbind', { force: true });
  expect(unbind.status).toBe(200);
  expect((await (await domainApi('/api/v1/domain')).json()).domain).toBeNull();
});

test('unbind requires DNS-capable cf secrets: no dns dep and no deckSecrets stand-in answers 400 cf-secrets-required', async () => {
  // The main `server` fixture injects neither `dns` nor `deckSecrets`; edgeDns()
  // falls through to readDeckSecrets(), which fails closed against this test's
  // fresh, real-daemon-free HOME (no ~/.mattstack/rt/api-token there).
  const res = await post('/api/v1/domain/unbind', {});
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe('cf-secrets-required');
});

test('DELETE tears down a route-only row through the edge driver instead of 404ing', async () => {
  writeFileSync(
    process.env.LOCAL_APPS_ROUTES_PATH!,
    JSON.stringify([{ hostname: 'strayroute.localhost', port: 11997, pid: 0 }])
  );
  edge.aliases.set('strayroute', 11997);
  const res = await api('/api/v1/apps/strayroute', { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect((await res.json()).ok).toBe(true);
  expect(edge.aliases.has('strayroute')).toBe(false);
  expect(
    (await api('/api/v1/apps/neither-route-nor-record', { method: 'DELETE' }))
      .status
  ).toBe(404);
});

test('adopt endpoint: renames + flips ownership, and a re-run is an idempotent 200', async () => {
  writeFileSync(process.env.LOCAL_APPS_ROUTES_PATH!, '[]');
  await post('/api/v1/apps', {
    name: 'mrs',
    command: ['x'],
    workingDirectory: '/tmp',
  });

  const res = await post('/api/v1/apps/mrs/adopt', { as: 'board' });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.adopted).toBe(true);
  expect(body.changed).toBe(true);
  expect(body.app).toMatchObject({
    name: 'board',
    previousName: 'mrs',
    managedBy: 'rt',
  });
  expect(body.hostnames).toEqual(['board.mattstack', 'board.localhost']);

  const rerun = await post('/api/v1/apps/mrs/adopt', { as: 'board' });
  expect(rerun.status).toBe(200);
  expect((await rerun.json()).changed).toBe(false);

  const ghost = await post('/api/v1/apps/ghost/adopt', {});
  expect(ghost.status).toBe(404);
  expect(await ghost.json()).toEqual({ error: 'unknown app' });
});

// Proves adoptApp rides the shared ingestManifest path (register.ts:420)
// rather than any bespoke mattstack.json-only read: identity here can only
// have come from mattstack.deck.json, since no mattstack.json exists.
test('adopt ingests identity from mattstack.deck.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'adoptme',
      commands: { start: 's' },
      displayName: 'Adopt Me',
      icon: 'icon.svg',
    })
  );
  writeFileSync(
    join(dir, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
  );
  await post('/api/v1/apps', {
    name: 'adoptme',
    command: ['sh', '-c', 's'],
    workingDirectory: dir,
  });

  const res = await post('/api/v1/apps/adoptme/adopt', { managedBy: 'rt' });
  expect(res.status).toBe(200);

  const row = await (await api('/api/v1/apps/adoptme')).json();
  expect(row.record.managedBy).toBe('rt');
  const record = getRecord('adoptme')!;
  expect(record.displayName).toBe('Adopt Me');
  expect(record.icon).toEqual({ ext: 'svg' });
});

test('POST /apps/register creates a record from a manifest dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reg-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'regtest',
      port: 4321,
      commands: { start: 'bun run serve' },
    })
  );
  const res = await post('/api/v1/apps/register', { dir });
  expect(res.status).toBe(200);
  const get = await api('/api/v1/apps/regtest');
  expect(get.status).toBe(200);
});

test("POST /apps/register on a dir without a manifest answers the 400 the board's Add app reads as no manifest", async () => {
  const { registerOutcome } = await import('../../core/board/logic.ts');
  const dir = mkdtempSync(join(tmpdir(), 'reg-none-'));
  const res = await post('/api/v1/apps/register', { dir });
  expect(res.status).toBe(400);
  expect(registerOutcome(res.status, await res.json())).toEqual({
    kind: 'no-manifest',
  });
});

describe('POST /apps/register with create: true (the board Add app)', () => {
  function manifestDir(name: string): string {
    const d = mkdtempSync(join(tmpdir(), `reg-create-${name}-`));
    writeFileSync(
      join(d, 'mattstack.deck.json'),
      JSON.stringify({ name, port: 4330, commands: { start: 'bun run serve' } })
    );
    return d;
  }

  test('registers a manifest whose name has no record yet', async () => {
    const d = manifestDir('fresh-create');
    const res = await post('/api/v1/apps/register', { dir: d, create: true });
    expect(res.status).toBe(200);
    expect(getRecord('fresh-create')?.workingDirectory).toBe(d);
  });

  test('refuses an existing user app with 409 and leaves it untouched; without create it still re-syncs', async () => {
    const d = manifestDir('user-create');
    expect((await post('/api/v1/apps/register', { dir: d })).status).toBe(200);
    const before = getRecord('user-create');

    const res = await post('/api/v1/apps/register', { dir: d, create: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'already registered',
      name: 'user-create',
      dir: d,
    });
    expect(getRecord('user-create')).toEqual(before);

    expect((await post('/api/v1/apps/register', { dir: d })).status).toBe(200);
  });

  test.each([
    ['managed-create', 'rt'],
    ['deck', 'deck'],
  ] as const)(
    'refuses an existing %s record (managedBy %s) with 409 and leaves it untouched',
    async (name, managedBy) => {
      putRecord({
        name,
        managedBy,
        port: 12140,
        kind: 'external',
        createdAt: '2026-09-25T00:00:00Z',
      });
      const before = getRecord(name);
      const d = mkdtempSync(join(tmpdir(), `reg-create-${name}-`));
      writeFileSync(join(d, 'mattstack.deck.json'), JSON.stringify({ name }));

      const res = await post('/api/v1/apps/register', {
        dir: d,
        create: true,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'already registered',
        name,
        dir: d,
      });
      expect(getRecord(name)).toEqual(before);
    }
  );
});

describe('POST /apps/register checks the directory before reading a manifest', () => {
  test('a relative dir is a 400', async () => {
    const res = await post('/api/v1/apps/register', { dir: 'rel/app' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'dir must be an absolute path',
      dir: 'rel/app',
    });
  });

  test('a missing dir is a 400 directory not found', async () => {
    const d = join(tmpdir(), 'reg-missing-does-not-exist');
    const res = await post('/api/v1/apps/register', { dir: d });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'directory not found', dir: d });
  });

  test('a file that is not a directory is a 400 directory not found', async () => {
    const f = join(mkdtempSync(join(tmpdir(), 'reg-file-')), 'plain.txt');
    writeFileSync(f, 'x');
    const res = await post('/api/v1/apps/register', { dir: f });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'directory not found', dir: f });
  });

  test('an unreadable manifest is a 400 naming the read error, not a missing manifest', async () => {
    const d = mkdtempSync(join(tmpdir(), 'reg-unreadable-'));
    mkdirSync(join(d, 'mattstack.deck.json'));
    const res = await post('/api/v1/apps/register', { dir: d });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toStartWith('cannot read mattstack.deck.json');
  });
});

test('POST /apps/:name/alt activates and clears an overlay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alt-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'altapp',
      port: 4400,
      commands: { start: 'bun run serve' },
      altConfigs: { dev: { port: 4500, commands: { start: 'bun run dev' } } },
    })
  );
  await post('/api/v1/apps/register', { dir });
  const on = await post('/api/v1/apps/altapp/alt', { alt: 'dev' });
  expect(on.status).toBe(200);
  expect((await (await api('/api/v1/apps/altapp')).json()).record.port).toBe(
    4500
  );
  const off = await post('/api/v1/apps/altapp/alt', { alt: null });
  expect(off.status).toBe(200);
  expect((await (await api('/api/v1/apps/altapp')).json()).record.port).toBe(
    4400
  );
}, 20_000);

test('alt on an unknown app is 404', async () => {
  expect((await post('/api/v1/apps/ghost/alt', { alt: 'dev' })).status).toBe(
    404
  );
});

test('command route runs a declared command in dev', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'cmdapp',
      port: 4800,
      commands: { start: 's', build: 'echo built' },
    })
  );
  await devPost('/api/v1/apps/register', { dir });
  const run = await devPost('/api/v1/apps/cmdapp/commands/build', {});
  expect(run.status).toBe(200);
  const body = await run.json();
  expect(body.started).toBe(true);
  expect(typeof body.runId).toBe('string');
});

test('an inherited Object.prototype command name is 404 in dev, not a silent match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'cmdapp3',
      port: 4802,
      commands: { start: 's', build: 'echo built' },
    })
  );
  await devPost('/api/v1/apps/register', { dir });
  expect(
    (await devPost('/api/v1/apps/cmdapp3/commands/constructor', {})).status
  ).toBe(404);
});

test('unknown command name is 404 in dev', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({ name: 'cmdapp2', port: 4801, commands: { start: 's' } })
  );
  await devPost('/api/v1/apps/register', { dir });
  expect(
    (await devPost('/api/v1/apps/cmdapp2/commands/ghost', {})).status
  ).toBe(404);
});

test('command route is 404 in production', async () => {
  expect(
    (await prodPost('/api/v1/apps/anything/commands/build', {})).status
  ).toBe(404);
});

test('a port-only manifest with an action command but no workingDirectory 400s instead of spawning with cwd undefined', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmd-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'portonly',
      port: 4890,
      commands: { build: 'echo hi' },
    })
  );
  await devPost('/api/v1/apps/register', { dir });
  expect(
    (await devPost('/api/v1/apps/portonly/commands/build', {})).status
  ).toBe(400);
});

test("status carries a user app's command names in both dev and prod", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'meta-'));
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'metaapp',
      port: 4950,
      commands: { start: 's', deploy: 'd' },
    })
  );
  await devPost('/api/v1/apps/register', { dir });
  // Registration only creates the registry record and an in-memory alias (the
  // fake edge driver never persists to routes.json); a status row needs a
  // route on disk too, same as the other status-row tests in this file.
  writeFileSync(
    process.env.LOCAL_APPS_ROUTES_PATH!,
    JSON.stringify([{ hostname: 'metaapp.localhost', port: 4950, pid: 0 }])
  );
  const devRow = (await (await devApi('/api/v1/status')).json()).apps.find(
    (a: any) => a.name === 'metaapp'
  );
  expect(devRow.commands).toEqual(['deploy']);
  const prodRow = (await (await api('/api/v1/status')).json()).apps.find(
    (a: any) => a.name === 'metaapp'
  );
  expect(prodRow.commands).toEqual(['deploy']);
});

test('command route spawns in sourceDirectory when set, else workingDirectory', async () => {
  const { putRecord, reloadRegistry } = await import('../registry/records.ts');
  const { existsSync } = await import('fs');
  reloadRegistry();
  const source = mkdtempSync(join(tmpdir(), 'src-'));
  const state = mkdtempSync(join(tmpdir(), 'state-'));
  putRecord({
    name: 'deck',
    managedBy: 'deck',
    port: 11007,
    kind: 'service',
    createdAt: 'x',
    label: 'com.mattstack.deck',
    command: ['/bin/true'],
    workingDirectory: state,
    sourceDirectory: source,
    commands: { mark: 'touch marker' },
  });
  const res = await devPost('/api/v1/apps/deck/commands/mark', {});
  expect(res.status).toBe(200);
  for (let i = 0; i < 40 && !existsSync(join(source, 'marker')); i++)
    await new Promise(r => setTimeout(r, 50));
  expect(existsSync(join(source, 'marker'))).toBe(true);
  expect(existsSync(join(state, 'marker'))).toBe(false);
});

describe('command route gating by app class', () => {
  test('user app runs its declared key in prod', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const dir = mkdtempSync(join(tmpdir(), 'cmd-user-'));
    putRecord({
      name: 'useredapp',
      managedBy: 'user',
      port: 4900,
      kind: 'service',
      createdAt: 'x',
      workingDirectory: dir,
      commands: { build: 'echo built' },
    });
    const res = await prodPost('/api/v1/apps/useredapp/commands/build', {});
    expect(res.status).toBe(200);
    expect((await res.json()).started).toBe(true);
  });

  test('user app 404s on an undeclared key', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const dir = mkdtempSync(join(tmpdir(), 'cmd-user-'));
    putRecord({
      name: 'useredapp2',
      managedBy: 'user',
      port: 4901,
      kind: 'service',
      createdAt: 'x',
      workingDirectory: dir,
      commands: { build: 'echo built' },
    });
    const res = await prodPost('/api/v1/apps/useredapp2/commands/ghost', {});
    expect(res.status).toBe(404);
  });

  test('grandfathered managed row keeps dev-gated record.commands', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const { existsSync } = await import('fs');
    const source = mkdtempSync(join(tmpdir(), 'gf-src-'));
    const state = mkdtempSync(join(tmpdir(), 'gf-state-'));
    putRecord({
      name: 'gfapp',
      managedBy: 'rt',
      port: 4902,
      kind: 'service',
      createdAt: 'x',
      workingDirectory: state,
      sourceDirectory: source,
      commands: { build: 'touch built' },
    });

    const prodRes = await prodPost('/api/v1/apps/gfapp/commands/build', {});
    expect(prodRes.status).toBe(404);

    const devRes = await devPost('/api/v1/apps/gfapp/commands/build', {});
    expect(devRes.status).toBe(200);
    for (let i = 0; i < 40 && !existsSync(join(source, 'built')); i++)
      await new Promise(r => setTimeout(r, 50));
    expect(existsSync(join(source, 'built'))).toBe(true);
    expect(existsSync(join(state, 'built'))).toBe(false);
  });

  test('slim managed row 404s in prod, when unlinked, and on a broken link', async () => {
    const { putRecord } = await import('../registry/records.ts');

    // A fully valid link still 404s in production.
    const linkedDir = mkdtempSync(join(tmpdir(), 'slim-linked-'));
    writeFileSync(
      join(linkedDir, 'mattstack.deck.json'),
      JSON.stringify({
        name: 'slimapp',
        commands: {},
        dev: { build: 'touch built' },
      })
    );
    putRecord({
      name: 'slimapp',
      managedBy: 'rt',
      port: 4903,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: linkedDir },
    });
    expect(
      (await prodPost('/api/v1/apps/slimapp/commands/build', {})).status
    ).toBe(404);

    // No dev.workingDirectory at all: unlinked, even in dev mode.
    putRecord({
      name: 'slimapp2',
      managedBy: 'rt',
      port: 4904,
      kind: 'service',
      createdAt: 'x',
    });
    expect(
      (await devPost('/api/v1/apps/slimapp2/commands/build', {})).status
    ).toBe(404);

    // dev.workingDirectory points at a real directory with no manifest: broken link.
    const brokenDir = mkdtempSync(join(tmpdir(), 'slim-broken-'));
    putRecord({
      name: 'slimapp3',
      managedBy: 'rt',
      port: 4905,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: brokenDir },
    });
    expect(
      (await devPost('/api/v1/apps/slimapp3/commands/build', {})).status
    ).toBe(404);
  });

  test('slim managed row 404s dev.start: the supervised job already owns that boot command', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const dir = mkdtempSync(join(tmpdir(), 'slim-start-'));
    writeFileSync(
      join(dir, 'mattstack.deck.json'),
      JSON.stringify({
        name: 'startapp',
        dev: { start: 'bun run serve', build: 'touch built' },
      })
    );
    putRecord({
      name: 'startapp',
      managedBy: 'rt',
      port: 4909,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: dir },
    });
    expect(
      (await devPost('/api/v1/apps/startapp/commands/start', {})).status
    ).toBe(404);
    // Sibling dev keys on the same manifest still run: only start is excluded.
    expect(
      (await devPost('/api/v1/apps/startapp/commands/build', {})).status
    ).toBe(200);
  });

  test('slim managed row runs a live-read dev key when linked in dev mode', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const { existsSync } = await import('fs');
    const dir = mkdtempSync(join(tmpdir(), 'slim-live-'));
    const manifestPath = join(dir, 'mattstack.deck.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        name: 'liveapp',
        commands: {},
        dev: { build: 'touch marker1' },
      })
    );
    putRecord({
      name: 'liveapp',
      managedBy: 'rt',
      port: 4906,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: dir },
    });

    const first = await devPost('/api/v1/apps/liveapp/commands/build', {});
    expect(first.status).toBe(200);
    const firstRunId = (await first.json()).runId as string;
    for (let i = 0; i < 40 && !existsSync(join(dir, 'marker1')); i++)
      await new Promise(r => setTimeout(r, 50));
    expect(existsSync(join(dir, 'marker1'))).toBe(true);
    // Wait for the first run to exit: only one run per app name may be in flight.
    for (let i = 0; i < 40; i++) {
      const st = (await (
        await devApi(`/api/v1/apps/liveapp/commands/build/${firstRunId}`)
      ).json()) as { status: string };
      if (st.status === 'exited') break;
      await new Promise(r => setTimeout(r, 50));
    }

    writeFileSync(
      manifestPath,
      JSON.stringify({
        name: 'liveapp',
        commands: {},
        dev: { build: 'touch marker2' },
      })
    );
    const second = await devPost('/api/v1/apps/liveapp/commands/build', {});
    expect(second.status).toBe(200);
    for (let i = 0; i < 40 && !existsSync(join(dir, 'marker2')); i++)
      await new Promise(r => setTimeout(r, 50));
    expect(existsSync(join(dir, 'marker2'))).toBe(true);
  });

  test('deck-self shape: linked manifest with dev.deploy and no dev.start still runs deploy', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const dir = gitRepo({
      'mattstack.deck.json': JSON.stringify({
        name: 'deckself',
        commands: {},
        dev: { deploy: 'echo deployed' },
      }),
    });
    putRecord({
      name: 'deckself',
      managedBy: 'deck',
      port: 4907,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: dir },
    });
    const res = await devPost('/api/v1/apps/deckself/commands/deploy', {});
    expect(res.status).toBe(200);
    expect((await res.json()).started).toBe(true);
  });

  test("a run's status stays readable after its manifest key is deleted mid-run", async () => {
    const { putRecord } = await import('../registry/records.ts');
    const { existsSync } = await import('fs');
    const dir = mkdtempSync(join(tmpdir(), 'slim-midrun-'));
    const manifestPath = join(dir, 'mattstack.deck.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({
        name: 'midrunapp',
        commands: {},
        dev: { build: 'sleep 0.2 && touch built' },
      })
    );
    putRecord({
      name: 'midrunapp',
      managedBy: 'rt',
      port: 4910,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: dir },
    });

    const started = await devPost('/api/v1/apps/midrunapp/commands/build', {});
    expect(started.status).toBe(200);
    const runId = (await started.json()).runId as string;

    // The manifest's "build" key is gone before the run finishes: a live re-resolve
    // of the command would now 404, but the runId was already granted.
    writeFileSync(
      manifestPath,
      JSON.stringify({ name: 'midrunapp', commands: {}, dev: {} })
    );

    const status = await devApi(
      `/api/v1/apps/midrunapp/commands/build/${runId}`
    );
    expect(status.status).toBe(200);
    expect(['running', 'exited']).toContain((await status.json()).status);

    for (let i = 0; i < 40 && !existsSync(join(dir, 'built')); i++)
      await new Promise(r => setTimeout(r, 50));
    expect(existsSync(join(dir, 'built'))).toBe(true);
  });

  test("a run's status stays readable after its link breaks mid-run", async () => {
    const { putRecord } = await import('../registry/records.ts');
    const dir = mkdtempSync(join(tmpdir(), 'slim-breaklink-'));
    writeFileSync(
      join(dir, 'mattstack.deck.json'),
      JSON.stringify({
        name: 'breaklinkapp',
        commands: {},
        dev: { build: 'sleep 0.2 && true' },
      })
    );
    putRecord({
      name: 'breaklinkapp',
      managedBy: 'rt',
      port: 4911,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: dir },
    });

    const started = await devPost(
      '/api/v1/apps/breaklinkapp/commands/build',
      {}
    );
    expect(started.status).toBe(200);
    const runId = (await started.json()).runId as string;

    // The linked directory disappears entirely before the run finishes: a live
    // re-resolve of the command would now see a broken link and 404.
    rmSync(dir, { recursive: true, force: true });

    const status = await devApi(
      `/api/v1/apps/breaklinkapp/commands/build/${runId}`
    );
    expect(status.status).toBe(200);
    expect(['running', 'exited']).toContain((await status.json()).status);
  });

  test('an unknown runId still 404s with the same body in dev and in production', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const dir = mkdtempSync(join(tmpdir(), 'cmd-user-unknownrun-'));
    putRecord({
      name: 'unknownrunapp',
      managedBy: 'user',
      port: 4912,
      kind: 'service',
      createdAt: 'x',
      workingDirectory: dir,
      commands: { build: 'echo built' },
    });

    const prodStatus = await api(
      '/api/v1/apps/unknownrunapp/commands/build/deadbeefdeadbeef'
    );
    expect(prodStatus.status).toBe(404);
    expect(await prodStatus.json()).toEqual({ error: 'unknown run' });

    const devStatus = await devApi(
      '/api/v1/apps/unknownrunapp/commands/build/deadbeefdeadbeef'
    );
    expect(devStatus.status).toBe(404);
    expect(await devStatus.json()).toEqual({ error: 'unknown run' });
  });

  test("grandfathered managed row's run status is readable after starting in dev", async () => {
    const { putRecord } = await import('../registry/records.ts');
    const source = mkdtempSync(join(tmpdir(), 'gf-status-src-'));
    const state = mkdtempSync(join(tmpdir(), 'gf-status-state-'));
    putRecord({
      name: 'gfstatusapp',
      managedBy: 'rt',
      port: 4913,
      kind: 'service',
      createdAt: 'x',
      workingDirectory: state,
      sourceDirectory: source,
      commands: { build: 'touch built' },
    });

    const started = await devPost(
      '/api/v1/apps/gfstatusapp/commands/build',
      {}
    );
    expect(started.status).toBe(200);
    const runId = (await started.json()).runId as string;

    const status = await devApi(
      `/api/v1/apps/gfstatusapp/commands/build/${runId}`
    );
    expect(status.status).toBe(200);
    expect(['running', 'exited']).toContain((await status.json()).status);
  });
});

describe('deploy stamping', () => {
  function deployableRepo(name: string, port: number, deploy: string) {
    const root = gitRepo({
      [`apps/${name}/mattstack.deck.json`]: JSON.stringify({
        name,
        commands: {},
        dev: { deploy, build: 'true' },
      }),
    });
    return { root, appDir: join(root, `apps/${name}`), port };
  }

  test('a dev deploy stamps the checkout HEAD on the record', async () => {
    const { putRecord, getRecord } = await import('../registry/records.ts');
    const { root, appDir } = deployableRepo('stampapp', 4920, 'true');
    const head = commit(root, { [`apps/stampapp/a.ts`]: '1' });
    putRecord({
      name: 'stampapp',
      managedBy: 'rt',
      port: 4920,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: appDir },
    });
    const res = await devPost('/api/v1/apps/stampapp/commands/deploy', {});
    expect(res.status).toBe(200);
    expect(getRecord('stampapp')!.lastDeploy?.sha).toBe(head);
  });

  test('a dev build does not stamp', async () => {
    const { putRecord, getRecord } = await import('../registry/records.ts');
    const { appDir } = deployableRepo('buildonly', 4921, 'true');
    putRecord({
      name: 'buildonly',
      managedBy: 'rt',
      port: 4921,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: appDir },
    });
    const res = await devPost('/api/v1/apps/buildonly/commands/build', {});
    expect(res.status).toBe(200);
    expect(getRecord('buildonly')!.lastDeploy).toBeUndefined();
  });

  test('a production deploy is 404 and stamps nothing', async () => {
    const { putRecord, getRecord } = await import('../registry/records.ts');
    const { appDir } = deployableRepo('prodstamp', 4922, 'true');
    putRecord({
      name: 'prodstamp',
      managedBy: 'rt',
      port: 4922,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: appDir },
    });
    const res = await prodPost('/api/v1/apps/prodstamp/commands/deploy', {});
    expect(res.status).toBe(404);
    expect(getRecord('prodstamp')!.lastDeploy).toBeUndefined();
  });

  test('a deploy refused as busy does not move the stamp', async () => {
    const { putRecord, getRecord } = await import('../registry/records.ts');
    const { root, appDir } = deployableRepo('busyapp', 4923, 'sleep 1');
    putRecord({
      name: 'busyapp',
      managedBy: 'rt',
      port: 4923,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: appDir },
    });
    expect(
      (await devPost('/api/v1/apps/busyapp/commands/deploy', {})).status
    ).toBe(200);
    const first = getRecord('busyapp')!.lastDeploy?.sha;
    expect(first).toBeDefined();
    commit(root, { 'apps/busyapp/a.ts': '1' });
    expect(
      (await devPost('/api/v1/apps/busyapp/commands/deploy', {})).status
    ).toBe(409);
    expect(getRecord('busyapp')!.lastDeploy?.sha).toBe(first);
  });

  test('a stamp that cannot be written still answers the started run', async () => {
    const { putRecord } = await import('../registry/records.ts');
    const { appDir } = deployableRepo('stampfail', 4924, 'true');
    putRecord({
      name: 'stampfail',
      managedBy: 'rt',
      port: 4924,
      kind: 'service',
      createdAt: 'x',
      dev: { workingDirectory: appDir },
    });
    const tmp = `${process.env.LOCAL_REGISTRY_PATH}.tmp`;
    mkdirSync(tmp);
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await devPost('/api/v1/apps/stampfail/commands/deploy', {});
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ started: true });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

test('a record with no route yet carries its bundled icon URL', async () => {
  const { setBundledResourcesDir } =
    await import('../registry/bundled-identity.ts');
  const root = mkdtempSync(join(tmpdir(), 'server-resources-'));
  const dir = join(root, 'apps', 'bundled-only');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'mattstack.deck.json'),
    JSON.stringify({
      name: 'bundled-only',
      displayName: 'Bundled',
      icon: './icon.svg',
    })
  );
  writeFileSync(
    join(dir, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
  );
  putRecord({
    name: 'bundled-only',
    managedBy: 'rt',
    port: 11999,
    kind: 'service',
    createdAt: '2026-09-24T00:00:00Z',
  });
  setBundledResourcesDir(root);
  try {
    const list: any = await (await api('/api/v1/apps')).json();
    const row = list.apps.find((a: any) => a.name === 'bundled-only');
    expect(row.icon).toBe('/api/apps/bundled-only/icon');
  } finally {
    setBundledResourcesDir(undefined);
    deleteRecord('bundled-only');
  }
});

test('an untouched app reads private, and a saved on is ignored for a mattstack app', async () => {
  putRecord({
    name: 'untouched-user',
    managedBy: 'user',
    port: 18096,
    kind: 'service',
    createdAt: '',
  });
  putRecord({
    name: 'saved-owned',
    managedBy: 'rt',
    port: 18095,
    kind: 'service',
    createdAt: '',
  });
  await setPublished('saved-owned', true);
  writeFileSync(
    process.env.LOCAL_APPS_ROUTES_PATH!,
    JSON.stringify([
      { hostname: 'untouched-user.localhost', port: 18096, pid: 0 },
      { hostname: 'saved-owned.localhost', port: 18095, pid: 0 },
    ])
  );
  const status = await (await api('/api/v1/status')).json();
  const row = (name: string) => status.apps.find((a: any) => a.name === name);
  expect(row('untouched-user').published).toBe(false);
  expect(row('saved-owned').published).toBe(false);
});
