import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as state from "../../state/index.ts";
import { closeStateDb } from "../../state/index.ts";
import { __test__ as warnTest } from "../../ui/warn.ts";
import {
  clearAfterBuild, clearPoolFailure, CREATE_SUBJECT, failureLine, GOLDEN_SUBJECT, poolProblems, recordPoolFailure, takePoolWarnings, treeSubject,
} from "../pool-health.ts";
import { saveRegistry, type TreeRecord } from "../registry.ts";

const REPO = "remote:github.com%2Facme%2Fapp";

const spare = (name: string, over: Partial<TreeRecord> = {}): TreeRecord =>
  ({ name, path: `/pool/${name}`, kind: "ephemeral", state: "on-deck", branch: `on-deck/${name}`, createdAt: "2026-12-01T00:00:00Z", ...over });

function failTimes(n: number, subject: string, what = "could not fetch main", output = "fatal: access denied\n"): void {
  for (let i = 0; i < n; i++) recordPoolFailure(REPO, subject, what, output);
}

beforeEach(() => {
  process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtpoolhealth-")));
  closeStateDb();
  saveRegistry(REPO, [spare("alpha"), spare("bravo"), spare("golden", { kind: "golden" })]);
});

describe("pool warnings", () => {
  test("the third failure in a row warns once, then stays quiet", () => {
    failTimes(2, treeSubject("alpha"));
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
    failTimes(1, treeSubject("alpha"));
    expect(takePoolWarnings(REPO, "app")).toEqual([
      { title: "app: alpha can't refresh", message: "3 tries failed. Run rt worktree triage to see why." },
    ]);
    failTimes(5, treeSubject("alpha"));
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
  });

  test("a daemon restart does not warn again", () => {
    failTimes(3, CREATE_SUBJECT);
    expect(takePoolWarnings(REPO, "app")).toHaveLength(1);
    closeStateDb();
    failTimes(1, CREATE_SUBJECT);
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
  });

  test("a success resets the count, and a later run of failures warns again", () => {
    failTimes(3, treeSubject("alpha"));
    takePoolWarnings(REPO, "app");
    clearPoolFailure(REPO, treeSubject("alpha"));
    failTimes(2, treeSubject("alpha"));
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
    failTimes(1, treeSubject("alpha"));
    expect(takePoolWarnings(REPO, "app")).toHaveLength(1);
  });

  test("trees that fail together share one warning", () => {
    failTimes(3, treeSubject("alpha"));
    failTimes(4, treeSubject("bravo"));
    failTimes(3, treeSubject("golden"));
    expect(takePoolWarnings(REPO, "app")).toEqual([
      { title: "app: alpha, bravo and golden can't refresh", message: "At least 3 tries failed for each. Run rt worktree triage to see why." },
    ]);
  });

  test("a failed build names what went wrong", () => {
    failTimes(3, CREATE_SUBJECT, 'step "worktree-add" failed', "Preparing worktree (new branch 'on-deck/cho')\nfatal: a branch named 'on-deck/cho' already exists\n");
    failTimes(3, GOLDEN_SUBJECT, 'step "pnpm install" failed', "");
    expect(takePoolWarnings(REPO, "app")).toEqual([
      { title: "app: can't build new worktrees", message: "3 tries failed: step \"worktree-add\" failed: a branch named 'on-deck/cho' already exists. Run rt worktree triage to see why." },
      { title: "app: can't build golden, the copy new worktrees start from", message: "3 tries failed: step \"pnpm install\" failed. Run rt worktree triage to see why." },
    ]);
  });

  test("being offline is not a failing pool", () => {
    failTimes(6, treeSubject("alpha"), "could not fetch main", "fatal: unable to access 'https://x/': Could not resolve host: x\n");
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
    expect(poolProblems(REPO)).toEqual([]);
  });

  test("a tree someone claimed is dropped, and starts clean when it returns", () => {
    failTimes(3, treeSubject("alpha"));
    saveRegistry(REPO, [spare("alpha", { state: "claimed" })]);
    expect(poolProblems(REPO)).toEqual([]);
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
    saveRegistry(REPO, [spare("alpha")]);
    failTimes(1, treeSubject("alpha"));
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
  });
});

test("poolProblems lists what is failing, warned about or not", () => {
  failTimes(3, treeSubject("alpha"));
  failTimes(1, treeSubject("bravo"));
  takePoolWarnings(REPO, "app");
  expect(poolProblems(REPO)).toMatchObject([
    { repo: REPO, tree: "alpha", building: null, failures: 3, reason: "could not fetch main: access denied" },
  ]);
});

test("failureLine skips git's hints and keeps a long line short", () => {
  expect(failureLine("hint: Diverging branches can't be fast-forwarded\nhint:\nfatal: Not possible to fast-forward, aborting.\n")).toBe("Not possible to fast-forward, aborting.");
  expect(failureLine("one\ntwo\n\n")).toBe("two");
  expect(failureLine("")).toBe("");
  expect(failureLine(`error: ${"x".repeat(500)}`)).toHaveLength(160);
});

test("a build clears the build count and any record under its tree's name", () => {
  failTimes(3, CREATE_SUBJECT);
  failTimes(3, treeSubject("alpha"));
  clearAfterBuild(REPO, "alpha", false);
  expect(poolProblems(REPO)).toEqual([]);
  failTimes(2, treeSubject("alpha"));
  expect(takePoolWarnings(REPO, "app")).toEqual([]);
});

test("a store that throws never reaches the caller", () => {
  warnTest.reset();
  const read = spyOn(state, "getKvValue").mockImplementation(() => { throw new Error("database is locked"); });
  try {
    expect(() => recordPoolFailure(REPO, CREATE_SUBJECT, "x")).not.toThrow();
    expect(() => clearPoolFailure(REPO, CREATE_SUBJECT)).not.toThrow();
    expect(poolProblems(REPO)).toEqual([]);
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
  } finally {
    read.mockRestore();
    warnTest.reset();
  }
});
