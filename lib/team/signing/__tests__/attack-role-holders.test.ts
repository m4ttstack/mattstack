/**
 * Attacks by people who hold, or held, a role and a listed key: a team owner, an org admin, a removed or demoted
 * person, and whoever has a role holder's lost Mac. Each test states the guarantee and tries to break it through the
 * real walk, commit, revert and key-link code. A test run through `finding` is an attack that succeeds; its name
 * carries the finding id from docs/superpowers/specs/2026-12-03-signed-org-data-attack-review.md.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { commitSigned } from "../commit-signed.ts";
import { selfServiceKeyLink } from "../key-links.ts";
import { KEYS_REL } from "../manifest.ts";
import { revertScope } from "../revert.ts";
import { orgStateAt } from "../org-state.ts";
import { loadTrustRecord } from "../trust-store.ts";
import { finding, keysText, ks, ORG_STORE, rolesText, signedCommit, TEAM_STORE, titleText, walkFrom } from "./attack-kit.ts";
import { chainWorld, rolesEdit, setTitle, type ChainWorld } from "./chain-world.ts";
import { headOf, walkToHead } from "./records.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

const GADGETS_STORE = "mattstack/teams/gadgets/settings.team.jsonc";

/** The clone sits on `commit`, as a Mac that pulled it does. */
function at(w: ChainWorld, commit: string): void {
  w.git_("reset", "-q", "--hard", commit);
}

describe("a team owner (push access, a listed key, one team)", () => {
  test("G5, G2: a change to the org's own files, however it is shaped, is never accepted", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    // On most forges a team owner is not a repo admin; one who is, is the forge admin role, tried in attack-forge-admin.
    w.live.setRepoAdmin("dev2", "no");
    const shapes: Record<string, string>[] = [
      { [ORG_STORE]: rolesText(w, here, (r) => void r.admins.push("dev2")) },
      { [ORG_STORE]: rolesText(w, here, (r) => void (r.owners = ["dev2"])) },
      { [KEYS_REL]: keysText(w, here, (k) => void delete k.owner1) },
      { "mattstack/mattstack.jsonc": "{\"layout\": 5}\n" },
      { "mattstack/org/anything.txt": "x\n" },
    ];
    for (const edits of shapes) {
      const forged = await signedCommit(w, here, { edits, links: [{ scope: "org", signer: w.signers.dev2! }] });
      const away = await walkFrom(w, forged.commit);
      expect(ks(away.outcomes.org)).toEqual(["tampered", 1]);
    }
  });

  test("G5, G1: a change to another team's unit is never accepted", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const added = await signedCommit(w, here, {
      edits: { [ORG_STORE]: rolesText(w, here, (r) => void (r.teams.gadgets = { owners: ["dev1"] })), "mattstack/teams/gadgets/settings.team.jsonc": "{}\n" },
      links: [{ scope: "org", signer: w.signers.dev1! }, { scope: "team:gadgets", signer: w.signers.dev1!, prev: null }],
    });
    expect(ks((await walkFrom(w, added.commit)).outcomes["team:gadgets"])).toEqual(["accepted", 1]);
    const forged = await signedCommit(w, added.commit, { edits: { "mattstack/teams/gadgets/settings.team.jsonc": "{\"board.title\": \"dev2 was here\"}\n" }, links: [{ scope: "team:gadgets", signer: w.signers.dev2! }] });
    const away = await walkFrom(w, forged.commit);
    expect(ks(away.outcomes["team:gadgets"])).toEqual(["tampered", 1]);
    expect(ks(away.outcomes["team:widgets"])).toEqual(["accepted", 1]);
  });

  finding("AR-4 (G38, G41, G5): a team owner cannot stop the org unit: a forged key change under an admin's name is put back by an owner's Mac", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    // A key the forge never listed, placed under the admin's name and signed with itself: a forged self-service link.
    const planted = await w.newKey("dev1");
    const forged = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void k.dev1!.push(planted.publicKey)) }, links: [{ scope: "org", signer: planted }] });
    // The team owner then builds on it with their own listed key. They have no authority over the org unit or over dev1's keys.
    const builtOn = await signedCommit(w, forged.commit, { edits: { "mattstack/org/note.txt": "x\n" }, links: [{ scope: "org", signer: w.signers.dev2! }] });
    at(w, builtOn.commit);

    const record = await walkToHead(w);
    expect(record.outcomes.org?.kind).not.toBe("accepted");
    // G38: the org owner's Mac returns the unit to its newest authorized state with no person asked.
    const r = await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: w.signers.owner1!, identity: w.identity, branch: w.branch });
    expect(r).toHaveProperty("commit");
    expect(ks((await walkFrom(w, headOf(w))).outcomes.org)).toEqual(["accepted", 2]);
  });

  finding("AR-4 (G41): with that forged key change in the history, an org owner can still sign a change to the org unit", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const planted = await w.newKey("dev1");
    const forged = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void k.dev1!.push(planted.publicKey)) }, links: [{ scope: "org", signer: planted }] });
    const builtOn = await signedCommit(w, forged.commit, { edits: { "mattstack/org/note.txt": "x\n" }, links: [{ scope: "org", signer: w.signers.dev2! }] });
    at(w, builtOn.commit);
    const record = await walkToHead(w);

    rolesEdit((r) => void r.admins.push("dev3"))(w.root);
    w.git_("add", "-A");
    const made = await commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: w.signers.owner1!, identity: w.identity, branch: w.branch, message: "add an admin", live: w.live });
    expect(made.held).toEqual([]);
    expect(made.signed).toEqual(["org"]);
  });

  finding("AR-4 (G41, G5): with the org unit stopped that way, another team's own change is still accepted", async () => {
    const w = await chainWorld();
    const start = headOf(w);
    // A second team, owned by the admin, that the attacker has no role in.
    const added = await signedCommit(w, start, {
      edits: { [ORG_STORE]: rolesText(w, start, (r) => void (r.teams.gadgets = { owners: ["dev1"] })), [GADGETS_STORE]: "{}\n" },
      links: [{ scope: "org", signer: w.signers.dev1! }, { scope: "team:gadgets", signer: w.signers.dev1!, prev: null }],
    });
    const here = added.commit;
    const planted = await w.newKey("dev1");
    const forged = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void k.dev1!.push(planted.publicKey)) }, links: [{ scope: "org", signer: planted }] });
    const builtOn = await signedCommit(w, forged.commit, { edits: { "mattstack/org/note.txt": "x\n" }, links: [{ scope: "org", signer: w.signers.dev2! }] });
    const later = await signedCommit(w, builtOn.commit, { edits: { [GADGETS_STORE]: "{\"board.title\": \"gadgets\"}\n" }, links: [{ scope: "team:gadgets", signer: w.signers.dev1! }] });
    const away = await walkFrom(w, later.commit);
    expect({ org: away.outcomes.org?.kind, gadgets: ks(away.outcomes["team:gadgets"]) }).toEqual({ org: "cant-bridge", gadgets: ["accepted", 2] });
  });

  finding("AR-5 (G9): a role holder cannot add a key the forge does not list to their own key record", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const unlisted = await w.newKey("dev2");
    const added = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void k.dev2!.push(unlisted.publicKey)) }, links: [{ scope: "org", signer: w.signers.dev2! }] });
    expect(ks((await walkFrom(w, added.commit)).outcomes.org)).toEqual(["tampered", 1]);
  });
});

describe("a lost or compromised Mac of a role holder", () => {
  /** dev2's reset from a new Mac, as `rt team keys reset` signs it: the new key in, this person's old listed keys out. */
  async function resetFromNewMac(w: ChainWorld, lostKey: string) {
    const fresh = await w.newKey("dev2");
    w.live.setForgeKeys("dev2", [fresh.publicKey]);
    const record = await walkToHead(w);
    await selfServiceKeyLink({ git: w.git, p: w.p, org: "acme", record, signer: fresh, username: "dev2", publicKey: fresh.publicKey, dropKeys: [lostKey], live: w.live });
    return fresh;
  }

  test("G37, G34: after the reset, a change signed with the lost Mac's key is unauthorized and nothing else", async () => {
    const w = await chainWorld();
    const lost = w.signers.dev2!;
    await resetFromNewMac(w, lost.publicKey);
    const after = await signedCommit(w, headOf(w), { edits: { [TEAM_STORE]: titleText(w, headOf(w), "from the lost Mac") }, links: [{ scope: "team:widgets", signer: lost }] });
    const away = await walkFrom(w, after.commit);
    expect(ks(away.outcomes.org)).toEqual(["accepted", 2]);
    expect(ks(away.outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });

  finding("AR-5 (G37): a key the lost Mac added to its user's record before the reset has no signing power after it", async () => {
    const w = await chainWorld();
    const lost = w.signers.dev2!;
    // Whoever holds the lost Mac adds a key of their own to its user's record, signed with the Mac's listed key.
    const kept = await w.newKey("dev2");
    const planted = await signedCommit(w, headOf(w), { edits: { [KEYS_REL]: keysText(w, headOf(w), (k) => void k.dev2!.push(kept.publicKey)) }, links: [{ scope: "org", signer: lost }] });
    // An admin's unrelated change lands on top before anyone knows the Mac is lost, so the planted key is no longer the newest change.
    const honest = await signedCommit(w, planted.commit, { edits: { "mattstack/org/note.txt": "x\n" }, links: [{ scope: "org", signer: w.signers.dev1! }] });
    at(w, honest.commit);
    await resetFromNewMac(w, lost.publicKey);

    const after = await signedCommit(w, headOf(w), { edits: { [TEAM_STORE]: titleText(w, headOf(w), "from the lost Mac") }, links: [{ scope: "team:widgets", signer: kept }] });
    // Proven unauthorized (and so put back with no person asked), not a change that waits on an owner's keep or put back.
    expect(ks((await walkFrom(w, after.commit)).outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });
});

describe("a lost Mac whose planted key is the newest change to the org unit", () => {
  const outcome = async (f: () => Promise<unknown>): Promise<string> => {
    try {
      const r = await f();
      return typeof r === "object" && r !== null && "skipped" in r ? "skipped" : "done";
    } catch {
      return "held";
    }
  };

  /** The lost Mac of `who` adds a key of the thief's to its user's record, and nothing lands after it. Then `who` takes the lost key off the forge and lists `listed`. */
  async function plantedLast(w: ChainWorld, who: "dev2" | "owner1", listed: string[]) {
    const lost = w.signers[who]!;
    const kept = await w.newKey(who);
    const planted = await signedCommit(w, headOf(w), { edits: { [KEYS_REL]: keysText(w, headOf(w), (k) => void k[who]!.push(kept.publicKey)) }, links: [{ scope: "org", signer: lost }] });
    at(w, planted.commit);
    w.live.setForgeKeys(who, listed);
    return { lost, kept, planted: planted.commit, record: await walkToHead(w) };
  }

  finding("AR-5 (G37): a team owner resets a lost Mac's key with nobody else, even when the lost Mac's own key change is the newest change to the org unit", async () => {
    const w = await chainWorld();
    const fresh = await w.newKey("dev2");
    const { lost, record } = await plantedLast(w, "dev2", [fresh.publicKey]);
    const reset = await outcome(() => selfServiceKeyLink({ git: w.git, p: w.p, org: "acme", record, signer: fresh, username: "dev2", publicKey: fresh.publicKey, dropKeys: [lost.publicKey], live: w.live }));
    expect({ orgReads: record.outcomes.org?.kind, reset }).toEqual({ orgReads: "accepted", reset: "done" });
  });

  test("AR-5, bounded: an org owner's put-back clears the way, the reset then lands, and the planted key goes with it", async () => {
    const w = await chainWorld();
    const fresh = await w.newKey("dev2");
    const { lost, kept, record } = await plantedLast(w, "dev2", [fresh.publicKey]);
    // What `rt team review org --put-back` runs on the org owner's Mac.
    expect(await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: w.signers.owner1!, identity: w.identity, branch: w.branch, allow: ["stale-signer"] })).toHaveProperty("commit");
    await selfServiceKeyLink({ git: w.git, p: w.p, org: "acme", record: await walkToHead(w), signer: fresh, username: "dev2", publicKey: fresh.publicKey, dropKeys: [lost.publicKey], live: w.live });
    expect(ks((await walkFrom(w, headOf(w))).outcomes.org)).toEqual(["accepted", 4]);
    expect((await orgStateAt(w.git, headOf(w))).keys.dev2).toEqual([fresh.publicKey]);
    expect(w.git_("show", `HEAD:${KEYS_REL}`)).not.toContain(kept.publicKey.split(" ")[1]!);
  });

  finding("AR-5 (G37): an org's only owner, with one Mac and that Mac lost, has a way to end its signing power", async () => {
    const w = await chainWorld();
    const fresh = await w.newKey("owner1");
    const { lost, record } = await plantedLast(w, "owner1", [fresh.publicKey]);
    const routes = {
      // `rt team keys reset` from the new Mac.
      reset: await outcome(() => selfServiceKeyLink({ git: w.git, p: w.p, org: "acme", record, signer: fresh, username: "owner1", publicKey: fresh.publicKey, dropKeys: [lost.publicKey], live: w.live })),
      // `rt team review org --put-back` from the new Mac, with the new key.
      ownPutBack: await outcome(() => revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: fresh, identity: w.identity, branch: w.branch, allow: ["stale-signer"] })),
      // The same from the org's admin, who may not change an owner's keys.
      adminPutBack: await outcome(() => revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: w.signers.dev1!, identity: w.identity, branch: w.branch, allow: ["stale-signer"] })),
    };
    expect(Object.values(routes)).toContain("done");
  });

  test("AR-5, bounded: an owner who still has a second Mac, with a key the directory and the forge list, puts the org unit back from it", async () => {
    const w = await chainWorld();
    const second = await w.newKey("owner1", { onForge: true });
    await selfServiceKeyLink({ git: w.git, p: w.p, org: "acme", record: await walkToHead(w), signer: second, username: "owner1", publicKey: second.publicKey, live: w.live });
    const { record } = await plantedLast(w, "owner1", [second.publicKey]);
    expect(record.outcomes.org?.kind).toBe("stale-signer");
    expect(await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: second, identity: w.identity, branch: w.branch, allow: ["stale-signer"] })).toHaveProperty("commit");
    expect(ks((await walkFrom(w, headOf(w))).outcomes.org)).toEqual(["accepted", 4]);
  });
});

describe("an org admin", () => {
  finding("AR-6 (G9, G33; confirms F15): an admin cannot place a key under a team owner's name and sign as them", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const planted = await w.newKey("dev2");
    const plant = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void k.dev2!.push(planted.publicKey)) }, links: [{ scope: "org", signer: w.signers.dev1! }] });
    // The admin signs the team's unit as dev2, then signs once more under their own name so the tip's signer check passes.
    const asDev2 = await signedCommit(w, plant.commit, { edits: { [TEAM_STORE]: titleText(w, here, "signed as dev2") }, links: [{ scope: "team:widgets", signer: planted }] });
    const tip = await signedCommit(w, asDev2.commit, { edits: { [TEAM_STORE]: titleText(w, here, "signed as dev1") }, links: [{ scope: "team:widgets", signer: w.signers.dev1! }] });

    const away = await walkFrom(w, tip.commit);
    // G9: the key is under dev2's name with no forge answer. G33: an accepted change names dev2 as its author; dev2 never made it.
    const acceptedAsDev2 = away.outcomes["team:widgets"]?.kind === "accepted" && (await w.manifest("team:widgets", asDev2.commit)).body.signer.username === "dev2";
    expect({ keyUnderDev2: ks(away.outcomes.org), team: ks(away.outcomes["team:widgets"]), aChangeNamingDev2IsInTheAcceptedChain: acceptedAsDev2 }).toEqual({ keyUnderDev2: ["tampered", 1], team: ["tampered", 1], aChangeNamingDev2IsInTheAcceptedChain: false });
  });

  test("G9: a planted key gains no power when its named person is promoted to org owner", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const planted = await w.newKey("dev2");
    const plant = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void k.dev2!.push(planted.publicKey)) }, links: [{ scope: "org", signer: w.signers.dev1! }] });
    at(w, plant.commit);
    const record = await walkToHead(w);

    // The org owner's rt promotes dev2: the promotion drops every key the forge does not list for them.
    rolesEdit((r) => void r.owners.push("dev2"))(w.root);
    w.git_("add", "-A");
    const made = await commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: w.signers.owner1!, identity: w.identity, branch: w.branch, message: "promote dev2", live: w.live });
    expect(made.signed).toContain("org");
    const keys = JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>;
    expect(keys.dev2).toEqual([w.signers.dev2!.publicKey]);

    // A promotion signed by hand that keeps the planted key is refused by every Mac.
    const handMade = await signedCommit(w, plant.commit, { edits: { [ORG_STORE]: rolesText(w, plant.commit, (r) => void r.owners.push("dev2")) }, links: [{ scope: "org", signer: w.signers.owner1! }] });
    expect(ks((await walkFrom(w, handMade.commit)).outcomes.org)).toEqual(["tampered", 2]);
  });

  test("G4, G7: an admin cannot make an org owner, by any of three routes", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const own = await w.newKey("owner1");
    const routes: Record<string, string>[] = [
      { [ORG_STORE]: rolesText(w, here, (r) => void r.owners.push("dev1")) },
      { [ORG_STORE]: rolesText(w, here, (r) => void (r.owners = [])) },
      { [KEYS_REL]: keysText(w, here, (k) => void k.owner1!.push(own.publicKey)) },
    ];
    for (const edits of routes) {
      const forged = await signedCommit(w, here, { edits, links: [{ scope: "org", signer: w.signers.dev1! }] });
      expect(ks((await walkFrom(w, forged.commit)).outcomes.org)).toEqual(["tampered", 1]);
    }
  });
});

describe("a removed or demoted person who still has push access", () => {
  /** dev2 signs a change, then the admin's rt removes dev2 from the team. Returns what that removal signed. */
  async function removeDev2(w: ChainWorld) {
    await w.change({ scope: "team:widgets", edit: setTitle("dev2's last change"), signer: "dev2" });
    const record = await walkToHead(w);
    rolesEdit((r) => void (r.teams.widgets!.owners = ["dev1"]))(w.root);
    w.git_("add", "-A");
    return commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "remove dev2", live: w.live });
  }

  test("G34, G35: the removal takes the role and the key record in one change, and no later change of theirs is accepted", async () => {
    const w = await chainWorld();
    const removal = await removeDev2(w);
    expect(removal.signed).toContain("org");
    expect(Object.keys(JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as object)).not.toContain("dev2");
    const here = headOf(w);
    const seq = (await w.manifest("team:widgets")).body.seq;

    const late = await signedCommit(w, here, { edits: { [TEAM_STORE]: titleText(w, here, "after removal") }, links: [{ scope: "team:widgets", signer: w.signers.dev2! }] });
    expect(ks((await walkFrom(w, late.commit)).outcomes["team:widgets"])).toEqual(["tampered", seq]);

    // Putting their own key and role back by hand, signed with the key that was removed.
    const selfRestore = await signedCommit(w, here, {
      edits: { [ORG_STORE]: rolesText(w, here, (r) => void r.teams.widgets!.owners.push("dev2")), [KEYS_REL]: keysText(w, here, (k) => void (k.dev2 = [w.signers.dev2!.publicKey])) },
      links: [{ scope: "org", signer: w.signers.dev2! }],
    });
    w.live.setRepoAdmin("dev2", "no");
    expect((await walkFrom(w, selfRestore.commit)).outcomes.org?.kind).toBe("tampered");
  });

  finding("AR-7 (G35, G36; confirms F7): what a removed person last signed is not vouched for again with nobody looking", async () => {
    const w = await chainWorld();
    const removal = await removeDev2(w);
    // G35: the admin is shown the unit dev2 last signed and picks keep or put back; the removal alone vouches for nothing.
    expect(removal.signed).toEqual(["org"]);
  });

  test("L3, bounded: a rewrite that drops the removal is held on every Mac that accepted it", async () => {
    const w = await chainWorld();
    const before = headOf(w);
    await removeDev2(w);
    const record = await walkToHead(w);
    // dev2 force-pushes a history without the removal, with a change of their own on it.
    const rewritten = await signedCommit(w, `${before}`, { edits: { [TEAM_STORE]: titleText(w, before, "instead of my removal") }, links: [{ scope: "team:widgets", signer: w.signers.dev2! }] });
    const caughtUp = await walkFrom(w, rewritten.commit, { state: record.state });
    expect(Object.values(caughtUp.outcomes).map((o) => o?.kind)).toEqual(["rewound", "rewound"]);
    // A Mac that never saw the removal follows the rewrite while dev2 still has push access (the accepted limit L3)...
    expect(ks((await walkFrom(w, rewritten.commit)).outcomes["team:widgets"])).toEqual(["accepted", 2]);
    // ...and holds it for an owner once the forge says dev2 is gone (G36).
    w.live.setPushAccess("dev2", "no");
    expect(ks((await walkFrom(w, rewritten.commit)).outcomes["team:widgets"])).toEqual(["stale-signer", 1]);
  });

  finding("AR-8 (G65; confirms F6): a username that now belongs to a different forge account holds no role and no key record", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    // dev2 gave the name up; another account registered it, listed a key of its own, and has push access to the repo.
    const newAccount = await w.newKey("dev2");
    w.live.setForgeKeys("dev2", [newAccount.publicKey]);
    const takeover = await signedCommit(w, here, { edits: { [KEYS_REL]: keysText(w, here, (k) => void (k.dev2 = [newAccount.publicKey])) }, links: [{ scope: "org", signer: newAccount }] });
    const signedAs = await signedCommit(w, takeover.commit, { edits: { [TEAM_STORE]: titleText(w, here, "the new dev2") }, links: [{ scope: "team:widgets", signer: newAccount }] });
    const away = await walkFrom(w, signedAs.commit);
    expect(ks(away.outcomes.org)).toEqual(["tampered", 1]);
    expect(ks(away.outcomes["team:widgets"])).toEqual(["tampered", 1]);
  });
});

describe("a Mac that cannot read someone else's access", () => {
  finding("AR-13 (G36, G66): a member's Mac and an owner's Mac reach the same verdict on a change whose signer lost push access", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const change = await signedCommit(w, here, { edits: { [TEAM_STORE]: titleText(w, here, "dev2's last change") }, links: [{ scope: "team:widgets", signer: w.signers.dev2! }] });
    // dev2 lost push access; their key is still listed. An owner's Mac can read that. A member's Mac cannot read another person's permission.
    w.live.setPushAccess("dev2", "no");
    const owners = ks((await walkFrom(w, change.commit)).outcomes["team:widgets"]);
    w.live.setPushAccess("dev2", "unreadable");
    const members = ks((await walkFrom(w, change.commit)).outcomes["team:widgets"]);
    expect({ owners, members }).toEqual({ owners: ["stale-signer", 1], members: ["stale-signer", 1] });
  });
});

describe("two team names that differ only in case", () => {
  test("a roles block that lists Widgets beside widgets makes no second unit: its folder stays the org unit's", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const added = await signedCommit(w, here, {
      edits: { [ORG_STORE]: rolesText(w, here, (r) => void (r.teams.Widgets = { owners: ["dev3"] })), "mattstack/teams/Widgets/settings.team.jsonc": titleText(w, here, "the other Widgets") },
      links: [{ scope: "org", signer: w.signers.dev1! }],
    });
    const away = await walkFrom(w, added.commit);
    expect(Object.keys(away.outcomes).sort()).toEqual(["org", "team:widgets"]);
    expect(Object.keys((await orgStateAt(w.git, added.commit)).roles.teams)).toEqual(["widgets"]);
    // dev3, named owner of "Widgets", holds no unit to sign: a link for it is not one the walk reads.
    const asOwner = await signedCommit(w, added.commit, { edits: { "mattstack/teams/Widgets/settings.team.jsonc": titleText(w, here, "dev3") }, links: [{ scope: "org", signer: w.signers.dev3! }] });
    expect(ks((await walkFrom(w, asOwner.commit)).outcomes.org)).toEqual(["tampered", 2]);
  });
});

describe("what the commit path signs (G29, G30)", () => {
  test("a member's Mac, and a team owner's Mac outside its team, sign nothing", async () => {
    const w = await chainWorld();
    const record = await walkToHead(w);
    setTitle("a member's edit")(w.root);
    rolesEdit((r) => void r.admins.push("dev3"))(w.root);
    w.git_("add", "-A");
    const none = await commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: null, identity: w.identity, branch: w.branch, message: "member", live: w.live });
    expect([none.commit, none.signed]).toEqual([null, []]);
    w.git_("add", "-A");
    const owner = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev2!, identity: w.identity, branch: w.branch, message: "team owner", live: w.live });
    expect(owner.signed).toEqual(["team:widgets"]);
    expect(owner.held.map((h) => h.scope)).toEqual(["org"]);
    expect(w.git_("show", `HEAD:${ORG_STORE}`)).not.toContain("dev3");
  });
});
