/**
 * The pieces that move an org clone to the folder its marker names, shared by
 * the daemon's `org:move` verb and the no-daemon path of the org.folder step.
 * Record copies go first because the folder is the only thing that remembers
 * the old name; old records go last so an interrupted move leaves every
 * reader keyed on the old folder with its record.
 */

import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync } from "fs";
import { basename, dirname, join } from "path";
import { trustLockPathUnder, trustOrgDirUnder, trustRecordBranch } from "../../packages/rt-client/src/settings/trust-paths.ts";
import type { Probes } from "../setup/probes.ts";
import { withMarkerLock, type MarkerIo } from "./signing/marker-lock.ts";
import { clearInviteMovedFrom, inviteRecordsPath, readInviteMovedFrom } from "./invite-records.ts";
import { readTeamLocal, teamLocalPath, withRecordLock, writeTeamLocal } from "./team-local.ts";

export type RecordPiece = "copied" | "present" | "none";
export interface RecordCopies {
  teams: RecordPiece;
  invites: RecordPiece;
  /** `rt/trust/<org>/`: the trust records and the copies of what this Mac accepted. */
  trust: RecordPiece;
}
export type LocateFn = (newPath: string) => Promise<{ ok: true; moved: boolean } | { ok: false; error: string }>;
export type MoveStage = "records" | "folder" | "index" | "cleanup";
export interface OrgMoveResult {
  ok: boolean;
  from: string;
  to: string;
  records: RecordCopies;
  folderMoved: boolean;
  index: "moved" | "already" | "failed";
  removed: string[];
  stage?: MoveStage;
  error?: string;
}
export type MoveProbes = Pick<Probes, "home" | "exists" | "readFile" | "writeFile" | "mkdirp" | "mkdirExclusive" | "removeDir" | "removeFile" | "chmod" | "rename" | "readDir" | "sleepSync" | "statPath" | "copyFile" | "readlink" | "listDir"> & {
  /** Syncs every file and folder under `path` and its parent, or with `entryOnly` the parent alone; the disk's own fsync when left out. */
  durable?: (path: string, o?: { entryOnly?: boolean }) => void;
};

const gone = (err: unknown) => (err as { code?: string }).code === "ENOENT";

/** An entry that went away meanwhile (a writer's marker or temp file) has nothing left to sync. */
function fsyncPath(path: string): void {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if (gone(err)) return;
    throw err;
  }
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Regular files and folders only; a path the disk does not have (a fake home in tests) has nothing to sync. */
function syncTreeOnDisk(path: string, o: { entryOnly?: boolean } = {}): void {
  if (!existsSync(path)) return;
  const walk = (at: string): void => {
    let kind;
    try {
      kind = lstatSync(at);
    } catch (err) {
      if (gone(err)) return;
      throw err;
    }
    if (kind.isDirectory()) {
      let names: string[] = [];
      try {
        names = readdirSync(at);
      } catch (err) {
        if (!gone(err)) throw err;
      }
      for (const name of names) walk(join(at, name));
    } else if (!kind.isFile()) return;
    fsyncPath(at);
  };
  if (!o.entryOnly) walk(path);
  fsyncPath(dirname(path));
}

/** A copy is durable before it is published, and the new copy before the old one goes, so a crash never leaves neither. */
function durable(p: MoveProbes, path: string, o: { entryOnly?: boolean } = {}): void {
  if (p.durable) p.durable(path, o);
  else syncTreeOnDisk(path, o);
}

const RECORD_MODE = 0o600;
/** Trust folders are this user's alone, as the trust store makes them. */
const TRUST_DIR_MODE = 0o700;

function copyFile(p: MoveProbes, from: string, to: string, transform: (raw: string) => string = (raw) => raw): RecordPiece {
  if (p.exists(to)) return "present";
  const raw = p.readFile(from);
  if (raw === null) return "none";
  p.mkdirp(dirname(to));
  const temp = `${to}.${process.pid}.tmp`;
  p.writeFile(temp, transform(raw), RECORD_MODE);
  p.chmod(temp, RECORD_MODE);
  durable(p, temp);
  p.rename(temp, to);
  durable(p, to);
  return "copied";
}

/** The copied record carries `movedFrom`, the only tie between the new name and the records left under the old one. */
function stampMovedFrom(folder: string): (raw: string) => string {
  return (raw) => {
    let parsed: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    return `${JSON.stringify({ ...parsed, movedFrom: folder }, null, 2)}\n`;
  };
}

/**
 * Whether an entry at `rel` (its parts below the trust folder) is a writer's own: a record lock, a record's temp file
 * or a lock set aside beside the records, or a staging folder beside a scope's hash folders. A copy's own files sit
 * deeper and are carried whatever their names, since a scope may hold a `release.lock`.
 */
function writerArtifact(rel: string[]): boolean {
  const name = rel[rel.length - 1]!;
  // A record (`<branch>.json`) is never an artifact, whatever its branch is called: `release.tmp-preview` is a branch.
  if (rel.length === 1) return trustRecordBranch(name) === null && (name.endsWith(".lock") || name.includes(".tmp-"));
  return rel.length === 4 && rel[0] === "copies" && name.includes(".tmp-");
}

/**
 * rt writes only regular files and folders here; a link or a writer's artifact is never carried. Folders are made
 * private, and a folder that cannot be listed throws, so a copy is never published with a folder left empty.
 */
function copyTree(p: MoveProbes, from: string, to: string, rel: string[] = []): void {
  p.mkdirp(to, TRUST_DIR_MODE);
  for (const name of p.listDir(from)) {
    const src = join(from, name);
    if (p.readlink(src) !== null || writerArtifact([...rel, name])) continue;
    if (p.statPath(src)?.isDirectory) copyTree(p, src, join(to, name), [...rel, name]);
    else p.copyFile(src, join(to, name));
  }
}

/** Ties a copied trust folder to the name it came from, so cleanup finds the old one with no team or invite record. */
const TRUST_MOVED_FROM = "moved-from";

/** A trust record names its org; the copy names the new one. */
function renameTrustRecord(raw: string, folder: string, org: string): string {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value) && (value as { org?: unknown }).org === folder) return `${JSON.stringify({ ...value, org }, null, 2)}\n`;
  } catch {
    // Not a record rt can read: copied as it is, and loading it under the new name refuses it as it would have under the old.
  }
  return raw;
}

/** Copies `rt/trust/<folder>/` whole into a staging folder, renames each record's org, then renames the folder into place, so a reader sees all of it or none. */
function copyTrustFolder(p: MoveProbes, folder: string, org: string): RecordPiece {
  const to = trustOrgDirUnder(p.home, org);
  const from = trustOrgDirUnder(p.home, folder);
  if (p.exists(to)) {
    // Ours from an interrupted run, or a leftover of an older org with this name: the moving org's own state wins.
    if (!p.exists(from) || p.readFile(join(to, TRUST_MOVED_FROM))?.trim() === folder) return "present";
    p.rename(to, `${to}.stale-${Date.now()}`);
  }
  if (!p.exists(from)) return "none";
  const root = dirname(to);
  for (const name of p.readDir(root)) if (name.startsWith(`${org}.`) && name.endsWith(".tmp")) p.removeDir(join(root, name));
  const staging = `${to}.${process.pid}.tmp`;
  copyTree(p, from, staging);
  p.writeFile(join(staging, TRUST_MOVED_FROM), folder, RECORD_MODE);
  for (const name of p.listDir(staging)) {
    if (!name.endsWith(".json")) continue;
    const raw = p.readFile(join(staging, name));
    if (raw !== null) p.writeFile(join(staging, name), renameTrustRecord(raw, folder, org), RECORD_MODE);
  }
  durable(p, staging);
  p.rename(staging, to);
  durable(p, to, { entryOnly: true });
  return "copied";
}

/** `rt/teams/<folder>.json` and `rt/invites/<folder>.json` to `<org>.json`, under the team record lock so a concurrent share or publish cannot land between the read and the copy. With no team record to carry the tie, the invites copy carries it. */
export function copyOrgRecords(p: MoveProbes, folder: string, org: string): RecordCopies {
  if (folder === org) {
    return {
      teams: p.exists(teamLocalPath(p.home, org)) ? "present" : "none",
      invites: p.exists(inviteRecordsPath(p.home, org)) ? "present" : "none",
      trust: p.exists(trustOrgDirUnder(p.home, org)) ? "present" : "none",
    };
  }
  return withRecordLock(p, folder, () => {
    const teams = copyFile(p, teamLocalPath(p.home, folder), teamLocalPath(p.home, org), stampMovedFrom(folder));
    const invites = copyFile(p, inviteRecordsPath(p.home, folder), inviteRecordsPath(p.home, org), teams === "none" ? stampMovedFrom(folder) : undefined);
    return { teams, invites, trust: copyTrustFolder(p, folder, org) };
  });
}

function updatedAtOf(raw: string | null): string {
  try {
    const at = (JSON.parse(raw ?? "") as { updatedAt?: unknown }).updatedAt;
    return typeof at === "string" ? at : "";
  } catch {
    return "";
  }
}

/**
 * Records a writer under the old name created or changed after the records stage copied the folder: carried before the
 * old folder goes, with their branch's scope copies (hash folders never change, so carrying one again is harmless). A
 * record the new name already holds is replaced only by a newer one, so a write under the new name is never undone.
 */
async function carryLateTrustRecords(p: MoveProbes, old: string, org: string, wait: LockWait): Promise<boolean> {
  const from = trustOrgDirUnder(p.home, old);
  const to = trustOrgDirUnder(p.home, org);
  let names: string[];
  try {
    names = p.listDir(from);
  } catch {
    // An old folder that cannot be listed may hold records not yet carried; it stays for a retry.
    return false;
  }
  for (const name of names) {
    const branch = trustRecordBranch(name);
    if (branch === null) continue;
    const carried = await withTrustLocksFor(p, org, [branch], async () => {
      // Under the destination's own record lock, so a writer under the new name cannot land between the compare and the rename.
      const raw = p.readFile(join(from, name));
      // A record that is there but cannot be read may be newer than its copy; the old folder stays for a retry.
      if (raw === null) return !p.exists(join(from, name));
      const renamed = renameTrustRecord(raw, old, org);
      const there = p.readFile(join(to, name));
      // A destination record that is there but cannot be read may be the newer one: both stay for a retry.
      if (there === null && p.exists(join(to, name))) return false;
      if (there !== null && (there === renamed || updatedAtOf(raw) <= updatedAtOf(there))) return true;
      p.mkdirp(to, TRUST_DIR_MODE);
      const copies = join("copies", name.slice(0, -".json".length));
      if (p.exists(join(from, copies))) copyTree(p, join(from, copies), join(to, copies), copies.split("/"));
      const temp = join(to, `${name}.${process.pid}.tmp`);
      p.writeFile(temp, renamed, RECORD_MODE);
      p.rename(temp, join(to, name));
      return true;
    }, wait).catch(() => false);
    if (!carried) return false;
  }
  return true;
}

/** Every branch a trust folder holds a record or a record lock for. */
function trustBranchesIn(p: MoveProbes, folder: string): string[] {
  const names = p.listDir(folder);
  const branches = names.map((n) => trustRecordBranch(n.endsWith(".json.lock") ? n.slice(0, -".lock".length) : n)).filter((b): b is string => b !== null);
  return [...new Set(branches)];
}

/** Removes the records a copied `<org>.json` says it came from, once no folder of that name is left, and clears the tie. A record with no `movedFrom` is never touched. */
export async function cleanupMovedRecords(p: MoveProbes, org: string, folderExists: (name: string) => boolean, wait: LockWait = { tries: LOCK_TRIES, waitMs: LOCK_WAIT_MS }): Promise<string[]> {
  const teamsTie = readTeamLocal(p, org).movedFrom;
  const trustTie = p.readFile(join(trustOrgDirUnder(p.home, org), TRUST_MOVED_FROM))?.trim() || undefined;
  const old = teamsTie ?? readInviteMovedFrom(p, org) ?? trustTie;
  if (old === undefined || old === org || folderExists(old)) return [];
  const oldTrust = trustOrgDirUnder(p.home, old);
  // Carried first: a trust record that cannot be read stops the whole cleanup, so the tie and every old record stay.
  if (p.exists(oldTrust) && !(await carryLateTrustRecords(p, old, org, wait))) return [];
  const removed: string[] = [];
  if (p.exists(oldTrust)) {
    // Under every old-name record lock: a writer still on the old name holds its marker inside this folder.
    let branches: string[];
    try {
      branches = trustBranchesIn(p, oldTrust);
    } catch {
      return removed;
    }
    const removedOld = await withTrustLocksFor(p, old, branches, async () => {
      // Carried again under the old name's locks: a writer that saved there after the first carry is not lost with the folder.
      if (!(await carryLateTrustRecords(p, old, org, wait))) return false;
      durable(p, trustOrgDirUnder(p.home, org));
      // Right before the delete: a branch that appeared after the locks were chosen, even during the carry, has a writer
      // this cleanup holds no lock against, so the folder is left for the next cleanup.
      let now: string[];
      try {
        now = trustBranchesIn(p, oldTrust);
      } catch {
        return false;
      }
      if (now.some((b) => !branches.includes(b))) return false;
      p.removeDir(oldTrust);
      // removeDir swallows a failure; only a folder that is really gone lets the records and ties go.
      return !p.exists(oldTrust);
    }, wait).catch(() => false);
    if (!removedOld) return removed;
    removed.push(oldTrust);
  }
  // The new name's records are durable before the old ones they were copied from go.
  for (const path of [teamLocalPath(p.home, org), inviteRecordsPath(p.home, org)]) if (p.exists(path)) durable(p, path);
  for (const path of [teamLocalPath(p.home, old), inviteRecordsPath(p.home, old)]) {
    if (!p.exists(path)) continue;
    p.removeFile(path);
    removed.push(path);
  }
  const trustRoot = dirname(oldTrust);
  for (const name of p.readDir(trustRoot)) {
    if (!name.startsWith(`${org}.stale-`)) continue;
    p.removeDir(join(trustRoot, name));
    removed.push(join(trustRoot, name));
  }
  if (trustTie !== undefined) p.removeFile(join(trustOrgDirUnder(p.home, org), TRUST_MOVED_FROM));
  withRecordLock(p, org, () => {
    // writeTeamLocal creates the file, so a move that copied only invites must not reach it.
    if (teamsTie !== undefined) {
      const { movedFrom: _movedFrom, ...rest } = readTeamLocal(p, org);
      writeTeamLocal(p, org, rest);
    }
    clearInviteMovedFrom(p, org);
  });
  return removed;
}

/**
 * A relocation that found nothing to move is done: rt never registered the
 * clone, the row already carries the path, or the repo's index row names
 * another checkout that still exists (a working copy of the org repo). An org
 * clone and a working checkout of the same remote are both legitimate, and
 * the row stays with the checkout. Everything else is a failure.
 */
export function classifyLocate(error: string): "done" | "failed" {
  return error.startsWith("nothing-lost:") || error.startsWith("old-path-exists:") ? "done" : "failed";
}

function folderExistsBeside(p: MoveProbes, roots: string[]): (name: string) => boolean {
  return (name) => roots.some((root) => p.exists(`${root}/${name}`));
}

const LOCK_WAIT_MS = 50;
const LOCK_TRIES = 200;

export type LockWait = { tries: number; waitMs: number };

/** The move's files for the trust store's record lock, through probes; trust folders stay private. */
function moveIo(p: MoveProbes): MarkerIo {
  return {
    readDir: (path) => p.listDir(path),
    exists: (path) => p.exists(path),
    readFile: (path) => p.readFile(path),
    writeFile: (path, data) => p.writeFile(path, data, RECORD_MODE),
    mkdirp: (path) => p.mkdirp(path, TRUST_DIR_MODE),
    rename: (from, to) => p.rename(from, to),
    removeFile: (path) => p.removeFile(path),
  };
}

/**
 * Holds every record lock in `trust/<folder>/` while `fn` runs, so a trust writer never lands between the copy of its
 * folder and the copy of its record: the trust store's own record lock (`withMarkerLock`), one record at a time.
 */
async function withTrustLocks<T>(p: MoveProbes, folder: string, fn: () => T | Promise<T>, wait: LockWait = { tries: LOCK_TRIES, waitMs: LOCK_WAIT_MS }): Promise<T> {
  const dir = trustOrgDirUnder(p.home, folder);
  const branches = p.exists(dir) ? p.listDir(dir).map(trustRecordBranch).filter((b): b is string => b !== null) : [];
  return withTrustLocksFor(p, folder, branches, fn, wait);
}

/** Holds the record locks of `branches` in `trust/<folder>/`, one after another, while `fn` runs. */
async function withTrustLocksFor<T>(p: MoveProbes, folder: string, branches: string[], fn: () => T | Promise<T>, wait: LockWait): Promise<T> {
  const hold = async (i: number): Promise<T> => {
    if (i === branches.length) return fn();
    const branch = branches[i]!;
    return withMarkerLock(moveIo(p), trustLockPathUnder(p.home, folder, branch), () => hold(i + 1), {
      tries: wait.tries,
      waitMs: wait.waitMs,
      busy: () => new Error(`could not lock the ${folder} trust record for ${branch}: another writer still holds it`),
    });
  };
  return hold(0);
}

export async function runOrgMove(p: MoveProbes, req: { from: string; to: string; locate: LocateFn; lockWait?: LockWait }): Promise<OrgMoveResult> {
  const folder = basename(req.from);
  const org = basename(req.to);
  const base: OrgMoveResult = { ok: false, from: req.from, to: req.to, records: { teams: "none", invites: "none", trust: "none" }, folderMoved: false, index: "failed", removed: [] };
  const fail = (stage: MoveStage, error: string): OrgMoveResult => ({ ...base, ok: false, stage, error });

  if (req.from !== req.to && p.exists(req.to) && p.exists(req.from)) return fail("folder", `${req.to} already exists`);

  try {
    base.records = folder === org ? copyOrgRecords(p, folder, org) : await withTrustLocks(p, folder, () => copyOrgRecords(p, folder, org), req.lockWait);
  } catch (err) {
    return fail("records", err instanceof Error ? err.message : String(err));
  }

  if (req.from !== req.to && !p.exists(req.to)) {
    try {
      p.mkdirp(dirname(req.to));
      p.rename(req.from, req.to);
      base.folderMoved = true;
    } catch (err) {
      return fail("folder", err instanceof Error ? err.message : String(err));
    }
  }

  let located: Awaited<ReturnType<LocateFn>>;
  try {
    located = await req.locate(req.to);
  } catch (err) {
    return fail("index", err instanceof Error ? err.message : String(err));
  }
  if (located.ok) base.index = located.moved ? "moved" : "already";
  else if (classifyLocate(located.error) === "done") base.index = "already";
  else return fail("index", located.error);

  try {
    base.removed = await cleanupMovedRecords(p, org, folderExistsBeside(p, [dirname(req.from), dirname(req.to)]), req.lockWait);
  } catch (err) {
    return fail("cleanup", err instanceof Error ? err.message : String(err));
  }
  return { ...base, ok: true };
}
