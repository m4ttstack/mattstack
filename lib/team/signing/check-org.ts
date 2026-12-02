import type { Git } from "./git.ts";
import { applyWalk, loadTrustRecord, StaleWalkError, type TrustRecord } from "./trust-store.ts";
import type { LiveChecks, OrgIdentity } from "./types.ts";
import { walk } from "./walk.ts";

export type CheckOrgResult = { record: TrustRecord; mergesDecided: string[] } | { notAnchored: true };

/** Another writer saving between the walk and its save is rare; past this many retries the race is reported. */
const STALE_RETRIES = 3;

/**
 * Walks the org from this Mac's trust record to `tip` and applies the result. A Mac with no record is not anchored
 * and nothing is written. `head` is the clone's HEAD, which decides whether an accepted scope serves from the tree.
 */
export async function checkOrg(o: { org: string; branch: string; identity: OrgIdentity; git: Git; tip: string; head: string; live: LiveChecks }): Promise<CheckOrgResult> {
  for (let attempt = 0; ; attempt++) {
    const record = loadTrustRecord(o.org, o.branch);
    if (record === null) return { notAnchored: true };
    if (record.identity.host !== o.identity.host || record.identity.path !== o.identity.path) {
      throw new Error(`the ${o.org} trust record names ${record.identity.host}/${record.identity.path}, not ${o.identity.host}/${o.identity.path}`);
    }
    const result = await walk({ git: o.git, identity: o.identity, branch: o.branch, state: record.state, tip: o.tip, live: o.live, choices: record.choices });
    try {
      return { record: await applyWalk({ git: o.git, record, result, tip: o.tip, head: o.head }), mergesDecided: result.mergesDecided };
    } catch (err) {
      if (!(err instanceof StaleWalkError) || attempt + 1 >= STALE_RETRIES) throw err;
    }
  }
}
