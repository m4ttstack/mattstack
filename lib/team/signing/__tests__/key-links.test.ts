import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { commitSigned } from "../commit-signed.ts";
import { resignScopesSignedBy, selfServiceKeyLink } from "../key-links.ts";
import { KEYS_REL } from "../manifest.ts";
import type { Signer } from "../sshsig.ts";
import { loadTrustRecord } from "../trust-store.ts";
import { walk } from "../walk.ts";
import { chainWorld, rolesEdit, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, walkToHead } from "./records.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

const keysAt = (w: ChainWorld, commit = "HEAD") => JSON.parse(w.git_("show", `${commit}:${KEYS_REL}`)) as Record<string, string[]>;
const bare = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(" ");

async function outcomesElsewhere(w: ChainWorld) {
  return (await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live })).outcomes;
}

const link = (w: ChainWorld, signer: Signer, username: string, dropKeys?: string[]) =>
  selfServiceKeyLink({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch)!, signer, username, publicKey: signer.publicKey, ...(dropKeys ? { dropKeys } : {}) });

describe("self-service key links", () => {
  test("register adds the key by a self-service link that other Macs accept", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const laptop = await w.newKey("dev1", { onForge: true });
    const sha = await link(w, laptop, "dev1");
    expect(sha).toBe(headOf(w));
    expect(keysAt(w).dev1!.map(bare)).toEqual([bare(w.signers.dev1!.publicKey), bare(laptop.publicKey)]);
    const m = await w.manifest("org");
    expect(m.body.signer.fingerprint).toBe(laptop.fingerprint);
    expect((await outcomesElsewhere(w)).org?.kind).toBe("accepted");
  });

  test("reset swaps the key by a self-service link signed with the new key", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const old = w.signers.dev1!;
    const fresh = await w.newKey("dev1", { onForge: true });
    await link(w, fresh, "dev1", [old.publicKey]);
    expect(keysAt(w).dev1!.map(bare)).toEqual([bare(fresh.publicKey)]);
    expect((await w.manifest("org")).body.signer.fingerprint).toBe(fresh.fingerprint);
    expect((await outcomesElsewhere(w)).org?.kind).toBe("accepted");
  });

  test("a sole owner can reset with no other admin", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; r.teams.widgets = { owners: [] }; }), signer: "owner1" });
    await walkToHead(w);
    const fresh = await w.newKey("owner1", { onForge: true });
    await link(w, fresh, "owner1", [w.signers.owner1!.publicKey]);
    expect(keysAt(w).owner1!.map(bare)).toEqual([bare(fresh.publicKey)]);
    expect((await outcomesElsewhere(w)).org?.kind).toBe("accepted");
  });

  test("a reset re-signs the scopes the old key last signed, so another Mac never sees stale signer", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("by dev2"), signer: "dev2" });
    await walkToHead(w);
    const old = w.signers.dev2!;
    const fresh = await w.newKey("dev2", { onForge: true });
    await link(w, fresh, "dev2", [old.publicKey]);
    const resigned = await resignScopesSignedBy({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch)!, signer: fresh, fingerprint: old.fingerprint });
    expect(resigned).toEqual(["team:widgets"]);
    expect((await w.manifest("team:widgets")).body.signer.fingerprint).toBe(fresh.fingerprint);
    w.live.setKeyListed("dev2", "no", old.publicKey);
    const outcomes = await outcomesElsewhere(w);
    expect(outcomes["team:widgets"]?.kind).toBe("accepted");
    expect(outcomes.org?.kind).toBe("accepted");
  });

  test("a self-service link that also edits roles is refused", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const fresh = await w.newKey("dev2", { onForge: true });
    // A team owner's link that touches roles is no self-service link, so their rt holds it.
    rolesEdit((r) => { r.admins.push("dev2"); })(w.root);
    const keys = keysAt(w);
    keys.dev2 = [...(keys.dev2 ?? []), fresh.publicKey];
    await Bun.write(`${w.root}/${KEYS_REL}`, `${JSON.stringify(keys, null, 2)}\n`);
    w.git_("add", "-A");
    const r = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: fresh, identity: w.identity, branch: w.branch, message: "roles and key", live: w.live });
    expect(r.held.map((h) => h.scope)).toContain("org");
    // The verb itself carries only the key entry, whatever else is staged.
    const before = headOf(w);
    await link(w, fresh, "dev2");
    expect(w.git_("diff", "--name-only", before, "HEAD").trim().split("\n").sort()).toEqual([KEYS_REL, "mattstack/manifest.json"].sort());
    expect((await outcomesElsewhere(w)).org?.kind).toBe("accepted");
  });

  test("a person who holds no role is refused", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const fresh = await w.newKey("dev3", { onForge: true });
    await expect(link(w, fresh, "dev3")).rejects.toThrow("dev3 holds no role");
  });
});
