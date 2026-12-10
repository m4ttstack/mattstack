import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "path";
import { brand } from "../../packages/brand/src/index.ts";
import { childEnv } from "../../lib/subprocess.ts";

const ROOT = join(import.meta.dir, "..", "..");
const BRAND_ENV = "rt-tray/brand-env.sh";

function source(flavor: string, print: string, env = childEnv()) {
  const r = Bun.spawnSync(["bash", "-c", `source ${BRAND_ENV} ${flavor} && ${print}`], { cwd: ROOT, env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("rt-tray/brand-env.sh dev sets the bundle, display and feed from the brand", () => {
  expect(source("dev", 'printf "%s|%s|%s" "$BUNDLE_NAME" "$DISPLAY_NAME" "$SU_FEED_URL"').out).toBe(
    `${brand.devName}|${brand.devName}|${brand.feedUrl}`
  );
});

test("rt-tray/brand-env.sh prod sets the bundle, display name and every URL scheme", () => {
  expect(source("prod", 'printf "%s|%s|%s" "$BUNDLE_NAME" "$DISPLAY_NAME" "$URL_SCHEMES"').out).toBe(
    `${brand.name}|${brand.displayName}|${brand.allNames.join("\n")}`
  );
});

test("rt-tray/brand-env.sh matches the flavor's tray, and never the other flavor's or another name's", () => {
  const lines = [
    "/Applications/mattstack.app/Contents/MacOS/mattstack",
    "/Applications/mattstack-dev.app/Contents/MacOS/mattstack-dev",
    "/Applications/other.app/Contents/MacOS/mattstack",
  ].join("\n");
  const matches = (flavor: string, exe: string) =>
    source(flavor, `printf '%s\\n' "$TRAY_LINES" | grep -E "$(brand_process_pattern ${exe})"`, { ...childEnv(), TRAY_LINES: lines })
      .out.trim()
      .split("\n");
  expect(matches("prod", "mattstack")).toEqual([
    "/Applications/mattstack.app/Contents/MacOS/mattstack",
  ]);
  expect(matches("dev", "mattstack-dev")).toEqual([
    "/Applications/mattstack-dev.app/Contents/MacOS/mattstack-dev",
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
  expect(source("dev", 'printf "%s" "$BUNDLE_NAME"', env).out).toBe(brand.devName);
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
});

test("rt-tray/brand-env.sh fails loudly when bun is missing", () => {
  const r = source("prod", "true", { ...childEnv(), PATH: "/usr/bin:/bin" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("✗ brand:");
});
