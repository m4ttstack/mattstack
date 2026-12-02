/**
 * The forge's own record of pushes to a branch (GitHub's repository
 * activity, GitLab's pushed events), read newest first. Only the record's
 * order counts, never its dates or a commit's: authors set dates and clocks
 * drift.
 */

import type { Probes } from "../../setup/probes.ts";
import { pagedList } from "../forge-access.ts";
import { failureKind, forgeCall, repoPath, type ForgeRef } from "./forge-call.ts";
import type { Access } from "./types.ts";

/** `incomplete`: a GitLab push event that names no single ref (a bulk push), which may have moved this branch. */
type Push = { tip: string; pusher: string | null } | { incomplete: true };

const ZERO = /^0+$/;

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

const PER_PAGE = 100;
/** 5,000 entries: on GitLab every branch's pushes count, since its events cannot be asked for one branch. A longer record before the answer reads unknown. */
const MAX_PAGES = 50;

type Visit = (push: Push) => Promise<boolean>;
type ScanEnd = "stopped" | "exhausted" | "unknown" | "unreadable";

function toPush(ref: ForgeRef, branch: string, row: Record<string, unknown>): Push | null {
  if (ref.provider === "github") {
    const tip = str(row.after);
    if (tip === null || ZERO.test(tip)) return null;
    // GitHub's activity entries name the pusher as `actor`; some carry `pusher` too, which wins when present.
    return { tip, pusher: str((row.pusher as { login?: unknown } | null)?.login) ?? str((row.actor as { login?: unknown } | null)?.login) };
  }
  const data = row.push_data as { commit_to?: unknown; ref?: unknown; ref_type?: unknown; action?: unknown } | null;
  if (!data || (data.ref_type !== undefined && data.ref_type !== null && data.ref_type !== "branch")) return null;
  // A deletion, bulk or named, never sets a tip.
  if (data.action === "removed") return null;
  if (data.ref === null || data.ref === undefined) return { incomplete: true };
  if (data.ref !== branch) return null;
  const tip = str(data.commit_to);
  if (tip === null || ZERO.test(tip)) return null;
  return { tip, pusher: str(row.author_username) ?? str((row.author as { username?: unknown } | null)?.username) };
}

/** One page: its rows and, on GitHub, the query of the next page (from the Link header). */
async function readPage(p: Probes, ref: ForgeRef, query: string): Promise<{ rows: Record<string, unknown>[]; next: string | null } | "unknown" | "unreadable"> {
  if (ref.provider === "github") {
    const r = await forgeCall(p, ref, { method: "GET", path: `${repoPath(ref)}/activity?${query}`, include: true });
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

/** A branch's push record, read a page at a time and kept, so later scans replay the pages already read before fetching more. */
export interface PushRecord {
  scan(visit: Visit): Promise<ScanEnd>;
}

export function createPushRecord(p: Probes, ref: ForgeRef, branch: string): PushRecord {
  const pages: Push[][] = [];
  let next: string | null =
    ref.provider === "github" ? `ref=${encodeURIComponent(`refs/heads/${branch}`)}&per_page=${PER_PAGE}` : `action=pushed&per_page=${PER_PAGE}&page=1`;
  let fetching: Promise<"more" | "ended" | "unknown" | "unreadable"> | null = null;

  async function fetchPage(): Promise<"more" | "ended" | "unknown" | "unreadable"> {
    if (next === null || pages.length >= MAX_PAGES) return "ended";
    const read = await readPage(p, ref, next);
    if (typeof read === "string") return read;
    pages.push(read.rows.flatMap((row) => toPush(ref, branch, row) ?? []));
    if (ref.provider === "github") next = read.next;
    else next = read.rows.length < PER_PAGE ? null : `action=pushed&per_page=${PER_PAGE}&page=${pages.length + 1}`;
    return "more";
  }

  return {
    async scan(visit) {
      for (let page = 0; ; page++) {
        if (page >= pages.length) {
          // One fetch at a time, so concurrent scans share each page; a failed fetch is not kept.
          fetching ??= fetchPage().finally(() => (fetching = null));
          const got = await fetching;
          if (got === "ended") return "exhausted";
          if (got !== "more") return got;
          if (page >= pages.length) return "unknown";
        }
        for (const push of pages[page]!) if (await visit(push)) return "stopped";
      }
    },
  };
}

/**
 * Whether `commit` was ever the branch's tip, reading back to the first push
 * whose tip is `since` or an ancestor of it. Reaching that push without
 * seeing `commit` is no, unless a GitLab bulk push event lay on the way;
 * running out of record first is unknown, and so is an `isAncestor` that
 * throws.
 */
export async function wasBranchTip(
  p: Probes,
  ref: ForgeRef,
  branch: string,
  commit: string,
  o: { since: string; isAncestor: (a: string, b: string) => Promise<boolean>; record?: PushRecord },
): Promise<Access> {
  let answer: Access = "unknown";
  let crossedIncomplete = false;
  const end = await (o.record ?? createPushRecord(p, ref, branch)).scan(async (push) => {
    if ("incomplete" in push) {
      crossedIncomplete = true;
      return false;
    }
    if (push.tip === commit) {
      answer = "yes";
      return true;
    }
    let atSince: boolean;
    try {
      atSince = push.tip === o.since || (await o.isAncestor(push.tip, o.since));
    } catch {
      // Passing this push could reach an older one and answer yes from outside the window.
      answer = "unknown";
      return true;
    }
    // A bulk push between here and the newest entry may have set this branch to `commit` with no trace of it.
    if (atSince) answer = crossedIncomplete ? "unknown" : "no";
    return atSince;
  });
  if (end === "unknown" || end === "unreadable") return end;
  return end === "stopped" ? answer : "unknown";
}

export async function pusherOf(p: Probes, ref: ForgeRef, branch: string, commit: string, record?: PushRecord): Promise<string | null> {
  let pusher: string | null = null;
  await (record ?? createPushRecord(p, ref, branch)).scan(async (push) => {
    if ("incomplete" in push || push.tip !== commit) return false;
    pusher = push.pusher;
    return true;
  });
  return pusher;
}
