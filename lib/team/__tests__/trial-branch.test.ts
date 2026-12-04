import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import { UserActionableError } from "../../errors.ts";
import { readTeamLocal } from "../team-local.ts";
import { useBranch } from "../trial-branch.ts";
import { cleanupOrgWorlds } from "./org-world.ts";
import { approvedBranches } from "../approved-branch.ts";
import { behindHttps, dataBranchWorld, layout3World } from "./data-branch-world.ts";
import { expectNoToken } from "./rt-credential-argv.ts";

afterEach(cleanupOrgWorlds);

const noToken = { readToken: async () => null };

async function refusal(run: Promise<unknown>): Promise<UserActionableError> {
  try {
    await run;
  } catch (err) {
    if (err instanceof UserActionableError) return err;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("useBranch", () => {
  test("an admin on the data branch creates a branch from it, pushes it, switches and records the trial", async () => {
    const w = dataBranchWorld();
    const tip = w.git("rev-parse", "mattstack").trim();
    const result = await useBranch(w.p, "acme", "mattstack-layout-5", noToken);
    expect(result).toEqual({ branch: "mattstack-layout-5", created: true, trial: true });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack-layout-5");
    expect(w.atOrigin("rev-parse", "refs/heads/mattstack-layout-5").trim()).toBe(tip);
    expect(readTeamLocal(w.p, "acme").trialBranch).toBe("mattstack-layout-5");
  }, 30_000);

  test("a new trial never overwrites a branch another admin made under the same name meanwhile", async () => {
    const w = dataBranchWorld();
    // Their trial starts at an older data commit, so a plain push would fast-forward it to ours.
    const theirs = w.git("rev-parse", "mattstack~1").trim();
    const exec = w.p.exec;
    let raced = false;
    w.p.exec = async (argv, o) => {
      const refspec = argv.find((a) => a.endsWith(":refs/heads/trial-1"));
      if (!raced && argv.includes("push") && refspec !== undefined) {
        raced = true;
        w.git("push", "-q", "origin", `${theirs}:refs/heads/trial-1`);
      }
      return exec(argv, o);
    };
    await expect(useBranch(w.p, "acme", "trial-1", noToken)).rejects.toMatchObject({ code: "trial-branch-failed" });
    expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(theirs);
  }, 30_000);

  test("a record with no data branch gets the published one, so a trial naming itself stays a trial", async () => {
    const w = dataBranchWorld();
    w.pushUnrelated("mattstack-layout-5", { dataBranch: "mattstack-layout-5" });
    expect(readTeamLocal(w.p, "acme").dataBranch).toBeUndefined();
    await useBranch(w.p, "acme", "mattstack-layout-5", noToken);
    expect(readTeamLocal(w.p, "acme").dataBranch).toBe("mattstack");
    expect(approvedBranches(w.p, "acme", w.root)).toEqual(["mattstack", "mattstack-layout-5"]);
  }, 30_000);

  test("a branch already on the remote with unrelated history is fetched and switched to", async () => {
    const w = dataBranchWorld();
    w.pushUnrelated("mattstack-layout-5");
    const result = await useBranch(w.p, "acme", "mattstack-layout-5", noToken);
    expect(result).toEqual({ branch: "mattstack-layout-5", created: false, trial: true });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack-layout-5");
    expect(w.git("log", "-1", "--format=%s").trim()).toBe("trial root");
    expect(readTeamLocal(w.p, "acme").trialBranch).toBe("mattstack-layout-5");
  }, 30_000);

  test("going back to the data branch clears the trial", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "try-it", noToken);
    const back = await useBranch(w.p, "acme", "mattstack", noToken);
    expect(back).toEqual({ branch: "mattstack", created: false, trial: false });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
    expect(readTeamLocal(w.p, "acme").trialBranch).toBeUndefined();
  }, 30_000);

  test("a trial created from a trial's clone still starts from the data branch", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "first", noToken);
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"trial"}');
    w.git("commit", "-aq", "-m", "trial only");
    w.git("push", "-q", "origin", "first");
    const second = await useBranch(w.p, "acme", "second", noToken);
    expect(second.created).toBe(true);
    expect(w.atOrigin("rev-parse", "refs/heads/second").trim()).toBe(w.atOrigin("rev-parse", "refs/heads/mattstack").trim());
  }, 30_000);

  test("choosing the branch the copy is already on still records it", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "try-it", noToken);
    const again = await useBranch(w.p, "acme", "try-it", noToken);
    expect(again).toEqual({ branch: "try-it", created: false, trial: true });
  }, 30_000);

  test("a team owner is refused and nothing moves", async () => {
    const w = dataBranchWorld("dev2");
    const err = await refusal(useBranch(w.p, "acme", "try-it", noToken));
    expect(err.code).toBe("trial-branch-admin-only");
    expect(err.message).toBe("Only an org admin switches the org to a trial branch");
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
    expect(() => w.atOrigin("rev-parse", "--verify", "-q", "refs/heads/try-it")).toThrow();
  }, 30_000);

  test("a clone with an unsaved edit is held with the file named, and nothing is pushed or recorded", async () => {
    const w = dataBranchWorld();
    const file = "mattstack/teams/widgets/settings.team.jsonc";
    writeFileSync(join(w.root, file), "{ /* edit */ }");
    const err = await refusal(useBranch(w.p, "acme", "try-it", noToken));
    expect(err.code).toBe("trial-branch-held");
    expect(err.message).toContain(file);
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
    expect(w.pushes).toEqual([]);
    expect(() => w.atOrigin("rev-parse", "--verify", "-q", "refs/heads/try-it")).toThrow();
    expect(readTeamLocal(w.p, "acme").trialBranch).toBeUndefined();
  }, 30_000);

  test("a detached clone is held before anything is pushed", async () => {
    const w = dataBranchWorld();
    w.git("checkout", "-q", "--detach");
    const err = await refusal(useBranch(w.p, "acme", "try-it", noToken));
    expect(err.code).toBe("trial-branch-held");
    expect(w.pushes).toEqual([]);
    expect(() => w.atOrigin("rev-parse", "--verify", "-q", "refs/heads/try-it")).toThrow();
  }, 30_000);

  test("unpushed trial commits do not hold the switch back to the data branch: they stay on the local trial branch, unpushed", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "try-it", noToken);
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"trial"}');
    w.git("commit", "-aq", "-m", "trial only");
    const trialTip = w.git("rev-parse", "HEAD").trim();
    const originTrial = w.atOrigin("rev-parse", "refs/heads/try-it").trim();
    const dataTip = w.atOrigin("rev-parse", "refs/heads/mattstack").trim();
    const back = await useBranch(w.p, "acme", "mattstack", noToken);
    expect(back).toEqual({ branch: "mattstack", created: false, trial: false, left: { branch: "try-it", commits: 1 } });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
    expect(w.git("rev-parse", "HEAD").trim()).toBe(dataTip);
    expect(w.git("rev-parse", "refs/heads/try-it").trim()).toBe(trialTip);
    expect(w.atOrigin("rev-parse", "refs/heads/try-it").trim()).toBe(originTrial);
    expect(w.atOrigin("rev-parse", "refs/heads/mattstack").trim()).toBe(dataTip);
    expect(readTeamLocal(w.p, "acme").trialBranch).toBeUndefined();
  }, 30_000);

  test("going back to a trial whose local commits were left there picks them up again", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "try-it", noToken);
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"trial"}');
    w.git("commit", "-aq", "-m", "trial only");
    const trialTip = w.git("rev-parse", "HEAD").trim();
    await useBranch(w.p, "acme", "mattstack", noToken);
    const again = await useBranch(w.p, "acme", "try-it", noToken);
    expect(again).toEqual({ branch: "try-it", created: false, trial: true });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("try-it");
    expect(w.git("rev-parse", "HEAD").trim()).toBe(trialTip);
    expect(readTeamLocal(w.p, "acme").trialBranch).toBe("try-it");
  }, 30_000);

  test("unsaved changes on a trial still hold the switch back to the data branch", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "try-it", noToken);
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"half done"}');
    const err = await refusal(useBranch(w.p, "acme", "mattstack", noToken));
    expect(err.code).toBe("trial-branch-held");
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("try-it");
    expect(readTeamLocal(w.p, "acme").trialBranch).toBe("try-it");
  }, 30_000);

  test("a branch that holds no org data (main's pointer) is refused and nothing changes", async () => {
    const w = dataBranchWorld();
    await useBranch(w.p, "acme", "try-it", noToken);
    w.pointMainAtData();
    const err = await refusal(useBranch(w.p, "acme", "main", noToken));
    expect(err.code).toBe("trial-branch-no-org-data");
    expect(err.message).toBe("The main branch holds no org data, so rt did not switch");
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("try-it");
    expect(readTeamLocal(w.p, "acme").trialBranch).toBe("try-it");
  }, 30_000);

  test("a missing clone is not called admin-only", async () => {
    const w = dataBranchWorld();
    rmSync(w.root, { recursive: true, force: true });
    const err = await refusal(useBranch(w.p, "acme", "try-it", noToken));
    expect(err.code).toBe("no-team-zone");
  }, 30_000);

  test("a name git does not accept as a branch is refused before anything runs", async () => {
    const w = dataBranchWorld();
    for (const name of ["a b", "-x", "a..b", "x.lock", "@{-1}", "a@{b"]) {
      const err = await refusal(useBranch(w.p, "acme", name, noToken));
      expect(err.code).toBe("bad-branch-name");
    }
    expect(w.pushes).toEqual([]);
  }, 30_000);
});

describe("useBranch names rt git credential", () => {
  for (const [forge, url, host] of [
    ["GitHub", "https://github.com/acme/mattstack-team-acme.git", "github.com"],
    ["GitLab", "https://gitlab.com/acme/mattstack-team-acme.git", "gitlab.com"],
  ] as const) {
    test(`a stored ${forge} token makes every call to the forge name the helper, with no token in the env`, async () => {
      const w = dataBranchWorld();
      const git = behindHttps(w.p, url);
      await useBranch(w.p, "acme", "try-it", { readToken: async () => "tok_rt" });
      const calls = git.remoteCalls();
      expect(calls.map((c) => c.argv.find((a) => a === "ls-remote" || a === "fetch" || a === "push"))).toEqual(expect.arrayContaining(["ls-remote", "fetch", "push"]));
      for (const call of calls) {
        expect(call.host).toBe(host);
        expectNoToken(call.env, "tok_rt");
        expect(call.argv.join(" ")).not.toContain("tok_rt");
      }
    }, 30_000);
  }

  for (const [forge, url, host] of [
    ["GitHub", "https://github.com/acme/mattstack-team-acme.git", "github.com"],
    ["GitLab", "https://gitlab.com/acme/mattstack-team-acme.git", "gitlab.com"],
  ] as const) {
    test(`a stored ${forge} token names the helper when the branch is already on the remote`, async () => {
      const w = dataBranchWorld();
      w.pushUnrelated("mattstack-layout-5");
      const git = behindHttps(w.p, url);
      await useBranch(w.p, "acme", "mattstack-layout-5", { readToken: async () => "tok_rt" });
      const fetches = git.remoteCalls().filter((c) => c.argv.includes("fetch"));
      expect(fetches.length).toBeGreaterThanOrEqual(2);
      for (const call of git.remoteCalls()) {
        expect(call.host).toBe(host);
        expectNoToken(call.env, "tok_rt");
        expect(call.argv.join(" ")).not.toContain("tok_rt");
      }
    }, 30_000);
  }

  test("no stored token leaves git on its own credentials", async () => {
    const w = dataBranchWorld();
    const git = behindHttps(w.p, "https://github.com/acme/mattstack-team-acme.git");
    await useBranch(w.p, "acme", "try-it", noToken);
    expect(git.remoteCalls().length).toBeGreaterThan(0);
    expect(git.remoteCalls().every((c) => c.host === null)).toBe(true);
  }, 30_000);
});

describe("useBranch on a layout 3 clone", () => {
  test("switches to a script-made orphan trial, records it, and approves it", async () => {
    const w = layout3World();
    w.pushTrial("mattstack-trial");
    const mainTip = w.atOrigin("rev-parse", "refs/heads/main").trim();
    const result = await useBranch(w.p, "acme", "mattstack-trial", noToken);
    expect(result).toEqual({ branch: "mattstack-trial", created: false, trial: true });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack-trial");
    expect(w.git("log", "-1", "--format=%s").trim()).toBe("trial root");
    expect(readTeamLocal(w.p, "acme").trialBranch).toBe("mattstack-trial");
    expect(approvedBranches(w.p, "acme", w.root)).toEqual(["main", "mattstack-trial"]);
    expect(w.atOrigin("rev-parse", "refs/heads/main").trim()).toBe(mainTip);
    expect(w.pushes).toEqual([]);
  }, 30_000);

  test("switching back to main restores the layout 3 clone and clears the trial", async () => {
    const w = layout3World();
    w.pushTrial("mattstack-trial");
    const mainTip = w.git("rev-parse", "main").trim();
    await useBranch(w.p, "acme", "mattstack-trial", noToken);
    const back = await useBranch(w.p, "acme", "main", noToken);
    expect(back).toEqual({ branch: "main", created: false, trial: false });
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("main");
    expect(w.git("rev-parse", "HEAD").trim()).toBe(mainTip);
    expect(readTeamLocal(w.p, "acme").trialBranch).toBeUndefined();
    expect(approvedBranches(w.p, "acme", w.root)).toEqual(["main"]);
  }, 30_000);

  test("creating a new branch is refused, because there is no data branch to start from", async () => {
    const w = layout3World();
    const err = await refusal(useBranch(w.p, "acme", "try-it", noToken));
    expect(err.code).toBe("trial-branch-not-moved");
    expect(err.message).toBe("The org has no data branch yet to start a new branch from");
    expect(w.pushes).toEqual([]);
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("main");
  }, 30_000);

  test("unpushed commits on main hold the switch onto the trial", async () => {
    const w = layout3World();
    w.pushTrial("mattstack-trial");
    w.git("commit", "-q", "--allow-empty", "-m", "mine");
    const err = await refusal(useBranch(w.p, "acme", "mattstack-trial", noToken));
    expect(err.code).toBe("trial-branch-held");
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("main");
  }, 30_000);
});
