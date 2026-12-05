/** A path the history and diff routes name in the org's coordinates: a base
    pack's `base:<name>/<path>` or any other org file's `org:<path>`. */
export const isOrgPath = (path: string) =>
  path.startsWith('base:') || path.startsWith('org:');

/** Where an org path sits in a file tree: under one `org` folder, as the
    org clone lays it out, so it never reads as one of the pack's own. */
export function treePathOf(path: string, root = 'org'): string {
  if (path.startsWith('base:')) return `${root}/packs/${path.slice(5)}`;
  if (path.startsWith('org:')) return `${root}/${path.slice(4)}`;
  return path;
}

/** The folder org files sit under in a tree of `paths`: `org`, unless the
    pack has its own top-level `org` folder there. */
export const orgTreeRoot = (paths: string[]) =>
  paths.some(path => path.startsWith('org/')) ? 'org (shared)' : 'org';
