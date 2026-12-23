import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { execSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";
import { setSetting } from "../../settings/write.ts";
import { closeStateDb, getBranchCacheStore, type CacheEntry } from "../../state/index.ts";
import { branchOf } from "../../state/branch-cache.ts";
import * as registryModule from "../registry.ts";
import { loadRegistry, saveRegistry, type TreeRecord } from "../registry.ts";
import { branchExistsLocalAsync, listWorktreesAsync, remoteRefExists } from "../git-async.ts";
import { hasFreshAttendantLease } from "../lease.ts";
import {
  classifyDirtyAsync,
  disposeTree,
  LEAVE_GRACE_MS,
  STATUS_FAILED_BLOCKER,
  stoppedSessionNotice,
  type DisposeDeps,
} from "../dispose.ts";
import type { KillWorktreeOptions, StoppedSession, WorktreeKillResult } from "../../daemon/worktree-process-kill.ts";
import { departedAt } from "../departures.ts";
import { seedOrg } from "../../../packages/rt-client/test/org-fixture.ts";

const GIT_ID = "-c user.email=t@t -c user.name=t";

/** A repo whose initial commit carries a tracked `gen.txt` (the "generated" file). */
function makeRepo(): string {
  // realpathSync: git canonicalizes /var -> /private/var on macOS (Global Constraints)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-")));
  writeFileSync(join(dir, "gen.txt"), "alpha\nbeta\n");
  execSync(`git init -b main && git add gen.txt && git ${GIT_ID} commit -m init`, {
    cwd: dir,
    shell: "/bin/zsh",
    stdio: "pipe",
  });
  return dir;
}

/** Bare-clone `repo` as its own "origin" and fetch. Returns the bare repo path. */
function addBareOrigin(repo: string): string {
  const bare = join(realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-bare-"))), "o.git");
  execSync(
    `git clone --bare ${repo} ${bare} && git -C ${repo} remote add origin ${bare} && git -C ${repo} fetch origin`,
    { shell: "/bin/zsh", stdio: "pipe" },
  );
  return bare;
}

const IDENTITY = "test/acme";

/**
 * A bare-origin remote is a local filesystem path, which `deriveRepoIdentity`
 * can't normalize into an identity on its own (identity.ts: "bare local
 * paths are the main case" that returns null). Pin one via the machine
 * store's fork override so `rt.sync` reads for these test repos land
 * somewhere, and seed the org store so `setSetting(..., "org", ...)` has a
 * store to write instead of refusing.
 */
function seedIdentity(originUrl: string): void {
  setSetting("rt.repoIdentityOverrides", { [originUrl]: IDENTITY }, "machine");
  seedOrg({ org: "acme", username: "dev1", roles: { admins: ["dev1"], teams: {} } });
}

/** Add a worktree on a fresh branch cut from `base`, and return its (canonical) path. */
function addTree(repo: string, name: string, branch: string, base = "origin/main"): string {
  const path = join(repo, ".worktrees", name);
  execSync(`git -C ${repo} worktree add -b ${branch} ${path} ${base}`, {
    shell: "/bin/zsh",
    stdio: "pipe",
  });
  return path;
}

/** Poll until `cond` holds — for the detached reaper, which nobody awaits. */
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function commitIn(worktree: string, file: string, content: string): void {
  writeFileSync(join(worktree, file), content);
  execSync(`git add ${file} && git ${GIT_ID} commit -m change`, {
    cwd: worktree,
    shell: "/bin/zsh",
    stdio: "pipe",
  });
}

function register(repoName: string, rec: TreeRecord): TreeRecord {
  saveRegistry(repoName, [...loadRegistry(repoName), rec]);
  return rec;
}

function ephemeral(name: string, path: string, branch: string, extra: Partial<TreeRecord> = {}): TreeRecord {
  return {
    name,
    path,
    kind: "ephemeral",
    state: "claimed",
    branch,
    createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    ...extra,
  };
}

function writeLease(filename: string, body: unknown): void {
  const dir = join(process.env.HOME!, ".mattstack", "ci-attendants");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), typeof body === "string" ? body : JSON.stringify(body));
}

let priorHome: string | undefined;
beforeEach(() => {
  priorHome = process.env.HOME;
  closeStateDb();
});
afterEach(() => {
  const fixtureHome = process.env.HOME;
  closeStateDb();
  process.env.HOME = priorHome;
  if (fixtureHome && fixtureHome !== priorHome) rmSync(fixtureHome, { recursive: true, force: true });
});

describe("hasFreshAttendantLease", () => {
  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtlease-home-")));
  });

  test("no lease directory at all → false", () => {
    expect(hasFreshAttendantLease(42)).toBe(false);
  });

  test("fresh lease (real BOARD-10 shape) matches by filename suffix", () => {
    writeLease("acme-dev-42.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/42",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });
    expect(hasFreshAttendantLease(42)).toBe(true);
    expect(hasFreshAttendantLease(43)).toBe(false);
  });

  test("lease whose filename carries no iid still matches by the mr URL's trailing iid", () => {
    writeLease("attendant.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/77",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });
    expect(hasFreshAttendantLease(77)).toBe(true);
    expect(hasFreshAttendantLease(7)).toBe(false);
  });

  test("heartbeat older than ttlSeconds → stale", () => {
    writeLease("acme-dev-42.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/42",
      heartbeatAt: Date.now() - 400_000,
      ttlSeconds: 300,
    });
    expect(hasFreshAttendantLease(42)).toBe(false);
  });

  test("missing ttlSeconds falls back to 300s", () => {
    writeLease("acme-dev-9.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/9",
      heartbeatAt: Date.now() - 100_000,
    });
    expect(hasFreshAttendantLease(9)).toBe(true);

    writeLease("acme-dev-9.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/9",
      heartbeatAt: Date.now() - 400_000,
    });
    expect(hasFreshAttendantLease(9)).toBe(false);
  });

  test("ISO-string heartbeatAt is tolerated", () => {
    writeLease("acme-dev-5.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/5",
      heartbeatAt: new Date().toISOString(),
      ttlSeconds: 300,
    });
    expect(hasFreshAttendantLease(5)).toBe(true);
  });

  test("garbage files never block disposal", () => {
    writeLease("acme-dev-42.json", "{ not json at all");
    writeLease("acme-dev-43.json", { mr: 12345, heartbeatAt: "nonsense" });
    expect(hasFreshAttendantLease(42)).toBe(false);
    expect(hasFreshAttendantLease(43)).toBe(false);
  });

  test("`now` is injectable", () => {
    const heartbeatAt = 1_786_998_298_000;
    writeLease("acme-dev-42.json", {
      mr: "https://gitlab.com/acme/acme-dev/-/merge_requests/42",
      heartbeatAt,
      ttlSeconds: 300,
    });
    expect(hasFreshAttendantLease(42, heartbeatAt + 1_000)).toBe(true);
    expect(hasFreshAttendantLease(42, heartbeatAt + 300_001)).toBe(false);
  });
});

describe("classifyDirtyAsync", () => {
  test("a folder left with only ignored files is clean, though git's untracked cache still lists it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-cache-")));
    const git = (args: string) => execSync(`git -c user.email=t@t -c user.name=t ${args}`, { cwd: dir, encoding: "utf8" });
    writeFileSync(join(dir, ".gitignore"), "gen/ignored\n");
    git("init -q -b main");
    git("config core.untrackedCache true");
    git("add .gitignore");
    git("commit -qm init");
    mkdirSync(join(dir, "gen", "ignored"), { recursive: true });
    mkdirSync(join(dir, "gen", "left"), { recursive: true });
    writeFileSync(join(dir, "gen", "ignored", "a.txt"), "ignored\n");
    writeFileSync(join(dir, "gen", "left", "b.txt"), "leftover\n");
    // git trusts a cached folder listing only once the folder is older than the index.
    execSync("find . -path ./.git -prune -o -exec touch -t 202601010101 {} +", { cwd: dir });
    git("status --porcelain");
    rmSync(join(dir, "gen", "left"), { recursive: true });
    expect(git("--no-optional-locks status --porcelain")).toBe("?? gen/\n");

    expect(await classifyDirtyAsync(dir)).toEqual({ discard: [], blockers: [] });
  });

  let repo: string;
  let tree: string;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-home-")));
    closeStateDb();
    repo = makeRepo();
    seedIdentity(addBareOrigin(repo));
    tree = addTree(repo, "tree-a", "feature-a");
  });

  test("clean tree classifies as nothing at all", async () => {
    const result = await classifyDirtyAsync(tree);
    expect(result.discard).toEqual([]);
    expect(result.blockers).toEqual([]);
  });

  test("untracked file is a blocker", async () => {
    writeFileSync(join(tree, "scratch.txt"), "hi\n");
    const result = await classifyDirtyAsync(tree);
    expect(result.blockers).toEqual(["scratch.txt"]);
    expect(result.discard).toEqual([]);
  });

  test("declared generated file with whitespace-only drift is discardable", async () => {
    setSetting("rt.sync", { autoResolve: [{ glob: "gen.txt", strategy: "theirs" }] }, "org", {
      repoIdentity: IDENTITY,
    });
    writeFileSync(join(tree, "gen.txt"), "alpha  \nbeta\n");

    const result = await classifyDirtyAsync(tree);
    expect(result.discard).toEqual(["gen.txt"]);
    expect(result.blockers).toEqual([]);
  });

  test("declared generated file with a substantive edit is a blocker", async () => {
    setSetting("rt.sync", { autoResolve: [{ glob: "gen.txt", strategy: "theirs" }] }, "org", {
      repoIdentity: IDENTITY,
    });
    writeFileSync(join(tree, "gen.txt"), "alpha\nbeta\ngamma\n");

    const result = await classifyDirtyAsync(tree);
    expect(result.discard).toEqual([]);
    expect(result.blockers).toEqual(["gen.txt"]);
  });

  test("undeclared modified file is a blocker even when whitespace-only", async () => {
    writeFileSync(join(tree, "gen.txt"), "alpha  \nbeta\n");
    const result = await classifyDirtyAsync(tree);
    expect(result.blockers).toEqual(["gen.txt"]);
  });

  test("a failing git status fails CLOSED, never clean", async () => {
    const gone = join(tree, "nope", "not-a-worktree");
    const result = await classifyDirtyAsync(gone);
    expect(result.blockers).toEqual([STATUS_FAILED_BLOCKER]);
    expect(result.discard).toEqual([]);

    // Same for a directory git refuses to read as a repo.
    const notARepo = realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-bare-dir-")));
    const outside = await classifyDirtyAsync(notARepo);
    expect(outside.blockers).toEqual([STATUS_FAILED_BLOCKER]);
  });
});

describe("disposeTree", () => {
  const repoName = "acme";
  let repo: string;
  let bare: string;
  let events: Array<{ type: string; data: unknown }>;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-home-")));
    closeStateDb();
    repo = makeRepo();
    bare = addBareOrigin(repo);
    seedIdentity(bare);
    events = [];
  });

  function makeDeps(overrides: Partial<DisposeDeps> = {}): DisposeDeps {
    return {
      repoName,
      repoPath: repo,
      cacheEntries: {},
      emit: (type, data) => events.push({ type, data }),
      log: { info: () => {}, warn: () => {} },
      killProcesses: false,
      findRunningRun: () => ({ kind: "none" }),
      ...overrides,
    };
  }

  test("kind=main refuses even under force", async () => {
    const rec = register(repoName, {
      name: "main",
      path: repo,
      kind: "main",
      branch: "main",
      createdAt: new Date().toISOString(),
    });

    const result = await disposeTree(makeDeps(), rec, { force: true });
    expect(result).toEqual({ disposed: false, refusal: "kind-main" });
    expect(existsSync(repo)).toBe(true);
    expect(loadRegistry(repoName).length).toBe(1);
  });

  test("kind=unmanaged refuses even under force", async () => {
    const path = addTree(repo, "theirs", "someone-else");
    const rec = register(repoName, {
      name: "theirs",
      path,
      kind: "unmanaged",
      branch: "someone-else",
      createdAt: new Date().toISOString(),
    });

    const result = await disposeTree(makeDeps(), rec, { force: true });
    expect(result).toEqual({ disposed: false, refusal: "kind-unmanaged" });
    expect(existsSync(path)).toBe(true);
  });

  test("dirty tracked file refuses with \"dirty\"", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "dirty" });
    expect(existsSync(path)).toBe(true);
  });

  test("--force disposes a dirty tree", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, { force: true });
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("whitespace-only drift in a declared generated file does not refuse", async () => {
    setSetting("rt.sync", { autoResolve: [{ glob: "gen.txt", strategy: "theirs" }] }, "org", {
      repoIdentity: IDENTITY,
    });
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "alpha  \nbeta\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
    const disposed = events.find((e) => e.type === "worktree:disposed");
    expect(disposed).toBeDefined();
    expect((disposed!.data as { discarded: string[] }).discarded).toEqual(["gen.txt"]);
  });

  test("unpushed commit refuses with \"unpushed\"", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "local only\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);

    const forced = await disposeTree(makeDeps(), rec, { force: true });
    expect(forced).toMatchObject({ disposed: true });
  });

  test("pushed branch with no MR disposes via the origin/<branch> anchor", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "pushed\n");
    execSync(`git -C ${path} push origin feature-a && git -C ${repo} fetch origin`, {
      shell: "/bin/zsh",
      stdio: "pipe",
    });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toMatchObject({ disposed: true });

    // worktree, branch, and registry entry all gone
    expect(existsSync(path)).toBe(false);
    expect((await listWorktreesAsync(repo))!.some((w) => w.path === path)).toBe(false);
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(false);
    expect(loadRegistry(repoName).length).toBe(0);

    const disposed = events.find((e) => e.type === "worktree:disposed");
    expect(disposed).toBeDefined();
    expect((disposed!.data as { tree: string }).tree).toBe("tree-a");
  });

  test("a merged tree auto-disposes regardless of local ancestry", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "squash-merged upstream\n");
    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a merged MR with an unresolvable head sha falls back to the anchor (clean tree: still disposes)", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const deps = makeDeps({
      cacheEntries: {
        "feature-a": { mr: { iid: 42, sha: "0".repeat(40), state: "merged" }, repoName },
      },
    });
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a merged MR with no cached sha falls back to the anchor (clean tree: still disposes)", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const deps = makeDeps({ cacheEntries: { "feature-a": { mr: { iid: 42, state: "merged" }, repoName } } });
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a sha-less merged entry cannot vouch for local-only commits — the anchor refuses", async () => {
    // The reused-branch hazard: a stale branch-keyed "merged" entry (or one
    // predating the sha field) says nothing about THIS tree's commits.
    // Trusting it here would delete committed work the merge never saw.
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "local only\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: null, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toMatchObject({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);
  });

  test("commits made after the merged MR's head are not covered — the anchor refuses", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "in the MR\n");
    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    commitIn(path, "later.txt", "diverged from the merged head\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toMatchObject({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);
  });

  /** Push feature-a at one commit, then advance origin/main past it and pull that into the tree. */
  function treePastItsPushedBranch(): { path: string; mergedSha: string } {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "in the MR\n");
    const mergedSha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    execSync(`git -C ${path} push origin feature-a`, { shell: "/bin/zsh", stdio: "pipe" });
    execSync(`git -C ${repo} merge --ff-only feature-a`, { shell: "/bin/zsh", stdio: "pipe" });
    commitIn(repo, "later-on-main.txt", "landed after the merge\n");
    execSync(`git -C ${repo} push origin main && git -C ${repo} fetch origin`, { shell: "/bin/zsh", stdio: "pipe" });
    execSync(`git -C ${path} merge --ff-only origin/main`, { shell: "/bin/zsh", stdio: "pipe" });
    return { path, mergedSha };
  }

  test("a tree that pulled main past its merged branch disposes despite a stale origin/<branch>", async () => {
    const { path, mergedSha } = treePastItsPushedBranch();
    execSync(`git -C ${bare} branch -D feature-a`, { shell: "/bin/zsh", stdio: "pipe" });
    expect(await remoteRefExists(path, "feature-a")).toBe(true);
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: mergedSha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a stale origin/<branch> never vouches for local-only commits past main", async () => {
    const { path, mergedSha } = treePastItsPushedBranch();
    commitIn(path, "local.txt", "never pushed\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: mergedSha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);
  });

  test("main vouching for HEAD never lets dispose delete a branch holding unpushed commits", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "pushed\n");
    execSync(`git -C ${path} push origin feature-a`, { shell: "/bin/zsh", stdio: "pipe" });
    commitIn(path, "local.txt", "never pushed\n");
    commitIn(repo, "later-on-main.txt", "main moved on\n");
    execSync(`git -C ${repo} push origin main && git -C ${repo} fetch origin`, { shell: "/bin/zsh", stdio: "pipe" });
    execSync(`git -C ${path} checkout --detach origin/main`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(true);
  });

  test("a merged MR covering HEAD never lets dispose delete a branch holding a commit the MR lacks", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "in the MR\n");
    const mergedSha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    commitIn(path, "later.txt", "never pushed, never merged\n");
    execSync(`git -C ${path} checkout --detach ${mergedSha}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: mergedSha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(true);
  });

  /** feature-a's one commit, cherry-picked onto a moved main and landed there: what a rebase-then-merge leaves. */
  function rebasedAndMerged(path: string): string {
    commitIn(path, "new.txt", "rebased before merge\n");
    commitIn(repo, "other.txt", "main moved on\n");
    execSync(
      `git -C ${repo} checkout -q -b rebased && git -C ${repo} ${GIT_ID} cherry-pick feature-a && git -C ${repo} push -q origin rebased:main && git -C ${repo} checkout -q main && git -C ${repo} fetch -q origin`,
      { shell: "/bin/zsh", stdio: "pipe" },
    );
    return execSync(`git -C ${repo} rev-parse rebased`, { encoding: "utf8" }).trim();
  }

  test("a tree rebased before its MR merged disposes on the patch-identical check", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const mrSha = rebasedAndMerged(path);
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: mrSha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a rebased-and-merged HEAD never lets dispose delete a branch holding a commit the MR lacks", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const mrSha = rebasedAndMerged(path);
    commitIn(path, "later.txt", "never pushed, never merged\n");
    execSync(`git -C ${path} checkout --detach HEAD~1`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: mrSha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(true);
  });

  test("a local branch named origin/main never vouches for unpushed commits", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "local.txt", "never pushed\n");
    execSync(`git -C ${repo} branch origin/main feature-a`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);
  });

  test("a squash-merged tree with its source branch deleted disposes", async () => {
    // Squash-merged upstream, source branch deleted: the tip is an ancestor of
    // nothing the remote still has, so only the merge state proves containment.
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "squash-merged upstream\n");
    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    expect(await remoteRefExists(path, "feature-a")).toBe(false);

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, { auto: false });
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a merged MR with a dirty tree still refuses \"dirty\"; --force disposes", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "wip.txt"), "uncommitted\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({ disposed: false, refusal: "dirty" });
    expect(existsSync(path)).toBe(true);

    const forced = await disposeTree(deps, rec, { force: true });
    expect(forced).toMatchObject({ disposed: true });
  });

  test("manual disposal with an OPEN MR still uses the remote anchor", async () => {
    // An open MR's head sha would happily contain HEAD; the tree is still the
    // author's live work, so it must be judged on what is actually pushed.
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "not pushed yet\n");
    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha, state: "opened" }, repoName } },
    });
    const result = await disposeTree(deps, rec, { auto: false });
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);
  });

  test("a running pipeline run anchored at the tree refuses with \"running-run\"", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({
      findRunningRun: (worktree) =>
        worktree === path ? { kind: "match", run: { id: "run-1", currentStage: "implement" } } : { kind: "none" },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({
      disposed: false,
      refusal: "running-run",
      detail: "running run run-1 at implement; rt runs abandon run-1",
    });
    expect(existsSync(path)).toBe(true);

    const forced = await disposeTree(deps, rec, { force: true });
    expect(forced).toMatchObject({ disposed: true });
  });

  test("acceptDirty disposes a dirty tree unforced, and the dirt travels into the trash", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    mkdirSync(join(path, ".visual"));
    writeFileSync(join(path, ".visual", "a b.png"), "x");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, { acceptDirty: true });
    if (!result.disposed) throw new Error(`expected disposed, got ${result.refusal}`);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(result.trash!.path, ".visual", "a b.png"), "utf8")).toBe("x");
    expect(readFileSync(join(result.trash!.path, "gen.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n");
    const manifest = JSON.parse(readFileSync(join(result.trash!.path, "manifest.json"), "utf8"));
    expect(manifest.reason).toBe("manual");
  });

  test("a dispose whose recovery note cannot be written promises no restore date", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    mkdirSync(join(path, "manifest.json"));
    writeFileSync(join(path, "manifest.json", "x"), "x");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, { acceptDirty: true });
    expect(result).toEqual({ disposed: true, trash: { path: expect.stringContaining("tree-a-") } });
    expect(existsSync(path)).toBe(false);
  });

  test("acceptDirty skips only the dirty guard: containment still refuses", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "local only\n");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, { acceptDirty: true });
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
    expect(existsSync(path)).toBe(true);
  });

  test("acceptDirty skips only the dirty guard: a running run still refuses", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({ findRunningRun: () => ({ kind: "match", run: { id: "run-1", currentStage: "implement" } }) });
    const result = await disposeTree(deps, rec, { acceptDirty: true });
    expect(result).toMatchObject({ disposed: false, refusal: "running-run" });
    expect(existsSync(path)).toBe(true);
  });

  test("requireRetention refuses \"no-trash\" when the retention store is unusable, touching nothing", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    writeFileSync(join(repo, ".worktrees", ".trash"), "not a directory");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, { acceptDirty: true, requireRetention: true });
    expect(result).toEqual({ disposed: false, refusal: "no-trash" });
    expect(readFileSync(join(path, "gen.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n");
    expect(loadRegistry(repoName).length).toBe(1);

    const forced = await disposeTree(makeDeps(), rec, { force: true, requireRetention: true });
    expect(forced).toEqual({ disposed: false, refusal: "no-trash" });
    expect(existsSync(path)).toBe(true);
  });

  test("without requireRetention an unusable retention store still falls back to the sibling trash", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(repo, ".worktrees", ".trash"), "not a directory");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("guard order: unpushed is reported before running-run", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "local only\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({ findRunningRun: () => ({ kind: "match", run: { id: "run-1", currentStage: "implement" } }) });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
  });

  test("guard order: running-run is reported before attended", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    writeLease("acme-42.json", {
      mr: "https://gitlab.com/acme/acme/-/merge_requests/42",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: null }, repoName } },
      findRunningRun: () => ({ kind: "match", run: { id: "run-1", currentStage: "implement" } }),
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toMatchObject({ disposed: false, refusal: "running-run" });
  });

  test("findRunningRun reporting no match lets disposal proceed normally", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "pushed\n");
    execSync(`git -C ${path} push origin feature-a && git -C ${repo} fetch origin`, {
      shell: "/bin/zsh",
      stdio: "pipe",
    });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toMatchObject({ disposed: true });
  });

  // Regression: a scan that could not finish (an unreadable run DB) must not
  // read as "nothing running" -- disposal fails closed rather than deleting
  // a worktree the scan failed to check.
  test("a run scan that could not finish refuses with \"runs-unreadable\", never proceeds", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "pushed\n");
    execSync(`git -C ${path} push origin feature-a && git -C ${repo} fetch origin`, {
      shell: "/bin/zsh",
      stdio: "pipe",
    });
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const deps = makeDeps({ findRunningRun: () => ({ kind: "incomplete" }) });
    const result = await disposeTree(deps, rec, {});
    expect(result).toMatchObject({ disposed: false, refusal: "runs-unreadable" });
    expect(existsSync(path)).toBe(true);
  });

  test("a fresh attendant lease on the joined MR refuses with \"attended\"", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    writeLease("acme-42.json", {
      mr: "https://gitlab.com/acme/acme/-/merge_requests/42",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: null }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toEqual({ disposed: false, refusal: "attended" });
    expect(existsSync(path)).toBe(true);

    const forced = await disposeTree(deps, rec, { force: true });
    expect(forced).toMatchObject({ disposed: true });
  });

  test("a stale attendant lease does not refuse", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    writeLease("acme-42.json", {
      mr: "https://gitlab.com/acme/acme/-/merge_requests/42",
      heartbeatAt: Date.now() - 400_000,
      ttlSeconds: 300,
    });

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: null }, repoName } },
    });
    const result = await disposeTree(deps, rec, {});
    expect(result).toMatchObject({ disposed: true });
  });

  test("auto disposal of a just-claimed tree refuses with \"grace\"; explicit disposal proceeds", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date().toISOString(),
    }));

    const auto = await disposeTree(makeDeps(), rec, { auto: true });
    expect(auto).toEqual({ disposed: false, refusal: "grace" });
    expect(existsSync(path)).toBe(true);

    const explicit = await disposeTree(makeDeps(), rec, { auto: false });
    expect(explicit).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a claim older than the 10-minute grace window auto-disposes", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 11 * 60_000).toISOString(),
    }));

    const result = await disposeTree(makeDeps(), rec, { auto: true });
    expect(result).toMatchObject({ disposed: true });
  });

  test("a cache entry with no repoName still joins its MR", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    writeLease("acme-42.json", {
      mr: "https://gitlab.com/acme/acme/-/merge_requests/42",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });

    const deps = makeDeps({ cacheEntries: { "feature-a": { mr: { iid: 42, sha: null } } } });
    expect(await disposeTree(deps, rec, {})).toEqual({ disposed: false, refusal: "attended" });
  });

  test("a cache entry attributed to another repo does not join", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    writeLease("other-42.json", {
      mr: "https://gitlab.com/other/other/-/merge_requests/42",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });

    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha: null }, repoName: "other-repo" } },
    });
    expect(await disposeTree(deps, rec, {})).toMatchObject({ disposed: true });
  });

  test("a failing git status refuses \"dirty\" rather than disposing", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, {
      ...ephemeral("tree-a", path, "feature-a"),
      path: join(path, "gone", "missing"),
    });

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "dirty" });
    expect(existsSync(path)).toBe(true);
    expect(loadRegistry(repoName).length).toBe(1);
  });

  test("a tree that cannot be renamed refuses \"remove-failed\" and keeps the registry row", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    // A rename needs write permission on the PARENT: a read-only .worktrees is
    // the mechanical, transient failure that stands in for a busy/held tree.
    const root = join(repo, ".worktrees");
    chmodSync(root, 0o555);

    try {
      const result = await disposeTree(makeDeps(), rec, { force: true });
      expect(result).toEqual({ disposed: false, refusal: "remove-failed" });
      // Nothing downstream of the rename ran: the tree, its branch, and its
      // registry row are all still there for the retry.
      expect(existsSync(path)).toBe(true);
      expect(loadRegistry(repoName).length).toBe(1);
      expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(true);
      expect((await listWorktreesAsync(repo))!.some((w) => w.path === path)).toBe(true);
      expect(events.length).toBe(0);
    } finally {
      chmodSync(root, 0o755);
    }
  });

  test("disposal retires the tree into .worktrees/.trash — stripped, recoverable, unlinked", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    // Gitignored human-authored content (the RT-51 loss) plus a reinstallable.
    mkdirSync(join(path, ".local-dev"));
    writeFileSync(join(path, ".local-dev", "spec.md"), "the plan\n");
    mkdirSync(join(path, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(path, "node_modules", "dep", "index.js"), "//\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, { force: true });
    expect(result.disposed).toBe(true);
    if (!result.disposed) throw new Error("expected disposed");

    // The outcome names where the tree went and how long it survives.
    const trash = result.trash!;
    expect(dirname(trash.path)).toBe(join(repo, ".worktrees", ".trash"));
    expect(basename(trash.path)).toMatch(/^tree-a-\d+$/);
    expect(Date.parse(trash.keptUntil!)).toBeGreaterThan(Date.now());

    // Gone from its own path, recoverable in the store — human files intact.
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(trash.path, ".local-dev", "spec.md"), "utf8")).toBe("the plan\n");
    expect(existsSync(join(trash.path, "gen.txt"))).toBe(true);

    // The registration, branch, and registry row all went with it — the
    // retained copy is plain files, not a worktree git knows about.
    expect((await listWorktreesAsync(repo))!.some((w) => w.path === path)).toBe(false);
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(false);
    expect(loadRegistry(repoName).length).toBe(0);
    expect(events.some((e) => e.type === "worktree:disposed")).toBe(true);

    // …and the detached strip eats the reinstallables without anyone awaiting it.
    await waitFor(() => !existsSync(join(trash.path, "node_modules")));
    expect(existsSync(join(trash.path, ".local-dev"))).toBe(true);
  });

  test("guard order: dirty is reported before unpushed", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "local only\n");
    writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "dirty" });
  });

  test("guard order: attended is reported before grace", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date().toISOString(),
    }));
    writeLease("acme-42.json", {
      mr: "https://gitlab.com/acme/acme/-/merge_requests/42",
      heartbeatAt: Date.now(),
      ttlSeconds: 300,
    });

    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const deps = makeDeps({
      cacheEntries: { "feature-a": { mr: { iid: 42, sha, state: "merged" }, repoName } },
    });
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toEqual({ disposed: false, refusal: "attended" });
  });

  test("killProcesses wiring runs the killer without disturbing disposal", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps({ killProcesses: true }), rec, {});
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  describe("stopped sessions", () => {
    function setup(identity: unknown, notifyImpl?: (post: { room: string; body: string }) => Promise<void>) {
      const path = addTree(repo, "tree-a", "feature-a");
      const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
      const killOpts: KillWorktreeOptions[] = [];
      const posts: Array<{ room: string; body: string; treeExisted: boolean }> = [];
      const warns: unknown[][] = [];
      const deps = makeDeps({
        killProcesses: true,
        killWorktree: async (_p: string, opts: KillWorktreeOptions): Promise<WorktreeKillResult> => {
          killOpts.push(opts);
          return {
            terminated: [],
            stoppedSessions: [{ pid: 601, label: "claude", cwd: path, identity: identity as never }],
          };
        },
        notify: async (post) => {
          posts.push({ ...post, treeExisted: existsSync(path) });
          if (notifyImpl) await notifyImpl(post);
        },
        log: { info: () => {}, warn: (...a: unknown[]) => { warns.push(a); } },
      });
      return { path, rec, deps, killOpts, posts, warns };
    }
    const ident = { sessionId: "s-1", handle: "remy.k3f9", name: "Remy", pane: "p7", rooms: ["mattstack", "herd-x"] };

    test("registered trees other than the disposed one go to the kill as excludePaths", async () => {
      const { rec, deps, killOpts, path } = setup(ident);
      const nested = join(path, "nested-tree");
      const other = addTree(repo, "tree-b", "feature-b");
      register(repoName, ephemeral("nested", nested, "feature-n"));
      register(repoName, ephemeral("tree-b", other, "feature-b"));
      await disposeTree(deps, rec, { auto: true, stopSessions: { why: "PR #1087 merged" } });
      expect(killOpts[0]?.excludePaths).toEqual([nested, other]);
    });

    test("stopSessions turns on the session stop, logs it and posts to each room after retire", async () => {
      const { rec, deps, killOpts, posts, warns } = setup(ident);
      const result = await disposeTree(deps, rec, { auto: true, stopSessions: { why: "PR #1087 merged" } });
      expect(result).toMatchObject({ disposed: true });
      expect(killOpts[0]?.stopSessionsInside).toBe(true);
      expect(warns.length).toBe(1);
      expect(warns[0]![0]).toMatchObject({ pid: 601, sessionId: "s-1", handle: "remy.k3f9", name: "Remy", pane: "p7", tree: "tree-a" });
      expect(String(warns[0]![1])).toContain("Remy");
      expect(String(warns[0]![1])).not.toContain("remy.k3f9");
      expect(posts.map((p) => p.room)).toEqual(["mattstack", "herd-x"]);
      const trashPath = result.disposed && result.trash ? result.trash.path : null;
      expect(trashPath).not.toBeNull();
      for (const p of posts) {
        expect(p.treeExisted).toBe(false);
        expect(p.body).toContain("Remy");
        expect(p.body).not.toContain("remy.k3f9");
        expect(p.body).toContain("tree-a");
        expect(p.body).toContain("PR #1087 merged");
        expect(p.body).toContain(trashPath!);
      }
    });

    test("manual dispose keeps sessions spared and never notifies", async () => {
      const { rec, deps, killOpts, posts } = setup(ident);
      await disposeTree(deps, rec, {});
      expect(killOpts[0]?.stopSessionsInside ?? false).toBe(false);
      expect(posts.length).toBe(0);
    });

    test("a session with no identity is logged by pid and posted nowhere", async () => {
      const { rec, deps, posts, warns } = setup(null);
      const result = await disposeTree(deps, rec, { auto: true, stopSessions: { why: "PR #1087 merged" } });
      expect(result).toMatchObject({ disposed: true });
      expect(warns.length).toBe(1);
      expect(String(warns[0]![1])).toContain("pid 601 (claude)");
      expect(posts.length).toBe(0);
    });

    test("a retire that refuses still announces the stopped session, refusal-aware", async () => {
      const { path, rec, deps, posts } = setup(ident);
      deps.retireTree = async () => ({ ok: false, err: new Error("held") }) as never;
      const result = await disposeTree(deps, rec, { auto: true, stopSessions: { why: "PR #1087 merged" } });
      expect(result).toEqual({ disposed: false, refusal: "remove-failed" });
      expect(existsSync(path)).toBe(true);
      expect(posts.map((p) => p.room)).toEqual(["mattstack", "herd-x"]);
      for (const p of posts) expect(p.body).toContain("did not finish (remove-failed)");
    });

    test("a throwing notify does not fail the dispose", async () => {
      const { rec, deps, warns } = setup(ident, async () => { throw new Error("chat down"); });
      const result = await disposeTree(deps, rec, { auto: true, stopSessions: { why: "PR #1087 merged" } });
      expect(result).toMatchObject({ disposed: true });
      expect(warns.some((w) => (w[0] as { err?: unknown }).err !== undefined)).toBe(true);
    });
  });

  describe("askSessions", () => {
    const why = "PR #1144 merged";
    const t0 = Date.parse("2026-11-14T12:00:00.000Z");

    function session(pid: number, sessionId: string | null, cwd: string): StoppedSession {
      return { pid, label: "claude", cwd, identity: sessionId ? { sessionId, rooms: ["mattstack"] } : null };
    }

    function setup() {
      const path = addTree(repo, "tree-a", "feature-a");
      const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
      const killOpts: KillWorktreeOptions[] = [];
      const state = { inside: [] as StoppedSession[], nowMs: t0, insideCalls: 0 };
      const deps = makeDeps({
        killProcesses: true,
        clock: () => new Date(state.nowMs),
        agentsInside: async () => {
          state.insideCalls++;
          return state.inside;
        },
        killWorktree: async (_p: string, opts: KillWorktreeOptions): Promise<WorktreeKillResult> => {
          killOpts.push(opts);
          return { terminated: [], stoppedSessions: opts.stopSessionsInside ? state.inside : [] };
        },
      });
      const current = () => loadRegistry(repoName).find((t) => t.path === path);
      return { path, rec, deps, killOpts, state, current };
    }

    test("first merge pass with a session inside marks leaving, records the departure and kills nothing", async () => {
      const { path, rec, deps, killOpts, state, current } = setup();
      state.inside = [session(601, "s-1", path)];
      const result = await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      expect(result).toEqual({ disposed: false, refusal: "leaving" });
      expect(killOpts.length).toBe(0);
      expect(existsSync(path)).toBe(true);
      expect(current()?.leaving).toEqual({ why, since: new Date(t0).toISOString() });
      expect(departedAt(path, "s-1")).toBe(new Date(t0).toISOString());
      expect(events).toContainEqual({ type: "worktree:leaving", data: { repo: repoName, tree: "tree-a", path, why } });
    });

    test("next pass with nobody inside disposes", async () => {
      const { path, rec, deps, killOpts, state, current } = setup();
      state.inside = [session(601, "s-1", path)];
      await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      state.inside = [];
      state.nowMs = t0 + 30_000;
      const result = await disposeTree(deps, current()!, { auto: true, askSessions: { why } });
      expect(result).toMatchObject({ disposed: true });
      expect(killOpts.length).toBe(1);
      expect(killOpts[0]).not.toHaveProperty("killDepartedChildren");
      expect(killOpts[0]?.stopSessionsInside ?? false).toBe(false);
      expect(current()).toBeUndefined();
    });

    test("a session that left keeps its MCP servers: dispose spares the family of an agent outside the tree", async () => {
      const { path, rec, deps, killOpts, state, current } = setup();
      state.inside = [session(601, "s-1", path)];
      await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      state.inside = [];
      state.nowMs = t0 + 30_000;
      await disposeTree(deps, current()!, { auto: true, askSessions: { why } });
      expect(killOpts.length).toBe(1);
      expect(killOpts[0]).not.toHaveProperty("killDepartedChildren");
    });

    test("a pass inside the grace with the session still inside keeps the tree", async () => {
      const { path, rec, deps, killOpts, state, current } = setup();
      state.inside = [session(601, "s-1", path)];
      await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      state.nowMs = t0 + LEAVE_GRACE_MS - 1;
      const result = await disposeTree(deps, current()!, { auto: true, askSessions: { why } });
      expect(result).toEqual({ disposed: false, refusal: "leaving" });
      expect(killOpts.length).toBe(0);
      expect(existsSync(path)).toBe(true);
      expect(current()?.leaving?.since).toBe(new Date(t0).toISOString());
      expect(events.filter((e) => e.type === "worktree:leaving").length).toBe(1);
    });

    test("a pass after 180000 ms with a session still inside disposes with stopSessions", async () => {
      const posts: Array<{ room: string; body: string }> = [];
      const { path, rec, deps, killOpts, state, current } = setup();
      deps.notify = async (post) => { posts.push(post); };
      state.inside = [session(601, "s-1", path)];
      await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      state.nowMs = t0 + 180_000;
      const result = await disposeTree(deps, current()!, { auto: true, askSessions: { why } });
      expect(result).toMatchObject({ disposed: true });
      expect(killOpts.length).toBe(1);
      expect(killOpts[0]?.stopSessionsInside).toBe(true);
      expect(killOpts[0]).not.toHaveProperty("killDepartedChildren");
      expect(posts.length).toBe(1);
      expect(posts[0]?.body).toContain(why);
    });

    test("two sessions inside: one leaves, the other is still inside at grace; only the remaining one is stopped", async () => {
      const posts: Array<{ room: string; body: string }> = [];
      const { path, rec, deps, killOpts, state, current } = setup();
      deps.notify = async (post) => { posts.push(post); };
      state.inside = [session(601, "s-1", path), session(602, "s-2", path)];
      await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      state.inside = [session(602, "s-2", path)];
      state.nowMs = t0 + 60_000;
      expect(await disposeTree(deps, current()!, { auto: true, askSessions: { why } })).toEqual({ disposed: false, refusal: "leaving" });
      state.nowMs = t0 + LEAVE_GRACE_MS;
      const result = await disposeTree(deps, current()!, { auto: true, askSessions: { why } });
      expect(result).toMatchObject({ disposed: true });
      expect(killOpts.length).toBe(1);
      expect(killOpts[0]).toMatchObject({ stopSessionsInside: true });
      expect(killOpts[0]).not.toHaveProperty("killDepartedChildren");
      expect(posts.length).toBe(1);
      expect(departedAt(path, "s-1")).toBe(new Date(t0).toISOString());
      expect(departedAt(path, "s-2")).toBe(new Date(t0).toISOString());
    });

    test("a session first seen during the grace has its departure recorded then", async () => {
      const { path, rec, deps, state, current } = setup();
      state.inside = [session(601, "s-1", path), session(603, null, path)];
      await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      state.inside = [session(601, "s-1", path), session(602, "s-2", path)];
      state.nowMs = t0 + 60_000;
      await disposeTree(deps, current()!, { auto: true, askSessions: { why } });
      expect(departedAt(path, "s-1")).toBe(new Date(t0).toISOString());
      expect(departedAt(path, "s-2")).toBe(new Date(t0 + 60_000).toISOString());
    });

    test("no session inside on the first pass disposes at once", async () => {
      const { path, rec, deps, killOpts, current } = setup();
      const result = await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      expect(result).toMatchObject({ disposed: true });
      expect(killOpts.length).toBe(1);
      expect(killOpts[0]).not.toHaveProperty("killDepartedChildren");
      expect(killOpts[0]?.stopSessionsInside ?? false).toBe(false);
      expect(existsSync(path)).toBe(false);
      expect(current()).toBeUndefined();
      expect(events.some((e) => e.type === "worktree:leaving")).toBe(false);
    });

    test("a leaving mark that fails to save asks nobody and is set by the next pass", async () => {
      const { path, rec, deps, killOpts, state, current } = setup();
      state.inside = [session(601, "s-1", path)];
      const realSave = registryModule.saveRegistry;
      const failMark = spyOn(registryModule, "saveRegistry").mockImplementation((repo, trees) =>
        trees.some((t) => t.leaving) ? false : realSave(repo, trees),
      );
      let result;
      try {
        result = await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      } finally {
        failMark.mockRestore();
      }
      expect(result).toEqual({ disposed: false, refusal: "mark-failed" });
      expect(killOpts.length).toBe(0);
      expect(current()?.leaving).toBeUndefined();
      expect(departedAt(path, "s-1")).toBeNull();
      expect(events.some((e) => e.type === "worktree:leaving")).toBe(false);

      state.nowMs = t0 + 30_000;
      expect(await disposeTree(deps, current()!, { auto: true, askSessions: { why } })).toEqual({ disposed: false, refusal: "leaving" });
      expect(current()?.leaving).toEqual({ why, since: new Date(t0 + 30_000).toISOString() });
      expect(departedAt(path, "s-1")).toBe(new Date(t0 + 30_000).toISOString());
    });

    test("a process table that cannot be read refuses and kills nothing", async () => {
      const { path, rec, deps, killOpts, current } = setup();
      deps.agentsInside = async () => null;
      const result = await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      expect(result).toMatchObject({ disposed: false, refusal: "processes-unreadable" });
      expect(killOpts.length).toBe(0);
      expect(existsSync(path)).toBe(true);
      expect(current()?.state).toBe("claimed");
    });

    test("a guard refusal (dirty) still wins before any mark is set", async () => {
      const { path, rec, deps, killOpts, state, current } = setup();
      writeFileSync(join(path, "gen.txt"), "alpha\nbeta\ngamma\n");
      state.inside = [session(601, "s-1", path)];
      const result = await disposeTree(deps, rec, { auto: true, askSessions: { why } });
      expect(result).toEqual({ disposed: false, refusal: "dirty" });
      expect(state.insideCalls).toBe(0);
      expect(killOpts.length).toBe(0);
      expect(current()?.leaving).toBeUndefined();
      expect(departedAt(path, "s-1")).toBeNull();
    });

    test("without askSessions the kill options are unchanged", async () => {
      const { rec, deps, killOpts, state } = setup();
      await disposeTree(deps, rec, { auto: true, stopSessions: { why } });
      expect(state.insideCalls).toBe(0);
      expect(killOpts[0]).not.toHaveProperty("killDepartedChildren");
      expect(killOpts[0]?.stopSessionsInside).toBe(true);
    });
  });

  test("stoppedSessionNotice with a refusal says the dispose did not finish", () => {
    expect(
      stoppedSessionNotice({ name: "rt-555", tree: "haldir", why: "PR #1087 merged", trashPath: "/t/x", refusal: "remove-failed" }),
    ).toBe(
      "rt stopped rt-555: it was still working inside worktree haldir, which rt was disposing after PR #1087 merged. The dispose did not finish (remove-failed), so the tree is still in place.",
    );
  });

  test("stoppedSessionNotice names session, tree, reason and trash", () => {
    const args = { name: "rt-555", tree: "haldir", why: "PR #1087 merged", trashPath: "/t/haldir-1" };
    expect(stoppedSessionNotice(args)).toBe(
      "rt stopped rt-555: it was still working inside worktree haldir, which was disposed after PR #1087 merged. The tree is in the trash at /t/haldir-1.",
    );
    expect(stoppedSessionNotice({ ...args, trashPath: null })).toBe(
      "rt stopped rt-555: it was still working inside worktree haldir, which was disposed after PR #1087 merged.",
    );
  });

  test("a branchless record disposes and prunes the registry", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, { ...ephemeral("tree-a", path, "feature-a"), branch: null });

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
    expect(loadRegistry(repoName).length).toBe(0);
  });

  test("dispose tolerates a branch git already deleted", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));
    execSync(`git -C ${repo} worktree remove --force ${path} && git -C ${repo} branch -D feature-a`, {
      shell: "/bin/zsh",
      stdio: "pipe",
    });

    const result = await disposeTree(makeDeps(), rec, { force: true });
    expect(result).toMatchObject({ disposed: true });
    expect(loadRegistry(repoName).length).toBe(0);
  });

  test("a stale snapshot whose state changed under the lock is refused \"changed\"", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    // Simulate a concurrent claim flipping state after the caller collected
    // this record but before disposeTree's own re-read under the lock.
    const current = loadRegistry(repoName);
    saveRegistry(
      repoName,
      current.map((t) => (t.path === path ? { ...t, state: "on-deck" as const } : t)),
    );

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toEqual({ disposed: false, refusal: "changed" });
    expect(existsSync(path)).toBe(true);
    expect(loadRegistry(repoName).length).toBe(1);
  });

  test("a snapshot matching the fresh registry record still disposes normally", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(makeDeps(), rec, {});
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
    expect(loadRegistry(repoName).length).toBe(0);
  });
});

describe("disposeTree against the real branch_cache store (identity-keyed)", () => {
  // Post-rekey production shape: the daemon handler passes the CLI's
  // serialized identity as DisposeDeps.repoName, and branch_cache.repo now
  // stores that same identity (state/branch-cache.ts) — this is what
  // rekeyBranchCacheTable() converges legacy rows onto at daemon boot.
  const identityRepoName = "remote:gitlab.com%2Facme%2Fr";
  let repo: string;
  let events: Array<{ type: string; data: unknown }>;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtdispose-home-")));
    closeStateDb();
    repo = makeRepo();
    seedIdentity(addBareOrigin(repo));
    events = [];
  });

  test("dispose finds a merged tree's MR anchor when branch_cache is keyed by identity", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "squash-merged upstream\n");
    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const rec = register(identityRepoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    // Seeded exactly as cache-refresh.ts writes it: repoName is the same
    // identity the daemon iterates the repo index under. The store now keys
    // its own map by composeKey(repoName, branch); the daemon's caller
    // (worktree-reconciler.ts actOnTree) hands disposeTree a bare-keyed,
    // this-repo-only view; reproduce that same remap here.
    const store = getBranchCacheStore();
    store.put("feature-a", {
      ticket: null,
      linearId: "",
      fetchedAt: Date.now(),
      mr: { iid: 42, sha, state: "merged" } as unknown as CacheEntry["mr"],
      repoName: identityRepoName,
    });
    const cacheEntries = Object.fromEntries(
      Object.entries(store.entries).map(([key, entry]) => [branchOf(key), entry]),
    );

    const deps: DisposeDeps = {
      repoName: identityRepoName,
      repoPath: repo,
      cacheEntries,
      emit: (type, data) => events.push({ type, data }),
      log: { info: () => {}, warn: () => {} },
      killProcesses: false,
      findRunningRun: () => ({ kind: "none" }),
    };

    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toMatchObject({ disposed: true });
    expect(existsSync(path)).toBe(false);
  });

  test("a branch_cache row still under its legacy name does not join until rekeyed", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    commitIn(path, "new.txt", "squash-merged upstream\n");
    const sha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const rec = register(identityRepoName, ephemeral("tree-a", path, "feature-a", {
      claimedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    }));

    const store = getBranchCacheStore();
    store.put("feature-a", {
      ticket: null,
      linearId: "",
      fetchedAt: Date.now(),
      mr: { iid: 42, sha, state: "merged" } as unknown as CacheEntry["mr"],
      repoName: "acme", // pre-rekey legacy display name
    });
    const cacheEntries = Object.fromEntries(
      Object.entries(store.entries).map(([key, entry]) => [branchOf(key), entry]),
    );

    const deps: DisposeDeps = {
      repoName: identityRepoName,
      repoPath: repo,
      cacheEntries,
      emit: (type, data) => events.push({ type, data }),
      log: { info: () => {}, warn: () => {} },
      killProcesses: false,
      findRunningRun: () => ({ kind: "none" }),
    };

    // No MR joins (repoName mismatch), so the guard falls back to the
    // remote-branch anchor. The branch was never pushed, so it refuses.
    const result = await disposeTree(deps, rec, { auto: true });
    expect(result).toEqual({ disposed: false, refusal: "unpushed" });
  });
});
