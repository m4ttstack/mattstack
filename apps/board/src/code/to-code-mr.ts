/// <reference path="./api.d.ts" />
import type { BoardMRWithReview } from '../client/types.ts';

/** A row as withRowState serves it, Slack included. */
export type ServedRow = BoardMRWithReview;

const REVIEW_STATES: ReadonlySet<string> = new Set<CodeReviewState>([
  'APPROVED',
  'REQUESTED_CHANGES',
  'REVIEWED',
  'REVIEW_STARTED',
  'UNAPPROVED',
  'UNREVIEWED',
]);

// The forge's state is a cast string; one CodeMR v1 does not name reads as null.
const reviewState = (raw: unknown): CodeReviewState | null =>
  typeof raw === 'string' && REVIEW_STATES.has(raw)
    ? (raw as CodeReviewState)
    : null;

const counts = (c: {
  awaiting: number;
  replied: number;
  resolved: number;
}) => ({
  awaiting: c.awaiting,
  replied: c.replied,
  resolved: c.resolved,
});

/** The stable view team code reads. The board's own row type changes
    freely; this mapping is what keeps saved code working. */
export function toCodeMR(row: ServedRow): CodeMR {
  return {
    url: row.webUrl ?? '',
    title: row.title,
    author: { username: row.author.username, name: row.author.name },
    isDraft: row.isDraft,
    merging: !!row.mergeButton?.loading,
    labels: [...(row.labels ?? [])],
    targetBranch: row.targetBranch,
    sourceBranch: row.sourceBranch,
    updatedAt: row.updatedAt ?? null,
    slack: { posted: !!row.slack?.posted },
    reviewers: (row.reviews?.reviewers ?? []).map(r => ({
      username: r.username,
      state: reviewState(r.reviewState),
    })),
    approved: !!row.reviews?.isApproved,
    blockers: {
      any: !!row.blockers?.any,
      conflicts: !!row.blockers?.hasConflicts,
      needsRebase: !!row.blockers?.needsRebase,
      pipelineFailing: !!row.blockers?.pipelineFailing,
    },
    ...(row.threadSummary ? { threads: counts(row.threadSummary) } : {}),
    ...(row.myThreads ? { myThreads: counts(row.myThreads) } : {}),
    pipeline: row.pipeline ? { status: row.pipeline.status } : null,
  };
}
