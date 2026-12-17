import { getReviewDisplayState } from '@mattstack/glance';
import type { BoardMR } from '../../data.ts';
import { stripDraftPrefix } from '../../data.ts';
import type { ReviewerLatch } from '../../latch/discussions.ts';
import { mrNouns, type ForgeKind, type MrLinkTarget } from '../../mr-ref.ts';
import { canonicalUsername } from '../../peer/envelope.ts';
import type { RespondStatus } from '../../respond-outcome.ts';
import { DEFAULT_SLACK_EMOJI } from '../../slack-emoji.ts';
import {
  renderMr,
  renderMulti,
  type MrFacts,
  type SlackTemplates,
} from '../../template.ts';
import { extractTicketId } from '../../ticket.ts';
import type { GroupKey, SortKey } from '../../view.ts';
import type {
  BoardMRWithReview,
  DoctorStatus,
  PeerReviewInfo,
  ReviewStatus,
  SentNudgeInfo,
  ThreadStatus,
} from '../types.ts';
import { joinBullet } from './bullet.ts';
import type { SlackStage } from './slack-ladder.ts';

const GROUP_LABEL: Record<GroupKey, string> = {
  age: 'age',
  author: 'author',
  status: 'status',
  review: 'my reviews',
  needs: 'need',
};
const SORT_LABEL: Record<SortKey, string> = {
  none: 'none',
  ...GROUP_LABEL,
};

// ── formatting helpers ─────────────────────────────────────────────────────

function ago(iso: string | null, now: number): string {
  if (!iso) return '';
  const mins = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function signOff(hour: number): string {
  if (hour < 12) return 'Enjoy the rest of your morning.';
  if (hour < 17) return 'Enjoy the rest of your afternoon.';
  return 'Enjoy your evening.';
}

/** Usernames of the GitLab reviewers with a review open right now. */
function activeReviewers(mr: BoardMR): string[] {
  // getReviewDisplayState maps the raw reviewState to the UI taxonomy; the SDK
  // never populates r.displayState, so derive it rather than reading that field.
  return mr.reviews.reviewers
    .filter(r => getReviewDisplayState(r.reviewState ?? null) === 'reviewing')
    .map(r => r.username);
}

/** Drop what the row already says elsewhere: the leading ticket id (the ticket
    link carries it) and any draft marker (the DRAFT chip carries that). glance
    already strips the marker off GitLab titles, so the draft pass is only a
    guard for titles that arrive with it still attached. */
function cleanTitle(title: string): string {
  const undrafted = stripDraftPrefix(title);
  return undrafted.replace(/^[A-Za-z]+-\d+:\s*/, '') || undrafted;
}

/** The row's title: `cleanTitle` plus the ticket the facts line now carries
    as a link, so the id never appears twice one line apart. Row-only: the
    Slack templates' `{title}` keeps the id, which the team reads in Slack. */
function rowTitle(title: string, ticket: string | null): string {
  const clean = cleanTitle(title);
  if (!ticket) return clean;
  const escaped = ticket.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return clean.replace(new RegExp(`^${escaped}\\b[:\\s-]*`, 'i'), '') || clean;
}

const RESPOND_ACTIVE = new Set<RespondStatus>([
  'queued',
  'triaging',
  'implementing',
  'drafting',
]);

const DOCTOR_LABEL: Record<DoctorStatus, string> = {
  queued: 'doctor queued',
  'forge-rebasing': 'rebasing…',
  syncing: 'syncing…',
  diagnosing: 'diagnosing…',
  rebasing: 'rebasing…',
  fixing: 'fixing…',
  watching: 'watching CI…',
  // "diagnosed", not "healed": the board can't tell a real repair from a run
  // that only inherited a diagnosis and held a note, so the label claims only
  // what every finished run actually did.
  done: 'diagnosed',
  error: 'doctor stuck',
  'sync-stopped': 'sync stopped',
  synced: 'synced',
};

const DOCTOR_ACTIVE = new Set<DoctorStatus>([
  'queued',
  'forge-rebasing',
  'syncing',
  'diagnosing',
  'rebasing',
  'fixing',
  'watching',
]);

// ── peer switchboard ────────────────────────────────────────────────────────

/** Sent-ask states that are over (declined, unanswered, failed, done), so the
    row may take another ask. The ask menu items' condition: they come back
    exactly when this set holds. */
const NUDGE_RETRYABLE = new Set<SentNudgeInfo['display']>([
  'rejected',
  'expired',
  'no-response',
  'no-update',
  'done',
  'failed',
]);

/** Whether an ask can reach this person. The relay lists usernames in
    lowercase, while the roster and the forge keep their own spelling. */
const onSwitchboard = (username: string, peers?: readonly string[]) =>
  !peers || peers.some(p => p.toLowerCase() === username.toLowerCase());

/** The author and every peer already engaged with this MR, in lowercase. */
const engagedWith = (mrx: BoardMRWithReview): Set<string> =>
  new Set(
    [mrx.author.username, ...(mrx.peerReviews ?? []).map(p => p.reviewer)].map(
      u => u.toLowerCase()
    )
  );

/** Peers we can ask to look again: their review finished with comments (so
    there's something to re-check) or errored (so asking again is the retry),
    and no ask of ours is still outstanding. */
function nudgeTargets(
  mrx: BoardMRWithReview,
  peers?: readonly string[]
): PeerReviewInfo[] {
  if (askOutstanding(mrx)) return [];
  return (mrx.peerReviews ?? []).filter(
    p =>
      ((p.status === 'done' && p.outcome === 'comment') ||
        p.status === 'error') &&
      onSwitchboard(p.reviewer, peers)
  );
}

/** Reviewers to ask through their latch thread: an armed latch on the MR
    from someone the switchboard has said nothing about. A reviewer it has
    heard from is either a switchboard ask already or mid-review, unless
    that report is an error from a reviewer the switchboard no longer
    reaches: then the latch is the only way left to ask. */
function latchTargets(
  mrx: BoardMRWithReview,
  peers?: readonly string[]
): ReviewerLatch[] {
  if (askOutstanding(mrx)) return [];
  const known = new Set(
    (mrx.peerReviews ?? [])
      .filter(p => p.status !== 'error' || onSwitchboard(p.reviewer, peers))
      .map(p => p.reviewer.toLowerCase())
  );
  return (mrx.reviewerLatches ?? []).filter(
    l => !known.has(l.reviewer.toLowerCase())
  );
}

/** An ask of ours on this MR still waits for an answer. */
function askOutstanding(mrx: BoardMRWithReview): boolean {
  return !!mrx.sentNudge && !NUDGE_RETRYABLE.has(mrx.sentNudge.display);
}

/** Why respondAskTarget found nobody to ask, checked in its order. */
function respondAskBlock(mrx: BoardMRWithReview): string {
  if (askOutstanding(mrx)) return 'ask already sent';
  const r = mrx.review;
  if (!r || r.status !== 'done' || r.outcome !== 'comment')
    return 'no finished review with comments';
  return "author's board isn't taking asks";
}

/** Roster members an author can ask for a first look: not the author, not a
    peer already engaged with this MR (any reported state counts as engaged),
    and nobody while an ask of ours is still outstanding -- one ask per MR,
    whatever its kind, mirroring the sent-nudge store. */
function firstReviewTargets(
  mrx: BoardMRWithReview,
  roster: readonly string[],
  peers?: readonly string[]
): string[] {
  if (askOutstanding(mrx)) return [];
  const engaged = engagedWith(mrx);
  // When the relay has said who is enrolled, only they can receive an ask;
  // unknown enrollment (older relay, no answer yet) falls back to the roster.
  return roster.filter(
    u => !engaged.has(u.toLowerCase()) && onSwitchboard(u, peers)
  );
}

/** Whom a respond ask can go to: the MR's author, once my own review lane
    finished with comments (so there is feedback to answer) and while no ask
    of mine is outstanding on this MR. */
function respondAskTarget(
  mrx: BoardMRWithReview,
  peers?: readonly string[]
): string | null {
  if (askOutstanding(mrx)) return null;
  const r = mrx.review;
  if (!r || r.status !== 'done' || r.outcome !== 'comment') return null;
  if (!onSwitchboard(mrx.author.username, peers)) return null;
  return mrx.author.username;
}

/** Key for the App-level map of optimistically resolved drafts. Resolution
    lives above the badge because the acting happens in DraftModal; the next
    /data.json pull drops the draft and the stale entry is harmless. */
function draftKey(mrUrl: string, kind: string): string {
  return `${mrUrl}#${kind}`;
}

// ── row action menu (right-click) ────────────────────────────────────────────

/** The three review-signal reactions, in ladder order. The stage, glyph and
    wording are fixed per role; the emoji *name* sent to Slack comes from the
    server's configured `slack.emoji` map (standard-emoji defaults until data
    loads). */
interface SlackMark {
  stage: SlackStage;
  emoji: string;
  glyph: string;
  /** The stage as a word, for the menu's "mark as looking" wording. */
  word: string;
  title: string;
}

function buildSlackMarks(e: {
  looking: string;
  commented: string;
  approved: string;
}): SlackMark[] {
  return [
    {
      stage: 'looking',
      emoji: e.looking,
      glyph: '👀',
      word: 'looking',
      title: "someone's looking (in slack)",
    },
    {
      stage: 'commented',
      emoji: e.commented,
      glyph: '💬',
      word: 'commented',
      title: 'commented in slack',
    },
    {
      stage: 'approved',
      emoji: e.approved,
      glyph: '✅',
      word: 'approved',
      title: 'approved in slack',
    },
  ];
}

/** Module-level so every component reads the same list; rebuilt when /data.json
    arrives (which always precedes a re-render of anything that shows marks). */
let SLACK_MARKS = buildSlackMarks(DEFAULT_SLACK_EMOJI);

/** Read the current review-signal marks. Accessor rather than a bare export so
    a later reassignment (see `setSlackMarks`) is visible to every caller —
    module bindings re-exported directly freeze at the value seen on import. */
function getSlackMarks(): SlackMark[] {
  return SLACK_MARKS;
}

/** Rebuild the marks from the server's configured emoji names. The board's
    data load calls this once per /data.json pull; kept as the one writer so
    the marks never drift between a chips module and the row menu. */
function setSlackMarks(emoji: {
  looking: string;
  commented: string;
  approved: string;
}): void {
  SLACK_MARKS = buildSlackMarks(emoji);
}

// ── slack summary ───────────────────────────────────────────────────────────

function factsFor(mr: BoardMR): MrFacts {
  return {
    iid: mr.iid,
    title: cleanTitle(mr.title),
    url: mr.webUrl ?? '',
    ticket: extractTicketId(mr.sourceBranch, mr.title) ?? '',
    author: mr.author.username,
    sourceBranch: mr.sourceBranch,
    targetBranch: mr.targetBranch,
  };
}

/** One MR rendered from the configured single template. */
function mrLine(mr: BoardMR, tpl: SlackTemplates): string {
  return renderMr(tpl.single, factsFor(mr));
}

/** The current view (or the current selection) rendered from the configured
    multi template. `header` overrides the configured header line; {count} in
    it is still substituted by renderMulti. */
function boardSummary(
  mrs: BoardMR[],
  tpl: SlackTemplates,
  header?: string
): string {
  return renderMulti(
    header ?? tpl.multiHeader,
    tpl.multiItem,
    mrs.map(factsFor)
  );
}

const THREAD_ICON: Record<ThreadStatus, string> = {
  resolved: '✓',
  replied: '↩',
  awaiting: '●',
};
const THREAD_LABEL: Record<ThreadStatus, string> = {
  resolved: 'resolved',
  replied: 'author replied',
  awaiting: 'awaiting author',
};

export type ReviewMenuKind = 'focus' | 'review' | 'redo' | 'follow-up';

/** The review items for the menu. Focus only while the pane is alive; a
    review whose pane is gone, or one already logged (the board's own, or
    yours on GitLab, see `reviewedBy`), is redone from scratch. A
    follow-up checks the author's changes since the last round. */
function reviewMenuItems(
  status?: ReviewStatus,
  interrupted?: boolean,
  logged = false,
  rounds?: number
): Array<{ kind: ReviewMenuKind; label: string }> {
  const redo = { kind: 'redo' as const, label: 'redo review' };
  const followUp = {
    kind: 'follow-up' as const,
    label: rounds
      ? `follow-up review (round ${rounds + 1})`
      : 'follow-up review',
  };
  if (status === 'queued' || status === 'reviewing')
    return interrupted ? [redo] : [{ kind: 'focus', label: 'focus review' }];
  if (status === 'done') return [followUp, redo];
  const fresh = { kind: 'review' as const, label: 'review' };
  if (!logged) return [fresh];
  return [status ? redo : fresh, followUp];
}

/** Whether anyone has reviewed the MR on GitLab: a reviewer who commented,
    approved or requested changes, an approval on the tally, or reviewer
    threads. The thing a re-review would re-check. */
const REVIEWED_STATES = new Set(['REVIEWED', 'APPROVED', 'REQUESTED_CHANGES']);

function reviewLogged(mr: BoardMR): boolean {
  return (
    mr.reviews.given > 0 ||
    mr.reviewerComments > 0 ||
    (mr.reviews.reviewers ?? []).some(
      r => !!r.reviewState && REVIEWED_STATES.has(r.reviewState)
    )
  );
}

/** Whether this person reviewed the MR on GitLab: approved it, holds a
    reviewer state, or opened a thread. Only their own review has a round
    to follow up on. */
function reviewedBy(mr: BoardMR, username: string | null): boolean {
  if (username === null) return false;
  const me = canonicalUsername(username);
  const threads = mr.myThreads;
  return (
    (mr.reviews.approvedBy ?? []).some(
      a => canonicalUsername(a.username) === me
    ) ||
    (mr.reviews.reviewers ?? []).some(
      r =>
        canonicalUsername(r.username) === me &&
        !!r.reviewState &&
        REVIEWED_STATES.has(r.reviewState)
    ) ||
    (!!threads && threads.awaiting + threads.replied + threads.resolved > 0)
  );
}

export interface RespondChoice {
  username: string;
  name: string;
  /** The round a launch for this person would record. */
  nextRound: number;
  open: number;
  /** The picker's right-hand text. */
  hint: string;
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** '' for a first round: the counter only shows from round 2. */
function roundSuffix(round: number): string {
  return round < 2 ? '' : ` (round ${round})`;
}

/** Everyone the respond item can answer: people with something open, plus
    people the MR already has a round for and nothing open (a redo). A redo
    person has no name on the snapshot, so the username stands in. */
function respondChoices(
  mr: Pick<BoardMR, 'respondTargets' | 'respondRounds'>
): RespondChoice[] {
  const rounds = mr.respondRounds ?? {};
  const choices: RespondChoice[] = [];
  const seen = new Set<string>();
  for (const t of mr.respondTargets ?? []) {
    const open = t.openThreads + t.openComments;
    if (open === 0) continue;
    seen.add(t.username);
    const nextRound = (rounds[t.username] ?? 0) + 1;
    const counts = [
      t.openThreads > 0 && plural(t.openThreads, 'thread'),
      t.openComments > 0 && plural(t.openComments, 'comment'),
    ].filter(Boolean);
    choices.push({
      username: t.username,
      name: t.name,
      nextRound,
      open,
      hint: joinBullet([
        nextRound > 1 && `round ${nextRound}`,
        joinBullet(counts),
      ]),
    });
  }
  for (const [username, round] of Object.entries(rounds)) {
    if (seen.has(username)) continue;
    const nextRound = round + 1;
    choices.push({
      username,
      name: username,
      nextRound,
      open: 0,
      hint: `round ${nextRound} • nothing open • redo`,
    });
  }
  return choices.sort((a, b) => a.name.localeCompare(b.name));
}

function respondChoiceLabel(c: RespondChoice, name = c.name): string {
  const verb = c.open > 0 ? 'respond to' : 'redo response to';
  return `${verb} ${name}${roundSuffix(c.nextRound)}`;
}

/** The name a respond label shows for a username: the display name while
    the person still has something open. */
/** A doctor at the api tier never touches a checkout: it retries flaky
    jobs and watches CI, so its label says that rather than promise fixes. */
function doctorItemLabel(
  status?: DoctorStatus,
  interrupted?: boolean,
  tier?: 'api' | 'checkout'
): string {
  if (
    !status ||
    status === 'error' ||
    status === 'synced' ||
    status === 'sync-stopped'
  )
    return tier === 'api' ? 'call doctor (CI only)' : 'call doctor';
  if (status === 'done' || interrupted) return 'redo doctor';
  return 'focus doctor';
}

/** Whether a running doctor's own pane is gone, so redo can launch fresh. A
    doctor with an agent on file must match the gone pane's agent; one without
    (still queued) only counts when no review or response on the row could own
    the pane. A quiet doctor whose pane is still open is not interrupted here:
    the launcher would focus that pane, so its row offers focus instead. */
function doctorInterrupted(mr: BoardMRWithReview): boolean {
  const orphan = mr.orphan;
  const d = mr.doctor;
  if (!d || !DOCTOR_ACTIVE.has(d.status)) return false;
  if (orphan?.state !== 'gone') return false;
  if (d.agentId) return orphan.agentId === d.agentId;
  return (
    !['queued', 'reviewing'].includes(mr.review?.status ?? '') &&
    !(mr.respond && RESPOND_ACTIVE.has(mr.respond.status))
  );
}

/** Whether a lane (review/respond) was cut down by its executor pane dying:
    the row's orphan is `gone` and the lane is the one it ran. When both
    sides recorded a session id, the ids must agree -- a lane relaunched on
    a fresh session is not interrupted by its predecessor's corpse. When
    either side lacks one (a queued lane, a subject-matched orphan), the
    gone executor is the best signal available and applies. */
function laneInterrupted(
  orphan: { state: string; sessionId?: string | null } | undefined,
  lane: { sessionId?: string | null } | undefined
): boolean {
  if (orphan?.state !== 'gone' || !lane) return false;
  if (lane.sessionId && orphan.sessionId)
    return lane.sessionId === orphan.sessionId;
  return true;
}

/** Where an author action would be on a seatless ("all") board, which owns
    no MR and so offers none. */
const seatHint = (on?: MrLinkTarget | ForgeKind) =>
  `set your seat in board settings to act on your own ${mrNouns(on)}`;

const SEAT_HINT = seatHint('gitlab');

const SEAT_UNVERIFIED_HINT = 'run rt setup to add your GitHub login';

export {
  seatHint,
  SEAT_HINT,
  SEAT_UNVERIFIED_HINT,
  GROUP_LABEL,
  SORT_LABEL,
  ago,
  signOff,
  activeReviewers,
  cleanTitle,
  rowTitle,
  RESPOND_ACTIVE,
  DOCTOR_LABEL,
  DOCTOR_ACTIVE,
  NUDGE_RETRYABLE,
  laneInterrupted,
  doctorInterrupted,
  type SlackMark,
  latchTargets,
  nudgeTargets,
  askOutstanding,
  onSwitchboard,
  engagedWith,
  respondAskBlock,
  firstReviewTargets,
  respondAskTarget,
  draftKey,
  getSlackMarks,
  setSlackMarks,
  mrLine,
  boardSummary,
  THREAD_ICON,
  THREAD_LABEL,
  reviewMenuItems,
  reviewedBy,
  reviewLogged,
  respondChoices,
  respondChoiceLabel,
  roundSuffix,
  doctorItemLabel,
};
