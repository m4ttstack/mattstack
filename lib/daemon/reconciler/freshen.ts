/**
 * Freshen duty (spec §6.3): fast-forwards on-deck ephemeral trees and opted-in
 * idle main clones onto the default branch, then reruns whatever ready steps
 * that advances. The step's contract (`FreshenDeps` in, freshened tree names
 * out) is stable.
 */

import type { Logger } from "pino";
import {
  findByPath,
  loadRegistry,
  type TreeRecord,
} from "../../worktree/registry.ts";
import { patchTree } from "../../worktree/patch.ts";
import { clearPoolFailure, GOLDEN_SUBJECT, recordPoolFailure, treeSubject } from "../../worktree/pool-health.ts";
import {
  findDesktopStashAsync,
  gitOk,
  headSha,
  MUTATING_TIMEOUT_MS,
  readStatusAsync,
  remoteDefaultRef,
  runGit,
  stashChangesAsync,
} from "../../worktree/git-async.ts";
import { runGitOrigin } from "../../worktree/fetch-auth.ts";
import { withTreeLock } from "../../worktree/locks.ts";
import { classifyDirtyAsync } from "../../worktree/dispose.ts";
import { changedSince, stepsToRun, runReadySteps, trackedFiles } from "../../worktree/ready.ts";
import { MAX_LOGGED_OUTPUT, outputTail } from "../../subprocess.ts";
import {
  loadWorktreeAppConfig,
  loadWorktreeRepoConfig,
  evaluateReadyGate,
} from "../../worktree/config.ts";

const FRESHEN_FETCH_TIMEOUT_MS = 5 * 60_000;
/** The backoff "pass" unit: failure N waits pass * 2^(N-1), capped below. */
const FRESHEN_PASS_MS = 5 * 60_000;
const FRESHEN_MAX_BACKOFF_MS = 30 * 60_000;

/**
 * Delay after the Nth consecutive failure: one pass, doubled N-1 times, capped.
 * Shared by the freshen retry stamp and the per-repo create backoff (spec §6.4)
 *... both count in passes and both cap at 30 minutes.
 */
export function backoffDelayMs(failures: number): number {
  return Math.min(FRESHEN_PASS_MS * 2 ** (failures - 1), FRESHEN_MAX_BACKOFF_MS);
}

/**
 * Whether the index holds unmerged entries (a conflicted merge or stash pop),
 * or null when git could not read it: unknown, never "clean".
 */
async function hasUnmergedPaths(cwd: string): Promise<boolean | null> {
  const r = await runGit(cwd, ["ls-files", "--unmerged"]);
  if (r.exitCode !== 0) return null;
  return r.stdout.trim().length > 0;
}

/** Paths git clean is handed per call, so a huge stash stays under ARG_MAX. */
const CLEAN_BATCH = 200;

export interface FreshenDeps {
  repoName: string;
  repoPath: string;
  emit: (type: string, data: unknown) => void;
  log: Logger;
}

/**
 * Whether a registered tree is a freshen candidate: any on-deck ephemeral
 * tree, or "idle main"... sitting on the default branch with no blocking dirt.
 * A main clone on a feature branch is the merge reactor's concern (auto-return
 * on merge); a main clone with real uncommitted work, even on the default
 * branch, is the user's and must be left alone.
 *
 * `rec.branch` is trusted as ground truth here rather than re-reading git:
 * `reconcileRepoRegistry` (T10) already ran earlier in the same `runOnce` pass
 * and synced it.
 */
async function freshenCandidate(deps: FreshenDeps, rec: TreeRecord): Promise<boolean> {
  if (rec.kind === "ephemeral" || rec.kind === "golden") return rec.state === "on-deck";
  if (rec.kind !== "main") return false;
  // Idle-main freshen touches the user's own checkout, so it stays opt-in
  // even when ephemeral on-deck freshen is running.
  if (!loadWorktreeAppConfig().enabled) return false;

  const defaultRef = await remoteDefaultRef(rec.path);
  const defaultBranchName = defaultRef.replace(/^origin\//, "");
  if (rec.branch !== defaultBranchName) return false;

  const { blockers } = await classifyDirtyAsync(rec.path);
  return blockers.length === 0;
}

/**
 * Freshen one tree: fetch the default branch, ff-only merge it in, then run
 * whatever ready steps that advances triggers. Caller holds the tree lock and
 * has already verified `freshenCandidate` and that any `nextRetryAt` has
 * passed.
 *
 * `readyStamp` (and therefore future `changedSince` diffs) only advances when
 * a ready step actually ran and succeeded... a ff that triggers nothing hasn't
 * validated anything new, so claiming otherwise would let a later real change
 * hide behind a stamp nothing ever checked.
 */
async function freshenOne(deps: FreshenDeps, rec: TreeRecord): Promise<boolean> {
  const { repoName, log, emit } = deps;
  const fields = { repo: repoName, tree: rec.name, path: rec.path };

  // `inconsistent` is true only when this failure happened after a mutation
  // that may not have completed (a stash, a fast-forward, a ready step); a
  // failure that never touched the tree (the fetch, or a stash push that
  // left it untouched) leaves the donor fit and must not set it.
  const fail = (inconsistent: boolean, what: string, output = "", network = false): void => {
    const failures = (rec.retryFailures ?? 0) + 1;
    const backoffMs = backoffDelayMs(failures);
    patchTree(repoName, rec.path, (r) => {
      r.retryFailures = failures;
      r.nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
      if (inconsistent) r.treeMayBeInconsistent = true;
    });
    recordPoolFailure(repoName, treeSubject(rec.name), what, output, { network });
  };

  /**
   * Undo a conflicted `git stash pop` in a spare tree; the stash entry keeps
   * the changes. `reset --merge` only undoes the tracked side, and rt stashes
   * with `-u`, so the untracked files the pop restored (the stash's third
   * parent) are removed too: the tree was clean before the pop, and left
   * behind they would be re-stashed every pass and inherited by whoever
   * claims the tree or clones from the golden. `git clean` touches only
   * untracked paths, so a tracked file of the same name is never removed.
   *
   * The stash is pinned to its sha first, so a concurrent stash push that
   * renumbers `stash@{n}` cannot point this at another entry. The entry
   * itself is left in place: each cleared conflict leaves one marker stash
   * behind, and nothing here drops it.
   */
  const clearConflictedPop = async (stashName: string): Promise<boolean> => {
    const pin = await runGit(rec.path, ["rev-parse", "--verify", "--quiet", stashName]);
    const stashSha = pin.exitCode === 0 ? pin.stdout.trim() : "";
    if (!stashSha) {
      log.warn({ ...fields, stashName }, "freshen: the stash behind a conflicted reapply is gone; leaving the tree for a person");
      return false;
    }
    const reset = await runGit(rec.path, ["reset", "--merge"], { timeoutMs: MUTATING_TIMEOUT_MS });
    if (reset.exitCode !== 0 || (await hasUnmergedPaths(rec.path)) !== false) {
      log.warn({ ...fields, stashName, output: reset.stderr.trim() }, "freshen: could not clear a conflicted stash reapply");
      return false;
    }
    const untrackedSide = `${stashSha}^3`;
    if (await gitOk(rec.path, ["rev-parse", "--verify", "--quiet", `${untrackedSide}^{commit}`])) {
      const listed = await runGit(rec.path, ["ls-tree", "-r", "-z", "--name-only", untrackedSide]);
      if (listed.exitCode !== 0) {
        log.warn({ ...fields, stashName, output: listed.stderr.trim() }, "freshen: could not list the stash's untracked files");
        return false;
      }
      const paths = listed.stdout.split("\0").filter((p) => p.length > 0);
      for (let i = 0; i < paths.length; i += CLEAN_BATCH) {
        const batch = paths.slice(i, i + CLEAN_BATCH).map((p) => `:(literal)${p}`);
        const clean = await runGit(rec.path, ["clean", "-f", "-q", "--", ...batch], { timeoutMs: MUTATING_TIMEOUT_MS });
        if (clean.exitCode !== 0) {
          log.warn({ ...fields, stashName, output: clean.stderr.trim() }, "freshen: could not remove the stash's untracked files");
          return false;
        }
      }
    }
    log.warn({ ...fields, stashName, stashSha }, `freshen: cleared a conflicted stash reapply; its changes stay in stash ${stashSha}`);
    return true;
  };

  const defaultRef = await remoteDefaultRef(rec.path);
  const defaultBranchName = defaultRef.replace(/^origin\//, "");

  const fetchResult = await runGitOrigin(rec.path, ["fetch", "origin", defaultBranchName], {
    timeoutMs: FRESHEN_FETCH_TIMEOUT_MS,
  });
  if (fetchResult.exitCode !== 0) {
    log.warn({ ...fields, output: fetchResult.stderr.trim() }, "freshen: fetch failed");
    fail(false, `could not fetch ${defaultBranchName}`, fetchResult.stderr, true);
    return false;
  }

  // A spare tree (on-deck or golden) holds nobody's work, so a conflicted
  // stash reapply left in it is rt's own mess. Left alone it wedges the tree
  // for good: git refuses to stash unmerged paths, so every later pass fails
  // its stash push. Clear it only while a stash carrying rt's marker for this
  // branch exists. That is the newest such entry, not provably the one the
  // stuck pop came from, which is acceptable in a tree no one works in;
  // without any, a person has to look.
  const label = rec.branch ?? rec.name;
  const spare = rec.kind !== "main";
  if (spare && (await hasUnmergedPaths(rec.path)) === true) {
    const kept = await findDesktopStashAsync(rec.path, label);
    if (!kept) {
      log.warn(fields, "freshen: spare tree has conflicted files and no rt stash holds its changes; leaving it for a person");
      fail(true, "it has conflicted files and no saved copy of them");
      return false;
    }
    if (!(await clearConflictedPop(kept.name))) {
      fail(true, "could not clear conflicted files left by an earlier refresh");
      return false;
    }
  }

  const classify = await classifyDirtyAsync(rec.path);
  if (classify.discard.length > 0) {
    await runGit(rec.path, ["checkout", "--", ...classify.discard], { timeoutMs: MUTATING_TIMEOUT_MS });
  }

  // Main can gain real edits any time during the fetch's (up to 5 minute)
  // window; a blocker here means the user is mid-edit, not a broken step, so
  // this leaves the tree untouched rather than stashing it out from under them.
  if (rec.kind === "main") {
    const recheck = await classifyDirtyAsync(rec.path);
    if (recheck.blockers.length > 0) {
      log.info({ ...fields }, "freshen: main gained uncommitted work during the fetch window; leaving it untouched");
      return false;
    }
  }

  let stashName: string | null = null;
  const popStash = async (): Promise<boolean> => {
    if (!stashName) return true;
    const pop = await runGit(rec.path, ["stash", "pop", stashName], { timeoutMs: MUTATING_TIMEOUT_MS });
    if (pop.exitCode !== 0) {
      log.warn(
        { ...fields, stashName },
        `freshen: stash ${stashName} did not reapply cleanly in ${rec.path}... it is preserved, restore it with: git stash pop ${stashName}`,
      );
      emit("worktree:stash-conflict", { repo: repoName, tree: rec.name, path: rec.path, stashName });
      // git keeps the entry when a pop conflicts, so undoing the half-applied
      // pop in a spare tree loses nothing. Main is the user's checkout: its
      // conflict stays for them to resolve.
      // Only a confirmed conflict is cleared: a pop that timed out or failed
      // for another reason has an unknown outcome, so it gets no second
      // mutation on top.
      if (spare && (await hasUnmergedPaths(rec.path)) === true) await clearConflictedPop(stashName);
      return false;
    }
    return true;
  };

  // Blockers stashed under the tree's own branch name (Desktop-compatible
  // marker), harvested from parking-lot.ts's ff-sweep. On-deck trees are
  // expected to be clean by construction; the idle-main case can legitimately
  // have generated-only dirt left after the discard reset above.
  if (classify.blockers.length > 0) {
    const push = await stashChangesAsync(rec.path, label);
    if (push.exitCode !== 0) {
      log.warn(
        { ...fields, output: push.stderr.trim() },
        "freshen: stash push failed; leaving tree and stash untouched",
      );
      fail(false, "could not set its leftover files aside", push.stderr);
      return false;
    }
    // A resolved marker is required before any pop ... a positional index
    // guess can target an entry this pass never pushed if anything else
    // stashed concurrently, so an unresolved marker aborts rather than guesses.
    const resolved = await findDesktopStashAsync(rec.path, label);
    if (!resolved) {
      log.warn(
        { ...fields },
        "freshen: stash push succeeded but its marker could not be resolved; aborting without a pop",
      );
      fail(true, "set its leftover files aside but could not find them again");
      return false;
    }
    stashName = resolved.name;

    // Mirrors autoReturnMain's re-check: confirm the push actually cleared
    // the tree before the ff runs on top of it.
    const after = await readStatusAsync(rec.path);
    if (after.exitCode !== 0 || after.stdout.trim().length > 0) {
      log.warn({ ...fields }, "freshen: stash did not clear the worktree; aborting");
      await popStash();
      fail(true, "its leftover files would not clear");
      return false;
    }
  }

  const ff = await runGit(rec.path, ["merge", "--ff-only", defaultRef], { timeoutMs: MUTATING_TIMEOUT_MS });
  if (ff.exitCode !== 0) {
    log.warn({ ...fields, defaultRef, output: ff.stderr.trim() }, "freshen: fast-forward failed");
    await popStash();
    fail(true, `could not move forward to ${defaultRef}`, ff.stderr);
    return false;
  }
  if (!(await popStash())) {
    fail(true, "its leftover files clash with the latest changes");
    return false;
  }

  const cfg = await loadWorktreeRepoConfig(repoName, deps.repoPath);
  const { steps: readySteps, held } = await evaluateReadyGate(cfg, repoName, deps.repoPath);
  if (held) {
    log.warn(fields, "freshen: team `ready` steps held pending approval; run `rt worktree ready-approve`");
    emit("worktree:ready-held", { repo: repoName, tree: rec.name, path: rec.path });
  }
  // A golden that may not match its stamp reruns every step tied to files
  // once it can, so only a run that stamps it clears the doubt: every tracked
  // file counts as changed, and so does every path the diff names, since a
  // deleted one is tracked no more. Steps with no `when` run at create only
  // and may not repeat on an existing tree. Only a golden's flag is read.
  const rerunAll = rec.kind === "golden" && rec.treeMayBeInconsistent === true && !held;
  let changed = rec.readyStamp ? await changedSince(rec.path, rec.readyStamp) : null;
  if (changed && rerunAll) {
    const tracked = await trackedFiles(rec.path);
    if (!tracked) {
      log.warn(fields, "freshen: could not list the golden's tracked files; running no steps until the next pass");
      fail(true, "could not list its files");
      return false;
    }
    changed = [...new Set([...tracked, ...changed])];
  }
  const toRun = stepsToRun(readySteps, changed);

  const readyResult = await runReadySteps(rec.path, toRun);
  if (!readyResult.ok) {
    log.warn(
      {
        ...fields,
        failedStep: readyResult.failedStep,
        output: outputTail(readyResult.output, MAX_LOGGED_OUTPUT),
      },
      "freshen: ready step failed",
    );
    // The step's command and output stay in the log above: team-written, they can carry a credential.
    fail(true, "a setup step failed");
    return false;
  }

  // A held ladder ran only the implicit install. Stamping anyway would let
  // changedSince read clean after approval and skip team steps that never
  // ran, as create already avoids.
  const newStamp = toRun.length > 0 && !held ? await headSha(rec.path) : null;
  // Steps changed the ignored files with no stamp to match them: a held
  // install, or a run whose commit git could not name.
  const unstamped = toRun.length > 0 && !newStamp;
  const wrote = patchTree(repoName, rec.path, (r) => {
    r.readyAt = new Date().toISOString();
    r.retryFailures = 0;
    delete r.nextRetryAt;
    // No donor until an unheld run stamps it; a held run never clears that.
    if (unstamped) r.treeMayBeInconsistent = true;
    else if (!held) delete r.treeMayBeInconsistent;
    if (newStamp) r.readyStamp = newStamp;
  });
  // An incident clears only once the registry holds a healthy, stamped row:
  // never after a held pass (a team step that failed before has not been shown
  // to pass), nor while the tree still reads as unfit.
  if (!held && !unstamped && wrote) {
    clearPoolFailure(repoName, treeSubject(rec.name));
    // A golden that has now run every step is built, whatever its build left recorded.
    if (rec.kind === "golden") clearPoolFailure(repoName, GOLDEN_SUBJECT);
  }

  emit("worktree:freshened", { repo: repoName, tree: rec.name, path: rec.path });
  log.debug?.(fields, `worktree ${rec.name} freshened`);
  return true;
}

/**
 * Freshen every eligible tree in one repo, each under its own tree lock.
 *
 * `trees` is one snapshot for the whole pass, but candidacy for tree N+1
 * isn't evaluated until tree N's (potentially slow... real fetches, ready
 * steps) freshen finishes, so by the time a later tree's lock is acquired its
 * snapshot `rec` can be minutes stale: a provision claim (T13, same event
 * loop) could have landed in between. Re-reading the registry as the first
 * thing inside the lock and bailing on any state/branch drift closes that
 * window... the alternative is running a ff + ready steps inside a tree a
 * human just claimed.
 */
export async function freshenRepo(
  deps: FreshenDeps,
  opts: { only?: string } = {},
): Promise<string[]> {
  const { repoName, log } = deps;
  const now = Date.now();
  // The golden is the hydration donor, so it takes a master bump before any member does.
  const trees = loadRegistry(repoName).sort((a, b) => Number(b.kind === "golden") - Number(a.kind === "golden"));
  const ran: string[] = [];
  for (const rec of trees) {
    if (opts.only && rec.name !== opts.only) continue;
    // Backoff is a shield for the unattended pass, not for a human who just
    // asked for this one tree by name: an explicit `only` retries now.
    if (!opts.only && rec.nextRetryAt && Date.parse(rec.nextRetryAt) > now) continue;
    if (!(await freshenCandidate(deps, rec))) continue;
    const outcome = await withTreeLock(rec.path, async () => {
      const fresh = findByPath(loadRegistry(repoName), rec.path);
      if (!fresh || fresh.state !== rec.state || fresh.branch !== rec.branch) {
        log.debug?.(
          { repo: repoName, tree: rec.name, path: rec.path },
          "freshen: skipping... tree changed since candidacy was decided",
        );
        return false;
      }
      return await freshenOne(deps, fresh);
    });
    if (outcome === true) ran.push(rec.name);
  }
  return ran;
}

export const __test__ = {
  freshenCandidate,
  freshenOne,
  freshenRepo,
};
