import { existsSync, rmSync } from "fs";
import { join } from "path";
import type { ExecResult, Probes } from "../../setup/probes.ts";
import { warn } from "../../ui/warn.ts";
import { commitSigned, type HeldScope } from "./commit-signed.ts";
import type { Git } from "./git.ts";
import type { Signer } from "./sshsig.ts";
import { loadTrustRecord, saveTrustRecord, withTrustLock } from "./trust-store.ts";
import type { LiveChecks, OrgIdentity, ScopeId } from "./types.ts";

const MANIFEST_RE = /^mattstack\/(?:teams\/([^/]+)\/)?manifest\.json$/;

/** The ref that keeps uncommitted work reachable while a strip, rebase and re-sign run on a clean tree. */
export const KEPT_WORK_REF = "refs/mattstack/kept-work";

export type RebaseStep = (tip: string) => Promise<{ ok: true } | { ok: false; outcome: "conflict" | "refused"; detail: string }>;

export type ResignResult = {
  outcome: "rebased" | "conflict" | "refused";
  detail?: string;
  commit: string | null;
  held: HeldScope[];
  /** A held scope's content waits staged, so pushing would publish less than this Mac committed; the push waits for a revert or review. */
  pushWaits: boolean;
  /** Set when this Mac's uncommitted work could not be put back after the rebase; it is kept at this commit. */
  keptWorkAt?: string;
};

function scopeOfManifest(path: string): ScopeId | null {
  const m = MANIFEST_RE.exec(path);
  return m === null ? null : m[1] === undefined ? "org" : `team:${m[1]}`;
}

function gitIn(p: Probes, dir: string, index?: string) {
  return (args: string[], input?: string): Promise<ExecResult> =>
    p.exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir, ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: index } }), ...(input === undefined ? {} : { input }) });
}

async function must(run: ReturnType<typeof gitIn>, args: string[]): Promise<string> {
  const r = await run(args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code}): ${r.stderr.trim()}`);
  return r.stdout;
}

async function dirOf(git: Git): Promise<{ dir: string; gitDir: string }> {
  return { dir: (await git.run(["rev-parse", "--show-toplevel"])).stdout.trim(), gitDir: (await git.run(["rev-parse", "--absolute-git-dir"])).stdout.trim() };
}

/**
 * When local commits since `base` change any manifest, replaces them with one plain commit holding their content and
 * `base`'s manifests, with the first local commit's message, so the rebase never text-merges a manifest. The index and
 * working tree keep any other work; only manifest paths are set back. Clears this Mac's local link for every stripped
 * scope, so the re-sign chains on the remote's accepted link.
 */
export async function stripLocalManifests(o: { git: Git; p: Probes; org: string; branch: string; base: string }): Promise<{ stripped: ScopeId[] }> {
  const { dir, gitDir } = await dirOf(o.git);
  const real = gitIn(o.p, dir);
  const touched = (await must(real, ["log", "--format=", "--name-only", "--no-renames", `${o.base}..HEAD`])).split("\n").filter((p) => MANIFEST_RE.test(p));
  const paths = [...new Set(touched)].sort();
  if (paths.length === 0) return { stripped: [] };
  const head = (await must(real, ["rev-parse", "--verify", "HEAD"])).trim();
  const first = (await must(real, ["rev-list", "--reverse", `${o.base}..HEAD`])).split("\n")[0]!.trim();
  const message = await must(real, ["log", "-1", "--format=%B", first]);
  const scratch = join(gitDir, `rt-strip-index-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const ix = gitIn(o.p, dir, scratch);
  try {
    await must(ix, ["read-tree", head]);
    for (const path of paths) {
      const at = await real(["rev-parse", "--verify", "--quiet", `${o.base}:${path}`]);
      if (at.code === 0) await must(ix, ["update-index", "--add", "--cacheinfo", `100644,${at.stdout.trim()},${path}`]);
      else await must(ix, ["update-index", "--force-remove", "--", path]);
    }
    const tree = (await must(ix, ["write-tree"])).trim();
    const commit = (await must(real, ["commit-tree", tree, "-p", o.base, "-m", message.replace(/\n+$/, "")])).trim();
    await must(real, ["update-ref", "-m", "rt signing: set local manifests aside before a rebase", "HEAD", commit, head]);
  } finally {
    rmSync(scratch, { force: true });
  }
  await must(real, ["reset", "-q", "--", ...paths]);
  for (const path of paths) {
    const there = await real(["cat-file", "-e", `HEAD:${path}`]);
    if (there.code === 0) await must(real, ["checkout", "-q", "HEAD", "--", path]);
    else rmSync(join(dir, path), { force: true });
  }
  const stripped = [...new Set(paths.map(scopeOfManifest).filter((s): s is ScopeId => s !== null))];
  await withTrustLock(o.org, o.branch, () => {
    const record = loadTrustRecord(o.org, o.branch);
    if (record === null) return;
    const local = { ...record.local };
    for (const scope of stripped) delete local[scope];
    saveTrustRecord({ ...record, local, updatedAt: new Date().toISOString() });
  });
  return { stripped };
}

/** Re-signs the rebased commit against the remote tip's accepted links, which the check just saved. */
export async function resignAfterRebase(o: { git: Git; p: Probes; org: string; branch: string; identity: OrgIdentity; signer: Signer | null; live?: Pick<LiveChecks, "forgeKeys"> }) {
  const message = (await o.git.run(["log", "-1", "--format=%B", "HEAD"])).stdout.replace(/\n+$/, "");
  return commitSigned({ git: o.git, p: o.p, org: o.org, record: loadTrustRecord(o.org, o.branch), signer: o.signer, identity: o.identity, branch: o.branch, message, live: o.live, amend: true });
}

/** `git rebase` onto the tip; a rebase that stopped is aborted, so the clone is left where it was. */
export function plainRebase(p: Probes, dir: string): RebaseStep {
  const run = gitIn(p, dir);
  return async (tip) => {
    const r = await run(["rebase", "-q", tip]);
    if (r.code === 0) return { ok: true };
    const gitDir = (await run(["rev-parse", "--absolute-git-dir"])).stdout.trim();
    const stopped = existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"));
    if (stopped) await run(["rebase", "--abort"]);
    return { ok: false, outcome: stopped ? "conflict" : "refused", detail: `${r.stdout}\n${r.stderr}`.trim() || "the rebase stopped" };
  };
}

/**
 * The one way a signed clone with local commits takes in the remote: uncommitted work is kept in a commit under
 * KEPT_WORK_REF and the tree cleaned, local manifests are stripped, the rebase runs, the rebased commit is re-signed, and
 * the kept work goes back with its staged part staged. A scope the re-sign holds leaves the commit and waits staged.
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
  const real = gitIn(o.p, dir);
  const kept = (await must(real, ["stash", "create", "rt: work kept while signing a rebase"])).trim();
  if (kept !== "") {
    await must(real, ["update-ref", "-m", "rt signing: keep uncommitted work", KEPT_WORK_REF, kept]);
    await must(real, ["reset", "-q", "--hard", "HEAD"]);
  }
  let result: ResignResult;
  try {
    const base = (await must(real, ["merge-base", "HEAD", o.tip])).trim();
    await stripLocalManifests({ git: o.git, p: o.p, org: o.org, branch: o.branch, base });
    const rebased = await (o.rebase ?? plainRebase(o.p, dir))(o.tip);
    if (!rebased.ok) {
      result = { outcome: rebased.outcome, detail: rebased.detail, commit: null, held: [], pushWaits: false };
    } else {
      const head = (await must(real, ["rev-parse", "HEAD"])).trim();
      const r = head === o.tip ? null : await resignAfterRebase(o);
      const held = r?.held ?? [];
      result = { outcome: "rebased", commit: r?.commit ?? null, held, pushWaits: held.length > 0 };
    }
  } finally {
    if (kept !== "") {
      const back = await real(["stash", "apply", "-q", "--index", kept]);
      if (back.code === 0) {
        await real(["update-ref", "-d", KEPT_WORK_REF]);
      } else {
        warn("signing", `rt could not put back uncommitted work after a rebase; it is kept at ${KEPT_WORK_REF}`, {
          show: { title: "Your uncommitted changes in the org copy could not be put back after a pull", hint: "They are saved. Put them back by hand in the org folder.", next: `git stash apply --index ${kept}` },
        });
      }
    }
  }
  if (kept !== "" && (await real(["rev-parse", "--verify", "--quiet", KEPT_WORK_REF])).code === 0) result!.keptWorkAt = kept;
  return result!;
}
