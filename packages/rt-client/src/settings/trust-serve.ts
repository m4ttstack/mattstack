/**
 * Which folder serves each scope of an org: the clone, this Mac's copy of the accepted state, or nothing. File reads
 * only, so the resolver can call it; no git and no subprocess (the test reads this file's source for that).
 */

import { readdirSync, readFileSync, statSync } from "fs";
import { parse } from "jsonc-parser";
import { join } from "path";
import { orgDir, orgMarkerPath, teamLocalPath } from "./paths.ts";
import { SIGNED_LAYOUT, type ScopeId } from "./signed-org.ts";
import { trustCopyDir, trustOrgDir, trustRecordPath } from "./trust-paths.ts";

type Link = { manifestHash: string };
type Serve = { mode: "tree"; head: string } | { mode: "copy"; manifestHash: string } | { mode: "held" };
type ServedRecord = { serve: Partial<Record<ScopeId, Serve>>; local: Partial<Record<ScopeId, Link>>; scopes: Partial<Record<ScopeId, Link>> };

const POINTER_REL = ".mattstack.jsonc";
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

/** The highest layout either marker file names, so a pointer and a folder marker that disagree err toward signed. */
function markerLayout(org: string): number {
  const files = [join(orgDir(org), POINTER_REL), orgMarkerPath(org)];
  return cachedRead(markerCache, files, () => {
    let best = 0;
    for (const f of files) {
      const layout = readJsonc(f)?.layout;
      if (typeof layout === "number" && Number.isInteger(layout) && layout > best) best = layout;
    }
    return best;
  });
}

function hasAnyRecord(org: string): boolean {
  try {
    return readdirSync(trustOrgDir(org), { withFileTypes: true }).some((e) => e.isFile() && e.name.endsWith(".json"));
  } catch {
    return false;
  }
}

/** Sticky per Mac: once any trust record exists for the org, a marker set back below SIGNED_LAYOUT never turns signing off. */
export function orgIsSigned(org: string): boolean {
  return hasAnyRecord(org) || markerLayout(org) >= SIGNED_LAYOUT;
}

function gitDir(org: string): string {
  return join(orgDir(org), ".git");
}

/** The branch HEAD names, or null when HEAD is detached or unreadable. */
function headBranch(org: string): string | null {
  const head = readText(join(gitDir(org), "HEAD"))?.trim();
  const m = head === undefined ? null : /^ref: refs\/heads\/(.+)$/.exec(head);
  return m === null ? null : m[1]!;
}

function packedRef(org: string, ref: string): string | null {
  const text = readText(join(gitDir(org), "packed-refs"));
  if (text === null) return null;
  for (const line of text.split("\n")) {
    const [sha, name] = line.trim().split(" ");
    if (name === ref && sha !== undefined && SHA_RE.test(sha)) return sha;
  }
  return null;
}

/** HEAD's commit, from `.git/HEAD`, then the loose ref, then `packed-refs`. */
export function headSha(org: string): string | null {
  const head = readText(join(gitDir(org), "HEAD"))?.trim();
  if (head === undefined) return null;
  if (SHA_RE.test(head)) return head;
  const m = /^ref: (refs\/.+)$/.exec(head);
  if (m === null) return null;
  const loose = readText(join(gitDir(org), m[1]!))?.trim();
  if (loose !== undefined && SHA_RE.test(loose)) return loose;
  return packedRef(org, m[1]!);
}

/** A detached clone reads the record of the data branch this Mac remembers for the org. */
function recordBranch(org: string): string | null {
  const branch = headBranch(org);
  if (branch !== null) return branch;
  const remembered = readJsonc(teamLocalPath(org))?.dataBranch;
  return typeof remembered === "string" && remembered !== "" ? remembered : null;
}

const recordCache = new Map<string, { sig: string | null; value: ServedRecord | null }>();

/** Null when absent or unreadable: a reader never throws, and a broken record serves nothing rather than the clone. */
function readServedRecord(org: string, branch: string): ServedRecord | null {
  const path = trustRecordPath(org, branch);
  return cachedRead(recordCache, [path], () => {
    const raw = readJsonc(path);
    const state = raw?.state as Record<string, unknown> | undefined;
    if (raw === null || raw.v !== 1 || typeof raw.serve !== "object" || raw.serve === null || typeof state?.scopes !== "object" || state.scopes === null) return null;
    return { serve: raw.serve as ServedRecord["serve"], local: (raw.local ?? {}) as ServedRecord["local"], scopes: state.scopes as ServedRecord["scopes"] };
  });
}

function copyOrNull(org: string, branch: string, scope: ScopeId, hash: string | undefined): string | null {
  if (hash === undefined) return null;
  try {
    return trustCopyDir(org, branch, scope, hash);
  } catch {
    return null;
  }
}

/**
 * Unsigned: the clone. Signed: the clone only while HEAD is the sha `tree` was granted for, else the copy of the
 * pending local or accepted link; `held`, a missing or unreadable record, or no branch to read one for: null.
 */
export function servedRoot(org: string, scope: ScopeId): string | null {
  if (!orgIsSigned(org)) return orgDir(org);
  const branch = recordBranch(org);
  if (branch === null) return null;
  const record = readServedRecord(org, branch);
  const entry = record?.serve[scope];
  if (record === null || entry === undefined) return null;
  if (entry.mode === "tree") {
    if (entry.head === headSha(org)) return orgDir(org);
    return copyOrNull(org, branch, scope, record.local[scope]?.manifestHash ?? record.scopes[scope]?.manifestHash);
  }
  if (entry.mode === "copy") return copyOrNull(org, branch, scope, entry.manifestHash);
  return null;
}

/** `rel` is the path as git names it in the clone; null means the scope reads as empty. */
export function servedPath(org: string, scope: ScopeId, rel: string): string | null {
  const root = servedRoot(org, scope);
  return root === null ? null : join(root, rel);
}
