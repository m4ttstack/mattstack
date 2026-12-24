import {
  getMRDashboardProps,
  getReviewDisplayState,
  stripDraftPrefix as glanceStripDraftPrefix,
  type MRDashboardProps,
  type PullRequest,
} from '@mattstack/glance';
import type {
  DemandDecl,
  ProjectMRsScope,
  ProjectSyncError,
} from '@mattstack/rt-client';
import { isBotAuthor } from './bots.ts';
import type { ExecutorState, ExecutorView } from './client/types.ts';
import type { BoardConfig, BoardForge, Member } from './config.ts';
import type { ReviewerLatch, ReviewerRequest } from './latch/discussions.ts';
import type { RespondTarget } from './respond-targets.ts';
import { sectionKey } from './sections.ts';
import { extractTicketId } from './ticket.ts';

/** The board-wide sync failure: the failing project with the longest
    outage, plus how many projects are failing. */
export type BoardSyncError = ProjectSyncError & { projects: number };

export type PipelineState = 'passed' | 'running' | 'failed' | 'none';

/** Dashboard props plus the raw fields the board renders that props omit. */
export type BoardMR = MRDashboardProps & {
  updatedAt: string | null;
  createdAt: string | null;
  unresolvedThreads: number;
  /** Unresolved threads a reviewer (non-author) participated in — excludes the
      author's own solo threads. Starts as unresolvedThreads; the server refines
      it by fetching discussions for commented MRs. Drives the "commented" state. */
  reviewerComments: number;
  /** Per-status counts of the reviewer threads, set by the same discussions
      fetch that refines `reviewerComments`. Drives the row's comment-action dot
      (amber while any thread awaits the author, green once all are handled).
      Undefined when the discussions fetch was skipped or failed. */
  threadSummary?: { awaiting: number; replied: number; resolved: number };
  /** The same counts over the threads the board's default member opened, so
      a reviewer can tell "the author answered me" from "someone else's
      thread moved". Undefined when the discussions fetch was skipped or the
      board has no default member. */
  myThreads?: { awaiting: number; replied: number; resolved: number };
  /** Count of general (non-resolvable) MR comments — the Overview-tab notes that
      aren't resolvable threads. Drives the 💬 token's total and lets a
      general-comment-only MR still be flagged as having comment activity. */
  generalComments?: number;
  /** A roster member other than the author left a plain note, or any
      reviewer's latch is armed and not resolved. Set by the discussions fetch. */
  quietReview?: boolean;
  /** Each reviewer's armed re-review latch on an MR this board owns, so the
      author can ask for a re-review through the MR when the switchboard
      can't reach that reviewer. Set by the discussions fetch. */
  reviewerLatches?: ReviewerLatch[];
  /** Each reviewer's newest live latch on a PR this GitHub board owns, for
      the GitHub re-request step. Set by the discussions fetch. */
  reviewerRequests?: ReviewerRequest[];
  /** People with open feedback on an MR this board owns, for the respond
      menu. Set by the discussions fetch. */
  respondTargets?: RespondTarget[];
  /** Highest respond round per username, from the rounds table. */
  respondRounds?: Record<string, number>;
  /** What each person had posted when each of their response rounds began,
      in round order; null for a round recorded before this was kept. */
  respondOutcomes?: Record<string, Array<'comment' | 'approve' | null>>;
  pipelineState: PipelineState;
  /** Draft (unfinished) MR. Only your own drafts reach the board, so this also
      means "yours, and not marked ready yet" -- see buildBoard. */
  isDraft: boolean;
  /** Scoped repo id ("gitlab:42"), for the lazy discussions fetch on hover. */
  repositoryId: string;
  /** rt repo name for daemon reads (config.rtRepos[projectPath]); null when the
      project has no mapping, which surfaces as a fetch error server-side. */
  rtRepo: string | null;
  /** Codeowner sections this row was tagged into that a configured codeowners
      tab also declares. Empty when the row wasn't tag-kept (a member's own
      MR) or its tags matched no configured tab. Display filtering by tab is
      Task 11's job -- buildBoard only stamps the intersection. */
  codeownerSections: string[];
};

export interface Snapshot {
  /** Local search metadata, kept separate from rows shared with other consumers. */
  ticketTitles?: ReadonlyMap<string, string>;
  mrs: BoardMR[];
  fetchedAt: number;
  /** Set when the latest refresh failed and this data is older than it should be. */
  fetchError: string | null;
  /** Oldest per-project `syncedAt` among the daemon reads that fed this
      snapshot; null when none yielded one (every project errored). */
  dataSyncedAt: number | null;
  /** Union of `scope.uncovered` across the daemon reads: authors whose
      window some project's sync didn't reach. */
  scopeUncovered: string[];
  /** Narrowest `scope.windowDays` among the daemon reads; null when no read
      carried a scope. */
  scopeWindowDays: number | null;
  /** Union of `scope.uncoveredSections` across the daemon reads: codeowner
      sections some project's sync hasn't swept yet. */
  scopeUncoveredSections: string[];
  /** Union of `scope.knownSections` across the daemon reads: the section
      headers in each project's default-branch CODEOWNERS. Null when no read
      carried the field (an older rt), which disables the wrong-section alarm
      rather than raising it. */
  scopeKnownSections: string[] | null;
  /** The longest-running rt project sync failure among the daemon reads;
      null when none reported one (including an rt without the field). */
  syncError: BoardSyncError | null;
}

/** Parse "group/project" (GitLab) or "owner/repo" (GitHub) out of an MR web
    URL. A GitHub match returns the `board.projects` spelling of the repo, so
    every caller keys it the same way whatever case the URL carries. */
export function projectPathFromWebUrl(
  webUrl: string,
  config: Pick<BoardConfig, 'forge' | 'projects'>
): string | null {
  const host = config.forge.host;
  if (!webUrl.startsWith(host)) return null;
  const rest = webUrl.slice(host.length);
  if (config.forge.kind === 'github') {
    if (rest && !rest.startsWith('/')) return null;
    const m = /^\/?([^/?#]+)\/([^/?#]+)\/pull\/\d+(?:[/?#].*)?$/.exec(rest);
    if (!m) return null;
    const path = `${m[1]}/${m[2]}`;
    const lower = path.toLowerCase();
    return config.projects.find(p => p.toLowerCase() === lower) ?? path;
  }
  const trimmed = rest.replace(/^\//, '');
  const idx = trimmed.indexOf('/-/');
  return idx === -1 ? null : trimmed.slice(0, idx);
}

/** Collapse the SDK's pipeline signals into one grouping/sorting key. */
function derivePipelineState(props: MRDashboardProps): PipelineState {
  if (!props.pipeline) return 'none';
  if (props.blockers.pipelineFailing) return 'failed';
  if (props.blockers.pipelineRunning) return 'running';
  return 'passed';
}

/** BOARD-17: upstream avatar URLs can embed a GitLab `private_token` query
    param, and /data.json ships to every board viewer. The client never renders
    avatarUrl (Invadr draws avatars from usernames), so null the field wherever
    it appears — author, assignees, reviewers, approvedBy, mergeUser, and any
    user object a future glance version adds — rather than enumerate shapes. */
function scrubAvatarUrls(value: unknown): void {
  if (Array.isArray(value)) {
    for (const v of value) scrubAvatarUrls(v);
    return;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if ('avatarUrl' in rec) rec.avatarUrl = null;
    for (const key of Object.keys(rec)) scrubAvatarUrls(rec[key]);
  }
}

/** Parity with rt's DEFAULT_PROJECT_MRS_WINDOW_DAYS (lib/repo-tracking.ts):
    the stale window an unset board uses when no read reported rt's window. */
export const RT_DEFAULT_SYNC_WINDOW_DAYS = 30;

/**
 * Shape raw MRs into a flat board list: authored by a configured member (or
 * tagged into a configured codeowners tab's section), open, not draft, in a
 * configured project. Each MR is tagged with its author, created / updated
 * timestamps, unresolved-thread count, derived pipeline state, and its kept
 * codeowner tags. The client owns all grouping and sorting, so this list is
 * unsorted. `tags` (keyed by pr.id) is the per-MR codeowner sections a daemon
 * read reported; omitted entirely for callers that never declare
 * codeownerSections demand (e.g. the single-member fetch).
 * `syncWindows` is rt's sync window per project path, each project's stale
 * cutoff whenever the config leaves staleAfterDays unset.
 */
export function buildBoard(
  prs: PullRequest[],
  config: BoardConfig,
  now: number = Date.now(),
  tags?: Map<string, string[]>,
  syncWindows: ReadonlyMap<string, number> = new Map()
): BoardMR[] {
  const members = new Set(config.members.map(m => m.username));
  const projects = new Set(config.projects);
  const prefixes = new Set(config.ticketPrefixes);
  // Keyed so a GitHub tag (a lowercased owner) finds its tab's own spelling,
  // which is what filterByTab and channelForMR compare against. The first tab
  // for a key wins: tabs differing only by case are one owner.
  const tabSections = new Map<string, string>();
  for (const t of config.tabs) {
    if (t.source.kind !== 'codeowners') continue;
    const key = sectionKey(config.forge.kind, t.source.section);
    if (!tabSections.has(key)) tabSections.set(key, t.source.section);
  }
  const configBots = new Set(config.botUsernames.map(b => b.toLowerCase()));
  const out: BoardMR[] = [];
  for (const pr of prs) {
    if (pr.state !== 'opened') continue;
    if (!pr.author) continue;
    const isMember = members.has(pr.author.username);
    // Only tags matching a currently-configured tab count -- a tab removed
    // from config must not keep stale-tagged rows on the board.
    const tagged = (tags?.get(pr.id) ?? []).flatMap(s => {
      const own = tabSections.get(sectionKey(config.forge.kind, s));
      return own === undefined ? [] : [own];
    });
    // A tagged row is on the board regardless of author; per-tab display
    // filtering by section is Task 11's job, not buildBoard's.
    if (!isMember && tagged.length === 0) continue;
    // Someone else's draft isn't yours to act on, so it stays off the board;
    // your own show up with a DRAFT chip and a "mark ready" action. With
    // defaultMember "all" there's no single "you", so no drafts are shown.
    if (pr.draft && pr.author.username !== config.defaultMember) continue;
    // Team filter: keep only MRs whose Linear ticket prefix is configured.
    // No prefixes configured → keep everything. Untagged MRs are dropped.
    // Ticket-prefix filtering is a roster-board concept; a row kept by its
    // codeowner tag rides the board regardless of whose ticket it carries.
    if (prefixes.size > 0 && tagged.length === 0) {
      const ticket = extractTicketId(pr.sourceBranch, pr.title);
      const prefix = ticket ? ticket.slice(0, ticket.indexOf('-')) : null;
      if (!prefix || !prefixes.has(prefix)) continue;
    }
    const path = pr.webUrl ? projectPathFromWebUrl(pr.webUrl, config) : null;
    if (!path || !projects.has(path)) continue;
    // Drop MRs gone quiet: no activity (last update) within the stale window.
    const staleDays =
      config.staleAfterDays ??
      syncWindows.get(path) ??
      RT_DEFAULT_SYNC_WINDOW_DAYS;
    if (pr.updatedAt && Date.parse(pr.updatedAt) < now - staleDays * 86_400_000)
      continue;
    const props = getMRDashboardProps(pr);
    // Mutates the freshly-parsed daemon read, never a cached board: each fetch
    // JSON-parses its own objects, and the snapshot cache holds this output.
    scrubAvatarUrls(props);
    if (props.provider === 'github') {
      const humans = props.reviews.reviewers.filter(
        r => !isBotAuthor(r, configBots)
      );
      props.reviews = {
        ...props.reviews,
        reviewers: humans,
        totalAssigned: humans.length,
        haveActed: humans.filter(
          r =>
            r.reviewState === 'APPROVED' ||
            r.reviewState === 'REVIEWED' ||
            r.reviewState === 'REQUESTED_CHANGES'
        ).length,
        havePending: humans.filter(r => r.reviewState === 'REVIEW_STARTED')
          .length,
        haveNotStarted: humans.filter(
          r =>
            r.reviewState === 'UNREVIEWED' ||
            r.reviewState === 'UNAPPROVED' ||
            r.reviewState === null
        ).length,
      };
    }
    out.push({
      ...props,
      updatedAt: pr.updatedAt,
      createdAt: pr.createdAt,
      // glance >=0.14: unresolvedThreadCount is number | null (null = the
      // provider could not determine it). GitLab always reports a number, and
      // the server refines both fields from discussions for commented MRs, so
      // 0 is a safe floor here rather than a claim that all threads resolved.
      unresolvedThreads: pr.unresolvedThreadCount ?? 0,
      // Coarse fallback; the server refines this from discussions for commented MRs.
      reviewerComments: pr.unresolvedThreadCount ?? 0,
      pipelineState: derivePipelineState(props),
      isDraft: pr.draft === true,
      repositoryId: pr.repositoryId,
      rtRepo: config.rtRepos[path] ?? null,
      codeownerSections: tagged,
    });
  }
  return out;
}

/** The legacy WIP spellings, which pre-14.0 self-hosted GitLab still honours.
    glance's stripDraftPrefix owns the modern marker set; only the wip extension
    is this board's own display choice. */
const LEGACY_WIP_PREFIX = /^\s*(?:\[wip\]|\(wip\)|wip:)\s*/i;

/** Drop the draft marker from an MR title, for display only. Writing the marker
    is glance's job (GitLabProvider.updatePullRequest), which also verifies the
    flag landed -- do not reimplement that here. */
export function stripDraftPrefix(title: string): string {
  return glanceStripDraftPrefix(title).replace(LEGACY_WIP_PREFIX, '');
}

/**
 * What the board declares it needs from rt on the full-board fetch: every
 * configured member, including hidden (checked-out) ones -- hidden is a
 * display state, not a demand state, so the daemon still sizes its sync to
 * cover them. Callers must attach this only where the read means "everything
 * this client needs" (fetchTeamMRs); a single-member read declaring demand
 * would tell the daemon the roster is just that one member.
 */
// `port` identifies which board process is declaring -- config.port retired
// (the actual listen port is env/default-derived, not config), so callers
// pass the resolved port explicitly.
export function boardDemand(config: BoardConfig, port: number): DemandDecl {
  const sections = [
    ...new Set(
      config.tabs.flatMap(t =>
        t.source.kind === 'codeowners'
          ? [sectionKey(config.forge.kind, t.source.section)]
          : []
      )
    ),
  ];
  return {
    client: `board:${port}`,
    authors: config.members.map(m => m.username),
    ...(sections.length > 0 ? { codeownerSections: sections } : {}),
    declaredAt: Date.now(),
  };
}

/** Which Slack channel an MR's review-request lives in: roster MRs use the
    team's review channel; a tag-only row uses its codeowners tab's channel
    (first match in tab order), falling back to the team's review channel
    when none of its tags carry a slackChannel. `''` when the team has no
    review channel. */
export function channelForMR(
  config: BoardConfig,
  mr: Pick<BoardMR, 'author' | 'codeownerSections'>
): string {
  const isMember = config.members.some(m => m.username === mr.author.username);
  if (!isMember) {
    for (const tab of config.tabs) {
      if (
        tab.source.kind === 'codeowners' &&
        tab.slackChannel &&
        mr.codeownerSections.includes(tab.source.section)
      ) {
        return tab.slackChannel;
      }
    }
  }
  return config.slack.channel;
}

/** Every Slack channel this board's config can route a review-request to:
    the team's review channel, when it has one, plus every tab-level
    override, deduped. Used to validate a client-supplied channel override. */
export function configuredSlackChannels(
  config: Pick<BoardConfig, 'slack' | 'tabs'>
): string[] {
  const channels = new Set<string>([config.slack.channel]);
  for (const tab of config.tabs) {
    if (tab.slackChannel) channels.add(tab.slackChannel);
  }
  return [...channels].filter(Boolean);
}

/** One project's sync facts, the shape aggregateSyncScope folds across projects. */
export interface SyncScopeRead {
  syncedAt: number;
  scope?: ProjectMRsScope;
  syncError?: ProjectSyncError;
}

/**
 * Fold the per-project daemon reads that built one snapshot into one
 * board-wide picture. `dataSyncedAt` is the oldest syncedAt (the board is
 * only as fresh as its stalest project); `scopeUncovered` unions every
 * project's uncovered authors; `scopeWindowDays` is the narrowest window
 * (the tightest constraint any project reported); `scopeUncoveredSections`
 * unions every project's uncovered codeowner sections; `scopeKnownSections`
 * unions every project's CODEOWNERS headers and is null when none reported
 * them. `syncError` is the failing project with the earliest `since`, with
 * `projects` counting every failing read. A project that errored before
 * yielding a read is simply absent from `reads`.
 */
export function aggregateSyncScope(
  reads: SyncScopeRead[],
  forge: BoardForge['kind'] = 'gitlab'
): {
  dataSyncedAt: number | null;
  scopeUncovered: string[];
  scopeWindowDays: number | null;
  scopeUncoveredSections: string[];
  scopeKnownSections: string[] | null;
  syncError: BoardSyncError | null;
} {
  let dataSyncedAt: number | null = null;
  let scopeWindowDays: number | null = null;
  const uncovered = new Set<string>();
  const uncoveredSections = new Set<string>();
  let known: Set<string> | null = null;
  let longest: ProjectSyncError | null = null;
  let failing = 0;
  for (const read of reads) {
    dataSyncedAt =
      dataSyncedAt === null
        ? read.syncedAt
        : Math.min(dataSyncedAt, read.syncedAt);
    if (read.scope) {
      scopeWindowDays =
        scopeWindowDays === null
          ? read.scope.windowDays
          : Math.min(scopeWindowDays, read.scope.windowDays);
      for (const author of read.scope.uncovered) uncovered.add(author);
      for (const section of read.scope.uncoveredSections ?? [])
        uncoveredSections.add(section);
      if (read.scope.knownSections) {
        known ??= new Set<string>();
        for (const section of read.scope.knownSections) known.add(section);
      }
    }
    if (read.syncError) {
      failing++;
      if (!longest || read.syncError.since < longest.since)
        longest = read.syncError;
    }
  }
  return {
    dataSyncedAt,
    scopeUncovered: [...uncovered],
    scopeWindowDays,
    scopeUncoveredSections: [...uncoveredSections],
    scopeKnownSections: known ? [...known].sort() : null,
    syncError: longest ? { ...longest, projects: failing } : null,
  };
}

/**
 * Whether any assigned reviewer has formally requested changes — the GitLab
 * "changes requested" review state, distinct from someone merely leaving
 * comments. Comes from `reviews.reviewers[].reviewState`.
 */
export function hasChangesRequested(mr: BoardMR): boolean {
  return (
    mr.reviews.reviewers?.some(
      r => getReviewDisplayState(r.reviewState ?? null) === 'changes_requested'
    ) ?? false
  );
}

/** Which snapshot MRs the served board keeps: a visible (non-hidden) roster
    member's MR, or any MR carrying at least one codeowner tag. The tag arm is
    what lets a codeowner-tagged stranger -- never a roster member -- reach a
    codeowners tab; without it every tagged row from outside the roster would
    be dropped here before a tab ever saw it. */
export function visibleMrsFor<T extends BoardMR>(
  mrs: T[],
  visibleMembers: Member[]
): T[] {
  const visibleNames = new Set(visibleMembers.map(m => m.username));
  return mrs.filter(
    mr =>
      visibleNames.has(mr.author.username) || mr.codeownerSections.length > 0
  );
}

export interface RosterMember {
  username: string;
  name: string | null;
  count: number;
}

/** Members in config order, each with a resolved name and open-MR count. */
export function buildRoster(
  members: Member[],
  mrs: BoardMR[],
  names: Map<string, string | null>
): RosterMember[] {
  return members.map(member => ({
    username: member.username,
    name: names.get(member.username) ?? member.name ?? null,
    count: mrs.filter(mr => mr.author.username === member.username).length,
  }));
}

/** A roster derived from the MRs on screen rather than from config: a
    codeowners tab lists other teams' MRs, so the configured roster has nothing
    to drive there, but filtering by author is still useful. Busiest author
    first, then alphabetical, so the list reads as "who is asking for review".
    Bots and hidden members are not special-cased: whoever authored a row in
    view belongs in the roster for that view. */
export function inferRoster(mrs: BoardMR[]): RosterMember[] {
  const byUsername = new Map<string, RosterMember>();
  for (const mr of mrs) {
    const { username, name } = mr.author;
    const existing = byUsername.get(username);
    if (existing) existing.count += 1;
    else byUsername.set(username, { username, name: name ?? null, count: 1 });
  }
  return [...byUsername.values()].sort(
    (a, b) => b.count - a.count || a.username.localeCompare(b.username)
  );
}

/**
 * Tags each gate row with `executor` when the reconciler sweep's
 * `openGateIds` names its id -- the pane state currently blocking on that
 * gate. A gate no executor claims is returned untouched (no `executor` key
 * at all, not `undefined` written in), matching how the rest of the payload
 * only carries fields it has real data for.
 */
export function joinGateExecutors<G extends { gateId: string }>(
  gates: G[],
  executors: ExecutorView[]
): Array<G & { executor?: ExecutorState }> {
  const stateByGateId = new Map<string, ExecutorState>();
  for (const executor of executors) {
    for (const gateId of executor.openGateIds) {
      stateByGateId.set(gateId, executor.state);
    }
  }
  return gates.map((gate): G & { executor?: ExecutorState } => {
    const state = stateByGateId.get(gate.gateId);
    return state ? { ...gate, executor: state } : gate;
  });
}

interface OrphanJoinRow {
  webUrl?: string | null;
  review?: ClearableLane | null;
  respond?: ClearableLane | null;
  doctor?: ClearableLane | null;
}

const LANE_FINISHED = new Set(['done', 'error', 'held']);
const REVIEW_IN_FLIGHT = new Set(['queued', 'reviewing']);
const RESPOND_IN_FLIGHT = new Set([
  'queued',
  'triaging',
  'implementing',
  'drafting',
]);

interface ClearableLane {
  agentId?: string;
  sessionId?: string | null;
  status?: string;
  runStartedAt?: number;
  startedAt?: number;
  reopenedAt?: number;
  resumedAt?: number;
}

/**
 * The in-flight lanes a manual executor clear should settle, keyed back by
 * mrUrl. Clearing tombstones the executor daemon-side, which removes the
 * gone signal -- without this, the lane's own state would go back to
 * claiming "reviewing…" forever with nothing running. A lane matches on
 * the executor's agentId (a board launch records it) or, failing that, its
 * sessionId; terminal lanes (done/error) are already true and stay put.
 */
export function lanesClearedByExecutor(
  agentId: string,
  sessionId: string | undefined,
  reviews: Map<string, ClearableLane>,
  responds: Map<string, ClearableLane>
): { reviews: string[]; responds: string[] } {
  const matches = (lane: ClearableLane, inFlight: Set<string>): boolean => {
    if (!inFlight.has(lane.status ?? '')) return false;
    if (lane.agentId) return lane.agentId === agentId;
    return !!sessionId && lane.sessionId === sessionId;
  };
  const pick = (lanes: Map<string, ClearableLane>, inFlight: Set<string>) =>
    [...lanes.entries()]
      .filter(([, lane]) => matches(lane, inFlight))
      .map(([mrUrl]) => mrUrl);
  return {
    reviews: pick(reviews, REVIEW_IN_FLIGHT),
    responds: pick(responds, RESPOND_IN_FLIGHT),
  };
}

/** The row's in-flight review and respond lanes. A finished or failed lane
    keeps its sessionId for resume, but its pane dying afterwards is
    ordinary teardown, and wearing an "executor gone" strip for it would be
    noise. */
function inFlightLanes(mr: OrphanJoinRow): ClearableLane[] {
  const lanes: ClearableLane[] = [];
  if (mr.review && REVIEW_IN_FLIGHT.has(mr.review.status ?? ''))
    lanes.push(mr.review);
  if (mr.respond && RESPOND_IN_FLIGHT.has(mr.respond.status ?? ''))
    lanes.push(mr.respond);
  return lanes;
}

/** When the lane's current run began: a fresh launch, a re-review, a
    reopen or a gate resume each stamp one of these. */
function laneRunStart(lane: ClearableLane): number {
  return Math.max(
    lane.runStartedAt ?? 0,
    lane.startedAt ?? 0,
    lane.reopenedAt ?? 0,
    lane.resumedAt ?? 0
  );
}

/** A sweep that saw the pane closed before this run began predates a resume
    into that same, still open pane; the next sweep reports it live. */
function interruptsLane(executor: ExecutorView, lane: ClearableLane): boolean {
  return executor.since >= laneRunStart(lane);
}

function ownsLane(executor: ExecutorView, lane: ClearableLane): boolean {
  if (!interruptsLane(executor, lane)) return false;
  if (lane.agentId && executor.agentId === lane.agentId) return true;
  return !!lane.sessionId && executor.sessionId === lane.sessionId;
}

/** A pane that closed after its lane reached done/error is ordinary
    teardown: the lane's own line already says how it ended. That covers a
    pane owning a finished lane (agentId, else sessionId on a lane that
    never recorded one, as lanesClearedByExecutor matches) and any pane on
    the subject of a row whose lanes have all finished, since a relaunch
    overwrites the lane's agentId and orphans the earlier run's pane. A pane
    that closed before a gate resume relaunched its lane is superseded the
    same way. A pane that still owns an in-flight lane stays an
    interruption. */
function finishedLaneTeardown(
  mrs: OrphanJoinRow[]
): (executor: ExecutorView) => boolean {
  const finished = new Set<string>();
  const active = new Set<string>();
  const resumedAt = new Map<string, number>();
  const settledSubjects = new Set<string>();
  for (const mr of mrs) {
    const lanes = [mr.review, mr.respond, mr.doctor].filter(
      (lane): lane is ClearableLane & { status: string } => !!lane?.status
    );
    if (
      mr.webUrl &&
      lanes.length > 0 &&
      lanes.every(lane => LANE_FINISHED.has(lane.status))
    )
      settledSubjects.add(`mr:${mr.webUrl}`);
    for (const lane of lanes) {
      const owner = lane.agentId
        ? `agent:${lane.agentId}`
        : lane.sessionId
          ? `session:${lane.sessionId}`
          : null;
      if (!owner) continue;
      (LANE_FINISHED.has(lane.status) ? finished : active).add(owner);
      if (lane.resumedAt) resumedAt.set(owner, lane.resumedAt);
    }
  }
  return executor => {
    if (executor.state !== 'gone') return false;
    const keys = [`agent:${executor.agentId}`];
    if (executor.sessionId) keys.push(`session:${executor.sessionId}`);
    if (keys.some(k => executor.since < (resumedAt.get(k) ?? 0))) return true;
    if (keys.some(k => active.has(k))) return false;
    return (
      keys.some(k => finished.has(k)) ||
      (!!executor.subject && settledSubjects.has(executor.subject))
    );
  };
}

/**
 * Splits the reconciler sweep's dead/hidden executors: a `gone` or `hidden`
 * one whose subject matches an MR row on this board -- or, failing that,
 * whose sessionId matches the row's own review/respond lane (an rt-agent
 * launch without an mr: subject reports `agent:<id>`, so the session id the
 * lane recorded is the only shared key) -- attaches to that row as `orphan`.
 * A `gone` executor matching no row falls through to the top-level `orphans`
 * leftover. A `hidden` executor matching no row has nothing to anchor to and
 * is dropped -- it isn't gone yet, just off this board's radar, so surfacing
 * it board-wide would be noise. A `gone` executor whose lane already finished
 * is dropped from both (see finishedLaneTeardown).
 */
export function joinExecutorOrphans<T extends OrphanJoinRow>(
  mrs: T[],
  allExecutors: ExecutorView[]
): { mrs: Array<T & { orphan?: ExecutorView }>; orphans: ExecutorView[] } {
  const isTeardown = finishedLaneTeardown(mrs);
  const executors = allExecutors.filter(e => !isTeardown(e));
  const bySubject = new Map<string, ExecutorView[]>();
  const bySessionId = new Map<string, ExecutorView>();
  for (const executor of executors) {
    if (executor.state !== 'gone' && executor.state !== 'hidden') continue;
    if (executor.subject) {
      const list = bySubject.get(executor.subject);
      if (list) list.push(executor);
      else bySubject.set(executor.subject, [executor]);
    }
    if (executor.sessionId) bySessionId.set(executor.sessionId, executor);
  }
  const matched = new Set<ExecutorView>();
  const joinedMrs = mrs.map((mr): T & { orphan?: ExecutorView } => {
    const candidates = mr.webUrl
      ? (bySubject.get(`mr:${mr.webUrl}`) ?? [])
      : [];
    const lanes = inFlightLanes(mr);
    // Several dead panes can share one MR's subject (a relaunch after an
    // earlier death). While a lane is in flight only the pane that owns it
    // may attach, since an attached pane reads as that lane's interruption:
    // a launching lane with no pane ids yet owns none. With no lane in
    // flight, the most recently gone speaks.
    const match =
      lanes.length > 0
        ? (candidates.find(e => lanes.some(lane => ownsLane(e, lane))) ??
          lanes
            .map(lane => {
              const e = lane.sessionId
                ? bySessionId.get(lane.sessionId)
                : undefined;
              return e && interruptsLane(e, lane) ? e : undefined;
            })
            .find(e => e !== undefined))
        : candidates.reduce<ExecutorView | undefined>(
            (best, e) => (!best || e.since > best.since ? e : best),
            undefined
          );
    if (!match || matched.has(match)) return mr;
    matched.add(match);
    return { ...mr, orphan: match };
  });
  const orphans = executors.filter(e => e.state === 'gone' && !matched.has(e));
  return { mrs: joinedMrs, orphans };
}

export function reviewSkillForTab(
  config: BoardConfig,
  tabId: string | undefined,
  mrUrl: string,
  fallback: (kind: 'review', mrUrl: string, tabId: string | undefined) => string
): string {
  const tab = tabId ? config.tabs.find(t => t.id === tabId) : undefined;
  if (tab?.reviewSkill) {
    console.log(`review skill: ${tab.reviewSkill} (tab ${tab.id})`);
    return tab.reviewSkill;
  }
  return fallback('review', mrUrl, tabId);
}
