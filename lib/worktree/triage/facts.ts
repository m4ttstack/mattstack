import { existsSync, lstatSync, readFileSync, statSync } from "fs";
import { join, resolve } from "path";
import type { RunningRunScan } from "../../runs/store.ts";
import { composeKey } from "../../state/branch-cache.ts";
import { loadWorktreeRepoConfig } from "../config.ts";
import { containmentOf, hasCommitLocally, titlesMatchMergedMr } from "../containment.ts";
import { classifyDirtForTriage } from "../dirt-class.ts";
import { headSha, remoteDefaultRef, remoteRefExists, runGit } from "../git-async.ts";
import { loadRegistry, type KeepRecord, type TreeRecord } from "../registry.ts";
import { patchTree } from "../patch.ts";
import { dirtHash } from "./fingerprint.ts";
import { triageRow, type BrokenKind, type TriageFacts, type TriageHold, type TriageRow } from "./verdict.ts";

/** Each tree costs about ten git launches, so one at a time a full pool outlasts every caller's wait. */
const TRIAGE_CONCURRENCY = 6;

export interface TriageDeps {
  cacheEntries: Record<string, any>;
  jobTreeHold: (rec: TreeRecord) => string | null;
  findRunningRun: (worktree: string) => RunningRunScan;
  fetch?: (treePath: string, sha: string) => Promise<boolean>;
  /** Fetches a commit in the background, so a later read can see it; never awaited by triage. */
  warm?: (treePath: string, sha: string) => void;
  log?: { warn: (obj: object, msg: string) => void };
}

export function isStuck(rec: TreeRecord, mrState: string | null, broken: boolean): boolean {
  if (rec.kind !== "ephemeral") return false;
  // Neither has a git worktree to be broken yet, and neither is anyone's work.
  if (rec.state === "creating" || rec.state === "on-deck") return false;
  if (broken) return true;
  if (rec.state === "disposable") return true;
  return rec.state === "claimed" && (mrState === "merged" || mrState === "closed");
}

/**
 * The absolute gitdir a linked tree's `.git` file points at, or null when
 * `.git` is not such a file. A relative value (worktree.useRelativePaths) is
 * relative to the tree, never to the daemon's cwd.
 */
export function linkedGitdir(treePath: string): string | null {
  const dotGit = join(treePath, ".git");
  if (!existsSync(dotGit) || !statSync(dotGit).isFile()) return null;
  const m = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m);
  return m ? resolve(treePath, m[1]!.trim()) : null;
}

function brokenKind(rec: TreeRecord): BrokenKind | null {
  if (!existsSync(rec.path)) return "gone";
  const dotGit = join(rec.path, ".git");
  if (!existsSync(dotGit)) return "unlinked";
  if (!statSync(dotGit).isFile()) return null;
  const gitdir = linkedGitdir(rec.path);
  return gitdir && existsSync(gitdir) ? null : "unlinked";
}

/** Mirrors worktree:list's join (handlers/worktree.ts): composite key first,
 *  bare-branch fallback only ever hits an unattributed legacy entry. */
function cacheEntry(repo: string, branch: string | null, entries: Record<string, any>): any {
  if (!branch) return null;
  const e = entries[composeKey(repo, branch)] ?? entries[branch];
  return e && (!e.repoName || e.repoName === repo) ? e : null;
}

function holdOf(rec: TreeRecord, deps: TriageDeps): TriageHold | null {
  // The reactor stores a job hold in heldReason too; judged fresh first, it
  // reads as the herd's, never as a process the panel could stop.
  if (rec.disposal === "job") {
    const h = deps.jobTreeHold(rec);
    if (h) return { kind: rec.owner?.startsWith("herd:") ? "herd" : "owner", detail: h };
  }
  if (rec.heldReason) {
    return rec.heldReason.startsWith("stopped stale orphan")
      ? { kind: "orphan-stopping", detail: rec.heldReason }
      : { kind: "process", detail: rec.heldReason };
  }
  const run = deps.findRunningRun(rec.path);
  if (run.kind === "match") return { kind: "run", detail: `pipeline run ${run.run.id} is live at ${run.run.currentStage}` };
  if (run.kind === "incomplete") return { kind: "run", detail: "run state unreadable" };
  return null;
}

/**
 * Commits on neither the default branch nor the remote branch. Excluding both
 * keeps a squash merge's history and a rebase's picked-up main commits out of
 * the count; including the local branch tip counts work stranded there behind
 * a detached HEAD. A failed count falls back to `ahead`, never to 0.
 */
async function unpushedCount(path: string, branch: string | null, defaultRef: string, remoteBranchExists: boolean, ahead: number): Promise<number> {
  const tips = ["HEAD"];
  if (branch && (await runGit(path, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`])).exitCode === 0) tips.push(`refs/heads/${branch}`);
  const not = [defaultRef, ...(remoteBranchExists && branch ? [`refs/remotes/origin/${branch}`] : [])];
  const r = await runGit(path, ["rev-list", "--count", ...tips, "--not", ...not]);
  const n = Number(r.stdout.trim());
  return r.exitCode === 0 && Number.isFinite(n) ? n : ahead;
}

export async function collectFacts(
  repo: string, repoPath: string, rec: TreeRecord, deps: TriageDeps, globs?: { junk: string[]; throwaway: string[] },
): Promise<TriageFacts> {
  const entry = cacheEntry(repo, rec.branch, deps.cacheEntries);
  const mrRaw = entry?.mr ?? null;
  // MRInfo (lib/enrich.ts, MRDashboardProps & {sha}) carries no merged/closed
  // timestamp field at all -- only createdAt, which predates any stuck-tree
  // question this panel asks -- so `at` has nothing honest to report but null.
  const mr = mrRaw ? { iid: mrRaw.iid, state: mrRaw.state, title: mrRaw.title, at: null, url: mrRaw.webUrl ?? null } : null;
  const ticket = entry?.ticket ? { identifier: entry.ticket.identifier, title: entry.ticket.title, stateName: entry.ticket.stateName ?? null, url: entry.ticket.url ?? null } : null;
  const empty = { kind: "none" as const, files: [], discardable: [] };
  const broken = brokenKind(rec);
  if (broken) {
    return {
      repo, tree: rec.name, path: rec.path, branch: rec.branch, broken, mr, ticket, remoteBranchExists: false, ahead: 0, unpushed: 0,
      containment: "none", dirt: empty, fingerprint: { headSha: "", dirtHash: dirtHash([]), mrState: mr?.state ?? null }, kept: rec.kept ?? null, hold: null,
    };
  }
  const { junk, throwaway } = globs ?? (await loadWorktreeRepoConfig(repo, repoPath));
  const dirt = await classifyDirtForTriage(rec.path, junk, throwaway);
  const dirtContent = dirt.files.length > 0 ? await dirtStamp(rec.path, dirt.files) : "";
  const fetch = deps.fetch ? (sha: string) => deps.fetch!(rec.path, sha) : undefined;
  const containment = await containmentOf(rec.path, rec.branch, mrRaw ? { state: mrRaw.state, sha: mrRaw.sha } : null, fetch);
  const remoteBranchExists = rec.branch ? await remoteRefExists(rec.path, rec.branch) : false;
  const defaultRef = `refs/remotes/${await remoteDefaultRef(rec.path)}`;
  const ahead = Number((await runGit(rec.path, ["rev-list", "--count", `${defaultRef}..HEAD`])).stdout.trim()) || 0;
  const unpushed = await unpushedCount(rec.path, rec.branch, defaultRef, remoteBranchExists, ahead);
  const olderDrafts = containment === "none" && mrRaw?.state === "merged" && mrRaw.sha
    ? await olderDraftsOf(rec, mrRaw.sha, deps)
    : false;
  const fingerprint = { headSha: (await headSha(rec.path)) ?? "", dirtHash: dirtHash(dirt.files, dirtContent), mrState: mr?.state ?? null };
  return {
    repo, tree: rec.name, path: rec.path, branch: rec.branch, broken: null, mr, ticket, remoteBranchExists, ahead, unpushed, containment, dirt,
    fingerprint, kept: await restampLegacyKeep(repo, rec, dirt.files, fingerprint), hold: holdOf(rec, deps), olderDrafts,
  };
}

async function olderDraftsOf(rec: TreeRecord, mrSha: string, deps: TriageDeps): Promise<boolean> {
  if (!(await hasCommitLocally(rec.path, mrSha))) {
    deps.warm?.(rec.path, mrSha);
    return false;
  }
  return titlesMatchMergedMr(rec.path, rec.branch, mrSha);
}

/**
 * A tree whose facts cannot be read is left out with a warning rather than
 * shown as broken: an unreadable `.git` is as likely a mount hiccup as real
 * damage, and a broken row offers Remove.
 */
export async function triageRepo(repo: string, repoPath: string, deps: TriageDeps): Promise<TriageRow[]> {
  const trees = loadRegistry(repo).filter((rec) => rec.kind === "ephemeral");
  if (trees.length === 0) return [];
  const cfg = await loadWorktreeRepoConfig(repo, repoPath);
  const rows: Array<TriageRow | null> = trees.map(() => null);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < trees.length) {
      const i = next++;
      const rec = trees[i]!;
      try {
        const mrState = cacheEntry(repo, rec.branch, deps.cacheEntries)?.mr?.state ?? null;
        if (!isStuck(rec, mrState, brokenKind(rec) !== null)) continue;
        rows[i] = triageRow(await collectFacts(repo, repoPath, rec, deps, cfg));
      } catch (err) {
        deps.log?.warn({ err, repo, tree: rec.name }, "worktree:triage: tree unreadable, left out");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TRIAGE_CONCURRENCY, trees.length) }, worker));
  return rows.filter((r): r is TriageRow => r !== null);
}

/**
 * The staged blob of every changed path, then each dirty file's size and
 * change time: what the approval saw, without reading file contents.
 */
async function dirtStamp(treePath: string, files: string[]): Promise<string> {
  const staged = await runGit(treePath, ["diff", "--cached", "--raw", "--no-renames", "-z", "HEAD"]);
  const parts = [staged.exitCode === 0 ? staged.stdout : `staged-unreadable:${Date.now()}`];
  for (const f of [...files].sort()) {
    try {
      const st = lstatSync(join(treePath, f));
      parts.push(`${f}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}`);
    } catch {
      parts.push(`${f}\0-`);
    }
  }
  return parts.join("\0");
}

/**
 * A Keep recorded before the fingerprint covered content carries a hash of
 * the dirty files' names alone, listed as that version listed them. When that
 * still matches, along with the commit and MR state,
 * the Keep holds: it is stamped with today's hash, once.
 */
async function restampLegacyKeep(
  repo: string,
  rec: TreeRecord,
  files: string[],
  now: { headSha: string; dirtHash: string; mrState: string | null },
): Promise<KeepRecord | null> {
  const kept = rec.kept;
  if (!kept || files.length === 0 || kept.dirtHash === now.dirtHash) return kept ?? null;
  if (kept.headSha !== now.headSha || (kept.mrState ?? null) !== now.mrState) return kept;
  const legacyNames = await legacyDirtNames(rec.path);
  if (!legacyNames || kept.dirtHash !== dirtHash(legacyNames)) return kept;
  const restamped = { ...kept, dirtHash: now.dirtHash };
  patchTree(repo, rec.path, (t) => { if (t.kept?.dirtHash === kept.dirtHash) t.kept = restamped; });
  return restamped;
}

/** No staged-only path, and a rename under its new name alone. Null when git fails. */
async function legacyDirtNames(treePath: string): Promise<string[] | null> {
  const changed = await runGit(treePath, ["diff", "--name-only", "-z", "HEAD"]);
  const untracked = await runGit(treePath, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (changed.exitCode !== 0 || untracked.exitCode !== 0) return null;
  return [...changed.stdout.split("\0"), ...untracked.stdout.split("\0")].filter(Boolean);
}
