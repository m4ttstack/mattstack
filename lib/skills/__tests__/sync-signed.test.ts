import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds, orgWorld } from "../../team/__tests__/org-world.ts";
import { chainWorld, setTitle, type ChainWorld } from "../../team/signing/__tests__/chain-world.ts";
import { conversionState, headOf, walkToHead } from "../../team/signing/__tests__/records.ts";
import type { OrgSigning } from "../../team/signing/org-writes.ts";
import { loadTrustRecord } from "../../team/signing/trust-store.ts";
import { walk } from "../../team/signing/walk.ts";
import { realOrgCloneGit } from "../sync.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

const signingAs = (w: ChainWorld, who: string): OrgSigning => ({ signer: async () => w.signers[who]!, live: async () => w.live });
const PLUGIN = "mattstack/teams/widgets/plugin/.claude-plugin/plugin.json";

describe("rt skills sync on a signed org", () => {
  test("the pack publish signs its commit, and another Mac accepts it", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    mkdirSync(join(w.root, "mattstack/teams/widgets/plugin/.claude-plugin"), { recursive: true });
    writeFileSync(join(w.root, PLUGIN), `${JSON.stringify({ name: "widgets", version: "1.0.1" })}\n`);
    w.git_("add", "--", PLUGIN);
    const r = await realOrgCloneGit(signingAs(w, "dev2")).commit(w.root, "skills: widgets v1.0.1");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(headOf(w).slice(0, 12));
    expect((await w.manifest("team:widgets")).body.signer.username).toBe("dev2");
    const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("undoing the pack publish commit takes its local link back too, so the next publish is not held", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    const before = loadTrustRecord("acme", w.branch)!;
    mkdirSync(join(w.root, "mattstack/teams/widgets/plugin/.claude-plugin"), { recursive: true });
    writeFileSync(join(w.root, PLUGIN), `${JSON.stringify({ name: "widgets", version: "1.0.1" })}\n`);
    w.git_("add", "--", PLUGIN);
    const git = realOrgCloneGit(signingAs(w, "dev2"));
    expect((await git.commit(w.root, "skills: widgets v1.0.1")).code).toBe(0);
    const made = headOf(w);
    expect((await git.undo!(w.root, made, "test undo")).code).toBe(0);
    expect(headOf(w)).toBe(w.git_("rev-parse", `${made}~1`).trim());
    expect(loadTrustRecord("acme", w.branch)!.local).toEqual(before.local);
    const again = await git.commit(w.root, "skills: widgets v1.0.1");
    expect(again.code).toBe(0);
    expect(again.held).toBeUndefined();
  });

  test("a pack publish into a scope changed outside mattstack is held, in rt's words", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    await walkToHead(w);
    mkdirSync(join(w.root, "mattstack/teams/widgets/plugin/.claude-plugin"), { recursive: true });
    writeFileSync(join(w.root, PLUGIN), `${JSON.stringify({ name: "widgets", version: "1.0.1" })}\n`);
    w.git_("add", "--", PLUGIN);
    const before = headOf(w);
    const r = await realOrgCloneGit(signingAs(w, "dev2")).commit(w.root, "skills: widgets v1.0.1");
    expect(r.held).toContain("rt held the commit: the widgets team was changed outside mattstack");
    expect(headOf(w)).toBe(before);
  });

  test("a publish that holds one scope commits the rest and names the held scope", async () => {
    const w = await chainWorld();
    await w.tamper(setTitle("forged"));
    await walkToHead(w);
    mkdirSync(join(w.root, "mattstack/teams/widgets/plugin/.claude-plugin"), { recursive: true });
    writeFileSync(join(w.root, PLUGIN), `${JSON.stringify({ name: "widgets", version: "1.0.1" })}\n`);
    writeFileSync(join(w.root, ".claude-plugin/marketplace.json"), `${JSON.stringify({ name: "acme", owner: { name: "acme" }, plugins: [{ name: "widgets" }] }, null, 2)}\n`);
    w.git_("add", "--", PLUGIN, ".claude-plugin/marketplace.json");
    const before = headOf(w);
    const r = await realOrgCloneGit(signingAs(w, "dev1")).commit(w.root, "skills: widgets v1.0.1");
    expect(r.code).toBe(0);
    expect(r.held).toContain("rt held the commit: the widgets team was changed outside mattstack");
    expect(r.heldScopes).toEqual(["team:widgets"]);
    expect(w.git_("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort()).toEqual([".claude-plugin/marketplace.json", "mattstack/manifest.json"]);
    expect(headOf(w)).not.toBe(before);
  });

  test("the pack pull fast-forwards only: a clone with its own commits that origin moved past is refused and left alone", async () => {
    const w = orgWorld();
    const base = w.git("rev-parse", "HEAD").trim();
    w.git("commit", "-q", "--allow-empty", "-m", "origin moved");
    w.git("push", "-q", "origin", "main");
    const tip = w.git("rev-parse", "HEAD").trim();
    w.git("reset", "-q", "--hard", base);
    w.git("commit", "-q", "--allow-empty", "-m", "mine");
    const mine = w.git("rev-parse", "HEAD").trim();
    w.git("fetch", "-q", "origin");
    const refused = await realOrgCloneGit().pull(w.root, tip);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("not possible to fast-forward");
    expect(w.git("rev-parse", "HEAD").trim()).toBe(mine);
    w.git("reset", "-q", "--hard", base);
    const moved = await realOrgCloneGit().pull(w.root, tip);
    expect(moved.code).toBe(0);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(tip);
  });
});
