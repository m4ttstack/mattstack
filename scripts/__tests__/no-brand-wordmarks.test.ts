import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { brand } from "../../packages/brand/src/index.ts";

const ROOT = resolve(import.meta.dir, "../..");
// The two-tone wordmark is v2.39.0 art that a name fill cannot reproduce, so it stays literal markup.
const FILES = [
  "sites/home/index.html",
  "sites/home/join/index.html",
  "sites/home/holding/index.html",
  "sites/docs/src/theme/Navbar/Logo/index.tsx",
];
const WORDMARK = />\s*([A-Za-z]+)<(em|span)>([A-Za-z]+)<\/\2>/;

for (const file of FILES) {
  test(`${file}: the split wordmark spells the display name`, () => {
    const m = WORDMARK.exec(readFileSync(join(ROOT, file), "utf8"));
    expect(m).not.toBeNull();
    expect(`${m![1]}${m![3]}`).toBe(brand.displayName);
  });
}
