import { describe, expect, test } from "bun:test";
import { brand } from "../../../packages/brand/src/index.ts";
import { RT_REPO } from "../release-app.ts";
import { RELEASE_REPO } from "../update-machine.ts";

describe("the release code names the renamed repo", () => {
  test("every constant says the brand's repo", () => {
    expect(RT_REPO).toBe(brand.repoSlug);
    expect(RELEASE_REPO).toBe(brand.repoSlug);
  });
});
