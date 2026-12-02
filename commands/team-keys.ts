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
 */

import { hostname as osHostname } from "os";
import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { exitUserError, UserActionableError } from "../lib/errors.ts";
import { orgDirUnder, orgsDirUnder } from "../lib/rt-paths.ts";
import { envelope } from "../lib/setup/contract.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { parseOriginUrl } from "../lib/setup/team-settings.ts";
import { forgeTokenLookupReal, tokenOrNull } from "../lib/team/forge-token.ts";
import { roleFor } from "../lib/team/roles.ts";
import { addOwnSigningKey, forgeRefOf, listOwnSigningKeys, listSigningKeys, normalizeKey, removeOwnSigningKey, type ForgeRef } from "../lib/team/signing/forge-keys.ts";
import { createRealSigningKeySeam, ensureSigningKey, readSigningKey, replaceSigningKey, SigningKeyMintError, SigningKeyUnreadableError, type SigningKeySeam } from "../lib/team/signing/keychain-key.ts";
import { orgStoreFile } from "../lib/team/org-store.ts";
import { fingerprintOf } from "../lib/team/signing/plan1-interim.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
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
}

export function realKeysDeps(): KeysDeps {
  return {
    probes: createRealProbes(),
    keychain: createRealSigningKeySeam(),
    print: (s) => out.payload(`${s}\n`),
    hostname: osHostname,
    forgeToken: async (p, remote) => tokenOrNull(await forgeTokenLookupReal(p, remote)),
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
function pickOrg(p: Probes, args: string[], verb: Verb): string {
  const i = args.indexOf("--team");
  if (i >= 0) {
    const named = args[i + 1];
    if (!named || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: USAGE[verb] });
    return named;
  }
  const orgs = p.readDir(orgsDirUnder(p.home)).filter((name) => p.exists(orgStoreFile(p.home, name)));
  if (orgs.length === 0) throw new UserActionableError("no-team", "This Mac has no team yet", {}, { next: "rt team create" });
  if (orgs.length > 1) throw new UserActionableError("ambiguous-team", `This Mac has more than one team: ${orgs.join(", ")}`, {}, { next: `rt team keys ${verb} --team <slug>` });
  return orgs[0]!;
}

/** The forge key title: `mattstack <this Mac's name>`, `.local` dropped. */
export function keyTitle(hostname: string): string {
  return `${RT_TITLE}${hostname.replace(/\.local$/i, "")}`;
}

export async function keysContext(deps: KeysDeps, args: string[], verb: Verb = "status"): Promise<KeysContext> {
  const p = deps.probes;
  const slug = pickOrg(p, args, verb);
  const base = { slug, username: readTeamLocal(p, slug).forgeUsername ?? null, role: roleFor(p, slug) };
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

const unreachable = (next: string) =>
  new UserActionableError("keys-forge-unreachable", "rt couldn't reach your forge account to check its signing keys", {}, { why: "The forge did not answer, or this Mac's token can't read your signing keys.", next });

async function addKey(ref: ForgeRef, deps: KeysDeps, publicKey: string, whereThingsStand?: string): Promise<void> {
  const added = await addOwnSigningKey(deps.probes, ref, keyTitle(deps.hostname()), publicKey);
  if (!("refused" in added)) return;
  const why = whereThingsStand ? `${added.refused}. ${whereThingsStand}` : added.refused;
  if (added.transient) throw new UserActionableError("keys-forge-unreachable", "rt couldn't reach your forge account to add this Mac's signing key", {}, { why, next: "rt team keys register" });
  throw new UserActionableError("keys-forge-refused", "Your forge account didn't take this Mac's signing key", {}, { why, next: "rt team keys register" });
}

export async function registerKey(ctx: KeysContext, deps: KeysDeps): Promise<KeysResult> {
  const { username, ref } = requireSigner(ctx);
  const { publicKey, minted } = await fromKeychain("register", () => ensureSigningKey(deps.keychain));
  const listed = await listSigningKeys(deps.probes, ref, username);
  if (listed === "unknown") throw unreachable("rt team keys register");
  const added = !listed.includes(normalizeKey(publicKey));
  if (added) await addKey(ref, deps, publicKey);
  return { fingerprint: await deps.fingerprint(publicKey), registered: true, removed: [], minted, added };
}

/**
 * Reads the forge's key list before the keychain changes, so a forge that
 * cannot be reached leaves this Mac's key as it was. Then: new key in the
 * keychain, old keys off the account, new key on it. A step that fails after
 * the keychain changed says where things stand; a key the forge would not
 * remove is named by fingerprint with the forge's page to remove it by hand,
 * since a second reset can no longer find it.
 */
export async function resetKeys(ctx: KeysContext, deps: KeysDeps, all: boolean): Promise<KeysResult> {
  const { ref } = requireSigner(ctx);
  const own = await listOwnSigningKeys(deps.probes, ref);
  if (own === "unknown") throw unreachable(all ? "rt team keys reset --all" : "rt team keys reset");
  const { publicKey, previous } = await fromKeychain("reset", () => replaceSigningKey(deps.keychain));
  const previousKey = previous === null ? null : normalizeKey(previous);
  const ours = own.filter((key) => key.title.startsWith(RT_TITLE));
  const targets = all ? ours : ours.filter((key) => key.key === previousKey);

  const removed: string[] = [];
  const failed: string[] = [];
  for (const key of targets) {
    const fingerprint = await deps.fingerprint(key.key);
    if (await removeOwnSigningKey(deps.probes, ref, key.id)) removed.push(fingerprint);
    else failed.push(fingerprint);
  }
  const stand = [
    "This Mac's keychain already holds the new key",
    removed.length > 0 ? `the old key is off your forge account (${removed.join(", ")})` : null,
    failed.length > 0 ? `rt couldn't remove ${failed.join(", ")}; remove it by hand at ${keysPage(ref)}` : null,
  ].filter((part): part is string => part !== null).join(", and ");
  await addKey(ref, deps, publicKey, `${stand}.`);
  const fingerprint = await deps.fingerprint(publicKey);
  if (failed.length > 0) {
    throw new UserActionableError("keys-remove-failed", `This Mac's new signing key is on your forge account, but rt couldn't remove the old one (${failed.join(", ")})`, { newFingerprint: fingerprint, stuck: failed, keysPage: keysPage(ref) }, {
      why: `The forge refused the removal or did not answer. Remove it by hand at ${keysPage(ref)}; it has the same title as the new key, so match the fingerprint.`,
    });
  }
  const removedIds = new Set(targets.map((key) => key.id));
  return {
    fingerprint,
    registered: true,
    removed,
    minted: true,
    added: true,
    leftOnForge: ours.filter((key) => !removedIds.has(key.id)).length,
    previousFound: previous !== null,
  };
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
  const fingerprint = await deps.fingerprint(read.publicKey);
  if (!ctx.username || !ctx.ref) return { fingerprint, registered: null, unreadable: false, ...none };
  const listed = await listSigningKeys(deps.probes, ctx.ref, ctx.username);
  return { fingerprint, registered: listed === "unknown" ? null : listed.includes(normalizeKey(read.publicKey)), unreadable: false, ...none };
}

const ROLE_WORDS: Record<OrgRole["kind"], string> = { "org-owner": "org owner", admin: "admin", owner: "team owner", member: "member", unknown: "not known yet" };

export function keysBlocks(verb: "register" | "reset", result: KeysResult): Block[] {
  const blocks: Block[] = [
    out.line("done", verb === "register" ? "This Mac's signing key is on your forge account" : "This Mac has a new signing key on your forge account", result.added ? "added just now" : "already there"),
    out.kv("fingerprint", result.fingerprint),
  ];
  if (verb === "reset") {
    blocks.push(out.kv("removed", result.removed.length === 0 ? "nothing" : result.removed.join(", ")));
    if (!result.previousFound && (result.leftOnForge ?? 0) > 0) {
      blocks.push(out.callout("note", "rt found no earlier key on this Mac, so it removed nothing. Keys rt added before are still on your forge account."));
      blocks.push(out.callout("next", ["To remove every key rt added, run ", out.cmd("rt team keys reset --all")]));
    }
  }
  return blocks;
}

export function keysStatusBlocks(status: KeysStatus): Block[] {
  const registered = status.registered === null ? "couldn't check" : status.registered ? "yes" : "no";
  const fingerprint = status.unreadable ? "can't be read" : (status.fingerprint ?? "none yet");
  const blocks: Block[] = [out.kv("fingerprint", fingerprint), out.kv("on your forge account", registered), out.kv("your role", ROLE_WORDS[status.role])];
  if (status.unreadable) blocks.push(out.callout("next", out.cmd("rt team keys reset")));
  else if (status.fingerprint === null && signsAs(status.role)) blocks.push(out.callout("next", out.cmd("rt team keys register")));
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
  try {
    const result = await registerKey(await keysContext(deps, args, "register"), deps);
    if (json) return deps.print(JSON.stringify(envelope({ fingerprint: result.fingerprint, registered: result.registered, removed: result.removed })));
    out.print(...keysBlocks("register", result));
  } catch (err) {
    exitKeysError(err, json, deps);
  }
}

export async function teamKeysReset(args: string[], _ctx: CommandContext = {}, deps: KeysDeps = realKeysDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  try {
    const result = await resetKeys(await keysContext(deps, args, "reset"), deps, args.includes("--all"));
    if (json) return deps.print(JSON.stringify(envelope({ fingerprint: result.fingerprint, registered: result.registered, removed: result.removed })));
    out.print(...keysBlocks("reset", result));
  } catch (err) {
    exitKeysError(err, json, deps);
  }
}

export async function teamKeysStatus(args: string[], _ctx: CommandContext = {}, deps: KeysDeps = realKeysDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  try {
    const status = await keysStatus(await keysContext(deps, args, "status"), deps);
    if (json) return deps.print(JSON.stringify(envelope({ ...status })));
    out.print(...keysStatusBlocks(status));
  } catch (err) {
    exitKeysError(err, json, deps);
  }
}
