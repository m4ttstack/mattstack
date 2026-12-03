import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { manifestHash, manifestPath, serializeManifest } from "../manifest.ts";
import { MAX_FILE_BYTES, scopesAt } from "../scopes.ts";
import { signScope } from "../sign-scope.ts";
import type { Signer } from "../sshsig.ts";
import type { AcceptedLink, Outcome, ScopeId, TrustState } from "../types.ts";
import { walk, type Choice } from "../walk.ts";
import { chainWorld, keysEdit, rolesEdit, setTitle, type ChainWorld } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

// Every test here runs walks over real git and ssh-keygen; a loaded Mac or CI runner takes them past bun's 5 s default.
setDefaultTimeout(30_000);

const noteEdit = (text: string) => (root: string) => writeFileSync(join(root, "notes.txt"), text);
const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();
const treeOf = (w: ChainWorld, c: string) => w.git_("rev-parse", `${c}^{tree}`).trim();

async function link(w: ChainWorld, scope: ScopeId, commit: string): Promise<AcceptedLink> {
  const m = await w.manifest(scope, commit);
  return { manifestHash: manifestHash(m), seq: m.body.seq, commit };
}

async function initial(w: ChainWorld): Promise<TrustState> {
  return { start: w.conversion, mark: w.conversion, foreign: [], scopes: { org: await link(w, "org", w.conversion), "team:widgets": await link(w, "team:widgets", w.conversion) }, anchored: {} };
}

async function run(w: ChainWorld, o: { state?: TrustState; tip?: string; choices?: Choice[] } = {}) {
  return walk({ git: w.git, identity: w.identity, branch: w.branch, state: o.state ?? (await initial(w)), tip: o.tip ?? head(w), live: w.live, choices: o.choices });
}

/** [kind, seq of the accepted link or of `at`] */
function ks(o: Outcome | undefined): [string, number | null] {
  if (o === undefined) return ["none", null];
  if (o.kind === "accepted") return [o.kind, o.link.seq];
  if (o.kind === "rewound") return [o.kind, null];
  return [o.kind, o.at?.seq ?? null];
}

/** Commits an edit with a manifest signed for another branch, continuing the scope's chain. */
async function signForBranch(w: ChainWorld, o: { scope: ScopeId; branch: string; signer: Signer; edit: (root: string) => void }): Promise<string> {
  const prev = await w.manifest(o.scope);
  o.edit(w.root);
  w.git_("add", "-A");
  const snap = (await scopesAt(w.git, w.git_("write-tree").trim())).get(o.scope)!;
  const m = await signScope({ org: w.identity, branch: o.branch, scope: o.scope, prev, entries: snap.entries, signer: o.signer });
  return w.tamper((root) => writeFileSync(join(root, manifestPath(o.scope)), serializeManifest(m)));
}

describe("membership at the signed layout", () => {
  test("a team owner's own signed roster move reads as tampered; the same move by an admin is accepted", async () => {
    const w = await chainWorld();
    const roster = (teams: string[]) => (root: string) => {
      const path = join(root, "mattstack/org/settings.org.jsonc");
      const store = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      store["mattstack.roster"] = [{ username: "dev3", teams }];
      writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`);
    };
    await w.change({ scope: "org", edit: roster(["widgets"]), signer: "dev2" });
    expect(ks((await run(w)).outcomes.org)[0]).toBe("tampered");
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "org", edit: roster(["widgets"]), signer: "dev1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });
});

describe("chains", () => {
  test("a valid chain is accepted to the tip", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" });
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 3]);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 1]);
    expect(r.state.mark).toBe(tip);
    expect(r.state.scopes["team:widgets"]).toEqual(await link(w, "team:widgets", tip));
    expect(r.mergesDecided).toEqual([]);
  });

  test("Carol made admin at seq 2 can sign seq 3", async () => {
    const w = await chainWorld();
    const carol = await w.addSigner("carol");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.admins.push("carol"); })(root); keysEdit((k) => { k.carol = [carol.publicKey]; })(root); }, signer: "dev1" });
    await w.change({ scope: "org", edit: noteEdit("carol"), signer: "carol" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 3]);
  });

  test("Mallory demoted at seq 2 cannot sign seq 3", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" });
    await w.change({ scope: "org", edit: noteEdit("mallory"), signer: "dev1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 2]);
  });

  test("a demoted admin's M2' pushed after the genuine M2 loses the fork", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" });
    await w.change({ scope: "org", edit: noteEdit("mallory"), signer: "dev1", prev: m1 });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["tampered", 2]);
  });

  test("a hand edit with no re-sign is tampered", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("evil"));
    const o = (await run(w)).outcomes["team:widgets"]!;
    expect(ks(o)).toEqual(["tampered", 1]);
    expect(o.kind === "tampered" && o.reason).toMatch(/files/);
  });

  test("an older manifest re-committed byte-for-byte at the tip is tampered", async () => {
    const w = await chainWorld();
    const c2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    await w.change({ scope: "team:widgets", edit: setTitle("3"), signer: "dev2" });
    await w.tamper(() => w.git_("checkout", c2, "--", "mattstack/teams/widgets"));
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", 3]);
  });

  test("a forged tip with a junk prev keeps the legitimate links behind it", async () => {
    const w = await chainWorld();
    const { manifest: m2 } = await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    await w.change({ scope: "team:widgets", edit: setTitle("forged"), signer: "dev2", prev: { ...m2, sig: `${m2.sig}x` } });
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["tampered", 2]);
  });

  test("a replayed manifest from a trial branch is tampered", async () => {
    const w = await chainWorld();
    await signForBranch(w, { scope: "team:widgets", branch: "trial", signer: w.signers.dev2, edit: setTitle("trial") });
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });

  test("a scope whose manifest is gone at the tip is tampered", async () => {
    const w = await chainWorld();
    await w.tamper(() => w.git_("rm", "-q", manifestPath("team:widgets")));
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });
});

describe("live checks at the tip", () => {
  test("forge down at the tip is unverifiable and the link is accepted on a later walk", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    w.live.setKeyListed("dev2", "unknown");
    const first = await run(w);
    expect(ks(first.outcomes["team:widgets"])).toEqual(["unverifiable", 1]);
    expect(first.state.scopes["team:widgets"]!.seq).toBe(1);
    expect(first.state.mark).toBe(head(w));
    w.live.setKeyListed("dev2", "yes");
    const again = await run(w, { state: first.state });
    expect(ks(again.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    await w.change({ scope: "team:widgets", edit: setTitle("3"), signer: "dev2" });
    w.live.setKeyListed("dev2", "unknown");
    const later = await run(w, { state: first.state });
    // seq 2 was first accepted in this walk too, so with dev2's access unreadable it is not kept either.
    expect(ks(later.outcomes["team:widgets"])).toEqual(["unverifiable", 1]);
  });

  test("a tip signer who lost push access is stale-signer, not tampered", async () => {
    const w = await chainWorld();
    const tip = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    w.live.setPushAccess("dev2", "no");
    const o = (await run(w)).outcomes["team:widgets"]!;
    expect(ks(o)).toEqual(["stale-signer", 1]);
    expect(o.kind === "stale-signer" && o.tip).toBe(tip);
  });

  test("a tip signer whose push access this Mac cannot read is judged on the key alone", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    w.live.setPushAccess("dev2", "unreadable");
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });

  test("a tip link already accepted on an earlier walk is not checked again", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    const first = await run(w);
    w.live.setPushAccess("dev2", "no");
    expect(ks((await run(w, { state: first.state })).outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });
});

describe("key directory and forge-vouched links", () => {
  test("a self-service key link with the new key listed is accepted", async () => {
    const w = await chainWorld();
    const fresh = await w.newKey("dev2", { onForge: true });
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, fresh.publicKey]; }), signer: fresh });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });

  test("a self-service link signed by a listed key, removing a lost Mac's key, needs no forge key lookup", async () => {
    const w = await chainWorld();
    const lost = await w.newKey("dev2", { onForge: true });
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, lost.publicKey]; }), signer: "owner1" });
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [w.signers.dev2.publicKey]; }), signer: "dev2" });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 3]);
    expect(w.live.calls).not.toContain("forgeKeys dev2");
  });

  test("a self-service link whose key the forge no longer lists, vouched by a later link, is cant-bridge", async () => {
    const w = await chainWorld();
    const gone = await w.newKey("dev2");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, gone.publicKey]; }), signer: gone });
    await w.change({ scope: "org", edit: noteEdit("later"), signer: "dev1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["cant-bridge", 1]);
  });

  test("a vouching check that cannot be read holds as unverifiable, not tampered", async () => {
    const w = await chainWorld();
    const gone = await w.newKey("dev2");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, gone.publicKey]; }), signer: gone });
    await w.change({ scope: "org", edit: noteEdit("later"), signer: gone });
    let asked = 0;
    const live = Object.assign(Object.create(Object.getPrototypeOf(w.live)), w.live, {
      forgeKeys: async (username: string) => (username === "dev2" && ++asked > 1 ? ("unknown" as const) : w.live.forgeKeys(username)),
    });
    const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await initial(w), tip: head(w), live });
    expect(ks(r.outcomes.org)).toEqual(["unverifiable", 1]);
  });

  test("a forged self-service link under someone else's name with nothing vouching for it is tampered", async () => {
    const w = await chainWorld();
    const forged = await w.newKey("dev2");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, forged.publicKey]; }), signer: forged });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
    await w.change({ scope: "org", edit: noteEdit("on top"), signer: forged });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("an admin's key under the org owner's name is tampered", async () => {
    const w = await chainWorld();
    const planted = await w.newKey("owner1");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.owner1 = [...k.owner1!, planted.publicKey]; }), signer: "dev1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("a promotion keeping an unlisted key is tampered at the tip", async () => {
    const w = await chainWorld();
    const planted = await w.newKey("dev1");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners.push("dev1"); })(root); keysEdit((k) => { k.dev1 = [...k.dev1!, planted.publicKey]; })(root); }, signer: "owner1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("a promotion whose new owner's keys are all listed is accepted", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.owners.push("dev1"); }), signer: "owner1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });
});

describe("recovery", () => {
  async function recoveryWorld() {
    const w = await chainWorld();
    const rescuer = await w.addSigner("rescuer");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["rescuer"]; r.admins = []; })(root); keysEdit((k) => { k.rescuer = [rescuer.publicKey]; })(root); }, signer: "rescuer" });
    w.live.setPushAccess("owner1", "no");
    w.live.setPushAccess("dev1", "no");
    return w;
  }

  test("a recovery link is accepted only when the signer is repo admin and no prior owner has push access", async () => {
    const w = await recoveryWorld();
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
    w.live.setPushAccess("owner1", "yes");
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("a recovery link whose signer is not a repo admin is tampered, even before the tip", async () => {
    const w = await recoveryWorld();
    await w.change({ scope: "org", edit: noteEdit("after recovery"), signer: "rescuer" });
    w.live.setRepoAdmin("rescuer", "no");
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("a recovery link on a Mac that cannot read permissions is cant-bridge", async () => {
    const w = await recoveryWorld();
    w.live.setPushAccess("owner1", "unreadable");
    expect(ks((await run(w)).outcomes.org)).toEqual(["cant-bridge", 1]);
  });

  test("a recovery link during a forge outage is unverifiable", async () => {
    const w = await recoveryWorld();
    w.live.setRepoAdmin("rescuer", "unknown");
    expect(ks((await run(w)).outcomes.org)).toEqual(["unverifiable", 1]);
  });
});

describe("team scopes", () => {
  test("a team listed only by a tampered org link is not a scope; one dropped by it still is", async () => {
    const w = await chainWorld();
    await w.tamper((root) => { rolesEdit((r) => { r.teams = { gadgets: { owners: ["dev3"] } }; })(root); setTitle("g", "gadgets")(root); });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["tampered", 1]);
    expect(r.outcomes["team:gadgets"]).toBeUndefined();
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 1]);
  });

  test("a team link signed by a removed owner after the removal is tampered", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets!.owners = []; }), signer: "owner1" });
    await w.change({ scope: "team:widgets", edit: setTitle("late"), signer: "dev2" });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 2]);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });

  test("a team link waits while the org scope ahead of it is tampered", async () => {
    const w = await chainWorld();
    await w.tamper(noteEdit("evil"));
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["tampered", 1]);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["waiting", 1]);
  });

  test("a team owner's link made while the org scope sat tampered is judged by the last good org state", async () => {
    const w = await chainWorld();
    await w.tamper(rolesEdit((r) => { r.teams.widgets!.owners = []; }));
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    await w.change({ scope: "org", edit: () => w.git_("checkout", w.conversion, "--", "mattstack/org/settings.org.jsonc"), signer: "owner1" });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 2]);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });

  test("first acceptance of a team scope walks from seq 1", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    await w.change({ scope: "team:widgets", edit: setTitle("3"), signer: "dev2" });
    const state = await initial(w);
    delete state.scopes["team:widgets"];
    expect(ks((await run(w, { state })).outcomes["team:widgets"])).toEqual(["accepted", 3]);
  });

  test("a team created by an org link and signed in the same commit is judged by that org link", async () => {
    const w = await chainWorld();
    await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; })(root); setTitle("g", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 2]);
    expect(ks(r.outcomes["team:gadgets"])).toEqual(["accepted", 1]);
  });

  test("an owner removed by an org link cannot sign a team link in the same commit", async () => {
    const w = await chainWorld();
    await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.widgets!.owners = []; })(root); setTitle("same commit")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:widgets", signer: "dev2" }] });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 2]);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });
});

describe("merges and rewrites", () => {
  test("a decided merge with foreign content is tampered and listed in mergesDecided", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", `${w.conversion}^`);
    const b = await w.tamper((root) => { mkdirSync(join(root, "mattstack/teams/widgets"), { recursive: true }); writeFileSync(join(root, "mattstack/teams/widgets/evil.md"), "evil"); });
    const merge = await w.mergeOnTop({ first: b, second: c1 });
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", 2]);
    expect(r.mergesDecided).toEqual([merge]);
    expect(r.state.foreign).toContain(b);
  });

  test("a back-dated team link on a merge's foreign side never counts", async () => {
    const w = await chainWorld();
    const c2 = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets!.owners = []; }), signer: "owner1" })).commit;
    const state: TrustState = { ...(await initial(w)), mark: c2, scopes: { org: await link(w, "org", c2), "team:widgets": await link(w, "team:widgets", w.conversion) } };
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("back-dated"), signer: "dev2" })).commit;
    const merge = await w.mergeOnTop({ first: b, second: c2 });
    const r = await run(w, { state });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", 1]);
    expect(r.mergesDecided).toEqual([merge]);
  });

  test("an undecided merge is cant-bridge and the mark stays before the split", async () => {
    const w = await chainWorld();
    const a = (await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("b"), signer: "dev2" })).commit;
    await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    await w.change({ scope: "team:widgets", edit: setTitle("after"), signer: "dev2" });
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["cant-bridge", 1]);
    expect(ks(r.outcomes.org)).toEqual(["accepted", 1]);
    expect(r.state.mark).toBe(w.conversion);
  });

  test("a sibling merge resolved by the push record walks on; an owner's merge choice resolves an undecided one", async () => {
    const w = await chainWorld();
    const a = (await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = await w.tamper(noteEdit("b"));
    const merge = await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    w.live.setWasTip(a, "yes");
    w.live.setWasTip(b, "no");
    const decided = await run(w);
    expect(ks(decided.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    expect(decided.mergesDecided).toEqual([merge]);
    w.live.setWasTip(a, "unreadable");
    w.live.setWasTip(b, "unreadable");
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["cant-bridge", 1]);
    const chosen = await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: a }] });
    expect(ks(chosen.outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });

  test("a demotion that was the tip is not undone by a merge of sides that never were", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    const a1 = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" })).commit;
    const a2 = await w.tamper(noteEdit("a2"));
    w.git_("reset", "-q", "--hard", w.conversion);
    const y = await w.tamper(noteEdit("y"));
    await w.mergeOnTop({ first: a2, second: y, tree: treeOf(w, a2) });
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = ["dev1"]; }), signer: "dev1", prev: m1 });
    w.live.setWasTip(a1, "yes");
    w.live.setWasTip(a2, "no");
    w.live.setWasTip(y, "no");
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 2]);
  });

  test("an owner's fork choice picks the later side of a fork", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("team:widgets");
    await w.change({ scope: "team:widgets", edit: setTitle("first"), signer: "dev2" });
    const later = (await w.change({ scope: "team:widgets", edit: setTitle("second"), signer: "dev2", prev: m1 })).commit;
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["tampered", 2]);
    expect(ks((await run(w, { choices: [{ scope: "team:widgets", kind: "fork", keep: later }] })).outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });

  test("a first acceptance needing a link before a relocated mark is cant-bridge", async () => {
    const w = await chainWorld();
    const c2 = (await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; })(root); setTitle("g1", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] })).commit;
    const c3 = (await w.changeMany({ edit: (root) => { noteEdit("3")(root); setTitle("g2", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] })).commit;
    const state: TrustState = { ...(await initial(w)), mark: c3, scopes: { org: await link(w, "org", c3), "team:widgets": await link(w, "team:widgets", w.conversion) } };
    await w.rewrite([w.conversion, c2, c3]);
    const r = await run(w, { state });
    // The walk is pinned by gadgets (below), so the org reports no advance and holds at the link it came in with.
    expect(ks(r.outcomes.org)).toEqual(["cant-bridge", 3]);
    expect(ks(r.outcomes["team:gadgets"])).toEqual(["cant-bridge", null]);
    // gadgets is listed at the relocated start with no link here, so the walk returns the trust state unchanged (see "after a rewrite").
    expect(r.state).toEqual(state);
  });

  test("a rewrite that drops an accepted manifest is rewound", async () => {
    const w = await chainWorld();
    const t2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const state: TrustState = { ...(await initial(w)), mark: t2, scopes: { org: await link(w, "org", w.conversion), "team:widgets": await link(w, "team:widgets", t2) } };
    await w.rewrite([w.conversion]);
    const r = await run(w, { state });
    expect(r.outcomes["team:widgets"]).toEqual({ kind: "rewound" });
    expect(r.outcomes.org).toEqual({ kind: "rewound" });
    expect(r.state).toEqual(state);
  });
});

describe("a signature check that cannot run", () => {
  test("holds as unverifiable, never tampered", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    const stub = join(w.home, "stub-bin");
    mkdirSync(stub);
    writeFileSync(join(stub, "ssh-keygen"), "#!/bin/sh\nexit 143\n");
    chmodSync(join(stub, "ssh-keygen"), 0o755);
    symlinkSync(Bun.which("git")!, join(stub, "git"));
    const prior = process.env.PATH;
    process.env.PATH = stub;
    try {
      const r = await run(w);
      expect(ks(r.outcomes["team:widgets"])).toEqual(["unverifiable", 1]);
    } finally {
      process.env.PATH = prior;
    }
  });
});

describe("review round 1", () => {
  test("an older manifest re-committed with other bytes is the same link: tampered, and a later losing fork stays lost", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" });
    await w.tamper((root) => { w.git_("checkout", w.conversion, "--", "mattstack/org/settings.org.jsonc"); writeFileSync(join(root, manifestPath("org")), `${JSON.stringify(m1)}\n`); });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 2]);
    await w.change({ scope: "org", edit: noteEdit("mallory"), signer: "dev1", prev: m1 });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 2]);
  });

  test("a starting link whose tree was hand edited is never used as the org state", async () => {
    const w = await chainWorld();
    const t = await w.tamper((root) => { rolesEdit((r) => { r.admins.push("dev3"); })(root); keysEdit((k) => { k.dev3 = [w.signers.dev3.publicKey]; })(root); });
    const m = (await w.change({ scope: "org", edit: noteEdit("member"), signer: "dev3" })).commit;
    const anchoredAtT: TrustState = { ...(await initial(w)), start: t, mark: t };
    expect(ks((await run(w, { state: anchoredAtT, tip: m })).outcomes.org)[0]).toBe("cant-bridge");
    await w.rewrite([t, m], { onto: `${w.conversion}^` });
    expect((await run(w)).outcomes.org!.kind).not.toBe("accepted");
  });

  test("an owner's revert of a forged self-service link is accepted", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    const forged = await w.newKey("dev2");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, forged.publicKey]; }), signer: forged });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
    await w.change({ scope: "org", edit: () => w.git_("checkout", w.conversion, "--", "mattstack/org/keys.json"), signer: "owner1", prev: m1 });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });

  test("an owner's revert of a recovery-shaped link by someone who is not a repo admin is accepted", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    const intruder = await w.addSigner("intruder");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["intruder"]; })(root); keysEdit((k) => { k.intruder = [intruder.publicKey]; })(root); }, signer: "intruder" });
    w.live.setRepoAdmin("intruder", "no");
    await w.change({ scope: "org", edit: () => w.git_("checkout", w.conversion, "--", "mattstack/org/settings.org.jsonc", "mattstack/org/keys.json"), signer: "owner1", prev: m1 });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });

  test("a held scope whose accepted link is not in the walked history keeps it in the trust state", async () => {
    const w = await chainWorld();
    const ghost: AcceptedLink = { manifestHash: "0".repeat(64), seq: 5, commit: w.conversion };
    const state = await initial(w);
    state.scopes["team:widgets"] = ghost;
    const r = await run(w, { state });
    expect(r.outcomes["team:widgets"]).toMatchObject({ kind: "cant-bridge", at: ghost });
    expect(r.state.scopes["team:widgets"]).toEqual(ghost);
  });

  test("a merge choice resolves the line for every scope, and the returned state walks on without it", async () => {
    const w = await chainWorld();
    const a = (await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = await w.tamper(noteEdit("b"));
    await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    w.live.setWasTip(a, "unreadable");
    w.live.setWasTip(b, "unreadable");
    const chosen = await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: a }] });
    expect(ks(chosen.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    expect(chosen.state.foreign).toContain(b);
    expect(chosen.state.mark).toBe(head(w));
    const again = await run(w, { state: chosen.state });
    expect(ks(again.outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });

  test("a team whose first link is before the start the Mac walks from is cant-bridge, not tampered", async () => {
    const w = await chainWorld();
    await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; })(root); setTitle("g1", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] });
    const c3 = (await w.changeMany({ edit: (root) => { noteEdit("3")(root); setTitle("g2", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] })).commit;
    const state: TrustState = { start: c3, mark: c3, foreign: [], scopes: { org: await link(w, "org", c3), "team:widgets": await link(w, "team:widgets", w.conversion) }, anchored: {} };
    expect(ks((await run(w, { state })).outcomes["team:gadgets"])).toEqual(["cant-bridge", null]);
  });

  test("a later link further down the chain can vouch for a forge-vouched link", async () => {
    const w = await chainWorld();
    const k2 = await w.newKey("dev1");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev1 = [...k.dev1!, k2.publicKey]; }), signer: k2 });
    await w.change({ scope: "org", edit: noteEdit("g"), signer: k2 });
    await w.change({ scope: "org", edit: noteEdit("h"), signer: "dev1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["cant-bridge", 1]);
  });

  test("two fork choices on one scope resolve both forks in one walk", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("team:widgets");
    await w.change({ scope: "team:widgets", edit: setTitle("2a"), signer: "dev2" });
    const c3 = await w.change({ scope: "team:widgets", edit: setTitle("2b"), signer: "dev2", prev: m1 });
    await w.change({ scope: "team:widgets", edit: setTitle("3a"), signer: "dev2", prev: c3.manifest });
    const c5 = (await w.change({ scope: "team:widgets", edit: setTitle("3b"), signer: "dev2", prev: c3.manifest })).commit;
    const r = await run(w, { choices: [{ scope: "team:widgets", kind: "fork", keep: c3.commit }, { scope: "team:widgets", kind: "fork", keep: c5 }] });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 3]);
  });
});


describe("review round 2", () => {
  test("an owner's merge pick decides only the undecided merge; an earlier merge keeps the push record's answer", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("a1"), signer: "dev2" });
    const a1b = (await w.change({ scope: "team:widgets", edit: setTitle("a1b"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b0 = await w.tamper(noteEdit("b0"));
    const m0 = await w.mergeOnTop({ first: a1b, second: b0, tree: treeOf(w, a1b) });
    w.live.setWasTip(b0, "no");
    const a2 = (await w.change({ scope: "team:widgets", edit: setTitle("a2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", m0);
    const b = await w.tamper(noteEdit("b"));
    await w.mergeOnTop({ first: a2, second: b, tree: treeOf(w, a2) });
    w.live.setWasTip(a2, "unreadable");
    w.live.setWasTip(b, "unreadable");
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["cant-bridge", 3]);
    const chosen = await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: a2 }] });
    expect(ks(chosen.outcomes["team:widgets"])).toEqual(["accepted", 4]);
    expect(chosen.state.foreign).toContain(b);
    expect(chosen.state.foreign).toContain(b0);
    expect(chosen.state.foreign).not.toContain(a1b);
  });

  test("a merge inside the kept side keeps the push record's answer under an owner's merge pick", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("x1"), signer: "dev2" });
    const x2 = (await w.change({ scope: "team:widgets", edit: setTitle("x2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const y = await w.tamper(noteEdit("y"));
    await w.mergeOnTop({ first: x2, second: y, tree: treeOf(w, x2) });
    w.live.setWasTip(y, "no");
    const a2 = (await w.change({ scope: "team:widgets", edit: setTitle("a2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = await w.tamper(noteEdit("b"));
    await w.mergeOnTop({ first: a2, second: b, tree: treeOf(w, a2) });
    w.live.setWasTip(a2, "unreadable");
    w.live.setWasTip(b, "unreadable");
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["cant-bridge", 1]);
    const chosen = await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: a2 }] });
    expect(ks(chosen.outcomes["team:widgets"])).toEqual(["accepted", 4]);
    expect(chosen.state.foreign).toContain(y);
    expect(chosen.state.foreign).toContain(b);
    expect(chosen.state.foreign).not.toContain(x2);
  });

  test("an anchor-only org that holds keeps nothing in the trust state's scopes", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" });
    const state: TrustState = { start: w.conversion, mark: w.conversion, foreign: [], scopes: { "team:widgets": await link(w, "team:widgets", w.conversion) }, anchored: { org: { manifestHash: "f".repeat(64), seq: 1 } } };
    const r = await run(w, { state });
    expect(r.outcomes.org).toMatchObject({ kind: "cant-bridge", at: null });
    expect(r.state.scopes.org).toBeUndefined();
  });
});

describe("final review", () => {
  const deep = `{"a": ${"[".repeat(200000)}${"]".repeat(200000)}}`;

  test("a keyless junk link beside hostile store, marker or oversized bytes is tampered, and the owner's revert is accepted", async () => {
    // The junk link parses (valid armor), so judging it reads the hostile store, marker and keys before any signature check.
    const hostile: Record<string, (root: string) => void> = {
      store: (root) => writeFileSync(join(root, "mattstack/org/settings.org.jsonc"), deep),
      marker: (root) => writeFileSync(join(root, "mattstack/mattstack.jsonc"), deep),
      keys: (root) => writeFileSync(join(root, "mattstack/org/keys.json"), "[".repeat(200000)),
      oversized: (root) => writeFileSync(join(root, "mattstack/org/settings.org.jsonc"), " ".repeat(MAX_FILE_BYTES + 1)),
    };
    for (const [name, edit] of Object.entries(hostile)) {
      const w = await chainWorld();
      const m1 = await w.manifest("org");
      const junk = { body: { ...m1.body, seq: 2, prev: manifestHash(m1), signer: { username: "nobody", fingerprint: "SHA256:x" } }, sig: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n" };
      await w.tamper((root) => {
        edit(root);
        writeFileSync(join(root, manifestPath("org")), serializeManifest(junk));
      });
      expect([name, ks((await run(w)).outcomes.org)]).toEqual([name, ["tampered", 1]]);
      await w.change({ scope: "org", edit: (root) => w.git_("checkout", w.conversion, "--", "mattstack"), signer: "owner1", prev: m1 });
      expect([name, ks((await run(w)).outcomes.org)]).toEqual([name, ["accepted", 2]]);
      cleanupOrgWorlds();
    }
  }, 60_000);

  test("a stale signer's team link under a tampered tip is held at the link before it", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    w.live.setPushAccess("dev2", "no");
    await w.tamper(setTitle("junk"));
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["stale-signer", 1]);
    expect(r.state.scopes["team:widgets"]?.seq).toBe(1);
  });

  test("a stale signer's org link under a tampered tip is held at the link before it", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: noteEdit("by a removed admin"), signer: "dev1" });
    w.live.setPushAccess("dev1", "no");
    await w.tamper(noteEdit("junk"));
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["stale-signer", 1]);
    expect(r.state.scopes.org?.seq).toBe(1);
  });

  test("a stale signer's link under an undecided merge is held at the link before it", async () => {
    const w = await chainWorld();
    const s1 = (await w.change({ scope: "team:widgets", edit: setTitle("stale"), signer: "dev2" })).commit;
    w.live.setPushAccess("dev2", "no");
    const a = await w.tamper(setTitle("a-junk"));
    w.git_("reset", "-q", "--hard", s1);
    const b = await w.tamper(setTitle("b-junk"));
    await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    w.live.setWasTip(a, "unreadable");
    w.live.setWasTip(b, "unreadable");
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["stale-signer", 1]);
    expect(r.state.scopes["team:widgets"]?.seq).toBe(1);
  });

  test("a recovery-shaped link a member's Mac cannot judge does not hold back the owner's revert", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    const intruder = await w.addSigner("intruder");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["intruder"]; })(root); keysEdit((k) => { k.intruder = [intruder.publicKey]; })(root); }, signer: "intruder" });
    await w.change({ scope: "org", edit: () => w.git_("checkout", w.conversion, "--", "mattstack/org/settings.org.jsonc", "mattstack/org/keys.json"), signer: "owner1", prev: m1 });
    w.live.setRepoAdmin("intruder", "unreadable");
    for (const u of ["owner1", "dev1"]) w.live.setPushAccess(u, "unreadable");
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });

  test("a forged self-service link vouched by a later link does not hold back the owner's revert", async () => {
    const w = await chainWorld();
    const m1 = await w.manifest("org");
    const forged = await w.newKey("dev1");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev1 = [...k.dev1!, forged.publicKey]; }), signer: forged });
    await w.change({ scope: "org", edit: noteEdit("vouch"), signer: "dev2" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["cant-bridge", 1]);
    await w.change({ scope: "org", edit: (root) => { w.git_("checkout", w.conversion, "--", "mattstack/org/keys.json"); rmSync(join(root, "notes.txt")); }, signer: "owner1", prev: m1 });
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
    await w.change({ scope: "team:widgets", edit: setTitle("later"), signer: "dev2" });
    const r = await run(w);
    expect([ks(r.outcomes.org), ks(r.outcomes["team:widgets"])]).toEqual([["accepted", 2], ["accepted", 2]]);
  });

  test("a team removed and created again is walked from its new first link", async () => {
    const w = await chainWorld();
    await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; })(root); setTitle("g1", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] });
    await w.change({ scope: "team:gadgets", edit: setTitle("g2", "gadgets"), signer: "dev2" });
    const before = await run(w);
    expect(ks(before.outcomes["team:gadgets"])).toEqual(["accepted", 2]);
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.gadgets; })(root); rmSync(join(root, "mattstack/teams/gadgets"), { recursive: true }); }, signer: "owner1" });
    const mid = await run(w, { state: before.state });
    expect(mid.state.scopes["team:gadgets"]).toBeUndefined();
    await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.gadgets = { owners: ["dev1"] }; })(root); setTitle("brand new", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev1", prev: null }] });
    for (const state of [await initial(w), mid.state, before.state]) expect(ks((await run(w, { state })).outcomes["team:gadgets"])).toEqual(["accepted", 1]);
  });

  test("an anchored entry for a team the accepted org state removed is dropped, so a later rewrite still relocates", async () => {
    const w = await chainWorld();
    const st = await initial(w);
    st.anchored = { "team:widgets": { manifestHash: st.scopes["team:widgets"]!.manifestHash, seq: 1 }, org: { manifestHash: st.scopes.org!.manifestHash, seq: 1 } };
    const c2 = (await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.teams = {}; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" })).commit;
    const s1 = await run(w, { state: st });
    expect(Object.keys(s1.state.anchored)).toEqual(["org"]);
    await w.rewrite([w.conversion, c2]);
    expect(ks((await run(w, { state: s1.state })).outcomes.org)).toEqual(["accepted", 2]);
  });

  test("a team's starting link whose files were edited where it first appears is never used", async () => {
    const w = await chainWorld();
    const t = await w.tamper((root) => writeFileSync(join(root, "mattstack/teams/widgets/evil.md"), "evil pack text"));
    const widgets = await link(w, "team:widgets", w.conversion);
    const state: TrustState = { start: t, mark: t, foreign: [], scopes: { org: await link(w, "org", w.conversion) }, anchored: { "team:widgets": { manifestHash: widgets.manifestHash, seq: 1 } } };
    await w.tamper((root) => rmSync(join(root, "mattstack/teams/widgets/evil.md")));
    const r = await run(w, { state });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["cant-bridge", null]);
    expect(r.state.scopes["team:widgets"]).toBeUndefined();
  });

  test("relocation finds a rewritten commit that fixes only files under the accepted manifests", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const state: TrustState = { ...(await initial(w)), mark: c1, scopes: { org: await link(w, "org", w.conversion), "team:widgets": await link(w, "team:widgets", c1) } };
    const x = await w.tamper(setTitle("junk"));
    const y = await w.tamper(() => w.git_("checkout", c1, "--", "mattstack/teams/widgets"));
    const out = await w.rewrite([w.conversion, x, y], { onto: `${w.conversion}^` });
    const r = await run(w, { state });
    expect([ks(r.outcomes.org), ks(r.outcomes["team:widgets"])]).toEqual([["accepted", 1], ["accepted", 2]]);
    expect(r.state.start).toBe(out[2]!);
  });

  test("the live checks get a directory key without its comment", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [`${w.signers.dev2.publicKey} laptop`]; }), signer: "owner1" });
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["accepted", 2]);
  });

  test("a merge whose tree carries a valid link from its foreign side counts it at the merge", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: noteEdit("x"), signer: "owner1" })).commit;
    const state: TrustState = { ...(await initial(w)), mark: c1, scopes: { org: await link(w, "org", c1), "team:widgets": await link(w, "team:widgets", w.conversion) } };
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("side"), signer: "dev2" })).commit;
    const merge = await w.mergeOnTop({ first: b, second: c1 });
    w.live.setWasTip(b, "no");
    const r = await run(w, { state });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    expect(r.state.scopes["team:widgets"]?.commit).toBe(merge);
    expect(r.state.foreign).toContain(b);
    expect(r.mergesDecided).toContain(merge);
  });

  test("an admin's link that plants a versioned roles block naming new owners is never accepted", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: (root) => {
      const p = join(root, "mattstack/org/settings.org.jsonc");
      const store = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      store["mattstack.org@2"] = { owners: ["dev1"], admins: [], teams: {} };
      writeFileSync(p, JSON.stringify(store, null, 2));
    }, signer: "dev1" });
    expect(ks((await run(w)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("when the newest link's signer lost access, an earlier link from this walk is kept only if its signer passes too", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    await w.change({ scope: "team:widgets", edit: setTitle("3"), signer: "dev2" });
    w.live.setPushAccess("dev2", "no");
    const r = await run(w);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["stale-signer", 1]);
    expect(r.state.scopes["team:widgets"]?.seq).toBe(1);
  });

  test("a later candidate's hold keeps a link from this walk only if its signer passes the live check", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: noteEdit("by a removed admin"), signer: "dev1" });
    const k2 = await w.newKey("dev2");
    await w.change({ scope: "org", edit: keysEdit((k) => { k.dev2 = [...k.dev2!, k2.publicKey]; }), signer: k2 });
    w.live.setForgeKeys("dev2", "unknown");
    expect(ks((await run(w)).outcomes.org)).toEqual(["unverifiable", 2]);
    w.live.setPushAccess("dev1", "no");
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["stale-signer", 1]);
    expect(r.state.scopes.org?.seq).toBe(1);
  });

  test("an anchor from a team's retired generation is dropped once the org chain adds the team back", async () => {
    const w = await chainWorld();
    const st = await initial(w);
    st.anchored = { "team:widgets": { manifestHash: st.scopes["team:widgets"]!.manifestHash, seq: 1 } };
    delete st.scopes["team:widgets"];
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    const r = await run(w, { state: st });
    expect(ks(r.outcomes.org)).toEqual(["accepted", 3]);
    expect(r.state.anchored["team:widgets"]).toBeUndefined();
  });

  test("a commit once foreign that a rewritten line now counts leaves the foreign list", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: noteEdit("x"), signer: "owner1" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("side"), signer: "dev2" })).commit;
    const merge = await w.mergeOnTop({ first: c1, second: b });
    const state: TrustState = { ...(await initial(w)), mark: merge, foreign: [b] };
    w.git_("reset", "-q", "--hard", b);
    const r = await run(w, { state });
    expect(r.state.start).toBe(w.conversion);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    expect(r.state.foreign).not.toContain(b);
  });

  test("an inner merge's pick never votes in an outer merge, so the outer pick still decides it", async () => {
    const w = await chainWorld();
    const p1 = (await w.change({ scope: "team:widgets", edit: setTitle("p1"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const q1 = await w.tamper(noteEdit("q1"));
    await w.mergeOnTop({ first: p1, second: q1, tree: treeOf(w, p1) });
    const outerP = (await w.change({ scope: "team:widgets", edit: setTitle("p2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const outerQ = await w.tamper(noteEdit("q"));
    await w.mergeOnTop({ first: outerP, second: outerQ, tree: treeOf(w, outerQ) });
    for (const c of [p1, q1, outerP, outerQ]) w.live.setWasTip(c, "unreadable");
    const r = await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: p1 }, { scope: "team:widgets", kind: "merge", keep: outerQ }] });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 1]);
    expect(r.state.foreign).toContain(outerP);
  });

  test("a re-created team that holds keeps nothing from its retired generation", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("old 2"), signer: "dev2" });
    const before = await run(w);
    expect(ks(before.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null });
    await w.tamper(noteEdit("junk"));
    const r = await run(w, { state: before.state });
    expect(ks(r.outcomes.org)).toEqual(["tampered", 3]);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["waiting", null]);
    expect(r.state.scopes["team:widgets"]).toBeUndefined();
  });

  test("a merge pick rules the losing parents' shared history foreign too", async () => {
    const w = await chainWorld();
    const x = await w.tamper(noteEdit("x"));
    const a = await w.tamper(noteEdit("a"));
    w.git_("reset", "-q", "--hard", x);
    const b = await w.tamper(noteEdit("b"));
    w.git_("reset", "-q", "--hard", w.conversion);
    const c = (await w.change({ scope: "team:widgets", edit: setTitle("c"), signer: "dev2" })).commit;
    const merge = w.git_("commit-tree", treeOf(w, c), "-p", a, "-p", b, "-p", c, "-m", "octopus").trim();
    w.git_("reset", "-q", "--hard", merge);
    w.live.setWasTip(x, "yes");
    for (const q of [a, b, c]) w.live.setWasTip(q, "unreadable");
    const r = await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: c }] });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["accepted", 2]);
    expect(r.mergesDecided).toContain(merge);
    for (const q of [x, a, b]) expect(r.state.foreign).toContain(q);
  });

  test("after a rewrite, a re-created team never takes its retired generation's first link as its root", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    const readd = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" })).commit;
    const first = await run(w);
    expect(first.state.scopes["team:widgets"]).toBeUndefined();
    const replay = await w.tamper(() => w.git_("checkout", w.conversion, "--", "mattstack/teams/widgets"));
    expect(ks((await run(w, { state: first.state })).outcomes["team:widgets"])[0]).not.toBe("accepted");
    await w.rewrite([readd, replay], { onto: `${w.conversion}^` });
    const r = await run(w, { state: first.state });
    expect(ks(r.outcomes["team:widgets"])).toEqual(["cant-bridge", null]);
    expect(r.state.scopes["team:widgets"]).toBeUndefined();
    // The walk returns the trust state unchanged, so a retry from it relocates against the same hashes and holds again.
    expect(r.state).toEqual(first.state);
    // Nothing the walk decided is kept, so no outcome reports an advance, held ones included.
    expect(r.mergesDecided).toEqual([]);
    for (const [scope, o] of Object.entries(r.outcomes) as [ScopeId, Outcome][]) {
      expect(o.kind).not.toBe("accepted");
      if (o.kind !== "rewound" && o.kind !== "accepted") expect([scope, o.at]).toEqual([scope, first.state.scopes[scope] ?? null]);
    }
    const retry = await run(w, { state: r.state });
    expect(ks(retry.outcomes["team:widgets"])).toEqual(["cant-bridge", null]);
    expect(retry.state.scopes["team:widgets"]).toBeUndefined();
  });

  test("a walk names the merge it could not decide, with its parents, and names none once it is decided", async () => {
    const w = await chainWorld();
    const p1 = (await w.change({ scope: "team:widgets", edit: setTitle("p1"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const q1 = await w.tamper(noteEdit("q1"));
    const merge = await w.mergeOnTop({ first: p1, second: q1, tree: treeOf(w, p1) });
    for (const c of [p1, q1]) w.live.setWasTip(c, "unreadable");
    expect((await run(w)).undecidedMerge).toEqual({ merge, parents: [p1, q1] });
    expect((await run(w, { choices: [{ scope: "team:widgets", kind: "merge", keep: p1 }] })).undecidedMerge).toBeNull();
  });

  test("a pick for an outer merge while an inner merge is undecided is returned unused and changes nothing", async () => {
    const w = await chainWorld();
    const p1 = (await w.change({ scope: "team:widgets", edit: setTitle("p1"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const q1 = await w.tamper(noteEdit("q1"));
    await w.mergeOnTop({ first: p1, second: q1, tree: treeOf(w, p1) });
    const outerP = (await w.change({ scope: "team:widgets", edit: setTitle("p2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const outerQ = await w.tamper(noteEdit("q"));
    const outer = await w.mergeOnTop({ first: outerP, second: outerQ, tree: treeOf(w, outerQ) });
    for (const c of [p1, q1, outerP, outerQ]) w.live.setWasTip(c, "unreadable");
    const without = await run(w);
    const choice: Choice = { scope: "team:widgets", kind: "merge", keep: outerQ };
    const r = await run(w, { choices: [choice] });
    expect(r.unusedChoices).toEqual([{ choice, reason: expect.stringContaining("innermost") }]);
    expect(r.state).toEqual(without.state);
    expect(r.mergesDecided).not.toContain(outer);
  });

  test("a re-added team with no first link reads tampered on a relocated walk and on its retry", async () => {
    const w = await chainWorld();
    const removal = (await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" })).commit;
    const readd = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" })).commit;
    await w.rewrite([w.conversion, removal, readd], { onto: `${w.conversion}^` });
    const r = await run(w);
    expect(r.state.start).not.toBe(w.conversion);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", null]);
    const retry = await run(w, { state: r.state });
    expect(ks(retry.outcomes["team:widgets"])).toEqual(["tampered", null]);
  });

  test("a team owner who is a repo admin can recover the org when no prior owner or admin has push access", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.owners = ["dev2"]; r.admins = []; }), signer: "dev2" });
    w.live.setRepoAdmin("dev2", "yes");
    for (const u of ["owner1", "dev1"]) w.live.setPushAccess(u, "no");
    expect(ks((await run(w)).outcomes.org)).toEqual(["accepted", 2]);
  });

  test("a team whose first link lies past an undecided merge holds as cant-bridge, not tampered", async () => {
    const w = await chainWorld();
    const addCommit = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; }), signer: "owner1" })).commit;
    const a = await w.tamper(noteEdit("a"));
    w.git_("reset", "-q", "--hard", addCommit);
    const b = await w.tamper(noteEdit("b"));
    await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    w.live.setWasTip(a, "unreadable");
    w.live.setWasTip(b, "unreadable");
    await w.change({ scope: "team:gadgets", edit: setTitle("g1", "gadgets"), signer: "dev2", prev: null });
    const r = await run(w);
    expect(ks(r.outcomes.org)).toEqual(["cant-bridge", 2]);
    expect(ks(r.outcomes["team:gadgets"])).toEqual(["cant-bridge", null]);
  });

  test("a pinned walk holds every scope at the link it came in with and keeps no choice", async () => {
    const w = await chainWorld();
    const c2 = (await w.changeMany({ edit: (root) => { rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; })(root); setTitle("g1", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] })).commit;
    const c3 = (await w.changeMany({ edit: (root) => { noteEdit("3")(root); setTitle("g2", "gadgets")(root); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:gadgets", signer: "dev2" }] })).commit;
    const state: TrustState = { ...(await initial(w)), mark: c3, scopes: { org: await link(w, "org", c3), "team:widgets": await link(w, "team:widgets", w.conversion) } };
    await w.rewrite([w.conversion, c2, c3]);
    await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" });
    await w.tamper(setTitle("junk"));
    const choice: Choice = { scope: "team:widgets", kind: "merge", keep: w.conversion };
    const r = await run(w, { state, choices: [choice] });
    expect(ks(r.outcomes["team:gadgets"])).toEqual(["cant-bridge", null]);
    // A tampered read on the discarded walk is never a revert instruction: it holds at the stored link.
    expect(r.outcomes["team:widgets"]!.kind).toBe("cant-bridge");
    expect((r.outcomes["team:widgets"] as { at: AcceptedLink | null }).at).toEqual(state.scopes["team:widgets"]!);
    expect(r.unusedChoices.map((u) => u.choice)).toEqual([choice]);
    expect(r.state).toEqual(state);
  });

  test("a re-created team's first link must name the org link that added it back", async () => {
    const w = await chainWorld();
    const conversionOrg = manifestHash(await w.manifest("org", w.conversion));
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    const readd = await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null, generation: conversionOrg });
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["tampered", null]);
    w.git_("reset", "-q", "--hard", readd.commit);
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null, generation: manifestHash(readd.manifest) });
    expect(ks((await run(w)).outcomes["team:widgets"])).toEqual(["accepted", 1]);
  });

  test("on a Mac whose walk starts after the team was added, the first link names the org link before the start that added it", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    const readd = await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    const mark = (await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "x"), signer: "owner1" })).commit;
    const state: TrustState = { start: mark, mark, foreign: [], scopes: { org: await link(w, "org", mark) }, anchored: {} };
    const conversionOrg = manifestHash(await w.manifest("org", w.conversion));
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null, generation: conversionOrg });
    expect(ks((await run(w, { state })).outcomes["team:widgets"])).toEqual(["tampered", null]);
    w.git_("reset", "-q", "--hard", mark);
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null, generation: manifestHash(readd.manifest) });
    expect(ks((await run(w, { state })).outcomes["team:widgets"])).toEqual(["accepted", 1]);
  });

  test("a first link whose team's adding org link cannot be traced holds instead of rooting the team", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "a"), signer: "owner1" })).commit;
    const [mark] = await w.rewrite([c1], { onto: `${w.conversion}^` });
    rmSync(join(w.root, "mattstack/teams/widgets"), { recursive: true });
    await w.tamper(() => {});
    const state: TrustState = { start: mark!, mark: mark!, foreign: [], scopes: { org: await link(w, "org", mark!) }, anchored: {} };
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null, generation: manifestHash(await w.manifest("org", mark!)) });
    const r = await run(w, { state });
    expect(r.outcomes["team:widgets"]).toEqual({ kind: "cant-bridge", at: null, reason: expect.stringContaining("added this team") });
  });

  test("a team with no first link anywhere keeps its own reason, never an untraced generation", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; }), signer: "owner1" })).commit;
    const [mark] = await w.rewrite([c1], { onto: `${w.conversion}^` });
    const state: TrustState = { start: mark!, mark: mark!, foreign: [], scopes: { org: await link(w, "org", mark!) }, anchored: {} };
    const r = await run(w, { state });
    expect(r.outcomes["team:gadgets"]).toEqual({ kind: "tampered", at: null, reason: "no valid first link" });
  });

  test("on a Mac anchored several org links after a team was added, its first link names that org link", async () => {
    const w = await chainWorld();
    const added = await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; }), signer: "owner1" });
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "a"), signer: "owner1" });
    const mark = (await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "b"), signer: "owner1" })).commit;
    const state: TrustState = { start: mark, mark, foreign: [], scopes: { org: await link(w, "org", mark), "team:widgets": await link(w, "team:widgets", w.conversion) }, anchored: {} };
    await w.change({ scope: "team:gadgets", edit: setTitle("g", "gadgets"), signer: "dev2", prev: null, generation: manifestHash(added.manifest) });
    expect(ks((await run(w, { state })).outcomes["team:gadgets"])).toEqual(["accepted", 1]);
  });

  test("after a rewrite, a retired team root first seen past a visible re-add never roots the new generation", async () => {
    const w = await chainWorld();
    const removal = (await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" })).commit;
    const afterRemoval = await run(w);
    expect(afterRemoval.state.scopes["team:widgets"]).toBeUndefined();
    const readd = (await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" })).commit;
    const replay = await w.tamper(() => w.git_("checkout", w.conversion, "--", "mattstack/teams/widgets"));
    await w.rewrite([removal, readd, replay], { onto: `${w.conversion}^` });
    const r = await run(w, { state: afterRemoval.state });
    expect(r.state.start).not.toBe(afterRemoval.state.start);
    expect(ks(r.outcomes["team:widgets"])).toEqual(["tampered", null]);
    expect(r.state.scopes["team:widgets"]).toBeUndefined();
  });
});
