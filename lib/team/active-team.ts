import { join } from "path";
import { decideActiveTeam, rosterFrom, type ActiveTeam } from "../../packages/rt-client/src/settings/active-team.ts";
import { parseStoreText, TEAM_NAME_RE } from "../settings/stores.ts";
import type { Probes } from "../setup/probes.ts";
import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
import { servedOrgStoreFile, servedTeamDir, servedTeamNames } from "./served.ts";
import { readTeamLocal } from "./team-local.ts";
import { orgDirUnder } from "../rt-paths.ts";

/** The active team as rt-client's activeTeam() decides it, read through Probes so setup and daemon code never touches the ambient HOME. */
export function activeTeamFor(p: Pick<Probes, "readFile" | "readDir" | "exists" | "home">, org: string): ActiveTeam {
  const signed = orgIsSigned(org, p.home);
  const orgFile = servedOrgStoreFile(p.home, org);
  const userFile = join(p.home, ".mattstack", "user", "settings.user.jsonc");
  const orgRaw = orgFile === null ? null : p.readFile(orgFile);
  const userRaw = p.readFile(userFile);
  const setting = userRaw === null ? undefined : parseStoreText(userFile, userRaw).global["mattstack.activeTeam"];
  const username = readTeamLocal(p, org).forgeUsername ?? null;
  const decision = decideActiveTeam({
    username,
    roster: orgRaw === null || orgFile === null ? [] : rosterFrom(parseStoreText(orgFile, orgRaw)),
    setting: typeof setting === "string" ? setting : undefined,
    teamFolders: () =>
      servedTeamNames(p.home, org, p.readDir(join(orgDirUnder(p.home, org), "mattstack", "teams")))
        .filter((name) => TEAM_NAME_RE.test(name))
        .filter((name) => {
          if (!signed) return true;
          const dir = servedTeamDir(p.home, org, name);
          return dir !== null && p.exists(dir);
        }),
  });
  return { org, username, ...decision };
}
