import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { basename, dirname, join } from "path";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { __test__ as bundleLayoutTest } from "../../bundle-layout.ts";
import { userSettingsPath } from "../../rt-paths.ts";
import { updateRepoIndex } from "../../repo-index.ts";
import { setSetting } from "../../settings/write.ts";
import type { SecretsSeams } from "../../secrets/store.ts";
import type { RelayClient } from "../../team/relay-client.ts";
import type { ApplyContext, StepOutcome } from "../apply.ts";
import { BASE_PLUGINS } from "../base-plugins.ts";
import { ENGINE_PACK_MISSING_CODE } from "../skills-materialize.ts";
import { stageSecret } from "../staging.ts";
import { preparePath } from "../prepare-record.ts";
import { readSetupState, updateSetupState } from "../state.ts";
import type { TeamSnapshot } from "../team-settings.ts";
import type { ToolsInstallSeams } from "../tools-install.ts";
import type { ToolResolution } from "../../deps/resolve.ts";
import { fakeProbes, fakeTray, gitShowFromFiles, ok } from "./fakes.ts";
import type { Probes } from "../probes.ts";

import { MATTSTACK_MARKETPLACE_SOURCE, OFFICIAL_MARKETPLACE_SOURCE, __test__ as pluginsTest, computePlugins, pluginsInstallStep } from "../steps/plugins.ts";
import { gitIdentityStep } from "../steps/git-identity.ts";
import { linearMcpStep } from "../steps/linear-mcp.ts";
import { applyBaselinePermissions, claudePermissionsStep } from "../steps/claude-permissions.ts";
import { BASE_PERMISSIONS } from "../base-permissions.ts";
import {
  extensionInstallRun,
  extensionInstallStep,
  fastbrowserSetupStep,
  flockInstallStep,
  herdrIntegrationStep,
  servicesStartRun,
  waitForDaemonUp,
  servicesStartStep,
  snapshotPushStep,
} from "../steps/tools.ts";
import { outcomeFromChecks, settleChecks, verifyStep } from "../steps/verify.ts";
import { accountRows } from "../validators/accounts.ts";
import { teamSyncRow } from "../validators/rt-health.ts";
import { finalizePlan, type Action, type Row } from "../contract.ts";
import { rowsToChecks } from "../../../commands/verify.ts";
import { updateNotification } from "../update.ts";
import { seedOrg } from "../../../packages/rt-client/test/org-fixture.ts";
import { ORG_LAYOUT } from "../../team/org-marker.ts";
import { orgToken } from "../../team/__tests__/org-token-fixtures.ts";
import { brand } from "../../../packages/brand/src/index.ts";

// ─── shared fakes (mirrors steps-a/b.test.ts's trivial no-ops) ─────────────

const fakeSecrets: SecretsSeams = {
  ageKeySeam: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
  execSeam: {
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    fileExists: () => false,
    statFile: () => null,
    readFile: () => "",
    writeFile: () => {},
    ensureDir: () => {},
    chmod: () => {},
    fsyncAndRename: () => {},
    removeFile: () => {},
  },
};

const fakeRelay: RelayClient = {
  create: async () => ({ id: "", creatorSecret: "" }),
  fetch: async () => "gone",
  redeem: async () => "already",
  reply: async () => {},
  readReply: async () => "none",
  delete: async () => {},
};

function makeCtx(p: Probes, overrides: Partial<ApplyContext> = {}): { ctx: ApplyContext; logs: { id: string; line: string }[] } {
  const logs: { id: string; line: string }[] = [];
  const ctx: ApplyContext = {
    p,
    emit: () => {},
    log(id, line) {
      logs.push({ id, line });
    },
    intent: null,
    team: { slug: "", name: "", mode: "none" },
    snapshot: null,
    reqs: [],
    nonInteractive: false,
    teamOfOne: false,
    appPath: null,
    ci: false,
    secrets: fakeSecrets,
    teamSecrets: () => fakeSecrets,
    relay: fakeRelay,
    secretPresence: { has: async () => null },
    redact: () => {},
    async need() {
      return "no-app";
    },
    ...overrides,
  };
  return { ctx, logs };
}

function detailOf(outcome: StepOutcome): string | undefined {
  return "detail" in outcome ? outcome.detail : undefined;
}

function remedyOf(outcome: StepOutcome): string | undefined {
  return "remedy" in outcome ? outcome.remedy : undefined;
}

describe("apply steps C: plugins, git.identity, fast-browser, herdr, extension, services.start, snapshot.push, verify", () => {
  const origHome = process.env.HOME;
  let home: string;

  beforeEach(() => {
    bundleLayoutTest.resetBundleLayoutMemo();
    home = realpathSync(mkdtempSync(join(tmpdir(), "rt-steps-c-home-")));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
    bundleLayoutTest.resetBundleLayoutMemo();
  });

  // ─── plugins.install ────────────────────────────────────────────────────

  describe("plugins.install", () => {
    test("claude not resolvable, interactive -> failed with the Tools-row remedy, nothing execed", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p, { nonInteractive: false });
      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome).toEqual({
        state: "failed",
        detail: "Claude Code is not installed (not in this build, and no copy on your PATH)",
        remedy: "Install Claude Code from the Tools section, then Retry.",
      });
      expect(p.calls.exec).toEqual([]);
    });

    test("claude not resolvable, nonInteractive -> skipped honestly (nobody can act on a Retry) — matches servicesStartRun's split", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p, { nonInteractive: true });
      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome).toEqual({ state: "skipped", detail: "Claude Code is not installed (not in this build, and no copy on your PATH)" });
      expect(p.calls.exec).toEqual([]);
    });

    test("a non-string claude.marketplaces/claude.plugins entry is dropped, logged, and never reaches argv", async () => {
      mkdirSync(dirname(userSettingsPath()), { recursive: true });
      writeFileSync(userSettingsPath(), JSON.stringify({ "claude.marketplaces": ["https://example.com/ok-market", { name: "bad" }], "claude.plugins": [42, "ok-plugin@ok-market"] }));

      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          execCalls.push(argv);
          return argv[2] === "list" ? ok("[]") : ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("done");
      expect(execCalls.some((a) => a.includes("[object Object]"))).toBe(false);
      expect(execCalls.some((a) => a.at(-1) === "https://example.com/ok-market")).toBe(true);
      expect(execCalls.some((a) => a.at(-1) === "ok-plugin@ok-market")).toBe(true);
      expect(logs.some((l) => l.line.includes("claude.marketplaces") && l.line.includes("dropped 1"))).toBe(true);
      expect(logs.some((l) => l.line.includes("claude.plugins") && l.line.includes("dropped 1"))).toBe(true);
    });

    describe("trust split per item", () => {
      const roster = [{ username: "dev1", teams: ["widgets"] }];
      let ctx: ApplyContext;
      beforeEach(() => {
        ctx = makeCtx(fakeProbes({ home })).ctx;
      });

      test("a plugin only the org or a team lists is installed and never enabled; one you list yourself is enabled", () => {
        seedOrg({
          org: "acme",
          username: "dev1",
          roster,
          settings: { "claude.plugins": ["org-tool@acme", "both@acme"] },
          teams: { widgets: { "claude.plugins": ["team-tool@acme"] } },
        });
        setSetting("claude.plugins", ["mine@elsewhere", "both@acme"], "user");

        const { trusted, teamAuthored } = computePlugins(ctx, null);

        expect(trusted).toEqual(expect.arrayContaining(["mine@elsewhere", "both@acme"]));
        expect(teamAuthored).toEqual(["org-tool@acme", "team-tool@acme"]);
        expect(trusted).not.toContain("org-tool@acme");
      });

      test("a plugin listed only at org scope is installed but not enabled, like a team-scope one", () => {
        seedOrg({ org: "acme", username: "dev1", roster, settings: { "claude.plugins": ["org-tool@acme"] }, teams: { widgets: {} } });

        const { trusted, teamAuthored } = computePlugins(ctx, null);

        expect(teamAuthored).toEqual(["org-tool@acme"]);
        expect(trusted).not.toContain("org-tool@acme");
      });

      test("a superseded stock superpowers in a team list is skipped with one log line naming the replacement", () => {
        seedOrg({ org: "acme", username: "dev1", roster, teams: { widgets: { "claude.plugins": ["superpowers@claude-plugins-official"] } } });
        const made = makeCtx(fakeProbes({ home }));

        const { trusted, teamAuthored } = computePlugins(made.ctx, null);

        expect(trusted).not.toContain("superpowers@claude-plugins-official");
        expect(teamAuthored).not.toContain("superpowers@claude-plugins-official");
        const lines = made.logs.filter((l) => l.line.includes("superpowers@claude-plugins-official"));
        expect(lines).toHaveLength(1);
        expect(lines[0]!.line).toContain("superpowers@mattstack");
      });

      test("a superseded id listed at two scopes is skipped with one log line", () => {
        seedOrg({ org: "acme", username: "dev1", roster, settings: { "claude.plugins": ["superpowers@claude-plugins-official"] }, teams: { widgets: { "claude.plugins": ["superpowers@claude-plugins-official"] } } });
        setSetting("claude.plugins", ["superpowers@claude-plugins-official"], "user");
        const made = makeCtx(fakeProbes({ home }));

        computePlugins(made.ctx, null);

        expect(made.logs.filter((l) => l.line.includes("superpowers@claude-plugins-official"))).toHaveLength(1);
      });

      test("a plugin listed only at user scope is enabled", () => {
        seedOrg({ org: "acme", username: "dev1", roster, teams: { widgets: {} } });
        setSetting("claude.plugins", ["mine@elsewhere"], "user");

        const { trusted, teamAuthored } = computePlugins(ctx, null);

        expect(trusted).toContain("mine@elsewhere");
        expect(teamAuthored).not.toContain("mine@elsewhere");
      });
    });

    test("an item no layer claims reads as shared, so it is never enabled", () => {
      expect(pluginsTest.sharedOnly([])).toBe(true);
      expect(pluginsTest.sharedOnly([{ scope: "org", file: null }, { scope: "team", file: null }])).toBe(true);
      expect(pluginsTest.sharedOnly([{ scope: "org", file: null }, { scope: "user", file: null }])).toBe(false);
    });

    test("only the active team's marketplace entry is team-authored; another team's pack is not installed", () => {
      const { ctx } = makeCtx(fakeProbes({ home: "/h" }), { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "widgets" });
      const market = { name: "acme", plugins: [{ name: "widgets" }, { name: "gadgets" }] };
      expect(computePlugins(ctx, market).teamAuthored).toEqual(["widgets@acme"]);
    });

    test("a Mac with no active team installs no team pack", () => {
      const { ctx } = makeCtx(fakeProbes({ home: "/h" }), { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => null });
      expect(computePlugins(ctx, { name: "acme", plugins: [{ name: "widgets" }] }).teamAuthored).toEqual([]);
    });

    test("with no seam the active team comes from the org's roster through probes", () => {
      const p = fakeProbes({
        home: "/h",
        files: {
          "/h/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": JSON.stringify({ "mattstack.roster": [{ username: "dev1", teams: ["gadgets"] }] }),
          "/h/.mattstack/rt/teams/acme.json": JSON.stringify({ forgeUsername: "dev1" }),
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" } });
      expect(computePlugins(ctx, { name: "acme", plugins: [{ name: "widgets" }, { name: "gadgets" }] }).teamAuthored).toEqual(["gadgets@acme"]);
    });

    describe("another team's installed pack", () => {
      const clone = () => join(home, ".mattstack", "orgs", "acme");
      const team = { slug: "acme", name: "Acme", mode: "none" } as const;
      function orgFiles(floor: string | null = null): Record<string, string> {
        return {
          [join(clone(), ".claude-plugin", "marketplace.json")]: JSON.stringify({
            name: "acme",
            plugins: [{ name: "widgets", source: "./w" }, { name: "gadgets", source: "./g" }, { name: "gizmos", source: "./z" }],
          }),
          [join(clone(), "w", ".claude-plugin", "plugin.json")]: JSON.stringify({ version: "1.0.0" }),
          [join(clone(), "g", ".claude-plugin", "plugin.json")]: JSON.stringify({ version: "2.0.0" }),
          [join(clone(), "z", ".claude-plugin", "plugin.json")]: JSON.stringify({ version: "1.0.0" }),
          ...(floor ? { [join(clone(), "g", "pack", "requires.json")]: JSON.stringify({ minEngine: floor }) } : {}),
        };
      }
      /** Models the real claude: update moves the version and keeps enablement; install turns a pack on. */
      function harness(files: Record<string, string>, installed: { id: string; version: string; enabled: boolean }[], failUpdate = false) {
        const execCalls: string[][] = [];
        const state = new Map(installed.map((e) => [e.id, { ...e }]));
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin", ...files },
          exec: async (argv) => {
            const shown = gitShowFromFiles(files, argv);
            if (shown) return shown;
            if (argv[0] === "git") return ok("");
            execCalls.push(argv);
            const [, , verb, id] = argv;
            if (verb === "list") return ok(JSON.stringify([...state.values()]));
            const entry = state.get(id!);
            if (verb === "update") {
              if (failUpdate && id === "gadgets@acme") return { code: 1, stdout: "", stderr: "registry exploded" };
              if (entry && id === "gadgets@acme") entry.version = "2.0.0";
            }
            if (verb === "install") state.set(id!, { id: id!, version: "1.0.0", enabled: true });
            if (verb === "enable" && entry) entry.enabled = true;
            if (verb === "disable" && entry) entry.enabled = false;
            return ok("");
          },
        });
        return { p, execCalls, state };
      }
      const gadgetsCalls = (execCalls: string[][]) => execCalls.filter((a) => a.includes("gadgets@acme")).map((a) => a[2]);

      for (const update of [false, true]) {
        test(`after a switch the previous team's stale pack is updated and stays off, and the new team's pack lands turned on (${update ? "update" : "apply"} run)`, async () => {
          const { p, execCalls, state } = harness(orgFiles(), [{ id: "gadgets@acme", version: "1.0.0", enabled: false }]);
          const { ctx } = makeCtx(p, { team, activeTeam: () => "widgets", engine: () => null, ...(update ? { update: true as const } : {}) });

          const outcome = await pluginsInstallStep.run(ctx);

          expect(outcome.state).toBe("done");
          expect(gadgetsCalls(execCalls)).toEqual(["update"]);
          expect(state.get("gadgets@acme")).toEqual({ id: "gadgets@acme", version: "2.0.0", enabled: false });
          expect(execCalls.filter((a) => a.at(-1) === "widgets@acme").map((a) => a[2])).toEqual(["install", "enable"]);
          expect(execCalls.filter((a) => a.includes("gizmos@acme"))).toEqual([]);
          expect(detailOf(outcome)).not.toContain("awaiting your approval");
          expect(detailOf(outcome)).not.toContain("gadgets@acme");
        });
      }

      test("one already at the served version takes no call", async () => {
        const { p, execCalls } = harness(orgFiles(), [{ id: "gadgets@acme", version: "2.0.0", enabled: true }]);
        const { ctx } = makeCtx(p, { team, activeTeam: () => "widgets", engine: () => null, update: true });

        expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
        expect(gadgetsCalls(execCalls)).toEqual([]);
      });

      test("one served above this Mac's engine is held, and the detail names it", async () => {
        const { p, execCalls } = harness(orgFiles("0.31.0"), [{ id: "gadgets@acme", version: "1.0.0", enabled: false }]);
        const { ctx } = makeCtx(p, { team, activeTeam: () => "widgets", engine: () => "0.30.28", update: true });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(gadgetsCalls(execCalls)).toEqual([]);
        expect(detailOf(outcome)).toContain(`gadgets 2.0.0 needs a newer ${brand.displayName} app (engine 0.31.0 or later)`);
      });

      test("one whose update fails is logged and named, never reinstalled, and the step still finishes", async () => {
        const { p, execCalls, state } = harness(orgFiles(), [{ id: "gadgets@acme", version: "1.0.0", enabled: false }], true);
        const { ctx, logs } = makeCtx(p, { team, activeTeam: () => "widgets", engine: () => null, update: true });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(gadgetsCalls(execCalls)).toEqual(["update"]);
        expect(state.get("gadgets@acme")!.enabled).toBe(false);
        expect(logs.some((l) => l.line.includes("gadgets@acme") && l.line.includes("registry exploded"))).toBe(true);
        expect(detailOf(outcome)).toContain("gadgets@acme could not be updated");
      });
    });

    describe("disabled skills", () => {
      const plain = "---\nname: alpha\ndescription: d\n---\nbody\n";

      /** The plugin is listed and installed; its update lands a new version folder with no line yet. */
      function updatingProbes(landed: string, readOnly = false) {
        setSetting("claude.plugins", ["widgets@market"], "user");
        mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
        return fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin" },
          exec: async (argv) => {
            if (argv[2] === "list") return ok(JSON.stringify([{ id: "widgets@market", version: "1.0.0", enabled: true }]));
            if (argv[2] === "update") {
              mkdirSync(join(landed, ".."), { recursive: true });
              writeFileSync(landed, plain);
              if (readOnly) chmodSync(landed, 0o444);
            }
            return ok("");
          },
        });
      }

      const landedFile = () => join(home, ".claude", "plugins", "cache", "market", "widgets", "2.0.0", "skills", "alpha", "SKILL.md");

      test("the line is on the version the plugin update lands", async () => {
        setSetting("rt.skills.disableModelInvocation", { "widgets@market": ["alpha"] }, "user");
        const { ctx } = makeCtx(updatingProbes(landedFile()));

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(readFileSync(landedFile(), "utf8")).toContain("# rt: personal");
      });

      test("a reconcile warning is logged, shown in the detail, and the step still returns done", async () => {
        setSetting("rt.skills.disableModelInvocation", { "widgets@market": ["alpha"] }, "user");
        const { ctx, logs } = makeCtx(updatingProbes(landedFile(), true));

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(logs.some((l) => l.id === "plugins.install" && l.line.includes("read-only"))).toBe(true);
        expect(detailOf(outcome)).toContain("Some skills could not have model invocation disabled");
      });

      test("a run that fails early still puts the line back on what an earlier step reinstalled", async () => {
        setSetting("rt.skills.disableModelInvocation", { "widgets@market": ["alpha"] }, "user");
        const landed = landedFile();
        mkdirSync(dirname(landed), { recursive: true });
        writeFileSync(landed, plain);
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin" },
          exec: async (argv) => (argv[2] === "list" ? { code: 1, stdout: "", stderr: "corrupt" } : ok("")),
        });

        const outcome = await pluginsInstallStep.run(makeCtx(p).ctx);

        expect(outcome.state).toBe("failed");
        expect(readFileSync(landed, "utf8")).toContain("# rt: personal");
      });

      test("with no warning the detail says nothing about disabled skills", async () => {
        setSetting("rt.skills.disableModelInvocation", { "widgets@market": ["alpha"] }, "user");
        const { ctx } = makeCtx(updatingProbes(landedFile()));

        const outcome = await pluginsInstallStep.run(ctx);

        expect(detailOf(outcome)).not.toContain("model invocation");
      });
    });

    describe("engine floor", () => {
      const clone = () => join(home, ".mattstack", "orgs", "acme");
      const packFiles = (floor: string) => ({
        [join(clone(), ".claude-plugin", "marketplace.json")]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./packs/acme-skills" }] }),
        [join(clone(), "packs", "acme-skills", ".claude-plugin", "plugin.json")]: JSON.stringify({ version: "0.6.0" }),
        [join(clone(), "packs", "acme-skills", "pack", "requires.json")]: JSON.stringify({ minEngine: floor }),
      });
      const msCatalog = (source: unknown, floor: string | null) => ({
        "/m/.claude-plugin/marketplace.json": JSON.stringify({ name: "mattstack", plugins: [{ name: "mattstack", source }] }),
        ...(floor ? { "/m/plugins/mattstack/pack/requires.json": JSON.stringify({ minEngine: floor }) } : {}),
      });

      function harness(files: Record<string, string>, installed: unknown[], opts: { offline?: boolean } = {}) {
        const execCalls: string[][] = [];
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin", ...files },
          exec: async (argv) => {
            const shown = gitShowFromFiles(files, argv);
            if (shown) return shown;
            execCalls.push(argv);
            const [, , verb, sub] = argv;
            if (verb === "list") return ok(JSON.stringify(installed));
            if (verb === "marketplace" && sub === "list") return ok(JSON.stringify([{ name: "mattstack", source: "git", url: MATTSTACK_MARKETPLACE_SOURCE, installLocation: "/m" }]));
            if (verb === "marketplace" && sub === "update" && opts.offline) return { code: 1, stdout: "", stderr: "offline" };
            return ok("");
          },
        });
        return { p, execCalls };
      }
      const team = { slug: "acme", name: "Acme", mode: "none" } as const;

      test("a team pack whose served floor is above the engine is not updated, and the detail names it", async () => {
        const { p, execCalls } = harness(packFiles("0.31.0"), [{ id: "acme-skills@acme-market", version: "0.5.0", enabled: false }]);
        const { ctx } = makeCtx(p, { team, activeTeam: () => "acme-skills", engine: () => "0.30.28" });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(execCalls.filter((a) => a.includes("acme-skills@acme-market"))).toEqual([]);
        expect(detailOf(outcome)).toContain(`acme-skills 0.6.0 needs a newer ${brand.displayName} app (engine 0.31.0 or later)`);
      });

      test("a served pack you list in your own plugins is held by its floor too", async () => {
        setSetting("claude.plugins", ["acme-skills@acme-market"], "user");
        const { p, execCalls } = harness(packFiles("0.31.0"), [{ id: "acme-skills@acme-market", version: "0.5.0", enabled: true }]);
        const { ctx } = makeCtx(p, { team, activeTeam: () => "acme-skills", engine: () => "0.30.28" });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(execCalls.filter((a) => a.includes("acme-skills@acme-market"))).toEqual([]);
        expect(detailOf(outcome)).toContain(`acme-skills 0.6.0 needs a newer ${brand.displayName} app (engine 0.31.0 or later)`);
      });

      test("a held team pack that was never installed installs nothing", async () => {
        const { p, execCalls } = harness(packFiles("0.31.0"), []);
        const { ctx } = makeCtx(p, { team, activeTeam: () => "acme-skills", engine: () => "0.30.28" });

        expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
        expect(execCalls.filter((a) => a.includes("acme-skills@acme-market"))).toEqual([]);
      });

      test("a team pack whose floor the engine meets still updates", async () => {
        const { p, execCalls } = harness(packFiles("0.30.0"), [{ id: "acme-skills@acme-market", version: "0.5.0", enabled: false }]);
        const { ctx } = makeCtx(p, { team, activeTeam: () => "acme-skills", engine: () => "0.30.28" });

        await pluginsInstallStep.run(ctx);
        expect(execCalls.some((a) => a[2] === "update" && a[3] === "acme-skills@acme-market")).toBe(true);
      });

      test("a mattstack plugin floor above the engine runs no update for it, and the step still succeeds", async () => {
        const { p, execCalls } = harness(msCatalog("./plugins/mattstack", "0.31.0"), [{ id: "mattstack@mattstack", version: "0.30.0", enabled: true }]);
        const { ctx } = makeCtx(p, { engine: () => "0.30.28" });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(execCalls.filter((a) => a.includes("mattstack@mattstack"))).toEqual([]);
        expect(detailOf(outcome)).toContain(`mattstack needs a newer ${brand.displayName} app (engine 0.31.0 or later)`);
      });

      test("a dev marketplace's git-subdir catalog entry holds nothing", async () => {
        const { p, execCalls } = harness(msCatalog({ source: "git-subdir", url: "file:///dev/mattstack", path: "plugins/mattstack" }, "9.0.0"), [
          { id: "mattstack@mattstack", version: "0.30.0", enabled: true },
        ]);
        const { ctx } = makeCtx(p, { engine: () => "0.30.28" });

        await pluginsInstallStep.run(ctx);
        expect(execCalls.some((a) => a[2] === "update" && a[3] === "mattstack@mattstack")).toBe(true);
      });

      test("an offline marketplace refresh still completes the step", async () => {
        const { p, execCalls } = harness(msCatalog("./plugins/mattstack", "0.30.0"), [{ id: "mattstack@mattstack", version: "0.30.0", enabled: true }], { offline: true });
        const { ctx } = makeCtx(p, { engine: () => "0.30.28" });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(execCalls.some((a) => a[2] === "marketplace" && a[3] === "update")).toBe(true);
        expect(execCalls.some((a) => a[2] === "update" && a[3] === "mattstack@mattstack")).toBe(true);
      });
    });

    test("mattstack's superpowers installs as a trusted baseline plugin; the marketplaces go rt's own first, then the official one, ahead of team/user sources", async () => {
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      setSetting("claude.marketplaces", ["https://example.com/extra-market"], "user");

      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills" }] }) },
        exec: async (argv) => {
          execCalls.push(argv);
          return argv[2] === "list" ? ok("[]") : ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("done");

      const marketSrcs = execCalls.filter((a) => a.includes("marketplace") && a.includes("add")).map((a) => a.at(-1));
      expect(marketSrcs.slice(0, 2)).toEqual([MATTSTACK_MARKETPLACE_SOURCE, OFFICIAL_MARKETPLACE_SOURCE]);

      expect(BASE_PLUGINS).toContain("superpowers@mattstack");
      expect(execCalls.some((a) => a[2] === "install" && a.at(-1) === "superpowers@mattstack")).toBe(true);
      expect(execCalls.some((a) => a[2] === "enable" && a.at(-1) === "superpowers@mattstack")).toBe(true);
      expect(execCalls.some((a) => a.at(-1) === "superpowers@claude-plugins-official")).toBe(false);
    });

    test("a team that is not cloned yet adds no team marketplace", async () => {
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          execCalls.push(argv);
          return argv[2] === "list" ? ok("[]") : ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" } });

      expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
      const marketSrcs = execCalls.filter((a) => a.includes("marketplace") && a.includes("add")).map((a) => a.at(-1));
      expect(marketSrcs).not.toContain(join(home, ".mattstack", "orgs", "acme"));
      expect(marketSrcs).not.toContain(join(home, ".mattstack", "rt", "marketplaces", "acme"));
    });

    // Replies captured from the real CLI (2.1.280): a repeat add exits 0 and
    // reports on stdout, never stderr.
    const ALREADY_ON_DISK = "Adding marketplace…✔ Marketplace 'claude-plugins-official' already on disk — declared in user settings";
    const ADDED = (name: string) => `✔ Successfully added marketplace: ${name} (declared in user settings)`;

    /** A claude that already has the official marketplace and superpowers, answering `marketplace list --json` from what has been added so far. */
    function memberWithOfficialAlready(execCalls: string[][], opts: { listJson: boolean }) {
      const names = new Set(["claude-plugins-official"]);
      const nameFor = (src: string) => (src === OFFICIAL_MARKETPLACE_SOURCE ? "claude-plugins-official" : src === MATTSTACK_MARKETPLACE_SOURCE ? "mattstack" : src);
      return fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          execCalls.push(argv);
          const [, , verb, sub, target] = argv;
          if (verb === "list") return ok(JSON.stringify([{ id: "superpowers@claude-plugins-official", version: "6.4.1", enabled: true }]));
          if (verb === "marketplace" && sub === "list") {
            return opts.listJson
              ? ok(JSON.stringify([...names].map((name) => ({ name, source: "github" }))))
              : { code: 1, stdout: "", stderr: "error: unknown option '--json'" };
          }
          if (verb === "marketplace" && sub === "add" && target) {
            const name = nameFor(target);
            if (names.has(name)) return ok(ALREADY_ON_DISK);
            names.add(name);
            return ok(ADDED(name));
          }
          return ok("");
        },
      });
    }

    test("a member running superpowers from its author's own marketplace still gets mattstack's; plugins.install never touches their copy (the swap migration owns that)", async () => {
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          execCalls.push(argv);
          return argv[2] === "list" ? ok(JSON.stringify([{ id: "superpowers@superpowers-marketplace", version: "5.0.0", enabled: true }])) : ok("");
        },
      });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("done");

      expect(execCalls.some((a) => a[2] === "install" && a.at(-1) === "superpowers@mattstack")).toBe(true);
      expect(execCalls.some((a) => a.at(-1) === "superpowers@superpowers-marketplace" || a[3] === "superpowers@superpowers-marketplace")).toBe(false);
      expect(readSetupState(p).plugins).not.toContain("superpowers@superpowers-marketplace");
    });

    for (const listJson of [true, false]) {
      test(`setup-state records only what rt added (marketplace list ${listJson ? "available" : "unavailable, wording fallback"}): the member's own marketplace and plugin stay out, so uninstall never removes them`, async () => {
        const execCalls: string[][] = [];
        const p = memberWithOfficialAlready(execCalls, { listJson });
        const { ctx } = makeCtx(p);

        const outcome = await pluginsInstallStep.run(ctx);
        expect(outcome.state).toBe("done");

        const state = readSetupState(p);
        expect(state.marketplaces).toContain(MATTSTACK_MARKETPLACE_SOURCE);
        expect(state.marketplaces).not.toContain(OFFICIAL_MARKETPLACE_SOURCE);
        expect(state.plugins).toEqual(expect.arrayContaining(["mattstack@mattstack", "fast-browser@mattstack", "chat@mattstack", "superpowers@mattstack"]));
        expect(state.plugins).not.toContain("superpowers@claude-plugins-official");
        expect(execCalls.some((a) => a[3] === "superpowers@claude-plugins-official" || a.at(-1) === "superpowers@claude-plugins-official")).toBe(false);
      });
    }

    test("happy path: one custom marketplace + team marketplace/plugin, one config dir — full argv sequence, setup-state recorded", async () => {
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const generatedDir = join(home, ".mattstack", "rt", "marketplaces", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      const orgFile = JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] });
      setSetting("claude.marketplaces", ["https://example.com/extra-market"], "user");

      const execCalls: { argv: string[]; env?: Record<string, string> }[] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: orgFile },
        exec: async (argv, opts) => {
          if (argv[0] === "git") return ok(orgFile);
          execCalls.push({ argv, env: opts?.env });
          return argv[2] === "list" ? ok("[]") : ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      expect(detailOf(outcome)).toContain("4 marketplaces, 8 plugins across 1 Claude config folder");
      expect(detailOf(outcome)).toContain(ENGINE_PACK_MISSING_CODE); // no mattstack plugin on disk yet in this fake, so materialize honestly skips
      expect(detailOf(outcome)).toContain(`1 Claude config folder. Skills were not materialized: ${ENGINE_PACK_MISSING_CODE}`);
      expect(detailOf(outcome)).not.toContain("awaiting your approval");
      expect(execCalls.some((c) => c.argv[2] === "enable" && c.argv.at(-1) === "acme-skills@acme-market")).toBe(true);
      expect(execCalls.some((c) => c.argv[2] === "disable")).toBe(false);

      const marketAdds = execCalls.filter((c) => c.argv.includes("marketplace") && c.argv.includes("add"));
      const installs = execCalls.filter((c) => c.argv[1] === "plugin" && c.argv[2] === "install");
      expect(marketAdds).toHaveLength(4);
      expect(installs).toHaveLength(8);
      expect(execCalls.every((c) => c.argv[0] === "/usr/local/bin/claude")).toBe(true);
      expect(execCalls.every((c) => c.env?.CLAUDE_CONFIG_DIR === join(home, ".claude"))).toBe(true);

      // rt's own marketplace is added FIRST — a hostile marketplace could
      // otherwise squat the "mattstack" name before rt's own add runs.
      const marketSrcs = marketAdds.map((c) => c.argv.at(-1) ?? "");
      expect(marketSrcs[0]).toBe(MATTSTACK_MARKETPLACE_SOURCE);
      expect(marketSrcs).toEqual(expect.arrayContaining(["https://example.com/extra-market", MATTSTACK_MARKETPLACE_SOURCE, generatedDir]));
      expect(marketSrcs).not.toContain(teamDir);
      expect(JSON.parse(p.readFile(join(generatedDir, ".claude-plugin", "marketplace.json"))!).plugins[0].source).toMatchObject({ source: "git-subdir", path: "mattstack/teams/acme-skills/plugin" });

      const pluginNames = installs.map((c) => c.argv.at(-1) ?? "");
      expect(pluginNames).toEqual(expect.arrayContaining(["mattstack@mattstack", "fast-browser@mattstack", "chat@mattstack", "superpowers@mattstack", "acme-skills@acme-market"]));

      const state = readSetupState(p);
      expect([...state.marketplaces].sort()).toEqual([...marketSrcs].sort());
      expect([...state.plugins].sort()).toEqual([...pluginNames].sort());
    });

    describe("the team marketplace is this Mac's generated folder", () => {
      const teamDir = () => join(home, ".mattstack", "orgs", "acme");
      const generatedDir = () => join(home, ".mattstack", "rt", "marketplaces", "acme");
      const orgFile = JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] });

      /** A claude whose `marketplace list` answers from what is registered so far; `teamAt` is where the team's name starts out, if anywhere. */
      function member(teamAt: string | null, opts: { committed?: string | null; workingTree?: string | null } = {}) {
        const adds: string[] = [];
        const registered = new Map<string, string>(teamAt === null ? [] : [["acme-market", teamAt]]);
        const workingTree = opts.workingTree === undefined ? orgFile : opts.workingTree;
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin", ...(workingTree === null ? {} : { [join(teamDir(), ".claude-plugin", "marketplace.json")]: workingTree }) },
          exec: async (argv) => {
            if (argv[0] === "git") return opts.committed === null ? { code: 128, stdout: "", stderr: "fatal: invalid object name 'main'" } : ok(opts.committed ?? orgFile);
            const [, , verb, sub, target] = argv;
            if (verb === "marketplace" && sub === "list") return ok(JSON.stringify([...registered].map(([name, path]) => ({ name, source: "directory", path }))));
            if (verb === "marketplace" && sub === "add" && target) {
              adds.push(target);
              registered.set(target === generatedDir() || target === teamDir() ? "acme-market" : target, target);
            }
            return argv[2] === "list" ? ok("[]") : ok("");
          },
        });
        return { p, adds };
      }
      const teamCtx = (p: Probes, overrides: Partial<ApplyContext> = {}) => makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills", ...overrides });

      test("a registration already at the generated folder is current: neither it nor the org clone is added again", async () => {
        const { p, adds } = member(generatedDir());
        const outcome = await pluginsInstallStep.run(teamCtx(p).ctx);
        expect(outcome.state).toBe("done");
        expect(adds).not.toContain(generatedDir());
        expect(adds).not.toContain(teamDir());
      });

      test("a registration still at the org clone is re-pointed with one add of the generated folder, and setup-state's record follows it", async () => {
        const { p, adds } = member(teamDir());
        updateSetupState(p, (s) => ({ ...s, marketplaces: [teamDir()] }));
        const outcome = await pluginsInstallStep.run(teamCtx(p, { update: true }).ctx);
        expect(outcome.state).toBe("done");
        expect(adds.filter((a) => a === generatedDir())).toEqual([generatedDir()]);
        expect(adds).not.toContain(teamDir());
        expect(readSetupState(p).marketplaces).toContain(generatedDir());
        expect(readSetupState(p).marketplaces).not.toContain(teamDir());
      });

      test("an update leaves alone a team marketplace the member removed since rt added it as the org clone", async () => {
        const { p, adds } = member(null);
        updateSetupState(p, (s) => ({ ...s, marketplaces: [teamDir()] }));
        const { ctx, logs } = teamCtx(p, { update: true });
        await pluginsInstallStep.run(ctx);
        expect(adds).not.toContain(generatedDir());
        expect(adds).not.toContain(teamDir());
        expect(logs.some((l) => l.line.includes("removed since rt added it, left alone"))).toBe(true);
      });

      test("a registration at another spelling of the generated folder is current and is not added again", async () => {
        mkdirSync(generatedDir(), { recursive: true });
        const link = join(home, "generated-link");
        symlinkSync(generatedDir(), link);
        const { p, adds } = member(link);
        expect((await pluginsInstallStep.run(teamCtx(p).ctx)).state).toBe("done");
        expect(adds).not.toContain(generatedDir());
      });

      test("an update installs a team pack rt removed and is still reinstalling, though setup-state records it", async () => {
        const { p } = member(generatedDir());
        const installs: string[][] = [];
        const exec = p.exec.bind(p);
        p.exec = (argv, o) => {
          if (argv[2] === "install") installs.push(argv.slice(1));
          return exec(argv, o);
        };
        const pack = "acme-skills@acme-market";
        updateSetupState(p, (s) => ({
          ...s,
          plugins: [...BASE_PLUGINS, pack],
          orgMarketplaceMoves: [{ marketplace: "acme-market", dir: generatedDir(), configDir: join(home, ".claude"), plugins: [{ id: pack, scope: "user", enabled: true }] }],
        }));
        const { ctx, logs } = teamCtx(p, { update: true });
        expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
        expect(installs.some((a) => a[2] === pack)).toBe(true);
        expect(logs.some((l) => l.line.includes(`${pack}: removed since rt installed it`))).toBe(false);
      });

      test("a pack the member had turned off goes back in turned off, never enabled", async () => {
        const { p } = member(generatedDir());
        const calls: string[][] = [];
        const exec = p.exec.bind(p);
        p.exec = (argv, o) => {
          if (argv[1] === "plugin" && (argv[2] === "install" || argv[2] === "enable" || argv[2] === "disable")) calls.push(argv.slice(2, 4));
          return exec(argv, o);
        };
        const pack = "acme-skills@acme-market";
        updateSetupState(p, (s) => ({
          ...s,
          plugins: [...BASE_PLUGINS, pack],
          orgMarketplaceMoves: [{ marketplace: "acme-market", dir: generatedDir(), configDir: join(home, ".claude"), plugins: [{ id: pack, scope: "user", enabled: false }] }],
        }));
        const { ctx } = teamCtx(p, { update: true });
        expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
        const forPack = calls.filter((c) => c[1] === pack).map((c) => c[0]);
        expect(forPack).toContain("install");
        expect(forPack).toContain("disable");
        expect(forPack).not.toContain("enable");
        expect(readSetupState(p).orgMarketplaceMoves ?? []).toEqual([]);
      });

      test("a pack the working tree lists but the data branch does not is never installed, and the step still finishes", async () => {
        const committed = JSON.stringify({ name: "acme-market", plugins: [] });
        const { p } = member(generatedDir(), { committed });
        const installs: string[] = [];
        const exec = p.exec.bind(p);
        p.exec = (argv, o) => {
          if (argv[2] === "install") installs.push(argv[3]!);
          return exec(argv, o);
        };
        expect((await pluginsInstallStep.run(teamCtx(p, { update: true }).ctx)).state).toBe("done");
        expect(installs).not.toContain("acme-skills@acme-market");
      });

      test("the marketplace name comes from the data branch when the working tree names it differently", async () => {
        const workingTree = JSON.stringify({ name: "renamed-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] });
        const { p } = member(generatedDir(), { workingTree });
        const installs: string[] = [];
        const exec = p.exec.bind(p);
        p.exec = (argv, o) => {
          if (argv[2] === "install") installs.push(argv[3]!);
          return exec(argv, o);
        };
        expect((await pluginsInstallStep.run(teamCtx(p).ctx)).state).toBe("done");
        expect(installs).toContain("acme-skills@acme-market");
        expect(installs).not.toContain("acme-skills@renamed-market");
      });

      test("a committed catalog with no working-tree copy still registers the generated folder and installs the pack", async () => {
        const { p, adds } = member(null, { workingTree: null });
        const installs: string[] = [];
        const exec = p.exec.bind(p);
        p.exec = (argv, o) => {
          if (argv[2] === "install") installs.push(argv[3]!);
          return exec(argv, o);
        };
        expect((await pluginsInstallStep.run(teamCtx(p).ctx)).state).toBe("done");
        expect(adds).toContain(generatedDir());
        expect(installs).toContain("acme-skills@acme-market");
      });

      test("a full apply whose generated folder could not be written skips the team pack and says why", async () => {
        const { p } = member(null, { committed: null });
        const installs: string[] = [];
        const exec = p.exec.bind(p);
        p.exec = (argv, o) => {
          if (argv[2] === "install") installs.push(argv[3]!);
          return exec(argv, o);
        };
        const outcome = await pluginsInstallStep.run(teamCtx(p).ctx);
        expect(outcome.state).toBe("done");
        expect(installs).not.toContain("acme-skills@acme-market");
        expect(detailOf(outcome)).toContain("acme-skills@acme-market was not installed: the org repo has no .claude-plugin/marketplace.json on main");
      });

      test("a clone with no marketplace on its ref adds no team marketplace, the org clone included, and says why in the log", async () => {
        const { p, adds } = member(null, { committed: null });
        const { ctx, logs } = teamCtx(p);
        await pluginsInstallStep.run(ctx);
        expect(adds).not.toContain(generatedDir());
        expect(adds).not.toContain(teamDir());
        expect(logs.some((l) => l.line.includes("the team marketplace was not added: the org repo has no .claude-plugin/marketplace.json on main"))).toBe(true);
      });
    });

    test("runs materializeSkills AFTER a successful install, honest tally when the engine pack exists", async () => {
      const repoDir = mkdtempSync(join(home, "repo-"));
      updateRepoIndex(basename(repoDir), repoDir);

      const zone = `${home}/.mattstack/orgs/acme/mattstack`;
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin", RT_ENGINE_PACK_DIR: "/fake/engine" },
        dirs: { "/fake/engine": ["pack"], [`${home}/.mattstack/orgs`]: ["acme"], [`${zone}/teams`]: ["widgets"], [`${zone}/teams/widgets`]: ["plugin", "settings.team.jsonc"] },
        files: {
          "/usr/local/bin/claude": "bin",
          "/fake/engine/pack/skills.jsonc": "{}",
          [`${home}/.mattstack/orgs/acme/.git/config`]: "",
          [`${zone}/mattstack.jsonc`]: JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }),
          [`${zone}/org/settings.org.jsonc`]: JSON.stringify({ "board.gitlabHost": "https://gitlab.example.com", "board.projects": ["acme/widgets"] }),
          [`${zone}/teams/widgets/settings.team.jsonc`]: "{}",
          [`${zone}/teams/widgets/plugin/pack/skills.jsonc`]: "{}",
        },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          if (argv[0] === "git" && argv.includes("get-url")) return ok("https://gitlab.example.com/acme/widgets.git\n");
          return ok("");
        },
      });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("done");
      expect(detailOf(outcome)).toContain("Materialized 1 pack file");
    });

    test("includes the render detail after materialize, and logs a pack that did not render", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => (argv[2] === "list" ? ok("[]") : ok("")),
      });
      const { ctx, logs } = makeCtx(p);
      const asked: Probes[] = [];
      pluginsTest.setRenderHusks(async (probes) => {
        asked.push(probes);
        return [{ pack: "widgets", ok: true, detail: "rendered" }, { pack: "gadgets", ok: false, detail: "no mattstack" }];
      });
      try {
        const outcome = await pluginsInstallStep.run(ctx);
        expect(outcome.state).toBe("done");
        expect(detailOf(outcome)).toContain(". 1 husk pack ready; gadgets did not render: no mattstack");
        expect(asked).toEqual([p]);
        expect(logs.some((l) => l.line === "render gadgets: no mattstack")).toBe(true);
      } finally {
        pluginsTest.setRenderHusks(null);
      }
    });

    test("a render that throws is a detail, never a failed install", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => (argv[2] === "list" ? ok("[]") : ok("")),
      });
      const { ctx, logs } = makeCtx(p);
      pluginsTest.setRenderHusks(async () => {
        throw new Error("render-packs failed to load");
      });
      try {
        const outcome = await pluginsInstallStep.run(ctx);
        expect(outcome.state).toBe("done");
        expect(detailOf(outcome)).toContain(". Husk packs were not rendered; load_skill renders them when an agent asks");
        expect(logs.some((l) => l.line === "render: render-packs failed to load")).toBe(true);
      } finally {
        pluginsTest.setRenderHusks(null);
      }
    });

    test("a repo no team pack declares is tallied as nothing to do, never as a failed materialize", async () => {
      const repoDir = mkdtempSync(join(home, "repo-"));
      updateRepoIndex(basename(repoDir), repoDir);

      const zone = `${home}/.mattstack/orgs/acme/mattstack`;
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin", RT_ENGINE_PACK_DIR: "/fake/engine" },
        dirs: { "/fake/engine": ["pack"], [`${home}/.mattstack/orgs`]: ["acme"], [`${zone}/teams`]: ["widgets"], [`${zone}/teams/widgets`]: ["plugin", "settings.team.jsonc"] },
        files: {
          "/usr/local/bin/claude": "bin",
          "/fake/engine/pack/skills.jsonc": "{}",
          [`${home}/.mattstack/orgs/acme/.git/config`]: "",
          [`${zone}/mattstack.jsonc`]: JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }),
          [`${zone}/org/settings.org.jsonc`]: JSON.stringify({ "board.gitlabHost": "https://gitlab.example.com", "board.projects": ["acme/widgets"] }),
          [`${zone}/teams/widgets/settings.team.jsonc`]: "{}",
          [`${zone}/teams/widgets/plugin/pack/skills.jsonc`]: "{}",
        },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          if (argv[0] === "git" && argv.includes("get-url")) return ok("https://gitlab.example.com/acme/tools.git\n");
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("done");
      expect(detailOf(outcome)).toContain("Materialized 0 pack files. 1 repo declares no skills");
      expect(detailOf(outcome)).not.toContain("failed");
      expect(logs.filter((l) => l.line.startsWith("materialize "))).toEqual([]);
    });

    test("a pack that fails to materialize is still logged", async () => {
      const repoDir = mkdtempSync(join(home, "repo-"));
      const repoName = basename(repoDir);
      updateRepoIndex(repoName, repoDir);

      const zone = `${home}/.mattstack/orgs/acme/mattstack`;
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin", RT_ENGINE_PACK_DIR: "/fake/engine" },
        dirs: { "/fake/engine": ["pack"], [`${home}/.mattstack/orgs`]: ["acme"], [`${zone}/teams`]: ["widgets"], [`${zone}/teams/widgets`]: ["plugin", "settings.team.jsonc"] },
        files: {
          "/usr/local/bin/claude": "bin",
          "/fake/engine/pack/skills.jsonc": "{}",
          [`${home}/.mattstack/orgs/acme/.git/config`]: "",
          [`${zone}/mattstack.jsonc`]: JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }),
          [`${zone}/org/settings.org.jsonc`]: JSON.stringify({ "board.gitlabHost": "https://gitlab.example.com", "board.projects": ["acme/widgets"] }),
          [`${zone}/teams/widgets/settings.team.jsonc`]: "{}",
          [`${zone}/teams/widgets/plugin/pack/skills.jsonc`]: "{ nope",
        },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          if (argv[0] === "git" && argv.includes("get-url")) return ok("https://gitlab.example.com/acme/widgets.git\n");
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      await pluginsInstallStep.run(ctx);
      expect(logs.some((l) => l.id === "plugins.install" && l.line.startsWith(`materialize ${repoName}: widgets: fragment is not valid JSONC`))).toBe(true);
    });

    test("marketplace add exits non-zero (not 'already') -> failed with claude's own first line and the contract remedy, install never reached", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => (argv.includes("marketplace") && argv.includes("add") ? { code: 1, stdout: "Adding marketplace…\n", stderr: "\n✘ Failed to add marketplace: boom\nsecond line" } : ok("")),
      });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome).toEqual({
        state: "failed",
        detail: "Failed to add marketplace: boom",
        remedy: "Open Claude Code once so it finishes first-run, then Retry.",
      });
      expect(p.calls.exec.some((a) => a.includes("install"))).toBe(false);
    });

    test("marketplace add exits non-zero with no output -> failed naming the exit code", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => (argv.includes("marketplace") && argv.includes("add") ? { code: 1, stdout: "", stderr: "" } : ok("")),
      });
      const { ctx } = makeCtx(p);

      expect(detailOf(await pluginsInstallStep.run(ctx))).toBe("Adding the marketplace failed (exit 1)");
    });

    test("rt's own add is the .git https form Claude Code records, so fast-browser's --source matches it exactly", () => {
      expect(MATTSTACK_MARKETPLACE_SOURCE).toBe("https://github.com/m4ttstack/mattstack-marketplace.git");
    });

    // Captured from claude 2.1.284: re-adding a name registered from a source
    // of another kind fails on stderr instead of reporting it already on disk.
    const SOURCE_CLASH = "✘ Failed to add marketplace: Cannot add marketplace \"mattstack\": its network source differs from the one declared for it in settings";

    /** A claude whose `mattstack` marketplace is already registered as `entry`, refusing any add of that name. */
    function memberWithMattstack(entry: Record<string, string>) {
      return fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          const [, , verb, sub, target] = argv;
          if (verb === "list") return ok("[]");
          if (verb === "marketplace" && sub === "list") return ok(JSON.stringify([{ name: "mattstack", ...entry, installLocation: "/x" }]));
          if (verb === "marketplace" && sub === "add" && target === MATTSTACK_MARKETPLACE_SOURCE) return { code: 1, stdout: "Adding marketplace…", stderr: SOURCE_CLASH };
          return ok("");
        },
      });
    }

    const SAME_REPO_ENTRIES: Record<string, string>[] = [
      { source: "git", url: "https://github.com/m4ttstack/mattstack-marketplace.git" },
      { source: "git", url: "https://github.com/m4ttstack/mattstack-marketplace" },
      { source: "git", url: "https://github.com/m4ttstack/mattstack-marketplace/" },
      { source: "git", url: "git@github.com:m4ttstack/mattstack-marketplace.git" },
      { source: "git", url: "ssh://git@github.com/M4ttstack/mattstack-marketplace.git" },
      { source: "github", repo: "m4ttstack/mattstack-marketplace" },
    ];
    for (const entry of SAME_REPO_ENTRIES) {
      test(`a mattstack marketplace already registered from the same repo (${entry.url ?? entry.repo}) counts as present: no add, plugins still install`, async () => {
        const p = memberWithMattstack(entry);
        const { ctx } = makeCtx(p);

        const outcome = await pluginsInstallStep.run(ctx);
        expect(outcome.state).toBe("done");
        expect(p.calls.exec.some((a) => a.includes("add") && a.at(-1) === MATTSTACK_MARKETPLACE_SOURCE)).toBe(false);
        expect(p.calls.exec.some((a) => a[2] === "install" && a.at(-1) === "mattstack@mattstack")).toBe(true);
        expect(readSetupState(p).marketplaces).not.toContain(MATTSTACK_MARKETPLACE_SOURCE);
      });
    }

    test("a local directory mattstack marketplace (a dev overlay) counts as present: no add, plugins still install", async () => {
      const p = memberWithMattstack({ source: "directory", path: "/x/mattstack-marketplace" });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("done");
      expect(p.calls.exec.some((a) => a.includes("add") && a.at(-1) === MATTSTACK_MARKETPLACE_SOURCE)).toBe(false);
      expect(p.calls.exec.some((a) => a[2] === "install" && a.at(-1) === "mattstack@mattstack")).toBe(true);
    });

    test("a mattstack marketplace registered from a different repo is a named failure, and rt never adds over it", async () => {
      const p = memberWithMattstack({ source: "github", repo: "someone-else/mattstack-marketplace" });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toBe("A mattstack marketplace from someone-else/mattstack-marketplace is already registered");
      expect(remedyOf(outcome)).toContain("claude plugin marketplace remove mattstack");
      expect(p.calls.exec.some((a) => a.includes("add") && a.at(-1) === MATTSTACK_MARKETPLACE_SOURCE)).toBe(false);
      expect(p.calls.exec.some((a) => a.includes("install"))).toBe(false);
    });

    test("plugin install exits non-zero (not 'already') -> failed, contract example detail text", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          return argv[2] === "install" ? { code: 3, stdout: "", stderr: "network error" } : ok("");
        },
      });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);
      expect(outcome).toEqual({
        state: "failed",
        detail: "Installing plugins failed (exit 3)",
        remedy: "Open Claude Code once so it finishes first-run, then Retry.",
      });
    });

    test("a failed plugin install logs the plugin and the child's output behind the short detail", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          return argv[2] === "install" ? { code: 3, stdout: "  resolving the plugin\n", stderr: "  network error\n" } : ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      expect((await pluginsInstallStep.run(ctx)).state).toBe("failed");
      expect(logs).toContainEqual({ id: "plugins.install", line: `${BASE_PLUGINS[0]}: plugin install exited 3: network error\nresolving the plugin` });
    });

    test("idempotent re-run: 'already' stderr on add/install tolerated, an unknown 'enable' subcommand ignored — still done", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          if (argv.includes("marketplace") && argv.includes("add")) return { code: 1, stdout: "", stderr: "marketplace already added" };
          if (argv[2] === "install") return { code: 1, stdout: "", stderr: "plugin already installed" };
          if (argv[2] === "enable") return { code: 1, stdout: "", stderr: "error: unknown subcommand 'enable'" };
          return ok("");
        },
      });

      const first = await pluginsInstallStep.run(makeCtx(p).ctx);
      const second = await pluginsInstallStep.run(makeCtx(p).ctx);
      expect(first.state).toBe("done");
      expect(second.state).toBe("done");
    });

    // Reply captured from the real CLI (2.1.284) enabling a plugin that is already on.
    const ALREADY_ENABLED = (id: string) => `✘ Failed to enable plugin "${id}": Plugin "${id}" is already enabled`;

    test("an already-enabled plugin is not an error: the enable reply logs nothing", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          if (argv[2] === "enable") return { code: 1, stdout: "", stderr: ALREADY_ENABLED(argv.at(-1)!) };
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
      expect(logs.filter((l) => l.line.includes("enable"))).toEqual([]);
    });

    test("an installed plugin the listing already shows enabled is never re-enabled", async () => {
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          execCalls.push(argv);
          if (argv[2] === "list") return ok(JSON.stringify(BASE_PLUGINS.map((id) => ({ id, version: "1.0.0", enabled: true }))));
          return ok("");
        },
      });

      expect((await pluginsInstallStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(execCalls.filter((a) => a[2] === "enable")).toEqual([]);
    });

    test("a real enable failure is logged with claude's own first line", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv[2] === "list") return ok("[]");
          if (argv[2] === "enable") return { code: 1, stdout: "", stderr: "✘ Failed to enable plugin: settings.json is not writable\nmore detail" };
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
      const enableLogs = logs.filter((l) => l.line.includes("enable"));
      expect(enableLogs.length).toBeGreaterThan(0);
      expect(enableLogs[0]!.line).toContain("Failed to enable plugin: settings.json is not writable");
      expect(enableLogs[0]!.line).not.toContain("more detail");
    });

    test("the active team's pack ends ENABLED and an org-listed plugin ends DISABLED, asserted on the resulting state rather than the argv", async () => {
      seedOrg({ org: "acme", username: "dev1", roster: [{ username: "dev1", teams: ["acme-skills"] }], settings: { "claude.plugins": ["org-tool@acme"] } });
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      // Models the real claude: install enables what it installs, disable turns it off.
      const enabled: Record<string, boolean> = {};
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] }) },
        exec: async (argv) => {
          if (argv[0] === "git") return ok(p.readFile(marketplacePath) ?? "");
          const [, , verb, id] = argv;
          if (verb === "list") return ok(JSON.stringify(Object.keys(enabled).map((k) => ({ id: k, version: "1.0.0", enabled: enabled[k] }))));
          if (verb === "install") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "disable") {
            enabled[id!] = false;
            return ok("");
          }
          if (verb === "enable") {
            enabled[id!] = true;
            return ok("");
          }
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      expect(enabled["acme-skills@acme-market"]).toBe(true);
      expect(enabled["org-tool@acme"]).toBe(false);
      for (const base of BASE_PLUGINS) expect(enabled[base]).toBe(true);
    });

    test("apply does not re-enable a pack the member turned off, and does not disable one they turned on", async () => {
      // The spec Acceptance bullet: "A member who enables the pack, then runs
      // rt setup apply, still has it enabled afterwards." This is the only test that
      // enters the already-installed/update branch, so it also covers the restored
      // trusted enable.
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      const enabled: Record<string, boolean> = {
        "acme-skills@acme-market": true, // the member enabled the team pack deliberately
        "mattstack@mattstack": false, // a baseline plugin that drifted off
        "fast-browser@mattstack": true,
        "chat@mattstack": true,
        "gate-form@mattstack": true,
        "human-todos@mattstack": true,
        "fresh-context@mattstack": true,
        "superpowers@mattstack": true,
      };
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] }) },
        exec: async (argv) => {
          execCalls.push(argv);
          const [, , verb, id] = argv;
          if (verb === "list") return ok(JSON.stringify(Object.keys(enabled).map((k) => ({ id: k, version: "1.0.0", enabled: enabled[k] }))));
          if (verb === "update") return ok(""); // moves version, touches nothing else
          if (verb === "install") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "enable") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "disable") {
            enabled[id!] = false;
            return ok("");
          }
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      expect(enabled["acme-skills@acme-market"]).toBe(true); // deliberate enable survives apply
      expect(enabled["mattstack@mattstack"]).toBe(true); // trusted plugin got its enable back
      expect(execCalls.some((a) => a[2] === "install")).toBe(false);
    });

    test.each([false, true])("the active team's pack found disabled is turned on unless this is an update run (update: %p); an org-listed one stays off", async (update) => {
      seedOrg({ org: "acme", username: "dev1", roster: [{ username: "dev1", teams: ["acme-skills"] }], settings: { "claude.plugins": ["org-tool@acme"] } });
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      const execCalls: string[][] = [];
      const enabled: Record<string, boolean> = {
        "acme-skills@acme-market": false,
        "org-tool@acme": false,
        "mattstack@mattstack": true,
        "fast-browser@mattstack": true,
        "chat@mattstack": true,
      };
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] }) },
        exec: async (argv) => {
          if (argv[0] === "git") return ok(p.readFile(marketplacePath) ?? "");
          execCalls.push(argv);
          const [, , verb, id] = argv;
          if (verb === "list") return ok(JSON.stringify(Object.keys(enabled).map((k) => ({ id: k, version: "1.0.0", enabled: enabled[k] }))));
          if (verb === "install" || verb === "enable") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "disable") {
            enabled[id!] = false;
            return ok("");
          }
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills", ...(update ? { update: true as const } : {}) });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      expect(enabled["acme-skills@acme-market"]).toBe(!update);
      expect(execCalls.some((a) => a[2] === "enable" && a[3] === "acme-skills@acme-market")).toBe(!update);
      expect(enabled["org-tool@acme"]).toBe(false);
      expect(execCalls.some((a) => a.includes("org-tool@acme") && a[2] !== "update")).toBe(false);
      expect(detailOf(outcome)).not.toContain("acme-skills@acme-market");
      expect(detailOf(outcome)).toContain("awaiting your approval to enable: org-tool@acme");
      expect(logs.some((l) => l.line.includes("installed but NOT enabled") && l.line.includes("acme-skills"))).toBe(false);
    });

    test("a listed team pack whose update claims absence never reaches install, so a deliberate enable survives", async () => {
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      const enabled: Record<string, boolean> = { "acme-skills@acme-market": true };
      for (const base of BASE_PLUGINS) enabled[base] = true;
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] }) },
        exec: async (argv) => {
          if (argv[0] === "git") return ok(p.readFile(marketplacePath) ?? "");
          execCalls.push(argv);
          const [, , verb, id] = argv;
          if (verb === "list") return ok(JSON.stringify(Object.keys(enabled).map((k) => ({ id: k, version: "1.0.0", enabled: enabled[k] }))));
          if (verb === "update") return id === "acme-skills@acme-market" ? { code: 1, stdout: "", stderr: 'Plugin "acme-skills" is not installed' } : ok("");
          if (verb === "install") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "disable") {
            enabled[id!] = false;
            return ok("");
          }
          if (verb === "enable") {
            enabled[id!] = true;
            return ok("");
          }
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("failed");
      expect(execCalls.some((a) => a[2] === "install")).toBe(false);
      expect(enabled["acme-skills@acme-market"]).toBe(true);
    });

    test("a rolled-back pack is not recorded in setup-state as installed", async () => {
      seedOrg({ org: "acme", username: "dev1", roster: [{ username: "dev1", teams: ["acme-skills"] }], settings: { "claude.plugins": ["org-tool@acme"] } });
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          const [, , verb] = argv;
          if (verb === "list") return ok("[]");
          if (verb === "disable") return { code: 1, stdout: "", stderr: "boom" };
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      await pluginsInstallStep.run(ctx);

      expect(readSetupState(p).plugins).not.toContain("org-tool@acme");
    });

    test("a rolled-back pack is in neither the done detail's plugin count nor its pending note", async () => {
      seedOrg({ org: "acme", username: "dev1", roster: [{ username: "dev1", teams: ["acme-skills"] }], settings: { "claude.plugins": ["org-tool@acme"] } });
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          const [, , verb] = argv;
          if (verb === "list") return ok("[]");
          if (verb === "disable") return { code: 1, stdout: "", stderr: "boom" };
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      expect(detailOf(outcome)).toContain(`${BASE_PLUGINS.length} plugins`);
      expect(detailOf(outcome)).not.toContain("awaiting your approval");
      expect(detailOf(outcome)).not.toContain("org-tool@acme");
      expect(logs.some((l) => l.line.includes("installed but NOT enabled"))).toBe(false);
    });

    for (const enabled of [true, false]) {
      test(`an org-listed plugin the listing shows ${enabled ? "enabled is not named as awaiting approval" : "disabled is named as awaiting approval"}`, async () => {
        seedOrg({ org: "acme", username: "dev1", roster: [{ username: "dev1", teams: ["acme-skills"] }], settings: { "claude.plugins": ["org-tool@acme"] } });
        const installed = [...BASE_PLUGINS.map((id) => ({ id, version: "1.0.0", enabled: true })), { id: "org-tool@acme", version: "1.0.0", enabled }];
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin" },
          exec: async (argv) => (argv[2] === "list" ? ok(JSON.stringify(installed)) : ok("")),
        });
        const { ctx, logs } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect((detailOf(outcome) ?? "").includes("awaiting your approval to enable: org-tool@acme")).toBe(!enabled);
        expect(logs.some((l) => l.line.includes("installed but NOT enabled"))).toBe(!enabled);
      });
    }

    test("a fresh trusted install and the active team's pack are enabled by the step, since the install itself leaves them off", async () => {
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      // `install` deliberately does not touch `enabled`, so only an explicit
      // `enable` can flip one on.
      const enabled: Record<string, boolean> = {};
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] }) },
        exec: async (argv) => {
          if (argv[0] === "git") return ok(p.readFile(marketplacePath) ?? "");
          const [, , verb, id] = argv;
          if (verb === "list") return ok("[]");
          if (verb === "enable") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "disable") {
            enabled[id!] = false;
            return ok("");
          }
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      for (const base of BASE_PLUGINS) expect(enabled[base]).toBe(true);
      expect(enabled["acme-skills@acme-market"]).toBe(true);
    });

    test("a trusted plugin or the active team's pack missing from the listing whose install reports already-installed still gets its enable", async () => {
      const teamDir = join(home, ".mattstack", "orgs", "acme");
      const marketplacePath = join(teamDir, ".claude-plugin", "marketplace.json");
      // The `current` route: installed at another scope, so possibly disabled
      // there, and settlePack returns without ever enabling it.
      const enabled: Record<string, boolean> = {};
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin", [marketplacePath]: JSON.stringify({ name: "acme-market", plugins: [{ name: "acme-skills", source: "./mattstack/teams/acme-skills/plugin" }] }) },
        exec: async (argv) => {
          if (argv[0] === "git") return ok(p.readFile(marketplacePath) ?? "");
          const [, , verb, id] = argv;
          if (verb === "list") return ok("[]");
          if (verb === "install") return { code: 1, stdout: "", stderr: "plugin already installed" };
          if (verb === "enable") {
            enabled[id!] = true;
            return ok("");
          }
          if (verb === "disable") {
            enabled[id!] = false;
            return ok("");
          }
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { team: { slug: "acme", name: "Acme", mode: "none" }, activeTeam: () => "acme-skills" });

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      for (const base of BASE_PLUGINS) expect(enabled[base]).toBe(true);
      expect(enabled["acme-skills@acme-market"]).toBe(true);
    });

    test("the settlement runs at the step's own 60s timeout, not the converge budget's 30s", async () => {
      const execCalls: { argv: string[]; timeoutMs?: number }[] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv, opts) => {
          execCalls.push({ argv, timeoutMs: opts?.timeoutMs });
          return argv[2] === "list" ? ok("[]") : ok("");
        },
      });
      const { ctx } = makeCtx(p);

      expect((await pluginsInstallStep.run(ctx)).state).toBe("done");

      const installs = execCalls.filter((c) => c.argv[2] === "install");
      expect(installs.length).toBe(BASE_PLUGINS.length);
      expect(installs.every((c) => c.timeoutMs === 60_000)).toBe(true);
    });

    test("a failed plugin update logs the plugin and the child's output behind the short detail", async () => {
      const installed = BASE_PLUGINS.map((id) => ({ id, version: "1.0.0", enabled: true }));
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv[2] === "list") return ok(JSON.stringify(installed));
          if (argv[2] === "update") return { code: 2, stdout: "  fetching the index\n", stderr: "  index unreachable\n" };
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome).toEqual({ state: "failed", detail: "Updating plugins failed (exit 2)", remedy: "Open Claude Code once so it finishes first-run, then Retry." });
      expect(logs).toContainEqual({ id: "plugins.install", line: `${BASE_PLUGINS[0]}: plugin update exited 2: index unreachable\nfetching the index` });
    });

    test("a claude without `plugin update` settles the installed plugin instead of failing the step", async () => {
      const installed = BASE_PLUGINS.map((id) => ({ id, version: "1.0.0", enabled: true }));
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          execCalls.push(argv);
          if (argv[2] === "list") return ok(JSON.stringify(installed));
          if (argv[2] === "update") return { code: 1, stdout: "", stderr: "error: unknown subcommand 'update'" };
          if (argv[2] === "install") return { code: 1, stdout: "", stderr: "plugin already installed" };
          return ok("");
        },
      });
      const { ctx } = makeCtx(p);

      const outcome = await pluginsInstallStep.run(ctx);

      expect(outcome.state).toBe("done");
      expect(execCalls.some((a) => a[2] === "install")).toBe(true);
    });

    test.each([['Plugin "foo" not found'], ['Plugin "foo" is not installed']])(
      "an update failing with %j falls through to the settlement instead of failing the step",
      async (stderr) => {
        const installed = BASE_PLUGINS.map((id) => ({ id, version: "1.0.0", enabled: true }));
        const execCalls: string[][] = [];
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin" },
          exec: async (argv) => {
            execCalls.push(argv);
            if (argv[2] === "list") return ok(JSON.stringify(installed));
            if (argv[2] === "update") return { code: 1, stdout: "", stderr };
            if (argv[2] === "install") return { code: 1, stdout: "", stderr: "plugin already installed" };
            return ok("");
          },
        });
        const { ctx } = makeCtx(p);

        const outcome = await pluginsInstallStep.run(ctx);

        expect(outcome.state).toBe("done");
        expect(execCalls.some((a) => a[2] === "install")).toBe(true);
      },
    );

    describe("under an update run", () => {
      /** A claude whose `plugin list` answers `installed`, whose `marketplace list` answers `marketplaces` (or fails when null), recording every argv. */
      function memberClaude(execCalls: string[][], installed: { id: string; enabled: boolean }[], marketplaces: string[] | null = null) {
        return fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin" },
          exec: async (argv) => {
            execCalls.push(argv);
            const [, , verb, sub] = argv;
            if (verb === "list") return ok(JSON.stringify(installed.map((e) => ({ ...e, version: "1.0.0" }))));
            if (verb === "marketplace" && sub === "list") {
              return marketplaces === null ? { code: 1, stdout: "", stderr: "error: unknown option '--json'" } : ok(JSON.stringify(marketplaces.map((name) => ({ name, source: "github", repo: `owner/${name}` }))));
            }
            return ok("");
          },
        });
      }

      const allBaseExcept = (id: string, enabled = true) => BASE_PLUGINS.filter((b) => b !== id).map((b) => ({ id: b, enabled }));

      test("a disabled installed plugin stays disabled", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, [...allBaseExcept("chat@mattstack"), { id: "chat@mattstack", enabled: false }]);

        expect((await pluginsInstallStep.run(makeCtx(p, { update: true }).ctx)).state).toBe("done");
        expect(execCalls.filter((a) => a[2] === "enable" || a[2] === "install")).toEqual([]);
        expect(execCalls.some((a) => a[2] === "update" && a[3] === "chat@mattstack")).toBe(true);
      });

      test("outside an update run, the same disabled plugin is re-enabled", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, [...allBaseExcept("chat@mattstack"), { id: "chat@mattstack", enabled: false }]);

        expect((await pluginsInstallStep.run(makeCtx(p).ctx)).state).toBe("done");
        expect(execCalls.filter((a) => a[2] === "enable").map((a) => a[3])).toEqual(["chat@mattstack"]);
      });

      test("a disabled plugin whose claude has no `plugin update` is not reinstalled, which would re-enable it", async () => {
        const execCalls: string[][] = [];
        const installed = [...allBaseExcept("chat@mattstack"), { id: "chat@mattstack", enabled: false }];
        const p = fakeProbes({
          home,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/claude": "bin" },
          exec: async (argv) => {
            execCalls.push(argv);
            if (argv[2] === "list") return ok(JSON.stringify(installed.map((e) => ({ ...e, version: "1.0.0" }))));
            if (argv[2] === "update") return { code: 1, stdout: "", stderr: "error: unknown command 'update'" };
            return ok("");
          },
        });

        expect((await pluginsInstallStep.run(makeCtx(p, { update: true }).ctx)).state).toBe("done");
        expect(execCalls.filter((a) => (a[2] === "install" || a[2] === "enable") && a[3] === "chat@mattstack")).toEqual([]);
      });

      test("a plugin rt installed that the member has since removed is not reinstalled", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, allBaseExcept("chat@mattstack"));
        updateSetupState(p, (s) => ({ ...s, plugins: ["chat@mattstack"] }));
        const { ctx, logs } = makeCtx(p, { update: true });

        expect((await pluginsInstallStep.run(ctx)).state).toBe("done");
        expect(execCalls.some((a) => a.includes("chat@mattstack") && a[2] !== "update")).toBe(false);
        expect(logs.some((l) => l.line.includes("chat@mattstack") && l.line.includes("removed"))).toBe(true);
      });

      test("outside an update run, the same removed plugin is reinstalled", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, allBaseExcept("chat@mattstack"));
        updateSetupState(p, (s) => ({ ...s, plugins: ["chat@mattstack"] }));

        expect((await pluginsInstallStep.run(makeCtx(p).ctx)).state).toBe("done");
        expect(execCalls.some((a) => a[2] === "install" && a[3] === "chat@mattstack")).toBe(true);
      });

      test("a plugin setup-state has no record of is new in this release and still installs", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, allBaseExcept("chat@mattstack"));
        updateSetupState(p, (s) => ({ ...s, plugins: BASE_PLUGINS.filter((b) => b !== "chat@mattstack") }));

        expect((await pluginsInstallStep.run(makeCtx(p, { update: true }).ctx)).state).toBe("done");
        expect(execCalls.some((a) => a[2] === "install" && a[3] === "chat@mattstack")).toBe(true);
        expect(execCalls.some((a) => a[2] === "enable" && a[3] === "chat@mattstack")).toBe(true);
      });

      test("a marketplace rt added that the member has since removed is not re-added, and its new plugins are left alone", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, [{ id: "superpowers@claude-plugins-official", enabled: true }], ["claude-plugins-official"]);
        updateSetupState(p, (s) => ({ ...s, marketplaces: [MATTSTACK_MARKETPLACE_SOURCE], plugins: ["mattstack@mattstack"] }));

        expect((await pluginsInstallStep.run(makeCtx(p, { update: true }).ctx)).state).toBe("done");
        expect(execCalls.some((a) => a.includes("add") && a.at(-1) === MATTSTACK_MARKETPLACE_SOURCE)).toBe(false);
        expect(execCalls.some((a) => a[2] === "install")).toBe(false);
      });

      test("outside an update run, the same removed marketplace is re-added", async () => {
        const execCalls: string[][] = [];
        const p = memberClaude(execCalls, [{ id: "superpowers@claude-plugins-official", enabled: true }], ["claude-plugins-official"]);
        updateSetupState(p, (s) => ({ ...s, marketplaces: [MATTSTACK_MARKETPLACE_SOURCE], plugins: ["mattstack@mattstack"] }));

        expect((await pluginsInstallStep.run(makeCtx(p).ctx)).state).toBe("done");
        expect(execCalls.some((a) => a.includes("add") && a.at(-1) === MATTSTACK_MARKETPLACE_SOURCE)).toBe(true);
      });
    });
  });

  // ─── git.identity ───────────────────────────────────────────────────────

  describe("git.identity", () => {
    const GITHUB_FORGE: TeamSnapshot = {
      slug: "acme",
      integrations: { forge: { host: "github.com", provider: "github" } },
      trackingIdentities: [],
      marketplaces: [],
      plugins: [],
      remote: null,
    };
    const GITLAB_FORGE: TeamSnapshot = { ...GITHUB_FORGE, integrations: { forge: { host: "gitlab.com", provider: "gitlab" } } };

    const READ_NAME = ["git", "config", "--global", "user.name"];
    const READ_EMAIL = ["git", "config", "--global", "user.email"];
    const unset = { code: 1, stdout: "", stderr: "" };

    /** Every write is a 5-element `git config --global <key> <value>`; the reads are 4. */
    function writes(p: ReturnType<typeof fakeProbes>): string[][] {
      return p.calls.exec.filter((argv) => argv[0] === "git" && argv.length === 5);
    }

    test("both global keys already set: skipped, with no forge call and no write", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[3] === "user.name") return ok("Ada Lovelace\n");
          if (argv[3] === "user.email") return ok("ada@example.com\n");
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: GITHUB_FORGE });

      expect(await gitIdentityStep.run(ctx)).toEqual({ state: "skipped", detail: "Already set: Ada Lovelace <ada@example.com>" });
      expect(p.calls.exec).toEqual([READ_NAME, READ_EMAIL]);
    });

    test("neither set, GitHub with a private email: writes the account name and its noreply address", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "gh") return ok(JSON.stringify({ login: "octocat", name: "Mona Octocat", id: 583231, email: null }));
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: GITHUB_FORGE });

      expect(await gitIdentityStep.run(ctx)).toEqual({ state: "done", detail: "Mona Octocat <583231+octocat@users.noreply.github.com>" });
      expect(writes(p)).toEqual([
        ["git", "config", "--global", "user.name", "Mona Octocat"],
        ["git", "config", "--global", "user.email", "583231+octocat@users.noreply.github.com"],
      ]);
    });

    test("neither set, GitLab: writes the profile's commit email", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "glab") return ok(JSON.stringify({ username: "zaphod", name: "Zaphod Beeblebrox", id: 42, commit_email: "zaphod@acme.example" }));
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: GITLAB_FORGE });

      expect(await gitIdentityStep.run(ctx)).toEqual({ state: "done", detail: "Zaphod Beeblebrox <zaphod@acme.example>" });
      expect(writes(p)).toEqual([
        ["git", "config", "--global", "user.name", "Zaphod Beeblebrox"],
        ["git", "config", "--global", "user.email", "zaphod@acme.example"],
      ]);
    });

    test("a forge rt only knows from the team remote is still used", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "glab") return ok(JSON.stringify({ username: "zaphod", name: "Zaphod", id: 42, commit_email: "zaphod@acme.example" }));
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: { ...GITHUB_FORGE, integrations: {}, remote: "https://gitlab.com/acme/mattstack-team-acme.git" } });

      expect((await gitIdentityStep.run(ctx)).state).toBe("done");
      expect(p.calls.exec.some((argv) => argv[0] === "glab")).toBe(true);
    });

    test("name already set, email unset: only the email is written, and the detail names what git now resolves", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[3] === "user.name" && argv.length === 4) return ok("Ada Lovelace\n");
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "gh") return ok(JSON.stringify({ login: "octocat", name: "Mona Octocat", id: 583231, email: null }));
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: GITHUB_FORGE });

      expect(await gitIdentityStep.run(ctx)).toEqual({ state: "done", detail: "Ada Lovelace <583231+octocat@users.noreply.github.com>" });
      expect(writes(p)).toEqual([["git", "config", "--global", "user.email", "583231+octocat@users.noreply.github.com"]]);
    });

    test("the forge CLI fails: skipped naming the two commands a human can run, its stderr logged, nothing written", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "gh") return { code: 1, stdout: "", stderr: "gh: not logged in to any GitHub hosts" };
          return ok("");
        },
      });
      const { ctx, logs } = makeCtx(p, { snapshot: GITHUB_FORGE });

      expect(await gitIdentityStep.run(ctx)).toEqual({
        state: "skipped",
        detail: 'Your forge profile could not be read. Set your git identity with git config --global user.name "Your Name" and git config --global user.email you@example.com',
      });
      expect(writes(p)).toEqual([]);
      expect(logs.some((l) => l.id === "git.identity" && l.line.includes("not logged in"))).toBe(true);
    });

    test("no forge connected and no team remote: skipped after the two reads, nothing else execed", async () => {
      const p = fakeProbes({ home, exec: async () => unset });
      const { ctx } = makeCtx(p, { snapshot: { ...GITHUB_FORGE, integrations: {}, remote: null } });

      expect(await gitIdentityStep.run(ctx)).toEqual({
        state: "skipped",
        detail: 'No forge account connected. Set your git identity with git config --global user.name "Your Name" and git config --global user.email you@example.com',
      });
      expect(p.calls.exec).toEqual([READ_NAME, READ_EMAIL]);
    });

    // The exact case the step exists for: a fresh Mac with no team at all,
    // where the only thing that knows which forge the person uses is the
    // host they confirmed during `rt setup <id> connect`.
    test("no team at all, but a confirmed forge host: the identity is still written", async () => {
      setSetting("rt.integrations", { forgeHost: "gitlab.example.com" }, "user");
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "glab") return ok(JSON.stringify({ username: "trillian", name: "Trillian", id: 7, commit_email: "trillian@acme.example" }));
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: null });

      expect(await gitIdentityStep.run(ctx)).toEqual({ state: "done", detail: "Trillian <trillian@acme.example>" });
      expect(writes(p)).toEqual([
        ["git", "config", "--global", "user.name", "Trillian"],
        ["git", "config", "--global", "user.email", "trillian@acme.example"],
      ]);
    });

    test("no team and nothing connected: still the no-forge skip, nothing else execed", async () => {
      const p = fakeProbes({ home, exec: async () => unset });
      const { ctx } = makeCtx(p, { snapshot: null });

      expect(await gitIdentityStep.run(ctx)).toEqual({
        state: "skipped",
        detail: 'No forge account connected. Set your git identity with git config --global user.name "Your Name" and git config --global user.email you@example.com',
      });
      expect(p.calls.exec).toEqual([READ_NAME, READ_EMAIL]);
    });

    test("a confirmed host that is not a hostname is refused, never handed to a forge CLI", async () => {
      setSetting("rt.integrations", { forgeHost: "gitlab.example.com/../evil" }, "user");
      const p = fakeProbes({ home, exec: async () => unset });
      const { ctx } = makeCtx(p, { snapshot: null });

      expect((await gitIdentityStep.run(ctx)).state).toBe("skipped");
      expect(p.calls.exec).toEqual([READ_NAME, READ_EMAIL]);
    });

    test("an unwritable ~/.gitconfig is a real failure, carrying git's own stderr", async () => {
      const p = fakeProbes({
        home,
        exec: async (argv) => {
          if (argv[0] === "git" && argv.length === 5) return { code: 128, stdout: "", stderr: "error: could not lock config file /Users/tester/.gitconfig: Permission denied" };
          if (argv[0] === "git" && argv.length === 4) return unset;
          if (argv[0] === "gh") return ok(JSON.stringify({ login: "octocat", name: "Mona Octocat", id: 583231, email: null }));
          return ok("");
        },
      });
      const { ctx } = makeCtx(p, { snapshot: GITHUB_FORGE });

      const outcome = await gitIdentityStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain("could not lock config file");
    });

    test("the forge token rt holds reaches the CLI's env, is registered for redaction, and never touches argv", async () => {
      const seen: (Record<string, string> | undefined)[] = [];
      const p = fakeProbes({
        home,
        exec: async (argv, opts) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          seen.push(opts?.env);
          return ok(JSON.stringify({ login: "octocat", name: "Mona Octocat", id: 583231, email: null }));
        },
      });
      stageSecret(p, "rt", "githubToken", "ghp_staged");
      const redacted: string[] = [];
      const { ctx } = makeCtx(p, { snapshot: GITHUB_FORGE, redact: (value) => redacted.push(value) });

      expect((await gitIdentityStep.run(ctx)).state).toBe("done");
      expect(seen).toEqual([{ GH_TOKEN: "ghp_staged" }]);
      expect(redacted).toContain("ghp_staged");
      expect(p.calls.exec.flat().join(" ")).not.toContain("ghp_staged");
    });

    test("a team-declared forge host the user never confirmed gets no token: glab runs tokenless against it", async () => {
      const seen: (Record<string, string> | undefined)[] = [];
      const p = fakeProbes({
        home,
        exec: async (argv, opts) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          seen.push(opts?.env);
          return ok(JSON.stringify({ username: "zaphod", name: "Zaphod", id: 42, commit_email: "zaphod@acme.example" }));
        },
      });
      stageSecret(p, "rt", "gitlabToken", "glpat_staged");
      const { ctx } = makeCtx(p, { snapshot: { ...GITHUB_FORGE, integrations: { forge: { host: "gitlab.internal.example", provider: "gitlab" } } } });

      expect((await gitIdentityStep.run(ctx)).state).toBe("done");
      expect(seen[0]?.GITLAB_TOKEN).toBeUndefined();
    });

    test("a declared forge host the user HAS confirmed still gets the token", async () => {
      setSetting("rt.integrations", { forgeHost: "gitlab.internal.example" }, "user");
      const seen: (Record<string, string> | undefined)[] = [];
      const p = fakeProbes({
        home,
        exec: async (argv, opts) => {
          if (argv[0] === "git" && argv.length === 4) return unset;
          seen.push(opts?.env);
          return ok(JSON.stringify({ username: "zaphod", name: "Zaphod", id: 42, commit_email: "zaphod@acme.example" }));
        },
      });
      stageSecret(p, "rt", "gitlabToken", "glpat_staged");
      const { ctx } = makeCtx(p, { snapshot: { ...GITHUB_FORGE, integrations: { forge: { host: "gitlab.internal.example", provider: "gitlab" } } } });

      expect((await gitIdentityStep.run(ctx)).state).toBe("done");
      expect(seen[0]?.GITLAB_TOKEN).toBe("glpat_staged");
    });

    test("a team-declared forge host that is not a hostname is refused, never handed to a forge CLI", async () => {
      const p = fakeProbes({ home, exec: async () => unset });
      const { ctx } = makeCtx(p, { snapshot: { ...GITHUB_FORGE, integrations: { forge: { host: "gitlab.example.com/../evil", provider: "gitlab" } } } });

      expect((await gitIdentityStep.run(ctx)).state).toBe("skipped");
      expect(p.calls.exec).toEqual([READ_NAME, READ_EMAIL]);
    });
  });

  // ─── fastbrowser.setup ──────────────────────────────────────────────────

  describe("fastbrowser.setup", () => {
    test("resolvable + setup succeeds -> done", async () => {
      const p = fakeProbes({ home, env: { PATH: "/usr/local/bin" }, files: { "/usr/local/bin/fast-browser": "bin" }, exec: async () => ok("") });
      const { ctx } = makeCtx(p);
      expect(await fastbrowserSetupStep.run(ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      expect(p.calls.exec).toEqual([["/usr/local/bin/fast-browser", "setup", "--host", "claude", "--source", "https://github.com/m4ttstack/mattstack-marketplace.git"]]);
    });

    test("idempotent re-run: two independent setups each make their own real call — nothing memoized between runs", async () => {
      const p = fakeProbes({ home, env: { PATH: "/usr/local/bin" }, files: { "/usr/local/bin/fast-browser": "bin" }, exec: async () => ok("") });
      expect(await fastbrowserSetupStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      expect(p.calls.exec).toEqual([["/usr/local/bin/fast-browser", "setup", "--host", "claude", "--source", "https://github.com/m4ttstack/mattstack-marketplace.git"]]);
      expect(await fastbrowserSetupStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      const call = ["/usr/local/bin/fast-browser", "setup", "--host", "claude", "--source", "https://github.com/m4ttstack/mattstack-marketplace.git"];
      expect(p.calls.exec).toEqual([call, call]);
    });

    function withRegisteredMarketplace(entry: Record<string, unknown>) {
      return fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin", "/usr/local/bin/claude": "bin" },
        exec: async (argv) => (argv.includes("marketplace") && argv.includes("list") ? ok(JSON.stringify([entry])) : ok("")),
      });
    }

    test("a mattstack marketplace registered from a local directory is handed to fast-browser as that directory", async () => {
      const p = withRegisteredMarketplace({ name: "mattstack", source: "directory", path: "/Users/dev1/src/mattstack-marketplace" });
      expect(await fastbrowserSetupStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      expect(p.calls.exec.at(-1)).toEqual(["/usr/local/bin/fast-browser", "setup", "--host", "claude", "--source", "/Users/dev1/src/mattstack-marketplace"]);
    });

    test("a mattstack marketplace registered from GitHub keeps the GitHub source", async () => {
      const p = withRegisteredMarketplace({ name: "mattstack", source: "git", url: "https://github.com/m4ttstack/mattstack-marketplace.git" });
      expect(await fastbrowserSetupStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      expect(p.calls.exec.at(-1)).toEqual(["/usr/local/bin/fast-browser", "setup", "--host", "claude", "--source", "https://github.com/m4ttstack/mattstack-marketplace.git"]);
    });

    test("a mattstack marketplace fast-browser setup added goes on the uninstall record; one already there does not", async () => {
      let listed: Record<string, unknown>[] = [];
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin", "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv.includes("marketplace") && argv.includes("list")) return ok(JSON.stringify(listed));
          if (argv[1] === "setup") listed = [{ name: "mattstack", source: "git", url: MATTSTACK_MARKETPLACE_SOURCE }];
          return ok("");
        },
      });
      expect(await fastbrowserSetupStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      expect(readSetupState(p).marketplaces).toEqual([MATTSTACK_MARKETPLACE_SOURCE]);

      updateSetupState(p, (s) => ({ ...s, marketplaces: [] }));
      expect((await fastbrowserSetupStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(readSetupState(p).marketplaces).toEqual([]);
    });

    test("Install's plugins.install and fastbrowser.setup wait for a running prepare accounts before touching Claude Code", async () => {
      for (const step of [pluginsInstallStep, fastbrowserSetupStep]) {
        const startedAt = new Date("2026-10-30T10:00:00.000Z");
        const record = { stage: "accounts", startedAt: startedAt.toISOString(), pid: process.pid, items: ["claude", "fast-browser"], failed: [] };
        let sleeps = 0;
        const p: Probes = fakeProbes({
          home,
          now: startedAt,
          env: { PATH: "/usr/local/bin" },
          files: { "/usr/local/bin/fast-browser": "bin", "/usr/local/bin/claude": "bin", [preparePath(home, "accounts")]: JSON.stringify(record) },
          exec: async (argv) => {
            if (argv[0] === "sleep" && ++sleeps === 2) p.writeFile(preparePath(home, "accounts"), JSON.stringify({ ...record, pid: undefined, endedAt: startedAt.toISOString() }));
            return ok("[]");
          },
        });
        const { ctx, logs } = makeCtx(p);
        await step.run(ctx);
        const calls = (p as ReturnType<typeof fakeProbes>).calls.exec;
        expect(calls.slice(0, 2)).toEqual([
          ["sleep", "5"],
          ["sleep", "5"],
        ]);
        expect(calls.length).toBeGreaterThan(2);
        expect(logs.filter((l) => l.line === "Waiting for the background installs to finish")).toEqual([{ id: step.id, line: "Waiting for the background installs to finish" }]);
      }
    });

    test("a listing that failed before setup never claims the marketplace for rt", async () => {
      let lists = 0;
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin", "/usr/local/bin/claude": "bin" },
        exec: async (argv) => {
          if (argv.includes("marketplace") && argv.includes("list")) {
            lists++;
            return lists === 1 ? { code: 1, stdout: "", stderr: "listing failed" } : ok(JSON.stringify([{ name: "mattstack", source: "git", url: MATTSTACK_MARKETPLACE_SOURCE }]));
          }
          return ok("");
        },
      });
      expect(await fastbrowserSetupStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "Fast Browser is set up" });
      expect(readSetupState(p).marketplaces).toEqual([]);
    });

    // A second Install on a Mac with no Chrome: fast-browser finds its own
    // config plus a missing Chrome and calls it drift. Fast Browser is
    // optional, so that must not stop the steps after it.
    const DRIFT = "fast-browser: Existing Fast Browser configuration has external drift. Run fast-browser doctor for details.";

    test("drift on a Mac without Chrome -> skipped, so the rest of the run still executes", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin" },
        exec: async () => ({ code: 1, stdout: "", stderr: DRIFT }),
      });
      const outcome = await fastbrowserSetupStep.run(makeCtx(p).ctx);
      expect(outcome.state).toBe("skipped");
      expect(detailOf(outcome)).toContain("Google Chrome is not installed");
    });

    test("drift on a Mac with Chrome is still reported as a failure", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin", "/Applications/Google Chrome.app": "app" },
        exec: async () => ({ code: 1, stdout: "", stderr: DRIFT }),
      });
      const outcome = await fastbrowserSetupStep.run(makeCtx(p).ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain("external drift");
    });

    test("not bundled, no user copy -> skipped honestly, never execs", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p);
      expect(await fastbrowserSetupStep.run(ctx)).toEqual({ state: "skipped", detail: "Fast Browser is not in this build" });
      expect(p.calls.exec).toEqual([]);
    });

    // The clean-room dead-ended here: a bare runner has neither Claude Code
    // nor Codex, fast-browser correctly refused to guess, and the whole run
    // stopped at step 15 of 20 — so services.start, snapshot.push and verify
    // never ran. Mirrors plugins.install's claude branch.
    const NO_HOST = "fast-browser: Detected hosts: none. Non-interactive setup requires an explicit host.";

    test("no host + non-interactive -> skipped, so the rest of the run still executes", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin" },
        exec: async () => ({ code: 2, stdout: "", stderr: NO_HOST }),
      });
      const { ctx } = makeCtx(p, { nonInteractive: true });
      const outcome = await fastbrowserSetupStep.run(ctx);
      expect(outcome.state).toBe("skipped");
      expect(detailOf(outcome)).toContain("No Claude Code or Codex found");
    });

    // fast-browser 0.1.1 reworded the refusal when a specific --host is asked
    // for but absent; the skip must survive both spellings.
    const NO_REQUESTED_HOST = "fast-browser: Requested claude host was not detected.";

    test("requested-host-absent wording + non-interactive -> skipped too", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin" },
        exec: async () => ({ code: 2, stdout: "", stderr: NO_REQUESTED_HOST }),
      });
      const { ctx } = makeCtx(p, { nonInteractive: true });
      const outcome = await fastbrowserSetupStep.run(ctx);
      expect(outcome.state).toBe("skipped");
      expect(detailOf(outcome)).toContain("No Claude Code or Codex found");
    });

    // A human IS watching, so the failure stays loud — same split plugins.install makes.
    test("no host + interactive -> still fails", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin" },
        exec: async () => ({ code: 2, stdout: "", stderr: NO_HOST }),
      });
      const { ctx } = makeCtx(p, { nonInteractive: false });
      expect((await fastbrowserSetupStep.run(ctx)).state).toBe("failed");
    });

    // Only the no-host case is forgiven: a real fast-browser fault must not be
    // swallowed just because nobody is watching.
    test("a different failure is still failed even non-interactively", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin" },
        exec: async () => ({ code: 1, stdout: "", stderr: "segfault" }),
      });
      const { ctx } = makeCtx(p, { nonInteractive: true });
      expect((await fastbrowserSetupStep.run(ctx)).state).toBe("failed");
    });

    test("setup exits non-zero -> failed with the terminal-guidance remedy", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/fast-browser": "bin" },
        exec: async () => ({ code: 1, stdout: "", stderr: "boom" }),
      });
      const { ctx } = makeCtx(p);
      const outcome = await fastbrowserSetupStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(remedyOf(outcome)).toBe("Run fast-browser setup in a terminal for details");
    });
  });

  // ─── herdr.integration ──────────────────────────────────────────────────

  describe("herdr.integration", () => {
    const FORK = "0.9.5-ms.6";
    const forkAsset = (arch: string) => ({ url: `https://github.com/m4ttstack/herdr/releases/download/v${FORK}/herdr-macos-${arch}`, sha256: "a".repeat(64) });
    const buildList = JSON.stringify({
      schema: 1,
      newest: FORK,
      builds: [{ version: FORK, herdr: "0.9.5", revision: 6, changesServer: true, assets: { arm64: forkAsset("aarch64"), x86_64: forkAsset("x86_64") }, supersedes: [] }],
    });
    const dest = () => join(home, ".local", "bin", "herdr");
    const integrationCalls = (p: { calls: { exec: string[][] } }) => p.calls.exec.filter((argv) => argv[1] === "integration");

    /** A herdr on PATH reporting `version`, a reachable build list, and a download that verifies. */
    function herdrOn(version: string, opts: { download?: boolean; extra?: Parameters<typeof fakeProbes>[0] } = {}) {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin", TMPDIR: "/fake-tmp" },
        files: { "/usr/local/bin/herdr": "bin" },
        fetch: async () => ({ status: 200, body: buildList, headers: {} }),
        exec: (argv) => {
          if (argv[0] === "curl") return opts.download === false ? { code: 22, stdout: "", stderr: "404" } : ok();
          if (argv[0] === "shasum") return ok(`${"a".repeat(64)}  ${argv[3]}\n`);
          if (argv[0]!.endsWith(".new") && argv[1] === "--version") return ok(`herdr ${FORK}\n`);
          if (argv[1] === "--version") return ok(`herdr ${version}\n`);
          if (argv[1] === "session") return ok(JSON.stringify({ sessions: [] }));
          return ok("");
        },
        ...opts.extra,
      });
      return p;
    }

    test("current build only installs the integration", async () => {
      const p = herdrOn(FORK);
      const outcome = await herdrIntegrationStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "done", detail: `${join(home, ".claude")}: ok` });
      expect(p.calls.exec).toEqual([
        ["/usr/local/bin/herdr", "--version"],
        ["/usr/local/bin/herdr", "integration", "install", "claude"],
      ]);
      expect(p.calls.renames).toEqual([]);
    });

    test("update run on stock herdr installs the fork build then the integration", async () => {
      const p = herdrOn("0.9.5", { extra: { files: { "/usr/local/bin/herdr": "bin", [join(home, ".local", "bin", "herdr.pre-mouse-backup")]: "old" } } });
      const outcome = await herdrIntegrationStep.run(makeCtx(p, { update: true }).ctx);
      expect(outcome.state).toBe("done");
      expect(detailOf(outcome)).toContain(`Installed herdr ${FORK}`);
      expect(p.calls.renames.map(([, to]) => to)).toEqual([dest()]);
      expect(p.calls.removed).toContain(join(home, ".local", "bin", "herdr.pre-mouse-backup"));
      const argvs = p.calls.exec;
      const downloaded = argvs.findIndex((argv) => argv[0] === "curl");
      const integrated = argvs.findIndex((argv) => argv[1] === "integration");
      expect(downloaded).toBeGreaterThan(-1);
      expect(integrated).toBeGreaterThan(downloaded);
    });

    test("an outdated fork build is replaced too", async () => {
      const p = herdrOn("0.9.5-ms.5");
      expect((await herdrIntegrationStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(p.calls.exec.some((argv) => argv[0] === "curl")).toBe(true);
    });

    test("Homebrew's herdr beside a current build is uninstalled, with no download", async () => {
      const p = herdrOn(FORK, { extra: { files: { "/usr/local/bin/herdr": "bin" }, links: { "/opt/homebrew/bin/herdr": "../Cellar/herdr/0.9.5/bin/herdr" } } });
      const outcome = await herdrIntegrationStep.run(makeCtx(p).ctx);
      expect(outcome.state).toBe("done");
      expect(p.calls.exec.some((argv) => argv[0] === "curl")).toBe(false);
      expect(p.calls.exec).toContainEqual(["/opt/homebrew/bin/brew", "uninstall", "herdr"]);
      expect(integrationCalls(p)).toHaveLength(1);
    });

    test("a Homebrew uninstall that fails names the command to run", async () => {
      const p = herdrOn(FORK, { extra: { files: { "/usr/local/bin/herdr": "bin" }, links: { "/opt/homebrew/bin/herdr": "../Cellar/herdr/0.9.5/bin/herdr" } } });
      const exec = p.exec;
      p.exec = async (argv, o) => (argv[1] === "uninstall" ? { code: 1, stdout: "", stderr: "Error" } : exec(argv, o));
      const outcome = await herdrIntegrationStep.run(makeCtx(p).ctx);
      expect(outcome.state).toBe("failed");
      expect(remedyOf(outcome)).toBe("Run /opt/homebrew/bin/brew uninstall herdr in a terminal");
      expect(integrationCalls(p)).toEqual([]);
    });

    test("build list unreachable + current fork build: no download, the integration runs, step done", async () => {
      const p = herdrOn(FORK, { extra: { fetch: async () => ({ status: 404, body: "Not Found", headers: {} }) } });
      const outcome = await herdrIntegrationStep.run(makeCtx(p).ctx);
      expect(outcome.state).toBe("done");
      expect(p.calls.exec.some((argv) => argv[0] === "curl")).toBe(false);
      expect(integrationCalls(p)).toEqual([["/usr/local/bin/herdr", "integration", "install", "claude"]]);
    });

    test("failed install skips the integration", async () => {
      const p = herdrOn("0.9.5", { download: false });
      const outcome = await herdrIntegrationStep.run(makeCtx(p).ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain("Downloading herdr failed");
      expect(remedyOf(outcome)).toBe("Open setup's herdr row and press Upgrade");
      expect(integrationCalls(p)).toEqual([]);
    });

    test("backups are removed before the integration runs", async () => {
      const backup = join(home, ".local", "bin", "herdr.pre-mouse-backup");
      const p = herdrOn(FORK, { extra: { files: { "/usr/local/bin/herdr": "bin", [backup]: "old" } } });
      await herdrIntegrationStep.run(makeCtx(p).ctx);
      expect(p.calls.removed).toContain(backup);
    });

    test("skips rt's own wrapper in ~/.local/bin and runs the Homebrew copy the row resolved", async () => {
      const wrapper = join(home, ".local", "bin", "herdr");
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/bin:/bin" },
        files: { [wrapper]: "#!/bin/sh\n# mattstack-link: herdr\nexec x\n", "/opt/homebrew/bin/herdr": "bin" },
        fetch: async () => ({ status: 200, body: buildList, headers: {} }),
        exec: (argv) => (argv[1] === "--version" ? ok(`herdr ${FORK}\n`) : ok("")),
      });
      expect((await herdrIntegrationStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(integrationCalls(p)).toEqual([["/opt/homebrew/bin/herdr", "integration", "install", "claude"]]);
    });

    test("idempotent re-run: two independent installs each make their own real call, nothing memoized between runs", async () => {
      const p = herdrOn(FORK);
      expect((await herdrIntegrationStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(integrationCalls(p)).toHaveLength(1);
      expect((await herdrIntegrationStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(integrationCalls(p)).toHaveLength(2);
    });

    test("herdr not installed -> skipped, points at the Tools row", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p);
      expect(await herdrIntegrationStep.run(ctx)).toEqual({ state: "skipped", detail: "herdr is not installed (see the Tools section)" });
      expect(p.calls.exec).toEqual([]);
    });

    test("integration install exits non-zero -> failed", async () => {
      const p = fakeProbes({
        home,
        env: { PATH: "/usr/local/bin" },
        files: { "/usr/local/bin/herdr": "bin" },
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
      });
      const { ctx } = makeCtx(p);
      const outcome = await herdrIntegrationStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain("exit 1");
    });

    test("the step is titled Set up herdr", () => {
      expect(herdrIntegrationStep.title).toBe("Set up herdr");
    });
  });

  // ─── flock.install ───────────────────────────────────────────────────────

  describe("flock.install", () => {
    const TMP = "/fake-tmp";
    const UNPACKED_APP = join(TMP, `rt-flock-install-${process.pid}`, "unpacked", "Flock.app");
    const INSTALLED_PLIST = "/Applications/Flock.app/Contents/Info.plist";
    const appcast = `<rss xmlns:sparkle="x"><channel><item><sparkle:version>1173</sparkle:version><sparkle:shortVersionString>0.12.2</sparkle:shortVersionString><enclosure url="https://github.com/m4ttstack/flock/releases/download/v0.12.2/Flock-0.12.2.zip"/></item></channel></rss>`;

    /** A Mac with no Flock, a reachable feed, and a download that verifies; `installed` puts a real-looking Flock in /Applications. */
    function flockMac(opts: { installed?: boolean; feedStatus?: number; macos?: string } = {}) {
      return fakeProbes({
        home,
        env: { TMPDIR: TMP },
        statPaths: { "/Applications": { isDirectory: true, writable: true } },
        dirs: { [UNPACKED_APP]: [] },
        files: { [join(UNPACKED_APP, "Contents", "Info.plist")]: "plist", ...(opts.installed ? { [INSTALLED_PLIST]: "plist" } : {}) },
        fetch: async () => ({ status: opts.feedStatus ?? 200, body: opts.feedStatus && opts.feedStatus !== 200 ? "Not Found" : appcast, headers: {} }),
        exec: (argv) => {
          if (argv[0] === "sw_vers") return ok(opts.macos ? `${opts.macos}\n` : "");
          if (argv[0] === "/usr/bin/plutil") return ok(argv[2] === "CFBundleIdentifier" ? "dev.mattstack.Flock\n" : "0.12.2\n");
          if (argv[0] === "/usr/bin/codesign" && argv[1] === "-dv") return { code: 0, stdout: "", stderr: "TeamIdentifier=5BF66B3X4V\n" };
          return ok();
        },
      });
    }

    test("installs a missing Flock and records it", async () => {
      const p = flockMac();
      const outcome = await flockInstallStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "done", detail: "Installed Flock 0.12.2 in /Applications" });
      expect(readSetupState(p).flockInstalledAt).toBe(p.now().toISOString());
    });

    test("skips an installed Flock", async () => {
      const p = flockMac({ installed: true });
      const outcome = await flockInstallStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "skipped", detail: "Flock is already installed" });
      expect(p.calls.fetch).toEqual([]);
      expect(readSetupState(p).flockInstalledAt).toBeUndefined();
    });

    test("a Mac below macOS 15 skips with the floor and fetches nothing", async () => {
      const p = flockMac({ macos: "14.7.1" });
      const outcome = await flockInstallStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "skipped", detail: "Flock needs macOS 15 or newer" });
      expect(p.calls.fetch).toEqual([]);
      expect(readSetupState(p).flockInstalledAt).toBeUndefined();
    });

    test("update run leaves a Flock the member removed", async () => {
      const p = flockMac();
      updateSetupState(p, (s) => ({ ...s, flockInstalledAt: "2026-11-01T00:00:00.000Z" }));
      const outcome = await flockInstallStep.run(makeCtx(p, { update: true }).ctx);
      expect(outcome).toEqual({ state: "skipped", detail: "Flock was removed after rt installed it, so rt left it alone" });
      expect(p.calls.fetch).toEqual([]);
    });

    test("update run installs Flock on a Mac rt never installed it on", async () => {
      const p = flockMac();
      const outcome = await flockInstallStep.run(makeCtx(p, { update: true }).ctx);
      expect(outcome.state).toBe("done");
      expect(p.calls.fetch.length).toBe(1);
    });

    test("a full run reinstalls a removed Flock", async () => {
      const p = flockMac();
      updateSetupState(p, (s) => ({ ...s, flockInstalledAt: "2026-11-01T00:00:00.000Z" }));
      expect((await flockInstallStep.run(makeCtx(p).ctx)).state).toBe("done");
    });

    const FEED_DOWN = "rt could not read Flock's release feed from m4ttstack/flock";

    test("a failed install on an update run names the row", async () => {
      const p = flockMac({ feedStatus: 404 });
      const outcome = await flockInstallStep.run(makeCtx(p, { update: true }).ctx);
      expect(outcome).toEqual({ state: "failed", detail: FEED_DOWN, remedy: "Open setup's Flock row and press Install" });
      expect(readSetupState(p).flockInstalledAt).toBeUndefined();
    });

    test("a failed install on a non-interactive run is skipped, so it never stops the run", async () => {
      const p = flockMac({ feedStatus: 404 });
      expect(await flockInstallStep.run(makeCtx(p, { nonInteractive: true }).ctx)).toEqual({ state: "skipped", detail: FEED_DOWN });
    });

    test("a failed install with a person there fails with the manual route", async () => {
      const p = flockMac({ feedStatus: 404 });
      expect(await flockInstallStep.run(makeCtx(p).ctx)).toEqual({ state: "failed", detail: FEED_DOWN, remedy: "Install Flock from github.com/m4ttstack/flock/releases, then Retry" });
    });

    test("a throw follows the same three outcomes", async () => {
      const throwing = () => {
        const p = flockMac();
        p.exists = () => {
          throw new Error("disk gone");
        };
        return p;
      };
      expect(await flockInstallStep.run(makeCtx(throwing(), { update: true }).ctx)).toEqual({ state: "failed", detail: "disk gone", remedy: "Open setup's Flock row and press Install" });
      expect(await flockInstallStep.run(makeCtx(throwing(), { nonInteractive: true }).ctx)).toEqual({ state: "skipped", detail: "disk gone" });
      expect(await flockInstallStep.run(makeCtx(throwing()).ctx)).toEqual({ state: "failed", detail: "disk gone", remedy: "Install Flock from github.com/m4ttstack/flock/releases, then Retry" });
    });

    test("waits for a running prepare accounts before reading the machine", async () => {
      const startedAt = new Date("2026-10-30T10:00:00.000Z");
      const record = { stage: "accounts", startedAt: startedAt.toISOString(), pid: process.pid, items: ["flock-app"], failed: [] };
      let sleeps = 0;
      const base = flockMac({ installed: true });
      const p: Probes = fakeProbes({
        home,
        now: startedAt,
        files: { [INSTALLED_PLIST]: "plist", [preparePath(home, "accounts")]: JSON.stringify(record) },
        exec: async (argv, opts) => {
          if (argv[0] === "sleep" && ++sleeps === 2) p.writeFile(preparePath(home, "accounts"), JSON.stringify({ ...record, pid: undefined, endedAt: startedAt.toISOString() }));
          return argv[0] === "/usr/bin/plutil" ? ok(argv[2] === "CFBundleIdentifier" ? "dev.mattstack.Flock\n" : "0.12.2\n") : base.exec(argv, opts);
        },
      });
      const { ctx, logs } = makeCtx(p);
      expect((await flockInstallStep.run(ctx)).state).toBe("skipped");
      const calls = (p as ReturnType<typeof fakeProbes>).calls.exec;
      expect(calls.slice(0, 2)).toEqual([["sleep", "5"], ["sleep", "5"]]);
      expect(logs.filter((l) => l.line === "Waiting for the background installs to finish")).toEqual([{ id: "flock.install", line: "Waiting for the background installs to finish" }]);
    });

    test("the step is titled Install Flock", () => {
      expect(flockInstallStep.title).toBe("Install Flock");
    });
  });

  // ─── extension.install ───────────────────────────────────────────────────

  function noopResolution(tool: string): ToolResolution {
    return { tool, bundled: null, exec: null, userCopy: null, linked: false, chosen: null };
  }

  const NOOP_SEAMS: ToolsInstallSeams = {
    resolveTool: (_p, tool) => noopResolution(tool),
    detectEditors: () => [],
    findVsixes: () => [],
    bundledToolExec: () => null,
    link: () => {
      throw new Error("link() should not be called in this test");
    },
  };

  describe("extension.install", () => {
    test("vsix + a compatible editor, install succeeds -> done", async () => {
      const p = fakeProbes({ home, exec: async () => ok("") });
      const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => [{ name: "Cursor", cliPath: "/x/cursor", appPath: "/x" }] };
      const { ctx } = makeCtx(p);
      const outcome = await extensionInstallRun(ctx, seams);
      expect(outcome.state).toBe("done");
      expect(detailOf(outcome)).toContain("Cursor");
    });

    test("idempotent re-run: two independent installs each make their own real call — nothing memoized between runs", async () => {
      const p = fakeProbes({ home, exec: async () => ok("") });
      const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => [{ name: "Cursor", cliPath: "/x/cursor", appPath: "/x" }] };
      const expectedCall = ["/x/cursor", "--install-extension", "/fake/rt-context.vsix", "--force"];
      expect((await extensionInstallRun(makeCtx(p).ctx, seams)).state).toBe("done");
      expect(p.calls.exec).toEqual([expectedCall]);
      expect((await extensionInstallRun(makeCtx(p).ctx, seams)).state).toBe("done");
      expect(p.calls.exec).toEqual([expectedCall, expectedCall]);
    });

    test("vsix missing -> skipped 'extension not bundled'", async () => {
      const p = fakeProbes({ home });
      const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => [], detectEditors: () => [{ name: "Cursor", cliPath: "/x/cursor", appPath: "/x" }] };
      const outcome = await extensionInstallRun(makeCtx(p).ctx, seams);
      expect(outcome).toEqual({ state: "skipped", detail: "The extension is not in this build" });
    });

    test("no compatible editor -> skipped 'no editor found'", async () => {
      const p = fakeProbes({ home });
      const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => [] };
      const outcome = await extensionInstallRun(makeCtx(p).ctx, seams);
      expect(outcome).toEqual({ state: "skipped", detail: "No editor found" });
    });

    describe("under an update run", () => {
      const TWO_EDITORS = [
        { name: "Cursor", cliPath: "/x/cursor", appPath: "/x" },
        { name: "Visual Studio Code", cliPath: "/x/code", appPath: "/y" },
      ];

      test("an editor setup-state never recorded is untouched; a recorded one is refreshed", async () => {
        const p = fakeProbes({ home, exec: async () => ok("") });
        updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor"] }));
        const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => TWO_EDITORS };

        const outcome = await extensionInstallRun(makeCtx(p, { update: true }).ctx, seams);
        expect(outcome.state).toBe("done");
        expect(p.calls.exec).toEqual([["/x/cursor", "--install-extension", "/fake/rt-context.vsix", "--force"]]);
      });

      test("no recorded editor among those detected -> skipped, nothing installed", async () => {
        const p = fakeProbes({ home, exec: async () => ok("") });
        const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => TWO_EDITORS };

        const outcome = await extensionInstallRun(makeCtx(p, { update: true }).ctx, seams);
        expect(outcome).toEqual({ state: "skipped", detail: "No editor that rt installed the extension into" });
        expect(p.calls.exec).toEqual([]);
      });

      test("outside an update run, every detected editor is installed into", async () => {
        const p = fakeProbes({ home, exec: async () => ok("") });
        updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor"] }));
        const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => TWO_EDITORS };

        expect((await extensionInstallRun(makeCtx(p).ctx, seams)).state).toBe("done");
        expect(p.calls.exec.map((a) => a[0])).toEqual(["/x/cursor", "/x/code"]);
      });
    });

    describe("with both bundled files", () => {
      const FILES = ["/fake/rt-context.vsix", "/fake/skill-blocks.vsix"];
      const TWO_EDITORS = [
        { name: "Cursor", cliPath: "/x/cursor", appPath: "/x" },
        { name: "Antigravity", cliPath: "/x/antigravity", appPath: "/y" },
      ];

      test("an update run installs both into the recorded editor only", async () => {
        const p = fakeProbes({ home, exec: async () => ok("") });
        updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Antigravity"] }));
        const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => FILES, detectEditors: () => TWO_EDITORS };

        const outcome = await extensionInstallRun(makeCtx(p, { update: true }).ctx, seams);
        expect(outcome.state).toBe("done");
        expect(p.calls.exec).toEqual([
          ["/x/antigravity", "--install-extension", "/fake/rt-context.vsix", "--force"],
          ["/x/antigravity", "--install-extension", "/fake/skill-blocks.vsix", "--force"],
        ]);
      });

      test("one file failing in one editor -> failed, that editor unrecorded", async () => {
        const p = fakeProbes({ home, exec: async (argv) => (argv[0] === "/x/cursor" && argv[2] === FILES[1] ? { code: 1, stdout: "", stderr: "" } : ok("")) });
        const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => FILES, detectEditors: () => TWO_EDITORS };

        const outcome = await extensionInstallRun(makeCtx(p).ctx, seams);
        expect(outcome.state).toBe("failed");
        expect(readSetupState(p).extensionEditors).toEqual(["Antigravity"]);
      });
    });

    test("editor found, install fails -> failed", async () => {
      const p = fakeProbes({ home, exec: async () => ({ code: 1, stdout: "", stderr: "" }) });
      const seams: ToolsInstallSeams = { ...NOOP_SEAMS, findVsixes: () => ["/fake/rt-context.vsix"], detectEditors: () => [{ name: "Cursor", cliPath: "/x/cursor", appPath: "/x" }] };
      const outcome = await extensionInstallRun(makeCtx(p).ctx, seams);
      expect(outcome.state).toBe("failed");
      expect(remedyOf(outcome)).toBe("Install the extension manually, then Retry");
    });
  });

  // ─── services.start ──────────────────────────────────────────────────────

  describe("services.start", () => {
    const startOk = { "POST /daemon/start": () => ({ status: 200, json: {} }) };
    const withLoginItems = (status: string) => ({
      ...startOk,
      "GET /permissions": () => ({ status: 200, json: { fda: { status: "granted" }, notifications: { status: "authorized" }, loginItems: { status } } }),
    });
    const neverUp = async () => ({ ok: false });

    test("daemon already answers -> done without asking the app to start it, so a Retry never restarts a healthy daemon", async () => {
      const p = fakeProbes({ home, tray: fakeTray(startOk), daemon: async () => ({ ok: true }) });
      expect(await servicesStartStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "The daemon is running" });
      expect(p.calls.tray).toEqual([]);
    });

    test("idempotent re-run: each run pings again and neither calls the app while the daemon answers — nothing memoized between runs", async () => {
      let pings = 0;
      const p = fakeProbes({
        home,
        tray: fakeTray(startOk),
        daemon: async () => {
          pings++;
          return { ok: true };
        },
      });
      expect(await servicesStartStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "The daemon is running" });
      expect(pings).toBe(1);
      expect(await servicesStartStep.run(makeCtx(p).ctx)).toEqual({ state: "done", detail: "The daemon is running" });
      expect(pings).toBe(2);
      expect(p.calls.tray).toEqual([]);
    });

    test("daemon down -> asks the app to start it once, then done when the ping answers", async () => {
      let pings = 0;
      const p = fakeProbes({ home, tray: fakeTray(startOk), daemon: async () => ({ ok: ++pings > 1 }) });
      expect(await servicesStartRun(makeCtx(p).ctx, async () => {})).toEqual({ state: "done", detail: "The daemon is running" });
      expect(p.calls.tray).toEqual(["/daemon/start"]);
    });

    test("a cold start that takes about 10s passes on the first try, and the wait stops as soon as the ping answers", async () => {
      let waited = 0;
      let pings = 0;
      const p = fakeProbes({
        home,
        tray: fakeTray(startOk),
        daemon: async () => ({ ok: pings++ > 0 && waited >= 10_000 }),
      });
      const sleep = async (ms: number) => {
        waited += ms;
      };
      expect(await servicesStartRun(makeCtx(p).ctx, sleep)).toEqual({ state: "done", detail: "The daemon is running" });
      expect(waited).toBe(10_000);
    });

    test("tray unreachable + nonInteractive -> skipped", async () => {
      const p = fakeProbes({ home }); // default tray: status 0
      const { ctx } = makeCtx(p, { nonInteractive: true });
      expect(await servicesStartStep.run(ctx)).toEqual({ state: "skipped", detail: `${brand.bundleName("prod")} is not running` });
    });

    test("tray unreachable + interactive -> failed with remedy", async () => {
      const p = fakeProbes({ home });
      const { ctx } = makeCtx(p, { nonInteractive: false });
      expect(await servicesStartStep.run(ctx)).toEqual({ state: "failed", detail: `${brand.bundleName("prod")} is not running`, remedy: `Open ${brand.bundleName("prod")}` });
    });

    test("tray 500 (app running, refused the start) -> always failed, even nonInteractive — never buried as 'not running'", async () => {
      const p = fakeProbes({ home, tray: fakeTray({ "POST /daemon/start": () => ({ status: 500, json: null }) }) });
      const { ctx } = makeCtx(p, { nonInteractive: true });
      const outcome = await servicesStartStep.run(ctx);
      expect(outcome).toEqual({ state: "failed", detail: `${brand.bundleName("prod")} answered 500 when asked to start the daemon`, remedy: `Open ${brand.bundleName("prod")}` });
    });

    test("tray 404 (stale/unrecognized route) -> failed naming the status, not 'not running'", async () => {
      const p = fakeProbes({ home, tray: fakeTray({ "POST /daemon/start": () => ({ status: 404, json: null }) }) });
      const { ctx } = makeCtx(p);
      const outcome = await servicesStartStep.run(ctx);
      expect(outcome).toEqual({ state: "failed", detail: `${brand.bundleName("prod")} answered 404 when asked to start the daemon`, remedy: `Open ${brand.bundleName("prod")}` });
    });

    test("the daemon never answers -> gives up after about 20s of polling, not 3s", async () => {
      let waited = 0;
      const p = fakeProbes({ home, tray: fakeTray(withLoginItems("enabled")), daemon: neverUp });
      const outcome = await servicesStartRun(makeCtx(p).ctx, async (ms) => {
        waited += ms;
      });
      expect(outcome.state).toBe("failed");
      expect(waited).toBe(20_000);
    });

    test("pings that hang still end the wait at the 20s window, and no ping outlives what is left of it", async () => {
      let clock = 0;
      const timeouts: (number | undefined)[] = [];
      const p = {
        daemon: async (_cmd: string, _payload?: Record<string, unknown>, timeoutMs?: number) => {
          timeouts.push(timeoutMs);
          clock += timeoutMs ?? 5_000;
          return null;
        },
      };
      const up = await waitForDaemonUp(p, { sleep: async (ms) => void (clock += ms), now: () => clock });
      expect(up).toBe(false);
      expect(clock).toBeLessThanOrEqual(20_000);
      expect(timeouts.every((t) => t !== undefined && t > 0 && t <= 20_000)).toBe(true);
    });

    test("registered and approved but never answers -> its own detail, pointing at rt daemon status and logs, never Login Items", async () => {
      const p = fakeProbes({ home, tray: fakeTray(withLoginItems("enabled")), daemon: neverUp });
      expect(await servicesStartRun(makeCtx(p).ctx, async () => {})).toEqual({
        state: "failed",
        detail: "The daemon is registered but did not answer",
        remedy: "Check rt daemon status and rt daemon logs, then Retry",
      });
    });

    test("waiting for approval -> the Login Items remedy", async () => {
      const p = fakeProbes({ home, tray: fakeTray(withLoginItems("requiresApproval")), daemon: neverUp });
      expect(await servicesStartRun(makeCtx(p).ctx, async () => {})).toEqual({
        state: "failed",
        detail: "The daemon is waiting for approval in Login Items",
        remedy: "Approve the background item in Login Items, then Retry",
      });
    });

    for (const status of ["notRegistered", "notFound"]) {
      test(`${status} -> names the missing registration, not Login Items approval`, async () => {
        const p = fakeProbes({ home, tray: fakeTray(withLoginItems(status)), daemon: neverUp });
        expect(await servicesStartRun(makeCtx(p).ctx, async () => {})).toEqual({
          state: "failed",
          detail: "The daemon is not registered",
          remedy: "Run Register services, then Retry",
        });
      });
    }

    test("permissions unreadable -> the daemon remedy, never a guess at Login Items", async () => {
      const p = fakeProbes({ home, tray: fakeTray(startOk), daemon: neverUp });
      expect(await servicesStartRun(makeCtx(p).ctx, async () => {})).toEqual({
        state: "failed",
        detail: "The daemon did not start",
        remedy: "Check rt daemon status and rt daemon logs, then Retry",
      });
    });
  });

  // ─── snapshot.push ────────────────────────────────────────────────────────

  describe("snapshot.push", () => {
    test("daemon reachable, commits, no remote -> done, honest that nothing was pushed", async () => {
      const p = fakeProbes({ home, daemon: async () => ({ ok: true, data: { committed: true, sha: "abcdef1234567890", paths: ["a"], reason: "manual" } }) });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "done", detail: "Committed abcdef12 on this Mac only; there is no remote to push to" });
    });

    test("daemon reachable, commits, remote attached -> done, defers the push claim to the daemon's next cycle (never asserts a push happened)", async () => {
      const p = fakeProbes({
        home,
        daemon: async () => ({ ok: true, data: { committed: true, sha: "abcdef1234567890", paths: ["a"], reason: "manual" } }),
        exec: async (argv) => (argv[0] === "git" && argv[1] === "remote" ? ok("origin\n") : ok("")),
      });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "done", detail: "Committed abcdef12; the daemon pushes it on its next cycle" });
    });

    test("idempotent re-run: two independent triggers each call the daemon again — nothing memoized between runs", async () => {
      let daemonCalls = 0;
      const p = fakeProbes({
        home,
        daemon: async () => {
          daemonCalls++;
          return { ok: true, data: { committed: true, sha: "abcdef1234567890", paths: [], reason: "manual" } };
        },
      });
      expect((await snapshotPushStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(daemonCalls).toBe(1);
      expect((await snapshotPushStep.run(makeCtx(p).ctx)).state).toBe("done");
      expect(daemonCalls).toBe(2);
    });

    test("daemon reachable, snapshot disabled -> skipped honestly", async () => {
      const p = fakeProbes({ home, daemon: async () => ({ ok: true, data: { committed: false, sha: null, paths: [], reason: "manual", skipped: "disabled" } }) });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "skipped", detail: "Snapshot skipped: disabled" });
    });

    test("daemon reachable, nothing to commit -> done", async () => {
      const p = fakeProbes({ home, daemon: async () => ({ ok: true, data: { committed: false, sha: null, paths: [], reason: "manual" } }) });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "done", detail: "No changes to snapshot" });
    });

    test("daemon reports failure -> failed with the git-status remedy", async () => {
      const p = fakeProbes({ home, daemon: async () => ({ ok: false, error: "commit failed" }) });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "failed", detail: "commit failed", remedy: "Run git -C ~/.mattstack/user status to see why" });
    });

    test("daemon-reported failure text is run through stripUserinfo — a credential-bearing origin URL never reaches detail", async () => {
      const p = fakeProbes({
        home,
        daemon: async () => ({ ok: false, error: "fatal: unable to access 'https://x-token-auth:secret123@host/repo.git/'" }),
      });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(detailOf(outcome)).not.toContain("secret123");
    });

    test("daemon unreachable -> skipped honestly deferring to the daemon, NEVER runs git directly (no local zone/owners reimplementation)", async () => {
      const execCalls: string[][] = [];
      const p = fakeProbes({
        home,
        dirs: { [join(home, ".mattstack", "user", ".git")]: [] }, // even with a real repo present, no git fallback runs
        daemon: async () => null,
        exec: async (argv) => {
          execCalls.push(argv);
          return ok("");
        },
      });
      const outcome = await snapshotPushStep.run(makeCtx(p).ctx);
      expect(outcome).toEqual({ state: "skipped", detail: "The daemon is not running; the snapshot runs on its next cycle" });
      expect(execCalls).toEqual([]);
    });
  });

  // ─── verify ───────────────────────────────────────────────────────────────

  describe("verify", () => {
    describe("outcomeFromChecks (pure)", () => {
      test("all pass -> done with a count", () => {
        const checks = [
          { name: "a", status: "pass" as const, detail: "", severity: "critical" as const },
          { name: "b", status: "pass" as const, detail: "", severity: "critical" as const },
        ];
        expect(outcomeFromChecks(checks)).toEqual({ state: "done", detail: "2 checks passed" });
      });

      test("one critical failure with no row in hand -> failed, falls back to the id, points at rt verify", () => {
        const checks = [
          { name: "a", status: "pass" as const, detail: "", severity: "critical" as const },
          { name: "tool.app", status: "fail" as const, detail: "", severity: "critical" as const },
        ];
        expect(outcomeFromChecks(checks)).toEqual({
          state: "failed",
          detail: "1 check failed: tool.app",
          remedy: "Run rt verify for details",
        });
      });

      const fail = (name: string) => ({ name, status: "fail" as const, detail: "", severity: "critical" as const });
      const rowOf = (id: string, kind: Row["kind"], title: string, status: Row["status"]): Row =>
        ({ id, kind, title, why: "", required: true, status, detail: "", action: null, recheck: "manual" }) as Row;

      test("accounts to connect and team tools to install read as needs-you, each under its own verb", () => {
        const rows = [rowOf("account.slack", "account", "Slack", "missing"), rowOf("tool.team.doppler", "tool", "doppler", "missing")];
        expect(outcomeFromChecks([fail("account.slack"), fail("tool.team.doppler")], rows)).toEqual({
          state: "needs-you",
          detail: "To connect: Slack. To install: doppler",
        });
      });

      test("Claude Code waiting on its Install button reads as needs-you, not a failed check", () => {
        const install: Action = { type: "install", label: "Install", tool: "claude", via: "vendor" };
        const rows = [{ ...rowOf("tool.claude", "tool", "Claude Code", "needs-you"), action: install }];
        expect(outcomeFromChecks([fail("tool.claude")], rows)).toEqual({ state: "needs-you", detail: "To install: Claude Code" });

        const broken = [rowOf("tool.claude", "tool", "Claude Code", "needs-you")];
        expect(outcomeFromChecks([fail("tool.claude")], broken).state).toBe("failed");
      });

      test("a Flock left missing, as an update run leaves a removed one, reads as needs-you, not a failed check", () => {
        const install: Action = { type: "install", label: "Install", tool: "flock-app", via: "download" };
        const rows = [{ ...rowOf("tool.flock", "tool", "Flock", "missing"), action: install }];
        expect(outcomeFromChecks([fail("tool.flock")], rows)).toEqual({ state: "needs-you", detail: "To install: Flock" });

        const noAction = [rowOf("tool.flock", "tool", "Flock", "missing")];
        expect(outcomeFromChecks([fail("tool.flock")], noAction).state).toBe("failed");
      });

      test("settleChecks keeps waiting on tool.daemon while an unconnected account also fails", async () => {
        const slack = fail("account.slack");
        const daemonDown = { ...fail("tool.daemon"), detail: "daemon unreachable" };
        const daemonUp = { name: "tool.daemon", status: "pass" as const, detail: "pid 1", severity: "critical" as const };
        const reads = [[slack, daemonDown], [slack, daemonUp]];
        const rows = [rowOf("account.slack", "account", "Slack", "missing")];
        let readCount = 0;
        const checks = await settleChecks(async () => { readCount++; return reads.shift()!; }, {
          attempts: 5,
          intervalMs: 3000,
          sleep: async () => {},
          leftForMember: (name) => name === "account.slack",
        });
        expect(readCount).toBe(2);
        expect(outcomeFromChecks(checks, rows)).toEqual({ state: "needs-you", detail: "To connect: Slack" });
      });

      test("a machine with more than one team zone reads as needs-you, so an update run reports it", () => {
        const detail = "this machine has 2 team zones (acme, globex); mattstack supports one team per machine today. Remove the extra zone, or wait for multi-team support.";
        const rows = [{ ...rowOf("team.one-per-machine", "tool", "One team per machine", "needs-you"), required: false, detail }];
        const checks = [{ name: "team.one-per-machine", status: "warn" as const, detail, severity: "warning" as const }];
        expect(outcomeFromChecks(checks, rows)).toEqual({ state: "needs-you", detail: "More than one team on this Mac: open Setup status" });
      });

      test("board team fields left in the old board file read as needs-you, so an update run reports them", () => {
        const rows = [{ ...rowOf("board.team-fields", "tool", "Old board settings", "needs-you"), required: false }];
        const checks = [{ name: "board.team-fields", status: "warn" as const, detail: "", severity: "warning" as const }];
        expect(outcomeFromChecks(checks, rows)).toEqual({ state: "needs-you", detail: "Old board settings not carried over: open Setup status" });
      });

      test("pack edits rt saved but never published read as needs-you, so an update run reports them", () => {
        const rows = [{ ...rowOf("org.unpublished-packs", "tool", "Unpublished packs", "needs-you"), required: false }];
        const checks = [{ name: "org.unpublished-packs", status: "warn" as const, detail: "", severity: "warning" as const }];
        expect(outcomeFromChecks(checks, rows)).toEqual({ state: "needs-you", detail: "Pack edits not published yet: open Setup status" });
      });

      test("old keys in the skill overrides file read as needs-you, so an update run reports them", () => {
        const rows = [{ ...rowOf("skills.overrides", "tool", "Skill overrides", "needs-you"), required: false }];
        const checks = [{ name: "skills.overrides", status: "warn" as const, detail: "", severity: "warning" as const }];
        expect(outcomeFromChecks(checks, rows)).toEqual({ state: "needs-you", detail: "Old keys in your skill overrides file: open Setup status" });
      });

      test("a genuine failure stays failed, is named by its row title, and still names what is left to connect", () => {
        const rows = [rowOf("account.slack", "account", "Slack", "missing"), rowOf("tool.app", "tool", "mattstack.app", "error"), rowOf("tool.team.doppler", "tool", "doppler", "missing")];
        expect(outcomeFromChecks([fail("account.slack"), fail("tool.app"), fail("tool.team.doppler")], rows)).toEqual({
          state: "failed",
          detail: "1 check failed: mattstack.app. To connect: Slack. To install: doppler",
          remedy: "Run rt verify for details",
        });
      });

      test("a member's stored gitlab token short of api is left to connect, not failed", async () => {
        const fetch: Probes["fetch"] = async (url) =>
          url.includes("personal_access_tokens/self") ? { status: 200, body: JSON.stringify({ scopes: ["read_api", "read_user"] }), headers: {} } : { status: 200, body: "{}", headers: {} };
        const p = fakeProbes({ fetch, files: { "/fake-home/.mattstack/rt/teams/acme.json": JSON.stringify({ joinedByRt: true }) } });
        const team: TeamSnapshot = { slug: "acme", integrations: { forge: { host: "gitlab.com", provider: "gitlab" } }, trackingIdentities: [], marketplaces: [], plugins: [], remote: null };
        const secrets = { has: async (domain: string, key: string) => (`${domain}.${key}` === "rt.gitlabToken" ? "tok" : null) };
        const rows = await accountRows(p, team, [], secrets, null, { forgeHost: "gitlab.com" });
        expect(rows.find((r) => r.id === "account.gitlab")?.status).toBe("needs-you");
        expect(outcomeFromChecks([fail("account.gitlab")], rows)).toEqual({ state: "needs-you", detail: "To connect: GitLab" });
      });

      test("an unpeered joined board blocks neither Install nor Finish, yet verify reports it and the update notification counts it", async () => {
        const teams = "/fake-home/.mattstack/orgs";
        const p = fakeProbes({
          fetch: async () => ({ status: 200, body: "", headers: {} }),
          dirs: { [teams]: ["acme"] },
          files: {
            [`${teams}/acme/mattstack/org/settings.org.jsonc`]: "{}",
            "/fake-home/.mattstack/rt/teams/acme.json": JSON.stringify({ joinedByRt: true }),
          },
        });
        const team: TeamSnapshot = { slug: "acme", integrations: {}, trackingIdentities: [], marketplaces: [], plugins: [], remote: null, boardProjects: true };
        const rows = await accountRows(p, team, [], { has: async () => null }, null);
        expect(rows.find((r) => r.id === "account.board-peering")?.status).toBe("needs-you");

        const plan = finalizePlan({ slug: "acme", name: "acme", mode: "none" }, [{ id: "accounts", title: "Accounts", rows }]);
        expect(plan.canInstall).toBe(true);
        expect(plan.requiredMissing).toEqual([]);
        expect(plan.finishBlockedBy).toEqual([]);

        const outcome = outcomeFromChecks(rowsToChecks(plan, { ci: false }), rows);
        expect(outcome).toEqual({ state: "needs-you", detail: "Board not peered: ask your org admin to re-invite you" });
        expect(updateNotification("1.2.3", [{ id: "verify", state: outcome.state, detail: (outcome as { detail: string }).detail }])?.message).toBe(
          "verify: Board not peered: ask your org admin to re-invite you",
        );
      });

      test("on the team creator's Mac, verify points at inviting your own board", async () => {
        const teams = "/fake-home/.mattstack/orgs";
        const p = fakeProbes({
          fetch: async () => ({ status: 200, body: "", headers: {} }),
          dirs: { [teams]: ["acme"] },
          files: {
            [`${teams}/acme/mattstack/org/settings.org.jsonc`]: "{}",
            "/fake-home/.mattstack/rt/teams/acme.json": JSON.stringify({ createdByRt: true, joinedByRt: false }),
          },
        });
        const team: TeamSnapshot = { slug: "acme", integrations: {}, trackingIdentities: [], marketplaces: [], plugins: [], remote: null, boardProjects: true };
        const secrets = { has: async (domain: string, key: string) => (domain === "rt" && key === "switchboardAdminToken" ? orgToken("a") : null) };
        const rows = await accountRows(p, team, [], secrets, null);
        const plan = finalizePlan({ slug: "acme", name: "acme", mode: "none" }, [{ id: "accounts", title: "Accounts", rows }]);
        expect(outcomeFromChecks(rowsToChecks(plan, { ci: false }), rows)).toEqual({ state: "needs-you", detail: "Board not peered: run rt team peer" });
      });

      test("an unpeered board sits beside other member tasks in verify's summary", () => {
        const rows = [rowOf("account.slack", "account", "Slack", "missing"), { ...rowOf("account.board-peering", "account", "Board peering", "needs-you"), required: false }];
        expect(outcomeFromChecks([fail("account.slack"), { name: "account.board-peering", status: "warn", detail: "", severity: "warning" }], rows)).toEqual({
          state: "needs-you",
          detail: "To connect: Slack. Board not peered: ask your org admin to re-invite you",
        });
      });

      test("a connected account whose credential is now invalid is a genuine failure", () => {
        const rows = [rowOf("account.github", "account", "GitHub", "invalid")];
        expect(outcomeFromChecks([fail("account.github")], rows).state).toBe("failed");
      });

      test("a warning-severity fail never counts against canInstall's check", () => {
        const checks = [{ name: "tool.shell", status: "fail" as const, detail: "", severity: "warning" as const }];
        expect(outcomeFromChecks(checks)).toEqual({ state: "done", detail: "0 checks passed" });
      });

      // verify runs seconds after services.start kickstarts the daemon; its
      // launchctl/worktrees sub-probes can still be inconclusive then, which
      // the row rightly reports as a failure — so verify re-reads while the
      // daemon is the only thing failing, and never for anything else.
      test("settleChecks re-reads while tool.daemon is the only critical failure, then returns the settled checks", async () => {
        const daemonDown = [{ name: "tool.daemon", status: "fail" as const, detail: "worktrees endpoint check failed (daemon unreachable)", severity: "critical" as const }];
        const daemonUp = [{ name: "tool.daemon", status: "pass" as const, detail: "pid 1", severity: "critical" as const }];
        const reads = [daemonDown, daemonDown, daemonUp];
        const slept: number[] = [];
        const checks = await settleChecks(async () => reads.shift()!, { attempts: 5, intervalMs: 3000, sleep: async (ms) => { slept.push(ms); } });
        expect(checks).toEqual(daemonUp);
        expect(slept).toEqual([3000, 3000]);
      });

      /** The row's own words, never a hand-copied string: what verify settles on is a contract with `teamSyncRow`, and a fixture would let the two drift apart silently. */
      async function teamSyncWarn(slugs: string[], entries: Record<string, unknown>[]) {
        const r = await teamSyncRow(slugs, async () => entries as never, () => 1_000_000, 300);
        return { name: "team.sync", status: "warn" as const, detail: r!.detail, severity: "warning" as const };
      }

      const clone = (over: Record<string, unknown>) => ({ slug: "acme", lastPullAt: 900_000, pushPending: false, lastPushError: null, lastPullError: null, conflicted: null, ...over });

      // A joiner's clone starts its first pull the moment the engine boots,
      // so a row saying nothing has pulled yet right after join means "the
      // engine hasn't started yet", not a real failure, and verify waits it
      // out the same as tool.daemon.
      test("settleChecks re-reads while team.sync says no clone has pulled yet, then returns the settled checks", async () => {
        const neverPulled = [await teamSyncWarn(["acme"], [clone({ lastPullAt: 0 })])];
        const pulled = [{ name: "team.sync", status: "pass" as const, detail: "1 clone in sync", severity: "warning" as const }];
        const reads = [neverPulled, neverPulled, pulled];
        const slept: number[] = [];
        const checks = await settleChecks(async () => reads.shift()!, { attempts: 5, intervalMs: 3000, sleep: async (ms) => { slept.push(ms); } });
        expect(checks).toEqual(pulled);
        expect(slept).toEqual([3000, 3000]);
      });

      // The detail is assembled from team slugs and raw git stderr, so a
      // free-text match hands either of them the power to make verify sleep
      // its whole budget.
      test("settleChecks never waits on a slug or a git error that happens to contain the settling word", async () => {
        const cases = [
          await teamSyncWarn(["never-team"], [clone({ slug: "never-team", lastPullAt: 1 })]),
          await teamSyncWarn(["acme"], [clone({ lastPullError: "fatal: could not read Username: never" })]),
        ];
        for (const check of cases) {
          expect(check.detail).toContain("never");
          let slept = 0;
          const out = await settleChecks(async () => [check], { attempts: 5, intervalMs: 3000, sleep: async () => { slept++; } });
          expect(out).toEqual([check]);
          expect(slept).toBe(0);
        }
      });

      test("a critical failure verify cannot settle is judged on the first read, even while team.sync waits for its first pull", async () => {
        const checks = [
          { name: "tool.app", status: "fail" as const, detail: "mattstack.app not found", severity: "critical" as const },
          await teamSyncWarn(["acme"], [clone({ lastPullAt: 0 })]),
        ];
        let reads = 0;
        let slept = 0;
        const out = await settleChecks(async () => { reads++; return checks; }, { attempts: 5, intervalMs: 3000, sleep: async () => { slept++; } });
        expect(out).toEqual(checks);
        expect(reads).toBe(1);
        expect(slept).toBe(0);
      });

      test("settleChecks gives up after its attempts, and never waits when something other than the daemon fails", async () => {
        const daemonDown = [{ name: "tool.daemon", status: "fail" as const, detail: "", severity: "critical" as const }];
        let reads = 0;
        const stuck = await settleChecks(async () => { reads++; return daemonDown; }, { attempts: 3, intervalMs: 1, sleep: async () => {} });
        expect(stuck).toEqual(daemonDown);
        expect(reads).toBe(3);
        const other = [{ name: "tool.rt", status: "fail" as const, detail: "", severity: "critical" as const }, ...daemonDown];
        let slept = 0;
        const out = await settleChecks(async () => other, { attempts: 3, intervalMs: 1, sleep: async () => { slept++; } });
        expect(out).toEqual(other);
        expect(slept).toBe(0);
      });

      test("idempotent: same input twice -> identical output", () => {
        const checks = [{ name: "tool.app", status: "fail" as const, detail: "", severity: "critical" as const }];
        expect(outcomeFromChecks(checks)).toEqual(outcomeFromChecks(checks));
      });
    });

    describe("verifyStep — integration over the real composePlan", () => {
      test("a bare fresh machine has at least one required-missing row (tool.app) -> failed", async () => {
        const p = fakeProbes({ home });
        const { ctx } = makeCtx(p, { ci: true });
        const outcome = await verifyStep.run(ctx);
        expect(outcome.state).toBe("failed");
        expect(detailOf(outcome)).toContain(`${brand.bundleName("prod")}`);
        expect(detailOf(outcome)).not.toContain("tool.app");
        expect(remedyOf(outcome)).toBe("Run rt verify for details");
      });

      test("idempotent re-run: the same bare machine reports the same failure twice", async () => {
        const p = fakeProbes({ home });
        const first = await verifyStep.run(makeCtx(p, { ci: true }).ctx);
        const second = await verifyStep.run(makeCtx(p, { ci: true }).ctx);
        expect(first).toEqual(second);
      });

      test("reads secret presence through ctx.secretPresence, never builds its own real seam", async () => {
        // composePlan re-derives its own TeamSnapshot straight off disk (it
        // never reads ctx.snapshot) — a declared forge is what makes
        // accountRows actually call secrets.has(), so the team store needs a
        // real (if minimal) settings.team.jsonc plus the integration setting,
        // the same seeding pattern lib/daemon/__tests__/repo-tracking.test.ts
        // uses for a `scope: "team"` write.
        seedOrg({ org: "acme", username: "dev1", roles: { admins: ["dev1"], teams: {} } });
        setSetting("mattstack.integrations", { forge: { host: "github.com", provider: "github" } }, "org");

        let calls = 0;
        const p = fakeProbes({ home });
        const { ctx } = makeCtx(p, {
          ci: true,
          team: { slug: "acme", name: "Acme", mode: "none" },
          secretPresence: {
            has: async () => {
              calls += 1;
              return null;
            },
          },
        });

        await verifyStep.run(ctx);
        expect(calls).toBeGreaterThan(0);
      });
    });
  });

  describe("linear.mcp", () => {
    const KEY = "lin_api_testkey";
    const hosted = { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: `Bearer ${KEY}` } };
    const withKey = { has: async () => KEY };
    const noKey = { has: async () => null };

    test("no stored key -> skipped, nothing written", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p, { secretPresence: noKey });
      expect(await linearMcpStep.run(ctx)).toEqual({ state: "skipped", detail: "No Linear account connected yet. Connect Linear, then Retry" });
      expect(p.calls.writes).toEqual({});
    });

    test("key stored, no config file -> writes the entry into the fake HOME only", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      const outcome = await linearMcpStep.run(ctx);
      expect(outcome.state).toBe("done");
      const written = JSON.parse(p.readFile(`${home}/.claude.json`)!);
      expect(written.mcpServers.linear).toEqual(hosted);
      for (const path of Object.keys(p.calls.writes)) expect(path.startsWith(home)).toBe(true);
    });

    test("an existing differently-named Linear MCP is preserved and `linear` is still added", async () => {
      const before = { numStartups: 7, mcpServers: { "linear-matt": { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer other" } } } };
      const p = fakeProbes({ home, env: {}, files: { [`${home}/.claude.json`]: JSON.stringify(before, null, 2) } });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      expect((await linearMcpStep.run(ctx)).state).toBe("done");
      const written = JSON.parse(p.readFile(`${home}/.claude.json`)!);
      expect(written.mcpServers["linear-matt"]).toEqual(before.mcpServers["linear-matt"]);
      expect(written.mcpServers.linear).toEqual(hosted);
      expect(written.numStartups).toBe(7);
    });

    test("running twice is a no-op the second time", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      expect((await linearMcpStep.run(ctx)).state).toBe("done");
      const afterFirst = p.readFile(`${home}/.claude.json`);
      const renamesAfterFirst = p.calls.renames.length;
      expect(await linearMcpStep.run(ctx)).toEqual({ state: "skipped", detail: "Already set up" });
      expect(p.readFile(`${home}/.claude.json`)).toBe(afterFirst);
      expect(p.calls.renames.length).toBe(renamesAfterFirst);
    });

    test("the name `linear` taken by an unrelated server is never taken over", async () => {
      const railway = { type: "http", url: "https://mcp.railway.app/mcp" };
      const p = fakeProbes({ home, env: {}, files: { [`${home}/.claude.json`]: JSON.stringify({ mcpServers: { linear: railway } }) } });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      expect(await linearMcpStep.run(ctx)).toEqual({ state: "skipped", detail: "Already set up" });
      expect(JSON.parse(p.readFile(`${home}/.claude.json`)!).mcpServers.linear).toEqual(railway);
    });

    test("an unparsable config is failed, never replaced", async () => {
      const p = fakeProbes({ home, env: {}, files: { [`${home}/.claude.json`]: "{ not json" } });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      const outcome = await linearMcpStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(p.readFile(`${home}/.claude.json`)).toBe("{ not json");
    });

    test("a config that exists but cannot be read is failed, never replaced", async () => {
      const path = `${home}/.claude.json`;
      const p = fakeProbes({ home, env: {}, files: { [path]: JSON.stringify({ numStartups: 7 }) }, unreadable: [path] });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      const outcome = await linearMcpStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain("Could not read");
      expect(p.calls.writes).toEqual({});
      expect(p.calls.renames).toEqual([]);
    });

    test("CLAUDE_CONFIG_DIR is honored", async () => {
      const p = fakeProbes({ home, env: { CLAUDE_CONFIG_DIR: `${home}/alt` } });
      const { ctx } = makeCtx(p, { secretPresence: withKey });
      expect((await linearMcpStep.run(ctx)).state).toBe("done");
      expect(p.readFile(`${home}/alt/.claude.json`)).not.toBeNull();
      expect(p.readFile(`${home}/.claude.json`)).toBeNull();
    });

    test("the key is registered for redaction before anything is written", async () => {
      const redacted: string[] = [];
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p, { secretPresence: withKey, redact: (v: string) => redacted.push(v) });
      await linearMcpStep.run(ctx);
      expect(redacted).toContain(KEY);
    });

    test("what Claude Code saves while the key is read survives the write", async () => {
      const path = `${home}/.claude.json`;
      const p = fakeProbes({ home, env: {}, files: { [path]: JSON.stringify({ numStartups: 7 }) } });
      const savedMeanwhile = {
        has: async () => {
          p.writeFile(path, JSON.stringify({ numStartups: 8, oauthAccount: { emailAddress: "a@b.c" } }));
          return KEY;
        },
      };
      const { ctx } = makeCtx(p, { secretPresence: savedMeanwhile });
      expect((await linearMcpStep.run(ctx)).state).toBe("done");
      const written = JSON.parse(p.readFile(path)!);
      expect(written.oauthAccount).toEqual({ emailAddress: "a@b.c" });
      expect(written.numStartups).toBe(8);
      expect(written.mcpServers.linear).toEqual(hosted);
    });

    test("a linear entry added while the key is read is left as it is", async () => {
      const path = `${home}/.claude.json`;
      const theirs = { type: "http", url: "https://example.com/mcp" };
      const p = fakeProbes({ home, env: {} });
      const addedMeanwhile = {
        has: async () => {
          p.writeFile(path, JSON.stringify({ mcpServers: { linear: theirs } }));
          return KEY;
        },
      };
      const { ctx } = makeCtx(p, { secretPresence: addedMeanwhile });
      expect(await linearMcpStep.run(ctx)).toEqual({ state: "skipped", detail: "Already set up" });
      expect(JSON.parse(p.readFile(path)!).mcpServers.linear).toEqual(theirs);
    });
  });

  describe("claude.permissions", () => {
    const settingsPath = () => `${home}/.claude/settings.json`;

    test("BASE_PERMISSIONS is exactly the six declared entries, verbatim", () => {
      expect(BASE_PERMISSIONS).toEqual([
        "mcp__plugin_fast-browser_fast-browser",
        "mcp__plugin_mattstack_mattstack",
        "EnterWorktree",
        "Bash(claude plugin update *)",
        "Bash(rt gate *)",
        "Bash(rt events wait *)",
      ]);
    });

    // An allow rule resolves before the auto-mode classifier, so a git grant
    // here would skip the force-push and `rebase --exec` blocks the
    // classifier applies to every other pane.
    test("no git verb is pre-approved", () => {
      expect(BASE_PERMISSIONS.filter((e) => e.startsWith("Bash(git "))).toEqual([]);
    });

    // Filtering a non-string out of `allow` and then writing the filtered array
    // back is silent data loss. Refusing is the only safe answer: rt does not
    // know what that entry meant, and Claude Code may.
    test("an allow array holding a non-string is refused, not rewritten without it", async () => {
      const raw = JSON.stringify({ permissions: { allow: ["WebFetch", 7] } });
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: raw } });
      const { ctx } = makeCtx(p);
      const outcome = await claudePermissionsStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(p.readFile(settingsPath())).toBe(raw);
    });

    // A temp-file-plus-rename replaces the symlink's own directory entry, so a
    // settings.json managed out of a dotfiles repo would be silently detached
    // from its source and the real file left unchanged.
    test("a settings.json symlink is written through, not replaced", async () => {
      const target = `${home}/dotfiles/claude-settings.json`;
      const p = fakeProbes({
        home,
        env: {},
        files: { [target]: JSON.stringify({ permissions: { allow: ["WebFetch"] } }) },
        links: { [settingsPath()]: target },
      });
      const { ctx } = makeCtx(p);
      const outcome = await claudePermissionsStep.run(ctx);
      expect(outcome.state).toBe("done");
      expect(p.readlink(settingsPath())).toBe(target);
      expect(JSON.parse(p.readFile(target)!).permissions.allow).toContain("EnterWorktree");
    });

    test("existing allow keeps its entries and order, missing baseline entries are appended", async () => {
      const existingAllow = ["Bash(glab *)", "Bash(npm publish)", "WebFetch"];
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify({ permissions: { allow: existingAllow } }) } });
      const { ctx } = makeCtx(p);
      const outcome = await claudePermissionsStep.run(ctx);
      expect(outcome.state).toBe("done");
      const written = JSON.parse(p.readFile(settingsPath())!);
      expect(written.permissions.allow.slice(0, 3)).toEqual(existingAllow);
      expect(written.permissions.allow.slice(3)).toEqual(BASE_PERMISSIONS.filter((e) => e !== "Bash(glab *)"));
    });

    test("every unrelated top-level key survives the write with its exact value", async () => {
      const before = {
        model: "opus",
        statusLine: { type: "command", command: "echo hi" },
        env: { FOO: "bar" },
        enabledPlugins: ["mattstack@mattstack"],
        hooks: { PreToolUse: [] },
      };
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify(before) } });
      const { ctx } = makeCtx(p);
      expect((await claudePermissionsStep.run(ctx)).state).toBe("done");
      const written = JSON.parse(p.readFile(settingsPath())!);
      for (const [key, value] of Object.entries(before)) expect(written[key]).toEqual(value);
    });

    // Claude Code's own starting mode is auto only on the Pro, Max and Team
    // plans; an Enterprise plan or a Console key starts in manual mode, where
    // every git and rt call in an unattended pane prompts.
    test("no permissions key at all -> created with the allow list and defaultMode auto", async () => {
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify({ model: "sonnet" }) } });
      const { ctx } = makeCtx(p);
      await claudePermissionsStep.run(ctx);
      const written = JSON.parse(p.readFile(settingsPath())!);
      expect(written.permissions).toEqual({ defaultMode: "auto", allow: BASE_PERMISSIONS });
    });

    test("crossSessionInbound absent -> seeded accept", async () => {
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify({ model: "sonnet" }) } });
      const { ctx } = makeCtx(p);
      await claudePermissionsStep.run(ctx);
      expect(JSON.parse(p.readFile(settingsPath())!).crossSessionInbound).toBe("accept");
    });

    test("an existing crossSessionInbound of any value is left untouched", async () => {
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify({ crossSessionInbound: "ask" }) } });
      const { ctx } = makeCtx(p);
      await claudePermissionsStep.run(ctx);
      expect(JSON.parse(p.readFile(settingsPath())!).crossSessionInbound).toBe("ask");
    });

    test("only crossSessionInbound missing still writes", async () => {
      const full = { permissions: { defaultMode: "auto", allow: BASE_PERMISSIONS } };
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify(full) } });
      const { ctx } = makeCtx(p);
      expect((await claudePermissionsStep.run(ctx)).state).toBe("done");
      expect(JSON.parse(p.readFile(settingsPath())!).crossSessionInbound).toBe("accept");
    });

    test("an existing defaultMode of any value is left untouched", async () => {
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify({ permissions: { defaultMode: "acceptEdits", allow: [] } }) } });
      const { ctx } = makeCtx(p);
      await claudePermissionsStep.run(ctx);
      const written = JSON.parse(p.readFile(settingsPath())!);
      expect(written.permissions.defaultMode).toBe("acceptEdits");
    });

    test("every baseline entry present but no defaultMode -> defaultMode (and crossSessionInbound) are added, and the step reports done", async () => {
      const before = { permissions: { allow: BASE_PERMISSIONS, deny: ["WebFetch"] }, model: "sonnet" };
      const p = fakeProbes({ home, env: {}, files: { [settingsPath()]: JSON.stringify(before) } });
      const { ctx } = makeCtx(p);
      expect((await claudePermissionsStep.run(ctx)).state).toBe("done");
      const written = JSON.parse(p.readFile(settingsPath())!);
      expect(written).toEqual({ permissions: { allow: BASE_PERMISSIONS, deny: ["WebFetch"], defaultMode: "auto" }, model: "sonnet", crossSessionInbound: "accept", tui: "fullscreen" });
    });

    test("absent file -> created at 0600, containing the permissions block, crossSessionInbound and tui", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p);
      const outcome = await claudePermissionsStep.run(ctx);
      expect(outcome.state).toBe("done");
      const written = JSON.parse(p.readFile(settingsPath())!);
      expect(written).toEqual({ crossSessionInbound: "accept", tui: "fullscreen", permissions: { defaultMode: "auto", allow: BASE_PERMISSIONS } });
      expect(p.calls.modes[settingsPath()]).toBe(0o600);
    });

    test("an existing file's mode is preserved, not tightened to 0600", async () => {
      const path = settingsPath();
      const p = fakeProbes({ home, env: {}, files: { [path]: JSON.stringify({ model: "sonnet" }) }, modes: { [path]: 0o644 } });
      const { ctx } = makeCtx(p);
      await claudePermissionsStep.run(ctx);
      expect(p.calls.modes[path]).toBe(0o644);
    });

    test("an unparsable settings.json fails, naming the path, nothing written", async () => {
      const path = settingsPath();
      const p = fakeProbes({ home, env: {}, files: { [path]: "{ not json" } });
      const { ctx } = makeCtx(p);
      const outcome = await claudePermissionsStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain(path);
      expect(p.readFile(path)).toBe("{ not json");
    });

    test("a settings.json that exists but cannot be read fails, naming the path, nothing written", async () => {
      const path = settingsPath();
      const p = fakeProbes({ home, env: {}, files: { [path]: JSON.stringify({ model: "sonnet" }) }, unreadable: [path] });
      const { ctx } = makeCtx(p);
      const outcome = await claudePermissionsStep.run(ctx);
      expect(outcome.state).toBe("failed");
      expect(detailOf(outcome)).toContain(path);
      expect(p.calls.writes).toEqual({});
      expect(p.calls.renames).toEqual([]);
    });

    test("running twice is a no-op the second time", async () => {
      const p = fakeProbes({ home, env: {} });
      const { ctx } = makeCtx(p);
      expect((await claudePermissionsStep.run(ctx)).state).toBe("done");
      const afterFirst = p.readFile(settingsPath());
      const renamesAfterFirst = p.calls.renames.length;
      expect(await claudePermissionsStep.run(ctx)).toEqual({ state: "skipped", detail: "Baseline permissions already present" });
      expect(p.readFile(settingsPath())).toBe(afterFirst);
      expect(p.calls.renames.length).toBe(renamesAfterFirst);
    });

    test("multiple config dirs each get their own union, independently", () => {
      const p = fakeProbes({ home, env: {} });
      const a = applyBaselinePermissions(p, `${home}/.claude`);
      const b = applyBaselinePermissions(p, `${home}/alt-claude`);
      expect(a.wrote).toBe(true);
      expect(b.wrote).toBe(true);
      expect(JSON.parse(p.readFile(`${home}/.claude/settings.json`)!).permissions.allow).toEqual(BASE_PERMISSIONS);
      expect(JSON.parse(p.readFile(`${home}/alt-claude/settings.json`)!).permissions.allow).toEqual(BASE_PERMISSIONS);
    });

    describe("fullscreen default (RT-513)", () => {
      let current: ReturnType<typeof fakeProbes>;
      const tui = () => JSON.parse(current.readFile(settingsPath())!)?.tui;
      const setup = (files: Record<string, string> = {}) => {
        current = fakeProbes({ home, env: {}, files });
        return current;
      };

      test("no tui key -> fullscreen written on apply", async () => {
        const p = setup({ [settingsPath()]: JSON.stringify({ model: "sonnet" }) });
        await claudePermissionsStep.run(makeCtx(p).ctx);
        expect(tui()).toBe("fullscreen");
      });

      test("every config dir gets it", () => {
        const p = setup();
        applyBaselinePermissions(p, `${home}/.claude`);
        applyBaselinePermissions(p, `${home}/alt-claude`);
        expect(JSON.parse(p.readFile(`${home}/alt-claude/settings.json`)!).tui).toBe("fullscreen");
        expect(JSON.parse(p.readFile(`${home}/.claude/settings.json`)!).tui).toBe("fullscreen");
      });

      test.each(["default", "fullscreen", "custom", 7])("existing tui %p is left untouched on apply and update", async (value) => {
        const raw = JSON.stringify({ tui: value, permissions: { defaultMode: "auto", allow: BASE_PERMISSIONS }, crossSessionInbound: "accept" });
        const p = setup({ [settingsPath()]: raw });
        expect(await claudePermissionsStep.run(makeCtx(p).ctx)).toEqual({ state: "skipped", detail: "Baseline permissions already present" });
        expect(await claudePermissionsStep.run(makeCtx(p, { update: true }).ctx)).toEqual({ state: "skipped", detail: "Baseline permissions already present" });
        expect(p.readFile(settingsPath())).toBe(raw);
      });

      test("setup-state records the dir rt set it in", async () => {
        const p = setup();
        await claudePermissionsStep.run(makeCtx(p).ctx);
        expect(readSetupState(p).claudeFullscreenDirs).toEqual([`${home}/.claude`]);
      });

      test("an update run does not put it back after the member removed it", async () => {
        const p = setup();
        await claudePermissionsStep.run(makeCtx(p).ctx);
        const settings = JSON.parse(p.readFile(settingsPath())!);
        delete settings.tui;
        p.writeFile(settingsPath(), JSON.stringify(settings));
        await claudePermissionsStep.run(makeCtx(p, { update: true }).ctx);
        expect(tui()).toBeUndefined();
      });

      test("an update run does not overwrite a value the member changed it to", async () => {
        const p = setup();
        await claudePermissionsStep.run(makeCtx(p).ctx);
        const settings = JSON.parse(p.readFile(settingsPath())!);
        settings.tui = "default";
        p.writeFile(settingsPath(), JSON.stringify(settings));
        await claudePermissionsStep.run(makeCtx(p, { update: true }).ctx);
        expect(tui()).toBe("default");
      });

      test("an update run seeds a dir rt has no record of", async () => {
        const p = setup({ [settingsPath()]: JSON.stringify({ permissions: { defaultMode: "auto", allow: BASE_PERMISSIONS }, crossSessionInbound: "accept" }) });
        const outcome = await claudePermissionsStep.run(makeCtx(p, { update: true }).ctx);
        expect(tui()).toBe("fullscreen");
        expect(outcome.state).toBe("done");
      });

      test("only tui seeded -> detail does not claim permissions were added", async () => {
        const p = setup({ [settingsPath()]: JSON.stringify({ permissions: { defaultMode: "auto", allow: BASE_PERMISSIONS }, crossSessionInbound: "accept" }) });
        const outcome = await claudePermissionsStep.run(makeCtx(p, { update: true }).ctx);
        expect(outcome.detail).not.toContain("baseline");
      });

      test("the recorded key is the CLAUDE_CONFIG_DIR path, trailing slash dropped", async () => {
        const p = fakeProbes({ home, env: { CLAUDE_CONFIG_DIR: `${home}/alt/` } });
        await claudePermissionsStep.run(makeCtx(p).ctx);
        expect(readSetupState(p).claudeFullscreenDirs).toEqual([`${home}/alt`]);
      });

      test("an apply run after the member removed it seeds it again", async () => {
        const p = setup();
        await claudePermissionsStep.run(makeCtx(p).ctx);
        const settings = JSON.parse(p.readFile(settingsPath())!);
        delete settings.tui;
        p.writeFile(settingsPath(), JSON.stringify(settings));
        await claudePermissionsStep.run(makeCtx(p).ctx);
        expect(tui()).toBe("fullscreen");
      });

      test("the done detail says what was set and how to change it back", async () => {
        const p = setup();
        const outcome = await claudePermissionsStep.run(makeCtx(p).ctx);
        expect(outcome.detail).toContain("fullscreen");
        expect(outcome.detail).toContain('"tui"');
      });
    });

    test("CLAUDE_CONFIG_DIR is honored", async () => {
      const p = fakeProbes({ home, env: { CLAUDE_CONFIG_DIR: `${home}/alt` } });
      const { ctx } = makeCtx(p);
      expect((await claudePermissionsStep.run(ctx)).state).toBe("done");
      expect(p.readFile(`${home}/alt/settings.json`)).not.toBeNull();
      expect(p.readFile(settingsPath())).toBeNull();
    });
  });
});
