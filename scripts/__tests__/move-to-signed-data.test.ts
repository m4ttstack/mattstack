import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { stripJsonc } from "../../lib/jsonc.ts";
import { childEnv } from "../../lib/subprocess.ts";
import { cleanupOrgWorlds, orgWorld } from "../../lib/team/__tests__/org-world.ts";
import { conversionReviewBlocks, pinAcceptedRoot, planSignedConversion, resumeSignedConversion, SignedConversionRefusal, unpublishedConversion, writeSignedConversion } from "../../lib/team/signed-conversion.ts";
import { anchoredState, anchorFrom } from "../../lib/team/signing/anchor.ts";
import { gitAt } from "../../lib/team/signing/git.ts";
import { acceptedRoot } from "../../lib/team/signing/root-pin.ts";
import { KEYS_REL, manifestPath, parseManifest } from "../../lib/team/signing/manifest.ts";
import { fileSigner, type Signer } from "../../lib/team/signing/sshsig.ts";
import { loadTrustRecord } from "../../lib/team/signing/trust-store.ts";
import { walk } from "../../lib/team/signing/walk.ts";
import { FakeLiveChecks } from "../../lib/team/signing/__tests__/chain-world.ts";
import { makeKey } from "../../lib/team/signing/__tests__/keys.ts";
import { renderPlain } from "../../lib/ui/out-plain.ts";
import { bootstrappedPath, trustOrgDir, trustRecordPath } from "../../packages/rt-client/src/settings/trust-paths.ts";

setDefaultTimeout(120_000);

const REMOTE = "https://github.com/acme/org.git";
const script = join(import.meta.dir, "..", "move-to-signed-data.ts");

let keyDir: string;
let dev1: Signer;
beforeAll(async () => {
  keyDir = realpathSync(mkdtempSync(join(tmpdir(), "rt-signed-conversion-")));
  dev1 = await fileSigner("dev1", await makeKey(keyDir, "dev1"));
});
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));
afterEach(() => cleanupOrgWorlds());

/** A layout 5 org whose origin reads as a GitHub repo; git rewrites the URL to the bare origin. */
function world(roles?: { owners?: string[]; admins: string[]; teams: Record<string, { owners: string[] }> }) {
  const w = orgWorld("dev1", roles === undefined ? {} : { roles });
  w.git("remote", "set-url", "origin", REMOTE);
  w.git("config", `url.${w.remote}.insteadOf`, REMOTE);
  return w;
}

const forgeKeys = (listed: Record<string, string[]>) => async (username: string) => listed[username] ?? [];

describe("planning", () => {
  test("planning prints the roles block first and changes nothing", async () => {
    const w = world();
    const head = w.git("rev-parse", "HEAD").trim();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const text = renderPlain(conversionReviewBlocks(plan));
    const firstLine = text.split("\n").find((l) => l.trim() !== "")!;
    expect(firstLine).toContain("Roles");
    expect(text.indexOf("dev1")).toBeLessThan(text.indexOf("settings.org.jsonc"));
    expect(text).toContain("mattstack/teams/widgets/settings.team.jsonc");
    expect(text).toMatch(/last changed .* by dev1/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(head);
    expect(w.git("status", "--porcelain").trim()).toBe("");
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("it refuses a non-admin and a clone not on layout 5", async () => {
    const w = world();
    await expect(planSignedConversion({ dir: w.root, admin: "dev2", forgeKeys: forgeKeys({}) })).rejects.toThrow(SignedConversionRefusal);
    await expect(planSignedConversion({ dir: w.root, admin: "dev2", forgeKeys: forgeKeys({}) })).rejects.toThrow(/dev2 is not an admin/);
    const cli = Bun.spawnSync(["bun", script, w.root, "--admin", "dev2"], { env: { ...childEnv(), HOME: w.home }, stdout: "pipe", stderr: "pipe" });
    expect(cli.exitCode).toBe(2);
    expect(cli.stderr.toString()).toContain("dev2 is not an admin");
    const marker = JSON.parse(stripJsonc(w.git("show", "HEAD:mattstack/mattstack.jsonc"))) as Record<string, unknown>;
    writeFileSync(join(w.root, "mattstack/mattstack.jsonc"), `${JSON.stringify({ ...marker, layout: 4 }, null, 2)}\n`);
    w.git("commit", "-q", "-am", "layout 4");
    await expect(planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({}) })).rejects.toThrow(/layout 4/);
  });

  test("a copy on a trial is refused, so the conversion never signs a trial as the org's data", async () => {
    const w = world();
    w.git("checkout", "-q", "-b", "trial-1");
    w.git("push", "-q", "origin", "trial-1");
    // rt's own clones often fetch the data branch alone, so origin's main may not be tracked here at all.
    w.git("update-ref", "-d", "refs/remotes/origin/main");
    await expect(planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) })).rejects.toMatchObject({ message: expect.stringContaining("not the org's data branch main"), next: "rt team branch use main" });
  });

  test("origin's main holding only the root pointer names the data branch, so a copy on it plans", async () => {
    const w = world();
    w.git("checkout", "-q", "-b", "mattstack");
    w.git("push", "-q", "origin", "mattstack");
    const run = (args: string[], input?: string) => execFileSync("git", ["-C", w.root, ...args], { env: childEnv(), input, encoding: "utf8" }).trim();
    const blob = run(["hash-object", "-w", "--stdin"], `${JSON.stringify({ role: "org", org: "acme", layout: 5, dataBranch: "mattstack" })}\n`);
    const tree = run(["mktree"], `100644 blob ${blob}\t.mattstack.jsonc\n`);
    const pointer = run(["commit-tree", tree, "-m", "pointer"]);
    run(["push", "-q", "-f", "origin", `${pointer}:refs/heads/main`]);
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    expect(plan.branch).toBe("mattstack");
  });

  test("the plan reads every file from the one commit it reviews, even when HEAD moves while the forge answers", async () => {
    const w = world();
    const head = w.git("rev-parse", "HEAD").trim();
    let moved = false;
    const plan = await planSignedConversion({
      dir: w.root,
      admin: "dev1",
      forgeKeys: async (u) => {
        if (!moved) {
          moved = true;
          writeFileSync(join(w.root, "mattstack/org/arrived.md"), "arrived meanwhile\n");
          w.git("add", "-A");
          w.git("commit", "-q", "-m", "arrived meanwhile");
        }
        return forgeKeys({ dev1: [dev1.publicKey] })(u);
      },
    });
    expect(plan.head).toBe(head);
    expect(plan.scopes.flatMap((sc) => sc.files.map((f) => f.path))).not.toContain("mattstack/org/arrived.md");
  });

  test("a review that cannot list the files refuses, never showing an empty scope", async () => {
    const w = world();
    const widgets = w.git("rev-parse", "HEAD:mattstack/teams/widgets").trim();
    rmSync(join(w.root, ".git", "objects", widgets.slice(0, 2), widgets.slice(2)));
    await expect(planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) })).rejects.toThrow(/could not list the files/);
  });

  test("owners and admins with no signing key are listed, not blocking", async () => {
    const w = world({ owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } });
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    expect(plan.keyless.sort()).toEqual(["dev2", "owner1"]);
    expect(plan.keys).toEqual({ dev1: [dev1.publicKey] });
    expect(renderPlain(conversionReviewBlocks(plan))).toContain("rt team keys register");
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true });
    expect("commit" in done).toBe(true);
  });

  test("a forge that cannot be read refuses instead of leaving someone out", async () => {
    const w = world();
    await expect(planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: async () => "unknown" })).rejects.toThrow(/signing keys/);
  });
});

describe("writing", () => {
  test("--write signs every scope at seq 1 in one commit, marks layout 6 and writes the admin's record", async () => {
    const w = world();
    const before = w.git("rev-parse", "HEAD").trim();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true });
    if (!("commit" in done)) throw new Error("declined");
    expect(w.git("rev-parse", "HEAD~1").trim()).toBe(before);
    expect(done.commit).toBe(w.git("rev-parse", "HEAD").trim());
    for (const scope of ["org", "team:widgets"] as const) expect(parseManifest(w.git("show", `HEAD:${manifestPath(scope)}`))?.body.seq).toBe(1);
    expect((JSON.parse(stripJsonc(w.git("show", "HEAD:mattstack/mattstack.jsonc"))) as { layout: number }).layout).toBe(6);
    expect(JSON.parse(w.git("show", `HEAD:${KEYS_REL}`))).toEqual({ dev1: [dev1.publicKey] });
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(done.commit);
    expect(existsSync(bootstrappedPath("acme"))).toBe(true);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(done.commit);
  });

  test("a signing that stops before the branch moves leaves the checkout and the index as they were, so a rerun converts", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const failing: Signer = { ...dev1, sign: async (bytes) => { if (new TextDecoder().decode(bytes).includes("team:widgets")) throw new Error("keychain locked"); return dev1.sign(bytes); } };
    await expect(writeSignedConversion({ plan, signer: failing, confirm: async () => true })).rejects.toThrow(/keychain locked/);
    expect(w.git("status", "--porcelain", "--untracked-files=all").trim()).toBe("");
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
    const again = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true });
    expect("commit" in again).toBe(true);
  });

  test("origin rewound behind the reviewed commit after the check refuses the push instead of restoring what was removed", async () => {
    const w = world();
    w.git("commit", "-q", "--allow-empty", "-m", "a later change");
    w.git("push", "-q", "origin", "HEAD:main");
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    let reads = 0;
    const originTip = async () => {
      reads += 1;
      if (reads === 1) {
        w.atOrigin("update-ref", "refs/heads/main", `${plan.head}^`);
        return plan.head;
      }
      return w.atOrigin("rev-parse", "main").trim();
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => true, originTip })).rejects.toThrow(/took the conversion back/);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(w.git("rev-parse", `${plan.head}^`).trim());
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
  });

  test("a published conversion pins its commit as the org's root on the forge, and a refused pin is reported, never undoing it", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const pinned: string[] = [];
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, pinRoot: async (commit) => (pinned.push(commit), "written") });
    if (!("commit" in done)) throw new Error("declined");
    expect(pinned).toEqual([done.commit]);
    expect(done.pinRefused).toBeUndefined();
    expect(await acceptedRoot(gitAt(w.root), loadTrustRecord("acme", "main")!, w.git("rev-parse", "HEAD").trim())).toBe(done.commit);
  });

  test("--pin-root pins the root of the chain this Mac accepted, and refuses on a Mac with no record", async () => {
    const w = world();
    await expect(pinAcceptedRoot(w.root, async () => "written")).rejects.toThrow(/no trust record/);
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true });
    if (!("commit" in done)) throw new Error("declined");
    const pinned: string[] = [];
    expect(await pinAcceptedRoot(w.root, async (commit) => (pinned.push(commit), "written"))).toEqual({ root: done.commit });
    expect(pinned).toEqual([done.commit]);
    expect(await pinAcceptedRoot(w.root, async () => ({ refused: "Must have admin rights to Repository." }))).toEqual({ root: done.commit, refused: "Must have admin rights to Repository." });
  });

  test("--pin-root pins the conversion commit on this Mac's own line, never a back-dated copy merged in", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true });
    if (!("commit" in done)) throw new Error("declined");
    const copy = execFileSync("git", ["-C", w.root, "commit-tree", `${done.commit}^{tree}`, "-p", plan.head, "-m", "back-dated"], { env: { ...childEnv(), GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z" }, encoding: "utf8" }).trim();
    // The copy is made the merge's first parent, so the merge's own line runs through it.
    const merge = w.git("commit-tree", `${done.commit}^{tree}`, "-p", copy, "-p", done.commit, "-m", "merge").trim();
    w.git("reset", "-q", "--hard", merge);
    expect(await pinAcceptedRoot(w.root, async () => "written")).toEqual({ root: done.commit });
  });

  test("a pin the forge refuses leaves the conversion published and says why", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, pinRoot: async () => ({ refused: "Must have admin rights to Repository." }) });
    if (!("commit" in done)) throw new Error("declined");
    expect(done.pinRefused).toBe("Must have admin rights to Repository.");
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(done.commit);
  });

  test("a stopped conversion published by a rerun pins its root too", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    const pinned: string[] = [];
    const stopped = (await unpublishedConversion(w.root))!;
    expect(await resumeSignedConversion({ ...stopped, dir: w.root, pinRoot: async (commit) => (pinned.push(commit), "written") })).toEqual({ published: done.commit });
    expect(pinned).toEqual([done.commit]);
  });

  test("a push origin refuses takes the conversion back, record and marker too, and asks for a rerun", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => { throw new Error("origin refused"); } })).rejects.toMatchObject({ message: expect.stringContaining("took the conversion back"), why: expect.stringContaining("origin refused") });
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
    expect(w.git("status", "--porcelain").trim()).toBe("");
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
  });

  test("a push that reports an error but landed on origin keeps the conversion", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const push = async (_dir: string, branch: string) => {
      w.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      throw new Error("the connection dropped after the push");
    };
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push });
    if (!("commit" in done)) throw new Error("declined");
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(done.commit);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(done.commit);
    expect(existsSync(bootstrappedPath("acme"))).toBe(true);
  });

  test("a push that landed, with a teammate's push on top before the error came back, keeps the conversion", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const push = async (_dir: string, branch: string) => {
      w.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      const signed = w.git("rev-parse", "HEAD").trim();
      const onTop = w.git("commit-tree", `${signed}^{tree}`, "-p", signed, "-m", "a teammate's change").trim();
      w.git("push", "-q", "origin", `${onTop}:refs/heads/${branch}`);
      throw new Error("the connection dropped after the push");
    };
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push });
    if (!("commit" in done)) throw new Error("declined");
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(done.commit);
  });

  test("a change staged while the admin confirms is never signed", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const confirm = async () => {
      writeFileSync(join(w.root, "mattstack/org/notes.md"), "unreviewed\n");
      w.git("add", "-A");
      return true;
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm })).rejects.toThrow(/changed while you confirmed/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a push whose outcome rt cannot check keeps the conversion, so a rerun with --write settles it", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    let reads = 0;
    const originTip = async () => {
      reads += 1;
      if (reads === 1) return plan.head;
      throw new Error("origin is unreachable");
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => true, originTip, push: async () => { throw new Error("the connection dropped"); } })).rejects.toThrow(/could not tell whether the push landed/);
    const head = w.git("rev-parse", "HEAD").trim();
    expect(head).not.toBe(plan.head);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(head);
    expect(await unpublishedConversion(w.root)).toMatchObject({ head });
  });

  test("an edit saved while the push is pending stays when origin refuses the conversion and rt takes it back", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const push = async () => {
      writeFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "{}\n// saved while the push was pending\n");
      throw new Error("origin refused");
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push, originTip: async () => plan.head })).rejects.toThrow(/took the conversion back/);
    expect(readFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "utf8")).toBe("{}\n// saved while the push was pending\n");
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
  });

  test("an edit to a file the conversion wrote, saved while the push is pending, keeps the conversion in place", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const push = async () => {
      writeFileSync(join(w.root, KEYS_REL), "{}\n");
      throw new Error("origin refused");
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push, originTip: async () => plan.head })).rejects.toThrow(/left the conversion in place/);
    expect(readFileSync(join(w.root, KEYS_REL), "utf8")).toBe("{}\n");
    expect(w.git("rev-parse", "HEAD").trim()).not.toBe(plan.head);
  });

  test("a switch to another branch at the same commit while the admin confirms is refused", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const confirm = async () => {
      w.git("checkout", "-q", "-b", "trial-x");
      return true;
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm })).rejects.toThrow(/changed while you confirmed/);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an ancestry check git cannot answer keeps the conversion instead of taking it back", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    let reads = 0;
    const originTip = async () => (++reads === 1 ? plan.head : "f".repeat(40));
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => true, originTip, push: async () => { throw new Error("the connection dropped"); } })).rejects.toThrow(/could not tell whether the push landed/);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(w.git("rev-parse", "HEAD").trim());
  });

  test("a teammate's push that lands after the review is caught after the confirmation, before anything is signed", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const confirm = async () => {
      w.git("commit", "-q", "--allow-empty", "-m", "a teammate's change");
      w.git("push", "-q", "origin", "HEAD:main");
      w.git("reset", "-q", "--hard", plan.head);
      return true;
    };
    await expect(writeSignedConversion({ plan, signer: dev1, confirm })).rejects.toThrow(/published to the org since the review/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a clone that moved or changed since the review is refused before anything is asked or signed", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "unreviewed\n");
    w.git("add", "-A");
    let asked = false;
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => ((asked = true), true) })).rejects.toThrow(/changed since the review/);
    w.git("commit", "-q", "-m", "unreviewed");
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => ((asked = true), true) })).rejects.toThrow(/changed since the review/);
    expect(asked).toBe(false);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a conversion stopped between its commit and its push is named, and a rerun publishes it while origin has not moved", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    await expect(planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) })).rejects.toThrow(/signed the org but never published/);
    const stopped = await unpublishedConversion(w.root);
    expect(stopped).toMatchObject({ org: "acme", branch: "main", head: done.commit });
    expect(await resumeSignedConversion({ ...stopped!, dir: w.root })).toEqual({ published: done.commit });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(done.commit);
    expect(await unpublishedConversion(w.root)).toBeNull();
  });

  test("a conversion that stopped after its branch moved and before the copy followed is published with the copy brought along", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    w.git("read-tree", "-m", "-u", done.commit, plan.head);
    const stopped = (await unpublishedConversion(w.root))!;
    expect(await resumeSignedConversion({ ...stopped, dir: w.root })).toEqual({ published: done.commit });
    expect(w.git("status", "--porcelain", "--untracked-files=all").trim()).toBe("");
    expect(existsSync(join(w.root, KEYS_REL))).toBe(true);
  });

  test("a stopped conversion that landed on origin, with a teammate's push on top, is kept as published", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    // The push landed but this clone never saw it: pushed by URL, so the tracking ref stays put.
    w.git("push", "-q", w.remote, "HEAD:main");
    w.git("checkout", "-q", "-b", "teammate");
    w.git("commit", "-q", "--allow-empty", "-m", "a teammate's change");
    w.git("push", "-q", w.remote, "teammate:main");
    w.git("checkout", "-q", "main");
    // Some git versions move the tracking ref on a push by URL; this Mac never saw the push.
    w.git("update-ref", "refs/remotes/origin/main", plan.head);
    const stopped = (await unpublishedConversion(w.root))!;
    expect(stopped).not.toBeNull();
    expect(await resumeSignedConversion({ ...stopped, dir: w.root })).toEqual({ published: done.commit });
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(done.commit);
  });

  test("a stopped conversion with local edits on top is never rolled back over them", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    w.git("checkout", "-q", "-b", "teammate", plan.head);
    w.git("commit", "-q", "--allow-empty", "-m", "a teammate's change");
    w.git("push", "-q", "origin", "teammate:main");
    w.git("checkout", "-q", "main");
    w.git("update-ref", "refs/remotes/origin/main", plan.head);
    writeFileSync(join(w.root, KEYS_REL), "{}\n");
    const stopped = (await unpublishedConversion(w.root))!;
    await expect(resumeSignedConversion({ ...stopped, dir: w.root })).rejects.toThrow(/changes or commits made since/);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(done.commit);
    expect(readFileSync(join(w.root, KEYS_REL), "utf8")).toBe("{}\n");
  });

  test("a stopped conversion behind a teammate's push is taken back around an edit to a file it did not write", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    w.git("checkout", "-q", "-b", "teammate", plan.head);
    w.git("commit", "-q", "--allow-empty", "-m", "a teammate's change");
    w.git("push", "-q", "origin", "teammate:main");
    w.git("checkout", "-q", "main");
    w.git("update-ref", "refs/remotes/origin/main", plan.head);
    writeFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "{}\n");
    const stopped = (await unpublishedConversion(w.root))!;
    expect(await resumeSignedConversion({ ...stopped, dir: w.root })).toEqual({ rolledBack: true });
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
    expect(readFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "utf8")).toBe("{}\n");
  });

  test("commits made on top of a stopped conversion stay, and --write publishes the conversion alone", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    w.git("commit", "-q", "--allow-empty", "-m", "made on top");
    const onTop = w.git("rev-parse", "HEAD").trim();
    const stopped = await unpublishedConversion(w.root);
    expect(stopped).toMatchObject({ head: done.commit });
    expect(await resumeSignedConversion({ ...stopped!, dir: w.root })).toEqual({ published: done.commit });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(done.commit);
    expect(w.git("rev-parse", "HEAD").trim()).toBe(onTop);
  });

  test("a conversion that stopped before its trust record was saved is found from its intent and published", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    // What a stop between the commit and the record leaves: the commit and its intent, no record, no marker.
    rmSync(trustRecordPath("acme", "main"), { force: true });
    rmSync(bootstrappedPath("acme"), { force: true });
    const tree = w.git("rev-parse", `${done.commit}^{tree}`).trim();
    writeFileSync(join(trustOrgDir("acme"), "conversion-pending"), `${JSON.stringify({ branch: "main", parent: plan.head, admin: "dev1", tree })}\n`);
    // Planning, the dry run, names the stopped conversion and never records it.
    await expect(planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) })).rejects.toThrow(/never published/);
    expect(loadTrustRecord("acme", "main")).toBeNull();
    const stopped = await unpublishedConversion(w.root, { rebuild: true });
    expect(stopped).toMatchObject({ head: done.commit });
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(done.commit);
    expect(await resumeSignedConversion({ ...stopped!, dir: w.root })).toEqual({ published: done.commit });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(done.commit);
  });

  test("an intent whose signed tree is not the commit's is never recorded from", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    rmSync(trustRecordPath("acme", "main"), { force: true });
    writeFileSync(join(trustOrgDir("acme"), "conversion-pending"), `${JSON.stringify({ branch: "main", parent: plan.head, admin: "dev1", tree: "e".repeat(40) })}\n`);
    expect(await unpublishedConversion(w.root, { rebuild: true })).toBeNull();
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a conversion that fails before its commit leaves no intent behind", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const failing = { ...dev1, sign: async () => { throw new Error("the keychain went away"); } };
    await expect(writeSignedConversion({ plan, signer: failing, confirm: async () => true })).rejects.toThrow("the keychain went away");
    expect(existsSync(join(trustOrgDir("acme"), "conversion-pending"))).toBe(false);
  });

  test("a layout 6 commit with no intent and no record is never taken for a stopped conversion", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    rmSync(trustRecordPath("acme", "main"), { force: true });
    rmSync(join(trustOrgDir("acme"), "conversion-pending"), { force: true });
    expect(await unpublishedConversion(w.root)).toBeNull();
  });

  test("a stopped conversion behind a teammate's push is taken back, record and marker too, so it can run again", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true, push: async () => undefined });
    if (!("commit" in done)) throw new Error("declined");
    w.git("checkout", "-q", "-b", "teammate", plan.head);
    w.git("commit", "-q", "--allow-empty", "-m", "a teammate's change");
    w.git("push", "-q", "origin", "teammate:main");
    w.git("checkout", "-q", "main");
    const stopped = (await unpublishedConversion(w.root))!;
    expect(await resumeSignedConversion({ ...stopped, dir: w.root })).toEqual({ rolledBack: true });
    expect(w.git("rev-parse", "HEAD").trim()).toBe(plan.head);
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(existsSync(bootstrappedPath("acme"))).toBe(false);
  });

  test("the review says when the admins stand in as the org owners", async () => {
    const w = world();
    const text = renderPlain(conversionReviewBlocks(await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) })));
    expect(text).toContain("the admins, while no owners are named");
  });

  test("a declined confirmation writes nothing", async () => {
    const w = world();
    const before = w.git("rev-parse", "HEAD").trim();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    expect(await writeSignedConversion({ plan, signer: dev1, confirm: async () => false })).toEqual({ declined: true });
    expect(w.git("rev-parse", "HEAD").trim()).toBe(before);
    expect(w.git("status", "--porcelain").trim()).toBe("");
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an admin whose own key the forge does not list is told to register it before anything is signed", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({}) });
    let asked = false;
    await expect(writeSignedConversion({ plan, signer: dev1, confirm: async () => ((asked = true), true) })).rejects.toMatchObject({ next: "rt team keys register" });
    expect(asked).toBe(false);
    expect(w.git("status", "--porcelain").trim()).toBe("");
  });

  test("the converted org walks as accepted on a second Mac anchored at the conversion commit", async () => {
    const w = world();
    const plan = await planSignedConversion({ dir: w.root, admin: "dev1", forgeKeys: forgeKeys({ dev1: [dev1.publicKey] }) });
    const done = await writeSignedConversion({ plan, signer: dev1, confirm: async () => true });
    if (!("commit" in done)) throw new Error("declined");
    const live = new FakeLiveChecks();
    live.addForgeKey("dev1", dev1.publicKey);
    const git = gitAt(w.root);
    const r = await walk({ git, identity: { host: "github.com", path: "acme/org" }, branch: "main", state: await anchoredState(git, anchorFrom(done.record)), tip: done.commit, live });
    expect(Object.fromEntries(Object.entries(r.outcomes).map(([s, o]) => [s, o!.kind]))).toEqual({ org: "accepted", "team:widgets": "accepted" });
  });
});
