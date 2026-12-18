/**
 * Dispose guard + removal (spec §8).
 *
 * Disposal is the only destructive verb in the lifecycle, so the guard is the
 * feature: six checks, in a fixed order, each returning a stable refusal
 * string the reactor records as `disposableReason` and the CLI prints. The
 * order matters: cheap, local, categorical checks first, then the ones that
 * can hit the network (fetch) or someone else's coordination state (runs, leases).
 *
 * `force` overrides guards 2-6 and never guard 1: "main" and "unmanaged" trees
 * are categorically not rt's to delete, no matter what the caller asks for.
 * `acceptDirty` skips guard 2 alone; the dirt travels into the trash with the tree.
 * `requireRetention` refuses "no-trash" rather than ever fall back to an unretained reap.
 */

import { existsSync, statSync } from "fs";
import { copyFile } from "fs/promises";
import { join } from "path";
import { runningRunDetail } from "./running-run.ts";
import { DEFAULT_TIMEOUT_MS, gitOk, headSha, readStatusAsync, runGit } from "./git-async.ts";
import { containmentOf } from "./containment.ts";
import { findByPath, loadRegistry, saveRegistry, type TreeRecord } from "./registry.ts";
import { hasFreshAttendantLease } from "./lease.ts";
import { loadSyncConfig, matchRule } from "../sync-config.ts";
import { deriveRepoIdentity } from "../settings/identity.ts";
import { recordDepartures } from "./departures.ts";
import { patchTree } from "./patch.ts";
import {
  agentSessionsInside,
  killWorktreeProcesses,
  type KillWorktreeOptions,
  type WorktreeKillResult,
} from "../daemon/worktree-process-kill.ts";
import { sessionDisplayName } from "../daemon/session-identity.ts";
import { RETENTION_MS, reapTrashDir, retentionAvailable, retireTree, STAGED_PATCH_FILE, stripTrashDir, writeDisposalManifest } from "./trash.ts";
import type { RunningRunScan } from "../runs/store.ts";

/** Merge-reactor disposals ignore claims younger than this (stale-event protection). */
export const GRACE_MS = 10 * 60_000;

/** How long a merged tree waits for its sessions to leave before they are stopped: the 2-minute question plus slack for the exit to land. */
export const LEAVE_GRACE_MS = 180_000;

// ─── Dirty classification (harvested from parking-lot.ts, execSync → runGit) ──

/** One entry from `git status --porcelain`. */
interface DirtyEntry { status: string; path: string; }

function parseDirtyEntries(porcelain: string): DirtyEntry[] {
  const entries: DirtyEntry[] = [];
  for (const line of porcelain.split("\n")) {
    if (line.length < 4) continue;
    const status = line.slice(0, 2);
    let path = line.slice(3);
    // Rename/copy entries read "old -> new"; the destination is what's dirty.
    const arrow = path.indexOf(" -> ");
    if (arrow !== -1) path = path.slice(arrow + 4);
    // git quotes paths containing specials (C-style escapes).
    if (path.startsWith('"') && path.endsWith('"')) {
      try { path = JSON.parse(path) as string; } catch { path = path.slice(1, -1); }
    }
    entries.push({ status, path });
  }
  return entries;
}

/**
 * Whether a tracked file's local change is pure whitespace relative to HEAD.
 * Compared against HEAD (not the index) so a staged whitespace-only edit counts.
 */
async function isWhitespaceOnlyChange(cwd: string, path: string): Promise<boolean> {
  // exit 0 → nothing left once whitespace is ignored
  return gitOk(cwd, ["diff", "HEAD", "--ignore-all-space", "--exit-code", "--", path]);
}

/**
 * Split a worktree's dirt into what may be thrown away and what must not be.
 *
 * `discard` covers tracked modifications to files the repo's `rt.sync` setting
 * declares auto-resolvable with `strategy: "theirs"`, whose local diff is pure
 * whitespace. These are generated artifacts that drift by a trailing newline
 * and are rebuilt by the next build; the declaration says upstream wins.
 *
 * Everything else is a blocker — disposal refuses and freshen stashes. A
 * background sweep must not destroy content it didn't generate. That
 * deliberately includes substantive changes to declared files: the declaration
 * is about regenerable drift, not licence to delete real edits.
 *
 * One intelligence, two callers (dispose guard 2 and the freshen sweep).
 *
 * Fails CLOSED: a `git status` that exits nonzero (corrupt index, unreadable
 * worktree, missing directory) yields a `<status-failed>` blocker rather than
 * an empty-and-therefore-clean answer. Unknown dirt is dirt — the alternative
 * is deleting a tree holding uncommitted work because git couldn't be asked.
 */
export const STATUS_FAILED_BLOCKER = "<status-failed>";

export async function classifyDirtyAsync(
  worktreePath: string,
): Promise<{ discard: string[]; blockers: string[] }> {
  const derived = await deriveRepoIdentity(worktreePath);
  const rules = loadSyncConfig(derived.kind === "remote" ? derived.id : null).autoResolve;
  // A dispose must answer inside the tray's 2-minute wait.
  const status = await readStatusAsync(worktreePath, { timeoutMs: DEFAULT_TIMEOUT_MS });
  if (status.exitCode !== 0) {
    return { discard: [], blockers: [STATUS_FAILED_BLOCKER] };
  }
  const entries = parseDirtyEntries(status.stdout);

  const discard: string[] = [];
  const blockers: string[] = [];

  for (const e of entries) {
    const untracked = e.status === "??";
    const modified  = !untracked && e.status.includes("M");
    if (
      modified &&
      matchRule(e.path, rules)?.strategy === "theirs" &&
      await isWhitespaceOnlyChange(worktreePath, e.path)
    ) {
      discard.push(e.path);
    } else {
      blockers.push(e.path);
    }
  }

  return { discard, blockers };
}

// ─── Dispose ─────────────────────────────────────────────────────────────────

export interface DisposeDeps {
  /** The caller's serialized repo identity — branch_cache.repo now stores this same identity, so `joinedMr`'s join is identity-to-identity, not a display-name match. */
  repoName: string;
  repoPath: string;
  /** Branch-keyed MR cache (daemon `ctx.cache.entries`). */
  cacheEntries: Record<string, { mr: any; repoName?: string }>;
  emit: (type: string, data: unknown) => void;
  log: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    /** Optional: auto-path refusals log here (they re-fire every reactor pass). */
    debug?: (...args: unknown[]) => void;
  };
  killProcesses: boolean;
  /** The calling CLI process (and its descendants) to spare from the kill. */
  callerPids?: number[];
  /** Live-run lookup by worktree path, guard 4: wired from `findRunningRunByWorktree`
      in lib/runs/store.ts. Required (not optional) so a new construction site
      can't forget it and silently fail open on a running-run tree. */
  findRunningRun: (worktree: string) => RunningRunScan;
  /** Posts one line to a chat room; absent where no chat is wired. */
  notify?: (post: { room: string; body: string }) => Promise<void>;
  /** Test seam for the process kill; defaults to `killWorktreeProcesses`. */
  killWorktree?: (path: string, opts: KillWorktreeOptions) => Promise<WorktreeKillResult>;
  /** Test seam for the trash rename; defaults to `retireTree`. */
  retireTree?: typeof retireTree;
  /** Test seam for the read-only agent lookup; defaults to `agentSessionsInside`. */
  agentsInside?: typeof agentSessionsInside;
  /** Test seam for the leaving mark's clock. */
  clock?: () => Date;
}

/** The chat line for an agent session that was stopped because its tree was disposed. */
export function stoppedSessionNotice(args: {
  name: string;
  tree: string;
  why: string;
  trashPath: string | null;
  /** Set when the dispose refused after the session was already stopped. */
  refusal?: string;
}): string {
  if (args.refusal) {
    return `rt stopped ${args.name}: it was still working inside worktree ${args.tree}, which rt was disposing after ${args.why}. The dispose did not finish (${args.refusal}), so the tree is still in place.`;
  }
  const base = `rt stopped ${args.name}: it was still working inside worktree ${args.tree}, which was disposed after ${args.why}.`;
  return args.trashPath ? `${base} The tree is in the trash at ${args.trashPath}.` : base;
}

export type DisposeOutcome =
  | { disposed: true; trash?: { path: string; keptUntil: string } }
  /** `detail` is set only where the bare `refusal` code can't name what a
      human needs to act on it (the run id and stage for `running-run`); every
      caller that surfaces `refusal` to a person should print `detail` too
      when present. */
  | { disposed: false; refusal: string; detail?: string };

/** The MR joined to this tree, if the branch cache knows one for this repo. */
function joinedMr(
  deps: DisposeDeps,
  rec: TreeRecord,
): { iid?: number; state?: string | null; sha?: string | null } | null {
  if (!rec.branch) return null;
  const entry = deps.cacheEntries[rec.branch];
  if (!entry || !entry.mr) return null;
  // Entries carry repoName once freshness has attributed them; an unattributed
  // entry is accepted (single-repo caches predate the field). A row written
  // under a pre-rekey legacy name never matches deps.repoName (an identity)
  // until the boot-time rekeyBranchCacheTable() migration runs.
  if (entry.repoName && entry.repoName !== deps.repoName) return null;
  return entry.mr as { iid?: number; state?: string | null; sha?: string | null };
}

/**
 * Guard the tree, then remove it: worktree, branch, registry entry, event.
 *
 * Returns the refusal reason instead of throwing; callers decide what to do
 * with it (the reactor flips the tree to `disposable` with the reason, the CLI
 * prints it).
 */
export async function disposeTree(
  deps: DisposeDeps,
  rec: TreeRecord,
  opts: {
    force?: boolean;
    auto?: boolean;
    acceptDirty?: boolean;
    requireRetention?: boolean;
    /** Runs last, once nothing is left to run inside the tree, right before
        the rename; a refusal string stops the dispose. */
    lastCheck?: () => Promise<string | null>;
    /** Stop agent sessions still inside the tree and announce it. */
    stopSessions?: { why: string };
    /** Set only by the merge reactor: mark the tree leaving and wait for its
        sessions to go, stopping them after LEAVE_GRACE_MS. Refuses "leaving"
        while it waits. */
    askSessions?: { why: string };
  },
): Promise<DisposeOutcome> {
  const { repoName, repoPath, emit, log } = deps;
  const force = opts.force === true;
  const auto = opts.auto === true;

  const refuse = (refusal: string, detail?: string): DisposeOutcome => {
    const fields = { repo: repoName, tree: rec.name, refusal, ...(detail ? { detail } : {}) };
    // Auto refusals repeat every reactor pass for as long as the tree sits
    // disposable, so they belong at debug; a human-driven refusal is a one-off.
    if (auto && log.debug) log.debug(fields, "worktree dispose refused");
    else log.info(fields, "worktree dispose refused");
    return { disposed: false, refusal, ...(detail ? { detail } : {}) };
  };

  // All three callers hold the tree lock, but their record was collected
  // before it: a re-read here catches a dispose-then-recreate race at the
  // same path (RT-40) and acts on the lock-scoped truth from here down.
  const registry = loadRegistry(repoName);
  const fresh = findByPath(registry, rec.path);
  if (
    !fresh ||
    fresh.kind !== rec.kind ||
    fresh.state !== rec.state ||
    fresh.branch !== rec.branch ||
    fresh.owner !== rec.owner
  ) {
    return refuse("changed");
  }
  rec = fresh;

  // 1. Categorical: only rt-built ephemeral trees are rt's to delete. No force.
  if (rec.kind !== "ephemeral") return refuse(`kind-${rec.kind}`);

  let discarded: string[] = [];

  if (!force) {
    // 2. Clean modulo declared generated drift.
    if (opts.acceptDirty !== true) {
      const { discard, blockers } = await classifyDirtyAsync(rec.path);
      if (blockers.length > 0) return refuse("dirty");
      discarded = discard;
    }

    // 3. Containment, by the same rule triage offers Dispose on (containmentOf).
    //    The dirty guard above still blocks uncommitted work, --force still
    //    overrides, and a disposed tree is recoverable from the trash for the
    //    retention window.
    const mr = joinedMr(deps, rec);
    if ((await containmentOf(rec.path, rec.branch, mr)) === "none") return refuse("unpushed");

    // 4. No pipeline run is still live in this worktree: a running run can go
    //    on writing to the filesystem disposal is about to remove. A scan
    //    that could not finish (an unreadable run DB) must refuse too --
    //    reporting "none" here would let disposal race a run it failed to see.
    const scan = deps.findRunningRun(rec.path);
    if (scan.kind === "match") {
      return refuse("running-run", runningRunDetail(scan.run.id, scan.run.currentStage));
    }
    if (scan.kind === "incomplete") {
      return refuse("runs-unreadable", "could not verify no run is live in this worktree; check manually with `rt runs`");
    }

    // 5. Nobody is attending the MR right now.
    if (mr && typeof mr.iid === "number" && hasFreshAttendantLease(mr.iid)) {
      return refuse("attended");
    }

    // 6. Auto only: a just-claimed tree can't be reaped by a stale merge event.
    if (auto && rec.claimedAt) {
      const claimedMs = Date.parse(rec.claimedAt);
      if (!Number.isNaN(claimedMs) && Date.now() - claimedMs < GRACE_MS) return refuse("grace");
    }
  }

  if (opts.requireRetention === true && !(await retentionAvailable(rec.path))) return refuse("no-trash");

  const excludePaths = registry.filter((t) => t.path !== rec.path).map((t) => t.path);
  let stopSessions = opts.stopSessions;
  if (opts.askSessions && deps.killProcesses) {
    const why = opts.askSessions.why;
    const now = (deps.clock ?? (() => new Date()))();
    const inside = await (deps.agentsInside ?? agentSessionsInside)(rec.path, { excludePaths });
    if (inside === null) return refuse("processes-unreadable", "could not list the processes inside this worktree");
    const insideIds = inside.flatMap((s) => (s.identity ? [s.identity.sessionId] : []));
    const leaving = rec.leaving;
    if (inside.length > 0 && !leaving) {
      const since = now.toISOString();
      const marked = patchTree(repoName, rec.path, (t) => {
        t.leaving = { why, since };
      });
      if (!marked) {
        log.warn({ repo: repoName, tree: rec.name, path: rec.path }, "worktree leaving mark failed to save");
        return refuse("mark-failed");
      }
      recordDepartures(rec.path, insideIds, since);
      emit("worktree:leaving", { repo: repoName, tree: rec.name, path: rec.path, why });
      log.info({ repo: repoName, tree: rec.name, sessions: inside.length, why }, "worktree marked leaving");
      return refuse("leaving");
    }
    if (inside.length > 0 && leaving) {
      const sinceMs = Date.parse(leaving.since);
      // An unreadable mark counts as expired: waiting on it would hold the tree forever.
      if (!Number.isNaN(sinceMs) && now.getTime() - sinceMs < LEAVE_GRACE_MS) {
        recordDepartures(rec.path, insideIds, now.toISOString());
        return refuse("leaving");
      }
      stopSessions = { why };
    }
  }

  let stoppedSessions: WorktreeKillResult["stoppedSessions"] = [];
  if (deps.killProcesses) {
    const killed = await (deps.killWorktree ?? killWorktreeProcesses)(rec.path, {
      callerPids: deps.callerPids,
      excludePaths,
      stopSessionsInside: stopSessions !== undefined,
    });
    const { terminated } = killed;
    stoppedSessions = killed.stoppedSessions;
    for (const s of stoppedSessions) {
      log.warn(
        {
          repo: repoName,
          tree: rec.name,
          pid: s.pid,
          label: s.label,
          ...(s.identity ? { sessionId: s.identity.sessionId } : {}),
          ...(s.identity?.handle ? { handle: s.identity.handle } : {}),
          ...(s.identity?.name ? { name: s.identity.name } : {}),
          ...(s.identity?.pane ? { pane: s.identity.pane } : {}),
        },
        `stopped agent session ${sessionDisplayName(s.pid, s.label, s.identity)} working inside ${rec.name}`,
      );
    }
    if (terminated.length > 0) {
      log.info(
        { repo: repoName, tree: rec.name, count: terminated.length },
        "worktree processes terminated",
      );
    }
  }

  const announceStopped = async (trashPath: string | null, refusal?: string): Promise<void> => {
    if (!stopSessions || !deps.notify) return;
    for (const s of stoppedSessions) {
      if (!s.identity) continue;
      const body = stoppedSessionNotice({
        name: sessionDisplayName(s.pid, s.label, s.identity),
        tree: rec.name,
        why: stopSessions.why,
        trashPath,
        ...(refusal ? { refusal } : {}),
      });
      for (const room of s.identity.rooms) {
        try {
          await deps.notify({ room, body });
        } catch (err) {
          log.warn({ repo: repoName, tree: rec.name, room, err }, "stopped-session notice failed");
        }
      }
    }
  };

  // Captured before the rename below: once the tree is retired, rec.path is
  // no longer a working git checkout and this call would fail.
  const headBeforeRetire = await headSha(rec.path);

  const stagedPatch = await saveStagedPatch(rec.path);
  if (stagedPatch === "failed") {
    log.warn({ repo: repoName, tree: rec.name, path: rec.path }, "worktree dispose: staged changes could not be saved for restore");
    if (opts.acceptDirty && !force) {
      await announceStopped(null, "staged-unsaved");
      return refuse("staged-unsaved");
    }
  }

  if (opts.lastCheck) {
    const refusal = await opts.lastCheck();
    if (refusal) {
      await announceStopped(null, refusal);
      return refuse(refusal);
    }
  }

  // One atomic rename, not a recursive unlink: see trash.ts. Everything below
  // is fast, so the verb returns in seconds however large the tree was.
  const trashed = await (deps.retireTree ?? retireTree)(rec.path, rec.name, repoPath, { requireRetention: opts.requireRetention === true });
  if (!trashed.ok) {
    log.warn(
      { repo: repoName, tree: rec.name, path: rec.path, err: trashed.err },
      "worktree trash rename failed during dispose",
    );
    if (trashed.noRetention) {
      await announceStopped(null, "no-trash");
      return refuse("no-trash");
    }
    // A directory that is already gone is the expected failure and disposal
    // continues (the registry row is the thing left to clean up). A tree still
    // at rec.path means the rename genuinely failed — held directory,
    // permissions — and pruning the registry there would orphan a real
    // worktree with its metadata lost. Refuse instead; the caller retries.
    if (existsSync(rec.path)) {
      await announceStopped(null, "remove-failed");
      return refuse("remove-failed");
    }
  }

  // Before the prune, which deletes the git dir the patch was written to.
  if (trashed.ok && trashed.retained && stagedPatch && stagedPatch !== "failed") {
    try {
      await copyFile(stagedPatch, join(trashed.trashPath, STAGED_PATCH_FILE));
    } catch (err) {
      log.warn({ err, repo: repoName, tree: rec.name, trash: trashed.trashPath, patch: stagedPatch }, "worktree dispose: staged changes could not be moved to the trash");
    }
  }

  // The registration now points at a path that no longer exists, which is
  // exactly what prune collects.
  await runGit(repoPath, ["worktree", "prune"]);

  if (rec.branch) {
    // Already-gone branches are expected (the reactor disposes after a merge
    // that may have deleted it), so a failure here is not worth a warning.
    await runGit(repoPath, ["branch", "-D", rec.branch]);
  }

  saveRegistry(repoName, loadRegistry(repoName).filter((t) => t.path !== rec.path));

  emit("worktree:disposed", {
    repo: repoName,
    tree: rec.name,
    path: rec.path,
    branch: rec.branch,
    discarded,
  });
  log.info(
    {
      repo: repoName,
      tree: rec.name,
      path: rec.path,
      ...(trashed.ok ? { trash: trashed.trashPath } : {}),
    },
    "worktree disposed",
  );

  // Fire-and-forget either way: a retained tree gets its reinstallables
  // stripped and waits out the retention window (RT-51); a fallback sibling is
  // the old immediate reap. Whatever this process never finishes, the
  // reconciler's sweep duties collect.
  if (trashed.ok) {
    if (trashed.retained) {
      const keptUntil = new Date(Date.now() + RETENTION_MS).toISOString();
      // Written before stripTrashDir fires: the manifest is a plain file at
      // the entry's top level, so the two never race over the same path, but
      // a restore reading the entry must always find it there.
      await writeDisposalManifest(
        trashed.trashPath,
        {
          name: rec.name,
          originalPath: rec.path,
          branch: rec.branch,
          headSha: headBeforeRetire,
          reason: force ? "force" : auto ? "auto" : "manual",
          disposedAt: new Date().toISOString(),
          keptUntil,
        },
        log,
      );
      void stripTrashDir(trashed.trashPath, log);
      await announceStopped(trashed.trashPath);
      return {
        disposed: true,
        trash: { path: trashed.trashPath, keptUntil },
      };
    }
    void reapTrashDir(trashed.trashPath, log);
  }

  await announceStopped(null);
  return { disposed: true };
}

/**
 * Writes what is staged to a patch in the tree's own git dir, where it touches
 * none of the tree's files. `--output` keeps the bytes git writes, and the
 * explicit flags keep the user's diff config out of a patch git must read back.
 */
async function saveStagedPatch(treePath: string): Promise<string | null | "failed"> {
  const gitDir = await runGit(treePath, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir.exitCode !== 0) return existsSync(treePath) ? "failed" : null;
  const file = join(gitDir.stdout.trim(), STAGED_PATCH_FILE);
  const r = await runGit(treePath, [
    "diff", "--cached", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
    "--submodule=short", "--ignore-submodules=none", "--src-prefix=a/", "--dst-prefix=b/", `--output=${file}`, "HEAD",
  ]);
  if (r.exitCode !== 0 || !existsSync(file)) return "failed";
  return statSync(file).size > 0 ? file : null;
}
