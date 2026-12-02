import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { teamGeneration } from "../generation.ts";
import { manifestHash } from "../manifest.ts";
import { chainWorld, rolesEdit } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

const orgNote = (text: string) => (root: string) => writeFileSync(join(root, "mattstack/org/notes.md"), text);
const removeWidgets = (root: string) => {
  rolesEdit((r) => { delete r.teams.widgets; })(root);
  rmSync(join(root, "mattstack/teams/widgets"), { recursive: true });
};

describe("teamGeneration", () => {
  test("a team listed since the conversion belongs to the conversion's org link, however many org links follow", async () => {
    const w = await chainWorld();
    const conversion = await w.manifest("org", w.conversion);
    await w.change({ scope: "org", edit: orgNote("a"), signer: "owner1" });
    await w.change({ scope: "org", edit: orgNote("b"), signer: "owner1" });
    expect(await teamGeneration(w.git, "HEAD", "widgets")).toBe(manifestHash(conversion));
  });

  test("a team removed and added back belongs to the org link that added it back", async () => {
    const w = await chainWorld();
    await w.change({ scope: "org", edit: removeWidgets, signer: "owner1" });
    expect(await teamGeneration(w.git, "HEAD", "widgets")).toBeNull();
    const readd = await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    await w.change({ scope: "org", edit: orgNote("after"), signer: "owner1" });
    expect(await teamGeneration(w.git, "HEAD", "widgets")).toBe(manifestHash(readd.manifest));
    expect(await teamGeneration(w.git, "HEAD", "gadgets")).toBeNull();
  });

  test("a chain whose earlier link is missing from the history has no generation", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: orgNote("a"), signer: "owner1" })).commit;
    await w.rewrite([c1], { onto: `${w.conversion}^` });
    expect(await teamGeneration(w.git, "HEAD", "widgets")).toBeNull();
  });

  test("an earlier link whose files do not match where it first appears is not followed", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: orgNote("a"), signer: "owner1" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const bad = await w.tamper(rolesEdit((r) => { r.admins.push("dev3"); }));
    await w.rewrite([bad, c1], { onto: `${w.conversion}^` });
    expect(await teamGeneration(w.git, "HEAD", "widgets")).toBeNull();
  });
});
