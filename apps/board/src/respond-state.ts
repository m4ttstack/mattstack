import { Database } from 'bun:sqlite';

import type { RespondStatus } from './respond-outcome.ts';
import {
  getStateDb,
  insertAgentState,
  mintHandle,
  pruneStates,
  readReport,
  readStates,
  reportPathForHandle,
  updateByHandle,
  type PaneClearable,
} from './state/index.ts';

/**
 * Response-to-review lifecycle. The board owns "queued" (from POST /respond);
 * the skill emits the middle states as it works and "done" or "error" at the end.
 */
export type { RespondStatus };

export interface RespondState {
  responseId?: string;
  responseRepo?: string;
  mrUrl: string;
  iid: number;
  status: RespondStatus;
  message?: string;
  /** Unresolved human threads the run set out to answer, how many of those
      actually got a reply posted, and how many had their reply deliberately
      withheld at the posting gate. The board derives the terminal outcome
      from the trio (see respondOutcome); absent counts mean a run that never
      reported them. */
  posted?: number;
  threads?: number;
  held?: number;
  /** The round the wrapper is currently on (1 on its first delegation to the
      domain skill, one more per `revise` re-adjudication) -- recorded via the
      status CLI's `--round` flag so a resumed pane, whose own conversation is
      gone, can recover it instead of guessing 1. Absent on a state written
      before this field existed. */
  round?: number;
  /** Username this run answers; absent on rows written before per-person
      responses. */
  person?: string;
  /** This person's response round for this run, from recordRespondRound. */
  responseRound?: number;
  /** The herdr tab the pane runs in; not a board tab (see boardTabId). */
  tabId?: string;
  /** The board tab the launch came from, "" for one with none (a peer's ask).
      A gate resume and a reopen resolve the pack from it. */
  boardTabId?: string;
  workspaceId?: string;
  /** Claude Code session id, captured by the status CLI. Lets the board
      relaunch the same conversation via `claude --resume <sessionId>`
      (see launchLegacyResume) when no agentId is on file. */
  sessionId?: string;
  /** rt agent record id from the launch/resume result. When present, a resume
      goes through resumeAgentPane instead of the legacy claude --resume path. */
  agentId?: string;
  /** rt herdr pane id the agent landed in, from the launch/resume result. */
  paneId?: string;
  /** Facility gate id from the most recent `gate open`, so `gate wait` /
      `gate answer` can find it by state path alone. */
  gateId?: string;
  /** The kind `gateId` was opened with, any respond-domain kind -- the
      wrapper's own re-entry reads this to know what a `--resumed-gate` id
      names. */
  gateKind?: string;
  /** Id of the gate the board has already resumed a parked-then-answered
      session for -- the exactly-once dedup marker (see gates/resume.ts). */
  resumedGateId?: string;
  /** Stamp of the last operator reopen of a finished pane, written with the
      SAME clock value the write's updatedAt gets. See ReviewState's own
      reopenedAt for the sweep-exemption contract, which this mirrors. */
  reopenedAt?: number;
  /** See ReviewState's resumedAt, which this mirrors. */
  resumedAt?: number;
  /** Stamp of the operator dismissing this lane's line from the row. While
      it is at least as new as `updatedAt` the row skips the lane entirely;
      any later write (a relaunch, the pane's own status CLI) outranks it and
      the lane speaks again. Never clears a thing: the run stays readable. */
  dismissedAt?: number;
  /** True when the launch resolved no pack and ran mattstack's generic
      skill. Every launch and resume that resolves a skill rewrites it, so
      choosing a pack clears it; only a promptless reopen leaves it as it was. */
  noPack?: boolean;
  /** Latch discussion ids the developer ticked at the respond-post gate for a
      re-review once posting finishes; empty or absent means none. A fresh
      launch writes [] so a stale pick never fires on the next run. */
  pendingReReview?: string[];
  startedAt: number;
  updatedAt: number;
  /** Whether the fill has written its adjudication (verdict table + drafted
      replies) yet. Computed at read time from the db report column; never
      persisted to the state JSON. See ReviewState's own reportReady, which
      this mirrors byte-for-byte. */
  reportReady?: boolean;
}

export function respondFilePath(mrUrl: string): string {
  return mintHandle('respond', mrUrl);
}

/** The written adjudication markdown for an MR, or null if the fill hasn't
    saved one yet. See readReviewReport, which this mirrors byte-for-byte. */
export function readRespondReport(
  mrUrl: string,
  db: Database = getStateDb()
): string | null {
  return readReport('respond', mrUrl, db);
}

/** Sibling markdown file holding the fill's adjudication table and
    drafted/finalized replies, derived from the handle so the server and the
    respond wrapper resolve the same location without passing it around.
    See reviewReportPath (review-state.ts), which this mirrors byte-for-byte. */
export function respondReportPath(handle: string): string {
  return reportPathForHandle(handle);
}

/** A respond write. `person`, `responseRound` and `gateId` also take null,
    which removes them: a fresh launch must not inherit the person a prior
    run answered, nor a parked gate that would resume it. */
export type RespondPatch = PaneClearable<
  Omit<
    RespondState,
    'person' | 'responseRound' | 'gateId' | 'responseId' | 'responseRepo'
  >
> & {
  status: RespondStatus;
  responseId?: string | null;
  responseRepo?: string | null;
  person?: string | null;
  responseRound?: number | null;
  gateId?: string | null;
};

export function writeRespondState(
  handle: string,
  patch: RespondPatch,
  now: number = Date.now(),
  db: Database = getStateDb()
): RespondState {
  const updated = updateByHandle(handle, patch, now, db);
  if (updated) return updated as RespondState;
  if (patch.mrUrl === undefined || patch.iid === undefined) {
    throw new Error(
      `respond state write with no prior row and no identity: ${handle}`
    );
  }
  const next: RespondState = {
    responseId: patch.responseId ?? undefined,
    responseRepo: patch.responseRepo ?? undefined,
    mrUrl: patch.mrUrl,
    iid: patch.iid,
    status: patch.status,
    message: patch.message,
    posted: patch.posted,
    threads: patch.threads,
    held: patch.held,
    round: patch.round,
    person: patch.person ?? undefined,
    responseRound: patch.responseRound ?? undefined,
    tabId: patch.tabId ?? undefined,
    boardTabId: patch.boardTabId,
    workspaceId: patch.workspaceId ?? undefined,
    sessionId: patch.sessionId ?? undefined,
    agentId: patch.agentId ?? undefined,
    paneId: patch.paneId ?? undefined,
    gateId: patch.gateId ?? undefined,
    gateKind: patch.gateKind,
    resumedGateId: patch.resumedGateId,
    reopenedAt: patch.reopenedAt,
    dismissedAt: patch.dismissedAt,
    noPack: patch.noPack,
    pendingReReview: patch.pendingReReview,
    startedAt: now,
    updatedAt: now,
  };
  insertAgentState('respond', patch.mrUrl, patch.iid, next, handle, db);
  return next;
}

/** The extra fields a respond resume's dispatch prompt carries beyond the
    kind-generic ones (`--resumed-gate`/`--resumed-gate-kind`) -- mirrors
    doctorResumeDispatchFields (doctor-state.ts). `round` rides the resume
    prompt as `--round <n>` so the fresh pane's wrapper can recover the round
    its own conversation would otherwise have known from delegating it.
    `person` rides as `--person <username>` so a resumed `revise` still
    answers only that person. */
export function respondResumeDispatchFields(
  state: Pick<RespondState, 'round' | 'person' | 'responseId'> | undefined
): { round?: number; person?: string; responseId?: string } {
  return {
    ...(state?.responseId ? { responseId: state.responseId } : {}),
    round: state?.round,
    person: state?.person,
  };
}

/** The extra fields a FRESH respond launch's dispatch prompt carries: when a
    prior run on this MR (e.g. an earlier round-2 pass) recorded a round, the
    next fresh delegation is one more than that, not round 1 -- otherwise the
    wrapper's own "1, then +1 per revise" rule (SKILL.md step 2) restarts at 1
    on every new run and every gate header chip reads round 1 forever. Absent
    prior round (no prior run, or one that predates this field) omits the
    flag, same as respondResumeDispatchFields. */
export function respondFreshDispatchFields(
  state: Pick<RespondState, 'round'> | undefined,
  responseRound?: number,
  person?: string,
  responseId?: string
): { round?: number; person?: string; responseId?: string } {
  const ref = responseId ? { responseId } : {};
  if (responseRound !== undefined)
    return { ...ref, round: responseRound, person };
  return {
    ...ref,
    round: state?.round !== undefined ? state.round + 1 : undefined,
    person,
  };
}

export function readRespondStates(
  db: Database = getStateDb()
): Map<string, RespondState> {
  return readStates('respond', db) as Map<string, RespondState>;
}

/** Drop respond states whose MR has left the board (kept while the MR is shown).
    See pruneReviewStates for the rationale and the healthy-snapshot gate. */
export function pruneRespondStates(
  keepUrls: ReadonlySet<string>,
  db: Database = getStateDb()
): void {
  pruneStates('respond', keepUrls, db);
}

/** Attach each MR's respond state (matched by webUrl) as a `respond` field. */
export function attachResponds<T extends { webUrl?: string | null }>(
  mrs: T[],
  responds: Map<string, RespondState>
): Array<T & { respond?: RespondState }> {
  return mrs.map(mr =>
    mr.webUrl && responds.has(mr.webUrl)
      ? { ...mr, respond: responds.get(mr.webUrl) }
      : mr
  );
}

export function parseRespondRequestBody(
  body: unknown
): { mrUrl: string; iid: number; person?: string } | null {
  if (!body || typeof body !== 'object') return null;
  const { mrUrl, iid, person } = body as {
    mrUrl?: unknown;
    iid?: unknown;
    person?: unknown;
  };
  if (typeof mrUrl !== 'string' || !mrUrl) return null;
  if (typeof iid !== 'number' || !Number.isFinite(iid)) return null;
  if (person === undefined) return { mrUrl, iid };
  if (typeof person !== 'string' || !person) return null;
  return { mrUrl, iid, person };
}
