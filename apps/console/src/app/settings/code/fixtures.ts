import type { PreviewChange } from './codeApi';
import { keyName } from './keyName';

export type SpikeKey = 'ready' | 'authorTurn' | 'reviewerTurn';

export const LABELS: Record<SpikeKey, string> = {
  ready: 'Ready',
  authorTurn: 'Waiting on author',
  reviewerTurn: 'Reviewer turn',
};

export const DEFAULTS: Record<SpikeKey, string> = {
  ready: `// Ready once the MR has been posted in Slack. Return a short reason to show
// on the Ready mark, or null when the MR is not ready, and the actions
// "Set to ready" carries out, in order. None by default.
// Each action is one of: { kind: 'clearDraft' }, { kind: 'label', names },
// { kind: 'slack' }, { kind: 'reviewers', usernames },
// { kind: 'githubTeam', slug }, { kind: 'notifyPeers' }.
export default function (mr: CodeMR, ctx: CodeCtx): ReadyConfig {
  return { ready: mr.slack.posted ? 'posted in Slack' : null, actions: [] };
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

const READY_PREVIEW = [
  {
    url: 'https://forge.example/acme/web/-/merge_requests/412',
    title: 'Add retry backoff to the sync worker',
    before: { ready: null, actions: [] },
    after: {
      ready: 'Ready For Review label',
      actions: [{ kind: 'clearDraft' }, { kind: 'slack' }],
    },
  },
  {
    url: 'https://forge.example/acme/web/-/merge_requests/418',
    title: 'Split the invoice exporter into two jobs',
    before: { ready: null, actions: [] },
    after: { ready: 'Ready For Review label', actions: [{ kind: 'slack' }] },
  },
  {
    url: 'https://forge.example/acme/web/-/merge_requests/397',
    title: 'Fix the flaky calendar test',
    before: { ready: 'posted in Slack', actions: [] },
    after: { ready: null, actions: [] },
  },
  {
    url: 'https://forge.example/acme/web/-/merge_requests/405',
    title: 'Move the audit log to its own table',
    before: { ready: 'posted in Slack', actions: [] },
    after: { ready: 'posted in Slack', actions: [{ kind: 'notifyPeers' }] },
  },
];

const AUTHOR_PREVIEW = [
  {
    url: 'https://forge.example/acme/web/-/merge_requests/412',
    title: 'Add retry backoff to the sync worker',
    before: 'threads',
    after: null,
  },
  {
    url: 'https://forge.example/acme/web/-/merge_requests/397',
    title: 'Fix the flaky calendar test',
    before: null,
    after: 'ciFailing',
  },
];

const REVIEWER_PREVIEW = [
  {
    url: 'https://forge.example/acme/web/-/merge_requests/418',
    title: 'Split the invoice exporter into two jobs',
    before: 'assigned',
    after: null,
  },
];

/** Each key's invented preview rows, in that key's answer shape. */
export const PREVIEWS: Record<SpikeKey, PreviewChange[]> = {
  ready: READY_PREVIEW,
  authorTurn: AUTHOR_PREVIEW,
  reviewerTurn: REVIEWER_PREVIEW,
};

/** The fixture rows for a full setting key such as `board.code.ready`. */
export const previewFor = (key: string): PreviewChange[] =>
  PREVIEWS[keyName(key) as SpikeKey] ?? [];
