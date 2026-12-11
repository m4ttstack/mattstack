import { describe, expect, test } from "bun:test";
import realFile from "../../../brand/brand.json" with { type: "json" };
import { RT_REPO } from "../release-app.ts";
import { RELEASE_REPO } from "../update-machine.ts";

describe("the release code names the renamed repo", () => {
  test("every constant says the brand file's repo", () => {
    const slug = `${realFile.repo.owner}/${realFile.repo.name}`;
    expect(RT_REPO).toBe(slug);
    expect(RELEASE_REPO).toBe(slug);
  });
});
