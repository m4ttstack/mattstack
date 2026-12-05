/** A path the history and diff routes name in the org's coordinates: a base
    pack's `base:<name>/<path>` or any other org file's `org:<path>`. */
export const isOrgPath = (path: string) =>
  path.startsWith('base:') || path.startsWith('org:');

/** Where an org path sits in a file tree: under one `org` folder, as the
    org clone lays it out, so it never reads as one of the pack's own. */
export function treePathOf(path: string): string {
  if (path.startsWith('base:')) return `org/packs/${path.slice(5)}`;
  if (path.startsWith('org:')) return `org/${path.slice(4)}`;
  return path;
}
