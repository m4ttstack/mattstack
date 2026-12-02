/**
 * `rt team members sync|remove` — the owner side of the invite loop: sync
 * turns each outstanding invite record with a posted reply into a sops
 * recipient and a roster entry; remove drops the roster entry and re-encrypts
 * every domain file without that member's key. It revokes forge access only
 * when this machine holds `rtMayManageMembership` for the org; otherwise it
 * says so, because removal fails open.
 *
 * Every reply blob crossing `relay.readReply` is attacker-controlled (the
 * relay itself, or anyone who intercepted the invite code, could have
 * posted it) — `openReply` only proves the blob decrypted under THIS
 * invite's key/AAD, not that its `agePublicKey` is actually a usable age
 * recipient, and not that it is a NEW recipient rather than an echo of one
 * that already exists. `.sops.yaml` is committed to the team repo and an
 * invitee necessarily has forge read before they can redeem at all (whoever
 * administers the repo granted it; since MAT-387 that is no longer rt), so the
 * owner's own public key is readable by any invitee before they ever reply — a reply that echoes an
 * existing recipient's key back is checked for and refused (first-claim-wins:
 * a key belongs to exactly one handle), and `membersRemove` separately
 * refuses outright to remove whatever key this machine's own age identity
 * resolves to (read-only — never minted for this check; a machine with no
 * key yet cannot be removing its own), regardless of which roster entry it
 * was filed under. Either guard alone closes the owner-lockout path; both
 * are kept so one is never load-bearing for the other.
 */

import { join } from "path";
import { ensureAgeKey, readAgeKey } from "../home/age-key.ts";
import { orgDirUnder, orgSettingsPath } from "../rt-paths.ts";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import type { SecretsSeams } from "../secrets/store.ts";
import { addTeamRecipient, readTeamRecipients, removeTeamRecipient } from "../secrets/team-store.ts";
import { currentOrg, parseStoreText, readStore } from "../settings/stores.ts";
import { orgStoreChangeRefusal } from "../../packages/rt-client/src/settings/org-store-guard.ts";
import { SettingsOwnershipRefusal } from "../../packages/rt-client/src/settings/write.ts";
import { setSetting } from "../settings/write.ts";
import { UserActionableError } from "../errors.ts";
import type { Probes } from "../setup/probes.ts";
import { markerState } from "./org-marker.ts";
import { parseOriginUrl } from "../setup/team-settings.ts";
import { revokeRead, type RevokeAccess } from "./forge.ts";
import { canonicalHandle, realReadAdminSecret, realReadLocalSecret, revokeBoard, type ReadAdminSecret, type ReadLocalSecret } from "./board-peers.ts";
import { storedForgeToken } from "./stored-forge-token.ts";
import { scrub } from "./redact.ts";
import { assertMayWrite, roleFor, rolesFor } from "./roles.ts";
import { orgOwnersAsk, roleOf, writeRefusalFor } from "../../packages/rt-client/src/settings/org-roles.ts";
import { followRosterChange } from "./admin-secrets.ts";
import { rotateSupportKey } from "../support/org-key.ts";
import * as out from "../ui/out.ts";
import { assertTeamFolders } from "./team-names.ts";
import { assertCurrentOrg, readTeamLocal } from "./team-local.ts";
import { applyEdits, modify, parse as parseJsonc } from "jsonc-parser";
import { orgStoreFile } from "./org-store.ts";
import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
import type { CommitSignedResult } from "./signing/commit-signed.ts";
import { commitInOrg, heldSentence, type OrgSigning } from "./signing/org-writes.ts";
import { openReply } from "./invite-crypto.ts";
import { readInviteRecords, removeInviteRecord } from "./invite-records.ts";
import type { RelayClient } from "./relay-client.ts";
import { warn as warnLine, type ShownWarning } from "../ui/warn.ts";

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const AGE_HRP = "age";
// A real age X25519 recipient is HRP "age" + a fixed 32-byte payload, bech32-encoded
// as 52 five-bit data groups plus a 6-character checksum — always exactly 58
// characters after "age1", never fewer or more.
const AGE_DATA_CHARS = 58;

function bech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i]!;
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const lead = [...hrp].map((c) => c.charCodeAt(0) >>> 5);
  const tail = [...hrp].map((c) => c.charCodeAt(0) & 31);
  return [...lead, 0, ...tail];
}

/**
 * Real bech32 (BIP-173) validation — not a charset/length sniff. Rejects
 * mixed case, decodes every data character against the bech32 charset, pins
 * the exact length a real age recipient always has, verifies the
 * 6-character checksum against the "age" HRP, AND checks BIP-173's
 * non-zero-padding rule: the payload is a 32-byte (256-bit) key packed into
 * 52 five-bit groups (260 bits), so the final payload group's low 4 bits
 * carry no real data and `age-keygen` always zeros them — a forged key can
 * carry a valid checksum over a DIRTY final group, which real `age` rejects
 * ("non-zero padding") but a checksum-only check would happily accept. A
 * charset-valid, length-valid, checksum-valid string that fails either of
 * these two structural checks was never produced by `age-keygen` and is
 * rejected here, before it can ever reach `addTeamRecipient`/`.sops.yaml` —
 * the fresh-team path has no other gate, since `reencryptTeamSecrets` is a
 * no-op with zero domain files.
 */
export function isValidAgePublicKey(key: string): boolean {
  if (key.length !== AGE_HRP.length + 1 + AGE_DATA_CHARS) return false;
  if (key !== key.toLowerCase()) return false;
  if (!key.startsWith(`${AGE_HRP}1`)) return false;

  const dataPart = key.slice(AGE_HRP.length + 1);
  const values: number[] = [];
  for (const ch of dataPart) {
    const idx = BECH32_CHARSET.indexOf(ch);
    if (idx === -1) return false;
    values.push(idx);
  }

  // 58 data characters = 52 payload groups + 6 checksum groups; the last
  // payload group is index length-7 (58-7 = 51, the 52nd and final payload
  // group before the checksum begins).
  if ((values[values.length - 7]! & 0b1111) !== 0) return false;

  return bech32Polymod([...bech32HrpExpand(AGE_HRP), ...values]) === 1;
}

export function base64ToKey(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/**
 * The read-only half of `ensureAgeKey`'s "key already exists" branch —
 * derives this machine's own public key from whatever private key is
 * already in the keychain, WITHOUT ever minting one. `membersRemove`'s
 * own-key guard must never provision a keychain item as a side effect of a
 * removal: a machine with no key yet cannot possibly be the one removing
 * its own key, so `null` here means "skip the comparison," not "go mint one
 * and compare against that."
 */
async function readOwnPublicKeyIfPresent(secrets: SecretsSeams): Promise<string | null> {
  const existing = await readAgeKey(secrets.ageKeySeam);
  if (!("key" in existing)) return null;
  const derived = await secrets.ageKeySeam.run(["age-keygen", "-y"], { input: existing.key, sensitive: true });
  if (derived.code !== 0) {
    throw new MembersKeyError("rt could not read this Mac's secrets key", `age-keygen -y: could not derive the public key from the stored private key\n${derived.stderr}`);
  }
  return derived.stdout.trim();
}

interface RosterMember {
  username: string;
  agePublicKey?: string;
  [key: string]: unknown;
}

function readRoster(seams: MembersSeams, slug: string): RosterMember[] {
  const store = seams.readTeamStore(slug);
  return Array.isArray(store["mattstack.roster"]) ? (store["mattstack.roster"] as RosterMember[]) : [];
}

/** Roster rows are hand-editable, so a row without a string username never matches and is written back untouched. Names compare the way the switchboard compares board names. */
function isMember(m: RosterMember, handle: string): boolean {
  return typeof m?.username === "string" && canonicalHandle(m.username) === canonicalHandle(handle);
}

export function withRosterKey(roster: RosterMember[], handle: string, agePublicKey: string): RosterMember[] {
  return roster.some((m) => isMember(m, handle))
    ? roster.map((m) => (isMember(m, handle) ? { ...m, agePublicKey } : m))
    : [...roster, { username: handle, agePublicKey }];
}

export function withoutMember(roster: RosterMember[], handle: string): { roster: RosterMember[]; removed: RosterMember | null } {
  const removed = roster.find((m) => isMember(m, handle)) ?? null;
  return { roster: removed ? roster.filter((m) => !isMember(m, handle)) : roster, removed };
}

/** Sets (or overwrites) one roster entry's `agePublicKey`: the sync-time record of which sops recipient a handle maps to, so `membersRemove` can find it later without a `--key` argument. */
function recordRosterKey(seams: MembersSeams, slug: string, handle: string, agePublicKey: string): void {
  seams.writeSetting("mattstack.roster", withRosterKey(readRoster(seams, slug), handle, agePublicKey), "org");
}

/** An entry with a key already, or a key already under another name, is left for a person to sort out. */
function recordOwnKey(p: Probes, seams: MembersSeams, slug: string, agePublicKey: string): void {
  const me = seams.readTeamLocal(p, slug).forgeUsername;
  if (!me) return;
  const roster = readRoster(seams, slug);
  const entry = roster.find((m) => isMember(m, me));
  if (!entry || entry.agePublicKey || roster.some((m) => m?.agePublicKey === agePublicKey)) return;
  recordRosterKey(seams, slug, me, agePublicKey);
}

/** Roles with `handle` taken off every list: org owners, admins and each team's owners. */
function rolesWithout(raw: unknown, handle: string): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const strip = (list: unknown) => (Array.isArray(list) ? list.filter((u) => !(typeof u === "string" && canonicalHandle(u) === canonicalHandle(handle))) : list);
  const roles = raw as { owners?: unknown; admins?: unknown; teams?: unknown };
  const teams =
    roles.teams !== null && typeof roles.teams === "object" && !Array.isArray(roles.teams)
      ? Object.fromEntries(Object.entries(roles.teams as Record<string, unknown>).map(([team, t]) => [team, t !== null && typeof t === "object" && !Array.isArray(t) ? { ...t, owners: strip((t as { owners?: unknown }).owners) } : t]))
      : roles.teams;
  return { ...roles, ...(roles.owners === undefined ? {} : { owners: strip(roles.owners) }), ...(roles.admins === undefined ? {} : { admins: strip(roles.admins) }), ...(teams === undefined ? {} : { teams }) };
}

/** On a signed org a removal takes the person off every role, and only an org owner may change the owners. */
export function signedRemovalRefusal(p: Probes, slug: string, handle: string): UserActionableError | null {
  if (!orgIsSigned(slug, p.home)) return null;
  const roles = rolesFor(p, slug);
  if (roleOf(handle, roles).kind !== "org-owner" || roleFor(p, slug).kind === "org-owner") return null;
  const owners = (roles.owners.length > 0 ? roles.owners : roles.admins).filter((u) => canonicalHandle(u) !== canonicalHandle(handle));
  return new UserActionableError("members-remove-owner", `Only an org owner can remove ${handle}, who is an org owner`, {}, {
    why: owners.length > 0 ? `Removing them takes them off every role, which only an org owner may do. Ask ${owners.join(" or ")}.` : "Removing them takes them off every role, which only an org owner may do.",
  });
}

/**
 * On a signed org, takes `handle` off every role and commits the org store through `commitSigned`, which in the same
 * commit deletes their key directory entry and re-signs every scope they last signed. Null on an unsigned org, whose
 * daemon commits the roster change as before.
 */
export async function removeSignerInSignedOrg(p: Probes, slug: string, handle: string, o: { signing?: OrgSigning } = {}): Promise<CommitSignedResult | null> {
  if (!orgIsSigned(slug, p.home)) return null;
  const refused = signedRemovalRefusal(p, slug, handle);
  if (refused !== null) throw refused;
  const file = orgStoreFile(p.home, slug);
  const text = p.readFile(file) ?? "{}";
  const roles = (parseJsonc(text) as Record<string, unknown> | undefined)?.["mattstack.org"];
  const stripped = rolesWithout(roles, handle);
  if (JSON.stringify(stripped) !== JSON.stringify(roles)) p.writeFile(file, applyEdits(text, modify(text, ["mattstack.org"], stripped, { formattingOptions: { insertSpaces: true, tabSize: 2 } })));
  return commitInOrg(p, slug, { message: `team: remove ${handle}`, paths: [ORG_STORE_REL], ...(o.signing === undefined ? {} : { signing: o.signing }) });
}

export interface MembersSeams {
  /** This Mac's signer and forge checks for a signed org; the keychain's by default. */
  signing?: OrgSigning;
  /** The org store's own top-level keys, unmerged with the active team's, as in invite.ts: a roster read-modify-write targets the org layer. */
  readTeamStore: (slug: string) => Record<string, unknown>;
  writeSetting: typeof setSetting;
  /** The org this Mac reads settings from, which is where an org write lands. */
  currentOrg: () => string | null;
  revokeRead: typeof revokeRead;
  /** Local, per-machine team record — carries the membership permission. Seamed like invite.ts's, so a test grants it explicitly rather than by writing a real home. */
  readTeamLocal: typeof readTeamLocal;
  /** The forge token rt holds for the team remote's host, or null. */
  forgeToken: typeof storedForgeToken;
  /** `message` is the log text; `shown` is what a person reads, and a warning without it shows its message. */
  warn: (message: string, shown?: ShownWarning) => void;
  /** An rt-scope secret (the org's switchboard token), seamed like invite.ts's. */
  readLocalSecret: ReadLocalSecret;
  /** The org's admin-only secrets, where the org's switchboard token is looked for first. */
  readAdminSecret: ReadAdminSecret;
}

function defaultReadTeamStore(slug: string): Record<string, unknown> {
  return readStore(orgSettingsPath(slug)).global;
}

function defaultWarn(message: string, shown?: ShownWarning): void {
  warnLine("team", message, { show: shown ?? { title: message } });
}

export function realMembersSeams(): MembersSeams {
  return {
    readTeamStore: defaultReadTeamStore,
    writeSetting: setSetting,
    currentOrg,
    revokeRead,
    readTeamLocal,
    forgeToken: storedForgeToken,
    warn: defaultWarn,
    readLocalSecret: realReadLocalSecret,
    readAdminSecret: realReadAdminSecret,
  };
}

export function teamRemote(p: Probes, slug: string): string | null {
  const raw = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  return raw !== null ? parseOriginUrl(raw) : null;
}

export interface MembersSetResult {
  username: string;
  teams: string[];
  previous: string[];
}

/** The org clone's layout as its marker names it, read through the probes. */
function orgLayoutOf(p: Probes, slug: string): number {
  const marker = markerState(p, orgDirUnder(p.home, slug));
  return marker.kind === "org" ? marker.layout : 0;
}

function rosterOnlyStore(roster: unknown) {
  return parseStoreText("org.jsonc", JSON.stringify({ "mattstack.roster": roster }));
}

export function membersSetTeams(p: Probes, seams: MembersSeams, slug: string, handle: string, teams: string[]): MembersSetResult {
  assertCurrentOrg(slug, seams.currentOrg(), "team members set");
  assertTeamFolders(p, slug, teams);
  const roster = readRoster(seams, slug);
  const entry = roster.find((member) => isMember(member, handle));
  if (!entry) {
    throw new UserActionableError("not-a-member", `${handle} is not in this org yet`, {}, { next: `rt team invite --handle ${handle} --teams <team>` });
  }
  const previous = Array.isArray(entry.teams) ? entry.teams.filter((team): team is string => typeof team === "string") : [];
  const next = [...new Set(teams)];
  const nextRoster = roster.map((member) => member === entry ? { ...member, teams: next } : member);

  const role = roleFor(p, slug);
  const refusal = orgStoreChangeRefusal(role, rosterOnlyStore(roster), rosterOnlyStore(nextRoster), orgLayoutOf(p, slug));
  if (refusal !== null) {
    const roles = rolesFor(p, slug);
    const why = writeRefusalFor(role, roles, ORG_STORE_REL)?.why ?? orgOwnersAsk(roles);
    throw new UserActionableError("team-pull-only", refusal.replace(/\.$/, ""), {}, { why });
  }
  try {
    seams.writeSetting("mattstack.roster", nextRoster, "org");
  } catch (err) {
    if (err instanceof SettingsOwnershipRefusal) throw new UserActionableError("team-pull-only", err.refusal.message, {}, { why: err.refusal.why });
    throw err;
  }
  return { username: entry.username, teams: next, previous };
}

function teamsOf(seams: MembersSeams, slug: string, handle: string): string[] {
  const entry = readRoster(seams, slug).find((member) => isMember(member, handle));
  return Array.isArray(entry?.teams) ? entry.teams.filter((team): team is string => typeof team === "string") : [];
}

export function membersAddToTeam(p: Probes, seams: MembersSeams, slug: string, handle: string, team: string): MembersSetResult {
  return membersSetTeams(p, seams, slug, handle, [...teamsOf(seams, slug, handle), team]);
}

export function membersDropFromTeam(p: Probes, seams: MembersSeams, slug: string, handle: string, team: string): MembersSetResult {
  return membersSetTeams(p, seams, slug, handle, teamsOf(seams, slug, handle).filter((t) => t !== team));
}

export interface MembersSyncResult {
  /** Age public keys added as recipients, the owner's own bootstrap key included. */
  added: string[];
  /** Invitee handles whose reply was added this run: what a consumer matches a named invitee against, since `added` holds keys. */
  addedHandles: string[];
  pending: string[];
  reencrypted: string[];
}

/**
 * Thrown when an infrastructure failure (a re-encryption rollback, a
 * keychain error) aborts a sync partway through. `added`/`pending` are
 * exactly what the caller would have received had the sync succeeded up to
 * this point — `.sops.yaml` itself is already consistent (every completed
 * add's rollback already ran inside `addTeamRecipient`); this error only
 * carries forward what a bare rethrow would otherwise lose from the report.
 */
export class MembersSyncAbortedError extends Error {
  readonly detail: string;
  constructor(
    public readonly added: string[],
    public readonly pending: string[],
    causeMessage: string,
  ) {
    super(`rt stopped syncing members partway, after adding ${added.length} ${added.length === 1 ? "key" : "keys"}`);
    this.detail = scrub(`added ${added.length ? added.join(", ") : "none"}; pending ${pending.length ? pending.join(", ") : "none"}; ${causeMessage}`);
  }
}

/** A keychain read that failed inside a members verb; `detail` is the tool's own output, for the log only. */
export class MembersKeyError extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.detail = scrub(detail);
  }
}

/**
 * Ensures the owner's own key is a recipient (a fresh team has zero
 * recipients until this runs), then walks every outstanding invite record: a
 * posted reply becomes a sops recipient and a roster entry; no reply yet, a
 * malformed/undecryptable reply, or a reply echoing a key that is ALREADY a
 * recipient (first-claim-wins — see the module doc) all leave the handle
 * pending with the invite record retained for a retry. A hostile/malformed
 * reply is deliberately never fatal to the whole sync (the relay's reply
 * endpoint is unauthenticated, so one poisoned blob must not deny every
 * other honest joiner); an infrastructure failure from `addTeamRecipient`
 * itself IS fatal (throws `MembersSyncAbortedError`), since `.sops.yaml`'s
 * consistency is what's in question then, not one member's input.
 */
export async function membersSync(
  p: Probes,
  relay: RelayClient,
  secrets: SecretsSeams,
  slug: string,
  seams: MembersSeams = realMembersSeams(),
): Promise<MembersSyncResult> {
  assertMayWrite(p, slug, ".sops.yaml");
  assertCurrentOrg(slug, seams.currentOrg(), "team members sync");

  const added: string[] = [];
  const addedHandles: string[] = [];
  const pending: string[] = [];
  const reencrypted = new Set<string>();

  try {
    const { publicKey: ownerPublicKey } = await ensureAgeKey(secrets.ageKeySeam);
    const ownerResult = await addTeamRecipient(slug, ownerPublicKey, secrets);
    for (const f of ownerResult.reencrypted) reencrypted.add(f);
    if (ownerResult.added) added.push(ownerPublicKey);
    recordOwnKey(p, seams, slug, ownerPublicKey);

    const records = readInviteRecords(p, slug);
    for (const [handle, rec] of Object.entries(records)) {
      const reply = await relay.readReply(rec.id, rec.creatorSecret);
      if (reply === "none") {
        pending.push(handle);
        continue;
      }

      let agePublicKey: string;
      try {
        const opened = await openReply(reply.blob, base64ToKey(rec.keyB64), rec.id);
        if (!isValidAgePublicKey(opened.agePublicKey)) {
          throw new Error("reply's age public key is not a well-formed age1 recipient (bech32 checksum failed)");
        }
        agePublicKey = opened.agePublicKey;
      } catch (err) {
        seams.warn(
          `rt team members sync: the reply for "${handle}" could not be used (${err instanceof Error ? err.message : String(err)}) — leaving the invite in place to retry`,
          { title: `The reply from ${handle} could not be used`, hint: "their invite stays open to try again" },
        );
        pending.push(handle);
        continue;
      }

      if (readTeamRecipients(slug, secrets).includes(agePublicKey)) {
        seams.warn(
          `rt team members sync: the reply for "${handle}" claims an age key that is already a recipient (a key belongs to exactly one handle) — treating as suspect and leaving the invite in place; investigate before re-syncing`,
          { title: `The reply from ${handle} repeats a key the team already has`, hint: "treated as suspect; look into it before syncing again" },
        );
        pending.push(handle);
        continue;
      }

      const result = await addTeamRecipient(slug, agePublicKey, secrets);
      for (const f of result.reencrypted) reencrypted.add(f);
      if (!result.added) {
        // Lost a race against a concurrent sync, or the duplicate check above
        // was somehow stale — either way, nothing was actually added, so this
        // must not be reported as a success.
        seams.warn(`rt team members sync: "${handle}"'s key turned out to already be a recipient — leaving the invite in place`, { title: `${handle} was already added`, hint: "their invite stays open" });
        pending.push(handle);
        continue;
      }

      recordRosterKey(seams, slug, handle, agePublicKey);
      removeInviteRecord(p, slug, handle);
      added.push(agePublicKey);
      addedHandles.push(handle);
    }
  } catch (err) {
    // A usage-shaped refusal (a corrupt invite-records file, an invalid
    // slug) already carries its own exit-2 contract identity — only an
    // infrastructure failure from addTeamRecipient/ensureAgeKey gets
    // wrapped, since that's the one class this error exists to enrich.
    if (err instanceof MembersSyncAbortedError || err instanceof UserActionableError) throw err;
    throw new MembersSyncAbortedError(added, pending, err instanceof Error ? err.message : String(err));
  }

  const admin = await followRosterChange(p, slug, seams.readTeamStore(slug), secrets);
  for (const f of admin.reencrypted) reencrypted.add(f);
  if (admin.failure) {
    seams.warn(`rt team members sync: admin-only secrets: ${admin.failure}`, {
      title: "rt could not lock the org's admin-only secrets to its owners and admins",
      next: out.cmd("rt team admin-secrets"),
    });
  }

  return { added, addedHandles, pending, reencrypted: [...reencrypted].sort() };
}

/** What happened to the member's board on the switchboard: disconnected, never connected, or still connected because this Mac cannot disconnect it (`left-peered`) or the switchboard refused (`failed`). */
export type BoardPeeringOutcome = "revoked" | "not-peered" | "left-peered" | "failed";

export interface MembersRemoveResult {
  forgeAccess: RevokeAccess;
  boardPeering: BoardPeeringOutcome;
  manualSteps: string[];
  reencrypted: string[];
  rosterRemoved: boolean;
  residueNote: string;
}

const RESIDUE_NOTE = "Removed members keep any secrets they already opened. Rotate those values to shut them out.";

/**
 * Revokes forge read access, drops the roster entry, and re-encrypts every
 * domain file without the member's key. `agePublicKey` is optional because
 * `membersSync` already recorded it on the roster entry — passing it
 * explicitly is how a recipient with no roster entry (a hostile add, a
 * hand-edited store, a roster lost to a bad merge) can still be removed.
 *
 * Refuses outright — before revoking access or touching the roster — when
 * the key resolved for removal (explicit or roster-recorded) matches this
 * machine's OWN age key: a reply that echoed the owner's public key (the
 * exact attack the duplicate-recipient check in `membersSync` also guards
 * against) would otherwise let a routine removal strip the owner's own
 * recipient entry, and `sops updatekeys` needs that exact key to decrypt
 * before it can re-encrypt to anyone else — an unrecoverable lockout. This
 * check reads the keychain (`readOwnPublicKeyIfPresent`) but never mints:
 * a removal is not a provisioning verb, and a machine with no key yet
 * cannot be the one removing its own, so the comparison is simply skipped.
 */
export async function membersRemove(
  p: Probes,
  secrets: SecretsSeams,
  slug: string,
  handle: string,
  agePublicKey?: string,
  seams: MembersSeams = realMembersSeams(),
): Promise<MembersRemoveResult> {
  assertMayWrite(p, slug, ".sops.yaml");
  const ownerRefusal = signedRemovalRefusal(p, slug, handle);
  if (ownerRefusal !== null) throw ownerRefusal;

  if (agePublicKey !== undefined && !isValidAgePublicKey(agePublicKey)) {
    throw new UserActionableError("invalid-age-key", "That is not a valid age key", {}, {
      why: "Copy the exact key from the team roster.",
      next: "rt team status",
      log: "the --key value is not a well-formed age1 recipient (bech32 checksum failed); pass the exact key from `rt team status` or the roster",
    });
  }
  assertCurrentOrg(slug, seams.currentOrg(), `team members remove ${handle}`);

  const roster = readRoster(seams, slug);
  // Every key recorded for the handle is revoked: leaving any behind keeps
  // the removed member able to decrypt team secrets.
  const recordedKeys = [
    ...new Set(
      roster
        .filter((m) => isMember(m, handle))
        .map((m) => m.agePublicKey)
        .filter((k): k is string => typeof k === "string"),
    ),
  ];
  const keysToRemove = agePublicKey ? [agePublicKey] : recordedKeys;

  if (keysToRemove.length > 0) {
    const ownerPublicKey = await readOwnPublicKeyIfPresent(secrets);
    if (ownerPublicKey !== null && keysToRemove.includes(ownerPublicKey)) {
      throw new UserActionableError("own-key-removal-refused", `rt will not remove ${handle}: the key on record for them is this Mac's own key`, {}, {
        why: `Removing it would lock you out of every team secret. If ${handle}'s invite reply echoed your key back, fix the roster by hand instead.`,
      });
    }
  }

  // Removal fails open: the person keeps their access. So when rt does not
  // manage it here, the caller is told plainly; silence would read as removed.
  const remote = teamRemote(p, slug);
  const local = seams.readTeamLocal(p, slug);
  const mayManage = local.rtMayManageMembership;
  const revoke =
    remote !== null && mayManage
      ? await seams.revokeRead(p, remote, handle, await seams.forgeToken(p, remote))
      : {
          access: "skipped" as RevokeAccess,
          manualSteps:
            remote === null
              ? ([] as string[])
              : [`${handle} can still see the org's repo. Remove them there too, or let mattstack manage access: rt team manage-membership on --team ${slug}`],
        };

  // A removed member's board must not keep receiving the org's peer traffic.
  // Like forge access, this fails open, so a board left connected is said
  // plainly rather than read as removed.
  const board = await revokeBoard(p, seams.readLocalSecret, handle, { org: slug, read: seams.readAdminSecret });
  const boardPeering: BoardPeeringOutcome =
    board.kind === "revoked" ? "revoked" : board.kind === "not-peered" ? "not-peered" : board.kind === "no-admin-token" ? "left-peered" : "failed";
  const boardSteps =
    board.kind === "no-admin-token"
      ? [`${handle}'s board is still connected. Only a Mac holding the org's switchboard token can disconnect it, by running rt team members remove ${handle} there.`]
      : board.kind === "failed"
        ? [`rt could not disconnect ${handle}'s board: ${board.detail}. Run this command again to retry.`]
        : [];

  const removal = withoutMember(roster, handle);
  const rosterRemoved = removal.removed !== null;
  if (rosterRemoved) seams.writeSetting("mattstack.roster", removal.roster, "org");
  const signed = await removeSignerInSignedOrg(p, slug, handle, seams.signing === undefined ? {} : { signing: seams.signing });
  const signingSteps = signed !== null && signed.held.length > 0 ? [`${heldSentence("commit", signed.held[0]!.why)}. Run rt team members remove ${handle} again once that is sorted.`] : [];

  let reencrypted: string[] = [];
  for (const key of keysToRemove) {
    const result = await removeTeamRecipient(slug, key, secrets);
    reencrypted = [...new Set([...reencrypted, ...result.reencrypted])];
  }

  // After the recipients change: a key written before it would still be one the removed member can open.
  const supportSteps: string[] = [];
  try {
    await rotateSupportKey(slug, secrets, Date.now());
  } catch (err) {
    warnLine("team", `support key after removing ${handle}: ${scrub(err instanceof Error ? err.message : String(err))}`);
    supportSteps.push(`rt could not change the org's support key. Retry with rt team members remove ${handle}`);
  }

  // The roster no longer carries their key, so the admins rule loses it even while the admins list still names them.
  const admin = await followRosterChange(p, slug, seams.readTeamStore(slug), secrets);
  reencrypted = [...new Set([...reencrypted, ...admin.reencrypted])];
  if (admin.failure) warnLine("team", `admin-only secrets after removing ${handle}: ${admin.failure}`);
  const adminSteps = admin.failure ? [`rt could not lock the org's admin-only secrets away from ${handle} yet. Retry with rt team admin-secrets`] : [];

  return {
    forgeAccess: revoke.access,
    boardPeering,
    manualSteps: [...revoke.manualSteps, ...boardSteps, ...signingSteps, ...supportSteps, ...adminSteps],
    reencrypted,
    rosterRemoved,
    residueNote: RESIDUE_NOTE,
  };
}
