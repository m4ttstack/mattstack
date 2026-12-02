import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { ORG_STORE_REL } from "../../../../packages/rt-client/src/settings/paths.ts";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { gitAt } from "../git.ts";
import { orgStateAt } from "../org-state.ts";
import { MAX_FILE_BYTES } from "../scopes.ts";

afterEach(() => cleanupOrgWorlds());

describe("orgStateAt", () => {
  test("reads the roles at a commit", async () => {
    const w = orgWorld();
    expect((await orgStateAt(gitAt(w.root), "HEAD")).roles.admins).toEqual(["dev1"]);
  });

  test("an org store larger than a signed file may be is read as absent, never loaded", async () => {
    const w = orgWorld();
    writeFileSync(join(w.root, ORG_STORE_REL), `{"pad": "${"x".repeat(MAX_FILE_BYTES)}"}\n`);
    w.git("commit", "-qam", "huge store");
    expect((await orgStateAt(gitAt(w.root), "HEAD")).storeText).toBeNull();
  });
});
