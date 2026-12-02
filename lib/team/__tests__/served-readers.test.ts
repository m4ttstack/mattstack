import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { seedOrg } from "../../../packages/rt-client/test/org-fixture.ts";
import { fakeHead, HASH_1, HASH_2, SHA_A, writeTrustCopy, writeTrustRecord } from "../../../packages/rt-client/test/trust-fixture.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { memberPackSources, readPackRules } from "../../claude-rules/packs.ts";
import { readTeamSecret } from "../../secrets/team-store.ts";
import type { SecretsSeams } from "../../secrets/store.ts";
import { createRealProbes, type Probes } from "../../setup/probes.ts";
import { activeTeamFor } from "../active-team.ts";
import { acceptedTeamCopyRootUnder, orgsWithSharedData } from "../served.ts";
import { signInRole } from "../../setup/github-signin.ts";
import { intentPath } from "../../setup/intent.ts";
import { roleConeOf } from "../org-cone.ts";
import { rolesFor } from "../roles.ts";
import { orgStoreKeys } from "../forge-access-apply.ts";
import { readPackRequirements } from "../../setup/requirements.ts";
import { anyHuskPack } from "../../skills/render-paths.ts";
import { approvalState } from "../approval.ts";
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
    expect(asked).toEqual([join(trustCopyDir("acme", "main", "org", HASH_1), "mattstack/org/secrets/rt.json")]);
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

  test("pack rules come from the immutable accepted copy even while the clone is served at the granted HEAD", async () => {
    servedCopies();
    writeTrustRecord("acme", {
      serve: { org: { mode: "tree", head: SHA_A }, "team:widgets": { mode: "tree", head: SHA_A }, "team:gadgets": { mode: "held" } },
      scopes: { org: { manifestHash: HASH_1, seq: 1, commit: SHA_A }, "team:widgets": { manifestHash: HASH_2, seq: 1, commit: SHA_A } },
    });
    const clone = join(home, ".mattstack", "orgs", "acme");
    mkdirSync(join(clone, "mattstack/org/packs/base/rules"), { recursive: true });
    writeFileSync(join(clone, "mattstack/org/packs/base/rules/b.md"), "# Moved under rt\n");
    mkdirSync(join(clone, "mattstack/teams/widgets/plugin/rules"), { recursive: true });
    writeFileSync(join(clone, "mattstack/teams/widgets/plugin/rules/w.md"), "# Moved under rt\n");
    const sources = await memberPackSources(p);
    expect(await readPackRules(p, sources[0]!)).toEqual(new Map([["b.md", "# Base copy\n"]]));
    expect(acceptedTeamCopyRootUnder(home, "acme", "widgets")).toBe(trustCopyDir("acme", "main", "team:widgets", HASH_2));
  });

  test("on a trial branch, pack rules still come from the data branch's accepted copy", async () => {
    servedCopies();
    writeFileSync(join(home, ".mattstack", "rt", "teams", "acme.json"), JSON.stringify({ forgeUsername: "dev3", dataBranch: "main" }));
    writeFileSync(join(home, ".mattstack", "orgs", "acme", ".git", "HEAD"), "ref: refs/heads/trial\n");
    const trialHash = "3".repeat(64);
    writeTrustCopy("acme", "org", trialHash, { [ORG_STORE_REL]: { "mattstack.org": COPY_ROLES }, "mattstack/org/packs/base/rules/b.md": "# Trial copy\n" }, "trial");
    writeTrustRecord("acme", { branch: "trial", serve: { org: { mode: "copy", manifestHash: trialHash } } });
    const sources = await memberPackSources(p);
    expect(await readPackRules(p, sources[0]!)).toEqual(new Map([["b.md", "# Base copy\n"]]));
  });

  test("a served rule file that cannot be read fails the whole pack, so reconcile keeps the installed entry", async () => {
    servedCopies();
    writeTrustCopy("acme", "org", HASH_1, { "mattstack/org/packs/base/rules/c.md": "# Second\n" });
    const sources = await memberPackSources(p);
    const real = p.readFile.bind(p);
    p.readFile = (path: string) => (path.endsWith("/rules/c.md") ? null : real(path));
    await expect(readPackRules(p, sources[0]!)).rejects.toThrow("c.md");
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

  test("a team whose folder the clone lost is still read from its accepted copy", () => {
    servedCopies();
    const orgs = join(home, ".mattstack", "orgs");
    rmSync(join(orgs, "acme", "mattstack", "teams", "widgets"), { recursive: true, force: true });
    writeFileSync(join(orgs, "acme", ".git", "config"), "");
    writeFileSync(join(orgs, "acme", "mattstack", "mattstack.jsonc"), JSON.stringify({ role: "org", org: "acme", layout: 5 }));
    writeTrustCopy("acme", "team:widgets", HASH_2, { "mattstack/teams/widgets/plugin/pack/skills.jsonc": { husks: true } });
    expect(activeTeamFor(p, "acme")).toMatchObject({ team: "widgets" });
    expect(readZonesFrom(p, orgs, { home }).map((z) => z.team)).toEqual(["widgets"]);
    const fs = { readDir: (d: string) => p.readDir(d), readFile: (f: string) => p.readFile(f) } as Parameters<typeof anyHuskPack>[0];
    expect(anyHuskPack(fs, home)).toBe(true);
  });

  test("an org whose clone lost its org store is still found from its accepted copy, with the copy's roles", () => {
    servedCopies();
    writeTrustCopy("acme", "org", HASH_1, { [ORG_STORE_REL]: { "mattstack.org": { ...COPY_ROLES, admins: ["dev3"] } } });
    rmSync(join(home, ".mattstack", "orgs", "acme", ORG_STORE_REL));
    expect(orgsWithSharedData(p)).toEqual(["acme"]);
    expect(signInRole(p)).toBe("owner");
  });

  test("a pending join for another org leaves the owner sign-in scopes of an org this Mac administers", () => {
    servedCopies();
    writeTrustCopy("acme", "org", HASH_1, { [ORG_STORE_REL]: { "mattstack.org": { ...COPY_ROLES, admins: ["dev3"] } } });
    expect(signInRole(p)).toBe("owner");
    const pointer = { team: "other", remote: "https://github.com/other/org.git" };
    mkdirSync(dirname(intentPath(home)), { recursive: true });
    writeFileSync(intentPath(home), JSON.stringify({ v: 1, at: "x", mode: "join", team: { slug: "other", name: "Other", remote: pointer.remote, others: false }, join: { id: "i", keyB64: "k", pointer } }));
    expect(signInRole(p)).toBe("owner");
  });

  test("a pending join for an org this Mac already administers keeps its owner sign-in scopes", () => {
    servedCopies();
    writeTrustCopy("acme", "org", HASH_1, { [ORG_STORE_REL]: { "mattstack.org": { ...COPY_ROLES, admins: ["dev3"] } } });
    const pointer = { team: "acme", remote: "https://github.com/acme/org.git" };
    mkdirSync(dirname(intentPath(home)), { recursive: true });
    writeFileSync(intentPath(home), JSON.stringify({ v: 1, at: "x", mode: "join", team: { slug: "acme", name: "Acme", remote: pointer.remote, others: false }, join: { id: "i", keyB64: "k", pointer } }));
    expect(signInRole(p)).toBe("owner");
  });

  test("an org whose roles this Mac holds back still asks for owner scopes, so a held admin can sign in for the signing key", () => {
    writeTrustRecord("acme", { serve: { org: { mode: "held" } } });
    writeFileSync(join(home, ".mattstack", "rt", "teams", "acme.json"), JSON.stringify({ forgeUsername: "dev9", joinedByRt: true }));
    expect(signInRole(p)).toBe("owner");
  });

  test("a pending create of a new org asks for owner scopes even where this Mac is only a member elsewhere", () => {
    servedCopies();
    writeFileSync(join(home, ".mattstack", "rt", "teams", "acme.json"), JSON.stringify({ forgeUsername: "dev9", joinedByRt: true }));
    expect(signInRole(p)).toBe("member");
    mkdirSync(dirname(intentPath(home)), { recursive: true });
    writeFileSync(intentPath(home), JSON.stringify({ v: 1, at: "x", mode: "create", team: { slug: "fresh", name: "Fresh", remote: "https://github.com/me/fresh.git", others: false } }));
    expect(signInRole(p)).toBe("owner");
  });

  test("required tools come from the served org and team files, and a held team requires nothing", () => {
    const clone = join(home, ".mattstack", "orgs", "acme");
    writeFileSync(join(clone, "mattstack/org/requirements.jsonc"), JSON.stringify({ tools: [{ name: "planted", why: "x" }] }));
    servedCopies();
    writeTrustCopy("acme", "org", HASH_1, { "mattstack/org/requirements.jsonc": { tools: [{ name: "jq", why: "x" }] } });
    const reqs = readPackRequirements(p, "acme", "widgets");
    expect(reqs.flatMap((r) => r.tools.map((t) => t.name))).toEqual(["jq"]);
    expect(readPackRequirements(p, "acme", "gadgets").flatMap((r) => r.tools.map((t) => t.name))).toEqual(["jq"]);
  });

  test("approval reads the served .sops.yaml, and a held org says so", () => {
    writeFileSync(join(home, ".mattstack", "rt", "teams", "acme.json"), JSON.stringify({ forgeUsername: "dev3", joinedByRt: true, agePublicKey: "age1mine" }));
    expect(approvalState(p, "acme")).toMatchObject({ kind: "unreadable", reason: "is held until this Mac accepts the org's data" });
    servedCopies();
    writeTrustCopy("acme", "org", HASH_1, { ".sops.yaml": "creation_rules:\n  - path_regex: ^mattstack/org/secrets/.*\\.json$\n    age: age1mine\n" });
    expect(approvalState(p, "acme").kind).not.toBe("unreadable");
  });

  test("a husk opt-in planted in a held team's clone folder does not count", () => {
    const fs = { readDir: (d: string) => p.readDir(d), readFile: (f: string) => p.readFile(f) } as Parameters<typeof anyHuskPack>[0];
    writeFileSync(join(home, ".mattstack", "orgs", "acme", "mattstack/teams/gadgets/plugin.json"), "");
    const planted = join(home, ".mattstack", "orgs", "acme", "mattstack/teams/gadgets/plugin/pack");
    mkdirSync(planted, { recursive: true });
    writeFileSync(join(planted, "skills.jsonc"), JSON.stringify({ husks: true }));
    servedCopies();
    expect(anyHuskPack(fs, home)).toBe(false);
  });
});
