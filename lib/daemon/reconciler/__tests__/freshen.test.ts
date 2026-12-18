import { describe, test, expect, beforeEach, spyOn } from "bun:test";
import { execSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import type { Logger } from "pino";
import { machineSettingsPath } from "../../../rt-paths.ts";
import { deriveRepoIdentity } from "../../../settings/identity.ts";
import { closeStateDb } from "../../../state/index.ts";
import { createTree } from "../../../worktree/create.ts";
import { headSha } from "../../../worktree/git-async.ts";
import * as worktreeConfig from "../../../worktree/config.ts";
import * as ready from "../../../worktree/ready.ts";
import * as patchModule from "../../../worktree/patch.ts";
import * as gitAsync from "../../../worktree/git-async.ts";
import { GOLDEN_SUBJECT, poolProblems, recordPoolFailure, treeSubject } from "../../../worktree/pool-health.ts";
import { loadRegistry, saveRegistry } from "../../../worktree/registry.ts";
import { freshenRepo } from "../freshen.ts";

const GIT_ID = "-c user.email=t@t -c user.name=t";

function sh(cmd: string, cwd?: string): void {
  execSync(cmd, { cwd, shell: "/bin/zsh", stdio: "pipe" });
}

function fakeLog(): Logger {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as Logger;
}

function makeRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rtfreshen-")));
  sh("git init -b main && git -c user.email=t@t -c user.name=t commit --allow-empty -m init", dir);
  return dir;
}

function addBareOrigin(repo: string): void {
  const bare = mkdtempSync(join(tmpdir(), "rtfreshen-bare-"));
  sh(`git clone --bare ${repo} ${bare}/o.git && git -C ${repo} remote add origin ${bare}/o.git && git -C ${repo} fetch origin`);
}

function cloneOrigin(repo: string): string {
  const originUrl = execSync(`git -C ${repo} remote get-url origin`, { encoding: "utf8" }).trim();
  const clone = realpathSync(mkdtempSync(join(tmpdir(), "rtfreshen-clone-")));
  sh(`git clone -q ${originUrl} ${clone}`);
  return clone;
}

function pushFile(clone: string, relPath: string, contents: string): string {
  writeFileSync(join(clone, relPath), contents);
  sh(`git add -A && git ${GIT_ID} commit -m ${relPath}`, clone);
  sh(`git push -q origin main`, clone);
  return execSync("git rev-parse HEAD", { cwd: clone, encoding: "utf8" }).trim();
}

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

// A team-authored `ready` ladder is gated behind ready-approve; declaring it
// in the machine store (rather than the repo config) is the user/machine
// rung, which evaluateReadyGate does not hold.
async function declareWorktrees(repoPath: string, repoName: string, declared: unknown): Promise<void> {
  let remote: string | null = null;
  try {
    remote = execSync("git config --get remote.origin.url", { cwd: repoPath, encoding: "utf8" }).trim() || null;
  } catch { /* no origin yet */ }
  if (!remote) {
    remote = `git@rttest:${repoName}.git`;
    execSync(`git remote add origin ${remote}`, { cwd: repoPath, shell: "/bin/zsh" });
  }
  let identity: string;
  const direct = await deriveRepoIdentity(repoPath);
  if (direct.kind === "remote") {
    identity = direct.id;
  } else {
    identity = `rttest.local/${repoName}`;
    const store = readMachineStore();
    const overrides = { ...(store["rt.repoIdentityOverrides"] as Record<string, string> ?? {}), [remote]: identity };
    writeMachineStore({ ...store, "rt.repoIdentityOverrides": overrides });
  }
  const store = readMachineStore();
  const repos = { ...(store.repos as Record<string, unknown> ?? {}), [identity]: { "rt.worktrees": declared } };
  writeMachineStore({ ...store, repos });
}

describe("freshen.ts: freshenRepo", () => {
  const repoName = "acme";
  let repo: string;

  beforeEach(() => {
    process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), "rtfreshen-home-")));
    closeStateDb();
    repo = makeRepo();
    addBareOrigin(repo);
    writeMachineStore({ "rt.worktreeApp": { enabled: true, killProcesses: false } });
  });

  test("idle main behind origin gets ff'd; worktree:freshened emitted", async () => {
    saveRegistry(repoName, [
      { name: basename(repo), path: repo, kind: "main", branch: "main", createdAt: new Date().toISOString() },
    ]);

    const clone = cloneOrigin(repo);
    const sha1 = pushFile(clone, "feature.txt", "hi\n");

    const events: Array<{ type: string; data: unknown }> = [];
    const ran = await freshenRepo({
      repoName,
      repoPath: repo,
      emit: (type: string, data: unknown) => events.push({ type, data }),
      log: fakeLog(),
    });

    expect(ran).toContain(basename(repo));
    expect(await headSha(repo)).toBe(sha1);
    expect(events.some((e) => e.type === "worktree:freshened")).toBe(true);
  });

  test("dirty non-idle main is left untouched", async () => {
    writeFileSync(join(repo, "dirty.txt"), "uncommitted\n");
    saveRegistry(repoName, [
      { name: basename(repo), path: repo, kind: "main", branch: "main", createdAt: new Date().toISOString() },
    ]);

    const beforeSha = await headSha(repo);
    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() });

    expect(ran).toEqual([]);
    expect(await headSha(repo)).toBe(beforeSha);
    expect(existsSync(join(repo, "dirty.txt"))).toBe(true);
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.readyAt).toBeUndefined();
  });

  test("golden is a candidate and is freshened before members", async () => {
    // A `changed:` step whose glob the bump touches: freshenOne only advances
    // readyStamp when at least one step actually ran (toRun.length > 0), so an
    // empty ladder would leave every stamp untouched and prove nothing.
    await declareWorktrees(repo, repoName, {
      onDeck: 1,
      root: join(repo, ".worktrees"),
      ready: [{ run: "touch .freshened", when: "changed:tracked.txt" }],
    });
    // Member created before the golden, so the registry's natural (creation)
    // order is [member, golden]: ran[0] === "golden" can only pass if
    // freshenRepo's sort actually reorders it.
    const m = await createTree({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() as never });
    const g = await createTree({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() as never, target: "golden" });
    if (!g.ok || !m.ok) throw new Error("setup");
    writeFileSync(join(repo, "tracked.txt"), "bump\n");
    execSync("git add tracked.txt && git -c user.email=t@t -c user.name=t commit -qm bump && git push -q origin HEAD", { cwd: repo, shell: "/bin/zsh" });
    const newSha = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();

    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() });

    expect(ran[0]).toBe("golden");
    expect(ran).toContain(m.tree.name);
    const after = loadRegistry(repoName);
    expect(after.find((t) => t.kind === "golden")?.readyStamp).toBe(newSha);
    expect(after.find((t) => t.name === m.tree.name)?.readyStamp).toBe(newSha);
    expect(existsSync(join(g.tree.path, ".freshened"))).toBe(true);
  });

  test("a fetch failure backs off but does not mark the tree inconsistent", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString(), readyStamp: (await headSha(repo))! },
    ]);
    execSync(`git -C ${repo} remote set-url origin /no/such/origin`, { shell: "/bin/zsh" });

    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() });

    expect(ran).toEqual([]);
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.retryFailures).toBe(1);
    expect(rec.nextRetryAt).toBeTruthy();
    expect(rec.treeMayBeInconsistent).toBeUndefined();
  });

  test("a ready step failure marks the tree inconsistent", async () => {
    const baseSha = await headSha(repo);
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString(), readyStamp: baseSha! },
    ]);
    await declareWorktrees(repo, repoName, {
      onDeck: 1,
      root: join(repo, ".worktrees"),
      ready: [{ run: "exit 1", when: "changed:tracked.txt" }],
    });
    const clone = cloneOrigin(repo);
    pushFile(clone, "tracked.txt", "bump\n");

    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() });

    expect(ran).toEqual([]);
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.retryFailures).toBe(1);
    expect(rec.treeMayBeInconsistent).toBe(true);
  });

  function unmergedPaths(cwd: string): string {
    return execSync("git ls-files -u", { cwd, encoding: "utf8" }).trim();
  }

  function stashList(cwd: string): string {
    return execSync("git stash list", { cwd, encoding: "utf8" }).trim();
  }

  // tracked.txt committed as "base" and pushed, so a local edit and an
  // upstream edit to the same line conflict when the stash reapplies.
  function seedTracked(): void {
    writeFileSync(join(repo, "tracked.txt"), "base\n");
    sh(`git add tracked.txt && git ${GIT_ID} commit -qm base && git push -q origin main`, repo);
  }

  // With core.untrackedCache on, git status keeps listing a folder whose
  // untracked files a stash just removed when ignored files remain in it.
  test("a spare tree with the untracked cache on freshens past leftovers beside ignored files", async () => {
    writeFileSync(join(repo, ".gitignore"), "gen/ignored\n");
    sh(`git add .gitignore && git ${GIT_ID} commit -qm ignore && git push -q origin main`, repo);
    sh("git config core.untrackedCache true", repo);
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    mkdirSync(join(repo, "gen", "ignored"), { recursive: true });
    mkdirSync(join(repo, "gen", "left"), { recursive: true });
    writeFileSync(join(repo, "gen", "ignored", "a.txt"), "ignored\n");
    writeFileSync(join(repo, "gen", "left", "b.txt"), "leftover\n");
    // git trusts a cached folder listing only once the folder is older than the index.
    sh("find . -path ./.git -prune -o -exec touch -t 202601010101 {} + && git status --porcelain", repo);
    const upstream = pushFile(cloneOrigin(repo), "feature.txt", "hi\n");

    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() });

    expect(ran).toEqual(["golden"]);
    expect(await headSha(repo)).toBe(upstream);
    expect(readFileSync(join(repo, "gen", "left", "b.txt"), "utf8")).toBe("leftover\n");
    expect(stashList(repo)).toBe("");
  });

  test("a refresh while the team's setup steps wait for approval keeps a recorded failure", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    for (let i = 0; i < 3; i++) recordPoolFailure(repoName, treeSubject("golden"), 'setup step "pnpm" failed');
    const gate = spyOn(worktreeConfig, "evaluateReadyGate").mockResolvedValue({ steps: [{ run: "true" }], held: true } as never);
    try {
      expect(await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" })).toEqual(["golden"]);
    } finally {
      gate.mockRestore();
    }
    expect(poolProblems(repoName)).toMatchObject([{ tree: "golden", failures: 3 }]);
    expect(loadRegistry(repoName)[0]!.readyStamp).toBeUndefined();
    expect(loadRegistry(repoName)[0]!.treeMayBeInconsistent).toBe(true);
  });

  test("a held pass never clears the doubt a held install left, and the unheld pass reruns the steps tied to files, not the create-only ones", async () => {
    writeFileSync(join(repo, "tracked.txt"), "x");
    sh("git add tracked.txt && git -c user.email=t@t -c user.name=t commit -qm tracked && git push -q origin HEAD", repo);
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString(), readyStamp: execSync(`git -C ${repo} rev-parse HEAD`, { encoding: "utf8" }).trim(), treeMayBeInconsistent: true },
    ]);
    const ran: string[] = [];
    const step = { run: `echo ran >> ${repo}/.git/ran`, when: "changed:**" };
    const createOnly = { run: `echo created >> ${repo}/.git/ran` };
    const gate = spyOn(worktreeConfig, "evaluateReadyGate").mockResolvedValue({ steps: [step, createOnly], held: true } as never);
    try {
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
      expect(loadRegistry(repoName)[0]!.treeMayBeInconsistent).toBe(true);
      gate.mockResolvedValue({ steps: [step, createOnly], held: false } as never);
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    } finally {
      gate.mockRestore();
    }
    ran.push(...(existsSync(`${repo}/.git/ran`) ? readFileSync(`${repo}/.git/ran`, "utf8").trim().split("\n") : []));
    expect(ran).toEqual(["ran"]);
    expect(loadRegistry(repoName)[0]!.treeMayBeInconsistent).toBeUndefined();
  });

  test("a doubtful golden reruns a step whose only file was deleted since its stamp", async () => {
    writeFileSync(join(repo, "gone.txt"), "x");
    sh(`git add gone.txt && git ${GIT_ID} commit -qm add`, repo);
    const readyStamp = execSync(`git -C ${repo} rev-parse HEAD`, { encoding: "utf8" }).trim();
    sh(`git rm -q gone.txt && git ${GIT_ID} commit -qm remove && git push -q origin HEAD`, repo);
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString(), readyStamp, treeMayBeInconsistent: true },
    ]);
    const gate = spyOn(worktreeConfig, "evaluateReadyGate").mockResolvedValue({ steps: [{ run: `echo ran >> ${repo}/.git/ran`, when: "changed:gone.txt" }], held: false } as never);
    try {
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    } finally {
      gate.mockRestore();
    }
    expect(existsSync(`${repo}/.git/ran`)).toBe(true);
  });

  test("a doubtful golden whose files git cannot list runs nothing and keeps the doubt", async () => {
    const readyStamp = execSync(`git -C ${repo} rev-parse HEAD`, { encoding: "utf8" }).trim();
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString(), readyStamp, treeMayBeInconsistent: true },
    ]);
    for (let i = 0; i < 3; i++) recordPoolFailure(repoName, GOLDEN_SUBJECT, "a setup step failed");
    const gate = spyOn(worktreeConfig, "evaluateReadyGate").mockResolvedValue({ steps: [{ run: `echo created >> ${repo}/.git/ran` }], held: false } as never);
    const listed = spyOn(ready, "trackedFiles").mockResolvedValue(null);
    try {
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    } finally {
      listed.mockRestore();
      gate.mockRestore();
    }
    expect(existsSync(`${repo}/.git/ran`)).toBe(false);
    expect(loadRegistry(repoName)[0]!.treeMayBeInconsistent).toBe(true);
    expect(poolProblems(repoName)).toMatchObject([{ failures: 3 }]);
  });

  test("a golden run whose commit git cannot name keeps the doubt and its incidents", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    for (let i = 0; i < 3; i++) recordPoolFailure(repoName, GOLDEN_SUBJECT, "a setup step failed");
    const gate = spyOn(worktreeConfig, "evaluateReadyGate").mockResolvedValue({ steps: [{ run: "true" }], held: false } as never);
    const sha = spyOn(gitAsync, "headSha").mockResolvedValue(null);
    try {
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    } finally {
      sha.mockRestore();
      gate.mockRestore();
    }
    expect(loadRegistry(repoName)[0]!.treeMayBeInconsistent).toBe(true);
    expect(poolProblems(repoName)).toMatchObject([{ failures: 3 }]);
  });

  test("a golden refresh whose registry write drops keeps its incidents", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    for (let i = 0; i < 3; i++) recordPoolFailure(repoName, GOLDEN_SUBJECT, "a setup step failed");
    const patch = spyOn(patchModule, "patchTree").mockReturnValue(false);
    try {
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    } finally {
      patch.mockRestore();
    }
    expect(poolProblems(repoName)).toMatchObject([{ failures: 3 }]);
  });

  test("a member carrying the doubt does not rerun steps its diff skips", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "ephemeral", state: "on-deck", branch: "main", createdAt: new Date().toISOString(), readyStamp: execSync(`git -C ${repo} rev-parse HEAD`, { encoding: "utf8" }).trim(), treeMayBeInconsistent: true },
    ]);
    const step = { run: `echo ran >> ${repo}/.git/ran`, when: "changed:never-matches/**" };
    const gate = spyOn(worktreeConfig, "evaluateReadyGate").mockResolvedValue({ steps: [step], held: false } as never);
    try {
      await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    } finally {
      gate.mockRestore();
    }
    expect(existsSync(`${repo}/.git/ran`)).toBe(false);
  });

  test("a golden that refreshes with every step clears its own build failures", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    for (let i = 0; i < 3; i++) recordPoolFailure(repoName, GOLDEN_SUBJECT, "a setup step failed");
    await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    expect(poolProblems(repoName)).toEqual([]);
  });

  test("a spare tree that keeps failing is reported with the reason, and a good refresh clears it", async () => {
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    const originUrl = execSync(`git -C ${repo} remote get-url origin`, { encoding: "utf8" }).trim();
    sh(`git remote set-url origin ${repo}/no-such-origin`, repo);

    for (let i = 0; i < 3; i++) await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    expect(poolProblems(repoName)).toMatchObject([{ tree: "golden", failures: 3 }]);
    expect(poolProblems(repoName)[0]!.reason).toStartWith("could not fetch main: ");
    expect(poolProblems(repoName)[0]!.reason).toContain("no-such-origin");

    sh(`git remote set-url origin ${originUrl}`, repo);
    await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });
    expect(poolProblems(repoName)).toEqual([]);
  }, 60_000);

  test("a spare tree whose stash reapply conflicts is reset, with the stash kept", async () => {
    seedTracked();
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);
    writeFileSync(join(repo, "tracked.txt"), "local\n");
    // rt stashes with -u, so the conflicting pop restores this too; reset
    // --merge alone would leave it behind.
    mkdirSync(join(repo, "gen"), { recursive: true });
    writeFileSync(join(repo, "gen", "untracked.txt"), "scratch\n");
    const clone = cloneOrigin(repo);
    const upstream = pushFile(clone, "tracked.txt", "upstream\n");

    const events: Array<{ type: string; data: unknown }> = [];
    const ran = await freshenRepo({ repoName, repoPath: repo, emit: (type, data) => events.push({ type, data }), log: fakeLog() });

    expect(ran).toEqual([]);
    expect(await headSha(repo)).toBe(upstream);
    expect(unmergedPaths(repo)).toBe("");
    expect(readFileSync(join(repo, "tracked.txt"), "utf8")).toBe("upstream\n");
    expect(execSync("git status --porcelain", { cwd: repo, encoding: "utf8" })).toBe("");
    expect(stashList(repo)).toContain("!!GitHub_Desktop<main>");
    expect(execSync("git show 'stash@{0}^3:gen/untracked.txt'", { cwd: repo, encoding: "utf8" })).toBe("scratch\n");
    expect(events.some((e) => e.type === "worktree:stash-conflict")).toBe(true);
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.treeMayBeInconsistent).toBe(true);
  });

  test("a spare tree already stuck in a conflicted reapply is healed when rt's stash holds its changes", async () => {
    seedTracked();
    writeFileSync(join(repo, "tracked.txt"), "local\n");
    writeFileSync(join(repo, "untracked.txt"), "scratch\n");
    sh(`git stash push -u -m '!!GitHub_Desktop<main>'`, repo);
    const clone = cloneOrigin(repo);
    pushFile(clone, "tracked.txt", "upstream\n");
    sh(`git fetch -q origin && git merge -q --ff-only origin/main`, repo);
    try { sh(`git stash pop`, repo); } catch { /* the conflict is the point */ }
    expect(unmergedPaths(repo)).not.toBe("");
    saveRegistry(repoName, [
      {
        name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main",
        createdAt: new Date().toISOString(), retryFailures: 1167, treeMayBeInconsistent: true,
      },
    ]);
    const upstream2 = pushFile(clone, "other.txt", "more\n");

    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });

    expect(ran).toEqual(["golden"]);
    expect(await headSha(repo)).toBe(upstream2);
    expect(unmergedPaths(repo)).toBe("");
    expect(existsSync(join(repo, "untracked.txt"))).toBe(false);
    expect(stashList(repo)).toContain("!!GitHub_Desktop<main>");
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.retryFailures).toBe(0);
    expect(rec.treeMayBeInconsistent).toBeUndefined();
  });

  test("a stuck spare tree with no rt stash holding its changes is left alone", async () => {
    seedTracked();
    writeFileSync(join(repo, "tracked.txt"), "local\n");
    sh(`git stash push -u -m someone-elses`, repo);
    const clone = cloneOrigin(repo);
    pushFile(clone, "tracked.txt", "upstream\n");
    sh(`git fetch -q origin && git merge -q --ff-only origin/main`, repo);
    try { sh(`git stash pop`, repo); } catch { /* the conflict is the point */ }
    const stuck = unmergedPaths(repo);
    expect(stuck).not.toBe("");
    saveRegistry(repoName, [
      { name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main", createdAt: new Date().toISOString() },
    ]);

    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });

    expect(ran).toEqual([]);
    expect(unmergedPaths(repo)).toBe(stuck);
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.retryFailures).toBe(1);
  });

  test("a successful freshen clears a prior inconsistency flag along with retryFailures and nextRetryAt", async () => {
    const baseSha = await headSha(repo);
    saveRegistry(repoName, [
      {
        name: "golden", path: repo, kind: "golden", state: "on-deck", branch: "main",
        createdAt: new Date().toISOString(), readyStamp: baseSha!,
        retryFailures: 2, nextRetryAt: new Date(Date.now() + 60_000).toISOString(), treeMayBeInconsistent: true,
      },
    ]);
    await declareWorktrees(repo, repoName, {
      onDeck: 1,
      root: join(repo, ".worktrees"),
      ready: [{ run: "touch .freshened", when: "changed:tracked.txt" }],
    });
    const clone = cloneOrigin(repo);
    pushFile(clone, "tracked.txt", "bump\n");

    // An explicit `only` bypasses the nextRetryAt gate, same as a human
    // asking for this one tree by name.
    const ran = await freshenRepo({ repoName, repoPath: repo, emit: () => {}, log: fakeLog() }, { only: "golden" });

    expect(ran).toEqual(["golden"]);
    const rec = loadRegistry(repoName).find((t) => t.path === repo)!;
    expect(rec.retryFailures).toBe(0);
    expect(rec.nextRetryAt).toBeUndefined();
    expect(rec.treeMayBeInconsistent).toBeUndefined();
  });
});
