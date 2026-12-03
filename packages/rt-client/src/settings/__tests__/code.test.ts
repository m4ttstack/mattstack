import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { seedOrg } from "../../../test/org-fixture.ts";
import { fakeHead, HASH_1, SHA_A, SHA_B, writeTrustCopy, writeTrustRecord } from "../../../test/trust-fixture.ts";
import { codeFileRel, codeInClone, codeWriteRefusal, readCode, removeCode, teamBoardSettings, unpublishedCode, writeCode } from "../code.ts";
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

function world(layout: number, username = "dev2"): void {
  seedOrg({ org: "acme", layout, username, roles: ROLES, roster: [{ username, teams: ["widgets"] }], teams: { widgets: {} } });
  fakeHead("acme", SHA_A);
}

function cloneFile(rel: string, text: string): void {
  const path = join(orgDir("acme"), rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A file in the team's accepted copy, the folder a tree-served team's code is read from. */
function copyFile(rel: string, text: string): void {
  writeTrustCopy("acme", "team:widgets", HASH_1, { [rel]: text });
}

function servedFromTree(): void {
  writeTrustRecord("acme", {
    serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_A } },
    scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
  });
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
  test("an unsigned org reads unsigned even with both files present", () => {
    world(5);
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "unsigned" });
  });

  test("a held scope reads held, and the working tree's files never run", () => {
    world(6);
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    writeTrustRecord("acme", { serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "held" } } });
    expect(readCode(KEY)).toEqual({ kind: "held" });
  });

  test("a served copy that differs from the working tree reads the copy's content", () => {
    world(6);
    cloneFile(codeFileRel("widgets", KEY, "ts"), "// tampered\n");
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor("// tampered\n"));
    writeTrustCopy("acme", "team:widgets", HASH_1, { [codeFileRel("widgets", KEY, "ts")]: TS, [codeFileRel("widgets", KEY, "js")]: jsFor(TS) });
    writeTrustRecord("acme", { serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "copy", manifestHash: HASH_1 } } });
    expect(readCode(KEY)).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
  });

  test("a team the served roles list with no serve entry reads held", () => {
    world(6);
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    writeTrustRecord("acme", { serve: { org: { mode: "tree", head: SHA_A } } });
    expect(readCode(KEY)).toEqual({ kind: "held" });
  });

  test("a tree entry whose head moved reads the accepted copy, not the working tree", () => {
    world(6);
    cloneFile(codeFileRel("widgets", KEY, "ts"), "// moved on\n");
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor("// moved on\n"));
    writeTrustCopy("acme", "team:widgets", HASH_1, { [codeFileRel("widgets", KEY, "ts")]: TS, [codeFileRel("widgets", KEY, "js")]: jsFor(TS) });
    writeTrustRecord("acme", {
      serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_B } },
      scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
    });
    expect(readCode(KEY)).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
  });

  test("a tree-served team reads its accepted copy, never an unpublished edit in the working tree at the same HEAD", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "ts"), TS);
    copyFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    const edit = "export default function (mr: CodeMR): string | null {\n  return 'unpublished';\n}\n";
    cloneFile(codeFileRel("widgets", KEY, "ts"), edit);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(edit));
    expect(readCode(KEY)).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
  });

  test("a tree-served team whose accepted copy is missing reads held, not the working tree", () => {
    world(6);
    servedFromTree();
    cloneFile(codeFileRel("widgets", KEY, "ts"), TS);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "held" });
  });

  test("no files read none", () => {
    world(6);
    servedFromTree();
    copyFile("mattstack/teams/widgets/settings.team.jsonc", "{}\n");
    expect(readCode(KEY)).toEqual({ kind: "none" });
  });

  test("a missing .js reads incomplete/no-js with the .ts", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "ts"), TS);
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: TS, why: "no-js" });
  });

  test("a .js with no .ts reads incomplete/no-ts", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: null, why: "no-ts" });
  });

  test("a .js whose header hash differs from the .ts reads incomplete/stale", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "ts"), TS);
    copyFile(codeFileRel("widgets", KEY, "js"), jsFor("export default function () { return 'old'; }\n"));
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: TS, why: "stale" });
  });

  test("a .js with no header reads incomplete/stale", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "ts"), TS);
    copyFile(codeFileRel("widgets", KEY, "js"), "exports.default = function () { return null; };\n");
    expect(readCode(KEY)).toEqual({ kind: "incomplete", ts: TS, why: "stale" });
  });

  test("both files with a matching header read ok, for the active team or a named one", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "ts"), TS);
    copyFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(readCode(KEY)).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
    expect(readCode(KEY, { team: "widgets" })).toEqual({ kind: "ok", ts: TS, js: jsFor(TS), team: "widgets" });
  });

  test("a Mac with no org reads none", () => {
    expect(readCode(KEY)).toEqual({ kind: "none" });
  });

  test("a named org wins over the active one, with the team resolved in that org", () => {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", KEY, "ts"), TS);
    copyFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    const betaTs = "export default function (mr: CodeMR): string | null {\n  return 'beta';\n}\n";
    seedOrg({ org: "beta", layout: 6, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], teams: { widgets: {} } });
    fakeHead("beta", SHA_A);
    writeTrustRecord("beta", {
      serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_A } },
      scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
    });
    writeTrustCopy("beta", "team:widgets", HASH_1, {
      [codeFileRel("widgets", KEY, "ts")]: betaTs,
      [codeFileRel("widgets", KEY, "js")]: jsFor(betaTs),
    });
    forgetStoreReads();
    expect(readCode(KEY)).toMatchObject({ kind: "ok", ts: TS });
    expect(readCode(KEY, { org: "beta" })).toEqual({ kind: "ok", ts: betaTs, js: jsFor(betaTs), team: "widgets" });
  });

  test("a bad team name throws", () => {
    world(6);
    expect(() => readCode(KEY, { team: "../org" })).toThrow();
  });
});

describe("writeCode and removeCode", () => {
  test("writeCode writes both files into the clone", () => {
    world(6);
    servedFromTree();
    writeCode(KEY, "widgets", TS, jsFor(TS));
    expect(readFileSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")), "utf8")).toBe(TS);
    expect(readFileSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")), "utf8")).toBe(jsFor(TS));
  });

  test("a member is refused and nothing is written", () => {
    world(6, "someone");
    servedFromTree();
    expect(() => writeCode(KEY, "widgets", TS, jsFor(TS))).toThrow(/dev2/);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });

  test("a bad team name throws before any write", () => {
    world(6);
    expect(() => writeCode(KEY, "../org", TS, jsFor(TS))).toThrow();
    expect(() => removeCode(KEY, "../org")).toThrow();
  });

  test("removeCode removes both files and says so; with nothing there it says nothing was removed", () => {
    world(6);
    servedFromTree();
    expect(removeCode(KEY, "widgets")).toBe(false);
    writeCode(KEY, "widgets", TS, jsFor(TS));
    expect(removeCode(KEY, "widgets")).toBe(true);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")))).toBe(false);
  });

  test("writeCode refuses a compiled file whose header does not hash the source, and writes nothing", () => {
    world(6);
    servedFromTree();
    expect(() => writeCode(KEY, "widgets", TS, jsFor("// other\n"))).toThrow(/does not match/);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "js")))).toBe(false);
  });

  test("a failed write leaves no temp file and no half pair", () => {
    world(6);
    servedFromTree();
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
      layout: 6,
      username: "dev3",
      roles: { owners: ["boss"], admins: [], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev3"] } } },
      roster: [{ username: "dev3", teams: ["gadgets"] }, { username: "dev2", teams: ["widgets"] }],
      teams: { widgets: {}, gadgets: {} },
    });
    fakeHead("acme", SHA_A);
    servedFromTree();
    expect(() => writeCode(KEY, "widgets", TS, jsFor(TS))).toThrow(/dev2/);
  });

  test("an org admin may write any team's code", () => {
    seedOrg({
      org: "acme",
      layout: 6,
      username: "adm",
      roles: { owners: ["boss"], admins: ["adm"], teams: { widgets: { owners: ["dev2"] } } },
      roster: [{ username: "adm", teams: [] }, { username: "dev2", teams: ["widgets"] }],
      teams: { widgets: {} },
    });
    fakeHead("acme", SHA_A);
    servedFromTree();
    writeCode(KEY, "widgets", TS, jsFor(TS));
    expect(readFileSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")), "utf8")).toBe(TS);
  });

  test("while shared writes are refused, writeCode and removeCode throw that sentence", () => {
    world(6);
    servedFromTree();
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
    world(6);
    servedFromTree();
    writeCode(KEY, "widgets", TS, jsFor(TS));
    writeFileSync(teamLocalPath("acme"), JSON.stringify({ forgeUsername: "someone" }));
    forgetStoreReads();
    expect(() => removeCode(KEY, "widgets")).toThrow(/dev2/);
  });
});

describe("codeWriteRefusal", () => {
  test("is null for the team's owner and names the owners for a member, writing nothing", () => {
    world(6);
    servedFromTree();
    expect(codeWriteRefusal(KEY, "widgets")).toBeNull();
    writeFileSync(teamLocalPath("acme"), JSON.stringify({ forgeUsername: "someone" }));
    forgetStoreReads();
    expect(codeWriteRefusal(KEY, "widgets")).toEqual({ kind: "role", message: expect.stringMatching(/dev2/) });
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });

  test("says why on a Mac with no org, and while shared writes are refused", () => {
    expect(codeWriteRefusal(KEY, "widgets")).toEqual({ kind: "no-org", message: expect.stringMatching(/no org/) });
    world(6);
    servedFromTree();
    const was = refuseSharedWrites("paused for this test");
    try {
      expect(codeWriteRefusal(KEY, "widgets")).toEqual({ kind: "paused", message: "paused for this test" });
    } finally {
      refuseSharedWrites(was);
    }
  });

  test("a bad team name or a non-code key still throws", () => {
    world(6);
    expect(() => codeWriteRefusal(KEY, "../org")).toThrow();
    expect(() => codeWriteRefusal("board.title", "widgets")).toThrow();
  });
});

describe("the settings verbs refuse code keys", () => {
  test("setSetting and unsetSetting name the console's settings page", () => {
    world(6);
    expect(() => setSetting(KEY, "x", "team")).toThrow(/console's settings page/);
    expect(() => unsetSetting(KEY, "team")).toThrow(/console's settings page/);
  });
});

describe("teamBoardSettings", () => {
  test("reads the old board keys from the team's own store, not the user's or the default", () => {
    seedOrg({ org: "acme", layout: 6, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], teams: { widgets: { "board.ready": { signals: ["label"] }, "board.turn": { reviewer: [] } } } });
    fakeHead("acme", SHA_A);
    servedFromTree();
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
    seedOrg({ org: "acme", layout: 6, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], settings: { "board.readyActions": [{ kind: "label", names: ["Ready"] }], "board.turn": { reviewer: [] } }, teams: { widgets: { "board.ready": { signals: ["label"] }, "board.turn": { author: ["threads"] } } } });
    fakeHead("acme", SHA_A);
    servedFromTree();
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

  function signedWithCode(key: string): void {
    world(6);
    servedFromTree();
    copyFile(codeFileRel("widgets", key, "ts"), TS);
    copyFile(codeFileRel("widgets", key, "js"), jsFor(TS));
    forgetStoreReads();
  }

  test("says the team's code replaces it, at team or user scope", () => {
    signedWithCode("board.code.ready");
    setSetting("board.ready", { signals: ["label"] }, "team");
    setSetting("board.ready", { signals: ["notDraft"] }, "user");
    const said = notices.filter((n) => n.includes("board.code.ready"));
    expect(said).toHaveLength(2);
    expect(said[0]).toContain("board.ready");
    expect(said[0]).toContain("widgets");
  });

  test("board.turn with code for one turn key names it, and says the other still uses the value", () => {
    signedWithCode("board.code.reviewerTurn");
    setSetting("board.turn", { reviewer: [] }, "team");
    const said = notices.filter((n) => n.includes("board.code.reviewerTurn"));
    expect(said).toEqual([
      "The widgets team's code for board.code.reviewerTurn replaces that part of board.turn; board.code.authorTurn still uses this value.",
    ]);
  });

  test("board.turn with code for both turn keys changes nothing on the board", () => {
    signedWithCode("board.code.reviewerTurn");
    copyFile(codeFileRel("widgets", "board.code.authorTurn", "ts"), TS);
    copyFile(codeFileRel("widgets", "board.code.authorTurn", "js"), jsFor(TS));
    forgetStoreReads();
    setSetting("board.turn", { reviewer: [] }, "team");
    expect(notices.filter((n) => n.includes("board.code"))).toEqual([
      "The widgets team's code for board.code.authorTurn and board.code.reviewerTurn replaces board.turn, so this value changes nothing on the board. Change the team code instead.",
    ]);
  });

  test("board.readyActions names the ready function that replaces it", () => {
    signedWithCode("board.code.ready");
    setSetting("board.readyActions", [{ kind: "clearDraft" }], "team");
    const said = notices.filter((n) => n.includes("board.code.ready"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("board.readyActions");
  });

  test("says nothing when the matching key has no code", () => {
    signedWithCode("board.code.authorTurn");
    setSetting("board.readyActions", [{ kind: "clearDraft" }], "team");
    setSetting("board.ready", { signals: ["label"] }, "team");
    expect(notices.some((n) => n.includes("board.code"))).toBe(false);
  });
});

describe("codeInClone and a named org", () => {
  test("codeInClone sees either half of a pair in the clone, whatever is served", () => {
    world(6);
    expect(codeInClone(KEY, "widgets")).toBe(false);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(TS));
    expect(codeInClone(KEY, "widgets")).toBe(true);
  });

  test("writeCode, removeCode and codeWriteRefusal act on the org the caller names", () => {
    world(6);
    seedOrg({ org: "beta", layout: 6, username: "dev2", roles: ROLES, roster: [{ username: "dev2", teams: ["widgets"] }], teams: { widgets: {} } });
    fakeHead("beta", SHA_A);
    writeTrustRecord("beta", {
      serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_A } },
      scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_A } },
    });
    forgetStoreReads();
    expect(codeWriteRefusal(KEY, "widgets", { org: "beta" })).toBeNull();
    writeCode(KEY, "widgets", TS, jsFor(TS), { org: "beta" });
    expect(existsSync(join(orgDir("beta"), codeFileRel("widgets", KEY, "ts")))).toBe(true);
    expect(existsSync(join(orgDir("acme"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
    expect(codeInClone(KEY, "widgets", { org: "beta" })).toBe(true);
    expect(removeCode(KEY, "widgets", { org: "beta" })).toBe(true);
    expect(existsSync(join(orgDir("beta"), codeFileRel("widgets", KEY, "ts")))).toBe(false);
  });
});

describe("unpublishedCode", () => {
  const OTHER = "export default function (mr: CodeMR): string | null {\n  return 'saved';\n}\n";
  const signed = (ts: string) => {
    copyFile(codeFileRel("widgets", KEY, "ts"), ts);
    copyFile(codeFileRel("widgets", KEY, "js"), jsFor(ts));
  };
  const cloned = (ts: string) => {
    cloneFile(codeFileRel("widgets", KEY, "ts"), ts);
    cloneFile(codeFileRel("widgets", KEY, "js"), jsFor(ts));
  };

  test("a clone pair that differs from the signed one is the clone's .ts", () => {
    world(6);
    servedFromTree();
    signed(TS);
    cloned(OTHER);
    expect(unpublishedCode(KEY, "widgets")).toEqual({ ts: OTHER });
  });

  test("a clone that holds the signed pair is nothing unpublished", () => {
    world(6);
    servedFromTree();
    signed(TS);
    cloned(TS);
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("signed code the clone no longer holds is an unpublished removal", () => {
    world(6);
    servedFromTree();
    signed(TS);
    expect(unpublishedCode(KEY, "widgets")).toEqual({ ts: null });
  });

  test("a held team reads nothing unpublished, whatever its clone holds", () => {
    world(6);
    writeTrustRecord("acme", { serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "held" } } });
    cloned(OTHER);
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("an org with no trust record reads nothing unpublished", () => {
    world(6);
    cloned(OTHER);
    expect(readCode(KEY, { team: "widgets" })).toEqual({ kind: "held" });
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("a tree-served team whose copy is missing reads nothing unpublished", () => {
    world(6);
    servedFromTree();
    cloned(OTHER);
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("a clone whose HEAD moved past the grant (pulled, not accepted yet) reads nothing unpublished", () => {
    world(6);
    writeTrustRecord("acme", {
      serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_B } },
      scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_1, seq: 1, commit: SHA_B } },
    });
    signed(TS);
    cloned(OTHER);
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("a copy-served team reads nothing unpublished: its clone is not what was signed", () => {
    world(6);
    writeTrustRecord("acme", { serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "copy", manifestHash: HASH_1 } } });
    signed(TS);
    cloned(OTHER);
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });

  test("an unsigned org has nothing signed to compare, so nothing reads unpublished", () => {
    world(5);
    cloned(OTHER);
    expect(unpublishedCode(KEY, "widgets")).toBeNull();
  });
});
