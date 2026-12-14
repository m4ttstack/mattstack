import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { createGatesStore, type GatesStore } from "../gates-store.ts";
import { createReconciler, type Reconciler } from "../reconciler.ts";
import { LOGIN_NUDGE, subscriptionRowSelected } from "../login-recovery.ts";
import { deleteKvValue } from "../../state/kv-blob.ts";
import type { AgentRecord } from "../../state/agents-store.ts";
import type { LivePane } from "../pane-resolve-live.ts";

const log = pino({ level: "silent" });
const LOGIN_SCREEN = readFileSync(join(import.meta.dir, "fixtures", "pane-login-expired.txt"), "utf8");
const PICKER_SCREEN = readFileSync(join(import.meta.dir, "fixtures", "pane-login-method.txt"), "utf8");
const RULE = "─".repeat(60);
const CLEAR_SCREEN = ["⏺ Working on it.", "", RULE, "❯ ", RULE, "  ? for shortcuts"].join("\n");
const LOGGED_IN_SCREEN = LOGIN_SCREEN.replace("⏺ Login expired · Please run /login", "⏺ Login expired · Please run /login\n\n❯ /login\n  ⎿  Login successful");

let store: GatesStore;
let agents: AgentRecord[];
let panes: LivePane[];
let screens: Map<string, string>;
let prompts: Array<{ pane: string; text: string }>;
let commands: Array<{ pane: string; text: string }>;
let enters: string[];
let clock: number;
let sleepHook: (() => void) | null;
let reconciler: Reconciler;
let account: string;
let failNudge: Set<string>;
let peekHook: ((pane: string) => Promise<void>) | null;
let promptHook: ((pane: string) => void) | null;
let other: string;

const agent = (id: string, paneId: string, acct: string, subject?: string): AgentRecord => ({
  id, repo: "gitlab.com/g/p", cwd: `/wt/${id}`, provider: "claude", surface: "herdr",
  sessionId: `s-${id}`, createdAt: 1, paneId, account: acct, ...(subject ? { subject } : {}),
});
const pane = (paneRef: string, agentStatus: LivePane["agentStatus"] = "idle"): LivePane => ({
  paneRef, sockPath: "/s", workspaceId: "w1", agentStatus,
});

function loginGates() {
  return store.list({ kind: "pane-attention", limit: 100 }).gates.filter((g) => g.meta?.["reason"] === "login-expired");
}
const open = () => loginGates().filter((g) => g.status === "open");

beforeEach(() => {
  // Recovery state lives in the shared test state.db, so each test gets its own account names.
  account = `acct-${crypto.randomUUID().slice(0, 8)}`;
  other = `acct-${crypto.randomUUID().slice(0, 8)}`;
  store = createGatesStore({ dbPath: ":memory:", log });
  agents = [
    agent("ag-a", "w1:p1", account, "mr:gitlab.com/g/p!1"),
    agent("ag-b", "w1:p2", account, "mr:gitlab.com/g/p!2"),
    agent("ag-c", "w1:p3", other),
  ];
  panes = [pane("w1:p1"), pane("w1:p2"), pane("w1:p3")];
  screens = new Map([["w1:p1", LOGIN_SCREEN], ["w1:p2", LOGIN_SCREEN], ["w1:p3", CLEAR_SCREEN]]);
  prompts = [];
  commands = [];
  enters = [];
  clock = 0;
  sleepHook = null;
  failNudge = new Set();
  peekHook = null;
  promptHook = null;
  reconciler = createReconciler({
    store,
    listAgents: () => agents,
    snapshot: async () => panes,
    peek: async (p) => {
      await peekHook?.(p.paneRef);
      return screens.get(p.paneRef) ?? "";
    },
    emit: () => {},
    injectEscape: async () => ({ ok: false, error: "unused" }),
    resumeAgent: async () => ({ ok: true }),
    markAgentGone: () => {},
    log,
    login: {
      prompt: async (p, text) => {
        prompts.push({ pane: p.paneRef, text });
        promptHook?.(p.paneRef);
        return failNudge.has(p.paneRef) ? { ok: false, error: "refused" } : { ok: true };
      },
      command: async (p, text) => {
        commands.push({ pane: p.paneRef, text });
        if (text === "/login") screens.set(p.paneRef, PICKER_SCREEN);
        return { ok: true };
      },
      enter: async (p) => { enters.push(p.paneRef); return { ok: true }; },
      sleep: async (ms) => { clock += ms; sleepHook?.(); },
      now: () => clock,
    },
  });
});

// clear() tombstones live in the shared test state.db, keyed by these fixed agent ids.
afterEach(() => {
  for (const id of ["ag-a", "ag-b", "ag-c"]) deleteKvValue("reconciler.cleared", id);
});

describe("login-expired detection", () => {
  test("a login screen held for two sweeps opens one login gate per stuck agent, carrying its account", async () => {
    await reconciler.sweep();
    expect(open()).toHaveLength(0);
    await reconciler.sweep();
    const gates = open();
    expect(gates.map((g) => g.meta?.["agentId"]).sort()).toEqual(["ag-a", "ag-b"]);
    expect(gates.every((g) => g.meta?.["account"] === account)).toBe(true);
    expect(gates.find((g) => g.meta?.["agentId"] === "ag-a")!.subject).toBe("mr:gitlab.com/g/p!1");
    expect(gates[0]!.questions[0]!.options.map((o) => (typeof o === "string" ? o : o.value))).toEqual(["log-in", "logged-in", "dismiss"]);
  });

  test("a working pane is not read, and a live pane's own recovery close leaves its login gate open", async () => {
    panes = [pane("w1:p1", "working"), pane("w1:p2"), pane("w1:p3")];
    await reconciler.sweep();
    await reconciler.sweep();
    await reconciler.sweep();
    expect(open().map((g) => g.meta?.["agentId"])).toEqual(["ag-b"]);
  });
});

describe("login-expired recovery", () => {
  async function stuck() {
    await reconciler.sweep();
    await reconciler.sweep();
  }
  const gateOf = (id: string) => open().find((g) => g.meta?.["agentId"] === id)!;

  test("log in sends /login to that pane and swaps its gate for a fresh one", async () => {
    await stuck();
    const before = gateOf("ag-a");
    store.answer(before.id, { action: "log-in" }, "human");
    await reconciler.loginStart(before.id, "ag-a");
    expect(commands).toEqual([{ pane: "w1:p1", text: "/login" }]);
    expect(store.get(before.id)!.status).toBe("closed");
    expect(typeof gateOf("ag-a").meta?.["loginStartedAt"]).toBe("number");
  });

  test("log in picks the subscription row on the login picker", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    await reconciler.loginStart(gate.id, "ag-a");
    expect(enters).toEqual(["w1:p1"]);
  });

  test("an agent cleared while waiting for the picker gets no Enter, and clear closes its gate", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    sleepHook = () => reconciler.clear("ag-a");
    await reconciler.loginStart(gate.id, "ag-a");
    expect(enters).toEqual([]);
    expect(open().map((g) => g.meta?.["agentId"])).toEqual(["ag-b"]);
  });

  test("the replacement gate is open before the picker wait starts", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    let openDuringWait: unknown[] = [];
    sleepHook = () => {
      openDuringWait = open().map((g) => g.meta?.["agentId"]).sort();
    };
    await reconciler.loginStart(gate.id, "ag-a");
    expect(openDuringWait).toEqual(["ag-a", "ag-b"]);
  });

  test("the picker wait ends at its deadline however slow the reads are", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    let reads = 0;
    peekHook = async () => {
      reads++;
      clock += 4_000;
      throw new Error("pane read timed out");
    };
    await reconciler.loginStart(gate.id, "ag-a");
    expect(enters).toEqual([]);
    expect(reads).toBeLessThanOrEqual(3);
  });

  test("the picker's lower-case footer from Claude Code 2.1.341 counts", () => {
    const lower = PICKER_SCREEN.replace("Esc to cancel", "esc to cancel");
    expect(lower).not.toBe(PICKER_SCREEN);
    expect(subscriptionRowSelected(lower)).toBe(true);
  });

  test("only the captured picker with the subscription row selected counts", () => {
    const other = PICKER_SCREEN.replace("❯ 1.", "  1.").replace("  2. Anthropic", "❯ 2. Anthropic");
    const pickerInTranscript = `${PICKER_SCREEN}\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  ? for shortcuts\n`;
    expect(subscriptionRowSelected(PICKER_SCREEN)).toBe(true);
    expect(subscriptionRowSelected(other)).toBe(false);
    expect(subscriptionRowSelected(LOGIN_SCREEN)).toBe(false);
    expect(subscriptionRowSelected(pickerInTranscript)).toBe(false);
  });

  test("once the login pane reads logged in, every waiting pane on the account is nudged and its gate closed", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    await reconciler.loginStart(gate.id, "ag-a");
    screens.set("w1:p1", LOGGED_IN_SCREEN);
    await reconciler.sweep();
    expect(prompts.map((p) => p.pane).sort()).toEqual(["w1:p1", "w1:p2"]);
    expect(prompts.every((p) => p.text === LOGIN_NUDGE)).toBe(true);
    expect(open()).toHaveLength(0);
  });

  test("a pane fixed by hand counts as the account logging in: the others are nudged, it is not", async () => {
    await stuck();
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    expect(prompts).toEqual([{ pane: "w1:p1", text: LOGIN_NUDGE }]);
    expect(open()).toHaveLength(0);
  });

  test("I've logged in nudges every waiting pane on that account only", async () => {
    screens.set("w1:p3", LOGIN_SCREEN);
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "logged-in" }, "human");
    await reconciler.loggedIn(gate.id, "ag-a");
    expect(prompts.map((p) => p.pane).sort()).toEqual(["w1:p1", "w1:p2"]);
    expect(open().map((g) => g.meta?.["agentId"])).toEqual(["ag-c"]);
  });

  test("a nudge that does not deliver keeps its gate open and is retried next sweep", async () => {
    await stuck();
    failNudge.add("w1:p1");
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    expect(open().map((g) => g.meta?.["agentId"])).toEqual(["ag-a"]);
    failNudge.clear();
    await reconciler.sweep();
    expect(prompts.map((p) => p.pane)).toEqual(["w1:p1", "w1:p1"]);
    expect(open()).toHaveLength(0);
  });

  test("I've logged in racing a sweep that sees the login clear nudges each pane once", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "logged-in" }, "human");
    screens.set("w1:p1", LOGGED_IN_SCREEN);
    await Promise.all([reconciler.loggedIn(gate.id, "ag-a"), reconciler.sweep()]);
    expect(prompts.map((p) => p.pane).sort()).toEqual(["w1:p1", "w1:p2"]);
  });

  test("a clear while a sweep is reading screens opens no login gate for that agent", async () => {
    await reconciler.sweep();
    peekHook = async (pane) => {
      if (pane === "w1:p2") reconciler.clear("ag-b");
    };
    await reconciler.sweep();
    expect(open().map((g) => g.meta?.["agentId"])).toEqual(["ag-a"]);
  });

  test("a pane whose login expires again right after a recovery is nudged again", async () => {
    await stuck();
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    expect(prompts.map((p) => p.pane)).toEqual(["w1:p1"]);
    screens.set("w1:p2", LOGIN_SCREEN);
    await reconciler.sweep();
    await reconciler.sweep();
    expect(open().map((g) => g.meta?.["agentId"]).sort()).toEqual(["ag-a", "ag-b"]);
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    expect(prompts.map((p) => p.pane)).toEqual(["w1:p1", "w1:p1"]);
    expect(open()).toHaveLength(0);
  });

  test("clearing the pane a confirmed login still owes a nudge stops it being prompted", async () => {
    await stuck();
    failNudge.add("w1:p1");
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    reconciler.clear("ag-a");
    failNudge.clear();
    prompts = [];
    await reconciler.sweep();
    expect(prompts).toEqual([]);
  });

  test("an agent cleared while a sweep reads screens is not nudged when that sweep resumes its account", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    await reconciler.loginStart(gate.id, "ag-a");
    screens.set("w1:p2", CLEAR_SCREEN);
    peekHook = async (pane) => {
      if (pane === "w1:p2") reconciler.clear("ag-a");
    };
    await reconciler.sweep();
    expect(prompts).toEqual([]);
  });

  test("an agent cleared while its nudge is failing is not kept owed for the next sweep", async () => {
    await stuck();
    const gate = gateOf("ag-a");
    store.answer(gate.id, { action: "log-in" }, "human");
    await reconciler.loginStart(gate.id, "ag-a");
    failNudge.add("w1:p1");
    promptHook = (pane) => {
      if (pane === "w1:p1") reconciler.clear("ag-a");
    };
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    failNudge.clear();
    promptHook = null;
    prompts = [];
    await reconciler.sweep();
    expect(prompts).toEqual([]);
  });

  test("a dismissed gate stays away until the pane clears and expires again", async () => {
    await stuck();
    const gate = gateOf("ag-b");
    store.answer(gate.id, { action: "dismiss" }, "human");
    store.closeAnswered(gate.id, "abandoned");
    reconciler.loginDismissed("ag-b");
    const ofB = () => open().filter((g) => g.meta?.["agentId"] === "ag-b");
    await reconciler.sweep();
    await reconciler.sweep();
    expect(ofB()).toHaveLength(0);
    agents = agents.filter((a) => a.id !== "ag-a");
    screens.set("w1:p2", CLEAR_SCREEN);
    await reconciler.sweep();
    screens.set("w1:p2", LOGIN_SCREEN);
    await reconciler.sweep();
    await reconciler.sweep();
    expect(ofB()).toHaveLength(1);
  });
});
