import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../lib/team/__tests__/org-world.ts";
import { chainWorld, keysEdit, rolesEdit, setTitle, type ChainWorld } from "../../lib/team/signing/__tests__/chain-world.ts";
import { walkToHead } from "../../lib/team/signing/__tests__/records.ts";
import { manifestHash } from "../../lib/team/signing/manifest.ts";
import { loadTrustRecord, readTrustRecordText, saveTrustRecord } from "../../lib/team/signing/trust-store.ts";
import { trustBranchDir } from "../../packages/rt-client/src/settings/trust-paths.ts";
import { captureOut } from "../../lib/ui/__tests__/capture-out.ts";
import { updateTeamLocal } from "../../lib/team/team-local.ts";
import { teamAdopt, type AdoptDeps } from "../team-adopt.ts";

setDefaultTimeout(180_000);
afterEach(() => cleanupOrgWorlds());

const noteEdit = (text: string) => (root: string) => writeFileSync(join(root, "notes.txt"), text);
const treeOf = (w: ChainWorld, c: string) => w.git_("rev-parse", `${c}^{tree}`).trim();
const publish = (w: ChainWorld) => w.git_("push", "-q", "-f", "origin", "HEAD:main");

function deps(w: ChainWorld, o: { picks?: string[]; confirm?: boolean; tty?: boolean } = {}): AdoptDeps & { asked: string[] } {
  const picks = [...(o.picks ?? [])];
  const asked: string[] = [];
  return {
    asked,
    probes: w.p,
    isTTY: () => o.tty ?? true,
    pick: async (question) => (asked.push(question), picks.shift() ?? null),
    confirm: async (message) => (asked.push(message), o.confirm ?? true),
    identity: () => w.identity,
    live: async () => w.live,
    now: () => new Date(0),
  };
}

/** A widgets change p1 merged with a side q1 whose push record this Mac cannot read, so the walk holds at the merge. */
async function undecidedMerge(w: ChainWorld, signer = "dev2") {
  const p1 = (await w.change({ scope: "team:widgets", edit: setTitle("p1"), signer })).commit;
  w.git_("reset", "-q", "--hard", w.conversion);
  const q1 = await w.tamper(noteEdit("q1"));
  await w.mergeOnTop({ first: p1, second: q1, tree: treeOf(w, p1) });
  for (const c of [p1, q1]) w.live.setWasTip(c, "unreadable");
  publish(w);
  await walkToHead(w);
  return { p1, q1 };
}

async function owner(w: ChainWorld, username = "owner1") {
  updateTeamLocal(w.p, "acme", { forgeUsername: username });
}

describe("rt team adopt", () => {
  test("adopt picks a side of an undecided merge, and the scope is accepted", async () => {
    const w = await chainWorld();
    await owner(w);
    const { p1 } = await undecidedMerge(w);
    expect(loadTrustRecord("acme", "main")?.outcomes["team:widgets"]?.kind).toBe("cant-bridge");
    await teamAdopt(["widgets"], {}, deps(w, { picks: [p1] }));
    const record = loadTrustRecord("acme", "main")!;
    expect(record.outcomes["team:widgets"]).toMatchObject({ kind: "accepted", link: { seq: 2 } });
    expect(record.choices).toEqual([{ scope: "team:widgets", kind: "merge", keep: p1 }]);
    expect(record.adopted).toEqual([{ scope: "team:widgets", kind: "merge", keep: p1, at: new Date(0).toISOString(), by: "owner1" }]);
  });

  test("a merge pick keeps this Mac's own unpushed links", async () => {
    const w = await chainWorld();
    await owner(w);
    const { p1 } = await undecidedMerge(w);
    const before = loadTrustRecord("acme", "main")!;
    const local = { org: { ...before.state.scopes.org!, seq: 99 } };
    saveTrustRecord({ ...before, local });
    await teamAdopt(["widgets"], {}, deps(w, { picks: [p1] }));
    expect(loadTrustRecord("acme", "main")?.local).toEqual(local);
  });

  test("a side that is not valid from what this Mac accepted is refused, and the record stays as it was", async () => {
    const w = await chainWorld();
    await owner(w);
    const { p1 } = await undecidedMerge(w, "dev3");
    const before = loadTrustRecord("acme", "main");
    await expect(teamAdopt(["widgets"], {}, deps(w, { picks: [p1] }))).rejects.toMatchObject({ code: "adopt-refused", message: expect.stringContaining("not valid from what this Mac already accepted") });
    expect(loadTrustRecord("acme", "main")).toEqual(before);
  });

  test("adopt after a stopped restore accepts the history's chain", async () => {
    const w = await chainWorld();
    await owner(w);
    await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    const theirs = (await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" })).commit;
    publish(w);
    await walkToHead(w);
    expect(loadTrustRecord("acme", "main")?.outcomes["team:widgets"]?.kind).toBe("rewound");
    const d = deps(w);
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, d);
    } finally {
      cap.restore();
    }
    expect(loadTrustRecord("acme", "main")?.outcomes["team:widgets"]).toMatchObject({ kind: "accepted", link: { seq: 2, commit: theirs } });
    expect(d.asked.at(-1)).toContain("Accept the chain in the history");
    expect(cap.stdout()).toContain("mattstack/teams/widgets/settings.team.jsonc");
  });

  test("a stopped restore previews the chain from the shared link, never a higher link that does not chain on it", async () => {
    const w = await chainWorld();
    await owner(w);
    await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    const root = await w.manifest("team:widgets", w.conversion);
    const theirs = (await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" })).commit;
    // A stray link at a higher seq whose prev is in no history, so it chains on nothing this Mac accepted.
    await w.change({ scope: "team:widgets", edit: setTitle("stray"), signer: "dev2", prev: { ...root, body: { ...root.body, seq: 6 } } });
    publish(w);
    await walkToHead(w);
    expect(loadTrustRecord("acme", "main")?.outcomes["team:widgets"]?.kind).toBe("rewound");
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, deps(w, { confirm: false })).catch(() => undefined);
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain(`seq 2 by dev2 in ${theirs.slice(0, 12)}`);
    expect(cap.stdout()).not.toContain("seq 7");
  });

  test("a stopped restore of a team re-created after the shared link previews the new team's chain, the one the walk accepts", async () => {
    const w = await chainWorld();
    await owner(w);
    await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { delete r.teams.widgets; })(root); rmSync(join(root, "mattstack/teams/widgets"), { recursive: true }); }, signer: "owner1" });
    const readded = await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.widgets = { owners: ["dev2"] }; }), signer: "owner1" });
    const reborn = (await w.change({ scope: "team:widgets", edit: setTitle("new 1"), signer: "dev2", prev: null, generation: manifestHash(readded.manifest) })).commit;
    publish(w);
    await walkToHead(w);
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, deps(w, { confirm: false })).catch(() => undefined);
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain(`seq 1 by dev2 in ${reborn.slice(0, 12)}`);
  });

  test("a chain that no longer names the caller as an org owner is refused with the way out", async () => {
    const w = await chainWorld();
    await owner(w);
    const owner2 = await w.addSigner("owner2");
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "mine"), signer: "owner1" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "org", edit: (root) => { rolesEdit((r) => { r.owners = ["owner1", "owner2"]; })(root); keysEdit((k) => { k.owner2 = [owner2.publicKey]; })(root); }, signer: "owner1" });
    await w.change({ scope: "org", edit: rolesEdit((r) => { r.owners = ["owner2"]; }), signer: "owner2" });
    publish(w);
    await walkToHead(w);
    const before = loadTrustRecord("acme", "main");
    expect(before?.outcomes.org?.kind).toBe("rewound");
    await expect(teamAdopt(["org"], {}, deps(w))).rejects.toMatchObject({ code: "adopt-refused", message: expect.stringContaining("no longer names owner1"), next: "rt team recover --owners <username>" });
    expect(loadTrustRecord("acme", "main")).toEqual(before);
  });

  test("nested merges are picked innermost first, one merge at a time, and a pick that decided nothing is shown with its reason", async () => {
    const w = await chainWorld();
    await owner(w);
    const p1 = (await w.change({ scope: "team:widgets", edit: setTitle("p1"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const q1 = await w.tamper(noteEdit("q1"));
    await w.mergeOnTop({ first: p1, second: q1, tree: treeOf(w, p1) });
    const outerP = (await w.change({ scope: "team:widgets", edit: setTitle("p2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const outerQ = await w.tamper(noteEdit("q"));
    await w.mergeOnTop({ first: outerP, second: outerQ, tree: treeOf(w, outerP) });
    for (const c of [p1, q1, outerP, outerQ]) w.live.setWasTip(c, "unreadable");
    publish(w);
    const seeded = await walkToHead(w);
    // A pick left over from earlier that names no parent of any merge here.
    saveTrustRecord({ ...seeded, choices: [{ scope: "team:widgets", kind: "merge", keep: w.conversion }] });
    const d = deps(w, { picks: [p1, outerP] });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, d);
    } finally {
      cap.restore();
    }
    const record = loadTrustRecord("acme", "main")!;
    expect(record.choices.slice(1)).toEqual([{ scope: "team:widgets", kind: "merge", keep: p1 }, { scope: "team:widgets", kind: "merge", keep: outerP }]);
    expect(record.outcomes["team:widgets"]).toMatchObject({ kind: "accepted", link: { seq: 3 } });
    expect(d.asked.filter((q) => q.startsWith("Which side")).length).toBe(2);
    expect(cap.stdout()).toContain("Picks that decided nothing");
    expect(cap.stdout()).toContain("innermost");
  });

  test("an inner pick whose own side is invalid is refused, even though an outer merge is still undecided", async () => {
    const w = await chainWorld();
    await owner(w);
    const p1 = (await w.change({ scope: "team:widgets", edit: setTitle("p1"), signer: "dev3" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const q1 = await w.tamper(noteEdit("q1"));
    await w.mergeOnTop({ first: p1, second: q1, tree: treeOf(w, p1) });
    const outerP = await w.tamper(noteEdit("p2"));
    w.git_("reset", "-q", "--hard", w.conversion);
    const outerQ = await w.tamper(noteEdit("q"));
    await w.mergeOnTop({ first: outerP, second: outerQ, tree: treeOf(w, outerP) });
    for (const c of [p1, q1, outerP, outerQ]) w.live.setWasTip(c, "unreadable");
    publish(w);
    await walkToHead(w);
    const before = loadTrustRecord("acme", "main");
    // The inner pick waits unsaved; once the outer pick lets the walk judge it, the invalid side is refused and nothing is kept.
    await expect(teamAdopt(["widgets"], {}, deps(w, { picks: [p1, outerP] }))).rejects.toMatchObject({ code: "adopt-refused" });
    expect(loadTrustRecord("acme", "main")).toEqual(before);
    // Stopping after the inner pick keeps nothing either.
    await teamAdopt(["widgets"], {}, deps(w, { picks: [p1] }));
    expect(loadTrustRecord("acme", "main")).toEqual(before);
  });

  test("an owner overturns a fork: the scope goes back to the shared link and the other side is accepted", async () => {
    const w = await chainWorld();
    await owner(w);
    const root = await w.manifest("team:widgets", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" });
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("b"), signer: "dev2", prev: root })).commit;
    publish(w);
    await walkToHead(w);
    expect(loadTrustRecord("acme", "main")?.outcomes["team:widgets"]?.kind).toBe("tampered");
    await teamAdopt(["widgets"], {}, deps(w, { picks: [b] }));
    const record = loadTrustRecord("acme", "main")!;
    expect(record.outcomes["team:widgets"]).toMatchObject({ kind: "accepted", link: { seq: 2, commit: b } });
    expect(record.choices).toContainEqual({ scope: "team:widgets", kind: "fork", keep: b });
  });

  test("a link on a merge's foreign side is never offered or accepted as a side of a fork", async () => {
    const w = await chainWorld();
    await owner(w);
    const root = await w.manifest("team:widgets", w.conversion);
    // A removed owner's link, made on a side branch from the conversion.
    const cs = (await w.change({ scope: "team:widgets", edit: setTitle("by-removed-owner"), signer: "dev2", prev: root })).commit;
    await new Promise((r) => setTimeout(r, 1100));
    w.git_("reset", "-q", "--hard", w.conversion);
    // The genuine line: owner1 removes dev2 from widgets and re-signs the team in the same commit.
    const co = (await w.changeMany({ edit: (dir) => { rolesEdit((r) => { r.teams.widgets = { owners: [] }; })(dir); keysEdit((k) => { delete k.dev2; })(dir); setTitle("by-admin")(dir); }, links: [{ scope: "org", signer: "owner1" }, { scope: "team:widgets", signer: "owner1" }] })).commit;
    publish(w);
    await walkToHead(w);
    // dev2 still pushes: a merge carrying dev2's team files with the genuine org files.
    w.git_("checkout", "-q", cs, "--", "mattstack/teams/widgets");
    w.git_("add", "-A");
    const tree = w.git_("write-tree").trim();
    w.git_("reset", "-q", "--hard", co);
    await w.mergeOnTop({ first: cs, second: co, tree });
    publish(w);
    await walkToHead(w);
    expect(loadTrustRecord("acme", "main")!.state.foreign).toContain(cs);
    const d = deps(w, { picks: [cs] });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, d).catch(() => undefined);
    } finally {
      cap.restore();
    }
    const after = loadTrustRecord("acme", "main")!;
    expect(after.outcomes["team:widgets"]?.kind === "accepted" && after.outcomes["team:widgets"].link.commit === cs).toBe(false);
    expect(after.state.foreign).toContain(cs);
    expect(cap.stdout()).not.toContain(cs.slice(0, 12));
  });

  test("a fork pick the walk does not accept through the picked link is refused, and no pick is kept", async () => {
    const w = await chainWorld();
    await owner(w);
    const root = await w.manifest("team:widgets", w.conversion);
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("b"), signer: "dev3", prev: root })).commit;
    await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2", prev: root });
    publish(w);
    await walkToHead(w);
    const before = loadTrustRecord("acme", "main");
    expect(before?.outcomes["team:widgets"]?.kind).toBe("accepted");
    await expect(teamAdopt(["widgets"], {}, deps(w, { picks: [b] }))).rejects.toMatchObject({ code: "adopt-refused" });
    expect(loadTrustRecord("acme", "main")).toEqual(before);
  });

  test("a record that changed while the owner was picking is never overwritten", async () => {
    const w = await chainWorld();
    await owner(w);
    const root = await w.manifest("team:widgets", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" });
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("b"), signer: "dev2", prev: root })).commit;
    publish(w);
    await walkToHead(w);
    const d = deps(w, { picks: [b] });
    let saved: ReturnType<typeof loadTrustRecord> = null;
    d.confirm = async () => {
      const now = loadTrustRecord("acme", "main")!;
      saved = { ...now, state: { ...now.state, foreign: [...now.state.foreign, "f".repeat(40)] } };
      saveTrustRecord(saved);
      return true;
    };
    await expect(teamAdopt(["widgets"], {}, d)).rejects.toMatchObject({ code: "adopt-changed", next: "rt team adopt widgets" });
    expect(loadTrustRecord("acme", "main")).toEqual(saved);
  });

  test("a stopped restore that also replaces the org's chain shows the org's change too before asking", async () => {
    const w = await chainWorld();
    await owner(w);
    await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "mine"), signer: "owner1" });
    await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    const org = (await w.change({ scope: "org", edit: (root) => writeFileSync(join(root, "mattstack/org/notes.md"), "theirs"), signer: "owner1" })).commit;
    await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    expect(loadTrustRecord("acme", "main")?.outcomes.org?.kind).toBe("rewound");
    const d = deps(w, { confirm: false });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, d).catch(() => undefined);
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain("also restores the org's shared files");
    expect(cap.stdout()).toContain(`seq 2 by owner1 in ${org.slice(0, 12)}`);
    expect(d.asked.at(-1)).toContain("the org's shared files");
    await teamAdopt(["widgets"], {}, deps(w));
    const record = loadTrustRecord("acme", "main")!;
    expect(record.outcomes.org).toMatchObject({ kind: "accepted", link: { commit: org } });
    expect(record.outcomes["team:widgets"]?.kind).toBe("accepted");
  });

  test("a stopped restore names a rewound team the history holds no link of, since the restore drops it too", async () => {
    const w = await chainWorld();
    await owner(w);
    const added = await w.change({ scope: "org", edit: rolesEdit((r) => { r.teams.gadgets = { owners: ["dev2"] }; }), signer: "owner1" });
    await w.change({ scope: "team:gadgets", edit: (root) => { mkdirSync(join(root, "mattstack/teams/gadgets"), { recursive: true }); writeFileSync(join(root, "mattstack/teams/gadgets/settings.team.jsonc"), '{"board.title":"gadgets"}\n'); }, signer: "dev2", prev: null, generation: manifestHash(added.manifest) });
    await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    expect(loadTrustRecord("acme", "main")?.outcomes["team:gadgets"]?.kind).toBe("rewound");
    const d = deps(w, { confirm: false });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, d).catch(() => undefined);
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain("also restores the gadgets team");
    expect(d.asked.at(-1)).toContain("the gadgets team");
  });

  test("a widgets-only stopped restore shows only widgets", async () => {
    const w = await chainWorld();
    await owner(w);
    await w.change({ scope: "team:widgets", edit: setTitle("mine"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("theirs"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    const d = deps(w, { confirm: false });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, d).catch(() => undefined);
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).not.toContain("also restores");
    expect(d.asked.at(-1)).not.toContain("org's shared files");
  });

  test("a stopped restore shows both chains past the point they share", async () => {
    const w = await chainWorld();
    await owner(w);
    await w.change({ scope: "team:widgets", edit: setTitle("mine 1"), signer: "dev2" });
    await w.change({ scope: "team:widgets", edit: setTitle("mine 2"), signer: "dev2" });
    publish(w);
    await walkToHead(w);
    w.git_("reset", "-q", "--hard", w.conversion);
    const t1 = (await w.change({ scope: "team:widgets", edit: setTitle("theirs 1"), signer: "dev2" })).commit;
    const t2 = (await w.change({ scope: "team:widgets", edit: setTitle("theirs 2"), signer: "dev2" })).commit;
    publish(w);
    await walkToHead(w);
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, deps(w));
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain("seq 3 by dev2; seq 2 by dev2");
    expect(cap.stdout()).toContain(`seq 3 by dev2 in ${t2.slice(0, 12)}; seq 2 by dev2 in ${t1.slice(0, 12)}`);
  });

  test("a pick whose served copies cannot be written leaves the record this Mac had in use", async () => {
    const w = await chainWorld();
    await owner(w);
    const root = await w.manifest("team:widgets", w.conversion);
    await w.change({ scope: "team:widgets", edit: setTitle("a"), signer: "dev2" });
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("b"), signer: "dev2", prev: root })).commit;
    publish(w);
    await walkToHead(w);
    const before = readTrustRecordText("acme", "main");
    rmSync(trustBranchDir("acme", "main"), { recursive: true, force: true });
    writeFileSync(trustBranchDir("acme", "main"), "not a folder\n");
    await expect(teamAdopt(["widgets"], {}, deps(w, { picks: [b] }))).rejects.toThrow();
    expect(readTrustRecordText("acme", "main")).toBe(before);
  });

  test("with nothing stuck, picks that decide nothing are still shown with their reason", async () => {
    const w = await chainWorld();
    await owner(w);
    publish(w);
    const seeded = await walkToHead(w);
    saveTrustRecord({ ...seeded, choices: [{ scope: "team:widgets", kind: "merge", keep: w.conversion }] });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, deps(w));
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain("Nothing is stuck");
    expect(cap.stdout()).toContain("Picks that decided nothing");
  });

  test("declining still shows the picks that decide nothing", async () => {
    const w = await chainWorld();
    await owner(w);
    const { p1 } = await undecidedMerge(w);
    const seeded = loadTrustRecord("acme", "main")!;
    saveTrustRecord({ ...seeded, choices: [{ scope: "team:widgets", kind: "merge", keep: w.conversion }] });
    const cap = captureOut();
    try {
      await teamAdopt(["widgets"], {}, deps(w, { picks: [p1], confirm: false }));
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain("Picks that decided nothing");
  });

  test("with nothing held on this Mac, picks that decide nothing are still listed", async () => {
    const w = await chainWorld();
    await owner(w);
    publish(w);
    const seeded = await walkToHead(w);
    saveTrustRecord({ ...seeded, choices: [{ scope: "team:widgets", kind: "merge", keep: w.conversion }] });
    const cap = captureOut();
    try {
      await teamAdopt([], {}, deps(w));
    } finally {
      cap.restore();
    }
    expect(cap.stdout()).toContain("is held on this Mac");
    expect(cap.stdout()).toContain("Picks that decided nothing");
  });

  test("someone who is not an org owner is refused", async () => {
    const w = await chainWorld();
    await owner(w, "dev1");
    await walkToHead(w);
    await expect(teamAdopt(["widgets"], {}, deps(w))).rejects.toMatchObject({ code: "adopt-not-owner" });
  });

  test("with no terminal it refuses before reading anything", async () => {
    const w = await chainWorld();
    await expect(teamAdopt(["widgets"], {}, deps(w, { tty: false }))).rejects.toMatchObject({ code: "adopt-needs-terminal" });
  });

  test("declining the confirmation changes nothing", async () => {
    const w = await chainWorld();
    await owner(w);
    const { p1 } = await undecidedMerge(w);
    const before = loadTrustRecord("acme", "main");
    await teamAdopt(["widgets"], {}, deps(w, { picks: [p1], confirm: false }));
    expect(loadTrustRecord("acme", "main")).toEqual(before);
  });
});
