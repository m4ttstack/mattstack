import { expect, test } from "bun:test";
import { join } from "path";
import { brand } from "../../packages/brand/src/index.ts";
import { childEnv } from "../../lib/subprocess.ts";

const SCRIPT = join(import.meta.dir, "..", "brand.ts");

function get(field: string) {
  const r = Bun.spawnSync(["bun", SCRIPT, "get", field], { env: childEnv() });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("scripts/brand.ts get prints one value per line", () => {
  expect(get("name")).toMatchObject({ code: 0, out: `${brand.name}\n` });
  expect(get("allNames")).toMatchObject({ code: 0, out: `${brand.allNames.join("\n")}\n` });
  expect(get("bundleName:dev")).toMatchObject({ code: 0, out: `${brand.bundleName("dev")}\n` });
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
      `BUNDLE_NAME=${brand.devName}`,
      `ALL_BUNDLE_NAMES=${brand.allDevNames.join(" ")}`,
      `DISPLAY_NAME=${brand.devName}`,
      `URL_SCHEMES=${brand.allNames.join(" ")}`,
      `SU_FEED_URL=${brand.feedUrl}`,
      "",
    ].join("\n")
  );
  const prod = Bun.spawnSync(["bun", SCRIPT, "env", "prod"], { env: childEnv() }).stdout.toString();
  expect(prod).toContain(`BUNDLE_NAME=${brand.name}\nALL_BUNDLE_NAMES=${brand.allNames.join(" ")}\nDISPLAY_NAME=${brand.displayName}\n`);
  expect(Bun.spawnSync(["bun", SCRIPT, "env", "nope"], { env: childEnv() }).exitCode).toBe(2);
});
