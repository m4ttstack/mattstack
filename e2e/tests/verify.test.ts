import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync } from "fs";
import { join } from "path";
import { createTestHome, rt, rtRaw } from "../harness.ts";
import { trayBundleNames } from "../../lib/rt-paths.ts";

interface VerifyCheck {
  name: string;
  status: "pass" | "fail" | "warn" | "skip";
  detail: string;
  severity: "critical" | "warning" | "info";
}

interface VerifyOutput {
  passed: boolean;
  summary: {
    total: number;
    pass: number;
    fail: number;
    warn: number;
    skip: number;
  };
  checks: VerifyCheck[];
}

describe("verify", () => {
  let home: string;
  let cleanup: () => void;
  let verifyResult: VerifyOutput;

  beforeAll(async () => {
    ({ path: home, cleanup } = createTestHome());

    // Trigger first-run setup so the HOME is initialized
    await rtRaw(["daemon", "install"], { home });

    // Now run verify --json against the initialized HOME
    const result = await rt(["verify", "--json"], { home });
    verifyResult = JSON.parse(result.stdout);
  }, 60_000);

  afterAll(() => cleanup());

  function findCheck(name: string): VerifyCheck | undefined {
    return verifyResult.checks.find((c) => c.name === name);
  }

  test("verify returns valid JSON structure", () => {
    expect(verifyResult).toHaveProperty("passed");
    expect(typeof verifyResult.passed).toBe("boolean");
    expect(verifyResult.summary).toHaveProperty("total");
    expect(verifyResult.summary).toHaveProperty("pass");
    expect(verifyResult.summary).toHaveProperty("fail");
    expect(verifyResult.summary).toHaveProperty("warn");
    expect(verifyResult.summary).toHaveProperty("skip");
    expect(Array.isArray(verifyResult.checks)).toBe(true);
    expect(verifyResult.checks.length).toBeGreaterThan(0);
  });

  test("rt binary check passes", () => {
    const check = findCheck("tool.rt");
    expect(check).toBeDefined();
    expect(check!.status).toBe("pass");
  });

  test("active flavor's tray app: hard-fails when genuinely nowhere on this machine", () => {
    // installedTrayAppPath (Item 5) also checks the real, absolute
    // /Applications — a location the fixture `home` (passed as the
    // subprocess's HOME) can never isolate, unlike ~/Applications. A machine
    // that genuinely has the bundle installed there is expected to pass this
    // check even against an otherwise-empty fixture home, so assert against
    // that reality instead of assuming a fixed "always fails" outcome.
    // The compiled rt the harness spawns is the prod app's by build.
    const check = findCheck("tool.app");
    expect(check).toBeDefined();
    const reallyInstalledSystemWide = trayBundleNames("prod").some((name) => existsSync(join("/Applications", name)));
    expect(check!.status).toBe(reallyInstalledSystemWide ? "pass" : "fail");
  });

  // The plan's tool.app row (lib/setup/validators/rt-health.ts) checks only
  // the active flavor — there is no longer a separate row for the inactive
  // one, so there is nothing to assert "never a failure" about.

  test("daemon checks warn in CI (no Login Items approval)", () => {
    const daemon = findCheck("tool.daemon");
    if (daemon) {
      expect(["warn", "fail", "skip"]).toContain(daemon.status);
    }
  });
});
