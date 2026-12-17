import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brand } from "../../packages/brand/src/index.ts";

import { WORDMARK, WORDMARK_FILES } from "../brand-guard/wordmarks.ts";

const ROOT = resolve(import.meta.dir, "../..");

for (const file of WORDMARK_FILES) {
  test(`${file}: every split wordmark spells the display name`, () => {
    const marks = [...readFileSync(join(ROOT, file), "utf8").matchAll(WORDMARK)].map((m) => `${m[2]}${m[4]}`);
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) expect(mark).toBe(brand.displayName);
  });
}
