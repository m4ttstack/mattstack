import { describe, expect, test } from "bun:test";
import { childEnv } from "../../lib/subprocess.ts";
import { AREAS, candidates, isCandidate, isCandidateLine } from "../horsey-copy-candidates.ts";

describe("isCandidate", () => {
  test.each([
    ['"mattstack is not open"'],
    ['title: "mattstack"'],
    ["# What mattstack does"],
    ['"Open .mattstack links in the mattstack window"'],
    ["Open mattstack.app, then Retry"],
    ["mattstack: an agentic application stack"],
  ])("%s says the product name", (line) => {
    expect(isCandidate(line)).toBe(true);
  });

  test.each([
    ["~/.mattstack/rt"],
    ["https://board.mattstack"],
    ["@mattstack/ui"],
    ["/mattstack:work"],
    ["com.mattstack.app"],
    ["MATTSTACK_FLAVOR"],
    ["mattstack-notary"],
    ["MattstackCore"],
    ["isMattstackRemote"],
    ["mattstack://join/abc"],
    ["plugins/mattstack/skills"],
    ["m4ttstack/mattstack"],
    ['getSetting("mattstack.appPath")'],
    ["mattstack.roster"],
    ["mattstack-age-key and mattstack-signing-key"],
    ["herdr session mattstack-bg"],
    ["apps/deck/mattstack.deck.json"],
    ["Open .mattstack links in the horsey window"],
    ["key === 'mattstack.tracking'"],
    ["claude plugin update mattstack@mattstack"],
    ["install.mattstack.dev"],
  ])("%s keeps only kept forms", (line) => {
    expect(isCandidate(line)).toBe(false);
  });
});

describe("isCandidateLine", () => {
  test("a code line with no string literal is code, not copy", () => {
    expect(isCandidateLine("lib/x.ts", "if (!mattstack) return [];")).toBe(false);
    expect(isCandidateLine("lib/x.ts", "const mattstack = lockedMattstack(dir);")).toBe(false);
    expect(isCandidateLine("lib/x.ts", "for (const mattstack of settledDirs(dir)) {")).toBe(false);
    expect(isCandidateLine("lib/x.ts", "mattstack: engine.version,")).toBe(false);
  });

  test("a prose line inside JSX text or a multi-line template is copy", () => {
    expect(isCandidateLine("apps/chat/src/A.tsx", "bugs or feature requests for mattstack. Messages are sent")).toBe(true);
    expect(isCandidateLine("apps/deck/src/cli/commands.ts", "deck adopt <name> [--json]   claim a user app as a mattstack product")).toBe(true);
  });

  test("a code line's string literal is copy", () => {
    expect(isCandidateLine("lib/x.ts", 'fail("mattstack is not open");')).toBe(true);
    expect(isCandidateLine("Sources/A.swift", "Text(\"Quit mattstack\")")).toBe(true);
  });

  test("a code comment is skipped, and a prose line counts without quotes", () => {
    expect(isCandidateLine("lib/x.ts", "// mattstack is not open")).toBe(false);
    expect(isCandidateLine("docs/x.md", "mattstack runs your agents")).toBe(true);
  });
});

describe("cli", () => {
  test("a bare --area exits 2 like an unknown area", () => {
    const r = Bun.spawnSync(["bun", "scripts/horsey-copy-candidates.ts", "--area"], { env: childEnv() });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("areas: tray, setup, cli, apps, packages, plugins, docs");
  });
});

describe("candidates", () => {
  test("FastSetupSnapshot.swift is listed under setup and never under tray", () => {
    const snapshot = "rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift";
    expect(candidates("setup").some((c) => c.file === snapshot)).toBe(true);
    expect(candidates("tray").some((c) => c.file === snapshot)).toBe(false);
  });

  test("apps skips build output and recorded fixtures, and leaves READMEs to docs", () => {
    const apps = candidates("apps").map((c) => c.file);
    expect(apps.filter((f) => /\/generated\/|^apps\/console\/(src\/server|scripts)\/fixtures\/|README\.md$/.test(f))).toEqual([]);
    expect(candidates("docs").some((c) => c.file === "apps/deck/README.md")).toBe(true);
  });

  test("packages covers the shared kits and app server, not rt-client, and leaves READMEs to docs", () => {
    const files = candidates("packages").map((c) => c.file);
    expect(files).toContain("packages/server/src/shell-handoff.ts");
    expect(files.filter((f) => f.startsWith("packages/rt-client/") || f.endsWith("README.md"))).toEqual([]);
  });

  test("cli leaves READMEs to docs", () => {
    expect(candidates("cli").filter((c) => c.file.endsWith("README.md"))).toEqual([]);
  });

  test("skips tests and superpowers docs", () => {
    const all = AREAS.flatMap((a) => candidates(a));
    expect(all.filter((c) => /__tests__|\.test\.|docs\/superpowers\//.test(c.file))).toEqual([]);
  });
});
