import { existsSync, readFileSync } from "fs";
import { isOrgAdmin, roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import { bootstrappedPath, preBumpHeadPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { parseMarker } from "../org-marker.ts";
import { MARKER_REL } from "./authority.ts";
import { manifestAt } from "./commit-signed.ts";
import { orgStateAt } from "./org-state.ts";
import { revList, type Git } from "./git.ts";
import { manifestHash, manifestPath, signedBytes } from "./manifest.ts";
import { scopesAt } from "./scopes.ts";
import { checkShape } from "./sign-scope.ts";
import { recordSignedOrigin } from "./sign-all.ts";
import { bareKey, fingerprintOf, SignatureCheckUnavailable, verifySig } from "./sshsig.ts";
import type { TrustRecord } from "./trust-store.ts";
import { SIGNED_LAYOUT, type Access, type LiveChecks, type OrgIdentity, type Tri } from "./types.ts";
import type { OrgRoles } from "../../../packages/rt-client/src/settings/active-team.ts";

export const BOOTSTRAP_ANCHOR = "This Mac is not anchored to the org, and it could not accept the org's switch to signed data on its own. Ask an org admin to anchor this Mac.";
export const BOOTSTRAP_REANCHOR = "This Mac is not anchored to the org, and it has already been past the org's switch to signed data. Ask an org admin to re-anchor this Mac.";
export const BOOTSTRAP_UNREAD = "rt could not check the org's switch to signed data against the forge right now. It tries again on the next pull.";

const SHA_RE = /^[0-9a-f]{40,64}$/;

type Verdict = "ok" | "no" | "unknown";

async function markerLayout(git: Git, commit: string): Promise<number | null> {
  const r = await git.run(["cat-file", "blob", `${commit}:${MARKER_REL}`]);
  const marker = parseMarker(r.code === 0 ? r.stdout : null);
  return marker.kind === "org" ? marker.layout : null;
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

/**
 * Whether `commit` is a conversion this Mac accepts: every scope's manifest is a seq-1 link of this org and branch
 * over the files there (a team's naming that commit's org link as its generation), signed by an admin or org owner of
 * `roles` (this Mac's own pre-bump roles) with a key the forge lists, who still has the key listed and push access.
 */
async function judgeConversion(git: Git, o: { identity: OrgIdentity; branch: string }, commit: string, roles: OrgRoles, live: SignerChecks): Promise<Verdict> {
  const org = await manifestAt(git, commit, "org");
  if (org === null) return "no";
  for (const [scope, snap] of await scopesAt(git, commit)) {
    const m = scope === "org" ? org : await manifestAt(git, commit, scope);
    if (m === null || checkShape({ manifest: m, snapshot: snap, org: o.identity, branch: o.branch, scope, previous: null }) !== null) return "no";
    if (scope !== "org" && m.body.generation !== manifestHash(org)) return "no";
    const signer = m.body.signer.username;
    if (!isOrgAdmin(roleOf(signer, roles))) return "no";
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
 * HEAD, holds. Candidates are the commits on the way from the pre-bump HEAD to `tip` that changed the org manifest at
 * a signed layout, earliest first, so a hand edit flipping the marker early never blocks the real conversion. On a
 * failure it holds and never reads as tampered; a forge it cannot read holds without using up the bootstrap.
 */
export async function bootstrapFromConversion(o: { git: Git; org: string; branch: string; identity: OrgIdentity; tip: string; live: LiveChecks }): Promise<{ record: TrustRecord } | { hold: string }> {
  const { git } = o;
  if (existsSync(bootstrappedPath(o.org))) return { hold: BOOTSTRAP_REANCHOR };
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
  const candidates = await revList(git, ["--ancestry-path", "--topo-order", "--reverse", "--full-history", `${preBump}..${o.tip}`, "--", manifestPath("org")]);
  for (const { sha } of candidates) {
    if (((await markerLayout(git, sha)) ?? 0) < SIGNED_LAYOUT) continue;
    const verdict = await judgeConversion(git, o, sha, roles, live);
    if (verdict === "unknown") return { hold: BOOTSTRAP_UNREAD };
    if (verdict === "ok") return { record: await recordSignedOrigin({ git, org: o.org, identity: o.identity, branch: o.branch, commit: sha }) };
  }
  return { hold: BOOTSTRAP_ANCHOR };
}
