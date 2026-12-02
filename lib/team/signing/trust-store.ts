import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "fs";
import { dirname, join } from "path";
import { trustBranchDir, trustCopyDir, trustRecordPath, trustScopeDir } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { sha256Hex } from "./canonical.ts";
import { blobs, isAncestor, lsTree, type Git } from "./git.ts";
import { manifestHash, manifestPath, parseManifest } from "./manifest.ts";
import type { AcceptedLink, Manifest, OrgIdentity, Outcome, ScopeId, TrustState } from "./types.ts";
import type { Choice } from "./walk.ts";

/** `tree` is granted only for the `HEAD` sha it names: a `HEAD` that moved without a check reads the copy. */
export type ServeEntry = { mode: "tree"; head: string } | { mode: "copy"; manifestHash: string } | { mode: "held" };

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
export function loadTrustRecord(org: string, branch: string): TrustRecord | null {
  const path = trustRecordPath(org, branch);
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

function writeDurably(path: string, data: string | Uint8Array, mode = 0o600): void {
  const fd = openSync(path, "w", mode);
  try {
    if (typeof data === "string") writeSync(fd, data);
    else writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A reader sees the old record or the new one, never part of either. */
export function saveTrustRecord(record: TrustRecord): void {
  const path = trustRecordPath(record.org, record.branch);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeDurably(tmp, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(tmp, path);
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
  if (existsSync(dest)) return;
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
      mkdirSync(dirname(out), { recursive: true });
      writeDurably(out, bytes, 0o644);
      if (f.mode === "100755") chmodSync(out, 0o755);
    });
    renameSync(staging, dest);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    if (!existsSync(dest)) throw err;
  }
}

/** Removes every hash folder (and leftover staging folder) the record does not name. Runs only after the record is saved. */
function prune(record: TrustRecord): void {
  const named = new Map<string, Set<string>>();
  const name = (scope: ScopeId, hash: string | undefined) => {
    if (hash === undefined) return;
    const dir = trustScopeDir(record.org, record.branch, scope);
    if (!named.has(dir)) named.set(dir, new Set());
    named.get(dir)!.add(hash);
  };
  for (const [scope, l] of Object.entries(record.state.scopes) as [ScopeId, AcceptedLink][]) name(scope, l.manifestHash);
  for (const [scope, l] of Object.entries(record.local) as [ScopeId, AcceptedLink][]) name(scope, l.manifestHash);
  for (const [scope, s] of Object.entries(record.serve) as [ScopeId, ServeEntry][]) if (s.mode === "copy") name(scope, s.manifestHash);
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
    for (const h of hashes) if (!keep.has(h)) rmSync(join(dir, h), { recursive: true, force: true });
  }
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
  const local: TrustRecord["local"] = {};
  for (const [scope, l] of Object.entries(record.local) as [ScopeId, AcceptedLink][]) {
    if (!(await remoteHas(git, l, state.scopes[scope], tip))) local[scope] = l;
  }
  const serve: TrustRecord["serve"] = {};
  for (const scope of scopesOf(state.scopes, outcomes, local, record.serve)) {
    const accepted = state.scopes[scope];
    if (accepted !== undefined) await writeScopeCopy(git, record.org, record.branch, scope, accepted.commit, accepted.manifestHash);
    const pending = local[scope];
    if (outcomes[scope]?.kind === "accepted" && head === tip && pending === undefined) serve[scope] = { mode: "tree", head };
    else if (pending !== undefined) serve[scope] = { mode: "copy", manifestHash: pending.manifestHash };
    else if (accepted !== undefined) serve[scope] = { mode: "copy", manifestHash: accepted.manifestHash };
    else serve[scope] = { mode: "held" };
  }
  const next: TrustRecord = { ...record, state, local, outcomes, serve, updatedAt: new Date().toISOString() };
  saveTrustRecord(next);
  prune(next);
  return next;
}

/** This Mac's own signed, unpushed link counts as accepted: it is copied, served from the tree at the new `HEAD`, and kept until the remote holds it. */
export async function recordLocalSign(o: { git: Git; record: TrustRecord; scope: ScopeId; manifest: Manifest; commit: string; head: string }): Promise<TrustRecord> {
  const { git, record, scope, manifest, commit, head } = o;
  const link: AcceptedLink = { manifestHash: manifestHash(manifest), seq: manifest.body.seq, commit };
  await writeScopeCopy(git, record.org, record.branch, scope, commit, link.manifestHash);
  const next: TrustRecord = { ...record, local: { ...record.local, [scope]: link }, serve: { ...record.serve, [scope]: { mode: "tree", head } }, updatedAt: new Date().toISOString() };
  saveTrustRecord(next);
  prune(next);
  return next;
}
