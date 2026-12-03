/**
 * What every org-clone writer needs to reach the choke points: this Mac's signer, the forge checks, the trust record
 * and the org's identity, read once per call. `commitInOrg` and `pullOrg` are the doors the verbs use; the choke
 * points themselves stay `commitSigned` and `checkedPull`.
 */

import { join } from "path";
import { orgIsSigned } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import { UserActionableError } from "../../errors.ts";
import { orgDirUnder } from "../../rt-paths.ts";
import type { Probes } from "../../setup/probes.ts";
import { parseOriginUrl } from "../../setup/team-settings.ts";
import { checkedOutBranch } from "../org-branch.ts";
import { storedForgeToken } from "../stored-forge-token.ts";
import { readTeamLocal } from "../team-local.ts";
import { orgIdentityOf } from "./anchor.ts";
import { checkedPull, type CheckedPull } from "./checked-pull.ts";
import { commitSigned, scopeName, type CommitSignedInput, type CommitSignedResult, type HeldScope } from "./commit-signed.ts";
import { forgeRefOf } from "./forge-call.ts";
import { gitAt, type Git } from "./git.ts";
import { createRealSigningKeySeam, keychainSigner, readSigningKey } from "./keychain-key.ts";
import { realLiveChecks } from "./live-checks.ts";
import { scopeOfManifestPath } from "./manifest.ts";
import type { RebaseStep } from "./resign-rebase.ts";
import type { Signer } from "./sshsig.ts";
import { forgetUndoneSign, loadTrustRecord, type TrustRecord } from "./trust-store.ts";
import type { LiveChecks, OrgIdentity, Outcome, ScopeId } from "./types.ts";

/** This Mac's signer and forge checks for an org; tests pass their own. */
export type OrgSigning = {
  /** Null on a Mac with no signing key or no recorded username: it never signs, so its writes into signed scopes hold. */
  signer(p: Probes, org: string): Promise<Signer | null>;
  /** Null where the forge cannot be asked from this Mac. `dir` is the clone, whose origin names the forge. */
  live(p: Probes, org: string, branch: string, git: Git, dir: string): Promise<LiveChecks | null>;
};

function originOf(p: Probes, dir: string): string | null {
  const config = p.readFile(join(dir, ".git", "config"));
  return config === null ? null : parseOriginUrl(config);
}

export function realOrgSigning(): OrgSigning {
  return {
    async signer(p, org) {
      const username = readTeamLocal(p, org).forgeUsername ?? null;
      if (username === null) return null;
      const seam = createRealSigningKeySeam();
      if ("absent" in (await readSigningKey(seam))) return null;
      return keychainSigner(seam, username);
    },
    async live(p, org, branch, git, dir) {
      const remote = originOf(p, dir);
      if (remote === null) return null;
      const ref = forgeRefOf(remote, await storedForgeToken(p, remote));
      return ref === null ? null : realLiveChecks(p, ref, branch, git);
    },
  };
}

export type OrgContext = {
  dir: string;
  git: Git;
  branch: string;
  identity: OrgIdentity;
  record: TrustRecord | null;
  signer: Signer | null;
  signed: boolean;
};

const NO_IDENTITY: OrgIdentity = { host: "", path: "" };

/** `dir` defaults to the org's clone under this Mac's home. An unsigned org reads no key and asks no forge. */
export async function orgContext(p: Probes, org: string, o: { dir?: string; signing?: OrgSigning } = {}): Promise<OrgContext> {
  const dir = o.dir ?? orgDirUnder(p.home, org);
  const git = gitAt(dir);
  const signed = orgIsSigned(org, p.home);
  // An unsigned org's plain commit reads no branch, so a verb's git calls stay as they were; a pull reads its own.
  if (!signed) return { dir, git, branch: "", identity: NO_IDENTITY, record: null, signer: null, signed };
  const branch = await checkedOutBranch(p, dir);
  if (branch === null) throw new UserActionableError("org-detached", `Your copy of the ${org} org has no branch checked out, so rt signed nothing`);
  const record = loadTrustRecord(org, branch, p.home);
  // The identity this Mac anchored to. With no record nothing signs and the check holds, so the origin's is only a label.
  const remote = originOf(p, dir);
  const identity = record?.identity ?? (remote === null ? null : orgIdentityOf(remote)) ?? NO_IDENTITY;
  const signing = o.signing ?? realOrgSigning();
  return { dir, git, branch, identity, record, signer: await signing.signer(p, org), signed };
}

/** Commits in the org clone through `commitSigned`; extra options pass straight through. */
export async function commitInOrg(
  p: Probes,
  org: string,
  o: { message: string; paths?: string[]; dir?: string; signing?: OrgSigning } & Pick<CommitSignedInput, "stage" | "baseOverride" | "force" | "noGpgSign">,
): Promise<CommitSignedResult> {
  const c = await orgContext(p, org, o);
  const live = c.signed ? await (o.signing ?? realOrgSigning()).live(p, org, c.branch, c.git, c.dir) : null;
  return commitSigned({
    git: c.git,
    p,
    dir: c.dir,
    org,
    record: c.record,
    signer: c.signer,
    identity: c.identity,
    branch: c.branch,
    message: o.message,
    ...(o.paths === undefined ? {} : { paths: o.paths }),
    ...(live === null ? {} : { live }),
    ...(o.stage === undefined ? {} : { stage: o.stage }),
    ...(o.baseOverride === undefined ? {} : { baseOverride: o.baseOverride }),
    ...(o.force === undefined ? {} : { force: o.force }),
    ...(o.noGpgSign ? { noGpgSign: true } : {}),
  });
}

/** Moves the org clone through `checkedPull`; `fetch` brings origin's tip to `tipRef` (the remote-tracking branch by default). */
/**
 * A verb's commit that must land whole: when the signing step held any scope, a commit it made for the rest is taken
 * back (its changes stay staged) and the hold is thrown, so a verb that fails leaves no partial commit behind.
 */
export async function commitInOrgWhole(p: Probes, org: string, o: Parameters<typeof commitInOrg>[2]): Promise<CommitSignedResult> {
  const made = await commitInOrg(p, org, o);
  if (made.held.length === 0) return made;
  if (made.commit !== null) {
    const c = await orgContext(p, org, o);
    const head = (await c.git.run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
    const manifests = (await c.git.run(["diff", "--name-only", "--no-renames", `${made.commit}~1`, made.commit])).stdout.split("\n").filter((f) => scopeOfManifestPath(f) !== null);
    if (head === made.commit && (await p.exec(["git", "reset", "-q", "--soft", `${made.commit}~1`], { cwd: c.dir })).code === 0) {
      // The manifests the commit signed go with it; the next commit signs its own.
      if (manifests.length > 0) {
        await p.exec(["git", "reset", "-q", "--", ...manifests], { cwd: c.dir });
        await p.exec(["git", "checkout", "-q", "HEAD", "--", ...manifests], { cwd: c.dir });
      }
      await forgetUndoneSign({ git: c.git, org, branch: c.branch, undone: made.commit });
    }
  }
  throw heldCommitError(made.held);
}

export async function pullOrg(p: Probes, org: string, o: { fetch: () => Promise<void>; tipRef?: string; rebase?: RebaseStep; dir?: string; signing?: OrgSigning; autostash?: boolean; unsignedRebase?: RebaseStep }): Promise<CheckedPull> {
  const c = await orgContext(p, org, o);
  const signing = o.signing ?? realOrgSigning();
  const branch = c.signed ? c.branch : ((await checkedOutBranch(p, c.dir)) ?? "");
  // A copy unsigned on disk may be pulling the org's conversion, which the bootstrap judges against the forge; the
  // forge is asked only if the check runs, so an unsigned org's pull reads no token.
  const remote = originOf(p, c.dir);
  const identity = c.signed ? c.identity : ((remote === null ? null : orgIdentityOf(remote)) ?? NO_IDENTITY);
  const live = c.signed ? await signing.live(p, org, c.branch, c.git, c.dir) : branch === "" ? null : lazyLive(() => signing.live(p, org, branch, c.git, c.dir));
  return checkedPull({
    p,
    org,
    dir: c.dir,
    branch,
    identity,
    live,
    signer: c.signer,
    fetch: o.fetch,
    ...(o.tipRef === undefined ? {} : { tipRef: o.tipRef }),
    ...(c.signed ? (o.rebase === undefined ? {} : { rebase: o.rebase }) : (o.unsignedRebase ?? o.rebase) === undefined ? {} : { rebase: (o.unsignedRebase ?? o.rebase)! }),
    ...(o.autostash ? { autostash: true } : {}),
  });
}

/** Live checks made on first use; where they cannot be made, every answer is "unknown", so the check holds. */
export function lazyLive(make: () => Promise<LiveChecks | null>): LiveChecks {
  let made: Promise<LiveChecks | null> | null = null;
  const get = () => (made ??= make());
  return {
    keyListed: async (u, k) => (await get())?.keyListed(u, k) ?? "unknown",
    forgeKeys: async (u) => (await get())?.forgeKeys(u) ?? "unknown",
    pushAccess: async (u) => (await get())?.pushAccess(u) ?? "unknown",
    repoAdmin: async (u) => (await get())?.repoAdmin(u) ?? "unknown",
    wasTip: async (c, since) => (await get())?.wasTip(c, since) ?? "unknown",
  };
}

function lowerFirst(s: string): string {
  return s.length > 0 ? `${s[0]!.toLowerCase()}${s.slice(1)}` : s;
}

/** "rt held the commit: the widgets team was changed outside mattstack, ..." for the first held scope. */
export function heldSentence(verb: string, why: string): string {
  return `rt held the ${verb}: ${lowerFirst(why.trim()).replace(/\.$/, "")}`;
}

export function heldCommitError(held: HeldScope[]): UserActionableError {
  const first = held[0]!;
  const others = held.length > 1 ? ` (and ${held.length - 1} more)` : "";
  return new UserActionableError("org-commit-held", `${heldSentence("commit", first.why)}${others}`, { held: held.map((h) => h.scope) }, {
    log: held.map((h) => `${h.scope}: ${h.why}`).join("\n"),
  });
}

/** Why a scope a pull integrated still serves its last accepted copy: "rt held the widgets team: it was changed outside mattstack, ...". */
export function scopeHeldSentence(scope: ScopeId, kind: Outcome["kind"]): string {
  const held = (why: string) => `rt held ${scopeName(scope)}: ${why}`;
  if (kind === "tampered") return held("it was changed outside mattstack, so rt keeps the last copy it checked until an owner's rt puts it back");
  if (kind === "stale-signer") return held("its latest change was signed by someone who no longer has access, so rt keeps the last copy it checked until an owner runs rt team review");
  if (kind === "rewound") return held("the org's history was rewritten, so rt waits for an owner to restore it");
  if (kind === "waiting") return held("its latest change waits for another change rt has not seen yet");
  if (kind === "cant-bridge") return held("rt cannot connect its latest change to the last copy it checked");
  return held("rt could not check its latest change");
}
