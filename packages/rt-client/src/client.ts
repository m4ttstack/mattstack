/**
 * Typed reads against the rt daemon's command surface (see commands.ts).
 * Every function degrades to `{ ok: false, error }` instead of throwing,
 * inherited from rtCommand -- callers surface daemon-down verbatim.
 */
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { rtCommand } from "./transport.ts";
import type { RtResponse, RtClientOptions } from "./transport.ts";
import type { EvidenceAddress, EvidenceImageKey, EvidenceTextKey } from "./evidence.ts";
import type {
  DemandDecl,
  ProjectMRsData,
  DiscussionsData,
  MrByBranchData,
  BranchEnrichment,
  ForgeSlug,
  ForgeTokenData,
  RunSummary,
  RunDetail,
  UsageMrsData,
  UsageMrData,
  UsageRunData,
  UsageActivityData,
  UsageActivityQuery,
  UsageTrendsData,
  UsageStatusData,
  ChatMember,
  ChatMessage,
  ChatClaimOutcome,
  RoomSummary,
  BuddyStatus,
  PresenceRow,
  AgentRecord,
  Commands,
} from "./commands.ts";

/**
 * One repo's project open-MR store. A cold repo forces a full paginated sync
 * on the daemon side when maxAgeMs demands it, which can run tens of seconds
 * on a big project -- hence the long timeout.
 *
 * `demand` tells the daemon what this caller needs covered (client id, the
 * authors it cares about, when it declared that need), so the daemon can
 * size the sync to actually cover it rather than trusting the store's
 * self-reported source.
 */
export function readProjectMRs(
  repoName: string,
  maxAgeMs?: number,
  opts: RtClientOptions = {},
  demand?: DemandDecl,
): Promise<RtResponse<ProjectMRsData>> {
  const payload: Record<string, unknown> = { repoName };
  if (maxAgeMs !== undefined) payload.maxAgeMs = maxAgeMs;
  if (demand !== undefined) payload.demand = demand;
  return rtCommand<ProjectMRsData>("project-mrs:read", payload, { sockPath: opts.sockPath, timeoutMs: opts.timeoutMs ?? 90_000 });
}

export function readDiscussions(
  repoName: string,
  iid: number,
  opts: RtClientOptions = {},
): Promise<RtResponse<DiscussionsData>> {
  return rtCommand<DiscussionsData>(
    "discussions:read",
    { repoName, iid },
    { sockPath: opts.sockPath, timeoutMs: 30_000 },
  );
}

export function readMrsByBranch(
  repoName: string,
  branches: string[],
  opts: RtClientOptions = {},
): Promise<RtResponse<MrByBranchData>> {
  return rtCommand<MrByBranchData>(
    "mr:by-branch",
    { repoName, branches },
    { sockPath: opts.sockPath, timeoutMs: 60_000 },
  );
}

/**
 * Cached ticket/MR enrichment for a set of branches, keyed by branch name
 * (the cache's own primary key -- see lib/state/branch-cache.ts). Serves
 * whatever the daemon already has; it does not trigger a fetch.
 */
export function readBranchCache(
  branches: string[],
  opts: RtClientOptions = {},
): Promise<RtResponse<Record<string, BranchEnrichment>>> {
  return rtCommand<Record<string, BranchEnrichment>>(
    "cache:read",
    { branches },
    { sockPath: opts.sockPath, timeoutMs: 10_000 },
  );
}

/**
 * The forge token for one tracked repo (MAT-33). Grant-gated on the daemon
 * side: an untracked repo comes back `ok: false` with the `rt daemon track`
 * command to run, which is the fail-closed shape callers should surface
 * verbatim. Callers keep env-var precedence on their own side; this is the
 * fallback that replaces reading ~/.mattstack/rt/secrets.json directly.
 */
export function resolveForgeToken(
  repoName: string,
  forge: ForgeSlug,
  opts: RtClientOptions = {},
): Promise<RtResponse<ForgeTokenData>> {
  return rtCommand<ForgeTokenData>(
    "secrets:forge-token",
    { repoName, forge },
    { sockPath: opts.sockPath, timeoutMs: 10_000 },
  );
}

/**
 * This Mac's GitLab token from the daemon's "extension" secrets scope, or
 * null on any failure. The socket accepts this verb only with the local
 * api-token, read at call time so a test's HOME is honored.
 */
export async function readGitlabToken(
  opts: RtClientOptions & { apiTokenPath?: string } = {},
): Promise<string | null> {
  let token: string;
  try {
    const path = opts.apiTokenPath ?? join(process.env.HOME ?? homedir(), ".mattstack", "rt", "api-token");
    token = readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
  const res = await rtCommand<{ gitlabToken?: string }>(
    "secrets:read",
    { token, scope: "extension" },
    { sockPath: opts.sockPath, timeoutMs: 10_000 },
  );
  return (res.ok && res.data?.gitlabToken) || null;
}

export function listRuns(
  repo?: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<{ runs: RunSummary[] }>> {
  const payload: Record<string, unknown> = {};
  if (repo !== undefined) payload.repo = repo;
  return rtCommand<{ runs: RunSummary[] }>("runs:list", payload, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function getRun(
  runId: string,
  repo?: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<RunDetail>> {
  const payload: Record<string, unknown> = { runId };
  if (repo !== undefined) payload.repo = repo;
  return rtCommand<RunDetail>("runs:get", payload, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function runEvidence(
  runId: string,
  key: EvidenceImageKey | EvidenceTextKey,
  repo?: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<{ mime: string; base64?: string; text?: string }>> {
  const payload: Record<string, unknown> = { runId, key };
  if (repo !== undefined) payload.repo = repo;
  return rtCommand<{ mime: string; base64?: string; text?: string }>("runs:evidence", payload, { sockPath: opts.sockPath, timeoutMs: 15_000 });
}

export function runEvidenceAt(
  runId: string,
  address: EvidenceAddress,
  repo?: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<{ mime: string; base64?: string }>> {
  const payload: Record<string, unknown> = { runId, ...address };
  if (repo !== undefined) payload.repo = repo;
  return rtCommand<{ mime: string; base64?: string }>("runs:evidence", payload, { sockPath: opts.sockPath, timeoutMs: 15_000 });
}

/**
 * SKILLS-54. rt's only write path into run state, so a wedged run can be
 * resolved by a person instead of lying in the data forever. The write happens
 * in the daemon and is attributed there; consumers never touch the run DB.
 */
export function abandonRun(
  runId: string,
  repo?: string,
  reason?: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<{ ok: boolean }>> {
  const payload: Record<string, unknown> = { runId };
  if (repo !== undefined) payload.repo = repo;
  if (reason !== undefined) payload.reason = reason;
  return rtCommand<{ ok: boolean }>("runs:abandon", payload, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function holdRun(
  runId: string,
  repo?: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<{ held: true; stage: string; already?: true }>> {
  const payload: Record<string, unknown> = { runId };
  if (repo !== undefined) payload.repo = repo;
  return rtCommand<{ held: true; stage: string; already?: true }>("runs:hold", payload, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function redoGate(
  p: { gate: string; note: string },
  opts: RtClientOptions = {},
): Promise<RtResponse<{ runId: string; repo: string; to: string; headCommit: string | null }>> {
  return rtCommand<{ runId: string; repo: string; to: string; headCommit: string | null }>("runs:redo", { gate: p.gate, note: p.note }, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function usageMrs(
  q: { days?: number; repo?: string } = {},
  opts: RtClientOptions = {},
): Promise<RtResponse<UsageMrsData>> {
  const payload: Record<string, unknown> = {};
  if (q.days !== undefined) payload.days = q.days;
  if (q.repo !== undefined) payload.repo = q.repo;
  return rtCommand<UsageMrsData>("usage:mrs", payload, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function usageMr(
  mrKey: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<UsageMrData | null>> {
  return rtCommand<UsageMrData | null>("usage:mr", { mrKey }, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function usageRun(
  runId: string,
  opts: RtClientOptions = {},
): Promise<RtResponse<UsageRunData | null>> {
  return rtCommand<UsageRunData | null>("usage:run", { runId }, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function usageActivity(
  q: UsageActivityQuery,
  opts: RtClientOptions = {},
): Promise<RtResponse<UsageActivityData | null>> {
  return rtCommand<UsageActivityData | null>(
    "usage:activity",
    { ...q },
    { sockPath: opts.sockPath, timeoutMs: 10_000 },
  );
}

export function usageTrends(
  q: { days: number; repo?: string },
  opts: RtClientOptions = {},
): Promise<RtResponse<UsageTrendsData>> {
  const payload: Record<string, unknown> = { days: q.days };
  if (q.repo !== undefined) payload.repo = q.repo;
  return rtCommand<UsageTrendsData>("usage:trends", payload, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

export function usageStatus(opts: RtClientOptions = {}): Promise<RtResponse<UsageStatusData>> {
  return rtCommand<UsageStatusData>("usage:status", {}, { sockPath: opts.sockPath, timeoutMs: 10_000 });
}

// ─── Chat (RT-48 Task 6) ──────────────────────────────────────────────────
// The web viewer's (plan 2's) entire dependency: it reaches the daemon
// through these wrappers over the unix socket, so no /api/chat/* REST rows
// ship and needsToken() stays untouched.

export function chatJoin(
  a: Commands["chat:join"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:join"]["data"]>> {
  const payload: Record<string, unknown> = { room: a.room, handle: a.handle };
  if (a.wakeOn !== undefined) payload.wakeOn = a.wakeOn;
  if (a.cwd !== undefined) payload.cwd = a.cwd;
  if (a.pane !== undefined) payload.pane = a.pane;
  return rtCommand<Commands["chat:join"]["data"]>("chat:join", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatLeave(
  a: { room: string; handle: string },
  o: RtClientOptions = {},
): Promise<RtResponse<Record<string, never>>> {
  return rtCommand<Record<string, never>>("chat:leave", { room: a.room, handle: a.handle }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatPost(
  a: Commands["chat:post"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:post"]["data"]>> {
  const payload: Record<string, unknown> = { room: a.room, handle: a.handle, body: a.body };
  if (a.mentions !== undefined) payload.mentions = a.mentions;
  if (a.quiet) payload.quiet = true;
  if (a.pane !== undefined) payload.pane = a.pane;
  return rtCommand<Commands["chat:post"]["data"]>("chat:post", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatAck(
  a: Commands["chat:ack"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:ack"]["data"]>> {
  return rtCommand<Commands["chat:ack"]["data"]>(
    "chat:ack",
    { id: a.id, handle: a.handle },
    { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 },
  );
}

export function chatClaim(a: { id: number; handle: string }, o: RtClientOptions = {}): Promise<RtResponse<ChatClaimOutcome>> {
  return rtCommand<ChatClaimOutcome>("chat:claim", { id: a.id, handle: a.handle }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatRelease(a: Commands["chat:release"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:release"]["data"]>> {
  return rtCommand<Commands["chat:release"]["data"]>("chat:release", { id: a.id, handle: a.handle }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatRead(
  a: { handle: string; room?: string; limit?: number; sinceMs?: number },
  o: RtClientOptions = {},
): Promise<RtResponse<{ rooms: { room: string; messages: ChatMessage[] }[] }>> {
  const payload: Record<string, unknown> = { handle: a.handle };
  if (a.room !== undefined) payload.room = a.room;
  if (a.limit !== undefined) payload.limit = a.limit;
  if (a.sinceMs !== undefined) payload.sinceMs = a.sinceMs;
  return rtCommand<{ rooms: { room: string; messages: ChatMessage[] }[] }>("chat:read", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatRooms(
  a: { handle: string; includeArchived?: boolean },
  o: RtClientOptions = {},
): Promise<RtResponse<{ rooms: RoomSummary[] }>> {
  const payload: Record<string, unknown> = { handle: a.handle };
  if (a.includeArchived === true) payload.includeArchived = true;
  return rtCommand<{ rooms: RoomSummary[] }>("chat:rooms", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatWho(
  a: { room: string },
  o: RtClientOptions = {},
): Promise<RtResponse<{ members: ChatMember[] }>> {
  return rtCommand<{ members: ChatMember[] }>("chat:who", { room: a.room }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatMark(
  a: Commands["chat:mark"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:mark"]["data"]>> {
  const payload: Record<string, unknown> = { handle: a.handle };
  if (a.room !== undefined) payload.room = a.room;
  if (a.upto !== undefined) payload.upto = a.upto;
  return rtCommand<Commands["chat:mark"]["data"]>("chat:mark", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatMessages(
  a: { room: string; before?: number; limit?: number },
  o: RtClientOptions = {},
): Promise<RtResponse<{ messages: ChatMessage[] }>> {
  const payload: Record<string, unknown> = { room: a.room };
  if (a.before !== undefined) payload.before = a.before;
  if (a.limit !== undefined) payload.limit = a.limit;
  return rtCommand<{ messages: ChatMessage[] }>("chat:messages", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

// ─── Presence ──────────────────────────────────────────────────────────

export function chatSignIn(
  a: Commands["chat:sign-in"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:sign-in"]["data"]>> {
  const payload: Record<string, unknown> = {};
  if (a.sessionId !== undefined) payload.sessionId = a.sessionId;
  if (a.baseHandle !== undefined) payload.baseHandle = a.baseHandle;
  if (a.cwd !== undefined) payload.cwd = a.cwd;
  if (a.repo !== undefined) payload.repo = a.repo;
  if (a.branch !== undefined) payload.branch = a.branch;
  if (a.pane !== undefined) payload.pane = a.pane;
  if (a.statusText !== undefined) payload.statusText = a.statusText;
  if (a.viaPane !== undefined) payload.viaPane = a.viaPane;
  if (a.room !== undefined) payload.room = a.room;
  if (a.noRoom !== undefined) payload.noRoom = a.noRoom;
  if (a.continue !== undefined) payload.continue = a.continue;
  return rtCommand<Commands["chat:sign-in"]["data"]>("chat:sign-in", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSignOut(
  a: Commands["chat:sign-out"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:sign-out"]["data"]>> {
  const payload: Record<string, unknown> = {};
  if (a.sessionId !== undefined) payload.sessionId = a.sessionId;
  if (a.pane !== undefined) payload.pane = a.pane;
  if (a.viaPane !== undefined) payload.viaPane = a.viaPane;
  if (a.reason !== undefined) payload.reason = a.reason;
  return rtCommand<Commands["chat:sign-out"]["data"]>("chat:sign-out", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatHandoffBegin(
  a: Commands["chat:handoff-begin"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:handoff-begin"]["data"]>> {
  return rtCommand<Commands["chat:handoff-begin"]["data"]>("chat:handoff-begin", { sessionId: a.sessionId, pid: a.pid, ...(a.since !== undefined ? { since: a.since } : {}) }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatHandoffComplete(
  a: Commands["chat:handoff-complete"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:handoff-complete"]["data"]>> {
  return rtCommand<Commands["chat:handoff-complete"]["data"]>("chat:handoff-complete", { fromSessionId: a.fromSessionId, sessionId: a.sessionId, ...(a.quiet ? { quiet: true } : {}) }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatHandoffCancel(
  a: Commands["chat:handoff-cancel"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:handoff-cancel"]["data"]>> {
  return rtCommand<Commands["chat:handoff-cancel"]["data"]>("chat:handoff-cancel", { fromSessionId: a.fromSessionId, ...(a.sessionId ? { sessionId: a.sessionId } : {}) }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatAway(
  a: { sessionId: string; text: string },
  o: RtClientOptions = {},
): Promise<RtResponse<Record<string, never>>> {
  return rtCommand<Record<string, never>>("chat:away", { sessionId: a.sessionId, text: a.text }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatBack(
  a: { sessionId: string },
  o: RtClientOptions = {},
): Promise<RtResponse<Record<string, never>>> {
  return rtCommand<Record<string, never>>("chat:back", { sessionId: a.sessionId }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatBuddies(
  o: RtClientOptions = {},
): Promise<RtResponse<{ buddies: Array<PresenceRow & { status: BuddyStatus }> }>> {
  return rtCommand<{ buddies: Array<PresenceRow & { status: BuddyStatus }> }>("chat:buddies", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatDm(
  a: Commands["chat:dm"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:dm"]["data"]>> {
  const payload: Record<string, unknown> = { from: a.from, to: a.to, body: a.body };
  if (a.sessionId !== undefined) payload.sessionId = a.sessionId;
  if (a.pane !== undefined) payload.pane = a.pane;
  // A dm into a Slack conversation waits on Slack, up to one Retry-After and two
  // requests. Timing out sooner reports a failure for a message that still lands,
  // and the sender resends it.
  return rtCommand<Commands["chat:dm"]["data"]>("chat:dm", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

/** Slack calls run behind this and chatSlackClose, so they share chatDm's budget. */
export function chatSlackOpen(a: Commands["chat:slack-open"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-open"]["data"]>> {
  const payload: Record<string, unknown> = { agentHandle: a.agentHandle, person: a.person };
  if (a.sessionId !== undefined) payload.sessionId = a.sessionId;
  return rtCommand<Commands["chat:slack-open"]["data"]>("chat:slack-open", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function chatSlackClose(a: Commands["chat:slack-close"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-close"]["data"]>> {
  const payload: Record<string, unknown> = {};
  for (const k of ["agentHandle", "sessionId", "pane", "farewell"] as const) {
    if (a[k] !== undefined) payload[k] = a[k];
  }
  return rtCommand<Commands["chat:slack-close"]["data"]>("chat:slack-close", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function chatSlackStatus(o: RtClientOptions = {}, caller: Commands["chat:slack-status"]["payload"] = {}): Promise<RtResponse<Commands["chat:slack-status"]["data"]>> {
  return rtCommand<Commands["chat:slack-status"]["data"]>("chat:slack-status", { ...caller }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSlackPeople(o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-people"]["data"]>> {
  return rtCommand<Commands["chat:slack-people"]["data"]>("chat:slack-people", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function chatSlackAvatars(o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-avatars"]["data"]>> {
  return rtCommand<Commands["chat:slack-avatars"]["data"]>("chat:slack-avatars", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function chatSlackDm(a: Commands["chat:slack-dm"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-dm"]["data"]>> {
  return rtCommand<Commands["chat:slack-dm"]["data"]>("chat:slack-dm", a, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSlackAvatarFile(a: Commands["chat:slack-avatar-file"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-avatar-file"]["data"]>> {
  return rtCommand<Commands["chat:slack-avatar-file"]["data"]>("chat:slack-avatar-file", a, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function chatSlackPending(a: Commands["chat:slack-pending"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-pending"]["data"]>> {
  return rtCommand<Commands["chat:slack-pending"]["data"]>("chat:slack-pending", { agentHandle: a.agentHandle }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSlackDelivered(a: Commands["chat:slack-delivered"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-delivered"]["data"]>> {
  return rtCommand<Commands["chat:slack-delivered"]["data"]>("chat:slack-delivered", { id: a.id }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSlackTicket(a: Commands["chat:slack-ticket"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-ticket"]["data"]>> {
  return rtCommand<Commands["chat:slack-ticket"]["data"]>("chat:slack-ticket", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSlackRequest(a: Commands["chat:slack-request"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-request"]["data"]>> {
  return rtCommand<Commands["chat:slack-request"]["data"]>("chat:slack-request", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function supportAvailability(o: RtClientOptions = {}): Promise<RtResponse<Commands["support:availability"]["data"]>> {
  return rtCommand<Commands["support:availability"]["data"]>("support:availability", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function supportContext(a: Commands["support:context"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["support:context"]["data"]>> {
  return rtCommand<Commands["support:context"]["data"]>("support:context", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function supportSend(a: Commands["support:send"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["support:send"]["data"]>> {
  return rtCommand<Commands["support:send"]["data"]>("support:send", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function supportMine(o: RtClientOptions = {}): Promise<RtResponse<Commands["support:mine"]["data"]>> {
  return rtCommand<Commands["support:mine"]["data"]>("support:mine", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs });
}

export function supportHost(o: RtClientOptions = {}): Promise<RtResponse<Commands["support:host"]["data"]>> {
  return rtCommand<Commands["support:host"]["data"]>("support:host", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function supportAccept(a: Commands["support:accept"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["support:accept"]["data"]>> {
  return rtCommand<Commands["support:accept"]["data"]>("support:accept", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 120_000 });
}

export function supportEnable(a: Commands["support:enable"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["support:enable"]["data"]>> {
  return rtCommand<Commands["support:enable"]["data"]>("support:enable", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 120_000 });
}

export function supportStop(a: Commands["support:stop"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["support:stop"]["data"]>> {
  return rtCommand<Commands["support:stop"]["data"]>("support:stop", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

export function textSeal(a: Commands["text:seal"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["text:seal"]["data"]>> {
  return rtCommand<Commands["text:seal"]["data"]>("text:seal", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 15_000, retryBudgetMs: o.retryBudgetMs });
}

/** Long enough for a keychain dialog to be answered, or to be given up on. */
export function textOpen(a: Commands["text:open"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["text:open"]["data"]>> {
  return rtCommand<Commands["text:open"]["data"]>("text:open", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 45_000, retryBudgetMs: o.retryBudgetMs });
}

export function usageLevel(o: RtClientOptions = {}): Promise<RtResponse<Commands["usage:level"]["data"]>> {
  return rtCommand<Commands["usage:level"]["data"]>("usage:level", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 5_000, retryBudgetMs: o.retryBudgetMs });
}

export function chatSlackStart(a: Commands["chat:slack-start"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-start"]["data"]>> {
  return rtCommand<Commands["chat:slack-start"]["data"]>("chat:slack-start", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 120_000 });
}

export function chatSlackAssignment(a: Commands["chat:slack-assignment"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-assignment"]["data"]>> {
  return rtCommand<Commands["chat:slack-assignment"]["data"]>("chat:slack-assignment", { sessionId: a.sessionId }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatSlackResume(a: Commands["chat:slack-resume"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["chat:slack-resume"]["data"]>> {
  return rtCommand<Commands["chat:slack-resume"]["data"]>("chat:slack-resume", { ...a }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 120_000 });
}

export function chatArchive(
  a: { room: string; handle: string; archived: boolean },
  o: RtClientOptions = {},
): Promise<RtResponse<{ room: string; archivedAt: number | null }>> {
  return rtCommand<{ room: string; archivedAt: number | null }>(
    "chat:archive",
    { room: a.room, handle: a.handle, archived: a.archived },
    { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 },
  );
}

export function chatDmOpen(
  a: { from: string; to: string; sessionId?: string },
  o: RtClientOptions = {},
): Promise<RtResponse<{ room: string; created: boolean }>> {
  const payload: Record<string, unknown> = { from: a.from, to: a.to };
  if (a.sessionId !== undefined) payload.sessionId = a.sessionId;
  return rtCommand<{ room: string; created: boolean }>("chat:dm-open", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function eventsHead(o: RtClientOptions = {}): Promise<RtResponse<{ cursor: number }>> {
  return rtCommand<{ cursor: number }>("events:head", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000, retryBudgetMs: o.retryBudgetMs });
}

export function eventsEmit(
  topic: string,
  payload?: unknown,
  o: RtClientOptions = {},
): Promise<RtResponse<{ id: number }>> {
  const p: Record<string, unknown> = { topic };
  if (payload !== undefined) p.payload = payload;
  return rtCommand<{ id: number }>("events:emit", p, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function eventsWait(
  payload: Commands["events:wait"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["events:wait"]["data"]>> {
  return rtCommand<Commands["events:wait"]["data"]>("events:wait", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 250_000 });
}

export function eventsList(
  payload: Commands["events:list"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["events:list"]["data"]>> {
  return rtCommand<Commands["events:list"]["data"]>("events:list", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

// ─── Agent handoff (rt agent) ─────────────────────────────────────────────

export function agentStart(
  a: Commands["agent:start"]["payload"], o: RtClientOptions = {},
): Promise<RtResponse<AgentRecord>> {
  const payload: Record<string, unknown> = { repo: a.repo, cwd: a.cwd };
  for (const k of ["prompt", "surface", "provider", "model", "effort", "account", "label", "caller", "workspace", "tab", "extraArgs", "env", "herdrSocket", "handle", "bg", "subject", "yolo"] as const) {
    if (a[k] !== undefined) payload[k] = a[k];
  }
  return rtCommand<AgentRecord>("agent:start", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function agentResume(
  a: Commands["agent:resume"]["payload"], o: RtClientOptions = {},
): Promise<RtResponse<AgentRecord>> {
  const payload: Record<string, unknown> = { id: a.id };
  for (const k of ["prompt", "surface", "workspace", "tab", "env"] as const) {
    if (a[k] !== undefined) payload[k] = a[k];
  }
  return rtCommand<AgentRecord>("agent:resume", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function agentAdopt(
  a: Commands["agent:adopt"]["payload"], o: RtClientOptions = {},
): Promise<RtResponse<AgentRecord>> {
  const payload: Record<string, unknown> = { sessionId: a.sessionId, repo: a.repo };
  if (a.subject !== undefined) payload.subject = a.subject;
  if (a.label !== undefined) payload.label = a.label;
  return rtCommand<AgentRecord>("agent:adopt", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function agentGet(a: { id: string }, o: RtClientOptions = {}): Promise<RtResponse<AgentRecord>> {
  return rtCommand<AgentRecord>("agent:get", { id: a.id }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function agentList(a: { repo?: string }, o: RtClientOptions = {}): Promise<RtResponse<{ agents: AgentRecord[] }>> {
  const payload: Record<string, unknown> = {};
  if (a.repo !== undefined) payload.repo = a.repo;
  return rtCommand<{ agents: AgentRecord[] }>("agent:list", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

// ─── Panes (rt chat invite) ────────────────────────────────────────────────
// herdr-facing verbs; the daemon answers `herdr unavailable` without herdr.

export function paneList(o: RtClientOptions = {}): Promise<RtResponse<Commands["pane:list"]["data"]>> {
  return rtCommand<Commands["pane:list"]["data"]>("pane:list", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function panePeek(a: Commands["pane:peek"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["pane:peek"]["data"]>> {
  const payload: Record<string, unknown> = { paneId: a.paneId };
  if (a.lines !== undefined) payload.lines = a.lines;
  return rtCommand<Commands["pane:peek"]["data"]>("pane:peek", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

/** The spawn waits on claude starting, so its budget is minutes, not seconds. */
export function paneSpawn(
  a: Commands["pane:spawn"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["pane:spawn"]["data"]>> {
  const payload: Record<string, unknown> = { cwd: a.cwd };
  for (const k of ["account", "model", "effort", "prompt", "workspace"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["pane:spawn"]["data"]>("pane:spawn", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 90_000 });
}

export function paneAccounts(o: RtClientOptions = {}): Promise<RtResponse<Commands["pane:accounts"]["data"]>> {
  return rtCommand<Commands["pane:accounts"]["data"]>("pane:accounts", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function paneDirectories(a: Commands["pane:directories"]["payload"], o: RtClientOptions = {}): Promise<RtResponse<Commands["pane:directories"]["data"]>> {
  const payload: Record<string, unknown> = {};
  if (a.q !== undefined) payload.q = a.q;
  return rtCommand<Commands["pane:directories"]["data"]>("pane:directories", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function chatInvite(
  a: Commands["chat:invite"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["chat:invite"]["data"]>> {
  const payload: Record<string, unknown> = { paneId: a.paneId, room: a.room, from: a.from };
  if (a.note !== undefined) payload.note = a.note;
  if (a.callerPane !== undefined) payload.callerPane = a.callerPane;
  return rtCommand<Commands["chat:invite"]["data"]>("chat:invite", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

/** A working target holds the connection through its prompt wait, so the budget matches chatInvite's 30s. */
export function paneSend(
  a: Commands["pane:send"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["pane:send"]["data"]>> {
  const payload: Record<string, unknown> = { paneId: a.paneId, text: a.text };
  if (a.callerPane !== undefined) payload.callerPane = a.callerPane;
  if (a.continuation !== undefined) payload.continuation = a.continuation;
  if (a.selfSession !== undefined) payload.selfSession = a.selfSession;
  return rtCommand<Commands["pane:send"]["data"]>("pane:send", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function paneSelf(
  a: Commands["pane:self"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["pane:self"]["data"]>> {
  const payload: Record<string, unknown> = { sessionId: a.sessionId };
  if (a.paneId !== undefined) payload.paneId = a.paneId;
  return rtCommand<Commands["pane:self"]["data"]>("pane:self", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 5_000 });
}

/** Brings a herdr pane to the front. The daemon routes this to the tray, which
    owns the herdr focus and the native terminal-window raise. */
export function paneFocus(
  a: Commands["pane:focus"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["pane:focus"]["data"]>> {
  const payload: Record<string, unknown> = { paneId: a.paneId };
  if (a.callerWorkspace !== undefined) payload.callerWorkspace = a.callerWorkspace;
  return rtCommand<Commands["pane:focus"]["data"]>("pane:focus", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function paneAttachPlan(
  a: Commands["pane:attach-plan"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["pane:attach-plan"]["data"]>> {
  const payload: Record<string, unknown> = { paneId: a.paneId };
  if (a.takeover) payload.takeover = true;
  return rtCommand<Commands["pane:attach-plan"]["data"]>("pane:attach-plan", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

// ─── Reconciler (executor state; lib/daemon/reconciler.ts) ────────────────

/** Never triggers a sweep; a plain read of the last one's snapshot. */
export function reconcilerStatus(o: RtClientOptions = {}): Promise<RtResponse<Commands["reconciler:status"]["data"]>> {
  return rtCommand<Commands["reconciler:status"]["data"]>("reconciler:status", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function reconcilerClear(
  a: Commands["reconciler:clear"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["reconciler:clear"]["data"]>> {
  return rtCommand<Commands["reconciler:clear"]["data"]>("reconciler:clear", { agentId: a.agentId }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

// ─── Gates (BOARD-20/21 gate facility) ─────────────────────────────────────

export function gateOpen(
  a: Commands["gate:open"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:open"]["data"]>> {
  const payload: Record<string, unknown> = { subject: a.subject, kind: a.kind, questions: a.questions };
  for (const k of ["meta", "agent", "pane", "nudge", "context", "origin"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:open"]["data"]>("gate:open", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateAsk(
  a: Commands["gate:ask"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:ask"]["data"]>> {
  const payload: Record<string, unknown> = { questions: a.questions };
  for (const k of ["context", "kind", "subject", "sessionId", "paneId", "meta", "agent", "origin", "kitForm", "preAnswer"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:ask"]["data"]>("gate:ask", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateForkCheck(
  a: Commands["gate:fork-check"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:fork-check"]["data"]>> {
  const payload: Record<string, unknown> = {};
  for (const k of ["sessionIds", "paneId", "subject", "worktrees"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:fork-check"]["data"]>("gate:fork-check", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateAnswer(
  a: Commands["gate:answer"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:answer"]["data"]>> {
  const payload: Record<string, unknown> = { id: a.id, answers: a.answers, by: a.by };
  for (const k of ["session", "override"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:answer"]["data"]>("gate:answer", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

/** Daemon clamps its own wait to 240s (gates-store.ts); the client abort
    must outlive that cap, same +10s buffer as commands/events.ts's
    IPC_TIMEOUT_MS over DAEMON_WAIT_MS. */
export function gateWait(
  a: Commands["gate:wait"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:wait"]["data"]>> {
  const payload: Record<string, unknown> = { id: a.id };
  if (a.waitMs !== undefined) payload.waitMs = a.waitMs;
  if (a.sessionId !== undefined) payload.sessionId = a.sessionId;
  return rtCommand<Commands["gate:wait"]["data"]>("gate:wait", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 250_000 });
}

export function gateList(
  a: Commands["gate:list"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:list"]["data"]>> {
  const payload: Record<string, unknown> = {};
  for (const k of ["open", "subject", "subjectPrefix", "status", "kind", "run", "linked", "limit", "cursor"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:list"]["data"]>("gate:list", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gatePark(
  a: Commands["gate:park"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:park"]["data"]>> {
  return rtCommand<Commands["gate:park"]["data"]>("gate:park", { id: a.id }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateClose(
  a: Commands["gate:close"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:close"]["data"]>> {
  return rtCommand<Commands["gate:close"]["data"]>("gate:close", { id: a.id, reason: a.reason }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateSubscribe(
  a: Commands["gate:subscribe"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:subscribe"]["data"]>> {
  const payload: Record<string, unknown> = { subjectPrefix: a.subjectPrefix, session: a.session };
  for (const k of ["scope", "ownerRef"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:subscribe"]["data"]>("gate:subscribe", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateUnsubscribe(
  a: Commands["gate:unsubscribe"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:unsubscribe"]["data"]>> {
  return rtCommand<Commands["gate:unsubscribe"]["data"]>("gate:unsubscribe", { id: a.id }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function gateSubscriptions(
  a: Commands["gate:subscriptions"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["gate:subscriptions"]["data"]>> {
  const payload: Record<string, unknown> = {};
  for (const k of ["session", "live"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["gate:subscriptions"]["data"]>("gate:subscriptions", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

// ─── Herd (shepherd run registry) ───────────────────────────────────────────

/** Provisions the room, workspace and subscription before it answers, so it
    gets the same 60s budget as a spawn rather than the 10s default. */
export function herdStart(
  a: Commands["herd:start"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:start"]["data"]>> {
  const payload: Record<string, unknown> = { name: a.name, repo: a.repo, session: a.session };
  if (a.hidden !== undefined) payload.hidden = a.hidden;
  if (a.callerPane !== undefined) payload.callerPane = a.callerPane;
  return rtCommand<Commands["herd:start"]["data"]>("herd:start", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

/** Worktree provision plus agent launch; the 10s default cannot cover it. */
export function herdSpawn(
  a: Commands["herd:spawn"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:spawn"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd, job: a.job };
  for (const k of ["brief", "dir", "model", "effort", "account", "gateMode", "disposable", "tree"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["herd:spawn"]["data"]>("herd:spawn", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

/** Worktree-free relaunch of a job's agent; the caller passes the 300_000 spawn budget. */
export function herdRespawn(
  a: Commands["herd:respawn"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:respawn"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd, job: a.job };
  for (const k of ["brief", "model", "effort", "account", "gateMode"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["herd:respawn"]["data"]>("herd:respawn", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 300_000 });
}

export function herdDiagnose(
  a: Commands["herd:diagnose"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:diagnose"]["data"]>> {
  return rtCommand<Commands["herd:diagnose"]["data"]>("herd:diagnose", { herd: a.herd, job: a.job }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function herdNudge(
  a: Commands["herd:nudge"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:nudge"]["data"]>> {
  return rtCommand<Commands["herd:nudge"]["data"]>("herd:nudge", { herd: a.herd, job: a.job, gate: a.gate }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

/** Per-job git and forge probes across the whole herd. */
export function herdLanes(
  a: Commands["herd:lanes"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:lanes"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd };
  if (a.job !== undefined) payload.job = a.job;
  return rtCommand<Commands["herd:lanes"]["data"]>("herd:lanes", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 120_000 });
}

export function herdAsk(
  a: Commands["herd:ask"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:ask"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd, job: a.job, session: a.session, questions: a.questions };
  for (const k of ["pane", "context"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["herd:ask"]["data"]>("herd:ask", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function herdMilestone(
  a: Commands["herd:milestone"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:milestone"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd, job: a.job, session: a.session, artifact: a.artifact };
  for (const k of ["pane", "summary"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["herd:milestone"]["data"]>("herd:milestone", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function herdAnswer(
  a: Commands["herd:answer"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:answer"]["data"]>> {
  const payload = { gate: a.gate, ...(a.sessionId !== undefined ? { sessionId: a.sessionId } : {}) };
  return rtCommand<Commands["herd:answer"]["data"]>("herd:answer", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

/** A disposable job's report also closes its pane, one herdr CLI call under the runner's own 15s budget. */
export function herdReport(
  a: Commands["herd:report"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:report"]["data"]>> {
  return rtCommand<Commands["herd:report"]["data"]>("herd:report", { herd: a.herd, job: a.job, body: a.body }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function herdGates(
  a: Commands["herd:gates"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:gates"]["data"]>> {
  return rtCommand<Commands["herd:gates"]["data"]>("herd:gates", { herd: a.herd, ...(a.includeParked && { includeParked: true }) }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function herdStatus(
  a: Commands["herd:status"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:status"]["data"]>> {
  return rtCommand<Commands["herd:status"]["data"]>("herd:status", { herd: a.herd }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function herdList(
  a: Commands["herd:list"]["payload"] = {},
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:list"]["data"]>> {
  const payload: Record<string, unknown> = {};
  if (a.all !== undefined) payload.all = a.all;
  return rtCommand<Commands["herd:list"]["data"]>("herd:list", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function herdRoster(
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:roster"]["data"]>> {
  return rtCommand<Commands["herd:roster"]["data"]>("herd:roster", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

export function herdResume(
  a: Commands["herd:resume"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:resume"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd, session: a.session };
  if (a.callerPane !== undefined) payload.callerPane = a.callerPane;
  return rtCommand<Commands["herd:resume"]["data"]>("herd:resume", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

/** Closes a herdr pane, one CLI call under the runner's own 15s budget. */
export function herdClose(
  a: Commands["herd:close"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:close"]["data"]>> {
  return rtCommand<Commands["herd:close"]["data"]>("herd:close", { herd: a.herd, job: a.job }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

export function herdFollowUp(
  a: Commands["herd:follow-up"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:follow-up"]["data"]>> {
  return rtCommand<Commands["herd:follow-up"]["data"]>("herd:follow-up", { herd: a.herd, job: a.job }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

/** Three sequential herdr CLI calls (pane get, tab create, pane run), each under the runner's own 15s budget. */
export function herdAttend(
  a: Commands["herd:attend"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:attend"]["data"]>> {
  return rtCommand<Commands["herd:attend"]["data"]>("herd:attend", { herd: a.herd, job: a.job, callerWorkspace: a.callerWorkspace }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 60_000 });
}

/** Closes panes, disposes worktrees and archives the room in one pass; the
    worktree disposals alone can outrun a spawn's budget. */
export function herdWrapUp(
  a: Commands["herd:wrap-up"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:wrap-up"]["data"]>> {
  const payload: Record<string, unknown> = { herd: a.herd };
  for (const k of ["closePanes", "dispose", "deleteJobDirs", "archiveRoom"] as const) if (a[k] !== undefined) payload[k] = a[k];
  return rtCommand<Commands["herd:wrap-up"]["data"]>("herd:wrap-up", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 120_000 });
}

/** Runs `herdr session stop`, one CLI call under the runner's own 15s budget. */
export function herdStopHidden(
  _a: Commands["herd:stop-hidden"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["herd:stop-hidden"]["data"]>> {
  return rtCommand<Commands["herd:stop-hidden"]["data"]>("herd:stop-hidden", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

// ─── Background server (daemon-owned background herdr session) ────────────

/** A cold ensure spawns `herdr server`, waits out bg-service's own 10s
    readyTimeoutMs, then runs its parity probes sequentially -- the 15s
    default budget every other rt-client call inherits can lose that race,
    so this is the one wrapper that widens its own. */
export function bgEnsure(
  a: Commands["bg:ensure"]["payload"] = {},
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["bg:ensure"]["data"]>> {
  const payload: Record<string, unknown> = {};
  if (a.claim !== undefined) payload.claim = a.claim;
  return rtCommand<Commands["bg:ensure"]["data"]>("bg:ensure", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

/** Never ensures/spawns; a plain read of the current state. */
export function bgStatus(o: RtClientOptions = {}): Promise<RtResponse<Commands["bg:status"]["data"]>> {
  return rtCommand<Commands["bg:status"]["data"]>("bg:status", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}

/** Asks the daemon to stop the background server; refuses (ok:false) while any claim is live, naming the owners. */
export function bgStop(o: RtClientOptions = {}): Promise<RtResponse<Commands["bg:stop"]["data"]>> {
  return rtCommand<Commands["bg:stop"]["data"]>("bg:stop", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

/** A cold start probes the login shell for up to 15s, then polls herdr's socket for up to 10s. */
export function herdrStart(o: RtClientOptions = {}): Promise<RtResponse<Commands["herdr:start"]["data"]>> {
  return rtCommand<Commands["herdr:start"]["data"]>("herdr:start", {}, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 30_000 });
}

/** Rings one session's inbox; the daemon answers within the inbox delivery timeout. */
export function inboxRing(
  payload: Commands["inbox:ring"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["inbox:ring"]["data"]>> {
  return rtCommand<Commands["inbox:ring"]["data"]>("inbox:ring", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 5000 });
}

/** One local socket accept under the probe's own short timeout. */
export function inboxProbe(
  payload: Commands["inbox:probe"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["inbox:probe"]["data"]>> {
  return rtCommand<Commands["inbox:probe"]["data"]>("inbox:probe", payload, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 5000 });
}

export function bgRelease(
  a: Commands["bg:release"]["payload"],
  o: RtClientOptions = {},
): Promise<RtResponse<Commands["bg:release"]["data"]>> {
  return rtCommand<Commands["bg:release"]["data"]>("bg:release", { claim: a.claim }, { sockPath: o.sockPath, timeoutMs: o.timeoutMs ?? 10_000 });
}
