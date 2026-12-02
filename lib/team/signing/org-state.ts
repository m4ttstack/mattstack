import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { MARKER_REL, orgStateFrom, type OrgState } from "./authority.ts";
import { blob, lsTree, type Git } from "./git.ts";
import { KEYS_REL } from "./manifest.ts";
import { MAX_FILE_BYTES } from "./scopes.ts";

/** Each path's text at `treeish`; null where it is absent, not a blob, or larger than a signed file may be. */
export async function readTexts(git: Git, treeish: string, paths: string[]): Promise<Map<string, string | null>> {
  const tree = new Map((await lsTree(git, treeish)).map((e) => [e.path, e]));
  const out = new Map<string, string | null>();
  for (const p of paths) {
    const e = tree.get(p);
    out.set(p, e === undefined || e.type !== "blob" || (e.size ?? 0) > MAX_FILE_BYTES ? null : new TextDecoder().decode(await blob(git, e.oid)));
  }
  return out;
}

export async function orgStateAt(git: Git, treeish: string): Promise<OrgState> {
  const t = await readTexts(git, treeish, [ORG_STORE_REL, MARKER_REL, KEYS_REL]);
  return orgStateFrom({ store: t.get(ORG_STORE_REL)!, marker: t.get(MARKER_REL)!, keys: t.get(KEYS_REL)! });
}
