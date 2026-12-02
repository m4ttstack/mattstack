/**
 * `rt team join` — the joiner side of `rt team invite`: turns a pasted code
 * into a working team clone. `joinDryRun` only validates (decodes the code,
 * opens the sealed pointer, probes forge access) and persists a resumable
 * intent; `joinRedeem` does the real work (clone, redeem the invite,
 * attempt switchboard peering, post a reply blob carrying the joiner's age
 * key back to the inviter).
 *
 * `access`/`peering` are report fields, not exceptions: a denied or
 * unreachable outcome is a normal, successful call (exit 0) — only a code
 * that can never be redeemed (malformed, or the relay has no record of it)
 * throws, since that's the one case with nothing left to retry.
 *
 * The decoded pointer is ATTACKER-CONTROLLED: anyone can POST their own
 * ciphertext to the public relay and hand a victim the resulting code, so a
 * successful decrypt only proves the blob wasn't tampered with in transit —
 * it proves nothing about the CONTENT. `validatePointer` runs immediately
 * after every `open()`/intent-read, before `team`/`remote` reach a path join
 * or a git invocation.
 */

import { join } from "path";
import { type AgeKeySeam, createRealAgeKeySeam, ensureAgeKey } from "../home/age-key.ts";
import { createRealSecretsExecSeam, personalStoreReady, readSecret, validateSlug, writeSecret } from "../secrets/store.ts";
import type { SecretsSeams } from "../secrets/store.ts";
import { readAdminSecret } from "../secrets/team-store.ts";
import { logFailureDetail, UserActionableError } from "../errors.ts";
import { clearIntent, intentPath, readIntent, writeIntent, INVITE_POINTER_VERSION, type InvitePointer } from "../setup/intent.ts";
import type { ExecResult, Probes } from "../setup/probes.ts";
import { discoverOrgs, forgeFromRemote, parseOriginUrl, readTeamSnapshot, readUserIntegrationOverrides, stripUserinfo, type SettingsReader } from "../setup/team-settings.ts";
import { pickAdminToken } from "./board-peers.ts";
import { stripJsonc } from "../jsonc.ts";
import { getSetting } from "../settings/resolve.ts";
import { switchboardUrl } from "../../packages/rt-client/src/switchboard.ts";
import { rosterFrom, sameUser } from "../../packages/rt-client/src/settings/active-team.ts";
import { parseStoreText, TEAM_NAME_RE } from "../../packages/rt-client/src/settings/stores.ts";
import { setSetting } from "../settings/write.ts";
import { orgStoreFile } from "./org-store.ts";
import { HANDLE_PATTERN } from "./invite.ts";
import { forgeLogin } from "./forge.ts";
import { gitWithRtCredential } from "./git-credential.ts";
import { readMainPointer } from "./main-pointer.ts";
import { ORG_CLONE_FOLDERS } from "./org-clone.ts";
import { applyRoleCone } from "./org-cone.ts";
import { convergeDataBranch, DEFAULT_DATA_BRANCH, heldCopy, rememberDataBranch, type ConvergeResult } from "./org-data-branch.ts";
import { validBranch } from "./org-marker.ts";
import { decodeCode, open, sealReply } from "./invite-crypto.ts";
import { AUTH_FAILURE_PATTERN } from "./publish.ts";
import { scrub, withoutUrls } from "./redact.ts";
import { acceptAnchor, orgIdentityOf, type Anchor } from "./signing/anchor.ts";
import { forgetTrustRecord, loadTrustRecord, type TrustRecord } from "./signing/trust-store.ts";
import { forgeRefOf } from "./signing/forge-call.ts";
import { gitAt, type Git } from "./signing/git.ts";
import type { OrgIdentity } from "./signing/types.ts";
import { realLiveChecks } from "./signing/live-checks.ts";
import { heldSentence, pullOrg } from "./signing/org-writes.ts";
import type { CheckedPull } from "./signing/checked-pull.ts";
import { assertNotRealStoreInTest } from "../../packages/rt-client/src/test-isolation.ts";
import type { RelayClient } from "./relay-client.ts";
import { warn as warnLine, type ShownWarning } from "../ui/warn.ts";
import * as out from "../ui/out.ts";
import { storedForgeToken } from "./stored-forge-token.ts";
import { forgeLabel, invitationUrl, probeTeamRepoAccess, REPO_HIDDEN_PATTERN, type RepoAccessVerdict } from "./repo-access.ts";
import { forgeTokenLookupForRemote, mayOfferToken, mayOfferTokenToHost, tokenLookupRemoteForHost } from "./forge-token.ts";
import { assertOnlyTeam } from "./one-team.ts";
import { readTeamLocal, teamLocalPath, updateTeamLocal } from "./team-local.ts";
import { orgDirUnder, orgsDirUnder } from "../rt-paths.ts";

export interface JoinResult {
  teams: string[];
  team: { slug: string; name: string; owner: string };
  access: "ok" | "deferred" | "no-account" | "denied" | "unreachable" | "undetermined";
  peering: "applied" | "idle" | "unavailable";
  /** Present exactly when `peering` is "unavailable": what gets this machine's board peered. */
  peeringFix?: string;
  /** Present when GitHub hid the team repo: the page where the joiner accepts their invitation. */
  invitation?: string;
  message: string;
  intent: "written" | "not-written";
}

/** Raised only after the clone and the relay redeem have already succeeded: the join is real, but the local age key could not be read. Not a `UserActionableError`, so `teamJoin` gives it its own code (`age-key-unavailable`, exit 2) and it never reads as a dead invite. */
export class JoinKeyExchangeError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** Raised after the redeem when a board token rt holds could not be stored. The reply is not sent and the intent is kept, so a plain `rt team join` rerun finishes: a sealed token lives nowhere else, and a minted one is minted again. */
export class JoinPeeringStoreError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

const NO_TEAM: JoinResult["team"] = { slug: "", name: "", owner: "" };

const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_PROTOCOL_FROM_USER: "0" };

function inviteUnknownError(message = "That invite has expired or is not one rt knows", why = "Ask the team's owner for a new one."): UserActionableError {
  return new UserActionableError("invite-unknown", message, {}, { why });
}

function teamRefFrom(pointer: InvitePointer): JoinResult["team"] {
  return { slug: pointer.team, name: pointer.name, owner: pointer.owner };
}

function deniedResult(pointer: InvitePointer, invitation?: string): JoinResult {
  const ask = `ask ${pointer.owner} to let you into ${pointer.name}, since you don't have access yet.`;
  return {
    team: teamRefFrom(pointer),
    teams: pointer.teams,
    access: "denied",
    peering: "idle",
    ...(invitation ? { invitation } : {}),
    message: invitation ? `Accept your GitHub invitation at ${invitation}, then try again. If you don't have one, ${ask}` : `A${ask.slice(1)}`,
    intent: "written",
  };
}

function unreachableResult(team: JoinResult["team"], message: string, intent: JoinResult["intent"] = "written", teams: string[] = []): JoinResult {
  return { team, teams, access: "unreachable", peering: "idle", message, intent };
}

// A real hostname/IP[:port] — starts and ends alnum, `.`/`-` in between, an
// optional port. Anchoring the CAPTURE (not just the overall pattern) to this
// charset is what keeps a `\n`/`\r`/control-char host from ever reaching a
// message or log built from `remote`. A `.`
// in a non-dotAll regex already excludes literal newlines from the PATH
// portion, so the host class was the only gap.
const HOST = "[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?";
const USERINFO = "(?:[^@/\\s]+@)?";

/**
 * Every scp-like/URL remote form git accepts, restricted to the three
 * transports rt ever needs — deliberately excludes `ext::`, `file://`, and
 * anything else git's transport helpers understand, since the pointer this
 * validates is attacker-controlled. Whitespace is rejected outright rather
 * than special-casing flag-shaped substrings like `--upload-pack=`: `p.exec`
 * is `Bun.spawn(argv)` (no shell, no word splitting), so `remote` is always
 * ONE argv element regardless of what it contains — the only reason a
 * flag-shaped tail was ever worth naming was symmetry, so reject the whole
 * class in one rule instead of enumerating flag names.
 */
function isAllowedRemote(remote: string): boolean {
  if (remote.length === 0 || remote.startsWith("-") || /\s/.test(remote)) return false;
  if (/^ext::/i.test(remote)) return false;
  if (/^file:\/\//i.test(remote)) return false;

  if (new RegExp(`^https:\\/\\/${USERINFO}${HOST}\\/.+$`).test(remote)) return true;
  if (new RegExp(`^ssh:\\/\\/${USERINFO}${HOST}\\/.+$`).test(remote)) return true;
  // scp-like: user@host:path
  if (new RegExp(`^[A-Za-z0-9_][A-Za-z0-9_.-]*@${HOST}:.+$`).test(remote)) return true;

  return false;
}

/** Strips C0 controls and DEL — defangs an ANSI escape (which opens with ESC, 0x1b) and CR/LF line-injection from an attacker-controlled display string before it ever reaches a human-readable message. `--json` needed no such treatment (`JSON.stringify` already escapes C0), but the plain-text `rt team join: <message>` line does not. */
function sanitizeDisplay(s: string): string {
  return [...s]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 0x1f && code !== 0x7f;
    })
    .join("");
}

/**
 * The one place `team`/`remote`/`name`/`owner` are trusted enough to reach a
 * path join, a git argv, or a human-readable message — every pointer,
 * however obtained (a fresh decode or a saved intent), passes through here
 * first, and every caller uses the RETURNED pointer (name/owner sanitized),
 * never the raw one `open()`/the intent handed back.
 */
function validatePointer(pointer: InvitePointer): InvitePointer {
  if (pointer.v !== INVITE_POINTER_VERSION) {
    throw new UserActionableError("invite-outdated", "That invite was made by an older mattstack. Ask for a new invite.");
  }
  if (typeof pointer.username !== "string" || !HANDLE_PATTERN.test(pointer.username) || !Array.isArray(pointer.teams) || pointer.teams.length === 0 || !pointer.teams.every((team) => typeof team === "string" && TEAM_NAME_RE.test(team))) {
    throw new UserActionableError("invite-malformed", "rt could not read that invite", {}, { log: "invite pointer's username or teams are not valid" });
  }
  try {
    validateSlug(pointer.team);
  } catch {
    throw new UserActionableError("invite-malformed", "rt could not read that invite", {}, { log: "invite pointer names an invalid team slug" });
  }
  if (!isAllowedRemote(pointer.remote)) {
    throw new UserActionableError("invite-malformed", "rt could not read that invite", {}, { log: "invite pointer's remote is not a recognized git URL" });
  }
  if (pointer.dataBranch !== undefined && (typeof pointer.dataBranch !== "string" || !validBranch(pointer.dataBranch))) {
    throw new UserActionableError("invite-malformed", "rt could not read that invite", {}, { log: "invite pointer's data branch is not a plain branch name" });
  }
  return { ...pointer, name: sanitizeDisplay(pointer.name), owner: sanitizeDisplay(pointer.owner) };
}

function isRelayConnectivityError(err: unknown): err is UserActionableError {
  return err instanceof UserActionableError && (err.code === "relay-unreachable" || err.code === "relay-error");
}

/**
 * A "gone" invite and an undecodable blob (wrong key, tampered ciphertext)
 * look identical from the joiner's side — both mean this code no longer
 * opens anything — so both collapse to the same invite-unknown error.
 * Returns null (not a throw) for a relay CONNECTIVITY failure, which is a
 * retryable, exit-0 outcome rather than a dead code. Anything else — a
 * programming error, not a documented relay-client failure mode — propagates
 * unchanged rather than being folded into "check your network".
 */
async function fetchPointer(relay: RelayClient, idHex: string, key: Uint8Array): Promise<InvitePointer | null> {
  let ciphertext: string;
  try {
    const fetched = await relay.fetch(idHex);
    if (fetched === "gone") throw inviteUnknownError();
    ciphertext = fetched.ciphertext;
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "invite-unknown") throw err;
    if (isRelayConnectivityError(err)) return null;
    throw err;
  }
  let pointer: InvitePointer;
  try {
    pointer = await open(ciphertext, key, idHex);
  } catch {
    throw inviteUnknownError();
  }
  return validatePointer(pointer);
}

type GitFailureKind = "denied" | "network" | "missing-binary" | "disk-full" | "exists" | "local";

function classifyGitFailure(result: ExecResult): GitFailureKind {
  if (result.code === 127) return "missing-binary";
  const text = `${result.stdout}\n${result.stderr}`;
  if (AUTH_FAILURE_PATTERN.test(text)) return "denied";
  if (/no space left on device/i.test(text)) return "disk-full";
  if (/already exists and is not an empty directory/i.test(text)) return "exists";
  if (/could not resolve host|connection refused|connection timed out|network is unreachable|couldn't connect to server|ssl connect error|operation timed out|temporary failure in name resolution/i.test(text)) {
    return "network";
  }
  return "local";
}

/** "unreachable" is the only access value left once `denied` is ruled out, so every non-auth failure lands there — but the MESSAGE still says what actually happened; "check your network" is reserved for the one kind that is. */
function gitFailureMessage(kind: Exclude<GitFailureKind, "denied">, result: ExecResult): string {
  switch (kind) {
    case "missing-binary":
      return "This Mac cannot run git. Install it, then try again.";
    case "disk-full":
      return "This Mac is out of disk space. Free some up, then try again.";
    case "exists":
      return "The team's folder is already there and is not empty. Remove it, then try again.";
    case "network":
      return "rt could not reach the team repo, so check your network and try again.";
    case "local":
      return `git could not clone the team repo (exit ${result.code}): ${withoutUrls(`${result.stdout}\n${result.stderr}`.trim())}`;
  }
}

function gitAccessResult(pointer: InvitePointer, result: ExecResult): JoinResult {
  const kind = classifyGitFailure(result);
  if (kind === "denied") return deniedResult(pointer, REPO_HIDDEN_PATTERN.test(`${result.stdout}\n${result.stderr}`) ? invitationUrl(pointer.remote) : undefined);
  return unreachableResult(teamRefFrom(pointer), gitFailureMessage(kind, result), "written", pointer.teams);
}

function accessFromVerdict(v: RepoAccessVerdict, pointer: InvitePointer): { access: JoinResult["access"]; message: string } {
  const joining = `Joining ${pointer.name}, owned by ${pointer.owner}.`;
  const forge = forgeLabel(forgeFromRemote(pointer.remote)?.provider);
  switch (v.kind) {
    case "ok":
      return { access: "ok", message: joining };
    case "no-clt":
      return { access: "deferred", message: `${joining} rt checks your access to the team repo once Apple's Command Line Tools are installed.` };
    case "no-account":
      return { access: "no-account", message: `${joining} Connect your ${forge} account so rt can reach the team repo.` };
    case "denied":
      return {
        access: "denied",
        message: v.invitation
          ? `${joining} Your ${forge} account cannot see the team repo yet. Accept your invitation at ${v.invitation}. If you don't have one, ask ${pointer.owner} or your org admin for read access.`
          : `${joining} Your ${forge} account cannot see the team repo yet. Ask ${pointer.owner} or your org admin for read access.`,
      };
    case "unreachable":
      return { access: "unreachable", message: `${joining} rt could not reach the team repo: ${v.detail}. It checks again when you join.` };
    default:
      return { access: "undetermined", message: `${joining} rt could not tell yet whether you can see the team repo: ${v.detail}. It checks again when you join.` };
  }
}

export async function joinDryRun(p: Probes, relay: RelayClient, code: string): Promise<JoinResult> {
  const { idHex, key } = decodeCode(code);

  const pointer = await fetchPointer(relay, idHex, key);
  if (pointer === null) {
    return { ...unreachableResult(NO_TEAM, "rt could not reach the invite service. Check your network, then try again."), intent: "not-written" };
  }

  assertOnlyTeam(p, pointer.team);

  const confirmedHost = readUserIntegrationOverrides().forgeHost ?? null;
  const verdict = await probeTeamRepoAccess(p, pointer.remote, await forgeTokenLookupForRemote(p, pointer.remote, confirmedHost));
  writeIntent(p, { v: 1, at: p.now().toISOString(), mode: "join", join: { id: idHex, keyB64: Buffer.from(key).toString("base64"), pointer } });
  return { team: teamRefFrom(pointer), teams: pointer.teams, ...accessFromVerdict(verdict, pointer), peering: "idle", intent: "written" };
}

export interface JoinRedeemOpts {
  code?: string;
}

export type SecretsSeamsFactory = (slug: string) => SecretsSeams;

export interface JoinRedeemSeams {
  ageKeySeam: AgeKeySeam;
  read: SettingsReader;
  /** The org's admin-only secrets: a re-join on an owner's or admin's Mac reads the org's switchboard token here first. */
  readAdminSecret: typeof readAdminSecret;
  /** This Mac's own LOCAL rt secret, the org's switchboard token's second source. */
  readLocalSecret: (key: string) => Promise<string | null>;
  forgeLogin: typeof forgeLogin;
  /** The forge token rt holds for `remote`'s host, or null: a fresh machine's git and gh/glab have nothing of their own to offer a private team repo. */
  forgeToken: (p: Probes, remote: string) => Promise<string | null>;
  /** Whether `writeLocalSecret` can succeed now (the home repo's recipients file and the age key both exist). Checked before the redeem whenever the invite carries a board token this rt will accept. */
  localStoreReady: () => Promise<boolean>;
  /** Stores a per-member secret in the LOCAL rt domain (never the team store): the switchboard board token belongs to this machine's member alone. */
  writeLocalSecret: (key: string, value: string) => Promise<void>;
  writeUserSetting: (key: string, value: unknown) => void;
  /** `message` is the log text; `shown` is what a person reads, and a warning without it shows its message. */
  warn: (message: string, shown?: ShownWarning) => void;
  /** Starts trusting a signed org from the invite's anchor, in the fresh clone at `dir`; `acceptJoinAnchor` when left out. Resolves to the record it created, or null when it kept one this Mac already held. */
  acceptAnchor?: (p: Probes, anchor: Anchor, pointer: InvitePointer, dir: string, token: string | null) => Promise<TrustRecord | null | void>;
  /** The roster retry's pull; `pullOrg` when left out. */
  rosterPull?: (p: Probes, org: string, o: { dir: string; fetch: () => Promise<void> }) => Promise<CheckedPull>;
}

/**
 * Accepts the invite's anchor for the org the invite's remote names. A Mac that already trusts a state of the same org
 * repo keeps it: join asks nobody, and replacing what a Mac trusts needs `rt team anchor accept`'s question. A record
 * for another repo under the org's name, or one that cannot be read, refuses the join rather than being kept.
 */
export async function acceptJoinAnchor(p: Probes, anchor: Anchor, pointer: InvitePointer, dir: string, token: string | null, git: Git = gitAt(dir)): Promise<TrustRecord | null> {
  const ref = forgeRefOf(pointer.remote, token);
  const known = orgIdentityOf(pointer.remote);
  if (ref === null || known === null) throw new Error(`rt cannot check signatures for ${withoutUrls(pointer.remote)}`);
  if (keptRecordFits(pointer.team, anchor.branch, known)) return null;
  try {
    return await acceptAnchor({ org: pointer.team, anchor, git, live: realLiveChecks(p, ref, anchor.branch, git), knownIdentity: known, discardRecord: false });
  } catch (err) {
    // Another accept saved a record while this one checked: it is kept only when it names the same repo.
    if (err instanceof UserActionableError && err.code === "anchor-record-exists" && keptRecordFits(pointer.team, anchor.branch, known)) return null;
    throw err;
  }
}

/** True when this Mac holds a record for the same repo, false when it holds none; a record for another repo, or one that cannot be read, throws. */
function keptRecordFits(org: string, branch: string, known: OrgIdentity): boolean {
  let kept: ReturnType<typeof loadTrustRecord>;
  try {
    kept = loadTrustRecord(org, branch);
  } catch {
    throw new Error(`this Mac's trust record for ${org} cannot be read; an org admin can re-anchor this Mac with rt team anchor accept`);
  }
  if (kept === null) return false;
  if (kept.identity.host === known.host && kept.identity.path === known.path) return true;
  throw new Error(`this Mac already trusts ${kept.identity.host}/${kept.identity.path} under the name ${org}, not ${known.host}/${known.path}`);
}

/** Degrades to `undefined` on a resolver-layer throw rather than taking the redeem down with it — mirrors invite.ts's own default reader. */
function defaultRead(): SettingsReader {
  return <T>(key: string): T | undefined => {
    try {
      return getSetting<T>(key).value;
    } catch {
      return undefined;
    }
  };
}

function defaultWarn(message: string, shown?: ShownWarning): void {
  warnLine("team", message, { show: shown ?? { title: message } });
}

function sameUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

export function realJoinRedeemSeams(): JoinRedeemSeams {
  const ageKeySeam = createRealAgeKeySeam();
  return {
    ageKeySeam,
    read: defaultRead(),
    readAdminSecret,
    readLocalSecret: (key) => readSecret("rt", key, { ageKeySeam, execSeam: createRealSecretsExecSeam() }),
    forgeLogin,
    forgeToken: storedForgeToken,
    localStoreReady: () => personalStoreReady({ ageKeySeam, execSeam: createRealSecretsExecSeam() }),
    writeLocalSecret: (key, value) => writeSecret("rt", key, value, { ageKeySeam, execSeam: createRealSecretsExecSeam() }),
    writeUserSetting: (key, value) => { setSetting(key, value, "user"); },
    warn: defaultWarn,
  };
}

interface PeeringOutcome {
  peering: JoinResult["peering"];
  peeringFix?: string;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A pointer from an older rt names the switchboard it minted against; its token is only ever trusted for this rt's own switchboard. */
function namesOtherSwitchboard(pointer: InvitePointer, switchboard: string): boolean {
  const named = pointer.switchboard?.url;
  return named !== undefined && (typeof named !== "string" || !sameUrl(named, switchboard));
}

/** Stores a board token rt now holds. A failed store throws the resumable error rather than finishing without it. */
async function storeBoardToken(seams: JoinRedeemSeams, pointer: InvitePointer, token: string): Promise<PeeringOutcome> {
  try {
    await seams.writeLocalSecret("switchboardToken", token);
  } catch (err) {
    throw new JoinPeeringStoreError(
      `You joined ${pointer.name}, but rt could not save your board's switchboard token. Join again to finish; you do not need a new code.`,
      scrub(errorText(err), token),
    );
  }
  return { peering: "applied" };
}

/** The org's admin-only file, then this Mac's own secret. Never the member-wide team secrets an older join kept it in: every member of the org can read those. */
async function rejoinAdminToken(p: Probes, seams: JoinRedeemSeams, secrets: SecretsSeamsFactory, slug: string): Promise<string | null> {
  const file = await seams.readAdminSecret(slug, "rt", "switchboardAdminToken", secrets(slug)).catch((err: unknown) => {
    warnLine("team", `admin-only secrets for ${slug} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  return pickAdminToken(file, [() => seams.readLocalSecret("switchboardAdminToken")], discoverOrgs(p).length === 1);
}

/** The board token and the admin token are only ever sent to `switchboard`, never to anything the invite names. */
async function peerBoard(
  p: Probes,
  seams: JoinRedeemSeams,
  secrets: SecretsSeamsFactory,
  pointer: InvitePointer,
  switchboard: string,
  handle: string,
): Promise<PeeringOutcome> {
  const reinvite: PeeringOutcome = {
    peering: "unavailable",
    peeringFix: `Ask ${pointer.owner} to invite ${handle} again and join with the new invite.`,
  };

  if (pointer.switchboard?.token) {
    if (namesOtherSwitchboard(pointer, switchboard)) {
      seams.warn("board peering: the invite names a different switchboard; refusing its token", { title: "This invite names a different switchboard", hint: "its board token was not used" });
      return reinvite;
    }
    // The owner pre-minted this board's token at invite time (a fresh joiner
    // cannot decrypt team secrets yet, so the sealed pointer is the only
    // channel that works on a first join).
    return storeBoardToken(seams, pointer, pointer.switchboard.token);
  }

  // Only a re-join on a Mac that can open the org's admin-only file or holds
  // the token itself can register a board here; a first join cannot.
  let token: unknown;
  try {
    const adminToken = await rejoinAdminToken(p, seams, secrets, pointer.team);
    if (!adminToken) return { peering: "idle" };
    // The switchboard's admin register route: an upsert that mints (or
    // rotates) this member's board token.
    const res = await p.fetch(`${switchboard}/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ username: handle }),
    });
    if (res.status === 409) {
      seams.warn(`board peering: another org on the switchboard already has a board for ${handle}`, {
        title: `Another org on the switchboard already has a board for ${handle}`,
        hint: "usernames are unique across the switchboard, so ask the relay operator",
      });
      return reinvite;
    }
    if (res.status < 200 || res.status >= 300) return reinvite;
    try {
      token = (JSON.parse(res.body) as { token?: unknown })?.token;
    } catch {
      /* an unparsable register reply reads as no token */
    }
  } catch (err) {
    if (err instanceof UserActionableError) logFailureDetail(err);
    seams.warn(`board peering: could not register this board (${errorText(err)})`, {
      title: "rt could not register your board with the switchboard",
      hint: errorText(err).split("\n")[0] || undefined,
      ...(err instanceof UserActionableError && err.next ? { next: out.cmd(err.next) } : {}),
    });
    return reinvite;
  }
  if (typeof token !== "string" || !token) return reinvite;
  return storeBoardToken(seams, pointer, token);
}

interface JoinSource {
  idHex: string;
  key: Uint8Array;
  pointer: InvitePointer;
}

function base64ToKey(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function isJoinSource(v: JoinSource | JoinResult): v is JoinSource {
  return "idHex" in v;
}

/** The saved intent as a resume anchor for THIS exact invite — matched on id, not merely on presence, so an unrelated stale intent can never be mistaken for the one currently being redeemed. */
function matchingJoinIntent(p: Probes, idHex: string): JoinSource | undefined {
  const intent = readIntent(p);
  if (intent?.mode !== "join" || !intent.join || intent.join.id !== idHex) return undefined;
  return { idHex, key: base64ToKey(intent.join.keyB64), pointer: intent.join.pointer };
}

async function resolveSource(p: Probes, relay: RelayClient, code: string | undefined): Promise<JoinSource | JoinResult> {
  if (code) {
    const { idHex, key } = decodeCode(code);
    let pointer: InvitePointer | null;
    try {
      pointer = await fetchPointer(relay, idHex, key);
    } catch (err) {
      // The relay already marked this exact invite redeemed on a PRIOR run of
      // this same join (a reply-post or key-exchange failure after redeem
      // succeeded) — re-typing the same code must resume, not dead-end on a
      // code that is only "gone" because it already worked once.
      const resumed = err instanceof UserActionableError && err.code === "invite-unknown" ? matchingJoinIntent(p, idHex) : undefined;
      if (resumed) {
        return { ...resumed, pointer: validatePointer(resumed.pointer) };
      }
      throw err;
    }
    // Returned straight out of joinRedeem, before writeIntent runs, so this
    // one must say plainly that nothing was persisted.
    if (pointer === null) return unreachableResult(NO_TEAM, "rt could not reach the invite service. Check your network, then try again.", "not-written");
    return { idHex, key, pointer };
  }

  const intent = readIntent(p);
  if (intent?.mode !== "join" || !intent.join) {
    throw new UserActionableError("no-join-intent", "There is no invite in progress", {}, { why: "Run the join and paste the invite code when it asks.", next: "rt team join" });
  }
  const pointer = validatePointer(intent.join.pointer);
  return { idHex: intent.join.id, key: base64ToKey(intent.join.keyB64), pointer };
}

function readOrigin(p: Probes, dir: string): string | null {
  const raw = p.readFile(join(dir, ".git", "config"));
  return raw !== null ? parseOriginUrl(raw) : null;
}

/** The org a clone's marker names, or null when the marker is absent, unparsable or not an org marker. */
function clonedOrgName(p: Pick<Probes, "readFile">, dir: string): string | null {
  const raw = p.readFile(join(dir, "mattstack", "mattstack.jsonc"));
  if (raw === null) return null;
  try {
    const marker = JSON.parse(stripJsonc(raw)) as { role?: unknown; org?: unknown } | null;
    if (marker?.role !== "org" || typeof marker.org !== "string") return null;
    validateSlug(marker.org);
    return marker.org;
  } catch {
    return null;
  }
}

/**
 * Moves a copy cloned before its org moved to the data branch, as the
 * daemon's pull would, so the roster check reads the data branch. Throws when
 * the move is held or fails; returns git's words when origin could not be
 * asked, else null.
 */
async function followDataBranch(p: Probes, dir: string, token: string | null): Promise<string | null> {
  // The converge reads a detached HEAD as nothing to move; exit 1 is git saying detached, unlike a failure to ask.
  const head = await p.exec(["git", "symbolic-ref", "-q", "HEAD"], { cwd: dir, env: GIT_ENV });
  const moved: ConvergeResult | null = head.code === 1 ? { kind: "held", why: "detached" } : await convergeDataBranch(p, dir, { readToken: async () => token });
  if (moved === null || moved.kind === "moved" || moved.kind === "already") return null;
  if (moved.kind === "unchecked") return moved.log;
  if (moved.kind === "failed") {
    throw new UserActionableError("org-copy-move-failed", "rt could not move your copy of the org to its data branch", {}, {
      why: "The org keeps its settings on their own branch now. The invite has not been used yet, so join again once the move works.",
      next: "rt team pull",
      log: moved.log,
    });
  }
  const held = heldCopy(moved);
  // A detached copy is refused before origin is asked, so whether the org moved is unknown.
  const why = moved.why === "detached"
    ? "Your copy of the org has to be on a branch before the join can finish. The invite has not been used yet."
    : "The org keeps its settings on their own branch now, and your copy has to move there before the join can finish. The invite has not been used yet.";
  throw new UserActionableError("org-copy-held", held.detail, {}, { why, next: held.remedy });
}

function rosterLists(p: Pick<Probes, "home" | "readFile">, org: string, username: string): boolean {
  const file = orgStoreFile(p.home, org);
  const raw = p.readFile(file);
  return raw !== null && rosterFrom(parseStoreText(file, raw)).some((entry) => sameUser(entry.username, username));
}

export async function joinRedeem(
  p: Probes,
  relay: RelayClient,
  secrets: SecretsSeamsFactory,
  opts: JoinRedeemOpts,
  seams: JoinRedeemSeams = realJoinRedeemSeams(),
): Promise<JoinResult> {
  const resolved = await resolveSource(p, relay, opts.code);
  if (!isJoinSource(resolved)) return resolved;
  const { idHex, key, pointer } = resolved;
  assertNotRealStoreInTest(orgStoreFile(p.home, pointer.team));
  assertOnlyTeam(p, pointer.team);

  // Checkpointed BEFORE any clone/redeem attempt (not just on the dry-run
  // path) so a mid-flow failure below — relay unreachable, reply failed, the
  // keychain locked — leaves something a bare `rt team join` (no code) can
  // resume from, since the relay will no longer serve this code once
  // `relay.redeem` succeeds.
  const priorIntent = p.readFile(intentPath(p.home));
  writeIntent(p, { v: 1, at: p.now().toISOString(), mode: "join", join: { id: idHex, keyB64: Buffer.from(key).toString("base64"), pointer } });
  const ownIntent = p.readFile(intentPath(p.home));

  const dir = orgDirUnder(p.home, pointer.team);

  // Ordering is the point: the clone creates ~/.mattstack/orgs/<slug>, which
  // is what the daemon's orgs/ watcher fires on. Recording after the clone
  // races that watcher for the mode of the engine it starts. Every exit below
  // that leaves this call without a usable clone at `dir` restores the value
  // read here rather than hardcoding false: this call's own pointer can name
  // a slug some earlier, genuinely successful join already owns (a stale or
  // mistyped code resolving to the same slug with a different remote), and
  // that prior join must not be flipped back into push mode by a failure that
  // has nothing to do with it.
  const priorRecordExists = p.exists(teamLocalPath(p.home, pointer.team));
  const priorLocal = readTeamLocal(p, pointer.team);
  const priorJoined = priorLocal.joinedByRt;
  // A machine that created this team is redeeming a code for its own repo
  // (the `alreadyCloned` branch below, matching origin), so it must stay a
  // pusher, so this stamp is skipped rather than flipping it pull-only.
  if (!priorLocal.createdByRt) updateTeamLocal(p, pointer.team, { joinedByRt: true, joinedAt: p.now().toISOString(), teamName: pointer.name, invitedBy: pointer.owner });

  // The same confirmed-host gate the dry-run applies: `pointer.remote` is
  // attacker-controlled, so the stored token is offered only to an
  // unspoofable forge or the one host the user confirmed themselves — the
  // seam is not even consulted otherwise, so no seam impl can leak it.
  const confirmedHost = readUserIntegrationOverrides({ read: seams.read, warn: seams.warn }).forgeHost ?? null;
  const token = mayOfferToken(pointer.remote, confirmedHost) ? await seams.forgeToken(p, pointer.remote) : null;
  const existingOrigin = p.exists(dir) ? readOrigin(p, dir) : null;
  let alreadyCloned = false;
  let clonedBranch: string | null = null;

  if (existingOrigin !== null) {
    if (stripUserinfo(existingOrigin) !== stripUserinfo(pointer.remote)) {
      updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
      throw new UserActionableError("team-remote-mismatch", `The ${pointer.team} team is already on this Mac with a different repo`, {}, {
        why: "Remove its folder to join again, or sort it out by hand.",
        log: dir,
      });
    }
    alreadyCloned = true;
  } else {
    p.mkdirp(orgsDirUnder(p.home));
    let branch: string | null;
    let lastGit: ExecResult | null = null;
    const recording: Pick<Probes, "exec"> = { exec: async (argv, opts) => (lastGit = await p.exec(argv, opts)) };
    try {
      branch = pointer.dataBranch ?? null;
      if (branch === null) {
        const main = await readMainPointer(recording, pointer.remote, token);
        // A pointer naming no branch is a layout 3 org, whose data is on main.
        if (main !== null) branch = main.dataBranch;
        else {
          const lookup = gitWithRtCredential(["ls-remote", "--heads", pointer.remote, `refs/heads/${DEFAULT_DATA_BRANCH}`], Boolean(token), GIT_ENV, { remote: pointer.remote });
          const listed = await recording.exec(lookup.argv, { env: lookup.env });
          if (listed.code !== 0) throw new UserActionableError("main-pointer-unreadable", "rt could not look for the org's data branch", {}, { log: withoutUrls(listed.stderr) });
          if (listed.stdout.trim() === "") {
            updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
            throw new UserActionableError("invite-no-data-branch", "rt could not find the branch this org keeps its data on, so ask your admin for a new invite", {}, {
              why: "This invite names no branch, and the org's main branch does not say where its data lives. The invite has not been used.",
            });
          }
          branch = DEFAULT_DATA_BRANCH;
        }
      }
    } catch (err) {
      if (!(err instanceof UserActionableError) || err.code === "invite-no-data-branch") throw err;
      updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
      return gitAccessResult(pointer, lastGit ?? { code: 1, stdout: "", stderr: err.log ?? "" });
    }
    const git = gitWithRtCredential(["clone", "--sparse", "--no-tags", ...(branch ? ["--single-branch", "--branch", branch] : []), pointer.remote, dir], Boolean(token), GIT_ENV, { remote: pointer.remote });
    const clone = await p.exec(git.argv, { env: git.env });
    if (clone.code !== 0) {
      updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
      return gitAccessResult(pointer, clone);
    }
    const cone = gitWithRtCredential(["sparse-checkout", "set", "--cone", ...ORG_CLONE_FOLDERS], Boolean(token), GIT_ENV, { remote: pointer.remote });
    const sparse = await p.exec(cone.argv, { cwd: dir, env: cone.env });
    if (sparse.code !== 0) {
      // A clone without its org folders would read as already cloned on the next join, so it goes.
      p.removeDir(dir);
      updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
      const failed = gitAccessResult(pointer, sparse);
      return p.exists(dir) ? { ...failed, message: `${failed.message} rt could not remove the folder it cloned, so remove ${dir} before you join again.` } : failed;
    }
    clonedBranch = branch;
  }

  const cloned = clonedOrgName(p, dir);
  if (cloned !== null && cloned !== pointer.team) {
    if (!alreadyCloned) p.removeDir(dir);
    if (priorRecordExists) updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
    else p.removeFile(teamLocalPath(p.home, pointer.team));
    if (priorIntent !== null) p.writeFile(intentPath(p.home), priorIntent, 0o600);
    else clearIntent(p);
    const stuck = !alreadyCloned && p.exists(dir);
    const renamed = "The org was renamed after this invite was made; a fresh invite from your admin joins it.";
    const why = alreadyCloned
      ? `The org was renamed after this invite was made, and its folder on this Mac still has the old name. Move ${dir} aside, then join with a fresh invite from your admin.`
      : stuck ? `${renamed} rt could not remove the folder it cloned, so remove ${dir} before you join again.` : renamed;
    const folderNote = alreadyCloned ? `; kept the existing ${dir}` : stuck ? `; could not remove ${dir}` : "";
    throw new UserActionableError("invite-stale", "This invite names the org by an old name; ask for a fresh one", {}, {
      why,
      log: `the invite names ${pointer.team}; the org repo's marker names ${cloned}${folderNote}`,
    });
  }

  const unchecked = alreadyCloned ? await followDataBranch(p, dir, token) : null;

  await rememberDataBranch(p, dir, clonedBranch ?? undefined);

  // Before the redeem, so an anchor this Mac refuses leaves the invite unused, and before the settings are read: a
  // signed org's settings are read only from what this Mac accepted.
  // A record this join created goes again if the join is refused before it ends, so a refused invite never changes
  // trust; a record it only kept stays.
  let created: TrustRecord | null = null;
  const rollBack = async (): Promise<void> => {
    if (created !== null) await forgetTrustRecord(pointer.team, created.branch, created);
  };
  if (pointer.anchor !== undefined) {
    try {
      created = (await (seams.acceptAnchor ?? acceptJoinAnchor)(p, pointer.anchor, pointer, dir, token)) ?? null;
    } catch (err) {
      throw new UserActionableError("invite-anchor-refused", "rt could not start trusting the org's signed data from this invite. The invite has not been used yet.", {}, {
        why: `${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. Ask ${pointer.owner} for a fresh invite.`,
        log: `the team is cloned at ${dir}`,
      });
    }
  }

  // After the anchor: on a signed org the roster pull is a checked pull, which needs the record the anchor makes.
  if (!rosterLists(p, pointer.team, pointer.username)) {
    const fetch = gitWithRtCredential(["fetch", "-q", "origin"], Boolean(token), GIT_ENV, { remote: pointer.remote });
    // Other failures stay quiet here: the roster check below says what is missing. A hold says its own reason.
    const pulled = await (seams.rosterPull ?? pullOrg)(p, pointer.team, { dir, fetch: async () => void (await p.exec(fetch.argv, { cwd: dir, env: fetch.env })) }).catch(() => undefined);
    if (!rosterLists(p, pointer.team, pointer.username)) {
      if (pulled?.outcome === "held") {
        throw new UserActionableError("roster-pull-held", heldSentence("pull", pulled.why ?? "rt could not check the org's changes"), {}, {
          why: "rt could not see your roster entry, and the invite has not been used yet, so joining again works once that is sorted.",
        });
      }
      if (unchecked !== null) {
        throw new UserActionableError("org-copy-unchecked", "rt could not reach the org repo to check where its settings live now", {}, {
          why: "The invite has not been used yet, so joining again works once the repo answers.",
          log: unchecked,
        });
      }
      throw new UserActionableError("roster-not-ready", "Your admin's roster change has not reached the org repo yet; try again in a minute", {}, { log: `the org roster does not list ${pointer.username}` });
    }
  }

  // Identity resolution runs BEFORE relay.redeem, deliberately: this is the
  // one precondition that can only be checked once the team is cloned
  // (it reads the just-cloned settings file), so it has to happen here rather
  // than earlier — but it must still happen before the invite is consumed.
  // An unresolvable forge login is refused while the code is still redeemable
  // (a genuine pre-flight failure, exit 2 per R-T18-d), never after — that
  // would be the exact half-state R-T18-b exists to prevent.
  const switchboard = switchboardUrl(p.env);
  let handle: string;
  try {
    handle = await joinIdentity();
  } catch (err) {
    await rollBack();
    throw err;
  }

  async function joinIdentity(): Promise<string> {
    const snapshot = readTeamSnapshot(p, pointer.team, { read: seams.read, warn: seams.warn });
    // A sealed board token is stored only in the personal secrets store, and
    // once the redeem runs this code can never be fetched again: refuse while
    // the store cannot take it.
    const sealedToken = !!pointer.switchboard?.token && !namesOtherSwitchboard(pointer, switchboard);
    if (sealedToken && !(await seams.localStoreReady())) {
      throw new UserActionableError(
        "secrets-store-not-ready",
        "The team is on this Mac, but this Mac's secrets are not set up yet. Set them up, then join again; you do not need a new code.",
        {},
        { why: "Your board's switchboard token needs somewhere to go.", next: "rt home init" },
      );
    }
    const forge = snapshot.integrations.forge ?? forgeFromRemote(pointer.remote) ?? undefined;
    // The snapshot was just cloned from the inviter's repo, so its declared
    // forge host is as untrusted as the pointer: it gets a token only if the
    // gate would offer one in its own right, and then the FORGE host's own
    // token: the clone credential belongs to pointer.remote's host and is
    // never forwarded across hosts, even between two trusted ones.
    const loginToken = forge && mayOfferTokenToHost(forge.host, confirmedHost)
      ? await seams.forgeToken(p, tokenLookupRemoteForHost(forge.host))
      : null;
    const handle = forge ? await seams.forgeLogin(p, forge.provider, forge.host, loginToken) : null;
    if (!handle) {
      const cli = forge?.provider === "gitlab" ? "glab" : "gh";
      throw new UserActionableError("forge-login-unknown", `rt could not tell who you are on ${cli === "glab" ? "GitLab" : "GitHub"}. The invite has not been used yet.`, {}, {
        why: `rt reads your username from the ${cli} command line tool, which is not signed in. The invite still works once you are.`,
        next: `${cli} auth login`,
        log: `the team is cloned at ${dir}`,
      });
    }

    if (!sameUser(handle, pointer.username)) {
      throw new UserActionableError("invite-login-mismatch", `This invite is for ${pointer.username}; you're signed in as ${handle}.`, {}, {
        why: `Ask for an invite for ${handle}, or connect ${pointer.username}'s token.`,
      });
    }
    return handle;
  }

  let redeemed: "redeemed" | "already";
  try {
    redeemed = await relay.redeem(idHex);
  } catch (err) {
    if (isRelayConnectivityError(err)) {
      return unreachableResult(
        teamRefFrom(pointer),
        "The team is on this Mac, but rt could not reach the invite service to finish. Join again once it is reachable; you do not need a new code.",
        "written",
        pointer.teams,
      );
    }
    throw err;
  }
  // A resumed run whose clone already landed already won the redeem race on
  // a prior attempt — "already" here is the crash-recovery signal, not a
  // real conflict, so only a FRESH clone treats it as one.
  if (redeemed === "already" && !alreadyCloned) {
    await rollBack();
    // The clone stays, so clone presence can no longer tell a later retry this run lost: nothing is left that resumes
    // this invite (an earlier, different join's intent comes back), and a retry, with the code or without, is refused.
    let prior: { join?: { id?: unknown } } | null = null;
    try {
      prior = priorIntent === null ? null : (JSON.parse(priorIntent) as { join?: { id?: unknown } });
    } catch {
      prior = null;
    }
    // Only the intent this run wrote: another run that wrote its own since (and may have won) keeps it.
    if (p.readFile(intentPath(p.home)) === ownIntent) {
      if (priorIntent !== null && prior?.join?.id !== idHex) p.writeFile(intentPath(p.home), priorIntent, 0o600);
      else clearIntent(p);
    }
    updateTeamLocal(p, pointer.team, { joinedByRt: priorJoined });
    throw inviteUnknownError("That invite was already used", `Ask ${pointer.owner} for a new one.`);
  }

  updateTeamLocal(p, pointer.team, { forgeUsername: handle });
  // The role cone reads the joiner's recorded username, so it narrows only now.
  try {
    await applyRoleCone(p, dir, pointer.team);
  } catch (err) {
    seams.warn(`join: could not narrow the org clone to this Mac's teams (${errorText(err)})`, { title: "rt could not narrow the org's team folders to yours", hint: "every team folder stays checked out" });
  }
  seams.writeUserSetting("mattstack.activeTeam", pointer.teams[0]!);

  const { peering, peeringFix } = await peerBoard(p, seams, secrets, pointer, switchboard, handle);

  let publicKey: string;
  try {
    ({ publicKey } = await ensureAgeKey(seams.ageKeySeam));
  } catch (err) {
    throw new JoinKeyExchangeError(
      `You joined ${pointer.name}, but rt could not read this Mac's secrets key. Join again to finish; you do not need a new code.`,
      scrub(err instanceof Error ? err.message : String(err)),
    );
  }
  updateTeamLocal(p, pointer.team, { agePublicKey: publicKey });

  const blob = await sealReply({ v: 1, agePublicKey: publicKey, handle }, key, idHex);
  try {
    await relay.reply(idHex, blob);
  } catch (err) {
    if (isRelayConnectivityError(err)) {
      return {
        team: teamRefFrom(pointer),
        teams: pointer.teams,
        access: "ok",
        peering,
        ...(peeringFix !== undefined ? { peeringFix } : {}),
        message: `Joined ${pointer.name}, but rt could not send your key back to ${pointer.owner}. Join again once the invite service is reachable; you do not need a new code.`,
        intent: "written",
      };
    }
    throw err;
  }

  clearIntent(p);
  const peeringHint = peeringFix !== undefined ? ` Your board is not connected yet. ${peeringFix}` : "";
  return {
    team: teamRefFrom(pointer),
    teams: pointer.teams,
    access: "ok",
    peering,
    ...(peeringFix !== undefined ? { peeringFix } : {}),
    message: `Joined ${pointer.name}, owned by ${pointer.owner}.${peeringHint}`,
    intent: "written",
  };
}
