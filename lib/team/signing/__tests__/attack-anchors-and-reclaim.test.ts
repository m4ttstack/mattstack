/**
 * Attacks on where trust starts: a reclaim by a forge admin, an anchor handed to a Mac with no saved trust, and the
 * one-time upgrade at the conversion. Each test states the guarantee and tries to break it through the real walk,
 * anchor, revert and bootstrap code. A test run through `finding` is an attack that succeeds; its name carries the
 * finding id from docs/superpowers/specs/2026-12-03-signed-org-data-attack-review.md.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { preBumpHeadPath } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { acceptAnchor, type Anchor } from "../anchor.ts";
import { bootstrapFromConversion } from "../bootstrap.ts";
import { gitAt } from "../git.ts";
import { KEYS_REL, manifestHash } from "../manifest.ts";
import { revertScope } from "../revert.ts";
import { signAllScopes } from "../sign-all.ts";
import { fileSigner, type Signer } from "../sshsig.ts";
import { writeFileDurably } from "../trust-store.ts";
import type { OrgIdentity } from "../types.ts";
import { finding, keysText, ks, ORG_STORE, rolesText, signedCommit, TEAM_STORE, titleText, walkFrom } from "./attack-kit.ts";
import { chainWorld, FakeLiveChecks, rolesEdit, type ChainWorld } from "./chain-world.ts";
import { makeKey } from "./keys.ts";
import { headOf, walkToHead } from "./records.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

describe("a forge admin's reclaim", () => {
  /** The owner and the admin lost push access; a repo admin with no role signs a reclaim that names themselves owner. */
  async function reclaimed(w: ChainWorld): Promise<{ rescuer: Signer; commit: string }> {
    const rescuer = await w.addSigner("rescuer");
    w.live.setPushAccess("owner1", "no");
    w.live.setPushAccess("dev1", "no");
    const here = headOf(w);
    const made = await signedCommit(w, here, {
      edits: {
        [ORG_STORE]: rolesText(w, here, (r) => {
          r.owners = ["rescuer"];
          r.admins = [];
        }),
        [KEYS_REL]: keysText(w, here, (k) => void (k.rescuer = [rescuer.publicKey])),
      },
      links: [{ scope: "org", signer: rescuer }],
    });
    w.git_("reset", "-q", "--hard", made.commit);
    return { rescuer, commit: made.commit };
  }

  test("G50: a reclaim while an owner or admin still has push access, or by someone who is not a repo admin, is never accepted", async () => {
    const w = await chainWorld();
    const { commit } = await reclaimed(w);
    expect(ks((await walkFrom(w, commit)).outcomes.org)).toEqual(["accepted", 2]);
    w.live.setRepoAdmin("rescuer", "no");
    expect(ks((await walkFrom(w, commit)).outcomes.org)).toEqual(["tampered", 1]);
    w.live.setRepoAdmin("rescuer", "yes");
    w.live.setPushAccess("dev1", "yes");
    expect(ks((await walkFrom(w, commit)).outcomes.org)).toEqual(["tampered", 1]);
  });

  finding("AR-9 (G50, G66; confirms F9, F8): a Mac that meets the reclaim after a former owner regained access reaches the same verdict as one that met it before", async () => {
    const w = await chainWorld();
    const { commit } = await reclaimed(w);
    const early = await walkFrom(w, commit);
    expect(ks(early.outcomes.org)).toEqual(["accepted", 2]);

    // The new owner gives the former owner push access again, as a member. Nothing in the repository changes.
    w.live.setPushAccess("owner1", "yes");
    const late = await walkFrom(w, commit);
    expect(late.outcomes.org?.kind).not.toBe("tampered");
  });

  finding("AR-9 (G38, G21): the former owner's Mac never undoes a reclaim that other Macs accepted", async () => {
    const w = await chainWorld();
    const { rescuer, commit } = await reclaimed(w);
    const accepted = await walkFrom(w, commit);
    w.live.setPushAccess("owner1", "yes");

    // The former owner's Mac was away. Its daemon walks, reads the reclaim as unauthorized, and puts the org unit back.
    const record = await walkToHead(w);
    const r = await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: w.signers.owner1!, identity: w.identity, branch: w.branch });
    // The Macs that accepted the reclaim (the new owner's included) then read the put-back as unauthorized in turn.
    const afterwards = await walkFrom(w, headOf(w), { state: accepted.state });
    void rescuer;
    expect({ undone: "commit" in r, reclaimStillAccepted: afterwards.outcomes.org?.kind }).toEqual({ undone: false, reclaimStillAccepted: "accepted" });
  });
});

describe("an anchor from someone with no authority", () => {
  finding("AR-10 (T3, T7; confirms F11): a Mac with no saved trust refuses an anchor that no role holder issued", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    // dev3 holds no role. They push one commit that names themselves the org's owner, signed with their own key...
    const mallory = await w.addSigner("mallory");
    const forged = await signedCommit(w, here, {
      edits: { [ORG_STORE]: rolesText(w, here, (r) => void (r.owners = ["mallory"])), [KEYS_REL]: keysText(w, here, (k) => void (k.mallory = [mallory.publicKey])) },
      links: [{ scope: "org", signer: mallory }],
    });
    w.git_("reset", "-q", "--hard", forged.commit);
    // ...and hand a new teammate an anchor file that points at it. Nothing in the file says who made it.
    const anchor: Anchor = { v: 1, identity: w.identity, branch: w.branch, mark: forged.commit, scopes: { org: { manifestHash: manifestHash(forged.manifests[0]!), seq: forged.manifests[0]!.body.seq } } };

    await expect(acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: w.identity, discardRecord: false })).rejects.toThrow();
  });

  test("what that anchor buys: the Mac takes the forger as org owner and accepts their later changes to any unit", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const mallory = await w.addSigner("mallory");
    const forged = await signedCommit(w, here, {
      edits: { [ORG_STORE]: rolesText(w, here, (r) => void (r.owners = ["mallory"])), [KEYS_REL]: keysText(w, here, (k) => void (k.mallory = [mallory.publicKey])) },
      links: [{ scope: "org", signer: mallory }],
    });
    const next = await signedCommit(w, forged.commit, { edits: { [TEAM_STORE]: titleText(w, here, "mallory's settings") }, links: [{ scope: "team:widgets", signer: mallory }] });
    w.git_("reset", "-q", "--hard", next.commit);
    const anchor: Anchor = { v: 1, identity: w.identity, branch: w.branch, mark: forged.commit, scopes: { org: { manifestHash: manifestHash(forged.manifests[0]!), seq: 2 }, "team:widgets": { manifestHash: manifestHash(await w.manifest("team:widgets", here)), seq: 1 } } };
    const record = await acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: w.identity, discardRecord: false }).catch(() => null);
    // Recorded as built, for the write-up; AR-10 above is the guarantee.
    expect(record === null ? "refused" : [record.outcomes.org?.kind, record.outcomes["team:widgets"]?.kind]).toEqual(["accepted", "accepted"]);
    // Every Mac that holds genuine trust reads the same history as unauthorized.
    expect(ks((await walkFrom(w, next.commit)).outcomes.org)).toEqual(["tampered", 1]);
  });

  test("T1, G45: an anchor for another org, another branch or a history this Mac does not hold is refused, and a Mac with saved trust refuses any anchor unasked", async () => {
    const w = await chainWorld();
    const good: Anchor = { v: 1, identity: w.identity, branch: w.branch, mark: w.conversion, scopes: { org: { manifestHash: manifestHash(await w.manifest("org")), seq: 1 } } };
    const accept = (anchor: Anchor, discardRecord = false) => acceptAnchor({ org: "acme", anchor, git: w.git, live: w.live, knownIdentity: w.identity, discardRecord });
    await expect(accept({ ...good, identity: { host: "github.com", path: "mallory/org" } }, true)).rejects.toThrow();
    await expect(accept({ ...good, branch: "trial" }, true)).rejects.toThrow();
    await expect(accept({ ...good, mark: "0".repeat(40) }, true)).rejects.toThrow();
    await expect(accept({ ...good, scopes: { org: { manifestHash: "f".repeat(64), seq: 1 } } }, true)).rejects.toThrow();
    await accept(good);
    await expect(accept(good)).rejects.toThrow();
  });
});

describe("the upgrade at the conversion", () => {
  const identity: OrgIdentity = { host: "github.com", path: "acme/org" };

  /** An unsigned org as each Mac holds it when its rt first learns about signing; `before` runs first, as history the Mac already pulled. */
  async function unsignedWorld(before: (root: string) => void = () => {}) {
    const w = orgWorld("dev1");
    const signers: Record<string, Signer> = {};
    const live = new FakeLiveChecks();
    for (const u of ["dev1", "dev2", "dev3"]) {
      signers[u] = await fileSigner(u, await makeKey(w.home, `upgrade-${u}`));
      live.addForgeKey(u, signers[u]!.publicKey);
    }
    before(w.root);
    w.git("add", "-A");
    w.git("commit", "-q", "--allow-empty", "-m", "before the conversion");
    writeFileDurably(preBumpHeadPath("acme"), `${w.git("rev-parse", "HEAD").trim()}\n`);
    return { ...w, signers, live };
  }

  /** A conversion signed with `key` (default: the key the forge lists for `signer`), which the commit's own key directory lists under `signer`. */
  async function convert(w: Awaited<ReturnType<typeof unsignedWorld>>, signer: string, edit: (root: string) => void = () => {}, key: Signer = w.signers[signer]!): Promise<string> {
    edit(w.root);
    w.git("add", "-A");
    const { tree } = await signAllScopes({ git: gitAt(w.root), base: w.git("write-tree").trim(), identity, branch: "main", signer: key, keys: { [signer]: [key.publicKey] }, markerLayout: 6 });
    w.git("read-tree", tree);
    w.git("checkout-index", "-f", "-a");
    w.git("commit", "-q", "-m", `convert by ${signer}`);
    return w.git("rev-parse", "HEAD").trim();
  }

  const boot = (w: Awaited<ReturnType<typeof unsignedWorld>>, tip: string) => bootstrapFromConversion({ git: gitAt(w.root), org: "acme", branch: "main", identity, tip, live: w.live });

  finding("AR-11 (G56 capture; confirms F2): a member who made themselves an admin by hand before the conversion cannot author the conversion a Mac upgrades to", async () => {
    // dev3 has push access and no role. While the org is unsigned nothing checks a pushed role edit, and every Mac pulls it.
    const w = await unsignedWorld(rolesEdit((r) => void r.admins.push("dev3")));
    const forged = await convert(w, "dev3", rolesEdit((r) => void (r.admins = ["dev3"])));
    const r = await boot(w, forged);
    expect(r).toHaveProperty("hold");
  });

  finding("AR-11 (G56 block; confirms F2): a forged conversion that fails its check does not leave a Mac needing an anchor once the genuine one is in the history", async () => {
    const w = await unsignedWorld(rolesEdit((r) => void r.admins.push("dev3")));
    // The forger signs with a key the forge does not list for them, so their conversion fails its check on every Mac.
    w.live.setForgeKeys("dev3", []);
    const forged = await convert(w, "dev3");
    expect(await boot(w, forged)).toHaveProperty("hold");
    // The genuine admin takes the forger's role away and converts.
    const genuine = await convert(w, "dev1", rolesEdit((r) => void (r.admins = ["dev1"])));
    expect(await boot(w, genuine)).toHaveProperty("record");
  });

  finding("AR-11 (G56 block, push access alone; confirms F2): a conversion that names a real admin as its signer, made with a key that is not theirs, does not leave a Mac needing an anchor once the genuine one is in the history", async () => {
    // No role edit and no role: dev3 signs with a key of their own, names dev1 as the signer, and lists that key under dev1 in the commit's own key directory.
    const w = await unsignedWorld();
    const notDev1s = await fileSigner("dev1", await makeKey(w.home, "upgrade-forged-dev1"));
    const forged = await convert(w, "dev1", () => {}, notDev1s);
    const first = await boot(w, forged);
    // dev1, the admin every Mac knew, then converts for real.
    const genuine = await convert(w, "dev1");
    const second = await boot(w, genuine);
    expect({ forgedAlone: "hold" in first ? "hold" : "record", afterTheGenuineOne: "hold" in second ? second.hold : "record" }).toEqual({ forgedAlone: "hold", afterTheGenuineOne: "record" });
  });

  test("G56, bounded: a conversion under the name of someone the Mac never knew as an admin holds and does not use up the upgrade", async () => {
    const w = await unsignedWorld();
    const forged = await convert(w, "dev3", rolesEdit((r) => void (r.admins = ["dev3"])));
    expect(await boot(w, forged)).toHaveProperty("hold");
    // The genuine admin's conversion behind it is still taken: the forged one was passed over, not decided.
    const genuine = await convert(w, "dev1", rolesEdit((r) => void (r.admins = ["dev1"])));
    expect(await boot(w, genuine)).toHaveProperty("record");
  });
});
