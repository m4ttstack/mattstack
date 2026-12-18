import { describe, test, expect, beforeEach } from "bun:test";
import { execFileSync, execSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { goldenRoot, machineSettingsPath } from "../../rt-paths.ts";
import { deriveRepoIdentity } from "../../settings/identity.ts";
import { closeStateDb } from "../../state/index.ts";
import { GOLDEN_BRANCH, loadRegistry, saveRegistry, type TreeRecord } from "../registry.ts";
import { branchExistsLocalAsync, listWorktreesAsync } from "../git-async.ts";
import { createTree, scrapTree, type CreateDeps } from "../create.ts";
import { fsmonitorOffInTree } from "../fsmonitor.ts";
import { loadDopplerConfig } from "../../doppler-config.ts";
import { sharedStorePath } from "../../../packages/rt-client/test/org-fixture.ts";

function readMachineStore(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(machineSettingsPath(), "utf8"));
  } catch {
    return {};
  }
}

function writeMachineStore(obj: Record<string, unknown>): void {
  mkdirSync(join(machineSettingsPath(), ".."), { recursive: true });
  writeFileSync(machineSettingsPath(), JSON.stringify(obj));
}

/**
 * Gives `repoPath` a resolvable settings identity, pinning its (local
 * bare-clone) origin via the machine store's `rt.repoIdentityOverrides` when
 * it doesn't itself normalize — exactly the fork/local-remote mechanism
 * production uses.
 */
async function ensureIdentity(repoPath: string, repoName: string): Promise<string> {
  const remote = execSync("git config --get remote.origin.url", { cwd: repoPath, encoding: "utf8" }).trim();
  const direct = await deriveRepoIdentity(repoPath);
  if (direct.kind === "remote") return direct.id;

  const identity = `rttest.local/${repoName}`;
  const store = readMachineStore();
  const overrides = { ...(store["rt.repoIdentityOverrides"] as Record<string, string> ?? {}), [remote]: identity };
  writeMachineStore({ ...store, "rt.repoIdentityOverrides": overrides });
  return identity;
}

/** Seeds `rt.worktrees` for `repoPath` in the machine store — the store-only replacement for the old per-repo config.json fixture. */
async function declareWorktrees(repoPath: string, repoName: string, declared: unknown): Promise<void> {
  const identity = await ensureIdentity(repoPath, repoName);
  const store = readMachineStore();
  const repos = { ...(store.repos as Record<string, unknown> ?? {}), [identity]: { "rt.worktrees": declared } };
  writeMachineStore({ ...store, repos });
}

function makeRepo(): string {
  // realpathSync: git canonicalizes /var -> /private/var on macOS (Global Constraints)
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rtcreate-")));
  execSync(
    "git init -b main && git -c user.email=t@t -c user.name=t commit --allow-empty -m init",
    { cwd: dir, shell: "/bin/zsh" }
  );
  return dir;
}

/** Bare-clone `repo` as its own "origin" and fetch, so remoteDefaultRef resolves origin/main. */
function addBareOrigin(repo: string): void {
  const bare = mkdtempSync(join(tmpdir(), "rtcreate-bare-"));
  execSync(
    `git clone --bare ${repo} ${bare}/o.git && git -C ${repo} remote add origin ${bare}/o.git && git -C ${repo} fetch origin`,
    { shell: "/bin/zsh" }
  );
}

function makeDeps(repoName: string, repoPath: string, events: Array<{ type: string; data: unknown }>): CreateDeps {
  return {
    repoName,
    repoPath,
    emit: (type, data) => events.push({ type, data }),
    log: { info: () => {}, warn: () => {} },
  };
}

describe("createTree", () => {
  let repo: string;
  let repoName: string;
  let events: Array<{ type: string; data: unknown }>;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtcreate-home-")));
    closeStateDb();
    repo = makeRepo();
    addBareOrigin(repo);
    repoName = "acme";
    events = [];
  });

  test("happy path: registry ends with one on-deck record on origin default sha", async () => {
    const expectedSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();

    const deps = makeDeps(repoName, repo, events);
    const result = await createTree(deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.tree.state).toBe("on-deck");
    expect(result.tree.branch).toBe(`on-deck/${result.tree.name}`);
    expect(result.tree.readyStamp).toBe(expectedSha);

    const registry = loadRegistry(repoName);
    expect(registry.length).toBe(1);
    expect(registry[0]!.state).toBe("on-deck");
    expect(registry[0]!.name).toBe(result.tree.name);

    const worktrees = (await listWorktreesAsync(repo))!;
    const entry = worktrees.find((w) => w.path === result.tree.path);
    expect(entry).toBeDefined();
    expect(entry!.branch).toBe(`on-deck/${result.tree.name}`);

    expect(events.some((e) => e.type === "worktree:created")).toBe(true);
  });

  test("a created tree carries core.fsmonitor=false in its own config.worktree", async () => {
    execSync("git config core.fsmonitor true", { cwd: repo, shell: "/bin/zsh" });
    const result = await createTree(makeDeps(repoName, repo, events));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(fsmonitorOffInTree(result.tree.path)).toBe(true);
    expect(execSync("git config --get core.fsmonitor", { cwd: result.tree.path, encoding: "utf8" }).trim()).toBe("false");
    // The user's own checkout keeps its setting; only the tree opts out.
    expect(execSync("git config --get core.fsmonitor", { cwd: repo, encoding: "utf8" }).trim()).toBe("true");
  });

  test("a tree takes the pool name after the previous tree's, even once that tree is gone", async () => {
    await declareWorktrees(repo, repoName, { namePool: ["alpha", "bravo", "charlie"] });
    const deps = makeDeps(repoName, repo, events);

    const first = await createTree(deps);
    expect(first.ok && first.tree.name).toBe("alpha");
    saveRegistry(repoName, []);

    const second = await createTree(deps);
    expect(second.ok && second.tree.name).toBe("bravo");
  });

  test("a pool name whose on-deck branch was left behind is skipped, and that branch is kept", async () => {
    await declareWorktrees(repo, repoName, { namePool: ["alpha", "bravo"] });
    execSync("git branch on-deck/alpha", { cwd: repo });

    const result = await createTree(makeDeps(repoName, repo, events));

    expect(result.ok && result.tree.name).toBe("bravo");
    expect(await branchExistsLocalAsync(repo, "on-deck/alpha")).toBe(true);
  });

  test("a tree still builds when every pool name has a branch left behind", async () => {
    await declareWorktrees(repo, repoName, { namePool: ["alpha", "bravo"] });
    execSync("git branch on-deck/alpha && git branch on-deck/bravo", { cwd: repo });

    const result = await createTree(makeDeps(repoName, repo, events));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(["alpha", "bravo"]).not.toContain(result.tree.name);
  });

  test("out-of-repo default root leaves .git/info/exclude untouched", async () => {
    const deps = makeDeps(repoName, repo, events);
    const result = await createTree(deps);

    expect(result.ok).toBe(true);
    const excludePath = join(repo, ".git", "info", "exclude");
    const content = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    expect(content).not.toContain(".worktrees/");
  });

  test("an in-repo root override writes .git/info/exclude", async () => {
    await declareWorktrees(repo, repoName, { root: join(repo, ".worktrees") });

    const deps = makeDeps(repoName, repo, events);
    const result = await createTree(deps);

    expect(result.ok).toBe(true);
    const excludePath = join(repo, ".git", "info", "exclude");
    expect(existsSync(excludePath)).toBe(true);
    const content = readFileSync(excludePath, "utf8");
    expect(content).toContain(".worktrees/");
  });

  test("failing ready step scraps the worktree, branch, and registry entry", async () => {
    await declareWorktrees(repo, repoName, { namePool: ["failtree"], ready: [{ run: "exit 1" }] });

    const deps = makeDeps(repoName, repo, events);
    const result = await createTree(deps);

    expect(result.ok).toBe(false);
    if (result.ok || result.error !== "create-failed") throw new Error("expected create-failed");
    expect(result.error).toBe("create-failed");
    expect(result.failedStep).toBe("exit 1");

    const path = join(repo, ".worktrees", "failtree");
    expect(existsSync(path)).toBe(false);

    const worktrees = (await listWorktreesAsync(repo))!;
    expect(worktrees.some((w) => w.path === path)).toBe(false);

    expect(await branchExistsLocalAsync(repo, "on-deck/failtree")).toBe(false);

    const registry = loadRegistry(repoName);
    expect(registry.length).toBe(0);
  });

  // CodeRabbit (PR #137): a held team `ready` ladder must not advance
  // readyAt/readyStamp — otherwise a later freshen's changedSince(readyStamp,
  // HEAD) diff can look clean and skip a changed:<glob> step that never
  // actually ran, even once the ladder is approved.
  test("a held team ready ladder leaves readyAt and readyStamp unset", async () => {
    const identity = await ensureIdentity(repo, repoName);
    const teamFile = sharedStorePath("acme");
    mkdirSync(join(teamFile, ".."), { recursive: true });
    writeFileSync(
      teamFile,
      JSON.stringify({ repos: { [identity]: { "rt.worktrees": { ready: [{ run: "echo team-step" }] } } } }, null, 2),
    );

    const deps = makeDeps(repoName, repo, events);
    const result = await createTree(deps);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(events.some((e) => e.type === "worktree:ready-held")).toBe(true);
    expect(result.tree.readyAt).toBeUndefined();
    expect(result.tree.readyStamp).toBeUndefined();

    const registry = loadRegistry(repoName);
    expect(registry[0]!.readyAt).toBeUndefined();
    expect(registry[0]!.readyStamp).toBeUndefined();
  });

  test("target golden: fixed name, goldenRoot path, golden branch, kind golden, ready like a member", async () => {
    const expectedSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const deps = { ...makeDeps(repoName, repo, events), target: "golden" as const };

    const result = await createTree(deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.tree.kind).toBe("golden");
    expect(result.tree.name).toBe("golden");
    expect(result.tree.branch).toBe(GOLDEN_BRANCH);
    expect(result.tree.state).toBe("on-deck");
    expect(result.tree.readyStamp).toBe(expectedSha);
    expect(result.tree.path).toBe(goldenRoot(repoName));
    expect(result.tree.path.startsWith(join(repo, ".worktrees"))).toBe(false);

    const worktrees = (await listWorktreesAsync(repo))!;
    expect(worktrees.find((w) => w.path === result.tree.path)?.branch).toBe(GOLDEN_BRANCH);
  });

  test("a golden create that collides with an existing branch at that name leaves the branch alone", async () => {
    // The user's ref, sitting where the golden wants to be. `git worktree add
    // -b` refuses, and the scrap that follows must not take the ref with it.
    execSync(`git -C ${repo} branch ${GOLDEN_BRANCH}`, { shell: "/bin/zsh" });
    const before = execSync(`git -C ${repo} rev-parse ${GOLDEN_BRANCH}`, { encoding: "utf8", shell: "/bin/zsh" }).trim();

    const result = await createTree({ ...makeDeps(repoName, repo, events), target: "golden" });

    expect(result.ok).toBe(false);
    expect(await branchExistsLocalAsync(repo, GOLDEN_BRANCH)).toBe(true);
    const after = execSync(`git -C ${repo} rev-parse ${GOLDEN_BRANCH}`, { encoding: "utf8", shell: "/bin/zsh" }).trim();
    expect(after).toBe(before);
    expect(loadRegistry(repoName).length).toBe(0);
  });
});

describe("scrapTree", () => {
  let repo: string;
  let repoName: string;
  let events: Array<{ type: string; data: unknown }>;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtcreate-home-")));
    closeStateDb();
    repo = makeRepo();
    addBareOrigin(repo);
    repoName = "acme";
    events = [];
  });

  test("drops only its own git registration, so an unmounted tree's survives", async () => {
    const add = (name: string, root: string) => {
      const path = join(root, name);
      execSync(`git -C ${repo} worktree add -q -b on-deck/${name} ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
      return { name, path, kind: "ephemeral", state: "on-deck", branch: `on-deck/${name}`, createdAt: new Date().toISOString() } as TreeRecord;
    };
    const mount = realpathSync(mkdtempSync(join(tmpdir(), "rtcreate-mount-")));
    const scrapped = add("spare", join(repo, ".worktrees"));
    const away = add("away", join(mount, "pool"));
    saveRegistry(repoName, [scrapped, away]);
    execSync(`mv ${mount}/pool ${mount}/pool-unmounted`, { shell: "/bin/zsh" });

    expect(await scrapTree(makeDeps(repoName, repo, events), scrapped, { deleteBranch: true })).toBe(true);

    const registered = execSync(`git -C ${repo} worktree list --porcelain`, { encoding: "utf8" });
    expect(registered).toContain(away.path);
    expect(registered).not.toContain(scrapped.path);
    expect(await branchExistsLocalAsync(repo, "on-deck/spare")).toBe(false);
    expect(loadRegistry(repoName).map((t) => t.name)).toEqual(["away"]);
  });

  test("a tree git has locked is left alone", async () => {
    const path = join(repo, ".worktrees", "held");
    execSync(`git -C ${repo} worktree add -q -b on-deck/held ${path} && git -C ${repo} worktree lock ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec: TreeRecord = { name: "held", path, kind: "ephemeral", state: "on-deck", branch: "on-deck/held", createdAt: new Date().toISOString() };
    saveRegistry(repoName, [rec]);

    expect(await scrapTree(makeDeps(repoName, repo, events), rec, { deleteBranch: true })).toBe(false);

    expect(existsSync(path)).toBe(true);
    expect(await branchExistsLocalAsync(repo, "on-deck/held")).toBe(true);
    expect(loadRegistry(repoName)).toEqual([rec]);
  });

  test("tolerates a record whose worktree and branch never came to exist", async () => {
    const rec: TreeRecord = {
      name: "ghost",
      path: join(repo, ".worktrees", "ghost"),
      kind: "ephemeral",
      state: "creating",
      branch: "on-deck/ghost",
      createdAt: new Date().toISOString(),
    };
    saveRegistry(repoName, [rec]);

    await scrapTree(makeDeps(repoName, repo, events), rec);

    expect(loadRegistry(repoName).length).toBe(0);
  });

  test("a rename that fails with the tree still on disk keeps branch and record for retry", async () => {
    const path = join(repo, ".worktrees", "stuck");
    execSync(`git -C ${repo} worktree add -b on-deck/stuck ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec: TreeRecord = {
      name: "stuck",
      path,
      kind: "ephemeral",
      state: "creating",
      branch: "on-deck/stuck",
      createdAt: new Date().toISOString(),
    };
    saveRegistry(repoName, [rec]);

    // A non-empty directory already at the trash destination makes the rename
    // fail (ENOTEMPTY) while the tree remains — deterministic even as root,
    // unlike a read-only parent. Freeze Date.now so the destination is known.
    const stamp = 1234567890;
    const realNow = Date.now;
    Date.now = () => stamp;
    mkdirSync(join(repo, ".worktrees", `.trash-stuck-${stamp}`, "occupied"), { recursive: true });
    try {
      await scrapTree(makeDeps(repoName, repo, events), rec);
    } finally {
      Date.now = realNow;
    }

    expect(existsSync(path)).toBe(true);
    expect(loadRegistry(repoName)).toEqual([rec]);
    const branches = execSync(`git -C ${repo} branch --list on-deck/stuck`, { shell: "/bin/zsh" }).toString();
    expect(branches).toContain("on-deck/stuck");
  });

  test("scraps a tree git itself would refuse to remove", async () => {
    // A locked worktree makes `git worktree remove --force` refuse (it wants
    // --force twice). A rename does not care: a mid-create scrap must always
    // get the half-built tree out of the way, whatever state git is in.
    const path = join(repo, ".worktrees", "locked");
    execSync(`git -C ${repo} worktree add -b on-deck/locked ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    execSync(`git -C ${repo} worktree lock ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec: TreeRecord = {
      name: "locked",
      path,
      kind: "ephemeral",
      state: "creating",
      branch: "on-deck/locked",
      createdAt: new Date().toISOString(),
    };
    saveRegistry(repoName, [rec]);

    await scrapTree(makeDeps(repoName, repo, events), rec, { ownRegistration: true });

    expect(existsSync(path)).toBe(false);
    expect(loadRegistry(repoName).length).toBe(0);
  });

  test("a creating row whose path git registers on another branch leaves that tree alone", async () => {
    const path = join(repo, ".worktrees", "taken");
    execSync(`git -C ${repo} worktree add -q -b someone/else ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec: TreeRecord = { name: "taken", path, kind: "ephemeral", state: "creating", branch: "on-deck/taken", createdAt: new Date().toISOString() };
    saveRegistry(repoName, [rec]);

    expect(await scrapTree(makeDeps(repoName, repo, events), rec, { deleteBranch: true })).toBe(true);

    expect(existsSync(path)).toBe(true);
    expect(execSync(`git -C ${repo} worktree list --porcelain`, { encoding: "utf8" })).toContain(path);
    expect(loadRegistry(repoName)).toEqual([]);
  });

  test("a scrap that cannot delete the branch leaves the row unclaimable for the reconciler to finish", async () => {
    const path = join(repo, ".worktrees", "stuck");
    execSync(`git -C ${repo} worktree add -q -b on-deck/stuck ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec: TreeRecord = { name: "stuck", path, kind: "ephemeral", state: "on-deck", branch: "on-deck/stuck", createdAt: new Date().toISOString() };
    saveRegistry(repoName, [rec]);
    const lock = join(repo, ".git", "refs", "heads", "on-deck", "stuck.lock");
    writeFileSync(lock, "");

    expect(await scrapTree(makeDeps(repoName, repo, events), rec, { deleteBranch: true })).toBe(false);

    expect(existsSync(path)).toBe(false);
    expect(loadRegistry(repoName).map((t) => t.state)).toEqual(["creating"]);
  });

  test("a locked tree is found even when its path holds a newline", async () => {
    const path = join(repo, ".worktrees", "two\nlines");
    execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "on-deck/two", path], { stdio: "pipe" });
    execFileSync("git", ["-C", repo, "worktree", "lock", path], { stdio: "pipe" });
    const rec: TreeRecord = { name: "two", path, kind: "ephemeral", state: "on-deck", branch: "on-deck/two", createdAt: new Date().toISOString() };
    saveRegistry(repoName, [rec]);

    expect(await scrapTree(makeDeps(repoName, repo, events), rec, { deleteBranch: true })).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  test("a creating row whose locked registration this attempt did not make is left alone", async () => {
    const path = join(repo, ".worktrees", "foreign");
    execSync(`git -C ${repo} worktree add -q -b on-deck/foreign ${path} && git -C ${repo} worktree lock ${path}`, { shell: "/bin/zsh", stdio: "pipe" });
    const rec: TreeRecord = { name: "foreign", path, kind: "ephemeral", state: "creating", branch: "on-deck/foreign", createdAt: new Date().toISOString() };
    saveRegistry(repoName, [rec]);

    expect(await scrapTree(makeDeps(repoName, repo, events), rec, { deleteBranch: true })).toBe(false);

    expect(existsSync(path)).toBe(true);
    expect(loadRegistry(repoName)).toEqual([rec]);
  });

  test("refuses to trash a path with no .git entry (a desynced registry row)", async () => {
    // Nothing about this directory was ever created by rt's own worktree add...
    // the shape a stale/corrupted registry row pointing at an unrelated
    // directory would have.
    const path = join(repo, ".worktrees", "not-a-worktree");
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "important.txt"), "keep me\n");
    const rec: TreeRecord = {
      name: "not-a-worktree",
      path,
      kind: "ephemeral",
      state: "creating",
      branch: "on-deck/not-a-worktree",
      createdAt: new Date().toISOString(),
    };
    saveRegistry(repoName, [rec]);

    await scrapTree(makeDeps(repoName, repo, events), rec);

    expect(existsSync(path)).toBe(true);
    expect(existsSync(join(path, "important.txt"))).toBe(true);
    expect(loadRegistry(repoName)).toEqual([rec]);
  });
});

describe("createTree doppler scoping", () => {
  let repo: string;
  let repoName: string;
  let events: Array<{ type: string; data: unknown }>;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtcreate-home-")));
    closeStateDb();
    repo = makeRepo();
    addBareOrigin(repo);
    repoName = "acme";
    events = [];
  });

  test("ready steps run after the tree's doppler scopes are written", async () => {
    await declareWorktrees(repo, repoName, {
      namePool: ["scoped"],
      ready: [{ run: 'grep -qF "$PWD/apps/backend:" "$HOME/.doppler/.doppler.yaml"' }],
    });
    const identity = await ensureIdentity(repo, repoName);
    const store = readMachineStore();
    const repos = store.repos as Record<string, Record<string, unknown>>;
    repos[identity] = {
      ...repos[identity],
      "rt.dopplerTemplate": [{ path: "apps/backend", project: "backend", config: "dev" }],
    };
    writeMachineStore({ ...store, repos });

    const result = await createTree(makeDeps(repoName, repo, events));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(loadDopplerConfig().scoped[join(result.tree.path, "apps/backend")]).toEqual({
      "enclave.project": "backend",
      "enclave.config": "dev",
    });
  });
});
