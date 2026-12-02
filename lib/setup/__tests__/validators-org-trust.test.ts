import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { seedOrg } from "../../../packages/rt-client/test/org-fixture.ts";
import { fakeHead, HASH_1, HASH_2, SHA_A, writeTrustRecord } from "../../../packages/rt-client/test/trust-fixture.ts";
import { trustRecordPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { createRealProbes, type Probes } from "../probes.ts";
import { orgTrustRow } from "../validators/org-trust.ts";

let home: string;
let prior: string | undefined;
let p: Probes;
const link = (hash: string) => ({ manifestHash: hash, seq: 1, commit: SHA_A });

beforeEach(() => {
  prior = process.env.HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "rt-org-trust-")));
  process.env.HOME = home;
  p = { ...createRealProbes(), home, env: { HOME: home } };
});

afterEach(() => {
  process.env.HOME = prior;
  rmSync(home, { recursive: true, force: true });
});

function clone(layout: number): void {
  seedOrg({ org: "acme", layout, username: "dev3", roles: { admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } }, teams: { widgets: {} } });
  fakeHead("acme", SHA_A);
  writeFileSync(join(home, ".mattstack", "orgs", "acme", ".git", "config"), "");
}

/** A record whose outcomes are as given; every scope with an accepted outcome serves its copy. */
function recordWith(outcomes: Record<string, unknown>): void {
  writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:widgets": { mode: "copy", manifestHash: HASH_2 } }, scopes: { org: link(HASH_1), "team:widgets": link(HASH_2) } });
  const path = trustRecordPath("acme", "main");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...raw, outcomes }));
}

const accepted = (hash: string) => ({ kind: "accepted", link: link(hash) });

describe("org.trust", () => {
  test("an unsigned org: skipped", () => {
    clone(5);
    expect(orgTrustRow(p)).toMatchObject({ id: "org.trust", status: "skipped" });
  });

  test("signed and not anchored: needs-you, asking an admin to anchor this Mac", () => {
    clone(6);
    expect(orgTrustRow(p)).toMatchObject({ id: "org.trust", status: "needs-you", detail: "Ask an org admin to anchor this Mac: rt team anchor issue dev3" });
  });

  test("every scope accepted: ready", () => {
    clone(6);
    recordWith({ org: accepted(HASH_1), "team:widgets": accepted(HASH_2) });
    expect(orgTrustRow(p)).toMatchObject({ id: "org.trust", status: "ready" });
  });

  test("a record no walk has finished (it serves and judges nothing) is not ready: it asks for a re-anchor", () => {
    clone(6);
    writeTrustRecord("acme", { serve: {}, scopes: {} });
    const path = trustRecordPath("acme", "main");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), outcomes: {} }));
    expect(orgTrustRow(p)).toMatchObject({ id: "org.trust", status: "needs-you", detail: "Ask an org admin to re-anchor this Mac" });
  });

  test("each held scope gets its line in the spec's words", () => {
    clone(6);
    const cases: [Record<string, unknown>, string][] = [
      [{ kind: "unverifiable", at: link(HASH_2) }, "Can't check widgets right now"],
      [{ kind: "tampered", at: link(HASH_2), reason: "x" }, "widgets was changed outside mattstack"],
      [{ kind: "rewound" }, "Waiting for an owner to restore widgets"],
      [{ kind: "stale-signer", at: link(HASH_2), tip: SHA_A }, "widgets' latest change was signed by someone who no longer has access"],
      [{ kind: "cant-bridge", at: link(HASH_2), reason: "x" }, "Ask an org admin to re-anchor this Mac"],
    ];
    for (const [outcome, line] of cases) {
      recordWith({ org: accepted(HASH_1), "team:widgets": outcome });
      expect(orgTrustRow(p)).toMatchObject({ id: "org.trust", status: "needs-you", detail: line });
    }
  });

  test("several held scopes are one line each, and the org scope is named as the org", () => {
    clone(6);
    recordWith({ org: { kind: "unverifiable", at: link(HASH_1) }, "team:widgets": { kind: "tampered", at: link(HASH_2), reason: "x" } });
    const row = orgTrustRow(p)!;
    expect(row.detail).toBe("Can't check the org right now; widgets was changed outside mattstack");
    expect(row.action).toMatchObject({ type: "steps", steps: ["Can't check the org right now", "widgets was changed outside mattstack"] });
  });

  test("a record rt cannot read asks for a re-anchor", () => {
    clone(6);
    mkdirSync(dirname(trustRecordPath("acme", "main")), { recursive: true });
    writeFileSync(trustRecordPath("acme", "main"), "{ broken");
    expect(orgTrustRow(p)).toMatchObject({ status: "needs-you", detail: "Ask an org admin to re-anchor this Mac" });
  });

  test("no org on this Mac: no row", () => {
    expect(orgTrustRow(p)).toBeNull();
  });

  test("a scope this Mac signed itself, served with no outcome yet, is not held; a held one with no outcome asks for a re-anchor", () => {
    clone(6);
    recordWith({ org: accepted(HASH_1) });
    expect(orgTrustRow(p)).toMatchObject({ status: "ready" });
    writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:widgets": { mode: "held" } }, scopes: { org: link(HASH_1) } });
    const path = trustRecordPath("acme", "main");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), outcomes: { org: accepted(HASH_1) } }));
    expect(orgTrustRow(p)).toMatchObject({ status: "needs-you", detail: "Ask an org admin to re-anchor this Mac" });
  });

  test("a team waiting on the org reads as a check that will run again", () => {
    clone(6);
    recordWith({ org: accepted(HASH_1), "team:widgets": { kind: "waiting", at: link(HASH_2) } });
    expect(orgTrustRow(p)).toMatchObject({ status: "needs-you", detail: "Can't check widgets right now" });
  });

  test("the steps say what this Mac runs after the admin's part", () => {
    clone(6);
    expect(orgTrustRow(p)?.action).toMatchObject({ type: "steps", steps: ["Ask an org admin to anchor this Mac: rt team anchor issue dev3", "Then run: rt team anchor accept"] });
    recordWith({ org: accepted(HASH_1), "team:widgets": { kind: "cant-bridge", at: link(HASH_2), reason: "x" } });
    expect(orgTrustRow(p)?.action).toMatchObject({ type: "steps", steps: ["Ask an org admin to re-anchor this Mac: rt team anchor issue dev3", "Then run: rt team anchor accept"] });
  });

  test("a detached org copy with no remembered data branch says so", () => {
    clone(6);
    writeFileSync(join(home, ".mattstack", "orgs", "acme", ".git", "HEAD"), `${SHA_A}\n`);
    expect(orgTrustRow(p)).toMatchObject({ status: "needs-you", detail: "Your org copy is not on a branch, so rt cannot tell which trust record to read" });
  });

  test("the row reads every path under the probes' home", () => {
    clone(6);
    recordWith({ org: accepted(HASH_1), "team:widgets": accepted(HASH_2) });
    process.env.HOME = "/nonexistent-home";
    expect(orgTrustRow(p)).toMatchObject({ status: "ready" });
  });

  test("a team whose name begins a phrase does not stop that phrase being capitalised", () => {
    seedOrg({ org: "acme", layout: 6, username: "dev3", roles: { admins: ["dev1"], teams: { can: { owners: ["dev2"] } } }, teams: { can: {} } });
    fakeHead("acme", SHA_A);
    writeFileSync(join(home, ".mattstack", "orgs", "acme", ".git", "config"), "");
    writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:can": { mode: "copy", manifestHash: HASH_2 } }, scopes: { org: link(HASH_1), "team:can": link(HASH_2) } });
    const path = trustRecordPath("acme", "main");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), outcomes: { org: { kind: "unverifiable", at: link(HASH_1) }, "team:can": accepted(HASH_2) } }));
    expect(orgTrustRow(p)).toMatchObject({ detail: "Can't check the org right now" });
  });

  test("an unreadable record's steps are the two re-anchor steps", () => {
    clone(6);
    mkdirSync(dirname(trustRecordPath("acme", "main")), { recursive: true });
    writeFileSync(trustRecordPath("acme", "main"), "{ broken");
    expect(orgTrustRow(p)?.action).toMatchObject({ type: "steps", steps: ["Ask an org admin to re-anchor this Mac: rt team anchor issue dev3", "Then run: rt team anchor accept"] });
  });

  test("a team named like a phrase's first word does not keep that phrase lowercase", () => {
    seedOrg({ org: "acme", layout: 6, username: "dev3", roles: { admins: ["dev1"], teams: { waiting: { owners: ["dev2"] } } }, teams: { waiting: {} } });
    fakeHead("acme", SHA_A);
    writeFileSync(join(home, ".mattstack", "orgs", "acme", ".git", "config"), "");
    writeTrustRecord("acme", { serve: { org: { mode: "copy", manifestHash: HASH_1 }, "team:waiting": { mode: "copy", manifestHash: HASH_2 } }, scopes: { org: link(HASH_1), "team:waiting": link(HASH_2) } });
    const path = trustRecordPath("acme", "main");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), outcomes: { org: { kind: "rewound" }, "team:waiting": accepted(HASH_2) } }));
    expect(orgTrustRow(p)).toMatchObject({ detail: "Waiting for an owner to restore the org" });
  });
});
