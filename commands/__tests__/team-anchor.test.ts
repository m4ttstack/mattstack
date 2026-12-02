import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
import { trustRecordPath } from "../../packages/rt-client/src/settings/trust-paths.ts";
import { cleanupOrgWorlds } from "../../lib/team/__tests__/org-world.ts";
import type { RelayClient } from "../../lib/team/relay-client.ts";
import { checkOrg } from "../../lib/team/signing/check-org.ts";
import { manifestHash } from "../../lib/team/signing/manifest.ts";
import { loadTrustRecord, saveTrustRecord, type TrustRecord } from "../../lib/team/signing/trust-store.ts";
import { chainWorld, setTitle, type ChainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { teamAnchorAccept, teamAnchorIssue, type AnchorDeps } from "../team-anchor.ts";

afterEach(() => cleanupOrgWorlds());

const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();

/** This Mac's record, checked to the tip from the conversion. */
async function anchoredMac(w: ChainWorld): Promise<TrustRecord> {
  const at = async (scope: "org" | "team:widgets") => {
    const m = await w.manifest(scope, w.conversion);
    return { manifestHash: manifestHash(m), seq: 1, commit: w.conversion };
  };
  saveTrustRecord({ v: 1, org: "acme", branch: "main", identity: w.identity, state: { start: w.conversion, mark: w.conversion, foreign: [], scopes: { org: await at("org"), "team:widgets": await at("team:widgets") }, anchored: {} }, local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: new Date(0).toISOString() });
  const r = await checkOrg({ org: "acme", branch: "main", identity: w.identity, git: w.git, tip: head(w), head: head(w), live: w.live });
  if ("notAnchored" in r) throw new Error("expected a record");
  return r.record;
}

function memoryRelay(): RelayClient & { redeemed: string[] } {
  const store = new Map<string, string>();
  const redeemed: string[] = [];
  return {
    redeemed,
    async create(ciphertext, _expiresAt, id) {
      store.set(id!, ciphertext);
      return { id: id!, creatorSecret: "s" };
    },
    async fetch(id) {
      const c = store.get(id);
      return c === undefined || redeemed.includes(id) ? "gone" : { ciphertext: c };
    },
    async redeem(id) {
      redeemed.push(id);
      return "redeemed";
    },
    async reply() {},
    async readReply() {
      return "none";
    },
    async delete() {},
  };
}

function deps(w: ChainWorld, o: Partial<AnchorDeps> & { answers?: boolean[]; code?: string } = {}): AnchorDeps & { printed: string[]; asked: string[] } {
  const printed: string[] = [];
  const asked: string[] = [];
  const answers = [...(o.answers ?? [])];
  return {
    probes: w.p,
    print: (s) => printed.push(s),
    relay: o.relay ?? memoryRelay(),
    isTTY: () => true,
    readCode: async () => o.code ?? "",
    confirm: async (message) => {
      asked.push(message);
      return answers.shift() ?? false;
    },
    identity: () => w.identity,
    live: () => w.live,
    now: () => new Date("2026-12-01T00:00:00Z"),
    printed,
    asked,
    ...o,
  };
}

const codeIn = (printed: string[]): string => (JSON.parse(printed.at(-1)!) as { code: string }).code;

describe("rt team anchor", () => {
  test("issue refuses for a member", async () => {
    const w = await chainWorld();
    await anchoredMac(w);
    w.p.writeFile(`${w.home}/.mattstack/rt/teams/acme.json`, JSON.stringify({ forgeUsername: "dev3" }));
    await expect(teamAnchorIssue(["dev3", "--json"], {}, deps(w))).rejects.toMatchObject({ code: "anchor-not-admin" });
  });

  test("issue then accept on a Mac that lost its record anchors it", async () => {
    const w = await chainWorld();
    await anchoredMac(w);
    const relay = memoryRelay();
    const issuing = deps(w, { relay });
    await teamAnchorIssue(["dev1", "--json"], {}, issuing);
    const code = codeIn(issuing.printed);
    rmSync(trustRecordPath("acme", "main"));
    const accepting = deps(w, { relay, code, answers: [true] });
    const cap = captureOut();
    try {
      await teamAnchorAccept([], {}, accepting);
    } finally {
      cap.restore();
    }
    expect(accepting.asked).toHaveLength(1);
    expect(accepting.asked[0]).toContain("github.com/acme/org");
    expect(loadTrustRecord("acme", "main")?.outcomes.org?.kind).toBe("accepted");
    expect(relay.redeemed).toHaveLength(1);
  });

  test("an anchor code issued for someone else is refused on this Mac before any question", async () => {
    const w = await chainWorld();
    await anchoredMac(w);
    w.p.writeFile(`${w.home}/.mattstack/rt/teams/acme.json`, JSON.stringify({ forgeUsername: "dev1" }));
    const relay = memoryRelay();
    const issuing = deps(w, { relay });
    await teamAnchorIssue(["dev3", "--json"], {}, issuing);
    rmSync(trustRecordPath("acme", "main"));
    const accepting = deps(w, { relay, code: codeIn(issuing.printed), answers: [true] });
    await expect(teamAnchorAccept([], {}, accepting)).rejects.toMatchObject({ code: "anchor-for-someone-else" });
    expect(accepting.asked).toEqual([]);
    expect(relay.redeemed).toEqual([]);
  });

  test("accept with no terminal refuses", async () => {
    const w = await chainWorld();
    await expect(teamAnchorAccept([], {}, deps(w, { isTTY: () => false }))).rejects.toMatchObject({ code: "anchor-needs-terminal" });
  });

  test("accept on a Mac with a record asks the discard question and changes nothing on no", async () => {
    const w = await chainWorld();
    const record = await anchoredMac(w);
    const relay = memoryRelay();
    const issuing = deps(w, { relay });
    await teamAnchorIssue(["dev1", "--json"], {}, issuing);
    await w.change({ scope: "team:widgets", edit: setTitle("later"), signer: "dev2" });
    const accepting = deps(w, { relay, code: codeIn(issuing.printed), answers: [true, false] });
    const cap = captureOut();
    try {
      await teamAnchorAccept([], {}, accepting);
    } finally {
      cap.restore();
    }
    expect(accepting.asked).toHaveLength(2);
    expect(accepting.asked[1]).toContain("Discard what this Mac trusts now");
    expect(loadTrustRecord("acme", "main")).toEqual(record);
    expect(relay.redeemed).toEqual([]);
  });

  test("an anchor code that was already used is refused", async () => {
    const w = await chainWorld();
    await anchoredMac(w);
    const relay = memoryRelay();
    const issuing = deps(w, { relay });
    await teamAnchorIssue(["dev1", "--json"], {}, issuing);
    const code = codeIn(issuing.printed);
    rmSync(trustRecordPath("acme", "main"));
    const cap = captureOut();
    try {
      await teamAnchorAccept([], {}, deps(w, { relay, code, answers: [true] }));
      rmSync(trustRecordPath("acme", "main"));
      await expect(teamAnchorAccept([], {}, deps(w, { relay, code, answers: [true] }))).rejects.toMatchObject({ code: "anchor-code-gone" });
    } finally {
      cap.restore();
    }
  });

  test("an anchor for another org repo is refused before any question", async () => {
    const w = await chainWorld();
    await anchoredMac(w);
    const relay = memoryRelay();
    const issuing = deps(w, { relay });
    await teamAnchorIssue(["dev3", "--json"], {}, issuing);
    rmSync(trustRecordPath("acme", "main"));
    const accepting = deps(w, { relay, code: codeIn(issuing.printed), answers: [true], identity: () => ({ host: "github.com", path: "other/org" }) });
    const cap = captureOut();
    try {
      await expect(teamAnchorAccept([], {}, accepting)).rejects.toMatchObject({ code: "anchor-identity-mismatch" });
    } finally {
      cap.restore();
    }
    expect(accepting.asked).toEqual([]);
  });

  test("a relay that cannot mark the code used after a good accept leaves the Mac anchored and says so", async () => {
    const w = await chainWorld();
    await anchoredMac(w);
    const relay = memoryRelay();
    const issuing = deps(w, { relay });
    await teamAnchorIssue(["dev1", "--json"], {}, issuing);
    rmSync(trustRecordPath("acme", "main"));
    const flaky = { ...relay, redeem: async () => { throw new Error("relay down"); } };
    const cap = captureOut();
    try {
      await teamAnchorAccept([], {}, deps(w, { relay: flaky, code: codeIn(issuing.printed), answers: [true] }));
    } finally {
      cap.restore();
    }
    expect(loadTrustRecord("acme", "main")?.org).toBe("acme");
    expect(cap.stderr() + cap.stdout()).toContain("could not mark the anchor code used");
  });
});
