import { isOrgAdmin, roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import type { Probes } from "../../setup/probes.ts";
import { teamLinkRefusal } from "./authority.ts";
import { commitSigned, manifestAt, orgStateAt, scopeName } from "./commit-signed.ts";
import { mustRun, type GitRunner } from "./git-run.ts";
import { lsTree, type Git } from "./git.ts";
import { manifestPath, parseManifest } from "./manifest.ts";
import { scopeOf } from "./scopes.ts";
import type { Signer } from "./sshsig.ts";
import type { TrustRecord } from "./trust-store.ts";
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

/** A held scope with a link of this Mac's own already has its decision; a second one would sign a sibling and fork the chain. */
function decided(scope: ScopeId): string {
  return `this Mac already signed a decision on ${scopeName(scope)}; it goes out with the next push`;
}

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
  if (o.record.local[o.scope] !== undefined) return { skipped: decided(o.scope) };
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
  if (o.record.local[o.scope] !== undefined) return { skipped: decided(o.scope) };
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
    const lines: string[] = [];
    for (const e of await lsTree(o.git, head)) {
      if (e.path !== manifestPath(o.scope) && scopeOf(e.path, teams) === o.scope && !keep.has(e.path)) lines.push(`0 ${"0".repeat(e.oid.length)}\t${e.path}`);
    }
    for (const f of listed.body.files) {
      const e = contentTree.get(f.path);
      if (e === undefined) throw new Error(`${f.path} is missing at ${s.content.commit}`);
      lines.push(`${f.mode} ${e.oid}\t${f.path}`);
    }
    // One process for every path: a removal is mode 0 in the same list.
    if (lines.length > 0) await mustRun(ix, ["update-index", "-z", "--index-info"], lines.map((l) => `${l}\0`).join(""));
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
