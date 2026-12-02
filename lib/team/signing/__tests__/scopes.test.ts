import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { sha256Hex } from "../canonical.ts";
import { ancestryPath, blob, blobs, eachBlob, gitAt, isAncestor, lsTree, mergeBase, revList, type Git } from "../git.ts";
import { pathOrder } from "../manifest.ts";
import { MAX_FILE_BYTES, MAX_SCOPE_BYTES, scopeOf, scopesAt, teamsAt } from "../scopes.ts";
import { childEnv } from "../../../subprocess.ts";

afterEach(() => cleanupOrgWorlds());

function commitAll(w: ReturnType<typeof orgWorld>, message = "change"): string {
  w.git("add", "-A");
  w.git("commit", "-q", "-m", message);
  return w.git("rev-parse", "HEAD").trim();
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text);
}

describe("git reads", () => {
  test("lsTree lists every blob with its mode, and blob returns its bytes", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const entries = await lsTree(git, "HEAD");
    const store = entries.find((e) => e.path === "mattstack/org/settings.org.jsonc")!;
    expect(store).toMatchObject({ mode: "100644", type: "blob" });
    expect(new TextDecoder().decode(await blob(git, store.oid))).toBe(readFileSync(join(w.root, store.path), "utf8"));
  });

  test("blob keeps binary bytes intact", async () => {
    const w = orgWorld();
    const bytes = new Uint8Array([0, 255, 254, 10, 13, 128]);
    mkdirSync(join(w.root, "mattstack", "org"), { recursive: true });
    writeFileSync(join(w.root, "mattstack", "org", "bin.dat"), bytes);
    commitAll(w);
    const git = gitAt(w.root);
    const e = (await lsTree(git, "HEAD")).find((x) => x.path === "mattstack/org/bin.dat")!;
    expect(await blob(git, e.oid)).toEqual(bytes);
  });

  test("ancestry helpers follow commit parents", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const a = w.git("rev-parse", "HEAD").trim();
    put(w.root, "notes.txt", "1");
    const b = commitAll(w);
    put(w.root, "notes.txt", "2");
    const c = commitAll(w);
    expect(await isAncestor(git, a, c)).toBe(true);
    expect(await isAncestor(git, c, a)).toBe(false);
    expect(await mergeBase(git, b, c)).toBe(b);
    expect((await ancestryPath(git, a, c)).map((x) => x.sha)).toEqual([b, c]);
    expect((await ancestryPath(git, a, c))[0]!.parents).toEqual([a]);
    expect((await revList(git, ["--topo-order", "--reverse", c])).map((x) => x.sha)).toEqual([a, b, c]);
  });

  test("a short or malformed cat-file batch throws rather than hashing garbage", async () => {
    const oid = "a".repeat(40);
    const fake = (out: string): Git => ({ run: async () => ({ code: 0, stdout: "" }), bytes: async () => ({ code: 0, stdout: new TextEncoder().encode(out) }) });
    await expect(blobs(fake(`${oid} blob 10\nabc`), [oid])).rejects.toThrow();
    await expect(blobs(fake(`${oid} blob x\nabc\n`), [oid])).rejects.toThrow();
    await expect(blobs(fake(`${oid} blob 3\nabcX`), [oid])).rejects.toThrow();
    await expect(blobs(fake(`${oid} blob \n\n`), [oid])).rejects.toThrow();
    await expect(blobs(fake(`${oid} blob 0x3\nabc\n`), [oid])).rejects.toThrow();
    expect(await blobs(fake(`${oid} blob 3\nabc\n`), [oid])).toEqual([new TextEncoder().encode("abc")]);
  });

  test("reads ignore replace refs", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    put(w.root, "notes.txt", "real");
    commitAll(w);
    const real = w.git("rev-parse", "HEAD:notes.txt").trim();
    put(w.root, "other.txt", "swapped");
    commitAll(w);
    const other = w.git("rev-parse", "HEAD:other.txt").trim();
    w.git("replace", real, other);
    expect(new TextDecoder().decode(await blob(git, real))).toBe("real");
  });

  test("eachBlob reads in batches bounded by the blobs' sizes and visits in request order", async () => {
    const batches: string[][] = [];
    const fake: Git = {
      run: async () => ({ code: 0, stdout: "" }),
      bytes: async (_args, stdin) => {
        const oids = stdin!.split("\n").filter((l) => l !== "");
        batches.push(oids);
        return { code: 0, stdout: new TextEncoder().encode(oids.map((o) => `${o} blob 1\n${o[0]}\n`).join("")) };
      },
    };
    const mib = 1024 * 1024;
    const refs = [{ oid: "a".repeat(40), size: 20 * mib }, { oid: "b".repeat(40), size: 20 * mib }, { oid: "c".repeat(40), size: 1 }];
    const seen: string[] = [];
    await eachBlob(fake, refs, (bytes, i) => seen.push(`${i}:${new TextDecoder().decode(bytes)}`));
    expect(batches.map((b) => b.length)).toEqual([1, 2]);
    expect(seen).toEqual(["0:a", "1:b", "2:c"]);
  });

  test("an unknown commit throws rather than answering", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    await expect(lsTree(git, "0".repeat(40))).rejects.toThrow();
    await expect(isAncestor(git, "0".repeat(40), "HEAD")).rejects.toThrow();
  });
});

describe("scopes", () => {
  test("team folders listed in the roles block are team scopes; everything else is org", async () => {
    const w = orgWorld();
    const s = await scopesAt(gitAt(w.root), "HEAD");
    expect([...s.keys()].sort()).toEqual(["org", "team:widgets"]);
    expect(s.get("team:widgets")!.entries.map((e) => e.path)).toContain("mattstack/teams/widgets/settings.team.jsonc");
    expect(s.get("org")!.entries.map((e) => e.path)).toContain(".claude-plugin/marketplace.json");
    expect(s.get("org")!.entries.map((e) => e.path)).not.toContain("mattstack/teams/widgets/settings.team.jsonc");
  });

  test("an unlisted folder under teams/, or one with an invalid team name, belongs to the org scope", async () => {
    const w = orgWorld("dev1", { roles: { admins: ["dev1"], teams: { widgets: { owners: ["dev2"] }, Bad: { owners: ["dev2"] } } } });
    put(w.root, "mattstack/teams/rogue/x", "x");
    put(w.root, "mattstack/teams/Bad/y", "y");
    commitAll(w);
    const paths = (await scopesAt(gitAt(w.root), "HEAD")).get("org")!.entries.map((e) => e.path);
    expect(paths).toContain("mattstack/teams/rogue/x");
    expect(paths).toContain("mattstack/teams/Bad/y");
    expect([...(await scopesAt(gitAt(w.root), "HEAD")).keys()]).not.toContain("team:Bad");
  });

  test("odd paths round-trip exactly and sort by UTF-8 bytes", async () => {
    const w = orgWorld();
    const odd = ["mattstack/org/a b", "mattstack/org/tab\there", "mattstack/org/new\nline", "mattstack/org/\u00e9", "mattstack/org/z"];
    for (const p of odd) put(w.root, p, p);
    commitAll(w);
    const entries = (await scopesAt(gitAt(w.root), "HEAD")).get("org")!.entries;
    for (const p of odd) expect(entries.find((e) => e.path === p)?.sha256).toBe(sha256Hex(p));
    const paths = entries.map((e) => e.path);
    expect(paths).toEqual([...paths].sort(pathOrder));
    expect(paths.indexOf("mattstack/org/z")).toBeLessThan(paths.indexOf("mattstack/org/\u00e9"));
  });

  test("a stray root file belongs to the org scope", async () => {
    const w = orgWorld();
    put(w.root, "notes.txt", "hi");
    commitAll(w);
    expect((await scopesAt(gitAt(w.root), "HEAD")).get("org")!.entries.map((e) => e.path)).toContain("notes.txt");
  });

  test("a team listed in the roles block with no folder still gets an empty scope", async () => {
    const w = orgWorld("dev1", { roles: { admins: ["dev1"], teams: { widgets: { owners: ["dev2"] }, gadgets: { owners: ["dev2"] } } } });
    const s = await scopesAt(gitAt(w.root), "HEAD");
    expect(s.get("team:gadgets")).toEqual({ entries: [], manifestOid: null, violations: [] });
  });

  test("sha256 is of the blob content, mode is recorded, entries are sorted", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/teams/widgets/run.sh", "#!/bin/sh\necho hi\n");
    chmodSync(join(w.root, "mattstack/teams/widgets/run.sh"), 0o755);
    commitAll(w);
    const entries = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!.entries;
    expect(entries.find((e) => e.path === "mattstack/teams/widgets/run.sh")).toEqual({ path: "mattstack/teams/widgets/run.sh", mode: "100755", sha256: sha256Hex("#!/bin/sh\necho hi\n") });
    expect(entries.find((e) => e.path.endsWith("settings.team.jsonc"))!.mode).toBe("100644");
    expect(entries.map((e) => e.path)).toEqual([...entries.map((e) => e.path)].sort());
  });

  test("hashes are taken from the commit, not the working tree", async () => {
    const w = orgWorld();
    const path = "mattstack/teams/widgets/settings.team.jsonc";
    const committed = readFileSync(join(w.root, path), "utf8");
    writeFileSync(join(w.root, path), "{}");
    const e = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!.entries.find((x) => x.path === path)!;
    expect(e.sha256).toBe(sha256Hex(committed));
  });

  test("a symlink inside a scope is a violation even with the same content", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/teams/widgets/target", "same");
    commitAll(w);
    const before = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!;
    symlinkSync("same", join(w.root, "mattstack/teams/widgets/link"));
    commitAll(w);
    const s = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!;
    expect(s.violations.some((v) => v.includes("mattstack/teams/widgets/link"))).toBe(true);
    expect(s.entries).toEqual(before.entries);
  });

  test("a file swapped for a symlink whose blob is the same bytes is a violation", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/teams/widgets/doc", "target");
    commitAll(w);
    w.git("rm", "-q", "mattstack/teams/widgets/doc");
    symlinkSync("target", join(w.root, "mattstack/teams/widgets/doc"));
    commitAll(w);
    const s = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!;
    expect(s.violations.some((v) => v.includes("mattstack/teams/widgets/doc"))).toBe(true);
    expect(s.entries.map((e) => e.path)).not.toContain("mattstack/teams/widgets/doc");
  });

  test("a submodule entry is a violation", async () => {
    const w = orgWorld();
    const head = w.git("rev-parse", "HEAD").trim();
    w.git("update-index", "--add", "--cacheinfo", `160000,${head},mattstack/org/sub`);
    w.git("commit", "-q", "-m", "sub");
    const s = (await scopesAt(gitAt(w.root), "HEAD")).get("org")!;
    expect(s.violations.some((v) => v.includes("mattstack/org/sub"))).toBe(true);
  });

  test("a file larger than a scope may hold is a violation and is not listed", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/teams/widgets/big.bin", "x".repeat(MAX_FILE_BYTES + 1));
    commitAll(w);
    const s = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!;
    expect(s.violations.some((v) => v.includes("mattstack/teams/widgets/big.bin"))).toBe(true);
    expect(s.entries.map((e) => e.path)).not.toContain("mattstack/teams/widgets/big.bin");
  });

  test("a scope whose files together pass the size limit is a violation in that scope only", async () => {
    const w = orgWorld();
    const each = MAX_FILE_BYTES - 1;
    for (let i = 0; i * each <= MAX_SCOPE_BYTES; i++) put(w.root, `mattstack/teams/widgets/part${i}.bin`, String(i).repeat(each).slice(0, each));
    commitAll(w);
    const s = await scopesAt(gitAt(w.root), "HEAD");
    expect(s.get("team:widgets")!.violations.length).toBeGreaterThan(0);
    expect(s.get("team:widgets")!.entries).toEqual([]);
    expect(s.get("org")!.violations).toEqual([]);
    expect(s.get("org")!.entries.map((e) => e.path)).toContain("mattstack/org/settings.org.jsonc");
  });

  test("two paths that are not valid UTF-8 are violations, never read as one name", async () => {
    const w = orgWorld();
    const oid = w.git("rev-parse", "HEAD:mattstack/org/settings.org.jsonc").trim();
    const base = w.git("ls-tree", "-z", "HEAD:mattstack/org").split("\0").filter((l) => l !== "");
    const listing = Buffer.concat([
      ...base.map((l) => Buffer.from(`${l}\n`)),
      Buffer.from(`100644 blob ${oid}\t`), Buffer.from([0xff]), Buffer.from("\n"),
      Buffer.from(`100644 blob ${oid}\t`), Buffer.from([0xfe]), Buffer.from("\n"),
    ]);
    const mk = Bun.spawnSync(["git", "-C", w.root, "mktree"], { stdin: listing, env: childEnv() });
    const orgTree = new TextDecoder().decode(mk.stdout).trim();
    const top = w.git("ls-tree", "HEAD:mattstack").split("\n").filter((l) => l !== "").map((l) => (l.endsWith("\torg") ? `040000 tree ${orgTree}\torg` : l));
    const mk2 = Bun.spawnSync(["git", "-C", w.root, "mktree"], { stdin: Buffer.from(`${top.join("\n")}\n`), env: childEnv() });
    const mattstackTree = new TextDecoder().decode(mk2.stdout).trim();
    const root = w.git("ls-tree", "HEAD").split("\n").filter((l) => l !== "").map((l) => (l.endsWith("\tmattstack") ? `040000 tree ${mattstackTree}\tmattstack` : l));
    const mk3 = Bun.spawnSync(["git", "-C", w.root, "mktree"], { stdin: Buffer.from(`${root.join("\n")}\n`), env: childEnv() });
    const commit = w.git("commit-tree", new TextDecoder().decode(mk3.stdout).trim(), "-p", "HEAD", "-m", "bad names").trim();
    const s = (await scopesAt(gitAt(w.root), commit)).get("org")!;
    expect(s.violations.filter((v) => v.includes("not valid UTF-8")).length).toBe(2);
  });

  test("a path that starts with a byte order mark keeps it", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/teams/widgets/\uFEFFnotes.txt", "x");
    commitAll(w);
    const s = (await scopesAt(gitAt(w.root), "HEAD")).get("team:widgets")!;
    expect(s.entries.map((e) => e.path)).toContain("mattstack/teams/widgets/\uFEFFnotes.txt");
    const w2 = orgWorld();
    put(w2.root, "\uFEFFnotes.txt", "x");
    commitAll(w2);
    expect((await lsTree(gitAt(w2.root), "HEAD")).map((e) => e.path)).toContain("\uFEFFnotes.txt");
  });

  test("an org store larger than a file may be is never read for its teams", async () => {
    const w = orgWorld();
    const store = readFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "utf8");
    writeFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), store + " ".repeat(MAX_FILE_BYTES));
    commitAll(w);
    expect(await teamsAt(gitAt(w.root), "HEAD")).toEqual([]);
    const s = await scopesAt(gitAt(w.root), "HEAD");
    expect([...s.keys()]).toEqual(["org"]);
    expect(s.get("org")!.violations.some((v) => v.includes("settings.org.jsonc"))).toBe(true);
  });

  test("the scope's manifest.json is reported, not listed", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/manifest.json", "{}\n");
    put(w.root, "mattstack/teams/widgets/manifest.json", "{}\n");
    commitAll(w);
    const s = await scopesAt(gitAt(w.root), "HEAD");
    const tree = await lsTree(gitAt(w.root), "HEAD");
    for (const [scope, path] of [["org", "mattstack/manifest.json"], ["team:widgets", "mattstack/teams/widgets/manifest.json"]] as const) {
      expect(s.get(scope)!.manifestOid).toBe(tree.find((e) => e.path === path)!.oid);
      expect(s.get(scope)!.entries.map((e) => e.path)).not.toContain(path);
    }
  });

  test("a manifest.json that is a symlink is a violation and not reported", async () => {
    const w = orgWorld();
    symlinkSync("org/settings.org.jsonc", join(w.root, "mattstack/manifest.json"));
    commitAll(w);
    const s = (await scopesAt(gitAt(w.root), "HEAD")).get("org")!;
    expect(s.manifestOid).toBeNull();
    expect(s.violations.some((v) => v.includes("mattstack/manifest.json"))).toBe(true);
  });
});

describe("scopesAt with a given team list", () => {
  test("partitions by the given teams, not the commit's own roles block", async () => {
    const w = orgWorld();
    put(w.root, "mattstack/teams/gadgets/x", "x");
    commitAll(w);
    const own = await scopesAt(gitAt(w.root), "HEAD");
    expect([...own.keys()].sort()).toEqual(["org", "team:widgets"]);
    const given = await scopesAt(gitAt(w.root), "HEAD", ["gadgets"]);
    expect([...given.keys()].sort()).toEqual(["org", "team:gadgets"]);
    expect(given.get("team:gadgets")!.entries.map((e) => e.path)).toEqual(["mattstack/teams/gadgets/x"]);
    expect(given.get("org")!.entries.map((e) => e.path)).toContain("mattstack/teams/widgets/settings.team.jsonc");
  });
});

describe("teamsAt and scopeOf", () => {
  test("teamsAt reads the roles block at the commit", async () => {
    const w = orgWorld();
    expect(await teamsAt(gitAt(w.root), "HEAD")).toEqual(["widgets"]);
  });

  test("teamsAt is empty when the org store is absent or unparseable", async () => {
    const w = orgWorld();
    writeFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "{ not json");
    const broken = commitAll(w);
    w.git("rm", "-q", "mattstack/org/settings.org.jsonc");
    const gone = commitAll(w);
    expect(await teamsAt(gitAt(w.root), broken)).toEqual([]);
    expect(await teamsAt(gitAt(w.root), gone)).toEqual([]);
  });

  test("a git failure reading the org store throws instead of reading as no teams", async () => {
    const w = orgWorld();
    const real = gitAt(w.root);
    const flaky: Git = { run: (args) => real.run(args), bytes: async (args, stdin) => (args[0] === "cat-file" ? { code: -1, stdout: new Uint8Array() } : real.bytes(args, stdin)) };
    await expect(teamsAt(flaky, "HEAD")).rejects.toThrow();
    await expect(scopesAt(flaky, "HEAD")).rejects.toThrow();
  });

  test("scopeOf", () => {
    expect(scopeOf("mattstack/teams/widgets/x", ["widgets"])).toBe("team:widgets");
    expect(scopeOf("mattstack/teams/widgets", ["widgets"])).toBe("org");
    expect(scopeOf("mattstack/teams/gadgets/x", ["widgets"])).toBe("org");
    expect(scopeOf(".sops.yaml", ["widgets"])).toBe("org");
  });
});
