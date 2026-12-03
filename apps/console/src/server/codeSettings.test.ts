// @vitest-environment node
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedOrg } from '../../../../packages/rt-client/test/org-fixture';
import {
  fakeHead,
  HASH_1,
  SHA_A,
  writeTrustCopy,
  writeTrustRecord,
} from '../../../../packages/rt-client/test/trust-fixture';
import {
  boardLoopbackOrigin,
  codeSettingsRoutes,
  createLiveCodeBoard,
  type CodeBoard,
  type FetchLike,
} from './codeSettings';
import type { PushOrg } from './settingsSync';

const KEY = 'board.code.ready';
const URL_BASE = 'http://localhost/api/settings/code';

// Invented types: just enough for a ready function to check against.
const TYPES = [
  'declare type CodeMR = { title: string; slack: { posted: boolean } };',
  'declare type CodeCtx = { me: string | null };',
  "declare type ReadyAction = { kind: 'slack' } | { kind: 'clearDraft' };",
  'declare type ReadyConfig = { ready: string | null; actions: ReadyAction[] };',
].join('\n');
const DEFAULT_TS =
  "export default function (mr: CodeMR, ctx: CodeCtx): ReadyConfig {\n  return { ready: mr.slack.posted ? 'posted in Slack' : null, actions: [] };\n}\n";
const VALID_TS =
  "export default function (mr: CodeMR): ReadyConfig {\n  return { ready: mr.title.startsWith('WIDGET') ? 'named' : null, actions: [{ kind: 'slack' }] };\n}\n";
const TYPE_ERROR_TS =
  'export default function (mr: CodeMR): ReadyConfig {\n  return mr.slack.posted;\n}\n';

const PUSHED = {
  status: 200 as const,
  body: {
    ok: true as const,
    result: { committed: true, pushed: true, error: null, skipped: null },
  },
};

let home: string;
let prior: string | undefined;

beforeEach(() => {
  prior = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), 'console-code-')));
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = prior;
  rmSync(home, { recursive: true, force: true });
});

const orgDir = () => join(home, '.mattstack', 'orgs', 'acme');
const codePath = (ext: 'ts' | 'js') =>
  join(orgDir(), 'mattstack', 'teams', 'widgets', 'code', `${KEY}.${ext}`);

/** A signed (layout 6) or unsigned (5) org with the widgets team served from the tree. */
function world(layout = 6, username = 'dev2'): void {
  seedOrg({
    org: 'acme',
    layout,
    username,
    roles: {
      owners: ['boss'],
      admins: [],
      teams: { widgets: { owners: ['dev2'] } },
    },
    roster: [{ username, teams: ['widgets'] }],
    teams: { widgets: {} },
  });
  fakeHead('acme', SHA_A);
  if (layout < 6) return;
  writeTrustRecord('acme', {
    serve: {
      org: { mode: 'tree', head: SHA_A },
      'team:widgets': { mode: 'tree', head: SHA_A },
    },
    scopes: {
      org: { manifestHash: HASH_1, seq: 1, commit: SHA_A },
      'team:widgets': { manifestHash: HASH_1, seq: 1, commit: SHA_A },
    },
  });
  signedCopy({});
}

const codeRel = (ext: 'ts' | 'js') =>
  `mattstack/teams/widgets/code/${KEY}.${ext}`;

/** The team's signed copy, which a tree-served team's code is read from. */
function signedCopy(files: Record<string, string>): void {
  writeTrustCopy('acme', 'team:widgets', HASH_1, {
    'mattstack/teams/widgets/settings.team.jsonc': '{}\n',
    ...files,
  });
}

function board(over: Partial<CodeBoard> = {}): CodeBoard {
  return {
    types: async () => ({ types: TYPES, defaults: { [KEY]: DEFAULT_TS } }),
    preview: async () => ({
      status: 200,
      body: { ok: true, changed: [], unchanged: 3 },
    }),
    ...over,
  };
}

const offline: Partial<CodeBoard> = {
  types: async () => null,
  preview: async () => null,
};

function app(
  o: { board?: CodeBoard; pushOrg?: PushOrg; readOnly?: boolean } = {}
) {
  const pushOrg = o.pushOrg ?? vi.fn<PushOrg>(async () => PUSHED);
  return {
    app: codeSettingsRoutes({
      board: o.board ?? board(),
      pushOrg,
      readOnly: o.readOnly,
    }),
    pushOrg,
  };
}

const local = { host: 'localhost', 'content-type': 'application/json' };
const send = (method: string, path: string, body?: unknown) =>
  new Request(`${URL_BASE}${path}`, {
    method,
    headers: local,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const jsFor = (ts: string) =>
  `// source-sha256: ${createHash('sha256').update(ts).digest('hex')}\n"use strict";\nexports.default = function () { return null; };\n`;

/** A pair in the clone's working tree: what a save writes before its push. */
function clonePair(ts: string): void {
  mkdirSync(dirname(codePath('ts')), { recursive: true });
  writeFileSync(codePath('ts'), ts);
  writeFileSync(codePath('js'), jsFor(ts));
}

const getBody = async () =>
  (await (
    await app().app.request(send('GET', `/${KEY}?team=widgets`))
  ).json()) as Record<string, unknown>;

describe('GET /api/settings/code/:key', () => {
  it('with no team code answers none and the default', async () => {
    world();
    const res = await app().app.request(send('GET', `/${KEY}?team=widgets`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      state: 'none',
      ts: DEFAULT_TS,
      defaultTs: DEFAULT_TS,
      types: TYPES,
      canEdit: true,
      readOnlyReason: null,
      diagnostics: [],
      unpublished: null,
      file: `mattstack/teams/widgets/code/${KEY}.ts`,
    });
  });

  it("with no team code, the editor starts on the team's old values as code, so a save keeps its ready actions", async () => {
    world();
    const old = JSON.stringify({ 'board.readyActions': [{ kind: 'slack' }] });
    const store = join(
      orgDir(),
      'mattstack',
      'teams',
      'widgets',
      'settings.team.jsonc'
    );
    writeFileSync(store, old);
    signedCopy({ 'mattstack/teams/widgets/settings.team.jsonc': old });
    const body = await getBody();
    expect(body.state).toBe('none');
    expect(body.defaultTs).toBe(DEFAULT_TS);
    expect(body.ts).toContain('board.ready and board.readyActions');
    expect(body.ts).toContain('{ kind: "slack" }');
  });

  it('a save the push has not published yet is what the editor shows, marked unpublished', async () => {
    world();
    clonePair(VALID_TS);
    const body = await getBody();
    expect(body).toMatchObject({
      state: 'none',
      ts: VALID_TS,
      unpublished: { ts: VALID_TS },
    });
  });

  it('a removal the push has not published yet shows the default, marked unpublished', async () => {
    world();
    signedCopy({ [codeRel('ts')]: VALID_TS, [codeRel('js')]: jsFor(VALID_TS) });
    const body = await getBody();
    expect(body).toMatchObject({
      state: 'ok',
      ts: DEFAULT_TS,
      unpublished: { ts: null },
    });
  });

  it("a held team's clone code is never loaded into the editor as an edit", async () => {
    world();
    writeTrustRecord('acme', {
      serve: {
        org: { mode: 'tree', head: SHA_A },
        'team:widgets': { mode: 'held' },
      },
    });
    clonePair(VALID_TS);
    const body = await getBody();
    expect(body).toMatchObject({
      state: 'held',
      ts: DEFAULT_TS,
      unpublished: null,
    });
  });

  it('a clone that holds the signed pair is not marked', async () => {
    world();
    signedCopy({ [codeRel('ts')]: VALID_TS, [codeRel('js')]: jsFor(VALID_TS) });
    clonePair(VALID_TS);
    const body = await getBody();
    expect(body).toMatchObject({
      state: 'ok',
      ts: VALID_TS,
      unpublished: null,
    });
  });

  it("with an incomplete pair answers the team's .ts and its diagnostics", async () => {
    world();
    mkdirSync(dirname(codePath('ts')), { recursive: true });
    writeFileSync(codePath('ts'), TYPE_ERROR_TS);
    signedCopy({ [codeRel('ts')]: TYPE_ERROR_TS });
    const res = await app().app.request(send('GET', `/${KEY}?team=widgets`));
    const body = (await res.json()) as {
      state: string;
      ts: string;
      diagnostics: unknown[];
    };
    expect(body.state).toBe('incomplete');
    expect(body.ts).toBe(TYPE_ERROR_TS);
    expect(body.diagnostics.length).toBeGreaterThan(0);
  });

  it('says why a member cannot edit', async () => {
    world(6, 'someone');
    const body = (await (
      await app().app.request(send('GET', `/${KEY}?team=widgets`))
    ).json()) as { canEdit: boolean; readOnlyReason: string };
    expect(body.canEdit).toBe(false);
    expect(body.readOnlyReason).toMatch(/dev2/);
  });

  it('on an unsigned org nobody can edit, and it says so', async () => {
    world(5);
    const body = (await (
      await app().app.request(send('GET', `/${KEY}?team=widgets`))
    ).json()) as { state: string; canEdit: boolean; readOnlyReason: string };
    expect(body.state).toBe('unsigned');
    expect(body.canEdit).toBe(false);
    expect(body.readOnlyReason).toMatch(/signed org data/);
  });

  it('answers board-offline when the board does not answer', async () => {
    world();
    const res = await app({ board: board(offline) }).app.request(
      send('GET', `/${KEY}?team=widgets`)
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'board-offline' });
  });

  it('refuses a team name that is not one', async () => {
    world();
    const res = await app().app.request(send('GET', `/${KEY}?team=../org`));
    expect(res.status).toBe(400);
  });

  it('answers 404 for a key that is not a code setting', async () => {
    world();
    const res = await app().app.request(
      send('GET', '/board.title?team=widgets')
    );
    expect(res.status).toBe(404);
  });

  it('refuses a request that is not local', async () => {
    world();
    const res = await app().app.request(
      new Request(`${URL_BASE}/${KEY}?team=widgets`, {
        headers: { host: 'board.example.test' },
      })
    );
    expect(res.status).toBe(403);
  });
});

describe('GET /api/settings/code', () => {
  type List = {
    team: string | null;
    settings: { key: string; signature: unknown; state: string | null }[];
    replaced: Record<string, { by: string[]; still: string[] }>;
  };
  const list = async (a: ReturnType<typeof app>['app']) =>
    (await (await a.request(send('GET', '?team=widgets'))).json()) as List;

  it('lists the three board code settings with their signatures and state', async () => {
    world();
    const body = await list(app().app);
    expect(body.team).toBe('widgets');
    expect(body.settings.map(s => s.key)).toEqual([
      'board.code.ready',
      'board.code.authorTurn',
      'board.code.reviewerTurn',
    ]);
    expect(body.settings[0]).toMatchObject({
      signature: { params: ['CodeMR', 'CodeCtx'], returns: 'ReadyConfig' },
      state: 'none',
    });
    expect(body.replaced).toEqual({});
  });

  it('names the old keys a saved ready function replaces, once signed', async () => {
    world();
    const { app: a } = app();
    const saved = await a.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(saved.status).toBe(200);
    // Code runs only once signed: stand in for the push and acceptance.
    signedCopy({
      [codeRel('ts')]: readFileSync(codePath('ts'), 'utf8'),
      [codeRel('js')]: readFileSync(codePath('js'), 'utf8'),
    });
    const body = await list(a);
    expect(body.settings.find(s => s.key === KEY)?.state).toBe('ok');
    expect(body.replaced).toEqual({
      'board.ready': { by: [KEY], still: [] },
      'board.readyActions': { by: [KEY], still: [] },
    });
  });

  it('refuses a team name that is not one', async () => {
    world();
    const res = await app().app.request(send('GET', '?team=../org'));
    expect(res.status).toBe(400);
  });

  it('refuses a request that is not local', async () => {
    world();
    const res = await app().app.request(
      new Request(`${URL_BASE}?team=widgets`, {
        headers: { host: 'board.example.test' },
      })
    );
    expect(res.status).toBe(403);
  });
});

describe('POST /api/settings/code/:key/check', () => {
  it('answers the type errors', async () => {
    world();
    const res = await app().app.request(
      send('POST', `/${KEY}/check`, { ts: TYPE_ERROR_TS })
    );
    expect(res.status).toBe(200);
    const { diagnostics } = (await res.json()) as { diagnostics: unknown[] };
    expect(diagnostics.length).toBeGreaterThan(0);
  });

  it('answers the module-shape refusals the compiler makes', async () => {
    world();
    const res = await app().app.request(
      send('POST', `/${KEY}/check`, {
        ts: `import x from 'y';\n${VALID_TS}`,
      })
    );
    const { diagnostics } = (await res.json()) as {
      diagnostics: { message: string }[];
    };
    expect(diagnostics.some(d => /import/i.test(d.message))).toBe(true);
  });

  it('answers no diagnostics for valid code', async () => {
    world();
    const res = await app().app.request(
      send('POST', `/${KEY}/check`, { ts: VALID_TS })
    );
    expect(await res.json()).toEqual({ diagnostics: [] });
  });

  it('answers board-offline when the board does not answer', async () => {
    world();
    const res = await app({ board: board(offline) }).app.request(
      send('POST', `/${KEY}/check`, { ts: VALID_TS })
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'board-offline' });
  });
});

describe('POST /api/settings/code/:key/preview', () => {
  it("compiles and answers the board's preview", async () => {
    world();
    const preview = vi.fn<CodeBoard['preview']>(async () => ({
      status: 200,
      body: { ok: true, changed: [], unchanged: 3 },
    }));
    const res = await app({ board: board({ preview }) }).app.request(
      send('POST', `/${KEY}/preview`, { ts: VALID_TS })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, changed: [], unchanged: 3 });
    const [key, js] = preview.mock.calls[0]!;
    expect(key).toBe(KEY);
    expect(js.startsWith('// source-sha256: ')).toBe(true);
  });

  it('answers the diagnostics when the code does not compile', async () => {
    world();
    const res = await app().app.request(
      send('POST', `/${KEY}/preview`, { ts: 'export const x = 1;\n' })
    );
    expect(res.status).toBe(422);
  });

  it('answers board-offline when the board does not answer', async () => {
    world();
    const res = await app({ board: board(offline) }).app.request(
      send('POST', `/${KEY}/preview`, { ts: VALID_TS })
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'board-offline' });
  });
});

describe('PUT /api/settings/code/:key', () => {
  it('refuses code with a type error and writes nothing', async () => {
    world();
    const { app: a, pushOrg } = app();
    const res = await a.request(
      send('PUT', `/${KEY}`, { ts: TYPE_ERROR_TS, team: 'widgets' })
    );
    expect(res.status).toBe(422);
    const { diagnostics } = (await res.json()) as { diagnostics: unknown[] };
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(pushOrg).not.toHaveBeenCalled();
  });

  it('refuses on an unsigned org, saying team code needs signed org data', async () => {
    world(5);
    const { app: a, pushOrg } = app();
    const res = await a.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /signed org data/
    );
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(pushOrg).not.toHaveBeenCalled();
  });

  it('writes both files and pushes the org', async () => {
    world();
    const { app: a, pushOrg } = app();
    const res = await a.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: true, push: PUSHED.body });
    expect(readFileSync(codePath('ts'), 'utf8')).toBe(VALID_TS);
    const js = readFileSync(codePath('js'), 'utf8');
    expect(js.split('\n')[0]).toBe(
      `// source-sha256: ${createHash('sha256').update(VALID_TS).digest('hex')}`
    );
    expect(pushOrg).toHaveBeenCalledWith('acme');
  });

  it('a saved write whose push fails still says it saved, with the push error', async () => {
    world();
    const failed = { status: 409 as const, body: { error: 'rebase conflict' } };
    const { app: a } = app({ pushOrg: vi.fn<PushOrg>(async () => failed) });
    const res = await a.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(await res.json()).toEqual({ saved: true, push: failed.body });
    expect(existsSync(codePath('ts'))).toBe(true);
  });

  it("refuses a member's save with the role message", async () => {
    world(6, 'someone');
    const { app: a, pushOrg } = app();
    const res = await a.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(/dev2/);
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(pushOrg).not.toHaveBeenCalled();
  });

  it('refuses a team name that is not one', async () => {
    world();
    const res = await app().app.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: '../org' })
    );
    expect(res.status).toBe(400);
  });

  it('answers board-offline and writes nothing when the board does not answer', async () => {
    world();
    const res = await app({ board: board(offline) }).app.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(res.status).toBe(503);
    expect(existsSync(codePath('ts'))).toBe(false);
  });
});

describe('DELETE /api/settings/code/:key', () => {
  it('removes both files and pushes', async () => {
    world();
    const { app: a, pushOrg } = app();
    await a.request(send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' }));
    const res = await a.request(send('DELETE', `/${KEY}?team=widgets`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: true, push: PUSHED.body });
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(existsSync(codePath('js'))).toBe(false);
    expect(pushOrg).toHaveBeenCalledTimes(2);
  });

  it('refuses a team name that is not one', async () => {
    world();
    const res = await app().app.request(send('DELETE', `/${KEY}?team=../org`));
    expect(res.status).toBe(400);
  });

  it("refuses a member's removal with the role message", async () => {
    world(6, 'someone');
    const res = await app().app.request(send('DELETE', `/${KEY}?team=widgets`));
    expect(res.status).toBe(403);
  });
});

describe('the design fixture', () => {
  it('GET says nobody can edit, and why', async () => {
    world();
    const body = (await (
      await app({ readOnly: true }).app.request(
        send('GET', `/${KEY}?team=widgets`)
      )
    ).json()) as { canEdit: boolean; readOnlyReason: string };
    expect(body.canEdit).toBe(false);
    expect(body.readOnlyReason).toBe('the design fixture is read-only');
  });

  it('refuses a save and writes nothing', async () => {
    world();
    const res = await app({ readOnly: true }).app.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(res.status).toBe(403);
    expect(existsSync(codePath('ts'))).toBe(false);
  });

  it('still checks and previews an edit, and refuses a removal', async () => {
    world();
    const { app: a, pushOrg } = app({ readOnly: true });
    const check = await a.request(
      send('POST', `/${KEY}/check`, { ts: VALID_TS })
    );
    const preview = await a.request(
      send('POST', `/${KEY}/preview`, { ts: VALID_TS })
    );
    const del = await a.request(send('DELETE', `/${KEY}?team=widgets`));
    expect([check.status, preview.status, del.status]).toEqual([200, 200, 403]);
    expect(pushOrg).not.toHaveBeenCalled();
  });
});

describe('refusal order and edges', () => {
  it('a write that is not local is refused', async () => {
    world();
    const res = await app().app.request(
      new Request(`${URL_BASE}/${KEY}`, {
        method: 'PUT',
        headers: {
          host: 'board.example.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ts: VALID_TS, team: 'widgets' }),
      })
    );
    expect(res.status).toBe(403);
    expect(existsSync(codePath('ts'))).toBe(false);
  });

  it("a member's save is refused for the role first, even with a type error or the board offline", async () => {
    world(6, 'someone');
    const typeError = await app().app.request(
      send('PUT', `/${KEY}`, { ts: TYPE_ERROR_TS, team: 'widgets' })
    );
    expect(typeError.status).toBe(403);
    const offlineSave = await app({ board: board(offline) }).app.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    expect(offlineSave.status).toBe(403);
  });

  it('a bad PUT body names team as optional', async () => {
    world();
    const res = await app().app.request(
      send('PUT', `/${KEY}`, { team: 'widgets' })
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      'team?: string'
    );
  });

  it('DELETE with nothing to remove still pushes, so a retry after a failed push lands the removal', async () => {
    world();
    const { app: a, pushOrg } = app();
    const res = await a.request(send('DELETE', `/${KEY}?team=widgets`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: false, push: PUSHED.body });
    expect(pushOrg).toHaveBeenCalledWith('acme');
  });
});

describe('boardLoopbackOrigin', () => {
  const status = (apps: unknown[]) =>
    vi.fn<FetchLike>(async () => Response.json({ apps }));

  function stateDir(port: unknown): string {
    const dir = join(home, 'deck');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'api.json'), JSON.stringify({ port }));
    return dir;
  }

  it("answers the board's loopback port from deck's status, never its display url", async () => {
    const fetchImpl = status([
      { name: 'console', port: 11001, url: 'https://console.mattstack' },
      { name: 'board', port: 11006, url: 'https://board.mattstack' },
    ]);
    expect(
      await boardLoopbackOrigin({ stateDir: stateDir(7000), fetch: fetchImpl })
    ).toBe('http://127.0.0.1:11006');
    expect(fetchImpl.mock.calls[0]![0]).toBe(
      'http://127.0.0.1:7000/api/v1/status'
    );
  });

  it('answers null when deck is not running, names no board, or gives the board no port', async () => {
    expect(
      await boardLoopbackOrigin({
        stateDir: join(home, 'nowhere'),
        fetch: status([]),
      })
    ).toBeNull();
    expect(
      await boardLoopbackOrigin({ stateDir: stateDir(7000), fetch: status([]) })
    ).toBeNull();
    expect(
      await boardLoopbackOrigin({
        stateDir: stateDir(7000),
        fetch: status([
          { name: 'board', port: null, url: 'https://board.mattstack' },
        ]),
      })
    ).toBeNull();
    expect(
      await boardLoopbackOrigin({
        stateDir: stateDir(7000),
        fetch: vi.fn<FetchLike>(async () => {
          throw new Error('refused');
        }),
      })
    ).toBeNull();
  });
});

describe('createLiveCodeBoard', () => {
  const ORIGIN = 'http://127.0.0.1:11006';
  const live = (
    respond: (url: string, init?: RequestInit) => Response | Promise<Response>
  ) => {
    const fetchImpl = vi.fn<FetchLike>(async (input, init) =>
      respond(input, init)
    );
    return {
      board: createLiveCodeBoard({
        origin: async () => ORIGIN,
        fetch: fetchImpl,
      }),
      fetchImpl,
    };
  };

  it("reads the board's types from its loopback origin", async () => {
    const { board: b, fetchImpl } = live(() =>
      Response.json({
        version: 1,
        types: TYPES,
        defaults: { [KEY]: DEFAULT_TS },
      })
    );
    expect(await b.types()).toEqual({
      types: TYPES,
      defaults: { [KEY]: DEFAULT_TS },
    });
    expect(fetchImpl.mock.calls[0]![0]).toBe(`${ORIGIN}/code/types`);
  });

  it('reads types as offline on an error status, a body that is not JSON, the wrong shape, no board or a dead socket', async () => {
    for (const respond of [
      () => new Response('boom', { status: 500 }),
      () => new Response('<html>', { status: 200 }),
      () => Response.json({ types: 3 }),
      () => {
        throw new Error('ECONNREFUSED');
      },
    ])
      expect(await live(respond).board.types()).toBeNull();
    const none = createLiveCodeBoard({
      origin: async () => null,
      fetch: vi.fn<FetchLike>(),
    });
    expect(await none.types()).toBeNull();
  });

  it("passes the board's JSON answer through, refusals included", async () => {
    const ok = live(() =>
      Response.json({ ok: true, changed: [], unchanged: 2 })
    );
    expect(await ok.board.preview(KEY, 'js')).toEqual({
      status: 200,
      body: { ok: true, changed: [], unchanged: 2 },
    });
    const [url, init] = ok.fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${ORIGIN}/code/preview`);
    expect(JSON.parse(String(init!.body))).toEqual({ key: KEY, js: 'js' });
    const refused = live(() => new Response('body too large', { status: 413 }));
    expect(await refused.board.preview(KEY, 'js')).toEqual({
      status: 413,
      body: { error: 'body too large' },
    });
  });

  it('reads preview as offline for a board without the route, a server error, or a body that fails to arrive', async () => {
    for (const respond of [
      () => new Response('Not Found', { status: 404 }),
      () => new Response('<html>oops</html>', { status: 502 }),
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('reset'));
            },
          })
        ),
    ])
      expect(await live(respond).board.preview(KEY, 'js')).toBeNull();
  });
});

describe('code too large to save', () => {
  const huge = `// ${'x'.repeat(256 * 1024)}\n${DEFAULT_TS}`;

  it('check, preview and save refuse it with 413 and write nothing', async () => {
    world();
    const { app: a, pushOrg } = app();
    for (const [method, path, body] of [
      ['POST', `/${KEY}/check`, { ts: huge }],
      ['POST', `/${KEY}/preview`, { ts: huge }],
      ['PUT', `/${KEY}`, { ts: huge, team: 'widgets' }],
    ] as const) {
      const res = await a.request(send(method, path, body));
      expect(res.status).toBe(413);
    }
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(pushOrg).not.toHaveBeenCalled();
  });

  it('a body past the limit is refused before it is parsed, even with short code', async () => {
    world();
    const { app: a, pushOrg } = app();
    const padding = 'x'.repeat(1024 * 1024);
    for (const [method, path, body] of [
      ['POST', `/${KEY}/check`, { ts: VALID_TS, padding }],
      ['POST', `/${KEY}/preview`, { ts: VALID_TS, padding }],
      ['PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets', padding }],
    ] as const) {
      const res = await a.request(send(method, path, body));
      expect(res.status).toBe(413);
    }
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(pushOrg).not.toHaveBeenCalled();
  });
});

describe('a save or delete that waits on the push', () => {
  it("lifts Bun's idle timeout first, so the answer arrives after a long push", async () => {
    world();
    const timeout = vi.fn();
    const server = { timeout, requestIP: () => ({ address: '127.0.0.1' }) };
    const { app: a } = app();
    const saved = await a.request(
      send('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' }),
      undefined,
      server
    );
    expect(saved.status).toBe(200);
    const removed = await a.request(
      send('DELETE', `/${KEY}?team=widgets`),
      undefined,
      server
    );
    expect(removed.status).toBe(200);
    expect(timeout).toHaveBeenCalledTimes(2);
    expect(timeout).toHaveBeenCalledWith(expect.any(Request), 0);
  });
});

describe('a write from another site', () => {
  it('is refused before anything is written, even with these routes alone', async () => {
    world();
    const { app: a, pushOrg } = app();
    const crossSite = (method: string, path: string, body?: unknown) =>
      new Request(`${URL_BASE}${path}`, {
        method,
        headers: { ...local, origin: 'https://evil.example' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const put = await a.request(
      crossSite('PUT', `/${KEY}`, { ts: VALID_TS, team: 'widgets' })
    );
    const del = await a.request(crossSite('DELETE', `/${KEY}?team=widgets`));
    expect([put.status, del.status]).toEqual([403, 403]);
    expect(existsSync(codePath('ts'))).toBe(false);
    expect(pushOrg).not.toHaveBeenCalled();
  });
});
