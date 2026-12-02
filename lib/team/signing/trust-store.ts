import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "fs";
import { warn } from "../../ui/warn.ts";
import { dirname, join } from "path";
import { TRUST_LOCK_OWNER, trustBranchDir, trustCopyDir, trustLockPath, trustRecordPath, trustRecordPathUnder, trustScopeDir } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { sha256Hex } from "./canonical.ts";
import { blobs, isAncestor, lsTree, type Git } from "./git.ts";
import { manifestHash, manifestPath, parseManifest } from "./manifest.ts";
import { scopeDirName, type AcceptedLink, type Manifest, type OrgIdentity, type Outcome, type ScopeId, type TrustState } from "./types.ts";
import type { Choice } from "./walk.ts";

import { pinRecordBranchOf, type ServeEntry } from "../../../packages/rt-client/src/settings/trust-serve.ts";

export type { ServeEntry };

export type Adoption = { scope: ScopeId; kind: "fork" | "merge" | "restore"; keep: string; at: string; by: string };

/**
 * `state.scopes` is what the remote has that this Mac accepted; `local` is this Mac's own signed, unpushed links;
 * `choices` feed the walk.
 */
export type TrustRecord = {
  v: 1;
  org: string;
  branch: string;
  identity: OrgIdentity;
  state: TrustState;
  local: Partial<Record<ScopeId, AcceptedLink>>;
  outcomes: Partial<Record<ScopeId, Outcome>>;
  serve: Partial<Record<ScopeId, ServeEntry>>;
  adopted: Adoption[];
  choices: Choice[];
  updatedAt: string;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function malformed(path: string, why: string): Error {
  return new Error(`the trust record at ${path} cannot be read (${why}); rt will not treat it as absent`);
}

/** Null only when no record exists; a record that is there but unreadable throws, so it never reads as "not anchored". */
export function loadTrustRecord(org: string, branch: string, home?: string): TrustRecord | null {
  const path = home === undefined ? trustRecordPath(org, branch) : trustRecordPathUnder(home, org, branch);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw malformed(path, "not JSON");
  }
  if (!isObject(raw) || raw.v !== 1) throw malformed(path, "unknown version");
  if (raw.org !== org || raw.branch !== branch) throw malformed(path, "it names another org or branch");
  const state = raw.state;
  if (!isObject(state) || typeof state.start !== "string" || typeof state.mark !== "string" || !Array.isArray(state.foreign) || !isObject(state.scopes) || !isObject(state.anchored)) throw malformed(path, "no trust state");
  if (!isObject(raw.identity) || !isObject(raw.local) || !isObject(raw.outcomes) || !isObject(raw.serve) || !Array.isArray(raw.adopted) || !Array.isArray(raw.choices) || typeof raw.updatedAt !== "string") throw malformed(path, "a field is missing");
  return raw as unknown as TrustRecord;
}

/** Writes every byte (a write may take only part), then syncs; a write that makes no progress throws. */
function writeDurably(path: string, data: string | Uint8Array, mode = 0o600): void {
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  const fd = openSync(path, "w", mode);
  try {
    for (let off = 0; off < bytes.length; ) {
      const n = writeSync(fd, bytes, off, bytes.length - off);
      if (n <= 0) throw new Error(`no progress writing ${path}`);
      off += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A rename is durable only once its folder is synced. */
function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A reader sees the old record or the new one, never part of either. */
export function saveTrustRecord(record: TrustRecord): void {
  writeTrustRecordText(record.org, record.branch, `${JSON.stringify(record, null, 2)}\n`);
}

/** The record file's text as it is on disk, or null when there is none; a record that cannot be read throws. */
export function readTrustRecordText(org: string, branch: string): string | null {
  try {
    return readFileSync(trustRecordPath(org, branch), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Whether a record file is there, readable or not. */
export function trustRecordPresent(org: string, branch: string): boolean {
  return existsSync(trustRecordPath(org, branch));
}

/** Removes a record and its branch's copies, under the record lock. */
export async function forgetTrustRecord(org: string, branch: string): Promise<void> {
  await withTrustLock(org, branch, () => {
    rmSync(trustRecordPath(org, branch), { force: true });
    rmSync(trustBranchDir(org, branch), { recursive: true, force: true });
  });
}

/** Puts a record's exact text back, as atomically as a save; the caller holds the record lock. */
export function writeTrustRecordText(org: string, branch: string, text: string): void {
  const path = trustRecordPath(org, branch);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A folder made before copies were private is narrowed on the next save.
  chmodSync(dirname(path), 0o700);
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeDurably(tmp, text);
    renameSync(tmp, path);
    syncDir(dirname(path));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Writes the scope's signed files at `commit` and its manifest into the hash folder, at their paths in the clone.
 * The files are checked against the manifest first, and the folder appears whole through a rename, so a copy that
 * exists is complete.
 */
export async function writeScopeCopy(git: Git, org: string, branch: string, scope: ScopeId, commit: string, hash: string): Promise<void> {
  const dest = trustCopyDir(org, branch, scope, hash);
  // An existing copy may be one whose folder sync failed after its rename; syncing again is cheap and makes it durable.
  if (existsSync(dest)) {
    syncDir(dirname(dest));
    return;
  }
  const tree = new Map((await lsTree(git, commit)).map((e) => [e.path, e]));
  const manifestEntry = tree.get(manifestPath(scope));
  if (manifestEntry === undefined) throw new Error(`${commit} holds no ${scope} manifest to copy`);
  const files = [{ path: manifestPath(scope), mode: "100644", oid: manifestEntry.oid, sha256: null as string | null }];
  const [manifestBytes] = await blobs(git, [manifestEntry.oid]);
  const manifest = parseManifest(new TextDecoder().decode(manifestBytes));
  if (manifest === null || manifestHash(manifest) !== hash) throw new Error(`the ${scope} manifest at ${commit} is not ${hash}`);
  for (const f of manifest.body.files) {
    const e = tree.get(f.path);
    if (e === undefined || e.type !== "blob") throw new Error(`${f.path} is missing at ${commit}`);
    files.push({ path: f.path, mode: f.mode, oid: e.oid, sha256: f.sha256 });
  }
  const contents = await blobs(git, files.map((f) => f.oid));
  const staging = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    files.forEach((f, i) => {
      const bytes = contents[i]!;
      if (f.sha256 !== null && sha256Hex(bytes) !== f.sha256) throw new Error(`${f.path} at ${commit} does not match the ${scope} manifest`);
      const out = join(staging, f.path);
      mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
      writeDurably(out, bytes, f.mode === "100755" ? 0o700 : 0o600);
    });
    // Every folder inside the copy is synced before the rename publishes it, so a published copy is whole after a crash.
    for (const dir of foldersUnder(staging)) syncDir(dir);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  try {
    renameSync(staging, dest);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    // Another writer published the same copy first; theirs is as whole as this one, once its folder entry is synced.
    if (!existsSync(dest)) throw err;
  }
  // Not swallowed: a record must never be saved naming a copy whose folder entry may not survive a crash.
  syncDir(dirname(dest));
}

/** `dir` and every folder under it, deepest first. */
function foldersUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) out.push(...foldersUnder(join(dir, e.name)));
  out.push(dir);
  return out;
}

/** Copies are staged outside the record lock, so a staging folder younger than this may belong to a writer still running. */
const STAGING_GRACE_MS = 10 * 60 * 1000;

function freshStaging(path: string, name: string): boolean {
  if (!name.includes(".tmp-")) return false;
  try {
    return Date.now() - statSync(path).mtimeMs < STAGING_GRACE_MS;
  } catch {
    return false;
  }
}

/**
 * Removes every hash folder, and every staging folder past its grace, that neither the saved record nor the one it
 * replaced names. Runs only after the record is saved. Keeping the replaced record's copies for one more write means
 * a reader that resolved a path just before the switch still reads a whole folder; readers resolve on every read.
 */
function prune(record: TrustRecord, replaced: TrustRecord | null): void {
  const named = new Map<string, Set<string>>();
  const name = (scope: ScopeId, hash: string | undefined) => {
    if (hash === undefined) return;
    const dir = trustScopeDir(record.org, record.branch, scope);
    if (!named.has(dir)) named.set(dir, new Set());
    named.get(dir)!.add(hash);
  };
  for (const r of replaced === null ? [record] : [record, replaced]) {
    for (const [scope, l] of Object.entries(r.state.scopes) as [ScopeId, AcceptedLink][]) name(scope, l.manifestHash);
    for (const [scope, l] of Object.entries(r.local) as [ScopeId, AcceptedLink][]) name(scope, l.manifestHash);
    for (const [scope, s] of Object.entries(r.serve) as [ScopeId, ServeEntry][]) if (s.mode === "copy") name(scope, s.manifestHash);
  }
  const branchDir = trustBranchDir(record.org, record.branch);
  let scopeDirs: string[];
  try {
    scopeDirs = readdirSync(branchDir);
  } catch {
    return;
  }
  for (const s of scopeDirs) {
    const dir = join(branchDir, s);
    const keep = named.get(dir) ?? new Set<string>();
    let hashes: string[];
    try {
      hashes = readdirSync(dir);
    } catch {
      continue;
    }
    for (const h of hashes) {
      if (keep.has(h) || freshStaging(join(dir, h), h)) continue;
      rmSync(join(dir, h), { recursive: true, force: true });
    }
  }
}

const LOCK_WAIT_MS = 50;
const LOCK_TRIES = 200;

/** The walk started from a trust state another writer has since replaced; walk again from the saved record. */
export class StaleWalkError extends Error {
  constructor(org: string, branch: string) {
    super(`the ${org} trust record for ${branch} changed while this walk ran; walk again from the saved record`);
  }
}

/** Removes the lock only while `token` still owns it, so a holder whose lock was taken over never drops the new one. */
export function releaseTrustLock(org: string, branch: string, token: string): void {
  const lock = trustLockPath(org, branch);
  if (readOwner(lock) === token) rmSync(lock, { recursive: true, force: true });
}

/**
 * Whether the writer named by a lock's owner token (`<pid>-<random>`) is still running. A token rt never writes, or no
 * token (a writer that died between making the lock and naming itself), counts as gone.
 */
export function lockOwnerAlive(owner: string | null): boolean {
  const pid = owner === null ? NaN : Number(/^(\d+)-/.exec(owner)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(lock: string): string | null {
  const read = ownerOf(lock);
  return read.kind === "token" ? read.token : null;
}

type OwnerRead = { kind: "token"; token: string } | { kind: "absent" } | { kind: "unreadable" };

/** Only a missing file is an absent owner; any other failed read (permissions, I/O) proves nothing. */
function ownerOf(lock: string): OwnerRead {
  try {
    return { kind: "token", token: readFileSync(join(lock, TRUST_LOCK_OWNER), "utf8") };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
}

const sameOwner = (a: OwnerRead, b: OwnerRead): boolean => a.kind === b.kind && (a.kind !== "token" || a.token === (b as { token: string }).token);

/** A lock with no owner file may belong to a writer between making it and naming itself; past this age it was abandoned. */
const ABANDONED_MS = LOCK_WAIT_MS * LOCK_TRIES;

/** Makes `dir` holding `token`; false when it already exists. */
function takeDir(dir: string, token: string): boolean {
  try {
    mkdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  writeDurably(join(dir, TRUST_LOCK_OWNER), token);
  return true;
}

/**
 * Why the lock at `lock` may not be reclaimed, or null when its owner is gone: a token naming a dead process, or no
 * owner file on a lock older than ABANDONED_MS.
 */
function reclaimRefusal(lock: string, owner: OwnerRead): string | null {
  if (owner.kind === "unreadable") return "its owner cannot be read";
  if (owner.kind === "token") return lockOwnerAlive(owner.token) ? `its writer (${owner.token}) is still running` : null;
  try {
    return Date.now() - statSync(lock).mtimeMs > ABANDONED_MS ? null : "its writer is still starting";
  } catch {
    return null;
  }
}

/**
 * Reclaims a lock whose owner is gone, one reclaimer at a time: the reclaimer holds `<lock>.reap`, reads the owner
 * again under it, renames the lock aside and checks the owner it moved is the one it judged, putting it back
 * otherwise. A reap lock left by a dead reclaimer is cleared for the next try. Returns whether `lock` is now this
 * caller's; a refusal throws.
 */
function reclaim(lock: string, token: string, what: string): boolean {
  const reap = `${lock}.reap`;
  if (!takeDir(reap, token)) {
    const reaper = ownerOf(reap);
    if (reaper.kind === "token" && !lockOwnerAlive(reaper.token)) {
      try {
        renameSync(reap, `${reap}.stale-${token}`);
        rmSync(`${reap}.stale-${token}`, { recursive: true, force: true });
      } catch {
        /* another reclaimer cleared it first */
      }
    }
    throw new Error(`could not lock ${what}: another process is reclaiming its lock`);
  }
  try {
    const owner = ownerOf(lock);
    if (owner.kind === "absent" && !existsSync(lock)) return takeDir(lock, token);
    const refusal = reclaimRefusal(lock, owner);
    if (refusal !== null) throw new Error(`could not lock ${what}: ${refusal}`);
    const aside = `${lock}.stale-${token}`;
    try {
      renameSync(lock, aside);
    } catch {
      return takeDir(lock, token);
    }
    if (!sameOwner(ownerOf(aside), owner)) {
      try {
        renameSync(aside, lock);
      } catch {
        /* a lock took its place meanwhile; the one set aside stays for a person to see */
      }
      throw new Error(`could not lock ${what}: its owner changed while rt reclaimed it`);
    }
    rmSync(aside, { recursive: true, force: true });
    return takeDir(lock, token);
  } finally {
    if (readOwner(reap) === token) rmSync(reap, { recursive: true, force: true });
  }
}

/**
 * One writer at a time per record, across processes: a mkdir lock beside the record, holding its owner's token. After
 * the wait a lock is reclaimed only from an owner that is gone, one reclaimer at a time (`reclaim`); a live, unreadable
 * or still-starting owner refuses, and `fn` never runs unlocked. Waits without blocking the event loop.
 */
export async function withTrustLock<T>(org: string, branch: string, fn: () => T | Promise<T>, o: { tries?: number; waitMs?: number } = {}): Promise<T> {
  const lock = trustLockPath(org, branch);
  const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const tries = o.tries ?? LOCK_TRIES;
  let held = takeDir(lock, token);
  for (let i = 0; i < tries && !held; i++) {
    await Bun.sleep(o.waitMs ?? LOCK_WAIT_MS);
    held = takeDir(lock, token);
  }
  const what = `the ${org} trust record for ${branch}`;
  if (!held) held = reclaim(lock, token, what);
  if (!held) throw new Error(`could not lock ${what}`);
  try {
    return await fn();
  } finally {
    releaseTrustLock(org, branch, token);
  }
}

const sameState = (a: TrustState, b: TrustState): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Copies are written before the lock so a slow copy holds no one up; under it they are checked again, since another writer's prune may have removed one meanwhile. */
async function ensureCopies(git: Git, record: TrustRecord): Promise<void> {
  for (const links of [record.state.scopes, record.local]) {
    for (const [scope, l] of Object.entries(links) as [ScopeId, AcceptedLink][]) await writeScopeCopy(git, record.org, record.branch, scope, l.commit, l.manifestHash);
  }
}

/** The newer of two local links for each scope, so a link another writer recorded meanwhile is not lost. */
function mergeLocal(a: TrustRecord["local"], b: TrustRecord["local"]): TrustRecord["local"] {
  const out: TrustRecord["local"] = { ...a };
  for (const [scope, l] of Object.entries(b) as [ScopeId, AcceptedLink][]) {
    const mine = out[scope];
    if (mine === undefined || l.seq > mine.seq) out[scope] = l;
  }
  return out;
}

/**
 * The tag a signed org's pack installs from: Claude Code clones a git-subdir source with --branch, which takes a branch
 * or tag name and never a bare commit (generated-marketplace-pin.test.ts proves it), so each scope's pin is a tag.
 */
export function acceptedPinRef(scope: ScopeId): string {
  return `mattstack/accepted/${scopeDirName(scope)}`;
}

/** A tag at either of these leaves no room for the pin tags under it; a fetch can bring one from origin. */
const PIN_BLOCKERS = ["refs/tags/mattstack", "refs/tags/mattstack/accepted"];

/**
 * Points each scope's pin tag at its newest local or accepted link's commit and removes the tag of a scope with neither.
 * A branch of the same name is set aside too, since Claude Code's `clone --branch` would take it before the tag, and so
 * is a tag that blocks the pins' folder. One listing says what is there, and only refs that differ are written. Returns
 * the tags git could not point; the record is already saved, and the next write points them again.
 */
export async function syncPinTags(git: Git, record: TrustRecord): Promise<string[]> {
  const listed = await git.run(["for-each-ref", "--format=%(refname) %(objectname)", "refs/tags/mattstack", "refs/heads/mattstack/accepted"]);
  // Unlisted, every ref is treated as possibly there and written.
  const there = listed.code === 0 ? new Map(listed.stdout.split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string])) : null;
  const present = (ref: string): boolean => there === null || there.has(ref);
  for (const blocker of PIN_BLOCKERS) if (present(blocker)) await setAside(git, record, blocker, "would leave no room for the accepted pins");
  const failed: string[] = [];
  for (const scope of scopesOf(record.state.scopes, record.local, record.serve)) {
    const commit = record.local[scope]?.commit ?? record.state.scopes[scope]?.commit;
    const ref = `refs/tags/${acceptedPinRef(scope)}`;
    // A branch left in place would install in place of the tag, so its pack counts as stuck.
    if (present(`refs/heads/${acceptedPinRef(scope)}`) && !(await setAside(git, record, `refs/heads/${acceptedPinRef(scope)}`, "would shadow the accepted pin"))) {
      failed.push(ref);
      continue;
    }
    if (there !== null && (commit === undefined ? !there.has(ref) : there.get(ref) === commit)) continue;
    const r = commit === undefined ? await git.run(["update-ref", "-d", ref]) : await git.run(["update-ref", ref, commit]);
    if (r.code !== 0 && commit !== undefined) failed.push(ref);
  }
  return failed;
}

/** Moves `ref` under refs/mattstack/shadowed/, so the commits it reached stay reachable, and says so. False when it is still there. */
async function setAside(git: Git, record: TrustRecord, ref: string, harm: string): Promise<boolean> {
  const at = await git.run(["rev-parse", "--verify", "--quiet", ref]);
  if (at.code !== 0) return true;
  const shown = ref.replace(/^refs\/(heads|tags)\//, "");
  const aside = `refs/mattstack/shadowed/${shown.replaceAll("/", "-")}-${Date.now()}`;
  if ((await git.run(["update-ref", aside, at.stdout.trim()])).code !== 0 || (await git.run(["update-ref", "-d", ref])).code !== 0) {
    warn("trust-store", `${ref} ${harm}, and rt could not set it aside, so it left it`, { context: { org: record.org } });
    return false;
  }
  warn("trust-store", `moved ${ref} to ${aside}: it ${harm}`, { context: { org: record.org } });
  return true;
}

/** The pins follow the data branch's record alone; a trial branch's record never moves them. */
async function repointPins(git: Git, record: TrustRecord): Promise<void> {
  if (record.branch !== pinRecordBranchOf(record.org)) return;
  const failed = await syncPinTags(git, record);
  if (failed.length > 0) warn("trust-store", `git could not point ${failed.join(", ")} at the accepted commits; the next write tries again`, { context: { org: record.org, branch: record.branch } });
}

const scopesOf = (...maps: Partial<Record<ScopeId, unknown>>[]): ScopeId[] => [...new Set(maps.flatMap((m) => Object.keys(m) as ScopeId[]))].sort();

async function remoteHas(git: Git, local: AcceptedLink, accepted: AcceptedLink | undefined, tip: string): Promise<boolean> {
  if (accepted?.manifestHash === local.manifestHash) return true;
  try {
    return await isAncestor(git, local.commit, tip);
  } catch {
    return false;
  }
}

/**
 * Applies a walk to the tip: copies every accepted link that has none yet, drops local links the remote now holds,
 * and serves each scope from the tree (accepted, `HEAD` is the tip, nothing local pending), a copy of its newest
 * local or accepted link, or nothing. The record is saved before old copies are pruned.
 */
export async function applyWalk(o: { git: Git; record: TrustRecord; result: { outcomes: Partial<Record<ScopeId, Outcome>>; state: TrustState }; tip: string; head: string }): Promise<TrustRecord> {
  const { git, record, tip, head } = o;
  const { state, outcomes } = o.result;
  for (const [scope, accepted] of Object.entries(state.scopes) as [ScopeId, AcceptedLink][]) await writeScopeCopy(git, record.org, record.branch, scope, accepted.commit, accepted.manifestHash);
  return withTrustLock(record.org, record.branch, async () => {
    // A local link another writer recorded since `record` was read is kept: it is this Mac's own signed state.
    const onDisk = loadTrustRecord(record.org, record.branch);
    if (onDisk !== null && !sameState(onDisk.state, record.state)) throw new StaleWalkError(record.org, record.branch);
    const candidates = mergeLocal(record.local, onDisk?.local ?? {});
    const local: TrustRecord["local"] = {};
    for (const [scope, l] of Object.entries(candidates) as [ScopeId, AcceptedLink][]) {
      if (!(await remoteHas(git, l, state.scopes[scope], tip))) local[scope] = l;
    }
    const serve: TrustRecord["serve"] = {};
    const base = onDisk ?? record;
    // A scope the walk gives no outcome and no link is one the org no longer has (a deleted team); it is not held.
    for (const scope of scopesOf(state.scopes, outcomes, local)) {
      const accepted = state.scopes[scope];
      const pending = local[scope];
      if (outcomes[scope]?.kind === "accepted" && head === tip && pending === undefined) serve[scope] = { mode: "tree", head };
      else if (pending !== undefined) serve[scope] = { mode: "copy", manifestHash: pending.manifestHash };
      else if (accepted !== undefined) serve[scope] = { mode: "copy", manifestHash: accepted.manifestHash };
      else serve[scope] = { mode: "held" };
    }
    const next: TrustRecord = { ...base, state, local, outcomes, serve, updatedAt: new Date().toISOString() };
    await ensureCopies(git, next);
    saveTrustRecord(next);
    prune(next, onDisk);
    await repointPins(git, next);
    return next;
  });
}

/** This Mac's own signed, unpushed link counts as accepted: it is copied, served from the tree at the new `HEAD`, and kept until the remote holds it. */
export async function recordLocalSign(o: { git: Git; record: TrustRecord; scope: ScopeId; manifest: Manifest; commit: string; head: string }): Promise<TrustRecord> {
  const { git, record, scope, manifest, commit, head } = o;
  const link: AcceptedLink = { manifestHash: manifestHash(manifest), seq: manifest.body.seq, commit };
  await writeScopeCopy(git, record.org, record.branch, scope, commit, link.manifestHash);
  return withTrustLock(record.org, record.branch, async () => {
    const onDisk = loadTrustRecord(record.org, record.branch);
    const base = onDisk ?? record;
    const next: TrustRecord = { ...base, local: { ...base.local, [scope]: link }, serve: { ...base.serve, [scope]: { mode: "tree", head } }, updatedAt: new Date().toISOString() };
    await ensureCopies(git, next);
    saveTrustRecord(next);
    prune(next, onDisk);
    await repointPins(git, next);
    return next;
  });
}
