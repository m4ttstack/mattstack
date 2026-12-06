import { describe, expect, test } from "bun:test";
import { allowlist, AREAS, candidates, unreviewed } from "../horsey-copy-candidates.ts";

const key = (c: { file: string; text: string }) => `${c.file}:${c.text.trim()}`;

describe("user-facing text says horsey", () => {
  for (const area of AREAS) {
    test(`${area}: every line naming mattstack is reviewed and kept, with a reason`, () => {
      expect(unreviewed(area).map(key)).toEqual([]);
    });

    test(`${area}: every allowlist entry still matches a line`, () => {
      const live = new Set(candidates(area).map(key));
      expect([...allowlist(area)].filter((entry) => !live.has(entry))).toEqual([]);
    });
  }
});
