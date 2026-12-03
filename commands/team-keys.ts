/**
 * rt team keys register | reset [--all] | status: this Mac's signing key.
 * Each touches only the keychain and the forge account of the person signed
 * in, so none needs a terminal: the console's keys buttons run them with
 * `--json`.
 *
 *   rt team keys register [--team <org>] [--json]
 *   rt team keys reset [--all] [--team <org>] [--json]
 *   rt team keys status [--team <org>] [--json]
 *
 * Reset and `--all` only ever remove keys whose title starts `mattstack `,
 * the title rt gives the keys it adds.
 *
 * Known limit: a reset stopped in the instant between writing the new key to
 * the keychain and recording it makes the next reset rotate once more, which
 * leaves the account correct but uses a fresh key.
 *
 * Known limit: `reset --all` takes rt's keys off the forge account, but the
 * other Macs still hold their private keys, and one that can still sign in to
 * the forge can register its key again. Cutting off a lost Mac also takes
 * signing out of its forge session.
 */

import { hostname as osHostname } from "os";
import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { exitUserError, UserActionableError } from "../lib/errors.ts";
import { childEnv } from "../lib/subprocess.ts";
import { dirname } from "path";
import { orgDirUnder } from "../lib/rt-paths.ts";
import { envelope } from "../lib/setup/contract.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { parseOriginUrl } from "../lib/setup/team-settings.ts";
import { forgeTokenLookupReal, storedTokenRefusal, tokenOrNull, withholdFromUntrustedHost, type ForgeTokenLookup } from "../lib/team/forge-token.ts";
import { readUserIntegrationOverrides } from "../lib/setup/team-settings.ts";
import { roleFor } from "../lib/team/roles.ts";
import { forgeCall } from "../lib/team/signing/forge-call.ts";
import { parseJson } from "../lib/team/forge-access.ts";
import { addOwnSigningKey, forgeRefOf, listOwnSigningKeys, listSigningKeys, normalizeKey, removeOwnSigningKey, type ForgeRef, type OwnSigningKey } from "../lib/team/signing/forge-keys.ts";
import { createRealSigningKeySeam, ensureSigningKey, readSigningKey, replaceSigningKey, SigningKeyMintError, SigningKeyUnreadableError, type SigningKeySeam } from "../lib/team/signing/keychain-key.ts";
import { orgsWithSharedData } from "../lib/team/served.ts";
import { fingerprintOf } from "../lib/team/signing/sshsig.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import { checkedOutBranch } from "../lib/team/org-branch.ts";
import { parseKeyDirectory } from "../lib/team/signing/authority.ts";
import { gitAt } from "../lib/team/signing/git.ts";
import { resignScopesSignedBy, selfServiceKeyLink } from "../lib/team/signing/key-links.ts";
import { keychainSigner } from "../lib/team/signing/keychain-key.ts";
import { KEYS_REL } from "../lib/team/signing/manifest.ts";
import { bareKey } from "../lib/team/signing/sshsig.ts";
import { loadTrustRecord } from "../lib/team/signing/trust-store.ts";
import { sameUser } from "../packages/rt-client/src/settings/active-team.ts";
import { orgIsSigned } from "../packages/rt-client/src/settings/trust-serve.ts";
import type { Block } from "../lib/ui/protocol.ts";
import * as out from "../lib/ui/out.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import type { OrgRole } from "../packages/rt-client/src/settings/org-roles.ts";

export interface KeysDeps {
  probes: Probes;
  keychain: SigningKeySeam;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  hostname: () => string;
  forgeToken: (p: Probes, remote: string) => Promise<string | null>;
  fingerprint: (publicKey: string) => Promise<string>;
  /** How long to wait between tries for another run's lock. */
  lockWaitMs?: number;
  /**
   * Signs this Mac's key change into a signed org: a self-service link, and after a reset a re-sign of what the old key
   * last signed. Returns the commit, or null when the org is not signed or the entry already reads that way.
   */
  keyLink?: (o: KeyLinkInput) => Promise<string | null>;
}

/** `oldFingerprints`: every earlier key of this person whose links still need re-signing. */
export type KeyLinkInput = { slug: string; username: string; publicKey: string; dropKeys: string[]; oldFingerprints: string[] };

async function realKeyLink(deps: KeysDeps, o: KeyLinkInput): Promise<string | null> {
  const p = deps.probes;
  if (!orgIsSigned(o.slug, p.home)) return null;
  const dir = orgDirUnder(p.home, o.slug);
  const git = gitAt(dir);
  const branch = await checkedOutBranch(p, dir);
  const record = branch === null ? null : loadTrustRecord(o.slug, branch, p.home);
  if (record === null) throw new Error("this Mac is not anchored to the org's signed data on the branch it has checked out");
  const shown = await git.run(["cat-file", "blob", `HEAD:${KEYS_REL}`]);
  const entry = Object.entries(parseKeyDirectory(shown.code === 0 ? shown.stdout : null)).find(([u]) => sameUser(u, o.username))?.[1] ?? [];
  const drop = new Set(o.dropKeys.map(bareKey));
  const listed = entry.some((k) => bareKey(k) === bareKey(o.publicKey));
  const signer = await keychainSigner(deps.keychain, o.username);
  let commit: string | null = null;
  if (!listed || entry.some((k) => drop.has(bareKey(k)))) commit = await selfServiceKeyLink({ git, p, org: o.slug, record, signer, username: o.username, publicKey: o.publicKey, dropKeys: o.dropKeys });
  for (const fingerprint of o.oldFingerprints) {
    const after = loadTrustRecord(o.slug, branch!, p.home) ?? record;
    if ((await resignScopesSignedBy({ git, p, org: o.slug, record: after, signer, fingerprint })).length > 0) commit = (await git.run(["rev-parse", "HEAD"])).stdout.trim();
  }
  return commit;
}

export function keysLinkPendingPath(home: string, slug: string): string {
  return join(home, ".mattstack", "rt", `keys-link-pending-${slug}.json`);
}

type LinkPending = { dropKeys: string[]; oldFingerprints: string[] };

function readLinkPending(p: Probes, slug: string): LinkPending | null {
  const parsed = parseJson(p.readFile(keysLinkPendingPath(p.home, slug)) ?? "") as Partial<LinkPending> | null;
  if (parsed === null || !Array.isArray(parsed.dropKeys)) return null;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : []);
  return { dropKeys: strings(parsed.dropKeys), oldFingerprints: strings(parsed.oldFingerprints) };
}

function writeLinkPending(p: Probes, slug: string, owed: LinkPending): void {
  p.writeFile(keysLinkPendingPath(p.home, slug), JSON.stringify({ dropKeys: owed.dropKeys, oldFingerprints: owed.oldFingerprints }));
}

/**
 * The key is on the forge either way. What a reset still owes the org's key directory (the old keys to drop, the old
 * key's fingerprint to re-sign from) is kept until a link lands, so the next register finishes it.
 */
async function linkKey(deps: KeysDeps, o: KeyLinkInput): Promise<string | null> {
  const owed = readLinkPending(deps.probes, o.slug);
  const input = owed === null ? o : { ...o, dropKeys: [...new Set([...owed.dropKeys, ...o.dropKeys])], oldFingerprints: [...new Set([...owed.oldFingerprints, ...o.oldFingerprints])] };
  if (input.dropKeys.length > 0 || input.oldFingerprints.length > 0) writeLinkPending(deps.probes, o.slug, input);
  let linked: string | null;
  try {
    linked = await (deps.keyLink ?? ((i) => realKeyLink(deps, i)))(input);
  } catch (err) {
    throw new UserActionableError("keys-link-failed", "This Mac's key is on your forge account, but rt could not sign it into the org's key directory", {}, {
      why: `${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. rt kept what is left to do, and finishes it the next time this runs.`,
      next: "rt team keys register",
    });
  }
  deps.probes.removeFile(keysLinkPendingPath(deps.probes.home, o.slug));
  return linked;
}

/**
 * The token for the org remote, gated like every other forge call rt makes:
 * withheld from a host this Mac has not confirmed, and a GitLab token never
 * offered to a host that is not a configured GitLab. Withheld means null, so
 * the forge CLI's own sign-in for that host is used instead.
 */
export function gatedToken(lookup: ForgeTokenLookup, remote: string, confirmedHost: string | null | undefined): string | null {
  if (storedTokenRefusal(remote, confirmedHost) !== null) return null;
  return tokenOrNull(withholdFromUntrustedHost(lookup, remote, confirmedHost));
}

export function realKeysDeps(): KeysDeps {
  return {
    probes: createRealProbes(),
    keychain: createRealSigningKeySeam(),
    print: (s) => out.payload(`${s}\n`),
    hostname: osHostname,
    forgeToken: async (p, remote) => gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost),
    fingerprint: fingerprintOf,
  };
}

export interface KeysContext {
  slug: string;
  username: string | null;
  role: OrgRole;
  /** null when this Mac cannot tell the org's forge; `forgeProblem` says why. */
  ref: ForgeRef | null;
  forgeProblem?: UserActionableError;
  /** This Mac holds more than one org, so a printed command names this one. */
  multiOrg?: boolean;
}

type Verb = "register" | "reset" | "status";

export interface KeysResult {
  fingerprint: string;
  /** The forge lists this Mac's key on the account. */
  registered: true;
  /** Fingerprints of the keys this run took off the forge account. */
  removed: string[];
  minted: boolean;
  added: boolean;
  /** Reset only: keys titled `mattstack ` still on the account besides the new one. */
  leftOnForge?: number;
  /** The commit that signed this Mac's key into a signed org's key directory. */
  linked?: string;
  /** Reset only: an old key of this Mac's came off the forge, as against only a new key going on. */
  revoked?: boolean;
  previousFound?: boolean;
}

export interface KeysStatus {
  fingerprint: string | null;
  /** null when the forge could not be asked. */
  registered: boolean | null;
  removed: [];
  role: OrgRole["kind"];
  /** The keychain holds an item rt cannot read as a signing key; reset replaces it. */
  unreadable: boolean;
}

const RT_TITLE = "mattstack ";

const signsAs = (kind: OrgRole["kind"]) => kind === "org-owner" || kind === "admin" || kind === "owner";
const isSigner = (role: OrgRole) => signsAs(role.kind);

const USAGE: Record<Verb, string> = {
  register: "rt team keys register [--team <org>] [--json]",
  reset: "rt team keys reset [--all] [--team <org>] [--json]",
  status: "rt team keys status [--team <org>] [--json]",
};

/** The org named by `--team`, else this Mac's only org (from the probes' home). */
function pickOrg(p: Probes, args: string[], verb: Verb): { slug: string; multiOrg: boolean } {
  const orgs = orgsWithSharedData(p);
  const i = args.indexOf("--team");
  if (i >= 0) {
    const named = args[i + 1];
    if (!named || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: USAGE[verb] });
    return { slug: named, multiOrg: orgs.length > 1 };
  }
  if (orgs.length === 0) throw new UserActionableError("no-team", "This Mac has no team yet", {}, { next: "rt team create" });
  if (orgs.length > 1) throw new UserActionableError("ambiguous-team", `This Mac has more than one team: ${orgs.join(", ")}`, {}, { next: `rt team keys ${verb} --team <slug>` });
  return { slug: orgs[0]!, multiOrg: false };
}

const orgFlag = (ctx: KeysContext | null) => (ctx?.multiOrg ? ` --team ${ctx.slug}` : "");

/** A `rt team keys` command printed on a Mac with more than one org names the org, so pasting it acts on the same one. */
function withOrg(err: unknown, ctx: KeysContext | null): unknown {
  if (!(err instanceof UserActionableError) || !ctx?.multiOrg || !err.next?.startsWith("rt team keys ") || err.next.includes("--team")) return err;
  return new UserActionableError(err.code, err.message, err.extra, { why: err.why, next: `${err.next} --team ${ctx.slug}`, thenRun: err.thenRun, log: err.log });
}

/** The forge key title: `mattstack <this Mac's name>`, `.local` dropped. */
export function keyTitle(hostname: string): string {
  return `${RT_TITLE}${hostname.replace(/\.local$/i, "")}`;
}

export async function keysContext(deps: KeysDeps, args: string[], verb: Verb = "status"): Promise<KeysContext> {
  const p = deps.probes;
  const { slug, multiOrg } = pickOrg(p, args, verb);
  const base = { slug, multiOrg, username: readTeamLocal(p, slug).forgeUsername ?? null, role: roleFor(p, slug) };
  const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  const remote = config === null ? null : parseOriginUrl(config);
  if (!remote) return { ...base, ref: null, forgeProblem: new UserActionableError("keys-no-remote", "This Mac's copy of the org has no forge to put a key on", {}, { next: "rt team status" }) };
  const ref = forgeRefOf(remote, await deps.forgeToken(p, remote));
  if (!ref) return { ...base, ref: null, forgeProblem: new UserActionableError("keys-unknown-forge", "rt can't tell which forge the org repo is on, so it can't add a signing key there") };
  return { ...base, ref };
}

/** The refusal comes before any forge question, so a member never sees a forge error. */
function requireSigner(ctx: KeysContext): { username: string; ref: ForgeRef } {
  if (!ctx.username) throw new UserActionableError("keys-no-username", "rt doesn't know which forge account is yours on this Mac, so it can't tell whether you sign the org's data");
  if (!isSigner(ctx.role)) throw new UserActionableError("keys-not-a-signer", "Only owners and admins sign the org's data, so this Mac needs no signing key");
  if (!ctx.ref) throw ctx.forgeProblem ?? new UserActionableError("keys-unknown-forge", "rt can't tell which forge the org repo is on, so it can't add a signing key there");
  return { username: ctx.username, ref: ctx.ref };
}

/** Keychain failures as the person can act on them: an unreadable item needs a reset, anything else is the keychain itself. */
async function fromKeychain<T>(verb: Verb, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof UserActionableError) throw err;
    if (err instanceof SigningKeyUnreadableError) {
      throw new UserActionableError("keys-unreadable", "This Mac's signing key in the keychain can't be read", {}, { why: err.message, next: "rt team keys reset" });
    }
    const first = (err as Error).message.split("\n")[0] ?? "";
    if (err instanceof SigningKeyMintError) {
      throw new UserActionableError("keys-keygen", "rt couldn't make a signing key on this Mac", {}, { why: first, next: `rt team keys ${verb}` });
    }
    throw new UserActionableError("keys-keychain", "rt couldn't use the keychain for this Mac's signing key", {}, {
      why: `Check that your keychain is unlocked, then try again. ${first}`.trim(),
      next: `rt team keys ${verb}`,
    });
  }
}

/** The forge's own page for the account's signing keys, for a key rt could not remove. */
function keysPage(ref: ForgeRef): string {
  return ref.provider === "github" ? "https://github.com/settings/keys" : `https://${ref.host}/-/user_settings/ssh_keys`;
}

/** Any ssh-keygen failure outside the keychain path (fingerprinting a key) as a failure the person can read. */
async function viaSshKeygen<T>(verb: Verb, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof UserActionableError) throw err;
    throw new UserActionableError("keys-keygen", "rt couldn't run ssh-keygen on this Mac", {}, { why: (err as Error).message.split("\n")[0] ?? "", next: `rt team keys ${verb}` });
  }
}

function scopeError(ref: ForgeRef): UserActionableError {
  if (ref.provider === "github") {
    return new UserActionableError("keys-scope", "Your GitHub sign-in can't manage signing keys", {}, {
      why: "This Mac's GitHub token was made without admin:ssh_signing_key. Sign in again to grant it; a gh CLI login takes gh auth refresh -h github.com -s admin:ssh_signing_key.",
      next: "rt setup github sign-in",
    });
  }
  return new UserActionableError("keys-scope", "Your GitLab token can't manage signing keys", {}, { why: "This Mac's GitLab token needs the api scope. Make a new token with api and connect it in setup.", next: "rt setup" });
}

/**
 * Keys are added to and removed from the account the token signs in as, so
 * that account must be the forge username this Mac recorded, or the key would
 * land on, or `--all` would clear, someone else's account.
 */
async function requireOwnAccount(deps: KeysDeps, ref: ForgeRef, username: string, verb: Verb): Promise<void> {
  const r = await forgeCall(deps.probes, ref, { method: "GET", path: "user" });
  const body = r.code === 0 ? (parseJson(r.stdout) as { login?: unknown; username?: unknown } | null) : null;
  const login = ref.provider === "github" ? body?.login : body?.username;
  if (typeof login !== "string" || login === "") throw unreachable(`rt team keys ${verb}`);
  if (login.toLowerCase() !== username.toLowerCase()) {
    throw new UserActionableError("keys-wrong-account", `This Mac's forge sign-in is ${login}, not ${username}`, {}, {
      why: "rt adds and removes signing keys on the signed-in account, so it stopped before changing anything.",
      next: ref.provider === "github" ? "rt setup github sign-in" : "rt setup",
    });
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Holds the public key a reset is taking off the forge until the keychain holds the new one, with the account and org it was running on. */
export function keysResetPendingPath(home: string): string {
  return join(home, ".mattstack", "rt", "keys-reset-pending");
}

/** `publicKey`: this Mac's own key when the reset was taking it off the forge (else null); `targets`: every key that reset set out to remove. */
/** `phase: "replaced"`: the keychain already holds `newKey` and the forge may not have it yet; `revoked`: whether that run took any old key off. */
type ResetPending = { publicKey: string | null; account: string | null; slug: string | null; targets: OwnSigningKey[]; phase?: "replaced"; newKey?: string; revoked?: boolean; removed?: string[] };

/** Written aside and renamed into place, so a reader never sees it empty or half written. */
function writeAtomically(p: Probes, path: string, text: string): void {
  const aside = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    p.writeFile(aside, text);
    p.rename(aside, path);
  } catch (err) {
    p.removeFile(aside);
    throw err;
  }
}

function readPending(p: Probes): ResetPending | null {
  const raw = p.readFile(keysResetPendingPath(p.home))?.trim();
  if (!raw) return null;
  const parsed = parseJson(raw) as Partial<ResetPending> | null;
  if (parsed && typeof parsed === "object" && ("publicKey" in parsed || "targets" in parsed)) {
    return {
      publicKey: typeof parsed.publicKey === "string" ? parsed.publicKey : null,
      account: typeof parsed.account === "string" ? parsed.account : null,
      slug: typeof parsed.slug === "string" ? parsed.slug : null,
      targets: Array.isArray(parsed.targets) ? parsed.targets.filter((t): t is OwnSigningKey => typeof t?.id === "string" && typeof t?.key === "string") : [],
      ...(parsed.phase === "replaced" && typeof parsed.newKey === "string" ? { phase: "replaced" as const, newKey: parsed.newKey, revoked: parsed.revoked === true } : {}),
      ...(Array.isArray(parsed.removed) ? { removed: parsed.removed.filter((r): r is string => typeof r === "string") } : {}),
      ...(parsed.revoked === true ? { revoked: true } : {}),
    };
  }
  return { publicKey: raw, account: null, slug: null, targets: [] };
}

export function keysLockPath(home: string): string {
  return join(home, ".mattstack", "rt", "keys.lock");
}

/** With the default 200 ms pause, about 30 s: a reset makes several forge calls, so the wait outlasts one. */
const LOCK_TRIES = 150;
/** ps prints a start time to the second, so a matching holder is within this of its recorded start. */
const START_SLACK_MS = 3_000;

/**
 * When a running process started, from ps's elapsed time (`[[dd-]hh:]mm:ss`),
 * which needs no time zone; null when ps cannot say.
 */
function processStartedAt(pid: number): number | null {
  const r = Bun.spawnSync(["ps", "-o", "etime=", "-p", String(pid)], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) return null;
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(new TextDecoder().decode(r.stdout).trim());
  if (!m) return null;
  const [days, hours, minutes, seconds] = [m[1], m[2], m[3], m[4]].map((part) => Number(part ?? 0)) as [number, number, number, number];
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/**
 * A marker's holder is alive when its pid runs and, if the marker recorded
 * when that process started, the process now on that pid started then too: a
 * reused pid is a different process. Age never decides it, so a holder
 * suspended for any length of time keeps its lock.
 */
function holderAlive(pid: number, startedAt: number | null): boolean {
  if (!processAlive(pid)) return false;
  if (startedAt === null) return true;
  const actual = processStartedAt(pid);
  return actual === null || Math.abs(actual - startedAt) < START_SLACK_MS;
}

/**
 * One register or reset at a time on this Mac: the key is per Mac, and two
 * resets crossing would each remove the key the other just added.
 *
 * Announce, then check: a run with no other live marker in `keys.lock/`
 * writes its own (aside, then renamed in, so it always appears whole) and
 * looks again. Any other live marker then means another run may be inside,
 * so this one withdraws and retries. Two runs cannot both get in: whichever
 * announced second sees the first. A marker whose run has exited is removed.
 * No run ever touches another live run's marker.
 */
async function withKeysLock<T>(deps: KeysDeps, verb: Verb, run: () => Promise<T>): Promise<T> {
  const p = deps.probes;
  const dir = keysLockPath(p.home);
  p.mkdirp(dir);
  const me = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  // A fresh name on every announce: a withdrawn marker's path is never published again, so removing a dead marker can never hit a live one.
  let attempt = 0;
  let mine = "";
  const others = (): string[] => {
    const live: string[] = [];
    for (const name of p.readDir(dir)) {
      const path = join(dir, name);
      if (name.startsWith(".") || path === mine || !p.exists(path)) continue;
      const stamp = /^\d+ (\d+)-\S*(?: (\d+))?/.exec(p.readFile(path) ?? "");
      if (stamp !== null && holderAlive(Number(stamp[1]), stamp[2] === undefined ? null : Number(stamp[2]))) live.push(name);
      else p.removeFile(path);
    }
    return live;
  };
  const announce = () => {
    mine = join(dir, `${me}-${++attempt}`);
    const aside = join(dir, `.tmp-${me}-${attempt}`);
    try {
      p.writeFile(aside, `${Date.now()} ${me} ${Math.round(performance.timeOrigin)}`);
      p.rename(aside, mine);
    } catch (err) {
      p.removeFile(aside);
      throw err;
    }
  };
  const pause = () => Bun.sleep((deps.lockWaitMs ?? 200) * (0.5 + Math.random()));

  let held = false;
  try {
    for (let i = 0; i < LOCK_TRIES && !held; i++) {
      if (others().length > 0) {
        await pause();
        continue;
      }
      announce();
      // readDir reads an unreadable folder as empty; this run's own marker must show, or no rival would either.
      if (!p.readDir(dir).includes(mine.slice(dir.length + 1))) {
        throw new UserActionableError("keys-lock-unreadable", "rt can't list the folder that keeps two keys runs apart", {}, { why: `Check that rt can read ${dir}.`, next: `rt team keys ${verb}` });
      }
      if (others().length === 0) {
        held = true;
        break;
      }
      p.removeFile(mine);
      await pause();
    }
    if (!held) {
      throw new UserActionableError("keys-busy", "Another rt team keys run is changing this Mac's signing key", {}, { why: "rt waited for it to finish, and it is still going.", next: `rt team keys ${verb}` });
    }
    return await run();
  } finally {
    if (mine) p.removeFile(mine);
  }
}

/** Keys rt itself added: titled `mattstack `, and on GitLab added for signing only, never a key that also opens git access. */
function rtKeys(ref: ForgeRef, own: OwnSigningKey[]): OwnSigningKey[] {
  return own.filter((key) => key.title.startsWith(RT_TITLE) && (ref.provider === "github" || key.usage === "signing"));
}

const unreachable = (next: string) =>
  new UserActionableError("keys-forge-unreachable", "rt couldn't reach your forge account to check its signing keys", {}, { why: "The forge did not answer, or this Mac's token can't read your signing keys.", next });

async function addKey(ref: ForgeRef, deps: KeysDeps, publicKey: string, whereThingsStand?: string): Promise<void> {
  const added = await addOwnSigningKey(deps.probes, ref, keyTitle(deps.hostname()), publicKey);
  if (!("refused" in added)) return;
  if (added.scope) throw scopeError(ref);
  const why = whereThingsStand ? `${added.refused}. ${whereThingsStand}` : added.refused;
  if (added.transient) throw new UserActionableError("keys-forge-unreachable", "rt couldn't reach your forge account to add this Mac's signing key", {}, { why, next: "rt team keys register" });
  throw new UserActionableError("keys-forge-refused", "Your forge account didn't take this Mac's signing key", {}, { why, next: "rt team keys register" });
}

export async function registerKey(ctx: KeysContext, deps: KeysDeps): Promise<KeysResult> {
  const { username, ref } = requireSigner(ctx);
  return withKeysLock(deps, "register", () => registerLocked(deps, username, ref, ctx.slug));
}

async function registerLocked(deps: KeysDeps, username: string, ref: ForgeRef, slug: string): Promise<KeysResult> {
  const { publicKey, minted } = await fromKeychain("register", () => ensureSigningKey(deps.keychain));
  const pendingPath = keysResetPendingPath(deps.probes.home);
  const record = readPending(deps.probes);
  const pending = record?.publicKey;
  // Only this account's record (or a legacy one naming none) is register's to clear; another account's reset finishes there.
  const recordIsMine = record !== null && (record.account === null || record.account.toLowerCase() === `${ref.host}/${username}`.toLowerCase());
  if (pending && pending === normalizeKey(publicKey)) {
    throw new UserActionableError("keys-reset-unfinished", "A reset of this Mac's signing key stopped partway, so rt won't add the old key back", {}, {
      why: "The old key already came off your forge account, but the keychain still holds it.",
      next: "rt team keys reset",
    });
  }
  if (pending && recordIsMine) deps.probes.removeFile(pendingPath);
  const listed = await listSigningKeys(deps.probes, ref, username);
  if (listed === "unknown") throw unreachable("rt team keys register");
  const added = !listed.includes(normalizeKey(publicKey));
  if (added) {
    await requireOwnAccount(deps, ref, username, "register");
    const own = await listOwnSigningKeys(deps.probes, ref);
    if (own === "no-scope") throw scopeError(ref);
    if (own === "unknown") throw unreachable("rt team keys register");
    if (own.some((key) => key.key === normalizeKey(publicKey))) {
      throw new UserActionableError("keys-expired", "This Mac's signing key is on your forge account but no longer counts", {}, { why: "The forge keeps it, but it has expired, so it signs nothing.", next: "rt team keys reset" });
    }
    await addKey(ref, deps, publicKey);
  }
  // A reset that stopped before the forge took its new key is finished now that it has.
  // A record still listing deletions is left for reset to finish them.
  if (recordIsMine && record.phase === "replaced" && record.newKey === normalizeKey(publicKey) && record.targets.length === 0) deps.probes.removeFile(pendingPath);
  const fingerprint = await viaSshKeygen("register", () => deps.fingerprint(publicKey));
  const linked = await linkKey(deps, { slug, username, publicKey, dropKeys: [], oldFingerprints: [] });
  return { fingerprint, registered: true, removed: [], minted, added, ...(linked === null ? {} : { linked }) };
}

/**
 * Reads the forge's key list, takes the old keys off the account, and only
 * then replaces the keychain's key and adds the new one. A stop before the
 * keychain changes leaves this Mac's key as it was, so the same reset runs
 * again; a stop after it says where things stand.
 */
export async function resetKeys(ctx: KeysContext, deps: KeysDeps, all: boolean): Promise<KeysResult> {
  const { username, ref } = requireSigner(ctx);
  return withKeysLock(deps, "reset", () => resetLocked(deps, username, ref, all, ctx.slug));
}

async function resetLocked(deps: KeysDeps, username: string, ref: ForgeRef, all: boolean, slug: string): Promise<KeysResult> {
  const again = all ? "rt team keys reset --all" : "rt team keys reset";
  const account = `${ref.host}/${username}`.toLowerCase();
  const pending = readPending(deps.probes);
  // One Mac key serves every org; a reset stopped on one account finishes there before another account replaces the key.
  if (pending && pending.account && pending.account.toLowerCase() !== account) {
    throw new UserActionableError("keys-reset-unfinished", `A reset of this Mac's signing key for ${pending.account} stopped partway`, {}, {
      why: "Finish it on that account first, so its old key comes off before this Mac's key changes.",
      next: pending.slug ? `rt team keys reset --team ${pending.slug}` : "rt team keys reset",
    });
  }
  await requireOwnAccount(deps, ref, username, "reset");
  const own = await listOwnSigningKeys(deps.probes, ref);
  if (own === "no-scope") throw scopeError(ref);
  if (own === "unknown") throw unreachable(again);
  const current = await currentPublicKey(deps);
  const ours = rtKeys(ref, own);
  const pendingPath = keysResetPendingPath(deps.probes.home);
  // An earlier reset on this account already put a new key in the keychain: finish it by adding that key, never start another rotation.
  const sameAccount = pending !== null && pending.account?.toLowerCase() === account;
  const earlierRemoved = sameAccount ? (pending.removed ?? []) : [];
  if (sameAccount && pending.phase === "replaced" && pending.newKey === current && current !== null) {
    // With --all, the other rt keys come off too before the record goes; keys an earlier finish set out to remove are resumed whatever the scope now.
    const resumed = pending.targets.filter((t) => t.key !== current && ours.some((key) => key.id === t.id));
    const extra = all ? ours.filter((key) => key.key !== current && !resumed.some((t) => t.id === key.id)) : [];
    const others = [...resumed.map((t) => ours.find((key) => key.id === t.id)!), ...extra];
    const othersPrints = await viaSshKeygen("reset", () => Promise.all(others.map((key) => deps.fingerprint(key.key))));
    const removedNow: string[] = [];
    // Each confirmed removal is saved as it lands, so a stop partway leaves the rest for the next try.
    const checkpoint = () => writeAtomically(deps.probes, pendingPath, JSON.stringify({ ...pending, targets: others, removed: [...earlierRemoved, ...removedNow] }));
    if (others.length > 0) checkpoint();
    for (const [i, key] of others.entries()) {
      if (!(await removeOwnSigningKey(deps.probes, ref, key.id))) {
        throw new UserActionableError("keys-remove-failed", `rt couldn't remove ${othersPrints[i]} from your forge account`, { stuck: [othersPrints[i]], removed: removedNow, keysPage: keysPage(ref) }, {
          why: `The forge refused the removal or did not answer. Run the reset again, or remove it by hand at ${keysPage(ref)}.`,
          next: again,
        });
      }
      removedNow.push(othersPrints[i]!);
      checkpoint();
    }
    // Only a key the forge still counts: an expired copy is in the account's own list but not its public signing keys.
    const listed = await listSigningKeys(deps.probes, ref, username);
    if (listed === "unknown") throw unreachable(again);
    const onForge = listed.includes(current);
    if (!onForge && own.some((key) => key.key === current)) {
      throw new UserActionableError("keys-expired", "This Mac's new signing key is on your forge account but no longer counts", {}, {
        why: `It has expired. Remove it at ${keysPage(ref)}, then run the reset again.`,
        next: again,
      });
    }
    if (!onForge) await addKey(ref, deps, current, "This Mac's keychain already holds the new key from the reset that stopped.");
    deps.probes.removeFile(pendingPath);
    const removed = [...earlierRemoved, ...removedNow];
    // The stopped reset recorded what the key directory owes before its keys left the forge; the link settles it now.
    const linked = await linkKey(deps, { slug, username, publicKey: current, dropKeys: [], oldFingerprints: [] });
    return { fingerprint: await viaSshKeygen("reset", () => deps.fingerprint(current)), registered: true, removed, minted: false, added: !onForge, leftOnForge: ours.length - others.length - (onForge ? 1 : 0), previousFound: true, revoked: pending.revoked === true, ...(linked === null ? {} : { linked }) };
  }
  // An earlier reset on this account that stopped partway is finished first: its keys still on the account are removed too.
  const leftover = pending && pending.account?.toLowerCase() === account ? pending.targets.filter((t) => ours.some((key) => key.id === t.id)) : [];
  const chosen = all ? ours : ours.filter((key) => key.key === current);
  const targets = [...chosen, ...leftover.filter((t) => !chosen.some((key) => key.id === t.id)).map((t) => ours.find((key) => key.id === t.id)!)];
  const targetPrints = await viaSshKeygen("reset", () => Promise.all(targets.map((key) => deps.fingerprint(key.key))));

  // Old keys come off the account before the keychain changes: a stop here leaves this Mac's key as it was, so the same reset can run again.
  // The pending record keeps register from putting the old key back if this run stops before the keychain changes.
  // Only when this Mac's own key is about to come off the forge: with nothing of it removed, register has nothing to refuse.
  // A retry keeps the key an earlier run already took off the forge, so register still refuses it.
  // A legacy record names no account; its key is kept too, until the keychain no longer holds it.
  const carried = pending && (pending.account === null || pending.account.toLowerCase() === account) ? pending.publicKey : null;
  const ownKeyGoing = current !== null && targets.some((key) => key.key === current) ? current : carried;
  // `revoked` speaks only of this Mac's own old key, never another Mac's key that --all took off.
  let revokedOwn = sameAccount && pending.revoked === true;
  const checkpoint = (removedSoFar: string[]) =>
    writeAtomically(deps.probes, pendingPath, JSON.stringify({ publicKey: ownKeyGoing, account, slug, targets, revoked: revokedOwn, removed: [...earlierRemoved, ...removedSoFar] }));
  if (targets.length > 0) checkpoint([]);
  // What the org's key directory will owe once these keys leave the forge, kept before they do, so a stop anywhere after is finished by the next run.
  const oldFingerprint = current === null ? null : await viaSshKeygen("reset", () => deps.fingerprint(current));
  const dropKeys = [...new Set([...(current === null ? [] : [current]), ...targets.map((key) => key.key)].map(normalizeKey))];
  const owed = readLinkPending(deps.probes, slug);
  const oldFingerprints = oldFingerprint === null ? [] : [oldFingerprint];
  writeLinkPending(deps.probes, slug, { dropKeys: [...new Set([...(owed?.dropKeys ?? []), ...dropKeys])], oldFingerprints: [...new Set([...(owed?.oldFingerprints ?? []), ...oldFingerprints])] });
  const removed: string[] = [];
  const failed: string[] = [];
  for (const [i, key] of targets.entries()) {
    if (await removeOwnSigningKey(deps.probes, ref, key.id)) {
      removed.push(targetPrints[i]!);
      if (key.key === ownKeyGoing) revokedOwn = true;
      // Saved before the next deletion, so a stop there still reports this one.
      checkpoint(removed);
    } else failed.push(targetPrints[i]!);
  }
  const allRemoved = [...earlierRemoved, ...removed];
  // What came off so far survives a keychain failure below, so the retry still reports it as revoked.
  if (targets.length > 0 || earlierRemoved.length > 0) {
    const prior = readPending(deps.probes);
    writeAtomically(deps.probes, pendingPath, JSON.stringify({ ...(prior ?? { publicKey: null, account, slug, targets: [] }), removed: allRemoved, revoked: revokedOwn }));
  }
  if (failed.length > 0) {
    const gone = removed.length > 0 ? ` It did remove ${removed.join(", ")}.` : "";
    throw new UserActionableError("keys-remove-failed", `rt couldn't remove ${failed.join(", ")} from your forge account, so this Mac keeps its key for now`, { stuck: failed, removed, keysPage: keysPage(ref) }, {
      why: `The forge refused the removal or did not answer.${gone} Run the reset again, or remove it by hand at ${keysPage(ref)}.`,
      next: again,
    });
  }

  const { publicKey, previous } = await fromKeychain("reset", () => replaceSigningKey(deps.keychain));
  // Kept until the forge has the new key, so a retry finishes this rotation rather than starting another.
  writeAtomically(deps.probes, pendingPath, JSON.stringify({ publicKey: null, account, slug, targets: [], phase: "replaced", newKey: normalizeKey(publicKey), revoked: revokedOwn, removed: allRemoved }));
  const stand = ["This Mac's keychain already holds the new key", removed.length > 0 ? `the old key is off your forge account (${removed.join(", ")})` : null]
    .filter((part): part is string => part !== null)
    .join(", and ");
  await addKey(ref, deps, publicKey, `${stand}.`);
  deps.probes.removeFile(pendingPath);
  const fingerprint = await viaSshKeygen("reset", () => deps.fingerprint(publicKey));
  const linked = await linkKey(deps, { slug, username, publicKey, dropKeys, oldFingerprints });
  return {
    ...(linked === null ? {} : { linked }),
    fingerprint,
    registered: true,
    removed: allRemoved,
    minted: true,
    added: true,
    leftOnForge: ours.length - targets.length,
    previousFound: previous !== null,
    revoked: revokedOwn,
  };
}

/** This Mac's public key before a reset, or null when there is none or it cannot be read. */
async function currentPublicKey(deps: KeysDeps): Promise<string | null> {
  try {
    const read = await fromKeychain("reset", () => readSigningKey(deps.keychain));
    return "absent" in read ? null : normalizeKey(read.publicKey);
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "keys-unreadable") return null;
    throw err;
  }
}

export async function keysStatus(ctx: KeysContext, deps: KeysDeps): Promise<KeysStatus> {
  const none = { removed: [] as [], role: ctx.role.kind };
  let read: Awaited<ReturnType<typeof readSigningKey>>;
  try {
    read = await fromKeychain("status", () => readSigningKey(deps.keychain));
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "keys-unreadable") return { fingerprint: null, registered: false, unreadable: true, ...none };
    throw err;
  }
  if ("absent" in read) return { fingerprint: null, registered: false, unreadable: false, ...none };
  const fingerprint = await viaSshKeygen("status", () => deps.fingerprint(read.publicKey));
  if (!ctx.username || !ctx.ref) return { fingerprint, registered: null, unreadable: false, ...none };
  const listed = await listSigningKeys(deps.probes, ctx.ref, ctx.username);
  return { fingerprint, registered: listed === "unknown" ? null : listed.includes(normalizeKey(read.publicKey)), unreadable: false, ...none };
}

const ROLE_WORDS: Record<OrgRole["kind"], string> = { "org-owner": "org owner", admin: "admin", owner: "team owner", member: "member", unknown: "not known yet" };

/** `org` is " --team <slug>" on a Mac with more than one org, so the commands shown act on the same one. */
export function keysBlocks(verb: "register" | "reset", result: KeysResult, org = ""): Block[] {
  const blocks: Block[] = [
    out.line(
      "done",
      verb === "register"
        ? "This Mac's signing key is on your forge account"
        : result.revoked
          ? "Replaced this Mac's signing key and revoked the old one"
          : "Replaced this Mac's signing key; no old key was revoked",
      result.added ? "added just now" : "already there",
    ),
    out.kv("fingerprint", result.fingerprint),
  ];
  if (result.linked !== undefined) {
    blocks.push(out.line("done", "Signed this Mac's key change into the org's data", result.linked.slice(0, 12)));
    blocks.push(out.callout("next", ["It reaches the org with your next push: ", out.cmd(`rt team push${org}`)]));
  }
  if (verb === "reset") {
    blocks.push(out.kv("removed", result.removed.length === 0 ? "nothing" : result.removed.join(", ")));
    if (!result.previousFound && (result.leftOnForge ?? 0) > 0) {
      blocks.push(out.callout("note", "rt found no earlier key on this Mac, so it removed nothing. Keys rt added before are still on your forge account."));
      blocks.push(out.callout("next", ["To remove every key rt added, run ", out.cmd(`rt team keys reset --all${org}`)]));
    }
  }
  return blocks;
}

export function keysStatusBlocks(status: KeysStatus, org = ""): Block[] {
  const registered = status.registered === null ? "couldn't check" : status.registered ? "yes" : "no";
  const fingerprint = status.unreadable ? "can't be read" : (status.fingerprint ?? "none yet");
  const blocks: Block[] = [out.kv("fingerprint", fingerprint), out.kv("on your forge account", registered), out.kv("your role", ROLE_WORDS[status.role])];
  if (status.unreadable) blocks.push(out.callout("next", out.cmd(`rt team keys reset${org}`)));
  else if ((status.fingerprint === null || status.registered === false) && signsAs(status.role)) blocks.push(out.callout("next", out.cmd(`rt team keys register${org}`)));
  return blocks;
}

const REFUSALS = new Set(["keys-not-a-signer"]);

function exitKeysError(err: unknown, json: boolean, deps: KeysDeps): never {
  if (!(err instanceof UserActionableError)) throw err;
  if (err.code === "usage" && !json && err.next) {
    out.fail(usageFailure(err.message, err.next));
    process.exit(2);
  }
  if (json || !REFUSALS.has(err.code)) exitUserError(err, json, deps.print);
  out.note(out.line("refused", err.message));
  process.exit(2);
}

export async function teamKeysRegister(args: string[], _ctx: CommandContext = {}, deps: KeysDeps = realKeysDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  let ctx: KeysContext | null = null;
  try {
    ctx = await keysContext(deps, args, "register");
    const result = await registerKey(ctx, deps);
    if (json) return deps.print(JSON.stringify(envelope({ fingerprint: result.fingerprint, registered: result.registered, removed: result.removed, added: result.added })));
    out.print(...keysBlocks("register", result, orgFlag(ctx)));
  } catch (err) {
    exitKeysError(withOrg(err, ctx), json, deps);
  }
}

export async function teamKeysReset(args: string[], _ctx: CommandContext = {}, deps: KeysDeps = realKeysDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  let ctx: KeysContext | null = null;
  try {
    ctx = await keysContext(deps, args, "reset");
    const result = await resetKeys(ctx, deps, args.includes("--all"));
    if (json) return deps.print(JSON.stringify(envelope({ fingerprint: result.fingerprint, registered: result.registered, removed: result.removed, added: result.added, leftOnForge: result.leftOnForge ?? 0, revoked: result.revoked === true })));
    out.print(...keysBlocks("reset", result, orgFlag(ctx)));
  } catch (err) {
    exitKeysError(withOrg(err, ctx), json, deps);
  }
}

export async function teamKeysStatus(args: string[], _ctx: CommandContext = {}, deps: KeysDeps = realKeysDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  let ctx: KeysContext | null = null;
  try {
    ctx = await keysContext(deps, args, "status");
    const status = await keysStatus(ctx, deps);
    if (json) return deps.print(JSON.stringify(envelope({ ...status })));
    out.print(...keysStatusBlocks(status, orgFlag(ctx)));
  } catch (err) {
    exitKeysError(withOrg(err, ctx), json, deps);
  }
}
