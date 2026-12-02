import { sameUser } from "../../../packages/rt-client/src/settings/active-team.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { classifyOrgLink, MARKER_REL, orgLinkRefusal, orgStateFrom, promotedOwners, signerKeyFor, teamLinkRefusal, type KeyDirectory, type LinkKind, type OrgState } from "./authority.ts";
import { blob, blobRefs, eachBlob, isAncestor, lsTree, revList, type BlobRef, type Git, type TreeEntry } from "./git.ts";
import { orgLinksBefore, teamGeneration } from "./generation.ts";
import { acceptedHashes, lineFrom, type Line } from "./line.ts";
import { changedPaths, KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles, signedBytes } from "./manifest.ts";
import { MAX_FILE_BYTES, scopesAt, type ScopeSnapshot } from "./scopes.ts";
import { checkShape } from "./sign-scope.ts";
import { bareKey, fingerprintOf, SignatureCheckUnavailable, verifySig } from "./sshsig.ts";
import type { Access, AcceptedLink, FileEntry, LiveChecks, Manifest, OrgIdentity, Outcome, ScopeId, Tri, TrustState } from "./types.ts";

/**
 * An org owner's pick through `rt team adopt`: the commit whose side wins a fork or an undecided merge. For a merge, `keep` must
 * be the parent on the chosen side of the first undecided merge; any other pick decides nothing and comes back in
 * `WalkResult.unusedChoices`. Nested merges are picked innermost-out.
 * A merge pick ignores `scope`: a merge is a fact about the history, so it resolves the line for every scope.
 */
export type Choice = { scope: ScopeId; kind: "fork" | "merge"; keep: string };

export type WalkInput = { git: Git; identity: OrgIdentity; branch: string; state: TrustState; tip: string; live: LiveChecks; choices?: Choice[] };
/**
 * `unusedChoices`: merge picks that named no parent of an undecided merge this walk reached, with why; they changed
 * nothing. `undecidedMerge`: the first merge the walk could not decide, which `rt team adopt` offers to pick.
 */
export type WalkResult = {
  outcomes: Partial<Record<ScopeId, Outcome>>;
  state: TrustState;
  mergesDecided: string[];
  unusedChoices: { choice: Choice; reason: string }[];
  undecidedMerge: { merge: string; parents: string[] } | null;
};

const PINNED_REASON = "the walk held for a re-created team after a rewrite, so it kept nothing it decided";
const UNUSED_MERGE_PICK = "A merge pick must name a parent of the first undecided merge. Pick nested merges innermost-out, through rt team adopt.";

/** A manifest at its first occurrence in counting order, identified by its hash: a re-committed link is the same link, whatever its bytes. */
type Link = { manifest: Manifest; hash: string; commit: string; pos: number };

type Held = Exclude<Outcome, { kind: "accepted" } | { kind: "rewound" }>["kind"];

/** A hold decided while judging a candidate. */
class Hold {
  constructor(readonly kind: Held, readonly reason: string) {}
}

type Verdict = { ok: true; key: string } | { ok: false } | Hold;

function asAccepted(l: Link): AcceptedLink {
  return { manifestHash: l.hash, seq: l.manifest.body.seq, commit: l.commit };
}

function heldOutcome(kind: Held, at: AcceptedLink | null, reason: string, tip: string, link: Link | null = null): Outcome {
  switch (kind) {
    case "unverifiable":
      return { kind, at };
    case "waiting":
      return { kind, at };
    case "stale-signer":
      return { kind, at, tip, ...(link === null ? {} : { link: asAccepted(link) }) };
    case "tampered":
      return { kind, at, reason };
    case "cant-bridge":
      return { kind, at, reason };
  }
}

function entryOf(keys: KeyDirectory, user: string): string[] {
  return Object.entries(keys).filter(([u]) => sameUser(u, user)).flatMap(([, list]) => list);
}


/** Reads git objects once per walk. */
class Reader {
  private trees = new Map<string, Promise<TreeEntry[]>>();
  private snaps = new Map<string, Promise<Map<ScopeId, ScopeSnapshot>>>();
  private hashes = new Map<string, string>();
  private states = new Map<string, Promise<OrgState>>();
  private prints = new Map<string, Promise<string | null>>();
  private linkLists = new Map<string, Promise<Link[]>>();

  constructor(readonly git: Git) {}

  tree(commit: string): Promise<TreeEntry[]> {
    if (!this.trees.has(commit)) this.trees.set(commit, lsTree(this.git, commit));
    return this.trees.get(commit)!;
  }

  async text(commit: string, path: string): Promise<string | null> {
    const e = (await this.tree(commit)).find((x) => x.path === path && x.type === "blob");
    return e === undefined || (e.size ?? 0) > MAX_FILE_BYTES ? null : new TextDecoder().decode(await blob(this.git, e.oid));
  }

  snapshot(commit: string, teams?: string[]): Promise<Map<ScopeId, ScopeSnapshot>> {
    const k = `${commit} ${teams?.join(",") ?? "*"}`;
    if (!this.snaps.has(k)) this.snaps.set(k, scopesAt(this.git, commit, teams, this.hashes));
    return this.snaps.get(k)!;
  }

  orgState(commit: string): Promise<OrgState> {
    if (!this.states.has(commit)) {
      this.states.set(commit, (async () => {
        return orgStateFrom({ store: await this.text(commit, ORG_STORE_REL), marker: await this.text(commit, MARKER_REL), keys: await this.text(commit, KEYS_REL) });
      })());
    }
    return this.states.get(commit)!;
  }

  /** Null for a key ssh-keygen rejects; throws SignatureCheckUnavailable when it cannot run. */
  fingerprint(key: string): Promise<string | null> {
    if (!this.prints.has(key)) {
      this.prints.set(key, fingerprintOf(key).catch((err: unknown) => {
        if (err instanceof SignatureCheckUnavailable) throw err;
        return null;
      }));
    }
    return this.prints.get(key)!;
  }

  async manifestHashAt(commit: string, scope: ScopeId): Promise<string | null> {
    const text = await this.text(commit, manifestPath(scope));
    const m = text === null ? null : parseManifest(text);
    return m === null ? null : manifestHash(m);
  }

  /** Whether the scope's files at `commit` are exactly the manifest's; the org is split by the roles block at that commit. */
  async filesMatch(commit: string, scope: ScopeId, manifest: Manifest): Promise<boolean> {
    const teams = scope === "org" ? Object.keys((await this.orgState(commit)).roles.teams) : [scope.slice("team:".length)];
    const snap = (await this.snapshot(commit, teams)).get(scope);
    return snap !== undefined && snap.violations.length === 0 && sameFiles(manifest.body.files, snap.entries);
  }

  /** The bare `type base64` form: a directory entry's comment is not part of the key a live check asks about. */
  async keyFor(keys: string[], fingerprint: string): Promise<string | null> {
    for (const k of keys) if ((await this.fingerprint(k)) === fingerprint) return bareKey(k);
    return null;
  }

  /** Every manifest of `scope` at its first occurrence among `order`. */
  links(scope: ScopeId, order: string[], tip: string): Promise<Link[]> {
    const k = `${scope} ${tip} ${order.join(",")}`;
    if (!this.linkLists.has(k)) this.linkLists.set(k, this.readLinks(scope, order, tip));
    return this.linkLists.get(k)!;
  }

  private async readLinks(scope: ScopeId, order: string[], tip: string): Promise<Link[]> {
    const path = manifestPath(scope);
    const counted = new Set(order);
    // Every counted commit descends from order[0], so both lists stop there.
    const bound = `^${order[0]}`;
    const asked = new Set([order[0], ...(await revList(this.git, ["--full-history", tip, bound, "--", path])).map((r) => r.sha), ...(await revList(this.git, ["--merges", tip, bound])).map((r) => r.sha)]);
    const commits = order.filter((c) => asked.has(c) && counted.has(c));
    if (commits.length === 0) return [];
    const refs = await blobRefs(this.git, commits.map((c) => `${c}:${path}`), MAX_FILE_BYTES);
    const firsts: (BlobRef & { commit: string })[] = [];
    const seen = new Set<string>();
    refs.forEach((ref, i) => {
      if (ref === null || seen.has(ref.oid)) return;
      seen.add(ref.oid);
      firsts.push({ ...ref, commit: commits[i]! });
    });
    const pos = new Map(order.map((c, i) => [c, i]));
    const out: Link[] = [];
    const hashes = new Set<string>();
    await eachBlob(this.git, firsts, (bytes, i) => {
      const manifest = parseManifest(new TextDecoder().decode(bytes));
      if (manifest === null) return;
      const hash = manifestHash(manifest);
      if (hashes.has(hash)) return;
      hashes.add(hash);
      out.push({ manifest, hash, commit: firsts[i]!.commit, pos: pos.get(firsts[i]!.commit)! });
    });
    return out;
  }
}

/** Per-check answers where "yes" passes; reduced to a hold, or null when every check passed. */
async function reduceLive(answers: (Tri | Access)[], position: { atTip: boolean; vouched: () => Promise<boolean | Hold> }): Promise<Hold | null> {
  if (answers.some((a) => a === "unknown")) return new Hold("unverifiable", "a forge check could not run");
  if (answers.some((a) => a === "unreadable")) return new Hold("cant-bridge", "this Mac cannot read a forge check this link needs");
  if (!answers.some((a) => a === "no")) return null;
  if (!position.atTip) {
    const v = await position.vouched();
    if (v instanceof Hold) return v;
    if (v) return new Hold("cant-bridge", "the forge no longer vouches for a link a later link vouches for");
  }
  return new Hold("tampered", "the forge does not vouch for this link");
}

function invert(a: Access): Access {
  return a === "yes" ? "no" : a === "no" ? "yes" : a;
}

class ScopeWalk {
  constructor(
    readonly r: Reader,
    readonly o: WalkInput,
    readonly line: Extract<Line, { kind: "line" }>,
  ) {}

  get order(): string[] {
    return [...this.line.walked, ...this.line.fresh];
  }

  private async sig(manifest: Manifest, key: string): Promise<boolean | Hold> {
    try {
      return await verifySig(signedBytes(manifest.body), manifest.sig, manifest.body.signer.username, key);
    } catch {
      return new Hold("unverifiable", "a signature check could not run");
    }
  }

  private async guarded<T>(fn: () => Promise<T>): Promise<T | Hold> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SignatureCheckUnavailable) return new Hold("unverifiable", "a signature check could not run");
      throw err;
    }
  }

  /** Whether a later link chained from this one is signed by a key the directory listed before it, or by the same person with a key the forge lists now. */
  private async vouched(link: Link, all: Link[], prior: KeyDirectory): Promise<boolean | Hold> {
    let unread: Hold | null = null;
    const chain = new Set([link.hash]);
    const later = [...all].sort((a, b) => a.pos - b.pos).filter((l) => l.pos > link.pos && l.manifest.body.prev !== null && chain.has(l.manifest.body.prev) && chain.add(l.hash));
    for (const next of later) {
      const { username, fingerprint } = next.manifest.body.signer;
      const listed = await this.r.keyFor(entryOf(prior, username), fingerprint);
      const byDirectory = listed === null ? false : await this.sig(next.manifest, listed);
      if (byDirectory === true) return true;
      if (byDirectory instanceof Hold) unread = byDirectory;
      if (sameUser(username, link.manifest.body.signer.username)) {
        const forge = await this.o.live.forgeKeys(username);
        if (forge === "unknown") {
          unread = new Hold("unverifiable", "the forge's key list could not be read");
          continue;
        }
        const key = await this.r.keyFor(forge, fingerprint);
        const byForge = key === null ? false : await this.sig(next.manifest, key);
        if (byForge === true) return true;
        if (byForge instanceof Hold) unread = byForge;
      }
    }
    return unread ?? false;
  }

  /** Judges an org link against the org state accepted at `prev`. */
  async judgeOrg(cand: Link, prev: Link, all: Link[], tipHash: string | null): Promise<Verdict> {
    const nextState = await this.r.orgState(cand.commit);
    const snap = (await this.r.snapshot(cand.commit, Object.keys(nextState.roles.teams))).get("org")!;
    if (checkShape({ manifest: cand.manifest, snapshot: snap, org: this.o.identity, branch: this.o.branch, scope: "org", previous: prev.manifest }) !== null) return { ok: false };
    const prior = await this.r.orgState(prev.commit);
    const signer = cand.manifest.body.signer.username;
    const kind: LinkKind = classifyOrgLink({ prior, next: nextState, signer, changedPaths: changedPaths(prev.manifest.body.files, cand.manifest.body.files) });
    if (orgLinkRefusal({ prior, next: nextState, signer, kind }) !== null) return { ok: false };
    return this.guarded(async () => {
      const fingerprint = cand.manifest.body.signer.fingerprint;
      const own = entryOf(prior.keys, signer);
      const prints = (await Promise.all(own.map((k) => this.r.fingerprint(k)))).filter((p): p is string => p !== null);
      const source = signerKeyFor({ kind, directoryFingerprints: prints, fingerprint });
      let key: string | null;
      if (source === "directory") {
        key = await this.r.keyFor(own, fingerprint);
      } else {
        const forge = await this.o.live.forgeKeys(signer);
        if (forge === "unknown") return new Hold("unverifiable", "the forge's key list could not be read");
        key = await this.r.keyFor([...forge, ...entryOf(nextState.keys, signer)], fingerprint);
      }
      if (key === null) return { ok: false } as Verdict;
      const verified = await this.sig(cand.manifest, key);
      if (verified instanceof Hold) return verified;
      if (!verified) return { ok: false } as Verdict;
      const answers: (Tri | Access)[] = [];
      if (source === "forge") answers.push(await this.o.live.keyListed(signer, key));
      if (kind === "recovery") {
        const admin = await this.o.live.repoAdmin(signer);
        if (admin === "no") return new Hold("tampered", `${signer} is not a repo admin, so cannot sign a recovery link`);
        answers.push(admin);
        const effectiveOwners = prior.roles.owners.length > 0 ? prior.roles.owners : prior.roles.admins;
        for (const u of [...new Set([...effectiveOwners, ...prior.roles.admins])]) answers.push(invert(await this.o.live.pushAccess(u)));
      }
      for (const promoted of promotedOwners(prior.roles, nextState.roles)) {
        for (const k of entryOf(nextState.keys, promoted)) answers.push(await this.o.live.keyListed(promoted, bareKey(k)));
      }
      const hold = await reduceLive(answers, { atTip: cand.hash === tipHash, vouched: () => this.vouched(cand, all, prior.keys) });
      return hold ?? ({ ok: true, key } as Verdict);
    });
  }

  async judgeTeam(cand: Link, prev: Link | null, team: string, orgAt: (pos: number) => Promise<OrgState | null | Hold>): Promise<Verdict> {
    const snap = (await this.r.snapshot(cand.commit, [team])).get(`team:${team}`)!;
    if (checkShape({ manifest: cand.manifest, snapshot: snap, org: this.o.identity, branch: this.o.branch, scope: `team:${team}`, previous: prev?.manifest ?? null }) !== null) return { ok: false };
    const org = await orgAt(cand.pos);
    if (org instanceof Hold) return org;
    const signer = cand.manifest.body.signer.username;
    if (org === null || teamLinkRefusal({ org, team, signer }) !== null) return { ok: false };
    return this.guarded(async () => {
      const key = await this.r.keyFor(entryOf(org.keys, signer), cand.manifest.body.signer.fingerprint);
      if (key === null) return { ok: false } as Verdict;
      const verified = await this.sig(cand.manifest, key);
      if (verified instanceof Hold) return verified;
      return verified ? ({ ok: true, key } as Verdict) : ({ ok: false } as Verdict);
    });
  }

  /** The tip must hold the last accepted link and its files. */
  async tipMatch(scope: ScopeId, current: Link, teams: string[]): Promise<Hold | null> {
    const snap = (await this.r.snapshot(this.o.tip, teams)).get(scope);
    const tipHash = await this.r.manifestHashAt(this.o.tip, scope);
    if (tipHash !== current.hash) return new Hold("tampered", tipHash === null ? "the manifest is missing at the tip" : "the manifest at the tip is not the newest valid link");
    if (snap === undefined || snap.violations.length > 0 || !sameFiles(current.manifest.body.files, snap.entries)) return new Hold("tampered", "the files at the tip do not match the manifest");
    return null;
  }

  /** The newest link first accepted in this walk must still be signed by someone with access, whatever sits on top of it. */
  async signerCheck(current: Link, key: string): Promise<Hold | null> {
    const signer = current.manifest.body.signer.username;
    const listed = await this.o.live.keyListed(signer, key);
    const push = await this.o.live.pushAccess(signer);
    if (listed === "unknown" || push === "unknown") return new Hold("unverifiable", "the newest link's signer's access could not be checked");
    if (listed === "no" || push === "no") return new Hold("stale-signer", `${signer} no longer has access`);
    return null;
  }

  /**
   * The newest link safe to keep: links accepted in this walk are walked back, newest first, until one's signer passes the
   * live check; `base`, trusted before this walk, needs none. `hold` is the newest link's failed check, if it failed.
   */
  async keepable(base: Link | null, path: Accepted[]): Promise<{ kept: Link | null; hold: Hold | null }> {
    let hold: Hold | null = null;
    for (let i = path.length - 1; i >= 0; i--) {
      const h = await this.signerCheck(path[i]!.link, path[i]!.key);
      if (h === null) return { kept: path[i]!.link, hold };
      hold ??= h;
    }
    return { kept: base, hold };
  }

  /** A hold met while walking keeps only a link `keepable` allows; a failed signer check outranks the hold. */
  async held(v: Hold, base: Link | null, path: Accepted[], fallback: AcceptedLink | null = null): Promise<ScopeResult> {
    const { kept, hold } = await this.keepable(base, path);
    const h = hold ?? v;
    return result(heldOutcome(h.kind, kept === null ? null : asAccepted(kept), h.reason, this.o.tip, path.at(-1)?.link ?? null), kept, fallback);
  }

  /** The outcome once the newest valid link is known. */
  async settle(scope: ScopeId, base: Link | null, path: Accepted[], teams: string[]): Promise<ScopeResult> {
    const { kept, hold } = await this.keepable(base, path);
    if (hold !== null) return result(heldOutcome(hold.kind, kept === null ? null : asAccepted(kept), hold.reason, this.o.tip, path.at(-1)?.link ?? null), kept);
    const current = path.at(-1)?.link ?? base!;
    const tip = await this.tipMatch(scope, current, teams);
    if (tip !== null && this.line.undecided !== null) return result({ kind: "cant-bridge", at: asAccepted(current), reason: "a merge after the walk mark could not be decided" }, current);
    if (tip !== null) return result(heldOutcome(tip.kind, asAccepted(current), tip.reason, this.o.tip), current);
    return result({ kind: "accepted", link: asAccepted(current) }, current);
  }
}

/** A link accepted in this walk, with the key that verified it. */
type Accepted = { link: Link; key: string };

/** Candidates in counting order, with any an owner chose through a fork Choice first. */
function pickFirst(cands: Link[], keep: Set<string>): Link[] {
  return [...cands.filter((c) => keep.has(c.commit)), ...cands.filter((c) => !keep.has(c.commit))];
}

/** `kept` is what the trust state keeps for the scope: the last accepted link, or the starting one when it cannot be found. */
type ScopeResult = { outcome: Outcome; accepted: Link | null; kept: AcceptedLink | null };

function result(outcome: Outcome, accepted: Link | null, fallback: AcceptedLink | null = null): ScopeResult {
  return { outcome, accepted, kept: accepted === null ? fallback : asAccepted(accepted) };
}

async function walkOrg(w: ScopeWalk, startHash: string | null, startLink: AcceptedLink | null, keep: Set<string>): Promise<ScopeResult> {
  const teamsOf = async (l: Link) => Object.keys((await w.r.orgState(l.commit)).roles.teams).sort();
  const all = await w.r.links("org", w.order, w.o.tip);
  const byHash = new Map(all.map((l) => [l.hash, l]));
  if (startHash === null) return result({ kind: "cant-bridge", at: null, reason: "this Mac has no accepted org state to start from" }, null);
  let current = byHash.get(startHash);
  if (current === undefined) return result({ kind: "cant-bridge", at: startLink, reason: "the accepted org link is not in the history this Mac walks" }, null, startLink);
  if (!(await w.r.filesMatch(current.commit, "org", current.manifest))) {
    return result({ kind: "cant-bridge", at: startLink, reason: "the org files where the accepted link first appears do not match it" }, null, startLink);
  }
  const tipHash = await w.r.manifestHashAt(w.o.tip, "org");
  const base = current;
  const path: Accepted[] = [];
  for (;;) {
    const cur = current;
    const cands = pickFirst(all.filter((l) => l.manifest.body.prev === cur.hash && l.pos > cur.pos), keep);
    let next: Link | null = null;
    let undecidable: Hold | null = null;
    for (const cand of cands) {
      const v = await w.judgeOrg(cand, cur, all, tipHash);
      if (v instanceof Hold && v.kind === "cant-bridge") {
        undecidable ??= v;
        continue;
      }
      if (v instanceof Hold && v.kind !== "tampered") return w.held(v, base, path);
      if (!(v instanceof Hold) && v.ok) {
        next = cand;
        path.push({ link: cand, key: v.key });
        break;
      }
    }
    if (next === null && undecidable !== null) return w.held(undecidable, base, path);
    if (next === null) break;
    current = next;
  }
  return w.settle("org", base, path, await teamsOf(current));
}

async function walkTeam(
  w: ScopeWalk,
  team: string,
  startLink: AcceptedLink | null,
  startHash: string | null,
  org: { accepted: boolean; lastPos: number; at: (pos: number) => Promise<OrgState | null | Hold>; addedAt: (team: string) => Promise<number>; generation: (team: string, addedAt: number) => Promise<string | null> },
  relocated: boolean,
  keep: Set<string>,
  teamsAtTip: string[],
): Promise<ScopeResult> {
  const scope: ScopeId = `team:${team}`;
  const all = await w.r.links(scope, w.order, w.o.tip);
  const byHash = new Map(all.map((l) => [l.hash, l]));
  // A team removed and added again starts a new chain at the org link that added it back; links before it are the old team's.
  const addedAt = await org.addedAt(team);
  let current: Link | null = null;
  let retired = false;
  if (startHash !== null) {
    current = byHash.get(startHash) ?? null;
    if (current === null) return result({ kind: "cant-bridge", at: startLink, reason: "the accepted link is not in the history this Mac walks" }, null, startLink);
    if (current.pos < addedAt) {
      current = null;
      retired = true;
    } else if (!(await w.r.filesMatch(current.commit, scope, current.manifest))) {
      return result({ kind: "cant-bridge", at: startLink, reason: "the team's files where the accepted link first appears do not match it" }, null, startLink);
    }
  }
  const base = current;
  // A hold never writes the retired generation's link back.
  const fallback = retired ? null : startLink;
  const path: Accepted[] = [];
  for (;;) {
    const cur = current;
    let cands: Link[];
    if (cur === null) {
      const roots = all.filter((l) => l.manifest.body.seq === 1 && l.manifest.body.prev === null && l.pos >= addedAt);
      // A root names the org link that added this generation of the team, so a retired generation's root never roots it.
      const generation = roots.length === 0 ? null : await org.generation(team, addedAt);
      if (roots.length > 0 && generation === null) {
        return result({ kind: "cant-bridge", at: null, reason: "rt can't trace the org link that added this team in the history this Mac walks" }, null);
      }
      cands = pickFirst(roots.filter((l) => l.manifest.body.generation === generation), keep);
    } else {
      cands = pickFirst(all.filter((l) => l.manifest.body.prev === cur.hash && l.pos > cur.pos), keep);
    }
    let next: Link | null = null;
    let undecidable: Hold | null = null;
    for (const cand of cands) {
      if (!org.accepted && cand.pos > org.lastPos) return w.held(new Hold("waiting", "the org scope is not accepted this far"), base, path, fallback);
      const v = await w.judgeTeam(cand, cur, team, org.at);
      if (v instanceof Hold && v.kind === "cant-bridge") {
        undecidable ??= v;
        continue;
      }
      if (v instanceof Hold && v.kind !== "tampered") return w.held(v, base, path, fallback);
      if (!(v instanceof Hold) && v.ok) {
        next = cand;
        path.push({ link: cand, key: v.key });
        break;
      }
    }
    if (next === null && undecidable !== null) return w.held(undecidable, base, path, fallback);
    if (next === null) break;
    current = next;
  }
  if (current === null && w.line.undecided !== null) {
    return result({ kind: "cant-bridge", at: null, reason: "a merge after the walk mark could not be decided, so the team's first link was not reached" }, null);
  }
  if (current === null) {
    // A re-add in the walked org chain puts this generation's whole history in reach, so a missing root is tampered on
    // every walk; only a team whose add is before the walked history can have its first link out of reach.
    const atStart = addedAt === -1 && (await w.r.manifestHashAt(w.order[0]!, scope)) !== null;
    return (relocated && addedAt === -1) || atStart
      ? result({ kind: "cant-bridge", at: null, reason: "the scope's first link is before the history this Mac walks" }, null)
      : result({ kind: "tampered", at: null, reason: "no valid first link" }, null);
  }
  return w.settle(scope, base, path, teamsAtTip);
}

/** `merge`'s parents, and the commits only its sides hold: reachable from a parent, not from a commit common to every parent. */
async function mergeSides(git: Git, merge: string): Promise<{ parents: string[]; sides: Set<string> }> {
  const parents = (await revList(git, ["-n1", merge]))[0]!.parents;
  // History two losing parents share (but the kept one does not) is still a side, so only bases of every parent bound it.
  const r = await git.run(["merge-base", "--octopus", "--all", ...parents]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-base --octopus failed (exit ${r.code})`);
  const bases = r.stdout.split("\n").filter((l) => l !== "");
  return { parents, sides: new Set((await revList(git, [...parents, ...(bases.length > 0 ? ["--not", ...bases] : [])])).map((x) => x.sha)) };
}

function forkKeeps(choices: Choice[] | undefined, scope: ScopeId): Set<string> {
  return new Set((choices ?? []).filter((c) => c.scope === scope && c.kind === "fork").map((c) => c.keep));
}

export async function walk(o: WalkInput): Promise<WalkResult> {
  const r = new Reader(o.git);
  const accepted = acceptedHashes(o.state);
  const acceptedAt = async (commit: string) => {
    for (const [scope, hash] of accepted) {
      if ((await r.manifestHashAt(commit, scope)) !== hash) return false;
      const text = await r.text(commit, manifestPath(scope));
      if (!(await r.filesMatch(commit, scope, parseManifest(text!)!))) return false;
    }
    return true;
  };
  let line = await lineFrom(o.git, o.state, o.tip, { acceptedAt, wasTip: (c, s) => o.live.wasTip(c, s) });
  if (line.kind === "rewound") {
    const outcomes: Partial<Record<ScopeId, Outcome>> = {};
    for (const scope of accepted.keys()) outcomes[scope] = { kind: "rewound" };
    return { outcomes, state: o.state, mergesDecided: [], unusedChoices: (o.choices ?? []).filter((c) => c.kind === "merge").map((choice) => ({ choice, reason: UNUSED_MERGE_PICK })), undecidedMerge: null };
  }
  const mergeKeeps = (o.choices ?? []).filter((c) => c.kind === "merge").map((c) => c.keep);
  // An owner's merge pick is a fact about the history, so it resolves the line for every scope, but only for the sides of
  // the merge it picks within, and there only past the kept commit's own history.
  const picks: { sides: Set<string>; keeps: string[] }[] = [];
  const decidedBy = new Set<string>();
  const used = new Set<string>();
  while (line.kind === "line" && line.undecided !== null && !decidedBy.has(line.undecided.merge)) {
    const merge = line.undecided.merge;
    decidedBy.add(merge);
    // A pick names its merge's parent, so a pick for an inner merge on one side never votes in this one.
    // A pick applies only to the undecided merge whose parent it names. Nested merges are decided innermost-out: plan 5's
    // `rt team adopt` submits the inner merge's pick first, and a pick for an outer merge waits, unused, until it is reached.
    const { parents, sides } = await mergeSides(o.git, merge);
    const keeps = mergeKeeps.filter((k) => parents.includes(k));
    if (keeps.length === 0) break;
    for (const k of keeps) used.add(k);
    picks.push({ sides, keeps });
    // The newest pick answers first: an outer merge's pick rules its whole losing side foreign, inner picks included. Inside
    // the kept commit's own history it defers to older picks, then to the push record.
    const wasTip = async (c: string, since: string): Promise<Access> => {
      for (const p of [...picks].reverse()) {
        if (!p.sides.has(c)) continue;
        let inKeptHistory = false;
        for (const k of p.keeps) if (c === k || (await isAncestor(o.git, k, c))) return "yes";
        for (const k of p.keeps) if (await isAncestor(o.git, c, k)) inKeptHistory = true;
        if (!inKeptHistory) return "no";
      }
      return o.live.wasTip(c, since);
    };
    const alt = await lineFrom(o.git, o.state, o.tip, { acceptedAt, wasTip });
    if (alt.kind !== "line") break;
    line = alt;
  }
  const undecidedMerge = line.kind === "line" && line.undecided !== null ? { merge: line.undecided.merge, parents: (await revList(o.git, ["-n1", line.undecided.merge]))[0]!.parents } : null;
  const relocated = line.start !== o.state.start;
  // A rewrite can relocate onto the stored start; a commit the stored state ruled foreign that this line counts is foreign no longer.
  const counted = new Set([...line.walked, ...line.fresh]);
  const outcomes: Partial<Record<ScopeId, Outcome>> = {};
  const scopes: TrustState["scopes"] = {};
  let pinned = false;
  const unusedChoices = (o.choices ?? []).filter((c) => c.kind === "merge" && !used.has(c.keep)).map((choice) => ({ choice, reason: UNUSED_MERGE_PICK }));
  const settled = (anchored: TrustState["anchored"]): WalkResult => {
    if (!pinned) {
      return {
        outcomes,
        unusedChoices,
        state: { start: line.start, mark: line.nextMark, foreign: [...new Set([...(relocated ? [] : o.state.foreign.filter((c) => !counted.has(c))), ...line.foreign])], scopes, anchored },
        mergesDecided: line.mergesDecided,
        undecidedMerge,
      };
    }
    // A pinned walk keeps none of its decisions: every scope holds at the link it came in with (a tampered read on the
    // discarded walk is never a revert instruction), and every merge pick is reported unused.
    const kept: Partial<Record<ScopeId, Outcome>> = {};
    for (const [scope, outcome] of Object.entries(outcomes) as [ScopeId, Outcome][]) {
      kept[scope] = { kind: "cant-bridge", at: o.state.scopes[scope] ?? null, reason: outcome.kind === "cant-bridge" ? outcome.reason : PINNED_REASON };
    }
    const allUnused = (o.choices ?? []).filter((c) => c.kind === "merge").map((choice) => ({ choice, reason: PINNED_REASON }));
    return { outcomes: kept, unusedChoices: allUnused, state: o.state, mergesDecided: [], undecidedMerge };
  };
  const w = new ScopeWalk(r, o, line);

  const orgResult = await walkOrg(w, accepted.get("org") ?? null, o.state.scopes.org ?? null, forkKeeps(o.choices, "org"));
  outcomes.org = orgResult.outcome;
  if (orgResult.kept !== null) scopes.org = orgResult.kept;

  if (orgResult.accepted === null) {
    for (const scope of accepted.keys()) {
      if (scope === "org") continue;
      const kept = o.state.scopes[scope] ?? null;
      outcomes[scope] = { kind: "cant-bridge", at: kept, reason: "the org scope this team is judged by could not be walked" };
      if (kept !== null) scopes[scope] = kept;
    }
    return settled(o.state.anchored);
  }

  const teamsAccepted = Object.keys((await r.orgState(orgResult.accepted.commit)).roles.teams).sort();
  const orgLinks = await r.links("org", w.order, o.tip);
  const orgByHash = new Map(orgLinks.map((l) => [l.hash, l]));
  const chain: Link[] = [];
  for (let l: Link | undefined = orgResult.accepted; l !== undefined; l = l.manifest.body.prev === null ? undefined : orgByHash.get(l.manifest.body.prev)) chain.unshift(l);
  const orgAt = async (pos: number): Promise<OrgState | null | Hold> => {
    const l = [...chain].reverse().find((c) => c.pos <= pos);
    if (l === undefined) return null;
    if (!(await r.filesMatch(l.commit, "org", l.manifest))) return new Hold("cant-bridge", "the org files where an accepted org link first appears do not match it");
    return r.orgState(l.commit);
  };
  /** The position of the newest accepted org link that added `team` back after a link without it; -1 when no such link is walked. */
  const addedAt = async (team: string): Promise<number> => {
    let pos = -1;
    for (let i = 1; i < chain.length; i++) {
      const had = Object.hasOwn((await r.orgState(chain[i - 1]!.commit)).roles.teams, team);
      const has = Object.hasOwn((await r.orgState(chain[i]!.commit)).roles.teams, team);
      if (has && !had) pos = chain[i]!.pos;
    }
    return pos;
  };
  /** The hash of the org link that added `team`: the newest walked re-add, else traced back from the first walked org link. */
  let before: ReturnType<typeof orgLinksBefore> | null = null;
  const generation = async (team: string, at: number): Promise<string | null> => {
    if (at !== -1) return chain.find((c) => c.pos === at)!.hash;
    before ??= orgLinksBefore(o.git, chain[0]!.commit);
    return teamGeneration(o.git, chain[0]!.commit, team, { links: await before, reads: { orgState: (c) => r.orgState(c), filesMatch: (c, m) => r.filesMatch(c, "org", m) } });
  };
  const orgInfo = { accepted: orgResult.outcome.kind === "accepted", lastPos: orgResult.accepted.pos, at: orgAt, addedAt, generation };

  for (const team of teamsAccepted) {
    const scope: ScopeId = `team:${team}`;
    // After a relocation, a team the starting org state already lists but this Mac holds no link for may be a re-created
    // team whose re-add is before the new start, so an old generation's first link could be replayed as its root. It holds,
    // and the walk returns the trust state unchanged, so every retry relocates against the same hashes and holds again until
    // the team is re-anchored.
    if (relocated && !accepted.has(scope) && (await addedAt(team)) === -1 && Object.hasOwn((await r.orgState(chain[0]!.commit)).roles.teams, team)) {
      outcomes[scope] = { kind: "cant-bridge", at: null, reason: "the scope's first link is before the history this Mac walks" };
      pinned = true;
      continue;
    }
    const res = await walkTeam(w, team, o.state.scopes[scope] ?? null, accepted.get(scope) ?? null, orgInfo, relocated, forkKeeps(o.choices, scope), teamsAccepted);
    outcomes[scope] = res.outcome;
    if (res.kept !== null) scopes[scope] = res.kept;
  }

  // An anchor for a team the accepted org state no longer lists, or that the org chain added back since (a new generation),
  // would otherwise be required in every relocation's tree.
  const current: [string, unknown][] = [];
  for (const [scope, a] of Object.entries(o.state.anchored)) {
    const team = scope.slice("team:".length);
    if (scope === "org" || (teamsAccepted.includes(team) && (await addedAt(team)) === -1)) current.push([scope, a]);
  }
  return settled(Object.fromEntries(current) as TrustState["anchored"]);
}
