/**
 * herd:* ... the shepherd's run registry. Every verb is a composition of
 * existing handlers (gate, chat, agent, worktree) so the herd owns no
 * delivery, CAS, or spawn semantics of its own.
 */
import { chmodSync, existsSync, readFileSync, rmSync } from "fs";
import { join, resolve } from "path";
import type { Logger } from "pino";
import type { Commands, GateQuestion, GateRow, GateStatus, HerdLaneRow, HerdStatusData } from "../../../packages/rt-client/src/commands.ts";
import { formatPaneRef, gatePresentation, parsePaneRef } from "../../../packages/rt-client/src/index.ts";
import type { CommandResult } from "./types.ts";
import type { HerdStore, HerdJobRow, HerdRow } from "../herd-store.ts";
import { admitTree } from "../herd-tree-admission.ts";
import { budgetView, jobBudgets } from "../herd-budgets.ts";
import { classifyScreen, diagnoseVerdict } from "../herd-diagnose.ts";
import { collisions, forgeOf, measureLane, originUrl, realLaneDeps, unknownMerge, type LaneDeps } from "../herd-lanes.ts";
import { readingState } from "../herd-watchdog-adapters.ts";
import { findTreeByPath, loadRegistry, type TreeRecord } from "../../worktree/registry.ts";
import { writePromptFile } from "../../agent-argv/index.ts";
import { fillSpawnSlots } from "../../herd-brief.ts";
import { herdNameOf, herdPrefix, herdSubject, isValidJobName, mintHerdId } from "../herd-store.ts";
import type { GatesStore } from "../gates-store.ts";
import type { RunningRunScan } from "../../runs/store.ts";
import type { createGateHandlers } from "./gate.ts";
import { isValidQuestion } from "./gate.ts";
import type { createChatHandlers } from "./chat.ts";
import type { createAgentHandlers } from "./agent.ts";
import type { herdrRequest } from "../../herdr/client.ts";
import type { HerdrRunner } from "../../agent-herdr.ts";
import { slugifyChatName } from "../../chat-room-name.ts";
import { baseOfHandle } from "../../chat-names.ts";
import { readChatSession, writeChatSession } from "../../chat-session.ts";
import { attendPane } from "../attend.ts";
import type { TrustOutcome } from "../trust-accept.ts";
import { BG_SESSION } from "../bg-service.ts";
import { paneStatusSnapshot, paneStatuses } from "../pane-statuses.ts";
import { injectIntoPane } from "../inject.ts";
import { GATE_MODE_ERROR, parseMode } from "../../gates/mode.ts";
import { opensSlackChat, slackOpenRefused } from "../../slack/format.ts";
import type { BgService } from "../bg-service.ts";
import type { BgClaimsStore } from "../bg-claims-store.ts";

const herdOwner = (herdId: string): string => `herd:${herdId}`;

/** What a spawn's trust check actually established, reported rather than
    swallowed: no modal was in the way, one was accepted and verified gone,
    one is still up (the job is parked at `stuck-at-modal`), or herdr could
    not be read and the pane's state is genuinely unknown. */
export type { TrustOutcome } from "../trust-accept.ts";

export interface HerdDeps {
  store: HerdStore;
  gateStore: Pick<GatesStore, "get" | "markConsumed">;
  gate: Pick<ReturnType<typeof createGateHandlers>, "gate:open" | "gate:list" | "gate:close" | "gate:subscribe" | "gate:subscriptions" | "gate:unsubscribe">;
  chat: Pick<ReturnType<typeof createChatHandlers>, "chat:sign-in" | "chat:sign-out" | "chat:join" | "chat:post" | "chat:dm" | "chat:archive" | "chat:rooms">;
  agent: Pick<ReturnType<typeof createAgentHandlers>, "agent:start">;
  worktree: { "worktree:provision": (payload: any) => Promise<any>; "worktree:dispose": (payload: any) => Promise<any> };
  runWorktree: (runId: string) => string | null;
  /** Live-run lookup by worktree path, for herd:close's advisory warning; wired from `findRunningRunByWorktree` in lib/runs/store.ts. */
  findRunningRunByWorktree: (worktree: string) => RunningRunScan;
  /** The chat identity a session already holds, or null; wired from `presenceForSession` in lib/state/presence-store.ts. */
  presenceIdentityForSession: (session: string) => { handle: string; baseHandle: string; name: string } | null;
  /** Mints a worker identity whose display name is the job name, bound to no session yet; wired from `mintIdentity` in lib/state/identity-store.ts. */
  mintWorkerId: (job: string) => string;
  /** Display names for ids, every missing id mapping to itself; wired from `identityNames` in lib/state/identity-store.ts. */
  identityNames: (ids: Iterable<string>) => Map<string, string>;
  /** The id a typed name or id reaches; wired from `resolveHandle` in lib/state/identity-store.ts. */
  resolveHandle: (x: string) => string;
  /** Whether the shepherd session's own inbox socket is currently accepting connections; wired from `probeInboxReachability` in lib/daemon/inbox.ts over `resolveInbox`'s binding. */
  probeInbox: (session: string) => Promise<"reachable" | "unreachable">;
  herdr: typeof herdrRequest;
  herdrRunnerFor: (socket: string | null) => HerdrRunner;
  lifecycle: { connected(socket: string | null): boolean; watch(socket: string): void; sweepClaims(): Promise<void> };
  bg: BgService;
  claims: BgClaimsStore;
  jobsRoot: string;
  /** The daemon's herd watchdog, read for herd:status's per-job ladder; absent
      when no watchdog is wired (tests, a daemon booting without one). */
  watchdog?: { annotations(herd: string, job: string): { strikes: number; lastPokeAt: number | null } | null };
  /** Registered trees, for `herd:spawn {tree}` and `herd:respawn`; defaults to lib/worktree/registry.ts. */
  registry?: { load(repo: string): TreeRecord[]; byPath(path: string): { repoName: string; tree: string } | null };
  /** The visible screen text of a bare pane id on a herdr socket, or null when it cannot be read; defaults to herdr's `pane.read`. */
  paneScreen?: (pane: string, socket: string | null) => Promise<string | null>;
  /** Types a line into a pane for `herd:nudge`; defaults to lib/daemon/inject.ts. */
  inject?: typeof injectIntoPane;
  /** Git and forge reads for `herd:lanes`; defaults to lib/daemon/herd-lanes.ts. */
  lanes?: LaneDeps;
  log: Logger;
}

export const SHEPHERD_HANDLE = "shepherd";
export const SYSTEM_HANDLE = "herdr";
export const MILESTONE_OPTIONS = ["Approve", "Revise", "Spawn a reviewer"] as const;

/** Herd questions only: every other gate (MR review, pipeline, board) carries
    rich option text through the shared gate store, so this cap never moves
    into gate:open or normalizeGateQuestions. */
export const HERD_OPTION_LABEL_MAX = 60;

/** The chat_* MCP tools resolve identity only from the session file, which
    only the CLI's sign-in writes; a session the daemon signed in has no file
    unless it is written here. A file already naming this handle is kept (it
    may carry the CLI's room and cwd); one naming another handle is stale and
    would make every chat_* call act as a handle the session no longer owns. */
function recordChatSession(log: Logger, sessionId: string, identity: { handle: string; baseHandle: string; name: string }): void {
  try {
    const existing = readChatSession(sessionId);
    if (existing?.handle === identity.handle && existing.name === identity.name) return;
    writeChatSession({ ...existing, sessionId, ...identity, signedInAt: Date.now() });
  } catch (err) {
    log.warn({ err, sessionId }, "herd: could not write the chat session file; chat_* tools will not resolve this session");
  }
}
const RECOMMENDED_TAIL = /\s*\(\s*recommended\s*\)\s*$/i;

function overlongOptionLabel(questions: GateQuestion[]): string | undefined {
  for (const q of questions) {
    for (const o of q.options ?? []) {
      const label = (typeof o === "string" ? o : (o.label || o.value)).replace(RECOMMENDED_TAIL, "");
      if (label.length > HERD_OPTION_LABEL_MAX) {
        return `option label "${label.slice(0, 20)}..." is ${label.length} characters (max ${HERD_OPTION_LABEL_MAX}) in question "${q.id}": give each option a short label and put the detail in its description ({"value","label","description"})`;
      }
    }
  }
  return undefined;
}

const HERD_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
// The old in-spawn retry's budget, now passed to agent:start's own trust
// driver (RT-156) as trustWaitMs instead of running a second driver here.
const TRUST_BUDGET_MS = 15_000;
// The job statuses that only a running claude reaches, and therefore the only
// ones whose missing agent proves the worker session died rather than never
// having started.
const LIVE_WORKER_STATUSES: ReadonlySet<string> = new Set(["active", "at-gate", "at-milestone"]);
// `unknown` is absent so a forge outage cannot spend the budget.
const UNMERGED_STATES: ReadonlySet<HerdLaneRow["merge"]["state"]> = new Set(["open", "closed", "none"]);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
/** A bare pane id headed into a gate's `pane` field: formatted per the herd's
    hidden-ness so the ref rides addressably wherever that field surfaces
    (display, focus/resume, and now `origin.paneId`). */
const refPane = (bare: string | undefined, hidden: boolean): string | undefined => (bare ? formatPaneRef(bare, hidden ? "bg" : "visible") : undefined);

/** herd:ask/milestone's origin: a resolvable pane names it, with the shared
    presentation rule deciding whether the question fits the native form
    (gate-push's Escape seam dismisses it there) or must wait for an answer
    from elsewhere. No resolvable pane (no --pane, no job.pane on record)
    means no origin at all, and owner derivation falls back to human as
    before. Callers still nudge the worker's session regardless of
    presentation: gate-push delivers only to nudge.session, and that push is
    a herd worker's only wake after it ends its turn on `rt herd ask` --
    herd workers never run `rt gate wait`. Malformed questions skip
    presentation (default "wait") rather than call gatePresentation, which
    assumes shape gate:open has not yet validated; gate:open's own question
    check runs right after and is what actually refuses them. */
const herdOrigin = (paneRef: string | undefined, session: string, questions: GateQuestion[]): { paneId: string; presentation: "form" | "wait" | "kit" } | undefined =>
  paneRef
    ? { paneId: paneRef, presentation: Array.isArray(questions) && questions.every(isValidQuestion) ? gatePresentation({ paneId: paneRef, sessionId: session, questions }) : "wait" }
    : undefined;

export function workspaceLabel(herdId: string): string { return `herd: ${herdId}`; }
export function roomName(herdId: string): string { return slugifyChatName(`herd-${herdId}`)!; }
export function jobDir(jobsRoot: string, herdId: string, job: string): string { return join(jobsRoot, herdId, job); }

export function createHerdHandlers(deps: HerdDeps) {
  const { store, log } = deps;
  const lanes = deps.lanes ?? realLaneDeps;
  const registry = deps.registry ?? { load: loadRegistry, byPath: findTreeByPath };
  const readScreen = deps.paneScreen ?? (async (pane: string, socket: string | null): Promise<string | null> => {
    const res = await deps.herdr<{ read?: { text?: unknown } }>("pane.read", { pane_id: pane, source: "visible" }, socket ? { sockPath: socket } : {});
    const text = res.ok ? res.result?.read?.text : undefined;
    return typeof text === "string" ? text : null;
  });
  async function paneScreen(pane: string, socket: string | null): Promise<string | null> {
    try {
      return await readScreen(pane, socket);
    } catch (err) {
      log.warn({ err, pane }, "herd diagnose: the screen read threw; classifying nothing");
      return null;
    }
  }

  /** Registers both the prefix row (herd:<id>/*, for the shepherd's own job
      gates) and the owner row (routes any gate whose `owner` is this herd,
      regardless of subject -- e.g. a run gate spawned by a job) BEFORE
      dropping `priorSession`'s matching rows -- the herd's shepherdSession
      before this call, passed by the resume caller only. Create-before-delete
      is safe here (never a spurious no-op re-subscribe) because the store's
      dedupe key is (scope, subjectPrefix, ownerRef, session) and `session`
      always differs from `priorSession` when there is one to replace.
      Ordering this way means a failed replacement leaves the prior
      subscription intact instead of a session with no fan-out at all: if the
      owner row fails, the just-created prefix row is rolled back and the
      prior rows are never touched. Prior-row removal is scoped to that ONE
      session deliberately: any OTHER session's herd-prefix or owner
      subscription (a manual `rt gate subscribe`, a board relay) is a
      legitimate co-observer and must survive a resume it had no part in. */
  async function subscribeShepherd(herdId: string, session: string, priorSession?: string | null): Promise<CommandResult<"gate:subscribe">> {
    const ownerRef = herdOwner(herdId);
    const prefix = herdPrefix(herdId);

    const prefixSub = await deps.gate["gate:subscribe"]({ subjectPrefix: prefix, session });
    if (!prefixSub.ok) return prefixSub;
    const ownerSub = await deps.gate["gate:subscribe"]({ scope: "owner", ownerRef, subjectPrefix: "", session });
    if (!ownerSub.ok) {
      await deps.gate["gate:unsubscribe"]({ id: prefixSub.data.id });
      return ownerSub;
    }

    if (priorSession && priorSession !== session) {
      const prior = await deps.gate["gate:subscriptions"]({ live: true, session: priorSession });
      if (prior.ok) {
        for (const sub of prior.data.subscriptions) {
          const sameHerd = sub.scope === "owner" ? sub.ownerRef === ownerRef : sub.subjectPrefix === prefix;
          if (sameHerd) await deps.gate["gate:unsubscribe"]({ id: sub.id });
        }
      }
    }
    return prefixSub;
  }

  async function unreadFor(handle: string, room: string): Promise<number> {
    const res = await deps.chat["chat:rooms"]({ handle });
    if (!res.ok) return 0;
    const row = (res.data.rooms as Array<{ room: string; unread: number }>).find((r) => r.room === room);
    return row?.unread ?? 0;
  }

  type GateListing = { ok: true; data: GateRow[] } | { ok: false; error: string };

  /** Parked gates are still answerable (gates-store has no unpark), so the shepherd's answer path lists them too. */
  const liveGateFilter = (includeParked: boolean): Pick<Commands["gate:list"]["payload"], "open" | "status"> =>
    includeParked ? { status: ["open", "parked"] } : { open: true };

  async function readOpenHerdGates(herdId: string, includeParked = false): Promise<GateListing> {
    return readEveryGate({ ...liveGateFilter(includeParked), subjectPrefix: herdPrefix(herdId) });
  }

  async function openHerdGates(herdId: string): Promise<GateRow[]> {
    const res = await readOpenHerdGates(herdId);
    return res.ok ? res.data : [];
  }

  async function readHerdRunGates(herdId: string, includeParked = false): Promise<GateListing> {
    const runs = await readEveryGate({ ...liveGateFilter(includeParked), subjectPrefix: "run:" });
    if (!runs.ok) return runs;
    const trees = new Set(store.jobs(herdId).map((j) => j.worktree));
    return {
      ok: true,
      data: runs.data.filter((g) => {
        const wt = deps.runWorktree(g.subject.slice("run:".length));
        return wt !== null && trees.has(wt);
      }),
    };
  }

  /** Open `run:*` gates whose worktree belongs to one of this herd's jobs --
      shared by `herd:gates` (its own listing) and `herd:resume` (its count
      of what a resumed shepherd is on the hook for). */
  async function listHerdRunGates(herdId: string): Promise<GateRow[]> {
    const res = await readHerdRunGates(herdId);
    return res.ok ? res.data : [];
  }

  async function statusData(herdId: string): Promise<HerdStatusData | null> {
    const herd = store.get(herdId);
    if (!herd) return null;
    const [panes, gates, unread, subs, pushState] = await Promise.all([
      paneStatuses(deps.herdr, herd.herdrSocket), openHerdGates(herdId), unreadFor(herd.shepherdHandle, herd.room),
      deps.gate["gate:subscriptions"]({ session: herd.shepherdSession }),
      deps.probeInbox(herd.shepherdSession),
    ]);
    const jobRows = store.jobs(herdId);
    const names = deps.identityNames([herd.shepherdHandle, ...jobRows.map((j) => j.handle)]);
    const jobs = jobRows.map((j: HerdJobRow) => {
      const last = j.lastGate ? deps.gateStore.get(j.lastGate) : null;
      const paneRow = j.pane ? (panes.get(parsePaneRef(j.pane).paneId) ?? null) : null;
      const ladder = deps.watchdog?.annotations(herdId, j.name) ?? null;
      return {
        ...j,
        handleName: names.get(j.handle) ?? j.handle,
        // Round-trip rule: the row stores the addressable ref (agent:start
        // formats bg spawns; formatPaneRef is idempotent so pre-ref rows and
        // visible bares both come out addressable). The snapshot map keys on
        // the bare id, so the lookup parses.
        pane: j.pane ? formatPaneRef(j.pane, herd.hidden ? "bg" : "visible") : j.pane,
        openGate: gates.find((g) => g.subject === herdSubject(herdId, j.name))?.id ?? null,
        paneStatus: paneRow?.status ?? null,
        // A jetsam sweep kills claude and leaves its pane shell running, so
        // the job goes on reading active with nothing behind it.
        // Only statuses claude itself reached count: `spawning` and
        // `stuck-at-modal` legitimately have no agent yet, and a finished job
        // is expected to have none.
        sessionDead: paneRow === null ? null : LIVE_WORKER_STATUSES.has(j.status) && paneRow.agent !== "claude",
        lastGateStatus: last?.status ?? null,
        lastGateDelivery: last?.delivery?.outcome ?? null,
        // released means a lost answer CAS whose pane already reconciled the
        // winning answer -- settled the same as a stamped consumedAt.
        lastGateConsumed: last?.status === "answered" && last.nudge ? last.consumedAt !== null || last.released : null,
        // Off the wire entirely when the job holds no ladder: a null here
        // would read as "the watchdog looked and found nothing", which is
        // also what an unwired watchdog would send.
        ...(ladder ? { watchdog: ladder } : {}),
      };
    });
    // A dead row is the shepherd's cue to resume, so the live-only query would
    // hide the very state `renderStatus` prints DEAD for.
    const mine = subs.ok ? subs.data.subscriptions.filter((s) => s.subjectPrefix === herdPrefix(herdId)) : [];
    const subRow = mine.findLast((s) => !s.dead) ?? mine.at(-1) ?? null;
    // Run-gate pushes land on the owner-scoped row, never the prefix row
    // (fanOut's first-match dedupe stops at whichever row matches first), so
    // the freshest delivery for this herd can be sitting on either row.
    const ownerRows = subs.ok ? subs.data.subscriptions.filter((s) => s.scope === "owner" && s.ownerRef === herdOwner(herdId)) : [];
    const ownerRow = ownerRows.findLast((s) => !s.dead) ?? ownerRows.at(-1) ?? null;
    const pushDelivery =
      subRow?.lastDelivery && ownerRow?.lastDelivery
        ? (subRow.lastDelivery.at >= ownerRow.lastDelivery.at ? subRow.lastDelivery : ownerRow.lastDelivery)
        : (subRow?.lastDelivery ?? ownerRow?.lastDelivery ?? null);
    return {
      herd: { ...herd, shepherdName: names.get(herd.shepherdHandle) ?? herd.shepherdHandle }, jobs, unread,
      lifecycleConnected: deps.lifecycle.connected(herd.herdrSocket),
      hiddenUp: herd.hidden ? await deps.bg.up() : null,
      subscription: subRow ? { id: subRow.id, dead: subRow.dead, lastDelivery: subRow.lastDelivery } : null,
      push: { state: pushState, lastDelivery: pushDelivery },
    };
  }

  /** Never throws: a pane that cannot be closed (herdr gone, stale binary,
      non-zero exit) must not block the caller's own bookkeeping. */
  async function closePane(socket: string | null, pane: string, context: Record<string, unknown>): Promise<boolean> {
    try {
      // The row stores the addressable ref (bg:-prefixed on a hidden herd);
      // the herdr CLI only knows the bare pane id.
      const r = await deps.herdrRunnerFor(socket)(["pane", "close", parsePaneRef(pane).paneId]);
      if (r.exitCode === 0) return true;
      log.warn({ ...context, pane, exitCode: r.exitCode }, "herd: pane close failed");
    } catch (err) {
      log.warn({ err, ...context, pane }, "herd: pane close threw");
    }
    return false;
  }

  /** Writes a given brief to the job's dir, or reads back the stored one. */
  function resolveBrief(herdId: string, name: string, given: string | undefined): { ok: true; text: string } | { ok: false; error: string } {
    const dir = jobDir(deps.jobsRoot, herdId, name);
    const briefPath = join(dir, "job.md");
    if (opensSlackChat(given)) return slackOpenRefused();
    if (given) { writePromptFile(dir, "job.md", given); return { ok: true, text: given }; }
    if (!existsSync(briefPath)) return { ok: false, error: `no brief: pass --brief <file> (none stored at ${briefPath})` };
    // The read-back path tightens modes without rewriting the only copy of the brief.
    chmodSync(dir, 0o700);
    chmodSync(briefPath, 0o600);
    const text = readFileSync(briefPath, "utf8");
    return opensSlackChat(text) ? slackOpenRefused() : { ok: true, text };
  }

  /** The launch spawn and respawn share; they differ only in where the worktree comes from. */
  async function launchJob(
    herd: HerdRow, name: string,
    o: { worktree: string; branch: string | null; tree: string | null; disposable: boolean; prompt: string; model: string | null; effort: string | null; account: string | null; gateMode?: string },
  ): Promise<{ ok: true; data: Omit<Commands["herd:spawn"]["data"], "wasOnDeck"> } | { ok: false; error: string }> {
    const herdId = herd.id;
    const { worktree, branch, tree } = o;
    const shepherdName = deps.identityNames([herd.shepherdHandle]).get(herd.shepherdHandle) ?? herd.shepherdHandle;
    const prompt = fillSpawnSlots(o.prompt, { "shepherd handle": shepherdName, "shepherd id": herd.shepherdHandle });

    const prior = store.getJob(herdId, name);
    // agent:start dedups on the tab label and would focus the dead tab
    // instead of launching; the old pane goes first.
    if (prior?.pane) await closePane(herd.herdrSocket, prior.pane, { herd: herdId, job: name });

    const workerId = deps.mintWorkerId(name);
    // The prior pane is closed above, so the row must not go on naming it
    // while agent:start decides whether there is a new one.
    store.upsertJob({
      herd: herdId, name, worktree, branch, tree, handle: workerId, status: "spawning", disposable: o.disposable,
      pane: null, agentSession: null, agentId: null, model: o.model, effort: o.effort, account: o.account,
    });
    const started = await deps.agent["agent:start"]({
      // Pinned, never inherited from the agent.provider default: a worker
      // depends on claude-only machinery (the reserved chat handle
      // chat:sign-in binds presence to, and the gate-fork --settings hook),
      // so a global codex default would silently degrade every herd. codex
      // workers are a separate change.
      provider: "claude",
      repo: herd.repo, cwd: worktree, prompt, surface: "herdr",
      ...(o.model && { model: o.model }), ...(o.effort && { effort: o.effort }), ...(o.account && { account: o.account }),
      label: name, caller: `herd:${herdId}`, workspace: herd.workspace, tab: name, handle: workerId,
      subject: herdSubject(herdId, name),
      // The human-todos mod hands the worker's to-dos to the shepherd's pane, labelled with the job.
      env: {
        HERD_ID: herdId, HERD_JOB: name, HERD_ROOM: herd.room,
        HUMAN_TODOS_FORWARD_TO: herd.shepherdSession, HUMAN_TODOS_FORWARD_LABEL: name,
        ...(o.gateMode && { RT_GATE_MODE: o.gateMode }),
      },
      ...(herd.herdrSocket && { herdrSocket: herd.herdrSocket }),
      // Longer than agent:start's own interactive default: a herd worker's
      // pane is mid worktree-provision when the dialog paints, and the old
      // in-spawn retry gave it 15s before parking stuck-at-modal.
      trustWaitMs: TRUST_BUDGET_MS,
    });
    if (!started.ok) {
      // The replaced session's gates settle by that session id on the next
      // successful launch, so the row keeps naming it until one exists.
      store.upsertJob({ herd: herdId, name, worktree, branch, tree, handle: workerId, status: "spawning", agentSession: prior?.agentSession ?? null, agentId: prior?.agentId ?? null });
      return started;
    }
    const rec = started.data;
    store.upsertJob({ herd: herdId, name, worktree, branch, tree, handle: workerId, status: "spawning", pane: rec.paneId ?? null, agentSession: rec.sessionId, agentId: rec.id });

    // Chat identity first: the trust wait can spend its whole budget, and a
    // worker with no handle can neither report nor be reached meanwhile.
    const signIn = await deps.chat["chat:sign-in"]({ sessionId: rec.sessionId, continue: workerId, pane: rec.paneId, cwd: worktree, noRoom: true });
    if (!signIn.ok) log.warn({ herd: herdId, job: name, error: signIn.error }, "herd: worker chat sign-in failed; reports will not deliver until it signs in");
    const handle = signIn.ok ? signIn.data.handle : workerId;
    if (signIn.ok) recordChatSession(log, rec.sessionId, { handle, baseHandle: signIn.data.baseHandle, name: signIn.data.name });
    const joined = await deps.chat["chat:join"]({ room: herd.room, handle, pane: rec.paneId, cwd: worktree });
    if (!joined.ok) log.warn({ herd: herdId, job: name, error: joined.error }, "herd: worker room join failed");
    if (handle !== workerId) store.upsertJob({ herd: herdId, name, worktree, branch, tree, handle, status: "spawning" });

    // agent:start drives the dialog for every claude pane it launches
    // (RT-156); a non-claude provider's record carries no outcome at all.
    const trust: TrustOutcome = rec.trust ?? "none";
    // Parked, not just logged: a worker still on the modal has not read its
    // brief, and `spawning` would read as a launch merely in progress.
    // herd-lifecycle clears it back to active the moment herdr detects the
    // agent, so a hand-accepted modal needs no second command.
    if (trust === "stuck") store.setJobStatus(herdId, name, "stuck-at-modal");

    const paneRef = rec.paneId ? formatPaneRef(rec.paneId, herd.hidden ? "bg" : "visible") : "";
    return { ok: true, data: { herd: herdId, job: name, pane: paneRef, worktree, branch, tree, agentId: rec.id, sessionId: rec.sessionId, handle, trust } };
  }

  /** The key a reviewer round counts under: the artifact of the job's latest milestone, or "" before its first. */
  async function latestMilestoneArtifact(herdId: string, job: string): Promise<string> {
    const res = await deps.gate["gate:list"]({ subject: herdSubject(herdId, job), kind: "milestone" });
    const last = res.ok ? res.data.gates.reduce<GateRow | null>((a, g) => (!a || g.openedAt >= a.openedAt ? g : a), null) : null;
    const artifact = last?.meta?.artifact;
    return typeof artifact === "string" ? artifact : "";
  }

  /** Every page of a gate listing: gate:list caps a page, and answered gates
      linger until retention, so one page can miss the newest rows. The store
      returns the table head as the cursor once a page is short, so the loop
      ends on the first empty page. */
  async function readEveryGate(filter: Omit<Commands["gate:list"]["payload"], "cursor">): Promise<GateListing> {
    const all: GateRow[] = [];
    let cursor: number | undefined;
    for (;;) {
      const res = await deps.gate["gate:list"]({ ...filter, ...(cursor !== undefined && { cursor }) });
      if (!res.ok) return { ok: false, error: res.error };
      if (res.data.gates.length === 0) return { ok: true, data: all };
      all.push(...res.data.gates);
      cursor = res.data.cursor;
    }
  }

  async function listEveryGate(filter: Omit<Commands["gate:list"]["payload"], "cursor">): Promise<GateRow[]> {
    const res = await readEveryGate(filter);
    return res.ok ? res.data : [];
  }

  /** `herd:answer` consumes a gate only for the session it nudges, so the
      replaced session's gates could never settle on their own: open ones
      close as abandoned (the new worker re-asks), answered ones are stamped
      consumed so neither the watchdog nor a nudge chases them. */
  async function settleSessionGates(herdId: string, job: HerdJobRow): Promise<{ closed: string[]; consumed: string[] }> {
    const settled = { closed: [] as string[], consumed: [] as string[] };
    const session = job.agentSession;
    if (!session) return settled;
    const status: GateStatus[] = ["open", "parked", "answered"];
    const [own, runs] = await Promise.all([
      listEveryGate({ subject: herdSubject(herdId, job.name), status }),
      listEveryGate({ subjectPrefix: "run:", status }),
    ]);
    const gates = [
      ...own,
      ...runs.filter((g) => deps.runWorktree(g.subject.slice("run:".length)) === job.worktree),
    ].filter((g) => g.nudge?.session === session);
    for (const g of gates) {
      if (g.status === "answered") {
        if (g.consumedAt === null && !g.released && deps.gateStore.markConsumed(g.id)) settled.consumed.push(g.id);
        continue;
      }
      const closed = await deps.gate["gate:close"]({ id: g.id, reason: "abandoned" });
      if (closed.ok) settled.closed.push(g.id);
      else log.warn({ herd: herdId, job: job.name, gate: g.id, error: closed.error }, "herd respawn: could not close the old session's gate");
    }
    return settled;
  }

  function isJobGate(gate: Pick<GateRow, "subject">, herdId: string, job: HerdJobRow): boolean {
    if (gate.subject === herdSubject(herdId, job.name)) return true;
    return gate.subject.startsWith("run:") && deps.runWorktree(gate.subject.slice("run:".length)) === job.worktree;
  }

  /** The job's pane reading and its open gates. A pane herdr cannot snapshot
      is unknown, never gone, and a failed gate listing leaves an open form
      unknown, so the caller refuses rather than guesses. */
  async function readJobPane(herd: HerdRow, job: HerdJobRow): Promise<
    { ok: true; bare: string | null; paneState: ReturnType<typeof readingState> | null; gates: GateRow[] } | { ok: false; error: string }
  > {
    const bare = job.pane ? parsePaneRef(job.pane).paneId : null;
    const [panes, own, runs] = await Promise.all([
      bare ? paneStatusSnapshot(deps.herdr, herd.herdrSocket) : null, readOpenHerdGates(herd.id), readHerdRunGates(herd.id),
    ]);
    if (bare && !panes) return { ok: false, error: `herdr is unreachable on ${herd.herdrSocket ?? "the default socket"}; the pane's state is unknown` };
    const unlisted = (why: string) => ({ ok: false as const, error: `could not list the job's open gates (${why}); whether a form is open is unknown` });
    if (!own.ok) return unlisted(own.error);
    if (!runs.ok) return unlisted(runs.error);
    const paneState = bare && panes ? readingState(panes.get(bare)) : null;
    return { ok: true, bare, paneState, gates: [...own.data, ...runs.data].filter((g) => isJobGate(g, herd.id, job)) };
  }

  /** One job per worktree measures it: the tree holder, else the earliest
      row. Every other non-closed job sharing that worktree is a guest. */
  function laneHosts(jobs: HerdJobRow[]): HerdJobRow[] {
    const hosts = new Map<string, HerdJobRow>();
    for (const j of [...jobs].sort((a, b) => a.createdAt - b.createdAt)) {
      const held = hosts.get(j.worktree);
      if (!held || (held.tree === null && j.tree !== null)) hosts.set(j.worktree, j);
    }
    return jobs.filter((j) => hosts.get(j.worktree) === j);
  }

  /** The merge state of the branch checked out in the worktree now: the row's
      spawn-time branch goes stale once a worker moves to a follow-up branch. */
  async function laneMerge(job: HerdJobRow): Promise<{ branch: string | null; merge: HerdLaneRow["merge"] }> {
    const forge = forgeOf(await originUrl(lanes, job.worktree).catch(() => undefined));
    const head = await lanes.git(job.worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null);
    if (!head || head.exitCode !== 0) return { branch: null, merge: unknownMerge(forge, "git could not read the worktree's checked-out branch") };
    const branch = head.stdout.trim();
    if (!branch || branch === "HEAD") return { branch: null, merge: unknownMerge(forge, "no branch checked out") };
    try {
      return { branch, merge: await lanes.merge(job.worktree, branch) };
    } catch (err) {
      return { branch, merge: unknownMerge(forge, err) };
    }
  }

  function uniqueHerdId(name: string): string {
    const base = mintHerdId(name);
    if (!store.get(base)) return base;
    for (let n = 2; ; n++) { const id = `${base}-${n}`; if (!store.get(id)) return id; }
  }

  return {
    "herd:start": async (raw: unknown): Promise<CommandResult<"herd:start">> => {
      const p = raw as Commands["herd:start"]["payload"] | undefined;
      const name = str(p?.name); const repo = str(p?.repo); const session = str(p?.session);
      if (!name || !HERD_NAME_RE.test(name)) return { ok: false, error: `invalid herd name "${p?.name ?? ""}" (must match ${HERD_NAME_RE})` };
      if (!repo) return { ok: false, error: "missing repo" };
      if (!session) return { ok: false, error: "missing session (run inside a Claude Code session, or pass --session)" };
      const hidden = p?.hidden === true;
      const id = uniqueHerdId(name);
      const room = roomName(id);
      let herdrSocket: string | null = null;
      // Awaited before the store row exists, so a failed hidden start leaves
      // no half-registered herd behind.
      if (hidden) {
        const ensured = await deps.bg.ensure();
        herdrSocket = ensured.socket;
      }

      let identity = deps.presenceIdentityForSession(session);
      if (!identity) {
        const signIn = await deps.chat["chat:sign-in"]({ sessionId: session, baseHandle: SHEPHERD_HANDLE, noRoom: true });
        if (!signIn.ok) return signIn;
        identity = { handle: signIn.data.handle, baseHandle: signIn.data.baseHandle, name: signIn.data.name };
      }
      const handle = identity.handle;
      recordChatSession(log, session, identity);
      const join = await deps.chat["chat:join"]({ room, handle });
      if (!join.ok) return join;

      const sub = await subscribeShepherd(id, session);
      if (!sub.ok) return sub;
      store.create({ id, repo, room, workspace: workspaceLabel(id), shepherdSession: session, shepherdHandle: handle, herdrSocket, hidden });
      store.setShepherd(id, { session, handle, pane: p?.callerPane ?? null });
      // The claim is only worth registering once the herd row it belongs to
      // actually exists: any earlier failure returns before this line, so
      // there is no half-created herd to leave an orphaned claim behind for.
      if (hidden) deps.claims.claim(herdOwner(id));
      if (herdrSocket) deps.lifecycle.watch(herdrSocket);
      log.info({ herd: id, room, hidden }, "herd started");
      return { ok: true, data: { herd: id, room, workspace: workspaceLabel(id), subscription: sub.data.id, handle, hidden } };
    },

    "herd:resume": async (raw: unknown): Promise<CommandResult<"herd:resume">> => {
      const p = raw as Commands["herd:resume"]["payload"] | undefined;
      const herdId = str(p?.herd); const session = str(p?.session);
      if (!herdId || !session) return { ok: false, error: "herd and session are required" };
      const herd = store.get(herdId);
      if (!herd) return { ok: false, error: `unknown herd "${herdId}"` };
      const sub = await subscribeShepherd(herdId, session, herd.shepherdSession);
      if (!sub.ok) return sub;
      // signIn refuses to continue an id live in another session; resume is
      // the one takeover, so the replaced shepherd session gives it up first.
      if (herd.shepherdSession !== session) {
        const out = await deps.chat["chat:sign-out"]({ sessionId: herd.shepherdSession });
        if (!out.ok) log.warn({ herd: herdId, error: out.error }, "herd resume: could not sign the prior shepherd session out");
      }
      // A legacy id with no identity row resolves by name, which can reach
      // another herd's newer shepherd; only an id that resolves to itself is
      // this herd's own to continue.
      const stored = herd.shepherdHandle;
      const request = deps.resolveHandle(stored) === stored ? { continue: stored } : { baseHandle: baseOfHandle(stored) };
      const signIn = await deps.chat["chat:sign-in"]({ sessionId: session, ...request, noRoom: true });
      if (!signIn.ok) return signIn;
      if (!signIn.data.continued) {
        const why = "continue" in request ? "the shepherd id is live elsewhere" : "the stored shepherd id resolves to another identity";
        log.warn({ herd: herdId, expected: stored, got: signIn.data.handle }, `herd resume: ${why}; resumed under a new one`);
      }
      const handle = signIn.data.handle;
      recordChatSession(log, session, { handle, baseHandle: signIn.data.baseHandle, name: signIn.data.name });
      const join = await deps.chat["chat:join"]({ room: herd.room, handle });
      if (!join.ok) return join;
      store.setShepherd(herdId, { session, handle, pane: p?.callerPane ?? null });
      const status = (await statusData(herdId))!;
      const gates = [...(await openHerdGates(herdId)), ...(await listHerdRunGates(herdId))];
      return { ok: true, data: { subscription: sub.data.id, gates, unread: status.unread, status, handle } };
    },

    "herd:status": async (raw: unknown): Promise<CommandResult<"herd:status">> => {
      const herdId = str((raw as { herd?: unknown } | undefined)?.herd);
      if (!herdId) return { ok: false, error: "herd is required" };
      const data = await statusData(herdId);
      return data ? { ok: true, data } : { ok: false, error: `unknown herd "${herdId}"` };
    },

    "herd:list": async (raw: unknown): Promise<CommandResult<"herd:list">> => {
      const all = (raw as { all?: unknown } | undefined)?.all === true;
      const rows = all ? store.list() : store.list({ status: "active" });
      const names = deps.identityNames(rows.map((h) => h.shepherdHandle));
      return { ok: true, data: { herds: rows.map((h) => ({ ...h, shepherdName: names.get(h.shepherdHandle) ?? h.shepherdHandle, jobs: store.jobs(h.id).length })) } };
    },

    "herd:roster": async (_raw?: unknown): Promise<CommandResult<"herd:roster">> => {
      const rows = store.list().map((h) => ({ herd: h, jobs: store.jobs(h.id) }));
      const names = deps.identityNames(rows.flatMap(({ herd, jobs }) => [herd.shepherdHandle, ...jobs.map((j) => j.handle)]));
      const nameOf = (handle: string) => names.get(handle) ?? handle;
      return {
        ok: true,
        data: {
          herds: rows.map(({ herd, jobs }) => ({
            id: herd.id, name: herdNameOf(herd.id), room: herd.room, status: herd.status,
            shepherdHandle: herd.shepherdHandle, shepherdName: nameOf(herd.shepherdHandle),
            workers: jobs.map((j) => ({ job: j.name, handle: j.handle, name: nameOf(j.handle) })),
          })),
        },
      };
    },

    "herd:close": async (raw: unknown): Promise<CommandResult<"herd:close">> => {
      const p = raw as Commands["herd:close"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job);
      if (!herdId || !name) return { ok: false, error: "herd and job are required" };
      const herd = store.get(herdId);
      const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      if (job.pane) await closePane(herd.herdrSocket, job.pane, { herd: herdId, job: name });
      store.setJobStatus(herdId, name, "closed");
      // Advisory, not a refusal: an abandoned run is resumable, so a running
      // pipeline in the job's worktree is worth flagging but never blocks close.
      // A scan that could not finish gets the same advisory treatment: warn
      // rather than silently reading it as "nothing running".
      const scan = deps.findRunningRunByWorktree(job.worktree);
      const warning =
        scan.kind === "match"
          ? `job worktree has running run ${scan.run.id} at ${scan.run.currentStage}; finish it or run: rt runs abandon ${scan.run.id}`
          : scan.kind === "incomplete"
            ? "could not verify runs; check manually"
            : undefined;
      return { ok: true, data: { job: name, status: "closed", ...(warning && { warning }) } };
    },

    "herd:spawn": async (raw: unknown): Promise<CommandResult<"herd:spawn">> => {
      const p = raw as Commands["herd:spawn"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job);
      if (!herdId || !name) return { ok: false, error: "herd and job are required" };
      if (!isValidJobName(name)) return { ok: false, error: `invalid job name "${name}" (must match ^[a-z][a-z0-9_-]{0,31}$)` };
      const herd = store.get(herdId);
      if (!herd) return { ok: false, error: `unknown herd "${herdId}"` };
      const treeName = str(p?.tree);
      if (treeName && str(p?.dir)) return { ok: false, error: "pass tree or dir, not both" };

      const gateMode = str(p?.gateMode);
      if (gateMode !== undefined && parseMode(gateMode) !== gateMode) return { ok: false, error: GATE_MODE_ERROR };

      const prompt = resolveBrief(herdId, name, str(p?.brief));
      if (!prompt.ok) return prompt;

      const prior = store.getJob(herdId, name);
      // tree marks a tree rt provisioned or admitted for this job, which trust
      // decisions and wrap-up's disposal key on, so it carries over only to a
      // respawn that stays in that same tree.
      let worktree = str(p?.dir); let branch: string | null = prior?.branch ?? null;
      const sameTree = worktree !== undefined && prior !== null && resolve(worktree) === resolve(prior.worktree);
      if (sameTree) worktree = prior.worktree;
      let tree: string | null = sameTree ? prior.tree : null;
      // null = no provisioning happened (--dir or a tree); false is the
      // cold-create case the caller should announce, since it can take minutes.
      let wasOnDeck: boolean | null = null;
      let host: HerdJobRow | undefined;
      if (treeName) {
        const admitted = admitTree(registry.load(herd.repo).find((t) => t.name === treeName), treeName);
        if (!admitted.ok) return admitted;
        worktree = admitted.tree.path; branch = admitted.tree.branch;
        host = store.jobs(herdId).find((j) => j.name !== name && j.status !== "closed" && (j.tree === treeName || j.worktree === admitted.tree.path));
        // A guest's row never names the tree, so wrap-up cannot dispose the
        // host's tree through it.
        tree = host ? null : treeName;
      } else if (!worktree) {
        const prov = await deps.worktree["worktree:provision"]({ repoName: herd.repo, branch: name, disposal: "job", owner: `herd:${herdId}` });
        if (!prov.ok) return { ok: false, error: `provision failed: ${prov.error}` };
        worktree = prov.data.path as string; branch = prov.data.branch as string; tree = prov.data.tree as string;
        wasOnDeck = prov.data.wasOnDeck === true;
      }
      // A respawn that does not repeat --disposable must not un-dispose a
      // reviewer the shepherd already marked throwaway.
      const disposable = p?.disposable ?? prior?.disposable ?? false;
      const launched = await launchJob(herd, name, {
        worktree, branch, tree, disposable, prompt: prompt.text,
        model: str(p?.model) ?? null, effort: str(p?.effort) ?? null, account: str(p?.account) ?? null, gateMode,
      });
      if (!launched.ok) return launched;
      // Settled only once a new worker exists to re-ask: a failed launch leaves the old session's gates pending.
      if (prior?.agentSession) await settleSessionGates(herdId, prior);
      if (!host) return { ok: true, data: { ...launched.data, wasOnDeck } };
      const key = await latestMilestoneArtifact(herdId, host.name);
      const used = store.tickBudget(herdId, host.name, "reviewerRounds", key);
      return { ok: true, data: { ...launched.data, wasOnDeck, reviewerRound: { host: host.name, key, budget: budgetView(used, "reviewerRounds") } } };
    },

    "herd:respawn": async (raw: unknown): Promise<CommandResult<"herd:respawn">> => {
      const p = raw as Commands["herd:respawn"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job);
      if (!herdId || !name) return { ok: false, error: "herd and job are required" };
      const herd = store.get(herdId);
      const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      if (!existsSync(job.worktree)) return { ok: false, error: `job "${name}" worktree ${job.worktree} no longer exists; spawn the job fresh instead` };
      const hit = registry.byPath(job.worktree);
      if (!hit) return { ok: false, error: `job "${name}" worktree ${job.worktree} is not a registered tree, so herd_respawn cannot relaunch it; a person can, with rt herd spawn --herd ${herdId} --job ${name} --dir ${job.worktree}` };
      const admitted = admitTree(registry.load(hit.repoName).find((t) => t.name === hit.tree), hit.tree);
      if (!admitted.ok) return { ok: false, error: `job "${name}" worktree ${job.worktree}: ${admitted.error}` };

      const gateMode = str(p?.gateMode);
      if (gateMode !== undefined && parseMode(gateMode) !== gateMode) return { ok: false, error: GATE_MODE_ERROR };
      const prompt = resolveBrief(herdId, name, str(p?.brief));
      if (!prompt.ok) return prompt;
      const launch = {
        model: str(p?.model) ?? job.model, effort: str(p?.effort) ?? job.effort, account: str(p?.account) ?? job.account,
      };
      const launched = await launchJob(herd, name, {
        worktree: job.worktree, branch: job.branch, tree: job.tree, disposable: job.disposable, prompt: prompt.text, ...launch, gateMode,
      });
      if (!launched.ok) return launched;
      const settled = await settleSessionGates(herdId, job);
      const used = store.tickBudget(herdId, name, "respawns");
      return { ok: true, data: { ...launched.data, wasOnDeck: null, launch, budget: budgetView(used, "respawns"), settled } };
    },

    "herd:diagnose": async (raw: unknown): Promise<CommandResult<"herd:diagnose">> => {
      const p = raw as Commands["herd:diagnose"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job);
      if (!herdId || !name) return { ok: false, error: "herd and job are required" };
      const herd = store.get(herdId);
      const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };

      const read = await readJobPane(herd, job);
      if (!read.ok) return read;
      const { bare, paneState, gates } = read;
      // The text is classified and dropped here: raw pane text never reaches
      // the caller.
      const screen = bare && paneState === "idle" ? await paneScreen(bare, herd.herdrSocket) : null;
      const last = job.lastGate ? deps.gateStore.get(job.lastGate) : null;
      return {
        ok: true,
        data: {
          job: name, status: job.status,
          pane: job.pane ? formatPaneRef(job.pane, herd.hidden ? "bg" : "visible") : null,
          paneState,
          verdict: diagnoseVerdict({ hasPane: bare !== null, paneState, openGates: gates.length, jobStatus: job.status, screen: screen === null ? null : classifyScreen(screen) }),
          openGates: gates.map((g) => ({ id: g.id, kind: g.kind, presentation: g.origin?.presentation ?? "wait", owner: g.owner ?? "human" })),
          lastGate: last ? { id: last.id, status: last.status, consumed: last.status === "answered" && last.nudge ? last.consumedAt !== null || last.released : null } : null,
          watchdog: deps.watchdog?.annotations(herdId, name) ?? null,
          budgets: jobBudgets(store.budgetRows(herdId, name)),
        },
      };
    },

    "herd:nudge": async (raw: unknown): Promise<CommandResult<"herd:nudge">> => {
      const p = raw as Commands["herd:nudge"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job); const id = str(p?.gate);
      if (!herdId || !name || !id) return { ok: false, error: "herd, job and gate are required" };
      const herd = store.get(herdId);
      const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      const gate = deps.gateStore.get(id);
      if (!gate) return { ok: false, error: `gate not found: ${id}` };
      if (!isJobGate(gate, herdId, job)) return { ok: false, error: `gate ${id} is not job "${name}"'s; nudge a gate on its own subject or a run in its worktree` };
      if (gate.status !== "answered") return { ok: false, error: `gate ${id} is ${gate.status}, not answered; only an answered gate needs a nudge` };
      if (gate.consumedAt !== null || gate.released) return { ok: false, error: `gate ${id} is already consumed; the worker has read its answer` };
      if (!gate.nudge?.session) return { ok: false, error: `gate ${id} names no session to nudge` };
      if (gate.nudge.session !== job.agentSession) return { ok: false, error: `gate ${id} is stale: it was asked by a session job "${name}" no longer runs` };
      if (job.pane === null) return { ok: false, error: `job "${name}" has no live pane; respawn it first` };

      const used = store.budgetRows(herdId, name).find((r) => r.counter === "nudges" && r.key === id)?.used ?? 0;
      if (used === 0) {
        const dm = await deps.chat["chat:dm"]({ from: herd.shepherdHandle, to: job.handle, body: `call herd_answer for ${id}` });
        if (!dm.ok) return dm;
        return { ok: true, data: { gate: id, rung: "dm", delivered: true, needsHuman: false, budget: budgetView(store.tickBudget(herdId, name, "nudges", id), "nudges") } };
      }

      type Why = NonNullable<Commands["herd:nudge"]["data"]["why"]>;
      const undelivered = (why: Why): CommandResult<"herd:nudge"> =>
        ({ ok: true, data: { gate: id, rung: "pane", delivered: false, needsHuman: true, why, budget: budgetView(used, "nudges") } });
      const read = await readJobPane(herd, job);
      if (!read.ok) return read;
      if (read.bare === null || read.paneState === "gone") return undelivered("pane-gone");
      if (read.paneState === "dead") return undelivered("not-claude");
      if (read.paneState === "working") return undelivered("pane-busy");
      // A blocked pane is showing a modal: typing would answer it. A kit gate's
      // form is drawn over an idle pane, so the pane state cannot show it.
      if (read.paneState === "modal" || read.gates.some((g) => g.origin?.presentation === "form" || g.origin?.presentation === "kit")) return undelivered("form-open");

      const inject = deps.inject ?? injectIntoPane;
      const typed = await inject({
        paneId: read.bare, herdr: deps.herdr, ...(herd.herdrSocket && { sockPath: herd.herdrSocket }),
        text: `shepherd: gate ${id} is answered; call herd_answer {gate: "${id}"} and act on it.`,
      });
      if (!typed.ok || typed.data.delivered !== "accepted") {
        log.info({ herd: herdId, job: name, gate: id, delivery: typed.ok ? typed.data : typed.error }, "herd nudge: the pane line was not accepted");
        return undelivered("refused");
      }
      return { ok: true, data: { gate: id, rung: "pane", delivered: true, needsHuman: false, budget: budgetView(store.tickBudget(herdId, name, "nudges", id), "nudges") } };
    },

    "herd:lanes": async (raw: unknown): Promise<CommandResult<"herd:lanes">> => {
      const p = raw as Commands["herd:lanes"]["payload"] | undefined;
      const herdId = str(p?.herd); const only = str(p?.job);
      if (!herdId) return { ok: false, error: "herd is required" };
      if (!store.get(herdId)) return { ok: false, error: `unknown herd "${herdId}"` };
      const all = store.jobs(herdId);
      if (only && !all.some((j) => j.name === only)) return { ok: false, error: `unknown job "${only}" in herd "${herdId}"` };

      const skipped: Commands["herd:lanes"]["data"]["skipped"] = [];
      const measured = await Promise.all(laneHosts(all.filter((j) => j.status !== "closed")).map(async (job) => {
        if (!existsSync(job.worktree)) { skipped.push({ job: job.name, reason: `worktree ${job.worktree} no longer exists` }); return null; }
        const lane = await measureLane(lanes, job.worktree).catch((err: unknown) => ({ ok: false as const, error: String(err) }));
        if (!lane.ok) { skipped.push({ job: job.name, reason: lane.error }); return null; }
        return { job, ...lane };
      }));
      const live = measured.filter((m) => m !== null);
      const shared = collisions(live.map((m) => ({ job: m.job.name, files: m.drift.files.map((f) => f.path) })));

      const rows = await Promise.all(live.filter((m) => !only || m.job.name === only).map(async (m): Promise<HerdLaneRow> => {
        const { job } = m;
        const { branch, merge } = await laneMerge(job);
        if (job.status === "done" && job.lastReport !== null && UNMERGED_STATES.has(merge.state)) {
          store.markBudgetOnce(herdId, job.name, "unmergedReports", String(job.lastReport));
        }
        const mine = new Set(m.drift.files.map((f) => f.path));
        const collidesWith = live
          .filter((o) => o.job.name !== job.name)
          .map((o) => ({ job: o.job.name, files: o.drift.files.map((f) => f.path).filter((path) => mine.has(path)) }))
          .filter((c) => c.files.length > 0);
        return {
          job: job.name, worktree: job.worktree, branch, base: m.base, commits: m.commits, drift: m.drift,
          collidesWith, merge, unmergedReports: jobBudgets(store.budgetRows(herdId, job.name)).unmergedReports,
        };
      }));
      return { ok: true, data: { lanes: rows, collisions: shared, skipped } };
    },

    "herd:gates": async (raw: unknown): Promise<CommandResult<"herd:gates">> => {
      const herdId = str((raw as { herd?: unknown } | undefined)?.herd);
      if (!herdId) return { ok: false, error: "herd is required" };
      if (!store.get(herdId)) return { ok: false, error: `unknown herd "${herdId}"` };
      const includeParked = (raw as { includeParked?: unknown }).includeParked === true;
      const [own, matched] = await Promise.all([readOpenHerdGates(herdId, includeParked), readHerdRunGates(herdId, includeParked)]);
      if (!own.ok) return own;
      if (!matched.ok) return matched;
      return { ok: true, data: { gates: [...own.data, ...matched.data] } };
    },

    "herd:ask": async (raw: unknown): Promise<CommandResult<"herd:ask">> => {
      const p = raw as Commands["herd:ask"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job); const session = str(p?.session);
      if (!herdId || !name || !session) return { ok: false, error: "herd, job, and session are required (HERD_ID, HERD_JOB, CLAUDE_CODE_SESSION_ID)" };
      const herd = store.get(herdId);
      const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      if (Array.isArray(p!.questions) && p!.questions.every(isValidQuestion)) {
        const wordy = overlongOptionLabel(p!.questions);
        if (wordy) return { ok: false, error: wordy };
      }
      const paneRef = refPane(str(p?.pane) ?? job.pane ?? undefined, herd.hidden);
      const opened = await deps.gate["gate:open"]({
        subject: herdSubject(herdId, name), kind: "question", questions: p!.questions,
        meta: { herd: herdId, job: name }, agent: name, pane: paneRef,
        nudge: { session }, context: str(p?.context), origin: herdOrigin(paneRef, session, p!.questions),
      });
      if (!opened.ok) return opened;
      store.setJobStatus(herdId, name, "at-gate", { lastGate: opened.data.id });
      return { ok: true, data: { gate: opened.data.id } };
    },

    "herd:milestone": async (raw: unknown): Promise<CommandResult<"herd:milestone">> => {
      const p = raw as Commands["herd:milestone"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job); const session = str(p?.session); const artifact = str(p?.artifact);
      if (!herdId || !name || !session || !artifact) return { ok: false, error: "herd, job, session, and artifact are required" };
      const herd = store.get(herdId); const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      const summary = str(p?.summary) ?? `milestone: ${artifact}`;
      const posted = await deps.chat["chat:post"]({ room: herd.room, handle: job.handle, body: `${summary}\n\nartifact: ${artifact}`, quiet: true });
      if (!posted.ok) return posted;
      const milestonePaneRef = refPane(str(p?.pane) ?? job.pane ?? undefined, herd.hidden);
      const milestoneQuestions: GateQuestion[] = [{ id: "decision", label: summary, multi: false, options: [...MILESTONE_OPTIONS] }];
      const opened = await deps.gate["gate:open"]({
        subject: herdSubject(herdId, name), kind: "milestone",
        questions: milestoneQuestions,
        meta: { herd: herdId, job: name, artifact, message: posted.data.id },
        agent: name, pane: milestonePaneRef, nudge: { session }, origin: herdOrigin(milestonePaneRef, session, milestoneQuestions),
      });
      if (!opened.ok) return opened;
      store.setJobStatus(herdId, name, "at-milestone", { lastGate: opened.data.id });
      return { ok: true, data: { gate: opened.data.id, message: posted.data.id } };
    },

    "herd:answer": async (raw: unknown): Promise<CommandResult<"herd:answer">> => {
      const p = raw as Commands["herd:answer"]["payload"] | undefined;
      const id = str(p?.gate);
      if (!id) return { ok: false, error: "gate is required" };
      const row = deps.gateStore.get(id);
      if (!row) return { ok: false, error: `gate not found: ${id}` };
      const sessionId = p?.sessionId;
      if (sessionId && row.status === "answered" && row.nudge?.session === sessionId) deps.gateStore.markConsumed(row.id);
      return { ok: true, data: { gate: row.id, status: row.status, answer: row.answer, closedReason: row.closedReason } };
    },

    "herd:report": async (raw: unknown): Promise<CommandResult<"herd:report">> => {
      const p = raw as Commands["herd:report"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job); const body = str(p?.body);
      if (!herdId || !name || !body) return { ok: false, error: "herd, job, and a non-empty body are required" };
      const herd = store.get(herdId); const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      const posted = await deps.chat["chat:post"]({ room: herd.room, handle: job.handle, body, mentions: [herd.shepherdHandle] });
      if (!posted.ok) return posted;
      store.setJobStatus(herdId, name, "done", { lastReport: posted.data.id });
      if (job.disposable) {
        if (job.pane) await closePane(herd.herdrSocket, job.pane, { herd: herdId, job: name });
        store.setJobStatus(herdId, name, "closed");
      }
      return { ok: true, data: { message: posted.data.id } };
    },

    "herd:follow-up": async (raw: unknown): Promise<CommandResult<"herd:follow-up">> => {
      const p = raw as Commands["herd:follow-up"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job);
      if (!herdId || !name) return { ok: false, error: "herd and job are required" };
      const herd = store.get(herdId); const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      if (herd.status !== "active") return { ok: false, error: `herd "${herdId}" is ${herd.status}; a follow-up round needs an active herd` };
      if (job.status !== "done") return { ok: false, error: `job "${name}" is ${job.status}, not done; only a job that has reported can start a follow-up round` };
      if (!job.pane) return { ok: false, error: `job "${name}" has no pane; a follow-up round runs in the worker's own pane` };
      // Back to active rather than a status of its own: the lifecycle and the
      // watchdog already judge an active job as a live worker, so the done
      // nag stops and the worker backstop becomes the round's quiet limit.
      // setJobStatus leaves lastReport alone; the next report replaces it.
      store.setJobStatus(herdId, name, "active");
      return { ok: true, data: { job: name, status: "active" } };
    },

    "herd:attend": async (raw: unknown): Promise<CommandResult<"herd:attend">> => {
      const p = raw as Commands["herd:attend"]["payload"] | undefined;
      const herdId = str(p?.herd); const name = str(p?.job); const callerWorkspace = str(p?.callerWorkspace);
      if (!herdId || !name || !callerWorkspace) return { ok: false, error: "herd, job, and callerWorkspace (HERDR_WORKSPACE_ID) are required" };
      const herd = store.get(herdId); const job = herd ? store.getJob(herdId, name) : null;
      if (!herd || !job) return { ok: false, error: `unknown job "${name}" in herd "${herdId}"` };
      if (!herd.hidden || !herd.herdrSocket) return { ok: false, error: "herd is not hidden; focus the pane directly" };
      if (!job.pane) return { ok: false, error: `job "${name}" has no pane` };
      const res = await attendPane({
        socket: herd.herdrSocket, paneId: parsePaneRef(job.pane).paneId, session: BG_SESSION, label: `attend: ${name}`,
        callerWorkspace, herdrRunnerFor: deps.herdrRunnerFor,
      });
      if (!res.ok) return res;
      // Round-trip rule: attend only ever runs for a hidden herd (guarded
      // above), so this is always a bg: ref -- formatted explicitly rather
      // than assumed, so the field stays honest if that guard ever loosens.
      return { ok: true, data: { tab: res.tab, pane: formatPaneRef(res.pane, herd.hidden ? "bg" : "visible") } };
    },

    "herd:stop-hidden": async (_payload: unknown): Promise<CommandResult<"herd:stop-hidden">> => {
      const live = deps.claims.list();
      if (live.length > 0) return { ok: false, error: `bg server has live claims: ${live.map((c) => c.owner).join(", ")}; wrap them up first` };
      try {
        await deps.bg.stop();
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, data: { stopped: true } };
    },

    "herd:wrap-up": async (raw: unknown): Promise<CommandResult<"herd:wrap-up">> => {
      const p = raw as Commands["herd:wrap-up"]["payload"] | undefined;
      const herdId = str(p?.herd);
      if (!herdId) return { ok: false, error: "herd is required" };
      const herd = store.get(herdId);
      if (!herd) return { ok: false, error: `unknown herd "${herdId}"` };
      const jobs = store.jobs(herdId);
      const runner = deps.herdrRunnerFor(herd.herdrSocket);
      const closed: string[] = [];
      let workspaceClosed = false;

      if (p?.closePanes === true) {
        const attempted: string[] = [];
        for (const job of jobs) {
          if (job.pane && job.status !== "closed") {
            attempted.push(job.name);
            if (await closePane(herd.herdrSocket, job.pane, { herd: herdId, job: job.name })) {
              closed.push(job.name);
              store.setJobStatus(herdId, job.name, "closed");
            }
            continue;
          }
          store.setJobStatus(herdId, job.name, "closed");
        }
        try {
          const list = await runner(["workspace", "list"]);
          const ws = (JSON.parse(list.stdout)?.result?.workspaces ?? []).find((w: any) => w?.label === herd.workspace);
          if (ws?.workspace_id) { await runner(["workspace", "close", ws.workspace_id]); workspaceClosed = true; }
        } catch (err) {
          log.warn({ herd: herdId, err }, "herd wrap-up: workspace close failed");
        }
        // Released only when every pane that was actually attempted really
        // closed -- closePane is best-effort, and a job only flips to
        // "closed" above when its close actually succeeded, so a retried
        // wrap-up still sees a failed job as pane-bearing and re-attempts it.
        // A partial/total failure keeps the claim; herd-lifecycle.ts's
        // sweepClaims herd pass is the eventual releaser once the panes
        // actually die (crash, a later manual close, ...).
        if (herd.hidden) {
          const failed = attempted.filter((name) => !closed.includes(name));
          if (failed.length === 0) {
            deps.claims.release(herdOwner(herdId));
          } else {
            log.warn({ herd: herdId, failed }, "herd wrap-up: some pane closes failed; bg claim kept");
          }
        }
      }

      const disposed: string[] = []; const refused: Array<{ tree: string; reason: string }> = [];
      for (const name of Array.isArray(p?.dispose) ? p!.dispose! : []) {
        const job = jobs.find((j) => j.name === name);
        if (!job || !job.tree) { refused.push({ tree: name, reason: "no rt-provisioned tree for this job" }); continue; }
        const r = await deps.worktree["worktree:dispose"]({ repoName: herd.repo, tree: job.tree });
        if (!r.ok) { refused.push({ tree: job.tree, reason: r.error }); continue; }
        disposed.push(...(r.data.disposed as string[]));
        refused.push(...(r.data.refused as Array<{ tree: string; reason: string }>));
      }

      let deletedJobDirs = false;
      if (p?.deleteJobDirs === true) { rmSync(join(deps.jobsRoot, herdId), { recursive: true, force: true }); deletedJobDirs = true; }

      let archived = false;
      if (p?.archiveRoom === true) {
        const r = await deps.chat["chat:archive"]({ room: herd.room, handle: herd.shepherdHandle, archived: true });
        if (r.ok) archived = true; else log.warn({ herd: herdId, error: r.error }, "herd wrap-up: archive failed");
      }

      store.setHerdStatus(herdId, "wrapped");
      return { ok: true, data: { closed, workspaceClosed, disposed, refused, deletedJobDirs, archived } };
    },
  };
}
