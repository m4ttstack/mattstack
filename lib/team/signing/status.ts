/**
 * The signing half of `rt team status --json`: whether this Mac is anchored, each held scope with why, since when, who
 * changed it, which files, and what clears it, and the scopes whose saved changes wait because the signing step held
 * them. The console's sync pill and held change card read it.
 */

import { orgIsSigned } from "../../../packages/rt-client/src/settings/trust-serve.ts";
import type { Probes } from "../../setup/probes.ts";
import { checkedOutBranch } from "../org-branch.ts";
import { manifestAt, orgStateAt } from "./commit-signed.ts";
import { gitAt, type Git } from "./git.ts";
import { manifestPath } from "./manifest.ts";
import { scopeOf, scopesAt } from "./scopes.ts";
import { loadTrustRecord } from "./trust-store.ts";
import type { AcceptedLink, Outcome, ScopeId } from "./types.ts";

export type HeldReason = "tampered" | "stale-signer" | "rewound" | "restore-stopped" | "waiting" | "cant-bridge" | "unverifiable";
export type Clears = "review" | "anchor" | "adopt" | "recover" | "wait" | "none";
export type SigningHeldScope = { scope: ScopeId; reason: HeldReason; since: string; by: { name: string; verified: boolean } | null; files: string[]; clears: Clears };
export type SigningStatus = { anchored: boolean; held: SigningHeldScope[]; pushWaitsOn: ScopeId[] };

/** Tampered scopes are put back by an owner's rt with nothing to run; a stale signer waits for rt team review. */
const CLEARS: Record<HeldReason, Clears> = {
  tampered: "none",
  "stale-signer": "review",
  rewound: "wait",
  "restore-stopped": "adopt",
  waiting: "wait",
  "cant-bridge": "recover",
  unverifiable: "wait",
};

const orgFirst = (a: ScopeId, b: ScopeId) => (a === "org" ? -1 : b === "org" ? 1 : a.localeCompare(b));

async function commitDate(git: Git, commit: string): Promise<string> {
  return (await git.run(["log", "-1", "--format=%cI", commit])).stdout.trim();
}

/** The scope's files that differ between its last accepted link and `to`, and the newest commit that changed them. */
export async function newestChangeSince(git: Git, scope: ScopeId, at: AcceptedLink, teams: string[], to = "HEAD"): Promise<{ files: string[]; commit: string; author: string; date: string } | null> {
  const names = (await git.run(["diff", "--name-only", "--no-renames", at.commit, to])).stdout.split("\n").filter((f) => f !== "" && f !== manifestPath(scope) && scopeOf(f, teams) === scope);
  if (names.length === 0) return null;
  const last = (await git.run(["log", "-1", "--format=%H%x00%an%x00%cI", `${at.commit}..${to}`, "--", ...names])).stdout.trim().split("\0");
  return { files: names.sort(), commit: last[0] ?? "", author: last[1] ?? "", date: last[2] ?? "" };
}

/** The files a held scope's newest change touched since its last accepted link, with that change's author and date. */
async function changedSince(git: Git, scope: ScopeId, at: AcceptedLink, teams: string[]): Promise<Pick<SigningHeldScope, "since" | "by" | "files">> {
  const c = await newestChangeSince(git, scope, at, teams);
  if (c === null) return { since: await commitDate(git, at.commit), by: null, files: [] };
  return { since: c.date, by: c.author ? { name: c.author, verified: false } : null, files: c.files };
}

/** Files a stale signer's link changed against the last accepted one, by the manifests' own lists. */
async function staleChange(git: Git, scope: ScopeId, outcome: Extract<Outcome, { kind: "stale-signer" }>): Promise<Pick<SigningHeldScope, "since" | "by" | "files">> {
  const link = outcome.link;
  const held = link === undefined ? null : await manifestAt(git, link.commit, scope);
  if (link === undefined || held === null) return { since: "", by: null, files: [] };
  const before = outcome.at === null ? null : await manifestAt(git, outcome.at.commit, scope);
  const was = new Map((before?.body.files ?? []).map((f) => [f.path, f.sha256]));
  const now = new Map(held.body.files.map((f) => [f.path, f.sha256]));
  const files = [...new Set([...now.keys(), ...was.keys()])].filter((f) => was.get(f) !== now.get(f)).sort();
  return { since: await commitDate(git, link.commit), by: { name: held.body.signer.username, verified: true }, files };
}

/** Null on an org that is not signed on this Mac. `restoreStopped` and `pushWaitsOn` come from the daemon's last round. */
export async function signingStatus(p: Probes, slug: string, dir: string, o: { pushWaitsOn?: ScopeId[]; restoreStopped?: ScopeId[] } = {}): Promise<SigningStatus | null> {
  if (!orgIsSigned(slug, p.home)) return null;
  const git = gitAt(dir);
  const pushWaitsOn = [...new Set(o.pushWaitsOn ?? [])].sort(orgFirst);
  const branch = await checkedOutBranch(p, dir);
  const record = branch === null ? null : loadTrustRecord(slug, branch, p.home);
  if (record === null) {
    const scopes = [...(await scopesAt(git, "HEAD")).keys()].sort(orgFirst);
    return { anchored: false, held: scopes.map((scope) => ({ scope, reason: "unverifiable", since: "", by: null, files: [], clears: "anchor" })), pushWaitsOn };
  }
  const orgLink = record.local.org ?? record.state.scopes.org;
  const teams = orgLink === undefined ? [] : Object.keys((await orgStateAt(git, orgLink.commit)).roles.teams);
  const held: SigningHeldScope[] = [];
  for (const [scope, outcome] of (Object.entries(record.outcomes) as [ScopeId, Outcome][]).sort(([a], [b]) => orgFirst(a, b))) {
    if (outcome.kind === "accepted") continue;
    // A review this Mac already signed waits only for its push.
    const reason: HeldReason =
      outcome.kind === "rewound" && o.restoreStopped?.includes(scope) ? "restore-stopped" : outcome.kind === "stale-signer" && record.local[scope] !== undefined ? "waiting" : outcome.kind;
    const detail =
      outcome.kind === "stale-signer"
        ? await staleChange(git, scope, outcome)
        : outcome.kind === "tampered" && outcome.at !== null
          ? await changedSince(git, scope, outcome.at, teams)
          : { since: record.updatedAt, by: null, files: [] };
    held.push({ scope, reason, ...detail, clears: CLEARS[reason] });
  }
  return { anchored: true, held, pushWaitsOn };
}
