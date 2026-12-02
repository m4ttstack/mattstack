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

/**
 * The split of an undecided merge must be a commit that counts: with several best common ancestors (a criss-cross that can
 * run through a back-dated commit), or one that is foreign, it falls back to the mark, which accepts nothing new.
 */
async function splitOf(git: Git, parents: string[], mark: string, onPath: Set<string>, foreign: Set<string>): Promise<string> {
  const r = await git.run(["merge-base", "--octopus", "--all", ...parents]);
  if (r.code !== 0) throw new Error(`git merge-base --octopus failed (exit ${r.code})`);
  const bases = r.stdout.split("\n").filter((l) => l !== "");
  return bases.length === 1 && (bases[0] === mark || (onPath.has(bases[0]!) && !foreign.has(bases[0]!))) ? bases[0]! : mark;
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
    let keep = on;
    let split: string | null = null;
    if (on.length >= 2) {
      split = await splitOf(git, on, mark, onPath, foreign);
      const answers: Access[] = [];
      for (const p of on) answers.push(await wasTip(p, split));
      if (answers.some((a) => a === "unknown" || a === "unreadable") || answers.filter((a) => a === "yes").length >= 2) {
        const before = new Set([split, ...(split === mark ? [] : await shas(git, [split, "--not", mark]))]);
        return {
          fresh: path.map((r) => r.sha).filter((c) => before.has(c) && !foreign.has(c)),
          foreign: [...foreign].filter((c) => before.has(c)),
          mergesDecided: mergesDecided.filter((m) => before.has(m)),
          undecided: { merge: row.sha, split },
          nextMark: split,
        };
      }
      keep = on.filter((_, i) => answers[i] === "yes");
      foreignParents.push(...on.filter((_, i) => answers[i] === "no"));
    }
    mergesDecided.push(row.sha);
    if (foreignParents.length === 0) continue;
    for (const c of await shas(git, [...foreignParents, "--not", ...keep, mark, ...(split !== null ? [split] : [])])) foreign.add(c);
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

function acceptedHashes(state: TrustState): Map<ScopeId, string> {
  const accepted = new Map<ScopeId, string>();
  for (const [scope, a] of Object.entries(state.anchored) as [ScopeId, { manifestHash: string }][]) accepted.set(scope, a.manifestHash);
  for (const [scope, a] of Object.entries(state.scopes) as [ScopeId, { manifestHash: string }][]) accepted.set(scope, a.manifestHash);
  return accepted;
}

/** `<commit>:<path>` blob ids in one cat-file process; null where the path is absent. */
async function blobIds(git: Git, specs: string[]): Promise<(string | null)[]> {
  if (specs.length === 0) return [];
  const r = await git.bytes(["cat-file", "--batch-check"], `${specs.join("\n")}\n`);
  if (r.code !== 0) throw new Error(`git cat-file --batch-check failed (exit ${r.code})`);
  const lines = new TextDecoder().decode(r.stdout).split("\n").filter((l) => l !== "");
  if (lines.length !== specs.length) throw new Error("git cat-file --batch-check returned a short answer");
  return lines.map((l) => (/^[0-9a-f]{40,64} blob \d+$/.test(l) ? l.split(" ")[0]! : null));
}

/** Accepted scopes whose manifest is in no commit's tree; every accepted scope when each survives somewhere but no commit holds them all. */
async function rewoundScopes(git: Git, state: TrustState, tip: string): Promise<ScopeId[]> {
  const accepted = acceptedHashes(state);
  const missing: ScopeId[] = [];
  for (const [scope, hash] of accepted) {
    const path = manifestPath(scope);
    const touching = await shas(git, ["--full-history", tip, "--", path]);
    const oids = new Set((await blobIds(git, touching.map((c) => `${c}:${path}`))).filter((o): o is string => o !== null));
    const found = (await blobs(git, [...oids])).some((b) => {
      const m = parseManifest(new TextDecoder().decode(b));
      return m !== null && manifestHash(m) === hash;
    });
    if (!found) missing.push(scope);
  }
  return (missing.length > 0 ? missing : [...accepted.keys()]).sort();
}

/** A commit whose manifests equal its only parent's cannot be the first to hold them all, so only manifest changes and merges are asked. */
async function relocationCandidates(git: Git, state: TrustState, tip: string): Promise<string[]> {
  const paths = [...acceptedHashes(state).keys()].map(manifestPath);
  const asked = new Set([...(await shas(git, ["--full-history", tip, "--", ...paths])), ...(await shas(git, ["--merges", tip]))]);
  return (await shas(git, ["--topo-order", "--reverse", tip])).filter((c) => asked.has(c));
}

export async function lineFrom(git: Git, state: TrustState, tip: string, o: LineChecks): Promise<Line> {
  if ((await commitExists(git, state.mark)) && (await isAncestor(git, state.mark, tip))) {
    const walked = await walkedFrom(git, state.start, state.mark, state.foreign);
    return { kind: "line", walked, ...(await freshFrom(git, state.mark, tip, o.wasTip)), start: state.start };
  }
  for (const c of await relocationCandidates(git, state, tip)) {
    if (await o.acceptedAt(c)) return { kind: "line", walked: [c], ...(await freshFrom(git, c, tip, o.wasTip)), start: c };
  }
  return { kind: "rewound", missing: await rewoundScopes(git, state, tip) };
}
