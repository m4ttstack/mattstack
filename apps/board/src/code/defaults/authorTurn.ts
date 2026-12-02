// Why the author moves next, or null. The first reason that holds wins.
export default function (mr: CodeMR, ctx: CodeCtx): AuthorReason | null {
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
