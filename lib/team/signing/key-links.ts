/**
 * The links a person signs for their own key: a self-service link that changes only their own key directory entry
 * (a new Mac, a reset, a lost Mac), and the re-sign that follows a reset so nothing the old key signed reads as a
 * stale signer.
 */

import { sameUser } from "../../../packages/rt-client/src/settings/active-team.ts";
import { roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import type { Probes } from "../../setup/probes.ts";
import { parseKeyDirectory } from "./authority.ts";
import { commitSigned, manifestAt, orgStateAt, scopeName } from "./commit-signed.ts";
import type { Git } from "./git.ts";
import { mustRun, type GitRunner } from "./git-run.ts";
import { KEYS_REL } from "./manifest.ts";
import { bareKey, type Signer } from "./sshsig.ts";
import type { TrustRecord } from "./trust-store.ts";
import type { AcceptedLink, LiveChecks, ScopeId } from "./types.ts";

type LinkInput = { git: Git; p: Probes; org: string; record: TrustRecord; signer: Signer; live?: Pick<LiveChecks, "forgeKeys"> };

async function stageText(ix: GitRunner, path: string, text: string): Promise<void> {
  const oid = (await mustRun(ix, ["hash-object", "-w", "--stdin"], text)).trim();
  await mustRun(ix, ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`]);
}

function heldError(why: string): Error {
  return new Error(`rt held the key link: ${why.replace(/\.$/, "")}`);
}

/**
 * Adds `publicKey` to `username`'s own entry in the key directory and drops `dropKeys` from it, in a link signed with
 * the new key. Nothing else goes into the commit, whatever else the clone has staged. Returns the commit.
 */
export async function selfServiceKeyLink(o: LinkInput & { username: string; publicKey: string; dropKeys?: string[] }): Promise<string> {
  const orgLink = o.record.local.org ?? o.record.state.scopes.org;
  const role = orgLink === undefined ? null : roleOf(o.username, (await orgStateAt(o.git, orgLink.commit)).roles);
  if (role === null || role.kind === "member" || role.kind === "unknown") throw new Error(`${o.username} holds no role in the org, so rt signs no key link for them`);
  const drop = new Set((o.dropKeys ?? []).map(bareKey));
  const stage = async (ix: GitRunner, head: string): Promise<void> => {
    const shown = await o.git.run(["cat-file", "blob", `${head}:${KEYS_REL}`]);
    const keys = parseKeyDirectory(shown.code === 0 ? shown.stdout : null);
    const name = Object.keys(keys).find((u) => sameUser(u, o.username)) ?? o.username;
    const kept = (keys[name] ?? []).filter((k) => !drop.has(bareKey(k)));
    keys[name] = kept.some((k) => bareKey(k) === bareKey(o.publicKey)) ? kept : [...kept, o.publicKey];
    await stageText(ix, KEYS_REL, `${JSON.stringify(keys, null, 2)}\n`);
  };
  const r = await commitSigned({
    git: o.git,
    p: o.p,
    org: o.org,
    record: o.record,
    signer: o.signer,
    identity: o.record.identity,
    branch: o.record.branch,
    message: `team: ${o.username}'s signing key`,
    stage,
    ...(o.live === undefined ? {} : { live: o.live }),
  });
  if (r.commit === null) throw heldError(r.held[0]?.why ?? `${o.username}'s key entry already reads that way`);
  return r.commit;
}

/**
 * Re-signs, with unchanged files and in one commit, every scope whose latest link (this Mac's own, else the accepted
 * one) the key with `fingerprint` signed. Returns the scopes it signed.
 */
export async function resignScopesSignedBy(o: LinkInput & { fingerprint: string }): Promise<ScopeId[]> {
  const scopes: ScopeId[] = [];
  for (const [scope, link] of Object.entries({ ...o.record.state.scopes, ...o.record.local }) as [ScopeId, AcceptedLink][]) {
    const m = await manifestAt(o.git, link.commit, scope);
    if (m !== null && m.body.signer.fingerprint === o.fingerprint) scopes.push(scope);
  }
  if (scopes.length === 0) return [];
  const r = await commitSigned({
    git: o.git,
    p: o.p,
    org: o.org,
    record: o.record,
    signer: o.signer,
    identity: o.record.identity,
    branch: o.record.branch,
    message: `team: re-sign ${scopes.map(scopeName).join(", ")} with ${o.signer.username}'s new key`,
    stage: async () => {},
    force: scopes,
    ...(o.live === undefined ? {} : { live: o.live }),
  });
  // A scope left unsigned would read as a stale signer elsewhere, so any hold among them is said, even when others signed.
  const held = r.held.find((h) => scopes.includes(h.scope));
  if (held !== undefined) throw heldError(held.why);
  return r.signed.filter((s) => scopes.includes(s));
}
