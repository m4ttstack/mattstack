import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { seedOrg } from "../../../packages/rt-client/test/org-fixture.ts";
import { fakeHead, HASH_1, HASH_2, SHA_A, writeTrustCopy, writeTrustRecord } from "../../../packages/rt-client/test/trust-fixture.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { memberPackSources, readPackRules } from "../../claude-rules/packs.ts";
import { readTeamSecret } from "../../secrets/team-store.ts";
import type { SecretsSeams } from "../../secrets/store.ts";
import { createRealProbes, type Probes } from "../../setup/probes.ts";
import { activeTeamFor } from "../active-team.ts";
import { roleConeOf } from "../org-cone.ts";
import { rolesFor } from "../roles.ts";
import { orgStoreKeys } from "../forge-access-apply.ts";
import { readZonesFrom } from "../../skills/init.ts";
import { trustCopyDir } from "../../../packages/rt-client/src/settings/trust-paths.ts";

const CLONE_ROLES = { owners: ["owner1"], admins: ["dev1", "dev3"], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev3"] } } };
const COPY_ROLES = { owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev3"] } } };

let home: string;
let prior: string | undefined;
let p: Probes;

beforeEach(() => {
  prior = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "rt-lib-served-")));
  process.env.HOME = home;
  p = { ...createRealProbes(), home, env: { HOME: home } };
  // The clone lists dev3 as an admin and on gadgets; the accepted copy does neither.
  seedOrg({ org: "acme", layout: 6, username: "dev3", roles: CLONE_ROLES, roster: [{ username: "dev3", teams: ["gadgets"] }], teams: { widgets: { "board.title": "w" }, gadgets: { "board.title": "g" } } });
  fakeHead("acme", SHA_A);
});

afterEach(() => {
  process.env.HOME = prior;
  rmSync(home, { recursive: true, force: true });
});

function servedCopies(): void {
  writeTrustCopy("acme", "org", HASH_1, {
    [ORG_STORE_REL]: { "mattstack.org": COPY_ROLES, "mattstack.roster": [{ username: "dev3", teams: ["widgets"] }] },
    "mattstack/org/packs/base/rules/b.md": "# Base copy\n",
  });
  writeTrustCopy("acme", "team:widgets", HASH_2, { "mattstack/teams/widgets/settings.team.jsonc": { "board.title": "w" }, "mattstack/teams/widgets/plugin/rules/w.md": "# Widgets copy\n" });
  writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:widgets": { mode: "copy", manifestHash: HASH_2 }, "team:gadgets": { mode: "held" } } });
}

const noSecretSeams = (asked: string[]): SecretsSeams =>
  ({
    execSeam: {
      fileExists: (path: string) => {
        asked.push(path);
        return false;
      },
    },
  }) as unknown as SecretsSeams;

describe("lib readers of shared data", () => {
  test("roles, the active team and the cone come from the copy", () => {
    servedCopies();
    expect(rolesFor(p, "acme")).toEqual(COPY_ROLES);
    expect(orgStoreKeys(p, "acme")["mattstack.org"]).toEqual(COPY_ROLES);
    expect(activeTeamFor(p, "acme")).toMatchObject({ team: "widgets" });
    expect(roleConeOf(p, join(home, ".mattstack", "orgs", "acme"), "acme")).toEqual([".claude-plugin", "mattstack/org", "mattstack/teams/gadgets", "mattstack/teams/widgets"]);
  });

  test("signed with no record: no roles and no active team", () => {
    expect(rolesFor(p, "acme")).toEqual({ owners: [], admins: [], teams: {} });
    expect(activeTeamFor(p, "acme")).toMatchObject({ team: null });
  });

  test("a team secret is read from the copy, and a held org reads none without opening the clone's file", async () => {
    const asked: string[] = [];
    expect(await readTeamSecret("acme", "rt", "token", noSecretSeams(asked))).toBeNull();
    expect(asked).toEqual([]);
    servedCopies();
    await readTeamSecret("acme", "rt", "token", noSecretSeams(asked));
    expect(asked).toEqual([join(home, ".mattstack", "rt", "trust", "acme", "main", "org", HASH_1, "mattstack/org/secrets/rt.json")]);
  });

  test("pack rules of a signed org come from the served folders, with no git", async () => {
    servedCopies();
    const ran: string[][] = [];
    const real = p.exec.bind(p);
    p.exec = (argv, opts) => {
      if (argv[0] === "git" && argv.includes("ls-tree")) ran.push(argv);
      return real(argv, opts);
    };
    const sources = await memberPackSources(p);
    expect(sources.map((s) => s.entry)).toEqual(["acme-base", "acme-widgets"]);
    expect(await readPackRules(p, sources[0]!)).toEqual(new Map([["b.md", "# Base copy\n"]]));
    expect(await readPackRules(p, sources[1]!)).toEqual(new Map([["w.md", "# Widgets copy\n"]]));
    expect(ran).toEqual([]);
  });

  test("materialize's zones read a signed org's served team folders and skip a held one", () => {
    servedCopies();
    const orgs = join(home, ".mattstack", "orgs");
    writeFileSync(join(orgs, "acme", ".git", "config"), "");
    // Layout 6 is not readable until the layout bump; the record alone keeps the org signed.
    writeFileSync(join(orgs, "acme", "mattstack", "mattstack.jsonc"), JSON.stringify({ role: "org", org: "acme", layout: 5 }));
    const zones = readZonesFrom(p, orgs, { home });
    expect(zones.map((z) => [z.team, z.dir, z.orgDir])).toEqual([["widgets", join(trustCopyDir("acme", "main", "team:widgets", HASH_2), "mattstack/teams/widgets"), trustCopyDir("acme", "main", "org", HASH_1)]]);
    expect(readZonesFrom(p, orgs).map((z) => z.team)).toEqual(["gadgets", "widgets"]);
  });
});
