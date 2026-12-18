import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import * as state from "../../state/index.ts";
import { closeStateDb } from "../../state/index.ts";
import { __test__ as warnTest } from "../../ui/warn.ts";
import {
  clearAfterBuild, clearBeforeBuild, clearPoolFailure, CREATE_SUBJECT, failureLine, GOLDEN_SUBJECT, redactReason, stepLabel, poolProblems, recordPoolFailure, takePoolWarnings, treeSubject,
} from "../pool-health.ts";
import { saveRegistry, type TreeRecord } from "../registry.ts";

const REPO = "remote:github.com%2Facme%2Fapp";

const spare = (name: string, over: Partial<TreeRecord> = {}): TreeRecord =>
  ({ name, path: `/pool/${name}`, kind: "ephemeral", state: "on-deck", branch: `on-deck/${name}`, createdAt: "2026-12-01T00:00:00Z", ...over });

function failTimes(n: number, subject: string, what = "could not fetch main", output = "fatal: access denied\n", network = false): void {
  for (let i = 0; i < n; i++) recordPoolFailure(REPO, subject, what, output, { network });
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
      { title: "app: can't build new worktrees", message: "3 tries failed. Run rt worktree triage to see why." },
      { title: "app: can't build golden, the copy new worktrees start from", message: "3 tries failed. Run rt worktree triage to see why." },
    ]);
  });

  test("being offline is not a failing pool", () => {
    failTimes(6, treeSubject("alpha"), "could not fetch main", "fatal: unable to access 'https://x/': Could not resolve host: x\n", true);
    expect(takePoolWarnings(REPO, "app")).toEqual([]);
    expect(poolProblems(REPO)).toEqual([]);
  });

  test("a setup step that can't reach its own server still counts: only a failed fetch means offline", () => {
    failTimes(3, treeSubject("alpha"), 'setup step "pnpm" failed', "ERR: Could not resolve host: registry.example.com\n");
    expect(poolProblems(REPO)).toMatchObject([{ tree: "alpha", failures: 3 }]);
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

test("failureLine skips git's hints", () => {
  expect(failureLine("hint: Diverging branches can't be fast-forwarded\nhint:\nfatal: Not possible to fast-forward, aborting.\n")).toBe("Not possible to fast-forward, aborting.");
  expect(failureLine("one\ntwo\n\n")).toBe("two");
  expect(failureLine("")).toBe("");
});

test("a saved reason hides credentials and stays short", () => {
  expect(redactReason("could not fetch main: unable to access 'https://oauth2:glpat-abcdefgh12345678@gitlab.com/x.git/'")).toBe(
    "could not fetch main: unable to access 'https://***@gitlab.com/x.git/'",
  );
  expect(redactReason('step "curl -H Authorization: Bearer abc123 x" failed')).toBe('step "curl -H Authorization: *** x" failed');
  expect(redactReason("step \"deploy --token=s3cr3t\" failed: password: hunter2")).toBe("step \"deploy --token=***\" failed: password: ***");
  expect(redactReason("leaked ghp_abcdefghijklmnopqrstuvwxyz0123 and AKIAABCDEFGHIJKLMNOP")).toBe("leaked *** and ***");
  expect(redactReason(`x${"y".repeat(10)} ${"Zz9".repeat(20)}`)).toBe(`x${"y".repeat(10)} ***`);
  expect(redactReason("fatal: '/private/var/folders/rt-freshen-test-abcdefghijklmnopqrstuvwxyz/no-such-origin'")).toContain("no-such-origin");
  expect(redactReason("a ".repeat(200))).toHaveLength(160);
});

test("a step is named by its program alone, never its arguments", () => {
  expect(stepLabel("login --pass hunter")).toBe('"login"');
  expect(stepLabel("TOKEN=abc ./scripts/deploy.sh -p secret")).toBe('"deploy.sh"');
  expect(stepLabel("pnpm install")).toBe('"pnpm"');
});

test("a saved reason is redacted, and no warning carries it", () => {
  for (let i = 0; i < 3; i++) recordPoolFailure(REPO, CREATE_SUBJECT, 'step "login" failed', "error: password: hunter2\n");
  expect(poolProblems(REPO)[0]!.reason).toBe('step "login" failed: password: ***');
  expect(JSON.stringify(takePoolWarnings(REPO, "app"))).not.toContain("login");
});

test("a build clears the build count and any record under its tree's name", () => {
  failTimes(3, CREATE_SUBJECT);
  failTimes(3, treeSubject("alpha"));
  clearBeforeBuild(REPO, "alpha");
  clearAfterBuild(REPO, false);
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
