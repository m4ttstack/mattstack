import { expect, test } from "bun:test";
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

test("rt-tray/brand-env.sh prod sets the bundle name and every URL scheme", () => {
  expect(source("prod", 'printf "%s|%s" "$BUNDLE_NAME" "$URL_SCHEMES"').out).toBe("mattstack|horsey\nmattstack");
});

test("rt-tray/brand-env.sh fails loudly when bun is missing", () => {
  const r = source("prod", "true", { ...childEnv(), PATH: "/usr/bin:/bin" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("✗ brand:");
});
