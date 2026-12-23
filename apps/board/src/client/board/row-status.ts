/** The row's state, on two lines. Line 0's pill is GitLab's review axis
    (needs review, N/M approved, approved, changes requested). Line 3 is
    the move: every source on the row (gates, the executor, the three
    lanes, peers, humans) offers a candidate, the hottest one becomes the
    line, the rest fold into "+N active", and a row with no candidate at
    all reads its standing state for whoever the board's seat is. The
    pill and the line may name the same fact ("changes requested" twice):
    one is where the MR is, the other is what to do about it. */
import { domainForKind } from '@mattstack/gate-kit';
import type { BoardMR } from '../../data.ts';
import { hasChangesRequested } from '../../data.ts';
import { doctorGoneQuiet } from '../../doctor-quiet.ts';
import { isLoginGate } from '../../gates/login.ts';
import { isFreshPeerReview } from '../../peer/presence.ts';
import { respondOutcome } from '../../respond-outcome.ts';
import { reviewHeldStanding } from '../../review-held.ts';
import { approvalSlots, isOwnMr, statusBucket } from '../../view.ts';
import type {
  BoardMRWithReview,
  DoctorStatus,
  DraftInfo,
  ReviewStatus,
} from '../types.ts';
import { joinBullet } from './bullet.ts';
import {
  activeReviewers,
  ago,
  DOCTOR_LABEL,
  doctorInterrupted,
  draftKey,
  laneInterrupted,
  RESPOND_ACTIVE,
  respondChoiceLabel,
  respondChoices,
  roundSuffix,
} from './format.ts';
import { parseGateCtx } from './gate-ctx.ts';
import { mrPeople, type People } from './people.ts';

export { reviewHeldStanding };

type Tone = 'bad' | 'warn' | 'work' | 'go' | 'quiet' | 'clear';

export type VerbKind =
  | 'proceed'
  | 'resume'
  | 'redo'
  | 'clear'
  | 'answer'
  | 'read-review'
  | 'read-respond'
  | 'resume-respond'
  | 'focus'
  | 'launch-review'
  | 'launch-respond'
  | 'restart-respond'
  | 'call-doctor'
  | 're-review'
  | 'read-note'
  | 'view-peer'
  | 'dismiss'
  | 'open-mr'
  | 'merge';

export interface Verb {
  kind: VerbKind;
  label: string;
  gateId?: string;
  domain?: 'review' | 'respond' | 'doctor';
  agentId?: string;
  draft?: DraftInfo;
  /** A respond verb's target: the username the launch answers. */
  person?: string;
}

/** Which part of the board made an offer; "+N more" names it beside each. */
export type CandidateSource =
  'Decision' | 'Agent' | 'Review' | 'Respond' | 'Doctor' | 'People' | 'MR';

/** One source's offer for the status line. */
export interface Candidate {
  tone: Tone;
  word: string;
  source?: CandidateSource;
  detail?: string;
  spin?: boolean | 'cloud';
  /** Ranks the line as this tone instead of its own: a peer's live review
      of the author's MR leads the row while reading quiet. */
  rankAs?: Tone;
  /** The lane's launch ran the generic skill because no pack was chosen. */
  noPack?: true;
  /** A finished run's note: a repair the MR needs outranks it. */
  settled?: true;
  /** The author's repair (a rebase, a ci fix), which outranks settled notes. */
  repair?: true;
  /** When the lane last wrote this line; between two equal-ranked lines
      that both carry one, the newer leads the row. */
  at?: number;
  /** A local sync's saved output: the word opens it, and streamed lines
      join it while the sync runs. */
  syncLog?: readonly string[];
  verbs: Verb[];
}

export interface RowStatus {
  line: Candidate;
  more: Candidate[];
  bar: 'bad' | 'warn' | null;
}

/** Shared with the decision queue's stuck/unassigned face so the row and
    the queue card never drift on wording. */
export const DELIVERY_STUCK_MESSAGE = "pane didn't pick up the answer";
export const EXECUTION_UNASSIGNED_MESSAGE = 'answered, no pane to execute';

// ── line 0: the pill ────────────────────────────────────────────────────────

/** The pill's tooltip: every merge blocker GitLab reports, or the good news. */
export function statusReasons(mr: BoardMR): string {
  const b = mr.blockers;
  if (!b.any) return 'ready to merge';
  const reasons: string[] = [];
  if (b.isDraft) reasons.push('marked as draft');
  if (b.hasConflicts) reasons.push('merge conflicts with target branch');
  if (b.needsRebase) reasons.push('source branch needs a rebase');
  if (b.pipelineFailing) reasons.push('pipeline is failing');
  if (b.pipelineRunning) reasons.push('pipeline still running');
  if (b.awaitingApprovals) {
    const slots = approvalSlots(mr);
    reasons.push(
      slots
        ? `awaiting approvals (${slots.filled}/${slots.required})`
        : 'awaiting approvals'
    );
  }
  if (b.hasUnresolvedDiscussions)
    reasons.push(`unresolved discussions (${mr.unresolvedThreads})`);
  if (b.hasMergeError)
    reasons.push(`merge error: ${b.mergeError ?? 'unknown'}`);
  return reasons.length
    ? `blocked:\n${reasons.map(r => `• ${r}`).join('\n')}`
    : 'blocked';
}

export type PillHue = 'red' | 'green' | 'cyan' | 'amber' | 'accent' | 'purple';

const PILL_HUE: Record<string, PillHue> = {
  'changes requested': 'red',
  approved: 'green',
  commented: 'accent',
  'comments resolved': 'purple',
  'needs review': 'amber',
};

/** A status group's hue: the same one its rows' pills wear, so the group's
    header band matches every badge beneath it. */
export function statusGroupHue(label: string): PillHue | undefined {
  return PILL_HUE[label];
}

const REVIEW_GROUP_HUE: Record<string, PillHue> = {
  reviewing: 'purple',
  queued: 'cyan',
  'review ready': 'green',
  'review failed': 'red',
};

/** A review-grouping group's hue, keyed to the board-launched review's
    state; "not reviewed" stays neutral. */
export function reviewGroupHue(label: string): PillHue | undefined {
  return REVIEW_GROUP_HUE[label];
}

/** The pill's phrase: GitLab's review state, read off the very bucket the
    status grouping uses, so a row's badge can never contradict the header it
    sits under. Mechanical blockers stay flags beside it, and how far the
    approvals have got refines the untouched state rather than replacing it. */
export function statusPhrase(mr: BoardMR): { text: string; hue: PillHue } {
  const { label } = statusBucket(mr);
  const slots = approvalSlots(mr);
  if (
    label === 'needs review' &&
    slots &&
    slots.required > 0 &&
    slots.filled > 0
  )
    return { text: `${slots.filled}/${slots.required} approved`, hue: 'cyan' };
  return { text: label, hue: PILL_HUE[label] ?? 'amber' };
}

/** The MR in a few words, for a help request about it: its review state,
    then whatever the board's agents are doing or last did. */
export function helpState(mr: BoardMRWithReview): string {
  const lanes = [
    ['review', mr.review?.status],
    ['respond', mr.respond?.status],
    ['doctor', mr.doctor?.status],
  ] as const;
  return [
    statusPhrase(mr).text,
    ...lanes.filter(([, s]) => s).map(([lane, s]) => `${lane} ${s}`),
  ].join(', ');
}

// ── line 3: the candidates ──────────────────────────────────────────────────

const REVIEW_IN_FLIGHT = new Set<ReviewStatus>(['queued', 'reviewing']);
const DOCTOR_WORKING = new Set<DoctorStatus>([
  'forge-rebasing',
  'syncing',
  'diagnosing',
  'rebasing',
  'fixing',
  'watching',
]);

type Resolved = ReadonlyMap<string, 'posted' | 'dismissed'>;

function agoMs(ms: number | undefined, now: number): string | undefined {
  if (!ms) return undefined;
  return `${ago(new Date(ms).toISOString(), now)} ago`;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

const MERGE: Verb = { kind: 'merge', label: 'merge' };

/** GitLab is merging, or the board just asked it to (optimistic.ts's
    overlayMerging): the MR is on its way off the board, so nothing else on
    the row is worth saying and nothing is worth clicking. */
const MERGING: Candidate = {
  tone: 'work',
  word: 'merging…',
  spin: true,
  verbs: [],
};

/** The seat's own MR, approved, unblocked, and GitLab's merge button up and
    idle: the same button the row menu's merge item reads, plus the blockers,
    because glance enables the button optimistically while GitLab is still
    re-checking mergeability. */
function canMerge(mr: BoardMRWithReview, self: string | null): boolean {
  const button = mr.mergeButton;
  return (
    self !== null &&
    mr.author.username === self &&
    mr.reviews.isApproved &&
    !mr.blockers.any &&
    button.visible &&
    !button.disabled &&
    !button.loading
  );
}

function verdictWord(
  outcome: string | undefined,
  fallback?: string
): string | undefined {
  if (outcome === 'approve') return 'approved';
  if (outcome === 'comment') return 'commented';
  return fallback;
}

/** Past this the row's status line wraps; the gate sheet carries the text. */
const GATE_WORD_MAX = 40;

/** A respond gate asks one question per thread, labelled with the thread's
    file:line, so its first label is a path, not a question. */
function openGateWord(gate: BoardMRWithReview['gates'][number]): string {
  const ctx = parseGateCtx(gate.context);
  if (ctx?.shape === 'plan@1') {
    const n = ctx.threads.total;
    return `${n === 1 ? 'one thread' : `${n} threads`} to decide`;
  }
  if (ctx?.shape === 'post@1') {
    const n = ctx.replies;
    return `${n === 1 ? 'one reply' : `${n} replies`} to post`;
  }
  const [first, ...rest] = gate.questions;
  if (!first) return lowerFirst(gate.label);
  if (!rest.length && first.label.length <= GATE_WORD_MAX)
    return lowerFirst(first.label);
  const n = gate.questions.length;
  return `${n === 1 ? 'one question' : `${n} questions`} to answer`;
}

function gateLines(mr: BoardMRWithReview): Candidate[] {
  const out: Candidate[] = [];
  for (const gate of mr.gates) {
    const domain = domainForKind(gate.kind);
    const answer = (label: string): Verb => ({
      kind: 'answer',
      label,
      gateId: gate.gateId,
      ...(domain ? { domain } : {}),
    });
    if (gate.status === 'open' && isLoginGate(gate)) {
      out.push({
        tone: 'warn',
        word: 'Claude login expired',
        verbs: [answer('log in')],
      });
      continue;
    }
    if (gate.status === 'open') {
      out.push({
        tone: 'warn',
        word: openGateWord(gate),
        verbs: [answer('answer')],
      });
      continue;
    }
    if (gate.status === 'parked') {
      out.push({
        tone: 'warn',
        word: 'waiting on you',
        detail: `parked, ${openGateWord(gate)}`,
        verbs: [answer('answer')],
      });
      continue;
    }
    if (gate.status !== 'answered') continue;
    if (gate.delivery?.outcome === 'stuck') {
      out.push({
        tone: 'bad',
        word: DELIVERY_STUCK_MESSAGE,
        verbs: [answer('retry')],
      });
      continue;
    }
    if (gate.execution === 'unassigned') {
      out.push({
        tone: 'bad',
        word: EXECUTION_UNASSIGNED_MESSAGE,
        verbs: [answer('relaunch')],
      });
      continue;
    }
  }
  return out;
}

type Lane = 'review' | 'respond';

/** The in-flight lane a gone orphan cut down, resolved once and shared by
    the orphan line and both lane lines. Only work still under way can be
    interrupted: a finished lane, a doctor-only row or a row with no lane
    yields null, and the orphan then reads as a lane-neutral closed pane.
    Review is checked first because a queued lane carries no sessionId and
    `laneInterrupted` matches it on the gone state alone. */
function interruptedLane(mr: BoardMRWithReview): Lane | null {
  const orphan = mr.orphan;
  if (orphan?.state !== 'gone') return null;
  if (
    mr.review &&
    REVIEW_IN_FLIGHT.has(mr.review.status) &&
    laneInterrupted(orphan, mr.review)
  )
    return 'review';
  if (
    mr.respond &&
    RESPOND_ACTIVE.has(mr.respond.status) &&
    laneInterrupted(orphan, mr.respond)
  )
    return 'respond';
  return null;
}

/** The domain a hidden pane is presumably running, for its focus verb;
    null when nothing on the row is in flight. */
function hiddenLane(mr: BoardMRWithReview): Verb['domain'] | null {
  if (mr.review && REVIEW_IN_FLIGHT.has(mr.review.status)) return 'review';
  if (mr.respond && RESPOND_ACTIVE.has(mr.respond.status)) return 'respond';
  if (mr.doctor && DOCTOR_WORKING.has(mr.doctor.status)) return 'doctor';
  return null;
}

/** A parked gate's pane may close; answering relaunches it, so that pane is
    not an interruption to offer resume or redo on. Only a gate the lane's
    current run opened counts: a redo leaves the earlier run's parked gate
    on the row until a newer gate of its kind replaces it. */
function laneParked(mr: BoardMRWithReview, lane: Lane): boolean {
  const run = lane === 'review' ? mr.review : mr.respond;
  const runStart = Math.max(
    (run && 'runStartedAt' in run ? run.runStartedAt : 0) ?? 0,
    run?.startedAt ?? 0
  );
  return mr.gates.some(
    g =>
      g.status === 'parked' &&
      domainForKind(g.kind) === lane &&
      g.openedAt >= runStart
  );
}

/** A relaunched pane normally writes its first status within a minute;
    past this it is stuck on something only its pane shows. */
export const RESUME_STALL_MS = 3 * 60 * 1000;

function resumeStalled(lane: { resumedAt?: number }, now: number): boolean {
  return (
    lane.resumedAt !== undefined && now - lane.resumedAt >= RESUME_STALL_MS
  );
}

/** The board relaunched this lane's pane for an answered gate and the pane
    has not written its own status yet. */
function laneResuming(lane: {
  resumedAt?: number;
  updatedAt?: number;
}): boolean {
  return (
    lane.resumedAt !== undefined &&
    lane.updatedAt !== undefined &&
    lane.resumedAt >= lane.updatedAt
  );
}

function laneOn(
  mr: BoardMRWithReview,
  lane: Lane
): { sessionId?: string } | undefined {
  return lane === 'review' ? mr.review : mr.respond;
}

function orphanLine(
  mr: BoardMRWithReview,
  now: number,
  interrupted: Lane | null
): Candidate | null {
  const orphan = mr.orphan;
  if (!orphan) return null;
  if (orphan.state === 'hidden') {
    const domain = hiddenLane(mr);
    return {
      tone: 'quiet',
      word: 'off-screen',
      detail: 'pane hidden, still running',
      verbs: domain ? [{ kind: 'focus', label: 'focus', domain }] : [],
    };
  }
  if (orphan.state !== 'gone') return null;
  const closed = `pane closed ${agoMs(orphan.since, now) ?? 'just now'}`;
  const clear: Verb = {
    kind: 'clear',
    label: 'clear',
    agentId: orphan.agentId,
  };
  if (!interrupted) {
    return { tone: 'quiet', word: 'pane gone', detail: closed, verbs: [clear] };
  }
  if (laneParked(mr, interrupted)) return null;
  return {
    tone: 'warn',
    word: `${interrupted === 'respond' ? 'response' : 'review'} interrupted`,
    detail: closed,
    verbs: [
      ...(laneOn(mr, interrupted)?.sessionId
        ? [{ kind: 'resume' as const, label: 'resume', domain: interrupted }]
        : []),
      { kind: 'redo', label: 'redo', domain: interrupted },
      clear,
    ],
  };
}

function reviewLine(
  mr: BoardMRWithReview,
  now: number,
  interrupted: Lane | null,
  self: string | null
): Candidate | null {
  const r = mr.review;
  if (!r || interrupted === 'review' || laneDismissed(r)) return null;
  switch (r.status) {
    case 'queued':
      return { tone: 'quiet', word: 'review queued', verbs: [] };
    case 'reviewing':
      if (laneResuming(r) && resumeStalled(r, now))
        return {
          tone: 'warn',
          word: 'review resume stalled',
          detail: `relaunched ${agoMs(r.resumedAt!, now)}`,
          verbs: [{ kind: 'focus', label: 'focus', domain: 'review' }],
        };
      if (laneResuming(r))
        return {
          tone: 'work',
          word: 'review resuming…',
          spin: true,
          verbs: [{ kind: 'focus', label: 'focus', domain: 'review' }],
        };
      return {
        tone: 'work',
        word: 'review running…',
        spin: true,
        detail:
          r.message ||
          (r.startedAt ? `started ${agoMs(r.startedAt, now)}` : undefined),
        verbs: [{ kind: 'focus', label: 'focus', domain: 'review' }],
      };
    case 'done': {
      // The status line never repeats the pill: an approved MR's approve
      // verdict, or a commented one's comment verdict, is already the badge.
      const verdict = verdictWord(r.outcome);
      const read: Verb[] = r.reportReady
        ? [{ kind: 'read-review', label: 'read ↗' }]
        : [];
      // A finished review that left threads for the author is a row with a
      // move on it, not just something to read: respond leads (or merge, once
      // there is nothing left to answer), and the report stays one hover away.
      const mine = self !== null && mr.author.username === self;
      const awaiting = mr.threadSummary?.awaiting ?? 0;
      const respond = mine && awaiting > 0 ? respondVerb(mr) : null;
      const lead: Verb[] =
        mine && awaiting > 0
          ? respond
            ? [respond]
            : []
          : canMerge(mr, self)
            ? [MERGE]
            : [];
      return settled(
        {
          tone: 'go',
          word: 'review ready',
          detail: verdict === statusPhrase(mr).text ? undefined : verdict,
          verbs: [...lead, ...read],
        },
        r.updatedAt,
        now
      );
    }
    case 'held':
      if (!reviewHeldStanding(mr)) return null;
      return {
        tone: 'quiet',
        word: 'review held',
        detail: r.message || undefined,
        verbs: [
          { kind: 'launch-review', label: 'review anyway' },
          { kind: 'dismiss', label: 'dismiss', domain: 'review' },
        ],
      };
    case 'error':
      return {
        tone: 'bad',
        word: 'review failed',
        detail: r.message || undefined,
        verbs: [
          { kind: 'launch-review', label: 'launch again' },
          { kind: 'dismiss', label: 'dismiss', domain: 'review' },
        ],
      };
  }
}

/** The status line's respond verb. A row without respondTargets (not owned
    here, or its discussions never loaded) keeps the plain verb that answers
    everyone. Otherwise the verb answers the one person there is to answer,
    named the way the row menu names them; with several or none the line has
    no respond verb and the row menu's picker is the way in. */
function respondVerb(mr: BoardMRWithReview): Verb | null {
  if (mr.respondTargets === undefined)
    return { kind: 'launch-respond', label: 'respond' };
  const choices = respondChoices(mr);
  const only = choices.length === 1 ? choices[0]! : undefined;
  return only
    ? {
        kind: 'launch-respond',
        label: respondChoiceLabel(only),
        person: only.username,
      }
    : null;
}

/** The person the MR's latest response answered, named for the line; null
    for a run that predates per-person responses. */
function respondWho(mr: BoardMRWithReview, people: People): string | null {
  const r = mr.respond;
  if (!r?.person) return null;
  return `${people.full(r.person)}${roundSuffix(r.responseRound ?? 0)}`;
}

/** Done and error lines keep their words; the detail leads with who. */
function withWho(line: Candidate, who: string | null): Candidate {
  if (!who) return line;
  return {
    ...line,
    detail: line.detail ? `${who} • ${line.detail}` : who,
  };
}

function respondDoneLine(
  mr: BoardMRWithReview,
  self: string | null,
  people: People
): Candidate {
  const r = mr.respond!;
  const threads = r.threads ?? 0;
  const posted = Math.min(r.posted ?? 0, threads);
  const held = Math.min(r.held ?? 0, threads);
  const read: Verb[] = r.reportReady
    ? [{ kind: 'read-respond', label: 'read ↗' }]
    : [];
  switch (respondOutcome(r.posted, r.threads, r.held)) {
    case 'posted': {
      // awaiting, not the changes-requested badge: the badge outlives the
      // posted replies until the reviewer re-reviews, but a thread only
      // re-awaits the author when the reviewer's note is last again. A held
      // thread never got a reply, so it stays awaiting on GitLab for as long
      // as it stays open -- only awaiting beyond the held count is news.
      const target = r.person
        ? mr.respondTargets?.find(t => t.username === r.person)
        : undefined;
      const awaiting = r.person
        ? (target?.openThreads ?? 0) + (target?.openComments ?? 0)
        : (mr.threadSummary?.awaiting ?? 0);
      if (awaiting > held) {
        const again: Verb = r.person
          ? {
              kind: 'restart-respond',
              label: `respond to ${people.full(r.person)}${roundSuffix(
                (mr.respondRounds?.[r.person] ?? r.responseRound ?? 0) + 1
              )}`,
              person: r.person,
            }
          : { kind: 'restart-respond', label: 'respond again' };
        return {
          tone: 'warn',
          word: 'replies posted',
          detail: 'reviewer came back',
          verbs: [again, ...read],
        };
      }
      const who = respondWho(mr, people);
      return {
        tone: 'go',
        word: who ? `responded to ${who}` : 'replies posted',
        detail:
          held > 0
            ? `${posted} posted, ${held} held`
            : who
              ? `${posted} posted`
              : `${threads} of ${threads}`,
        verbs: canMerge(mr, self) ? [MERGE, ...read] : read,
      };
    }
    case 'held':
      return {
        tone: 'go',
        word: 'replies held',
        detail: `${held} of ${threads} held`,
        verbs: canMerge(mr, self) ? [MERGE, ...read] : read,
      };
    case 'partial': {
      const waiting = threads - posted - held;
      return {
        tone: 'warn',
        word: `${posted} of ${threads} posted`,
        detail:
          waiting === 1 ? 'one thread waiting' : `${waiting} threads waiting`,
        verbs: [{ kind: 'resume-respond', label: 'resume ↗' }],
      };
    }
    case 'drafted':
      return {
        tone: 'warn',
        word: 'drafted, not posted',
        verbs: [{ kind: 'resume-respond', label: 'resume ↗' }],
      };
    case 'none':
      return { tone: 'go', word: 'no replies needed', verbs: [] };
    case 'unknown':
      return { tone: 'quiet', word: 'response done', verbs: [] };
  }
}

function respondLine(
  mr: BoardMRWithReview,
  now: number,
  interrupted: Lane | null,
  self: string | null,
  people: People
): Candidate | null {
  const r = mr.respond;
  if (!r || interrupted === 'respond' || laneDismissed(r)) return null;
  const who = respondWho(mr, people);
  const working = (word: string, phase: string): Candidate => ({
    tone: 'work',
    word: who ? `responding to ${who}` : word,
    spin: true,
    detail: who
      ? r.message
        ? `${phase} • ${r.message}`
        : phase
      : r.message || undefined,
    verbs: [{ kind: 'focus', label: 'focus', domain: 'respond' }],
  });
  if (
    RESPOND_ACTIVE.has(r.status) &&
    r.status !== 'queued' &&
    laneResuming(r) &&
    resumeStalled(r, now)
  )
    return {
      tone: 'warn',
      word: 'response resume stalled',
      detail: `relaunched ${agoMs(r.resumedAt!, now)}`,
      verbs: [{ kind: 'focus', label: 'focus', domain: 'respond' }],
    };
  if (RESPOND_ACTIVE.has(r.status) && r.status !== 'queued' && laneResuming(r))
    return {
      ...working('response resuming…', 'resuming'),
      detail: who ? 'resuming' : undefined,
    };
  const consult = mr.consult;
  const result = consult?.result;
  if (
    RESPOND_ACTIVE.has(r.status) &&
    r.responseId &&
    r.responseId === consult?.responseId &&
    result?.status === 'waiting' &&
    result.owner
  ) {
    const owner = result.owner;
    const progress =
      result.phase === 'acknowledged'
        ? owner + ' acknowledged'
        : result.phase === 'resuming'
          ? 'Resuming ' + owner
          : 'Waiting for ' + owner;
    return {
      tone: 'work',
      word: 'consulting with owner…',
      spin: true,
      detail: joinBullet([progress, who && 'responding to ' + who]),
      verbs: [
        { kind: 'focus', label: 'focus', domain: 'respond' },
        {
          kind: 'proceed',
          label: 'Proceed without consultation',
          domain: 'respond',
        },
      ],
    };
  }
  switch (r.status) {
    case 'queued':
      return {
        tone: 'quiet',
        word: who ? `response to ${who} queued` : 'response queued',
        verbs: [],
      };
    case 'triaging':
      return working('triaging…', 'triaging');
    case 'implementing':
      return working('implementing…', 'implementing');
    case 'drafting':
      return working('drafting replies…', 'drafting replies');
    case 'error':
      return withWho(
        {
          tone: 'bad',
          word: 'response failed',
          detail: r.message || undefined,
          verbs: [
            {
              kind: 'restart-respond',
              label: 'restart',
              ...(r.person ? { person: r.person } : {}),
            },
            { kind: 'dismiss', label: 'dismiss', domain: 'respond' },
          ],
        },
        who
      );
    case 'done': {
      const done = respondDoneLine(mr, self, people);
      const line = done.word.startsWith('responded to ')
        ? done
        : withWho(done, who);
      // A warn line still has a move on it (resume, the reviewer came back).
      return line.tone === 'warn' ? line : settled(line, r.updatedAt, now);
    }
  }
}

/** A lane the operator dismissed: the row skips it while the stamp is
    there. Presence, never a clock comparison -- the stamping write and a
    later one can share a millisecond; the state layer drops the stamp on
    any write that is not the dismissal itself (updateByHandle). */
export function laneDismissed(
  lane: { dismissedAt?: number } | undefined
): boolean {
  return lane?.dismissedAt !== undefined;
}

/** How long a finished run keeps the status line. Long enough to read what
    the run did on the next glance at the board, short enough that
    yesterday's run is not still standing in front of what the MR needs. */
const DONE_TTL = 2 * 3600_000;

/** A finished run's line, or null once it is stale. An unstamped run (none
    is written today) is shown rather than guessed at. */
function settled(
  line: Candidate,
  updatedAt: number | undefined,
  now: number
): Candidate | null {
  if (updatedAt !== undefined && now - updatedAt > DONE_TTL) return null;
  return {
    ...line,
    settled: true,
    ...(updatedAt !== undefined ? { at: updatedAt } : {}),
  };
}

/** A live run's worker was rung in place of a doctor. The server sends only
    handoffs whose edge still holds, so the line clears with the edge. */
function handoffLine(mr: BoardMRWithReview): Candidate | null {
  const handoffs = Object.values(mr.handoffs ?? {});
  if (handoffs.length === 0) return null;
  const own = handoffs.find(h => h.viaMr === mr.webUrl);
  return {
    tone: 'quiet',
    word: HANDED_TO_WORKER,
    detail: own
      ? own.stage
        ? `stage ${own.stage}`
        : undefined
      : "parent's worker",
    verbs: [],
  };
}

const HANDED_TO_WORKER = 'handed to worker';

/** The worker already holds every repair the author's line would offer the
    doctor for. */
function repairHandedOff(mr: BoardMRWithReview): boolean {
  const b = mr.blockers;
  const h = mr.handoffs ?? {};
  if (!h['pipeline-red'] && !h['needs-rebase']) return false;
  if (b.pipelineFailing && !h['pipeline-red']) return false;
  if ((b.hasConflicts || b.needsRebase) && !h['needs-rebase']) return false;
  return true;
}

function doctorLine(mr: BoardMRWithReview, now: number): Candidate | null {
  // Stood down (row menu's "never diagnose this stack"): this outranks
  // whatever the doctor's own status says and never expires the way a
  // finished run does (DONE_TTL), since the mute stays in force
  // until the operator flips it back -- see triage/run.ts's isStoodDown
  // and POST /triage/stand-down.
  if (mr.standDown)
    return { tone: 'quiet', word: 'auto-doctor off', verbs: [] };
  const d = mr.doctor;
  const inFlight =
    d &&
    !laneDismissed(d) &&
    (d.status === 'queued' ||
      (DOCTOR_WORKING.has(d.status) && !doctorGoneQuiet(d, now)));
  const handoff = inFlight ? null : handoffLine(mr);
  if (handoff) return handoff;
  if (!d || laneDismissed(d)) return null;
  const line = doctorStatusLine(d, mr, now);
  // A doctor a sync's conflict launched keeps the sync's output on its word.
  return line && d.syncLog ? { ...line, syncLog: d.syncLog } : line;
}

/** A launched doctor reports diagnosing within seconds; a row still queued
    after this long has a pane that never picked the job up. */
const DOCTOR_START_MS = 10 * 60_000;

function doctorStatusLine(
  d: NonNullable<BoardMRWithReview['doctor']>,
  mr: BoardMRWithReview,
  now: number
): Candidate | null {
  switch (d.status) {
    case 'queued':
      if (d.updatedAt && now - d.updatedAt > DOCTOR_START_MS)
        return {
          tone: 'warn',
          word: "doctor didn't start",
          detail: `queued ${agoMs(d.updatedAt, now)}`,
          verbs: [
            { kind: 'focus', label: 'open pane', domain: 'doctor' },
            { kind: 'dismiss', label: 'dismiss', domain: 'doctor' },
          ],
        };
      return { tone: 'quiet', word: DOCTOR_LABEL[d.status], verbs: [] };
    case 'forge-rebasing':
    case 'syncing':
      return {
        tone: 'work',
        word: DOCTOR_LABEL[d.status],
        spin: true,
        syncLog: d.syncLog ?? [],
        verbs: [],
      };
    case 'synced':
      return {
        tone: 'go',
        word: DOCTOR_LABEL[d.status],
        detail: d.message || undefined,
        at: d.updatedAt,
        // Until the push's own pipeline replaces the one it found, a ci
        // failure on the row is the old branch's, so it must not outrank this.
        ...(d.pipelineAtSync && mr.pipeline?.id === d.pipelineAtSync
          ? {}
          : { settled: true as const }),
        syncLog: d.syncLog ?? [],
        verbs: [{ kind: 'dismiss', label: 'dismiss', domain: 'doctor' }],
      };
    case 'diagnosing':
    case 'rebasing':
    case 'fixing':
    case 'watching':
      if (doctorGoneQuiet(d, now))
        return {
          tone: 'warn',
          word: 'doctor interrupted',
          detail: `no update for ${ago(new Date(d.updatedAt!).toISOString(), now)}`,
          // Redo only once the pane is gone: while it lives, the launcher
          // would focus it, so the row offers that instead, and dismiss for a
          // pane that is gone but never reported so.
          verbs: doctorInterrupted(mr)
            ? [{ kind: 'redo', label: 'redo', domain: 'doctor' }]
            : [
                { kind: 'focus', label: 'focus', domain: 'doctor' },
                { kind: 'dismiss', label: 'dismiss', domain: 'doctor' },
              ],
        };
      return {
        tone: 'work',
        word: DOCTOR_LABEL[d.status],
        spin: true,
        detail: d.origin === 'auto' ? 'auto' : d.message || undefined,
        verbs: [
          doctorInterrupted(mr)
            ? { kind: 'redo', label: 'redo', domain: 'doctor' }
            : { kind: 'focus', label: 'focus', domain: 'doctor' },
        ],
      };
    case 'done':
      // A finished doctor is a note, not an achievement: quiet, not go.
      return settled(
        {
          tone: 'quiet',
          word: DOCTOR_LABEL[d.status],
          detail: d.message || undefined,
          verbs: [{ kind: 'dismiss', label: 'dismiss', domain: 'doctor' }],
        },
        d.updatedAt,
        now
      );
    case 'error':
      return {
        tone: 'bad',
        word: DOCTOR_LABEL[d.status],
        detail: d.message || undefined,
        verbs: [
          { kind: 'call-doctor', label: 'call again' },
          { kind: 'dismiss', label: 'dismiss', domain: 'doctor' },
        ],
      };
    case 'sync-stopped':
      return {
        tone: 'bad',
        word: DOCTOR_LABEL[d.status],
        detail: d.message || undefined,
        syncLog: d.syncLog ?? [],
        verbs: [{ kind: 'dismiss', label: 'dismiss', domain: 'doctor' }],
      };
  }
}

/** Notes the doctor held back for a human to post or dismiss. */
function draftLines(mr: BoardMRWithReview, resolved: Resolved): Candidate[] {
  const out: Candidate[] = [];
  for (const draft of mr.drafts ?? []) {
    if (resolved.get(draftKey(mr.webUrl ?? '', draft.kind))) continue;
    out.push({
      tone: 'warn',
      word: `held: ${draft.kind}`,
      detail: 'doctor draft',
      verbs: [{ kind: 'read-note', label: 'read', draft }],
    });
  }
  return out;
}

/** Peers and humans: re-review asks in both directions, peer boards'
    reviews of this MR, and GitLab reviewers with a review open right now. */
function peerLines(
  mr: BoardMRWithReview,
  now: number,
  self: string | null,
  people: People
): Candidate[] {
  const out: Candidate[] = [];
  const mine = isOwnMr(mr, self);
  const asked = mr.sentNudge;
  const askInFlight =
    asked?.display === 'requested' ||
    asked?.display === 'pending' ||
    asked?.display === 'confirmed' ||
    asked?.display === 'launched'
      ? asked.reviewer
      : undefined;
  for (const p of mr.peerReviews ?? []) {
    const live = p.status === 'queued' || p.status === 'reviewing';
    if (live && !isFreshPeerReview(p, now)) continue;
    if (live) {
      if (mine && p.reviewer === askInFlight) continue;
      out.push({
        tone: 'quiet',
        word: `${people.full(p.reviewer)} is reviewing`,
        spin: 'cloud',
        ...(mine ? { rankAs: 'work' as const } : {}),
        verbs: [{ kind: 'view-peer', label: 'view ↗' }],
      });
      continue;
    }
    if (!mine) continue;
    if (p.status === 'done') {
      out.push({
        tone: 'go',
        word: `${people.full(p.reviewer)} ${verdictWord(p.outcome, 'reviewed')}`,
        settled: true,
        verbs: [
          ...(canMerge(mr, self) ? [MERGE] : []),
          { kind: 'view-peer', label: 'view ↗' },
        ],
      });
    }
  }
  const humans = activeReviewers(mr).map(u => people.full(u));
  if (humans.length) {
    out.push({
      tone: 'quiet',
      word: `${humans.join(', ')} ${humans.length === 1 ? 'is' : 'are'} reviewing right now`,
      verbs: [],
    });
  }
  return out;
}

// ── line 3: the standing state ──────────────────────────────────────────────

const OPEN: Verb = { kind: 'open-mr', label: 'open ↗' };
const CI_RUNNING: Candidate = {
  tone: 'work',
  word: 'ci running…',
  spin: true,
  verbs: [OPEN],
};

function approvalsDetail(mr: BoardMRWithReview): string | undefined {
  const slots = approvalSlots(mr);
  return slots && slots.filled > 0 && slots.required > 0
    ? `${slots.filled} of ${slots.required} approvals`
    : undefined;
}

/** A reviewer's line on an unapproved MR. The pill already says "needs
    review", so the line carries the one fact the pill lacks: who has
    approved so far. */
function approvalsSoFar(mr: BoardMRWithReview, people: People): string {
  const names = mr.reviews.reviewers
    .filter(r => r.reviewState === 'APPROVED')
    .map(r => people.full(r.username));
  if (names.length) return `${names.join(', ')} approved`;
  return (
    approvalsDetail(mr) ??
    ((mr.reviews.required ?? 0) > 0 ? 'no approvals yet' : 'no review yet')
  );
}

/** The repair a blocked MR needs from its author, as the doctor would do
    it; null when nothing mechanical is wrong. */
function repairPhrase(b: BoardMR['blockers']): string | null {
  const rebase = b.hasConflicts || b.needsRebase;
  if (rebase && b.pipelineFailing) return 'a rebase and a ci fix';
  if (rebase) return 'a rebase';
  if (b.pipelineFailing) return 'a ci fix';
  return null;
}

/** The author's standing state: what the MR needs from them before anyone
    else can move it, in the order they would fix it. */
function authorLine(mr: BoardMRWithReview, self: string): Candidate {
  const b = mr.blockers;
  const repair = repairPhrase(b);
  if (repair) {
    return {
      tone: 'quiet',
      word: `needs ${repair}`,
      repair: true,
      verbs: [{ kind: 'call-doctor', label: 'call doctor' }],
    };
  }
  const respond = respondVerb(mr);
  const respondVerbs: Verb[] = respond ? [respond] : [];
  if (hasChangesRequested(mr))
    return { tone: 'quiet', word: 'changes requested', verbs: respondVerbs };
  const awaiting = mr.threadSummary?.awaiting ?? 0;
  if (awaiting > 0) {
    return {
      tone: 'quiet',
      word:
        awaiting === 1
          ? 'a thread awaits you'
          : `${awaiting} threads await you`,
      verbs: respondVerbs,
    };
  }
  if (mr.isDraft)
    return { tone: 'quiet', word: 'draft, not marked ready', verbs: [OPEN] };
  if (b.pipelineRunning) return CI_RUNNING;
  if (!mr.reviews.isApproved) {
    return {
      tone: 'quiet',
      word: 'waiting on reviewers',
      detail: approvalsDetail(mr),
      verbs: [OPEN],
    };
  }
  if (b.hasUnresolvedDiscussions)
    return { tone: 'quiet', word: 'threads to resolve', verbs: [OPEN] };
  if (b.hasMergeError) {
    return {
      tone: 'quiet',
      word: 'merge error',
      detail: b.mergeError ?? undefined,
      verbs: [OPEN],
    };
  }
  if (b.any) return { tone: 'quiet', word: 'blocked', verbs: [OPEN] };
  return {
    tone: 'go',
    word: 'ready to merge',
    verbs: canMerge(mr, self) ? [MERGE, OPEN] : [OPEN],
  };
}

/** A reviewer's standing state on someone else's MR: whether the next move
    is theirs (review, or a second look once the author answered their
    threads or a push reset their approval) or the author's (everything
    else). Only an approved, unblocked MR with nothing awaiting anyone earns
    the sun. */
function reviewerLine(
  mr: BoardMRWithReview,
  self: string | null,
  people: People
): Candidate {
  const b = mr.blockers;
  const awaiting = mr.threadSummary?.awaiting ?? 0;
  if (hasChangesRequested(mr))
    return { tone: 'quiet', word: 'changes requested', verbs: [OPEN] };
  if (awaiting > 0)
    return { tone: 'quiet', word: 'waiting on the author', verbs: [OPEN] };
  const review: Verb = { kind: 'launch-review', label: 'review' };
  const me = self
    ? mr.reviews.reviewers.find(r => r.username === self)
    : undefined;
  if (me && me.reviewState === 'UNAPPROVED')
    return { tone: 'quiet', word: 'your approval was reset', verbs: [review] };
  const mine = mr.myThreads;
  if (me && me.reviewState !== 'APPROVED' && mine && mine.awaiting === 0) {
    const answered = mine.replied + mine.resolved;
    if (answered > 0) {
      return {
        tone: 'quiet',
        word: 'author answered you',
        detail: answered === 1 ? 'one thread' : `${answered} threads`,
        verbs: [OPEN],
      };
    }
  }
  if (!mr.reviews.isApproved) {
    return { tone: 'quiet', word: approvalsSoFar(mr, people), verbs: [review] };
  }
  if (b.pipelineRunning) return CI_RUNNING;
  if (b.any) {
    const repair = repairPhrase(b);
    return {
      tone: 'quiet',
      word: 'waiting on the author',
      detail: repair
        ? `for ${repair}`
        : b.hasUnresolvedDiscussions
          ? 'to resolve threads'
          : undefined,
      verbs: [OPEN],
    };
  }
  return { tone: 'clear', word: 'all clear', verbs: [OPEN] };
}

function packless(
  line: Candidate | null,
  lane: { noPack?: boolean } | undefined
): Candidate | null {
  return line && lane?.noPack ? { ...line, noPack: true } : line;
}

// ── the line ────────────────────────────────────────────────────────────────

const AUTHOR_ONLY_VERBS = new Set<VerbKind>([
  'proceed',
  'merge',
  'call-doctor',
  'launch-respond',
  'restart-respond',
  'resume-respond',
]);

/** Focusing, resuming or redoing a respond or doctor pane, or answering its
    gate, goes back through a route that refuses someone else's MR. */
const DOMAIN_VERBS = new Set<VerbKind>(['resume', 'redo', 'focus', 'answer']);

function authorOnly(v: Verb): boolean {
  return (
    AUTHOR_ONLY_VERBS.has(v.kind) ||
    (DOMAIN_VERBS.has(v.kind) &&
      (v.domain === 'respond' || v.domain === 'doctor'))
  );
}

/** Someone else's row keeps every line but loses the verbs only an author
    may take, whichever source offered them (a lane, a peer's ask, an
    interrupted pane). */
function withoutAuthorVerbs(line: Candidate): Candidate {
  const verbs = line.verbs.filter(v => !authorOnly(v));
  return verbs.length === line.verbs.length ? line : { ...line, verbs };
}

/** Stamps each offer with the source that made it, dropping the empty ones. */
function from(
  source: CandidateSource,
  lines: Array<Candidate | null>
): Candidate[] {
  return lines
    .filter((l): l is Candidate => l !== null)
    .map(l => ({ ...l, source }));
}

/** Every source's offer, in source order; exported for the tests. */
export function candidateLines(
  mr: BoardMRWithReview,
  now: number,
  draftResolved: Resolved,
  self: string | null,
  people: People = mrPeople(mr)
): Candidate[] {
  if (mr.mergeButton.loading) return [MERGING];
  const interrupted = interruptedLane(mr);
  const lines: Candidate[] = [
    ...from('Decision', gateLines(mr)),
    ...from('Agent', [orphanLine(mr, now, interrupted)]),
    ...from('Review', [
      packless(reviewLine(mr, now, interrupted, self), mr.review),
    ]),
    ...from('Respond', [
      packless(respondLine(mr, now, interrupted, self, people), mr.respond),
    ]),
    // A stand-down outranks the doctor's row and is no launch of its own.
    ...from('Doctor', [
      mr.standDown
        ? doctorLine(mr, now)
        : packless(doctorLine(mr, now), mr.doctor),
      ...draftLines(mr, draftResolved),
    ]),
    ...from('People', peerLines(mr, now, self, people)),
  ];
  const mine = isOwnMr(mr, self);
  if (lines.length === 0)
    return from('MR', [
      mine && self !== null
        ? authorLine(mr, self)
        : reviewerLine(mr, self, people),
    ]);
  if (!mine) return lines.map(withoutAuthorVerbs);
  const standing =
    self !== null ? from('MR', [authorLine(mr, self)])[0]! : null;
  const handed =
    lines.some(l => l.word === HANDED_TO_WORKER) && repairHandedOff(mr);
  return standing?.repair && !handed ? [...lines, standing] : lines;
}

function newerFirst(a: Candidate, b: Candidate): number {
  return a.at !== undefined && b.at !== undefined ? b.at - a.at : 0;
}

const TONE_RANK: Record<Tone, number> = {
  bad: 0,
  warn: 1,
  work: 2,
  go: 3,
  quiet: 4,
  clear: 5,
};

/** The single status line a row shows: the hottest candidate, with ties
    settled by source order (gates before lanes before peers), so a decision
    always outranks the lane it came from. A repair the MR needs outranks
    every finished run's note. */
export function rowStatus(
  mr: BoardMRWithReview,
  now: number,
  draftResolved: Resolved,
  self: string | null,
  people: People = mrPeople(mr)
): RowStatus {
  const lines = candidateLines(mr, now, draftResolved, self, people);
  const repairs = lines.some(l => l.repair);
  const rank = (l: Candidate): number =>
    repairs && l.settled ? TONE_RANK.clear + 1 : TONE_RANK[l.rankAs ?? l.tone];
  const ranked = lines
    .map((line, index) => ({ line, index }))
    .sort(
      (a, b) =>
        rank(a.line) - rank(b.line) ||
        newerFirst(a.line, b.line) ||
        a.index - b.index
    );
  const [first, ...rest] = ranked;
  const line = first!.line;
  return {
    line,
    more: rest.map(r => r.line),
    bar: line.tone === 'bad' || line.tone === 'warn' ? line.tone : null,
  };
}
