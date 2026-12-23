import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  cleanupDiff,
  cleanupDispose,
  cleanupKeep,
  cleanupPush,
  cleanupRemove,
  diffBlocks,
  disposedBlocks,
} from "../worktree-cleanup.ts";
import { runningRunDetail } from "../../lib/worktree/running-run.ts";
import { closeStateDb } from "../../lib/state/index.ts";
import type { DaemonResponse } from "../../lib/daemon-client.ts";
import * as ui from "../../lib/ui/out.ts";
import { renderPlain } from "../../lib/ui/out-plain.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import type { WorktreeTriageDiffFile } from "../../packages/rt-client/src/commands.ts";

// mock.module rewrites the live namespace in place: keep the real bindings to restore.
const realDaemonClient = await import("../../lib/daemon-client.ts");
const realDaemonQuery = realDaemonClient.daemonQuery;
const realLastQueryTimedOut = realDaemonClient.lastQueryTimedOut;
const realDaemonTest = realDaemonClient.__test__;

type Handler = (args: string[], ctx: unknown) => Promise<void>;

const FP = { headSha: "a1", dirtHash: "b2", mrState: "merged" };
const FP_ARGS = ["--fingerprint", JSON.stringify(FP)];
const REPO = "remote:github.com%2Facme%2Fapp";

describe("rt worktree cleanup", () => {
  const origHome = process.env.HOME;
  let home: string;
  let io: ReturnType<typeof captureOut>;
  let exit: ReturnType<typeof spyOn>;
  let sent: Array<{ cmd: string; payload?: Record<string, unknown>; timeout?: number }>;

  function fakeDaemon(response: DaemonResponse | null, byCmd: Record<string, DaemonResponse> = {}): void {
    mock.module("../../lib/daemon-client.ts", () => ({
      ...realDaemonClient,
      daemonQuery: async (cmd: string, payload?: Record<string, unknown>, timeout?: number) => {
        sent.push({ cmd, payload, timeout });
        return byCmd[cmd] ?? response;
      },
      lastQueryTimedOut: () => false,
    }));
  }

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "rt-worktree-cleanup-")));
    process.env.HOME = home;
    closeStateDb();
    sent = [];
    io = captureOut();
    ui.__test__.reset();
    ui.__test__.setHuman(() => false);
    exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });

  afterEach(() => {
    exit.mockRestore();
    io.restore();
    mock.module("../../lib/daemon-client.ts", () => ({
      ...realDaemonClient,
      daemonQuery: realDaemonQuery,
      lastQueryTimedOut: realLastQueryTimedOut,
    }));
    realDaemonTest.resetDownWarning();
    process.env.HOME = origHome;
    closeStateDb();
    rmSync(home, { recursive: true, force: true });
  });

  const SENDS: Array<[string, Handler, string[], string, Record<string, unknown>, number]> = [
    ["diff", cleanupDiff, [], "worktree:triage-diff", {}, 120_000],
    ["dispose, safe", cleanupDispose, FP_ARGS, "worktree:triage-dispose", { fingerprint: FP, discard: "classified" }, 120_000],
    ["dispose, files", cleanupDispose, [...FP_ARGS, "--discard-files"], "worktree:triage-dispose", { fingerprint: FP, discard: "all" }, 120_000],
    ["dispose, only copy and files", cleanupDispose, [...FP_ARGS, "--drop-only-copy", "--discard-files"], "worktree:triage-dispose", { fingerprint: FP, discard: "all", confirmOnlyCopy: true }, 120_000],
    ["keep", cleanupKeep, FP_ARGS, "worktree:keep", { fingerprint: FP }, 120_000],
    ["push", cleanupPush, FP_ARGS, "worktree:push-branch", { fingerprint: FP }, 660_000],
    ["push, files", cleanupPush, [...FP_ARGS, "--commit-files"], "worktree:push-branch", { fingerprint: FP, commitDirty: true }, 660_000],
    ["push, files and message", cleanupPush, [...FP_ARGS, "--commit-files", "--message", "save the draft"], "worktree:push-branch", { fingerprint: FP, commitDirty: true, message: "save the draft" }, 660_000],
    ["remove", cleanupRemove, [], "worktree:triage-remove", {}, 120_000],
  ];

  test.each(SENDS)("%s sends the panel's verb and prints its data", async (_name, run, flags, cmd, extra, timeout) => {
    const data = { tree: "alder", anything: [1] };
    fakeDaemon({ ok: true, data });
    await run(["alder", "--repo", REPO, ...flags, "--json"], {});
    expect(sent).toEqual([{ cmd, payload: { repoName: REPO, tree: "alder", ...extra }, timeout }]);
    expect(io.stdout()).toBe(JSON.stringify(data, null, 2) + "\n");
    expect(io.stderr()).toBe("");
  });

  describe("dropping an only copy without agreeing to drop files", () => {
    const READ = { cmd: "worktree:triage-diff", payload: { repoName: REPO, tree: "alder" }, timeout: 120_000 };
    const ARGS = ["alder", "--repo", REPO, ...FP_ARGS, "--drop-only-copy", "--json"];

    test("goes ahead when the tree holds no files", async () => {
      fakeDaemon({ ok: true, data: { disposed: true } }, { "worktree:triage-diff": { ok: true, data: { files: [] } } });
      await cleanupDispose(ARGS, {});
      expect(sent).toEqual([READ, { cmd: "worktree:triage-dispose", payload: { repoName: REPO, tree: "alder", fingerprint: FP, discard: "classified", confirmOnlyCopy: true }, timeout: 120_000 }]);
      expect(io.stdout()).toBe(JSON.stringify({ disposed: true }, null, 2) + "\n");
    });

    test("is refused when the tree also holds uncommitted files", async () => {
      fakeDaemon({ ok: true, data: { disposed: true } }, { "worktree:triage-diff": { ok: true, data: { files: [{ path: "notes.md" }] } } });
      await expect(cleanupDispose(ARGS, {})).rejects.toThrow("exit 1");
      expect(sent).toEqual([READ]);
      expect(io.stdout()).toBe('{"error":"review-first"}\n');
    });

    test("is refused when the files cannot be read", async () => {
      fakeDaemon({ ok: true, data: { disposed: true } }, { "worktree:triage-diff": { ok: false, error: "diff-failed" } });
      await expect(cleanupDispose(ARGS, {})).rejects.toThrow("exit 2");
      expect(sent).toEqual([READ]);
      expect(io.stdout()).toBe('{"error":"diff-failed"}\n');
    });
  });

  test("a fingerprint with no MR state is sent as it was read", async () => {
    const fingerprint = { ...FP, mrState: null };
    fakeDaemon({ ok: true, data: { tree: "alder" } });
    await cleanupKeep(["alder", "--repo", REPO, "--fingerprint", JSON.stringify(fingerprint), "--json"], {});
    expect(sent[0]!.payload).toEqual({ repoName: REPO, tree: "alder", fingerprint });
  });

  const R = ["--repo", REPO];
  const USAGE: Array<[string, Handler, string[], string]> = [
    ["diff with no tree", cleanupDiff, R, "tree-required"],
    ["dispose with no tree", cleanupDispose, [...R, ...FP_ARGS], "tree-required"],
    ["keep with no tree", cleanupKeep, [...R, ...FP_ARGS], "tree-required"],
    ["push with no tree", cleanupPush, [...R, ...FP_ARGS], "tree-required"],
    ["remove with no tree", cleanupRemove, R, "tree-required"],
    ["diff with no repo", cleanupDiff, ["alder"], "repo-required"],
    ["dispose with no repo", cleanupDispose, ["alder", ...FP_ARGS], "repo-required"],
    ["keep with no repo", cleanupKeep, ["alder", ...FP_ARGS], "repo-required"],
    ["push with no repo", cleanupPush, ["alder", ...FP_ARGS], "repo-required"],
    ["remove with no repo", cleanupRemove, ["alder"], "repo-required"],
    ["a repo flag with no value", cleanupDispose, ["alder", ...FP_ARGS, "--repo"], "repo-required"],
    ["dispose with no fingerprint", cleanupDispose, ["alder", ...R], "fingerprint-required"],
    ["keep with no fingerprint", cleanupKeep, ["alder", ...R], "fingerprint-required"],
    ["push with no fingerprint", cleanupPush, ["alder", ...R], "fingerprint-required"],
    ["a fingerprint cut short", cleanupDispose, ["alder", ...R, "--fingerprint", '{"headSha":"a1"'], "fingerprint-invalid"],
    ["an empty fingerprint", cleanupKeep, ["alder", ...R, "--fingerprint", "{}"], "fingerprint-invalid"],
    ["a null fingerprint", cleanupKeep, ["alder", ...R, "--fingerprint", "null"], "fingerprint-invalid"],
    ["a fingerprint of the wrong types", cleanupPush, ["alder", ...R, "--fingerprint", JSON.stringify({ ...FP, dirtHash: 7 })], "fingerprint-invalid"],
    ["a fingerprint with no MR state key", cleanupPush, ["alder", ...R, "--fingerprint", '{"headSha":"a1","dirtHash":"b2"}'], "fingerprint-invalid"],
    ["a message with no value", cleanupPush, ["alder", ...R, ...FP_ARGS, "--commit-files", "--message"], "message-required"],
    ["an empty message", cleanupPush, ["alder", ...R, ...FP_ARGS, "--commit-files", "--message", " "], "message-required"],
    ["a message with nothing to commit", cleanupPush, ["alder", ...R, ...FP_ARGS, "--message", "x"], "message-needs-commit-files"],
    ["a value after the files switch", cleanupDispose, ["alder", ...R, ...FP_ARGS, "--discard-files", "false"], "unknown-argument"],
    ["a value after the only-copy switch", cleanupDispose, ["alder", ...R, ...FP_ARGS, "--drop-only-copy", "false"], "unknown-argument"],
    ["a message joined with an equals sign", cleanupPush, ["alder", ...R, ...FP_ARGS, "--commit-files", "--message=save the draft"], "unknown-argument"],
    ["a joined message with nothing to commit", cleanupPush, ["alder", ...R, ...FP_ARGS, "--message=x"], "unknown-argument"],
    ["a misspelled flag", cleanupPush, ["alder", ...R, ...FP_ARGS, "--commit-files", "--mesage", "save"], "unknown-argument"],
    ["a message without quotes", cleanupPush, ["alder", ...R, ...FP_ARGS, "--commit-files", "--message", "save", "the", "draft"], "unknown-argument"],
    ["another verb's flag", cleanupDispose, ["alder", ...R, ...FP_ARGS, "--commit-files"], "unknown-argument"],
    ["a switch on a verb that takes none", cleanupRemove, ["alder", ...R, "--discard-files"], "unknown-argument"],
    ["two trees", cleanupDispose, ["alder", "birch", ...R, ...FP_ARGS], "unknown-argument"],
    ["two repos", cleanupDispose, ["alder", ...R, "--repo", "other", ...FP_ARGS], "unknown-argument"],
  ];

  test.each(USAGE)("%s sends nothing", async (_name, run, args, error) => {
    fakeDaemon({ ok: true, data: {} });
    await expect(run([...args, "--json"], {})).rejects.toThrow("exit 1");
    expect(io.stdout()).toBe(JSON.stringify({ error }) + "\n");
    expect(sent).toEqual([]);
  });

  test.each(USAGE)("%s reads as a plain sentence", async (_name, run, args, error) => {
    fakeDaemon({ ok: true, data: {} });
    await expect(run(args, {})).rejects.toThrow("exit 1");
    expect(io.stdout()).toBe("");
    expect(io.stderr()).not.toContain(error);
    const words = io.stderr().split("\n").filter((l) => !l.startsWith("  next: "));
    expect(words.join("\n")).not.toContain("--");
    expect(io.stderr()).toContain("next: ");
  });

  test("a repo rt does not know sends nothing", async () => {
    fakeDaemon({ ok: true, data: {} });
    await expect(cleanupDiff(["alder", "--repo", "no-such-repo"], {})).rejects.toThrow("exit 1");
    expect(sent).toEqual([]);
    expect(io.stderr()).toStartWith("rt does not know a repo called no-such-repo\n");
  });

  test("a refusal under --json is the daemon's code, alone on stdout", async () => {
    fakeDaemon({ ok: false, error: "changed" });
    await expect(cleanupDispose(["alder", ...R, ...FP_ARGS, "--json"], {})).rejects.toThrow("exit 1");
    expect(io.stdout()).toBe('{"error":"changed"}\n');
    expect(io.stderr()).toBe("");
  });

  const REFUSALS: Array<[string, string]> = [
    ["changed", "[refused] alder changed since you looked at it\n  next: rt worktree triage\n"],
    ["review-first", "[refused] alder has uncommitted files you have not agreed to drop\n"],
    ["only-copy", "[refused] alder holds the only copy of its commits\n"],
    ["in-use", "[refused] Something is still running in alder\n"],
    ["cwds-unreadable", "[refused] rt could not check whether alder is in use\n"],
    ["detached", "[refused] alder is not on a branch, so there is nothing to push\n"],
    ["not-disposable:waiting", "[refused] rt does not offer that for alder\n"],
    ["not-keepable:safe", "[refused] rt does not offer that for alder\n"],
    ["not-pushable:safe", "[refused] rt does not offer that for alder\n"],
    ["not-broken", "[refused] rt does not offer that for alder\n"],
    ["discard-not-allowed", "[refused] rt does not offer that for alder\n"],
    ["mount-unavailable", "[refused] The disk alder lives on is not available\n"],
    ["dirty", "[refused] rt left alder alone  it has changes that are not committed\n"],
    ["staged-unsaved", "[refused] rt left alder alone  rt could not save its staged changes\n"],
    ["running-run:r7 at build", "[refused] rt left alder alone  a pipeline run is still working in it (run r7, at build)\n  next: rt runs abandon r7\n"],
    [`running-run:${runningRunDetail("r7", "build")}`, "[refused] rt left alder alone  a pipeline run is still working in it (run r7, at build)\n  next: rt runs abandon r7\n"],
    ["runs-unreadable", "[refused] rt left alder alone  rt could not check whether a pipeline run is using it\n  next: rt runs\n"],
    ["attended", "[refused] rt left alder alone  someone is working on its MR or PR right now\n"],
    ["no-trash", "[refused] rt left alder alone  rt could not keep a copy to bring it back from\n"],
    ["busy", "[refused] rt left alder alone  another rt operation is using it, try again in a moment\n"],
    ["remove-failed", "rt left alder alone\n  why: it could not be moved away, try again\n"],
    ["unpushed", "[refused] rt left alder alone  it has commits that are not merged or pushed\n"],
    ["push-failed:remote: denied\nerror: failed to push some refs\n", "The branch could not be pushed\nwhat git said:\n  remote: denied\n  error: failed to push some refs\n"],
    ["push-failed", "The branch could not be pushed\n"],
    ["commit-failed:fatal: no identity", "The files could not be committed\nwhat git said:\n  fatal: no identity\n"],
    ["diff-failed", "rt could not read what changed in alder\n"],
    ["tree-unknown", "rt has no worktree by that name\n  next: rt worktree triage\n"],
  ];

  test.each(REFUSALS)("%s reads as words on stderr", async (error, text) => {
    fakeDaemon({ ok: false, error });
    await expect(cleanupDispose(["alder", ...R, ...FP_ARGS], {})).rejects.toThrow(text.startsWith("[refused]") ? "exit 1" : "exit 2");
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe(text);
  });

  test("a failure exits 2 under --json too, a refusal 1", async () => {
    fakeDaemon({ ok: false, error: "push-failed:remote: denied" });
    await expect(cleanupDispose(["alder", ...R, ...FP_ARGS, "--json"], {})).rejects.toThrow("exit 2");
    expect(JSON.parse(io.stdout())).toEqual({ error: "push-failed:remote: denied" });
  });

  test("a daemon that is not running prints no envelope", async () => {
    fakeDaemon(null);
    await expect(cleanupKeep(["alder", ...R, ...FP_ARGS, "--json"], {})).rejects.toThrow("exit 1");
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toStartWith("The rt daemon is not running");
  });

  const DONE: Array<[string, Handler, string[], unknown, string]> = [
    ["keep", cleanupKeep, FP_ARGS, { tree: "alder" }, "[ok] alder kept  it comes back to the list if it changes\n"],
    ["push", cleanupPush, FP_ARGS, { row: { dirt: { kind: "none", files: [] } } }, "[ok] alder pushed\n"],
    ["push with files left behind", cleanupPush, FP_ARGS, { row: { dirt: { kind: "real", files: ["a.md"] } } }, "[ok] alder pushed  its uncommitted files are still only here\n"],
    ["remove", cleanupRemove, [], { removed: true }, "[ok] alder removed\n"],
    ["remove with no recovery note", cleanupRemove, [], { removed: true, trash: { path: "/t" } }, "[ok] alder removed  its files are in the trash at /t\n"],
    ["remove with files kept", cleanupRemove, [], { removed: true, trash: { path: "/t", keptUntil: "2027-01-02T10:00:00.000Z" } }, "[ok] alder removed  its files stay in the trash until 2027-01-02\n"],
    ["dispose with no copy kept", cleanupDispose, FP_ARGS, { disposed: true }, "[ok] alder cleaned up\n"],
    ["dispose with no recovery note", cleanupDispose, FP_ARGS, { disposed: true, trash: { path: "/t" } }, "[ok] alder cleaned up  restore cannot bring it back, but its files are in the trash at /t\n"],
    [
      "dispose",
      cleanupDispose,
      FP_ARGS,
      { disposed: true, trash: { path: "/pool/.trash/alder", keptUntil: "2027-01-02T10:00:00.000Z" } },
      "[ok] alder cleaned up  you can bring it back until 2027-01-02\n  next: rt worktree restore alder --repo github.com/acme/app\n",
    ],
  ];

  test.each(DONE)("%s says what happened", async (_name, run, flags, data, text) => {
    fakeDaemon({ ok: true, data });
    await run(["alder", ...R, ...flags], {});
    expect(io.stdout()).toBe(text);
    expect(io.stderr()).toBe("");
  });
});

describe("cleanup blocks", () => {
  const file = (over: Partial<WorktreeTriageDiffFile>): WorktreeTriageDiffFile => ({
    path: "src/cart.ts", status: "modified", diff: "-old\n+new", truncated: false, added: 1, removed: 1, totalLines: 2, ...over,
  });

  test("a diff lists every file, then shows each one", () => {
    const text = renderPlain(diffBlocks("alder", {
      files: [file({}), file({ path: "notes.md", status: "untracked", diff: "hello", added: 1, removed: 0, totalLines: 1 })],
    }));
    expect(text).toBe([
      "src/cart.ts  modified   +1 -1",
      "notes.md     untracked  +1 -0",
      "src/cart.ts:",
      "  -old",
      "  +new",
      "notes.md:",
      "  hello",
    ].join("\n") + "\n");
  });

  test("a diff says when it shows only part of a file, or of the list", () => {
    const text = renderPlain(diffBlocks("alder", { files: [file({ truncated: true, totalLines: 900 })], truncatedFiles: true }));
    expect(text).toContain("src/cart.ts (the first 2 of 900 lines):\n");
    expect(text).toContain("[warning] alder has more changed files than these\n");
  });

  test("a placeholder for an unreadable file is not called a partial diff", () => {
    const text = renderPlain(diffBlocks("alder", { files: [file({ path: "page.pen", diff: "(binary or larger than 1 MB)", truncated: true, totalLines: 1 })] }));
    expect(text).toContain("page.pen:\n  (binary or larger than 1 MB)\n");
  });

  test("an empty file is listed with no block of its own", () => {
    const text = renderPlain(diffBlocks("alder", { files: [file({ path: "empty.log", status: "untracked", diff: "", added: 0, removed: 0, totalLines: 0 })] }));
    expect(text).toBe("empty.log  untracked  +0 -0\n");
  });

  test("a tree with nothing uncommitted says so", () => {
    expect(renderPlain(diffBlocks("alder", { files: [] }))).toBe("[skipped] alder has no uncommitted files\n");
  });

  test("the restore command quotes a repo path with a space", () => {
    const text = renderPlain(disposedBlocks("alder", "/Users/me/my repos/app", { path: "/t", keptUntil: "2027-01-02T10:00:00.000Z" }));
    expect(text).toContain("next: rt worktree restore alder --repo '/Users/me/my repos/app'\n");
  });
});
