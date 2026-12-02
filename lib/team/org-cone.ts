/**
 * Which folders of an org clone a Mac checks out. Org owners and admins see
 * every team folder; everyone else sees the org files and their own teams.
 * Cone mode keeps every file directly under each parent of a listed folder,
 * so listing `mattstack/org` keeps `mattstack/mattstack.jsonc` too.
 */

import { join, resolve } from "path";
import { rosterFrom, sameUser } from "../../packages/rt-client/src/settings/active-team.ts";
import { readSection } from "../../packages/rt-client/src/settings/migrate.ts";
import { getDef } from "../../packages/rt-client/src/settings/registry-machinery.ts";
import { isOrgAdmin, roleOf, type OrgRole } from "../../packages/rt-client/src/settings/org-roles.ts";
import { TEAM_NAME_RE, parseStoreTextStrict } from "../../packages/rt-client/src/settings/stores.ts";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import type { Probes } from "../setup/probes.ts";
import { orgDirUnder } from "../rt-paths.ts";
import { checkedOutBranch } from "./org-branch.ts";
import { ORG_CLONE_FOLDERS } from "./org-clone.ts";
import { isUnclaimed, orgRolesOf } from "./org-store-scope.ts";
import { withoutUrls } from "./redact.ts";
import { servedOrgStoreFile } from "./served.ts";
import { readTeamLocal } from "./team-local.ts";

const ENV = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
const TEAMS_REL = "mattstack/teams";
const CHECKED_OUT_TEAM_RE = new RegExp(`^[^S] ${TEAMS_REL}/([^/]+)/`);

export function coneFor(role: OrgRole, listedOn: string[]): string[] {
  if (isOrgAdmin(role)) return [...ORG_CLONE_FOLDERS];
  const owned = role.kind === "owner" ? role.teams : [];
  const teams = [...new Set([...listedOn, ...owned])].filter((t) => TEAM_NAME_RE.test(t)).sort();
  return [".claude-plugin", "mattstack/org", ...teams.map((t) => `${TEAMS_REL}/${t}`)];
}

/** The cone this Mac's role reaches, or null when the clone's own org store cannot be trusted to narrow it. */
export function roleConeOf(p: Pick<Probes, "readFile" | "home">, dir: string, org: string): string[] | null {
  const username = readTeamLocal(p, org).forgeUsername ?? null;
  if (username === null) return null;
  // The served org state, so a roster nobody signed never widens or narrows the cone; a held org keeps the full cone.
  const file = resolve(dir) === resolve(orgDirUnder(p.home, org)) ? servedOrgStoreFile(p.home, org) : join(dir, ORG_STORE_REL);
  const raw = file === null ? null : p.readFile(file);
  if (raw === null) return null;
  const store = parseStoreTextStrict(ORG_STORE_REL, raw);
  const roles = store === null ? null : orgRolesOf(store);
  if (store === null || roles === null || isUnclaimed(roles)) return null;
  const role = roleOf(username, roles);
  if (role.kind === "unknown") return null;
  const roster = readSection(getDef("mattstack.roster")!, store.global, { layer: true });
  if (!roster.present || !Array.isArray(roster.value)) return null;
  const entry = rosterFrom(store).find((e) => sameUser(e.username, username));
  if (entry !== undefined && !Array.isArray(entry.teams)) return null;
  const listedOn = (entry?.teams ?? []).filter((t): t is string => typeof t === "string");
  return coneFor(role, listedOn);
}

/** Team folders with at least one file in the working tree; `S` marks the files a sparse checkout left out. */
async function checkedOutTeams(p: Pick<Probes, "exec">, dir: string): Promise<string[]> {
  const listed = await p.exec(["git", "ls-files", "-v", "--", TEAMS_REL], { cwd: dir, env: ENV });
  if (listed.code !== 0) throw new Error(withoutUrls(listed.stderr));
  const teams = new Set<string>();
  for (const line of listed.stdout.split("\n")) {
    const team = CHECKED_OUT_TEAM_RE.exec(line)?.[1];
    if (team !== undefined) teams.add(team);
  }
  return [...teams].sort();
}

/** What the team folder holds that narrowing would lose: an unsaved change or a commit not on the remote branch ("changes"; a remote ref git cannot find counts as unpushed), only ignored files ("ignored"), or nothing. */
async function heldIn(p: Pick<Probes, "exec">, dir: string, team: string, branch: string | null): Promise<"changes" | "ignored" | null> {
  const path = `${TEAMS_REL}/${team}`;
  // Ignored files too: narrowing the cone deletes them along with the folder.
  const status = await p.exec(["git", "status", "--porcelain", "--ignored=matching", "--", path], { cwd: dir, env: ENV });
  if (status.code !== 0) return "changes";
  const lines = status.stdout.split("\n").filter(Boolean);
  if (lines.some((line) => !line.startsWith("!! "))) return "changes";
  if (branch === null) return "changes";
  const ahead = await p.exec(["git", "log", "--oneline", `refs/remotes/origin/${branch}..HEAD`, "--", path], { cwd: dir, env: ENV });
  if (ahead.code !== 0 || ahead.stdout.trim() !== "") return "changes";
  return lines.length > 0 ? "ignored" : null;
}

export interface KeptTeam {
  team: string;
  /** Publishing cannot clear an ignored file, so the way out is moving or deleting it. */
  onlyIgnored: boolean;
}

async function coneAndKept(p: Pick<Probes, "exec" | "readFile" | "home">, dir: string, org: string): Promise<{ wanted: string[]; kept: KeptTeam[] }> {
  const wanted = roleConeOf(p, dir, org) ?? [...ORG_CLONE_FOLDERS];
  const kept: KeptTeam[] = [];
  if (!wanted.includes("mattstack")) {
    const branch = await checkedOutBranch(p, dir);
    for (const team of await checkedOutTeams(p, dir)) {
      if (wanted.includes(`${TEAMS_REL}/${team}`)) continue;
      const held = await heldIn(p, dir, team, branch);
      if (held !== null) kept.push({ team, onlyIgnored: held === "ignored" });
    }
  }
  return { wanted, kept };
}

/** The checked-out team folders this Mac's role no longer reaches that hold unsaved or unpushed work; what `applyRoleCone` would keep, without applying anything. */
export async function keptTeams(p: Pick<Probes, "exec" | "readFile" | "home">, dir: string, org: string): Promise<KeptTeam[]> {
  return (await coneAndKept(p, dir, org)).kept;
}

/**
 * Narrows (or widens) the clone's sparse checkout to what this Mac's role
 * reaches. A team folder the new cone drops stays checked out while it holds
 * unsaved or unpushed work, and `kept` names those teams. An org store this
 * Mac cannot trust to narrow by gets the full cone.
 */
export async function applyRoleCone(p: Pick<Probes, "exec" | "readFile" | "home">, dir: string, org: string): Promise<{ applied: string[]; kept: string[] }> {
  const { wanted, kept: keptDetail } = await coneAndKept(p, dir, org);
  const kept = keptDetail.map((k) => k.team);
  const applied = [...wanted, ...kept.map((t) => `${TEAMS_REL}/${t}`)].sort();
  const set = await p.exec(["git", "sparse-checkout", "set", "--cone", ...applied], { cwd: dir, env: ENV });
  if (set.code !== 0) throw new Error(withoutUrls(set.stderr));
  return { applied, kept };
}
