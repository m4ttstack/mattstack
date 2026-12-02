/**
 * Snapshot daemon engine, driven by a `SnapshotSpec`: watches a repo for
 * changes, auto-commits everything NOT inside a claimed zone, and
 * janitor-commits a claimed zone left dirty past its threshold (or, for a
 * zone the spec marks save-only, saves it to a local ref). The home repo
 * (~/.mattstack/user) is one instance of it (`homeSnapshotSpec`), and
 * `startHomeSnapshot` is the wrapper that starts it. Zones stay owner-authored:
 * `runNow` never stages a claimed zone except through the janitor path, and
 * never on reason "watch" (only "janitor"/"manual" — see planSnapshot's
 * caller below).
 *
 * All git calls go through the injected `exec` (real default: runCapture,
 * the async non-blocking wrapper — never execSync on the daemon thread).
 * `watch`/`setTimeout`/`clearTimeout`/`now` are also injected so the test
 * suite can drive the debounce/push-delay/janitor timers and the fs watcher
 * without touching a real filesystem or clock.
 *
 * A `runNow()` call that lands while another is already in flight (e.g. `rt
 * home snapshot` fired during an in-flight watch-triggered run) does NOT
 * queue a follow-up run of its own — it reuses the in-flight run's promise
 * and returns THAT run's result. A manual invocation timed that way can
 * therefore report a result whose `reason` is "watch", with janitor zones
 * (gated to "janitor"/"manual" reasons) left unprocessed even though the
 * caller asked for "manual". Running it again gets a fresh manual cycle.
 */

import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, watch as fsWatch } from "fs";
import { tmpdir } from "os";
import { isAbsolute, join } from "path";
import type { Database } from "bun:sqlite";
import type { Logger } from "pino";

import { mattstackHome, rtDir } from "../rt-paths.ts";
import { childEnv, runCapture, type RunResult } from "../subprocess.ts";
import { getSetting } from "../settings/resolve.ts";
import type { Value } from "../settings/registry-schemas.ts";
import {
  deleteKvValue,
  getKvValue,
  getStateDb,
  hasKvValue,
  importLegacyJsonFile,
  renameLegacyOutOfTheWay,
  setKvValue,
} from "../state/index.ts";
import { gitWithRtCredential } from "../team/git-credential.ts";
import { unpublishedPaths } from "../team/publish-history.ts";
import { isOrgAdmin, ownedRoots } from "../../packages/rt-client/src/settings/org-roles.ts";
import { ORG_STORE_REL, orgStoreInScope, roleFromBase, storeReader } from "../team/org-store-scope.ts";
import { TEAM_NAME_RE } from "../../packages/rt-client/src/settings/stores.ts";
import { roleFor } from "../team/roles.ts";
import { storedForgeToken } from "../team/stored-forge-token.ts";
import { readTeamLocal, type PendingPackShare } from "../team/team-local.ts";
import { approvedBranches, currentBranchSync } from "../team/approved-branch.ts";
import { gateVerdict, headHoldsOrgStore, holdSentence, showMarkerAt, shownDataBranch, type GateVerdict, type PullHold } from "../team/org-layout.ts";
import { ORG_LAYOUT } from "../team/org-marker.ts";
import type { Probes } from "../setup/probes.ts";
import { readOwners as readOwnersReal, type Owners } from "../home/snapshot-owners.ts";
import { HOME_SNAPSHOT_NS, readHomePushRecord, recordHomePush, type HomePushRecord } from "../home/push-record.ts";
import { readPending, type PendingEntry, type PendingExec } from "./team-pending.ts";
import { isUnderZone, parsePorcelainZ, planSnapshot, scopeEntries, type JanitorZone, type StatusEntry } from "./home-snapshot-plan.ts";
import { JANITOR_REF_PREFIX, janitorRefFor, packsInZone, pullBlockedSentence, uniquePacks, zoneOfJanitorRef } from "../team/unpublished-packs.ts";
import { teamPackRel } from "../team/team-pack-path.ts";
import type { CheckedPull } from "../team/signing/checked-pull.ts";
import type { CommitSignedResult } from "../team/signing/commit-signed.ts";
import { heldSentence, type OrgSigning } from "../team/signing/org-writes.ts";
import type { Outcome, ScopeId } from "../team/signing/types.ts";
import { teamSpecSigning, type NoticeDeps } from "./team-signing.ts";

export type SnapshotReason = "manual" | "watch" | "janitor";

export type SkipReason =
  | "disabled"
  | "not-a-repo"
  | "not-provisioned"
  | "no-git-identity"
  | "git-unavailable"
  | "init-failed"
  | "detached"
  | "merge-in-progress"
  | "owners-read-error"
  | "index-locked"
  | "add-failed"
  | "no-changes"
  | "conflict"
  | "pull-only";

export interface SnapshotResult {
  committed: boolean;
  sha: string | null;
  paths: string[];
  reason: SnapshotReason;
  skipped?: SkipReason;
}

/** A pull that moved HEAD. */
export type MovedOutcome = "fast-forwarded" | "rebased" | "reset";

export interface PullResult {
  outcome: "up-to-date" | "fast-forwarded" | "rebased" | "reset" | "conflict" | "skipped" | "moved";
  detail: string | null;
  /** Set only on a pull the layout gate held; a caller tells a hold from any other skip by this, never by the sentence. */
  hold?: PullHold;
  /** Set by the `team:pull` handler on a held move only the person can clear (unsaved changes, commits rt cannot carry); the engine never sets it. */
  needsYou?: true;
  /** Set when git did not say whether a remote is set: a push behind this pull waits for the next cycle instead of running. */
  gitUnanswered?: true;
  /** A signed org's check held the whole pull (it threw, this Mac is not anchored, or the history was rewound); `detail` says why. */
  signingHeld?: true;
  /** Scopes of a signed org the pull moved past without taking their change; each serves its last accepted copy. */
  scopesHeld?: { scope: ScopeId; kind: Outcome["kind"] }[];
  /** A re-sign after the rebase held a scope's content back, so the push waits for a revert or review. */
  pushWaits?: true;
}

/** A signed org's way through the choke points; the engine keeps its own git for an unsigned one. */
export interface SpecSigning {
  /** Whether this round goes through `commitSigned` and `checkedPull`. */
  active(): Promise<boolean>;
  commit(message: string, pathspec: string[]): Promise<CommitSignedResult>;
  /** Integrates the already fetched `refs/remotes/origin/<branch>`. */
  pull(branch: string): Promise<CheckedPull>;
  /** After a checked pull: reverts tampered scopes and restores rewound ones where this Mac holds the role. `pushCommit` pushes a commit that is not HEAD. */
  settle(pull: CheckedPull, branch: string, pushCommit: (sha: string) => Promise<boolean>): Promise<{ committed: boolean; notes: string[]; restoreStopped?: ScopeId[] }>;
}

export interface SnapshotStatus {
  /** The spec this instance was started from ("home" for the home repo). */
  id: string;
  enabled: boolean;
  /** True once the fs watcher is actually armed — false for a daemon that started with enabled:false and hasn't yet taken a manual run to lazily arm it (see doRun's `!watcher` check). */
  watching: boolean;
  repoDir: string;
  lastRunAt: number;
  lastCommit: { sha: string; message: string; at: number } | null;
  /** The stderr of the most recent FAILED commit attempt (auto or janitor); null once a later commit succeeds. A persistent failure here is otherwise invisible — nothing else in status() distinguishes "nothing to commit" from "tried and failed every cycle". */
  lastCommitError: string | null;
  pushPending: boolean;
  lastPushAt: number;
  lastPushError: string | null;
  /** Stamped only by a fetch that actually reached the remote, so a clone whose token stopped working reads as stale rather than in sync. */
  lastPullAt: number;
  lastPullError: string | null;
  /** The most recent pull's skip reason (e.g. a rebase refused for a dirty `src/`); null after any non-skipped pull. */
  lastPullSkipped: string | null;
  /** A fetched tip on a layout above what this rt reads (the pull stays at the last commit it can read until the app updates), or a `main` whose marker names the data branch this clone has not moved to. Absent from a daemon that predates it. */
  layoutHold?: PullHold | null;
  /** A rebase that stopped mid-way. Cleared once the clone is no longer ahead of origin (a hand rebase then `rt team publish`, or a reset to origin); pushes and the applying of pulls stay suspended until then, while the fetch itself keeps running, since that is what observes the clearing condition. */
  conflicted: { at: number; detail: string } | null;
  /** True when this clone only fetches and fast-forwards. */
  pullOnly: boolean;
  /** Dirty managed paths this Mac may not push, as of the last pull cycle. */
  unownedDirty: string[];
  /** Paths the last round left out on purpose (a marketplace waiting for its pack's share). Absent from a daemon that predates it. */
  heldBack?: string[];
  /** Packs whose unpublished changes stopped the last fast-forward or rebase. Absent from a daemon that predates it. */
  pullBlockedBy?: string[];
  claimedZones: string[];
  firstSeenDirty: Record<string, number>;
  /** Store keys and other managed paths this Mac holds that origin does not, as of the last round or push. Absent for a spec without `pendingOf`, before the first read, and from a daemon that predates it. */
  pending?: PendingEntry[];
  /** Set (and cleared) each time status() re-reads the owners file — surfaces a fail-closed readOwners throw without hiding it behind a stale cache. */
  ownersError: string | null;
  /** An org clone's scopes whose saved changes wait because the signing step held them; empty for an unsigned org. Absent for the home repo and from a daemon that predates it. */
  pushWaitsOn?: ScopeId[];
  /** An org clone's scopes whose restore stopped at the last pull. Absent for the home repo and from a daemon that predates it. */
  restoreStopped?: ScopeId[];
}

export interface PushNowResult {
  committed: boolean;
  pushed: boolean;
  error: string | null;
  /** Why no push ran: the commit cycle's skip reason, "conflict", "layout-hold", or "deferred" when git did not answer. */
  skipped: string | null;
}

export interface HomeSnapshotHandle {
  stop(): void;
  runNow(reason: SnapshotReason): Promise<SnapshotResult>;
  /** Commits, then pushes at once instead of after pushDelaySec, through the same guards as a timed push. Concurrent calls share one round. */
  pushNow(): Promise<PushNowResult>;
  /** Fetch, then fast-forward or rebase. A spec without a `pull` policy always skips. `converge:false` keeps the post-pull hook out of the caller's own path; a pull that moved HEAD still converges, once the push settles. */
  pullNow(opts?: { converge?: boolean }): Promise<PullResult>;
  status(): SnapshotStatus;
  /** Runs `fn` under the git lock the commit cycle, pull and push share, so work that checks out another branch never lands mid-commit. */
  locked<T>(fn: () => Promise<T>): Promise<T>;
  /** Resolves once no commit cycle, pull, push or post-pull hook (and the git children they started) is in flight; at once when idle. The up-to-date hook is not waited for: it only reads the clone. `stop` keeps new timer-driven work from starting, not work already running. */
  settled(): Promise<void>;
  /** Resolves once startup arming (the enabled + is-a-repo checks) has settled. Not needed by the daemon (which just fires and forgets); tests await it so assertions don't race the async repo check. */
  ready: Promise<void>;
}

export type HomeSnapshotSettings = Value<"rt.homeSnapshot">;

type ExecFn = (argv: [string, ...string[]], opts?: { cwd?: string; timeoutMs?: number; stderr?: "ignore" | "pipe"; env?: Record<string, string> }) => Promise<RunResult>;
type WatchFn = (path: string, options: { recursive: boolean }, listener: (eventType: string, filename: string | null) => void) => { close(): void };
type TimeoutFn = (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
type ClearTimeoutFn = (handle: ReturnType<typeof setTimeout>) => void;

export interface HomeSnapshotDeps {
  log: Logger;
  broadcast: (type: string, data: unknown) => void;
  repoDir?: string;
  exec?: ExecFn;
  watch?: WatchFn;
  setTimeout?: TimeoutFn;
  clearTimeout?: ClearTimeoutFn;
  now?: () => number;
  readSettings?: () => HomeSnapshotSettings;
  readOwners?: (path: string) => Owners;
  db?: Database;
  /** Called when what a person would read from status() changed: a commit, a push outcome, a conflict, a layout hold, a pull error or the waiting list. */
  onUpdated?: () => void;
}

function pushRefusalSentence(refusal: Authorization["refusal"]): string {
  if (refusal?.kind === "unreadable") return "rt could not read the org's shared settings this round, so it held your pending changes. It tries again at the next push.";
  if (refusal?.kind === "paused") return `Auto-commit is paused: your copy of the org ${refusal.branch === null ? "has no branch checked out" : `is on ${refusal.branch}`}, so rt is holding these changes.`;
  return "Your role no longer owns these pending changes. Ask an org admin before publishing them";
}

export interface Authorization {
  scope: (relPath: string) => boolean;
  pullOnly: boolean;
  held?: (relPath: string, dirty: readonly string[]) => boolean;
  /** Why the gate refused without judging the role: the push error names this instead of a lost role. */
  refusal?: { kind: "unreadable" } | { kind: "paused"; branch: string | null };
}

/** What distinguishes one snapshot instance from another. Everything else about a run is identical across instances. */
export interface SnapshotSpec {
  id: string;
  repoDir: string;
  kvNamespace: string;
  eventPrefix: "home" | "team";
  /** Paths (relative to repoDir) the engine may stage; undefined = everything outside claimed zones. */
  scope?: (relPath: string) => boolean;
  /** Zones claimed for as long as the spec runs, as if written to the owners file; a claim in the file wins over one here. */
  standingZones?: (repoDir: string, log: Logger) => Owners["zones"];
  /**
   * True for a zone whose push would publish it to other people. The janitor
   * then never commits it on the branch: it saves the zone's dirty content to
   * a local ref (`janitorRefFor`) instead, and drops that ref once the zone is
   * clean. A pull such a zone stops names it.
   */
  janitorSavesOnly?: (zone: string, owner: string) => boolean;
  /** `held` paths are in scope but not staged this round, given the round's dirty paths; they are not reported as unowned. */
  readAuthorization?: (base?: { ref: string }) => Authorization | Promise<Authorization>;
  /** Every managed path, including paths this Mac may not push. */
  watch?: (relPath: string) => boolean;
  /** Fetch + rebase policy; absent = never pull (the home repo is single-writer). */
  pull?: {
    intervalSec: number;
    /** Fired after a pull that moved HEAD, outside the git lock. */
    onPulled?: (outcome: MovedOutcome) => Promise<void>;
    /** Fired after a pull that found nothing new, outside the git lock, except a push's own pull (`converge:false`). */
    onUpToDate?: () => Promise<void>;
    /** Runs after the fetch with the remote-tracking ref and the checked-out branch; a non-null answer holds the pull at the current commit. */
    gate?: (ref: string, branch: string) => Promise<GateVerdict | null>;
    /** Fired under the git lock after every pull the gate held with a moved verdict, except a push's own pull (`converge:false`). */
    onMoved?: (dataBranch: string) => Promise<void>;
  };
  /** This Mac's role owns nothing in the clone, so the engine only fetches and fast-forwards. */
  pullOnly?: boolean;
  /** The forge token rt holds for origin; absent = git's own credentials. */
  tokenFor?: () => Promise<string | null>;
  /** The remote `tokenFor` reads for; the token is offered to its https host only. */
  originUrl?: string;
  /** Lists what is waiting to reach origin; `unowned` and `heldBack` are the engine's own lists from the latest round. */
  pendingOf?: (exec: PendingExec, opts: { unowned: string[]; heldBack: string[]; packZones: string[] }) => Promise<PendingEntry[]>;
  /** The retired pre-kv state file to import once; home only. */
  legacyStatePath?: string;
  /** An org clone's choke points; absent for the home repo. */
  signing?: SpecSigning;
}

/** The spec carries repoDir, so an instance's deps never do. */
export type SnapshotDeps = Omit<HomeSnapshotDeps, "repoDir">;
export type SnapshotHandle = HomeSnapshotHandle;

const GIT_TIMEOUT_MS = 15_000;
/** Built per call so PATH is read after path resolution. A status that refreshes the index holds index.lock and fails a git command another process starts meanwhile. */
const statusEnv = (): Record<string, string> => ({ ...childEnv(), GIT_OPTIONAL_LOCKS: "0" }) as Record<string, string>;
/** Commit-cycle skips that also rule out a push; any other skip (nothing new, a locked index) still leaves earlier commits to push. */
const PUSH_BARRING_SKIPS: ReadonlySet<SkipReason> = new Set(["disabled", "not-a-repo", "not-provisioned", "init-failed", "git-unavailable", "detached", "merge-in-progress", "conflict", "pull-only"]);
const GIT_PROBE_RETRY_BASE_MS = 30_000;
const GIT_PROBE_RETRY_MAX_MS = 600_000;
const PUSH_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 30_000;
/** Cap for schedulePushRetry's geometric backoff (R042): an unreachable
 *  remote must not keep spawning git and re-warning every base retry
 *  window forever. */
const PUSH_RETRY_BACKOFF_CAP_MS = 60 * 60 * 1000;

/** attempt 0 -> baseMs (the existing flat pushDelaySec*5 window), doubling per consecutive failure, capped. */
function nextPushRetryDelayMs(baseMs: number, attempt: number): number {
  return Math.min(baseMs * 2 ** attempt, PUSH_RETRY_BACKOFF_CAP_MS);
}

// Registry defaults (packages/rt-client/src/settings/registry-defs.ts's
// rt.homeSnapshot row) — also the NaN/non-finite fallback for clampSettings,
// so a corrupt or missing setting degrades to the same values a fresh
// machine starts with, not to some other arbitrary number.
const SETTINGS_FALLBACK = {
  debounceSec: 20,
  pushDelaySec: 60,
  janitorThresholdHours: 6,
  janitorIntervalMin: 30,
} as const;

/**
 * Every interval setting is user-editable jsonc — 0, a negative number, or
 * NaN (a typo, a bad merge) must not reach a `setTimeout` call or a
 * threshold comparison. Clamped once here, centrally, rather than at each
 * of the several call sites that read `deps.readSettings()`.
 */
function clampSettings(raw: HomeSnapshotSettings): HomeSnapshotSettings {
  const clamp = (value: number, min: number, fallback: number): number =>
    Number.isFinite(value) ? Math.max(value, min) : fallback;
  return {
    enabled: raw.enabled,
    debounceSec: clamp(raw.debounceSec, 1, SETTINGS_FALLBACK.debounceSec),
    pushDelaySec: clamp(raw.pushDelaySec, 1, SETTINGS_FALLBACK.pushDelaySec),
    janitorThresholdHours: clamp(raw.janitorThresholdHours, 0.1, SETTINGS_FALLBACK.janitorThresholdHours),
    janitorIntervalMin: clamp(raw.janitorIntervalMin, 1, SETTINGS_FALLBACK.janitorIntervalMin),
  };
}

function ownersPathFor(repoDir: string): string {
  return join(repoDir, "snapshot-owners.jsonc");
}

/**
 * Everything in a log line that is true of one spec and false of the other:
 * one engine serves both, and an operator reading a team clone's log must not
 * be told to check the home repo's setting or run the home repo's remedy.
 * Keyed by `eventPrefix` so no spec carries prose of its own.
 */
const SPEC_VOCAB = {
  home: {
    label: "home-snapshot",
    settingsKey: "rt.homeSnapshot",
    missingRepo: "home repo not provisioned; run `rt home init`",
  },
  team: {
    label: "team-snapshot",
    settingsKey: "rt.teamSnapshot",
    missingRepo: "team clone directory is missing; the supervisor drops it on the next rescan",
  },
} as const;

function vocabOf(spec: SnapshotSpec): (typeof SPEC_VOCAB)[SnapshotSpec["eventPrefix"]] {
  return SPEC_VOCAB[spec.eventPrefix];
}

/** A push failure's stderr can quote the remote URL verbatim (`https://user:token@host/...`) — this must never reach status() or a log line unredacted. */
function redactCredentials(text: string): string {
  return text.replace(/:\/\/[^/@\s]+@/g, "://<redacted>@");
}

/**
 * `origin` specifically, not any remote: the push below is `origin`-only, so
 * an `upstream`-only repo would push to a remote that does not exist. A git
 * that fails or times out (a spawn error, a `GIT_TIMEOUT_MS` kill) is
 * `unknown`, never `none`: reading it as no remote would drop a pending push.
 */
async function originRemote(exec: ExecFn, cwd: string): Promise<"origin" | "none" | "unknown"> {
  const result = await exec(["git", "remote"], { cwd, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
  if (result.exitCode !== 0) return "unknown";
  return result.stdout.split("\n").some((name) => name.trim() === "origin") ? "origin" : "none";
}

/**
 * Compares against `refs/remotes/origin/<branch>` directly — never `@{u}`.
 * A repo `git init`-ed locally and given a remote later has no
 * `branch.<name>.remote` configured, so `@{u}` exits 128 even though the
 * remote-tracking ref itself exists. A missing ref means everything is
 * unpushed (an absent ref is FATAL to `rev-list`, not empty), so its
 * absence is checked explicitly before ever calling `rev-list` against it.
 *
 * An unborn branch (a remote attached before the first commit ever landed
 * (e.g. `git commit` failing outright because git could resolve no
 * committer identity) prints its branch name via `symbolic-ref` just fine, exit 0,
 * same as a normal branch — HEAD itself must be verified separately, or
 * this arms a `git push` with nothing to push ("src refspec HEAD does not
 * match any"), which fails every time and drives a retry storm.
 */
async function unpushedAgainstOrigin(exec: ExecFn, cwd: string): Promise<boolean> {
  const branchResult = await exec(["git", "symbolic-ref", "--short", "HEAD"], { cwd, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
  if (branchResult.exitCode !== 0) return false; // detached HEAD: never green, never arm
  const headResult = await exec(["git", "rev-parse", "--verify", "-q", "HEAD"], { cwd, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
  if (headResult.exitCode !== 0) return false; // unborn branch: no commits yet, nothing to push
  const branch = branchResult.stdout.trim();
  const ref = `refs/remotes/origin/${branch}`;
  const hasRef = await exec(["git", "rev-parse", "--verify", "-q", ref], { cwd, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
  if (hasRef.exitCode !== 0) return true; // no remote-tracking ref yet: everything is unpushed
  const ahead = await exec(["git", "rev-list", "--count", `${ref}..HEAD`], { cwd, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
  return ahead.exitCode === 0 && Number(ahead.stdout.trim()) > 0;
}

const HOME_SNAPSHOT_KEY = "state";
const CONFLICT_KEY = "conflict";

interface PersistedHomeSnapshotState {
  firstSeenDirty?: Record<string, number>;
}

function firstSeenDirtyOf(raw: PersistedHomeSnapshotState | null | undefined): Record<string, number> {
  return raw && typeof raw.firstSeenDirty === "object" && raw.firstSeenDirty !== null ? raw.firstSeenDirty : {};
}

/** A missing row is the normal first-run case (silent); a present-but-unparseable row is a real loss of the janitor-threshold clock and must be loud, per the catch policy. */
function loadState(spec: SnapshotSpec, db: Database, log: Logger): Record<string, number> {
  if (hasKvValue(spec.kvNamespace, HOME_SNAPSHOT_KEY, db)) {
    return firstSeenDirtyOf(getKvValue<PersistedHomeSnapshotState>(
      spec.kvNamespace,
      HOME_SNAPSHOT_KEY,
      {},
      db,
      (err) => log.warn({ err }, `${vocabOf(spec).label}: state row corrupt; starting from empty first-seen-dirty state`),
    ));
  }

  if (spec.legacyStatePath === undefined) return {};
  const result = importLegacyJsonFile<Record<string, number>>(
    spec.legacyStatePath,
    (json) => {
      const firstSeenDirty = firstSeenDirtyOf(json as PersistedHomeSnapshotState | null);
      setKvValue(spec.kvNamespace, HOME_SNAPSHOT_KEY, { firstSeenDirty }, db);
      return firstSeenDirty;
    },
    {
      onCorrupt: (err) => log.warn({ err }, `${vocabOf(spec).label}: legacy state file corrupt; starting from empty first-seen-dirty state`),
      verifyPersisted: () => hasKvValue(spec.kvNamespace, HOME_SNAPSHOT_KEY, db),
    },
  );
  return result.imported ? result.value! : {};
}

function persistState(spec: SnapshotSpec, db: Database, firstSeenDirty: Record<string, number>, log: Logger): void {
  try {
    setKvValue(spec.kvNamespace, HOME_SNAPSHOT_KEY, { firstSeenDirty }, db);
    if (spec.legacyStatePath !== undefined) renameLegacyOutOfTheWay(spec.legacyStatePath);
  } catch (err) {
    log.warn({ err }, `${vocabOf(spec).label}: failed to persist state`);
  }
}

/** The `home.backup` row's only source for WHY a push is failing — the one thing about a broken backup that git's own refs cannot show. Its own kv key, never HOME_SNAPSHOT_KEY, which persistState overwrites wholesale every cycle. */
function persistPushRecord(spec: SnapshotSpec, db: Database, record: HomePushRecord, log: Logger): void {
  try {
    recordHomePush(db, record, spec.kvNamespace);
  } catch (err) {
    log.warn({ err }, `${vocabOf(spec).label}: failed to persist the last-push record`);
  }
}

const TEAM_SCOPE_ROOTS = ["mattstack", ".sops.yaml", ".claude-plugin"] as const;

/** A team clone can also be a working repo (a team's tools repo can carry src/ and docs/); only the store, the recipients file and the marketplace are the daemon's to commit. */
export function teamScope(relPath: string): boolean {
  return TEAM_SCOPE_ROOTS.some((root) => relPath === root || relPath.startsWith(`${root}/`));
}

export function homeSnapshotSpec(repoDir: string = join(mattstackHome(), "user")): SnapshotSpec {
  return {
    id: "home",
    repoDir,
    kvNamespace: HOME_SNAPSHOT_NS,
    eventPrefix: "home",
    legacyStatePath: join(rtDir(), "home-snapshot-state.json"),
  };
}

const PACK_ZONE_OWNER = "skills-publish";

/**
 * Packs publish only through `rt skills sync`, with its version bump and
 * its gate, which a watch commit would preempt mid-edit and push under the
 * generic message. The janitor never commits a pack either, since its push
 * would publish to teammates: past the threshold it saves the dirty pack to
 * a local ref (`janitorSavesOnly` on the team spec), so an abandoned edit is
 * not lost and nothing is published. Team folders come and go (`rt team
 * add`), so the zones are re-listed on every read; an unconverted clone
 * still keeps its packs in `mattstack/packs/`.
 */
function teamStandingZones(repoDir: string, log: Logger): Owners["zones"] {
  let teams: string[] = [];
  try {
    const folders = readdirSync(join(repoDir, "mattstack", "teams"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
    for (const folder of folders) {
      if (!TEAM_NAME_RE.test(folder.name)) log.debug({ folder: folder.name }, "team snapshot: a folder under mattstack/teams is not a team name, so its packs get no zone");
    }
    teams = folders.map((entry) => entry.name).filter((name) => TEAM_NAME_RE.test(name)).sort();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }
  const legacy = !existsSync(join(repoDir, "mattstack", "org")) || existsSync(join(repoDir, "mattstack", "packs")) ? ["mattstack/packs/"] : [];
  const zones = [...legacy, "mattstack/org/packs/", ...teams.map((team) => `${teamPackRel(team)}/`)];
  return Object.fromEntries(zones.map((zone) => [zone, { owner: PACK_ZONE_OWNER, claimedAt: "1970-01-01T00:00:00.000Z" }]));
}

const MARKETPLACE_PATH = ".claude-plugin/marketplace.json";

/** Names read off disk go to git as literal pathspecs: a file named `pa*` would otherwise stage every path it matches. */
function literal(paths: string[]): string[] {
  return paths.map((path) => `:(literal)${path}`);
}

/** lstat, not exists: a dangling symlink is still a path git tracks. */
function pathOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function entryInZone(entry: StatusEntry, zone: string): boolean {
  return isUnderZone(entry.path, zone) || (entry.origPath !== undefined && isUnderZone(entry.origPath, zone));
}

/**
 * A new pack whose share commit failed must reach origin with its marketplace
 * entry, never after it, so the entry waits for `rt team publish`. The hold
 * lasts only while a share that names the marketplace still has its pack
 * folder on disk with something under it uncommitted: once that folder is
 * clean (the janitor or a hand commit got there), the same push carries pack
 * and entry together. The record itself is only ever changed by the CLI.
 */
function marketplaceOwed(shares: PendingPackShare[], repoDir: string, dirty: readonly string[]): boolean {
  return shares.some((share) => {
    const folder = share.paths[0]!;
    return share.paths.includes(MARKETPLACE_PATH)
      && existsSync(join(repoDir, folder))
      && dirty.some((path) => path === folder || path.startsWith(`${folder}/`));
  });
}

/**
 * `gateVerdict` for the marker at `ref` against this clone's checked-out
 * branch and its own HEAD marker. A git failure reading `ref` other than a
 * missing marker throws; an unreadable HEAD marker names no data branch, and
 * neither does `main`'s pointer, which a hand pull or an older rt can leave
 * checked out: it names a data branch but holds no org store.
 */
export async function layoutGate(exec: Probes["exec"], repoDir: string, ref: string, checkedOut: string): Promise<GateVerdict | null> {
  const show = (at: string) => showMarkerAt((spec) => exec(["git", "-C", repoDir, "show", spec], { timeoutMs: GIT_TIMEOUT_MS, env: { LC_ALL: "C" } }), at);
  const shown = await show(ref);
  const named = shownDataBranch(await show("HEAD"));
  const own = named !== null && (await headHoldsOrgStore(exec, repoDir, GIT_TIMEOUT_MS)) === false ? null : named;
  return gateVerdict(shown, checkedOut, own);
}

/** A team clone: no legacy state file (nothing predates it), and it pulls (multi-writer), unlike the home repo. */
export function teamSnapshotSpec(
  slug: string,
  repoDir: string,
  opts: {
    pullIntervalSec: number;
    originUrl: string;
    probes: Probes;
    ownedRoots: string[];
    readToken?: (p: Probes, remote: string) => Promise<string | null>;
    onPulled?: (outcome: MovedOutcome) => Promise<void>;
    onUpToDate?: () => Promise<void>;
    onMoved?: (dataBranch: string) => Promise<void>;
    signing?: OrgSigning;
    /** How owner notices go out; the daemon's notifier by default. */
    notices?: NoticeDeps;
    /** The layout gate; tests of a signed org skip it while ORG_LAYOUT is below the signed layout. */
    gate?: (ref: string, branch: string) => Promise<GateVerdict | null>;
  },
): SnapshotSpec {
  const readToken = opts.readToken ?? storedForgeToken;
  const owns = (path: string) => opts.ownedRoots.some((root) => path === root || path.startsWith(`${root}/`));
  const run = async (argv: [string, ...string[]]) => {
    const r = await opts.probes.exec(argv, { timeoutMs: GIT_TIMEOUT_MS });
    return { code: r.code, stdout: r.stdout };
  };
  const readBase = storeReader(repoDir, run);
  return {
    id: `team:${slug}`,
    repoDir,
    kvNamespace: `team-snapshot:${slug}`,
    eventPrefix: "team",
    scope: (path) => teamScope(path) && owns(path),
    standingZones: teamStandingZones,
    janitorSavesOnly: (_zone, owner) => owner === PACK_ZONE_OWNER,
    // Commit time judges by HEAD; the push gate passes the remote-tracking ref so a hand-committed self-grant cannot approve itself.
    readAuthorization: async (pushBase) => {
      const branch = currentBranchSync(repoDir);
      if (branch === null || !approvedBranches(opts.probes, slug, repoDir).includes(branch)) return { scope: () => false, pullOnly: true, refusal: { kind: "paused", branch } };
      const local = readTeamLocal(opts.probes, slug);
      const username = local.forgeUsername ?? null;
      const working = roleFor(opts.probes, slug);
      const base = await readBase(pushBase?.ref ?? "HEAD");
      const head = roleFromBase(base, username, working);
      // A path needs the committed roles and the working ones: the first stops a self-granted role, the second a revoked one.
      const headRoots = ownedRoots(head);
      const workingRoots = ownedRoots(working);
      const shares = local.pendingPackShares ?? [];
      const orgStoreScope = head.kind === "owner" || isOrgAdmin(head) ? await orgStoreInScope(repoDir, base, head, pushBase ? "HEAD" : null, run) : "refused";
      const orgStore = orgStoreScope === "in-scope";
      const under = (roots: string[], path: string) => roots.some((root) => path === root || path.startsWith(`${root}/`));
      const inRoots = (path: string) => under(headRoots, path) && under(workingRoots, path);
      return {
        scope: (path) => teamScope(path) && (path === ORG_STORE_REL ? orgStore : inRoots(path)),
        pullOnly: headRoots.length === 0,
        refusal: base.state === "unreadable" || orgStoreScope === "unreadable" ? { kind: "unreadable" } : undefined,
        held: (path, dirty) => path === MARKETPLACE_PATH && marketplaceOwed(shares, repoDir, dirty),
      };
    },
    watch: teamScope,
    pendingOf: (exec, pendingOpts) => readPending(repoDir, exec, pendingOpts),
    pull: { intervalSec: opts.pullIntervalSec, onPulled: opts.onPulled, onUpToDate: opts.onUpToDate, onMoved: opts.onMoved, gate: opts.gate ?? ((ref, branch) => layoutGate(opts.probes.exec, repoDir, ref, branch)) },
    signing: teamSpecSigning(slug, repoDir, opts.probes, opts.signing, opts.notices),
    pullOnly: opts.ownedRoots.length === 0,
    tokenFor: () => readToken(opts.probes, opts.originUrl),
    originUrl: opts.originUrl,
  };
}

export function startHomeSnapshot(rawDeps: HomeSnapshotDeps): HomeSnapshotHandle {
  const { repoDir, ...rest } = rawDeps;
  return startSnapshot(homeSnapshotSpec(repoDir), rest);
}

export function startSnapshot(spec: SnapshotSpec, rawDeps: SnapshotDeps): SnapshotHandle {
  const repoDir = spec.repoDir;
  const rawReadSettings = rawDeps.readSettings ?? (() => getSetting<HomeSnapshotSettings>("rt.homeSnapshot").value);
  // Thunk, not a resolved value: module-scope construction (lib/daemon.ts)
  // must not open state.db before startDaemon() has opened it daemon-flavored
  // via openBranchCacheStore; see loadState's call site inside init() below,
  // which is the first place this ever actually gets invoked.
  const resolveDb = rawDeps.db ? (() => rawDeps.db!) : (() => getStateDb("daemon"));
  const deps = {
    log: rawDeps.log,
    broadcast: rawDeps.broadcast,
    repoDir,
    exec: rawDeps.exec ?? runCapture,
    watch: rawDeps.watch ?? (fsWatch as unknown as WatchFn),
    setTimeout: rawDeps.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms)),
    clearTimeout: rawDeps.clearTimeout ?? ((h: ReturnType<typeof setTimeout>) => clearTimeout(h)),
    now: rawDeps.now ?? (() => Date.now()),
    readSettings: () => clampSettings(rawReadSettings()),
    readOwners: rawDeps.readOwners ?? readOwnersReal,
  };

  const ownersPath = ownersPathFor(deps.repoDir);
  const readClaims = (): Owners => {
    const owners = deps.readOwners(ownersPath);
    return spec.standingZones ? { zones: { ...spec.standingZones(deps.repoDir, deps.log), ...owners.zones } } : owners;
  };
  const { label, settingsKey, missingRepo } = vocabOf(spec);

  let disabledReason: SkipReason | null = null;
  let stopped = false;
  let watcher: { close(): void } | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let pushRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let janitorTimer: ReturnType<typeof setTimeout> | null = null;
  let pullTimer: ReturnType<typeof setTimeout> | null = null;
  let gitProbeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let gitProbeFailures = 0;
  let runInFlight: Promise<SnapshotResult> | null = null;
  let pullInFlight: Promise<PullResult> | null = null;
  /** The post-pull hook runs outside `pullInFlight`, so without this a second pull starting during one converge would run a second converge on the same clone. */
  let hookInFlight: Promise<void> | null = null;
  /**
   * A `converge:false` pull that moved HEAD is a converge deferred, not one
   * skipped: the new version is on disk, so every later pull reads `behind ===
   * 0` and fires no hook at all. Held here until the push it rode in on
   * settles, which is the next moment the hook can run without delaying it.
   */
  let pendingConverge: MovedOutcome | null = null;
  /** Set when a pull clears a conflict: a reset to origin moves the clone outside any pull, so that pull reads up-to-date and would skip the converge. */
  let convergeOwed = false;
  /** What the last signed pull left each scope serving; a change with HEAD standing still still owes the pull hooks. */
  let lastServe: string | null = null;

  let lastPullAt = 0;
  let lastPullError: string | null = null;
  let unownedDirty: string[] = [];
  let heldBack: string[] = [];
  let pullBlockedBy: string[] = [];
  let loggedBlockedPull: string | null = null;
  let loggedResetRefusal: string | null = null;
  let lastPullSkipped: string | null = null;
  let layoutHold: PullHold | null = null;
  let loggedHold: string | null = null;
  let loggedSettleNotes = "";
  /** The scopes the last signed commit held, and those the last pull's re-sign held. */
  let commitHeld: ScopeId[] = [];
  let resignHeld: ScopeId[] = [];
  let restoreStopped: ScopeId[] = [];
  let loggedGateError: string | null = null;
  let conflicted: { at: number; detail: string } | null = null;
  /** Caches the offer decision per pull interval, not the secret: `rt git credential` reads the token afresh on each authed call. */
  let cachedToken: { offer: boolean; at: number } | null = null;
  /** Dedup key for remoteGit's token-read warn: a keychain that stays locked must warn once, not on every fetch and every push. */
  let lastLoggedTokenError: string | null = null;

  let lastRunAt = 0;
  let lastCommit: { sha: string; message: string; at: number } | null = null;
  let lastCommitError: string | null = null;
  let loggedCommitHold: string | null = null;
  let lastLoggedCommitError: string | null = null;
  let lastLoggedAddError: string | null = null;
  let lastLoggedPushError: string | null = null;
  /** Consecutive failed-push count, for schedulePushRetry's geometric backoff (R042). Reset on any successful push or a fresh commit's schedulePush(). */
  let pushRetryAttempt = 0;
  let pushPending = false;
  let pushInFlight: Promise<void> | null = null;
  /** A commit landed (or a retry is due) while a push was already running — the in-flight one has already captured its HEAD snapshot, so this must not be silently coalesced away or the new commit never gets pushed until some unrelated future commit happens to re-arm the timer. */
  let pushAgainRequested = false;
  let lastPushAt = 0;
  let lastPushError: string | null = null;
  /** True once `home:push-failed` has been broadcast for the CURRENT unbroken run of push failures — reset to false the moment a push succeeds, so a retry storm broadcasts once, not on every attempt. */
  let pushFailureBroadcast = false;
  /** Populated in init(), after the is-inside-work-tree check; see resolveDb's comment for why this can't happen at construction time. */
  let firstSeenDirty: Record<string, number> = {};
  let lastLoggedOwnersError: string | null = null;
  /** Shared dedup key for every "deps.readSettings() itself threw" warn (armWatcher's debounce read, status(), safeReadSettings) — a settings store that broke after boot and stays broken must warn once, not on every fs event or every `rt home snapshot --status` poll. */
  let lastLoggedSettingsError: string | null = null;

  /**
   * S091: every timer-path settings read (scheduleJanitor, schedulePush,
   * schedulePushRetry, doPushInner's kill switch, doRun's own kill switch)
   * used to call deps.readSettings() raw. A throw there (an authored
   * `${repoRoot}` inside rt.homeSnapshot making getSetting expand and throw)
   * rejected whichever async chain was mid-flight: doRun's promise, a
   * scheduleJanitor `.finally` re-arm, or a bare setTimeout callback. None of
   * those are caught anywhere upstream, so the janitor/push cycle for that
   * repo silently stopped for the rest of the daemon's life while status()
   * kept reporting enabled=true. One fallback path, matching armWatcher's
   * already-correct debounce-read guard.
   */
  function safeReadSettings(): HomeSnapshotSettings {
    try {
      const settings = deps.readSettings();
      lastKnownEnabled = settings.enabled !== false;
      return settings;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== lastLoggedSettingsError) {
        deps.log.warn({ err }, `${label}: failed to read settings; using the last-known enabled state`);
        lastLoggedSettingsError = message;
      }
      return { enabled: lastKnownEnabled, ...SETTINGS_FALLBACK };
    }
  }

  let gitLock: Promise<unknown> = Promise.resolve();
  /**
   * Serializes the commit cycle and the pull, so a timer-driven rebase never
   * overlaps an add/commit on the same clone. Push stays OUTSIDE the lock: it
   * calls pullNow(), which takes the lock itself, so a push held inside it
   * would wait on itself.
   */
  function withGitLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = gitLock.then(fn, fn);
    gitLock = run.catch(() => undefined);
    return run;
  }

  /**
   * `runCapture` REPLACES the child's environment when `env` is given
   * (lib/subprocess.ts), so a full copy of process.env goes with it or git
   * loses PATH and HOME. The cached token read only decides whether git is
   * told to ask `rt git credential`; the helper reads the token afresh, so the
   * token itself never enters argv or env. A spec without `tokenFor` (home)
   * keeps today's plain exec, env untouched.
   *
   * Never throws. `spec.tokenFor` is the one throw source in the fetch/push
   * chain (a locked keychain, a failed sops decrypt), and both call sites are
   * reached through a `void` timer callback where a rejection would escape
   * unhandled: the pull would skip its own bookkeeping and the push would skip
   * its failure branch, stalling the retry ladder until the next commit. A
   * token read failure is reported as a failed git run so each caller's own
   * failure path runs.
   */
  async function remoteGit(args: string[], timeoutMs: number): Promise<RunResult> {
    if (!spec.tokenFor) return deps.exec(["git", ...args] as [string, ...string[]], { cwd: deps.repoDir, timeoutMs, stderr: "pipe" });
    const ttlMs = (spec.pull?.intervalSec ?? 300) * 1000;
    if (!cachedToken || deps.now() - cachedToken.at > ttlMs) {
      try {
        cachedToken = { offer: Boolean(await spec.tokenFor()), at: deps.now() };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message !== lastLoggedTokenError) {
          deps.log.warn({ err, id: spec.id }, `${label}: could not read the forge token for origin`);
          lastLoggedTokenError = message;
        }
        return { stdout: "", stderr: `could not read the forge token: ${message}`, exitCode: -1 };
      }
    }
    lastLoggedTokenError = null;
    const cmd = gitWithRtCredential(args, cachedToken.offer, { ...(process.env as Record<string, string>), GIT_TERMINAL_PROMPT: "0" }, { remote: spec.originUrl ?? null });
    return deps.exec(cmd.argv as [string, ...string[]], { cwd: deps.repoDir, timeoutMs, stderr: "pipe", env: cmd.env });
  }

  // Guarded: this runs at construction time, synchronously, in whatever
  // starts the instance (module scope in lib/daemon.ts, via
  // startHomeSnapshot): an unregistered key or a broken settings store must
  // degrade to "stay inert, warn", never throw out of the daemon's boot sequence.
  let startupSettings: HomeSnapshotSettings | null = null;
  try {
    startupSettings = deps.readSettings();
  } catch (err) {
    deps.log.warn({ err }, `${label}: failed to read ${settingsKey} settings at startup`);
  }
  // status()'s fallback when a LATER readSettings() call throws — seeded
  // from whatever the startup read actually saw (or the optimistic true a
  // construction-time failure leaves it at, matching the same "assume
  // enabled" default the startup guard above falls through to).
  let lastKnownEnabled = startupSettings !== null ? startupSettings.enabled !== false : true;
  if (startupSettings !== null && startupSettings.enabled === false) {
    // Logged once, informationally, but NOT sticky: `disabledReason` stays
    // null so a live `rt.homeSnapshot.enabled` flip is picked up by doRun's
    // own top-of-run check without a daemon restart (only "not-a-repo" and a
    // throwing "init-failed" below are permanent — a directory's git-repo-ness
    // doesn't change mid-process the way a setting can). The watcher/janitor
    // timer stay unarmed for now; doRun lazily arms them on its own first
    // call once it observes a live re-enable, so a manual run reaching that
    // point also leaves the daemon watching from then on — no restart needed.
    deps.log.info(`${label}: disabled (${settingsKey}.enabled=false) at startup... watcher/janitor stay unarmed until a run observes a live re-enable`);
  }

  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  void init();

  /** Arms the watcher, the janitor timer and (for a pulling spec) the pull timer; on a throw (fs.watch EMFILE/ENOSPC/ENOENT), marks the module permanently inert instead of leaving it half-armed. Shared by init() (the normal startup path) and doRun's lazy-arm (a daemon that started disabled and was later live re-enabled). The pull timer belongs here rather than in init(), or a re-enabled clone would keep committing and pushing while never fetching again. */
  function tryArm(): boolean {
    try {
      armWatcher();
      scheduleJanitor();
      schedulePull();
      return true;
    } catch (err) {
      disabledReason = "init-failed";
      deps.log.warn({ err }, `${label}: watcher arming failed; inert`);
      if (watcher) { try { watcher.close(); } catch { /* already closed */ } watcher = null; }
      return false;
    }
  }

  async function init(): Promise<void> {
    try {
      await probeOrInert();
    } finally {
      // Unconditional: every runNow() (the home:snapshot IPC handler too)
      // awaits readyPromise, so a missed resolve hangs them all.
      resolveReady();
    }
  }

  async function probeOrInert(): Promise<void> {
    try {
      await probeAndArm();
    } catch (err) {
      // Also reached from the retry timer, where a throw would be an
      // unhandled rejection rather than a logged, inert instance.
      disabledReason = "init-failed";
      deps.log.warn({ err }, `${label}: startup arming failed; inert`);
    }
  }

  async function probeAndArm(): Promise<void> {
    // Checked before spawning git at all: a missing repoDir (never `rt
    // home init`'d) otherwise reaches the same exitCode === -1 branch as a
    // genuinely missing git binary, misdiagnosing "not provisioned" as
    // "could not run git".
    if (!existsSync(deps.repoDir)) {
      disabledReason = "not-provisioned";
      deps.log.warn({ repoDir: deps.repoDir }, `${label}: ${missingRepo}; inert`);
      return;
    }
    const check = await deps.exec(["git", "rev-parse", "--is-inside-work-tree"], {
      cwd: deps.repoDir,
      timeoutMs: GIT_TIMEOUT_MS,
      stderr: "pipe",
    });
    if (stopped) return;
    if (check.exitCode === -1) {
      // runCapture's code for a git that never answered (spawn failure, or
      // a GIT_TIMEOUT_MS kill while the daemon's event loop was stalled),
      // distinct from git itself running and saying "not a repository".
      // Neither is a verdict on the repo, so the probe runs again later.
      disabledReason = "init-failed";
      const delayMs = Math.min(GIT_PROBE_RETRY_BASE_MS * 2 ** gitProbeFailures, GIT_PROBE_RETRY_MAX_MS);
      gitProbeFailures++;
      if (gitProbeFailures === 1) {
        deps.log.warn({ repoDir: deps.repoDir }, `${label}: could not run git (timed out, or not on PATH); retrying in ${delayMs / 1000}s`);
      } else {
        deps.log.debug({ repoDir: deps.repoDir, attempt: gitProbeFailures }, `${label}: git still not answering; retrying in ${delayMs / 1000}s`);
      }
      gitProbeRetryTimer = deps.setTimeout(() => {
        gitProbeRetryTimer = null;
        void probeOrInert();
      }, delayMs);
      return;
    }
    if (gitProbeFailures > 0) deps.log.info(`${label}: git answered after ${gitProbeFailures} failed probe(s); arming`);
    gitProbeFailures = 0;
    disabledReason = null;
    if (check.exitCode !== 0 || check.stdout.trim() !== "true") {
      disabledReason = "not-a-repo";
      deps.log.warn({ repoDir: deps.repoDir }, `${label}: repoDir is not a git repository; inert`);
      return;
    }
    // First real db touch: this await already put us past the daemon's
    // synchronous boot pass, so by now startDaemon() has opened state.db
    // daemon-flavored via openBranchCacheStore (see resolveDb above).
    firstSeenDirty = loadState(spec, resolveDb(), deps.log);
    // A conflict outlives the daemon: a restart must not resume pushing a
    // clone whose rebase a human has not yet finished.
    conflicted = getKvValue<{ at: number; detail: string } | null>(spec.kvNamespace, CONFLICT_KEY, null, resolveDb());
    const lastPush = readHomePushRecord(resolveDb(), spec.kvNamespace);
    if (lastPush?.ok) lastPushAt = lastPush.at;
    else if (lastPush) {
      // Pending, so the next cycle retries the push and a success clears the restored error.
      lastPushError = lastPush.error ?? "push failed";
      pushPending = true;
    }
    if (deps.readSettings().enabled !== false) {
      tryArm();
      // tryArm arms the interval; this is the boot pull, so a daemon that
      // just started does not wait a whole interval to see the remote.
      // Same reasoning as schedulePull's catch, and it matters more here:
      // this runs inside the daemon's boot window.
      if (spec.pull && !disabledReason) {
        void pullNow().catch((err) => { deps.log.warn({ err }, `${label}: boot pull failed; continuing`); });
      }
    }
  }

  function armWatcher(): void {
    let currentDebounceMs: number | null = null;
    watcher = deps.watch(deps.repoDir, { recursive: true }, (_eventType, filename) => {
      if (filename !== null && (filename === ".git" || filename.startsWith(".git/"))) return;
      if (debounceTimer === null) {
        // Only resolved when a NEW debounce window opens, not on every
        // event in it — this fs.watch callback fires on the daemon's main
        // thread, and rt.homeSnapshot.debounceSec's read is a settings-store
        // round trip (sync file reads + jsonc parse); doing that per event
        // during a bulk write (hundreds of fs events) is an event-loop
        // stall waiting to happen. The eventual runNow("watch") still reads
        // fresh settings on its own.
        //
        // Guarded: this runs SYNCHRONOUSLY inside an fs.watch listener — an
        // uncaught throw here propagates straight out of the watcher's
        // emit(), which is not a promise rejection the daemon's existing
        // async error handling can absorb. A broken settings store must
        // fall back to the registry default and warn (deduped), not repeat
        // that throw on every subsequent fs event.
        try {
          currentDebounceMs = deps.readSettings().debounceSec * 1000;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message !== lastLoggedSettingsError) {
            deps.log.warn({ err }, `${label}: failed to read settings while arming the debounce; using the default`);
            lastLoggedSettingsError = message;
          }
          currentDebounceMs = SETTINGS_FALLBACK.debounceSec * 1000;
        }
      } else {
        deps.clearTimeout(debounceTimer);
      }
      debounceTimer = deps.setTimeout(() => {
        debounceTimer = null;
        currentDebounceMs = null;
        void runNow("watch");
      }, currentDebounceMs!);
    });
  }

  function scheduleJanitor(): void {
    const intervalMs = safeReadSettings().janitorIntervalMin * 60_000;
    janitorTimer = deps.setTimeout(() => {
      void runNow("janitor").finally(() => {
        if (!stopped) scheduleJanitor();
      });
    }, intervalMs);
  }

  function schedulePull(): void {
    if (!spec.pull || stopped) return;
    if (pullTimer) deps.clearTimeout(pullTimer);
    pullTimer = deps.setTimeout(() => {
      pullTimer = null;
      // doPull reports its own git failures as outcomes, so a rejection here
      // is a seam throwing (broadcast, a db handle). Swallowed rather than
      // left to `void`: an unhandled rejection is a `process.exit(1)` under
      // the daemon's installCrashHandlers, and the interval must survive it.
      void pullNow()
        .catch((err) => { deps.log.warn({ err }, `${label}: scheduled pull failed; continuing`); })
        .finally(() => { if (!stopped) schedulePull(); });
    }, spec.pull.intervalSec * 1000);
  }

  async function pullNow(opts: { converge?: boolean } = {}): Promise<PullResult> {
    await readyPromise;
    // A fetch and a `git merge --ff-only` need no committer, so a clone that
    // cannot commit still stays current; every other disabledReason
    // (init-failed, not-a-repo, not-provisioned) means there is nothing to
    // pull into.
    const blocked = disabledReason !== null && disabledReason !== "no-git-identity";
    if (!spec.pull || blocked || safeReadSettings().enabled === false) {
      return { outcome: "skipped", detail: "pull not enabled for this repo" };
    }
    // A coalescing caller inherits the in-flight pull's git work but not its
    // hook, which runs past `pullInFlight`; `converge:false` therefore only
    // keeps this path from starting a converge.
    if (pullInFlight) return pullInFlight;
    const p = withGitLock(async () => {
      const pulled = await doPull();
      await refreshPending();
      return pulled;
    });
    pullInFlight = p;
    let result: PullResult;
    try {
      result = await p;
      lastPullSkipped = result.outcome === "skipped" ? result.detail : null;
      if (result.outcome !== "skipped") loggedBlockedPull = null;
    } finally {
      pullInFlight = null;
      notifyIfChanged();
    }
    // A fresh hold on the lock, taken after the pull released its own, so the
    // move never runs beside a commit cycle. A push's pull leaves it to the
    // next scheduled pull: the push is waiting on this one.
    if (result.hold && "moved" in result.hold && opts.converge !== false) {
      const dataBranch = result.hold.moved;
      await withGitLock(() => runMoveHook(dataBranch));
    }
    const moved = result.outcome === "fast-forwarded" || result.outcome === "rebased" || result.outcome === "reset";
    const owed = convergeOwed && result.outcome !== "skipped";
    if (owed) convergeOwed = false;
    if ((moved || owed) && spec.pull.onPulled) {
      const outcome = moved ? (result.outcome as MovedOutcome) : "fast-forwarded";
      if (opts.converge === false) {
        pendingConverge = outcome;
      } else {
        // A converge covers whatever a suppressed pull left pending: it is
        // version-gated against the clone as it stands now, not against the
        // pull that asked for it.
        pendingConverge = null;
        await runPullHook(outcome);
      }
    }
    if (result.outcome === "up-to-date" && opts.converge !== false) await runUpToDateHook();
    return result;
  }

  /**
   * Outside the git lock: the hook shells out to another CLI, and holding the
   * lock that long would block the commit cycle. Awaited so the pull loop's
   * re-arm waits for it, which is why the hook carries its own time budget.
   * Never throws... a broken converge must not fail the pull or the push that
   * drove it.
   */
  async function runPullHook(outcome: MovedOutcome): Promise<void> {
    if (!spec.pull?.onPulled) return;
    try {
      // Joining an in-flight hook rather than starting a second one is safe
      // because the converge is version-gated and idempotent: whatever this
      // pull brought in that the running converge misses is picked up by the
      // next one.
      if (hookInFlight) {
        await hookInFlight;
        return;
      }
      const hook = spec.pull.onPulled(outcome);
      hookInFlight = hook;
      try {
        await hook;
      } finally {
        hookInFlight = null;
      }
    } catch (err) {
      deps.log.warn({ err, id: spec.id }, `${label}: post-pull hook failed; the pull itself stands`);
    }
  }

  /** Outside the git lock and awaited, like the post-pull hook. Never throws. */
  async function runUpToDateHook(): Promise<void> {
    try {
      await spec.pull?.onUpToDate?.();
    } catch (err) {
      deps.log.warn({ err, id: spec.id }, `${label}: up-to-date hook failed; the pull itself stands`);
    }
  }

  /** Under the git lock, unlike the post-pull hook: the move checks out another branch, which must not land mid-commit. Never throws, so a failed move leaves the pull held, not failed. */
  async function runMoveHook(dataBranch: string): Promise<void> {
    if (!spec.pull?.onMoved) return;
    try {
      await spec.pull.onMoved(dataBranch);
    } catch (err) {
      deps.log.warn({ err, id: spec.id, dataBranch }, `${label}: move hook failed; the pull stays held`);
    }
  }

  /** Cleared before the hook runs, so a throwing converge cannot latch the flag and re-run forever. */
  async function drainPendingConverge(): Promise<void> {
    const outcome = pendingConverge;
    if (outcome === null) return;
    pendingConverge = null;
    await runPullHook(outcome);
  }

  /**
   * A save-only zone stays dirty until its owner publishes or discards it, so
   * it can be what stops a fast-forward or a rebase. Names the packs when it
   * is, else null and the git error stands. The paths git lists under a
   * refusal are what blocked; a rebase refusing any unstaged change lists
   * none, so there every tracked dirty path is. Any other refusal (a lock, a
   * hook) keeps git's own reason.
   */
  async function packsBlockingPull(stderr: string): Promise<string | null> {
    if (!spec.janitorSavesOnly) return null;
    let zones: string[];
    try {
      zones = Object.entries(readClaims().zones).filter(([zone, claim]) => spec.janitorSavesOnly!(zone, claim.owner)).map(([zone]) => zone);
    } catch (err) {
      deps.log.warn({ err }, `${label}: claimed zones unreadable; a refused pull keeps git's own reason`);
      return null;
    }
    let blockers = stderr.split("\n").filter((line) => line.startsWith("\t")).map((line) => line.trim()).filter((line) => line !== "");
    if (blockers.length === 0) {
      if (!/unstaged changes|uncommitted changes/i.test(stderr)) return null;
      const status = await deps.exec(["git", "status", "--porcelain=v1", "-uall", "-z"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe", env: statusEnv() });
      if (status.exitCode !== 0) return null;
      blockers = parsePorcelainZ(status.stdout).filter((entry) => entry.xy !== "??").flatMap((entry) => (entry.origPath ? [entry.path, entry.origPath] : [entry.path]));
    }
    const packs = uniquePacks(zones.flatMap((zone) => packsInZone(zone, blockers)));
    pullBlockedBy = packs.map((pack) => pack.name);
    if (packs.length === 0) return null;
    const detail = pullBlockedSentence(packs);
    if (loggedBlockedPull !== detail) {
      deps.log.warn({ id: spec.id, packs: pullBlockedBy }, `${label}: ${detail}`);
      loggedBlockedPull = detail;
    }
    return detail;
  }

  async function doPull(): Promise<PullResult> {
    pullBlockedBy = [];
    const remote = await originRemote(deps.exec, deps.repoDir);
    if (remote === "none") return { outcome: "skipped", detail: "no remote" };
    if (remote === "unknown") return { outcome: "skipped", detail: "git did not say whether a remote is set", gitUnanswered: true };
    const branchResult = await deps.exec(["git", "symbolic-ref", "--short", "HEAD"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    if (branchResult.exitCode !== 0) return { outcome: "skipped", detail: "detached HEAD" };
    const branch = branchResult.stdout.trim();
    const fetch = await remoteGit(["fetch", "-q", "origin", branch], FETCH_TIMEOUT_MS);
    if (fetch.exitCode !== 0) {
      lastPullError = redactCredentials(fetch.stderr);
      return { outcome: "skipped", detail: lastPullError };
    }
    // Stamped only here: a pull that never reached the remote must read as
    // stale, or a joiner with a bad token would look in sync.
    lastPullAt = deps.now();
    lastPullError = null;
    if (spec.watch) {
      const dirty = await deps.exec(["git", "status", "--porcelain=v1", "-uall", "-z"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe", env: statusEnv() });
      if (dirty.exitCode === 0) {
        reportUnowned(parsePorcelainZ(dirty.stdout), (await authorization()).scope);
      }
    }
    const counts = await deps.exec(["git", "rev-list", "--left-right", "--count", `refs/remotes/origin/${branch}...HEAD`], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    if (counts.exitCode !== 0) return { outcome: "skipped", detail: "no remote-tracking ref yet" };
    const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
    // Cleared only once local is no longer ahead of origin. A hand rebase on
    // its own does NOT get there: it leaves the replayed commits ahead, and
    // the daemon's push stays suspended meanwhile, so the recovery is
    // `rt team publish` after the rebase, or resetting the clone to origin,
    // which the daemon does itself when the commits ahead add nothing.
    if (conflicted && ahead === 0) {
      clearConflict();
      convergeOwed = true;
    }
    // A saved conflict whose commits add nothing still passes the layout gate
    // below before the reset, so it never lands on a layout this rt cannot read.
    // A signed clone a person rebased by hand (origin's tip under HEAD) goes on to the checked pull, which re-signs it.
    const signedRound = spec.signing !== undefined && (await spec.signing.active());
    if (conflicted && !(signedRound && behind === 0) && !(await nothingAhead(branch, ahead))) return { outcome: "skipped", detail: conflicted.detail };
    // Asked even with nothing to pull: a clone already sitting on main's pointer (a hand pull, an older rt) is moved only from here.
    if (spec.pull?.gate) {
      let verdict: GateVerdict | null = null;
      let threw = false;
      try {
        verdict = await spec.pull.gate(`refs/remotes/origin/${branch}`, branch);
        if (behind === 0 && verdict?.kind === "above") verdict = null;
      } catch (err) {
        threw = true;
        if (loggedGateError !== String(err)) {
          deps.log.warn({ err, id: spec.id }, `${label}: layout gate threw; ${layoutHold === null ? "passing" : "keeping the hold"}`);
          loggedGateError = String(err);
        }
        if (layoutHold !== null) return { outcome: "skipped", detail: holdSentence(layoutHold), hold: layoutHold };
      }
      // The data-branch move carries unpushed commits across, so a conflicted
      // clone's stale history must never reach it.
      if (conflicted && verdict?.kind === "moved") return { outcome: "skipped", detail: conflicted.detail };
      if (verdict) {
        layoutHold = verdict.kind === "above" ? { layout: verdict.layout, reads: ORG_LAYOUT } : { moved: verdict.dataBranch };
        const key = verdict.kind === "above" ? `layout:${verdict.layout}` : `moved:${verdict.dataBranch}`;
        if (loggedHold !== key) {
          if (verdict.kind === "above") {
            deps.log.info({ id: spec.id, layout: verdict.layout, reads: ORG_LAYOUT }, `${label}: holding the pull; the org is on a layout this rt does not read`);
          } else {
            deps.log.info({ id: spec.id, dataBranch: verdict.dataBranch }, `${label}: holding the pull; the org's data moved to the ${verdict.dataBranch} branch`);
          }
          loggedHold = key;
        }
        return { outcome: "skipped", detail: holdSentence(layoutHold), hold: layoutHold };
      }
      layoutHold = null;
      loggedHold = null;
      if (!threw) loggedGateError = null;
    }
    if (conflicted) {
      // A signed clone moves only through the checked pull, which drops commits a rewrite already carried upstream.
      if (signedRound) {
        clearConflict();
        return signedPull(branch);
      }
      if (!(await resetToOrigin(branch, ahead))) return { outcome: "skipped", detail: conflicted.detail };
      clearConflict();
      return { outcome: "reset", detail: null };
    }
    if (signedRound) return signedPull(branch);
    if (behind === 0) return { outcome: "up-to-date", detail: null };
    if (ahead === 0) {
      const ff = await deps.exec(["git", "merge", "-q", "--ff-only", `refs/remotes/origin/${branch}`], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
      if (ff.exitCode !== 0) return { outcome: "skipped", detail: (await packsBlockingPull(ff.stderr)) ?? redactCredentials(ff.stderr) };
      deps.log.info({ id: spec.id, behind }, `${label}: fast-forwarded`);
      return { outcome: "fast-forwarded", detail: null };
    }
    const rebase = await deps.exec(["git", "-c", "commit.gpgsign=false", "rebase", "-q", `refs/remotes/origin/${branch}`], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    if (rebase.exitCode === 0) {
      deps.log.info({ id: spec.id, behind, ahead }, `${label}: rebased`);
      return { outcome: "rebased", detail: null };
    }
    // A rebase that never started (unstaged changes outside the scope, a lock)
    // exits 1 too, but leaves no rebase-merge/rebase-apply behind; only a
    // rebase that stopped mid-way is a conflict.
    const gitDir = await resolveGitDir();
    const rebaseStopped = existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"));
    if (!rebaseStopped) {
      const blocked = await packsBlockingPull(rebase.stderr);
      if (blocked !== null) return { outcome: "skipped", detail: blocked };
      const reason = redactCredentials(rebase.stderr.trim() || "rebase refused");
      deps.log.warn({ id: spec.id, reason }, `${label}: rebase refused; will retry next tick`);
      return { outcome: "skipped", detail: reason };
    }
    const abort = await deps.exec(["git", "rebase", "--abort"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    // A failed abort leaves HEAD detached mid-rebase, where a reset would move the wrong ref.
    if (abort.exitCode === 0 && (await nothingAhead(branch, ahead)) && (await resetToOrigin(branch, ahead))) return { outcome: "reset", detail: null };
    return enterConflict(redactCredentials(rebase.stderr.trim() || "rebase stopped"));
  }

  /** A rebase stopped and was aborted: pushes and applying pulls wait until the clone is no longer ahead of origin. */
  function enterConflict(detail: string): PullResult {
    conflicted = { at: deps.now(), detail };
    try {
      setKvValue(spec.kvNamespace, CONFLICT_KEY, conflicted, resolveDb());
    } catch (err) {
      deps.log.warn({ err }, `${label}: failed to persist the conflict marker`);
    }
    if (pushTimer) { deps.clearTimeout(pushTimer); pushTimer = null; }
    if (pushRetryTimer) { deps.clearTimeout(pushRetryTimer); pushRetryTimer = null; }
    // A pull-only clone cannot publish, so the remedy told to it must not name a verb it will
    // itself refuse (team-pull-only) the moment it is tried.
    const remedy = spec.pullOnly ? "reset it to origin or ask an org admin" : "reset the clone to origin, or rebase your own team edit and run `rt team publish`";
    deps.log.warn({ id: spec.id, detail }, `${label}: rebase conflict; still fetching, but not applying pulls or pushing until you ${remedy}`);
    deps.broadcast(`${spec.eventPrefix}:conflict`, { id: spec.id, detail });
    return { outcome: "conflict", detail };
  }

  /** The engine's own `git commit` for an unsigned org returns null here; a signed org commits through `commitSigned`. */
  async function signedCommit(message: string, pathspec: string[]): Promise<{ exitCode: number; stderr: string; held?: true } | null> {
    if (!spec.signing || !(await spec.signing.active())) return null;
    try {
      const made = await spec.signing.commit(message, pathspec);
      commitHeld = [...new Set([...commitHeld, ...made.held.map((h) => h.scope)])];
      // A hold is policy, not a failure: said once while it stands, and status shows it as waiting.
      const said = made.held.map((h) => heldSentence("commit", h.why)).join("\n");
      if (made.held.length > 0 && said !== loggedCommitHold) deps.log.warn({ id: spec.id, held: made.held }, `${label}: ${heldSentence("commit", made.held[0]!.why)}`);
      loggedCommitHold = made.held.length > 0 ? said : null;
      if (made.commit !== null) return { exitCode: 0, stderr: "" };
      return made.held.length > 0 ? { exitCode: 1, stderr: said, held: true } : { exitCode: 1, stderr: "nothing to commit" };
    } catch (err) {
      return { exitCode: 1, stderr: redactCredentials(err instanceof Error ? err.message : String(err)) };
    }
  }

  /** A signed org's pull: `checkedPull`, then an owner's revert or restore of what the check held. */
  async function signedPull(branch: string): Promise<PullResult> {
    const signing = spec.signing!;
    const pulled = await signing.pull(branch);
    const held = pulled.scopesHeld.length > 0 ? { scopesHeld: pulled.scopesHeld } : {};
    if (pulled.outcome !== "held") resignHeld = (pulled.resignHeld ?? []).map((h) => h.scope);
    let result: PullResult;
    if (pulled.outcome === "held") {
      result = { outcome: "skipped", detail: heldSentence("pull", pulled.why ?? "rt could not check the org's changes"), signingHeld: true, ...held };
      if (loggedHold !== result.detail) {
        deps.log.info({ id: spec.id }, `${label}: ${result.detail}`);
        loggedHold = result.detail;
      }
    } else if (pulled.outcome === "conflict") {
      return enterConflict(redactCredentials(pulled.why ?? "rebase stopped"));
    } else if (pulled.outcome === "refused") {
      const why = pulled.why ?? "the pull was refused";
      result = { outcome: "skipped", detail: (await packsBlockingPull(why)) ?? redactCredentials(why) };
    } else {
      result = { outcome: pulled.outcome, detail: null, ...held, ...(pulled.pushWaits ? { pushWaits: true as const } : {}) };
      if (pulled.outcome !== "up-to-date") deps.log.info({ id: spec.id, held: pulled.scopesHeld }, `${label}: ${pulled.outcome}`);
    }
    if (pulled.record !== undefined) {
      // Where each scope serves from, not which HEAD a tree entry names: a commit of this Mac's own moves that alone.
      const serve = JSON.stringify(Object.entries(pulled.record.serve).map(([scope, e]) => [scope, e === undefined ? "none" : e.mode === "copy" ? e.manifestHash : e.mode]).sort(([a], [b]) => a!.localeCompare(b!)));
      if (lastServe !== null && serve !== lastServe) convergeOwed = true;
      lastServe = serve;
      try {
        // A restore pushes a commit that is not HEAD, so it checks this Mac may push at all: readAuthorization reads pull-only off an approved branch or without a role.
        const pushCommit = async (sha: string) => !(await authorization()).pullOnly && (await remoteGit(["push", "-q", "origin", `${sha}:refs/heads/${branch}`], PUSH_TIMEOUT_MS)).exitCode === 0;
        const settled = await signing.settle(pulled, branch, pushCommit);
        restoreStopped = settled.restoreStopped ?? [];
        const notes = settled.notes.join("\n");
        if (notes !== "" && notes !== loggedSettleNotes) for (const note of settled.notes) deps.log.info({ id: spec.id }, `${label}: ${note}`);
        loggedSettleNotes = notes;
        if (settled.committed) {
          pushPending = true;
          schedulePush();
        }
      } catch (err) {
        deps.log.warn({ err, id: spec.id }, `${label}: putting back a held scope failed; it is tried again at the next pull`);
      }
    }
    return result;
  }

  function gitHere(args: string[]): Promise<RunResult> {
    return deps.exec(["git", ...args] as [string, ...string[]], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
  }

  /**
   * A history rewritten upstream with the same files (a squash) leaves this
   * clone holding commits origin replaced. They are safe to drop only
   * when merging them onto origin yields origin's own tree; any change they
   * carry, or a merge git cannot settle, keeps them.
   */
  async function nothingAhead(branch: string, ahead: number | undefined): Promise<boolean> {
    if (!ahead) return false;
    const origin = `refs/remotes/origin/${branch}`;
    const merged = await gitHere(["merge-tree", "--write-tree", origin, "HEAD"]);
    if (merged.exitCode !== 0) return false;
    const originTree = await gitHere(["rev-parse", `${origin}^{tree}`]);
    if (originTree.exitCode !== 0) return false;
    const mergedTree = merged.stdout.split("\n")[0]?.trim();
    return !!mergedTree && mergedTree === originTree.stdout.trim();
  }

  /**
   * `--keep` refuses rather than overwrite uncommitted work, but it would drop
   * a resolved cherry-pick or revert, so any hand operation in progress skips it.
   */
  async function resetToOrigin(branch: string, ahead: number | undefined): Promise<boolean> {
    const gitDir = await resolveGitDir();
    const busy = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].find((name) => existsSync(join(gitDir, name)));
    const reset = busy ? null : await gitHere(["reset", "-q", "--keep", `refs/remotes/origin/${branch}`]);
    if (!reset || reset.exitCode !== 0) {
      const reason = busy ? `${busy} is in progress` : redactCredentials(reset!.stderr.trim());
      if (loggedResetRefusal !== reason) {
        deps.log.warn({ id: spec.id, reason }, `${label}: commits ahead of origin add nothing, but the reset to origin was refused`);
        loggedResetRefusal = reason;
      }
      return false;
    }
    loggedResetRefusal = null;
    deps.log.info({ id: spec.id, ahead }, `${label}: reset to origin; the commits ahead of it added nothing`);
    return true;
  }

  function clearConflict(): void {
    conflicted = null;
    try {
      deleteKvValue(spec.kvNamespace, CONFLICT_KEY, resolveDb());
    } catch (err) {
      deps.log.warn({ err }, `${label}: failed to clear the conflict marker`);
    }
    deps.log.info({ id: spec.id }, `${label}: conflict cleared`);
  }

  function schedulePush(): void {
    if (stopped) return;
    // A fresh commit supersedes any standing failed-push retry — without
    // canceling it here, the retry timer and this new trailing-push timer
    // both eventually fire `doPush()` independently (the in-flight guard
    // below stops them overlapping, but not the redundant second attempt).
    if (pushRetryTimer) { deps.clearTimeout(pushRetryTimer); pushRetryTimer = null; }
    pushRetryAttempt = 0; // a fresh commit is a new push attempt, not a continuation of a prior failure streak
    if (pushTimer) deps.clearTimeout(pushTimer);
    const delayMs = safeReadSettings().pushDelaySec * 1000;
    pushTimer = deps.setTimeout(() => {
      pushTimer = null;
      void doPush();
    }, delayMs);
  }

  function schedulePushRetry(): void {
    if (stopped) return;
    if (pushRetryTimer) deps.clearTimeout(pushRetryTimer);
    const baseMs = safeReadSettings().pushDelaySec * 5 * 1000;
    const retryMs = nextPushRetryDelayMs(baseMs, pushRetryAttempt);
    pushRetryAttempt++;
    pushRetryTimer = deps.setTimeout(() => {
      pushRetryTimer = null;
      void doPush();
    }, retryMs);
  }

  /**
   * In-flight guard mirrors runNow's: the push timer and the retry timer can
   * both fire close together (schedulePush cancels a *standing* retry, but
   * not one already mid-flight), so doPush itself must not let two `git
   * push` processes overlap.
   *
   * A call that arrives while one is already running does NOT just get
   * coalesced away, though: the in-flight push already captured its HEAD
   * before this call arrived, so a commit that landed in between would
   * otherwise sit unpushed until some unrelated future commit re-arms the
   * timer. `pushAgainRequested` remembers that a caller showed up mid-flight
   * so the finally block below re-schedules a push once the current one
   * settles.
   */
  async function doPush(): Promise<void> {
    if (pushInFlight) {
      pushAgainRequested = true;
      return pushInFlight;
    }
    const p = doPushInner();
    pushInFlight = p;
    try {
      await p;
    } finally {
      pushInFlight = null;
      await withGitLock(() => refreshPending());
      notifyIfChanged();
      if (pushAgainRequested) {
        pushAgainRequested = false;
        schedulePush();
      }
      // After `pushInFlight` is cleared, so the converge a suppressed pull
      // deferred runs outside the push rather than delaying it.
      await drainPendingConverge();
    }
  }

  type Current = Omit<Authorization, "scope"> & { scope: SnapshotSpec["scope"] };
  const staticAuthorization = (): Current => ({ scope: spec.scope, pullOnly: spec.pullOnly === true, held: undefined });
  /** The latest authorization a cycle read; status() reports it because status() cannot wait on git. */
  let lastAuthorization: Authorization | null = null;

  async function authorization(base?: { ref: string }): Promise<Current> {
    if (!spec.readAuthorization) return staticAuthorization();
    lastAuthorization = await spec.readAuthorization(base);
    return lastAuthorization;
  }

  let observedEntries: ReturnType<typeof parsePorcelainZ> = [];

  function reportUnowned(entries: ReturnType<typeof parsePorcelainZ>, scope: SnapshotSpec["scope"]): void {
    observedEntries = entries;
    if (!spec.watch) return;
    unownedDirty = [...new Set(entries
      .flatMap((entry) => entry.origPath && entry.xy.includes("R") ? [entry.path, entry.origPath] : [entry.path])
      .filter((path) => spec.watch!(path) && !(scope?.(path) ?? true)))].sort();
  }

  async function mayWrite(paths: string[], entries: ReturnType<typeof parsePorcelainZ>): Promise<boolean> {
    const current = await authorization();
    reportUnowned(entries, current.scope);
    return !current.pullOnly && paths.every((path) => current.scope?.(path) ?? true);
  }

  async function mayPush(): Promise<boolean> {
    if (!spec.readAuthorization) return !spec.pullOnly;
    const branch = await deps.exec(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    if (branch.exitCode !== 0) {
      pushPending = true;
      lastPushError = "rt could not check your pending changes";
      pushErrors++;
      return false;
    }
    const paths = await unpublishedPaths(async (argv) => {
      const result = await deps.exec(argv, { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
      return { code: result.exitCode, stdout: result.stdout };
    }, `refs/remotes/origin/${branch.stdout.trim()}..HEAD`);
    if (paths === null) {
      pushPending = true;
      const name = branch.stdout.trim();
      const known = await deps.exec(["git", "rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
      lastPushError = known.exitCode === 1
        ? `This copy is on ${name}, which origin does not have yet. Push it once with git push -u origin ${name}`
        : "rt could not check your pending changes";
      pushErrors++;
      return false;
    }
    const current = await authorization({ ref: `refs/remotes/origin/${branch.stdout.trim()}` });
    if (current.pullOnly || [...paths].some((path) => !(current.scope?.(path) ?? true))) {
      pushPending = true;
      lastPushError = pushRefusalSentence(current.refusal);
      pushErrors++;
      return false;
    }
    return true;
  }

  /** A held pull leaves the branch behind origin, so a push would only be rejected: wait for the hold to clear, with no error, no broadcast and no retry ladder. */
  function holdPush(): void {
    pushPending = true;
    deps.log.debug(`${label}: the pull is held by the layout gate; keeping the push for later`);
  }

  async function doPushInner(): Promise<void> {
    // Kill switch, second door: doRun's own enabled check cancels a
    // scheduled push timer, but only when doRun ITSELF runs — a push
    // already armed with no upcoming debounce/janitor tick to catch it
    // (the watcher never re-arms, or debounceSec > pushDelaySec) would
    // otherwise still fire. pushPending is left untouched (there's still a
    // real unpushed commit); once re-enabled, the next `committed ||
    // pushPending` check re-arms it exactly the same way a cancelled timer would.
    if (safeReadSettings().enabled === false) {
      deps.log.debug(`${label}: disabled via ${settingsKey}.enabled=false; skipping a due push`);
      return;
    }
    // Backstop. A pull-only spec never commits, so nothing should ever arm a
    // push, but the timer is armed from more than one place and this costs
    // nothing.
    if (!spec.readAuthorization && spec.pullOnly) return;
    // Local-only (rt home init with no remote attached) is a permanent,
    // supported state — not a push failure: no exec, no retry, no broadcast.
    // Clearing pushPending/lastPushError here matters for a remote that
    // existed, failed to push, and was then removed by hand — without this,
    // a stale failure latches into status() forever and `committed ||
    // pushPending` re-arms a push every cycle that only ever no-ops here.
    // A git that did not answer is not a push failure either: no broadcast,
    // and the push stays pending for the next cycle.
    const deferPush = (): void => {
      deps.log.warn(`${label}: git did not say whether a remote is set; the push waits for the next cycle`);
      pushPending = true;
    };
    const remote = await originRemote(deps.exec, deps.repoDir);
    if (remote === "unknown") return deferPush();
    if (remote === "none") {
      deps.log.debug(`${label}: no remote configured; nothing to push`);
      noRemote = true;
      pushPending = false;
      lastPushError = null;
      return;
    }
    // A pulling spec is multi-writer: replaying the remote first is what keeps
    // a clone from diverging, and a conflict suspends the push rather than
    // resolving it in either direction.
    if (spec.pull) {
      // converge:false: this pull exists to avoid diverging before a push, not
      // to react to content, and it runs inside pushInFlight.
      const pulled = await pullNow({ converge: false });
      if (pulled.outcome === "conflict" || conflicted) return;
      if (pulled.hold || pulled.signingHeld || pulled.pushWaits) return holdPush();
      if (pulled.gitUnanswered) return deferPush();
    }
    if (!(await mayPush())) return;
    let result = await remoteGit(["push", "-q", "origin", "HEAD"], PUSH_TIMEOUT_MS);
    if (result.exitCode !== 0 && spec.pull && pushRetryAttempt === 0 && /\[rejected\]|non-fast-forward|fetch first/i.test(result.stderr)) {
      // The remote moved between the pull above and this push; one inline
      // replay beats waiting out a whole retry-backoff window.
      const repulled = await pullNow({ converge: false });
      if (repulled.hold || repulled.signingHeld || repulled.pushWaits) return holdPush();
      if (repulled.gitUnanswered) return deferPush();
      if (conflicted || !(await mayPush())) return;
      result = await remoteGit(["push", "-q", "origin", "HEAD"], PUSH_TIMEOUT_MS);
    }
    if (result.exitCode === 0) {
      pushesLanded++;
      pushPending = false;
      pushFailureBroadcast = false;
      lastPushAt = deps.now();
      lastPushError = null;
      lastLoggedPushError = null;
      pushRetryAttempt = 0;
      persistPushRecord(spec, resolveDb(), { at: lastPushAt, ok: true }, deps.log);
      if (pushRetryTimer) {
        deps.clearTimeout(pushRetryTimer);
        pushRetryTimer = null;
      }
    } else {
      // `origin`'s URL can carry embedded credentials, and git echoes it
      // verbatim into a failure message ("fatal: unable to access
      // 'https://user:token@host/...'") — redact before it ever reaches
      // status() or a log line, not after.
      const redactedStderr = redactCredentials(result.stderr);
      pushPending = true;
      lastPushError = redactedStderr;
      pushErrors++;
      // R042: dedupe by message like the commit/add paths -- an unreachable
      // remote otherwise re-warns and re-persists identically on every
      // retry, indefinitely.
      if (redactedStderr !== lastLoggedPushError) {
        persistPushRecord(spec, resolveDb(), { at: deps.now(), ok: false, error: redactedStderr }, deps.log);
        deps.log.warn({ stderr: redactedStderr }, `${label}: push failed`);
        lastLoggedPushError = redactedStderr;
      }
      // Only the FIRST failure of an unbroken streak broadcasts — a retry
      // storm (schedulePushRetry firing every pushDelaySec*5) would
      // otherwise spam every WS/socket client with the same event.
      if (!pushFailureBroadcast) {
        deps.broadcast(`${spec.eventPrefix}:push-failed`, { error: redactedStderr, pushPending: true });
        pushFailureBroadcast = true;
      }
      schedulePushRetry();
    }
  }

  async function getHeadSha(): Promise<string> {
    const result = await deps.exec(["git", "rev-parse", "HEAD"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    return result.stdout.trim();
  }

  /** `git rev-parse --git-dir`, resolved against repoDir when relative — a linked worktree's `.git` is a FILE ("gitdir: <path>"), not a directory, so `join(repoDir, ".git", "MERGE_HEAD")` silently checks the wrong tree. Falls back to the conventional `<repoDir>/.git` on any exec failure rather than throwing the preflight off course. */
  async function resolveGitDir(): Promise<string> {
    const result = await deps.exec(["git", "rev-parse", "--git-dir"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    const raw = result.stdout.trim();
    if (result.exitCode !== 0 || raw === "") return join(deps.repoDir, ".git");
    return isAbsolute(raw) ? raw : join(deps.repoDir, raw);
  }

  async function doRun(reason: SnapshotReason): Promise<SnapshotResult> {
    lastRunAt = deps.now();
    heldBack = [];

    const settings = safeReadSettings();
    if (settings.enabled === false) {
      // Kill switch: a scheduled push must not survive a live disable — the
      // whole point of flipping this off is "stop touching origin right
      // now." pushPending itself stays true (there's still an unpushed
      // commit); once re-enabled, the `committed || pushPending` check at
      // the end of a later run re-arms schedulePush() naturally.
      if (pushTimer) { deps.clearTimeout(pushTimer); pushTimer = null; }
      if (pushRetryTimer) { deps.clearTimeout(pushRetryTimer); pushRetryTimer = null; }
      // debug, not info/warn: this fires on every debounce/janitor tick
      // while the watcher stays armed but the setting is off — an info line
      // per tick would spam the log for as long as the user leaves it
      // disabled.
      deps.log.debug(`${label}: disabled via ${settingsKey}.enabled=false; skipping cycle`);
      return { committed: false, sha: null, paths: [], reason, skipped: "disabled" };
    }
    // Lazily arms a daemon that started with enabled:false and has since
    // been live re-enabled — init() only arms once, at startup, gated on
    // the settings value AT THAT TIME. `!watcher` is false on every normal
    // (started-enabled) run, so this is a no-op there.
    if (!watcher && !stopped) {
      if (!tryArm()) {
        return { committed: false, sha: null, paths: [], reason, skipped: "init-failed" };
      }
    }

    const branch = await deps.exec(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: deps.repoDir,
      timeoutMs: GIT_TIMEOUT_MS,
      stderr: "pipe",
    });
    // An unborn branch (freshly `git init`'d, no commits yet) ALSO prints
    // "HEAD" here, but with a non-zero exit code (git can't resolve the
    // symbolic ref to a commit yet) — unlike a genuinely detached HEAD
    // (exit 0). `git commit` works fine on an unborn branch, so only the
    // exit-0 case is actually a reason to skip.
    if (branch.stdout.trim() === "HEAD" && branch.exitCode === 0) {
      deps.log.warn(`${label}: HEAD is detached; skipping cycle`);
      return { committed: false, sha: null, paths: [], reason, skipped: "detached" };
    }
    const gitDir = await resolveGitDir();
    if (existsSync(join(gitDir, "MERGE_HEAD")) || existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) {
      deps.log.warn(`${label}: a merge or rebase is in progress; skipping cycle`);
      return { committed: false, sha: null, paths: [], reason, skipped: "merge-in-progress" };
    }
    // Committing on top of a conflicted clone only buries the divergence
    // deeper: nothing more lands until the marker clears (see doPull).
    if (conflicted) {
      return { committed: false, sha: null, paths: [], reason, skipped: "conflict" };
    }
    if (!spec.readAuthorization && spec.pullOnly) {
      return { committed: false, sha: null, paths: [], reason, skipped: "pull-only" };
    }

    let owners: Owners;
    try {
      owners = readClaims();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== lastLoggedOwnersError) {
        deps.log.warn({ err }, `${label}: claimed zones unreadable; skipping cycle`);
        lastLoggedOwnersError = message;
      }
      return { committed: false, sha: null, paths: [], reason, skipped: "owners-read-error" };
    }
    lastLoggedOwnersError = null;

    const statusResult = await deps.exec(["git", "status", "--porcelain=v1", "-uall", "-z"], {
      cwd: deps.repoDir,
      timeoutMs: GIT_TIMEOUT_MS,
      stderr: "pipe",
      env: statusEnv(),
    });
    const rawEntries = parsePorcelainZ(statusResult.stdout);
    const current = await authorization();
    reportUnowned(rawEntries, current.scope);
    if (current.pullOnly) return { committed: false, sha: null, paths: [], reason, skipped: "pull-only" };
    // Collected afresh from every signed commit of a round that got this far; one with nothing to sign leaves nothing waiting.
    commitHeld = [];
    const dirtyPaths = [...new Set(rawEntries.flatMap((entry) => (entry.origPath ? [entry.path, entry.origPath] : [entry.path])))];
    const holds = (path: string) => current.held?.(path, dirtyPaths) ?? false;
    heldBack = dirtyPaths.filter(holds).sort();
    const stageScope = current.held
      ? (path: string) => (current.scope?.(path) ?? true) && !holds(path)
      : current.scope;
    const entries = scopeEntries(rawEntries, stageScope);
    // A scoped spec's pathspec is the scoped entries' own paths, never the
    // scope's roots: `git add -A -- mattstack .sops.yaml .claude-plugin`
    // exits 128 and stages nothing when any root is absent from both tree
    // and index, and a clone that lost its marketplace would then fail
    // every cycle as add-failed. A rename's origPath rides along so the old
    // path's deletion lands in the same commit as the new path; scopeEntries
    // is what guarantees both halves are inside the scope.
    const scopeArgs: string[] = stageScope
      ? [...new Set(entries.flatMap((e) => (e.origPath ? [e.origPath, e.path] : [e.path])))]
      : ["."];

    // A staged deletion (including a rename source) is already absent from
    // the index, so git add rejects it. It still belongs in the commit.
    const addScopeArgs = stageScope
      ? [...new Set(rawEntries.flatMap((entry) => [
        ...(entry.origPath && entry.xy[0] !== "R" && stageScope!(entry.origPath) ? [entry.origPath] : []),
        ...(entry.xy[0] !== "D" && stageScope!(entry.path) ? [entry.path] : []),
      ]))]
      : scopeArgs;

    const plan = planSnapshot({
      entries,
      owners,
      now: deps.now(),
      firstSeenDirty,
      thresholdMs: settings.janitorThresholdHours * 60 * 60 * 1000,
    });

    firstSeenDirty = plan.nextFirstSeenDirty;
    persistState(spec, resolveDb(), firstSeenDirty, deps.log);

    let committed = false;
    let sha: string | null = null;

    // Two independent commit sites below (the auto commit and the
    // janitor-zone loop) can each attempt a commit this cycle; both fail the
    // same doomed way (exit 128, "empty ident name") when git cannot resolve
    // a committer. Checked once, up front, whenever EITHER would run, so a
    // janitor-only cycle (no auto paths, one dirty claimed zone) is covered
    // too, not just the auto-commit path. The probe asks git itself
    // (`git var`), not the config keys: a fresh Mac has no user.name but git
    // derives "<full name> <user@host>" from the account and commits fine,
    // exactly as a hand commit there would.
    const willAutoCommit = plan.autoPaths.length > 0 && plan.message !== null;
    const willJanitorCommit = (reason === "janitor" || reason === "manual") && plan.janitorZones.length > 0;
    if (willAutoCommit || willJanitorCommit) {
      const ident = await deps.exec(["git", "var", "GIT_COMMITTER_IDENT"], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
      // `runCapture` reports a spawn failure or a GIT_TIMEOUT_MS kill as -1,
      // which says nothing about the repo's identity — init() draws the same
      // line. Latching disabledReason on one slow `git var` would stop this
      // instance committing (and, but for pullNow's exemption, fetching) for
      // the rest of the daemon's life.
      if (ident.exitCode === -1) {
        if (lastLoggedCommitError !== "git-unavailable") {
          deps.log.warn({ stderr: ident.stderr }, `${label}: could not run git to resolve a committer identity (is it on PATH?); skipping cycle`);
          lastLoggedCommitError = "git-unavailable";
        }
        return { committed: false, sha: null, paths: [], reason, skipped: "git-unavailable" };
      }
      if (ident.exitCode !== 0 || !ident.stdout.trim()) {
        disabledReason = "no-git-identity";
        if (lastLoggedCommitError !== "no-git-identity") {
          deps.log.warn(`${label}: git cannot resolve a committer identity; run \`git config --global user.name\` and \`git config --global user.email\`; snapshots inert`);
          lastLoggedCommitError = "no-git-identity";
        }
        return { committed: false, sha: null, paths: [], reason, skipped: "no-git-identity" };
      }
    }

    if (willAutoCommit) {
      // `plan.autoPaths` describes what the STATUS SNAPSHOT at the top of
      // this run looked like — a purely descriptive record of intent. The
      // exclude pathspec built from `plan.excludedZones` (identical on both
      // the add and the commit below) is what's actually AUTHORITATIVE:
      // whatever changed on disk between the status read and this add/commit
      // pair is governed by the live pathspec, not by the stale path list.
      const excludeArgs = plan.excludedZones.map((zone) => `:(exclude)${zone}`);
      // A scoped spec names each path; one inside a claimed zone would sit in
      // the pathspec beside its own exclude, so it is dropped here instead.
      // Its add then carries no excludes: given an exclude outside the named
      // files' folders, git add silently skips an untracked file in a new
      // folder (git 2.54), and the commit that names it fails. The commit
      // still carries them.
      const outsideClaims = (path: string) => !plan.excludedZones.some((zone) => isUnderZone(path, zone));
      const autoArgs = stageScope ? scopeArgs.filter(outsideClaims) : scopeArgs;
      const autoAddArgs = stageScope ? addScopeArgs.filter(outsideClaims) : addScopeArgs;
      if (!(await mayWrite(autoArgs, rawEntries))) return { committed: false, sha: null, paths: [], reason, skipped: "pull-only" };
      const addResult = autoAddArgs.length > 0
        ? await deps.exec(["git", "add", "-A", "--", ...(stageScope ? literal(autoAddArgs) : [...autoAddArgs, ...excludeArgs])], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" })
        : { exitCode: 0, stderr: "" };
      if (addResult.exitCode !== 0) {
        const addSkipped: SkipReason = addResult.stderr.toLowerCase().includes("index.lock") ? "index-locked" : "add-failed";
        if (addResult.stderr !== lastLoggedAddError) {
          deps.log.warn({ stderr: addResult.stderr }, `${label}: git add failed; skipping cycle`);
          lastLoggedAddError = addResult.stderr;
        }
        if (pushPending) schedulePush();
        return { committed: false, sha: null, paths: [], reason, skipped: addSkipped };
      }
      lastLoggedAddError = null;

      // The same exclude pathspec rides the commit too, not just the add:
      // `git add -A -- . :(exclude)Z` only governs what THIS add stages —
      // a plain `git commit` afterward commits the WHOLE index regardless,
      // so content the user (or a stray earlier `git add`) staged inside a
      // claimed zone would ship under the daemon's message. Restricting the
      // commit to its explicit pathspec makes it self-contained: only matched
      // paths are committed, whatever sits staged for the zone is left
      // exactly as it was.
      //
      // `-c commit.gpgsign=false`: a global signing config with an unusable
      // key fails every snapshot commit outright (exit 128), and nothing
      // about an unattended backup commit needs a signature. (Git identity
      // is confirmed once, above, before either commit site runs.)
      const message = reason === "manual" ? plan.message!.replace(/^snapshot:/, "snapshot (manual):") : plan.message!;
      if (!(await mayWrite(autoArgs, rawEntries))) return { committed: false, sha: null, paths: [], reason, skipped: "pull-only" };
      const autoPathspec = [...(stageScope ? literal(autoArgs) : autoArgs), ...excludeArgs];
      const commitResult = (await signedCommit(message, autoPathspec)) ?? await deps.exec(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message, "--", ...autoPathspec], {
        cwd: deps.repoDir,
        timeoutMs: GIT_TIMEOUT_MS,
        stderr: "pipe",
      });
      if (commitResult.exitCode === 0) {
        sha = await getHeadSha();
        committed = true;
        lastCommit = { sha, message, at: deps.now() };
        lastCommitError = null;
        lastLoggedCommitError = null;
        deps.log.info({ sha, paths: plan.autoPaths.length, reason }, `${label}: committed`);
        deps.broadcast(`${spec.eventPrefix}:snapshot`, { sha, paths: plan.autoPaths, reason });
      } else if ("held" in commitResult && commitResult.held) {
        lastCommitError = null;
      } else {
        lastCommitError = commitResult.stderr;
        if (commitResult.stderr !== lastLoggedCommitError) {
          deps.log.warn({ stderr: commitResult.stderr }, `${label}: commit failed`);
          lastLoggedCommitError = commitResult.stderr;
        }
      }
    }

    if (willJanitorCommit) {
      for (const jz of plan.janitorZones) {
        const inZone = (path: string) => jz.zone.endsWith("/") ? path.startsWith(jz.zone) : path === jz.zone;
        const commitPaths = stageScope ? scopeArgs.filter(inZone) : [jz.zone];
        const addPaths = stageScope ? addScopeArgs.filter(inZone) : [jz.zone];
        if (commitPaths.length === 0) continue;
        const dirtyHours = Math.floor((deps.now() - jz.dirtySinceMs) / (60 * 60 * 1000));
        const message = `snapshot (janitor): ${jz.zone} dirty >${dirtyHours}h, owner ${jz.owner}`;
        if (spec.janitorSavesOnly?.(jz.zone, jz.owner)) {
          await saveZoneLocally(jz, commitPaths, message, stageScope !== undefined);
          continue;
        }
        if (!(await mayWrite(commitPaths, rawEntries))) continue;
        const addResult = addPaths.length > 0
          ? await deps.exec(["git", "add", "-A", "--", ...(stageScope ? literal(addPaths) : addPaths)], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" })
          : { exitCode: 0, stderr: "" };
        if (addResult.exitCode !== 0) {
          deps.log.warn({ stderr: addResult.stderr, zone: jz.zone }, `${label}: janitor add failed; skipping this zone this cycle`);
          continue;
        }
        // Same self-contained-commit and unsigned-commit reasoning as the auto commit above.
        if (!(await mayWrite(commitPaths, rawEntries))) continue;
        const janitorPathspec = stageScope ? literal(commitPaths) : commitPaths;
        const commitResult = (await signedCommit(message, janitorPathspec)) ?? await deps.exec(["git", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message, "--", ...janitorPathspec], {
          cwd: deps.repoDir,
          timeoutMs: GIT_TIMEOUT_MS,
          stderr: "pipe",
        });
        if (commitResult.exitCode === 0) {
          sha = await getHeadSha();
          committed = true;
          lastCommit = { sha, message, at: deps.now() };
          lastCommitError = null;
          lastLoggedCommitError = null;
          deps.log.info({ sha, paths: commitPaths.length, reason }, `${label}: committed`);
          deps.broadcast(`${spec.eventPrefix}:snapshot`, { sha, paths: commitPaths, reason });
        } else if ("held" in commitResult && commitResult.held) {
          lastCommitError = null;
        } else {
          lastCommitError = commitResult.stderr;
          if (commitResult.stderr !== lastLoggedCommitError) {
            deps.log.warn({ stderr: commitResult.stderr, zone: jz.zone }, `${label}: janitor commit failed`);
            lastLoggedCommitError = commitResult.stderr;
          }
        }
      }
    }

    // A failed status reads as a clean tree, which would drop every saved copy.
    if (spec.janitorSavesOnly && (reason === "janitor" || reason === "manual") && statusResult.exitCode === 0) await dropCleanSavedZones(rawEntries);

    if (committed || pushPending) {
      schedulePush();
    } else if (reason !== "watch" && (await originRemote(deps.exec, deps.repoDir)) === "origin" && (await unpushedAgainstOrigin(deps.exec, deps.repoDir))) {
      // The only path that notices a remote attached by hand after commits
      // already existed. Excluded from the watch debounce (and only there):
      // these five git spawns would otherwise run on every no-op fs cycle, to
      // detect a state that only ever changes by hand. `rt home snapshot` is
      // the affordance a user reaches for right after attaching a remote, so
      // "manual" must reach this even with nothing to commit.
      schedulePush();
    }

    if (!committed && plan.autoPaths.length === 0 && plan.janitorZones.length === 0) {
      return { committed: false, sha: null, paths: [], reason, skipped: "no-changes" };
    }
    return { committed, sha, paths: plan.autoPaths, reason };
  }

  /**
   * Saves a save-only zone's dirty content as a commit under its local ref,
   * written through a throwaway index so the working tree and the real index
   * stay as the owner left them. One ref per zone, moved in place onto a
   * commit whose parent is HEAD, so it never grows a chain. The author date
   * is when the zone was first seen dirty, which the setup row reads.
   */
  async function saveZoneLocally(jz: JanitorZone, paths: string[], message: string, literalPaths: boolean): Promise<void> {
    const ref = janitorRefFor(jz.zone);
    const tmp = mkdtempSync(join(tmpdir(), "rt-janitor-index-"));
    const env = { ...childEnv(), GIT_INDEX_FILE: join(tmp, "index") } as Record<string, string>;
    const git = (args: string[], extraEnv: Record<string, string> = {}) =>
      deps.exec(["git", ...args], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe", env: { ...env, ...extraEnv } });
    const spell = (list: string[]) => (literalPaths ? literal(list) : list);
    const failed = (step: string, result: RunResult): void => {
      deps.log.warn({ stderr: result.stderr, zone: jz.zone, ref }, `${label}: janitor ${step} failed; the zone stays unsaved this cycle`);
    };
    try {
      const read = await git(["read-tree", "HEAD"]);
      if (read.exitCode !== 0) return failed("read-tree", read);
      // `git add` refuses a path that is neither on disk nor in the index (added, then deleted), so a gone path is removed instead.
      const onDisk = paths.filter((path) => pathOnDisk(join(deps.repoDir, path)));
      const gone = paths.filter((path) => !onDisk.includes(path));
      if (onDisk.length > 0) {
        const add = await git(["add", "-A", "--", ...spell(onDisk)]);
        if (add.exitCode !== 0) return failed("add", add);
      }
      if (gone.length > 0) {
        const rm = await git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...spell(gone)]);
        if (rm.exitCode !== 0) return failed("rm", rm);
      }
      const written = await git(["write-tree"]);
      const tree = written.stdout.trim();
      if (written.exitCode !== 0 || tree === "") return failed("write-tree", written);
      const saved = await git(["rev-parse", "--verify", "-q", `${ref}^{tree}`]);
      if (saved.exitCode === 0 && saved.stdout.trim() === tree) return;
      const commit = await git(["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", "HEAD", "-m", message], {
        GIT_AUTHOR_DATE: `@${Math.floor(jz.dirtySinceMs / 1000)} +0000`,
      });
      const sha = commit.stdout.trim();
      if (commit.exitCode !== 0 || sha === "") return failed("commit-tree", commit);
      const update = await git(["update-ref", ref, sha]);
      if (update.exitCode !== 0) return failed("update-ref", update);
      deps.log.warn({ zone: jz.zone, ref, sha }, `${label}: ${jz.zone} stayed dirty past the janitor threshold; saved a copy to ${ref} on this Mac and published nothing`);
      deps.broadcast(`${spec.eventPrefix}:janitor-saved`, { zone: jz.zone, ref, sha, paths });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** A saved zone that is clean again was published or thrown away, so its copy has nothing left to keep. */
  async function dropCleanSavedZones(entries: StatusEntry[]): Promise<void> {
    const listed = await deps.exec(["git", "for-each-ref", "--format=%(refname)", JANITOR_REF_PREFIX], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
    if (listed.exitCode !== 0) {
      deps.log.warn({ stderr: listed.stderr }, `${label}: could not list the janitor's saved zones`);
      return;
    }
    for (const ref of listed.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "")) {
      const zone = zoneOfJanitorRef(ref);
      if (zone === null) continue;
      if (entries.some((entry) => entryInZone(entry, zone))) continue;
      const dropped = await deps.exec(["git", "update-ref", "-d", ref], { cwd: deps.repoDir, timeoutMs: GIT_TIMEOUT_MS, stderr: "pipe" });
      if (dropped.exitCode === 0) deps.log.info({ zone, ref }, `${label}: ${zone} is clean again; dropped its saved copy`);
      else deps.log.warn({ stderr: dropped.stderr, zone, ref }, `${label}: could not drop a clean zone's saved copy`);
    }
  }

  async function runNow(reason: SnapshotReason): Promise<SnapshotResult> {
    await readyPromise;
    if (disabledReason) {
      return { committed: false, sha: null, paths: [], reason, skipped: disabledReason };
    }
    if (runInFlight) return runInFlight;
    const p = withGitLock(async () => {
      const result = await doRun(reason);
      await refreshPending();
      notifyIfChanged();
      return result;
    });
    runInFlight = p;
    try {
      return await p;
    } finally {
      runInFlight = null;
    }
  }

  let pending: PendingEntry[] | undefined;
  let lastFingerprint: string | null = null;

  function fingerprint(): string {
    return JSON.stringify([lastCommit?.sha ?? null, pushPending, lastPushAt, lastPushError, lastCommitError, lastPullError, conflicted, layoutHold, pending]);
  }

  function notifyIfChanged(): void {
    const next = fingerprint();
    if (next === lastFingerprint) return;
    lastFingerprint = next;
    try {
      rawDeps.onUpdated?.();
    } catch (err) {
      deps.log.warn({ err }, `${label}: an update listener threw`);
    }
  }
  let lastLoggedPendingError: string | null = null;

  /** True when the list changed. A failed read keeps the previous list. */
  async function refreshPending(): Promise<boolean> {
    if (!spec.pendingOf) return false;
    try {
      const packZones = spec.janitorSavesOnly
        ? Object.entries(readClaims().zones).filter(([zone, claim]) => spec.janitorSavesOnly!(zone, claim.owner)).map(([zone]) => zone)
        : [];
      const next = await spec.pendingOf(deps.exec, { unowned: [...unownedDirty], heldBack: [...heldBack], packZones });
      lastLoggedPendingError = null;
      const changed = JSON.stringify(next) !== JSON.stringify(pending);
      pending = next;
      return changed;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== lastLoggedPendingError) {
        deps.log.warn({ err }, `${label}: could not read waiting changes; keeping the last list`);
        lastLoggedPendingError = message;
      }
      return false;
    }
  }

  /** Count pushes git accepted and push errors, so a push-now round reads only its own outcome. */
  let pushesLanded = 0;
  let pushErrors = 0;
  let noRemote = false;
  let pushNowInFlight: Promise<PushNowResult> | null = null;
  /** Set once the in-flight round's commit cycle is done: a caller after that holds changes the round did not take. */
  let pushNowPastCommit = false;
  let pushNowTrailing: Promise<PushNowResult> | null = null;

  function startPushNow(): Promise<PushNowResult> {
    pushNowPastCommit = false;
    const p = doPushNow().finally(() => { if (pushNowInFlight === p) pushNowInFlight = null; });
    pushNowInFlight = p;
    return p;
  }

  function pushNow(): Promise<PushNowResult> {
    if (pushNowInFlight === null) return startPushNow();
    if (!pushNowPastCommit) return pushNowInFlight;
    pushNowTrailing ??= pushNowInFlight.catch(() => undefined).then(() => {
      pushNowTrailing = null;
      return startPushNow();
    });
    return pushNowTrailing;
  }

  async function doPushNow(): Promise<PushNowResult> {
    // A round already running may have read status before the caller's save.
    if (runInFlight) await runInFlight.catch(() => {});
    const run = await runNow("manual");
    pushNowPastCommit = true;
    const committed = run.committed;
    if (run.skipped && PUSH_BARRING_SKIPS.has(run.skipped)) return { committed, pushed: false, error: null, skipped: run.skipped };
    if (conflicted) return { committed, pushed: false, error: null, skipped: "conflict" };
    if (layoutHold) return { committed, pushed: false, error: null, skipped: "layout-hold" };
    if (pushTimer) { deps.clearTimeout(pushTimer); pushTimer = null; }
    if (pushRetryTimer) { deps.clearTimeout(pushRetryTimer); pushRetryTimer = null; }
    pushRetryAttempt = 0;
    // A timed push already running captured an older HEAD: let it finish, then push this round's commit.
    if (pushInFlight) await pushInFlight.catch(() => {});
    const landedBefore = pushesLanded;
    const errorsBefore = pushErrors;
    noRemote = false;
    await doPush();
    if (pushesLanded > landedBefore) return { committed, pushed: true, error: null, skipped: null };
    if (pushErrors > errorsBefore) return { committed, pushed: false, error: lastPushError, skipped: null };
    const skipped = conflicted ? "conflict" : layoutHold ? "layout-hold" : noRemote ? "no-remote" : "deferred";
    return { committed, pushed: false, error: null, skipped };
  }

  function status(): SnapshotStatus {
    // Before the first read lands the working-role roots are all there is, and they can be self-granted: report pull-only.
    const current = spec.readAuthorization ? (lastAuthorization ?? { ...staticAuthorization(), pullOnly: true }) : staticAuthorization();
    reportUnowned(observedEntries, current.scope);
    let claimedZones: string[] = [];
    let ownersError: string | null = null;
    try {
      claimedZones = Object.keys(readClaims().zones);
    } catch (err) {
      ownersError = err instanceof Error ? err.message : String(err);
    }
    // `rt home snapshot --status` calls straight through to this — a
    // settings-store read failure here must degrade to the last value this
    // module actually observed, not throw a raw stack trace at the CLI.
    try {
      lastKnownEnabled = deps.readSettings().enabled !== false;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message !== lastLoggedSettingsError) {
        deps.log.warn({ err }, `${label}: failed to read settings in status(); using the last-known value`);
        lastLoggedSettingsError = message;
      }
    }
    return {
      id: spec.id,
      enabled: lastKnownEnabled,
      watching: watcher !== null,
      repoDir: deps.repoDir,
      lastRunAt,
      lastCommit,
      lastCommitError,
      pushPending,
      lastPushAt,
      lastPushError,
      lastPullAt,
      lastPullError,
      lastPullSkipped,
      layoutHold,
      conflicted,
      pullOnly: current.pullOnly,
      unownedDirty: [...unownedDirty],
      heldBack: [...heldBack],
      pullBlockedBy: [...pullBlockedBy],
      claimedZones,
      firstSeenDirty: { ...firstSeenDirty },
      ...(pending !== undefined ? { pending: [...pending] } : {}),
      ownersError,
      ...(spec.signing ? { pushWaitsOn: [...new Set([...commitHeld, ...resignHeld])].sort(), restoreStopped } : {}),
    };
  }

  /** Loops because a settling run can start the push it scheduled, and a push can drain a deferred converge. */
  async function settled(): Promise<void> {
    for (;;) {
      const lock = gitLock;
      const busy = [runInFlight, pullInFlight, pushInFlight, hookInFlight].filter((p) => p !== null);
      await Promise.allSettled([lock, ...busy]);
      if (lock === gitLock && runInFlight === null && pullInFlight === null && pushInFlight === null && hookInFlight === null) return;
    }
  }

  function stop(): void {
    stopped = true;
    if (watcher) { try { watcher.close(); } catch { /* already closed */ } }
    watcher = null;
    if (debounceTimer) deps.clearTimeout(debounceTimer);
    if (pushTimer) deps.clearTimeout(pushTimer);
    if (pushRetryTimer) deps.clearTimeout(pushRetryTimer);
    if (janitorTimer) deps.clearTimeout(janitorTimer);
    if (pullTimer) deps.clearTimeout(pullTimer);
    if (gitProbeRetryTimer) deps.clearTimeout(gitProbeRetryTimer);
  }

  void readyPromise.then(() => { lastFingerprint = fingerprint(); });

  return { stop, runNow, pushNow, pullNow, status, settled, locked: withGitLock, ready: readyPromise };
}
