import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import { childEnv } from "../../lib/subprocess.ts";

const ROOT = join(import.meta.dir, "..", "..");
const BRAND_ENV = "rt-tray/brand-env.sh";

function source(flavor: string, print: string, env = childEnv()) {
  const r = Bun.spawnSync(["bash", "-c", `source ${BRAND_ENV} ${flavor} && ${print}`], { cwd: ROOT, env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("rt-tray/brand-env.sh dev sets the bundle, display and feed from the brand", () => {
  expect(source("dev", 'printf "%s|%s|%s" "$BUNDLE_NAME" "$DISPLAY_NAME" "$SU_FEED_URL"').out).toBe(
    "mattstack-dev|mattstack-dev|https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml"
  );
});

test("rt-tray/brand-env.sh prod sets the bundle, display name and every URL scheme", () => {
  expect(source("prod", 'printf "%s|%s|%s" "$BUNDLE_NAME" "$DISPLAY_NAME" "$URL_SCHEMES"').out).toBe(
    "mattstack|mattstack|horsey\nmattstack"
  );
});

test("rt-tray/brand-env.sh matches the flavor's tray under any of its bundle names, and never the other flavor's", () => {
  const lines = [
    "/Applications/mattstack.app/Contents/MacOS/mattstack",
    "/Applications/horsey.app/Contents/MacOS/mattstack -psn_0_1",
    "/Applications/mattstack-dev.app/Contents/MacOS/mattstack-dev",
    "/Applications/horsey-dev.app/Contents/MacOS/mattstack-dev",
    "/Applications/other.app/Contents/MacOS/mattstack",
  ].join("\n");
  const matches = (flavor: string, exe: string) =>
    source(flavor, `printf '%s\\n' "$TRAY_LINES" | grep -E "$(brand_process_pattern ${exe})"`, { ...childEnv(), TRAY_LINES: lines })
      .out.trim()
      .split("\n");
  expect(matches("prod", "mattstack")).toEqual([
    "/Applications/mattstack.app/Contents/MacOS/mattstack",
    "/Applications/horsey.app/Contents/MacOS/mattstack -psn_0_1",
  ]);
  expect(matches("dev", "mattstack-dev")).toEqual([
    "/Applications/mattstack-dev.app/Contents/MacOS/mattstack-dev",
    "/Applications/horsey-dev.app/Contents/MacOS/mattstack-dev",
  ]);
});

/** A bun stub on PATH: logs each call, then runs `body`. */
function stubBun(body: string): { env: Record<string, string | undefined>; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "brand-env-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "bun"), `#!/bin/bash\necho call >> "${log}"\n${body}\n`);
  chmodSync(join(dir, "bun"), 0o755);
  writeFileSync(log, "");
  return { env: { ...childEnv(), PATH: `${dir}:${process.env.PATH}` }, log };
}

test("rt-tray/brand-env.sh fails loudly when a field comes back empty", () => {
  const { env } = stubBun("exit 0");
  const r = source("prod", "true", env);
  expect(r.code).toBe(1);
  expect(r.err).toContain("✗ brand: cannot read");
});

test("rt-tray/brand-env.sh reads every name in one bun run", () => {
  const { env, log } = stubBun(`exec "${process.execPath}" "$@"`);
  expect(source("dev", 'printf "%s" "$BUNDLE_NAME"', env).out).toBe("mattstack-dev");
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
});

test("rt-tray/brand-env.sh fails loudly when bun is missing", () => {
  const r = source("prod", "true", { ...childEnv(), PATH: "/usr/bin:/bin" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("✗ brand:");
});
