import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brand } from "../../packages/brand/src/index.ts";

import { WORDMARK, WORDMARK_FILES } from "../brand-guard/wordmarks.ts";

const ROOT = resolve(import.meta.dir, "../..");

for (const file of WORDMARK_FILES) {
  test(`${file}: the split wordmark spells the display name`, () => {
    const m = WORDMARK.exec(readFileSync(join(ROOT, file), "utf8"));
    expect(m).not.toBeNull();
    expect(`${m![2]}${m![4]}`).toBe(brand.displayName);
  });
}
