import { existsSync, rmSync } from "fs";
import { join } from "path";
import type { Probes } from "../../setup/probes.ts";
import { warn } from "../../ui/warn.ts";
import { commitSigned, type HeldScope } from "./commit-signed.ts";
import type { Git } from "./git.ts";
import { gitRunner, mustRun, type GitRunner } from "./git-run.ts";
import { scopeOfManifestPath } from "./manifest.ts";
import type { Signer } from "./sshsig.ts";
import { loadTrustRecord, saveTrustRecord, withTrustLock, type TrustRecord } from "./trust-store.ts";
import type { AcceptedLink, LiveChecks, OrgIdentity, ScopeId } from "./types.ts";

/** Each kept-work commit gets its own ref under this prefix, so a second failed put-back never drops the first. */
export const KEPT_WORK_PREFIX = "refs/mattstack/kept-work/";

export type RebaseStep = (tip: string) => Promise<{ ok: true } | { ok: false; outcome: "conflict" | "refused"; detail: string }>;

export type ResignResult = {
  outcome: "rebased" | "conflict" | "refused";
  detail?: string;
  commit: string | null;
  signed?: ScopeId[];
  held: HeldScope[];
  /** A held scope's content waits staged, so pushing would publish less than this Mac committed; the push waits for a revert or review. */
  pushWaits: boolean;
  /** Set when this Mac's uncommitted work could not be put back after the rebase; it is kept at this commit. */
  keptWorkAt?: string;
};

async function dirOf(git: Git): Promise<{ dir: string; gitDir: string }> {
  return { dir: (await git.run(["rev-parse", "--show-toplevel"])).stdout.trim(), gitDir: (await git.run(["rev-parse", "--absolute-git-dir"])).stdout.trim() };
}

async function editLocal(org: string, branch: string, edit: (local: TrustRecord["local"]) => TrustRecord["local"]): Promise<void> {
  await withTrustLock(org, branch, () => {
    const record = loadTrustRecord(org, branch);
    if (record === null) return;
    saveTrustRecord({ ...record, local: edit({ ...record.local }), updatedAt: new Date().toISOString() });
  });
}

/**
 * When local commits since `base` change any manifest, replaces them with one plain commit holding their content and
 * `base`'s manifests, with the first local commit's message, so the rebase never text-merges a manifest. The index and
 * working tree keep any other work; only manifest paths are set back. Clears this Mac's local link for every stripped
 * scope, so the re-sign chains on the remote's accepted link.
 */
export async function stripLocalManifests(o: { git: Git; p: Probes; org: string; branch: string; base: string }): Promise<{ stripped: ScopeId[] }> {
  const { dir, gitDir } = await dirOf(o.git);
  const real = gitRunner(o.p, dir);
  const touched = (await mustRun(real, ["log", "--format=", "--name-only", "--no-renames", `${o.base}..HEAD`])).split("\n").filter((p) => scopeOfManifestPath(p) !== null);
  const paths = [...new Set(touched)].sort();
  if (paths.length === 0) return { stripped: [] };
  const head = (await mustRun(real, ["rev-parse", "--verify", "HEAD"])).trim();
  const first = (await mustRun(real, ["rev-list", "--reverse", `${o.base}..HEAD`])).split("\n")[0]!.trim();
  const message = await mustRun(real, ["log", "-1", "--format=%B", first]);
  const scratch = join(gitDir, `rt-strip-index-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const ix = gitRunner(o.p, dir, scratch);
  try {
    await mustRun(ix, ["read-tree", head]);
    for (const path of paths) {
      const at = await real(["rev-parse", "--verify", "--quiet", `${o.base}:${path}`]);
      if (at.code === 0) await mustRun(ix, ["update-index", "--add", "--cacheinfo", `100644,${at.stdout.trim()},${path}`]);
      else await mustRun(ix, ["update-index", "--force-remove", "--", path]);
    }
    const tree = (await mustRun(ix, ["write-tree"])).trim();
    const commit = (await mustRun(real, ["commit-tree", tree, "-p", o.base, "-m", message.replace(/\n+$/, "")])).trim();
    await mustRun(real, ["update-ref", "-m", "rt signing: set local manifests aside before a rebase", "HEAD", commit, head]);
  } finally {
    rmSync(scratch, { force: true });
  }
  await mustRun(real, ["reset", "-q", "--", ...paths]);
  for (const path of paths) {
    const there = await real(["cat-file", "-e", `HEAD:${path}`]);
    if (there.code === 0) await mustRun(real, ["checkout", "-q", "HEAD", "--", path]);
    else rmSync(join(dir, path), { force: true });
  }
  const stripped = [...new Set(paths.map(scopeOfManifestPath).filter((s): s is ScopeId => s !== null))];
  await editLocal(o.org, o.branch, (local) => {
    for (const scope of stripped) delete local[scope];
    return local;
  });
  return { stripped };
}

/** Re-signs everything since `tip` as one commit on it, against the remote tip's accepted links, which the check just saved. */
export async function resignAfterRebase(o: { git: Git; p: Probes; org: string; branch: string; identity: OrgIdentity; signer: Signer | null; live?: Pick<LiveChecks, "forgeKeys">; tip: string }) {
  const first = (await o.git.run(["rev-list", "--reverse", `${o.tip}..HEAD`])).stdout.split("\n")[0]!.trim();
  const message = (await o.git.run(["log", "-1", "--format=%B", first === "" ? "HEAD" : first])).stdout.replace(/\n+$/, "");
  return commitSigned({ git: o.git, p: o.p, org: o.org, record: loadTrustRecord(o.org, o.branch), signer: o.signer, identity: o.identity, branch: o.branch, message, live: o.live, amend: true, onto: o.tip });
}

/** `git rebase` onto the tip; a rebase that stopped is aborted, so the clone is left where it was. */
/** `autostash` carries uncommitted edits across, as a verb's own `git pull --rebase --autostash` did. */
export function plainRebase(p: Probes, dir: string, o: { autostash?: boolean } = {}): RebaseStep {
  const run = gitRunner(p, dir);
  return async (tip) => {
    const r = await run(["rebase", "-q", ...(o.autostash ? ["--autostash"] : []), tip]);
    if (r.code === 0) return { ok: true };
    const gitDir = (await run(["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const stopped = existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"));
    if (stopped) await run(["rebase", "--abort"]);
    return { ok: false, outcome: stopped ? "conflict" : "refused", detail: `${r.stdout}\n${r.stderr}`.trim() || "the rebase stopped" };
  };
}

/** Uncommitted work, staged and not, kept in a commit under its own ref while the tree is cleaned. Null when the tree is clean. */
async function keepWork(real: GitRunner): Promise<string | null> {
  const kept = (await mustRun(real, ["stash", "create", "rt: work kept while signing a rebase"])).trim();
  if (kept === "") return null;
  await mustRun(real, ["update-ref", "-m", "rt signing: keep uncommitted work", `${KEPT_WORK_PREFIX}${kept}`, kept]);
  await mustRun(real, ["reset", "-q", "--hard", "HEAD"]);
  return kept;
}

/** Puts kept work back with its staged part staged; on failure the ref stays and the person is told. */
async function putBack(real: GitRunner, kept: string): Promise<boolean> {
  const back = await real(["stash", "apply", "-q", "--index", kept]);
  if (back.code === 0) {
    await real(["update-ref", "-d", `${KEPT_WORK_PREFIX}${kept}`]);
    return true;
  }
  warn("signing", `rt could not put back uncommitted work after a rebase; it is kept at ${KEPT_WORK_PREFIX}${kept}`, {
    show: { title: "Your uncommitted changes in the org copy could not be put back after a pull", hint: "They are saved. Put them back by hand in the org folder.", next: `git stash apply --index ${kept}` },
  });
  return false;
}

export type LeftBehind = { moved: "none" } | { moved: "reset" } | { moved: "replayed" } | { refused: string };

/**
 * Commits ahead of `tip` that came from the remote (reachable from a tip this clone fetched before) are never this Mac's
 * to re-sign: the remote dropped them. They are left behind; this Mac's own commits on top are replayed onto the last
 * commit they share with `tip`, so the strip, rebase and re-sign that follow see only this Mac's work.
 */
export async function leaveFetchedBehind(o: { git: Git; p: Probes; org: string; branch: string; tip: string; fetched: string[] }): Promise<LeftBehind> {
  const { dir } = await dirOf(o.git);
  const real = gitRunner(o.p, dir);
  const known: string[] = [];
  for (const f of new Set(o.fetched)) if (f !== o.tip && (await real(["cat-file", "-e", `${f}^{commit}`])).code === 0) known.push(f);
  if (known.length === 0) return { moved: "none" };
  const ahead = (await mustRun(real, ["rev-list", "--count", "HEAD", `^${o.tip}`])).trim();
  const own = (await mustRun(real, ["rev-list", "--reverse", "--topo-order", "HEAD", `^${o.tip}`, ...known.map((f) => `^${f}`)])).split("\n").filter((l) => l !== "");
  if (own.length === Number(ahead)) return { moved: "none" };
  if (own.length === 0) {
    const reset = await real(["reset", "-q", "--keep", o.tip]);
    return reset.code === 0 ? { moved: "reset" } : { refused: (reset.stderr || reset.stdout).trim() || "git could not move the copy" };
  }
  const upstream = (await mustRun(real, ["rev-parse", "--verify", `${own[0]}^`])).trim();
  const between = (await mustRun(real, ["rev-list", "--count", `${upstream}..HEAD`])).trim();
  const base = await real(["merge-base", upstream, o.tip]);
  if (Number(between) !== own.length || base.code !== 0) return { refused: "The org's branch dropped changes this copy holds under its own commits, so rt left the copy alone. Ask an org admin." };
  const before = (await mustRun(real, ["rev-parse", "--verify", "HEAD"])).trim();
  const localBefore = { ...(loadTrustRecord(o.org, o.branch)?.local ?? {}) };
  const kept = await keepWork(real);
  // The manifests are set aside as the main path does, so the replay never text-merges one; the re-sign writes them anew.
  await stripLocalManifests({ git: o.git, p: o.p, org: o.org, branch: o.branch, base: upstream });
  const replay = await real(["rebase", "-q", "--onto", base.stdout.trim(), upstream]);
  if (replay.code !== 0) {
    const gitDir = (await mustRun(real, ["rev-parse", "--absolute-git-dir"])).trim();
    if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) await real(["rebase", "--abort"]);
    await mustRun(real, ["reset", "-q", "--hard", before]);
    await editLocal(o.org, o.branch, () => localBefore);
    if (kept !== null) await putBack(real, kept);
    return { refused: `The org's branch dropped changes this copy's own commits build on, so rt left the copy alone: ${`${replay.stdout}\n${replay.stderr}`.trim() || "the replay stopped"}` };
  }
  if (kept !== null) await putBack(real, kept);
  return { moved: "replayed" };
}

/**
 * The one way a signed clone with local commits takes in the remote: uncommitted work is kept under its own ref and the
 * tree cleaned, local manifests are stripped, the rebase runs, the kept work goes back, and everything since the tip is
 * re-signed as one commit. A scope the re-sign holds leaves the commit and waits staged. A rebase that fails, or any
 * step that throws, puts back the commit and local links this Mac had before.
 */
export async function stripRebaseResign(o: {
  git: Git;
  p: Probes;
  org: string;
  branch: string;
  identity: OrgIdentity;
  signer: Signer | null;
  live?: Pick<LiveChecks, "forgeKeys">;
  tip: string;
  rebase?: RebaseStep;
}): Promise<ResignResult> {
  const { dir } = await dirOf(o.git);
  const real = gitRunner(o.p, dir);
  const before = (await mustRun(real, ["rev-parse", "--verify", "HEAD"])).trim();
  const localBefore: Partial<Record<ScopeId, AcceptedLink>> = { ...(loadTrustRecord(o.org, o.branch)?.local ?? {}) };
  const kept = await keepWork(real);
  let pending = kept;
  const settleKept = async (): Promise<string | undefined> => {
    if (pending === null) return undefined;
    const k = pending;
    pending = null;
    return (await putBack(real, k)) ? undefined : k;
  };
  const rollBack = async (): Promise<void> => {
    // A rebase step may fail and leave its rebase stopped; a reset there would move only the detached HEAD.
    const gitDir = (await mustRun(real, ["rev-parse", "--absolute-git-dir"])).trim();
    if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) await mustRun(real, ["rebase", "--abort"]);
    await mustRun(real, ["reset", "-q", "--hard", before]);
    await editLocal(o.org, o.branch, (local) => ({ ...localBefore, ...Object.fromEntries(Object.entries(local).filter(([s]) => localBefore[s as ScopeId] === undefined)) }));
  };
  const notPutBack = (detail: string, keptAt: string | null, outcome: ResignResult["outcome"] = "refused"): ResignResult => {
    warn("signing", `rt could not put the org copy back after a failed rebase: ${detail}`, {
      show: {
        title: "rt could not put your org copy back after a pull went wrong",
        hint: keptAt === null ? `Your commits are saved at ${before}. Reset the org copy to it by hand.` : `Your commits are saved at ${before}, your uncommitted changes at ${keptAt}. Reset the org copy to the first and put the second back by hand.`,
        next: keptAt === null ? `git reset --keep ${before}` : `git reset --keep ${before} && git stash apply --index ${keptAt}`,
      },
    });
    return { outcome, detail: `${detail}. rt could not put the copy back where it was (${before}).`, commit: null, held: [], pushWaits: false, ...(keptAt === null ? {} : { keptWorkAt: keptAt }) };
  };
  try {
    const base = (await mustRun(real, ["merge-base", "HEAD", o.tip])).trim();
    await stripLocalManifests({ git: o.git, p: o.p, org: o.org, branch: o.branch, base });
    const rebased = await (o.rebase ?? plainRebase(o.p, dir))(o.tip);
    if (!rebased.ok) {
      try {
        await rollBack();
      } catch {
        const keptAt = pending;
        pending = null;
        return notPutBack(rebased.detail, keptAt, rebased.outcome);
      }
      const keptWorkAt = await settleKept();
      return { outcome: rebased.outcome, detail: rebased.detail, commit: null, held: [], pushWaits: false, ...(keptWorkAt === undefined ? {} : { keptWorkAt }) };
    }
    // Back before the re-sign: an amend reads HEAD into its own index, and a held scope's content then reads as staged on top.
    const keptWorkAt = await settleKept();
    const head = (await mustRun(real, ["rev-parse", "HEAD"])).trim();
    const r = head === o.tip ? null : await resignAfterRebase({ ...o, tip: o.tip });
    const held = r?.held ?? [];
    return { outcome: "rebased", commit: r?.commit ?? null, signed: r?.signed ?? [], held, pushWaits: held.length > 0, ...(keptWorkAt === undefined ? {} : { keptWorkAt }) };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // Work already put back is kept again first, so the roll back never discards it; if it cannot be kept, nothing is rolled back.
    try {
      if (pending === null) pending = await keepWork(real);
    } catch {
      return notPutBack(detail, null);
    }
    try {
      await rollBack();
    } catch {
      const keptAt = pending;
      pending = null;
      return notPutBack(detail, keptAt);
    }
    const keptWorkAt = await settleKept();
    return { outcome: "refused", detail, commit: null, held: [], pushWaits: false, ...(keptWorkAt === undefined ? {} : { keptWorkAt }) };
  }
}
