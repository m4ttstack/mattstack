import { rolesFrom } from "../../../packages/rt-client/src/settings/active-team.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { parseStoreTextStrict } from "../../../packages/rt-client/src/settings/stores.ts";
import { sha256Hex } from "./canonical.ts";
import { blobs, lsTree, type Git } from "./git.ts";
import { manifestPath, pathOrder } from "./manifest.ts";
import type { FileEntry, ScopeId } from "./types.ts";

export type ScopeSnapshot = { entries: FileEntry[]; manifestOid: string | null; violations: string[] };

const REGULAR = new Set(["100644", "100755"]);

/** The teams the roles block in the org store lists at `commit`; empty when the store is absent or unparseable. */
export async function teamsAt(git: Git, commit: string): Promise<string[]> {
  const r = await git.run(["cat-file", "blob", `${commit}:${ORG_STORE_REL}`]);
  if (r.code !== 0) return [];
  const store = parseStoreTextStrict(ORG_STORE_REL, r.stdout);
  return store === null ? [] : Object.keys(rolesFrom(store).teams).sort();
}

export function scopeOf(path: string, teams: string[]): ScopeId {
  const team = /^mattstack\/teams\/([^/]+)\//.exec(path)?.[1];
  return team !== undefined && teams.includes(team) ? `team:${team}` : "org";
}

export async function scopesAt(git: Git, commit: string): Promise<Map<ScopeId, ScopeSnapshot>> {
  const teams = await teamsAt(git, commit);
  const scopes = new Map<ScopeId, ScopeSnapshot>([["org", { entries: [], manifestOid: null, violations: [] }]]);
  for (const team of teams) scopes.set(`team:${team}`, { entries: [], manifestOid: null, violations: [] });
  const wanted: { scope: ScopeId; path: string; mode: FileEntry["mode"]; oid: string }[] = [];
  for (const e of await lsTree(git, commit)) {
    const scope = scopeOf(e.path, teams);
    const snap = scopes.get(scope)!;
    if (e.type !== "blob" || !REGULAR.has(e.mode)) {
      snap.violations.push(`${e.path}: not a regular file (mode ${e.mode})`);
    } else if (e.path === manifestPath(scope)) {
      snap.manifestOid = e.oid;
    } else {
      wanted.push({ scope, path: e.path, mode: e.mode as FileEntry["mode"], oid: e.oid });
    }
  }
  const contents = await blobs(git, wanted.map((w) => w.oid));
  wanted.forEach((w, i) => scopes.get(w.scope)!.entries.push({ path: w.path, mode: w.mode, sha256: sha256Hex(contents[i]!) }));
  for (const snap of scopes.values()) snap.entries.sort((a, b) => pathOrder(a.path, b.path));
  return scopes;
}
