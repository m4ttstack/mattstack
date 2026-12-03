/**
 * rt team recover --owners <u1,u2> [--team <org>] [--json]: a forge repo admin re-roots an org whose owners and admins
 * have all gone (lib/team/recover.ts). It runs from a clone with no trust record, and writes this Mac's own record.
 */

import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { UserActionableError } from "../lib/errors.ts";
import { orgDirUnder } from "../lib/rt-paths.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { discoverOrgs, parseOriginUrl, readUserIntegrationOverrides } from "../lib/setup/team-settings.ts";
import { forgeTokenLookupReal } from "../lib/team/forge-token.ts";
import { gitWithRtCredential } from "../lib/team/git-credential.ts";
import { withoutUrls } from "../lib/team/redact.ts";
import { childEnv, runCapture } from "../lib/subprocess.ts";
import { checkedOutBranch } from "../lib/team/org-branch.ts";
import { pinnedRootAnchor, recoverOrg, type RecoverReview, type RootAnchor } from "../lib/team/recover.ts";
import { readRootPin } from "../lib/team/signing/root-pin.ts";
import { orgIdentityOf } from "../lib/team/signing/anchor.ts";
import { forgeRefOf } from "../lib/team/signing/forge-call.ts";
import { gitAt, type Git } from "../lib/team/signing/git.ts";
import { createRealSigningKeySeam, keychainSigner } from "../lib/team/signing/keychain-key.ts";
import { realLiveChecks } from "../lib/team/signing/live-checks.ts";
import type { Signer } from "../lib/team/signing/sshsig.ts";
import { FORGE_HANDLE_RE, type LiveChecks, type OrgIdentity } from "../lib/team/signing/types.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import * as out from "../lib/ui/out.ts";
import type { Block } from "../lib/ui/protocol.ts";
import { confirm as confirmPrompt } from "../lib/ui/prompts.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { gatedToken } from "./team-keys.ts";

export interface RecoverDeps {
  probes: Probes;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  identity: (p: Probes, slug: string) => OrgIdentity | null;
  live: (p: Probes, slug: string, branch: string, git: Git) => Promise<LiveChecks>;
  signer: (username: string) => Promise<Signer>;
  push?: (dir: string, branch: string, commit: string) => Promise<void>;
  /** The push for one org's clone, used when `push` is not given. */
  pushFor?: (slug: string) => (dir: string, branch: string, commit: string) => Promise<void>;
  /** Reads origin's tip for one org's clone after a push that reported an error. */
  originTipFor?: (slug: string) => (dir: string, branch: string) => Promise<string | null>;
  isTTY: () => boolean;
  /** Asks a yes or no question at the terminal. */
  confirm: (question: string) => Promise<boolean>;
  /** With no trust record on this Mac: vouches for the org's first signed state, which the recovery walks from. */
  anchorRoot?: RootAnchor;
  /** The anchor for one org's clone, used when `anchorRoot` is not given: the root pinned on its forge. */
  anchorRootFor?: (p: Probes, slug: string) => RootAnchor;
}

function originOf(p: Probes, slug: string): string | null {
  const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  return config === null ? null : parseOriginUrl(config);
}

/** Pushes with rt's forge token for origin's host, as every other org push does, so a Mac whose git holds no credential still publishes. */
async function pushWithRtCredential(p: Probes, slug: string, dir: string, branch: string, commit: string): Promise<void> {
  const remote = originOf(p, slug);
  const token = remote === null ? null : gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost);
  const push = gitWithRtCredential(["-C", dir, "push", "-q", "origin", `${commit}:refs/heads/${branch}`], token !== null, { ...childEnv(), GIT_TERMINAL_PROMPT: "0" }, { remote });
  const r = await runCapture(push.argv as [string, ...string[]], { env: push.env, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(withoutUrls(r.stderr.trim()) || `git push failed (exit ${r.exitCode})`);
}

/** Origin's tip of `branch`, fetched with rt's forge token, as the push is. */
async function originTipWithRtCredential(p: Probes, slug: string, dir: string, branch: string): Promise<string | null> {
  const remote = originOf(p, slug);
  const token = remote === null ? null : gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost);
  const fetch = gitWithRtCredential(["-C", dir, "fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], token !== null, { ...childEnv(), GIT_TERMINAL_PROMPT: "0" }, { remote });
  if ((await runCapture(fetch.argv as [string, ...string[]], { env: fetch.env, stderr: "pipe" })).exitCode !== 0) return null;
  const tip = await runCapture(["git", "-C", dir, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`], { env: childEnv(), stderr: "pipe" });
  return tip.exitCode === 0 ? tip.stdout.trim() : null;
}

export function realRecoverDeps(): RecoverDeps {
  const probes = createRealProbes();
  return {
    probes,
    pushFor: (slug) => (dir, branch, commit) => pushWithRtCredential(probes, slug, dir, branch, commit),
    originTipFor: (slug) => (dir, branch) => originTipWithRtCredential(probes, slug, dir, branch),
    print: (s) => out.payload(`${s}\n`),
    identity: (p, slug) => {
      const remote = originOf(p, slug);
      return remote === null ? null : orgIdentityOf(remote);
    },
    live: async (p, slug, branch, git) => {
      const remote = originOf(p, slug);
      if (remote === null) throw new UserActionableError("recover-no-remote", "This Mac's org copy has no remote, so rt cannot check access on the forge");
      const ref = forgeRefOf(remote, gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost));
      if (ref === null) throw new UserActionableError("recover-no-forge", "rt cannot check access on this org's forge");
      return realLiveChecks(p, ref, branch, git);
    },
    signer: (username) => keychainSigner(createRealSigningKeySeam(), username),
    anchorRootFor: (p, slug) => pinnedRootAnchor(async () => {
      const remote = originOf(p, slug);
      const ref = remote === null ? null : forgeRefOf(remote, gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost));
      return ref === null ? { kind: "unreadable", why: "the org's copy names no GitHub or GitLab repo" } : readRootPin(p, ref);
    }),
    isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: (message) => confirmPrompt({ message }),
  };
}

export const RECOVER_USAGE = "rt team recover --owners <username>[,<username>] [--team <org>] [--yes] [--json]";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function pickOrg(p: Probes, args: string[]): string {
  const named = flag(args, "--team");
  if (args.includes("--team")) {
    // A bare --team names no org; it never falls back to the one this Mac has.
    if (named === undefined || named === "" || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: RECOVER_USAGE });
    return named;
  }
  const orgs = discoverOrgs(p);
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) throw new UserActionableError("org-not-on-this-mac", "This Mac has no copy of an org", {}, { why: "Clone the org's repo under ~/.mattstack/orgs first." });
  throw new UserActionableError("usage", "This Mac has more than one org; say which one", {}, { next: RECOVER_USAGE });
}

function teamOwnersOf(teams: RecoverReview["teams"]): Record<string, string[]> {
  return Object.fromEntries(Object.entries(teams).map(([team, t]) => [team, t.owners]));
}

function teamOwnersSection(teamOwners: Record<string, string[]>, title: string): Block[] {
  return Object.keys(teamOwners).length > 0 ? [out.section(title, undefined, ...Object.entries(teamOwners).map(([team, list]) => out.kv(team, list.length === 0 ? "none" : list.join(", "))))] : [];
}

function droppedKeysNote(dropped: string[]): Block[] {
  return dropped.length > 0 ? [out.callout("note", `Keys the forge no longer lists, left out: ${dropped.join(", ")}. They sign again once they run `, out.cmd("rt team keys register"))] : [];
}

export function reviewBlocks(slug: string, review: RecoverReview): Block[] {
  return [
    out.section(`Recovering ${slug}`, undefined, out.kv("New owners", review.owners.join(", ")), out.kv("Lost access, checked", review.priorRoleHolders.length === 0 ? "nobody held a role" : review.priorRoleHolders.join(", "))),
    ...teamOwnersSection(teamOwnersOf(review.teams), "Team owners it keeps, with the signing keys the forge lists"),
    ...droppedKeysNote(review.droppedKeys),
    out.callout("note", "Every member then discards their record and takes an anchor code from a new owner. Send each code through a channel they already trust."),
  ];
}

export async function teamRecover(args: string[], _ctx: CommandContext = {}, deps: RecoverDeps = realRecoverDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const raw = flag(args, "--owners");
  if (raw === undefined || raw.startsWith("--")) {
    out.fail(usageFailure("Who are the new org owners?", RECOVER_USAGE, "Name one or more forge usernames."));
    return;
  }
  const owners = [...new Set(raw.split(",").map((u) => u.trim()).filter((u) => u !== ""))];
  const bad = owners.find((u) => !FORGE_HANDLE_RE.test(u));
  if (owners.length === 0 || bad !== undefined) throw new UserActionableError("usage", bad === undefined ? "Name at least one new org owner" : `${JSON.stringify(bad)} is not a forge username`, {}, { next: RECOVER_USAGE });
  const p = deps.probes;
  const slug = pickOrg(p, args);
  const caller = readTeamLocal(p, slug).forgeUsername;
  if (caller === undefined) throw new UserActionableError("recover-no-username", "rt does not know your forge username on this Mac", {}, { next: "rt setup apply --only team.identity" });
  const dir = orgDirUnder(p.home, slug);
  const branch = await checkedOutBranch(p, dir);
  if (branch === null) throw new UserActionableError("org-detached", `Your copy of the ${slug} org has no branch checked out`);
  const identity = deps.identity(p, slug);
  if (identity === null) throw new UserActionableError("recover-no-forge", "rt signs org data only on a GitHub or GitLab repo");
  const git = gitAt(dir);
  const yes = args.includes("--yes");
  // Recovery re-roots the org for everyone, so a person reads what it checked and says yes, or passes --yes off a terminal.
  const confirm = async (review: RecoverReview): Promise<boolean> => {
    if (yes) return true;
    if (!deps.isTTY()) throw new UserActionableError("recover-needs-yes", "Recovering an org needs your confirmation", {}, { why: "Run it at a terminal to read what it checked, or pass --yes.", next: `${RECOVER_USAGE.replace(" [--yes] [--json]", "")} --yes` });
    out.print(...reviewBlocks(slug, review));
    return deps.confirm(`Make ${review.owners.join(", ")} the owners of ${slug}?`);
  };
  const result = await recoverOrg({ git, dir, org: slug, branch, identity, caller, owners, live: await deps.live(p, slug, branch, git), signer: await deps.signer(caller), confirm, ...(deps.push !== undefined ? { push: deps.push } : deps.pushFor !== undefined ? { push: deps.pushFor(slug) } : {}), ...(deps.originTipFor !== undefined ? { originTip: deps.originTipFor(slug) } : {}), ...(deps.anchorRoot !== undefined ? { anchorRoot: deps.anchorRoot } : deps.anchorRootFor !== undefined ? { anchorRoot: deps.anchorRootFor(p, slug) } : {}) });
  const teamOwners = teamOwnersOf(result.teams);
  if (json) {
    deps.print(JSON.stringify({ ok: true, commit: result.commit, owners, teamOwners }));
    return;
  }
  out.print(
    out.line("done", `Recovered ${slug} for ${owners.join(", ")}`, `Signed and published in ${result.commit.slice(0, 12)}`),
    ...teamOwnersSection(teamOwners, "Team owners kept from the org's signed state"),
    ...droppedKeysNote(result.droppedKeys),
    out.callout("next", ["Re-anchor each member: ", out.cmd("rt team anchor issue <username>")]),
  );
}
