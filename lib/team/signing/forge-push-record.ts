/**
 * The forge's own record of pushes to a branch (GitHub's repository
 * activity, GitLab's pushed events), read newest first. Only the record's
 * order counts, never its dates or a commit's: authors set dates and clocks
 * drift.
 */

import type { Probes } from "../../setup/probes.ts";
import { pagedList } from "../forge-access.ts";
import { cliOf, failureKind, forgeCall, repoPath, type ForgeRef } from "./forge-call.ts";
import type { Access } from "./plan1-interim.ts";

type Push = { tip: string; pusher: string | null };

const ZERO = /^0+$/;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/** The branch's pushes, newest first, or why the record could not be read. */
async function pushRecord(p: Probes, ref: ForgeRef, branch: string): Promise<Push[] | "unknown" | "unreadable"> {
  const path =
    ref.provider === "github"
      ? `${repoPath(ref)}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=100`
      : `${repoPath(ref)}/events?action=pushed&per_page=100`;
  const r = await forgeCall(p, ref, { method: "GET", path, paginate: true });
  if (r.code !== 0) return failureKind(r) === "transient" ? "unknown" : "unreadable";
  const rows = pagedList(r.stdout, cliOf(ref));
  if (rows === null) return "unknown";
  const pushes: Push[] = [];
  for (const row of rows) {
    if (ref.provider === "github") {
      const tip = str(row.after);
      if (tip === null || ZERO.test(tip)) continue;
      pushes.push({ tip, pusher: str((row.actor as { login?: unknown } | null)?.login) });
    } else {
      const data = row.push_data as { commit_to?: unknown; ref?: unknown; ref_type?: unknown } | null;
      if (!data || data.ref_type !== "branch" || data.ref !== branch) continue;
      const tip = str(data.commit_to);
      if (tip === null || ZERO.test(tip)) continue;
      pushes.push({ tip, pusher: str(row.author_username) ?? str((row.author as { username?: unknown } | null)?.username) });
    }
  }
  return pushes;
}

/**
 * Whether `commit` was ever the branch's tip, reading back to the first push
 * whose tip is `since` or an ancestor of it. Reaching that push without
 * seeing `commit` is no; running out of record first is unknown.
 */
export async function wasBranchTip(
  p: Probes,
  ref: ForgeRef,
  branch: string,
  commit: string,
  o: { since: string; isAncestor: (a: string, b: string) => Promise<boolean> },
): Promise<Access> {
  const record = await pushRecord(p, ref, branch);
  if (!Array.isArray(record)) return record;
  for (const push of record) {
    if (push.tip === commit) return "yes";
    if (push.tip === o.since || (await o.isAncestor(push.tip, o.since))) return "no";
  }
  return "unknown";
}

export async function pusherOf(p: Probes, ref: ForgeRef, branch: string, commit: string): Promise<string | null> {
  const record = await pushRecord(p, ref, branch);
  if (!Array.isArray(record)) return null;
  return record.find((push) => push.tip === commit)?.pusher ?? null;
}
