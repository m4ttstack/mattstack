import type { OrgState } from "./authority.ts";
import { orgStateAt } from "./commit-signed.ts";
import { blobRefs, eachBlob, revList, type Git } from "./git.ts";
import { manifestHash, manifestPath, parseManifest, sameFiles } from "./manifest.ts";
import { MAX_FILE_BYTES, scopesAt } from "./scopes.ts";
import type { Manifest } from "./types.ts";

/** An org link with every commit in the history that holds it, newest first. */
type OrgLink = { manifest: Manifest; hash: string; commits: string[] };

/** What teamGeneration reads; the walk passes its own cached reader. */
export type GenerationReads = {
  orgState(commit: string): Promise<OrgState>;
  /** Whether the org files at `commit` are exactly the manifest's. */
  filesMatch(commit: string, manifest: Manifest): Promise<boolean>;
};

export function gitGenerationReads(git: Git): GenerationReads {
  return {
    orgState: (commit) => orgStateAt(git, commit),
    async filesMatch(commit, manifest) {
      const teams = Object.keys((await orgStateAt(git, commit)).roles.teams);
      const snap = (await scopesAt(git, commit, teams)).get("org");
      return snap !== undefined && snap.violations.length === 0 && sameFiles(manifest.body.files, snap.entries);
    },
  };
}

/** Every org link in `from`'s history, `from`'s own first. */
export async function orgLinksBefore(git: Git, from: string): Promise<Map<string, OrgLink>> {
  const path = manifestPath("org");
  const commits = [from, ...(await revList(git, ["--full-history", from, "--", path])).map((r) => r.sha)];
  const refs = await blobRefs(git, commits.map((c) => `${c}:${path}`), MAX_FILE_BYTES);
  const present = refs.flatMap((ref, i) => (ref === null ? [] : [{ ...ref, commit: commits[i]! }]));
  const out = new Map<string, OrgLink>();
  await eachBlob(git, present, (bytes, i) => {
    const manifest = parseManifest(new TextDecoder().decode(bytes));
    if (manifest === null || manifest.body.scope !== "org") return;
    const hash = manifestHash(manifest);
    const link = out.get(hash);
    if (link === undefined) out.set(hash, { manifest, hash, commits: [present[i]!.commit] });
    else if (!link.commits.includes(present[i]!.commit)) link.commits.push(present[i]!.commit);
  });
  return out;
}

/**
 * The hash of the org link that added `team` (or added it back), followed back by prev hash from the org link at
 * `from`, which the caller trusts; each earlier link is bound to it by its hash and to its roles by its files, read at
 * any commit holding it whose files match. Null when `from` does not list the team, or the chain or a link's files
 * cannot be followed back that far. `links` is `orgLinksBefore(git, from)`, which a caller asking for several teams
 * reads once.
 */
export async function teamGeneration(git: Git, from: string, team: string, o: { reads?: GenerationReads; links?: Map<string, OrgLink> } = {}): Promise<string | null> {
  const reads = o.reads ?? gitGenerationReads(git);
  const links = o.links ?? (await orgLinksBefore(git, from));
  const state = async (l: OrgLink): Promise<OrgState | null> => {
    for (const c of l.commits) if (await reads.filesMatch(c, l.manifest)) return reads.orgState(c);
    return null;
  };
  const head = [...links.values()].find((l) => l.commits.includes(from));
  if (head === undefined) return null;
  let link = head;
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
