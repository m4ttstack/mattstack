import { Gitlab, GitbeakerRequestError, GitbeakerRetryError } from '@gitbeaker/rest';
import type { CreateMergeRequestOptions, EditMergeRequestOptions } from '@gitbeaker/rest';
import type {
  GitProvider,
  ByBranchReadOptions,
  FetchPullRequestsOptions,
  FetchMergeRequestIndexOptions,
  FetchMergeRequestMetricsOptions,
  FetchGroupProjectsOptions,
  FetchProjectOptions,
  FetchProjectPipelinesOptions,
  FetchUserEventsOptions,
  MRState,
  RequestReReviewOptions,
} from './GitProvider.ts';
import { parseUpdatedAfter, requireProjectPath } from './GitProvider.ts';
import { gitlabReadiness } from './readiness.ts';
import type {
  BranchProtectionRule,
  CommentAnchor,
  CreatePullRequestInput,
  DiffStats,
  FetchApprovalRulesOptions,
  InvalidationBatch,
  JobDetail,
  MergeabilityCheck,
  MergePullRequestInput,
  MergePullRequestResult,
  MergeRequestIndexRow,
  MergeRequestMetrics,
  MetricsNote,
  MRApprovalRules,
  MRDetail,
  FetchSummariesOptions,
  InlineCommentResult,
  NoteRef,
  NoteWriteResult,
  ReviewSubmission,
  ReviewSubmitResult,
  Pipeline,
  PipelineJob,
  PipelineListEntry,
  PipelineSummary,
  ProjectLabel,
  ProjectRef,
  ProviderCapabilities,
  PullRequest,
  PullRequestSummary,
  Reviewer,
  UpdatePullRequestInput,
  UserEvent,
  UserRef,
  WatchEventsOptions,
} from './types.ts';
import { isTransitionalMergeStatus } from './types.ts';
import { EmptyDiscussionError, ForgeHttpError, ReadBackFailedError } from './errors.ts';
import { NoteMutator, type ReviewerState } from './NoteMutator.ts';
import { buildTextPosition, submitGitLabReview } from './gitlabReview.ts';
import { parseCodeownerSections } from './codeowners.ts';
import { type ForgeLogger, noopLogger } from './logger.ts';
import { MRDetailFetcher } from './MRDetailFetcher.ts';
import { ActionCableClient } from './ActionCableClient.ts';
import {
  createRealtimeWatcher,
  type RealtimeWatcherOptions,
  type WatcherSubscribeCallbacks,
} from './RealtimeWatcher.ts';
import { startEventsWatcher } from './EventsWatcher.ts';
import type { FetchEvents, GitLabEvent } from './EventsPoller.ts';
import { safeEmit, instrumentGitbeaker, type OnRequestHook, type RequestInfo } from './instrumentation.ts';
import { RetryableError, asRetryable, isTransientStatus, retryAfterMs, withRetry } from './retry.ts';
import { glanceRequesterFn } from './gitbeakerRequester.ts';
import { fetchSameOrigin } from './sameOriginFetch.ts';
import { throwIfGitLabRateLimited, withGitLabRateLimit } from './gitlabRateLimit.ts';

export interface RequestIO {
  signal?: AbortSignal;
  retry?: boolean;
  /** `'manual'` hands a 3xx back to the caller, so the token header never follows a redirect to another host. */
  redirect?: 'manual';
}

// ---------------------------------------------------------------------------
// Repository ID helpers
// ---------------------------------------------------------------------------

/**
 * Strips the provider prefix from a scoped repositoryId and returns the
 * numeric GitLab project ID needed for REST API calls.
 * e.g. "gitlab:42" → 42
 */
export function parseGitLabRepoId(repositoryId: string): number {
  const parts = repositoryId.split(':');
  return parseInt(parts.at(-1) ?? '0', 10);
}

// ---------------------------------------------------------------------------
// GraphQL query (same fragment as GraphQLQueries.swift mrDashboardFieldsFragment)
// ---------------------------------------------------------------------------

export const MR_DASHBOARD_FRAGMENT = `
  fragment MRDashboardFields on MergeRequest {
    id iid projectId title description state draft
    sourceBranch targetBranch webUrl
    targetProject { repository { rootRef } }
    diffHeadSha
    updatedAt createdAt mergedAt
    conflicts
    detailedMergeStatus
    approved
    approvalsRequired: groupedApprovalsRequired
    diffStatsSummary { additions deletions fileCount }
    author { id username name avatarUrl }
    assignees(first: 20) { nodes { id username name avatarUrl } }
    reviewers(first: 20) { nodes { id username name avatarUrl mergeRequestInteraction { reviewState } } }
    approvedBy(first: 20) { nodes { id username name avatarUrl } }
    approvalsLeft: groupedApprovalsLeft
    resolvableDiscussionsCount
    resolvedDiscussionsCount
    autoMergeEnabled
    autoMergeStrategy
    mergeUser { id username name avatarUrl }
    mergeAfter
    rebaseInProgress
    mergeOngoing
    inProgressMergeCommitSha
    mergeError
    shouldBeRebased
    squash
    squashOnMerge
    mergeTrainIndex
    mergeabilityChecks { identifier status }
    blockingMergeRequests { totalCount }
    headPipeline {
      id iid status sha ref mergeRequestEventType
      createdAt
      path
      stages(first: 20) { nodes {
        name
        jobs(first: 50) { nodes {
          id name status
          duration
          allowFailure
          webPath
          stage { name }
        }}
      }}
    }
  }
`;

/**
 * List-weight twin of MR_DASHBOARD_FRAGMENT: identical fields except
 * `headPipeline` drops the `stages/jobs` trees down to `{ id status }`.
 * ~10x cheaper per page on large projects and immune to GitLab's resolver
 * timeouts on CI job trees (section 5.7 of the typed-stores design). Per-MR
 * job detail stays available via fetchSingleMR, which always uses the full
 * MRDashboardFields fragment.
 */
export const MR_LIST_FRAGMENT = `
  fragment MRListFields on MergeRequest {
    id iid projectId title description state draft
    sourceBranch targetBranch webUrl
    targetProject { repository { rootRef } }
    diffHeadSha
    updatedAt createdAt mergedAt
    conflicts
    detailedMergeStatus
    approved
    approvalsRequired: groupedApprovalsRequired
    diffStatsSummary { additions deletions fileCount }
    author { id username name avatarUrl }
    assignees(first: 20) { nodes { id username name avatarUrl } }
    reviewers(first: 20) { nodes { id username name avatarUrl mergeRequestInteraction { reviewState } } }
    approvedBy(first: 20) { nodes { id username name avatarUrl } }
    approvalsLeft: groupedApprovalsLeft
    resolvableDiscussionsCount
    resolvedDiscussionsCount
    autoMergeEnabled
    autoMergeStrategy
    mergeUser { id username name avatarUrl }
    mergeAfter
    rebaseInProgress
    mergeOngoing
    inProgressMergeCommitSha
    mergeError
    shouldBeRebased
    squash
    squashOnMerge
    mergeTrainIndex
    mergeabilityChecks { identifier status }
    blockingMergeRequests { totalCount }
    headPipeline {
      id status sha ref mergeRequestEventType
    }
  }
`;

/**
 * Label names, selected beside the fragment on the reads a board builds rows
 * from. Kept off MRDashboardFields: the currentUser dashboard documents sit at
 * 247 of gitlab.com's 250 complexity cap.
 */
const MR_LABELS_SELECTION = 'labels(first: 20) { nodes { title } }';

const AUTHORED_QUERY = `
  query GlanceDashboardAuthored($state: MergeRequestState!) {
    currentUser {
      authoredMergeRequests(state: $state, first: 100) {
        nodes { ...MRDashboardFields }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

const REVIEWING_QUERY = `
  query GlanceDashboardReviewing($state: MergeRequestState!) {
    currentUser {
      reviewRequestedMergeRequests(state: $state, first: 100) {
        nodes { ...MRDashboardFields }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

const ASSIGNED_QUERY = `
  query GlanceDashboardAssigned($state: MergeRequestState!) {
    currentUser {
      assignedMergeRequests(state: $state, first: 100) {
        nodes { ...MRDashboardFields }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

// ---------------------------------------------------------------------------
// Raw GQL response shapes (only the fields we use)
// ---------------------------------------------------------------------------

interface GQLUser {
  id: string;
  username: string;
  name: string;
  avatarUrl: string | null;
}

/** Reviewer node — GQLUser + the per-reviewer interaction state. */
interface GQLReviewerNode extends GQLUser {
  mergeRequestInteraction: { reviewState: string | null } | null;
}

interface GQLJob {
  id: string;
  name: string;
  status: string;
  duration: number | null;
  allowFailure: boolean;
  webPath: string | null;
  stage: { name: string };
  downstreamPipeline?: GQLPipeline | null;
}

interface GQLStage {
  name: string;
  jobs: { nodes: GQLJob[] };
}

interface GQLPipeline {
  id: string;
  status: string;
  createdAt: string | null;
  path: string | null;
  sha?: string | null;
  ref?: string | null;
  mergeRequestEventType?: string | null;
  /** Absent on list-weight fragment responses (no stages/jobs trees). */
  stages?: { nodes: GQLStage[] };
}

interface GQLDiffStats {
  additions: number;
  deletions: number;
  fileCount: number;
}

interface GQLMR {
  id: string;
  iid: string;
  projectId: number;
  title: string;
  description: string | null;
  state: string;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  webUrl: string;
  targetProject?: { repository?: { rootRef: string | null } | null } | null;
  diffHeadSha: string | null;
  updatedAt: string;
  createdAt: string;
  mergedAt?: string | null;
  conflicts: boolean;
  detailedMergeStatus: string | null;
  approved: boolean;
  diffStatsSummary: GQLDiffStats | null;
  author: GQLUser;
  assignees: { nodes: GQLUser[] };
  reviewers: { nodes: GQLReviewerNode[] };
  /** Present only on documents that select MR_LABELS_SELECTION. */
  labels?: { nodes: Array<{ title: string }> } | null;
  approvedBy: { nodes: GQLUser[] };
  approvalsLeft: number | null;
  resolvableDiscussionsCount: number | null;
  resolvedDiscussionsCount: number | null;
  autoMergeEnabled: boolean;
  autoMergeStrategy: string | null;
  mergeUser: GQLUser | null;
  mergeAfter: string | null;
  rebaseInProgress: boolean;
  mergeOngoing: boolean;
  inProgressMergeCommitSha: string | null;
  mergeError: string | null;
  shouldBeRebased: boolean;
  squash: boolean;
  squashOnMerge: boolean;
  mergeTrainIndex: number | null;
  mergeabilityChecks: Array<{ identifier: string; status: string }>;
  blockingMergeRequests: { totalCount: number } | null;
  approvalsRequired: number | null;
  headPipeline: GQLPipeline | null;
}

interface AuthoredResponse {
  currentUser: { authoredMergeRequests: { nodes: GQLMR[] } };
}
interface ReviewingResponse {
  currentUser: { reviewRequestedMergeRequests: { nodes: GQLMR[] } };
}
interface AssignedResponse {
  currentUser: { assignedMergeRequests: { nodes: GQLMR[] } };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * glance's gitbeaker handler (`gitbeakerRequester.ts`) retries only a read's
 * 502, and its retry error carries no response to read a reason phrase from.
 * A 429 becomes RateLimitedError instead; its entry here covers a retry error
 * from any other gitbeaker handler.
 */
const RETRIED_STATUS_TEXT: Record<number, string> = { 429: 'Too Many Requests', 502: 'Bad Gateway' };

/** Extract numeric ID from a GQL global ID like "gid://gitlab/MergeRequest/12345". */
function numericId(gid: string): number {
  const parts = gid.split('/');
  return parseInt(parts[parts.length - 1] ?? '0', 10);
}

/** `gitlab:mr:12345` (a `PullRequest.id`) back to the GID ActionCable subscribes by. */
function mergeRequestGid(pullRequestId: string): string {
  return `gid://gitlab/MergeRequest/${pullRequestId.split(':').pop()}`;
}

const MR_CABLE_CHANNELS = [
  'mergeRequestMergeStatusUpdated',
  'mergeRequestApprovalStateUpdated',
  'mergeRequestReviewersUpdated',
] as const;

/** Build a scoped domain ID from a GitLab numeric integer. */
function domainId(type: string, id: number | string): string {
  return `gitlab:${type}:${id}`;
}

/**
 * An avatar URL that renders in an <img>: an instance-relative path is made
 * absolute, and `private_token` is appended, since a private instance's
 * uploads need it, but only when the URL is on the GitLab host's own origin.
 * A user with no upload gets a gravatar URL, and the token must never go there.
 */
function gitlabAvatarUrl(avatarUrl: string | null, baseURL?: string, token?: string): string | null {
  if (!avatarUrl) return avatarUrl;
  const absolute = baseURL && avatarUrl.startsWith('/') ? `${baseURL}${avatarUrl}` : avatarUrl;
  if (!token || !baseURL || !URL.canParse(absolute) || new URL(absolute).origin !== new URL(baseURL).origin) return absolute;
  const sep = absolute.includes('?') ? '&' : '?';
  return `${absolute}${sep}private_token=${token}`;
}

function toUserRef(u: GQLUser, baseURL?: string, token?: string): UserRef {
  return {
    id: `gitlab:user:${numericId(u.id)}`,
    username: u.username,
    name: u.name,
    avatarUrl: gitlabAvatarUrl(u.avatarUrl, baseURL, token),
  };
}

function toReviewer(u: GQLReviewerNode, baseURL?: string, token?: string): Reviewer {
  return {
    ...toUserRef(u, baseURL, token),
    reviewState: (u.mergeRequestInteraction?.reviewState ?? null) as Reviewer['reviewState'],
  };
}

function toPipeline(p: GQLPipeline, baseURL: string): Pipeline {
  const allJobs: PipelineJob[] = (p.stages?.nodes ?? []).flatMap((stage) =>
    stage.jobs.nodes.map((job) => ({
      id: `gitlab:job:${numericId(job.id)}`,
      name: job.name,
      stage: job.stage.name,
      status: job.status.toLowerCase(),
      allowFailure: job.allowFailure,
      duration: job.duration,
      webUrl: job.webPath ? `${baseURL}${job.webPath}` : null,
      downstreamPipeline: job.downstreamPipeline ? toPipeline(job.downstreamPipeline, baseURL) : null,
    })),
  );

  return {
    id: domainId('pipeline', numericId(p.id)),
    status: normalizePipelineStatus(p),
    sha: p.sha ?? null,
    ref: p.ref ?? null,
    mergeRequestEventType: toEventType(p.mergeRequestEventType),
    createdAt: p.createdAt,
    webUrl: p.path ? `${baseURL}${p.path}` : null,
    jobs: allJobs,
  };
}

function toEventType(v: string | null | undefined): Pipeline['mergeRequestEventType'] {
  const t = v?.toLowerCase();
  return t === 'merged_result' || t === 'detached' || t === 'merge_train' ? t : null;
}

/**
 * Mirrors PipelineStatus.successWithWarnings logic from Swift:
 * if any non-allow-failure job failed → "failed"
 * if any allow-failure job failed but overall status is success → "success_with_warnings"
 */
function normalizePipelineStatus(p: GQLPipeline): string {
  const allJobs = (p.stages?.nodes ?? []).flatMap((s) => s.jobs.nodes);
  const status = p.status.toLowerCase();
  const hasAllowFailFailed = allJobs.some((j) => j.allowFailure && j.status.toLowerCase() === 'failed');
  if (status === 'success' && hasAllowFailFailed) {
    return 'success_with_warnings';
  }
  return status;
}

/**
 * GitLab's own draft-title patterns: `Draft:`, `[Draft]`, `(Draft)`, any case.
 * Draft state is a function of the title, not a field you can set.
 */
const DRAFT_TITLE_PREFIX = /^\s*(?:\[draft\]|\(draft\)|draft:)\s*/i;

/** The title without its draft marker. Titles that carry none are unchanged. */
export function stripDraftPrefix(title: string): string {
  return title.replace(DRAFT_TITLE_PREFIX, '');
}

/**
 * The wire title for an MR that should be in `draft` state.
 *
 * The prefix is GitLab's only mechanism for this: the REST API has no `draft`
 * parameter on create or edit (MAT-15). It is applied here, at the wire
 * boundary, and stripped again in `toMR`, so a caller's stored title never
 * grows a "Draft:" it did not write.
 *
 * Exported for consumers composing a title to pass through
 * `updatePullRequest` alongside `draft` (MAT-157); without it they would
 * have to copy the marker set and track it by hand.
 */
export function draftTitle(title: string, draft: boolean): string {
  const base = stripDraftPrefix(title);
  return draft ? `Draft: ${base}` : base;
}

function toMR(
  gql: GQLMR,
  role: string,
  baseURL: string,
  divergedCommitsCount: number | null = null,
  token?: string,
): PullRequest {
  const resolvable = gql.resolvableDiscussionsCount ?? 0;
  const resolved = gql.resolvedDiscussionsCount ?? 0;
  const unresolvedThreadCount = Math.max(0, resolvable - resolved);

  const diffStats: DiffStats | null = gql.diffStatsSummary
    ? {
        additions: gql.diffStatsSummary.additions,
        deletions: gql.diffStatsSummary.deletions,
        filesChanged: gql.diffStatsSummary.fileCount,
      }
    : null;

  // GitLab GraphQL returns detailedMergeStatus as an uppercase enum (e.g. MERGEABLE).
  // Downstream code compares against lowercase values, so normalize at the boundary.
  const detailedMergeStatus = gql.detailedMergeStatus?.toLowerCase() ?? null;

  const rootRef = gql.targetProject?.repository?.rootRef ?? null;

  const pr: PullRequest = {
    id: `gitlab:mr:${numericId(gql.id)}`,
    iid: parseInt(gql.iid, 10),
    repositoryId: `gitlab:${gql.projectId}`,
    // The "Draft:" prefix is GitLab's transport for `draft`, not part of the
    // title the author wrote. Consumers persist and render this string, and
    // `draft` below already carries the state.
    title: gql.draft ? stripDraftPrefix(gql.title) : gql.title,
    description: gql.description ?? null,
    state: gql.state,
    draft: gql.draft,
    // GitLab's `conflicts` boolean is async — it can briefly return false
    // while the conflict check re-runs (e.g. after a pipeline update).
    // `detailedMergeStatus === 'conflict'` only helps when CONFLICT is the
    // sole blocker; with multiple blockers GitLab surfaces a different status.
    // The dedicated CONFLICT mergeability check is stable regardless of how
    // many other blockers are present.
    conflicts:
      gql.conflicts ||
      detailedMergeStatus === 'conflict' ||
      (gql.mergeabilityChecks ?? []).some((c) => c.identifier === 'CONFLICT' && c.status === 'FAILED'),

    webUrl: gql.webUrl,
    sourceBranch: gql.sourceBranch,
    targetBranch: gql.targetBranch,
    isStacked: !!rootRef && gql.targetBranch !== rootRef,
    createdAt: gql.createdAt,
    updatedAt: gql.updatedAt,
    mergedAt: gql.mergedAt ?? null,
    sha: gql.diffHeadSha,
    author: toUserRef(gql.author, baseURL, token),
    assignees: gql.assignees.nodes.map((u) => toUserRef(u, baseURL, token)),
    ...(gql.labels !== undefined && { labels: (gql.labels?.nodes ?? []).map((l) => l.title) }),
    reviewers: gql.reviewers.nodes.map((u) => toReviewer(u, baseURL, token)),
    roles: [role],
    pipeline: gql.headPipeline ? toPipeline(gql.headPipeline, baseURL) : null,
    unresolvedThreadCount,
    approvalsLeft: gql.approvalsLeft ?? 0,
    approved: gql.approved ?? false,
    approvedBy: gql.approvedBy.nodes.map((u) => toUserRef(u, baseURL, token)),
    diffStats,
    detailedMergeStatus,
    autoMergeEnabled: gql.autoMergeEnabled ?? false,
    autoMergeStrategy: gql.autoMergeStrategy ?? null,
    mergeUser: gql.mergeUser ? toUserRef(gql.mergeUser, baseURL, token) : null,
    mergeAfter: gql.mergeAfter ?? null,
    divergedCommitsCount,
    rebaseInProgress: gql.rebaseInProgress ?? false,
    mergeOngoing: gql.mergeOngoing ?? false,
    inProgressMergeCommitSha: gql.inProgressMergeCommitSha ?? null,
    mergeError: gql.mergeError ?? null,
    shouldBeRebased: gql.shouldBeRebased ?? false,
    mergeabilityChecks: (gql.mergeabilityChecks ?? []).map(
      (c): MergeabilityCheck => ({ identifier: c.identifier, status: c.status }),
    ),
    blockingMergeRequestsCount: gql.blockingMergeRequests?.totalCount ?? 0,
    approvalsRequired: gql.approvalsRequired ?? 0,
    squash: gql.squash ?? false,
    squashOnMerge: gql.squashOnMerge ?? false,
    mergeTrainIndex: gql.mergeTrainIndex ?? null,
  };
  pr.readiness = gitlabReadiness(pr);
  return pr;
}

// ---------------------------------------------------------------------------
// Single-MR detail query (used by SubscriptionManager on userMergeRequestUpdated)
// ---------------------------------------------------------------------------

const MR_DETAIL_QUERY = `
  query GlanceMRDetail($projectPath: ID!, $iid: String!) {
    project(fullPath: $projectPath) {
      mergeRequest(iid: $iid) {
        ...MRDashboardFields
        ${MR_LABELS_SELECTION}
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

interface MRDetailResponse {
  project: { mergeRequest: GQLMR | null } | null;
}

/**
 * Per-iid reads in flight at once. withGitLabRateLimit only waits out a 429
 * after the fact; this keeps a large batch from spending gitlab.com's 100
 * requests a minute in one burst.
 */
const IID_READS_IN_FLIGHT = 4;

async function mapInFlight<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface MRBranchPageResponse {
  project: {
    mergeRequests: { nodes: GQLMR[]; pageInfo?: { hasNextPage: boolean; endCursor: string | null } };
  } | null;
}

/** All MRs in a project by a single author, with full dashboard fields. */
const MR_BY_AUTHOR_QUERY = `
  query GlanceMRByAuthor($projectPath: ID!, $author: String!, $state: MergeRequestState, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(authorUsername: $author, state: $state, first: 75, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ...MRDashboardFields
          ${MR_LABELS_SELECTION}
        }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

/** All MRs in a project, cursor-paginated (member-blind team/project view). */
const MR_PROJECT_QUERY = `
  query GlanceMRProject($projectPath: ID!, $state: MergeRequestState, $ua: Time, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(state: $state, updatedAfter: $ua, first: 50, after: $after, sort: UPDATED_DESC) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ...MRDashboardFields
          ${MR_LABELS_SELECTION}
        }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

/** Variant without the state filter, for multi-state requests. */
const MR_PROJECT_QUERY_NO_STATE = `
  query GlanceMRProjectAll($projectPath: ID!, $ua: Time, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(updatedAfter: $ua, first: 50, after: $after, sort: UPDATED_DESC) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ...MRDashboardFields
          ${MR_LABELS_SELECTION}
        }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

/** List-weight twin of MR_PROJECT_QUERY: same shape, ...MRListFields instead. */
const MR_PROJECT_LIST_QUERY = `
  query GlanceMRProjectList($projectPath: ID!, $state: MergeRequestState, $ua: Time, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(state: $state, updatedAfter: $ua, first: 50, after: $after, sort: UPDATED_DESC) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ...MRListFields
          ${MR_LABELS_SELECTION}
        }
      }
    }
  }
  ${MR_LIST_FRAGMENT}
`;

/** List-weight twin of MR_PROJECT_QUERY_NO_STATE. */
const MR_PROJECT_LIST_QUERY_NO_STATE = `
  query GlanceMRProjectListAll($projectPath: ID!, $ua: Time, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(updatedAfter: $ua, first: 50, after: $after, sort: UPDATED_DESC) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ...MRListFields
          ${MR_LABELS_SELECTION}
        }
      }
    }
  }
  ${MR_LIST_FRAGMENT}
`;

interface MRProjectResponse {
  project: {
    mergeRequests: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: GQLMR[];
    };
  } | null;
}

/** Approval-rules discovery fragment: deliberately minimal. Wide queries
    carrying per-MR dashboard resolvers are the timeout class the scoped
    sync exists to avoid; this one is iid + rules only. */
const MR_APPROVAL_RULES_QUERY = `
  query GlanceMRApprovalRules($projectPath: ID!, $ua: Time, $first: Int!, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(state: opened, updatedAfter: $ua, draft: false, first: $first, after: $after, sort: UPDATED_DESC) {
        pageInfo { hasNextPage endCursor }
        nodes { iid approvalState { rules { type approved section } } }
      }
    }
  }
`;

const MR_APPROVAL_RULES_BY_IID_QUERY = `
  query GlanceMRApprovalRulesByIid($projectPath: ID!, $iids: [String!]) {
    project(fullPath: $projectPath) {
      mergeRequests(iids: $iids) {
        nodes { iid approvalState { rules { type approved section } } }
      }
    }
  }
`;

interface ApprovalRulesResponse {
  project: {
    mergeRequests: {
      pageInfo?: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{ iid: string; approvalState: { rules: Array<{ type: string; approved: boolean; section: string | null }> } | null }>;
    } | null;
  } | null;
}

/** GitLab's documented CODEOWNERS locations in its precedence order (root,
    then docs/, then .gitlab/): the first that exists is the one GitLab reads.
    No `ref`: GitLab resolves the default branch, which is the only branch
    whose sections new MRs will match. */
const CODEOWNERS_PATHS = ['CODEOWNERS', 'docs/CODEOWNERS', '.gitlab/CODEOWNERS'] as const;

const CODEOWNERS_BLOBS_QUERY = `
  query GlanceCodeownersBlobs($projectPath: ID!, $paths: [String!]!) {
    project(fullPath: $projectPath) {
      repository {
        blobs(paths: $paths) { nodes { path rawTextBlob } }
      }
    }
  }
`;

interface CodeownersBlobsResponse {
  project: {
    repository: {
      blobs: { nodes: Array<{ path: string; rawTextBlob: string | null }> } | null;
    } | null;
  } | null;
}

const MR_INDEX_FIELDS = `
  iid title state createdAt updatedAt mergedAt sourceBranch
  author { username }
  project { fullPath }
  labels(first: 100) { nodes { title } }
`;

/**
 * The index query for one root. Built rather than written four times: group
 * and project roots differ only in `includeSubgroups`, and GitLab reads a
 * null `state` argument as a filter, so a request for several states must
 * omit the variable entirely.
 */
/**
 * `query` with a negated target-branch filter on its mergeRequests field.
 * Applied only when a caller excludes something, so every other request stays
 * the exact query GitLab always received (an older self-managed instance may
 * not accept the argument). GitLab reads a null or empty list as no filter.
 */
function excludingTargets(query: string): string {
  return query
    .replace(/query (\w+)\(/, (_m, name: string) => `query ${name}($notTarget: [String!], `)
    .replace('mergeRequests(', () => 'mergeRequests(not: { targetBranches: $notTarget }, ');
}

function targetsToExclude(branches: string[] | undefined): string[] | null {
  return branches && branches.length > 0 ? branches : null;
}

function mrIndexQuery(root: 'group' | 'project', withState: boolean): string {
  const scopeArg = root === 'group' ? 'includeSubgroups: true, ' : '';
  const stateVar = withState ? ', $state: MergeRequestState' : '';
  const stateArg = withState ? 'state: $state, ' : '';
  return `
    query GlanceMRIndex($fullPath: ID!, $ua: Time!, $after: String${stateVar}) {
      ${root}(fullPath: $fullPath) {
        mergeRequests(${scopeArg}${stateArg}updatedAfter: $ua, sort: UPDATED_DESC, first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ${MR_INDEX_FIELDS} }
        }
      }
    }
  `;
}

interface GQLIndexNode {
  iid: string;
  title: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  sourceBranch: string;
  author: { username: string } | null;
  project: { fullPath: string };
  labels: { nodes: Array<{ title: string }> } | null;
}

interface MRIndexConnection {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: GQLIndexNode[];
}

interface MRIndexResponse {
  group?: { mergeRequests: MRIndexConnection } | null;
  project?: { mergeRequests: MRIndexConnection } | null;
}

function toIndexRow(n: GQLIndexNode): MergeRequestIndexRow {
  return {
    iid: parseInt(n.iid, 10),
    projectPath: n.project.fullPath,
    title: n.title,
    state: n.state.toLowerCase(),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    mergedAt: n.mergedAt ?? null,
    authorUsername: n.author?.username ?? null,
    sourceBranch: n.sourceBranch,
    labels: (n.labels?.nodes ?? []).map((l) => l.title),
  };
}

const MR_METRICS_NOTE_FIELDS = 'system createdAt author { username } position { __typename }';

const MR_METRICS_QUERY = `
  query GlanceMRMetrics($fullPath: ID!, $iid: String!) {
    project(fullPath: $fullPath) {
      id
      mergeRequest(iid: $iid) {
        description
        diffStatsSummary { additions deletions fileCount }
        diffStats { path additions deletions }
        labels(first: 100) { nodes { title } }
        approvedBy(first: 100) { nodes { username } }
        notes(first: 100) {
          pageInfo { hasNextPage endCursor }
          nodes { ${MR_METRICS_NOTE_FIELDS} }
        }
      }
    }
  }
`;

const MR_METRICS_NOTES_QUERY = `
  query GlanceMRMetricsNotes($fullPath: ID!, $iid: String!, $after: String!) {
    project(fullPath: $fullPath) {
      mergeRequest(iid: $iid) {
        notes(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { ${MR_METRICS_NOTE_FIELDS} }
        }
      }
    }
  }
`;

interface GQLMetricsNote {
  system: boolean;
  createdAt: string;
  author: { username: string } | null;
  position: { __typename: string } | null;
}

interface GQLNotesConnection {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: GQLMetricsNote[];
}

interface MRMetricsResponse {
  project: {
    mergeRequest: {
      description: string | null;
      diffStatsSummary: GQLDiffStats | null;
      diffStats: Array<{ path: string; additions: number; deletions: number }> | null;
      labels: { nodes: Array<{ title: string }> } | null;
      approvedBy: { nodes: Array<{ username: string }> } | null;
      notes: GQLNotesConnection;
    } | null;
  } | null;
}

interface MRMetricsNotesResponse {
  project: { mergeRequest: { notes: GQLNotesConnection } | null } | null;
}

function toMetricsNote(n: GQLMetricsNote): MetricsNote {
  return {
    authorUsername: n.author?.username ?? null,
    createdAt: n.createdAt,
    system: n.system,
    inline: n.position !== null,
  };
}

const GROUP_PROJECTS_QUERY = `
  query GlanceGroupProjects($fullPath: ID!, $after: String) {
    group(fullPath: $fullPath) {
      projects(includeSubgroups: true, first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { fullPath }
      }
    }
  }
`;

/**
 * Pages of 50, not 100: with the full dashboard fragment and `pageInfo`,
 * gitlab.com scores a page of 100 at 253, over its cap of 250, and refuses
 * the read. A page of 50 scores 190.
 */
const MR_BY_BRANCHES_QUERY = `
  query GlanceMRByBranches($projectPath: ID!, $branches: [String!], $state: MergeRequestState, $after: String) {
    project(fullPath: $projectPath) {
      mergeRequests(sourceBranches: $branches, state: $state, first: 50, after: $after, sort: CREATED_DESC) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ...MRDashboardFields
          ${MR_LABELS_SELECTION}
        }
      }
    }
  }
  ${MR_DASHBOARD_FRAGMENT}
`;

/**
 * Every GraphQL document this provider can send, under a stable label.
 * gitlab.com refuses a document it scores over 250, and only GitLab can
 * compute the score, so tests/gitlab-complexity-budget.test.ts holds each
 * entry to the score last measured there. A document left out of this map
 * is one nothing measures.
 */
export const GITLAB_GRAPHQL_DOCUMENTS = {
  GlanceDashboardAuthored: AUTHORED_QUERY,
  GlanceDashboardReviewing: REVIEWING_QUERY,
  GlanceDashboardAssigned: ASSIGNED_QUERY,
  GlanceMRDetail: MR_DETAIL_QUERY,
  GlanceMRByAuthor: MR_BY_AUTHOR_QUERY,
  'GlanceMRByAuthor.excludingTargets': excludingTargets(MR_BY_AUTHOR_QUERY),
  GlanceMRProject: MR_PROJECT_QUERY,
  'GlanceMRProject.excludingTargets': excludingTargets(MR_PROJECT_QUERY),
  GlanceMRProjectAll: MR_PROJECT_QUERY_NO_STATE,
  'GlanceMRProjectAll.excludingTargets': excludingTargets(MR_PROJECT_QUERY_NO_STATE),
  GlanceMRProjectList: MR_PROJECT_LIST_QUERY,
  'GlanceMRProjectList.excludingTargets': excludingTargets(MR_PROJECT_LIST_QUERY),
  GlanceMRProjectListAll: MR_PROJECT_LIST_QUERY_NO_STATE,
  'GlanceMRProjectListAll.excludingTargets': excludingTargets(MR_PROJECT_LIST_QUERY_NO_STATE),
  GlanceMRApprovalRules: MR_APPROVAL_RULES_QUERY,
  'GlanceMRApprovalRules.excludingTargets': excludingTargets(MR_APPROVAL_RULES_QUERY),
  GlanceMRApprovalRulesByIid: MR_APPROVAL_RULES_BY_IID_QUERY,
  GlanceCodeownersBlobs: CODEOWNERS_BLOBS_QUERY,
  'GlanceMRIndex.group': mrIndexQuery('group', false),
  'GlanceMRIndex.group.state': mrIndexQuery('group', true),
  'GlanceMRIndex.group.excludingTargets': excludingTargets(mrIndexQuery('group', false)),
  'GlanceMRIndex.group.state.excludingTargets': excludingTargets(mrIndexQuery('group', true)),
  'GlanceMRIndex.project': mrIndexQuery('project', false),
  'GlanceMRIndex.project.state': mrIndexQuery('project', true),
  'GlanceMRIndex.project.excludingTargets': excludingTargets(mrIndexQuery('project', false)),
  'GlanceMRIndex.project.state.excludingTargets': excludingTargets(mrIndexQuery('project', true)),
  GlanceMRMetrics: MR_METRICS_QUERY,
  GlanceMRMetricsNotes: MR_METRICS_NOTES_QUERY,
  GlanceGroupProjects: GROUP_PROJECTS_QUERY,
  GlanceMRByBranches: MR_BY_BRANCHES_QUERY,
} as const satisfies Record<string, string>;

type MeasuredDocument = string & { readonly __measured: true };

/** runQuery takes only what this returns, so a document nothing measures does not compile. */
function measured(label: keyof typeof GITLAB_GRAPHQL_DOCUMENTS): MeasuredDocument {
  return GITLAB_GRAPHQL_DOCUMENTS[label] as MeasuredDocument;
}

interface GroupProjectsResponse {
  group: {
    projects: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{ fullPath: string }>;
    };
  } | null;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Throws unless `value` is an instant with an explicit time and zone; Date.parse alone admits date-only and zoneless-local values. */
function requireInstant(op: string, field: string, value: string): void {
  if (!ISO_INSTANT.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error(`${op}: ${field} must be an ISO-8601 instant, got "${value}"`);
  }
}

// ---------------------------------------------------------------------------
// GitLabProvider
// ---------------------------------------------------------------------------

export class GitLabProvider implements GitProvider {
  readonly providerName = 'gitlab' as const;
  readonly baseURL: string;
  private readonly token: string;
  private readonly log: ForgeLogger;
  private readonly mrDetailFetcher: MRDetailFetcher;
  /** Typed REST client. All non-GraphQL API calls go through this. */
  private readonly gb: InstanceType<typeof Gitlab>;
  private readonly onRequest?: OnRequestHook;
  private readonly notes: NoteMutator;

  // ── Shared ActionCable connection ────────────────────────────────────
  // Every watchMR and subscribePullRequestEvents call multiplexes over one WebSocket.
  private sharedCable: ActionCableClient | null = null;
  /** Welcomed and not since dropped; a watcher attached while false waits for the next welcome. */
  private cableUp = false;
  private cableWatcherCount = 0;
  // Maps subscription identifier → per-watcher onEvent callback
  private readonly cableEventHandlers = new Map<string, () => void>();
  // Per-watcher onConnected callbacks — called on reconnect so each can resubscribe
  private readonly cableConnectHandlers = new Set<() => void>();
  // Per-watcher onDisconnected callbacks
  private readonly cableDisconnectHandlers = new Set<() => void>();

  constructor(baseURL: string, token: string, options: { logger?: ForgeLogger; onRequest?: OnRequestHook } = {}) {
    // Strip trailing slash for consistent URL building
    this.baseURL = baseURL.replace(/\/$/, '');
    this.token = token;
    this.log = options.logger ?? noopLogger;
    this.onRequest = options.onRequest;
    const gb = new Gitlab({ host: this.baseURL, token, requesterFn: glanceRequesterFn });
    // Zero-cost when unset: no Proxy layer unless a hook is attached.
    this.gb = options.onRequest ? instrumentGitbeaker(gb, (info) => safeEmit(this.onRequest, info)) : gb;
    this.mrDetailFetcher = new MRDetailFetcher(this.baseURL, token, {
      logger: this.log,
      onRequest: (info) => safeEmit(this.onRequest, info),
    });
    this.notes = new NoteMutator(this.baseURL, token, { onRequest: options.onRequest });
  }

  // ── Capabilities ──────────────────────────────────────────────────────

  readonly capabilities: ProviderCapabilities = {
    canMerge: true,
    canApprove: true,
    canUnapprove: true,
    canRebase: true,
    canAutoMerge: true,
    canReportSourceProject: false,
    canReportIncompleteBranchReads: false,
    canEnqueue: false,
    canResolveDiscussions: true,
    canRetryPipeline: true,
    canRequestReReview: true,
    canWatchEvents: true,
    canFetchMergeRequestIndex: true,
    canFetchMergeRequestMetrics: true,
    canFetchGroupProjects: true,
    canFetchProject: true,
    canFetchProjectPipelines: true,
    canFetchUserEvents: true,
    canFetchProjectLabels: true,
    canFetchPipelineList: true,
    canFetchCommitParents: true,
    canFetchPipelineFailedJobs: true,
    canFetchPullRequestSummaries: true,
    canEditLabels: true,
    canReplyToGeneralComments: true,
    canRequestChanges: true,
    canFetchPullRequestDiffs: false,
    canFetchApprovalRules: true,
    canFetchCodeownerSections: true,
    canFetchDivergedCount: true,
  };

  // MARK: - GitProvider

  async validateToken(): Promise<UserRef> {
    let user: { id: number; username: string; name: string; avatar_url: string | null };
    try {
      user = (await this.gb.Users.showCurrentUser()) as unknown as typeof user;
    } catch (err) {
      throw this.legacyError('Token validation', err);
    }
    return {
      id: `gitlab:user:${user.id}`,
      username: user.username,
      name: user.name,
      avatarUrl: gitlabAvatarUrl(user.avatar_url, this.baseURL, this.token),
    };
  }

  async fetchUser(username: string): Promise<UserRef | null> {
    type GLUser = { id: number; username: string; name: string; avatar_url: string | null };
    let matches: GLUser[];
    try {
      // GET /users?username= is an exact-match filter, the same call
      // resolveUserIds leans on, so the first element is the user or the
      // array is empty.
      matches = (await this.gb.Users.all({ username })) as unknown as GLUser[];
    } catch (err) {
      throw this.legacyError('fetchUser', err);
    }
    const user = matches[0];
    if (!user) return null;
    return {
      id: `gitlab:user:${user.id}`,
      username: user.username,
      name: user.name,
      avatarUrl: gitlabAvatarUrl(user.avatar_url, this.baseURL, this.token),
    };
  }

  /**
   * Only `diverged_commits_count`, through one REST call and no GraphQL
   * detail query, for callers that refresh the count on MRs fetched by a
   * path that leaves it null. Rejects on a failed request so a caller can
   * keep the value it already has.
   */
  async fetchDivergedCount(projectPath: string, mrIid: number): Promise<number | null> {
    const data = (await this.gb.MergeRequests.show(projectPath, mrIid, {
      includeDivergedCommitsCount: true,
    } as never)) as unknown as { diverged_commits_count?: number | null };
    return data.diverged_commits_count ?? null;
  }

  /**
   * Fetch a single MR by project path and IID.
   * Used by SubscriptionManager when `userMergeRequestUpdated` fires.
   * Returns null if the project or MR doesn't exist.
   *
   * Roles are computed by matching `currentUserNumericId` against the MR's
   * author, assignees, and reviewers.
   */
  async fetchSingleMR(
    projectPath: string,
    mrIid: number,
    currentUserNumericId: number | null,
  ): Promise<PullRequest | null> {
    // Run GraphQL detail query and REST diverged_commits_count fetch in parallel.
    // The REST read is also, as far as GitLab's API source shows, the only
    // one that asks GitLab to recheck mergeability: its MR entity calls
    // `check_mergeability(async: true)` when it renders `merge_status`, while
    // GraphQL's `detailedMergeStatus` reads the stored state. A live
    // merge-readiness poll sat at `unchecked` for 90s in a run whose REST
    // reads were refused with 429.
    let resp: MRDetailResponse;
    let divergedCommitsCount: number | null = null;
    try {
      [resp] = await Promise.all([
        this.runQuery<MRDetailResponse>('fetchSingleMR', measured('GlanceMRDetail'), {
          projectPath,
          iid: String(mrIid),
        }),
        this.gb.MergeRequests.show(projectPath, mrIid, { includeDivergedCommitsCount: true } as never)
          .then((data) => {
            divergedCommitsCount = (data as unknown as { diverged_commits_count?: number }).diverged_commits_count ?? null;
          })
          .catch((err: unknown) => {
            this.log.warn('fetchSingleMR: the REST read of the MR failed, so GitLab was not asked to recheck mergeability', {
              projectPath,
              mrIid,
              message: err instanceof Error ? err.message : String(err),
            });
          }),
      ] as unknown as [MRDetailResponse, void]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.warn('fetchSingleMR failed', { projectPath, mrIid, message });
      return null;
    }

    const gql = resp.project?.mergeRequest;
    if (!gql) return null;

    // Compute roles from the fresh response.
    const roles: string[] = [];
    if (currentUserNumericId !== null) {
      const userGqlId = `gid://gitlab/User/${currentUserNumericId}`;
      if (gql.author.id === userGqlId) roles.push('author');
      if (gql.assignees.nodes.some((u) => u.id === userGqlId)) roles.push('assignee');
      if (gql.reviewers.nodes.some((u) => u.id === userGqlId)) roles.push('reviewer');
    }

    // Use "author" as the primary role for toMR, then overwrite with full computed roles.
    const pr = toMR(gql, roles[0] ?? 'author', this.baseURL, divergedCommitsCount, this.token);
    pr.roles = roles.length > 0 ? roles : pr.roles;
    return pr;
  }

  /**
   * See `GitProvider.fetchPullRequests` for the cross-provider contract.
   *
   * GitLab specifics: `updatedAfter` and `listWeight` are honored by the
   * `projectPath`-alone mode only, and every mode returns full dashboard
   * fields, so there is no per-MR enrichment pass and no page cap to report
   * through `onWarning`.
   */
  async fetchPullRequests(options?: FetchPullRequestsOptions): Promise<PullRequest[]> {
    const stateInput = options?.state;
    const states: MRState[] = stateInput ? (Array.isArray(stateInput) ? stateInput : [stateInput]) : ['opened'];

    // Validated in every mode even though only the project mode applies it:
    // a caller passing a bound this provider cannot parse should hear about
    // it, and should hear about it the same way on either provider.
    parseUpdatedAfter(options?.updatedAfter);

    // Determine the single GitLab API state enum to use.
    // GitLab only accepts one state; if multiple are requested, use 'all' + client filter.
    const ALL_STATES: MRState[] = ['opened', 'merged', 'closed'];
    const needsAllStates = states.length > 1 || states.length === ALL_STATES.length;
    const apiState = needsAllStates ? 'all' : (states[0] ?? 'opened');
    const filterSet = needsAllStates ? new Set(states) : null;

    // Keyed off the field being present, not non-empty: an empty `iids` list
    // asks for no MRs, not for the role-based involvement set.
    // One single-MR query per iid: gitlab.com scores the dashboard fragment
    // inside a `mergeRequests(iids:)` connection at 739, over its cap of 250.
    if (options?.iids) {
      const projectPath = requireProjectPath(options.projectPath, 'iids');
      const wanted = new Set<string>(states.length > 0 ? states : ['opened']);
      const iids = [...new Set(options.iids.map(String))];
      const resps = await mapInFlight(iids, IID_READS_IN_FLIGHT, (iid) =>
        this.runQuery<MRDetailResponse>('fetchPullRequests.iids', measured('GlanceMRDetail'), { projectPath, iid }),
      );
      return resps
        .map((resp) => resp.project?.mergeRequest)
        .filter((gql): gql is GQLMR => gql != null && wanted.has(gql.state))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || Number(b.iid) - Number(a.iid))
        .map((gql) => toMR(gql, 'author', this.baseURL, null, this.token));
    }

    // Author batch path — one query per author, deduped by MR global ID.
    // Fetches full dashboard fields directly, so callers building a team board
    // need no separate REST discovery pass.
    const exclude = targetsToExclude(options?.excludeTargetBranches);

    if (options?.authorUsernames) {
      const projectPath = requireProjectPath(options.projectPath, 'authorUsernames');
      const query = measured(exclude ? 'GlanceMRByAuthor.excludingTargets' : 'GlanceMRByAuthor');
      const perAuthor = await Promise.all(
        options.authorUsernames.map(async (author) => {
          const nodes: GQLMR[] = [];
          let after: string | null = null;
          do {
            const resp: MRProjectResponse = await this.runQuery<MRProjectResponse>('fetchPullRequests.byAuthor', query, {
              projectPath,
              author,
              state: apiState,
              after,
              ...(exclude && { notTarget: exclude }),
            });
            const conn = resp.project?.mergeRequests;
            nodes.push(...(conn?.nodes ?? []));
            const next = conn?.pageInfo?.hasNextPage ? conn.pageInfo.endCursor : null;
            if (next !== null && next === after) {
              throw new Error(`fetchPullRequests.byAuthor: non-advancing cursor '${next}' for ${projectPath}`);
            }
            after = next;
          } while (after !== null);
          return nodes;
        }),
      );
      const byId = new Map<string, PullRequest>();
      for (const nodes of perAuthor) {
        for (const gql of nodes) {
          const pr = toMR(gql, 'author', this.baseURL, null, this.token);
          if (filterSet && !filterSet.has(pr.state as MRState)) continue;
          byId.set(pr.id, pr);
        }
      }
      return [...byId.values()];
    }

    // Project path alone — every MR in the project (member-blind), paginated.
    // Pages are fetched sequentially: GitLab's GraphQL resolvers time out under
    // concurrent dashboard-field queries, and order does not matter here.
    if (options?.projectPath) {
      const projectPath = options.projectPath;
      const useStateFilter = !needsAllStates;
      const base = options.listWeight
        ? useStateFilter
          ? 'GlanceMRProjectList'
          : 'GlanceMRProjectListAll'
        : useStateFilter
          ? 'GlanceMRProject'
          : 'GlanceMRProjectAll';
      const query = measured(exclude ? (`${base}.excludingTargets` as const) : base);
      const out: PullRequest[] = [];
      let after: string | null = null;
      do {
        const vars: Record<string, unknown> = { projectPath, after, ua: options.updatedAfter ?? null };
        if (useStateFilter) vars.state = apiState;
        if (exclude) vars.notTarget = exclude;
        const resp: MRProjectResponse = await this.runQuery<MRProjectResponse>('fetchPullRequests.project', query, vars);
        const conn = resp.project?.mergeRequests;
        for (const gql of conn?.nodes ?? []) {
          const pr = toMR(gql, 'author', this.baseURL, null, this.token);
          if (filterSet && !filterSet.has(pr.state as MRState)) continue;
          out.push(pr);
        }
        const next = conn?.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null;
        if (next !== null && next === after) {
          throw new Error(`fetchPullRequests.project: non-advancing cursor '${next}' for ${projectPath}`);
        }
        after = next;
      } while (after);
      return out;
    }

    // Role-based path — 3 queries (authored + reviewing + assigned)
    const stateVar = { state: apiState };
    const [authored, reviewing, assigned] = await Promise.all([
      this.runQuery<AuthoredResponse>('fetchPullRequests.authored', measured('GlanceDashboardAuthored'), stateVar),
      this.runQuery<ReviewingResponse>('fetchPullRequests.reviewing', measured('GlanceDashboardReviewing'), stateVar),
      this.runQuery<AssignedResponse>('fetchPullRequests.assigned', measured('GlanceDashboardAssigned'), stateVar),
    ]);

    // Merge all three sets, deduplicating by MR global ID.
    // For duplicates, accumulate all roles (a user can be both author and assignee).
    const byId = new Map<string, PullRequest>();

    const addAll = (mrs: GQLMR[], role: string) => {
      for (const gql of mrs) {
        const existing = byId.get(gql.id);
        if (existing) {
          if (!existing.roles.includes(role)) {
            existing.roles.push(role);
          }
        } else {
          byId.set(gql.id, toMR(gql, role, this.baseURL, null, this.token));
        }
      }
    };

    addAll(authored.currentUser.authoredMergeRequests.nodes, 'author');
    addAll(reviewing.currentUser.reviewRequestedMergeRequests.nodes, 'reviewer');
    addAll(assigned.currentUser.assignedMergeRequests.nodes, 'assignee');

    const prs = [...byId.values()];

    // Fetch diverged_commits_count for all MRs in parallel via gitbeaker's
    // MergeRequests.show. We need the project path per MR, which we derive
    // from webUrl.
    await Promise.all(
      prs.map(async (pr) => {
        const match = pr.webUrl?.match(/\/([^/]+\/[^/]+)\/-\/merge_requests/);
        if (!match) return;
        const projectPath = match[1]!;
        try {
          const data = (await this.gb.MergeRequests.show(projectPath, pr.iid, {
            includeDivergedCommitsCount: true,
          } as never)) as unknown as { diverged_commits_count?: number };
          pr.divergedCommitsCount = data.diverged_commits_count ?? null;
        } catch {
          // Non-fatal: leave as null
        }
      }),
    );

    this.log.debug('fetchPullRequests', { count: prs.length });
    return filterSet ? prs.filter((pr) => filterSet.has(pr.state as MRState)) : prs;
  }

  async fetchApprovalRules(options: FetchApprovalRulesOptions): Promise<MRApprovalRules[]> {
    if (options.updatedAfter !== undefined && options.iids !== undefined) {
      throw new Error('fetchApprovalRules: updatedAfter and iids are mutually exclusive');
    }

    const projectPath = options.projectPath;
    const mapNodes = (resp: ApprovalRulesResponse): MRApprovalRules[] =>
      (resp.project?.mergeRequests?.nodes ?? []).map((n) => ({
        iid: Number(n.iid),
        rules: n.approvalState?.rules ?? [],
      }));

    if (options.iids) {
      const out: MRApprovalRules[] = [];
      const chunkSize = 100;
      for (let i = 0; i < options.iids.length; i += chunkSize) {
        const chunk = options.iids.slice(i, i + chunkSize).map(String);
        const resp = await this.runQuery<ApprovalRulesResponse>(
          'fetchApprovalRules.iids', measured('GlanceMRApprovalRulesByIid'),
          { projectPath, iids: chunk },
        );
        out.push(...mapNodes(resp));
      }
      return out;
    }

    parseUpdatedAfter(options.updatedAfter);
    if (options.pageSize !== undefined) {
      if (!Number.isInteger(options.pageSize) || !Number.isFinite(options.pageSize) || options.pageSize <= 0) {
        throw new Error('fetchApprovalRules: pageSize must be a positive integer');
      }
    }
    const first = options.pageSize ?? 100;
    const exclude = targetsToExclude(options.excludeTargetBranches);
    const query = measured(exclude ? 'GlanceMRApprovalRules.excludingTargets' : 'GlanceMRApprovalRules');
    const out: MRApprovalRules[] = [];
    let after: string | null = null;
    do {
      const resp: ApprovalRulesResponse = await this.runQuery<ApprovalRulesResponse>(
        'fetchApprovalRules.project', query,
        { projectPath, ua: options.updatedAfter ?? null, first, after, ...(exclude && { notTarget: exclude }) },
      );
      out.push(...mapNodes(resp));
      const conn = resp.project?.mergeRequests;
      const next = conn?.pageInfo?.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null;
      // Stricter than fetchPullRequests.project's guard on purpose: hasNextPage
      // with a null or repeated cursor is an infinite loop either way.
      if (conn?.pageInfo?.hasNextPage && (next === null || next === after)) {
        throw new Error(`fetchApprovalRules.project: non-advancing cursor '${next}' for ${projectPath}`);
      }
      after = next;
    } while (after);
    return out;
  }

  /**
   * Section headers of the project's default-branch CODEOWNERS, or null when
   * no CODEOWNERS file exists at any documented location. Per-MR approval
   * rules snapshot section names at MR sync time and keep old names after a
   * rename; this is the live list a new MR will match against. A present
   * file whose text GitLab withholds throws rather than reading as empty,
   * because empty means "no sections" to consumers.
   */
  async fetchCodeownerSections(options: { projectPath: string }): Promise<string[] | null> {
    const resp = await this.runQuery<CodeownersBlobsResponse>(
      'fetchCodeownerSections', measured('GlanceCodeownersBlobs'),
      { projectPath: options.projectPath, paths: [...CODEOWNERS_PATHS] },
    );
    const nodes = resp.project?.repository?.blobs?.nodes ?? [];
    for (const path of CODEOWNERS_PATHS) {
      const node = nodes.find((n) => n.path === path);
      if (node) {
        if (node.rawTextBlob === null) {
          throw new Error(`fetchCodeownerSections: ${path} exists in ${options.projectPath} but GitLab returned no text for it`);
        }
        return parseCodeownerSections(node.rawTextBlob);
      }
    }
    return null;
  }

  async fetchMergeRequestIndex(options: FetchMergeRequestIndexOptions): Promise<MergeRequestIndexRow[]> {
    const hasGroup = options.groupPath !== undefined;
    const hasProjects = options.projectPaths !== undefined;
    if (hasGroup === hasProjects) {
      throw new Error('fetchMergeRequestIndex: pass exactly one of groupPath or projectPaths');
    }
    requireInstant('fetchMergeRequestIndex', 'updatedAfter', options.updatedAfter);

    const io: RequestIO = { signal: options.signal, retry: true };
    const states = options.states ?? [];
    const apiState = states.length === 1 ? states[0]! : null;
    const filterSet = states.length > 1 ? new Set<string>(states) : null;
    const scopes: Array<{ root: 'group' | 'project'; fullPath: string }> = hasGroup
      ? [{ root: 'group', fullPath: options.groupPath! }]
      : options.projectPaths!.map((fullPath) => ({ root: 'project' as const, fullPath }));

    const out: MergeRequestIndexRow[] = [];
    const exclude = targetsToExclude(options.excludeTargetBranches);
    for (const scope of scopes) {
      const query = measured(
        `GlanceMRIndex.${scope.root}${apiState !== null ? '.state' : ''}${exclude ? '.excludingTargets' : ''}` as const,
      );
      let after: string | null = null;
      do {
        const vars: Record<string, unknown> = { fullPath: scope.fullPath, ua: options.updatedAfter, after };
        if (apiState !== null) vars.state = apiState;
        if (exclude) vars.notTarget = exclude;
        const resp: MRIndexResponse = await this.runQuery<MRIndexResponse>('fetchMergeRequestIndex', query, vars, io);
        const conn = resp[scope.root]?.mergeRequests;
        if (!conn) throw new Error(`fetchMergeRequestIndex: no ${scope.root} at ${scope.fullPath}`);
        for (const n of conn.nodes) {
          const row = toIndexRow(n);
          if (filterSet && !filterSet.has(row.state)) continue;
          out.push(row);
        }
        options.onPage?.(out.length);
        const next = conn.pageInfo.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null;
        if (conn.pageInfo.hasNextPage && (next === null || next === after)) {
          throw new Error(`fetchMergeRequestIndex: non-advancing cursor '${next}' for ${scope.fullPath}`);
        }
        after = next;
      } while (after);
    }
    return out;
  }

  async fetchMergeRequestMetrics(
    projectPath: string,
    mrIid: number,
    options?: FetchMergeRequestMetricsOptions,
  ): Promise<MergeRequestMetrics | null> {
    const io: RequestIO = { signal: options?.signal, retry: true };
    const vars = { fullPath: projectPath, iid: String(mrIid) };
    const resp = await this.runQuery<MRMetricsResponse>('fetchMergeRequestMetrics', measured('GlanceMRMetrics'), vars, io);
    const mr = resp.project?.mergeRequest;
    if (!mr) return null;

    const notes: MetricsNote[] = mr.notes.nodes.map(toMetricsNote);
    if (mr.notes.pageInfo.hasNextPage && mr.notes.pageInfo.endCursor === null) {
      throw new Error(`fetchMergeRequestMetrics: non-advancing notes cursor 'null' for ${projectPath}!${mrIid}`);
    }
    let after: string | null = mr.notes.pageInfo.hasNextPage ? mr.notes.pageInfo.endCursor : null;
    while (after) {
      const more: MRMetricsNotesResponse = await this.runQuery<MRMetricsNotesResponse>(
        'fetchMergeRequestMetrics.notes', measured('GlanceMRMetricsNotes'), { ...vars, after }, io,
      );
      const conn = more.project?.mergeRequest?.notes;
      if (!conn) {
        throw new Error(`fetchMergeRequestMetrics: ${projectPath}!${mrIid} disappeared while paging notes`);
      }
      notes.push(...conn.nodes.map(toMetricsNote));
      const next = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
      if (conn.pageInfo.hasNextPage && (next === null || next === after)) {
        throw new Error(`fetchMergeRequestMetrics: non-advancing notes cursor '${next}' for ${projectPath}!${mrIid}`);
      }
      after = next;
    }

    return {
      iid: mrIid,
      projectPath,
      description: mr.description ?? null,
      diffStats: mr.diffStatsSummary
        ? {
            additions: mr.diffStatsSummary.additions,
            deletions: mr.diffStatsSummary.deletions,
            filesChanged: mr.diffStatsSummary.fileCount,
          }
        : null,
      fileStats: (mr.diffStats ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
      labels: (mr.labels?.nodes ?? []).map((l) => l.title),
      approvedByUsernames: (mr.approvedBy?.nodes ?? []).map((u) => u.username),
      notes,
    };
  }

  /**
   * GET a list endpoint across every page. GitLab names the next page in
   * `x-next-page` (empty on the last page); a page that names itself or an
   * earlier page again would loop forever, so that throws.
   */
  private async restPages<T>(op: string, path: string, query: Record<string, string>, io: RequestIO): Promise<T[]> {
    const out: T[] = [];
    let page = 1;
    for (;;) {
      const params = new URLSearchParams({ ...query, per_page: '100', page: String(page) });
      const { body, nextPage: next, status } = await this.restJson<T[]>(op, `${path}?${params.toString()}`, io);
      if (status < 200 || status >= 300) throw new Error(`${op}: HTTP ${status} for ${path} page ${page}`);
      out.push(...body!);
      if (!next) return out;
      const nextPage = Number(next);
      if (!Number.isInteger(nextPage) || nextPage <= page) {
        throw new Error(`${op}: non-advancing page '${next}' for ${path}`);
      }
      page = nextPage;
    }
  }

  async fetchGroupProjects(groupPath: string, options?: FetchGroupProjectsOptions): Promise<string[]> {
    const io: RequestIO = { signal: options?.signal, retry: true };
    const out: string[] = [];
    let after: string | null = null;
    do {
      const resp: GroupProjectsResponse = await this.runQuery<GroupProjectsResponse>(
        'fetchGroupProjects', measured('GlanceGroupProjects'), { fullPath: groupPath, after }, io,
      );
      const conn = resp.group?.projects;
      if (!conn) throw new Error(`fetchGroupProjects: no group at ${groupPath}`);
      out.push(...conn.nodes.map((n) => n.fullPath));
      const next = conn.pageInfo.hasNextPage ? (conn.pageInfo.endCursor ?? null) : null;
      if (conn.pageInfo.hasNextPage && (next === null || next === after)) {
        throw new Error(`fetchGroupProjects: non-advancing cursor '${next}' for ${groupPath}`);
      }
      after = next;
    } while (after);
    return out;
  }

  async fetchProject(projectPath: string, options?: FetchProjectOptions): Promise<ProjectRef | null> {
    const io: RequestIO = { signal: options?.signal, retry: true };
    const { body, status } = await this.restJson<{ id: number; path_with_namespace: string }>(
      'fetchProject', `/projects/${encodeURIComponent(projectPath)}`, io,
    );
    if (status === 404) return null;
    if (status < 200 || status >= 300) throw new Error(`fetchProject: HTTP ${status} for ${projectPath}`);
    return { id: `gitlab:${body!.id}`, fullPath: body!.path_with_namespace };
  }

  async fetchProjectPipelines(projectPath: string, options: FetchProjectPipelinesOptions): Promise<PipelineSummary[]> {
    requireInstant('fetchProjectPipelines', 'updatedAfter', options.updatedAfter);
    requireInstant('fetchProjectPipelines', 'updatedBefore', options.updatedBefore);
    const io: RequestIO = { signal: options.signal, retry: true };
    const query: Record<string, string> = {};
    if (options.username) query.username = options.username;
    query.updated_after = options.updatedAfter;
    query.updated_before = options.updatedBefore;
    type RESTPipeline = { id: number; status: string; created_at: string | null };
    const raws = await this.restPages<RESTPipeline>(
      'fetchProjectPipelines', `/projects/${encodeURIComponent(projectPath)}/pipelines`, query, io,
    );
    return raws.map((r) => ({
      id: domainId('pipeline', r.id),
      status: r.status.toLowerCase(),
      createdAt: r.created_at ?? null,
      username: options.username ?? null,
    }));
  }

  async fetchUserEvents(userId: string, options: FetchUserEventsOptions): Promise<UserEvent[]> {
    const scoped = /^gitlab:user:(\d+)$/.exec(userId);
    if (!scoped) {
      throw new Error(`fetchUserEvents: userId must be a scoped GitLab user id like "gitlab:user:42", got "${userId}"`);
    }
    for (const [field, value] of [['after', options.after], ['before', options.before]] as const) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new Error(`fetchUserEvents: ${field} must be a calendar date (YYYY-MM-DD), got "${value}"`);
      }
    }
    const io: RequestIO = { signal: options.signal, retry: true };
    type RESTEvent = { action_name: string; created_at: string; project_id: number | null };
    const raws = await this.restPages<RESTEvent>(
      'fetchUserEvents', `/users/${scoped[1]}/events`,
      { action: options.action, after: options.after, before: options.before }, io,
    );
    return raws.map((e) => ({
      action: e.action_name,
      createdAt: e.created_at,
      repositoryId: e.project_id == null ? null : `gitlab:${e.project_id}`,
    }));
  }

  async fetchMRDiscussions(repositoryId: string, mrIid: number): Promise<MRDetail> {
    const projectId = parseGitLabRepoId(repositoryId);
    return this.mrDetailFetcher.fetchDetail(projectId, mrIid);
  }

  /**
   * GitLab has no per-branch protection detail endpoint the way GitHub does,
   * so `requireStatusChecks` and `requiredApprovals` are read from *project*
   * settings rather than the branch itself: `only_allow_merge_if_pipeline_succeeds`
   * and the project's approval configuration (`approvals_before_merge`). Every
   * rule returned here therefore carries the same project-wide value; this is
   * not a per-branch measurement, only the closest verifiable one available.
   * (GitLab's approval rules *can* be scoped to individual protected branches
   * via each rule's `protected_branches`, and multiple rules can apply to one
   * branch at once, but there is no documented, verifiable way to collapse
   * that into a single per-branch number without guessing at GitLab's
   * approval-stacking semantics -- so the project default is used for every
   * rule instead of inventing a mapping.)
   *
   * `requiredApprovals` has a second imprecision, separate from "which
   * branch": `approvals_before_merge` is GitLab's legacy project-wide scalar,
   * not a readout of the named approval-rules feature (Premium/Ultimate).
   * A project relying on named rules for its actual requirement can have
   * `approvals_before_merge` sit at 0, or at some other number the rules
   * don't match, while the rules themselves demand more. This method reports
   * the scalar as-is rather than reading the rules, for the same
   * can't-cleanly-determine reason as the branch-scoping limitation above.
   * A caller that needs the exact requirement on such a project must read
   * the approval rules directly; this field is not that.
   *
   * `allowDeletion: false` is not part of that limitation: it is unconditionally
   * correct, not a placeholder. A protected branch cannot be deleted while
   * protected, and GitLab exposes no per-branch deletion toggle to read.
   *
   * `requiredApprovals` is read from the Merge Request Approvals configuration
   * endpoint (`MergeRequestApprovals.showConfiguration`), which is a Merge
   * Request Approvals feature and may not exist on self-managed GitLab
   * Community Edition. This method does not catch that case: an instance
   * without the feature surfaces an error from this method rather than a
   * fabricated value. That is deliberate, for the same reason the rest of
   * this docstring refuses to guess at values it cannot verify -- it has not
   * been confirmed against a CE instance, and a plausible-looking fallback
   * here (0, or silently omitting the field) is exactly the kind of
   * unverified claim this method exists to avoid shipping.
   */
  async fetchBranchProtectionRules(projectPath: string): Promise<BranchProtectionRule[]> {
    let branches: Array<{
      name: string;
      allow_force_push: boolean;
      push_access_levels: Array<{ access_level: number }>;
      merge_access_levels: Array<{ access_level: number }>;
      code_owner_approval_required?: boolean;
    }>;
    try {
      branches = (await this.gb.ProtectedBranches.all(projectPath, {
        perPage: 100,
        page: 1,
      } as never)) as unknown as typeof branches;
    } catch (err) {
      throw this.legacyError('fetchBranchProtectionRules', err);
    }

    // Fetched once per call, not once per branch below: neither setting
    // varies by branch, so reading them inside the `map` would turn one
    // protected-branches read into 1 + 2N requests for N branches.
    let requireStatusChecks: boolean;
    let requiredApprovals: number;
    try {
      const [project, approvalConfig] = await Promise.all([
        this.gb.Projects.show(projectPath) as unknown as Promise<{
          only_allow_merge_if_pipeline_succeeds: boolean;
        }>,
        this.gb.MergeRequestApprovals.showConfiguration(projectPath) as unknown as Promise<{
          approvals_before_merge: number;
        }>,
      ]);
      requireStatusChecks = project.only_allow_merge_if_pipeline_succeeds;
      requiredApprovals = approvalConfig.approvals_before_merge;
    } catch (err) {
      // Falling back to 0/false here would recreate the exact bug this
      // method exists to fix, just with error handling as its disguise.
      throw this.legacyError('fetchBranchProtectionRules', err);
    }

    return branches.map((b) => ({
      pattern: b.name,
      allowForcePush: b.allow_force_push,
      // Not a placeholder like the two fields below: a real, measured
      // answer. See the docstring above this method.
      allowDeletion: false,
      requiredApprovals,
      requireStatusChecks,
      raw: b as unknown as Record<string, unknown>,
    }));
  }

  async deleteBranch(projectPath: string, branch: string): Promise<void> {
    try {
      await this.gb.Branches.remove(projectPath, branch);
    } catch (err) {
      throw this.legacyError('deleteBranch', err);
    }
  }

  async fetchProjectLabels(
    projectPath: string,
    options: { search?: string; maxRows?: number } = {},
  ): Promise<{ labels: ProjectLabel[]; truncated: boolean }> {
    const maxRows = options.maxRows ?? 1000;
    const labels: ProjectLabel[] = [];
    try {
      for (let page = 1; ; page++) {
        const { data, paginationInfo } = (await this.gb.ProjectLabels.all(projectPath, {
          perPage: 100,
          page,
          showExpanded: true,
          ...(options.search ? { search: options.search } : {}),
        } as never)) as unknown as {
          data: Array<{ name: string; description?: string | null; color?: string | null }>;
          paginationInfo: { next: number | null };
        };
        if (!Array.isArray(data)) throw new Error("GitLab's label listing was not a JSON array");
        for (const r of data) labels.push({ name: r.name, description: r.description ?? null, color: r.color ?? null });
        // gitbeaker maps an absent and an empty x-next-page to null, so a full page keeps the walk going.
        const more = data.length > 0 && (paginationInfo.next !== null || data.length === 100);
        if (!more) return { labels: labels.slice(0, maxRows), truncated: labels.length > maxRows };
        // An ambiguous full page (null next) needs one more page to prove rows exist past the cap.
        if (labels.length > maxRows || (labels.length === maxRows && paginationInfo.next !== null)) {
          return { labels: labels.slice(0, maxRows), truncated: true };
        }
      }
    } catch (err) {
      this.forgeHttpError(err);
    }
  }

  async addPullRequestLabels(projectPath: string, mrIid: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    try {
      await this.gb.MergeRequests.edit(projectPath, mrIid, { addLabels: labels.join(',') });
    } catch (err) {
      this.forgeHttpError(err);
    }
  }

  async removePullRequestLabels(projectPath: string, mrIid: number, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    try {
      await this.gb.MergeRequests.edit(projectPath, mrIid, { removeLabels: labels.join(',') });
    } catch (err) {
      this.forgeHttpError(err);
    }
  }

  async fetchPipelineList(
    projectPath: string,
    options: { ref?: string; sha?: string; iid?: number; limit: number },
  ): Promise<PipelineListEntry[]> {
    // An explicit page makes gitbeaker return that page alone instead of walking the Link header.
    const paging = { perPage: options.limit, page: 1 };
    let rows: Array<{
      id: number;
      status: string;
      ref?: string;
      sha?: string;
      source?: string;
      web_url?: string;
      created_at?: string;
    }>;
    try {
      rows = (
        options.iid !== undefined
          ? await this.gb.MergeRequests.allPipelines(projectPath, options.iid, paging as never)
          : await this.gb.Pipelines.all(projectPath, {
              ...paging,
              orderBy: 'id',
              sort: 'desc',
              ...(options.ref ? { ref: options.ref } : {}),
              ...(options.sha ? { sha: options.sha } : {}),
            } as never)
      ) as unknown as typeof rows;
    } catch (err) {
      this.forgeHttpError(err);
    }
    if (!Array.isArray(rows)) throw new Error("GitLab's pipeline listing was not a JSON array");
    return rows.map((r) => ({
      id: r.id,
      status: r.status,
      ref: r.ref ?? null,
      sha: r.sha ?? null,
      source: r.source ?? null,
      webUrl: r.web_url ?? null,
      createdAt: r.created_at ?? null,
    }));
  }

  async fetchPullRequestSummaries(
    projectPath: string,
    options: FetchSummariesOptions,
  ): Promise<{ rows: PullRequestSummary[]; truncated: boolean }> {
    const perPage = 100;
    const rows: PullRequestSummary[] = [];
    try {
      for (let page = 1; ; page++) {
        const { data, paginationInfo } = (await this.gb.MergeRequests.all({
          projectId: projectPath,
          state: options.state,
          ...(options.sort === 'updated_desc' ? { orderBy: 'updated_at', sort: 'desc' } : {}),
          ...(options.author === 'me'
            ? { scope: 'created_by_me' }
            : { scope: 'all', ...(options.author ? { authorUsername: options.author } : {}) }),
          ...(options.sourceBranch ? { sourceBranch: options.sourceBranch } : {}),
          ...(options.targetBranch ? { targetBranch: options.targetBranch } : {}),
          ...(options.search ? { search: options.search } : {}),
          perPage,
          page,
          showExpanded: true,
        } as never)) as unknown as {
          data: Array<{
            iid: number;
            title: string;
            state: PullRequestSummary['state'];
            draft?: boolean;
            source_branch: string;
            target_branch: string;
            author?: { username?: string } | null;
            web_url?: string | null;
            detailed_merge_status?: string | null;
            merged_at?: string | null;
          }>;
          paginationInfo: { next: number | null };
        };
        if (!Array.isArray(data)) throw new Error("GitLab's merge request listing was not a JSON array");
        for (const r of data) {
          rows.push({
            iid: r.iid,
            title: r.title,
            state: r.state,
            draft: r.draft === true,
            sourceBranch: r.source_branch,
            targetBranch: r.target_branch,
            author: r.author?.username ?? null,
            webUrl: r.web_url ?? null,
            detailedMergeStatus: r.detailed_merge_status ?? null,
            mergedAt: r.merged_at ?? null,
          });
        }
        const more = data.length > 0 && (paginationInfo.next !== null || data.length === perPage);
        if (rows.length > options.limit || !more) {
          return { rows: rows.slice(0, options.limit), truncated: rows.length > options.limit };
        }
      }
    } catch (err) {
      this.forgeHttpError(err);
    }
  }

  /**
   * gitbeaker consumes the response body and keeps only its parsed message,
   * so `bodyText` is that message, not the raw JSON.
   */
  private forgeHttpError(err: unknown): never {
    if (err instanceof GitbeakerRequestError && err.cause?.response) {
      const res = err.cause.response as Response;
      const detail = err.cause.description ?? '';
      throw new ForgeHttpError(`GitLab returned ${res.status} ${res.statusText}: ${detail}`, res.status, res.statusText, detail);
    }
    if (err instanceof GitbeakerRetryError) {
      const status = Number(err.message.match(/status code: (\d{3})/)?.[1] ?? 0);
      const statusText = RETRIED_STATUS_TEXT[status] ?? '';
      throw new ForgeHttpError(
        `GitLab returned ${status}${statusText ? ` ${statusText}` : ''}: ${err.message}`,
        status,
        statusText,
        err.message,
      );
    }
    throw err;
  }

  async fetchPullRequestByBranch(
    projectPath: string,
    sourceBranch: string,
    state: MRState | 'all' = 'opened',
    _options?: ByBranchReadOptions,
  ): Promise<PullRequest | null> {
    let mrs: Array<{ iid: number }>;
    try {
      mrs = (await this.gb.MergeRequests.all({
        projectId: projectPath,
        sourceBranch,
        ...(state === 'all' ? {} : { state }),
        perPage: 1,
        page: 1,
      } as never)) as unknown as Array<{ iid: number }>;
    } catch (err) {
      this.log.warn('fetchPullRequestByBranch failed', {
        projectPath,
        sourceBranch,
        message: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
    if (!mrs[0]) return null;
    return this.fetchSingleMR(projectPath, mrs[0].iid, null);
  }

  async fetchPullRequestsByBranches(
    projectPath: string,
    branches: string[],
    state: 'opened' | 'merged' | 'closed' | 'all' = 'opened',
    _options?: ByBranchReadOptions,
  ): Promise<Map<string, PullRequest | null>> {
    // A caller acts on a miss (gitq publish opens an MR for one), so an
    // unreadable project or a cursor that cannot advance throws, rather than
    // answering a branch with "no MR" it never actually checked. Pages come
    // newest first and a branch keeps the first MR seen, the one
    // fetchPullRequestByBranch returns, so reading can stop once every
    // branch has its answer.
    const prsByBranch = new Map<string, PullRequest>();
    let after: string | null = null;
    do {
      const resp: MRBranchPageResponse = await this.runQuery<MRBranchPageResponse>(
        'fetchPullRequestsByBranches',
        measured('GlanceMRByBranches'),
        { projectPath, branches, state: state === 'all' ? undefined : state, after },
      );
      if (!resp.project) {
        throw new Error(`fetchPullRequestsByBranches failed: GitLab reported no project ${projectPath}`);
      }
      for (const gql of resp.project.mergeRequests.nodes) {
        const pr = toMR(gql, 'author', this.baseURL, null, this.token);
        if (!prsByBranch.has(pr.sourceBranch)) prsByBranch.set(pr.sourceBranch, pr);
      }
      if (branches.every((branch) => prsByBranch.has(branch))) break;
      const pageInfo = resp.project.mergeRequests.pageInfo;
      const next = pageInfo?.hasNextPage ? (pageInfo.endCursor ?? null) : null;
      if (pageInfo?.hasNextPage && (next === null || next === after)) {
        throw new Error(`fetchPullRequestsByBranches: non-advancing cursor '${next}' for ${projectPath}`);
      }
      after = next;
    } while (after);

    // Assemble result map — null for branches with no MR
    const result = new Map<string, PullRequest | null>();
    for (const branch of branches) {
      result.set(branch, prsByBranch.get(branch) ?? null);
    }
    return result;
  }

  /**
   * `input.draft` is applied through the title, the only mechanism GitLab has:
   * neither the create nor the edit endpoint takes a `draft` parameter, so the
   * flag the previous code forwarded was dropped on the floor and every MR
   * landed ready for review (MAT-15). `toMR` strips the prefix back off, so
   * the returned `title` is the one the caller passed.
   *
   * An omitted `draft` leaves the title exactly as given. Treating it as
   * `false` stripped a caller's literal `"Draft: notes"` down to `"notes"` and
   * published an MR GitLab itself would have opened as a draft.
   */
  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    const opts: CreateMergeRequestOptions = {};
    if (input.description != null) opts.description = input.description;
    if (input.labels?.length) opts.labels = input.labels.join(',');
    if (input.assignees?.length) opts.assigneeIds = await this.resolveUserIds('createPullRequest', input.assignees);
    if (input.reviewers?.length) opts.reviewerIds = await this.resolveUserIds('createPullRequest', input.reviewers);

    let created: { iid: number };
    try {
      created = (await this.gb.MergeRequests.create(
        input.projectPath,
        input.sourceBranch,
        input.targetBranch,
        input.draft == null ? input.title : draftTitle(input.title, input.draft),
        opts,
      )) as unknown as { iid: number };
    } catch (err) {
      throw this.legacyError('createPullRequest', err);
    }
    return this.fetchSingleMRWithRetry(
      input.projectPath,
      created.iid,
      'createPullRequest',
      'Created MR but failed to fetch it back',
      { writeApplied: true },
    );
  }

  /**
   * Draft transitions go through the title, as on create.
   *
   * Because draft state and title are the same field on GitLab, this reads the
   * MR first when it is given one without the other: changing a draft MR's
   * title must not quietly publish it, and toggling `draft` must not need the
   * caller to re-send a title. Supplying both skips that read.
   *
   * That read-then-write is not atomic: a title edited between the read and
   * the write is overwritten by the title this method computed from the older
   * one. GitLab offers no compare-and-set on the field, so the window is
   * inherent, not an oversight. Passing `title` alongside `draft` skips the
   * read, but that is for callers already editing the title: a pure draft
   * toggle has no title of its own to pass, and reading one first just moves
   * the same window up a level. For a toggle the window cannot be closed,
   * only kept short, which this method's single immediate read-then-write
   * already does.
   *
   * When `draft` is requested, the MR read back afterwards must agree. A title
   * whose draft marker this SDK does not recognise (a pre-14.0 `WIP:`, say)
   * survives `draftTitle`, and GitLab keeps treating the MR as a draft: the
   * edit succeeds and the flag does not land. That throws rather than
   * reporting a transition that did not happen.
   */
  async updatePullRequest(projectPath: string, mrIid: number, input: UpdatePullRequestInput): Promise<PullRequest> {
    const opts: EditMergeRequestOptions = {};
    if (input.description != null) opts.description = input.description;
    if (input.targetBranch != null) opts.targetBranch = input.targetBranch;
    if (input.labels) opts.labels = input.labels.join(',');
    if (input.assignees) opts.assigneeIds = await this.resolveUserIds('updatePullRequest', input.assignees);
    if (input.reviewers) opts.reviewerIds = await this.resolveUserIds('updatePullRequest', input.reviewers);
    if (input.stateEvent) opts.stateEvent = input.stateEvent;

    if (input.title != null || input.draft != null) {
      const current =
        input.title != null && input.draft != null ? null : await this.showMRTitle(projectPath, mrIid);
      opts.title = draftTitle(input.title ?? current?.title ?? '', input.draft ?? current?.draft ?? false);
    }

    try {
      await this.gb.MergeRequests.edit(projectPath, mrIid, opts);
    } catch (err) {
      throw this.legacyError('updatePullRequest', err);
    }
    // The draft state the edit asked for is part of what makes this read-back
    // good, not just the fact that a read succeeded: GitLab can serve an MR
    // that has not caught up with the title just written, and comparing the
    // first read alone called that lag a failed transition (MAT-169). Handing
    // the check to the retry gives a stale read the same backoff a failed one
    // gets, and only a state that never arrives reaches the throw below.
    const updated = await this.fetchSingleMRWithRetry(
      projectPath,
      mrIid,
      'updatePullRequest',
      'Updated MR but failed to fetch it back',
      {
        accept: input.draft == null ? undefined : (pr) => pr.draft === input.draft,
        writeApplied: true,
      },
    );
    if (input.draft != null && updated.draft !== input.draft) {
      throw new Error(
        `updatePullRequest failed: !${mrIid} is ${updated.draft ? 'still a draft' : 'not a draft'} ` +
          `after requesting draft=${input.draft}. GitLab derives draft state from the title, and the ` +
          `title "${updated.title}" did not produce it.`,
      );
    }
    return updated;
  }

  /** The MR's current title and draft state, for resolving a partial update. */
  private async showMRTitle(projectPath: string, mrIid: number): Promise<{ title: string; draft: boolean }> {
    try {
      const mr = await this.gb.MergeRequests.show(projectPath, mrIid);
      return { title: mr.title, draft: mr.draft };
    } catch (err) {
      throw this.legacyError('updatePullRequest', err);
    }
  }

  /**
   * REST round-trip whose body read shares the attempt, so a stalled body trips the
   * same deadline as stalled headers. A non-ok status is returned unparsed -- the caller
   * knows whether that status is expected (fetchProject's 404) and must not pay for a
   * body read it is about to discard.
   */
  private async restJson<T>(
    op: string,
    path: string,
    io: RequestIO,
  ): Promise<{ body: T | undefined; nextPage: string | null; status: number }> {
    const url = `${this.baseURL}/api/v4${path}`;
    const headers: Record<string, string> = { 'PRIVATE-TOKEN': this.token };

    const attempt = async (signal?: AbortSignal): Promise<{ body: T | undefined; nextPage: string | null; status: number }> => {
      const started = performance.now();
      let res: Response;
      try {
        res = await fetchSameOrigin(url, { method: 'GET', headers, signal });
      } catch (err) {
        throw asRetryable(err, io.signal);
      }
      safeEmit(this.onRequest, {
        op,
        transport: 'rest',
        method: 'GET',
        path,
        durationMs: performance.now() - started,
        status: res.status,
      });
      throwIfGitLabRateLimited(res);
      if (io.retry && isTransientStatus(res.status)) {
        throw new RetryableError(new Error(`${op}: HTTP ${res.status} for ${path}`), retryAfterMs(res));
      }
      if (!res.ok) {
        return { body: undefined, nextPage: null, status: res.status };
      }
      try {
        const parsed = (await res.json()) as T;
        return { body: parsed, nextPage: res.headers.get('x-next-page'), status: res.status };
      } catch (err) {
        throw asRetryable(err, io.signal);
      }
    };

    return withGitLabRateLimit(
      `GET ${path}`,
      'read',
      () => withRetry(attempt, { signal: io.signal, attempts: io.retry ? undefined : 1 }),
      { signal: io.signal },
    );
  }

  async restRequest(method: string, path: string, body?: unknown, op = 'restRequest', io?: RequestIO): Promise<Response> {
    // GitProvider.restRequest documents the path as provider-relative, the
    // same shape a GitHub caller passes. This used to concatenate
    // baseURL + path verbatim, so every existing GitLab caller learned to
    // pass `/api/v4/...` itself -- the opposite of portable, which is the
    // one thing this method exists to be (MAT-130). Tolerating both shapes
    // here would let that ambiguity survive forever with no way for a
    // caller to learn which form is correct; throwing forces a caller
    // upgrading past the fix to change the one line that needs it, with an
    // error that names exactly what to remove.
    if (path === '/api/v4' || path.startsWith('/api/v4/')) {
      throw new Error(
        `restRequest: path "${path}" already starts with "/api/v4" -- GitLabProvider prefixes that itself now. ` +
          `Pass the provider-relative path instead, e.g. "${path.slice('/api/v4'.length) || '/'}".`,
      );
    }
    const url = `${this.baseURL}/api/v4${path}`;
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': this.token,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const bodyStr = body !== undefined ? JSON.stringify(body) : undefined;
    const verb = method.toUpperCase();
    const isRead = verb === 'GET' || verb === 'HEAD';
    // A write that timed out or drew a 5xx may have been applied; only a 429 proves it was not.
    const retryTransient = io?.retry === true && isRead;

    const attempt = async (signal?: AbortSignal): Promise<Response> => {
      const started = performance.now();
      let res: Response;
      try {
        res = await fetchSameOrigin(url, { method, headers, body: bodyStr, signal, ...(io?.redirect ? { redirect: io.redirect } : {}) });
      } catch (err) {
        throw io ? asRetryable(err, io.signal) : err;
      }
      safeEmit(this.onRequest, {
        op,
        transport: 'rest',
        method,
        path,
        durationMs: performance.now() - started,
        status: res.status,
      });
      throwIfGitLabRateLimited(res);
      if (retryTransient && isTransientStatus(res.status)) {
        throw new RetryableError(new Error(`${op}: HTTP ${res.status} for ${path}`), retryAfterMs(res));
      }
      return res;
    };

    return withGitLabRateLimit(
      `${verb} ${path}`,
      isRead ? 'read' : 'write',
      () => (io ? withRetry(attempt, { signal: io.signal, attempts: retryTransient ? undefined : 1 }) : attempt()),
      { signal: io?.signal },
    );
  }

  watchMR(
    projectPath: string,
    mrIid: number,
    currentUserNumericId: number | null,
    onUpdate: (pr: PullRequest) => void,
    options?: RealtimeWatcherOptions,
  ): () => void {
    // Step 1 — initial fetch + subscription is bootstrapped by createRealtimeWatcher.
    // We need the MR's global GID for GitLab's subscription API, so we obtain
    // it lazily inside the subscribe callback (first call is guaranteed after init fetch).
    let mrGid: string | null = null;

    return createRealtimeWatcher({
      // fetch — called on init, every push event, every poll tick, and on reconnect.
      // Uses fetchSingleMRWithRetry so eventual-consistency retries are included.
      fetch: async () => {
        // No `writeApplied`: a watcher tick is a plain read, so a failure here
        // leaves nothing pending on the forge for the caller to reconcile.
        const mr = await this.fetchSingleMRWithRetry(projectPath, mrIid, 'watchMR', 'watchMR');
        if (mr && !mrGid) mrGid = mergeRequestGid(mr.id);
        return mr;
      },

      subscribe: (callbacks) =>
        this.attachToSharedCable(() => (mrGid ? [mrGid] : []), { ...callbacks, onEvent: () => callbacks.onEvent() }),

      onUpdate,
      options: {
        ...options,
        logger: this.log,
        logContext: `watchMR:${projectPath}!${mrIid}`,
      },
    });
  }

  subscribePullRequestEvents(
    _projectPath: string,
    prs: ReadonlyArray<Pick<PullRequest, 'id' | 'iid'>>,
    callbacks: WatcherSubscribeCallbacks,
  ): () => void {
    const iidByGid = new Map(prs.map((pr) => [mergeRequestGid(pr.id), pr.iid]));
    const gids = [...iidByGid.keys()];
    return this.attachToSharedCable(() => gids, {
      ...callbacks,
      onEvent: (gid) => callbacks.onEvent(iidByGid.get(gid)),
    });
  }

  /**
   * Registers one watcher on the shared cable, creating and connecting it for
   * the first. `gids` is read on every (re)connect because `watchMR` learns
   * its GID from its first fetch. Three channels per MR cover every
   * merge-widget change: merge status (pipeline, rebase, merge error),
   * approval state (approvals, mergeability checks) and reviewers.
   */
  private attachToSharedCable(
    gids: () => string[],
    { onConnected, onDisconnected, onEvent }: Omit<WatcherSubscribeCallbacks, 'onEvent'> & { onEvent: (gid: string) => void },
  ): () => void {
    const subscriptionIds = new Set<string>();

    const doSubscribe = () => {
      if (!this.sharedCable) return;
      for (const gid of gids()) {
        for (const channel of MR_CABLE_CHANNELS) {
          const query = `subscription { ${channel}(issuableId: "${gid}") { iid } }`;
          const id = JSON.stringify({ channel: 'GraphqlChannel', query });
          subscriptionIds.add(id);
          this.cableEventHandlers.set(id, () => onEvent(gid));
          this.sharedCable.subscribe(id);
        }
      }
    };

    const wrappedOnConnected = () => {
      doSubscribe();
      onConnected();
    };

    this.cableConnectHandlers.add(wrappedOnConnected);
    this.cableDisconnectHandlers.add(onDisconnected);
    this.cableWatcherCount++;

    if (this.cableWatcherCount === 1) {
      this.sharedCable = new ActionCableClient(
        this.baseURL,
        this.token,
        {
          onConnected: () => {
            this.cableUp = true;
            for (const handler of this.cableConnectHandlers) handler();
          },
          onMessage: (id: string, _msg: unknown) => {
            this.cableEventHandlers.get(id)?.();
          },
          onConfirm: () => {},
          onReject: (id: string) => {
            this.log.warn('sharedCable: subscription rejected', { id });
          },
          onDisconnected: (intentional: boolean, reason: string) => {
            this.cableUp = false;
            if (!intentional) {
              for (const handler of this.cableDisconnectHandlers) handler();
            } else {
              this.log.debug('sharedCable: WS disconnected intentionally', { reason });
            }
          },
        },
        { logger: this.log, logContext: 'sharedCable' },
      );
      this.sharedCable.connect();
    } else if (this.sharedCable && this.cableUp) {
      doSubscribe();
      onConnected();
    }

    return () => {
      for (const id of subscriptionIds) {
        this.sharedCable?.unsubscribe(id);
        this.cableEventHandlers.delete(id);
      }
      this.cableConnectHandlers.delete(wrappedOnConnected);
      this.cableDisconnectHandlers.delete(onDisconnected);
      this.cableWatcherCount--;

      if (this.cableWatcherCount === 0 && this.sharedCable) {
        this.sharedCable.disconnect();
        this.sharedCable = null;
        this.cableUp = false;
      }
    };
  }

  watchEvents(
    projectPath: string,
    options: WatchEventsOptions,
    onInvalidations: (batch: InvalidationBatch) => void,
  ): () => void {
    const fetchEvents: FetchEvents = ({ after, perPage, page }) =>
      this.gb.Events.all({
        projectId: projectPath,
        after,
        perPage,
        page,
      }) as unknown as Promise<GitLabEvent[]>;
    return startEventsWatcher(fetchEvents, options, onInvalidations, this.log);
  }

  // ── MR lifecycle mutations ──────────────────────────────────────────────

  async mergePullRequest(projectPath: string, mrIid: number, input?: MergePullRequestInput): Promise<MergePullRequestResult> {
    const opts: Record<string, unknown> = {};
    if (input?.commitMessage != null) opts.mergeCommitMessage = input.commitMessage;
    if (input?.squashCommitMessage != null) opts.squashCommitMessage = input.squashCommitMessage;
    if (input?.squash != null) opts.squash = input.squash;
    if (input?.shouldRemoveSourceBranch != null) opts.shouldRemoveSourceBranch = input.shouldRemoveSourceBranch;
    if (input?.sha != null) opts.sha = input.sha;
    // The merge REST API has no merge_method param; it honours the project
    // setting. mergeMethod: 'squash' is treated as a squash hint, as before.
    if (input?.mergeMethod === 'squash' && input?.squash == null) opts.squash = true;

    try {
      await this.gb.MergeRequests.merge(projectPath, mrIid, opts);
    } catch (err) {
      throw await this.mergeRefusalError(projectPath, mrIid, err);
    }
    return this.fetchSingleMRWithRetry(
      projectPath,
      mrIid,
      'mergePullRequest',
      'Merged MR but failed to fetch it back',
      { writeApplied: true },
    );
  }

  async approvePullRequest(projectPath: string, mrIid: number): Promise<void> {
    try {
      await this.gb.MergeRequestApprovals.approve(projectPath, mrIid);
    } catch (err) {
      throw this.legacyError('approvePullRequest', err);
    }
  }

  async unapprovePullRequest(projectPath: string, mrIid: number): Promise<void> {
    try {
      await this.gb.MergeRequestApprovals.unapprove(projectPath, mrIid);
    } catch (err) {
      throw this.legacyError('unapprovePullRequest', err);
    }
  }

  async rebasePullRequest(projectPath: string, mrIid: number): Promise<void> {
    try {
      await this.gb.MergeRequests.rebase(projectPath, mrIid);
    } catch (err) {
      throw this.legacyError('rebasePullRequest', err);
    }
  }

  async setAutoMerge(projectPath: string, mrIid: number): Promise<void> {
    // PUT /merge with merge_when_pipeline_succeeds=true, same wire call as before.
    try {
      await this.gb.MergeRequests.merge(projectPath, mrIid, { mergeWhenPipelineSucceeds: true });
    } catch (err) {
      throw this.legacyError('setAutoMerge', err);
    }
  }

  async cancelAutoMerge(projectPath: string, mrIid: number): Promise<void> {
    try {
      await this.gb.MergeRequests.cancelOnPipelineSuccess(projectPath, mrIid);
    } catch (err) {
      throw this.legacyError('cancelAutoMerge', err);
    }
  }

  // ── Discussion mutations ────────────────────────────────────────────────

  async resolveDiscussion(projectPath: string, mrIid: number, discussionId: string): Promise<void> {
    try {
      await this.gb.MergeRequestDiscussions.resolve(projectPath, mrIid, discussionId, true);
    } catch (err) {
      throw this.legacyError('resolveDiscussion', err);
    }
  }

  async unresolveDiscussion(projectPath: string, mrIid: number, discussionId: string): Promise<void> {
    try {
      await this.gb.MergeRequestDiscussions.resolve(projectPath, mrIid, discussionId, false);
    } catch (err) {
      throw this.legacyError('unresolveDiscussion', err);
    }
  }

  // ── Comment writes ──────────────────────────────────────────────────────

  async createComment(
    projectPath: string,
    mrIid: number,
    body: string,
    options: { resolvable?: boolean } = {},
  ): Promise<NoteWriteResult> {
    if (options.resolvable === false) {
      const created = await this.notes.createNote(projectPath, mrIid, body);
      return {
        noteId: created.id,
        discussionId: null,
        resolvable: created.resolvable === true,
        url: this.noteUrl(projectPath, mrIid, created.id),
      };
    }
    const discussion = await this.notes.createDiscussion(projectPath, mrIid, body);
    const first = discussion.notes[0];
    if (!first) throw new EmptyDiscussionError(discussion.id);
    return {
      noteId: first.id,
      discussionId: discussion.id,
      resolvable: first.resolvable === true,
      url: this.noteUrl(projectPath, mrIid, first.id),
    };
  }

  /** One attempt: a note GitLab did not anchor comes back with `anchored: false` for the caller to handle. */
  async createInlineComment(
    projectPath: string,
    mrIid: number,
    body: string,
    anchor: CommentAnchor,
  ): Promise<InlineCommentResult> {
    const refs = await this.notes.fetchDiffRefs(projectPath, mrIid);
    const discussion = await this.notes.createPositionedDiscussion(
      projectPath,
      mrIid,
      body,
      buildTextPosition(anchor, refs),
    );
    const first = discussion.notes[0];
    if (!first) throw new EmptyDiscussionError(discussion.id);
    return {
      noteId: first.id,
      discussionId: discussion.id,
      resolvable: first.resolvable === true,
      url: this.noteUrl(projectPath, mrIid, first.id),
      anchored: first.type === 'DiffNote',
      noteType: first.type,
    };
  }

  async replyToDiscussion(
    projectPath: string,
    mrIid: number,
    discussionId: string,
    body: string,
  ): Promise<NoteWriteResult> {
    const created = await this.notes.createNote(projectPath, mrIid, body, discussionId);
    return {
      noteId: created.id,
      discussionId,
      resolvable: created.resolvable === true,
      url: this.noteUrl(projectPath, mrIid, created.id),
    };
  }

  async updateComment(projectPath: string, mrIid: number, note: NoteRef, body: string): Promise<void> {
    await this.notes.updateNote(projectPath, mrIid, note.id, body);
  }

  async deleteComment(projectPath: string, mrIid: number, note: NoteRef): Promise<void> {
    await this.notes.deleteNote(projectPath, mrIid, note.id);
  }

  async submitReview(projectPath: string, mrIid: number, review: ReviewSubmission): Promise<ReviewSubmitResult> {
    return submitGitLabReview(
      {
        mutator: this.notes,
        project: projectPath,
        iid: mrIid,
        approve: () => this.approvePullRequest(projectPath, mrIid),
        resolve: (discussionId) => this.resolveDiscussion(projectPath, mrIid, discussionId),
      },
      review,
    );
  }

  async fetchReviewerStates(projectPath: string, mrIid: number): Promise<ReviewerState[]> {
    return this.notes.fetchReviewerStates(projectPath, mrIid);
  }

  private noteUrl(projectPath: string, mrIid: number, noteId: number): string {
    return `${this.baseURL}/${projectPath}/-/merge_requests/${mrIid}#note_${noteId}`;
  }

  // ── Pipeline mutations ──────────────────────────────────────────────────

  async retryPipeline(projectPath: string, pipelineId: number): Promise<void> {
    try {
      await this.gb.Pipelines.retry(projectPath, pipelineId);
    } catch (err) {
      throw this.legacyError('retryPipeline', err);
    }
  }

  async retryJob(projectPath: string, jobId: number): Promise<void> {
    try {
      await this.gb.Jobs.retry(projectPath, jobId);
    } catch (err) {
      throw this.legacyError('retryJob', err);
    }
  }

  /** Build a Pipeline domain object from a downstream_pipeline ref + fetched jobs. */
  private async buildDownstreamPipeline(projectPath: string, dp: any): Promise<Pipeline> {
    let pipelineJobs: any[] = [];
    try {
      pipelineJobs = (await this.gb.Jobs.all(projectPath, {
        pipelineId: dp.id,
        perPage: 100,
        page: 1,
      } as never)) as unknown as any[];
    } catch {
      // Match legacy behavior: jobs listing failure yields an empty jobs array.
    }
    return {
      id: domainId('pipeline', dp.id),
      status: (dp.status || '').toLowerCase(),
      sha: dp.sha || null,
      ref: dp.ref || null,
      mergeRequestEventType: null,
      createdAt: dp.created_at || null,
      webUrl: dp.web_url || null,
      jobs: pipelineJobs.map((j: any) => ({
        id: domainId('job', j.id),
        name: j.name || '',
        stage: j.stage || '',
        status: (j.status || '').toLowerCase(),
        allowFailure: j.allow_failure || false,
        duration: j.duration ? Math.round(j.duration) : null,
        webUrl: j.web_url || null,
      })),
    };
  }

  /**
   * Shared helper: resolve downstream pipeline for a job.
   *
   * GitLab bridge/trigger jobs do NOT appear at GET /jobs/:id — that endpoint
   * returns 404 for them. Strategy:
   *   1. Try GET /jobs/:id (works for regular jobs, includes downstream_pipeline)
   *   2. If 404 and pipelineId provided, scan GET /pipelines/:pipelineId/bridges
   *      and find the bridge whose job id matches.
   */
  private async resolveDownstreamPipeline(
    projectPath: string,
    jobId: number,
    pipelineId?: number,
  ): Promise<Pipeline | null> {
    // Attempt 1: regular job endpoint (bridge jobs 404 here).
    try {
      const job: any = await this.gb.Jobs.show(projectPath, jobId);
      if (job.downstream_pipeline) {
        return this.buildDownstreamPipeline(projectPath, job.downstream_pipeline);
      }
      return null; // Regular job, not a bridge
    } catch {
      // Fall through to the bridges scan.
    }

    // Attempt 2: bridges fallback.
    if (pipelineId) {
      try {
        const bridges = (await this.gb.Jobs.allPipelineBridges(projectPath, pipelineId, {
          perPage: 100,
          page: 1,
        } as never)) as unknown as any[];
        const bridge = bridges.find((b: any) => b.id === jobId);
        if (bridge?.downstream_pipeline) {
          return this.buildDownstreamPipeline(projectPath, bridge.downstream_pipeline);
        }
      } catch {
        // Match legacy: bridge listing failure means "no downstream found".
      }
    }
    return null;
  }

  /**
   * Fetch the child/downstream pipeline for a bridge/trigger job.
   * Pass pipelineId when available so the bridges fallback can be used.
   */
  async fetchDownstreamPipeline(projectPath: string, jobId: number, pipelineId?: number): Promise<Pipeline | null> {
    return this.resolveDownstreamPipeline(projectPath, jobId, pipelineId);
  }

  /**
   * Unified job detail fetch. Returns a discriminated union:
   * - { type: 'bridge', downstreamPipeline } — trigger/bridge job
   * - { type: 'trace', content } — regular job trace log
   *
   * Pass pipelineId so bridge jobs (which 404 on /jobs/:id) can be
   * found via the /pipelines/:id/bridges fallback.
   */
  async fetchJobDetail(projectPath: string, jobId: number, pipelineId?: number): Promise<JobDetail> {
    const downstream = await this.resolveDownstreamPipeline(projectPath, jobId, pipelineId);
    if (downstream) {
      return { type: 'bridge', downstreamPipeline: downstream };
    }
    // Regular job — fetch trace log
    const content = await this.fetchJobTrace(projectPath, jobId);
    return { type: 'trace', content };
  }

  async fetchJobTrace(projectPath: string, jobId: number): Promise<string> {
    try {
      const log = await this.gb.Jobs.showLog(projectPath, jobId);
      return typeof log === 'string' ? log : String(log);
    } catch (err) {
      throw this.legacyError('fetchJobTrace', err);
    }
  }

  /**
   * A merged-results or merge-train pipeline's sha is the synthetic merge
   * commit, not the pushed source sha. The first parent is the target
   * branch and the source is the second, so callers look for the source sha
   * among all the parents rather than at a fixed index.
   */
  async fetchCommitParents(projectPath: string, sha: string): Promise<string[]> {
    try {
      const c: any = await this.gb.Commits.show(projectPath, sha);
      return Array.isArray(c?.parent_ids) ? c.parent_ids.map(String) : [];
    } catch (err) {
      throw this.legacyError('fetchCommitParents', err);
    }
  }

  async fetchPipelineFailedJobs(projectPath: string, pipelineId: number): Promise<PipelineJob[]> {
    try {
      return await this.collectFailedJobs(projectPath, pipelineId, new Set(), false);
    } catch (err) {
      throw this.legacyError('fetchPipelineFailedJobs', err);
    }
  }

  /**
   * A child row blocks only when every bridge above it does: an allow_failure
   * bridge, or a bridge already `success` while its child failed (a trigger
   * without `strategy: depend`), cannot fail the parent, so the rows under it
   * are marked allowFailure.
   */
  private async collectFailedJobs(projectPath: string, pipelineId: number, seen: Set<number>, underOptionalBridge: boolean): Promise<PipelineJob[]> {
    if (seen.has(pipelineId)) return [];
    seen.add(pipelineId);
    const jobs: any[] = await this.gb.Jobs.all(projectPath, { pipelineId, scope: ['failed'] } as any);
    const own: PipelineJob[] = jobs.map((j) => ({
      id: domainId('job', j.id),
      name: String(j.name),
      stage: String(j.stage),
      status: String(j.status).toLowerCase(),
      allowFailure: underOptionalBridge || Boolean(j.allow_failure),
      duration: typeof j.duration === 'number' ? Math.round(j.duration) : null,
      webUrl: typeof j.web_url === 'string' ? j.web_url : null,
    }));
    const bridges = (await this.gb.Jobs.allPipelineBridges(projectPath, pipelineId)) as unknown as any[];
    const children = bridges.filter(
      (b) =>
        b?.downstream_pipeline?.id &&
        b.downstream_pipeline.project_id === b.pipeline?.project_id &&
        String(b.downstream_pipeline.status).toLowerCase() !== 'success',
    );
    const nested = await Promise.all(
      children.map((b) =>
        this.collectFailedJobs(
          projectPath,
          Number(b.downstream_pipeline.id),
          seen,
          underOptionalBridge || Boolean(b.allow_failure) || String(b.status).toLowerCase() === 'success',
        ),
      ),
    );
    return [...own, ...nested.flat()];
  }

  // ── Review mutations ────────────────────────────────────────────────────

  /**
   * GitLab has no dedicated re-request endpoint, so both paths work by
   * re-assigning the MR's reviewer set:
   *
   * - With `reviewerUsernames`: each name is resolved to a user id and
   *   unioned into the existing reviewer set (never replacing it). When a
   *   named user was not already a reviewer this genuinely changes MR
   *   state, which is what makes the call observable: a caller can
   *   re-read the MR and see the id present.
   * - Without `reviewerUsernames`: the current reviewer set is re-sent
   *   unchanged, which GitLab treats as a no-op reassignment. Its only
   *   effect is a re-notification email; there is no MR state a caller can
   *   read back to confirm it happened, so that path stays unobservable
   *   through this interface even after this fix.
   *
   * With neither usernames nor existing reviewers there is nothing to
   * re-request from, and resolving anyway would recreate the exact
   * silent-success shape this method used to have. Throw instead.
   */
  async requestReReview(
    projectPath: string,
    mrIid: number,
    reviewerUsernames?: string[],
    _options?: RequestReReviewOptions
  ): Promise<void> {
    let currentReviewerIds: number[];
    try {
      const mr = (await this.gb.MergeRequests.show(projectPath, mrIid)) as unknown as {
        reviewers?: Array<{ id: number }>;
      };
      currentReviewerIds = mr.reviewers?.map((r) => r.id) ?? [];
    } catch (err) {
      throw this.legacyError('requestReReview: failed to fetch MR', err);
    }

    const reviewerIds = new Set(currentReviewerIds);
    if (reviewerUsernames?.length) {
      const resolvedIds = await this.resolveUserIds('requestReReview', reviewerUsernames);
      for (const id of resolvedIds) reviewerIds.add(id);
    } else if (reviewerIds.size === 0) {
      throw new Error(
        'requestReReview: nothing to re-request -- no reviewerUsernames given and the MR has no existing reviewers'
      );
    }

    try {
      await this.gb.MergeRequests.edit(projectPath, mrIid, { reviewerIds: [...reviewerIds] });
    } catch (err) {
      throw this.legacyError('requestReReview', err);
    }
  }

  // MARK: - Private

  /**
   * GitLab's assignee_ids / reviewer_ids take numeric user IDs, while
   * `CreatePullRequestInput` and `UpdatePullRequestInput` document these
   * fields as usernames. `requestReReview` needed this same resolution
   * first (MAT-24 predecessor); this factors it out so create/update reuse
   * it instead of each growing its own copy, or reaching for the cast this
   * used to be.
   *
   * A username with no match throws, naming it: dropping it silently would
   * return a PullRequest that looks like the reviewer/assignee was added,
   * the same defect this method exists to remove.
   */
  private async resolveUserIds(op: string, usernames: string[]): Promise<number[]> {
    return Promise.all(
      usernames.map(async (username) => {
        const matches = await this.gb.Users.all({ username });
        const user = matches[0];
        if (!user) {
          throw new Error(`${op}: no GitLab user found for username "${username}"`);
        }
        return user.id;
      }),
    );
  }

  /**
   * Backoff step for the read-back retry below: attempt N waits N times this.
   * A field rather than a literal so a test can shrink it and prove the
   * retries happen without spending the better part of a second doing it.
   */
  private readBackRetryDelayMs = 300;

  /**
   * Retry `fetchSingleMR` with exponential backoff to handle REST→GraphQL
   * eventual consistency. GitLab's GraphQL may not immediately reflect
   * changes made via REST. 3 attempts: 0ms, 300ms, 600ms delay.
   *
   * A rejection is retried rather than propagated (MAT-169). `fetchSingleMR`
   * folds transport failures and GraphQL error responses into null itself, so
   * a throw escaping it is a payload it could not map -- the partial data a
   * field-level timeout leaves behind, say -- which is exactly as transient as
   * the null case and earns the same retries. Letting it escape on attempt 0
   * meant the retry did nothing for a caller reading back its own write. The
   * last rejection rides out as `cause` when every attempt fails.
   *
   * `options.accept` lets a caller count a successfully-read but stale MR as
   * another reason to wait, so read-after-write lag costs the same backoff as
   * a failed read. When no attempt satisfies it the last read is returned, not
   * thrown on: "read it, and it disagrees" is a different failure from "could
   * not read it", and only the caller can phrase it.
   *
   * Giving up throws `ReadBackFailedError`, whose `writeApplied` tells the
   * caller whether an edit is sitting on the forge behind this failure.
   * `options.writeApplied` is what sets it, so every call site has to say
   * whether it follows a write -- a watcher's poll does not.
   */
  private async fetchSingleMRWithRetry(
    projectPath: string,
    mrIid: number,
    operation: string,
    errorMessage: string,
    options?: { accept?: (pr: PullRequest) => boolean; writeApplied?: boolean },
  ): Promise<PullRequest> {
    const accept = options?.accept;
    let lastRead: PullRequest | null = null;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, attempt * this.readBackRetryDelayMs));
      }
      try {
        const pr = await this.fetchSingleMR(projectPath, mrIid, null);
        if (pr) {
          lastRead = pr;
          if (!accept || accept(pr)) return pr;
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (lastRead) return lastRead;
    const detail = lastError instanceof Error ? lastError.message : lastError != null ? String(lastError) : null;
    throw new ReadBackFailedError(detail ? `${errorMessage}: ${detail}` : errorMessage, {
      operation,
      projectPath,
      iid: mrIid,
      writeApplied: options?.writeApplied ?? false,
      cause: lastError ?? undefined,
    });
  }

  /**
   * Bound on the diagnostic read below. 5s is about 4.5x the slowest read the
   * live probe measured (1.1s), so a merely slow GitLab still gets to answer,
   * while the delay a caller pays for a diagnostic on an already-failed call
   * stays short. A field rather than a literal so a test can shrink it and
   * prove the bound exists without spending five seconds to do it.
   */
  private mergeStatusReadTimeoutMs = 5_000;

  /**
   * Name what GitLab refused a merge for, when GitLab itself will not (MAT-132).
   *
   * On the plain (non auto-merge) path, a refusal arrives as a bare HTTP 405
   * with nothing to read: `execute_merge` (lib/api/merge_requests.rb) calls
   * `not_allowed!` whenever `merge_request.mergeable?` is false, and
   * `not_allowed!` (lib/api/helpers.rb) renders the constant string "405
   * Method Not Allowed". One boolean, no cause, so the status cannot separate
   * "mergeability is still being computed, retry" from "a check failed,
   * change something". This is scoped to that path on purpose: the same
   * endpoint's other refusals already name themselves, 409 for a `sha` that
   * does not match the head and 422 "Branch cannot be merged" from
   * `execute_immediate_merge!`, and neither needs help.
   *
   * `detailedMergeStatus` does carry the missing cause, and is readable right
   * afterwards: a read-only probe of the live fixture returned it in 0.3-1.1s
   * per merge request, and phase 4's merge-readiness poll watched it move
   * preparing -> unchecked -> checking on a just-created MR through this same
   * `fetchSingleMR` call.
   *
   * Four deliberate limits. It does not poll, because the value is only worth
   * reporting while it is still near the refusal. It is bounded, because the
   * error path must not outlive the error: `runQuery` has no timeout of its
   * own, so an unreachable GitLab would turn a fast, correct 405 into a hang.
   * It never lets the read become the error: `fetchSingleMR` already logs and
   * returns null on transport failure, and the `catch` below covers the rest,
   * because a read failure is not why the merge did not happen. And it does
   * not claim to be the status at the instant of the refusal, which it cannot
   * be; the message says the status was read back afterwards, so a status that
   * moved in between reads as the observation it is. The one case measured for
   * that gap is benign: an MR merged by someone else between the two calls
   * reads back as `not_open`, which no one will mistake for a diagnosis. The
   * probe that measured it read closed and merged MRs only, so what a
   * transitional status looks like after a real refusal is still unmeasured.
   *
   * Only the 405 path reads anything. Other statuses already say what went
   * wrong, and spending two HTTP requests (`fetchSingleMR` issues a GraphQL
   * query and a REST show in parallel) to append a merge status to a 401 would
   * be noise. The "mergePullRequest failed: 405" prefix is preserved verbatim
   * because tests/live/conformance.ts matches on it.
   */
  private async mergeRefusalError(projectPath: string, mrIid: number, err: unknown): Promise<Error> {
    const base = this.legacyError('mergePullRequest', err);
    const httpStatus =
      err instanceof GitbeakerRequestError ? (err.cause?.response as Response | undefined)?.status : undefined;
    if (httpStatus !== 405) return base;

    const read = this.fetchSingleMR(projectPath, mrIid, null)
      .then((pr) => pr?.detailedMergeStatus ?? null)
      .catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const detailed = await Promise.race([
      read,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.mergeStatusReadTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (!detailed) return base;

    const retryHint = isTransitionalMergeStatus(detailed)
      ? ' GitLab reports that value while it is still computing mergeability, so the same call may succeed once it settles.'
      : '';
    return new Error(
      `${base.message}. Read back after the refusal, GitLab reported detailedMergeStatus="${detailed}".${retryHint}`,
    );
  }

  /**
   * Rebuild the pre-gitbeaker error shape. Guarantee: any gitbeaker-raised
   * error (GitbeakerRequestError, GitbeakerRetryError) is rebuilt with the
   * stable prefix "<label> failed:", with the HTTP status appended when
   * known; the suffix carries statusText and the response body description
   * (GitbeakerRequestError) or the original message (GitbeakerRetryError).
   * Non-gitbeaker Errors pass through unchanged.
   */
  private legacyError(label: string, err: unknown): Error {
    if (err instanceof GitbeakerRequestError && err.cause?.response) {
      const res = err.cause.response as Response;
      const desc = err.cause.description ?? '';
      return new Error(`${label} failed: ${res.status} ${res.statusText}${desc ? ` — ${desc}` : ''}`);
    }
    if (err instanceof GitbeakerRetryError) {
      // glance's gitbeaker handler retries a read's 502 up to 10 times, then
      // throws this (no cause.response) with a message like "...after 10
      // retries, last status code: 502. Verify the status of the endpoint."
      const match = err.message.match(/status code: (\d{3})/);
      const status = match?.[1];
      return status
        ? new Error(`${label} failed: ${status} — ${err.message}`)
        : new Error(`${label} failed: ${err.message}`);
    }
    if (err instanceof Error) return err;
    return new Error(`${label} failed: ${String(err)}`);
  }

  private async runQuery<T>(op: string, query: MeasuredDocument, variables?: Record<string, unknown>, io?: RequestIO): Promise<T> {
    const url = `${this.baseURL}/api/graphql`;
    const body = JSON.stringify({ query, variables: variables ?? {} });

    type Envelope = { data?: T; errors?: Array<{ message: string }> };

    const attempt = async (signal?: AbortSignal): Promise<Envelope> => {
      const started = performance.now();
      let res: Response;
      try {
        res = await fetchSameOrigin(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.token}`,
          },
          body,
          signal,
        });
      } catch (err) {
        throw io ? asRetryable(err, io.signal) : err;
      }
      safeEmit(this.onRequest, {
        op,
        transport: 'graphql',
        method: 'POST',
        path: '/api/graphql',
        durationMs: performance.now() - started,
        status: res.status,
      });
      throwIfGitLabRateLimited(res);
      if (io?.retry && isTransientStatus(res.status)) {
        throw new RetryableError(new Error(`GraphQL request failed: ${res.status} ${res.statusText}`), retryAfterMs(res));
      }
      if (!res.ok) {
        throw new Error(`GraphQL request failed: ${res.status} ${res.statusText}`);
      }
      try {
        return (await res.json()) as Envelope;
      } catch (err) {
        throw io ? asRetryable(err, io.signal) : err;
      }
    };

    // Every GitLab GraphQL call glance sends is a query, so it waits as a read.
    const envelope = await withGitLabRateLimit(
      `POST /api/graphql (${op})`,
      'read',
      () => (io ? withRetry(attempt, { signal: io.signal, attempts: io.retry ? undefined : 1 }) : attempt()),
      { signal: io?.signal },
    );

    if (envelope.errors?.length) {
      const msg = envelope.errors.map((e) => e.message).join('; ');
      throw new Error(`GraphQL errors: ${msg}`);
    }

    if (!envelope.data) {
      throw new Error('GraphQL response missing data');
    }

    return envelope.data;
  }
}
