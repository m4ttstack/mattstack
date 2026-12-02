/**
 * The desktop notices a check sends a scope's owners: a scope changed outside mattstack (held or put back), a change
 * signed by someone who lost access, a rewritten history and a restore that stopped, and a merge someone pushed. Only
 * the scope's owners and the org's admins and owners get them, at most one per scope and kind an hour.
 */

import type { OrgRoles } from "../../../packages/rt-client/src/settings/active-team.ts";
import { isOrgAdmin, roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import type { CheckedPull } from "./checked-pull.ts";
import type { ScopeId } from "./types.ts";

export type NoticeKind = "tampered" | "stale-signer" | "rewound" | "restore-stopped" | "reverted" | "merge-pushed";

/** The notification event each kind sends under; a person turns one off in the console like any other. */
export const NOTICE_KEYS = {
  tampered: "org_tampered",
  "stale-signer": "org_stale_signer",
  rewound: "org_rewound",
  "restore-stopped": "org_restore_stopped",
  reverted: "org_reverted",
  "merge-pushed": "org_merge_pushed",
} as const satisfies Record<NoticeKind, string>;

export type NoticeKey = (typeof NOTICE_KEYS)[NoticeKind];

/** `verified`: the forge's push record names them; otherwise it is the commit's author, which anyone can write. */
export type Pusher = { name: string; verified: boolean };

export type Notice = { key: NoticeKey; title: string; body: string };

/** `opening` starts a sentence; a team's name stays as its owners wrote it. */
function label(scope: ScopeId): { name: string; opening: string; were: string } {
  return scope === "org" ? { name: "the org's shared files", opening: "The org's shared files", were: "were" } : { name: scope.slice("team:".length), opening: scope.slice("team:".length), were: "was" };
}


function who(pusher: Pusher | null): string {
  if (pusher === null) return "someone";
  return pusher.verified ? pusher.name : `${pusher.name} (unverified)`;
}

export function noticeFor(kind: NoticeKind, scope: ScopeId, pusher: Pusher | null): Notice | null {
  const { name, opening, were } = label(scope);
  const by = who(pusher);
  const key = NOTICE_KEYS[kind];
  const reviewArg = scope === "org" ? "org" : name;
  if (kind === "tampered") return { key, title: `${opening} ${were} changed outside mattstack`, body: `${opening} ${were} changed outside mattstack by ${by}. rt keeps the last copy it checked until an owner's rt puts it back.` };
  if (kind === "reverted") return { key, title: `rt put back ${name}`, body: `${opening} ${were} changed outside mattstack by ${by}. rt put it back.` };
  if (kind === "stale-signer") return { key, title: `A change to ${name} waits for a review`, body: `The latest change to ${name} was signed by ${by}, who no longer has access. Keep it or put it back with rt team review ${reviewArg}.` };
  if (kind === "rewound") return { key, title: "The org's history was rewritten", body: `The org's history was rewritten by ${by}, so ${name} waits for an owner's rt to restore it.` };
  if (kind === "restore-stopped") return { key, title: `rt stopped restoring ${name}`, body: `rt stopped restoring ${name}: a different change already follows in the org's history, so an org owner decides which one stays.` };
  if (kind === "merge-pushed") return { key, title: `A merge was pushed into ${name}`, body: `${by === "someone" ? "Someone" : by} pushed a merge into ${name}. rt checked both sides.` };
  return null;
}

/** The scope's owners, and the org's admins and owners; never a member. */
export function isNoticeRecipient(roles: OrgRoles, scope: ScopeId, username: string): boolean {
  const role = roleOf(username, roles);
  if (isOrgAdmin(role)) return true;
  return scope !== "org" && role.kind === "owner" && role.teams.includes(scope.slice("team:".length));
}

/** When a notice for a scope and key last went out; the daemon keeps it in its KV so a restart does not repeat one. */
export type NoticeLimiter = { last(id: string): number | null; mark(id: string, at: number): void };

export function memoryLimiter(): NoticeLimiter {
  const seen = new Map<string, number>();
  return { last: (id) => seen.get(id) ?? null, mark: (id, at) => void seen.set(id, at) };
}

const HOUR_MS = 60 * 60 * 1000;

const HELD_KINDS: Partial<Record<string, NoticeKind>> = { tampered: "tampered", "stale-signer": "stale-signer", rewound: "rewound" };

/**
 * The notices one checked pull owes this Mac's user. `reverted` and `restoreStopped` are what the owner's own rt did
 * after the check; a reverted scope says it was put back instead of held.
 */
export function ownerNotices(o: {
  pull: CheckedPull;
  username: string;
  roles: OrgRoles;
  pusher: Pusher | null;
  limiter: NoticeLimiter;
  now: number;
  reverted?: ScopeId[];
  restoreStopped?: ScopeId[];
}): (Notice & { scope: ScopeId })[] {
  const due: [NoticeKind, ScopeId][] = [];
  for (const held of o.pull.scopesHeld) {
    const kind = held.kind === "tampered" && o.reverted?.includes(held.scope) ? "reverted" : HELD_KINDS[held.kind];
    if (kind !== undefined) due.push([kind, held.scope]);
  }
  for (const scope of o.restoreStopped ?? []) due.push(["restore-stopped", scope]);
  if ((o.pull.mergesDecided ?? []).length > 0) due.push(["merge-pushed", "org"]);
  const out: (Notice & { scope: ScopeId })[] = [];
  for (const [kind, scope] of due) {
    if (!isNoticeRecipient(o.roles, scope, o.username)) continue;
    const notice = noticeFor(kind, scope, o.pusher);
    if (notice === null) continue;
    // A put-back and the hold it ended are one event to the owner, so they share the hour.
    const id = `${scope}\0${kind === "reverted" ? NOTICE_KEYS.tampered : notice.key}`;
    const last = o.limiter.last(id);
    if (last !== null && o.now - last < HOUR_MS) continue;
    o.limiter.mark(id, o.now);
    out.push({ ...notice, scope });
  }
  return out;
}
