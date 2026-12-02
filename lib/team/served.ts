import { join } from "path";
import { ORG_STORE_REL, teamFolderRel } from "../../packages/rt-client/src/settings/paths.ts";
import { orgDirUnder, orgsDirUnder } from "../rt-paths.ts";
import type { Probes } from "../setup/probes.ts";
import { acceptedCopyRoot, acceptedTeamCopyRoot, servedPath, servedRoot, servedTeamPath, servedTeamRoot, teamFolderCandidates } from "../../packages/rt-client/src/settings/trust-serve.ts";

/**
 * Where a Probes-seamed reader reads the org's shared data under `home`: the clone in an unsigned org, the accepted
 * state in a signed one. Null means the scope is held and reads as empty. Writers keep naming the clone.
 */
export function servedOrgStoreFile(home: string, org: string): string | null {
  return servedPath(org, "org", ORG_STORE_REL, home);
}

export function servedOrgRoot(home: string, org: string): string | null {
  return servedRoot(org, "org", home);
}

export function servedOrgPath(home: string, org: string, rel: string): string | null {
  return servedPath(org, "org", rel, home);
}

export function servedTeamDir(home: string, org: string, team: string): string | null {
  return servedTeamPath(org, team, teamFolderRel(team), home);
}

/** The accepted copy of the org scope (never the clone), for a reader that installs what it reads; null when held. */
export function acceptedOrgCopyRoot(home: string, org: string): string | null {
  return acceptedCopyRoot(org, "org", home);
}

/** The accepted copy a team folder's repo-relative paths join onto (never the clone); null when held. */
export function acceptedTeamCopyRootUnder(home: string, org: string, team: string): string | null {
  return acceptedTeamCopyRoot(org, team, home);
}

/** The team names a reader looks at: the clone's folders, plus in a signed org each team the served roles list. */
export function servedTeamNames(home: string, org: string, cloneNames: readonly string[]): string[] {
  return teamFolderCandidates(org, cloneNames, home);
}

/** The root a team folder's repo-relative paths join onto. */
export function servedTeamRootUnder(home: string, org: string, team: string): string | null {
  return servedTeamRoot(org, team, home);
}

/**
 * The orgs on this Mac that hold shared data: a clone folder whose org store is in the clone, or, in a signed org,
 * in the accepted copy. Readers still read roles through the served store.
 */
export function orgsWithSharedData(p: Pick<Probes, "readDir" | "exists" | "home">): string[] {
  return p.readDir(orgsDirUnder(p.home)).filter((org) => {
    if (p.exists(join(orgDirUnder(p.home, org), ORG_STORE_REL))) return true;
    const served = servedOrgStoreFile(p.home, org);
    return served !== null && p.exists(served);
  });
}
