// Invented rows for the code settings tests: one per shape the three
// functions branch on.
import type { ServedRow } from './to-code-mr.ts';

export const FIXTURE_ROSTER = ['kim', 'ravi', 'noor'];

const NO_BLOCKERS = {
  any: false,
  isDraft: false,
  hasConflicts: false,
  needsRebase: false,
  pipelineFailing: false,
  pipelineRunning: false,
  awaitingApprovals: false,
  hasUnresolvedDiscussions: false,
  hasMergeError: false,
  mergeError: null,
};

type Over = Record<string, unknown>;
let next = 100;

export function fixtureRow(over: Over = {}): ServedRow {
  const iid = next++;
  return {
    provider: 'gitlab',
    iid,
    title: `WIDGET-${iid} Tune the sprocket`,
    webUrl: `https://gitlab.example.test/acme/widgets/-/merge_requests/${iid}`,
    state: 'opened',
    isDraft: false,
    author: { id: 'gitlab:1', username: 'ravi', name: 'Ravi', avatarUrl: null },
    assignees: [],
    labels: [],
    createdAt: '2026-11-20T10:00:00Z',
    updatedAt: '2026-11-21T10:00:00Z',
    sourceBranch: `feat/${iid}`,
    targetBranch: 'main',
    behindTarget: 0,
    diff: null,
    pipeline: null,
    pipelineState: 'none',
    reviews: {
      required: 1,
      given: 0,
      remaining: 1,
      isApproved: false,
      approvedBy: [],
      reviewers: [],
      totalAssigned: 0,
      haveActed: 0,
      havePending: 0,
      haveNotStarted: 0,
    },
    blockers: { ...NO_BLOCKERS },
    mergeButton: {
      visible: true,
      disabled: false,
      loading: false,
      label: 'Merge',
    },
    unresolvedThreads: 0,
    reviewerComments: 0,
    threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
    myThreads: { awaiting: 0, replied: 0, resolved: 0 },
    repositoryId: 'gitlab:7',
    rtRepo: 'widgets',
    codeownerSections: [],
    ...over,
  } as unknown as ServedRow;
}

const reviewer = (username: string, reviewState: string | null) => ({
  id: `gitlab:${username}`,
  username,
  name: username,
  avatarUrl: null,
  reviewState,
});

const reviews = (over: Over) => ({
  required: 1,
  given: 0,
  remaining: 1,
  isApproved: false,
  approvedBy: [],
  reviewers: [],
  totalAssigned: 0,
  haveActed: 0,
  havePending: 0,
  haveNotStarted: 0,
  ...over,
});

const blocked = (over: Over) => ({ ...NO_BLOCKERS, any: true, ...over });

const REVIEW_STATES = [
  'APPROVED',
  'REQUESTED_CHANGES',
  'REVIEWED',
  'REVIEW_STARTED',
  'UNAPPROVED',
  'UNREVIEWED',
  null,
];

export const FIXTURE_ROWS: ServedRow[] = [
  fixtureRow(),
  fixtureRow({
    mergeButton: {
      visible: true,
      disabled: true,
      loading: true,
      label: 'Merging',
    },
    threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
  }),
  fixtureRow({ threadSummary: undefined, myThreads: undefined }),
  fixtureRow({
    threadSummary: undefined,
    myThreads: undefined,
    reviews: reviews({ reviewers: [reviewer('kim', 'UNREVIEWED')] }),
  }),
  fixtureRow({ threadSummary: { awaiting: 1, replied: 2, resolved: 0 } }),
  fixtureRow({
    reviews: reviews({ reviewers: [reviewer('noor', 'REQUESTED_CHANGES')] }),
  }),
  ...REVIEW_STATES.map(state =>
    fixtureRow({ reviews: reviews({ reviewers: [reviewer('kim', state)] }) })
  ),
  ...REVIEW_STATES.map(state =>
    fixtureRow({
      reviews: reviews({ reviewers: [reviewer('kim', state)] }),
      myThreads: { awaiting: 0, replied: 1, resolved: 0 },
    })
  ),
  fixtureRow({
    reviews: reviews({ reviewers: [reviewer('kim', 'REVIEWED')] }),
    myThreads: { awaiting: 1, replied: 1, resolved: 0 },
  }),
  fixtureRow({
    reviews: reviews({ reviewers: [reviewer('kim', 'UNAPPROVED')] }),
    myThreads: { awaiting: 2, replied: 0, resolved: 0 },
  }),
  fixtureRow({ myThreads: { awaiting: 0, replied: 0, resolved: 2 } }),
  fixtureRow({ myThreads: { awaiting: 0, replied: 3, resolved: 0 } }),
  fixtureRow({ isDraft: true, blockers: blocked({ isDraft: true }) }),
  fixtureRow({
    isDraft: true,
    slack: { status: 'found', reactions: [], posted: true },
  }),
  fixtureRow({ slack: { status: 'found', reactions: [], posted: true } }),
  fixtureRow({ slack: { status: 'notfound', reactions: [], posted: false } }),
  fixtureRow({
    reviews: reviews({ isApproved: true, given: 1, remaining: 0 }),
  }),
  fixtureRow({
    reviews: reviews({ isApproved: true, given: 1, remaining: 0 }),
    blockers: blocked({ pipelineRunning: true }),
  }),
  fixtureRow({ blockers: blocked({ hasConflicts: true }) }),
  fixtureRow({ blockers: blocked({ needsRebase: true }) }),
  fixtureRow({
    blockers: blocked({ pipelineFailing: true }),
    pipeline: { status: 'failed' },
    pipelineState: 'failed',
  }),
  fixtureRow({
    labels: [
      'ready-for-a-very-careful-review-by-the-platform-group',
      'needs-a-second-pair-of-eyes-from-the-design-system-team',
      'Ready',
    ],
    slack: { status: 'found', reactions: [], posted: true },
    reviews: reviews({ reviewers: [reviewer('noor', 'UNREVIEWED')] }),
  }),
];
