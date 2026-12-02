import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { seedOrg } from "../../../test/org-fixture.ts";
import { fakeHead, HASH_1, HASH_2, SHA_A, SHA_B, writeTrustCopy, writeTrustRecord } from "../../../test/trust-fixture.ts";
import { activeTeam, activeTeamPack, readOrgRoles, readOrgRoster } from "../active-team.ts";
import { ORG_STORE_REL, orgSettingsPath, teamSettingsPath } from "../paths.ts";
import { getSetting } from "../resolve.ts";
import { forgetStoreReads, listServedTeamFolders } from "../stores.ts";

const TEAM_REL = "mattstack/teams/widgets/settings.team.jsonc";
const ROLES = { owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev3"] } } };

let home: string;
let prior: string | undefined;

beforeEach(() => {
  prior = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "rt-served-readers-")));
  process.env.HOME = home;
  forgetStoreReads();
});

afterEach(() => {
  process.env.HOME = prior;
  forgetStoreReads();
  rmSync(home, { recursive: true, force: true });
});

/** The clone says "Clone" everywhere and lists dev1 on gadgets; the copies say "Copied" and list dev1 on widgets. */
function world(layout: number): void {
  seedOrg({
    org: "acme",
    layout,
    username: "dev1",
    roles: ROLES,
    roster: [{ username: "dev1", teams: ["gadgets"] }],
    settings: { "board.title": "Clone org" },
    teams: { widgets: { "board.title": "Clone" }, gadgets: { "board.title": "Clone gadgets" } },
  });
  fakeHead("acme", SHA_A);
}

function copies(): { org: string; team: string } {
  const org = writeTrustCopy("acme", "org", HASH_1, { [ORG_STORE_REL]: { "board.title": "Copied org", "mattstack.org": ROLES, "mattstack.roster": [{ username: "dev1", teams: ["widgets"] }] } });
  const team = writeTrustCopy("acme", "team:widgets", HASH_2, { [TEAM_REL]: { "board.title": "Copied" } });
  return { org, team };
}

describe("readers of shared data", () => {
  test("an unsigned org resolves byte-identically to before", () => {
    world(5);
    copies();
    expect(activeTeam()).toMatchObject({ org: "acme", team: "gadgets" });
    expect(getSetting<string>("board.title")).toEqual({ value: "Clone gadgets", provenance: [{ scope: "team", file: teamSettingsPath("acme", "gadgets") }] });
    expect(readOrgRoster("acme")).toEqual([{ username: "dev1", teams: ["gadgets"] }]);
    expect(readOrgRoles("acme")).toEqual(ROLES);
    expect(listServedTeamFolders("acme")).toEqual(["gadgets", "widgets"]);
  });

  test("a signed org serving copy reads stores, roster and roles from the copy", () => {
    world(6);
    const dirs = copies();
    writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:widgets": { mode: "copy", manifestHash: HASH_2 }, "team:gadgets": { mode: "held" } } });
    expect(activeTeam()).toMatchObject({ org: "acme", team: "widgets" });
    expect(getSetting<string>("board.title")).toEqual({ value: "Copied", provenance: [{ scope: "team", file: join(dirs.team, TEAM_REL) }] });
    expect(getSetting<string>("board.title", { team: null }).value).toBe("Copied org");
    expect(readOrgRoster("acme")).toEqual([{ username: "dev1", teams: ["widgets"] }]);
    expect(readOrgRoles("acme")).toEqual(ROLES);
    expect(listServedTeamFolders("acme")).toEqual(["widgets"]);
  });

  test("a team whose folder the clone lost is still listed from its accepted copy", () => {
    world(6);
    copies();
    writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:widgets": { mode: "copy", manifestHash: HASH_2 }, "team:gadgets": { mode: "held" } } });
    rmSync(join(home, ".mattstack", "orgs", "acme", "mattstack", "teams", "widgets"), { recursive: true, force: true });
    expect(listServedTeamFolders("acme")).toEqual(["widgets"]);
    expect(activeTeam()).toMatchObject({ org: "acme", team: "widgets" });
  });

  test("a roster hand-edit at the tip does not change the active team", () => {
    world(6);
    copies();
    writeTrustRecord("acme", { serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_A }, "team:gadgets": { mode: "tree", head: SHA_A } }, scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_2, seq: 1, commit: SHA_A } } });
    // The clone lists dev1 on gadgets; while HEAD is the checked sha that is what the tree says.
    fakeHead("acme", SHA_B);
    expect(activeTeam()).toMatchObject({ org: "acme", team: "widgets" });
    expect(getSetting<string>("board.title").value).toBe("Copied");
  });

  test("signed with no record: settings, roster and roles read as empty", () => {
    world(6);
    expect(activeTeam()).toMatchObject({ org: "acme", team: null });
    expect(getSetting<string>("board.title").provenance.map((p) => p.scope)).not.toContain("org");
    expect(getSetting<string>("board.title").provenance.map((p) => p.scope)).not.toContain("team");
    expect(readOrgRoster("acme")).toEqual([]);
    expect(readOrgRoles("acme")).toEqual({ owners: [], admins: [], teams: {} });
    expect(listServedTeamFolders("acme")).toEqual([]);
    expect(activeTeamPack()).toBeNull();
  });

  test("the org store path a writer uses is still the clone's", () => {
    world(6);
    expect(orgSettingsPath("acme")).toBe(join(home, ".mattstack", "orgs", "acme", ORG_STORE_REL));
  });
});
