import { expect, test } from "bun:test";
import { join } from "path";
import { childEnv } from "../../lib/subprocess.ts";

const SCRIPT = join(import.meta.dir, "..", "brand.ts");

function get(field: string) {
  const r = Bun.spawnSync(["bun", SCRIPT, "get", field], { env: childEnv() });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("scripts/brand.ts get prints one value per line", () => {
  expect(get("name")).toMatchObject({ code: 0, out: "mattstack\n" });
  expect(get("allNames")).toMatchObject({ code: 0, out: "horsey\nmattstack\n" });
  expect(get("bundleName:dev")).toMatchObject({ code: 0, out: "mattstack-dev.app\n" });
});

test("scripts/brand.ts get refuses an unknown field and lists the fields", () => {
  const r = get("nope");
  expect(r.code).toBe(2);
  expect(r.err).toContain("allNames");
});

test("scripts/brand.ts env prints one flavor's shell names as KEY=value lines", () => {
  const r = Bun.spawnSync(["bun", SCRIPT, "env", "dev"], { env: childEnv() });
  expect(r.stdout.toString()).toBe(
    [
      "BUNDLE_NAME=mattstack-dev",
      "ALL_BUNDLE_NAMES=horsey-dev mattstack-dev",
      "DISPLAY_NAME=mattstack-dev",
      "URL_SCHEMES=horsey mattstack",
      "SU_FEED_URL=https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml",
      "",
    ].join("\n")
  );
  const prod = Bun.spawnSync(["bun", SCRIPT, "env", "prod"], { env: childEnv() }).stdout.toString();
  expect(prod).toContain("BUNDLE_NAME=mattstack\nALL_BUNDLE_NAMES=horsey mattstack\nDISPLAY_NAME=mattstack\n");
  expect(Bun.spawnSync(["bun", SCRIPT, "env", "nope"], { env: childEnv() }).exitCode).toBe(2);
});
