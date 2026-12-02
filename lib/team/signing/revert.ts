import { isOrgAdmin, roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import type { Probes } from "../../setup/probes.ts";
import { teamLinkRefusal } from "./authority.ts";
import { checkedPull, type CheckedPull, type CheckedPullInput } from "./checked-pull.ts";
import { commitSigned, manifestAt, orgStateAt, scopeName } from "./commit-signed.ts";
import { mustRun, type GitRunner } from "./git-run.ts";
import { lsTree, type Git } from "./git.ts";
import { manifestPath, parseManifest } from "./manifest.ts";
import { scopeOf } from "./scopes.ts";
import type { Signer } from "./sshsig.ts";
import { loadTrustRecord, saveTrustRecord, withTrustLock, type TrustRecord } from "./trust-store.ts";
import type { AcceptedLink, OrgIdentity, Outcome, ScopeId } from "./types.ts";

export type RevertInput = {
  git: Git;
  p: Probes;
  org: string;
  record: TrustRecord;
  scope: ScopeId;
  signer: Signer;
  identity: OrgIdentity;
  branch: string;
  /** The held kinds this revert may put back; only `tampered` unless an owner's review asks for a stale signer's change. */
  allow?: Outcome["kind"][];
};

/** Whether `signer` may sign `scope` under the org state this Mac accepted. */
export async function holdsScopeRole(git: Git, record: TrustRecord, scope: ScopeId, username: string): Promise<boolean> {
  const orgLink = record.local.org ?? record.state.scopes.org;
  if (orgLink === undefined) return false;
  const state = await orgStateAt(git, orgLink.commit);
  if (scope === "org") return isOrgAdmin(roleOf(username, state.roles));
  return teamLinkRefusal({ org: state, team: scope.slice("team:".length), signer: username }) === null;
}

/**
 * Commits the scope's files as they stood at its newest valid link on top of the tip, signed as that link's next link.
 * History is never reset. Skips a scope that is not held in an allowed way, has no valid link to go back to, or that
 * this signer holds no role for.
 */
export async function revertScope(o: RevertInput): Promise<{ commit: string } | { skipped: string }> {
  const outcome = o.record.outcomes[o.scope];
  const allow = o.allow ?? ["tampered"];
  if (outcome === undefined || !allow.includes(outcome.kind)) return { skipped: `${scopeName(o.scope)} is not held in a way rt puts back` };
  const at: AcceptedLink | null = "at" in outcome ? outcome.at : null;
  if (at === null) return { skipped: `${scopeName(o.scope)} has no valid link to put back` };
  if (!(await holdsScopeRole(o.git, o.record, o.scope, o.signer.username))) return { skipped: `${o.signer.username} holds no role for ${scopeName(o.scope)}` };
  if (outcome.kind !== "stale-signer") return signScopeAs(o, { base: at, content: at, message: `revert changes to ${scopeName(o.scope)} made outside mattstack` });
  // A stale signer's link is well formed, so the put-back follows that link (a sibling of it would read as a fork), whatever was stacked on it.
  if (outcome.link === undefined) return { skipped: `rt needs a fresh check of ${scopeName(o.scope)} first: run rt team pull` };
  const signer = (await manifestAt(o.git, outcome.link.commit, o.scope))?.body.signer.username ?? "someone";
  return signScopeAs(o, { base: outcome.link, content: at, message: `put back the change to ${scopeName(o.scope)} signed by ${signer}` });
}

/** An owner's keep of a stale signer's change: the held link's own files, signed by the owner as its next link. */
export async function keepScope(o: Omit<RevertInput, "allow">): Promise<{ commit: string } | { skipped: string }> {
  const outcome = o.record.outcomes[o.scope];
  if (outcome?.kind !== "stale-signer") return { skipped: `${scopeName(o.scope)} has no change waiting for a review` };
  if (outcome.link === undefined) return { skipped: `rt needs a fresh check of ${scopeName(o.scope)} first: run rt team pull` };
  if (!(await holdsScopeRole(o.git, o.record, o.scope, o.signer.username))) return { skipped: `${o.signer.username} holds no role for ${scopeName(o.scope)}` };
  const signer = (await manifestAt(o.git, outcome.link.commit, o.scope))?.body.signer.username ?? "someone";
  return signScopeAs(o, { base: outcome.link, content: outcome.link, message: `keep the change to ${scopeName(o.scope)} signed by ${signer}` });
}

/**
 * Commits the scope's files as `content` lists them, on top of the tip, signed as `base`'s next link. History is never
 * reset, and nothing else stacked on the tip in this scope survives.
 */
async function signScopeAs(o: Omit<RevertInput, "allow">, s: { base: AcceptedLink; content: AcceptedLink; message: string }): Promise<{ commit: string } | { skipped: string }> {
  const listed = parseManifest((await o.git.run(["cat-file", "blob", `${s.content.commit}:${manifestPath(o.scope)}`])).stdout);
  if (listed === null) return { skipped: `the link to put ${scopeName(o.scope)} back to is not readable` };
  // Split as the walk splits the link being restored: an org link by its own roles block, a team by any list naming it.
  const teams = o.scope === "org" ? Object.keys((await orgStateAt(o.git, s.content.commit)).roles.teams) : [o.scope.slice("team:".length)];
  const contentTree = new Map((await lsTree(o.git, s.content.commit)).map((e) => [e.path, e]));
  const stage = async (ix: GitRunner, head: string): Promise<void> => {
    const keep = new Set(listed.body.files.map((f) => f.path));
    for (const e of await lsTree(o.git, head)) {
      if (e.path !== manifestPath(o.scope) && scopeOf(e.path, teams) === o.scope && !keep.has(e.path)) await mustRun(ix, ["update-index", "--force-remove", "--", e.path]);
    }
    for (const f of listed.body.files) {
      const e = contentTree.get(f.path);
      if (e === undefined) throw new Error(`${f.path} is missing at ${s.content.commit}`);
      await mustRun(ix, ["update-index", "--add", "--cacheinfo", `${f.mode},${e.oid},${f.path}`]);
    }
  };
  const r = await commitSigned({
    git: o.git,
    p: o.p,
    org: o.org,
    record: o.record,
    signer: o.signer,
    identity: o.identity,
    branch: o.branch,
    message: s.message,
    stage,
    baseOverride: { [o.scope]: s.base },
    force: [o.scope],
  });
  if (r.commit === null) return { skipped: (r.held.find((h) => h.scope === o.scope) ?? r.held[0])?.why ?? `nothing in ${scopeName(o.scope)} differs from the link it goes back to` };
  return { commit: r.commit };
}

/**
 * After this Mac's revert push was rejected: drops the revert commit, pulls through the check, and reports whether the
 * scope is now accepted (another owner reverted first) or still needs reverting on the new tip.
 */
export async function settleRejectedRevert(o: CheckedPullInput & { scope: ScopeId; revertCommit: string }): Promise<{ dropped: boolean; pull: CheckedPull }> {
  const run = (args: string[]) => o.p.exec(["git", "-c", "core.hooksPath=/dev/null", ...args], { cwd: o.dir });
  const head = (await run(["rev-parse", "HEAD"])).stdout.trim();
  if (head === o.revertCommit) {
    const reset = await run(["reset", "-q", "--keep", `${o.revertCommit}^`]);
    if (reset.code === 0) {
      await withTrustLock(o.org, o.branch, () => {
        const record = loadTrustRecord(o.org, o.branch);
        if (record === null || record.local[o.scope]?.commit !== o.revertCommit) return;
        const local = { ...record.local };
        delete local[o.scope];
        saveTrustRecord({ ...record, local, updatedAt: new Date().toISOString() });
      });
    }
  }
  const pull = await checkedPull(o);
  const outcome = pull.record?.outcomes[o.scope];
  const stillHere = (await run(["merge-base", "--is-ancestor", o.revertCommit, "HEAD"])).code === 0;
  return { dropped: outcome?.kind === "accepted" && !stillHere, pull };
}
