import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../lib/team/__tests__/org-world.ts";
import { chainWorld, keysEdit, rolesEdit, setTitle, type ChainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { KEYS_REL, manifestPath } from "../../lib/team/signing/manifest.ts";
import { scopesAt } from "../../lib/team/signing/scopes.ts";
import { conversionState, walkToHead } from "../../lib/team/signing/__tests__/records.ts";
import { loadTrustRecord, saveTrustRecord, writeFileDurably } from "../../lib/team/signing/trust-store.ts";
import { bootstrappedPath, trustBranchDir, trustOrgDir } from "../../packages/rt-client/src/settings/trust-paths.ts";
import type { TrustState } from "../../lib/team/signing/types.ts";
import { walk } from "../../lib/team/signing/walk.ts";
import { updateTeamLocal } from "../../lib/team/team-local.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { realRecoverDeps, teamRecover, type RecoverDeps } from "../team-recover.ts";
import { pinnedRootAnchor } from "../../lib/team/recover.ts";
import { acceptedRoot } from "../../lib/team/signing/root-pin.ts";
import { execFileSync } from "child_process";
import { childEnv } from "../../lib/subprocess.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

/** chainWorld (owner1 owns, dev1 admins) on a Mac with no trust record, run by itadmin, a repo admin with a forge-listed key. */
async function world() {
  const w = await chainWorld();
  const itadmin = await w.addSigner("itadmin");
  updateTeamLocal(w.p, "acme", { forgeUsername: "itadmin" });
  const printed: string[] = [];
  const reviews: string[] = [];
  const deps: RecoverDeps = { probes: w.p, print: (s) => printed.push(s), identity: () => w.identity, live: async () => w.live, signer: async () => itadmin, isTTY: () => true, confirm: async (question) => { reviews.push(question); return true; }, anchorRoot: pinnedRootAnchor(async () => ({ kind: "pinned", commit: w.conversion })) };
  return { w, deps, printed, reviews };
}

const gone = (w: ChainWorld, ...users: string[]) => users.forEach((u) => w.live.setPushAccess(u, "no"));
const head = (w: ChainWorld) => w.git_("rev-parse", "HEAD").trim();
const pendingFile = () => join(trustBranchDir("acme", "main"), "recovery-pending");

describe("rt team recover", () => {
  test("a prior owner who still has push access refuses the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-owners-remain", message: expect.stringContaining("owner1") });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a push access rt cannot read refuses: it can't confirm the old owners lost access", async () => {
    const { w, deps } = await world();
    gone(w, "owner1");
    w.live.setPushAccess("dev1", "unreadable");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-unconfirmed", message: "rt can't confirm the old owners lost access" });
    w.live.setPushAccess("dev1", "unknown");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-unconfirmed" });
  });

  test("someone who is not a repo admin is refused", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    w.live.setRepoAdmin("itadmin", "no");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-not-repo-admin" });
  });

  test("a recovery from a fresh clone is accepted by an owner-capable Mac's walk and recorded on this Mac", async () => {
    const { w, deps, printed } = await world();
    const other = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: head(w), live: w.live });
    gone(w, "owner1", "dev1");
    await teamRecover(["--owners", "itadmin", "--json"], {}, deps);
    const commit = head(w);
    expect(JSON.parse(printed[0]!)).toEqual({ ok: true, commit, owners: ["itadmin"], teamOwners: { widgets: ["dev2"] } });
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(commit);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(commit);
    const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: other.state, tip: commit, live: w.live });
    expect(r.outcomes.org).toMatchObject({ kind: "accepted", link: { seq: 2, commit } });
  });

  test("a read-only member Mac's walk holds at the recovery link as can't bridge", async () => {
    const { w, deps } = await world();
    const member: TrustState = await conversionState(w);
    gone(w, "owner1", "dev1");
    await teamRecover(["--owners", "itadmin"], {}, deps);
    for (const u of ["owner1", "dev1"]) w.live.setPushAccess(u, "unreadable");
    const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: member, tip: head(w), live: w.live });
    expect(r.outcomes.org).toMatchObject({ kind: "cant-bridge", at: { seq: 1 } });
  });

  test("a forged newer org state naming only absent owners never hides a real owner who still has access", async () => {
    const { w, deps } = await world();
    const mallory = await w.addSigner("mallory");
    // Someone with push access signs, with their own key and directory, a state naming an owner who never existed.
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["ghost"]; r.admins = []; })(root); keysEdit((k) => { for (const u of Object.keys(k)) delete k[u]; k.mallory = [mallory.publicKey]; })(root); }, signer: "mallory" });
    gone(w, "ghost", "dev1", "mallory");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-not-walked" });
  });

  test("with no record, an org change a non-admin forged with their own key in the directory is refused, never chained on", async () => {
    const { w, deps } = await world();
    // dev2 owns a team, not the org, and is no repo admin, yet signs an org state whose own key directory vouches for it.
    w.live.setRepoAdmin("dev2", "no");
    const published = w.atOrigin("rev-parse", "main").trim();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2", "dev3"] }; }), signer: "dev2" });
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-not-walked" });
    expect(head(w)).toBe(before);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(published);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("with no record, a first signed state the anchor does not vouch for is refused before anything is signed", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, anchorRoot: async () => null })).rejects.toMatchObject({ code: "recover-root-unvouched" });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("with no record, a root pin the forge does not hold, or cannot read, refuses and says why", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, anchorRoot: pinnedRootAnchor(async () => ({ kind: "absent" })) })).rejects.toMatchObject({ code: "recover-root-unpinned", next: "rt team pin-root" });
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, anchorRoot: pinnedRootAnchor(async () => ({ kind: "unreadable", why: "HTTP 502" })) })).rejects.toMatchObject({ code: "recover-root-unpinned", why: expect.stringMatching(/HTTP 502.*Owner of the GitLab project's group/) });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("with no record, a forge that keeps no trustworthy pin refuses and names the way out", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, anchorRoot: pinnedRootAnchor(async () => ({ kind: "unsupported", place: "github", why: "GitHub lets anyone with write access change a repository variable" })) })).rejects.toMatchObject({ code: "recover-root-untrusted", why: expect.stringMatching(/write access.*Mac that trusts the org/) });
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, anchorRoot: pinnedRootAnchor(async () => ({ kind: "unsupported", place: "gitlab-personal", why: "a personal namespace has no such setting" })) })).rejects.toMatchObject({ code: "recover-root-untrusted", why: expect.stringMatching(/Mac that trusts the org.*into a group/) });
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("with no record, a back-dated copy of the root merged into the history never hides the pinned root", async () => {
    const { w, deps } = await world();
    // Someone with push access commits the conversion's own tree again, dated years earlier, and merges it in.
    const copy = execFileSync("git", ["-C", w.root, "commit-tree", `${w.conversion}^{tree}`, "-p", `${w.conversion}^`, "-m", "back-dated"], { env: { ...childEnv(), GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z" }, encoding: "utf8" }).trim();
    w.git_("merge", "-q", "-s", "ours", "--no-edit", copy);
    w.git_("push", "-q", "origin", "HEAD:main");
    gone(w, "owner1", "dev1");
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(head(w));
    expect(await acceptedRoot(w.git, loadTrustRecord("acme", "main")!, head(w))).not.toBe(copy);
  });

  test("with no record, a history whose first signed state is not the pinned root is refused", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, anchorRoot: pinnedRootAnchor(async () => ({ kind: "pinned", commit: "f".repeat(40) })) })).rejects.toMatchObject({ code: "recover-root-unvouched", message: expect.stringContaining("pinned") });
  });

  test("a stopped recovery from a Mac with no record is walked from the root again before it is pushed, so a key the forge dropped meanwhile never reaches origin", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = w.atOrigin("rev-parse", "main").trim();
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    const local = head(w);
    w.live.setKeyListed("itadmin", "no");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-not-accepted" });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(before);
    expect(head(w)).toBe(w.git_("rev-parse", `${local}^`).trim());
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("with no record, a demotion signed by an owner who has since left still counts the demoted admin, since the walk holds that change", async () => {
    const { w, deps } = await world();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" });
    gone(w, "owner1");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-owners-remain", message: expect.stringContaining("dev1") });
  });

  test("with a trust record the prior roles are the accepted ones, so a demoted admin who kept push access does not block it", async () => {
    const { w, deps } = await world();
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.admins = []; }), signer: "owner1" });
    // This Mac accepts the demotion while owner1 still has access, then owner1 leaves.
    w.live.setPushAccess("owner1", "yes");
    await walkToHead(w);
    gone(w, "owner1");
    await teamRecover(["--owners", "itadmin"], {}, deps);
    // This Mac's own walk accepted the recovery on top of what it already trusted.
    expect(loadTrustRecord("acme", "main")?.state.scopes.org).toMatchObject({ seq: 3, commit: head(w) });
  });

  test("a record holding the tip's org change as signed by someone who left still recovers, chained on that change", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "last words\n"), signer: "owner1" });
    gone(w, "owner1", "dev1");
    const held = await walkToHead(w);
    expect(held.outcomes.org?.kind).toBe("stale-signer");
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(loadTrustRecord("acme", "main")?.state.scopes.org).toMatchObject({ seq: 3, commit: head(w) });
  });

  test("uncommitted changes in the copy refuse before anything is signed", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    writeFileSync(join(w.root, "mattstack/org/notes.md"), "stray\n");
    w.git_("add", "-A");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-dirty" });
  });

  test("an unsigned edit at the tip (a teams block naming someone) is refused, never signed into the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await w.tamper(rolesEdit((r) => { r.teams.widgets = { owners: ["mallory"] }; }));
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-tip-changed" });
    expect(head(w)).toBe(before);
  });

  test("a Mac whose record is behind the tip refuses, so an owner added since its last walk is never missed", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    const owner2 = await w.addSigner("owner2");
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["owner1", "owner2"]; })(root); keysEdit((k) => { k.owner2 = [owner2.publicKey]; })(root); }, signer: "owner1" });
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-not-walked", next: "rt team pull" });
  });

  test("a push that fails takes the recovery back and changes nothing", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, { ...deps, push: async () => { throw new Error("origin refused"); } })).rejects.toMatchObject({ code: "recover-push-failed" });
    expect(head(w)).toBe(before);
    expect(w.git_("status", "--porcelain").trim()).toBe("");
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("with no record the recovery is recorded before it is pushed, and a failed push takes the record back and keeps an earlier marker", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    writeFileDurably(bootstrappedPath("acme"), "earlier\n");
    let recordedAtPush = false;
    const push = async () => {
      recordedAtPush = loadTrustRecord("acme", "main") !== null;
      throw new Error("origin refused");
    };
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, push })).rejects.toMatchObject({ code: "recover-push-failed" });
    expect(recordedAtPush).toBe(true);
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(readFileSync(bootstrappedPath("acme"), "utf8")).toBe("earlier\n");
  });

  test("a push that reports an error but landed on origin keeps the recovery and its record", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const push = async (_dir: string, branch: string) => {
      w.git_("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      throw new Error("the connection dropped after the push");
    };
    await teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, push });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(head(w));
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(head(w));
  });

  test("a push that landed, with a teammate's push on top before the error came back, keeps the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    let recovery = "";
    const push = async (_dir: string, branch: string) => {
      w.git_("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      recovery = head(w);
      const onTop = w.git_("commit-tree", `${recovery}^{tree}`, "-p", recovery, "-m", "a teammate's change").trim();
      w.git_("push", "-q", "origin", `${onTop}:refs/heads/${branch}`);
      throw new Error("the connection dropped after the push");
    };
    await teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, push });
    expect(head(w)).toBe(recovery);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(recovery);
  });

  test("a push whose outcome rt cannot read keeps the recovery, and running recover again publishes it", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    const unreachable = { ...deps, push: async () => { throw new Error("the connection dropped"); }, originTipFor: () => async () => { throw new Error("origin is unreachable"); } };
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable)).rejects.toMatchObject({ code: "recover-push-unknown" });
    const recovery = head(w);
    expect(recovery).not.toBe(before);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(recovery);
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(recovery);
    expect(head(w)).toBe(recovery);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(recovery);
  });

  const unreachable = (deps: RecoverDeps): RecoverDeps => ({ ...deps, push: async () => { throw new Error("the connection dropped"); }, originTipFor: () => async () => { throw new Error("origin is unreachable"); } });

  test("a pending recovery origin moved away from is taken back by the next run, and the marker the Mac had comes back", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    w.git_("push", "-q", "-f", "origin", `${before}:refs/heads/main`);
    writeFileDurably(bootstrappedPath("acme"), "earlier\n");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    const elsewhere = w.git_("commit-tree", `${before}^{tree}`, "-p", before, "-m", "a teammate's change").trim();
    w.git_("push", "-q", "-f", "origin", `${elsewhere}:refs/heads/main`);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-push-failed", message: expect.stringContaining("took it back") });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
    expect(readFileSync(bootstrappedPath("acme"), "utf8")).toBe("earlier\n");
  });

  test("a pending recovery is settled only with the owners it was made for", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    await expect(teamRecover(["--owners", "dev2", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-owners-differ", next: "rt team recover --owners itadmin" });
  });

  test("a recovery that stopped before its commit was on record is still settled by the next run", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    const recovery = head(w);
    const { commit: _commit, ...beforeCommit } = JSON.parse(readFileSync(pendingFile(), "utf8")) as Record<string, unknown>;
    writeFileSync(pendingFile(), `${JSON.stringify(beforeCommit)}\n`);
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(recovery);
  });

  test("commits made on top of a pending recovery stay, and the next run publishes the recovery alone", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    const recovery = head(w);
    w.git_("commit", "-q", "--allow-empty", "-m", "made on top");
    const onTop = head(w);
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(recovery);
    expect(head(w)).toBe(onTop);
    expect(loadTrustRecord("acme", "main")?.state.start).toBe(recovery);
  });

  test("the real push publishes a pending recovery alone, never the commits made on top of it", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    const recovery = head(w);
    w.git_("commit", "-q", "--allow-empty", "-m", "made on top");
    await teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, pushFor: realRecoverDeps().pushFor });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(recovery);
  });

  test("a rerun after a recovery that stopped before making anything recovers afresh, whatever owners it names", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const tip = head(w);
    writeFileDurably(pendingFile(), `${JSON.stringify({ tip, owners: ["dev2"], marked: null })}\n`);
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(head(w));
    expect(head(w)).not.toBe(tip);
  });

  test("a pending recovery this Mac's own walk no longer accepts never reaches origin", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    gone(w, "owner1", "dev1");
    const before = w.atOrigin("rev-parse", "main").trim();
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    // The forge no longer lists the key that signed the recovery, so the walk holds it.
    w.live.setKeyListed("itadmin", "no");
    const local = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-not-accepted", message: expect.stringContaining("took it back") });
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(before);
    // Origin never held it, so it is taken back and the next run starts afresh rather than refusing forever.
    expect(head(w)).toBe(w.git_("rev-parse", `${local}^`).trim());
    expect(existsSync(pendingFile())).toBe(false);
  });

  test("a signer that fails before the commit leaves the copy as it was, so the next run can recover", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    const good = await deps.signer("itadmin");
    const failing = { ...deps, signer: async () => ({ ...good, sign: async () => { throw new Error("the keychain went away"); } }) };
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, failing)).rejects.toThrow("the keychain went away");
    expect(head(w)).toBe(before);
    expect(w.git_("status", "--porcelain", "--untracked-files=no").trim()).toBe("");
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(head(w));
  });

  test("an edit saved to a file the recovery writes, while it signs, stays when signing fails", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    const good = await deps.signer("itadmin");
    const store = join(w.root, "mattstack/org/settings.org.jsonc");
    const failing = { ...deps, signer: async () => ({ ...good, sign: async () => { writeFileSync(store, "{}\n// saved while it signed\n"); throw new Error("the keychain went away"); } }) };
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, failing)).rejects.toThrow("the keychain went away");
    expect(head(w)).toBe(before);
    expect(readFileSync(store, "utf8")).toBe("{}\n// saved while it signed\n");
    expect(existsSync(pendingFile())).toBe(false);
  });

  test("a recovery that stopped before its commit wrote nothing to the copy, and an edit made since is refused as the operator's own, never discarded", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const tip = head(w);
    writeFileDurably(pendingFile(), `${JSON.stringify({ tip, owners: ["itadmin"], marked: null })}\n`);
    writeFileSync(join(w.root, "mattstack/org/keys.json"), "{}\n");
    w.git_("add", "mattstack/org/keys.json");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-dirty", message: expect.stringContaining("not committed") });
    expect(readFileSync(join(w.root, "mattstack/org/keys.json"), "utf8")).toBe("{}\n");
    w.git_("checkout", "HEAD", "--", "mattstack/org/keys.json");
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(head(w));
    expect(head(w)).not.toBe(tip);
  });

  test("a pending recovery is kept under its branch, so a run on another branch never settles or clears it", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, unreachable(deps))).rejects.toMatchObject({ code: "recover-push-unknown" });
    expect(existsSync(pendingFile())).toBe(true);
    expect(existsSync(join(trustOrgDir("acme"), "recovery-pending"))).toBe(false);
  });

  test("an edit to a file the recovery did not write, saved while the push is pending, stays when rt takes the recovery back", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    const team = join(w.root, "mattstack/teams/widgets/settings.team.jsonc");
    const push = async () => {
      writeFileSync(team, "{}\n// saved while the push was pending\n");
      throw new Error("origin refused");
    };
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, push, originTipFor: () => async () => before })).rejects.toMatchObject({ code: "recover-push-failed", message: expect.stringContaining("took it back") });
    expect(head(w)).toBe(before);
    expect(readFileSync(team, "utf8")).toBe("{}\n// saved while the push was pending\n");
  });

  test("an edit saved while the push is pending is never reset away when origin refuses the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    const push = async () => {
      writeFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "{}\n// saved while the push was pending\n");
      throw new Error("origin refused");
    };
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, push, originTipFor: () => async () => before })).rejects.toMatchObject({ code: "recover-push-failed", message: expect.stringContaining("left the recovery in place") });
    expect(head(w)).not.toBe(before);
    expect(readFileSync(join(w.root, "mattstack/org/settings.org.jsonc"), "utf8")).toBe("{}\n// saved while the push was pending\n");
  });

  test("a save another writer makes while the recovery is pushed is walked again, and the recovery is still recorded", async () => {
    const { w, deps } = await world();
    await walkToHead(w);
    gone(w, "owner1", "dev1");
    const push = async (dir: string, branch: string) => {
      w.git_("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      void dir;
      // The daemon saves the record meanwhile.
      const now = loadTrustRecord("acme", "main")!;
      saveTrustRecord({ ...now, state: { ...now.state, foreign: [...now.state.foreign, "f".repeat(40)] } });
    };
    await teamRecover(["--owners", "itadmin"], {}, { ...deps, push });
    expect(loadTrustRecord("acme", "main")?.state.scopes.org).toMatchObject({ seq: 2, commit: head(w) });
  });

  test("an unsigned team edit at the tip is refused before anything is signed or pushed, naming the commit to put the team back to", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const signed = head(w);
    await w.tamper(setTitle("FORGED"));
    w.git_("push", "-q", "-f", "origin", "HEAD:main");
    const before = head(w);
    const err = await teamRecover(["--owners", "itadmin"], {}, deps).catch((e: unknown) => e);
    const last = w.git_("rev-list", "-1", signed, "--", "mattstack/teams/widgets").trim();
    expect(err).toMatchObject({ code: "recover-team-unsigned", next: `git -C ${w.root} checkout ${last} -- mattstack/teams/widgets` });
    expect(head(w)).toBe(before);
    expect(w.atOrigin("rev-parse", "main").trim()).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a retired generation's team manifest replayed at the tip is refused, never recorded for the re-created team", async () => {
    const { w, deps } = await world();
    const old = (await w.change({ scope: "team:widgets", edit: setTitle("old 2"), signer: "dev2" })).commit;
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null });
    // Someone with push access puts the retired generation's files and manifest back.
    w.git_("checkout", old, "--", "mattstack/teams/widgets");
    w.git_("commit", "-q", "-m", "replay");
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-team-unsigned" });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("an older org state replayed whole at the tip, team folder and all, is refused, never recovered from", async () => {
    const { w, deps } = await world();
    const old = head(w);
    // dev2 is removed as the widgets owner, signed by owner1.
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev3"] }; }), signer: "owner1" });
    // Someone with push access puts back the whole older state: org store, keys, org manifest and team folder.
    w.git_("checkout", old, "--", "mattstack");
    w.git_("commit", "-q", "-m", "replay");
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-not-walked" });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("a team manifest whose file list was rewritten under its old signature is refused, never carried into the recovery", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    writeFileSync(join(w.root, "mattstack/teams/widgets/settings.team.jsonc"), '{"board.title":"FORGED"}\n');
    w.git_("add", "-A");
    const snap = (await scopesAt(w.git, w.git_("write-tree").trim())).get("team:widgets")!;
    const mPath = join(w.root, manifestPath("team:widgets"));
    const m = JSON.parse(readFileSync(mPath, "utf8"));
    m.body.files = snap.entries;
    writeFileSync(mPath, `${JSON.stringify(m, null, 2)}\n`);
    w.git_("add", "-A");
    w.git_("commit", "-q", "-m", "forged team state");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, deps)).rejects.toMatchObject({ code: "recover-team-unsigned" });
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("the confirmation names the prior owners and admins it checked, and declining changes nothing", async () => {
    const { w, deps, reviews } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    const cap = captureOut();
    try {
      await expect(teamRecover(["--owners", "itadmin"], {}, { ...deps, confirm: async (q) => { reviews.push(q); return false; } })).rejects.toMatchObject({ code: "recover-declined" });
    } finally {
      cap.restore();
    }
    expect(cap.stdout() + cap.stderr()).toContain("dev1, owner1");
    expect(reviews).toEqual(["Make itadmin the owners of acme?"]);
    expect(head(w)).toBe(before);
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("off a terminal it needs --yes, and with it no question is asked", async () => {
    const { w, deps, reviews } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin"], {}, { ...deps, isTTY: () => false })).rejects.toMatchObject({ code: "recover-needs-yes" });
    expect(head(w)).toBe(before);
    await teamRecover(["--owners", "itadmin", "--yes"], {}, { ...deps, isTTY: () => false });
    expect(reviews).toEqual([]);
    expect(head(w)).not.toBe(before);
  });

  test("the new key directory keeps the keys of the team owners the recovery keeps", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>;
    await teamRecover(["--owners", "itadmin", "--yes"], {}, deps);
    const keys = JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>;
    expect(Object.keys(keys).sort()).toEqual(["dev2", "itadmin"]);
    expect(keys.dev2).toEqual(before.dev2!);
  });

  test("a kept team owner's key the forge no longer lists is dropped and named, so checking Macs accept the recovery", async () => {
    const { w, deps } = await world();
    const other = await conversionState(w);
    gone(w, "owner1", "dev1");
    w.live.setKeyListed("dev2", "no");
    const cap = captureOut();
    try {
      await teamRecover(["--owners", "itadmin,dev2"], {}, deps);
    } finally {
      cap.restore();
    }
    expect(cap.stdout() + cap.stderr()).toContain("Keys the forge no longer lists, left out: dev2");
    expect(Object.keys(JSON.parse(w.git_("show", `HEAD:${KEYS_REL}`)) as Record<string, string[]>)).toEqual(["itadmin"]);
    const r = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: other, tip: head(w), live: w.live });
    expect(r.outcomes.org?.kind).toBe("accepted");
  });

  test("a kept team owner's key rt cannot check on the forge refuses before anything is signed", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    w.live.setKeyListed("dev2", "unknown");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes"], {}, deps)).rejects.toMatchObject({ code: "recover-unconfirmed" });
    expect(head(w)).toBe(before);
  });

  test("a commit that lands while the recovery waits for its confirmation refuses, and nothing is signed", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const confirm = async () => {
      writeFileSync(join(w.root, "notes.txt"), "landed meanwhile\n");
      w.git_("add", "-A");
      w.git_("commit", "-q", "-m", "meanwhile");
      return true;
    };
    await expect(teamRecover(["--owners", "itadmin"], {}, { ...deps, confirm })).rejects.toMatchObject({ code: "recover-moved" });
    expect(w.git_("log", "-1", "--format=%s").trim()).toBe("meanwhile");
    expect(loadTrustRecord("acme", "main")).toBeNull();
  });

  test("--team with no value is refused, never read as this Mac's only org", async () => {
    const { w, deps } = await world();
    gone(w, "owner1", "dev1");
    const before = head(w);
    await expect(teamRecover(["--owners", "itadmin", "--yes", "--team"], {}, deps)).rejects.toMatchObject({ code: "usage" });
    expect(head(w)).toBe(before);
  });

  test("with no new owners named it says how to name them", async () => {
    const { deps } = await world();
    const cap = captureOut();
    try {
      await teamRecover([], {}, deps);
    } finally {
      cap.restore();
    }
    expect(cap.stderr()).toContain("Who are the new org owners?");
    expect(cap.stderr()).toContain("rt team recover --owners");
  });
});
