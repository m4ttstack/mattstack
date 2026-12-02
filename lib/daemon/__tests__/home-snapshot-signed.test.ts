import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "path";
import type { Logger } from "pino";
import type { Owners } from "../../home/snapshot-owners.ts";
import { openStateDb } from "../../state/db.ts";
import { cleanupOrgWorlds } from "../../team/__tests__/org-world.ts";
import { chainWorld, setTitle, type ChainWorld } from "../../team/signing/__tests__/chain-world.ts";
import { conversionState, headOf, walkToHead } from "../../team/signing/__tests__/records.ts";
import type { OrgSigning } from "../../team/signing/org-writes.ts";
import { walk } from "../../team/signing/walk.ts";
import { startSnapshot, teamSnapshotSpec, type HomeSnapshotSettings } from "../home-snapshot.ts";

setDefaultTimeout(90_000);
afterEach(() => cleanupOrgWorlds());

const SETTINGS: HomeSnapshotSettings = { enabled: true, debounceSec: 5, pushDelaySec: 3600, janitorThresholdHours: 1, janitorIntervalMin: 15 };
const NO_OWNERS: Owners = { zones: {} };
const quietLog = (): Logger => ({ info() {}, warn() {}, error() {}, debug() {}, child() { return quietLog(); } }) as unknown as Logger;

const signingAs = (w: ChainWorld, who = "dev1"): OrgSigning => ({ signer: async () => w.signers[who]!, live: async () => w.live });

function engine(w: ChainWorld) {
  const db = openStateDb(join(w.home, "state.db"), "cli");
  const spec = teamSnapshotSpec("acme", w.root, {
    ownedRoots: ["mattstack", ".claude-plugin"],
    pullIntervalSec: 3600,
    originUrl: w.remote,
    probes: w.p,
    readToken: async () => null,
    signing: signingAs(w),
    gate: async () => null,
  });
  const handle = startSnapshot(spec, { log: quietLog(), broadcast: () => {}, db, readSettings: () => SETTINGS, readOwners: () => NO_OWNERS });
  return { handle, close: () => { handle.stop(); db.close(); } };
}

describe("the daemon on a signed org", () => {
  test("reverts a tampered scope on an owner's Mac and pushes the revert", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const here = headOf(w);
    await w.tamper(setTitle("forged"));
    w.git_("push", "-q", "origin", "main");
    w.git_("reset", "-q", "--hard", here);
    const { handle, close } = engine(w);
    try {
      await handle.ready;
      const pulled = await handle.pullNow();
      expect(pulled.outcome).toBe("fast-forwarded");
      expect(w.git_("log", "-1", "--format=%s").trim()).toBe("revert changes to the widgets team made outside mattstack");
      const pushed = await handle.pushNow();
      expect(pushed.pushed).toBe(true);
      const tip = w.atOrigin("rev-parse", "refs/heads/main").trim();
      expect(tip).toBe(headOf(w));
      const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip, live: w.live });
      expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    } finally {
      close();
    }
  });

  test("an auto-commit into a signed scope is signed", async () => {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    setTitle("edited in the console")(w.root);
    const { handle, close } = engine(w);
    try {
      await handle.ready;
      const r = await handle.runNow("manual");
      expect(r.committed).toBe(true);
      expect((await w.manifest("team:widgets")).body.signer.username).toBe("dev1");
      const walked = await walk({ git: w.git, identity: w.identity, branch: w.branch, state: await conversionState(w), tip: headOf(w), live: w.live });
      expect(walked.outcomes["team:widgets"]?.kind).toBe("accepted");
    } finally {
      close();
    }
  });
});
