import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { bootstrappedPath, preBumpHeadPath, trustRecordPath } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { childEnv } from "../../../subprocess.ts";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { BOOTSTRAP_ANCHOR, BOOTSTRAP_REANCHOR, BOOTSTRAP_UNREAD, bootstrapFromConversion } from "../bootstrap.ts";
import { checkedPull } from "../checked-pull.ts";
import { checkOrg } from "../check-org.ts";
import { pullOrg } from "../org-writes.ts";
import { gitAt } from "../git.ts";
import { manifestPath, parseManifest, serializeManifest } from "../manifest.ts";
import { scopesAt } from "../scopes.ts";
import { signAllScopes } from "../sign-all.ts";
import { signScope } from "../sign-scope.ts";
import { fileSigner, type Signer } from "../sshsig.ts";
import { loadTrustRecord, saveTrustRecord, StaleWalkError, writeFileDurably } from "../trust-store.ts";
import type { OrgIdentity } from "../types.ts";
import { FakeLiveChecks, rolesEdit, setTitle } from "./chain-world.ts";
import { makeKey } from "./keys.ts";

setDefaultTimeout(120_000);

const identity: OrgIdentity = { host: "github.com", path: "acme/org" };
const MARKER = "mattstack/mattstack.jsonc";
let keyDir: string;
const signers: Record<string, Signer> = {};
let stranger: Signer;
beforeAll(async () => {
  keyDir = realpathSync(mkdtempSync(join(tmpdir(), "rt-bootstrap-")));
  for (const u of ["dev1", "dev2", "dev3"]) signers[u] = await fileSigner(u, await makeKey(keyDir, u));
  stranger = await fileSigner("dev1", await makeKey(keyDir, "dev1-other"));
});
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));
afterEach(() => cleanupOrgWorlds());

type World = ReturnType<typeof orgWorld> & { live: FakeLiveChecks; preBump: string };

/** A layout 5 org (dev1 admin, dev2 owns widgets) whose current HEAD is this Mac's pre-bump HEAD. */
function world(): World {
  const w = orgWorld("dev1");
  const live = new FakeLiveChecks();
  for (const u of ["dev1", "dev2", "dev3"]) live.addForgeKey(u, signers[u]!.publicKey);
  const preBump = w.git("rev-parse", "HEAD").trim();
  writeFileDurably(preBumpHeadPath("acme"), `${preBump}\n`);
  return { ...w, live, preBump };
}

/** The admin's conversion: `edit` runs before signing; `after` may rewrite staged manifests. Returns the commit. */
async function convert(w: World, o: { signer?: string; as?: Signer; keys?: Record<string, string[]>; edit?: (root: string) => void; after?: (root: string) => Promise<void> } = {}): Promise<string> {
  o.edit?.(w.root);
  w.git("add", "-A");
  const git = gitAt(w.root);
  const { tree } = await signAllScopes({ git, base: w.git("write-tree").trim(), identity, branch: "main", signer: o.as ?? signers[o.signer ?? "dev1"]!, keys: o.keys ?? { dev1: [signers.dev1!.publicKey], dev2: [signers.dev2!.publicKey] }, markerLayout: 6 });
  w.git("read-tree", tree);
  w.git("checkout-index", "-f", "-a");
  if (o.after !== undefined) {
    await o.after(w.root);
    w.git("add", "-A");
  }
  w.git("commit", "-q", "-m", "convert");
  return w.git("rev-parse", "HEAD").trim();
}

const boot = (w: World, tip: string) => bootstrapFromConversion({ git: gitAt(w.root), org: "acme", branch: "main", identity, tip, live: w.live });

describe("bootstrapFromConversion", () => {
  test("an existing Mac accepts the conversion signed by an admin it knew", async () => {
    const w = world();
    const conversion = await convert(w);
    const r = await boot(w, conversion);
    if (!("record" in r)) throw new Error(r.hold);
    expect([r.record.state.start, r.record.state.mark]).toEqual([conversion, conversion]);
    expect(Object.values(r.record.state.scopes).map((l) => [l!.seq, l!.commit])).toEqual([[1, conversion], [1, conversion]]);
    expect(existsSync(bootstrappedPath("acme"))).toBe(true);
  });

  test("a conversion signed by someone not an admin in this Mac's pre-bump HEAD holds", async () => {
    const w = world();
    const conversion = await convert(w, { signer: "dev2" });
    const r = await boot(w, conversion);
    expect(r).toEqual({ hold: BOOTSTRAP_ANCHOR });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("roles promoted inside the conversion commit do not count", async () => {
    const w = world();
    const conversion = await convert(w, { signer: "dev2", edit: rolesEdit((r) => { r.admins.push("dev2"); }) });
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_ANCHOR });
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
  });

  test("a Mac that bootstrapped once and lost its record asks for a re-anchor", async () => {
    const w = world();
    const conversion = await convert(w);
    expect("record" in (await boot(w, conversion))).toBe(true);
    rmSync(trustRecordPath("acme", "main"));
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_REANCHOR });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a team scope at the conversion with a bad signature holds the bootstrap", async () => {
    const w = world();
    const conversion = await convert(w, {
      after: async (root) => {
        const path = join(root, manifestPath("team:widgets"));
        const m = parseManifest(readFileSync(path, "utf8"))!;
        writeFileSync(path, serializeManifest({ ...m, sig: await stranger.sign(new TextEncoder().encode("{}")) }));
      },
    });
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_ANCHOR });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a signer whose key the forge no longer lists, or who lost push access, holds; one whose push access this Mac cannot read passes", async () => {
    const w = world();
    const conversion = await convert(w);
    w.live.setKeyListed("dev1", "no");
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_ANCHOR });
    w.live.setKeyListed("dev1", "yes");
    w.live.setPushAccess("dev1", "no");
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_ANCHOR });
    w.live.setPushAccess("dev1", "unreadable");
    expect("record" in (await boot(w, conversion))).toBe(true);
  });

  test("a team manifest at the conversion naming another generation holds", async () => {
    const w = world();
    const conversion = await convert(w, {
      after: async (root) => {
        const snap = (await scopesAt(gitAt(root), w.git("write-tree").trim())).get("team:widgets")!;
        writeFileSync(join(root, manifestPath("team:widgets")), serializeManifest(await signScope({ org: identity, branch: "main", scope: "team:widgets", prev: null, entries: snap.entries, signer: signers.dev1!, generation: "f".repeat(64) })));
      },
    });
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_ANCHOR });
  });

  test("an unverifiable forge holds without writing a record", async () => {
    const w = world();
    const conversion = await convert(w);
    w.live.setForgeKeys("dev1", "unknown");
    const r = await boot(w, conversion);
    expect(r).toEqual({ hold: BOOTSTRAP_UNREAD });
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
  });

  test("a hand edit flipping the marker before the real conversion does not block it", async () => {
    const w = world();
    const marker = JSON.parse(readFileSync(join(w.root, MARKER), "utf8")) as Record<string, unknown>;
    writeFileSync(join(w.root, MARKER), `${JSON.stringify({ ...marker, layout: 6 }, null, 2)}\n`);
    w.git("commit", "-q", "-am", "hand edit");
    const conversion = await convert(w);
    const r = await boot(w, conversion);
    if (!("record" in r)) throw new Error(r.hold);
    expect(r.record.state.start).toBe(conversion);
  });

  test("a layout-6 marker already in the pre-bump HEAD's history holds", async () => {
    const w = world();
    const marker = JSON.parse(readFileSync(join(w.root, MARKER), "utf8")) as Record<string, unknown>;
    writeFileSync(join(w.root, MARKER), `${JSON.stringify({ ...marker, layout: 6 }, null, 2)}\n`);
    w.git("commit", "-q", "-am", "forged marker");
    writeFileDurably(preBumpHeadPath("acme"), `${w.git("rev-parse", "HEAD").trim()}\n`);
    const conversion = await convert(w);
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_REANCHOR });
  });

  test("a conversion by an admin this Mac knew that fails its check holds, even when a later re-sign would pass", async () => {
    const w = world();
    // Self-consistent: its own key directory lists the key it is signed with, which the forge does not.
    await convert(w, { as: stranger, keys: { dev1: [stranger.publicKey] } });
    const resigned = await convert(w, { edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "again\n") });
    expect(await boot(w, resigned)).toEqual({ hold: BOOTSTRAP_ANCHOR });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a junk conversion whose signature does not verify against its own key directory never blocks the real one", async () => {
    const w = world();
    await convert(w, { as: stranger });
    const real = await convert(w, { edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "real\n") });
    const r = await boot(w, real);
    if (!("record" in r)) throw new Error(r.hold);
    expect(r.record.state.start).toBe(real);
  });

  test("a Mac whose pre-bump HEAD is a commit it never pushed still bootstraps from the conversion", async () => {
    const w = world();
    const base = w.preBump;
    writeFileSync(join(w.root, "mattstack/org/local.md"), "not pushed\n");
    w.git("add", "-A");
    w.git("commit", "-q", "-m", "local only");
    writeFileDurably(preBumpHeadPath("acme"), `${w.git("rev-parse", "HEAD").trim()}\n`);
    w.git("reset", "-q", "--hard", base);
    const conversion = await convert(w);
    const r = await boot(w, conversion);
    if (!("record" in r)) throw new Error(r.hold);
    expect(r.record.state.start).toBe(conversion);
  });

  test("a layout-6 marker naming no role in the pre-bump HEAD's history holds, as the pull reads it signed", async () => {
    const w = world();
    writeFileSync(join(w.root, MARKER), `${JSON.stringify({ layout: 6 }, null, 2)}\n`);
    w.git("commit", "-q", "-am", "forged marker");
    writeFileDurably(preBumpHeadPath("acme"), `${w.git("rev-parse", "HEAD").trim()}\n`);
    w.git("reset", "-q", "--hard", w.preBump);
    const conversion = await convert(w);
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_REANCHOR });
  });

  test("a Mac that stopped between writing its marker and its first record bootstraps again", async () => {
    const w = world();
    const conversion = await convert(w);
    writeFileDurably(bootstrappedPath("acme"), `pending ${conversion}\n`);
    const r = await boot(w, conversion);
    if (!("record" in r)) throw new Error(r.hold);
    expect(r.record.state.start).toBe(conversion);
    expect(readFileSync(bootstrappedPath("acme"), "utf8").trim()).toBe(conversion);
  });

  test("a marker left pending beside a published record is made final by the next check, so a later lost record asks for a re-anchor", async () => {
    const w = world();
    const conversion = await convert(w);
    expect("record" in (await boot(w, conversion))).toBe(true);
    writeFileDurably(bootstrappedPath("acme"), `pending ${conversion}\n`);
    await checkOrg({ org: "acme", branch: "main", identity, git: gitAt(w.root), tip: conversion, head: conversion, live: w.live });
    expect(readFileSync(bootstrappedPath("acme"), "utf8").trim()).toBe(conversion);
    rmSync(trustRecordPath("acme", "main"));
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_REANCHOR });
  });

  test("an anchor accepted while the bootstrap waits on the forge is never replaced by it", async () => {
    const w = world();
    const conversion = await convert(w);
    const anchored = { v: 1 as const, org: "acme", branch: "main", identity, state: { start: conversion, mark: conversion, foreign: [], scopes: {}, anchored: {} }, local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: "the anchor" };
    const live = Object.create(w.live) as typeof w.live;
    live.pushAccess = async (u: string) => {
      if (loadTrustRecord("acme", "main") === null) saveTrustRecord(anchored);
      return w.live.pushAccess(u);
    };
    await expect(bootstrapFromConversion({ git: gitAt(w.root), org: "acme", branch: "main", identity, tip: conversion, live })).rejects.toBeInstanceOf(StaleWalkError);
    expect(loadTrustRecord("acme", "main")?.updatedAt).toBe("the anchor");
  });

  test("a Mac with no pre-bump HEAD holds", async () => {
    const w = world();
    const conversion = await convert(w);
    rmSync(preBumpHeadPath("acme"));
    expect(await boot(w, conversion)).toEqual({ hold: BOOTSTRAP_ANCHOR });
  });
});

describe("through checkedPull", () => {
  test("a Mac that took the conversion via rt team pull bootstraps, then walks forward", async () => {
    const w = world();
    rmSync(preBumpHeadPath("acme"));
    const member = join(w.home, "member");
    execFileSync("git", ["clone", "-q", w.remote, member], { env: childEnv() });
    const conversion = await convert(w);
    // dev2's later team link, signed with the key the conversion's directory lists.
    setTitle("after")(w.root);
    w.git("add", "-A");
    const git = gitAt(w.root);
    const snap = (await scopesAt(git, w.git("write-tree").trim())).get("team:widgets")!;
    const prev = parseManifest(w.git("show", `${conversion}:${manifestPath("team:widgets")}`))!;
    const next = await signScope({ org: identity, branch: "main", scope: "team:widgets", prev, entries: snap.entries, signer: signers.dev2! });
    writeFileSync(join(w.root, manifestPath("team:widgets")), serializeManifest(next));
    w.git("add", "-A");
    w.git("commit", "-q", "-m", "team change");
    w.git("push", "-q", "origin", "main");
    const r = await checkedPull({
      p: w.p,
      org: "acme",
      dir: member,
      branch: "main",
      identity,
      live: w.live,
      signer: null,
      fetch: async () => void execFileSync("git", ["-C", member, "fetch", "-q", "origin"], { env: childEnv() }),
    });
    expect(r.outcome).toBe("fast-forwarded");
    expect(r.record?.state.start).toBe(conversion);
    expect(r.record?.outcomes["team:widgets"]).toMatchObject({ kind: "accepted", link: { seq: 2 } });
    expect(readFileSync(preBumpHeadPath("acme"), "utf8").trim()).not.toBe(conversion);
  });
});

describe("through pullOrg, the door rt team pull and the daemon use", () => {
  test("a member's copy still at layout 5 on disk takes the conversion and bootstraps from it", async () => {
    const w = world();
    rmSync(preBumpHeadPath("acme"));
    const REMOTE = "https://github.com/acme/org.git";
    w.git("remote", "set-url", "origin", REMOTE);
    w.git("config", `url.${w.remote}.insteadOf`, REMOTE);
    const before = w.git("rev-parse", "HEAD").trim();
    // The admin converts in their own copy and publishes; this Mac's copy is the member's.
    const admin = join(w.home, "admin");
    execFileSync("git", ["clone", "-q", w.remote, admin], { env: childEnv() });
    execFileSync("git", ["-C", admin, "config", "user.name", "dev1"], { env: childEnv() });
    execFileSync("git", ["-C", admin, "config", "user.email", "dev1@example.test"], { env: childEnv() });
    const { tree } = await signAllScopes({ git: gitAt(admin), base: "HEAD", identity, branch: "main", signer: signers.dev1!, keys: { dev1: [signers.dev1!.publicKey] }, markerLayout: 6 });
    execFileSync("git", ["-C", admin, "read-tree", "-m", "-u", "HEAD", tree], { env: childEnv() });
    execFileSync("git", ["-C", admin, "commit", "-q", "-m", "convert"], { env: childEnv() });
    execFileSync("git", ["-C", admin, "push", "-q", "origin", "main"], { env: childEnv() });
    const conversion = execFileSync("git", ["-C", admin, "rev-parse", "HEAD"], { env: childEnv(), encoding: "utf8" }).trim();
    const r = await pullOrg(w.p, "acme", {
      dir: w.root,
      fetch: async () => void w.git("fetch", "-q", "origin"),
      signing: { signer: async () => null, live: async () => w.live },
    });
    expect(r.outcome).toBe("fast-forwarded");
    expect(r.record?.state.start).toBe(conversion);
    expect(readFileSync(preBumpHeadPath("acme"), "utf8").trim()).toBe(before);
  });

  test("an unsigned org's pull never asks for the forge checks", async () => {
    const w = world();
    const here = w.git("rev-parse", "HEAD").trim();
    setTitle("remote")(w.root);
    w.git("commit", "-qam", "remote change");
    w.git("push", "-q", "origin", "main");
    w.git("reset", "-q", "--hard", here);
    let made = 0;
    const r = await pullOrg(w.p, "acme", { dir: w.root, fetch: async () => void w.git("fetch", "-q", "origin"), signing: { signer: async () => null, live: async () => ((made += 1), w.live) } });
    expect(r.outcome).toBe("fast-forwarded");
    expect(made).toBe(0);
  });
});
