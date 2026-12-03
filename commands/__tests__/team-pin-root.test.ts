import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "child_process";
import { childEnv } from "../../lib/subprocess.ts";
import { cleanupOrgWorlds } from "../../lib/team/__tests__/org-world.ts";
import { chainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { walkToHead } from "../../lib/team/signing/__tests__/records.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { teamPinRoot, type PinRootDeps } from "../team-pin-root.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

async function world(answer: "written" | { refused: string } = "written") {
  const w = await chainWorld();
  const pinned: string[] = [];
  const printed: string[] = [];
  const deps: PinRootDeps = { probes: w.p, print: (s) => printed.push(s), pinFor: () => async (commit) => (pinned.push(commit), answer) };
  return { w, deps, pinned, printed };
}

describe("rt team pin-root", () => {
  test("pins the first signed commit of the chain this Mac's trust record accepted", async () => {
    const { w, deps, pinned, printed } = await world();
    await walkToHead(w);
    await teamPinRoot(["--json"], {}, deps);
    expect(pinned).toEqual([w.conversion]);
    expect(JSON.parse(printed[0]!)).toEqual({ ok: true, root: w.conversion });
  });

  test("says what it pinned", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    const cap = captureOut();
    try {
      await teamPinRoot([], {}, deps);
    } finally {
      cap.restore();
    }
    expect(cap.stdout() + cap.stderr()).toContain(`Pinned ${w.conversion.slice(0, 12)} as the acme org's first signed commit`);
  });

  test("refuses on a Mac with no trust record, and pins nothing", async () => {
    const { deps, pinned } = await world();
    await expect(teamPinRoot([], {}, deps)).rejects.toMatchObject({ code: "pin-root-no-record" });
    expect(pinned).toEqual([]);
  });

  test("a forge that refuses the pin says only a repo admin can write it", async () => {
    const { w, deps } = await world({ refused: "403 Forbidden" });
    await walkToHead(w);
    await expect(teamPinRoot([], {}, deps)).rejects.toMatchObject({ code: "pin-root-refused", message: expect.stringContaining("403 Forbidden"), why: expect.stringContaining("Owner") });
  });

  test("a forge with no setting only a repo admin can write refuses and says recovery needs a Mac that trusts the org", async () => {
    const { w, deps } = await world({ unsupported: "GitHub lets anyone with write access change a repository variable" } as never);
    await walkToHead(w);
    await expect(teamPinRoot([], {}, deps)).rejects.toMatchObject({ code: "pin-root-unsupported", message: expect.stringContaining("write access"), why: expect.stringContaining("trusts the org") });
  });

  test("an org on a forge rt cannot reach refuses", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    await expect(teamPinRoot([], {}, { ...deps, pinFor: () => null })).rejects.toMatchObject({ code: "pin-root-no-forge" });
  });

  test("pins the commit on this Mac's own line, never a back-dated copy merged in as the first parent", async () => {
    const { w, deps, pinned } = await world();
    await walkToHead(w);
    const env = { ...childEnv(), GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z" };
    const copy = execFileSync("git", ["-C", w.root, "commit-tree", `${w.conversion}^{tree}`, "-p", `${w.conversion}^`, "-m", "back-dated"], { env, encoding: "utf8" }).trim();
    const merge = w.git_("commit-tree", `${w.conversion}^{tree}`, "-p", copy, "-p", w.conversion, "-m", "merge").trim();
    w.git_("reset", "-q", "--hard", merge);
    await teamPinRoot([], {}, deps);
    expect(pinned).toEqual([w.conversion]);
  });

  test("a bare --team names no org", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    await expect(teamPinRoot(["--team"], {}, deps)).rejects.toMatchObject({ code: "usage" });
  });
});
