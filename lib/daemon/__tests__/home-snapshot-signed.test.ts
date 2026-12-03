import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import type { Logger } from "pino";
import type { Owners } from "../../home/snapshot-owners.ts";
import { openStateDb } from "../../state/db.ts";
import { cleanupOrgWorlds } from "../../team/__tests__/org-world.ts";
import { chainWorld, setTitle, type ChainWorld } from "../../team/signing/__tests__/chain-world.ts";
import { conversionState, headOf, walkToHead } from "../../team/signing/__tests__/records.ts";
import type { OrgSigning } from "../../team/signing/org-writes.ts";
import { walk } from "../../team/signing/walk.ts";
import { fakeProbes } from "../../setup/__tests__/fakes.ts";
import { teamSpecSigning } from "../team-signing.ts";
import { memoryLimiter } from "../../team/signing/notices.ts";
import { loadTrustRecord } from "../../team/signing/trust-store.ts";
import { keepScope } from "../../team/signing/revert.ts";
import { updateTeamLocal } from "../../team/team-local.ts";
import { startSnapshot, teamSnapshotSpec, type HomeSnapshotSettings, type SnapshotSpec } from "../home-snapshot.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

const SETTINGS: HomeSnapshotSettings = { enabled: true, debounceSec: 5, pushDelaySec: 3600, janitorThresholdHours: 1, janitorIntervalMin: 15 };
const NO_OWNERS: Owners = { zones: {} };
const quietLog = (): Logger => ({ info() {}, warn() {}, error() {}, debug() {}, child() { return quietLog(); } }) as unknown as Logger;

const signingAs = (w: ChainWorld, who = "dev1"): OrgSigning => ({ signer: async () => w.signers[who]!, live: async () => w.live });
/** Tests never reach the real notifier, which falls back to a desktop notification on this Mac. */
const quietNotices = () => ({ notify: () => true, limiter: memoryLimiter(), pusher: async () => null, now: () => 0 });

function engine(w: ChainWorld, wrap: (spec: SnapshotSpec) => SnapshotSpec = (s) => s, log: Logger = quietLog()) {
  const db = openStateDb(join(w.home, "state.db"), "cli");
  const spec = wrap(teamSnapshotSpec("acme", w.root, {
    ownedRoots: ["mattstack", ".claude-plugin"],
    pullIntervalSec: 3600,
    originUrl: w.remote,
    probes: w.p,
    readToken: async () => null,
    signing: signingAs(w),
    gate: async () => null,
    notices: quietNotices(),
  }));
  const handle = startSnapshot(spec, { log, broadcast: () => {}, db, readSettings: () => SETTINGS, readOwners: () => NO_OWNERS });
  return { handle, close: () => { handle.stop(); db.close(); } };
}

describe("the daemon on a signed org", () => {
  test("reverts a tampered scope on an owner's Mac and pushes the revert", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const here = headOf(w);
    await w.tamper(setTitle("forged"));
    w.git_("push", "-q", "origin", "main");
    w.git_("reset", "-q", "--hard", here);
    const { handle, close } = engine(w);
    try {
      await handle.ready;
      const pulled = await handle.pullNow();
      expect(pulled.outcome).toBe("fast-forwarded");
      expect(w.git_("log", "-1", "--format=%s").trim()).toBe("revert changes to the widgets team made outside mattstack");
      const pushed = await handle.pushNow();
      expect(pushed.pushed).toBe(true);
      const tip = w.atOrigin("rev-parse", "refs/heads/main").trim();
      expect(tip).toBe(headOf(w));
      const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip, live: w.live });
      expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    } finally {
      close();
    }
  });

  test("an auto-commit into a signed scope is signed", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    setTitle("edited in the console")(w.root);
    const { handle, close } = engine(w);
    try {
      await handle.ready;
      const r = await handle.runNow("manual");
      expect(r.committed).toBe(true);
      expect((await w.manifest("team:widgets")).body.signer.username).toBe("dev1");
      const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
      expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    } finally {
      close();
    }
  });

  test("a clone saved as conflicted on a signed org is moved only by the checked pull, never by a plain reset", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const base = headOf(w);
    // Origin: two signed changes; this Mac holds a copy of the first, so its one commit adds nothing origin lacks.
    const first = await w.change({ scope: "team:widgets", edit: setTitle("first"), signer: "dev2" });
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "second\n"), signer: "dev1" });
    w.git_("push", "-q", "origin", "main");
    w.git_("reset", "-q", "--hard", base);
    w.git_("cherry-pick", "-x", first.commit);
    expect(headOf(w)).not.toBe(first.commit);
    let pulls = 0;
    const { handle, close } = engine(w, (spec) => ({
      ...spec,
      signing: { ...spec.signing!, pull: async (branch) => (++pulls === 1 ? { outcome: "conflict", why: "CONFLICT (content)", scopesHeld: [] } : spec.signing!.pull(branch)) },
    }));
    try {
      await handle.ready;
      expect((await handle.pullNow()).outcome).toBe("conflict");
      const second = await handle.pullNow();
      expect(pulls).toBe(2);
      expect(["reset", "fast-forwarded"]).toContain(second.outcome);
      expect(headOf(w)).toBe(w.atOrigin("rev-parse", "refs/heads/main").trim());
      expect(second.scopesHeld).toBeUndefined();
      expect(handle.status().conflicted).toBeNull();
    } finally {
      close();
    }
  });

  test("a conflicted signed clone a person rebased by hand goes through the checked pull, which re-signs the hand commit", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" });
    w.git_("push", "-q", "origin", "main");
    let pulls = 0;
    const { handle, close } = engine(w, (spec) => ({
      ...spec,
      signing: { ...spec.signing!, pull: async (branch) => (++pulls === 1 ? { outcome: "conflict", why: "CONFLICT (content)", scopesHeld: [] } : spec.signing!.pull(branch)) },
    }));
    try {
      await handle.ready;
      expect((await handle.pullNow()).outcome).toBe("conflict");
      // The person settles it by hand: their edit, committed with plain git on top of origin's tip.
      writeFileSync(join(w.root, "mattstack/org/notes.md"), "settled by hand\n");
      w.git_("add", "-A");
      w.git_("commit", "-qm", "settled by hand");
      const second = await handle.pullNow();
      expect(pulls).toBe(2);
      expect(second.outcome).toBe("rebased");
      expect(handle.status().conflicted).toBeNull();
      const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
      expect(walked.outcomes.org?.kind).toBe("accepted");
    } finally {
      close();
    }
  });

  test("a scope whose served copy changes without the pull moving HEAD (a review kept on this Mac) still runs the pull hooks", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const here = headOf(w);
    await w.change({ scope: "team:widgets", edit: setTitle("by a leaver"), signer: "dev2" });
    w.live.setKeyListed("dev2", "no");
    w.git_("push", "-q", "origin", "main");
    w.git_("reset", "-q", "--hard", here);
    const hooks: string[] = [];
    const { handle, close } = engine(w, (spec) => ({ ...spec, pull: { ...spec.pull!, onPulled: async (o) => void hooks.push(o) } }));
    try {
      await handle.ready;
      expect((await handle.pullNow()).outcome).toBe("fast-forwarded");
      expect(hooks).toHaveLength(1);
      const record = loadTrustRecord("acme", w.branch)!;
      expect(record.outcomes["team:widgets"]?.kind).toBe("stale-signer");
      const kept = await keepScope({ git: w.git, p: w.p, org: "acme", record, scope: "team:widgets", signer: w.signers.dev1!, identity: w.identity, branch: w.branch });
      expect("commit" in kept).toBe(true);
      expect((await handle.pullNow()).outcome).toBe("up-to-date");
      expect(hooks).toHaveLength(2);
      expect((await handle.pullNow()).outcome).toBe("up-to-date");
      expect(hooks).toHaveLength(2);
    } finally {
      close();
    }
  });

  test("an owner's daemon restores history a force-push dropped, pushes it, and the next pull lands on it", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("l1"), signer: "dev2" });
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    w.git_("push", "-q", "-f", "origin", `${w.conversion}:main`);
    const { handle, close } = engine(w);
    try {
      await handle.ready;
      const held = await handle.pullNow();
      expect(held).toMatchObject({ outcome: "skipped", signingHeld: true });
      const restored = w.atOrigin("rev-parse", "refs/heads/main").trim();
      expect(restored).not.toBe(w.conversion);
      expect(w.atOrigin("show", `${restored}:mattstack/teams/widgets/settings.team.jsonc`)).toContain("l1");
      const landed = await handle.pullNow();
      expect(landed.signingHeld).toBeUndefined();
      expect(headOf(w)).toBe(restored);
      const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: restored, live: w.live });
      expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    } finally {
      close();
    }
  });

  test("a marker scan that fails reads as signed, so the checked pull holds instead of the plain path moving the clone", async () => {
    const sha = "a".repeat(40);
    const probes = fakeProbes({
      home: "/fake-home",
      exec: (argv) => {
        if (argv.includes("symbolic-ref")) return { code: 0, stdout: "main\n", stderr: "" };
        if (argv.includes("rev-parse")) return { code: 0, stdout: `${sha}\n`, stderr: "" };
        if (argv.includes("rev-list")) return { code: 128, stdout: "", stderr: "fatal: bad object" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    expect(await teamSpecSigning("acme", "/fake-home/.mattstack/orgs/acme", probes).active()).toBe(true);
  });

  test("while the whole pull is held, settle reverts nothing onto the history a restore is about to replace", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    const before = headOf(w);
    const settled = await teamSpecSigning("acme", w.root, w.p, signingAs(w), quietNotices()).settle(
      { outcome: "held", why: "rewound", record, scopesHeld: [{ scope: "team:widgets", kind: "tampered" }] },
      w.branch,
      async () => true,
    );
    expect(settled.committed).toBe(false);
    expect(headOf(w)).toBe(before);
  });

  test("after a check, the owner's daemon tells them what it put back, naming who pushed it, once an hour", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    w.git_("push", "-q", "origin", "main");
    w.git_("fetch", "-q", "origin");
    const record = await walkToHead(w);
    const sent: { category?: string; message: string; team?: string }[] = [];
    const notices = { notify: (e: { category?: string; message: string; team?: string }) => (sent.push(e), true), limiter: memoryLimiter(), pusher: async () => ({ name: "sam", verified: false }), now: () => 0 };
    const signing = teamSpecSigning("acme", w.root, w.p, signingAs(w), notices);
    const pulled = { outcome: "fast-forwarded" as const, record, scopesHeld: [{ scope: "team:widgets" as const, kind: "tampered" as const }] };
    await signing.settle(pulled, w.branch, async () => true);
    expect(sent).toEqual([expect.objectContaining({ category: "org_reverted", team: "acme", message: "widgets was changed outside mattstack by sam (unverified). rt put it back." })]);
    await signing.settle({ ...pulled, record: loadTrustRecord("acme", w.branch)! }, w.branch, async () => true);
    expect(sent).toHaveLength(1);
  });

  test("a tamper notice names whoever pushed the tampering commit, not whoever pushed the tip after it", async () => {
    const w = await chainWorld();
    const tampered = await w.tamper(setTitle("forged"));
    const later = await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "later\n"), signer: "dev1" });
    w.git_("push", "-q", "origin", "main");
    w.git_("fetch", "-q", "origin");
    const record = await walkToHead(w);
    const sent: { message: string }[] = [];
    const names: Record<string, string> = { [tampered]: "mallory", [later.commit]: "dev1" };
    const notices = { notify: (e: { message: string }) => (sent.push(e), true), limiter: memoryLimiter(), pusher: async (c: string) => ({ name: names[c] ?? "unknown", verified: true }), now: () => 0 };
    const signing = teamSpecSigning("acme", w.root, w.p, signingAs(w), notices);
    await signing.settle({ outcome: "fast-forwarded", record, scopesHeld: [{ scope: "team:widgets", kind: "tampered" }] }, w.branch, async () => true);
    expect(sent.map((n) => n.message)).toEqual(["widgets was changed outside mattstack by mallory. rt put it back."]);
  });

  test("after a refused pull that left the clone off origin's tip, settle reverts nothing", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const here = headOf(w);
    await w.tamper(setTitle("forged"));
    w.git_("push", "-q", "origin", "main");
    w.git_("fetch", "-q", "origin");
    const record = await walkToHead(w);
    w.git_("reset", "-q", "--hard", here);
    const signing = teamSpecSigning("acme", w.root, w.p, signingAs(w), quietNotices());
    const settled = await signing.settle({ outcome: "refused", why: "git could not fast-forward the copy", record, scopesHeld: [{ scope: "team:widgets", kind: "tampered" }] }, w.branch, async () => true);
    expect(settled.committed).toBe(false);
    expect(headOf(w)).toBe(here);
  });

  test("a member's daemon sends no notice", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    updateTeamLocal(w.p, "acme", { forgeUsername: "dev3" });
    const sent: unknown[] = [];
    const signing = teamSpecSigning("acme", w.root, w.p, { signer: async () => null, live: async () => w.live }, { notify: (e: unknown) => (sent.push(e), true), limiter: memoryLimiter(), pusher: async () => null, now: () => 0 });
    await signing.settle({ outcome: "fast-forwarded", record, scopesHeld: [{ scope: "team:widgets", kind: "tampered" }] }, w.branch, async () => true);
    expect(sent).toEqual([]);
  });

  test("an auto-commit the signing step held shows in status as waiting to push", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    writeFileSync(join(w.root, "mattstack/teams/widgets/notes.md"), "mine\n");
    const { handle, close } = engine(w, (spec) => ({ ...spec, signing: { ...spec.signing!, settle: async () => ({ committed: false, notes: [] }) } }));
    try {
      await handle.ready;
      await handle.runNow("manual");
      expect(handle.status().pushWaitsOn).toEqual(["team:widgets"]);
      // Discarded: the next round has nothing to sign, so nothing waits any more.
      rmSync(join(w.root, "mattstack/teams/widgets/notes.md"));
      await handle.runNow("manual");
      expect(handle.status().pushWaitsOn).toEqual([]);
    } finally {
      close();
    }
  });

  test("an auto-commit the signing step held is a hold, not a failed commit, and is logged once while it stands", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    writeFileSync(join(w.root, "mattstack/teams/widgets/notes.md"), "mine\n");
    const warned: string[] = [];
    const log = { ...quietLog(), warn: (...a: unknown[]) => void warned.push(String(a.at(-1))) } as unknown as Logger;
    const { handle, close } = engine(w, (spec) => ({ ...spec, signing: { ...spec.signing!, settle: async () => ({ committed: false, notes: [] }) } }), log);
    try {
      await handle.ready;
      await handle.runNow("manual");
      await handle.runNow("manual");
      expect(handle.status().lastCommitError).toBeNull();
      expect(warned.filter((m) => m.includes("rt held the commit"))).toHaveLength(1);
      expect(warned.filter((m) => m.includes("commit failed"))).toEqual([]);
    } finally {
      close();
    }
  });

  test("a notice that fails never undoes what settle did: the revert still counts and is pushed", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    const notices = { ...quietNotices(), notify: () => { throw new Error("the notifier is down"); } };
    const settled = await teamSpecSigning("acme", w.root, w.p, signingAs(w), notices).settle(
      { outcome: "fast-forwarded", record, scopesHeld: [{ scope: "team:widgets", kind: "tampered" }] },
      w.branch,
      async () => true,
    );
    expect(settled.committed).toBe(true);
    expect(settled.notes.join("\n")).toContain("could not send");
  });
});
