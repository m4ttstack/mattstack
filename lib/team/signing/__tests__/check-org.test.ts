import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { trustOrgDir } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { checkOrg } from "../check-org.ts";
import { manifestHash } from "../manifest.ts";
import { loadTrustRecord, saveTrustRecord, type TrustRecord } from "../trust-store.ts";
import type { AcceptedLink, ScopeId } from "../types.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();
const treeOf = (w: ChainWorld, c: string) => w.git_("rev-parse", `${c}^{tree}`).trim();

async function link(w: ChainWorld, scope: ScopeId, commit: string): Promise<AcceptedLink> {
  const m = await w.manifest(scope, commit);
  return { manifestHash: manifestHash(m), seq: m.body.seq, commit };
}

/** This Mac accepted the conversion: the record an anchor or the bootstrap leaves. */
async function anchored(w: ChainWorld, o: Partial<TrustRecord> = {}): Promise<TrustRecord> {
  const record: TrustRecord = {
    v: 1,
    org: "acme",
    branch: w.branch,
    identity: w.identity,
    state: { start: w.conversion, mark: w.conversion, foreign: [], scopes: { org: await link(w, "org", w.conversion), "team:widgets": await link(w, "team:widgets", w.conversion) }, anchored: {} },
    local: {},
    outcomes: {},
    serve: {},
    adopted: [],
    choices: [],
    updatedAt: new Date(0).toISOString(),
    ...o,
  };
  saveTrustRecord(record);
  return record;
}

const check = (w: ChainWorld, o: { tip?: string; head?: string } = {}) => {
  const tip = o.tip ?? head(w);
  return checkOrg({ org: "acme", branch: w.branch, identity: w.identity, git: w.git, tip, head: o.head ?? tip, live: w.live });
};

describe("checkOrg", () => {
  test("an anchored Mac moves to the tip after a valid change", async () => {
    const w = await chainWorld();
    await anchored(w);
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    const r = await check(w);
    if ("notAnchored" in r) throw new Error("expected a record");
    expect(r.record.state.scopes["team:widgets"]).toEqual(await link(w, "team:widgets", tip));
    expect(r.record.serve["team:widgets"]).toEqual({ mode: "tree", head: tip });
    expect(r.mergesDecided).toEqual([]);
    expect(loadTrustRecord("acme", w.branch)).toEqual(r.record);
  });

  test("a hand edit leaves serve on the copy and the outcome tampered", async () => {
    const w = await chainWorld();
    await anchored(w);
    const before = await link(w, "team:widgets", w.conversion);
    await w.tamper(setTitle("forged"));
    const r = await check(w);
    if ("notAnchored" in r) throw new Error("expected a record");
    expect(r.record.outcomes["team:widgets"]?.kind).toBe("tampered");
    expect(r.record.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: before.manifestHash });
  });

  test("a Mac with no record and no pre-bump HEAD cannot bootstrap, so it is not anchored and nothing is written", async () => {
    const w = await chainWorld();
    expect(await check(w)).toEqual({ notAnchored: true, why: expect.stringContaining("anchor this Mac") });
    expect(existsSync(trustOrgDir("acme"))).toBe(false);
  });

  test("an unverifiable walk keeps the old accepted link and serves it", async () => {
    const w = await chainWorld();
    await anchored(w);
    const before = await link(w, "team:widgets", w.conversion);
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    w.live.setKeyListed("dev2", "unknown");
    const r = await check(w, { tip, head: w.conversion });
    if ("notAnchored" in r) throw new Error("expected a record");
    expect(r.record.outcomes["team:widgets"]?.kind).toBe("unverifiable");
    expect(r.record.state.scopes["team:widgets"]).toEqual(before);
    expect(r.record.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: before.manifestHash });
  });

  test("a recorded choice resolves an undecided merge", async () => {
    const w = await chainWorld();
    const a = (await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = await w.tamper((root) => writeFileSync(join(root, "notes.txt"), "b"));
    await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    w.live.setWasTip(a, "unreadable");
    w.live.setWasTip(b, "unreadable");
    await anchored(w);
    const undecided = await check(w);
    if ("notAnchored" in undecided) throw new Error("expected a record");
    expect(undecided.record.outcomes["team:widgets"]?.kind).toBe("cant-bridge");
    saveTrustRecord({ ...undecided.record, state: (await anchored(w)).state, choices: [{ scope: "team:widgets", kind: "merge", keep: a }] });
    const chosen = await check(w);
    if ("notAnchored" in chosen) throw new Error("expected a record");
    expect(chosen.record.outcomes["team:widgets"]?.kind).toBe("accepted");
    expect(chosen.record.state.scopes["team:widgets"]!.seq).toBe(2);
  });

  test("a record for another org identity is refused", async () => {
    const w = await chainWorld();
    await anchored(w, { identity: { host: "github.com", path: "other/org" } });
    await expect(check(w)).rejects.toMatchObject({ code: "trust-record-identity" });
  });
});
