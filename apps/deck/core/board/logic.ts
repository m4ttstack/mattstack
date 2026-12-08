import { brand } from '@mattstack/brand/names';

// Pure port of the Alpine `board` component (core/board.js): same strings,
// same branch order, `Date.now()` replaced by an explicit `now` parameter so
// every function here is deterministic and side-effect free.
export const REFRESH_MS = 5000;
export const RESTART_TIMEOUT_MS = 30000;
export const RESTART_SETTLE_MS = 10000;
export const HEAL_RECENT_MS = 120000;
export const PROXY_WAIT_MS = 45000;

interface StatusRow {
  name: string;
  /** Launcher name; the record name when the identity has none. */
  displayName?: string;
  enabled?: boolean;
  requiresTeam?: boolean;
  description?: string;
  /** TLD the row identity renders under; null when the row has no hostname. */
  displayTld: string | null;
  port: number | null;
  url: string | null;
  publicUrl: string | null;
  health: {
    ok: boolean;
    status: number | null;
    ms: number | null;
    tone?: 'ok' | 'warn' | 'bad';
    detail?: string;
    hint?: string;
  } | null;
  service: {
    label: string;
    short: string;
    pid: number | null;
    lastExitStatus: number | null;
    unmanaged: { pid: number; command: string } | null;
    stderr: string[];
  } | null;
  published: boolean;
  hasPassword: boolean;
  /** A cloudflared tunnel service (infra), rendered in its own section. */
  isTunnel: boolean;
  override: { devPort: number; basePort: number } | null;
  publicFollowsOverride: boolean;
  self: boolean;
  managedBy: string | null;
  /** URL of the app's icon (the mattstack mark), null for unmanaged apps. */
  icon: string | null;
  issues: {
    source: 'portless' | 'launchd' | 'cloudflare' | 'dev-link';
    message: string;
    at: string;
  }[];
  record: {
    kind: 'service' | 'external';
    command: string[] | null;
    workingDirectory: string | null;
  } | null;
  oauth:
    | { mode: 'off' }
    | { mode: 'emails'; emails: string[] }
    | { mode: 'domains'; domains: string[] };
  /** Names of manifest-defined commands the server has gated in for this row;
      absent or empty renders no command buttons. */
  commands?: string[];
  /** Managed rows in dev mode only: drives the board's Link source / fix link affordances. */
  devLink?: 'unlinked' | 'linked' | 'broken';
  /** The linked source checkout (local hosts only), managed rows only. */
  devDir?: string | null;
  /** Dev mode only: the checkout has commits touching this app since its last deploy. */
  newCode?: { deployed: string; head: string };
  /** Which origin serves this row's public traffic -- the cloudflared tunnel
      (default) or, once pushed live, Railway directly. */
  publicOrigin: 'tunnel' | 'railway';
  /** Non-null once the app has ever been pushed toward Railway; null means
      remote was never turned on for this row. */
  remote: {
    status: 'deploying' | 'verifying' | 'live' | 'error';
    url: string | null;
  } | null;
  /** Dev mode, local, mattstack apps: present while the app runs live. */
  live?: {
    branch: string | null;
    main: boolean;
    startedAt: string;
    uiPort: number | null;
    movedFrom: string | null;
    processes: {
      id: string;
      kind: 'server' | 'ui' | 'worker';
      command: string;
      port: number | null;
      running: boolean;
    }[];
  };
  liveSetup?: {
    state: 'running' | 'failed';
    branch: string | null;
    log: string[];
  };
  /** null: can go live; a string: why not; absent: live controls do not apply. */
  liveBlocked?: string | null;
}

export interface StatusData {
  suffix: string;
  canRestart: boolean;
  canManage: boolean;
  /** Deck runs inside mattstack-dev.app: mattstack-managed apps (not "your
      apps") serve from their linked source instead of their bundled binary. */
  devMode: boolean;
  up: number;
  total: number;
  apps: StatusRow[];
  orphans: StatusRow[];
  nextPort: number | null;
  /** True when the proxy is serving stale routes (its watcher has died). */
  proxyStale: boolean;
  /** A public domain is connected, so publishing an app can take effect. */
  publicDomainBound: boolean;
  /** The most recent automatic proxy restart; ok is null while it is running. */
  autoHeal: { at: number; ok: boolean | null } | null;
}

export type Row = StatusData['apps'][number];

export const CONNECT_DOMAIN_TIP = 'Connect a domain first';

function isUserApp(row: Row): boolean {
  return row.managedBy == null || row.managedBy === 'user';
}

/** Mattstack apps are never public; one already on Railway keeps its switch
    so it can be turned off. */
export function canOfferRemote(row: Row): boolean {
  return row.remote != null || isUserApp(row);
}

export function canOfferPublish(row: Row): boolean {
  return isUserApp(row);
}
export type RestartingMap = Record<
  string,
  { pid: number | null; at: number; settledAt?: number }
>;
export type Notice = { kind: 'ok' | 'bad'; message: string; command?: string };

function healthyFraction(data: StatusData): string {
  return `${data.up} of ${data.total} healthy`;
}

export function liveCount(data: StatusData): number {
  return data.apps.filter(r => r.live).length;
}

export function subline(data: StatusData | null): string {
  if (!data) return 'loading…';
  const pub = data.publicDomainBound
    ? data.apps.filter(r => r.published).length
    : 0;
  const prot = data.apps.filter(r => r.hasPassword).length;
  const live = liveCount(data);
  const parts = [healthyFraction(data)];
  if (live) parts.push(`${live} live`);
  parts.push(`${pub} public`);
  if (prot) parts.push(`${prot} protected`);
  return parts.join(' · ');
}

// Split out so the stat strip can tone the fraction independently of the
// rest of the subline (ok when every app is healthy, bad otherwise).
export function sublineHealthy(data: StatusData): {
  text: string;
  ok: boolean;
} {
  return { text: healthyFraction(data), ok: data.up === data.total };
}

// Mirrors isPlatformManagedBy on the server: "local" is the pre-rename id and
// still appears on records written before the Deck rename.
export function isPlatform(managedBy: string | undefined): boolean {
  return managedBy === 'deck' || managedBy === 'local';
}

/** Link source / fix link: only for a mutable row on a host the viewer can
    manage. The PATCH they submit is 403'd server-side otherwise, so a public
    board must never render the control that would trigger it. */
export function showDevLinkPrompt(row: Row, canManage: boolean): boolean {
  return (
    canManage &&
    !row.self &&
    (row.devLink === 'unlinked' || row.devLink === 'broken')
  );
}

export function tunnelDomain(data: StatusData): string {
  return data.suffix === 'localhost' ? '' : data.suffix;
}

/** A mattstack-managed product: owned by rt or by the platform itself (deck),
    as opposed to a user-added app. These get the mattstack section and icons. */
export function isMattstack(row: Row): boolean {
  return row.managedBy != null && row.managedBy !== 'user';
}

// The apps tables and the strays table share one row template in board.html.
export function sections(
  data: StatusData | null
): { key: string; title: string | null; rows: Row[] }[] {
  const apps = data ? data.apps : [];
  const strays = data ? data.orphans.filter(r => !r.isTunnel) : [];
  // Platform (deck) sorts to the head of its own group; the rest alphabetical.
  const mattstack = apps
    .filter(isMattstack)
    .sort(
      (a, b) =>
        Number(!isPlatform(a.managedBy ?? undefined)) -
          Number(!isPlatform(b.managedBy ?? undefined)) ||
        a.name.localeCompare(b.name)
    );
  const yours = apps.filter(r => !isMattstack(r));
  const out: { key: string; title: string | null; rows: Row[] }[] = [];
  if (mattstack.length)
    out.push({ key: 'mattstack', title: brand.displayName, rows: mattstack });
  // The "your apps" heading only earns its place once a mattstack group sits
  // above it; as the sole list it needs no label. Keep an (even empty) list
  // section when there is no mattstack group, matching the pre-split board.
  if (yours.length || !mattstack.length) {
    out.push({
      key: 'apps',
      title: mattstack.length ? 'your apps' : null,
      rows: yours,
    });
  }
  if (strays.length)
    out.push({ key: 'strays', title: 'services without routes', rows: strays });
  return out;
}

export function tunnels(data: StatusData | null): Row[] {
  return data ? data.orphans.filter(r => r.isTunnel) : [];
}

// Settle a restarting flag once the service is back with a NEW pid and
// healthy, and drop it RESTART_SETTLE_MS later: the first healthy probe can
// be the old process still holding the port. Drop it outright when it has
// clearly got stuck: a spinner that never resolves is worse than no spinner.
export function reconcileRestarting(
  restarting: RestartingMap,
  data: StatusData,
  now: number
): RestartingMap {
  const rows = [...data.apps, ...data.orphans];
  const next: RestartingMap = { ...restarting };
  for (const [label, st] of Object.entries(restarting)) {
    const row = rows.find(r => r.service && r.service.label === label) || null;
    const pid = row && row.service ? row.service.pid : null;
    const healthy = row ? (row.health ? row.health.ok : pid !== null) : false;
    // A null st.pid comes from a command run that ended mid-restart, where
    // the new pid may already be on screen: any healthy process clears it.
    const restarted = pid !== null && pid !== st.pid && healthy;
    if (st.settledAt !== undefined) {
      if (now - st.settledAt > RESTART_SETTLE_MS) delete next[label];
    } else if (restarted) next[label] = { ...st, settledAt: now };
    else if (now - st.at > RESTART_TIMEOUT_MS) delete next[label];
  }
  return next;
}

/** Whether a row reads restarting: its flag is live, or it settled but has
    just stopped answering again, or a command on it is running. */
export function isRowRestarting(
  row: Row,
  restarting: RestartingMap,
  runs: CommandRuns
): boolean {
  const st = row.service ? restarting[row.service.label] : undefined;
  if (st && st.settledAt === undefined) return true;
  if (st && row.health?.status === null) return true;
  return restartingFromCommand(row, runs);
}

// The automatic banner: an auto-restart in progress, one that just happened,
// or a stale proxy nothing is fixing.
export function autoBanner(data: StatusData, now: number): Notice | null {
  const heal = data.autoHeal;
  const recent = heal !== null && now - heal.at < HEAL_RECENT_MS;
  const at = heal ? new Date(heal.at).toLocaleTimeString() : '';
  if (recent && heal && heal.ok === null) {
    return {
      kind: 'bad',
      message: `.localhost routes were stale. Restarting the proxy automatically (${at})…`,
    };
  }
  if (data.proxyStale) {
    return {
      kind: 'bad',
      message:
        '.localhost routes are stale. The proxy stopped following routes.json, ' +
        'so overrides and renumbered apps are not reaching it. ' +
        'Click reload proxy to resync.',
    };
  }
  if (recent && heal && heal.ok) {
    return {
      kind: 'ok',
      message: `Routes were stale; the proxy was restarted automatically at ${at}.`,
    };
  }
  return null;
}

// Browsers compile `pattern` with the v flag, where an unescaped - in a class
// is a syntax error that silently switches the check off.
export const NAME_PATTERN = '[a-z0-9][a-z0-9.\\-]*';

export function addPayload(m: {
  name: string;
  command: string;
  workingDirectory: string;
}): unknown {
  return {
    name: m.name.trim(),
    // Whitespace split is the honest 90% case; commands needing shell
    // quoting belong in a wrapper script, same rule the skill used.
    command: m.command.trim().split(/\s+/),
    workingDirectory: m.workingDirectory.trim(),
  };
}

export type RegisterOutcome =
  | { kind: 'registered' }
  | { kind: 'no-manifest' }
  | { kind: 'error'; message: string };

// Must track applyManifest's missing-manifest error in
// src/api/register-manifest.ts; server.test.ts pins the pair together.
const NO_MANIFEST_PREFIX = 'no mattstack.deck.json in ';

/** Reads a POST /api/v1/apps/register answer, the route `deck register --dir`
    uses, into what the Add app modal does next. */
export function registerOutcome(
  status: number,
  body: unknown
): RegisterOutcome {
  if (status >= 200 && status < 300) return { kind: 'registered' };
  const fields = (body ?? {}) as Record<string, unknown>;
  const error = typeof fields.error === 'string' ? fields.error : '';
  if (status === 400 && error.startsWith(NO_MANIFEST_PREFIX))
    return { kind: 'no-manifest' };
  if (status === 409 && error === 'already registered')
    return { kind: 'error', message: `${fields.name} is already registered` };
  const subject = fields.name ?? fields.port ?? fields.dir;
  if (error && subject != null)
    return { kind: 'error', message: `${error}: ${subject}` };
  const message = typeof fields.message === 'string' ? fields.message : '';
  return { kind: 'error', message: error || message || `failed (${status})` };
}

export interface RemoveAnswer {
  ok?: boolean;
  error?: string;
  message?: string;
  issues?: Array<{ message: string }>;
}

/** The notice a DELETE /api/v1/apps/:name answer earns, or null when the app
    is gone. A refusal's message is shown verbatim (a managed row's carries
    the `--force` escape hatch); a 200 can still say ok:false when a driver
    failed and the row stays. */
export function removeFailure(
  name: string,
  status: number,
  body: RemoveAnswer
): string | null {
  const ok = status >= 200 && status < 300;
  if (!ok) return body.message || body.error || `remove failed (${status})`;
  if (body.ok !== false) return null;
  const detail =
    body.error || (body.issues ?? []).map(i => i.message).join('; ');
  return detail
    ? `removing ${name} failed: ${detail}`
    : `removing ${name} failed.`;
}

export function editPatch(m: {
  name: string;
  port: string;
  kind: string;
  command: string;
  workingDirectory: string;
}): unknown {
  const patch: Record<string, unknown> = {
    name: m.name.trim(),
    port: Number(m.port),
  };
  if (m.kind === 'service') {
    patch.command = m.command.trim().split(/\s+/);
    patch.workingDirectory = m.workingDirectory.trim();
  }
  return patch;
}

// ---- manifest command runs ----
// The server already tracks one run per app: POST hands back a runId and GET
// /commands/:cmd/:runId reports status + exitCode. These are the client half
// of that contract.
export const COMMAND_POLL_MS = 1000;
export const COMMAND_TIMEOUT_MS = 600000;
export const BOARD_WAIT_MS = 60000;

/** `restarting` means the API stopped answering mid-run, which only happens
    when the command took the board down with it (deck deploying itself). */
export type CommandPhase = 'running' | 'restarting';
export type CommandRuns = Record<string, CommandPhase>;

// App names are bounded only by "no slash", so a printable separator could
// collide across the pair; NUL cannot appear in either half.
export function commandKey(app: string, cmd: string): string {
  return `${app}\u0000${cmd}`;
}

/** A deploy ends in `deck restart`, so an app that stops answering while one
    of its commands runs is restarting, not down. */
export function restartingFromCommand(row: Row, runs: CommandRuns): boolean {
  if (!row.service || !row.health || row.health.status !== null) return false;
  const prefix = commandKey(row.name, '');
  return Object.keys(runs).some(k => k.startsWith(prefix));
}

export function commandButtonLabel(
  cmd: string,
  phase: CommandPhase | undefined
): string {
  if (phase === 'restarting') return 'restarting…';
  return phase === 'running' ? `${cmd}…` : cmd;
}

const PAST_TENSE: Record<string, string> = {
  build: 'built',
  deploy: 'deployed',
  restart: 'restarted',
};

export function commandToast(
  app: string,
  cmd: string,
  exitCode: number
): string {
  const done = PAST_TENSE[cmd];
  return exitCode === 0
    ? done
      ? `${app} ${done}.`
      : `${app} ${cmd} finished.`
    : `${cmd} failed (exit ${exitCode}) · deck logs ${app}`;
}

export function commandStuckToast(app: string, cmd: string): string {
  return `${cmd} is still running after 10 minutes · deck logs ${app}`;
}

export type VersionCell =
  | { kind: 'behind'; deployed: string; head: string }
  | { kind: 'current' }
  | { kind: 'untracked' };

export function versionCell(row: Row): VersionCell {
  if (row.newCode)
    return {
      kind: 'behind',
      deployed: row.newCode.deployed,
      head: row.newCode.head,
    };
  return row.devLink === 'linked' ? { kind: 'current' } : { kind: 'untracked' };
}

export function showVersionColumn(data: StatusData): boolean {
  return data.devMode === true;
}

export function behindRows(rows: Row[]): Row[] {
  return rows.filter(
    r =>
      r.enabled !== false &&
      !r.live &&
      r.newCode != null &&
      (r.commands ?? []).includes('deploy')
  );
}

/** The update strip's button: names the one app it would deploy, says "all"
    only when every deployable app is behind, and counts otherwise. */
export function redeployButtonText(rows: Row[]): string {
  const behind = behindRows(rows);
  const deployable = rows.filter(
    r => r.enabled !== false && !r.live && (r.commands ?? []).includes('deploy')
  );
  if (behind.length === 1)
    return `Redeploy ${behind[0]!.displayName ?? behind[0]!.name}`;
  if (behind.length === deployable.length) return 'Redeploy all';
  return `Redeploy ${behind.length} apps`;
}

export function updateStripText(count: number): string {
  return count === 1
    ? 'New code for 1 app since its last deploy'
    : `New code for ${count} apps since their last deploy`;
}

/** How one `onRunCommand` call ended. `skipped`: the in-flight guard
    returned early. `reloading`: deck restarted itself and the page is about
    to reload. `no-return`: deck did not answer again within BOARD_WAIT_MS. */
export type CommandOutcome =
  | 'ok'
  | 'failed'
  | 'timeout'
  | 'busy'
  | 'not-started'
  | 'skipped'
  | 'reloading'
  | 'no-return';

export interface RedeployAllRun {
  /** 1-based position in the run. */
  index: number;
  total: number;
  app: string;
}

export function redeployingText(run: RedeployAllRun): string {
  return `Redeploying ${run.index} of ${run.total} · ${run.app}`;
}

export function redeployAllTargets(rows: Row[], runs: CommandRuns): Row[] {
  const idle = behindRows(rows).filter(
    r => !runs[commandKey(r.name, 'deploy')]
  );
  return [...idle.filter(r => !r.self), ...idle.filter(r => r.self)];
}

export type SettingsForm = 'app' | 'service' | 'tunnel';

export function settingsFormFor(row: Row): SettingsForm {
  if (row.isTunnel) return 'tunnel';
  if (row.port == null) return 'service';
  return 'app';
}

export interface SettingsBlocks {
  code: boolean;
  app: boolean;
  port: boolean;
  portInput: boolean;
  overrideControls: boolean;
  errors: boolean;
  reach: boolean;
  gates: boolean;
  remove: boolean;
  giveRoute: boolean;
  restart: boolean;
  relink: boolean;
}

const NO_BLOCKS: SettingsBlocks = {
  code: false,
  app: false,
  port: false,
  portInput: false,
  overrideControls: false,
  errors: false,
  reach: false,
  gates: false,
  remove: false,
  giveRoute: false,
  restart: false,
  relink: false,
};

/** Which blocks the settings modal renders for a row. Every write control
    needs canManage: the server 403s them from a public host. */
export function settingsBlocks(row: Row, data: StatusData): SettingsBlocks {
  const canRestart = data.canRestart && row.service != null;
  const form = settingsFormFor(row);
  if (form === 'tunnel') {
    return { ...NO_BLOCKS, errors: true, restart: canRestart };
  }
  if (form === 'service') {
    return {
      ...NO_BLOCKS,
      errors: true,
      restart: canRestart,
      giveRoute: data.canManage,
    };
  }
  const m = data.canManage;
  const on = row.enabled !== false;
  const managed = isMattstack(row);
  const overridden = effectiveOverride(row, data) != null;
  const code = managed && !row.self && row.devLink !== undefined;
  return {
    code,
    relink: code && m,
    app: !managed && m,
    port: true,
    portInput: m && !row.self && !overridden,
    overrideControls: m && !row.self && overridden,
    errors: true,
    reach: m && on,
    gates: m,
    remove: m && !managed,
    restart: on && canRestart,
    giveRoute: false,
  };
}

/** The hosts a row answers on from this Mac: portless serves mattstack's
    own apps on both TLDs, everything else on .localhost alone. */
export function localHosts(row: Row): string[] {
  const local = `${row.name}.localhost`;
  return isMattstack(row) ? [`${row.name}.mattstack`, local] : [local];
}

// Only enabling remote requires a sign-in gate (the server's own refuse
// check applies to `{enabled:true}` only) -- disabling a row that is
// already remote must stay reachable even if oauth was since turned off, or
// there would be no way back out of that state from the board.
export function remoteToggleTip(row: Row): string | undefined {
  if (row.remote == null && row.hasPassword && row.oauth.mode === 'off') {
    return 'Add Google sign-in first';
  }
  return undefined;
}

/** The running pid a service actually answers on: launchd's own `pid` when
    managed, the foreign process's when a route is served unmanaged. */
export function servicePid(
  service: NonNullable<Row['service']>
): number | null {
  return service.unmanaged ? service.unmanaged.pid : service.pid;
}

export type PillTone = 'ok' | 'bad' | 'warn' | 'muted';

export interface StatusPill {
  tone: PillTone;
  label: string;
  detail: string;
}

function serviceTail(service: Row['service']): string[] {
  if (!service) return [];
  const pid = servicePid(service);
  if (pid !== null) return [`pid ${pid}`];
  if (service.lastExitStatus != null) return [`exit ${service.lastExitStatus}`];
  return [];
}

function tunnelPill(row: Row): StatusPill {
  const up = row.service ? servicePid(row.service) !== null : false;
  const health = row.health;
  const ok = health ? health.ok : up;
  const parts = [
    ...(health?.detail ? [health.detail] : []),
    ...serviceTail(row.service),
    ...(health?.hint ? [health.hint] : []),
  ];
  return {
    tone: health?.tone ?? (up ? 'ok' : 'bad'),
    label: ok ? 'Healthy' : 'Down',
    detail: parts.join(' · '),
  };
}

/** The dev port override a row shows: only where the board can manage it,
    and never on deck's own row. */
export function effectiveOverride(row: Row, data: StatusData): Row['override'] {
  return row.override && data.canManage && !row.self ? row.override : null;
}

/** The settings modal's status pill. Branch order: off, then restarting,
    then the HTTP probe, falling back to the service's own pid for a row
    nothing probes. */
export function statusPill(row: Row, restarting: boolean): StatusPill {
  if (row.enabled === false) return { tone: 'muted', label: 'Off', detail: '' };
  if (restarting) return { tone: 'warn', label: 'Restarting…', detail: '' };
  if (row.isTunnel) return tunnelPill(row);
  const pid = row.service ? servicePid(row.service) : null;
  const ok = row.health ? row.health.ok : pid !== null;
  const parts: string[] = [];
  if (row.health) {
    parts.push(
      row.health.status !== null
        ? `${row.health.status} · ${row.health.ms}ms`
        : 'unreachable'
    );
  } else if (row.service) {
    parts.push(pid !== null ? 'running' : 'stopped');
  }
  parts.push(...serviceTail(row.service));
  return {
    tone: ok ? 'ok' : 'bad',
    label: row.port == null ? 'No route' : ok ? 'Healthy' : 'Down',
    detail: parts.join(' · '),
  };
}
