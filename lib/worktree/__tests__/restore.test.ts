import { describe, test, expect, beforeEach, spyOn } from "bun:test";
import { execSync } from "child_process";
import * as fsSync from "fs";
import * as fsPromises from "fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { setSetting } from "../../settings/write.ts";
import { closeStateDb } from "../../state/index.ts";
import { loadRegistry, saveRegistry, type TreeRecord } from "../registry.ts";
import * as registryModule from "../registry.ts";
import { retainedTrashRoot } from "../trash.ts";
import { loadWorktreeRepoConfig } from "../config.ts";
import { disposeTree, type DisposeDeps } from "../dispose.ts";
import { listRestorableEntries, restoreTree, type RestoreDeps } from "../restore.ts";
import { legacyWorktreePoolRoots } from "../../rt-paths.ts";
import { branchExistsLocalAsync } from "../git-async.ts";
import { sharedStorePath } from "../../../packages/rt-client/test/org-fixture.ts";

const GIT_ID = "-c user.email=t@t -c user.name=t";

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rtrestore-")));
  writeFileSync(join(dir, "gen.txt"), "alpha\n");
  execSync(`git init -b main && git add gen.txt && git ${GIT_ID} commit -m init`, {
    cwd: dir,
    shell: "/bin/zsh",
    stdio: "pipe",
  });
  return dir;
}

function addBareOrigin(repo: string): string {
  const bare = join(realpathSync(mkdtempSync(join(tmpdir(), "rtrestore-bare-"))), "o.git");
  execSync(
    `git clone --bare ${repo} ${bare} && git -C ${repo} remote add origin ${bare} && git -C ${repo} fetch origin`,
    { shell: "/bin/zsh", stdio: "pipe" },
  );
  return bare;
}

const IDENTITY = "test/acme-restore";

function seedIdentity(originUrl: string): void {
  setSetting("rt.repoIdentityOverrides", { [originUrl]: IDENTITY }, "machine");
  const teamPath = sharedStorePath("acme-restore");
  mkdirSync(dirname(teamPath), { recursive: true });
  writeFileSync(teamPath, "// team store\n{}\n");
}

function addTree(repo: string, name: string, branch: string, base = "origin/main"): string {
  const path = join(repo, ".worktrees", name);
  execSync(`git -C ${repo} worktree add -b ${branch} ${path} ${base}`, {
    shell: "/bin/zsh",
    stdio: "pipe",
  });
  return path;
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

/** Poll until `cond` holds (for the detached strip/reap, which nobody awaits). */
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("restoreTree", () => {
  const repoName = "acme-restore";
  let repo: string;
  let events: Array<{ type: string; data: unknown }>;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtrestore-home-")));
    closeStateDb();
    repo = makeRepo();
    seedIdentity(addBareOrigin(repo));
    events = [];
  });

  function disposeDeps(): DisposeDeps {
    return {
      repoName,
      repoPath: repo,
      cacheEntries: {},
      emit: (type, data) => events.push({ type, data }),
      log: { info: () => {}, warn: () => {} },
      killProcesses: false,
      findRunningRun: () => ({ kind: "none" }),
    };
  }

  function restoreDeps(): RestoreDeps {
    return {
      repoName,
      repoPath: repo,
      emit: (type, data) => events.push({ type, data }),
      log: { info: () => {}, warn: () => {} },
    };
  }

  /** Dispose a tree carrying gitignored content, returning its trash path. */
  async function disposeATree(): Promise<{ trashPath: string; headSha: string }> {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(path, "ignored.txt"), "human-authored, gitignored\n");
    execSync(`git add .gitignore && git ${GIT_ID} commit -m gitignore`, { cwd: path, shell: "/bin/zsh", stdio: "pipe" });
    execSync(`git -C ${path} push origin feature-a && git -C ${repo} fetch origin`, {
      shell: "/bin/zsh",
      stdio: "pipe",
    });
    const headSha = execSync(`git -C ${path} rev-parse HEAD`, { encoding: "utf8" }).trim();
    const rec = register(repoName, ephemeral("tree-a", path, "feature-a"));

    const result = await disposeTree(disposeDeps(), rec, { auto: true });
    expect(result.disposed).toBe(true);
    if (!result.disposed) throw new Error("expected disposed");
    return { trashPath: result.trash!.path, headSha };
  }

  test("round-trip: restore rehydrates the tree, re-registers it, and clears the trash entry", async () => {
    const { trashPath, headSha } = await disposeATree();
    await waitFor(() => !existsSync(join(trashPath, "node_modules")));
    expect(loadRegistry(repoName).length).toBe(0);

    const result = await restoreTree(restoreDeps(), "tree-a");
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);

    // The worktree is live again with its tracked and gitignored content.
    expect(existsSync(result.path)).toBe(true);
    expect(readFileSync(join(result.path, "gen.txt"), "utf8")).toBe("alpha\n");
    expect(readFileSync(join(result.path, "ignored.txt"), "utf8")).toBe("human-authored, gitignored\n");
    expect(execSync(`git -C ${result.path} rev-parse HEAD`, { encoding: "utf8" }).trim()).toBe(headSha);

    // Re-registered as a claimed ephemeral tree the caller can pick up.
    const trees = loadRegistry(repoName);
    expect(trees.length).toBe(1);
    expect(trees[0]).toMatchObject({ name: "tree-a", kind: "ephemeral", state: "claimed", branch: "feature-a" });

    // The branch is real again, and the trash entry is gone.
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(true);
    await waitFor(() => !existsSync(trashPath));
  });

  test("a staged version the working copy no longer holds comes back staged, byte for byte", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    const sh = (cmd: string, cwd = path) => execSync(cmd, { cwd, shell: "/bin/zsh", encoding: "utf8", stdio: "pipe" });
    const staged = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x0a]);
    sh("git config diff.noprefix true && git config color.ui always");
    writeFileSync(join(path, "gen.txt"), staged);
    sh("git add gen.txt && git show HEAD:gen.txt > gen.txt");
    writeFileSync(join(path, ".rt-staged.patch"), "mine\n");
    const result = await disposeTree(disposeDeps(), register(repoName, ephemeral("tree-a", path, "feature-a")), { acceptDirty: true });
    expect(result.disposed).toBe(true);

    const restored = await restoreTree(restoreDeps(), "tree-a");
    if (!restored.ok) throw new Error(restored.reason);
    expect(execSync("git show :gen.txt", { cwd: restored.path })).toEqual(staged);
    expect(readFileSync(join(restored.path, "gen.txt"), "utf8")).toBe("alpha\n");
    expect(readFileSync(join(restored.path, ".rt-staged.patch"), "utf8")).toBe("mine\n");
    expect(readdirSync(restored.path).filter((f) => f.startsWith("rt-staged"))).toEqual([]);
  });

  test("a staged patch git cannot apply is left in the restored tree, never reaped with the entry", async () => {
    const { trashPath } = await disposeATree();
    const manifestPath = join(trashPath, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest).not.toHaveProperty("stagedPatch");
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, stagedPatch: Buffer.from("not a patch\n").toString("base64") }));
    const warned: unknown[] = [];
    const restored = await restoreTree({ ...restoreDeps(), log: { info: () => {}, warn: (...args) => { warned.push(args[0]); } } }, "tree-a");
    if (!restored.ok) throw new Error(restored.reason);
    const left = readdirSync(restored.path).find((f) => f.startsWith("rt-staged-"))!;
    expect(warned).toContainEqual(expect.objectContaining({ patch: join(restored.path, left), output: expect.stringContaining("error:") }));
    expect(readFileSync(join(restored.path, left), "utf8")).toBe("not a patch\n");
  });

  test("a patch file that cannot be removed after it applied does not undo the restore", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "staged\n");
    execSync("git add gen.txt", { cwd: path, stdio: "pipe" });
    expect((await disposeTree(disposeDeps(), register(repoName, ephemeral("tree-a", path, "feature-a")), { acceptDirty: true })).disposed).toBe(true);
    const realRm = fsPromises.rm;
    const rm = spyOn(fsPromises, "rm").mockImplementation((async (p: string, o?: object) => {
      if (String(p).includes("rt-staged-")) throw new Error("EPERM");
      return realRm(p, o);
    }) as typeof fsPromises.rm);
    try {
      const restored = await restoreTree(restoreDeps(), "tree-a");
      if (!restored.ok) throw new Error(restored.reason);
      expect(execSync("git show :gen.txt", { cwd: restored.path, encoding: "utf8" })).toBe("staged\n");
    } finally {
      rm.mockRestore();
    }
  });

  test("accepting the dirt is refused while staged changes cannot be saved, and the tree stays", async () => {
    const path = addTree(repo, "tree-a", "feature-a");
    writeFileSync(join(path, "gen.txt"), "staged\n");
    execSync("git add gen.txt", { cwd: path, stdio: "pipe" });
    const gitDir = execSync("git rev-parse --absolute-git-dir", { cwd: path, encoding: "utf8" }).trim();
    mkdirSync(join(gitDir, "rt-staged.patch"));
    const result = await disposeTree(disposeDeps(), register(repoName, ephemeral("tree-a", path, "feature-a")), { acceptDirty: true });
    expect(result).toMatchObject({ disposed: false, refusal: "staged-unsaved" });
    expect(existsSync(join(path, "gen.txt"))).toBe(true);
  });

  test("ready steps are queued for the caller, never run before restore returns", async () => {
    await disposeATree();
    setSetting("rt.worktrees", { ready: [{ run: "touch ready-ran" }] }, "machine", { repoIdentity: IDENTITY });

    const result = await restoreTree(restoreDeps(), "tree-a");
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);

    expect(result.readySteps.map((s) => s.run)).toEqual(["touch ready-ran"]);
    expect(existsSync(join(result.path, "ready-ran"))).toBe(false);
    expect(loadRegistry(repoName)[0]!.readyPendingAt).toBeString();
  });

  test("a repo with no ready steps leaves nothing pending", async () => {
    await disposeATree();

    const result = await restoreTree(restoreDeps(), "tree-a");
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);

    expect(result.readySteps).toEqual([]);
    expect(loadRegistry(repoName)[0]!.readyPendingAt).toBeUndefined();
  });

  describe("a tree with a submodule", () => {
    const allowFile = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "always" };
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const [k, v] of Object.entries(allowFile)) { saved[k] = process.env[k]; process.env[k] = v; }
    });

    function restoreEnv(): void {
      for (const k of Object.keys(allowFile)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }

    // A space in the path: `.gitmodules` keys the submodule by it too.
    const SUB = "vendor/my lib";

    /** Adds SUB as a submodule on main and pushes it, so a tree branched from origin/main carries it. */
    function addSubmodule(): void {
      const lib = realpathSync(mkdtempSync(join(tmpdir(), "rtrestore-sub-")));
      writeFileSync(join(lib, "lib.txt"), "lib\n");
      execSync(`git init -q -b main && git add lib.txt && git ${GIT_ID} commit -q -m lib`, { cwd: lib, shell: "/bin/zsh", stdio: "pipe" });
      execSync(`git submodule add -q ${lib} "${SUB}" && git ${GIT_ID} commit -q -m sub && git push -q origin main`, { cwd: repo, shell: "/bin/zsh", stdio: "pipe" });
    }

    /** Branches a tree from main with its submodule set up, then cleans it up. */
    async function disposeTreeWithSubmodule(name: string): Promise<void> {
      const path = addTree(repo, name, `feature-${name}`);
      execSync("git submodule update -q --init", { cwd: path, shell: "/bin/zsh", stdio: "pipe" });
      // Local work inside the submodule; only a forced cleanup takes a tree that has some.
      writeFileSync(join(path, SUB, "build.log"), "local output\n");
      const rec = register(repoName, ephemeral(name, path, `feature-${name}`));
      const disposed = await disposeTree(disposeDeps(), rec, { force: true });
      expect(disposed.disposed).toBe(true);
    }

    test("restore gives the submodule its git data back, so git works in the tree", async () => {
      try {
        addSubmodule();
        await disposeTreeWithSubmodule("tree-s");

        const result = await restoreTree(restoreDeps(), "tree-s");
        if (!result.ok) throw new Error(`expected ok, got ${result.reason}: ${result.detail ?? ""}`);

        // Throws when the submodule's .git points at git data that is gone.
        execSync("git status --porcelain", { cwd: result.path, stdio: "pipe" });
        const pinned = execSync(`git ls-tree HEAD "${SUB}"`, { cwd: result.path, encoding: "utf8" }).split(/\s+/)[2];
        expect(execSync("git rev-parse HEAD", { cwd: join(result.path, SUB), encoding: "utf8" }).trim()).toBe(pinned!);
        expect(readFileSync(join(result.path, SUB, "build.log"), "utf8")).toBe("local output\n");
        expect(result.submodulesFailed).toBeUndefined();
      } finally {
        restoreEnv();
      }
    });

    test("a .gitmodules entry HEAD does not record is left alone", async () => {
      try {
        addSubmodule();
        execSync(`git config --file .gitmodules submodule.gone.path gone/dir && git config --file .gitmodules submodule.gone.url https://example.invalid/gone.git && git add .gitmodules && git ${GIT_ID} commit -q -m stale && git push -q origin main`, { cwd: repo, shell: "/bin/zsh", stdio: "pipe" });
        await disposeTreeWithSubmodule("tree-g");

        const result = await restoreTree(restoreDeps(), "tree-g");
        if (!result.ok) throw new Error(`expected ok, got ${result.reason}: ${result.detail ?? ""}`);
        expect(result.submodulesFailed).toBeUndefined();
        execSync("git status --porcelain", { cwd: result.path, stdio: "pipe" });
      } finally {
        restoreEnv();
      }
    });

    test("a submodule that cannot be fetched still restores the tree, names it, and keeps its files", async () => {
      try {
        addSubmodule();
        await disposeTreeWithSubmodule("tree-f");
      } finally {
        restoreEnv();
      }

      const result = await restoreTree(restoreDeps(), "tree-f");
      if (!result.ok) throw new Error(`expected ok, got ${result.reason}: ${result.detail ?? ""}`);
      expect(result.submodulesFailed).toEqual([SUB]);
      expect(readFileSync(join(result.path, SUB, "build.log"), "utf8")).toBe("local output\n");
      expect(existsSync(join(result.path, SUB, ".git"))).toBe(false);
      execSync("git status --porcelain", { cwd: result.path, stdio: "pipe" });
    });
  });

  test("relative symlinks come back as they were, not pointing into the deleted trash entry", async () => {
    const path = addTree(repo, "tree-l", "feature-l");
    fsSync.symlinkSync("gen.txt", join(path, "tracked-link"));
    writeFileSync(join(path, ".gitignore"), "ignored-link\n");
    fsSync.symlinkSync("gen.txt", join(path, "ignored-link"));
    execSync(`git add .gitignore tracked-link && git ${GIT_ID} commit -q -m links && git push -q origin feature-l`, { cwd: path, shell: "/bin/zsh", stdio: "pipe" });
    const rec = register(repoName, ephemeral("tree-l", path, "feature-l"));
    const disposed = await disposeTree(disposeDeps(), rec, { auto: true });
    expect(disposed.disposed).toBe(true);

    const result = await restoreTree(restoreDeps(), "tree-l");
    if (!result.ok) throw new Error(`expected ok, got ${result.reason}`);
    expect(fsSync.readlinkSync(join(result.path, "tracked-link"))).toBe("gen.txt");
    expect(fsSync.readlinkSync(join(result.path, "ignored-link"))).toBe("gen.txt");
    expect(execSync("git status --porcelain", { cwd: result.path, encoding: "utf8" })).toBe("");
  });

  test("restore is refused when the manifest's branch exists again by restore time", async () => {
    const { trashPath } = await disposeATree();
    // Something else claimed the name in the meantime (dispose deleted the
    // original, so this is a genuinely different branch under the same name).
    execSync(`git -C ${repo} branch feature-a`, { shell: "/bin/zsh", stdio: "pipe" });

    const result = await restoreTree(restoreDeps(), "tree-a");
    expect(result).toMatchObject({ ok: false, reason: "branch-elsewhere" });
    // Nothing was clobbered: the trash entry is untouched, no tree registered.
    expect(existsSync(trashPath)).toBe(true);
    expect(loadRegistry(repoName).length).toBe(0);
  });

  test("restore reports not-found for a tree name with no retained entry", async () => {
    const result = await restoreTree(restoreDeps(), "never-disposed");
    expect(result).toMatchObject({ ok: false, reason: "not-found" });
  });

  test("a retained entry with no manifest (legacy/fallback) is not restorable", async () => {
    const legacyPath = join(retainedTrashRoot(join(repo, ".worktrees")), `legacy-${Date.now()}`);
    mkdirSync(legacyPath, { recursive: true });
    writeFileSync(join(legacyPath, "gen.txt"), "alpha\n");

    const result = await restoreTree(restoreDeps(), "legacy");
    expect(result).toMatchObject({ ok: false, reason: "no-manifest" });

    const restorable = await listRestorableEntries(repoName, repo);
    expect(restorable.some((e) => e.name === "legacy")).toBe(false);
  });

  test("copy-failed rolls back the newly created worktree and branch so a retry can succeed", async () => {
    const { trashPath, headSha } = await disposeATree();
    await waitFor(() => !existsSync(join(trashPath, "node_modules")));

    const cfg = await loadWorktreeRepoConfig(repoName, repo);
    const expectedPath = join(cfg.root, "tree-a");

    const cpSpy = spyOn(fsPromises, "cp").mockImplementation(async () => {
      throw new Error("forced copy failure");
    });
    let result;
    try {
      result = await restoreTree(restoreDeps(), "tree-a");
    } finally {
      cpSpy.mockRestore();
    }

    expect(result).toMatchObject({ ok: false, reason: "copy-failed" });
    // The worktree git worktree add created is gone, and so is the branch it
    // checked out, so nothing is left behind to block a retry.
    expect(existsSync(expectedPath)).toBe(false);
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(false);
    // The retained entry itself is untouched: nothing is lost until a
    // restore fully succeeds.
    expect(existsSync(trashPath)).toBe(true);
    expect(loadRegistry(repoName).length).toBe(0);

    const retry = await restoreTree(restoreDeps(), "tree-a");
    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error(`expected retry ok, got ${retry.reason}`);
    expect(execSync(`git -C ${retry.path} rev-parse HEAD`, { encoding: "utf8" }).trim()).toBe(headSha);
  });

  test("register-failed rolls back the newly created worktree and branch so a retry can succeed", async () => {
    const { trashPath } = await disposeATree();
    await waitFor(() => !existsSync(join(trashPath, "node_modules")));

    const cfg = await loadWorktreeRepoConfig(repoName, repo);
    const expectedPath = join(cfg.root, "tree-a");

    const saveSpy = spyOn(registryModule, "saveRegistry").mockReturnValue(false);
    let result;
    try {
      result = await restoreTree(restoreDeps(), "tree-a");
    } finally {
      saveSpy.mockRestore();
    }

    expect(result).toMatchObject({ ok: false, reason: "register-failed" });
    expect(existsSync(expectedPath)).toBe(false);
    expect(await branchExistsLocalAsync(repo, "feature-a")).toBe(false);
    expect(existsSync(trashPath)).toBe(true);
    expect(loadRegistry(repoName).length).toBe(0);

    const retry = await restoreTree(restoreDeps(), "tree-a");
    expect(retry.ok).toBe(true);
  });

  test("listRestorableEntries surfaces the manifest's keptUntil for the picker", async () => {
    await disposeATree();
    const restorable = await listRestorableEntries(repoName, repo);
    expect(restorable.length).toBe(1);
    expect(restorable[0]).toMatchObject({ name: "tree-a", branch: "feature-a", reason: "auto" });
    expect(Date.parse(restorable[0]!.keptUntil)).toBeGreaterThan(Date.now());
  });
});

describe("legacy pool-root retention stores stay readable", () => {
  test("an entry retired under a prior pool-root spelling is still listed", async () => {
    const repoName = "remote:example.com%2Facme%2Flegacy-trash";
    const repo = makeRepo();
    const legacyPct = legacyWorktreePoolRoots(repoName)[1]!;
    const entry = join(legacyPct, ".trash", "oldtree-1700000000000");
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, "manifest.json"), JSON.stringify({
      name: "oldtree",
      originalPath: join(legacyPct, "oldtree"),
      branch: "feat/old",
      headSha: null,
      reason: "test",
      disposedAt: new Date().toISOString(),
      keptUntil: new Date(Date.now() + 86400000).toISOString(),
    }));

    const restorable = await listRestorableEntries(repoName, repo);
    expect(restorable.some((e) => e.name === "oldtree")).toBe(true);
  });
});
