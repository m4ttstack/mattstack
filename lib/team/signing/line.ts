import { ancestryPath, blobs, isAncestor, revList, type Git } from "./git.ts";
import { manifestHash, manifestPath, parseManifest } from "./manifest.ts";
import type { Access, ScopeId, TrustState } from "./types.ts";

export type { AcceptedLink, TrustState } from "./types.ts";

export type Line =
  | { kind: "line"; walked: string[]; fresh: string[]; foreign: string[]; mergesDecided: string[]; undecided: { merge: string; split: string } | null; nextMark: string; start: string }
  | { kind: "rewound"; missing: ScopeId[] };

export type LineChecks = {
  /** Whether the commit's tree holds every accepted manifest, byte-equal. */
  acceptedAt: (commit: string) => Promise<boolean>;
  wasTip: (commit: string, since: string) => Promise<Access>;
};

type Fresh = Omit<Extract<Line, { kind: "line" }>, "kind" | "walked" | "start">;

async function commitExists(git: Git, sha: string): Promise<boolean> {
  return (await git.run(["cat-file", "-e", `${sha}^{commit}`])).code === 0;
}

async function octopusBase(git: Git, commits: string[]): Promise<string> {
  const r = await git.run(["merge-base", "--octopus", ...commits]);
  if (r.code !== 0) throw new Error(`git merge-base --octopus failed (exit ${r.code})`);
  return r.stdout.trim();
}

/** Commits reachable from `from` but from none of `not`. */
async function sideCommits(git: Git, from: string[], not: string[]): Promise<string[]> {
  return (await revList(git, [...from, "--not", ...not])).map((r) => r.sha);
}

/**
 * Which commits after `mark` count. A merge parent that does not descend from the mark is foreign. A merge with two or more
 * parents descending from the mark asks the push record; a parent equal to the mark was a tip by definition.
 */
async function freshFrom(git: Git, mark: string, tip: string, wasTip: LineChecks["wasTip"]): Promise<Fresh> {
  const path = await ancestryPath(git, mark, tip);
  const onPath = new Set([mark, ...path.map((r) => r.sha)]);
  const decided: { merge: string; foreign: string[] }[] = [];
  let undecided: { merge: string; split: string } | null = null;
  for (const row of path) {
    if (row.parents.length < 2) continue;
    const on = row.parents.filter((p) => onPath.has(p));
    const foreignParents = row.parents.filter((p) => !onPath.has(p));
    let keep = on;
    let split: string | null = null;
    if (on.length >= 2) {
      split = await octopusBase(git, on);
      const answers: Access[] = [];
      for (const p of on) answers.push(p === mark ? "yes" : await wasTip(p, split));
      if (answers.some((a) => a === "unknown" || a === "unreadable") || answers.filter((a) => a === "yes").length >= 2) {
        undecided = { merge: row.sha, split };
        break;
      }
      keep = on.filter((_, i) => answers[i] === "yes");
      foreignParents.push(...on.filter((_, i) => answers[i] === "no"));
    }
    if (foreignParents.length === 0) continue;
    decided.push({ merge: row.sha, foreign: await sideCommits(git, foreignParents, [...keep, mark, ...(split !== null ? [split] : [])]) });
  }
  let fresh = path.map((r) => r.sha);
  let kept = decided;
  if (undecided !== null) {
    const split = undecided.split;
    const before = async (c: string) => c === split || (await isAncestor(git, c, split));
    const cutFresh: string[] = [];
    for (const c of fresh) if (await before(c)) cutFresh.push(c);
    fresh = cutFresh;
    kept = [];
    for (const d of decided) if (await before(d.merge)) kept.push(d);
  }
  const foreign = [...new Set(kept.flatMap((d) => d.foreign))];
  const foreignSet = new Set(foreign);
  return {
    fresh: fresh.filter((c) => !foreignSet.has(c)),
    foreign,
    mergesDecided: kept.map((d) => d.merge),
    undecided,
    nextMark: undecided?.split ?? tip,
  };
}

async function walkedFrom(git: Git, start: string, mark: string, foreign: string[]): Promise<string[]> {
  const skip = new Set(foreign);
  const rows = start === mark ? [] : await ancestryPath(git, start, mark);
  return [start, ...rows.map((r) => r.sha)].filter((c) => !skip.has(c));
}

/** Accepted scopes whose manifest is in no commit's tree; every accepted scope when each survives somewhere but no commit holds them all. */
async function rewoundScopes(git: Git, state: TrustState, tip: string): Promise<ScopeId[]> {
  const accepted = new Map<ScopeId, string>();
  for (const [scope, a] of Object.entries(state.anchored) as [ScopeId, { manifestHash: string }][]) accepted.set(scope, a.manifestHash);
  for (const [scope, a] of Object.entries(state.scopes) as [ScopeId, { manifestHash: string }][]) accepted.set(scope, a.manifestHash);
  const missing: ScopeId[] = [];
  for (const [scope, hash] of accepted) {
    const path = manifestPath(scope);
    const oids = new Set<string>();
    for (const row of await revList(git, [tip, "--", path])) {
      const r = await git.run(["rev-parse", "--verify", "--quiet", `${row.sha}:${path}`]);
      if (r.code === 0) oids.add(r.stdout.trim());
    }
    const found = (await blobs(git, [...oids])).some((b) => {
      const m = parseManifest(new TextDecoder().decode(b));
      return m !== null && manifestHash(m) === hash;
    });
    if (!found) missing.push(scope);
  }
  return (missing.length > 0 ? missing : [...accepted.keys()]).sort();
}

export async function lineFrom(git: Git, state: TrustState, tip: string, o: LineChecks): Promise<Line> {
  if ((await commitExists(git, state.mark)) && (await isAncestor(git, state.mark, tip))) {
    const walked = await walkedFrom(git, state.start, state.mark, state.foreign);
    return { kind: "line", walked, ...(await freshFrom(git, state.mark, tip, o.wasTip)), start: state.start };
  }
  for (const row of await revList(git, ["--topo-order", "--reverse", tip])) {
    if (await o.acceptedAt(row.sha)) return { kind: "line", walked: [row.sha], ...(await freshFrom(git, row.sha, tip, o.wasTip)), start: row.sha };
  }
  return { kind: "rewound", missing: await rewoundScopes(git, state, tip) };
}
