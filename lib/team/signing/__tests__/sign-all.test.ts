import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { bootstrappedPath, trustBranchDir, trustRecordPath } from "../../../../packages/rt-client/src/settings/trust-paths.ts";
import { stripJsonc } from "../../../jsonc.ts";
import { cleanupOrgWorlds, orgWorld } from "../../__tests__/org-world.ts";
import { anchoredState, anchorFrom } from "../anchor.ts";
import { gitAt } from "../git.ts";
import { KEYS_REL, manifestHash, signedBytes } from "../manifest.ts";
import { scopesAt } from "../scopes.ts";
import { checkShape } from "../sign-scope.ts";
import { commitSignedState, dropSignedStateIfUnchanged, forgetSignedOrigin, recordSignedOrigin, signAllScopes } from "../sign-all.ts";
import { fileSigner, verifySig, type Signer } from "../sshsig.ts";
import { loadTrustRecord, withTrustLock, writeFileDurably } from "../trust-store.ts";
import type { OrgIdentity } from "../types.ts";
import { walk } from "../walk.ts";
import { FakeLiveChecks } from "./chain-world.ts";
import { makeKey } from "./keys.ts";

setDefaultTimeout(60_000);

let keyDir: string;
let signer: Signer;
beforeAll(async () => {
  keyDir = realpathSync(mkdtempSync(join(tmpdir(), "rt-sign-all-")));
  signer = await fileSigner("dev1", await makeKey(keyDir, "dev1"));
});
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));
afterEach(() => cleanupOrgWorlds());

const identity: OrgIdentity = { host: "github.com", path: "acme/org" };

async function signedWorld() {
  const w = orgWorld();
  const git = gitAt(w.root);
  const { manifests } = await signAllScopes({ git, identity, branch: "main", signer, keys: { dev1: [signer.publicKey] }, markerLayout: 6 });
  w.git("commit", "-q", "-m", "sign");
  const commit = w.git("rev-parse", "HEAD").trim();
  return { w, git, manifests, commit };
}

const show = (w: ReturnType<typeof orgWorld>, path: string) => w.git("show", `HEAD:${path}`);

describe("commitSignedState", () => {
  test("commits the tree that was signed, leaving an edit another process staged meanwhile staged and out of it", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, identity, branch: "main", signer, keys: { dev1: [signer.publicKey] }, markerLayout: 6 });
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "staged meanwhile\n");
    w.git("add", "mattstack/org/notes.md");
    const commit = await commitSignedState(git, w.root, "sign", { tree, branch: "main", parent });
    expect(w.git("rev-parse", `${commit}^{tree}`).trim()).toBe(tree);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(commit);
    expect(w.git("diff", "--cached", "--name-only").trim()).toBe("mattstack/org/notes.md");
    await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
  });

  test("never moves a branch that moved while it signed", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, identity, branch: "main", signer, keys: { dev1: [signer.publicKey] }, markerLayout: 6 });
    w.git("commit", "-q", "--allow-empty", "-m", "moved meanwhile");
    const moved = w.git("rev-parse", "HEAD").trim();
    await expect(commitSignedState(git, w.root, "sign", { tree, branch: "main", parent })).rejects.toThrow(/moved/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(moved);
  });
});

describe("dropSignedStateIfUnchanged", () => {
  test("takes back a signed commit only while it is HEAD and the copy is clean", async () => {
    const { w, git, commit } = await signedWorld();
    const parent = w.git("rev-parse", "HEAD~1").trim();
    writeFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "{}\n// edited meanwhile\n");
    expect(await dropSignedStateIfUnchanged(git, commit, parent)).toBe(false);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(commit);
    w.git("checkout", "--", "mattstack/org/settings.org.jsonc");
    w.git("commit", "-q", "--allow-empty", "-m", "on top");
    expect(await dropSignedStateIfUnchanged(git, commit, parent)).toBe(false);
    w.git("reset", "-q", "--hard", commit);
    expect(await dropSignedStateIfUnchanged(git, commit, parent)).toBe(true);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(parent);
  });
});

describe("signAllScopes", () => {
  test("every scope is signed at seq 1 and verifies, with the key directory and layout 6 in the same commit", async () => {
    const { w, git, manifests } = await signedWorld();
    expect(manifests.map((m) => m.body.scope).sort()).toEqual(["org", "team:widgets"]);
    const snaps = await scopesAt(git, "HEAD");
    const org = manifests.find((m) => m.body.scope === "org")!;
    for (const m of manifests) {
      expect([m.body.seq, m.body.prev]).toEqual([1, null]);
      expect(await verifySig(signedBytes(m.body), m.sig, "dev1", signer.publicKey)).toBe(true);
      expect(checkShape({ manifest: m, snapshot: snaps.get(m.body.scope)!, org: identity, branch: "main", scope: m.body.scope, previous: null })).toBeNull();
    }
    expect(manifests.find((m) => m.body.scope === "team:widgets")!.body.generation).toBe(manifestHash(org));
    expect(JSON.parse(show(w, KEYS_REL))).toEqual({ dev1: [signer.publicKey] });
    expect((JSON.parse(stripJsonc(show(w, "mattstack/mattstack.jsonc"))) as { layout: number }).layout).toBe(6);
    expect(w.git("status", "--porcelain").trim()).toBe("");
  });

  test("a scope holding a file signing cannot cover is refused before anything is signed", async () => {
    const w = orgWorld();
    w.git("rm", "-q", "--cached", "mattstack/teams/widgets/settings.team.jsonc");
    w.git("update-index", "--add", "--cacheinfo", `120000,${w.git("hash-object", "-w", "--stdin").trim()},mattstack/teams/widgets/settings.team.jsonc`);
    await expect(signAllScopes({ git: gitAt(w.root), identity, branch: "main", signer, keys: { dev1: [signer.publicKey] }, markerLayout: 6 })).rejects.toThrow(/widgets/);
    expect(w.git("ls-files", "--", KEYS_REL).trim()).toBe("");
    expect(w.git("diff", "--cached", "--name-only", "--", "mattstack/mattstack.jsonc").trim()).toBe("");
  });
});

describe("signAllScopes failing partway", () => {
  test("a signer that fails leaves the index as it was", async () => {
    const w = orgWorld();
    const before = w.git("ls-files", "-s").trim();
    const failing: Signer = { ...signer, sign: async () => { throw new Error("keychain locked"); } };
    await expect(signAllScopes({ git: gitAt(w.root), identity, branch: "main", signer: failing, keys: { dev1: [signer.publicKey] }, markerLayout: 6 })).rejects.toThrow(/keychain locked/);
    expect(w.git("ls-files", "-s").trim()).toBe(before);
  });
});

describe("recordSignedOrigin", () => {
  test("a seed record that cannot be saved leaves no bootstrap marker, so the bootstrap is not used up", async () => {
    const { git, commit } = await signedWorld();
    mkdirSync(join(trustRecordPath("acme", "main"), "blocker"), { recursive: true });
    await expect(recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit })).rejects.toThrow();
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
    writeFileDurably(bootstrappedPath("acme"), "earlier\n");
    await expect(recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit })).rejects.toThrow();
    expect(readFileSync(bootstrappedPath("acme"), "utf8")).toBe("earlier\n");
  });

  test("a save that fails while another writer holds a record keeps the marker", async () => {
    const { git, commit } = await signedWorld();
    await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
    rmSync(bootstrappedPath("acme"));
    // Another writer holds the record's lock the whole time, so this save waits, then gives up.
    await withTrustLock("acme", "main", async () => {
      await expect(recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit })).rejects.toThrow(/another writer still holds it/);
    });
    expect(existsSync(bootstrappedPath("acme"))).toBe(true);
  });

  test("a Mac already marked keeps its final marker while a new record is published, so a stop there never reads as pending", async () => {
    const { git, commit } = await signedWorld();
    writeFileDurably(bootstrappedPath("acme"), "earlier\n");
    let seen = "";
    let publishing: Promise<unknown> = Promise.resolve();
    await withTrustLock("acme", "main", async () => {
      publishing = recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      seen = readFileSync(bootstrappedPath("acme"), "utf8");
    });
    await publishing;
    expect(seen).toBe("earlier\n");
    expect(readFileSync(bootstrappedPath("acme"), "utf8").trim()).toBe(commit);
  });

  test("forgetSignedOrigin removes the record and marker naming a dropped commit, and nothing naming another", async () => {
    const { git, commit } = await signedWorld();
    await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
    await forgetSignedOrigin("acme", "main", "0".repeat(40));
    expect(loadTrustRecord("acme", "main")).not.toBeNull();
    expect(existsSync(bootstrappedPath("acme"))).toBe(true);
    await forgetSignedOrigin("acme", "main", commit);
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
  });

  test("forgetSignedOrigin takes the served copies with the record, under the trust lock", async () => {
    const { git, commit } = await signedWorld();
    await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
    mkdirSync(join(trustBranchDir("acme", "main"), "org"), { recursive: true });
    let ran = false;
    let ranWhileLocked: boolean | null = null;
    let waiting: Promise<void> = Promise.resolve();
    await withTrustLock("acme", "main", async () => {
      waiting = forgetSignedOrigin("acme", "main", commit).then(() => { ran = true; });
      await new Promise((r) => setTimeout(r, 300));
      ranWhileLocked = ran;
    });
    await waiting;
    expect(ranWhileLocked as boolean | null).toBe(false);
    expect(ran).toBe(true);
    expect(existsSync(trustBranchDir("acme", "main"))).toBe(false);
  });

  test("the signer's record accepts every scope at the commit, serves each from the tree, and marks the Mac bootstrapped", async () => {
    const { git, manifests, commit } = await signedWorld();
    const record = await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
    expect([record.state.start, record.state.mark]).toEqual([commit, commit]);
    for (const m of manifests) {
      expect(record.state.scopes[m.body.scope]).toEqual({ manifestHash: manifestHash(m), seq: 1, commit });
      expect(record.serve[m.body.scope]).toEqual({ mode: "tree", head: commit });
      expect(record.outcomes[m.body.scope]?.kind).toBe("accepted");
    }
    expect(loadTrustRecord("acme", "main")).toEqual(record);
    expect(existsSync(bootstrappedPath("acme"))).toBe(true);
  });

  test("a second Mac anchored at that commit walks it as accepted", async () => {
    const { git, commit } = await signedWorld();
    const record = await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
    const live = new FakeLiveChecks();
    live.addForgeKey("dev1", signer.publicKey);
    const state = await anchoredState(git, anchorFrom(record));
    const r = await walk({ git, identity, branch: "main", state, tip: commit, live });
    expect(Object.fromEntries(Object.entries(r.outcomes).map(([s, o]) => [s, o!.kind]))).toEqual({ org: "accepted", "team:widgets": "accepted" });
  });

  test("a commit missing a scope's manifest is refused and writes no record", async () => {
    const w = orgWorld();
    const commit = w.git("rev-parse", "HEAD").trim();
    await expect(recordSignedOrigin({ git: gitAt(w.root), org: "acme", identity, branch: "main", commit })).rejects.toThrow(/manifest/);
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
  });
});
