import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  accountKey,
  configuredAccount,
  createUsageLevel,
  isCompanyPlan,
  levelForPct,
  levelOf,
  pickAccount,
  planOf,
  readAgentLevel,
  sharingOf,
  type Sharing,
  type UsageLevel,
} from "../level.ts";
import type { Got, KnownAccount, ReadDeps } from "../read.ts";

const limits = (o: Record<string, number>) => Object.entries(o).map(([kind, pct]) => ({ kind, pct }));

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
    expect(levelOf([])).toBeNull();
  });
});

describe("configuredAccount", () => {
  test("the board's own setting wins, then the one for every agent", () => {
    expect(configuredAccount("board", "agents")).toBe("board");
    expect(configuredAccount(undefined, "agents")).toBe("agents");
    expect(configuredAccount(undefined, undefined)).toBeUndefined();
  });

  test("an empty board setting means the default sign-in, as it does at launch", () => {
    expect(configuredAccount("", "agents")).toBeUndefined();
  });
});

describe("pickAccount", () => {
  const known = (over: Partial<KnownAccount> = {}): KnownAccount => ({ account: "ada@example.com", limits: [], ...over });
  const ada = known({ slot: 1, orgUuid: "org-1" });
  const grace = known({ account: "grace@example.com", slot: 2, orgUuid: "org-2", alias: "work" });
  const signedIn = { email: "ada@example.com", orgUuid: "org-1" };

  test("finds the configured account by email, slot or alias, in any case cswap takes", () => {
    for (const configured of ["grace@example.com", "2", "work", "Work"])
      expect(pickAccount([ada, grace], { configured, signedIn })).toBe(grace);
  });

  test("an unknown configured account is nobody, even with someone signed in", () => {
    for (const configured of ["linus@example.com", "9", "play"])
      expect(pickAccount([ada, grace], { configured, signedIn })).toBeNull();
  });

  test("a configured account cswap does not list is nobody, since nothing can launch on it", () => {
    expect(pickAccount([known({ orgUuid: "org-1" })], { configured: "ada@example.com", signedIn })).toBeNull();
  });

  test("with nothing configured it is the signed-in account, or nobody", () => {
    expect(pickAccount([ada, grace], { signedIn })).toBe(ada);
    expect(pickAccount([ada, grace], { signedIn: null })).toBeNull();
    expect(pickAccount([grace], { signedIn })).toBeNull();
  });

  test("two accounts with one email are told apart by slot or org, never guessed", () => {
    const other = known({ slot: 3, orgUuid: "org-3" });
    const both = [ada, other];
    expect(pickAccount(both, { configured: "ada@example.com", signedIn })).toBeNull();
    expect(pickAccount(both, { configured: "3", signedIn })).toBe(other);
    expect(pickAccount(both, { signedIn: { email: "ada@example.com", orgUuid: "org-3" } })).toBe(other);
    expect(pickAccount(both, { signedIn: { email: "ada@example.com" } })).toBeNull();
  });

  test("a twin whose usage is missing this time still makes the email ambiguous", () => {
    const twin = known({ slot: 3, orgUuid: "org-3", limits: null });
    expect(pickAccount([ada, twin], { configured: "ada@example.com", signedIn })).toBeNull();
  });

  test("an account with no org never stands in for a sign-in that has one, nor the other way round", () => {
    const personal = known({ slot: 1, orgUuid: "" });
    expect(pickAccount([personal], { signedIn })).toBeNull();
    expect(pickAccount([known({ slot: 1 })], { signedIn })).toBeNull();
    expect(pickAccount([ada], { signedIn: { email: "ada@example.com" } })).toBeNull();
    expect(pickAccount([personal], { signedIn: { email: "ada@example.com" } })).toBe(personal);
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

describe("over real sign-ins", () => {
  const EMAIL = "ada@example.com";
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "rt-usage-level-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const signIn = (dir: string, who: { email?: string; org?: string; plan: string }) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "u-1", emailAddress: who.email ?? EMAIL, organizationType: who.plan, ...(who.org ? { organizationUuid: who.org } : {}) },
    }));
    return dir;
  };
  const slotDir = (name: string) => join(home, "sessions", name);
  const WORK = { org: "org-work", plan: "claude_enterprise" };
  const PERSONAL = { org: "org-me", plan: "claude_max" };

  describe("planOf", () => {
    const account = (over: Partial<KnownAccount> = {}): KnownAccount => ({ account: EMAIL, slot: 1, orgUuid: "org-work", limits: [], ...over });

    test("comes from the account's own cswap folder", () => {
      signIn(home, PERSONAL);
      const configDirs = [signIn(slotDir("1-ada"), WORK), signIn(slotDir("12-grace"), { ...PERSONAL, email: "grace@example.com" })];
      expect(planOf(account(), { home, configDirs })).toBe("claude_enterprise");
      expect(planOf(account({ slot: 2 }), { home, configDirs })).toBeNull();
    });

    test("comes from the home for the default sign-in, which has no folder of its own", () => {
      signIn(home, WORK);
      expect(planOf(account(), { home, configDirs: [] })).toBe("claude_enterprise");
      expect(planOf(account({ slot: undefined }), { home, configDirs: [] })).toBe("claude_enterprise");
    });

    test("a folder signed in as someone else, under another org, or not at all is an unknown plan", () => {
      expect(planOf(account(), { home, configDirs: [] })).toBeNull();
      signIn(home, { ...WORK, email: "grace@example.com" });
      expect(planOf(account(), { home, configDirs: [signIn(slotDir("1-ada"), { ...WORK, org: "org-other" })] })).toBeNull();
    });

    test("with no org on either side nothing proves the plan is this account's", () => {
      signIn(home, { plan: "claude_enterprise" });
      expect(planOf(account({ orgUuid: "" }), { home, configDirs: [] })).toBeNull();
      expect(planOf(account({ orgUuid: undefined }), { home, configDirs: [] })).toBeNull();
      expect(planOf(account(), { home, configDirs: [] })).toBeNull();
    });
  });

  describe("readAgentLevel", () => {
    const row = (number: number, org: string, pct: number | null, over: object = {}) => ({
      number, email: EMAIL, organizationUuid: org, usage: pct === null ? null : { sevenDay: { pct } }, ...over,
    });
    const read = (accounts: object[], o: { configured?: string; signedInOrg?: string; list?: Got<unknown>; deps?: Partial<ReadDeps> } = {}) =>
      readAgentLevel({
        runCswapList: async () => o.list ?? { ok: true, value: { accounts } },
        readClaudeAccount: async () => ({ email: EMAIL, ...(o.signedInOrg ? { orgUuid: o.signedInOrg } : {}) }),
        readClaudeCredentials: async () => ({ ok: false, problem: "no OAuth token found" }),
        fetchUsage: async () => ({ ok: false, problem: "unused" }),
        now: () => 0,
        configured: () => o.configured,
        home,
        configDirs: () => ["1-ada", "2-ada"].map(slotDir),
        account: accountKey(o.configured, home),
        ...o.deps,
      });

    test("the work account reads as a company plan with its own level", async () => {
      signIn(home, WORK);
      expect(await read([row(1, "org-work", 80)], { signedInOrg: "org-work" })).toEqual({ level: 2, company: true });
      expect(await read([row(1, "org-work", 80)], { configured: "1" })).toEqual({ level: 2, company: true });
      expect(await read([row(1, "org-work", 80, { alias: "work" })], { configured: "Work" })).toEqual({ level: 2, company: true });
    });

    test("a personal account is never read as the work one when both share an email", async () => {
      signIn(home, WORK);
      const signedInOrg = "org-work";
      expect(await read([row(1, "", 95), row(2, "org-work", null)], { signedInOrg })).toBeNull();
      expect(await read([row(1, "", 95)], { signedInOrg })).toBeNull();
      signIn(slotDir("1-ada"), WORK);
      expect(await read([row(1, "org-me", 95)], { signedInOrg, configured: "1" })).toEqual({ level: 1, company: false });
    });

    test("a personal account's own sign-in reads as personal", async () => {
      signIn(home, WORK);
      signIn(slotDir("2-ada"), PERSONAL);
      expect(await read([row(1, "org-work", 10), row(2, "org-me", 95)], { configured: "2" })).toEqual({ level: 1, company: false });
    });

    test("a read that another sign-in took over is dropped, not kept under the first one", async () => {
      signIn(home, PERSONAL);
      const work = [row(1, "org-work", 95)];
      await expect(read(work, { signedInOrg: "org-work" })).rejects.toThrow("sign-in changed");
      signIn(home, WORK);
      expect(await read(work, { signedInOrg: "org-work" })).toEqual({ level: 1, company: true });
    });

    test("limits read by token are a company plan's only when the token says so too", async () => {
      signIn(home, WORK);
      const byToken = (plan?: string) => read([], {
        signedInOrg: "org-work",
        deps: {
          readClaudeCredentials: async () => ({ ok: true, value: { accessToken: "tok", ...(plan ? { plan } : {}) } }),
          fetchUsage: async () => ({ ok: true, value: { seven_day: { utilization: 95 } } }),
        },
      });
      for (const plan of ["team", "enterprise", "claude_team"]) expect(await byToken(plan)).toEqual({ level: 1, company: true });
      for (const plan of ["max", "pro", undefined]) expect(await byToken(plan)).toEqual({ level: 1, company: false });
    });

    test("a configured account leaves the signed-in one's token alone", async () => {
      let tokenRead = false;
      const deps: Partial<ReadDeps> = {
        readClaudeCredentials: async () => { tokenRead = true; return { ok: false, problem: "no OAuth token found" }; },
      };
      signIn(slotDir("1-ada"), WORK);
      expect(await read([row(1, "org-work", 80)], { configured: "1", signedInOrg: "org-me", deps })).toEqual({ level: 2, company: true });
      expect(tokenRead).toBe(false);
    });

    test("nobody to read is null, and nobody because a source failed is an error, so the last level stays", async () => {
      expect(await read([row(1, "org-work", 10)], { configured: "9" })).toBeNull();
      expect(await read([row(1, "org-work", null)], { configured: "1" })).toBeNull();
      const list = { ok: false as const, problem: "list exited 1" };
      await expect(read([], { configured: "1", list })).rejects.toThrow();
      await expect(read([], { signedInOrg: "org-work", list })).rejects.toThrow();
    });
  });

  describe("accountKey", () => {
    test("changes when someone else signs in, unless an account is configured", () => {
      const keys = (configured?: string) => {
        signIn(home, WORK);
        const work = accountKey(configured, home);
        expect(accountKey(configured, home)).toBe(work);
        signIn(home, PERSONAL);
        const personal = accountKey(configured, home);
        signIn(home, { ...PERSONAL, email: "grace@example.com" });
        return new Set([work, personal, accountKey(configured, home)]).size;
      };
      expect(keys()).toBe(3);
      expect(keys("1")).toBe(1);
    });

    test("two configured accounts have two keys", () => {
      expect(accountKey("1", home)).not.toBe(accountKey("2", home));
    });
  });
});

describe("createUsageLevel", () => {
  const MIN = 60_000;
  type Read = { level: UsageLevel; company: boolean } | null;

  function harness(start: { sharing?: Sharing; account?: string } = {}) {
    const state = { now: 0, sharing: start.sharing ?? ("any" as Sharing), account: start.account ?? "0" };
    const reads: { resolve: (r: Read) => void; reject: (e: Error) => void }[] = [];
    const warnings: string[] = [];
    const answer = createUsageLevel({
      read: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
      sharing: () => state.sharing,
      account: () => state.account,
      now: () => state.now,
      warn: (message) => warnings.push(message),
    });
    const level = () => answer().level;
    const land = async (i: number, r: Read) => { reads[i]!.resolve(r); await Bun.sleep(0); };
    return { state, reads, warnings, answer, level, land };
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

  test("says it is still reading until the first read lands or fails, and only while sharing is on", async () => {
    const h = harness({ account: "1" });
    expect(h.answer()).toEqual({ level: null, reading: true });
    expect(h.answer()).toEqual({ level: null, reading: true });
    await h.land(0, { level: 2, company: true });
    expect(h.answer()).toEqual({ level: 2, reading: false });
    h.state.now = 15 * MIN;
    expect(h.answer()).toEqual({ level: 2, reading: false });
    h.state.account = "2";
    expect(h.answer()).toEqual({ level: null, reading: true });
    h.state.sharing = "off";
    expect(h.answer()).toEqual({ level: null, reading: false });
    h.state.sharing = "any";
    h.reads[2]!.reject(new Error("down"));
    await Bun.sleep(0);
    expect(h.answer()).toEqual({ level: null, reading: false });
  });

  test("a personal plan held back is not reported as still reading", async () => {
    const h = harness({ sharing: "company" });
    h.level();
    await h.land(0, { level: 1, company: false });
    expect(h.answer()).toEqual({ level: null, reading: false });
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
    h.state.account = "3";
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
