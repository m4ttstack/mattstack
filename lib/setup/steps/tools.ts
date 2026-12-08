/**
 * `fastbrowser.setup`, `herdr.integration`, `flock.install`, `extension.install`,
 * `services.start`, `snapshot.push` — the remaining `--tool`/rt-driven apply
 * steps. Each tool-setup step pre-checks the tool's own presence itself
 * (never lets `setupTool`'s `UserActionableError` fall through to the
 * generic failed-outcome catch) so a genuinely absent, optional tool on a
 * fresh machine reads as `skipped`, not `failed`.
 */

import { join } from "path";
import { resolveTool } from "../../deps/resolve.ts";
import type { SnapshotResult } from "../../daemon/home-snapshot.ts";
import { withoutUrls } from "../../team/redact.ts";
import type { ApplyContext } from "../apply.ts";
import { chromeInstalled } from "../chrome.ts";
import { claudeMarketplaces, fastBrowserMarketplaceSource, registeredMattstackMarketplace } from "./plugins.ts";
import type { StepDef, StepOutcome } from "../apply.ts";
import { originRemote } from "../home-git.ts";
import { fetchPermissions } from "../permissions.ts";
import { waitWhilePreparing } from "../prepare-record.ts";
import type { Probes } from "../probes.ts";
import { readSetupState, updateSetupState } from "../state.ts";
import { fetchHerdrBuilds, herdrVerdict, parseHerdrVersion } from "../herdr-builds.ts";
import { homebrewHerdrs, installHerdrBuild, removeHerdrBackups } from "../herdr-install.ts";
import type { InstallResult } from "../install-result.ts";
import { FLOCK_TOOL, flockBelowFloor, flockNeedsMacos, installedFlock } from "../flock-install.ts";
import { claudeConfigDirs, hostArch, installTool, NO_EDITORS_DETAIL, NO_RECORDED_EDITORS_DETAIL, setupTool, VSIX_NOT_FOUND_DETAIL, type ToolsInstallSeams } from "../tools-install.ts";
import { toFailedOutcome } from "./step-utils.ts";
import { brand } from "../../../packages/brand/src/index.ts";

const HERDR_VERSION_TIMEOUT_MS = 5000;

function realSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── fastbrowser.setup ───────────────────────────────────────────────────────

/**
 * fast-browser's own words when it finds no host to integrate with. Matched
 * rather than parsed: it is a message, not a contract, so a wording change
 * degrades this to the loud failure it replaced rather than to a silent pass.
 */
const NO_HOST_STDERR = /Detected hosts: none|Requested \S+ host was not detected/i;

/**
 * fast-browser's refusal when its existing config no longer matches the
 * machine. With no Chrome that is the browser side it cannot set up, which a
 * first Install on the same Mac already passes; matched like NO_HOST_STDERR.
 */
const DRIFT_STDERR = /external drift/i;

async function fastbrowserSetupRun(p: Probes, nonInteractive: boolean): Promise<StepOutcome> {
  const resolved = resolveTool(p, "fast-browser");
  if (!resolved.exec) return { state: "skipped", detail: "Fast Browser is not in this build" };

  const before = await claudeMarketplaces(p);
  const registered = before?.find((m) => m.name === "mattstack") ?? null;
  const source = fastBrowserMarketplaceSource(p.env, registered);
  const result = await setupTool(p, "fast-browser", { configDirs: [], marketplaceSource: source });
  if (result.ok) {
    // fast-browser setup adds the mattstack marketplace when it is missing,
    // as it is when prepare runs this before plugins.install. setup-state is
    // the uninstall record of what rt added, so only a listing that read
    // before setup and lacked it proves this run added it.
    if (before !== null && registered === null && (await registeredMattstackMarketplace(p)) !== null) {
      updateSetupState(p, (s) => ({ ...s, marketplaces: [...s.marketplaces, source] }));
    }
    return { state: "done", detail: result.detail };
  }

  // fast-browser integrates INTO a host (Claude Code / Codex) and refuses to
  // guess when none is present, which is correct of it. But a clean Mac with
  // neither installed is a normal machine, not a broken one — and failing here
  // dead-ends the whole run, so services.start, snapshot.push and verify never
  // execute. Same shape and same reasoning as plugins.install's claude branch:
  // skip where nobody can act on a Retry, stay loud where a human is watching.
  if (NO_HOST_STDERR.test(result.detail) && nonInteractive) {
    return { state: "skipped", detail: "No Claude Code or Codex found, so there is nothing to integrate with" };
  }
  if (DRIFT_STDERR.test(result.detail) && !chromeInstalled(p)) {
    return { state: "skipped", detail: "Google Chrome is not installed, so Fast Browser's browser side is not set up" };
  }
  return { state: "failed", detail: result.detail, remedy: "Run fast-browser setup in a terminal for details" };
}

/** Shared with `rt setup prepare accounts`, which has nobody watching and so passes nonInteractive. */
export async function setUpFastBrowser(p: Probes, opts: { nonInteractive: boolean }): Promise<StepOutcome> {
  try {
    return await fastbrowserSetupRun(p, opts.nonInteractive);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const fastbrowserSetupStep: StepDef = {
  id: "fastbrowser.setup",
  title: "Set up Fast Browser",
  kind: "rt",
  updateSafe: true,
  applies: () => true,
  run: async (ctx) => {
    await waitWhilePreparing(ctx.p, "accounts", { onWait: (line) => ctx.log("fastbrowser.setup", line) });
    return setUpFastBrowser(ctx.p, { nonInteractive: ctx.nonInteractive });
  },
};

// ─── herdr.integration ───────────────────────────────────────────────────────

/** The fork build is installed when herdr is stock or behind the newest build, and Homebrew's copy is removed; null when nothing was needed, else the install's result. */
async function installForkHerdrIfNeeded(p: Probes, herdr: string[]): Promise<InstallResult | null> {
  const reported = await p.exec([...herdr, "--version"], { timeoutMs: HERDR_VERSION_TIMEOUT_MS });
  if (reported.code !== 0) return null;
  const verdict = herdrVerdict(parseHerdrVersion(reported.stdout), await fetchHerdrBuilds(p));
  if (verdict.kind === "current" && homebrewHerdrs(p).length === 0) return null;
  return installHerdrBuild(p, hostArch());
}

async function herdrIntegrationRun(ctx: ApplyContext): Promise<StepOutcome> {
  const resolved = resolveTool(ctx.p, "herdr");
  if (!resolved.chosen) return { state: "skipped", detail: "herdr is not installed (see the Tools section)" };

  const installed = await installForkHerdrIfNeeded(ctx.p, resolved.exec ?? ["herdr"]);
  if (installed && !installed.ok) return { state: "failed", detail: installed.detail, remedy: installed.remedy ?? "Open setup's herdr row and press Upgrade" };
  removeHerdrBackups(ctx.p);

  const configDirs = claudeConfigDirs(ctx.p, []);
  const result = await setupTool(ctx.p, "herdr", { configDirs });
  if (result.ok) return { state: "done", detail: installed ? `${installed.detail}; ${result.detail}` : result.detail };
  return { state: "failed", detail: result.detail, remedy: "Run herdr integration install claude in a terminal for details" };
}

async function herdrIntegrationRunSafe(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await herdrIntegrationRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const herdrIntegrationStep: StepDef = {
  id: "herdr.integration",
  title: "Set up herdr",
  kind: "rt",
  updateSafe: true,
  applies: () => true,
  run: herdrIntegrationRunSafe,
};

// ─── flock.install ───────────────────────────────────────────────────────────

async function flockInstallRun(ctx: ApplyContext): Promise<StepOutcome> {
  await waitWhilePreparing(ctx.p, "accounts", { onWait: (line) => ctx.log("flock.install", line) });
  if (await installedFlock(ctx.p)) return { state: "skipped", detail: "Flock is already installed" };
  if (await flockBelowFloor(ctx.p)) return { state: "skipped", detail: flockNeedsMacos() };
  // An update run must not put back a Flock the member removed after rt installed it.
  if (ctx.update && readSetupState(ctx.p).flockInstalledAt) return { state: "skipped", detail: "Flock was removed after rt installed it, so rt left it alone" };
  const result = await installTool(ctx.p, FLOCK_TOOL, []);
  return result.ok ? { state: "done", detail: result.detail } : flockNotInstalled(ctx, result.detail);
}

/** A non-interactive run has nobody to press Retry, and a failure would stop it before services.start, so Flock's row carries the miss. */
function flockNotInstalled(ctx: ApplyContext, detail: string): StepOutcome {
  if (ctx.update) return { state: "failed", detail, remedy: "Open setup's Flock row and press Install" };
  if (ctx.nonInteractive) return { state: "skipped", detail };
  return { state: "failed", detail, remedy: "Install Flock from github.com/m4ttstack/flock/releases, then Retry" };
}

export const flockInstallStep: StepDef = {
  id: "flock.install",
  title: "Install Flock",
  kind: "rt",
  updateSafe: true,
  applies: () => true,
  run: async (ctx) => {
    try {
      return await flockInstallRun(ctx);
    } catch (err) {
      return flockNotInstalled(ctx, err instanceof Error ? err.message : String(err));
    }
  },
};

// ─── extension.install ───────────────────────────────────────────────────────

/** `seams` is exposed only for tests — `detectEditors`/`findVsixes` read the real machine, so a test drives them the same way tools-install.test.ts does rather than through Probes. Production always takes `setupTool`'s own real-seam default. */
export async function extensionInstallRun(ctx: ApplyContext, seams?: ToolsInstallSeams): Promise<StepOutcome> {
  // An update run touches only editors setup-state records rt installing
  // into; any other detected editor is the member's to opt into.
  const onlyEditors = ctx.update ? readSetupState(ctx.p).extensionEditors : undefined;
  const result = await setupTool(ctx.p, "extension", { configDirs: [], ...(onlyEditors ? { onlyEditors } : {}) }, seams);
  if (result.ok) return { state: "done", detail: result.detail };
  if (result.detail === VSIX_NOT_FOUND_DETAIL) return { state: "skipped", detail: "The extension is not in this build" };
  if (result.detail === NO_EDITORS_DETAIL) return { state: "skipped", detail: "No editor found" };
  if (result.detail === NO_RECORDED_EDITORS_DETAIL) return { state: "skipped", detail: "No editor that rt installed the extension into" };
  return { state: "failed", detail: result.detail, remedy: "Install the extension manually, then Retry" };
}

async function extensionInstallRunSafe(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await extensionInstallRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const extensionInstallStep: StepDef = {
  id: "extension.install",
  title: "Install the browser extension",
  kind: "rt",
  updateSafe: true,
  applies: () => true,
  run: extensionInstallRunSafe,
};

// ─── services.start ──────────────────────────────────────────────────────────

/** A cold start on a fresh Mac can take well over 3s; the window covers it with room to spare. */
const DAEMON_START_WINDOW_MS = 20_000;
const DAEMON_POLL_INTERVAL_MS = 250;
const DAEMON_POLL_ATTEMPTS = DAEMON_START_WINDOW_MS / DAEMON_POLL_INTERVAL_MS + 1;

/** Exported so a test can drive the wait with an instant fake sleep and clock instead of the real 20s worst case. */
export async function waitForDaemonUp(
  p: Pick<Probes, "daemon">,
  opts: { attempts?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? DAEMON_POLL_ATTEMPTS;
  const intervalMs = opts.intervalMs ?? DAEMON_POLL_INTERVAL_MS;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? (() => performance.now());
  const deadline = now() + DAEMON_START_WINDOW_MS;

  for (let i = 0; i < attempts; i++) {
    const left = deadline - now();
    if (left <= 0) return false;
    if (await daemonAnswers(p, left)) return true;
    const leftAfterPing = deadline - now();
    if (i < attempts - 1 && leftAfterPing > 0) await sleep(Math.min(intervalMs, leftAfterPing));
  }
  return false;
}

async function daemonAnswers(p: Pick<Probes, "daemon">, timeoutMs?: number): Promise<boolean> {
  const res = await p.daemon("ping", undefined, timeoutMs);
  return res?.ok === true;
}

const DAEMON_REMEDY = "Check rt daemon status and rt daemon logs, then Retry";

/** Names what is wrong from the app's Login Items reading; Login Items is only blamed when the item is actually waiting for approval. */
async function daemonDidNotStart(ctx: ApplyContext): Promise<StepOutcome> {
  const permissions = await fetchPermissions(ctx.p.tray);
  switch (permissions?.loginItems.status) {
    case "enabled":
      return { state: "failed", detail: "The daemon is registered but did not answer", remedy: DAEMON_REMEDY };
    case "requiresApproval":
      return { state: "failed", detail: "The daemon is waiting for approval in Login Items", remedy: "Approve the background item in Login Items, then Retry" };
    case "notRegistered":
    case "notFound":
      return { state: "failed", detail: "The daemon is not registered", remedy: "Run Register services, then Retry" };
    default:
      return { state: "failed", detail: "The daemon did not start", remedy: DAEMON_REMEDY };
  }
}

export async function servicesStartRun(ctx: ApplyContext, sleep?: (ms: number) => Promise<void>): Promise<StepOutcome> {
  // The app's start kills an already-registered daemon before starting it, so a daemon that answers must never be asked to start.
  if (await daemonAnswers(ctx.p)) return { state: "done", detail: "The daemon is running" };

  const res = await ctx.p.tray("/daemon/start", { method: "POST" });

  // status 0 is the transport-level "no socket, nobody home" case (see
  // trayRequest) — genuinely unreachable, and a fair skip when nobody's
  // watching. Any OTHER non-200 means the app IS running and refused the
  // start (a real app-side failure) — that must always surface as `failed`,
  // never silently downgrade to a "not running" skip in a CI run.
  if (res.status === 0) {
    return ctx.nonInteractive
      ? { state: "skipped", detail: `${brand.bundleName("prod")} is not running` }
      : { state: "failed", detail: `${brand.bundleName("prod")} is not running`, remedy: `Open ${brand.bundleName("prod")}` };
  }
  if (res.status !== 200) {
    return { state: "failed", detail: `${brand.bundleName("prod")} answered ${res.status} when asked to start the daemon`, remedy: `Open ${brand.bundleName("prod")}` };
  }

  if (await waitForDaemonUp(ctx.p, { sleep })) return { state: "done", detail: "The daemon is running" };
  return daemonDidNotStart(ctx);
}

async function servicesStartRunSafe(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await servicesStartRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const servicesStartStep: StepDef = {
  id: "services.start",
  title: "Start services",
  kind: "rt",
  applies: () => true,
  run: servicesStartRunSafe,
};

// ─── snapshot.push ────────────────────────────────────────────────────────────

async function snapshotPushRun(ctx: ApplyContext): Promise<StepOutcome> {
  // `rt home snapshot` has no `push` subcommand — the daemon's own
  // `home:snapshot` handler (lib/daemon/handlers/home.ts) is the real
  // trigger `rt home snapshot` itself round-trips to; drive it the same way
  // rather than shelling out to a CLI verb that doesn't exist.
  //
  // There is deliberately NO local git fallback here. Only the daemon knows
  // the zone/exclude/owners model (`user/snapshot-owners.jsonc`) that keeps
  // another machine's profile, or a user's staged WIP, out of the shared
  // home repo — it builds `:(exclude)<zone>` pathspecs onto BOTH the add and
  // the commit (lib/daemon/home-snapshot.ts). A bare `git add -A` + `git
  // commit` here would ship exactly what that model exists to keep out, and
  // it would be the everyday path for a non-interactive/CI install (the
  // daemon is usually not up in that case). A missed snapshot is
  // recoverable on the daemon's next cycle; a leaked zone or WIP file
  // pushed to the shared repo is not — so this skips honestly instead.
  const reply = await ctx.p.daemon("home:snapshot");
  if (reply === null) {
    return { state: "skipped", detail: "The daemon is not running; the snapshot runs on its next cycle" };
  }

  if (!reply.ok) {
    return { state: "failed", detail: withoutUrls(reply.error ?? "The snapshot failed"), remedy: "Run git -C ~/.mattstack/user status to see why" };
  }

  const result = reply.data as SnapshotResult | undefined;
  if (result?.skipped) return { state: "skipped", detail: `Snapshot skipped: ${result.skipped}` };
  if (!result?.committed) return { state: "done", detail: "No changes to snapshot" };

  const sha = result.sha ? result.sha.slice(0, 8) : "(no sha)";
  // This step only ever observes the daemon's commit, never a push — the
  // daemon pushes async on its own delay, and home.backup (not this step)
  // is the row that confirms whether a push actually landed.
  const remote = await originRemote(ctx.p.exec, join(ctx.p.home, ".mattstack", "user"));
  if (remote === "none") return { state: "done", detail: `Committed ${sha} on this Mac only; there is no remote to push to` };
  if (remote === "unknown") return { state: "done", detail: `Committed ${sha}; git did not say whether a remote is set` };
  return { state: "done", detail: `Committed ${sha}; the daemon pushes it on its next cycle` };
}

async function snapshotPushRunSafe(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await snapshotPushRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const snapshotPushStep: StepDef = {
  id: "snapshot.push",
  title: "Push your first snapshot",
  kind: "rt",
  applies: () => true,
  run: snapshotPushRunSafe,
};
