/**
 * Reading the four settings store files (RT-47).
 *
 * `readStore` is the shared "raw JSONC → {global, repos}" step every store
 * (user/org/team/machine) goes through before the resolver layers them by scope.
 * It uses jsonc-parser (`parse`) rather than lib/jsonc.ts's stripJsonc: this
 * is the one place in rt that also needs to WRITE these files back with
 * comments/formatting intact (via jsonc-parser's `modify`/`applyEdits`, added
 * alongside `setSetting` in resolve.ts), and both directions should go
 * through the same library. stripJsonc keeps its existing callers.
 *
 * A store file is honest-degrade, not throw-on-read: absent, empty, or
 * malformed all resolve to an empty store rather than crashing a caller that
 * just wants "whatever settings exist" (teammates run version-skewed
 * binaries; a store file with content this rt can't parse must not brick
 * every settings read).
 */

import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from "fs";
import { parse, type ParseError } from "jsonc-parser";
import { join, resolve } from "path";
import { ORG_STORE_REL, orgSettingsPath, orgsDir, teamFolderRel, teamFoldersDir, teamSettingsPath, teamSettingsRel } from "./paths.ts";
import { servedPath, servedTeamPath, servedTeamRoot, teamFolderCandidates } from "./trust-serve.ts";

export interface StoreFile {
  /** Top-level keys other than "repos" — the global scope for this store. */
  global: Record<string, unknown>;
  /** The "repos" object, keyed by repo identity. Empty if absent. */
  repos: Record<string, Record<string, unknown>>;
  /** The path this store was read from (echoed back for provenance). */
  file: string;
  /** False only when the file does not exist at all. */
  exists: boolean;
}

const EMPTY_STORE = (file: string, exists: boolean): StoreFile => ({
  global: {},
  repos: {},
  file,
  exists,
});

/**
 * Reads and parses one settings store file. Never throws:
 *  - missing file → `{ exists: false }`, empty maps.
 *  - present but malformed (parse errors, or a root that isn't a JSON
 *    object) → `{ exists: true }`, empty maps, one console.warn.
 *  - present and well-formed → `{ exists: true }`, split into
 *    `global`/`repos`.
 */
export function readStore(file: string): StoreFile {
  const key = resolve(file);
  const sig = fileSignature(key);
  if (sig === MISSING) {
    storeCache.delete(key);
    return EMPTY_STORE(file, false);
  }
  const hit = sig === null ? undefined : storeCache.get(key);
  if (hit !== undefined && hit.sig === sig) {
    return { global: structuredClone(hit.global), repos: structuredClone(hit.repos), file, exists: true };
  }

  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_STORE(file, false);
    console.warn(`rt: failed to read settings store ${file}, ignoring: ${(err as Error).message}`);
    return EMPTY_STORE(file, true);
  }

  const strict = parseStoreTextStrict(file, raw);
  if (strict === null) {
    storeCache.delete(key);
    return parseStoreText(file, raw);
  }
  if (sig !== null) {
    if (storeCache.size >= STORE_CACHE_LIMIT) storeCache.clear();
    storeCache.set(key, { sig, global: structuredClone(strict.global), repos: structuredClone(strict.repos) });
  }
  return strict;
}

const MISSING = "missing";
const STORE_CACHE_LIMIT = 256;
const storeCache = new Map<string, { sig: string; global: Record<string, unknown>; repos: Record<string, Record<string, unknown>> }>();

/**
 * Nanosecond mtime and ctime, so a same-size rewrite within one millisecond
 * still changes the signature. Null means stat failed for a reason other
 * than absence: the caller reads without caching.
 */
function fileSignature(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? MISSING : null;
  }
}

/** Drops the cached read of `file`, or with no argument every cached store read and the orgs listing. */
export function forgetStoreReads(file?: string): void {
  if (file === undefined) {
    storeCache.clear();
    orgsCache = null;
    return;
  }
  storeCache.delete(resolve(file));
}

/** jsonc-parser recurses per nesting level, so text nested past the stack limit throws; that reads as a parse error. */
function parseJsonc(raw: string, errors: ParseError[]): unknown {
  try {
    return parse(raw, errors, { allowTrailingComma: true });
  } catch {
    errors.push({ error: 1 /* InvalidSymbol */, offset: 0, length: 0 });
    return undefined;
  }
}

/** `readStore`'s parse step, for a caller that already holds the file's text. Never throws. */
export function parseStoreText(file: string, raw: string): StoreFile {
  if (raw.trim() === "") return EMPTY_STORE(file, true);

  const errors: ParseError[] = [];
  const root = parseJsonc(raw, errors);

  if (errors.length > 0 || root === undefined || typeof root !== "object" || Array.isArray(root)) {
    console.warn(`rt: malformed settings store ${file}, ignoring (treating as empty)`);
    return EMPTY_STORE(file, true);
  }

  const { repos, ...global } = root as Record<string, unknown>;
  const reposIsValid = repos !== undefined && typeof repos === "object" && repos !== null && !Array.isArray(repos);

  if (repos !== undefined && !reposIsValid) {
    console.warn(`rt: malformed "repos" section in settings store ${file}, ignoring repo sections (global keys still apply)`);
  }

  const reposValid = reposIsValid ? (repos as Record<string, Record<string, unknown>>) : {};

  return { global, repos: reposValid, file, exists: true };
}

/** `parseStoreText` for a caller that must tell a malformed store from an empty one: null for any parse error, a root that is not an object, or a malformed `repos`. Never warns. */
export function parseStoreTextStrict(file: string, raw: string): StoreFile | null {
  if (raw.trim() === "") return EMPTY_STORE(file, true);
  const errors: ParseError[] = [];
  const root = parseJsonc(raw, errors);
  if (errors.length > 0 || root === null || typeof root !== "object" || Array.isArray(root)) return null;
  const { repos, ...global } = root as Record<string, unknown>;
  if (repos !== undefined && (repos === null || typeof repos !== "object" || Array.isArray(repos))) return null;
  return { global, repos: (repos ?? {}) as Record<string, Record<string, unknown>>, file, exists: true };
}

export const TEAM_NAME_RE = /^[a-z][a-z0-9-]*$/;

/**
 * Org clones on this Mac: folders under orgsDir() that hold
 * mattstack/org/settings.org.jsonc. A folder without that file (a clone
 * mid-setup, or an unrelated directory) is not an org as far as the resolver
 * is concerned.
 *
 * Honest-degrade like readStore, and for a sharper reason: this scan is on the
 * path of EVERY settings resolution, so one bad directory entry must never
 * brick `rt settings` or any reader behind it. A clone that was symlinked in
 * and later moved leaves a dangling symlink here, and the follow-the-link stat
 * that keeps symlinked clones working throws ENOENT on exactly that, so the
 * scan is guarded twice: around the readdir (an unreadable orgs dir means no
 * orgs), and around EACH entry (a dangling link, an EACCES, or a stat that
 * loses a race with a concurrent move skips that entry and leaves the healthy
 * clones intact).
 */
export function listOrgs(): string[] {
  const dir = orgsDir();
  const orgs: string[] = [];
  for (const entry of orgEntries(dir)) {
    try {
      const isDir = entry.kind === "dir" || (entry.kind === "link" && statSync(join(dir, entry.name)).isDirectory());
      if (isDir && existsSync(orgSettingsPath(entry.name))) orgs.push(entry.name);
    } catch (err) {
      console.warn(`rt: skipping unreadable entry ${join(dir, entry.name)}: ${(err as Error).message}`);
    }
  }
  return orgs;
}

interface OrgEntry {
  name: string;
  kind: "dir" | "link" | "other";
}

let orgsCache: { dir: string; sig: string; entries: OrgEntry[] } | null = null;

/** Only the listing is cached: a symlink's target and an org store inside a clone change without touching the orgs dir. */
function orgEntries(dir: string): OrgEntry[] {
  const sig = fileSignature(dir);
  if (sig === MISSING) return [];
  if (sig !== null && orgsCache !== null && orgsCache.dir === dir && orgsCache.sig === sig) return orgsCache.entries;
  let dirents: Dirent[];
  try {
    dirents = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    orgsCache = null;
    console.warn(`rt: failed to list orgs in ${dir}, treating as none: ${(err as Error).message}`);
    return [];
  }
  const entries: OrgEntry[] = dirents.map((d) => ({ name: d.name, kind: d.isDirectory() ? "dir" : d.isSymbolicLink() ? "link" : "other" }));
  orgsCache = sig === null ? null : { dir, sig, entries };
  return entries;
}

/** One org per Mac; with several clones the first by name is the one read. */
export function currentOrg(): string | null {
  return [...listOrgs()].sort()[0] ?? null;
}

export function listTeamFolders(org: string): string[] {
  try {
    return readdirSync(teamFoldersDir(org), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && TEAM_NAME_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * The team folders a reader sees: in a signed org only those whose scope is served, read from where it is served.
 * Writers list the clone's folders with listTeamFolders.
 */
export function listServedTeamFolders(org: string): string[] {
  return teamFolderCandidates(org, listTeamFolders(org)).filter((team) => {
    if (!TEAM_NAME_RE.test(team)) return false;
    const root = servedTeamRoot(org, team);
    return root !== null && existsSync(join(root, teamFolderRel(team)));
  });
}

/** A store read from where its scope is served; a held scope reads as an empty store named by the clone path. */
function readServedStore(path: string | null, clonePath: string): StoreFile {
  return path === null ? EMPTY_STORE(clonePath, false) : readStore(path);
}

/** The org store as readers see it: the accepted state in a signed org, the clone's file otherwise. */
export function readServedOrgStore(org: string): StoreFile {
  return readServedStore(servedPath(org, "org", ORG_STORE_REL), orgSettingsPath(org));
}

export function readServedTeamStore(org: string, team: string): StoreFile {
  return readServedStore(servedTeamPath(org, team, teamSettingsRel(team)), teamSettingsPath(org, team));
}

/** The org store and every team folder's store that exists, for the one org on this Mac. */
export function sharedStoreFiles(): string[] {
  const org = currentOrg();
  if (org === null) return [];
  const teamFiles = listTeamFolders(org).map((team) => teamSettingsPath(org, team));
  return [orgSettingsPath(org), ...teamFiles.filter((file) => existsSync(file))];
}
