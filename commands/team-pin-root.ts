/**
 * rt team pin-root [--team <org>] [--json]: someone who can write the pin (a repo admin; on GitLab a group Owner) pins the org's first signed commit on the forge
 * (lib/team/pin-root.ts), so a recovery from a Mac with no trust record can check the history from it.
 */

import { join } from "path";
import type { CommandContext } from "../lib/command-tree.ts";
import { UserActionableError } from "../lib/errors.ts";
import { orgDirUnder } from "../lib/rt-paths.ts";
import { createRealProbes, type Probes } from "../lib/setup/probes.ts";
import { discoverOrgs, parseOriginUrl, readUserIntegrationOverrides } from "../lib/setup/team-settings.ts";
import { forgeTokenLookupReal } from "../lib/team/forge-token.ts";
import { pinAcceptedRoot, type PinRoot } from "../lib/team/pin-root.ts";
import { forgeRefOf } from "../lib/team/signing/forge-call.ts";
import { PIN_WRITERS, writeRootPin } from "../lib/team/signing/root-pin.ts";
import * as out from "../lib/ui/out.ts";
import { gatedToken } from "./team-keys.ts";

export interface PinRootDeps {
  probes: Probes;
  /** The --json envelope line only; human text goes through lib/ui/out.ts. */
  print: (s: string) => void;
  /** The pin write for one org's forge, or null when its origin is not a GitHub or GitLab repo rt can reach. */
  pinFor: (p: Probes, slug: string) => PinRoot | null | Promise<PinRoot | null>;
}

export function realPinRootDeps(): PinRootDeps {
  const probes = createRealProbes();
  return {
    probes,
    print: (s) => out.payload(`${s}\n`),
    pinFor: async (p, slug) => {
      const config = p.readFile(join(orgDirUnder(p.home, slug), ".git", "config"));
      const remote = config === null ? null : parseOriginUrl(config);
      if (remote === null) return null;
      const ref = forgeRefOf(remote, gatedToken(await forgeTokenLookupReal(p, remote), remote, readUserIntegrationOverrides().forgeHost));
      return ref === null ? null : (commit) => writeRootPin(p, ref, commit);
    },
  };
}

export const PIN_ROOT_USAGE = "rt team pin-root [--team <org>] [--json]";

function pickOrg(p: Probes, args: string[]): string {
  const i = args.indexOf("--team");
  if (i >= 0) {
    const named = args[i + 1];
    // A bare --team names no org; it never falls back to the one this Mac has.
    if (named === undefined || named === "" || named.startsWith("--")) throw new UserActionableError("usage", "Name the org after --team", {}, { next: PIN_ROOT_USAGE });
    return named;
  }
  const orgs = discoverOrgs(p);
  if (orgs.length === 1) return orgs[0]!;
  if (orgs.length === 0) throw new UserActionableError("org-not-on-this-mac", "This Mac has no copy of an org", {}, { next: "rt team join" });
  throw new UserActionableError("usage", "This Mac has more than one org; say which one", {}, { next: PIN_ROOT_USAGE });
}

export async function teamPinRoot(args: string[], _ctx: CommandContext = {}, deps: PinRootDeps = realPinRootDeps()): Promise<void> {
  const json = args.includes("--json");
  if (json) out.payloadOnStdout();
  const p = deps.probes;
  const slug = pickOrg(p, args);
  const pin = await deps.pinFor(p, slug);
  if (pin === null) throw new UserActionableError("pin-root-no-forge", "rt can't reach this org's forge", {}, { why: "The org's copy names no GitHub or GitLab repo that rt holds a token for." });
  const pinned = await pinAcceptedRoot(orgDirUnder(p.home, slug), pin);
  if (pinned.unsupported !== undefined) {
    throw new UserActionableError("pin-root-unsupported", `rt keeps no pin on this org's forge: ${pinned.unsupported}`, {}, { why: "A recovery of this org needs a Mac that trusts the org's signed data. On GitLab, moving the project into a group lets an Owner of the group pin it." });
  }
  if (pinned.refused !== undefined) {
    throw new UserActionableError("pin-root-refused", `The forge refused the pin: ${pinned.refused}`, {}, { why: `Only someone who can write it can pin it: ${PIN_WRITERS}.` });
  }
  if (json) {
    deps.print(JSON.stringify({ ok: true, root: pinned.root }));
    return;
  }
  out.print(out.line("done", `Pinned ${pinned.root.slice(0, 12)} as the ${slug} org's first signed commit`, "A recovery from a Mac with no trust record now checks the history from it"));
}
