import { ancestryPath, blobRefs, blobs, eachBlob, isAncestor, revList, type BlobRef, type Git } from "./git.ts";
import { manifestHash, manifestPath, parseManifest } from "./manifest.ts";
import { MAX_FILE_BYTES } from "./scopes.ts";
import type { Access, ScopeId, TrustState } from "./types.ts";

export type { AcceptedLink, TrustState } from "./types.ts";

export type Line =
  | { kind: "line"; walked: string[]; fresh: string[]; foreign: string[]; mergesDecided: string[]; undecided: { merge: string; split: string } | null; nextMark: string; start: string }
  | { kind: "rewound"; missing: ScopeId[] };

export type LineChecks = {
  /** Whether the commit's tree holds every accepted manifest and the files each lists; asked only of commits that hold the manifests. */
  acceptedAt: (commit: string) => Promise<boolean>;
  wasTip: (commit: string, since: string) => Promise<Access>;
};

type Fresh = Omit<Extract<Line, { kind: "line" }>, "kind" | "walked" | "start">;

/** Exit 1 is a missing object; any other failure throws, so a transient error never relocates the mark. */
async function commitExists(git: Git, sha: string): Promise<boolean> {
  const r = await git.run(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Error(`git rev-parse failed (exit ${r.code})`);
}

async function shas(git: Git, args: string[]): Promise<string[]> {
  return (await revList(git, args)).map((r) => r.sha);
}

/** Parents that are ancestors of another listed parent add no side of their own. */
async function tips(git: Git, parents: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of parents) {
    let covered = false;
    for (const q of parents) if (q !== p && (await isAncestor(git, p, q))) covered = true;
    if (!covered) out.push(p);
  }
  return out;
}

/** Every best common ancestor of `parents`, and those that count (the mark, or commits on the line that are not foreign). */
async function mergeBases(git: Git, parents: string[], mark: string, onPath: Set<string>, foreign: Set<string>): Promise<{ all: string[]; counted: string[] }> {
  const r = await git.run(["merge-base", "--octopus", "--all", ...parents]);
  if (r.code !== 0) throw new Error(`git merge-base --octopus failed (exit ${r.code})`);
  const all = r.stdout.split("\n").filter((l) => l !== "");
  return { all, counted: all.filter((b) => b === mark || (onPath.has(b) && !foreign.has(b))) };
}

/**
 * The cut at an undecided merge. A split counts only if every commit on the line that is not foreign is at or before it, or
 * after it: then no later merge can rule a commit at or before it foreign. Otherwise the cut falls back to the mark.
 */
async function cutAt(git: Git, path: { sha: string }[], mark: string, tip: string, split: string, foreign: Set<string>, decided: string[], merge: string): Promise<Fresh> {
  const reach = async (s: string) => new Set([s, ...(s === mark ? [] : await shas(git, [s, "--not", mark]))]);
  let before = await reach(split);
  if (split !== mark) {
    const after = new Set((await ancestryPath(git, split, tip)).map((r) => r.sha));
    if (!path.every((r) => before.has(r.sha) || after.has(r.sha) || foreign.has(r.sha))) {
      split = mark;
      before = await reach(mark);
    }
  }
  return {
    fresh: path.map((r) => r.sha).filter((c) => before.has(c) && !foreign.has(c)),
    foreign: [...foreign].filter((c) => before.has(c)),
    mergesDecided: decided.filter((m) => before.has(m)),
    undecided: { merge, split },
    nextMark: split,
  };
}

async function freshFrom(git: Git, mark: string, tip: string, wasTip: LineChecks["wasTip"]): Promise<Fresh> {
  const path = await ancestryPath(git, mark, tip);
  const onPath = new Set([mark, ...path.map((r) => r.sha)]);
  const foreign = new Set<string>();
  const mergesDecided: string[] = [];
  for (const row of path) {
    if (row.parents.length < 2) continue;
    const on = await tips(git, row.parents.filter((p) => onPath.has(p)));
    const foreignParents = row.parents.filter((p) => !onPath.has(p));
    let notList = [mark];
    if (on.length >= 2) {
      const bases = await mergeBases(git, on, mark, onPath, foreign);
      const split = bases.counted.length === 1 && bases.all.length === 1 ? bases.counted[0]! : mark;
      const answers: Access[] = [];
      for (const p of on) answers.push(await wasTip(p, split));
      if (answers.some((a) => a === "unknown" || a === "unreadable") || answers.filter((a) => a === "yes").length >= 2) {
        return cutAt(git, path, mark, tip, split, foreign, mergesDecided, row.sha);
      }
      const keep = on.filter((_, i) => answers[i] === "yes");
      notList = [...keep, mark, ...bases.all];
      // A side whose newest commit was never the tip can still hold commits that were. Tip evidence is every commit the push record says held the tip, a yes parent included. A commit under a newer tip is
      // that tip's history and is not asked. The history is a fork, and the merge holds, when two pieces of evidence are not
      // ordered against each other; otherwise the newest tip's history counts and the rest of each side is foreign. This
      // reads the same for any parent order.
      const noParents = on.filter((_, i) => answers[i] === "no");
      // One topo-ordered scan of every side together shows each commit after all its descendants, so a commit is asked only
      // when nothing above it answered yes, whatever the parents' order.
      const union = noParents.length === 0 ? [] : await shas(git, ["--topo-order", ...noParents, "--not", ...notList]);
      const evidence = [...keep];
      const counted = new Set<string>();
      for (const c of union) {
        if (counted.has(c) || foreign.has(c)) continue;
        const a = noParents.includes(c) ? "no" : await wasTip(c, split);
        if (a === "unknown" || a === "unreadable") return cutAt(git, path, mark, tip, split, foreign, mergesDecided, row.sha);
        if (a !== "yes") continue;
        evidence.push(c);
        for (const x of [c, ...(await shas(git, [c, "--not", ...notList]))]) counted.add(x);
      }
      for (let i = 0; i < evidence.length; i++) {
        for (let j = i + 1; j < evidence.length; j++) {
          const [x, y] = [evidence[i]!, evidence[j]!];
          if (!(await isAncestor(git, x, y)) && !(await isAncestor(git, y, x))) return cutAt(git, path, mark, tip, split, foreign, mergesDecided, row.sha);
        }
      }
      const ruled = new Set(union.filter((c) => !counted.has(c)));
      for (const c of ruled) foreign.add(c);
    }
    mergesDecided.push(row.sha);
    if (foreignParents.length === 0) continue;
    for (const c of await shas(git, [...foreignParents, "--not", ...notList])) foreign.add(c);
  }
  return {
    fresh: path.map((r) => r.sha).filter((c) => !foreign.has(c)),
    foreign: [...foreign],
    mergesDecided,
    undecided: null,
    nextMark: tip,
  };
}

async function walkedFrom(git: Git, start: string, mark: string, foreign: string[]): Promise<string[]> {
  const skip = new Set(foreign);
  const rows = start === mark ? [] : await ancestryPath(git, start, mark);
  return [start, ...rows.map((r) => r.sha)].filter((c) => !skip.has(c));
}

/** Each scope's accepted manifest hash: the anchor's, overlaid by links accepted since. */
export function acceptedHashes(state: TrustState): Map<ScopeId, string> {
  const accepted = new Map<ScopeId, string>();
  for (const [scope, a] of Object.entries(state.anchored) as [ScopeId, { manifestHash: string }][]) accepted.set(scope, a.manifestHash);
  for (const [scope, a] of Object.entries(state.scopes) as [ScopeId, { manifestHash: string }][]) accepted.set(scope, a.manifestHash);
  return accepted;
}

/** Accepted scopes whose manifest is in no commit's tree; every accepted scope when each survives somewhere but no commit holds them all. */
async function rewoundScopes(git: Git, state: TrustState, tip: string): Promise<ScopeId[]> {
  const accepted = acceptedHashes(state);
  const missing: ScopeId[] = [];
  for (const [scope, hash] of accepted) {
    const path = manifestPath(scope);
    const touching = await shas(git, ["--full-history", tip, "--", path]);
    const refs = new Map<string, BlobRef>();
    for (const ref of await blobRefs(git, touching.map((c) => `${c}:${path}`), MAX_FILE_BYTES)) if (ref !== null) refs.set(ref.oid, ref);
    let found = false;
    await eachBlob(git, [...refs.values()], (b) => {
      const m = parseManifest(new TextDecoder().decode(b));
      if (m !== null && manifestHash(m) === hash) found = true;
    });
    if (!found) missing.push(scope);
  }
  return (missing.length > 0 ? missing : [...accepted.keys()]).sort();
}

/** Whether `commit` holds every accepted manifest, compared by hash; `seen` caches each manifest blob's hash. */
async function holdsManifests(git: Git, accepted: Map<ScopeId, string>, commit: string, seen: Map<string, string | null>): Promise<boolean> {
  const scopes = [...accepted.keys()];
  const ids = (await blobRefs(git, scopes.map((s) => `${commit}:${manifestPath(s)}`), MAX_FILE_BYTES)).map((r) => r?.oid ?? null);
  const unread = [...new Set(ids.filter((id): id is string => id !== null && !seen.has(id)))];
  (await blobs(git, unread)).forEach((b, i) => {
    const m = parseManifest(new TextDecoder().decode(b));
    seen.set(unread[i]!, m === null ? null : manifestHash(m));
  });
  return scopes.every((s, i) => ids[i] !== null && seen.get(ids[i]!) === accepted.get(s));
}

/**
 * The first commit, oldest first, whose tree holds every accepted manifest and the files they list. A commit with one
 * parent that changes no manifest holds the manifests exactly when its parent does, so only manifest changes, merges and
 * roots are read; the files check runs on every commit that holds the manifests, since a later commit can fix files alone.
 */
async function relocation(git: Git, state: TrustState, tip: string, acceptedAt: LineChecks["acceptedAt"]): Promise<string | null> {
  const accepted = acceptedHashes(state);
  const paths = [...accepted.keys()].map(manifestPath);
  const asked = new Set([...(await shas(git, ["--full-history", tip, "--", ...paths])), ...(await shas(git, ["--merges", tip]))]);
  const holds = new Map<string, boolean>();
  const seen = new Map<string, string | null>();
  for (const row of await revList(git, ["--topo-order", "--reverse", tip])) {
    const inherited = row.parents.length === 1 && !asked.has(row.sha) ? holds.get(row.parents[0]!) : undefined;
    const held = inherited ?? (await holdsManifests(git, accepted, row.sha, seen));
    holds.set(row.sha, held);
    if (held && (await acceptedAt(row.sha))) return row.sha;
  }
  return null;
}

export async function lineFrom(git: Git, state: TrustState, tip: string, o: LineChecks): Promise<Line> {
  if ((await commitExists(git, state.mark)) && (await isAncestor(git, state.mark, tip))) {
    const walked = await walkedFrom(git, state.start, state.mark, state.foreign);
    return { kind: "line", walked, ...(await freshFrom(git, state.mark, tip, o.wasTip)), start: state.start };
  }
  const c = await relocation(git, state, tip, o.acceptedAt);
  if (c !== null) return { kind: "line", walked: [c], ...(await freshFrom(git, c, tip, o.wasTip)), start: c };
  return { kind: "rewound", missing: await rewoundScopes(git, state, tip) };
}
