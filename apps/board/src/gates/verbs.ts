import { existsSync, readFileSync } from 'fs';
import type { Database } from 'bun:sqlite';

import type { Commands, RtResponse, RunDetail } from '@mattstack/rt-client';
import { boardRootFromStatePath } from '../agent-status/emit.ts';
import { writeDoctorState, type DoctorStatus } from '../doctor-state.ts';
import { mrRef } from '../mr-ref.ts';
import { freezeOwner, ownerReceipt } from '../owner-consult.ts';
import { writeReviewState, type ReviewStatus } from '../review-state.ts';
import {
  dbPathForRoot,
  ingestReport,
  openStateDb,
  readByHandle,
  updateByHandle,
} from '../state/index.ts';
import { gateNotifyCopy } from './notify-copy.ts';
import { reviewPostContext } from './review-post-check.ts';
import { domainForKind } from './sweep.ts';

export type GateAnswers = Record<string, string | string[]>;

export interface GateQuestion {
  id: string;
  label: string;
  multi: boolean;
  options: Array<string | { value: string; label: string }>;
  context?: string;
}

/** Thin seam over the rt-client wrappers this CLI drives. A real `io` wires
    the actual `gateAsk`/`gateClose`/`gateWait`/`gateAnswer`/`getRun` exports;
    tests inject fakes shaped the same way. */
export interface GateVerbIo {
  gateClose(
    payload: Commands['gate:close']['payload']
  ): Promise<RtResponse<Commands['gate:close']['data']>>;
  gateAsk(
    payload: Commands['gate:ask']['payload']
  ): Promise<RtResponse<Commands['gate:ask']['data']>>;
  gateWait(
    payload: Commands['gate:wait']['payload']
  ): Promise<RtResponse<Commands['gate:wait']['data']>>;
  gateAnswer(
    payload: Commands['gate:answer']['payload']
  ): Promise<RtResponse<Commands['gate:answer']['data']>>;
  getRun(runId: string): Promise<RtResponse<RunDetail>>;
  now(): number;
}

/** Under the shell tool's own kill timeout (120s default) with margin: a
    `gate wait` invocation must always exit on its own before the tool can
    kill it mid-block, so the wrapper only ever sees clean results. */
export const GATE_WAIT_MAX_MS = 90_000;

/** Parses `--max-ms` from a wait invocation's argv. Absent -> undefined
    (the default window applies). Present, it must carry a finite positive
    number: a NaN or non-positive window would make the deadline unreachable
    and the wait loop unbounded again. */
export function parseWaitMaxMs(argv: string[]): number | undefined {
  const eq = argv.find(a => a.startsWith('--max-ms='));
  const present = eq !== undefined || argv.includes('--max-ms');
  if (!present) return undefined;
  const raw = eq
    ? eq.slice('--max-ms='.length)
    : argv[argv.indexOf('--max-ms') + 1];
  const n = Number(raw);
  if (raw === undefined || raw === '' || !Number.isFinite(n) || n <= 0) {
    throw new Error(
      '--max-ms requires a finite positive number of milliseconds'
    );
  }
  return n;
}

/** The fields every wrapper's state file shares (review/respond/doctor),
    all this module ever needs regardless of which one `<state>` names --
    `gate open`/`wait`/`answer` are one CLI shared by all three wrappers. */
interface GateVerbState {
  responseId?: string;
  mrUrl: string;
  iid: number;
  status: string;
  gateId?: string;
  paneId?: string;
  tabId?: string;
  runStartedAt?: number;
  startedAt: number;
}

/** Every gate verb resolves its db the same way the status CLIs do: from the
    handle itself, so a gate CLI invocation works no matter which board's
    root it was launched under -- there is no ambient default to fall back
    on. */
function openDbForHandle(statePath: string): Database {
  const dbPath = dbPathForRoot(boardRootFromStatePath(statePath));
  if (!existsSync(dbPath)) {
    throw new Error(`no board db at ${dbPath}; stale pre-upgrade handle?`);
  }
  return openStateDb(dbPath, 'cli');
}

function readGateVerbState(
  statePath: string,
  db: Database,
  responseId?: string
): GateVerbState {
  const row = readByHandle(statePath, db) as GateVerbState | null;
  if (!row) {
    throw new Error(
      `no state row for ${statePath}; was this pane launched by a board on this machine?`
    );
  }
  if (row.responseId !== responseId) throw Error('Superseded response');
  return row;
}

export interface GateOpenFile {
  questionsJson: string;
  context?: string;
}

/** Reads `gate open --open-file`: `{"questions": [...], "context"?: <string>}`.
    The file carries what `--questions`/`--context` would, so a gate of any
    size opens without its content riding argv (macOS caps argv near 1 MB). */
export function readGateOpenFile(path: string): GateOpenFile {
  const open = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (
    typeof open !== 'object' ||
    open === null ||
    !Array.isArray((open as { questions?: unknown }).questions)
  ) {
    throw new Error(`${path}: open file needs a "questions" array`);
  }
  const { questions, context } = open as {
    questions: unknown[];
    context?: unknown;
  };
  if (context !== undefined && typeof context !== 'string') {
    throw new Error(`${path}: open file "context" must be a string`);
  }
  return context === undefined
    ? { questionsJson: JSON.stringify(questions) }
    : { questionsJson: JSON.stringify(questions), context };
}

export type GatePresentation = 'form' | 'wait' | 'kit';
export interface GateOpenResult {
  gateId: string;
  presentation: GatePresentation;
}

/** Opens the facility gate for one wrapper round and persists the returned
    id (and the kind it was opened with) onto that wrapper's own state file --
    `gateWait`/`gateAnswer` take only the state path, never the id, so the
    wrapper CLI contract stays unchanged and re-entry after a crash just
    re-reads the file. `kind` picks both the `meta.label` prefix and which
    domain's typed writer merges the patch back in, via the same kind→domain
    map sweep.ts uses -- an unrecognized kind fails loudly rather than
    guessing a writer that would silently drop that domain's own fields on
    merge. The daemon's `gate:ask` picks form-vs-wait and any nudge; this CLI
    only relays what it returns. It never sends the pane's session, so the
    daemon always parks a board gate (presentation wait): the board is where
    an MR gate is answered, and the pane waits on it in the background. */
export async function gateOpen(
  statePath: string,
  kind: string,
  questionsJson: string,
  io: GateVerbIo,
  extras: {
    context?: string;
    responseId?: string;
    worktree?: string;
    plainReason?: string;
    noRunReason?: string;
  } = {}
): Promise<GateOpenResult> {
  const questions = JSON.parse(questionsJson) as GateQuestion[];
  const db = openDbForHandle(statePath);
  const state = readGateVerbState(statePath, db, extras.responseId);
  const domain = domainForKind(kind);
  if (!domain) throw new Error(`gate open: unrecognized kind "${kind}"`);

  const context =
    kind === 'review-post'
      ? await reviewPostContext(
          statePath,
          state.runStartedAt ?? state.startedAt,
          questions,
          extras,
          io.getRun
        )
      : extras.context;

  const origin: NonNullable<Commands['gate:ask']['payload']['origin']> = {
    surface: 'board',
  };
  if (state.tabId) origin.tabId = state.tabId;
  if (extras.worktree) origin.worktree = extras.worktree;

  const ref = mrRef({ iid: state.iid, webUrl: state.mrUrl });
  const receipt =
    kind === 'respond-plan' && state.responseId
      ? ownerReceipt(state.responseId, db)
      : undefined;
  const payload: Commands['gate:ask']['payload'] = {
    subject: `mr:${state.mrUrl}`,
    kind,
    questions,
    meta: {
      label: `${domain} gate ${ref}`,
      ...gateNotifyCopy(kind, ref, questions),
      ...(state.responseId ? { boardResponseId: state.responseId } : {}),
      ...(receipt ? { boardConsultationId: receipt.id } : {}),
    },
    origin,
  };
  if (state.paneId) payload.paneId = state.paneId;
  if (context !== undefined) payload.context = context;

  const res = await io.gateAsk(payload);
  if (!res.ok || !res.data)
    throw new Error(`gate:ask failed: ${res.error ?? 'unknown error'}`);

  if (domain === 'review') {
    writeReviewState(
      statePath,
      {
        status: state.status as ReviewStatus,
        gateId: res.data.id,
        gateKind: kind,
      },
      Date.now(),
      db
    );
  } else if (domain === 'respond') {
    const updated = updateByHandle(
      statePath,
      { gateId: res.data.id, gateKind: kind },
      Date.now(),
      db,
      { responseId: state.responseId }
    );
    if (!updated) {
      // The daemon may have opened this gate while the new pane was still
      // registering. Close only the id returned by this ask, never the
      // replacement's current gate. A close failure must still take Gone.
      try {
        const closed = await io.gateClose({
          id: res.data.id,
          reason: 'superseded',
        });
        if (!closed.ok)
          console.error(
            'Could not close superseded gate',
            res.data.id,
            closed.error
          );
      } catch (err) {
        console.error('Could not close superseded gate', res.data.id, err);
      }
      throw Error('Superseded response');
    }
    if (kind === 'respond-plan' && state.responseId)
      freezeOwner(state.responseId, res.data.id, db, receipt);
  } else {
    const at = Date.now();
    writeDoctorState(
      statePath,
      {
        status: state.status as DoctorStatus,
        gateId: res.data.id,
        gateKind: kind,
        gateOpenedAt: at,
      },
      at,
      db
    );
  }

  // Only once the gate is open and recorded: a re-raise whose open fails
  // restores the report files, so the board must not keep serving the
  // revision, and a failure here must not report the open gate as failed.
  try {
    ingestReport(
      statePath,
      db,
      domain === 'respond' ? { responseId: state.responseId } : undefined
    );
  } catch (err) {
    console.error(`report ingestion failed: ${String(err)}`);
  }

  return {
    gateId: res.data.id,
    presentation: res.data.presentation,
  };
}

export type GateWaitResult =
  | { status: 'answered'; answers: GateAnswers; by: string; answeredAt: number }
  | { status: 'pending' };

/** Registry-status-first: the facility's own `gate:wait` returns immediately
    on an already-answered/closed gate, so a re-entering wrapper (crash,
    resume) never re-blocks on a decision that already landed. A `timeout`
    re-enters the wait until `maxMs` has elapsed, then returns `pending` --
    a bounded invocation exits cleanly before the caller's shell tool can
    kill the process mid-wait, and the answer is registry state, so a
    re-run resumes exactly where this one left off. `closed` (superseded,
    abandoned, pruned) surfaces as a clean terminal error. */
export async function gateWait(
  statePath: string,
  io: GateVerbIo,
  maxMs: number = GATE_WAIT_MAX_MS,
  extras: { sessionId?: string; responseId?: string } = {}
): Promise<GateWaitResult> {
  const db = openDbForHandle(statePath);
  const state = readGateVerbState(statePath, db, extras.responseId);
  if (!state.gateId) throw new Error(`no gate open for ${state.mrUrl}`);
  const deadline = io.now() + maxMs;

  for (;;) {
    // The remaining budget rides into the facility wait itself (`waitMs`),
    // so a single long-poll can never overshoot the window -- the deadline
    // is enforced inside the poll, not just between polls.
    const remaining = deadline - io.now();
    if (remaining <= 0) return { status: 'pending' };
    const payload: Commands['gate:wait']['payload'] = {
      id: state.gateId,
      waitMs: remaining,
    };
    if (extras.sessionId) payload.sessionId = extras.sessionId;
    const res = await io.gateWait(payload);
    if (
      extras.responseId &&
      readGateVerbState(statePath, db, extras.responseId).gateId !==
        state.gateId
    )
      throw Error('Superseded response gate');
    if (!res.ok || !res.data)
      throw new Error(`gate:wait failed: ${res.error ?? 'unknown error'}`);

    if (res.data.status === 'timeout') continue;
    if (res.data.status === 'closed') {
      throw new Error(
        `gate ${state.gateId} closed (${res.data.row.closedReason ?? 'unknown reason'}) before being answered`
      );
    }

    const answer = res.data.row.answer;
    if (!answer)
      throw new Error(
        `gate ${state.gateId} reported answered with no answer on the row`
      );
    return {
      status: 'answered',
      answers: answer.answers as GateAnswers,
      by: answer.by,
      answeredAt: answer.answeredAt,
    };
  }
}

/** In-pane escape hatch: a human answered the wrapper conversationally rather
    than through the board UI. The facility's `gate:answer` is the single CAS
    arbiter, so a lost race is a defined outcome, not an error -- the
    rejection payload carries the winning row's answer and the caller (bin/
    gate.ts) proceeds on it rather than treating the loss as a failure. */
export async function gateAnswer(
  statePath: string,
  answersJson: string,
  by: 'pane',
  io: GateVerbIo,
  responseId?: string
): Promise<{
  conflict: boolean;
  answers: GateAnswers;
  by: string;
  answeredAt: number;
}> {
  const answers = JSON.parse(answersJson) as GateAnswers;
  const state = readGateVerbState(
    statePath,
    openDbForHandle(statePath),
    responseId
  );
  if (!state.gateId) throw new Error(`no gate open for ${state.mrUrl}`);

  const res = await io.gateAnswer({ id: state.gateId, answers, by });
  if (!res.ok || !res.data)
    throw new Error(`gate:answer failed: ${res.error ?? 'unknown error'}`);

  const winner = res.data.row.answer;
  if (!winner)
    throw new Error(
      `gate ${state.gateId} answer accepted but row carries no answer`
    );

  return {
    conflict: res.data.conflict === true,
    answers: winner.answers as GateAnswers,
    by: winner.by,
    answeredAt: winner.answeredAt,
  };
}
