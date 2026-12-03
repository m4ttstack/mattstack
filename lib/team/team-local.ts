/**
 * Per-team facts that are true of THIS MACHINE, not of the team — kept beside
 * the mint records at ~/.mattstack/rt/teams/<slug>.json (0600) and never
 * synced anywhere.
 *
 * `rtMayManageMembership` is the reason this file exists, and the reason it is
 * local. It is a permission the operator grants, so it must not be readable
 * from the team repo: that repo is other-party content for everyone except its
 * owner, and a synced flag would let a team's author turn on a privileged
 * capability on a member's machine — the precise bug the permission exists to
 * prevent (MAT-387).
 */

import { dirname, join } from "path";
import { UserActionableError } from "../errors.ts";
import type { Probes } from "../setup/probes.ts";
import { validBranch } from "./org-marker.ts";

export interface TeamLocalRecord {
  /** rt created this org's remote itself (`gh repo create`). Provenance only: it confers nothing. */
  createdByRt: boolean;
  /**
   * This machine's clone arrived by redeeming an invite. Provenance, like
   * `createdByRt`, confers nothing on its own: it only decides that this
   * machine's snapshot engine is pull-only, because members do not push the
   * team repo. Absent means false, so a clone that predates this field keeps
   * pushing rather than silently going inert.
   */
  joinedByRt: boolean;
  /** When the redeem stamped `joinedByRt`: how long this Mac has waited for the admin's approval. */
  joinedAt?: string;
  /** The team's display name from the invite this Mac redeemed. */
  teamName?: string;
  /** The admin who made that invite, named on the wait for their approval. */
  invitedBy?: string;
  /** The operator has asked rt to manage this org's forge access from this Mac: it grants the repo access each role needs and keeps the data branch's push list, following the org's roles (`lib/team/forge-access-apply.ts`). It never lowers anyone's repo access. Absent means false: a permission that was never granted is not held. */
  rtMayManageMembership: boolean;
  /**
   * The age recipient this machine sent the owner when it redeemed its
   * invite. Read without the keychain, it tells whether the team's secrets
   * are encrypted to this machine yet, before Install has written the
   * personal recipients file.
   */
  agePublicKey?: string;
  /**
   * This member's username on the org's forge, recorded at join, at create
   * and by setup. The resolver reads it to pick the active team and the write
   * guard reads it for the member's role, so it has to be on disk: neither
   * may spawn a forge CLI.
   */
  forgeUsername?: string;
  /** This Mac's creator roles still need a forge login or a commit. */
  creatorPending?: { team: string; agePublicKey?: string };
  /** This Mac's own create still has to sign the new org, or record the signed commit it made; nothing else signs on a create rerun. */
  signingPending?: true;
  /**
   * The public key that signed the org, which the forge refused at create; each create or setup run asks again until
   * that key is on the forge. `true` is an older rt's record, which names no key.
   */
  keyRegistrationPending?: string | true;
  /** New packs (with their org-relative paths) whose share commit has not landed; `rt team publish` commits them. */
  pendingPackShares?: PendingPackShare[];
  /** The folder this record was copied from by the org.folder move; cleared once the old-name records are gone, so a later run removes only what a move left behind. */
  movedFrom?: string;
  /** A branch other than the data branch this Mac chose to publish from; the daemon auto-commits there too. */
  trialBranch?: string;
  /** The branch holding the org's data, written by join and the data-branch move. It sits outside the copy, so a branch switch cannot change it, and every recovery reads it before the pointer. */
  dataBranch?: string;
  /** Origin's last known tip of the data branch, kept for when origin loses the branch and a pruning fetch drops the tracking ref. */
  dataBranchTip?: string;
  /** The last forge access apply on this Mac. */
  forgeAccess?: ForgeAccessRecord;
}

export interface ForgeAccessRecord {
  /** The wanted access rt last applied (`fingerprintOf`); the daemon applies again when the org's roles or roster move it. */
  fingerprint: string;
  /** What the forge refused at the last apply, as the steps to do by hand. */
  manualSteps: string[];
}

export interface PendingPackShare {
  pack: string;
  paths: string[];
}

function pendingPackShares(raw: unknown): PendingPackShare[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is PendingPackShare =>
    typeof entry?.pack === "string" && Array.isArray(entry.paths) && entry.paths.length > 0 && entry.paths.every((path: unknown) => typeof path === "string"));
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function isForgeAccessRecord(v: unknown): v is ForgeAccessRecord {
  const r = v as Partial<ForgeAccessRecord> | null | undefined;
  return typeof r?.fingerprint === "string" && isStrings(r.manualSteps);
}

const RECORD_MODE = 0o600;
const RECORD_DIR_MODE = 0o700;

export function teamLocalPath(home: string, slug: string): string {
  return join(home, ".mattstack", "rt", "teams", `${slug}.json`);
}

const EMPTY: TeamLocalRecord = { createdByRt: false, joinedByRt: false, rtMayManageMembership: false };

/** Unreadable, absent, or malformed all yield the same all-false record: a machine that cannot prove it holds a permission does not hold it. */
export function readTeamLocal(p: Pick<Probes, "readFile" | "home">, slug: string): TeamLocalRecord {
  const raw = p.readFile(teamLocalPath(p.home, slug));
  if (raw === null) return { ...EMPTY };
  try {
    const parsed = JSON.parse(raw) as Partial<TeamLocalRecord>;
    return {
      createdByRt: parsed.createdByRt === true,
      joinedByRt: parsed.joinedByRt === true,
      rtMayManageMembership: parsed.rtMayManageMembership === true,
      ...(typeof parsed.joinedAt === "string" ? { joinedAt: parsed.joinedAt } : {}),
      ...(typeof parsed.teamName === "string" && parsed.teamName.trim() !== "" ? { teamName: parsed.teamName } : {}),
      ...(typeof parsed.invitedBy === "string" && parsed.invitedBy.trim() !== "" ? { invitedBy: parsed.invitedBy } : {}),
      ...(typeof parsed.agePublicKey === "string" && parsed.agePublicKey.startsWith("age1") ? { agePublicKey: parsed.agePublicKey } : {}),
      ...(parsed.creatorPending && typeof parsed.creatorPending.team === "string" ? {
        creatorPending: { team: parsed.creatorPending.team, ...(typeof parsed.creatorPending.agePublicKey === "string" ? { agePublicKey: parsed.creatorPending.agePublicKey } : {}) },
      } : {}),
      ...(typeof parsed.forgeUsername === "string" && parsed.forgeUsername.trim() !== "" ? { forgeUsername: parsed.forgeUsername.trim() } : {}),
      ...(parsed.signingPending === true ? { signingPending: true as const } : {}),
      ...(parsed.keyRegistrationPending === true || (typeof parsed.keyRegistrationPending === "string" && parsed.keyRegistrationPending.trim() !== "") ? { keyRegistrationPending: parsed.keyRegistrationPending } : {}),
      ...(typeof parsed.trialBranch === "string" && parsed.trialBranch !== "" ? { trialBranch: parsed.trialBranch } : {}),
      ...(typeof parsed.dataBranch === "string" && validBranch(parsed.dataBranch) ? { dataBranch: parsed.dataBranch } : {}),
      ...(typeof parsed.dataBranchTip === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(parsed.dataBranchTip) ? { dataBranchTip: parsed.dataBranchTip } : {}),
      ...(typeof parsed.movedFrom === "string" && parsed.movedFrom !== "" ? { movedFrom: parsed.movedFrom } : {}),
      ...(isForgeAccessRecord(parsed.forgeAccess) ? { forgeAccess: parsed.forgeAccess } : {}),
      ...(pendingPackShares(parsed.pendingPackShares).length > 0 ? { pendingPackShares: pendingPackShares(parsed.pendingPackShares) } : {}),
    };
  } catch {
    return { ...EMPTY };
  }
}

type RecordWriter = Pick<Probes, "home" | "mkdirp" | "writeFile" | "chmod" | "rename">;

/** Written beside the record and renamed over it: the daemon reads this file every snapshot round, and a torn read would drop a pending share's hold. */
export function writeTeamLocal(p: RecordWriter, slug: string, record: TeamLocalRecord): void {
  const path = teamLocalPath(p.home, slug);
  const temp = `${path}.${process.pid}.tmp`;
  p.mkdirp(dirname(path));
  p.chmod(dirname(path), RECORD_DIR_MODE);
  p.writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, RECORD_MODE);
  p.chmod(temp, RECORD_MODE);
  p.rename(temp, path);
}

const LOCK_TRIES = 50;
const LOCK_WAIT_MS = 20;

/** Several rt processes update one record (a share, setup, a publish); without the lock a read-modify-write can drop another's field. A lock still there after a second is a dead writer's, so it is taken over. */
export function withRecordLock<T>(p: RecordWriter & Pick<Probes, "mkdirExclusive" | "removeDir" | "sleepSync">, slug: string, fn: () => T): T {
  const lock = `${teamLocalPath(p.home, slug)}.lock`;
  p.mkdirp(dirname(lock));
  let held = false;
  for (let i = 0; i < LOCK_TRIES && !held; i++) {
    held = p.mkdirExclusive(lock);
    if (!held) p.sleepSync(LOCK_WAIT_MS);
  }
  if (!held) {
    p.removeDir(lock);
    held = p.mkdirExclusive(lock);
  }
  try {
    return fn();
  } finally {
    if (held) p.removeDir(lock);
  }
}

/** A roster write lands in the org this Mac reads settings from, so a verb named for any other org would read one store and write another. */
export function assertCurrentOrg(slug: string, current: string | null, verb: string): void {
  if (current === slug) return;
  if (current === null) {
    throw new UserActionableError("org-not-on-this-mac", `This Mac has no clone of the ${slug} org, so its roster can't change here.`, {}, { next: "rt team join" });
  }
  throw new UserActionableError("org-not-current", `This Mac reads settings from the ${current} org, not ${slug}, so the ${slug} roster can't change here.`, {}, { next: `rt ${verb} --team ${current}` });
}

/** Merges one field without clobbering the rest — callers set `createdByRt` and the operator sets the permission, at different times. */
export function updateTeamLocal(
  p: RecordWriter & Pick<Probes, "readFile" | "mkdirExclusive" | "removeDir" | "sleepSync">,
  slug: string,
  patch: Partial<TeamLocalRecord>,
): TeamLocalRecord {
  return editTeamLocal(p, slug, () => patch);
}

/** Like updateTeamLocal, with the patch computed from the record as it stands under the lock. */
export function editTeamLocal(
  p: RecordWriter & Pick<Probes, "readFile" | "mkdirExclusive" | "removeDir" | "sleepSync">,
  slug: string,
  edit: (current: TeamLocalRecord) => Partial<TeamLocalRecord>,
): TeamLocalRecord {
  return withRecordLock(p, slug, () => {
    const current = readTeamLocal(p, slug);
    const next = { ...current, ...edit(current) };
    writeTeamLocal(p, slug, next);
    return next;
  });
}
