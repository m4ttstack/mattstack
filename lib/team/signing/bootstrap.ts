import { existsSync, readFileSync } from "fs";
import { isOrgAdmin, roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import { bootstrappedPath, preBumpHeadPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { MARKER_REL, markerLayoutOf } from "./authority.ts";
import { manifestAt } from "./commit-signed.ts";
import { orgStateAt } from "./org-state.ts";
import { mergeBase, revList, type Git } from "./git.ts";
import { manifestHash, manifestPath, signedBytes } from "./manifest.ts";
import { scopesAt } from "./scopes.ts";
import { checkShape } from "./sign-scope.ts";
import { PENDING_MARK, recordSignedOrigin } from "./sign-all.ts";
import { bareKey, fingerprintOf, SignatureCheckUnavailable, verifySig } from "./sshsig.ts";
import type { TrustRecord } from "./trust-store.ts";
import { SIGNED_LAYOUT, type Access, type LiveChecks, type Manifest, type OrgIdentity, type Tri } from "./types.ts";
import { sameUser, type OrgRoles } from "../../../packages/rt-client/src/settings/active-team.ts";

export const BOOTSTRAP_ANCHOR = "This Mac is not anchored to the org, and it could not accept the org's switch to signed data on its own. Ask an org admin to anchor this Mac.";
export const BOOTSTRAP_REANCHOR = "This Mac is not anchored to the org, and it has already been past the org's switch to signed data. Ask an org admin to re-anchor this Mac.";
export const BOOTSTRAP_UNREAD = "rt could not check the org's switch to signed data against the forge right now. It tries again on the next pull.";

const SHA_RE = /^[0-9a-f]{40,64}$/;

/** `skip`: not a conversion by an admin this Mac knew, so a later candidate may be; `no`: one that fails its check, which holds. */
type Verdict = "ok" | "no" | "skip" | "unknown";

async function markerLayout(git: Git, commit: string): Promise<number | null> {
  const r = await git.run(["cat-file", "blob", `${commit}:${MARKER_REL}`]);
  return r.code === 0 ? markerLayoutOf(r.stdout) : null;
}

async function signedMarkerInHistory(git: Git, head: string): Promise<boolean> {
  for (const row of await revList(git, ["--full-history", head, "--", MARKER_REL])) {
    if (((await markerLayout(git, row.sha)) ?? 0) >= SIGNED_LAYOUT) return true;
  }
  return false;
}

/** One signer's live answers, asked once however many scopes they signed. */
class SignerChecks {
  private forge = new Map<string, Promise<string[] | "unknown">>();
  private listed = new Map<string, Promise<Tri>>();
  private push = new Map<string, Promise<Access>>();
  constructor(private readonly live: LiveChecks) {}
  forgeKeys(u: string) {
    if (!this.forge.has(u)) this.forge.set(u, this.live.forgeKeys(u));
    return this.forge.get(u)!;
  }
  keyListed(u: string, key: string) {
    const k = `${u}\n${key}`;
    if (!this.listed.has(k)) this.listed.set(k, this.live.keyListed(u, key));
    return this.listed.get(k)!;
  }
  pushAccess(u: string) {
    if (!this.push.has(u)) this.push.set(u, this.live.pushAccess(u));
    return this.push.get(u)!;
  }
}

async function verifiesAgainst(m: Manifest, keys: string[]): Promise<"ok" | "no" | "unknown"> {
  for (const k of keys) {
    try {
      if ((await fingerprintOf(k)) === m.body.signer.fingerprint && (await verifySig(signedBytes(m.body), m.sig, m.body.signer.username, bareKey(k)))) return "ok";
    } catch (err) {
      if (err instanceof SignatureCheckUnavailable) return "unknown";
    }
  }
  return "no";
}

/**
 * Whether `commit` is a conversion this Mac accepts. It is a candidate when every scope's manifest is a seq-1 link of
 * this org and branch over the files there (a team's naming that commit's org link as its generation), signed by an
 * admin or org owner of `roles` (this Mac's own pre-bump roles); a candidate passes when each signer's key is one the
 * forge lists, it verifies, and the signer still has the key listed and push access.
 */
async function judgeConversion(git: Git, o: { identity: OrgIdentity; branch: string }, commit: string, roles: OrgRoles, live: SignerChecks): Promise<Verdict> {
  const org = await manifestAt(git, commit, "org");
  // The cheap reads first: a link that is not a seq-1 root is never a conversion, so its files are never hashed.
  if (org === null || org.body.seq !== 1 || org.body.prev !== null) return "skip";
  const links = [];
  for (const [scope, snap] of await scopesAt(git, commit)) {
    const m = scope === "org" ? org : await manifestAt(git, commit, scope);
    if (m === null || checkShape({ manifest: m, snapshot: snap, org: o.identity, branch: o.branch, scope, previous: null }) !== null) return "skip";
    if (scope !== "org" && m.body.generation !== manifestHash(org)) return "skip";
    if (!isOrgAdmin(roleOf(m.body.signer.username, roles))) return "skip";
    links.push(m);
  }
  // A conversion verifies against the key directory it carries; one that does not is junk, never a real attempt, so it
  // cannot block the real conversion behind it. A self-consistent forgery still decides, and holds below.
  const own = (await orgStateAt(git, commit)).keys;
  for (const m of links) {
    const verdict = await verifiesAgainst(m, own[Object.keys(own).find((u) => sameUser(u, m.body.signer.username)) ?? ""] ?? []);
    if (verdict !== "ok") return verdict === "unknown" ? "unknown" : "skip";
  }
  for (const m of links) {
    const signer = m.body.signer.username;
    const forge = await live.forgeKeys(signer);
    if (forge === "unknown") return "unknown";
    let key: string | null = null;
    for (const k of forge) {
      try {
        if ((await fingerprintOf(k)) === m.body.signer.fingerprint) key = bareKey(k);
      } catch (err) {
        if (err instanceof SignatureCheckUnavailable) return "unknown";
      }
      if (key !== null) break;
    }
    if (key === null) return "no";
    let verified: boolean;
    try {
      verified = await verifySig(signedBytes(m.body), m.sig, signer, key);
    } catch (err) {
      if (err instanceof SignatureCheckUnavailable) return "unknown";
      verified = false;
    }
    if (!verified) return "no";
    const listed = await live.keyListed(signer, key);
    if (listed === "unknown") return "unknown";
    if (listed === "no") return "no";
    // A member's Mac may never read another person's repo permission; the key check above is then its live check.
    const push = await live.pushAccess(signer);
    if (push === "unknown") return "unknown";
    if (push === "no") return "no";
  }
  return "ok";
}

/**
 * The one trust on first use: a Mac with no record accepts the org's conversion commit when its own pre-bump HEAD's
 * roles name the signer. It runs once per Mac; a Mac past a layout-6 marker in its own history, or with no pre-bump
 * HEAD, holds. Candidates are the commits on the way from where the pre-bump HEAD meets `tip` to `tip` that changed
 * the org manifest at a signed layout, earliest first; one that is not a conversion by an admin this Mac knew is
 * passed over, so a hand edit flipping the marker early never blocks the real conversion, and the first that is one
 * decides. On a failed check it holds and never reads as tampered; a forge it cannot read holds without using up the
 * bootstrap.
 */
export async function bootstrapFromConversion(o: { git: Git; org: string; branch: string; identity: OrgIdentity; tip: string; live: LiveChecks }): Promise<{ record: TrustRecord } | { hold: string }> {
  const { git } = o;
  // A pending marker is one a stop left before the first record was published: that Mac never bootstrapped.
  if (existsSync(bootstrappedPath(o.org)) && !readFileSync(bootstrappedPath(o.org), "utf8").startsWith(PENDING_MARK)) return { hold: BOOTSTRAP_REANCHOR };
  let preBump: string;
  try {
    preBump = readFileSync(preBumpHeadPath(o.org), "utf8").trim();
  } catch {
    return { hold: BOOTSTRAP_ANCHOR };
  }
  if (!SHA_RE.test(preBump) || (await git.run(["cat-file", "-e", `${preBump}^{commit}`])).code !== 0) return { hold: BOOTSTRAP_ANCHOR };
  if (await signedMarkerInHistory(git, preBump)) return { hold: BOOTSTRAP_REANCHOR };
  const roles = (await orgStateAt(git, preBump)).roles;
  const live = new SignerChecks(o.live);
  // From where the pre-bump HEAD meets the tip, so a commit this Mac made and never pushed does not hide the conversion.
  const from = (await mergeBase(git, preBump, o.tip)) ?? preBump;
  const candidates = await revList(git, ["--ancestry-path", "--topo-order", "--reverse", "--full-history", `${from}..${o.tip}`, "--", manifestPath("org")]);
  for (const { sha } of candidates) {
    if (((await markerLayout(git, sha)) ?? 0) < SIGNED_LAYOUT) continue;
    const verdict = await judgeConversion(git, o, sha, roles, live);
    if (verdict === "unknown") return { hold: BOOTSTRAP_UNREAD };
    if (verdict === "ok") return { record: await recordSignedOrigin({ git, org: o.org, identity: o.identity, branch: o.branch, commit: sha, expectAbsent: true }) };
    // The first conversion by an admin this Mac knew decides: one that fails its check holds, never a later re-sign.
    if (verdict === "no") return { hold: BOOTSTRAP_ANCHOR };
  }
  return { hold: BOOTSTRAP_ANCHOR };
}
