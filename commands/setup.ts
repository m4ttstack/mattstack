/**
 * rt setup plan|status — the readiness checklist the mattstack.app installer
 * (and a human running rt directly) reads before Install runs.
 *
 *   rt setup plan [--team <name>] [--json]     pre-install: canInstall reachable
 *   rt setup status [--json]                   post-install health view
 *   rt setup waive <row-id> [--json]           skip a finish-gated row on this Mac
 *   rt setup unwaive <row-id> [--json]         re-arm it
 *
 * rt setup <integration> status|connect + rt setup slack create-app — the
 * per-integration verbs the app spawns when a user clicks a row's action.
 * Each mutating verb funnels through one `UserActionableError` → exit-2
 * envelope path (`exitWithUserError`); everything else is a bug and throws.
 */

import { randomBytes } from "crypto";
import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { createRealAgeKeySeam } from "../lib/home/age-key.ts";
import { promptSecret } from "../lib/prompt-secret.ts";
import { NoAgeKeyError, createRealSecretsExecSeam, personalStoreReady, writeSecret, type SecretsSeams } from "../lib/secrets/store.ts";
import { NoTeamRecipientsError, createRealTeamSecretsSeams, readTeamSecret, writeTeamSecret } from "../lib/secrets/team-store.ts";
import { listOrgs } from "../lib/settings/stores.ts";
import { getOrgSetting, getSetting } from "../lib/settings/resolve.ts";
import { setSetting } from "../lib/settings/write.ts";
import * as out from "../lib/ui/out.ts";
import { createApplyContext, runApplyWith, runUpdateWith, type ApplyContext, type ApplyRunOptions, type CreateApplyContextDeps, type StepDef, type StepOutcome, type UpdateRunResult } from "../lib/setup/apply.ts";
import { APPLY_RUN_LOCK_MAX_AGE_MS, applyRunLockPath, attachToRun, recordingEmit, resumePoint } from "../lib/setup/apply-run.ts";
import { ignoreClosedPipes } from "../lib/setup/closed-pipes.ts";
import { MIGRATIONS, type MigrationDef } from "../lib/setup/migrations/index.ts";
import { decideUpdate, pendingMigrationIds, readsSetupStatusAfterUpdate, rtVersion, stageNeedsYou, updateNotification, SETUP_UPDATE_CATEGORY } from "../lib/setup/update.ts";
import { createUpdateLock, lockHeldByLiveRun, updateLockPath, type UpdateLock } from "../lib/setup/update-lock.ts";
import { readSetupState, updateSetupState } from "../lib/setup/state.ts";
import { notifyEnabled } from "../lib/notifier.ts";
import { HERDR_NOT_INSTALLED, startHerdr, type HerdrStartResult } from "../lib/herdr/start.ts";
import { envelope, STEP_IDS, WAIVABLE_ROW_IDS, type ConnectField, type Integration, type PlacementMode, type StepId } from "../lib/setup/contract.ts";
import { createStepEmitter, type Emit, type StepEmitterLabels } from "../lib/setup/emit.ts";
import { exitWithUserError, type UserErrorSink } from "../lib/setup/user-failure.ts";
import type { Block, RenderStatus } from "../lib/ui/protocol.ts";
import { logCliEvent } from "../lib/cli-logger.ts";
import { resolveTool } from "../lib/deps/resolve.ts";
import { devAppNotice, type DevAppNotice } from "../lib/dev/notice.ts";
import { processFlavor } from "../lib/flavor.ts";
import { UserActionableError } from "../lib/errors.ts";
import { realWaiverStore, unwaiveRow, waiveRow, type WaiverChange, type WaiverStore } from "../lib/setup/finish-gate.ts";
import { isValidHostname } from "../lib/setup/host-validate.ts";
import { confirmedGitlabHost } from "../lib/setup/gitlab-host.ts";
import { CONNECT_WAIT_MS, endLogin, FINISH_IN_BROWSER, readLogin, startLogin, waitForSignIn, type LoginSeams } from "../lib/setup/cli-login.ts";
import { integrationDef, type ValidateCtx } from "../lib/setup/integrations.ts";
import { clearIntent, HOME_REPO_PATTERN, readIntent, orgRefFromIntent, writeIntent } from "../lib/setup/intent.ts";
import { forgeRole, missingScopes, recommendedScopeWarning, scopeShortfallDetail } from "../lib/setup/token-create.ts";
import type { forgeLogin } from "../lib/team/forge.ts";
import { cloneOrigin, recordForgeIdentity } from "../lib/setup/steps/org.ts";
import { cloneSlugs, forgeFromRemote, hostFromRemote, legacyDeclaredForge } from "../lib/setup/team-settings.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import { APPROVAL_WAIT_DETAIL, approvalState, type ApprovalState } from "../lib/team/approval.ts";
import { pullOrgClone, type OrgPull } from "../lib/team/org-pull.ts";
import { roleFor } from "../lib/team/roles.ts";
import { NO_MANIFEST_DETAIL, setupPackFlow } from "../lib/setup/pack.ts";
import { planBlocks, rowTitles } from "../lib/setup/plan-blocks.ts";
import { composePlan, enrichSnapshotForge, realSecretPresence } from "../lib/setup/plan.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { checkCheckout, checkCloneTarget, configuredRepoRoots, resolvePlacements, takenFor, trackedIdentities, writePlacement, type CheckoutCheck } from "../lib/setup/repo-placement.ts";
import { checkRepoRoot, stageRepoRoot } from "../lib/setup/repo-root.ts";
import { DEFAULT_CALLBACK_PORT, DEFAULT_SCOPE_NEEDS, SLACK_SUPPORT_SCOPES, SlackCallbackError, SlackCallbackTimeoutError, buildSlackManifest, missingSlackUserScopes, slackAppName, slackRedirectFix, slackRedirectUri, slackUserScopeFix } from "../lib/setup/slack-app.ts";
import { slackSecretWait, slackWaitCliMessage, type SlackSecretWait } from "../lib/setup/team-slack-secret.ts";
import { STEPS } from "../lib/setup/steps/index.ts";
import { appsRestartOwed, appsRestartStep, oweAppsRestart, restartServedApps } from "../lib/setup/steps/apps-restart.ts";
import { homeGitDir } from "../lib/setup/steps/home.ts";
import { clearGitHubSignIn, createCapableGitHubToken, readStoredGitHubToken } from "../lib/setup/github-signin.ts";
import { assertRemoteUrl, homeBackupOrigin, homeOrigin, markHomeRemoteApplied, setHomeRemote, stageHomeRemote, writeHomeBackup, type HomeRemoteInput } from "../lib/setup/home-remote.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { readStagedSecret, stageSecret } from "../lib/setup/staging.ts";
import { markSetupFinished } from "../lib/setup/state.ts";
import { discoverOrgs, readTeamSnapshot, readUserIntegrationOverrides, type TeamIntegrations, type TeamSnapshot, type UserIntegrationOverrides } from "../lib/setup/team-settings.ts";
import type { Plan, Row } from "../lib/setup/contract.ts";
import { createRelayClient, type RelayClient } from "../lib/team/relay-client.ts";
import { switchboardUrl } from "../packages/rt-client/src/switchboard.ts";
import { parseGhScopes, type SecretPresence } from "../lib/setup/validators/accounts.ts";
import { brand } from "../packages/brand/src/index.ts";

export interface SetupDeps {
  probes: Probes;
  secrets: SecretPresence;
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  /** Optional: only the integration verbs below use it. Falls back to `process.exit` at the one call site that needs it. */
  exit?: (code: number) => never;
  /**
   * Optional: injects a `TeamSnapshot` directly instead of resolving one
   * through intent + the real settings resolver (`readTeamSnapshot` reads
   * `mattstack.integrations` via `getSetting`, which has no `Probes` seam of
   * its own — see `team-settings.ts`'s module doc). Tests that need a
   * populated `integrations.slack`/`.linear`/etc. set this directly, the way
   * `accountRows`'s tests pass a `TeamSnapshot` literal straight in.
   */
  teamSnapshot?: () => TeamSnapshot;
  /** Optional: injects `rt.integrations` (user-scope) directly instead of resolving it through `getSetting` — same rationale as `teamSnapshot`. */
  userIntegrationOverrides?: () => UserIntegrationOverrides;
}

export function realSetupDeps(): SetupDeps {
  return { probes: createRealProbes(), secrets: realSecretPresence(), json: (v) => out.json(v), exit: process.exit };
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

function sinkOf(deps: { json: (value: unknown) => void; exit?: (code: number) => never; probes: Pick<Probes, "now"> }): UserErrorSink {
  return { json: deps.json, exit: deps.exit ?? process.exit, now: () => deps.probes.now() };
}

const APPLY_LABELS: StepEmitterLabels = { done: "Setup is done", needsYou: "Setup needs you", caveat: "Setup is done, with a caveat", failed: "Setup stopped" };
const UPDATE_LABELS: StepEmitterLabels = { done: "Everything is up to date", needsYou: "The update needs you", caveat: "Everything is up to date, with a caveat", failed: "Part of the update failed" };

/** Streamed step lines go to the log at debug: the screen erases them, the log keeps every level. */
function stepLog(module: string): (id: string, line: string) => void {
  return (id, line) => logCliEvent("debug", module, line, { step: id });
}

/** A caveat worth a line for a person; under --json only the log keeps it, since stdout is the stream. */
function warnLine(json: boolean, title: string, detail: string): void {
  logCliEvent("warn", "setup", `${title}: ${detail}`);
  if (!json) out.print(out.line("warn", title, detail));
}

async function runPlan(args: string[], deps: SetupDeps, mode: "plan" | "status"): Promise<void> {
  const json = args.includes("--json");
  let plan: Plan;
  try {
    plan = await composePlan({
      p: deps.probes,
      secrets: deps.secrets,
      ci: process.env.CI === "true",
      mode,
      orgs: listOrgs(),
      teamOverride: flagValue(args, "--team"),
    });
  } catch (err) {
    if (err instanceof UserActionableError) exitWithUserError(err, json, sinkOf(deps));
    throw err;
  }

  if (json) {
    deps.json(plan);
    return;
  }
  out.print(...planBlocks(plan, mode));
}

export async function setupPlan(args: string[], _ctx: CommandContext = {}, deps: SetupDeps = realSetupDeps()): Promise<void> {
  await runPlan(args, deps, "plan");
}

export async function setupStatus(args: string[], _ctx: CommandContext = {}, deps: SetupDeps = realSetupDeps()): Promise<void> {
  await runPlan(args, deps, "status");
}

// ─── apply (`rt setup apply`) ──────────────────────────────────────────────

export interface ApplyDeps {
  probes: Probes;
  secrets: SecretsSeams;
  relay: RelayClient;
  /** Defaults to `realSecretPresence()` inside `createApplyContext` — override in tests. */
  secretPresence?: SecretPresence;
  /** Overrides the real 22-step registry — the seam every apply test drives instead. */
  steps?: StepDef[];
  /** Overrides the plan `setupApply` composes for its hard-precondition gate — tests stub `{requiredMissing: []}` instead of driving all validators through fake probes. */
  planForGate?: () => Promise<{ requiredMissing: string[]; groups?: { rows: Row[] }[] }>;
  /** Overrides the plan a finished full run reads its finish blockers from. */
  planForFinish?: () => Promise<{ finishBlockedBy: string[] }>;
  needOpts?: CreateApplyContextDeps["needOpts"];
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
  isTTY: () => boolean;
  confirm: (message: string) => Promise<boolean>;
  /** The running rt version `rt setup update` stamps and compares; defaults to the compile-time define. */
  version?: string;
  /** Overrides the shipped migrations list for `rt setup update`. */
  migrations?: MigrationDef[];
  /** Whether setup status still has a row waiting on the person after an update run; absent reads only the run's own steps. */
  setupNeedsYou?: () => Promise<boolean>;
  /** Posts the update run's needs-you notification; defaults to the preference-gated notifier. */
  notify?: (category: string, title: string, message: string, id: string) => void;
  /** Looks for a newer dev app on every launch whose setup has finished, stamped or not; absent means no check. Never touches the exit code or the update stamp. */
  devAppNotice?: () => Promise<DevAppNotice | null>;
  /** The org's mattstack.autoUpdate: on, the daemon installs a new dev app itself, so it is not announced. */
  autoUpdateOn?: () => boolean;
  /** Single flight for `rt setup update`; absent means the run is not guarded. */
  updateLock?: UpdateLock;
  /** Single flight for a full, `--from` or resumed `rt setup apply`; absent means the run is not guarded. */
  runLock?: UpdateLock;
  /** Whether a live run holds the run lock. Never throws. */
  holderAlive?: () => boolean;
  /** The wait between an attach's reads of the events file. */
  attachSleep?: (ms: number) => Promise<void>;
}

export function realApplyDeps(): ApplyDeps {
  const probes = createRealProbes();
  const runLockPath = applyRunLockPath(probes.home);
  return {
    probes,
    secrets: { ageKeySeam: createRealAgeKeySeam(), execSeam: createRealSecretsExecSeam() },
    relay: createRelayClient(probes.fetch, switchboardUrl(probes.env)),
    json: (v) => out.json(v),
    exit: process.exit,
    isTTY: () => process.stdin.isTTY === true,
    confirm: async (message: string) => {
      const { confirm } = await import("../lib/rt-render.ts");
      return confirm({ message });
    },
    notify: (category, title, message, id) => notifyEnabled(category, title, message, undefined, undefined, id),
    // Imported lazily: the daemon's graph reaches this file, and form.ts reaches the CLI picker chain.
    setupNeedsYou: async () => {
      const { composeForm } = await import("../lib/setup/form.ts");
      return stageNeedsYou((await composeForm(probes, { secrets: realSecretPresence(), orgs: listOrgs() })).stage);
    },
    devAppNotice: () => devAppNotice({ probes, flavor: processFlavor(), gh: () => resolveTool(probes, "gh").exec }),
    autoUpdateOn: () => getSetting<boolean>("mattstack.autoUpdate").value !== false,
    updateLock: createUpdateLock(updateLockPath(probes.home)),
    runLock: createUpdateLock(runLockPath, { maxAgeMs: APPLY_RUN_LOCK_MAX_AGE_MS }),
    holderAlive: () => {
      try {
        return lockHeldByLiveRun(runLockPath, { maxAgeMs: APPLY_RUN_LOCK_MAX_AGE_MS });
      } catch {
        // A lock file that cannot be read proves no live run.
        return false;
      }
    },
  };
}

function applyFlags(args: string[]): { nonInteractive: boolean; teamOfOne: boolean; ci: boolean; unattended: boolean } {
  return {
    nonInteractive: args.includes("--non-interactive"),
    unattended: args.includes("--unattended"),
    teamOfOne: args.includes("--team-of-one"),
    ci: args.includes("--ci") || process.env.CI === "true",
  };
}

/**
 * `rt setup apply [--from <stepId>] --json` — the verb the app spawns for
 * Install. `--json` mode emits ONLY NDJSON on stdout, one object per line
 * (the app's spawn-and-parse contract). `--no-launch` (and
 * `--ci`/`CI=true`, which implies it) is accepted for compatibility with
 * scripts/e2e-cleanroom.sh and release.yml's headless job — nothing in this
 * flow (nor any of the 22 step bodies) ever spawns `open` on a GUI app, so
 * there is no separate branch to gate; the invariant it promises holds by
 * construction, not by checking the flag.
 */
/** A step-id flag with no value (or immediately followed by another flag, e.g. a trailing `--from --json`) is the same failure as an unknown step id: silently falling back to "no flag" would redo the whole install instead of refusing. */
function resolveStepArg(args: string[], flag: "--from" | "--only"): StepId | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new UserActionableError("unknown-step", `${flag} needs a step. Steps: ${STEP_IDS.join(", ")}`);
  }
  return value as StepId;
}

/** `--from` resumes at a step and runs everything after it; `--only` runs that one step. A run cannot be both, and picking one silently would run either far more or far less than the caller asked for. */
function resolveStepSelection(args: string[]): { from?: StepId; only?: StepId } {
  const from = resolveStepArg(args, "--from");
  const only = resolveStepArg(args, "--only");
  if (from !== undefined && only !== undefined) {
    throw new UserActionableError("unknown-step", "--from and --only cannot be combined: --from resumes from a step, --only runs just that one");
  }
  return { ...(from !== undefined ? { from } : {}), ...(only !== undefined ? { only } : {}) };
}

interface ApplySelection {
  from?: StepId;
  only?: StepId;
  resume: boolean;
}

function resolveApplySelection(args: string[]): ApplySelection {
  const steps = resolveStepSelection(args);
  const resume = args.includes("--resume");
  if (resume && (steps.from !== undefined || steps.only !== undefined)) {
    throw new UserActionableError("bad-args", "--resume cannot be combined with --from or --only: it picks up wherever the last run stopped");
  }
  return { ...steps, resume };
}

function runBusy(): UserActionableError {
  return new UserActionableError("run-busy", "Setup is already running", {}, { next: "rt setup apply --resume" });
}

/**
 * A full, `--from` or resumed run holds the run lock to its end, and a
 * `--resume` that finds it held follows that run instead. An `--only` run
 * (P1's Allow, a leftover row's own action) never takes the lock, so a lock a
 * dead run left can never refuse it; it is refused only while a live run
 * holds the lock, since the two would race on the same steps.
 */
function claimRun(selection: ApplySelection, deps: ApplyDeps): { attach: boolean; lock?: UpdateLock } {
  if (selection.only !== undefined) {
    if (deps.holderAlive?.()) throw runBusy();
    return { attach: false };
  }
  const lock = deps.runLock;
  if (!lock) return { attach: false };
  let taken: boolean;
  try {
    taken = lock.acquire();
  } catch (err) {
    // A lock that cannot be taken must not stop a Mac from being set up.
    logCliEvent("warn", "setup.apply", `run lock not taken, running unguarded: ${err instanceof Error ? err.message : String(err)}`);
    return { attach: false };
  }
  if (taken) return { attach: false, lock };
  if (selection.resume) return { attach: true };
  throw runBusy();
}

/**
 * A full run records afresh and a `--from` run (the app's Retry) continues the
 * record. A `--resume` continues a run that died partway: what it finished
 * streams as done and it starts at the first step it had not finished. A
 * `--resume` with no unfinished run is a full run.
 */
function runOptions(selection: ApplySelection, steps: StepDef[], ctx: ApplyContext, probes: Probes): ApplyRunOptions {
  if (selection.only !== undefined) return { only: selection.only };
  if (selection.from !== undefined) return { from: selection.from, record: "continue" };
  const run = selection.resume ? readSetupState(probes).run : undefined;
  if (run === undefined || run.endedAt !== undefined) return { record: "fresh" };
  const from = resumePoint(run, steps.filter((s) => s.applies(ctx)).map((s) => s.id));
  return { ...(from !== undefined ? { from } : {}), replay: run.done, record: "continue" };
}

/**
 * Rows whose absence makes apply's own steps fail mid-plan (home.init shells
 * git on a Mac whose /usr/bin/git is only the CLT-install shim) rather than
 * degrade. This is deliberately narrower than the interactive gate's full
 * requiredMissing: a headless run tolerates a missing herdr/claude (their
 * steps skip and report), but cannot survive a missing git or an
 * unsupported macOS — those must refuse before the first step mutates
 * anything.
 */
const HARD_PRECONDITION_IDS = new Set(["tool.macos", "tool.clt"]);

/** A row's Allow runs these with `--only` and raises its dialog at once: no git, and no slow plan before it. */
const HARD_PRECONDITION_FREE_STEPS: ReadonlySet<StepId> = new Set(["proxy.install"]);

const NOT_READY_TITLE = "This Mac is not ready to install yet";

const HARD_PRECONDITION_COPY: Record<string, { why: string; next?: string }> = {
  "tool.clt": { why: "Apple's Command Line Tools are not installed", next: "rt tools install apple-clt" },
  "tool.macos": { why: "rt needs macOS 14 or newer" },
};

async function gateHardPreconditions(args: string[], deps: ApplyDeps): Promise<void> {
  if (args.includes("--force")) return;
  const plan: { requiredMissing: string[]; groups?: { rows: Row[] }[] } = await (deps.planForGate?.() ??
    composePlan({ p: deps.probes, secrets: deps.secretPresence ?? realSecretPresence(), ci: process.env.CI === "true", mode: "plan", orgs: listOrgs() }));
  const hard = plan.requiredMissing.filter((id) => HARD_PRECONDITION_IDS.has(id));
  if (hard.length === 0) return;
  // A hard id with no copy entry still names itself, so the person is never told nothing.
  const rows = new Map((plan.groups ?? []).flatMap((g) => g.rows).map((r) => [r.id, r]));
  const copy = hard.map((id): { why: string; next?: string } => {
    const fixed = HARD_PRECONDITION_COPY[id] ?? { why: `${id} is not ready` };
    // Installed but too old reads invalid, and only the row's detail says which.
    const row = rows.get(id);
    return row?.status === "invalid" && row.detail ? { ...fixed, why: row.detail } : fixed;
  });
  const why = copy.map((c) => c.why).join(". ");
  const next = copy.length === 1 ? copy[0]!.next : undefined;
  throw new UserActionableError("not-ready", `${NOT_READY_TITLE}: ${why}`, {}, { why, ...(next ? { next } : {}) });
}

export async function setupApply(args: string[], _ctx: CommandContext = {}, deps: ApplyDeps = realApplyDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) ignoreClosedPipes();
  const human = json ? null : createStepEmitter({ labels: APPLY_LABELS, log: stepLog("setup.apply") });
  const forward: Emit = human ? human.emit : (ev) => deps.json(ev);

  let result: { ok: boolean; failedStep?: StepId };
  let selection: ApplySelection = { resume: false };
  let claim: { attach: boolean; lock?: UpdateLock } = { attach: false };
  // Printed after the summary: mid-run, a line would land inside the live step view.
  const warnings: RunWarning[] = [];
  try {
    selection = resolveApplySelection(args);
    claim = claimRun(selection, deps);
    if (claim.attach) {
      result = await attachToRun(deps.probes, forward, { holderAlive: deps.holderAlive ?? (() => false), ...(deps.attachSleep ? { sleep: deps.attachSleep } : {}) });
    } else {
      // Emptied the moment the run is claimed: until then an attach would replay the last run.
      const emit = selection.only === undefined ? recordingEmit(deps.probes, forward, { truncate: true }) : forward;
      if (selection.only === undefined || !HARD_PRECONDITION_FREE_STEPS.has(selection.only)) await gateHardPreconditions(args, deps);
      const ctx: ApplyContext = await createApplyContext({
        probes: deps.probes,
        emit,
        secrets: deps.secrets,
        relay: deps.relay,
        secretPresence: deps.secretPresence,
        flags: { ...applyFlags(args), appDriven: json },
        needOpts: deps.needOpts,
        ...(human ? { tip: human.tip } : {}),
      });
      await human?.settle();
      const steps = deps.steps ?? STEPS;
      const lock = claim.lock;
      const whole = selection.only === undefined;
      const afterRecord = async ({ ok }: { ok: boolean }): Promise<void> => {
        if (ok && whole) await finishWholeRun(deps, warnings);
        if (ok && !whole && selection.only !== appsRestartStep.id) oweRestart(deps, warnings);
      };
      const beforeDone = (): void => lock?.release();
      result = await runApplyWith(steps, ctx, { ...runOptions(selection, steps, ctx, deps.probes), afterRecord, beforeDone });
    }
  } catch (err) {
    claim.lock?.release();
    await human?.flush();
    if (err instanceof UserActionableError) {
      // Thrown before `plan` ever reaches the stream (a bad step flag, a run
      // already going, a Mac not ready), so nothing else has gone out yet;
      // print the same exit-2 envelope every other setup verb uses.
      return exitWithUserError(err, json, sinkOf(deps), err.code === "not-ready" ? { title: NOT_READY_TITLE } : undefined);
    }
    // A real bug — whether it happened building the context (nothing ever
    // reached the stream) or inside runApplyWith (apply.ts's `finally`
    // already emitted the terminal `done` event before rethrowing) — is not
    // user-actionable either way; let the process crash at exit 1 rather
    // than report it as a setup problem.
    throw err;
  }

  await human?.flush();
  for (const w of warnings) warnLine(json, w.title, w.detail);
  if (!result.ok) return deps.exit(2);
}

interface RunWarning {
  title: string;
  detail: string;
}

function warningOf(title: string, err: unknown): RunWarning {
  return { title, detail: err instanceof Error ? err.message : String(err) };
}

/** An `--only` run restarts no apps, so the next Finish owes them one. */
function oweRestart(deps: ApplyDeps, warnings: RunWarning[]): void {
  try {
    oweAppsRestart(deps.probes);
  } catch (err) {
    warnings.push(warningOf("Your apps may keep running old code until the next restart", err));
  }
}

/** A full, `--from` or resumed run that ended ok has run every step that was left, so it stamps and finishes like a full one. */
async function finishWholeRun(deps: ApplyDeps, warnings: RunWarning[]): Promise<void> {
  const stamp = stampUpdateWhenNothingPends(deps);
  if (stamp) warnings.push(stamp);
  const finish = await finishIfClear(deps);
  if (finish) warnings.push(finish);
}

function migrationIdsOf(deps: ApplyDeps): string[] {
  return (deps.migrations ?? MIGRATIONS).map((m) => m.id);
}

/**
 * A whole run just did everything an update run re-applies, so only a pending
 * migration still needs one. Unstamped, the update run a fresh Mac's Finish
 * starts would redo the whole Install.
 */
function stampUpdateWhenNothingPends(deps: ApplyDeps): RunWarning | null {
  try {
    const applied = readSetupState(deps.probes).migrations;
    if (pendingMigrationIds(applied, migrationIdsOf(deps)).length > 0) return null;
    updateSetupState(deps.probes, (s) => ({ ...s, lastUpdate: { version: deps.version ?? rtVersion(), at: deps.probes.now().toISOString() } }));
    return null;
  } catch (err) {
    return warningOf("The update version was not saved", err);
  }
}

/**
 * The wizard's Finish waits on the plan's finish blockers; a whole run that
 * leaves none has done everything Finish would, and a terminal or
 * `--post-install` setup has no wizard to press it in.
 */
async function finishIfClear(deps: ApplyDeps): Promise<RunWarning | null> {
  try {
    const plan = await (deps.planForFinish?.() ??
      composePlan({ p: deps.probes, secrets: deps.secretPresence ?? realSecretPresence(), ci: process.env.CI === "true", mode: "plan", orgs: listOrgs() }));
    if (plan.finishBlockedBy.length === 0) markSetupFinished(deps.probes);
    return null;
  } catch (err) {
    return warningOf("Setup was left unfinished because the finish check failed", err);
  }
}

/** Runs on a stamped launch too: a dev app released after the stamp would otherwise never be announced. */
async function announceDevApp(deps: ApplyDeps): Promise<void> {
  try {
    if (deps.autoUpdateOn?.()) return;
    const notice = await deps.devAppNotice?.();
    if (!notice || readSetupState(deps.probes).devAppAnnounced === notice.version) return;
    (deps.notify ?? (() => {}))(SETUP_UPDATE_CATEGORY, notice.title, notice.message, notice.id);
    updateSetupState(deps.probes, (st) => ({ ...st, devAppAnnounced: notice.version }));
  } catch (err) {
    logCliEvent("warn", "setup.update", `dev app notice skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `rt setup update [--force] [--json]`: the app runs this at every launch;
 * by hand it re-applies after an update. Every decision is rt's: a Mac whose
 * setup has not finished skips, a version already stamped skips unless a
 * migration is still pending here, and a run stamps its version whatever
 * happened so a broken item nags once per release. A pending migration's
 * rerun at a later launch runs only org.folder, org.pull and the pending
 * migrations, and changes no stamp and posts no notification. `need` events cannot occur (update-safe steps are `kind: "rt"`),
 * so the context is non-interactive.
 */
export async function setupUpdate(args: string[], _ctx: CommandContext = {}, deps: ApplyDeps = realApplyDeps()): Promise<void> {
  const json = args.includes("--json");
  const human = json ? null : createStepEmitter({ labels: UPDATE_LABELS, log: stepLog("setup.update") });
  const emit: Emit = human ? human.emit : (ev) => deps.json(ev);
  const version = deps.version ?? rtVersion();

  for (const flag of ["--from", "--only"]) {
    if (args.includes(flag)) {
      const err = new UserActionableError("unknown-flag", `${flag} does not apply to an update, which always runs every safe step`);
      return exitWithUserError(err, json, sinkOf(deps));
    }
  }

  const decision = decideUpdate(deps.probes, version, args.includes("--force"), migrationIdsOf(deps));
  if (decision.kind === "not-set-up") {
    if (json) emit({ event: "done", ok: true, skipped: "not-set-up" });
    else out.print(out.line("pending", "Setup has not finished on this Mac yet"), out.callout("next", out.cmd("rt setup install")));
    return;
  }
  if (decision.kind === "current") {
    if (json) emit({ event: "done", ok: true, skipped: "current" });
    else out.print(out.line("skipped", "Nothing to update", `already applied for ${decision.version}`));
    // A run holding the lock announces at its end; asking here too would post twice and race its state write.
    let held = false;
    try {
      if (deps.devAppNotice) {
        held = deps.updateLock?.acquire() ?? false;
        if (held || !deps.updateLock) await announceDevApp(deps);
      }
    } catch (err) {
      logCliEvent("warn", "setup.update", `dev app notice skipped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (held) deps.updateLock?.release();
    }
    return;
  }

  // A lock that cannot be taken must not stop a Mac from being updated.
  let lock = deps.updateLock;
  let lockError: string | null = null;
  let busy = false;
  try {
    busy = lock !== undefined && !lock.acquire();
  } catch (err) {
    lockError = err instanceof Error ? err.message : String(err);
    lock = undefined;
  }
  if (busy) {
    if (json) emit({ event: "done", ok: true, skipped: "running" });
    else out.print(out.line("skipped", "Another update is already running"));
    return;
  }

  let needsAttention = false;
  // Released here rather than after the exit: process.exit skips a finally.
  try {
    const ctx: ApplyContext = await createApplyContext({
      probes: deps.probes,
      emit,
      secrets: deps.secrets,
      relay: deps.relay,
      secretPresence: deps.secretPresence,
      flags: { nonInteractive: true, teamOfOne: false, ci: process.env.CI === "true", update: true },
      needOpts: deps.needOpts,
      ...(human ? { tip: human.tip } : {}),
    });
    await human?.settle();
    const retry = decision.kind === "run" && decision.retry === true;
    const result: UpdateRunResult = await runUpdateWith(deps.steps ?? STEPS, deps.migrations ?? MIGRATIONS, ctx, { retry, ...(deps.setupNeedsYou && readsSetupStatusAfterUpdate(version) ? { setupNeedsYou: deps.setupNeedsYou } : {}) });
    const lastId = result.outcomes.at(-1)?.id;
    if (lockError && lastId) emit({ event: "log", id: lastId, line: `warn: setup update lock not taken, running unguarded: ${lockError}` });

    if (!retry) {
      try {
        updateSetupState(deps.probes, (s) => ({ ...s, lastUpdate: { version, at: deps.probes.now().toISOString() } }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (lastId) emit({ event: "log", id: lastId, line: `warn: setup update stamp not persisted: ${message}` });
      }
    }

    const notification = updateNotification(version, result.outcomes);
    if (notification && !retry) (deps.notify ?? (() => {}))(SETUP_UPDATE_CATEGORY, notification.title, notification.message, notification.id);

    await announceDevApp(deps);

    needsAttention = notification !== null;
  } finally {
    lock?.release();
    await human?.flush();
  }
  if (needsAttention) deps.exit(2);
}

// ─── pack (`rt setup pack`) ─────────────────────────────────────────────

/** Maps `setupPackFlow`'s honest `{ok,detail}` to an exit-2 code: the flow's own fixed no-manifest detail gets its own code; anything else (a malformed pack, a step failure) is a generic pack error rather than a misleading "no manifest". */
function packErrorCode(result: { detail: string }): string {
  if (result.detail === NO_MANIFEST_DETAIL) return "no-manifest";
  return "pack-error";
}

export async function setupPack(args: string[], _ctx: CommandContext = {}, deps: ApplyDeps = realApplyDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const ctx: ApplyContext = await createApplyContext({
      probes: deps.probes,
      emit: () => {},
      secrets: deps.secrets,
      relay: deps.relay,
      secretPresence: deps.secretPresence,
      flags: applyFlags(args),
      needOpts: deps.needOpts,
    });
    const result = await setupPackFlow(ctx);
    if (!result.ok) {
      throw new UserActionableError(packErrorCode(result), result.detail);
    }
    if (json) deps.json(envelope({ ok: true, detail: result.detail }, deps.probes.now()));
    else out.print(out.line("done", "Pack is set up", result.detail));
  } catch (err) {
    if (err instanceof UserActionableError) return exitWithUserError(err, json, sinkOf(deps));
    throw err;
  }
}

// ─── setup install (`rt setup install`, the TTY walk) ──────────────────────

/**
 * `rt setup install`. A TTY gets the interactive walk: the plan, then a
 * confirmation before running Install. Anything else (no TTY, or `--json`
 * explicitly requested) behaves exactly like `rt setup status` — never a
 * prompt, since nobody's there to answer it.
 */
export async function setupInteractive(args: string[], _ctx: CommandContext = {}, deps: ApplyDeps = realApplyDeps()): Promise<void> {
  const json = args.includes("--json");
  const setupDeps: SetupDeps = { probes: deps.probes, secrets: deps.secretPresence ?? realSecretPresence(), json: deps.json, exit: deps.exit };

  if (!deps.isTTY() || json) return setupStatus(args, _ctx, setupDeps);

  const plan = await composePlan({ p: deps.probes, secrets: setupDeps.secrets, ci: process.env.CI === "true", mode: "plan", orgs: listOrgs() });
  out.print(...planBlocks(plan, "plan"));

  if (!plan.canInstall && !args.includes("--force")) {
    out.fail({ title: NOT_READY_TITLE, why: `Waiting on ${rowTitles(plan, plan.requiredMissing).join(", ")}` });
    return deps.exit(2);
  }

  const proceed = await deps.confirm("Install now?");
  if (!proceed) return;

  return setupApply([], _ctx, deps);
}

// ─── intent (`rt setup intent`) ────────────────────────────────────────────

export interface IntentDeps {
  probes: Probes;
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
}

export function realIntentDeps(): IntentDeps {
  return { probes: createRealProbes(), json: (v) => out.json(v), exit: process.exit };
}

function printIntentResult(deps: IntentDeps, json: boolean, body: Record<string, unknown>): void {
  if (json) {
    deps.json(envelope(body, deps.probes.now()));
    return;
  }
  out.print(out.line("done", "Setup intent recorded", `${body.mode}${body.homeRepo ? ` ${body.homeRepo}` : ""}`));
}

/**
 * `rt setup intent restore <org>/<repo>` / `rt setup intent clear` — hidden,
 * records intent only. `rt home restore` brings the repo and key over and
 * records the restore intent itself.
 */
export async function setupIntent(args: string[], _ctx: CommandContext = {}, deps: IntentDeps = realIntentDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const sub = args[0];
    if (sub === "restore") {
      const homeRepo = args[1];
      if (!homeRepo || !HOME_REPO_PATTERN.test(homeRepo)) {
        throw new UserActionableError("bad-args", "usage: rt setup intent restore <org>/<repo> | rt setup intent solo | rt setup intent clear");
      }
      writeIntent(deps.probes, { v: 1, at: deps.probes.now().toISOString(), mode: "restore", restore: { homeRepo } });
      printIntentResult(deps, json, { mode: "restore", homeRepo });
      return;
    }
    if (sub === "solo") {
      const orgs = discoverOrgs(deps.probes);
      if (orgs.length > 0) {
        const folders = orgs.map((slug) => `~/.mattstack/orgs/${slug}`).join(" and ");
        throw new UserActionableError(
          "team-exists",
          `A team is already set up on this Mac (${orgs.join(", ")}), and Just me needs a Mac with no team. Remove ${folders}, or pick Join or Create instead.`,
        );
      }
      writeIntent(deps.probes, { v: 1, at: deps.probes.now().toISOString(), mode: "solo" });
      printIntentResult(deps, json, { mode: "solo" });
      return;
    }
    if (sub === "clear") {
      clearIntent(deps.probes);
      printIntentResult(deps, json, { mode: "clear" });
      return;
    }
    throw new UserActionableError("bad-args", "usage: rt setup intent restore <org>/<repo> | rt setup intent solo | rt setup intent clear");
  } catch (err) {
    if (err instanceof UserActionableError) return exitWithUserError(err, json, sinkOf(deps));
    throw err;
  }
}

// ─── finish (`rt setup finish`) ─────────────────────────────────────────

export type FinishDeps = IntentDeps;

export interface AfterFinish {
  update(opts: { json: boolean }): Promise<void>;
  restartApps(p: Probes): Promise<StepOutcome>;
  startHerdr(): Promise<HerdrStartResult>;
  warn(json: boolean, title: string, detail: string): void;
  /** The setup window has closed by the time this runs, so a notification is the only place the app shows it. */
  notify(title: string, message: string): void;
}

/** The update run Finish starts. In `--json` it prints nothing, so `rt setup finish --json` stays one envelope, and a needs-you item never turns the Finish into an exit 2: the run notifies on its own. */
export async function updateAfterFinish(opts: { json: boolean }, deps: ApplyDeps = realApplyDeps()): Promise<void> {
  const quiet: ApplyDeps = { ...deps, json: opts.json ? () => {} : deps.json, exit: (() => undefined) as unknown as ApplyDeps["exit"] };
  await setupUpdate(opts.json ? ["--json"] : [], {}, quiet);
}

export const REAL_AFTER_FINISH: AfterFinish = {
  update: (opts) => updateAfterFinish(opts),
  restartApps: (p) => restartServedApps(p, (line) => logCliEvent("debug", "setup.finish", line)),
  startHerdr,
  warn: warnLine,
  notify: (title, message) => notifyEnabled(SETUP_UPDATE_CATEGORY, title, message, undefined, undefined, "setup-finish-herdr"),
};

const HERDR_RETRY = "Run rt herdr start to try again";

/** The tray's launch-time herdr start skips a Mac whose setup is still open, so a fresh join has nothing else to start it. */
async function startHerdrAfterFinish(json: boolean, after: AfterFinish): Promise<void> {
  let detail: string;
  try {
    const result = await after.startHerdr();
    if (result.state === "running") return;
    if (result.state === "started") {
      if (!json) out.print(out.line("done", "Started herdr"));
      return;
    }
    detail = result.state === "not-installed" ? HERDR_NOT_INSTALLED : `${result.detail}. ${HERDR_RETRY}`;
  } catch (err) {
    detail = `${err instanceof Error ? err.message : String(err)}. ${HERDR_RETRY}`;
  }
  after.warn(json, "herdr did not start", detail);
  // The --json envelope is already on stdout, so a throw here would turn a recorded Finish into a failed exit.
  try {
    after.notify("herdr did not start", detail);
  } catch (err) {
    logCliEvent("warn", "setup", `The herdr notification was not posted: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** mattstack.app runs this at the wizard's Finish; until it has, every launch reopens setup. */
export async function setupFinish(args: string[], _ctx: CommandContext = {}, deps: FinishDeps = realIntentDeps(), after: AfterFinish = REAL_AFTER_FINISH): Promise<void> {
  const json = args.includes("--json");
  const { finishedAt } = markSetupFinished(deps.probes);
  if (json) deps.json(envelope({ ok: true, finishedAt }, deps.probes.now()));
  else out.print(out.line("done", "Setup is finished on this Mac"));

  // The launch-time update run skipped this Mac while setup was open, so
  // without one here a pending migration would wait for the next launch.
  try {
    await after.update({ json });
  } catch (err) {
    after.warn(json, "The update after Finish did not finish", err instanceof Error ? err.message : String(err));
  }
  await restartAppsAfterFinish(json, deps.probes, after);
  await startHerdrAfterFinish(json, after);
}

/**
 * Restarts only while an `--only` fix left a restart owed and the update run above did not settle it: a whole run
 * already restarted the apps, and a second restart would catch P7's "Open the board" mid-load. A failed restart is a
 * caveat on a Finish that already happened, never a failed exit.
 */
async function restartAppsAfterFinish(json: boolean, p: Probes, after: AfterFinish): Promise<void> {
  try {
    if (!appsRestartOwed(p)) return;
  } catch (err) {
    logCliEvent("warn", "setup.finish", `apps restart mark unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  let outcome: StepOutcome;
  try {
    outcome = await after.restartApps(p);
  } catch (err) {
    outcome = { state: "partial", detail: err instanceof Error ? err.message : String(err) };
  }
  if (outcome.state === "done") {
    if (!json) out.print(out.line("done", outcome.detail ?? "Restarted your apps"));
    return;
  }
  if (outcome.state === "skipped") {
    logCliEvent("debug", "setup.finish", `apps not restarted: ${outcome.detail}`);
    return;
  }
  const remedy = "remedy" in outcome && outcome.remedy ? `. ${outcome.remedy}` : "";
  after.warn(json, "Some apps did not restart", `${outcome.detail}${remedy}`);
}

// ─── repo-root (`rt setup repo-root set`) ──────────────────────────────────

export interface RepoRootDeps {
  probes: Probes;
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
  isTTY: () => boolean;
  /** Reads the full stdin body: valid JSON parses to its value; anything else comes back as the trimmed raw string; empty stdin is null. Never throws. */
  stdin: () => Promise<unknown>;
  writeSetting: typeof setSetting;
}

export function realRepoRootDeps(): RepoRootDeps {
  return {
    probes: createRealProbes(),
    json: (v) => out.json(v),
    exit: process.exit,
    isTTY: () => process.stdin.isTTY === true,
    stdin: readSmartStdin,
    writeSetting: setSetting,
  };
}

function extractRepoRootArg(input: unknown): string | null {
  if (typeof input === "string" && input.trim() !== "") return input.trim();
  if (isPlainObject(input)) {
    const v = input.root;
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

/**
 * Validates the folder through checkRepoRoot, then writes rt.repoRoots
 * directly once the home repo exists and stages it otherwise, because the
 * machine store lives inside the home repo and creating it before
 * `home.init` clones would make that clone fail on a non-empty target. See
 * lib/setup/repo-root.ts for the shared guard.
 */
export async function setupRepoRootSet(args: string[], _ctx: CommandContext = {}, deps: RepoRootDeps = realRepoRootDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    let raw = args.find((a) => !a.startsWith("--"));
    if (!raw) {
      if (deps.isTTY()) {
        // Checked BEFORE any stdin read: reading stdin first would block on
        // EOF at a real terminal instead of showing usage. There is
        // deliberately no prompt here, since the only prompt on this deps
        // shape masks input, and a folder path is not a secret.
        throw new UserActionableError("usage", "usage: rt setup repo-root set <folder> [--json]");
      }
      const input = await deps.stdin();
      raw = extractRepoRootArg(input) ?? undefined;
      if (!raw) throw new UserActionableError("bad-stdin", 'No folder given. Pipe {"root": "<path>"} on stdin');
    }

    const check = checkRepoRoot(deps.probes, raw);
    if (!check.ok) throw new UserActionableError("bad-path", check.detail);

    if (deps.probes.exists(homeGitDir(deps.probes.home))) {
      // Replace only the primary root: the tail entries are a supported state
      // (added by hand via rt settings set), and dropping them would silently
      // orphan every repo cloned under them.
      const rest = (() => {
        try {
          return (getSetting<string[]>("rt.repoRoots").value ?? []).slice(1);
        } catch {
          return [];
        }
      })();
      deps.writeSetting("rt.repoRoots", [check.path, ...rest], "machine");
    } else {
      stageRepoRoot(deps.probes, check.path);
    }

    if (json) deps.json(envelope({ path: check.path, tccWarning: check.tccWarning }, deps.probes.now()));
    else out.print(out.line("done", "Repo folder saved", check.path), ...(check.tccWarning ? [out.callout("note", check.tccWarning)] : []));
  } catch (err) {
    if (err instanceof UserActionableError) {
      return exitWithUserError(err, json, sinkOf(deps), err.code === "usage" ? { title: "Which folder?", next: out.cmd("rt setup repo-root set <folder>") } : undefined);
    }
    throw err;
  }
}

// ─── repo placement (`rt setup repo place`) ────────────────────────────────

export interface RepoPlaceDeps {
  probes: Probes;
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
  isTTY: () => boolean;
  /** Reads the full stdin body: valid JSON parses to its value; anything else comes back as the trimmed raw string; empty stdin is null. Never throws. */
  stdin: () => Promise<unknown>;
  /** The team's tracked repo identities, in raw `host/path` form. */
  tracked: () => string[];
  /** `rt.repoRoots`, `~` expanded. */
  repoRoots: () => string[];
}

export function realRepoPlaceDeps(): RepoPlaceDeps {
  const probes = createRealProbes();
  return {
    probes,
    json: (v) => out.json(v),
    exit: process.exit,
    isTTY: () => process.stdin.isTTY === true,
    stdin: readSmartStdin,
    tracked: () => trackedIdentities(probes),
    repoRoots: () => configuredRepoRoots(probes),
  };
}

const REPO_PLACE_USAGE = "usage: rt setup repo place <identity> (--checkout <path> | --clone-to <path>) [--json]";

function placeRequest(args: string[]): { identity: string; mode: PlacementMode; path: string } {
  const checkout = flagValue(args, "--checkout");
  const cloneTo = flagValue(args, "--clone-to");
  const identity = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--checkout" && args[i - 1] !== "--clone-to");
  if (!identity || (checkout === undefined) === (cloneTo === undefined)) throw new UserActionableError("usage", REPO_PLACE_USAGE);
  return checkout !== undefined ? { identity, mode: "checkout", path: checkout } : { identity, mode: "clone", path: cloneTo! };
}

function placeRequestFromStdin(input: unknown): { identity: string; mode: PlacementMode; path: string } | null {
  if (!isPlainObject(input)) return null;
  const { identity, mode, path } = input;
  if (typeof identity !== "string" || identity.trim() === "" || typeof path !== "string" || (mode !== "checkout" && mode !== "clone")) return null;
  return { identity: identity.trim(), mode, path };
}

/**
 * Records one tracked repo's answer on the "Your repos" page after the same
 * checks the row runs, so the row and this verb never disagree. A clone
 * destination is checked against every other tracked repo's placement or
 * default, which is what keeps two repos sharing a basename apart.
 */
export async function setupRepoPlace(args: string[], _ctx: CommandContext = {}, deps: RepoPlaceDeps = realRepoPlaceDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    let request: { identity: string; mode: PlacementMode; path: string };
    if (args.some((a) => !a.startsWith("--"))) {
      request = placeRequest(args);
    } else {
      if (deps.isTTY()) throw new UserActionableError("usage", REPO_PLACE_USAGE);
      const fromStdin = placeRequestFromStdin(await deps.stdin());
      if (!fromStdin) throw new UserActionableError("bad-stdin", 'No placement given. Pipe {"identity": "<host/path>", "mode": "checkout" | "clone", "path": "<path>"} on stdin');
      request = fromStdin;
    }

    const { probes } = deps;
    const tracked = deps.tracked();
    if (!tracked.includes(request.identity)) throw new UserActionableError("untracked", `${request.identity} isn't one of your team's repos.`);
    let check: CheckoutCheck;
    if (request.mode === "checkout") {
      check = await checkCheckout(probes, request.identity, request.path, { tracked });
    } else {
      const resolved = await resolvePlacements(probes, tracked, deps.repoRoots());
      check = checkCloneTarget(probes, request.path, takenFor(resolved, tracked, request.identity));
    }
    if (!check.ok) throw new UserActionableError("bad-path", check.detail);

    writePlacement(probes, request.identity, { mode: request.mode, path: check.path });
    if (json) deps.json(envelope({ identity: request.identity, mode: request.mode, path: check.path }, probes.now()));
    else out.print(out.line("done", request.mode === "checkout" ? "Checkout saved" : "Clone location saved", check.path));
  } catch (err) {
    if (err instanceof UserActionableError) {
      return exitWithUserError(err, json, sinkOf(deps), err.code === "usage" ? { title: "Which repo, and where?", next: out.cmd("rt setup repo place <identity> --checkout <path>") } : undefined);
    }
    throw err;
  }
}

// ─── home remote (`rt home remote set`) ────────────────────────────────────

export interface HomeRemoteDeps {
  probes: Probes;
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
  isTTY: () => boolean;
  /** Reads the full stdin body: valid JSON parses to its value; anything else comes back as the trimmed raw string; empty stdin is null. Never throws. */
  stdin: () => Promise<unknown>;
}

export function realHomeRemoteDeps(): HomeRemoteDeps {
  return {
    probes: createRealProbes(),
    json: (v) => out.json(v),
    exit: process.exit,
    isTTY: () => process.stdin.isTTY === true,
    stdin: readSmartStdin,
  };
}

const HOME_REMOTE_USAGE = "usage: rt home remote set <url> | --create [--name <repo>] [--json]";
/** A gh repo name: what `gh repo create` accepts, and never something argv could read as a flag. */
const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function extractHomeRemoteInput(input: unknown): HomeRemoteInput {
  if (typeof input === "string" && input.trim() !== "") return { url: input.trim() };
  if (!isPlainObject(input)) return {};
  const out: HomeRemoteInput = {};
  if (typeof input.url === "string" && input.url.trim() !== "") out.url = input.url.trim();
  if (input.alternative === "create" || input.create === true) out.create = true;
  if (typeof input.name === "string" && input.name.trim() !== "") out.name = input.name.trim();
  return out;
}

/**
 * Points the home repo at a remote and pushes (`setHomeRemote`). Before the
 * home repo exists the choice is staged in setup state instead, and home.init
 * pushes to it. The row that offers this is optional, so a refusal here never
 * blocks Finish; every failure is an exit-2 envelope the app renders on the row.
 */
export async function homeRemoteSet(args: string[], _ctx: CommandContext = {}, deps: HomeRemoteDeps = realHomeRemoteDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const nameFlagAt = args.indexOf("--name");
    const nameValueAt = nameFlagAt >= 0 ? nameFlagAt + 1 : -1;
    let url = args.find((a, i) => !a.startsWith("--") && i !== nameValueAt);
    let create = args.includes("--create");
    let name = nameFlagAt >= 0 ? args[nameFlagAt + 1] : undefined;
    if (nameFlagAt >= 0 && (name === undefined || !REPO_NAME_PATTERN.test(name))) {
      throw new UserActionableError("usage", `--name needs a repo name (letters, digits, dots, dashes); ${HOME_REMOTE_USAGE}`);
    }
    if (url && create) throw new UserActionableError("usage", `give a URL or --create, not both; ${HOME_REMOTE_USAGE}`);
    if (!url && !create) {
      if (deps.isTTY()) throw new UserActionableError("usage", HOME_REMOTE_USAGE);
      const input = extractHomeRemoteInput(await deps.stdin());
      url = input.url;
      create = input.create ?? false;
      name = input.name ?? name;
      if (!url && !create) throw new UserActionableError("bad-stdin", 'No remote given. Pipe {"url": "<git url>"} or {"alternative": "create"} on stdin');
      if (name !== undefined && !REPO_NAME_PATTERN.test(name)) throw new UserActionableError("bad-stdin", "The name must be a repo name (letters, digits, dots, dashes)");
    }
    if (url) assertRemoteUrl(url);
    const input: HomeRemoteInput = url ? { url } : { create: true, ...(name !== undefined ? { name } : {}) };

    if (!deps.probes.exists(homeGitDir(deps.probes.home))) {
      stageHomeRemote(deps.probes, input);
      if (json) deps.json(envelope({ staged: true, url: url ?? null, created: false, pushed: false }, deps.probes.now()));
      else out.print(out.line("done", "Install pushes your settings there", url ?? "A new private repo"));
      return;
    }

    const result = await setHomeRemote(deps.probes, input);
    markHomeRemoteApplied(deps.probes, result);
    if (json) deps.json(envelope({ url: result.url, remote: result.remote, pushed: result.pushed, created: result.created }, deps.probes.now()));
    else out.print(out.line("done", result.created ? "Created a private repo and pushed your home repo to it" : "Pushed your home repo", result.url));
  } catch (err) {
    if (err instanceof UserActionableError) {
      return exitWithUserError(err, json, sinkOf(deps), err.code === "usage" ? { title: "Which remote?", next: out.cmd("rt home remote set <url>") } : undefined);
    }
    throw err;
  }
}

// ─── home backup (`rt setup home-backup`) ──────────────────────────────────

export interface HomeBackupDeps {
  probes: Probes;
  /** One machine line on stdout: a --json envelope. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
  /** rt's stored GitHub token, or null. */
  githubToken: () => Promise<string | null>;
}

function realHomeBackupDeps(): HomeBackupDeps {
  const probes = createRealProbes();
  return { probes, json: (v) => out.json(v), exit: process.exit, githubToken: () => readStoredGitHubToken(probes) };
}

async function canCreateGitHubRepo(deps: HomeBackupDeps): Promise<boolean> {
  if ((await deps.probes.exec(["gh", "auth", "status", "--hostname", "github.com"])).code === 0) return true;
  return (await createCapableGitHubToken(deps.probes, deps.githubToken)) !== null;
}

const HOME_BACKUP_USAGE = "rt setup home-backup local|remote";

/** P5b's "Your settings" choice. `remote` keeps a url or create that `rt home remote set` already staged. */
export async function setupHomeBackup(args: string[], _ctx: CommandContext = {}, deps: HomeBackupDeps = realHomeBackupDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const choice = args.find((a) => !a.startsWith("--"));
  if (choice !== "local" && choice !== "remote") {
    const err = new UserActionableError("usage", `${choice ?? "Nothing"} is not a place for your settings. Use local or remote`);
    return exitWithUserError(err, json, sinkOf(deps), usageFailure("Keep your settings on this Mac or in a remote repo?", HOME_BACKUP_USAGE));
  }
  let homeBackup = writeHomeBackup(deps.probes, choice);
  if (homeBackup.mode === "local") clearGitHubSignIn(deps.probes);
  // With gh signed in or a token that can create repos, GitHub needs nothing more from the member: rt creates the private repo when setup runs.
  // An existing origin is staged by its url, so the run pushes there; it is never a reason to create a second repo.
  if (homeBackup.mode === "remote" && homeBackup.url === undefined) {
    const backupOrigin = await homeBackupOrigin(deps.probes);
    if (backupOrigin !== null) homeBackup = stageHomeRemote(deps.probes, { url: backupOrigin });
    else if ((await homeOrigin(deps.probes)) !== null) homeBackup = stageHomeRemote(deps.probes, {});
    else if (!homeBackup.create && (await canCreateGitHubRepo(deps))) homeBackup = stageHomeRemote(deps.probes, { create: true });
  }
  if (json) deps.json(envelope({ homeBackup }, deps.probes.now()));
  else out.print(out.line("done", choice === "local" ? "Your settings stay on this Mac" : "Your settings go to a remote repo"));
}

// ─── Per-integration verbs ─────────────────────────────────────────────────

/** Reads and writes user-scope credentials: store ready (age key + user/.sops.yaml) → the real sops store; otherwise the connect-verb caller stages instead. */
export interface SecretWriter {
  storeReady(): Promise<boolean>;
  write(domain: "rt" | "board", key: string, value: string): Promise<void>;
}

export function realSecretWriter(): SecretWriter {
  const seams: SecretsSeams = { ageKeySeam: createRealAgeKeySeam(), execSeam: createRealSecretsExecSeam() };
  return {
    async storeReady() {
      return personalStoreReady(seams);
    },
    async write(domain, key, value) {
      await writeSecret(domain, key, value, seams);
    },
  };
}

/**
 * Team-scoped secrets (Slack's client/signing secret, a future shared service
 * token). Backed by the real N-recipient team store (lib/secrets/team-store.ts):
 * `orgs/<slug>/mattstack/org/secrets/<domain>.json`, encrypted to every team
 * member's age key via `orgs/<slug>/.sops.yaml`. `write` mirrors
 * `storeCredential`'s own age-key-gated fallback (stage when there's no key
 * yet) so a team secret written before `rt home init` still lands somewhere
 * real instead of throwing — and stages on `NoTeamRecipientsError` too (a
 * freshly-scaffolded team's `.sops.yaml` can name zero recipients before
 * anyone syncs members), for the exact same reason: `setupSlackCreateApp`
 * writes these secrets AFTER creating the Slack app remotely, so throwing
 * here would exit-2 an already-created, now-orphaned app. `reason` tells
 * the two staging causes apart so a caller can print the right explanation
 * instead of a generic one. Every OTHER store failure (sops itself failing)
 * still propagates so the caller can turn it into an honest exit-2 before
 * any settings write happens. The staging domain name is unchanged from the
 * store's pre-team-store interim so staged values from before this swap
 * keep resolving.
 */
export interface TeamSecrets {
  read(slug: string, domain: "rt" | "board", key: string): Promise<string | null>;
  write(
    slug: string,
    domain: "rt" | "board",
    key: string,
    value: string,
  ): Promise<{ staged: boolean; reason?: "no-age-key" | "no-recipients" }>;
}

function teamScopedDomain(slug: string, domain: string): string {
  return `team-${slug}-${domain}`;
}

export function realTeamSecrets(p: Probes): TeamSecrets {
  return {
    async read(slug, domain, key) {
      const seams = createRealTeamSecretsSeams(slug);
      try {
        const stored = await readTeamSecret(slug, domain, key, seams);
        if (stored !== null) return stored;
      } catch (err) {
        if (!(err instanceof NoAgeKeyError)) throw err;
      }
      return readStagedSecret(p, teamScopedDomain(slug, domain), key);
    },
    async write(slug, domain, key, value) {
      const seams = createRealTeamSecretsSeams(slug);
      try {
        await writeTeamSecret(slug, domain, key, value, seams);
        return { staged: false };
      } catch (err) {
        if (err instanceof NoAgeKeyError) {
          stageSecret(p, teamScopedDomain(slug, domain), key, value);
          return { staged: true, reason: "no-age-key" };
        }
        if (err instanceof NoTeamRecipientsError) {
          stageSecret(p, teamScopedDomain(slug, domain), key, value);
          return { staged: true, reason: "no-recipients" };
        }
        throw err;
      }
    },
  };
}

export interface ConnectDeps extends SetupDeps {
  forgeLogin?: typeof forgeLogin;
  exit: (code: number) => never;
  /** Reads the full stdin body: valid JSON parses to its value; anything else (a bare token line) comes back as the trimmed raw string; empty stdin is null. Never throws. */
  stdin: () => Promise<unknown>;
  isTTY: () => boolean;
  promptField: (field: ConnectField) => Promise<string>;
  writer: SecretWriter;
  teamSecrets: TeamSecrets;
  writeSetting: typeof setSetting;
  /** The org store's own value for a key, unmerged; what an org write starts from. */
  readOrgSetting?: typeof getOrgSetting;
  /** Opens one OAuth callback listener on `port`, checks the callback's `state` against `expectedState`, and resolves with the `code` query param. Rejects (never hangs past its own timeout) on a state mismatch, a missing code, or a listen failure. */
  listen: (port: number, expectedState: string) => Promise<string>;
  /** Unguessable per-request token (CSRF-style) — never `Math.random`; the OAuth `state` param is the one consumer today. */
  randomState: () => string;
  loginSeams?: LoginSeams;
  sleep?: (ms: number) => Promise<void>;
}

async function readSmartStdin(): Promise<unknown> {
  const text = (await new Response(Bun.stdin.stream()).text()).trim();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const OAUTH_LISTEN_TIMEOUT_MS = 5 * 60 * 1000;
const SLACK_ERROR_MAX = 64;

export function realOAuthListen(port: number, expectedState: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    // Deferred to a macrotask, never called synchronously off the fetch handler (or the Bun.serve
    // try/catch) — resolving/rejecting this promise WHILE still inside Bun's request-handling call
    // stack sends the callback's HTTP response before it settles cleanly, and (observed empirically)
    // confuses bun:test's own error attribution for the in-process request, turning what should be a
    // normal rejection into a hard-failed test even when the caller awaits and catches it correctly.
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setTimeout(fn, 0);
    };
    const timer = setTimeout(() => {
      settle(() => reject(new SlackCallbackTimeoutError()));
      try {
        server?.stop();
      } catch {
        // already stopped
      }
    }, OAUTH_LISTEN_TIMEOUT_MS);

    let server: ReturnType<typeof Bun.serve>;
    try {
      server = Bun.serve({
        port,
        fetch(req) {
          const url = new URL(req.url);
          const code = url.searchParams.get("code");
          const state = url.searchParams.get("state");
          const slackError = url.searchParams.get("error")?.replace(/[^\w.-]/g, "").slice(0, SLACK_ERROR_MAX);
          settle(() => {
            server.stop();
            if (state !== expectedState) {
              reject(new Error("The Slack callback's state did not match, so rt rejected a possibly forged authorization code"));
            } else if (code) {
              resolve(code);
            } else if (slackError) {
              reject(new SlackCallbackError(slackError));
            } else {
              reject(new Error("slack callback request carried no code"));
            }
          });
          return new Response("You can close this tab and return to rt.");
        },
      });
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    }
  });
}

export function realConnectDeps(): ConnectDeps {
  const probes = createRealProbes();
  return {
    probes,
    secrets: realSecretPresence(),
    json: (v) => out.json(v),
    exit: process.exit,
    stdin: readSmartStdin,
    isTTY: () => process.stdin.isTTY === true,
    promptField: (field) => promptSecret(field.label),
    writer: realSecretWriter(),
    teamSecrets: realTeamSecrets(probes),
    writeSetting: setSetting,
    readOrgSetting: getOrgSetting,
    listen: realOAuthListen,
    randomState: () => randomBytes(16).toString("hex"),
  };
}

const EMPTY_SNAPSHOT: TeamSnapshot = { slug: "", integrations: {}, trackingIdentities: [], marketplaces: [], plugins: [], remote: null };

/** A connect that took its token from gh reports this, and the scope shortfall reads it back to offer a gh refresh. */
const GH_SOURCE_DETAIL = "Signed in through the gh CLI";

/** Mirrors composePlan's own team resolution (readIntent → orgRefFromIntent → readTeamSnapshot → forge enrichment) without the `--team` override these single-integration verbs don't take. */
function realResolveTeamSnapshot(p: Probes): TeamSnapshot {
  const intent = readIntent(p);
  const ref = orgRefFromIntent(intent, listOrgs());
  const snapshot = ref.slug ? readTeamSnapshot(p, ref.slug) : EMPTY_SNAPSHOT;
  return enrichSnapshotForge(snapshot, intent);
}

/** `deps.teamSnapshot` when a caller injected one (tests); the real resolver otherwise. */
function snapshotFor(deps: SetupDeps): TeamSnapshot {
  return deps.teamSnapshot ? deps.teamSnapshot() : realResolveTeamSnapshot(deps.probes);
}

/** `deps.userIntegrationOverrides` when a caller injected one (tests); the real resolver otherwise. */
function overridesFor(deps: SetupDeps): UserIntegrationOverrides {
  return deps.userIntegrationOverrides ? deps.userIntegrationOverrides() : readUserIntegrationOverrides();
}

/**
 * A joined team's `mattstack.integrations` names where a credential goes, but
 * a team is not the user — `host` is populated ONLY from `overrides`
 * (user-scope, set by an explicit `connect --host`), and only once it
 * re-passes shape validation (a stale/hand-edited store value is never
 * trusted either). The team's own declaration still reaches `declaredHost`,
 * for the row/validator to show honestly without ever fetching against it.
 */
function ctxFor(id: Integration, team: TeamSnapshot, overrides: UserIntegrationOverrides): ValidateCtx {
  const base = { team: { slug: team.slug, remote: team.remote }, linearTeamKey: team.integrations.linear?.teamKey ?? null };
  if (id === "gitlab") {
    const declaredHost = team.integrations.forge?.provider === "gitlab" ? team.integrations.forge.host : null;
    return { ...base, host: confirmedGitlabHost(overrides), declaredHost };
  }
  return { ...base, host: null };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type IntegrationRowStatus = "ready" | "missing" | "invalid" | "needs-you";

interface IntegrationResult {
  integration: Integration;
  status: IntegrationRowStatus;
  detail: string;
  scopesSeen: string[];
  handle?: string;
  owners?: string[];
}

const INTEGRATION_STATUS: Record<IntegrationRowStatus, RenderStatus> = { ready: "done", missing: "needs-you", invalid: "failed", "needs-you": "needs-you" };

function printIntegrationResult(deps: SetupDeps, json: boolean, body: IntegrationResult): void {
  if (json) {
    deps.json(envelope(body, deps.probes.now()));
    return;
  }
  out.print(out.line(INTEGRATION_STATUS[body.status], integrationDef(body.integration).title, body.detail));
}

// ─── status ─────────────────────────────────────────────────────────────

interface IntegrationEval {
  status: IntegrationRowStatus;
  detail: string;
  scopesSeen: string[];
  handle?: string;
  owners?: string[];
}

/** Narrows a validate() result to the two-valued row status, throwing the honest exit-2 error for the third ("error" = couldn't determine, never reported as a row status). */
function nonErrorEval(r: { status: "ready" | "invalid" | "error"; detail: string; scopesSeen: string[] }): IntegrationEval {
  if (r.status === "error") throw new UserActionableError("unreachable", r.detail);
  return { status: r.status, detail: r.detail, scopesSeen: r.scopesSeen };
}

function parseLogin(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as { login?: unknown };
    return typeof parsed.login === "string" ? parsed.login : null;
  } catch {
    return null;
  }
}

function parseOrgLogins(stdout: string): string[] {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((o): o is { login: string } => typeof (o as { login?: unknown })?.login === "string").map((o) => o.login);
  } catch {
    return [];
  }
}

/** Handle/owners come from a live `gh` session regardless of which credential source produced the row's own status — a stored token and a gh session are independent facts. */
async function evalGithub(p: Probes, secrets: SecretPresence, ctx: ValidateCtx): Promise<IntegrationEval> {
  const def = integrationDef("github");
  const ghStatus = await p.exec(["gh", "auth", "status", "--hostname", "github.com"]);
  const ghAuthed = ghStatus.code === 0;
  const stored = await secrets.has("rt", "githubToken");

  let base: IntegrationEval;
  if (stored === null) {
    const ghScopes = parseGhScopes(`${ghStatus.stdout}\n${ghStatus.stderr}`);
    base = ghAuthed
      ? { status: "ready", detail: `${GH_SOURCE_DETAIL}${recommendedScopeWarning("github", ghScopes)}`, scopesSeen: [] }
      : { status: "missing", detail: ghStatus.code === 127 ? "No GitHub account connected yet, and the gh CLI is not installed" : "No GitHub account connected yet", scopesSeen: [] };
  } else {
    const evaluated = nonErrorEval(await def.validate(p, stored, ctx));
    base = evaluated.status === "ready" ? { ...evaluated, detail: `${evaluated.detail}${recommendedScopeWarning("github", evaluated.scopesSeen)}` } : evaluated;
  }

  if (!ghAuthed) return base;
  const userRes = await p.exec(["gh", "api", "user"]);
  const handle = userRes.code === 0 ? parseLogin(userRes.stdout) : null;
  if (!handle) return base;
  const orgsRes = await p.exec(["gh", "api", "user/orgs"]);
  return { ...base, handle, owners: [handle, ...parseOrgLogins(orgsRes.stdout)] };
}

async function evalSlack(p: Probes, secrets: SecretPresence, snapshot: TeamSnapshot): Promise<IntegrationEval> {
  const def = integrationDef("slack");
  if (!snapshot.integrations.slack?.clientId) {
    return { status: "missing", detail: "Waiting for the team's Slack app to be set up", scopesSeen: [] };
  }
  const stored = await secrets.has(def.secret!.domain, def.secret!.key);
  if (stored === null) return { status: "missing", detail: "No Slack account connected yet", scopesSeen: [] };
  return nonErrorEval(await def.validate(p, stored, ctxFor("slack", snapshot, {})));
}

async function evalGeneric(id: Integration, p: Probes, secrets: SecretPresence, ctx: ValidateCtx): Promise<IntegrationEval> {
  const def = integrationDef(id);
  if (!def.secret) {
    return nonErrorEval(await def.validate(p, "", ctx));
  }
  const stored = await secrets.has(def.secret.domain, def.secret.key);
  if (stored === null) return { status: "missing", detail: `No ${def.title} account connected yet`, scopesSeen: [] };
  return nonErrorEval(await def.validate(p, stored, ctx));
}

export async function integrationStatus(id: Integration, args: string[], deps: SetupDeps): Promise<void> {
  const json = args.includes("--json");
  try {
    const snapshot = snapshotFor(deps);
    const ctx = ctxFor(id, snapshot, overridesFor(deps));
    const r =
      id === "github" ? await evalGithub(deps.probes, deps.secrets, ctx)
      : id === "slack" ? await evalSlack(deps.probes, deps.secrets, snapshot)
      : await evalGeneric(id, deps.probes, deps.secrets, ctx);

    const body: IntegrationResult = { integration: id, status: r.status, detail: r.detail, scopesSeen: r.scopesSeen };
    if (r.handle) body.handle = r.handle;
    if (r.owners) body.owners = r.owners;
    printIntegrationResult(deps, json, body);
  } catch (err) {
    if (err instanceof UserActionableError) return exitWithUserError(err, json, sinkOf(deps));
    throw err;
  }
}

// ─── waive / unwaive (`rt setup waive|unwaive <row-id>`) ───────────────────

export interface WaiveDeps {
  probes: Probes;
  store: WaiverStore;
  /** One machine line on stdout: a --json envelope or an NDJSON event. Never human text. */
  json: (value: unknown) => void;
  exit: (code: number) => never;
  isTTY: () => boolean;
  pick: (message: string, options: string[]) => Promise<string | null>;
}

export function realWaiveDeps(): WaiveDeps {
  return {
    probes: createRealProbes(),
    store: realWaiverStore(),
    json: (v) => out.json(v),
    exit: process.exit,
    isTTY: () => process.stdin.isTTY === true,
    pick: async (message, options) => {
      const { filterableSelect } = await import("../lib/pick-wrappers.ts");
      return filterableSelect({ message, options: options.map((n) => ({ value: n, label: n })), stderr: true });
    },
  };
}

const WAIVER_LINES: Record<"waive" | "unwaive", Record<"changed" | "unchanged", [RenderStatus, string]>> = {
  waive: { changed: ["done", "Skipped on this Mac"], unchanged: ["skipped", "Already skipped on this Mac"] },
  unwaive: { changed: ["done", "Re-armed on this Mac"], unchanged: ["skipped", "Was not skipped on this Mac"] },
};

async function runWaiver(args: string[], deps: WaiveDeps, verb: "waive" | "unwaive"): Promise<void> {
  const json = args.includes("--json");
  let id = args.find((a) => !a.startsWith("--"));
  if (!id) {
    // unwaive can only act on rows already skipped here; an empty set falls
    // through to the usage error rather than an empty picker.
    const candidates = verb === "waive" ? [...WAIVABLE_ROW_IDS] : deps.store.read();
    if (deps.isTTY() && !json && !process.env.RT_BATCH && candidates.length > 0) {
      id = (await deps.pick(verb === "waive" ? "Skip which row on this Mac?" : "Re-arm which row on this Mac?", candidates)) ?? undefined;
      if (!id) return deps.exit(0);
    } else {
      return exitWithUserError(new UserActionableError("usage", `usage: rt setup ${verb} <row-id> [--json]`), json, sinkOf(deps), {
        title: "Which row?",
        next: out.cmd(`rt setup ${verb} <row-id>`),
      });
    }
  }

  let change: WaiverChange;
  try {
    change = verb === "waive" ? waiveRow(id, deps.store) : unwaiveRow(id, deps.store);
  } catch (err) {
    if (err instanceof UserActionableError) return exitWithUserError(err, json, sinkOf(deps));
    // A store the resolver refused to edit is reported as it was raised; the
    // app shows it in its sheet and keeps the gate closed.
    out.fail({ title: "Could not save the change", why: err instanceof Error ? err.message : String(err) });
    return deps.exit(1);
  }

  if (json) {
    deps.json(envelope({ ok: true, id, changed: change.changed, waived: change.waived }, deps.probes.now()));
    return;
  }
  const [status, title] = WAIVER_LINES[verb][change.changed ? "changed" : "unchanged"];
  out.print(out.line(status, title, id));
}

export async function setupWaive(args: string[], _ctx: CommandContext = {}, deps: WaiveDeps = realWaiveDeps()): Promise<void> {
  await runWaiver(args, deps, "waive");
}

export async function setupUnwaive(args: string[], _ctx: CommandContext = {}, deps: WaiveDeps = realWaiveDeps()): Promise<void> {
  await runWaiver(args, deps, "unwaive");
}

// ─── join-status (`rt setup join-status`) ──────────────────────────────────

export interface JoinStatus {
  team: { slug: string; name: string };
  invitedBy: string | null;
  state: ApprovalState["kind"];
  since: string | null;
  uses: { repos: number; accounts: number; packs: number };
  pull: OrgPull;
}

export interface JoinStatusDeps {
  probes: Probes;
  json: (value: unknown) => void;
  exit: (code: number) => never;
  pull: typeof pullOrgClone;
  /** The joined team's shared settings; tests inject one so they never reach the real resolver. */
  teamSnapshot?: (p: Probes, slug: string) => TeamSnapshot;
}

export function realJoinStatusDeps(): JoinStatusDeps {
  return { probes: createRealProbes(), json: (v) => out.json(v), exit: process.exit, pull: pullOrgClone };
}

function joinStatusLine(slug: string, state: ApprovalState, pull: OrgPull): Block {
  const pullHint = pull.outcome === "failed" || pull.outcome === "held" ? pull.detail : undefined;
  switch (state.kind) {
    case "approved":
      return out.line("done", `You're in the ${slug} team`);
    case "waiting":
      return out.line("pending", APPROVAL_WAIT_DETAIL, pullHint);
    case "unreadable":
      return out.line("warn", `${state.path} ${state.reason}`, pullHint);
    case "not-joined":
      return out.line("skipped", `This Mac has no key the ${slug} team can approve yet`, pullHint);
  }
}

export async function setupJoinStatus(args: string[], _ctx: CommandContext = {}, deps: JoinStatusDeps = realJoinStatusDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const p = deps.probes;
  // A successful join deletes the invite, so one still on disk is a join the Join page has to run (again).
  if (readIntent(p)?.mode === "join") {
    return exitWithUserError(new UserActionableError("join-unredeemed", "This Mac has an invite it has not joined with yet"), json, sinkOf(deps), {
      next: out.cmd("rt setup apply --only team.join"),
    });
  }
  const slug = cloneSlugs(p).find((s) => readTeamLocal(p, s).joinedByRt);
  if (!slug) {
    return exitWithUserError(new UserActionableError("no-join", "This Mac has not joined a team"), json, sinkOf(deps), { next: out.cmd("rt team join") });
  }

  const pull = await deps.pull(p, slug);
  const state = approvalState(p, slug);
  const snapshot = deps.teamSnapshot ? deps.teamSnapshot(p, slug) : readTeamSnapshot(p, slug);
  const record = readTeamLocal(p, slug);
  const body: JoinStatus = {
    team: { slug, name: record.teamName ?? slug },
    invitedBy: record.invitedBy ?? null,
    state: state.kind,
    since: state.kind === "waiting" ? state.since : null,
    uses: {
      repos: snapshot.trackingIdentities.length,
      accounts: Object.keys(snapshot.integrations).filter((k) => k !== "forge").length,
      packs: snapshot.plugins.length,
    },
    pull,
  };
  if (json) {
    deps.json(envelope(body, p.now()));
    return;
  }
  out.print(joinStatusLine(slug, state, pull));
}

// ─── connect ────────────────────────────────────────────────────────────

async function ghAuthToken(p: Probes): Promise<string> {
  const res = await p.exec(["gh", "auth", "token", "--hostname", "github.com"]);
  if (res.code !== 0) throw new UserActionableError("gh-token-failed", "Could not read a token from gh. Run gh auth login first");
  return res.stdout.trim();
}

async function storeCredential(deps: ConnectDeps, domain: "rt" | "board", key: string, value: string): Promise<{ staged: boolean }> {
  if (await deps.writer.storeReady()) {
    await deps.writer.write(domain, key, value);
    return { staged: false };
  }
  stageSecret(deps.probes, domain, key, value);
  return { staged: true };
}

/** Only called once the caller already knows stdin isn't the source (TTY, or a non-null non-matching body) — never re-checks `isTTY()` itself, so a closed/empty non-interactive stdin still fails honestly instead of trying to prompt a terminal that isn't there. */
function extractFieldValue(field: ConnectField, input: unknown): string | null {
  if (typeof input === "string" && input.trim() !== "") return input.trim();
  if (isPlainObject(input)) {
    const v = input[field.name];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

async function connectCredential(id: Integration, args: string[], deps: ConnectDeps): Promise<void> {
  const def = integrationDef(id);
  const field = def.fields[0];

  // A team can declare a self-hosted forge, but that declaration is never
  // sent a credential on its own: the user confirms it once, here, by
  // passing --host, and ctxFor then only ever trusts the confirmed value.
  const hostFlag = id === "gitlab" ? flagValue(args, "--host")?.toLowerCase() : undefined;
  if (hostFlag !== undefined && !isValidHostname(hostFlag)) {
    throw new UserActionableError("bad-host", `--host takes a bare hostname such as gitlab.example.com, not ${hostFlag}`);
  }
  if (hostFlag === "github.com") {
    throw new UserActionableError("bad-host", "--host takes your GitLab server's hostname, and github.com is GitHub");
  }
  const overrides = overridesFor(deps);
  const confirmedOverrides: UserIntegrationOverrides = hostFlag === undefined ? overrides : { ...overrides, forgeHost: hostFlag };
  const ctx = ctxFor(id, snapshotFor(deps), confirmedOverrides);

  let value: string;
  let sourceDetail: string | null = null;

  if (id === "github" && args.includes("--use-gh")) {
    value = await ghAuthToken(deps.probes);
    sourceDetail = GH_SOURCE_DETAIL;
  } else if (deps.isTTY()) {
    // Checked BEFORE any stdin read: reading stdin first would block on EOF
    // at a real terminal instead of prompting.
    if (!field) throw new UserActionableError("bad-stdin", `${id} takes no typed credential. Pipe JSON on stdin`);
    value = (await deps.promptField(field)).trim();
  } else {
    const input = await deps.stdin();
    if (id === "github" && isPlainObject(input) && input.useGh === true) {
      value = await ghAuthToken(deps.probes);
      sourceDetail = GH_SOURCE_DETAIL;
    } else if (field) {
      const extracted = extractFieldValue(field, input);
      if (extracted === null) throw new UserActionableError("bad-stdin", `No ${field.label} on stdin`);
      value = extracted;
    } else {
      throw new UserActionableError("bad-stdin", "Stdin held no credential rt recognizes");
    }
  }

  const result = await def.validate(deps.probes, value, ctx);
  if (result.status === "invalid") {
    printIntegrationResult(deps, args.includes("--json"), { integration: id, status: "invalid", detail: result.detail, scopesSeen: result.scopesSeen });
    return;
  }
  if (result.status === "error") throw new UserActionableError("unreachable", result.detail);
  // A token the forge accepts can still lack what the owner's push or the members API needs later, so the shortfall is named here, at the paste, not at the clone.
  if (id === "github" || id === "gitlab") {
    const team = snapshotFor(deps);
    const orgRole = team.slug ? roleFor(deps.probes, team.slug).kind : null;
    const role = forgeRole({ intentMode: readIntent(deps.probes)?.mode ?? null, role: orgRole, hasTeam: team.slug !== "" });
    const missing = missingScopes(id, role, result.scopesSeen);
    if (missing.length > 0) {
      const how = sourceDetail === GH_SOURCE_DETAIL ? ` (run: gh auth refresh -s ${missing.join(",")})` : "";
      printIntegrationResult(deps, args.includes("--json"), { integration: id, status: "invalid", detail: `${scopeShortfallDetail(id, role, missing)}${how}`, scopesSeen: result.scopesSeen });
      return;
    }
  }

  // Only reached once the host just validated a real credential against a
  // real service — never persisted on the strength of the flag alone.
  if (hostFlag !== undefined) deps.writeSetting("rt.integrations", confirmedOverrides, "user");
  // A team that declares the provider's own public host needs no separate
  // confirmation: the credential was just validated against exactly that
  // host, which is the act --host stands for. A self-hosted declaration
  // still needs --host (ctxFor refused it above without one).
  else if (id === "github" || id === "gitlab") {
    const declared = snapshotFor(deps).integrations.forge;
    const publicHost = id === "github" ? "github.com" : "gitlab.com";
    if (declared?.provider === id && declared.host === publicHost && overrides.forgeHost === undefined) {
      deps.writeSetting("rt.integrations", { ...overrides, forgeHost: publicHost }, "user");
    }
  }

  let staged = false;
  if (def.secret) {
    staged = (await storeCredential(deps, def.secret.domain, def.secret.key, value)).staged;
  }

  let identityDetail: string | null = null;
  if (id === "github" || id === "gitlab") {
    const team = snapshotFor(deps);
    const slug = team.slug || cloneSlugs(deps.probes)[0] || "";
    const origin = slug ? cloneOrigin(deps.probes, slug) : null;
    const remote = team.remote ?? origin;
    const forge = team.integrations.forge ?? (slug ? legacyDeclaredForge(deps.probes, slug) : null) ?? (remote ? forgeFromRemote(remote) : null);
    const host = id === "github" ? "github.com" : (ctx.host ?? "gitlab.com");
    const explicitlyMatched = team.integrations.forge === undefined && id === "gitlab" && hostFlag !== undefined && origin !== null && hostFromRemote(origin) === host;
    if (slug && ((forge?.provider === id && forge.host === host) || explicitlyMatched)) {
      const identity = await recordForgeIdentity(deps.probes, slug, { provider: id, host }, value, deps.forgeLogin, { claim: origin !== null });
      if (origin === null && identity.username && readTeamLocal(deps.probes, slug).creatorPending !== undefined) {
        identityDetail = `You are ${identity.username}. Install finishes setting you up as admin`;
      } else if (identity.admin?.claimed && !identity.admin.published) {
        const pending = readTeamLocal(deps.probes, slug).creatorPending !== undefined;
        identityDetail = `You are ${identity.username} and this org's admin now, but rt could not ${pending ? "save" : "push"} that. ${pending ? "Run rt setup apply --only team.identity" : "Run rt team publish"}`;
      }
    }
  }

  const detail = identityDetail ?? (staged
    ? sourceDetail
      ? `${sourceDetail}. Saved for now; Install stores it once your key exists`
      : "Saved for now; Install stores it once your key exists"
    : `${sourceDetail ?? result.detail}${id === "github" ? recommendedScopeWarning("github", result.scopesSeen) : ""}`);

  printIntegrationResult(deps, args.includes("--json"), { integration: id, status: "ready", detail, scopesSeen: result.scopesSeen });
}

async function connectCliSession(id: "doppler" | "ldcli", args: string[], deps: ConnectDeps): Promise<void> {
  const json = args.includes("--json");
  const def = integrationDef(id);
  const ctx = ctxFor(id, snapshotFor(deps), overridesFor(deps));
  const validate = () => def.validate(deps.probes, "", ctx);
  const print = (status: IntegrationRowStatus, detail: string, scopesSeen: string[] = []) => printIntegrationResult(deps, json, { integration: id, status, detail, scopesSeen });

  if (deps.isTTY()) {
    await deps.probes.exec(id === "doppler" ? ["doppler", "login"] : ["ldcli", "login"], { inherit: true });
    const result = await validate();
    if (result.status === "error") throw new UserActionableError("unreachable", result.detail);
    return print(result.status, result.detail, result.scopesSeen);
  }

  // Validated before any spawn: a signed-in doppler login opens a menu with no URL or code to show.
  const first = await validate();
  if (first.status === "error") throw new UserActionableError("unreachable", first.detail);
  if (first.status === "ready") return print("ready", first.detail, first.scopesSeen);

  if ((await startLogin(deps.probes, id, { seams: deps.loginSeams })) === null) return print("invalid", first.detail, first.scopesSeen);

  const signedIn = await waitForSignIn(async () => {
    const result = await validate();
    return result.status === "ready" ? result : null;
  }, CONNECT_WAIT_MS, deps.sleep);
  if (signedIn !== null) {
    endLogin(deps.probes, id, deps.loginSeams);
    return print("ready", signedIn.detail, signedIn.scopesSeen);
  }
  const code = readLogin(deps.probes, id, deps.loginSeams)?.code;
  print("needs-you", code ? `Your code is ${code}. Confirm it in your browser` : FINISH_IN_BROWSER);
}

const SLACK_WAIT_CODE: Record<SlackSecretWait["kind"], string> = {
  "awaiting-acceptance": "slack-awaiting-owner",
  "not-shared": "slack-secret-not-shared",
  unreadable: "slack-secret-unreadable",
};

async function connectSlack(args: string[], deps: ConnectDeps): Promise<void> {
  const json = args.includes("--json");
  const snapshot = snapshotFor(deps);
  const clientId = snapshot.integrations.slack?.clientId;
  if (!clientId) throw new UserActionableError("slack-app-missing", "Your team has no Slack app yet. Its owner needs to create one first");
  const wait = slackSecretWait(deps.probes, snapshot.slug);
  if (wait) throw new UserActionableError(SLACK_WAIT_CODE[wait.kind], slackWaitCliMessage(wait, snapshot.slug));

  const callbackPort = snapshot.integrations.slack?.callbackPort ?? DEFAULT_CALLBACK_PORT;
  const redirectUri = slackRedirectUri(callbackPort);
  const appId = snapshot.integrations.slack?.appId;
  const redirectFix = slackRedirectFix(callbackPort, appId);
  const state = deps.randomState();
  const supportChat = args.includes("--support-chat");
  const requestedScopes = supportChat ? [...DEFAULT_SCOPE_NEEDS.user, ...SLACK_SUPPORT_SCOPES] : DEFAULT_SCOPE_NEEDS.user;
  const authUrl = `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(clientId)}&user_scope=${encodeURIComponent(requestedScopes.join(","))}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;

  await deps.probes.exec(["open", authUrl]);

  // Slack's docs don't settle whether a scope the app lacks is a short grant or a
  // refusal, and leaving the browser fails the same way, so this can't say which.
  const supportRefusal = `If Slack refused the request, ${slackUserScopeFix(appId, SLACK_SUPPORT_SCOPES)}, then connect again. If you left the browser, connect again`;
  let code: string;
  try {
    code = await deps.listen(callbackPort, state);
  } catch (err) {
    if (err instanceof SlackCallbackTimeoutError) {
      const scopeAdvice = supportChat ? supportRefusal : `If Slack said invalid permissions requested, ${slackUserScopeFix(appId, requestedScopes)}, then connect again`;
      throw new UserActionableError("slack-oauth-failed", `${err.message}. If Slack said redirect_uri did not match, ${redirectFix}, then connect again. ${scopeAdvice}`);
    }
    if (err instanceof SlackCallbackError && supportChat) throw new UserActionableError("slack-oauth-failed", `${err.message}. ${supportRefusal}`);
    throw new UserActionableError("slack-oauth-failed", err instanceof Error ? err.message : String(err));
  }

  const clientSecret = await deps.teamSecrets.read(snapshot.slug, "board", "slackClientSecret");
  // A missing value means "not readable on THIS machine": a joiner's age key
  // decrypts team secrets only after the owner's members sync lands, and the
  // app itself exists (clientId is set), so advising a re-create would spawn a
  // duplicate Slack app.
  if (!clientSecret) {
    throw new UserActionableError(
      "slack-app-missing",
      `The Slack client secret for team ${snapshot.slug} cannot be read on this Mac yet. The team owner must run rt team members sync first; try again once your team clone has pulled`,
    );
  }

  const tokenRes = await deps.probes.fetch("https://slack.com/api/oauth.v2.access", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }).toString(),
  });
  if (tokenRes.status === 0) throw new UserActionableError("unreachable", "Could not reach slack.com. Check your network or proxy");

  let data: { ok?: boolean; error?: string; authed_user?: { access_token?: string; scope?: string } };
  try {
    data = JSON.parse(tokenRes.body);
  } catch {
    throw new UserActionableError("unreachable", "Slack's answer could not be read");
  }
  const accessToken = data.ok ? data.authed_user?.access_token : undefined;
  if (!accessToken) {
    printIntegrationResult(deps, json, {
      integration: "slack",
      status: "invalid",
      detail:
        data.error === "bad_redirect_uri"
          ? `Slack returned an error: bad_redirect_uri. To fix it, ${redirectFix}, then connect again`
          : data.error
            ? `Slack returned an error: ${data.error}`
            : "Slack returned no user token",
      scopesSeen: [],
    });
    return;
  }

  const granted = (data.authed_user?.scope ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const grantedSet = new Set(granted);
  const missing = granted.length ? (supportChat ? requestedScopes.filter((s) => !grantedSet.has(s)) : missingSlackUserScopes(granted)) : [];
  if (missing.length) {
    const wanted = supportChat ? "the board and the support chat need" : "the board needs";
    if (supportChat) updateSetupState(deps.probes, (s) => ({ ...s, slackSupportShort: missing }));
    printIntegrationResult(deps, json, {
      integration: "slack",
      status: "invalid",
      detail: `Slack granted fewer permissions than ${wanted}, because the team's Slack app does not list them. To fix it, ${slackUserScopeFix(appId, missing)}, then connect again`,
      scopesSeen: granted,
    });
    return;
  }

  const { staged } = await storeCredential(deps, "board", "slackToken", accessToken);
  if (supportChat) {
    updateSetupState(deps.probes, (s) => {
      const { slackSupportShort: _cleared, ...rest } = s;
      return rest;
    });
  }
  printIntegrationResult(deps, json, {
    integration: "slack",
    status: "ready",
    detail: staged ? "Saved for now; Install stores it once your key exists" : "Slack connected",
    scopesSeen: granted,
  });
}

export async function integrationConnect(id: Integration, args: string[], deps: ConnectDeps): Promise<void> {
  const json = args.includes("--json");
  try {
    if (id === "slack") return await connectSlack(args, deps);
    if (id === "doppler" || id === "ldcli") return await connectCliSession(id, args, deps);
    return await connectCredential(id, args, deps);
  } catch (err) {
    if (err instanceof UserActionableError) return exitWithUserError(err, json, sinkOf(deps));
    throw err;
  }
}

export const setupGithubStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("github", a, d);
export const setupGithubConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("github", a, d);
export const setupGitlabStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("gitlab", a, d);
export const setupGitlabConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("gitlab", a, d);
export const setupLinearStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("linear", a, d);
export const setupLinearConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("linear", a, d);
export const setupSlackStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("slack", a, d);
export const setupSlackConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("slack", a, d);
export const setupSdmStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("sdm", a, d);
export const setupSdmConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("sdm", a, d);
export const setupDopplerStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("doppler", a, d);
export const setupDopplerConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("doppler", a, d);
export const setupLdcliStatus = (a: string[], _c?: CommandContext, d: SetupDeps = realConnectDeps()) => integrationStatus("ldcli", a, d);
export const setupLdcliConnect = (a: string[], _c?: CommandContext, d: ConnectDeps = realConnectDeps()) => integrationConnect("ldcli", a, d);

// ─── slack create-app ───────────────────────────────────────────────────

interface SlackManifestResponse {
  ok?: boolean;
  error?: string;
  app_id?: string;
  credentials?: { client_id: string; client_secret: string; signing_secret: string };
}

function parseManifestResponse(body: string, status: number): SlackManifestResponse {
  try {
    return JSON.parse(body);
  } catch {
    return { ok: false, error: `slack apps.manifest.create returned unparsable JSON (status ${status})` };
  }
}

const CONFIG_TOKEN_FIELD: ConnectField = { name: "configToken", label: "App configuration token", secret: true };

async function readConfigToken(deps: ConnectDeps): Promise<string> {
  if (deps.isTTY()) return (await deps.promptField(CONFIG_TOKEN_FIELD)).trim();
  const input = await deps.stdin();
  const extracted = extractFieldValue(CONFIG_TOKEN_FIELD, input);
  if (extracted === null) throw new UserActionableError("bad-stdin", "No Slack app configuration token on stdin");
  return extracted;
}

export async function setupSlackCreateApp(args: string[], _ctx: CommandContext = {}, deps: ConnectDeps = realConnectDeps()): Promise<void> {
  const json = args.includes("--json");
  try {
    const configToken = await readConfigToken(deps);
    const snapshot = snapshotFor(deps);
    if (!snapshot.slug) throw new UserActionableError("unknown-team", "No team to create a Slack app for. Set up your team first");

    const callbackPort = snapshot.integrations.slack?.callbackPort ?? DEFAULT_CALLBACK_PORT;
    const manifest = buildSlackManifest({ name: slackAppName(brand.displayName, snapshot.slug), callbackPort, scopes: DEFAULT_SCOPE_NEEDS });

    const res = await deps.probes.fetch("https://slack.com/api/apps.manifest.create", {
      method: "POST",
      headers: { Authorization: `Bearer ${configToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ manifest }),
    });
    if (res.status === 0) throw new UserActionableError("unreachable", "Could not reach slack.com. Check your network or proxy");

    const data = parseManifestResponse(res.body, res.status);
    if (!data.ok || !data.credentials || !data.app_id) {
      throw new UserActionableError("slack-manifest-failed", data.error ?? `Slack refused the app manifest (HTTP ${res.status})`);
    }

    // Secrets land BEFORE the settings write: a settings write recording appId/clientId with no
    // client secret behind it is the exact state that later makes `connect` misdiagnose a missing app.
    // `deps.teamSecrets.write` stages (never throws) on both NoAgeKeyError and NoTeamRecipientsError —
    // by the time this call runs, the Slack app already exists remotely, so a throw here would exit-2
    // an app whose secret is then unrecoverable. `reason` picks the right explanation for the user.
    let staged: boolean;
    let stagedReason: "no-age-key" | "no-recipients" | undefined;
    try {
      const client = await deps.teamSecrets.write(snapshot.slug, "board", "slackClientSecret", data.credentials.client_secret);
      const signing = await deps.teamSecrets.write(snapshot.slug, "board", "slackSigningSecret", data.credentials.signing_secret);
      staged = client.staged || signing.staged;
      stagedReason = client.reason ?? signing.reason;
    } catch (err) {
      throw new UserActionableError("team-secret-write-failed", err instanceof Error ? err.message : String(err));
    }

    // Deep-merge by hand: setSetting REPLACES the key's whole value, it does not merge (the registry's
    // `merge: "deep"` is a read-side overlay across scopes, not a write-side behavior), so writing `{slack:{...}}`
    // bare would drop the org's forge/linear config. The base is the org store's own value, never the
    // merged snapshot, which would copy the active team's overrides into the org layer.
    const orgIntegrations = (deps.readOrgSetting ?? getOrgSetting)<TeamIntegrations>("mattstack.integrations") ?? {};
    deps.writeSetting(
      "mattstack.integrations",
      { ...orgIntegrations, slack: { ...orgIntegrations.slack, appId: data.app_id, clientId: data.credentials.client_id, callbackPort } },
      "org",
    );

    printIntegrationResult(deps, json, {
      integration: "slack",
      status: "ready",
      detail: staged
        ? stagedReason === "no-recipients"
          ? "Slack app created. Its team secrets are saved for now, until the team has members to encrypt for"
          : "Slack app created. Its team secrets are saved for now, until your age key exists"
        : "Slack app created",
      scopesSeen: [],
    });
  } catch (err) {
    if (err instanceof UserActionableError) return exitWithUserError(err, json, sinkOf(deps));
    throw err;
  }
}
