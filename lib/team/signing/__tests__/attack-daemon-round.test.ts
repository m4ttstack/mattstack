/**
 * Attacks tried through the daemon's own round: the snapshot engine's pull gate, its checked pull, its settle step and
 * its auto-commit, as they run on a Mac, after an account with push access alone pushes one commit. AR-2 is the
 * case-variant folder; AR-12 is a marker that holds the pull before anything is checked. The finding ids are from
 * docs/superpowers/specs/2026-12-03-signed-org-data-attack-review.md.
 */

import { afterEach, describe, expect, setDefaultTimeout } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import type { Logger } from "pino";
import type { Owners } from "../../../home/snapshot-owners.ts";
import { startSnapshot, teamSnapshotSpec, type HomeSnapshotSettings } from "../../../daemon/home-snapshot.ts";
import { ownedRoots, roleOf } from "../../../../packages/rt-client/src/settings/org-roles.ts";
import { openStateDb } from "../../../state/db.ts";
import { cleanupOrgWorlds } from "../../__tests__/org-world.ts";
import { convergeDataBranch } from "../../org-data-branch.ts";
import { updateTeamLocal } from "../../team-local.ts";
import { servedTeamPath } from "../../../../packages/rt-client/src/settings/trust-serve.ts";
import { memoryLimiter } from "../notices.ts";
import { orgStateAt } from "../org-state.ts";
import { revertScope } from "../revert.ts";
import { commitWith, editedJson, finding, findingOnFoldingDisk, plumb, pushAsAttacker, TEAM_STORE, titleText, walkFrom } from "./attack-kit.ts";
import { chainWorld, type ChainWorld } from "./chain-world.ts";
import { headOf, walkToHead } from "./records.ts";

setDefaultTimeout(120_000);
afterEach(() => cleanupOrgWorlds());

const SETTINGS: HomeSnapshotSettings = { enabled: true, debounceSec: 5, pushDelaySec: 3600, janitorThresholdHours: 1, janitorIntervalMin: 15 };
const NO_OWNERS: Owners = { zones: {} };
const quietLog = (): Logger => ({ info() {}, warn() {}, error() {}, debug() {}, child() { return quietLog(); } }) as unknown as Logger;

const CASE_VARIANT = "mattstack/teams/Widgets/settings.team.jsonc";

/**
 * The daemon's engine on this Mac as `who`: the roots their role owns, their key, and a notifier that reaches nobody.
 * `gate: "real"` keeps the engine's own layout gate, which the AR-2 tests leave out because nothing there turns on it.
 */
async function daemonAs(w: ChainWorld, who: string, o: { gate?: "real" } = {}) {
  updateTeamLocal(w.p, "acme", { forgeUsername: who });
  const roots = ownedRoots(roleOf(who, (await orgStateAt(w.git, headOf(w))).roles));
  const db = openStateDb(join(w.home, "state.db"), "cli");
  const spec = teamSnapshotSpec("acme", w.root, {
    ownedRoots: roots,
    pullIntervalSec: 3600,
    originUrl: w.remote,
    probes: w.p,
    readToken: async () => null,
    signing: { signer: async () => w.signers[who]!, live: async () => w.live },
    ...(o.gate === "real" ? {} : { gate: async () => null }),
    notices: { notify: () => true, limiter: memoryLimiter(), pusher: async () => null, now: () => 0 },
  });
  const handle = startSnapshot(spec, { log: quietLog(), broadcast: () => {}, db, readSettings: () => SETTINGS, readOwners: () => NO_OWNERS });
  return { handle, roots, close: () => { handle.stop(); db.close(); } };
}

/** This Mac accepted everything, origin holds it, and then the attacker's one commit lands on origin. */
async function pushedCaseVariant(w: ChainWorld): Promise<string> {
  await walkToHead(w);
  w.git_("push", "-q", "origin", "main");
  const here = headOf(w);
  pushAsAttacker(w, commitWith(w, here, { [CASE_VARIANT]: titleText(w, here, "attacker") }), here);
  return here;
}

/** What a Mac that was away accepts for the team at `tip`: the outcome and the title in the accepted link's commit. */
async function awayAccepts(w: ChainWorld, tip: string) {
  const away = await walkFrom(w, tip);
  const accepted = away.state.scopes["team:widgets"]!;
  const link = await w.manifest("team:widgets", accepted.commit);
  const listed = link.body.files.some((f) => f.path === TEAM_STORE);
  const title = listed ? (JSON.parse(plumb(w, ["cat-file", "blob", `${accepted.commit}:${TEAM_STORE}`])) as Record<string, unknown>)["board.title"] : "(the settings file is gone)";
  return { kind: away.outcomes["team:widgets"]?.kind, title, signer: link.body.signer.username };
}

describe("AR-2 through the daemon's round", () => {
  findingOnFoldingDisk("AR-2 (G29, G38, G6): a team owner's daemon, after its pull, signs nothing an account with no role pushed, and no Mac accepts those bytes", async () => {
    const w = await chainWorld();
    await pushedCaseVariant(w);
    const { handle, roots, close } = await daemonAs(w, "dev2");
    let committed: boolean;
    try {
      await handle.ready;
      await handle.pullNow();
      committed = (await handle.runNow("manual")).committed;
    } finally {
      close();
    }
    const signedBy = (await w.manifest("team:widgets")).body.signer.username;

    // The org owner's Mac puts the org unit back, through the same revert its daemon's settle step runs.
    const record = await walkToHead(w);
    const putBack = await revertScope({ git: w.git, p: w.p, org: "acme", record, scope: "org", signer: w.signers.owner1!, identity: w.identity, branch: w.branch });

    expect({ roots, committed, signedBy, putBack: "commit" in putBack, away: await awayAccepts(w, headOf(w)) }).toEqual({
      roots: ["mattstack/teams/widgets"],
      committed: false,
      signedBy: "owner1",
      putBack: true,
      away: { kind: "accepted", title: "widgets", signer: "owner1" },
    });
  });

  findingOnFoldingDisk("AR-2 (G29, G38): an admin's daemon, which puts the org unit back in the same round, signs no change to a team that an account with no role caused", async () => {
    const w = await chainWorld();
    const here = await pushedCaseVariant(w);
    const { handle, close } = await daemonAs(w, "dev1");
    let committed: boolean;
    try {
      await handle.ready;
      await handle.pullNow();
      committed = (await handle.runNow("manual")).committed;
    } finally {
      close();
    }
    // The put-back deletes the stray folder, which on this disk is the team's own; the round's commit then signs the team's settings away.
    const putBack = w.git_("log", "--format=%s", `${here}..HEAD`).includes("revert changes to the org's shared files made outside mattstack");
    expect({ putBack, committed, away: await awayAccepts(w, headOf(w)) }).toEqual({ putBack: true, committed: false, away: { kind: "accepted", title: "widgets", signer: "owner1" } });
  });
});

describe("AR-12: a marker pushed by an account with no role", () => {
  const MARKER = "mattstack/mattstack.jsonc";
  const POINTER = ".mattstack.jsonc";

  /** Origin takes one commit that changes `path` to this org's marker with `change` made; an org owner's daemon then pulls twice. */
  async function ownersPullAfter(path: string, change: (marker: Record<string, unknown>) => void) {
    const w = await chainWorld();
    await walkToHead(w);
    w.git_("push", "-q", "origin", "main");
    const here = headOf(w);
    pushAsAttacker(w, commitWith(w, here, { [path]: editedJson(w, here, MARKER, change) }), here);
    const { handle, close } = await daemonAs(w, "owner1", { gate: "real" });
    try {
      await handle.ready;
      const first = await handle.pullNow();
      const second = await handle.pullNow();
      return { w, here, first: first.outcome, second: second.outcome, hold: first.hold ?? null };
    } finally {
      close();
    }
  }

  finding("AR-12 (G41, G38): a layout number in a pushed marker never holds a Mac's pull; the owner's daemon pulls it, reads it as unauthorized and puts it back", async () => {
    // The org unit's own marker, which the org link lists: the pull is held before the walk that would read it as tampered.
    const folder = await ownersPullAfter(MARKER, (m) => void (m.layout = 99));
    // A root pointer file, which no unit lists the same way and every reader takes first.
    const root = await ownersPullAfter(POINTER, (m) => void (m.layout = 99));
    expect({ folder: [folder.first, folder.hold], root: [root.first, root.hold] }).toEqual({ folder: ["fast-forwarded", null], root: ["fast-forwarded", null] });
  });

  finding("AR-12 (G41, G20): a pushed pointer file that names another branch never holds a Mac's pull or moves the Mac onto that branch", async () => {
    // This fixture's marker names no data branch and the Mac's team record holds none, as on an org that keeps its data on main.
    const { w, here, first, hold } = await ownersPullAfter(POINTER, (m) => void (m.dataBranch = "elsewhere"));
    // The attacker also pushed the branch the pointer names. What the daemon runs on a held "moved" pull:
    w.git_("push", "-q", "origin", `${commitWith(w, here, { [TEAM_STORE]: titleText(w, here, "attacker") })}:refs/heads/elsewhere`);
    const moved = await convergeDataBranch(w.p, w.root, { readToken: async () => null });
    const servedPath = servedTeamPath("acme", "widgets", TEAM_STORE);
    const served = servedPath === null ? "nothing" : (JSON.parse(readFileSync(servedPath, "utf8")) as Record<string, unknown>)["board.title"];
    expect({ pull: [first, hold], moved: moved?.kind ?? null, branch: w.git_("rev-parse", "--abbrev-ref", "HEAD").trim(), served }).toEqual({ pull: ["fast-forwarded", null], moved: null, branch: "main", served: "widgets" });
  });
});
