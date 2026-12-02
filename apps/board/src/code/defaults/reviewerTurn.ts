// Why this board's user, as a reviewer, moves next, or null.
export default function (mr: CodeMR, ctx: CodeCtx): ReviewerReason | null {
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
