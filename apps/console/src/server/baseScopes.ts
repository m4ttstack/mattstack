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
  /^(--- |\+\+\+ |rename from |rename to |copy from |copy to )(.*)$/;

const SIDE_PREFIX: Record<string, string> = { '--- ': 'a/', '+++ ': 'b/' };

const C_ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  '"': '"',
  '\\': '\\',
};
const C_ESCAPED = Object.fromEntries(
  Object.entries(C_ESCAPES).map(([code, char]) => [char, code])
);

/** Git's C-style quoting: escapes, and octal for bytes it will not print. */
function unquoteC(quoted: string): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 1; i < quoted.length - 1; i++) {
    const char = quoted[i]!;
    if (char !== '\\') {
      bytes.push(...encoder.encode(char));
      continue;
    }
    const next = quoted[++i]!;
    const octal = /^[0-7]{3}/.exec(quoted.slice(i));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 2;
    } else bytes.push(...encoder.encode(C_ESCAPES[next] ?? next));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function quoteCIfNeeded(path: string): string {
  const control = (char: string) => char < ' ' || char === '\x7f';
  const chars = [...path];
  if (!chars.some(char => control(char) || char === '"' || char === '\\'))
    return path;
  const body = chars
    .map(char =>
      C_ESCAPED[char] !== undefined
        ? `\\${C_ESCAPED[char]}`
        : control(char)
          ? `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`
          : char
    )
    .join('');
  return `"${body}"`;
}

/** Where the quoted token that opens `text` ends, past its closing quote. */
function quotedEnd(text: string): number {
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i + 1;
  }
  return -1;
}

/** Rewrites the file headers of a repo-path diff (`diff --git`, `--- a/`,
    `+++ b/`, rename and copy lines) through `coordinate`. Only lines between a `diff --git` and its
    first `@@` are headers: a body line can carry the same text. */
export function mapDiffPaths(
  diff: string,
  coordinate: (repoPath: string) => string
): string {
  let inHeader = false;
  // The current file's two paths as git wrote them, and as mapped.
  let sides: {
    from: string;
    to: string;
    mappedFrom: string;
    mappedTo: string;
  } | null = null;
  return diff
    .split('\n')
    .map(line => {
      if (line.startsWith(FILE_PAIR)) {
        inHeader = true;
        sides = splitFilePair(line.slice(FILE_PAIR.length));
        return sides
          ? `${FILE_PAIR}${sides.mappedFrom} ${sides.mappedTo}`
          : line;
      }
      if (!inHeader) return line;
      if (line.startsWith('@@')) {
        inHeader = false;
        return line;
      }
      if (sides && line.startsWith('Binary files '))
        return mapBinary(line, sides);
      const header = PREFIXED_HEADER.exec(line);
      return header
        ? header[1] + mapToken(header[2]!, SIDE_PREFIX[header[1]!] ?? '')
        : line;
    })
    .join('\n');

  /** One path as git wrote it, bare or quoted, behind `prefix`; anything
      else, such as `/dev/null`, passes through. */
  function mapToken(token: string, prefix: string): string {
    const quoted = token.startsWith('"') && token.endsWith('"');
    const path = quoted ? unquoteC(token) : token;
    if (!path.startsWith(prefix)) return token;
    return quoteCIfNeeded(prefix + coordinate(path.slice(prefix.length)));
  }

  /** `a/<from> b/<to>`, either side possibly quoted, split and mapped. */
  function splitFilePair(pair: string) {
    let from: string;
    let to: string;
    if (pair.startsWith('"')) {
      const end = quotedEnd(pair);
      if (end < 0 || pair[end] !== ' ') return null;
      [from, to] = [pair.slice(0, end), pair.slice(end + 1)];
    } else if (!pair.startsWith('a/')) return null;
    else if (pair.endsWith('"')) {
      const split = pair.indexOf(' "b/');
      if (split < 0) return null;
      [from, to] = [pair.slice(0, split), pair.slice(split + 1)];
    } else {
      const split = splitOf(pair);
      if (split < 0) return null;
      [from, to] = [pair.slice(0, split), pair.slice(split + 1)];
    }
    return {
      from,
      to,
      mappedFrom: mapToken(from, 'a/'),
      mappedTo: mapToken(to, 'b/'),
    };
  }

  /** `Binary files <from> and <to> differ`, where either side may be
      `/dev/null`; matched against the file pair's own paths, since a path
      can hold ` and `. */
  function mapBinary(
    line: string,
    sides: { from: string; to: string; mappedFrom: string; mappedTo: string }
  ): string {
    for (const [from, mappedFrom] of [
      [sides.from, sides.mappedFrom],
      [NULL_SIDE, NULL_SIDE],
    ] as const)
      for (const [to, mappedTo] of [
        [sides.to, sides.mappedTo],
        [NULL_SIDE, NULL_SIDE],
      ] as const)
        if (line === `Binary files ${from} and ${to} differ`)
          return `Binary files ${mappedFrom} and ${mappedTo} differ`;
    return line;
  }
}

const NULL_SIDE = '/dev/null';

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
  // A team can be named `teams` and another `org`, so the org is the one
  // beside the outermost `teams` folder, not the first found.
  let found: string | null = null;
  for (let dir = start; inside(dir, repoRoot) && dir !== repoRoot;) {
    if (basename(dir) === 'teams') {
      const org = await realpath(join(dirname(dir), 'org')).catch(() => null);
      if (org) found = org;
    }
    dir = dirname(dir);
  }
  if (!found) return null;
  const top = relative(repoRoot, found);
  return outsideRepo(top) ? null : { top: top.split(sep).join('/') };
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
