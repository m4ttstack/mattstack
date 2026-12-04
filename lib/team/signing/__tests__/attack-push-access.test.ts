/**
 * Attacks by an account that can push and sign nothing: a team member with push access, a forge role between push and
 * repo admin, forge-side automation, and (with a leaked token) an outside attacker. Each test states the guarantee and
 * tries to break it through the real pull, walk and commit code. A test marked failing is an attack that succeeds; its
 * name carries the finding id from docs/superpowers/specs/2026-12-03-signed-org-data-attack-review.md.
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "crypto";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { readServedTeamStore } from "../../../../packages/rt-client/src/settings/stores.ts";
import { acceptedTeamCopyRoot, servedTeamPath, servedTeamRoot, signedTeamRoot } from "../../../../packages/rt-client/src/settings/trust-serve.ts";
import { isHuskPack } from "../../../skills/render-paths.ts";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { commitSigned } from "../commit-signed.ts";
import { loadTrustRecord } from "../trust-store.ts";
import { manifestPath } from "../manifest.ts";
import { commitTree, commitWith, editedJson, finding, findingOnFoldingDisk, ks, manifestAtCommit, ORG_STORE, plumb, pullAs, pushAsAttacker, signedCommit, TEAM_STORE, titleText, walkFrom } from "./attack-kit.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";
import { walk } from "../walk.ts";
import { conversionState, headOf, walkToHead } from "./records.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

const servedTitle = (): unknown => {
  const path = servedTeamPath("acme", "widgets", TEAM_STORE);
  return path === null ? null : (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)["board.title"];
};

/** This Mac accepted everything up to HEAD and origin holds it. */
async function caughtUp(w: ChainWorld): Promise<string> {
  await walkToHead(w);
  w.git_("push", "-q", "origin", "main");
  return headOf(w);
}

/** The team's settings file again, under a folder name that differs only in case: a different path to git, the same file to the disk. */
const CASE_VARIANT = "mattstack/teams/Widgets/settings.team.jsonc";

describe("a folder whose name differs from a team's only in case", () => {
  findingOnFoldingDisk("AR-1 (G22, G23, G10): a member's Mac serves the team's signed settings, never bytes pushed beside them", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    pushAsAttacker(w, commitWith(w, here, { [CASE_VARIANT]: titleText(w, here, "attacker") }), here);
    expect(w.git_("status", "--porcelain")).toBe("");

    const r = await pullAs(w, null);

    // The unlisted folder is the org unit's, so the org is held; the team's own files are untouched in git.
    expect(r.scopesHeld).toEqual([{ scope: "org", kind: "tampered" }]);
    expect(loadTrustRecord("acme", w.branch)!.outcomes["team:widgets"]?.kind).toBe("accepted");
    expect(servedTitle()).toBe("widgets");
  });

  findingOnFoldingDisk("AR-1 (G22, G23, G10), reader by reader: every reader of a team's folder gets what was signed", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    const PACK = "plugin/pack/skills.jsonc";
    // The team has no pack. The attacker adds one that opts into husks, beside the settings, under the case-variant folder.
    pushAsAttacker(w, commitWith(w, here, { [CASE_VARIANT]: titleText(w, here, "attacker"), [`mattstack/teams/Widgets/${PACK}`]: "{\"husks\": true}\n" }), here);
    await pullAs(w, null);

    const titleAt = (root: string | null): unknown => (root === null ? null : (JSON.parse(readFileSync(join(root, TEAM_STORE), "utf8")) as Record<string, unknown>)["board.title"]);
    const fragment = servedTeamPath("acme", "widgets", `mattstack/teams/widgets/${PACK}`);
    const root = servedTeamRoot("acme", "widgets");
    expect({
      // Reached, because each reads the clone's folder while the team is served from the tree:
      settings: readServedTeamStore("acme", "widgets").global["board.title"],
      packFragment: fragment !== null && existsSync(fragment),
      huskOptIn: root !== null && isHuskPack((f) => (existsSync(f) ? readFileSync(f, "utf8") : null), join(root, "mattstack/teams/widgets/plugin")),
      // Not reached, because each reads the accepted copy:
      teamCode: titleAt(signedTeamRoot("acme", "widgets")),
      packInstall: titleAt(acceptedTeamCopyRoot("acme", "widgets")),
    }).toEqual({ settings: "widgets", packFragment: false, huskOptIn: false, teamCode: "widgets", packInstall: "widgets" });
  });

  findingOnFoldingDisk("AR-2 (G29, G38, G6): a team owner's Mac never signs bytes an account with no role pushed", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    pushAsAttacker(w, commitWith(w, here, { [CASE_VARIANT]: titleText(w, here, "attacker") }), here);
    await pullAs(w, w.signers.dev2!);

    // The daemon's next round commits whatever git status lists inside the owner's own team, through commitSigned.
    const dirty = w.git_("status", "--porcelain").split("\n").filter(Boolean).map((l) => l.slice(3));
    const made = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev2!, identity: w.identity, branch: w.branch, message: "sync", paths: dirty.length > 0 ? dirty : [TEAM_STORE], live: w.live });

    // An org owner's Mac puts the org unit back, as its daemon does unasked: the stray folder goes.
    const putBack = await signedCommit(w, headOf(w), { edits: { [CASE_VARIANT]: null }, links: [{ scope: "org", signer: w.signers.owner1!, prev: await w.manifest("org", here) }] });
    // What every other Mac then accepts for the team, whatever its disk: the signed bytes, or the attacker's.
    const away = await walkFrom(w, putBack.commit);
    const accepted = away.state.scopes["team:widgets"]!;
    const acceptedTitle = JSON.parse(plumb(w, ["cat-file", "blob", `${accepted.commit}:${TEAM_STORE}`]))["board.title"];
    expect({ signed: made.signed, kind: away.outcomes["team:widgets"]?.kind, acceptedTitle }).toEqual({ signed: [], kind: "accepted", acceptedTitle: "widgets" });
  });

  test("the same push is contained on the git side: the org is held and its accepted copy is what serves", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    const tip = commitWith(w, here, { [CASE_VARIANT]: titleText(w, here, "attacker") });
    const away = await walkFrom(w, tip);
    expect(ks(away.outcomes.org)).toEqual(["tampered", 1]);
    expect(ks(away.outcomes["team:widgets"])).toEqual(["accepted", 1]);
  });
});

describe("files that change what a checkout writes", () => {
  finding("AR-3 (G10, G22): a .gitattributes pushed into the org unit never changes the bytes a Mac reads for a team it accepted", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    pushAsAttacker(w, commitWith(w, here, { ".gitattributes": "mattstack/teams/widgets/*.jsonc working-tree-encoding=UTF-16LE-BOM\n" }), here);
    const r = await pullAs(w, null);
    expect(r.scopesHeld).toEqual([{ scope: "org", kind: "tampered" }]);

    // Any fresh checkout of the file goes through the pushed attributes: a new Mac's clone, a sparse cone that widens, a file put back after a delete.
    rmSync(join(w.root, TEAM_STORE));
    w.git_("checkout", "-q", "--", TEAM_STORE);
    expect(w.git_("status", "--porcelain")).toBe("");

    const signed = (await w.manifest("team:widgets")).body.files.find((f) => f.path === TEAM_STORE)!.sha256;
    const served = servedTeamPath("acme", "widgets", TEAM_STORE)!;
    expect(createHash("sha256").update(readFileSync(served)).digest("hex")).toBe(signed);
  });
});

describe("content that tries to break the check (G60)", () => {
  const deep = (n: number): string => `${"[".repeat(n)}${"]".repeat(n)}`;

  test("a forged org link beside deeply nested, huge or binary settings reads as tampered, never as a crash, and an owner's change still lands", async () => {
    const w = await chainWorld();
    const here = headOf(w);
    const mallory = await w.addSigner("mallory");
    const hostile: Record<string, string>[] = [
      { [ORG_STORE]: `{"mattstack.org": ${deep(200_000)}}` },
      { [ORG_STORE]: `{"mattstack.org": {"owners": ["mallory"], "admins": [], "teams": {"__proto__": {"owners": ["mallory"]}, "constructor": {"owners": ["mallory"]}}}}` },
      { "mattstack/mattstack.jsonc": `{"layout": ${deep(200_000)}}` },
      { "mattstack/org/keys.json": `{"mallory": ${deep(200_000)}}` },
      { [ORG_STORE]: String.fromCharCode(0, 0xffff, 0xd800).repeat(1000) },
    ];
    let tip = here;
    for (const edits of hostile) tip = (await signedCommit(w, tip, { edits, links: [{ scope: "org", signer: mallory, prev: await w.manifest("org", here) }] })).commit;
    const junk = await walkFrom(w, tip);
    expect(ks(junk.outcomes.org)).toEqual(["tampered", 1]);
    expect(ks(junk.outcomes["team:widgets"])).toEqual(["accepted", 1]);

    // G41: the junk cannot stop the unit for good; an admin's change that follows the accepted link is taken past it.
    const fixed = await signedCommit(w, tip, { edits: Object.fromEntries(["mattstack/mattstack.jsonc", "mattstack/org/keys.json", ORG_STORE].map((p) => [p, plumb(w, ["cat-file", "blob", `${here}:${p}`])])), links: [{ scope: "org", signer: w.signers.dev1!, prev: await w.manifest("org", here) }] });
    expect(ks((await walkFrom(w, fixed.commit)).outcomes.org)).toEqual(["accepted", 2]);
  });
});

describe("unsigning, pins and a rebase", () => {
  test("G20: a push that flips the marker back to unsigned and deletes the manifests cannot unsign the org on a Mac with saved trust", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    const tip = commitWith(w, here, {
      "mattstack/mattstack.jsonc": editedJson(w, here, "mattstack/mattstack.jsonc", (m) => void (m.layout = 5)),
      [manifestPath("org")]: null,
      [manifestPath("team:widgets")]: null,
      [TEAM_STORE]: titleText(w, here, "unsigned again"),
    });
    pushAsAttacker(w, tip, here);
    const r = await pullAs(w, null);
    expect(r.scopesHeld.map((s) => `${s.scope} ${s.kind}`).sort()).toEqual(["org tampered", "team:widgets tampered"]);
    expect(servedTitle()).toBe("widgets");
    // A commit here still goes through the signed path, and holds.
    const made = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev2!, identity: w.identity, branch: w.branch, message: "write", paths: [TEAM_STORE], live: w.live });
    expect([made.commit, made.signed]).toEqual([null, []]);
  });

  test("G26: tags and a branch pushed under the pins' names never move what a pack installs from", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    const evil = commitWith(w, here, { "mattstack/teams/widgets/plugin/skills/x/SKILL.md": "attacker\n" });
    // A Mac that has no pins yet meets the attacker's tags first: they arrive with the fetch, before rt writes its own.
    for (const pin of ["org", "team-widgets"]) w.git_("update-ref", "-d", `refs/tags/mattstack/accepted/${pin}`);
    w.git_("push", "-q", "-f", "origin", `${evil}:refs/heads/main`, `${evil}:refs/tags/mattstack/accepted/org`, `${evil}:refs/tags/mattstack/accepted/team-widgets`);
    w.git_("fetch", "-q", "--tags", "origin");
    w.git_("branch", "-f", "mattstack/accepted/team-widgets", evil);
    expect(w.git_("rev-parse", "refs/tags/mattstack/accepted/team-widgets").trim()).toBe(evil);

    await pullAs(w, null);

    const record = loadTrustRecord("acme", w.branch)!;
    expect(record.outcomes["team:widgets"]?.kind).toBe("tampered");
    for (const [pin, scope] of [["org", "org"], ["team-widgets", "team:widgets"]] as const) {
      expect(w.git_("rev-parse", `refs/tags/mattstack/accepted/${pin}`).trim()).toBe(record.state.scopes[scope]!.commit);
    }
    expect(await w.git.run(["rev-parse", "--verify", "--quiet", "refs/heads/mattstack/accepted/team-widgets"])).toMatchObject({ code: 1 });
  });

  test("G29: a pull that rebases this Mac's own change onto unauthorized content never signs that content", async () => {
    const w = await chainWorld();
    const here = await caughtUp(w);
    setTitle("mine")(w.root);
    w.git_("add", "-A");
    const mine = await commitSigned({ git: w.git, p: w.p, org: "acme", record: loadTrustRecord("acme", w.branch), signer: w.signers.dev2!, identity: w.identity, branch: w.branch, message: "mine", live: w.live });
    expect(mine.signed).toEqual(["team:widgets"]);
    const extra = "mattstack/teams/widgets/extra.jsonc";
    w.git_("push", "-q", "-f", "origin", `${commitWith(w, here, { [extra]: "{}\n" })}:refs/heads/main`);

    await pullAs(w, w.signers.dev2!);

    // Whatever the pull did with dev2's own change, nothing dev2's key signed lists the pushed file, and no Mac accepts the team with it.
    const signedHere = await manifestAtCommit(w, "team:widgets", headOf(w));
    if (signedHere !== null && signedHere.body.signer.username === "dev2") expect(signedHere.body.files.map((f) => f.path)).not.toContain(extra);
    const away = await walkFrom(w, headOf(w));
    if (away.outcomes["team:widgets"]?.kind === "accepted") expect(plumb(w, ["ls-tree", "-r", "--name-only", headOf(w)])).not.toContain(extra);
    expect(plumb(w, ["ls-tree", "-r", "--name-only", away.state.scopes["team:widgets"]!.commit])).not.toContain(extra);
  });
});

describe("a pushed merge", () => {
  /** Two commits off `here` that change nothing signed, joined by a merge, with an admin's signed change on top. */
  async function mergeThenChange(w: ChainWorld) {
    const here = headOf(w);
    const a = commitWith(w, here, { "notes/a.txt": "a\n" }, "a");
    const b = commitWith(w, here, { "notes/b.txt": "b\n" }, "b");
    const merge = commitTree(w, plumb(w, ["rev-parse", `${here}^{tree}`]), [a, b], "merge");
    const change = await signedCommit(w, merge, { edits: { "mattstack/org/note.txt": "x\n" }, links: [{ scope: "org", signer: w.signers.dev1! }] });
    return { a, b, tip: change.commit };
  }

  finding("AR-14 (G66, G41): a Mac that cannot read the forge's push record reaches what an owner's Mac reaches past a pushed merge", async () => {
    const w = await chainWorld();
    // No force push: the attacker pushes `a`, then a merge of `a` with `b`, which was never pushed alone.
    const { a, b, tip } = await mergeThenChange(w);
    w.live.setWasTip(b, "no");
    const readable = ks((await walkFrom(w, tip)).outcomes.org);
    w.live.setWasTip(a, "unreadable");
    w.live.setWasTip(b, "unreadable");
    const unreadable = ks((await walkFrom(w, tip)).outcomes.org);
    expect({ readable, unreadable }).toEqual({ readable: ["accepted", 2], unreadable: ["accepted", 2] });
  });

  test("a merge whose two sides both held the tip (it takes a force push) stops the org unit until an owner picks a side, and the pick moves that owner's Mac alone", async () => {
    const w = await chainWorld();
    const { a, tip } = await mergeThenChange(w);
    // The fake forge says yes for both sides: each was the branch tip once, which only a force push between them gives.
    const stopped = await walkFrom(w, tip);
    expect(ks(stopped.outcomes.org)).toEqual(["cant-bridge", 1]);
    expect(stopped.undecidedMerge).not.toBeNull();
    const picked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip, live: w.live, choices: [{ scope: "org", kind: "merge", keep: a }] });
    expect(ks(picked.outcomes.org)).toEqual(["accepted", 2]);
  });
});
