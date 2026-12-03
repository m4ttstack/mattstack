/**
 * In-memory GitHub and GitLab, driven through the same `gh api` / `glab api`
 * argv the real CLIs take, so OrgForgeAccess's contract suite runs one set of
 * tests against both. Error output copies each CLI's shape: the body as JSON
 * on stdout, "<cli>: <message> (HTTP <status>)" on stderr.
 */

import type { ExecResult, Probes } from "../../setup/probes.ts";
import { LEVEL_RANK, type AccessLevel } from "../forge-access.ts";

export interface FakeMember {
  level: AccessLevel;
  inherited?: boolean;
  pending?: boolean;
  /** GitHub only: a custom repository role. The API then names the role, and only `permissions` and the coarse `permission` carry the level. */
  roleName?: string;
  /** GitLab only: the raw access level, for levels AccessLevel folds together (50 Owner beside 40 Maintainer). */
  gitlabLevel?: number;
}

export interface FakeKey {
  title: string;
  key: string;
  /** GitLab's usage_type; absent reads as GitLab's default, auth_and_signing. GitHub ignores it: its signing keys are their own list. */
  usage?: "auth" | "signing" | "auth_and_signing";
  /** GitLab only: when the key expires (`expires_at`). */
  expires?: string;
}

export interface FakePush {
  tip: string;
  pusher: string;
  /** When the forge says the push happened. */
  at?: string;
}

export interface FakeForgeOpts {
  /** Accounts that exist on the forge. */
  users: string[];
  members?: Record<string, FakeMember>;
  /** Defaults to ["main", "mattstack"]. */
  branches?: string[];
  /** Defaults to `firstPushed`, else "main". */
  defaultBranch?: string;
  /** The branch pushed first into the empty repo, which both forges make its default. */
  firstPushed?: string;
  /** GitHub: a repo a personal account owns. GitLab: the Free plan. Either way the forge cannot name who may push. */
  cannotNameUsers?: boolean;
  /** GitHub only: a private repo on a free plan, which cannot protect any branch. */
  cannotProtect?: boolean;
  /** The token reads but cannot change access: every write is HTTP 403. */
  readOnly?: boolean;
  /** GitHub: accounts added at once rather than invited (members of the owning organization). */
  addedDirectly?: string[];
  /** The account the token belongs to, for `/user` calls and the caller's own repo permission. Defaults to the first user. */
  caller?: string;
  /** Public keys on each account. */
  signingKeys?: Record<string, FakeKey[]>;
  /** Every call fails: "timeout" is the probe's exit 124, a number is that HTTP status. */
  outage?: "timeout" | number;
  /** A caller below push asking for someone else's repo permission is refused with this status. */
  hidesPermissionsBelowPush?: 403 | 404;
  /** Each branch's push record, oldest first. */
  pushes?: Record<string, FakePush[]>;
  /** The push record refuses this caller (HTTP 403). */
  pushRecordRefused?: boolean;
  /** GitHub only: the token lacks admin:ssh_signing_key, so every `/user/ssh_signing_keys` call answers 404 as GitHub does. */
  keyScopeMissing?: boolean;
  /** GitLab only: the caller's access through a group, beside any project membership. */
  callerGroupLevel?: number;
  /** GitLab only: the project lives in the personal namespace of the user named by the repo path's owner (acme), not a group. */
  personalNamespace?: boolean;
}

type Exec = (argv: string[], opts?: Parameters<Probes["exec"]>[1]) => ExecResult;

export interface FakeForge {
  exec: Exec;
  /** "METHOD path" for every call that is not a GET. */
  writes: string[];
  /** "METHOD path" for every call. */
  calls: string[];
  /** Each account's keys as the forge holds them, with their ids. */
  keys: () => Record<string, (FakeKey & { id: number })[]>;
  members: () => Record<string, { level: AccessLevel; inherited: boolean; pending: boolean }>;
}

export function parseApi(argv: string[], input?: string): { method: string; path: string; fields: Record<string, string>; paginate: boolean; body: unknown } {
  const rest = argv.slice(argv.indexOf("api") + 1);
  let method = "GET";
  let path = "";
  let paginate = false;
  const fields: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "-X") method = rest[++i]!;
    else if (arg === "-f" || arg === "-F") {
      const [key, ...value] = rest[++i]!.split("=");
      fields[key!] = value.join("=");
    } else if (arg === "-H") i++;
    else if (arg === "--input") i++;
    else if (arg === "--paginate" || arg === "--slurp") paginate = true;
    else if (!arg.startsWith("-") && path === "") path = arg;
  }
  return { method, path, fields, paginate, body: input ? JSON.parse(input) : undefined };
}

type MemberRow = { username: string; level: AccessLevel; inherited: boolean; pending: boolean; roleName?: string; gitlabLevel?: number };

function keyTable(opts: FakeForgeOpts) {
  let next = 1;
  const table = new Map<string, (FakeKey & { id: number })[]>();
  for (const [user, keys] of Object.entries(opts.signingKeys ?? {})) table.set(user.toLowerCase(), keys.map((k) => ({ ...k, id: next++ })));
  return {
    of: (user: string) => table.get(user.toLowerCase()) ?? [],
    add(user: string, key: FakeKey) {
      const row = { ...key, id: next++ };
      table.set(user.toLowerCase(), [...(table.get(user.toLowerCase()) ?? []), row]);
      return row;
    },
    remove(user: string, id: number): boolean {
      const keys = table.get(user.toLowerCase()) ?? [];
      if (!keys.some((k) => k.id === id)) return false;
      table.set(user.toLowerCase(), keys.filter((k) => k.id !== id));
      return true;
    },
    snapshot: () => Object.fromEntries([...table.entries()].map(([u, keys]) => [u, keys.map((k) => ({ ...k }))])),
  };
}

const bareKey = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(" ");

function outageResult(opts: FakeForgeOpts, cli: "gh" | "glab"): ExecResult | null {
  if (opts.outage === undefined) return null;
  if (opts.outage === "timeout") return { code: 124, stdout: "", stderr: `${cli}: timed out` };
  return { code: 1, stdout: JSON.stringify({ message: "Server Error" }), stderr: `${cli}: Server Error (HTTP ${opts.outage})` };
}

function memberTable(opts: FakeForgeOpts) {
  return new Map<string, MemberRow>(
    Object.entries(opts.members ?? {}).map(([username, m]) => [username.toLowerCase(), { username, level: m.level, inherited: m.inherited ?? false, pending: m.pending ?? false, roleName: m.roleName, gitlabLevel: m.gitlabLevel }]),
  );
}

function snapshot(table: ReturnType<typeof memberTable>) {
  return () => Object.fromEntries([...table.values()].map((m) => [m.username, { level: m.level, inherited: m.inherited, pending: m.pending }]));
}

const githubPermissions = (level: AccessLevel) => ({
  admin: level === "admin",
  maintain: level === "admin",
  push: LEVEL_RANK[level] >= LEVEL_RANK.write,
  triage: LEVEL_RANK[level] >= LEVEL_RANK.read,
  pull: LEVEL_RANK[level] >= LEVEL_RANK.read,
});
const githubRoleName = (level: AccessLevel) => (level === "admin" ? "admin" : level === "write" ? "write" : level === "read" ? "read" : "none");

const okJson = (body?: unknown): ExecResult => ({ code: 0, stdout: body === undefined ? "" : JSON.stringify(body), stderr: "" });

export function fakeGitHub(opts: FakeForgeOpts): FakeForge {
  const members = memberTable(opts);
  const branches = new Set(opts.branches ?? ["main", "mattstack"]);
  const rules = new Map<string, { restricted: boolean; users: string[] }>();
  const writes: string[] = [];
  const base = "/repos/acme/widgets";
  let defaultBranch = opts.defaultBranch ?? opts.firstPushed ?? "main";
  const fail = (status: number, message: string): ExecResult => ({ code: 1, stdout: JSON.stringify({ message }), stderr: `gh: ${message} (HTTP ${status})` });
  const exists = (user: string) => opts.users.some((u) => u.toLowerCase() === user.toLowerCase());
  const keys = keyTable(opts);
  const calls: string[] = [];
  const caller = opts.caller ?? opts.users[0] ?? "";
  const callerLevel = (): AccessLevel => {
    const m = members.get(caller.toLowerCase());
    return m && !m.pending ? m.level : "none";
  };

  const exec: Exec = (argv, o) => {
    const { method, path, fields, paginate, body } = parseApi(argv, o?.input);
    calls.push(`${method} ${path}`);
    const down = outageResult(opts, "gh");
    if (down) return down;
    const [route = "", query = ""] = path.split("?");
    const page = (items: unknown[]) => okJson(paginate ? [items] : items);

    const userKeys = /^\/users\/([^/]+)\/ssh_signing_keys$/.exec(route);
    if (userKeys && method === "GET") {
      const user = decodeURIComponent(userKeys[1]!);
      if (!exists(user)) return fail(404, "Not Found");
      return page(keys.of(user).map((k) => ({ id: k.id, key: bareKey(k.key) })));
    }
    // gh prints the status line first and the scope hint on a line of its own.
    if (opts.keyScopeMissing && route.startsWith("/user/ssh_signing_keys")) {
      return { code: 1, stdout: JSON.stringify({ message: "Not Found" }), stderr: 'gh: Not Found (HTTP 404)\nThis API operation needs the "admin:ssh_signing_key" scope. To request it, run:  gh auth refresh -h github.com -s admin:ssh_signing_key\n' };
    }
    if (route === "user" && method === "GET") return okJson({ login: caller, id: 1 });
    if (route === "/user/ssh_signing_keys" && method === "GET") return page(keys.of(caller).map((k) => ({ id: k.id, title: k.title, key: bareKey(k.key) })));
    if (route === "/user/ssh_signing_keys" && method === "POST") {
      writes.push(`${method} ${path}`);
      if (keys.of(caller).some((k) => bareKey(k.key) === bareKey(fields.key ?? ""))) return fail(422, "Validation Failed: key is already in use");
      const row = keys.add(caller, { title: fields.title ?? "", key: fields.key ?? "" });
      return okJson({ id: row.id, title: row.title, key: bareKey(row.key) });
    }
    const ownKey = /^\/user\/ssh_signing_keys\/(\d+)$/.exec(route);
    if (ownKey && method === "DELETE") {
      writes.push(`${method} ${path}`);
      return keys.remove(caller, Number(ownKey[1])) ? okJson() : fail(404, "Not Found");
    }
    if (method === "GET" && route === `${base}/activity`) {
      if (opts.pushRecordRefused) return fail(403, "Resource not accessible by personal access token");
      const ref = new URLSearchParams(query).get("ref") ?? "";
      const branch = ref.replace(/^refs\/heads\//, "");
      const record = opts.pushes?.[branch] ?? [];
      const newestFirst = record
        .map((push, i) => ({ id: i + 1, before: i === 0 ? "0".repeat(40) : record[i - 1]!.tip, after: push.tip, ref: `refs/heads/${branch}`, activity_type: "push", actor: { login: push.pusher }, timestamp: push.at ?? "2026-12-01T00:00:00Z" }))
        .reverse();
      if (paginate) return page(newestFirst);
      // Cursor paging as GitHub does it: `after` names where the next page starts, and the Link header carries it.
      // gh ends the status line with a bare LF and each header with CRLF.
      const params = new URLSearchParams(query);
      const perPage = Number(params.get("per_page") ?? 30);
      const from = Number(params.get("after") ?? 0);
      const items = newestFirst.slice(from, from + perPage);
      const body = JSON.stringify(items);
      if (!argv.includes("-i")) return okJson(items);
      const next = from + perPage < newestFirst.length ? new URLSearchParams({ ref, per_page: String(perPage), after: String(from + perPage) }) : null;
      const link = next ? `Link: <https://api.github.com/repositories/1/activity?${next.toString()}>; rel="next"\r\n` : "";
      return { code: 0, stdout: `HTTP/2.0 200 OK\nContent-Type: application/json\r\n${link}\r\n${body}`, stderr: "" };
    }

    if (method !== "GET") writes.push(`${method} ${path}`);
    if (method !== "GET" && opts.readOnly) return fail(403, "Must have admin rights to Repository.");

    if (method === "GET" && route === base) return okJson({ default_branch: defaultBranch, owner: { type: opts.cannotNameUsers ? "User" : "Organization" }, permissions: githubPermissions(callerLevel()) });
    if (method === "PATCH" && route === base) {
      if (!branches.has(fields.default_branch ?? "")) return fail(422, "Validation Failed");
      defaultBranch = fields.default_branch!;
      return okJson({ default_branch: defaultBranch });
    }
    if (method === "GET" && route === `${base}/collaborators`) {
      const directOnly = query.includes("affiliation=direct");
      return page(
        [...members.values()]
          .filter((m) => !m.pending && (!directOnly || !m.inherited))
          .map((m) => (m.roleName ? { login: m.username, role_name: m.roleName, permissions: githubPermissions(m.level) } : { login: m.username, role_name: githubRoleName(m.level) })),
      );
    }
    if (method === "GET" && route === `${base}/invitations`) {
      return page([...members.values()].filter((m) => m.pending).map((m) => ({ invitee: { login: m.username }, permissions: m.level === "write" ? "write" : "read" })));
    }

    const permission = /^\/repos\/acme\/widgets\/collaborators\/([^/]+)\/permission$/.exec(route);
    if (permission && method === "GET") {
      const target = decodeURIComponent(permission[1]!);
      if (opts.hidesPermissionsBelowPush && target.toLowerCase() !== caller.toLowerCase() && LEVEL_RANK[callerLevel()] < LEVEL_RANK.write) {
        return fail(opts.hidesPermissionsBelowPush, opts.hidesPermissionsBelowPush === 403 ? "Must have push access to view repository collaborators." : "Not Found");
      }
      const m = members.get(target.toLowerCase());
      if (!m || m.pending) return fail(404, exists(target) ? `${target} is not a user` : "Not Found");
      if (m.roleName) return okJson({ role_name: m.roleName, permission: githubRoleName(m.level), user: { login: m.username, permissions: githubPermissions(m.level) } });
      return okJson({ role_name: githubRoleName(m.level), permission: m.level });
    }

    const collaborator = /^\/repos\/acme\/widgets\/collaborators\/([^/]+)$/.exec(route);
    if (collaborator) {
      const user = decodeURIComponent(collaborator[1]!);
      if (method === "DELETE") {
        members.delete(user.toLowerCase());
        return okJson();
      }
      if (!exists(user)) return fail(404, "Not Found");
      const level: AccessLevel = opts.cannotNameUsers || fields.permission === "push" ? "write" : "read";
      const current = members.get(user.toLowerCase());
      if (current && !current.pending) {
        Object.assign(current, { level, inherited: false });
        return okJson();
      }
      const direct = (opts.addedDirectly ?? []).some((u) => u.toLowerCase() === user.toLowerCase());
      members.set(user.toLowerCase(), { username: user, level, inherited: false, pending: !direct });
      return direct ? okJson() : okJson({ id: 1, invitee: { login: user } });
    }

    const protection = /^\/repos\/acme\/widgets\/branches\/([^/]+)\/protection(\/restrictions\/users)?$/.exec(route);
    if (protection) {
      const branch = decodeURIComponent(protection[1]!);
      if (!branches.has(branch)) return fail(404, "Branch not found");
      if (opts.cannotProtect) return fail(403, "Upgrade to GitHub Pro or make this repository public to enable this feature.");
      const rule = rules.get(branch);
      if (!protection[2]) {
        if (method === "GET") return rule ? okJson(rule.restricted ? { restrictions: { users: rule.users.map((login) => ({ login })), teams: [], apps: [] } } : {}) : fail(404, "Branch not protected");
        if (method === "DELETE") {
          rules.delete(branch);
          return okJson();
        }
        const restrictions = (body as { restrictions?: { users?: string[] } | null }).restrictions;
        if (restrictions && opts.cannotNameUsers) return fail(422, "Only organization repositories can have users and team restrictions");
        rules.set(branch, { restricted: Boolean(restrictions), users: restrictions?.users ?? [] });
        return okJson({});
      }
      if (!rule || !rule.restricted) return fail(404, "Push restrictions not enabled");
      const users = (body as { users: string[] }).users;
      const lacking = users.filter((u) => {
        const m = members.get(u.toLowerCase());
        return !m || m.pending || LEVEL_RANK[m.level] < LEVEL_RANK.write;
      });
      if (lacking.length > 0) return fail(422, `Validation Failed: ${lacking.join(", ")} must have push access`);
      rule.users = [...users];
      return okJson(users.map((login) => ({ login })));
    }
    return fail(404, `fake gh has no route for ${method} ${path}`);
  };

  return { exec, writes, calls, keys: keys.snapshot, members: snapshot(members) };
}

const GITLAB_LEVEL: Record<AccessLevel, number> = { none: 0, guest: 10, read: 20, write: 30, admin: 40 };
const fromGitlab = (n: number): AccessLevel => (n >= 40 ? "admin" : n >= 30 ? "write" : n >= 20 ? "read" : n > 0 ? "guest" : "none");

export function fakeGitLab(opts: FakeForgeOpts): FakeForge {
  const members = memberTable(opts);
  const branches = new Set(opts.branches ?? ["main", "mattstack"]);
  const ids = new Map(opts.users.map((u, i) => [u.toLowerCase(), 101 + i]));
  const nameOf = (id: number) => opts.users.find((u) => ids.get(u.toLowerCase()) === id);
  const rules = new Map<string, { id: number; access_level: number; user_id: number | null; group_id: null }[]>();
  let nextEntry = 1;
  const writes: string[] = [];
  const project = "projects/acme%2Fwidgets";
  let defaultBranch = opts.defaultBranch ?? opts.firstPushed ?? "main";
  const fail = (status: number, message: string): ExecResult => ({ code: 1, stdout: JSON.stringify({ message }), stderr: `glab: ${status} ${message} (HTTP ${status})` });
  const row = (m: { username: string; level: AccessLevel; pending: boolean; gitlabLevel?: number }) => ({ id: ids.get(m.username.toLowerCase()), username: m.username, access_level: m.gitlabLevel ?? GITLAB_LEVEL[m.level], membership_state: m.pending ? "awaiting" : "active" });
  const keys = keyTable(opts);
  const calls: string[] = [];
  const caller = opts.caller ?? opts.users[0] ?? "";
  const callerAccess = (): number => {
    const m = members.get(caller.toLowerCase());
    const own = m && !m.pending ? (m.gitlabLevel ?? GITLAB_LEVEL[m.level]) : 0;
    return Math.max(own, opts.callerGroupLevel ?? 0);
  };
  const keyRow = (k: FakeKey & { id: number }) => ({ id: k.id, title: k.title, key: k.key, usage_type: k.usage ?? "auth_and_signing", expires_at: k.expires ?? null });

  const exec: Exec = (argv, o) => {
    const { method, path, fields, body } = parseApi(argv, o?.input);
    calls.push(`${method} ${path}`);
    const down = outageResult(opts, "glab");
    if (down) return down;
    const [route = "", query = ""] = path.split("?");

    const userKeys = /^users\/(\d+)\/keys$/.exec(route);
    if (userKeys && method === "GET") {
      const name = nameOf(Number(userKeys[1]));
      return name ? okJson(keys.of(name).map(keyRow)) : fail(404, "404 User Not Found");
    }
    if (route === "user/keys" && method === "GET") return okJson(keys.of(caller).map(keyRow));
    if (route === "user/keys" && method === "POST") {
      writes.push(`${method} ${path}`);
      if (keys.of(caller).some((k) => bareKey(k.key) === bareKey(fields.key ?? ""))) return fail(400, "key has already been taken");
      const added = keys.add(caller, { title: fields.title ?? "", key: fields.key ?? "", usage: (fields.usage_type as FakeKey["usage"]) ?? "auth_and_signing" });
      return okJson(keyRow(added));
    }
    const ownKey = /^user\/keys\/(\d+)$/.exec(route);
    if (ownKey && method === "DELETE") {
      writes.push(`${method} ${path}`);
      return keys.remove(caller, Number(ownKey[1])) ? okJson() : fail(404, "404 Not found");
    }
    if (method === "GET" && route === `${project}/events`) {
      if (opts.pushRecordRefused) return fail(403, "403 Forbidden");
      const entries = Object.entries(opts.pushes ?? {}).flatMap(([branch, record]) =>
        record.map((push, i) => ({ branch, push, from: i === 0 ? "0".repeat(40) : record[i - 1]!.tip })),
      );
      const params = new URLSearchParams(query);
      const perPage = Number(params.get("per_page") ?? 20);
      const pageNo = Number(params.get("page") ?? 1);
      return okJson(
        entries
          .reverse()
          .slice((pageNo - 1) * perPage, pageNo * perPage)
          .map((e) => ({ action_name: "pushed to", created_at: e.push.at ?? "2026-12-01T00:00:00Z", author_username: e.push.pusher, author: { username: e.push.pusher }, push_data: { commit_from: e.from, commit_to: e.push.tip, ref: e.branch, ref_type: "branch", action: "pushed" } })),
      );
    }
    const memberAll = /^projects\/acme%2Fwidgets\/members\/all\/(\d+)$/.exec(route);
    if (memberAll && method === "GET") {
      const name = nameOf(Number(memberAll[1]));
      if (opts.hidesPermissionsBelowPush && name?.toLowerCase() !== caller.toLowerCase() && callerAccess() < 30) return fail(opts.hidesPermissionsBelowPush, opts.hidesPermissionsBelowPush === 403 ? "403 Forbidden" : "404 Not found");
      const current = name ? members.get(name.toLowerCase()) : undefined;
      if (!name || !current) return fail(404, "404 Not found");
      return okJson(row(current));
    }

    if (method !== "GET") writes.push(`${method} ${path}`);
    if (method !== "GET" && opts.readOnly) return fail(403, "Forbidden");

    if (route === "user" && method === "GET") return okJson({ id: ids.get(caller.toLowerCase()), username: caller });
    if (route === "users") {
      const wanted = new URLSearchParams(query).get("username") ?? "";
      const id = ids.get(wanted.toLowerCase());
      return okJson(id === undefined ? [] : [{ id, username: nameOf(id) }]);
    }
    const user = /^users\/(\d+)$/.exec(route);
    if (user) {
      const name = nameOf(Number(user[1]));
      return name ? okJson({ id: Number(user[1]), username: name }) : fail(404, "404 User Not Found");
    }
    if (method === "PUT" && route === project) {
      if (!branches.has(fields.default_branch ?? "")) return fail(400, "Invalid default branch");
      defaultBranch = fields.default_branch!;
      return okJson({ default_branch: defaultBranch });
    }
    if (route === project) {
      const m = members.get(caller.toLowerCase());
      const own = m && !m.pending ? (m.gitlabLevel ?? GITLAB_LEVEL[m.level]) : 0;
      return okJson({ id: 42, namespace: opts.personalNamespace ? { id: 3, kind: "user", path: "acme", full_path: "acme" } : { id: 7, kind: "group", path: "acme", full_path: "acme" }, default_branch: defaultBranch, permissions: { project_access: own > 0 ? { access_level: own } : null, group_access: opts.callerGroupLevel ? { access_level: opts.callerGroupLevel } : null } });
    }
    if (method === "GET" && route === `${project}/members/all`) return okJson([...members.values()].map(row));
    if (method === "GET" && route === `${project}/members`) return okJson([...members.values()].filter((m) => !m.inherited).map(row));
    if (method === "POST" && route === `${project}/members`) {
      const name = nameOf(Number(fields.user_id));
      if (!name) return fail(404, "404 User Not Found");
      const current = members.get(name.toLowerCase());
      if (current && !current.inherited) return fail(409, "Member already exists");
      members.set(name.toLowerCase(), { username: name, level: fromGitlab(Number(fields.access_level)), inherited: false, pending: false });
      return okJson({});
    }
    const directMember = /^projects\/acme%2Fwidgets\/members\/(\d+)$/.exec(route);
    if (directMember && method === "GET") {
      const name = nameOf(Number(directMember[1]));
      const current = name ? members.get(name.toLowerCase()) : undefined;
      if (!name || !current || current.inherited) return fail(404, "404 Not found");
      return okJson(row(current));
    }
    const member = /^projects\/acme%2Fwidgets\/members\/(\d+)$/.exec(route);
    if (member) {
      const name = nameOf(Number(member[1]));
      const current = name ? members.get(name.toLowerCase()) : undefined;
      if (!name || !current || current.inherited) return fail(404, "404 Not found");
      if (method === "DELETE") members.delete(name.toLowerCase());
      else current.level = fromGitlab(Number(fields.access_level));
      return okJson({});
    }
    const branchRoute = /^projects\/acme%2Fwidgets\/repository\/branches\/(.+)$/.exec(route);
    if (branchRoute) return branches.has(decodeURIComponent(branchRoute[1]!)) ? okJson({}) : fail(404, "404 Branch Not Found");
    if (method === "POST" && route === `${project}/protected_branches`) {
      const b = body as { name?: string } | undefined;
      const name = b?.name ?? fields.name ?? "";
      if (rules.has(name)) return fail(409, "Protected branch already exists");
      const level = Number((body as { push_access_level?: number } | undefined)?.push_access_level ?? fields.push_access_level ?? 40);
      rules.set(name, [{ id: nextEntry++, access_level: level, user_id: null, group_id: null }]);
      return okJson({});
    }
    const rule = /^projects\/acme%2Fwidgets\/protected_branches\/(.+)$/.exec(route);
    if (rule) {
      const name = decodeURIComponent(rule[1]!);
      const entries = rules.get(name);
      if (!entries) return fail(404, "404 Not found");
      if (method === "GET") return okJson({ name, push_access_levels: entries });
      if (method === "DELETE") {
        rules.delete(name);
        return okJson();
      }
      const allowed = (body as { allowed_to_push: Record<string, unknown>[] }).allowed_to_push;
      if (opts.cannotNameUsers && allowed.some((c) => typeof c.user_id === "number")) return fail(422, "allowed_to_push user_id is not available on this plan");
      for (const change of allowed) {
        if (change._destroy === true) rules.set(name, (rules.get(name) ?? []).filter((e) => e.id !== change.id));
        else if (typeof change.user_id === "number") rules.get(name)!.push({ id: nextEntry++, access_level: 40, user_id: change.user_id, group_id: null });
        else if (typeof change.access_level === "number") rules.get(name)!.push({ id: nextEntry++, access_level: change.access_level, user_id: null, group_id: null });
      }
      return okJson({});
    }
    return fail(404, `fake glab has no route for ${method} ${path}`);
  };

  return { exec, writes, calls, keys: keys.snapshot, members: snapshot(members) };
}
