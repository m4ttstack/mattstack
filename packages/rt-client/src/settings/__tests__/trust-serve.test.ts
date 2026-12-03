import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { seedOrg } from "../../../test/org-fixture.ts";
import { orgDir, orgMarkerPath, teamLocalPath } from "../paths.ts";
import { trustCopyDir, trustRecordPath } from "../trust-paths.ts";
import { grantedHeadTeamRoot, headSha, orgIsSigned, pinRecordBranchOf, servedPath, servedRoot, servedTeamRoot } from "../trust-serve.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const HASH = "c".repeat(64);
const LOCAL_HASH = "d".repeat(64);

let home: string;
let prior: string | undefined;

beforeEach(() => {
  prior = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "rt-trust-serve-")));
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = prior;
  rmSync(home, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A clone on `main` at `head`, with the marker at `layout`; git's own files only, no git. */
function clone(o: { layout: number; head?: string; packed?: boolean }): void {
  seedOrg({ org: "acme", layout: o.layout });
  const git = join(orgDir("acme"), ".git");
  write(join(git, "HEAD"), "ref: refs/heads/main\n");
  if (o.packed) write(join(git, "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${o.head ?? A} refs/heads/main\n`);
  else write(join(git, "refs", "heads", "main"), `${o.head ?? A}\n`);
}

function moveHead(sha: string): void {
  write(join(orgDir("acme"), ".git", "refs", "heads", "main"), `${sha}\n`);
}

function record(serve: Record<string, unknown>, o: { local?: Record<string, unknown>; scopes?: Record<string, unknown> } = {}): void {
  write(
    trustRecordPath("acme", "main"),
    JSON.stringify({
      v: 1,
      org: "acme",
      branch: "main",
      identity: { host: "github.com", path: "acme/org" },
      state: { start: A, mark: A, foreign: [], scopes: o.scopes ?? { org: { manifestHash: HASH, seq: 1, commit: A }, "team:widgets": { manifestHash: HASH, seq: 1, commit: A } }, anchored: {} },
      local: o.local ?? {},
      outcomes: {},
      serve,
      adopted: [],
      choices: [],
      updatedAt: new Date(0).toISOString(),
    }),
  );
}

describe("served roots", () => {
  test("an unsigned org serves the clone", () => {
    clone({ layout: 5 });
    expect(orgIsSigned("acme")).toBe(false);
    expect(servedRoot("acme", "org")).toBe(orgDir("acme"));
    expect(servedPath("acme", "team:widgets", "mattstack/teams/widgets/settings.team.jsonc")).toBe(join(orgDir("acme"), "mattstack/teams/widgets/settings.team.jsonc"));
  });

  test("an unsigned org has no granted HEAD, so grantedHeadTeamRoot is null rather than the clone", () => {
    clone({ layout: 5 });
    expect(grantedHeadTeamRoot("acme", "widgets")).toBeNull();
  });

  test("tree is served only while HEAD is the sha it was granted for", () => {
    clone({ layout: 6, head: A });
    record({ org: { mode: "tree", head: A }, "team:widgets": { mode: "tree", head: A } });
    expect(headSha("acme")).toBe(A);
    expect(servedRoot("acme", "org")).toBe(orgDir("acme"));
    moveHead(B);
    expect(headSha("acme")).toBe(B);
    expect(servedRoot("acme", "org")).toBe(trustCopyDir("acme", "main", "org", HASH));
    moveHead(A);
    expect(servedRoot("acme", "org")).toBe(orgDir("acme"));
  });

  test("HEAD is read from packed-refs when the loose ref is absent", () => {
    clone({ layout: 6, head: A, packed: true });
    expect(headSha("acme")).toBe(A);
  });

  test("a moved HEAD falls back to the copy of a pending local link before the accepted one", () => {
    clone({ layout: 6, head: B });
    record({ "team:widgets": { mode: "tree", head: A } }, { local: { "team:widgets": { manifestHash: LOCAL_HASH, seq: 2, commit: A } } });
    expect(servedRoot("acme", "team:widgets")).toBe(trustCopyDir("acme", "main", "team:widgets", LOCAL_HASH));
  });

  test("a marker at layout 5 with a record present still reads as signed", () => {
    clone({ layout: 6 });
    record({ org: { mode: "copy", manifestHash: HASH } });
    const marker = JSON.parse(readFileSync(orgMarkerPath("acme"), "utf8"));
    writeFileSync(orgMarkerPath("acme"), JSON.stringify({ ...marker, layout: 5 }));
    expect(orgIsSigned("acme")).toBe(true);
    expect(servedRoot("acme", "org")).toBe(trustCopyDir("acme", "main", "org", HASH));
  });

  test("signed with no record: every scope is null", () => {
    clone({ layout: 6 });
    expect(orgIsSigned("acme")).toBe(true);
    expect(servedRoot("acme", "org")).toBeNull();
    expect(servedRoot("acme", "team:widgets")).toBeNull();
    expect(servedPath("acme", "org", "mattstack/org/settings.org.jsonc")).toBeNull();
  });

  test("a held scope and an unreadable record serve nothing", () => {
    clone({ layout: 6 });
    record({ org: { mode: "held" } });
    expect(servedRoot("acme", "org")).toBeNull();
    expect(servedRoot("acme", "team:widgets")).toBeNull();
    write(trustRecordPath("acme", "main"), "{ broken");
    expect(servedRoot("acme", "org")).toBeNull();
  });

  test("a record with a malformed serve entry or link serves nothing and never throws", () => {
    clone({ layout: 6 });
    const cases: [Record<string, unknown>, { local?: Record<string, unknown>; scopes?: Record<string, unknown> }][] = [
      [{ org: null }, {}],
      [{ org: "tree" }, {}],
      [{ org: { mode: "tree" } }, {}],
      [{ org: { mode: "copy" } }, {}],
      [{ org: { mode: "copy", manifestHash: 7 } }, {}],
      [{ org: { mode: "shrug" } }, {}],
      [{ org: { mode: "tree", head: "f".repeat(40) } }, { local: { org: null } }],
      [{ org: { mode: "tree", head: "f".repeat(40) } }, { scopes: { org: 3 } }],
    ];
    for (const [serve, o] of cases) {
      record(serve, o);
      expect(() => servedRoot("acme", "org")).not.toThrow();
      expect(servedRoot("acme", "org")).toBeNull();
    }
  });

  test("the pin record branch is never this Mac's trial branch, even when nothing names the data branch", () => {
    clone({ layout: 6 });
    write(join(orgDir("acme"), ".git", "HEAD"), "ref: refs/heads/trial\n");
    write(teamLocalPath("acme"), JSON.stringify({ trialBranch: "trial" }));
    expect(pinRecordBranchOf("acme")).toBeNull();
    write(teamLocalPath("acme"), JSON.stringify({}));
    expect(pinRecordBranchOf("acme")).toBe("trial");
  });

  test("copy mode serves the copy folder at the same relative paths", () => {
    clone({ layout: 6 });
    record({ "team:widgets": { mode: "copy", manifestHash: HASH } });
    const rel = "mattstack/teams/widgets/settings.team.jsonc";
    write(join(trustCopyDir("acme", "main", "team:widgets", HASH), rel), "{}");
    expect(servedPath("acme", "team:widgets", rel)).toBe(join(trustCopyDir("acme", "main", "team:widgets", HASH), rel));
  });

  test("trust-serve spawns nothing", () => {
    const source = readFileSync(join(import.meta.dir, "..", "trust-serve.ts"), "utf8");
    expect(source).not.toMatch(/child_process|Bun\.spawn|\bexec(Sync|File)/);
    clone({ layout: 6 });
    record({ org: { mode: "tree", head: A } });
    const bun = Bun as unknown as Record<string, unknown>;
    const saved = { spawn: bun.spawn, spawnSync: bun.spawnSync };
    const calls: string[] = [];
    bun.spawn = () => calls.push("spawn");
    bun.spawnSync = () => calls.push("spawnSync");
    try {
      orgIsSigned("acme");
      headSha("acme");
      servedRoot("acme", "org");
      servedPath("acme", "team:widgets", "x");
    } finally {
      bun.spawn = saved.spawn;
      bun.spawnSync = saved.spawnSync;
    }
    expect(calls).toEqual([]);
  });

  test("a team the accepted roles list but the record does not serve reads as held; an unlisted folder reads from the org scope", () => {
    clone({ layout: 6 });
    record({ org: { mode: "copy", manifestHash: HASH } });
    const store = join(trustCopyDir("acme", "main", "org", HASH), "mattstack/org/settings.org.jsonc");
    write(store, JSON.stringify({ "mattstack.org": { admins: [], teams: { widgets: { owners: [] } } } }));
    expect(servedTeamRoot("acme", "widgets")).toBeNull();
    expect(servedTeamRoot("acme", "loose")).toBe(trustCopyDir("acme", "main", "org", HASH));
  });

  test("a record that names another org or branch is not served", () => {
    clone({ layout: 6 });
    record({ org: { mode: "copy", manifestHash: HASH } });
    const raw = JSON.parse(readFileSync(trustRecordPath("acme", "main"), "utf8"));
    write(trustRecordPath("acme", "main"), JSON.stringify({ ...raw, branch: "other" }));
    expect(servedRoot("acme", "org")).toBeNull();
    write(trustRecordPath("acme", "main"), JSON.stringify({ ...raw, org: "other" }));
    expect(servedRoot("acme", "org")).toBeNull();
  });

  test("a record written after a first read turns the org signed at once", () => {
    clone({ layout: 5 });
    expect(servedRoot("acme", "org")).toBe(orgDir("acme"));
    record({ org: { mode: "held" } });
    expect(orgIsSigned("acme")).toBe(true);
    expect(servedRoot("acme", "org")).toBeNull();
  });

  test("a branch ref that moves only in packed-refs is seen at once", () => {
    clone({ layout: 6, head: A, packed: true });
    record({ org: { mode: "tree", head: A } });
    expect(servedRoot("acme", "org")).toBe(orgDir("acme"));
    write(join(orgDir("acme"), ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${B} refs/heads/main\n`);
    expect(headSha("acme")).toBe(B);
    expect(servedRoot("acme", "org")).toBe(trustCopyDir("acme", "main", "org", HASH));
  });

  test("a branch named . or .. never names a trust path", () => {
    for (const branch of [".", "..", ""]) expect(() => trustRecordPath("acme", branch)).toThrow();
  });

  test("a hand-corrupted HEAD naming . or .. reads as held, never throws", () => {
    clone({ layout: 6 });
    record({ org: { mode: "copy", manifestHash: HASH } });
    for (const name of ["..", "."]) {
      write(join(orgDir("acme"), ".git", "HEAD"), `ref: refs/heads/${name}\n`);
      expect(() => servedRoot("acme", "org")).not.toThrow();
      expect(servedRoot("acme", "org")).toBeNull();
    }
  });

  test("a detached clone whose remembered data branch is . or .. reads as held, never throws", () => {
    clone({ layout: 6 });
    record({ org: { mode: "copy", manifestHash: HASH } });
    write(join(orgDir("acme"), ".git", "HEAD"), `${A}\n`);
    for (const dataBranch of ["..", ".", "a/../b"]) {
      write(teamLocalPath("acme"), JSON.stringify({ dataBranch }));
      expect(() => servedRoot("acme", "org")).not.toThrow();
      expect(servedRoot("acme", "org")).toBeNull();
    }
  });
});
