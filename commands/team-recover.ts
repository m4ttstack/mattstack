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
import { checkedOutBranch } from "../lib/team/org-branch.ts";
import { recoverOrg } from "../lib/team/recover.ts";
import { orgIdentityOf } from "../lib/team/signing/anchor.ts";
import { forgeRefOf } from "../lib/team/signing/forge-call.ts";
import { gitAt, type Git } from "../lib/team/signing/git.ts";
import { createRealSigningKeySeam, keychainSigner } from "../lib/team/signing/keychain-key.ts";
import { realLiveChecks } from "../lib/team/signing/live-checks.ts";
import type { Signer } from "../lib/team/signing/sshsig.ts";
import { FORGE_HANDLE_RE, type LiveChecks, type OrgIdentity } from "../lib/team/signing/types.ts";
import { readTeamLocal } from "../lib/team/team-local.ts";
import * as out from "../lib/ui/out.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { gatedToken } from "./team-keys.ts";

export interface RecoverDeps {
  probes: Probes;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  identity: (p: Probes, slug: string) => OrgIdentity | null;
  live: (p: Probes, slug: string, branch: string, git: Git) => Promise<LiveChecks>;
  signer: (username: string) => Promise<Signer>;
  push?: (dir: string, branch: string) => Promise<void>;
}

function originOf(p: Probes, slug: string): string | null {
  const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
  return config === null ? null : parseOriginUrl(config);
}

export function realRecoverDeps(): RecoverDeps {
  return {
    probes: createRealProbes(),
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
  };
}

export const RECOVER_USAGE = "rt team recover --owners <username>[,<username>] [--team <org>] [--json]";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function pickOrg(p: Probes, args: string[]): string {
  const named = flag(args, "--team");
  if (named !== undefined) {
    if (named === "" || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: RECOVER_USAGE });
    return named;
  }
  const orgs = discoverOrgs(p);
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) throw new UserActionableError("org-not-on-this-mac", "This Mac has no copy of an org", {}, { why: "Clone the org's repo under ~/.mattstack/orgs first." });
  throw new UserActionableError("usage", "This Mac has more than one org; say which one", {}, { next: RECOVER_USAGE });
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
  const result = await recoverOrg({ git, dir, org: slug, branch, identity, caller, owners, live: await deps.live(p, slug, branch, git), signer: await deps.signer(caller), ...(deps.push === undefined ? {} : { push: deps.push }) });
  const teamOwners = Object.fromEntries(Object.entries(result.teams).map(([team, t]) => [team, t.owners]));
  if (json) {
    deps.print(JSON.stringify({ ok: true, commit: result.commit, owners, teamOwners }));
    return;
  }
  out.print(
    out.line("done", `Recovered ${slug} for ${owners.join(", ")}`, `Signed and published in ${result.commit.slice(0, 12)}`),
    ...(Object.keys(teamOwners).length > 0 ? [out.section("Team owners kept from the org's signed state", undefined, ...Object.entries(teamOwners).map(([team, list]) => out.kv(team, list.length === 0 ? "none" : list.join(", "))))] : []),
    out.callout("next", ["Re-anchor each member: ", out.cmd("rt team anchor issue <username>")]),
  );
}
