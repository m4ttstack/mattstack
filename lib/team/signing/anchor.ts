import { rmSync } from "fs";
import { UserActionableError } from "../../errors.ts";
import { trustRecordPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { parseForgeRemote } from "../forge.ts";
import { checkOrg } from "./check-org.ts";
import { blobs, isAncestor, mergeBase, type Git } from "./git.ts";
import { validBranch } from "../org-marker.ts";
import { manifestHash, manifestPath, parseManifest } from "./manifest.ts";
import { orgIsSigned, trustRecordBranchOf } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import type { Probes } from "../../setup/probes.ts";
import { loadTrustRecord, readTrustRecordText, saveTrustRecord, withTrustLock, writeTrustRecordText, type TrustRecord } from "./trust-store.ts";
import { FORGE_HANDLE_RE, type FileEntry, type LiveChecks, type Manifest, type OrgIdentity, type ScopeId, type TrustState } from "./types.ts";
import { scopesAt } from "./scopes.ts";

/** What a Mac with no record starts trusting: an admin's accepted links for every scope, and their walk mark. */
/**
 * `foreign`: the issuing Mac's settled merges' losing sides, so a walk that starts before the mark loses the same forks.
 * `start`: where the issuing Mac's own walked history begins; a new Mac's walk never starts before it, since the
 * issuer's `foreign` covers nothing earlier.
 */
/** `for`: the forge username an anchor code was issued for; an invite's anchor carries none, since the invite binds its own. */
export type Anchor = { v: 1; identity: OrgIdentity; branch: string; mark: string; scopes: Partial<Record<ScopeId, { manifestHash: string; seq: number }>>; foreign?: string[]; start?: string; for?: string };

/** The identity a remote's manifests sign for: the forge host and the repo path. */
export function orgIdentityOf(remote: string): OrgIdentity | null {
  const parsed = parseForgeRemote(remote);
  return parsed === null ? null : { host: parsed.host, path: parsed.path };
}

const HEX_RE = /^[0-9a-f]+$/;

/** An anchor arrives sealed from another Mac; anything but this exact shape is refused before it is trusted. */
export function isAnchor(value: unknown): value is Anchor {
  const a = value as Record<string, unknown> | null;
  const isSha = (v: unknown): boolean => typeof v === "string" && HEX_RE.test(v) && (v.length === 40 || v.length === 64);
  // The branch names a folder in the trust store, so only a plain branch name may reach it.
  if (typeof a !== "object" || a === null || a.v !== 1 || typeof a.branch !== "string" || !validBranch(a.branch)) return false;
  if (!isSha(a.mark)) return false;
  if (a.foreign !== undefined && (!Array.isArray(a.foreign) || !a.foreign.every(isSha))) return false;
  if (a.start !== undefined && !isSha(a.start)) return false;
  if (a.for !== undefined && (typeof a.for !== "string" || !FORGE_HANDLE_RE.test(a.for))) return false;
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
  // A scope this Mac knows only by its own anchor is carried too, as the walk's accepted hashes overlay them.
  const scopes: Anchor["scopes"] = {};
  for (const links of [record.state.anchored, record.state.scopes]) {
    for (const [scope, link] of Object.entries(links) as [ScopeId, { manifestHash: string; seq: number }][]) scopes[scope] = { manifestHash: link.manifestHash, seq: link.seq };
  }
  return { v: 1, identity: record.identity, branch: record.branch, mark: record.state.mark, scopes, start: record.state.start, ...(record.state.foreign.length > 0 ? { foreign: [...record.state.foreign] } : {}) };
}

/** This Mac's record for the org's branch; a record that is there but cannot be read refuses with the re-anchor remedy. */
export function readableTrustRecord(slug: string, branch: string, home?: string): TrustRecord | null {
  try {
    return loadTrustRecord(slug, branch, home);
  } catch (err) {
    throw new UserActionableError("trust-record-unreadable", "This Mac's trust record for the org cannot be read", {}, {
      why: "An org admin can re-anchor this Mac.",
      next: "rt team anchor accept",
      log: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The anchor an invite from this Mac carries: null for an org that is not signed; a refusal when this Mac trusts nothing to hand over. */
export function inviteAnchor(p: Pick<Probes, "home">, slug: string): Anchor | null {
  if (!orgIsSigned(slug, p.home)) return null;
  const branch = trustRecordBranchOf(slug, p.home);
  const record = branch === null ? null : readableTrustRecord(slug, branch, p.home);
  if (record === null) {
    throw new UserActionableError("invite-not-anchored", "This Mac does not trust the org's signed data yet, so its invite could not vouch for it", {}, {
      why: "An invite from a signed org carries what the inviting Mac trusts. Ask an org admin to anchor this Mac first.",
    });
  }
  return anchorFrom(record);
}

/**
 * Where an anchored manifest sits on the history at or before the mark: `atMark` when the mark's own tree holds it,
 * `first` the oldest commit (in topological order) that does, null when none does. Two git calls, whatever the length.
 */
async function manifestOnLine(git: Git, mark: string, scope: ScopeId, want: { manifestHash: string; seq: number }): Promise<{ atMark: boolean; first: string; manifest: Manifest } | null> {
  const path = manifestPath(scope);
  // --full-history: a held link can sit on a merge parent whose manifest the merge did not keep.
  const listed = await git.run(["rev-list", "--topo-order", "--full-history", mark, "--", path]);
  if (listed.code !== 0) return null;
  const commits = [...new Set([mark, ...listed.stdout.split("\n").filter(Boolean)])];
  const names = await git.bytes(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${commits.map((c) => `${c}:${path}`).join("\n")}\n`);
  if (names.code !== 0) return null;
  const rows = new TextDecoder().decode(names.stdout).split("\n").slice(0, commits.length);
  const oids = rows.map((row) => (row.endsWith(" blob") ? row.split(" ")[0]! : null));
  const present = [...new Set(oids.filter((o): o is string => o !== null))];
  const matching = new Map<string, Manifest>();
  (await blobs(git, present)).forEach((bytes, i) => {
    const m = parseManifest(new TextDecoder().decode(bytes));
    if (m !== null && m.body.seq === want.seq && manifestHash(m) === want.manifestHash) matching.set(present[i]!, m);
  });
  const holds = commits.filter((_, i) => oids[i] !== null && matching.has(oids[i]!));
  if (holds.length === 0) return null;
  return { atMark: holds.includes(mark), first: holds[holds.length - 1]!, manifest: matching.values().next().value! };
}

/** The walk's own base check: the scope's tree breaks no rule and its files are exactly the manifest's. */
function servableAt(snap: { entries: FileEntry[]; violations: string[] } | undefined, manifest: Manifest): boolean {
  if (snap === undefined || snap.violations.length > 0 || snap.entries.length !== manifest.body.files.length) return false;
  const entries = snap.entries;
  return entries.every((e, i) => {
    const f = manifest.body.files[i]!;
    return e.path === f.path && e.mode === f.mode && e.sha256 === f.sha256;
  });
}

function refused(code: string, message: string, why: string): UserActionableError {
  return new UserActionableError(code, message, {}, { why });
}

/**
 * Puts back the record `seed` replaced (or removes a first record), only while what is on disk is still this accept's:
 * the seed, or a walk from it (a walk keeps the seed's token). The caller holds the lock.
 */
function takeBackSeed(org: string, branch: string, seed: TrustRecord, previous: string | null): void {
  let onDisk: TrustRecord | null = null;
  try {
    onDisk = loadTrustRecord(org, branch);
  } catch {
    onDisk = null;
  }
  if (onDisk === null || seed.seed === undefined || onDisk.seed !== seed.seed) return;
  if (previous !== null) writeTrustRecordText(org, branch, previous);
  else rmSync(trustRecordPath(org, branch), { force: true });
}

const recordExists = (): UserActionableError =>
  refused("anchor-record-exists", "This Mac already trusts a state of the org", "Accepting the anchor replaces what this Mac trusts now, so it has to be confirmed.");

/**
 * The trust state an anchor starts from. The walked history runs from start to the mark; a held scope's anchored link
 * is older than the mark's tree, so start moves back to where it first appears, and the issuer's foreign commits keep
 * the forks it settled on that range. Refuses an anchored manifest no commit at or before the mark holds.
 */
export async function anchoredState(git: Git, anchor: Anchor): Promise<TrustState> {
  let start = anchor.mark;
  const atMark = await scopesAt(git, anchor.mark);
  for (const [scope, want] of Object.entries(anchor.scopes) as [ScopeId, { manifestHash: string; seq: number }][]) {
    const found = await manifestOnLine(git, anchor.mark, scope, want);
    if (found === null) {
      throw refused("anchor-manifest-missing", "The anchor names a signed state the org's history does not hold", `No commit at or before ${anchor.mark.slice(0, 12)} holds the ${scope} manifest it names.`);
    }
    // Served from the mark's own tree only when the manifest and the scope's files there both match it.
    if (!found.atMark || !servableAt(atMark.get(scope), found.manifest)) start = (await mergeBase(git, start, found.first)) ?? start;
  }
  // The issuer found every anchored link inside its own walked history, so the walk need not start any earlier.
  if (anchor.start !== undefined && start !== anchor.start && (await isAncestor(git, start, anchor.start).catch(() => false))) start = anchor.start;
  const foreign = start === anchor.mark ? [] : [...(anchor.foreign ?? [])];
  return { start, mark: anchor.mark, foreign, scopes: {}, anchored: { ...anchor.scopes } };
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
  if (exists && !o.discardRecord) throw recordExists();
  const onBranch = (await git.run(["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
  if (onBranch !== anchor.branch) {
    throw refused("anchor-branch-mismatch", "This anchor is for a different branch of the org repo", `It is for ${anchor.branch}; this Mac's copy is on ${onBranch || "no branch"}.`);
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
    throw new UserActionableError("anchor-mark-missing", "The anchor names a commit this Mac's copy of the org does not have", {}, {
      why: "Pull the org repo, then accept the anchor again. A commit that is still missing means the anchor is for another history.",
      next: "rt team pull",
    });
  }
  const state = await anchoredState(git, anchor);
  const fresh: TrustRecord = { v: 1, org: o.org, branch: anchor.branch, identity: anchor.identity, state, local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: new Date().toISOString(), seed: crypto.randomUUID() };
  // Saved before the walk, under the record lock: the anchor is the starting point, and checkOrg walks only from a record.
  // The replace check runs again under the lock, since another accept may have saved one since the check above; the
  // record it replaces is kept as text, to put back if the first walk fails.
  const previous = await withTrustLock(o.org, anchor.branch, () => {
    let text: string | null;
    try {
      text = readTrustRecordText(o.org, anchor.branch);
    } catch {
      text = null;
      if (!o.discardRecord) throw recordExists();
    }
    if (text !== null && !o.discardRecord) throw recordExists();
    try {
      saveTrustRecord(fresh);
    } catch (err) {
      // The rename may have landed before the save failed: the seed is taken back here, under the same lock.
      takeBackSeed(o.org, anchor.branch, fresh, text);
      throw err;
    }
    return text;
  });
  let checked: Awaited<ReturnType<typeof checkOrg>>;
  try {
    checked = await checkOrg({ org: o.org, branch: anchor.branch, identity: anchor.identity, git, tip, head, live: o.live });
  } catch (err) {
    // An unwalked seed serves nothing and would read as a kept record to a retry: it goes, or the record it replaced
    // comes back, unless a walk replaced it meanwhile.
    await withTrustLock(o.org, anchor.branch, () => takeBackSeed(o.org, anchor.branch, fresh, previous));
    throw err;
  }
  if ("notAnchored" in checked) throw new Error("the anchored record was not found after it was saved");
  return checked.record;
}
