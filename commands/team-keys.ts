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
import { orgDirUnder } from "../lib/rt-paths.ts";
import { listOrgs } from "../lib/settings/stores.ts";
import { envelope } from "../lib/setup/contract.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { parseOriginUrl } from "../lib/setup/team-settings.ts";
import { forgeTokenLookupReal, tokenOrNull } from "../lib/team/forge-token.ts";
import { roleFor } from "../lib/team/roles.ts";
import { addOwnSigningKey, forgeRefOf, listOwnSigningKeys, listSigningKeys, normalizeKey, removeOwnSigningKey, type ForgeRef } from "../lib/team/signing/forge-keys.ts";
import { createRealSigningKeySeam, ensureSigningKey, readSigningKey, replaceSigningKey, type SigningKeySeam } from "../lib/team/signing/keychain-key.ts";
import { fingerprintOf } from "../lib/team/signing/plan1-interim.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import type { Block } from "../lib/ui/protocol.ts";
import * as out from "../lib/ui/out.ts";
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
  ref: ForgeRef;
}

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
}

const RT_TITLE = "mattstack ";

const isSigner = (role: OrgRole) => role.kind === "org-owner" || role.kind === "admin" || role.kind === "owner";

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** The forge key title: `mattstack <this Mac's name>`, `.local` dropped. */
export function keyTitle(hostname: string): string {
  return `${RT_TITLE}${hostname.replace(/\.local$/i, "")}`;
}

export async function keysContext(deps: KeysDeps, args: string[]): Promise<KeysContext> {
  let slug = flagValue(args, "--team");
  if (!slug) {
    const orgs = listOrgs();
    if (orgs.length === 0) throw new UserActionableError("no-team", "This Mac has no team yet", {}, { next: "rt team create" });
    if (orgs.length > 1) throw new UserActionableError("ambiguous-team", `This Mac has more than one team: ${orgs.join(", ")}`, {}, { next: "rt team keys status --team <slug>" });
    slug = orgs[0]!;
  }
  const p = deps.probes;
  const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  const remote = config === null ? null : parseOriginUrl(config);
  if (!remote) throw new UserActionableError("keys-no-remote", "This Mac's copy of the org has no forge to put a key on", {}, { next: "rt team status" });
  const ref = forgeRefOf(remote, await deps.forgeToken(p, remote));
  if (!ref) throw new UserActionableError("keys-unknown-forge", "rt can't tell which forge the org repo is on, so it can't add a signing key there");
  return { slug, username: readTeamLocal(p, slug).forgeUsername ?? null, role: roleFor(p, slug), ref };
}

function requireSigner(ctx: KeysContext): string {
  if (!isSigner(ctx.role) || !ctx.username) {
    throw new UserActionableError("keys-not-a-signer", "Only owners and admins sign the org's data, so this Mac needs no signing key");
  }
  return ctx.username;
}

const unreachable = (next: string) =>
  new UserActionableError("keys-forge-unreachable", "rt couldn't reach your forge account to check its signing keys", {}, { why: "The forge did not answer, or this Mac's token can't read your signing keys.", next });

async function addKey(ctx: KeysContext, deps: KeysDeps, publicKey: string, next: string): Promise<void> {
  const added = await addOwnSigningKey(deps.probes, ctx.ref, keyTitle(deps.hostname()), publicKey);
  if ("refused" in added) {
    throw new UserActionableError("keys-forge-refused", "Your forge account didn't take this Mac's signing key", {}, { why: added.refused, next });
  }
}

export async function registerKey(ctx: KeysContext, deps: KeysDeps): Promise<KeysResult> {
  const username = requireSigner(ctx);
  const { publicKey, minted } = await ensureSigningKey(deps.keychain);
  const listed = await listSigningKeys(deps.probes, ctx.ref, username);
  if (listed === "unknown") throw unreachable("rt team keys register");
  const added = !listed.includes(normalizeKey(publicKey));
  if (added) await addKey(ctx, deps, publicKey, "rt team keys register");
  return { fingerprint: await deps.fingerprint(publicKey), registered: true, removed: [], minted, added };
}

/**
 * Reads the forge's key list before the keychain changes, so a forge that
 * cannot be reached leaves this Mac's key as it was. A key that cannot be
 * removed stops the run after the new key is on the account, naming the
 * keys left behind.
 */
export async function resetKeys(ctx: KeysContext, deps: KeysDeps, all: boolean): Promise<KeysResult> {
  requireSigner(ctx);
  const own = await listOwnSigningKeys(deps.probes, ctx.ref);
  if (own === "unknown") throw unreachable(all ? "rt team keys reset --all" : "rt team keys reset");
  const { publicKey, previous } = await replaceSigningKey(deps.keychain);
  const previousKey = previous === null ? null : normalizeKey(previous);
  const ours = own.filter((key) => key.title.startsWith(RT_TITLE));
  const targets = all ? ours : ours.filter((key) => key.key === previousKey);

  const removed: string[] = [];
  const failed: string[] = [];
  for (const key of targets) {
    if (await removeOwnSigningKey(deps.probes, ctx.ref, key.id)) removed.push(await deps.fingerprint(key.key));
    else failed.push(key.title);
  }
  await addKey(ctx, deps, publicKey, "rt team keys register");
  if (failed.length > 0) {
    throw new UserActionableError("keys-remove-failed", `This Mac has a new signing key, but rt couldn't remove ${failed.join(", ")} from your forge account`, {}, {
      why: "The forge refused the removal or did not answer.",
      next: "rt team keys reset --all",
    });
  }
  const removedIds = new Set(targets.map((key) => key.id));
  return {
    fingerprint: await deps.fingerprint(publicKey),
    registered: true,
    removed,
    minted: true,
    added: true,
    leftOnForge: ours.filter((key) => !removedIds.has(key.id)).length,
    previousFound: previous !== null,
  };
}

export async function keysStatus(ctx: KeysContext, deps: KeysDeps): Promise<KeysStatus> {
  const read = await readSigningKey(deps.keychain);
  if ("absent" in read) return { fingerprint: null, registered: false, removed: [], role: ctx.role.kind };
  const fingerprint = await deps.fingerprint(read.publicKey);
  if (!ctx.username) return { fingerprint, registered: null, removed: [], role: ctx.role.kind };
  const listed = await listSigningKeys(deps.probes, ctx.ref, ctx.username);
  return { fingerprint, registered: listed === "unknown" ? null : listed.includes(normalizeKey(read.publicKey)), removed: [], role: ctx.role.kind };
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
  const blocks: Block[] = [out.kv("fingerprint", status.fingerprint ?? "none yet"), out.kv("on your forge account", registered), out.kv("your role", ROLE_WORDS[status.role])];
  if (status.fingerprint === null && (status.role === "org-owner" || status.role === "admin" || status.role === "owner")) {
    blocks.push(out.callout("next", out.cmd("rt team keys register")));
  }
  return blocks;
}

const REFUSALS = new Set(["keys-not-a-signer"]);

function exitKeysError(err: unknown, json: boolean, deps: KeysDeps): never {
  if (!(err instanceof UserActionableError)) throw err;
  if (json || !REFUSALS.has(err.code)) exitUserError(err, json, deps.print);
  out.note(out.line("refused", err.message));
  process.exit(2);
}

export async function teamKeysRegister(args: string[], _ctx: CommandContext = {}, deps: KeysDeps = realKeysDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  try {
    const result = await registerKey(await keysContext(deps, args), deps);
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
    const result = await resetKeys(await keysContext(deps, args), deps, args.includes("--all"));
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
    const status = await keysStatus(await keysContext(deps, args), deps);
    if (json) return deps.print(JSON.stringify(envelope({ ...status })));
    out.print(...keysStatusBlocks(status));
  } catch (err) {
    exitKeysError(err, json, deps);
  }
}
