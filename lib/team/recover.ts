/**
 * `rt team recover`: a forge repo admin re-roots an org whose owners and admins have all gone. It runs from a clone with
 * no trust record (the spec's case: an IT admin who never joined) as well as from an anchored one.
 *
 * The prior owners and admins whose loss of access it checks are never read from one unauthenticated manifest: with a
 * trust record they are the roles of the org state this Mac accepted (and of a newest org change it holds as signed by
 * someone who lost access, which the recovery then chains on); without one they are every owner and admin any
 * roles block in the tip's history ever named, so a forged newer manifest can add names but never hide a real owner.
 */

import { applyEdits, modify } from "jsonc-parser";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import type { OrgRoles } from "../../packages/rt-client/src/settings/active-team.ts";
import { UserActionableError } from "../errors.ts";
import { childEnv, runCapture } from "../subprocess.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles, serializeManifest, signedBytes } from "./signing/manifest.ts";
import { orgStateAt } from "./signing/org-state.ts";
import { orgLinksBefore, teamGeneration } from "./signing/generation.ts";
import { teamLinkRefusal, type OrgState } from "./signing/authority.ts";
import { isAncestor, revList, type Git } from "./signing/git.ts";
import { scopesAt, type ScopeSnapshot } from "./signing/scopes.ts";
import { signScope } from "./signing/sign-scope.ts";
import { commitSignedState, dropSignedState, dropSignedStateIfUnchanged, forgetSignedOrigin, recordSignedOrigin } from "./signing/sign-all.ts";
import { bootstrappedPath, trustOrgDir } from "../../packages/rt-client/src/settings/trust-paths.ts";
import { bareKey, fingerprintOf, verifySig, type Signer } from "./signing/sshsig.ts";
import { applyWalk, loadTrustRecord, StaleWalkError, writeFileDurably, type TrustRecord } from "./signing/trust-store.ts";
import { walk, type WalkResult } from "./signing/walk.ts";
import type { LiveChecks, Manifest, OrgIdentity, ScopeId } from "./signing/types.ts";

const JSONC_EDIT = { formattingOptions: { insertSpaces: true, tabSize: 2 } };

export type RecoverInput = {
  git: Git;
  dir: string;
  org: string;
  branch: string;
  identity: OrgIdentity;
  /** The forge username running it; its key signs the recovery link. */
  caller: string;
  owners: string[];
  live: LiveChecks;
  signer: Signer;
  /** Pushes `commit`, the recovery, to `branch`, never whatever HEAD reads by then. */
  push?: (dir: string, branch: string, commit: string) => Promise<void>;
  /** Origin's tip of `branch`, fetched now; null when it cannot be read. */
  originTip?: (dir: string, branch: string) => Promise<string | null>;
  /** Asked once every check passed and before anything is written; false changes nothing. */
  confirm?: (review: RecoverReview) => Promise<boolean>;
};

/** What a recovery is about to do: who becomes owner, whose loss of access it checked, and the team owners it keeps. */
export type RecoverReview = { owners: string[]; priorRoleHolders: string[]; teams: OrgRoles["teams"]; droppedKeys: string[] };

/** `teams`: the team owners the recovery carried over from the org's newest signed state. */
export type RecoverResult = { commit: string; record: TrustRecord; priorRoleHolders: string[]; teams: OrgRoles["teams"]; droppedKeys: string[] };

function refuse(code: string, title: string, why?: string, next?: string): never {
  throw new UserActionableError(code, title, {}, { ...(why === undefined ? {} : { why }), ...(next === undefined ? {} : { next }) });
}

const roleHolders = (roles: OrgRoles): string[] => [...roles.owners, ...roles.admins];

/** The org link this Mac holds as signed by someone who lost access, the newest one its walk found valid; null otherwise. */
function heldTipLink(record: TrustRecord | null): { manifestHash: string; commit: string } | null {
  const outcome = record?.outcomes.org;
  return outcome?.kind === "stale-signer" && outcome.link !== undefined ? outcome.link : null;
}

/** Who held a role before: the accepted roles with a record, else every owner and admin the tip's history ever named. */
export async function priorRoleHolders(git: Git, org: string, branch: string, tip: string): Promise<string[]> {
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(org, branch);
  } catch {
    record = null;
  }
  const accepted = record?.state.scopes.org;
  const names = new Map<string, string>();
  const add = (list: string[]) => {
    for (const u of list) if (!names.has(u.toLowerCase())) names.set(u.toLowerCase(), u);
  };
  if (accepted !== undefined) {
    add(roleHolders((await orgStateAt(git, accepted.commit)).roles));
    // A held newest change by someone who left is what a recovery chains on, and what checking Macs judge it against.
    const held = heldTipLink(record);
    if (held !== null) add(roleHolders((await orgStateAt(git, held.commit)).roles));
  } else {
    for (const { sha } of await revList(git, ["--full-history", tip, "--", ORG_STORE_REL])) add(roleHolders((await orgStateAt(git, sha)).roles));
  }
  return [...names.values()].sort();
}

async function gitPush(dir: string, branch: string, commit: string): Promise<void> {
  const r = await runCapture(["git", "-C", dir, "push", "-q", "origin", `${commit}:refs/heads/${branch}`], { env: { ...childEnv(), GIT_TERMINAL_PROMPT: "0" }, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `git push failed (exit ${r.exitCode})`);
}

/** Whether `m` verifies under one of its signer's keys in `keys`, the key directory of the org state that vouches for it. */
async function verifiesWith(m: Manifest, keys: OrgState["keys"]): Promise<boolean> {
  const signerKeys = Object.entries(keys).filter(([u]) => u.toLowerCase() === m.body.signer.username.toLowerCase()).flatMap(([, k]) => k);
  for (const k of signerKeys) {
    if ((await fingerprintOf(k).catch(() => null)) === m.body.signer.fingerprint && (await verifySig(signedBytes(m.body), m.sig, m.body.signer.username, bareKey(k)).catch(() => false))) return true;
  }
  return false;
}

/**
 * Why a team scope is not one `org` vouches for, or null: its files are its manifest's, the manifest is for this org,
 * branch and scope, its signer may sign the team in `org`, and it verifies against `org`'s key directory.
 */
async function teamUnvouched(git: Git, o: { scope: ScopeId; snap: ScopeSnapshot; org: OrgState; identity: OrgIdentity; branch: string; generation: string | null }): Promise<string | null> {
  const { scope, snap, org } = o;
  if (snap.violations.length > 0) return snap.violations[0]!;
  if (snap.manifestOid === null) return "it has no manifest";
  const shown = await git.run(["cat-file", "blob", snap.manifestOid]);
  const m = shown.code === 0 ? parseManifest(shown.stdout) : null;
  if (m === null) return "its manifest cannot be read";
  if (m.body.scope !== scope || m.body.branch !== o.branch || m.body.org.host !== o.identity.host || m.body.org.path !== o.identity.path) return "its manifest is for another org, branch or scope";
  if (!sameFiles(m.body.files, snap.entries)) return "its files are not the ones its manifest lists";
  // A retired generation's manifest, replayed, must never be recorded for the team that was added back.
  if (o.generation === null) return "rt could not trace which generation of the team is current";
  if (m.body.generation !== o.generation) return "its manifest is from a generation of the team that was retired";
  const refusal = teamLinkRefusal({ org, team: scope.slice("team:".length), signer: m.body.signer.username });
  if (refusal !== null) return refusal;
  if (!(await verifiesWith(m, org.keys))) return "its manifest does not verify against the org's key directory";
  return null;
}

/** The newest commit before `tip` that changed the team's folder and where the team is one `org` vouches for. */
async function lastVouched(git: Git, tip: string, scope: ScopeId, org: OrgState, identity: OrgIdentity, branch: string, generation: string | null): Promise<string | null> {
  const folder = `mattstack/teams/${scope.slice("team:".length)}`;
  for (const { sha } of (await revList(git, [tip, "--", folder])).slice(0, 200)) {
    const snap = (await scopesAt(git, sha, Object.keys(org.roles.teams))).get(scope);
    if (snap !== undefined && (await teamUnvouched(git, { scope, snap, org, identity, branch, generation })) === null) return sha;
  }
  return null;
}

/**
 * With no trust record, the tip's own signed state is the only anchor, so it must be the newest one its history holds: a
 * later link chained on the tip's org link, or on any team's link, means an older state was put back over it (a member
 * replaying a removed owner's roles, keys and team). Refuses, naming nothing to sign.
 */
async function assertNotReplayed(o: RecoverInput, tip: string, prev: Manifest, atTip: OrgState): Promise<void> {
  const replayed = (scope: string) => refuse("recover-replayed", `The ${scope} state at the tip is older than one its history holds`, "Someone may have put back an earlier signed state over a later one. Put the later state back, then run this again.");
  const tipOrg = manifestHash(prev);
  for (const link of (await orgLinksBefore(o.git, tip)).values()) if (link.manifest.body.prev === tipOrg) replayed("org");
  for (const team of Object.keys(atTip.roles.teams)) {
    const scope: ScopeId = `team:${team}`;
    const shown = await o.git.run(["show", `${tip}:${manifestPath(scope)}`]);
    const at = shown.code === 0 ? parseManifest(shown.stdout) : null;
    if (at === null) continue;
    const hash = manifestHash(at);
    for (const { sha } of await revList(o.git, ["--full-history", tip, "--", manifestPath(scope)])) {
      const r = await o.git.run(["show", `${sha}:${manifestPath(scope)}`]);
      const m = r.code === 0 ? parseManifest(r.stdout) : null;
      if (m !== null && m.body.prev === hash) replayed(`${team} team's`);
    }
  }
}

/**
 * With no trust record nothing has checked the team scopes, and the recovery carries them to every member it re-anchors,
 * so each must be one the tip's org state vouches for. Refuses, naming the commit to put the first failing team back to.
 */
async function assertTeamsVouched(o: RecoverInput, tip: string, atTip: OrgState): Promise<void> {
  const failing: { scope: ScopeId; why: string }[] = [];
  const links = await orgLinksBefore(o.git, tip);
  const generations = new Map<ScopeId, string | null>();
  for (const [scope, snap] of await scopesAt(o.git, tip, Object.keys(atTip.roles.teams))) {
    if (scope === "org") continue;
    const generation = await teamGeneration(o.git, tip, scope.slice("team:".length), { links });
    generations.set(scope, generation);
    const why = await teamUnvouched(o.git, { scope, snap, org: atTip, identity: o.identity, branch: o.branch, generation });
    if (why !== null) failing.push({ scope, why });
  }
  const first = failing[0];
  if (first === undefined) return;
  const back = await lastVouched(o.git, tip, first.scope, atTip, o.identity, o.branch, generations.get(first.scope) ?? null);
  const folder = `mattstack/teams/${first.scope.slice("team:".length)}`;
  refuse(
    "recover-team-unsigned",
    `${failing.map((f) => f.scope.slice("team:".length)).join(", ")} ${failing.length === 1 ? "is" : "are"} not signed by someone the org's newest signed state vouches for`,
    `${failing.map((f) => `${f.scope.slice("team:".length)}: ${f.why}.`).join(" ")} Put ${failing.length === 1 ? "it" : "each"} back to its last signed state and commit that, then run this again.`,
    back === null ? undefined : `git -C ${o.dir} checkout ${back} -- ${folder}`,
  );
}

/**
 * The caller's key, and the keys of the team owners the recovery keeps that the forge still lists for them, so the roles
 * it keeps can still sign and every checking Mac, which asks the forge about each key a recovery carries, accepts it.
 * `dropped` names the owners whose keys the forge no longer lists; a key the forge cannot answer for refuses.
 */
async function recoveredKeys(o: RecoverInput, atTip: OrgState, teams: OrgRoles["teams"]): Promise<{ keys: Record<string, string[]>; dropped: string[] }> {
  const keys: Record<string, string[]> = { [o.caller]: [bareKey(o.signer.publicKey)] };
  const dropped: string[] = [];
  const teamOwners = new Set(Object.values(teams).flatMap((t) => t.owners.map((u) => u.toLowerCase())));
  for (const [user, list] of Object.entries(atTip.keys)) {
    if (user.toLowerCase() === o.caller.toLowerCase() || !teamOwners.has(user.toLowerCase())) continue;
    const kept: string[] = [];
    for (const key of list) {
      const listed = await o.live.keyListed(user, key);
      if (listed === "unknown") refuse("recover-unconfirmed", `rt could not read ${user}'s signing keys from the forge`, "Every Mac checks the keys a recovery keeps against the forge. Try again in a moment.");
      if (listed === "yes") kept.push(key);
    }
    if (kept.length > 0) keys[user] = kept;
    if (kept.length < list.length) dropped.push(user);
  }
  return { keys, dropped: dropped.sort() };
}

function readMarker(org: string): string | null {
  try {
    return readFileSync(bootstrappedPath(org), "utf8");
  } catch {
    return null;
  }
}

/** Takes back the record and marker recordSignedOrigin wrote for `commit`, and puts back a marker that was there before. */
async function undoRecord(org: string, branch: string, commit: string, marked: string | null): Promise<void> {
  try {
    await forgetSignedOrigin(org, branch, commit);
  } finally {
    if (marked !== null) writeFileDurably(bootstrappedPath(org), marked);
  }
}

/** Runs a rollback step and returns what to add to the error that caused it, so its own failure never hides that one. */
async function alsoUndo(step: () => Promise<void>): Promise<string> {
  return step().then(
    () => "",
    (e: unknown) => `\nrt could not take back this Mac's record of it: ${e instanceof Error ? e.message : String(e)}`,
  );
}

async function fetchedTip(git: Git, branch: string): Promise<string | null> {
  if ((await git.run(["fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`])).code !== 0) return null;
  const r = await git.run(["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function must(git: Git, args: string[]): Promise<string> {
  const r = await git.run(args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code})`);
  return r.stdout;
}

/**
 * Refuses unless the caller is a repo admin, the clone is clean, the org files at the tip are exactly the tip manifest's
 * (and, with a record, that manifest is the one this Mac accepted), every prior owner and admin has no push access (an
 * answer rt cannot read refuses too), and the forge lists the caller's signing key. Then writes a roles block naming
 * `owners`, a key directory holding the caller's key, and a recovery link chained on the tip's org manifest; with a
 * record, this Mac's own walk must accept it; it pushes, and only then records. A failed check or push takes the commit back.
 */
export async function recoverOrg(o: RecoverInput): Promise<RecoverResult> {
  const { git, live } = o;
  if (o.owners.length === 0) refuse("usage", "Name at least one new org owner", undefined, "rt team recover --owners <username>[,<username>]");
  const admin = await live.repoAdmin(o.caller);
  if (admin !== "yes") {
    refuse("recover-not-repo-admin", admin === "no" ? `${o.caller} is not an admin of the org's repo on the forge` : "rt can't confirm you are an admin of the org's repo on the forge", "Only a repo admin on the forge can recover an org whose owners and admins are gone.");
  }
  // A recovery this Mac made whose push did not finish (an unknown outcome, a stop, or changes in the way) is settled first.
  const pending = readPending(o.org);
  if (pending !== null) {
    const resumed = await resumeRecovery(o, pending);
    if (resumed !== null) return resumed;
  }
  const tip = (await must(git, ["rev-parse", "HEAD"])).trim();
  if ((await must(git, ["status", "--porcelain", "--untracked-files=no"])).trim() !== "") {
    refuse("recover-dirty", "Your copy of the org has changes that are not committed", "A recovery signs exactly what the org's newest signed state holds, so commit or discard them first.", `git -C ${o.dir} status`);
  }
  const tipText = await git.run(["show", `${tip}:${manifestPath("org")}`]);
  const prev = tipText.code === 0 ? parseManifest(tipText.stdout) : null;
  if (prev === null) refuse("recover-no-signed-state", "The org's copy holds no signed org state to recover from");
  const atTip = await orgStateAt(git, tip);
  const tipSnap = (await scopesAt(git, tip, Object.keys(atTip.roles.teams))).get("org");
  if (tipSnap === undefined || tipSnap.violations.length > 0 || !sameFiles(prev.body.files, tipSnap.entries)) {
    refuse("recover-tip-changed", "The org's files at the tip are not the ones its newest signed state lists", "Someone changed them without signing. Put them back to the signed state, then run this again.");
  }
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(o.org, o.branch);
  } catch {
    record = null;
  }
  // With a record, the recovery chains on the org state this Mac accepted, so every prior role holder is known to it.
  if (record !== null && record.state.scopes.org?.manifestHash !== manifestHash(prev) && heldTipLink(record)?.manifestHash !== manifestHash(prev)) {
    refuse("recover-not-walked", "This Mac has not accepted the org's newest signed state yet", "A recovery chains on the state this Mac trusts. Pull the org, then run this again.", "rt team pull");
  }
  const prior = await priorRoleHolders(git, o.org, o.branch, tip);
  const stillIn: string[] = [];
  for (const u of prior) {
    const access = await live.pushAccess(u);
    if (access === "unknown" || access === "unreadable") refuse("recover-unconfirmed", "rt can't confirm the old owners lost access", `It could not read whether ${u} still has push access to the org's repo.`);
    if (access === "yes") stillIn.push(u);
  }
  if (stillIn.length > 0) {
    // Deliberate: rt cannot tell a former owner who kept push access from a current one, so anyone counted blocks it.
    refuse(
      "recover-owners-remain",
      `${stillIn.join(", ")} still ${stillIn.length === 1 ? "has" : "have"} push access to the org's repo`,
      record === null
        ? "Recovery is for an org whose owners and admins are all gone. With no trust record, rt counts everyone the org's history ever named as an owner or admin, so remove their push access on the forge, or ask them to make the change."
        : "Recovery is for an org whose owners and admins are all gone. Remove their push access on the forge, or ask them to make the change.",
    );
  }
  const listed = await live.forgeKeys(o.caller);
  if (listed === "unknown") refuse("recover-unconfirmed", "rt could not read your signing keys from the forge", "Try again in a moment.");
  if (!listed.map(bareKey).includes(bareKey(o.signer.publicKey))) refuse("recover-key-not-listed", "The forge does not list this Mac's signing key for you yet", "Every Mac checks the recovery against the keys the forge lists.", "rt team keys register");
  if (!(await verifiesWith(prev, atTip.keys))) refuse("recover-no-signed-state", "The org's newest signed state does not verify against its own key directory", "Pull the org repo, then run this again.");
  if (record === null) {
    await assertNotReplayed(o, tip, prev, atTip);
    await assertTeamsVouched(o, tip, atTip);
  }
  const teams = atTip.roles.teams;
  const recovered = await recoveredKeys(o, atTip, teams);
  if (o.confirm !== undefined && !(await o.confirm({ owners: o.owners, priorRoleHolders: prior, teams, droppedKeys: recovered.dropped }))) refuse("recover-declined", "You did not confirm, so nothing changed");
  // The checks above judged `tip`; a commit or an edit since then would be signed unchecked.
  if ((await must(git, ["rev-parse", "HEAD"])).trim() !== tip || (await must(git, ["status", "--porcelain", "--untracked-files=no"])).trim() !== "") {
    refuse("recover-moved", "Your copy of the org changed while the recovery waited, so nothing was signed", "Run it again so it checks what is there now.");
  }

  // On record before anything is written, with the marker as it was, so a stop at any later step is settled by a rerun.
  const marked = readMarker(o.org);
  const plan: Pending = { tip, owners: o.owners, marked };
  writePending(o.org, plan);
  let commit: string;
  try {
    const storePath = join(o.dir, ORG_STORE_REL);
    const before = existsSync(storePath) ? readFileSync(storePath, "utf8") : "{}\n";
    writeFileSync(storePath, applyEdits(before, modify(before, ["mattstack.org"], { owners: o.owners, admins: [], teams }, JSONC_EDIT)));
    writeFileSync(join(o.dir, KEYS_REL), `${JSON.stringify(recovered.keys, null, 2)}\n`);
    await must(git, ["add", "--", ORG_STORE_REL, KEYS_REL]);
    const snap = (await scopesAt(git, (await must(git, ["write-tree"])).trim())).get("org")!;
    const link = await signScope({ org: o.identity, branch: o.branch, scope: "org", prev, entries: snap.entries, signer: o.signer });
    writeFileSync(join(o.dir, manifestPath("org")), serializeManifest(link));
    await must(git, ["add", "--", manifestPath("org")]);
    const tree = (await must(git, ["write-tree"])).trim();
    commit = await commitSignedState(git, o.dir, `org: recover the org for ${o.owners.join(", ")}`, { tree, branch: o.branch, parent: tip });
  } catch (err) {
    await restoreOwnWrites(git, tip);
    clearPending(o.org);
    throw err;
  }
  writePending(o.org, { ...plan, commit });
  // Judged before anything leaves this Mac: with a record, by this Mac's own walk from what it accepted.
  let walked: WalkResult | null = null;
  if (record !== null) {
    walked = await walk({ git, identity: o.identity, branch: o.branch, state: record.state, tip: commit, live, choices: record.choices });
    const outcome = walked.outcomes.org;
    if (outcome?.kind !== "accepted" || outcome.link.commit !== commit) {
      const dropped = await dropSignedStateIfUnchanged(git, commit, tip);
      clearPending(o.org);
      const reads = outcome === undefined ? "" : `The org reads as ${outcome.kind.replace("-", " ")}. `;
      if (!dropped) refuse("recover-not-accepted", "This Mac's own check does not accept the recovery, and your copy changed meanwhile, so rt left the commit in place", `${reads}Move your changes aside, then take the recovery commit back yourself.`, `git -C ${o.dir} reset --keep ${tip}`);
      refuse("recover-not-accepted", "This Mac's own check does not accept the recovery, so rt took it back", reads.trim() || undefined);
    }
  }
  // Without a record, this Mac records the recovery before it leaves, as the conversion does: a save that fails then
  // takes it back unpublished, never leaving a published recovery its own Mac has no record of.
  let saved: TrustRecord | null = null;
  if (record === null) {
    try {
      saved = await recordSignedOrigin({ git, org: o.org, identity: o.identity, branch: o.branch, commit });
    } catch (err) {
      const dropped = await dropSignedStateIfUnchanged(git, commit, tip);
      const undone = await alsoUndo(() => undoRecord(o.org, o.branch, commit, marked));
      clearPending(o.org);
      const log = `${err instanceof Error ? err.message : String(err)}${undone}`;
      if (!dropped) throw new UserActionableError("recover-not-recorded", "rt could not record the recovery on this Mac, and your copy changed meanwhile, so rt left the commit in place", {}, { why: "Move your changes aside, then take the recovery commit back yourself.", next: `git -C ${o.dir} reset --keep ${tip}`, log });
      throw new UserActionableError("recover-not-recorded", "rt could not record the recovery on this Mac, so it took it back and nothing changed", {}, { log });
    }
  }
  const pushed = await pushRecovery(o, commit);
  if (pushed.outcome === "unknown") throw pushUnknown(pushed.err);
  if (pushed.outcome === "refused") return takeBack(o, { commit, parent: tip, recordless: record === null, marked, err: pushed.err });
  clearPending(o.org);
  return finish(o, { commit, record, walked, saved, prior, teams, dropped: recovered.dropped });
}

/**
 * Pushes the recovery. A push that reports an error but landed (origin's tip is the recovery, or builds on it) counts;
 * one whose outcome origin cannot answer is unknown.
 */
async function pushRecovery(o: RecoverInput, commit: string): Promise<{ outcome: "pushed" | "unknown" | "refused"; err?: unknown }> {
  try {
    await (o.push ?? gitPush)(o.dir, o.branch, commit);
    return { outcome: "pushed" };
  } catch (err) {
    const tip = await (o.originTip ?? ((_d: string, b: string) => fetchedTip(o.git, b)))(o.dir, o.branch).catch(() => null);
    if (tip === null) return { outcome: "unknown", err };
    if (tip === commit || (await isAncestor(o.git, commit, tip).catch(() => false))) return { outcome: "pushed" };
    return { outcome: "refused", err };
  }
}

function pushUnknown(err: unknown): UserActionableError {
  return new UserActionableError("recover-push-unknown", "rt could not tell whether the recovery reached origin, so it kept it on this Mac", {}, {
    why: "Run rt team recover again once origin answers: it publishes the recovery, or takes it back if origin moved.",
    next: "rt team recover --owners <username>",
    log: err instanceof Error ? err.message : String(err),
  });
}

/**
 * Takes back a recovery origin did not take: the commit, and the record a recovery with no prior record wrote. Never
 * over work made since: a copy that moved or holds changes keeps the recovery, and a rerun settles it.
 */
async function takeBack(o: RecoverInput, r: { commit: string; parent: string; recordless: boolean; marked: string | null; err: unknown; code?: string; title?: string }): Promise<never> {
  const log = r.err instanceof Error ? r.err.message : String(r.err);
  const head = (await must(o.git, ["rev-parse", "HEAD"])).trim();
  if (head !== r.commit || (await must(o.git, ["status", "--porcelain", "--untracked-files=no"])).trim() !== "") {
    throw new UserActionableError("recover-push-failed", "rt could not push the recovery, and your copy has changes made since, so rt left the recovery in place", {}, {
      why: "Move those changes aside or discard them, keeping the recovery commit where it is, then run rt team recover again: it pushes the recovery again, or takes it back if origin moved.",
      log,
    });
  }
  await dropSignedState(o.git, r.parent);
  const undone = r.recordless ? await alsoUndo(() => undoRecord(o.org, o.branch, r.commit, r.marked)) : "";
  clearPending(o.org);
  throw new UserActionableError(r.code ?? "recover-push-failed", r.title ?? "rt could not push the recovery, so it took it back and nothing changed", {}, { log: `${log}${undone}` });
}

/**
 * Settles a recovery whose push did not finish: records it once origin holds it, pushes it again while origin is behind
 * it, or takes it back. Returns null when the earlier run stopped before its commit, so this run recovers afresh.
 */
async function resumeRecovery(o: RecoverInput, pending: Pending): Promise<RecoverResult | null> {
  const { git } = o;
  const same = (a: string[], b: string[]) => JSON.stringify([...a].map((u) => u.toLowerCase()).sort()) === JSON.stringify([...b].map((u) => u.toLowerCase()).sort());
  const head = (await must(git, ["rev-parse", "HEAD"])).trim();
  let commit = pending.commit ?? null;
  // Stopped before the commit was on record with nothing made: this run recovers afresh, with the owners it names.
  if (commit === null && head === pending.tip) {
    // Nothing was committed. Files the stopped run may have written are named, never discarded: they may hold edits since.
    clearPending(o.org);
    const changed = (await must(git, ["status", "--porcelain", "--untracked-files=no", "--", ...OWN_WRITES])).split("\n").filter((l) => l.trim() !== "").map((l) => l.slice(3));
    if (changed.length > 0) {
      refuse("recover-dirty", "A recovery that stopped before its commit left changes in your copy of the org", `It may have written ${changed.join(", ")}. Put them back to the newest signed state, then run this again.`, `git -C ${o.dir} checkout HEAD -- ${changed.join(" ")}`);
    }
    return null;
  }
  if (!same(pending.owners, o.owners)) {
    refuse("recover-owners-differ", `A recovery for ${pending.owners.join(", ")} did not finish on this Mac`, "Settle it first, by running recover again with the same owners.", `rt team recover --owners ${pending.owners.join(",")}`);
  }
  if (commit === null) {
    // Stopped before the commit was on record, after it was made: it is HEAD, on the tip.
    const parent = (await git.run(["rev-parse", `${head}^`])).stdout.trim();
    const m = await git.run(["show", `${head}:${manifestPath("org")}`]);
    const link = m.code === 0 ? parseManifest(m.stdout) : null;
    if (parent !== pending.tip || link === null || link.body.signer.username.toLowerCase() !== o.caller.toLowerCase()) {
      clearPending(o.org);
      refuse("recover-moved", "Your copy of the org moved since the recovery that did not finish, so rt stopped", "Run this again to recover from where your copy is now.");
    }
    commit = head;
  }
  // HEAD is the recovery, or holds commits made on top of it, which stay where they are.
  if (head !== commit && !(await isAncestor(git, commit, head).catch(() => false))) {
    clearPending(o.org);
    refuse("recover-moved", "Your copy of the org moved since the recovery that did not finish, so rt stopped", "Run this again to recover from where your copy is now.");
  }
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(o.org, o.branch);
  } catch {
    record = null;
  }
  const recordless = record === null || record.state.start === commit;
  const tip = await (o.originTip ?? ((_d: string, b: string) => fetchedTip(git, b)))(o.dir, o.branch).catch(() => null);
  if (tip === null) throw pushUnknown(new Error("origin did not answer"));
  const onOrigin = tip === commit || (await isAncestor(git, commit, tip).catch(() => false));
  // Judged and recorded before anything leaves this Mac, as a fresh recovery is.
  let walked: WalkResult | null = null;
  let saved: TrustRecord | null = null;
  if (record === null) {
    saved = await recordSignedOrigin({ git, org: o.org, identity: o.identity, branch: o.branch, commit });
  } else if (record.state.start === commit) {
    saved = record;
  } else {
    walked = await walk({ git, identity: o.identity, branch: o.branch, state: record.state, tip: commit, live: o.live, choices: record.choices });
    const outcome = walked.outcomes.org;
    if (outcome?.kind !== "accepted" || outcome.link.commit !== commit) {
      const reads = outcome === undefined ? "" : `The org reads as ${outcome.kind.replace("-", " ")}.`;
      // On origin, the pull walks it like any other change; never published, it is this Mac's own to take back.
      if (onOrigin) {
        clearPending(o.org);
        refuse("recover-not-accepted", "The recovery is on origin, but this Mac's own check does not accept it", reads || undefined, "rt team pull");
      }
      return takeBack(o, { commit, parent: pending.tip, recordless, marked: pending.marked, err: new Error(reads || "this Mac's own check does not accept it"), code: "recover-not-accepted", title: "This Mac's own check does not accept the recovery that did not finish, so rt took it back" });
    }
  }
  if (!onOrigin) {
    // Origin moved off the recovery's line (a teammate's push it does not build on): it can never fast-forward.
    if (!(await isAncestor(git, tip, commit).catch(() => false))) return takeBack(o, { commit, parent: pending.tip, recordless, marked: pending.marked, err: new Error("origin moved since the recovery that did not finish") });
    const pushed = await pushRecovery(o, commit);
    if (pushed.outcome === "unknown") throw pushUnknown(pushed.err);
    if (pushed.outcome === "refused") return takeBack(o, { commit, parent: pending.tip, recordless, marked: pending.marked, err: pushed.err });
  }
  if (saved === null && record !== null && walked !== null) saved = await recordWalked(o, record, walked, commit);
  if (saved === null) throw new Error("the recovery was published with no record written for it");
  clearPending(o.org);
  return { commit, record: saved, priorRoleHolders: [], teams: (await orgStateAt(git, commit)).roles.teams, droppedKeys: [] };
}

/** A recovery on record before it changes anything: the tip it starts from, its owners, the marker as it was, and its commit once made. */
type Pending = { tip: string; owners: string[]; marked: string | null; commit?: string };

/** The only files a recovery writes before its commit. */
const OWN_WRITES = [ORG_STORE_REL, KEYS_REL, manifestPath("org")];

/** Puts the files a recovery writes back as they are at `tip`, in the index and the work tree; a path `tip` lacks goes. */
async function restoreOwnWrites(git: Git, tip: string): Promise<void> {
  for (const path of OWN_WRITES) {
    const at = await git.run(["cat-file", "-e", `${tip}:${path}`]);
    const r = at.code === 0 ? await git.run(["checkout", tip, "--", path]) : await git.run(["rm", "-q", "-f", "--ignore-unmatch", "--", path]);
    if (r.code !== 0) throw new Error(`rt could not put ${path} back after the recovery stopped (git exit ${r.code})`);
  }
}

function pendingPath(org: string): string {
  return join(trustOrgDir(org), "recovery-pending");
}

function readPending(org: string): Pending | null {
  try {
    const p = JSON.parse(readFileSync(pendingPath(org), "utf8")) as Partial<Pending>;
    const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40,64}$/.test(v);
    if (!sha(p.tip) || !Array.isArray(p.owners) || !p.owners.every((u) => typeof u === "string") || (p.commit !== undefined && !sha(p.commit))) return null;
    return { tip: p.tip!, owners: p.owners, marked: typeof p.marked === "string" ? p.marked : null, ...(p.commit === undefined ? {} : { commit: p.commit }) };
  } catch {
    return null;
  }
}

function writePending(org: string, pending: Pending): void {
  writeFileDurably(pendingPath(org), `${JSON.stringify(pending)}\n`);
}

function clearPending(org: string): void {
  rmSync(pendingPath(org), { force: true });
}

/** After the recovery is on origin: records it through this Mac's own walk when it had a record (the other path recorded before the push). */
async function finish(o: RecoverInput, r: { commit: string; record: TrustRecord | null; walked: WalkResult | null; saved: TrustRecord | null; prior: string[]; teams: OrgRoles["teams"]; dropped: string[] }): Promise<RecoverResult> {
  let saved = r.saved;
  if (saved === null && r.record !== null && r.walked !== null) {
    try {
      saved = await recordWalked(o, r.record, r.walked, r.commit);
    } catch (err) {
      throw new UserActionableError("recover-not-recorded", "rt published the recovery but could not record it on this Mac", {}, {
        why: "Other Macs check it as usual. This Mac catches up on its next pull.",
        next: "rt team pull",
        log: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (saved === null) throw new Error("the recovery was published with no record written for it");
  return { commit: r.commit, record: saved, priorRoleHolders: r.prior, teams: r.teams, droppedKeys: r.dropped };
}

/** Applies the walk that accepted the recovery; a save another writer made meanwhile is walked again from what it saved. */
async function recordWalked(o: RecoverInput, record: TrustRecord, walked: WalkResult, commit: string): Promise<TrustRecord> {
  let base = record;
  let result = walked;
  for (let attempt = 0; ; attempt++) {
    try {
      return await applyWalk({ git: o.git, record: base, result, tip: commit, head: commit });
    } catch (err) {
      const now = attempt < 2 && err instanceof StaleWalkError ? loadTrustRecord(o.org, o.branch) : null;
      if (now === null) throw err;
      base = now;
      result = await walk({ git: o.git, identity: o.identity, branch: o.branch, state: now.state, tip: commit, live: o.live, choices: now.choices });
    }
  }
}
