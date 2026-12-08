import { UserActionableError } from "../errors.ts";
import type { Probes } from "../setup/probes.ts";
import { discoverOrgs } from "../setup/team-settings.ts";
import { brand } from "../../packages/brand/src/index.ts";

export const ONE_TEAM_RULE = `${brand.displayName} supports one team per machine today`;

function otherTeamZones(p: Probes, slug: string): string[] {
  return discoverOrgs(p)
    .filter((team) => team !== slug)
    .sort();
}

/** Refuses a join or create that would leave this machine with a second team zone: the settings resolver folds every zone, so a second team silently overrides the first. */
export function assertOnlyTeam(p: Probes, slug: string): void {
  const others = otherTeamZones(p, slug);
  if (others.length === 0) return;
  throw new UserActionableError("team-already-set-up", `This Mac is already set up for the ${others.join(", ")} team, and ${ONE_TEAM_RULE}`);
}
