import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../lib/team/__tests__/org-world.ts";
import { chainWorld, keysEdit, rolesEdit, type ChainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { conversionState, walkToHead } from "../../lib/team/signing/__tests__/records.ts";
import { loadTrustRecord, saveTrustRecord } from "../../lib/team/signing/trust-store.ts";
import type { TrustState } from "../../lib/team/signing/types.ts";
import { walk } from "../../lib/team/signing/walk.ts";
import { updateTeamLocal } from "../../lib/team/team-local.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { teamRecover, type RecoverDeps } from "../team-recover.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

/** chainWorld (owner1 owns, dev1 admins) on a Mac with no trust record, run by itadmin, a repo admin with a forge-listed key. */
async function world() {
  const w = await chainWorld();
  const itadmin = await w.addSigner("itadmin");
  updateTeamLocal(w.p, "acme", { forgeUsername: "itadmin" });
  const printed: string[] = [];
  const deps: RecoverDeps = { probes: w.p, print: (s) => printed.push(s), identity: () => w.identity, live: async () => w.live, signer: async () => itadmin };
  return { w, deps, printed };
}

const gone = (w: ChainWorld, ...users: string[]) => users.forEach((u) => w.live.setPushAccess(u, "no"));
const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();

describe("rt team recover", () => {
  test("a prior owner who still has push access refuses the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-owners-remain", message: expect.stringContaining("owner1") });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a push access rt cannot read refuses: it can't confirm the old owners lost access", async () => {
    const { w, deps } = await world();
    gone(w, "owner1");
    w.live.setPushAccess("dev1", "unreadable");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-unconfirmed", message: "rt can't confirm the old owners lost access" });
    w.live.setPushAccess("dev1", "unknown");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-unconfirmed" });
  });

  test("someone who is not a repo admin is refused", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    w.live.setRepoAdmin("itadmin", "no");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-not-repo-admin" });
  });

  test("a recovery from a fresh clone is accepted by an owner-capable Mac's walk and recorded on this Mac", async () => {
    const { w, deps, printed } = await world();
    const other = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: head(w), live: w.live });
    gone(w, "owner1", "dev1");
    await teamRecover(["--owners", "itadmin", "--json"], {}, deps);
    const commit = head(w);
    expect(JSON.parse(printed[0]!)).toEqual({ ok: true, commit, owners: ["itadmin"], teamOwners: { widgets: ["dev2"] } });
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(commit);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(commit);
    const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: other.state, tip: commit, live: w.live });
    expect(r.outcomes.org).toMatchObject({ kind: "accepted", link: { seq: 2, commit } });
  });

  test("a read-only member Mac's walk holds at the recovery link as can't bridge", async () => {
    const { w, deps } = await world();
    const member: TrustState = await conversionState(w);
    gone(w, "owner1", "dev1");
    await teamRecover(["--owners", "itadmin"], {}, deps);
    for (const u of ["owner1", "dev1"]) w.live.setPushAccess(u, "unreadable");
    const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: member, tip: head(w), live: w.live });
    expect(r.outcomes.org).toMatchObject({ kind: "cant-bridge", at: { seq: 1 } });
  });

  test("a forged newer org state naming only absent owners never hides a real owner who still has access", async () => {
    const { w, deps } = await world();
    const mallory = await w.addSigner("mallory");
    // Someone with push access signs, with their own key and directory, a state naming an owner who never existed.
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["ghost"]; r.admins = []; })(root); keysEdit((k) => { for (const u of Object.keys(k)) delete k[u]; k.mallory = [mallory.publicKey]; })(root); }, signer: "mallory" });
    gone(w, "ghost", "dev1", "mallory");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-owners-remain", message: expect.stringContaining("owner1") });
  });

  test("with a trust record the prior roles are the accepted ones, so a demoted admin who kept push access does not block it", async () => {
    const { w, deps } = await world();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" });
    gone(w, "owner1");
    // dev1 stays a member with push access. With no record, history still names them as an admin:
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-owners-remain", message: expect.stringContaining("dev1") });
    // This Mac accepts the demotion while owner1 still has access, then owner1 leaves.
    w.live.setPushAccess("owner1", "yes");
    await walkToHead(w);
    gone(w, "owner1");
    await teamRecover(["--owners", "itadmin"], {}, deps);
    // This Mac's own walk accepted the recovery on top of what it already trusted.
    expect(loadTrustRecord("acme", "main")?.state.scopes.org).toMatchObject({ seq: 3, commit: head(w) });
  });

  test("uncommitted changes in the copy refuse before anything is signed", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "stray\n");
    w.git_("add", "-A");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-dirty" });
  });

  test("an unsigned edit at the tip (a teams block naming someone) is refused, never signed into the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await w.tamper(rolesEdit((r) => { r.teams.widgets = { owners: ["mallory"] }; }));
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-tip-changed" });
    expect(head(w)).toBe(before);
  });

  test("a Mac whose record is behind the tip refuses, so an owner added since its last walk is never missed", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    const owner2 = await w.addSigner("owner2");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["owner1", "owner2"]; })(root); keysEdit((k) => { k.owner2 = [owner2.publicKey]; })(root); }, signer: "owner1" });
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-not-walked", next: "rt team pull" });
  });

  test("a push that fails takes the recovery back and changes nothing", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, { ...deps, push: async () => { throw new Error("origin refused"); } })).rejects.toMatchObject({ code: "recover-push-failed" });
    expect(head(w)).toBe(before);
    expect(w.git_("status", "--porcelain").trim()).toBe("");
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a save another writer makes while the recovery is pushed is walked again, and the recovery is still recorded", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    gone(w, "owner1", "dev1");
    const push = async (dir: string, branch: string) => {
      w.git_("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      void dir;
      // The daemon saves the record meanwhile.
      const now = loadTrustRecord("acme", "main")!;
      saveTrustRecord({ ...now, state: { ...now.state, foreign: [...now.state.foreign, "f".repeat(40)] } });
    };
    await teamRecover(["--owners", "itadmin"], {}, { ...deps, push });
    expect(loadTrustRecord("acme", "main")?.state.scopes.org).toMatchObject({ seq: 2, commit: head(w) });
  });

  test("with no new owners named it says how to name them", async () => {
    const { deps } = await world();
    const cap = captureOut();
    try {
      await teamRecover([], {}, deps);
    } finally {
      cap.restore();
    }
    expect(cap.stderr()).toContain("Who are the new org owners?");
    expect(cap.stderr()).toContain("rt team recover --owners");
  });
});
