import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { isAncestor } from "../git.ts";
import { lineFrom, type Line } from "../line.ts";
import { manifestHash, manifestPath, parseManifest } from "../manifest.ts";
import type { Access, AcceptedLink, ScopeId, TrustState } from "../types.ts";
import { chainWorld, setTitle, type ChainWorld } from "./chain-world.ts";

afterEach(() => cleanupOrgWorlds());

function stateAt(start: string, mark = start, foreign: string[] = [], scopes: TrustState["scopes"] = {}): TrustState {
  return { start, mark, foreign, scopes, anchored: {} };
}

const always = { acceptedAt: async () => true, wasTip: async (): Promise<Access> => "unknown" };

function line(l: Line): Extract<Line, { kind: "line" }> {
  if (l.kind !== "line") throw new Error(`expected a line, got ${JSON.stringify(l)}`);
  return l;
}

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
    const answers: Record<string, Access> = { [a]: "yes", [b2]: "no" };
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

  test("a parent equal to the mark counts as the tip with no push record call", async () => {
    const w = await chainWorld();
    const b = await sideChange(w, w.conversion, "b");
    const merge = await w.mergeOnTop({ first: w.conversion, second: b, tree: w.git_("rev-parse", `${b}^{tree}`).trim() });
    const asked: string[] = [];
    const l = line(await lineFrom(w.git, stateAt(w.conversion), merge, { acceptedAt: async () => true, wasTip: async (c) => { asked.push(c); return "no"; } }));
    expect(asked).toEqual([b]);
    expect(l.foreign).toEqual([b]);
    expect(l.undecided).toBeNull();
    expect(l.mergesDecided).toEqual([merge]);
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
    const l = line(await lineFrom(w.git, stateAt(anchored), c3, always));
    expect(l.walked).toEqual([anchored]);
    expect(l.walked).not.toContain(backDated);
    expect(l.walked).not.toContain(oldMerge);
    expect(l.fresh).toEqual([c3]);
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
});
