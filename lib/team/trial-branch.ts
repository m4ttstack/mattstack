/**
 * An org admin's copy of the org can sit on a branch of their own, to try a
 * change before everyone gets it. The branch is made from the org's data
 * branch when it does not exist yet, and the daemon auto-commits there on
 * this Mac only (`trialBranch`).
 */

import { basename, join } from "path";
import { isOrgAdmin } from "../../packages/rt-client/src/settings/org-roles.ts";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import { UserActionableError } from "../errors.ts";
import { orgDirUnder } from "../rt-paths.ts";
import type { Probes } from "../setup/probes.ts";
import { warn } from "../ui/warn.ts";
import { gitWithRtCredential } from "./git-credential.ts";
import { applyRoleCone } from "./org-cone.ts";
import { ENV, heldCopy, moveBlocker, moveCloneToDataBranch, type HeldMove } from "./org-data-branch.ts";
import { checkedOutBranch } from "./org-branch.ts";
import { showMarkerAt } from "./org-layout.ts";
import { markerState, parseMarker } from "./org-marker.ts";
import { withoutUrls } from "./redact.ts";
import { roleFor } from "./roles.ts";
import { storedForgeToken } from "./stored-forge-token.ts";
import { editTeamLocal, readTeamLocal } from "./team-local.ts";
import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
import { sameUser } from "../../packages/rt-client/src/settings/active-team.ts";
import { commitSigned } from "./signing/commit-signed.ts";
import { blob, gitAt, isAncestor, type Git } from "./signing/git.ts";
import { scopesAt } from "./signing/scopes.ts";
import { manifestHash, manifestPath, parseManifest, sameFiles } from "./signing/manifest.ts";
import { orgStateAt } from "./signing/org-state.ts";
import { realOrgSigning, type OrgSigning } from "./signing/org-writes.ts";
import { recordSignedOrigin, takeBackSignedState } from "./signing/sign-all.ts";
import { bareKey, type Signer } from "./signing/sshsig.ts";
import { forgetRecordStartingAt, forgetTrustRecord, loadTrustRecord, saveTrustRecord, withTrustLock, writeFileDurably, type TrustRecord } from "./signing/trust-store.ts";
import { trustBranchDir } from "../../packages/rt-client/src/settings/trust-paths.ts";
import { readFileSync, rmSync } from "fs";
import type { ScopeId } from "./signing/types.ts";

export interface BranchUse {
  branch: string;
  created: boolean;
  trial: boolean;
  /** Unpushed commits the switch left on the trial it came from: they stay on that local branch and nobody else has them. */
  left?: { branch: string; commits: number };
}

export interface TrialBranchOptions {
  readToken?: (p: Probes, remote: string) => Promise<string | null>;
  /** This Mac's signer and forge checks, for re-signing a new trial on a signed org. */
  signing?: OrgSigning;
}

const HELD_WHY: Record<HeldMove["why"], (held: HeldMove) => string> = {
  dirty: () => "Save or discard those changes, then try again.",
  detached: () => "Switch it back to a branch, then try again.",
  uncarried: (held) => heldCopy(held).remedy,
  unpushed: (held) => heldCopy(held).remedy,
  stranded: (held) => heldCopy(held).remedy,
};

function heldError(held: HeldMove, name: string, slug: string): UserActionableError {
  const next = held.why === "unpushed" ? `rt team publish --team ${slug}` : `rt team branch use ${name} --team ${slug}`;
  return new UserActionableError("trial-branch-held", heldCopy(held).detail, {}, { why: HELD_WHY[held.why](held), next });
}

async function remoteOf(p: Probes, dir: string): Promise<string> {
  const url = await p.exec(["git", "remote", "get-url", "origin"], { cwd: dir, env: ENV });
  if (url.code !== 0) {
    throw new UserActionableError("trial-branch-no-remote", "Your copy of the org has no remote to switch branches on", {}, { log: withoutUrls(url.stderr) });
  }
  return url.stdout.trim();
}

async function validName(p: Probes, dir: string, name: string): Promise<boolean> {
  if (name === "HEAD" || name.startsWith("-") || name.includes("@{")) return false;
  return (await p.exec(["git", "check-ref-format", "--branch", name], { cwd: dir, env: ENV })).code === 0;
}

async function fetchTip(p: Probes, dir: string, branch: string, token: string | null, remote: string, failure: string): Promise<string> {
  const tracking = `refs/remotes/origin/${branch}`;
  const fetch = gitWithRtCredential(["fetch", "-q", "origin", `+refs/heads/${branch}:${tracking}`], Boolean(token), ENV, { remote });
  const fetched = await p.exec(fetch.argv, { cwd: dir, env: fetch.env });
  if (fetched.code !== 0) throw new UserActionableError("trial-branch-failed", failure, {}, { log: withoutUrls(`${fetched.stdout}\n${fetched.stderr}`.trim()) });
  const tip = await p.exec(["git", "rev-parse", "--verify", `${tracking}^{commit}`], { cwd: dir, env: ENV });
  // An empty commit would make the push refspec ":refs/heads/<name>", which deletes the branch.
  if (tip.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tip.stdout.trim())) throw new UserActionableError("trial-branch-failed", failure, {}, { log: withoutUrls(tip.stderr.trim()) });
  return tip.stdout.trim();
}

/** Makes `name` on origin at `start`, a commit of the data branch's published history, never from local commits that are not published. */
async function createOnRemote(p: Probes, dir: string, name: string, start: string, token: string | null, remote: string): Promise<void> {
  // Only while the branch is still absent: another admin may have made it under this name since rt looked.
  const push = gitWithRtCredential(["push", "-q", `--force-with-lease=refs/heads/${name}:`, "origin", `${start}:refs/heads/${name}`], Boolean(token), ENV, { remote });
  const pushed = await p.exec(push.argv, { cwd: dir, env: push.env });
  if (pushed.code !== 0) throw new UserActionableError("trial-branch-failed", `rt could not publish the ${name} branch`, {}, { why: "Check that you can push to the org repo.", log: withoutUrls(`${pushed.stdout}\n${pushed.stderr}`.trim()) });
}

/** A branch with no org store (the pointer a layout 4 org leaves on `main`) is never a usable data branch. */
async function assertHoldsOrgData(p: Probes, dir: string, name: string, token: string | null, remote: string): Promise<void> {
  const tracking = `refs/remotes/origin/${name}`;
  const fetch = gitWithRtCredential(["fetch", "-q", "origin", `+refs/heads/${name}:${tracking}`], Boolean(token), ENV, { remote });
  const fetched = await p.exec(fetch.argv, { cwd: dir, env: fetch.env });
  if (fetched.code !== 0) throw new UserActionableError("trial-branch-failed", `rt could not read the ${name} branch`, {}, { log: withoutUrls(`${fetched.stdout}\n${fetched.stderr}`.trim()) });
  const has = await p.exec(["git", "cat-file", "-e", `${tracking}:${ORG_STORE_REL}`], { cwd: dir, env: ENV });
  if (has.code !== 0) throw new UserActionableError("trial-branch-no-org-data", `The ${name} branch holds no org data, so rt did not switch`);
}

/**
 * The branch origin's `main` points the org's data at: the `dataBranch` its
 * marker names (layout 4), or null when it names none because `main` itself
 * holds the data (layout 3). Whatever branch a marker names for itself says
 * nothing here: a trial made with the conversion script names itself too.
 */
async function publishedDataBranch(p: Probes, dir: string, token: string | null, remote: string): Promise<string | null> {
  const tracking = "refs/remotes/origin/main";
  const fetch = gitWithRtCredential(["fetch", "-q", "origin", `+refs/heads/main:${tracking}`], Boolean(token), ENV, { remote });
  const fetched = await p.exec(fetch.argv, { cwd: dir, env: fetch.env });
  if (fetched.code !== 0) throw new UserActionableError("trial-branch-failed", "rt could not read where the org keeps its data", {}, { log: withoutUrls(`${fetched.stdout}\n${fetched.stderr}`.trim()) });
  const shown = await showMarkerAt((spec) => p.exec(["git", "show", spec], { cwd: dir, env: ENV }), tracking);
  const marker = shown.code === 0 ? parseMarker(shown.stdout) : null;
  return marker?.kind === "org" ? marker.dataBranch : null;
}

/** The data branch's record and a signer whose key the org's key directory lists; refuses, naming the next step, otherwise. */
async function trialSigning(p: Probes, slug: string, git: Git, dataBranch: string, signing: OrgSigning): Promise<{ dataRecord: TrustRecord; signer: Signer }> {
  const refuse = (why: string, next: string) => new UserActionableError("trial-branch-unsigned", "rt cannot sign a trial of this org from this Mac", {}, { why, next });
  const dataRecord = loadTrustRecord(slug, dataBranch, p.home);
  if (dataRecord === null) throw refuse("This Mac does not trust the org's data branch yet, so a trial has nothing to start from.", "rt team anchor accept");
  const signer = await signing.signer(p, slug);
  if (signer === null) throw refuse("This Mac has no signing key for you yet.", "rt team keys register");
  const accepted = dataRecord.state.scopes.org?.commit;
  const keys = accepted === undefined ? {} : (await orgStateAt(git, accepted)).keys;
  const key = bareKey(signer.publicKey);
  const listed = Object.entries(keys).some(([user, ks]) => sameUser(user, signer.username) && ks.some((k) => bareKey(k) === key));
  if (!listed) throw refuse(`This Mac's signing key is not in the org's key directory for ${signer.username} yet.`, "rt team keys register");
  return { dataRecord, signer };
}

/**
 * Why `at` is not exactly what this Mac accepted on the data branch, or null when it is: every scope there is accepted,
 * its manifest is the accepted link's, and its files are the ones that manifest lists. A trial signs only that, so an
 * edit nobody signed never becomes the admin's signed change.
 */
async function unacceptedAt(git: Git, dataRecord: TrustRecord, at: string): Promise<{ why: string; next: string } | null> {
  const behind = { why: "The data branch on the org repo is not what this Mac accepted.", next: "rt team pull" };
  const snaps = await scopesAt(git, at);
  const scopes = new Set<ScopeId>([...snaps.keys(), ...(Object.keys(dataRecord.state.scopes) as ScopeId[])]);
  for (const scope of scopes) {
    const outcome = dataRecord.outcomes[scope];
    if (outcome !== undefined && outcome.kind !== "accepted") return { why: `The ${scope} scope is held on this Mac (${outcome.kind}).`, next: "rt team status" };
    const link = dataRecord.state.scopes[scope];
    const snap = snaps.get(scope);
    if (link === undefined || snap === undefined || snap.manifestOid === null || snap.violations.length > 0) return behind;
    const m = parseManifest(new TextDecoder().decode(await blob(git, snap.manifestOid)));
    if (m === null || manifestHash(m) !== link.manifestHash || !sameFiles(m.body.files, snap.entries)) return behind;
  }
  return null;
}

/** True while the trial's org manifest at `at` still names another branch: the trial was made but never signed for its own name. */
async function unsignedForOwnName(git: Git, name: string, at: string): Promise<boolean> {
  const shown = await git.run(["show", `${at}:${manifestPath("org")}`]);
  const m = shown.code === 0 ? parseManifest(shown.stdout) : null;
  return m !== null && m.body.branch !== name;
}

/**
 * Re-signs every scope of a trial for the trial's own name, each link chained on the data branch's accepted one, so a
 * trial manifest never verifies on the data branch; starts this Mac's record for the trial there, then pushes it. A
 * failure drops whatever it committed and recorded, so a retry starts from the same tip.
 */
async function signTrial(p: Probes, slug: string, dir: string, name: string, ready: { dataRecord: TrustRecord; signer: Signer }, signing: OrgSigning, token: string | null, remote: string): Promise<void> {
  const git = gitAt(dir);
  const before = (await git.run(["rev-parse", "HEAD"])).stdout.trim();
  const seed: TrustRecord = { ...ready.dataRecord, branch: name, local: {}, outcomes: {}, serve: {}, choices: [], adopted: [], updatedAt: new Date().toISOString() };
  await withTrustLock(slug, name, () => saveTrustRecord(seed));
  try {
    await signAndPublish({ p, slug, dir, name, git, before, seed, ...ready, signing, token, remote });
  } catch (err) {
    const now = loadTrustRecord(slug, name, p.home);
    if (now !== null && now.state.start === seed.state.start) await forgetTrustRecord(slug, name, now);
    throw err;
  }
}

type TrialSign = { p: Probes; slug: string; dir: string; name: string; git: Git; before: string; seed: TrustRecord; dataRecord: TrustRecord; signer: Signer; signing: OrgSigning; token: string | null; remote: string };

async function signAndPublish(o: TrialSign): Promise<void> {
  const { p, slug, dir, name, git, before, seed, dataRecord, signer, signing, token, remote } = o;
  const unaccepted = await unacceptedAt(git, dataRecord, before);
  if (unaccepted !== null) throw new UserActionableError("trial-branch-unsigned", `rt switched to ${name} but did not sign it for its own name`, {}, unaccepted);
  const live = await signing.live(p, slug, name, git, dir);
  const scopes = Object.keys(dataRecord.state.scopes) as ScopeId[];
  const made = await commitSigned({ git, p, dir, org: slug, record: seed, signer, identity: dataRecord.identity, branch: name, message: `org: sign the ${name} trial for its own name`, baseOverride: dataRecord.state.scopes, force: scopes, ...(live === null ? {} : { live }) });
  if (made.commit === null || made.held.length > 0) {
    if (made.commit !== null) await takeBackSignedState(git, { branch: name, commit: made.commit, to: before });
    throw new UserActionableError("trial-branch-unsigned", `rt switched to ${name} but could not sign it for its own name`, {}, { why: made.held.map((h) => h.why).join(" ") || "Nothing was signed.", next: `rt team branch use ${name}` });
  }
  // On record as not yet published from the moment it exists, so a later run tells a push that never landed from a
  // published trial that origin rewrote. Recorded before it leaves, so origin never holds a signed trial this Mac has no
  // record of; a failed push takes both back.
  writePushPending(slug, name, made.commit);
  try {
    await recordSignedOrigin({ git, org: slug, identity: dataRecord.identity, branch: name, commit: made.commit, bootstrap: false });
  } catch (err) {
    // A copy whose signed files changed during the slow record step keeps the commit; the next use signs again from there.
    await takeBackSignedState(git, { branch: name, commit: made.commit, to: before });
    await forgetRecordStartingAt(slug, name, made.commit).catch(() => undefined);
    throw err;
  }
  await publishSigned({ p, slug, dir, name, git, commit: made.commit, undoTo: before, token, remote });
}

/**
 * Pushes a signed, recorded trial commit. A push that reports an error but landed (origin's tip is the commit, or builds
 * on it) counts; one origin refused takes back the commit and its record; one whose outcome rt cannot read keeps both,
 * and the next `rt team branch use` publishes them.
 */
async function publishSigned(o: { p: Probes; slug: string; dir: string; name: string; git: Git; commit: string; undoTo: string; token: string | null; remote: string }): Promise<void> {
  const { p, slug, dir, name, git, commit, token, remote } = o;
  const push = gitWithRtCredential(["push", "-q", "origin", `${commit}:refs/heads/${name}`], Boolean(token), ENV, { remote });
  const pushed = await p.exec(push.argv, { cwd: dir, env: push.env });
  if (pushed.code === 0) return clearPushPending(slug, name);
  const log = withoutUrls(`${pushed.stdout}\n${pushed.stderr}`.trim());
  const tip = await fetchTip(p, dir, name, token, remote, "").catch(() => null);
  if (tip === null) {
    throw new UserActionableError("trial-branch-failed", `rt could not tell whether the ${name} trial reached origin, so it stays signed on this Mac`, {}, { why: "Origin did not answer after the push.", next: `rt team branch use ${name}`, log });
  }
  if (tip === commit || (await isAncestor(git, commit, tip).catch(() => false))) return clearPushPending(slug, name);
  // A commit made while the push was pending, or a change to a file the trial signed, keeps the signed trial instead.
  if (!(await takeBackSignedState(git, { branch: name, commit, to: o.undoTo }))) {
    throw new UserActionableError("trial-branch-failed", `rt could not publish the ${name} trial, and your copy has changes made since, so rt left the trial in place`, {}, { why: "Move those changes aside or discard them, keeping the trial commit where it is, then use the branch again: it publishes the trial.", next: `rt team branch use ${name}`, log });
  }
  await forgetRecordStartingAt(slug, name, commit).catch(() => undefined);
  throw new UserActionableError("trial-branch-failed", `rt could not publish the ${name} trial it signed`, {}, { next: `rt team branch use ${name}`, log });
}

/**
 * What this Mac's record says about a trial whose signed commit origin's branch does not hold. `stopped`: rt signed and
 * recorded it but its push never confirmed (a stop, or an outcome rt could not read), and the local trial is it or builds
 * on it, so the next use publishes it. `rewritten`: it was published, and origin's branch was rewritten since, so its
 * record stays for the pull to judge. Null when origin holds it, or the record never named an unpublished commit.
 */
async function trialState(p: Probes, slug: string, dir: string, name: string): Promise<{ kind: "stopped"; commit: string } | { kind: "rewritten" } | null> {
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(slug, name, p.home);
  } catch {
    return null;
  }
  if (record === null) return null;
  const start = record.state.start;
  const git = gitAt(dir);
  const origin = await p.exec(["git", "rev-parse", "--verify", "-q", `refs/remotes/origin/${name}`], { cwd: dir, env: ENV });
  const originTip = origin.code === 0 ? origin.stdout.trim() : null;
  if (originTip !== null && (await isAncestor(git, start, originTip).catch(() => false))) {
    // Origin holds it, so a push that landed before a stop is published: its note goes, or a later rewrite of origin's
    // branch would read as a push that never landed.
    if (readPushPending(slug, name) === start) clearPushPending(slug, name);
    return null;
  }
  if (readPushPending(slug, name) !== start) return originTip === null ? null : { kind: "rewritten" };
  const local = await p.exec(["git", "rev-parse", "--verify", "-q", `refs/heads/${name}^{commit}`], { cwd: dir, env: ENV });
  if (local.code !== 0) return null;
  // The local trial tip is the signed commit, or holds commits made on top of it, which stay where they are.
  if (local.stdout.trim() !== start && !(await isAncestor(git, start, local.stdout.trim()).catch(() => false))) return null;
  if (originTip !== null && !(await isAncestor(git, originTip, start).catch(() => false))) {
    // Never published, and origin's trial was rewritten under it, so this commit can never be published: its record goes,
    // and a local branch holding nothing but rt's signing commit follows origin, so the trial is signed again from there.
    await forgetRecordStartingAt(slug, name, start).catch(() => undefined);
    if (local.stdout.trim() === start) {
      const current = await checkedOutBranch(p, dir);
      if (current === name) await takeBackSignedState(git, { branch: name, commit: start, to: originTip });
      else await p.exec(["git", "branch", "-f", name, originTip], { cwd: dir, env: ENV });
    }
    return null;
  }
  return { kind: "stopped", commit: start };
}

function pushPendingPath(slug: string, name: string): string {
  return join(trustBranchDir(slug, name), "push-pending");
}

function writePushPending(slug: string, name: string, commit: string): void {
  writeFileDurably(pushPendingPath(slug, name), `${commit}\n`);
}

function readPushPending(slug: string, name: string): string | null {
  try {
    return readFileSync(pushPendingPath(slug, name), "utf8").trim();
  } catch {
    return null;
  }
}

function clearPushPending(slug: string, name: string): void {
  rmSync(pushPendingPath(slug, name), { force: true });
}

export async function useBranch(p: Probes, slug: string, name: string, opts: TrialBranchOptions = {}): Promise<BranchUse> {
  const dir = orgDirUnder(p.home, slug);
  if (!p.exists(dir)) {
    throw new UserActionableError("no-team-zone", `The ${slug} team is not on this Mac`, {}, { next: "rt team create" });
  }
  if (!isOrgAdmin(roleFor(p, slug))) {
    throw new UserActionableError("trial-branch-admin-only", "Only an org admin switches the org to a trial branch", {}, { why: "Ask an org admin to try the change." });
  }
  if (!(await validName(p, dir, name))) {
    throw new UserActionableError("bad-branch-name", `"${name}" is not a branch name git accepts`, {}, { why: "Use letters, digits, dashes, dots and slashes." });
  }
  const remote = await remoteOf(p, dir);
  let token: string | null = null;
  try {
    token = await (opts.readToken ?? storedForgeToken)(p, remote);
  } catch (err) {
    warn("trial-branch", `could not read the forge token for ${withoutUrls(remote)}; using git's own credentials`, { context: { err: String(err) } });
  }

  const listed = gitWithRtCredential(["ls-remote", "--heads", "origin", `refs/heads/${name}`], Boolean(token), ENV, { remote });
  const found = await p.exec(listed.argv, { cwd: dir, env: listed.env });
  if (found.code !== 0) throw new UserActionableError("trial-branch-failed", "rt could not look for that branch on the org repo", {}, { log: withoutUrls(`${found.stdout}\n${found.stderr}`.trim()) });
  const created = found.stdout.trim() === "";
  const published = await publishedDataBranch(p, dir, token, remote);
  const trial = name !== (published ?? "main");
  const current = await checkedOutBranch(p, dir);
  const recordedTrial = readTeamLocal(p, slug).trialBranch;
  // Leaving the recorded trial for the data branch keeps its unpushed commits on the trial's local branch; going back to a trial picks them up.
  const move = { carry: false, leave: !trial && current !== null && current === recordedTrial, keepLocal: trial };
  if (current !== name) {
    const blocker = await moveBlocker(p, dir, move);
    if (blocker?.kind === "held") throw heldError(blocker, name, slug);
    if (blocker?.kind === "failed") throw new UserActionableError("trial-branch-failed", `rt could not switch your copy of the org to ${name}`, {}, { log: blocker.log });
  }
  const signedOrg = trial && published !== null && orgIsSigned(slug, p.home);
  if (created) {
    const own = markerState(p, dir);
    // The clone's own marker and origin's pointer must both name a data branch: otherwise the org has none to start a new branch from.
    if (published === null || own.kind !== "org" || own.dataBranch === null) {
      throw new UserActionableError("trial-branch-not-moved", "The org has no data branch yet to start a new branch from", {}, { why: "You can switch to a branch the conversion script made, or run rt team pull once the org has moved." });
    }
  } else {
    await assertHoldsOrgData(p, dir, name, token, remote);
  }
  const start = created && published !== null ? await fetchTip(p, dir, published, token, remote, `rt could not read the ${published} branch to start ${name} from it`) : null;
  // A trial of a signed org is signed for its own name: a new one, or one made earlier that a hold or a failed push left
  // unsigned. What signing needs is checked before anything changes, here or on origin.
  const signing = opts.signing ?? realOrgSigning();
  // A trial signed and recorded on this Mac whose push never landed (a stop, or an outcome rt could not read) is published, never signed again.
  const state = signedOrg && !created ? await trialState(p, slug, dir, name) : null;
  if (state?.kind === "rewritten") {
    throw new UserActionableError("trial-branch-rewritten", `Origin's ${name} branch was rewritten after this Mac published its signed trial, so rt did not sign over it`, {}, { why: "This Mac keeps its record of the trial it published. Pulling on the trial judges what origin holds now.", next: "rt team pull" });
  }
  const stopped = state?.kind === "stopped" ? state.commit : null;
  const signs = stopped === null && signedOrg && published !== null && (created || (await unsignedForOwnName(gitAt(dir), name, `refs/remotes/origin/${name}`)));
  const ready = signs && published !== null ? await trialSigning(p, slug, gitAt(dir), published, signing) : null;
  if (ready !== null) {
    const unaccepted = await unacceptedAt(gitAt(dir), ready.dataRecord, start ?? `refs/remotes/origin/${name}`);
    if (unaccepted !== null) throw new UserActionableError("trial-branch-unsigned", `rt did not sign ${name}: it would sign changes this Mac never accepted`, {}, unaccepted);
  }
  if (start !== null) await createOnRemote(p, dir, name, start, token, remote);

  const moved = await moveCloneToDataBranch(p, dir, name, token, remote, move);
  if (moved.kind === "held") throw heldError(moved, name, slug);
  if (moved.kind === "failed") {
    throw new UserActionableError("trial-branch-failed", `rt could not switch your copy of the org to ${name}`, {}, { log: moved.log });
  }
  try {
    await applyRoleCone(p, dir, basename(dir));
  } catch (err) {
    warn("trial-branch", `switched ${basename(dir)} to the ${name} branch but could not narrow it to the role's folders`, { context: { err: String(err) } });
  }
  if (stopped !== null) {
    const parent = (await gitAt(dir).run(["rev-parse", `${stopped}^`])).stdout.trim();
    await publishSigned({ p, slug, dir, name, git: gitAt(dir), commit: stopped, undoTo: parent, token, remote });
  }
  if (ready !== null) {
    try {
      await signTrial(p, slug, dir, name, ready, signing, token, remote);
    } catch (err) {
      // An unsigned trial serves this Mac no roles, so the copy goes back to where it was; the next use signs the trial.
      if (current !== null && current !== name) {
        const back = await moveCloneToDataBranch(p, dir, current, token, remote, { carry: false, leave: false, keepLocal: true });
        if (back.kind !== "moved" && back.kind !== "already") warn("trial-branch", `could not switch ${basename(dir)} back to ${current} after the ${name} trial was left unsigned`, { context: { result: back.kind } });
      }
      throw err;
    }
  }
  // A trial the conversion script made names itself in its marker, so the data branch has to be on record before the copy sits there.
  editTeamLocal(p, slug, (record) => ({ trialBranch: trial ? name : undefined, ...(trial && published !== null && record.dataBranch === undefined ? { dataBranch: published } : {}) }));
  const left = moved.kind === "moved" && moved.left !== undefined && current !== null ? { left: { branch: current, commits: moved.left } } : {};
  return { branch: name, created, trial, ...left };
}
