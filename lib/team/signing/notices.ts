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

/** `org` goes into the command a notice names, so it acts on the right org on a Mac with several. */
export function noticeFor(kind: NoticeKind, scope: ScopeId, pusher: Pusher | null, org: string): Notice | null {
  const { name, opening, were } = label(scope);
  const by = who(pusher);
  const key = NOTICE_KEYS[kind];
  const reviewArg = `${scope === "org" ? "org" : name} --team ${org}`;
  if (kind === "tampered") return { key, title: `${opening} ${were} changed outside mattstack`, body: `${opening} ${were} changed outside mattstack by ${by}. rt keeps the last copy it checked until an owner's rt puts it back.` };
  if (kind === "reverted") return { key, title: `rt put back ${name}`, body: `${opening} ${were} changed outside mattstack by ${by}. rt put it back.` };
  if (kind === "stale-signer") return { key, title: `A change to ${name} waits for a review`, body: `The latest change to ${name} was signed by ${by}, who no longer has access. Keep it or put it back with rt team review ${reviewArg}.` };
  if (kind === "rewound") return { key, title: "The org's history was rewritten", body: `The org's history was rewritten by ${by}, so ${name} waits for an owner's rt to restore it.` };
  if (kind === "restore-stopped") return { key, title: `rt stopped restoring ${name}`, body: `rt stopped restoring ${name}: a different change already follows in the org's history, so an org owner decides which one stays.` };
  if (kind === "merge-pushed") return { key, title: "A merge was pushed into the org's data", body: `${by === "someone" ? "Someone" : by} pushed a merge into the org's data. rt checked both sides.` };
  return null;
}

/** The scope's owners, and the org's admins and owners; never a member. */
export function isNoticeRecipient(roles: OrgRoles, scope: ScopeId, username: string): boolean {
  const role = roleOf(username, roles);
  if (isOrgAdmin(role)) return true;
  return scope !== "org" && role.kind === "owner" && role.teams.includes(scope.slice("team:".length));
}

/**
 * The last notice per scope and kind: when, and what event it told (the tip, or a stale signer's link). The daemon keeps
 * it in its KV, so a restart repeats nothing.
 */
export type NoticeLimiter = { seen(id: string): { at: number; what: string } | null; mark(id: string, at: number, what: string): void };

export function memoryLimiter(): NoticeLimiter {
  const seen = new Map<string, { at: number; what: string }>();
  return { seen: (id) => seen.get(id) ?? null, mark: (id, at, what) => void seen.set(id, { at, what }) };
}

const HOUR_MS = 60 * 60 * 1000;

const HELD_KINDS: Partial<Record<string, NoticeKind>> = { tampered: "tampered", "stale-signer": "stale-signer", rewound: "rewound" };

/** What a hold is about, so a hold still standing is the same event whatever else moves the tip: a stale signer's link, a tamper's last valid link, a rewind's mark. */
function eventOf(o: { pull: CheckedPull; tip: string }, scope: ScopeId): string {
  const outcome = o.pull.record?.outcomes?.[scope];
  if (outcome?.kind === "stale-signer" && outcome.link !== undefined) return outcome.link.commit;
  if (outcome?.kind === "tampered" && outcome.at !== null) return outcome.at.commit;
  if (outcome?.kind === "rewound") return o.pull.record?.state?.mark ?? o.tip;
  return o.tip;
}

/**
 * The notices one checked pull owes this Mac's user. Each event is told once: a hold still standing at the next pull is
 * not told again, and a new event for the same scope and kind waits out the hour since the last. `reverted`,
 * `restoreStopped` and `restored` are what the owner's own rt did after the check. `signers` names a stale signer from
 * their own signature. A `dryRun` reads the limiter without marking it.
 */
export function ownerNotices(o: {
  pull: CheckedPull;
  username: string;
  roles: OrgRoles;
  org: string;
  tip: string;
  pusher: Pusher | null;
  limiter: NoticeLimiter;
  now: number;
  reverted?: ScopeId[];
  restoreStopped?: ScopeId[];
  restored?: boolean;
  signers?: Partial<Record<ScopeId, Pusher>>;
  /** Who pushed a tampered scope's newest change; a scope listed with null names no one. */
  changers?: Partial<Record<ScopeId, Pusher | null>>;
  dryRun?: boolean;
}): (Notice & { scope: ScopeId })[] {
  const due: [NoticeKind, ScopeId, string][] = [];
  for (const held of o.pull.scopesHeld) {
    const kind = held.kind === "tampered" && o.reverted?.includes(held.scope) ? "reverted" : HELD_KINDS[held.kind];
    if (kind === undefined || (kind === "rewound" && o.restored)) continue;
    due.push([kind, held.scope, eventOf(o, held.scope)]);
  }
  for (const scope of o.restoreStopped ?? []) due.push(["restore-stopped", scope, o.pull.record?.state?.mark ?? o.tip]);
  if ((o.pull.mergesDecided ?? []).length > 0) due.push(["merge-pushed", "org", o.pull.mergesDecided!.join(",")]);
  const out: (Notice & { scope: ScopeId })[] = [];
  for (const [kind, scope, what] of due) {
    if (!isNoticeRecipient(o.roles, scope, o.username)) continue;
    const pusher =
      kind === "stale-signer" ? (o.signers?.[scope] ?? o.pusher) : (kind === "tampered" || kind === "reverted") && o.changers !== undefined && scope in o.changers ? (o.changers[scope] ?? null) : o.pusher;
    const notice = noticeFor(kind, scope, pusher, o.org);
    if (notice === null) continue;
    // A put-back and the hold it ended are one event to the owner, so they share a slot.
    const id = `${scope}\0${kind === "reverted" ? NOTICE_KEYS.tampered : notice.key}`;
    const last = o.limiter.seen(id);
    if (last !== null && (last.what === what || o.now - last.at < HOUR_MS)) continue;
    if (!o.dryRun) o.limiter.mark(id, o.now, what);
    out.push({ ...notice, scope });
  }
  return out;
}
