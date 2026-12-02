import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { parseKeyDirectory } from "../authority.ts";
import { lsTree, revList } from "../git.ts";
import { KEYS_REL, manifestHash, signedBytes } from "../manifest.ts";
import { scopesAt } from "../scopes.ts";
import { verifySig } from "../sshsig.ts";
import { chainWorld, keysEdit, rolesEdit, setTitle } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

test("the conversion commit signs every scope at seq 1 and they verify", async () => {
  const w = await chainWorld();
  for (const scope of ["org", "team:widgets"] as const) {
    const m = await w.manifest(scope, w.conversion);
    expect(m.body.seq).toBe(1);
    expect(m.body).toMatchObject({ org: w.identity, branch: "main", scope, signer: { username: "owner1", fingerprint: w.signers.owner1.fingerprint } });
    expect(await verifySig(signedBytes(m.body), m.sig, "owner1", w.signers.owner1.publicKey)).toBe(true);
    expect(m.body.files).toEqual((await scopesAt(w.git, w.conversion)).get(scope)!.entries);
  }
});

test("the conversion sets the roles, the key directory and the signed layout", async () => {
  const w = await chainWorld();
  const store = JSON.parse(readFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "utf8"));
  expect(store["mattstack.org"]).toEqual({ owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } });
  const keys = parseKeyDirectory(readFileSync(join(w.root, KEYS_REL), "utf8"));
  expect(Object.keys(keys).sort()).toEqual(["dev1", "dev2", "owner1"]);
  expect(keys.dev1).toEqual([w.signers.dev1.publicKey]);
  expect(JSON.parse(readFileSync(join(w.root, "mattstack/mattstack.jsonc"), "utf8")).layout).toBe(6);
});

test("change chains the next link", async () => {
  const w = await chainWorld();
  const m1 = await w.manifest("team:widgets");
  const { commit, manifest } = await w.change({ scope: "team:widgets", edit: setTitle("x"), signer: "dev2" });
  expect(manifest.body).toMatchObject({ seq: 2, prev: manifestHash(m1), signer: { username: "dev2" } });
  expect(await w.manifest("team:widgets", commit)).toEqual(manifest);
  expect(manifest.body.files).toEqual((await scopesAt(w.git, commit)).get("team:widgets")!.entries);
  const again = await w.change({ scope: "team:widgets", edit: setTitle("y"), signer: w.signers.dev1 });
  expect(again.manifest.body).toMatchObject({ seq: 3, prev: manifestHash(manifest), signer: { username: "dev1" } });
});

test("change can sign against an explicit prev, or as a fresh chain", async () => {
  const w = await chainWorld();
  const m1 = await w.manifest("team:widgets");
  await w.change({ scope: "team:widgets", edit: setTitle("x"), signer: "dev2" });
  const fork = await w.change({ scope: "team:widgets", edit: setTitle("y"), signer: "dev2", prev: m1 });
  expect(fork.manifest.body).toMatchObject({ seq: 2, prev: manifestHash(m1) });
  const fresh = await w.change({ scope: "team:widgets", edit: setTitle("z"), signer: "dev2", prev: null });
  expect(fresh.manifest.body).toMatchObject({ seq: 1, prev: null });
});

test("roles and keys edits write the org store and the key directory", async () => {
  const w = await chainWorld();
  const { commit } = await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.admins.push("dev3"); })(root); keysEdit((k) => { k.dev3 = [w.signers.dev3.publicKey]; })(root); }, signer: "dev1" });
  const store = JSON.parse(readFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "utf8"));
  expect(store["mattstack.org"].admins).toEqual(["dev1", "dev3"]);
  expect(parseKeyDirectory(readFileSync(join(w.root, KEYS_REL), "utf8")).dev3).toEqual([w.signers.dev3.publicKey]);
  expect((await w.manifest("org", commit)).body.seq).toBe(2);
});

test("tamper commits without re-signing", async () => {
  const w = await chainWorld();
  const before = await w.manifest("team:widgets");
  const commit = await w.tamper(setTitle("evil"));
  expect(await w.manifest("team:widgets", commit)).toEqual(before);
  expect((await revList(w.git, ["-1", commit]))[0]!.parents).toHaveLength(1);
});

test("mergeOnTop keeps the parent order it is given and moves the branch", async () => {
  const w = await chainWorld();
  const a = (await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" })).commit;
  w.git_("reset", "-q", "--hard", w.conversion);
  const b = await w.tamper((root) => writeFileSync(join(root, "notes.txt"), "b"));
  const merge = await w.mergeOnTop({ first: b, second: a });
  expect((await revList(w.git, ["-1", merge]))[0]!.parents).toEqual([b, a]);
  expect(w.git_("rev-parse", "HEAD").trim()).toBe(merge);
  const paths = (await lsTree(w.git, merge)).map((e) => e.path);
  expect(paths).toContain("notes.txt");
  expect(await w.manifest("team:widgets", merge)).toEqual(await w.manifest("team:widgets", a));
});

test("rewrite rebuilds a linear history from the given commits' trees", async () => {
  const w = await chainWorld();
  const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
  const c2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
  const rebuilt = await w.rewrite([w.conversion, c2]);
  expect(rebuilt).toHaveLength(2);
  expect(w.git_("rev-parse", "HEAD").trim()).toBe(rebuilt[1]!);
  expect(rebuilt).not.toContain(c2);
  expect(w.git_("rev-parse", `${rebuilt[1]}^{tree}`).trim()).toBe(w.git_("rev-parse", `${c2}^{tree}`).trim());
  expect((await revList(w.git, ["HEAD"])).map((r) => r.sha)).not.toContain(c1);
  expect(await w.manifest("team:widgets")).toEqual(await w.manifest("team:widgets", c2));
});

test("the fake live checks answer yes by default and take per-user answers", async () => {
  const w = await chainWorld();
  expect(await w.live.keyListed("dev1", w.signers.dev1.publicKey)).toBe("yes");
  expect(await w.live.forgeKeys("dev1")).toEqual([w.signers.dev1.publicKey]);
  expect(await w.live.pushAccess("dev1")).toBe("yes");
  w.live.setKeyListed("dev1", "no");
  w.live.setKeyListed("dev2", "unknown", w.signers.dev2.publicKey);
  w.live.setKeyListed("dev2", "yes", "ssh-ed25519 OTHER");
  w.live.setForgeKeys("dev1", "unknown");
  w.live.setPushAccess("dev1", "unreadable");
  w.live.setRepoAdmin("dev3", "no");
  w.live.setWasTip(w.conversion, "no");
  expect(await w.live.keyListed("dev1", w.signers.dev1.publicKey)).toBe("no");
  expect(await w.live.keyListed("dev2", w.signers.dev2.publicKey)).toBe("unknown");
  expect(await w.live.keyListed("dev2", "ssh-ed25519 OTHER")).toBe("yes");
  expect(await w.live.forgeKeys("dev1")).toBe("unknown");
  expect(await w.live.pushAccess("dev1")).toBe("unreadable");
  expect(await w.live.repoAdmin("dev3")).toBe("no");
  expect(await w.live.wasTip(w.conversion, "since-sha")).toBe("no");
  expect(w.live.calls).toContain(`wasTip ${w.conversion} since-sha`);
});

test("addSigner makes a key for a new person and refuses an existing name", async () => {
  const w = await chainWorld();
  const carol = await w.addSigner("carol");
  expect(w.signers.carol).toBe(carol);
  expect(await w.live.forgeKeys("carol")).toEqual([carol.publicKey]);
  await expect(w.addSigner("dev1")).rejects.toThrow();
});

test("newKey makes another key under an existing name without replacing its signer", async () => {
  const w = await chainWorld();
  const original = w.signers.dev2;
  const second = await w.newKey("dev2", { onForge: true });
  const forged = await w.newKey("dev2");
  expect(second.username).toBe("dev2");
  expect(second.publicKey).not.toBe(original.publicKey);
  expect(w.signers.dev2).toBe(original);
  expect(await w.live.forgeKeys("dev2")).toEqual([original.publicKey, second.publicKey]);
  expect(await w.live.keyListed("dev2", second.publicKey)).toBe("yes");
  expect(await w.live.keyListed("dev2", forged.publicKey)).toBe("no");
});

test("keyListed follows the forge's key list unless set", async () => {
  const w = await chainWorld();
  expect(await w.live.keyListed("dev1", w.signers.dev2.publicKey)).toBe("no");
  w.live.setForgeKeys("dev1", "unknown");
  expect(await w.live.keyListed("dev1", w.signers.dev1.publicKey)).toBe("unknown");
  w.live.setKeyListed("dev1", "yes", w.signers.dev2.publicKey);
  expect(await w.live.keyListed("dev1", w.signers.dev2.publicKey)).toBe("yes");
});

test("rewrite can replay trees onto an existing base", async () => {
  const w = await chainWorld();
  const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
  const c2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
  const [re2] = await w.rewrite([c2], { onto: w.conversion });
  expect(w.git_("rev-parse", `${re2}^`).trim()).toBe(w.conversion);
  expect((await revList(w.git, ["HEAD"])).map((r) => r.sha)).not.toContain(c1);
});

test("changeMany signs several scopes in one commit", async () => {
  const w = await chainWorld();
  const { commit, manifests } = await w.changeMany({ edit: (root) => { setTitle("both")(root); writeFileSync(join(root, "notes.txt"), "org"); }, links: [{ scope: "org", signer: "dev1" }, { scope: "team:widgets", signer: "dev2" }] });
  expect(manifests.map((m) => [m.body.scope, m.body.seq, m.body.signer.username])).toEqual([["org", 2, "dev1"], ["team:widgets", 2, "dev2"]]);
  expect(await w.manifest("org", commit)).toEqual(manifests[0]!);
  expect(await w.manifest("team:widgets", commit)).toEqual(manifests[1]!);
});
