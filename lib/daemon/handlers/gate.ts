/**
 * gate:* — typed verbs over the gates store (BOARD-20/21 gate facility).
 * Thin validation + delegation; the store owns CAS/wake/persistence
 * semantics. Mirrors handlers/events.ts's shape and dual-path emit idiom.
 */

import type { Logger } from "pino";
import type { Commands, GateStatus } from "../../../packages/rt-client/src/commands.ts";
import { GATE_BY_PANE } from "../../../packages/rt-client/src/commands.ts";
import { unwrapGateAnswerValue, validateGateAnswers } from "../../../packages/rt-client/src/gate-answers.ts";
import type { CommandResult } from "./types.ts";
import type { EventsBus } from "../events-bus.ts";
import type { GatesStore, GateQuestion, GateAnswer, GateRow, GateOrigin } from "../gates-store.ts";
import type { GatePush } from "../gate-push.ts";
import { gateHints } from "../gate-push.ts";
import type { Reconciler } from "../reconciler.ts";
import type { AgentRecord } from "../../state/agents-store.ts";
import type { PaneHints } from "../pane-resolve-live.ts";
import { GATE_FORM_OPTION_CAP, gatePresentation } from "../../../packages/rt-client/src/gate-presentation.ts";

const FORM_CAP_ADVISORY = `the kit form did not draw this gate, and the in-pane form caps a question at ${GATE_FORM_OPTION_CAP} options, so this gate presents as wait; split an oversized selection into <id>-1, <id>-2, ... questions whose answers read as one union`;
import { resolveGateSubject, type GateSubjectResult } from "../gate-subject.ts";
import { isLoginGate } from "../login-recovery.ts";
import { parseMode } from "../../gates/mode.ts";
import { SLACK_OPEN_ANSWERERS, SLACK_OPEN_KIND, SLACK_OPEN_OPEN_REFUSAL, SLACK_OPEN_REFUSAL } from "../../slack/request.ts";

/**
 * gate:answer's two structured rejections: a non-owner's answer and
 * a closed gate both need fields beyond the generic `{ok:false, error}`
 * shape, so this widens just this one verb's result rather than every
 * command in the catalog.
 */
export type GateAnswerResult =
  | CommandResult<"gate:answer">
  | { ok: false; error: "owned-by"; owner: string }
  | { ok: false; error: "gate-closed"; reason: GateRow["closedReason"]; supersededBy?: string };

/** Callers that omit `push` (e.g. handler-only tests) get a no-op: gate:*
    must work identically with or without the delivery layer wired in. */
const noopPush: GatePush = {
  onAnswered: async () => {},
  onOpened: async () => {},
  onClosed: async () => {},
  retryDeadPanes: async () => ({ retried: 0, delivered: 0, gaveUp: 0, reNudged: 0 }),
};

// gates.db is a shared registry (mirrors events.ts's DEFAULT_LIST_LIMIT
// reasoning exactly): a client that omits `limit` must not be able to force
// a full-table read.
const DEFAULT_LIST_LIMIT = 500;
// Unlike events.ts's bare pass-through, a gate row carries its full
// questions+answers JSON, not a thin envelope -- a client-supplied limit
// still needs a ceiling, or a large explicit value is an oversized socket read.
const MAX_LIST_LIMIT = 1000;
const clampListLimit = (n: number | undefined): number =>
  Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(n ?? DEFAULT_LIST_LIMIT)));

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const GATE_STATUSES: readonly GateStatus[] = ["open", "answered", "parked", "closed"];

const num = (v: unknown): number | undefined => {
  if (v == null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

export function isValidQuestion(q: unknown): q is GateQuestion {
  const cand = q as Partial<GateQuestion> | null;
  return (
    typeof cand === "object" && cand !== null &&
    typeof cand.id === "string" && cand.id.length > 0 &&
    typeof cand.label === "string" &&
    typeof cand.multi === "boolean" &&
    (cand.context === undefined || typeof cand.context === "string") &&
    Array.isArray(cand.options) && cand.options.every(isValidOption)
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const LABEL_CAP_BYTES = 200;
const DESCRIPTION_CAP_BYTES = 1024;

function isValidOption(o: unknown): boolean {
  if (typeof o === "string") return true;
  if (!isPlainObject(o)) return false;
  return typeof o.value === "string" && o.value.length > 0 && typeof o.label === "string" &&
    (o.description === undefined || typeof o.description === "string");
}

function writeInQuestionError(questions: GateQuestion[]): string | null {
  for (const q of questions) {
    const flag: unknown = (q as { writeIn?: unknown }).writeIn;
    if (flag === undefined) continue;
    if (flag !== true) return `question ${q.id} writeIn must be true when set`;
    if (q.options.length === 0) return `question ${q.id} writeIn needs options`;
  }
  return null;
}

function oversizedOptionText(questions: GateQuestion[]): string | null {
  for (const q of questions) {
    for (const o of q.options) {
      if (typeof o === "string") continue;
      if (Buffer.byteLength(o.label, "utf8") > LABEL_CAP_BYTES) {
        return `option label exceeds ${LABEL_CAP_BYTES} bytes (question "${q.id}")`;
      }
      if (o.description !== undefined && Buffer.byteLength(o.description, "utf8") > DESCRIPTION_CAP_BYTES) {
        return `option description exceeds ${DESCRIPTION_CAP_BYTES} bytes (question "${q.id}")`;
      }
    }
  }
  return null;
}

const ORIGIN_STRING_KEYS: ReadonlySet<string> = new Set(["paneId", "tabId", "runId", "worktree", "surface"]);

/** Kinds whose gates legitimately carry no context: a milestone's artifact IS
    the material, and the reconciler's wait-path gate asks about a pane, not
    about anything a reader could be handed. Every other kind asks a human to
    decide something, and a decision with no material is the bare form RT-177
    was opened for. */
const EXEMPT_CONTEXT_KINDS: ReadonlySet<string> = new Set(["milestone", "pane-attention"]);
// The board's sheet edits each draft in place; a pane form cannot, so these
// are answered on the board only, whoever raised them.
export const BOARD_ONLY_KINDS: ReadonlySet<string> = new Set(["review-post", "respond-plan", "respond-post"]);

const MISSING_CONTEXT_ERROR =
  "context is required for a human-owned gate: pass --context with the material the reader can decide from alone " +
  "(the plan section under decision, the failing output, the brief's own words), quoted rather than summarized. " +
  "Never skip it for size: the gate stores context whole.";

/** gate:ask's own derived fields; a caller-supplied origin passthrough must
    never override them (would let a raw payload impersonate a pane or run
    the ceremony didn't actually resolve). `worktree` is deliberately absent:
    a passthrough worktree survives when subject resolution produced none. */
const CEREMONY_ORIGIN_KEYS: ReadonlySet<string> = new Set(["presentation", "paneId", "runId"]);
const ORIGIN_FIELD_CAP_BYTES = 1024;
const KIT_FROM_CALLER_ERROR = 'presentation "kit" is set by gate:ask only';

/** Returns an error message on an invalid origin, null when it validates.
    Each string field is capped like a label: the row and the gate/opened
    payload carry origin verbatim to every surface. */
function invalidOrigin(v: unknown, fromAsk: boolean): string | null {
  if (!isPlainObject(v)) return "origin must be an object of string fields with presentation form|wait";
  for (const [key, val] of Object.entries(v)) {
    if (key === "presentation") {
      if (val === "kit") {
        if (!fromAsk) return KIT_FROM_CALLER_ERROR;
        continue;
      }
      if (val !== "form" && val !== "wait") {
        return "origin must be an object of string fields with presentation form|wait";
      }
      continue;
    }
    if (!ORIGIN_STRING_KEYS.has(key) || typeof val !== "string") {
      return "origin must be an object of string fields with presentation form|wait";
    }
    if (Buffer.byteLength(val, "utf8") > ORIGIN_FIELD_CAP_BYTES) {
      return `origin.${key} exceeds ${ORIGIN_FIELD_CAP_BYTES} bytes`;
    }
  }
  // A pane origin without presentation leaves gate-push unable to decide
  // whether Escape injection is safe: the opener must say "form" or "wait" up front.
  if (typeof v.paneId === "string" && v.paneId.length > 0 && v.presentation === undefined) {
    return 'pane origin requires presentation ("form" or "wait")';
  }
  return null;
}

/** gate-push resolves delivery off `nudge.session`; a malformed nudge would
    silently become "no delivery target" instead of a loud open-time reject. */
function isValidNudge(v: unknown): v is { session: string } {
  return isPlainObject(v) && typeof v.session === "string" && v.session.length > 0;
}

/** A wrapper relaunch opens a fresh gate that supersedes its own prior one
    from the SAME pane; delivering the closed-doorbell there would Escape
    the pane's brand-new form, an avoidable self-interrupt (recoverable via
    the queued doorbell, but not worth causing). Compares the effective
    injectable pane (origin.paneId, else the top-level pane -- the same
    resolution gate-push injects with) first, falling back to nudge.session
    when either side has no pane; with nothing comparable on either axis,
    the two gates are treated as different panes and the push proceeds. */
function sameOpenerPane(a: OpenerIdentity, b: GateRow): boolean {
  const paneB = b.origin?.paneId || b.pane;
  if (a.paneId && paneB) return a.paneId === paneB;
  const sessionB = b.nudge?.session;
  if (a.sessionId && sessionB) return a.sessionId === sessionB;
  return false;
}

/** The pane and session a gate was opened from; a pre-answered gate stores neither, so its caller names them here. */
interface OpenerIdentity { paneId?: string; sessionId?: string }

const openerOf = (row: GateRow): OpenerIdentity => ({
  paneId: row.origin?.paneId || row.pane || undefined,
  sessionId: row.nudge?.session,
});

/** Herd-spawned runs own their gates; everything else (no origin, no runId,
    an unknown run, or a legacy spawner like "shepherdr") falls back to the
    human owner. */
export function deriveOwner(
  origin: GateOrigin | undefined,
  runSpawnedBy?: (runId: string) => string | null,
): string {
  const runId = origin?.runId;
  if (runId && runSpawnedBy) {
    const spawner = runSpawnedBy(runId);
    if (spawner && spawner.startsWith("herd:")) return spawner;
  }
  return "human";
}

/** Module-level, keyed by gateId (not agentId) per the frozen contract: an
    answer-time relaunch and a manual attention-gate "resume" racing the
    SAME gate id share one resumeAgent call rather than spawning a second
    executor. Exported so the single-flight property is directly testable. */
const relaunchInFlight = new Map<string, Promise<{ ok: boolean; error?: string }>>();

/** Never rejects: a thrown/rejected resumeAgent is folded into the same
    { ok: false, error } shape a normal failure returns, so both call sites
    (runExecutorGuarantee, runAttentionRouting) can treat rejection and
    ok:false identically without their own try/catch. */
export function relaunchExecutor(
  resumeAgent: (agentId: string) => Promise<{ ok: boolean; error?: string }>,
  gateId: string,
  agentId: string,
): Promise<{ ok: boolean; error?: string }> {
  const existing = relaunchInFlight.get(gateId);
  if (existing) return existing;
  const p = resumeAgent(agentId)
    .catch((err): { ok: boolean; error?: string } => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    .finally(() => relaunchInFlight.delete(gateId));
  relaunchInFlight.set(gateId, p);
  return p;
}

/** Order-insensitive on object keys, order-sensitive on arrays -- matches
    how a client would legitimately re-POST the same answers payload
    (key order not guaranteed to round-trip identically through JSON). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    if (ak.length !== Object.keys(bo).length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]));
  }
  return a === b;
}

interface GuaranteeDeps {
  store: GatesStore;
  reconciler?: Pick<Reconciler, "executorFor" | "expect" | "clear" | "dismissed" | "agentIdFor"> & Partial<Pick<Reconciler, "loginStart" | "loggedIn" | "loginDismissed">>;
  resumeAgent?: (agentId: string) => Promise<{ ok: boolean; error?: string }>;
  /** Attention gates carry `meta.agentId`, not origin/pane/nudge, so
      gateHints(row) resolves to an empty PaneHints for them -- the
      "resume" route needs the agent's OWN record (paneId/sessionId/cwd)
      to build hints an expectation can actually resolve against. */
  getAgentRecord?: (agentId: string) => Pick<AgentRecord, "paneId" | "sessionId" | "cwd"> | undefined;
  emitExecution: (gateId: string, execution: "unassigned" | null) => void;
}

/**
 * Answer-time executor guarantee (spec "Answer-time executor guarantee"),
 * non-attention gates: confirms the answering pane actually left `blocked`,
 * or actively relaunches a gone one. Scoped to nudge-bearing gates only --
 * a gate with no nudge session has no pane to wake in the first place
 * (mirrors gate-push.ts's own "no nudge means no push").
 */
async function runExecutorGuarantee(row: GateRow, deps: GuaranteeDeps): Promise<void> {
  if (!deps.reconciler || !row.nudge?.session) return;
  // A parked gate's pane was closed by the owner that parked it (gate
  // facility "Parking POLICY"), and that owner resumes it on the answer with
  // its own re-entry prompt. A daemon relaunch here opens a second pane on
  // the same session, promptless, beside the owner's.
  if (row.parkedAt != null) return;
  const hints = gateHints(row);
  const { state } = deps.reconciler.executorFor(hints);

  if (state === "live" || state === "blocked") {
    deps.reconciler.expect({ gateId: row.id, hints, expect: "leave-blocked", deadlineSweeps: 2, retriesLeft: 2 });
    return;
  }
  if (state !== "gone") return;

  const agentId = deps.reconciler.agentIdFor(row);
  if (!agentId || !deps.resumeAgent) {
    deps.store.markExecution(row.id, "unassigned");
    deps.emitExecution(row.id, "unassigned");
    return;
  }
  const res = await relaunchExecutor(deps.resumeAgent, row.id, agentId);
  if (res.ok) {
    deps.reconciler.expect({ gateId: row.id, agentId, hints, expect: "appear-live", deadlineSweeps: 4, retriesLeft: 0 });
  } else {
    deps.store.markExecution(row.id, "unassigned");
    deps.emitExecution(row.id, "unassigned");
  }
}

/**
 * Attention-gate answers (kind "pane-attention") route by the chosen
 * option instead of tracking pane liveness: the gate itself already names
 * the reconciler's diagnosis (`meta.reason`), the human is choosing what to
 * do about it. "focus-pane" needs nothing beyond the recorded answer --
 * it's the board's own client-side affordance. "dismiss" closes the
 * attention gate itself (it's a notice, not a decision with a follow-up);
 * answering already left it at status "answered", so closing it needs
 * closeAnswered's dedicated transition, not the open/parked-only close().
 */
async function runAttentionRouting(row: GateRow, deps: GuaranteeDeps): Promise<void> {
  const action = unwrapGateAnswerValue(row.answer?.answers?.["action"]);

  const agentId = typeof row.meta?.["agentId"] === "string" ? (row.meta["agentId"] as string) : undefined;
  if (isLoginGate(row)) {
    if (action === "dismiss") {
      deps.store.closeAnswered(row.id, "abandoned");
      if (agentId) deps.reconciler?.loginDismissed?.(agentId);
      return;
    }
    if (!deps.reconciler || !agentId) return;
    if (action === "log-in") await deps.reconciler.loginStart?.(row.id, agentId);
    else if (action === "logged-in") await deps.reconciler.loggedIn?.(row.id, agentId);
    return;
  }
  if (action === "dismiss") {
    deps.store.closeAnswered(row.id, "abandoned");
    if (agentId) deps.reconciler?.dismissed(agentId);
    return;
  }
  if (!deps.reconciler) return;
  if (!agentId) return;

  if (action === "clear") {
    deps.reconciler.clear(agentId);
    return;
  }
  if (action !== "resume") return; // "focus-pane": no server-side action.

  // The expectation's hints must resolve to the agent's OWN live pane, not
  // gateHints(row) (empty here -- attention gates carry no origin/pane/
  // nudge). No agent row at all means agent:resume would fail anyway, so
  // skip the relaunch attempt and go straight to unassigned.
  const rec = deps.getAgentRecord?.(agentId);
  if (!deps.resumeAgent || !rec) {
    deps.store.markExecution(row.id, "unassigned");
    deps.emitExecution(row.id, "unassigned");
    return;
  }
  const hints: PaneHints = { paneId: rec.paneId, sessionId: rec.sessionId, worktree: rec.cwd };
  const res = await relaunchExecutor(deps.resumeAgent, row.id, agentId);
  if (res.ok) {
    deps.reconciler.expect({ gateId: row.id, agentId, hints, expect: "appear-live", deadlineSweeps: 4, retriesLeft: 0 });
  } else {
    deps.store.markExecution(row.id, "unassigned");
    deps.emitExecution(row.id, "unassigned");
  }
}

async function dispatchGuarantee(row: GateRow, deps: GuaranteeDeps): Promise<void> {
  if (row.kind === "pane-attention") await runAttentionRouting(row, deps);
  else await runExecutorGuarantee(row, deps);
}

/** Annotates `handlers` below so its literal properties stay contextually typed (narrow return types like GateAnswerResult's `conflict?: true` survive). */
type GateSiblingHandlers =
  { "gate:open": (payload: unknown) => Promise<CommandResult<"gate:open">> }
  & { "gate:answer": (payload: unknown) => Promise<GateAnswerResult> }
  & { "gate:wait": (payload: unknown, signal?: AbortSignal) => Promise<CommandResult<"gate:wait">> }
  & { "gate:list": (payload: unknown) => Promise<CommandResult<"gate:list">> }
  & { "gate:park": (payload: unknown) => Promise<CommandResult<"gate:park">> }
  & { "gate:close": (payload: unknown) => Promise<CommandResult<"gate:close">> }
  & { "gate:subscribe": (payload: unknown) => Promise<CommandResult<"gate:subscribe">> }
  & { "gate:unsubscribe": (payload: unknown) => Promise<CommandResult<"gate:unsubscribe">> }
  & { "gate:subscriptions": (payload: unknown) => Promise<CommandResult<"gate:subscriptions">> };

const MODE_DECIDER_PREFIX = "mode:";

/** Shape and answer checks for gate:ask's `preAnswer`, run before any row exists so a refusal leaves nothing behind. */
function parsePreAnswer(
  raw: unknown,
  questions: GateQuestion[],
  context: unknown,
): { ok: true; preAnswer: { answers: GateAnswer["answers"]; by: string } | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, preAnswer: undefined };
  if (!isPlainObject(raw)) return { ok: false, error: "preAnswer must be an object with answers and by" };
  const by = typeof raw.by === "string" ? raw.by.trim() : "";
  if (!by.startsWith(MODE_DECIDER_PREFIX)) return { ok: false, error: `preAnswer by must start with ${MODE_DECIDER_PREFIX}` };
  const mode = by.slice(MODE_DECIDER_PREFIX.length);
  if (parseMode(mode) !== mode) return { ok: false, error: "preAnswer by must name a gate mode" };
  if (mode === "chatty") return { ok: false, error: "preAnswer by must name a mode that answers gates" };
  if (typeof context === "string" && context.includes("boards@1")) {
    return { ok: false, error: "preAnswer is not allowed for a gate that opens boards" };
  }
  const answers = raw.answers;
  if (!isPlainObject(answers)) return { ok: false, error: "preAnswer must be an object with answers and by" };
  const validationError = validateGateAnswers(questions, answers);
  if (validationError) return { ok: false, error: validationError };
  return { ok: true, preAnswer: { answers: answers as GateAnswer["answers"], by } };
}

export function createGateHandlers(
  store: GatesStore,
  bus: EventsBus,
  broadcast: (type: string, data: any) => void,
  deps: {
    push?: GatePush; log?: Logger;
    runSpawnedBy?: (runId: string) => string | null;
    /** Resolves a herd id to its shepherd's live session, for the owner guard below. */
    herdShepherd?: (herdId: string) => string | null;
    /** Answer-time executor guarantee (spec "Answer-time executor
        guarantee"): omitted, gate:answer's post-record side effects reduce
        to today's push-only behavior. */
    reconciler?: Pick<Reconciler, "executorFor" | "expect" | "clear" | "dismissed" | "agentIdFor"> & Partial<Pick<Reconciler, "loginStart" | "loggedIn" | "loginDismissed">>;
    /** The daemon's agent:resume verb, exposed the same way the reconciler
        itself consumes it -- one shared closure, wired in lib/daemon.ts. */
    resumeAgent?: (agentId: string) => Promise<{ ok: boolean; error?: string }>;
    /** lib/state/agents-store.ts's getAgent, for the attention-gate
        "resume" route's expectation hints (see GuaranteeDeps). */
    getAgentRecord?: (agentId: string) => Pick<AgentRecord, "paneId" | "sessionId" | "cwd"> | undefined;
    planScopeCurrent?: (id: string) => Promise<boolean>;
    currentResponse?: (id: string, subject: string, kind?: string, consultationId?: unknown) => boolean;
    /** gate:ask's subject resolution, wired to the daemon's run/agent
        lookups. Omitted -- most existing handler tests -- falls back to
        explicit-subject-only resolution, since there is no session store to
        check a run or agent against. */
    resolveSubject?: (args: { subject?: string; sessionId?: string }) => GateSubjectResult | Promise<GateSubjectResult>;
    /** The run's recorded worktree, by run id. Subject resolution only knows
        the worktree of a run the ASKING session owns, which left every other
        run: gate with no origin.worktree and invisible to the hook's
        per-worktree match. */
    runWorktree?: (runId: string) => string | null;
    /** The run's current stage, by run id: stamped onto a run gate as meta.stage. */
    runCurrentStage?: (runId: string) => string | null;
    /** Called once for each answered `slack-open` gate; the gate store keeps no Slack logic of its own. */
    slackOpenAnswered?: (row: GateRow) => Promise<void>;
  } = {},
): GateSiblingHandlers
  & { "gate:ask": (payload: unknown) => Promise<CommandResult<"gate:ask">> }
  & { "gate:fork-check": (payload: unknown) => Promise<CommandResult<"gate:fork-check">> }
  & { openSlackGate: (payload: Commands["gate:open"]["payload"]) => Promise<CommandResult<"gate:open">> } {
  const push = deps.push ?? noopPush;
  const log = deps.log;
  const runSpawnedBy = deps.runSpawnedBy;
  const herdShepherd = deps.herdShepherd;
  // Explicit-subject-only fallback: the handler-only test harnesses that
  // omit resolveSubject have no run/agent session store to check against.
  const resolveSubject = deps.resolveSubject
    ?? ((args: { subject?: string; sessionId?: string }) => resolveGateSubject({ runsBySession: () => [], agentBySession: () => undefined }, args));
  // Fire-and-forget: a push/fan-out failure must never fail the verb that
  // triggered it. The promise itself is not expected to reject (gate-push
  // catches and records delivery outcomes internally), but a logged catch
  // guards against anything unexpected escaping that contract.
  const firePush = (promise: Promise<void>, context: Record<string, unknown>): void => {
    promise.catch((err) => log?.warn({ err, ...context }, "gate-push: fire-and-forget push failed"));
  };

  // Shared dual-path emit (journal emitAt + broadcast, one timestamp) for
  // every lifecycle topic below -- mirrors the events:emit handler's path,
  // the only one live subscribers (board relay, notify bridge) ever see.
  const emitGateEvent = (topic: string, payload: Record<string, unknown>, emittedAt: number): void => {
    const eventId = bus.emitAt(topic, payload, emittedAt);
    broadcast("event", { id: eventId, topic, payload, emittedAt });
  };

  const emitReleased = (row: GateRow, emittedAt: number): void => {
    emitGateEvent(`gate/released/${row.id}`, {
      id: row.id, subject: row.subject, kind: row.kind, paneId: row.pane, delivery: row.delivery,
    }, emittedAt);
  };

  // Mirrors reconciler.ts's own emit of this topic for the sweep-driven
  // path (checkExpectations): the answer-time guarantee is the other place
  // "unassigned"/cleared execution gets decided.
  const emitExecution = (gateId: string, execution: "unassigned" | null): void => {
    emitGateEvent("reconciler.execution", { gateId, execution }, Date.now());
  };

  const guaranteeDeps: GuaranteeDeps = {
    store,
    reconciler: deps.reconciler,
    resumeAgent: deps.resumeAgent,
    getAgentRecord: deps.getAgentRecord,
    emitExecution,
  };

  // Off the hot path (response already built): delivers nudge+Escape and
  // runs the executor guarantee independently, never awaited by the handler
  // itself. Not chained -- a push failure (transport down) must never skip
  // the guarantee, and vice versa, so each gets its own catch.
  const firePostAnswerEffects = (row: GateRow): void => {
    push.onAnswered(row)
      .catch((err) => log?.warn({ err, gateId: row.id, kind: row.kind }, "gate:answer: post-answer push failed"));
    dispatchGuarantee(row, guaranteeDeps)
      .catch((err) => log?.warn({ err, gateId: row.id, kind: row.kind }, "gate:answer: post-answer executor guarantee failed"));
  };

  // A retried answer (already-answered, unassigned, identical answers) is
  // the SAME logical request replayed, not a new one: the original push
  // already delivered, so only the guarantee re-runs here, not the push.
  const fireGuaranteeRetry = (row: GateRow): void => {
    dispatchGuarantee(row, guaranteeDeps)
      .catch((err) => log?.warn({ err, gateId: row.id, kind: row.kind }, "gate:answer: retry executor guarantee failed"));
  };

  /** `internal` is true only for the daemon's own opens, the one path that may name a gate's id or open a `slack-open` gate. */
  const openGate = async (rawPayload: unknown, internal: boolean, fromAsk = false, opts: { skipPush?: boolean; opener?: OpenerIdentity; preAnswered?: boolean } = {}) => {
    const payload = rawPayload as Commands["gate:open"]["payload"] | undefined;
    const subject = typeof payload?.subject === "string" ? payload.subject.trim() : "";
    const kind = typeof payload?.kind === "string" ? payload.kind.trim() : "";
    const colonAt = subject.indexOf(":");
    if (!subject || colonAt === -1 || colonAt === subject.length - 1) return { ok: false as const, error: "invalid subject" };
    if (!kind) return { ok: false as const, error: "missing kind" };
    if (!internal && kind === SLACK_OPEN_KIND) return { ok: false as const, error: SLACK_OPEN_OPEN_REFUSAL };
    if (payload?.id !== undefined) {
      if (!internal) return { ok: false as const, error: "a gate's id is minted by the daemon" };
      if (typeof payload.id !== "string" || !UUID_SHAPE.test(payload.id)) return { ok: false as const, error: "id must be a uuid" };
    }
    const questions = payload?.questions;
    if (!Array.isArray(questions) || questions.length === 0 || !questions.every(isValidQuestion)) {
      return { ok: false as const, error: "invalid questions" };
    }
    const ids = questions.map((q) => q.id);
    if (new Set(ids).size !== ids.length) return { ok: false as const, error: "duplicate question id" };
    const writeInError = writeInQuestionError(questions);
    if (writeInError) return { ok: false as const, error: writeInError };
    if (payload?.meta !== undefined && !isPlainObject(payload.meta)) {
      return { ok: false as const, error: "meta must be a plain object" };
    }
    if (payload?.agent !== undefined && typeof payload.agent !== "string") {
      return { ok: false as const, error: "agent must be a string" };
    }
    if (payload?.pane !== undefined && typeof payload.pane !== "string") {
      return { ok: false as const, error: "pane must be a string" };
    }
    if (payload?.nudge !== undefined && !isValidNudge(payload.nudge)) {
      return { ok: false as const, error: "nudge must be an object with a string session" };
    }
    const optionTextError = oversizedOptionText(questions);
    if (optionTextError) return { ok: false as const, error: optionTextError };
    if (payload?.context !== undefined && typeof payload.context !== "string") {
      return { ok: false as const, error: "context must be a string" };
    }
    if (payload?.origin !== undefined) {
      const originError = invalidOrigin(payload.origin, fromAsk);
      if (originError) return { ok: false as const, error: originError };
      // A form-presentation gate answered from another surface is
      // completed by doorbell-then-Escape; without a nudge session and an
      // injectable pane it opens as a gate no surface can ever unblock
      // (SKILLS-60), so refuse it here instead of blocking a pane forever.
      // A kit gate rides the same doorbell, so it needs both too.
      const presented = payload.origin.presentation;
      if (presented === "form" || presented === "kit") {
        if (!payload.origin.paneId && !payload.pane) {
          return { ok: false as const, error: `presentation "${presented}" requires an injectable pane: set origin.paneId or the top-level pane` };
        }
        if (payload.nudge === undefined) {
          return { ok: false as const, error: `presentation "${presented}" requires a nudge session: the doorbell the Escape follows has no target without it` };
        }
      }
    }

    // Non-pane origins (run/tab/worktree-only) have no Escape seam to
    // guard, so they default to "wait" rather than forcing every caller
    // to spell it out; an explicit value always wins (spread order).
    const origin = payload?.origin ? { presentation: "wait" as const, ...payload.origin } : undefined;

    const owner = deriveOwner(origin, runSpawnedBy);
    const callerMeta = isPlainObject(payload?.meta) ? payload!.meta : undefined;
    const runStage = subject.startsWith("run:") && typeof callerMeta?.stage !== "string"
      ? deps.runCurrentStage?.(subject.slice("run:".length)) ?? null
      : null;
    const meta = runStage ? { ...(callerMeta ?? {}), stage: runStage } : callerMeta;
    const { row, supersededId } = store.open({
      ...(payload?.id !== undefined ? { id: payload.id } : {}),
      subject, kind, questions,
      meta, agent: payload?.agent, pane: payload?.pane, nudge: payload?.nudge,
      context: payload?.context, origin, owner,
    });

    // One timestamp for both the journal row and the broadcast frame (events:emit idiom).
    const emittedAt = Date.now();
    const label = typeof row.meta?.label === "string" ? row.meta.label : row.kind;
    const eventPayload = {
      id: row.id, subject: row.subject, kind: row.kind, questions: row.questions,
      meta: row.meta, agent: row.agent, paneId: row.pane, label,
      context: row.context, origin: row.origin, owner: row.owner,
      ...(opts.preAnswered ? { preAnswered: true as const } : {}),
    };
    emitGateEvent(`gate/opened/${row.id}`, eventPayload, emittedAt);

    // The supersede rule closes the old gate in the SAME store transaction;
    // its closed event fires here, alongside the opener's, sharing the
    // timestamp -- same subject/kind as the new gate (supersede only ever
    // matches on both), so no extra row fetch is needed.
    if (supersededId) {
      emitGateEvent(`gate/closed/${supersededId}`, {
        id: supersededId, subject: row.subject, kind: row.kind,
        reason: "superseded", supersededBy: row.id,
      }, emittedAt);
      // Fetched fresh (unlike the event payload above): a form-blocked pane
      // on the superseded gate never gets an answer, so it needs the same
      // doorbell-then-Escape delivery onAnswered gives a real answer.
      const supersededRow = store.get(supersededId);
      if (supersededRow && !sameOpenerPane(opts.opener ?? openerOf(row), supersededRow)) {
        firePush(push.onClosed(supersededRow), { verb: "gate:open", gateId: supersededRow.id });
      }
    }

    if (!opts.skipPush) firePush(push.onOpened(row), { verb: "gate:open", gateId: row.id });

    return { ok: true as const, data: { id: row.id, supersededId } };
  };

  const handlers: GateSiblingHandlers = {
    "gate:open": (rawPayload: unknown) => openGate(rawPayload, false),

    "gate:answer": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:answer"]["payload"] | undefined;
      const id = typeof payload?.id === "string" ? payload.id.trim() : "";
      const by = typeof payload?.by === "string" ? payload.by.trim() : "";
      if (!id) return { ok: false as const, error: "missing id" };
      if (!by) return { ok: false as const, error: "missing by" };
      const answers = payload?.answers;
      if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
        return { ok: false as const, error: "missing answers" };
      }

      const gate = store.get(id);
      if (!gate) return { ok: false as const, error: "not-found" };

      // A closed gate is a terminal rejection, checked before ownership or
      // shape: a caller answering a superseded gate needs to know what
      // replaced it, not that it lacks permission to answer a dead row.
      if (gate.status === "closed") {
        return {
          ok: false as const, error: "gate-closed", reason: gate.closedReason,
          ...(gate.supersededBy ? { supersededBy: gate.supersededBy } : {}),
        };
      }

      // Herd-owned gates require the owning shepherd's own session (or the
      // answering pane itself, or an explicit human --override); a null/
      // "human" owner is open to any caller.
      const owner = gate.owner;
      if (owner?.startsWith("herd:") && payload?.override !== true && by !== GATE_BY_PANE) {
        const shepherd = herdShepherd?.(owner.slice("herd:".length)) ?? null;
        const session = typeof payload?.session === "string" ? payload.session : "";
        if (!shepherd || session !== shepherd) return { ok: false as const, error: "owned-by", owner };
      }

      if (gate.kind === SLACK_OPEN_KIND && !SLACK_OPEN_ANSWERERS.includes(by)) {
        return { ok: false as const, error: SLACK_OPEN_REFUSAL };
      }

      const validationError = validateGateAnswers(gate.questions, answers as Record<string, unknown>);
      if (validationError) return { ok: false as const, error: validationError };

      // The writer's own session travels onto the answer row so gate-push
      // can skip notifying it (RT-133); it is not used for authorization
      // here (the owner guard above already read it).
      const writerSession = typeof payload?.session === "string" ? payload.session.trim() : "";
      const result = store.answer(id, answers as GateAnswer["answers"], by, {
        overridden: payload?.override === true,
        ...(writerSession ? { session: writerSession } : {}),
      });
      const emittedAt = Date.now();

      if (result.ok) {
        const row = result.row;
        const eventPayload = {
          id: row.id, subject: row.subject, kind: row.kind,
          answers: row.answer?.answers, by, paneId: row.pane,
        };
        emitGateEvent(`gate/answered/${row.id}`, eventPayload, emittedAt);
        firePostAnswerEffects(row);
        if (row.kind === SLACK_OPEN_KIND) {
          deps.slackOpenAnswered?.(row)
            .catch((err) => log?.warn({ err, gateId: row.id }, "gate:answer: the Slack open failed"));
        }
        // Winner-path release (by === "pane") shares the answer's timestamp:
        // one transaction, one moment, two events.
        if (result.released) emitReleased(row, emittedAt);
        return { ok: true as const, data: { row } };
      }

      // Loser-path release: a CAS-losing pane still proves it reconciled.
      if (result.released) emitReleased(result.row!, emittedAt);

      // A CAS loss is a defined outcome, not an error: the loser gets the
      // winning row typed, not an envelope hack. When the recorded
      // execution is "unassigned" and the posted answers deep-equal what's
      // on the row, this is the SAME request replayed (a client retry),
      // not a genuine conflict -- re-run the guarantee and return ok
      // clean, never conflict:true.
      if (result.reason === "already-answered") {
        const recordedRow = result.row!;
        if (recordedRow.execution === "unassigned" && deepEqual(recordedRow.answer?.answers, answers)) {
          fireGuaranteeRetry(recordedRow);
          return { ok: true as const, data: { row: recordedRow } };
        }
        return { ok: true as const, data: { row: recordedRow, conflict: true } };
      }
      return { ok: false as const, error: result.reason };
    },

    // Widened-Handler shape: receives the request AbortSignal from the seam,
    // same as events:wait, so a dead client's waiter is removed rather than
    // lingering to the cap. Clamping to 240s lives in gates-store.wait.
    "gate:wait": async (rawPayload: unknown, signal?: AbortSignal) => {
      const payload = rawPayload as Commands["gate:wait"]["payload"] | undefined;
      const id = typeof payload?.id === "string" ? payload.id.trim() : "";
      if (!id) return { ok: false as const, error: "missing id" };
      const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId.trim() : "";
      const result = await store.wait(id, { waitMs: num(payload?.waitMs), signal });
      if (result.status === "not-found") return { ok: false as const, error: "not-found" };
      if (result.status === "timeout") return { ok: true as const, data: { status: "timeout" as const } };
      // The non-herd half of the consumption stamp: gate-protocol sends a
      // doorbelled pane back here to re-read the registry, so a wait that
      // returns an ANSWER to the nudged session is that pane's recorded read.
      // Any other reader (shepherd, board, a watcher) does not consume, and a
      // close is not an answer to consume. The row is returned pre-stamp,
      // matching herd:answer's own ordering.
      if (result.status === "answered" && sessionId && result.row.nudge?.session === sessionId) {
        store.markConsumed(result.row.id);
      }
      return { ok: true as const, data: { status: result.status, row: result.row } };
    },

    "gate:list": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:list"]["payload"] | undefined;
      const statuses = Array.isArray(payload?.status)
        ? payload.status.filter((s): s is GateStatus => GATE_STATUSES.includes(s as GateStatus))
        : undefined;
      const { gates, cursor } = store.list({
        open: payload?.open,
        subject: typeof payload?.subject === "string" && payload.subject.trim() ? payload.subject.trim() : undefined,
        subjectPrefix: payload?.subjectPrefix,
        status: statuses,
        kind: payload?.kind,
        run: typeof payload?.run === "string" && payload.run.trim() ? payload.run.trim() : undefined,
        linked: payload?.linked === true,
        cursor: num(payload?.cursor),
        limit: clampListLimit(num(payload?.limit)),
      });
      return { ok: true as const, data: { gates, cursor } };
    },

    "gate:park": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:park"]["payload"] | undefined;
      const id = typeof payload?.id === "string" ? payload.id.trim() : "";
      if (!id) return { ok: false as const, error: "missing id" };
      const result = store.park(id);
      if (result.ok) {
        const row = store.get(id)!;
        emitGateEvent(`gate/parked/${row.id}`, { id: row.id, subject: row.subject, kind: row.kind }, Date.now());
        return { ok: true as const, data: { ok: true as const } };
      }
      return { ok: false as const, error: result.reason };
    },

    "gate:close": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:close"]["payload"] | undefined;
      const id = typeof payload?.id === "string" ? payload.id.trim() : "";
      const reason = payload?.reason;
      if (!id) return { ok: false as const, error: "missing id" };
      if (reason !== "abandoned" && reason !== "superseded" && reason !== "pruned") {
        return { ok: false as const, error: "invalid reason" };
      }
      const result = store.close(id, reason);
      if (result.ok) {
        const row = store.get(id)!;
        emitGateEvent(`gate/closed/${row.id}`, { id: row.id, subject: row.subject, kind: row.kind, reason: row.closedReason }, Date.now());
        firePush(push.onClosed(row), { verb: "gate:close", gateId: row.id });
        return { ok: true as const, data: { ok: true as const } };
      }
      return { ok: false as const, error: result.reason };
    },

    "gate:subscribe": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:subscribe"]["payload"] | undefined;
      const subjectPrefix = typeof payload?.subjectPrefix === "string" ? payload.subjectPrefix.trim() : "";
      const session = typeof payload?.session === "string" ? payload.session.trim() : "";
      const isOwnerScope = payload?.scope === "owner";
      const ownerRef = typeof payload?.ownerRef === "string" ? payload.ownerRef.trim() : "";
      if (!session) return { ok: false as const, error: "missing session" };
      // Owner rows carry an empty subjectPrefix by design (they route on
      // row.owner, not on subject), so the prefix-required check below is
      // only for prefix-scoped rows.
      if (isOwnerScope) {
        if (!ownerRef.startsWith("herd:")) return { ok: false as const, error: 'scope "owner" requires ownerRef starting "herd:"' };
      } else if (!subjectPrefix) {
        return { ok: false as const, error: "missing subjectPrefix" };
      }
      const sub = store.subscribe({
        subjectPrefix, session,
        ...(isOwnerScope && { scope: "owner" as const, ownerRef }),
      });
      return { ok: true as const, data: { id: sub.id } };
    },

    "gate:unsubscribe": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:unsubscribe"]["payload"] | undefined;
      const id = typeof payload?.id === "string" ? payload.id.trim() : "";
      if (!id) return { ok: false as const, error: "missing id" };
      const removed = store.unsubscribe(id);
      return { ok: true as const, data: { removed } };
    },

    "gate:subscriptions": async (rawPayload: unknown) => {
      const payload = rawPayload as Commands["gate:subscriptions"]["payload"] | undefined;
      const session = typeof payload?.session === "string" ? payload.session.trim() : "";
      const subscriptions = store.subscriptions({ live: payload?.live, session: session || undefined });
      return { ok: true as const, data: { subscriptions } };
    },
  };

  // Delegates to gate:open (called directly below) for validation,
  // supersede, and push semantics rather than reimplementing any of them --
  // this only computes what gate:open cannot derive on its own: subject,
  // presentation, and nudge/origin.
  const gateAsk = async (rawPayload: unknown): Promise<CommandResult<"gate:ask">> => {
    const payload = rawPayload as Commands["gate:ask"]["payload"] | undefined;
    const questions = payload?.questions;
    if (!Array.isArray(questions) || questions.length === 0 || !questions.every(isValidQuestion)) {
      return { ok: false as const, error: "invalid questions" };
    }
    const preAnswerResult = parsePreAnswer(payload?.preAnswer, questions, payload?.context);
    if (!preAnswerResult.ok) return preAnswerResult;
    const preAnswer = preAnswerResult.preAnswer;
    const sessionId = typeof payload?.sessionId === "string" && payload.sessionId.trim() ? payload.sessionId.trim() : undefined;
    const paneId = typeof payload?.paneId === "string" && payload.paneId.trim() ? payload.paneId.trim() : undefined;
    const explicitSubject = typeof payload?.subject === "string" && payload.subject.trim() ? payload.subject.trim() : undefined;

    const resolved = await resolveSubject({ subject: explicitSubject, sessionId });
    if (!resolved.ok) return { ok: false as const, error: resolved.error };

    const kind = typeof payload?.kind === "string" && payload.kind.trim() ? payload.kind.trim() : "question";
    const boardOnly = BOARD_ONLY_KINDS.has(kind);
    if (preAnswer && boardOnly) return { ok: false as const, error: "preAnswer is not allowed for board-only kinds" };
    const relay = payload?.shepherdRelay === true;
    const presentation = boardOnly || preAnswer || relay ? "wait" : gatePresentation({ paneId, sessionId, questions, kit: payload?.kitForm === true });
    // Only when a form was otherwise POSSIBLE: a pane-less ask waits for its
    // own reason, and an advisory there would teach the wrong lesson. The
    // gate still opens either way -- an over-cap wait gate is legitimate
    // (remote cards render any option count) -- the caller just learns WHY
    // the in-pane form never appeared, which no skill prose reached.
    const overCap = paneId && sessionId && !boardOnly && !preAnswer && !relay && presentation !== "kit"
      ? questions.filter((q) => q.options.length > GATE_FORM_OPTION_CAP)
      : [];

    const context = typeof payload?.context === "string" ? payload.context : undefined;

    const ownerIsHuman = deriveOwner(resolved.runId ? { runId: resolved.runId } : undefined, runSpawnedBy) === "human";
    if (ownerIsHuman && !EXEMPT_CONTEXT_KINDS.has(kind) && !context?.trim()) {
      return { ok: false as const, error: MISSING_CONTEXT_ERROR };
    }

    const rawOrigin = isPlainObject(payload?.origin) ? (payload!.origin as Record<string, unknown>) : {};
    const passthroughOrigin = Object.fromEntries(
      Object.entries(rawOrigin).filter(([key]) => !CEREMONY_ORIGIN_KEYS.has(key)),
    );
    const derivedOrigin: GateOrigin = { presentation };
    if (paneId && !preAnswer) derivedOrigin.paneId = paneId;
    if (resolved.runId) derivedOrigin.runId = resolved.runId;
    const runWorktree = resolved.runWorktree ?? (resolved.runId ? deps.runWorktree?.(resolved.runId) ?? undefined : undefined);
    if (runWorktree) derivedOrigin.worktree = runWorktree;
    const origin: GateOrigin = { ...passthroughOrigin, ...derivedOrigin } as GateOrigin;

    // Verify the launch and the assessment receipt together. Never persist them
    // on the gate. Check after resolving the subject, just before store.open.
    if (payload?.meta !== undefined && !isPlainObject(payload.meta))
      return { ok: false as const, error: "meta must be a plain object" };
    const meta = payload?.meta ? { ...payload.meta } : undefined;
    if (meta && "boardResponseId" in meta) {
      const id = meta.boardResponseId;
      if (typeof id !== "string" || !deps.currentResponse?.(id, resolved.subject))
        return { ok: false as const, error: "Superseded response" };
      if (kind === "respond-plan") {
        // Finish before the Board CLI's 60s RPC deadline. A late forge read
        // must never open a gate after the caller has given up.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        let fresh: boolean | undefined;
        try {
          fresh = await Promise.race([
            deps.planScopeCurrent?.(id),
            new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 45_000); }),
          ]);
        } catch {
          fresh = undefined;
        } finally {
          clearTimeout(timeout);
        }
        // A replacement or an owner change may have landed during the forge read.
        if (!deps.currentResponse(id, resolved.subject))
          return { ok: false as const, error: "Superseded response" };
        if (fresh === undefined)
          return { ok: false as const, error: "triage_read_failed" };
        if (!fresh || !deps.currentResponse(id, resolved.subject, kind, meta.boardConsultationId))
          return { ok: false as const, error: "Consultation changed" };
      }
      delete meta.boardResponseId;
      delete meta.boardConsultationId;
    }
    const opened = await openGate({
      subject: resolved.subject,
      kind,
      questions,
      ...(meta ? { meta } : {}),
      ...(typeof payload?.agent === "string" && payload.agent.trim() ? { agent: payload.agent } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(paneId && !preAnswer ? { pane: paneId } : {}),
      // A relayed gate keeps the worker's session: its doorbell, the watchdog and herd_nudge all key on the nudge.
      ...((presentation === "form" || presentation === "kit" || relay) && sessionId ? { nudge: { session: sessionId } } : {}),
      origin,
    }, false, true, preAnswer ? { skipPush: true, opener: { paneId, sessionId }, preAnswered: true } : {});
    if (!opened.ok) return opened;
    if (preAnswer) {
      // Answered in-store rather than through gate:answer: its owner guard refuses a herd-owned gate, and nothing here may reach a pane or shepherd.
      const answered = store.answer(opened.data.id, preAnswer.answers, preAnswer.by, {});
      if (!answered.ok) return { ok: false as const, error: "preAnswer: the gate closed before it could be answered" };
      const row = answered.row;
      emitGateEvent(`gate/answered/${row.id}`, {
        id: row.id, subject: row.subject, kind: row.kind,
        answers: row.answer?.answers, by: preAnswer.by, paneId: row.pane,
      }, Date.now());
      return {
        ok: true as const,
        data: {
          id: row.id, presentation, boardOnly, subject: resolved.subject, supersededId: opened.data.supersededId,
          preAnswered: true as const, row,
        },
      };
    }
    return {
      ok: true as const,
      data: {
        id: opened.data.id, presentation, boardOnly, subject: resolved.subject, supersededId: opened.data.supersededId,
        ...(overCap.length > 0 ? {
          formCapExceeded: overCap.map((q) => ({ question: q.id, options: q.options.length })),
          formCapAdvisory: FORM_CAP_ADVISORY,
        } : {}),
      },
    };
  };

  // Rules run cheapest first: the launch subject and the open-gate scans
  // read gates.db alone, while the session rule walks every run DB.
  //
  // Parked counts for the launch subject only; every other rule takes open
  // gates, since a parked gate is not live until its owner resumes the pane.
  // A pane-attention gate is the reconciler reporting on the pane, filed
  // under the launch subject, never a question the pane may ask, so no rule
  // counts one.
  //
  // herdr reuses pane ids and a dead pane's gate stays open, so the pane
  // rule's real guard is the session: when both sides carry one, the gate's
  // nudge session must be one of the caller's. Executor "gone" is a weaker
  // extra: the reconciler clears it once any live agent resolves to the
  // gate's pane, which a reused pane does. Delivery outcomes are no signal
  // here: they are recorded only after an answer or close, so no open row
  // carries one. Only form gates count, so a wait gate never licenses an
  // in-pane form.
  const gateForkCheck = async (rawPayload: unknown): Promise<CommandResult<"gate:fork-check">> => {
    const payload = rawPayload as Commands["gate:fork-check"]["payload"] | undefined;
    const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const sessionIds = [...new Set(
      (Array.isArray(payload?.sessionIds) ? payload!.sessionIds : []).map(text).filter((s): s is string => s !== undefined),
    )];
    const paneId = text(payload?.paneId);
    const launchSubject = text(payload?.subject);
    const worktrees = new Set(
      (Array.isArray(payload?.worktrees) ? payload!.worktrees : []).filter((w): w is string => typeof w === "string" && w.length > 0),
    );
    const allowOn = (match: "session" | "subject" | "pane" | "worktree", gate: GateRow): CommandResult<"gate:fork-check"> =>
      ({ ok: true as const, data: { allow: true, match, gateId: gate.id } });
    // A kit gate is drawn by the gate-form mod, so it never licenses an
    // AskUserQuestion under any rule.
    const askable = (g: GateRow): boolean => g.kind !== "pane-attention" && g.origin?.presentation !== "kit";

    if (launchSubject) {
      const hit = store.list({ subjectPrefix: launchSubject }).gates
        .find((g) => g.subject === launchSubject && askable(g) && (g.status === "open" || g.status === "parked"));
      if (hit) return allowOn("subject", hit);
    }

    const openGates = store.list({ open: true }).gates.filter(askable);
    const byPane = paneId
      ? openGates.find((g) =>
        g.origin?.presentation === "form"
        && (g.origin.paneId || g.pane) === paneId
        && g.executor !== "gone"
        && !(sessionIds.length > 0 && g.nudge?.session && !sessionIds.includes(g.nudge.session)))
      : undefined;
    if (byPane) return allowOn("pane", byPane);
    const byTree = openGates.find((g) =>
      g.subject.startsWith("run:") && g.origin?.worktree !== undefined && worktrees.has(g.origin.worktree));
    if (byTree) return allowOn("worktree", byTree);

    let askSubject: string | undefined;
    for (const sessionId of sessionIds) {
      const resolved = await resolveSubject({ sessionId });
      if (!resolved.ok) continue;
      askSubject ??= resolved.subject;
      const bySession = openGates.find((g) => g.subject === resolved.subject);
      if (bySession) return allowOn("session", bySession);
    }

    return { ok: true as const, data: { allow: false, ...(askSubject ? { subject: askSubject } : {}) } };
  };

  return {
    ...handlers,
    "gate:ask": gateAsk,
    "gate:fork-check": gateForkCheck,
    // Not a command: the router takes it out before the handler map is built.
    openSlackGate: (payload) => openGate(payload, true),
  };
}
