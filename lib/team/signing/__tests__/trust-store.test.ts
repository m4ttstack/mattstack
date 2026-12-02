import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { trustCopyDir, trustOrgDir, trustRecordPath } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { manifestHash, manifestPath } from "../manifest.ts";
import { applyWalk, loadTrustRecord, recordLocalSign, releaseTrustLock, saveTrustRecord, StaleWalkError, withTrustLock, writeScopeCopy, type TrustRecord } from "../trust-store.ts";
import type { AcceptedLink, ScopeId, TrustState } from "../types.ts";
import { walk } from "../walk.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();
const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";

async function link(w: ChainWorld, scope: ScopeId, commit: string): Promise<AcceptedLink> {
  const m = await w.manifest(scope, commit);
  return { manifestHash: manifestHash(m), seq: m.body.seq, commit };
}

async function initialState(w: ChainWorld): Promise<TrustState> {
  return { start: w.conversion, mark: w.conversion, foreign: [], scopes: { org: await link(w, "org", w.conversion), "team:widgets": await link(w, "team:widgets", w.conversion) }, anchored: {} };
}

async function freshRecord(w: ChainWorld, o: { branch?: string; state?: TrustState } = {}): Promise<TrustRecord> {
  return { v: 1, org: "acme", branch: o.branch ?? w.branch, identity: w.identity, state: o.state ?? (await initialState(w)), local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: new Date(0).toISOString() };
}

async function walkAndApply(w: ChainWorld, record: TrustRecord, o: { tip?: string; head?: string } = {}): Promise<TrustRecord> {
  const tip = o.tip ?? head(w);
  const result = await walk({ git: w.git, identity: w.identity, branch: record.branch, state: record.state, tip, live: w.live, choices: record.choices });
  return applyWalk({ git: w.git, record, result, tip, head: o.head ?? tip });
}

const titleIn = (dir: string) => JSON.parse(readFileSync(join(dir, TEAM_STORE), "utf8"))["board.title"];

describe("trust record", () => {
  test("save then load round-trips", async () => {
    const w = await chainWorld();
    const record = await freshRecord(w);
    record.serve = { org: { mode: "tree", head: w.conversion }, "team:widgets": { mode: "held" } };
    saveTrustRecord(record);
    expect(loadTrustRecord("acme", "main")).toEqual(record);
    expect(loadTrustRecord("acme", "other")).toBeNull();
  });

  test("a write the filesystem accepts only part of is finished before the record is published", async () => {
    const w = await chainWorld();
    const record = await freshRecord(w);
    const fs = await import("fs");
    const write = fs.writeSync;
    const spy = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string | Uint8Array, offset?: number, length?: number) => {
      const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const from = typeof offset === "number" ? offset : 0;
      const len = typeof length === "number" ? length : bytes.length - from;
      return write(fd, bytes.subarray(from, from + Math.max(1, Math.floor(len / 2))));
    }) as typeof fs.writeSync);
    try {
      saveTrustRecord(record);
    } finally {
      spy.mockRestore();
    }
    expect(loadTrustRecord("acme", "main")).toEqual(record);
  });

  test("an unparseable record throws rather than reading as absent", async () => {
    await chainWorld();
    mkdirSync(dirname(trustRecordPath("acme", "main")), { recursive: true });
    writeFileSync(trustRecordPath("acme", "main"), "{ not json");
    expect(() => loadTrustRecord("acme", "main")).toThrow();
    writeFileSync(trustRecordPath("acme", "main"), JSON.stringify({ v: 2 }));
    expect(() => loadTrustRecord("acme", "main")).toThrow();
  });

  test("applyWalk writes a copy for a newly accepted scope and grants tree for that HEAD only", async () => {
    const w = await chainWorld();
    const record = await freshRecord(w);
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    const next = await link(w, "team:widgets", tip);

    const atTip = await walkAndApply(w, record, { tip, head: tip });
    expect(atTip.state.scopes["team:widgets"]).toEqual(next);
    expect(atTip.serve["team:widgets"]).toEqual({ mode: "tree", head: tip });
    expect(atTip.serve.org).toEqual({ mode: "tree", head: tip });
    expect(titleIn(trustCopyDir("acme", "main", "team:widgets", next.manifestHash))).toBe("next");
    expect(existsSync(join(trustCopyDir("acme", "main", "team:widgets", next.manifestHash), manifestPath("team:widgets")))).toBe(true);
    expect(loadTrustRecord("acme", "main")).toEqual(atTip);

    rmSync(trustRecordPath("acme", "main"));
    const elsewhere = await walkAndApply(w, await freshRecord(w), { tip, head: w.conversion });
    expect(elsewhere.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: next.manifestHash });
  });

  test("copies and the trust folder are this user's alone: folders 0700, files 0600", async () => {
    const w = await chainWorld();
    const hash = (await link(w, "team:widgets", w.conversion)).manifestHash;
    saveTrustRecord(await freshRecord(w));
    await writeScopeCopy(w.git, "acme", "main", "team:widgets", w.conversion, hash);
    const dir = trustCopyDir("acme", "main", "team:widgets", hash);
    const { statSync } = await import("fs");
    expect(statSync(trustOrgDir("acme")).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(dir)).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, TEAM_STORE)).mode & 0o777).toBe(0o600);
  });

  test("a copy whose folder sync failed after the rename is synced on the next write before any record names it", async () => {
    const w = await chainWorld();
    const hash = (await link(w, "team:widgets", w.conversion)).manifestHash;
    const parent = dirname(trustCopyDir("acme", "main", "team:widgets", hash));
    const fs = await import("fs");
    const open = fs.openSync;
    let failNext = true;
    const synced: string[] = [];
    const spy = spyOn(fs, "openSync").mockImplementation(((path: string, flags: string, mode?: number) => {
      if (String(path) === parent && flags === "r") {
        if (failNext) {
          failNext = false;
          throw new Error("EIO: the folder could not be synced");
        }
        synced.push(String(path));
      }
      return open(path, flags, mode);
    }) as typeof fs.openSync);
    try {
      await expect(writeScopeCopy(w.git, "acme", "main", "team:widgets", w.conversion, hash)).rejects.toThrow("EIO");
      expect(existsSync(trustCopyDir("acme", "main", "team:widgets", hash))).toBe(true);
      await writeScopeCopy(w.git, "acme", "main", "team:widgets", w.conversion, hash);
    } finally {
      spy.mockRestore();
    }
    expect(synced).toEqual([parent]);
  });

  test("a tampered tip serves the copy of the last accepted link", async () => {
    const w = await chainWorld();
    const before = await link(w, "team:widgets", w.conversion);
    const tip = await w.tamper(setTitle("forged"));
    const after = await walkAndApply(w, await freshRecord(w), { tip, head: tip });
    expect(after.outcomes["team:widgets"]?.kind).toBe("tampered");
    expect(after.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: before.manifestHash });
    expect(titleIn(trustCopyDir("acme", "main", "team:widgets", before.manifestHash))).toBe("widgets");
  });

  test("a scope never accepted is held", async () => {
    const w = await chainWorld();
    const state = await initialState(w);
    delete state.scopes["team:widgets"];
    const record = await freshRecord(w, { state });
    const after = await applyWalk({ git: w.git, record, result: { outcomes: { org: { kind: "accepted", link: state.scopes.org! }, "team:widgets": { kind: "waiting", at: null } }, state }, tip: head(w), head: head(w) });
    expect(after.serve["team:widgets"]).toEqual({ mode: "held" });
    expect(after.serve.org).toEqual({ mode: "tree", head: head(w) });
  });

  test("a team the walk no longer names (deleted from the org) drops out of serve instead of staying held", async () => {
    const w = await chainWorld();
    const state = await initialState(w);
    delete state.scopes["team:widgets"];
    const record = await freshRecord(w, { state });
    record.serve = { org: { mode: "tree", head: head(w) }, "team:widgets": { mode: "held" } };
    saveTrustRecord(record);
    const after = await applyWalk({ git: w.git, record, result: { outcomes: { org: { kind: "accepted", link: state.scopes.org! } }, state }, tip: head(w), head: head(w) });
    expect(Object.keys(after.serve)).toEqual(["org"]);
  });

  test("a local sign is served from the tree at the new HEAD and kept until the remote has it", async () => {
    const w = await chainWorld();
    const remoteTip = head(w);
    let record = await walkAndApply(w, await freshRecord(w));
    const { commit, manifest } = await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    record = await recordLocalSign({ git: w.git, record, scope: "team:widgets", manifest, commit, head: commit });
    const mine = { manifestHash: manifestHash(manifest), seq: manifest.body.seq, commit };
    expect(record.local["team:widgets"]).toEqual(mine);
    expect(record.serve["team:widgets"]).toEqual({ mode: "tree", head: commit });
    expect(titleIn(trustCopyDir("acme", "main", "team:widgets", mine.manifestHash))).toBe("mine");
    expect(loadTrustRecord("acme", "main")).toEqual(record);

    record = await walkAndApply(w, record, { tip: remoteTip, head: commit });
    expect(record.local["team:widgets"]).toEqual(mine);
    expect(record.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: mine.manifestHash });

    record = await walkAndApply(w, record, { tip: commit, head: commit });
    expect(record.local["team:widgets"]).toBeUndefined();
    expect(record.state.scopes["team:widgets"]).toEqual(mine);
    expect(record.serve["team:widgets"]).toEqual({ mode: "tree", head: commit });
  });

  test("branch names with a slash get their own folder", async () => {
    const w = await chainWorld();
    expect(trustRecordPath("acme", "a/org")).toBe(join(trustOrgDir("acme"), "a%2Forg.json"));
    const hash = (await link(w, "org", w.conversion)).manifestHash;
    expect(dirname(dirname(dirname(trustCopyDir("acme", "a/org", "org", hash))))).toBe(join(trustOrgDir("acme"), "copies"));
    saveTrustRecord(await freshRecord(w, { branch: "a" }));
    saveTrustRecord(await freshRecord(w, { branch: "a/org" }));
    await writeScopeCopy(w.git, "acme", "a/org", "org", w.conversion, hash);
    expect(loadTrustRecord("acme", "a")?.branch).toBe("a");
    expect(loadTrustRecord("acme", "a/org")?.branch).toBe("a/org");
    expect(readdirSync(trustOrgDir("acme")).sort()).toEqual(["a%2Forg.json", "a.json", "copies"]);
    expect(readdirSync(join(trustOrgDir("acme"), "copies"))).toEqual(["a%2Forg"]);
  });

  test("no branch's copies folder can take the name of a record, a lock or a marker file", async () => {
    const { bootstrappedPath, markerScanPath, preBumpHeadPath, trustBranchDir, trustLockPath } = await import("../../../../packages/rt-client/src/settings/trust-paths.ts");
    const taken = [trustRecordPath("acme", "release"), trustLockPath("acme", "release"), bootstrappedPath("acme"), markerScanPath("acme"), preBumpHeadPath("acme")];
    for (const branch of ["release.json", "release.json.lock", "bootstrapped", "marker-scan", "pre-bump-head"]) expect(taken).not.toContain(trustBranchDir("acme", branch));
  });

  test("a crash after copies but before the record keeps the old record and old copies in force", async () => {
    const w = await chainWorld();
    const old = await walkAndApply(w, await freshRecord(w));
    const oldHash = old.state.scopes["team:widgets"]!.manifestHash;
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    const result = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: old.state, tip, live: w.live });
    // The record's own rename fails, as a full disk would: the copies are already written, and the lock was taken.
    const fs = await import("fs");
    const rename = fs.renameSync;
    const spy = spyOn(fs, "renameSync").mockImplementation(((from: string, to: string) => {
      if (String(to) === trustRecordPath("acme", "main")) throw new Error("no space left on device");
      return rename(from, to);
    }) as typeof fs.renameSync);
    try {
      await expect(applyWalk({ git: w.git, record: old, result, tip, head: tip })).rejects.toThrow("no space left on device");
    } finally {
      spy.mockRestore();
    }
    expect(loadTrustRecord("acme", "main")).toEqual(old);
    expect(titleIn(trustCopyDir("acme", "main", "team:widgets", oldHash))).toBe("widgets");
    // The new copy was written before the save failed, and was not pruned.
    expect(titleIn(trustCopyDir("acme", "main", "team:widgets", result.state.scopes["team:widgets"]!.manifestHash))).toBe("next");
  });

  test("prune leaves another writer's fresh staging folder and removes a stale one", async () => {
    const w = await chainWorld();
    const record = await walkAndApply(w, await freshRecord(w));
    const scopeDir = dirname(trustCopyDir("acme", "main", "org", record.state.scopes.org!.manifestHash));
    const fresh = join(scopeDir, `${"9".repeat(64)}.tmp-1-abc`);
    const stale = join(scopeDir, `${"8".repeat(64)}.tmp-2-def`);
    mkdirSync(fresh, { recursive: true });
    mkdirSync(stale, { recursive: true });
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(stale, hourAgo, hourAgo);
    await walkAndApply(w, record);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });

  test("a local link another writer recorded during a walk is kept", async () => {
    const w = await chainWorld();
    const remoteTip = head(w);
    const before = await walkAndApply(w, await freshRecord(w));
    const { commit, manifest } = await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    await recordLocalSign({ git: w.git, record: before, scope: "team:widgets", manifest, commit, head: commit });
    // A walk that started from the record as it was before the local sign.
    const after = await walkAndApply(w, before, { tip: remoteTip, head: commit });
    expect(after.local["team:widgets"]?.manifestHash).toBe(manifestHash(manifest));
    expect(after.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: manifestHash(manifest) });
  });

  test("a copy a reader already resolved stays whole through the next walk and goes only on the one after", async () => {
    const w = await chainWorld();
    const first = await walkAndApply(w, await freshRecord(w));
    const resolved = trustCopyDir("acme", "main", "team:widgets", first.state.scopes["team:widgets"]!.manifestHash);
    const tip1 = (await w.change({ scope: "team:widgets", edit: setTitle("one"), signer: "dev2" })).commit;
    const second = await walkAndApply(w, first, { tip: tip1, head: w.conversion });
    expect(second.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: second.state.scopes["team:widgets"]!.manifestHash });
    expect(titleIn(resolved)).toBe("widgets");
    const tip2 = (await w.change({ scope: "team:widgets", edit: setTitle("two"), signer: "dev2" })).commit;
    await walkAndApply(w, second, { tip: tip2, head: w.conversion });
    expect(existsSync(resolved)).toBe(false);
  });

  test("a copy another writer's prune removed while this walk waited for the lock is written again before the save", async () => {
    const w = await chainWorld();
    const first = await walkAndApply(w, await freshRecord(w));
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    const result = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: first.state, tip, live: w.live });
    const copy = trustCopyDir("acme", "main", "team:widgets", result.state.scopes["team:widgets"]!.manifestHash);
    const lock = `${trustRecordPath("acme", "main")}.lock`;
    mkdirSync(lock);
    const pending = applyWalk({ git: w.git, record: first, result, tip, head: tip });
    for (let i = 0; i < 100 && !existsSync(copy); i++) await Bun.sleep(20);
    rmSync(copy, { recursive: true });
    rmSync(lock, { recursive: true });
    const saved = await pending;
    expect(saved.serve["team:widgets"]).toEqual({ mode: "tree", head: tip });
    expect(titleIn(copy)).toBe("next");
  });

  test("a lock that cannot be taken over is refused and the write never runs", async () => {
    const w = await chainWorld();
    saveTrustRecord(await freshRecord(w));
    mkdirSync(`${trustRecordPath("acme", "main")}.lock`);
    chmodSync(trustOrgDir("acme"), 0o555);
    let ran = false;
    try {
      await expect(withTrustLock("acme", "main", () => (ran = true), { tries: 1, waitMs: 1 })).rejects.toThrow();
    } finally {
      chmodSync(trustOrgDir("acme"), 0o755);
    }
    expect(ran).toBe(false);
  });

  test("a lock whose owner is still running is never taken over, however long the wait", async () => {
    await chainWorld();
    const lock = `${trustRecordPath("acme", "main")}.lock`;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), `${process.pid}-live`);
    let ran = false;
    await expect(withTrustLock("acme", "main", () => (ran = true), { tries: 1, waitMs: 1 })).rejects.toThrow("still running");
    expect(ran).toBe(false);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(`${process.pid}-live`);
  });

  test("a lock whose owner cannot be read is never taken over", async () => {
    await chainWorld();
    const lock = `${trustRecordPath("acme", "main")}.lock`;
    mkdirSync(join(lock, "owner"), { recursive: true });
    let ran = false;
    await expect(withTrustLock("acme", "main", () => (ran = true), { tries: 1, waitMs: 1 })).rejects.toThrow("cannot be read");
    expect(ran).toBe(false);
    expect(existsSync(join(lock, "owner"))).toBe(true);
  });

  test("a fresh lock with no owner yet (a writer between making it and naming itself) is not taken over; an old one is", async () => {
    await chainWorld();
    const lock = `${trustRecordPath("acme", "main")}.lock`;
    mkdirSync(lock, { recursive: true });
    let ran = false;
    await expect(withTrustLock("acme", "main", () => (ran = true), { tries: 1, waitMs: 1 })).rejects.toThrow();
    expect(ran).toBe(false);
    expect(existsSync(lock)).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await withTrustLock("acme", "main", () => (ran = true), { tries: 1, waitMs: 1 });
    expect(ran).toBe(true);
  });

  test("while another live process is reclaiming the lock, no second reclaim runs", async () => {
    await chainWorld();
    const lock = `${trustRecordPath("acme", "main")}.lock`;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), "old");
    mkdirSync(`${lock}.reap`);
    writeFileSync(join(`${lock}.reap`, "owner"), `${process.pid}-reaper`);
    let ran = false;
    await expect(withTrustLock("acme", "main", () => (ran = true), { tries: 1, waitMs: 1 })).rejects.toThrow();
    expect(ran).toBe(false);
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe("old");
  });

  test("a takeover is not undone by the old holder's release", async () => {
    await chainWorld();
    const lock = `${trustRecordPath("acme", "main")}.lock`;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), "old");
    await withTrustLock("acme", "main", () => {
      releaseTrustLock("acme", "main", "old");
      expect(existsSync(lock)).toBe(true);
    }, { tries: 1, waitMs: 1 });
    expect(existsSync(lock)).toBe(false);
  });

  test("a walk from a state another writer already moved past is refused and the saved record is left alone", async () => {
    const w = await chainWorld();
    const stale = await freshRecord(w);
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    const newer = await walkAndApply(w, stale, { tip, head: tip });
    const result = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: stale.state, tip: w.conversion, live: w.live });
    await expect(applyWalk({ git: w.git, record: stale, result, tip: w.conversion, head: tip })).rejects.toBeInstanceOf(StaleWalkError);
    expect(loadTrustRecord("acme", "main")).toEqual(newer);
  });

  test("fields a walk does not decide come from the saved record", async () => {
    const w = await chainWorld();
    const record = await walkAndApply(w, await freshRecord(w));
    const choice = { scope: "org" as const, kind: "merge" as const, keep: w.conversion };
    saveTrustRecord({ ...record, choices: [choice] });
    const after = await walkAndApply(w, record);
    expect(after.choices).toEqual([choice]);
  });
});
