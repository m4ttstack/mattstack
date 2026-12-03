/**
 * `rt settings code convert` writes a team's old board ready and turn
 * settings as team code, leaves the old keys in place, and never overwrites
 * code the team already has.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pushResultFrom, runPush, settingsCodeConvert, type ConvertDeps, type PushResult } from "../settings-code.ts";
import { setSettingsNoticeSink } from "../../lib/settings/write.ts";
import { closeStateDb } from "../../lib/state/index.ts";
import * as out from "../../lib/ui/out.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { seedOrg } from "../../packages/rt-client/test/org-fixture.ts";
import { fakeHead, HASH_1, SHA_A, SHA_B, writeTrustCopy, writeTrustRecord } from "../../packages/rt-client/test/trust-fixture.ts";
import { readCode } from "../../packages/rt-client/src/settings/code.ts";
import { forgetStoreReads } from "../../packages/rt-client/src/settings/stores.ts";

const ROLES = { owners: ["boss"], admins: [], teams: { widgets: { owners: ["dev2"] } } };
const OLD = {
  "board.ready": { signals: ["label"] },
  "board.readyActions": [{ kind: "label", names: ["Ready"] }],
  "board.turn": { reviewer: [] },
};
const OTHER = { "rt.notify.usageLimits": { thresholds: [80], accounts: {} } };
const KEPT_TS = "export default function (): string | null {\n  return 'kept';\n}\n";
const KEPT_JS = `// source-sha256: ${createHash("sha256").update(KEPT_TS).digest("hex")}\n"use strict";\nexports.default = function () { return 'kept'; };\n`;

let home: string;
let cap: ReturnType<typeof captureOut>;
let exits: number[];
let printed: string[];
let pushes: string[];
const origHome = process.env.HOME;
const origExit = process.exit;
let restoreSink: () => void;

const codeDir = () => join(home, ".mattstack", "orgs", "acme", "mattstack", "teams", "widgets", "code");
const teamStore = () => join(home, ".mattstack", "orgs", "acme", "mattstack", "teams", "widgets", "settings.team.jsonc");

function world(o: { layout?: number; username?: string; team?: Record<string, unknown> } = {}): void {
  const layout = o.layout ?? 6;
  seedOrg({ org: "acme", layout, username: o.username ?? "dev2", roles: ROLES, roster: [{ username: o.username ?? "dev2", teams: ["widgets"] }], teams: { widgets: o.team ?? { ...OLD, ...OTHER } } });
  fakeHead("acme", SHA_A);
  if (layout < 6) return;
  writeTrustRecord("acme", {
    serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_A } },
    scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
  });
  signedCopy({});
}

/** A push signs what the clone holds, so the team's signed copy becomes the clone's code. */
function publishClone(): void {
  const code: Record<string, [string, string]> = {};
  const dir = codeDir();
  if (existsSync(dir))
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const key = name.slice(0, -3);
      code[key] = [readFileSync(join(dir, name), "utf8"), readFileSync(join(dir, `${key}.js`), "utf8")];
    }
  signedCopy(code);
}

/** The team's signed copy, which a tree-served team's code is read from; `code` maps a key to its .ts and .js. */
function signedCopy(code: Record<string, [string, string]>): void {
  const files: Record<string, string> = { "mattstack/teams/widgets/settings.team.jsonc": "{}\n" };
  for (const [key, [ts, js]] of Object.entries(code)) {
    files[`mattstack/teams/widgets/code/${key}.ts`] = ts;
    files[`mattstack/teams/widgets/code/${key}.js`] = js;
  }
  writeTrustCopy("acme", "team:widgets", HASH_1, files);
}

function deps(push: PushResult = { pushed: true, committed: true }): ConvertDeps {
  return {
    push: async (org) => {
      pushes.push(org);
      if (push.pushed) publishClone();
      return push;
    },
    print: (s) => printed.push(s),
  };
}

async function run(args: string[], d: ConvertDeps = deps()): Promise<void> {
  try {
    await settingsCodeConvert(args, {}, d);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith("__exit_")) throw err;
  }
}

const codeFiles = () => (existsSync(codeDir()) ? require("fs").readdirSync(codeDir()).sort() : []);

beforeEach(() => {
  const previousSink = setSettingsNoticeSink(() => {});
  restoreSink = () => void setSettingsNoticeSink(previousSink);
  home = realpathSync(mkdtempSync(join(tmpdir(), "rt-settings-code-")));
  process.env.HOME = home;
  forgetStoreReads();
  closeStateDb();
  exits = [];
  printed = [];
  pushes = [];
  process.exitCode = 0;
  (process as any).exit = (code?: number) => {
    exits.push(code ?? 0);
    throw new Error(`__exit_${code}`);
  };
  cap = captureOut();
  out.__test__.setHuman(() => false);
});

afterEach(() => {
  restoreSink();
  cap.restore();
  (process as any).exit = origExit;
  process.exitCode = 0;
  process.env.HOME = origHome;
  forgetStoreReads();
  closeStateDb();
  rmSync(home, { recursive: true, force: true });
});

describe("rt settings code convert", () => {
  test("refuses a member, writing nothing and pushing nothing", async () => {
    world({ username: "dev1" });
    await run([]);
    expect(exits).toEqual([2]);
    expect(cap.stderr()).toContain("dev2");
    expect(codeFiles()).toEqual([]);
    expect(pushes).toEqual([]);
  });

  test("refuses on an unsigned org as a refusal, not a failure", async () => {
    world({ layout: 5 });
    await run([]);
    expect(exits).toEqual([2]);
    expect(cap.stderr()).toMatch(/^\[refused\] .*signed org data/);
    expect(codeFiles()).toEqual([]);
  });

  test("a --json role refusal prints one envelope through print, the same shape as every other envelope", async () => {
    world({ username: "dev1" });
    await run(["--json"]);
    expect(exits).toEqual([2]);
    expect(printed).toHaveLength(1);
    const body = JSON.parse(printed[0]!);
    expect(body).toMatchObject({ contract: 1, error: { code: "refused-role" } });
    expect(typeof body.at).toBe("string");
    expect(body.error.message).toContain("dev2");
    expect("ok" in body).toBe(false);
    expect(cap.stdout()).toBe("");
  });

  test("a --json unsigned refusal prints the same shape", async () => {
    world({ layout: 5 });
    await run(["--json"]);
    expect(exits).toEqual([2]);
    expect(printed.map((p) => JSON.parse(p))).toMatchObject([{ contract: 1, error: { code: "refused-unsigned" } }]);
  });

  test("a bare --team is refused, not read as the active team", async () => {
    world();
    await run(["--team"]);
    expect(exits).toEqual([2]);
    expect(codeFiles()).toEqual([]);
  });

  test("writes the changed keys as team code, keeps the old keys, and pushes", async () => {
    world();
    const storeBefore = readFileSync(teamStore(), "utf8");
    await run([]);
    expect(exits).toEqual([]);
    expect(process.exitCode).toBe(0);
    // board.turn's author list is the default, so no authorTurn file.
    expect(codeFiles()).toEqual([
      "board.code.ready.js",
      "board.code.ready.ts",
      "board.code.reviewerTurn.js",
      "board.code.reviewerTurn.ts",
    ]);
    forgetStoreReads();
    for (const key of ["board.code.ready", "board.code.reviewerTurn"]) expect(readCode(key).kind).toBe("ok");
    expect(readCode("board.code.authorTurn").kind).toBe("none");
    expect(readFileSync(teamStore(), "utf8")).toBe(storeBefore);
    expect(pushes).toEqual(["acme"]);
    const text = cap.stdout();
    expect(text).toContain("Wrote board.code.ready  from board.ready and board.readyActions");
    expect(text).toContain("board.code.authorTurn needs no code  board.turn works as the built-in function");
    expect(text).toContain("Wrote board.code.reviewerTurn  from board.turn");
    expect(text).not.toContain("older");
  });

  test("a key that already has team code is skipped and reported, its files untouched", async () => {
    world();
    mkdirSync(codeDir(), { recursive: true });
    writeFileSync(join(codeDir(), "board.code.ready.ts"), KEPT_TS);
    writeFileSync(join(codeDir(), "board.code.ready.js"), KEPT_JS);
    signedCopy({ "board.code.ready": [KEPT_TS, KEPT_JS] });
    await run([]);
    expect(readFileSync(join(codeDir(), "board.code.ready.ts"), "utf8")).toBe(KEPT_TS);
    expect(readFileSync(join(codeDir(), "board.code.ready.js"), "utf8")).toBe(KEPT_JS);
    expect(existsSync(join(codeDir(), "board.code.reviewerTurn.ts"))).toBe(true);
    expect(cap.stdout()).toMatch(/board\.code\.ready\b.*already has team code/);
  });

  test("code on this Mac that is not pushed yet is skipped, never replaced", async () => {
    world();
    // HEAD moved past the tree grant, so the board reads the accepted copy,
    // which has no code; the clone holds a saved pair that is not pushed.
    writeTrustCopy("acme", "team:widgets", HASH_1, {});
    writeTrustRecord("acme", {
      serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_B } },
      scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
    });
    mkdirSync(codeDir(), { recursive: true });
    writeFileSync(join(codeDir(), "board.code.ready.ts"), KEPT_TS);
    writeFileSync(join(codeDir(), "board.code.ready.js"), KEPT_JS);
    forgetStoreReads();
    await run(["--json"]);
    expect(readFileSync(join(codeDir(), "board.code.ready.ts"), "utf8")).toBe(KEPT_TS);
    expect(readFileSync(join(codeDir(), "board.code.ready.js"), "utf8")).toBe(KEPT_JS);
    const body = JSON.parse(printed[0]!);
    expect(body.keys[0]).toEqual({ key: "board.code.ready", from: ["board.ready", "board.readyActions"], outcome: "skipped", state: "unpushed" });
  });

  test("ready with the default rule but non-default actions gets a file, from both old keys", async () => {
    world({ team: { "board.readyActions": [{ kind: "clearDraft" }, { kind: "slack" }], "board.turn": {}, ...OTHER } });
    await run(["--json"]);
    expect(codeFiles()).toEqual(["board.code.ready.js", "board.code.ready.ts"]);
    const body = JSON.parse(printed[0]!);
    expect(body.keys[0]).toEqual({ key: "board.code.ready", from: ["board.ready", "board.readyActions"], outcome: "written" });
  });

  test("a default ready rule and plan say both old keys work as the built-in function", async () => {
    world({ team: { "board.ready": { signals: ["slackPost"] }, "board.turn": { reviewer: [] }, ...OTHER } });
    await run([]);
    expect(cap.stdout()).toContain("board.code.ready needs no code  board.ready and board.readyActions work as the built-in function");
    expect(cap.stdout()).toContain("board.code.authorTurn needs no code  board.turn works as the built-in function");
  });

  test("a team whose old values are all defaults gets no file and no push", async () => {
    world({ team: { "board.ready": { signals: ["slackPost"] }, "board.turn": {}, ...OTHER } });
    await run([]);
    expect(codeFiles()).toEqual([]);
    expect(pushes).toEqual([]);
    expect(cap.stdout()).toContain("Nothing to convert");
  });

  test("--json prints one envelope naming each key's outcome", async () => {
    world();
    mkdirSync(codeDir(), { recursive: true });
    writeFileSync(join(codeDir(), "board.code.ready.ts"), KEPT_TS);
    writeFileSync(join(codeDir(), "board.code.ready.js"), KEPT_JS);
    signedCopy({ "board.code.ready": [KEPT_TS, KEPT_JS] });
    await run(["--json", "--team", "widgets"]);
    expect(printed).toHaveLength(1);
    const body = JSON.parse(printed[0]!);
    expect(body).toMatchObject({
      team: "widgets",
      keys: [
        { key: "board.code.ready", from: ["board.ready", "board.readyActions"], outcome: "skipped", state: "ok" },
        { key: "board.code.authorTurn", from: ["board.turn"], outcome: "default" },
        { key: "board.code.reviewerTurn", from: ["board.turn"], outcome: "written" },
      ],
      push: { pushed: true, committed: true },
    });
    expect(cap.stdout()).toBe("");
  });

  test("a failed push keeps the files, says how to push, and exits 1", async () => {
    world();
    await run([], deps({ pushed: false, code: "daemon-unreachable", error: "The rt daemon is not running" }));
    expect(existsSync(join(codeDir(), "board.code.ready.ts"))).toBe(true);
    expect(process.exitCode).toBe(1);
    expect(cap.stdout() + cap.stderr()).toContain("rt team push");
  });

  test("a bad team name is refused", async () => {
    world();
    await run(["--team", "../org"]);
    expect(exits).toEqual([2]);
    expect(codeFiles()).toEqual([]);
  });
});

describe("pushResultFrom", () => {
  test("a pushed envelope reads pushed", () => {
    expect(pushResultFrom(0, JSON.stringify({ contract: 1, at: "x", slug: "acme", committed: true, pushed: true, error: null, skipped: null }))).toEqual({ pushed: true, committed: true });
  });

  test("a refused or failed push keeps rt team push's own words and code", () => {
    const failed = JSON.stringify({ contract: 1, at: "x", error: { code: "team-push-skipped", message: "Your copy of the acme org has changes that clash with origin, so rt is not pushing until they are sorted out" } });
    expect(pushResultFrom(2, failed)).toEqual({ pushed: false, code: "team-push-skipped", error: "Your copy of the acme org has changes that clash with origin, so rt is not pushing until they are sorted out" });
  });

  test("output that is not an envelope reads as a failed push", () => {
    expect(pushResultFrom(1, "")).toEqual({ pushed: false, code: "team-push-failed", error: "rt team push did not answer" });
  });
});

describe("what the command adds to the rt binary", () => {
  test("its bundle carries no TypeScript compiler and no lib texts", async () => {
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "..", "settings-code.ts")], target: "bun" });
    expect(built.success).toBe(true);
    const text = await built.outputs[0]!.text();
    expect(text).not.toContain("transpileModule");
    expect(text).not.toContain("LIB_FILES");
  }, 60_000);
});

describe("runPush", () => {
  test("a push that runs past its time is stopped and reads as not pushed", async () => {
    const started = Date.now();
    const result = await runPush([process.execPath, "-e", "await Bun.sleep(10000)"], 200);
    expect(result).toEqual({ pushed: false, code: "team-push-timeout", error: "rt team push did not finish in time" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("a child that ignores SIGTERM is killed after a short grace, and the push reads as timed out", async () => {
    const started = Date.now();
    const stubborn = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
    const result = await runPush([process.execPath, "-e", stubborn], 200);
    expect(result).toEqual({ pushed: false, code: "team-push-timeout", error: "rt team push did not finish in time" });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 10_000);

  test("a push whose own process has answered is read even while a process it left behind holds the output open", async () => {
    const line = JSON.stringify({ contract: 1, at: "x", pushed: true, committed: true });
    const started = Date.now();
    // The background sleep inherits stdout, so the pipe stays open after sh exits.
    const result = await runPush(["/bin/sh", "-c", `sleep 4 & printf '%s\\n' '${line}'`], 10_000);
    expect(result).toEqual({ pushed: true, committed: true });
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 10_000);

  test("a child that answers is parsed", async () => {
    const line = JSON.stringify({ contract: 1, at: "x", pushed: true, committed: false });
    expect(await runPush([process.execPath, "-e", `console.log(${JSON.stringify(line)})`], 10_000)).toEqual({ pushed: true, committed: false });
  });
});
