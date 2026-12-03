/**
 * `rt team adopt <scope>`: an org owner's deliberate pick where the walk cannot decide on its own. Three cases:
 *
 * - an undecided merge: the pick names the parent on the chosen side; it becomes a merge Choice the walk applies,
 *   innermost merge first, one merge at a time;
 * - a stopped restore (the scope reads as rewound): the history's chain is accepted from the newest link of this Mac's
 *   own chain that the history still holds;
 * - a fork the owner overturns: the scope goes back to the link both sides chain on, and a fork Choice prefers the pick.
 *
 * Whatever the case, the walk accepts the pick only by the normal rules from a link this Mac had already accepted; a
 * pick it does not accept, or a chain that no longer names the caller as an org owner, puts the record back as it was.
 */

import { roleOf } from "../../packages/rt-client/src/settings/org-roles.ts";
import { UserActionableError } from "../errors.ts";
import { anchoredState, type Anchor } from "./signing/anchor.ts";
import { isAncestor, type Git } from "./signing/git.ts";
import { manifestHash, manifestPath, parseManifest } from "./signing/manifest.ts";
import { orgStateAt } from "./signing/org-state.ts";
import { applyWalk, loadTrustRecord, readTrustRecordText, type TrustRecord } from "./signing/trust-store.ts";
import type { LiveChecks, Manifest, OrgIdentity, ScopeId, TrustState } from "./signing/types.ts";
import type { Choice, WalkResult } from "./signing/walk.ts";
import { walk } from "./signing/walk.ts";

/** One side an owner can pick: the commit the pick names, and what it holds for the scope. */
export type Side = { keep: string; title: string; links: { seq: number; signer: string; commit: string }[]; files: string[] };

export type Stuck =
  | { kind: "merge"; merge: string; sides: Side[] }
  /**
   * `mine` and `history.links`: each chain past the link they share, newest first. `also`: every other scope the restore
   * replaces, since it rebuilds and saves them all, so the owner confirms the whole change.
   */
  | { kind: "restore"; mine: { seq: number; signer: string }[]; history: Side; also: Restored[] }
  | { kind: "fork"; at: { seq: number; hash: string; commit: string }; sides: Side[] }
  | { kind: "none" };

type Seen = { manifest: Manifest; hash: string; commit: string };

/** One scope a stopped restore puts back on the history's chain. */
export type Restored = { scope: ScopeId; mine: { seq: number; signer: string }[]; history: Side };

export type AdoptContext = { git: Git; org: string; branch: string; identity: OrgIdentity; tip: string; head: string; live: LiveChecks };

async function lines(git: Git, args: string[]): Promise<string[]> {
  const r = await git.run(args);
  return r.code === 0 ? r.stdout.split("\n").filter((l) => l !== "") : [];
}

/** Every manifest of `scope` in `from`'s history, oldest commit last; each hash once, at its oldest commit. */
async function manifestsIn(git: Git, from: string, scope: ScopeId): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  for (const commit of await lines(git, ["rev-list", "--full-history", from, "--", manifestPath(scope)])) {
    const r = await git.run(["show", `${commit}:${manifestPath(scope)}`]);
    const m = r.code === 0 ? parseManifest(r.stdout) : null;
    if (m !== null) out.set(manifestHash(m), { manifest: m, hash: manifestHash(m), commit });
  }
  return out;
}

/** The links of this Mac's accepted chain for `scope`, newest first, read from the history before and after a rewrite. */
async function acceptedChain(c: AdoptContext, record: TrustRecord, scope: ScopeId): Promise<Seen[]> {
  const accepted = record.state.scopes[scope];
  if (accepted === undefined) return [];
  const known = new Map([...(await manifestsIn(c.git, record.state.mark, scope)), ...(await manifestsIn(c.git, c.tip, scope))]);
  const chain: Seen[] = [];
  for (let at = known.get(accepted.manifestHash); at !== undefined; at = at.manifest.body.prev === null ? undefined : known.get(at.manifest.body.prev)) chain.push(at);
  return chain;
}

/** The other rewound scopes whose chain a restore's walk changes: it rebuilds every scope, so each is shown and confirmed. */
async function alsoRestored(c: AdoptContext, record: TrustRecord, scope: ScopeId, walked: WalkResult): Promise<Restored[]> {
  const also: Restored[] = [];
  for (const other of (Object.keys(record.outcomes) as ScopeId[]).sort()) {
    if (other === scope || record.outcomes[other]?.kind !== "rewound") continue;
    const r = await restored(c, record, other, walked, true);
    if (r !== null && (r.mine.length > 0 || r.history.links.length > 0)) also.push(r);
  }
  return also;
}

const restoredKey = (also: Restored[]) => JSON.stringify(also.map((a) => [a.scope, a.mine, a.history.links]));

/**
 * What a restore does to a rewound `scope`: what this Mac held past the link the history shares, and the history's chain.
 * `unshared`: for a scope other than the one picked, a chain the history holds no link of still counts, all of it dropped.
 */
async function restored(c: AdoptContext, record: TrustRecord, scope: ScopeId, walked: WalkResult, unshared = false): Promise<Restored | null> {
  const chain = await acceptedChain(c, record, scope);
  const inHistory = await manifestsIn(c.git, c.tip, scope);
  const fork = chain.find((l) => inHistory.has(l.hash));
  if (fork === undefined && unshared && chain[0] !== undefined) {
    const accepted = walked.outcomes[scope];
    const theirs: Seen[] = [];
    for (let at = accepted?.kind === "accepted" ? inHistory.get(accepted.link.manifestHash) : undefined; at !== undefined; at = at.manifest.body.prev === null ? undefined : inHistory.get(at.manifest.body.prev)) theirs.push(at);
    const mine = chain.map((l) => ({ seq: l.manifest.body.seq, signer: l.manifest.body.signer.username }));
    return { scope, mine, history: await side(c, scope, c.tip, "the chain in the history", theirs, null) };
  }
  // The newest link whose own chain reaches the shared one: what the walk can accept, never a stray link or a retired
  // generation's chain at a higher seq.
  const reaches = (from: Seen): boolean => {
    for (let at: Seen | undefined = from; at !== undefined; at = at.manifest.body.prev === null ? undefined : inHistory.get(at.manifest.body.prev)) if (at.hash === fork?.hash) return true;
    return false;
  };
  const accepted = walked.outcomes[scope];
  const newest = (accepted?.kind === "accepted" ? inHistory.get(accepted.link.manifestHash) : undefined) ?? [...inHistory.values()].sort((a, b) => b.manifest.body.seq - a.manifest.body.seq).find(reaches);
  if (fork === undefined || newest === undefined || chain[0] === undefined) return null;
  const mine = chain.slice(0, chain.indexOf(fork)).map((l) => ({ seq: l.manifest.body.seq, signer: l.manifest.body.signer.username }));
  const theirs: Seen[] = [];
  for (let at: Seen | undefined = newest; at !== undefined && at.hash !== fork.hash; at = at.manifest.body.prev === null ? undefined : inHistory.get(at.manifest.body.prev)) theirs.push(at);
  return { scope, mine, history: await side(c, scope, fork.commit, "the chain in the history", theirs, fork.commit, newest.commit) };
}

/** `to` is the commit the side's changes run to, `keep` unless the pick names an earlier commit (a restore's fork point). */
async function side(c: AdoptContext, scope: ScopeId, keep: string, title: string, links: Seen[], base: string | null, to: string = keep): Promise<Side> {
  const files = base === null ? [] : await lines(c.git, ["diff", "--name-only", base, to]);
  return { keep, title, links: links.map((l) => ({ seq: l.manifest.body.seq, signer: l.manifest.body.signer.username, commit: l.commit })), files: files.filter((f) => f.startsWith(scope === "org" ? "" : `mattstack/teams/${scope.slice("team:".length)}/`)) };
}

/** What is stuck for `scope`: a stopped restore first, then an undecided merge, then a fork in this Mac's chain. */
/** `pending`: merge picks made earlier in this run and not saved yet, which the walk applies first, innermost out. */
export async function findStuck(c: AdoptContext, record: TrustRecord, scope: ScopeId, pending: Choice[] = []): Promise<Stuck> {
  if (record.outcomes[scope]?.kind === "rewound") {
    // The link the pick's own walk accepts, so a team the history re-created after the shared link previews as itself.
    const walked = await walk({ git: c.git, identity: c.identity, branch: c.branch, state: await restoreState(c, record), tip: c.tip, live: c.live, choices: record.choices });
    const main = await restored(c, record, scope, walked);
    if (main === null) return { kind: "none" };
    return { kind: "restore", mine: main.mine, history: main.history, also: await alsoRestored(c, record, scope, walked) };
  }
  const result = await walk({ git: c.git, identity: c.identity, branch: c.branch, state: record.state, tip: c.tip, live: c.live, choices: [...record.choices, ...pending] });
  if (result.undecidedMerge !== null) {
    const { merge, parents } = result.undecidedMerge;
    const base = (await lines(c.git, ["merge-base", "--octopus", ...parents]))[0] ?? null;
    const inHistory = await manifestsIn(c.git, c.tip, scope);
    const sides: Side[] = [];
    for (const parent of parents) {
      const only = new Set(await lines(c.git, ["rev-list", parent, ...parents.filter((p) => p !== parent).map((p) => `^${p}`)]));
      const links = [...inHistory.values()].filter((l) => only.has(l.commit));
      sides.push(await side(c, scope, parent, `side ${sides.length + 1} (${parent.slice(0, 12)})`, links, base));
    }
    return { kind: "merge", merge, sides };
  }
  const chain = await acceptedChain(c, record, scope);
  // A link on a merge's foreign side never counts, so it is never a side to pick.
  const foreign = new Set(record.state.foreign);
  const inHistory = [...(await manifestsIn(c.git, c.tip, scope)).values()].filter((l) => !foreign.has(l.commit));
  for (const link of chain) {
    const siblings = inHistory.filter((l) => l.manifest.body.prev !== null && l.manifest.body.prev === link.manifest.body.prev);
    if (siblings.length < 2 || link.manifest.body.prev === null) continue;
    const parent = inHistory.find((l) => l.hash === link.manifest.body.prev) ?? chain.find((l) => l.hash === link.manifest.body.prev);
    if (parent === undefined) continue;
    const sides: Side[] = [];
    for (const s of siblings) sides.push(await side(c, scope, s.commit, `${s.hash === link.hash ? "accepted now" : "the other side"} (${s.commit.slice(0, 12)})`, [s], parent.commit));
    return { kind: "fork", at: { seq: parent.manifest.body.seq, hash: parent.hash, commit: parent.commit }, sides };
  }
  return { kind: "none" };
}

/** Whether two reads of the record carry the same decisions; a save that only stamps a time is not a change. */
function sameDecisions(a: TrustRecord, b: TrustRecord): boolean {
  const of = (r: TrustRecord) => JSON.stringify([r.state, r.local, r.outcomes, r.choices, r.adopted]);
  return of(a) === of(b);
}

/** Whether the accepted link `hash` is, or chains back to, the manifest the picked side `keep` holds. */
async function chainsThrough(c: AdoptContext, scope: ScopeId, hash: string, keep: string): Promise<boolean> {
  const shown = await c.git.run(["show", `${keep}:${manifestPath(scope)}`]);
  const picked = shown.code === 0 ? parseManifest(shown.stdout) : null;
  if (picked === null) return false;
  const want = manifestHash(picked);
  const known = await manifestsIn(c.git, c.tip, scope);
  for (let at: string | null = hash; at !== null; at = known.get(at)?.manifest.body.prev ?? null) if (at === want) return true;
  return false;
}

/**
 * The state a stopped restore walks from: back to links this Mac already accepted and the history still holds, marked
 * where they meet the history, so the walk judges everything after that point, merges and their foreign sides included,
 * by the normal rules. The preview and the pick both walk from it, so the preview shows what the pick accepts.
 */
async function restoreState(c: AdoptContext, before: TrustRecord): Promise<TrustState> {
  const scopes: Anchor["scopes"] = {};
  const found: string[] = [];
  for (const s of Object.keys(before.state.scopes) as ScopeId[]) {
    const chain = await acceptedChain(c, before, s);
    const inHistory = await manifestsIn(c.git, c.tip, s);
    const at = chain.find((l) => inHistory.has(l.hash));
    if (at !== undefined) {
      scopes[s] = { manifestHash: at.hash, seq: at.manifest.body.seq };
      found.push(inHistory.get(at.hash)!.commit);
    }
  }
  const mark = (await relocationMark(c.git, found)) ?? c.tip;
  return anchoredState(c.git, { v: 1, identity: c.identity, branch: c.branch, mark, scopes, foreign: before.state.foreign });
}

/** The one commit of `commits` every other one is an ancestor of, or null when they do not lie on one line. */
async function relocationMark(git: Git, commits: string[]): Promise<string | null> {
  for (const candidate of commits) {
    let all = true;
    for (const other of commits) if (other !== candidate && !(await isAncestor(git, other, candidate))) all = false;
    if (all) return candidate;
  }
  return null;
}

/** How the walk words a hold at an undecided merge (settle and walkTeam). */
const MERGE_HOLD = "a merge after the walk mark could not be decided";

/** The merge picks this Mac holds that decide nothing now, with why. */
export async function unusedChoicesNow(c: AdoptContext, record: TrustRecord): Promise<WalkResult["unusedChoices"]> {
  return (await walk({ git: c.git, identity: c.identity, branch: c.branch, state: record.state, tip: c.tip, live: c.live, choices: record.choices })).unusedChoices;
}

export const ADOPT_RECOVER_HINT = "remove the other person's push access on the forge, then run rt team recover";

/**
 * Applies an owner's pick for what `findStuck` found and walks. Refuses, putting the record back, when the walk does
 * not accept the scope, a merge pick goes unused, or the accepted roles no longer name `by` as an org owner.
 */
export type AdoptOutcome = { saved: true; record: TrustRecord; unusedChoices: WalkResult["unusedChoices"] } | { saved: false; pending: Choice[] };

/**
 * `pending`: merge picks made earlier in this run. A merge pick that leaves the scope held only at a further merge out is
 * returned unsaved with the others (`saved: false`), and all of them are judged and saved together once the walk
 * accepts the scope, so an inner pick is never kept on its own word.
 */
export async function adoptPick(c: AdoptContext, o: { scope: ScopeId; stuck: Exclude<Stuck, { kind: "none" }>; keep: string; by: string; now: Date; pending?: Choice[]; seen?: TrustRecord }): Promise<AdoptOutcome> {
  const beforeText = readTrustRecordText(c.org, c.branch);
  const before = loadTrustRecord(c.org, c.branch);
  if (before === null) throw new UserActionableError("adopt-not-anchored", "This Mac does not trust the org's signed data yet, so there is nothing to adopt from");
  const changed = () => new UserActionableError("adopt-changed", "This Mac's trust record changed while you were picking, so rt kept it as it is now", {}, { why: "A pull or another adopt saved it meanwhile. Look at what is stuck again.", next: `rt team adopt ${o.scope === "org" ? "org" : o.scope.slice("team:".length)}` });
  if (o.seen !== undefined && !sameDecisions(o.seen, before)) throw changed();
  const adoption = { scope: o.scope, kind: o.stuck.kind, keep: o.keep, at: o.now.toISOString(), by: o.by };
  let next: TrustRecord;
  const pending = o.pending ?? [];
  if (o.stuck.kind === "merge") {
    const picks: Choice[] = [...pending, { scope: o.scope, kind: "merge", keep: o.keep }];
    next = { ...before, choices: [...before.choices, ...picks], adopted: [...before.adopted, ...picks.map((p) => ({ ...adoption, keep: p.keep }))] };
  } else if (o.stuck.kind === "fork") {
    // Only the scope goes back, to the link both sides chain on; start, mark and the foreign sides stay as walked.
    const at = o.stuck.at;
    const state = { ...before.state, scopes: { ...before.state.scopes, [o.scope]: { manifestHash: at.hash, seq: at.seq, commit: at.commit } } };
    const choices: Choice[] = [...before.choices.filter((x) => !(x.kind === "fork" && x.scope === o.scope)), { scope: o.scope, kind: "fork", keep: o.keep }];
    next = { ...before, state, local: {}, outcomes: {}, serve: {}, choices, adopted: [...before.adopted, adoption] };
  } else {
    const state = await restoreState(c, before);
    // The confirmation covered exactly these changes to the other scopes; a restore that would now make others asks again.
    const walked = await walk({ git: c.git, identity: c.identity, branch: c.branch, state, tip: c.tip, live: c.live, choices: before.choices });
    if (restoredKey(await alsoRestored(c, before, o.scope, walked)) !== restoredKey(o.stuck.also)) throw changed();
    next = { ...before, state, local: {}, outcomes: {}, serve: {}, choices: before.choices, adopted: [...before.adopted, adoption] };
  }
  // Judged in memory first: a pick the walk does not accept never reaches the record.
  const result = await walk({ git: c.git, identity: c.identity, branch: c.branch, state: next.state, tip: c.tip, live: c.live, choices: next.choices });
  const refuse: (title: string, why: string, nextStep?: string) => never = (title, why, nextStep) => {
    throw new UserActionableError("adopt-refused", title, {}, { why, ...(nextStep === undefined ? {} : { next: nextStep }) });
  };
  const ours = new Set([...pending.map((p) => p.keep), o.keep]);
  const unusedOurs = o.stuck.kind === "merge" ? result.unusedChoices.find((u) => ours.has(u.choice.keep)) : undefined;
  if (unusedOurs !== undefined) refuse("That pick decided nothing", unusedOurs.reason);
  const outcome = result.outcomes[o.scope];
  // Held only at a further merge out: keep this pick with the earlier ones, unsaved, and ask about that merge next.
  if (o.stuck.kind === "merge" && outcome?.kind === "cant-bridge" && outcome.reason.startsWith(MERGE_HOLD) && result.undecidedMerge !== null && result.undecidedMerge.merge !== o.stuck.merge) {
    return { saved: false, pending: [...pending, { scope: o.scope, kind: "merge", keep: o.keep }] };
  }
  if (outcome?.kind !== "accepted") {
    refuse("The side you picked is not valid from what this Mac already accepted, so rt kept what it had", outcome === undefined ? "The walk did not reach the scope." : `It reads as ${outcome.kind.replace("-", " ")}.`);
  }
  if (o.stuck.kind === "fork" && !(await chainsThrough(c, o.scope, outcome.link.manifestHash, o.keep))) {
    refuse("The side you picked is not valid from what this Mac already accepted, so rt kept what it had", "The walk accepted the other side, not the one you picked.");
  }
  const org = result.state.scopes.org;
  if (org === undefined) refuse("The org's own state is not accepted on that side, so rt kept what it had", "Adopt needs the org's roles to know who owns it.");
  if (roleOf(o.by, (await orgStateAt(c.git, org.commit)).roles).kind !== "org-owner") {
    refuse(`The chain you picked no longer names ${o.by} as an org owner, so adopting it cannot help`, `To take the org back, ${ADOPT_RECOVER_HINT}.`, "rt team recover --owners <username>");
  }
  // The pick and its walked state are published together, after their copies are written, and only over the exact
  // record this run read: a copy that cannot be written leaves the record this Mac had in use.
  const record = await applyWalk({ git: c.git, record: next, result, tip: c.tip, head: c.head, replacing: { text: beforeText, changed } });
  return { saved: true, record, unusedChoices: result.unusedChoices };
}
