/**
 * Cold create: allocate a fresh ephemeral worktree from scratch.
 *
 * Registry-first ordering is load-bearing: the "creating" entry is written
 * BEFORE `git worktree add` runs, and the tree lock is taken before that
 * write. That way a crash mid-create always leaves a registry row a sweep
 * can find and reconcile, never an orphaned worktree the registry doesn't
 * know about. Any failure after the registry write scraps everything
 * (worktree + on-deck branch + registry row) and reports typed detail.
 */

import { existsSync } from "fs";
import { isAbsolute, join, relative } from "path";
import {
  GOLDEN_BRANCH,
  GOLDEN_NAME,
  loadRegistry,
  saveRegistry,
  usedNames,
  type TreeKind,
  type TreeRecord,
} from "./registry.ts";
import { goldenRoot } from "../rt-paths.ts";
import {
  runGit,
  remoteDefaultRef,
  headSha,
  ensureInfoExclude,
  listWorktreesAsync,
  onDeckBranchNames,
} from "./git-async.ts";
import { runGitOrigin } from "./fetch-auth.ts";
import { nextTreeName } from "./names.ts";
import { loadWorktreeRepoConfig, evaluateReadyGate, type WorktreeRepoConfig } from "./config.ts";
import { runReadySteps } from "./ready.ts";
import { withTreeLock } from "./locks.ts";
import { reapTrashDir, trashTree } from "./trash.ts";
import { reconcileForRepo } from "../daemon/doppler-sync.ts";
import { deriveRepoIdentity } from "../settings/identity.ts";
import { MAX_LOGGED_OUTPUT, outputTail } from "../subprocess.ts";
import { applyFsmonitorOff } from "./fsmonitor.ts";
import { clearAfterBuild, clearBeforeBuild } from "./pool-health.ts";

const CREATE_TIMEOUT_MS = 5 * 60_000;

export interface CreateDeps {
  repoName: string;
  repoPath: string;
  emit: (type: string, data: unknown) => void;
  log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  /** "golden" builds the hydration donor at goldenRoot with a fixed name; default is a pool member. */
  target?: "member" | "golden";
}

export type CreateResult =
  | { ok: true; tree: TreeRecord }
  /** `stage` says whose command failed: rt's own fetch, or a team setup step whose text rt never repeats. */
  | { ok: false; error: "create-failed"; failedStep?: string; output?: string; stage?: "fetch" | "setup" }
  | { ok: false; error: "busy" };

/**
 * A name no tree has and no `on-deck/<name>` branch holds: `git worktree add
 * -b` fails on a branch left behind by a tree the registry no longer knows.
 * The branches are read first: nothing may await between the registry read
 * and the pick, or a tree another build just added is missed.
 */
export async function newMemberName(repoName: string, repoPath: string, pool: string[] | undefined): Promise<string> {
  const branchNames = await onDeckBranchNames(repoPath);
  return nextTreeName(repoName, pool, new Set([...usedNames(loadRegistry(repoName)), ...branchNames]));
}

export async function createTree(deps: CreateDeps): Promise<CreateResult> {
  const { repoName, repoPath } = deps;
  const cfg = await loadWorktreeRepoConfig(repoName, repoPath);
  const golden = deps.target === "golden";
  const name = golden ? GOLDEN_NAME : await newMemberName(repoName, repoPath, cfg.namePool);
  const path = golden ? goldenRoot(repoName) : join(cfg.root, name);

  // The default pool root (RT-52) lives outside the clone, so info/exclude is
  // only needed when a user override points root back inside the repo.
  const rel = relative(repoPath, cfg.root);
  const rootInsideRepo = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  if (rootInsideRepo) {
    await ensureInfoExclude(repoPath, `${rel.split("/")[0]}/`);
  }

  const outcome = await withTreeLock(path, () => runCreate(deps, cfg, name, path));
  if (outcome === "busy") {
    return { ok: false, error: "busy" };
  }
  return outcome;
}

async function runCreate(
  deps: CreateDeps,
  cfg: WorktreeRepoConfig,
  name: string,
  path: string,
): Promise<CreateResult> {
  const { repoName, repoPath, emit, log } = deps;
  const golden = deps.target === "golden";
  const branch = golden ? GOLDEN_BRANCH : `on-deck/${name}`;
  const kind: TreeKind = golden ? "golden" : "ephemeral";

  const rec: TreeRecord = {
    name,
    path,
    kind,
    state: "creating",
    branch,
    createdAt: new Date().toISOString(),
  };

  // Registry-first: this write must land before any git mutation below.
  const trees = loadRegistry(repoName);
  trees.push(rec);
  if (!saveRegistry(repoName, trees)) {
    log.warn({ repo: repoName, tree: name, path }, "worktree create: registry-first write dropped; no git mutation attempted");
    return { ok: false, error: "create-failed", failedStep: "registry-write" };
  }
  clearBeforeBuild(repoName, name);

  // Only a branch this attempt's own `git worktree add -b` brought into being
  // may be deleted on the way out.
  let branchCreated = false;

  const fail = async (failedStep: string, output: string, stage?: "fetch" | "setup"): Promise<CreateResult> => {
    // The output is the whole diagnosis (which install died, and why); without
    // it the log says only which step's name failed.
    log.warn(
      { repo: repoName, tree: name, failedStep, output: outputTail(output, MAX_LOGGED_OUTPUT) },
      "worktree create failed",
    );
    await scrapTree(deps, rec, { deleteBranch: branchCreated });
    return { ok: false, error: "create-failed", failedStep, output, ...(stage ? { stage } : {}) };
  };

  const defaultRef = await remoteDefaultRef(repoPath);
  const defaultBranchName = defaultRef.replace(/^origin\//, "");

  const fetchResult = await runGitOrigin(repoPath, ["fetch", "origin", defaultBranchName], {
    timeoutMs: CREATE_TIMEOUT_MS,
  });
  if (fetchResult.exitCode !== 0) {
    return fail(`git fetch origin ${defaultBranchName}`, fetchResult.stdout + fetchResult.stderr, "fetch");
  }

  const addResult = await runGit(
    repoPath,
    ["worktree", "add", "-b", branch, path, defaultRef],
    { timeoutMs: CREATE_TIMEOUT_MS },
  );
  if (addResult.exitCode !== 0) {
    return fail(`git worktree add -b ${branch} ${path} ${defaultRef}`, addResult.stdout + addResult.stderr);
  }
  branchCreated = true;
  await applyFsmonitorOff({ repoName, repoPath, tree: name, path, via: "create" }, log);

  // Scopes before ready steps: a step may shell out to `doppler`, which resolves
  // its project from this tree's path and fails "must specify a project" until
  // the path is scoped. The periodic cache-refresh reconcile would scope it
  // later, but only after this create has already failed and scrapped the tree.
  const gitEntries = await listWorktreesAsync(repoPath);
  if (gitEntries === null) {
    log.warn({ repo: repoName, tree: name, path }, "worktree create: git worktree list failed; skipping doppler sync");
  } else {
    const worktreeRoots = gitEntries.map((w) => w.path);
    const derived = await deriveRepoIdentity(repoPath);
    const repoIdentity = derived.kind === "remote" ? derived.id : null;
    await reconcileForRepo({ repoIdentity, worktreeRoots });
  }

  const { steps: readySteps, held } = await evaluateReadyGate(cfg, repoName, repoPath);
  if (held) {
    log.warn({ repo: repoName, tree: name }, "worktree create: team `ready` steps held pending approval; run `rt worktree ready-approve`");
    emit("worktree:ready-held", { repo: repoName, tree: name });
  }
  const readyResult = await runReadySteps(path, readySteps);
  if (!readyResult.ok) {
    return fail(readyResult.failedStep, readyResult.output, "setup");
  }

  // A held team ladder means the excluded steps never ran — stamping
  // readyAt/readyStamp here anyway would let a later freshen's
  // changedSince(readyStamp, HEAD) diff look clean and skip a
  // changed:<glob> step that never actually ran, even once approved.
  const readyStamp = held ? null : await headSha(path);
  const updated: TreeRecord = {
    ...rec,
    state: "on-deck",
    ...(held ? {} : { readyAt: new Date().toISOString() }),
    ...(readyStamp ? { readyStamp } : {}),
  };

  const finalTrees = loadRegistry(repoName).map((t) => (t.path === path ? updated : t));
  if (!saveRegistry(repoName, finalTrees)) {
    log.warn(
      { repo: repoName, tree: name, path },
      "worktree create: final registry flip dropped; leaving row creating",
    );
    return { ok: false, error: "create-failed", failedStep: "registry-flip" };
  }

  if (!held) clearAfterBuild(repoName, golden);
  emit("worktree:created", { repo: repoName, tree: name, path, kind });
  log.info({ repo: repoName, tree: name, path }, "worktree created");

  return { ok: true, tree: updated };
}

/**
 * Get rid of a half-built tree: rename it into trash (see trash.ts) with a
 * detached reap behind it, prune the registration, drop the registry entry,
 * and, only when the caller says the branch is one it created
 * (`deleteBranch`), delete that branch too. The default is to leave the ref
 * alone: this is the tolerant path, and a create that failed BECAUSE the
 * branch name was already taken would otherwise delete the user's own ref.
 * Tolerant of partial existence... the
 * worktree may not exist yet (git worktree add never ran or failed before
 * creating it), and the branch may not exist either — and, since it renames
 * rather than asking git to unlink, it returns instantly however far the
 * install got before the create failed.
 */
/** Whether `path` has a `.git` entry, the one cheap signal a git worktree (or repo) always carries. A desynced registry row pointing at a directory rt never created must fail this, or scrap's rm -rf would trash arbitrary content. */
function looksLikeWorktreeDir(path: string): boolean {
  return existsSync(join(path, ".git"));
}

export async function scrapTree(
  deps: CreateDeps,
  rec: TreeRecord,
  opts: { deleteBranch?: boolean } = {},
): Promise<void> {
  if (existsSync(rec.path) && !looksLikeWorktreeDir(rec.path)) {
    deps.log.warn(
      { repo: deps.repoName, tree: rec.name, path: rec.path },
      "worktree scrap: path exists with no .git entry; refusing to trash a directory rt did not create",
    );
    return;
  }

  const trashed = await trashTree(rec.path, rec.name);
  if (trashed.ok) {
    void reapTrashDir(trashed.trashPath, deps.log);
  } else if (existsSync(rec.path)) {
    // Absent is the normal case here (`git worktree add` may never have run);
    // present-and-unrenameable means the tree is still on disk, so keep its
    // branch and registry record — dropping them would strand a live
    // directory as unmanaged. The reconciler scraps orphaned `creating`
    // entries every pass, so this retries until the rename goes through.
    deps.log.warn(
      { repo: deps.repoName, tree: rec.name, path: rec.path, err: trashed.err },
      "worktree scrap: trash rename failed",
    );
    return;
  }
  // Drops this tree's own registration, which git finds by path with the
  // folder gone. Never a repo-wide prune: that would also drop the
  // registration of a tree whose mount is unreadable right now. Scrap is the
  // tolerant path, so every step below runs on best effort.
  await runGit(deps.repoPath, ["worktree", "remove", "--force", rec.path]);
  if (rec.branch && opts.deleteBranch) {
    await runGit(deps.repoPath, ["branch", "-D", rec.branch]);
  }
  const trees = loadRegistry(deps.repoName).filter((t) => t.path !== rec.path);
  saveRegistry(deps.repoName, trees);
}
