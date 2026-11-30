import type {
  DashboardUpdate,
  MRDashboardActions,
  MRDashboardProps,
  MergePullRequestInput,
  PullRequest,
  Reviewer,
  UserRef
} from './types.ts';
import { isTransitionalMergeStatus } from './types.ts';
import { blockerReasons } from './readiness.ts';
import type { FetchPullRequestsWarning, GitProvider } from './GitProvider.ts';
import { repoIdProvider, warningTarget } from './GitProvider.ts';
import {
  createRealtimeWatcher,
  type WatcherStatus,
  type WatcherSubscribeCallbacks
} from './RealtimeWatcher.ts';

/**
 * Derives a fully-rendered, headless-UI-ready props object from a raw PullRequest.
 *
 * All fields are pre-computed — no conditional logic needed in the component layer.
 * Button labels, disabled states, loading spinners, and blocker flags are all resolved.
 *
 * Works with any source that returns PullRequest:
 *   - watchMR callback (realtime)
 *   - fetchSingleMR (one-shot)
 *   - fetchPullRequests list items (for MR cards)
 *
 * @example
 * provider.watchMR(path, iid, userId, (mr) => {
 *   const props = getMRDashboardProps(mr);
 *   renderDashboard(props);
 * });
 */
export function getMRDashboardProps(
  mr: PullRequest,
  connection: MRDashboardProps['connection'] = 'idle'
): MRDashboardProps {
  // ── Pipeline breakdown ────────────────────────────────────────────────────
  const pipelineJobs = mr.pipeline?.jobs ?? [];
  const passing = pipelineJobs.filter(j => j.status === 'success').length;
  const failing = pipelineJobs.filter(
    j => j.status === 'failed' && !j.allowFailure
  ).length;
  const running = pipelineJobs.filter(
    j => j.status === 'running' || j.status === 'pending'
  ).length;
  const hasWarnings = pipelineJobs.some(
    j => j.status === 'failed' && j.allowFailure
  );

  // ── Reviewer activity breakdown ───────────────────────────────────────────
  // GitLab clears the `reviewers` list after an MR is merged/closed, but
  // keeps `approvedBy` populated.  When we have no reviewers on a terminal-
  // state MR, synthesize Reviewer entries from approvedBy so the UI can
  // still show who approved.
  const isTerminal = mr.state === 'merged' || mr.state === 'closed';
  const effectiveReviewers: Reviewer[] =
    mr.reviewers.length > 0 || !isTerminal
      ? mr.reviewers
      : (mr.approvedBy ?? []).map((u): Reviewer => ({
          ...u,
          reviewState: 'APPROVED'
        }));

  const haveActed = effectiveReviewers.filter(
    r =>
      r.reviewState === 'APPROVED' ||
      r.reviewState === 'REVIEWED' ||
      r.reviewState === 'REQUESTED_CHANGES'
  ).length;
  const havePending = effectiveReviewers.filter(
    r => r.reviewState === 'REVIEW_STARTED'
  ).length;
  const haveNotStarted = effectiveReviewers.filter(
    r =>
      r.reviewState === 'UNREVIEWED' ||
      r.reviewState === 'UNAPPROVED' ||
      r.reviewState === null
  ).length;

  // ── Blockers ──────────────────────────────────────────────────────────────
  // The rules (rebase, threads, approvals, merge error) live in
  // `blockerReasons`, shared with `gitlabReadiness`; see there for why.
  const reasons = blockerReasons(mr);
  const isDraft = mr.draft;
  const hasConflicts = reasons.includes('conflicts');
  const needsRebase = reasons.includes('behind');
  const pipelineFailing = reasons.includes('checks-failing');
  const pipelineRunning = reasons.includes('checks-running');
  const awaitingApprovals = reasons.includes('approvals');
  const hasUnresolvedDiscussions = reasons.includes('threads');
  const hasMergeError = reasons.includes('merge-error');

  // A running pipeline is deliberately not a blocker here.
  const anyBlocker =
    isDraft ||
    hasConflicts ||
    needsRebase ||
    pipelineFailing ||
    awaitingApprovals ||
    hasUnresolvedDiscussions ||
    hasMergeError;

  // ── Simplified cross-platform status ─────────────────────────────────────
  // GitLab runs async merge-checks after pipeline completion. During this window
  // it returns one of TRANSITIONAL_MERGE_STATUSES rather than 'mergeable',
  // causing a false BLOCKED flash. Treat these transitional states
  // as "not yet decided" and fall back to our own blocker signals.
  // The set is shared with GitLabProvider's merge-refusal diagnostics because
  // both are answering "has GitLab decided yet?" about the same strings, and
  // it includes 'preparing' because GitLab emits that ahead of 'unchecked' on
  // a just-created MR, the earliest part of this same window.
  const readiness = mr.readiness ?? null;
  // draft, merged and closed are decided by `status` below and carry no
  // merge-check signal, so they keep the legacy reading; that keeps GitLab
  // output identical for a transitional-status draft, which readiness maps
  // to 'draft' but the legacy rule reads as still checking.
  const settled =
    readiness !== null &&
    (readiness.state === 'ready' ||
      readiness.state === 'blocked' ||
      readiness.state === 'checking');
  const isCheckingMergeability = settled
    ? readiness.state === 'checking'
    : isTransitionalMergeStatus(mr.detailedMergeStatus);
  const isReady = settled
    ? readiness.state === 'ready' ||
      (isCheckingMergeability && !isDraft && !hasConflicts && !pipelineFailing)
    : mr.detailedMergeStatus === 'mergeable' ||
      (isCheckingMergeability && !isDraft && !hasConflicts && !pipelineFailing);
  let status: MRDashboardProps['status'];
  if (mr.state === 'merged') status = 'merged';
  else if (mr.state === 'closed') status = 'closed';
  else if (isDraft) status = 'draft';
  else if (isReady) status = 'mergeable';
  else status = 'blocked';

  // ── In-progress states ────────────────────────────────────────────────────
  const isMerging = mr.mergeOngoing;
  const isRebasing = mr.rebaseInProgress;

  // Genuine approval only: GitLab reports approved=true for MRs with no
  // applicable approval rules (stack MRs targeting a parent branch), before
  // anyone has looked at them. An approval nobody gave is not an approval.
  // Mergeability keeps reading the raw flag via blockers.awaitingApprovals.
  const genuinelyApproved =
    mr.approved &&
    !((mr.approvalsRequired ?? 0) === 0 && mr.approvedBy.length === 0);

  return {
    // Identity
    provider: repoIdProvider(mr.repositoryId),
    iid: mr.iid,
    title: mr.title,
    webUrl: mr.webUrl,
    state: mr.state === 'merged' ? 'merged'
      : mr.state === 'closed' ? 'closed'
      : isDraft ? 'draft'
      : 'opened' as MRDashboardProps['state'],
    isDraft,
    author: mr.author,
    assignees: mr.assignees,
    labels: mr.labels ?? [],
    createdAt: mr.createdAt,

    // Branch
    sourceBranch: mr.sourceBranch,
    targetBranch: mr.targetBranch,
    isStacked: mr.isStacked ?? false,
    behindTarget: mr.divergedCommitsCount,

    // Diff
    diff: mr.diffStats
      ? {
          additions: mr.diffStats.additions,
          deletions: mr.diffStats.deletions,
          filesChanged: mr.diffStats.filesChanged
        }
      : null,

    // Pipeline
    pipeline: mr.pipeline
      ? {
          id: mr.pipeline.id,
          status: mr.pipeline.status,
          passing,
          failing,
          running,
          total: pipelineJobs.length,
          hasWarnings,
          jobs: pipelineJobs
        }
      : null,

    // Reviews
    reviews: {
      required: mr.approvalsRequired,
      given: mr.approvedBy.length,
      remaining: mr.approvalsLeft,
      isApproved: genuinelyApproved,
      approvedBy: mr.approvedBy as Reviewer[],
      reviewers: effectiveReviewers,
      totalAssigned: effectiveReviewers.length,
      haveActed,
      havePending,
      haveNotStarted
    },

    // Status
    status,
    statusDetail: mr.detailedMergeStatus ?? '',
    isReady,
    isCheckingMergeability,
    readiness,

    // Spinner states
    isMerging,
    isRebasing,
    isLoading: isMerging || isRebasing,

    // Merge button
    mergeButton: {
      visible: mr.state === 'opened' && !isDraft,
      disabled: !isReady || isMerging,
      loading: isMerging,
      label: isMerging ? 'Merging...' : 'Merge'
    },

    // Auto-merge button
    autoMergeButton: {
      visible: mr.state === 'opened' && !isDraft,
      isActive: mr.autoMergeEnabled,
      strategy: mr.autoMergeStrategy,
      setBy: mr.mergeUser,
      label: mr.autoMergeEnabled ? 'Auto-merge enabled' : 'Auto-merge',
      cancelLabel: 'Cancel auto-merge'
    },

    // Rebase button
    rebaseButton: {
      visible: needsRebase && mr.state === 'opened',
      loading: isRebasing,
      label: isRebasing ? 'Rebasing...' : 'Rebase'
    },

    // Blockers
    blockers: {
      isDraft,
      hasConflicts,
      needsRebase,
      pipelineFailing,
      pipelineRunning,
      awaitingApprovals,
      hasUnresolvedDiscussions,
      hasMergeError,
      mergeError: mr.mergeError,
      any: anyBlocker
    },

    connection
  };
}

const MERGE_STATUS_REASON: Record<string, string> = {
  ci_still_running: 'pipeline running',
  ci_must_pass: 'pipeline must pass',
  draft_status: 'draft',
  need_rebase: 'needs rebase',
  conflict: 'conflicts',
  not_approved: 'needs approval',
  requested_changes: 'changes requested',
  discussions_not_resolved: 'open threads',
  checking: 'checking',
  unchecked: 'checking',
  preparing: 'checking',
  approvals_syncing: 'checking',
};

/** Why the merge action cannot run, in a few words for a menu row, or null
    when it can. */
export function mergeBlockedReason(
  mr: Pick<MRDashboardProps, 'isDraft' | 'statusDetail' | 'mergeButton'>
): string | null {
  if (mr.isDraft) return 'draft';
  if (mr.mergeButton.loading) return 'merging';
  if (!mr.mergeButton.disabled) return null;
  return MERGE_STATUS_REASON[mr.statusDetail] ?? 'not mergeable yet';
}

/**
 * A live MR dashboard binding for a single MR.
 *
 * Returned by `createDashboard()` when `mrIid` is a number.
 * - `actions` — pre-bound mutations, available immediately
 * - `subscribe(cb)` — register a listener for real-time MR updates
 * - `dispose()` — stop the subscription and clean up
 */
export interface Dashboard {
  /** Pre-bound mutation methods for this MR. Stable reference. */
  actions: MRDashboardActions;
  /** True until the first data payload arrives from the subscription. */
  readonly isInitialLoading: boolean;
  /**
   * Register a listener for real-time MR updates.
   * The callback receives the latest `MRDashboardProps` on every change.
   */
  subscribe: (listener: (mr: MRDashboardProps) => void) => void;
  /**
   * Register a listener for connection status changes.
   * Fires when WebSocket connects/disconnects, fetch fails/recovers.
   */
  onStatusChange: (listener: (status: WatcherStatus) => void) => void;
  /** Stop the real-time subscription and clean up. */
  dispose: () => void;
}

/**
 * A live MR dashboard binding for multiple MRs.
 *
 * Returned by `createDashboard()` when `mrIid` is an array.
 * All MRs share a single WebSocket connection.
 */
export interface DashboardGroup {
  /** Get pre-bound actions for a specific MR by IID. */
  actionsFor: (iid: number) => MRDashboardActions;
  /** True until the first data payload arrives from the subscription. */
  readonly isInitialLoading: boolean;
  /**
   * Register a listener for real-time updates across all MRs.
   * The callback receives a Map of IID → MRDashboardProps on any change.
   */
  subscribe: (listener: (mrs: Map<number, MRDashboardProps>) => void) => void;
  /**
   * Update the set of tracked IIDs — React setState style.
   *
   * Accepts either a new array or an updater function that receives the
   * current IID list and returns the new list. Tears down watchers for
   * removed IIDs, spins up watchers for added IIDs, prunes stale state,
   * and re-fetches. No-ops if the set is unchanged.
   *
   * @example
   * // Overwrite entirely
   * group.updateIids([42, 43, 44]);
   *
   * // Functional update — add an IID
   * group.updateIids(prev => [...prev, 45]);
   *
   * // Functional update — remove an IID
   * group.updateIids(prev => prev.filter(id => id !== 43));
   */
  updateIids: (iidsOrUpdater: number[] | ((prev: number[]) => number[])) => void;
  /**
   * Register a listener for connection status changes.
   */
  onStatusChange: (listener: (status: WatcherStatus) => void) => void;
  /**
   * Register a listener for per-row degradation: one MR in the group did
   * not refresh cleanly on a batch fetch that otherwise succeeded for the
   * rest.
   *
   * Fires in two different situations, both worth the same signal to a
   * consumer: the MR can be missing from `subscribe`'s Map entirely (a
   * failed `fill` read drops it rather than showing wrong data), or it can
   * be present with its pipeline at a placeholder (a failed `contexts` page
   * leaves `pending` for checks nobody read, which is not the same as
   * checks that are running).
   * `subscribe`'s Map has no room to say either on its own -- a missing,
   * stale, or falsely-clean entry all look identical to one nothing ever
   * went wrong with -- which is exactly why this fires for both rather
   * than only the "missing" case.
   *
   * A listener that throws is ignored, matching
   * `FetchPullRequestsOptions.onWarning`: this reports that one row degraded,
   * so letting it fail the batch would turn one row's problem into the whole
   * group's, which is the defect the degradation signal exists to end.
   *
   * Optional (unlike `onStatusChange`, added earlier) even though the real
   * implementation always provides it: `DashboardGroup` is a published,
   * versioned interface, and a consumer with their own test double for it
   * (mocking `createDashboard`'s return value, a normal thing to do around
   * a hook) would fail to compile against a new required member on an
   * otherwise-additive change. Optional costs nothing here -- every real
   * `DashboardGroup` still has it -- and avoids that break.
   */
  onWarning?: (listener: (iid: number, warning: FetchPullRequestsWarning) => void) => void;
  /** Stop all subscriptions and clean up. */
  dispose: () => void;
}

/** Options for `createDashboard`. */
export interface CreateDashboardOptions {
  provider: GitProvider;
  projectPath: string;
  /** A single MR IID or an array of IIDs to watch. */
  mrIid?: number | number[];
  /**
   * Source branch name — alternative to `mrIid`.
   * The dashboard resolves the IID via `fetchPullRequestByBranch` and
   * re-resolves on each poll, so it picks up new MRs on the same branch.
   */
  branch?: string;
  userId: number | null;
}

// ── Overloads ─────────────────────────────────────────────────────────────────

/** Create a live dashboard for a single MR by IID. */
export function createDashboard(
  options: Omit<CreateDashboardOptions, 'mrIid' | 'branch'> & { mrIid: number }
): Dashboard;
/** Create a live dashboard for multiple MRs (shared WebSocket). */
export function createDashboard(
  options: Omit<CreateDashboardOptions, 'mrIid' | 'branch'> & { mrIid: number[] }
): DashboardGroup;
/** Create a live dashboard by source branch name. */
export function createDashboard(
  options: Omit<CreateDashboardOptions, 'mrIid' | 'branch'> & { branch: string }
): Dashboard;

/**
 * Create a live MR dashboard — pre-bound actions + real-time subscription.
 *
 * Accepts a single IID, an array of IIDs, or a branch name:
 *
 * @example
 * // Single MR by IID
 * const { actions, subscribe, dispose } = createDashboard({
 *   provider, projectPath: 'group/project', mrIid: 42, userId
 * });
 * subscribe((mr) => renderUI(mr, actions));
 *
 * @example
 * // Multiple MRs — one shared WebSocket
 * const { actionsFor, subscribe, dispose } = createDashboard({
 *   provider, projectPath: 'group/project', mrIid: [42, 43, 44], userId
 * });
 * subscribe((mrs) => {
 *   for (const [iid, mr] of mrs) renderRow(mr, actionsFor(iid));
 * });
 *
 * @example
 * // By branch — resolves IID automatically
 * const { actions, subscribe, dispose } = createDashboard({
 *   provider, projectPath: 'group/project', branch: 'feat/my-feature', userId
 * });
 */
export function createDashboard(
  options: CreateDashboardOptions
): Dashboard | DashboardGroup {
  const { provider, projectPath, mrIid, branch, userId } = options;

  if (branch) {
    return createBranchDashboard(provider, projectPath, branch, userId);
  }

  if (Array.isArray(mrIid)) {
    return createDashboardGroup(provider, projectPath, mrIid, userId);
  }
  return createSingleDashboard(provider, projectPath, mrIid!, userId);
}

// ── Single MR ─────────────────────────────────────────────────────────────────

function buildActions(
  provider: GitProvider,
  projectPath: string,
  iid: number
): MRDashboardActions {
  return {
    merge: (input?: MergePullRequestInput) =>
      provider.mergePullRequest(projectPath, iid, input),
    rebase: () => provider.rebasePullRequest(projectPath, iid),
    approve: () => provider.approvePullRequest(projectPath, iid),
    unapprove: () => provider.unapprovePullRequest(projectPath, iid),
    setAutoMerge: () => provider.setAutoMerge(projectPath, iid),
    cancelAutoMerge: () => provider.cancelAutoMerge(projectPath, iid),
    retryPipeline: (pipelineId: number) =>
      provider.retryPipeline(projectPath, pipelineId),
    retryJob: (jobId: number) =>
      provider.retryJob(projectPath, jobId),
    fetchJobTrace: (jobId: number) =>
      provider.fetchJobTrace(projectPath, jobId),
    fetchDownstreamPipeline: (jobId: number) =>
      provider.fetchDownstreamPipeline(projectPath, jobId),
    fetchJobDetail: (jobId: number, pipelineId?: number) =>
      provider.fetchJobDetail(projectPath, jobId, pipelineId),
    requestReReview: (usernames?: string[]) =>
      provider.requestReReview(projectPath, iid, usernames),
    toggleDraft: (draft: boolean) =>
      provider.updatePullRequest(projectPath, iid, { draft }),
    can: provider.capabilities
  };
}

function createSingleDashboard(
  provider: GitProvider,
  projectPath: string,
  mrIid: number,
  userId: number | null
): Dashboard {
  const actions = buildActions(provider, projectPath, mrIid);
  let disposeWatcher: (() => void) | null = null;
  let statusListener: ((status: WatcherStatus) => void) | null = null;
  let connectionState: MRDashboardProps['connection'] = 'connecting';
  let _isInitialLoading = true;

  return {
    actions,
    get isInitialLoading() { return _isInitialLoading; },
    subscribe(listener: (mr: MRDashboardProps) => void) {
      disposeWatcher = provider.watchMR(
        projectPath,
        mrIid,
        userId,
        (pr: PullRequest) => {
          _isInitialLoading = false;
          listener(getMRDashboardProps(pr, connectionState));
        },
        {
          onStatusChange: (s) => {
            connectionState = s.connection;
            statusListener?.(s);
          }
        }
      );
    },
    onStatusChange(listener: (status: WatcherStatus) => void) {
      statusListener = listener;
    },
    dispose() {
      disposeWatcher?.();
      disposeWatcher = null;
      statusListener = null;
    }
  };
}

// ── Branch-based single MR ────────────────────────────────────────────────────

function createBranchDashboard(
  provider: GitProvider,
  projectPath: string,
  branch: string,
  userId: number | null
): Dashboard {
  let resolvedIid: number | null = null;
  let actions: MRDashboardActions | null = null;
  let disposeWatcher: (() => void) | null = null;
  let statusListener: ((status: WatcherStatus) => void) | null = null;
  let connectionState: MRDashboardProps['connection'] = 'connecting';
  let _isInitialLoading = true;

  // Lazy-build actions once we know the IID
  const getActions = (): MRDashboardActions => {
    if (!actions) {
      throw new Error(`Dashboard for branch '${branch}' has not resolved an MR yet`);
    }
    return actions;
  };

  return {
    get actions() { return getActions(); },
    get isInitialLoading() { return _isInitialLoading; },
    subscribe(listener: (mr: MRDashboardProps) => void) {
      disposeWatcher = createRealtimeWatcher<PullRequest>({
        fetch: async () => {
          let readWarning: FetchPullRequestsWarning | undefined;
          // Thrown after the read returns: the provider swallows a throw from inside onWarning.
          const pr = await provider.fetchPullRequestByBranch(projectPath, branch, 'all', {
            onWarning: (w) => {
              if (w.kind === 'request-failed' && (w.source === 'list' || w.source === 'fill')) readWarning = w;
            }
          });
          if (readWarning) throw new Error(readWarning.message);
          if (pr && pr.iid !== resolvedIid) {
            resolvedIid = pr.iid;
            actions = buildActions(provider, projectPath, pr.iid);
          }
          return pr;
        },
        subscribe: provider.subscribePullRequestEvents
          ? ({ onConnected }) => {
              // No ActionCable for branch-based: IID not known upfront.
              onConnected();
              return () => {};
            }
          : undefined,
        onUpdate: (pr) => {
          _isInitialLoading = false;
          listener(getMRDashboardProps(pr, connectionState));
        },
        onStatusChange: (s) => {
          connectionState = s.connection;
          statusListener?.(s);
        },
        options: {
          logContext: `dashboard-branch:${projectPath}:${branch}`
        }
      });
    },
    onStatusChange(listener: (status: WatcherStatus) => void) {
      statusListener = listener;
    },
    dispose() {
      disposeWatcher?.();
      disposeWatcher = null;
      statusListener = null;
    }
  };
}

// ── Multi-MR ──────────────────────────────────────────────────────────────────

/**
 * One batched `fetchPullRequests({ iids })` call, split into what came back
 * and which requested IIDs `onWarning` named, with why.
 *
 * Exported (rather than kept as a closure inside `createDashboardGroup`) so
 * the degradation split can be tested directly against a fake provider,
 * without driving `createRealtimeWatcher`'s timers to reach it.
 *
 * `degraded` is keyed by every iid a warning named, present in `prs` or
 * not -- it is not, despite an earlier version of this function assuming
 * so, the same set as "missing from `prs`". A `fill` failure drops the PR
 * entirely (missing from `prs`, present in `degraded`); a `contexts`
 * failure keeps the PR (present in `prs` with a placeholder pipeline, ALSO
 * present in `degraded`). Skipping the lookup whenever `prs.has(iid)` --
 * the earlier version's mistake -- made every warning about a kept PR
 * unreachable: `DashboardGroup.onWarning` never fired for one, because the
 * PR it is about is never missing.
 * Both are "this row is not what it looks like," which is what a consumer
 * needs to know regardless of whether the row is absent or just incomplete.
 */
export async function fetchDashboardBatch(
  provider: GitProvider,
  projectPath: string,
  iids: number[]
): Promise<{
  prs: Map<number, PullRequest>;
  degraded: Map<number, FetchPullRequestsWarning>;
}> {
  const warnings: FetchPullRequestsWarning[] = [];
  const fetched = await provider.fetchPullRequests({
    iids,
    projectPath,
    state: ['opened', 'merged', 'closed'],
    onWarning: w => warnings.push(w)
  });

  const prs = new Map<number, PullRequest>();
  for (const pr of fetched) prs.set(pr.iid, pr);

  const warningByTarget = new Map(warnings.map(w => [w.target, w]));
  const degraded = new Map<number, FetchPullRequestsWarning>();
  for (const iid of iids) {
    // `warningTarget` -- the same function every producer in GitHubProvider
    // builds `target` with -- not a hand-rolled template string here. A
    // `checks` warning once used `owner/repo@sha` while this lookup used
    // `owner/repo#iid`; both were "obviously correct" read on their own,
    // and neither side's own tests caught that they had quietly stopped
    // agreeing. Reading the join key from one function removes that as a
    // way for a future source to repeat it.
    const warning = warningByTarget.get(warningTarget(projectPath, iid));
    if (warning) degraded.set(iid, warning);
  }

  return { prs, degraded };
}

/**
 * GitLab reads a group one request per iid and gitlab.com allows a Free-plan
 * user 100 requests a minute, so a GitLab group's polls and push refreshes
 * together send at most this many in any 60 s window, whatever its size.
 */
export const GITLAB_GROUP_REQUESTS_PER_MINUTE = 20;

/**
 * Held back from polls while the push cable is up, so an MR a push event
 * names is read at once instead of waiting for the window to free.
 */
export const GITLAB_GROUP_PUSH_RESERVE = 5;

const GROUP_BUDGET_WINDOW_MS = 60_000;

/** Per-iid reads a GitLab group keeps in flight, as `fetchPullRequests({ iids })` does. */
const GROUP_READS_IN_FLIGHT = 4;

async function settleInFlight<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      try {
        results[i] = { status: 'fulfilled', value: await fn(items[i]!) };
      } catch (reason) {
        results[i] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** One group fetch: the PRs that came back, and every iid it asked for. */
interface GroupFetch {
  prs: Map<number, PullRequest>;
  iids: number[];
}

function createDashboardGroup(
  provider: GitProvider,
  projectPath: string,
  initialIids: number[],
  userId: number | null
): DashboardGroup {
  // Mutable state — updated by updateIids
  let currentIids = [...new Set(initialIids)];

  // Pre-build actions for each MR — lazily extended by updateIids
  const actionsMap = new Map<number, MRDashboardActions>();
  for (const iid of currentIids) {
    actionsMap.set(iid, buildActions(provider, projectPath, iid));
  }

  // Live state map — updated as the watcher fires
  const state = new Map<number, MRDashboardProps>();
  let listener: ((mrs: Map<number, MRDashboardProps>) => void) | null = null;
  let disposeWatcher: (() => void) | null = null;
  let statusListener: ((status: WatcherStatus) => void) | null = null;
  let warningListener:
    | ((iid: number, warning: FetchPullRequestsWarning) => void)
    | null = null;
  let connectionState: MRDashboardProps['connection'] = 'connecting';
  let _isInitialLoading = true;

  const budgeted = provider.providerName === 'gitlab';
  const hasPush = provider.subscribePullRequestEvents !== undefined;
  /**
   * Requests per batch, stamped when the batch settles: a batch in flight
   * counts in every window, since its requests leave over its whole run.
   */
  const batches: Array<{ settledAt: number; requests: number }> = [];
  const refreshedAt = new Map<number, number>();
  const pushed = new Set<number>();
  let cableDown = false;
  let watcherGeneration = 0;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let refetch: (() => void) | null = null;
  const knownPrs = new Map<number, PullRequest>();

  const clearDrain = () => {
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = null;
  };

  /** Refetch once the oldest settled batch leaves the window, so a push-named iid is not left for the next poll. */
  const scheduleDrain = (now: number) => {
    if (drainTimer || pushed.size === 0) return;
    const settled = batches.filter(b => b.settledAt !== Infinity).map(b => b.settledAt);
    if (settled.length === 0) return;
    const delay = Math.min(...settled) + GROUP_BUDGET_WINDOW_MS - now + 1;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      refetch?.();
    }, Math.max(0, delay));
  };

  /** Consecutive failed reads per iid. */
  const failures = new Map<number, number>();

  /**
   * A first failure leaves the iid unread, so it goes first next time; from
   * the second in a row it counts as read, so an iid that keeps failing
   * rotates with the rest instead of taking a slot every fetch.
   */
  const noteFailure = (iid: number) => {
    const count = (failures.get(iid) ?? 0) + 1;
    failures.set(iid, count);
    if (count >= 2) refreshedAt.set(iid, Date.now());
  };

  const byOldestRead = (a: number, b: number) => (refreshedAt.get(a) ?? 0) - (refreshedAt.get(b) ?? 0);

  /**
   * The iids this fetch reads: all of them, or on GitLab what the budget
   * allows. Push-named iids go first, oldest read first, but the rest get
   * half the room whenever their oldest has waited longer, so a push storm
   * cannot starve them and they cannot starve a push.
   */
  const pickIids = (): { iids: number[]; named: number[]; batch: { settledAt: number; requests: number } | null } => {
    if (!budgeted) return { iids: currentIids, named: [], batch: null };
    const now = Date.now();
    for (let i = batches.length - 1; i >= 0; i--) {
      if (batches[i]!.settledAt <= now - GROUP_BUDGET_WINDOW_MS) batches.splice(i, 1);
    }
    const room = GITLAB_GROUP_REQUESTS_PER_MINUTE - batches.reduce((n, b) => n + b.requests, 0);
    const waiting = currentIids.filter(iid => !pushed.has(iid)).sort(byOldestRead);
    const allNamed = currentIids.filter(iid => pushed.has(iid)).sort(byOldestRead);
    // The rest are owed half the room when their oldest has waited longer than the oldest named.
    const restOwed = waiting.length > 0 && allNamed.length > 0 && byOldestRead(waiting[0]!, allNamed[0]!) <= 0;
    const restShare = restOwed ? Math.min(Math.ceil(room / 2), waiting.length) : 0;
    const named = allNamed.slice(0, Math.max(0, room - restShare));
    const reserve = hasPush && !cableDown ? GITLAB_GROUP_PUSH_RESERVE : 0;
    const restSlots = Math.max(0, room - named.length - reserve, Math.min(restShare, room - named.length));
    const iids = [...named, ...waiting.slice(0, restSlots)];
    for (const iid of named) pushed.delete(iid);
    scheduleDrain(now);
    if (iids.length === 0) return { iids, named, batch: null };
    const batch = { settledAt: Infinity, requests: iids.length };
    batches.push(batch);
    return { iids, named, batch };
  };

  /**
   * Batched fetch through fetchPullRequests' iids option (one GitHub call;
   * on GitLab, one call per iid). Includes all states so merged/closed MRs
   * are visible.
   *
   * No try/catch here: `createRealtimeWatcher.runFetch` already wraps this
   * call and turns a rejection into `lastError`/`consecutiveErrors` on
   * `onStatusChange`, which is a real signal a consumer can act on. Catching
   * to `null` here instead -- the previous behavior -- discarded that
   * signal: one PR's failed reviews fetch used to reject the whole batch
   * (`fetchPullRequests` had nowhere else to put that failure), and this
   * function turned that single-row problem into "nothing updated, and
   * nothing said why." `fetchPullRequests` now excludes just the PR it
   * could not verify instead of rejecting for it, so the row-level case no
   * longer reaches here as an exception at all; `fetchDashboardBatch`
   * reports it (and a `contexts` failure, which keeps the PR present
   * rather than excluding it) through `degraded`, forwarded to
   * `warningListener` below.
   */
  const batchFetch = async (): Promise<GroupFetch | null> => {
    const generation = watcherGeneration;
    const { iids, named, batch } = pickIids();
    if (iids.length === 0) return null;
    let prs = new Map<number, PullRequest>();
    let degraded = new Map<number, FetchPullRequestsWarning>();
    let read = iids;
    try {
      if (budgeted) {
        ({ prs, degraded, read } = await readEachIid(iids));
      } else {
        ({ prs, degraded } = await fetchDashboardBatch(provider, projectPath, iids));
      }
    } catch (err) {
      for (const iid of named) pushed.add(iid);
      for (const iid of iids) noteFailure(iid);
      throw err;
    } finally {
      if (batch) batch.settledAt = Date.now();
    }
    for (const iid of iids) {
      if (read.includes(iid)) {
        failures.delete(iid);
      } else {
        if (named.includes(iid)) pushed.add(iid);
        noteFailure(iid);
      }
    }
    // A restart or dispose drops this result unread, so its push marks stand.
    if (generation !== watcherGeneration) for (const iid of named) pushed.add(iid);
    for (const [iid, warning] of degraded) {
      if (!warningListener) break;
      try {
        warningListener(iid, warning);
      } catch {
        // A broken observer must never fail a fetch: `runFetch` would record
        // the rejection as a total failure and deliver no rows at all, which
        // is the one-row-sinks-the-batch outcome this signal exists to report
        // rather than cause.
      }
    }
    return { prs, iids: read };
  };

  /**
   * GitLab reads one request per iid either way, so each iid gets its own
   * call: one that keeps failing then cannot sink the others in its batch.
   * Only a fetch in which every read fails rejects.
   */
  const readEachIid = async (iids: number[]) => {
    const settled = await settleInFlight(iids, GROUP_READS_IN_FLIGHT, (iid) =>
      fetchDashboardBatch(provider, projectPath, [iid])
    );
    const prs = new Map<number, PullRequest>();
    const degraded = new Map<number, FetchPullRequestsWarning>();
    const read: number[] = [];
    let firstError: unknown = null;
    settled.forEach((outcome, i) => {
      const iid = iids[i]!;
      if (outcome.status === 'fulfilled') {
        read.push(iid);
        for (const [k, v] of outcome.value.prs) prs.set(k, v);
        for (const [k, v] of outcome.value.degraded) degraded.set(k, v);
        return;
      }
      firstError ??= outcome.reason;
      const message = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      degraded.set(iid, {
        kind: 'request-failed',
        source: 'detail',
        message: `reading !${iid} failed: ${message}`,
        target: warningTarget(projectPath, iid),
      });
    });
    if (read.length === 0) throw firstError;
    return { prs, degraded, read };
  };

  /** Start (or restart) the watcher for the current IID set. */
  const startWatcher = () => {
    // Tear down existing watcher
    disposeWatcher?.();
    disposeWatcher = null;
    watcherGeneration++;
    clearDrain();
    refetch = null;

    if (!listener || currentIids.length === 0) return;

    // The watcher subscribes after its init fetch, from that fetch's PRs. A
    // later fetch that returns MRs no subscription covers adds a subscription
    // for just those: providers key channels by MR, so re-subscribing a
    // covered MR and disposing the old subscription would unsubscribe it.
    // Only the first subscription reports connection changes; the added ones
    // ride the same cable and forward events only.
    let push: {
      callbacks: WatcherSubscribeCallbacks;
      subscribed: Set<number>;
      disposers: (() => void)[];
    } | null = null;

    const attachPush = (prs: PullRequest[], first: boolean) => {
      const p = push!;
      const onEvent = (iid?: number) => {
        if (iid !== undefined) pushed.add(iid);
        p.callbacks.onEvent();
      };
      const callbacks = first
        ? {
            onEvent,
            onConnected: () => {
              cableDown = false;
              p.callbacks.onConnected();
            },
            onDisconnected: () => {
              cableDown = true;
              p.callbacks.onDisconnected();
            },
          }
        : { onEvent, onConnected: () => {}, onDisconnected: () => {} };
      p.disposers.push(provider.subscribePullRequestEvents!(projectPath, prs, callbacks));
      for (const pr of prs) p.subscribed.add(pr.iid);
    };

    disposeWatcher = createRealtimeWatcher<GroupFetch>({
      fetch: batchFetch,

      subscribe: provider.subscribePullRequestEvents
        ? (callbacks) => {
            push = { callbacks, subscribed: new Set(), disposers: [] };
            refetch = () => callbacks.onEvent();
            attachPush(currentIids.flatMap(iid => knownPrs.get(iid) ?? []), true);
            return () => {
              for (const dispose of push?.disposers ?? []) dispose();
              push = null;
            };
          }
        : undefined,

      onUpdate: ({ prs: freshMap, iids }) => {
        _isInitialLoading = false;
        const now = Date.now();
        for (const iid of iids) refreshedAt.set(iid, now);
        for (const [iid, pr] of freshMap) knownPrs.set(iid, pr);
        const fetchedPrs = [...freshMap.values()];
        const uncovered = push ? fetchedPrs.filter(pr => !push!.subscribed.has(pr.iid)) : [];
        if (uncovered.length > 0) attachPush(uncovered, false);
        for (const [iid, pr] of freshMap) {
          state.set(iid, getMRDashboardProps(pr, connectionState));
        }
        listener?.(state);
      },

      onStatusChange: (s) => {
        connectionState = s.connection;
        statusListener?.(s);
      },

      options: {
        logContext: `dashboard-group:${projectPath}`
      }
    });
  };

  return {
    actionsFor(iid: number) {
      // Lazily build actions for IIDs that were added after initial creation
      let a = actionsMap.get(iid);
      if (!a) {
        if (!currentIids.includes(iid)) {
          throw new Error(`No dashboard for MR !${iid}`);
        }
        a = buildActions(provider, projectPath, iid);
        actionsMap.set(iid, a);
      }
      return a;
    },

    get isInitialLoading() { return _isInitialLoading; },

    subscribe(cb: (mrs: Map<number, MRDashboardProps>) => void) {
      listener = cb;
      startWatcher();
    },

    updateIids(iidsOrUpdater: number[] | ((prev: number[]) => number[])) {
      const newIids = typeof iidsOrUpdater === 'function'
        ? iidsOrUpdater(currentIids)
        : iidsOrUpdater;

      // Dedupe and sort for stable comparison
      const dedupedNew = [...new Set(newIids)];
      const dedupedOld = [...new Set(currentIids)];
      if (
        dedupedNew.length === dedupedOld.length &&
        dedupedNew.sort().every((id, i) => id === dedupedOld.sort()[i])
      ) {
        return; // No change — skip restart
      }

      // Prune stale state entries for removed IIDs
      const newSet = new Set(dedupedNew);
      for (const iid of state.keys()) {
        if (!newSet.has(iid)) state.delete(iid);
      }
      for (const iid of [...refreshedAt.keys(), ...pushed, ...knownPrs.keys(), ...failures.keys()]) {
        if (newSet.has(iid)) continue;
        refreshedAt.delete(iid);
        pushed.delete(iid);
        knownPrs.delete(iid);
        failures.delete(iid);
      }

      // Build actions for any new IIDs
      for (const iid of dedupedNew) {
        if (!actionsMap.has(iid)) {
          actionsMap.set(iid, buildActions(provider, projectPath, iid));
        }
      }

      currentIids = dedupedNew;

      // Restart the watcher if we have a subscriber
      if (listener) {
        startWatcher();
      }
    },

    onStatusChange(listener: (status: WatcherStatus) => void) {
      statusListener = listener;
    },

    onWarning(listener: (iid: number, warning: FetchPullRequestsWarning) => void) {
      warningListener = listener;
    },

    dispose() {
      disposeWatcher?.();
      disposeWatcher = null;
      watcherGeneration++;
      clearDrain();
      refetch = null;
      listener = null;
      statusListener = null;
      warningListener = null;
    }
  };
}
