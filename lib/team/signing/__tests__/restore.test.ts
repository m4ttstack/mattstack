import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { checkedPull } from "../checked-pull.ts";
import { commitSigned } from "../commit-signed.ts";
import { manifestHash } from "../manifest.ts";
import { manifestsIn, restoreRewound } from "../restore.ts";
import { loadTrustRecord, type TrustRecord } from "../trust-store.ts";
import type { ScopeId } from "../types.ts";
import { walk } from "../walk.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, linkAt, walkToHead } from "./records.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

const ORG_STORE = "mattstack/org/settings.org.jsonc";
const TIP = "refs/remotes/origin/main";

function orgSetting(value: unknown): (root: string) => void {
  return (root) => {
    const store = JSON.parse(readFileSync(join(root, ORG_STORE), "utf8")) as Record<string, unknown>;
    writeFileSync(join(root, ORG_STORE), `${JSON.stringify({ ...store, "rt.example": value }, null, 2)}\n`);
  };
}

/** L1 (widgets, by dev2) and L2 (org, by dev1) accepted and pushed, then origin force-pushed back to the conversion. */
async function rewound() {
  const w = await chainWorld();
  const l1 = await w.change({ scope: "team:widgets", edit: setTitle("l1"), signer: "dev2" });
  const l2 = await w.change({ scope: "org", edit: orgSetting("l2"), signer: "dev1" });
  const record = await walkToHead(w);
  w.git_("push", "-q", "origin", "main");
  w.git_("push", "-q", "-f", "origin", `${w.conversion}:main`);
  w.git_("fetch", "-q", "origin");
  return { w, l1, l2, record, tip: () => w.git_("rev-parse", TIP).trim() };
}

const restore = (w: ChainWorld, record: TrustRecord, tip: string, username = "dev1") => restoreRewound({ git: w.git, p: w.p, record, tip, username });

const pull = (w: ChainWorld, signer: string | null = "dev1") =>
  checkedPull({ p: w.p, org: "acme", dir: w.root, branch: w.branch, identity: w.identity, live: w.live, signer: signer === null ? null : w.signers[signer]!, fetch: async () => void w.git_("fetch", "-q", "origin") });

async function walkedFromConversion(w: ChainWorld, tip: string) {
  return walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip, live: w.live });
}

function pushResult(w: ChainWorld, result: string): void {
  w.git_("push", "-q", "origin", `${result}:refs/heads/main`);
}

test("every manifest in a tip's history is found, one a merge hid from the path's history too", async () => {
  const w = await chainWorld();
  const base = headOf(w);
  w.git_("checkout", "-q", "-b", "side");
  const l1 = await w.change({ scope: "team:widgets", edit: setTitle("l1"), signer: "dev2" });
  w.git_("checkout", "-q", base, "--", "mattstack/teams/widgets");
  w.git_("commit", "-qm", "side: widgets as it was");
  w.git_("checkout", "-q", "main");
  writeFileSync(join(w.root, "mattstack/org/notes.md"), "main\n");
  w.git_("add", "-A");
  w.git_("commit", "-qm", "main: unrelated");
  w.git_("merge", "-q", "--no-edit", "side");
  expect((await manifestsIn(w.git, headOf(w), "team:widgets")).map((s) => s.commit)).toContain(l1.commit);
});

describe("restoreRewound", () => {
  test("a force-push that drops accepted links is restored link for link with original signatures", async () => {
    const { w, l1, l2, record, tip } = await rewound();
    const r = await restore(w, record, tip());
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    expect(r.replayed).toEqual([l1.commit, l2.commit]);
    expect(manifestHash(await w.manifest("team:widgets", r.result))).toBe(manifestHash(l1.manifest));
    expect(manifestHash(await w.manifest("org", r.result))).toBe(manifestHash(l2.manifest));
    const walked = await walkedFromConversion(w, r.result);
    expect(walked.outcomes.org?.kind).toBe("accepted");
    expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    expect(w.git_("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(headOf(w)).toBe(l2.commit);
  });

  test("the restoring Mac lands on the restored tip and its working tree matches HEAD (no reverse diff for the next commit)", async () => {
    const { w, record, tip } = await rewound();
    const r = await restore(w, record, tip());
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    pushResult(w, r.result);
    const p = await pull(w);
    // A re-play inside the same second as the originals rebuilds them byte for byte, so HEAD may already be the restored tip.
    expect(["reset", "fast-forwarded", "up-to-date"]).toContain(p.outcome);
    expect(headOf(w)).toBe(r.result);
    expect(w.git_("status", "--porcelain")).toBe("");
    const after = loadTrustRecord("acme", w.branch)!;
    expect(after.outcomes.org?.kind).toBe("accepted");
    expect(after.state.scopes.org?.commit).toBe(r.result);
  });

  test("a member Mac holding the lost commits lands on the restored tip", async () => {
    const { w, record, tip } = await rewound();
    const r = await restore(w, record, tip());
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    pushResult(w, r.result);
    const p = await pull(w, null);
    expect(p.outcome).not.toBe("held");
    expect(headOf(w)).toBe(r.result);
  });

  test("the empty commits cherry-pick --allow-empty makes read as present upstream to git cherry; if not, the fall-through rebase still lands the clone on the restored tip", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("l1"), signer: "dev2" });
    w.git_("commit", "-q", "--allow-empty", "-m", "empty");
    await w.change({ scope: "org", edit: orgSetting("l2"), signer: "dev1" });
    const record = await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    w.git_("push", "-q", "-f", "origin", `${w.conversion}:main`);
    w.git_("fetch", "-q", "origin");
    const r = await restore(w, record, w.git_("rev-parse", TIP).trim());
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    pushResult(w, r.result);
    const p = await pull(w);
    expect(p.outcome).not.toBe("held");
    expect(w.git_("rev-parse", "HEAD^{tree}").trim()).toBe(w.git_("rev-parse", `${r.result}^{tree}`).trim());
    expect((await walkedFromConversion(w, headOf(w))).outcomes.org?.kind).toBe("accepted");
  });

  test("an owner with an unpushed change during someone else's restore keeps the change and lands on the restored tip", async () => {
    const { w, l2, record, tip } = await rewound();
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "unpushed\n");
    w.git_("add", "-A");
    await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "unpushed", live: w.live });
    const r = await restore(w, record, tip());
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    pushResult(w, r.result);
    const p = await pull(w);
    // A re-play inside the same second as the originals rebuilds them byte for byte, so the restored tip is already under HEAD.
    expect(p.outcome).toBe(r.result === l2.commit ? "up-to-date" : "rebased");
    expect(w.git_("rev-parse", "HEAD^").trim()).toBe(r.result);
    expect(readFileSync(join(w.root, "mattstack/org/notes.md"), "utf8")).toBe("unpushed\n");
    expect((await walkedFromConversion(w, headOf(w))).outcomes.org?.kind).toBe("accepted");
  });

  test("a restore re-plays scopes this Mac has no role for, and they verify", async () => {
    const { w, l2, record, tip } = await rewound();
    const r = await restore(w, record, tip(), "dev2");
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    expect(r.replayed).toContain(l2.commit);
    expect((await walkedFromConversion(w, r.result)).outcomes.org?.kind).toBe("accepted");
  });

  test("a second owner with a longer chain re-plays only what is missing", async () => {
    const { w, l1, l2, record, tip } = await rewound();
    const shorter: TrustRecord = { ...record, state: { ...record.state, mark: l1.commit, scopes: { org: await linkAt(w, "org", w.conversion), "team:widgets": await linkAt(w, "team:widgets", l1.commit) } } };
    const first = await restore(w, shorter, tip());
    if (!("result" in first)) throw new Error(JSON.stringify(first));
    expect(first.replayed).toEqual([l1.commit]);
    pushResult(w, first.result);
    w.git_("fetch", "-q", "origin");
    const second = await restore(w, record, tip());
    if (!("result" in second)) throw new Error(JSON.stringify(second));
    expect(second.replayed).toEqual([l2.commit]);
    expect(w.git_("rev-list", "--count", `${first.result}..${second.result}`).trim()).toBe("1");
    const walked = await walkedFromConversion(w, second.result);
    expect(walked.outcomes.org?.kind).toBe("accepted");
    expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("a re-played link that would lose a fork stops the restore and reports it", async () => {
    const { w, l2, record } = await rewound();
    const here = headOf(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("someone else"), signer: "dev2" });
    w.git_("push", "-q", "-f", "origin", "main");
    w.git_("reset", "-q", "--hard", here);
    w.git_("fetch", "-q", "origin");
    const r = await restore(w, record, w.git_("rev-parse", TIP).trim());
    expect(r).toEqual({ stopped: { scope: "team:widgets" as ScopeId, reason: expect.stringContaining("already follows") } });
    expect(headOf(w)).toBe(l2.commit);
  });

  test("a restore that stopped is not rebuilt while the mark and the tip stand still", async () => {
    const { w, record } = await rewound();
    const here = headOf(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("someone else"), signer: "dev2" });
    w.git_("push", "-q", "-f", "origin", "main");
    w.git_("reset", "-q", "--hard", here);
    w.git_("fetch", "-q", "origin");
    const tip = w.git_("rev-parse", TIP).trim();
    let calls = 0;
    const counted = { run: (args: string[]) => (calls++, w.git.run(args)), bytes: (args: string[], stdin?: string) => (calls++, w.git.bytes(args, stdin)) };
    const first = await restoreRewound({ git: counted, p: w.p, record, tip, username: "dev1" });
    const firstCalls = calls;
    calls = 0;
    const second = await restoreRewound({ git: counted, p: w.p, record, tip, username: "dev1" });
    expect(second).toEqual(first);
    expect(calls).toBeLessThan(firstCalls / 2);
  });

  test("restore never runs on a member's Mac", async () => {
    const { w, record, tip } = await rewound();
    const r = await restore(w, record, tip(), "dev3");
    expect("skipped" in r).toBe(true);
  });

  test("a rewrite that also hand-edited a re-played scope is set back before the re-play", async () => {
    const { w, l1, l2, record } = await rewound();
    const here = headOf(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.tamper(setTitle("forged in the rewrite"));
    w.git_("push", "-q", "-f", "origin", "main");
    w.git_("reset", "-q", "--hard", here);
    w.git_("fetch", "-q", "origin");
    const tip = w.git_("rev-parse", TIP).trim();
    const r = await restore(w, record, tip);
    if (!("result" in r)) throw new Error(JSON.stringify(r));
    expect(r.replayed).toEqual([l1.commit, l2.commit]);
    expect(w.git_("log", "--format=%s", "--reverse", `${tip}..${r.result}`).trim().split("\n")[0]).toContain("restore the widgets team");
    expect(w.git_("show", `${r.result}:mattstack/teams/widgets/settings.team.jsonc`)).toContain("l1");
    const walked = await walkedFromConversion(w, r.result);
    expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    expect(walked.outcomes.org?.kind).toBe("accepted");
  });
});

