import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { sameUser } from "../../../packages/rt-client/src/settings/active-team.ts";
import { roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { orgIsSigned } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import type { Probes } from "../../setup/probes.ts";
import { classifyOrgLink, MARKER_REL, orgLinkRefusal, orgStateFrom, parseKeyDirectoryStrict, promotedOwners, teamLinkRefusal, type KeyDirectory, type OrgState } from "./authority.ts";
import { forgeRefOf, listSigningKeys } from "./forge-keys.ts";
import { blobs, lsTree, type Git } from "./git.ts";
import { gitRunner, GitStepError, mustRun, zList, type GitRunner } from "./git-run.ts";
import { changedPaths, KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles, serializeManifest } from "./manifest.ts";
import { scopeOf, scopesAt, type ScopeSnapshot } from "./scopes.ts";
import { signScope } from "./sign-scope.ts";
import { bareKey, type Signer } from "./sshsig.ts";
import { recordLocalSign, type TrustRecord } from "./trust-store.ts";
import type { AcceptedLink, LiveChecks, Manifest, OrgIdentity, ScopeId } from "./types.ts";

export { GitStepError as CommitFailedError };

export type HeldScope = { scope: ScopeId; why: string };
export type CommitSignedResult = { commit: string | null; signed: ScopeId[]; held: HeldScope[]; record: TrustRecord | null };

export type CommitSignedInput = {
  git: Git;
  p: Probes;
  /** The clone's top folder when the caller already knows it; otherwise git is asked. */
  dir?: string;
  org: string;
  record: TrustRecord | null;
  signer: Signer | null;
  identity: OrgIdentity;
  branch: string;
  message: string;
  /** Commit only these paths' working-tree state, as `git commit -- <paths>` does; other staged changes stay staged. */
  paths?: string[];
  /** The forge's key list for a promotion's re-check; defaults to the forge's public listing. */
  live?: Pick<LiveChecks, "forgeKeys">;
  /**
   * Replace the commits after `onto` (default HEAD's parent) with one signed commit of HEAD's tree. A held scope's
   * content leaves the commit and, since the real index still holds it, reads as staged.
   */
  amend?: boolean;
  onto?: string;
  /**
   * Builds the commit's content from HEAD in the scratch index instead of taking the real index. The work tree follows
   * only for paths nobody has edited, so an uncommitted edit stays an uncommitted edit on top.
   */
  stage?: (ix: GitRunner, head: string) => Promise<void>;
  /** The link to chain on for a scope, in place of this Mac's latest one; it skips the "base not accepted" hold. For a revert or an owner's review only. */
  baseOverride?: Partial<Record<ScopeId, AcceptedLink>>;
  /** Scopes to sign even when their files did not change (an owner re-signing a stale signer's change). */
  force?: ScopeId[];
  /** An unsigned org's plain commit skips a gpg signature too (the daemon's unattended commits). */
  noGpgSign?: boolean;
};

const NOTHING_TO_COMMIT = /nothing (added )?to commit|no changes added to commit/;

export function scopeName(scope: ScopeId): string {
  return scope === "org" ? "the org's shared files" : `the ${scope.slice("team:".length)} team`;
}

function outcomeHold(scope: ScopeId, kind: string): string {
  const name = scopeName(scope);
  if (kind === "tampered") return `${name} was changed outside mattstack, so changes wait until an owner's rt puts it back.`;
  if (kind === "stale-signer") return `The latest change to ${name} was signed by someone who no longer has access, so changes wait for rt team review.`;
  if (kind === "rewound") return `Changes to ${name} wait for an owner to restore it.`;
  return `rt can't check ${name} right now, so it will not sign on top of it.`;
}

/** Lists only `paths`, never the whole tree, then reads their blobs in one batch. */
async function readTexts(git: Git, treeish: string, paths: string[]): Promise<Map<string, string | null>> {
  const listed = await git.run(["ls-tree", "-z", "--full-tree", treeish, "--", ...paths]);
  if (listed.code !== 0) throw new Error(`git ls-tree failed (exit ${listed.code})`);
  const found = new Map<string, string>();
  for (const row of listed.stdout.split("\0")) {
    const m = /^\d+ blob ([0-9a-f]{40,64})\t(.+)$/.exec(row);
    if (m !== null) found.set(m[2]!, m[1]!);
  }
  const wanted = paths.filter((p) => found.has(p));
  const bodies = await blobs(git, wanted.map((p) => found.get(p)!));
  const out = new Map<string, string | null>(paths.map((p) => [p, null]));
  wanted.forEach((p, i) => out.set(p, new TextDecoder().decode(bodies[i]!)));
  return out;
}

export async function orgStateAt(git: Git, treeish: string): Promise<OrgState> {
  const t = await readTexts(git, treeish, [ORG_STORE_REL, MARKER_REL, KEYS_REL]);
  return orgStateFrom({ store: t.get(ORG_STORE_REL)!, marker: t.get(MARKER_REL)!, keys: t.get(KEYS_REL)! });
}

export async function manifestAt(git: Git, commit: string, scope: ScopeId): Promise<Manifest | null> {
  const text = (await readTexts(git, commit, [manifestPath(scope)])).get(manifestPath(scope));
  return text === null || text === undefined ? null : parseManifest(text);
}

async function plainCommit(o: CommitSignedInput, dir: string): Promise<CommitSignedResult> {
  const r = await o.p.exec(["git", ...(o.noGpgSign ? ["-c", "commit.gpgsign=false"] : []), "commit", "-m", o.message, ...(o.paths === undefined ? [] : ["--", ...o.paths])], { cwd: dir });
  if (r.code !== 0) {
    if (NOTHING_TO_COMMIT.test(`${r.stdout}\n${r.stderr}`)) return { commit: null, signed: [], held: [], record: o.record };
    throw new GitStepError("commit", r);
  }
  const head = await o.p.exec(["git", "rev-parse", "HEAD"], { cwd: dir });
  return { commit: head.stdout.trim(), signed: [], held: [], record: o.record };
}

/**
 * The one way rt commits in an org clone. On an unsigned org it is a plain `git commit`. On a signed one it signs every
 * scope the commit changes against this Mac's latest link for it (its own unpushed link, else the accepted one), in the
 * same commit, and records each new link as local. A scope it cannot sign is held: its paths are unstaged and left
 * dirty, and the rest commits without it.
 */
export async function commitSigned(o: CommitSignedInput): Promise<CommitSignedResult> {
  const dir = o.dir ?? (await o.git.run(["rev-parse", "--show-toplevel"])).stdout.trim();
  if (!orgIsSigned(o.org)) return plainCommit(o, dir);
  const gitDir = (await o.git.run(["rev-parse", "--absolute-git-dir"])).stdout.trim();
  const scratch = join(gitDir, `rt-sign-index-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    return await signedCommit(o, dir, gitDir, scratch);
  } finally {
    rmSync(scratch, { force: true });
  }
}

/** `ref` is the commit the new one goes on and what changes are measured against: HEAD, or `onto` for an amend. */
type Ctx = { o: CommitSignedInput; ix: GitRunner; ref: string; refSnaps: Map<ScopeId, ScopeSnapshot>; forgeKeys: (user: string) => Promise<string[] | "unknown"> };
type Plan = { held: Map<ScopeId, string>; sign: ScopeId[]; staged: Map<string, string> };

async function signedCommit(o: CommitSignedInput, dir: string, gitDir: string, scratch: string): Promise<CommitSignedResult> {
  const real = gitRunner(o.p, dir);
  const ix = gitRunner(o.p, dir, scratch);
  const head = (await mustRun(real, ["rev-parse", "--verify", "HEAD"])).trim();
  const ref = o.amend ? (await mustRun(real, ["rev-parse", "--verify", `${o.onto ?? `${head}^`}^{commit}`])).trim() : head;
  if (o.amend || o.stage !== undefined) {
    await mustRun(ix, ["read-tree", head]);
    if (o.stage !== undefined) await o.stage(ix, head);
  } else if (o.paths !== undefined) {
    await mustRun(ix, ["read-tree", head]);
    // git add -A skips an untracked file named beside an exclude (git 2.54), so excludes are applied after, as resets.
    const excludes = o.paths.filter((p) => p.startsWith(":(exclude)") || p.startsWith(":!") || p.startsWith(":^"));
    const named = o.paths.filter((p) => !excludes.includes(p));
    if (named.length > 0) await mustRun(ix, ["add", "-A", "--", ...named]);
    const excluded = excludes.map((p) => p.replace(/^:(\(exclude\)|!|\^)/, ""));
    if (excluded.length > 0) await mustRun(ix, ["reset", "-q", head, "--", ...excluded]);
  } else if (existsSync(join(gitDir, "index"))) {
    copyFileSync(join(gitDir, "index"), scratch);
  } else {
    await mustRun(ix, ["read-tree", head]);
  }
  const plan = await planSigning({ o, ix, ref, refSnaps: await scopesAt(o.git, ref), forgeKeys: cachedForgeKeys(o) });
  // Held paths are unstaged from the real index too, but only within `paths` when given, so other staged work stays staged.
  const heldPaths = plan.held.size === 0 || o.amend || o.stage !== undefined ? [] : await pathsOfScopes(o.git, real, head, [...plan.held.keys()], o.paths);
  const held = [...plan.held].map(([scope, why]) => ({ scope, why }));
  const tree = (await mustRun(ix, ["write-tree"])).trim();
  const refTree = (await mustRun(real, ["rev-parse", `${ref}^{tree}`])).trim();
  if (plan.sign.length === 0 || tree === refTree) {
    if (heldPaths.length > 0) await real(["reset", "-q", "--", ...heldPaths]);
    if (o.amend && head !== ref) await mustRun(real, ["update-ref", "-m", "rt signing: held the commit's content", "HEAD", ref, head]);
    return { commit: null, signed: [], held, record: o.record };
  }
  const commit = (await mustRun(real, ["commit-tree", tree, "-p", ref, "-m", o.message])).trim();
  await mustRun(real, ["update-ref", "-m", `commit (rt signed): ${o.message.split("\n")[0]}`, "HEAD", commit, head]);
  if (o.stage !== undefined) {
    await followClean(real, dir, head, commit);
    return { commit, signed: plan.sign, held, record: await recordAll(o, plan.sign, commit) };
  }
  for (const [path, text] of plan.staged) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const committed = o.amend ? [...plan.staged.keys()] : zList(await mustRun(real, ["diff", "--name-only", "-z", "--no-renames", head, commit]));
  const resetPaths = [...new Set([...committed, ...heldPaths])];
  if (resetPaths.length > 0) await mustRun(real, ["reset", "-q", "--", ...resetPaths]);
  return { commit, signed: plan.sign, held, record: await recordAll(o, plan.sign, commit) };
}

async function recordAll(o: CommitSignedInput, scopes: ScopeId[], commit: string): Promise<TrustRecord> {
  let record = o.record!;
  for (const scope of scopes) {
    const m = await manifestAt(o.git, commit, scope);
    if (m === null) throw new Error(`the ${scope} manifest rt just signed is not readable at ${commit}`);
    record = await recordLocalSign({ git: o.git, record, scope, manifest: m, commit, head: commit });
  }
  return record;
}

/** Moves each path the commit changed to its new content where the work tree still matched the old HEAD; an edited or untracked path is left as it is. */
async function followClean(real: GitRunner, dir: string, before: string, after: string): Promise<void> {
  for (const path of zList(await mustRun(real, ["diff", "--name-only", "-z", "--no-renames", before, after]))) {
    const tracked = (await real(["cat-file", "-e", `${before}:${path}`])).code === 0;
    // Untouched means both the work tree and the index still hold the old HEAD's version.
    const indexClean = (await real(["diff", "--quiet", "--cached", before, "--", path])).code === 0;
    const untouched = tracked ? indexClean && (await real(["diff", "--quiet", before, "--", path])).code === 0 : !existsSync(join(dir, path));
    if (!untouched) {
      // An index entry the owner staged stays as it is: it is their change, on top of the new HEAD.
      if (indexClean) await mustRun(real, ["reset", "-q", "--", path]);
    } else if ((await real(["cat-file", "-e", `${after}:${path}`])).code === 0) {
      await mustRun(real, ["checkout", "-q", after, "--", path]);
    } else {
      await mustRun(real, ["rm", "-q", "--cached", "--ignore-unmatch", "--", path]);
      rmSync(join(dir, path), { force: true });
    }
  }
}

/** The staged paths, against `ref`, that fall in any of `scopes` under either side's teams. */
async function pathsOfScopes(git: Git, run: GitRunner, ref: string, scopes: ScopeId[], pathspec?: string[]): Promise<string[]> {
  const diff = zList(await mustRun(run, ["diff", "--cached", "--name-only", "-z", "--no-renames", ref, ...(pathspec === undefined ? [] : ["--", ...pathspec])]));
  if (diff.length === 0) return [];
  const tree = (await mustRun(run, ["write-tree"])).trim();
  const teamsNow = Object.keys((await orgStateAt(git, tree)).roles.teams);
  const teamsRef = Object.keys((await orgStateAt(git, ref)).roles.teams);
  return diff.filter((p) => scopes.includes(scopeOf(p, teamsNow)) || scopes.includes(scopeOf(p, teamsRef)));
}

async function stageText(ix: GitRunner, path: string, text: string): Promise<void> {
  const oid = (await mustRun(ix, ["hash-object", "-w", "--stdin"], text)).trim();
  await mustRun(ix, ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`]);
}

function holdsRole(user: string, state: OrgState): boolean {
  const kind = roleOf(user, state.roles).kind;
  return kind !== "member" && kind !== "unknown";
}

function baseLink(o: CommitSignedInput, scope: ScopeId): AcceptedLink | null {
  return o.baseOverride?.[scope] ?? o.record?.local[scope] ?? o.record?.state.scopes[scope] ?? null;
}

/**
 * Decides, on the scratch index, which scopes sign and which hold. A role edit's key changes are staged first; each hold
 * unstages its scope, which can change how the rest partitions, so it repeats until nothing more changes.
 */
async function planSigning(c: Ctx): Promise<Plan> {
  const held = new Map<ScopeId, string>();
  const staged = new Map<string, string>();
  const baseOrg = baseLink(c.o, "org");
  const prior = baseOrg === null ? null : await orgStateAt(c.o.git, baseOrg.commit);
  for (let round = 0; ; round++) {
    if (round > 8) throw new Error("rt could not settle which scopes this commit signs");
    const tree = (await mustRun(c.ix, ["write-tree"])).trim();
    const snaps = await scopesAt(c.o.git, tree);
    const holds = new Map<ScopeId, string>();
    const bases = new Set<ScopeId>();
    for (const scope of snaps.keys()) {
      const before = c.refSnaps.get(scope);
      const forced = c.o.force?.includes(scope) ?? false;
      if (held.has(scope) || (!forced && before !== undefined && sameFiles(before.entries, snaps.get(scope)!.entries))) continue;
      const why = await baseHold(c, scope);
      if (why !== null) holds.set(scope, why);
      else bases.add(scope);
    }
    let judge = prior;
    const resign = new Set<ScopeId>();
    if (bases.has("org")) {
      const edit = await roleKeyEdits(c, prior!, tree);
      if (edit.why !== null) {
        holds.set("org", edit.why);
      } else if (edit.keysText !== null) {
        await stageText(c.ix, KEYS_REL, edit.keysText);
        staged.set(KEYS_REL, edit.keysText);
        continue;
      } else {
        const org = await judgeOrgChange(c, prior!, tree, snaps.get("org")!);
        if (org.why !== null) holds.set("org", org.why);
        else {
          judge = org.next;
          for (const scope of await scopesSignedByDemoted(c, prior!, org.next)) if (snaps.has(scope) && scope !== "org") resign.add(scope);
        }
      }
    }
    for (const scope of resign) if (bases.has(scope) || held.has(scope) || holds.has(scope) || (await baseHold(c, scope)) !== null) resign.delete(scope);
    for (const scope of [...bases, ...resign]) {
      if (scope === "org" || holds.has(scope)) continue;
      const why = teamHold(c, judge, scope);
      if (why === null) continue;
      if (bases.has(scope)) holds.set(scope, why);
      else resign.delete(scope);
    }
    if (holds.size > 0) {
      for (const [s, w] of holds) held.set(s, w);
      const paths = await pathsOfScopes(c.o.git, c.ix, c.ref, [...holds.keys()]);
      if (paths.length > 0) await mustRun(c.ix, ["reset", "-q", c.ref, "--", ...paths]);
      if (holds.has("org")) staged.delete(KEYS_REL);
      continue;
    }
    const sign = [...new Set([...bases, ...resign])].sort((a, b) => (a === "org" ? -1 : b === "org" ? 1 : a.localeCompare(b)));
    for (const scope of sign) {
      const base = baseLink(c.o, scope);
      const prev = base === null ? null : await manifestAt(c.o.git, base.commit, scope);
      const m = await signScope({ org: c.o.identity, branch: c.o.branch, scope, prev, entries: snaps.get(scope)!.entries, signer: c.o.signer! });
      const text = serializeManifest(m);
      await stageText(c.ix, manifestPath(scope), text);
      staged.set(manifestPath(scope), text);
    }
    return { held, sign, staged };
  }
}

/**
 * The keys.json a role edit implies: a demoted or removed person's entry goes, and a newly promoted org owner keeps only
 * the keys the forge lists. Null text when nothing changes; a reason when the forge's list cannot be read.
 */
async function roleKeyEdits(c: Ctx, prior: OrgState, tree: string): Promise<{ keysText: string | null; why: string | null }> {
  const next = await orgStateAt(c.o.git, tree);
  const keysIn = parseKeyDirectoryStrict((await readTexts(c.o.git, tree, [KEYS_REL])).get(KEYS_REL) ?? null);
  if (keysIn === null) return { keysText: null, why: null };
  const keys: KeyDirectory = { ...keysIn };
  for (const user of Object.keys(keys)) if (holdsRole(user, prior) && !holdsRole(user, next)) delete keys[user];
  for (const promoted of promotedOwners(prior.roles, next.roles)) {
    const listed = await c.forgeKeys(promoted);
    if (listed === "unknown") return { keysText: null, why: `rt could not read ${promoted}'s signing keys from the forge, so it will not sign their promotion yet.` };
    const onForge = new Set(listed.map(bareKey));
    for (const user of Object.keys(keys)) if (sameUser(user, promoted)) keys[user] = keys[user]!.filter((k) => onForge.has(bareKey(k)));
  }
  return { keysText: JSON.stringify(keys) === JSON.stringify(keysIn) ? null : `${JSON.stringify(keys, null, 2)}\n`, why: null };
}

/** The walk's own rules for an org link, judged from this Mac's base org state. */
async function judgeOrgChange(c: Ctx, prior: OrgState, tree: string, snap: ScopeSnapshot): Promise<{ why: string; next?: undefined } | { why: null; next: OrgState }> {
  const signer = c.o.signer!;
  const next = await orgStateAt(c.o.git, tree);
  const baseManifest = await manifestAt(c.o.git, baseLink(c.o, "org")!.commit, "org");
  const kind = classifyOrgLink({ prior, next, signer: signer.username, changedPaths: changedPaths(baseManifest?.body.files ?? [], snap.entries) });
  if (kind === "recovery") return { why: `${signer.username} is not an org admin or owner, so their rt cannot sign a change to the org's shared files.` };
  const why = orgLinkRefusal({ prior, next, signer: signer.username, kind }) ?? keyHold(signer, kind === "self-service" ? [prior, next] : [prior]);
  return why === null ? { why: null, next } : { why };
}

/** Scopes whose latest link this Mac knows was signed by someone the edit takes every role from. */
async function scopesSignedByDemoted(c: Ctx, prior: OrgState, next: OrgState): Promise<ScopeId[]> {
  const demoted = Object.keys(prior.keys).filter((u) => holdsRole(u, prior) && !holdsRole(u, next));
  if (demoted.length === 0 || c.o.record === null) return [];
  const out: ScopeId[] = [];
  for (const [scope, link] of Object.entries({ ...c.o.record.state.scopes, ...c.o.record.local }) as [ScopeId, AcceptedLink][]) {
    const m = await manifestAt(c.o.git, link.commit, scope);
    if (m !== null && demoted.some((u) => sameUser(m.body.signer.username, u))) out.push(scope);
  }
  return out;
}

function teamHold(c: Ctx, judge: OrgState | null, scope: ScopeId): string | null {
  const signer = c.o.signer!;
  if (judge === null) return `This Mac holds no accepted org state to judge ${scopeName(scope)} by, so it will not sign it.`;
  return teamLinkRefusal({ org: judge, team: scope.slice("team:".length), signer: signer.username }) ?? keyHold(signer, [judge]);
}

/** Null when this Mac may sign `scope` on top of its latest link and `ref` holds exactly that link. */
async function baseHold(c: Ctx, scope: ScopeId): Promise<string | null> {
  const { o } = c;
  if (o.signer === null) return "Only an owner's or admin's rt signs changes to shared files, so this change stays uncommitted.";
  if (o.record === null) return "This Mac is not anchored to the org yet, so it cannot sign changes. An org admin can re-anchor it.";
  const base = baseLink(o, scope);
  const outcome = o.record.outcomes[scope];
  const override = o.baseOverride?.[scope];
  if (override !== undefined) {
    const prev = await manifestAt(o.git, override.commit, scope);
    return prev !== null && manifestHash(prev) === override.manifestHash ? null : `The link to put ${scopeName(scope)} back on is not readable, so rt will not sign it.`;
  }
  if (base === null) {
    // A team that the org state at `ref` does not list yet starts its chain in this commit.
    const listed = scope !== "org" && Object.hasOwn((await orgStateAt(o.git, c.ref)).roles.teams, scope.slice("team:".length));
    if (scope === "org" || listed || outcome !== undefined || o.record.state.anchored[scope] !== undefined) return `This Mac has no accepted state for ${scopeName(scope)} to sign on top of.`;
    return null;
  }
  if (outcome === undefined || outcome.kind !== "accepted") return outcomeHold(scope, outcome?.kind ?? "unverifiable");
  const prev = await manifestAt(o.git, base.commit, scope);
  const atRef = await manifestAt(o.git, c.ref, scope);
  const refSnap = c.refSnaps.get(scope);
  if (prev === null || manifestHash(prev) !== base.manifestHash || atRef === null || manifestHash(atRef) !== base.manifestHash || refSnap === undefined || !sameFiles(prev.body.files, refSnap.entries)) {
    return `This copy is not at the accepted state of ${scopeName(scope)}, so rt will not sign on top of it.`;
  }
  return null;
}

/** Null when one of `states` lists the signer's key under their name. */
function keyHold(signer: Signer, states: OrgState[]): string | null {
  const key = bareKey(signer.publicKey);
  for (const s of states) for (const [user, keys] of Object.entries(s.keys)) if (sameUser(user, signer.username) && keys.some((k) => bareKey(k) === key)) return null;
  return `This Mac's signing key is not in the org's key directory for ${signer.username}, so it cannot sign.`;
}

function cachedForgeKeys(o: CommitSignedInput): (username: string) => Promise<string[] | "unknown"> {
  const ask =
    o.live?.forgeKeys.bind(o.live) ??
    (async (username: string) => {
      const ref = forgeRefOf(`https://${o.identity.host}/${o.identity.path}`, null);
      return ref === null ? ("unknown" as const) : listSigningKeys(o.p, ref, username);
    });
  const seen = new Map<string, Promise<string[] | "unknown">>();
  return (username) => {
    const key = username.toLowerCase();
    if (!seen.has(key)) seen.set(key, ask(username));
    return seen.get(key)!;
  };
}
