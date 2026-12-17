import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  createUsageLevel,
  isCompanyPlan,
  levelForPct,
  levelOf,
  pickAccount,
  planOf,
  sharingOf,
  type Sharing,
  type UsageLevel,
} from "../level.ts";
import type { AccountUsage } from "../read.ts";

const usage = (over: Partial<AccountUsage> = {}): AccountUsage => ({ account: "ada@example.com", limits: [], ...over });
const limits = (o: Record<string, number>) => usage({ limits: Object.entries(o).map(([kind, pct]) => ({ kind, pct })) });

describe("levels", () => {
  test("each threshold belongs to the fuller side", () => {
    const cases: [number, UsageLevel][] = [[0, 4], [49.9, 4], [50, 3], [74.9, 3], [75, 2], [89.9, 2], [90, 1], [130, 1]];
    for (const [pct, level] of cases) expect([pct, levelForPct(pct)]).toEqual([pct, level]);
  });

  test("the limit closest to running out decides", () => {
    expect(levelOf(limits({ five_hour: 10, seven_day: 80 }))).toBe(2);
    expect(levelOf(limits({ spend: 95, five_hour: 10, seven_day: 10 }))).toBe(1);
  });

  test("a limit on one model is skipped, and no usable limit is no level", () => {
    expect(levelOf(limits({ five_hour: 10, "scoped:Opus": 99 }))).toBe(4);
    expect(levelOf(limits({ "scoped:Opus": 99 }))).toBeNull();
    expect(levelOf(usage())).toBeNull();
  });
});

describe("pickAccount", () => {
  const ada = usage({ slot: 1, orgUuid: "org-1" });
  const grace = usage({ account: "grace@example.com", slot: 2, orgUuid: "org-2" });
  const aliases = [{ slot: 1, email: "ada@example.com" }, { slot: 2, email: "grace@example.com", alias: "work" }];
  const signedIn = { email: "ada@example.com", orgUuid: "org-1" };

  test("finds the configured account by email, slot or alias", () => {
    for (const configured of ["grace@example.com", "2", "work"])
      expect(pickAccount([ada, grace], { configured, aliases, signedIn })).toBe(grace);
  });

  test("an unknown configured account is nobody, even with someone signed in", () => {
    for (const configured of ["linus@example.com", "9", "play"])
      expect(pickAccount([ada, grace], { configured, aliases, signedIn })).toBeNull();
  });

  test("with nothing configured it is the signed-in account, or nobody", () => {
    expect(pickAccount([ada, grace], { aliases: [], signedIn })).toBe(ada);
    expect(pickAccount([ada, grace], { aliases: [], signedIn: null })).toBeNull();
    expect(pickAccount([grace], { aliases: [], signedIn })).toBeNull();
  });

  test("two accounts with one email are told apart by slot or org, never guessed", () => {
    const other = usage({ slot: 3, orgUuid: "org-3" });
    const both = [ada, other];
    expect(pickAccount(both, { configured: "ada@example.com", aliases, signedIn })).toBeNull();
    expect(pickAccount(both, { configured: "3", aliases, signedIn })).toBe(other);
    expect(pickAccount(both, { aliases: [], signedIn: { email: "ada@example.com", orgUuid: "org-3" } })).toBe(other);
    expect(pickAccount(both, { aliases: [], signedIn: { email: "ada@example.com" } })).toBeNull();
  });
});

describe("what a setting lets out", () => {
  const set = (value: boolean, scope: string) => sharingOf({ value, provenance: [{ scope }] });

  test("only the person's own setting covers a personal plan", () => {
    expect(set(true, "user")).toBe("any");
    for (const scope of ["team", "org", "default", "machine"]) expect(set(true, scope)).toBe("company");
    expect(sharingOf({ value: true, provenance: [] })).toBe("company");
    for (const scope of ["user", "team", "org", "default"]) expect(set(false, scope)).toBe("off");
  });

  test("only Claude's team and enterprise plans are company plans", () => {
    for (const plan of ["claude_team", "claude_enterprise"]) expect(isCompanyPlan(plan)).toBe(true);
    for (const plan of ["claude_max", "claude_pro", "claude_something", "", null]) expect(isCompanyPlan(plan)).toBe(false);
  });
});

describe("planOf", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "rt-usage-level-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const signIn = (dir: string, email: string, plan: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-1", emailAddress: email, organizationType: plan } }));
    return dir;
  };

  test("a configured account's plan comes from its own cswap folder", () => {
    signIn(home, "ada@example.com", "claude_max");
    const dirs = [signIn(join(home, "s", "1-ada"), "ada@example.com", "claude_enterprise"), signIn(join(home, "s", "12-grace"), "grace@example.com", "claude_max")];
    expect(planOf(usage({ slot: 1 }), { configured: true, home, configDirs: dirs })).toBe("claude_enterprise");
    expect(planOf(usage({ slot: 2 }), { configured: true, home, configDirs: dirs })).toBeNull();
    expect(planOf(usage(), { configured: true, home, configDirs: dirs })).toBeNull();
  });

  test("with nothing configured it comes from the home, which is where those agents sign in", () => {
    signIn(home, "ada@example.com", "claude_max");
    const dirs = [signIn(join(home, "s", "1-ada"), "ada@example.com", "claude_enterprise")];
    expect(planOf(usage({ slot: 1 }), { configured: false, home, configDirs: dirs })).toBe("claude_max");
  });

  test("a folder signed in as someone else, or not at all, is an unknown plan", () => {
    const dirs = [signIn(join(home, "s", "1-ada"), "grace@example.com", "claude_enterprise")];
    expect(planOf(usage({ slot: 1 }), { configured: true, home, configDirs: dirs })).toBeNull();
    expect(planOf(usage(), { configured: false, home, configDirs: [] })).toBeNull();
  });
});

describe("createUsageLevel", () => {
  const MIN = 60_000;
  type Read = { level: UsageLevel; company: boolean } | null;

  function harness(start: { sharing?: Sharing; account?: string } = {}) {
    const state = { now: 0, sharing: start.sharing ?? ("any" as Sharing), account: start.account };
    const reads: { resolve: (r: Read) => void; reject: (e: Error) => void }[] = [];
    const warnings: string[] = [];
    const level = createUsageLevel({
      read: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
      sharing: () => state.sharing,
      account: () => state.account,
      now: () => state.now,
      warn: (message) => warnings.push(message),
    });
    const land = async (i: number, r: Read) => { reads[i]!.resolve(r); await Bun.sleep(0); };
    return { state, reads, warnings, level, land };
  }

  test("off reads nothing and answers nothing", () => {
    const h = harness({ sharing: "off" });
    expect(h.level()).toBeNull();
    expect(h.reads).toHaveLength(0);
  });

  test("a setting from the org or a team never lets out a personal plan", async () => {
    const h = harness({ sharing: "company" });
    h.level();
    await h.land(0, { level: 2, company: false });
    expect(h.level()).toBeNull();
    h.state.sharing = "any";
    expect(h.level()).toBe(2);
  });

  test("a company plan is let out by either", async () => {
    const h = harness({ sharing: "company" });
    h.level();
    await h.land(0, { level: 2, company: true });
    expect(h.level()).toBe(2);
  });

  test("turning sharing off takes effect on the next call, with the level still held", async () => {
    const h = harness();
    h.level();
    await h.land(0, { level: 2, company: true });
    expect(h.level()).toBe(2);
    h.state.sharing = "off";
    expect(h.level()).toBeNull();
  });

  test("a call never waits: it answers nothing, starts one read, and a second call joins it", async () => {
    const h = harness();
    expect(h.level()).toBeNull();
    expect(h.level()).toBeNull();
    expect(h.reads).toHaveLength(1);
    await h.land(0, { level: 3, company: true });
    expect(h.level()).toBe(3);
    expect(h.reads).toHaveLength(1);
  });

  test("the level is read again at 15 minutes and forgotten past 60", async () => {
    const h = harness();
    h.level();
    await h.land(0, { level: 3, company: true });
    h.state.now = 15 * MIN - 1;
    expect(h.level()).toBe(3);
    expect(h.reads).toHaveLength(1);
    h.state.now = 15 * MIN;
    expect(h.level()).toBe(3);
    expect(h.reads).toHaveLength(2);
    h.state.now = 60 * MIN;
    expect(h.level()).toBe(3);
    h.state.now = 60 * MIN + 1;
    expect(h.level()).toBeNull();
  });

  test("another account starts over, and a read begun for the old one is dropped", async () => {
    const h = harness({ account: "1" });
    h.level();
    h.state.account = "2";
    expect(h.level()).toBeNull();
    expect(h.reads).toHaveLength(2);
    await h.land(0, { level: 1, company: true });
    expect(h.level()).toBeNull();
    await h.land(1, { level: 4, company: true });
    expect(h.level()).toBe(4);
    h.state.account = undefined;
    expect(h.level()).toBeNull();
    expect(h.reads).toHaveLength(3);
  });

  test("a read that finds no account clears the old level", async () => {
    const h = harness();
    h.level();
    await h.land(0, { level: 3, company: true });
    h.state.now = 15 * MIN;
    h.level();
    await h.land(1, null);
    expect(h.level()).toBeNull();
  });

  test("a failed read keeps the old level, says so without naming anyone, and waits 15 minutes", async () => {
    const h = harness();
    h.level();
    await h.land(0, { level: 3, company: true });
    h.state.now = 15 * MIN;
    h.level();
    h.reads[1]!.reject(new Error("ada@example.com: HTTP 500"));
    await Bun.sleep(0);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).not.toContain("@");
    expect(h.level()).toBe(3);
    h.state.now = 30 * MIN - 1;
    h.level();
    expect(h.reads).toHaveLength(2);
    h.state.now = 30 * MIN;
    h.level();
    expect(h.reads).toHaveLength(3);
  });
});
