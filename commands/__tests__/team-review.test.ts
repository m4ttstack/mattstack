import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../lib/team/__tests__/org-world.ts";
import { chainWorld, setTitle, type ChainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { conversionState, headOf, walkToHead } from "../../lib/team/signing/__tests__/records.ts";
import { manifestHash } from "../../lib/team/signing/manifest.ts";
import { loadTrustRecord } from "../../lib/team/signing/trust-store.ts";
import { updateTeamLocal } from "../../lib/team/team-local.ts";
import { walk } from "../../lib/team/signing/walk.ts";
import * as out from "../../lib/ui/out.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { teamReview, type ReviewDeps } from "../team-review.ts";

setDefaultTimeout(90_000);
afterEach(() => {
  cleanupOrgWorlds();
  out.__test__.reset();
});

const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";
const title = (w: ChainWorld) => JSON.parse(readFileSync(join(w.root, TEAM_STORE), "utf8"))["board.title"];

/** dev2 changed widgets, then the forge stopped listing dev2's key: widgets is held as a stale signer. */
async function staleWorld(as = "dev1") {
  const w = await chainWorld();
  const valid = await w.manifest("team:widgets");
  const stale = await w.change({ scope: "team:widgets", edit: setTitle("by a leaver"), signer: "dev2" });
  w.live.setKeyListed("dev2", "no");
  const record = await walkToHead(w);
  expect(record.outcomes["team:widgets"]?.kind).toBe("stale-signer");
  if (as !== "dev1") updateTeamLocal(w.p, "acme", { forgeUsername: as });
  const printed: string[] = [];
  const deps: ReviewDeps = {
    probes: w.p,
    print: (s: string) => printed.push(s),
    isTTY: () => false,
    choose: async () => {
      throw new Error("asked with no terminal");
    },
    signing: { signer: async () => w.signers[as]!, live: async () => w.live },
  };
  return { w, valid, stale, deps, printed };
}

async function runExit(fn: () => Promise<void>): Promise<number | undefined> {
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit sentinel");
  });
  try {
    await fn();
    return undefined;
  } catch (err) {
    if (exit.mock.calls.length === 0) throw err;
    return exit.mock.calls.at(-1)?.[0] as number | undefined;
  } finally {
    exit.mockRestore();
  }
}

async function outcomesElsewhere(w: ChainWorld) {
  return (await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live })).outcomes;
}

describe("rt team review", () => {
  test("--keep re-signs the change as the reviewer, and another Mac accepts it", async () => {
    const { w, stale, deps } = await staleWorld();
    await teamReview(["widgets", "--keep", "--team", "acme"], {}, deps);
    const m = await w.manifest("team:widgets");
    expect(m.body.prev).toBe(manifestHash(stale.manifest));
    expect(m.body.seq).toBe(stale.manifest.body.seq + 1);
    expect(m.body.signer.username).toBe("dev1");
    expect(title(w)).toBe("by a leaver");
    expect((await outcomesElsewhere(w))["team:widgets"]?.kind).toBe("accepted");
  });

  test("--put-back reverts a stale signer's change end to end, and another Mac accepts the revert", async () => {
    const { w, valid, stale, deps } = await staleWorld();
    await teamReview(["widgets", "--put-back", "--team", "acme"], {}, deps);
    expect(title(w)).toBe("widgets");
    const m = await w.manifest("team:widgets");
    expect(m.body.prev).toBe(manifestHash(stale.manifest));
    expect(m.body.files).toEqual(valid.body.files);
    expect(m.body.signer.username).toBe("dev1");
    expect((await outcomesElsewhere(w))["team:widgets"]?.kind).toBe("accepted");
  });

  test("a member is refused and nothing changes", async () => {
    const { w, deps } = await staleWorld("dev3");
    const before = headOf(w);
    const io = captureOut();
    try {
      expect(await runExit(() => teamReview(["widgets", "--keep", "--team", "acme"], {}, deps))).toBe(2);
      expect(io.stderr()).toContain("dev3 cannot review the widgets team");
    } finally {
      io.restore();
    }
    expect(headOf(w)).toBe(before);
  });

  test("a member cannot read the held change either, so the console never offers them the buttons", async () => {
    const { deps, printed } = await staleWorld("dev3");
    expect(await runExit(() => teamReview(["widgets", "--json", "--team", "acme"], {}, deps))).toBe(2);
    expect(JSON.parse(printed[0]!)).toMatchObject({ error: { code: "review-not-allowed" } });
  });

  test("RT_BATCH never asks, even at a terminal", async () => {
    const { deps } = await staleWorld();
    const prior = process.env.RT_BATCH;
    process.env.RT_BATCH = "1";
    const io = captureOut();
    try {
      expect(await runExit(() => teamReview(["widgets", "--team", "acme"], {}, { ...deps, isTTY: () => true }))).toBe(2);
      expect(io.stderr()).toContain("--put-back");
    } finally {
      io.restore();
      if (prior === undefined) delete process.env.RT_BATCH;
      else process.env.RT_BATCH = prior;
    }
  });

  test("with neither flag and no terminal it refuses and names the two flags", async () => {
    const { w, deps } = await staleWorld();
    const before = headOf(w);
    const io = captureOut();
    try {
      expect(await runExit(() => teamReview(["widgets", "--team", "acme"], {}, deps))).toBe(2);
      expect(io.stderr()).toContain("--keep");
      expect(io.stderr()).toContain("--put-back");
    } finally {
      io.restore();
    }
    expect(headOf(w)).toBe(before);
  });

  test("at a terminal with neither flag it asks, and the answer decides", async () => {
    const { w, valid, deps } = await staleWorld();
    const asked: string[] = [];
    await teamReview(["widgets", "--team", "acme"], {}, { ...deps, isTTY: () => true, choose: async (q: string) => (asked.push(q), "put-back" as const) });
    expect(asked).toEqual([expect.stringContaining("keep it")]);
    expect((await w.manifest("team:widgets")).body.files).toEqual(valid.body.files);
  });

  test("at a terminal with no scope named it offers the held scopes, and the pick is reviewed", async () => {
    const { w, valid, deps } = await staleWorld();
    const offered: string[][] = [];
    await teamReview(["--put-back", "--team", "acme"], {}, { ...deps, isTTY: () => true, pickScope: async (scopes: string[]) => (offered.push(scopes), scopes[0]! as "team:widgets") });
    expect(offered).toEqual([["team:widgets"]]);
    expect((await w.manifest("team:widgets")).body.files).toEqual(valid.body.files);
  });

  test("--json alone prints the held change and leaves the scope held", async () => {
    const { w, stale, printed, deps } = await staleWorld();
    const before = headOf(w);
    await teamReview(["widgets", "--json", "--team", "acme"], {}, deps);
    const { at, contract, ...body } = JSON.parse(printed[0]!);
    expect(body).toEqual({
      scope: "team:widgets",
      signer: "dev2",
      signedAt: expect.any(String),
      files: [{ path: TEAM_STORE, change: "changed" }],
      lastAccepted: { seq: stale.manifest.body.seq - 1, commit: w.conversion },
    });
    expect(headOf(w)).toBe(before);
    expect(loadTrustRecord("acme", w.branch)!.outcomes["team:widgets"]?.kind).toBe("stale-signer");
  });

  test("keep signs the held link's own files, never an unsigned edit someone stacked on top of it", async () => {
    const { w, stale, deps, printed } = await staleWorld();
    await w.tamper(setTitle("unsigned edit"));
    await walkToHead(w);
    expect(loadTrustRecord("acme", w.branch)!.outcomes["team:widgets"]?.kind).toBe("stale-signer");
    await teamReview(["widgets", "--json", "--team", "acme"], {}, deps);
    expect(JSON.parse(printed[0]!).files).toEqual([{ path: TEAM_STORE, change: "changed" }]);
    await teamReview(["widgets", "--keep", "--team", "acme"], {}, deps);
    expect(title(w)).toBe("by a leaver");
    const m = await w.manifest("team:widgets");
    expect(m.body.prev).toBe(manifestHash(stale.manifest));
    expect(m.body.files).toEqual(stale.manifest.body.files);
    expect((await outcomesElsewhere(w))["team:widgets"]?.kind).toBe("accepted");
  });

  test("a forged link on top of the held one is never shown as its signer, and a put-back still lands everywhere", async () => {
    const { w, valid, deps, printed } = await staleWorld();
    const forger = await w.newKey("dev1");
    await w.change({ scope: "team:widgets", edit: setTitle("forged"), signer: forger });
    await walkToHead(w);
    await teamReview(["widgets", "--json", "--team", "acme"], {}, deps);
    const held = JSON.parse(printed[0]!);
    expect(held.signer).toBe("dev2");
    await teamReview(["widgets", "--put-back", "--team", "acme"], {}, deps);
    expect(title(w)).toBe("widgets");
    expect((await w.manifest("team:widgets")).body.files).toEqual(valid.body.files);
    expect((await outcomesElsewhere(w))["team:widgets"]?.kind).toBe("accepted");
  });

  for (const [first, second] of [["--keep", "--put-back"], ["--keep", "--keep"], ["--put-back", "--keep"]] as const) {
    test(`a second decision (${first} then ${second}) before the push is refused, so the chain never forks`, async () => {
      const { w, deps } = await staleWorld();
      await teamReview(["widgets", first, "--team", "acme"], {}, deps);
      const decided = headOf(w);
      const io = captureOut();
      try {
        expect(await runExit(() => teamReview(["widgets", second, "--team", "acme"], {}, deps))).toBe(2);
        expect(io.stderr()).toContain("You already decided on the change to the widgets team");
      } finally {
        io.restore();
      }
      expect(headOf(w)).toBe(decided);
      expect((await outcomesElsewhere(w))["team:widgets"]?.kind).toBe("accepted");
    });
  }

  test("signedAt dates the held link's commit, not a later commit on top", async () => {
    const { w, stale, deps, printed } = await staleWorld();
    const linkDate = w.git_("log", "-1", "--format=%cI", stale.commit).trim();
    await new Promise((r) => setTimeout(r, 1100));
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "later\n"), signer: "dev1" });
    await walkToHead(w);
    await teamReview(["widgets", "--json", "--team", "acme"], {}, deps);
    expect(JSON.parse(printed[0]!).signedAt).toBe(linkDate);
  });
});
