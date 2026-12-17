/**
 * lib/settings/resolve.ts — the resolver: 8-scope overlay, per-key merge,
 * teamLocked, variables, provenance.
 *
 * Every test re-points HOME to a fresh temp dir (the lib/worktree/config.test.ts
 * pattern): store files are process-global state — rt-paths resolves HOME at
 * call time — so tests must never share a tree. console.warn is spied for the
 * whole suite both to keep the run quiet and because "warn + skip" is the
 * specified behaviour for several degrades, so the spy IS the assertion.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import {
  machineSettingsPath,
  orgSettingsPath,
  teamSettingsPath,
  orgsDir,
  userSettingsPath,
} from "../paths.ts";
import { getDef, type SettingDef, type SettingScope } from "../registry-machinery.ts";
import {
  expandVariables,
  explainSetting,
  getOrgSetting,
  getSetting,
  listSettings,
  listUnregisteredSettings,
  repoSectionsFor,
  setSettingsLogSink,
  setSettingsWarnSink,
  teamAliasesIn,
  teamAliasesSeen,
  type ExplainRow,
  type Provenance,
} from "../resolve.ts";
import { withMigration } from "./with-migration.ts";
import { withSchema } from "./with-schema.ts";
import { suspendRepoOnly } from "./without-repo-only.ts";
import { seedOrg } from "../../../test/org-fixture.ts";

const SNAPSHOT = { type: "object", properties: { enabled: { type: "boolean" }, debounceSec: { type: "number" } }, required: ["enabled", "debounceSec"] };

const IDENTITY = "gitlab.example.com/acme/app";
const ORG = "acme";
const TEAM = "widgets";

describe("settings/resolve", () => {
  const origHome = process.env.HOME;
  let home: string;
  let warnSpy: ReturnType<typeof spyOn<Console, "warn">>;

  // These keys stand in for any repo-scoped key in the generic ladder tests;
  // repoOnly itself is pinned in its own describe below.
  let restoreRepoOnly: () => void;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "rt-settings-resolve-")));
    process.env.HOME = home;
    warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    restoreRepoOnly = suspendRepoOnly(["rt.intercepts", "rt.worktrees", "rt.roles"]);
  });

  afterEach(() => {
    restoreRepoOnly();
    warnSpy.mockRestore();
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
  });

  // ─── fixtures ──────────────────────────────────────────────────────────────

  function write(file: string, obj: unknown): void {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(obj, null, 2));
  }

  const writeUser = (obj: unknown) => write(userSettingsPath(), obj);
  const writeMachine = (obj: unknown) => write(machineSettingsPath(), obj);
  const writeOrg = (obj: unknown) => write(orgSettingsPath(ORG), obj);
  /** Puts this Mac on `TEAM` and writes that team's store. */
  const writeTeam = (obj: unknown) => {
    seedOrg({ org: ORG, username: "dev1", roster: [{ username: "dev1", teams: [TEAM] }], teams: { [TEAM]: obj as Record<string, unknown> } });
  };

  /**
   * No wave-1 key carries `teamLocked` yet, but the resolver must implement
   * the rule before the first locked key lands. The registry's defs are shared
   * objects (getDef returns the live entry), so a test can flip the flag for
   * the duration of one assertion and put it back.
   */
  function withTeamLocked(key: string, fn: () => void): void {
    const def = getDef(key) as SettingDef;
    const prev = def.teamLocked;
    def.teamLocked = true;
    try {
      fn();
    } finally {
      if (prev === undefined) delete def.teamLocked;
      else def.teamLocked = prev;
    }
  }

  /**
   * `rt.homeSnapshot` is registered `scopes: ["machine"]` only, so a team-store
   * write to it is normally refused for the store, before the schema check
   * ever runs. Widening `scopes` for one assertion (same live-def-mutation
   * technique as `withTeamLocked`) isolates the schema-labeling behavior from
   * that unrelated store guard, so the nonconforming-vs-invalid distinction can
   * be pinned against the team rung too, not only the machine rung.
   */
  function withScope(key: string, scope: SettingScope, fn: () => void): void {
    const def = getDef(key) as SettingDef;
    const prev = def.scopes;
    def.scopes = [...prev, scope];
    try {
      fn();
    } finally {
      def.scopes = prev;
    }
  }

  // ─── repoOnly: global sections are refused ─────────────────────────────────

  describe("repoOnly keys", () => {
    beforeEach(() => {
      restoreRepoOnly();
      restoreRepoOnly = () => {};
    });

    test("a global value is refused: explain marks it invalid and getSetting ignores it", () => {
      writeUser({ "rt.intercepts": [{ id: "global" }] });
      writeOrg({ repos: { [IDENTITY]: { "rt.intercepts": [{ id: "team.repo" }] } } });

      const got = getSetting("rt.intercepts", { repoIdentity: IDENTITY });
      expect(got.value).toEqual([{ id: "team.repo" }]);
      expect(got.provenance).toEqual([{ scope: "org.repo", file: orgSettingsPath(ORG) }]);

      const user = explainSetting("rt.intercepts", { repoIdentity: IDENTITY }).find((r) => r.scope === "user");
      expect(user?.present).toBe(true);
      expect(user?.invalid).toMatch(/repo-only/);
    });

    test("with no repo, a repo-only key resolves to its registry default and nothing else", () => {
      writeMachine({ "rt.worktrees": { onDeck: 4 } });

      const got = getSetting("rt.worktrees");
      expect(got.value).toEqual({ onDeck: 0 });
      expect(got.provenance).toEqual([{ scope: "default", file: null }]);
    });

    test("a key with no registry default and nothing set resolves to undefined with empty provenance", () => {
      const got = getSetting("rt.dopplerTemplate", { repoIdentity: IDENTITY });

      expect(got.value).toBeUndefined();
      expect(got.provenance).toEqual([]);
    });
  });

  // ─── precedence: the full scope ladder ─────────────────────────────────────

  describe("scope precedence", () => {
    type Layer = "org" | "team" | "user" | "org.repo" | "team.repo" | "user.repo" | "machine" | "machine.repo";

    // weakest → strongest, exactly the spec's ladder minus `default`
    // (rt.intercepts has no registry default; the default rung is covered by
    // its own test below with rt.worktrees).
    const LADDER: Layer[] = ["org", "team", "user", "org.repo", "team.repo", "user.repo", "machine", "machine.repo"];

    const marker = (layer: Layer) => [{ id: layer }];

    function fileFor(layer: Layer): string {
      if (layer === "org" || layer === "org.repo") return orgSettingsPath(ORG);
      if (layer === "team" || layer === "team.repo") return teamSettingsPath(ORG, TEAM);
      if (layer === "user" || layer === "user.repo") return userSettingsPath();
      return machineSettingsPath();
    }

    /** Writes every store so that exactly `active` layers hold a value. */
    function writeLayers(active: Layer[]): void {
      const on = (l: Layer) => active.includes(l);
      const global = (l: Layer) => (on(l) ? { "rt.intercepts": marker(l) } : {});
      const repos = (l: Layer) => (on(l) ? { [IDENTITY]: { "rt.intercepts": marker(l) } } : {});

      seedOrg({
        org: ORG,
        username: "dev1",
        roster: [{ username: "dev1", teams: [TEAM] }],
        settings: { ...global("org"), repos: repos("org.repo") },
        teams: { [TEAM]: { ...global("team"), repos: repos("team.repo") } },
      });
      writeUser({ ...global("user"), repos: repos("user.repo") });
      writeMachine({ ...global("machine"), repos: repos("machine.repo") });
    }

    test("every scope beats every weaker scope, and provenance names the winner alone", () => {
      for (let i = LADDER.length - 1; i >= 0; i--) {
        const active = LADDER.slice(0, i + 1);
        const expected = LADDER[i] as Layer;
        writeLayers(active);

        const got = getSetting<Array<{ id: string }>>("rt.intercepts", {
          repoIdentity: IDENTITY,
        });

        expect(got.value).toEqual([{ id: expected }]);
        expect(got.provenance).toEqual([{ scope: expected, file: fileFor(expected) }]);
      }
    });

    test("a replace key with nothing set anywhere resolves to its registry default", () => {
      const got = getSetting("rt.intercepts", { repoIdentity: IDENTITY });

      expect(got.value).toEqual([]);
      expect(got.provenance).toEqual([{ scope: "default", file: null }]);
    });

    test("the registry default is the weakest rung and carries a null file", () => {
      const got = getSetting("rt.worktrees", { repoIdentity: IDENTITY });

      expect(got.value).toEqual({ onDeck: 0 });
      expect(got.provenance).toEqual([{ scope: "default", file: null }]);
    });
  });

  describe("org and team layers", () => {
    const roster = [
      { username: "dev1", teams: ["widgets"] },
      { username: "dev2", teams: ["widgets", "gadgets"] },
    ];

    function seed(username: string | undefined): void {
      seedOrg({
        org: ORG,
        ...(username ? { username } : {}),
        roster,
        settings: { "board.title": "Acme", "board.gitlabHost": "gitlab.example.com" },
        teams: { widgets: { "board.title": "Widgets" }, gadgets: { "board.title": "Gadgets" } },
      });
    }

    test("the active team's value replaces the org's, and the org's shows through where the team is silent", () => {
      seed("dev1");
      expect(getSetting<string>("board.title")).toEqual({ value: "Widgets", provenance: [{ scope: "team", file: teamSettingsPath(ORG, "widgets") }] });
      expect(getSetting<string>("board.gitlabHost")).toEqual({ value: "gitlab.example.com", provenance: [{ scope: "org", file: orgSettingsPath(ORG) }] });
    });

    test("a member on two teams reads the one mattstack.activeTeam names", () => {
      seed("dev2");
      expect(getSetting<string>("board.title").value).toBe("Widgets");
      writeUser({ "mattstack.activeTeam": "gadgets" });
      expect(getSetting<string>("board.title").value).toBe("Gadgets");
    });

    test("a Mac with no active team reads the org layer and skips the team rung", () => {
      seed("stranger");
      expect(getSetting<string>("board.title").value).toBe("Acme");
      const rows = explainSetting("board.title");
      expect(rows.map((r) => r.scope)).toEqual(["default", "org", "team", "user", "machine"]);
      expect(rows.find((r) => r.scope === "team")).toEqual({ scope: "team", file: null, present: false });
    });

    test("opts.team reads as another team, and null reads the org alone", () => {
      seed("dev1");
      expect(getSetting<string>("board.title", { team: "gadgets" }).value).toBe("Gadgets");
      expect(getSetting<string>("board.title", { team: null }).value).toBe("Acme");
      expect(() => getSetting("board.title", { team: "../x" })).toThrow(/not a team name/);
    });

    test("a team the roster lists whose folder is not on disk reads as the org layer", () => {
      seedOrg({ org: ORG, username: "dev1", roster: [{ username: "dev1", teams: ["sprockets"] }], settings: { "board.title": "Acme" } });
      expect(getSetting<string>("board.title").value).toBe("Acme");
      const team = explainSetting("board.title").find((r) => r.scope === "team");
      expect(team).toEqual({ scope: "team", file: teamSettingsPath(ORG, "sprockets"), present: false });
    });

    test("an org-only key in a team store is refused as not settable there", () => {
      seedOrg({ org: ORG, username: "dev1", roster, teams: { widgets: { "mattstack.roster": [{ username: "intruder", teams: ["widgets"] }] } } });
      const got = getSetting<{ username: string }[]>("mattstack.roster");
      expect(got.value.map((e) => e.username)).toEqual(["dev1", "dev2"]);
      expect(got.provenance).toEqual([{ scope: "org", file: orgSettingsPath(ORG) }]);
    });

    test("getOrgSetting reads the org store alone, never the active team's override", () => {
      seedOrg({
        org: ORG,
        username: "dev1",
        roster,
        settings: { "board.title": "Acme", repos: { [IDENTITY]: { "rt.intercepts": [{ id: "org" }] } } },
        teams: { widgets: { "board.title": "Widgets", repos: { [IDENTITY]: { "rt.intercepts": [{ id: "team" }] } } } },
      });
      expect(getSetting<string>("board.title").value).toBe("Widgets");
      expect(getOrgSetting<string>("board.title")).toBe("Acme");
      expect(getOrgSetting<{ id: string }[]>("rt.intercepts", { repoIdentity: IDENTITY })).toEqual([{ id: "org" }]);
      expect(getOrgSetting("board.gitlabHost")).toBeUndefined();
    });

    test("with two org clones only the first by name is read, and rt warns once", () => {
      setSettingsWarnSink(null);
      seedOrg({ org: "acme", settings: { "board.title": "Acme" } });
      seedOrg({ org: "zeta", settings: { "board.title": "Zeta" } });
      expect(getSetting<string>("board.title").value).toBe("Acme");
      getSetting<string>("board.title");
      const multi = warnSpy.mock.calls.filter(([msg]) => String(msg).includes("org clones"));
      expect(multi.length).toBe(1);
    });
  });

  // ─── add merge ─────────────────────────────────────────────────────────────

  test("board.shareClaudeUsage: a team's choice beats the org's, a person's beats both, and the answer says whose it is", () => {
    const at = (org: boolean, team?: boolean, user?: boolean) => {
      seedOrg({
        org: ORG,
        username: "dev1",
        roster: [{ username: "dev1", teams: [TEAM] }],
        settings: { "board.shareClaudeUsage": org },
        teams: { [TEAM]: team === undefined ? {} : { "board.shareClaudeUsage": team } },
      });
      writeUser(user === undefined ? {} : { "board.shareClaudeUsage": user });
      const r = getSetting<boolean>("board.shareClaudeUsage");
      return [r.value, r.provenance.map((p) => p.scope)];
    };
    expect(at(true)).toEqual([true, ["org"]]);
    expect(at(true, false)).toEqual([false, ["team"]]);
    expect(at(true, false, true)).toEqual([true, ["user"]]);
    expect(at(true, true, false)).toEqual([false, ["user"]]);
  });

  describe("add merge", () => {
    const roster = [{ username: "dev1", teams: ["widgets"] }];

    function seed(layers: { org?: unknown; team?: unknown; user?: unknown }): void {
      seedOrg({
        org: ORG,
        username: "dev1",
        roster,
        settings: layers.org === undefined ? {} : { "claude.plugins": layers.org },
        teams: { widgets: layers.team === undefined ? {} : { "claude.plugins": layers.team } },
      });
      if (layers.user !== undefined) writeUser({ "claude.plugins": layers.user });
    }

    test("every layer's list adds up, weakest first, without duplicates", () => {
      seed({ org: ["acme-tools@acme", "shared@acme"], team: ["widgets@acme", "shared@acme"], user: ["mine@elsewhere"] });
      const got = getSetting<string[]>("claude.plugins");
      expect(got.value).toEqual(["acme-tools@acme", "shared@acme", "widgets@acme", "mine@elsewhere"]);
      expect(got.provenance.map((p) => p.scope)).toEqual(["org", "team", "user"]);
    });

    test("each item names every layer it came from", () => {
      seed({ org: ["shared@acme"], team: ["widgets@acme"], user: ["shared@acme"] });
      const items = getSetting<string[]>("claude.plugins").items!;
      expect(items.map((i) => [i.value, i.sources.map((s) => s.scope)])).toEqual([
        ["shared@acme", ["org", "user"]],
        ["widgets@acme", ["team"]],
      ]);
    });

    test("a layer that holds a non-array is skipped as invalid and the others still add", () => {
      seed({ org: ["shared@acme"], team: "widgets@acme", user: ["mine@elsewhere"] });
      const got = getSetting<string[]>("claude.plugins");
      expect(got.value).toEqual(["shared@acme", "mine@elsewhere"]);
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('ignoring "claude.plugins" from the team scope'))).toBe(true);
    });

    test("an empty list everywhere resolves to [] and names the strongest layer", () => {
      seed({ org: [], user: [] });
      const got = getSetting<string[]>("claude.plugins");
      expect(got.value).toEqual([]);
      expect(got.provenance.map((p) => p.scope)).toEqual(["user"]);
      expect(got.items).toEqual([]);
    });

    test("nothing set anywhere resolves to the empty default", () => {
      const got = getSetting<string[]>("claude.plugins");
      expect(got.value).toEqual([]);
      expect(got.provenance.map((p) => p.scope)).toEqual(["default"]);
    });

    test("a key with no default and nothing set resolves to undefined with no items", () => {
      const got = getSetting<unknown>("chat.push.target");
      expect(got.value).toBeUndefined();
      expect(got.provenance).toEqual([]);
      expect(got.items).toBeUndefined();
    });

    test("items are expanded the same way as the value", () => {
      seedOrg({ org: ORG, username: "dev1", roster, settings: { "claude.marketplaces": ["${org}/market"] } });
      writeUser({ "claude.marketplaces": ["${home}/market"] });
      const expected = [join(orgsDir(), ORG, "market"), join(home, "market")];
      const got = getSetting<string[]>("claude.marketplaces");
      expect(got.value).toEqual(expected);
      expect(got.items!.map((i) => i.value)).toEqual(expected);
      const listed = listSettings().find((s) => s.key === "claude.marketplaces")!;
      expect(listed.items!.map((i) => i.value)).toEqual(expected);
      expect(getSetting<string[]>("claude.marketplaces", { expand: false }).items!.map((i) => i.value)).toEqual(["${org}/market", "${home}/market"]);
    });

    test("list leaves items raw beside a value it could not expand", () => {
      writeUser({ "claude.marketplaces": ["${repoRoot}/market"] });
      const listed = listSettings().find((s) => s.key === "claude.marketplaces")!;
      expect(listed.expandError).toBeDefined();
      expect(listed.items!.map((i) => i.value)).toEqual(["${repoRoot}/market"]);
    });

    test("a replace key carries no items", () => {
      writeOrg({ "board.title": "Acme" });
      expect(getSetting<string>("board.title").items).toBeUndefined();
    });
  });

  // ─── deep merge ────────────────────────────────────────────────────────────

  describe("deep merge", () => {
    test("the spec proof case: team + user + machine fields all survive", () => {
      writeOrg({
        "rt.worktrees": { onDeck: 3, ready: [{ run: "bun install" }, { run: "bun run build" }] },
      });
      writeUser({ "rt.worktrees": { namePool: ["alpha", "bravo"] } });
      writeMachine({
        "rt.worktrees": {
          onDeck: 5,
          root: "${repoRoot}/.worktrees",
          branchFormat: "<ticket>-<slug>",
        },
      });

      const got = getSetting<Record<string, unknown>>("rt.worktrees", {
        repoIdentity: IDENTITY,
        expandCtx: { repoRoot: "/repos/acme-dev" },
      });

      expect(got.value).toEqual({
        onDeck: 5, // machine beats team beats the registry default
        root: "/repos/acme-dev/.worktrees", // machine-only field (and expands)
        branchFormat: "<ticket>-<slug>", // machine-only field survives
        namePool: ["alpha", "bravo"], // user-only field
        ready: [{ run: "bun install" }, { run: "bun run build" }], // team-only field
      });
      expect(got.provenance).toEqual([
        { scope: "org", file: orgSettingsPath(ORG) },
        { scope: "user", file: userSettingsPath() },
        { scope: "machine", file: machineSettingsPath() },
      ]);
    });

    test("a scope whose every field was overridden is not listed as a contributor", () => {
      // The registry default {onDeck: 0} is entirely shadowed by the user store.
      writeUser({ "rt.worktrees": { onDeck: 7 } });

      const got = getSetting("rt.worktrees", { repoIdentity: IDENTITY });

      expect(got.value).toEqual({ onDeck: 7 });
      expect(got.provenance).toEqual([{ scope: "user", file: userSettingsPath() }]);
    });

    test("arrays inside a deep key replace atomically — never element-wise", () => {
      writeOrg({ "rt.worktrees": { ready: [{ run: "team-1" }, { run: "team-2" }] } });
      writeUser({ "rt.worktrees": { ready: [{ run: "user-only" }] } });

      const got = getSetting<{ ready: unknown[] }>("rt.worktrees", {
        repoIdentity: IDENTITY,
      });

      expect(got.value.ready).toEqual([{ run: "user-only" }]);
      // team set ONLY `ready`, which user replaced whole, so team drops out
      // of provenance; the default still owns onDeck, so it stays in.
      expect(got.provenance).toEqual([
        { scope: "default", file: null },
        { scope: "user", file: userSettingsPath() },
      ]);
    });

    test("deep merge nests: a stronger scope overrides one field of one role", () => {
      writeOrg({
        repos: {
          [IDENTITY]: {
            "rt.roles": {
              backend: { pool: [{ from: 10400, to: 10463 }], hook: "bun team-hook.ts" },
              frontend: { pool: [{ from: 3000, to: 3010 }] },
            },
          },
        },
      });
      writeUser({
        repos: { [IDENTITY]: { "rt.roles": { backend: { pool: [{ from: 20000, to: 20010 }] } } } },
      });

      const got = getSetting<Record<string, Record<string, unknown>>>("rt.roles", {
        repoIdentity: IDENTITY,
      });

      expect(got.value).toEqual({
        backend: { pool: [{ from: 20000, to: 20010 }], hook: "bun team-hook.ts" },
        frontend: { pool: [{ from: 3000, to: 3010 }] },
      });
      expect(got.provenance).toEqual([
        { scope: "org.repo", file: orgSettingsPath(ORG) },
        { scope: "user.repo", file: userSettingsPath() },
      ]);
    });

    test("a bound sink gets the multi-org warning once, and once more after a rebind", () => {
      seedOrg({ org: "acme" });
      seedOrg({ org: "zeta" });
      const seen: string[] = [];
      setSettingsWarnSink((m) => seen.push(m));

      getSetting("rt.worktrees", { repoIdentity: IDENTITY });
      getSetting("rt.worktrees", { repoIdentity: IDENTITY });
      expect(seen.filter((m) => m.includes("org clones"))).toHaveLength(1);

      setSettingsWarnSink((m) => seen.push(m));
      getSetting("rt.worktrees", { repoIdentity: IDENTITY });
      expect(seen.filter((m) => m.includes("org clones"))).toHaveLength(2);
      setSettingsWarnSink(null);
    });

    test("resolution never mutates the registry default", () => {
      writeUser({ "rt.worktrees": { onDeck: 42 } });

      const first = getSetting<Record<string, unknown>>("rt.worktrees", {});
      (first.value as Record<string, unknown>).onDeck = 999;

      const second = getSetting<Record<string, unknown>>("rt.worktrees", {});
      expect(second.value.onDeck).toBe(42);
      expect(getDef("rt.worktrees")?.default).toEqual({ onDeck: 0 });
    });
  });

  // ─── teamLocked ────────────────────────────────────────────────────────────

  describe("teamLocked", () => {
    test("the org wins over user and machine, which explain reports as shadowed", () => {
      writeOrg({ "rt.intercepts": [{ id: "team" }] });
      writeUser({ "rt.intercepts": [{ id: "user" }] });
      writeMachine({ "rt.intercepts": [{ id: "machine" }] });

      withTeamLocked("rt.intercepts", () => {
        const got = getSetting("rt.intercepts", { repoIdentity: IDENTITY });
        expect(got.value).toEqual([{ id: "team" }]);
        expect(got.provenance).toEqual([{ scope: "org", file: orgSettingsPath(ORG) }]);

        const rows = explainSetting("rt.intercepts", { repoIdentity: IDENTITY });
        const user = rows.find((r) => r.scope === "user") as ExplainRow;
        const machine = rows.find((r) => r.scope === "machine") as ExplainRow;
        expect(user.present).toBe(true);
        expect(user.value).toEqual([{ id: "user" }]);
        expect(user.shadowed).toBe("teamLocked");
        expect(machine.shadowed).toBe("teamLocked");
        expect(rows.find((r) => r.scope === "org")?.shadowed).toBeUndefined();
      });
    });

    test("org.repo still beats org for a locked key", () => {
      writeOrg({
        "rt.intercepts": [{ id: "team" }],
        repos: { [IDENTITY]: { "rt.intercepts": [{ id: "team.repo" }] } },
      });

      withTeamLocked("rt.intercepts", () => {
        const got = getSetting("rt.intercepts", { repoIdentity: IDENTITY });
        expect(got.value).toEqual([{ id: "team.repo" }]);
      });
    });

    test("the team's value beats the org's for a locked key", () => {
      seedOrg({
        org: ORG,
        username: "dev1",
        roster: [{ username: "dev1", teams: [TEAM] }],
        settings: { "rt.intercepts": [{ id: "org" }] },
        teams: { [TEAM]: { "rt.intercepts": [{ id: "team" }] } },
      });

      withTeamLocked("rt.intercepts", () => {
        expect(getSetting("rt.intercepts").value).toEqual([{ id: "team" }]);
      });
    });

    test("a locked key still takes the org's value and ignores the user's", () => {
      writeOrg({ "board.title": "Acme" });
      writeUser({ "board.title": "Mine" });
      withScope("board.title", "user", () =>
        withTeamLocked("board.title", () => {
          expect(getSetting<string>("board.title").value).toBe("Acme");
        }),
      );
    });
  });

  // ─── unknown / unregistered / invalid ──────────────────────────────────────

  describe("unknown, unregistered and invalid keys", () => {
    test("an explicit get of an unregistered key throws", () => {
      expect(() => getSetting("rt.doesNotExist")).toThrow(/unknown setting "rt\.doesNotExist"/);
    });

    test("an explicit explain of an unregistered key throws", () => {
      expect(() => explainSetting("rt.doesNotExist")).toThrow(/unknown setting/);
    });

    test("a renamed key's old name resolves through its heir", () => {
      const r = getSetting<{ name: string; emoji: string }>("chat.slackSupport.persona");
      expect(r.value).toEqual({ name: "Maude", emoji: "🤖" });
      expect(r.deprecated).toEqual({ use: "agent.persona" });
    });

    test("the heir itself carries no deprecation", () => {
      expect(getSetting("agent.persona").deprecated).toBeUndefined();
    });

    test("the alias warns once", () => {
      const seen: string[] = [];
      setSettingsWarnSink((m) => seen.push(m));
      try {
        getSetting("chat.slackSupport.persona");
        getSetting("chat.slackSupport.persona");
      } finally {
        setSettingsWarnSink(null);
      }
      const renamed = seen.filter((m) => m.includes("chat.slackSupport.persona"));
      expect(renamed).toHaveLength(1);
      expect(renamed[0]).toContain("agent.persona");
    });

    test.each(["rt.doesNotExist", "mattstack.mode", "board.switchboardUrl"])("%s still throws", (k) => {
      expect(() => getSetting(k)).toThrow(/unknown setting/);
    });

    test("an explicit explain of a renamed key's old name still throws", () => {
      expect(() => explainSetting("chat.slackSupport.persona")).toThrow(/unknown setting/);
    });

    test("an unregistered key in a store file warns, never throws, and lists as unregistered", () => {
      writeUser({ "rt.fromANewerRt": { hello: "world" } });

      const listed = listSettings();
      const entry = listed.find((e) => e.key === "rt.fromANewerRt");

      expect(entry).toBeDefined();
      expect(entry?.unregistered).toBe(true);
      expect(entry?.migrated).toBe(false);
      expect(entry?.value).toEqual({ hello: "world" });
      expect(entry?.provenance).toEqual([{ scope: "user", file: userSettingsPath() }]);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("rt.fromANewerRt"))).toBe(true);
    });

    test("a retired key left in a store is neither listed nor warned about", () => {
      writeMachine({ "mattstack.mode": "dev" });

      const listed = listSettings();

      expect(listed.find((e) => e.key === "mattstack.mode")).toBeUndefined();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("mattstack.mode"))).toBe(false);
      expect(() => getSetting("mattstack.mode")).toThrow(/unknown setting/);
    });

    test("a switchboard URL an older rt stored is retired: neither listed nor warned about", () => {
      writeMachine({ "board.switchboardUrl": "https://old.example.app" });

      const listed = listSettings();

      expect(listed.find((e) => e.key === "board.switchboardUrl")).toBeUndefined();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("board.switchboardUrl"))).toBe(false);
      expect(() => getSetting("board.switchboardUrl")).toThrow(/unknown setting/);
    });

    test("a type-invalid value skips only its own scope; weaker scopes still apply", () => {
      writeOrg({ "rt.intercepts": [{ id: "team" }] });
      writeUser({ "rt.intercepts": { not: "an array" } }); // rt.intercepts is type array

      const got = getSetting("rt.intercepts", { repoIdentity: IDENTITY });

      expect(got.value).toEqual([{ id: "team" }]);
      expect(got.provenance).toEqual([{ scope: "org", file: orgSettingsPath(ORG) }]);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("rt.intercepts"))).toBe(true);
    });

    test("list labels the invalid scope, and explain shows the rejected value with its reason", () => {
      writeUser({ "rt.intercepts": { not: "an array" } });

      const entry = listSettings().find((e) => e.key === "rt.intercepts");
      expect(entry?.invalid).toEqual([
        { scope: "user", file: userSettingsPath(), reason: expect.stringContaining("expected array") },
      ]);

      const row = explainSetting("rt.intercepts").find((r) => r.scope === "user") as ExplainRow;
      expect(row.present).toBe(true);
      expect(row.value).toEqual({ not: "an array" });
      expect(row.invalid).toContain("expected array");
    });

    test("a shared-scope path literal on a guarded field is rejected, but the machine store may hold one", () => {
      writeOrg({ repos: { [IDENTITY]: { "rt.roles": { be: { hook: "/abs/hook.ts" } } } } });
      writeMachine({ repos: { [IDENTITY]: { "rt.roles": { be: { hook: "/abs/machine-hook.ts" } } } } });

      const got = getSetting<Record<string, Record<string, unknown>>>("rt.roles", {
        repoIdentity: IDENTITY,
      });

      expect(got.value).toEqual({ be: { hook: "/abs/machine-hook.ts" } });
      expect(got.provenance).toEqual([{ scope: "machine.repo", file: machineSettingsPath() }]);
    });

    test("a value found in a store the def does not allow is skipped and labeled", () => {
      // rt.repoIdentityOverrides is a machine-only key.
      writeUser({ "rt.repoIdentityOverrides": { "git@host:a/b.git": "host/a/b" } });
      writeMachine({ "rt.repoIdentityOverrides": { "git@host:c/d.git": "host/c/d" } });

      const got = getSetting("rt.repoIdentityOverrides");

      expect(got.value).toEqual({ "git@host:c/d.git": "host/c/d" });
      expect(got.provenance).toEqual([{ scope: "machine", file: machineSettingsPath() }]);

      const entry = listSettings().find((e) => e.key === "rt.repoIdentityOverrides");
      expect(entry?.invalid?.[0]?.scope).toBe("user");
      expect(entry?.invalid?.[0]?.reason).toContain("machine");
    });
  });

  // ─── variables ─────────────────────────────────────────────────────────────

  describe("variables", () => {
    const orgRoot = () => join(home, ".mattstack", "orgs", "acme");
    const ctx = (orgDir: string | null = orgRoot()) => ({ home, orgDir, repoRoot: "/repos/x", worktree: "/repos/x/.wt/a" });

    test("expands exactly the closed set", () => {
      expect(expandVariables("${home}/bin", ctx())).toBe(`${home}/bin`);
      expect(expandVariables("${org}/packs", ctx())).toBe(`${orgRoot()}/packs`);
      expect(expandVariables("${repoRoot}/.worktrees", ctx())).toBe("/repos/x/.worktrees");
      expect(expandVariables("${worktree}/node_modules", ctx())).toBe("/repos/x/.wt/a/node_modules");
    });

    test("${team:<name>} is an alias for the current org clone whatever the name", () => {
      const seen: string[] = [];
      setSettingsWarnSink((m) => seen.push(m));
      try {
        expect(expandVariables("${team:acme}/packs", ctx())).toBe(`${orgRoot()}/packs`);
        expect(expandVariables("${team:old-name}/packs", ctx())).toBe(`${orgRoot()}/packs`);
        expect(seen).toEqual(["rt: ${team:acme} is deprecated; use ${org}", "rt: ${team:old-name} is deprecated; use ${org}"]);
      } finally {
        setSettingsWarnSink(null);
      }
    });

    test("the alias warns once per name per process", () => {
      const seen: string[] = [];
      setSettingsWarnSink((m) => seen.push(m));
      try {
        expandVariables("${team:acme}/packs", ctx());
        expandVariables("${team:acme}/packs", ctx());
        expandVariables("bun ${team:acme}/hook.ts", ctx());
        expandVariables("${team:old-name}/packs", ctx());
        expect(seen).toEqual(["rt: ${team:acme} is deprecated; use ${org}", "rt: ${team:old-name} is deprecated; use ${org}"]);
      } finally {
        setSettingsWarnSink(null);
      }
    });

    test("with no warn sink bound the alias goes to the log sink once per name, never to stderr", () => {
      setSettingsWarnSink(null);
      const logged: string[] = [];
      setSettingsLogSink((m) => logged.push(m));
      try {
        expandVariables("${team:acme}/packs", ctx());
        expandVariables("bun ${team:acme}/hook.ts", ctx());
        expandVariables("${team:old-name}/packs", ctx());
        const deprecations = warnSpy.mock.calls.map(([msg]) => String(msg)).filter((msg) => msg.includes("is deprecated; use ${org}"));
        expect(deprecations).toEqual([]);
        expect(logged).toEqual(["rt: ${team:acme} is deprecated; use ${org}", "rt: ${team:old-name} is deprecated; use ${org}"]);
        expect(teamAliasesSeen()).toEqual(["acme", "old-name"]);
      } finally {
        setSettingsLogSink(null);
      }
    });

    test("with no sink bound at all the alias prints nothing", () => {
      setSettingsWarnSink(null);
      expandVariables("${team:acme}/packs", ctx());
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes("is deprecated"))).toBe(false);
    });

    test("a bound log sink leaves every other settings warning on stderr", () => {
      setSettingsWarnSink(null);
      const logged: string[] = [];
      setSettingsLogSink((m) => logged.push(m));
      try {
        writeOrg({ "claude.plugins": ["shared@acme"] });
        writeUser({ "claude.plugins": "mine@elsewhere" });
        getSetting<string[]>("claude.plugins");
        expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('ignoring "claude.plugins" from the user scope'))).toBe(true);
        expect(logged).toEqual([]);
      } finally {
        setSettingsLogSink(null);
      }
    });

    test("teamAliasesIn names each alias a raw value spells", () => {
      expect(teamAliasesIn({ a: "${team:acme}/x", b: ["${org}/y", "bun ${team:old-name}/h.ts ${team:acme}"], c: 3 })).toEqual(["acme", "old-name"]);
      expect(teamAliasesIn("${org}/x")).toEqual([]);
    });

    test("${org} and the alias throw on a Mac with no org, never pass through", () => {
      expect(() => expandVariables("${org}/x", ctx(null))).toThrow(/cannot expand \$\{org\}/);
      expect(() => expandVariables("${team:acme}/x", ctx(null))).toThrow(/cannot expand \$\{org\}/);
    });

    test("${team:<name>} still refuses a name that is not one segment", () => {
      for (const name of ["../..", "../../.ssh", "a/b", "a\\b", "..", "cv/../.."]) {
        expect(() => expandVariables(`\${team:${name}}/x`, ctx())).toThrow(/single directory segment/);
      }
    });

    test("a foreign variable passes through verbatim in the SAME string as the alias", () => {
      const out = expandVariables("bun ${team:acme}/hook.ts --port ${port} --keys ${envKeys}", ctx());
      expect(out).toBe(`bun ${orgRoot()}/hook.ts --port \${port} --keys \${envKeys}`);
    });

    test("a closed-set variable with no context throws", () => {
      expect(() => expandVariables("${repoRoot}/x", { home, orgDir: null })).toThrow(
        /\$\{repoRoot\}/,
      );
      expect(() => expandVariables("${worktree}/x", { home, orgDir: null })).toThrow(
        /\$\{worktree\}/,
      );
    });

    test("recurses through objects and arrays, leaving non-strings alone", () => {
      const out = expandVariables(
        { a: ["${home}/one", 2, true, null], b: { c: "${home}/two" }, d: 3 },
        ctx(),
      );

      expect(out).toEqual({
        a: [`${home}/one`, 2, true, null],
        b: { c: `${home}/two` },
        d: 3,
      });
    });

    test("getSetting expands by default and throws when the closed set is unsatisfiable", () => {
      writeOrg({});
      writeUser({ repos: { [IDENTITY]: { "rt.roles": { be: { hook: "bun ${org}/h.ts" } } } } });

      const got = getSetting<Record<string, Record<string, string>>>("rt.roles", {
        repoIdentity: IDENTITY,
      });
      expect(got.value.be?.hook).toBe(`bun ${join(orgsDir(), ORG)}/h.ts`);

      writeUser({ repos: { [IDENTITY]: { "rt.roles": { be: { hook: "bun ${repoRoot}/h.ts" } } } } });
      expect(() => getSetting("rt.roles", { repoIdentity: IDENTITY })).toThrow(/\$\{repoRoot\}/);
    });

    test("expand:false returns the raw authored value", () => {
      writeUser({ repos: { [IDENTITY]: { "rt.roles": { be: { hook: "bun ${repoRoot}/h.ts" } } } } });

      const got = getSetting<Record<string, Record<string, string>>>("rt.roles", {
        repoIdentity: IDENTITY,
        expand: false,
      });

      expect(got.value.be?.hook).toBe("bun ${repoRoot}/h.ts");
    });

    test("explain reports values as authored, never expanded", () => {
      writeUser({ "rt.worktrees": { root: "${repoRoot}/.wt" } });

      const row = explainSetting("rt.worktrees").find((r) => r.scope === "user") as ExplainRow;

      expect(row.value).toEqual({ root: "${repoRoot}/.wt" });
    });

    test("list degrades on an unexpandable value instead of bricking the whole listing", () => {
      writeUser({ "rt.worktrees": { root: "${repoRoot}/.wt" } });

      const listed = listSettings();
      const entry = listed.find((e) => e.key === "rt.worktrees");

      expect(entry?.expandError).toMatch(/\$\{repoRoot\}/);
      expect(entry?.value).toEqual({ onDeck: 0, root: "${repoRoot}/.wt" }); // raw, not lost
      expect(listed.length).toBeGreaterThan(1); // the rest of the listing survived
    });
  });

  // ─── repo identity ─────────────────────────────────────────────────────────

  describe("repo sections", () => {
    test("a repoScoped key with a null identity skips repo sections but keeps global scopes", () => {
      writeOrg({
        "rt.intercepts": [{ id: "team-global" }],
        repos: { [IDENTITY]: { "rt.intercepts": [{ id: "team-repo" }] } },
      });
      writeMachine({ repos: { [IDENTITY]: { "rt.intercepts": [{ id: "machine-repo" }] } } });

      const got = getSetting("rt.intercepts", { repoIdentity: null });

      expect(got.value).toEqual([{ id: "team-global" }]);
      expect(got.provenance).toEqual([{ scope: "org", file: orgSettingsPath(ORG) }]);
    });

    test("an omitted repoIdentity behaves like a null one", () => {
      writeUser({ repos: { [IDENTITY]: { "rt.intercepts": [{ id: "user-repo" }] } } });

      expect(getSetting("rt.intercepts").value).toEqual([]);
    });

    test("a non-repoScoped key ignores repo sections entirely", () => {
      // rt.notifications is not repoScoped.
      writeUser({
        "rt.notifications": { pushes: true },
        repos: { [IDENTITY]: { "rt.notifications": { pushes: false } } },
      });

      const got = getSetting("rt.notifications", { repoIdentity: IDENTITY });

      // The registry default is merged in underneath; the repo section's `false` never is.
      expect((got.value as Record<string, boolean>).pushes).toBe(true);
      expect(got.provenance).toContainEqual({ scope: "user", file: userSettingsPath() });
      expect(got.provenance.some((p) => String(p.scope).includes("repo"))).toBe(false);
    });

    test("explain omits repo rungs when there is no identity to reach them with", () => {
      const scopes = explainSetting("rt.intercepts", { repoIdentity: null }).map((r) => r.scope);

      expect(scopes).not.toContain("team.repo");
      expect(scopes).not.toContain("user.repo");
      expect(scopes).not.toContain("machine.repo");
    });

    test("a broken entry in the orgs root never bricks resolution", () => {
      // Regression (opus review of task 4): a team clone symlinked in and later
      // moved leaves a dangling symlink under ~/.mattstack/orgs, and the
      // unguarded scan behind listOrgs() made EVERY resolution throw ENOENT.
      writeOrg({ "rt.intercepts": [{ id: "team" }] });
      symlinkSync(join(home, "moved-away"), join(orgsDir(), "moved-team"));

      const got = getSetting("rt.intercepts", { repoIdentity: IDENTITY });

      expect(got.value).toEqual([{ id: "team" }]);
      expect(got.provenance).toEqual([{ scope: "org", file: orgSettingsPath(ORG) }]);
      expect(() => listSettings({ repoIdentity: IDENTITY })).not.toThrow();
      expect(() => explainSetting("rt.intercepts", { repoIdentity: IDENTITY })).not.toThrow();
    });
  });

  // ─── listSettings / explainSetting shape ───────────────────────────────────

  describe("listSettings", () => {
    test("lists every registered def with its migrated flag, registry order first", () => {
      const listed = listSettings();

      expect(listed[0]?.key).toBe("rt.roles");
      expect(listed.find((e) => e.key === "rt.roles")?.migrated).toBe(true);
      expect(listed.find((e) => e.key === "rt.hooks")?.migrated).toBe(true);
      expect(listed.every((e) => Array.isArray(e.provenance))).toBe(true);
    });

    test("resolved values flow into the listing, with multi-scope provenance", () => {
      writeOrg({ "rt.worktrees": { onDeck: 3, branchFormat: "x" } });
      writeUser({ "rt.worktrees": { onDeck: 5 } });

      const entry = listSettings({ repoIdentity: IDENTITY }).find((e) => e.key === "rt.worktrees");

      expect(entry?.value).toEqual({ onDeck: 5, branchFormat: "x" });
      expect(entry?.provenance).toEqual([
        { scope: "org", file: orgSettingsPath(ORG) },
        { scope: "user", file: userSettingsPath() },
      ]);
    });

    test("unregistered entries sort after the registered ones", () => {
      writeMachine({ "rt.zzzUnknown": 1 });

      const listed = listSettings();
      const idx = listed.findIndex((e) => e.key === "rt.zzzUnknown");

      expect(idx).toBe(listed.length - 1);
      expect(listed[idx]?.unregistered).toBe(true);
    });
  });

  describe("explainSetting", () => {
    test("returns one row per reachable rung, weakest-first, with files and presence", () => {
      writeOrg({ repos: { [IDENTITY]: { "rt.worktrees": { onDeck: 3 } } } });

      const rows = explainSetting("rt.worktrees", { repoIdentity: IDENTITY });

      expect(rows.map((r) => r.scope)).toEqual([
        "default",
        "org",
        "team",
        "user",
        "org.repo",
        "team.repo",
        "user.repo",
        "machine",
        "machine.repo",
      ]);
      expect(rows[0]).toEqual({ scope: "default", file: null, present: true, value: { onDeck: 0 } });
      const teamRepo = rows.find((r) => r.scope === "org.repo") as ExplainRow;
      expect(teamRepo.present).toBe(true);
      expect(teamRepo.file).toBe(orgSettingsPath(ORG));
      expect(teamRepo.value).toEqual({ onDeck: 3 });
      expect(rows.find((r) => r.scope === "user")?.present).toBe(false);
    });

    test("with no org cloned at all, the org and team rungs are still shown as absent", () => {
      const rows = explainSetting("rt.intercepts", { repoIdentity: IDENTITY });

      for (const scope of ["org", "team"]) {
        const row = rows.find((r) => r.scope === scope) as ExplainRow;
        expect(row).toBeDefined();
        expect(row.present).toBe(false);
        expect(row.file).toBeNull();
      }
    });
  });

  // ─── provenance invariant ──────────────────────────────────────────────────

  test("provenance is always an array, for every registered key, in every shape", () => {
    writeUser({ "rt.worktrees": { onDeck: 1 } });

    for (const entry of listSettings({ repoIdentity: IDENTITY })) {
      expect(Array.isArray(entry.provenance)).toBe(true);
      for (const p of entry.provenance as Provenance[]) {
        expect(typeof p.scope).toBe("string");
        expect(p.file === null || typeof p.file === "string").toBe(true);
      }
    }
  });

  // ─── schema labeling (lenient reads) ───────────────────────────────────────

  describe("schema labeling (lenient reads)", () => {
    test("a nonconforming layer stays in effect and is labeled, never skipped", () => {
      withSchema("rt.homeSnapshot", SNAPSHOT, () => {
        writeMachine({ "rt.homeSnapshot": { enabled: "yes" } });
        expect(getSetting<{ enabled: unknown }>("rt.homeSnapshot").value.enabled).toBe("yes");
        const machine = explainSetting("rt.homeSnapshot").find((r) => r.scope === "machine")!;
        expect(machine.invalid).toBeUndefined();
        expect(machine.nonconforming?.[0]?.path).toEqual(["enabled"]);
      });
    });

    test("an org store written by an older rt is labeled nonconforming too, not invalid", () => {
      withSchema("rt.homeSnapshot", SNAPSHOT, () => {
        withScope("rt.homeSnapshot", "org", () => {
          writeOrg({ "rt.homeSnapshot": { enabled: "yes" } });
          expect(getSetting<{ enabled: unknown }>("rt.homeSnapshot").value.enabled).toBe("yes");
          const team = explainSetting("rt.homeSnapshot").find((r) => r.scope === "org")!;
          expect(team.invalid).toBeUndefined();
          expect(team.nonconforming?.[0]?.path).toEqual(["enabled"]);
        });
      });
    });

    test("a type-invalid layer is still skipped and labeled invalid", () => {
      writeMachine({ "rt.homeSnapshot": "nope" });
      expect(explainSetting("rt.homeSnapshot").find((r) => r.scope === "machine")!.invalid).toContain("expected object");
      expect(getSetting("rt.homeSnapshot").value).toEqual(getDef("rt.homeSnapshot")?.default);
    });

    test("a value the chain cannot carry, whose authored shape also fails the type check, keeps the migration error alongside the type error", () => {
      withMigration("rt.homeSnapshot", { storeVersion: 2, migrateFrom: [{ version: 1, up: () => { throw new Error("boom"); } }] }, () => {
        writeMachine({ "rt.homeSnapshot": [] });
        const row = explainSetting("rt.homeSnapshot").find((r) => r.scope === "machine")!;
        expect(row.invalid).toContain("migration 1 -> 2 threw: boom");
        expect(row.invalid).toContain("expected object, got array");
      });
    });

    test("a partial deep layer is not labeled", () => {
      withSchema("rt.homeSnapshot", SNAPSHOT, () => {
        writeMachine({ "rt.homeSnapshot": { enabled: false } });
        expect(explainSetting("rt.homeSnapshot").find((r) => r.scope === "machine")!.nonconforming).toBeUndefined();
      });
    });

    test("listSettings carries nonconforming layers and merged issues", () => {
      withSchema("rt.homeSnapshot", SNAPSHOT, () => {
        writeMachine({ "rt.homeSnapshot": { enabled: "yes" } });
        const row = listSettings().find((s) => s.key === "rt.homeSnapshot")!;
        expect(row.nonconforming?.[0]?.scope).toBe("machine");
        expect(row.mergedIssues?.[0]?.path).toEqual(["enabled"]);
      });
    });
  });

  // ─── store helpers ──────────────────────────────────────────────────────────

  describe("store helpers", () => {
    test("listUnregisteredSettings names unknown keys in global and repo sections", () => {
      writeMachine({ "board.rtRepos": [], repos: { [IDENTITY]: { "board.oldKey": 1 } } });
      const found = listUnregisteredSettings();
      expect(found.find((f) => f.key === "board.rtRepos")?.scope).toBe("machine");
      expect(found.find((f) => f.key === "board.oldKey")?.scope).toBe("machine.repo");
    });

    test("repoSectionsFor reports which stores set a key per repo", () => {
      writeOrg({ repos: { [IDENTITY]: { "rt.worktrees": { onDeck: 1 } } } });
      writeUser({ repos: { [IDENTITY]: { "rt.worktrees": { onDeck: 2 } } } });
      expect(repoSectionsFor("rt.worktrees")).toEqual([{ identity: IDENTITY, scopes: ["org", "user"] }]);
    });

    test("repoSectionsFor names the active team's store", () => {
      writeTeam({ repos: { [IDENTITY]: { "rt.worktrees": { onDeck: 1 } } } });
      expect(repoSectionsFor("rt.worktrees")).toEqual([{ identity: IDENTITY, scopes: ["team"] }]);
    });

    test("repoSectionsFor reads a named team's store instead of the active one", () => {
      seedOrg({
        org: ORG,
        username: "dev1",
        roster: [{ username: "dev1", teams: [TEAM] }],
        teams: { [TEAM]: {}, gadgets: { repos: { [IDENTITY]: { "rt.worktrees": { onDeck: 3 } } } } },
      });
      expect(repoSectionsFor("rt.worktrees")).toEqual([]);
      expect(repoSectionsFor("rt.worktrees", { team: "gadgets" })).toEqual([{ identity: IDENTITY, scopes: ["team"] }]);
    });
  });
});
