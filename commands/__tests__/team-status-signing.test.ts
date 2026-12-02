import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds, orgWorld } from "../../lib/team/__tests__/org-world.ts";
import { chainWorld, setTitle, type ChainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { walkToHead } from "../../lib/team/signing/__tests__/records.ts";
import { keepScope, revertScope } from "../../lib/team/signing/revert.ts";
import { renderPlain } from "../../lib/ui/out-plain.ts";
import * as out from "../../lib/ui/out.ts";
import { signingBlocks, teamStatus, type TeamDeps } from "../team.ts";

setDefaultTimeout(90_000);
afterEach(() => {
  cleanupOrgWorlds();
  out.__test__.reset();
});

const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";

function deps(p: TeamDeps["probes"], entry: Record<string, unknown> = {}): TeamDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    probes: p,
    print: (s: string) => lines.push(s),
    exit: () => {
      throw new Error("exit sentinel");
    },
    daemon: async (cmd: string) => (cmd === "team:snapshot-status" ? { ok: true, data: [{ slug: "acme", lastPullAt: 0, lastPushAt: 0, lastPullSkipped: null, conflicted: null, pullOnly: false, ...entry }] } : null),
    statusRead: () => undefined,
    lines,
  } as unknown as TeamDeps & { lines: string[] };
}

async function signing(w: { p: TeamDeps["probes"] }, entry: Record<string, unknown> = {}) {
  const d = deps(w.p, entry);
  await teamStatus(["--team", "acme", "--json", "--sync"], {}, d);
  return JSON.parse(d.lines[0]!).signing;
}

describe("rt team status --json signing", () => {
  test("an unsigned org reads signing: null", async () => {
    const w = orgWorld();
    expect(await signing(w)).toBeNull();
  });

  test("a Mac that is not anchored lists every scope as cleared by an anchor", async () => {
    const w = await chainWorld();
    const s = await signing(w);
    expect(s.anchored).toBe(false);
    expect(s.held.map((h: { scope: string; clears: string }) => [h.scope, h.clears])).toEqual([["org", "anchor"], ["team:widgets", "anchor"]]);
  });

  test("a stale signer's scope names the signer, its files, and review as what clears it", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("by a leaver"), signer: "dev2" });
    w.live.setKeyListed("dev2", "no");
    await walkToHead(w);
    const s = await signing(w);
    expect(s.anchored).toBe(true);
    expect(s.held).toEqual([{ scope: "team:widgets", reason: "stale-signer", since: expect.any(String), by: { name: "dev2", verified: true }, files: [TEAM_STORE], clears: "review" }]);
  });

  test("a reviewed stale signer's scope waits for the push and no longer asks for a review", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("by a leaver"), signer: "dev2" });
    w.live.setKeyListed("dev2", "no");
    const record = await walkToHead(w);
    await keepScope({ git: w.git, p: w.p, org: "acme", record, scope: "team:widgets", signer: w.signers.dev1!, identity: w.identity, branch: w.branch });
    const s = await signing(w);
    expect(s.held).toEqual([expect.objectContaining({ scope: "team:widgets", reason: "waiting", clears: "wait" })]);
  });

  test("a save the signing step held waits for its push, and status names the scope", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    expect((await signing(w, { pushWaitsOn: ["team:widgets"] })).pushWaitsOn).toEqual(["team:widgets"]);
  });

  test("a tampered scope that was put back reads tampered, with nothing for the person to run", async () => {
    const w: ChainWorld = await chainWorld();
    await w.tamper(setTitle("forged"));
    const record = await walkToHead(w);
    await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "team:widgets", signer: w.signers.dev1!, identity: w.identity, branch: w.branch });
    const s = await signing(w);
    expect(s.held).toEqual([expect.objectContaining({ scope: "team:widgets", reason: "tampered", clears: "none" })]);
  });

  test("a tampered scope lists its changed files, a file named manifest.json included", async () => {
    const w = await chainWorld();
    await w.tamper((root) => {
      mkdirSync(join(root, "mattstack/teams/widgets/plugin"), { recursive: true });
      writeFileSync(join(root, "mattstack/teams/widgets/plugin/manifest.json"), "{}\n");
    });
    await walkToHead(w);
    const s = await signing(w);
    expect(s.held).toEqual([expect.objectContaining({ scope: "team:widgets", reason: "tampered", files: ["mattstack/teams/widgets/plugin/manifest.json"], by: { name: "dev1", verified: false } })]);
  });

  test("the human status prints one line per held scope with what clears it", () => {
    const text = renderPlain(signingBlocks({ anchored: true, pushWaitsOn: [], held: [{ scope: "team:widgets", reason: "stale-signer", since: "2026-12-01T00:00:00Z", by: { name: "dev2", verified: true }, files: [TEAM_STORE], clears: "review" }] }, "acme"));
    expect(text).toContain("rt team review widgets --team acme");
    expect(renderPlain(signingBlocks({ anchored: false, pushWaitsOn: [], held: [{ scope: "org", reason: "unverifiable", since: "", by: null, files: [], clears: "anchor" }] }, "acme"))).toContain("rt team anchor accept --team acme");
  });
});
