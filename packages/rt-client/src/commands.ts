/**
 * The typed command catalog for the rt daemon: one entry per command name,
 * pairing its payload shape with its response data shape. `client.ts` builds
 * its functions against this map so a new command only needs an entry here
 * plus one function, never a change to the transport itself.
 */
import type { OpenResult, SealBinding, SealFields, SealResult } from "./sealed-text.ts";
import type { SupportHostView, SupportPart, SupportSent } from "./support.ts";
import type { EvidenceAddress, EvidenceImageKey, EvidenceTextKey } from "./evidence.ts";
import type { ApprovalRuleLite, PullRequest, MRDetail, MergeQueueStatus, Pipeline, PipelineJob } from "@mattstack/glance";
import type { z } from "zod";
import type * as S from "./command-schemas.ts";

export type Discussion = MRDetail["discussions"][number];

/** What a caller declares it needs, so the daemon can size the sync to cover it. */
export interface DemandDecl {
  client: string;
  authors: string[];
  /** Codeowner sections this client needs covered (spec: second demand axis). */
  codeownerSections?: string[];
  declaredAt: number;
}

export interface ProjectMRsScope {
  authors: string[];
  windowDays: number;
  uncovered: string[];
  /** Effective synced section union; absent from a pre-sections daemon. */
  sections?: string[];
  /** Demanded sections not yet swept for this client. */
  uncoveredSections?: string[];
  /** Section headers in the default-branch CODEOWNERS at the last deep or
      backfill. `[]` when the project has none. Absent from a pre-knownSections
      daemon or before the first sweep that demanded a section. */
  knownSections?: string[];
}

/** Classified cause of a repo's failing project sync (lib/daemon/project-sync-health.ts). */
export type ProjectSyncErrorKind = "rate-limited" | "auth" | "server-error" | "timeout" | "other";

/** A repo's current unbroken run of failed project syncs. */
export interface ProjectSyncError {
  /** First failure of the run; later failures leave it alone. */
  since: number;
  lastAt: number;
  kind: ProjectSyncErrorKind;
  /** Raw error text, capped at 200 chars. */
  message: string;
}

export interface ProjectMRsData {
  mrs: Record<string, { pr: PullRequest; fetchedAt: number; codeownerSections?: string[] }>;
  listSyncedAt: number;
  source: "poll" | "events" | "mutation";
  syncedAt: number;
  scope?: ProjectMRsScope;
  /** Present while this repo's most recent project sync failed. */
  syncError?: ProjectSyncError;
}

export interface DiscussionsData {
  discussions: Discussion[];
  fetchedAt: number;
  stale?: boolean;
}

export interface MrByBranchEntry {
  pr: PullRequest;
  source: "store" | "forge";
}

export interface MrByBranchData {
  byBranch: Record<string, MrByBranchEntry | null>;
  syncedAt: number;
}

export type MrListState = "opened" | "merged" | "closed" | "all";

/** One MR as GitLab's REST listing returns it, with no pipeline: that listing carries none. */
export interface MrTargetSummary {
  iid: number;
  title: string;
  state: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  author: string | null;
  webUrl: string | null;
  detailedMergeStatus: string | null;
  mergedAt: string | null;
}

/** Read live from GitLab across every author, never from the open-MR cache. */
export interface MrByTargetData {
  mrs: MrTargetSummary[];
}

/** A follow-up write GitHub's create needed that did not apply; the PR exists without it. */
export interface MrCreateFailedStep {
  step: "reviewers" | "assignees" | "labels";
  message: string;
}

/** One MR fetched from GitLab on demand: any author, any state. Never from the open-MR cache. */
export interface MrGetData {
  mr: PullRequest;
  fetchedAt: number;
}

export interface MrListLiveFilters {
  /** A username, or "me" for the token's own user. */
  author?: string;
  sourceBranch?: string;
  targetBranch?: string;
  state?: MrListState;
  /** Matched by GitLab against title and description. */
  search?: string;
  limit?: number;
}

export interface ProjectLabel { name: string; description: string | null; color: string | null }
/** `body` is parsed JSON, or raw text when GitLab did not answer JSON or the body was cut at the size cap. */
export interface ForgeGetData { status: number; body: unknown; truncated: boolean; nextPage: number | null; totalPages: number | null }
/** One file of an MR or PR's diff, the same shape whichever forge it came from. */
export interface ForgeFileDiff {
  oldPath: string;
  newPath: string;
  renamed: boolean;
  newFile: boolean;
  deletedFile: boolean;
  /** No text diff: GitLab's "Binary files ... differ". */
  binary: boolean;
  /** The forge holds the diff back: GitLab's too_large or collapsed, or a GitHub file with no patch. */
  tooLarge: boolean;
  /** The file's unified hunks with no file headers; null when binary or too large. */
  diff: string | null;
  /** The file in the MR's diff on the forge. */
  webUrl: string | null;
}
/** `file` is null when the listing did not reach that path; `truncated` says a
    page or byte cap stopped the listing first, so null need not mean the diff
    leaves the path alone. */
export interface ForgeFileDiffData { forge: "gitlab" | "github"; headSha: string; truncated: boolean; file: ForgeFileDiff | null }
export type DescribeAttachment = { path: string; name: string };
export type DescribeWithAttachmentsResult =
  | { outcome: "refused"; refused: Array<{ path: string; error: string }> }
  | { outcome: "ran"; written: boolean; urls: Record<string, string>; ghError?: string; uploadRejected?: boolean; readBackError?: string };
export interface PipelineListRow { id: number; status: string; ref: string | null; sha: string | null; source: string | null; webUrl: string | null; createdAt: string | null }

/** A null entry means GitLab has no open MR with that source branch. */
export interface MrLiveByBranchData {
  byBranch: Record<string, PullRequest | null>;
}

/** `truncated` is true when GitLab held more rows than the limit returned. */
export interface MrListLiveData {
  mrs: MrTargetSummary[];
  truncated: boolean;
}

export type BranchEnrichment = z.infer<typeof S.BranchEnrichmentSchema>;

/** Forges the daemon can hold a token for. */
export type ForgeSlug = "gitlab" | "github";

export interface ForgeTokenData {
  token: string;
}

/** Mirrors lib/daemon/events-bus.ts's BusEvent (RT-44): rt-client cannot import daemon internals. */
export type EventsBusEvent = z.infer<typeof S.EventsBusEventSchema>;

/**
 * Duplicated shape on purpose, same reasoning as EventsBusEvent above:
 * these mirror lib/daemon/gates-store.ts's types, which rt-client cannot
 * import. gates-store.ts imports them back FROM this package (Commands
 * already flows daemon -> rt-client, e.g. handlers/events.ts), so this is
 * the single source of truth for the wire shape.
 */
/** The `by` value a pane spells when it answers its own gate: the only
    value gates-store.ts's release tracking (CAS winner or loser) reacts to. */
export const GATE_BY_PANE = "pane";

export type GateStatus = "open" | "answered" | "parked" | "closed";
export type ExecutorState = z.infer<typeof S.ExecutorStateSchema>;
export type GateOption = string | { value: string; label: string; recommended?: boolean; description?: string };
export interface GateOrigin {
  paneId?: string;
  tabId?: string;
  runId?: string;
  worktree?: string;
  surface?: string;
  /** `kit` is set only by gate:ask; gate:open refuses it from a caller. */
  presentation?: "form" | "wait" | "kit";
}
/** `context` is per-question material (what this one choice turns on);
    the gate-level `context` on the open/ask payload is the whole ask's. */
/** `writeIn: true` lets this question be answered `{ writeIn }`, the
    human's own words, instead of one of its options. */
/** A `slack-open` gate's one question as stored, for the asking pane to show with AskUserQuestion word for word. */
export type SlackOpenForm = { label: string; options: { value: string; label: string }[] };
export interface GateQuestion { id: string; label: string; multi: boolean; options: GateOption[]; context?: string; writeIn?: true }
export type GateWriteIn = { writeIn: string };
/** Implementations live in gate-options.ts (the browser-safe ./gate
    subpath); re-exported here so existing commands.ts/index.ts consumers
    are unaffected. */
export { gateOptionValue, gateOptionLabel } from "./gate-options.ts";
/** `session` is the answering surface's own session id, recorded so the
    push facility can tell a self-answer from a remote one and skip the
    doorbell it would otherwise send back to the writer. Optional: a caller
    that supplies none (the board status-bin answers `by: "pane"` with no
    session) still matches self by `by === GATE_BY_PANE`.

    `overridden`: the answer went past the herd-owner guard. The console
    sets it on every answer it sends; it says nothing about whether the
    answer matched the recommended option. */
export interface GateAnswer { answers: Record<string, string | string[] | { value: string | string[]; note?: string; text?: string; texts?: Record<string, string> } | GateWriteIn>; by: string; answeredAt: number; overridden?: boolean; session?: string }
export interface GateRow {
  id: string; subject: string; kind: string;
  questions: GateQuestion[]; meta: Record<string, unknown> | null;
  context?: string | null;
  origin?: GateOrigin | null;
  status: GateStatus; answer: GateAnswer | null;
  openedAt: number; parkedAt: number | null; closedAt: number | null;
  /** "resolved" is stamped only by the reconciler's auto-recovery close
      (a blocked/gone pane came back); every other closer uses one of the
      other three. */
  closedReason: "abandoned" | "superseded" | "pruned" | "resolved" | null;
  /** Set only when `closedReason` is "superseded": the id of the gate that superseded this one. */
  supersededBy: string | null;
  agent: string | null; pane: string | null;
  nudge: { session: string } | null;
  delivery: { outcome: "delivered" | "dead-pane" | "confirmed" | "stuck"; at: number } | null;
  released: boolean;
  /** Set once the nudged pane has provably read the answer: it self-answered
      or lost the CAS to one (both stamped in the answer's own transaction),
      or a later `markConsumed` call recorded that it acted on a push
      (`rt herd answer` and `rt gate wait`, each on the nudged session's own
      read). `null` until then, so a sweep can tell an answered-but-unread row
      from a settled one. Every nudge-bearing subject has a stamping read;
      a gate with no nudge never carries one, having no pane to read it. */
  consumedAt: number | null;
  owner: string | null;
  escalatedAt: number | null;
  /** Set by answer-time execution handling: an answered gate whose executor
      couldn't be resumed. Cleared (absent) once resumption succeeds. */
  execution?: "unassigned";
  /** Stamped by the reconciler sweep for open/parked rows only. */
  executor?: ExecutorState;
}

export interface GateSubscription {
  id: string;
  subjectPrefix: string;
  session: string;
  createdAt: number;
  lastDelivery: { outcome: "delivered" | "failed"; at: number } | null;
  dead: boolean;
  scope: "prefix" | "owner";
  ownerRef: string | null;
}

export interface HerdInfo { id: string; repo: string; room: string; workspace: string; shepherdSession: string; shepherdHandle: string; shepherdName: string; herdrSocket: string | null; hidden: boolean; status: "active" | "wrapped"; createdAt: number; wrappedAt: number | null }
/** A herd row as `herd:list` reports it: the registry row plus how many jobs hang off it. */
export interface HerdListRow extends HerdInfo { jobs: number }
/** One herd as `herd:roster` reports it: who is in its chat, read from the registry alone with no pane or socket probes, so a page load can afford it. Wrapped herds are included. */
export interface HerdRosterRow {
  id: string; name: string; room: string; status: "active" | "wrapped";
  shepherdHandle: string; shepherdName: string;
  workers: Array<{ job: string; handle: string; name: string }>;
}
export type HerdBudget = { used: number; cap: number; spent: boolean };
export interface HerdJobBudgets {
  respawns: HerdBudget; blockedNotices: HerdBudget; unmergedReports: HerdBudget;
  nudges: Record<string, HerdBudget>; reviewerRounds: Record<string, HerdBudget>;
}
export type HerdDiagnoseVerdict = "no-pane" | "gone" | "dead" | "at-gate" | "parked-modal" | "needs-human" | "working" | "rate-limited" | "login-expired" | "idle";
export interface HerdLaneRow {
  job: string; worktree: string; branch: string | null; base: string; commits: number;
  drift: { files: Array<{ path: string; added: number; removed: number }>; filesChanged: number; insertions: number; deletions: number };
  collidesWith: Array<{ job: string; files: string[] }>;
  merge: { forge: "github" | "gitlab" | null; state: "open" | "merged" | "closed" | "none" | "unknown"; url: string | null; number: number | null; mergedAt: string | null; error?: string };
  unmergedReports: HerdBudget;
}
export interface HerdJobInfo { herd: string; name: string; worktree: string; branch: string | null; tree: string | null; pane: string | null; agentSession: string | null; agentId: string | null; handle: string; handleName: string; status: "spawning" | "active" | "at-gate" | "at-milestone" | "done" | "closed" | "crashed" | "stuck-at-modal"; disposable: boolean; model: string | null; effort: string | null; account: string | null; lastGate: string | null; lastReport: number | null; createdAt: number; updatedAt: number }
/** `lastGateStatus`/`lastGateDelivery` come from the job's `lastGate` row: a TERMINAL gate (answered or closed) whose delivery is `dead-pane` is the "worker not woken" case the shepherd must act on. `lastGateConsumed` is `null` when there is nothing to consume (no last gate, not answered, or not nudged), and otherwise reports whether the nudged pane has read its answer. */
export interface HerdStatusData {
  herd: HerdInfo;
  jobs: Array<HerdJobInfo & { openGate: string | null; paneStatus: string | null; /** The worker session behind this job's pane is gone while the job still reads in-flight: herdr lists the pane but no claude is on it. Null when herdr does not list the pane at all (it closed, or herdr is unreachable), which proves nothing either way. */ sessionDead: boolean | null; lastGateStatus: GateStatus | null; lastGateDelivery: "delivered" | "dead-pane" | "confirmed" | "stuck" | null; lastGateConsumed: boolean | null; /** The daemon watchdog's escalation ladder for this job: strikes so far and when it last acted. Absent when the job is not on the ladder (healthy, or no watchdog wired). */ watchdog?: { strikes: number; lastPokeAt: number | null } }>;
  unread: number;
  lifecycleConnected: boolean;
  hiddenUp: boolean | null;
  /** The shepherd session's own `herd:<id>/` subscription row, or null when none is live. */
  subscription: { id: string; dead: boolean; lastDelivery: GateSubscription["lastDelivery"] } | null;
  /** Whether the shepherd session's own inbox socket is reachable right now, probed fresh on every status call -- honest liveness, not the subscription row's bookkeeping. */
  push: { state: "reachable" | "unreachable"; lastDelivery: GateSubscription["lastDelivery"] };
}

/**
 * Duplicated shape on purpose, same reasoning as EventsBusEvent above:
 * these mirror lib/state/chat-store.ts's types, which rt-client cannot
 * import (it's outside lib/state/ and outside this package entirely).
 */
export type WakeMode = "mention" | "all" | "none";

export type SlackItemKind = "message" | "operator-slack" | "check-in" | "close-request" | "closed" | "resumed";

export interface SlackItem {
  id: number;
  conversationId: number;
  kind: SlackItemKind;
  fromHandle: string | null;
  text: string;
  createdAt: number;
  deliveredAt: number | null;
}

export interface ChatMember {
  room: string;
  handle: string;
  name: string;
  joinedAt: number;
  lastReadId: number;
  wakeOn: WakeMode;
  cwd?: string;
  pane?: string;
  /** Presence-joined by chat:who's handler — the only place this type is ever returned, and it always attaches one. */
  status: BuddyStatus;
}

export interface ChatMessage {
  id: number;
  room: string;
  handle: string;
  name: string;
  body: string;
  mentions: string[];
  /** Parallel to `mentions`: the display name each mentioned id had at post time. */
  mentionNames: string[];
  replyTo?: number;
  postedAt: number;
  quiet?: boolean;
}

/** `claimed` is the only outcome that woke anyone; `previousHolder` marks a takeover of an expired claim. */
export type ChatClaimOutcome =
  | { outcome: "claimed"; author: string; authorName: string; room: string; previousHolder?: string; previousHolderName?: string }
  | { outcome: "held"; author: string; authorName: string; room: string }
  | { outcome: "lost"; holder: string; holderName: string; claimedAt: number; expiresAt: number };

export interface RoomSummary {
  room: string;
  memberCount: number;
  unread: number;
  mentions: number;
  lastPostedAt?: number;
  /** Set only by chat:rooms's left join against chat_dms. */
  kind?: "dm";
  participants?: { a: string; b: string; aName: string; bName: string };
  /** Set only by chat:rooms's left join against chat_room_defaults; undefined for a room never stamped a default (every DM room included). */
  defaultWake?: WakeMode;
  /** Set only when chat:rooms was asked for archived rooms; absent on an open room. */
  archivedAt?: number;
}

/**
 * Duplicated shape on purpose, same reasoning as ChatMember/ChatMessage
 * above: mirrors lib/state/presence-store.ts's types, which rt-client
 * cannot import.
 */
export type BuddyStatus = "live" | "idle" | "offline";

export interface PresenceRow {
  sessionId: string;
  handle: string;
  baseHandle: string;
  name: string;
  cwd?: string;
  repo?: string;
  branch?: string;
  pane?: string;
  statusText?: string;
  signedInAt: number;
  lastSeenAt: number;
  signedOutAt?: number;
}

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

/** Duplicated shape on purpose (see EventsBusEvent above): mirrors the daemon's pane row, which rt-client cannot import. */
export interface ChatPane {
  paneId: string;
  workspace: string;
  /** herdr's tab label; unset when the snapshot has no row for the pane's tab */
  tab?: string;
  title?: string;
  cwd?: string;
  repo?: string;
  branch?: string;
  agentStatus: AgentStatus;
  sessionId?: string;
  presence?: { handle: string; name: string; status: BuddyStatus; rooms: string[] };
  /** herdr's per-pane focus flag; false when herdr itself is backgrounded */
  focused?: boolean;
  /** The `rt agent` record that launched this pane; absent for a hand-started agent. */
  agent?: ChatPaneAgent;
  herd?: ChatPaneHerd;
  /** The open gate this pane is waiting on. */
  gate?: ChatPaneGate;
}

export interface ChatPaneAgent { id: string; provider: string; caller?: string; label?: string; model?: string; effort?: string; account?: string; startedAt: number }
/** `job` is the herd job's name slug; the herd store keeps no job number or title. */
export interface ChatPaneHerd { herdId: string; job: string }
export interface ChatPaneGate { id: string; question: string }

export interface PaneAccount { slot: number; email: string; alias?: string; headroom?: string }
export interface PaneDirectory { path: string; repo: string; branch?: string }
export interface InviteResult { paneId: string; delivered: "accepted" | "queued" | "refused"; reason?: string }

/** Duplicated shape on purpose: mirrors lib/daemon/inject.ts's InjectResult. */
export type PaneDelivery = "accepted" | "queued" | "refused";
/** `continuation` is present only when the daemon scheduled a second line for after the target's current turn. */
export interface PaneSendResult { paneId: string; delivered: PaneDelivery; reason?: string; continuation?: { delivered: "deferred" } }
/** `attendTab` is set only for a `bg:` ref: focus for a background pane IS
    the attend flow (a visible tab running a terminal attach), and this is
    that tab's id. */
export interface PaneFocusResult { paneId: string; focused: boolean; attendTab?: string }

export type Attention = z.infer<typeof S.AttentionSchema>;

export type RunSummary = z.infer<typeof S.RunSummarySchema>;
export type RunOutcome = z.infer<typeof S.RunOutcomeSchema>;
export type RunAgent = z.infer<typeof S.RunAgentSchema>;
export type RunStageRow = z.infer<typeof S.RunStageRowSchema>;
export type RunFieldRow = z.infer<typeof S.RunFieldRowSchema>;
export type RunDecisionRow = z.infer<typeof S.RunDecisionRowSchema>;
export type RunDetail = z.infer<typeof S.RunDetailSchema>;

export type UsageKind = z.infer<typeof S.UsageKindSchema>;
export type UsageTotals = z.infer<typeof S.UsageTotalsSchema>;
export type UsageModelRow = z.infer<typeof S.UsageModelRowSchema>;
export type UsageSplits = z.infer<typeof S.UsageSplitsSchema>;
export type UsageBilling = z.infer<typeof S.UsageBillingSchema>;
export type UsageAccount = z.infer<typeof S.UsageAccountSchema>;
export type UsageMrRow = z.infer<typeof S.UsageMrRowSchema>;
export type UsageMrsData = z.infer<typeof S.UsageMrsDataSchema>;
export type UsageOutside = z.infer<typeof S.UsageOutsideSchema>;
export type UsageStageRow = z.infer<typeof S.UsageStageRowSchema>;
export type UsageMrEntry = z.infer<typeof S.UsageMrEntrySchema>;
export type UsageMrData = z.infer<typeof S.UsageMrDataSchema>;
export type UsageRunData = z.infer<typeof S.UsageRunDataSchema>;

/** One row of an MR's steps: a run, or an agent-only session, narrowed to a stage or an outside window. */
export interface UsageActivityQuery {
  runId?: string;
  sessionId?: string;
  stage?: string;
  attempt?: number;
  outside?: UsageOutside;
}

/** Read from the transcript on request, never stored. `*Count` is the total before the list's cap. */
export interface UsageActivityData {
  transcriptFound: boolean;
  /** Sessions in the row with no transcript left on this Mac; their part of the row is not listed. */
  sessionsMissing: number;
  prompts: Array<{ ts: number; text: string }>;
  promptCount: number;
  agents: Array<{ ts: number; description: string; type: string | null }>;
  agentCount: number;
  tools: Array<{ name: string; count: number }>;
}

export type UsageWeekRow = z.infer<typeof S.UsageWeekRowSchema>;
export type UsagePipelineRow = z.infer<typeof S.UsagePipelineRowSchema>;
export type UsageTrendsData = z.infer<typeof S.UsageTrendsDataSchema>;
export type UsageStatusData = z.infer<typeof S.UsageStatusDataSchema>;

export type AgentSurface = z.infer<typeof S.AgentSurfaceSchema>;
export type ExecutorView = z.infer<typeof S.ExecutorViewSchema>;
export type ReconcilerStatus = z.infer<typeof S.ReconcilerStatusSchema>;

/** What a claude spawn's folder-trust check established, when one ran:
    `none` = no dialog was up, `accepted` = one was answered, `stuck` = one is
    still up and needs a human, `unchecked` = nothing could be established. */
export type TrustOutcome = "none" | "accepted" | "stuck" | "unchecked";

export interface AgentRecord {
  id: string; repo: string; cwd: string; provider: string;
  surface: AgentSurface; sessionId: string;
  model?: string; effort?: string; account?: string;
  label?: string; caller?: string; handle?: string; name?: string;
  /** The gate-protocol subject stamped as RT_GATE_SUBJECT at launch. Left
      undefined when the caller passed none (RT_GATE_SUBJECT still falls
      back to "agent:<id>" at launch time); an explicit value is persisted
      so a resume re-stamps the same one, AND gates whether the gate-fork
      PreToolUse hook gets injected at all. */
  subject?: string;
  /** The team pack name the last launch ran under, re-applied as MATTSTACK_PACK on a resume that names none. */
  pack?: string;
  paneId?: string; tabId?: string; workspaceId?: string;
  extraArgs?: string; exitCode?: number; resultPath?: string; yolo?: boolean;
  /** Recorded by agent:adopt from an existing session; off the reconciler's roster until first resumed. */
  adopted?: boolean;
  createdAt: number; lastResumedAt?: number; finishedAt?: number;
}

// ─── The daemon's remaining out-of-process commands (R013/R016) ──
// rt CLI <-> daemon, tray <-> daemon, and VS Code extension <-> daemon are
// all separate OS processes, so any command reachable from one counts as
// "external" here even when the only known caller today is rt's own CLI.

export type HealthLevel = z.infer<typeof S.HealthLevelSchema>;
export type HealthMetrics = z.infer<typeof S.HealthMetricsSchema>;
export type HealthEventLoop = z.infer<typeof S.HealthEventLoopSchema>;
export interface DaemonIdentity { flavor: "dev" | "prod"; version: string; sourceRev: string | null; startedAt: number }

export interface PingData extends DaemonIdentity {
  uptime: number;
  pid: number;
  health: HealthLevel;
  eventLoop: HealthEventLoop;
  heartbeatSeq: number;
  supervision: { bootAttempts: number; lastReadyAt: number | null; recentFailures: unknown[]; lastExit: unknown };
}

export interface StatusData {
  pid: number; uptime: number; watchedRepos: number; cacheEntries: number;
  portsCached: number; portCacheAge: number | null;
  freshness: unknown; identity: DaemonIdentity;
  health: { level: HealthLevel; reasons: string[] }; metrics: HealthMetrics; eventLoop: HealthEventLoop;
  worktreePool: { dormant: true; repos: string[]; message: string } | { dormant: false };
}

export type ReadyHeldRepo = z.infer<typeof S.ReadyHeldRepoSchema>;
export type TrayStatusData = z.infer<typeof S.TrayStatusDataSchema>;
export type PortEntry = z.infer<typeof S.PortEntrySchema>;
export type PortsData = z.infer<typeof S.PortsDataSchema>;
export type RtNotificationEvent = z.infer<typeof S.RtNotificationEventSchema>;
export type ReposData = z.infer<typeof S.ReposDataSchema>;

export interface TccCheckData {
  blocked: Array<{ name: string; path: string; error: string }>;
  accessible: string[];
  totalRepos: number;
  daemonPid: number;
}

export interface WorktreeTreeRow {
  name: string; kind: string; state?: string | null; path: string; branch: string | null;
  repoName: string; mr: { iid: number; state: string; title: string } | null;
  duplicateBranch?: true;
  readyAt?: string | null;
  lastActiveAt?: string | null;
  [extra: string]: unknown;
}
export type WorktreePickerRow = z.infer<typeof S.WorktreePickerRowSchema>;
export type WorktreePickerData = z.infer<typeof S.WorktreePickerDataSchema>;
export interface WorktreeListData {
  trees: WorktreeTreeRow[];
  dormant?: true; dormantRepos?: string[]; message?: string;
  readyHeld?: true; readyHeldRepos?: string[];
  /** Repos with claimed trees whose merge-driven cleanup cannot run: no `branches` tracking grant, or no token for the remote's forge. */
  mergeCleanupOff?: Array<
    { repo: string; path: string; forge: "github" | "gitlab" } & (
      | { reason: "app-off"; machineOff?: true }
      | { reason: "tracking-off" }
      | { reason: "no-branches-grant"; mode: "live" | "poll" | "off"; caches: Array<"branches" | "project-mrs" | "discussions"> }
      | { reason: "no-token" }
    )
  >;
}
export interface WorktreeProvisionData {
  tree: string; path: string; branch: string; wasOnDeck: boolean;
  readyAt: string | null; branchState: "new" | "tracking-remote" | "existing-clean" | "diverged" | "behind";
  readyFailed?: true; failedStep?: string;
  /** Set only when the tree was built by hydrating from the repo's golden donor, not the on-deck pool or a cold create. */
  hydratedFrom?: string;
}
export interface WorktreeTreeRef {
  tree: string; path: string; branch: string;
  treeKind: "main" | "ephemeral" | "unmanaged" | "golden";
  state?: "creating" | "on-deck" | "claimed" | "disposable";
  owner?: string; disposal?: "merge" | "job"; claimedAt?: string;
}
/** `no-tree` stopped before any sync ran; the rest are branch_sync's kinds. */
export type WorktreeSyncKind =
  | "synced" | "up-to-date" | "dirty-tree" | "conflict" | "stacked-refused" | "stack-unverified" | "push-refused" | "error"
  | "no-tree";
export interface WorktreeSyncData {
  kind: WorktreeSyncKind;
  path: string | null;
  /** This call created the tree. */
  provisioned: boolean;
  pushed: boolean;
  oldHead: string | null;
  newHead: string | null;
  refusal: string | null;
  /** Every line the sync printed, in rt's plain `[status] title  hint` form. */
  log: string[];
}
export interface WorktreeProvisionCheckData {
  /** The branch a provision would check out (`base`, or the first free `base-N`). */
  branch: string;
  /** The undisambiguated branch: the explicit branch, or the ticket's derived name. */
  base: string;
  /** Whether `base` already exists as a local branch. */
  localBranch: boolean;
  /** Trees whose branch is exactly `base`. */
  attached: WorktreeTreeRef[];
  /** Trees on a branch that belongs to the ticket (ticket mode only). */
  sameTicket: WorktreeTreeRef[];
  /** Trees on a branch starting with `base` (ticket mode with a titled slug only). */
  sameSlug: WorktreeTreeRef[];
}
export interface WorktreeCreateData {
  tree: string; path: string;
  /** Set only for `--on-deck`, and only when that tree hydrated from the golden rather than cold-creating. */
  hydratedFrom?: string;
}
export interface WorktreeDisposeData {
  disposed: string[];
  /** `detail` is set only for a refusal whose bare `reason` code can't name
      what a human needs to act on it (the run id and stage for `running-run`). */
  refused: Array<{ tree: string; reason: string; detail?: string }>;
  /** `until` is missing when rt could not write what restore needs; the tree is still at `path`. */
  recoverable: Array<{ tree: string; path: string; until?: string }>;
}
export interface WorktreeRestoreData {
  restored: true; path: string; tree: string; readyPending?: true; readySteps?: string[]; submodulesFailed?: string[];
}
export interface WorktreeFreshenData { ran: string[] }
export interface WorktreeAdoptData {
  main: string; claimed: string[]; unmanaged: string[]; disposed: string[];
  refused: Array<{ tree: string; reason: string; detail?: string }>;
}

export interface TriageHold { kind: "process" | "orphan-stopping" | "herd" | "owner" | "run"; detail: string }
export interface TriageRow {
  repo: string; tree: string; path: string; branch: string | null;
  mr: { iid: number; state: "opened" | "merged" | "closed"; title: string; at: string | null; url: string | null } | null;
  ticket: { identifier: string; title: string; stateName: string | null; url: string | null } | null;
  push: { kind: "pushed" | "in-main" | "remote-deleted" | "unpushed"; ahead?: number };
  containment: "in-default" | "on-remote" | "in-merged-mr" | "patch-identical" | "none";
  dirt: { kind: "none" | "junk" | "lockfile" | "real"; files: string[] };
  group: "safe" | "look" | "only-copy" | "waiting" | "broken" | "kept";
  verdict: string;
  actions: Array<"dispose" | "review" | "push-branch" | "keep" | "unkeep" | "stop-process" | "release" | "open-run" | "remove" | "open-finder" | "open-terminal" | "copy-path">;
  hold?: TriageHold;
  keptAt?: string;
  fingerprint: { headSha: string; dirtHash: string; mrState: string | null };
}
export interface TriageCounts { needsDecision: number; safe: number; waiting: number; kept: number }
export interface WorktreeTriageData {
  rows: TriageRow[];
  banners: Array<
    { repo: string; path: string; forge: "github" | "gitlab" } & (
      | { reason: "app-off"; machineOff?: true }
      | { reason: "tracking-off" }
      | { reason: "no-branches-grant"; mode: "live" | "poll" | "off"; caches: Array<"branches" | "project-mrs" | "discussions"> }
      | { reason: "no-token" }
    )
  >;
  counts: TriageCounts;
}
export type TriageFingerprint = TriageRow["fingerprint"];
export interface WorktreeTriageDisposeData { disposed: true; trash?: { path: string; keptUntil?: string } }
export interface WorktreeTriageDiffFile {
  path: string; status: "modified" | "untracked"; diff: string; truncated: boolean;
  /** Counted over the whole diff, before the 400-line cap. */
  added: number; removed: number;
  /** Lines in the uncapped diff text; `diff` holds at most 400 of them. */
  totalLines: number;
}

/** Duplicated shape on purpose: mirrors lib/endpoint/store.ts's EndpointClaim. */
export interface EndpointClaim { worktree: string; role: string; port: number; ts: number }
export interface EndpointRoleRef { port: number; url: string; running: boolean }
export interface EndpointClaimData { role: string; port: number; url: string; refs: Record<string, EndpointRoleRef> }
export interface EndpointLookupData { claimed: boolean; port: number | null; url: string | null; running: boolean }
export interface EndpointReleaseData { released: number }
export interface EndpointStatusData { repos: Record<string, Array<EndpointClaim & { running: boolean }>> }

/**
 * Duplicated shape on purpose: mirrors @mattstack/glance's `JobDetail`
 * (types.ts), which the package does not re-export from its index.
 */
export type MrJobDetail = { type: "trace"; content: string } | { type: "bridge"; downstreamPipeline: Pipeline };

export interface DiscussionsWriteData { discussions: Discussion[]; fetchedAt: number }
export interface DiscussionsDiffsData { diffs: Array<{ newPath: string; diff: string }>; truncated: boolean }

export interface ReviewSubmitComment { body: string; path: string; line: number; oldPath?: string; oldLine?: number }
export interface ReviewSubmitReply { discussionId: string; body?: string; resolve: boolean }
export type ReviewSubmitData =
  | { published: false; reason: "pending-drafts"; pending: { count: number; firstLines: string[]; ids?: number[] }; mrUrl: string }
  | { published: false; reason: "bad-anchors"; badAnchors: Array<{ index: number; path: string; line: number }>; mrUrl: string }
  | { published: false; reason: "head-moved"; expectedHeadSha: string; headSha: string; mrUrl: string }
  | {
      published: true;
      comments: number;
      replies: number;
      repliedTo: string[];
      resolved: string[];
      approved: boolean;
      approveError?: string;
      resolveErrors: Array<{ discussionId: string; error: string }>;
      /** GitHub only: replies that failed to post. */
      replyErrors?: Array<{ discussionId: string; error: string }>;
      reviewerState: string | null;
      summaryNoteId: number | null;
      mrUrl: string;
    };

export type MRActionName =
  | "merge" | "rebase" | "approve" | "unapprove"
  | "setAutoMerge" | "cancelAutoMerge"
  | "retryJob" | "retryPipeline"
  | "toggleDraft" | "requestReReview";

/** One worktree's git badge as the daemon sweep computed it. All timestamps ISO 8601. */
export interface GitWorktreeBadge {
  worktree: string;
  branch: string | null;
  detached: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  clean: boolean;
  ahead: number | null;
  behind: number | null;
  upstream: string | null;
  lastFetchedAt: string | null;
  updatedAt: string;
}

/** repo is the serialized identity (the repo-index key). error is set when the last sweep could not read the repo; stale worktrees may accompany it. */
export interface RepoStatusRow {
  repo: string;
  worktrees: GitWorktreeBadge[];
  error: string | null;
}

import type { OwnerCommands, ConsultCommands } from "./mr-consult.ts";
export interface Commands extends OwnerCommands, ConsultCommands {
  "project-mrs:read": { payload: { repoName: string; maxAgeMs?: number; demand?: DemandDecl }; data: ProjectMRsData };
  "discussions:read": { payload: { repoName: string; iid: number }; data: DiscussionsData };
  "mr:by-branch": { payload: { repoName: string; branches: string[] }; data: MrByBranchData };
  /**
   * The forge token for one tracked repo (MAT-33). Repo-scoped on purpose:
   * rt gates access per repo through repo-tracking.json, and this verb is
   * what lets consumers stop reading ~/.mattstack/rt/secrets.json directly, which
   * walked around that grant model entirely. An untracked repo is refused;
   * the caller's env vars keep precedence on the caller's side.
   */
  "secrets:forge-token": { payload: { repoName: string; forge: ForgeSlug }; data: ForgeTokenData };
  /**
   * A per-`scope` whitelisted subset of secrets, each scope reading its own
   * encrypted domain(s): "extension" (default, so the VS Code extension
   * needs no change) is linearApiKey/gitlabToken from the `rt` domain;
   * "deck" is cfApiToken/cfZoneId/cfDnsToken/railwayToken/railwayApiToken
   * from the `deck` domain; "board" is
   * cross-domain — slackToken/slackClientSecret/slackSigningSecret from the
   * `board` domain plus gitlabToken/switchboardToken/switchboardAdminToken
   * from the `rt` domain. `data` is a union of the per-scope shapes, not a
   * merged bag of every key — that makes a caller narrowing on the wrong
   * scope's fields a compile error instead of a silent `undefined`. Every
   * key optional (present only when set). Not a general secrets export —
   * extend a whitelist in command-schemas.ts, in lockstep with
   * lib/daemon/handlers/secrets.ts and (for "extension")
   * extensions/vscode/rt-context/src/secrets.ts, if a consumer needs another
   * key.
   *
   * `token` is required and checked in the HANDLER (not a transport-layer
   * gate alone), since this verb is reachable over the unauthenticated unix
   * socket too — see lib/daemon/handlers/secrets.ts's doc comment. HTTP
   * callers get it forwarded automatically from their X-RT-Token header;
   * socket callers must read ~/.mattstack/rt/api-token themselves. The gate
   * applies identically to every scope.
   */
  "secrets:read": { payload: z.infer<typeof S.secretsReadPayloadSchema>; data: z.infer<typeof S.secretsReadDataSchema> };
  /**
   * Socket-only, never in the daemon's REST routes: the Fast Browser
   * launcher's per-fill read of one saved dev login. The daemon compares the
   * page's frame origin and element kind before releasing anything, and only
   * a released password fill counts against the attempt limit.
   */
  "logins:fill": {
    payload: {
      token?: string;
      client?: string;
      pid?: number;
      name?: string;
      frameOrigin?: string;
      elementKind?: "password" | "text";
    };
    data:
      | { origin: string; kind: "email" | "password"; value: string }
      | { refused: "unknown" | "mismatch" | "limited"; until?: number };
  };
  /**
   * Socket-only: whether a saved dev login exists for a page origin. Answers
   * with the two placeholder names, never a stored value or email.
   */
  "logins:has": {
    payload: { token?: string; client?: string; pid?: number; origin?: string };
    data: { origin: string; fields: { email: string; password: string } } | { none: true };
  };
  "events:emit": { payload: z.infer<typeof S.eventsEmitPayloadSchema>; data: z.infer<typeof S.eventsEmitDataSchema> };
  "events:wait": { payload: { pattern: string; after?: number; waitMs?: number }; data: { events: EventsBusEvent[]; cursor: number } };
  "events:list": { payload: z.infer<typeof S.eventsListPayloadSchema>; data: z.infer<typeof S.eventsListDataSchema> };
  "events:head": { payload: Record<string, never>; data: { cursor: number } };
  "runs:list": { payload: z.infer<typeof S.runsListPayloadSchema>; data: z.infer<typeof S.runsListDataSchema> };
  "runs:get": { payload: z.infer<typeof S.runsGetPayloadSchema>; data: z.infer<typeof S.runsGetDataSchema> };
  "runs:abandon": { payload: { runId: string; repo?: string; reason?: string }; data: { ok: boolean } };
  "runs:hold": { payload: { runId: string; repo?: string }; data: { held: true; stage: string; already?: true } };
  /** The run, the stage to go back to and the commit come from the gate row, never the caller. */
  "runs:redo": { payload: { gate: string; note: string }; data: { runId: string; repo: string; to: string; headCommit: string | null } };
  "runs:evidence": { payload: { runId: string; repo?: string } & ({ key: EvidenceImageKey | EvidenceTextKey } | EvidenceAddress); data: { mime: string; base64?: string; text?: string } };
  "usage:mrs": { payload: z.infer<typeof S.usageMrsPayloadSchema>; data: z.infer<typeof S.usageMrsDataSchema> };
  /** `data` is null when no MR has that key. */
  "usage:mr": { payload: z.infer<typeof S.usageMrPayloadSchema>; data: z.infer<typeof S.usageMrDataSchema> };
  "usage:run": { payload: z.infer<typeof S.usageRunPayloadSchema>; data: z.infer<typeof S.usageRunDataSchema> };
  /** Socket only: this carries prompt text, so it has no REST route. */
  "usage:activity": { payload: UsageActivityQuery; data: UsageActivityData | null };
  "usage:trends": { payload: z.infer<typeof S.usageTrendsPayloadSchema>; data: z.infer<typeof S.usageTrendsDataSchema> };
  "usage:status": { payload: z.infer<typeof S.usageStatusPayloadSchema>; data: z.infer<typeof S.usageStatusDataSchema> };
  "chat:join": { payload: { room: string; handle: string; wakeOn?: WakeMode; cwd?: string; pane?: string }; data: { handle: string; name: string; memberCount: number; unread: number } };
  "chat:leave": { payload: { room: string; handle: string }; data: Record<string, never> };
  /** `others` counts the room's members besides the author, so a caller can tell "woke nobody of 7" from "nobody else is here". */
  "chat:post": { payload: { room: string; handle: string; body: string; mentions?: string[]; quiet?: boolean; pane?: string }; data: { id: number; recipients: string[]; recipientNames: string[]; others: number } };
  "chat:ack": { payload: { id: number; handle: string }; data: { author: string; authorName: string; room: string; already: boolean } };
  "chat:claim": { payload: { id: number; handle: string }; data: ChatClaimOutcome };
  "chat:release": { payload: { id: number; handle: string }; data: { holder: string; holderName: string } };
  "chat:read": { payload: { handle: string; room?: string; limit?: number; sinceMs?: number }; data: { rooms: { room: string; messages: ChatMessage[] }[] } };
  "chat:rooms": { payload: { handle: string; includeArchived?: boolean }; data: { rooms: RoomSummary[] } };
  "chat:who": { payload: { room: string }; data: { members: ChatMember[] } };
  "chat:mark": { payload: { handle: string; room?: string; upto?: number }; data: Record<string, never> };
  "chat:messages": { payload: { room: string; before?: number; limit?: number }; data: { messages: ChatMessage[] } };

  // A session id keys these to one signed-in handle, not a room-membership
  // handle string.
  /**
   * No `baseHandle` means "draw me a first name": the daemon picks the least
   * recently used pool name no live session holds. `viaPane` resolves
   * `sessionId` daemon-side from herdr's `session.snapshot` for the pane id
   * in `pane`, rather than trusting a caller-supplied id -- the caller may
   * have none of its own (a human or another agent signing a target pane in
   * on its behalf); the response's `sessionId` and `room` are then the only
   * way that caller learns what got signed in and joined, since it has
   * nothing local to derive either from.
   */
  "chat:sign-in": {
    payload: {
      sessionId?: string;
      baseHandle?: string;
      cwd?: string;
      repo?: string;
      branch?: string;
      pane?: string;
      statusText?: string;
      viaPane?: boolean;
      /** `viaPane` only: overrides the pane-cwd-derived room outright. */
      room?: string;
      /** `viaPane` only: skip room derivation/join entirely, same as --no-room on the non-pane path. */
      noRoom?: boolean;
      /** An id or a name to continue instead of minting a fresh identity. A name live in another session mints a fresh id under that name with a display suffix (`continued: false`); an id live in another session, the human's own id and `herdr` are refused. */
      continue?: string;
    };
    data: { handle: string; baseHandle: string; name: string; reclaimed: boolean; continued: boolean; sessionId: string; room: string | null };
  };
  /**
   * `viaPane` mirrors `chat:sign-in`'s: the daemon resolves `pane` to a
   * session id via herdr's `session.snapshot` rather than trusting a
   * caller-supplied one, so a process signing another pane out (herdr-chat,
   * or a human invoking a target pane) needs neither that pane's session id
   * nor its own. The response's `sessionId` is the RESOLVED id, the only way
   * such a caller learns which session file to delete locally.
   */
  "chat:sign-out": {
    /** `reason` is the SessionEnd reason when the hook signs out; only "clear" can be held for a hand-off. */
    payload: { sessionId?: string; pane?: string; viaPane?: boolean; reason?: string };
    data: { sessionId: string };
  };
  /** A signed-in session about to clear itself marks its identity as handing off to the next session its Claude process starts. */
  "chat:handoff-begin": { payload: { sessionId: string; pid: number; since?: number }; data: { handle: string } };
  /** The session the process moved on to takes the identity, its status and rooms, and gets the sign-in welcome. */
  "chat:handoff-complete": { payload: { fromSessionId: string; sessionId: string; quiet?: boolean }; data: { handle: string; name: string; welcome?: string } };
  "chat:handoff-cancel": { payload: { fromSessionId: string; sessionId?: string }; data: { signedOut: boolean } };
  "chat:away": { payload: { sessionId: string; text: string }; data: Record<string, never> };
  "chat:back": { payload: { sessionId: string }; data: Record<string, never> };
  "chat:buddies": { payload: Record<string, never>; data: { buddies: Array<PresenceRow & { status: BuddyStatus }> } };
  "chat:dm": { payload: { from: string; to: string; body: string; sessionId?: string; pane?: string }; data: { room: string; id: number; recipients: string[]; recipientNames: string[]; /** Set only when something shaped like a credential was removed before the message went to Slack. */ redacted?: true; /** Set only when Slack took the message but the room record could not be written, and `id` is then 0. */ note?: string } };
  "chat:archive": { payload: { room: string; handle: string; archived: boolean }; data: { room: string; archivedAt: number | null } };
  "chat:dm-open": { payload: { from: string; to: string; sessionId?: string }; data: { room: string; created: boolean } };

  // ─── Agent handoff (rt agent) ────────────────────────────────────────────
  "agent:start": { payload: { repo: string; cwd: string; prompt?: string; surface?: AgentSurface; provider?: string; model?: string; effort?: string; account?: string; label?: string; caller?: string; workspace?: string; tab?: string; extraArgs?: string; env?: Record<string, string>; herdrSocket?: string; handle?: string; bg?: boolean; subject?: string; yolo?: boolean; /** How long the folder-trust check lets the dialog paint before reading the screen; interactive launches keep the short default, herd:spawn passes its own longer budget. */ trustWaitMs?: number }; data: AgentRecord & { trust?: TrustOutcome; /** True when the label's tab was already open and this is the agent rt launched there earlier; nothing new started. */ reused?: boolean } };
  "agent:resume": { payload: { id: string; prompt?: string; surface?: AgentSurface; workspace?: string; tab?: string; env?: Record<string, string> }; data: AgentRecord };
  "agent:get": { payload: { id: string }; data: AgentRecord };
  "agent:list": { payload: { repo?: string }; data: { agents: AgentRecord[] } };
  /** Records an existing Claude session as an agent so `agent:resume` can reopen it; launches nothing. Idempotent per session. */
  "agent:adopt": { payload: { sessionId: string; repo: string; subject?: string; label?: string }; data: AgentRecord };
  "chat:invite": { payload: { paneId: string; room: string; note?: string; from: string; callerPane?: string }; data: InviteResult };
  "chat:slack-open": { payload: { agentHandle: string; sessionId?: string; person: string }; data: { conversationId: number; handle: string; name: string; frameMarker: string; room: string } };
  "chat:slack-close": { payload: { agentHandle?: string; sessionId?: string; pane?: string; farewell?: string }; data: { conversationId: number; closed: boolean; /** Set only when something shaped like a credential was removed from the farewell before it went to Slack. */ redacted?: true } };
  "chat:slack-status": { payload: { /** Who is asking: the brief comes back only for a chat this handle holds or this session requested. */ agentHandle?: string; sessionId?: string }; data: { conversations: { id: number; room: string; handle: string; /** Takes to `chat:slack-avatar-file`, once the daemon knows the teammate's picture. */ avatarId?: string; avatarVersion?: string; pane?: string; name: string; agentName: string; displayName: string; openedAt: number; lastActiveAt: number; /** The requesting session's chat name. */ requester?: string; requesterPane?: string; resumedFrom?: number; graceUntil?: number; assignedSession?: string; assignedPane?: string; /** Every ticket filed in this chat and the chats it resumed. */ tickets: { id: string; title: string; url: string; createdAt: number }[]; brief?: string }[]; closed: { /** What `chat:slack-resume` takes. */ id: number; room: string; handle: string; avatarId?: string; avatarVersion?: string; agentName: string; displayName: string; closedAt: number; graceUntil?: number; tickets: { id: string; title: string; url: string; createdAt: number }[] }[] } };
  "chat:slack-people": { payload: Record<string, never>; data: { people: { name: string; /** The Slack user id, which `/slack-support` takes as the person. */ person: string; title?: string; /** Take to `chat:slack-avatar-file`, set when Slack gives the person a picture. */ avatarId?: string; avatarVersion?: string }[] } };
  /** Sends a DM as the operator, prefixed with the agent persona. */
  "chat:slack-dm": { payload: { userId: string; text: string }; data: { ts: string } };
  "chat:slack-avatars": { payload: Record<string, never>; data: { people: { id: string; displayName: string; realName: string; /** Changes with the picture. */ version: string }[] } };
  /** The daemon's on-disk copy of a Slack picture, fetched on first ask; no `file` when there is none. */
  "chat:slack-avatar-file": { payload: { person: string }; data: { file?: { path: string; contentType: string } } };
  "chat:slack-pending": { payload: { agentHandle: string }; data: { items: SlackItem[]; open: boolean; /** Set when no chat is open but this session's agent has a closed one still inside its grace window, so a watcher should keep waiting. */ graced?: true; conversation?: { id: number; handle: string; name: string; operator: string; marker: string } } };
  "chat:slack-delivered": { payload: { id: number }; data: { delivered: boolean } };
  "chat:slack-ticket": { payload: { agentHandle: string; sessionId?: string; kind: "bug" | "feature"; title: string; problem: string; idea: string; acceptance: string[] }; data: { id: string; title: string; url: string } };
  "chat:slack-request": { payload: { person: string; brief: string; requesterSession: string; requesterHandle: string; repo: string }; data: { gateId: string; question: SlackOpenForm } | { candidates: { name: string; person: string; title?: string }[] } };
  "chat:slack-start": { payload: { person: string; brief: string; requesterPane?: string; requesterSession?: string; requesterHandle?: string; repo: string }; data: { conversation: number } };
  "chat:slack-assignment": { payload: { sessionId: string }; data: { conversation: number | null } };
  /** From a pane it raises a resume gate; `approved: true` is the operator's own tap (Flock, the console) and resumes at once. */
  "chat:slack-resume": { payload: { conversation: number; requesterSession?: string; requesterHandle?: string; approved?: boolean }; data: { gateId: string; question: SlackOpenForm } | { conversation: number; agent: "same" | "fresh" } };
  "chat:slack-expire": { payload: Record<string, never>; data: { expired: number } };
  /** Whether this person can ask their org's support host for help; `hidden` shows nothing at all. */
  "support:availability": { payload: Record<string, never>; data: { state: "hidden" } | { state: "disabled"; reason: string; host: string; persona: string } | { state: "ready"; host: string; away: boolean; persona: string } };
  /** What a request can attach, for a form to show before it is sent. */
  "support:context": { payload: { mr?: { url: string; state: string }; board?: string; app?: string }; data: { parts: SupportPart[] } };
  /** A person's alone, from a form that showed every part. A retry reuses `id`; changed words need a new one. */
  "support:send": { payload: { id: string; text: string; parts: SupportPart[] }; data: { request: SupportSent } };
  "support:mine": { payload: Record<string, never>; data: { requests: SupportSent[] } };
  "support:host": { payload: Record<string, never>; data: SupportHostView };
  /** A person's alone. */
  "support:accept": { payload: { on: boolean }; data: { accepting: boolean } };
  /** An org admin's alone: makes the org's support key when it has none, then writes the host (the saved one without `host`) and turns support on. Off keeps the key and the host. */
  "support:enable": { payload: { on: boolean; host?: string }; data: { enabled: boolean; host: string | null } };
  /** A person's alone: closes any open Slack support chat at once. */
  "support:stop": { payload: { conversation: number }; data: { /** The teammate's line reached Slack. */ told: boolean } };
  /** Seals text to teammates' keys: `data.ok` is false when nobody named has one, or this Mac cannot seal now. */
  "text:seal": { payload: { to: string[]; binding: SealBinding; fields: SealFields }; data: SealResult };
  "text:open": { payload: { sealed: string; binding: SealBinding }; data: OpenResult };
  /** Claude usage left on the board's agent account, 4 the most. Null when it is unknown or may not be shared; `reading` when the first read is still running. */
  "usage:level": { payload: Record<string, never>; data: { level: 1 | 2 | 3 | 4 | null; reading: boolean } };
  "pane:list": { payload: Record<string, never>; data: { panes: ChatPane[] } };
  "pane:peek": { payload: { paneId: string; lines?: number }; data: { paneId: string; lines: string[] } };
  "pane:accounts": { payload: Record<string, never>; data: { accounts: PaneAccount[] } };
  "pane:directories": { payload: { q?: string }; data: { directories: PaneDirectory[] } };
  "pane:spawn": {
    payload: { cwd: string; account?: string; model?: string; effort?: string; prompt?: string; workspace?: string };
    data: { pane: ChatPane; ready: boolean };
  };
  /** `selfSession` (a self send's CLAUDE_CODE_SESSION_ID) retargets the send
      to the pane running that session; `paneId` is the fallback, since a
      HERDR_PANE_ID inherited across a herdr renumber names a stale pane. */
  "pane:send": { payload: { paneId: string; text: string; callerPane?: string; continuation?: string; selfSession?: string }; data: PaneSendResult };
  /** The live ref of the pane running `sessionId`; `paneId` (the caller's
      HERDR_PANE_ID) is checked first and is the fallback, null without one. */
  "pane:self": { payload: { sessionId: string; paneId?: string }; data: { paneId: string | null } };
  /** `callerWorkspace` (HERDR_WORKSPACE_ID) is required only for a `bg:`
      ref, whose focus opens an attend tab in the caller's own workspace. */
  "pane:focus": { payload: { paneId: string; callerWorkspace?: string }; data: PaneFocusResult };
  /** The command that attaches the caller's terminal to a pane: run `argv` with `env` merged over the caller's own. */
  "pane:attach-plan": { payload: { paneId: string; takeover?: boolean }; data: { argv: string[]; env: Record<string, string> } };

  // ─── R013/R016 ────────────────────────────────────────────────
  "cache:read": { payload: z.infer<typeof S.cacheReadPayloadSchema>; data: z.infer<typeof S.cacheReadDataSchema> };
  /** `source` ("cache"|"fresh"|"empty") rides alongside `data` on the wire, not nested under it. */
  "branch:enrich": { payload: { branch: string; repoPath?: string; remoteUrl?: string; repoIdentity?: string }; data: BranchEnrichment | null };
  /** Fire-and-forget kickoff; wire reply is `{ok, message}`, not `{ok,data}`. */
  "cache:refresh": { payload: z.infer<typeof S.cacheRefreshPayloadSchema>; data: z.infer<typeof S.cacheRefreshDataSchema> };
  "daemon:log-level": { payload: { level?: "trace" | "debug" | "info" | "warn" | "error" }; data: { level: string } };
  /** Whether a restart now would cut off work. */
  "daemon:busy": { payload: z.infer<typeof S.daemonBusyPayloadSchema>; data: z.infer<typeof S.daemonBusyDataSchema> };
  "ping": { payload: Record<string, never>; data: PingData };
  "status": { payload: Record<string, never>; data: StatusData };
  "tray:status": { payload: z.infer<typeof S.trayStatusPayloadSchema>; data: z.infer<typeof S.trayStatusDataSchema> };
  "tcc:check": { payload: Record<string, never>; data: TccCheckData };
  "repos": { payload: z.infer<typeof S.reposPayloadSchema>; data: z.infer<typeof S.reposDataSchema> };
  "worktrees:picker": { payload: z.infer<typeof S.worktreesPickerPayloadSchema>; data: z.infer<typeof S.worktreesPickerDataSchema> };
  "ports": { payload: z.infer<typeof S.portsPayloadSchema>; data: z.infer<typeof S.portsDataSchema> };
  "notifications": { payload: z.infer<typeof S.notificationsPayloadSchema>; data: z.infer<typeof S.notificationsDataSchema> };

  "discussions:refresh": { payload: { repoName: string; iid: number }; data: DiscussionsWriteData };
  "discussions:resolve": { payload: { repoName: string; iid: number; discussionId: string; resolved?: boolean }; data: DiscussionsWriteData };
  /** `noteId` is the posted reply. A refresh failure after the post still
      answers ok, with the cached discussions, so a caller never re-posts.
      On GitHub only a `gh-review-thread-<id>` thread takes replies. */
  "discussions:reply": { payload: { repoName: string; iid: number; discussionId: string; body: string }; data: DiscussionsWriteData & { noteId: number } };
  "discussions:diffs": { payload: { repoName: string; iid: number }; data: DiscussionsDiffsData };

  /** Positioned inline MR comment with server-side DiffNote verification:
      posts, re-checks the created note's type from the creation response,
      and on the silent general-note degrade deletes the stray note and
      retries ONCE with freshly fetched diff_refs. The retry repairs only
      the stale-diff-refs degrade; a caller-supplied position GitLab
      rejects stays rejected, and after a second degrade both stray notes
      are deleted and the call fails. `verified: true` means the check ran. */
  "mr:comment-inline": {
    /** `line` or `oldLine`: a removed line has only an old-side number. */
    payload: { repoName: string; iid: number; body: string; path: string; line?: number; oldPath?: string; oldLine?: number };
    data: { discussionId: string; noteId: number; verified: true };
  };

  /** One file-level review thread on a GitHub pull request, on its first
      changed file. A pull request with no changed files gets no thread and
      answers `fallback: 'no-files'`. Refused as
      `unsupported: mr:comment-file needs a GitHub repo` on GitLab. */
  "mr:comment-file": {
    payload: { repoName: string; iid: number; body: string };
    data: { discussionId: string; noteId: number; path: string } | { fallback: "no-files" };
  };

  /** Top-level MR note. `resolvable` (default true) opens a discussion a
      human can resolve; false posts a plain note and `discussionId` is null.
      `resolvable` in the reply is what the forge reports, so a GitHub pull
      request comment is never resolvable. Posts once, never retries. */
  "mr:comment": {
    payload: { repoName: string; iid: number; body: string; resolvable?: boolean };
    data: { noteId: number; discussionId: string | null; resolvable: boolean; url: string; mrUrl: string };
  };

  /** Replaces the body of an existing MR note. The forge decides who may
      edit; its refusal comes back as the error text. */
  "mr:note-update": {
    payload: { repoName: string; iid: number; noteId: number; body: string };
    data: { noteId: number };
  };

  /** One whole review in one call. On GitLab every comment and reply
      becomes a pending comment, then one publish posts them with the
      summary and marks the caller as having reviewed; `approve` approves
      afterwards. On GitHub it is one review, and `summaryNoteId` is the
      review's id. `published: false` means nothing reached the MR and
      names why. A refused approval after a publish (on GitHub, one's own
      pull request) answers `published: true, approved: false`, so a
      caller never publishes twice. */
  "mr:review-submit": {
    payload: {
      repoName: string; iid: number; outcome: "comment" | "approve" | "request_changes"; summary: string;
      comments: ReviewSubmitComment[]; replies: ReviewSubmitReply[]; expectedHeadSha?: string; includePendingIds?: number[];
    };
    data: ReviewSubmitData;
  };

  /** Wire reply is `{ok:true}` on success (no `data`); a failure is `{ok:false,error}`.
      A merge whose source branch could not be deleted replies `{ok:true,data:{sourceBranchNotDeleted}}` (why, in one sentence).
      A GitHub merge that entered the base branch's merge queue replies `{ok:true,data:{queued}}`:
      the PR has not merged yet, so `queued` is never a landed merge. */
  "mr:action": { payload: { repoName: string; iid: number; action: MRActionName; args?: unknown[] }; data: { sourceBranchNotDeleted?: string; queued?: { position: number; state: string } } };

  /** Creates an MR (a draft unless `draft: false`) and writes it back so the
      board sees it before the next sweep. Never retries. `url` is null when
      GitLab created the MR but reading it back failed. `labels` apply at
      creation (an empty array sends nothing); `squash` is one follow-up write, and a create that landed is
      never reported failed over it: `squashApplied: false` plus
      `squashError` means set it with mr:update instead of creating again.
      On GitHub a create whose labels, reviewers or assignees step failed
      still replies ok, with `failedSteps` naming each step that did not
      apply: the PR exists, so re-apply those with mr:update. */
  "mr:create": {
    payload: { repoName: string; sourceBranch: string; targetBranch: string; title: string; description?: string; draft?: boolean; labels?: string[]; squash?: boolean };
    data: { iid: number; url: string | null; squashApplied?: boolean; squashError?: string; failedSteps?: MrCreateFailedStep[] };
  };

  /** Edits an open MR. title/description go through glance (a title change
      keeps draft state); addLabels/removeLabels/squash go in one REST PUT
      (add and remove, never replace the set; an empty array sends nothing).
      Glance first, then REST; a partial failure is ok:false naming what
      landed, and every field is idempotent, so retrying with the failed
      fields is safe. `applied` lists the fields that landed, in write order.
      Refused as `nothing to update` when no field would change anything.
      addReviewers requests review from usernames not already on the MR,
      keeping the rest (a name already there is a no-op); requestTeam asks a
      GitHub team (by slug) for review and is refused on GitLab. Both run last. */
  "mr:update": {
    payload: { repoName: string; iid: number; title?: string; description?: string; addLabels?: string[]; removeLabels?: string[]; squash?: boolean; addReviewers?: string[]; requestTeam?: string };
    data: { iid: number; url: string; applied: string[] };
  };

  /** Uploads one local image or video to the target project (GitLab
      POST /projects/:id/uploads, multipart) and returns the absolute url and
      the markdown that embeds it in that project's MRs. Works before an MR
      exists. The daemon refuses a path outside its allowed roots, a
      directory, a file over 50 MB, or bytes that do not match the
      extension. Uploads once; an orphaned upload is harmless. With runId, the
      daemon also refuses a file the run's evidence record does not list as an
      annotated image or a waived capture. */
  "mr:upload": {
    payload: { repoName: string; path: string; runId?: string };
    data: { url: string; markdown: string };
  };

  /** Writes a GitHub PR's description and uploads its images with it
      (`gh pr edit --body-file --attach`; GitHub uploads a file only as part
      of a PR write). Every
      `name` must appear in the description as `](./<name>)`. Each file goes
      through mr:upload's checks first; any refusal is `outcome: "refused"`
      and nothing runs. `urls` is keyed by each attachment's `path` as sent.
      `written` is true when gh exited 0, or when it failed partway and the
      read-back found at least one hosted URL. */
  "mr:describe-with-attachments": {
    payload: { repoName: string; iid: number; description: string; attachments: DescribeAttachment[]; runId?: string };
    data: DescribeWithAttachmentsResult;
  };
  /** Uploads 1 to 10 images to a GitHub PR for a later comment to embed.
      gh posts them in a holder comment, which is read back for each URL and
      then deleted. Each file goes through mr:upload's checks first. `urls`
      is keyed by each file's `name`. */
  "mr:attach-upload": {
    payload: { repoName: string; iid: number; files: DescribeAttachment[] };
    data: { urls: Record<string, string> };
  };

  "mr:fetch-job-detail": { payload: { repoName: string; iid: number; jobId: number; pipelineId?: number }; data: MrJobDetail };
  "mr:fetch-job-trace": { payload: { repoName: string; iid: number; jobId: number }; data: string };

  /** A commit's parent shas, read from the repo's own forge (GitLab or GitHub). */
  "mr:commit-parents": { payload: { repoName: string; iid: number; sha: string }; data: string[] };
  /** A pipeline's failed jobs (on GitHub, a workflow run's), read from the repo's own forge. */
  "mr:pipeline-failed-jobs": { payload: { repoName: string; iid: number; pipelineId: number }; data: PipelineJob[] };
  /** Every MR whose target branch is targetBranch, fetched live and unscoped from GitLab or GitHub; state defaults to opened. */
  "mr:by-target": { payload: { repoName: string; targetBranch: string; state?: MrListState }; data: MrByTargetData };
  "mr:get": { payload: { repoName: string; iid: number; refresh?: boolean }; data: MrGetData };
  /** Refused as `unsupported: this forge has no merge queue` where the forge has none (GitLab). */
  "mr:merge-queue-status": { payload: { repoName: string; iid: number }; data: MergeQueueStatus };
  /** Adds the PR to its target branch's merge queue; `expectedHeadSha` refuses it if the branch has moved. Refused like mr:merge-queue-status. */
  "mr:enqueue": { payload: { repoName: string; iid: number; expectedHeadSha?: string }; data: { position: number | null; state: string } };
  "mr:list-live": { payload: { repoName: string } & MrListLiveFilters; data: MrListLiveData };
  "mr:live-by-branch": { payload: { repoName: string; branches: string[] }; data: MrLiveByBranchData };
  "project:labels": { payload: { repoName: string; search?: string }; data: { labels: ProjectLabel[] } };
  "pipeline:list": { payload: { repoName: string; ref?: string; sha?: string; iid?: number; limit?: number }; data: { pipelines: PipelineListRow[] } };
  "forge:get": { payload: { repoName: string; path: string; query?: Record<string, string | number | boolean>; page?: number; perPage?: number }; data: ForgeGetData };
  /** One MR's or PR's code owner rules; `rules` is empty when glance has none or says why in `unknownReason`. */
  "mr:owner-rules": { payload: { repoName: string; iid: number }; data: { rules: ApprovalRuleLite[]; unknownReason?: string } };
  /** The forge token's own login, and nothing else about that user. */
  "forge:self": { payload: { repoName: string }; data: { username: string } };
  /** One file's diff in an MR (GitLab) or PR (GitHub), read through the repo's own forge; iid is the MR iid or PR number. */
  "forge:file-diff": { payload: { repoName: string; iid: number; path: string }; data: ForgeFileDiffData };

  "endpoint:claim": { payload: { repo: string; worktree: string; role: string; pid?: number }; data: EndpointClaimData };
  "endpoint:lookup": { payload: { repo: string; worktree: string; role: string }; data: EndpointLookupData };
  "endpoint:release": { payload: { repo: string; worktree: string; role?: string }; data: EndpointReleaseData };
  "endpoint:status": { payload: { repo?: string }; data: EndpointStatusData };

  "repos:locate": { payload: { newPath: string; repo?: string; dryRun?: boolean }; data: unknown };
  "repos:status": { payload: { refresh?: boolean }; data: { repos: RepoStatusRow[]; sweptAt: string | null } };
  "freshness:reconcile": { payload: Record<string, never>; data: unknown };

  // ─── Reconciler (executor state; lib/daemon/reconciler.ts) ───────────────
  /** Read-only: the last sweep's snapshot. Never triggers a sweep itself. */
  "reconciler:status": { payload: z.infer<typeof S.reconcilerStatusPayloadSchema>; data: z.infer<typeof S.reconcilerStatusDataSchema> };
  /** Manual override: marks the agent cleared and closes its open/parked gates (reconciler.ts's clear()). */
  "reconciler:clear": { payload: z.infer<typeof S.reconcilerClearPayloadSchema>; data: z.infer<typeof S.reconcilerClearDataSchema> };

  // ─── Gate facility (BOARD-20/21) ─────────────────────────────────────────
  "gate:open": { payload: { /** UUID the caller minted so the question can name its own gate; omit it to let the daemon mint one. */ id?: string; subject: string; kind: string; questions: GateQuestion[]; meta?: Record<string, unknown>; agent?: string; pane?: string; nudge?: { session: string }; context?: string; origin?: GateOrigin }; data: { id: string; supersededId: string | null } };
  /** Ceremony layer over gate:open: resolves subject from the caller's
      session (an explicit subject always wins as the subject, but still
      picks up run linkage from the session's own running run; else its
      single running run as `run:<id>`; else its agent record's recorded
      subject, or `agent:<id>` when it has none), computes
      presentation via gatePresentation, supplies nudge/origin, and stores
      every context whole. `meta` and `agent` forward
      to gate:open verbatim; `origin` passthrough fields fill gaps in the
      ceremony's own origin (presentation, paneId, runId, run-derived
      worktree always win over a caller-supplied value for the same key).
      Delegates to gate:open for everything else (validation, supersede,
      events, push). */
  "gate:ask": {
    payload: {
      questions: GateQuestion[];
      context?: string;
      kind?: string;
      subject?: string;
      sessionId?: string;
      paneId?: string;
      meta?: Record<string, unknown>;
      agent?: string;
      origin?: { surface?: string; tabId?: string; worktree?: string };
      /** Presents `kit` instead of `form` when a pane and a session are known.
          The daemon never reads `rt.gates.kitForm`: the caller sends this only
          when the setting reads on (the gate_ask tool does). */
      kitForm?: boolean;
      /** Opens the gate as `wait` whatever `kitForm`, the pane or the option
          count say: a herd job's gate is drawn in its shepherd's pane, not
          the worker's. */
      shepherdRelay?: boolean;
      /** Opens the gate already answered, never delivered to a pane or a
          shepherd. `by` is the decider and must start with `mode:`; the
          answers get gate:answer's own validation. */
      preAnswer?: { answers: GateAnswer["answers"]; by: string };
    };
    /** `formCapExceeded`/`formCapAdvisory` appear only when the pane could
        have presented an in-pane form and one or more questions exceeded
        its 4-option cap, which is the one thing that forced this gate to
        `wait`: the gate still opens, and the advisory names the structural
        fix so the caller can re-author. `boardOnly` kinds are always
        `wait`, whatever `kitForm` says. */
    data: {
      id: string; presentation: "form" | "wait" | "kit"; boardOnly: boolean; subject: string; supersededId: string | null;
      formCapExceeded?: Array<{ question: string; options: number }>;
      formCapAdvisory?: string;
      /** Set only when `preAnswer` was given: the gate is already answered and `row` is its settled row. */
      preAnswered?: true;
      row?: GateRow;
    };
  };
  /** The AskUserQuestion hook's verdict for the calling pane: allow only
      when a live gate backs the form. The session rule uses gate:ask's own
      resolver for each of `sessionIds`, so the hook and the ceremony can
      never disagree about which gate is this pane's. `sessionIds` carries
      both the hook payload's session and CLAUDE_CODE_SESSION_ID, since
      gate:ask stamps its nudge from the latter and the two can differ.
      `subject` is the launch subject (RT_GATE_SUBJECT), the one rule that
      accepts a parked gate; `paneId` matches open form gates on any
      subject whose nudge session is the caller's, and `worktrees` matches
      open run: gates. No rule counts a pane-attention gate. On a deny,
      `data.subject` is what `rt gate ask` would file under, when resolvable. */
  "gate:fork-check": {
    payload: { sessionIds?: string[]; paneId?: string; subject?: string; worktrees?: string[] };
    data: {
      allow: boolean;
      match?: "session" | "subject" | "pane" | "worktree";
      gateId?: string;
      subject?: string;
    };
  };
  /**
   * A CAS loss is a DEFINED OUTCOME, not an error: `ok:true` with
   * `conflict:true` and the WINNING row, so every consumer gets the winner
   * typed with no envelope hacks. `ok:false` is reserved for
   * not-found/closed/validation failures.
   *
   * Owner enforcement adds two structured rejections beyond the plain
   * `{ok:false, error:string}` shape (see `GateAnswerResult` in
   * `lib/daemon/handlers/gate.ts`): a herd-owned gate answered by anyone but
   * the owning shepherd's session, the answering pane, or an explicit human
   * `override` returns `{ok:false, error:"owned-by", owner}`; a closed gate
   * returns `{ok:false, error:"gate-closed", reason, supersededBy?}`.
   */
  "gate:answer": { payload: { id: string; answers: GateAnswer["answers"]; by: string; session?: string; override?: boolean }; data: { row: GateRow; conflict?: true } };
  /** `ok:false "not-found"` on an unknown id is terminal; the CLI loop must not re-enter on it.
   *  `timeout` carries no row (nothing settled); `answered`/`closed` always carry the settled row. */
  /** `sessionId` is the caller's own session: an answered result returned to
   *  the gate's nudged session is a recorded read and stamps `consumedAt`.
   *  Omitting it reads without consuming. */
  "gate:wait": { payload: { id: string; waitMs?: number; sessionId?: string }; data: { status: "timeout" } | { status: "answered" | "closed"; row: GateRow } };
  /** Paged like events:list: an omitted `limit` clamps daemon-side rather than
   *  forcing a full-table read; `cursor` is the paging rowid to resume from. */
  "gate:list": { payload: { open?: boolean; subject?: string; subjectPrefix?: string; status?: GateStatus[]; kind?: string; run?: string; linked?: boolean; limit?: number; cursor?: number }; data: { gates: GateRow[]; cursor: number } };
  "gate:park": { payload: { id: string }; data: { ok: true } };
  "gate:close": { payload: { id: string; reason: "abandoned" | "superseded" | "pruned" }; data: { ok: true } };
  "gate:subscribe": { payload: { subjectPrefix: string; session: string; scope?: "owner"; ownerRef?: string }; data: { id: string } };
  "gate:unsubscribe": { payload: { id: string }; data: { removed: boolean } };
  /** The shepherd's gap-recovery liveness check and the observability window
   *  onto delivery outcomes (dead marks included). */
  "gate:subscriptions": { payload: { session?: string; live?: boolean }; data: { subscriptions: GateSubscription[] } };

  // ─── Herd (shepherd run registry) ────────────────────────────────────────
  "herd:start":  { payload: { name: string; repo: string; session: string; hidden?: boolean; callerPane?: string }; data: { herd: string; room: string; workspace: string; subscription: string; handle: string; hidden: boolean } };
  "herd:resume": { payload: { herd: string; session: string; callerPane?: string }; data: { subscription: string; gates: GateRow[]; unread: number; status: HerdStatusData; handle: string } };
  "herd:status": { payload: { herd: string }; data: HerdStatusData };
  /** Active herds only unless `all`, so a shepherd's "which herd am I on" question has one answer. */
  "herd:list":   { payload: { all?: boolean }; data: { herds: HerdListRow[] } };
  "herd:roster": { payload: Record<string, never>; data: { herds: HerdRosterRow[] } };
  "herd:close":  { payload: { herd: string; job: string }; data: { job: string; status: "closed"; /** Advisory: a resumable run can still write into this job's worktree after close, so this warns rather than blocking. */ warning?: string } };
  /** Reopens a done job for a follow-up round in its same pane: it goes back to active until its next report. */
  "herd:follow-up": { payload: { herd: string; job: string }; data: { job: string; status: "active" } };
  /** `brief` is the brief TEXT, not a path: the CLI reads the file. It is stored at `<jobsRoot>/<herd>/<job>/job.md`, so a respawn with `dir` and no `brief` reads it back. */
  "herd:spawn":  { payload: { herd: string; job: string; brief?: string; dir?: string; model?: string; effort?: string; account?: string; gateMode?: string; disposable?: boolean; tree?: string }; data: { herd: string; job: string; pane: string; worktree: string; branch: string | null; tree: string | null; /** null = no provisioning ran (--dir); false = cold create, worth announcing. */ wasOnDeck: boolean | null; agentId: string; sessionId: string; handle: string; /** What the folder-trust check established: no modal was up, one was accepted and verified gone, one is still up (the job reads `stuck-at-modal`), or herdr could not be read. */ trust: "none" | "accepted" | "stuck" | "unchecked"; /** Only on a guest spawn into another job's tree: the host's reviewerRounds budget this spawn ticked, keyed by the host's latest milestone artifact. */ reviewerRound?: { host: string; key: string; budget: HerdBudget } } };
  "herd:respawn": { payload: { herd: string; job: string; brief?: string; model?: string; effort?: string; account?: string; gateMode?: string }; data: Commands["herd:spawn"]["data"] & { launch: { model: string | null; effort: string | null; account: string | null }; budget: HerdBudget; settled: { closed: string[]; consumed: string[] } } };
  "herd:diagnose": { payload: { herd: string; job: string }; data: { job: string; status: HerdJobInfo["status"]; pane: string | null; paneState: "working" | "idle" | "modal" | "dead" | "gone" | null; verdict: HerdDiagnoseVerdict; openGates: Array<{ id: string; kind: string; presentation: "form" | "wait" | "kit"; owner: string }>; lastGate: { id: string; status: GateStatus; consumed: boolean | null } | null; watchdog: { strikes: number; lastPokeAt: number | null } | null; budgets: HerdJobBudgets } };
  "herd:nudge": { payload: { herd: string; job: string; gate: string }; data: { gate: string; rung: "dm" | "pane"; delivered: boolean; needsHuman: boolean; why?: "pane-busy" | "form-open" | "pane-gone" | "not-claude" | "refused"; budget: HerdBudget } };
  "herd:lanes": { payload: { herd: string; job?: string }; data: { lanes: HerdLaneRow[]; collisions: Array<{ path: string; jobs: string[] }>; skipped: Array<{ job: string; reason: string }> } };
  /** Open gates only unless `includeParked`, which the shepherd's answer path sets: a parked gate is still answerable. */
  "herd:gates":  { payload: { herd: string; includeParked?: boolean }; data: { gates: GateRow[] } };
  "herd:ask":       { payload: { herd: string; job: string; session: string; pane?: string; questions: GateQuestion[]; context?: string }; data: { gate: string } };
  "herd:milestone": { payload: { herd: string; job: string; session: string; pane?: string; artifact: string; summary?: string }; data: { gate: string; message: number } };
  "herd:answer":    { payload: { gate: string; sessionId?: string }; data: { gate: string; status: GateStatus; answer: GateAnswer | null; closedReason: GateRow["closedReason"] } };
  "herd:report":    { payload: { herd: string; job: string; body: string }; data: { message: number } };
  /** `callerWorkspace` is the attending session's own HERDR_WORKSPACE_ID: the attached tab opens there, not in the herd's workspace. */
  "herd:attend":      { payload: { herd: string; job: string; callerWorkspace: string }; data: { tab: string; pane: string } };
  "herd:stop-hidden": { payload: Record<string, never>; data: { stopped: boolean } };
  "herd:wrap-up": { payload: { herd: string; closePanes?: boolean; dispose?: string[]; deleteJobDirs?: boolean; archiveRoom?: boolean }; data: { closed: string[]; workspaceClosed: boolean; disposed: string[]; refused: Array<{ tree: string; reason: string }>; deletedJobDirs: boolean; archived: boolean } };

  /** Wire reply on success is always `{ok:true, repaired}` (no `data`
   *  wrapper) — `data` here documents the extra field the same way PingData
   *  does for `ping`, not the literal wire nesting (R3). */
  "hooks:repair": { payload: z.infer<typeof S.hooksRepairPayloadSchema>; data: z.infer<typeof S.hooksRepairDataSchema> };
  "hooks:watch": { payload: { repo: string }; data: Record<string, never> };

  "sdm:catalog": { payload: { refresh?: boolean }; data: unknown };
  "sdm:snapshot": { payload: { force?: boolean }; data: unknown };
  /** Wire reply is flat, `{ok:true, health, recents}` (no `data` wrapper);
   *  `data` documents the extra fields the way `hooks:repair` does. */
  "sdm:recents": { payload: z.infer<typeof S.sdmRecentsPayloadSchema>; data: z.infer<typeof S.sdmRecentsDataSchema> };
  /** Wire reply is flat, `{ok:true, address, verifyAttempts}`; a failure may
   *  carry `outcome` and `resource` beside or instead of `error`
   *  (`SdmReconnectReplySchema` models every branch). */
  "sdm:reconnect": { payload: z.infer<typeof S.sdmReconnectPayloadSchema>; data: z.infer<typeof S.sdmReconnectDataSchema> };

  "system-processes": { payload: z.infer<typeof S.systemProcessesPayloadSchema>; data: z.infer<typeof S.SystemProcessesDataSchema> };

  "worktree:provision-check": { payload: { repoName: string; ticket?: string; ticketTitle?: string; branch?: string }; data: WorktreeProvisionCheckData };
  "worktree:provision": { payload: { repoName: string; branch?: string; ticket?: string; ticketTitle?: string; disposal?: "job" | "merge"; owner?: string }; data: WorktreeProvisionData };
  /** `tree` is the worktree an earlier sync paused a rebase in. */
  "worktree:sync": { payload: { repoName: string; branch: string; tree?: string }; data: WorktreeSyncData };
  "worktree:create": { payload: { repoName: string; onDeck?: boolean }; data: WorktreeCreateData };
  "worktree:dispose": { payload: { repoName?: string; owner?: string; tree?: string; force?: boolean; callerPid?: number }; data: WorktreeDisposeData };
  "worktree:list": { payload: { repoName?: string }; data: WorktreeListData };
  "worktree:restore": { payload: { repoName: string; tree: string }; data: WorktreeRestoreData };
  "worktree:freshen": { payload: { repoName?: string; tree?: string }; data: WorktreeFreshenData };
  "worktree:adopt": { payload: { repoName: string; claim?: boolean }; data: WorktreeAdoptData };
  "worktree:triage": { payload: { repoName?: string }; data: WorktreeTriageData };
  /** Refuses `changed` when the tree no longer matches `fingerprint`; only an
      `only-copy` row with `confirmOnlyCopy` is ever force-disposed. */
  "worktree:triage-dispose": { payload: { repoName: string; tree: string; fingerprint: TriageFingerprint; discard?: "classified" | "all"; confirmOnlyCopy?: boolean }; data: WorktreeTriageDisposeData };
  "worktree:keep": { payload: { repoName: string; tree: string; fingerprint: TriageFingerprint }; data: { tree: string } };
  "worktree:unkeep": { payload: { repoName: string; tree: string }; data: { tree: string } };
  "worktree:push-branch": { payload: { repoName: string; tree: string; fingerprint: TriageFingerprint; commitDirty?: boolean; message?: string }; data: { row: TriageRow } };
  "worktree:triage-diff": { payload: { repoName: string; tree: string }; data: { files: WorktreeTriageDiffFile[]; truncatedFiles?: true } };
  "worktree:triage-remove": { payload: { repoName: string; tree: string }; data: { removed: true; trash?: { path: string; keptUntil?: string } } };
  "worktree:stop-holders": { payload: { repoName: string; tree: string }; data: { terminated: Array<{ pid: number; label: string }> } };
  /** Frees a job tree its owner still holds; the dispose that follows keeps every guard. */
  "worktree:release": { payload: { repoName: string; tree: string }; data: { tree: string } };

  // ─── Background server (daemon-owned background herdr session) ──────────
  "bg:ensure": { payload: { claim?: string }; data: { socket: string; started: boolean; parity: { ok: boolean; drift: string[] } | null } };
  "bg:status": { payload: Record<string, never>; data: { up: boolean; socket: string; claims: Array<{ owner: string; pane: string | null; createdAt: number }> } };
  /** Rejects (`ok:false`) naming every live claim owner while any claim is held. */
  "bg:stop": { payload: Record<string, never>; data: { stopped: boolean } };
  "bg:release": { payload: { claim: string }; data: { released: boolean } };

  // ─── herdr (the visible server agents launch into) ───────────────────────
  /** Starts herdr when it is not running; a failure is a state in `data`, never `ok:false`. */
  "herdr:start": { payload: Record<string, never>; data: { state: "running" | "started" | "not-installed" | "failed"; bin: string; detail?: string } };

  // ─── inbox (push a frame into one Claude session) ────────────────────────
  /** Rings one session's inbox with a framed message; never types into a pane. */
  "inbox:ring": { payload: { session: string; label: string; text: string; deliveryId?: string }; data: { delivered: boolean; reason?: "no-session" | "failed" } };
  /** Whether a live session's inbox accepts a connection; `name` only when the user chose it. */
  "inbox:probe": { payload: { session: string }; data: { reachable: boolean; name?: string } };
}

export type CommandName = keyof Commands;

export const COMMAND_NAMES: readonly CommandName[] = [
  "project-mrs:read",
  "discussions:read",
  "mr:by-branch",
  "secrets:forge-token",
  "secrets:read",
  "logins:fill",
  "logins:has",
  "events:emit",
  "events:wait",
  "events:list",
  "events:head",
  "runs:list",
  "runs:get",
  "runs:abandon",
  "runs:hold",
  "runs:redo",
  "runs:evidence",
  "usage:mrs",
  "usage:mr",
  "usage:run",
  "usage:activity",
  "usage:trends",
  "usage:status",
  "chat:ack",
  "chat:claim",
  "chat:release",
  "chat:join",
  "chat:leave",
  "chat:post",
  "chat:read",
  "chat:rooms",
  "chat:who",
  "chat:mark",
  "chat:messages",
  "chat:sign-in",
  "chat:sign-out",
  "chat:handoff-begin",
  "chat:handoff-complete",
  "chat:handoff-cancel",
  "chat:away",
  "chat:back",
  "chat:buddies",
  "chat:dm",
  "chat:archive",
  "chat:dm-open",
  "agent:start",
  "agent:resume",
  "agent:get",
  "agent:list",
  "agent:adopt",
  "chat:invite",
  "chat:slack-open",
  "chat:slack-close",
  "chat:slack-status",
  "chat:slack-people",
  "chat:slack-avatars",
  "chat:slack-dm",
  "chat:slack-avatar-file",
  "chat:slack-pending",
  "chat:slack-delivered",
  "chat:slack-ticket",
  "chat:slack-request",
  "chat:slack-start",
  "chat:slack-assignment",
  "chat:slack-resume",
  "chat:slack-expire",
  "support:availability",
  "support:context",
  "support:send",
  "support:mine",
  "support:host",
  "support:accept",
  "support:enable",
  "support:stop",
  "text:seal",
  "text:open",
  "usage:level",
  "pane:list",
  "pane:peek",
  "pane:accounts",
  "pane:directories",
  "pane:spawn",
  "pane:send",
  "pane:self",
  "pane:focus",
  "pane:attach-plan",

  // ─── R013/R016 ────────────────────────────────────────────────
  "cache:read",
  "branch:enrich",
  "cache:refresh",
  "daemon:log-level",
  "daemon:busy",
  "ping",
  "status",
  "tray:status",
  "tcc:check",
  "repos",
  "worktrees:picker",
  "ports",
  "notifications",
  "discussions:refresh",
  "discussions:resolve",
  "discussions:reply",
  "discussions:diffs",
  "mr:comment-inline",
  "mr:comment-file",
  "mr:comment",
  "mr:note-update",
  "mr:review-submit",
  "mr:action",
  "consult:begin", "consult:open", "consult:reply",
  "consult:register", "consult:retire", "consult:scope", "consult:project",
  "mr-owner:get", "mr-owner:claim", "mr-owner:set",
  "mr:create",
  "mr:update",
  "mr:upload",
  "mr:describe-with-attachments",
  "mr:attach-upload",
  "mr:fetch-job-detail",
  "mr:fetch-job-trace",
  "mr:commit-parents",
  "mr:pipeline-failed-jobs",
  "mr:by-target",
  "mr:get",
  "mr:merge-queue-status",
  "mr:enqueue",
  "mr:list-live",
  "mr:live-by-branch",
  "project:labels",
  "pipeline:list",
  "forge:get",
  "mr:owner-rules",
  "forge:self",
  "forge:file-diff",
  "endpoint:claim",
  "endpoint:lookup",
  "endpoint:release",
  "endpoint:status",
  "repos:locate",
  "repos:status",
  "freshness:reconcile",
  "reconciler:status",
  "reconciler:clear",
  "gate:open",
  "gate:ask",
  "gate:fork-check",
  "gate:answer",
  "gate:wait",
  "gate:list",
  "gate:park",
  "gate:close",
  "gate:subscribe",
  "gate:unsubscribe",
  "gate:subscriptions",
  "herd:start",
  "herd:resume",
  "herd:status",
  "herd:list",
  "herd:roster",
  "herd:close",
  "herd:follow-up",
  "herd:spawn",
  "herd:respawn",
  "herd:diagnose",
  "herd:nudge",
  "herd:lanes",
  "herd:gates",
  "herd:ask",
  "herd:milestone",
  "herd:answer",
  "herd:report",
  "herd:attend",
  "herd:stop-hidden",
  "herd:wrap-up",
  "hooks:repair",
  "hooks:watch",
  "sdm:catalog",
  "sdm:snapshot",
  "sdm:recents",
  "sdm:reconnect",
  "system-processes",
  "worktree:provision",
  "worktree:sync",
  "worktree:provision-check",
  "worktree:create",
  "worktree:dispose",
  "worktree:list",
  "worktree:restore",
  "worktree:freshen",
  "worktree:adopt",
  "worktree:triage",
  "worktree:triage-dispose",
  "worktree:keep",
  "worktree:unkeep",
  "worktree:push-branch",
  "worktree:triage-diff",
  "worktree:triage-remove",
  "worktree:stop-holders",
  "worktree:release",

  "bg:ensure",
  "bg:status",
  "bg:stop",
  "bg:release",

  "herdr:start",

  "inbox:ring",
  "inbox:probe",
];
