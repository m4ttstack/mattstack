import { rolesFrom, sameUser, type OrgRoles } from "../../../packages/rt-client/src/settings/active-team.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { parseStoreTextStrict } from "../../../packages/rt-client/src/settings/stores.ts";
import { classifyOrgLink, orgLinkRefusal, parseKeyDirectory, promotedOwners, signerKeyFor, teamLinkRefusal, type KeyDirectory, type LinkKind, type OrgState } from "./authority.ts";
import { blob, blobs, isAncestor, lsTree, revList, type Git, type TreeEntry } from "./git.ts";
import { acceptedHashes, lineFrom, type Line } from "./line.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, signedBytes } from "./manifest.ts";
import { scopesAt, type ScopeSnapshot } from "./scopes.ts";
import { checkShape } from "./sign-scope.ts";
import { fingerprintOf, SignatureCheckUnavailable, verifySig } from "./sshsig.ts";
import type { Access, AcceptedLink, FileEntry, LiveChecks, Manifest, OrgIdentity, Outcome, ScopeId, Tri, TrustState } from "./types.ts";

/** An org owner's pick through `rt team adopt`: the commit whose side wins a fork or an undecided merge. */
export type Choice = { scope: ScopeId; kind: "fork" | "merge"; keep: string };

export type WalkInput = { git: Git; identity: OrgIdentity; branch: string; state: TrustState; tip: string; live: LiveChecks; choices?: Choice[] };
export type WalkResult = { outcomes: Partial<Record<ScopeId, Outcome>>; state: TrustState; mergesDecided: string[] };

const MARKER_REL = "mattstack/mattstack.jsonc";

/** A manifest at its first occurrence in counting order; byte-equal blobs share an oid, so a re-committed link is the same link. */
type Link = { oid: string; manifest: Manifest; hash: string; commit: string; pos: number };

type Held = Exclude<Outcome, { kind: "accepted" } | { kind: "rewound" }>["kind"];

/** A hold decided while judging a candidate. */
class Hold {
  constructor(readonly kind: Held, readonly reason: string) {}
}

type Verdict = { ok: true; key: string } | { ok: false } | Hold;

function asAccepted(l: Link): AcceptedLink {
  return { manifestHash: l.hash, seq: l.manifest.body.seq, commit: l.commit };
}

function heldOutcome(kind: Held, at: AcceptedLink | null, reason: string, tip: string): Outcome {
  switch (kind) {
    case "unverifiable":
      return { kind, at };
    case "waiting":
      return { kind, at };
    case "stale-signer":
      return { kind, at, tip };
    case "tampered":
      return { kind, at, reason };
    case "cant-bridge":
      return { kind, at, reason };
  }
}

function changedPaths(a: FileEntry[], b: FileEntry[]): string[] {
  const key = (f: FileEntry) => `${f.mode} ${f.sha256}`;
  const before = new Map(a.map((f) => [f.path, key(f)]));
  const after = new Map(b.map((f) => [f.path, key(f)]));
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)).sort();
}

function sameFiles(a: FileEntry[], b: FileEntry[]): boolean {
  return changedPaths(a, b).length === 0;
}

function entryOf(keys: KeyDirectory, user: string): string[] {
  return Object.entries(keys).filter(([u]) => sameUser(u, user)).flatMap(([, list]) => list);
}

const EMPTY_ROLES: OrgRoles = { owners: [], admins: [], teams: {} };

/** Reads git objects once per walk. */
class Reader {
  private trees = new Map<string, Promise<TreeEntry[]>>();
  private snaps = new Map<string, Promise<Map<ScopeId, ScopeSnapshot>>>();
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
    return e === undefined ? null : new TextDecoder().decode(await blob(this.git, e.oid));
  }

  snapshot(commit: string, teams?: string[]): Promise<Map<ScopeId, ScopeSnapshot>> {
    const k = `${commit} ${teams?.join(",") ?? "*"}`;
    if (!this.snaps.has(k)) this.snaps.set(k, scopesAt(this.git, commit, teams));
    return this.snaps.get(k)!;
  }

  orgState(commit: string): Promise<OrgState> {
    if (!this.states.has(commit)) {
      this.states.set(commit, (async () => {
        const storeText = await this.text(commit, ORG_STORE_REL);
        const store = storeText === null ? null : parseStoreTextStrict(ORG_STORE_REL, storeText);
        const marker = await this.text(commit, MARKER_REL);
        const layout = marker === null ? null : parseStoreTextStrict(MARKER_REL, marker)?.global.layout;
        return { roles: store === null ? EMPTY_ROLES : rolesFrom(store), keys: parseKeyDirectory(await this.text(commit, KEYS_REL)), storeText, layout: typeof layout === "number" ? layout : 0 };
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

  async keyFor(keys: string[], fingerprint: string): Promise<string | null> {
    for (const k of keys) if ((await this.fingerprint(k)) === fingerprint) return k;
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
    const asked = new Set([order[0], ...(await revList(this.git, ["--full-history", tip, "--", path])).map((r) => r.sha), ...(await revList(this.git, ["--merges", tip])).map((r) => r.sha)]);
    const commits = order.filter((c) => asked.has(c) && counted.has(c));
    if (commits.length === 0) return [];
    const r = await this.git.bytes(["cat-file", "--batch-check"], `${commits.map((c) => `${c}:${path}`).join("\n")}\n`);
    if (r.code !== 0) throw new Error(`git cat-file --batch-check failed (exit ${r.code})`);
    const lines = new TextDecoder().decode(r.stdout).split("\n").filter((l) => l !== "");
    if (lines.length !== commits.length) throw new Error("git cat-file --batch-check returned a short answer");
    const firsts: { oid: string; commit: string }[] = [];
    const seen = new Set<string>();
    lines.forEach((l, i) => {
      if (!/^[0-9a-f]{40,64} blob \d+$/.test(l)) return;
      const oid = l.split(" ")[0]!;
      if (!seen.has(oid)) {
        seen.add(oid);
        firsts.push({ oid, commit: commits[i]! });
      }
    });
    const pos = new Map(order.map((c, i) => [c, i]));
    const contents = await blobs(this.git, firsts.map((f) => f.oid));
    const out: Link[] = [];
    firsts.forEach((f, i) => {
      const manifest = parseManifest(new TextDecoder().decode(contents[i]!));
      if (manifest !== null) out.push({ oid: f.oid, manifest, hash: manifestHash(manifest), commit: f.commit, pos: pos.get(f.commit)! });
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

  /** Whether a later link with this one as prev is signed by a key the directory listed before it, or by the same person with a key the forge lists now. */
  private async vouched(link: Link, all: Link[], prior: KeyDirectory): Promise<boolean | Hold> {
    let unread: Hold | null = null;
    for (const next of all.filter((l) => l.manifest.body.prev === link.hash && l.pos > link.pos)) {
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

  /** Judges an org link against the org state accepted at `prior`. */
  async judgeOrg(cand: Link, prev: Link, all: Link[], tipOid: string | null): Promise<Verdict> {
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
        for (const k of entryOf(nextState.keys, promoted)) answers.push(await this.o.live.keyListed(promoted, k));
      }
      const hold = await reduceLive(answers, { atTip: cand.oid === tipOid, vouched: () => this.vouched(cand, all, prior.keys) });
      return hold ?? ({ ok: true, key } as Verdict);
    });
  }

  async judgeTeam(cand: Link, prev: Link | null, team: string, orgAt: (pos: number) => Promise<OrgState | null>): Promise<Verdict> {
    const snap = (await this.r.snapshot(cand.commit, [team])).get(`team:${team}`)!;
    if (checkShape({ manifest: cand.manifest, snapshot: snap, org: this.o.identity, branch: this.o.branch, scope: `team:${team}`, previous: prev?.manifest ?? null }) !== null) return { ok: false };
    const org = await orgAt(cand.pos);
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

  /** The tip must hold the last accepted link and its files; a link first accepted in this walk also passes the tip's live check. */
  async tipCheck(scope: ScopeId, current: Link, key: string | null, fresh: boolean, teams: string[]): Promise<Hold | null> {
    const snap = (await this.r.snapshot(this.o.tip, teams)).get(scope);
    const tipOid = (await this.r.tree(this.o.tip)).find((e) => e.path === manifestPath(scope) && e.type === "blob")?.oid ?? null;
    if (tipOid !== current.oid) return new Hold("tampered", tipOid === null ? "the manifest is missing at the tip" : "the manifest at the tip is not the newest valid link");
    if (snap === undefined || snap.violations.length > 0 || !sameFiles(current.manifest.body.files, snap.entries)) return new Hold("tampered", "the files at the tip do not match the manifest");
    if (!fresh || key === null) return null;
    return this.guarded(async () => {
      const signer = current.manifest.body.signer.username;
      const listed = await this.o.live.keyListed(signer, key);
      const push = await this.o.live.pushAccess(signer);
      if (listed === "unknown" || push === "unknown") return new Hold("unverifiable", "the tip signer's access could not be checked");
      if (listed === "no" || push === "no") return new Hold("stale-signer", `${signer} no longer has access`);
      return null;
    }).then((h) => (h instanceof Hold ? h : null));
  }
}

function pickFirst(cands: Link[], choice: Choice | undefined): Link[] {
  if (choice?.kind !== "fork") return cands;
  return [...cands.filter((c) => c.commit === choice.keep), ...cands.filter((c) => c.commit !== choice.keep)];
}

type ScopeResult = { outcome: Outcome; accepted: Link | null };

async function walkOrg(w: ScopeWalk, start: { hash: string } | null, tipOid: string | null, choice: Choice | undefined): Promise<ScopeResult> {
  const teamsOf = async (l: Link) => Object.keys((await w.r.orgState(l.commit)).roles.teams).sort();
  const all = await w.r.links("org", w.order, w.o.tip);
  const byHash = new Map(all.map((l) => [l.hash, l]));
  if (start === null) return { outcome: { kind: "cant-bridge", at: null, reason: "this Mac has no accepted org state to start from" }, accepted: null };
  let current = byHash.get(start.hash);
  if (current === undefined) return { outcome: { kind: "cant-bridge", at: null, reason: "the accepted org link is not in the history this Mac walks" }, accepted: null };
  let lastAcceptedBeforeCurrent: Link | null = null;
  let key: string | null = null;
  let fresh = false;
  for (;;) {
    const cur = current;
    const cands = pickFirst(all.filter((l) => l.manifest.body.prev === cur.hash && l.pos > cur.pos), choice);
    let next: Link | null = null;
    for (const cand of cands) {
      const v = await w.judgeOrg(cand, cur, all, tipOid);
      if (v instanceof Hold) return { outcome: heldOutcome(v.kind, asAccepted(cur), v.reason, w.o.tip), accepted: cur };
      if (v.ok) {
        next = cand;
        key = v.key;
        break;
      }
    }
    if (next === null) break;
    lastAcceptedBeforeCurrent = cur;
    current = next;
    fresh = true;
  }
  if (w.line.undecided !== null) {
    const changed = await w.tipCheck("org", current, null, false, await teamsOf(current));
    if (changed !== null) return { outcome: { kind: "cant-bridge", at: asAccepted(current), reason: "a merge after the walk mark could not be decided" }, accepted: current };
  }
  const hold = await w.tipCheck("org", current, key, fresh, await teamsOf(current));
  if (hold !== null) {
    const at = hold.kind === "tampered" ? current : (lastAcceptedBeforeCurrent ?? current);
    return { outcome: heldOutcome(hold.kind, asAccepted(at), hold.reason, w.o.tip), accepted: at };
  }
  return { outcome: { kind: "accepted", link: asAccepted(current) }, accepted: current };
}

async function walkTeam(
  w: ScopeWalk,
  team: string,
  start: { hash: string } | null,
  org: { accepted: boolean; lastPos: number; at: (pos: number) => Promise<OrgState | null> },
  relocated: boolean,
  choice: Choice | undefined,
  teamsAtTip: string[],
): Promise<ScopeResult> {
  const scope: ScopeId = `team:${team}`;
  const all = await w.r.links(scope, w.order, w.o.tip);
  const byHash = new Map(all.map((l) => [l.hash, l]));
  let current: Link | null = null;
  if (start !== null) {
    current = byHash.get(start.hash) ?? null;
    if (current === null) return { outcome: { kind: "cant-bridge", at: null, reason: "the accepted link is not in the history this Mac walks" }, accepted: null };
  }
  const startedAt = current;
  let prevAccepted: Link | null = null;
  let key: string | null = null;
  for (;;) {
    const cur = current;
    const cands = pickFirst(all.filter((l) => (cur === null ? l.manifest.body.seq === 1 && l.manifest.body.prev === null : l.manifest.body.prev === cur.hash && l.pos > cur.pos)), choice);
    let next: Link | null = null;
    for (const cand of cands) {
      if (!org.accepted && cand.pos > org.lastPos) return { outcome: { kind: "waiting", at: cur === null ? null : asAccepted(cur) }, accepted: cur };
      const v = await w.judgeTeam(cand, cur, team, org.at);
      if (v instanceof Hold) return { outcome: heldOutcome(v.kind, cur === null ? null : asAccepted(cur), v.reason, w.o.tip), accepted: cur };
      if (v.ok) {
        next = cand;
        key = v.key;
        break;
      }
    }
    if (next === null) break;
    prevAccepted = cur;
    current = next;
  }
  if (current === null) {
    return relocated
      ? { outcome: { kind: "cant-bridge", at: null, reason: "the scope's first link is before the moved walk mark" }, accepted: null }
      : { outcome: { kind: "tampered", at: null, reason: "no valid first link" }, accepted: null };
  }
  if (w.line.undecided !== null) {
    const changed = await w.tipCheck(scope, current, null, false, teamsAtTip);
    if (changed !== null) return { outcome: { kind: "cant-bridge", at: asAccepted(current), reason: "a merge after the walk mark could not be decided" }, accepted: current };
  }
  const hold = await w.tipCheck(scope, current, key, current !== startedAt, teamsAtTip);
  if (hold !== null) {
    const at = hold.kind === "tampered" ? current : (current !== startedAt ? prevAccepted : current);
    return { outcome: heldOutcome(hold.kind, at === null ? null : asAccepted(at), hold.reason, w.o.tip), accepted: at };
  }
  return { outcome: { kind: "accepted", link: asAccepted(current) }, accepted: current };
}

export async function walk(o: WalkInput): Promise<WalkResult> {
  const r = new Reader(o.git);
  const accepted = acceptedHashes(o.state);
  const acceptedAt = async (commit: string) => {
    for (const [scope, hash] of accepted) {
      const text = await r.text(commit, manifestPath(scope));
      const m = text === null ? null : parseManifest(text);
      if (m === null || manifestHash(m) !== hash) return false;
    }
    return true;
  };
  const line = await lineFrom(o.git, o.state, o.tip, { acceptedAt, wasTip: (c, s) => o.live.wasTip(c, s) });
  if (line.kind === "rewound") {
    const outcomes: Partial<Record<ScopeId, Outcome>> = {};
    for (const scope of accepted.keys()) outcomes[scope] = { kind: "rewound" };
    return { outcomes, state: o.state, mergesDecided: [] };
  }
  const lineFor = async (scope: ScopeId): Promise<Extract<Line, { kind: "line" }>> => {
    const choice = o.choices?.find((c) => c.scope === scope && c.kind === "merge");
    if (choice === undefined || line.undecided === null) return line;
    const alt = await lineFrom(o.git, o.state, o.tip, { acceptedAt, wasTip: async (c) => (c === choice.keep || (await isAncestor(o.git, choice.keep, c)) ? "yes" : "no") });
    return alt.kind === "line" ? alt : line;
  };
  const relocated = line.start !== o.state.start;
  const outcomes: Partial<Record<ScopeId, Outcome>> = {};
  const scopes: TrustState["scopes"] = {};

  const orgLine = await lineFor("org");
  const ow = new ScopeWalk(r, o, orgLine);
  const tipTree = await r.tree(o.tip);
  const tipOrgOid = tipTree.find((e) => e.path === manifestPath("org") && e.type === "blob")?.oid ?? null;
  let teamsAccepted: string[] = [];
  const orgStart = accepted.has("org") ? { hash: accepted.get("org")! } : null;
  const orgResult = await walkOrg(ow, orgStart, tipOrgOid, o.choices?.find((c) => c.scope === "org" && c.kind === "fork"));
  if (orgResult.accepted !== null) teamsAccepted = Object.keys((await r.orgState(orgResult.accepted.commit)).roles.teams).sort();
  outcomes.org = orgResult.outcome;
  if (orgResult.accepted !== null) scopes.org = asAccepted(orgResult.accepted);

  const orgLinks = await r.links("org", ow.order, o.tip);
  const orgByHash = new Map(orgLinks.map((l) => [l.hash, l]));
  const chain: Link[] = [];
  for (let l: Link | undefined = orgResult.accepted ?? undefined; l !== undefined; l = l.manifest.body.prev === null ? undefined : orgByHash.get(l.manifest.body.prev)) chain.unshift(l);
  const orgAt = async (pos: number): Promise<OrgState | null> => {
    const l = [...chain].reverse().find((c) => c.pos <= pos);
    return l === undefined ? null : r.orgState(l.commit);
  };
  const orgInfo = { accepted: orgResult.outcome.kind === "accepted", lastPos: orgResult.accepted?.pos ?? -1, at: orgAt };

  if (orgResult.accepted === null) {
    for (const scope of accepted.keys()) {
      if (scope !== "org") outcomes[scope] = { kind: "cant-bridge", at: o.state.scopes[scope] ?? null, reason: "the org scope this team is judged by could not be walked" };
      if (scope !== "org" && o.state.scopes[scope]) scopes[scope] = o.state.scopes[scope];
    }
  }

  for (const team of teamsAccepted) {
    const scope: ScopeId = `team:${team}`;
    const tw = new ScopeWalk(r, o, await lineFor(scope));
    const res = await walkTeam(tw, team, accepted.has(scope) ? { hash: accepted.get(scope)! } : null, orgInfo, relocated, o.choices?.find((c) => c.scope === scope && c.kind === "fork"), teamsAccepted);
    outcomes[scope] = res.outcome;
    if (res.accepted !== null) scopes[scope] = asAccepted(res.accepted);
  }

  return {
    outcomes,
    state: {
      start: line.start,
      mark: line.nextMark,
      foreign: [...new Set([...(relocated ? [] : o.state.foreign), ...line.foreign])],
      scopes,
      anchored: o.state.anchored,
    },
    mergesDecided: line.mergesDecided,
  };
}
