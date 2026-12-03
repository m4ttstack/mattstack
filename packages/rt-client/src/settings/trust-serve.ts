/**
 * Which folder serves each scope of an org: the clone, this Mac's copy of the accepted state, or nothing. File reads
 * only, so the resolver can call it; no git and no subprocess (the test reads this file's source for that).
 */

import { readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { parse } from "jsonc-parser";
import { join } from "path";
import { ORG_STORE_REL, orgDirUnder, teamLocalPathUnder } from "./paths.ts";
import { SIGNED_LAYOUT, type ScopeId } from "./signed-org.ts";
import { trustCopyDirUnder, trustOrgDirUnder, trustRecordPathUnder } from "./trust-paths.ts";

type Link = { manifestHash: string };
/** How a trust record serves one scope; `tree` is granted only for the `HEAD` sha it names. lib/team/signing writes it. */
export type ServeEntry = { mode: "tree"; head: string } | { mode: "copy"; manifestHash: string } | { mode: "held" };
type ServedRecord = { serve: Partial<Record<ScopeId, ServeEntry>>; local: Partial<Record<ScopeId, Link>>; scopes: Partial<Record<ScopeId, Link>> };

const POINTER_REL = ".mattstack.jsonc";
const MARKER_REL = "mattstack/mattstack.jsonc";

function ambientHome(): string {
  return process.env.HOME ?? homedir();
}
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** ino, size and nanosecond times, as readStore keys its cache; null when the file is absent or unreadable. */
function signature(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return null;
  }
}

function cachedRead<T>(cache: Map<string, { sig: string | null; value: T }>, keyPaths: string[], read: () => T): T {
  const key = keyPaths.join("\0");
  const sig = keyPaths.map(signature).join("\0");
  const hit = cache.get(key);
  if (hit !== undefined && hit.sig === sig) return hit.value;
  const value = read();
  if (cache.size > 256) cache.clear();
  cache.set(key, { sig, value });
  return value;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readJsonc(path: string): Record<string, unknown> | null {
  const text = readText(path);
  if (text === null) return null;
  try {
    const v = parse(text, [], { allowTrailingComma: true }) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const markerCache = new Map<string, { sig: string | null; value: number }>();

/** The highest layout either marker file in an org clone names, so a pointer and a folder marker that disagree err toward signed; 0 when neither names one. */
export function markerLayoutAt(dir: string): number {
  const files = [join(dir, POINTER_REL), join(dir, MARKER_REL)];
  return cachedRead(markerCache, files, () => {
    let best = 0;
    for (const f of files) {
      const layout = readJsonc(f)?.layout;
      if (typeof layout === "number" && Number.isInteger(layout) && layout > best) best = layout;
    }
    return best;
  });
}

function markerLayout(h: string, org: string): number {
  return markerLayoutAt(orgDirUnder(h, org));
}

/** The org clone's layout as its marker files name it; the store guard reads it. */
export function orgMarkerLayout(org: string, homeDir: string = ambientHome()): number {
  return markerLayout(homeDir, org);
}

const recordsCache = new Map<string, { sig: string | null; value: boolean }>();

/** Cached by the trust folder's own signature, which changes whenever a record is added or removed. */
function hasAnyRecord(h: string, org: string): boolean {
  const dir = trustOrgDirUnder(h, org);
  return cachedRead(recordsCache, [dir], () => {
    try {
      return readdirSync(dir, { withFileTypes: true }).some((e) => e.isFile() && e.name.endsWith(".json"));
    } catch {
      return false;
    }
  });
}

/** Sticky per Mac: once any trust record exists for the org, a marker set back below SIGNED_LAYOUT never turns signing off. */
export function orgIsSigned(org: string, homeDir: string = ambientHome()): boolean {
  return hasAnyRecord(homeDir, org) || markerLayout(homeDir, org) >= SIGNED_LAYOUT;
}

function gitDir(h: string, org: string): string {
  return join(orgDirUnder(h, org), ".git");
}

/** The branch HEAD names, or null when HEAD is detached, unreadable, or names something git would never write as a branch. */
function headBranch(h: string, org: string): string | null {
  const head = readText(join(gitDir(h, org), "HEAD"))?.trim();
  const m = head === undefined ? null : /^ref: refs\/heads\/(.+)$/.exec(head);
  return m === null ? null : plainBranch(m[1]!);
}

/** A name that can name a trust path: no empty, "." or ".." part, which git never writes and a path would climb on. */
function plainBranch(name: string): string | null {
  return name === "" || name.split("/").some((part) => part === "" || part === "." || part === "..") ? null : name;
}

function packedRef(h: string, org: string, ref: string): string | null {
  const text = readText(join(gitDir(h, org), "packed-refs"));
  if (text === null) return null;
  for (const line of text.split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name === ref && sha !== undefined && SHA_RE.test(sha)) return sha;
  }
  return null;
}

const headCache = new Map<string, { sig: string | null; value: string | null }>();

/** HEAD's commit, from `.git/HEAD`, then the loose ref, then `packed-refs`; cached by those files' signatures. */
export function headSha(org: string, homeDir: string = ambientHome()): string | null {
  const git = gitDir(homeDir, org);
  const branch = headBranch(homeDir, org);
  const files = [join(git, "HEAD"), join(git, "packed-refs"), ...(branch === null ? [] : [join(git, "refs", "heads", branch)])];
  return cachedRead(headCache, files, () => readHeadSha(homeDir, org));
}

function readHeadSha(homeDir: string, org: string): string | null {
  const head = readText(join(gitDir(homeDir, org), "HEAD"))?.trim();
  if (head === undefined) return null;
  if (SHA_RE.test(head)) return head;
  const m = /^ref: (refs\/.+)$/.exec(head);
  if (m === null) return null;
  const loose = readText(join(gitDir(homeDir, org), m[1]!))?.trim();
  if (loose !== undefined && SHA_RE.test(loose)) return loose;
  return packedRef(homeDir, org, m[1]!);
}

/** The branch whose trust record serves this org's clone: HEAD's branch, or for a detached clone the data branch this Mac remembers. */
export function trustRecordBranchOf(org: string, homeDir: string = ambientHome()): string | null {
  return recordBranch(homeDir, org);
}

/** A detached clone reads the record of the data branch this Mac remembers for the org. */
function recordBranch(h: string, org: string): string | null {
  const branch = headBranch(h, org);
  if (branch !== null) return branch;
  const remembered = readJsonc(teamLocalPathUnder(h, org))?.dataBranch;
  return typeof remembered === "string" ? plainBranch(remembered) : null;
}

/**
 * The branch whose record a team pack's pin follows: the data branch (the one this Mac remembers, else the marker's,
 * never this Mac's trial), so a clone on a trial branch keeps its packs at the data branch's accepted state, as an
 * unsigned org's packs stay at the data branch. HEAD's branch only when neither names one and HEAD is not this Mac's
 * trial; otherwise null.
 */
export function pinRecordBranchOf(org: string, homeDir: string = ambientHome()): string | null {
  const local = readJsonc(teamLocalPathUnder(homeDir, org));
  if (typeof local?.dataBranch === "string" && local.dataBranch !== "") return plainBranch(local.dataBranch);
  for (const rel of [POINTER_REL, MARKER_REL]) {
    const named = readJsonc(join(orgDirUnder(homeDir, org), rel))?.dataBranch;
    if (typeof named === "string" && named !== "" && named !== local?.trialBranch) return plainBranch(named);
  }
  // HEAD only when it is not this Mac's trial: a trial never chooses what installs, so none is chosen (packs hold).
  const head = headBranch(homeDir, org);
  return head !== null && head === local?.trialBranch ? null : head;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function entriesAre(v: unknown, ok: (entry: unknown) => boolean): boolean {
  return isPlainObject(v) && Object.values(v).every(ok);
}

function isServeEntry(e: unknown): boolean {
  if (!isPlainObject(e)) return false;
  if (e.mode === "held") return true;
  if (e.mode === "tree") return typeof e.head === "string";
  return e.mode === "copy" && typeof e.manifestHash === "string";
}

const isLink = (l: unknown): boolean => isPlainObject(l) && typeof l.manifestHash === "string";

const recordCache = new Map<string, { sig: string | null; value: ServedRecord | null }>();

/** Null when absent, unreadable or malformed (any serve entry or link of the wrong shape): a reader never throws, and a broken record serves nothing rather than the clone. */
function readServedRecord(h: string, org: string, branch: string): ServedRecord | null {
  const path = trustRecordPathUnder(h, org, branch);
  return cachedRead(recordCache, [path], () => {
    const raw = readJsonc(path);
    const state = raw?.state as Record<string, unknown> | undefined;
    if (raw === null || raw.v !== 1 || raw.org !== org || raw.branch !== branch) return null;
    const serve = raw.serve;
    const local = raw.local ?? {};
    const scopes = state?.scopes;
    if (!entriesAre(serve, isServeEntry) || !entriesAre(local, isLink) || !entriesAre(scopes, isLink)) return null;
    return { serve: serve as ServedRecord["serve"], local: local as ServedRecord["local"], scopes: scopes as ServedRecord["scopes"] };
  });
}

function copyOrNull(h: string, org: string, branch: string, scope: ScopeId, hash: string | undefined): string | null {
  if (hash === undefined) return null;
  try {
    return trustCopyDirUnder(h, org, branch, scope, hash);
  } catch {
    return null;
  }
}

type Served = { root: string | null; record: ServedRecord | null };

/**
 * `copy`: never the clone, even at the granted HEAD. `pinned` (with `copy`): the data branch's record, not a trial's;
 * a reader that installs what it reads elsewhere, as packs install, wants that. `atHead` (with `copy`): only a tree
 * entry granted for the current HEAD, whose copy is then exactly what HEAD holds; anything else is null.
 */
type ServeHow = { copy: boolean; pinned: boolean; atHead?: boolean };
const FROM_CLONE: ServeHow = { copy: false, pinned: false };

function served(h: string, org: string, scope: ScopeId, how: ServeHow = FROM_CLONE): Served {
  if (!orgIsSigned(org, h)) return { root: orgDirUnder(h, org), record: null };
  const copyOnly = how.copy;
  const branch = how.pinned ? pinRecordBranchOf(org, h) : recordBranch(h, org);
  if (branch === null) return { root: null, record: null };
  const record = readServedRecord(h, org, branch);
  const entry = record?.serve[scope];
  if (record === null || entry === undefined) return { root: null, record };
  if (how.atHead && (entry.mode !== "tree" || entry.head !== headSha(org, h))) return { root: null, record };
  if (entry.mode === "tree") {
    if (!copyOnly && entry.head === headSha(org, h)) return { root: orgDirUnder(h, org), record };
    return { root: copyOrNull(h, org, branch, scope, record.local[scope]?.manifestHash ?? record.scopes[scope]?.manifestHash), record };
  }
  if (entry.mode === "copy") return { root: copyOrNull(h, org, branch, scope, entry.manifestHash), record };
  return { root: null, record };
}

/**
 * Unsigned: the clone. Signed: the clone only while HEAD is the sha `tree` was granted for, else the copy of the
 * pending local or accepted link; `held`, a missing or unreadable record, or no branch to read one for: null.
 */
export function servedRoot(org: string, scope: ScopeId, homeDir: string = ambientHome()): string | null {
  return served(homeDir, org, scope).root;
}

/** `rel` is the path as git names it in the clone; null means the scope reads as empty. */
export function servedPath(org: string, scope: ScopeId, rel: string, homeDir: string = ambientHome()): string | null {
  const root = servedRoot(org, scope, homeDir);
  return root === null ? null : join(root, rel);
}

/**
 * The root a team folder is read from. A team the accepted org roles list is its own scope, which the record serves
 * by name; a folder no accepted roles list belongs to the org scope.
 */
export function servedTeamRoot(org: string, team: string, homeDir: string = ambientHome()): string | null {
  return teamRoot(homeDir, org, team, FROM_CLONE);
}

/**
 * The accepted copy a scope's files are read from, never the clone, from the data branch's record (pinRecordBranchOf):
 * a copy, or in tree mode the copy of the same accepted link. For a reader that installs what it reads elsewhere
 * (Claude rules, from the data branch as packs are), so neither a trial branch nor a clone that moves between finding
 * the files and reading them changes what is installed. Unsigned: the clone.
 */
export function acceptedCopyRoot(org: string, scope: ScopeId, homeDir: string = ambientHome()): string | null {
  return served(homeDir, org, scope, { copy: true, pinned: true }).root;
}

/** servedTeamRoot's accepted copy, as acceptedCopyRoot is servedRoot's. */
export function acceptedTeamCopyRoot(org: string, team: string, homeDir: string = ambientHome()): string | null {
  return teamRoot(homeDir, org, team, { copy: true, pinned: true });
}

/**
 * servedTeamRoot, but in tree mode the copy of the same link instead of the clone: what was signed, never a working
 * tree edit made at the granted HEAD. For a reader that runs what it reads (team code).
 */
export function signedTeamRoot(org: string, team: string, homeDir: string = ambientHome()): string | null {
  return teamRoot(homeDir, org, team, { copy: true, pinned: false });
}

/**
 * signedTeamRoot, but only while the team is served from the tree at the HEAD its grant names: then the copy holds
 * exactly what HEAD holds, so a clone file that differs from it is a change not committed yet. Null otherwise.
 */
export function grantedHeadTeamRoot(org: string, team: string, homeDir: string = ambientHome()): string | null {
  if (!orgIsSigned(org, homeDir)) return null;
  return teamRoot(homeDir, org, team, { copy: true, pinned: false, atHead: true });
}

function teamRoot(h: string, org: string, team: string, how: ServeHow): string | null {
  const own = served(h, org, `team:${team}`, how);
  if (own.record === null || own.record.serve[`team:${team}`] !== undefined) return own.root;
  // No entry: a team the served roles list was not checked, so it is held; any other folder is the org scope's.
  const orgRoot = served(h, org, "org", how).root;
  if (orgRoot === null || listedTeams(join(orgRoot, ORG_STORE_REL)).includes(team)) return null;
  return orgRoot;
}

function listedTeams(orgStore: string): string[] {
  const roles = readJsonc(orgStore)?.["mattstack.org"];
  const teams = typeof roles === "object" && roles !== null ? (roles as { teams?: unknown }).teams : undefined;
  return typeof teams === "object" && teams !== null && !Array.isArray(teams) ? Object.keys(teams) : [];
}

/**
 * The team names a reader looks at: the clone's folders, and in a signed org every team the served org roles list too,
 * so a team whose folder the clone lost (or never checked out) is still read from what this Mac accepted. Callers still
 * check each name's served root, which keeps a held team out.
 */
export function teamFolderCandidates(org: string, cloneNames: readonly string[], homeDir: string = ambientHome()): string[] {
  if (!orgIsSigned(org, homeDir)) return [...cloneNames];
  const orgRoot = servedRoot(org, "org", homeDir);
  const listed = orgRoot === null ? [] : listedTeams(join(orgRoot, ORG_STORE_REL));
  return [...new Set([...cloneNames, ...listed])].sort();
}

export function servedTeamPath(org: string, team: string, rel: string, homeDir: string = ambientHome()): string | null {
  const root = servedTeamRoot(org, team, homeDir);
  return root === null ? null : join(root, rel);
}
