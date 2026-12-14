/**
 * Login-expired recovery, run inside the reconciler sweep. A Claude pane
 * whose login expired sits idle on "Login expired · Please run /login" and
 * never writes another status, so nothing else in rt notices it. Each sweep
 * reads idle panes' screens, opens a pane-attention gate (reason
 * "login-expired") per stuck agent, and once one pane on an account logs in
 * again, nudges every waiting pane on that account and closes their gates.
 * One login refreshes the whole account, so recovery is keyed by account.
 */

import type { Logger } from "pino";
import type { AgentRecord } from "../state/agents-store.ts";
import type { GateRow, GatesStore } from "./gates-store.ts";
import type { ExecutorView, GateQuestion } from "../../packages/rt-client/src/commands.ts";
import type { LivePane } from "./pane-resolve-live.ts";
import { classifyScreen } from "./herd-diagnose.ts";
import { deleteKvValue, listKvValues, setKvValue } from "../state/kv-blob.ts";

export const LOGIN_EXPIRED_REASON = "login-expired";

export const LOGIN_QUESTION: GateQuestion = {
  id: "action",
  label: "Claude login expired",
  multi: false,
  options: [
    { value: "log-in", label: "Log in" },
    { value: "logged-in", label: "I've logged in" },
    { value: "dismiss", label: "Dismiss" },
  ],
};

export const LOGIN_NUDGE =
  "Your Claude login was refreshed. Carry on with what you were doing when it expired.";

const RECOVERY_NS = "reconciler.loginRecovery";
/** A login nobody finished stops suppressing its pane's gate after this. */
export const RECOVERY_TTL_MS = 30 * 60 * 1000;
const PEEK_CAP_BYTES = 8192;

/** Claude Code's /login method picker with its first row, the subscription
    login, under the cursor (pasted from a captured screen). Matt's accounts
    all log in by subscription; a setting can choose another row if one ever
    does not. */
const LOGIN_PICKER_RE = /Select login method:/;
const SUBSCRIPTION_ROW_RE = /^\s*❯\s*1\.\s+Claude account with subscription/m;
const PICKER_WAIT_MS = 10_000;
const PICKER_POLL_MS = 500;

/** Lower case from Claude Code 2.1.341. */
const PICKER_FOOTER_RE = /^\s*Esc to cancel\s*$/i;
const RULE_RE = /^\s*─{20,}\s*$/;

/** Only the dialog below the screen's last rule counts, and only when it
    is the picker itself, ending in its own "Esc to cancel": the same words
    in the transcript above, or under any other dialog, never do. */
export function subscriptionRowSelected(screen: string): boolean {
  const lines = screen.split("\n");
  const lastRule = lines.findLastIndex((l) => RULE_RE.test(l));
  const dialog = lines.slice(lastRule + 1).filter((l) => l.trim() !== "");
  if (dialog.length === 0 || !PICKER_FOOTER_RE.test(dialog[dialog.length - 1]!)) return false;
  const text = dialog.join("\n");
  return LOGIN_PICKER_RE.test(text) && SUBSCRIPTION_ROW_RE.test(text);
}
/** A pane nudged this recently is not nudged again by an overlapping resume of the same expiry; a new expiry's gate lifts it. */
const RENUDGE_GUARD_MS = 2 * 60 * 1000;

interface Recovery {
  agentId: string;
  startedAt: number;
  /** Set once the login is known to work but a nudge did not deliver: the next sweep retries without waiting for a clear screen. */
  confirmedAt?: number;
}

export interface LoginRecoveryDeps {
  store: GatesStore;
  peek: (pane: LivePane) => Promise<string>;
  /** Types a prompt into an idle Claude pane and submits it. */
  prompt: (pane: LivePane, text: string) => Promise<{ ok: boolean; error?: string }>;
  /** Types raw text and Enter, for a slash command that opens a dialog and never reads "working". */
  command: (pane: LivePane, text: string) => Promise<{ ok: boolean; error?: string }>;
  /** Presses Enter in the pane. */
  enter: (pane: LivePane) => Promise<{ ok: boolean; error?: string }>;
  /** Test seams for the login picker's poll. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  emitOpened: (row: GateRow) => void;
  emitClosed: (row: Pick<GateRow, "id" | "subject" | "kind" | "closedReason">) => void;
  log: Logger;
  debounceSweeps: number;
}

export interface SweepInput {
  view: ExecutorView[];
  agents: AgentRecord[];
  panes: LivePane[];
  openGates: GateRow[];
  now: number;
}

export interface LoginRecovery {
  observe(input: SweepInput): Promise<void>;
  /** The human chose "log in" on this agent's gate. */
  startLogin(gateId: string, agentId: string, agents: AgentRecord[], panes: LivePane[] | null): Promise<void>;
  /** The human says the account is logged in again. */
  loggedIn(gateId: string, agentId: string, agents: AgentRecord[], panes: LivePane[] | null): Promise<void>;
  dismissed(agentId: string): void;
  /** The agent was cleared: drop anything a sweep in flight learned about it. */
  forget(agentId: string): void;
}

export function accountOf(rec: Pick<AgentRecord, "account"> | undefined): string {
  return rec?.account ?? "default";
}

export function isLoginGate(g: GateRow): boolean {
  return g.kind === "pane-attention" && g.meta?.["reason"] === LOGIN_EXPIRED_REASON;
}

function truncateToBytes(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  return buf.byteLength <= maxBytes ? s : buf.subarray(0, maxBytes).toString("utf8");
}

export function createLoginRecovery(deps: LoginRecoveryDeps): LoginRecovery {
  const log = deps.log.child({ module: "login-recovery" });
  const pending = new Map<string, number>();
  // A dismissed gate stays dismissed until the pane's screen clears.
  const dismissedAgents = new Set<string>();
  // Bumped by forget(): a sweep that read a screen before a clear must not act on it after.
  const generation = new Map<string, number>();
  const nudgedAt = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();

  const paneOf = (rec: AgentRecord | undefined, panes: LivePane[] | null): LivePane | null =>
    rec?.paneId && panes ? panes.find((p) => p.paneRef === rec.paneId) ?? null : null;

  function openLoginGates(): GateRow[] {
    return deps.store.list({ kind: "pane-attention", status: ["open", "parked"] }).gates.filter(isLoginGate);
  }

  function closeGate(g: GateRow): void {
    const res = g.status === "answered" ? deps.store.closeAnswered(g.id, "resolved") : deps.store.close(g.id, "resolved");
    if (res.ok) deps.emitClosed({ id: g.id, subject: g.subject, kind: g.kind, closedReason: "resolved" });
  }

  /** One resume per account at a time, so overlapping calls never nudge a pane twice.
      `since` is the clear generation the caller's view was read at: an agent
      cleared after it is dropped, never nudged. */
  function resumeAccount(
    account: string, agents: AgentRecord[], panes: LivePane[] | null, extra: string[], skip: string[] = [],
    since: ReadonlyMap<string, number> = new Map(generation),
  ): Promise<void> {
    const run = (inFlight.get(account) ?? Promise.resolve())
      .then(() => resumeAccountNow(account, agents, panes, extra, skip, since));
    const settled = run.catch(() => {});
    inFlight.set(account, settled);
    void settled.then(() => { if (inFlight.get(account) === settled) inFlight.delete(account); });
    return run;
  }

  /** Nudges every agent on `account` with an open login gate, plus `extra`.
      Only a delivered nudge closes its gate; the recovery record stays until
      its login pane is nudged, so a failed delivery is retried next sweep. */
  async function resumeAccountNow(
    account: string, agents: AgentRecord[], panes: LivePane[] | null, extra: string[], skip: string[],
    since: ReadonlyMap<string, number>,
  ): Promise<void> {
    const cleared = (agentId: string) => generation.get(agentId) !== since.get(agentId);
    const gates = openLoginGates().filter((g) => g.meta?.["account"] === account);
    const targets = new Set([...gates.map((g) => g.meta?.["agentId"] as string), ...extra]);
    for (const id of skip) targets.delete(id);
    for (const id of targets) if (cleared(id)) targets.delete(id);
    const delivered = new Set(skip);
    const now = Date.now();
    for (const agentId of targets) {
      if (now - (nudgedAt.get(agentId) ?? 0) < RENUDGE_GUARD_MS) {
        delivered.add(agentId);
        continue;
      }
      if (cleared(agentId)) {
        targets.delete(agentId);
        continue;
      }
      const pane = paneOf(agents.find((a) => a.id === agentId), panes);
      if (!pane) {
        log.warn({ agentId }, "login recovery: no live pane to nudge");
        continue;
      }
      const res = await deps.prompt(pane, LOGIN_NUDGE);
      if (!res.ok) {
        log.warn({ agentId, err: res.error }, "login recovery: nudge failed");
        continue;
      }
      nudgedAt.set(agentId, Date.now());
      delivered.add(agentId);
      pending.delete(agentId);
    }
    for (const g of gates) if (delivered.has(g.meta?.["agentId"] as string)) closeGate(g);
    const undelivered = [...targets].filter((id) => !delivered.has(id) && !cleared(id));
    if (undelivered.length === 0) {
      deleteKvValue(RECOVERY_NS, account);
    } else {
      const loginAgent = listKvValues<Recovery>(RECOVERY_NS)[account]?.agentId;
      const retryAgent = loginAgent && undelivered.includes(loginAgent) ? loginAgent : undelivered[0]!;
      setKvValue<Recovery>(RECOVERY_NS, account, { agentId: retryAgent, startedAt: now, confirmedAt: now });
    }
    log.info({ account, delivered: delivered.size, targets: targets.size }, "login recovery: resumed panes after login");
  }

  async function observe({ view, agents, panes, openGates, now }: SweepInput): Promise<void> {
    const recoveries = listKvValues<Recovery>(RECOVERY_NS);
    for (const [account, r] of Object.entries(recoveries)) {
      if (now - r.startedAt >= RECOVERY_TTL_MS) {
        deleteKvValue(RECOVERY_NS, account);
        delete recoveries[account];
      }
    }

    const generationAtStart = new Map(generation);
    const stale = (agentId: string) => generation.get(agentId) !== generationAtStart.get(agentId);
    const verdicts = new Map<string, boolean>();
    for (const v of view) {
      if (v.state !== "live") continue;
      const rec = agents.find((a) => a.id === v.agentId);
      const pane = paneOf(rec, panes);
      if (!pane || (pane.agentStatus !== "idle" && pane.agentStatus !== "done")) continue;
      try {
        verdicts.set(v.agentId, classifyScreen(await deps.peek(pane)) === "login-expired");
      } catch (err) {
        log.warn({ err, paneRef: pane.paneRef }, "login recovery: peek failed");
      }
    }

    // Any waiting pane reading clear means the account is logged in again,
    // whether through the pane rt sent /login to or one Matt fixed by hand.
    // A pane that cleared on its own is already running, so it gets no nudge.
    const loginGates = openGates.filter(isLoginGate);
    const accounts = new Set([...Object.keys(recoveries), ...loginGates.map((g) => g.meta?.["account"] as string)]);
    for (const account of accounts) {
      const recorded = recoveries[account]?.agentId;
      const loginAgent = recorded && accountOf(agents.find((x) => x.id === recorded)) === account ? recorded : undefined;
      const waiting = loginGates.filter((g) => g.meta?.["account"] === account).map((g) => g.meta?.["agentId"] as string);
      const cleared = [...(loginAgent ? [loginAgent] : []), ...waiting].filter((id) => verdicts.get(id) === false);
      if (cleared.length === 0 && recoveries[account]?.confirmedAt === undefined) continue;
      const selfCleared = cleared.filter((id) => id !== loginAgent);
      await resumeAccount(account, agents, panes, loginAgent ? [loginAgent] : [], selfCleared, generationAtStart);
    }
    const liveGates = openLoginGates();

    for (const [agentId, expired] of verdicts) {
      if (stale(agentId)) continue;
      const rec = agents.find((a) => a.id === agentId)!;
      const account = accountOf(rec);
      const gate = liveGates.find((g) => g.meta?.["agentId"] === agentId);
      if (!expired) {
        pending.delete(agentId);
        dismissedAgents.delete(agentId);
        if (gate) closeGate(gate);
        continue;
      }
      const count = (pending.get(agentId) ?? 0) + 1;
      pending.set(agentId, count);
      if (count < deps.debounceSweeps || gate || dismissedAgents.has(agentId)) continue;
      const v = view.find((x) => x.agentId === agentId)!;
      const subject = v.subject ?? `agent:${agentId}`;
      if (openGates.some((g) => g.kind === "pane-attention" && g.subject === subject)) continue;
      const pane = paneOf(rec, panes)!;
      let context = "";
      try {
        context = truncateToBytes(await deps.peek(pane), PEEK_CAP_BYTES);
      } catch {
        // The verdict above already read this screen; a second read failing leaves the gate without context.
      }
      if (stale(agentId)) continue;
      const { row } = deps.store.open({
        subject,
        kind: "pane-attention",
        questions: [LOGIN_QUESTION],
        meta: { agentId, paneRef: pane.paneRef, reason: LOGIN_EXPIRED_REASON, account },
        context,
        owner: "human",
        origin: { paneId: pane.paneRef, ...(rec.cwd ? { worktree: rec.cwd } : {}) },
      });
      nudgedAt.delete(agentId);
      deps.emitOpened(row);
    }
  }

  async function startLogin(gateId: string, agentId: string, agents: AgentRecord[], panes: LivePane[] | null): Promise<void> {
    const rec = agents.find((a) => a.id === agentId);
    const gate = deps.store.get(gateId);
    if (gate) closeGate(gate);
    const pane = paneOf(rec, panes);
    if (!pane) {
      log.warn({ agentId }, "login recovery: no live pane to log in from");
      return;
    }
    const genAtStart = generation.get(agentId);
    const cleared = () => generation.get(agentId) !== genAtStart;
    const res = await deps.command(pane, "/login");
    if (!res.ok) {
      log.warn({ agentId, err: res.error }, "login recovery: sending /login failed");
      return;
    }
    if (cleared()) return;
    const startedAt = Date.now();
    setKvValue<Recovery>(RECOVERY_NS, accountOf(rec), { agentId, startedAt });
    // The answered gate is spent, so a fresh one carries "I've logged in" for when the screen never shows the login finishing.
    if (gate) {
      const { row } = deps.store.open({
        subject: gate.subject,
        kind: "pane-attention",
        questions: [LOGIN_QUESTION],
        meta: { ...gate.meta, loginStartedAt: startedAt },
        context: gate.context ?? "",
        owner: gate.owner ?? "human",
        ...(gate.origin ? { origin: gate.origin } : {}),
      });
      deps.emitOpened(row);
    }
    // The record and the replacement gate are written first, so a daemon
    // restart during the wait still leaves "I've logged in" to press.
    await pickSubscriptionLogin(pane, cleared);
  }

  /** Chooses the subscription login on the picker /login opens. A picker
      that never shows, or shows another row selected, is left for Matt. */
  async function pickSubscriptionLogin(pane: LivePane, cleared: () => boolean): Promise<void> {
    const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
    const now = deps.now ?? Date.now;
    const deadline = now() + PICKER_WAIT_MS;
    let lastErr: unknown;
    let read = false;
    while (now() < deadline) {
      await sleep(PICKER_POLL_MS);
      if (cleared()) return;
      let screen: string;
      try {
        screen = await deps.peek(pane);
        read = true;
      } catch (err) {
        lastErr = err;
        continue;
      }
      if (!subscriptionRowSelected(screen)) continue;
      if (cleared()) return;
      const res = await deps.enter(pane);
      if (!res.ok) log.warn({ paneRef: pane.paneRef, err: res.error }, "login recovery: choosing the subscription login failed");
      return;
    }
    if (!read && lastErr !== undefined) {
      log.warn({ paneRef: pane.paneRef, err: lastErr }, "login recovery: could not read the pane for the login picker; left for a person");
    } else {
      log.info({ paneRef: pane.paneRef }, "login recovery: login picker never showed; left for a person");
    }
  }

  async function loggedIn(gateId: string, agentId: string, agents: AgentRecord[], panes: LivePane[] | null): Promise<void> {
    const gate = deps.store.get(gateId);
    if (gate) closeGate(gate);
    await resumeAccount(accountOf(agents.find((a) => a.id === agentId)), agents, panes, [agentId]);
  }

  return {
    observe,
    startLogin,
    loggedIn,
    dismissed(agentId) {
      dismissedAgents.add(agentId);
    },
    forget(agentId) {
      generation.set(agentId, (generation.get(agentId) ?? 0) + 1);
      pending.delete(agentId);
      dismissedAgents.delete(agentId);
      // A confirmed record still owes delivery to the account's other open gates, so it loses only its pane.
      for (const [account, r] of Object.entries(listKvValues<Recovery>(RECOVERY_NS))) {
        if (r.agentId !== agentId) continue;
        if (r.confirmedAt === undefined) deleteKvValue(RECOVERY_NS, account);
        else setKvValue<Recovery>(RECOVERY_NS, account, { ...r, agentId: "" });
      }
    },
  };
}
