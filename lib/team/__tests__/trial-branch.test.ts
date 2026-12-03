import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { bootstrappedPath, trustBranchDir, trustRecordPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { trustRecordBranchOf } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import { gitAt } from "../signing/git.ts";
import { manifestHash, manifestPath, parseManifest } from "../signing/manifest.ts";
import { commitSignedState, recordSignedOrigin, signAllScopes } from "../signing/sign-all.ts";
import { fileSigner } from "../signing/sshsig.ts";
import { loadTrustRecord } from "../signing/trust-store.ts";
import { walk } from "../signing/walk.ts";
import { FakeLiveChecks } from "../signing/__tests__/chain-world.ts";
import { makeKey } from "../signing/__tests__/keys.ts";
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

describe("useBranch on a signed org", () => {
  const identity = { host: "github.com", path: "acme/org" };

  async function signedDataBranch() {
    const w = dataBranchWorld();
    const keyDir = realpathSync(mkdtempSync(join(tmpdir(), "rt-trial-keys-")));
    const dev1 = await fileSigner("dev1", await makeKey(keyDir, "dev1"));
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, base: parent, identity, branch: "mattstack", signer: dev1, keys: { dev1: [dev1.publicKey] }, markerLayout: 6 });
    const signedAt = await commitSignedState(git, w.root, "sign", { tree, branch: "mattstack", parent });
    await recordSignedOrigin({ git, org: "acme", identity, branch: "mattstack", commit: signedAt });
    w.git("push", "-q", "origin", "mattstack");
    const live = new FakeLiveChecks();
    live.addForgeKey("dev1", dev1.publicKey);
    const opts = { readToken: async () => null, signing: { signer: async () => dev1, live: async () => live } };
    return { w, git, live, opts, signedAt, keyDir };
  }

  test("a new trial re-signs every scope for its own name and walks as accepted on the admin's Mac", async () => {
    const { w, git, live, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      await useBranch(w.p, "acme", "trial-1", opts);
      const head = w.git("rev-parse", "HEAD").trim();
      expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("trial-1");
      expect(w.git("rev-parse", "HEAD~1").trim()).toBe(signedAt);
      for (const scope of ["org", "team:widgets"] as const) {
        const m = parseManifest(w.git("show", `HEAD:${manifestPath(scope)}`))!;
        expect([m.body.branch, m.body.seq]).toEqual(["trial-1", 2]);
        expect(m.body.prev).toBe(manifestHash(parseManifest(w.git("show", `${signedAt}:${manifestPath(scope)}`))!));
      }
      const record = loadTrustRecord("acme", "trial-1")!;
      expect(record.state.start).toBe(head);
      const r = await walk({ git, identity, branch: "trial-1", state: record.state, tip: head, live });
      expect(Object.values(r.outcomes).map((o) => o!.kind)).toEqual(["accepted", "accepted"]);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(head);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a trial manifest cherry-picked onto the data branch reads as tampered there", async () => {
    const { w, git, live, opts, keyDir } = await signedDataBranch();
    try {
      await useBranch(w.p, "acme", "trial-1", opts);
      const trialCommit = w.git("rev-parse", "HEAD").trim();
      w.git("checkout", "-q", "mattstack");
      w.git("cherry-pick", trialCommit);
      const r = await walk({ git, identity, branch: "mattstack", state: loadTrustRecord("acme", "mattstack")!.state, tip: w.git("rev-parse", "HEAD").trim(), live });
      expect(r.outcomes.org?.kind).toBe("tampered");
      expect(r.outcomes["team:widgets"]?.kind).not.toBe("accepted");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("switching back to the data branch serves the data branch's record again", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(trustRecordBranchOf("acme", w.home)).toBe("trial-1");
      await useBranch(w.p, "acme", "mattstack", opts);
      expect(trustRecordBranchOf("acme", w.home)).toBe("mattstack");
      expect(loadTrustRecord("acme", "mattstack")?.state.scopes.org?.commit).toBe(signedAt);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);
  async function refusedBeforeOrigin(w: ReturnType<typeof dataBranchWorld>, opts: Parameters<typeof useBranch>[3], next: string | undefined, code = "trial-branch-unsigned") {
    const err = await useBranch(w.p, "acme", "trial-1", opts).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserActionableError);
    expect([(err as UserActionableError).code, (err as UserActionableError).next]).toEqual([code, next]);
    expect(w.atOrigin("branch", "--list", "trial-1").trim()).toBe("");
    expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
  }

  test("a Mac with no record for the data branch reads no served roles, so it is refused as a non-admin before anything is made on origin", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      rmSync(trustRecordPath("acme", "mattstack"), { force: true });
      await refusedBeforeOrigin(w, opts, undefined, "trial-branch-admin-only");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a Mac with no signing key is refused before anything is made on origin", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      await refusedBeforeOrigin(w, { ...opts, signing: { ...opts.signing, signer: async () => null } }, "rt team keys register");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a key the org's key directory does not list is refused before anything is made on origin", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      const stranger = await fileSigner("dev1", await makeKey(keyDir, "dev1-other"));
      await refusedBeforeOrigin(w, { ...opts, signing: { ...opts.signing, signer: async () => stranger } }, "rt team keys register");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a trial made but never signed for its own name is checked before the switch, then signed when it is used again", async () => {
    const { w, git, live, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const stranger = await fileSigner("dev1", await makeKey(keyDir, "dev1-other"));
      const held = await useBranch(w.p, "acme", "trial-1", { ...opts, signing: { ...opts.signing, signer: async () => stranger } }).catch((e: unknown) => e);
      expect((held as UserActionableError).next).toBe("rt team keys register");
      expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
      expect(readTeamLocal(w.p, "acme").trialBranch).toBeUndefined();
      await useBranch(w.p, "acme", "trial-1", opts);
      const head = w.git("rev-parse", "HEAD").trim();
      expect(w.git("rev-parse", "HEAD~1").trim()).toBe(signedAt);
      expect(parseManifest(w.git("show", `HEAD:${manifestPath("org")}`))!.body.branch).toBe("trial-1");
      const record = loadTrustRecord("acme", "trial-1")!;
      expect(record.state.start).toBe(head);
      const r = await walk({ git, identity, branch: "trial-1", state: record.state, tip: head, live });
      expect(Object.values(r.outcomes).map((o) => o!.kind)).toEqual(["accepted", "accepted"]);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(head);
      await useBranch(w.p, "acme", "mattstack", opts);
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(w.git("rev-parse", "HEAD").trim()).toBe(head);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a trial whose signed commit cannot be published leaves this Mac where it was, and the next use signs it", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const hook = join(w.atOrigin("rev-parse", "--absolute-git-dir").trim(), "hooks", "pre-receive");
      writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const err = await useBranch(w.p, "acme", "trial-1", opts).catch((e: unknown) => e);
      expect([(err as UserActionableError).code, (err as UserActionableError).next]).toEqual(["trial-branch-failed", "rt team branch use trial-1"]);
      expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
      expect(w.git("rev-parse", "trial-1").trim()).toBe(signedAt);
      expect(readTeamLocal(w.p, "acme").trialBranch).toBeUndefined();
      expect(loadTrustRecord("acme", "trial-1")).toBeNull();
      rmSync(hook);
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(parseManifest(w.git("show", `HEAD:${manifestPath("org")}`))!.body.branch).toBe("trial-1");
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(w.git("rev-parse", "HEAD").trim());
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("an unsigned change pushed to the data branch is never signed into a new trial: refused before anything is made on origin", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"FORGED"}');
      w.git("commit", "-aq", "-m", "an edit nobody signed");
      w.git("push", "-q", "origin", "mattstack");
      w.git("reset", "-q", "--hard", signedAt);
      await refusedBeforeOrigin(w, opts, "rt team pull");
      expect(loadTrustRecord("acme", "trial-1")).toBeNull();
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a trial made earlier whose files differ from what this Mac accepted is never signed for its own name", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      w.git("checkout", "-q", "-b", "side");
      writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"FORGED"}');
      w.git("commit", "-aq", "-m", "an edit nobody signed");
      w.git("push", "-q", "origin", "side:refs/heads/trial-1");
      const pushed = w.atOrigin("rev-parse", "refs/heads/trial-1").trim();
      w.git("checkout", "-q", "mattstack");
      w.git("branch", "-q", "-D", "side");
      const err = await useBranch(w.p, "acme", "trial-1", opts).catch((e: unknown) => e);
      expect((err as UserActionableError).code).toBe("trial-branch-unsigned");
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(pushed);
      expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("mattstack");
      expect(w.git("rev-parse", "HEAD").trim()).toBe(signedAt);
      expect(loadTrustRecord("acme", "trial-1")).toBeNull();
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a trial's record is written before its signed commit is pushed, so origin never holds a trial this Mac has no record of", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const hook = join(w.atOrigin("rev-parse", "--absolute-git-dir").trim(), "hooks", "pre-receive");
      // Origin takes the signed commit only once the trial's record starts at it.
      writeFileSync(hook, `#!/bin/sh\nread old new ref\ngrep -q "\\"start\\": \\"$new\\"" '${trustRecordPath("acme", "trial-1")}' || exit 1\n`, { mode: 0o755 });
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(w.git("rev-parse", "HEAD").trim());
      expect(loadTrustRecord("acme", "trial-1")?.state.start).toBe(w.git("rev-parse", "HEAD").trim());
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a trial push that reports an error but landed on origin keeps the trial and its record", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      w.p.exec = async (argv, o) => {
        const r = await exec(argv, o);
        return argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1")) ? { code: 1, stdout: "", stderr: "the connection dropped after the push" } : r;
      };
      await useBranch(w.p, "acme", "trial-1", opts);
      const head = w.git("rev-parse", "HEAD").trim();
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(head);
      expect(loadTrustRecord("acme", "trial-1")?.state.start).toBe(head);
      expect(w.git("symbolic-ref", "--short", "HEAD").trim()).toBe("trial-1");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a new trial never overwrites a branch another admin made under the same name meanwhile", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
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
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toMatchObject({ code: "trial-branch-failed" });
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(theirs);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a trial that stopped after its record and before its push is published by the next use, never re-signed", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      let snapshot: { commit: string; record: string } | null = null;
      w.p.exec = async (argv, o) => {
        if (snapshot === null && argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          snapshot = { commit: w.git("rev-parse", "HEAD").trim(), record: readFileSync(trustRecordPath("acme", "trial-1"), "utf8") };
          throw new Error("the process stopped here");
        }
        return exec(argv, o);
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow("the process stopped here");
      // What a stop leaves: the signed commit on the local trial branch and the trial's record naming it.
      const { commit, record } = snapshot!;
      w.git("checkout", "-q", "-B", "trial-1", commit);
      writeFileSync(trustRecordPath("acme", "trial-1"), record);
      w.p.exec = exec;
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(commit);
      expect(w.git("rev-parse", "HEAD").trim()).toBe(commit);
      expect(loadTrustRecord("acme", "trial-1")?.state.start).toBe(commit);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a stopped trial with commits made on top keeps its record, and the next use publishes the signed commit alone", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      let snapshot: { commit: string; record: string } | null = null;
      w.p.exec = async (argv, o) => {
        if (snapshot === null && argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          snapshot = { commit: w.git("rev-parse", "HEAD").trim(), record: readFileSync(trustRecordPath("acme", "trial-1"), "utf8") };
          throw new Error("the process stopped here");
        }
        return exec(argv, o);
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow("the process stopped here");
      const { commit, record } = snapshot!;
      w.git("checkout", "-q", "-B", "trial-1", commit);
      writeFileSync(trustRecordPath("acme", "trial-1"), record);
      w.git("commit", "-q", "--allow-empty", "-m", "made on top");
      const onTop = w.git("rev-parse", "HEAD").trim();
      w.p.exec = exec;
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(commit);
      expect(w.git("rev-parse", "HEAD").trim()).toBe(onTop);
      expect(loadTrustRecord("acme", "trial-1")?.state.start).toBe(commit);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a stopped trial whose branch was rewritten on origin forgets its record, so the next use signs what origin holds", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      let snapshot: { commit: string; record: string } | null = null;
      w.p.exec = async (argv, o) => {
        if (snapshot === null && argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          snapshot = { commit: w.git("rev-parse", "HEAD").trim(), record: readFileSync(trustRecordPath("acme", "trial-1"), "utf8") };
          throw new Error("the process stopped here");
        }
        return exec(argv, o);
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow("the process stopped here");
      const { commit, record } = snapshot!;
      w.git("checkout", "-q", "-B", "trial-1", commit);
      writeFileSync(trustRecordPath("acme", "trial-1"), record);
      // Someone rewrote the trial on origin: a sibling of the stopped commit, which never builds on it.
      const rewritten = w.git("commit-tree", `${signedAt}^{tree}`, "-p", signedAt, "-m", "rewritten").trim();
      w.git("push", "-q", "-f", "origin", `${rewritten}:refs/heads/trial-1`);
      w.p.exec = exec;
      const first = await useBranch(w.p, "acme", "trial-1", opts).catch((e: unknown) => e);
      // Never the stale start again: its record is gone, so a later use is not refused the same way every time.
      expect(loadTrustRecord("acme", "trial-1")?.state.start).not.toBe(commit);
      const again = await useBranch(w.p, "acme", "trial-1", opts).catch((e: unknown) => e);
      expect([first, again].some((r) => !(r instanceof Error))).toBe(true);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).not.toBe(commit);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a published trial later rewritten on origin keeps its record, and the next use says so rather than signing over it", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      await useBranch(w.p, "acme", "trial-1", opts);
      const published = w.git("rev-parse", "HEAD").trim();
      await useBranch(w.p, "acme", "mattstack", opts);
      const rewritten = w.git("commit-tree", `${signedAt}^{tree}`, "-p", signedAt, "-m", "rewritten").trim();
      w.git("push", "-q", "-f", "origin", `${rewritten}:refs/heads/trial-1`);
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toMatchObject({ code: "trial-branch-rewritten" });
      expect(loadTrustRecord("acme", "trial-1")?.state.start).toBe(published);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(rewritten);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a trial push whose outcome rt cannot read keeps the signed trial, and the next use publishes it", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      let pushed = false;
      w.p.exec = async (argv, o) => {
        if (argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          pushed = true;
          return { code: 1, stdout: "", stderr: "the connection dropped" };
        }
        if (pushed && argv.includes("fetch")) return { code: 1, stdout: "", stderr: "origin is unreachable" };
        return exec(argv, o);
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow(/could not tell whether/);
      const commit = w.git("rev-parse", "trial-1").trim();
      expect(loadTrustRecord("acme", "trial-1")?.state.start).toBe(commit);
      w.p.exec = exec;
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(commit);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("an edit saved while a trial push is pending stays when origin refuses it and rt takes the trial back", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      w.p.exec = async (argv, o) => {
        if (argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"saved while the push was pending"}');
          return { code: 1, stdout: "", stderr: "origin refused" };
        }
        return exec(argv, o);
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow(/could not publish the trial-1 trial it signed/);
      expect(readFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), "utf8")).toBe('{"board.title":"saved while the push was pending"}');
      expect(w.git("rev-parse", "HEAD").trim()).toBe(signedAt);
      expect(w.atOrigin("rev-parse", "refs/heads/trial-1").trim()).toBe(signedAt);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("an edit to a manifest the trial wrote, saved while its push is pending, keeps the trial in place", async () => {
    const { w, opts, signedAt, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      const manifest = join(w.root, manifestPath("team:widgets"));
      w.p.exec = async (argv, o) => {
        if (argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          writeFileSync(manifest, "{}\n");
          return { code: 1, stdout: "", stderr: "origin refused" };
        }
        return exec(argv, o);
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow(/left the trial in place/);
      expect(readFileSync(manifest, "utf8")).toBe("{}\n");
      expect(w.git("rev-parse", "HEAD").trim()).not.toBe(signedAt);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a trial whose push landed before the run stopped loses its push-pending note on the next use", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      w.git("push", "-q", "origin", "mattstack:refs/heads/trial-1");
      const exec = w.p.exec;
      let stopped = false;
      w.p.exec = async (argv, o) => {
        const r = await exec(argv, o);
        if (!stopped && argv.includes("push") && argv.some((a) => a.endsWith(":refs/heads/trial-1"))) {
          stopped = true;
          throw new Error("the process stopped here");
        }
        return r;
      };
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toThrow("the process stopped here");
      w.p.exec = exec;
      expect(existsSync(join(trustBranchDir("acme", "trial-1"), "push-pending"))).toBe(true);
      w.git("fetch", "-q", "origin", "+refs/heads/trial-1:refs/remotes/origin/trial-1");
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(existsSync(join(trustBranchDir("acme", "trial-1"), "push-pending"))).toBe(false);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a data branch tip rt cannot read refuses a new trial before any push", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      const exec = w.p.exec;
      w.p.exec = async (argv, o) => (argv.includes("rev-parse") && argv.some((a) => a.startsWith("refs/remotes/origin/mattstack^")) ? { code: 128, stdout: "", stderr: "fatal: not a valid object name" } : exec(argv, o));
      await expect(useBranch(w.p, "acme", "trial-1", opts)).rejects.toMatchObject({ code: "trial-branch-failed" });
      expect(w.atOrigin("branch", "--list", "trial-1").trim()).toBe("");
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a trial leaves the org's bootstrap marker as it was", async () => {
    const { w, opts, keyDir } = await signedDataBranch();
    try {
      const before = readFileSync(bootstrappedPath("acme"), "utf8");
      await useBranch(w.p, "acme", "trial-1", opts);
      expect(readFileSync(bootstrappedPath("acme"), "utf8")).toBe(before);
    } finally {
      rmSync(keyDir, { recursive: true, force: true });
    }
  }, 60_000);
});
