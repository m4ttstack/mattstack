import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';

import { brand } from '@mattstack/brand/names';
import {
  bareName,
  MATTSTACK_TLD,
  readRoutes,
  readServices,
  type PortlessRoute,
} from '../../core/discover.ts';
import { removeRoutes } from '../../core/routes-writer.ts';
import {
  clearOverride,
  forgetAppSettings,
  getLive,
  getOverride,
  renameAppSettings,
} from '../../core/settings.ts';
import type { CfDns } from '../edge/cf-dns.ts';
import { renameOAuth } from '../edge/oauth.ts';
import type { EdgeProxy } from '../edge/portless.ts';
import type { RailwayDriver } from '../edge/railway.ts';
import { disableRemote } from '../edge/remote.ts';
import type { TunnelDriver } from '../edge/tunnel.ts';
import {
  installLive,
  kickstartLive,
  stopLive,
  withLiveLock,
  type LiveDeps,
} from '../live/engine.ts';
import { allocatePort } from '../registry/allocate.ts';
import {
  MATTSTACK_REGISTRAR,
  type BundleCatalog,
} from '../registry/bundle-catalog.ts';
import { setCatalogReport } from '../registry/catalog-report.ts';
import { readDeckManifest } from '../registry/deck-manifest.ts';
import {
  authorizeStructural,
  PLATFORM_REFUSAL,
} from '../registry/lifecycle.ts';
import { ingestManifest, removeIcon } from '../registry/manifest.ts';
import {
  addIssue,
  clearIssues,
  deleteRecord,
  getRecord,
  isEnabled,
  isMattstackOwned,
  listRecords,
  putRecord,
  reloadRegistry,
  type AppRecord,
  type SyncIssue,
} from '../registry/records.ts';
import {
  bundleBinaryPath,
  dataDir,
  notServedHere,
  resolveFlavor,
  serveShape,
  type ResolvedShape,
  type ServeShapeDeps,
} from '../registry/serve-shape.ts';
import { serviceEnv } from '../registry/service-env.ts';
import { composeServicePath, resolveProgram } from '../services/exec-env.ts';
import type { DeckOwner } from '../services/helper-owner.ts';
import { installedMatches } from '../services/installed.ts';
import {
  isPlatformManagedBy,
  LABEL_PREFIX,
  LEGACY_PLATFORM_NAME,
  PLATFORM_NAME,
  type ServiceManager,
  type ServiceSpec,
} from '../services/manager.ts';
import { getPlatformSettings } from './platform-settings.ts';
import { logsDir } from './state.ts';
import { safeRecord } from './status.ts';
import { reconcileMattstackTld } from './tld-reconcile.ts';

export interface Drivers {
  manager: ServiceManager;
  edge: EdgeProxy;
  /** Only needed to remove a remote app: unregisterApp/removeManagedApps flip it back via disableRemote first. Resolved once per request via resolveRemoteDrivers (src/edge/remote.ts). */
  railway?: RailwayDriver;
  dns?: CfDns;
  /** Only needed for the edge teardown call in `deck uninstall`; see src/cli/setup.ts. */
  tunnel?: TunnelDriver;
  /** Live launchd view in production; absent means a hand-installed deck under its record's label. */
  deckOwner?: DeckOwner;
  /**
   * Settles when the first boot sweep has finished; production caps it with
   * bootSweepGate so it always settles. The sweep creates every catalog row,
   * and the launcher treats its first 200 from /api/apps as the whole
   * catalog, so /api/apps and an `enabled` PATCH wait on it before reading
   * the rows.
   */
  bootSweep?: Promise<void>;
}

export interface RegisterInput {
  name: string;
  managedBy?: string;
  command?: string[];
  workingDirectory?: string;
  env?: Record<string, string>;
  /** For services someone runs themselves: route only, no launchd supervision. */
  staticPort?: number;
  /** A declared port for a supervised service (manifest register); wins over allocation. */
  port?: number;
  /** Record-only creation: no driver calls. Used by bootstrap catch-up and migrate. */
  adopt?: boolean;
}

export type FlowResult = { status: number; body: unknown };

const NAME_RE = /^[a-z0-9][a-z0-9.-]*$/;

/** Test seam: overrides the resolver's mode read; production leaves it unset. */
export let serveShapeDeps: ServeShapeDeps = {};
export function setServeShapeDeps(deps: ServeShapeDeps): void {
  serveShapeDeps = deps;
}

export let liveSweepDeps: LiveDeps = {};
export function setLiveSweepDeps(deps: LiveDeps): void {
  liveSweepDeps = deps;
}

interface BuiltSpec {
  spec: ServiceSpec;
  createdCwd: boolean;
}

/**
 * launchd does not search PATH for `ProgramArguments[0]`, so argv0 must be
 * absolute in the plist, and it is resolved again on every render so an
 * interpreter that moves is picked up by the next render.
 *
 * Throws rather than naming a program or a working directory that does not
 * exist: launchd declines such a job (exit 78 for a missing cwd) without
 * logging anything, so writing it anyway produces an app that is silently down.
 */
function buildSpec(record: AppRecord, shape: ResolvedShape): BuiltSpec {
  const env = serviceEnv(record);
  const path = env.PATH ?? composeServicePath();
  const [argv0, ...rest] = shape.command;
  const program = resolveProgram(argv0!, path);
  if (!program)
    throw new Error(`${argv0} not found on the service PATH (${path})`);
  const createdCwd = ensureWorkingDirectory(record, shape.cwd);
  return {
    spec: {
      label: record.label!,
      programArguments: [program, ...rest],
      workingDirectory: shape.cwd,
      environment: { ...env, PATH: path },
      stdoutPath: join(logsDir(), `${record.name}.out.log`),
      stderrPath: join(logsDir(), `${record.name}.err.log`),
    },
    createdCwd,
  };
}

/** Deck owns only a mattstack app's data dir; creating anyone else's missing
    dir would hide a deleted checkout behind an empty one. */
function missingCwdRefusal(record: AppRecord, cwd: string): string | null {
  if (existsSync(cwd)) return null;
  if (isMattstackOwned(record) && cwd === dataDir(record.name)) return null;
  return `working directory ${cwd} does not exist`;
}

function ensureWorkingDirectory(record: AppRecord, cwd: string): boolean {
  if (existsSync(cwd)) return false;
  const refusal = missingCwdRefusal(record, cwd);
  if (refusal) throw new Error(refusal);
  mkdirSync(cwd, { recursive: true });
  return true;
}

function specFor(record: AppRecord, shape: ResolvedShape): ServiceSpec {
  return buildSpec(record, shape).spec;
}

/**
 * Loud degradation: run a driver call, convert failure into a recorded issue.
 * A success clears that source's issue again — a badge for a sync failure that
 * a later sync fixed is a lie, and it would otherwise be permanent.
 */
async function tryDriver(
  name: string,
  source: 'portless' | 'launchd',
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
    clearIssues(name, source);
  } catch (err) {
    addIssue(name, {
      source,
      message: String(err).slice(0, 300),
      at: new Date().toISOString(),
    });
  }
}

/**
 * Same as tryDriver, but for teardown-phase calls where the record that
 * should receive the issue may not exist under its current cache key by the
 * time we'd call addIssue (rename deletes the old key; a same-name edit is
 * about to overwrite it via putRecord). Callers merge the returned issue onto
 * whatever record object actually gets persisted, instead of losing it.
 */
async function runDriver(
  source: 'portless' | 'launchd',
  fn: () => Promise<void>
): Promise<SyncIssue | null> {
  try {
    await fn();
    return null;
  } catch (err) {
    return {
      source,
      message: String(err).slice(0, 300),
      at: new Date().toISOString(),
    };
  }
}

/**
 * What already holds `port`: another record, a portless route, or a launchd
 * service other than `excludeName`'s own, named for a refusal message.
 * `allocatePort` never sees a caller-declared or catalog port, so nothing
 * else guards against handing out a port a real process is already bound to.
 */
async function portHolder(
  port: number,
  excludeName: string,
  routes: PortlessRoute[]
): Promise<string | null> {
  const record = listRecords().find(
    r => r.name !== excludeName && r.port === port
  );
  if (record) return record.name;
  const tlds = getPlatformSettings().tlds;
  const route = routes.find(
    r => bareName(r.hostname, tlds) !== excludeName && r.port === port
  );
  if (route) return route.hostname;
  const ownLabel = `${LABEL_PREFIX}${excludeName}`;
  const service = (await readServices()).find(
    s => s.label !== ownLabel && s.port === port
  );
  return service?.label ?? null;
}

/** Guards a manifest-declared SERVICE port (`registerApp`'s `input.port`,
    `editApp`'s `patch.port`). */
async function portCollides(
  port: number,
  excludeName: string,
  routes: PortlessRoute[]
): Promise<boolean> {
  return (await portHolder(port, excludeName, routes)) !== null;
}

export async function registerApp(
  input: RegisterInput,
  drivers: Drivers
): Promise<FlowResult> {
  const name = input.name?.trim() ?? '';
  if (!NAME_RE.test(name)) return { status: 400, body: { error: 'bad name' } };
  const isService = input.staticPort === undefined;
  if (isService && (!input.command?.length || !input.workingDirectory)) {
    return {
      status: 400,
      body: { error: 'command + workingDirectory, or staticPort, required' },
    };
  }
  const routes = readRoutes();
  // Adoption means the route/service ALREADY exists out there (bootstrap wrote
  // its own alias moments earlier; migrate adopts years-old ones), so in adopt
  // mode only a registry-record collision counts as taken. A fresh registration
  // checks both. Without this split, bootstrapSelf's record catch-up sees the
  // alias the REAL portless driver just wrote and 409s against itself.
  const taken =
    getRecord(name) ||
    (!input.adopt &&
      routes.some(
        r => bareName(r.hostname, getPlatformSettings().tlds) === name
      ));
  if (taken) return { status: 409, body: { error: 'name taken', name } };

  let port = input.staticPort ?? input.port;
  if (port === undefined) {
    const allocated = allocatePort(listRecords(), routes, await readServices());
    if (allocated === null)
      return { status: 507, body: { error: 'port range exhausted' } };
    port = allocated;
  } else if (input.staticPort === undefined) {
    // A manifest-declared SERVICE port bypasses allocatePort's conflict
    // detection entirely, so it needs its own collision check here. staticPort
    // (external apps routing to something the user already runs) is exempt --
    // that's an intentional route onto someone else's process.
    if (await portCollides(port, name, routes)) {
      return { status: 409, body: { error: 'port in use', port } };
    }
  }

  const record: AppRecord = {
    name,
    managedBy: input.managedBy ?? 'user',
    port,
    kind: isService ? 'service' : 'external',
    ...(isService && {
      command: input.command,
      workingDirectory: input.workingDirectory,
      env: input.env,
      label: `${LABEL_PREFIX}${name}`,
    }),
    createdAt: new Date().toISOString(),
  };
  putRecord(record);

  if (!input.adopt) {
    mkdirSync(logsDir(), { recursive: true });
    if (isService && !notServedHere(record, serveShapeDeps)) {
      const shape = serveShape(record, serveShapeDeps);
      if (shape)
        await tryDriver(name, 'launchd', () =>
          drivers.manager.install(specFor(record, shape))
        );
    }
    await tryDriver(name, 'portless', () =>
      drivers.edge.alias(name, record.port)
    );
  }
  return { status: 201, body: { record: getRecord(name) } };
}

/** True when `app` exists on the board only as a portless route (a
    hand-registered alias, or the remnant of a removed app) with no registry
    record behind it. Publish and delete both accept these names: a row the
    board renders must be actionable, record or not. */
function routeServes(app: string, port: number): boolean {
  const tlds = getPlatformSettings().tlds;
  return readRoutes().some(
    r => r.port === port && bareName(r.hostname, tlds) === app
  );
}

export function knownRouteApp(app: string): boolean {
  const tlds = getPlatformSettings().tlds;
  return readRoutes().some(r => bareName(r.hostname, tlds) === app);
}

/**
 * Shared by unregisterApp and removeManagedApps: when a record is in remote
 * (Railway) mode, flip it back to local BEFORE the caller runs teardownRecord.
 * A non-null return means the flip failed and the remove must abort right
 * there -- never proceed to teardownRecord, or the Railway service is orphaned.
 */
async function flipRemoteBack(
  record: AppRecord,
  drivers: Drivers
): Promise<FlowResult | null> {
  if (!record.remote) return null;
  if (!drivers.railway || !drivers.dns) {
    throw new Error(
      `remote drivers missing: cannot remove remote app ${record.name}`
    );
  }
  const flip = await disableRemote(record.name, {
    railway: drivers.railway,
    dns: drivers.dns,
  });
  return flip.status === 200 ? null : flip;
}

/** Every route a name owns. portless's alias removal only matches the TLDs
    its own proxy runs with, so it can miss the name.mattstack host deck
    writes itself (reconcileMattstackTld); that one is dropped from the
    route table directly. */
function removeNameRoutes(
  name: string,
  drivers: Drivers
): Promise<SyncIssue | null> {
  return runDriver('portless', async () => {
    await drivers.edge.removeAlias(name);
    await removeRoutes(name, getPlatformSettings().tlds);
  });
}

/** Refused while deck.apps is unreadable; the removal still stands. */
function forgetSettings(name: string): void {
  try {
    forgetAppSettings(name);
  } catch (err) {
    console.warn(`deck: could not drop ${name} from deck.apps`, err);
  }
}

/** Shared by unregisterApp and removeManagedApps: tears down a record's launchd service and routes. */
async function teardownRecord(
  record: AppRecord,
  drivers: Drivers
): Promise<{ ok: boolean; issues: SyncIssue[] }> {
  const issues: SyncIssue[] = [];
  if (getLive(record.name)) {
    const issue = await runDriver('launchd', async () => {
      await stopLive(record.name, drivers.manager, liveSweepDeps);
    });
    if (issue) issues.push(issue);
  }
  if (issues.length === 0 && record.kind === 'service' && record.label) {
    const issue = await runDriver('launchd', () =>
      drivers.manager.uninstall(record.label!)
    );
    if (issue) issues.push(issue);
  }
  // The board renders a row only while a route exists, so a service that
  // failed to uninstall keeps its routes: the kept record and its issue badge
  // stay on the board instead of vanishing with the evidence of failure.
  if (issues.length === 0) {
    const portlessIssue = await removeNameRoutes(record.name, drivers);
    if (portlessIssue) issues.push(portlessIssue);
  }

  if (issues.length > 0) {
    for (const issue of issues) addIssue(record.name, issue);
    return { ok: false, issues };
  }
  deleteRecord(record.name);
  removeIcon(record.name);
  forgetSettings(record.name);
  return { ok: true, issues };
}

/** Routes a name still holds, named with the live process that owns each. */
function heldRoutes(name: string): string {
  const tlds = getPlatformSettings().tlds;
  return readRoutes()
    .filter(r => bareName(r.hostname, tlds) === name)
    .map(r => `${r.hostname} (pid ${r.pid})`)
    .join(', ');
}

export async function unregisterApp(
  name: string,
  caller: string,
  force: boolean,
  drivers: Drivers
): Promise<FlowResult> {
  const record = getRecord(name);
  if (!record) {
    if (!knownRouteApp(name))
      return { status: 404, body: { error: 'unknown app' } };
    // A helper-only machine has no self record, so deck's own row is
    // route-only; removing its routes would take the board down with it.
    if (name === PLATFORM_NAME || name === LEGACY_PLATFORM_NAME)
      return {
        status: 409,
        body: {
          error: 'managed',
          managedBy: PLATFORM_NAME,
          message: PLATFORM_REFUSAL,
        },
      };
    // Route-only teardown: no registry record, no launchd service -- the
    // routes ARE the row, so removing them is the whole job. No
    // structural authorization either, matching the publish endpoint's
    // treatment of route-only names.
    const issue = await removeNameRoutes(name, drivers);
    if (issue)
      return { status: 200, body: { ok: false, error: issue.message } };
    if (knownRouteApp(name))
      return {
        status: 200,
        body: {
          ok: false,
          error: `still routed by a running process: ${heldRoutes(name)}`,
        },
      };
    forgetSettings(name);
    return { status: 200, body: { ok: true } };
  }
  const verdict = authorizeStructural(record, caller, force);
  if (!verdict.ok) return { status: verdict.status, body: verdict.body };

  const flipFailure = await flipRemoteBack(record, drivers);
  if (flipFailure) return flipFailure;

  const { ok, issues } = await teardownRecord(record, drivers);
  return { status: 200, body: ok ? { ok: true } : { ok: false, issues } };
}

/** Deck's own record keeps the label `deck setup` installed, which a
    helper-owned machine no longer loads, so the platform restarts under
    whichever deck launchd reports running. */
export async function kickstartLabelFor(
  record: AppRecord,
  drivers: Drivers
): Promise<string | undefined> {
  if (!isPlatformManagedBy(record.managedBy)) return record.label;
  return (await drivers.deckOwner?.runningLabel()) ?? record.label;
}

/** A helper-only machine may have no self record at all, and deck still restarts. */
export async function restartLabelFor(
  name: string,
  drivers: Drivers
): Promise<string | undefined> {
  const record = getRecord(name);
  if (record) return kickstartLabelFor(record, drivers);
  if (name !== PLATFORM_NAME) return undefined;
  return (await drivers.deckOwner?.runningLabel()) ?? undefined;
}

/**
 * Bulk lifecycle verb behind `deck restart --managed`: the app calls this on
 * its own version-change kickstart (installer spec §8), so it targets every
 * non-user record directly -- the verb itself is the authorization boundary,
 * the way a single-app `--force` is.
 */
export async function restartManagedApps(
  drivers: Drivers
): Promise<FlowResult> {
  const managed = listRecords().filter(
    r => r.managedBy !== 'user' && !isPlatformManagedBy(r.managedBy)
  );
  const restarted: string[] = [];
  const failed: Array<{ name: string; error: string }> = [];
  for (const record of managed) {
    if (record.kind !== 'service' || !record.label) continue;
    if (notServedHere(record, serveShapeDeps)) continue;
    if (!isEnabled(record)) continue;
    try {
      // kickstart signals failure via its boolean return (label not
      // installed), not by throwing — same contract the single-app
      // POST /apps/:name/restart route relies on.
      const ok =
        getLive(record.name) && resolveFlavor(serveShapeDeps).dev
          ? await kickstartLive(record.name, drivers.manager, liveSweepDeps)
          : await drivers.manager.kickstart(record.label);
      if (ok) restarted.push(record.name);
      else failed.push({ name: record.name, error: 'kickstart failed' });
    } catch (err) {
      failed.push({ name: record.name, error: String(err).slice(0, 300) });
    }
  }
  return { status: 200, body: { ok: failed.length === 0, restarted, failed } };
}

type SweepFailure = { name: string; error: string };

interface EnsuredCatalog {
  created: string[];
  adopted: string[];
  failed: SweepFailure[];
}

/** rt setup renames these legacy rows with `deck adopt <old> --as <new>`,
    which answers "name taken" once a row of the new name exists. */
const RENAMED_FROM: Record<string, string> = { board: 'mrs' };

/**
 * Every catalog app gets an rt row in either flavor, so a fresh machine
 * serves the catalog whichever app it opens first. Only prod (`adopt`) takes
 * over a same-named user row: dev serves the user's registrations as they
 * are. A route-only row, a catalog port something else holds, a legacy row
 * awaiting its rename, or an app whose binary this bundle does not ship is
 * reported, never written.
 */
async function ensureCatalogRows(
  catalog: BundleCatalog,
  helpersDir: string | null,
  drivers: Drivers,
  adopt: boolean
): Promise<EnsuredCatalog> {
  const out: EnsuredCatalog = { created: [], adopted: [], failed: [] };
  for (const [name, entry] of catalog) {
    const existing = getRecord(name);
    if (!existing) {
      if (!bundleBinaryPath(name, helpersDir)) {
        out.failed.push({
          name,
          error: `this bundle ships no Helpers/${name}`,
        });
        continue;
      }
      const legacy = RENAMED_FROM[name];
      if (legacy && getRecord(legacy)) {
        out.failed.push({
          name,
          error: `the legacy ${legacy} row becomes ${name} through \`deck adopt ${legacy} --as ${name}\``,
        });
        continue;
      }
      const holder = await portHolder(entry.port, name, readRoutes());
      if (holder) {
        out.failed.push({
          name,
          error: `catalog port ${entry.port} is held by ${holder}`,
        });
        continue;
      }
      putRecord({
        name,
        managedBy: MATTSTACK_REGISTRAR,
        port: entry.port,
        kind: 'service',
        label: `${LABEL_PREFIX}${name}`,
        createdAt: new Date().toISOString(),
      });
      await tryDriver(name, 'portless', () =>
        drivers.edge.alias(name, entry.port)
      );
      ingestManifest(name);
      out.created.push(name);
      continue;
    }
    // Nothing re-syncs an existing row, so a portless issue from a failed first
    // alias would stay forever. Read the routes rather than spawn portless here:
    // a boot-time portless call on a Mac whose proxy is not set up yet stalls
    // the sweep and sends the tray's watchdog into a restart loop.
    if (
      existing.issues?.some(i => i.source === 'portless') &&
      routeServes(name, existing.port)
    ) {
      clearIssues(name, 'portless');
    }
    if (!adopt || existing.managedBy !== 'user') continue;
    if (existing.kind !== 'service') {
      out.failed.push({
        name,
        error: `${name} is a route-only app; \`deck remove ${name}\` lets ${brand.displayName} serve it`,
      });
      continue;
    }
    putRecord(adoptedCatalogRow(existing));
    ingestManifest(name);
    out.adopted.push(name);
  }
  return out;
}

/** A registered checkout becomes the dev link, the way migrateManagedDevShape
    slims a row; without one the stored command stays and is flagged as legacy. */
function adoptedCatalogRow(record: AppRecord): AppRecord {
  const dir = record.workingDirectory;
  const parsed = !record.dev && dir ? readDeckManifest(dir) : null;
  const dev =
    record.dev ??
    (parsed?.ok && parsed.manifest.name === record.name
      ? { workingDirectory: dir! }
      : undefined);
  if (!dev) return { ...record, managedBy: MATTSTACK_REGISTRAR };
  return {
    ...record,
    managedBy: MATTSTACK_REGISTRAR,
    dev,
    command: undefined,
    workingDirectory: undefined,
    commands: undefined,
  };
}

/**
 * The flavor sweep. Deck runs it on every bundled start, which is every
 * switch between mattstack-dev.app and mattstack.app, and it is the only
 * writer that moves managed apps between shapes. It first gives every catalog
 * app an rt row in either flavor, adopting same-named user rows only in prod
 * (ensureCatalogRows). An rt row prod does not serve loses its plist but
 * keeps its record and dev link for the other flavor. Every other managed row
 * is re-resolved and diffed against its installed plist (ProgramArguments,
 * WorkingDirectory, EnvironmentVariables), so a flip and a flip-back both
 * read as "unchanged".
 *
 * Calls run one at a time: a sweep walks a snapshot of the records, so an
 * overlapping sweep could reinstall a row another sweep just turned off.
 */
export function reresolveManagedApps(drivers: Drivers): Promise<FlowResult> {
  const run = sweepTail.then(() => sweepManagedApps(drivers));
  sweepTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

let sweepTail: Promise<void> = Promise.resolve();

async function sweepManagedApps(drivers: Drivers): Promise<FlowResult> {
  const restarted: string[] = [];
  const unchanged: string[] = [];
  const notServed: string[] = [];
  const disabled: string[] = [];
  const failed: SweepFailure[] = [];
  const flavor = resolveFlavor(serveShapeDeps);
  const ensured = flavor.catalog
    ? await ensureCatalogRows(
        flavor.catalog,
        flavor.helpersDir,
        drivers,
        !flavor.dev
      )
    : { created: [], adopted: [], failed: [] };
  failed.push(...ensured.failed);
  setCatalogReport(ensured.failed);
  for (const record of listRecords()) {
    if (
      record.managedBy === 'user' ||
      record.kind !== 'service' ||
      !record.label
    )
      continue;
    // The platform never restarts itself mid-request; bootstrapSelf owns its shape.
    if (isPlatformManagedBy(record.managedBy)) continue;
    const servedHere = !notServedHere(record, serveShapeDeps);
    if (
      getLive(record.name) &&
      (!flavor.dev || !servedHere || !isEnabled(record))
    ) {
      const issue = await runDriver('launchd', async () => {
        await stopLive(record.name, drivers.manager, liveSweepDeps);
      });
      if (issue) {
        addIssue(record.name, issue);
        failed.push({ name: record.name, error: issue.message });
        continue;
      }
    }
    if (!servedHere) {
      const issue = await runDriver('launchd', () =>
        drivers.manager.uninstall(record.label!)
      );
      if (issue) {
        addIssue(record.name, issue);
        failed.push({ name: record.name, error: issue.message });
        continue;
      }
      clearIssues(record.name, 'launchd');
      clearIssues(record.name, 'dev-link');
      notServed.push(record.name);
      continue;
    }
    if (!isEnabled(record)) {
      const issue = await runDriver('launchd', () =>
        drivers.manager.uninstall(record.label!)
      );
      if (issue) {
        addIssue(record.name, issue);
        failed.push({ name: record.name, error: issue.message });
        continue;
      }
      clearIssues(record.name, 'launchd');
      disabled.push(record.name);
      continue;
    }
    const liveOutcome = await withLiveLock(record.name, async () => {
      const live = getLive(record.name);
      if (!live) return null;
      const issue = await runDriver('launchd', () =>
        drivers.manager.uninstall(record.label!)
      );
      return {
        err:
          issue?.message ??
          (await installLive(record, live, drivers.manager, liveSweepDeps)),
      };
    });
    if (liveOutcome) {
      const { err } = liveOutcome;
      if (err) {
        addIssue(record.name, {
          source: 'launchd',
          message: err,
          at: new Date().toISOString(),
        });
        failed.push({ name: record.name, error: err });
      } else {
        clearIssues(record.name, 'launchd');
        unchanged.push(record.name);
      }
      continue;
    }
    const shape = serveShape(record, serveShapeDeps);
    if (!shape) {
      failed.push({ name: record.name, error: 'no runnable shape' });
      continue;
    }
    let built: BuiltSpec;
    try {
      built = buildSpec(record, shape);
    } catch (err) {
      const message = String(err).slice(0, 300);
      addIssue(record.name, {
        source: 'launchd',
        message,
        at: new Date().toISOString(),
      });
      failed.push({ name: record.name, error: message });
      continue;
    }
    const { spec, createdCwd } = built;
    if (installedMatches(record.label, spec)) {
      if (!createdCwd) {
        clearIssues(record.name, 'launchd');
        unchanged.push(record.name);
        continue;
      }
      // The installed job has been failing to spawn on the missing dir, and
      // launchd's KeepAlive backoff would otherwise decide when it recovers.
      const ok = await drivers.manager
        .kickstart(record.label)
        .catch(() => false);
      if (ok) {
        clearIssues(record.name, 'launchd');
        restarted.push(record.name);
      } else {
        failed.push({ name: record.name, error: 'kickstart failed' });
      }
      continue;
    }
    // launchd has no atomic replace, so a failure between the two calls is a
    // real possibility: an uninstall that throws must not be followed by an
    // install attempt, and an install that throws leaves the app down, which
    // is recorded as a SyncIssue so it outlives this response.
    const uninstallIssue = await runDriver('launchd', () =>
      drivers.manager.uninstall(record.label!)
    );
    if (uninstallIssue) {
      failed.push({ name: record.name, error: uninstallIssue.message });
      continue;
    }
    const installIssue = await runDriver('launchd', () =>
      drivers.manager.install(spec)
    );
    if (installIssue) {
      addIssue(record.name, installIssue);
      failed.push({ name: record.name, error: installIssue.message });
      continue;
    }
    clearIssues(record.name, 'launchd');
    restarted.push(record.name);
  }
  if (ensured.created.length || ensured.adopted.length) {
    try {
      reconcileMattstackTld();
    } catch (err) {
      failed.push({
        name: 'deck',
        error: `mattstack route reconcile failed: ${String(err).slice(0, 200)}`,
      });
    }
  }
  return {
    status: 200,
    body: {
      ok: failed.length === 0,
      restarted,
      unchanged,
      notServed,
      disabled,
      created: ensured.created,
      adopted: ensured.adopted,
      failed,
    },
  };
}

/**
 * Lifecycle verb behind `deck remove --managed [name]`: with a name it removes
 * only that managed record, without one every non-user record deck
 * supervises. Same implicit-authority model as restartManagedApps.
 */
export async function removeManagedApps(
  drivers: Drivers,
  only?: string
): Promise<FlowResult> {
  let managed = listRecords().filter(
    r => r.managedBy !== 'user' && !isPlatformManagedBy(r.managedBy)
  );
  if (only !== undefined) {
    if (!getRecord(only))
      return { status: 404, body: { error: 'unknown app' } };
    managed = managed.filter(r => r.name === only);
    if (managed.length === 0)
      return { status: 409, body: { error: `${only} is not managed` } };
  }
  const removed: string[] = [];
  const failed: string[] = [];
  for (const record of managed) {
    const flipFailure = await flipRemoteBack(record, drivers);
    if (flipFailure) {
      failed.push(record.name);
      continue;
    }
    const { ok } = await teardownRecord(record, drivers);
    if (ok) removed.push(record.name);
    else failed.push(record.name);
  }
  return { status: 200, body: { ok: failed.length === 0, removed, failed } };
}

export async function editApp(
  name: string,
  patch: {
    name?: string;
    command?: string[];
    workingDirectory?: string;
    env?: Record<string, string>;
    port?: number;
    dev?: { workingDirectory: string } | null;
    enabled?: boolean;
  },
  caller: string,
  force: boolean,
  drivers: Drivers
): Promise<FlowResult> {
  if (patch.enabled !== undefined) await drivers.bootSweep;
  const record = getRecord(name);
  if (!record) return { status: 404, body: { error: 'unknown app' } };

  if (patch.enabled !== undefined) {
    if (Object.keys(patch).length !== 1)
      return {
        status: 400,
        body: { error: 'enabled must be patched on its own' },
      };
    if (typeof patch.enabled !== 'boolean')
      return { status: 400, body: { error: 'enabled must be a boolean' } };
    if (isPlatformManagedBy(record.managedBy))
      return {
        status: 409,
        body: {
          error: 'managed',
          managedBy: PLATFORM_NAME,
          message: PLATFORM_REFUSAL,
        },
      };
    if (record.managedBy === 'user')
      return {
        status: 409,
        body: { error: `enabled applies to ${brand.displayName} apps only` },
      };
    const verdict = authorizeStructural(record, caller, force);
    if (!verdict.ok) return { status: verdict.status, body: verdict.body };
    putRecord({ ...record, enabled: patch.enabled ? undefined : false });
    await reresolveManagedApps(drivers);
    return {
      status: 200,
      body: { record: safeRecord(getRecord(record.name)!) },
    };
  }

  // Live state and the `.live.*` labels are keyed by the app's name and run
  // from its dev link: a rename or an unlink would leave the running processes
  // orphaned while the next reconcile tick installs a second set.
  if (getLive(record.name)) {
    const renames = patch.name !== undefined && patch.name !== record.name;
    const unlinks = patch.dev === null;
    const relinksToMissing =
      patch.dev != null &&
      (typeof patch.dev.workingDirectory !== 'string' ||
        !existsSync(patch.dev.workingDirectory));
    if (renames || unlinks || relinksToMissing)
      return { status: 409, body: { error: 'stop live first' } };
  }

  // Computed from the patch's own keys, not a hand-listed set of the other
  // fields: a future patch field must not be silently swept into this carve-out.
  const devOnly =
    Object.keys(patch).length === 1 &&
    Object.prototype.hasOwnProperty.call(patch, 'dev');
  if (patch.dev != null) {
    const dir = patch.dev.workingDirectory;
    if (typeof dir !== 'string' || !dir.startsWith('/')) {
      return {
        status: 400,
        body: { error: 'dev.workingDirectory must be an absolute path' },
      };
    }
    if (!existsSync(dir))
      return { status: 400, body: { error: 'directory not found', dir } };
    const parsed = readDeckManifest(dir);
    if (parsed === null)
      return {
        status: 400,
        body: { error: `no mattstack.deck.json in ${dir}` },
      };
    if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
    if (parsed.manifest.name !== record.name) {
      return {
        status: 400,
        body: {
          error: 'manifest name mismatch',
          expected: record.name,
          got: parsed.manifest.name,
        },
      };
    }
  }
  // bootstrapSelf owns the platform's serve shape and plist, so a dev-only PATCH
  // on the platform's own record is a record-only write here: it must never
  // reach the label rewrite or the driver teardown/stand-up below.
  if (devOnly && isPlatformManagedBy(record.managedBy)) {
    putRecord({
      ...record,
      dev: patch.dev === null ? undefined : (patch.dev ?? record.dev),
    });
    return { status: 200, body: { record: getRecord(record.name) } };
  }
  // The link is developer-local machine state, not registrar-owned structure,
  // and the mutation plane is already 127.0.0.1-only with public writes 403'd --
  // but any patch that also touches a structural field keeps the gate.
  if (!devOnly) {
    const verdict = authorizeStructural(record, caller, force);
    if (!verdict.ok) return { status: verdict.status, body: verdict.body };
  }
  if (patch.name !== undefined && !NAME_RE.test(patch.name)) {
    return { status: 400, body: { error: 'bad name' } };
  }
  if (patch.name && patch.name !== name && getRecord(patch.name)) {
    return { status: 409, body: { error: 'name taken', name: patch.name } };
  }
  if (
    patch.port !== undefined &&
    (!Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535)
  ) {
    return { status: 400, body: { error: 'bad port' } };
  }
  if (
    patch.port !== undefined &&
    patch.port !== record.port &&
    record.kind === 'service'
  ) {
    // External (staticPort-originated) records route to a port the user
    // already owns and runs themselves -- same exemption registerApp gives
    // staticPort. Only a supervised service's declared port needs guarding.
    if (await portCollides(patch.port, record.name, readRoutes())) {
      return { status: 409, body: { error: 'port in use', port: patch.port } };
    }
  }

  // Tear down the old shape, write the new record, stand the new shape up.
  const oldLabel = record.label;
  const oldName = record.name;
  const next: AppRecord = {
    ...record,
    name: patch.name ?? record.name,
    command: patch.command ?? record.command,
    workingDirectory: patch.workingDirectory ?? record.workingDirectory,
    env: patch.env ?? record.env,
    port: patch.port ?? record.port,
    dev: patch.dev === null ? undefined : (patch.dev ?? record.dev),
  };
  if (next.kind === 'service') next.label = `${LABEL_PREFIX}${next.name}`;
  // A dev-port override lives entirely in settings, keyed off the app's base
  // port at the time it was set. If this edit actually changes the base port,
  // that captured basePort is now stale... a later "clear override" would
  // revert to the wrong port, so the edit drops the override rather than
  // leave it silently wrong.
  const portChanged = next.port !== record.port;
  // While live the engine owns the app's services and routes; the reconcile
  // tick re-asserts them from the record written here.
  const live = !!getLive(record.name);

  // Never uninstall the old shape unless the patch is guaranteed to leave a
  // runnable one: resolve the prospective shape before any teardown call, not
  // after, or a patch that resolves to nothing tears down with nothing to fall
  // back on.
  const servedHere =
    !live && next.kind === 'service' && !notServedHere(next, serveShapeDeps);
  const nextShape = servedHere ? serveShape(next, serveShapeDeps) : null;
  if (servedHere && !nextShape) {
    return {
      status: 400,
      body: {
        error: `edit would leave ${next.name} with no runnable shape (no bundle, no valid source)`,
      },
    };
  }
  const cwdRefusal = nextShape && missingCwdRefusal(next, nextShape.cwd);
  if (cwdRefusal) return { status: 400, body: { error: cwdRefusal } };

  // Teardown-phase failures are collected, not recorded yet: the record they
  // belong to doesn't exist under its final cache key yet (a rename deletes the
  // old entry outright, a same-name edit is about to overwrite it via putRecord
  // below), so an addIssue() written here against the old key would be lost.
  const teardownIssues: SyncIssue[] = [];
  if (!live && next.kind === 'service' && oldLabel) {
    const issue = await runDriver('launchd', () =>
      drivers.manager.uninstall(oldLabel)
    );
    if (issue) teardownIssues.push(issue);
  }
  const renaming = next.name !== oldName;
  if (renaming) {
    const issue = await removeNameRoutes(oldName, drivers);
    if (issue) teardownIssues.push(issue);
  }

  // Every await above is done now: re-check existence, freshly reloaded,
  // before any of editApp's OWN writes below. The `record` snapshot at the
  // top of this function can go stale the moment a driver call is awaited:
  // a second writer (unregisterApp's DELETE, in particular) can delete this
  // exact record while teardown is in flight. A stale write must never
  // resurrect a deletion that already landed.
  reloadRegistry();
  if (!getRecord(oldName)) {
    return { status: 404, body: { error: 'unknown app' } };
  }

  if (renaming) {
    deleteRecord(oldName);
    // Settings are keyed by app name, and an unknown name reads as private
    // with no password, so the entry has to travel with the record or a
    // rename drops the app's published state and password.
    renameAppSettings(oldName, next.name);
    // The sign-in rule is keyed by name too, and an unknown name reads as
    // { mode: "off" } — without this the emails/domains allowlist is silently
    // dropped the moment the renamed hostname goes live.
    renameOAuth(oldName, next.name);
  }
  if (portChanged) clearOverride(next.name);
  putRecord(next);
  if (servedHere) {
    const shape = serveShape(next, serveShapeDeps);
    if (shape)
      await tryDriver(next.name, 'launchd', () =>
        drivers.manager.install(specFor(next, shape))
      );
  }
  // Unchanged base port + an active override: the live route stays pointed at
  // the override's devPort instead of being reset to the base port. A changed
  // base port has already cleared the override above, so there's nothing to
  // prefer; alias straight to the new base port.
  const liveOverride = portChanged ? undefined : getOverride(next.name);
  if (!live)
    await tryDriver(next.name, 'portless', () =>
      drivers.edge.alias(next.name, liveOverride?.devPort ?? next.port)
    );
  // Teardown issues land last, against the record that actually got persisted.
  // After the stand-up calls, too: tryDriver clears its source on success, and a
  // teardown failure (say an orphaned launchd service the uninstall left behind)
  // is still unresolved no matter how well the new shape installed.
  for (const issue of teardownIssues) addIssue(next.name, issue);
  return { status: 200, body: { record: getRecord(next.name) } };
}

/**
 * Adopt a user-registered app as a mattstack product: optionally rename it to
 * its canonical product name, stamp managedBy (any non-"user" value flips the
 * row to name.mattstack and hands structural ownership to that manager), and
 * ensure the .mattstack route. Force-blessed by design — adoption is an
 * explicit ownership claim, and idempotent re-runs must succeed against the
 * already-managed record a first run produced, which authorizeStructural
 * would otherwise refuse from user context.
 *
 * Idempotency contract (pinned with the installer, L1 T25): re-running after
 * success answers 200 with changed:false and still re-ensures the .mattstack
 * route, so the installer's apply step can run it on every pass. The failure
 * `error` strings are frozen literals the installer matches on.
 */
export async function adoptApp(
  name: string,
  opts: { as?: string; managedBy?: string },
  drivers: Drivers
): Promise<FlowResult> {
  const target = opts.as ?? name;
  const managedBy = opts.managedBy ?? 'rt';
  if (!NAME_RE.test(target))
    return { status: 400, body: { error: 'bad name' } };
  if (managedBy === 'user')
    return { status: 400, body: { error: 'bad managedBy' } };

  const summary = (rec: AppRecord, previousName: string, changed: boolean) => ({
    adopted: true,
    changed,
    app: {
      name: rec.name,
      previousName,
      managedBy: rec.managedBy,
      port: rec.port,
      kind: rec.kind,
      label: rec.label,
    },
    hostnames: [`${rec.name}.${MATTSTACK_TLD}`, `${rec.name}.localhost`],
    issues: rec.issues ?? [],
  });

  const record = getRecord(name);
  if (!record) {
    const already = getRecord(target);
    if (already && already.managedBy === managedBy) {
      reconcileMattstackTld();
      return { status: 200, body: summary(getRecord(target)!, name, false) };
    }
    return { status: 404, body: { error: 'unknown app' } };
  }

  const renaming = target !== name;
  if (renaming && getRecord(target))
    return { status: 409, body: { error: 'name taken', name: target } };

  let changed = false;
  if (renaming) {
    const r = await editApp(name, { name: target }, managedBy, true, drivers);
    if (r.status !== 200) return r;
    changed = true;
  }
  const current = getRecord(target)!;
  if (current.managedBy !== managedBy) {
    putRecord({ ...current, managedBy });
    changed = true;
  }
  // Pull the app's launcher metadata (mattstack.json + icon) into the registry
  // now that it is a managed product. Outside the managedBy guard above, so an
  // idempotent re-adopt and the rename path both refresh the metadata. A
  // missing or bad manifest is a quiet skip inside ingestManifest, so adopt
  // never fails on it.
  ingestManifest(target);
  reconcileMattstackTld();
  return { status: 200, body: summary(getRecord(target)!, name, changed) };
}

/**
 * Re-render every supervised app's plist against the current environment.
 *
 * A plist is written once at registration and then never revisited, so an app
 * registered while one toolchain was installed keeps naming that toolchain's
 * paths after it moves or is replaced — and launchd simply declines to start
 * it, silently. Re-rendering resolves each record's logical command again,
 * which is what makes such a change self-healing instead of a support ticket.
 *
 * The platform's own service is excluded on purpose: bootstrapSelf owns that
 * plist and the uninstall/install ordering around a live platform, which is
 * deliberately not this sweep's to repeat.
 */
export async function reinstallSupervised(
  drivers: Drivers
): Promise<{ reinstalled: string[]; failed: string[] }> {
  const reinstalled: string[] = [];
  const failed: string[] = [];
  for (const record of listRecords()) {
    if (
      record.kind !== 'service' ||
      isPlatformManagedBy(record.managedBy) ||
      !record.label
    )
      continue;
    if (notServedHere(record, serveShapeDeps)) continue;
    if (!isEnabled(record)) continue;
    const shape = serveShape(record, serveShapeDeps);
    if (!shape) {
      failed.push(record.name);
      continue;
    }
    try {
      await drivers.manager.install(specFor(record, shape));
      clearIssues(record.name, 'launchd');
      reinstalled.push(record.name);
    } catch (err) {
      addIssue(record.name, {
        source: 'launchd',
        message: String(err).slice(0, 300),
        at: new Date().toISOString(),
      });
      failed.push(record.name);
    }
  }
  return { reinstalled, failed };
}
