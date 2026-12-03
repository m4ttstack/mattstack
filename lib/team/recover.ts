/**
 * `rt team recover`: a forge repo admin re-roots an org whose owners and admins have all gone. It runs from a clone with
 * no trust record (the spec's case: an IT admin who never joined) as well as from an anchored one.
 *
 * Nothing is judged from the tip alone. With a trust record, the recovery chains on the org state this Mac accepted
 * (or a newest org change it holds as signed by someone who lost access). Without one, it walks the signed chain under
 * the normal rules from the org's first link, the root an anchor vouches for, and treats what that walk accepts exactly
 * as a record: the prior owners and admins, the key directory and the team links it carries all come from there.
 */

import { applyEdits, modify } from "jsonc-parser";
import { readFileSync, rmSync } from "fs";
import { join } from "path";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import type { OrgRoles } from "../../packages/rt-client/src/settings/active-team.ts";
import { UserActionableError } from "../errors.ts";
import { childEnv, runCapture } from "../subprocess.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles, serializeManifest, signedBytes } from "./signing/manifest.ts";
import { orgStateAt } from "./signing/org-state.ts";
import { anchoredState, type Anchor } from "./signing/anchor.ts";
import { PIN_WRITERS, rootLinks, type RootLink, type RootPin } from "./signing/root-pin.ts";
import { orgLinksBefore } from "./signing/generation.ts";
import type { OrgState } from "./signing/authority.ts";
import { isAncestor, revList, type Git } from "./signing/git.ts";
import { scopesAt } from "./signing/scopes.ts";
import { signScope } from "./signing/sign-scope.ts";
import { commitSignedState, forgetSignedOrigin, recordSignedOrigin, settleSignedCheckout, stageText, takeBackSignedState, withPrivateIndex } from "./signing/sign-all.ts";
import { bootstrappedPath, trustBranchDir } from "../../packages/rt-client/src/settings/trust-paths.ts";
import { bareKey, fingerprintOf, verifySig, type Signer } from "./signing/sshsig.ts";
import { applyWalk, loadTrustRecord, StaleWalkError, writeFileDurably, type TrustRecord } from "./signing/trust-store.ts";
import { walk, type WalkResult } from "./signing/walk.ts";
import type { LiveChecks, Manifest, OrgIdentity, ScopeId, TrustState } from "./signing/types.ts";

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
  /** With no trust record: which of the history's first org links to walk from. None given, or none vouched for, refuses. */
  anchorRoot?: RootAnchor;
};

export type { RootLink };

/** Vouches for the root a recovery with no trust record walks from: the one it vouches for, or null. */
export type RootAnchor = (roots: RootLink[]) => Promise<RootLink | null>;

const PIN_STEP = `It is pinned from a Mac that trusts the org, by someone who can write it: ${PIN_WRITERS}.`;

/**
 * The root the forge's pin names, a setting only a repo admin can write. A pin that is missing or cannot be read refuses,
 * saying why; a pin naming no root the history holds vouches for nothing.
 */
export function pinnedRootAnchor(read: () => Promise<RootPin>): RootAnchor {
  return async (roots) => {
    const pin = await read();
    if (pin.kind === "unsupported") {
      const way = pin.place === "github" ? "Run the recovery from a Mac that trusts the org's signed data." : "Run the recovery from a Mac that trusts the org's signed data, or move the project into a group and pin it from such a Mac with rt team pin-root.";
      refuse("recover-root-untrusted", "rt can't check this org's history from a Mac with no trust record, so nothing was signed", `${pin.why[0]!.toUpperCase()}${pin.why.slice(1)}. ${way}`);
    }
    if (pin.kind === "absent") refuse("recover-root-unpinned", "The org's first signed state is not pinned on the forge, so nothing was signed", `rt checks a recovery from a Mac with no trust record against the org's first signed commit pinned on the forge, and the forge has none. ${PIN_STEP}`, "rt team pin-root");
    if (pin.kind === "unreadable") refuse("recover-root-unpinned", "rt could not read the org's pinned first signed state from the forge, so nothing was signed", `Reading the pin failed: ${pin.why}. Only an Owner of the GitLab project's group can read it; if that is you, try again in a moment.`);
    // Anchored at the pinned commit itself, whichever other commits hold the same manifest.
    const root = roots.find((r) => r.commits.includes(pin.commit));
    return root === undefined ? null : { ...root, commit: pin.commit };
  };
}

/** What a recovery is about to do: who becomes owner, whose loss of access it checked, and the team owners it keeps. */
export type RecoverReview = { owners: string[]; priorRoleHolders: string[]; teams: OrgRoles["teams"]; droppedKeys: string[] };

/** `teams`: the team owners the recovery carried over from the org's newest signed state. */
export type RecoverResult = { commit: string; record: TrustRecord; priorRoleHolders: string[]; teams: OrgRoles["teams"]; droppedKeys: string[] };

function refuse(code: string, title: string, why?: string, next?: string): never {
  throw new UserActionableError(code, title, {}, { ...(why === undefined ? {} : { why }), ...(next === undefined ? {} : { next }) });
}

const roleHolders = (roles: OrgRoles): string[] => [...roles.owners, ...roles.admins];

/** The org link this Mac holds as signed by someone who lost access, the newest one its walk found valid; null otherwise. */
function heldTipLink(record: Pick<TrustRecord, "outcomes"> | null): { manifestHash: string; commit: string } | null {
  const outcome = record?.outcomes.org;
  return outcome?.kind === "stale-signer" && outcome.link !== undefined ? outcome.link : null;
}

/** Who held a role before: the roles of the accepted org state, and of a held newest change by someone who left. */
async function priorRoleHolders(git: Git, record: Trusted): Promise<string[]> {
  const names = new Map<string, string>();
  const add = (list: string[]) => {
    for (const u of list) if (!names.has(u.toLowerCase())) names.set(u.toLowerCase(), u);
  };
  const accepted = record.state.scopes.org;
  if (accepted !== undefined) add(roleHolders((await orgStateAt(git, accepted.commit)).roles));
  // A held newest change by someone who left is what a recovery chains on, and what checking Macs judge it against.
  const held = heldTipLink(record);
  if (held !== null) add(roleHolders((await orgStateAt(git, held.commit)).roles));
  return [...names.values()].sort();
}

/** What a recovery judges from: this Mac's record, or with none, what the walk from the vouched root accepted. */
type Trusted = Pick<TrustRecord, "state" | "outcomes" | "choices">;

/**
 * With no trust record: walks the signed chain to `to` under the normal rules from the root the anchor vouches for,
 * anchored at every scope's first link there. Refuses when the history holds no root or the anchor vouches for none.
 */
async function walkFromRoot(o: RecoverInput, to: string): Promise<{ state: TrustState; result: WalkResult }> {
  const roots = await rootLinks(o.git, to);
  if (roots.length === 0) refuse("recover-no-signed-state", "The org's history holds no first signed state to check the recovery from");
  const root = o.anchorRoot === undefined ? null : await o.anchorRoot(roots);
  if (root === null) {
    refuse("recover-root-unvouched", "The org's history does not start at the first signed state pinned on the forge, so nothing was signed", "Someone may have pushed a history of their own. Put back the org's real history, the one that starts at the pinned commit, then run this again.");
  }
  const scopes: Anchor["scopes"] = {};
  for (const scope of (await scopesAt(o.git, root.commit)).keys()) {
    const shown = await o.git.run(["show", `${root.commit}:${manifestPath(scope)}`]);
    const m = shown.code === 0 ? parseManifest(shown.stdout) : null;
    if (m !== null && m.body.prev === null) scopes[scope] = { manifestHash: manifestHash(m), seq: m.body.seq };
  }
  const state = await anchoredState(o.git, { v: 1, identity: o.identity, branch: o.branch, mark: root.commit, scopes });
  return { state, result: await walk({ git: o.git, identity: o.identity, branch: o.branch, state, tip: to, live: o.live, choices: [] }) };
}

/**
 * Every team the recovery carries must be at the link the walk from the root accepts at the tip, since the recovery hands
 * it to every Mac it re-anchors. Refuses, naming the newest commit where the team was at its last accepted link.
 */
async function assertTeamsAccepted(o: RecoverInput, walked: WalkResult, tip: string, teams: string[]): Promise<void> {
  const failing: ScopeId[] = [];
  for (const team of teams) {
    const scope: ScopeId = `team:${team}`;
    const shown = await o.git.run(["show", `${tip}:${manifestPath(scope)}`]);
    const m = shown.code === 0 ? parseManifest(shown.stdout) : null;
    const outcome = walked.outcomes[scope];
    if (m === null || outcome?.kind !== "accepted" || outcome.link.manifestHash !== manifestHash(m)) failing.push(scope);
  }
  const first = failing[0];
  if (first === undefined) return;
  const name = (s: ScopeId) => s.slice("team:".length);
  const back = await lastAccepted(o.git, tip, first, walked.state.scopes[first]?.manifestHash, teams);
  refuse(
    "recover-team-unsigned",
    `${failing.map(name).join(", ")} ${failing.length === 1 ? "is" : "are"} not at a signed state the org's history vouches for`,
    `rt walked the signed history and does not accept ${failing.length === 1 ? "its" : "their"} state at the tip. Put ${failing.length === 1 ? "it" : "each"} back to its last accepted state and commit that, then run this again.`,
    back === null ? undefined : `git -C ${o.dir} checkout ${back} -- mattstack/teams/${name(first)}`,
  );
}

/** The newest commit before `tip` that changed the team's folder and holds its manifest `hash` with the files it lists. */
async function lastAccepted(git: Git, tip: string, scope: ScopeId, hash: string | undefined, teams: string[]): Promise<string | null> {
  if (hash === undefined) return null;
  for (const { sha } of (await revList(git, [tip, "--", `mattstack/teams/${scope.slice("team:".length)}`])).slice(0, 200)) {
    const snap = (await scopesAt(git, sha, teams)).get(scope);
    const shown = await git.run(["show", `${sha}:${manifestPath(scope)}`]);
    const m = shown.code === 0 ? parseManifest(shown.stdout) : null;
    if (snap !== undefined && m !== null && manifestHash(m) === hash && snap.violations.length === 0 && sameFiles(m.body.files, snap.entries)) return sha;
  }
  return null;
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
  const pending = readPending(o.org, o.branch);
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
  // The recovery chains on the org state this Mac trusts: its record's, or with none, the walk from the vouched root's.
  const fromRoot = record === null ? await walkFromRoot(o, tip) : null;
  const trusted: Trusted = record ?? { state: fromRoot!.result.state, outcomes: fromRoot!.result.outcomes, choices: [] };
  // A record holds what this Mac accepted; a walk's own state also keeps the newest valid link of a scope it does not
  // accept at the tip, so with no record only its outcome counts.
  const acceptedOrg = record !== null ? record.state.scopes.org?.manifestHash : trusted.outcomes.org?.kind === "accepted" ? trusted.outcomes.org.link.manifestHash : undefined;
  if (acceptedOrg !== manifestHash(prev) && heldTipLink(trusted)?.manifestHash !== manifestHash(prev)) {
    if (record !== null) refuse("recover-not-walked", "This Mac has not accepted the org's newest signed state yet", "A recovery chains on the state this Mac trusts. Pull the org, then run this again.", "rt team pull");
    const reads = trusted.outcomes.org === undefined ? "" : ` It reads as ${trusted.outcomes.org.kind.replace("-", " ")}.`;
    refuse("recover-not-walked", "The org's newest signed state does not follow from its first one, so nothing was signed", `rt walked the signed history from the org's first signed state and does not accept the state at the tip.${reads} Put the org back to its last accepted state, then run this again.`);
  }
  const prior = await priorRoleHolders(git, trusted);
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
      "Recovery is for an org whose owners and admins are all gone. Remove their push access on the forge, or ask them to make the change.",
    );
  }
  const listed = await live.forgeKeys(o.caller);
  if (listed === "unknown") refuse("recover-unconfirmed", "rt could not read your signing keys from the forge", "Try again in a moment.");
  if (!listed.map(bareKey).includes(bareKey(o.signer.publicKey))) refuse("recover-key-not-listed", "The forge does not list this Mac's signing key for you yet", "Every Mac checks the recovery against the keys the forge lists.", "rt team keys register");
  if (!(await verifiesWith(prev, atTip.keys))) refuse("recover-no-signed-state", "The org's newest signed state does not verify against its own key directory", "Pull the org repo, then run this again.");
  if (fromRoot !== null) await assertTeamsAccepted(o, fromRoot.result, tip, Object.keys(atTip.roles.teams));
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
  writePending(o.org, o.branch, plan);
  let commit: string;
  try {
    // Built in a private index from the tip, so nothing reaches the copy before the commit: a stop leaves it untouched.
    const tree = await withPrivateIndex(git, tip, async (ix) => {
      const shown = await ix.run(["show", `${tip}:${ORG_STORE_REL}`]);
      const before = shown.code === 0 ? shown.stdout : "{}\n";
      await stageText(ix, ORG_STORE_REL, applyEdits(before, modify(before, ["mattstack.org"], { owners: o.owners, admins: [], teams }, JSONC_EDIT)));
      await stageText(ix, KEYS_REL, `${JSON.stringify(recovered.keys, null, 2)}\n`);
      const snap = (await scopesAt(ix, (await must(ix, ["write-tree"])).trim())).get("org")!;
      const link = await signScope({ org: o.identity, branch: o.branch, scope: "org", prev, entries: snap.entries, signer: o.signer });
      await stageText(ix, manifestPath("org"), serializeManifest(link));
      return (await must(ix, ["write-tree"])).trim();
    });
    commit = await commitSignedState(git, o.dir, `org: recover the org for ${o.owners.join(", ")}`, { tree, branch: o.branch, parent: tip });
  } catch (err) {
    clearPending(o.org, o.branch);
    throw err;
  }
  writePending(o.org, o.branch, { ...plan, commit });
  // Judged before anything leaves this Mac, by this Mac's own walk: from what it accepted, or from the vouched root.
  let walked: WalkResult | null = null;
  {
    const judged = await walk({ git, identity: o.identity, branch: o.branch, state: record?.state ?? fromRoot!.state, tip: commit, live, choices: record?.choices ?? [] });
    if (record !== null) walked = judged;
    const outcome = judged.outcomes.org;
    if (outcome?.kind !== "accepted" || outcome.link.commit !== commit) {
      const dropped = await takeBackSignedState(git, { branch: o.branch, commit, to: tip });
      clearPending(o.org, o.branch);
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
      const dropped = await takeBackSignedState(git, { branch: o.branch, commit, to: tip });
      const undone = await alsoUndo(() => undoRecord(o.org, o.branch, commit, marked));
      clearPending(o.org, o.branch);
      const log = `${err instanceof Error ? err.message : String(err)}${undone}`;
      if (!dropped) throw new UserActionableError("recover-not-recorded", "rt could not record the recovery on this Mac, and your copy changed meanwhile, so rt left the commit in place", {}, { why: "Move your changes aside, then take the recovery commit back yourself.", next: `git -C ${o.dir} reset --keep ${tip}`, log });
      throw new UserActionableError("recover-not-recorded", "rt could not record the recovery on this Mac, so it took it back and nothing changed", {}, { log });
    }
  }
  const pushed = await pushRecovery(o, commit);
  if (pushed.outcome === "unknown") throw pushUnknown(pushed.err);
  if (pushed.outcome === "refused") return takeBack(o, { commit, parent: tip, recordless: record === null, marked, err: pushed.err });
  clearPending(o.org, o.branch);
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
  if (!(await takeBackSignedState(o.git, { branch: o.branch, commit: r.commit, to: r.parent }))) {
    throw new UserActionableError("recover-push-failed", "rt could not push the recovery, and your copy has changes made since, so rt left the recovery in place", {}, {
      why: "Move those changes aside or discard them, keeping the recovery commit where it is, then run rt team recover again: it pushes the recovery again, or takes it back if origin moved.",
      log,
    });
  }
  const undone = r.recordless ? await alsoUndo(() => undoRecord(o.org, o.branch, r.commit, r.marked)) : "";
  clearPending(o.org, o.branch);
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
  // Stopped before the commit: a recovery writes nothing to the copy until its commit, so this run recovers afresh, with
  // the owners it names, and any change in the copy is the operator's own.
  if (commit === null && head === pending.tip) {
    clearPending(o.org, o.branch);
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
      clearPending(o.org, o.branch);
      refuse("recover-moved", "Your copy of the org moved since the recovery that did not finish, so rt stopped", "Run this again to recover from where your copy is now.");
    }
    commit = head;
  }
  // A stop between the branch moving and the copy following leaves the copy on the tip; it catches up first.
  if (head === commit) await settleSignedCheckout(git, { branch: o.branch, commit });
  // HEAD is the recovery, or holds commits made on top of it, which stay where they are.
  if (head !== commit && !(await isAncestor(git, commit, head).catch(() => false))) {
    clearPending(o.org, o.branch);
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
  // Judged again before anything leaves this Mac, as a fresh recovery is. A recovery made with no record is walked from
  // the vouched root again, never taken on the record it seeded itself, so a key or an access the forge changed since counts.
  const judged = recordless ? (await walkFromRoot(o, commit)).result : await walk({ git, identity: o.identity, branch: o.branch, state: record!.state, tip: commit, live: o.live, choices: record!.choices });
  const walked: WalkResult | null = recordless ? null : judged;
  const outcome = judged.outcomes.org;
  if (outcome?.kind !== "accepted" || outcome.link.commit !== commit) {
    const reads = outcome === undefined ? "" : `The org reads as ${outcome.kind.replace("-", " ")}.`;
    // On origin, the pull walks it like any other change; never published, it is this Mac's own to take back.
    if (onOrigin) {
      clearPending(o.org, o.branch);
      refuse("recover-not-accepted", "The recovery is on origin, but this Mac's own check does not accept it", reads || undefined, "rt team pull");
    }
    return takeBack(o, { commit, parent: pending.tip, recordless, marked: pending.marked, err: new Error(reads || "this Mac's own check does not accept it"), code: "recover-not-accepted", title: "This Mac's own check does not accept the recovery that did not finish, so rt took it back" });
  }
  let saved: TrustRecord | null = null;
  if (record === null) saved = await recordSignedOrigin({ git, org: o.org, identity: o.identity, branch: o.branch, commit });
  else if (record.state.start === commit) saved = record;
  if (!onOrigin) {
    // Origin moved off the recovery's line (a teammate's push it does not build on): it can never fast-forward.
    if (!(await isAncestor(git, tip, commit).catch(() => false))) return takeBack(o, { commit, parent: pending.tip, recordless, marked: pending.marked, err: new Error("origin moved since the recovery that did not finish") });
    const pushed = await pushRecovery(o, commit);
    if (pushed.outcome === "unknown") throw pushUnknown(pushed.err);
    if (pushed.outcome === "refused") return takeBack(o, { commit, parent: pending.tip, recordless, marked: pending.marked, err: pushed.err });
  }
  if (saved === null && record !== null && walked !== null) saved = await recordWalked(o, record, walked, commit);
  if (saved === null) throw new Error("the recovery was published with no record written for it");
  clearPending(o.org, o.branch);
  return { commit, record: saved, priorRoleHolders: [], teams: (await orgStateAt(git, commit)).roles.teams, droppedKeys: [] };
}

/** A recovery on record before it changes anything: the tip it starts from, its owners, the marker as it was, and its commit once made. */
type Pending = { tip: string; owners: string[]; marked: string | null; commit?: string };

/** Kept per branch, so a recovery on one branch is never settled or cleared by a run on another. */
function pendingPath(org: string, branch: string): string {
  return join(trustBranchDir(org, branch), "recovery-pending");
}

function readPending(org: string, branch: string): Pending | null {
  try {
    const p = JSON.parse(readFileSync(pendingPath(org, branch), "utf8")) as Partial<Pending>;
    const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{40,64}$/.test(v);
    if (!sha(p.tip) || !Array.isArray(p.owners) || !p.owners.every((u) => typeof u === "string") || (p.commit !== undefined && !sha(p.commit))) return null;
    return { tip: p.tip!, owners: p.owners, marked: typeof p.marked === "string" ? p.marked : null, ...(p.commit === undefined ? {} : { commit: p.commit }) };
  } catch {
    return null;
  }
}

function writePending(org: string, branch: string, pending: Pending): void {
  writeFileDurably(pendingPath(org, branch), `${JSON.stringify(pending)}\n`);
}

function clearPending(org: string, branch: string): void {
  rmSync(pendingPath(org, branch), { force: true });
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
