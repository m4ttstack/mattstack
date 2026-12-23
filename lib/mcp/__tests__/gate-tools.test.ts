import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GateQuestion, GateRow } from "../../../packages/rt-client/src/commands.ts";
import { fitOpen } from "../../gates/ctx.ts";
import { openStateDb as openBoardDb } from "../../../apps/board/src/state/db.ts";
import { freezeOwner, gateOwner, recordOutcome } from "../../../apps/board/src/owner-consult.ts";
import { executeRespondPost, type MrCompositeDeps, type RunSnapshot } from "../mr-composite-tools.ts";
import { scenario } from "../../daemon/__tests__/consult-scenario.ts";
import type { DecisionRow, PlanRow } from "../../gates/record.ts";
import { buildReviewSource } from "../../gates/review-source.ts";
import { answerGate, askGate, gateToolDefs, openRun, postHerdLine, type GateToolDeps } from "../gate-tools.ts";
import { checkReadRootPath } from "../temp-root-guard.ts";

const DB = "/runs/r/1/state.db";
const ENV = { RT_RUNS_ROOT: "/runs", CLAUDE_CODE_SESSION_ID: "sess-1", HERDR_PANE_ID: "pane-1" } as NodeJS.ProcessEnv;
const HERDR = { ...ENV, HERDR_ENV: "1" } as NodeJS.ProcessEnv;

type Field = { key: string; value: string; at: number };
type AskData = { id: string; presentation: "form" | "wait" | "kit"; boardOnly: boolean; subject: string; supersededId: string | null; [k: string]: unknown };

interface FakeOpts {
  spawnedBy?: string | null;
  fields?: Field[];
  decisions?: DecisionRow[];
  askData?: Partial<AskData>;
  answerRes?: { ok: boolean; data?: unknown; error?: string; [k: string]: unknown };
  waitRes?: { ok: boolean; data?: unknown; error?: string };
  failWrite?: (line: string) => string | undefined;
  kitOn?: boolean;
  manifest?: string[];
  stages?: string[];
  currentStage?: string;
  pipeline?: string | null;
  gateMode?: { mode?: unknown; shadow?: unknown } | (() => never);
  head?: string | null;
  herdLine?: string | null;
}

function fake(o: FakeOpts = {}) {
  const log: string[] = [];
  const asks: Record<string, unknown>[] = [];
  const answers: Record<string, unknown>[] = [];
  const waits: Record<string, unknown>[] = [];
  const heads: string[] = [];
  const lines: { room: string | undefined; body: string }[] = [];
  const deps: GateToolDeps = {
    ask: (async (p: Record<string, unknown>) => {
      log.push("ask");
      asks.push(p);
      return { ok: true, data: { id: "g1", presentation: "form", boardOnly: false, subject: "mr:x", supersededId: null, ...o.askData } };
    }) as unknown as GateToolDeps["ask"],
    answer: (async (p: Record<string, unknown>) => {
      log.push("answer");
      answers.push(p);
      return o.answerRes ?? { ok: true, data: { row: row() } };
    }) as unknown as GateToolDeps["answer"],
    wait: (async (p: Record<string, unknown>) => {
      log.push("wait");
      waits.push(p);
      return o.waitRes ?? { ok: true, data: { status: "answered", row: row() } };
    }) as unknown as GateToolDeps["wait"],
    runDeps: {
      env: {},
      write: async (verb, args) => {
        const line = [verb, ...args].join(" ");
        log.push(line);
        const failed = o.failWrite?.(line);
        if (failed) return { out: JSON.stringify({ ok: false, error: failed }), code: 1 };
        if (verb === "snapshot") {
          return {
            out: JSON.stringify({
              ok: true,
              run: { id: "1", spawned_by: o.spawnedBy ?? null, pipeline: o.pipeline === undefined ? "feature" : o.pipeline, current_stage: o.currentStage ?? null },
              stages: (o.stages ?? []).map((name, i) => ({ run_id: "1", name, attempt: 1, status: "done", started_at: i })),
              manifest: (o.manifest ?? []).map((stage, ordinal) => ({ ordinal, stage })),
              fields: (o.fields ?? []).map((f) => ({ run_id: "1", produced_by: "s", ...f })),
              decisions: (o.decisions ?? []).map((d) => ({ run_id: "1", ...d })),
            }),
            code: 0,
          };
        }
        return { out: '{"ok":true}', code: 0 };
      },
      list: (async () => ({ ok: true, data: { runs: [] } })) as unknown as GateToolDeps["runDeps"]["list"],
      realpath: (p) => p,
      isPackRoot: () => true,
      engine: async () => { throw new Error("unexpected engine call"); },
    },
    readRoots: () => ({ roots: [] }),
    tempRoots: () => [],
    readFile: () => { throw new Error("unexpected read"); },
    writeFile: () => { throw new Error("unexpected write"); },
    kitFormOn: () => o.kitOn === true,
    gateMode: () => {
      const g = o.gateMode;
      if (typeof g === "function") return g();
      return { mode: g?.mode, shadow: g?.shadow };
    },
    headCommit: async (worktree) => {
      heads.push(worktree);
      return o.head === undefined ? "abc123" : o.head;
    },
    herdLine: async (env, text) => {
      if (!env.HERD_ROOM) return null;
      log.push("herd line");
      lines.push({ room: env.HERD_ROOM, body: text });
      return o.herdLine ?? null;
    },
  };
  return { deps, log, asks, answers, waits, heads, lines };
}

function row(over: Partial<GateRow> = {}): GateRow {
  return {
    id: "g1", subject: "mr:x", kind: "question", questions: [], meta: null, status: "answered",
    answer: { answers: { q1: { value: "yes", note: "" } }, by: "pane", answeredAt: 2000 },
    openedAt: 1000, parkedAt: null, closedAt: null, closedReason: null, supersededBy: null,
    agent: null, pane: null, nudge: null, delivery: null, released: false, consumedAt: null, owner: null, escalatedAt: null,
    ...over,
  };
}

const q = (id: string, options: unknown[] = [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }]) => ({ id, label: `Q ${id}`, multi: false, options });
const ASK = { questions: [q("q1")], context: "ctx", kind: "respond-plan" };
const NEXT_Q = q("next", [{ value: "proceed", label: "Proceed" }, { value: "hold", label: "Hold" }]) as GateRow["questions"][number];
const RUN = { runDb: DB, stage: "s" };
const body = (r: { body: unknown }) => r.body as Record<string, unknown>;

describe("askGate without a run", () => {
  test("sends gate:ask today's payload and makes no run call", async () => {
    const f = fake();
    const input = { questions: [q("q1")], context: "ctx", kind: "k", subject: "mr:s" };
    const res = await askGate(input, ENV, f.deps);
    expect(res.ok).toBe(true);
    expect(f.log).toEqual(["ask"]);
    expect(f.asks[0]).toEqual({ questions: [q("q1")], context: "ctx", kind: "k", subject: "mr:s", sessionId: "sess-1", paneId: "pane-1" });
    expect(body(res)).toMatchObject({ id: "g1", presentation: "form", paneAction: "form", formContext: "ctx" });
    expect(body(res).labelsTruncated).toBeUndefined();
    expect(body(res).runErrors).toBeUndefined();
  });

  test("never reads RT_GATE_SUBJECT and omits absent fields", async () => {
    const f = fake();
    await askGate({ questions: [q("q1")] }, { RT_GATE_SUBJECT: "agent:x" } as NodeJS.ProcessEnv, f.deps);
    expect(f.asks[0]).toEqual({ questions: [q("q1")] });
  });

  test("paneAction is wait on a wait gate in herdr, form outside it", async () => {
    const inHerdr = await askGate(ASK, HERDR, fake({ askData: { presentation: "wait" } }).deps);
    expect(body(inHerdr).paneAction).toBe("wait");
    const attended = await askGate(ASK, ENV, fake({ askData: { presentation: "wait" } }).deps);
    expect(body(attended).paneAction).toBe("form");
  });

  test("a 260-byte label is truncated before ask sees it and labelsTruncated names it", async () => {
    const f = fake();
    const long = "x".repeat(260);
    const res = await askGate({ questions: [q("q1", [{ value: "v", label: long }, "no"])] }, ENV, f.deps);
    const sent = (f.asks[0]!.questions as { options: unknown[] }[])[0]!.options;
    const label = (sent[0] as { label: string }).label;
    expect(Buffer.byteLength(label, "utf8")).toBeLessThanOrEqual(200);
    expect(label).not.toBe(long);
    expect(sent[1]).toBe("no");
    expect(body(res).labelsTruncated).toEqual([{ question: "q1", value: "v", field: "label" }]);
  });

  test("formChunks holds 5 questions in 2 chunks", async () => {
    const res = await askGate({ questions: ["a", "b", "c", "d", "e"].map((id) => q(id)) }, ENV, fake().deps);
    const chunks = body(res).formChunks as { id: string; text: string; options: unknown[] }[][];
    expect(chunks.map((c) => c.map((x) => x.id))).toEqual([["a", "b", "c", "d"], ["e"]]);
    expect(chunks[0]![0]).toMatchObject({ text: "Q a", options: [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }] });
  });

  test("a daemon refusal comes back as the error, with no result fields", async () => {
    const f = fake();
    f.deps.ask = (async () => ({ ok: false, error: "questions: bad" })) as unknown as GateToolDeps["ask"];
    const res = await askGate(ASK, ENV, f.deps);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("questions: bad");
  });
});

describe("askGate with a run", () => {
  test("reads the run, writes gate = scope, then asks", async () => {
    const f = fake();
    const res = await askGate({ ...ASK, ...RUN }, ENV, f.deps);
    expect(res.ok).toBe(true);
    expect(f.log).toEqual(["snapshot", "field set gate respond-plan --stage s", "ask"]);
    expect(f.asks[0]).toEqual({
      questions: [q("q1")], context: "ctx", kind: "respond-plan", sessionId: "sess-1", paneId: "pane-1",
      meta: { reach: null, headCommit: null },
    });
  });

  test("scope wins over kind, and kind defaults to question", async () => {
    const scoped = fake();
    await askGate({ ...ASK, kind: "review-post", scope: "post", ...RUN }, ENV, scoped.deps);
    expect(scoped.log[1]).toBe("field set gate post --stage s");
    const bare = fake();
    await askGate({ questions: [q("q1")], ...RUN }, ENV, bare.deps);
    expect(bare.log[1]).toBe("field set gate question --stage s");
  });

  test("a wait in herdr arms waiting-gate after the ask", async () => {
    const f = fake({ askData: { presentation: "wait" } });
    const res = await askGate({ ...ASK, ...RUN }, HERDR, f.deps);
    expect(f.log).toEqual(["snapshot", "field set gate respond-plan --stage s", "ask", "field set waiting-gate g1 --stage s"]);
    expect(body(res).paneAction).toBe("wait");
  });

  test("a caller-reported contextDropped saves the fact on a form gate", async () => {
    const f = fake();
    await askGate({ ...ASK, ...RUN }, ENV, f.deps, { contextDropped: true });
    expect(f.log.slice(3)).toEqual(["field set extra.context-dropped.respond-plan g1 --stage s"]);
  });

  test("a form gate arms nothing", async () => {
    const f = fake();
    await askGate({ ...ASK, ...RUN }, HERDR, f.deps);
    expect(f.log).toEqual(["snapshot", "field set gate respond-plan --stage s", "ask"]);
  });

  test("a spawned run outside herdr waits", async () => {
    const f = fake({ spawnedBy: "herd:x", askData: { presentation: "wait" } });
    const res = await askGate({ ...ASK, ...RUN }, ENV, f.deps);
    expect(body(res).paneAction).toBe("wait");
    expect(f.log.at(-1)).toBe("field set waiting-gate g1 --stage s");
  });

  test("runDb without stage is refused before any call", async () => {
    const f = fake();
    const res = await askGate({ ...ASK, runDb: DB }, ENV, f.deps);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('"stage"');
    expect(f.log).toEqual([]);
  });

  test("a runDb outside the runs root is refused and nothing opens", async () => {
    const f = fake();
    const res = await askGate({ ...ASK, runDb: "/elsewhere/state.db", stage: "s" }, ENV, f.deps);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("runs root");
    expect(f.log).toEqual([]);
  });

  test("a failed gate write refuses before anything opens", async () => {
    const f = fake({ failWrite: (l) => (l.startsWith("field set gate ") ? "disk full" : undefined) });
    const res = await askGate({ ...ASK, ...RUN }, ENV, f.deps);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("disk full");
    expect(f.log).not.toContain("ask");
  });

  test("a run write that fails after the open returns the gate with runErrors", async () => {
    const f = fake({ askData: { presentation: "wait" }, failWrite: (l) => (l.startsWith("field set waiting-gate") ? "disk full" : undefined) });
    const res = await askGate({ ...ASK, ...RUN }, HERDR, f.deps);
    expect(res.ok).toBe(true);
    expect(body(res)).toMatchObject({ id: "g1", paneAction: "wait", runErrors: ["disk full"] });
  });

  test("a handed run handle is used as is, with no second snapshot read", async () => {
    const f = fake();
    const opened = await openRun(RUN, ENV, f.deps);
    if (!opened || "error" in opened) throw new Error("openRun failed");
    await askGate({ ...ASK, ...RUN }, ENV, f.deps, { run: opened.run });
    expect(f.log).toEqual(["snapshot", "field set gate respond-plan --stage s", "ask"]);
  });

  test("a handed null run makes no run call even with runDb", async () => {
    const f = fake();
    await askGate({ ...ASK, ...RUN }, ENV, f.deps, { run: null });
    expect(f.log).toEqual(["ask"]);
  });
});

describe("openRun", () => {
  test("is null without runDb", async () => {
    expect(await openRun({}, ENV, fake().deps)).toBeNull();
  });

  test("carries the snapshot's spawned_by, fields and decisions", async () => {
    const decisions: DecisionRow[] = [{ contract: "gate@1", scope: "question", selection: "{}", decided_by: "pane", decided_at: 5 }];
    const opened = await openRun(RUN, ENV, fake({ spawnedBy: "herd:x", fields: [{ key: "waiting-gate", value: "g1", at: 3 }], decisions }).deps);
    if (!opened || "error" in opened) throw new Error("openRun failed");
    expect(opened.run.snapshot.run.spawned_by).toBe("herd:x");
    expect(opened.run.snapshot.fields).toEqual([{ key: "waiting-gate", value: "g1", at: 3 }]);
    expect(opened.run.snapshot.decisions).toEqual(decisions);
  });
});

describe("answerGate", () => {
  const ANSWER = { id: "g1", answers: { q1: "yes" } };
  const decisionLine = (scope: string, selection: unknown, by: string) =>
    `decision record --contract gate@1 --scope ${scope} --selection ${JSON.stringify(selection)} --decided-by ${by}`;

  test("without a run sends today's payload and adds the answer fields", async () => {
    const f = fake();
    const res = await answerGate({ ...ANSWER, override: true }, ENV, f.deps);
    expect(f.log).toEqual(["answer"]);
    expect(f.answers[0]).toEqual({ id: "g1", answers: { q1: "yes" }, by: "pane", session: "sess-1", override: true });
    expect(body(res)).toMatchObject({ row: row(), recorded: false, decidedBy: "pane", answers: { q1: "yes" }, writeIn: [], next: null, actOnWriteIn: false });
  });

  test("with a run records the normalized answers as the row's decider", async () => {
    const f = fake();
    const res = await answerGate({ ...ANSWER, ...RUN }, ENV, f.deps);
    expect(f.log).toEqual(["snapshot", "answer", decisionLine("question", { q1: "yes" }, "pane")]);
    expect(body(res)).toMatchObject({ recorded: true, decidedBy: "pane", answers: { q1: "yes" } });
  });

  test("clears waiting-gate only when it names this gate", async () => {
    const armed = fake({ fields: [{ key: "waiting-gate", value: "g1", at: 1 }] });
    await answerGate({ ...ANSWER, ...RUN }, ENV, armed.deps);
    expect(armed.log.at(-1)).toBe("field set waiting-gate - --stage s");
    const other = fake({ fields: [{ key: "waiting-gate", value: "g0", at: 1 }] });
    await answerGate({ ...ANSWER, ...RUN }, ENV, other.deps);
    expect(other.log.at(-1)).toStartWith("decision record");
  });

  test("an explicit scope records under it", async () => {
    const f = fake();
    await answerGate({ ...ANSWER, ...RUN, scope: "custom" }, ENV, f.deps);
    expect(f.log.at(-1)).toBe(decisionLine("custom", { q1: "yes" }, "pane"));
  });

  test("a lost CAS records the winner's answers and by", async () => {
    const winner = row({ answer: { answers: { q1: "no" }, by: "console", answeredAt: 2000 } });
    const f = fake({ answerRes: { ok: true, data: { row: winner, conflict: true } } });
    const res = await answerGate({ ...ANSWER, ...RUN }, ENV, f.deps);
    expect(f.log.at(-1)).toBe(decisionLine("question", { q1: "no" }, "console"));
    expect(body(res)).toMatchObject({ conflict: true, recorded: true, decidedBy: "console", answers: { q1: "no" } });
  });

  test("a decision since the gate opened means already reconciled, with no write", async () => {
    const decided: DecisionRow = { contract: "gate@1", scope: "question", selection: "{}", decided_by: "board", decided_at: 1000 };
    const f = fake({ decisions: [decided], fields: [{ key: "waiting-gate", value: "g1", at: 1 }] });
    const res = await answerGate({ ...ANSWER, ...RUN }, ENV, f.deps);
    expect(body(res)).toMatchObject({ recorded: false, alreadyReconciled: true });
    expect(f.log.some((l) => l.startsWith("decision"))).toBe(false);
    expect(f.log.at(-1)).toBe("field set waiting-gate - --stage s");
  });

  test("a decision from before the gate opened does not count", async () => {
    const old: DecisionRow = { contract: "gate@1", scope: "question", selection: "{}", decided_by: "board", decided_at: 999 };
    const f = fake({ decisions: [old] });
    const res = await answerGate({ ...ANSWER, ...RUN }, ENV, f.deps);
    expect(body(res).recorded).toBe(true);
    expect(body(res).alreadyReconciled).toBeUndefined();
  });

  test("record: false writes no decision but still clears waiting-gate", async () => {
    const f = fake({ fields: [{ key: "waiting-gate", value: "g1", at: 1 }] });
    const res = await answerGate({ ...ANSWER, ...RUN, record: false }, ENV, f.deps);
    expect(f.log).toEqual(["snapshot", "answer", "field set waiting-gate - --stage s"]);
    expect(body(res).recorded).toBe(false);
  });

  test("a run write that fails after the daemon answered still returns the answer", async () => {
    const f = fake({ failWrite: (l) => (l.startsWith("decision") ? "run DB not found: /runs/r/1/state.db" : undefined) });
    const res = await answerGate({ ...ANSWER, ...RUN }, ENV, f.deps);
    expect(res.ok).toBe(true);
    expect(body(res)).toMatchObject({ row: row(), recorded: false, runErrors: ["run DB not found: /runs/r/1/state.db"] });
  });

  test("a write-in reports itself and actOnWriteIn", async () => {
    const f = fake({ answerRes: { ok: true, data: { row: row({ answer: { answers: { q1: { writeIn: "do X" } }, by: "pane", answeredAt: 2000 } }) } } });
    const res = await answerGate(ANSWER, ENV, f.deps);
    expect(body(res)).toMatchObject({ writeIn: [{ question: "q1", text: "do X" }], next: null, actOnWriteIn: true });
  });

  test("runDb without stage is refused before the answer", async () => {
    const f = fake();
    const res = await answerGate({ ...ANSWER, runDb: DB }, ENV, f.deps);
    expect(res.ok).toBe(false);
    expect(f.log).toEqual([]);
  });

  test("the owned-by, gate-closed and not-found refusals keep today's text", async () => {
    const refuse = async (answerRes: FakeOpts["answerRes"]) => (await answerGate(ANSWER, ENV, fake({ answerRes }).deps)).error;
    expect(await refuse({ ok: false, error: "owned-by", owner: "alice" })).toBe("gate g1 is owned by alice; pass override: true to answer anyway");
    expect(await refuse({ ok: false, error: "owned-by" })).toBe("gate g1 is owned by unknown; pass override: true to answer anyway");
    expect(await refuse({ ok: false, error: "gate-closed", reason: "expired", supersededBy: "g2" })).toBe("gate g1 is closed (expired); superseded by g2");
    expect(await refuse({ ok: false, error: "gate-closed" })).toBe("gate g1 is closed (closed)");
    expect(await refuse({ ok: false, error: "not-found" })).toBe("no gate g1");
  });

  test("an empty or whitespace scope is refused before any call", async () => {
    for (const scope of ["", "  "]) {
      const f = fake();
      const res = await answerGate({ ...ANSWER, ...RUN, scope }, ENV, f.deps);
      expect(res.error).toBe('"scope" must be a non-empty string');
      expect(f.log).toEqual([]);
    }
  });

  test("a missing id is refused naming it", async () => {
    const res = await answerGate({ answers: {} }, ENV, fake().deps);
    expect(res.error).toContain("id");
  });
});

const REPO = join(import.meta.dir, "../../..");
const FIXTURE = {
  plan: join(REPO, "plugins/mattstack/attachments/review/receive-review/tests/fixtures/plan-source.json"),
  post: join(REPO, "plugins/mattstack/attachments/review/receive-review/tests/fixtures/post-source.json"),
  findingsV2: join(REPO, "plugins/mattstack/attachments/review/review/tests/fixtures/findings-v2.json"),
  drafts: join(REPO, "plugins/mattstack/attachments/review/review/tests/fixtures/findings-v3-drafts.json"),
  extras: join(REPO, "plugins/mattstack/attachments/review/review/tests/fixtures/extras.json"),
};
type Src = { context?: Record<string, any>; questions: Record<string, any>[] };
const loadJson = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const plan = (): Src => loadJson(FIXTURE.plan);
const PLAN_GATE_LINE = "Responding to renee's review · round 1 · 2 threads, 1 blocking · 1 valid, 1 pushback; fresh-context adjudicated";
const bigAdjudication = (): Src => {
  const s = plan();
  s.context!.adjudication = "x".repeat(9 * 1024);
  return s;
};

describe("gate_open", () => {
  let tmp = "";
  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), "gate-open-")));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  function rooted(o: FakeOpts = {}) {
    const f = fake(o);
    f.deps.readRoots = () => ({ roots: [tmp] });
    f.deps.tempRoots = () => [tmp];
    f.deps.readFile = (p) => readFileSync(p, "utf8");
    f.deps.writeFile = (p, s) => writeFileSync(p, s);
    return f;
  }
  const copy = (src: string, name: string) => {
    const p = join(tmp, name);
    copyFileSync(src, p);
    return p;
  };
  const write = (name: string, text: string) => {
    const p = join(tmp, name);
    writeFileSync(p, text);
    return p;
  };
  const gateOpen = (deps: GateToolDeps) => gateToolDefs(deps).find((d) => d.name === "gate_open")!;
  const open = (input: Record<string, unknown>, f = rooted(), env = ENV) => gateOpen(f.deps).handler(input, env);
  const sourceLine = (scope: string, gate: string | null, src: unknown) =>
    `field set extra.gate-source.${scope} ${JSON.stringify({ gate, source: src })} --stage s`;
  const reviewInput = () => ({ findingsPath: copy(FIXTURE.findingsV2, "findings-v2.json"), extras: loadJson(FIXTURE.extras) });

  test("gateToolDefs holds gate_open with a none shell form", () => {
    const def = gateOpen(rooted().deps);
    expect(def.shellForms).toEqual({ none: "replaces sh gate-ctx.sh / review-source.sh once wave 3 rewrites the skills" });
  });

  test("a plan source opens its fit verbatim with the prose form view", async () => {
    const f = rooted();
    const fit = fitOpen(plan());
    const res = await open({ kind: "respond-plan", source: plan() }, f);
    expect(res.ok).toBe(true);
    expect(f.log).toEqual(["ask"]);
    expect(f.asks[0]).toEqual({ questions: fit.questions, context: fit.context, kind: "respond-plan", sessionId: "sess-1", paneId: "pane-1" });
    expect(body(res)).toMatchObject({ id: "g1", mode: "structured", fits: true, trimmed: [], contextDropped: false, formContext: PLAN_GATE_LINE });
    const chunks = body(res).formChunks as { text: string }[][];
    expect(chunks[0]![0]!.text).toStartWith("queue/enqueue.ts:88\n[BLOCKING] renee:");
  });

  test("a sourcePath reads the same source", async () => {
    const f = rooted();
    await open({ kind: "respond-plan", sourcePath: copy(FIXTURE.plan, "plan-source.json") }, f);
    expect(f.asks[0]!.context).toBe(fitOpen(plan()).context!);
  });

  test("a review findingsPath builds the source with the review-source port first", async () => {
    const f = rooted();
    const review = reviewInput();
    const expected = fitOpen(buildReviewSource(loadJson(review.findingsPath), review.extras));
    const res = await open({ kind: "review-post", review }, f);
    expect(res.ok).toBe(true);
    expect(f.asks[0]).toMatchObject({ questions: expected.questions, context: expected.context, kind: "review-post" });
  });

  test("drafted comments are stored whole and never reach formContext or formChunks", async () => {
    const f = rooted();
    const drafts = loadJson(FIXTURE.drafts);
    const review = { findingsPath: copy(FIXTURE.drafts, "findings-v3-drafts.json"), extras: { ...loadJson(FIXTURE.extras), editable: true } };
    const res = await open({ kind: "review-post", review }, f);
    expect(res.ok).toBe(true);
    expect(JSON.parse(f.asks[0]!.context as string)).toMatchObject({ editable: true, summaryComments: drafts.summary.comments });
    const form = JSON.stringify({ formContext: body(res).formContext, formChunks: body(res).formChunks });
    expect(body(res).formContext).toBeDefined();
    for (const c of [...(Object.values(drafts.summary.comments) as string[]), ...drafts.findings.map((d: { comment: string }) => d.comment)]) {
      expect(JSON.stringify(f.asks[0])).toContain(JSON.stringify(c).slice(1, -1));
      expect(form).not.toContain(c.slice(0, 40));
    }
  });

  test("a findingsPath outside the read roots is refused with the guard's message and nothing opens", async () => {
    const f = rooted({});
    const outside = FIXTURE.findingsV2;
    const guard = checkReadRootPath(outside, [tmp]);
    if (guard.ok) throw new Error("fixture dir is inside the temp root");
    const res = await open({ kind: "review-post", review: { findingsPath: outside, extras: {} }, ...RUN }, f);
    expect(res.ok).toBe(false);
    expect(res.error).toContain(guard.error);
    expect(f.log).toEqual([]);
  });

  test("review input without extras is refused before anything opens", async () => {
    const f = rooted();
    const res = await open({ kind: "review-post", review: { findingsPath: reviewInput().findingsPath }, ...RUN }, f);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("extras");
    expect(f.log).toEqual([]);
  });

  test("a mode-000 findingsPath is refused before anything opens", async () => {
    const f = rooted();
    const p = copy(FIXTURE.findingsV2, "unreadable.json");
    chmodSync(p, 0o000);
    const res = await open({ kind: "review-post", review: { findingsPath: p, extras: loadJson(FIXTURE.extras) }, ...RUN }, f);
    // macOS's realpath opens the file, so the guard refuses it as missing.
    // Linux's only walks the path, so the guard passes and the read refuses it.
    expect(res.error).toBe(
      process.platform === "darwin"
        ? `review.findingsPath: file does not exist: ${p}`
        : `review.findingsPath: cannot read ${p}: EACCES: permission denied, open '${p}'`,
    );
    expect(f.log).toEqual([]);
  });

  test("a .json symlink to a .txt file is refused", async () => {
    const f = rooted();
    const link = join(tmp, "linked.json");
    symlinkSync(write("notes.txt", JSON.stringify(plan())), link);
    const res = await open({ kind: "respond-plan", sourcePath: link }, f);
    expect(res.error).toContain("must name a .json file");
    expect(f.log).toEqual([]);
  });

  test("a .md sourcePath is refused", async () => {
    const res = await open({ kind: "respond-plan", sourcePath: write("plan.md", JSON.stringify(plan())) });
    expect(res.error).toContain("must name a .json file");
  });

  test("a findingsPath whose read fails is refused before anything opens", async () => {
    const f = rooted();
    f.deps.readFile = () => { throw new Error("EIO"); };
    const res = await open({ kind: "review-post", review: reviewInput(), ...RUN }, f);
    expect(res.error).toContain("review.findingsPath: cannot read");
    expect(res.error).toContain("EIO");
    expect(f.log).toEqual([]);
  });

  test("non-object review inputs refuse with the port's not-a-JSON-object line", async () => {
    const extras = loadJson(FIXTURE.extras);
    const nullFile = await open({ kind: "review-post", review: { findingsPath: write("null.json", "null"), extras } });
    expect(nullFile.error).toContain("findings file: not a JSON object");
    const badExtras = await open({ kind: "review-post", review: { findings: loadJson(FIXTURE.findingsV2), extras: "x" } });
    expect(badExtras.error).toContain("extras: not a JSON object");
  });

  test("a refused source lists every problem line and never asks", async () => {
    const f = rooted();
    const s = plan();
    s.questions[1]!.context.verdict.call = "maybe";
    s.questions[0]!.context.severity = "loud";
    const res = await open({ kind: "respond-plan", source: s, ...RUN }, f);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("thread-1: severity: blocking|non-blocking|question|none");
    expect(res.error).toContain("thread-2: verdict.call: valid|valid-low-value|pushback|needs-clarification|no-ask");
    expect(f.log).toEqual([]);
  });

  test("zero or two of source, sourcePath and review are refused", async () => {
    const f = rooted();
    const none = await open({ kind: "respond-plan" }, f);
    const two = await open({ kind: "respond-plan", source: plan(), sourcePath: join(tmp, "plan-source.json") }, f);
    for (const res of [none, two]) expect(res.error).toBe('pass exactly one of "source", "sourcePath" or "review"');
    expect(f.log).toEqual([]);
  });

  test("runDb without stage is refused and nothing opens", async () => {
    const f = rooted();
    const res = await open({ kind: "respond-plan", source: plan(), runDb: DB }, f);
    expect(res.error).toContain('"stage"');
    expect(f.log).toEqual([]);
  });

  test("with a run, the untrimmed source is stored under the scope after the open", async () => {
    const f = rooted();
    const res = await open({ kind: "respond-plan", source: plan(), ...RUN }, f);
    expect(res.ok).toBe(true);
    expect(f.log).toEqual(["snapshot", "field set gate respond-plan --stage s", "ask", sourceLine("respond-plan", "g1", plan())]);
    expect(body(res).runErrors).toBeUndefined();
  });

  test("review-post under scope post writes gate = post and stores the built source", async () => {
    const f = rooted();
    const review = reviewInput();
    const built = buildReviewSource(loadJson(review.findingsPath), review.extras);
    await open({ kind: "review-post", scope: "post", review, ...RUN }, f);
    expect(f.log[1]).toBe("field set gate post --stage s");
    expect(f.log.at(-1)).toBe(sourceLine("post", "g1", built));
  });

  test("a boards@1 source past the board cap is refused and nothing opens", async () => {
    const f = rooted();
    const boards = Array.from({ length: 13 }, (_, i) => ({ case: `c${i}`, slot: "after", path: `/tmp/e/b${i}.png`, caption: "A claim" }));
    const res = await open({ kind: "evidence-boards:ship:1", source: { context: { "gate-ctx": "boards@1", boards }, questions: [{ id: "boards", multi: false, options: ["clear", "hide"] }] } }, f);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("boards@1: 13 boards; open at most 12 per gate");
    expect(f.log).toEqual([]);
  });

  test("an open whose pane prose does not fit also saves the dropped fact", async () => {
    const f = rooted();
    const res = await open({ kind: "respond-plan", source: bigAdjudication(), ...RUN }, f);
    expect(body(res)).toMatchObject({ mode: "structured", fits: true, contextDropped: true });
    expect(f.log.slice(3)).toEqual(["field set extra.context-dropped.respond-plan g1 --stage s", sourceLine("respond-plan", "g1", bigAdjudication())]);
  });

  describe("the pane budget", () => {
    const bigPoints = (): Src => {
      const s = plan();
      s.questions[0]!.context.claim.points = Array.from({ length: 40 }, (_, i) => `point ${i}: ${"p".repeat(1000)}`);
      return s;
    };

    test("an over-budget source is stored untrimmed and the form view is the fitted pane prose", async () => {
      const f = rooted();
      const fit = fitOpen(bigPoints());
      const res = await open({ kind: "respond-plan", source: bigPoints() }, f);
      expect(res.ok).toBe(true);
      expect(JSON.parse((f.asks[0]!.questions as { context: string }[])[0]!.context)).toEqual(bigPoints().questions[0]!.context);
      expect(f.asks[0]).toMatchObject({ questions: fit.questions, context: fit.context });
      expect(body(res)).toMatchObject({ mode: "structured", fits: true, trimmed: ["thread-1:points"], contextDropped: false, formContext: fit.pane.context });
      const chunks = body(res).formChunks as { text: string }[][];
      expect(chunks[0]![0]!.text).toBe(`queue/enqueue.ts:88\n${fit.pane.questions[0]!.context as string}`);
    });

    test("a pane prose over budget even trimmed still opens the stored gate whole, its form view dropped", async () => {
      const f = rooted();
      const res = await open({ kind: "respond-plan", source: bigAdjudication() }, f);
      expect(res.ok).toBe(true);
      expect(JSON.parse(f.asks[0]!.context as string)).toEqual(bigAdjudication().context);
      expect(body(res).formContext).toBeUndefined();
      const texts = (body(res).formChunks as { text: string }[][]).flat().map((c) => c.text);
      expect(texts.some((t) => t.includes("x".repeat(100)))).toBe(false);
    });
  });

  test("a failed gate-source write returns the open gate with runErrors", async () => {
    const f = rooted({ failWrite: (l) => (l.includes("extra.gate-source") ? "disk full" : undefined) });
    const res = await open({ kind: "respond-plan", source: plan(), ...RUN }, f);
    expect(res.ok).toBe(true);
    expect(body(res)).toMatchObject({ id: "g1", runErrors: ["disk full"] });
  });

  describe("handBack", () => {
    test("builds and fits only: no ask, the fit as the open", async () => {
      const f = rooted();
      const fit = fitOpen(plan());
      const res = await open({ kind: "respond-plan", source: plan(), handBack: true }, f);
      expect(res.ok).toBe(true);
      expect(f.log).toEqual([]);
      expect(body(res)).toMatchObject({
        open: { context: fit.context, questions: fit.questions },
        mode: "structured", fits: true, trimmed: [], contextDropped: false, droppedContexts: [], formContext: PLAN_GATE_LINE,
      });
      expect((body(res).formChunks as { text: string }[][])[0]![0]!.text).toStartWith("queue/enqueue.ts:88\n[BLOCKING] renee:");
    });

    test("pane prose over budget drops whole question contexts from the form view only, largest first", async () => {
      const s = plan();
      s.questions[0]!.context.claim.summary = "y".repeat(9 * 1024);
      const fit = fitOpen(s);
      const res = await open({ kind: "respond-plan", source: s, handBack: true });
      const o = body(res).open as { context?: string; questions: { id: string; context?: string }[] };
      expect(body(res)).toMatchObject({ fits: true, contextDropped: true, droppedContexts: ["thread-1"] });
      expect(o.context).toBe(fit.context!);
      expect(o.questions[0]!.context).toBe(fit.questions[0]!.context as string);
      const chunk = (body(res).formChunks as { text: string }[][])[0]!;
      expect(chunk[0]!.text).toBe("queue/enqueue.ts:88");
      expect(chunk[1]!.text).toEndWith(fit.pane.questions[1]!.context as string);
    });

    test("a gate context alone over budget drops every form view context, and the open stays whole", async () => {
      const res = await open({ kind: "respond-plan", source: bigAdjudication(), handBack: true });
      expect(res.ok).toBe(true);
      const fit = fitOpen(bigAdjudication());
      const o = body(res).open as { context?: string; questions: { id: string; context?: string }[] };
      expect((body(res).droppedContexts as string[]).toSorted()).toEqual(["thread-1", "thread-2"]);
      expect(o).toEqual({ context: fit.context, questions: fit.questions as never });
      expect(body(res).formContext).toBeUndefined();
      expect(body(res).contextDropped).toBe(true);
    });

    test("outPath in a temp root holds gate-ctx.sh's output shape", async () => {
      const out = join(tmp, "open.json");
      const res = await open({ kind: "respond-plan", source: plan(), handBack: true, outPath: out });
      expect(body(res).outPath).toBe(out);
      const file = readFileSync(out, "utf8");
      expect(Object.keys(JSON.parse(file))).toEqual(["mode", "context", "questions", "bytes", "pane"]);
      expect(JSON.parse(file)).toEqual(JSON.parse(JSON.stringify(fitOpen(plan()))));
    });

    test("outPath on an over-budget open holds the whole open and the dropped pane", async () => {
      const out = join(tmp, "open-big.json");
      await open({ kind: "respond-plan", source: bigAdjudication(), handBack: true, outPath: out });
      const file = JSON.parse(readFileSync(out, "utf8"));
      const fit = fitOpen(bigAdjudication());
      expect(file.context).toBe(fit.context);
      expect(file.pane.context).toBeUndefined();
      expect(`${file.pane.fits}|${file.pane.contextDropped}`).toBe("true|true");
    });

    test("an outPath outside the temp roots is refused and nothing is written", async () => {
      const f = rooted();
      const res = await open({ kind: "respond-plan", source: plan(), handBack: true, outPath: join(dirname(FIXTURE.plan), "open.json"), ...RUN }, f);
      expect(res.ok).toBe(false);
      expect(res.error).toContain("temp root");
      expect(f.log).toEqual([]);
    });

    test("truncates option text like gate_ask and reports labelsTruncated", async () => {
      const s = plan();
      s.questions[0]!.options[0].label = "x".repeat(260);
      const out = join(tmp, "truncated.json");
      const res = await open({ kind: "respond-plan", source: s, handBack: true, outPath: out });
      expect(body(res).labelsTruncated).toEqual([{ question: "thread-1", value: "reply:T1", field: "label" }]);
      const label = (body(res).open as { questions: { options: { label: string }[] }[] }).questions[0]!.options[0]!.label;
      expect(Buffer.byteLength(label, "utf8")).toBeLessThanOrEqual(200);
      expect(JSON.parse(readFileSync(out, "utf8")).questions[0].options[0].label).toBe(label);
    });

    test("an open with nothing to cut carries no labelsTruncated", async () => {
      const res = await open({ kind: "respond-plan", source: plan(), handBack: true });
      expect(body(res).labelsTruncated).toBeUndefined();
    });

    test("outPath without handBack is refused", async () => {
      const res = await open({ kind: "respond-plan", source: plan(), outPath: join(tmp, "x.json") });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("handBack");
    });

    test("with a run, the source is stored with gate null and nothing else is written", async () => {
      const f = rooted();
      await open({ kind: "respond-plan", source: plan(), handBack: true, ...RUN }, f);
      expect(f.log).toEqual(["snapshot", sourceLine("respond-plan", null, plan())]);
    });
  });
});

describe("askGate scope", () => {
  test("an empty-string scope is refused before any call", async () => {
    const f = fake();
    const res = await askGate({ ...ASK, ...RUN, scope: "" }, ENV, f.deps);
    expect(res.error).toBe('"scope" must be a non-empty string');
    expect(f.log).toEqual([]);
  });

  test("a non-string scope is refused even with a handed run", async () => {
    const f = fake();
    const opened = await openRun(RUN, ENV, f.deps);
    if (!opened || "error" in opened) throw new Error("openRun failed");
    const res = await askGate({ ...ASK, ...RUN, scope: 7 }, ENV, f.deps, { run: opened.run });
    expect(res.error).toBe('"scope" must be a non-empty string');
    expect(f.log).toEqual(["snapshot"]);
  });
});

const decided = (scope: string, decided_at: number): DecisionRow => ({ contract: "gate@1", scope, selection: "{}", decided_by: "board", decided_at });
const recordLine = (scope: string, selection: unknown, by: string) =>
  `decision record --contract gate@1 --scope ${scope} --selection ${JSON.stringify(selection)} --decided-by ${by}`;
const tool = (name: string, deps: GateToolDeps) => gateToolDefs(deps).find((d) => d.name === name)!;
const ARMED: Field = { key: "waiting-gate", value: "g1", at: 1 };
const CLEAR = "field set waiting-gate - --stage s";

describe("gate_reconcile", () => {
  const reconcile = (input: Record<string, unknown>, f: ReturnType<typeof fake>) => tool("gate_reconcile", f.deps).handler(input, ENV);
  const byBoard = row({ answer: { answers: { q1: "yes" }, by: "board", answeredAt: 2000 } });
  const answered = (r: GateRow = byBoard) => ({ ok: true, data: { status: "answered", row: r } });
  const closed = { ok: true, data: { status: "closed", row: row({ status: "closed", answer: null, closedAt: 3000, closedReason: "superseded", supersededBy: "g2" }) } };
  const timedOut = { ok: true, data: { status: "timeout" } };

  test("has a none shell form", () => {
    expect(tool("gate_reconcile", fake().deps).shellForms).toEqual({
      none: "replaces rt gate wait <id> --timeout 2s and the run bookkeeping a skill did by hand after a wait, doorbell or held gate",
    });
  });

  test("answered: re-reads with this session, records the answers map as the row's by and clears waiting-gate", async () => {
    const f = fake({ waitRes: answered(), fields: [ARMED] });
    const res = await reconcile({ id: "g1", ...RUN }, f);
    expect(f.waits[0]).toEqual({ id: "g1", waitMs: 2000, sessionId: "sess-1" });
    expect(f.log).toEqual(["snapshot", "wait", recordLine("question", { q1: "yes" }, "board"), CLEAR]);
    expect(body(res)).toMatchObject({ status: "answered", row: byBoard, recorded: true, decidedBy: "board", answers: { q1: "yes" } });
  });

  test("answered and already reconciled records nothing", async () => {
    const f = fake({ waitRes: answered(), fields: [ARMED], decisions: [decided("question", 1000)] });
    const res = await reconcile({ id: "g1", ...RUN }, f);
    expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
    expect(body(res)).toMatchObject({ status: "answered", recorded: false, alreadyReconciled: true });
  });

  test("record: false records nothing but clears waiting-gate", async () => {
    const f = fake({ waitRes: answered(), fields: [ARMED] });
    const res = await reconcile({ id: "g1", ...RUN, record: false }, f);
    expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
    expect(body(res)).toMatchObject({ status: "answered", recorded: false, skipped: "record: false" });
  });

  test("an explicit scope records under it", async () => {
    const f = fake({ waitRes: answered() });
    await reconcile({ id: "g1", ...RUN, scope: "custom" }, f);
    expect(f.log.at(-1)).toBe(recordLine("custom", { q1: "yes" }, "board"));
  });

  test("closed: clears waiting-gate, never an answer, records nothing", async () => {
    const f = fake({ waitRes: closed, fields: [ARMED] });
    const res = await reconcile({ id: "g1", ...RUN }, f);
    expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
    expect(body(res)).toEqual({ status: "closed", id: "g1", closedReason: "superseded", supersededBy: "g2" });
  });

  test("closed leaves a waiting-gate naming another gate alone", async () => {
    const f = fake({ waitRes: closed, fields: [{ key: "waiting-gate", value: "g0", at: 1 }] });
    await reconcile({ id: "g1", ...RUN }, f);
    expect(f.log).toEqual(["snapshot", "wait"]);
  });

  test("the re-read omits sessionId when the session has none", async () => {
    const f = fake({ waitRes: timedOut });
    await tool("gate_reconcile", f.deps).handler({ id: "g1" }, { RT_RUNS_ROOT: "/runs" } as NodeJS.ProcessEnv);
    expect(f.waits[0]).toEqual({ id: "g1", waitMs: 2000 });
    expect("sessionId" in f.waits[0]!).toBe(false);
  });

  test("timeout: status open, waiting-gate left armed, no run writes", async () => {
    const f = fake({ waitRes: timedOut, fields: [ARMED] });
    const res = await reconcile({ id: "g1", ...RUN }, f);
    expect(f.log).toEqual(["snapshot", "wait"]);
    expect(body(res)).toEqual({ status: "open", id: "g1" });
  });

  test("without a run, the same statuses come back with no run calls", async () => {
    const a = fake({ waitRes: answered() });
    expect(body(await reconcile({ id: "g1" }, a))).toMatchObject({ status: "answered", recorded: false, decidedBy: "board" });
    const c = fake({ waitRes: closed });
    expect(body(await reconcile({ id: "g1" }, c))).toEqual({ status: "closed", id: "g1", closedReason: "superseded", supersededBy: "g2" });
    const t = fake({ waitRes: timedOut });
    expect(body(await reconcile({ id: "g1" }, t))).toEqual({ status: "open", id: "g1" });
    for (const f of [a, c, t]) expect(f.log).toEqual(["wait"]);
  });

  test("a failed record after the re-read returns the answer with runErrors", async () => {
    const f = fake({ waitRes: answered(), failWrite: (l) => (l.startsWith("decision") ? "disk full" : undefined) });
    const res = await reconcile({ id: "g1", ...RUN }, f);
    expect(res.ok).toBe(true);
    expect(body(res)).toMatchObject({ status: "answered", recorded: false, runErrors: ["disk full"] });
  });

  test("an unknown gate and a missing id are refused", async () => {
    const f = fake({ waitRes: { ok: false, error: "not-found" } });
    expect((await reconcile({ id: "g9" }, f)).error).toBe("no gate g9");
    const bare = fake();
    expect((await reconcile({}, bare)).error).toContain('"id"');
    expect(bare.log).toEqual([]);
  });

  test("runDb without stage is refused before the re-read", async () => {
    const f = fake();
    const res = await reconcile({ id: "g1", runDb: DB }, f);
    expect(res.error).toContain('"stage"');
    expect(f.log).toEqual([]);
  });
});

describe("the answered scope default", () => {
  const postRow = row({ kind: "review-post", answer: { answers: { outcome: "comment" }, by: "pane", answeredAt: 2000 } });
  const answeredPost = { ok: true, data: { status: "answered", row: postRow } };
  const storedFor = (gate: string): Field => ({ key: "extra.gate-source.post", value: JSON.stringify({ gate, source: { questions: [] } }), at: 1100 });

  test("a late review-post reconcile with no scope finds post's decision through its gate source and writes nothing", async () => {
    const f = fake({ waitRes: answeredPost, fields: [storedFor("g1"), ARMED], decisions: [decided("post", 1500)] });
    const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN }, ENV);
    expect(body(res)).toMatchObject({ status: "answered", recorded: false, alreadyReconciled: true });
    expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
  });

  test("a late review-post answer with no scope finds post's decision and writes nothing", async () => {
    const f = fake({ answerRes: { ok: true, data: { row: postRow, conflict: true } }, fields: [storedFor("g1")], decisions: [decided("post", 1500)] });
    const res = await answerGate({ id: "g1", answers: { outcome: "comment" }, ...RUN }, ENV, f.deps);
    expect(body(res)).toMatchObject({ recorded: false, alreadyReconciled: true });
    expect(f.log).toEqual(["snapshot", "answer"]);
  });

  test("an on-time review-post reconcile records under post", async () => {
    const f = fake({ waitRes: answeredPost, fields: [storedFor("g1")] });
    await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN, record: true }, ENV);
    expect(f.log.at(-1)).toBe(recordLine("post", { outcome: "comment" }, "pane"));
  });

  test("with no gate source naming this gate, the scope stays the row's kind", async () => {
    const f = fake({ waitRes: answeredPost, fields: [storedFor("g0"), { key: "extra.gate-source.bad", value: "not json", at: 1 }], decisions: [decided("post", 1500)] });
    const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN, record: true }, ENV);
    expect(body(res)).toMatchObject({ recorded: true });
    expect(f.log.at(-1)).toBe(recordLine("review-post", { outcome: "comment" }, "pane"));
    const a = fake({ answerRes: { ok: true, data: { row: postRow } }, fields: [storedFor("g0")] });
    await answerGate({ id: "g1", answers: { outcome: "comment" }, ...RUN, record: true }, ENV, a.deps);
    expect(a.log.at(-1)).toBe(recordLine("review-post", { outcome: "comment" }, "pane"));
  });

  test("an explicit scope still wins over the gate source", async () => {
    const f = fake({ waitRes: answeredPost, fields: [storedFor("g1")] });
    await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN, scope: "custom", record: true }, ENV);
    expect(f.log.at(-1)).toBe(recordLine("custom", { outcome: "comment" }, "pane"));
  });
  describe("the record default for a review gate", () => {
    const skip = (scope: string) => `${scope} records its review shape with gate_record; pass record: true to record the answers map`;
    const plain = row({ answer: { answers: { q1: "yes" }, by: "pane", answeredAt: 2000 } });

    test("a review-kind gate with no record skips the write and still clears waiting-gate", async () => {
      const f = fake({ waitRes: answeredPost, fields: [storedFor("g1"), ARMED] });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN }, ENV);
      expect(body(res)).toMatchObject({ status: "answered", recorded: false, skipped: skip("post") });
      expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
      const a = fake({ answerRes: { ok: true, data: { row: postRow } }, fields: [ARMED] });
      expect(body(await answerGate({ id: "g1", answers: { outcome: "comment" }, ...RUN }, ENV, a.deps))).toMatchObject({ recorded: false, skipped: skip("review-post") });
      expect(a.log).toEqual(["snapshot", "answer", CLEAR]);
    });

    test("a review scope on a generic kind with no record skips the write", async () => {
      const f = fake({ waitRes: { ok: true, data: { status: "answered", row: plain } } });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN, scope: "respond-plan" }, ENV);
      expect(body(res)).toMatchObject({ recorded: false, skipped: skip("respond-plan") });
      expect(f.log).toEqual(["snapshot", "wait"]);
    });

    test("an explicit record: true writes the answers map on a review gate", async () => {
      const f = fake({ waitRes: answeredPost, fields: [storedFor("g1")] });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN, record: true }, ENV);
      expect(body(res)).toMatchObject({ recorded: true });
      expect(f.log.at(-1)).toBe(recordLine("post", { outcome: "comment" }, "pane"));
    });

    test("an explicit record: false skips as today", async () => {
      const f = fake({ waitRes: answeredPost, fields: [storedFor("g1"), ARMED] });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN, record: false }, ENV);
      expect(body(res)).toMatchObject({ recorded: false, skipped: "record: false" });
      expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
    });

    test("a generic gate still records by default", async () => {
      const f = fake({ waitRes: { ok: true, data: { status: "answered", row: plain } } });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN }, ENV);
      expect(body(res)).toMatchObject({ recorded: true });
      expect(f.log.at(-1)).toBe(recordLine("question", { q1: "yes" }, "pane"));
    });
  });
});

describe("a stale gate on the signal paths", () => {
  const sourceFor = (gate: string, at: number): Field => ({ key: "extra.gate-source.question", value: JSON.stringify({ gate, source: { questions: [] } }), at });
  const g2 = row({ id: "g2", openedAt: 1500 });
  const reconcile = (id: string, r: GateRow, fields: Field[]) => {
    const f = fake({ waitRes: { ok: true, data: { status: "answered", row: r } }, fields });
    return { f, res: tool("gate_reconcile", f.deps).handler({ id, ...RUN }, ENV) };
  };

  test("an older gate reconciled after the scope re-asked is skipped with no decision write", async () => {
    const { f, res } = reconcile("g1", row(), [sourceFor("g2", 1500), { key: "waiting-gate", value: "g2", at: 1500 }]);
    expect(body(await res)).toMatchObject({ status: "answered", recorded: false, skipped: "stale gate; question's latest gate is g2" });
    expect(f.log).toEqual(["snapshot", "wait"]);
  });

  test("a stale gate still clears waiting-gate when it names this gate", async () => {
    const { f, res } = reconcile("g1", row(), [sourceFor("g2", 1500), ARMED]);
    expect(body(await res)).toMatchObject({ recorded: false, skipped: "stale gate; question's latest gate is g2" });
    expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
  });

  test("the newer gate's own reconcile then records normally", async () => {
    const { f, res } = reconcile("g2", g2, [sourceFor("g2", 1500)]);
    expect(body(await res)).toMatchObject({ recorded: true });
    expect(f.log.at(-1)).toBe(recordLine("question", { q1: "yes" }, "pane"));
  });

  test("gate_answer skips a stale gate the same way", async () => {
    const f = fake({ fields: [sourceFor("g2", 1500)] });
    const res = await answerGate({ id: "g1", answers: { q1: "yes" }, ...RUN }, ENV, f.deps);
    expect(body(res)).toMatchObject({ recorded: false, skipped: "stale gate; question's latest gate is g2" });
    expect(f.log).toEqual(["snapshot", "answer"]);
  });

  test("no gate source, one naming this gate, or one stored before it opened records as before", async () => {
    for (const fields of [[], [sourceFor("g1", 1100)], [sourceFor("g0", 900)]]) {
      const { f, res } = reconcile("g1", row(), fields);
      expect(body(await res)).toMatchObject({ recorded: true });
      expect(f.log.at(-1)).toBe(recordLine("question", { q1: "yes" }, "pane"));
      const a = fake({ fields });
      expect(body(await answerGate({ id: "g1", answers: { q1: "yes" }, ...RUN }, ENV, a.deps))).toMatchObject({ recorded: true });
    }
  });
});

describe("gate_record", () => {
  const record = (input: Record<string, unknown>, f: ReturnType<typeof fake>) => tool("gate_record", f.deps).handler(input, ENV);
  const REC = { ...RUN, scope: "respond-plan", shape: "respond-plan", gateId: "g1" };
  const sourceField = (scope: string, gate: string | null, src: unknown, at = 1100): Field =>
    ({ key: `extra.gate-source.${scope}`, value: JSON.stringify({ gate, source: src }), at });
  const planRow = (answers: Record<string, unknown>) => row({
    kind: "respond-plan",
    questions: fitOpen(plan()).questions as unknown as GateRow["questions"],
    answer: { answers: answers as NonNullable<GateRow["answer"]>["answers"], by: "pane", answeredAt: 2000 },
  });
  const PLAN_ANSWERS = { "thread-1": "fix:T1", "thread-2": "reply:T2", "code-changes": "approve" };
  const answeredPlan = { ok: true, data: { status: "answered", row: planRow(PLAN_ANSWERS) } };

  test("has a none shell form", () => {
    expect(tool("gate_record", fake().deps).shellForms).toEqual({
      none: "replaces the jq selection builders and rt run decision calls the review skills ran by hand",
    });
  });

  test("respond-plan by gateId reads the row at waitMs 0 and takes its cards from the stored source", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", "g1", plan())] });
    const res = await record(REC, f);
    expect(f.waits[0]).toEqual({ id: "g1", waitMs: 0 });
    const selection = { threads: { T1: "fix", T2: "reply" }, "code-changes": "approve" };
    expect(f.log).toEqual(["snapshot", "wait", recordLine("respond-plan", selection, "pane")]);
    expect(body(res)).toMatchObject({ recorded: true, selection, decidedBy: "pane" });
    const rows = body(res).rows as { threadId: string; verdict: string; gate1: string; reply: string }[];
    expect(rows.map((r) => [r.threadId, r.verdict, r.gate1])).toEqual([["T1", "valid", "fix"], ["T2", "pushback", "reply"]]);
    expect(rows[1]!.reply).toStartWith("the wait is a fixed 30s delay");
  });

  test("the run's context-dropped mark for this gate makes every textless reply an override", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", "g1", plan()), { key: "extra.context-dropped.respond-plan", value: "g1", at: 1050 }] });
    const res = await record(REC, f);
    expect(body(res).selection).toEqual({ threads: { T1: "fix", T2: "reply" }, overrides: ["T2"], "code-changes": "approve" });
    expect((body(res).rows as { gate1: string }[])[1]!.gate1).toBe("override");
  });

  test("a passed source wins over the stored one", async () => {
    const f = fake({ waitRes: answeredPlan });
    const res = await record({ ...REC, source: plan() }, f);
    expect((body(res).rows as { verdict: string }[]).map((r) => r.verdict)).toEqual(["valid", "pushback"]);
  });

  test("respond-post with held upserts over a decision already on the scope", async () => {
    const post = loadJson(FIXTURE.post);
    const postRow = row({ kind: "respond-post", answer: { answers: { "thread-1": ["post:T1", "resolve:T1"], next: "proceed" }, by: "console", answeredAt: 2000 } });
    const f = fake({
      waitRes: { ok: true, data: { status: "answered", row: postRow } },
      fields: [sourceField("respond-post", "g1", post)],
      decisions: [decided("respond-post", 2500)],
    });
    const res = await record({ ...RUN, scope: "respond-post", shape: "respond-post", gateId: "g1", held: ["T1"] }, f);
    const selection = { threads: { T1: { post: true, resolve: true }, T2: { post: false, resolve: false } }, held: ["T1"] };
    expect(f.log).toEqual(["snapshot", "wait", recordLine("respond-post", selection, "console")]);
    expect(body(res)).toMatchObject({ recorded: true, selection });
    expect(body(res).alreadyReconciled).toBeUndefined();
  });

  test("a stale gate is skipped with no write", async () => {
    const postRow = row({ kind: "respond-post", answer: { answers: { "thread-1": ["post:T1"], next: "proceed" }, by: "pane", answeredAt: 2000 } });
    const f = fake({
      waitRes: { ok: true, data: { status: "answered", row: postRow } },
      fields: [sourceField("respond-post", "g2", loadJson(FIXTURE.post)), ARMED],
    });
    const res = await record({ ...RUN, scope: "respond-post", shape: "respond-post", gateId: "g1" }, f);
    expect(f.log).toEqual(["snapshot", "wait"]);
    expect(body(res)).toMatchObject({ recorded: false, skipped: "stale gate; respond-post's latest gate is g2" });
  });

  test("a gate opened after the stored source's gate records normally, from its own row's cards", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", "g0", plan(), 500)] });
    const res = await record(REC, f);
    expect(body(res).skipped).toBeUndefined();
    const selection = { threads: { T1: "fix", T2: "reply" }, overrides: ["T2"], "code-changes": "approve" };
    expect(f.log.at(-1)).toBe(recordLine("respond-plan", selection, "pane"));
    expect(body(res)).toMatchObject({ recorded: true, selection });
    const rows = body(res).rows as { file: string; verdict: string; reply: string }[];
    expect(rows.map((r) => [r.file, r.verdict, r.reply])).toEqual([["queue/enqueue.ts:88", "unknown", "none"], ["queue/README.md:12", "unknown", "none"]]);
  });

  test("a passed sourcePath is read through the read-root guard and gives the cards", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gate-record-")));
    try {
      const path = join(dir, "plan-source.json");
      copyFileSync(FIXTURE.plan, path);
      const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", "g0", plan(), 500)] });
      f.deps.readRoots = () => ({ roots: [dir] });
      f.deps.readFile = (p) => readFileSync(p, "utf8");
      const res = await record({ ...REC, sourcePath: path }, f);
      expect((body(res).rows as { verdict: string }[]).map((r) => r.verdict)).toEqual(["valid", "pushback"]);
      expect(body(res).selection).toEqual({ threads: { T1: "fix", T2: "reply" }, "code-changes": "approve" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a source naming another gate, stored after this gate opened, makes it stale", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", "g2", plan(), 1500)] });
    const res = await record(REC, f);
    expect(f.log).toEqual(["snapshot", "wait"]);
    expect(body(res)).toMatchObject({ recorded: false, skipped: "stale gate; respond-plan's latest gate is g2" });
  });

  test("a hand-back source (gate null) never makes a gate stale", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", null, plan())] });
    const res = await record(REC, f);
    expect(body(res).recorded).toBe(true);
  });

  test("a hand-back source stored before this gate opened gives the cards", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", null, plan(), 900)] });
    const res = await record(REC, f);
    expect((body(res).rows as { verdict: string }[]).map((r) => r.verdict)).toEqual(["valid", "pushback"]);
  });

  test("a hand-back source stored after this gate opened belongs to a later re-ask and gives no cards", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [sourceField("respond-plan", null, plan(), 1100)] });
    const res = await record(REC, f);
    expect(body(res).recorded).toBe(true);
    expect((body(res).rows as { verdict: string }[]).map((r) => r.verdict)).toEqual(["unknown", "unknown"]);
  });

  test("an answered gate clears waiting-gate when it names the gate", async () => {
    const f = fake({ waitRes: answeredPlan, fields: [ARMED] });
    await record(REC, f);
    expect(f.log.at(-1)).toBe(CLEAR);
  });

  test("a still-open gateId is refused with no write", async () => {
    const f = fake({ waitRes: { ok: true, data: { status: "timeout" } } });
    const res = await record(REC, f);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("gate g1 is still open; record it once it is answered");
    expect(f.log).toEqual(["snapshot", "wait"]);
  });

  test("a closed or unknown gateId is refused", async () => {
    const closedRow = row({ status: "closed", answer: null, closedReason: "abandoned" });
    const c = await record(REC, fake({ waitRes: { ok: true, data: { status: "closed", row: closedRow } } }));
    expect(c.error).toBe("gate g1 is closed (abandoned) and has no answer to record");
    const n = await record(REC, fake({ waitRes: { ok: false, error: "not-found" } }));
    expect(n.error).toBe("no gate g1");
  });

  test("post with next hold decides nothing", async () => {
    const holdRow = row({ questions: [NEXT_Q], answer: { answers: { "findings-1": ["F1"], outcome: "comment", next: "hold" }, by: "pane", answeredAt: 2000 } });
    const f = fake({ waitRes: { ok: true, data: { status: "answered", row: holdRow } } });
    const res = await record({ ...RUN, scope: "post", shape: "post", gateId: "g1" }, f);
    expect(f.log).toEqual(["snapshot", "wait"]);
    expect(body(res)).toMatchObject({ recorded: false, skipped: "next is hold: post decides nothing", next: "hold" });
  });

  test("the answers shape records a hold next as is", async () => {
    const holdRow = row({ questions: [NEXT_Q], answer: { answers: { q1: "yes", next: "hold" }, by: "pane", answeredAt: 2000 } });
    const f = fake({ waitRes: { ok: true, data: { status: "answered", row: holdRow } } });
    await record({ ...RUN, scope: "question", gateId: "g1" }, f);
    expect(f.log.at(-1)).toBe(recordLine("question", { q1: "yes", next: "hold" }, "pane"));
  });

  test("handed answers record as the named decider without reading the registry", async () => {
    const f = fake();
    const res = await record({ ...RUN, scope: "question", answers: { q1: { value: "yes", note: "" } }, decidedBy: "board" }, f);
    expect(f.log).toEqual(["snapshot", recordLine("question", { q1: "yes" }, "board")]);
    expect(body(res)).toMatchObject({ recorded: true, decidedBy: "board", answers: { q1: "yes" } });
  });

  test("a refitted hand-back records the owner's reconciled reply-only draft after resume", async () => {
    const f = await scenario();
    const { input, ref, registration } = await f.register(1);
    await f.service.sweep();
    const open = { caller: f.recipient, input: ref };
    expect(await f.service.handlers["consult:open"](open)).toMatchObject({ data: input });
    const restarted = f.restart();
    const h = restarted.handlers;
    expect((await h["consult:register"](registration)).ok).toBe(true);
    expect((await h["consult:open"](open)).ok).toBe(true);
    expect(await h["consult:begin"]({ caller: f.caller, input })).toMatchObject({data:ref});
    await restarted.sweep();
    expect(f.notified).toHaveLength(1);
    expect(f.acks).toEqual(f.notified);
    expect(f.launches).toEqual(["owner"]);
    const source = plan();
    const before = fake();
    const args = { ...RUN, kind:"respond-plan", scope:"respond-plan", source, handBack:true };
    const original = await tool("gate_open", before.deps).handler(args, ENV);
    expect(original.ok).toBe(true);
    expect(JSON.stringify(original.body)).not.toContain("Reconciled draft");
    const reply = { agreeRest:true, exceptions:[{threadId:"T2", reason:"The linked test confirms the timing."}] };
    expect(await h["consult:reply"]({caller:f.recipient,input:{...ref,reply}})).toMatchObject({data:{accepted:true}});
    const answer = await h["consult:begin"]({caller:f.caller,input:ref});
    if (!answer.ok || answer.data.status !== "answered" || !("exceptions" in answer.data.reply)) throw Error("Missing reply");
    const [change] = answer.data.reply.exceptions;
    // Deterministic adjudicator. Only change the draft for the cited thread.
    const report = input.rows.map(row => ({
      ...row, draft:row.threadId === change!.threadId ? "Reconciled draft" : row.draft
    }));
    source.questions[1]!.context.reply.text = report[1]!.draft;
    const fitted = await tool("gate_open", before.deps).handler(args, ENV);
    expect(fitted.ok).toBe(true);
    expect(JSON.stringify(fitted.body)).toContain(report[1]!.draft);
    const saved = before.log.findLast(l=>l.includes("extra.gate-source.respond-plan"))!;
    const stored = JSON.parse(saved.slice(saved.indexOf("{"), saved.lastIndexOf("}")+1));
    const resumed = fake({fields:[sourceField("respond-plan",null,stored.source)]});
    const board = openBoardDb(":memory:");
    const project = async () => {
      const current = await h["consult:project"]({keys:[registration.key]});
      if (!current.ok) throw Error(current.error);
      return current.data;
    };
    await recordOutcome(registration.key, registration.responseId, ref.consultationId, 1, 0, board, project);
    freezeOwner(registration.responseId, "plan", board);
    const frozen = gateOwner("plan", board);
    expect(frozen).toContain("1 recommendation changed");
    const writes: string[] = [];
    const snapshot: RunSnapshot = {
      ok: true, run: {id:"r", started_at:1}, stages:[], decisions:[],
      fields: [
        { key:"mr", value: registration.mrUrl, at:10 },
        { key:"branch", value:"feature", at:10 },
        sourceField("respond-plan", null, stored.source)
      ].map(field=>({...field,run_id:"r",produced_by:"respond"}))
    };
    const denied = async ():Promise<never> => { throw Error("unexpected read or push"); };
    const execute = () => executeRespondPost({
      readMrCache:denied, git:denied, status:denied, sleep:async()=>{},
      guard:{repoIndex:()=>({}),treeByPath:()=>null,realpath:p=>p,worktreeRoots:()=>[],hasGitEntry:()=>false,ignoredBy:()=>false},
      resolveMr: async()=>({ok:true,identity:registration.key.repo,iid:registration.key.iid}),
      runTool: async name=>({ok:true,body:name==="run_snapshot"?snapshot:{ok:true}}),
      command: (async (name:string,payload:{body:string})=>{
        if(name==="forge:self")return {ok:true,data:{username:"me"}};
        if(name==="discussions:refresh")return {ok:true,data:{discussions:f.discussions,fetchedAt:1}};
        if(name==="discussions:reply"){
          writes.push(payload.body);
          return {ok:true,data:{discussions:[],fetchedAt:1,noteId:8}};
        }
        throw Error(name);
      }) as MrCompositeDeps["command"],
    }, {runDb:DB,tree:"/unneeded",stage:"respond"},ENV);
    expect((await execute()).ok).toBe(false);
    expect(writes).toEqual([]);
    const answers = { ...PLAN_ANSWERS, "thread-1":"skip:T1","code-changes":"skip" };
    const res = await record({...RUN,scope:"respond-plan",shape:"respond-plan",answers,decidedBy:"board"},resumed);
    const rows = body(res).rows as PlanRow[];
    expect(rows.filter(r=>r.gate1==="reply").map(r=>r.reply)).toEqual(["Reconciled draft"]);
    expect(rows.filter(r=>r.gate1==="fix" || r.gate1==="override")).toEqual([]);
    expect(rows[1]!.reply).toBe(report[1]!.draft);
    const decision = resumed.log.find(l=>l.startsWith("decision record "))!;
    snapshot.decisions.push({
      run_id:"r", contract:"gate@1", scope:"respond-plan", decided_by:"board", decided_at:2000,
      selection:decision.split(" --selection ")[1]!.split(" --decided-by ")[0]!
    });
    const posted = await execute();
    if (!posted.ok) throw Error(posted.error);
    expect(writes).toEqual(["Reconciled draft"]);
    await restarted.sweep();
    // The next revision is bypassed. The owner's response remains private.
    const revised = await h["consult:scope"]({responseId:registration.responseId,round:2});
    if(!revised.ok)throw Error(revised.error);
    const repeat=await h["consult:begin"]({caller:f.caller,input:{...input,revision:revised.data.revision}});
    if(!repeat.ok)throw Error(repeat.error);
    await restarted.sweep();
    const consultationId=repeat.data.consultationId;
    expect((await h["consult:open"]({caller:f.recipient,input:{consultationId}})).ok).toBe(true);
    expect((await h["consult:proceed"]({responseId:registration.responseId,consultationId})).ok).toBe(true);
    await restarted.sweep();
    await recordOutcome(registration.key,registration.responseId,consultationId,0,0,board,project);
    freezeOwner(registration.responseId,"second",board);
    const atOpen=gateOwner("second",board);
    expect(atOpen).toContain("skipped by operator");
    expect(await h["consult:reply"]({caller:f.recipient,input:{consultationId,reply}})).toMatchObject({data:{accepted:false}});
    expect(gateOwner("second",board)).toBe(atOpen);
    expect(gateOwner("plan",board)).toBe(frozen);
    expect(writes).toEqual(["Reconciled draft"]);
    board.close();
    f.db.close();
  });

  test("a handed respond-plan takes its cards from a hand-back source", async () => {
    const f = fake({ fields: [sourceField("respond-plan", null, plan())] });
    const res = await record({ ...RUN, scope: "respond-plan", shape: "respond-plan", answers: PLAN_ANSWERS, decidedBy: "board" }, f);
    expect((body(res).rows as { verdict: string }[]).map((r) => r.verdict)).toEqual(["valid", "pushback"]);
    expect(f.log.at(-1)).toStartWith("decision record --contract gate@1 --scope respond-plan");
  });

  test("a failed record returns the result with runErrors", async () => {
    const f = fake({ failWrite: (l) => (l.startsWith("decision") ? "disk full" : undefined) });
    const res = await record({ ...RUN, scope: "question", answers: { q1: "yes" }, decidedBy: "board" }, f);
    expect(res.ok).toBe(true);
    expect(body(res)).toMatchObject({ recorded: false, runErrors: ["disk full"] });
  });

  test("bad inputs are refused before any call", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ ...RUN, scope: "question", answers: { q1: "yes" } }, '"decidedBy" is required with "answers"'],
      [{ ...RUN, scope: "question", answers: { q1: "yes" }, decidedBy: "" }, '"decidedBy" is required with "answers"'],
      [{ ...RUN, scope: "question" }, 'pass exactly one of "gateId" or "answers"'],
      [{ ...RUN, scope: "question", gateId: "g1", answers: { q1: "yes" }, decidedBy: "board" }, 'pass exactly one of "gateId" or "answers"'],
      [{ ...RUN, scope: "question", gateId: "g1", decidedBy: "board" }, '"decidedBy" is only for handed "answers"'],
      [{ stage: "s", scope: "question", gateId: "g1" }, '"runDb" is required'],
      [{ runDb: DB, scope: "question", gateId: "g1" }, '"stage" is required'],
      [{ ...RUN, gateId: "g1" }, '"scope" is required'],
      [{ ...RUN, scope: " ", gateId: "g1" }, '"scope" must be a non-empty string'],
      [{ ...RUN, scope: "q", gateId: "g1", shape: "plan" }, '"shape" must be one of answers, respond-plan, respond-post, post'],
      [{ ...RUN, scope: "q", gateId: "g1", held: "T1" }, '"held" must be an array of strings'],
      [{ ...RUN, scope: "q", gateId: "g1", contextDropped: "yes" }, '"contextDropped" must be a boolean or an array of question ids'],
      [{ ...RUN, scope: "q", gateId: "g1", source: plan(), sourcePath: "/x.json" }, 'pass exactly one of "source", "sourcePath" or "review"'],
    ];
    for (const [input, error] of cases) {
      const f = fake();
      const res = await record(input, f);
      expect(res.error).toBe(error);
      expect(f.log).toEqual([]);
    }
  });
});

describe("kit forms", () => {
  const KIT = { kitOn: true, askData: { presentation: "kit" as const } };
  const wide = (id: string) => q(id, ["a", "b", "c", "d", "e", "f"]);
  const STAGED = { manifest: ["plan", "design", "provision", "implement", "review"], stages: ["plan", "provision", "implement"] };
  const IMPLEMENT = { runDb: DB, stage: "implement" };

  test("setting on and kitForm: true passes the flag and returns the whole kit block", async () => {
    const f = fake(KIT);
    const questions = ["a", "b", "c", "d", "e"].map(wide);
    const res = await askGate({ questions, context: "ctx", kitForm: true }, ENV, f.deps);
    expect(f.asks[0]!.kitForm).toBe(true);
    expect(body(res)).toMatchObject({ paneAction: "kit", formChunks: [], formContext: "ctx" });
    expect(body(res).kitForm).toEqual({ questions, context: "ctx", controls: { pause: false, goBack: [] } });
  });

  test("setting off: the payload has no kitForm and the result matches a call without the flag", async () => {
    const flagged = fake({ kitOn: false });
    const plain = fake({ kitOn: false });
    const withFlag = await askGate({ ...ASK, kitForm: true }, ENV, flagged.deps);
    const without = await askGate(ASK, ENV, plain.deps);
    expect(flagged.asks[0]).toEqual(plain.asks[0]!);
    expect("kitForm" in flagged.asks[0]!).toBe(false);
    expect(JSON.stringify(withFlag)).toBe(JSON.stringify(without));
  });

  test("a setting read that throws counts as off", async () => {
    const f = fake({ kitOn: true });
    f.deps.kitFormOn = () => { throw new Error("settings store unreadable"); };
    const res = await askGate({ ...ASK, kitForm: true }, ENV, f.deps);
    expect(res.error).toBeUndefined();
    expect("kitForm" in f.asks[0]!).toBe(false);
  });

  test("setting on without the flag sends no kitForm", async () => {
    const f = fake({ kitOn: true });
    await askGate(ASK, ENV, f.deps);
    expect("kitForm" in f.asks[0]!).toBe(false);
  });

  test("kitForm must be a boolean", async () => {
    const f = fake(KIT);
    const res = await askGate({ ...ASK, kitForm: "yes" }, ENV, f.deps);
    expect(res.error).toBe('"kitForm" must be a boolean');
    expect(f.log).toEqual([]);
  });

  test("a presentation other than kit leaves kitForm out of the result", async () => {
    const res = await askGate({ ...ASK, kitForm: true }, ENV, fake({ kitOn: true }).deps);
    expect(body(res).paneAction).toBe("form");
    expect("kitForm" in body(res)).toBe(false);
  });

  test("under a run, a kit gate arms waiting-gate", async () => {
    const f = fake(KIT);
    const res = await askGate({ ...ASK, ...RUN, kitForm: true }, ENV, f.deps);
    expect(f.log).toEqual(["snapshot", "field set gate respond-plan --stage s", "ask", "field set waiting-gate g1 --stage s"]);
    expect(body(res).paneAction).toBe("kit");
  });

  test("controls offer pause and the run's started earlier stages in run order", async () => {
    const res = await askGate({ ...ASK, ...IMPLEMENT, kitForm: true }, ENV, fake({ ...KIT, ...STAGED }).deps);
    expect((body(res).kitForm as { controls: unknown }).controls).toEqual({ pause: true, goBack: ["plan", "provision"] });
  });

  test("the controls ride on the gate's meta, so a form rebuilt from the listed row keeps them", async () => {
    const f = fake({ ...KIT, ...STAGED });
    await askGate({ ...ASK, ...IMPLEMENT, kitForm: true }, ENV, f.deps);
    expect(f.asks[0]!.meta).toEqual({ kitControls: { pause: true, goBack: ["plan", "provision"] }, reach: null, headCommit: null });
    const off = fake({ ...STAGED });
    await askGate({ ...ASK, ...IMPLEMENT, kitForm: true }, ENV, off.deps);
    expect("kitControls" in (off.asks[0]!.meta as object)).toBe(false);
  });

  test("controls are empty on a shepherd worker's run", async () => {
    const res = await askGate({ ...ASK, ...IMPLEMENT, kitForm: true }, ENV, fake({ ...KIT, ...STAGED, spawnedBy: "herd:h1" }).deps);
    expect((body(res).kitForm as { controls: unknown }).controls).toEqual({ pause: false, goBack: [] });
  });

  test("boardOnly passes through from the daemon", async () => {
    const res = await askGate({ ...ASK, kitForm: true }, ENV, fake({ kitOn: true, askData: { presentation: "wait", boardOnly: true } }).deps);
    expect(body(res).boardOnly).toBe(true);
    const kit = await askGate({ ...ASK, kitForm: true }, ENV, fake(KIT).deps);
    expect(body(kit).boardOnly).toBe(false);
  });

  test("runErrors, labelsTruncated and supersededId still appear on a kit result", async () => {
    const f = fake({
      kitOn: true,
      askData: { presentation: "kit", supersededId: "g0" },
      failWrite: (l) => (l.startsWith("field set waiting-gate") ? "disk full" : undefined),
    });
    const long = "x".repeat(260);
    const res = await askGate({ questions: [q("q1", [{ value: "v", label: long }, "no"])], ...RUN, kitForm: true }, ENV, f.deps);
    expect(body(res)).toMatchObject({
      paneAction: "kit", supersededId: "g0", runErrors: ["disk full"],
      labelsTruncated: [{ question: "q1", value: "v", field: "label" }],
    });
    const sent = (body(res).kitForm as { questions: { options: { label: string }[] }[] }).questions[0]!.options[0]!;
    expect(Buffer.byteLength(sent.label, "utf8")).toBeLessThanOrEqual(200);
  });

  describe("gate_open", () => {
    const gateOpen = (f: ReturnType<typeof fake>) => tool("gate_open", f.deps);

    test("a kit gate carries the fitted pane prose as its context and keeps contextDropped", async () => {
      const f = fake(KIT);
      const fit = fitOpen(plan());
      const res = await gateOpen(f).handler({ kind: "respond-plan", source: plan(), kitForm: true }, ENV);
      expect(f.asks[0]!.kitForm).toBe(true);
      expect(body(res)).toMatchObject({ paneAction: "kit", formChunks: [], mode: "structured", contextDropped: false, boardOnly: false });
      const questions = (fit.questions as unknown as GateQuestion[]).map((q, i) => ({ ...q, context: fit.pane.questions[i]!.context }));
      expect(body(res).kitForm).toEqual({ questions, context: PLAN_GATE_LINE, controls: { pause: false, goBack: [] } });
    });

    test("a kit question whose context the pane budget dropped goes out with no context", async () => {
      const f = fake(KIT);
      const fit = fitOpen(bigAdjudication());
      const res = await gateOpen(f).handler({ kind: "respond-plan", source: bigAdjudication(), kitForm: true }, ENV);
      expect(body(res).contextDropped).toBe(true);
      const sent = (body(res).kitForm as { questions: GateQuestion[] }).questions;
      expect(fit.pane.droppedContexts.length).toBeGreaterThan(0);
      for (const id of fit.pane.droppedContexts) expect("context" in sent.find((q) => q.id === id)!).toBe(false);
      for (const q of sent) if ("context" in q) expect(q.context).toBe(fit.pane.questions.find((p) => p.id === q.id)!.context as string);
    });

    test("setting off: the result matches a call without the flag", async () => {
      const flagged = fake();
      const plain = fake();
      const withFlag = await gateOpen(flagged).handler({ kind: "respond-plan", source: plan(), kitForm: true }, ENV);
      const without = await gateOpen(plain).handler({ kind: "respond-plan", source: plan() }, ENV);
      expect(flagged.asks[0]).toEqual(plain.asks[0]!);
      expect(JSON.stringify(withFlag)).toBe(JSON.stringify(without));
    });

    test("handBack with kitForm: true hands back as today and opens nothing", async () => {
      const flagged = fake(KIT);
      const plain = fake(KIT);
      const withFlag = await gateOpen(flagged).handler({ kind: "respond-plan", source: plan(), handBack: true, kitForm: true }, ENV);
      const without = await gateOpen(plain).handler({ kind: "respond-plan", source: plan(), handBack: true }, ENV);
      expect(flagged.log).toEqual([]);
      expect(JSON.stringify(withFlag)).toBe(JSON.stringify(without));
    });
  });

  describe("a herd worker's gate", () => {
    const HERD = { ...HERDR, HERD_JOB: "j1" } as NodeJS.ProcessEnv;
    const WAIT = { kitOn: true, askData: { presentation: "wait" as const } };

    test("sends shepherdRelay, not kitForm, stores the kit form and waits", async () => {
      const f = fake(WAIT);
      const questions = [q("q1")];
      const res = await askGate({ questions, context: "Why", kitForm: true }, HERD, f.deps);
      expect(f.asks[0]!.shepherdRelay).toBe(true);
      expect("kitForm" in f.asks[0]!).toBe(false);
      expect((f.asks[0]!.meta as Record<string, unknown>).kitForm).toEqual({ questions, context: "Why", controls: { pause: false, goBack: [] } });
      expect(body(res).paneAction).toBe("wait");
      expect("kitForm" in body(res)).toBe(false);
    });

    test("without kitForm input, or with the setting off, still relays and stores the form", async () => {
      for (const [kitOn, input] of [[true, {}], [false, { kitForm: true }]] as const) {
        const f = fake({ ...WAIT, kitOn });
        await askGate({ questions: [q("q1")], context: "Why", ...input }, HERD, f.deps);
        expect(f.asks[0]!.shepherdRelay).toBe(true);
        expect((f.asks[0]!.meta as Record<string, unknown>).kitForm).toBeDefined();
      }
    });

    test("gate_open stores the pane-fitted prose, as the kit result would carry it", async () => {
      const relayed = fake(WAIT);
      const drawn = fake(KIT);
      await tool("gate_open", relayed.deps).handler({ kind: "plan", source: plan(), kitForm: true }, HERD);
      const kit = await tool("gate_open", drawn.deps).handler({ kind: "plan", source: plan(), kitForm: true }, ENV);
      expect((relayed.asks[0]!.meta as Record<string, unknown>).kitForm).toEqual(body(kit).kitForm);
    });

    test("a board-only kind is not relayed and stores no kit form: it waits on the board, as outside a herd", async () => {
      for (const kind of ["review-post", "respond-plan", "respond-post"]) {
        const relayed = fake(WAIT);
        const plain = fake(WAIT);
        await askGate({ questions: [q("q1")], context: "Why", kind, kitForm: true }, HERD, relayed.deps);
        await askGate({ questions: [q("q1")], context: "Why", kind, kitForm: true }, HERDR, plain.deps);
        expect(relayed.asks[0], kind).toEqual(plain.asks[0]!);
      }
    });

    test("a preAnswered gate stores no kit form and does not relay", async () => {
      const recQ = q("q1", [{ value: "yes", label: "Yes", recommended: true }, { value: "no", label: "No" }]);
      const f = fake({
        gateMode: { mode: "quiet" }, fields: [{ key: "worktree", value: "/trees/w1", at: 1 }],
        askData: { preAnswered: true, row: row({ answer: { answers: { q1: "yes" }, by: "mode:quiet", answeredAt: 2000 } }) },
      });
      await askGate({ questions: [recQ], context: "ctx", kind: "ci:ship:1", reach: "worktree", ...RUN }, HERD, f.deps);
      expect(f.asks[0]!.preAnswer).toBeDefined();
      expect("shepherdRelay" in f.asks[0]!).toBe(false);
      expect("kitForm" in ((f.asks[0]!.meta ?? {}) as object)).toBe(false);
    });

    test("outside a herd, the payload carries no relay and no stored form", async () => {
      const f = fake(KIT);
      await askGate({ questions: [q("q1")], context: "Why", kitForm: true }, { ...HERDR, HERD_JOB: "" } as NodeJS.ProcessEnv, f.deps);
      expect("shepherdRelay" in f.asks[0]!).toBe(false);
      expect(f.asks[0]!.kitForm).toBe(true);
      expect("kitForm" in (f.asks[0]!.meta as object)).toBe(false);
    });
  });

  describe("a run-control answer", () => {
    const held = (answers: Record<string, unknown>, questions = [q("q1")]) =>
      row({ questions, answer: { answers, by: "pane", answeredAt: 2000 } } as Partial<GateRow>);

    test("gate_reconcile on {next: hold} returns next and writes no decision for the scope", async () => {
      const f = fake({ waitRes: { ok: true, data: { status: "answered", row: held({ next: "hold" }) } }, fields: [ARMED] });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN }, ENV);
      expect(f.log).toEqual(["snapshot", "wait", CLEAR]);
      expect(body(res)).toMatchObject({ status: "answered", recorded: false, next: "hold" });
      expect(body(res).skipped).toContain("run control");
    });

    test("gate_answer on {next: go-back, to} records no decision", async () => {
      const f = fake({ answerRes: { ok: true, data: { row: held({ next: "go-back", to: "plan" }) } }, fields: [ARMED] });
      const res = await answerGate({ id: "g1", answers: { next: "go-back", to: "plan" }, ...RUN }, ENV, f.deps);
      expect(f.log).toEqual(["snapshot", "answer", CLEAR]);
      expect(body(res)).toMatchObject({ recorded: false, next: "go-back" });
    });

    test("a gate with its own next question still records a hold answer", async () => {
      const f = fake({ waitRes: { ok: true, data: { status: "answered", row: held({ next: "hold" }, [NEXT_Q]) } } });
      const res = await tool("gate_reconcile", f.deps).handler({ id: "g1", ...RUN }, ENV);
      expect(f.log).toContain(recordLine("question", { next: "hold" }, "pane"));
      expect(body(res).recorded).toBe(true);
    });
  });
});

describe("gate modes", () => {
  const recQ = (id: string) => q(id, [{ value: "yes", label: "Yes", recommended: true }, { value: "no", label: "No" }]);
  const WT: Field = { key: "worktree", value: "/trees/w1", at: 1 };
  const modeField = (value: string): Field => ({ key: "gate-mode", value, at: 1 });
  const GATE = { questions: [recQ("q1")], context: "ctx", kind: "ci:ship:1", reach: "worktree", ...RUN };
  const QUIET = { gateMode: { mode: "quiet" }, fields: [WT] };
  const preAnswered = (by: string) => ({
    askData: { preAnswered: true, row: row({ answer: { answers: { q1: "yes" }, by, answeredAt: 2000 } }) },
  });

  test("quiet auto-answers a worktree gate under a work run", async () => {
    const f = fake({ ...QUIET, ...preAnswered("mode:quiet") });
    const res = await askGate(GATE, HERDR, f.deps);
    expect(res.ok).toBe(true);
    expect(f.asks[0]!.preAnswer).toEqual({ answers: { q1: "yes" }, by: "mode:quiet" });
    expect(f.log).toContain(recordLine("ci:ship:1", { q1: "yes" }, "mode:quiet"));
    expect(f.log.some((l) => l.startsWith("field set waiting-gate"))).toBe(false);
    expect(body(res)).toEqual({
      id: "g1", paneAction: "answered", status: "answered", decidedBy: "mode:quiet",
      answers: { q1: "yes" }, next: null, writeIn: [], actOnWriteIn: false,
    });
  });

  test("a suffixed or plain proceed returns and records next as proceed, while the daemon gets the raw value", async () => {
    for (const option of ["proceed (Recommended)", "proceed"]) {
      const nextQ = { id: "next", label: "Next", multi: false, options: option === "proceed" ? [{ value: "proceed", label: "Proceed", recommended: true }, "hold"] : [option, "hold"] };
      const f = fake({ ...QUIET, ...preAnswered("mode:quiet") });
      const res = await askGate({ ...GATE, questions: [nextQ] }, HERDR, f.deps);
      expect(f.asks[0]!.preAnswer).toEqual({ answers: { next: option }, by: "mode:quiet" });
      expect(body(res)).toMatchObject({ status: "answered", next: "proceed", answers: { next: option } });
      expect(f.log).toContain(recordLine("ci:ship:1", { next: "proceed" }, "mode:quiet"));
    }
  });

  test("a suffixed iterate keeps its verb text and drops only the suffix", async () => {
    const f = fake({ ...QUIET, ...preAnswered("mode:quiet") });
    const nextQ = { id: "next", label: "Next", multi: false, options: ["done: shipped as is (Recommended)", "hold"] };
    const res = await askGate({ ...GATE, questions: [nextQ] }, HERDR, f.deps);
    expect(body(res).next).toBe("done: shipped as is");
  });

  test("run field gate-mode beats the setting", async () => {
    const quietRun = fake({ gateMode: { mode: "chatty" }, fields: [WT, modeField("quiet")], ...preAnswered("mode:quiet") });
    await askGate(GATE, HERDR, quietRun.deps);
    expect(quietRun.asks[0]!.preAnswer).toEqual({ answers: { q1: "yes" }, by: "mode:quiet" });
    const chattyRun = fake({ gateMode: { mode: "yolo" }, fields: [WT, modeField("chatty")] });
    await askGate(GATE, HERDR, chattyRun.deps);
    expect("preAnswer" in chattyRun.asks[0]!).toBe(false);
  });

  test("shadow opens normally and records the would-be answer in meta", async () => {
    const f = fake({ gateMode: { mode: "quiet", shadow: true }, fields: [WT] });
    const res = await askGate(GATE, HERDR, f.deps);
    expect("preAnswer" in f.asks[0]!).toBe(false);
    expect(f.asks[0]!.meta).toEqual({ reach: "worktree", headCommit: "abc123", shadowAnswer: { q1: "yes" }, shadowMode: "quiet" });
    expect(body(res).paneAction).not.toBe("answered");
    expect(f.log.some((l) => l.startsWith("decision record"))).toBe(false);
  });

  test("needsOperator prefixes the context", async () => {
    const f = fake(QUIET);
    const res = await askGate({ ...GATE, needsOperator: "which flag key the PM meant" }, HERDR, f.deps);
    expect("preAnswer" in f.asks[0]!).toBe(false);
    expect(f.asks[0]!.context).toStartWith("Needs you: which flag key the PM meant");
    expect(f.asks[0]!.context).toEndWith("ctx");
    expect(body(res).formContext).toStartWith("Needs you: which flag key the PM meant");
  });

  test("no runDb never auto-answers", async () => {
    const f = fake(QUIET);
    const { runDb: _, stage: __, ...noRun } = GATE;
    const res = await askGate(noRun, HERDR, f.deps);
    expect("preAnswer" in f.asks[0]!).toBe(false);
    expect("meta" in f.asks[0]!).toBe(false);
    expect(body(res).paneAction).not.toBe("answered");
  });

  test("meta carries reach and headCommit on an asking gate", async () => {
    const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], head: "deadbeef" });
    await askGate(GATE, HERDR, f.deps);
    expect(f.heads).toEqual(["/trees/w1"]);
    expect(f.asks[0]!.meta).toEqual({ reach: "worktree", headCommit: "deadbeef" });
  });

  test("an undeclared reach and a missing worktree record null", async () => {
    const f = fake({ gateMode: { mode: "quiet" } });
    const { reach: _, ...noReach } = GATE;
    await askGate(noReach, HERDR, f.deps);
    expect(f.heads).toEqual([]);
    expect(f.asks[0]!.meta).toEqual({ reach: null, headCommit: null });
    expect("preAnswer" in f.asks[0]!).toBe(false);
  });

  test("an invalid reach input is refused", async () => {
    const f = fake(QUIET);
    const res = await askGate({ ...GATE, reach: "everyone" }, HERDR, f.deps);
    expect(res.error).toBe('"reach" must be one of worktree, draft, teammates, public');
    expect(f.log).toEqual([]);
  });

  test("a setting read that throws reads as chatty with no shadow", async () => {
    const f = fake({ gateMode: () => { throw new Error("settings store unreadable"); }, fields: [WT] });
    const res = await askGate(GATE, HERDR, f.deps);
    expect(res.ok).toBe(true);
    expect("preAnswer" in f.asks[0]!).toBe(false);
    expect(f.asks[0]!.meta).toEqual({ reach: "worktree", headCommit: "abc123" });
  });

  test("a board-only kind never carries a preAnswer, so it asks instead of being refused", async () => {
    for (const kind of ["review-post", "respond-plan", "respond-post"]) {
      const f = fake(QUIET);
      const res = await askGate({ ...GATE, kind }, HERDR, f.deps);
      expect(res.ok, kind).toBe(true);
      expect("preAnswer" in f.asks[0]!, kind).toBe(false);
      expect(f.log.some((l) => l.startsWith("decision record")), kind).toBe(false);
    }
  });

  test("a review pipeline always asks", async () => {
    const f = fake({ ...QUIET, pipeline: "review" });
    await askGate(GATE, HERDR, f.deps);
    expect("preAnswer" in f.asks[0]!).toBe(false);
  });

  test("a daemon that did not pre-answer leaves the gate open as usual", async () => {
    const f = fake({ ...QUIET, askData: { presentation: "wait" } });
    const res = await askGate(GATE, HERDR, f.deps);
    expect(f.asks[0]!.preAnswer).toBeDefined();
    expect(body(res).paneAction).toBe("wait");
    expect(f.log).toContain("field set waiting-gate g1 --stage s");
    expect(f.log.some((l) => l.startsWith("decision record"))).toBe(false);
  });

  test("a failed run decision after a pre-answer returns runErrors", async () => {
    const f = fake({ ...QUIET, ...preAnswered("mode:quiet"), failWrite: (l) => (l.startsWith("decision record") ? "disk full" : undefined) });
    const res = await askGate(GATE, HERDR, f.deps);
    expect(res.ok).toBe(true);
    expect(body(res)).toMatchObject({ paneAction: "answered", status: "answered", runErrors: ["disk full"] });
    expect(f.log.filter((l) => l.startsWith("decision record"))).toHaveLength(2);
  });

  test("a run decision that fails once after a pre-answer is retried and reports no runErrors", async () => {
    let failures = 0;
    const f = fake({
      ...QUIET, ...preAnswered("mode:quiet"),
      failWrite: (l) => (l.startsWith("decision record") && failures++ === 0 ? "disk full" : undefined),
    });
    const res = await askGate(GATE, HERDR, f.deps);
    expect(f.log.filter((l) => l.startsWith("decision record"))).toHaveLength(2);
    expect(body(res).runErrors).toBeUndefined();
    expect(body(res)).toMatchObject({ paneAction: "answered", status: "answered", decidedBy: "mode:quiet" });
  });

  describe("a pending control", () => {
    const control = (key: string, value: string): Field => ({ key, value, at: 2 });

    test("a paused run asks", async () => {
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, control("hold", "paused from the console")], ...preAnswered("mode:quiet") });
      const res = await askGate(GATE, HERDR, f.deps);
      expect("preAnswer" in f.asks[0]!).toBe(false);
      expect(body(res).paneAction).not.toBe("answered");
      expect(f.log.some((l) => l.startsWith("decision record"))).toBe(false);
    });

    test("a pending redo asks", async () => {
      const redo = JSON.stringify({ gate: "g0", to: "plan", note: "tighten the plan", headCommit: "abc123", by: "console", at: 1 });
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, control("redo", redo)], ...preAnswered("mode:quiet") });
      const res = await askGate(GATE, HERDR, f.deps);
      expect("preAnswer" in f.asks[0]!).toBe(false);
      expect(body(res).paneAction).not.toBe("answered");
    });

    test("a malformed redo field still answers", async () => {
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, control("redo", '{"to":"plan"}')], ...preAnswered("mode:quiet") });
      const res = await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.preAnswer).toEqual({ answers: { q1: "yes" }, by: "mode:quiet" });
      expect(body(res).paneAction).toBe("answered");
    });

    test("a stale hold does not stop mode answers", async () => {
      const stale = { key: "hold", value: "paused from the console", at: 0 };
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, stale], stages: ["plan", "implement"], currentStage: "implement", ...preAnswered("mode:quiet") });
      const res = await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.preAnswer).toEqual({ answers: { q1: "yes" }, by: "mode:quiet" });
      expect(body(res).paneAction).toBe("answered");
    });

    test("a hold from the current attempt still asks", async () => {
      const fresh = { key: "hold", value: "paused from the console", at: 1 };
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, fresh], stages: ["plan", "implement"], currentStage: "implement", ...preAnswered("mode:quiet") });
      await askGate(GATE, HERDR, f.deps);
      expect("preAnswer" in f.asks[0]!).toBe(false);
    });

    test("a paused run's gate carries the digest", async () => {
      const decisions = [
        { contract: "gate@1", scope: "plan", selection: JSON.stringify({ tier: "direct-tdd" }), decided_by: "mode:quiet", decided_at: 6 },
        { contract: "gate@1", scope: "hold:implement:1", selection: JSON.stringify({ reason: "paused from the console" }), decided_by: "console", decided_at: 8 },
      ];
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, control("hold", "paused from the console")], decisions });
      await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.context).toStartWith("Decided without you since your last answer:\n- plan: tier=direct-tdd");
    });

    test("a cleared hold still answers", async () => {
      const f = fake({ gateMode: { mode: "quiet" }, fields: [WT, control("hold", "-")], ...preAnswered("mode:quiet") });
      const res = await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.preAnswer).toEqual({ answers: { q1: "yes" }, by: "mode:quiet" });
      expect(body(res).paneAction).toBe("answered");
    });
  });

  describe("the herd room line", () => {
    const PLAN = { ...GATE, kind: "plan", questions: [q("tier", [{ value: "direct-tdd", label: "direct-tdd", recommended: true }, { value: "superpowers", label: "Superpowers" }])] };
    const tierAnswered = { askData: { preAnswered: true, row: row({ answer: { answers: { tier: "direct-tdd" }, by: "mode:quiet", answeredAt: 2000 } }) } };
    const HERD = { ...HERDR, HERD_ROOM: "herd-x" } as NodeJS.ProcessEnv;

    test("a herd worker's answered gate posts one room line", async () => {
      const f = fake({ ...QUIET, ...tierAnswered });
      const res = await askGate(PLAN, HERD, f.deps);
      expect(f.lines).toEqual([{ room: "herd-x", body: "quiet mode decided plan: tier=direct-tdd" }]);
      expect(f.log.indexOf("herd line")).toBeGreaterThan(f.log.findLastIndex((l) => l.startsWith("decision record")));
      expect(body(res).herdLineError).toBeUndefined();
    });

    test("no HERD_ROOM posts nothing", async () => {
      const f = fake({ ...QUIET, ...tierAnswered });
      const res = await askGate(PLAN, HERDR, f.deps);
      expect(f.lines).toEqual([]);
      expect(body(res).paneAction).toBe("answered");
    });

    test("a failed room line keeps the answer", async () => {
      const f = fake({ ...QUIET, ...tierAnswered, herdLine: "not signed in" });
      const res = await askGate(PLAN, HERD, f.deps);
      expect(body(res)).toMatchObject({ paneAction: "answered", status: "answered", herdLineError: "not signed in" });
      expect(body(res).runErrors).toBeUndefined();
    });

    test("an asking gate posts nothing", async () => {
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT] });
      await askGate(PLAN, HERD, f.deps);
      expect(f.lines).toEqual([]);
    });
  });

  test("a blank needsOperator is refused before anything opens, on gate_ask and gate_open", async () => {
    for (const blank of ["", "   "]) {
      const asked = fake(QUIET);
      const res = await askGate({ ...GATE, needsOperator: blank }, HERDR, asked.deps);
      expect(res.error).toBe('"needsOperator" must be a non-empty reason');
      expect(asked.log).toEqual([]);
      const opened = fake(QUIET);
      const source = { questions: [{ id: "q1", multi: false, options: ["go (Recommended)", "stop"] }] };
      const res2 = await tool("gate_open", opened.deps).handler({ kind: "ci:ship:1", source, reach: "worktree", needsOperator: blank, ...RUN }, HERDR);
      expect(res2.error).toBe('"needsOperator" must be a non-empty reason');
      expect(opened.log).toEqual([]);
    }
  });

  test("with no caller context, the reason and digest reach formContext only, never the stored context", async () => {
    const decisions: DecisionRow[] = [{ contract: "gate@1", scope: "a", selection: '{"q1":"yes"}', decided_by: "mode:quiet", decided_at: 6 }];
    const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions });
    const { context: _, ...noContext } = GATE;
    const res = await askGate({ ...noContext, needsOperator: "a product call" }, HERDR, f.deps);
    expect("context" in f.asks[0]!).toBe(false);
    expect(body(res).formContext).toBe("Needs you: a product call\n\nDecided without you since your last answer:\n- a: q1=yes");
  });

  describe("digest", () => {
    const dec = (scope: string, by: string, at: number, contract = "gate@1"): DecisionRow =>
      ({ contract, scope, selection: '{"q1":"yes"}', decided_by: by, decided_at: at });
    const DIGEST_HEAD = "Decided without you since your last answer:";
    const ASKS = { ...GATE, needsOperator: "a product call" };

    test("asking gate shows decisions since the last human answer", async () => {
      const decisions = [dec("old", "mode:quiet", 1), dec("human", "pane", 5), dec("a", "mode:quiet", 6), dec("b", "mode:quiet", 7)];
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions });
      const res = await askGate(GATE, HERDR, f.deps);
      const ctx = f.asks[0]!.context as string;
      expect(ctx).toBe(`${DIGEST_HEAD}\n- a: q1=yes\n- b: q1=yes\n\nctx`);
      expect(ctx).not.toContain("- old:");
      expect(body(res).formContext).toBe(ctx);
    });

    test("Needs you comes first, then the digest, then the context", async () => {
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions: [dec("a", "mode:quiet", 6)] });
      await askGate(ASKS, HERDR, f.deps);
      expect(f.asks[0]!.context).toBe(`Needs you: a product call\n\n${DIGEST_HEAD}\n- a: q1=yes\n\nctx`);
    });

    test("a later execution-strategy decision does not hide them", async () => {
      const decisions = [dec("a", "mode:quiet", 6), dec("strategy", "pane", 9, "execution-strategy@1")];
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions });
      await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.context).toContain("- a: q1=yes");
    });

    test("no mode decisions leaves context unchanged", async () => {
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions: [dec("human", "pane", 5)] });
      const res = await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.context).toBe("ctx");
      expect(body(res).formContext).toBe("ctx");
    });

    test("an auto-answered gate carries no digest", async () => {
      const f = fake({ ...QUIET, ...preAnswered("mode:quiet"), decisions: [dec("a", "mode:quiet", 6)] });
      await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.context).toBe("ctx");
    });

    test("a shadow open is an asking gate and gets the digest", async () => {
      const f = fake({ gateMode: { mode: "quiet", shadow: true }, fields: [WT], decisions: [dec("a", "mode:quiet", 6)] });
      await askGate(GATE, HERDR, f.deps);
      expect(f.asks[0]!.context).toStartWith(DIGEST_HEAD);
    });

    test("a passed formContext carries the digest", async () => {
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions: [dec("a", "mode:quiet", 6)] });
      const res = await askGate(GATE, HERDR, f.deps, { formContext: "pane prose" });
      expect(body(res).formContext).toBe(`${DIGEST_HEAD}\n- a: q1=yes\n\npane prose`);
    });

    test("a structured stored context stays unprefixed while formContext carries the digest", async () => {
      const structured = JSON.stringify({ schema: "gate-ctx@1", title: "t" });
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions: [dec("a", "mode:quiet", 6)] });
      const res = await askGate({ ...GATE, context: structured }, HERDR, f.deps, { formContext: "pane prose" });
      expect(f.asks[0]!.context).toBe(structured);
      expect(body(res).formContext).toBe(`${DIGEST_HEAD}\n- a: q1=yes\n\npane prose`);
    });

    test("a structured context carries the digest and the needsOperator reason in meta for the board", async () => {
      const structured = JSON.stringify({ schema: "gate-ctx@1", title: "t" });
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions: [dec("a", "mode:quiet", 6)] });
      await askGate({ ...GATE, context: structured, needsOperator: "a product call" }, HERDR, f.deps, { formContext: "pane prose" });
      expect(f.asks[0]!.context).toBe(structured);
      expect(f.asks[0]!.meta).toEqual({
        reach: "worktree", headCommit: "abc123", digest: `${DIGEST_HEAD}\n- a: q1=yes`, needsOperator: "a product call",
      });
    });

    test("a plain-text context keeps its prefix and adds nothing to meta", async () => {
      const f = fake({ gateMode: { mode: "chatty" }, fields: [WT], decisions: [dec("a", "mode:quiet", 6)] });
      await askGate(ASKS, HERDR, f.deps);
      expect(f.asks[0]!.meta).toEqual({ reach: "worktree", headCommit: "abc123" });
    });
  });

  describe("gate_open", () => {
    const SOURCE = { questions: [{ id: "q1", multi: false, options: ["go (Recommended)", "stop"] }] };

    test("gate_open forwards reach and needsOperator", async () => {
      const answered = fake({ ...QUIET, ...preAnswered("mode:quiet") });
      const res = await tool("gate_open", answered.deps).handler({ kind: "ci:ship:1", source: SOURCE, reach: "worktree", ...RUN }, HERDR);
      expect(answered.asks[0]!.preAnswer).toEqual({ answers: { q1: "go (Recommended)" }, by: "mode:quiet" });
      expect(body(res).paneAction).toBe("answered");

      const flagged = fake(QUIET);
      const asked = await tool("gate_open", flagged.deps).handler(
        { kind: "ci:ship:1", source: SOURCE, reach: "worktree", needsOperator: "a product call", ...RUN }, HERDR,
      );
      expect("preAnswer" in flagged.asks[0]!).toBe(false);
      expect(body(asked).formContext).toStartWith("Needs you: a product call");
    });

    test("gate_open refuses an invalid reach before anything opens", async () => {
      const f = fake(QUIET);
      const res = await tool("gate_open", f.deps).handler({ kind: "ci:ship:1", source: SOURCE, reach: "world", ...RUN }, HERDR);
      expect(res.error).toBe('"reach" must be one of worktree, draft, teammates, public');
      expect(f.log).toEqual([]);
    });
  });
});

describe("postHerdLine", () => {
  const ROOM = { HERD_ROOM: "herd-1" } as NodeJS.ProcessEnv;

  test("no room gives null and makes no calls", async () => {
    const calls: string[] = [];
    const r = await postHerdLine({} as NodeJS.ProcessEnv, "line", {
      handle: async () => { calls.push("handle"); return { handle: "w1" }; },
      post: async () => { calls.push("post"); return { ok: true }; },
    });
    expect(r).toBeNull();
    expect(calls).toEqual([]);
  });

  test("a handle error is returned as is", async () => {
    let posted = false;
    const r = await postHerdLine(ROOM, "line", {
      handle: async () => ({ error: "not signed in to chat" }),
      post: async () => { posted = true; return { ok: true }; },
    });
    expect(r).toBe("not signed in to chat");
    expect(posted).toBe(false);
  });

  test("a thrown post becomes a string", async () => {
    const r = await postHerdLine(ROOM, "line", {
      handle: async () => ({ handle: "w1" }),
      post: async () => { throw new Error("socket closed"); },
    });
    expect(r).toBe("socket closed");
  });
});
