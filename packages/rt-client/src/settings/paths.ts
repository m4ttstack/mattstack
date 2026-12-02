/**
 * Settings-store path layout, duplicated from repo-tools/lib/rt-paths.ts:
 * rt-client has no dependency on rt's lib/, so these literals cannot import
 * rtDir()/userSettingsPath()/etc. lib/rt-paths.ts is the authority — change
 * there first, mirror here (same convention as transport.ts's DEFAULT_SOCK
 * and repos.ts's defaultReposJsonPath).
 *
 * HOME is resolved at CALL time via `process.env.HOME ?? homedir()`, matching
 * the original, so tests can repoint the whole tree at a temp dir.
 */

import { readFileSync } from "fs";
import { homedir, hostname } from "os";
import { join } from "path";

function home(): string {
  return process.env.HOME ?? homedir();
}

/** ~/.mattstack/user/settings.user.jsonc — the user store. */
export function userSettingsPath(): string {
  return join(home(), ".mattstack", "user", "settings.user.jsonc");
}

/** ~/.mattstack/orgs/<org>/mattstack/teams/<team>/settings.team.jsonc: one team folder's store. */
export function teamSettingsPath(org: string, team: string): string {
  return join(teamFolderDir(org, team), "settings.team.jsonc");
}

/**
 * ~/.mattstack/rt/teams/<org>.json: the machine-local record, keyed by the org
 * slug. Mirrored from repo-tools/lib/team/team-local.ts's teamLocalPath, which
 * is the authority: rt-client has no dependency on rt's lib/, so this literal
 * is duplicated here rather than imported (same convention as
 * `teamSettingsPath` and `userSettingsPath` above).
 */
export function teamLocalPath(org: string): string {
  return teamLocalPathUnder(home(), org);
}

export function teamLocalPathUnder(homeDir: string, org: string): string {
  return join(homeDir, ".mattstack", "rt", "teams", `${org}.json`);
}

/**
 * ~/.mattstack/user/local/<machineKey()>/settings.local.jsonc — the machine
 * store, TRACKED and keyed per machine (path literals legal here only).
 */
export function machineSettingsPath(): string {
  return join(home(), ".mattstack", "user", "local", machineKey(), "settings.local.jsonc");
}

/** ~/.mattstack/orgs: the container every org clone lives under. */
export function orgsDir(): string {
  return join(home(), ".mattstack", "orgs");
}

/** ~/.mattstack/orgs/<org>: the org clone. */
export function orgDir(org: string): string {
  return orgDirUnder(home(), org);
}

/** For callers that carry their own home (setup probes), so they never read the ambient HOME. */
export function orgDirUnder(homeDir: string, org: string): string {
  return join(homeDir, ".mattstack", "orgs", org);
}

/** ~/.mattstack/teams: where org clones lived before the orgs root. Only the org.folder converge step, the org.folder row and home init may name it. */
export function legacyTeamsDir(): string {
  return join(home(), ".mattstack", "teams");
}

export function orgMarkerPath(org: string): string {
  return join(orgDir(org), "mattstack", "mattstack.jsonc");
}

/** The org store's path inside an org clone, as git names it. */
export const ORG_STORE_REL = "mattstack/org/settings.org.jsonc";

export function orgSettingsPath(org: string): string {
  return join(orgDir(org), ORG_STORE_REL);
}

/** A team folder's path inside an org clone, as git names it; served readers join it onto the root that serves the team. */
export function teamFolderRel(team: string): string {
  return `mattstack/teams/${team}`;
}

export function teamSettingsRel(team: string): string {
  return `${teamFolderRel(team)}/settings.team.jsonc`;
}

export function teamPackRel(team: string): string {
  return `${teamFolderRel(team)}/plugin`;
}

export function orgSecretsDir(org: string): string {
  return join(orgDir(org), "mattstack", "org", "secrets");
}

export function orgPacksDir(org: string): string {
  return join(orgDir(org), "mattstack", "org", "packs");
}

export function teamFoldersDir(org: string): string {
  return join(orgDir(org), "mattstack", "teams");
}

export function teamFolderDir(org: string, team: string): string {
  return join(teamFoldersDir(org), team);
}

/** A team's pack is its Claude plugin, the one folder under the team a member's Mac installs. */
export function teamPackDir(org: string, team: string): string {
  return join(teamFolderDir(org, team), "plugin");
}

/**
 * The stable per-machine key that scopes the machine settings store — so
 * `user/local/<key>/` never collides across machines sharing one synced
 * `user/` tree.
 *
 *  1. `~/.mattstack/machine-key`, trimmed, if present, non-empty, and a SAFE
 *     PATH SEGMENT (no `/` or `\`, not `.` or `..`) — an explicit override
 *     for machines whose hostname isn't stable or unique (fresh installs,
 *     cloned VMs). The value becomes a directory name directly under
 *     `user/local/`, so anything else (a separator, or a segment that would
 *     walk up/stay put) is treated exactly as if the file were absent,
 *     rather than let the override escape that directory.
 *  2. Otherwise the hostname, slugified: lowercased, a trailing `.local`
 *     dropped (mDNS suffix, not part of the identity), every run of
 *     characters outside `[a-z0-9-]` collapsed to one `-`, leading/trailing
 *     `-` trimmed. An all-illegal hostname slugs to `""`, which falls back
 *     to `"default"` rather than producing an empty path segment.
 */
export function machineKey(): string {
  const override = join(home(), ".mattstack", "machine-key");
  try {
    const v = readFileSync(override, "utf8").trim();
    if (isSafeMachineKeySegment(v)) return v;
  } catch {
    // no override file — fall through to the hostname slug
  }
  const slug = hostname()
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "default";
}

/** Mirrored verbatim from lib/rt-paths.ts's isSafeMachineKeySegment — the two must agree or a machine-key value could pass one side's check and fail the other's. */
export function isSafeMachineKeySegment(v: string): boolean {
  return v.length > 0 && v !== "." && v !== ".." && !v.includes("/") && !v.includes("\\");
}
