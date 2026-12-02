import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { commitSigned } from "../commit-signed.ts";
import { gitAt } from "../git.ts";
import { KEYS_REL, manifestHash, manifestPath } from "../manifest.ts";
import { bareKey } from "../sshsig.ts";
import { loadTrustRecord, type TrustRecord } from "../trust-store.ts";
import type { ScopeId } from "../types.ts";
import { walk } from "../walk.ts";
import { chainWorld, keysEdit, rolesEdit, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, walkToHead } from "./records.ts";

setDefaultTimeout(60_000);
afterEach(() => cleanupOrgWorlds());

const ORG_STORE = "mattstack/org/settings.org.jsonc";

function orgSetting(key: string, value: unknown): (root: string) => void {
  return (root) => {
    const path = join(root, ORG_STORE);
    const store = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    store[key] = value;
    writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`);
  };
}

function stage(w: ChainWorld, edit: (root: string) => void): void {
  edit(w.root);
  w.git_("add", "-A");
}

function commit(w: ChainWorld, record: TrustRecord | null, signer: string | null, message = "change") {
  return commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: signer === null ? null : w.signers[signer]!, identity: w.identity, branch: w.branch, message, live: w.live });
}

const status = (w: ChainWorld) => w.git_("status", "--porcelain").replace(/\n$/, "");
const signedBy = async (w: ChainWorld, scope: ScopeId, at = "HEAD") => (await w.manifest(scope, at)).body.signer.username;

describe("commitSigned", () => {
  test("an unsigned org commits exactly as before", async () => {
    const world = orgWorld();
    writeFileSync(join(world.root, "mattstack/teams/widgets/settings.team.jsonc"), `${JSON.stringify({ "board.title": "plain" })}\n`);
    world.git("add", "-A");
    const before = world.git("rev-parse", "HEAD").trim();
    const r = await commitSigned({ git: gitAt(world.root), p: world.p, org: "acme", record: null, signer: null, identity: { host: "github.com", path: "acme/org" }, branch: "main", message: "plain change" });
    const after = world.git("rev-parse", "HEAD").trim();
    expect(r.commit).toBe(after);
    expect(after).not.toBe(before);
    expect(r.signed).toEqual([]);
    expect(r.held).toEqual([]);
    expect(world.git("log", "-1", "--format=%s").trim()).toBe("plain change");
    expect(world.git("show", "--name-only", "--format=", "HEAD").trim()).toBe("mattstack/teams/widgets/settings.team.jsonc");
  });

  test("an admin's change to the org store is signed at base seq + 1 and recorded as local", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    const base = await w.manifest("org");
    stage(w, orgSetting("rt.example", 1));
    const r = await commit(w, record, "dev1");
    expect(r.commit).toBe(headOf(w));
    expect(r.signed).toEqual(["org"]);
    expect(r.held).toEqual([]);
    const m = await w.manifest("org");
    expect(m.body.seq).toBe(base.body.seq + 1);
    expect(m.body.prev).toBe(manifestHash(base));
    expect(m.body.signer.username).toBe("dev1");
    expect(loadTrustRecord("acme", w.branch)!.local.org).toEqual({ manifestHash: manifestHash(m), seq: m.body.seq, commit: r.commit! });
    expect(status(w)).toBe("");
  });

  test("two consecutive commits to one scope chain: the second's prev is the first", async () => {
    const w = await chainWorld();
    let record = await walkToHead(w);
    stage(w, setTitle("one"));
    await commit(w, record, "dev2");
    const first = await w.manifest("team:widgets");
    record = loadTrustRecord("acme", w.branch)!;
    stage(w, setTitle("two"));
    const r = await commit(w, record, "dev2");
    expect(r.signed).toEqual(["team:widgets"]);
    const second = await w.manifest("team:widgets");
    expect(second.body.seq).toBe(first.body.seq + 1);
    expect(second.body.prev).toBe(manifestHash(first));
    const fresh = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(fresh.outcomes["team:widgets"]).toEqual({ kind: "accepted", link: { manifestHash: manifestHash(second), seq: 3, commit: headOf(w) } });
  });

  test("a team owner's change to another team is held and left dirty, while their own team is signed", async () => {
    const w = await chainWorld();
    await w.changeMany({
      edit: (root) => {
        rolesEdit((roles) => {
          roles.teams.gadgets = { owners: ["dev1"] };
        })(root);
        setTitle("gadgets", "gadgets")(root);
      },
      links: [
        { scope: "org", signer: "owner1" },
        { scope: "team:gadgets", signer: "owner1", prev: null },
      ],
    });
    const record = await walkToHead(w);
    expect(record.outcomes["team:gadgets"]?.kind).toBe("accepted");
    stage(w, (root) => {
      setTitle("mine")(root);
      setTitle("theirs", "gadgets")(root);
    });
    const r = await commit(w, record, "dev2");
    expect(r.signed).toEqual(["team:widgets"]);
    expect(r.held.map((h) => h.scope)).toEqual(["team:gadgets"]);
    expect(w.git_("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort()).toEqual([manifestPath("team:widgets"), "mattstack/teams/widgets/settings.team.jsonc"]);
    expect(status(w)).toBe(" M mattstack/teams/gadgets/settings.team.jsonc");
  });

  test("a change to a tampered scope is held", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    stage(w, setTitle("mine"));
    const r = await commit(w, record, "dev1");
    expect(r.commit).toBeNull();
    expect(r.held.map((h) => h.scope)).toEqual(["team:widgets"]);
    expect(w.git_("diff", "--cached", "--name-only").trim()).toBe("");
    expect(status(w)).toBe(" M mattstack/teams/widgets/settings.team.jsonc");
  });

  test("a change to a stale-signer scope is held", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("by dev2"), signer: "dev2" });
    w.live.setKeyListed("dev2", "no");
    const record = await walkToHead(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("stale-signer");
    stage(w, setTitle("mine"));
    const r = await commit(w, record, "dev1");
    expect(r.commit).toBeNull();
    expect(r.held.map((h) => h.scope)).toEqual(["team:widgets"]);
  });

  test("a member commits nothing and the change stays dirty", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    const before = headOf(w);
    stage(w, setTitle("member edit"));
    const r = await commit(w, record, null);
    expect(r.commit).toBeNull();
    expect(r.signed).toEqual([]);
    expect(r.held.map((h) => h.scope)).toEqual(["team:widgets"]);
    expect(headOf(w)).toBe(before);
    expect(w.git_("diff", "--cached", "--name-only").trim()).toBe("");
    expect(status(w)).toBe(" M mattstack/teams/widgets/settings.team.jsonc");
  });

  test("a signed org with no trust record holds every scope and commits nothing", async () => {
    const w = await chainWorld();
    const before = headOf(w);
    stage(w, setTitle("unanchored"));
    const r = await commit(w, null, "dev1");
    expect(r.commit).toBeNull();
    expect(r.held.map((h) => h.scope)).toEqual(["team:widgets"]);
    expect(headOf(w)).toBe(before);
  });

  test("a demotion deletes the person's key entry and re-signs the scopes they last signed, in one commit", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("by dev2"), signer: "dev2" });
    const record = await walkToHead(w);
    const widgetsBefore = await w.manifest("team:widgets");
    stage(w, rolesEdit((roles) => {
      roles.teams.widgets = { owners: [] };
    }));
    const r = await commit(w, record, "dev1");
    expect([...r.signed].sort()).toEqual(["org", "team:widgets"]);
    const keys = JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>;
    expect(Object.keys(keys).sort()).toEqual(["dev1", "owner1"]);
    expect(await signedBy(w, "team:widgets")).toBe("dev1");
    const widgets = await w.manifest("team:widgets");
    expect(widgets.body.prev).toBe(manifestHash(widgetsBefore));
    expect(widgets.body.files).toEqual(widgetsBefore.body.files);
    expect(w.git_("rev-list", "--count", `${record.state.mark}..HEAD`).trim()).toBe("1");
    expect(status(w)).toBe("");
    const fresh = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(fresh.outcomes.org?.kind).toBe("accepted");
    expect(fresh.outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("a promotion drops the promoted person's keys the forge does not list", async () => {
    const w = await chainWorld();
    const stray = await w.newKey("dev1");
    await w.change({ scope: "org", edit: keysEdit((k) => {
      k.dev1 = [...k.dev1!, stray.publicKey];
    }), signer: "owner1" });
    const record = await walkToHead(w);
    stage(w, rolesEdit((roles) => {
      roles.owners = ["owner1", "dev1"];
    }));
    const r = await commit(w, record, "owner1");
    expect(r.signed).toEqual(["org"]);
    const keys = JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>;
    expect(keys.dev1!.map(bareKey)).toEqual([bareKey(w.signers.dev1!.publicKey)]);
    expect(status(w)).toBe("");
    const fresh = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(fresh.outcomes.org?.kind).toBe("accepted");
  });

  test("a promotion holds the org change when the forge's key list cannot be read", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    w.live.setForgeKeys("dev1", "unknown");
    stage(w, rolesEdit((roles) => {
      roles.owners = ["owner1", "dev1"];
    }));
    const r = await commit(w, record, "owner1");
    expect(r.commit).toBeNull();
    expect(r.held.map((h) => h.scope)).toEqual(["org"]);
  });

  test("the result walks as accepted on a second Mac", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    stage(w, (root) => {
      orgSetting("rt.example", 2)(root);
      setTitle("both")(root);
    });
    const r = await commit(w, record, "dev1");
    expect([...r.signed].sort()).toEqual(["org", "team:widgets"]);
    const second = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(second.outcomes.org).toEqual({ kind: "accepted", link: { manifestHash: manifestHash(await w.manifest("org")), seq: 2, commit: r.commit! } });
    expect(second.outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("with paths, only those paths commit and other staged work stays staged", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    stage(w, orgSetting("rt.example", 3));
    setTitle("by path")(w.root);
    const r = await commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "paths", paths: ["mattstack/teams/widgets/settings.team.jsonc"], live: w.live });
    expect(r.signed).toEqual(["team:widgets"]);
    expect(w.git_("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort()).toEqual([manifestPath("team:widgets"), "mattstack/teams/widgets/settings.team.jsonc"]);
    expect(status(w)).toBe(`M  ${ORG_STORE}`);
  });

  test("a new file named literally beside an exclude pathspec is still committed, and the excluded path stays out", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    writeFileSync(join(w.root, "mattstack/teams/widgets/notes.md"), "new\n");
    w.git_("add", "--", ORG_STORE);
    orgSetting("rt.example", 4)(w.root);
    const paths = [":(literal)mattstack/teams/widgets/notes.md", ":(exclude)mattstack/org/"];
    const r = await commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "paths", paths, live: w.live });
    expect(r.signed).toEqual(["team:widgets"]);
    expect(w.git_("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort()).toEqual([manifestPath("team:widgets"), "mattstack/teams/widgets/notes.md"]);
  });

  test("a team the same commit adds starts its chain at seq 1", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    stage(w, (root) => {
      rolesEdit((roles) => {
        roles.teams.gadgets = { owners: ["dev2"] };
      })(root);
      setTitle("gadgets", "gadgets")(root);
    });
    const r = await commit(w, record, "dev1");
    expect(r.signed).toEqual(["org", "team:gadgets"]);
    const gadgets = await w.manifest("team:gadgets");
    expect(gadgets.body.seq).toBe(1);
    expect(gadgets.body.prev).toBeNull();
    expect(gadgets.body.generation).toBe(manifestHash(await w.manifest("org")));
    const fresh = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(fresh.outcomes["team:gadgets"]?.kind).toBe("accepted");
  });

  test("a team the org already lists, with no link on this Mac, is held, never signed as a first link without its org link", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: rolesEdit((roles) => { roles.teams.gadgets = { owners: ["dev2"] }; }), signer: "owner1" });
    const record = await walkToHead(w);
    stage(w, setTitle("gadgets", "gadgets"));
    const r = await commit(w, record, "dev2");
    expect(r.commit).toBeNull();
    expect(r.held).toEqual([{ scope: "team:gadgets", why: expect.stringContaining("no accepted state") }]);
  });

  test("a team change with no accepted org state to judge it by is held", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    const { org: _org, ...teams } = record.state.scopes;
    stage(w, setTitle("no org state"));
    const r = await commit(w, { ...record, state: { ...record.state, scopes: teams } }, "dev2");
    expect(r.commit).toBeNull();
    expect(r.held).toEqual([{ scope: "team:widgets", why: expect.stringContaining("no accepted org state") }]);
  });
});

