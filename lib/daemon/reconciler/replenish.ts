/**
 * Replenish / shrink duty (spec §6.4): grows a repo's on-deck pool toward its
 * declared size, then disposes the stalest ready entries once it's over.
 * Shrink co-locates with replenish in this one function rather than a
 * separate module: both read the same `poolCounts` snapshot and share the
 * same per-repo pass, so splitting them would just duplicate that read.
 */

import { existsSync, statfsSync, statSync } from "fs";
import { dirname, resolve } from "path";
import {
  findByPath,
  GOLDEN_BRANCH,
  isRtOwnedBranch,
  loadRegistry,
  type TreeRecord,
} from "../../worktree/registry.ts";
import { headSha, remoteDefaultRef, runGit } from "../../worktree/git-async.ts";
import { withTreeLock } from "../../worktree/locks.ts";
import { createTree, scrapTree, type CreateDeps, type CreateResult } from "../../worktree/create.ts";
import { hydrateTree, type CloneRunner, type HydrateResult } from "../../worktree/hydrate.ts";
import { disposeTree } from "../../worktree/dispose.ts";
import { loadWorktreeRepoConfig, type WorktreeAppConfig } from "../../worktree/config.ts";
import { backoffDelayMs, type FreshenDeps } from "./freshen.ts";
import { CREATE_SUBJECT, GOLDEN_SUBJECT, recordPoolFailure } from "../../worktree/pool-health.ts";
import { goldenRoot } from "../../rt-paths.ts";
import type { RunningRunScan } from "../../runs/store.ts";

// Machine-side clamp (S077): no team declaration builds more than this on one laptop.
export const WORKTREE_ONDECK_CEILING = 5;
// Room for one tree plus a multi-GB monorepo install's transient peak (2026-08-21 wedge profile).
export const WORKTREE_MIN_FREE_DISK_GB = 5;

/**
 * S089: a provision's cold `createTree` (handlers/worktree.ts) and this
 * reconciler's own replenish `createTree` can run concurrently for the same
 * repo, both `git fetch origin <branch>` against the same repoPath... the
 * loser fails to lock refs/remotes/origin/<branch>, and that failure gets
 * charged to createBackoff (a 5-to-30-minute replenish hold) for what was
 * really just contention, not a genuine failure. Chained per repoPath so
 * concurrent callers queue instead of racing; a rejected holder still
 * releases the lock for the next one.
 */
const createLocks = new Map<string, Promise<void>>();

export function withCreateLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const prior = createLocks.get(repoPath) ?? Promise.resolve();
  const ready = prior.catch(() => {}); // a previous holder's rejection must not block the next one
  const result = ready.then(fn);
  const tracked: Promise<void> = result.then(() => undefined, () => undefined);
  createLocks.set(repoPath, tracked);
  void tracked.finally(() => {
    if (createLocks.get(repoPath) === tracked) createLocks.delete(repoPath);
  });
  return result;
}

/** Per-repo create-backoff state: failure count and the next retry deadline. */
export type CreateBackoffMap = Map<string, { failures: number; nextRetryAt: string }>;

/**
 * Default create backoff (spec §6.4): failure N waits one pass doubled N-1
 * times, capped at 30 minutes.
 *
 * A failed `createTree` scraps its own registry row, so there is no on-disk row
 * left to hang retry bookkeeping off... without this, a persistently failing
 * ready step (a broken install costing minutes per attempt) is retried on every
 * cache tick, forever. The state is in-memory, same as the create-lock map
 * above it: a daemon restart clearing the backoff costs one wasted attempt,
 * which is cheaper than persisting a transient.
 *
 * A reconciler instance threads its OWN map through `deps.backoff` so two
 * instances never charge each other's failures; this module-scope map is the
 * fallback for a caller that omits one.
 */
export const createBackoff: CreateBackoffMap = new Map();

/**
 * Free disk under `path`, in gigabytes, via statfs. A probe failure (path not
 * yet resolvable, permission) degrades to "enough disk" rather than blocking
 * replenish on a signal that was never meant to gate anything on its own.
 */
export async function hasFreeDiskGb(path: string, gb: number): Promise<boolean> {
  try {
    const stats = statfsSync(path);
    return stats.bavail * stats.bsize >= gb * 1024 ** 3;
  } catch {
    return true;
  }
}

/** The active backoff deadline for a repo, or null when creates may run now. */
function createBlockedUntil(backoff: CreateBackoffMap, repoName: string): string | null {
  const entry = backoff.get(repoName);
  if (!entry) return null;
  return Date.parse(entry.nextRetryAt) > Date.now() ? entry.nextRetryAt : null;
}

function noteCreateFailure(backoff: CreateBackoffMap, repoName: string): { failures: number; nextRetryAt: string } {
  const failures = (backoff.get(repoName)?.failures ?? 0) + 1;
  const entry = {
    failures,
    nextRetryAt: new Date(Date.now() + backoffDelayMs(failures)).toISOString(),
  };
  backoff.set(repoName, entry);
  return entry;
}

/**
 * A team setup step's command and output can carry a credential, so its
 * failure is recorded with neither (both are in the daemon log). rt's own
 * steps keep their names and git's line, and only rt's own fetch can mean the
 * Mac is offline.
 */
function recordBuildFailure(repoName: string, subject: string, result: object): void {
  const r = result as { failedStep?: string; output?: string; stage?: "fetch" | "setup" };
  if (r.stage === "setup") return recordPoolFailure(repoName, subject, "a setup step failed");
  const what = r.failedStep ? `step "${r.failedStep}" failed` : "the build failed";
  recordPoolFailure(repoName, subject, what, r.output ?? "", { network: r.stage === "fetch" });
}

export function findGolden(trees: TreeRecord[]): TreeRecord | undefined {
  return trees.find((t) => t.kind === "golden");
}

export type CreateMode = { mode: "hydrate"; golden: TreeRecord } | { mode: "cold"; why: string };

/** Pure: whether the next member build can be a hydration. Every "no" is a cold create, never a skipped build. */
export function chooseCreateMode(
  trees: TreeRecord[],
  cfgRoot: string,
  sameVolume: (a: string, b: string) => boolean,
): CreateMode {
  const golden = findGolden(trees);
  if (!golden) return { mode: "cold", why: "no golden" };
  if (golden.state !== "on-deck") return { mode: "cold", why: `golden is ${golden.state ?? "unstated"}` };
  // A fetch failure leaves the donor fit: hydration adds at a local sha and
  // clones local files, so it needs no network at all. Refusing the golden
  // for that is exactly what stops the pool refilling during an upstream
  // outage. `nextRetryAt` and `retryFailures` govern freshen's own retry
  // schedule and say nothing about the tree on disk; only a failure that may
  // have left it inconsistent with readyStamp disqualifies it as a donor.
  if (golden.treeMayBeInconsistent) return { mode: "cold", why: "golden tree may be inconsistent with its readyStamp" };
  if (!golden.readyStamp) return { mode: "cold", why: "golden has no readyStamp" };
  if (!sameVolume(golden.path, cfgRoot)) return { mode: "cold", why: "golden and pool root are on different volumes" };
  return { mode: "hydrate", golden };
}

/** The nearest ancestor of `p` that exists: a not-yet-created path always lands on this ancestor's device. */
export function nearestExisting(p: string): string {
  let cur = resolve(p);
  while (!existsSync(cur)) {
    const up = dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
  return cur;
}

// The probe must never create the pool root: an existing pool root is what
// tells reconcile's isHeldByUnreadableMount (reconcile.ts) that the mount is
// live, so materializing it here would make a genuinely vanished mount look
// present, un-hold its rows, and let them accrue misses toward pruning.
export function sameDev(a: string, b: string): boolean {
  try {
    return statSync(nearestExisting(a)).dev === statSync(nearestExisting(b)).dev;
  } catch {
    return false;
  }
}

/**
 * Build one member tree: hydrate from a ready golden, falling back to a cold
 * create on any hydrate failure. Shared by replenish and the provision/create
 * handlers, all of which already hold the repo's create lock before calling
 * this, so it must never take one itself... `hydrateTree` takes the member
 * and donor tree locks in that order underneath it, and a second create-lock
 * acquisition here would deadlock a caller that already holds it.
 */
export async function buildMember(
  deps: CreateDeps & {
    cfgRoot: string;
    sameVolume: (a: string, b: string) => boolean;
    clone?: CloneRunner;
    via: "replenish" | "provision" | "create";
    log: { debug?: (...args: unknown[]) => void };
  },
): Promise<CreateResult & { hydratedFrom?: string }> {
  const { repoName, repoPath, emit, log, cfgRoot, sameVolume, clone, via } = deps;
  const chosen = chooseCreateMode(loadRegistry(repoName), cfgRoot, sameVolume);
  if (chosen.mode === "hydrate") {
    const h = await hydrateTree({ repoName, repoPath, emit, log, golden: chosen.golden, clone });
    if (h.ok) return { ...h, hydratedFrom: chosen.golden.name };
    if (h.error === "busy") return h;
    // Every hydrate failure, not just the two clone exits that map to
    // "unavailable": hydration is an optimization over cold create and
    // never a replacement for it, so a donor rt cannot read (an older
    // `rt` with no hydrate-clone verb, a path tracked at the golden's
    // stamp but ignored at its HEAD, a clone that timed out) must leave
    // the pool refilling the slow way rather than stop it refilling. At
    // warn, so a hydrate that is persistently broken reads as broken
    // rather than merely slow.
    log.warn(
      { repo: repoName, via, error: h.error, reason: h.error === "hydrate-unavailable" ? h.detail : h.failedStep },
      "worktree build: hydrate failed; falling back to cold create",
    );
  } else {
    log.debug?.({ repo: repoName, via, why: chosen.why }, "worktree build: cold create");
  }
  return createTree({ repoName, repoPath, emit, log });
}

/** On-deck / creating counts used to decide whether to grow or shrink the pool. */
export function poolCounts(repoName: string): {
  ready: number;
  totalUnclaimed: number;
  onDeckEntries: TreeRecord[];
} {
  const trees = loadRegistry(repoName);
  const now = Date.now();
  const onDeckEntries = trees.filter((t) => t.kind === "ephemeral" && t.state === "on-deck");
  const creatingEntries = trees.filter((t) => t.kind === "ephemeral" && t.state === "creating");
  const ready = onDeckEntries.filter((t) => !t.nextRetryAt || Date.parse(t.nextRetryAt) <= now).length;
  return { ready, totalUnclaimed: onDeckEntries.length + creatingEntries.length, onDeckEntries };
}

/**
 * Grow the on-deck pool toward `onDeck` (serially... one `createTree` in
 * flight at a time, which `runOnce` awaiting each pass makes natural), then
 * shrink it back down by disposing the stalest ready entries when it's over.
 *
 * Replenish is bounded on both axes. Within a pass it is bounded to the deficit
 * measured once at the start, not re-derived from live state on every
 * iteration: `createTree` scraps its own registry row on failure, so an
 * always-failing config would otherwise re-read "still short" forever and spin
 * this pass indefinitely. Across passes it is bounded by `createBackoff`... the
 * first failure of a pass ends replenish for that repo and holds it off for the
 * doubling backoff window, so a broken ready step costs one multi-minute
 * attempt per window instead of `onDeck` attempts per cache tick.
 */
export async function replenishAndShrink(
  deps: FreshenDeps & {
    backoff?: CreateBackoffMap;
    /** Threaded into the shrink path's disposeTree call; wired from `findRunningRunByWorktree` in lib/runs/store.ts. */
    findRunningRun: (worktree: string) => RunningRunScan;
    /** Test seam for the artifact-clone step of hydration; production omits it. */
    clone?: CloneRunner;
    /** Test seam for the golden/pool-root volume check; default is a real statSync. */
    sameVolume?: (a: string, b: string) => boolean;
  },
  creationPromises: Map<string, Promise<void>>,
  appConfig: WorktreeAppConfig,
): Promise<void> {
  const { repoName, repoPath, emit, log } = deps;
  // The reconciler instance threads its own map; a direct caller that omits
  // one lands on the module-scope default.
  const backoff = deps.backoff ?? createBackoff;
  const cfg = await loadWorktreeRepoConfig(repoName, repoPath);
  // A store rung's onDeck is a team declaration; the ceiling is this machine's
  // own limit and always wins, so it clamps here rather than in the sanitizer.
  const onDeck = Math.min(cfg.onDeck, WORKTREE_ONDECK_CEILING);
  if (onDeck <= 0) {
    const golden = findGolden(loadRegistry(repoName));
    if (golden) {
      // The branch goes with it: a left-behind rt/golden makes the next
      // golden's `git worktree add -b` fail for as long as it exists.
      const result = await withCreateLock(repoPath, () =>
        withTreeLock(golden.path, () =>
          scrapTree({ repoName, repoPath, emit, log }, golden, { deleteBranch: isRtOwnedBranch(golden.branch) }),
        ),
      );
      if (result !== "busy") {
        log.info({ repo: repoName }, "replenish: onDeck is 0; scrapped the golden");
      }
    }
    return;
  }

  // Lazy and memoized once per pass, not eagerly: `sameVolume` degrades to
  // false on a missing path, and `chooseCreateMode` only reaches this once it
  // holds a golden row, whose path therefore exists.
  let volumeOk: boolean | undefined;
  const sameVolumeForPass = (a: string, b: string): boolean => {
    volumeOk ??= (deps.sameVolume ?? sameDev)(a, b);
    return volumeOk;
  };

  await scrapStrandedSpares(deps);

  let { ready, totalUnclaimed } = poolCounts(repoName);
  let budget = Math.max(0, onDeck - totalUnclaimed);
  while (budget > 0 && ready < onDeck && totalUnclaimed < onDeck) {
    // Checked per iteration, not once per pass: a failure recorded by the
    // attempt above must end this pass's replenish too, or the pass still
    // burns `onDeck` full builds on the same broken step.
    const blockedUntil = createBlockedUntil(backoff, repoName);
    if (blockedUntil) {
      log.debug?.(
        { repo: repoName, nextRetryAt: blockedUntil },
        "replenish: skipped... create backoff in effect",
      );
      break;
    }
    // cfg.root, not repoPath: createTree writes under cfg.root, and the RT-52
    // default root lives off-repo (~/.mattstack/rt/worktrees/<identity>), which
    // can be a different volume than the repo's own filesystem.
    if (!(await hasFreeDiskGb(nearestExisting(cfg.root), WORKTREE_MIN_FREE_DISK_GB))) {
      log.warn({ repo: repoName }, "replenish: skipped, free disk below threshold");
      break;
    }
    budget--;
    const p: Promise<void> = withCreateLock(repoPath, () =>
      buildMember({ repoName, repoPath, emit, log, cfgRoot: cfg.root, sameVolume: sameVolumeForPass, clone: deps.clone, via: "replenish" }),
    )
      .then((result: CreateResult | HydrateResult) => {
        if (result.ok) {
          backoff.delete(repoName);
          return;
        }
        // "busy" is another holder of the tree lock, not a failing build: it
        // neither earns a backoff nor clears one.
        if (result.error === "busy") return;
        const failedStep = "failedStep" in result ? result.failedStep : undefined;
        const { failures, nextRetryAt } = noteCreateFailure(backoff, repoName);
        recordBuildFailure(repoName, CREATE_SUBJECT, result);
        log.warn(
          { repo: repoName, error: result.error, failedStep, failures, nextRetryAt },
          "worktree reconciler: replenish create failed",
        );
      })
      .catch((err) => {
        const { failures, nextRetryAt } = noteCreateFailure(backoff, repoName);
        recordPoolFailure(repoName, CREATE_SUBJECT, "rt hit an unexpected error", err instanceof Error ? err.message : String(err));
        log.warn(
          { err, repo: repoName, failures, nextRetryAt },
          "worktree reconciler: replenish create threw",
        );
      })
      .finally(() => {
        if (creationPromises.get(repoName) === p) creationPromises.delete(repoName);
      });
    creationPromises.set(repoName, p);
    await p;
    ({ ready, totalUnclaimed } = poolCounts(repoName));
  }

  // `attempted` guards against spinning forever on an entry disposeTree keeps
  // refusing (e.g. a guard failure)... each path gets one shrink attempt per
  // pass; a refusal just leaves it for the next pass rather than looping here.
  let counts = poolCounts(repoName);
  const attempted = new Set<string>();
  while (counts.ready > onDeck) {
    const now = Date.now();
    const eligible = counts.onDeckEntries.filter(
      (t) => !attempted.has(t.path) && (!t.nextRetryAt || Date.parse(t.nextRetryAt) <= now),
    );
    if (eligible.length === 0) break;
    const stalest = eligible.reduce((a, b) =>
      Date.parse(a.readyAt ?? a.createdAt) <= Date.parse(b.readyAt ?? b.createdAt) ? a : b,
    );
    attempted.add(stalest.path);
    await withTreeLock(stalest.path, async () => {
      // Same revalidation as freshen: `stalest` is a snapshot from this
      // iteration's `poolCounts()` read; re-check it under the lock before
      // disposing so a claim that landed since (no grace guard applies here...
      // auto is false) can't get its tree deleted out from under it.
      const fresh = findByPath(loadRegistry(repoName), stalest.path);
      if (!fresh || fresh.kind !== "ephemeral" || fresh.state !== "on-deck") {
        log.debug?.(
          { repo: repoName, tree: stalest.name, path: stalest.path },
          "shrink: skipping... tree changed since candidacy was decided",
        );
        return;
      }
      await disposeTree(
        { repoName, repoPath, cacheEntries: {}, emit, log, killProcesses: appConfig.killProcesses, findRunningRun: deps.findRunningRun },
        fresh,
        { auto: false },
      );
    });
    counts = poolCounts(repoName);
  }

  await ensureGolden(deps, backoff, cfg.root);
}

/**
 * Judged against the same default branch a build starts from, so a rebuilt
 * tree is never stranded again. Exit 1 is git's "not an ancestor"; any other
 * exit is git failing to answer, never a reason to scrap.
 */
async function onLostHistory(rec: TreeRecord): Promise<boolean> {
  const defaultRef = `refs/remotes/${await remoteDefaultRef(rec.path)}`;
  return (await runGit(rec.path, ["merge-base", "--is-ancestor", "HEAD", defaultRef])).exitCode === 1;
}

/**
 * A spare tree (on deck, or the golden) on history its default branch no
 * longer has, after a force-push or a history rewrite upstream, can never
 * fast-forward again. It holds nobody's work, so it is scrapped and this
 * pass builds a fresh one in its place. Create lock, then tree lock, the
 * order every other scrap takes: the create lock keeps a hydrate from
 * copying a golden mid-scrap, the tree lock keeps a claim out.
 */
async function scrapStrandedSpares(deps: FreshenDeps): Promise<void> {
  const { repoName, repoPath, emit, log } = deps;
  const spare = (t: TreeRecord) => t.kind === "golden" || (t.kind === "ephemeral" && t.state === "on-deck");
  for (const rec of loadRegistry(repoName).filter(spare)) {
    if (!existsSync(rec.path) || !(await onLostHistory(rec))) continue;
    await withCreateLock(repoPath, () =>
      withTreeLock(rec.path, async () => {
        const fresh = findByPath(loadRegistry(repoName), rec.path);
        if (!fresh || !spare(fresh) || fresh.kind !== rec.kind || !(await onLostHistory(fresh))) return;
        const oldHead = await headSha(fresh.path);
        await scrapTree({ repoName, repoPath, emit, log }, fresh, { deleteBranch: isRtOwnedBranch(fresh.branch) });
        const gone = !findByPath(loadRegistry(repoName), fresh.path);
        log.warn(
          { repo: repoName, tree: fresh.name, oldHead },
          gone
            ? "replenish: scrapped a spare tree on history its default branch no longer has; a fresh one replaces it"
            : "replenish: a spare tree on history its default branch no longer has could not be scrapped yet; the next pass retries",
        );
      }),
    );
  }
}

/**
 * Build the donor, once the pass has nothing else to do. Last, not first: this
 * is a full cold create (minutes on a monorepo) and it runs under the repo's
 * create lock, which `worktree:provision` queues on too. Ahead of member
 * top-up it would push a provision past its own timeout on the very first
 * pass after this lands. Members cold-create until a golden exists and
 * hydrate from the next pass on, which is the steady state either way.
 */
async function ensureGolden(
  deps: FreshenDeps & { backoff?: CreateBackoffMap; sameVolume?: (a: string, b: string) => boolean },
  backoff: CreateBackoffMap,
  cfgRoot: string,
): Promise<void> {
  const { repoName, repoPath, emit, log } = deps;
  // Its own backoff key, so a broken donor build never holds off member
  // creates, which stay on the cold path meanwhile.
  const goldenKey = `${repoName}#golden`;
  if (findGolden(loadRegistry(repoName)) || createBlockedUntil(backoff, goldenKey)) return;
  // A cross-volume pool root refuses every hydration anyway (clonefile is
  // EXDEV across volumes), so building the donor at all would only pay a
  // full cold build, and every freshen after it, for zero hydrations.
  if (!(deps.sameVolume ?? sameDev)(goldenRoot(repoName), cfgRoot)) {
    log.warn({ repo: repoName }, "replenish: golden skipped, pool root is on a different volume");
    return;
  }
  // nearestExisting: the golden root does not exist before the first build,
  // and statfs on a missing path degrades to "enough disk".
  if (!(await hasFreeDiskGb(nearestExisting(goldenRoot(repoName)), WORKTREE_MIN_FREE_DISK_GB))) {
    log.warn({ repo: repoName }, "replenish: golden skipped, free disk below threshold");
    return;
  }
  const g = await withCreateLock(repoPath, async () => {
    // An overlapping pass built it while this one waited; a second build would
    // fail on the fixed branch, and its cleanup would scrap the live golden.
    if (findGolden(loadRegistry(repoName))) return null;
    // The golden's branch name is fixed, so one a past scrap left behind would
    // fail every build. Git refuses to delete a branch a worktree has checked out.
    await runGit(repoPath, ["branch", "-D", GOLDEN_BRANCH]);
    return createTree({ repoName, repoPath, emit, log, target: "golden" });
  });
  if (!g || g.ok) {
    backoff.delete(goldenKey);
    return;
  }
  if (g.error === "busy") return;
  const { failures, nextRetryAt } = noteCreateFailure(backoff, goldenKey);
  recordBuildFailure(repoName, GOLDEN_SUBJECT, g);
  log.warn(
    { repo: repoName, error: g.error, failedStep: g.failedStep, failures, nextRetryAt },
    "worktree reconciler: golden create failed",
  );
}

export const __test__ = {
  withCreateLock,
  replenishAndShrink,
  poolCounts,
  createBackoff,
  hasFreeDiskGb,
  WORKTREE_ONDECK_CEILING,
  WORKTREE_MIN_FREE_DISK_GB,
};
