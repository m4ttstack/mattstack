// The types team code is written against. Global declarations, so team
// code names CodeMR without an import. CodeMR only grows; reshaping a
// field means a new CODE_API_VERSION.

declare const CODE_API_VERSION: 1;

type CodeReviewState =
  | 'APPROVED'
  | 'REQUESTED_CHANGES'
  | 'REVIEWED'
  | 'REVIEW_STARTED'
  | 'UNAPPROVED'
  | 'UNREVIEWED';

type CodeThreadCounts = {
  /** Threads waiting on the author. */
  awaiting: number;
  /** Threads the author answered that are still open. */
  replied: number;
  resolved: number;
};

/** One merge request as team code sees it. */
interface CodeMR {
  url: string;
  title: string;
  author: { username: string; name: string };
  isDraft: boolean;
  /** A merge is in flight. */
  merging: boolean;
  labels: string[];
  targetBranch: string;
  sourceBranch: string;
  updatedAt: string | null;
  slack: { posted: boolean };
  reviewers: { username: string; state: CodeReviewState | null }[];
  approved: boolean;
  blockers: {
    any: boolean;
    conflicts: boolean;
    needsRebase: boolean;
    pipelineFailing: boolean;
  };
  /** Reviewer threads. Absent until the board has fetched the discussions. */
  threads?: CodeThreadCounts;
  /** The threads this board's user opened. Absent until fetched. */
  myThreads?: CodeThreadCounts;
  pipeline: { status: string } | null;
}

/** What the row does not carry. */
interface CodeCtx {
  /** This board's user, or null when the board has no verified seat. */
  me: string | null;
  /** The time of this run, as an ISO string. */
  now: string;
  /** The team's roster usernames. */
  roster: string[];
}

type AuthorReason =
  | 'threads'
  | 'changesRequested'
  | 'conflicts'
  | 'rebase'
  | 'ciFailing'
  | 'readyToMerge';

type ReviewerReason = 'assigned' | 'approvalReset' | 'repliedThreads';

/** What the turn function returns. Either side can be null, and both can
    hold at once. */
type TurnConfig = {
  /** Why the author moves next, or null. */
  author: AuthorReason | null;
  /** Why this board's user, as a reviewer, moves next, or null. */
  reviewer: ReviewerReason | null;
};

type ReadyAction =
  | { kind: 'clearDraft' }
  | { kind: 'label'; names: string[] }
  | { kind: 'slack' }
  | { kind: 'reviewers'; usernames: string[] }
  | { kind: 'githubTeam'; slug: string }
  | { kind: 'notifyPeers' };

/** The actions marking an MR ready carries out, in order. */
type ReadyPlan = ReadyAction[];

/** What the ready function returns. */
type ReadyConfig = {
  /** A short reason shown on the Ready mark, or null when the MR is not ready. */
  ready: string | null;
  /** The actions Set to ready carries out, in order. */
  actions: ReadyPlan;
};
