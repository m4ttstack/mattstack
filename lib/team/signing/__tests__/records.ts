import { manifestHash } from "../manifest.ts";
import { applyWalk, loadTrustRecord, saveTrustRecord, type TrustRecord } from "../trust-store.ts";
import type { AcceptedLink, ScopeId, TrustState } from "../types.ts";
import { walk } from "../walk.ts";
import type { ChainWorld } from "./chain-world.ts";

export const headOf = (w: ChainWorld): string => w.git_("rev-parse", "HEAD").trim();

export async function linkAt(w: ChainWorld, scope: ScopeId, commit: string): Promise<AcceptedLink> {
  const m = await w.manifest(scope, commit);
  return { manifestHash: manifestHash(m), seq: m.body.seq, commit };
}

/** The state a Mac holds right after accepting the conversion (an anchor or the bootstrap). */
export async function conversionState(w: ChainWorld): Promise<TrustState> {
  return { start: w.conversion, mark: w.conversion, foreign: [], scopes: { org: await linkAt(w, "org", w.conversion), "team:widgets": await linkAt(w, "team:widgets", w.conversion) }, anchored: {} };
}

/** Walks `record` (default: this Mac's saved record, else the conversion) to HEAD and saves the result. */
export async function walkToHead(w: ChainWorld, record?: TrustRecord | null): Promise<TrustRecord> {
  const base: TrustRecord = record ?? loadTrustRecord("acme", w.branch) ?? {
    v: 1,
    org: "acme",
    branch: w.branch,
    identity: w.identity,
    state: await conversionState(w),
    local: {},
    outcomes: {},
    serve: {},
    adopted: [],
    choices: [],
    updatedAt: new Date(0).toISOString(),
  };
  if (loadTrustRecord("acme", w.branch) === null) saveTrustRecord(base);
  const tip = headOf(w);
  const result = await walk({ git: w.git, identity: w.identity, branch: base.branch, state: base.state, tip, live: w.live, choices: base.choices });
  return applyWalk({ git: w.git, record: base, result, tip, head: tip });
}
