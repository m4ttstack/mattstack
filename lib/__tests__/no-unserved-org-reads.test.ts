/**
 * A reader of the org's shared data (settings, roster, roles, secrets, team folders and packs) reads where the scope
 * is served (`servedPath`, `servedTeamPath` and the helpers in `lib/team/served.ts`), never the clone's raw path:
 * in a signed org the clone can hold changes nobody signed. Only the writer modules below may name a raw path.
 * Named no-* so it runs on every PR.
 *
 * Classification of the inventory (rg of the names in RAW_NAMES over lib, packages, commands and apps):
 *
 * | Module | Kind | Why it may name the raw path |
 * |---|---|---|
 * | packages/rt-client/src/settings/paths.ts, lib/rt-paths.ts, lib/team/org-store.ts | definition | define the raw helpers |
 * | packages/rt-client/src/index.ts | definition | re-exports listTeamFolders |
 * | packages/rt-client/src/settings/stores.ts | definition, detection | defines listTeamFolders; listOrgs detects a clone by its org store; sharedStoreFiles names the files writers rewrite and watch; its served readers build on these |
 * | lib/team/served.ts | served | the served helpers themselves |
 * | packages/rt-client/src/settings/write.ts, org-roles.ts, validate-write.ts, migrate-stores.ts | writer | setSetting, write ownership, write validation and store migrations change the clone |
 * | lib/setup/migrations/sdm-resources-key.ts | writer | a migration that rewrites the stores |
 * | lib/team/publish.ts, create.ts, invite.ts, members.ts, trial-branch.ts, org-layout.ts, org-store-scope.ts, lib/support/enable.ts | writer | change, publish or classify the clone through git |
 * | lib/team/join.ts | writer | join checks the roster of the clone it just made, before this Mac holds any record (anchors arrive in Task 5) |
 * | lib/team/roles.ts | writer | storedOrgValue feeds a write that must keep every field; rolesFor reads the served store |
 * | lib/team/org-cone.ts | detection | a clone outside the org's home path (a join's) has no record; the org's own clone reads the served store |
 * | lib/team/signing/** | signing | the walk reads git objects at each commit |
 * | lib/secrets/team-store.ts | writer | writes encrypt into the clone; reads decrypt the served copy |
 * | lib/daemon/home-snapshot.ts, team-pending.ts, team-snapshots.ts | writer | the auto-commit scope and the pull gate work on the clone's paths |
 * | lib/runs/installed-provenance.ts | path only | computes a pack's repo-relative path; reads nothing |
 * | commands/team.ts | writer | the members set and remove pickers read the roster an admin is about to change |
 * | packages/settings-kit/src/server.ts | reader, fenced | lists team folder names for the settings viewer; outside plan 3's write fence, its roles and roster come from rt-client's served readers |
 *
 * Moved to served paths: resolve.ts readStores, active-team.ts (activeTeam, readOrgRoster, readOrgRoles,
 * activeTeamRoster, activeTeamPack), lib/team/roles.ts rolesFor (and roleFor, assertMayWrite, the daemon's ownedFor),
 * lib/team/active-team.ts, org-cone.ts, announce.ts, forge-access-apply.ts, team secret reads, the claude-rules pack
 * sources, the skills zones materialize reads, and the support-key, support-host and admin-secrets rows.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..", "..");
const SCAN = ["cli.ts", "commands", "lib", "packages/rt-client/src", "packages/settings-kit/src", "apps/board/src", "apps/boxscore/src", "apps/console/src", "apps/chat/src", "apps/deck/src"];
const SKIP_DIRS = new Set(["node_modules", "dist", "__tests__", "fixtures", "test"]);
const RAW_NAMES = ["orgSettingsPath", "teamSettingsPath", "teamFolderDir", "teamFoldersDir", "orgSecretsDir", "teamPackDir", "orgPacksDir", "ORG_STORE_REL", "listTeamFolders", "orgStoreFile"];
const RAW_RE = new RegExp(`\\b(${RAW_NAMES.join("|")})\\b`);

const ALLOWED: Record<string, string> = {
  "packages/rt-client/src/settings/paths.ts": "definition",
  "lib/rt-paths.ts": "definition",
  "lib/team/org-store.ts": "definition",
  "packages/rt-client/src/index.ts": "definition",
  "packages/rt-client/src/settings/stores.ts": "definition, detection",
  "lib/team/served.ts": "served",
  "packages/rt-client/src/settings/write.ts": "writer",
  "packages/rt-client/src/settings/org-roles.ts": "writer",
  "packages/rt-client/src/settings/validate-write.ts": "writer",
  "packages/rt-client/src/settings/migrate-stores.ts": "writer",
  "lib/setup/migrations/sdm-resources-key.ts": "writer",
  "lib/team/publish.ts": "writer",
  "lib/team/create.ts": "writer",
  "lib/team/invite.ts": "writer",
  "lib/team/members.ts": "writer",
  "lib/team/trial-branch.ts": "writer",
  "lib/team/org-layout.ts": "writer",
  "lib/team/org-store-scope.ts": "writer",
  "lib/support/enable.ts": "writer",
  "lib/team/join.ts": "writer",
  "lib/team/roles.ts": "writer",
  "lib/team/org-cone.ts": "detection",
  "lib/team/signing/authority.ts": "signing",
  "lib/team/signing/scopes.ts": "signing",
  "lib/team/signing/walk.ts": "signing",
  "lib/secrets/team-store.ts": "writer",
  "lib/daemon/home-snapshot.ts": "writer",
  "lib/daemon/team-pending.ts": "writer",
  "lib/daemon/team-snapshots.ts": "writer",
  "lib/runs/installed-provenance.ts": "path only",
  "commands/team.ts": "writer",
  "packages/settings-kit/src/server.ts": "reader, fenced",
};

function* sourceFiles(path: string): Generator<string> {
  const abs = join(ROOT, path);
  let st;
  try {
    st = statSync(abs);
  } catch {
    return;
  }
  if (st.isFile()) {
    if (/\.(ts|tsx)$/.test(path) && !/\.test\.tsx?$/.test(path)) yield path;
    return;
  }
  for (const name of readdirSync(abs)) {
    if (SKIP_DIRS.has(name)) continue;
    yield* sourceFiles(join(path, name));
  }
}

/** Files outside the allowlist that name a raw org path, with the first line that does. */
export function unservedUses(files: Iterable<{ path: string; text: string }>, allowed: Record<string, string>): string[] {
  const out: string[] = [];
  for (const { path, text } of files) {
    if (allowed[path] !== undefined) continue;
    const lines = text.split("\n");
    const at = lines.findIndex((l) => RAW_RE.test(l));
    if (at >= 0) out.push(`${path}:${at + 1}: ${lines[at]!.trim()}`);
  }
  return out;
}

function scanned(): { path: string; text: string }[] {
  return SCAN.flatMap((p) => [...sourceFiles(p)]).map((path) => ({ path: relative(ROOT, join(ROOT, path)), text: readFileSync(join(ROOT, path), "utf8") }));
}

describe("no-unserved-org-reads", () => {
  test("only writer modules name a raw org path; readers use servedPath", () => {
    const bad = unservedUses(scanned(), ALLOWED);
    if (bad.length > 0) throw new Error(`These read the org's shared data from the clone. Read it through servedPath / servedTeamPath (rt-client trust-serve.ts) or lib/team/served.ts, or, for a writer, add the module to ALLOWED with its reason:\n${bad.join("\n")}`);
  });

  test("every allowlisted module still names a raw path, so the list cannot go stale", () => {
    const files = new Map(scanned().map((f) => [f.path, f.text]));
    const stale = Object.keys(ALLOWED).filter((path) => !RAW_RE.test(files.get(path) ?? ""));
    expect(stale).toEqual([]);
  });

  test("no-unserved-org-reads: a raw orgSettingsPath read outside the allowlist fails", () => {
    const reader = { path: "lib/board/new-reader.ts", text: `import { orgSettingsPath } from "../rt-paths.ts";\nconst store = readStore(orgSettingsPath(org));\n` };
    expect(unservedUses([reader], ALLOWED)).toEqual([`lib/board/new-reader.ts:1: import { orgSettingsPath } from "../rt-paths.ts";`]);
    expect(unservedUses([{ path: "lib/team/publish.ts", text: reader.text }], ALLOWED)).toEqual([]);
  });
});
