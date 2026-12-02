import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { isAncestor } from "../git.ts";
import { lineFrom, type Line } from "../line.ts";
import { manifestHash, manifestPath, parseManifest } from "../manifest.ts";
import type { Access, AcceptedLink, ScopeId, TrustState } from "../types.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

// Every test here runs walks over real git and ssh-keygen; a loaded Mac or CI runner takes them past bun's 5 s default.
setDefaultTimeout(30_000);

function stateAt(start: string, mark = start, foreign: string[] = [], scopes: TrustState["scopes"] = {}): TrustState {
  return { start, mark, foreign, scopes, anchored: {} };
}

const always = { acceptedAt: async () => true, wasTip: async (): Promise<Access> => "unknown" };

function line(l: Line): Extract<Line, { kind: "line" }> {
  if (l.kind !== "line") throw new Error(`expected a line, got ${JSON.stringify(l)}`);
  return l;
}

const treeOf = (w: ChainWorld, c: string) => w.git_("rev-parse", `${c}^{tree}`).trim();
const noteEdit = (text: string) => (root: string) => writeFileSync(join(root, "notes.txt"), text);

async function link(w: ChainWorld, scope: ScopeId, commit: string): Promise<AcceptedLink> {
  const m = await w.manifest(scope, commit);
  return { manifestHash: manifestHash(m), seq: m.body.seq, commit };
}

/** True when the commit's tree holds every accepted manifest, compared by manifest hash. */
function holdsAll(w: ChainWorld, scopes: TrustState["scopes"]) {
  return async (commit: string) => {
    for (const [scope, accepted] of Object.entries(scopes) as [ScopeId, AcceptedLink][]) {
      const r = await w.git.run(["cat-file", "blob", `${commit}:${manifestPath(scope)}`]);
      const m = r.code === 0 ? parseManifest(r.stdout) : null;
      if (m === null || manifestHash(m) !== accepted.manifestHash) return false;
    }
    return true;
  };
}

/** A branch from `from` with one team change, returning its commit; the clone's branch is left on it. */
async function sideChange(w: ChainWorld, from: string, title: string): Promise<string> {
  w.git_("reset", "-q", "--hard", from);
  return (await w.change({ scope: "team:widgets", edit: setTitle(title), signer: "dev2" })).commit;
}

describe("normal case", () => {
  test("linear history: everything after the mark is fresh", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
    const c2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const l = line(await lineFrom(w.git, stateAt(w.conversion), c2, always));
    expect(l).toEqual({ kind: "line", walked: [w.conversion], fresh: [c1, c2], foreign: [], mergesDecided: [], undecided: null, nextMark: c2, start: w.conversion });
  });

  test("a tip equal to the mark has nothing fresh", async () => {
    const w = await chainWorld();
    const l = line(await lineFrom(w.git, stateAt(w.conversion), w.conversion, always));
    expect(l.fresh).toEqual([]);
    expect(l.nextMark).toBe(w.conversion);
  });

  test("a merge's foreign side never counts, even as the first parent", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
    const c2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b = (await w.change({ scope: "team:widgets", edit: setTitle("back-dated"), signer: "dev2" })).commit;
    const merge = await w.mergeOnTop({ first: b, second: c2, tree: w.git_("rev-parse", `${c2}^{tree}`).trim() });
    const l = line(await lineFrom(w.git, stateAt(w.conversion, c1), merge, always));
    expect(l.fresh).toEqual([c2, merge]);
    expect(l.fresh).not.toContain(b);
    expect(l.foreign).toEqual([b]);
    expect(l.mergesDecided).toEqual([merge]);
    expect(l.undecided).toBeNull();
    expect(l.nextMark).toBe(merge);
  });

  test("a foreign side's whole branch is foreign, not only its tip", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
    w.git_("reset", "-q", "--hard", w.conversion);
    const b1 = await w.tamper(noteEdit("b1"));
    const b2 = await w.tamper(noteEdit("b2"));
    const merge = await w.mergeOnTop({ first: b2, second: c1, tree: w.git_("rev-parse", `${c1}^{tree}`).trim() });
    const l = line(await lineFrom(w.git, stateAt(w.conversion, c1), merge, always));
    expect([...l.foreign].sort()).toEqual([b1, b2].sort());
    expect(l.fresh).toEqual([merge]);
  });

  test("two sibling parents after the mark with an unreadable push record: undecided, fresh cut at the split, mark held before it", async () => {
    const w = await chainWorld();
    const split = (await w.change({ scope: "org", edit: noteEdit("base"), signer: "dev1" })).commit;
    const a = await sideChange(w, split, "a");
    const b = await sideChange(w, split, "b");
    const merge = await w.mergeOnTop({ first: a, second: b, tree: w.git_("rev-parse", `${a}^{tree}`).trim() });
    const after = await w.tamper(noteEdit("after"));
    const asked: string[] = [];
    const l = line(await lineFrom(w.git, stateAt(w.conversion), after, { acceptedAt: async () => true, wasTip: async (c, since) => { asked.push(`${c} ${since}`); return "unreadable"; } }));
    expect(l.undecided).toEqual({ merge, split });
    expect(l.nextMark).toBe(split);
    expect(l.fresh).toEqual([split]);
    for (const c of l.fresh) expect(await isAncestor(w.git, c, split)).toBe(true);
    expect(l.fresh).not.toContain(after);
    expect(asked.sort()).toEqual([`${a} ${split}`, `${b} ${split}`].sort());
  });

  test("two sibling parents that were both the tip are undecided too", async () => {
    const w = await chainWorld();
    const a = await sideChange(w, w.conversion, "a");
    const b = await sideChange(w, w.conversion, "b");
    const merge = await w.mergeOnTop({ first: a, second: b, tree: w.git_("rev-parse", `${a}^{tree}`).trim() });
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async () => "yes" }));
    expect(l.undecided).toEqual({ merge, split: w.conversion });
    expect(l.nextMark).toBe(w.conversion);
    expect(l.fresh).toEqual([]);
  });

  test("two sibling parents where the push record shows only one was ever the tip: the other is foreign", async () => {
    const w = await chainWorld();
    const a = await sideChange(w, w.conversion, "a");
    w.git_("reset", "-q", "--hard", w.conversion);
    const b1 = await w.tamper(noteEdit("b1"));
    const b2 = await w.tamper(noteEdit("b2"));
    const merge = await w.mergeOnTop({ first: b2, second: a, tree: w.git_("rev-parse", `${a}^{tree}`).trim() });
    const answers: Record<string, Access> = { [a]: "yes", [b2]: "no", [b1]: "no" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (c) => answers[c] ?? "unknown" }));
    expect(l.undecided).toBeNull();
    expect([...l.foreign].sort()).toEqual([b1, b2].sort());
    expect(l.fresh).toEqual([a, merge]);
    expect(l.mergesDecided).toEqual([merge]);
    expect(l.nextMark).toBe(merge);
  });

  test("two sibling parents neither of which was ever the tip: both foreign, merge decided", async () => {
    const w = await chainWorld();
    const a = await sideChange(w, w.conversion, "a");
    const b = await sideChange(w, w.conversion, "b");
    const merge = await w.mergeOnTop({ first: a, second: b, tree: w.git_("rev-parse", `${a}^{tree}`).trim() });
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async () => "no" }));
    expect(l.undecided).toBeNull();
    expect([...l.foreign].sort()).toEqual([a, b].sort());
    expect(l.fresh).toEqual([merge]);
    expect(l.mergesDecided).toEqual([merge]);
  });

  test("a merge whose other parent descends from the mark has no split: no push record call, nothing foreign", async () => {
    const w = await chainWorld();
    const b = await sideChange(w, w.conversion, "b");
    const merge = await w.mergeOnTop({ first: w.conversion, second: b, tree: treeOf(w, b) });
    const asked: string[] = [];
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (c) => { asked.push(c); return "no"; } }));
    expect(asked).toEqual([]);
    expect(l.foreign).toEqual([]);
    expect(l.fresh).toEqual([b, merge]);
    expect(l.undecided).toBeNull();
    expect(l.mergesDecided).toEqual([merge]);
  });

  test("a split that is a back-dated foreign commit never becomes the mark", async () => {
    const w = await chainWorld();
    const s1 = await w.tamper(noteEdit("s1"));
    const k = await w.tamper(noteEdit("k"));
    const a1 = await sideChange(w, k, "a1");
    const b1 = await sideChange(w, k, "b1");
    w.git_("reset", "-q", "--hard", s1);
    const f = await w.tamper(noteEdit("back-dated"));
    const p = await w.mergeOnTop({ first: a1, second: f, tree: treeOf(w, a1) });
    const q = await w.mergeOnTop({ first: b1, second: f, tree: treeOf(w, b1) });
    const m2 = await w.mergeOnTop({ first: p, second: q, tree: treeOf(w, a1) });
    const unreadable = { acceptedAt: async () => true, wasTip: async (): Promise<Access> => "unreadable" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion, k), m2, unreadable));
    expect(l.undecided).toEqual({ merge: m2, split: k });
    expect(l.nextMark).toBe(k);
    expect(l.fresh).toEqual([]);
    const again = line(await lineFrom(w.git, stateAt(w.conversion, l.nextMark, l.foreign), m2, unreadable));
    expect(again.walked).toContain(k);
    expect(again.walked).not.toContain(f);
  });

  test("a verdict the push record gave is kept when a later merge is undecided", async () => {
    const w = await chainWorld();
    const a1 = await sideChange(w, w.conversion, "real");
    const b1 = await sideChange(w, w.conversion, "forged");
    const d = await w.mergeOnTop({ first: a1, second: b1, tree: treeOf(w, a1) });
    w.git_("reset", "-q", "--hard", b1);
    const c = await w.tamper(noteEdit("c"));
    const m2 = await w.mergeOnTop({ first: d, second: c, tree: treeOf(w, a1) });
    const answers: Record<string, Access> = { [a1]: "yes", [b1]: "no" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion), m2, { acceptedAt: async () => true, wasTip: async (x) => answers[x] ?? "unreadable" }));
    expect(l.undecided?.merge).toBe(m2);
    expect(l.nextMark).not.toBe(b1);
    expect(l.nextMark).toBe(w.conversion);
    expect(l.fresh).not.toContain(b1);
  });

  test("a split on a side a later merge would rule foreign never becomes the mark", async () => {
    const w = await chainWorld();
    const a1 = await sideChange(w, w.conversion, "real");
    const b1 = await sideChange(w, w.conversion, "forged");
    const x = await w.tamper(noteEdit("x"));
    w.git_("reset", "-q", "--hard", b1);
    const c = await w.tamper(noteEdit("c"));
    const m2 = await w.mergeOnTop({ first: x, second: c, tree: treeOf(w, x) });
    const tip = await w.mergeOnTop({ first: a1, second: m2, tree: treeOf(w, a1) });
    for (const answer of [async (): Promise<Access> => "unreadable", async (commit: string): Promise<Access> => (commit === a1 ? "yes" : "unreadable")]) {
      const checks = { acceptedAt: async () => true, wasTip: answer };
      const l = line(await lineFrom(w.git, stateAt(w.conversion), tip, checks));
      expect(l.nextMark).toBe(w.conversion);
      expect(l.fresh).not.toContain(b1);
      const again = line(await lineFrom(w.git, stateAt(w.conversion, l.nextMark, l.foreign), tip, checks));
      expect(again.walked).not.toContain(b1);
    }
  });

  test("a decided criss-cross merge keeps the shared commits before the fork", async () => {
    const w = await chainWorld();
    const s1 = await w.tamper(noteEdit("s1"));
    const k = await w.tamper(noteEdit("k"));
    const z = await w.tamper(noteEdit("z"));
    const a1 = await sideChange(w, z, "a1");
    const b1 = await sideChange(w, z, "b1");
    w.git_("reset", "-q", "--hard", s1);
    const f = await w.tamper(noteEdit("back-dated"));
    const p = await w.mergeOnTop({ first: a1, second: f, tree: treeOf(w, a1) });
    const q = await w.mergeOnTop({ first: b1, second: f, tree: treeOf(w, b1) });
    const m2 = await w.mergeOnTop({ first: p, second: q, tree: treeOf(w, a1) });
    const l = line(await lineFrom(w.git, stateAt(w.conversion, k), m2, { acceptedAt: async () => true, wasTip: async () => "no" }));
    expect(l.undecided).toBeNull();
    expect(l.foreign).toContain(f);
    expect(l.foreign).not.toContain(z);
    expect(l.fresh).toEqual([z, m2]);
  });

  test("a commit that was once the tip counts even when the side's newest commit never was", async () => {
    const w = await chainWorld();
    const a1 = await sideChange(w, w.conversion, "real demotion");
    const a2 = await w.tamper(noteEdit("a2"));
    w.git_("reset", "-q", "--hard", w.conversion);
    const y = await w.tamper(noteEdit("y"));
    const e = await w.mergeOnTop({ first: a2, second: y, tree: treeOf(w, a2) });
    const b1 = await w.tamper(noteEdit("after"));
    const answers: Record<string, Access> = { [a1]: "yes", [a2]: "no", [y]: "no" };
    const asked: string[] = [];
    const l = line(await lineFrom(w.git, stateAt(w.conversion), b1, { acceptedAt: async () => true, wasTip: async (c) => { asked.push(c); return answers[c] ?? "unknown"; } }));
    expect(l.undecided).toBeNull();
    expect([...l.foreign].sort()).toEqual([a2, y].sort());
    expect(l.fresh).toEqual([a1, e, b1]);
    expect(asked).toContain(a1);
  });

  test("two sides that each held the tip hold the merge, whether the tip is a parent or under one", async () => {
    const w = await chainWorld();
    const a1 = await sideChange(w, w.conversion, "real");
    const a2 = await w.tamper(noteEdit("a2"));
    const y1 = await sideChange(w, w.conversion, "force-pushed");
    const y2 = await w.tamper(noteEdit("y2"));
    const asParent = await w.mergeOnTop({ first: a2, second: y1, tree: treeOf(w, a2) });
    const answers: Record<string, Access> = { [a1]: "yes", [a2]: "no", [y1]: "yes", [y2]: "no" };
    const checks = { acceptedAt: async () => true, wasTip: async (c: string) => answers[c] ?? "unknown" };
    const l1 = line(await lineFrom(w.git, stateAt(w.conversion), asParent, checks));
    expect(l1.undecided).toEqual({ merge: asParent, split: w.conversion });
    expect(l1.fresh).toEqual([]);
    const underParent = await w.mergeOnTop({ first: a2, second: y2, tree: treeOf(w, a2) });
    const l2 = line(await lineFrom(w.git, stateAt(w.conversion), underParent, checks));
    expect(l2.undecided).toEqual({ merge: underParent, split: w.conversion });
    expect(l2.fresh).toEqual([]);
  });

  test("a side commit whose push record cannot be read holds the merge", async () => {
    const w = await chainWorld();
    const a1 = await sideChange(w, w.conversion, "a1");
    const a2 = await w.tamper(noteEdit("a2"));
    w.git_("reset", "-q", "--hard", w.conversion);
    const y = await w.tamper(noteEdit("y"));
    const e = await w.mergeOnTop({ first: a2, second: y, tree: treeOf(w, a2) });
    const answers: Record<string, Access> = { [a1]: "unreadable", [a2]: "no", [y]: "no" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion), e, { acceptedAt: async () => true, wasTip: async (c) => answers[c] ?? "unknown" }));
    expect(l.undecided).toEqual({ merge: e, split: w.conversion });
    expect(l.fresh).toEqual([]);
  });

  test("a decided merge whose only base is already foreign keeps the legitimate commits beneath it", async () => {
    const w = await chainWorld();
    const s0 = await w.tamper(noteEdit("s"));
    const a1 = await sideChange(w, s0, "a1");
    const b1 = await sideChange(w, s0, "b1");
    const d = await w.mergeOnTop({ first: a1, second: b1, tree: treeOf(w, a1) });
    w.git_("reset", "-q", "--hard", b1);
    const x = await w.tamper(noteEdit("x"));
    w.git_("reset", "-q", "--hard", b1);
    const c = await w.tamper(noteEdit("c"));
    const l2 = await w.mergeOnTop({ first: x, second: c, tree: treeOf(w, x) });
    const t = await w.mergeOnTop({ first: d, second: l2, tree: treeOf(w, a1) });
    const answers: Record<string, Access> = { [a1]: "yes", [b1]: "no", [x]: "no", [c]: "no", [d]: "yes", [l2]: "no" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion), t, { acceptedAt: async () => true, wasTip: async (q) => answers[q] ?? "unknown" }));
    expect(l.undecided).toBeNull();
    expect(l.foreign).not.toContain(s0);
    expect([...l.foreign].sort()).toEqual([b1, x, c, l2].sort());
    expect(l.fresh).toEqual([s0, a1, d, t]);
  });

  test("unknown answers hold a sibling merge just as unreadable ones do", async () => {
    const w = await chainWorld();
    const a = await sideChange(w, w.conversion, "a");
    const b = await sideChange(w, w.conversion, "b");
    const merge = await w.mergeOnTop({ first: a, second: b, tree: treeOf(w, a) });
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (c) => (c === a ? "yes" : "unknown") }));
    expect(l.undecided).toEqual({ merge, split: w.conversion });
  });

  test("an octopus merge: the off-line parent and the parent that was never the tip are foreign", async () => {
    const w = await chainWorld();
    const seed = w.git_("rev-parse", `${w.conversion}^`).trim();
    const a = await sideChange(w, w.conversion, "a");
    const b = await sideChange(w, w.conversion, "b");
    w.git_("reset", "-q", "--hard", seed);
    const off = await w.tamper(noteEdit("off"));
    const merge = w.git_("commit-tree", treeOf(w, a), "-p", off, "-p", a, "-p", b, "-m", "octopus").trim();
    const answers: Record<string, Access> = { [a]: "yes", [b]: "no" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (c) => answers[c] ?? "unknown" }));
    expect([...l.foreign].sort()).toEqual([b, off].sort());
    expect(l.fresh).toEqual([a, merge]);
    expect(l.mergesDecided).toEqual([merge]);
  });

  test("one historical tip that two sides of a three-parent merge share counts once", async () => {
    const w = await chainWorld();
    const x = await sideChange(w, w.conversion, "x");
    const a = await sideChange(w, x, "a");
    const b = await sideChange(w, x, "b");
    const c = await sideChange(w, w.conversion, "c");
    const merge = w.git_("commit-tree", treeOf(w, a), "-p", a, "-p", b, "-p", c, "-m", "octopus").trim();
    const answers: Record<string, Access> = { [x]: "yes", [a]: "no", [b]: "no", [c]: "no" };
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (q) => answers[q] ?? "unknown" }));
    expect(l.undecided).toBeNull();
    expect(l.fresh).toEqual([x, merge]);
    expect([...l.foreign].sort()).toEqual([a, b, c].sort());
  });

  test("a merge is classified the same whatever the order of its parents", async () => {
    const w = await chainWorld();
    const x = await sideChange(w, w.conversion, "x");
    const a = await sideChange(w, x, "a");
    const y = await sideChange(w, x, "y");
    const b = await sideChange(w, y, "b");
    const c = await sideChange(w, w.conversion, "c");
    const answers: Record<string, Access> = { [x]: "yes", [y]: "yes", [a]: "no", [b]: "no", [c]: "no" };
    const results = [];
    for (const order of [[a, b, c], [b, a, c], [c, b, a]]) {
      const merge = w.git_("commit-tree", treeOf(w, b), ...order.flatMap((p) => ["-p", p]), "-m", "octopus").trim();
      const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (q) => answers[q] ?? "unknown" }));
      results.push({ undecided: l.undecided !== null, fresh: l.fresh.filter((q) => q !== merge).sort(), foreign: [...l.foreign].sort() });
    }
    expect(results[1]).toEqual(results[0]!);
    expect(results[2]).toEqual(results[0]!);
    expect(results[0]).toEqual({ undecided: false, fresh: [x, y].sort(), foreign: [a, b, c].sort() });
  });

  test("an unknown answer under a newer tip reads the same whatever the order of the merge's parents", async () => {
    const w = await chainWorld();
    const x = await sideChange(w, w.conversion, "x");
    const a = await sideChange(w, x, "a");
    const y = await sideChange(w, x, "y");
    const b = await sideChange(w, y, "b");
    const c = await sideChange(w, w.conversion, "c");
    const answers: Record<string, Access> = { [x]: "unknown", [y]: "yes", [a]: "no", [b]: "no", [c]: "no" };
    const results = [];
    for (const order of [[a, b, c], [b, a, c]]) {
      const merge = w.git_("commit-tree", treeOf(w, b), ...order.flatMap((p) => ["-p", p]), "-m", "octopus").trim();
      const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (q) => answers[q] ?? "unknown" }));
      results.push({ undecided: l.undecided !== null, fresh: l.fresh.filter((q) => q !== merge).sort(), foreign: [...l.foreign].sort() });
    }
    expect(results[1]).toEqual(results[0]!);
    expect(results[0]).toEqual({ undecided: false, fresh: [x, y].sort(), foreign: [a, b, c].sort() });
  });

  test("history two sides share under the kept tip is not foreign, though a losing side also reaches it", async () => {
    const w = await chainWorld();
    const shared = await sideChange(w, w.conversion, "s");
    const a = await sideChange(w, shared, "a");
    const t = await sideChange(w, shared, "t");
    const b = await sideChange(w, t, "b");
    const c = await sideChange(w, w.conversion, "c");
    const answers: Record<string, Access> = { [t]: "yes", [a]: "no", [b]: "no", [c]: "no" };
    const merge = w.git_("commit-tree", treeOf(w, b), "-p", a, "-p", b, "-p", c, "-m", "octopus").trim();
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (q) => answers[q] ?? "unknown" }));
    expect(l.fresh).toContain(shared);
    expect(l.foreign).not.toContain(shared);
    expect([...l.foreign].sort()).toEqual([a, b, c].sort());
  });

  test("a foreign parent already brought in by an earlier merge adds nothing new, but its merge is still listed", async () => {
    const w = await chainWorld();
    const seed = w.git_("rev-parse", `${w.conversion}^`).trim();
    const c1 = await w.tamper(noteEdit("c1"));
    w.git_("reset", "-q", "--hard", seed);
    const f = await w.tamper(noteEdit("f"));
    const m1 = await w.mergeOnTop({ first: c1, second: f, tree: treeOf(w, c1) });
    const c2 = await w.tamper(noteEdit("c2"));
    const m2 = await w.mergeOnTop({ first: c2, second: f, tree: treeOf(w, c2) });
    const l = line(await lineFrom(w.git, stateAt(w.conversion), m2, always));
    expect(l.foreign).toEqual([f]);
    expect(l.mergesDecided).toEqual([m1, m2]);
    expect(l.fresh).toEqual([c1, m1, c2, m2]);
  });

  test("a merge decided before an undecided one on another branch is dropped with the cut", async () => {
    const w = await chainWorld();
    const split = w.conversion;
    w.git_("reset", "-q", "--hard", split);
    const x = await w.tamper(noteEdit("x"));
    const a = await sideChange(w, split, "a");
    const decided = await w.mergeOnTop({ first: x, second: a, tree: w.git_("rev-parse", `${a}^{tree}`).trim() });
    const b = await sideChange(w, split, "b");
    const undecided = await w.mergeOnTop({ first: decided, second: b, tree: w.git_("rev-parse", `${b}^{tree}`).trim() });
    const answers: Record<string, Access> = { [x]: "no", [a]: "yes" };
    const l = line(await lineFrom(w.git, stateAt(split), undecided, { acceptedAt: async () => true, wasTip: async (c) => answers[c] ?? "unreadable" }));
    expect(l.undecided).toEqual({ merge: undecided, split });
    expect(l.mergesDecided).toEqual([]);
    expect(l.foreign).toEqual([]);
    expect(l.fresh).toEqual([]);
  });
});

describe("walked history", () => {
  test("walked history excludes recorded foreign commits", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: noteEdit("1"), signer: "dev1" })).commit;
    const a = await sideChange(w, c1, "a");
    const b = await sideChange(w, c1, "b");
    const merge = await w.mergeOnTop({ first: a, second: b, tree: w.git_("rev-parse", `${a}^{tree}`).trim() });
    const l = line(await lineFrom(w.git, stateAt(w.conversion, merge, [b]), merge, always));
    expect(l.walked).toEqual([w.conversion, c1, a, merge]);
    expect(l.walked).not.toContain(b);
  });

  test("walked history never reaches before start, even through an old merge's foreign side", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "org", edit: noteEdit("1"), signer: "dev1" })).commit;
    const seed = w.git_("rev-parse", `${w.conversion}^`).trim();
    w.git_("reset", "-q", "--hard", seed);
    const backDated = await w.tamper(noteEdit("back-dated"));
    const oldMerge = await w.mergeOnTop({ first: backDated, second: c1, tree: w.git_("rev-parse", `${c1}^{tree}`).trim() });
    const anchored = await w.tamper(noteEdit("anchor"));
    const c3 = await w.tamper(noteEdit("3"));
    const c4 = await w.tamper(noteEdit("4"));
    const l = line(await lineFrom(w.git, stateAt(anchored, c3), c4, always));
    expect(l.walked).toEqual([anchored, c3]);
    expect(l.walked).not.toContain(backDated);
    expect(l.walked).not.toContain(oldMerge);
    expect(l.fresh).toEqual([c4]);
  });
});

describe("rewrites", () => {
  test("a rewrite relocates the mark to the first commit holding every accepted manifest", async () => {
    const w = await chainWorld();
    const o11 = (await w.change({ scope: "org", edit: noteEdit("11"), signer: "dev1" })).commit;
    const o12 = (await w.change({ scope: "org", edit: noteEdit("12"), signer: "dev1" })).commit;
    const scopes = { org: await link(w, "org", o12), "team:widgets": await link(w, "team:widgets", w.conversion) };
    const slipped = await sideChange(w, o11, "slipped");
    const [, , slippedRe, reCommittedO12] = await w.rewrite([w.conversion, o11, slipped, o12]);
    const l = line(await lineFrom(w.git, stateAt(w.conversion, o12, [], scopes), reCommittedO12!, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip }));
    expect(l.walked).toEqual([reCommittedO12!]);
    expect(l.start).toBe(reCommittedO12!);
    expect([...l.walked, ...l.fresh]).not.toContain(slippedRe!);
    expect(l.fresh).toEqual([]);
    expect(l.nextMark).toBe(reCommittedO12!);
  });

  test("after a rewrite the merge rules still apply from the relocated mark", async () => {
    const w = await chainWorld();
    const o12 = (await w.change({ scope: "org", edit: noteEdit("12"), signer: "dev1" })).commit;
    const scopes = { org: await link(w, "org", o12) };
    const [convRe, o12Re] = await w.rewrite([w.conversion, o12]);
    const c13 = await w.tamper(noteEdit("13"));
    w.git_("reset", "-q", "--hard", convRe!);
    const backDated = await w.tamper(noteEdit("back-dated"));
    const merge = await w.mergeOnTop({ first: backDated, second: c13, tree: w.git_("rev-parse", `${c13}^{tree}`).trim() });
    const l = line(await lineFrom(w.git, stateAt(w.conversion, o12, [], scopes), merge, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip }));
    expect(l.walked).toEqual([o12Re!]);
    expect(l.foreign).toEqual([backDated]);
    expect(l.fresh).toEqual([c13, merge]);
    expect(l.mergesDecided).toEqual([merge]);
  });

  test("a rewrite that drops an accepted manifest everywhere is rewound", async () => {
    const w = await chainWorld();
    const t2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const scopes = { org: await link(w, "org", w.conversion), "team:widgets": await link(w, "team:widgets", t2) };
    const [convRe] = await w.rewrite([w.conversion]);
    const l = await lineFrom(w.git, stateAt(w.conversion, t2, [], scopes), convRe!, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip });
    expect(l).toEqual({ kind: "rewound", missing: ["team:widgets"] });
  });

  test("a rewrite where every manifest survives but no single commit holds them all is rewound for every accepted scope", async () => {
    const w = await chainWorld();
    const t2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const o2 = (await w.change({ scope: "org", edit: noteEdit("2"), signer: "dev1" })).commit;
    const scopes = { org: await link(w, "org", o2), "team:widgets": await link(w, "team:widgets", t2) };
    const seed = w.git_("rev-parse", `${w.conversion}^`).trim();
    const teamOnly = w.git_("commit-tree", w.git_("rev-parse", `${t2}^{tree}`).trim(), "-p", seed, "-m", "team link, old org").trim();
    w.git_("reset", "-q", "--hard", teamOnly);
    w.git_("checkout", o2, "--", manifestPath("org"));
    w.git_("checkout", w.conversion, "--", manifestPath("team:widgets"));
    w.git_("commit", "-q", "-am", "org link, old team");
    const tip = w.git_("rev-parse", "HEAD").trim();
    const l = await lineFrom(w.git, stateAt(w.conversion, o2, [], scopes), tip, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip });
    expect(l).toEqual({ kind: "rewound", missing: ["org", "team:widgets"] });
  });

  test("a mark this clone does not have takes the rewrite path", async () => {
    const w = await chainWorld();
    const scopes = { org: await link(w, "org", w.conversion) };
    const l = line(await lineFrom(w.git, stateAt(w.conversion, "f".repeat(40), [], scopes), w.conversion, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip }));
    expect(l.walked).toEqual([w.conversion]);
  });

  test("a git failure while checking the mark throws instead of relocating", async () => {
    const w = await chainWorld();
    const flaky = { run: async (args: string[]) => (args[0] === "rev-parse" || args[0] === "cat-file" ? { code: -1, stdout: "" } : w.git.run(args)), bytes: w.git.bytes };
    await expect(lineFrom(flaky, stateAt(w.conversion), w.conversion, always)).rejects.toThrow();
  });

  test("a tip behind the mark is a rewrite, not a walk", async () => {
    const w = await chainWorld();
    const c1 = (await w.change({ scope: "team:widgets", edit: setTitle("1"), signer: "dev2" })).commit;
    const c2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const scopes = { "team:widgets": await link(w, "team:widgets", c2) };
    const l = await lineFrom(w.git, stateAt(w.conversion, c2, [], scopes), c1, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip });
    expect(l).toEqual({ kind: "rewound", missing: ["team:widgets"] });
  });

  test("a manifest that survives only on a merged side branch is not missing", async () => {
    const w = await chainWorld();
    const t2 = await sideChange(w, w.conversion, "2");
    w.git_("reset", "-q", "--hard", w.conversion);
    const x = await w.tamper(noteEdit("x"));
    await w.mergeOnTop({ first: x, second: t2, tree: treeOf(w, x) });
    const o2 = (await w.change({ scope: "org", edit: noteEdit("o2"), signer: "dev1" })).commit;
    const scopes = { org: await link(w, "org", o2), "team:widgets": await link(w, "team:widgets", t2) };
    const l = await lineFrom(w.git, stateAt(w.conversion, "f".repeat(40), [], scopes), o2, { acceptedAt: holdsAll(w, scopes), wasTip: always.wasTip });
    expect(l).toEqual({ kind: "rewound", missing: ["org", "team:widgets"] });
  });

  test("the rewrite search only asks about commits that change a manifest, or merges", async () => {
    const w = await chainWorld();
    const notes = await w.tamper(noteEdit("n1"));
    const t2 = (await w.change({ scope: "team:widgets", edit: setTitle("2"), signer: "dev2" })).commit;
    const scopes = { "team:widgets": await link(w, "team:widgets", t2) };
    const asked: string[] = [];
    const check = holdsAll(w, scopes);
    const l = line(await lineFrom(w.git, stateAt(w.conversion, "f".repeat(40), [], scopes), t2, { acceptedAt: async (c) => { asked.push(c); return check(c); }, wasTip: always.wasTip }));
    expect(l.walked).toEqual([t2]);
    expect(asked).not.toContain(notes);
  });
});
