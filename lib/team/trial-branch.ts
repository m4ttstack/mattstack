/**
 * An org admin's copy of the org can sit on a branch of their own, to try a
 * change before everyone gets it. The branch is made from the org's data
 * branch when it does not exist yet, and the daemon auto-commits there on
 * this Mac only (`trialBranch`).
 */

import { basename } from "path";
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
import { commitSigned } from "./signing/commit-signed.ts";
import { gitAt } from "./signing/git.ts";
import { realOrgSigning, type OrgSigning } from "./signing/org-writes.ts";
import { recordSignedOrigin } from "./signing/sign-all.ts";
import type { Signer } from "./signing/sshsig.ts";
import { loadTrustRecord, saveTrustRecord, withTrustLock, type TrustRecord } from "./signing/trust-store.ts";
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

/** Makes `name` on origin from the data branch's published tip, never from local commits that are not published. */
async function createOnRemote(p: Probes, dir: string, name: string, dataBranch: string, token: string | null, remote: string): Promise<void> {
  const tracking = `refs/remotes/origin/${dataBranch}`;
  const fetch = gitWithRtCredential(["fetch", "-q", "origin", `+refs/heads/${dataBranch}:${tracking}`], Boolean(token), ENV, { remote });
  const fetched = await p.exec(fetch.argv, { cwd: dir, env: fetch.env });
  if (fetched.code !== 0) throw new UserActionableError("trial-branch-failed", `rt could not read the ${dataBranch} branch to start ${name} from it`, {}, { log: withoutUrls(`${fetched.stdout}\n${fetched.stderr}`.trim()) });
  const push = gitWithRtCredential(["push", "-q", "origin", `${tracking}:refs/heads/${name}`], Boolean(token), ENV, { remote });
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

/**
 * Re-signs every scope of a new trial for the trial's own name, each link chained on the data branch's accepted one, so
 * a trial manifest never verifies on the data branch; pushes it, and starts this Mac's record for the trial there.
 */
async function signTrial(p: Probes, slug: string, dir: string, name: string, dataRecord: TrustRecord, signer: Signer, signing: OrgSigning, token: string | null, remote: string): Promise<void> {
  const git = gitAt(dir);
  const seed: TrustRecord = { ...dataRecord, branch: name, local: {}, outcomes: {}, serve: {}, choices: [], adopted: [], updatedAt: new Date().toISOString() };
  await withTrustLock(slug, name, () => saveTrustRecord(seed));
  const live = await signing.live(p, slug, name, git, dir);
  const scopes = Object.keys(dataRecord.state.scopes) as ScopeId[];
  const made = await commitSigned({ git, p, dir, org: slug, record: seed, signer, identity: dataRecord.identity, branch: name, message: `org: sign the ${name} trial for its own name`, baseOverride: dataRecord.state.scopes, force: scopes, ...(live === null ? {} : { live }) });
  if (made.commit === null || made.held.length > 0) {
    throw new UserActionableError("trial-branch-unsigned", `rt switched to ${name} but could not sign it for its own name`, {}, { why: made.held.map((h) => h.why).join(" ") || "Nothing was signed." });
  }
  const push = gitWithRtCredential(["push", "-q", "origin", `HEAD:refs/heads/${name}`], Boolean(token), ENV, { remote });
  const pushed = await p.exec(push.argv, { cwd: dir, env: push.env });
  if (pushed.code !== 0) throw new UserActionableError("trial-branch-failed", `rt signed the ${name} trial but could not publish it`, {}, { next: `rt team publish --team ${slug}`, log: withoutUrls(`${pushed.stdout}\n${pushed.stderr}`.trim()) });
  await recordSignedOrigin({ git, org: slug, identity: dataRecord.identity, branch: name, commit: made.commit });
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
  // A new trial on a signed org is re-signed for its own name, so this Mac must trust the data branch and hold a key.
  const signs = created && trial && orgIsSigned(slug, p.home);
  const signing = opts.signing ?? realOrgSigning();
  const dataRecord = signs && published !== null ? loadTrustRecord(slug, published, p.home) : null;
  const signer = signs ? await signing.signer(p, slug) : null;
  if (signs && (dataRecord === null || signer === null)) {
    throw new UserActionableError("trial-branch-unsigned", "rt cannot sign a trial of this org from this Mac", {}, {
      why: dataRecord === null ? "This Mac does not trust the org's data branch yet, so a trial has nothing to start from." : "This Mac has no signing key for you yet.",
      next: dataRecord === null ? "rt team anchor accept" : "rt team keys register",
    });
  }
  if (created) {
    const own = markerState(p, dir);
    // The clone's own marker and origin's pointer must both name a data branch: otherwise the org has none to start a new branch from.
    if (published === null || own.kind !== "org" || own.dataBranch === null) {
      throw new UserActionableError("trial-branch-not-moved", "The org has no data branch yet to start a new branch from", {}, { why: "You can switch to a branch the conversion script made, or run rt team pull once the org has moved." });
    }
    await createOnRemote(p, dir, name, published, token, remote);
  } else {
    await assertHoldsOrgData(p, dir, name, token, remote);
  }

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
  if (signs && dataRecord !== null && signer !== null) await signTrial(p, slug, dir, name, dataRecord, signer, signing, token, remote);
  // A trial the conversion script made names itself in its marker, so the data branch has to be on record before the copy sits there.
  editTeamLocal(p, slug, (record) => ({ trialBranch: trial ? name : undefined, ...(trial && published !== null && record.dataBranch === undefined ? { dataBranch: published } : {}) }));
  const left = moved.kind === "moved" && moved.left !== undefined && current !== null ? { left: { branch: current, commits: moved.left } } : {};
  return { branch: name, created, trial, ...left };
}
