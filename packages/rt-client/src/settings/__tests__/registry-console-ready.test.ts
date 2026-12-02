import { describe, expect, test } from "bun:test";
import { allDefs, validateJson } from "../../index.ts";

type Schema = { title?: string; description?: string; properties?: Record<string, Schema>; items?: Schema | Schema[]; additionalProperties?: Schema | boolean; anyOf?: Schema[]; oneOf?: Schema[] };

function unannotated(schema: Schema, path: string, out: string[]): string[] {
  for (const [name, sub] of Object.entries(schema.properties ?? {})) {
    if (!sub.title && !sub.description) out.push(`${path}.${name}`);
    unannotated(sub, `${path}.${name}`, out);
  }
  for (const s of Array.isArray(schema.items) ? schema.items : schema.items ? [schema.items] : []) unannotated(s, `${path}[]`, out);
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") unannotated(schema.additionalProperties, `${path}{}`, out);
  for (const s of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) unannotated(s, path, out);
  return out;
}

/** Keys with no zod schema yet. Shrink only: a key that gains a schema leaves this list. */
const NO_SCHEMA_YET: readonly string[] = [
  "agent.claude.account",
  "agent.claude.effort",
  "agent.claude.extraArgs",
  "agent.claude.model",
  "agent.claude.yolo",
  "agent.codex.effort",
  "agent.codex.extraArgs",
  "agent.codex.model",
  "agent.codex.yolo",
  "agent.provider",
  "board.agent.account",
  "board.agent.effort",
  "board.agent.model",
  "board.defaultMember",
  "board.doctorSkill",
  "board.gateGraceMinutes",
  "board.gitlabHost",
  "board.staleAfterDays",
  "board.title",
  "board.triage.doctorSkill",
  "board.triageMaxConcurrent",
  "boxscore.defaultRange",
  "chat.autoSignIn",
  "chat.herdrWorkspace",
  "chat.push.provider",
  "chat.push.target",
  "chat.viewerUrl",
  "ci.triage.baseDepth",
  "ci.triage.baseRef",
  "ci.triage.skipBase",
  "ci.watch.budgetMinutes",
  "herd.watchdog.backstopMins",
  "herd.watchdog.enabled",
  "herd.watchdog.fastMins",
  "herd.watchdog.midRunTrustAccept",
  "herd.watchdog.nagMins",
  "herd.watchdog.notifyHuman",
  "herd.watchdog.notifyQuietMins",
  "herd.watchdog.retryMins",
  "herd.watchdog.shepherdFastMins",
  "mattstack.activeTeam",
  "mattstack.appPath",
  "rt.apiPort",
  "rt.daemonPath",
  "rt.gates.escalationTtlMinutes",
  "rt.logLevel",
  "rt.logRetentionDays",
  "review.ruleSelector",
  "rt.runsPruneDays",
  "rt.ui.background",
  "rt.worktreeMergeCleanupNotice",
  "rt.worktreeReadyApproval",
  "skills.writingStyle",
  "rt.evidence.foldScreenshots",
  "telemetry.enabled",
];
/** Keys with an object property that has no title or description yet. Shrink only. */
const UNANNOTATED_YET: readonly string[] = [
  "board.codeowners",
  "board.cwds",
  "board.peerAsks",
  "board.reReview",
  "board.slack",
  "board.triage",
  "board.workspaces",
  "boxscore.sizeBand",
  "deck.access",
  "deck.apps",
  "deck.platform",
  "gitq.forges",
  "gitq.workSlots",
  "mattstack.integrations",
  "mattstack.org",
  "mattstack.roster",
  "mattstack.tracking",
  "rt.branchNaming",
  "rt.cron",
  "rt.dopplerTemplate",
  "rt.gitStatus",
  "rt.homeSnapshot",
  "rt.hooks",
  "rt.ignoredMrs",
  "rt.integrations",
  "rt.intercepts",
  "rt.notifications",
  "rt.notify.eventBridges",
  "rt.presets",
  "rt.repoTracking",
  "rt.roles",
  "rt.sync",
  "rt.teamSnapshot",
  "rt.variations",
  "rt.workspacePrefs",
  "rt.worktreeApp",
  "rt.worktrees",
  "sdm.carriers",
  "sdm.resources",
];

const ADD_A_KEY = "See the rt:settings skill's contract (item 2) and docs/settings-architecture.md, 'Adding a key (the checklist)'.";

describe("every setting is console-ready", () => {
  const defs = allDefs();
  test("every key has a zod schema", () => {
    const missing = defs.filter((d) => d.type !== "code" && !d.schema).map((d) => d.key);
    expect({ newWithoutSchema: missing.filter((k) => !NO_SCHEMA_YET.includes(k)), note: ADD_A_KEY }).toEqual({ newWithoutSchema: [], note: ADD_A_KEY });
    expect(NO_SCHEMA_YET.filter((k) => !missing.includes(k))).toEqual([]);
  });
  test("a code key carries no schema: its value is a file pair, not a stored value", () => {
    expect(defs.filter((d) => d.type === "code" && d.schema).map((d) => d.key)).toEqual([]);
  });
  test("every object property carries a title or description", () => {
    const gaps = new Map(defs.filter((d) => d.schema).map((d) => [d.key, unannotated(d.schema as Schema, d.key, [])] as const));
    const withGaps = [...gaps].filter(([, g]) => g.length > 0).map(([k]) => k);
    expect({ newGaps: [...gaps].filter(([k, g]) => g.length > 0 && !UNANNOTATED_YET.includes(k)).map(([, g]) => g).flat(), note: ADD_A_KEY }).toEqual({ newGaps: [], note: ADD_A_KEY });
    expect(UNANNOTATED_YET.filter((k) => !withGaps.includes(k))).toEqual([]);
  });
});

describe("choice settings explain each option", () => {
  const defs = allDefs();
  test("optionDescriptions name exactly the schema's enum values", () => {
    const bad = defs
      .filter((d) => d.optionDescriptions)
      .filter((d) => {
        const values = (d.schema as { enum?: unknown[] } | undefined)?.enum ?? [];
        return JSON.stringify(Object.keys(d.optionDescriptions!).sort()) !== JSON.stringify([...values].sort());
      })
      .map((d) => d.key);
    expect(bad).toEqual([]);
  });
  test("rt.work.gateMode explains every mode", () => {
    const def = defs.find((d) => d.key === "rt.work.gateMode")!;
    expect(Object.keys(def.optionDescriptions ?? {})).toEqual(["chatty", "normal", "quiet", "yolo"]);
  });
});

describe("every setting says what it is when nothing is set", () => {
  const defs = allDefs();
  test("every key has a default or a defaultNote", () => {
    const bare = defs.filter((d) => !("default" in d) && !d.defaultNote).map((d) => d.key);
    expect({ without: bare, note: ADD_A_KEY }).toEqual({ without: [], note: ADD_A_KEY });
  });
  test("no key has both a default and a defaultNote", () => {
    expect(defs.filter((d) => "default" in d && d.defaultNote).map((d) => d.key)).toEqual([]);
  });
  test("every default passes its key's schema", () => {
    const bad = defs
      .filter((d) => "default" in d && d.schema)
      .map((d) => [d.key, validateJson(d.schema!, d.default)] as const)
      .filter(([, issues]) => issues.length > 0);
    expect(bad).toEqual([]);
  });
  test("a defaultNote is one short sentence", () => {
    const bad = defs.filter((d) => d.defaultNote && (!/^[A-Z].*\.$/.test(d.defaultNote) || d.defaultNote.length > 80 || /--|`|\//.test(d.defaultNote)));
    expect(bad.map((d) => [d.key, d.defaultNote])).toEqual([]);
  });

  test("agent model, effort and extraArgs keep their own default notes", () => {
    const claude = "Left out, so Claude uses its own.";
    const codex = "Left out, so Codex uses its own.";
    const none = "No extra arguments.";
    const want: Record<string, string> = {
      "board.agent.model": claude,
      "board.agent.effort": claude,
      "agent.claude.model": claude,
      "agent.claude.effort": claude,
      "agent.claude.extraArgs": none,
      "agent.codex.model": codex,
      "agent.codex.effort": codex,
      "agent.codex.extraArgs": none,
    };
    const got = Object.fromEntries(allDefs().filter((d) => d.key in want).map((d) => [d.key, d.defaultNote]));
    expect(got).toEqual(want);
  });
});
