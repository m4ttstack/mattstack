/**
 * The forge's own record of pushes to a branch (GitHub's repository
 * activity, GitLab's pushed events), read newest first. Only the record's
 * order counts, never its dates or a commit's: authors set dates and clocks
 * drift.
 */

import type { Probes } from "../../setup/probes.ts";
import { FORGE_API_TIMEOUT_MS, pagedList } from "../forge-access.ts";
import { forgeArgv, forgeAuthEnv } from "../forge.ts";
import { failureKind, forgeCall, repoPath, type ForgeRef } from "./forge-call.ts";
import type { Access } from "./plan1-interim.ts";

type Push = { tip: string; pusher: string | null };

const ZERO = /^0+$/;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

const PER_PAGE = 100;
/** 5,000 pushes. A record longer than that before the answer reads unknown. */
const MAX_PAGES = 50;

type Visit = (push: Push) => Promise<boolean>;
type ScanEnd = "stopped" | "exhausted" | "unknown" | "unreadable";

function toPush(ref: ForgeRef, branch: string, row: Record<string, unknown>): Push | null {
  if (ref.provider === "github") {
    const tip = str(row.after);
    if (tip === null || ZERO.test(tip)) return null;
    return { tip, pusher: str((row.actor as { login?: unknown } | null)?.login) };
  }
  const data = row.push_data as { commit_to?: unknown; ref?: unknown; ref_type?: unknown } | null;
  if (!data || data.ref_type !== "branch" || data.ref !== branch) return null;
  const tip = str(data.commit_to);
  if (tip === null || ZERO.test(tip)) return null;
  return { tip, pusher: str(row.author_username) ?? str((row.author as { username?: unknown } | null)?.username) };
}

/** One page: its rows and, on GitHub, the query of the next page (from the Link header). */
async function readPage(p: Probes, ref: ForgeRef, query: string): Promise<{ rows: Record<string, unknown>[]; next: string | null } | "unknown" | "unreadable"> {
  if (ref.provider === "github") {
    const argv = [...forgeArgv(p, "gh"), "api", "-i", "-X", "GET", `${repoPath(ref)}/activity?${query}`];
    const env = forgeAuthEnv(ref.provider, ref.host, ref.token);
    const r = await p.exec(argv, { ...(env ? { env } : {}), timeoutMs: FORGE_API_TIMEOUT_MS });
    if (r.code !== 0) return failureKind(r) === "transient" ? "unknown" : "unreadable";
    const split = /\r?\n\r?\n/.exec(r.stdout);
    if (!split) return "unknown";
    const head = r.stdout.slice(0, split.index);
    const rows = pagedList(`[${r.stdout.slice(split.index + split[0].length)}]`, "gh");
    if (rows === null) return "unknown";
    const link = /^link:(.*)$/im.exec(head)?.[1] ?? "";
    const nextUrl = /<([^>]+)>\s*;\s*rel="next"/.exec(link)?.[1];
    let next: string | null = null;
    if (nextUrl) {
      try {
        next = new URL(nextUrl).search.slice(1) || null;
      } catch {
        return "unknown";
      }
    }
    return { rows, next };
  }
  const r = await forgeCall(p, ref, { method: "GET", path: `${repoPath(ref)}/events?${query}` });
  if (r.code !== 0) return failureKind(r) === "transient" ? "unknown" : "unreadable";
  const rows = pagedList(r.stdout, "glab");
  if (rows === null) return "unknown";
  return { rows, next: null };
}

/**
 * Walks the branch's pushes newest first, a page at a time, until `visit`
 * says stop. Each page is its own call with its own timeout, and no page
 * past the one that settles the answer is fetched.
 */
async function scanRecord(p: Probes, ref: ForgeRef, branch: string, visit: Visit): Promise<ScanEnd> {
  let query: string | null =
    ref.provider === "github" ? `ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=${PER_PAGE}` : `action=pushed&per_page=${PER_PAGE}&page=1`;
  for (let page = 1; page <= MAX_PAGES && query !== null; page++) {
    const read = await readPage(p, ref, query);
    if (typeof read === "string") return read;
    for (const row of read.rows) {
      const push = toPush(ref, branch, row);
      if (push && (await visit(push))) return "stopped";
    }
    if (ref.provider === "github") query = read.next;
    else query = read.rows.length < PER_PAGE ? null : `action=pushed&per_page=${PER_PAGE}&page=${page + 1}`;
  }
  return "exhausted";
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
  let answer: Access = "unknown";
  const end = await scanRecord(p, ref, branch, async (push) => {
    if (push.tip === commit) {
      answer = "yes";
      return true;
    }
    let atSince: boolean;
    try {
      atSince = push.tip === o.since || (await o.isAncestor(push.tip, o.since));
    } catch {
      // A tip this clone cannot read (pushed, then force-pushed away) is no ancestor of `since`, whose history it holds.
      atSince = false;
    }
    if (atSince) answer = "no";
    return atSince;
  });
  if (end === "unknown" || end === "unreadable") return end;
  return end === "stopped" ? answer : "unknown";
}

export async function pusherOf(p: Probes, ref: ForgeRef, branch: string, commit: string): Promise<string | null> {
  let pusher: string | null = null;
  await scanRecord(p, ref, branch, async (push) => {
    if (push.tip !== commit) return false;
    pusher = push.pusher;
    return true;
  });
  return pusher;
}
