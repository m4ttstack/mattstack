/**
 * `rt settings get` prints a payload: the value alone on stdout, every note
 * on stderr. `list` and `explain` print for a person on stdout, and under
 * --json keep stdout to the one envelope rt_verb parses.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { settingsExplain, settingsGet, settingsList } from "../settings-keys.ts";
import { setSetting, setSettingsNoticeSink } from "../../lib/settings/write.ts";
import { closeStateDb, setKvValue } from "../../lib/state/index.ts";
import * as out from "../../lib/ui/out.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { getSetting, setSettingsWarnSink } from "../../lib/settings/resolve.ts";
import { seedOrg } from "../../packages/rt-client/test/org-fixture.ts";
import { fakeHead, HASH_1, SHA_A, writeTrustCopy, writeTrustRecord } from "../../packages/rt-client/test/trust-fixture.ts";
import { createHash } from "crypto";

const CODE_TS = "export default function (): string | null {\n  return null;\n}\n";
const CODE_JS = `// source-sha256: ${createHash("sha256").update(CODE_TS).digest("hex")}\n"use strict";\nexports.default = function () { return null; };\n`;

/** A signed org whose widgets team holds board.code.ready, served from the tree or held. */
function signedTeamCode(home: string, serve: "tree" | "held"): void {
  seedOrg({ org: "acme", layout: 6, username: "dev1", roster: [{ username: "dev1", teams: ["widgets"] }], teams: { widgets: {} } });
  fakeHead("acme", SHA_A);
  const dir = join(home, ".mattstack", "orgs", "acme", "mattstack", "teams", "widgets", "code");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "board.code.ready.ts"), CODE_TS);
  writeFileSync(join(dir, "board.code.ready.js"), CODE_JS);
  const rel = "mattstack/teams/widgets/code/board.code.ready";
  writeTrustCopy("acme", "team:widgets", HASH_1, { [`${rel}.ts`]: CODE_TS, [`${rel}.js`]: CODE_JS });
  writeTrustRecord("acme", {
    serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": serve === "tree" ? { mode: "tree", head: SHA_A } : { mode: "held" } },
    scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
  });
}

describe("rt settings get / list / explain", () => {
  const origHome = process.env.HOME;
  let home: string;
  let cap: ReturnType<typeof captureOut>;
  let exits: number[];
  const origExit = process.exit;
  let restoreSink: () => void;

  beforeEach(() => {
    const previousSink = setSettingsNoticeSink(() => {});
    restoreSink = () => void setSettingsNoticeSink(previousSink);
    home = realpathSync(mkdtempSync(join(tmpdir(), "rt-settings-get-")));
    process.env.HOME = home;
    closeStateDb();
    exits = [];
    (process as any).exit = (code?: number) => { exits.push(code ?? 0); throw new Error(`__exit_${code}`); };
    cap = captureOut();
    out.__test__.setHuman(() => false);
  });

  afterEach(() => {
    restoreSink();
    cap.restore();
    (process as any).exit = origExit;
    process.env.HOME = origHome;
    closeStateDb();
    rmSync(home, { recursive: true, force: true });
  });

  test("a code key with no team code says the board falls back to its old settings", async () => {
    await settingsGet(["board.code.ready", "--json"]);
    expect(JSON.parse(cap.stdout())).toEqual({ ok: true, key: "board.code.ready", state: "none", team: null, source: null });
    await settingsGet(["board.code.ready"]);
    expect(cap.stderr()).toContain("no team code: the board falls back to its old settings");
  });

  test("a code key on an unsigned org says team code does not run, and prints no source", async () => {
    seedOrg({ org: "acme", layout: 5, username: "dev1", roster: [{ username: "dev1", teams: ["widgets"] }], teams: { widgets: {} } });
    const rel = join(home, ".mattstack", "orgs", "acme", "mattstack", "teams", "widgets", "code");
    mkdirSync(rel, { recursive: true });
    writeFileSync(join(rel, "board.code.ready.ts"), "export default function () { return null; }\n");
    await settingsGet(["board.code.ready"]);
    expect(cap.stdout()).toBe("");
    expect(cap.stderr()).toContain("board.code.ready:");
    expect(cap.stderr()).toContain("not signed");
  });

  test("a code key with team code prints the source as the payload and the state on stderr", async () => {
    signedTeamCode(home, "tree");
    await settingsGet(["board.code.ready"]);
    expect(cap.stdout()).toBe(CODE_TS);
    expect(cap.stderr()).toContain("team code from widgets");
  });

  test("a held code key says the board falls back to its old settings", async () => {
    signedTeamCode(home, "held");
    await settingsGet(["board.code.ready"]);
    expect(cap.stdout()).toBe("");
    expect(cap.stderr()).toContain("held");
    expect(cap.stderr()).toContain("the board falls back to its old settings");
  });

  test("explain of a code key shows its state and points at get for the source", async () => {
    signedTeamCode(home, "tree");
    await settingsExplain(["board.code.ready"]);
    expect(cap.stdout()).toContain("team code from widgets");
    expect(cap.stdout()).not.toContain("not set");
    expect(cap.stderr()).toContain("rt settings get board.code.ready");
  });

  test("explain --json of a code key carries its state", async () => {
    signedTeamCode(home, "tree");
    await settingsExplain(["board.code.ready", "--json"]);
    expect(JSON.parse(cap.stdout())).toEqual({ ok: true, key: "board.code.ready", state: "ok", team: "widgets", rows: [], currentStore: null });
    expect(cap.stderr()).toBe("");
  });

  test("an unset key prints no value on stdout", async () => {
    await settingsGet(["chat.push.target"]);
    expect(cap.stdout()).toBe("");
    expect(cap.stderr()).toContain("not set anywhere");
  });

  test("a renamed key's old name answers with its heir and one warn line", async () => {
    await settingsGet(["chat.slackSupport.persona", "--json"]);
    const env = JSON.parse(cap.stdout());
    expect(env.key).toBe("chat.slackSupport.persona");
    expect(env.deprecated).toEqual({ use: "agent.persona" });
    expect(env.value).toEqual({ name: "Maude", emoji: "🤖" });
    const lines = cap.stderr().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("chat.slackSupport.persona is now agent.persona");
  });

  test("the heir itself has no deprecated field", async () => {
    await settingsGet(["agent.persona", "--json"]);
    expect(JSON.parse(cap.stdout()).deprecated).toBeUndefined();
    expect(cap.stderr()).toBe("");
  });

  test("the value is the payload on stdout and the notes go to stderr", async () => {
    setSetting("rt.logLevel", "debug", "user");
    await settingsGet(["rt.logLevel"]);
    expect(cap.stdout()).toBe("debug\n");
    expect(cap.stderr()).toBe("rt.logLevel:\n  from your user settings\n");
  });

  test("a structured value is pretty JSON, and the source names the layer it came from", async () => {
    setSetting("rt.repoRoots", ["~/code"], "machine");
    await settingsGet(["rt.repoRoots"]);
    expect(cap.stdout()).toBe('[\n  "~/code"\n]\n');
    expect(cap.stderr()).toBe("rt.repoRoots:\n  from this Mac's settings\n");
  });

  test("the value is written raw on stdout and cleaned in the list", async () => {
    setSetting("rt.logLevel", "a\u001b[2Jb\nc", "user");
    await settingsGet(["rt.logLevel"]);
    expect(cap.stdout()).toBe("a\u001b[2Jb\nc\n");
    // `get` moved human text to stderr for the rest of the process; put it back before the human verb.
    cap.reset();
    cap.clear();
    await settingsList([]);
    // The key column is padded to the widest registered key.
    expect(cap.stdout()).toMatch(/^rt\.logLevel\s+ab c$/m);
    expect(cap.stdout()).not.toContain("\u001b");
  });

  test("an unknown key fails plainly", async () => {
    await expect(settingsGet(["rt.nope"])).rejects.toThrow("__exit_1");
    expect(cap.stdout()).toBe("");
    expect(cap.stderr()).toBe("No setting is called rt.nope\n  next: rt settings list\n");
    await expect(settingsExplain(["rt.nope"])).rejects.toThrow("__exit_1");
    expect(exits).toEqual([1, 1]);
  });

  test("get without a key says what to type", async () => {
    await expect(settingsGet([])).rejects.toThrow("__exit_1");
    expect(cap.stderr()).toBe("Name the setting to read\n  next: rt settings get <key>\n");
  });

  test("list --json keeps stdout to one JSON value when the repo has no identity", async () => {
    const repoPath = realpathSync(mkdtempSync(join(tmpdir(), "rt-settings-local-repo-")));
    try {
      execSync("git init -q", { cwd: repoPath });
      setKvValue("repo-index", "local-only", repoPath);
      await settingsList(["--repo", "local-only", "--json"]);
      expect(cap.lines()).toHaveLength(1);
      expect(JSON.parse(cap.stdout()).ok).toBe(true);
      expect(cap.stderr()).toBe("[warning] Repo settings for local-only are out of reach  its remote is not one rt can key on\n  next: rt settings explain rt.repoIdentityOverrides\n");
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });

  test("explain draws the key as a tree with one child per rung, weakest first", async () => {
    setSetting("rt.logLevel", "debug", "user");
    await settingsExplain(["rt.logLevel"]);
    const lines = cap.stdout().split("\n");
    expect(lines[0]).toBe("rt.logLevel");
    expect(lines[1]).toMatch(/^  - default\s+built-in default\s+info$/);
    expect(lines.some((l) => /^  - user\s+\S*settings\.user\.jsonc\s+debug$/.test(l))).toBe(true);
    expect(lines.some((l) => /^  - machine\s+.*not set$/.test(l))).toBe(true);
    expect(lines.findIndex((l) => l.startsWith("  - user"))).toBeLessThan(lines.findIndex((l) => l.startsWith("  - machine")));
    expect(cap.stderr()).toBe("");
  });
  describe("a store that still spells ${team:<name>}", () => {
    const NOTICE = "[warning] Your settings still use ${team:acme}  write ${org} in its place\n";

    beforeEach(() => {
      // Clears the once-per-process record of aliases already expanded.
      setSettingsWarnSink(null);
      seedOrg({ org: "acme", settings: { "board.title": "${team:acme}/title" } });
    });

    test("get names the alias on stderr", async () => {
      await settingsGet(["board.title"]);
      expect(cap.stdout()).toBe(`${join(home, ".mattstack", "orgs", "acme")}/title\n`);
      expect(cap.stderr()).toEndWith(NOTICE);
    });

    test("get of another key says nothing, even after the alias was expanded", async () => {
      getSetting("board.title");
      await settingsGet(["rt.logLevel"]);
      expect(cap.stderr()).not.toContain("${team:");
    });

    test("list names the alias", async () => {
      await settingsList([]);
      expect(cap.stderr()).toBe(NOTICE);
    });

    test("explain names the alias", async () => {
      await settingsExplain(["board.title"]);
      expect(cap.stderr()).toBe(NOTICE);
    });

    test("--json keeps stderr empty", async () => {
      await settingsGet(["board.title", "--json"]);
      await settingsList(["--json"]);
      await settingsExplain(["board.title", "--json"]);
      expect(cap.stderr()).toBe("");
    });

    test("a key whose value has no alias says nothing about it", async () => {
      await settingsExplain(["rt.logLevel"]);
      expect(cap.stderr()).toBe("");
    });
  });
});
