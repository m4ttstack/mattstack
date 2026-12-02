import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { MARKER_REL, orgStateFrom, type OrgState } from "./authority.ts";
import { blob, blobRefs, eachBlob, lsTree, revList, type Git } from "./git.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles } from "./manifest.ts";
import { MAX_FILE_BYTES, scopesAt } from "./scopes.ts";
import type { Manifest } from "./types.ts";

type OrgLink = { manifest: Manifest; hash: string; commit: string };

async function textsAt(git: Git, commit: string, paths: string[]): Promise<Map<string, string | null>> {
  const tree = new Map((await lsTree(git, commit)).map((e) => [e.path, e]));
  const out = new Map<string, string | null>();
  for (const p of paths) {
    const e = tree.get(p);
    out.set(p, e === undefined || e.type !== "blob" || (e.size ?? 0) > MAX_FILE_BYTES ? null : new TextDecoder().decode(await blob(git, e.oid)));
  }
  return out;
}

/** Every org link in `from`'s history, at the commit where it first appears. */
async function orgLinksBefore(git: Git, from: string): Promise<Map<string, OrgLink>> {
  const path = manifestPath("org");
  const commits = [from, ...(await revList(git, ["--full-history", from, "--", path])).map((r) => r.sha)];
  const refs = await blobRefs(git, commits.map((c) => `${c}:${path}`), MAX_FILE_BYTES);
  const present = refs.flatMap((ref, i) => (ref === null ? [] : [{ ...ref, commit: commits[i]! }]));
  const out = new Map<string, OrgLink>();
  // Newest first, so the last write for a hash is its oldest commit.
  await eachBlob(git, present, (bytes, i) => {
    const manifest = parseManifest(new TextDecoder().decode(bytes));
    if (manifest === null || manifest.body.scope !== "org") return;
    const hash = manifestHash(manifest);
    out.set(hash, { manifest, hash, commit: present[i]!.commit });
  });
  return out;
}

/**
 * The hash of the org link that added `team` (or added it back), followed back by prev hash from the org link at `from`,
 * which the caller trusts; each earlier link is bound to it by its hash and to its roles by its files. Null when `from`
 * does not list the team, or the chain or a link's files cannot be followed back that far.
 */
export async function teamGeneration(git: Git, from: string, team: string): Promise<string | null> {
  const links = await orgLinksBefore(git, from);
  const head = await textsAt(git, from, [manifestPath("org")]);
  const fromManifest = parseManifest(head.get(manifestPath("org")) ?? "");
  if (fromManifest === null) return null;
  const state = async (l: OrgLink): Promise<OrgState | null> => {
    const t = await textsAt(git, l.commit, [ORG_STORE_REL, MARKER_REL, KEYS_REL]);
    const s = orgStateFrom({ store: t.get(ORG_STORE_REL)!, marker: t.get(MARKER_REL)!, keys: t.get(KEYS_REL)! });
    const snap = (await scopesAt(git, l.commit, Object.keys(s.roles.teams))).get("org");
    return snap !== undefined && snap.violations.length === 0 && sameFiles(l.manifest.body.files, snap.entries) ? s : null;
  };
  let link = links.get(manifestHash(fromManifest));
  if (link === undefined) return null;
  const first = await state(link);
  if (first === null || !Object.hasOwn(first.roles.teams, team)) return null;
  for (;;) {
    if (link.manifest.body.prev === null) return link.hash;
    const prev = links.get(link.manifest.body.prev);
    if (prev === undefined) return null;
    const before = await state(prev);
    if (before === null) return null;
    if (!Object.hasOwn(before.roles.teams, team)) return link.hash;
    link = prev;
  }
}
