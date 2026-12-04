import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { seedOrg } from "../../../test/org-fixture.ts";
import { codeFileRel, codeWriteRefusal, readCode, removeCode, teamBoardSettings, unpublishedCode, writeCode } from "../code.ts";
import { orgDir, teamLocalPath } from "../paths.ts";
import { getDef } from "../registry-machinery.ts";
import { forgetStoreReads } from "../stores.ts";
import { refuseSharedWrites, setSetting, setSettingsNoticeSink, unsetSetting } from "../write.ts";

const KEY = "board.code.ready";
const ROLES = { owners: ["boss"], admins: [], teams: { widgets: { owners: ["dev2"] } } };
const TS = "export default function (mr: CodeMR): string | null {\n  return null;\n}\n";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const jsFor = (ts: string) => `// source-sha256: ${sha(ts)}\n"use strict";\nexports.default = function () { return null; };\n`;

let home: string;
let prior: string | undefined;

beforeEach(() => {
  prior = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "rt-code-settings-")));
  process.env.HOME = home;
  forgetStoreReads();
});

afterEach(() => {
  process.env.HOME = prior;
  forgetStoreReads();
  rmSync(home, { recursive: true, force: true });
});

function world(username = "dev2"): void {
  seedOrg({ org: "acme", layout: 5, username, roles: ROLES, roster: [{ username, teams: ["widgets"] }], teams: { widgets: {} } });
}

function cloneFile(rel: string, text: string): void {
  const path = join(orgDir("acme"), rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function git(...args: string[]): void {
  const run = spawnSync("git", ["-C", orgDir("acme"), ...args], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
}

/** Makes the clone a git repo with everything in it committed, so HEAD holds what the clone holds now. */
function commitAll(): void {
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "seed", "--allow-empty");
}

describe("the code setting type", () => {
  test("the three board keys are team-only code entries with no default", () => {
    for (const [key, returns] of [
      ["board.code.ready", "ReadyConfig"],
      ["board.code.authorTurn", "AuthorReason | null"],
      ["board.code.reviewerTurn", "ReviewerReason | null"],
    ] as const) {
      const def = getDef(key)!;
      expect(def).toMatchObject({ type: "code", scopes: ["team"], merge: "replace", code: { host: "board", params: ["CodeMR", "CodeCtx"], returns } });
      expect("default" in def).toBe(false);
      expect(def.defaultNote).toBe("The board's built-in function.");
    }
  });

  test("codeFileRel names the team's code folder and refuses a bad team or a non-code key", () => {
    expect(codeFileRel("widgets", KEY, "ts")).toBe("mattstack/teams/widgets/code/board.code.ready.ts");
    expect(codeFileRel("widgets", KEY, "js")).toBe("mattstack/teams/widgets/code/board.code.ready.js");
    expect(() => codeFileRel("../org", KEY, "ts")).toThrow();
    expect(() => codeFileRel("widgets", "board.title", "ts")).toThrow();
  });
});

describe("readCode", () => {
  test("reads the clone's pair, a save not pushed yet included", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
  });

  test("no files read none", () => {
    world();
    cloneFile("mattstack/teams/widgets/settings.team.jsonc", "{}\n");
    expect(readCode(KEY)).toEqual({ kind: "none" });
  });

  test("a missing .js reads incomplete/no-js with the .ts", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: TS, why: "no-js" });
  });

  test("a .js with no .ts reads incomplete/no-ts", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: null, why: "no-ts" });
  });

  test("a .js whose header hash differs from the .ts reads incomplete/stale", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor("export default function () { return 'old'; }\n"));
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: TS, why: "stale" });
  });

  test("a .js with no header reads incomplete/stale", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), "exports.default = function () { return null; };\n");
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: TS, why: "stale" });
  });

  test("both files with a matching header read ok, for the active team or a named one", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
    expect(readCode(KEY, { team: "widgets" })).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
  });

  test("a Mac with no org reads none", () => {
    expect(readCode(KEY)).toEqual({ kind: "none" });
  });

  test("a named org wins over the active one, with the team resolved in that org", () => {
    world();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    const betaTs = "export default function (mr: CodeMR): string | null {\n  return 'beta';\n}\n";
    seedOrg({ org: "beta", layout: 5, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], teams: { widgets: {} } });
    for (const [ext, text] of [["ts", betaTs], ["js", jsFor(betaTs)]] as const) {
      const path = join(orgDir("beta"), codeFileRel("widgets", KEY, ext));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    forgetStoreReads();
    expect(readCode(KEY)).toMatchObject({ kind: "ok", ts: TS });
    expect(readCode(KEY, { org: "beta" })).toEqual({ kind: "ok", ts: betaTs, js: jsFor(betaTs), team: "widgets" });
  });

  test("a bad team name throws", () => {
    world();
    expect(() => readCode(KEY, { team: "../org" })).toThrow();
  });
});

describe("writeCode and removeCode", () => {
  test("writeCode writes both files into the clone", () => {
    world();
    writeCode(KEY, "widgets", TS, jsFor(TS));
    expect(readFileSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")), "utf8")).toBe(TS);
    expect(readFileSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")), "utf8")).toBe(jsFor(TS));
  });

  test("a member is refused and nothing is written", () => {
    world("someone");
    expect(() => writeCode(KEY, "widgets", TS, jsFor(TS))).toThrow(/dev2/);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });

  test("a bad team name throws before any write", () => {
    world();
    expect(() => writeCode(KEY, "../org", TS, jsFor(TS))).toThrow();
    expect(() => removeCode(KEY, "../org")).toThrow();
  });

  test("removeCode removes both files and says so; with nothing there it says nothing was removed", () => {
    world();
    expect(removeCode(KEY, "widgets")).toBe(false);
    writeCode(KEY, "widgets", TS, jsFor(TS));
    expect(removeCode(KEY, "widgets")).toBe(true);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")))).toBe(false);
  });

  test("writeCode refuses a compiled file whose header does not hash the source, and writes nothing", () => {
    world();
    expect(() => writeCode(KEY, "widgets", TS, jsFor("// other\n"))).toThrow(/does not match/);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")))).toBe(false);
  });

  test("a failed write leaves no temp file and no half pair", () => {
    world();
    const js = join(orgDir("acme"), codeFileRel("widgets", KEY, "js"));
    mkdirSync(js, { recursive: true });
    expect(() => writeCode(KEY, "widgets", TS, jsFor(TS))).toThrow();
    const folder = dirname(js);
    expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });

  test("another team's owner is refused, naming this team's owners", () => {
    seedOrg({
      org: "acme",
      layout: 5,
      username: "dev3",
      roles: { owners: ["boss"], admins: [], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev3"] } } },
      roster: [{ username: "dev3", teams: ["gadgets"] }, { username: "dev2", teams: ["widgets"] }],
      teams: { widgets: {}, gadgets: {} },
    });
    expect(() => writeCode(KEY, "widgets", TS, jsFor(TS))).toThrow(/dev2/);
  });

  test("an org admin may write any team's code", () => {
    seedOrg({
      org: "acme",
      layout: 5,
      username: "adm",
      roles: { owners: ["boss"], admins: ["adm"], teams: { widgets: { owners: ["dev2"] } } },
      roster: [{ username: "adm", teams: [] }, { username: "dev2", teams: ["widgets"] }],
      teams: { widgets: {} },
    });
    writeCode(KEY, "widgets", TS, jsFor(TS));
    expect(readFileSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")), "utf8")).toBe(TS);
  });

  test("while shared writes are refused, writeCode and removeCode throw that sentence", () => {
    world();
    const was = refuseSharedWrites("shared writes are paused for this test");
    try {
      expect(() => writeCode(KEY, "widgets", TS, jsFor(TS))).toThrow("shared writes are paused for this test");
      expect(() => removeCode(KEY, "widgets")).toThrow("shared writes are paused for this test");
    } finally {
      refuseSharedWrites(was);
    }
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });

  test("a member cannot remove team code", () => {
    world();
    writeCode(KEY, "widgets", TS, jsFor(TS));
    writeFileSync(teamLocalPath("acme"), JSON.stringify({ forgeUsername: "someone" }));
    forgetStoreReads();
    expect(() => removeCode(KEY, "widgets")).toThrow(/dev2/);
  });
});

describe("codeWriteRefusal", () => {
  test("is null for the team's owner and names the owners for a member, writing nothing", () => {
    world();
    expect(codeWriteRefusal(KEY, "widgets")).toBeNull();
    writeFileSync(teamLocalPath("acme"), JSON.stringify({ forgeUsername: "someone" }));
    forgetStoreReads();
    expect(codeWriteRefusal(KEY, "widgets")).toEqual({ kind: "role", message: expect.stringMatching(/dev2/) });
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });

  test("says why on a Mac with no org, and while shared writes are refused", () => {
    expect(codeWriteRefusal(KEY, "widgets")).toEqual({ kind: "no-org", message: expect.stringMatching(/no org/) });
    world();
    const was = refuseSharedWrites("paused for this test");
    try {
      expect(codeWriteRefusal(KEY, "widgets")).toEqual({ kind: "paused", message: "paused for this test" });
    } finally {
      refuseSharedWrites(was);
    }
  });

  test("a bad team name or a non-code key still throws", () => {
    world();
    expect(() => codeWriteRefusal(KEY, "../org")).toThrow();
    expect(() => codeWriteRefusal("board.title", "widgets")).toThrow();
  });
});

describe("the settings verbs refuse code keys", () => {
  test("setSetting and unsetSetting name the console's settings page", () => {
    world();
    expect(() => setSetting(KEY, "x", "team")).toThrow(/console's settings page/);
    expect(() => unsetSetting(KEY, "team")).toThrow(/console's settings page/);
  });
});

describe("teamBoardSettings", () => {
  test("reads the old board keys from the team's own store, not the user's or the default", () => {
    seedOrg({ org: "acme", layout: 5, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], teams: { widgets: { "board.ready": { signals: ["label"] }, "board.turn": { reviewer: [] } } } });
    setSetting("board.readyActions", [{ kind: "clearDraft" }], "user");
    forgetStoreReads();
    expect(teamBoardSettings()).toEqual({ ready: { signals: ["label"] }, readyActions: undefined, turn: { reviewer: [] } });
    expect(teamBoardSettings({ team: "widgets" })).toEqual(teamBoardSettings());
  });

  test("a Mac with no org reads every key as unset", () => {
    expect(teamBoardSettings()).toEqual({ ready: undefined, readyActions: undefined, turn: undefined });
  });
});

describe("teamBoardSettings with an org value", () => {
  test("a key the team store does not hold reads the org store's value, and the team's wins over it", () => {
    seedOrg({ org: "acme", layout: 5, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], settings: { "board.readyActions": [{ kind: "label", names: ["Ready"] }], "board.turn": { reviewer: [] } }, teams: { widgets: { "board.ready": { signals: ["label"] }, "board.turn": { author: ["threads"] } } } });
    forgetStoreReads();
    expect(teamBoardSettings()).toEqual({ ready: { signals: ["label"] }, readyActions: [{ kind: "label", names: ["Ready"] }], turn: { author: ["threads"] } });
  });
});

describe("writing an old board key the team's code replaces", () => {
  let notices: string[];
  let restore: () => void;
  beforeEach(() => {
    notices = [];
    const previous = setSettingsNoticeSink((line) => notices.push(line));
    restore = () => void setSettingsNoticeSink(previous);
  });
  afterEach(() => restore());

  function withCode(key: string): void {
    world();
    cloneFile(codeFileRel("widgets", key, "ts"), TS);
    cloneFile(codeFileRel("widgets", key, "js"), jsFor(TS));
    forgetStoreReads();
  }

  test("says the team's code replaces it, at team or user scope", () => {
    withCode("board.code.ready");
    setSetting("board.ready", { signals: ["label"] }, "team");
    setSetting("board.ready", { signals: ["notDraft"] }, "user");
    const said = notices.filter((n) => n.includes("board.code.ready"));
    expect(said).toHaveLength(2);
    expect(said[0]).toContain("board.ready");
    expect(said[0]).toContain("widgets");
  });

  test("board.turn with code for one turn key names it, and says the other still uses the value", () => {
    withCode("board.code.reviewerTurn");
    setSetting("board.turn", { reviewer: [] }, "team");
    const said = notices.filter((n) => n.includes("board.code.reviewerTurn"));
    expect(said).toEqual([
      "The widgets team's code for board.code.reviewerTurn replaces that part of board.turn; board.code.authorTurn still uses this value.",
    ]);
  });

  test("board.turn with code for both turn keys changes nothing on the board", () => {
    withCode("board.code.reviewerTurn");
    cloneFile(codeFileRel("widgets", "board.code.authorTurn", "ts"), TS);
    cloneFile(codeFileRel("widgets", "board.code.authorTurn", "js"), jsFor(TS));
    forgetStoreReads();
    setSetting("board.turn", { reviewer: [] }, "team");
    expect(notices.filter((n) => n.includes("board.code"))).toEqual([
      "The widgets team's code for board.code.authorTurn and board.code.reviewerTurn replaces board.turn, so this value changes nothing on the board. Change the team code instead.",
    ]);
  });

  test("board.readyActions names the ready function that replaces it", () => {
    withCode("board.code.ready");
    setSetting("board.readyActions", [{ kind: "clearDraft" }], "team");
    const said = notices.filter((n) => n.includes("board.code.ready"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("board.readyActions");
  });

  test("says nothing when the matching key has no code", () => {
    withCode("board.code.authorTurn");
    setSetting("board.readyActions", [{ kind: "clearDraft" }], "team");
    setSetting("board.ready", { signals: ["label"] }, "team");
    expect(notices.some((n) => n.includes("board.code"))).toBe(false);
  });
});

describe("a named org", () => {
  test("writeCode, removeCode and codeWriteRefusal act on the org the caller names", () => {
    world();
    seedOrg({ org: "beta", layout: 5, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], teams: { widgets: {} } });
    forgetStoreReads();
    expect(codeWriteRefusal(KEY, "widgets", { org: "beta" })).toBeNull();
    writeCode(KEY, "widgets", TS, jsFor(TS), { org: "beta" });
    expect(existsSync(join(orgDir("beta"), codeFileRel("widgets", KEY, "ts")))).toBe(true);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
    expect(removeCode(KEY, "widgets", { org: "beta" })).toBe(true);
    expect(existsSync(join(orgDir("beta"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });
});

describe("unpublishedCode", () => {
  const OTHER = "export default function (mr: CodeMR): string | null {\n  return 'saved';\n}\n";
  const cloned = (ts: string) => {
    cloneFile(codeFileRel("widgets", KEY, "ts"), ts);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(ts));
  };

  test("a clone pair that differs from HEAD's is the clone's .ts", async () => {
    world();
    cloned(TS);
    commitAll();
    cloned(OTHER);
    expect(await unpublishedCode(KEY, "widgets")).toEqual({ ts: OTHER });
  });

  test("a pair HEAD does not hold yet is the clone's .ts", async () => {
    world();
    commitAll();
    cloned(TS);
    expect(await unpublishedCode(KEY, "widgets")).toEqual({ ts: TS });
  });

  test("a clone that holds HEAD's pair is nothing unpublished", async () => {
    world();
    cloned(TS);
    commitAll();
    expect(await unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("committed code the clone no longer holds is an unpublished removal", async () => {
    world();
    cloned(TS);
    commitAll();
    rmSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")));
    rmSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")));
    expect(await unpublishedCode(KEY, "widgets")).toEqual({ ts: null });
  });

  test("a change staged and then undone in the working tree is nothing unpublished", async () => {
    world();
    cloned(TS);
    commitAll();
    cloned(OTHER);
    git("add", "-A");
    cloned(TS);
    expect(await unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("a clone that is not a git repo reads nothing unpublished", async () => {
    world();
    cloned(OTHER);
    expect(await unpublishedCode(KEY, "widgets")).toBeNull();
  });
});
