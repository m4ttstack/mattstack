import { rolesFrom } from "../../../packages/rt-client/src/settings/active-team.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { parseStoreTextStrict } from "../../../packages/rt-client/src/settings/stores.ts";
import { sha256Hex } from "./canonical.ts";
import { blob, eachBlob, lsTree, type Git, type TreeEntry } from "./git.ts";
import { manifestPath, pathOrder } from "./manifest.ts";
import type { FileEntry, ScopeId } from "./types.ts";

export type ScopeSnapshot = { entries: FileEntry[]; manifestOid: string | null; violations: string[] };

const REGULAR = new Set(["100644", "100755"]);

/** A file or a scope past these limits is refused unread, so one scope's bulk never stops another scope's check. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_SCOPE_BYTES = 32 * 1024 * 1024;

/** Empty when the org store is absent, larger than a file may be, or unparseable; a git failure throws, so it is never read as "no teams". */
async function teamsIn(git: Git, tree: TreeEntry[]): Promise<string[]> {
  const entry = tree.find((e) => e.path === ORG_STORE_REL && e.type === "blob");
  if (entry === undefined || (entry.size ?? 0) > MAX_FILE_BYTES) return [];
  const store = parseStoreTextStrict(ORG_STORE_REL, new TextDecoder().decode(await blob(git, entry.oid)));
  return store === null ? [] : Object.keys(rolesFrom(store).teams).sort();
}

export async function teamsAt(git: Git, commit: string): Promise<string[]> {
  return teamsIn(git, await lsTree(git, commit));
}

export function scopeOf(path: string, teams: string[]): ScopeId {
  const team = /^mattstack\/teams\/([^/]+)\//.exec(path)?.[1];
  return team !== undefined && teams.includes(team) ? `team:${team}` : "org";
}

/**
 * `teams` overrides the commit's own roles block: a walk partitions by the teams of the org state it accepted.
 * `hashes` caches each blob's sha256 by its id across calls, so a blob is read once however many snapshots hold it.
 */
export async function scopesAt(git: Git, commit: string, teams?: string[], hashes: Map<string, string> = new Map()): Promise<Map<ScopeId, ScopeSnapshot>> {
  const tree = await lsTree(git, commit);
  teams ??= await teamsIn(git, tree);
  const scopes = new Map<ScopeId, ScopeSnapshot>([["org", { entries: [], manifestOid: null, violations: [] }]]);
  for (const team of teams) scopes.set(`team:${team}`, { entries: [], manifestOid: null, violations: [] });
  const totals = new Map<ScopeId, number>();
  for (const e of tree) totals.set(scopeOf(e.path, teams), (totals.get(scopeOf(e.path, teams)) ?? 0) + (e.size ?? 0));
  for (const [scope, total] of totals) if (total > MAX_SCOPE_BYTES) scopes.get(scope)!.violations.push(`the scope holds ${total} bytes, more than a signed scope may hold`);
  const wanted: { scope: ScopeId; path: string; mode: FileEntry["mode"]; oid: string; size: number }[] = [];
  for (const e of tree) {
    const scope = scopeOf(e.path, teams);
    const snap = scopes.get(scope)!;
    if ((totals.get(scope) ?? 0) > MAX_SCOPE_BYTES) continue;
    if (!e.utf8) {
      snap.violations.push(`${e.path}: the path is not valid UTF-8`);
    } else if (e.type !== "blob" || !REGULAR.has(e.mode)) {
      snap.violations.push(`${e.path}: not a regular file (mode ${e.mode})`);
    } else if ((e.size ?? 0) > MAX_FILE_BYTES) {
      snap.violations.push(`${e.path}: ${e.size} bytes, more than a signed file may hold`);
    } else if (e.path === manifestPath(scope)) {
      snap.manifestOid = e.oid;
    } else {
      wanted.push({ scope, path: e.path, mode: e.mode as FileEntry["mode"], oid: e.oid, size: e.size ?? 0 });
    }
  }
  const unread = [...new Map(wanted.filter((w) => !hashes.has(w.oid)).map((w) => [w.oid, { oid: w.oid, size: w.size }])).values()];
  await eachBlob(git, unread, (bytes, i) => hashes.set(unread[i]!.oid, sha256Hex(bytes)));
  for (const w of wanted) scopes.get(w.scope)!.entries.push({ path: w.path, mode: w.mode, sha256: hashes.get(w.oid)! });
  for (const snap of scopes.values()) snap.entries.sort((a, b) => pathOrder(a.path, b.path));
  return scopes;
}
