/**
 * lib/settings/registry.ts — the static settings schema table + lookup
 * helpers. Pure data, no file IO, so no per-test HOME faking is needed here
 * (see stores.test.ts for why other settings tests do that).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { allDefs, getDef, isMigrated, isRetiredKey, validateValue, type SettingDef } from "../registry-machinery.ts";
import type { JsonSchema } from "../schema.ts";
import { SCHEMAS } from "../registry-schemas.ts";
import { checkSchema } from "../schema.ts";
import { chainProblem } from "../migrate.ts";
import { MIGRATION_STEPS, RENAMES } from "../migrations/index.ts";

describe("settings/registry", () => {
  describe("getDef", () => {
    test("returns the def for a known key", () => {
      const def = getDef("rt.roles");

      expect(def).toBeDefined();
      expect(def?.key).toBe("rt.roles");
    });

    test("returns undefined for an unknown key", () => {
      expect(getDef("rt.doesNotExist")).toBeUndefined();
    });
  });

  test("the agent persona can be set once for the whole org", () => {
    expect([...(getDef("agent.persona")?.scopes ?? [])].sort()).toEqual(["org", "team", "user"]);
  });

  test("agent.persona replaces chat.slackSupport.persona", () => {
    const def = getDef("agent.persona")!;
    expect(def.scopes).toEqual(["user", "team", "org"]);
    expect(def.default).toEqual({ name: "Maude", emoji: "🤖" });
    expect(def.renamedFrom).toEqual(["chat.slackSupport.persona"]);
    expect(getDef("chat.slackSupport.persona")).toBeUndefined();
    expect(getDef("chat.slackSupport.trigger")?.type).toBe("string");
  });

  test("the v1 step drops trigger", () => {
    const step = getDef("agent.persona")!.migrateFrom!.find((s) => s.version === 1)!;
    expect(step.up({ name: "Ada", emoji: "🦊", trigger: "!!ada" })).toEqual({ name: "Ada", emoji: "🦊" });
  });

  test("rt.check never reads a shared store, since its command runs on the Mac that reads it", () => {
    expect(getDef("rt.check")?.scopes).toEqual(["user", "machine"]);
  });

  describe("allDefs", () => {
    test("returns every registered def", () => {
      const defs = allDefs();

      expect(defs.length).toBeGreaterThan(0);
      expect(defs.map((d) => d.key)).toContain("rt.roles");
      expect(defs.map((d) => d.key)).toContain("rt.hooks");
    });

    test("every def has a non-empty one-line description", () => {
      for (const def of allDefs()) {
        expect(def.description.length).toBeGreaterThan(0);
        expect(def.description).not.toContain("\n");
      }
    });

    test("every migrated:false def carries a legacyFile", () => {
      for (const def of allDefs()) {
        if (isMigrated(def)) continue;
        expect(def.legacyFile, `${def.key} is migrated:false but has no legacyFile`).toBeTruthy();
      }
    });

    test("every migrated:true (or suite, migrated-absent) def carries no legacyFile", () => {
      for (const def of allDefs()) {
        if (!isMigrated(def)) continue;
        expect(def.legacyFile, `${def.key} is migrated but still carries a legacyFile`).toBeUndefined();
      }
    });

    test("exactly 24 keys are migrated:true", () => {
      const migrated = allDefs().filter((d) => d.migrated);

      expect(migrated.map((d) => d.key).sort()).toEqual(
        [
          "rt.intercepts", "rt.ignoredMrs", "rt.repoIdentityOverrides", "rt.repoRoots", "rt.roles", "rt.worktrees", "rt.worktreeReadyApproval",
          "rt.notifications", "rt.cron", "rt.repoTracking", "rt.runsPruneDays", "rt.workspacePrefs",
          "rt.sync", "rt.variations", "rt.presets", "rt.dopplerTemplate",
          "rt.homeSnapshot", "rt.teamSnapshot", "rt.worktreeApp", "rt.logRetentionDays", "rt.logLevel", "rt.gitStatus", "rt.integrations",
          "rt.apiPort",
        ].sort(),
      );
    });

    test("rt.logRetentionDays is a machine+user number, default 14 (a fresh key, not a latch port)", () => {
      const def = getDef("rt.logRetentionDays");

      expect([...def!.scopes].sort()).toEqual(["machine", "user"]);
      expect(def?.type).toBe("number");
      expect(def?.merge).toBe("replace");
      expect(def?.default).toBe(14);
    });

    test("chat.viewerUrl defaults to the deck-served viewer, so a fresh install's chat links work without a user setting", () => {
      const def = getDef("chat.viewerUrl");

      expect(def?.scopes).toEqual(["user"]);
      expect(def?.default).toBe("https://chat.mattstack");
    });

    test("rt.daemonPath is a machine-scoped string key with no default", () => {
      const def = getDef("rt.daemonPath");
      expect(def).toBeDefined();
      expect(def!.type).toBe("string");
      expect(def!.scopes).toEqual(["machine"]);
      expect(def!.default).toBeUndefined();
      expect(def!.pathGuardFields).toBeUndefined();
    });

    test("rt.gates.escalationTtlMinutes is a user number, default 10 (a fresh key)", () => {
      const def = getDef("rt.gates.escalationTtlMinutes");
      expect(def).toBeDefined();
      expect(def!.type).toBe("number");
      expect(def!.scopes).toEqual(["user"]);
      expect(def!.merge).toBe("replace");
      expect(def!.default).toBe(10);
    });

    test("skills.writingStyle is a user, team and org string that defaults to conversational", () => {
      const def = getDef("skills.writingStyle");
      expect(def).toBeDefined();
      expect(def!.type).toBe("string");
      expect(def!.scopes).toEqual(["user", "team", "org"]);
      expect(def!.merge).toBe("replace");
      expect(def!.default).toBe("mattstack:writing-style-conversational");
    });

    test.each([
      ["herd.watchdog.enabled", "boolean", true],
      ["herd.watchdog.fastMins", "number", 2],
      ["herd.watchdog.shepherdFastMins", "number", 5],
      ["herd.watchdog.backstopMins", "number", 15],
      ["herd.watchdog.retryMins", "number", 5],
      ["herd.watchdog.notifyQuietMins", "number", 30],
      ["herd.watchdog.nagMins", "number", 30],
      ["herd.watchdog.notifyHuman", "boolean", true],
      ["herd.watchdog.midRunTrustAccept", "boolean", false],
    ] as const)("%s is a machine-scoped %s key, default %p (a fresh key)", (key, type, def) => {
      const setting = getDef(key);
      expect(setting).toBeDefined();
      expect(setting!.type).toBe(type);
      expect(setting!.scopes).toEqual(["machine"]);
      expect(setting!.merge).toBe("replace");
      expect(setting!.default).toBe(def);
    });

    test("rt.worktreeApp is a team, org, user and machine field-bag object defaulting to off", () => {
      const def = getDef("rt.worktreeApp");

      expect(def?.scopes).toEqual(["team", "org", "user", "machine"]);
      expect(def?.type).toBe("object");
      expect(def?.merge).toBe("deep");
      expect(def?.default).toEqual({ enabled: false, killProcesses: true });
    });

    test("rt.sdmEnrichment is retired: gone from the registry, still removable from a store", () => {
      expect(getDef("rt.sdmEnrichment")).toBeUndefined();
      expect(isRetiredKey("rt.sdmEnrichment")).toBe(true);
    });

    test("sdm.resources and sdm.carriers are team maps that default to empty", () => {
      for (const key of ["sdm.resources", "sdm.carriers"]) {
        const def = getDef(key);

        expect(def?.scopes).toEqual(["team", "org"]);
        expect(def?.type).toBe("object");
        expect(def?.merge).toBe("replace");
        expect(def?.default).toEqual({});
      }
    });

    test("board.reReview is a user, team and org gate defaulting enabled (a fresh key, not a latch port)", () => {
      const def = getDef("board.reReview");

      expect([...def!.scopes].sort()).toEqual(["org", "team", "user"]);
      expect(def?.type).toBe("object");
      expect(def?.merge).toBe("deep");
      expect(def?.default).toEqual({ enabled: true });
    });

    test("board.shareClaudeUsage is off until a person, a team or the org turns it on", () => {
      expect(getDef("board.shareClaudeUsage")).toMatchObject({ type: "boolean", scopes: ["user", "team", "org"], default: false, merge: "replace" });
    });

    test("every def carries scopes", () => {
      for (const def of allDefs()) {
        expect(Array.isArray(def.scopes)).toBe(true);
        expect(def.scopes.length).toBeGreaterThan(0);
      }
    });

    test("repoScoped keys but rt.check allow the user, team, org and machine scopes", () => {
      for (const def of allDefs()) {
        if (!def.repoScoped || def.key === "rt.check") continue;
        expect([...def.scopes].sort()).toEqual(["machine", "org", "team", "user"]);
      }
    });

    test("repoOnly implies repoScoped, and every repo-scoped key but rt.gitStatus and rt.evidence.foldScreenshots is repo-only", () => {
      for (const def of allDefs()) {
        if (def.repoOnly) expect(def.repoScoped, `${def.key}: repoOnly needs repoScoped`).toBe(true);
        if (def.repoScoped && def.key !== "rt.gitStatus" && def.key !== "rt.evidence.foldScreenshots") expect(def.repoOnly, `${def.key}: repoScoped needs repoOnly`).toBe(true);
      }
      const repoOnly = allDefs().filter((d) => d.repoOnly).map((d) => d.key).sort();
      expect(repoOnly).toEqual([
        "board.codeowners",
        "chat.autoSignIn",
        "rt.branchNaming",
        "rt.check",
        "rt.dopplerTemplate",
        "rt.hooks",
        "rt.ignoredMrs",
        "rt.intercepts",
        "rt.linearKey",
        "rt.presets",
        "rt.roles",
        "rt.sync",
        "rt.variations",
        "rt.worktreeMergeCleanupNotice",
        "rt.worktreeReadyApproval",
        "rt.worktrees",
      ]);
      expect(getDef("rt.gitStatus")?.repoOnly).toBeUndefined();
      expect(getDef("rt.evidence.foldScreenshots")?.repoOnly).toBeUndefined();
    });

    test("rt.repoIdentityOverrides is machine-only", () => {
      const def = getDef("rt.repoIdentityOverrides");

      expect(def?.scopes).toEqual(["machine"]);
    });

    test("rt.roles carries pathGuardFields: [hook]", () => {
      const def = getDef("rt.roles");

      expect(def?.pathGuardFields).toEqual(["hook"]);
    });

    test("rt.worktrees registry default is { onDeck: 0 }", () => {
      const def = getDef("rt.worktrees");

      expect(def?.default).toEqual({ onDeck: 0 });
    });

    test("rt.homeSnapshot is a machine-only object with its documented default", () => {
      const def = getDef("rt.homeSnapshot");

      expect(def?.scopes).toEqual(["machine"]);
      expect(def?.type).toBe("object");
      expect(def?.merge).toBe("deep");
      expect(def?.default).toEqual({
        enabled: true,
        debounceSec: 20,
        pushDelaySec: 60,
        janitorThresholdHours: 6,
        janitorIntervalMin: 30,
      });
    });

    test("rt.teamSnapshot mirrors rt.homeSnapshot plus a pull interval", () => {
      const def = getDef("rt.teamSnapshot");
      expect(def?.scopes).toEqual(["machine"]);
      expect(def?.merge).toBe("deep");
      expect(def?.default).toEqual({ enabled: true, debounceSec: 20, pushDelaySec: 60, janitorThresholdHours: 6, janitorIntervalMin: 30, pullIntervalSec: 300 });
    });

    test("the five migrated global singletons carry no legacyFile", () => {
      for (const key of [
        "rt.notifications",
        "rt.cron",
        "rt.repoTracking",
        "rt.workspacePrefs",
        "rt.homeSnapshot",
      ]) {
        const def = getDef(key);
        expect(def?.legacyFile, `${key} should carry no legacyFile`).toBeUndefined();
      }
    });

    test("repoScoped is consistent with a repos/<repo>/... legacyFile prefix, in both directions", () => {
      // Regression test for a metadata error a reviewer caught: a def whose
      // legacy reader is rooted at repoDataDir() (i.e. its legacyFile is
      // repo-scoped) must be marked repoScoped:true, and vice versa —
      // repoScoped:true must never sit on a def whose legacyFile is actually
      // a global (non-repo) path. Catches this class of drift for every
      // migrated:false def, not just the ones with a dedicated spot-check
      // below. (migrated:true defs carry no legacyFile at all — their reader
      // goes through the resolver, not a legacy file path — so they're
      // outside the scope of this check; rt.roles/rt.intercepts/rt.worktrees
      // are repoScoped for reasons unrelated to any legacyFile prefix.)
      for (const def of allDefs()) {
        if (isMigrated(def)) continue;
        const legacyFileIsRepoScoped = def.legacyFile?.startsWith("repos/<repo>/") ?? false;
        expect(
          Boolean(def.repoScoped),
          `${def.key}: repoScoped (${Boolean(def.repoScoped)}) must match legacyFile repo-scoping (${legacyFileIsRepoScoped}, legacyFile=${def.legacyFile ?? "none"})`,
        ).toBe(legacyFileIsRepoScoped);
      }
    });

    test("rt.hooks is a repo-scoped field-bag object that defaults to every hook on", () => {
      const def = getDef("rt.hooks");
      expect(def?.repoScoped, "rt.hooks should be repoScoped:true").toBe(true);
      expect([...def!.scopes].sort()).toEqual(["machine", "org", "team", "user"]);
      expect(def?.type).toBe("object");
      expect(def?.merge).toBe("deep");
      expect(def?.default).toEqual({ enabled: true });
      expect(def?.legacyFile).toBeUndefined();
    });

    test("the five newly migrated repo-scoped keys carry repoScoped:true and no legacyFile", () => {
      for (const key of ["rt.sync", "rt.variations", "rt.presets", "rt.dopplerTemplate"]) {
        const def = getDef(key);
        expect(def?.repoScoped, `${key} should be repoScoped:true`).toBe(true);
        expect(def?.legacyFile, `${key} should carry no legacyFile`).toBeUndefined();
      }
    });

    test("rt.dopplerTemplate is an array key with replace merge (YAML list -> JSON array)", () => {
      const def = getDef("rt.dopplerTemplate");
      expect(def?.type).toBe("array");
      expect(def?.merge).toBe("replace");
    });

    test("has exactly the 24 migrated:true keys and the 119 suite keys", () => {
      const migratedFalseKeys: string[] = [];
      const migratedTrueKeys = [
        "rt.roles", "rt.intercepts", "rt.ignoredMrs", "rt.worktrees", "rt.worktreeReadyApproval", "rt.repoIdentityOverrides", "rt.repoRoots",
        "rt.notifications", "rt.cron", "rt.repoTracking", "rt.runsPruneDays", "rt.workspacePrefs",
        "rt.sync", "rt.variations", "rt.presets", "rt.dopplerTemplate",
        "rt.homeSnapshot", "rt.teamSnapshot", "rt.worktreeApp", "rt.logRetentionDays", "rt.logLevel", "rt.gitStatus", "rt.integrations",
        "rt.apiPort",
      ];
      const suiteKeys = [
        "mattstack.integrations",
        "mattstack.tracking",
        "mattstack.appPath",
        "mattstack.colorScheme",
        "mattstack.directory",
        "mattstack.autoUpdate",
        "setup.waived",
        "mattstack.roster",
        "mattstack.org",
        "mattstack.activeTeam",
        "claude.marketplaces",
        "claude.plugins",
        "deck.apps",
        "deck.access",
        "deck.platform",
        "board.gitlabHost",
        "board.projects",
        "board.title",
        "board.botUsernames",
        "board.ticketPrefixes",
        "board.slack",
        "board.doctorSkill",
        "board.triage.doctorSkill",
        "board.tabs",
        "board.staleAfterDays",
        "board.gateGraceMinutes",
        "board.workspaces",
        "board.flockCommands",
        "board.defaultMember",
        "board.hiddenMembers",
        "board.triage",
        "board.shareClaudeUsage",
        "board.reReview",
        "board.peerAsks",
        "board.peerAsksAlwaysAllow",
        "board.codeowners",
        "board.agent.account",
        "board.agent.model",
        "board.agent.effort",
        "board.cwds",
        "board.triageMaxConcurrent",
        "board.code.ready",
        "board.code.turn",
        "boxscore.projects",
        "boxscore.linearDoneStates",
        "boxscore.sizeBand",
        "boxscore.excludeFilePatterns",
        "boxscore.ignoredMrs",
        "boxscore.botPatterns",
        "boxscore.hiddenMembers",
        "boxscore.roles",
        "boxscore.defaultRange",
        "gitq.workSlots",
        "gitq.forges",
        "chat.humanHandle",
        "chat.displayName",
        "chat.viewerUrl",
        "chat.herdrWorkspace",
        "chat.autoSignIn",
        "rt.worktreeMergeCleanupNotice",
        "chat.push.provider",
        "chat.push.target",
        "chat.slackSupport.trigger",
        "chat.slackSupport.defaultRepo",
        "support.enabled",
        "support.host",
        "support.acceptRequests",
        "agent.persona",
        "agent.provider",
        "agent.claude.model",
        "agent.claude.effort",
        "agent.claude.account",
        "agent.claude.extraArgs",
        "agent.claude.yolo",
        "agent.codex.model",
        "agent.codex.effort",
        "agent.codex.extraArgs",
        "agent.codex.yolo",
        "rt.trustedBrowserOrigins",
        "rt.mcp.uploadRoots",
        "rt.picker.hidden",
        "rt.ui.background",
        "rt.linearKey",
        "rt.daemonPath",
        "rt.notify.eventBridges",
        "rt.notify.usageLimits",
        "rt.gates.escalationTtlMinutes",
        "ci.watch.budgetMinutes",
        "ci.triage.realPatterns",
        "ci.triage.infraPatterns",
        "ci.triage.noisyJobs",
        "ci.triage.baseDepth",
        "ci.triage.baseRef",
        "ci.triage.skipBase",
        "skills.writingStyle",
        "rt.skills.disableModelInvocation",
        "herd.watchdog.enabled",
        "herd.watchdog.fastMins",
        "herd.watchdog.shepherdFastMins",
        "herd.watchdog.backstopMins",
        "herd.watchdog.retryMins",
        "herd.watchdog.notifyQuietMins",
        "herd.watchdog.nagMins",
        "herd.watchdog.notifyHuman",
        "herd.watchdog.midRunTrustAccept",
        "sdm.carriers",
        "sdm.resources",
        "rt.hooks",
        "rt.branchNaming",
        "rt.check",
        "telemetry.enabled",
        "rt.evidence.foldScreenshots",
        "rt.notify.sounds",
        "review.ruleSelector",
        "review.rereviewRounds",
        "rt.gates.kitForm",
        "rt.work.gateMode",
        "rt.work.gateModeShadow",
        "superpowers.execution",
      ];
      expect(suiteKeys).toHaveLength(119);

      expect(allDefs().map((d) => d.key).sort()).toEqual(
        [...migratedFalseKeys, ...migratedTrueKeys, ...suiteKeys].sort(),
      );
    });

    test("mattstack.autoUpdate is an org-only boolean that defaults to on", () => {
      const def = getDef("mattstack.autoUpdate");
      expect(def).toMatchObject({ type: "boolean", scopes: ["org"], default: true, merge: "replace" });
    });

    test("every suite key (no legacyFile, no explicit migrated flag) resolves as migrated via isMigrated", () => {
      for (const def of allDefs()) {
        if (def.legacyFile !== undefined) continue; // wave-1 keys, covered above
        if (def.key.startsWith("rt.")) continue; // wave-1 migrated:true rows carry migrated:true explicitly
        expect(def.migrated, `${def.key} should omit migrated`).toBeUndefined();
        expect(isMigrated(def), `${def.key} should resolve as migrated`).toBe(true);
      }
    });

    test("board.doctorSkill and board.triage.doctorSkill are distinct rows with distinct resolution semantics documented", () => {
      const doctorSkill = getDef("board.doctorSkill");
      const triageDoctorSkill = getDef("board.triage.doctorSkill");

      expect(doctorSkill).toBeDefined();
      expect(triageDoctorSkill).toBeDefined();
      expect(doctorSkill?.key).not.toBe(triageDoctorSkill?.key);
      expect(doctorSkill?.description).toContain("skills.jsonc");
      expect(triageDoctorSkill?.description).toContain("never resolved");
    });

    test("board.triage and board.triage.doctorSkill document that they are siblings, not container/field", () => {
      // Non-obvious invariant: both are independent flat keys at different
      // scopes (user vs team) — a board reader assembles triage config from
      // them separately, board.triage does not nest doctorSkill inside it.
      const triage = getDef("board.triage");
      const triageDoctorSkill = getDef("board.triage.doctorSkill");

      expect(triage?.description).toContain("sibling");
      expect(triageDoctorSkill?.description).toContain("sibling");
    });

    test("board.hiddenMembers is a user-scope overlay over the roster", () => {
      const hiddenMembers = getDef("board.hiddenMembers");

      expect(hiddenMembers?.scopes).toEqual(["user"]);
      expect(hiddenMembers?.type).toBe("array");
      expect(hiddenMembers?.merge).toBe("replace");
      expect(hiddenMembers?.description).toContain("authors tab's roster");
    });

    test("board.defaultPack and board.members are retired: gone from the registry, still removable from a store", () => {
      expect(getDef("board.defaultPack")).toBeUndefined();
      expect(getDef("board.members")).toBeUndefined();
      expect(isRetiredKey("board.defaultPack")).toBe(true);
      expect(isRetiredKey("board.members")).toBe(true);
    });

    test("scope spot-checks: deck.access is user-only, board.gitlabHost is team or org, gitq.forges is user-only, mattstack.appPath is machine-only", () => {
      expect(getDef("deck.access")?.scopes).toEqual(["user"]);
      expect(getDef("board.gitlabHost")?.scopes).toEqual(["team", "org"]);
      expect(getDef("gitq.forges")?.scopes).toEqual(["user"]);
      expect(getDef("mattstack.appPath")?.scopes).toEqual(["machine"]);
    });

    test("claude.marketplaces and claude.plugins are user, team and org arrays that add up across layers", () => {
      for (const key of ["claude.marketplaces", "claude.plugins"]) {
        const def = getDef(key)!;
        expect([...def.scopes].sort()).toEqual(["org", "team", "user"]);
        expect(def.type).toBe("array");
        expect(def.merge).toBe("add");
      }
    });

    test("every def with a lock entry carries its schema and storeVersion from the lock", () => {
      const lock = JSON.parse(readFileSync(new URL("../schema.lock.json", import.meta.url), "utf8")) as Record<string, { storeVersion: number; schema: JsonSchema }>;
      for (const def of allDefs()) {
        const entry = lock[def.key];
        if (!entry) { expect(def.schema).toBeUndefined(); continue; }
        expect(def.schema).toEqual(entry.schema);
        expect(def.storeVersion ?? 1).toBe(entry.storeVersion);
        if (def.merge === "deep" && def.type === "object") expect(def.layerSchema).toBeDefined();
      }
    });

    test("every SCHEMAS key and every lock key is a registered def", () => {
      const lock = JSON.parse(readFileSync(new URL("../schema.lock.json", import.meta.url), "utf8")) as Record<string, unknown>;
      for (const key of [...Object.keys(SCHEMAS), ...Object.keys(lock)]) {
        expect(getDef(key), `${key} is not a registered def`).toBeDefined();
      }
    });

    test("every object or array def carries a schema", () => {
      for (const def of allDefs()) {
        if (def.type !== "object" && def.type !== "array") continue;
        expect(def.schema, `${def.key} has no schema`).toBeDefined();
      }
    });
  });

  describe("validateValue", () => {
    const stringDef: SettingDef = {
      key: "test.string",
      type: "string",
      scopes: ["user"],
      merge: "replace",
      migrated: true,
      description: "a test string field",
    };
    const numberDef: SettingDef = { ...stringDef, key: "test.number", type: "number" };
    const booleanDef: SettingDef = { ...stringDef, key: "test.boolean", type: "boolean" };
    const objectDef: SettingDef = { ...stringDef, key: "test.object", type: "object" };
    const arrayDef: SettingDef = { ...stringDef, key: "test.array", type: "array" };

    test("string: accepts a string, rejects a number", () => {
      expect(validateValue(stringDef, "hello")).toEqual({ ok: true });
      expect(validateValue(stringDef, 5).ok).toBe(false);
    });

    test("number: accepts a number, rejects a string", () => {
      expect(validateValue(numberDef, 5)).toEqual({ ok: true });
      expect(validateValue(numberDef, "5").ok).toBe(false);
    });

    test("boolean: accepts a boolean, rejects a string", () => {
      expect(validateValue(booleanDef, true)).toEqual({ ok: true });
      expect(validateValue(booleanDef, "true").ok).toBe(false);
    });

    test("object: accepts a plain object, rejects an array and null", () => {
      expect(validateValue(objectDef, { a: 1 })).toEqual({ ok: true });
      expect(validateValue(objectDef, [1, 2]).ok).toBe(false);
      expect(validateValue(objectDef, null).ok).toBe(false);
    });

    test("array: accepts an array, rejects a plain object", () => {
      expect(validateValue(arrayDef, [1, 2])).toEqual({ ok: true });
      expect(validateValue(arrayDef, { a: 1 }).ok).toBe(false);
    });

    test("object/array mismatch reasons name the expected and actual shape", () => {
      const result = validateValue(objectDef, [1, 2]);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason.length).toBeGreaterThan(0);
    });

    test("pathGuardFields: an absolute-path-looking string on a guarded field is rejected", () => {
      const rolesDef = getDef("rt.roles")!;
      const result = validateValue(rolesDef, {
        backend: { pool: [], hook: "/Users/matt/scripts/hook.ts" },
      });

      expect(result.ok).toBe(false);
    });

    test("pathGuardFields: a non-path hook value is accepted", () => {
      const rolesDef = getDef("rt.roles")!;
      const result = validateValue(rolesDef, {
        backend: { pool: [], hook: "bun ${team:acme}/scripts/hook.ts" },
      });

      expect(result.ok).toBe(true);
    });

    test("pathGuardFields: a ~-prefixed hook value is rejected", () => {
      const rolesDef = getDef("rt.roles")!;
      const result = validateValue(rolesDef, {
        backend: { pool: [], hook: "~/scripts/hook.ts" },
      });

      expect(result.ok).toBe(false);
    });
  });
});

describe("migrations in the registry", () => {
  test("every def's migration chain is unbroken up to its storeVersion", () => {
    expect(allDefs().map(chainProblem).filter((p) => p !== null)).toEqual([]);
  });

  test("no registered key can be mistaken for a versioned store name or store metadata", () => {
    expect(allDefs().map((d) => d.key).filter((k) => k.includes("@") || k.startsWith("$"))).toEqual([]);
  });

  test("every migration step belongs to a registered key or a key one was renamed from", () => {
    const owners = new Set([...allDefs().map((d) => d.key), ...Object.values(RENAMES).flat()]);
    expect(MIGRATION_STEPS.map((s) => s.key).filter((k) => !owners.has(k))).toEqual([]);
  });

  test("a renamed key is neither registered nor retired", () => {
    for (const old of Object.values(RENAMES).flat()) {
      expect(getDef(old)).toBeUndefined();
      expect(isRetiredKey(old)).toBe(false);
    }
  });
});

describe("org scope", () => {
  test("every key a team may set, the org may set too, except a code key", () => {
    for (const def of allDefs()) {
      if (def.type === "code") expect(def.scopes).toEqual(["team"]);
      else if (def.scopes.includes("team")) expect(def.scopes).toContain("org");
    }
  });

  test("a key's first scope is unchanged, so the apps keep grouping it where they did", () => {
    expect(getDef("board.title")?.scopes).toEqual(["team", "org"]);
    expect(getDef("rt.roles")?.scopes).toEqual(["user", "team", "org", "machine"]);
    expect(getDef("claude.plugins")?.scopes).toEqual(["user", "team", "org"]);
    const teamDefs = allDefs().filter((def) => def.scopes.includes("team"));
    expect(teamDefs.length).toBeGreaterThan(0);
    expect(teamDefs.filter((def) => def.scopes[0] === "org").map((def) => def.key)).toEqual([]);
  });

  test("the roster and the roles are org only", () => {
    expect(getDef("mattstack.roster")?.scopes).toEqual(["org"]);
    expect(getDef("mattstack.org")?.scopes).toEqual(["org"]);
  });

  test("the active team is a user setting", () => {
    expect(getDef("mattstack.activeTeam")?.scopes).toEqual(["user"]);
    expect(getDef("mattstack.activeTeam")?.type).toBe("string");
  });

  test("a roster entry may carry teams", () => {
    const def = getDef("mattstack.roster")!;
    expect(checkSchema(def, [{ username: "dev1", teams: ["widgets"] }], { layer: false })).toEqual([]);
    expect(checkSchema(def, [{ username: "dev1", teams: "widgets" }], { layer: false }).length).toBeGreaterThan(0);
  });

  test("roles need admins and teams with owners", () => {
    const def = getDef("mattstack.org")!;
    expect(checkSchema(def, { admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } }, { layer: false })).toEqual([]);
    expect(checkSchema(def, { admins: "dev1", teams: {} }, { layer: false }).length).toBeGreaterThan(0);
  });
});
