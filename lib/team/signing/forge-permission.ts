/**
 * A person's permission on the org repo itself. "Repo admin" is only the
 * forge's top level: GitHub `admin`, GitLab Owner (50). `maintain` and
 * Maintainer (40) are push, never admin.
 *
 * A forge may refuse to show someone else's permission to a caller below
 * push (GitHub answers 403 or 404). That reads `unreadable`, never `none`:
 * the caller's own level, asked once per ForgeRef, tells such a refusal from
 * a real "not a collaborator", which only a caller with push can see on
 * GitHub. GitLab shows the member list to every member, so there a 404 to
 * a Reporter or Guest is a real non-member.
 *
 * GitLab shows a personal namespace's owner as Maintainer (40) on projects
 * made before it showed them as Owner, though they hold Owner's rights, so
 * on a project in a personal namespace its owner reads as admin.
 */

import type { Probes } from "../../setup/probes.ts";
import { parseJson } from "../forge-access.ts";
import { failureKind, forgeCall, gitlabUserId, repoPath, type ForgeRef } from "./forge-call.ts";
import type { Access } from "./types.ts";

export type RepoLevel = "admin" | "push" | "read" | "none" | "unknown" | "unreadable";

type Known = "admin" | "push" | "read" | "none";

const atLeastPush = (level: RepoLevel) => level === "admin" || level === "push";

function gitlabLevel(n: number): Known {
  if (n >= 50) return "admin";
  if (n >= 30) return "push";
  if (n >= 10) return "read";
  return "none";
}

function githubFlags(flags: unknown): Known | null {
  if (flags === null || typeof flags !== "object") return null;
  const f = flags as Record<string, unknown>;
  if (f.admin === true) return "admin";
  if (f.maintain === true || f.push === true) return "push";
  if (f.triage === true || f.pull === true) return "read";
  return "none";
}

function githubPermission(body: unknown): Known | null {
  if (body === null || typeof body !== "object") return null;
  const b = body as { role_name?: unknown; permission?: unknown; user?: { permissions?: unknown } };
  const role = typeof b.role_name === "string" ? b.role_name.toLowerCase() : "";
  const coarse = typeof b.permission === "string" ? b.permission.toLowerCase() : "";
  if (role === "admin" || coarse === "admin") return "admin";
  if (role === "maintain" || role === "write" || role === "push") return "push";
  if (role === "read" || role === "triage") return "read";
  if (role === "none") return "none";
  // A custom repository role: its name says nothing, so the flags and the coarse level decide.
  const flags = githubFlags(b.user?.permissions);
  if (flags) return flags;
  if (coarse === "write") return "push";
  if (coarse === "read") return "read";
  if (coarse === "none") return "none";
  return null;
}

const callerLevels = new WeakMap<ForgeRef, Promise<RepoLevel>>();
const namespaceOwners = new WeakMap<ForgeRef, Promise<string | null>>();

/** The user whose personal namespace holds the GitLab project; null for a group's project or when GitLab does not say. */
function personalNamespaceOwner(p: Probes, ref: ForgeRef): Promise<string | null> {
  const cached = namespaceOwners.get(ref);
  if (cached) return cached;
  const asked = forgeCall(p, ref, { method: "GET", path: repoPath(ref) }).then((r) => {
    const ns = r.code === 0 ? (parseJson(r.stdout) as { namespace?: { kind?: unknown; path?: unknown } } | null)?.namespace : undefined;
    if (r.code !== 0) namespaceOwners.delete(ref);
    return ns?.kind === "user" && typeof ns.path === "string" ? ns.path.toLowerCase() : null;
  });
  namespaceOwners.set(ref, asked);
  return asked;
}

/** `keep`: the level came from the forge's own answer, so it holds for the life of the ref. A refusal or an outage is asked again next time. */
async function readCallerLevel(p: Probes, ref: ForgeRef): Promise<{ level: RepoLevel; keep: boolean }> {
  const r = await forgeCall(p, ref, { method: "GET", path: repoPath(ref) });
  if (r.code !== 0) return { level: failureKind(r) === "transient" ? "unknown" : "none", keep: false };
  const body = parseJson(r.stdout) as { permissions?: unknown } | null;
  if (body === null) return { level: "unknown", keep: false };
  if (ref.provider === "github") {
    const flags = githubFlags(body.permissions);
    return { level: flags ?? "none", keep: flags !== null };
  }
  const perms = body.permissions as { project_access?: { access_level?: unknown } | null; group_access?: { access_level?: unknown } | null } | undefined;
  const levels = [perms?.project_access?.access_level, perms?.group_access?.access_level].filter((n): n is number => typeof n === "number");
  return { level: gitlabLevel(Math.max(0, ...levels)), keep: perms !== undefined };
}

function callerLevel(p: Probes, ref: ForgeRef): Promise<RepoLevel> {
  const cached = callerLevels.get(ref);
  if (cached) return cached;
  const asked = readCallerLevel(p, ref).then(({ level, keep }) => {
    if (!keep) callerLevels.delete(ref);
    return level;
  });
  callerLevels.set(ref, asked);
  return asked;
}

async function refusedLevel(p: Probes, ref: ForgeRef, missing: boolean): Promise<RepoLevel> {
  const caller = await callerLevel(p, ref);
  if (caller === "unknown") return "unknown";
  if (ref.provider === "gitlab" && missing && caller === "read") return "none";
  if (!atLeastPush(caller)) return "unreadable";
  return missing ? "none" : "unknown";
}

export async function repoLevel(p: Probes, ref: ForgeRef, username: string): Promise<RepoLevel> {
  if (ref.provider === "github") {
    const r = await forgeCall(p, ref, { method: "GET", path: `${repoPath(ref)}/collaborators/${encodeURIComponent(username)}/permission` });
    if (r.code !== 0) {
      const kind = failureKind(r);
      return kind === "transient" ? "unknown" : refusedLevel(p, ref, kind === "missing");
    }
    return githubPermission(parseJson(r.stdout)) ?? "unknown";
  }

  const lookup = await gitlabUserId(p, ref, username);
  if (lookup === "absent") return "none";
  if (lookup === "unknown") return "unknown";
  const r = await forgeCall(p, ref, { method: "GET", path: `${repoPath(ref)}/members/all/${lookup.id}` });
  if (r.code !== 0) {
    const kind = failureKind(r);
    return kind === "transient" ? "unknown" : refusedLevel(p, ref, kind === "missing");
  }
  const body = parseJson(r.stdout) as { access_level?: unknown; membership_state?: unknown } | null;
  if (body === null || typeof body.access_level !== "number") return "unknown";
  if (body.membership_state !== undefined && body.membership_state !== "active") return "none";
  if (body.access_level >= 40 && body.access_level < 50 && (await personalNamespaceOwner(p, ref)) === username.toLowerCase()) return "admin";
  return gitlabLevel(body.access_level);
}

export function pushAccessOf(level: RepoLevel): Access {
  if (level === "unknown" || level === "unreadable") return level;
  return atLeastPush(level) ? "yes" : "no";
}

export function repoAdminOf(level: RepoLevel): Access {
  if (level === "unknown" || level === "unreadable") return level;
  return level === "admin" ? "yes" : "no";
}
