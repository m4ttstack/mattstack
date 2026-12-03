import { UserActionableError } from "../../errors.ts";
import { bootstrapFromConversion } from "./bootstrap.ts";
import type { Git } from "./git.ts";
import { applyWalk, loadTrustRecord, StaleWalkError, writeFileDurably, type TrustRecord } from "./trust-store.ts";
import { PENDING_MARK } from "./sign-all.ts";
import { bootstrappedPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { readFileSync } from "fs";
import type { LiveChecks, OrgIdentity } from "./types.ts";
import { walk, type WalkResult } from "./walk.ts";

/** `why`: the bootstrap's reason for holding, when a Mac with no record tried it. */
export type CheckOrgResult = { record: TrustRecord; mergesDecided: string[]; unusedChoices: WalkResult["unusedChoices"]; undecidedMerge: WalkResult["undecidedMerge"] } | { notAnchored: true; why?: string };

/** A marker still pending beside a published record (a stop between the two writes) is made final, so a later lost record asks for a re-anchor. */
function finishPendingMark(org: string, record: TrustRecord): void {
  let marked: string;
  try {
    marked = readFileSync(bootstrappedPath(org), "utf8").trim();
  } catch {
    return;
  }
  if (marked === `${PENDING_MARK}${record.state.start}`.trim()) writeFileDurably(bootstrappedPath(org), `${record.state.start}\n`);
}

/** Another writer saving between the walk and its save is rare; past this many retries the race is reported. */
const STALE_RETRIES = 3;

/**
 * Walks the org from this Mac's trust record to `tip` and applies the result. A Mac with no record first tries the
 * one-time bootstrap from the org's conversion; when that holds, the Mac is not anchored and nothing else is written.
 * `head` is the clone's HEAD, which decides whether an accepted scope serves from the tree.
 */
export async function checkOrg(o: { org: string; branch: string; identity: OrgIdentity; git: Git; tip: string; head: string; live: LiveChecks }): Promise<CheckOrgResult> {
  for (let attempt = 0; ; attempt++) {
    let record = loadTrustRecord(o.org, o.branch);
    if (record === null) {
      let boot: Awaited<ReturnType<typeof bootstrapFromConversion>>;
      try {
        boot = await bootstrapFromConversion({ git: o.git, org: o.org, branch: o.branch, identity: o.identity, tip: o.tip, live: o.live });
      } catch (err) {
        // Another writer saved a record while the bootstrap applied its walk: walk again from what it saved.
        if (!(err instanceof StaleWalkError) || attempt + 1 >= STALE_RETRIES) throw err;
        continue;
      }
      if ("hold" in boot) return { notAnchored: true, why: boot.hold };
      record = boot.record;
    }
    finishPendingMark(o.org, record);
    if (record.identity.host !== o.identity.host || record.identity.path !== o.identity.path) {
      throw new UserActionableError("trust-record-identity", "This Mac's trust record is for a different org repo", {}, {
        why: `It names ${record.identity.host}/${record.identity.path}; the org's repo is ${o.identity.host}/${o.identity.path}. An org admin can re-anchor this Mac.`,
        next: "rt team anchor accept",
      });
    }
    const result = await walk({ git: o.git, identity: o.identity, branch: o.branch, state: record.state, tip: o.tip, live: o.live, choices: record.choices });
    try {
      return { record: await applyWalk({ git: o.git, record, result, tip: o.tip, head: o.head }), mergesDecided: result.mergesDecided, unusedChoices: result.unusedChoices, undecidedMerge: result.undecidedMerge };
    } catch (err) {
      if (!(err instanceof StaleWalkError) || attempt + 1 >= STALE_RETRIES) throw err;
    }
  }
}
