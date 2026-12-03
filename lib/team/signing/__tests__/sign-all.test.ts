import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "child_process";
import { childEnv } from "../../../subprocess.ts";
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
import { commitSignedState, forgetSignedOrigin, moveCheckoutOn, recordSignedOrigin, settleSignedCheckout, signAllScopes, takeBackSignedState } from "../sign-all.ts";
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

const keys = () => ({ dev1: [signer.publicKey] });

async function signedWorld() {
  const w = orgWorld();
  const git = gitAt(w.root);
  const parent = w.git("rev-parse", "HEAD").trim();
  const { manifests, tree } = await signAllScopes({ git, base: parent, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
  const commit = await commitSignedState(git, w.root, "sign", { tree, branch: "main", parent });
  return { w, git, manifests, commit, parent };
}

const show = (w: ReturnType<typeof orgWorld>, path: string) => w.git("show", `HEAD:${path}`);

describe("commitSignedState", () => {
  test("commits the tree that was signed and brings the checkout to it, leaving work made meanwhile on other paths in place", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, base: parent, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "staged meanwhile\n");
    w.git("add", "mattstack/org/notes.md");
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), "{}\n// edited meanwhile\n");
    const commit = await commitSignedState(git, w.root, "sign", { tree, branch: "main", parent });
    expect(w.git("rev-parse", `${commit}^{tree}`).trim()).toBe(tree);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(commit);
    expect(w.git("diff", "--cached", "--name-only").trim()).toBe("mattstack/org/notes.md");
    expect(w.git("diff", "--name-only").trim()).toBe("mattstack/teams/widgets/settings.team.jsonc");
    expect(JSON.parse(readFileSync(join(w.root, KEYS_REL), "utf8"))).toEqual(keys());
    await recordSignedOrigin({ git, org: "acme", identity, branch: "main", commit });
  });

  test("never moves a branch that moved while it signed", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, base: parent, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    w.git("commit", "-q", "--allow-empty", "-m", "moved meanwhile");
    const moved = w.git("rev-parse", "HEAD").trim();
    await expect(commitSignedState(git, w.root, "sign", { tree, branch: "main", parent })).rejects.toThrow(/moved/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(moved);
  });

  test("an edit to a file the signing changes keeps the branch where it was and the edit as it is", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, base: parent, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    const marker = join(w.root, "mattstack/mattstack.jsonc");
    const edited = `${readFileSync(marker, "utf8")}// edited meanwhile\n`;
    writeFileSync(marker, edited);
    await expect(commitSignedState(git, w.root, "sign", { tree, branch: "main", parent })).rejects.toThrow(/mattstack\/mattstack.jsonc/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(parent);
    expect(readFileSync(marker, "utf8")).toBe(edited);
    expect(existsSync(join(w.root, KEYS_REL))).toBe(false);
  });
});

describe("moveCheckoutOn", () => {
  test("moves the copy only while HEAD still names the branch, holding git's HEAD lock so a checkout cannot switch it meanwhile", async () => {
    const { w, git, commit, parent } = await signedWorld();
    w.git("read-tree", "-m", "-u", commit, parent);
    w.git("checkout", "-q", "-b", "elsewhere");
    expect(await moveCheckoutOn(git, "main", parent, commit)).toBe("moved");
    expect(existsSync(join(w.root, KEYS_REL))).toBe(false);
    w.git("checkout", "-q", "main");
    const lock = join(w.git("rev-parse", "--absolute-git-dir").trim(), "HEAD.lock");
    writeFileSync(lock, "");
    expect(await moveCheckoutOn(git, "main", parent, commit)).toEqual({ locked: lock });
    expect(existsSync(join(w.root, KEYS_REL))).toBe(false);
    rmSync(lock);
    expect(await moveCheckoutOn(git, "main", parent, commit)).toBeNull();
    expect(existsSync(join(w.root, KEYS_REL))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test("on a reftable repo the branch check reads HEAD through git, so a signing on the branch moves the copy", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rt-reftable-")));
    try {
      const g = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { env: childEnv(), encoding: "utf8" });
      execFileSync("git", ["init", "-q", "-b", "main", "--ref-format=reftable", dir], { env: childEnv() });
      writeFileSync(join(dir, "a.txt"), "one\n");
      g("add", "a.txt");
      g("commit", "-q", "-m", "one");
      const from = g("rev-parse", "HEAD").trim();
      writeFileSync(join(dir, "a.txt"), "two\n");
      g("add", "a.txt");
      g("commit", "-q", "-m", "two");
      const to = g("rev-parse", "HEAD").trim();
      g("read-tree", "-m", "-u", to, from);
      expect(await moveCheckoutOn(gitAt(dir), "main", from, to)).toBeNull();
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("two\n");
      g("checkout", "-q", "-b", "other");
      expect(await moveCheckoutOn(gitAt(dir), "main", to, from)).toBe("moved");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a lock another git left behind is named with how to clear it, never read as a branch switch", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, base: parent, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    const lock = join(w.git("rev-parse", "--absolute-git-dir").trim(), "HEAD.lock");
    writeFileSync(lock, "");
    await expect(commitSignedState(git, w.root, "sign", { tree, branch: "main", parent })).rejects.toThrow(/HEAD\.lock.*remove it/);
    rmSync(lock);
    expect(w.git("rev-parse", "main").trim()).toBe(parent);
  });

  test("a commit whose copy switched branch puts its branch back and refuses", async () => {
    const w = orgWorld();
    const git = gitAt(w.root);
    const parent = w.git("rev-parse", "HEAD").trim();
    const { tree } = await signAllScopes({ git, base: parent, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    w.git("symbolic-ref", "HEAD", "refs/heads/elsewhere");
    await expect(commitSignedState(git, w.root, "sign", { tree, branch: "main", parent })).rejects.toThrow(/not on the main branch|switched/);
    expect(w.git("rev-parse", "main").trim()).toBe(parent);
  });
});

describe("settleSignedCheckout", () => {
  test("a stop after the branch moved and before the copy followed brings the copy to the signed commit, keeping other changes", async () => {
    const { w, git, commit, parent } = await signedWorld();
    // What a stop between the two steps leaves: the branch on the signed commit, the index and files still on its parent.
    w.git("read-tree", "-m", "-u", commit, parent);
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), "{}\n// edited meanwhile\n");
    expect(await settleSignedCheckout(git, { branch: "main", commit })).toBe(true);
    expect(JSON.parse(readFileSync(join(w.root, KEYS_REL), "utf8"))).toEqual(keys());
    expect(w.git("status", "--porcelain").trim()).toBe("M mattstack/teams/widgets/settings.team.jsonc");
  });

  test("a copy already on the signed commit, or with staged changes of its own, is left alone", async () => {
    const { w, git, commit, parent } = await signedWorld();
    expect(await settleSignedCheckout(git, { branch: "main", commit })).toBe(true);
    w.git("read-tree", "-m", "-u", commit, parent);
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "staged\n");
    w.git("add", "mattstack/org/notes.md");
    expect(await settleSignedCheckout(git, { branch: "main", commit })).toBe(false);
    expect(existsSync(join(w.root, KEYS_REL))).toBe(false);
  });
});

describe("takeBackSignedState", () => {
  test("takes back a signed commit while its branch is checked out there, keeping work on other paths", async () => {
    const { w, git, commit, parent } = await signedWorld();
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "staged meanwhile\n");
    w.git("add", "mattstack/org/notes.md");
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), "{}\n// edited meanwhile\n");
    expect(await takeBackSignedState(git, { branch: "main", commit, to: parent })).toBe(true);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(parent);
    expect(existsSync(join(w.root, KEYS_REL))).toBe(false);
    expect(w.git("diff", "--cached", "--name-only").trim()).toBe("mattstack/org/notes.md");
    expect(w.git("diff", "--name-only").trim()).toBe("mattstack/teams/widgets/settings.team.jsonc");
  });

  test("leaves the commit in place when its own files changed since, or the branch moved on", async () => {
    const { w, git, commit, parent } = await signedWorld();
    writeFileSync(join(w.root, KEYS_REL), "{}\n");
    expect(await takeBackSignedState(git, { branch: "main", commit, to: parent })).toBe(false);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(commit);
    expect(readFileSync(join(w.root, KEYS_REL), "utf8")).toBe("{}\n");
    w.git("checkout", "--", KEYS_REL);
    w.git("commit", "-q", "--allow-empty", "-m", "on top");
    const top = w.git("rev-parse", "HEAD").trim();
    expect(await takeBackSignedState(git, { branch: "main", commit, to: parent })).toBe(false);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(top);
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
    expect(JSON.parse(show(w, KEYS_REL))).toEqual(keys());
    expect((JSON.parse(stripJsonc(show(w, "mattstack/mattstack.jsonc"))) as { layout: number }).layout).toBe(6);
    expect(w.git("status", "--porcelain").trim()).toBe("");
  });

  test("signs the base it is given, never the live index or the checkout, and leaves both untouched", async () => {
    const w = orgWorld();
    const base = w.git("rev-parse", "HEAD").trim();
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "staged, not reviewed\n");
    w.git("add", "mattstack/org/notes.md");
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), "{}\n// not staged\n");
    const index = w.git("ls-files", "-s");
    const status = w.git("status", "--porcelain");
    const { tree } = await signAllScopes({ git: gitAt(w.root), base, identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    expect(w.git("ls-tree", "-r", "--name-only", tree)).not.toContain("mattstack/org/notes.md");
    expect(w.git("show", `${tree}:mattstack/teams/widgets/settings.team.jsonc`)).toBe(w.git("show", `${base}:mattstack/teams/widgets/settings.team.jsonc`));
    expect(w.git("ls-files", "-s")).toBe(index);
    expect(w.git("status", "--porcelain")).toBe(status);
    expect(existsSync(join(w.root, KEYS_REL))).toBe(false);
  });

  test("signs the checkout's copy of the paths it is told to add, and nothing else from it", async () => {
    const w = orgWorld();
    const base = w.git("rev-parse", "HEAD").trim();
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "scaffold\n");
    writeFileSync(join(w.root, "mattstack/org/other.md"), "staged, not named\n");
    w.git("add", "mattstack/org/other.md");
    const { tree } = await signAllScopes({ git: gitAt(w.root), base, add: ["mattstack/org/notes.md"], identity, branch: "main", signer, keys: keys(), markerLayout: 6 });
    expect(w.git("show", `${tree}:mattstack/org/notes.md`)).toBe("scaffold\n");
    expect(w.git("ls-tree", "-r", "--name-only", tree)).not.toContain("mattstack/org/other.md");
  });

  test("a scope holding a file signing cannot cover is refused before anything is signed", async () => {
    const w = orgWorld();
    w.git("rm", "-q", "--cached", "mattstack/teams/widgets/settings.team.jsonc");
    w.git("update-index", "--add", "--cacheinfo", `120000,${w.git("hash-object", "-w", "--stdin").trim()},mattstack/teams/widgets/settings.team.jsonc`);
    w.git("commit", "-q", "-m", "a link");
    await expect(signAllScopes({ git: gitAt(w.root), base: "HEAD", identity, branch: "main", signer, keys: keys(), markerLayout: 6 })).rejects.toThrow(/widgets/);
  });
});

describe("signAllScopes failing partway", () => {
  test("a signer that fails leaves the index and the checkout as they were, and no private index behind", async () => {
    const w = orgWorld();
    const before = w.git("ls-files", "-s").trim();
    const failing: Signer = { ...signer, sign: async () => { throw new Error("keychain locked"); } };
    await expect(signAllScopes({ git: gitAt(w.root), base: "HEAD", identity, branch: "main", signer: failing, keys: keys(), markerLayout: 6 })).rejects.toThrow(/keychain locked/);
    expect(w.git("ls-files", "-s").trim()).toBe(before);
    expect(w.git("status", "--porcelain").trim()).toBe("");
    const gitDir = w.git("rev-parse", "--absolute-git-dir").trim();
    expect(require("fs").readdirSync(gitDir).filter((f: string) => f.startsWith("rt-sign-"))).toEqual([]);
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
