import { existsSync, readFileSync } from "fs";
import { orgIsSigned } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import { markerScanPath, preBumpHeadPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { parseStoreTextStrict } from "../../../packages/rt-client/src/settings/stores.ts";
import type { Probes } from "../../setup/probes.ts";
import { MARKER_REL } from "./authority.ts";
import { checkOrg } from "./check-org.ts";
import { manifestAt, type HeldScope } from "./commit-signed.ts";
import { gitAt, isAncestor, type Git } from "./git.ts";
import { gitRunner, type GitRunner } from "./git-run.ts";
import { manifestHash, sameFiles } from "./manifest.ts";
import { KEPT_WORK_PREFIX, leaveFetchedBehind, plainRebase, stripRebaseResign, type RebaseStep } from "./resign-rebase.ts";
import { scopesAt } from "./scopes.ts";
import type { Signer } from "./sshsig.ts";
import { applyWalk, loadTrustRecord, writeFileDurably, type TrustRecord } from "./trust-store.ts";
import { SIGNED_LAYOUT, type LiveChecks, type OrgIdentity, type Outcome, type ScopeId } from "./types.ts";

/**
 * `held`: nothing was integrated, because the check failed or threw, this Mac is not anchored, or a scope was rewound.
 * Any other held outcome (tampered, stale signer, can't bridge, unverifiable, waiting) never stops the clone moving:
 * the scope serves its accepted copy, writes into it hold, and it is listed in `scopesHeld`.
 */
export type CheckedPull = {
  outcome: "up-to-date" | "fast-forwarded" | "reset" | "rebased" | "conflict" | "refused" | "held";
  why?: string;
  record?: TrustRecord;
  scopesHeld: { scope: ScopeId; kind: Outcome["kind"] }[];
  /** A re-sign held a scope's content back, so the push waits for a revert or review. */
  pushWaits?: boolean;
  /** Why the re-sign held each scope it held. */
  resignHeld?: HeldScope[];
  keptWorkAt?: string;
  /** Merge commits the check decided, so the owners hear one was pushed even when no scope changed. */
  mergesDecided?: string[];
};

export type CheckedPullInput = {
  p: Probes;
  org: string;
  dir: string;
  branch: string;
  identity: OrgIdentity;
  /** Null where this Mac cannot reach the forge; a signed org then holds. */
  live: LiveChecks | null;
  /** This Mac's signer for the re-sign after a rebase; null on a member's Mac. */
  signer: Signer | null;
  fetch: () => Promise<void>;
  /** The ref the fetch updates; the remote-tracking branch by default. */
  tipRef?: string;
  /** The rebase itself, so the daemon keeps its own conflict handling. */
  rebase?: RebaseStep;
  /** Carries uncommitted edits across a fast-forward, as a verb's own `git pull --autostash` did. */
  autostash?: boolean;
};

type Scan = { signed: boolean; scanned: string[] };

function readScan(org: string): Scan {
  try {
    const raw = JSON.parse(readFileSync(markerScanPath(org), "utf8")) as Partial<Scan>;
    return { signed: raw.signed === true, scanned: Array.isArray(raw.scanned) ? raw.scanned.filter((s): s is string => typeof s === "string" && /^[0-9a-f]{40,64}$/.test(s)) : [] };
  } catch {
    return { signed: false, scanned: [] };
  }
}

/**
 * Signed-ness from history, never from the tip's marker alone: any commit in HEAD's history or on the way to the tip
 * that carries a layout-6 marker makes the org signed, so a later commit setting the marker back changes nothing.
 * Commits already scanned are remembered, so each pull reads only new ones.
 */
export async function signedFromHistory(org: string, git: Git, head: string, tip: string): Promise<boolean> {
  if (orgIsSigned(org)) return true;
  const memo = readScan(org);
  if (memo.signed) return true;
  // Nothing moved since the last scan: no git process, no write.
  if (memo.scanned.includes(head) && memo.scanned.includes(tip)) return false;
  const known: string[] = [];
  for (const s of memo.scanned) if ((await git.run(["cat-file", "-e", `${s}^{commit}`])).code === 0) known.push(s);
  const r = await git.run(["rev-list", "--full-history", head, tip, ...known.map((s) => `^${s}`), "--", MARKER_REL]);
  if (r.code !== 0) throw new Error(`git rev-list failed (exit ${r.code})`);
  let signed = false;
  for (const c of r.stdout.split("\n").filter((l) => l !== "")) {
    const text = await git.run(["cat-file", "blob", `${c}:${MARKER_REL}`]);
    const layout = text.code === 0 ? parseStoreTextStrict(MARKER_REL, text.stdout)?.global.layout : undefined;
    if (typeof layout === "number" && layout >= SIGNED_LAYOUT) {
      signed = true;
      break;
    }
  }
  writeFileDurably(markerScanPath(org), `${JSON.stringify({ signed, scanned: [...new Set([head, tip])] })}\n`);
  return signed;
}

function heldScopes(record: TrustRecord): CheckedPull["scopesHeld"] {
  return (Object.entries(record.outcomes) as [ScopeId, Outcome][]).filter(([, o]) => o.kind !== "accepted").map(([scope, o]) => ({ scope, kind: o.kind })).sort((a, b) => a.scope.localeCompare(b.scope));
}

const REANCHOR = "This Mac is not anchored to the org, so rt will not move its copy. Ask an org admin to re-anchor this Mac.";

/**
 * The one way rt moves an org clone: fetch, then on a signed org check the fetched tip before integrating it. On an
 * unsigned org it fast-forwards or rebases as before.
 */
export async function checkedPull(o: CheckedPullInput): Promise<CheckedPull> {
  await o.fetch();
  const git = gitAt(o.dir);
  const run = gitRunner(o.p, o.dir);
  const tipRef = o.tipRef ?? `refs/remotes/origin/${o.branch}`;
  const tipR = await git.run(["rev-parse", "--verify", `${tipRef}^{commit}`]);
  if (tipR.code !== 0) return { outcome: "refused", why: "There is no fetched copy of the org's branch yet.", scopesHeld: [] };
  const tip = tipR.stdout.trim();
  const head = (await git.run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
  let signed: boolean;
  try {
    signed = await signedFromHistory(o.org, git, head, tip);
  } catch (err) {
    return { outcome: "held", why: `rt could not check the org's history: ${err instanceof Error ? err.message : String(err)}`, scopesHeld: [] };
  }
  if (!signed) return integrate(o, git, run, head, tip, null, []);

  let record: TrustRecord;
  let mergesDecided: string[] = [];
  const fetched: string[] = [];
  try {
    const existing = loadTrustRecord(o.org, o.branch);
    // Read before the check moves it: what the remote served before this fetch is never this Mac's own work.
    if (existing !== null) fetched.push(existing.state.mark);
    if (existing === null) {
      // A bootstrap judges the conversion by the HEAD this Mac held before it ever saw a signed tip, so only the first is kept.
      if (!existsSync(preBumpHeadPath(o.org))) writeFileDurably(preBumpHeadPath(o.org), `${head}\n`);
      return { outcome: "held", why: REANCHOR, scopesHeld: [] };
    }
    if (o.live === null) return { outcome: "held", why: "rt could not check the org's changes: it cannot reach the forge from this Mac.", scopesHeld: [] };
    const checked = await checkOrg({ org: o.org, branch: o.branch, identity: o.identity, git, tip, head, live: o.live });
    if ("notAnchored" in checked) return { outcome: "held", why: REANCHOR, scopesHeld: [] };
    record = checked.record;
    mergesDecided = checked.mergesDecided;
  } catch (err) {
    return { outcome: "held", why: `rt could not check the org's changes: ${err instanceof Error ? err.message : String(err)}`, scopesHeld: [] };
  }
  const rewound = heldScopes(record).filter((s) => s.kind === "rewound").map((s) => s.scope);
  if (rewound.length > 0) return { outcome: "held", why: `The org's history was rewritten, so rt is waiting for an owner to restore ${rewound.join(", ")}.`, record, scopesHeld: heldScopes(record) };
  const reflog = await git.run(["log", "-g", "--format=%H", tipRef]);
  if (reflog.code === 0) fetched.push(...reflog.stdout.split("\n").filter((l) => /^[0-9a-f]{40,64}$/.test(l)));
  const integrated = await integrate(o, git, run, head, tip, record, fetched);
  return mergesDecided.length > 0 ? { ...integrated, mergesDecided } : integrated;
}

/** Whether a commit ahead of the tip changed a scope without a link this Mac signed or accepted for it (a rebase finished by hand). */
export async function unsignedAhead(git: Git, record: TrustRecord, tip: string, head: string): Promise<boolean> {
  const atTip = await scopesAt(git, tip);
  const atHead = await scopesAt(git, head);
  for (const [scope, snap] of atHead) {
    const before = atTip.get(scope);
    if (before !== undefined && sameFiles(before.entries, snap.entries) && before.manifestOid === snap.manifestOid) continue;
    const m = await manifestAt(git, head, scope);
    const hash = m === null ? null : manifestHash(m);
    const known = hash !== null && (record.local[scope]?.manifestHash === hash || record.state.scopes[scope]?.manifestHash === hash);
    if (!known || !sameFiles(m!.body.files, snap.entries)) return true;
  }
  return false;
}

/**
 * A fast-forward the edits not yet committed stopped: the edits are kept under their own ref, the clone moves, and they
 * go back on top. Edits that clash with the new tip are put back where they were and the clone stays; false then.
 */
async function carryAcross(run: GitRunner, head: string, tip: string): Promise<boolean> {
  const kept = (await run(["stash", "create", "rt: edits carried across a pull"])).stdout.trim();
  if (kept === "") return false;
  const ref = `${KEPT_WORK_PREFIX}${kept}`;
  await run(["update-ref", "-m", "rt: keep edits across a pull", ref, kept]);
  if ((await run(["reset", "-q", "--hard", "HEAD"])).code !== 0) return false;
  const moved = (await run(["merge", "-q", "--ff-only", tip])).code === 0;
  if (moved && (await run(["stash", "apply", "-q", "--index", kept])).code === 0) {
    await run(["update-ref", "-d", ref]);
    return true;
  }
  await run(["reset", "-q", "--hard", head]);
  if ((await run(["stash", "apply", "-q", "--index", kept])).code === 0) await run(["update-ref", "-d", ref]);
  return false;
}

async function integrate(o: CheckedPullInput, git: Git, run: GitRunner, head: string, tip: string, record: TrustRecord | null, fetched: string[]): Promise<CheckedPull> {
  const scopesHeld = record === null ? [] : heldScopes(record);
  const done = async (r: Omit<CheckedPull, "scopesHeld" | "record">): Promise<CheckedPull> => {
    if (record === null) return { ...r, scopesHeld };
    // The check granted the tree for the HEAD it saw; walk results are kept and re-applied at the HEAD the clone now has.
    const now = loadTrustRecord(o.org, o.branch)!;
    const newHead = (await git.run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
    // The check already applied its walk at this HEAD; only a HEAD that moved needs it again.
    if (newHead === head) return { ...r, record: now, scopesHeld: heldScopes(now) };
    const applied = await applyWalk({ git, record: now, result: { outcomes: now.outcomes, state: now.state }, tip, head: newHead });
    return { ...r, record: applied, scopesHeld: heldScopes(applied) };
  };
  const resign = async (): Promise<CheckedPull> => {
    const r = await stripRebaseResign({ git, p: o.p, org: o.org, branch: o.branch, identity: o.identity, signer: o.signer, live: o.live ?? undefined, tip, rebase: o.rebase });
    return done({
      outcome: r.outcome,
      ...(r.detail === undefined ? {} : { why: r.detail }),
      ...(r.pushWaits ? { pushWaits: true } : {}),
      ...(r.held.length > 0 ? { resignHeld: r.held } : {}),
      ...(r.keptWorkAt === undefined ? {} : { keptWorkAt: r.keptWorkAt }),
    });
  };
  try {
    if (head === tip) return done({ outcome: "up-to-date" });
    if (await isAncestor(git, head, tip)) {
      const ff = await run(["merge", "-q", "--ff-only", tip]);
      if (ff.code === 0) return done({ outcome: "fast-forwarded" });
      const carried = o.autostash ? await carryAcross(run, head, tip) : false;
      return done(carried ? { outcome: "fast-forwarded" } : { outcome: "refused", why: (ff.stderr || ff.stdout).trim() || "git could not fast-forward the copy" });
    }
    if (record !== null) {
      const left = await leaveFetchedBehind({ git, p: o.p, org: o.org, branch: o.branch, tip, fetched });
      if ("refused" in left) return done({ outcome: "refused", why: left.refused });
      if (left.moved === "reset") return done({ outcome: "reset" });
      if (left.moved === "replayed") return resign();
    }
    if (await isAncestor(git, tip, head)) return record !== null && (await unsignedAhead(git, record, tip, head)) ? resign() : done({ outcome: "up-to-date" });
    if (record === null) {
      const r = await (o.rebase ?? plainRebase(o.p, o.dir))(tip);
      return done(r.ok ? { outcome: "rebased" } : { outcome: r.outcome, why: r.detail });
    }
    // Local commits a rewrite already carried upstream are left behind rather than replayed and re-signed.
    const cherry = await run(["cherry", tip, head]);
    const marks = cherry.stdout.split("\n").filter((l) => l.trim() !== "");
    if (cherry.code === 0 && marks.length > 0 && marks.every((l) => l.startsWith("-"))) {
      const reset = await run(["reset", "-q", "--keep", tip]);
      if (reset.code !== 0) return done({ outcome: "refused", why: (reset.stderr || reset.stdout).trim() || "git could not move the copy" });
      return done({ outcome: "reset" });
    }
    return resign();
  } catch (err) {
    return { outcome: "refused", why: err instanceof Error ? err.message : String(err), scopesHeld };
  }
}
