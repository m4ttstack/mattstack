import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

import { pluginRootOf } from '../shared/pluginRoot';

/** One org base fill folder a verb binds, outside the pack's own folder. */
export interface BaseScope {
  base: string;
  /** The base pack's root, realpath'd. */
  root: string;
  /** The fill's folder relative to the repo top: the body of a `:(top,literal)`
      pathspec. */
  top: string;
}

interface ScopeValue {
  fillSourcePath?: string | null;
  origin?: 'base';
  base?: string;
}
interface ScopeComposition {
  packDir: string;
  verbs?: {
    name: string;
    props: Record<string, { name: string; values: ScopeValue[] }[]>;
  }[];
}

const inside = (child: string, parent: string) =>
  child === parent || child.startsWith(`${parent}${sep}`);

const outsideRepo = (top: string) =>
  top === '' || top === '..' || top.startsWith(`..${sep}`) || isAbsolute(top);

/** A team-pack copy of a base fill is already in the pack's own scope, so
    only a fill outside the pack adds one. A pipeline stage's props carry no
    `fillSourcePath`, so a stage adds none. */
export async function baseScopesFor(
  composition: ScopeComposition,
  verb: string | null,
  repoRoot: string,
  realpath: (path: string) => Promise<string>
): Promise<BaseScope[]> {
  const scopes = new Map<string, BaseScope>();
  const packDir = await realpath(composition.packDir).catch(
    () => composition.packDir
  );
  for (const v of composition.verbs ?? []) {
    if (verb !== null && v.name !== verb) continue;
    const values = Object.values(v.props ?? {}).flatMap(props =>
      props.flatMap(prop => prop.values)
    );
    for (const value of values) {
      if (value.origin !== 'base' || !value.base || !value.fillSourcePath)
        continue;
      if (inside(value.fillSourcePath, composition.packDir)) continue;
      const pluginRoot = pluginRootOf(value.fillSourcePath);
      if (!pluginRoot) continue;
      const dir = await realpath(dirname(value.fillSourcePath)).catch(
        () => null
      );
      const root = await realpath(pluginRoot).catch(() => null);
      if (!dir || !root) continue;
      if (inside(dir, packDir)) continue;
      const top = relative(repoRoot, dir);
      if (outsideRepo(top)) continue;
      scopes.set(top, { base: value.base, root, top });
    }
  }
  return [...scopes.values()];
}

/** Literal, so a `*`, `?`, `[` or `\` in a folder name is not glob magic. */
export const basePathspec = (scope: BaseScope) => `:(top,literal)${scope.top}`;

/** A repo-top-relative path under a scope's base root, in the
    `base:<name>/<path inside the base pack>` coordinate; any other path is
    returned unchanged. */
export function toBaseCoordinate(
  path: string,
  scopes: BaseScope[],
  repoRoot: string
): string {
  for (const scope of scopes) {
    const rootTop = relative(repoRoot, scope.root);
    if (path.startsWith(`${rootTop}/`))
      return `base:${scope.base}/${path.slice(rootTop.length + 1)}`;
  }
  return path;
}

const FILE_PAIR = 'diff --git ';
const PREFIXED_HEADER =
  /^(--- a\/|\+\+\+ b\/|rename from |rename to |copy from |copy to )(.*)$/;

/** Rewrites the file headers of a repo-path diff (`diff --git`, `--- a/`,
    `+++ b/`, rename and copy lines) through `coordinate`. Only lines between a `diff --git` and its
    first `@@` are headers: a body line can carry the same text. */
export function mapDiffPaths(
  diff: string,
  coordinate: (repoPath: string) => string
): string {
  let inHeader = false;
  return diff
    .split('\n')
    .map(line => {
      if (line.startsWith(FILE_PAIR)) {
        inHeader = true;
        return FILE_PAIR + mapFilePair(line.slice(FILE_PAIR.length));
      }
      if (!inHeader) return line;
      if (line.startsWith('@@')) {
        inHeader = false;
        return line;
      }
      const header = PREFIXED_HEADER.exec(line);
      return header ? header[1] + coordinate(header[2]) : line;
    })
    .join('\n');

  function mapFilePair(pair: string): string {
    if (!pair.startsWith('a/')) return pair;
    const split = splitOf(pair);
    if (split < 0) return pair;
    return `a/${coordinate(pair.slice(2, split))} b/${coordinate(pair.slice(split + 3))}`;
  }
}

/** Where ` b/` starts in `a/<from> b/<to>`. A path can itself hold ` b/`, so
    the even split of an unrenamed file wins over the first match. */
function splitOf(pair: string): number {
  const half = (pair.length - 3) / 2 + 1;
  if (
    Number.isInteger(half) &&
    pair.slice(half, half + 3) === ' b/' &&
    pair.slice(2, half) === pair.slice(half + 3)
  )
    return half;
  return pair.indexOf(' b/');
}

export function rewriteDiffPaths(
  diff: string,
  scopes: BaseScope[],
  repoRoot: string
): string {
  if (scopes.length === 0) return diff;
  return mapDiffPaths(diff, p => toBaseCoordinate(p, scopes, repoRoot));
}

/** An org clone's `org/` folder, beside its `teams/` folder. */
export interface OrgScope {
  /** Relative to the repo top, no trailing slash. */
  top: string;
}

/** Never throws: a pack outside an org clone, or an org folder that does not
    resolve inside the repo, has no org scope. */
export async function orgScopeFor(
  packDir: string,
  repoRoot: string,
  realpath: (path: string) => Promise<string>
): Promise<OrgScope | null> {
  const start = await realpath(packDir).catch(() => packDir);
  for (let dir = start; inside(dir, repoRoot) && dir !== repoRoot;) {
    if (basename(dir) === 'teams') {
      // A team can itself be named `teams`, so a miss keeps walking up.
      const org = await realpath(join(dirname(dir), 'org')).catch(() => null);
      if (org) {
        const top = relative(repoRoot, org);
        return outsideRepo(top) ? null : { top: top.split(sep).join('/') };
      }
    }
    dir = dirname(dir);
  }
  return null;
}

export const orgPathspec = (scope: OrgScope) => `:(top,literal)${scope.top}`;

export const SECRET_DIRS = ['secrets', 'admin-secrets'] as const;

export const secretPathspecs = (scope: OrgScope) =>
  SECRET_DIRS.map(dir => `:(top,literal)${scope.top}/${dir}`);

export const secretExcludes = (scope: OrgScope) =>
  SECRET_DIRS.map(dir => `:(top,exclude,literal)${scope.top}/${dir}`);

/** A repo-top-relative path under the org's `packs/<name>/` in the
    `base:<name>/<path>` coordinate, any other org path as `org:<path>`, and
    anything else unchanged. */
export function toOrgCoordinate(path: string, scope: OrgScope | null): string {
  if (!scope || !path.startsWith(`${scope.top}/`)) return path;
  const rest = path.slice(scope.top.length + 1);
  const pack = /^packs\/([^/]+)\/(.+)$/.exec(rest);
  return pack ? `base:${pack[1]}/${pack[2]}` : `org:${rest}`;
}
