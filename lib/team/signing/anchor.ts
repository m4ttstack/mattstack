import { UserActionableError } from "../../errors.ts";
import { parseForgeRemote } from "../forge.ts";
import { checkOrg } from "./check-org.ts";
import { isAncestor, mergeBase, type Git } from "./git.ts";
import { manifestHash, manifestPath, parseManifest } from "./manifest.ts";
import { orgIsSigned, trustRecordBranchOf } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import type { Probes } from "../../setup/probes.ts";
import { loadTrustRecord, saveTrustRecord, type TrustRecord } from "./trust-store.ts";
import type { LiveChecks, OrgIdentity, ScopeId, TrustState } from "./types.ts";

/** What a Mac with no record starts trusting: an admin's accepted links for every scope, and their walk mark. */
export type Anchor = { v: 1; identity: OrgIdentity; branch: string; mark: string; scopes: Partial<Record<ScopeId, { manifestHash: string; seq: number }>> };

/** The identity a remote's manifests sign for: the forge host and the repo path. */
export function orgIdentityOf(remote: string): OrgIdentity | null {
  const parsed = parseForgeRemote(remote);
  return parsed === null ? null : { host: parsed.host, path: parsed.path };
}

const HEX_RE = /^[0-9a-f]+$/;

/** An anchor arrives sealed from another Mac; anything but this exact shape is refused before it is trusted. */
export function isAnchor(value: unknown): value is Anchor {
  const a = value as Record<string, unknown> | null;
  if (typeof a !== "object" || a === null || a.v !== 1 || typeof a.branch !== "string" || a.branch === "") return false;
  if (typeof a.mark !== "string" || !HEX_RE.test(a.mark) || (a.mark.length !== 40 && a.mark.length !== 64)) return false;
  const id = a.identity as Record<string, unknown> | null;
  if (typeof id !== "object" || id === null || typeof id.host !== "string" || typeof id.path !== "string" || id.host === "" || id.path === "") return false;
  const scopes = a.scopes as Record<string, unknown> | null;
  if (typeof scopes !== "object" || scopes === null || Array.isArray(scopes) || !("org" in scopes)) return false;
  return Object.entries(scopes).every(([scope, link]) => {
    const l = link as Record<string, unknown> | null;
    const named = scope === "org" || /^team:[a-z][a-z0-9-]*$/.test(scope);
    return named && typeof l === "object" && l !== null && typeof l.manifestHash === "string" && /^[0-9a-f]{64}$/.test(l.manifestHash) && Number.isSafeInteger(l.seq) && (l.seq as number) >= 1;
  });
}

const sameIdentity = (a: OrgIdentity, b: OrgIdentity): boolean => a.host === b.host && a.path === b.path;

/**
 * Every scope's last accepted link, held scopes included, so an admin can anchor others while a scope is stuck.
 * This Mac's own unpushed links are left out: no one else's clone holds them.
 */
export function anchorFrom(record: TrustRecord): Anchor {
  if (record.state.scopes.org === undefined) {
    throw new UserActionableError("anchor-org-not-accepted", "This Mac has not accepted the org's settings yet, so it cannot anchor anyone", {}, {
      why: "An anchor hands over what this Mac trusts, and it trusts nothing of the org's own scope yet.",
    });
  }
  const scopes: Anchor["scopes"] = {};
  for (const [scope, link] of Object.entries(record.state.scopes) as [ScopeId, { manifestHash: string; seq: number }][]) scopes[scope] = { manifestHash: link.manifestHash, seq: link.seq };
  return { v: 1, identity: record.identity, branch: record.branch, mark: record.state.mark, scopes };
}

/** The anchor an invite from this Mac carries: null for an org that is not signed; a refusal when this Mac trusts nothing to hand over. */
export function inviteAnchor(p: Pick<Probes, "home">, slug: string): Anchor | null {
  if (!orgIsSigned(slug, p.home)) return null;
  const branch = trustRecordBranchOf(slug, p.home);
  const record = branch === null ? null : loadTrustRecord(slug, branch, p.home);
  if (record === null) {
    throw new UserActionableError("invite-not-anchored", "This Mac does not trust the org's signed data yet, so its invite could not vouch for it", {}, {
      why: "An invite from a signed org carries what the inviting Mac trusts. Ask an org admin to anchor this Mac first.",
    });
  }
  return anchorFrom(record);
}

/** The oldest commit at or before the mark that holds exactly this manifest for the scope, or null when none does. */
async function manifestOnLine(git: Git, mark: string, scope: ScopeId, want: { manifestHash: string; seq: number }): Promise<string | null> {
  const path = manifestPath(scope);
  const listed = await git.run(["rev-list", mark, "--", path]);
  if (listed.code !== 0) return null;
  let oldest: string | null = null;
  for (const commit of listed.stdout.split("\n").filter(Boolean)) {
    const shown = await git.run(["cat-file", "blob", `${commit}:${path}`]);
    if (shown.code !== 0) continue;
    const m = parseManifest(shown.stdout);
    if (m !== null && m.body.seq === want.seq && manifestHash(m) === want.manifestHash) oldest = commit;
  }
  return oldest;
}

function refused(code: string, message: string, why: string): UserActionableError {
  return new UserActionableError(code, message, {}, { why });
}

/**
 * Starts trusting the org from an anchor, then walks once to `tip` (the clone's HEAD unless given). Refuses an anchor
 * for another org identity whatever `discardRecord` says, and refuses to replace a record (readable or not) unless
 * `discardRecord` is set. The anchor's mark must be in this clone's history, and each anchored manifest must sit,
 * unchanged, at some commit at or before the mark.
 */
export async function acceptAnchor(o: { org: string; anchor: Anchor; git: Git; live: LiveChecks; knownIdentity: OrgIdentity | null; discardRecord: boolean; tip?: string; head?: string }): Promise<TrustRecord> {
  const { anchor, git } = o;
  if (o.knownIdentity !== null && !sameIdentity(o.knownIdentity, anchor.identity)) {
    throw refused("anchor-identity-mismatch", "This anchor is for a different org repo", `It names ${anchor.identity.host}/${anchor.identity.path}; this Mac's org is ${o.knownIdentity.host}/${o.knownIdentity.path}.`);
  }
  let exists: boolean;
  try {
    exists = loadTrustRecord(o.org, anchor.branch) !== null;
  } catch {
    exists = true;
  }
  if (exists && !o.discardRecord) {
    throw refused("anchor-record-exists", "This Mac already trusts a state of the org", "Accepting the anchor replaces what this Mac trusts now, so it has to be confirmed.");
  }
  const head = o.head ?? (await git.run(["rev-parse", "HEAD"])).stdout.trim();
  const tip = o.tip ?? head;
  let markInHistory = false;
  try {
    markInHistory = await isAncestor(git, anchor.mark, tip);
  } catch {
    markInHistory = false;
  }
  if (!markInHistory) {
    throw refused("anchor-mark-missing", "The anchor names a commit this Mac's copy of the org does not have", "Pull the org repo, then accept the anchor again. A commit that is still missing means the anchor is for another history.");
  }
  let start = anchor.mark;
  for (const [scope, want] of Object.entries(anchor.scopes) as [ScopeId, { manifestHash: string; seq: number }][]) {
    const first = await manifestOnLine(git, anchor.mark, scope, want);
    if (first === null) {
      throw refused("anchor-manifest-missing", "The anchor names a signed state the org's history does not hold", `No commit at or before ${anchor.mark.slice(0, 12)} holds the ${scope} manifest it names.`);
    }
    start = (await mergeBase(git, start, first)) ?? start;
  }
  // The walked history runs from start to the mark. A held scope's anchored link is older than the mark, so start is
  // where the oldest anchored manifest first appears; the walk then finds every anchored link where the admin's Mac did.
  const state: TrustState = { start, mark: anchor.mark, foreign: [], scopes: {}, anchored: { ...anchor.scopes } };
  // Saved before the walk: the anchor is the starting point, and checkOrg walks only from a record.
  saveTrustRecord({ v: 1, org: o.org, branch: anchor.branch, identity: anchor.identity, state, local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: new Date().toISOString() });
  const checked = await checkOrg({ org: o.org, branch: anchor.branch, identity: anchor.identity, git, tip, head, live: o.live });
  if ("notAnchored" in checked) throw new Error("the anchored record was not found after it was saved");
  return checked.record;
}
