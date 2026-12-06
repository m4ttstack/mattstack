import { describe, expect, test } from "bun:test";
import { candidates, isCandidate } from "../horsey-copy-candidates.ts";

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

describe("candidates", () => {
  test("FastSetupSnapshot.swift is listed under setup and never under tray", () => {
    const snapshot = "rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift";
    expect(candidates("setup").some((c) => c.file === snapshot)).toBe(true);
    expect(candidates("tray").some((c) => c.file === snapshot)).toBe(false);
  });

  test("skips tests and superpowers docs", () => {
    const all = (["tray", "setup", "cli", "apps", "plugins", "docs"] as const).flatMap((a) => candidates(a));
    expect(all.filter((c) => /__tests__|\.test\.|docs\/superpowers\//.test(c.file))).toEqual([]);
  });
});
