# @mattstack/glance

## 0.34.0

### Minor Changes

- `PullRequest.labels?: string[]` carries label names, and
  `MRDashboardProps.labels` is always a list (`[]` when the read carried
  none). Both GitHub reads and GitLab's by-author, project, single-MR and
  by-branch reads fill it. GitLab's currentUser dashboard reads leave it
  absent: they sit at 247 of gitlab.com's complexity cap of 250.
- GitLab's by-author read pages by 75 and follows the cursor, instead of
  one page of 100, so an author's MRs past the first page are no longer
  dropped. With labels it scores 233.

## 0.33.4

### Patch Changes

- `requestReReview` takes an optional fourth argument,
  `{ renew?, onWarning? }`. On GitHub, `renew: true` reads the PR's pending
  requests, removes the ones among the given reviewers, then requests
  again: a live test showed a repeat request for a still-pending reviewer
  records no `review_requested` event and notifies no one, while remove then
  request does both. A failed read or remove never blocks the request and
  is reported through `onWarning`. Renew applies only to the names given:
  without `reviewerUsernames` it removes nothing. A request that fails
  after the remove landed leaves those reviewers with no pending request.
  Without `renew` the call is a plain request, as before. GitLab ignores
  both options.

## 0.33.3

### Patch Changes

- `GitHubProvider.createFileComment(projectPath, mrIid, body)` posts a
  file-level review thread on the PR's first changed file (REST
  `subject_type: 'file'`, at the head commit), so a caller gets a resolvable
  thread with no line anchor. It reads the head sha and one page of files,
  then posts once through `forgeWrite`, and returns
  `{discussionId: 'gh-review-thread-<id>', noteId, path}`, the ids
  `fetchMRDiscussions` already serves for that thread. A PR with no changed
  files gets null and nothing is posted. GitHub only; GitLab is unchanged.

## 0.33.2

### Patch Changes

- GitLab `fetchPullRequests({ iids })` works on gitlab.com again
  (GLANCE-57). gitlab.com scored the dashboard fragment inside a
  `mergeRequests(iids:)` connection at 739, over its cap of 250, so every
  by-iid read failed. It now sends one single-MR query (the one
  `fetchSingleMR` sends) per distinct iid, at most 4 in flight, and returns the same
  results, newest first as before. A read of N iids is now N GitLab requests
  instead of one; an empty `iids` list sends nothing.
- A GitLab dashboard group (`createDashboard({ mrIid: [...] })`) sends at
  most 20 GitLab requests in any 60 s window, however many MRs it watches
  (`GITLAB_GROUP_REQUESTS_PER_MINUTE`, exported). Each fetch reads the MRs a
  push event named first, then the ones read longest ago, and gives the rest
  half the room when they have waited longer, so a push storm cannot starve
  them. A batch counts until it settles. Each MR is read with its own
  request, so one that fails reaches `onWarning` (`request-failed`) while the
  rest arrive, and one that keeps failing takes its turn instead of blocking
  the others.
  While the push cable is up or connecting, polls leave 5 of the 20 for push
  (`GITLAB_GROUP_PUSH_RESERVE`); a push that finds the window full is read
  as soon as it frees. Worst-case staleness for N MRs is
  `ceil(N / 20) x 71 s` with the cable down and `ceil(N / 15) x 93 s` with
  it up (142 s and 186 s for 30 MRs). Groups that fit the budget (3 MRs with
  the cable down, 5 with it up) read every MR on every poll as before, and
  GitHub groups are unchanged.
  `WatcherSubscribeCallbacks.onEvent` takes an optional iid, which GitLab's
  `subscribePullRequestEvents` now passes.
- GitHub `Pipeline.id` can still move for a head commit, each time a lower
  run's checks appear after a higher run's (GLANCE-59). That is accepted:
  keeping the first id seen would need state per commit across reads, which
  a provider does not hold. A consumer that must not act again should compare
  `Pipeline.sha` too. The README's "GitHub `Pipeline.id`" section has the
  detail.
- `fetchSameOrigin` and `mayFollowRedirect` are exported from the package
  entry, so callers outside glance that send a token follow redirects under
  glance's one rule. No behaviour change inside glance.
- The live conformance harness records an outcome for `enqueuePullRequest`
  and `fetchMergeQueueStatus` on both forges (GLANCE-58).

## 0.33.1

### Patch Changes

- GitLab requests no longer carry the token to another origin on a redirect
  (GLANCE-53). fetch keeps the `PRIVATE-TOKEN` header on a cross-origin
  redirect, so gitbeaker, `restRequest`, the REST reads, GraphQL,
  `NoteMutator` and `MRDetailFetcher` now follow a redirect only within the
  host's origin, or from `http://` to `https://` on the same host with both
  on their default ports, and throw
  the new `CrossOriginRedirectError` (exported; it names both origins, never
  the token) otherwise, without a retry. A same-origin redirect is followed
  as before. A `baseURL` on a host name that redirects to another name now
  fails: point it at the name GitLab answers on. `restRequest` with
  `io.redirect: 'manual'` is unchanged. GitHub was already safe and is
  unchanged: fetch drops Octokit's `Authorization` header on such a redirect.
- A GitLab avatar URL carries `private_token` only when it is on the GitLab
  host's own origin. It was appended to every avatar URL, so a user with no
  upload got a gravatar URL that sent the token to gravatar.com when rendered.
  Uploads on the host, relative paths included, still get it.

## 0.33.0

### Minor Changes

- GitHub parity reads (GLANCE-54), each optional on `GitProvider` and behind
  an optional capability flag:
  - `fetchApprovalRules` (`canFetchApprovalRules`): codeowner rules from
    GitHub's own evaluation (codeowner review requests and opinionated
    reviews on a team's behalf). Sections are `@owner` lowercased. An entry
    GitHub would not let glance read carries the new
    `MRApprovalRules.unknownReason` and empty `rules`; it means "not read",
    never "no rules". 50 pull requests per GraphQL request.
  - `fetchCodeownerSections` (`canFetchCodeownerSections`): the owners in the
    first CODEOWNERS of `.github/`, the root and `docs/`, lowercased; email
    owners are dropped.
  - `fetchDivergedCounts` and `fetchDivergedCount` (`canFetchDivergedCount`):
    how many commits a pull request is behind its base, 25 per GraphQL
    request. A map entry per pull request read, null when there is no
    comparison, no entry when that pull request's read failed.
  - `fetchMergeRequestIndex` on GitHub (`canFetchMergeRequestIndex` is now
    true): a REST closed or open listing mapped to index rows, 100 rows a
    page, throwing after 100 full pages. `projectPaths` only; `groupPath`
    throws on GitHub.
- GitLab reports `canFetchApprovalRules`, `canFetchCodeownerSections` and
  `canFetchDivergedCount` as true; its behaviour does not change.
- A GitHub `Pipeline.id` is now `github:run:<n>` for the lowest Actions run id
  on the head commit, whatever each run's status, so it stays the same as that
  commit's runs fail one after another and changes on a new push. It can move
  once when a lower run's checks appear late. A red pull request's id can name
  a green run. When a consumer upgrades, every GitHub pull request red at that
  moment reports a new id once.
- GitHub `retryPipeline(projectPath, n)` reruns every failed or cancelled run
  on run `n`'s head commit, not only run `n`: two reads, then one
  `rerun-failed-jobs` request per such run. It tries every run, then throws
  once naming the runs that reran and the runs GitHub refused, and throws when
  none failed. The token needs read access to Actions runs.
- A GitHub request whose `signal` has aborted is never retried.

## 0.32.0

### Minor Changes

- GitLab waits out a 429 instead of failing. Every GitLab request (gitbeaker,
  `restRequest`, the REST reads, GraphQL, `NoteMutator`, `MRDetailFetcher`)
  waits for the reset GitLab names (`retry-after`, else `ratelimit-reset`)
  plus 0.5 s, then sends again. A read gives up once its total wait would
  pass 30 s, the same as GitHub, and a write past 65 s (one full GitLab
  window), and then throws `RateLimitedError` (`kind: 'secondary'`) with `retryAfterMs` and
  `resetAt`. A 429 is never applied, so a write retried after one is not sent
  twice. `GITLAB_READ_RATE_LIMIT_DEADLINE_S` and
  `GITLAB_WRITE_RATE_LIMIT_DEADLINE_S` are exported, so a caller that times
  out a write can wait longer than glance does: one that gives up first and
  retries posts the write twice.
- GitLab `restRequest` throws `RateLimitedError` for a 429 past its deadline;
  every other non-2xx still resolves.
- gitbeaker calls no longer resend a write on a 502, which may already have
  landed; reads still retry a 502. glance now depends on
  `@gitbeaker/requester-utils` (already installed by `@gitbeaker/rest`) to
  give gitbeaker its own request handler.
- `restRequest(..., { retry: true })` on GitLab retries a timeout or a 5xx
  only for a GET or HEAD.
- A GitLab review submit whose publish is still rate limited past the
  deadline reports that nothing was posted.
- A GitHub create whose reviewer GitHub accepts but leaves out of
  `requested_reviewers` (an unknown login) throws `PartialCreateError` with a
  failed `reviewers` step, instead of resolving as if the reviewer was added.
- GitLab `fetchSingleMR` logs a warning when its REST read fails: that read is
  the only one that makes GitLab recheck mergeability, so without it
  `detailedMergeStatus` can stay `unchecked`.

## 0.31.0

### Minor Changes

- Breaking for an outside exhaustive switch: `'polling'` is a new member of
  `WatcherStatus['connection']` and `MRDashboardProps['connection']`.
  GitHub dashboards report it; GitLab is unchanged.
- GitHub `watchMR` polls, every 60 s by default (`pollIntervalMs` overrides).
  It costs about 60 GraphQL requests plus up to 6 REST requests per hour per
  watched pull request, because the rules read is cached for 10 minutes.
  Poll-only retries never come sooner than the interval and wait out a rate
  limit. glance-react's `ConnectionStatusBadge` shows `polling` and hides it by
  default, like `connected`.
- GitHub rebase through the provider (`canRebase` is true).
- GitHub `merge` and `setAutoMerge` pick an allowed merge method: the
  caller's, then `squash: true`, then the viewer's default (the method they
  last used in the repository, else the repository default), then the first
  allowed one. `squash: false` now picks an allowed method that is not a
  squash, possibly rebase, and is refused on a squash-only repository; before,
  GitHub always made a merge commit.
- GitHub `merge` enters the merge queue when the base branch uses one and
  resolves with `queued` (the pull request state is still `opened`).
  `MergePullRequestResult.queued` is the new optional field.
- A GitHub merge that landed but whose read-back failed still removes the
  source branch and reports `sourceBranchNotDeleted`; the read-back failure is
  the new `MergeReadBackFailedError`. The merge-context and rebase reads retry
  a 5xx.
- `PullRequest.sourceProjectPath` and the capability `canReportSourceProject`
  tell a caller which repository a pull request's source branch lives in. It
  is null when the head repository was deleted and undefined when the token
  cannot see it (a private fork); such a pull request still reads and merges.
- GitHub by-branch reads report a failed or capped read: `ByBranchReadOptions`
  carries `onWarning`, `FetchPullRequestsWarning.branch` names the branch, and
  `canReportIncompleteBranchReads` says the provider does so.
- A GitHub create whose pull request exists but whose reviewers, assignees or
  labels step failed throws `PartialCreateError` with `failedSteps` (each a
  `FailedCreateStep`, its `step` a `CreateFollowUpStep`) and the read-back
  `pullRequest`, or null when that failed too.
- GitHub `restRequest` streams its body, so a caller can stop reading early.
- Consumers: the rt daemon still needs four follow-ups. `mr:create` reads
  `failedSteps` (`lib/daemon/handlers/mr.ts`). `mr:action` passes `queued` and
  reads `sourceBranchNotDeleted` (`mr.ts`, `packages/rt-client/src/commands.ts`,
  and `lib/mcp/github-merge.ts`, which also drops it). `liveByBranchOnGitHub`
  can use `onWarning`. `mr_resolve_branch` and `mr_create` `ifExists` should
  compare `sourceProjectPath`.

## 0.30.0

### Minor Changes

- Breaking for an outside `GitProvider` implementation or a full mock:
  `createComment`, `createInlineComment`, `replyToDiscussion`,
  `updateComment`, `deleteComment` and `submitReview` are new required
  members, and `canReplyToGeneralComments`, `canRequestChanges` and
  `canFetchPullRequestDiffs` are new required `ProviderCapabilities` fields.
  Code that only calls the providers is unaffected.
- Comment writes on both providers: `createComment` (a resolvable thread on
  GitLab, or a plain note with `resolvable: false`; a pull request comment on
  GitHub), `createInlineComment` (a `CommentAnchor` of `path` plus `line`,
  `oldLine` or both), `replyToDiscussion`, `updateComment` and `deleteComment`.
  Edits and deletes take a `NoteRef`; on GitHub its `kind` (`general`, `diff`
  or `review`) names the endpoint, and with no kind the diff comment is tried
  first, then the pull request comment, and a comment that belongs to another
  pull request is refused before any write. GitHub cannot delete a review.
- `submitReview` posts a whole review on both providers: a summary, diff
  comments, replies and resolves, with outcome `comment`, `approve` or
  `request_changes`. GitLab publishes pending comments once, at most 100
  comments and replies together, and deletes what it created when a step
  fails before the publish. GitHub sends one review POST, then the replies and
  resolves; every reply must name a `gh-review-thread-<id>`, and
  `replyToDiscussion` refuses a pull request comment or a review summary
  before any request. An approve GitHub
  refuses on the caller's own pull request posts as a comment with
  `approved: false` and `approveError`. A reply that fails is listed in
  `replyErrors` and its resolve is skipped. Either provider returns
  `pending-drafts` when the caller already has a pending review, and
  `bad-anchors` when the forge refuses a comment's anchor, with nothing posted.
- `fetchPullRequestDiffs` (GitHub only, optional on `GitProvider`) reads one
  page of up to 100 per-file diffs; a file with no inline patch comes back
  with an empty `diff` and `tooLarge: true`. New capability flags
  `canReplyToGeneralComments` (false on GitHub, where pull request comments
  are not threads), `canRequestChanges` and `canFetchPullRequestDiffs`.
- New exports: `EmptyDiscussionError`, `WriteOutcomeUnknownError` and the
  types `CommentAnchor`, `NoteKind`, `NoteRef`, `NoteWriteResult`,
  `InlineCommentResult`, `ReviewComment`, `ReviewReply`, `ReviewSubmission`,
  `ReviewSubmitResult` and `PullRequestFileDiff`.
- The GitHub comment writes (`createComment`, `createInlineComment`,
  `replyToDiscussion`, `updateComment`, `deleteComment`) and the review POST in
  `submitReview` go out once, with no retry, under an abort signal: 15 s for a
  comment write and 60 s for the review POST, set by the new `GitHubProvider`
  options `writeTimeoutMs` and `reviewTimeoutMs`; `createInlineComment`'s
  head commit read shares the write's bound and is not retried. On a comment
  write, a timeout, a lost answer or a 5xx (GitHub can apply a write and
  still answer 5xx) throws `WriteOutcomeUnknownError`, whose message says
  GitHub may still have applied the write and to check the pull request
  before retrying; a 4xx still throws `ForgeHttpError`. `submitReview`
  instead throws a plain `Error` whose message starts `publish failed and its
  outcome is unknown` and whose `cause` is the `WriteOutcomeUnknownError`.
- `NoteMutator` accepts a project path string as well as a numeric id, and
  `GitLabProvider.fetchReviewerStates` reads reviewer states.
- GitHub `fetchMRDiscussions` accepts `github:<owner>/<repo>` as the
  repository id and then makes no `/repositories` call; the numeric
  `github:<id>` form still works at the cost of that call. The read now also
  pages the `/reviews` list on every call, and the `/files` list when the pull
  request has review comments.
- `NoteAuthor.bot` is set on GitHub notes (true for a bot account, false
  otherwise) and absent on GitLab. A note by a deleted GitHub user now reads as
  the `ghost` author instead of throwing.
- Behavior change: GitHub `fetchMRDiscussions` now returns each submitted
  review's summary as its own discussion, `gh-review-<id>`, with the review as
  the single note. A review with an empty body and a pending review are left
  out.
- Behavior change: a GitHub comment on the old side of the diff (`LEFT`) now
  reports its line as `oldLine` with `newLine` null; it used to put it in
  `newLine`.
- Behavior change: a GitHub comment on the new side (`RIGHT`) now reports
  `oldLine` as null; it used to carry GitHub's `original_line` there.
- Behavior change: a GitHub comment whose line no longer exists in the diff
  (an outdated comment) now falls back to `original_line` for its line instead
  of reporting none.
- GitHub notes on a renamed file carry the old path in `position.oldPath`.

## 0.29.0

### Minor Changes

- New forge-neutral reads on both providers, each optional on `GitProvider`:
  `fetchProjectLabels` (`search`, `maxRows`, a `truncated` flag),
  `fetchPipelineList` (pipelines on GitLab, workflow runs on GitHub, by `ref`,
  `sha` or MR `iid`, as the new `PipelineListEntry` row) and
  `fetchPullRequestSummaries` (scalar `PullRequestSummary` rows by state,
  author, branch or search, without the dashboard fill, with `truncated` set
  when the page cap or GitHub's search ceiling ended the walk). New capability
  flags `canFetchProjectLabels`, `canFetchPipelineList` and
  `canFetchPullRequestSummaries`; new type exports `ProjectLabel`,
  `PipelineListEntry`, `PullRequestSummary`, `FetchSummariesOptions` and
  `SummaryState`.
- `fetchCommitParents` and `fetchPipelineFailedJobs` now work on GitHub too
  (`canFetchCommitParents`, `canFetchPipelineFailedJobs`). A GitHub failed job
  carries the same `github:check:<id>` id the read model gives it.
- Label edits: `addPullRequestLabels` and `removePullRequestLabels` change only
  the named labels and leave the rest in place (`canEditLabels`). Removing a
  label the PR does not carry is a no-op on both forges.
- `GitHubProvider.restRequest` takes `op` and `io` in the same positions as
  GitLab's. `op` is accepted for parameter-order parity and ignored on GitHub;
  `io.redirect: 'manual'` returns a redirect instead of following it.
- Every new GitHub read throws `RateLimitedError` on a rate limit.
- Behavior change: after a merge that landed, a failed source-branch cleanup
  no longer throws; `mergePullRequest` resolves with `sourceBranchNotDeleted`,
  one sentence saying why the branch is still there (a rate-limited or failed
  head-repository read, an unknown head repository, or a refused delete). The
  return type is the new `MergePullRequestResult`, a `PullRequest` plus that
  optional field. GitLab never sets it.

## 0.28.0

### Minor Changes

- `PullRequest.readiness` (`{ state, reasons }`), a forge-neutral merge
  verdict: `ready`, `blocked`, `checking`, `draft`, `merged` or `closed`, with
  the reasons a block names. GitLab derives it from `detailedMergeStatus`;
  GitHub derives it from `mergeStateStatus`, required checks, review decision
  and unresolved threads, and an unsettled `UNKNOWN` reads `checking`, never
  `blocked`. New exports `gitlabReadiness`, `Readiness`, `ReadinessState` and
  `ReadinessReason`.
- Typed break: `PullRequest.approvalsRequired` and `MRDashboardProps.reviews.required`
  are now `number | null`. `null` means the forge did not say how many
  approvals are required; GitHub reads the count from branch protection and
  rulesets and never invents a number. A caller that did arithmetic on the
  old `number` must handle `null`.
- Typed break: `MRDashboardProps.readiness` is a new required prop
  (`Readiness | null`). A caller that builds `MRDashboardProps` by hand must
  supply it.
- `getMRDashboardProps` reads `readiness` for an open PR, so `isReady`,
  `isCheckingMergeability` and `status` follow it on GitHub. GitLab output is
  unchanged.
- Behavior change: every `GitHubProvider` read throws `RateLimitedError`
  (`kind`, `resetAt`, `retryAfterMs`, `operation`) when a rate limit refuses
  it, list reads included, instead of waiting out the window or returning a
  short list. A REST limit whose wait fits in 30 seconds is still waited out
  (twice at most), and a 429 with no rate-limit headers counts as a limit
  too. `RateLimitedError` is a new export. The `rate-limited` warning kind
  stays in the union, unused.
- A secondary limit with quota left reports `resetAt: null`, not the
  hour-long primary window, and waits `Retry-After` or, without one, 60s. When `mergePullRequest` lands the merge but the head-repository
  read for branch removal is rate limited, it rethrows a `RateLimitedError`
  whose message says it merged, with the original as `cause`.
- Behavior change: a rate-limited `validateToken` now throws that
  `RateLimitedError` (`GitHub <primary|secondary> rate limit hit on GET
  /user`, plus `; resets at <time>` when GitHub says) instead of `GitHub
  token validation failed: 403 Forbidden`.
- Behavior change: GitHub reads cost one batched GraphQL request per 25 pull
  requests, plus one cached REST rulesets read (10 minutes) per base branch
  that has an open PR with a non-null `reviewDecision`. A project listing now
  carries `diffStats`, `listWeight` drops only `body` (list-weight rows now
  carry `pipeline`, `conflicts` and `shouldBeRebased`), and the involvement
  search now also returns PRs you reviewed (role `reviewer`), excluding your
  own.
- Behavior change: a GitHub GraphQL read answered 5xx is retried like a REST
  `GET`, so one 502 no longer fails a whole batch of 25. GraphQL mutations and
  REST writes are still sent once.
- Behavior change, GitHub review fields: `reviewers` lists past reviewers
  as well as pending requests, each with a `reviewState` (a reply to a
  review thread keeps the approval or change request it followed, and a
  pending re-request reads `UNREVIEWED`). `approved` follows
  `reviewDecision`, so a repo with no review requirement reads approved.
  `approvalsLeft` is required minus approvals (0 when the count is
  unknown); it used to be 1 when changes were requested and 0 otherwise.
- Behavior change, GitHub pipelines: `status` comes from required checks
  only, or from every check when none are required; a canceled check reads
  `canceled` instead of `pending`; commit statuses from external CI are
  included as jobs beside check runs; `allowFailure` is `!isRequired`; and a
  job's `webUrl` is the check's `detailsUrl`. `Pipeline.id` is
  `github:run:<id>`, the first run with a failed counted check or else the
  newest run (it was `github:checks:<url>`, which stays only when no Actions run
  exists). New `Pipeline.runIds` (every run on the head commit) and
  `PipelineJob.runId`.
- Behavior change: `retryPipeline` on GitHub calls `rerun-failed-jobs`
  instead of `rerun`, so only failed jobs run again, as on GitLab; a request
  GitHub refuses (a run still in progress, or with no failed jobs) throws,
  and a 404 says commit statuses from external CI have no retry.
- Behavior change: `requestReReview` on GitHub with no usernames re-requests
  everyone in `reviewers`, past reviewers included, skipping bots and
  deleted accounts, which GitHub refuses.
- Typed break: `FetchPullRequestsWarning` widens: `kind` adds
  `rate-limited`, `source` adds `fill` and `contexts`, and a `resetAt` field
  is new. An exhaustive `switch` over `kind` or `source` stops compiling.
  `GitHubProvider` no longer emits the `detail`, `reviews`, `checks` or
  `threads` sources: the fill replaced those per-PR reads.
- Behavior change: the GitHub throttle id is hashed without `node:crypto`, so
  glance no longer imports it.
- `GitProvider.enqueuePullRequest(projectPath, iid, { expectedHeadSha? })` adds a
  pull request to its branch's merge queue and returns its position and state.
  GitHub only; check `capabilities.canEnqueue`.
- `GitProvider.fetchMergeQueueStatus(projectPath, iid)` says whether a pull
  request's branch has a merge queue and whether the pull request is in it.
  GitHub only.
- `GitProvider.subscribePullRequestEvents?(projectPath, prs, callbacks)`, an
  optional push-only subscription for already-fetched MRs (no fetch, no
  poll). GitLab implements it over the same shared ActionCable connection as
  `watchMR`; GitHub leaves it absent.
- `RealtimeWatcherOptions.onStatusChange`, so a `watchMR` caller can follow
  connection and health transitions. The `createRealtimeWatcher` params
  field still wins when both are set.
- Group dashboards (`createDashboard` with an array of IIDs) subscribe once
  for the whole group instead of calling `watchMR` per MR: on GitLab, cable
  events trigger one batched refetch and connection changes reach the
  group's state; an MR a later fetch adds joins push without disturbing the
  others. On GitHub, group dashboards now report connected and poll instead
  of calling `watchMR`, which throws there.
- `channelFromCodeownerSection(section)` reads the Slack channel a CODEOWNERS
  section name carries (`Acme - #pod-acme` gives `pod-acme`), or null.
- `NoteMutator` draft notes, for submitting a GitLab review as one unit:
  `createDraftNote(projectId, mrIid, body, { position?,
  inReplyToDiscussionId?, resolveDiscussion? })`, `listDraftNotes`,
  `deleteDraftNote`, `publishDraftNotes(projectId, mrIid, { note,
  reviewerState, timeoutMs? })`, and `fetchReviewerStates`, with the
  `DraftNote` and `ReviewerState` types. A positioned draft GitLab cannot
  anchor comes back with `line_code: null`, and publishing drops it without
  an error, so check it after each create.
- A non-2xx response from those methods throws an error carrying the HTTP
  `status` (typed `HttpStatusError`); the message is unchanged.
- `mergeBlockedReason(mr)`: a few words on why merge cannot run, mapped from
  `detailedMergeStatus`, or null.

### Patch Changes

- `GitLabProvider.restRequest`'s `io` accepts `redirect: 'manual'`, which
  returns a 3xx to the caller instead of following it so the `PRIVATE-TOKEN`
  header never reaches another host. Absent, `fetch` keeps its default.
- `fetchPipelineFailedJobs` also returns failed jobs from same-project
  downstream (child) pipelines, nested ones included. Rows under an
  `allow_failure` bridge, or a bridge that does not depend on its child, come
  back `allowFailure: true`; green and cross-project downstreams are not walked.
- The single-MR dashboard's `connection` follows the cable instead of staying
  `connecting` forever.
- The realtime watcher reports `disconnected` after a connected push channel
  drops, where it used to report `connecting`. `ConnectionStatusBadge` in
  glance-react shows the difference.
- A watcher attached while the shared GitLab cable is connecting or down is
  told it is connected only on the next welcome.
- `GitHubEventsPoller` commits its cold-start flag and page-1 etag only after
  every page of a tick is fetched: a cold tick that throws stays cold, and a
  tick that throws on page 2 no longer 304s the retry past unseen events.
- The live integration script (`tests/integration.live.ts`) mutates only the
  sandboxes named by `GLANCE_HARNESS_GITHUB_SANDBOX` (`owner/repo`) and
  `GLANCE_HARNESS_GITLAB_SANDBOX` (`group/project!iid`); each mutating step
  refuses, sending no request, while its variable is unset, and any refusal
  makes the run exit non-zero.
- `publishDraftNotes` gives up after 90 seconds (`timeoutMs` overrides it);
  the other draft-note calls, `fetchReviewerStates`, and `fetchDiffRefs` each
  give up after 15 seconds.

## 0.27.0

### Minor Changes

- `blockers.hasUnresolvedDiscussions` now follows GitLab's
  DISCUSSIONS_NOT_RESOLVED mergeability check instead of the raw thread
  count. On a project without "all threads must be resolved", open threads no
  longer set the flag or `blockers.any`, so a mergeable MR stops reading as
  blocked. FAILED sets it, INACTIVE and SUCCESS clear it, and an absent or
  undecided check (GitHub, CHECKING) falls back to the old count rule.
  `unresolvedThreadCount` is unchanged.

## 0.26.0

### Minor Changes

- `excludeTargetBranches?: string[]` on `FetchPullRequestsOptions` (the
  `projectPath`-alone and `authorUsernames` modes),
  `FetchMergeRequestIndexOptions`, and `FetchApprovalRulesOptions` (windowed
  mode). Leaves out MRs whose target branch is one of these exact names.
  GitLab applies it server-side as `not: { targetBranches }`, so an excluded
  MR's fields (approval state included) are never resolved; the clause is only
  added when the list is non-empty, so every other request is unchanged.
  GitHub drops matching PRs after fetching. Names are exact: GitLab ignores
  wildcards here, so a caller with a pattern expands it first.

## 0.25.0

### Minor Changes

- `NoteMutator.fetchDiffRefs(projectId, mrIid)`: GETs a merge request and
  returns its `diff_refs` (new `DiffRefs` type), needed to anchor a
  positioned discussion. Throws a descriptive error when the MR has no
  diff yet (`diff_refs` null or missing).
- `NoteMutator.createPositionedDiscussion(projectId, mrIid, body, position)`:
  POSTs an inline discussion anchored to a diff line (new `TextPosition`
  type). The position is sent as a nested JSON object, not bracketed form
  fields: GitLab silently drops the position, and degrades to a general
  note, when the nesting isn't JSON.
- `CreatedNote` gains a `type: string | null` field ("DiffNote" for a
  positioned note, `null` for a general one). Every `NoteMutator` method that
  returns a `CreatedNote` (`createNote`, `createDiscussion`,
  `createPositionedDiscussion`) normalizes a missing `type` on the response
  to `null` so callers never see `undefined`; this lets a caller verify a
  positioned comment actually landed as a `DiffNote` rather than silently
  degrading. `type` is required, not optional: code that builds a
  `CreatedNote` literal (test fakes and fixtures included) must add it.

## 0.24.0

### Minor Changes

- The six metric-grade reads accept `signal?: AbortSignal` (new option field on
  the index, pipelines, and user-events option bags; new optional option bags
  `FetchMergeRequestMetricsOptions`, `FetchGroupProjectsOptions`, and
  `FetchProjectOptions` on the other three) and retry transient failures:
  408/429/5xx statuses, dropped sockets, and per-attempt deadline expiry, 3
  attempts with a 30s per-attempt deadline, Retry-After honored (capped at
  30s), half-jittered exponential backoff. A caller abort is never retried and
  surfaces as the signal's reason. Every other method's behavior is unchanged:
  no signal, one attempt, exactly as before.
- `GitLabProvider.restRequest` gains an optional trailing `io: { signal?, retry? }`
  parameter after the existing `op`; existing calls are unaffected.
- The retrying REST reads (`fetchProject`, `fetchProjectPipelines`,
  `fetchUserEvents`) now cover the body read under the same per-attempt
  deadline as the request itself, so a stalled or dropped body is retried
  too. An exhausted transient on one of these now surfaces as the
  op-prefixed message (e.g. `fetchProject: HTTP 500 for /projects/g%2Fp`)
  rather than 0.23.0's caller-formatted form.

## 0.23.0

### Minor Changes

- `PullRequest` carries `mergedAt` (when the MR merged, null while open or
  closed unmerged). Both providers populate it; the field is optional on the
  type so a `PullRequest` built by an older SDK still type-checks. Labels
  are deliberately not on `PullRequest`: a connection in the dashboard
  fragment pushes the role-based `fetchPullRequests` query past gitlab.com's
  complexity cap of 250. They ride the metric-grade reads below.
- Metric-grade reads on `GitProvider`, each optional and paired with a
  `ProviderCapabilities` flag; `GitLabProvider` implements all six,
  `GitHubProvider` declares them `false`:
  - `fetchMergeRequestIndex({ groupPath | projectPaths, updatedAfter, states?, onPage? })`:
    scalar MR rows (`MergeRequestIndexRow`) across a group with its
    subgroups or a project set, 100 per page to exhaustion. The list a
    metrics consumer keeps history from.
  - `fetchMergeRequestMetrics(projectPath, iid)`: one MR's
    `MergeRequestMetrics` (description, summary and per-file diff stats,
    labels, approver usernames, every note with author, time, system flag,
    and whether it sits on a diff line), notes paginated to exhaustion.
  - `fetchGroupProjects(groupPath)`, `fetchProject(projectPath)`,
    `fetchProjectPipelines(projectPath, { username?, updatedAfter, updatedBefore })`,
    and `fetchUserEvents(userId, { action, after, before })`, returning
    `string[]`, `ProjectRef | null`, `PipelineSummary[]`, and `UserEvent[]`.
  - New exports: those five types plus `MetricsNote`, and the option types
    `FetchMergeRequestIndexOptions`, `FetchProjectPipelinesOptions`,
    `FetchUserEventsOptions`.
- `ProviderCapabilities` gained six required boolean fields, one per
  metric-grade read above. Any code constructing that type directly (test
  doubles, a third-party provider) must add them, following the precedent
  set by `canWatchEvents`.

## 0.22.1

### Patch Changes

- `fetchCodeownerSections` throws when a CODEOWNERS file exists but GitLab
  returns no text for it, instead of reading it as a file with no sections.
  A consumer that keeps its previous list on failure now does so here too.

## 0.22.0

### Minor Changes

- New `GitLabProvider.fetchCodeownerSections({ projectPath })`: the section
  headers of the project's default-branch CODEOWNERS (first documented
  location wins), or `null` when the project has no such file. New export
  `parseCodeownerSections(text)`, the pure parser behind it. Per-MR approval
  rules keep a section name as it was when the MR last synced, so after a
  section rename they cannot say which names still exist; this method
  reports the names that exist now.

## 0.19.0

### Minor Changes

- New export `ReadBackFailedError`, thrown when a write landed but the MR could
  not be read back (MAT-169). `createPullRequest`, `updatePullRequest`, and
  `mergePullRequest` each write and then read the MR back to return it; the two
  are separate calls, so a read that fails says nothing about whether the write
  did. These previously threw a bare `Error` there, leaving a caller unable to
  tell "the forge rejected your write" from "your write landed and we cannot
  describe the result" -- and the two want opposite handling, since the second
  is a succeeded write that a retry would apply twice. The error carries
  `writeApplied` (true on those three paths, false where the read had no write
  in front of it, such as a `watchMR` poll), plus `operation`, `projectPath`,
  `iid`, and the underlying failure as `cause`. It extends `Error`, so a caller
  that does not branch on it keeps the behaviour it already had.

  A failed *draft transition* is deliberately not this error: there the
  read-back succeeded and the MR genuinely is not in the requested state, which
  is a real failure to report rather than an unread result. It still throws a
  plain `Error`.

  Considered and rejected: falling back to a REST read to synthesize the MR
  instead of throwing. REST cannot answer `mergeabilityChecks`, which `toMR`
  reads `CONFLICT`/`FAILED` out of to compute `conflicts`, so a degraded read
  would report an empty check list as "nothing failing" -- the same shape as
  the bug 0.18.0 fixed.

## 0.18.1

### Patch Changes

- `GitLabProvider.updatePullRequest` no longer reports a write that landed as a
  failure when the read-back after it fails or lags (MAT-169). The edit is a
  separate call from the verification that follows it, and two gaps in that
  verification threw over an MR GitLab had already updated. First, the
  read-back retry only retried a null result, so a rejection from
  `fetchSingleMR` escaped on attempt 0 -- the retry did nothing for the case it
  exists to cover. It now retries a rejection too, and carries the last one as
  the thrown error's `cause` when every attempt fails. Second, the `draft`
  check compared the first read with no allowance for GitLab serving an MR that
  had not caught up with the title just written; the requested state is now
  part of what makes a read acceptable, so lag costs the same backoff a failed
  read gets and only a transition that never arrives throws. A draft marker
  this SDK does not write (a pre-14.0 `WIP:`) still throws, as before. The same
  retry backs `createPullRequest`, `mergePullRequest`, and `watchMR`, which get
  the rejection handling as well.

## 0.18.0

### Minor Changes

- `blockers.needsRebase` now means what its name says: GitLab requires a rebase
  before this MR can merge (MAT-164). It reads `shouldBeRebased` alone, which
  rides the GraphQL payload every fetch path shares. It previously also went
  true when the target branch had merely moved ahead, read from
  `divergedCommitsCount` -- a field only `fetchSingleMR`,
  `fetchPullRequestByBranch`, and the role-based mode of `fetchPullRequests`
  populate. Every other path, including the `iids` mode `DashboardGroup` polls
  with and `fetchPullRequestsByBranches`, left it null, and `?? 0` folded that
  "we did not ask" into "not behind". The same MR therefore alternated true and
  false depending on which method the consumer happened to call, and a consumer
  notifying on the `false -> true` edge re-fired on every alternation.
  `blockers.any` no longer inherits behind-ness either.
- Behind-ness is now `MRDashboardProps.behindTarget: number | null`, where
  `null` means the fetch path did not request the count and is deliberately
  distinguishable from `0`. **Breaking:** `rebaseButton.behindBy` is removed --
  it reported `0` for a count nobody fetched, and with the button now hidden
  wherever GitLab hides its own, a count hanging off it would be read from a
  control that never renders. Callers rendering "behind by N" should read
  `behindTarget` and handle `null` as unknown.
- **Breaking:** `rebaseButton.visible` now tracks `shouldBeRebased` only, so on
  a `merge_method: merge` project the button no longer appears for a branch
  that is merely behind -- matching GitLab's own UI, which offers no rebase
  there. Read `behindTarget` and render your own affordance if you want one.

## 0.17.0

### Minor Changes

- `GitProvider` gains a required `fetchUser(username): Promise<UserRef | null>`,
  implemented on both providers (MAT-159). GitLab resolves through the
  exact-match `users?username=` filter and normalizes the avatar URL the same
  way `validateToken` does; GitHub resolves through `GET /users/{username}`. A
  miss is an answer, not an error: null means the provider looked and found
  nobody, while transport and auth failures still throw. **Breaking for
  implementers:** any external `implements GitProvider` class or
  interface-shaped mock must add `fetchUser` to compile against this release.
  Plain callers are unaffected.
- `stripDraftPrefix` and `draftTitle` are exported from the package root
  (MAT-157), so a consumer rendering its own draft affordance or composing an
  `updatePullRequest` title no longer has to copy the draft-marker regex and
  track glance's marker set by hand. Both are listed in the README's utility
  exports table.
- `updatePullRequest`'s docstring no longer implies a pure draft toggle can
  close the lost-update window by passing `title` alongside `draft` (MAT-158).
  The window is inherent for a toggle; `title` is for callers already editing
  the title. Documentation only, no behavior change.

## 0.16.0

### Minor Changes

- `GitHubProvider.fetchPullRequestsByBranches` is implemented, closing the last
  functional parity gap between the two providers. It resolves branches in one
  aliased GraphQL round-trip per 50 branches, then one detail fetch per branch
  that actually matched, so a board resolving twenty branches makes two requests
  where it used to make twenty. State semantics are pinned to the single-branch
  sibling rather than to GraphQL's defaults: no `state` means opened only,
  `closed` folds merged in (GitHub models merged as a kind of closed, GitLab
  does not), and when a branch has several matching PRs the newest by
  `CREATED_AT DESC` wins. Callers that feature-detect and fall back to
  sequential `fetchPullRequestByBranch` calls need no change; the U2 conformance
  flow asserts, live, that the batch result and that fallback agree field for
  field.
- GitHub REST response shapes now derive from `@octokit/openapi-types` instead of
  being hand-transcribed. Types only: `dist` is byte-identical before and after,
  and no runtime behaviour moves. What changes is what happens next time GitHub
  renames or drops a field ... it becomes a compile error in `GitHubProvider.ts`
  rather than an `undefined` at a call site. The handful of places this file
  narrows beyond what the published schema promises are declared explicitly with
  the reason inline. The GraphQL response shapes stay hand-rolled;
  `@octokit/openapi-types` documents only the REST surface.
- The two events-path consumer flows that had never run green live on GitHub,
  U20 (a JSON round-tripped cursor resumes without replay, and a foreign-typed
  `lastEventId` never silently fails to dedup) and U21 (a branch invalidation
  whose lookup returns null writes `mr: null` and flushes exactly once), now
  both pass live on GitHub. U20's proof needed the settle windows reworked
  first: they were sized against the configured interval, but GitHub's feed
  answers on its own server-directed 60s cadence, so the old 12s window could
  cover at most one warm tick and the no-replay claim rested on that single
  tick. The windows are now sized to span two warm ticks by construction on both
  providers, which is what makes the silence mean dedup instead of luck.

## 0.15.0

### Minor Changes

- `GitHubProvider.watchEvents` polls the repository events feed
  (`GET /repos/{owner}/{repo}/events`) and translates activity into the same
  `InvalidationBatch` contract GitLab's watcher emits. `capabilities.canWatchEvents`
  is now `true` on GitHub. Cadence is server-directed: GitHub asks for 60s via
  `X-Poll-Interval` on every `200`. Once a `200` has taught the watcher that
  cadence, it never polls faster than it, only slower if a caller configured a
  larger `intervalMs`; before the first `200` (or during a run of pure `304`s,
  which carry no `X-Poll-Interval`), the caller's configured `intervalMs`
  governs instead. No `pipelines` invalidation is ever emitted on GitHub: the
  feed has no CI event type, so a consumer that needs pipeline freshness keeps
  its slow full poll. This is an accelerator, not a replacement for that poll,
  and a live acceptance run made the gap concrete: the feed dropped git-ref
  events (`PushEvent`/`CreateEvent`/`DeleteEvent`) entirely for about 18 minutes
  while comment and PR events kept arriving in ~11s. The full poll is
  load-bearing on GitHub in a way it is not on GitLab.
- `EventCursor.lastEventId` widens from `number | null` to `number | string | null`,
  and gains an optional `seenIds` (GitHub only: a bounded set of recently-seen event
  ids). GitHub event ids do not order with `created_at` (they come from two
  disjoint numeric ranges), so a high-water mark alone silently drops most PR and
  comment events; `seenIds` is what dedup actually uses on GitHub. A cursor a
  caller already persisted with a plain numeric `lastEventId` behaves correctly
  on either provider, but not for the same reason: GitLab resumes from it as the
  high-water mark it always was, while GitHub (which requires `seenIds` to
  recognize a cursor as its own) treats it as foreign and cold-starts rather than
  misreading it. Fixed alongside the widening: `EventsPoller` (GitLab) used to
  compare `e.id <= this.cursor.lastEventId` directly, which coerced a string id
  through `<=` and kept deduping by accident; the type-safe narrowing the widening
  required initially just ignored a non-numeric id instead of falling back, which
  silently disabled GitLab's own dedup for any cursor carrying a foreign-typed
  `lastEventId` ... every event in the poll window came back as a fresh invalidation,
  a watcher that looked healthy while replaying history. Caught live, not in review.
  `lastEventId` is now normalized once, in the constructor, to `number | null`: a
  foreign-typed value is treated as absent and falls back to the timestamp anchor,
  or to a cold start if there is no timestamp either. Three regression tests guard
  it in `tests/events-poller.test.ts`.
- New exports: `GitHubEventsPoller`, `classifyGitHubEvent`, `normalizeBranchRef`,
  and types `GitHubEvent`, `FetchGitHubEventsPage`, `GitHubTickResult`,
  `GitHubEventsPollerOptions`.

## 0.14.0

Note: 0.13.0, 0.13.1, and 0.13.2 were released without changelog entries; their
contents are not recorded here.

### Breaking Changes

Read these three before upgrading. Everything else in this release is additive
or a correction a caller does not have to act on.

- **Breaking:** `reviewers` and `assignees` now genuinely reach both providers,
  and on GitHub `updatePullRequest` now *removes* people (MAT-24). Two halves,
  both worth reading.

  On GitLab, `createPullRequest` and `updatePullRequest` forwarded the
  documented username strings straight into GitLab's `assignee_ids` /
  `reviewer_ids`, which take numeric user ids, behind a cast that made the
  mismatch compile. Both fields are now resolved to real ids first. A username
  GitLab has no user for **throws**, naming the operation and the username
  (`createPullRequest: no GitLab user found for username "..."`), rather than
  being dropped: a dropped name hands back a merge request that looks like the
  reviewer or assignee was added when nobody was.

  On GitHub, `updatePullRequest` now honours the "replaces the current set"
  contract `UpdatePullRequestInput` documents and GitLab's id arrays have
  always had. GitHub's own endpoints are additive, so the previous `POST`
  could only ever add; the call now diffs the requested list against the PR's
  current one and issues the matching `DELETE` for every login the input left
  out. **That is the consequence to know about: a caller passing a partial
  `reviewers` or `assignees` list now removes everyone missing from it**,
  where before the omitted names stayed on the PR untouched. `reviewers: []`
  cancels every open review request. A caller that has been passing "the
  people to add" has to start passing "the people who should end up on the
  PR", which for an addition means the current set plus the new name; the PR
  object it already has carries that set. Team reviewers (`requested_teams`)
  are never read or written, so any team already requested is left exactly as
  it was, and `createPullRequest` is unchanged, since a new PR has nothing to
  remove from.
- **Breaking:** `GitProvider.restRequest`'s `path` is now provider-relative on
  both providers. `GitLabProvider.restRequest` previously concatenated
  `baseURL + path` verbatim, so a GitLab caller had to pass `/api/v4/user`
  where a GitHub caller passes `/user` -- the opposite of the "translate the
  path to the provider's API URL format" contract the interface documents.
  `GitLabProvider` now prefixes `/api/v4` itself. A path that already starts
  with `/api/v4` throws rather than being silently accepted: a caller
  upgrading past this fix needs to drop that prefix from its own call sites,
  and a thrown error naming the exact path is how it finds out. The
  `onRequest` hook follows the path the caller now passes: a `restRequest`
  `RequestInfo.path` reads `/projects/1/notes` where it used to read
  `/api/v4/projects/1/notes`, so a consumer grouping or matching on that field
  sees different strings for the same request. The other transports are
  unchanged: `MRDetailFetcher`, `NoteMutator`, and GraphQL still report the
  wire path, and the gitbeaker transport still reports a resource name such as
  `MergeRequests` rather than a path at all.
- **Breaking (shared interface):** `requestReReview(projectPath, mrIid)` with
  no `reviewerUsernames` now throws, on both providers, when there are no
  existing reviewers to re-request. GitLab already made this change this
  branch; GitHub previously resolved silently in the same situation, which
  was the one-interface-two-behaviors defect the GitLab fix was filed to
  close, not a second bug to leave open. A caller relying on the old
  GitHub-side silent no-op now gets an `Error` instead.

### Minor Changes

- `GitLabProvider.mergePullRequest` now names why GitLab refused a merge
  (MAT-132). On the plain merge path, GitLab answers a refusal with a bare
  HTTP 405 whose body is the constant string "405 Method Not Allowed", so the
  error could not separate "mergeability is still being computed, retry in a
  moment" from "a check failed, change something first". (Its other refusals
  on the same endpoint do say why, and are untouched: 409 for a `sha` that
  does not match the head, 422 "Branch cannot be merged".) On a 405 only, the
  provider reads the merge request back once and appends the
  `detailedMergeStatus` GitLab reports, plus a retry hint when that value is a
  transitional one. The status is worded as an observation taken after the
  refusal, not as its cause, because it can change in between. The existing
  `mergePullRequest failed: 405 ...` prefix is unchanged; a follow-up read
  that fails, reports nothing, or takes longer than 5 seconds leaves the
  original error exactly as it was, so a read failure can never stand in for a
  merge failure. New exports: `TRANSITIONAL_MERGE_STATUSES` and
  `isTransitionalMergeStatus`, the list and predicate the SDK classifies with,
  so a caller deciding whether to retry does not need its own copy.
- `getMRDashboardProps` now treats `detailedMergeStatus: "preparing"` as
  transitional, alongside `checking`, `unchecked`, and `approvals_syncing`.
  GitLab emits `preparing` ahead of `unchecked` on a just-created merge
  request, so the omission flashed `BLOCKED` during part of the very window
  the transitional rule exists to cover. An MR in `preparing` with no other
  blocker now reports `status: "mergeable"`, `isCheckingMergeability: true`,
  `isReady: true`, and `mergeButton.disabled: false`. That last one is the
  consequence to know about: the Merge button is now enabled during the
  `preparing` window, which is exactly the window in which a merge returns the
  ambiguous 405 described above. That tradeoff is not new, it is what the
  other three transitional values have always done, and the improved 405
  message is what a consumer now gets if a user presses it too early.
- **Changed values, not shapes:** `Discussion.resolved` and
  `Discussion.resolvable` on GitLab were hardcoded `null` and now carry
  GitLab's real thread-resolution state. `Note.resolved` on GitHub moves from
  always `null` to `boolean | null` for diff notes specifically (other note
  types are unaffected). `BranchProtectionRule.requiredApprovals` and
  `requireStatusChecks` on GitLab were always `0` / `false` and are now
  measured from the project's approval configuration and pipeline-success
  setting. A consumer rendering any of these fields will see different,
  correct output on data that has not itself changed.
- `capabilities.canResolveDiscussions`, `canUnapprove`, and `canAutoMerge` are
  now `true` on GitHub, backed by real implementations of
  `resolveDiscussion`, `unresolveDiscussion`, `unapprovePullRequest`,
  `setAutoMerge`, and `cancelAutoMerge`.
- Explicitly unchanged: `Discussion.id` on GitHub keeps its
  `gh-review-thread-<rootCommentId>` form. This is deliberate, not an
  oversight, so that any id a consumer has already persisted stays valid.
- On GitHub, a PR whose reviews fetch fails partway through (rate limiting,
  most commonly) is now dropped from `fetchPullRequests`'s result and
  reported through `onWarning`, instead of rejecting the whole call. A PR
  whose check-runs or thread-count fetch fails stays in the result with
  just that field degraded to its existing "unknown" value
  (`pipeline: null` / `unresolvedThreadCount: null`), also now reported
  through `onWarning`. `FetchPullRequestsWarning['source']` gained
  `'reviews' | 'checks' | 'threads'` (previously `'search' | 'list' |
  'detail'`) to name these. `fetchSingleMR`'s `createPullRequest`/
  `updatePullRequest`/`mergePullRequest` refetch failures now throw a
  message describing the actual cause instead of the generic "... but
  failed to fetch it back".
- New export: `FetchPullRequestsWarning` (previously only reachable as
  `FetchPullRequestsOptions['onWarning']`'s parameter type, not nameable on
  its own).
- New optional `DashboardGroup.onWarning(listener)`: fires per-row when one
  MR in a batched dashboard fetch did not refresh cleanly while the rest of
  the batch succeeded -- both when that MR is missing from `subscribe`'s Map
  entirely (a `reviews`/`detail` failure) and when it is present with one
  field silently at its "unknown" value (a `checks`/`threads` failure), so a
  consumer can flag either case instead of it looking like an ordinary
  update or an ordinary empty/no-checks reading. `MRDashboard`'s batched
  fetch no longer swallows a `fetchPullRequests` rejection to `null` for the
  whole group; a genuine total failure now reaches `onStatusChange`'s
  existing `lastError`/`consecutiveErrors` instead.
- New export: `warningTarget(projectPath, iid)`, the exact format (
  `owner/repo#number`) every single-PR `FetchPullRequestsWarning.target`
  uses. A consumer matching on `target` should build it with this rather
  than its own string interpolation, the same way `GitHubProvider` and
  `DashboardGroup.onWarning`'s own matching logic now both do internally.

## 0.12.0

### Minor Changes

- 0b4a4e4: `reviews.isApproved` now means genuinely approved: an MR the provider reports approved with zero required approvals and zero approvers (GitLab stack MRs targeting a parent branch) no longer reads as approved. Mergeability is unchanged and still flows through `blockers.awaitingApprovals` / `status` / `isReady`, which intentionally disagree with `isApproved` in the vacuous case. New optional `isStacked` on `PullRequest` and `MRDashboardProps`: true when the target branch differs from the repo's default branch (GitLab: `targetProject.repository.rootRef` in the MR fragments; GitHub: `base.repo.default_branch`). Absent or unknown default branch reads as not stacked.

## 0.11.0

### Minor Changes

- The build no longer inlines `@gitbeaker/rest` into `dist`. It is a declared dependency, so every consumer already installs it; bundling it shipped a second copy and, since 0.10.0, pulled a CJS interop shim (`import { createRequire } from "node:module"`) into `dist/index.js`. That import is unresolvable in a browser bundler, which broke any downstream build that inlines this package (`@workforge/glance-react` among them). `dist/index.js` goes from 570 KB to 104 KB and the tarball from 366 KB to 143 KB. Node and Bun consumers are unaffected beyond the size drop.
- 03ffad5: **Breaking (type):** `PullRequest.unresolvedThreadCount` is now `number | null`. `null` means the provider could not determine the count and must not be rendered as "all resolved"; GitLab always reports a number. Consumers that assign the field to a non-nullable `number` need a `?? 0` or nullable handling of their own.
- 03ffad5: `GitHubProvider.fetchPullRequests` accepts and honors `FetchPullRequestsOptions` (MAT-13). It previously declared no parameter at all, so every option a caller passed was discarded and all three involvement searches were hardcoded to `is:open` ... a `{ state: ['opened','merged'] }` request could never see a merged PR. `state` maps onto search qualifiers (`merged` is `is:closed` plus a `merged_at` check, since GitHub has no merged state of its own); `iids`, `authorUsernames`, `projectPath`, `updatedAfter`, and `listWeight` are all honored, and `iids`/`authorUsernames` throw without `projectPath` instead of being ignored. The `projectPath`-alone mode lists the repository, where GitHub omits diff stats and mergeability: PRs from that mode carry `diffStats: null` and `conflicts: false`. Searches paginate (5 pages, 500 results) rather than silently stopping at 100.
- 063d788: The request cost of a GitHub fetch is bounded, and stated. For U matching PRs and Q state qualifiers (Q is 1, or 2 for a request mixing `opened` with `merged`/`closed`), the involvement mode costs **3·Q searches of 1 to 5 pages each, then 3U REST GETs (detail + reviews + check runs, 2U with `listWeight`) plus ceil(U/50) GraphQL calls**; `{ authorUsernames }` is the same with one search per author and qualifier instead of three. Three things had driven that cost. A mixed-state request dropped the `is:` qualifier entirely, so the search matched every PR the user had ever authored, all time; it now runs one bounded search per qualifier and merges (which also stops open PRs being crowded out of a single capped result set by closed ones). Searches detail-fetched each match before the caller deduped across them, so a PR the token user had authored, been assigned, and been asked to review cost three identical GETs; the merge now happens on search results, before any detail fetch. And the per-PR fetches ran through an unbounded `Promise.all`, which spends GitHub's secondary rate limit in one burst; they now run 8 at a time. Measured against the adversarial review's 500-unique-PR mixed-state case, that is ~1,540 requests where the previous code issued ~2,525 (1,500 of them duplicate detail GETs). Search GETs themselves can double in the mixed case (15 to at most 30), which is the price of the two bounded queries replacing one unbounded one.
- 063d788: `FetchPullRequestsOptions.onWarning` reports what a fetch could not return. Page-cap and failure warnings previously went only to `this.log`, which defaults to `noopLogger`, so a truncated or rate-limited result was indistinguishable from a complete one: `PullRequest[]` has nowhere to say "and there were more". The callback receives a `FetchPullRequestsWarning` (`kind`, `source`, `message`, optional `status`/`target`) for GitHub's search and listing page caps and for detail fetches GitHub rejected, which is the shape rate limiting takes on that path. A 404 stays silent: a PR that is not there is not a PR that went missing. A callback that throws is ignored. GitLab paginates its project mode to exhaustion and raises transport failures as exceptions, so it never calls this.
- 19d550a: One `fetchPullRequests` contract across both providers. `{ iids }` or `{ authorUsernames }` without `projectPath` threw on GitHub and quietly returned the role-based involvement set on GitLab ... the same call answered a different question depending on the forge behind it. GitLab now throws the same error, and rejects an `updatedAfter` that is not parseable as an instant instead of forwarding it to the API where the filter is dropped. Both checks are shared code, so the messages cannot drift apart again. The `GitProvider.fetchPullRequests` JSDoc states the contract and which options each provider honors (`updatedAfter` and `listWeight` are project-mode-only on GitLab). Callers that always pass `projectPath` with an ISO `updatedAfter` (repo-tools' daemon, for one) are unaffected.
- 03ffad5: GitHub PRs report real unresolved review threads (MAT-14). `unresolvedThreadCount` was hardcoded to `0`, which reads as "nothing outstanding" and silenced consumers' pre-rebase warnings. It now comes from GraphQL `reviewThreads { isResolved }`, batched one query per 50 PRs rather than an extra per-PR request, and is `null` when the query fails or a PR carries more threads than a single page. `detailedMergeStatus` is `null` on GitHub, as its doc comment always said it should be: it no longer leaks GitHub's `mergeable_state` vocabulary into a field documented as raw GitLab.
- aac2f81: `draft` on create and update now actually produces a draft (MAT-15). GitLab has no `draft` parameter on either endpoint, so the flag both providers forwarded was silently dropped: MRs published with `draft: true` landed ready for review. GitLab now applies the documented `Draft:` title prefix at the wire boundary and strips it again on read, so `PullRequest.title` never carries a marker the caller did not write. `updatePullRequest` resolves title and draft together (retitling a draft MR no longer publishes it), reading the MR only when given one without the other. On GitHub, where REST accepts `draft` on create but ignores it on update, the transition runs `convertPullRequestToDraft` / `markPullRequestReadyForReview` and throws if it does not land. Both `as never` casts on the gitbeaker options objects are gone.
- daf2fd0: GitLab checks that a draft transition landed, and stops guessing on create. `updatePullRequest` wrote a title and trusted it, but GitLab derives draft state from the title and recognizes prefixes the SDK does not write: a pre-14.0 `WIP:` on self-hosted survives the strip, so `{ draft: false }` returned a "published" MR that is still a draft. The MR read back after the edit must now agree with the request, mirroring the GitHub path. And `createPullRequest` read a missing `draft` as `draft: false`, so `{ title: 'Draft: notes' }` with no `draft` field created a non-draft MR titled "notes" ... GitLab itself would have made that a draft, and the caller never asked for its title to be rewritten. An absent `draft` now leaves the title exactly as given.
- 03ffad5: `src/providerConformance.ts` fails `tsc` if a provider ever again implements a `GitProvider` method with fewer parameters than the interface declares. TypeScript accepts that narrowing structurally, which is exactly how MAT-13 went unnoticed. `index.ts` names a type from that module (2559969) so the guard cannot be deleted, or dropped from tsconfig's `include`, with every check still green.
- f5a40e0: The `projectPath`-alone mode of `GitLabProvider.fetchPullRequests` gains `updatedAfter` (ISO-8601, with `sort: UPDATED_DESC` on the project queries) and `listWeight`, which selects a fragment without the `headPipeline` stage/job trees: ~10x cheaper per page and immune to GitLab's CI-tree resolver timeouts on large projects.
- e869a6b: `fetchPullRequests.project` throws on a non-advancing GraphQL cursor instead of looping forever.

## 0.10.2

### Minor Changes

- a3a26d8: `fetchPullRequests({ projectPath })` alone: every MR in the project, member-blind, cursor-paginated, with full dashboard fields. Lets a caller build a project board without the token user being involved in any of the MRs and without a per-MR discovery pass. Pages are fetched sequentially, since GitLab's GraphQL resolvers time out under concurrent dashboard-field queries.
- afa4f3d: `onRequest` instrumentation hook: one `RequestInfo` callback (`op`, `transport`, `method`, `path`, `durationMs`, `status`) per logical SDK operation, so a consumer can count and time what the SDK actually issues. `op` is the SDK-level label ("fetchPullRequests.project", "gb.MergeRequests.merge"), since raw method/path cannot tell two GraphQL operations apart. Covers all four transports: GraphQL `runQuery` (afa4f3d), the gitbeaker REST client and `restRequest` (004db35), and the `MRDetailFetcher` / `NoteMutator` fetchers (3c6b57f). New exports: types `RequestInfo` and `OnRequestHook`.

## 0.10.1

### Patch Changes

- 4e93add: `classifyEvent` gates `branch` invalidation keys on `push_data.ref_type === 'branch'` (tag pushes no longer emit a bogus branch key; `pipelines:*` still fires for tag pipelines). Timestamp comparisons in `EventsPoller` are numeric via `Date.parse`, so offset-format timestamps from self-hosted GitLab work. `EventsWatcher` guards against reentrant `dispose()` from inside success-path callbacks, and caps a server-supplied Retry-After at the 5-minute backoff ceiling. Documented the per-tick truncation bound and the empty-feed time-anchor cold-start semantics.
- 555c75f: `GitHubProvider.fetchPullRequestByBranch` now finds fork PRs (client-side head-ref fallback, paginated up to 500 PRs with a logged page-limit warning) and accepts the `state` parameter the `GitProvider` interface declares (interface parity; previously 2-arg only).

## 0.10.0

### Minor Changes

- 72a6b9a: Event invalidation types (`InvalidationKind`, `InvalidationKey`, `InvalidationBatch`, `EventCursor`) and `classifyEvent` function for categorizing GitLab project events.
- 9417018: `GitLabProvider.watchEvents(projectPath, options, onInvalidations)`: SDK-owned freshness loop over the GitLab project events feed. Translates activity into `InvalidationBatch` cache hints (`mr`, `notes`, `pipelines`, `branch`), persists position via an `onCursor` callback, reports health transitions via `onStatus`, and handles GitLab's day-exclusive `after` parameter internally. Backoff: exponential to 5 min, honors Retry-After. Cold start establishes a cursor without replaying history. Consumer-callback errors are logged via the provider logger and never misclassified as feed failures. Metadata-only MR edits (title/description/labels/assignees) and pipeline status transitions emit no event on the GitLab events feed; consumers should keep a slow full-refresh safety net.
- 9417018: `capabilities.canWatchEvents` on `ProviderCapabilities` (GitLab true, GitHub false).
- 9417018: New exports: `EventsPoller`, `startEventsWatcher`, `classifyEvent`, and types `InvalidationKind`, `InvalidationKey`, `InvalidationBatch`, `EventCursor`, `WatchEventsOptions`, `WatchEventsStatus`.
- c89792a: All 25 hand-rolled REST call sites in `GitLabProvider` now go through `@gitbeaker/rest` (first runtime dependency). Public signatures, GraphQL paths, ActionCable, and `restRequest` are unchanged. Thrown errors keep the `<label> failed: <status>` prefix; suffix formatting is now uniform.

## 0.9.0

### Minor Changes

- 26d05c1: Feat: `fetchPullRequests` accepts `{ authorUsernames, projectPath }` to fetch every MR in a project authored by any of the given users, with full dashboard fields, in one GraphQL query per author (deduped by MR id). Lets a caller build a team board without the token user being involved in each MR and without a separate REST discovery pass.

## 0.8.1

### Patch Changes

- Fix: Lowercase `detailedMergeStatus` at the GitLab provider boundary. GitLab GraphQL returns this field as an uppercase enum (e.g. `MERGEABLE`), but downstream code (including `MRDashboard` and the `conflicts` derivation) compares against lowercase values. Previously every such comparison silently failed, causing ready-to-merge MRs to render as `BLOCKED`.

## 0.7.0

### Minor Changes

- Feat: Add child/downstream pipeline support. Trigger jobs now include `downstreamPipeline` with full stage and job data, fetched eagerly in the initial GraphQL query.

## 0.6.2

### Patch Changes

- Perf: Skip redundant GraphQL refetch on initial WebSocket connect. The init fetch has just completed so no events could have been missed.

## 0.6.1

### Patch Changes

- Fix: Normalize GitLab job statuses to lowercase. GitLab GraphQL returns uppercase enum values (SUCCESS, FAILED) but all downstream code expects lowercase.

## 0.6.0

### Minor Changes

- Add pipeline job detail capabilities: `retryJob()`, `fetchJobTrace()`, and `duration` field on `PipelineJob`.

## 0.5.3

### Patch Changes

- Add `state` parameter to `fetchPullRequestsByBranches` to support fetching merged/closed MRs (defaults to `'opened'` for backward compatibility).

## 0.5.2

### Patch Changes

- 9fce16c: Optimize fetchPullRequestsByBranches: replace N REST calls + 1 GraphQL batch with a single GraphQL query using the `sourceBranches` array filter. Reduces ~60 HTTP calls to 1 for bulk branch lookups.

## 0.5.1

### Patch Changes

- Update README: rebrand from @forge-glance/sdk to @workforge/glance-sdk, comprehensive documentation of all exported APIs including Dashboard branch overloads, DashboardGroup.updateIids, discussion/note mutations, connection status, and complete type export list.

## 0.5.0

### Minor Changes

- ### @forge-glance/sdk
  - `fetchPullRequests(options?)` — accepts `state: MRState | MRState[]` to filter by state (fixes merged MRs being invisible) and `iids + projectPath` for batch fetching specific MRs in a single GraphQL query
  - `fetchPullRequestsByBranches(projectPath, branches[])` — batch-resolve MRs by source branch name
  - `createDashboard({ branch })` — new overload that resolves IID from a branch name automatically, re-resolves on each poll
  - `MRDashboardActions.toggleDraft(draft)` — toggle MR draft/ready status
  - Removed `fetchMultipleMRs` (consolidated into `fetchPullRequests({ iids })`)

  ### @forge-glance/react
  - `useDashboard` now accepts `{ branch }` as alternative to `{ mrIid }`
  - Re-exports `MRState` and `FetchPullRequestsOptions` from SDK

## 0.4.0

### Minor Changes

- f01a16d: ### `createDashboard` — object params + multi-MR support

  **Breaking:** `createDashboard` now takes an options object instead of positional arguments.

  ```ts
  // Before
  createDashboard(provider, 'group/project', 42, userId);

  // After — single MR
  createDashboard({
    provider,
    projectPath: 'group/project',
    mrIid: 42,
    userId,
  });

  // After — multiple MRs (shared WebSocket)
  createDashboard({
    provider,
    projectPath: 'group/project',
    mrIid: [42, 43],
    userId,
  });
  ```

  **New features:**
  - `mrIid` accepts `number | number[]` — array returns `DashboardGroup` with `actionsFor(iid)` and combined `subscribe`
  - All `watchMR` calls share a single ActionCable WebSocket connection (ref-counted)
  - `useDashboard` hook uses `UseDashboardOptions` object

  **New types:** `DashboardGroup`, `CreateDashboardOptions`, `UseDashboardOptions`

## 0.3.0

### Minor Changes

- bcc7c57: Add `createDashboard` SDK factory and `useDashboard` React hook for unified MR dashboard setup. Add `IconButton` component, `GitHubIcon`/`GitLabIcon` brand icons, and `provider` field on `MRDashboardProps`. MRCard now shows a forge icon button with tooltip linking to the MR on GitLab/GitHub.

## 0.2.10

### Patch Changes

- 65e2762: initial release
