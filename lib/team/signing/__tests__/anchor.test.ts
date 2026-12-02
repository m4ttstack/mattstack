import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { dirname } from "path";
import { trustOrgDir, trustRecordPath } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { acceptAnchor, anchoredState, anchorFrom, inviteAnchor, isAnchor, type Anchor } from "../anchor.ts";
import { acceptJoinAnchor } from "../../join.ts";
import { checkOrg } from "../check-org.ts";
import { manifestHash } from "../manifest.ts";
import { loadTrustRecord, saveTrustRecord, type TrustRecord } from "../trust-store.ts";
import type { AcceptedLink, ScopeId } from "../types.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();

async function link(w: ChainWorld, scope: ScopeId, commit: string): Promise<AcceptedLink> {
  const m = await w.manifest(scope, commit);
  return { manifestHash: manifestHash(m), seq: m.body.seq, commit };
}

/** The issuing admin's record: accepted the conversion, then checked to the tip. */
async function adminRecord(w: ChainWorld): Promise<TrustRecord> {
  saveTrustRecord({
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
  });
  const r = await checkOrg({ org: "acme", branch: w.branch, identity: w.identity, git: w.git, tip: head(w), head: head(w), live: w.live });
  if ("notAnchored" in r) throw new Error("expected a record");
  return r.record;
}

/** This Mac forgets what it trusts, as a reinstall does. */
const forget = () => rmSync(trustRecordPath("acme", "main"));

const accept = (w: ChainWorld, anchor: Anchor, o: { knownIdentity?: Anchor["identity"] | null; discardRecord?: boolean } = {}) =>
  acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: o.knownIdentity ?? null, discardRecord: o.discardRecord ?? false });

describe("anchors", () => {
  test("anchorFrom carries every scope's last accepted link and the mark", async () => {
    const w = await chainWorld();
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" })).commit;
    const record = await adminRecord(w);
    const anchor = anchorFrom(record);
    const widgets = await link(w, "team:widgets", tip);
    expect(anchor).toEqual({
      v: 1,
      identity: w.identity,
      branch: "main",
      mark: record.state.mark,
      start: record.state.start,
      scopes: { org: { manifestHash: record.state.scopes.org!.manifestHash, seq: 1 }, "team:widgets": { manifestHash: widgets.manifestHash, seq: widgets.seq } },
    });
  });

  test("anchorFrom still works while a team scope is held", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await adminRecord(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    const anchor = anchorFrom(record);
    expect(anchor.scopes["team:widgets"]).toEqual({ manifestHash: (await link(w, "team:widgets", w.conversion)).manifestHash, seq: 1 });
  });

  test("anchorFrom refuses when the org scope was never accepted", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const { org: _org, ...rest } = record.state.scopes;
    expect(() => anchorFrom({ ...record, state: { ...record.state, scopes: rest } })).toThrow();
  });

  test("acceptAnchor accepts an anchor whose team scope was held, and holds that scope the same way", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    const record = await accept(w, anchor);
    expect(record.outcomes.org?.kind).toBe("accepted");
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    expect(record.serve["team:widgets"]?.mode).not.toBe("tree");
    expect(loadTrustRecord("acme", "main")).toEqual(record);
  });

  test("acceptAnchor on a fresh Mac walks forward to the tip", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("later"), signer: "dev2" })).commit;
    const record = await accept(w, anchor);
    expect(record.state.mark).toBe(tip);
    expect(record.state.scopes["team:widgets"]).toEqual(await link(w, "team:widgets", tip));
    expect(record.serve["team:widgets"]).toEqual({ mode: "tree", head: tip });
  });

  test("a first walk that fails leaves no unwalked record behind, so a retry walks again", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    await w.change({ scope: "team:widgets", edit: setTitle("later"), signer: "dev2" });
    const broken = { ...w.live, keyListed: async () => { throw new Error("the forge did not answer"); }, forgeKeys: async () => { throw new Error("the forge did not answer"); } };
    await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: broken as unknown as typeof w.live, knownIdentity: null, discardRecord: false })).rejects.toThrow("the forge did not answer");
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an anchored manifest that sits only on a merge's other parent is still found", async () => {
    const w = await chainWorld();
    w.git_("checkout", "-q", "-b", "side");
    const side = (await w.change({ scope: "team:widgets", edit: setTitle("side"), signer: "dev2" })).commit;
    w.git_("checkout", "-q", "main");
    await w.change({ scope: "team:widgets", edit: setTitle("main"), signer: "dev2" });
    w.git_("-c", "user.name=t", "-c", "user.email=t@e", "merge", "-q", "-s", "ours", "--no-edit", "side");
    const mark = head(w);
    const held = await link(w, "team:widgets", side);
    const anchor: Anchor = { v: 1, identity: w.identity, branch: "main", mark, scopes: { org: { manifestHash: (await link(w, "org", mark)).manifestHash, seq: (await link(w, "org", mark)).seq }, "team:widgets": { manifestHash: held.manifestHash, seq: held.seq } } };
    const state = await anchoredState(w.git, anchor);
    expect(state.anchored["team:widgets"]).toEqual({ manifestHash: held.manifestHash, seq: held.seq });
  });

  test("a record another accept saved after the first check is not overwritten without discardRecord", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const anchor = anchorFrom(record);
    forget();
    const racing = { ...w.git, run: async (args: string[]) => {
      if (args[0] === "symbolic-ref" && loadTrustRecord("acme", "main") === null) saveTrustRecord(record);
      return w.git.run(args);
    } };
    await expect(acceptAnchor({ org: "acme", anchor, git: racing as typeof w.git, live: w.live, knownIdentity: null, discardRecord: false })).rejects.toMatchObject({ code: "anchor-record-exists" });
    expect(loadTrustRecord("acme", "main")).toEqual(record);
  });

  test("a re-anchor whose first walk fails puts back the record this Mac had", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const anchor = anchorFrom(record);
    await w.change({ scope: "team:widgets", edit: setTitle("later"), signer: "dev2" });
    const broken = { ...w.live, keyListed: async () => { throw new Error("the forge did not answer"); }, forgeKeys: async () => { throw new Error("the forge did not answer"); } };
    await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: broken as unknown as typeof w.live, knownIdentity: null, discardRecord: true })).rejects.toThrow("the forge did not answer");
    expect(loadTrustRecord("acme", "main")).toEqual(record);
  });

  test("a seed whose save fails after its rename is taken back: the old record returns, or a first seed goes", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const anchor = anchorFrom(record);
    const fs = await import("fs");
    const open = fs.openSync;
    const failingOnce = () => {
      let failed = false;
      return spyOn(fs, "openSync").mockImplementation(((path: string, flags: string, mode?: number) => {
        if (!failed && flags === "r" && String(path) === trustOrgDir("acme") && loadTrustRecord("acme", "main")?.serve && Object.keys(loadTrustRecord("acme", "main")!.serve).length === 0) {
          failed = true;
          throw new Error("EIO: the folder could not be synced");
        }
        return open(path, flags, mode);
      }) as typeof fs.openSync);
    };
    let spy = failingOnce();
    try {
      await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: null, discardRecord: true })).rejects.toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    expect(loadTrustRecord("acme", "main")).toEqual(record);
    forget();
    spy = failingOnce();
    try {
      await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: null, discardRecord: false })).rejects.toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a first walk whose record fails after it is published is taken back too: the old record returns, or a first record goes", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const anchor = anchorFrom(record);
    await w.change({ scope: "team:widgets", edit: setTitle("later"), signer: "dev2" });
    const fs = await import("fs");
    const open = fs.openSync;
    const failingOnce = () => {
      let failed = false;
      return spyOn(fs, "openSync").mockImplementation(((path: string, flags: string, mode?: number) => {
        const walked = () => Object.keys(loadTrustRecord("acme", "main")?.serve ?? {}).length > 0 && loadTrustRecord("acme", "main")?.state.mark !== record.state.mark;
        if (!failed && flags === "r" && String(path) === trustOrgDir("acme") && walked()) {
          failed = true;
          throw new Error("EIO: the folder could not be synced");
        }
        return open(path, flags, mode);
      }) as typeof fs.openSync);
    };
    let spy = failingOnce();
    try {
      await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: null, discardRecord: true })).rejects.toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    expect(loadTrustRecord("acme", "main")).toEqual(record);
    forget();
    spy = failingOnce();
    try {
      await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: null, discardRecord: false })).rejects.toThrow("EIO");
    } finally {
      spy.mockRestore();
    }
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a Mac holding a record refuses an anchor without discardRecord", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    await expect(accept(w, anchorFrom(record))).rejects.toMatchObject({ code: "anchor-record-exists" });
    expect(loadTrustRecord("acme", "main")).toEqual(record);
    const replaced = await accept(w, anchorFrom(record), { discardRecord: true });
    expect(replaced.state.mark).toBe(record.state.mark);
  });

  test("an unreadable record counts as one to discard", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    mkdirSync(dirname(trustRecordPath("acme", "main")), { recursive: true });
    writeFileSync(trustRecordPath("acme", "main"), "{ broken");
    await expect(accept(w, anchor)).rejects.toMatchObject({ code: "anchor-record-exists" });
    expect((await accept(w, anchor, { discardRecord: true })).org).toBe("acme");
  });

  test("an anchor naming another org identity is refused even with discardRecord", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    await expect(accept(w, anchor, { knownIdentity: { host: "github.com", path: "other/org" }, discardRecord: true })).rejects.toMatchObject({ code: "anchor-identity-mismatch" });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an anchor whose mark is not in history is refused", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    await expect(accept(w, { ...anchor, mark: "f".repeat(40) })).rejects.toMatchObject({ code: "anchor-mark-missing" });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an anchored manifest no commit at or before the mark holds is refused", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    await expect(accept(w, { ...anchor, scopes: { ...anchor.scopes, "team:widgets": { manifestHash: "e".repeat(64), seq: 1 } } })).rejects.toMatchObject({ code: "anchor-manifest-missing" });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an invite from a signed org carries this Mac's anchor, and a Mac with no record cannot invite", async () => {
    const w = await chainWorld();
    expect(() => inviteAnchor({ home: w.home }, "acme")).toThrow(expect.objectContaining({ code: "invite-not-anchored" }));
    const record = await adminRecord(w);
    expect(inviteAnchor({ home: w.home }, "acme")).toEqual(anchorFrom(record));
  });

  test("an invite from a Mac whose trust record cannot be read refuses with the re-anchor remedy", async () => {
    const w = await chainWorld();
    mkdirSync(dirname(trustRecordPath("acme", "main")), { recursive: true });
    writeFileSync(trustRecordPath("acme", "main"), "{ not json");
    expect(() => inviteAnchor({ home: w.home }, "acme")).toThrow(expect.objectContaining({ code: "trust-record-unreadable", next: "rt team anchor accept" }));
  });

  test("join keeps a record this Mac already holds rather than replacing it", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const pointer = { v: 2 as const, team: "acme", name: "acme", remote: "https://github.com/acme/org.git", owner: "dev1", forge: "github.com", createdAt: "x", username: "dev3", teams: ["widgets"] };
    await acceptJoinAnchor(w.p, anchorFrom(record), pointer, w.root, null);
    expect(loadTrustRecord("acme", "main")).toEqual(record);
  });

  test("join refuses a record for another repo that another accept saved while it checked", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    forget();
    const pointer = { v: 2 as const, team: "acme", name: "acme", remote: "https://github.com/acme/org.git", owner: "dev1", forge: "github.com", createdAt: "x", username: "dev3", teams: ["widgets"] };
    const racing = { ...w.git, run: async (args: string[]) => {
      if (args[0] === "symbolic-ref" && loadTrustRecord("acme", "main") === null) saveTrustRecord({ ...record, identity: { host: "github.com", path: "other/repo" } });
      return w.git.run(args);
    } };
    await expect(acceptJoinAnchor(w.p, anchorFrom(record), pointer, w.root, null, racing as typeof w.git)).rejects.toThrow("other/repo");
  });

  test("an anchor whose branch would leave the trust folder is not an anchor", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    expect(isAnchor(anchor)).toBe(true);
    for (const branch of ["..", ".", "", "a..b", "-x"]) expect(isAnchor({ ...anchor, branch })).toBe(false);
  });

  test("an anchor for another branch than the clone's is refused", async () => {
    const w = await chainWorld();
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    await expect(accept(w, { ...anchor, branch: "trial" })).rejects.toMatchObject({ code: "anchor-branch-mismatch" });
  });

  test("an anchor whose manifests all sit at the mark starts the walk at the mark", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("next"), signer: "dev2" });
    const anchor = anchorFrom(await adminRecord(w));
    forget();
    const record = await accept(w, anchor);
    expect(record.state.start).toBe(anchor.mark);
  });

  test("an anchor carries the issuing Mac's foreign commits, and a walk that starts before the mark takes them", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const issued = await adminRecord(w);
    const foreign = ["f".repeat(40)];
    const anchor = anchorFrom({ ...issued, state: { ...issued.state, foreign } });
    expect(anchor.foreign).toEqual(foreign);
    const state = await anchoredState(w.git, anchor);
    expect(state.start).not.toBe(anchor.mark);
    expect(state.foreign).toEqual(foreign);
    const atMark = await anchoredState(w.git, { ...anchor, scopes: { org: anchor.scopes.org! } });
    expect(atMark).toMatchObject({ start: anchor.mark, foreign: [] });
  });

  test("anchorFrom carries a scope this Mac knows only by its anchor", async () => {
    const w = await chainWorld();
    const record = await adminRecord(w);
    const { "team:widgets": widgets, ...scopes } = record.state.scopes;
    const anchor = anchorFrom({ ...record, state: { ...record.state, scopes, anchored: { "team:widgets": { manifestHash: widgets!.manifestHash, seq: widgets!.seq } } } });
    expect(anchor.scopes["team:widgets"]).toEqual({ manifestHash: widgets!.manifestHash, seq: widgets!.seq });
  });

  test("an anchor never moves the walk's start back past the issuing Mac's own start", async () => {
    const w = await chainWorld();
    const later = (await w.change({ scope: "org", edit: (root) => writeFileSync(`${root}/notes.txt`, "x"), signer: "owner1" })).commit;
    await w.tamper(setTitle("forged"));
    const issued = await adminRecord(w);
    const anchor = { ...anchorFrom(issued), start: later };
    expect((await anchoredState(w.git, anchor)).start).toBe(later);
    expect(anchorFrom({ ...issued, state: { ...issued.state, start: later } }).start).toBe(later);
  });

  test("a scope at the mark whose tree has a violation moves the start back, as the walk would not take it there", async () => {
    const w = await chainWorld();
    await w.tamper((root) => symlinkSync("/etc/hosts", `${root}/mattstack/teams/widgets/link`));
    const anchor = anchorFrom(await adminRecord(w));
    expect((await anchoredState(w.git, anchor)).start).not.toBe(anchor.mark);
  });
});
