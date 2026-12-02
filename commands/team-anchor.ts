/**
 * rt team anchor issue <username> | accept: hand a Mac the org's starting trust.
 *
 *   rt team anchor issue <username> [--team <org>] [--json]
 *   rt team anchor accept [--team <org>]
 *
 * Issue seals what this Mac trusts, and who it is for, into a one-time code on the invite relay,
 * the same fresh-key code an invite uses, since a reinstalled Mac may no
 * longer hold the roster age key sealed text needs. Accept changes what a Mac
 * trusts, so it reads the code at a terminal (never an argument, never
 * stdin JSON) and asks a person before it trusts anything; no flag skips a
 * question. Neither verb is on the agent roster (lib/mcp's no-anchor-verbs).
 */

import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { UserActionableError } from "../lib/errors.ts";
import { promptSecret } from "../lib/prompt-secret.ts";
import { orgDirUnder } from "../lib/rt-paths.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { discoverOrgs, parseOriginUrl, readUserIntegrationOverrides } from "../lib/setup/team-settings.ts";
import { forgeTokenLookupReal } from "../lib/team/forge-token.ts";
import { decodeCode, encodeCode, extractInviteCode, generateId, generateKey, openAnchor, sealAnchor } from "../lib/team/invite-crypto.ts";
import { createRelayClient, type RelayClient } from "../lib/team/relay-client.ts";
import { rolesFor, roleFor } from "../lib/team/roles.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import { acceptAnchor, anchorFrom, orgIdentityOf, readableTrustRecord, type Anchor } from "../lib/team/signing/anchor.ts";
import { forgeRefOf } from "../lib/team/signing/forge-call.ts";
import { gitAt, type Git } from "../lib/team/signing/git.ts";
import { realLiveChecks } from "../lib/team/signing/live-checks.ts";
import { loadTrustRecord } from "../lib/team/signing/trust-store.ts";
import { FORGE_HANDLE_RE, type LiveChecks, type OrgIdentity, type ScopeId } from "../lib/team/signing/types.ts";
import type { Block } from "../lib/ui/protocol.ts";
import * as out from "../lib/ui/out.ts";
import { confirm as confirmPrompt } from "../lib/ui/prompts.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { sameUser } from "../packages/rt-client/src/settings/active-team.ts";
import { isOrgAdmin } from "../packages/rt-client/src/settings/org-roles.ts";
import { switchboardUrl } from "../packages/rt-client/src/switchboard.ts";
import { trustRecordBranchOf } from "../packages/rt-client/src/settings/trust-serve.ts";
import { gatedToken } from "./team-keys.ts";

export interface AnchorDeps {
  probes: Probes;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  relay: RelayClient;
  /** Accept reads its code and its answers from a person, so it runs only with a terminal on both ends. */
  isTTY: () => boolean;
  readCode: () => Promise<string>;
  confirm: (message: string) => Promise<boolean>;
  /** The org identity this Mac's clone names, from its origin; null when rt cannot tell. */
  identity: (p: Probes, slug: string) => OrgIdentity | null;
  live: (p: Probes, slug: string, branch: string, git: Git) => LiveChecks | Promise<LiveChecks>;
  now: () => Date;
}

/** An anchor code lives as long as an invite does. */
const ANCHOR_TTL_DAYS = 7;

function originOf(p: Probes, slug: string): string | null {
  const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  return config === null ? null : parseOriginUrl(config);
}

export function realAnchorDeps(): AnchorDeps {
  const probes = createRealProbes();
  return {
    probes,
    print: (s) => out.payload(`${s}\n`),
    relay: createRelayClient(probes.fetch, switchboardUrl(probes.env)),
    isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    readCode: async () => {
      const raw = await promptSecret("Anchor code");
      return extractInviteCode(raw) ?? raw;
    },
    confirm: (message) => confirmPrompt({ message }),
    identity: (p, slug) => {
      const remote = originOf(p, slug);
      return remote === null ? null : orgIdentityOf(remote);
    },
    live: async (p, slug, branch, git) => {
      const remote = originOf(p, slug);
      if (remote === null) throw new UserActionableError("anchor-no-remote", "This Mac's org copy has no remote, so rt cannot check the org's signatures");
      const token = gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost);
      const ref = forgeRefOf(remote, token);
      if (ref === null) throw new UserActionableError("anchor-no-forge", "rt cannot check signatures on this org's forge");
      return realLiveChecks(p, ref, branch, git);
    },
    now: () => new Date(),
  };
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** The org named by `--team`, else this Mac's only org. */
function pickOrg(p: Probes, args: string[], usage: string): string {
  const named = flag(args, "--team");
  if (named !== undefined) {
    if (named === "" || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: usage });
    return named;
  }
  const orgs = discoverOrgs(p);
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) throw new UserActionableError("org-not-on-this-mac", "This Mac has no org clone", {}, { next: "rt team join" });
  throw new UserActionableError("usage", "This Mac has more than one org; say which one", {}, { next: usage });
}

function positionals(args: string[]): string[] {
  const outArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--team") i++;
    else if (!args[i]!.startsWith("--")) outArgs.push(args[i]!);
  }
  return outArgs;
}

const scopeWords = (scope: string): string => (scope === "org" ? "the org" : scope.slice("team:".length));

const ISSUE_USAGE = "rt team anchor issue <username> [--team <org>] [--json]";
const ACCEPT_USAGE = "rt team anchor accept [--team <org>]";

/** Seals what this Mac trusts into a one-time code for `username`; org owners and admins only. */
export async function teamAnchorIssue(args: string[], _ctx: CommandContext = {}, deps: AnchorDeps = realAnchorDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const [username] = positionals(args);
  if (username === undefined) {
    out.fail(usageFailure("Who is the anchor for?", ISSUE_USAGE, "Name the person whose Mac it anchors."));
    return;
  }
  if (!FORGE_HANDLE_RE.test(username)) throw new UserActionableError("usage", `${JSON.stringify(username)} is not a forge username`, {}, { next: ISSUE_USAGE });
  const p = deps.probes;
  const slug = pickOrg(p, args, ISSUE_USAGE);
  if (!isOrgAdmin(roleFor(p, slug))) {
    const admins = rolesFor(p, slug).admins;
    throw new UserActionableError("anchor-not-admin", "Only an org owner or admin can anchor a Mac", {}, {
      why: admins.length > 0 ? `Ask ${admins.join(", ")} to run it.` : "Ask an org owner to run it.",
    });
  }
  const branch = trustRecordBranchOf(slug, p.home);
  const record = branch === null ? null : readableTrustRecord(slug, branch, p.home);
  if (record === null) {
    throw new UserActionableError("anchor-not-anchored", "This Mac does not trust the org's signed data yet, so it has nothing to hand over", {}, {
      why: "Another org admin can anchor this Mac first.",
    });
  }
  const anchor: Anchor = { ...anchorFrom(record), for: username };
  const key = generateKey();
  const idHex = generateId();
  const expiresAt = new Date(deps.now().getTime() + ANCHOR_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const created = await deps.relay.create(await sealAnchor(anchor, key, idHex), expiresAt, idHex);
  if (created.id !== idHex) throw new UserActionableError("relay-id-mismatch", "rt could not make a safe anchor code", {}, { why: "The relay changed the code's id. Try again." });
  const code = encodeCode(idHex, key);
  if (json) {
    deps.print(JSON.stringify({ ok: true, code, username, expiresAt }));
    return;
  }
  out.print(
    out.copy(code, "anchor code"),
    out.callout("note", `Send it to ${username} through a channel you both already trust. It works once, for ${ANCHOR_TTL_DAYS} days.`),
    out.callout("next", ["They run ", out.cmd("rt team anchor accept")]),
  );
}

/** Reads an anchor code at the terminal and, once a person confirms, starts this Mac's trust from it. */
export async function teamAnchorAccept(args: string[], _ctx: CommandContext = {}, deps: AnchorDeps = realAnchorDeps()): Promise<void> {
  if (!deps.isTTY()) {
    throw new UserActionableError("anchor-needs-terminal", "Accepting an anchor needs a terminal", {}, {
      why: "It changes what this Mac trusts, so a person reads the code in and answers its questions.",
    });
  }
  const p = deps.probes;
  const slug = pickOrg(p, args, ACCEPT_USAGE);
  const { idHex, key } = decodeCode(await deps.readCode());
  const fetched = await deps.relay.fetch(idHex);
  if (fetched === "gone") throw new UserActionableError("anchor-code-gone", "That anchor code was used already or has expired", {}, { why: "Ask the admin who sent it for a fresh one." });
  const anchor = await openAnchor(fetched.ciphertext, key, idHex);
  const known = deps.identity(p, slug);
  const named = `${anchor.identity.host}/${anchor.identity.path}`;
  if (known !== null && (known.host !== anchor.identity.host || known.path !== anchor.identity.path)) {
    throw new UserActionableError("anchor-identity-mismatch", "This anchor is for a different org repo", {}, { why: `It names ${named}; this Mac's org is ${known.host}/${known.path}.` });
  }
  // Bound to the person it was issued for: a code passed to someone else anchors nothing.
  const me = readTeamLocal(p, slug).forgeUsername;
  if (anchor.for !== undefined && me !== undefined && !sameUser(me, anchor.for)) {
    throw new UserActionableError("anchor-for-someone-else", `This anchor code is for ${anchor.for}, not ${me}`, {}, { why: "Ask an org admin for a code issued to you." });
  }
  const shown: Block[] = [
    ...(anchor.for !== undefined ? [out.kv("for", anchor.for)] : []),
    out.kv("org repo", named),
    out.kv("branch", anchor.branch),
    out.kv("trusts", (Object.keys(anchor.scopes) as ScopeId[]).map(scopeWords).join(", ")),
  ];
  out.print(...shown);
  if (!(await deps.confirm(`Trust ${named} as this anchor says?`))) {
    out.note(out.line("refused", "Nothing changed: this Mac did not take the anchor"));
    return;
  }
  let exists: boolean;
  try {
    exists = loadTrustRecord(slug, anchor.branch) !== null;
  } catch {
    exists = true;
  }
  if (exists && !(await deps.confirm("Discard what this Mac trusts now and start from this anchor?"))) {
    out.note(out.line("refused", "Nothing changed: this Mac keeps what it trusts now"));
    return;
  }
  const git = gitAt(orgDirUnder(p.home, slug));
  const live = await deps.live(p, slug, anchor.branch, git);
  const record = await acceptAnchor({ org: slug, anchor, git, live, knownIdentity: known, discardRecord: exists });
  try {
    await deps.relay.redeem(idHex);
  } catch (err) {
    // The Mac is anchored either way; an unmarked code still expires, and accepting it again asks the discard question.
    out.note(out.line("needs-you", "rt could not mark the anchor code used, so it stays valid until it expires", err instanceof Error ? err.message : String(err)));
  }
  const held = Object.values(record.outcomes).filter((o) => o !== undefined && o.kind !== "accepted").length;
  out.print(
    out.line("done", `This Mac now trusts ${slug}'s data from the anchor`),
    ...(held > 0 ? [out.callout("next", ["Some of it is held; see why with ", out.cmd("rt setup status")])] : []),
  );
}
