import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { sameUser } from "../../../packages/rt-client/src/settings/active-team.ts";
import { roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { orgIsSigned } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import type { ExecResult, Probes } from "../../setup/probes.ts";
import { classifyOrgLink, MARKER_REL, orgLinkRefusal, orgStateFrom, parseKeyDirectoryStrict, promotedOwners, teamLinkRefusal, type KeyDirectory, type OrgState } from "./authority.ts";
import { forgeRefOf, listSigningKeys } from "./forge-keys.ts";
import { blob, lsTree, type Git } from "./git.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, serializeManifest } from "./manifest.ts";
import { scopeOf, scopesAt, type ScopeSnapshot } from "./scopes.ts";
import { signScope } from "./sign-scope.ts";
import { bareKey, type Signer } from "./sshsig.ts";
import { recordLocalSign, type TrustRecord } from "./trust-store.ts";
import type { AcceptedLink, FileEntry, LiveChecks, Manifest, OrgIdentity, ScopeId } from "./types.ts";

export type HeldScope = { scope: ScopeId; why: string };
export type CommitSignedResult = { commit: string | null; signed: ScopeId[]; held: HeldScope[]; record: TrustRecord | null };

export type CommitSignedInput = {
  git: Git;
  p: Probes;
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
  /** Replace HEAD with a signed copy of it: sign what HEAD changed against its parent. A held scope's content leaves the commit and stays staged. */
  amend?: boolean;
};

/** A git step failed; `result` is the step's own output, so a caller can report it as it did before signing existed. */
export class CommitFailedError extends Error {
  constructor(readonly step: string, readonly result: ExecResult) {
    super(`git ${step} failed (exit ${result.code})`);
  }
}

const NOTHING_TO_COMMIT = /nothing (added )?to commit|no changes added to commit/;

function scopeName(scope: ScopeId): string {
  return scope === "org" ? "the org's shared files" : `the ${scope.slice("team:".length)} team`;
}

function sameFiles(a: FileEntry[], b: FileEntry[]): boolean {
  return a.length === b.length && a.every((f, i) => f.path === b[i]!.path && f.mode === b[i]!.mode && f.sha256 === b[i]!.sha256);
}

function changedPaths(a: FileEntry[], b: FileEntry[]): string[] {
  const before = new Map(a.map((f) => [f.path, `${f.mode} ${f.sha256}`]));
  const after = new Map(b.map((f) => [f.path, `${f.mode} ${f.sha256}`]));
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p));
}

function outcomeHold(scope: ScopeId, kind: string): string {
  const name = scopeName(scope);
  if (kind === "tampered") return `${name} was changed outside mattstack, so changes wait until an owner's rt puts it back.`;
  if (kind === "stale-signer") return `The latest change to ${name} was signed by someone who no longer has access, so changes wait for rt team review.`;
  if (kind === "rewound") return `Changes to ${name} wait for an owner to restore it.`;
  return `rt can't check ${name} right now, so it will not sign on top of it.`;
}

async function readTexts(git: Git, treeish: string, paths: string[]): Promise<Map<string, string | null>> {
  const tree = new Map((await lsTree(git, treeish)).map((e) => [e.path, e]));
  const out = new Map<string, string | null>();
  for (const p of paths) {
    const e = tree.get(p);
    out.set(p, e === undefined || e.type !== "blob" ? null : new TextDecoder().decode(await blob(git, e.oid)));
  }
  return out;
}

async function orgStateAt(git: Git, treeish: string): Promise<OrgState> {
  const t = await readTexts(git, treeish, [ORG_STORE_REL, MARKER_REL, KEYS_REL]);
  return orgStateFrom({ store: t.get(ORG_STORE_REL)!, marker: t.get(MARKER_REL)!, keys: t.get(KEYS_REL)! });
}

async function manifestAt(git: Git, commit: string, scope: ScopeId): Promise<Manifest | null> {
  const text = (await readTexts(git, commit, [manifestPath(scope)])).get(manifestPath(scope));
  return text === null || text === undefined ? null : parseManifest(text);
}

/** Runs git in the clone; `index` points it at a scratch index so the real one is touched only once the commit exists. */
function runner(p: Probes, dir: string, index?: string) {
  return async (args: string[], input?: string): Promise<ExecResult> =>
    p.exec(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir, ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: index } }), ...(input === undefined ? {} : { input }) });
}

async function must(run: ReturnType<typeof runner>, step: string, args: string[], input?: string): Promise<string> {
  const r = await run(args, input);
  if (r.code !== 0) throw new CommitFailedError(step, r);
  return r.stdout;
}

function zList(out: string): string[] {
  return out.split("\0").filter((p) => p !== "");
}

async function plainCommit(o: CommitSignedInput, dir: string): Promise<CommitSignedResult> {
  const r = await o.p.exec(["git", "commit", "-q", "-m", o.message, ...(o.paths === undefined ? [] : ["--", ...o.paths])], { cwd: dir });
  if (r.code !== 0) {
    if (NOTHING_TO_COMMIT.test(`${r.stdout}\n${r.stderr}`)) return { commit: null, signed: [], held: [], record: o.record };
    throw new CommitFailedError("commit", r);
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
  const dir = (await o.git.run(["rev-parse", "--show-toplevel"])).stdout.trim();
  if (!orgIsSigned(o.org)) return plainCommit(o, dir);
  const gitDir = (await o.git.run(["rev-parse", "--absolute-git-dir"])).stdout.trim();
  const scratch = join(gitDir, `rt-sign-index-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    return await signedCommit(o, dir, gitDir, scratch);
  } finally {
    rmSync(scratch, { force: true });
  }
}

type Plan = { held: Map<ScopeId, string>; sign: ScopeId[]; staged: Map<string, string>; snaps: Map<ScopeId, ScopeSnapshot> };

async function signedCommit(o: CommitSignedInput, dir: string, gitDir: string, scratch: string): Promise<CommitSignedResult> {
  const real = runner(o.p, dir);
  const ix = runner(o.p, dir, scratch);
  const head = (await must(real, "rev-parse", ["rev-parse", "--verify", "HEAD"])).trim();
  // An amend signs what HEAD changed against its parent; the real index (other staged work) plays no part.
  const ref = o.amend ? (await must(real, "rev-parse", ["rev-parse", "--verify", `${head}^`])).trim() : head;
  if (o.amend) {
    await must(ix, "read-tree", ["read-tree", head]);
  } else if (o.paths !== undefined) {
    await must(ix, "read-tree", ["read-tree", head]);
    await must(ix, "add", ["add", "-A", "--", ...o.paths]);
  } else if (existsSync(join(gitDir, "index"))) {
    copyFileSync(join(gitDir, "index"), scratch);
  } else {
    await must(ix, "read-tree", ["read-tree", head]);
  }
  const plan = await planSigning(o, ix, ref);
  // Held paths are unstaged from the real index too, but only within `paths` when given, so other staged work stays staged.
  // After an amend the real index still holds the old HEAD's content for them, which now reads as staged.
  const heldPaths = plan.held.size === 0 || o.amend ? [] : await pathsOfScopes(o.git, real, head, [...plan.held.keys()], o.paths);
  const held = [...plan.held].map(([scope, why]) => ({ scope, why }));
  const tree = (await must(ix, "write-tree", ["write-tree"])).trim();
  const refTree = (await must(real, "rev-parse", ["rev-parse", `${ref}^{tree}`])).trim();
  if (plan.sign.length === 0 || tree === refTree) {
    if (heldPaths.length > 0) await real(["reset", "-q", "--", ...heldPaths]);
    // Nothing of an amended commit could be signed: it leaves history, and its content stays staged.
    if (o.amend) await must(real, "update-ref", ["update-ref", "-m", "rt signing: held the commit's content", "HEAD", ref, head]);
    return { commit: null, signed: [], held, record: o.record };
  }
  const commit = (await must(real, "commit-tree", ["commit-tree", tree, "-p", ref, "-m", o.message])).trim();
  await must(real, "update-ref", ["update-ref", "-m", `commit (rt signed): ${o.message.split("\n")[0]}`, "HEAD", commit, head]);
  for (const [path, text] of plan.staged) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const committed = o.amend ? [...plan.staged.keys()] : zList(await must(real, "diff", ["diff", "--name-only", "-z", "--no-renames", head, commit]));
  const resetPaths = [...new Set([...committed, ...heldPaths])];
  if (resetPaths.length > 0) await must(real, "reset", ["reset", "-q", "--", ...resetPaths]);
  let record = o.record!;
  for (const scope of plan.sign) {
    const m = await manifestAt(o.git, commit, scope);
    if (m === null) throw new Error(`the ${scope} manifest rt just signed is not readable at ${commit}`);
    record = await recordLocalSign({ git: o.git, record, scope, manifest: m, commit, head: commit });
  }
  return { commit, signed: plan.sign, held, record };
}

/** The staged paths, against HEAD, that fall in any of `scopes` under either side's teams. */
async function pathsOfScopes(git: Git, ix: ReturnType<typeof runner>, head: string, scopes: ScopeId[], pathspec?: string[]): Promise<string[]> {
  const diff = zList(await must(ix, "diff", ["diff", "--cached", "--name-only", "-z", "--no-renames", head, ...(pathspec === undefined ? [] : ["--", ...pathspec])]));
  const tree = (await must(ix, "write-tree", ["write-tree"])).trim();
  const teamsNow = await teamsOf(git, tree);
  const teamsHead = await teamsOf(git, head);
  return diff.filter((p) => scopes.includes(scopeOf(p, teamsNow)) || scopes.includes(scopeOf(p, teamsHead)));
}

async function teamsOf(git: Git, treeish: string): Promise<string[]> {
  return Object.keys((await orgStateAt(git, treeish)).roles.teams);
}

async function stageText(ix: ReturnType<typeof runner>, path: string, text: string): Promise<void> {
  const oid = (await must(ix, "hash-object", ["hash-object", "-w", "--stdin"], text)).trim();
  await must(ix, "update-index", ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`]);
}

function serializeKeys(keys: KeyDirectory): string {
  return `${JSON.stringify(keys, null, 2)}\n`;
}

function holdsRole(user: string, state: OrgState): boolean {
  const kind = roleOf(user, state.roles).kind;
  return kind !== "member" && kind !== "unknown";
}

/**
 * Decides, on the scratch index, which scopes sign and which hold, applying a role edit's key changes as it goes. Each
 * hold unstages that scope, which can change how the rest partitions, so it repeats until nothing more changes.
 */
async function planSigning(o: CommitSignedInput, ix: ReturnType<typeof runner>, head: string): Promise<Plan> {
  const held = new Map<ScopeId, string>();
  const staged = new Map<string, string>();
  const headSnaps = await scopesAt(o.git, head);
  const forgeKeys = o.live?.forgeKeys.bind(o.live) ?? defaultForgeKeys(o);
  for (let round = 0; ; round++) {
    if (round > 8) throw new Error("rt could not settle which scopes this commit signs");
    const tree = (await must(ix, "write-tree", ["write-tree"])).trim();
    const snaps = await scopesAt(o.git, tree);
    const changed = [...snaps.keys()].filter((s) => {
      const before = headSnaps.get(s);
      return before === undefined || !sameFiles(before.entries, snaps.get(s)!.entries);
    });
    const newHolds = new Map<ScopeId, string>();
    const resign = new Set<ScopeId>();
    let edited = false;
    const bases = new Map<ScopeId, AcceptedLink | null>();
    for (const scope of changed) {
      if (held.has(scope)) continue;
      const why = await baseHold(o, scope, headSnaps.get(scope) ?? null, head);
      if (why !== null) newHolds.set(scope, why);
      else bases.set(scope, o.record?.local[scope] ?? o.record?.state.scopes[scope] ?? null);
    }
    let judgeOrg: OrgState | null = null;
    const baseOrgLink = o.record?.local.org ?? o.record?.state.scopes.org ?? null;
    const prior = baseOrgLink === null ? null : await orgStateAt(o.git, baseOrgLink.commit);
    if (bases.has("org") && prior !== null && o.signer !== null) {
      let next = await orgStateAt(o.git, tree);
      const keysIn = parseKeyDirectoryStrict((await readTexts(o.git, tree, [KEYS_REL])).get(KEYS_REL) ?? null);
      let keys: KeyDirectory | null = keysIn === null ? null : { ...keysIn };
      let orgWhy: string | null = null;
      if (keys !== null) {
        for (const user of Object.keys(keys)) {
          if (holdsRole(user, prior) && !holdsRole(user, next)) delete keys[user];
        }
        for (const promoted of promotedOwners(prior.roles, next.roles)) {
          const listed = await forgeKeys(promoted);
          if (listed === "unknown") {
            orgWhy = `rt could not read ${promoted}'s signing keys from the forge, so it will not sign their promotion yet.`;
            break;
          }
          const onForge = new Set(listed.map(bareKey));
          for (const user of Object.keys(keys)) if (sameUser(user, promoted)) keys[user] = keys[user]!.filter((k) => onForge.has(bareKey(k)));
        }
        const text = serializeKeys(keys);
        if (orgWhy === null && JSON.stringify(keys) !== JSON.stringify(keysIn)) {
          await stageText(ix, KEYS_REL, text);
          staged.set(KEYS_REL, text);
          edited = true;
        }
      }
      if (orgWhy === null && !edited) {
        next = await orgStateAt(o.git, tree);
        const baseManifest = await manifestAt(o.git, baseOrgLink!.commit, "org");
        const kind = classifyOrgLink({ prior, next, signer: o.signer.username, changedPaths: changedPaths(baseManifest?.body.files ?? [], snaps.get("org")!.entries) });
        if (kind === "recovery") orgWhy = `${o.signer.username} is not an org admin or owner, so their rt cannot sign a change to the org's shared files.`;
        else orgWhy = orgLinkRefusal({ prior, next, signer: o.signer.username, kind }) ?? keyHold(o.signer, kind === "self-service" ? [prior, next] : [prior]);
        if (orgWhy === null) {
          judgeOrg = next;
          for (const user of Object.keys(prior.keys)) {
            if (!holdsRole(user, prior) || holdsRole(user, next)) continue;
            for (const [scope, link] of Object.entries({ ...o.record!.state.scopes, ...o.record!.local }) as [ScopeId, AcceptedLink][]) {
              const m = await manifestAt(o.git, link.commit, scope);
              if (m !== null && sameUser(m.body.signer.username, user) && snaps.has(scope)) resign.add(scope);
            }
          }
        }
      }
      if (orgWhy !== null) newHolds.set("org", orgWhy);
    }
    if (edited) continue;
    const teamJudge = judgeOrg ?? prior;
    const teamScopes = [...new Set([...bases.keys(), ...resign])].filter((s) => s !== "org" && !newHolds.has(s));
    for (const scope of teamScopes) {
      if (!bases.has(scope)) {
        const why = await baseHold(o, scope, headSnaps.get(scope) ?? null, head);
        if (why !== null) {
          resign.delete(scope);
          continue;
        }
      }
      const team = scope.slice("team:".length);
      const why = o.signer === null || teamJudge === null ? null : teamLinkRefusal({ org: teamJudge, team, signer: o.signer.username }) ?? keyHold(o.signer, [teamJudge]);
      if (why !== null) {
        if (bases.has(scope)) newHolds.set(scope, why);
        else resign.delete(scope);
      }
    }
    if (newHolds.size > 0) {
      for (const [s, w] of newHolds) held.set(s, w);
      const paths = await pathsOfScopes(o.git, ix, head, [...newHolds.keys()]);
      if (paths.length > 0) await must(ix, "reset", ["reset", "-q", head, "--", ...paths]);
      for (const path of [...staged.keys()]) if (newHolds.has(scopeOf(path, Object.keys((judgeOrg ?? prior)?.roles.teams ?? {})))) staged.delete(path);
      continue;
    }
    const sign = [...new Set([...bases.keys(), ...resign])].filter((s) => !held.has(s)).sort((a, b) => (a === "org" ? -1 : b === "org" ? 1 : a.localeCompare(b)));
    for (const scope of sign) {
      const base = o.record!.local[scope] ?? o.record!.state.scopes[scope] ?? null;
      const prev = base === null ? null : await manifestAt(o.git, base.commit, scope);
      const m = await signScope({ org: o.identity, branch: o.branch, scope, prev, entries: snaps.get(scope)!.entries, signer: o.signer! });
      const text = serializeManifest(m);
      await stageText(ix, manifestPath(scope), text);
      staged.set(manifestPath(scope), text);
    }
    return { held, sign, staged, snaps };
  }
}

/** Null when this Mac may sign `scope` on top of its latest link and HEAD holds exactly that link. */
async function baseHold(o: CommitSignedInput, scope: ScopeId, atHead: ScopeSnapshot | null, head: string): Promise<string | null> {
  if (o.signer === null) return "Only an owner's or admin's rt signs changes to shared files, so this change stays uncommitted.";
  if (o.record === null) return "This Mac is not anchored to the org yet, so it cannot sign changes. An org admin can re-anchor it.";
  const base = o.record.local[scope] ?? o.record.state.scopes[scope];
  const outcome = o.record.outcomes[scope];
  if (base === undefined) {
    // A team that the org state at HEAD does not list yet starts its chain in this commit.
    const listed = scope !== "org" && Object.hasOwn((await orgStateAt(o.git, head)).roles.teams, scope.slice("team:".length));
    if (scope === "org" || listed || outcome !== undefined || o.record.state.anchored[scope] !== undefined) return `This Mac has no accepted state for ${scopeName(scope)} to sign on top of.`;
    return null;
  }
  if (outcome === undefined || outcome.kind !== "accepted") return outcomeHold(scope, outcome?.kind ?? "unverifiable");
  const prev = await manifestAt(o.git, base.commit, scope);
  const atHeadHash = await manifestAt(o.git, head, scope);
  if (prev === null || manifestHash(prev) !== base.manifestHash || atHeadHash === null || manifestHash(atHeadHash) !== base.manifestHash || atHead === null || !sameFiles(prev.body.files, atHead.entries)) {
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

function defaultForgeKeys(o: CommitSignedInput): (username: string) => Promise<string[] | "unknown"> {
  return async (username) => {
    const ref = forgeRefOf(`https://${o.identity.host}/${o.identity.path}`, null);
    return ref === null ? "unknown" : listSigningKeys(o.p, ref, username);
  };
}
