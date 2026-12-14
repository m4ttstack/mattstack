/**
 * lib/daemon/reconciler.ts: the executor reconciler sweep. Derives each
 * agent's live pane state from a fresh herdr snapshot every pass, debounces
 * blocked/gone transitions across consecutive sweeps before acting, and
 * opens/closes "pane-attention" gates so a wedged or orphaned pane surfaces
 * in the human decision queue. See
 * docs/superpowers/specs/2026-09-11-executor-reconciler-design.md,
 * "Reconciler sweep" and "Attention gates".
 *
 * Expectation checking (retry/stuck handling for in-flight Escape/resume
 * sends) runs at the end of every sweep, against the same fresh snapshot
 * used for transition handling. See docs/superpowers/specs/
 * 2026-09-11-executor-reconciler-design.md, "Expectations".
 */

import type { Logger } from "pino";
import type { AgentRecord } from "../state/agents-store.ts";
import type { GateRow, GatesStore } from "./gates-store.ts";
import type {
  ExecutorState,
  ExecutorView,
  ReconcilerStatus,
  GateQuestion,
} from "../../packages/rt-client/src/commands.ts";
import { resolveLivePane, type LivePane, type PaneHints } from "./pane-resolve-live.ts";
import type { EscapeInjector } from "./gate-escape.ts";
import { hasQuestionForm } from "./question-form.ts";
import { computeView, gateAgentId } from "./reconciler-view.ts";
import { deleteKvValue, listKvValues, setKvValue } from "../state/kv-blob.ts";
import { createLoginRecovery, isLoginGate, type LoginRecoveryDeps } from "./login-recovery.ts";

const CLEARED_NS = "reconciler.cleared";
// Durable first-gone stamp per agent: ExecutorView.since is in-memory and
// resets on every daemon restart, so it can never clock an expiry.
const GONE_SINCE_NS = "reconciler.goneSince";
/** How long a gone (or cleared) executor with no open gates stays in the
    roster before its agents row is retired. Long enough for the board to
    surface the death and settle its lanes; gates.db's own 7-day retention
    keeps the has-open-gates guard meaningful under any TTL below it. */
const GONE_EXPIRY_MS = 24 * 60 * 60 * 1000;
// Mirrors gate-escalation.ts's own page ceiling: one page covers every
// practical gates.db size, and paging still guards against exceeding it.
const PAGE_SIZE = 1000;
// A pane peek is terminal capture, so the sweep bounds it before it becomes
// the gate's context.
const PANE_PEEK_CAP_BYTES = 8192;

export interface Expectation {
  gateId: string;
  agentId?: string;
  hints: PaneHints;
  expect: "leave-blocked" | "appear-live";
  /** Decremented per sweep; reset to its own starting value on a
      leave-blocked retry (not a fixed default) so a caller who passes a
      non-default deadline keeps that cadence across retries. */
  deadlineSweeps: number;
  retriesLeft: number;
}

/** The queue's internal shape: `initialDeadlineSweeps` is what "reset the
    deadline" resets to, captured once at `expect()` time since the public
    `Expectation` type carries only the live, decrementing countdown. */
interface PendingExpectation extends Expectation {
  readonly initialDeadlineSweeps: number;
  /** Sweeps in a row with no live pane, and how many of those mean the pane
      is gone: as long as a pane that stayed blocked would get. */
  readonly missedSweeps: number;
  readonly missedSweepsLimit: number;
}

export interface Reconciler {
  sweep(): Promise<void>;
  status(): ReconcilerStatus;
  /** Queues an expectation for checking at the end of every subsequent
      sweep, against a freshly resolved pane. */
  expect(e: Expectation): void;
  clear(agentId: string): void;
  /** agent:resume relaunched this agent: its cached gone reading is stale
      until the next sweep resolves the new pane. */
  resumed(agentId: string): void;
  /** The human dismissed this agent's attention gate: no new one for the
      same reading until the agent's state changes. */
  dismissed(agentId: string): void;
  executorFor(hints: PaneHints): { state: ExecutorState; pane: LivePane | null };
  /** The agent behind a gate row, via the same pane-then-field join the
      sweep's own view computation uses (reconciler-view.ts's gateAgentId).
      Read fresh against the last-swept pane snapshot -- stale between
      sweeps in exactly the way status()/executorFor() already are. */
  agentIdFor(gate: GateRow): string | null;
  /** Login-expired gate answers (see login-recovery.ts). */
  loginStart(gateId: string, agentId: string): Promise<void>;
  loggedIn(gateId: string, agentId: string): Promise<void>;
  loginDismissed(agentId: string): void;
}

/** An adopted record describes a pane rt did not launch, so it drives no
    attention gate or executor join until rt resumes it. */
export function onReconcilerRoster(rec: AgentRecord): boolean {
  return !rec.adopted || rec.lastResumedAt != null;
}

export interface ReconcilerDeps {
  store: GatesStore;
  listAgents: () => AgentRecord[];
  snapshot: () => Promise<LivePane[] | null>;
  peek: (pane: LivePane) => Promise<string>;
  emit: (topic: string, payload: Record<string, unknown>) => void;
  injectEscape: EscapeInjector;
  resumeAgent: (agentId: string) => Promise<{ ok: boolean; error?: string }>;
  /** Retires an expired executor's agents row (finished_at only) so the
      roster filter drops it and the daily prune eventually deletes it. */
  markAgentGone: (agentId: string, at: number) => void;
  log: Logger;
  /** Age at which a gone/cleared executor with no open gates is retired
      from the roster. Default GONE_EXPIRY_MS (24h). */
  goneExpiryMs?: number;
  /** Consecutive sweeps a blocked/gone reading must persist before the
      reconciler acts on it. Default 2 (spec "Reconciler sweep"). */
  debounceSweeps?: number;
  /** Pane input for login-expired recovery; omitted, the reconciler never reads screens for it. */
  login?: Pick<LoginRecoveryDeps, "prompt" | "command" | "enter" | "sleep" | "now">;
}

const ATTENTION_QUESTION: GateQuestion = {
  id: "action",
  label: "Pane needs attention",
  multi: false,
  options: ["focus-pane", "resume", "clear", "dismiss"],
};

/** Byte-accurate cap: peek text can carry multi-byte characters right at the
    boundary, so a char-length slice could still land over PANE_PEEK_CAP_BYTES. */
function truncateToBytes(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  return buf.byteLength <= maxBytes ? s : buf.subarray(0, maxBytes).toString("utf8");
}

export function createReconciler(deps: ReconcilerDeps): Reconciler {
  const debounceSweeps = deps.debounceSweeps ?? 2;
  const goneExpiryMs = deps.goneExpiryMs ?? GONE_EXPIRY_MS;
  const log = deps.log.child({ module: "reconciler" });

  // In-memory only, by design (spec "Reconciler sweep"): a daemon restart
  // re-derives every agent's state in one sweep, and the only replays that
  // causes (a re-opened attention gate) are idempotent via the store's own
  // subject check below, not this memory. Recovery CLOSE, unlike open, never
  // relies on this memory (see closeStaleAttentionGates): it re-derives its
  // targets from a fresh gate list every sweep, so it survives a restart
  // this memory alone could not.
  const previousStates = new Map<string, ExecutorState>();
  const pendingBlocked = new Map<string, number>();
  const pendingGone = new Map<string, number>();
  const attentionGateByAgent = new Map<string, string>();
  // Agents whose attention gate the human dismissed while the reading that
  // raised it still holds. Without this the next sweep re-raises it (the
  // debounce count never resets on a close), so dismiss never sticks. The
  // latch lifts on any state change, so a fresh disappearance alarms again.
  const dismissedWhile = new Map<string, ExecutorState>();
  // Onset tracking for ExecutorView.since (spec "since"): keyed independent
  // of previousStates so it stays correct through herdr-unreachable sweeps
  // too, where previousStates is deliberately left untouched. The pane id
  // is part of the key: a resume can open and lose a new pane between two
  // sweeps, and that is a new onset even though the state reads the same.
  const sinceByAgent = new Map<string, { state: ExecutorState; paneId: string | undefined; since: number }>();
  const expectations: PendingExpectation[] = [];
  let lastPanes: LivePane[] | null = null;
  let lastStatus: ReconcilerStatus = { sweptAt: 0, herdrReachable: false, executors: [] };

  /** Same dual-path emit shape handlers/gate.ts's own gate:open/gate:close
      emit (journal + broadcast, one topic per event) -- copied here rather
      than shared so a live consumer (board, notify bridge) sees an
      attention gate's own open/close exactly the way it sees any other
      gate's (spec "Attention gates are visible to live consumers"). */
  function emitGateOpened(row: GateRow): void {
    const label = typeof row.meta?.["label"] === "string" ? (row.meta["label"] as string) : row.kind;
    deps.emit(`gate/opened/${row.id}`, {
      id: row.id, subject: row.subject, kind: row.kind, questions: row.questions,
      meta: row.meta, agent: row.agent, paneId: row.pane, label,
      context: row.context, origin: row.origin, owner: row.owner,
    });
  }

  function emitGateClosed(row: Pick<GateRow, "id" | "subject" | "kind" | "closedReason">): void {
    deps.emit(`gate/closed/${row.id}`, { id: row.id, subject: row.subject, kind: row.kind, reason: row.closedReason });
  }

  const loginRecovery = deps.login
    ? createLoginRecovery({
        store: deps.store, peek: deps.peek, ...deps.login,
        emitOpened: emitGateOpened, emitClosed: emitGateClosed, log, debounceSweeps,
      })
    : null;

  /** origin.paneId/worktree for an attention gate, so the board's
      focus-pane route can resolve it the same way it resolves any other
      gate's origin. Omitted (not an empty object) when neither is known. */
  function attentionOrigin(v: ExecutorView, cwd: string | undefined): { paneId?: string; worktree?: string } | undefined {
    const origin: { paneId?: string; worktree?: string } = {};
    if (v.paneRef) origin.paneId = v.paneRef;
    if (cwd) origin.worktree = cwd;
    return Object.keys(origin).length > 0 ? origin : undefined;
  }

  function fetchOpenAndParkedGates(): GateRow[] {
    const out: GateRow[] = [];
    let cursor: number | undefined;
    for (;;) {
      const { gates, cursor: nextCursor } = deps.store.list({ limit: PAGE_SIZE, cursor });
      for (const g of gates) if (g.status === "open" || g.status === "parked") out.push(g);
      if (gates.length < PAGE_SIZE) break;
      cursor = nextCursor;
    }
    return out;
  }

  async function peekFor(paneRef: string | null, panes: LivePane[] | null): Promise<string> {
    if (!paneRef || !panes) return "";
    const pane = panes.find((p) => p.paneRef === paneRef);
    if (!pane) return "";
    try {
      return truncateToBytes(await deps.peek(pane), PANE_PEEK_CAP_BYTES);
    } catch (err) {
      log.warn({ err, paneRef }, "reconciler: peek failed, opening attention gate without context");
      return "";
    }
  }

  /** Ownership routing (spec "Ownership routing"): a herd member's own
      gates carry their shepherd as owner (`herd:<id>`); the attention gate
      for that agent must route the same way, not fall back to human. Takes
      the first non-"human" owner among the agent's joined open/parked
      gates; "human" (including no joined gates at all) is the default. */
  function ownerForAttentionGate(v: ExecutorView, gatesSnapshot: GateRow[]): string {
    for (const gateId of v.openGateIds) {
      const joined = gatesSnapshot.find((row) => row.id === gateId);
      if (joined?.owner && joined.owner !== "human") return joined.owner;
    }
    return "human";
  }

  /** Opens the attention gate and records it, pushing the new row into
      `gatesSnapshot` too so a later agent in the same sweep pass that
      somehow shares a subject still sees it occupied. */
  async function openAttentionGate(
    v: ExecutorView,
    reason: "blocked" | "gone",
    panes: LivePane[] | null,
    gatesSnapshot: GateRow[],
    cwd: string | undefined,
  ): Promise<void> {
    const context = await peekFor(v.paneRef, panes);
    const owner = ownerForAttentionGate(v, gatesSnapshot);
    const origin = attentionOrigin(v, cwd);
    const { row } = deps.store.open({
      subject: v.subject ?? `agent:${v.agentId}`,
      kind: "pane-attention",
      questions: [ATTENTION_QUESTION],
      meta: { agentId: v.agentId, paneRef: v.paneRef, reason },
      context,
      owner,
      ...(origin ? { origin } : {}),
    });
    attentionGateByAgent.set(v.agentId, row.id);
    gatesSnapshot.push(row);
    emitGateOpened(row);
  }

  /** Recovery close (spec "Recovery close survives a restart"): derives its
      targets from a FRESH open/parked gate list every call, never from
      `attentionGateByAgent` -- that map is only ever populated by THIS
      process's own openAttentionGate calls, so relying on it here would
      strand an attention gate open forever across a daemon restart even
      after its pane came back live. Matches on `meta.agentId` (attention
      gates carry no origin/pane/nudge join hints of their own). */
  function closeStaleAttentionGates(agentId: string, gatesSnapshot: GateRow[]): void {
    for (const g of gatesSnapshot) {
      if (g.kind !== "pane-attention" || isLoginGate(g)) continue;
      if (g.meta?.["agentId"] !== agentId) continue;
      // "resolved" (not "abandoned"): the pane came back on its own, it
      // wasn't given up on. clear() below uses "abandoned" for the
      // human/user-initiated close -- the two must read differently in
      // any UI that surfaces closedReason.
      deps.store.close(g.id, "resolved");
      emitGateClosed({ id: g.id, subject: g.subject, kind: g.kind, closedReason: "resolved" });
    }
    attentionGateByAgent.delete(agentId);
  }

  /** Stale executor-stamp clear (spec "Answer-time executor guarantee"
      companion): a gate stamped executor "gone" while its agent was gone
      must not keep reading "gone" once that same agent is live again --
      the stamp is cleared back to unset, the same round trip markExecutor
      itself documents. */
  function clearStaleExecutorStamps(v: ExecutorView, gatesSnapshot: GateRow[]): void {
    for (const gateId of v.openGateIds) {
      const g = gatesSnapshot.find((row) => row.id === gateId);
      if (g?.executor === "gone") deps.store.markExecutor(gateId, null);
    }
  }

  /** herdr's status goes stale on a form that sat through a sleep/wake, so a
      pane herdr reads live is still holding the gate's form while the form
      is on screen. An unreadable screen proves nothing and counts as no form. */
  async function formOnScreen(pane: LivePane): Promise<boolean> {
    try {
      return hasQuestionForm(await deps.peek(pane));
    } catch (err) {
      log.warn({ err, paneRef: pane.paneRef }, "reconciler: peek failed, trusting herdr status for delivery");
      return false;
    }
  }

  /** Checks each pending expectation against `panes` and resolves, retries,
      or drops it. `panes === null` (herdr unreachable) is a no-op for the
      whole queue: an unknown read proves nothing about pane state, so a
      sweep that can't reach herdr must not consume anyone's deadline
      (spec "Expectations"; controller ruling). */
  async function checkExpectations(panes: LivePane[] | null): Promise<void> {
    if (panes === null) return;

    const remaining: PendingExpectation[] = [];
    for (const pe of expectations) {
      const pane = resolveLivePane(pe.hints, panes);
      const paneLive = pane !== null && pane.agentStatus !== "blocked";

      if (pe.expect === "leave-blocked") {
        // A consumed answer was delivered whatever the pane looks like now:
        // the pane may have closed (a review that posted and exited) or be
        // blocked on its NEXT form, and an Escape sent then would cancel that
        // form. Only an unconsumed answer needs the pane watched.
        const row = deps.store.get(pe.gateId);
        const consumed = row?.consumedAt != null;
        // A mod draws and closes a kit gate itself: no keypress may reach its pane.
        const kit = (row?.origin as { presentation?: string } | null | undefined)?.presentation === "kit";
        if (consumed || kit || (paneLive && !(await formOnScreen(pane)))) {
          deps.store.markDelivery(pe.gateId, "confirmed");
          deps.emit("reconciler.delivery", { gateId: pe.gateId, outcome: "confirmed" });
          continue;
        }
        // A retry is spent only on a pane that can take the key, so a pane
        // missing for a sweep still gets its Escape when it is back.
        if (pane === null) {
          const missedSweeps = pe.missedSweeps + 1;
          if (missedSweeps < pe.missedSweepsLimit) {
            remaining.push({ ...pe, missedSweeps });
            continue;
          }
          deps.store.markDelivery(pe.gateId, "stuck");
          deps.emit("reconciler.delivery", { gateId: pe.gateId, outcome: "stuck" });
          continue;
        }
        const deadlineSweeps = pe.deadlineSweeps - 1;
        if (deadlineSweeps > 0) {
          remaining.push({ ...pe, deadlineSweeps, missedSweeps: 0 });
          continue;
        }
        if (pe.retriesLeft > 0) {
          // Pinned to the pane this sweep read: a pane that took its place
          // since may hold a form nobody has answered.
          const res = await deps.injectEscape(pe.hints, { paneRef: pane.paneRef });
          if (!res.ok) {
            log.warn(
              { gateId: pe.gateId, err: res.error },
              "reconciler: expectation retry escape inject failed",
            );
          }
          remaining.push({ ...pe, deadlineSweeps: pe.initialDeadlineSweeps, retriesLeft: pe.retriesLeft - 1, missedSweeps: 0 });
          continue;
        }
        deps.store.markDelivery(pe.gateId, "stuck");
        deps.emit("reconciler.delivery", { gateId: pe.gateId, outcome: "stuck" });
        continue;
      }

      // appear-live
      if (paneLive) {
        deps.store.markExecution(pe.gateId, null);
        deps.emit("reconciler.execution", { gateId: pe.gateId, execution: null });
        continue;
      }
      const deadlineSweeps = pe.deadlineSweeps - 1;
      if (deadlineSweeps > 0) {
        remaining.push({ ...pe, deadlineSweeps });
        continue;
      }
      deps.store.markExecution(pe.gateId, "unassigned");
      deps.emit("reconciler.execution", { gateId: pe.gateId, execution: "unassigned" });
    }

    expectations.length = 0;
    expectations.push(...remaining);
  }

  async function sweep(): Promise<void> {
    // Records before panes: a resume writes its pane id only after herdr made
    // the pane, so every pane id read here is one the snapshot can contain.
    // A resume that lands during the snapshot leaves the old pane id paired
    // with a list that may no longer hold it, so one re-read and re-snapshot
    // follows; a second move inside that window waits for the next sweep.
    const liveAgents = () => deps.listAgents().filter((a) => a.finishedAt == null);
    let agents = liveAgents();
    let panes = await deps.snapshot();
    const reread = liveAgents();
    const paneIdBefore = new Map(agents.map((a) => [a.id, a.paneId]));
    if (reread.some((a) => paneIdBefore.has(a.id) && paneIdBefore.get(a.id) !== a.paneId)) {
      agents = reread;
      panes = await deps.snapshot();
    }
    lastPanes = panes;
    const herdrReachable = panes !== null;
    const now = Date.now();

    const clearedMap = listKvValues<{ clearedAt: number }>(CLEARED_NS);
    const clearedAgentIds = new Set(Object.keys(clearedMap));
    const goneSinceMap = listKvValues<{ goneAt: number }>(GONE_SINCE_NS);
    const openParkedGates = fetchOpenAndParkedGates();

    const view = computeView(
      { agents, panes, openGates: openParkedGates, clearedAgentIds, visibleWorkspaceIds: null },
      now,
    );

    // herdr unreachable: every agent reads "unknown" (computeView) and
    // previousStates is left untouched here, so a restart never fires a
    // spurious transition into OR back out of "unknown" (spec "Reconciler
    // sweep": "no transitions fire on unknown").
    if (herdrReachable) {
      for (const v of view) {
        const prevState = previousStates.get(v.agentId);
        if (prevState !== undefined && prevState !== v.state) {
          deps.emit("reconciler.transition", {
            agentId: v.agentId,
            from: prevState,
            to: v.state,
            paneRef: v.paneRef,
            gateIds: v.openGateIds,
          });
        }

        const subject = v.subject ?? `agent:${v.agentId}`;
        if (dismissedWhile.get(v.agentId) !== v.state) dismissedWhile.delete(v.agentId);
        const dismissed = dismissedWhile.has(v.agentId);

        if (v.state === "blocked") {
          const count = (pendingBlocked.get(v.agentId) ?? 0) + 1;
          pendingBlocked.set(v.agentId, count);
          // A legitimate form presentation is blocked by design: any
          // open/parked gate already on the subject (the form gate itself,
          // or an attention gate from an earlier pass) means skip.
          const occupied = openParkedGates.some((g) => g.subject === subject);
          if (count >= debounceSweeps && !occupied && !dismissed) {
            const cwd = agents.find((a) => a.id === v.agentId)?.cwd;
            await openAttentionGate(v, "blocked", panes, openParkedGates, cwd);
          }
        } else {
          pendingBlocked.delete(v.agentId);
        }

        if (v.state === "gone") {
          const count = (pendingGone.get(v.agentId) ?? 0) + 1;
          pendingGone.set(v.agentId, count);
          // Unlike blocked, an existing joined gate is the TRIGGER here
          // (the orphaned run's own gate row), not a reason to skip; only
          // dedupe against an attention gate this sweep already opened.
          if (count >= debounceSweeps && v.openGateIds.length > 0) {
            for (const gateId of v.openGateIds) deps.store.markExecutor(gateId, "gone");
            const hasAttentionGate = openParkedGates.some(
              (g) => g.kind === "pane-attention" && g.subject === subject,
            );
            // A parked gate's pane is gone by design: its owner parked the
            // gate and closed the pane, and the recorded answer is what
            // brings it back (answer-time executor guarantee). Only an OPEN
            // joined gate makes the absence an orphaned run.
            const allParked = v.openGateIds.every(
              (id) => openParkedGates.find((g) => g.id === id)?.status === "parked",
            );
            if (!hasAttentionGate && !allParked && !dismissed) {
              const cwd = agents.find((a) => a.id === v.agentId)?.cwd;
              await openAttentionGate(v, "gone", panes, openParkedGates, cwd);
            }
          }
          // Roster expiry: only a debounced gone reading with NO joined
          // gates qualifies -- an open gate still needs the tombstone (the
          // attention flow and the answer-time executor guarantee both hang
          // off it), and a parked gate's recorded answer is what revives
          // its pane. The clock is a durable kv stamp, never `since`, which
          // is in-memory and restarts with the daemon.
          if (count >= debounceSweeps && v.openGateIds.length === 0) {
            const stamp = goneSinceMap[v.agentId];
            if (!stamp) {
              setKvValue(GONE_SINCE_NS, v.agentId, { goneAt: now });
            } else if (now - stamp.goneAt >= goneExpiryMs) {
              expireAgent(v.agentId, now);
            }
          }
        } else {
          pendingGone.delete(v.agentId);
          if (goneSinceMap[v.agentId]) deleteKvValue(GONE_SINCE_NS, v.agentId);
          if (v.state === "cleared") {
            const clearedAt = clearedMap[v.agentId]?.clearedAt;
            if (clearedAt !== undefined && now - clearedAt >= goneExpiryMs) {
              expireAgent(v.agentId, now);
            }
          }
        }

        // Recovery close and stale-stamp clearing run on every "live"
        // reading, not just a detected blocked/gone -> live TRANSITION:
        // after a daemon restart, previousStates starts empty, so the first
        // post-restart sweep for an agent that came back live while the
        // daemon was down would never satisfy a `prevState === "blocked"`
        // check even though its attention gate and "gone" executor stamp
        // are both still sitting open from before the restart.
        if (v.state === "live") {
          closeStaleAttentionGates(v.agentId, openParkedGates);
          clearStaleExecutorStamps(v, openParkedGates);
        }

        previousStates.set(v.agentId, v.state);
      }
    }

    if (panes !== null && loginRecovery) {
      try {
        await loginRecovery.observe({ view, agents, panes, openGates: fetchOpenAndParkedGates(), now });
      } catch (err) {
        log.warn({ err }, "reconciler: login recovery pass failed");
      }
    }

    await checkExpectations(panes);

    // Onset tracking (spec "since"): carries the prior onset forward when
    // an agent's state is unchanged from the last sweep that saw it, so
    // ReconcilerStatus consumers read "since when has this been true", not
    // "when did we last sweep". Runs unconditionally (not gated on
    // herdrReachable) so "unknown" during an outage gets its own honest
    // onset too, rather than ticking forward on every unreachable sweep.
    const paneIdOf = new Map(agents.map((a) => [a.id, a.paneId]));
    for (const v of view) {
      const prior = sinceByAgent.get(v.agentId);
      const paneId = paneIdOf.get(v.agentId);
      if (prior && prior.state === v.state && prior.paneId === paneId) {
        v.since = prior.since;
      } else {
        sinceByAgent.set(v.agentId, { state: v.state, paneId, since: now });
        v.since = now;
      }
    }

    lastStatus = { sweptAt: now, herdrReachable, executors: view };
  }

  /** Retire an expired executor: the agents row gets finished_at (dropping
      it from the next sweep's roster; the daily prune deletes it later),
      and both kv tombstones go with it so the namespaces stay bounded. */
  function expireAgent(agentId: string, at: number): void {
    deps.markAgentGone(agentId, at);
    deleteKvValue(GONE_SINCE_NS, agentId);
    deleteKvValue(CLEARED_NS, agentId);
    pendingGone.delete(agentId);
    pendingBlocked.delete(agentId);
    previousStates.delete(agentId);
    dismissedWhile.delete(agentId);
    attentionGateByAgent.delete(agentId);
    sinceByAgent.delete(agentId);
    log.info({ agentId }, "expired a gone executor from the roster");
  }

  function clear(agentId: string): void {
    setKvValue(CLEARED_NS, agentId, { clearedAt: Date.now() });
    loginRecovery?.forget(agentId);

    const agents = deps.listAgents();
    const gatesSnapshot = fetchOpenAndParkedGates();
    const toClose = new Map<string, GateRow>();
    for (const g of gatesSnapshot) {
      if (gateAgentId(g, agents, lastPanes) === agentId) toClose.set(g.id, g);
    }
    const trackedAttentionGate = attentionGateByAgent.get(agentId);
    if (trackedAttentionGate && !toClose.has(trackedAttentionGate)) {
      const row = gatesSnapshot.find((g) => g.id === trackedAttentionGate) ?? deps.store.get(trackedAttentionGate);
      if (row) toClose.set(row.id, row);
    }
    for (const [id, row] of toClose) {
      deps.store.close(id, "abandoned");
      emitGateClosed({ id, subject: row.subject, kind: row.kind, closedReason: "abandoned" });
    }

    attentionGateByAgent.delete(agentId);
    pendingBlocked.delete(agentId);
    pendingGone.delete(agentId);
    previousStates.delete(agentId);

    // The tombstone maps this agent to "cleared" on every future sweep
    // (computeView checks clearedAgentIds first), but lastStatus is only
    // rebuilt on the sweep tick -- up to a full interval away. A status
    // consumer refetching right after the clear round-trips (the board
    // reloads on the click) must see the state the tombstone already
    // decided, so flip the cached entry in place.
    const cached = lastStatus.executors.find((e) => e.agentId === agentId);
    if (cached && cached.state !== "cleared") {
      cached.state = "cleared";
      cached.since = Date.now();
      const paneId = agents.find((a) => a.id === agentId)?.paneId;
      sinceByAgent.set(agentId, { state: "cleared", paneId, since: cached.since });
    }
  }

  function executorFor(hints: PaneHints): { state: ExecutorState; pane: LivePane | null } {
    if (lastPanes === null) return { state: "unknown", pane: null };
    const pane = resolveLivePane(hints, lastPanes);
    if (!pane) return { state: "gone", pane: null };
    return { state: pane.agentStatus === "blocked" ? "blocked" : "live", pane };
  }

  // A full sweep here would advance every other agent's blocked/gone
  // debounce early, so only this agent's cached entry changes.
  function resumed(agentId: string): void {
    const cached = lastStatus.executors.find((e) => e.agentId === agentId);
    if (!cached || (cached.state !== "gone" && cached.state !== "blocked")) return;
    cached.state = "unknown";
    cached.paneRef = null;
    cached.since = Date.now();
    pendingGone.delete(agentId);
    pendingBlocked.delete(agentId);
    const paneId = deps.listAgents().find((a) => a.id === agentId)?.paneId;
    sinceByAgent.set(agentId, { state: "unknown", paneId, since: cached.since });
  }

  function agentIdFor(gate: GateRow): string | null {
    return gateAgentId(gate, deps.listAgents(), lastPanes);
  }

  return {
    sweep,
    status: () => lastStatus,
    expect(e) {
      expectations.push({
        ...e,
        initialDeadlineSweeps: e.deadlineSweeps,
        missedSweeps: 0,
        missedSweepsLimit: e.deadlineSweeps * (e.retriesLeft + 1),
      });
    },
    clear,
    resumed,
    dismissed(agentId) {
      const current = lastStatus.executors.find((v) => v.agentId === agentId)?.state;
      if (current === "gone" || current === "blocked") dismissedWhile.set(agentId, current);
    },
    executorFor,
    agentIdFor,
    async loginStart(gateId, agentId) {
      await loginRecovery?.startLogin(gateId, agentId, deps.listAgents(), await deps.snapshot());
    },
    async loggedIn(gateId, agentId) {
      await loginRecovery?.loggedIn(gateId, agentId, deps.listAgents(), await deps.snapshot());
    },
    loginDismissed(agentId) {
      loginRecovery?.dismissed(agentId);
    },
  };
}
