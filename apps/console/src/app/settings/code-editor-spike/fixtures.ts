export type SpikeKey = 'ready' | 'readyActions' | 'authorTurn' | 'reviewerTurn';

export const LABELS: Record<SpikeKey, string> = {
  ready: 'Ready',
  readyActions: 'Ready actions',
  authorTurn: 'Waiting on author',
  reviewerTurn: 'Reviewer turn',
};

export const DEFAULTS: Record<SpikeKey, string> = {
  ready: `// Ready once the MR has been posted in Slack. Return a short reason to show
// on the Ready mark, or null when the MR is not ready.
export default function (mr: CodeMR, ctx: CodeCtx): string | null {
  return mr.slack.posted ? 'posted in Slack' : null;
}
`,
  readyActions: `// The actions "Set to ready" carries out, in order. None by default.
export default function (mr: CodeMR, ctx: CodeCtx): ReadyPlan {
  return [];
}
`,
  authorTurn: `// Why the author moves next, or null. The first reason that holds wins.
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
`,
  reviewerTurn: `// Why this board's user, as a reviewer, moves next, or null.
export default function (mr: CodeMR, ctx: CodeCtx): ReviewerReason | null {
  if (ctx.me === null) return null;
  const me = mr.reviewers.find(r => r.username === ctx.me);
  const state = me?.state;
  if (state === 'APPROVED') return null;
  if (state === 'UNAPPROVED') return 'approvalReset';
  const mine = mr.myThreads;
  if (mine && mine.awaiting > 0) return null;
  const answered = me
    ? (mine?.replied ?? 0) + (mine?.resolved ?? 0) > 0
    : (mine?.replied ?? 0) > 0;
  if (answered) return 'repliedThreads';
  if (state === 'UNREVIEWED' || state === 'REVIEW_STARTED') return 'assigned';
  return null;
}
`,
};

export type PreviewRow = { title: string; author: string; before: string; after: string };

export const PREVIEW: PreviewRow[] = [
  { title: 'Add retry backoff to the sync worker', author: 'rosa', before: 'not ready', after: 'Ready: Ready For Review label' },
  { title: 'Split the invoice exporter into two jobs', author: 'tomas', before: 'not ready', after: 'Ready: Ready For Review label' },
  { title: 'Fix the flaky calendar test', author: 'ines', before: 'Ready: posted in Slack', after: 'not ready' },
];
