import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { manifestHash } from "../manifest.ts";
import { revertScope, settleRejectedRevert } from "../revert.ts";
import { loadTrustRecord, type TrustRecord } from "../trust-store.ts";
import type { Manifest, ScopeId } from "../types.ts";
import { walk } from "../walk.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, linkAt, walkToHead } from "./records.ts";

setDefaultTimeout(60_000);
afterEach(() => cleanupOrgWorlds());

const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";
const title = (w: ChainWorld) => JSON.parse(readFileSync(join(w.root, TEAM_STORE), "utf8"))["board.title"];

const revert = (w: ChainWorld, record: TrustRecord, signer: string, scope: ScopeId = "team:widgets") =>
  revertScope({ git: w.git, p: w.p, org: "acme", record, scope, signer: w.signers[signer]!, identity: w.identity, branch: w.branch });

async function acceptedOnSecondMac(w: ChainWorld, scope: ScopeId) {
  const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
  return r.outcomes[scope];
}

describe("revertScope", () => {
  test("a hand edit is reverted to the last valid link and other Macs accept the revert", async () => {
    const w = await chainWorld();
    const valid = await w.manifest("team:widgets");
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    const r = await revert(w, record, "dev1");
    expect("commit" in r).toBe(true);
    const m = await w.manifest("team:widgets");
    expect(m.body.seq).toBe(valid.body.seq + 1);
    expect(m.body.prev).toBe(manifestHash(valid));
    expect(m.body.files).toEqual(valid.body.files);
    expect(title(w)).toBe("widgets");
    expect(w.git_("log", "-1", "--format=%s").trim()).toBe("revert changes to the widgets team made outside mattstack");
    expect(w.git_("status", "--porcelain")).toBe("");
    expect((await acceptedOnSecondMac(w, "team:widgets"))?.kind).toBe("accepted");
  });

  test("a stale owner Mac reverts to the newest valid link, keeping links it had not seen", async () => {
    const w = await chainWorld();
    const stale = await walkToHead(w);
    const unseen = await w.change({ scope: "team:widgets", edit: setTitle("pushed while offline"), signer: "dev2" });
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w, stale);
    const outcome = record.outcomes["team:widgets"];
    expect(outcome?.kind === "tampered" && outcome.at?.commit).toBe(unseen.commit);
    await revert(w, record, "dev1");
    const m = await w.manifest("team:widgets");
    expect(m.body.seq).toBe(unseen.manifest.body.seq + 1);
    expect(m.body.prev).toBe(manifestHash(unseen.manifest));
    expect(title(w)).toBe("pushed while offline");
    expect((await acceptedOnSecondMac(w, "team:widgets"))?.kind).toBe("accepted");
  });

  test("two owners reverting at once end with one revert link", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const tampered = await w.tamper(setTitle("forged"));
    w.git_("push", "-q", "origin", "main");
    const record = await walkToHead(w);
    const first = await revert(w, record, "dev1");
    expect("commit" in first).toBe(true);
    w.git_("push", "-q", "origin", "main");
    const firstRevert = headOf(w);
    w.git_("reset", "-q", "--hard", tampered);
    const second = await revert(w, loadTrustRecord("acme", w.branch)!, "owner1");
    if (!("commit" in second)) throw new Error(second.skipped);
    expect(() => w.git_("push", "-q", "origin", "main")).toThrow();
    const settled = await settleRejectedRevert({
      p: w.p,
      org: "acme",
      dir: w.root,
      branch: w.branch,
      identity: w.identity,
      live: w.live,
      signer: w.signers.owner1!,
      fetch: async () => void w.git_("fetch", "-q", "origin"),
      scope: "team:widgets",
      revertCommit: second.commit,
    });
    expect(settled.dropped).toBe(true);
    expect(headOf(w)).toBe(firstRevert);
    expect(w.git_("rev-list", "--count", `${tampered}..HEAD`).trim()).toBe("1");
    expect(loadTrustRecord("acme", w.branch)!.local["team:widgets"]).toBeUndefined();
  });

  test("a member's Mac never reverts, nor a team owner's for another scope", async () => {
    const w = await chainWorld();
    await w.tamper((root) => {
      setTitle("forged")(root);
    });
    const record = await walkToHead(w);
    const before = headOf(w);
    expect("skipped" in (await revert(w, record, "dev3"))).toBe(true);
    expect(headOf(w)).toBe(before);
  });

  test("unverifiable, stale-signer and cant-bridge are never reverted", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    const at = await linkAt(w, "team:widgets", w.conversion);
    const before = headOf(w);
    for (const outcome of [{ kind: "unverifiable", at }, { kind: "stale-signer", at, tip: "x" }, { kind: "cant-bridge", at, reason: "r" }] as const) {
      const r = await revert(w, { ...record, outcomes: { ...record.outcomes, "team:widgets": outcome } }, "dev1");
      expect("skipped" in r).toBe(true);
    }
    expect(headOf(w)).toBe(before);
  });

  test("a revert past a huge forged seq signs at the valid seq + 1", async () => {
    const w = await chainWorld();
    const valid = await w.manifest("team:widgets");
    const forgedPrev: Manifest = { ...valid, body: { ...valid.body, seq: 998 } };
    await w.change({ scope: "team:widgets", edit: setTitle("forged"), signer: "dev3", prev: forgedPrev });
    const record = await walkToHead(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    await revert(w, record, "dev2");
    const m = await w.manifest("team:widgets");
    expect(m.body.seq).toBe(valid.body.seq + 1);
    expect(m.body.prev).toBe(manifestHash(valid));
    expect((await acceptedOnSecondMac(w, "team:widgets"))?.kind).toBe("accepted");
  });

  test("an owner's held edit in the tampered scope survives the revert as an uncommitted change", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    const notes = "mattstack/teams/widgets/notes.md";
    await Bun.write(join(w.root, notes), "held\n");
    await revert(w, record, "dev1");
    expect(w.git_("status", "--porcelain").trim()).toBe(`?? ${notes}`);
  });

  test("an owner's put-back of a stale signer's change reverts it when the review allows it", async () => {
    const w = await chainWorld();
    const valid = await w.manifest("team:widgets");
    await w.change({ scope: "team:widgets", edit: setTitle("by a leaver"), signer: "dev2" });
    w.live.setKeyListed("dev2", "no");
    const record = await walkToHead(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("stale-signer");
    expect("skipped" in (await revert(w, record, "dev1"))).toBe(true);
    const r = await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "team:widgets", signer: w.signers.dev1!, identity: w.identity, branch: w.branch, allow: ["stale-signer"] });
    expect("commit" in r).toBe(true);
    expect(title(w)).toBe("widgets");
    const m = await w.manifest("team:widgets");
    expect(m.body.prev).toBe(manifestHash(valid));
    expect(m.body.seq).toBe(valid.body.seq + 1);
  });
});

