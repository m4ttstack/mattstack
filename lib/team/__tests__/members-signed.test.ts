import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { removeSignerInSignedOrg } from "../members.ts";
import { KEYS_REL, manifestPath } from "../signing/manifest.ts";
import { walk } from "../signing/walk.ts";
import { chainWorld, setTitle } from "../signing/__tests__/chain-world.ts";
import { conversionState, headOf, walkToHead } from "../signing/__tests__/records.ts";
import { cleanupOrgWorlds } from "./org-world.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

describe("removing a person from a signed org", () => {
  test("removing the last signer of a team re-signs that team and deletes their key entry in one commit", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("by dev2"), signer: "dev2" });
    await walkToHead(w);
    const r = await removeSignerInSignedOrg(w.p, "acme", "dev2", { signing: { signer: async () => w.signers.dev1!, live: async () => w.live } });
    expect(r?.commit).toBe(headOf(w));
    expect(r?.held).toEqual([]);
    const changed = w.git_("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort();
    expect(changed).toEqual([KEYS_REL, manifestPath("org"), "mattstack/org/settings.org.jsonc", manifestPath("team:widgets")].sort());
    const keys = JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>;
    expect(keys.dev2).toBeUndefined();
    const store = JSON.parse(w.git_("show", "HEAD:mattstack/org/settings.org.jsonc"));
    expect(store["mattstack.org"].teams.widgets.owners).toEqual([]);
    expect((await w.manifest("team:widgets")).body.signer.username).toBe("dev1");
    const outcomes = (await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live })).outcomes;
    expect(outcomes.org?.kind).toBe("accepted");
    expect(outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("an admin removing an org owner is refused before anything is written", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const store = w.git_("show", "HEAD:mattstack/org/settings.org.jsonc");
    const before = headOf(w);
    await expect(removeSignerInSignedOrg(w.p, "acme", "owner1", { signing: { signer: async () => w.signers.dev1!, live: async () => w.live } })).rejects.toMatchObject({ code: "members-remove-owner" });
    expect(headOf(w)).toBe(before);
    expect(w.git_("status", "--porcelain")).toBe("");
    expect(w.git_("show", "HEAD:mattstack/org/settings.org.jsonc")).toBe(store);
  });

  test("an unsigned org is left to the daemon's commit, as before", async () => {
    const { orgWorld } = await import("./org-world.ts");
    const w = orgWorld();
    expect(await removeSignerInSignedOrg(w.p, "acme", "dev2")).toBeNull();
  });
});
