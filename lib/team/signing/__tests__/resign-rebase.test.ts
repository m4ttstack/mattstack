import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { checkOrg } from "../check-org.ts";
import { commitSigned } from "../commit-signed.ts";
import { manifestHash, manifestPath } from "../manifest.ts";
import { stripLocalManifests, stripRebaseResign } from "../resign-rebase.ts";
import { loadTrustRecord } from "../trust-store.ts";
import { walk } from "../walk.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, walkToHead } from "./records.ts";

setDefaultTimeout(60_000);
afterEach(() => cleanupOrgWorlds());

const NOTES = "mattstack/teams/widgets/notes.md";
const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";
const ORG_STORE = "mattstack/org/settings.org.jsonc";
const TIP = "refs/remotes/origin/main";

function writeNotes(text: string): (root: string) => void {
  return (root) => {
    mkdirSync(join(root, "mattstack/teams/widgets"), { recursive: true });
    writeFileSync(join(root, NOTES), text);
  };
}

/** origin gets the conversion, then `colleague` on top; this clone is set back to the conversion with a record that accepted it. */
async function withColleague(w: ChainWorld, colleague: () => Promise<unknown>): Promise<void> {
  await walkToHead(w);
  w.git_("push", "-q", "origin", "main");
  await colleague();
  w.git_("push", "-q", "origin", "main");
  w.git_("reset", "-q", "--hard", w.conversion);
}

async function localChange(w: ChainWorld, edit: (root: string) => void, signer = "dev1") {
  edit(w.root);
  w.git_("add", "-A");
  const r = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers[signer]!, identity: w.identity, branch: w.branch, message: "local change", live: w.live });
  expect(r.commit).not.toBeNull();
  return r;
}

async function fetchAndCheck(w: ChainWorld) {
  w.git_("fetch", "-q", "origin");
  const tip = w.git_("rev-parse", TIP).trim();
  const checked = await checkOrg({ org: "acme", branch: w.branch, identity: w.identity, git: w.git, tip, head: headOf(w), live: w.live });
  if ("notAnchored" in checked) throw new Error("not anchored");
  return { tip, record: checked.record };
}

const run = (w: ChainWorld, tip: string) => stripRebaseResign({ git: w.git, p: w.p, org: "acme", branch: w.branch, identity: w.identity, signer: w.signers.dev1!, live: w.live, tip });

describe("strip, rebase, re-sign", () => {
  test("a local signed change and a colleague's push to the same scope rebase cleanly and re-sign at their seq + 1", async () => {
    const w = await chainWorld();
    await withColleague(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    await localChange(w, writeNotes("mine\n"));
    const { tip } = await fetchAndCheck(w);
    const theirs = await w.manifest("team:widgets", tip);
    const r = await run(w, tip);
    expect(r.outcome).toBe("rebased");
    expect(r.held).toEqual([]);
    expect(w.git_("rev-parse", "HEAD^").trim()).toBe(tip);
    const mine = await w.manifest("team:widgets");
    expect(mine.body.seq).toBe(theirs.body.seq + 1);
    expect(mine.body.prev).toBe(manifestHash(theirs));
    expect(mine.body.signer.username).toBe("dev1");
    expect(readFileSync(join(w.root, NOTES), "utf8")).toBe("mine\n");
    expect(JSON.parse(readFileSync(join(w.root, TEAM_STORE), "utf8"))["board.title"]).toBe("theirs");
    expect(w.git_("status", "--porcelain")).toBe("");
    expect(loadTrustRecord("acme", w.branch)!.local["team:widgets"]).toEqual({ manifestHash: manifestHash(mine), seq: mine.body.seq, commit: headOf(w) });
    const second = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(second.outcomes["team:widgets"]).toEqual({ kind: "accepted", link: { manifestHash: manifestHash(mine), seq: mine.body.seq, commit: headOf(w) } });
  });

  test("local commits that never touched a manifest rebase exactly as today", async () => {
    const w = await chainWorld();
    await withColleague(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    w.git_("fetch", "-q", "origin");
    const before = headOf(w);
    const base = w.git_("merge-base", "HEAD", TIP).trim();
    expect(await stripLocalManifests({ git: w.git, p: w.p, org: "acme", branch: w.branch, base })).toEqual({ stripped: [] });
    expect(headOf(w)).toBe(before);
  });

  test("a content conflict still stops as today", async () => {
    const w = await chainWorld();
    await withColleague(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    await localChange(w, setTitle("mine"));
    const { tip } = await fetchAndCheck(w);
    const r = await run(w, tip);
    expect(r.outcome).toBe("conflict");
    expect(r.detail).toContain("settings.team.jsonc");
    expect(r.detail).not.toContain("manifest.json");
    const gitDir = w.git_("rev-parse", "--absolute-git-dir").trim();
    expect(existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))).toBe(false);
  });

  test("a re-sign held by a tampered remote base leaves the change staged, out of every commit, and the push waiting", async () => {
    const w = await chainWorld();
    await withColleague(w, () => w.tamper(setTitle("forged")));
    await localChange(w, writeNotes("mine\n"));
    const { tip, record } = await fetchAndCheck(w);
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    const r = await run(w, tip);
    expect(r.outcome).toBe("rebased");
    expect(r.held.map((h) => h.scope)).toEqual(["team:widgets"]);
    expect(r.pushWaits).toBe(true);
    expect(headOf(w)).toBe(tip);
    expect(w.git_("log", "--format=%H", `${tip}..HEAD`).trim()).toBe("");
    expect(w.git_("diff", "--cached", "--name-only").trim()).toBe(NOTES);
    expect(loadTrustRecord("acme", w.branch)!.local["team:widgets"]).toBeUndefined();
  });

  test("staged and unstaged work outside the local commits survives the strip, rebase and re-sign", async () => {
    const w = await chainWorld();
    await withColleague(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    await localChange(w, writeNotes("mine\n"));
    const store = JSON.parse(readFileSync(join(w.root, ORG_STORE), "utf8")) as Record<string, unknown>;
    writeFileSync(join(w.root, ORG_STORE), `${JSON.stringify({ ...store, "rt.example": "staged" }, null, 2)}\n`);
    w.git_("add", ORG_STORE);
    writeFileSync(join(w.root, ".claude-plugin", "marketplace.json"), "{}\n");
    const { tip } = await fetchAndCheck(w);
    const r = await run(w, tip);
    expect(r.outcome).toBe("rebased");
    expect(w.git_("show", "--name-only", "--format=", "HEAD").trim().split("\n").sort()).toEqual([manifestPath("team:widgets"), NOTES]);
    expect(w.git_("diff", "--cached", "--name-only").trim()).toBe(ORG_STORE);
    expect(w.git_("diff", "--name-only").trim()).toBe(".claude-plugin/marketplace.json");
    expect(w.git_("for-each-ref", "refs/mattstack/kept-work").trim()).toBe("");
  });

  test("uncommitted work that clashes with the pulled change is kept under a ref and reported", async () => {
    const w = await chainWorld();
    await withColleague(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    await localChange(w, writeNotes("mine\n"));
    setTitle("dirty")(w.root);
    const { tip } = await fetchAndCheck(w);
    const r = await run(w, tip);
    expect(r.outcome).toBe("rebased");
    expect(r.keptWorkAt).toMatch(/^[0-9a-f]{40}$/);
    expect(w.git_("rev-parse", "refs/mattstack/kept-work").trim()).toBe(r.keptWorkAt!);
    expect(w.git_("show", `${r.keptWorkAt}:${TEAM_STORE}`)).toContain("dirty");
  });
});

