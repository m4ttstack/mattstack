import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { MARKER_REL, orgStateFrom, type OrgState } from "./authority.ts";
import { blobs, type Git } from "./git.ts";
import { KEYS_REL } from "./manifest.ts";
import { MAX_FILE_BYTES } from "./scopes.ts";

/**
 * Each path's text at `treeish`, listing only those paths and reading their blobs in one batch; null where a path is
 * absent, not a blob, or larger than a signed file may be.
 */
export async function readTexts(git: Git, treeish: string, paths: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>(paths.map((p) => [p, null]));
  if (paths.length === 0) return out;
  const listed = await git.run(["ls-tree", "-z", "-l", "--full-tree", treeish, "--", ...paths]);
  if (listed.code !== 0) throw new Error(`git ls-tree failed (exit ${listed.code})`);
  const found = new Map<string, string>();
  for (const row of listed.stdout.split("\0")) {
    const m = /^\d+ blob ([0-9a-f]{40,64}) +(\d+)\t(.+)$/.exec(row);
    if (m !== null && Number(m[2]) <= MAX_FILE_BYTES) found.set(m[3]!, m[1]!);
  }
  const wanted = paths.filter((p) => found.has(p));
  const bodies = await blobs(git, wanted.map((p) => found.get(p)!));
  wanted.forEach((p, i) => out.set(p, new TextDecoder().decode(bodies[i]!)));
  return out;
}

export async function orgStateAt(git: Git, treeish: string): Promise<OrgState> {
  const t = await readTexts(git, treeish, [ORG_STORE_REL, MARKER_REL, KEYS_REL]);
  return orgStateFrom({ store: t.get(ORG_STORE_REL)!, marker: t.get(MARKER_REL)!, keys: t.get(KEYS_REL)! });
}
