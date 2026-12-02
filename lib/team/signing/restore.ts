import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { sameUser } from "../../../packages/rt-client/src/settings/active-team.ts";
import type { Probes } from "../../setup/probes.ts";
import { manifestAt, orgStateAt, scopeName } from "./commit-signed.ts";
import { isAncestor, lsTree, mergeBase, type Git } from "./git.ts";
import { gitRunner, mustRun } from "./git-run.ts";
import { manifestHash, manifestPath, signedBytes } from "./manifest.ts";
import { holdsScopeRole } from "./revert.ts";
import { scopeOf } from "./scopes.ts";
import { fingerprintOf, verifySig } from "./sshsig.ts";
import type { TrustRecord } from "./trust-store.ts";
import type { Manifest, ScopeId } from "./types.ts";

export type RestoreResult = { result: string; replayed: string[] } | { stopped: { scope: ScopeId; reason: string } } | { nothing: true } | { skipped: string };

type Seen = { manifest: Manifest; hash: string; commit: string };

/** Every manifest of `scope` in `tip`'s history. */
export async function manifestsIn(git: Git, tip: string, scope: ScopeId): Promise<Seen[]> {
  const r = await git.run(["rev-list", "--full-history", tip, "--", manifestPath(scope)]);
  if (r.code !== 0) throw new Error(`git rev-list failed (exit ${r.code})`);
  const out: Seen[] = [];
  for (const commit of r.stdout.split("\n").filter((l) => l !== "")) {
    const m = await manifestAt(git, commit, scope);
    if (m !== null) out.push({ manifest: m, hash: manifestHash(m), commit });
  }
  return out;
}

/** Signed by a key the key directory at its own commit lists for its signer. */
async function signedByDirectory(git: Git, seen: Seen): Promise<boolean> {
  const { username, fingerprint } = seen.manifest.body.signer;
  const keys = Object.entries((await orgStateAt(git, seen.commit)).keys).filter(([u]) => sameUser(u, username)).flatMap(([, k]) => k);
  for (const key of keys) {
    try {
      if ((await fingerprintOf(key)) === fingerprint) return await verifySig(signedBytes(seen.manifest.body), seen.manifest.sig, username, key);
    } catch {
      continue;
    }
  }
  return false;
}

/** The scopes whose manifest `commit` changes against its parent. */
async function manifestChanges(git: Git, commit: string, scopes: ScopeId[]): Promise<Map<ScopeId, Manifest>> {
  const out = new Map<ScopeId, Manifest>();
  for (const scope of scopes) {
    const m = await manifestAt(git, commit, scope);
    const before = await manifestAt(git, `${commit}^`, scope).catch(() => null);
    if (m !== null && (before === null || manifestHash(before) !== manifestHash(m))) out.set(scope, m);
  }
  return out;
}

/**
 * Re-plays this Mac's walked history that a rewrite dropped, on top of `tip`, in a temporary worktree. Each scope the
 * re-play touches is first set back to its state just before the first missing commit, so that link reappears, then the
 * missing commits are cherry-picked in order, each bringing its original manifest. Nothing is signed. It stops before a
 * commit whose link would lose a fork to a different valid link already in the history.
 */
/** Restores that stopped, by org, branch, user, mark and tip: nothing they read changes until one of those moves. */
const stoppedAt = new Map<string, RestoreResult>();

export async function restoreRewound(o: { git: Git; p: Probes; record: TrustRecord; tip: string; username: string }): Promise<RestoreResult> {
  const key = [o.record.org, o.record.branch, o.username, o.record.state.mark, o.tip].join("\0");
  const known = stoppedAt.get(key);
  if (known !== undefined) return known;
  const r = await restoreOnce(o);
  if ("stopped" in r) {
    if (stoppedAt.size >= 32) stoppedAt.delete(stoppedAt.keys().next().value!);
    stoppedAt.set(key, r);
  }
  return r;
}

async function restoreOnce(o: { git: Git; p: Probes; record: TrustRecord; tip: string; username: string }): Promise<RestoreResult> {
  const { git, record, tip } = o;
  const scopes = Object.keys(record.state.scopes) as ScopeId[];
  let mayRestore = false;
  for (const scope of scopes) if (await holdsScopeRole(git, record, scope, o.username)) mayRestore = true;
  if (!mayRestore) return { skipped: `${o.username} holds no role for any scope, so this Mac does not restore` };
  const mark = record.state.mark;
  if (await isAncestor(git, mark, tip)) return { nothing: true };
  const lost = (await git.run(["rev-list", "--reverse", "--topo-order", mark, `^${tip}`])).stdout.split("\n").filter((l) => l !== "");
  if (lost.length === 0) return { nothing: true };

  const present = new Map<ScopeId, Seen[]>();
  for (const scope of scopes) present.set(scope, await manifestsIn(git, tip, scope));
  const has = (scope: ScopeId, hash: string) => present.get(scope)!.some((s) => s.hash === hash);

  const changes = new Map<string, Map<ScopeId, Manifest>>();
  for (const c of lost) changes.set(c, await manifestChanges(git, c, scopes));
  const start = lost.findIndex((c) => [...changes.get(c)!].some(([scope, m]) => !has(scope, manifestHash(m))));
  if (start === -1) return { nothing: true };
  const replay = lost.slice(start);
  // --verify: without it git echoes a root commit's `<sha>^` back as if it named a commit.
  const parent = await git.run(["rev-parse", "--verify", "-q", `${replay[0]}^`]);
  const before = (parent.code === 0 ? parent.stdout.trim() : "") || ((await mergeBase(git, mark, tip)) ?? "");

  for (const c of replay) {
    for (const [scope, m] of changes.get(c)!) {
      if (has(scope, manifestHash(m))) continue;
      for (const s of present.get(scope)!) {
        if (s.hash === manifestHash(m) || s.manifest.body.prev !== m.body.prev) continue;
        if (await signedByDirectory(git, s)) {
          return { stopped: { scope, reason: `A different change already follows ${scopeName(scope)} at seq ${s.manifest.body.seq - 1} in the history, so rt stopped the restore before it.` } };
        }
      }
    }
  }

  const touched = [...new Set(replay.flatMap((c) => [...changes.get(c)!.keys()]))];
  const acceptedOrg = record.state.scopes.org;
  const teams = acceptedOrg === undefined ? [] : Object.keys((await orgStateAt(git, acceptedOrg.commit)).roles.teams);
  const dir = (await git.run(["rev-parse", "--show-toplevel"])).stdout.trim();
  const repo = gitRunner(o.p, dir);
  const work = mkdtempSync(join(tmpdir(), "rt-restore-"));
  const wt = gitRunner(o.p, work);
  try {
    await mustRun(repo, ["worktree", "add", "-q", "--detach", work, tip]);
    const fixes: ScopeId[] = [];
    if (before !== "") {
      const atTip = await lsTree(git, tip);
      const atBefore = await lsTree(git, before);
      for (const scope of touched) {
        const mine = atBefore.filter((e) => scopeOf(e.path, teams) === scope);
        const theirs = atTip.filter((e) => scopeOf(e.path, teams) === scope);
        const key = (es: typeof mine) => es.map((e) => `${e.path} ${e.mode} ${e.oid}`).sort().join("\n");
        if (key(mine) === key(theirs)) continue;
        fixes.push(scope);
        const lines = [...theirs.map((e) => `0 ${"0".repeat(e.oid.length)}\t${e.path}`), ...mine.map((e) => `${e.mode} ${e.oid}\t${e.path}`)];
        if (lines.length > 0) await mustRun(wt, ["update-index", "-z", "--index-info"], lines.map((l) => `${l}\0`).join(""));
      }
      if (fixes.length > 0) {
        await mustRun(wt, ["checkout-index", "-a", "-f"]);
        await mustRun(wt, ["clean", "-q", "-f", "-d"]);
        await mustRun(wt, ["commit", "-q", "-m", `restore ${fixes.map(scopeName).join(", ")} to the links before the rewrite`]);
      }
    }
    for (const c of replay) {
      const pick = await wt(["cherry-pick", "--allow-empty", "--keep-redundant-commits", c]);
      if (pick.code !== 0) {
        await wt(["cherry-pick", "--abort"]);
        const scope = [...changes.get(c)!.keys()][0] ?? "org";
        return { stopped: { scope, reason: `Re-playing ${c.slice(0, 12)} on the new history conflicts, so rt stopped the restore before it.` } };
      }
    }
    return { result: (await mustRun(wt, ["rev-parse", "HEAD"])).trim(), replayed: replay };
  } finally {
    await repo(["worktree", "remove", "--force", work]);
    rmSync(work, { recursive: true, force: true });
    await repo(["worktree", "prune"]);
  }
}
