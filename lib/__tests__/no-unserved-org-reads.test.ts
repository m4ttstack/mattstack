/**
 * A reader of the org's shared data (settings, roster, roles, secrets, `.sops.yaml`, team folders and packs) reads
 * where the scope is served (`servedPath`, `servedTeamPath`, `servedTeamRoot` in rt-client's trust-serve.ts and the
 * helpers in `lib/team/served.ts`), never the clone's raw path: in a signed org the clone can hold changes nobody
 * signed. Two kinds of line count as naming a raw path: a raw helper (RAW_NAMES), or an org path built by hand
 * (`"mattstack", "org"` / `"mattstack", "teams"` arguments, a `mattstack/org` or `mattstack/teams` literal with or
 * without a trailing slash, a `".sops.yaml"` literal). Comments do not count. It is a line heuristic: a join split
 * across lines or built in two steps (`join(join(dir, "mattstack"), "org")`) is not seen, so review still owns those. Each allowed module carries its kind and its exact count of such
 * lines, so a new raw read inside an allowed module still fails. Named no-* so it runs on every PR.
 *
 * Kinds (the inventory: rg of RAW_NAMES and the hand-built forms over lib, packages, commands and apps):
 *
 * | Kind | Modules | Why the raw path is allowed |
 * |---|---|---|
 * | definition | rt-client paths.ts and index.ts, lib/rt-paths.ts, lib/team/org-store.ts, team-pack-path.ts, signing/manifest.ts | define the paths, as git names them or under a home |
 * | served | lib/team/served.ts, rt-client trust-serve.ts and stores.ts's served readers, requirements.ts, the admin-secrets, support-key and team-slack-secret readers, approval.ts, lib/team/active-team.ts, skills materialize.ts and render-paths.ts, claude-rules packs.ts, commands/team.ts's status and team use | name a repo-relative path and pass it to a served helper; claude-rules' unsigned path reads the data ref exactly as before |
 * | writer | rt-client write.ts, org-roles.ts, validate-write.ts, migrate-stores.ts; sdm-resources-key migration; lib/team publish, create, invite, members, trial-branch, org-store-scope, join, roles (storedOrgValue), add, admin-secrets, team-names, org-data-branch; lib/support/enable.ts; secrets team-store (writes; reads decrypt the served copy); the daemon's home-snapshot, team-pending, team-snapshots; skills init.ts; commands/team.ts's members pickers | change, publish, classify or validate the clone itself; join checks the clone it just made, before any record exists (anchors arrive in Task 5) |
 * | detection | rt-client stores.ts listOrgs, org-layout.ts, team-settings.ts discoverOrgs, lib/team/served.ts orgsWithSharedData (which team keys and GitHub sign-in use), org-cone.ts | find or classify a clone by its files; org-cone reads the served store for the org's own clone and the raw one only for a clone outside the org's home path |
 * | signing | lib/team/signing authority, scopes, walk, commit-signed, org-state; lib/team/adopt.ts | the walk, the signing step and adopt's side listing read git objects at each commit |
 * | sign into being | lib/team/signed-conversion.ts, lib/team/recover.ts | review or re-root an org from its git objects before any record exists to serve from |
 * | author tool | skills packs.ts, sources.ts, render-cache.ts, base-attachments.ts, commands/skills.ts | compile and render the pack an author is editing in the working tree |
 * | path only | lib/runs/installed-provenance.ts | computes a pack's repo-relative path; reads nothing |
 * | reader, fenced | packages/settings-kit/src/server.ts | lists team folder names for the settings viewer; outside plan 3's write fence; its roles and roster come from rt-client's served readers |
 * | personal store | lib/secrets/store.ts, lib/home/restore.ts, commands/home.ts | the user's own home repo and its `.sops.yaml`, not an org |
 * | not a path | apps/console layers.ts | the layer names `mattstack`, `org`, `team` |
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..", "..");
const SCAN = ["cli.ts", "commands", "lib", "packages/rt-client/src", "packages/settings-kit/src", "apps/board/src", "apps/boxscore/src", "apps/console/src", "apps/chat/src", "apps/deck/src"];
const SKIP_DIRS = new Set(["node_modules", "dist", "__tests__", "fixtures", "test"]);
const RAW_NAMES = ["orgSettingsPath", "teamSettingsPath", "teamFolderDir", "teamFoldersDir", "orgSecretsDir", "teamPackDir", "orgPacksDir", "ORG_STORE_REL", "listTeamFolders", "orgStoreFile"];
const RAW_RE = new RegExp(`\\b(${RAW_NAMES.join("|")})\\b`);
const HAND_RE = /["']mattstack["'],\s*["'](org|teams)["']|["'`]mattstack\/(org|teams)\/|["'`]mattstack\/(org|teams)["'`]|["'`]\.sops\.yaml["'`]/;
const COMMENT_RE = /^\s*(\*|\/\/|\/\*)/;

const ALLOWED: Record<string, { kind: string; lines: number }> = {
  "commands/team.ts": { kind: "writer, served", lines: 7 },
  "commands/skills.ts": { kind: "author tool", lines: 1 },
  "commands/home.ts": { kind: "personal store", lines: 2 },
  "lib/home/restore.ts": { kind: "personal store", lines: 1 },
  "lib/rt-paths.ts": { kind: "definition", lines: 15 },
  "lib/secrets/team-store.ts": { kind: "writer", lines: 11 },
  "lib/secrets/store.ts": { kind: "personal store", lines: 1 },
  "lib/setup/migrations/sdm-resources-key.ts": { kind: "writer", lines: 4 },
  "lib/setup/requirements.ts": { kind: "served", lines: 1 },
  "lib/setup/team-settings.ts": { kind: "detection", lines: 1 },
  "lib/setup/validators/admin-secrets.ts": { kind: "served", lines: 1 },
  "lib/setup/validators/support-key.ts": { kind: "served", lines: 1 },
  "lib/setup/team-slack-secret.ts": { kind: "served", lines: 1 },
  "lib/daemon/team-pending.ts": { kind: "writer", lines: 2 },
  "lib/daemon/team-snapshots.ts": { kind: "writer", lines: 2 },
  "lib/daemon/home-snapshot.ts": { kind: "writer", lines: 6 },
  "lib/team/publish.ts": { kind: "writer", lines: 14 },
  "lib/team/org-data-branch.ts": { kind: "writer", lines: 1 },
  "lib/team/org-store-scope.ts": { kind: "writer", lines: 7 },
  "lib/team/signing/authority.ts": { kind: "signing", lines: 4 },
  "lib/team/signing/walk.ts": { kind: "signing", lines: 2 },
  "lib/team/signing/commit-signed.ts": { kind: "signing", lines: 1 },
  "lib/team/signing/org-state.ts": { kind: "signing", lines: 3 },
  "lib/team/adopt.ts": { kind: "signing", lines: 1 },
  "lib/team/signed-conversion.ts": { kind: "sign into being", lines: 7 },
  "lib/team/recover.ts": { kind: "sign into being", lines: 7 },
  "lib/team/signing/manifest.ts": { kind: "definition", lines: 2 },
  "lib/team/signing/scopes.ts": { kind: "signing", lines: 3 },
  "lib/team/approval.ts": { kind: "served", lines: 3 },
  "lib/team/team-names.ts": { kind: "writer", lines: 1 },
  "lib/team/org-cone.ts": { kind: "detection", lines: 5 },
  "lib/team/org-layout.ts": { kind: "detection", lines: 3 },
  "lib/team/join.ts": { kind: "writer", lines: 3 },
  "lib/team/invite.ts": { kind: "writer", lines: 4 },
  "lib/team/org-store.ts": { kind: "definition", lines: 2 },
  "lib/team/team-pack-path.ts": { kind: "definition", lines: 2 },
  "lib/team/served.ts": { kind: "served", lines: 3 },
  "lib/team/members.ts": { kind: "writer", lines: 9 },
  "lib/team/roles.ts": { kind: "writer", lines: 2 },
  "lib/team/create.ts": { kind: "writer", lines: 8 },
  "lib/team/add.ts": { kind: "writer", lines: 1 },
  "lib/team/active-team.ts": { kind: "served", lines: 1 },
  "lib/team/trial-branch.ts": { kind: "writer", lines: 2 },
  "lib/team/admin-secrets.ts": { kind: "writer", lines: 1 },
  "lib/support/enable.ts": { kind: "writer", lines: 2 },
  "lib/claude-rules/packs.ts": { kind: "served; the unsigned path reads the data ref as before", lines: 7 },
  "lib/skills/packs.ts": { kind: "author tool", lines: 2 },
  "lib/skills/render-cache.ts": { kind: "author tool", lines: 1 },
  "lib/skills/init.ts": { kind: "writer", lines: 5 },
  "lib/skills/sources.ts": { kind: "author tool", lines: 1 },
  "lib/skills/materialize.ts": { kind: "served", lines: 1 },
  "lib/skills/render-paths.ts": { kind: "served", lines: 1 },
  "lib/skills/base-attachments.ts": { kind: "author tool", lines: 1 },
  "lib/runs/installed-provenance.ts": { kind: "path only", lines: 2 },
  "packages/rt-client/src/settings/migrate-stores.ts": { kind: "writer", lines: 4 },
  "packages/rt-client/src/settings/validate-write.ts": { kind: "writer", lines: 2 },
  "packages/rt-client/src/settings/stores.ts": { kind: "definition, detection, served", lines: 9 },
  "packages/rt-client/src/settings/org-roles.ts": { kind: "writer", lines: 4 },
  "packages/rt-client/src/settings/trust-serve.ts": { kind: "served", lines: 3 },
  "packages/rt-client/src/settings/write.ts": { kind: "writer", lines: 3 },
  "packages/rt-client/src/settings/paths.ts": { kind: "definition", lines: 16 },
  "packages/rt-client/src/index.ts": { kind: "definition", lines: 1 },
  "packages/settings-kit/src/server.ts": { kind: "reader, fenced", lines: 2 },
  "apps/console/src/app/wiring/blocks/model/layers.ts": { kind: "not a path", lines: 1 },
};

function* sourceFiles(path: string): Generator<string> {
  let st;
  try {
    st = statSync(join(ROOT, path));
  } catch {
    return;
  }
  if (st.isFile()) {
    if (/\.(ts|tsx)$/.test(path) && !/\.test\.tsx?$/.test(path)) yield path;
    return;
  }
  for (const name of readdirSync(join(ROOT, path))) {
    if (SKIP_DIRS.has(name)) continue;
    yield* sourceFiles(join(path, name));
  }
}

function rawLines(text: string): string[] {
  return text.split("\n").filter((l) => !COMMENT_RE.test(l) && (RAW_RE.test(l) || HAND_RE.test(l)));
}

/** Every module whose count of raw-path lines differs from what ALLOWED records for it (zero when it is not listed). */
export function unservedUses(files: Iterable<{ path: string; text: string }>, allowed: Record<string, { kind: string; lines: number }>): string[] {
  const out: string[] = [];
  for (const { path, text } of files) {
    const lines = rawLines(text);
    const want = allowed[path]?.lines ?? 0;
    if (lines.length !== want) out.push(`${path}: ${lines.length} raw-path lines, allowed ${want}${lines.length > want ? `; first: ${lines[0]!.trim()}` : ""}`);
  }
  return out;
}

function scanned(): { path: string; text: string }[] {
  return SCAN.flatMap((p) => [...sourceFiles(p)]).map((path) => ({ path: relative(ROOT, join(ROOT, path)), text: readFileSync(join(ROOT, path), "utf8") }));
}

describe("no-unserved-org-reads", () => {
  test("only the allowed modules name a raw org path, each exactly as often as recorded; readers use servedPath", () => {
    const bad = unservedUses(scanned(), ALLOWED);
    if (bad.length > 0) {
      throw new Error(
        `These name the org's shared data by its path in the clone. A reader reads it through servedPath / servedTeamPath (rt-client trust-serve.ts) or lib/team/served.ts; a writer adds the module to ALLOWED with its kind, or updates its count:\n${bad.join("\n")}`,
      );
    }
  });

  test("every allowed module still exists, so the list cannot go stale", () => {
    const paths = new Set(scanned().map((f) => f.path));
    expect(Object.keys(ALLOWED).filter((path) => !paths.has(path))).toEqual([]);
  });

  test("no-unserved-org-reads: a raw orgSettingsPath read outside the allowlist fails", () => {
    const reader = { path: "lib/board/new-reader.ts", text: `import { orgSettingsPath } from "../rt-paths.ts";\nconst store = readStore(orgSettingsPath(org));\n` };
    expect(unservedUses([reader], ALLOWED)).toEqual([`lib/board/new-reader.ts: 2 raw-path lines, allowed 0; first: import { orgSettingsPath } from "../rt-paths.ts";`]);
  });

  test("a hand-built org path fails, and a new raw read inside an allowed module fails too", () => {
    const hand = { path: "lib/board/hand.ts", text: `const f = join(orgDirUnder(home, org), "mattstack", "org", "requirements.jsonc");\n` };
    expect(unservedUses([hand], ALLOWED)).toHaveLength(1);
    expect(unservedUses([{ path: "lib/board/rel.ts", text: `const TEAMS_REL = "mattstack/teams";\n` }], ALLOWED)).toHaveLength(1);
    const roles = readFileSync(join(ROOT, "lib/team/roles.ts"), "utf8");
    expect(unservedUses([{ path: "lib/team/roles.ts", text: `${roles}\nconst raw = readFile(orgStoreFile(home, org));\n` }], ALLOWED)).toHaveLength(1);
    expect(unservedUses([{ path: "lib/team/roles.ts", text: roles }], ALLOWED)).toEqual([]);
  });
});
