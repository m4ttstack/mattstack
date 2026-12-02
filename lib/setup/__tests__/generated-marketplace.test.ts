import { describe, expect, test } from "bun:test";
import { dirname, join } from "path";
import { pathToFileURL } from "url";
import { generatedMarketplaceDir, orgDirUnder } from "../../rt-paths.ts";
import { renderGeneratedMarketplace, writeGeneratedMarketplace } from "../generated-marketplace.ts";
import { PACK_EXEC_TIMEOUT_MS } from "../pack-cache.ts";
import { fakeProbes } from "./fakes.ts";

const home = "/h";
const clone = orgDirUnder(home, "acme");
const orgFile = JSON.stringify({
  name: "acme",
  owner: { name: "Acme" },
  plugins: [
    { name: "widgets", source: "./mattstack/teams/widgets/plugin", description: "w" },
    { name: "remote", source: { source: "github", repo: "x/y" } },
    { name: "escape", source: "./../outside" },
  ],
});

describe("renderGeneratedMarketplace", () => {
  test("turns each ./ source into a git-subdir entry on this clone at the ref, keeping the name and other fields", () => {
    const out = renderGeneratedMarketplace(orgFile, clone, "mattstack");
    const parsed = JSON.parse(out.json!);
    expect(parsed.name).toBe("acme");
    expect(parsed.owner).toEqual({ name: "Acme" });
    expect(parsed.plugins).toEqual([
      { name: "widgets", description: "w", source: { source: "git-subdir", url: pathToFileURL(clone).href, path: "mattstack/teams/widgets/plugin", ref: "mattstack" } },
    ]);
    expect(out.dropped).toHaveLength(2);
    expect(out.dropped[0]).toContain("remote");
    expect(out.dropped[1]).toContain("escape");
  });

  test("an org file with no plugins still renders, so a new team's pack can be added later", () => {
    const out = renderGeneratedMarketplace(JSON.stringify({ name: "acme", plugins: [] }), clone, "main");
    expect(JSON.parse(out.json!)).toEqual({ name: "acme", owner: { name: "acme" }, plugins: [] });
  });

  test("an unparseable or nameless org file renders nothing", () => {
    expect(renderGeneratedMarketplace("{ broken", clone, "main").json).toBeNull();
    expect(renderGeneratedMarketplace(JSON.stringify({ plugins: [] }), clone, "main").json).toBeNull();
  });
});

describe("writeGeneratedMarketplace", () => {
  const target = join(generatedMarketplaceDir(home, "acme"), ".claude-plugin", "marketplace.json");
  const marker = join(clone, "mattstack", "mattstack.jsonc");

  test("reads the org file at the data branch with git show, writes atomically, and only on change", async () => {
    const p = fakeProbes({
      home,
      files: { [marker]: JSON.stringify({ role: "org", org: "acme", layout: 5, dataBranch: "mattstack" }) },
      exec: () => ({ code: 0, stdout: orgFile, stderr: "" }),
    });
    const first = await writeGeneratedMarketplace(p, "acme");
    expect(first).toMatchObject({ path: generatedMarketplaceDir(home, "acme"), changed: true });
    expect(p.calls.exec[0]).toEqual(["git", "-C", clone, "show", "mattstack:.claude-plugin/marketplace.json"]);
    expect(p.calls.renames.at(-1)![1]).toBe(target);
    expect(JSON.parse(p.readFile(target)!).plugins[0].source.ref).toBe("mattstack");

    const second = await writeGeneratedMarketplace(p, "acme");
    expect(second.changed).toBe(false);
    expect(p.calls.renames).toHaveLength(1);
  });

  test("a layout 3 org with no data branch reads main", async () => {
    const p = fakeProbes({ home, exec: () => ({ code: 0, stdout: orgFile, stderr: "" }) });
    await writeGeneratedMarketplace(p, "acme");
    expect(p.calls.exec[0]).toEqual(["git", "-C", clone, "show", "main:.claude-plugin/marketplace.json"]);
  });

  test("the git show is bounded, since the daemon runs it on every pull", async () => {
    const timeouts: (number | undefined)[] = [];
    const p = fakeProbes({ home, exec: (_argv, o) => { timeouts.push(o?.timeoutMs); return { code: 0, stdout: orgFile, stderr: "" }; } });
    await writeGeneratedMarketplace(p, "acme");
    expect(timeouts).toEqual([PACK_EXEC_TIMEOUT_MS]);
  });

  test("a clone without the file at the ref is skipped, not thrown", async () => {
    const p = fakeProbes({ home, exec: () => ({ code: 128, stdout: "", stderr: "fatal: invalid object name" }) });
    const res = await writeGeneratedMarketplace(p, "acme");
    expect(res.changed).toBe(false);
    expect(res.skipped).toContain("main");
    expect(res.missing).toBe(true);
    expect(p.calls.renames).toHaveLength(0);
  });
});

describe("signed orgs pin each team pack to its accepted commit", () => {
  const signedImports = async () => ({
    chain: await import("../../team/signing/__tests__/chain-world.ts"),
    world: await import("../../team/__tests__/org-world.ts"),
    check: await import("../../team/signing/check-org.ts"),
    store: await import("../../team/signing/trust-store.ts"),
    manifest: await import("../../team/signing/manifest.ts"),
    fs: await import("fs"),
    gm: await import("../generated-marketplace.ts"),
    cache: await import("../pack-cache.ts"),
  });

  /** A signed acme whose org marketplace lists the widgets pack, with a pack file at plugin/skill.md; this Mac checked to the tip. */
  async function signedWorld() {
    const m = await signedImports();
    const w = await m.chain.chainWorld();
    const market = (root: string) => m.fs.writeFileSync(join(root, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "acme", owner: { name: "acme" }, plugins: [{ name: "widgets", source: "./mattstack/teams/widgets/plugin" }] }));
    await w.change({ scope: "org", edit: market, signer: "owner1" });
    const pack = (text: string) => (root: string) => {
      m.fs.mkdirSync(join(root, "mattstack/teams/widgets/plugin"), { recursive: true });
      m.fs.writeFileSync(join(root, "mattstack/teams/widgets/plugin/skill.md"), text);
    };
    const accepted = (await w.change({ scope: "team:widgets", edit: pack("accepted"), signer: "dev2" })).commit;
    const at = async (scope: "org" | "team:widgets", commit: string) => {
      const man = await w.manifest(scope, commit);
      return { manifestHash: m.manifest.manifestHash(man), seq: man.body.seq, commit };
    };
    m.store.saveTrustRecord({ v: 1, org: "acme", branch: "main", identity: w.identity, state: { start: w.conversion, mark: w.conversion, foreign: [], scopes: { org: await at("org", w.conversion), "team:widgets": await at("team:widgets", w.conversion) }, anchored: {} }, local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: new Date(0).toISOString() });
    const check = async () => {
      const head = w.git_("rev-parse", "HEAD").trim();
      const r = await m.check.checkOrg({ org: "acme", branch: "main", identity: w.identity, git: w.git, tip: head, head, live: w.live });
      if ("notAnchored" in r) throw new Error("expected a record");
      return r.record;
    };
    return { m, w, accepted, pack, check, cleanup: m.world.cleanupOrgWorlds };
  }

  const generated = (m: Awaited<ReturnType<typeof signedImports>>, home: string) => JSON.parse(m.fs.readFileSync(join(generatedMarketplaceDir(home, "acme"), ".claude-plugin", "marketplace.json"), "utf8"));

  test("signed pins each plugin to its team's accepted commit", async () => {
    const s = await signedWorld();
    try {
      await s.check();
      const r = await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(r.skipped).toBeUndefined();
      expect(generated(s.m, s.w.home).plugins[0].source).toMatchObject({ source: "git-subdir", path: "mattstack/teams/widgets/plugin", ref: "mattstack/accepted/team-widgets", sha: s.accepted });
      expect(s.w.git_("rev-parse", "mattstack/accepted/team-widgets^{commit}").trim()).toBe(s.accepted);
      const orgCommit = s.w.git_("rev-parse", "mattstack/accepted/org^{commit}").trim();
      expect(s.m.gm.packRefs(s.w.p, "acme")).toEqual({ marketplace: "mattstack/accepted/org", teams: { widgets: "mattstack/accepted/team-widgets" }, others: "mattstack/accepted/org", commits: { "mattstack/accepted/org": orgCommit, "mattstack/accepted/team-widgets": s.accepted } });
    } finally {
      s.cleanup();
    }
  });

  test("rt reads a pin at its commit, so a ref git would resolve before the tag cannot stand in for it", async () => {
    const s = await signedWorld();
    try {
      await s.check();
      // refs/<name> outranks refs/tags/<name> when git resolves a short name.
      s.w.git_("update-ref", "refs/mattstack/accepted/org", s.w.conversion);
      const r = await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(r.skipped).toBeUndefined();
      expect(generated(s.m, s.w.home).plugins).toHaveLength(1);
      const served = await s.m.cache.readServedPacks(s.w.p, "acme");
      expect(served.error).toBeNull();
      expect(served.packs.map((pk: { name: string }) => pk.name)).toEqual(["widgets"]);
    } finally {
      s.cleanup();
    }
  });

  test("a clone on a trial branch keeps its packs at the data branch's accepted commits", async () => {
    const s = await signedWorld();
    try {
      const record = await s.check();
      const paths = await import("../../../packages/rt-client/src/settings/paths.ts");
      s.m.fs.mkdirSync(dirname(paths.teamLocalPathUnder(s.w.home, "acme")), { recursive: true });
      s.m.fs.writeFileSync(paths.teamLocalPathUnder(s.w.home, "acme"), JSON.stringify({ dataBranch: "main" }));
      s.w.git_("checkout", "-q", "-b", "trial");
      const old = await s.w.manifest("team:widgets", s.w.conversion);
      const trialLink = { manifestHash: s.m.manifest.manifestHash(old), seq: old.body.seq, commit: s.w.conversion };
      const trial = { ...record, branch: "trial", state: { ...record.state, scopes: { ...record.state.scopes, "team:widgets": trialLink } } };
      s.m.store.saveTrustRecord(trial);
      const { commit, manifest } = await s.w.change({ scope: "team:widgets", edit: s.pack("trial"), signer: "dev2" });
      await s.m.store.recordLocalSign({ git: s.w.git, record: trial, scope: "team:widgets", manifest, commit, head: commit });
      expect(s.w.git_("rev-parse", "mattstack/accepted/team-widgets^{commit}").trim()).toBe(s.accepted);
      await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(generated(s.m, s.w.home).plugins[0].source.sha).toBe(s.accepted);
      expect(s.w.git_("rev-parse", "mattstack/accepted/team-widgets^{commit}").trim()).toBe(s.accepted);
    } finally {
      s.cleanup();
    }
  });

  test("a tampered team pack at the tip is served from the older accepted commit", async () => {
    const s = await signedWorld();
    try {
      await s.check();
      await s.w.tamper(s.pack("forged"));
      const record = await s.check();
      expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
      await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      const ref = generated(s.m, s.w.home).plugins[0].source.ref;
      expect(s.w.git_("show", `${ref}:mattstack/teams/widgets/plugin/skill.md`)).toBe("accepted");
    } finally {
      s.cleanup();
    }
  });

  test("a held team is dropped with its reason", async () => {
    const s = await signedWorld();
    try {
      const record = await s.check();
      const { "team:widgets": _w, ...scopes } = record.state.scopes;
      s.m.store.saveTrustRecord({ ...record, state: { ...record.state, scopes }, serve: { ...record.serve, "team:widgets": { mode: "held" } } });
      const r = await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(generated(s.m, s.w.home).plugins).toEqual([]);
      expect(r.dropped).toEqual(["widgets: held: not yet trusted"]);
    } finally {
      s.cleanup();
    }
  });

  test("an unsigned org renders at the data branch exactly as before", async () => {
    const m = await signedImports();
    const w = m.world.orgWorld();
    try {
      w.git("checkout", "-q", "-b", "mattstack");
      expect(m.gm.packRefs(w.p, "acme")).toEqual({ marketplace: m.gm.generatedMarketplaceRef(w.p, w.root), teams: {}, others: m.gm.generatedMarketplaceRef(w.p, w.root), commits: {} });
    } finally {
      m.world.cleanupOrgWorlds();
    }
  });

  test("a Mac whose org scope is held clears the generated marketplace it wrote before", async () => {
    const s = await signedWorld();
    try {
      await s.check();
      await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(generated(s.m, s.w.home).plugins).toHaveLength(1);
      s.m.fs.rmSync((await import("../../../packages/rt-client/src/settings/trust-paths.ts")).trustRecordPath("acme", "main"));
      const r = await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(generated(s.m, s.w.home)).toMatchObject({ name: "acme", plugins: [] });
      expect(r.changed).toBe(true);
      expect(r.held).toBe(true);
    } finally {
      s.cleanup();
    }
  });

  test("a local link pins its team to this Mac's unpushed commit", async () => {
    const s = await signedWorld();
    try {
      const record = await s.check();
      const { commit, manifest } = await s.w.change({ scope: "team:widgets", edit: s.pack("mine"), signer: "dev2" });
      await s.m.store.recordLocalSign({ git: s.w.git, record, scope: "team:widgets", manifest, commit, head: commit });
      expect(s.w.git_("rev-parse", "mattstack/accepted/team-widgets^{commit}").trim()).toBe(commit);
    } finally {
      s.cleanup();
    }
  });

  test("a branch named like a pin tag is removed, so it cannot shadow the tag for Claude Code", async () => {
    const s = await signedWorld();
    try {
      s.w.git_("branch", "mattstack/accepted/team-widgets", s.w.conversion);
      await s.check();
      expect(s.w.git_("branch", "--list", "mattstack/accepted/*").trim()).toBe("");
      expect(s.w.git_("rev-parse", "mattstack/accepted/team-widgets^{commit}").trim()).toBe(s.accepted);
      // Set aside, not deleted: the commits it reached stay reachable.
      expect(s.w.git_("for-each-ref", "--format=%(objectname)", "refs/mattstack/shadowed/").trim()).toBe(s.w.conversion);
    } finally {
      s.cleanup();
    }
  });

  test("a tag named mattstack or mattstack/accepted (a fetch can bring one) is set aside, so the pins under it can be written", async () => {
    for (const blocker of ["mattstack", "mattstack/accepted"]) {
      const s = await signedWorld();
      try {
        const record = await s.check();
        for (const tag of s.w.git_("tag", "--list", "mattstack/*").split("\n").filter(Boolean)) s.w.git_("tag", "-d", tag);
        s.w.git_("tag", blocker, s.w.conversion);
        expect(await s.m.store.syncPinTags(s.w.git, record)).toEqual([]);
        expect(s.w.git_("rev-parse", "refs/tags/mattstack/accepted/team-widgets^{commit}").trim()).toBe(s.accepted);
        expect(s.w.git_("for-each-ref", "--format=%(objectname)", "refs/mattstack/shadowed/").trim()).toBe(s.w.conversion);
      } finally {
        s.cleanup();
      }
    }
  });

  test("pins already at their commits are left alone: no ref is written", async () => {
    const s = await signedWorld();
    try {
      const record = await s.check();
      const writes: string[][] = [];
      const counting = { run: async (args: string[]) => (args[0] === "update-ref" && writes.push(args), s.w.git.run(args)), bytes: s.w.git.bytes };
      expect(await s.m.store.syncPinTags(counting, record)).toEqual([]);
      expect(writes).toEqual([]);
    } finally {
      s.cleanup();
    }
  });

  test("a shadowing branch git cannot delete counts as left in place", async () => {
    const s = await signedWorld();
    try {
      const record = await s.check();
      s.w.git_("branch", "mattstack/accepted/team-widgets", s.w.conversion);
      const failing = {
        run: async (args: string[]) => (args[0] === "update-ref" && args[1] === "-d" && args[2] === "refs/heads/mattstack/accepted/team-widgets" ? { code: 1, stdout: "" } : s.w.git.run(args)),
        bytes: s.w.git.bytes,
      };
      expect(await s.m.store.syncPinTags(failing, record)).toEqual(["refs/tags/mattstack/accepted/team-widgets"]);
    } finally {
      s.cleanup();
    }
  });

  test("a pin tag git cannot move is reported, not thrown, after the record is saved", async () => {
    const s = await signedWorld();
    try {
      const record = await s.check();
      const failing = { run: async () => ({ code: 1, stdout: "" }), bytes: s.w.git.bytes };
      expect(await s.m.store.syncPinTags(failing, record)).toEqual(["refs/tags/mattstack/accepted/org", "refs/tags/mattstack/accepted/team-widgets"]);
    } finally {
      s.cleanup();
    }
  });

  test("a pack folder named like an object's own property is not taken for a listed team", async () => {
    const m = await signedImports();
    const refs = { marketplace: "mattstack/accepted/org", teams: { widgets: "mattstack/accepted/team-widgets" }, others: "mattstack/accepted/org", commits: {} };
    expect(m.gm.refForPath(refs)("mattstack/teams/constructor/plugin")).toBe("mattstack/accepted/org");
    expect(m.gm.refForPath(refs)("mattstack/teams/__proto__/plugin")).toBe("mattstack/accepted/org");
  });

  test("a pack whose pin tag git cannot move is not served at a stale tag", async () => {
    const s = await signedWorld();
    try {
      await s.check();
      const tags = join(s.w.root, ".git", "refs", "tags", "mattstack", "accepted");
      s.w.git_("tag", "-f", "mattstack/accepted/team-widgets", s.w.conversion);
      s.m.fs.mkdirSync(tags, { recursive: true });
      s.m.fs.writeFileSync(join(tags, "team-widgets.lock"), "");
      const r = await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(generated(s.m, s.w.home).plugins).toEqual([]);
      expect(r.dropped).toEqual(["widgets: held: its pin could not be moved to the accepted commit"]);
    } finally {
      s.cleanup();
    }
  });

  test("a stuck org pin is not reported as a held org, and it warns", async () => {
    const s = await signedWorld();
    const warnMod = await import("../../ui/warn.ts");
    const logged: string[] = [];
    warnMod.__test__.reset();
    warnMod.setWarningLog((_module: string, message: string) => logged.push(message));
    try {
      await s.check();
      const tags = join(s.w.root, ".git", "refs", "tags", "mattstack", "accepted");
      s.w.git_("tag", "-f", "mattstack/accepted/org", s.w.conversion);
      s.m.fs.mkdirSync(tags, { recursive: true });
      s.m.fs.writeFileSync(join(tags, "org.lock"), "");
      const r = await s.m.gm.writeGeneratedMarketplace(s.w.p, "acme");
      expect(r.held).toBeUndefined();
      expect(r.skipped).toContain("could not be moved");
      expect(logged.join("\n")).toContain("mattstack/accepted/org");
    } finally {
      warnMod.setWarningLog(null);
      warnMod.__test__.reset();
      s.cleanup();
    }
  });

  test("a shadowing branch that cannot be set aside is left in place", async () => {
    const s = await signedWorld();
    try {
      s.w.git_("branch", "mattstack/accepted/team-widgets", s.w.conversion);
      const failing = {
        run: async (args: string[]) => (args[0] === "update-ref" && args[1]?.startsWith("refs/mattstack/shadowed/") ? { code: 1, stdout: "" } : s.w.git.run(args)),
        bytes: s.w.git.bytes,
      };
      const record = await s.check();
      s.w.git_("branch", "-f", "mattstack/accepted/team-widgets", s.w.conversion);
      expect(await s.m.store.syncPinTags(failing, record)).toEqual(["refs/tags/mattstack/accepted/team-widgets"]);
      expect(s.w.git_("rev-parse", "refs/heads/mattstack/accepted/team-widgets").trim()).toBe(s.w.conversion);
    } finally {
      s.cleanup();
    }
  });
});
