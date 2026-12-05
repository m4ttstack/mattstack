// Whose move it is: why the author moves next, and why this board's user,
// as a reviewer, moves next. Either side can be null, and both can hold.
export default function (mr: CodeMR, ctx: CodeCtx): TurnConfig {
  return { author: authorReason(mr), reviewer: reviewerReason(mr, ctx) };
}

// The first reason that holds wins.
function authorReason(mr: CodeMR): AuthorReason | null {
  if (mr.merging) return null;
  if ((mr.threads?.awaiting ?? 0) > 0) return 'threads';
  if (mr.reviewers.some(r => r.state === 'REQUESTED_CHANGES'))
    return 'changesRequested';
  if (mr.blockers.conflicts) return 'conflicts';
  if (mr.blockers.needsRebase) return 'rebase';
  if (mr.blockers.pipelineFailing) return 'ciFailing';
  if (mr.approved && !mr.blockers.any) return 'readyToMerge';
  return null;
}

function reviewerReason(mr: CodeMR, ctx: CodeCtx): ReviewerReason | null {
  if (ctx.me === null) return null;
  const me = mr.reviewers.find(r => r.username === ctx.me);
  const state = me?.state;
  if (state === 'APPROVED') return null;
  // A reset approval outranks my own open thread: the reviewer owes a look.
  if (state === 'UNAPPROVED') return 'approvalReset';
  const mine = mr.myThreads;
  if (mine && mine.awaiting > 0) return null;
  // Someone not assigned is on the hook only once the author has replied.
  const answered = me
    ? (mine?.replied ?? 0) + (mine?.resolved ?? 0) > 0
    : (mine?.replied ?? 0) > 0;
  if (answered) return 'repliedThreads';
  if (state === 'UNREVIEWED' || state === 'REVIEW_STARTED') return 'assigned';
  return null;
}
