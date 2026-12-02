import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { commitFiles } from "../../create.ts";
import { realMintInviteSeams } from "../../invite.ts";
import { pullOrgClone } from "../../org-pull.ts";
import { manifestHash } from "../manifest.ts";
import type { OrgSigning } from "../org-writes.ts";
import { loadTrustRecord } from "../trust-store.ts";
import { walk } from "../walk.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, walkToHead } from "./records.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

const ORG_STORE = "mattstack/org/settings.org.jsonc";
const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";

const signingAs = (w: ChainWorld, who = "dev1"): OrgSigning => ({ signer: async () => w.signers[who]!, live: async () => w.live });

function orgSetting(value: unknown): (root: string) => void {
  return (root) => {
    const store = JSON.parse(readFileSync(join(root, ORG_STORE), "utf8")) as Record<string, unknown>;
    writeFileSync(join(root, ORG_STORE), `${JSON.stringify({ ...store, "rt.example": value }, null, 2)}\n`);
  };
}

async function acceptedElsewhere(w: ChainWorld, tip: string) {
  return (await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip, live: w.live })).outcomes;
}

/** A tampered widgets change on origin; this Mac stays where it was. */
async function tamperedOrigin(w: ChainWorld): Promise<string> {
  const here = headOf(w);
  const forged = await w.tamper(setTitle("forged"));
  w.git_("push", "-q", "origin", "main");
  w.git_("reset", "-q", "--hard", here);
  return forged;
}

const pull = (w: ChainWorld) => pullOrgClone(w.p, "acme", { signing: signingAs(w), token: async () => null, gate: async () => null });

describe("org writes route through the choke points", () => {
  test("an invitee's roster commit is signed and another Mac accepts it", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    orgSetting("newbie is on the roster")(w.root);
    await realMintInviteSeams(signingAs(w)).publishRoster(w.p, "acme", "newbie", w.remote, null);
    const tip = w.atOrigin("rev-parse", "refs/heads/main").trim();
    expect(tip).toBe(headOf(w));
    expect(w.git_("log", "-1", "--format=%s").trim()).toBe("team: invite newbie");
    expect((await w.manifest("org")).body.signer.username).toBe("dev1");
    expect((await acceptedElsewhere(w, tip)).org?.kind).toBe("accepted");
  });

  test("commitFiles signs the scopes it changes", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const before = await w.manifest("team:widgets");
    setTitle("shared by dev1")(w.root);
    expect(await commitFiles(w.p, "acme", [TEAM_STORE], "skills: new pack", { signing: signingAs(w) })).toBe(true);
    const m = await w.manifest("team:widgets");
    expect(m.body.prev).toBe(manifestHash(before));
    expect(loadTrustRecord("acme", w.branch)!.local["team:widgets"]?.commit).toBe(headOf(w));
    expect((await acceptedElsewhere(w, headOf(w)))["team:widgets"]?.kind).toBe("accepted");
  });

  test("commitFiles into a scope changed outside mattstack says rt held the commit", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    await walkToHead(w);
    setTitle("mine")(w.root);
    await expect(commitFiles(w.p, "acme", [TEAM_STORE], "skills: new pack", { signing: signingAs(w) })).rejects.toThrow("rt held the commit: the widgets team was changed outside mattstack");
  });

  test("commitFiles that would commit one scope and hold another commits nothing, so its failure leaves no partial commit", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    await walkToHead(w);
    const before = headOf(w);
    const local = loadTrustRecord("acme", w.branch)!.local;
    setTitle("mine")(w.root);
    orgSetting("mine too")(w.root);
    await expect(commitFiles(w.p, "acme", [TEAM_STORE, ORG_STORE], "skills: new pack", { signing: signingAs(w) })).rejects.toThrow("rt held the commit: the widgets team was changed outside mattstack");
    expect(headOf(w)).toBe(before);
    expect(loadTrustRecord("acme", w.branch)!.local).toEqual(local);
    expect(w.git_("diff", "HEAD", "--name-only").trim().split("\n").sort()).toEqual([ORG_STORE, TEAM_STORE].sort());
  });

  test("rt team pull moves onto a tampered tip and names the scope it holds", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const forged = await tamperedOrigin(w);
    const r = await pull(w);
    expect(r.outcome).toBe("pulled");
    expect(headOf(w)).toBe(forged);
    expect(r.held).toEqual([expect.stringContaining("rt held the widgets team: it was changed outside mattstack")]);
  });

  test("rt team pull on a signed clone already at origin's tip still names the scope it holds", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    w.git_("push", "-q", "origin", "main");
    await walkToHead(w);
    const r = await pull(w);
    expect(r.outcome).toBe("up-to-date");
    expect(r.held).toEqual([expect.stringContaining("rt held the widgets team: it was changed outside mattstack")]);
  });

  test("rt team pull on a Mac that is not anchored, already at origin's tip, holds rather than reading up to date", async () => {
    const w = await chainWorld();
    w.git_("push", "-q", "origin", "main");
    const r = await pull(w);
    expect(r).toMatchObject({ outcome: "held", detail: expect.stringContaining("rt held the pull: this Mac is not anchored") });
  });

  test("rt team pull on a Mac that is not anchored holds the pull and moves nothing", async () => {
    const w = await chainWorld();
    w.git_("push", "-q", "origin", "main");
    const here = headOf(w);
    await tamperedOrigin(w);
    const r = await pull(w);
    expect(r).toMatchObject({ outcome: "held", detail: expect.stringContaining("rt held the pull: this Mac is not anchored") });
    expect(headOf(w)).toBe(here);
  });
});
