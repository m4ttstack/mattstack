/**
 * `rt team recover`: a forge repo admin re-roots an org whose owners and admins have all gone. It runs from a clone with
 * no trust record (the spec's case: an IT admin who never joined) as well as from an anchored one.
 *
 * The prior owners and admins whose loss of access it checks are never read from one unauthenticated manifest: with a
 * trust record they are the roles of the org state this Mac accepted; without one they are every owner and admin any
 * roles block in the tip's history ever named, so a forged newer manifest can add names but never hide a real owner.
 */

import { applyEdits, modify } from "jsonc-parser";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import type { OrgRoles } from "../../packages/rt-client/src/settings/active-team.ts";
import { UserActionableError } from "../errors.ts";
import { childEnv, runCapture } from "../subprocess.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles, serializeManifest, signedBytes } from "./signing/manifest.ts";
import { orgStateAt } from "./signing/org-state.ts";
import { revList, type Git } from "./signing/git.ts";
import { scopesAt } from "./signing/scopes.ts";
import { signScope } from "./signing/sign-scope.ts";
import { commitSignedState, dropSignedState, recordSignedOrigin } from "./signing/sign-all.ts";
import { bareKey, fingerprintOf, verifySig, type Signer } from "./signing/sshsig.ts";
import { applyWalk, loadTrustRecord, StaleWalkError, type TrustRecord } from "./signing/trust-store.ts";
import { walk, type WalkResult } from "./signing/walk.ts";
import type { LiveChecks, OrgIdentity } from "./signing/types.ts";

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
  push?: (dir: string, branch: string) => Promise<void>;
};

/** `teams`: the team owners the recovery carried over from the org's newest signed state. */
export type RecoverResult = { commit: string; record: TrustRecord; priorRoleHolders: string[]; teams: OrgRoles["teams"] };

function refuse(code: string, title: string, why?: string, next?: string): never {
  throw new UserActionableError(code, title, {}, { ...(why === undefined ? {} : { why }), ...(next === undefined ? {} : { next }) });
}

const roleHolders = (roles: OrgRoles): string[] => [...roles.owners, ...roles.admins];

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
  } else {
    for (const { sha } of await revList(git, ["--full-history", tip, "--", ORG_STORE_REL])) add(roleHolders((await orgStateAt(git, sha)).roles));
  }
  return [...names.values()].sort();
}

async function gitPush(dir: string, branch: string): Promise<void> {
  const r = await runCapture(["git", "-C", dir, "push", "-q", "origin", `HEAD:refs/heads/${branch}`], { env: { ...childEnv(), GIT_TERMINAL_PROMPT: "0" }, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `git push failed (exit ${r.exitCode})`);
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
  if (record !== null && record.state.scopes.org?.manifestHash !== manifestHash(prev)) {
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
    refuse("recover-owners-remain", `${stillIn.join(", ")} still ${stillIn.length === 1 ? "has" : "have"} push access to the org's repo`, "Recovery is for an org whose owners and admins are all gone. Ask them to make the change, or remove their access on the forge first.");
  }
  const listed = await live.forgeKeys(o.caller);
  if (listed === "unknown") refuse("recover-unconfirmed", "rt could not read your signing keys from the forge", "Try again in a moment.");
  if (!listed.map(bareKey).includes(bareKey(o.signer.publicKey))) refuse("recover-key-not-listed", "The forge does not list this Mac's signing key for you yet", "Every Mac checks the recovery against the keys the forge lists.", "rt team keys register");
  const signerKeys = Object.entries(atTip.keys).filter(([u]) => u.toLowerCase() === prev.body.signer.username.toLowerCase()).flatMap(([, k]) => k);
  let verified = false;
  for (const k of signerKeys) {
    if ((await fingerprintOf(k).catch(() => null)) === prev.body.signer.fingerprint && (await verifySig(signedBytes(prev.body), prev.sig, prev.body.signer.username, bareKey(k)).catch(() => false))) verified = true;
  }
  if (!verified) refuse("recover-no-signed-state", "The org's newest signed state does not verify against its own key directory", "Pull the org repo, then run this again.");

  const storePath = join(o.dir, ORG_STORE_REL);
  const before = existsSync(storePath) ? readFileSync(storePath, "utf8") : "{}\n";
  const teams = atTip.roles.teams;
  writeFileSync(storePath, applyEdits(before, modify(before, ["mattstack.org"], { owners: o.owners, admins: [], teams }, JSONC_EDIT)));
  writeFileSync(join(o.dir, KEYS_REL), `${JSON.stringify({ [o.caller]: [bareKey(o.signer.publicKey)] }, null, 2)}\n`);
  await must(git, ["add", "--", ORG_STORE_REL, KEYS_REL]);
  const snap = (await scopesAt(git, (await must(git, ["write-tree"])).trim())).get("org")!;
  const link = await signScope({ org: o.identity, branch: o.branch, scope: "org", prev, entries: snap.entries, signer: o.signer });
  writeFileSync(join(o.dir, manifestPath("org")), serializeManifest(link));
  await must(git, ["add", "--", manifestPath("org")]);
  const commit = await commitSignedState(git, o.dir, `org: recover the org for ${o.owners.join(", ")}`);
  // Judged before anything leaves this Mac: with a record, by this Mac's own walk from what it accepted.
  let walked: WalkResult | null = null;
  if (record !== null) {
    walked = await walk({ git, identity: o.identity, branch: o.branch, state: record.state, tip: commit, live, choices: record.choices });
    const outcome = walked.outcomes.org;
    if (outcome?.kind !== "accepted" || outcome.link.commit !== commit) {
      await dropSignedState(git, tip);
      refuse("recover-not-accepted", "This Mac's own check does not accept the recovery, so rt took it back", outcome === undefined ? undefined : `The org reads as ${outcome.kind.replace("-", " ")}.`);
    }
  }
  try {
    await (o.push ?? gitPush)(o.dir, o.branch);
  } catch (err) {
    await dropSignedState(git, tip);
    throw new UserActionableError("recover-push-failed", "rt could not push the recovery, so it took it back and nothing changed", {}, { log: err instanceof Error ? err.message : String(err) });
  }
  let saved: TrustRecord;
  try {
    saved = record !== null && walked !== null ? await recordWalked(o, record, walked, commit) : await recordSignedOrigin({ git, org: o.org, identity: o.identity, branch: o.branch, commit });
  } catch (err) {
    throw new UserActionableError("recover-not-recorded", "rt published the recovery but could not record it on this Mac", {}, {
      why: "Other Macs check it as usual. This Mac catches up on its next pull.",
      next: "rt team pull",
      log: err instanceof Error ? err.message : String(err),
    });
  }
  return { commit, record: saved, priorRoleHolders: prior, teams };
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
