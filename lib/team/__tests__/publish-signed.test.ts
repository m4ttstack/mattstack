import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { publishTeam } from "../publish.ts";
import { commitSigned } from "../signing/commit-signed.ts";
import { loadTrustRecord } from "../signing/trust-store.ts";
import { chainWorld } from "../signing/__tests__/chain-world.ts";
import { headOf, walkToHead } from "../signing/__tests__/records.ts";
import { updateTeamLocal } from "../team-local.ts";
import { settleTheClash } from "../invite.ts";
import { cleanupOrgWorlds } from "./org-world.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

describe("rt team publish on a signed org", () => {
  test("a commit nobody signed (a rebase finished by hand) is refused before the push, naming rt team pull", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    updateTeamLocal(w.p, "acme", { forgeUsername: "owner1" });
    const tip = w.atOrigin("rev-parse", "refs/heads/main").trim();
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "by hand\n");
    w.git_("add", "-A");
    w.git_("commit", "-qm", "finished by hand");
    await expect(publishTeam(w.p, "acme", null)).rejects.toMatchObject({ code: "org-unsigned-commits", next: "rt team pull --team acme", thenRun: "rt team publish --team acme" });
    expect(w.atOrigin("rev-parse", "refs/heads/main").trim()).toBe(tip);
  });

  test("a commit rt signed is published", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    updateTeamLocal(w.p, "acme", { forgeUsername: "owner1" });
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "signed\n");
    w.git_("add", "-A");
    const c = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.owner1!, identity: w.identity, branch: w.branch, message: "signed", live: w.live });
    expect(c.commit).not.toBeNull();
    await publishTeam(w.p, "acme", null);
    expect(w.atOrigin("rev-parse", "refs/heads/main").trim()).toBe(headOf(w));
  });
});

describe("the invite's clash remedy", () => {
  test("names rt team pull on a signed org, where a hand pull would skip the check", () => {
    expect(settleTheClash("/o", "acme", "main", true)).toEqual({ next: "rt team pull --team acme", thenRun: "rt team publish --team acme" });
    expect(settleTheClash("/o", "acme", "main", false).next).toBe("git -C /o pull --rebase --autostash origin main");
  });
});
