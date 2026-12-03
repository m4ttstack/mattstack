import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { markerScanPath, preBumpHeadPath, trustRecordPath } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { checkedPull, signedFromHistory } from "../checked-pull.ts";
import { commitSigned } from "../commit-signed.ts";
import { gitAt } from "../git.ts";
import { loadTrustRecord } from "../trust-store.ts";
import { chainWorld, rolesEdit, setTitle, type ChainWorld } from "./chain-world.ts";
import { conversionState, headOf, walkToHead } from "./records.ts";
import { walk } from "../walk.ts";

setDefaultTimeout(60_000);
afterEach(() => cleanupOrgWorlds());

const MARKER = "mattstack/mattstack.jsonc";

function markerLayout(layout: number): (root: string) => void {
  return (root) => {
    const marker = JSON.parse(readFileSync(join(root, MARKER), "utf8")) as Record<string, unknown>;
    writeFileSync(join(root, MARKER), `${JSON.stringify({ ...marker, layout }, null, 2)}\n`);
  };
}

const pull = (w: ChainWorld) =>
  checkedPull({
    p: w.p,
    org: "acme",
    dir: w.root,
    branch: w.branch,
    identity: w.identity,
    live: w.live,
    signer: w.signers.dev1!,
    fetch: async () => {
      w.git_("fetch", "-q", "origin");
    },
  });

/** origin holds this clone's history plus `remote`; the clone is set back to where it was, with a record that accepted it. */
async function remoteAhead(w: ChainWorld, remote: () => Promise<unknown>, o: { anchored?: boolean } = {}): Promise<string> {
  if (o.anchored ?? true) await walkToHead(w);
  const here = headOf(w);
  w.git_("push", "-q", "origin", "main");
  await remote();
  w.git_("push", "-q", "-f", "origin", "main");
  const tip = headOf(w);
  w.git_("reset", "-q", "--hard", here);
  return tip;
}

describe("checkedPull", () => {
  test("an unsigned org pulls exactly as before", async () => {
    const world = orgWorld();
    const here = world.git("rev-parse", "HEAD").trim();
    writeFileSync(join(world.root, "mattstack/teams/widgets/settings.team.jsonc"), "{}\n");
    world.git("commit", "-qam", "remote change");
    world.git("push", "-q", "origin", "main");
    const tip = world.git("rev-parse", "HEAD").trim();
    world.git("reset", "-q", "--hard", here);
    const r = await checkedPull({ p: world.p, org: "acme", dir: world.root, branch: "main", identity: { host: "github.com", path: "acme/org" }, live: null, signer: null, fetch: async () => void world.git("fetch", "-q", "origin") });
    expect(r.outcome).toBe("fast-forwarded");
    expect(world.git("rev-parse", "HEAD").trim()).toBe(tip);
    expect(existsSync(preBumpHeadPath("acme"))).toBe(false);
    expect(await gitAt(world.root).run(["rev-parse", "--verify", "--quiet", "refs/tags/mattstack/accepted/org"])).toMatchObject({ code: 1 });
  });

  test("a valid remote change fast-forwards and serves the tree at the new HEAD", async () => {
    const w = await chainWorld();
    const tip = await remoteAhead(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    const r = await pull(w);
    expect(r.outcome).toBe("fast-forwarded");
    expect(r.scopesHeld).toEqual([]);
    expect(headOf(w)).toBe(tip);
    const record = loadTrustRecord("acme", w.branch)!;
    expect(record.serve["team:widgets"]).toEqual({ mode: "tree", head: tip });
    expect(record.serve.org).toEqual({ mode: "tree", head: tip });
  });

  test("a tampered tip still moves the clone: the scope serves its accepted copy, writes to it hold, and the pull says so", async () => {
    const w = await chainWorld();
    const tip = await remoteAhead(w, () => w.tamper(setTitle("forged")));
    const r = await pull(w);
    expect(r.outcome).toBe("fast-forwarded");
    expect(headOf(w)).toBe(tip);
    expect(r.scopesHeld).toEqual([{ scope: "team:widgets", kind: "tampered" }]);
    const record = loadTrustRecord("acme", w.branch)!;
    expect(record.serve["team:widgets"]?.mode).toBe("copy");
    setTitle("mine")(w.root);
    w.git_("add", "-A");
    const c = await commitSigned({ git: w.git, p: w.p, org: "acme", record, signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "write", live: w.live });
    expect(c.held.map((h) => h.scope)).toEqual(["team:widgets"]);
  });

  test("a throwing check holds the pull", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    await remoteAhead(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    writeFileSync(trustRecordPath("acme", w.branch), "{ not json");
    const r = await pull(w);
    expect(r.outcome).toBe("held");
    expect(r.why).toContain("could not check");
    expect(headOf(w)).toBe(here);
  });

  test("a force-push while this Mac has local commits holds as rewound and integrates nothing", async () => {
    const w = await chainWorld();
    await w.change({ scope: "team:widgets", edit: setTitle("accepted"), signer: "dev2" });
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    setTitle("local")(w.root);
    w.git_("add", "-A");
    const local = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "local", live: w.live });
    w.git_("push", "-q", "-f", "origin", `${w.conversion}^:main`);
    const r = await pull(w);
    expect(r.outcome).toBe("held");
    expect(r.why).toContain("restore");
    expect(headOf(w)).toBe(local.commit!);
  });

  test("a not-anchored Mac holds and integrates nothing", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    await remoteAhead(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }), { anchored: false });
    const r = await pull(w);
    expect(r.outcome).toBe("held");
    expect(r.why).toContain("re-anchor");
    expect(headOf(w)).toBe(here);
  });

  test("the first layout-6 tip records preBumpHead, then bootstraps from the conversion and integrates", async () => {
    const w = await chainWorld();
    w.git_("push", "-q", "origin", "main");
    const before = w.git_("rev-parse", `${w.conversion}^`).trim();
    w.git_("reset", "-q", "--hard", before);
    const r = await pull(w);
    expect(r.outcome).toBe("fast-forwarded");
    expect(r.record?.state.start).toBe(w.conversion);
    expect(readFileSync(preBumpHeadPath("acme"), "utf8").trim()).toBe(before);
    expect(headOf(w)).toBe(w.conversion);
    expect(readFileSync(markerScanPath("acme"), "utf8")).toContain(w.conversion);
  });

  test("conversion C, then a pusher's D (marker back to 5, self as admin), then E (a forged conversion): a Mac at C's parent reads the org as signed, keeps its own HEAD as preBumpHead and bootstraps from C, never from E", async () => {
    const w = await chainWorld();
    const before = w.git_("rev-parse", `${w.conversion}^`).trim();
    await w.tamper((root) => {
      markerLayout(5)(root);
      rolesEdit((roles) => {
        roles.admins.push("dev3");
      })(root);
    });
    await w.tamper(markerLayout(6));
    w.git_("push", "-q", "origin", "main");
    w.git_("reset", "-q", "--hard", before);
    const r = await pull(w);
    expect(readFileSync(preBumpHeadPath("acme"), "utf8").trim()).toBe(before);
    expect(r.record?.state.start).toBe(w.conversion);
    expect(r.record?.outcomes.org?.kind).toBe("tampered");
    expect(r.record?.state.scopes.org?.commit).toBe(w.conversion);
  });

  test("a Mac whose older rt fast-forwarded through D holds and asks for a re-anchor", async () => {
    const w = await chainWorld();
    const d = await w.tamper(markerLayout(5));
    await w.tamper(markerLayout(6));
    w.git_("push", "-q", "origin", "main");
    w.git_("reset", "-q", "--hard", d);
    const r = await pull(w);
    expect(r.outcome).toBe("held");
    expect(r.why).toContain("re-anchor");
    expect(headOf(w)).toBe(d);
  });

  test("local commits all present upstream are left behind with reset --keep", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const upstream = await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" });
    w.git_("push", "-q", "origin", "main");
    const patch = w.git_("format-patch", "-1", "--stdout", upstream.commit);
    w.git_("reset", "-q", "--hard", w.conversion);
    writeFileSync(join(w.root, "..", "same.patch"), patch);
    w.git_("am", "-q", join(w.root, "..", "same.patch"));
    w.git_("commit", "-q", "--amend", "-m", "the same change, applied again");
    expect(headOf(w)).not.toBe(upstream.commit);
    const r = await pull(w);
    expect(r.outcome).toBe("reset");
    expect(headOf(w)).toBe(upstream.commit);
  });

  test("a local signed change and a colleague's push rebase and re-sign, and readers serve the new links", async () => {
    const w = await chainWorld();
    const tip = await remoteAhead(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "mine\n");
    w.git_("add", "-A");
    await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "local", live: w.live });
    const r = await pull(w);
    expect(r.outcome).toBe("rebased");
    expect(w.git_("rev-parse", "HEAD^").trim()).toBe(tip);
    const record = loadTrustRecord("acme", w.branch)!;
    expect(record.local.org?.commit).toBe(headOf(w));
    expect(record.serve.org).toEqual({ mode: "copy", manifestHash: record.local.org!.manifestHash });
    expect(record.serve["team:widgets"]).toEqual({ mode: "copy", manifestHash: record.state.scopes["team:widgets"]!.manifestHash });
  });

  test("a Mac that cannot reach the forge holds a signed org", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    await remoteAhead(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    const r = await checkedPull({ p: w.p, org: "acme", dir: w.root, branch: w.branch, identity: w.identity, live: null, signer: w.signers.dev1!, fetch: async () => void w.git_("fetch", "-q", "origin") });
    expect(r.outcome).toBe("held");
    expect(headOf(w)).toBe(here);
  });

  test("the marker scan skips commits it already scanned", async () => {
    const w = await chainWorld();
    const d = await w.tamper(markerLayout(5));
    w.git_("push", "-q", "origin", "main");
    mkdirSync(dirname(markerScanPath("acme")), { recursive: true });
    writeFileSync(markerScanPath("acme"), `${JSON.stringify({ signed: false, scanned: [w.conversion] })}\n`);
    const unsigned = await pull(w);
    expect(unsigned.outcome).toBe("up-to-date");
    expect(existsSync(preBumpHeadPath("acme"))).toBe(false);
    expect(JSON.parse(readFileSync(markerScanPath("acme"), "utf8"))).toEqual({ signed: false, scanned: [d] });
    rmSync(markerScanPath("acme"));
    const signed = await pull(w);
    expect(signed.outcome).toBe("held");
  });

  test("a layout-6 marker on a side branch that a merge hid from the path's history still reads as signed", async () => {
    const world = orgWorld();
    const git = (...a: string[]) => world.git(...a);
    const base = git("rev-parse", "HEAD").trim();
    git("checkout", "-q", "-b", "side");
    markerLayout(6)(world.root);
    git("commit", "-qam", "side: layout 6");
    git("checkout", "-q", base, "--", MARKER);
    git("commit", "-qam", "side: back to the marker it had");
    git("checkout", "-q", "main");
    writeFileSync(join(world.root, "mattstack/org/notes.md"), "main\n");
    git("add", "-A");
    git("commit", "-qm", "main: unrelated");
    git("merge", "-q", "--no-edit", "side");
    const tip = git("rev-parse", "HEAD").trim();
    expect(await signedFromHistory("acme", gitAt(world.root), base, tip)).toBe(true);
  });

  test("autostash carries an edit not yet committed across a fast-forward that touches the same file", async () => {
    const world = orgWorld();
    const notes = join(world.root, "mattstack/org/notes.md");
    writeFileSync(notes, "a\nb\nc\nd\ne\n");
    world.git("add", "-A");
    world.git("commit", "-qm", "notes");
    world.git("push", "-q", "origin", "main");
    writeFileSync(notes, "A\nb\nc\nd\ne\n");
    world.git("commit", "-qam", "theirs");
    world.git("push", "-q", "origin", "main");
    const tip = world.git("rev-parse", "HEAD").trim();
    world.git("reset", "-q", "--hard", "HEAD^");
    writeFileSync(notes, "a\nb\nc\nd\nE\n");
    const r = await checkedPull({ p: world.p, org: "acme", dir: world.root, branch: "main", identity: { host: "github.com", path: "acme/org" }, live: null, signer: null, autostash: true, fetch: async () => void world.git("fetch", "-q", "origin") });
    expect(r.outcome).toBe("fast-forwarded");
    expect(world.git("rev-parse", "HEAD").trim()).toBe(tip);
    expect(readFileSync(notes, "utf8")).toBe("A\nb\nc\nd\nE\n");
  });

  test("an unsigned org whose head and tip were already scanned costs no git process and no write", async () => {
    const world = orgWorld();
    const head = world.git("rev-parse", "HEAD").trim();
    const real = gitAt(world.root);
    expect(await signedFromHistory("acme", real, head, head)).toBe(false);
    const written = readFileSync(markerScanPath("acme"), "utf8");
    rmSync(markerScanPath("acme"));
    writeFileSync(markerScanPath("acme"), written);
    let calls = 0;
    const counted = { run: (a: string[]) => (calls++, real.run(a)), bytes: (a: string[], i?: string) => (calls++, real.bytes(a, i)) };
    const before = Bun.file(markerScanPath("acme")).lastModified;
    await new Promise((r) => setTimeout(r, 20));
    expect(await signedFromHistory("acme", counted, head, head)).toBe(false);
    expect(calls).toBe(0);
    expect(Bun.file(markerScanPath("acme")).lastModified).toBe(before);
  });

  test("an unsigned org with local commits already upstream rebases as before, never resets", async () => {
    const world = orgWorld();
    const here = world.git("rev-parse", "HEAD").trim();
    writeFileSync(join(world.root, "mattstack/teams/widgets/settings.team.jsonc"), "{}\n");
    world.git("commit", "-qam", "remote change");
    world.git("push", "-q", "origin", "main");
    const patch = world.git("format-patch", "-1", "--stdout", "HEAD");
    world.git("reset", "-q", "--hard", here);
    writeFileSync(join(world.root, "..", "same.patch"), patch);
    world.git("am", "-q", join(world.root, "..", "same.patch"));
    world.git("commit", "-q", "--amend", "-m", "the same change, applied again");
    const r = await checkedPull({ p: world.p, org: "acme", dir: world.root, branch: "main", identity: { host: "github.com", path: "acme/org" }, live: null, signer: null, fetch: async () => void world.git("fetch", "-q", "origin") });
    expect(r.outcome).toBe("rebased");
  });

  test("an unsigned commit ahead of the tip (a rebase finished by hand) is re-signed on the next pull", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "by hand\n");
    w.git_("add", "-A");
    w.git_("commit", "-qm", "finished by hand");
    const r = await pull(w);
    expect(r.outcome).toBe("rebased");
    expect(w.git_("rev-parse", "HEAD^").trim()).toBe(w.conversion);
    const second = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(second.outcomes.org?.kind).toBe("accepted");
  });

  test("properly signed local commits ahead of the tip are left as they are", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "signed\n");
    w.git_("add", "-A");
    const c = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "local", live: w.live });
    const r = await pull(w);
    expect(r.outcome).toBe("up-to-date");
    expect(headOf(w)).toBe(c.commit!);
  });

  test("a re-sign hold reaches the pull's result with its reason", async () => {
    const w = await chainWorld();
    await remoteAhead(w, () => w.tamper(setTitle("forged")));
    writeFileSync(join(w.root, "mattstack/teams/widgets/notes.md"), "mine\n");
    w.git_("add", "-A");
    await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "local", live: w.live });
    const r = await pull(w);
    expect(r.outcome).toBe("rebased");
    expect(r.pushWaits).toBe(true);
    expect(r.resignHeld?.map((h) => h.scope)).toEqual(["team:widgets"]);
    expect(r.resignHeld?.[0]?.why).toContain("changed outside mattstack");
  });

  /** The remote takes back a commit this clone fast-forwarded onto while its scope was held. */
  async function heldThenDropped(w: ChainWorld, remote: () => Promise<unknown>): Promise<{ accepted: string; dropped: string }> {
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const accepted = headOf(w);
    await remote();
    w.git_("push", "-q", "origin", "main");
    const dropped = headOf(w);
    w.git_("reset", "-q", "--hard", accepted);
    const first = await pull(w);
    expect(first.outcome).toBe("fast-forwarded");
    expect(headOf(w)).toBe(dropped);
    w.git_("push", "-q", "-f", "origin", `${accepted}:main`);
    return { accepted, dropped };
  }

  const titleAt = (w: ChainWorld) => JSON.parse(readFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), "utf8"))["board.title"];

  test("a tamper the clone fast-forwarded onto, then force-pushed away, is left behind and never re-signed", async () => {
    const w = await chainWorld();
    const { accepted } = await heldThenDropped(w, () => w.tamper(setTitle("forged")));
    const r = await pull(w);
    expect(r.outcome).toBe("reset");
    expect(headOf(w)).toBe(accepted);
    expect(titleAt(w)).not.toBe("forged");
    expect(loadTrustRecord("acme", w.branch)!.local["team:widgets"]).toBeUndefined();
  });

  test("a stale signer's change the clone fast-forwarded onto, then force-pushed away, is left behind and never re-signed", async () => {
    const w = await chainWorld();
    const { accepted } = await heldThenDropped(w, async () => {
      await w.change({ scope: "team:widgets", edit: setTitle("by a stale signer"), signer: "dev2" });
      w.live.setPushAccess("dev2", "no");
    });
    const r = await pull(w);
    expect(r.outcome).toBe("reset");
    expect(headOf(w)).toBe(accepted);
    expect(titleAt(w)).not.toBe("by a stale signer");
  });

  test("this Mac's own commit on top of a dropped tamper is kept and re-signed without the tamper", async () => {
    const w = await chainWorld();
    const { accepted } = await heldThenDropped(w, () => w.tamper(setTitle("forged")));
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "mine\n");
    w.git_("add", "-A");
    const c = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "mine", live: w.live });
    expect(c.commit).not.toBeNull();
    const r = await pull(w);
    expect(["rebased", "up-to-date"]).toContain(r.outcome);
    expect(w.git_("merge-base", "--is-ancestor", accepted, "HEAD") === "").toBe(true);
    expect(w.git_("rev-list", "--count", `${accepted}..HEAD`).trim()).toBe("1");
    expect(titleAt(w)).not.toBe("forged");
    expect(readFileSync(join(w.root, "mattstack/org/notes.md"), "utf8")).toBe("mine\n");
    const other = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
    expect(other.outcomes.org?.kind).toBe("accepted");
    expect(other.outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("a rebase step that throws is reported, and the clone is put back", async () => {
    const w = await chainWorld();
    await remoteAhead(w, () => w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" }));
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "mine\n");
    w.git_("add", "-A");
    const c = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev1!, identity: w.identity, branch: w.branch, message: "local", live: w.live });
    const r = await checkedPull({
      p: w.p, org: "acme", dir: w.root, branch: w.branch, identity: w.identity, live: w.live, signer: w.signers.dev1!,
      fetch: async () => void w.git_("fetch", "-q", "origin"),
      rebase: async () => {
        throw new Error("the rebase broke");
      },
    });
    expect(r.outcome).toBe("refused");
    expect(r.why).toContain("the rebase broke");
    expect(headOf(w)).toBe(c.commit!);
  });
});

