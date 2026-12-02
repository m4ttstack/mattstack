/**
 * Setup intent — the one in-flight choice (create/join/restore a team) that
 * survives across the dry-run/apply boundary and a resumed `rt setup`.
 * Runtime-only, never committed: ~/.mattstack/rt/setup-intent.json.
 */

import { dirname, join } from "path";
import type { OrgRef } from "./contract.ts";
import type { Probes } from "./probes.ts";
import type { Anchor } from "../team/signing/anchor.ts";

export const INVITE_POINTER_VERSION = 2;

export interface InvitePointer {
  v: 2;
  team: string;
  name: string;
  remote: string;
  owner: string;
  forge: string;
  createdAt: string;
  username: string;
  teams: string[];
  /** Board peering, pre-minted at invite time: the owner's machine registers
      the invitee's board on the switchboard and seals the per-board token
      here, because at join time the invitee cannot yet decrypt team secrets
      (their age key becomes a recipient only after the owner's members sync).
      Absent when the owner's Mac holds no switchboard admin token or the
      register failed. `url` appears only in a pointer from an older rt. */
  switchboard?: { url?: string; token: string };
  /** The branch holding the org's data, read from main's pointer at invite time; absent for an org whose data lives on main. */
  dataBranch?: string;
  /** A signed org's starting trust, from the inviting Mac's record; absent for an org that is not signed. */
  anchor?: Anchor;
}

export interface SetupIntent {
  v: 1;
  at: string;
  mode: "create" | "join" | "restore" | "solo";
  team?: { slug: string; name: string; remote: string; others: boolean; firstTeam?: string };
  join?: { id: string; keyB64: string; pointer: InvitePointer };
  /** `url` is what `rt home restore` cloned; an intent from an older rt carries only `homeRepo`. */
  restore?: { homeRepo: string; url?: string };
  /** Orthogonal to `mode` — create and join both need one; restore keeps its own under `restore.homeRepo`. */
  homeRepo?: string;
}

/** `org/repo`: the shape `restore.homeRepo` is recorded in, and what home.restore finds in the clone's origin. */
export const HOME_REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export function intentPath(home: string): string {
  return join(home, ".mattstack", "rt", "setup-intent.json");
}

export function readIntent(p: Pick<Probes, "readFile" | "home">): SetupIntent | null {
  const raw = p.readFile(intentPath(p.home));
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as SetupIntent;
  } catch {
    return null;
  }
}

export function writeIntent(p: Pick<Probes, "writeFile" | "mkdirp" | "home">, intent: SetupIntent): void {
  const path = intentPath(p.home);
  p.mkdirp(dirname(path));
  p.writeFile(path, JSON.stringify(intent), 0o600);
}

export function clearIntent(p: Pick<Probes, "removeFile" | "home">): void {
  p.removeFile(intentPath(p.home));
}

/**
 * create/join carry the org identity on the intent itself; restore and the
 * no-intent case fall back to whatever the daemon already discovered on
 * disk. With more than one org the first by name wins, the rule `currentOrg`
 * states; `listOrgs` returns directory order, so it is sorted here.
 */
export function orgRefFromIntent(intent: SetupIntent | null, orgs: string[]): OrgRef {
  if (intent?.mode === "create" && intent.team) {
    return { slug: intent.team.slug, name: intent.team.name, mode: "create" };
  }
  if (intent?.mode === "join" && intent.join) {
    return { slug: intent.join.pointer.team, name: intent.join.pointer.name, mode: "join" };
  }
  const first = [...orgs].sort()[0] ?? "";
  if (intent?.mode === "restore") {
    return { slug: first, name: first, mode: "restore" };
  }
  // solo carries no team; the discovered clones still decide the ref so a machine that later has a team never reads as solo.
  return { slug: first, name: first, mode: "none" };
}
