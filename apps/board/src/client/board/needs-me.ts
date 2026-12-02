/** Whether a row needs the board's seat to move, and what kind of move: the
    predicate behind the "Needs me" tab and its grouping. Hot rows are read
    off the status line so the tab and the row can never disagree; the rest
    is the seat's standing relationship to the MR (author or assigned
    reviewer), which the status line only shows when nothing hotter is on. */
import { codeOf } from '../../code/types.ts';
import type { AuthorSignal, ReviewerSignal } from '../../turn.ts';
import type { BoardMRWithReview } from '../types.ts';
import { reviewHeldStanding, rowStatus, type Verb } from './row-status.ts';

export type Need =
  'decide' | 'unstick' | 'respond' | 'fix' | 're-review' | 'review' | 'merge';

/** Group order on the tab: what blocks an agent first, then what blocks the
    author, then the reviewer's queue, then the pleasant one. */
export const NEED_ORDER: readonly Need[] = [
  'decide',
  'unstick',
  'respond',
  'fix',
  're-review',
  'review',
  'merge',
];

export const NEED_LABEL: Record<Need, string> = {
  decide: 'decide',
  unstick: 'unstick',
  respond: 'respond',
  fix: 'fix',
  're-review': 'follow-up review',
  review: 'review',
  merge: 'merge',
};

type Resolved = ReadonlyMap<string, 'posted' | 'dismissed'>;

const DECIDE_VERBS = new Set<Verb['kind']>(['answer', 'read-note']);
const RESPOND_VERBS = new Set<Verb['kind']>([
  'launch-respond',
  'restart-respond',
]);

/** What the status line says about the seat's move: a hot line is always
    theirs (its verb says which kind); a working line means an agent has the
    row for now, so nothing standing counts either; anything else defers to
    the seat's standing relationship. */
function lineNeed(
  mr: BoardMRWithReview,
  now: number,
  resolved: Resolved,
  self: string
): Need | null | 'busy' {
  const { line, bar } = rowStatus(mr, now, resolved, self);
  if (line.tone === 'work') return 'busy';
  if (!bar) return null;
  if (line.tone === 'bad') return 'unstick';
  const kind = line.verbs[0]?.kind;
  if (kind === 're-review') return 're-review';
  if (kind && DECIDE_VERBS.has(kind)) return 'decide';
  if (kind && RESPOND_VERBS.has(kind)) return 'respond';
  return 'unstick';
}

const AUTHOR_NEED: Record<AuthorSignal, Need> = {
  threads: 'respond',
  changesRequested: 'respond',
  conflicts: 'fix',
  rebase: 'fix',
  ciFailing: 'fix',
  readyToMerge: 'merge',
};

const REVIEWER_NEED: Record<ReviewerSignal, Need> = {
  assigned: 'review',
  approvalReset: 're-review',
  repliedThreads: 're-review',
};

export function needOf(
  mr: BoardMRWithReview,
  self: string,
  now: number,
  resolved: Resolved
): Need | null {
  // A merge in flight spins like an agent's run, but it is the seat's own
  // move: the row keeps its place in the merge group until it leaves.
  if (mr.mergeButton.loading && mr.author.username === self) return 'merge';
  const fromLine = lineNeed(mr, now, resolved, self);
  if (fromLine === 'busy') return null;
  if (fromLine) return fromLine;
  // A review that stopped on purpose leaves nothing to do until the MR moves.
  if (reviewHeldStanding(mr)) return null;
  // The row's code answers both sides; its reviewer turn is the seat's.
  if (mr.author.username === self) {
    const s = codeOf(mr).authorTurn;
    return s && AUTHOR_NEED[s];
  }
  const s = codeOf(mr).reviewerTurn;
  return s && REVIEWER_NEED[s];
}
