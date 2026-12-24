import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import { canonicalHostRedirect } from '@mattstack/app-server/canonical-host';
import {
  deckAppUrl,
  type EventBridgeRule,
} from '@mattstack/app-server/event-bridge';
import { bootId, injectHostSignal } from '@mattstack/app-server/host-signal';
import { shellHandoff } from '@mattstack/app-server/shell-handoff';
import { loadSandbox } from '@mattstack/code-settings/sandbox';
import {
  GitLabProvider,
  MRDetailFetcher,
  NoteMutator,
  parseRepoId,
} from '@mattstack/glance';
import type { MRDetail, PullRequest } from '@mattstack/glance';
import {
  activeTeam,
  chatBuddies,
  chatSlackAvatarFile,
  chatSlackAvatars,
  chatSlackDm,
  eventsHead,
  eventsList,
  gateAnswer as gateAnswerFacility,
  gateClose,
  gateList,
  gatePark,
  getRun,
  getSetting,
  isDaemonTimeout,
  listOrgs,
  matchSlackFaces,
  paneList,
  paneSelf,
  paneSend,
  readDiscussions,
  readProjectMRs,
  rtCommand,
  setSetting,
  subscribe,
  supportAvailability,
  supportContext,
  supportMine,
  supportSend,
  textOpen,
  textSeal,
  usageLevel,
  type ForgeFileDiffData,
  type ForgeGetData,
  type GateRow,
  type SlackPerson,
} from '@mattstack/rt-client';
import { settingsHandler } from '@mattstack/settings-kit/server';
import pkg from '../package.json';
import { resumeAgentPane, resumePackEnv } from './agent-launch.ts';
import { signalEmoji, type AgentSignal } from './agent-signal.ts';
import {
  AGENT_STATUS_PATTERN,
  AgentStatusFeed,
  isAgentStatusTopic,
} from './agent-status/feed.ts';
import { IS_PACKAGED } from './app-root.ts';
import { SnapshotCache } from './cache.ts';
import {
  boardBuildId,
  clientChunkResponse,
  fixedUrlResponse,
  getClientAssets,
  readStyleOr,
  watchClientAssets,
  withEarlierChunks,
} from './client-assets.ts';
import type { ExecutorView } from './client/types.ts';
import {
  closeOnDone,
  type TabIdClearer,
  type TabIdResolver,
} from './close-on-done.ts';
import {
  attachCode,
  codeCtx,
  createBoardCodeRunner,
  fixtureCodeRunner,
  readyPlanFor,
} from './code/attach.ts';
import { codePreviewResponse } from './code/preview.ts';
import type { ServedRow } from './code/to-code-mr.ts';
import { codeTypesResponse } from './code/types-route.ts';
import { teamCodeOwner, visibleWarnings } from './code/viewer.ts';
import {
  NO_REVIEW_CHANNEL,
  ownerRulesFromApprovalState,
  planOwnersPost,
  sectionLabel,
  type OwnerRule,
  type OwnersPostPlan,
} from './codeowner-posts.ts';
import {
  activeTeamUsernames,
  applyRosterEdit,
  boardSecretsFailure,
  boardSetting,
  codeownerSlackOn,
  daemonRepoField,
  displayName,
  FORGE_NOT_YET,
  gitlabOnly,
  loadAgentSettings,
  loadConfig,
  loadGitLabToken,
  loadSlackToken,
  loadSwitchboardAdminToken,
  noRepoIdentity,
  parseConfig,
  readSwitchboardToken,
  repoIdentityField,
  resolveLaunchRepo,
  rosterWriteRefusal,
  saveMemberHidden,
  saveRosterMembers,
  saveTabs,
  type BoardConfig,
  type SwitchboardTokenRead,
} from './config.ts';
import {
  aggregateSyncScope,
  boardDemand,
  buildBoard,
  buildRoster,
  channelForMR,
  configuredSlackChannels,
  joinExecutorOrphans,
  joinGateExecutors,
  lanesClearedByExecutor,
  projectPathFromWebUrl,
  reviewSkillForTab,
  visibleMrsFor,
  type BoardMR,
  type BoardSyncError,
  type SyncScopeRead,
} from './data.ts';
import {
  hasQuietReview,
  summarizeDiscussions,
  threadsOpenedBy,
  threadStarter,
  threadStatusCounts,
  unresolvedReviewerCount,
} from './discussions.ts';
import {
  attachDoctors,
  doctorFilePath,
  doctorResumeDispatchFields,
  failOrphanedSyncs,
  FRESH_SYNC_ROW,
  NO_SYNC_CARRY,
  parseDoctorRequestBody,
  planStandDown,
  pruneDoctorStates,
  readDoctorStates,
  STAND_DOWN_PANE_MESSAGE,
  writeDoctorState,
  type DoctorState,
  type DoctorStatus,
} from './doctor-state.ts';
import {
  attachDrafts,
  heldDraftsByMr,
  pruneDrafts,
  readDrafts,
  writeDraft,
} from './draft-state.ts';
import faviconSvg from './favicon.svg' with { type: 'text' };
import { fileDiffRoute } from './file-diff-route.ts';
import {
  handleFindingQuestion,
  writeQuestionFile,
} from './finding-question.ts';
import { shiftPeerReviews } from './fixture-peer-reviews.ts';
import {
  actionCommand,
  actionFlockIo,
  buildFlockMenu,
  defaultFlockIo,
  flockOpenUrl,
  openInFlock,
  parseFlockCommands,
  provisionMrTree,
  readFlockToken,
  type FlockMenu,
} from './flock-open.ts';
import { focusPane } from './focus-pane.ts';
import {
  forgeRebase,
  githubRebaseDeps,
  gitlabRebaseDeps,
  type ForgeRebaseResult,
} from './forge-rebase.ts';
import { createForgeSelf, launchIdentity } from './forge-self.ts';
import {
  forgeAddReviewers,
  forgeRequestTeam,
  githubAddLabels,
  githubMrWrite,
  githubPostNote,
  githubSetDraft,
  gitlabAddLabels,
  gitlabMrWrite,
  gitlabPostNote,
  gitlabSetDraft,
  type GithubWriteResult,
} from './forge-writes.ts';
import { answerGate } from './gates/answer.ts';
import {
  answeredWinner,
  attachGates,
  GateCache,
  isRowAnswerable,
} from './gates/cache.ts';
import { decisionBadge } from './gates/decision.ts';
import { dropReview } from './gates/drop.ts';
import {
  executeSweepAction,
  type ExecuteSweepActionIo,
} from './gates/execute-sweep-action.ts';
import {
  resolveGateFocusTarget,
  type FocusLane,
} from './gates/focus-target.ts';
import {
  buildQueueExtras,
  GateResync,
  ingestRelayFrame,
  installBoardBridgeRule,
  reconcileRunGatesOnBoot,
  type GateEventFrame,
} from './gates/ingest.ts';
import { migrateLegacySessions } from './gates/legacy-session-migration.ts';
import {
  bootResumePass,
  buildResumers,
  handleAnsweredEvent,
  type GateResumeEventIo,
  type KindResumeIo,
} from './gates/resume.ts';
import { normalizeMrUrl, RunMrResolver } from './gates/run-mr.ts';
import { type GateAnswers } from './gates/store.ts';
import { domainForKind, planSweep, pruneOffBoardGates } from './gates/sweep.ts';
import { gateOrigin } from './gates/wait-meta.ts';
import {
  closeTab,
  dispatchPrompt,
  launchDoctor,
  launchLegacyResume,
  launchReview,
  mrTabLabel,
  parseLaunchNote,
  readPaneScreen,
  reopenPrompt,
  sendPaneEscape,
  sendPaneText,
  skillBindRefusal,
  statusBinPath,
} from './herdr.ts';
import { joinErrors } from './join-errors.ts';
import { boardLatchGateway } from './latch/board-gateway.ts';
import { reviewerLatches, reviewerRequests } from './latch/discussions.ts';
import { refreshedDiscussionCount } from './latch/github-gateway.ts';
import { identityMismatchLine, verifyLatchIdentity } from './latch/identity.ts';
import { fetchNewDiscussionCount } from './latch/land.ts';
import { readLatchRow } from './latch/latch-state.ts';
import { sendReReviewRequests } from './latch/rerequest.ts';
import {
  acceptedReReview,
  isStaleSignal,
  parseReReview,
  settleReReview,
} from './latch/rereview.ts';
import { applyReviewLatch } from './latch/review-step.ts';
import {
  dedupInFlight,
  DOCTOR_IN_FLIGHT,
  RESPOND_IN_FLIGHT,
  REVIEW_IN_FLIGHT,
} from './launch-dedup.ts';
import { launchErrorMessage } from './launch-error.ts';
import {
  LIVE_SYNC_LOGS,
  LOCAL_SYNCS,
  startLiveSync,
  syncBranchLocally,
  takeSyncLine,
} from './local-sync.ts';
import {
  fromOperatorPage,
  hasLocalOrigin,
  isLocalRequest,
  requireJsonBody,
} from './local.ts';
import {
  doctorSkillTabs,
  laneBoardTab,
  packForLaunch,
  requestBoardTab,
  resolveLaunchSkill,
  type BoardSkillKind,
} from './manifest-bindings.ts';
import { memberRead } from './member-read.ts';
import { memoizeAsync } from './memoize-async.ts';
import { parseMrActionBody } from './mr-action.ts';
import { forgeWord, mrNoun, mrNouns, mrRef, onGitHub } from './mr-ref.ts';
import {
  attachConsultations,
  finishRetirement,
  gateOwner,
  projections,
  registerResponse,
  retireResponse,
  retryRetirements,
} from './owner-consult.ts';
import {
  attachOwnerTeams,
  readGithubOwnerRules,
  refreshOwnerTeams,
} from './owner-teams.ts';
import {
  acceptAsk,
  declineAsk,
  declineWhileOff,
  expireStaleAsks,
  type AskActionDeps,
} from './peer/ask-actions.ts';
import { askIdForRun } from './peer/ask-echo.ts';
import { buildAskInbox, type AskView } from './peer/ask-inbox.ts';
import {
  makeSwitchboardClient,
  type SwitchboardClient,
} from './peer/client.ts';
import {
  clearClosedPeerReviews,
  markClosedPaneReported,
  pruneClosedPaneMarkers,
  sweepClosedPeerReviews,
} from './peer/closed-pane.ts';
import {
  canonicalUsername,
  DECLINE_REASONS,
  wireReviewStatus,
  type AskKind,
  type DeclineReason,
  type ReviewStatePayload,
} from './peer/envelope.ts';
import { makeAskLauncher } from './peer/launch-ask.ts';
import { boardMaterializeDeps } from './peer/materialize-deps.ts';
import {
  dismissSentNudge,
  markNudgeHandled,
  pruneFinishedSentNudges,
  pruneNudges,
  pruneSentNudges,
  readNudges,
  readSentNudges,
  reviewerDisplayName,
  sentNudgeView,
  writeSentNudge,
  type SentNudgeView,
} from './peer/nudges.ts';
import { listPeerBoards } from './peer/onboard.ts';
import { classifySend, drainOutbox, enqueueOutbox } from './peer/outbox.ts';
import {
  commitReviewState,
  isReviewParked,
  parkedPayload,
  pruneLocalParks,
  recordLocalPark,
  stoppedPayload,
} from './peer/park-report.ts';
import {
  attachPeerReviews,
  dismissPeerReview,
  importPeerReviewFiles,
  markPeerReviewReminded,
  PEER_REVIEW_NS,
  peerReviewKey,
  prunePeerReviews,
  readPeerReviews,
  type PeerReviewState,
} from './peer/peer-reviews.ts';
import {
  respondStateEnvelope,
  reviewPresenceRecipients,
} from './peer/presence.ts';
import {
  pruneReadyNotices,
  readReadyNotices,
  sendReadyNotice,
} from './peer/ready-notice.ts';
import { createReminder } from './peer/remind.ts';
import type { RoomStatus } from './peer/room-status.ts';
import {
  openStatuses,
  ownStatus,
  reviewsOnPlate,
  roomRecipients,
} from './peer/room.ts';
import {
  makePeering,
  startPeeringWhenTokenLoads,
  switchboardTokenBanner,
  tickOnPeerInbox,
  tokenMissingNotice,
} from './peer/runtime.ts';
import {
  outcomePreparer,
  outcomePublisher,
  peerUsername,
  sealedAsk,
  sealedReviewSyncEnvelopes,
  sealRoomStatus,
  type SealDeps,
} from './peer/sealed-send.ts';
import { createSealedReader } from './peer/sealed.ts';
import {
  foldSlackMatch,
  NO_SLACK_MATCH,
  slackMatchPayload,
  type SlackMatch,
} from './peer/slack-match.ts';
import {
  runReadyActions,
  UnknownReadyAction,
  type StepOutcome,
} from './ready-actions.ts';
import { readyPortsFor } from './ready-ports.ts';
import { READY_ACTION_KINDS, type ReadyActionKind } from './ready.ts';
import { runRebaseChain } from './rebase-chain.ts';
import { launchReopen, type ReopenIo } from './reopen-launch.ts';
import {
  attachRespondRounds,
  deleteRespondRound,
  readRespondOutcomes,
  readRespondRounds,
  recordRespondRound,
  reviewerOutcome,
} from './respond-rounds.ts';
import {
  attachResponds,
  parseRespondRequestBody,
  pruneRespondStates,
  readRespondReport,
  readRespondStates,
  respondFilePath,
  respondReportPath,
  respondResumeDispatchFields,
  writeRespondState,
  type RespondState,
  type RespondStatus,
} from './respond-state.ts';
import { respondTargets } from './respond-targets.ts';
import {
  launchFreshResponse,
  launchReReview,
  recoverResponseLaunches,
  responseStarting,
  reviewLaunchForTab,
} from './review-launch.ts';
import { reviewRevisionFor, type ReviewRevision } from './review-revision.ts';
import { dropRounds, latestRounds, roundOutcomes } from './review-rounds.ts';
import {
  attachReviews,
  parseReviewRequestBody,
  pruneReviewStates,
  readReviewReport,
  readReviewReportJson,
  readReviewStates,
  reviewFilePath,
  reviewReportPath,
  writeReviewState,
  type ReviewState,
  type ReviewStatus,
} from './review-state.ts';
import {
  attachNotes,
  MAX_NOTE_LEN,
  readNotes,
  saveNoteIfCurrent,
} from './row-note.ts';
import { daemonOwnerIo, ownMrFacts } from './run-owner-io.ts';
import {
  attachActiveRuns,
  attachHandoffs,
  createRunOwnerRefresher,
} from './run-owner-refresh.ts';
import {
  firstOwnerAlong,
  frameFor,
  handoffFrom,
  ownerSteps,
  ringText,
} from './run-owner.ts';
import {
  canonicalReactedBy,
  canonicalReactions,
  type ReactedBy,
} from './slack-emoji.ts';
import { slackFaceNames } from './slack-face-names.ts';
import { slackIssueFor, type SlackIssue } from './slack-health.ts';
import {
  attachOwnerPosts,
  attachOwnerPostsLeft,
  attachSlack,
  findOwnerPost,
  listChannels,
  postToOwnerChannel,
  postToSlack,
  reactToMR,
  readOwnerPosts,
  readSlackRefs,
  refreshOwnerPosts,
  resolveSlackRef,
  slackSweepTargets,
  slackTokenState,
  sweepSlackRefs,
  unreactFromMR,
  verifyFoundRefs,
  writeOwnerPostsLeft,
  type ListedChannel,
} from './slack.ts';
import {
  beatStillValid,
  boardStateRoot,
  claimWriterLease,
  dismissByHandle,
  FRESH_RUN_PANE,
  getKvValue,
  getStateDb,
  lastRunPane,
  LEASE_BEAT_MS,
  persistOrWarn,
  renewWriterLease,
  setKvValue,
  stateWriterLeaseIo,
  updateByHandle,
  writerRank,
} from './state/index.ts';
import styleCss from './style.css' with { type: 'text' };
import { supportRoute } from './support.ts';
import {
  MAX_HEADER_LEN,
  renderOwnerPrefix,
  renderPost,
  sanitizeHeader,
  withOwnerPrefix,
  type MrFacts,
} from './template.ts';
import {
  parseThreadReply,
  parseThreadResolve,
  replyToThread,
  resolveThread,
  type ThreadWriteResult,
  type ThreadWriteSend,
} from './thread-write.ts';
import { linkedTicketTitle } from './ticket-title.ts';
import { extractTicketId } from './ticket.ts';
import { appendAudit } from './triage/audit.ts';
import {
  loadPeerAsksAlwaysAllow,
  loadPeerAsksConfig,
  loadReReviewConfig,
  loadTriageConfig,
  parseTriageBlock,
  type TriageConfig,
} from './triage/config.ts';
import { runStamp } from './triage/latch.ts';
import {
  attachStandDown,
  clearHandoffs,
  readMemory,
  releaseCron,
  tryClaimCron,
  writeHandoff,
  writeRefreshedIdentity,
  writeStandDown,
} from './triage/memory-store.ts';
import type { HandoffKind } from './triage/memory.ts';
import { plainReason } from './triage/nudge.ts';
import {
  manualDoctorFields,
  numericPipelineId,
  resolveDispatchIdentity,
} from './triage/run.ts';
import {
  effectiveSeat,
  isOwnMr,
  NEEDS_ME_TAB,
  resolveStandDownTarget,
} from './view.ts';

/** Capture-harness mode: boot from a committed fixture dir instead of live
    config, serve canned endpoint responses, hold no tokens, start no relay.
    The seed of the permanent screenshot harness (see tests/capture.ts). */
/** MR urls with a flock open running in this server process. */
const FLOCK_OPENS = new Set<string>();

const FIXTURE_DIR = process.env.BOARD_FIXTURE || null;
const fixtureFile = (name: string) => join(FIXTURE_DIR!, name);

/** The fixture's peer review states are pinned to meta.json's `now`, which a
    board served in real time would judge stale. Shift each to the same age
    from the wall clock; the capture harness freezes the browser clock to
    `now`, where a shifted state still reads fresh. */
async function fixtureDataJson(): Promise<string> {
  const metaFile = fixtureFile('meta.json');
  const shift = existsSync(metaFile)
    ? Date.now() -
      (JSON.parse(readFileSync(metaFile, 'utf8')) as { now: number }).now
    : 0;
  const data = JSON.parse(readFileSync(fixtureFile('data.json'), 'utf8')) as {
    mrs: Array<{ peerReviews?: PeerReviewState[] }>;
  };
  shiftPeerReviews(data, shift);
  const fixture = data as unknown as {
    mrs: ServedRow[];
    defaultMember?: string;
    members?: { username: string }[];
    slackEnabled?: boolean;
  };
  const { mrs, codeWarnings, readyCanMatch } = await attachCode(
    codeRunner,
    fixture.mrs,
    codeCtx({
      me:
        fixture.defaultMember && fixture.defaultMember !== 'all'
          ? fixture.defaultMember
          : null,
      members: fixture.members ?? [],
    }),
    { slackEnabled: !!fixture.slackEnabled }
  );
  return JSON.stringify({
    ...data,
    mrs,
    codeWarnings,
    readyCanMatch,
    seatUnverified: false,
  });
}

// Containment must be structural, not route-enumeration-dependent: pin
// state.db inside the fixture dir (alongside BOARD_APP_ROOT below) before
// ANY code path -- including a store's lazy getStateDb() default param --
// can open one. Without this a fixture boot that reaches an unswitched
// db-touching route would lazily open the real ~/.mattstack/board/state.db.
// Only when the caller hasn't already pinned one: an explicit
// BOARD_STATE_DB (e.g. a test asserting against a specific path) wins.
if (FIXTURE_DIR && !process.env.BOARD_STATE_DB) {
  process.env.BOARD_STATE_DB = join(FIXTURE_DIR, 'state.db');
}

// Bare semver, nothing else: the mattstack bundle gate compares this output
// against the rt-tray deps.lock row verbatim. Before config load, so a clean
// machine with no config can still ask. src/compiled.ts answers it even
// earlier for the standalone binary; this one covers `bun run src/server.ts`.
if (Bun.argv.includes('--version')) {
  console.log(pkg.version);
  process.exit(0);
}

// Baked at build/boot via text imports (embedded in the compiled binary) and
// served from memory, so a page loads while the file is mid-write; in dev the
// watcher re-reads it into `style`.
const cssPath = join(import.meta.dir, 'style.css');
let style: string = styleCss;
const favicon = faviconSvg;

// First open of state.db in this process: the 'server' flavor's short busy
// timeout (state/db.ts) matches a long-lived process that would rather fail
// fast than block a request on a writer, unlike the 'cli' default every
// store's getStateDb() falls back to. Safe to call unconditionally in
// fixture mode too now that BOARD_STATE_DB above has already contained it
// to the fixture dir.
getStateDb('server');
if (!FIXTURE_DIR) {
  await recoverResponseLaunches(getStateDb());
  try {
    const peerImport = importPeerReviewFiles(getStateDb());
    if (peerImport.imported || peerImport.skipped || peerImport.renamed)
      console.error(
        `peer review import: imported=${peerImport.imported} skipped=${peerImport.skipped} renamed=${peerImport.renamed}`
      );
  } catch (err) {
    console.error(
      `peer review import failed: ${err instanceof Error ? err.message : err}`
    );
  }
}

const config = FIXTURE_DIR
  ? parseConfig(readFileSync(fixtureFile('config.json'), 'utf8'))
  : loadConfig();

// One runner per process: its cache and each key's failure outlive a request.
const codeRunner = FIXTURE_DIR ? fixtureCodeRunner() : createBoardCodeRunner();

// Who owns this state root's autonomous side. Claimed here, above the peer
// relay and every boot block, because each of those is an effect that must
// happen once per state root and not once per process sharing it.
const writerLeaseIo = stateWriterLeaseIo({
  pid: process.pid,
  rank: writerRank(process.env),
});
// `let`: a higher-ranked board can take the lease mid-run, and this process
// then stands its own write side down rather than doubling every effect.
let writer = !FIXTURE_DIR && claimWriterLease(writerLeaseIo) === 'held';
// The last beat the db acknowledged, which is what bounds how long an
// unanswered beat may be treated as continued ownership.
let lastHeldAt = Date.now();
if (!FIXTURE_DIR && !writer) {
  console.error(
    `board: pid ${writerLeaseIo.read()?.pid} already owns ${boardStateRoot()}; ` +
      'running read-only (no agent-status feed, no sweeps, no peer publish)'
  );
}

// Board secrets: env-first, then a daemon round trip -- resolved at most
// once per process (memoizeAsync), lazily on first use, not at import, so
// the board still boots with the daemon down. A daemon-sourced failure
// (down, gate-refused, not-configured -- indistinguishable here) is cached
// only briefly, not forever: a daemon restart at board boot is routine
// (every `rt daemon restart`/upgrade), and pinning null across it would
// leave the dependent feature dead until the board itself restarts.
const isTokenFailure = (v: string | null): boolean => v === null;

// Optional: display-name lookups only. The board's data plane is rt.
const memoGitlabToken = memoizeAsync<string | null>(
  () => (FIXTURE_DIR ? Promise.resolve(null) : loadGitLabToken()),
  isTokenFailure
);
// Checked per call, outside the memo: the team's forge can change under a
// running board.
const getGitlabToken = (): Promise<string | null> =>
  config.forge.kind === 'github' ? Promise.resolve(null) : memoGitlabToken();
// Optional: enables the Slack review-thread menu actions when a token is set.
const getSlackToken = memoizeAsync<string | null>(
  () => (FIXTURE_DIR ? Promise.resolve(null) : loadSlackToken()),
  isTokenFailure
);
// Optional peer relay token -- see the peering-start block below.
const getSwitchboardToken = memoizeAsync<SwitchboardTokenRead>(
  () =>
    FIXTURE_DIR
      ? Promise.resolve({ token: null, missing: false })
      : readSwitchboardToken(),
  read => read.token === null
);
const switchboardToken = tokenMissingNotice(line => console.error(line));
// Operator-only secret: its presence is what lets /peer/boards answer, which
// feeds the roster's peered badge. Absent, /peer/boards answers 400.
const getSwitchboardAdminToken = memoizeAsync<string | null>(
  () => (FIXTURE_DIR ? Promise.resolve(null) : loadSwitchboardAdminToken()),
  isTokenFailure
);

/** Writes go straight to GitLab through glance; reads come from the rt daemon
    (see readProjectMRs). Built on demand so a tokenless install still boots --
    every caller has already refused the request when the token is missing. */
let gitlabProvider: GitLabProvider | undefined;
async function gitlab(): Promise<GitLabProvider> {
  const token = await getGitlabToken();
  if (!token) throw new Error('gitlab token not configured');
  gitlabProvider ??= new GitLabProvider(gitlabOnly(config), token);
  return gitlabProvider;
}

/** The rebase chain running on each MR, for POST /rebase/cancel. */
const REBASE_ABORTS = new Map<string, AbortController>();

/** A poll wait that a cancel cuts short. */
function abortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return ms =>
    new Promise(resolve => {
      if (signal.aborted) return resolve();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
}

/** Step 1 of the rebase chain: the MR's own forge rebases it. A cancel
    answers at once, even while a forge read is still out. */
async function rebaseOnForge(
  mr: BoardMR,
  signal: AbortSignal,
  onReadError: (message: string | null) => void
): Promise<ForgeRebaseResult> {
  const failed = (reason: string): ForgeRebaseResult => ({
    kind: 'failed',
    reason,
    conflicts: false,
  });
  let deps: ReturnType<typeof gitlabRebaseDeps>;
  if (onGitHub(mr)) {
    const repoName = mr.rtRepo ? repoIdentityField(mr.rtRepo) : null;
    if (!repoName) return failed(`this ${boardNoun()} has no rt repo`);
    deps = githubRebaseDeps(repoName, mr.iid);
  } else {
    const path = mr.webUrl ? projectPathFromWebUrl(mr.webUrl, config) : null;
    if (!path) return failed('this MR has no GitLab project');
    try {
      deps = gitlabRebaseDeps(await gitlab(), path, mr.iid);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  }
  const cancelled = new Promise<ForgeRebaseResult>(resolve => {
    if (signal.aborted) resolve({ kind: 'cancelled' });
    signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), {
      once: true,
    });
  });
  return Promise.race([
    forgeRebase({
      ...deps,
      signal,
      sleep: abortableSleep(signal),
      onReadError,
    }),
    cancelled,
  ]);
}

// Daemon-backed gate rows for the board-row read (attachGates below). Fed by
// the relay handler below (ingestRelayFrame) and the boot gateList reconcile
// (reconcileGatesOnBoot).
const gateCache = new GateCache();
const GATE_RESYNC_INTERVAL_MS = 60_000;
const gateResync = new GateResync(gateList, gateCache, m => console.error(m));
const runMrs = new RunMrResolver({
  getRun: runId => getRun(runId),
  onChange: () => sseNudge(),
});

const ownerIo = () => daemonOwnerIo(config);
const runOwners = createRunOwnerRefresher({
  listRuns: () => ownerIo().listRuns(),
  probe: session => ownerIo().probe(session),
  repoSlugForMr: mrUrl => ownerIo().repoSlugForMr(mrUrl),
  mrs: () => boardOwnMrFacts(cache.peek()?.mrs ?? []),
  now: Date.now,
  onChange: () => sseNudge(),
});

function boardOwnMrFacts(mrs: BoardMR[]) {
  return mrs.flatMap(m =>
    m.webUrl ? [ownMrFacts({ ...m, webUrl: m.webUrl })] : []
  );
}

interface ReconcilerView {
  sweptAt: number;
  herdrReachable: boolean;
  executors: ExecutorView[];
}

const EMPTY_RECONCILER_VIEW: ReconcilerView = {
  sweptAt: 0,
  herdrReachable: false,
  executors: [],
};

/** `reconciler:status`: the rt daemon's own executor sweep (SDD
    executor-reconciler, task 12's partner lane). Like every other rt-client
    command, the daemon's pathname IS the command name and success/failure
    rides the `{ok, data}` envelope in the HTTP 200 body, never the HTTP
    status -- an older daemon that doesn't know this command, a down daemon,
    or an envelope missing `executors` all degrade to an empty view rather
    than failing /data.json, the same contract every other daemon read on
    this page already honors. */
async function fetchReconcilerView(): Promise<ReconcilerView> {
  const res = await rtCommand<ReconcilerView>(
    'reconciler:status',
    {},
    { timeoutMs: 5000 }
  );
  if (!res.ok || !res.data || !Array.isArray(res.data.executors)) {
    return EMPTY_RECONCILER_VIEW;
  }
  const view = res.data;
  return {
    sweptAt: typeof view.sweptAt === 'number' ? view.sweptAt : 0,
    herdrReachable: view.herdrReachable === true,
    executors: view.executors,
  };
}

// Optional peer relay. Peering needs this Mac to be in a team and a token;
// without either it stays unstarted and every peer feature (publish, poll,
// /nudge) is off. The runtime is startable later too, so joining needs no
// restart.
const inTeam = (): boolean => listOrgs().length > 0;
const peerDeps = boardMaterializeDeps(line => console.error(line));
let sealedNudge: ReturnType<typeof setTimeout> | null = null;
const sealedReader = createSealedReader({
  open: a => textOpen(a, { retryBudgetMs: 0 }),
  // Opening runs in bursts, and each nudge re-reads the whole board.
  changed: () => {
    sealedNudge ??= setTimeout(() => {
      sealedNudge = null;
      sseNudge();
    }, RELAY_COALESCE_MS);
  },
  now: Date.now,
});
const peering = makePeering({
  makeClient: makeSwitchboardClient,
  deps: peerDeps,
  asksEnabled: asksOn,
  room: {
    facts: () => {
      const self = sealDeps.self();
      return ownStatus({
        self,
        snapshot: cache.peek(),
        now: Date.now(),
        count: mrs =>
          reviewsOnPlate({
            self: self ?? '',
            mrs,
            reviews: readReviewStates().values(),
            asks: readNudges(),
          }),
        // The daemon decides what may be shared, so null covers both.
        usage: async () => {
          const r = await usageLevel({ timeoutMs: 3_000, retryBudgetMs: 0 });
          if (!r.ok || !r.data || r.data.reading) return 'unknown';
          return r.data.level;
        },
      });
    },
    recipients: enrolled =>
      roomRecipients({
        orgMembers: config.orgMembers ?? [],
        self: sealDeps.self() ?? '',
        enrolled,
      }),
    seal: (status, to) => sealRoomStatus(sealDeps, to, status, Date.now()),
  },
  onTick: async () => {
    if (!asksOn()) await declineWhileOff(declineDeps());
    else await expireStaleAsks(declineDeps(), Date.now());
  },
});
// Fire-and-forget: the daemon round trips must not hold up Bun.serve below.
// Writer only: the runtime's tick publishes this board's state and writes
// back what it polls, both of which belong to one process per state root.
if (inTeam())
  void startPeeringWhenTokenLoads({
    peering,
    url: config.switchboard.url,
    wanted: () => writer,
    loadToken: async () => switchboardToken.note(await getSwitchboardToken()),
  });

/** Send what's queued without making the caller wait on the relay. Anything
    still queued goes out on the next tick, so a failure here only costs
    latency -- it's logged, never thrown, since nothing awaits this. */
function kickOutbox(client: SwitchboardClient): void {
  void drainOutbox(d => client.publish(d)).catch(err => {
    console.error(
      `peer: outbox drain failed: ${err instanceof Error ? err.message : err}`
    );
  });
}

/** A config that will not parse must not 500 the ask routes or blank the
    board's payload. */
function triageConfigOrDefault(): TriageConfig {
  try {
    return loadTriageConfig();
  } catch {
    return parseTriageBlock({});
  }
}

function asksOn(): boolean {
  try {
    return loadPeerAsksConfig().enabled;
  } catch {
    return true;
  }
}

const sealDeps: SealDeps = {
  // A person waits on this, and the message goes without its text meanwhile.
  seal: a => textSeal(a, { timeoutMs: 10_000, retryBudgetMs: 3_000 }),
  self: () => peerUsername(config.defaultMember),
};

const prepareOutcome = outcomePreparer(sealDeps, draft => {
  enqueueOutbox(draft);
  void peering.tickNow();
});
const publishOutcome = outcomePublisher(prepareOutcome);

/** The slice of the ask deps that needs no board snapshot, so the peer tick
    can decline waiting asks without touching GitLab. */
function declineDeps(): Pick<
  AskActionDeps,
  'readNudges' | 'markNudgeHandled' | 'publishOutcome'
> {
  return {
    readNudges: () => readNudges(),
    markNudgeHandled: (id, result, reason, opts) =>
      markNudgeHandled(id, result, reason, getStateDb(), Date.now(), opts),
    publishOutcome,
  };
}

/** What the accept, decline and always-allow routes act through. The snapshot
    is the caller's, so the own-MR guard answers from what it just rendered. */
function askDeps(snapshot: { mrs: BoardMR[] }): AskActionDeps {
  return {
    asksOn,
    ...declineDeps(),
    prepareOutcome,
    readReviewStates: () => readReviewStates(),
    readRespondStates: () => readRespondStates(),
    isOwnMr: mrUrl => {
      const mr = snapshot.mrs.find(m => m.webUrl === mrUrl);
      return mr ? ownedHere(mr) : false;
    },
    launchAsk: makeAskLauncher(config),
    cfg: triageConfigOrDefault(),
    now: Date.now,
  };
}

type AskCardData = Omit<AskView, 'handled'> & {
  fromName?: string;
  handled?: NonNullable<AskView['handled']> & { reasonText?: string };
};

function asksPayload(snapshot: { mrs: BoardMR[] }, now: number = Date.now()) {
  const cfg = triageConfigOrDefault();
  const card = (v: AskView): AskCardData => {
    const mr = snapshot.mrs.find(m => m.webUrl === v.mrUrl);
    const title = v.title ?? mr?.title;
    const sourceBranch = v.sourceBranch ?? mr?.sourceBranch;
    const fromName = reviewerDisplayName(v.from, config.members, memberNames);
    const h = v.handled;
    const skipped =
      h && !h.declined && (h.result === 'rejected' || h.result === 'expired');
    return {
      ...v,
      ...(fromName ? { fromName } : {}),
      ...(title ? { title } : {}),
      ...(sourceBranch ? { sourceBranch } : {}),
      ...(h && skipped && h.reason
        ? {
            handled: {
              ...h,
              reasonText: plainReason(h.reason, cfg, {
                iid: v.iid,
                webUrl: v.mrUrl,
              }),
            },
          }
        : {}),
    };
  };
  const inbox = buildAskInbox(readNudges(), now, sealedReader);
  return {
    pending: inbox.pending.map(card),
    history: inbox.history.map(card),
    alwaysAllow: [...loadPeerAsksAlwaysAllow()],
  };
}

function jsonOk(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { 'content-type': 'application/json' },
  });
}

/** Per-MR peer state for the board payload: how peers with a review of this MR
    are getting on, and the nudge this board sent about its own MR. */
interface PeerAttachments {
  peerReviews?: PeerReviewState[];
  sentNudge?: SentNudgeView;
  readyNotice?: { from: string; fromName?: string; receivedAt: number };
}

/** A config that fails to parse also stops the triage pass, so it reads as
    triage being off. */
function triagePassEnabled(): boolean {
  try {
    return loadTriageConfig().enabled;
  } catch {
    return false;
  }
}

/** Fold every peer field onto the MRs, non-mutating. Read from disk per call
    like the review/respond/doctor attachments -- these files are small and a
    request already pays for far more. */
function attachPeerState<T extends { webUrl?: string | null }>(
  mrs: T[],
  now: number = Date.now()
): Array<T & PeerAttachments> {
  const sent = readSentNudges();
  const notices = readReadyNotices();
  return attachPeerReviews(mrs, readPeerReviews(), sealedReader).map(mr => {
    if (!mr.webUrl) return mr;
    const notice = notices.get(mr.webUrl);
    const noticeName = notice
      ? reviewerDisplayName(notice.from, config.members, memberNames)
      : undefined;
    const readyNotice = notice
      ? {
          from: notice.from,
          ...(noticeName ? { fromName: noticeName } : {}),
          receivedAt: notice.receivedAt,
        }
      : undefined;
    const s = sent.get(mr.webUrl);
    const view = s ? sentNudgeView(s, now, sealedReader) : null;
    const reviewerName = s
      ? reviewerDisplayName(s.reviewer, config.members, memberNames)
      : undefined;
    const sentNudge = view
      ? { ...view, ...(reviewerName ? { reviewerName } : {}) }
      : null;
    if (!sentNudge && !readyNotice) return mr;
    return {
      ...mr,
      ...(sentNudge ? { sentNudge } : {}),
      ...(readyNotice ? { readyNotice } : {}),
    };
  });
}

/**
 * Paced discussion-enrichment concurrency (still used by enrichReviewerComments
 * below); fetchTeamMRs itself is one socket read per project now.
 */
const FETCH_CONCURRENCY = 4;

/** fetchTeamMRs' result: the opened MRs plus the aggregated sync facts from
    every project read, for the caller to fold into the snapshot. `tags` is
    every tagged MR's codeowner sections, keyed by pr.id, for buildBoard to
    intersect against the configured tabs. `windows` is each project's rt
    sync window, keyed by project path, for buildBoard's stale cutoff. */
interface TeamMRsResult {
  prs: PullRequest[];
  dataSyncedAt: number | null;
  scopeUncovered: string[];
  scopeWindowDays: number | null;
  scopeUncoveredSections: string[];
  scopeKnownSections: string[] | null;
  syncError: BoardSyncError | null;
  tags: Map<string, string[]>;
  windows: Map<string, number>;
}

/**
 * Every mapped project's opened MRs from the rt daemon's project store —
 * one socket read per project, no forge traffic. A missing mapping or a
 * daemon-side refusal (down, grant missing) throws with the instructive
 * message, which SnapshotCache surfaces as /data.json's fetchError.
 * `force` is the manual-refresh path (the refresh button, spec §6). It asks
 * the daemon to sync before answering, unconditionally: a store can report
 * source "events" while still hours stale, so trusting the source to decide
 * whether to force was wrong. Forced syncs are cheap deltas, not full syncs.
 *
 * This is the only read that declares demand: it means "everything this
 * client needs" (the whole configured roster), so the daemon can size its
 * sync to cover it. fetchMemberMRs deliberately doesn't -- a one-member
 * demand would tell the daemon the roster is just that member.
 */
async function fetchTeamMRs(force = false): Promise<TeamMRsResult> {
  const byId = new Map<string, PullRequest>();
  const tags = new Map<string, string[]>();
  const errors: string[] = [];
  const reads: SyncScopeRead[] = [];
  const windows = new Map<string, number>();
  const demand = boardDemand(config, port);
  for (const projectPath of config.projects) {
    const repoId = daemonRepoField(config, projectPath);
    if (!repoId) {
      errors.push(noRepoIdentity(config, projectPath));
      continue;
    }
    const res = await readProjectMRs(repoId, force ? 0 : undefined, {}, demand);
    if (!res.ok || !res.data) {
      errors.push(`${projectPath}: ${res.error ?? 'empty daemon response'}`);
      continue;
    }
    reads.push({
      syncedAt: res.data.syncedAt,
      scope: res.data.scope,
      syncError: res.data.syncError,
    });
    if (res.data.scope) windows.set(projectPath, res.data.scope.windowDays);
    for (const entry of Object.values(res.data.mrs)) {
      if (entry.pr.state !== 'opened') continue;
      byId.set(entry.pr.id, entry.pr);
      if (entry.codeownerSections?.length)
        tags.set(entry.pr.id, entry.codeownerSections);
    }
  }
  if (errors.length) throw new Error(joinErrors(errors));
  return {
    prs: [...byId.values()],
    ...aggregateSyncScope(reads, config.forge.kind),
    tags,
    windows,
  };
}

/** Author string for a herdr tab label: the display name, else the username. */
function mrAuthorLabel(mr: BoardMR): string {
  return mr.author.name ?? mr.author.username;
}

function resolveLaunchSkillFor(
  kind: BoardSkillKind,
  mrUrl: string,
  tabId: string | undefined
): string {
  return resolveLaunchSkill(kind, mrUrl, config, packForLaunch(config, tabId));
}

/** The board tabs a doctor launch on this MR reaches a domain skill from.
    Every MR of a project gets the same answer, so `memo` reads each
    project's pack files once per request. */
function doctorTabs(
  webUrl: string | null | undefined,
  memo: Map<string, string[]>
): string[] {
  const project = webUrl ? projectPathFromWebUrl(webUrl, config) : null;
  if (!project) return [];
  let tabs = memo.get(project);
  if (!tabs) {
    tabs = doctorSkillTabs(project, config, [
      ...config.tabs.map(t => t.id),
      NEEDS_ME_TAB.id,
    ]);
    memo.set(project, tabs);
  }
  return tabs;
}

/** `pack` for a LaunchPaneOpts/ReReviewCtx: absent rather than null when none applies. */
function launchPack(tabId: string | undefined): string | undefined {
  return packForLaunch(config, tabId) ?? undefined;
}

function reopenLane(
  launched: string | undefined,
  asking: string | undefined
): { boardTabId: string; pack: string | undefined } {
  const boardTabId = laneBoardTab(launched, asking);
  return { boardTabId: boardTabId ?? '', pack: launchPack(boardTabId) };
}

/**
 * Refine each MR's comment signal by fetching its discussions: reviewer threads
 * (with status) and general comments, minus bots/linkbacks. Fetched for EVERY
 * open MR each refresh — the cheap dashboard query only exposes the unresolved
 * count, which is 0 both for "never commented" and "all resolved", so the only
 * reliable way to detect an all-resolved / generally-commented MR is to fetch its
 * discussions. Paced (once per ~60s snapshot refresh) and best-effort — a failed
 * fetch keeps the coarse fallback (unresolvedThreads).
 */
async function enrichReviewerComments(
  mrs: BoardMR[]
): Promise<Map<string, string>> {
  const ticketTitles = new Map<string, string>();
  const roster = new Set(config.members.map(member => member.username));
  for (let i = 0; i < mrs.length; i += FETCH_CONCURRENCY) {
    const chunk = mrs.slice(i, i + FETCH_CONCURRENCY);
    await Promise.all(
      chunk.map(async m => {
        try {
          if (!m.rtRepo) return;
          const repoId = repoIdentityField(m.rtRepo);
          if (!repoId) return; // keep the coarse fallback — same as any other skip in this loop
          const res = await readDiscussions(repoId, m.iid);
          if (!res.ok || !res.data) return; // keep the coarse fallback
          const detail = { discussions: res.data.discussions } as MRDetail;
          const { threads, comments } = summarizeDiscussions(
            detail,
            m.author.username,
            config.botUsernames
          );
          m.reviewerComments = unresolvedReviewerCount(threads);
          m.threadSummary = threadStatusCounts(threads);
          if (config.defaultMember !== 'all')
            m.myThreads = threadStatusCounts(
              threadsOpenedBy(threads, config.defaultMember)
            );
          m.generalComments = comments.length;
          m.quietReview = hasQuietReview(
            detail,
            comments,
            m.author.username,
            roster
          );
          if (ownedHere(m)) {
            m.reviewerLatches = reviewerLatches(detail, m.author.username);
            if (config.forge.kind === 'github')
              m.reviewerRequests = reviewerRequests(detail, m.author.username);
            m.respondTargets = respondTargets(
              detail,
              m.author.username,
              config.botUsernames
            );
          }
          if (m.webUrl) {
            const title = linkedTicketTitle(
              detail.discussions,
              extractTicketId(m.sourceBranch, m.title)
            );
            if (title) ticketTitles.set(m.webUrl, title);
          }
        } catch {
          // Keep the coarse fallback (unresolvedThreads) for this MR.
        }
      })
    );
  }
  return ticketTitles;
}

// The snapshot and member caches are shared with tunnel requests. Only
// project titles onto the local response after all other joins.
function searchRowsForViewer<T extends { webUrl?: string | null }>(
  rows: T[],
  titles: ReadonlyMap<string, string> | undefined,
  local: boolean
) {
  if (!local || !titles?.size) return rows;
  return rows.map(row => {
    const ticketTitle = row.webUrl && titles.get(row.webUrl);
    return ticketTitle ? { ...row, ticketTitle } : row;
  });
}

/** This MR's discussions, from the daemon store the snapshot refresh uses. */
async function readLatchDetail(mr: BoardMR): Promise<MRDetail | null> {
  if (!mr.rtRepo) return null;
  const repoId = repoIdentityField(mr.rtRepo);
  if (!repoId) return null;
  const res = await readDiscussions(repoId, mr.iid);
  if (!res.ok || !res.data) return null;
  return { discussions: res.data.discussions } as MRDetail;
}

/** The triage claim, after a few short retries: a live holder mid-pass is
    rare enough that refusing beats risking a silent lost write. */
async function claimTriageMemory(): Promise<string | false> {
  let claimed: string | false = false;
  for (let attempt = 0; attempt < 5 && claimed === false; attempt++) {
    claimed = tryClaimCron(Date.now());
    if (claimed === false) await new Promise(r => setTimeout(r, 100));
  }
  return claimed;
}

/** Clears an MR's handoffs once a doctor launch has resolved, so a launch
    that fails leaves the edge with the worker it was handed to. Never
    rejects: it runs detached, and an unhandled rejection exits the server. */
async function clearHandoffsAfterLaunch(mrUrl: string): Promise<void> {
  try {
    if (!readMemory().mrs[mrUrl]?.handoffs) return;
    const claimed = await claimTriageMemory();
    if (claimed === false) {
      console.error(
        `doctor launch: triage busy, handoffs on ${mrUrl} not cleared`
      );
      return;
    }
    try {
      clearHandoffs(mrUrl);
    } finally {
      releaseCron(claimed);
    }
  } catch (err) {
    console.error(
      `doctor launch: clearing handoffs on ${mrUrl} failed: ${err instanceof Error ? err.message : err}`
    );
  }
}

/** POST /doctor with ring: hands what is wrong with the MR right now (never
    which button was clicked) to the live work run that owns it, its own
    else an ancestor's, in place of a doctor. Only delivered frames are
    recorded; an undelivered kind stays for the next triage pass. */
async function ringActiveWorker(
  mr: BoardMR & { webUrl: string },
  boardMrs: BoardMR[],
  mode: 'rebase' | undefined
): Promise<Response> {
  const kinds: HandoffKind[] = [];
  if (mode !== 'rebase' && mr.pipelineState === 'failed')
    kinds.push('pipeline-red');
  if (mr.blockers.needsRebase || mr.blockers.hasConflicts)
    kinds.push('needs-rebase');
  if (kinds.length === 0)
    return new Response(`nothing on this ${boardNoun()} needs the worker`, {
      status: 409,
    });
  const doctor = readDoctorStates().get(mr.webUrl);
  if (doctor && DOCTOR_IN_FLIGHT.has(doctor.status))
    return new Response(`a doctor is already running on this ${boardNoun()}`, {
      status: 409,
    });
  const io = ownerIo();
  const runs = await io.listRuns();
  if (runs === null)
    return new Response('could not read runs from the daemon', {
      status: 503,
    });
  const found = await firstOwnerAlong(
    ownerSteps(boardOwnMrFacts(boardMrs), mr.webUrl, io.repoSlugForMr),
    runs,
    io.probe
  );
  if (!found)
    return new Response(`no work run is active on this ${boardNoun()}`, {
      status: 409,
    });
  const { owner, step } = found;
  const pipelineId = mr.pipeline ? numericPipelineId(mr.pipeline.id) : null;
  const target = { iid: mr.iid, targetBranch: mr.targetBranch, pipelineId };
  // Held across the ring too, so no frame goes out without its record.
  const claimed = await claimTriageMemory();
  if (claimed === false)
    return new Response('triage is busy, try again', { status: 503 });
  try {
    const delivered: HandoffKind[] = [];
    for (const kind of kinds) {
      if (await io.ring(owner.session, ringText(frameFor(step, kind, target))))
        delivered.push(kind);
    }
    if (delivered.length === 0)
      return new Response("the worker's session did not answer", {
        status: 409,
      });
    const at = Date.now();
    for (const kind of delivered) {
      writeHandoff(mr.webUrl, kind, handoffFrom(owner, step, pipelineId, at), {
        markHandled: { pipelineId },
      });
    }
  } finally {
    releaseCron(claimed);
  }
  return Response.json({ ok: true, rung: true, runId: owner.runId });
}

/** A body names its MR twice, by url and by iid; the url found it, so an iid
    that disagrees is refused rather than acted on. */
function iidMismatch(
  parsed: { mrUrl: string; iid: number },
  mr: BoardMR
): Response | null {
  return parsed.iid === mr.iid
    ? null
    : new Response(`iid ${parsed.iid} does not match ${parsed.mrUrl}`, {
        status: 400,
      });
}

/** The board's noun in a reply a person reads; a GitLab board keeps MR. */
const boardNoun = () => mrNoun(config.forge.kind);
const boardNouns = () => mrNouns(config.forge.kind);

/** The one refusal every author-only route answers with when the MR is not
    the seat's; null when it is. An "all" board owns nothing, so it refuses
    everything. */
function requireOwnMr(mr: BoardMR): Response | null {
  return ownedHere(mr)
    ? null
    : new Response(`not your ${boardNoun()}`, { status: 403 });
}

function githubRepoName(mr: BoardMR): string | null {
  return mr.rtRepo ? repoIdentityField(mr.rtRepo) : null;
}

const noRtRepo = () => `this ${boardNoun()} has no rt repo`;

type DraftWrite =
  | { ok: true; title?: string; recovered?: boolean; verified?: false }
  | { ok: false; error: string; response: Response };

const draftRefusal = (error: string, status: number): DraftWrite => ({
  ok: false,
  error,
  response: new Response(error, { status }),
});

/** Flip one MR between draft and ready. On GitLab there is no draft flag:
    the draft state IS the title prefix, so rewriting the title is the whole
    operation, both directions. GitHub toggles its flag through the daemon. */
async function setDraftFor(mr: BoardMR, draft: boolean): Promise<DraftWrite> {
  if (config.forge.kind === 'github') {
    const repoName = githubRepoName(mr);
    if (!repoName) return draftRefusal(noRtRepo(), 400);
    const result = await githubSetDraft(repoName, mr.iid, draft);
    if (result.kind !== 'done')
      return {
        ok: false,
        error: result.reason,
        response: githubWriteFailure(result),
      };
    return { ok: true };
  }
  const path = projectPathFromWebUrl(mr.webUrl!, config);
  if (!path)
    return draftRefusal(
      `could not derive a project path from "${mr.webUrl}"`,
      400
    );
  const result = await gitlabSetDraft(gitlab, path, mr.iid, draft, message =>
    console.error(
      `draft update failed for !${mr.iid} (draft=${draft}): ${message}`
    )
  );
  if (result.kind === 'failed')
    return draftRefusal(`gitlab update failed: ${result.message}`, 502);
  return {
    ok: true,
    title: result.title,
    recovered: result.recovered,
    verified: result.verified,
  };
}

/** MRs a /ready is running for: a one-click action, so a double click must
    not post the review request twice. */
const readyRunning = new Set<string>();

async function addLabelsFor(
  mr: BoardMR,
  labels: string[]
): Promise<StepOutcome> {
  if (config.forge.kind === 'github') {
    const repoName = githubRepoName(mr);
    if (!repoName) return { ok: false, error: noRtRepo() };
    const result = await githubAddLabels(repoName, mr.iid, labels);
    return result.kind === 'done'
      ? { ok: true }
      : { ok: false, error: result.reason };
  }
  const path = projectPathFromWebUrl(mr.webUrl!, config);
  if (!path)
    return {
      ok: false,
      error: `could not derive a project path from "${mr.webUrl}"`,
    };
  const result = await gitlabAddLabels(gitlab, path, mr.iid, labels, message =>
    console.error(`label update failed for !${mr.iid}: ${message}`)
  );
  return result.kind === 'done'
    ? { ok: true }
    : { ok: false, error: `gitlab update failed: ${result.message}` };
}

/** Reviewer writes go through the daemon on both forges; on GitLab a team
    request comes back as the daemon's refusal, a failed step. */
async function reviewerWriteFor(
  mr: BoardMR,
  write: (repoName: string) => Promise<GithubWriteResult>
): Promise<StepOutcome> {
  const repoName = githubRepoName(mr);
  if (!repoName) return { ok: false, error: noRtRepo() };
  const result = await write(repoName);
  return result.kind === 'done'
    ? { ok: true }
    : { ok: false, error: result.reason };
}

function githubWriteFailure(
  result: Exclude<GithubWriteResult, { kind: 'done' }>
): Response {
  switch (result.kind) {
    case 'refused':
      return Response.json({ reason: result.reason }, { status: 409 });
    case 'unanswered':
      return Response.json({ reason: result.reason }, { status: 504 });
  }
}

/** Each MR with the channel `/slack/post` would send it to. */
/** Every per-row join the board serves. The full snapshot and the member
    refresh both go through here: the client replaces a member's rows
    wholesale on each 15s poll, so a join made on only one path blinks out. */
function canonical(reactions: string[]): string[] {
  return canonicalReactions(
    reactions,
    config.slack.emoji,
    config.slack.emojiAliases
  );
}

function canonicalMarks<
  T extends { reactions?: string[]; reactedBy?: ReactedBy },
>(post: T): T {
  return {
    ...post,
    ...(post.reactions ? { reactions: canonical(post.reactions) } : {}),
    ...(post.reactedBy
      ? {
          reactedBy: canonicalReactedBy(
            post.reactedBy,
            config.slack.emoji,
            config.slack.emojiAliases
          ),
        }
      : {}),
  };
}

/** Every join a served row carries, then the four code results on top. */
async function withRowState(mrs: BoardMR[], slackEnabled = false) {
  const joined = await joinRowState(mrs);
  const { mrs: coded, ...code } = await attachCode(
    codeRunner,
    joined.mrs,
    codeCtx({ me: actingSeat(), members: config.members }),
    { slackEnabled }
  );
  return { mrs: coded, orphans: joined.orphans, ...code };
}

function responseKey(mr: BoardMR) {
  const url = mr.webUrl ?? '';
  return {
    repo: resolveLaunchRepo(
      mr.rtRepo,
      config.forge.host,
      projectPathFromWebUrl(url, config) ?? '',
      url
    ),
    iid: mr.iid,
  };
}
async function joinRowState(mrs: BoardMR[]) {
  const [reconciler, owners] = await Promise.all([
    fetchReconcilerView(),
    FIXTURE_DIR ? Promise.resolve([]) : projections(mrs.map(responseKey)),
  ]);
  const doctorTabsMemo = new Map<string, string[]>();
  const withReviewState = attachDoctors(
    attachRespondRounds(
      attachResponds(
        attachReviews(mrs, readReviewStates(), latestRounds(), roundOutcomes()),
        readRespondStates()
      ),
      readRespondRounds(),
      readRespondOutcomes()
    ),
    withLiveSyncLogs(readDoctorStates())
  );
  runOwners.poke();
  const memory = readMemory();
  const joined = attachStandDown(
    attachPeerState(
      attachOwnerTeams(
        attachNotes(
          attachDrafts(
            attachOwnerPosts(
              attachOwnerPostsLeft(
                attachSlack(
                  withSlackChannel(
                    attachGates(
                      withReviewState,
                      gateCache,
                      runMrs.links(gateCache.rows())
                    )
                  ),
                  readSlackRefs()
                )
              )
            ),
            heldDraftsByMr(readDrafts())
          ),
          readNotes()
        ),
        {
          directory: config.directory,
          ownTeam: config.ownTeam,
          forge: config.forge.kind,
          posts: mrUrl => readOwnerPosts(mrUrl),
        }
      )
    ),
    memory
  );
  const rows = attachActiveRuns(attachHandoffs(joined, memory), runOwners).map(
    mr => ({
      ...mr,
      ...(mr.slack ? { slack: canonicalMarks(mr.slack) } : {}),
      ...(mr.ownerPosts
        ? { ownerPosts: mr.ownerPosts.map(canonicalMarks) }
        : {}),
      ownerLines: Object.fromEntries(
        (mr.gates ?? [])
          .filter(g => g.kind === 'respond-plan')
          .flatMap(g => {
            const line = gateOwner(g.gateId);
            return line ? [[g.gateId, line]] : [];
          })
      ),
      gates: joinGateExecutors(mr.gates, reconciler.executors),
      doctorSkillTabs: doctorTabs(mr.webUrl, doctorTabsMemo),
      ...withReviewRevision(mr.webUrl, mr.review?.runStartedAt),
    })
  );
  return joinExecutorOrphans(
    attachConsultations(rows, owners),
    reconciler.executors
  );
}

/** The open review gate's revision for the review sheet, spread into the
    MR's row; nothing when the gate superseded none in the lane's current
    run (see review-revision.ts). */
function withReviewRevision(
  mrUrl: string | null | undefined,
  runStartedAt: number | undefined
): {
  reviewRevision?: ReviewRevision;
} {
  if (!mrUrl) return {};
  const reviewRevision = reviewRevisionFor(gateCache, mrUrl, runStartedAt);
  return reviewRevision ? { reviewRevision } : {};
}

function withSlackChannel<T extends BoardMR>(
  mrs: T[]
): Array<T & { slackChannel: string }> {
  return mrs.map(mr => ({ ...mr, slackChannel: channelForMR(config, mr) }));
}

/** The review-request text for these MRs, from the board's Slack templates.
    A header forces the multi rendering even for one MR, since the single
    template has no header line to put it on. */
function mrFacts(m: BoardMR): MrFacts {
  return {
    iid: m.iid,
    title: m.title,
    url: m.webUrl ?? '',
    ticket: m.title.match(/([A-Z]+-\d+)/)?.[1] ?? '',
    author: m.author.username,
    sourceBranch: m.sourceBranch,
    targetBranch: m.targetBranch,
  };
}

function mrPostText(mrs: BoardMR[], header: string | null = null): string {
  const facts = mrs.map(mrFacts);
  return renderPost(
    {
      single: config.slack.singleTemplate,
      multiHeader: config.slack.multiHeader,
      multiItem: config.slack.multiItem,
    },
    facts,
    header
  );
}

/** The MR's Code Owner rules from GitLab's live approval state (GitHub's
    from the daemon), or why they could not be read. */
async function readOwnerRules(
  mr: BoardMR
): Promise<
  | { ok: true; rules: OwnerRule[] }
  | { ok: false; status: number; message: string }
> {
  const projectPath = mr.webUrl
    ? projectPathFromWebUrl(mr.webUrl, config)
    : null;
  const repoName = projectPath ? daemonRepoField(config, projectPath) : null;
  if (!repoName) {
    return {
      ok: false,
      status: 400,
      message: noRepoIdentity(config, `${projectPath ?? mr.webUrl}`),
    };
  }
  if (config.forge.kind === 'github')
    return readGithubOwnerRules(repoName, mr.iid);
  const res = await rtCommand<ForgeGetData>(
    'forge:get',
    {
      repoName,
      path: `projects/:id/merge_requests/${mr.iid}/approval_state`,
    },
    { timeoutMs: 30_000 }
  );
  if (!res.ok || !res.data || res.data.status !== 200) {
    return {
      ok: false,
      status: 502,
      message: `could not read approvals from GitLab: ${res.error ?? `status ${res.data?.status ?? 'unknown'}`}`,
    };
  }
  if (res.data.truncated) {
    return {
      ok: false,
      status: 502,
      message: "GitLab's approval answer for this MR is too large to read",
    };
  }
  return { ok: true, rules: ownerRulesFromApprovalState(res.data.body) };
}

let ownerTeamsRefreshing = false;

/** Keeps each of the seat's own MRs' owning teams current for the ask
    picker. Off the request path, one pass at a time, and only while this
    board peers: without peers there is nobody on another team to ask. */
function refreshOwnerTeamsInBackground(mrs: BoardMR[]): void {
  if (ownerTeamsRefreshing || !peering.current()) return;
  const own = mrs.filter(ownedHere);
  if (own.length === 0) return;
  ownerTeamsRefreshing = true;
  void refreshOwnerTeams(own, {
    readRules: async mr => {
      const read = await readOwnerRules(mr);
      return read.ok ? read.rules : null;
    },
  })
    .catch(err =>
      console.error(
        `owner teams refresh failed: ${err instanceof Error ? err.message : err}`
      )
    )
    .finally(() => {
      ownerTeamsRefreshing = false;
    });
}

let reReviewRequesting = false;
let reReviewSnapshot: BoardMR[] | null = null;

/** GitHub only: GitLab's own latch resolve is the whole ask there. Writer
    only, since a read-only board sharing the state root would send the same
    ask again. One pass at a time, once per fresh snapshot: /data.json serves
    the cached one on every client poll. */
function sendReReviewRequestsInBackground(mrs: BoardMR[]): void {
  if (config.forge.kind !== 'github' || !writer || reReviewRequesting) return;
  if (mrs === reReviewSnapshot) return;
  const self = forgeSelf.get();
  if (!self) return;
  const own = mrs.filter(ownedHere);
  if (own.length === 0) return;
  reReviewSnapshot = mrs;
  reReviewRequesting = true;
  void sendReReviewRequests(own, {
    self,
    forge: config.forge.kind,
    verify: async (repoName, mr) =>
      (await githubLatchSelf(
        're-request',
        mr.webUrl ?? '',
        mr.iid,
        repoName
      )) !== null,
  })
    .catch(err =>
      console.error(
        `re-request step failed: ${err instanceof Error ? err.message : err}`
      )
    )
    .finally(() => {
      reReviewRequesting = false;
    });
}

/** Which Code Owner channels this MR would post to right now, from GitLab's
    live approval state, plus the id of every channel Slack lists. A Response
    is the refusal to send back. */
async function ownersPostPlan(
  mr: BoardMR,
  slackToken: string
): Promise<
  | {
      plan: OwnersPostPlan;
      channels: Map<string, ListedChannel>;
      unchecked: string[];
    }
  | Response
> {
  const projectPath = mr.webUrl
    ? projectPathFromWebUrl(mr.webUrl, config)
    : null;
  if (!projectPath || !codeownerSlackOn(config, projectPath)) {
    return new Response('code owner posts are not turned on for this repo', {
      status: 400,
    });
  }
  const read = await readOwnerRules(mr);
  if (!read.ok) return new Response(read.message, { status: read.status });
  let channels: Map<string, ListedChannel>;
  try {
    channels = await listChannels(slackToken);
  } catch (err) {
    return new Response(
      `could not list Slack channels: ${err instanceof Error ? err.message : err}`,
      { status: 502 }
    );
  }
  const rules = read.rules;
  const posted = Object.fromEntries(
    Object.entries(readOwnerPosts(mr.webUrl!)).map(([channel, post]) => [
      channel,
      post.permalink,
    ])
  );
  const first = planOwnersPost(rules, {
    posted,
    slack: channels,
    ownChannels: config.ownChannels ?? [],
  });
  // A request someone posted by hand counts as posted. When a channel cannot
  // be read it is still offered, and the preview says it went unchecked.
  const unchecked: string[] = [];
  for (const { channel } of first.channels) {
    try {
      const found = await findOwnerPost(slackToken, channel, mr.webUrl!);
      if (found) posted[channel] = found.permalink;
    } catch (err) {
      console.warn(`board: could not read #${channel} for ${mr.webUrl}`, err);
      unchecked.push(channel);
    }
  }
  return {
    plan: planOwnersPost(rules, {
      posted,
      slack: channels,
      ownChannels: config.ownChannels ?? [],
    }),
    channels,
    unchecked,
  };
}

/** Whether the MR's review request is already in the team channel, by the
    ref the board keeps or, failing that, a fresh look at the channel. A
    failed look reads as not posted: the post itself checks again. */
async function teamThread(
  mr: BoardMR,
  slackToken: string
): Promise<{ channel: string; posted: boolean; permalink?: string }> {
  const channel = channelForMR(config, mr);
  let ref = readSlackRefs().get(mr.webUrl!);
  if (ref?.status !== 'found') {
    try {
      ref = await resolveSlackRef(slackToken, channel, mr.webUrl!, mr.iid);
    } catch (err) {
      console.warn(`board: could not read #${channel} for ${mr.webUrl}`, err);
    }
  }
  return ref?.status === 'found'
    ? { channel, posted: true, permalink: ref.permalink }
    : { channel, posted: false };
}

type ReviewRequestResult =
  | { kind: 'linked'; permalink?: string }
  | { kind: 'already'; refs: string[] }
  | { kind: 'posted'; posted: number; permalink?: string }
  | { kind: 'failed'; step: 'resolve' | 'post'; error: string };

/** Post the review request for these MRs to the team channel and pin a slack
    ref to the new message so reactions target it. An MR whose request is
    already in the channel is never posted again: one MR links to the message
    it found, several are refused. */
async function postReviewRequest(
  slackToken: string,
  picked: BoardMR[],
  targetChannel: string,
  header: string | null,
  textOverride?: string
): Promise<ReviewRequestResult> {
  const urls = picked.map(m => m.webUrl!);
  // Refused, not queued: the post already running is the one the person
  // asked for, and a second check would race it.
  if (urls.some(u => reviewPostsRunning.has(u)))
    return {
      kind: 'failed',
      step: 'post',
      error: `a review request for this ${boardNoun()} is already being posted`,
    };
  for (const u of urls) reviewPostsRunning.add(u);
  try {
    return await postReviewRequestOnce(
      slackToken,
      picked,
      targetChannel,
      header,
      textOverride
    );
  } finally {
    for (const u of urls) reviewPostsRunning.delete(u);
  }
}

/** MRs whose review request is being posted, by any caller: the existing
    message check and the post are separate awaits. */
const reviewPostsRunning = new Set<string>();

async function postReviewRequestOnce(
  slackToken: string,
  picked: BoardMR[],
  targetChannel: string,
  header: string | null,
  textOverride?: string
): Promise<ReviewRequestResult> {
  const existingRefs = readSlackRefs();
  const toResolve = picked.filter(
    m => existingRefs.get(m.webUrl!)?.status !== 'found'
  );
  const freshlyFound: Array<{ mr: BoardMR; permalink?: string }> = [];
  try {
    for (const m of toResolve) {
      const ref = await resolveSlackRef(
        slackToken,
        targetChannel,
        m.webUrl!,
        m.iid
      );
      if (ref.status === 'found')
        freshlyFound.push({ mr: m, permalink: ref.permalink });
    }
  } catch (err) {
    return {
      kind: 'failed',
      step: 'resolve',
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const already = [
    ...picked.filter(m => existingRefs.get(m.webUrl!)?.status === 'found'),
    ...freshlyFound.map(f => f.mr),
  ];
  if (already.length) {
    if (picked.length > 1)
      return { kind: 'already', refs: already.map(m => mrRef(m)) };
    return {
      kind: 'linked',
      permalink:
        freshlyFound[0]?.permalink ??
        existingRefs.get(picked[0]!.webUrl!)?.permalink,
    };
  }
  try {
    const refs = await postToSlack(
      slackToken,
      targetChannel,
      textOverride ?? mrPostText(picked, header),
      picked.map(m => ({ webUrl: m.webUrl!, iid: m.iid }))
    );
    return {
      kind: 'posted',
      posted: refs.length,
      permalink: refs[0]?.permalink,
    };
  } catch (err) {
    return {
      kind: 'failed',
      step: 'post',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** A team that truly has no review channel refuses on every menu open, so the
    recheck reloads at most once per window. BOARD_REVIEW_RECHECK_MS is the
    test seam. */
const REVIEW_RECHECK_MS = Number(process.env.BOARD_REVIEW_RECHECK_MS ?? 30_000);
let lastReviewRecheckAt = 0;

/** Resolves a review channel, reloading config when none is found:
    the team directory can land after boot (a setup migration, a team pull)
    with no write through this board to reload it. */
function withReviewChannel<T>(
  resolve: () => T,
  found: (value: T) => boolean
): T {
  const first = resolve();
  if (found(first) || FIXTURE_DIR) return first;
  const now = Date.now();
  if (now - lastReviewRecheckAt < REVIEW_RECHECK_MS) return first;
  lastReviewRecheckAt = now;
  reloadConfig('no review channel, rechecking the team directory');
  return resolve();
}

/** Confirms run one at a time per MR: the plan is read before the posts and
    the record is written after each, so two at once would both post. */
const ownerPostsRunning = new Set<string>();

/** The preview when `request` is null; otherwise posts the team request when
    `team` is set and to each of `channels`, every one of which must be on
    offer in the plan rebuilt here. What was offered and not posted is kept,
    so the menu can offer the rest. */
async function ownersPreviewOrPost(
  mr: BoardMR,
  slackToken: string,
  request: { team?: unknown; channels?: unknown; texts?: unknown } | null
): Promise<Response> {
  if (!withReviewChannel(() => channelForMR(config, mr), Boolean))
    return new Response(NO_REVIEW_CHANNEL, { status: 400 });
  const planned = await ownersPostPlan(mr, slackToken);
  if (planned instanceof Response) return planned;
  const team = await teamThread(mr, slackToken);
  const defaultText = mrPostText([mr]);
  const { plan } = planned;
  const ownerText = (c: { channel: string; sections: string[] }) =>
    withOwnerPrefix(
      renderOwnerPrefix(
        config.slack.ownerPrefix,
        mrFacts(mr),
        c.sections.map(s => sectionLabel(s, c.channel)).join(', ')
      ),
      defaultText
    );
  if (request === null) {
    const direct =
      !team.posted &&
      plan.channels.length === 0 &&
      plan.skipped.every(
        s => s.reason === 'approved' || s.reason === 'already-posted'
      );
    return Response.json({
      text: defaultText,
      ...plan,
      channels: plan.channels.map(c => ({ ...c, text: ownerText(c) })),
      team,
      direct,
      unchecked: planned.unchecked,
    });
  }
  const offered = new Set(plan.channels.map(c => c.channel));
  const channels = request.channels ?? [];
  const wantsTeam = request.team === true;
  if (
    !Array.isArray(channels) ||
    !channels.every(c => typeof c === 'string' && offered.has(c)) ||
    new Set(channels).size !== channels.length ||
    (wantsTeam && team.posted) ||
    (!wantsTeam && channels.length === 0)
  ) {
    return new Response(
      `post the team request${team.posted ? ' (already posted)' : ''} and/or one or more of: ${[...offered].join(', ') || '(none to post to)'}`,
      { status: 400 }
    );
  }
  const texts = request.texts ?? {};
  if (typeof texts !== 'object' || Array.isArray(texts))
    return new Response('texts must name a message per channel', {
      status: 400,
    });
  const written = (channel: string): string | undefined => {
    const t = (texts as Record<string, unknown>)[channel];
    return typeof t === 'string' ? t.trim() : undefined;
  };
  for (const channel of [...(wantsTeam ? [team.channel] : []), ...channels]) {
    const t = (texts as Record<string, unknown>)[channel];
    if (t !== undefined && (typeof t !== 'string' || !t.trim()))
      return new Response(`the message for #${channel} is empty`, {
        status: 400,
      });
    // The board finds a channel's post, and its reactions, by this link, so
    // an edit may not drop it; a template without one never had it.
    const unedited =
      channel === team.channel
        ? defaultText
        : ownerText(plan.channels.find(c => c.channel === channel)!);
    if (
      typeof t === 'string' &&
      unedited.includes(mr.webUrl!) &&
      !t.includes(mr.webUrl!)
    )
      return new Response(
        `the message for #${channel} has no link to the ${boardNoun()}`,
        { status: 400 }
      );
  }
  const posted: Array<{
    channel: string;
    permalink: string;
    team?: true;
    linked?: true;
  }> = [];
  const failed: Array<{ channel: string; error: string }> = [];
  if (wantsTeam) {
    const result = await postReviewRequest(
      slackToken,
      [mr],
      team.channel,
      null,
      written(team.channel)
    );
    if (result.kind === 'posted' || result.kind === 'linked')
      posted.push({
        channel: team.channel,
        permalink: result.permalink ?? '',
        team: true,
        ...(result.kind === 'linked' ? { linked: true as const } : {}),
      });
    else
      failed.push({
        channel: team.channel,
        error: result.kind === 'failed' ? result.error : 'already posted',
      });
  }
  for (const name of channels as string[]) {
    try {
      const sent = await postToOwnerChannel(
        slackToken,
        { name, id: planned.channels.get(name)!.id },
        written(name) ??
          ownerText(plan.channels.find(c => c.channel === name)!),
        mr.webUrl!
      );
      posted.push({ channel: name, permalink: sent.permalink });
    } catch (err) {
      failed.push({
        channel: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const sent = new Set(posted.map(p => p.channel));
  const left = [...(team.posted ? [] : [team.channel]), ...offered].filter(
    c => !sent.has(c)
  );
  persistOrWarn('owner posts left write', () =>
    writeOwnerPostsLeft(mr.webUrl!, left)
  );
  return Response.json(
    { posted, failed },
    { status: posted.length > 0 || failed.length === 0 ? 200 : 502 }
  );
}

/** The seat authored it and, once the GitLab token's user is known (the
    identity /doctor and triage cache), so did that user: a seat set to
    someone else's name never borrows their MRs. */
function ownedHere(mr: BoardMR): boolean {
  return isOwnMr(mr, actingSeat());
}

/** The name the board shows for its own user, said the way the band says a
    person inline: the first name. */
function ownName(mr: BoardMR): string {
  const seat = actingSeat() ?? mr.author.username;
  const full = memberNames.get(seat) || mr.author.name?.trim() || seat;
  return full.split(/\s+/)[0]!;
}

const remindReviewer = createReminder({
  forge: () => config.forge.kind,
  peerReview: (mrUrl, reviewer) =>
    getKvValue<PeerReviewState | undefined>(
      PEER_REVIEW_NS,
      peerReviewKey(mrUrl, reviewer),
      undefined
    ),
  mr: async mrUrl => {
    const mr = (await cache.get()).mrs.find(m => m.webUrl === mrUrl);
    return mr?.webUrl
      ? {
          author: ownName(mr),
          iid: mr.iid,
          title: mr.title,
          webUrl: mr.webUrl,
          ...(mr.provider ? { provider: mr.provider } : {}),
        }
      : undefined;
  },
  slackIdFor: reviewer => slackMatch.ids.get(reviewer),
  sendDm: async (userId, text) => {
    try {
      const res = await chatSlackDm({ userId, text });
      if (res.ok) return { ok: true };
      const message = res.error ?? 'the Slack DM failed';
      return isDaemonTimeout(res.error)
        ? { ok: false, message, maybeSent: true }
        : { ok: false, message };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
        ...(err instanceof Error && err.name === 'TimeoutError'
          ? { maybeSent: true as const }
          : {}),
      };
    }
  },
  markReminded: markPeerReviewReminded,
  now: Date.now,
});

const forgeSelf = createForgeSelf({
  forge: () => config.forge.kind,
  fixture: !!FIXTURE_DIR,
  memoryUsername: () => readMemory().identity?.username ?? null,
  teamUsername: () => activeTeam().username,
});

/** The GitHub latch identity for one PR's repo, once the daemon's login is
    confirmed to be it; null, logged (and audited on a mismatch), otherwise. */
async function githubLatchSelf(
  step: string,
  mrUrl: string,
  iid: number,
  repoName: string
): Promise<string | null> {
  const self = forgeSelf.get();
  if (!self) {
    console.error(
      `${step} skipped for ${mrUrl}: no forge username is recorded for this team`
    );
    return null;
  }
  if (!repoName) {
    console.error(`${step} skipped for ${mrUrl}: no repo identity`);
    return null;
  }
  const verdict = await verifyLatchIdentity(repoName, self);
  if (verdict.ok) return self;
  console.error(identityMismatchLine(repoName, self, verdict.login));
  appendAudit({
    ts: Date.now(),
    mrUrl,
    iid,
    event: 'latch',
    action: 'identity-mismatch',
    reason: verdict.login ?? 'no login',
  });
  return null;
}

/** A GitHub board with no recorded forge username cannot tell whose seat
    this is, so it owns nothing; the fixture is inert and keeps its seat. */
function seatUnverified(): boolean {
  return (
    !FIXTURE_DIR && config.forge.kind === 'github' && forgeSelf.get() === null
  );
}

function actingSeat(): string | null {
  return seatUnverified()
    ? null
    : effectiveSeat(config.defaultMember, forgeSelf.get());
}

/** A respond or doctor gate is the MR author's to answer; a review gate
    stays with the reviewer who ran it. The kind and MR come from the cached
    gate row and the board snapshot, never the request. A respond or doctor
    gate whose MR is not on the board is refused. */
async function requireGateOwner(
  row: GateRow | undefined
): Promise<Response | null> {
  if (!row) return null;
  const domain = domainForKind(row.kind);
  if (domain !== 'respond' && domain !== 'doctor') return null;
  const url = row.subject.startsWith('mr:')
    ? normalizeMrUrl(row.subject.slice(3))
    : null;
  const mr = url
    ? (await cache.get()).mrs.find(
        m => !!m.webUrl && normalizeMrUrl(m.webUrl) === url
      )
    : undefined;
  return mr
    ? requireOwnMr(mr)
    : new Response(`not your ${boardNoun()}`, { status: 403 });
}

const sendThreadWrite: ThreadWriteSend = (verb, payload) =>
  rtCommand(verb, payload, { timeoutMs: 30_000 });

function threadWriteResponse(result: ThreadWriteResult): Response {
  if (!result.ok) {
    return new Response(JSON.stringify(result), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }
  const { threads, comments } = result;
  return new Response(JSON.stringify({ threads, comments }), {
    headers: { 'content-type': 'application/json' },
  });
}

/** The tabId a signal's launched pane is running in, from whichever of the
    three state stores its kind owns (see closeOnDone). */
const resolveSignalTabId: TabIdResolver = signal => {
  if (signal.kind === 'review')
    return readReviewStates().get(signal.mrUrl)?.tabId;
  if (signal.kind === 'respond')
    return readRespondStates().get(signal.mrUrl)?.tabId;
  return readDoctorStates().get(signal.mrUrl)?.tabId;
};

/** The board's own panes for a gate's MR, newest lane first. A gate's origin
    pane can close while a later review, respond or doctor pane carries on
    the same MR, and "focus pane" should land there. */
function mrLanesForSubject(subject: string): FocusLane[] {
  if (!subject.startsWith('mr:')) return [];
  const mrUrl = subject.slice('mr:'.length);
  try {
    return [
      readReviewStates().get(mrUrl),
      readRespondStates().get(mrUrl),
      readDoctorStates().get(mrUrl),
    ]
      .filter(lane => lane !== undefined)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map(lane => ({ paneId: lane.paneId, tabId: lane.tabId }));
  } catch (err) {
    // The lane is one fallback among three; an unreadable state row must
    // not cost the origin pane or the worktree match.
    console.error(
      `gate focus: lane state unreadable for ${mrUrl}: ${err instanceof Error ? err.message : err}`
    );
    return [];
  }
}

async function livePanesOrNull(): Promise<Array<{
  paneId: string;
  cwd?: string;
}> | null> {
  try {
    const res = await paneList();
    return res.ok && res.data ? res.data.panes : null;
  } catch {
    return null;
  }
}

/** When that same state store was last written, from the same three maps
    resolveSignalTabId reads. */
const resolveSignalUpdatedAt = (signal: AgentSignal): number | undefined => {
  if (signal.kind === 'review')
    return readReviewStates().get(signal.mrUrl)?.updatedAt;
  if (signal.kind === 'respond')
    return readRespondStates().get(signal.mrUrl)?.updatedAt;
  return readDoctorStates().get(signal.mrUrl)?.updatedAt;
};

// "" (falsy), not omitted -- writeReviewState/writeRespondState/writeDoctorState
// all merge patch.tabId ?? prev.tabId, so leaving it out of the patch would
// keep the stale id and the next sweep would re-fire this same close.
const clearSignalTabId: TabIdClearer = signal => {
  if (signal.kind === 'review')
    writeReviewState(reviewFilePath(signal.mrUrl), {
      status: 'done',
      tabId: '',
    });
  else if (signal.kind === 'respond')
    writeRespondState(respondFilePath(signal.mrUrl), {
      status: 'done',
      tabId: '',
    });
  else
    writeDoctorState(doctorFilePath(signal.mrUrl), {
      status: 'done',
      tabId: '',
    });
};

let forceNextFetch = false;
const cache = new SnapshotCache(async () => {
  // Consume the flag up front: a failed forced fetch must not leave force
  // latched for the background refreshes that follow.
  const force = forceNextFetch;
  forceNextFetch = false;
  const {
    prs,
    dataSyncedAt,
    scopeUncovered,
    scopeWindowDays,
    scopeUncoveredSections,
    scopeKnownSections,
    syncError,
    tags,
    windows,
  } = await fetchTeamMRs(force);
  const mrs = buildBoard(prs, config, undefined, tags, windows);
  const ticketTitles = await enrichReviewerComments(mrs);
  return {
    mrs,
    ticketTitles,
    dataSyncedAt,
    scopeUncovered,
    scopeWindowDays,
    scopeUncoveredSections,
    scopeKnownSections,
    syncError,
  };
});

/**
 * Fresh MRs for a single member. Reads the same project stores with a 20s
 * freshness demand: on live-granted repos the store is already event-fresh,
 * so this is a socket read, not an API fetch (spec §6 / review N3).
 */
async function fetchMemberMRs(username: string) {
  const out: PullRequest[] = [];
  const tags = new Map<string, string[]>();
  const errors: string[] = [];
  const windows = new Map<string, number>();
  for (const projectPath of config.projects) {
    const repoId = daemonRepoField(config, projectPath);
    if (!repoId) {
      errors.push(noRepoIdentity(config, projectPath));
      continue;
    }
    const res = await readProjectMRs(repoId, 20_000);
    if (!res.ok || !res.data) {
      errors.push(`${projectPath}: ${res.error ?? 'empty daemon response'}`);
      continue;
    }
    if (res.data.scope) windows.set(projectPath, res.data.scope.windowDays);
    for (const entry of Object.values(res.data.mrs)) {
      if (entry.pr.state !== 'opened' || entry.pr.author?.username !== username)
        continue;
      out.push(entry.pr);
      if (entry.codeownerSections?.length)
        tags.set(entry.pr.id, entry.codeownerSections);
    }
  }
  if (errors.length) throw new Error(joinErrors(errors));
  const mrs = buildBoard(out, config, undefined, tags, windows);
  return { mrs, ticketTitles: await enrichReviewerComments(mrs) };
}

async function readMemberMRs(username: string) {
  const result = await fetchMemberMRs(username);
  return { ...result, fetchedAt: Date.now() };
}

const sharedMemberMRs = memberRead(readMemberMRs);

/** Display names resolved from GitLab profiles, keyed by username. Long TTL. */
const memberNames = new Map<string, string | null>();
let namesFetchedAt = 0;
const NAMES_TTL_MS = 60 * 60_000;

async function refreshMemberNames(): Promise<void> {
  if (namesFetchedAt && Date.now() - namesFetchedAt < NAMES_TTL_MS) return;
  namesFetchedAt = Date.now();
  const token = await getGitlabToken();
  await Promise.all(
    config.members.map(async member => {
      try {
        if (!token) {
          memberNames.set(member.username, displayName(member, null));
          return;
        }
        const user = await (await gitlab()).fetchUser(member.username);
        memberNames.set(member.username, displayName(member, user?.name));
      } catch (err) {
        console.error(
          `name lookup failed for ${member.username}: ${err instanceof Error ? err.message : err}`
        );
        memberNames.set(member.username, displayName(member, null));
      }
    })
  );
}
let slackPeople: (SlackPerson & { version?: string })[] = [];
let slackPeopleFetchedAt = 0;
let slackMatch: SlackMatch = NO_SLACK_MATCH;
/** Set by a Slack refresh; the next poll's match starts over rather than
    keeping matches the new people list no longer makes. */
let slackPeopleChanged = false;

/** rt reads Slack; this keeps its answer for the board's poll to match against. */
function refreshSlackPeople(): void {
  if (slackPeopleFetchedAt && Date.now() - slackPeopleFetchedAt < NAMES_TTL_MS)
    return;
  slackPeopleFetchedAt = Date.now();
  void chatSlackAvatars()
    .then(res => {
      if (res.ok && res.data?.people.length) {
        slackPeople = res.data.people;
        slackPeopleChanged = true;
      } else {
        slackPeopleFetchedAt = 0;
      }
    })
    .catch(() => {
      slackPeopleFetchedAt = 0;
    });
}

function currentSlackMatch(mrs: readonly BoardMR[]): SlackMatch {
  const matched = matchSlackFaces(
    slackFaceNames(mrs, memberNames, config.orgTeams ?? []),
    slackPeople
  );
  slackMatch = foldSlackMatch(
    slackPeopleChanged ? NO_SLACK_MATCH : slackMatch,
    matched,
    slackPeople
  );
  slackPeopleChanged = false;
  return slackMatch;
}

// Fire-and-forget: a hung/down daemon must not delay Bun.serve() by the
// full getGitlabToken() timeout at boot. Every consumer already renders a
// null display name (falls back to member.name / username) until this
// resolves, same as the other void refreshMemberNames() call sites below.
void refreshMemberNames();

// Client bundle: a fresh Bun.build at boot in dev, pre-built + embedded
// assets injected by src/compiled.ts when running as a standalone binary.
// The react-singleton constraint story lives in client-bundle.ts. In dev the
// bundle is rebuilt on every client edit and open browsers are told to
// reload (see sseReload below); the binary carries one bundle for life.
let clientAssets = await getClientAssets();
let buildId = boardBuildId(clientAssets, style);
if (!IS_PACKAGED) {
  watchClientAssets({
    onBundle: assets => {
      clientAssets = withEarlierChunks(clientAssets, assets);
      buildId = boardBuildId(clientAssets, style);
      sseReload();
    },
    onStyle: () => {
      style = readStyleOr(cssPath, style);
      buildId = boardBuildId(clientAssets, style);
      sseReload();
    },
  });
}

const shell = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="mattstack-host-signal">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<title>${config.title.replace(/</g, '&lt;')}</title>
<script>
  const mq = matchMedia("(prefers-color-scheme: dark)");
  const applyTheme = () => {
    const mode = localStorage.getItem("mrs-theme") ?? "system";
    const dark = mode === "dark" || (mode === "system" && mq.matches);
    document.documentElement.classList.toggle("dark", dark);
  };
  applyTheme();
  mq.addEventListener("change", applyTheme);
  window.__applyTheme = applyTheme;
</script>
<!-- No webfont link: the UI font is a system stack, and the kit's JetBrains
     Mono (still carried by the mono-pinned surfaces) is inlined into /app.css
     as a data URI. Neither slot costs an external request or a fallback flash. -->
<link rel="stylesheet" href="/app.css">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div id="root"></div>
<script type="module" src="/app.js"></script>
</body>
</html>`;

// $PORT is authoritative (config.port retired) so a deployment (launchd/systemd)
// can pin the port the tunnel points at.
const port = Number(process.env.PORT) || 7930;

const httpServer = Bun.serve({
  port,
  // Loopback only (spec ruling 6): local-only gates are network-local, not
  // just Host-header-local (config.host, a wider-bind opt-in, retired).
  hostname: '127.0.0.1',
  // The cold fetch (paging the project MR list + batch-fetching) can exceed
  // Bun's 10s default; give it room so the first request doesn't time out.
  idleTimeout: 60,
  async fetch(req, server) {
    const redirect = canonicalHostRedirect(req);
    if (redirect) return redirect;
    const handoff = await shellHandoff(req);
    if (handoff) return handoff;
    const { pathname } = new URL(req.url);
    if (FIXTURE_DIR) {
      // A POST only because the live route reads a JSON body; it changes nothing.
      if (pathname === '/flock/menu')
        return new Response(
          readFileSync(fixtureFile('flock-menu.json'), 'utf8'),
          {
            headers: { 'content-type': 'application/json' },
          }
        );
      if (req.method !== 'GET')
        return new Response('fixture mode is read-only', { status: 501 });
      switch (pathname) {
        case '/data.json':
          return new Response(await fixtureDataJson(), {
            headers: { 'content-type': 'application/json' },
          });
        case '/support':
          return Response.json({
            availability: { state: 'hidden' },
            persona: 'Maude',
            hostDm: null,
          });
        case '/support/mine':
          return Response.json({ requests: [] });
        case '/discussions':
          return new Response(
            readFileSync(fixtureFile('discussions.json'), 'utf8'),
            { headers: { 'content-type': 'application/json' } }
          );
        case '/review/report':
          return new Response(
            readFileSync(fixtureFile('review-report.md'), 'utf8'),
            { headers: { 'content-type': 'text/markdown' } }
          );
        case '/respond/report':
          return new Response(
            readFileSync(fixtureFile('respond-report.md'), 'utf8'),
            { headers: { 'content-type': 'text/markdown' } }
          );
        case '/peer/boards':
          return new Response(JSON.stringify({ boards: [] }), {
            headers: { 'content-type': 'application/json' },
          });
        case '/member': {
          const u = new URL(req.url).searchParams.get('u');
          const data = JSON.parse(await fixtureDataJson()) as {
            mrs: Array<{ author: { username: string } }>;
            fetchedAt: number;
          };
          return new Response(
            JSON.stringify({
              mrs: data.mrs.filter(m => m.author.username === u),
              fetchedAt: data.fetchedAt,
            }),
            { headers: { 'content-type': 'application/json' } }
          );
        }
      }
    }
    // Health/SSE/static-asset routes and the static code types need no board
    // secret -- handled here,
    // BEFORE the token round trip below, so a wedged daemon (the exact thing
    // /healthz exists to let an operator detect) can never stall a health
    // check, the SSE nudge channel, or the page shell/assets it loads to
    // show that diagnosis. Falls through (no default case) to the main
    // switch for everything else.
    switch (pathname) {
      case '/healthz':
        return new Response('ok');
      case '/code/types':
        return codeTypesResponse(req, isLocalRequest(req, server));
      case '/api/health':
        return Response.json({
          ok: true,
          name: 'board',
          version: pkg.version,
          bootId,
          buildId,
        });
      case '/api/badge':
        return Response.json(
          decisionBadge(
            cache.peek()?.mrs ?? [],
            config.members.filter(m => !m.hidden),
            gateCache,
            runMrs,
            Date.now()
          )
        );
      case '/events': {
        // One-way nudge channel: browsers re-pull /data.json on any message.
        let ctrl: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            ctrl = c;
            sseClients.add(c);
            c.enqueue(sseEncoder.encode('retry: 3000\n\n'));
          },
          cancel() {
            sseClients.delete(ctrl);
          },
        });
        return new Response(stream, {
          headers: {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          },
        });
      }
      case '/':
        return fixedUrlResponse(
          injectHostSignal(shell, buildId),
          'text/html; charset=utf-8'
        );
      // tui-kit's tokens + page canvas, bundled out of client/main.tsx. Linked
      // ahead of /style.css: the token block lives in @layer soribashi.tokens,
      // and canvas.css is unlayered but earlier, so the board's own unlayered
      // rules still win every conflict.
      case '/app.css':
        return fixedUrlResponse(clientAssets.appCss, 'text/css; charset=utf-8');
      case '/style.css':
        return fixedUrlResponse(style, 'text/css; charset=utf-8');
      case '/favicon.svg':
        return new Response(favicon, {
          headers: { 'content-type': 'image/svg+xml; charset=utf-8' },
        });
      case '/app.js':
        return fixedUrlResponse(
          clientAssets.appJs,
          'text/javascript; charset=utf-8'
        );
    }
    const chunk = clientChunkResponse(pathname, clientAssets.chunks);
    if (chunk) return chunk;
    // Board's settings are edited in console's embedded settings page, which
    // writes the store without passing through this process: the modal
    // posts here after each write so the running config picks it up.
    if (pathname.startsWith('/api/slack-avatar/')) {
      const res = await chatSlackAvatarFile({
        person: pathname.slice('/api/slack-avatar/'.length),
      });
      const file = res.ok ? res.data?.file : undefined;
      if (!file || !(await Bun.file(file.path).exists()))
        return new Response('not found', { status: 404 });
      return new Response(Bun.file(file.path), {
        headers: {
          'content-type': file.contentType,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    // One light / dark / auto choice for every mattstack app on this Mac.
    if (pathname === '/api/color-scheme') {
      if (req.method === 'GET')
        return Response.json({
          scheme: getSetting<string>('mattstack.colorScheme').value,
        });
      if (req.method === 'PUT') {
        if (!isLocalRequest(req, server) || !hasLocalOrigin(req))
          return Response.json({ error: 'local only' }, { status: 403 });
        const notJson = requireJsonBody(req);
        if (notJson) return notJson;
        const { scheme } = (await req.json().catch(() => ({}))) as {
          scheme?: unknown;
        };
        if (scheme !== 'auto' && scheme !== 'light' && scheme !== 'dark')
          return Response.json(
            { error: 'scheme must be auto, light or dark' },
            { status: 400 }
          );
        setSetting('mattstack.colorScheme', scheme, 'machine');
        return Response.json({ scheme });
      }
    }
    if (pathname === '/api/config/reload' && req.method === 'POST') {
      if (!isLocalRequest(req, server))
        return Response.json({ error: 'local only' }, { status: 403 });
      const notJson = requireJsonBody(req);
      if (notJson) return notJson;
      if (!FIXTURE_DIR) reloadConfig('settings changed');
      return Response.json({ ok: true });
    }

    // Store-backed settings over HTTP: settings-kit answers its own routes
    // and falls through for everything else. Writes ride board's locality
    // rule; reads are as public as /data.json already is.
    if (pathname.startsWith('/api/settings/')) {
      const settingsRes = await settingsHandler(req, {
        allowWrite: r => isLocalRequest(r, server),
        allowComposite: 'shaped',
      });
      if (settingsRes) {
        // Board's config is a snapshot resolved at boot, so a write through
        // this API reloads it here; a store edit from a shell still needs a
        // restart.
        if (req.method === 'POST' && settingsRes.ok)
          reloadConfig('settings changed');
        return settingsRes;
      }
    }

    if (pathname === '/support' || pathname.startsWith('/support/'))
      return supportRoute(req, {
        isLocal: r => isLocalRequest(r, server) && hasLocalOrigin(r),
        fromPage: fromOperatorPage,
        requireJson: requireJsonBody,
        boardVersion: pkg.version,
        hostDm: username => {
          const host = username ?? getSetting<string>('support.host').value;
          const id = host && slackMatch.ids.get(canonicalUsername(host));
          return id
            ? `https://slack.com/app_redirect?channel=${encodeURIComponent(id)}`
            : null;
        },
        availability: () => supportAvailability(),
        mine: () => supportMine(),
        context: a => supportContext(a),
        send: a => supportSend(a),
      });
    // The review sheet's file diffs come through the daemon's own forge
    // access, so they need none of the board's tokens below.
    if (pathname === '/review/file-diff')
      return fileDiffRoute(req, {
        isLocal: r => isLocalRequest(r, server),
        forge: config.forge.kind,
        findMr: async mrUrl => {
          const mr = (await cache.get()).mrs.find(m => m.webUrl === mrUrl);
          return mr ? { iid: mr.iid, webUrl: mrUrl } : null;
        },
        repoFor: mr => {
          const projectPath = projectPathFromWebUrl(mr.webUrl, config);
          return projectPath ? daemonRepoField(config, projectPath) : null;
        },
        readDiff: payload =>
          rtCommand<ForgeFileDiffData>('forge:file-diff', payload, {
            timeoutMs: 30_000,
          }),
      });

    // Resolved once per request, off the memoized getters above -- cheap
    // after the first daemon round trip, and every branch below expects a
    // plain string|null the way the removed module-level consts used to read.
    const [gitlabToken, slackToken, switchboardAdminToken] = await Promise.all([
      getGitlabToken(),
      getSlackToken(),
      getSwitchboardAdminToken(),
    ]);
    switch (pathname) {
      case '/member': {
        // Scoped refresh: just one member's MRs, cheap enough to poll often.
        const u = new URL(req.url).searchParams.get('u');
        // A codeowners tab's roster is inferred from the authors it shows, so
        // a scoped refresh there names someone off the config roster. Serving
        // them is safe (the snapshot already shows their tagged rows) and
        // without it the tab's 15s poll and refresh button 400 while filtered.
        const onRoster =
          !!u && config.members.some(m => m.username === u && !m.hidden);
        const taggedAuthor =
          !!u &&
          (await cache.get()).mrs.some(
            mr => mr.author.username === u && mr.codeownerSections.length > 0
          );
        if (!u || (!onRoster && !taggedAuthor)) {
          return new Response('unknown member', { status: 400 });
        }
        void refreshMemberNames();
        try {
          // The refresh button asks for fresh: it must not get a cached read
          // or a replayed failure, and later polls then share what it read.
          const fresh = new URL(req.url).searchParams.get('fresh') === '1';
          const { mrs, ticketTitles, fetchedAt } = await sharedMemberMRs(u, {
            fresh,
          });
          // A scoped refresh replaces that member's rows wholesale on the
          // client, so it carries every join the full snapshot does.
          const { mrs: withOrphans } = await withRowState(mrs);
          return new Response(
            JSON.stringify({
              mrs: searchRowsForViewer(
                withOrphans,
                ticketTitles,
                isLocalRequest(req, server)
              ),
              fetchedAt,
            }),
            {
              headers: { 'content-type': 'application/json' },
            }
          );
        } catch (err) {
          return new Response(
            `member fetch failed: ${err instanceof Error ? err.message : err}`,
            { status: 502 }
          );
        }
      }
      case '/data.json': {
        void refreshMemberNames();
        // ?fresh=1 forces a cache-bypassing refetch (the manual refresh
        // button). Local-only: a tunnel visitor's fresh=1 degrades to a
        // plain cached read instead of a forced daemon sync (FIX 3).
        const wantsFresh =
          !!new URL(req.url).searchParams.get('fresh') &&
          isLocalRequest(req, server);
        if (wantsFresh) forceNextFetch = true;
        const snapshot = wantsFresh
          ? await cache.forceRefresh()
          : await cache.get();
        // Hidden (checked-out) members drop from the sidebar, the "All" list,
        // and its counts — but stay in `allMembers` so the settings modal can
        // check them back in.
        const visible = config.members.filter(m => !m.hidden);
        const visibleMrs = visibleMrsFor(snapshot.mrs, visible);
        // Retain review/respond/doctor state live for exactly as long as its
        // MR is on the board; tombstone it (resurrectable by the triage latch
        // pass, never hard-deleted here) once the MR merges/closes/goes stale
        // and drops off. Gated on a healthy, non-empty snapshot so a failed
        // fetch (stale/empty data) can't hide live state. Keyed on the full
        // board (all members, incl. hidden), not just the visible subset.
        if (!snapshot.fetchError && snapshot.mrs.length > 0) {
          const onBoard = new Set(
            snapshot.mrs.map(m => m.webUrl).filter((u): u is string => !!u)
          );
          pruneReviewStates(onBoard);
          pruneRespondStates(onBoard);
          pruneDoctorStates(onBoard);
          failOrphanedSyncs(LOCAL_SYNCS);
          // Fire-and-forget: this sits on the /data.json request path and
          // must never block or fail the response on a slow/failed daemon call.
          void pruneOffBoardGates(gateCache.rows(), onBoard, {
            gateClose,
            logError: message => console.error(message),
          }).catch(err =>
            console.error(
              `gate prune failed: ${err instanceof Error ? err.message : err}`
            )
          );
          pruneDrafts(onBoard);
          prunePeerReviews(onBoard);
          pruneClosedPaneMarkers(onBoard);
          pruneLocalParks(onBoard);
          pruneSentNudges(onBoard);
          pruneFinishedSentNudges();
          pruneNudges(onBoard);
          pruneReadyNotices(onBoard);
        }
        if (!snapshot.fetchError) {
          refreshOwnerTeamsInBackground(snapshot.mrs);
          sendReReviewRequestsInBackground(snapshot.mrs);
        }
        refreshSlackPeople();
        const {
          mrs: mrsWithOrphans,
          orphans,
          codeWarnings,
          readyCanMatch,
        } = await withRowState(visibleMrs, !!slackToken);
        return new Response(
          JSON.stringify({
            title: config.title,
            forge: config.forge.kind,
            defaultMember: config.defaultMember,
            tokenUser: forgeSelf.get(),
            seatUnverified: seatUnverified(),
            members: buildRoster(visible, visibleMrs, memberNames),
            ...slackMatchPayload(currentSlackMatch(snapshot.mrs)),
            allMembers: config.members.map(m => ({
              username: m.username,
              name: memberNames.get(m.username) ?? m.name ?? null,
              hidden: !!m.hidden,
              // fetchTeamMRs does not filter by member at all (hidden or
              // otherwise) -- a checked-out member's MRs are still in
              // `snapshot.mrs`. null is deliberate anyway: it signals "not
              // tracked" for a hidden member rather than a real (and
              // possibly stale-looking) count for someone the sidebar no
              // longer shows -- the modal renders null as "—", not "0".
              count: m.hidden
                ? null
                : snapshot.mrs.filter(mr => mr.author.username === m.username)
                    .length,
            })),
            mrs: searchRowsForViewer(
              mrsWithOrphans,
              snapshot.ticketTitles,
              isLocalRequest(req, server)
            ),
            queueExtras: buildQueueExtras(gateCache.rows()),
            // Old gate id to the gate that superseded it, so an open sheet
            // follows a re-raised gate onto its successor.
            gateReplacements: gateCache.replacements(),
            orphans,
            // Enrolled peer usernames from the relay, when peering knows them.
            // Absent means unknown, and the pickers fall back to the roster.
            peers: peering.current()?.peers() ?? undefined,
            teams: config.orgTeams ?? [],
            ownTeam: config.ownTeam ?? null,
            asks: asksPayload(snapshot),
            // How busy teammates are stays on this Mac: this payload is also
            // served through public tunnels. After the asks, so their notes
            // are opened first.
            ...(isLocalRequest(req, server)
              ? { peerStatus: peerStatuses() }
              : {}),
            local: isLocalRequest(req, server),
            canInvite: isLocalRequest(req, server) && !!switchboardAdminToken,
            peering: peering.current() ? peering.current()!.health() : null,
            switchboardTokenMissing: switchboardTokenBanner({
              inTeam: inTeam(),
              peering: !!peering.current(),
              missing: switchboardToken.missing(),
            }),
            slackEnabled: !!slackToken,
            slackIssue: currentSlackIssue(slackToken),
            triageEnabled: triagePassEnabled(),
            doctorTier: triageConfigOrDefault().tier,
            ownerSlackRepos: slackToken
              ? config.projects
                  .filter(p => codeownerSlackOn(config, p))
                  .flatMap(p => (config.rtRepos[p] ? [config.rtRepos[p]] : []))
              : [],
            slackEmoji: config.slack.emoji,
            slackTemplates: {
              single: config.slack.singleTemplate,
              multiHeader: config.slack.multiHeader,
              multiItem: config.slack.multiItem,
            },
            fetchedAt: snapshot.fetchedAt,
            fetchError: snapshot.fetchError,
            dataSyncedAt: snapshot.dataSyncedAt,
            syncError: snapshot.syncError,
            scopeUncovered: snapshot.scopeUncovered,
            scopeWindowDays: snapshot.scopeWindowDays,
            scopeUncoveredSections: snapshot.scopeUncoveredSections,
            scopeKnownSections: snapshot.scopeKnownSections,
            staleAfterDays: config.staleAfterDays,
            codeWarnings: visibleWarnings(codeWarnings, teamCodeOwner()),
            readyCanMatch,
            tabs: config.tabs,
          }),
          { headers: { 'content-type': 'application/json' } }
        );
      }
      case '/settings': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { username, hidden } = (body ?? {}) as {
          username?: unknown;
          hidden?: unknown;
        };
        if (typeof username !== 'string' || typeof hidden !== 'boolean') {
          return new Response(
            'expected { username: string, hidden: boolean }',
            { status: 400 }
          );
        }
        if (!config.members.some(m => m.username === username)) {
          return new Response(`unknown member "${username}"`, { status: 400 });
        }
        // Single writer: persist to the latch-decided target, then swap the
        // in-memory members so this and every subsequent /data.json reflect
        // the new state. A fresh unknown-member throw here (the cached
        // `config` above raced a roster change) is still a 400, not a 500.
        try {
          config.members = saveMemberHidden(username, hidden).members;
        } catch (err) {
          if (err instanceof Error && /^unknown member /.test(err.message)) {
            return new Response(err.message, { status: 400 });
          }
          throw err;
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/roster': {
        // Add, drop, or rename a teammate. Sibling of /settings (which only
        // flips the hidden overlay): both are single-writer config mutations
        // that swap the in-memory roster so this and every later /data.json
        // agree. Every rule lives in applyRosterEdit; this only shapes the
        // request and persists the result.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { action, username, name } = (body ?? {}) as {
          action?: unknown;
          username?: unknown;
          name?: unknown;
        };
        if (
          (action !== 'add' && action !== 'remove' && action !== 'rename') ||
          typeof username !== 'string' ||
          !username.trim()
        ) {
          return new Response(
            'expected { action: "add" | "remove" | "rename", username: string, name?: string }',
            { status: 400 }
          );
        }
        if (name !== undefined && typeof name !== 'string') {
          return new Response('name must be a string', { status: 400 });
        }
        {
          const refused = rosterWriteRefusal();
          if (refused) return new Response(refused, { status: 403 });
        }
        // The edit applies to the roster as the store holds it now: the
        // in-memory copy misses writes made since load (an invite, a sync).
        let fresh: BoardConfig;
        try {
          fresh = loadConfig();
        } catch (err) {
          return new Response(
            `roster read failed: ${err instanceof Error ? err.message : err}`,
            { status: 500 }
          );
        }
        const edit = applyRosterEdit(
          fresh.members,
          { action, username, name },
          fresh.defaultMember === 'all' ? null : fresh.defaultMember
        );
        if (!edit.ok) return new Response(edit.error, { status: 400 });
        try {
          config.members = saveRosterMembers(
            edit.members,
            getSetting,
            setSetting,
            fresh.members.map(m => m.username)
          ).members;
        } catch (err) {
          return new Response(
            `roster write failed: ${err instanceof Error ? err.message : err}`,
            { status: 500 }
          );
        }
        // A new member's MRs are not in the snapshot yet, and a dropped one's
        // must leave it: the next full fetch declares the new demand to rt.
        // A rename changes no demand, but the display name is cached for an
        // hour, so the lookup has to be re-armed either way.
        cache.invalidate();
        namesFetchedAt = 0;
        void refreshMemberNames();
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/tabs': {
        // Replace the tab list. Same single-writer contract as /roster: the
        // in-memory config swaps so /data.json agrees at once, and the cache
        // drops so the next fetch declares the new sections to rt.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { tabs } = (body ?? {}) as { tabs?: unknown };
        if (!Array.isArray(tabs))
          return new Response('expected { tabs: TabConfig[] }', {
            status: 400,
          });
        try {
          config.tabs = saveTabs(tabs).tabs;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = /^tabs\b/.test(message) ? 400 : 500;
          return new Response(
            status === 400 ? message : `tabs write failed: ${message}`,
            { status }
          );
        }
        cache.invalidate();
        return new Response(JSON.stringify({ ok: true, tabs: config.tabs }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/discussions': {
        // Reviewer-participated comment threads for the drawer, from the rt
        // daemon's discussions store. `repo` is the rt repo name (was a scoped
        // repositoryId before the rewire).
        const { searchParams } = new URL(req.url);
        const repo = searchParams.get('repo');
        const iid = Number(searchParams.get('iid'));
        const author = searchParams.get('author');
        if (!repo || !iid)
          return new Response('expected repo & iid', { status: 400 });
        const repoId = repoIdentityField(repo);
        if (!repoId)
          return new Response(`"${repo}" is not a recognized repo identity`, {
            status: 400,
          });
        const res = await readDiscussions(repoId, iid);
        if (!res.ok || !res.data) {
          return new Response(
            `discussions read failed: ${res.error ?? 'empty daemon response'}`,
            { status: 502 }
          );
        }
        const detail = { discussions: res.data.discussions } as MRDetail;
        const { threads, comments } = summarizeDiscussions(
          detail,
          author,
          config.botUsernames
        );
        return new Response(JSON.stringify({ threads, comments }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/discussions/reply': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const reply = parseThreadReply(body);
        if (!reply)
          return new Response(
            'expected { repo, iid, discussionId, author, body }',
            { status: 400 }
          );
        const repoId = repoIdentityField(reply.repo);
        if (!repoId)
          return new Response(
            `"${reply.repo}" is not a recognized repo identity`,
            { status: 400 }
          );
        return threadWriteResponse(
          await replyToThread(
            sendThreadWrite,
            repoId,
            reply,
            config.botUsernames
          )
        );
      }
      case '/discussions/resolve': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const change = parseThreadResolve(body);
        if (!change)
          return new Response(
            'expected { repo, iid, discussionId, author, resolved }',
            { status: 400 }
          );
        const repoId = repoIdentityField(change.repo);
        if (!repoId)
          return new Response(
            `"${change.repo}" is not a recognized repo identity`,
            { status: 400 }
          );
        {
          const read = await readDiscussions(repoId, change.iid);
          if (!read.ok || !read.data)
            return new Response(
              `discussions read failed: ${read.error ?? 'empty daemon response'}`,
              { status: 502 }
            );
          const starter = threadStarter(
            { discussions: read.data.discussions } as MRDetail,
            change.discussionId
          );
          if (starter === undefined)
            return new Response('unknown thread', { status: 404 });
          // Ownership comes from the snapshot, never the body's `author`.
          const seat = actingSeat();
          const mr = (await cache.get()).mrs.find(
            m => m.iid === change.iid && repoIdentityField(m.rtRepo) === repoId
          );
          const mine = !!mr && ownedHere(mr);
          const started =
            starter !== null &&
            canonicalUsername(starter) === canonicalUsername(seat ?? '');
          if (seat === null || (!mine && !started))
            return new Response('not your thread', { status: 403 });
        }
        return threadWriteResponse(
          await resolveThread(
            sendThreadWrite,
            repoId,
            change,
            config.botUsernames
          )
        );
      }
      case '/review': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (!config.reviewCwd)
          return new Response('reviewCwd not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseReviewRequestBody(body);
        if (!parsed)
          return new Response('expected { mrUrl: string, iid: number }', {
            status: 400,
          });
        const resume = (body as { resume?: unknown })?.resume === true;
        const focusOnly = (body as { focus?: unknown })?.focus === true;
        const reReview = (body as { reReview?: unknown })?.reReview === true;
        const tabId = requestBoardTab(body);
        const noteParse = parseLaunchNote(body);
        if (!noteParse.ok)
          return new Response(noteParse.error, { status: 400 });
        const note = noteParse.note;
        // Only launch for an MR the board is actually showing.
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr) {
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        }
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        const author = mrAuthorLabel(mr);
        const existing = readReviewStates().get(parsed.mrUrl);
        const repo = resolveLaunchRepo(
          mr.rtRepo,
          config.forge.host,
          projectPathFromWebUrl(parsed.mrUrl, config) ?? '',
          parsed.mrUrl
        );
        if (reReview) {
          // A live review re-focuses its tab rather than re-reviewing on top of it.
          if (
            existing?.tabId &&
            (existing.status === 'queued' || existing.status === 'reviewing')
          ) {
            try {
              await focusPane(existing);
              return new Response(JSON.stringify({ ok: true, focused: true }), {
                headers: { 'content-type': 'application/json' },
              });
            } catch {
              // tab is gone — fall through and start the re-review fresh
            }
          }
          // Resume-or-fresh lives in the launcher so triage can start the same
          // re-review off a peer's nudge. Spawn asynchronously; the badge
          // reflects progress via the state file.
          void launchReReview(parsed.mrUrl, parsed.iid, {
            cwd: config.reviewCwd,
            repo,
            workspaceLabel: config.reviewsWorkspace,
            boardTabId: tabId,
            forTab: tab => reviewLaunchForTab(config, parsed.mrUrl, tab),
            author,
            ...loadAgentSettings(),
            claudeCommand: config.claudeCommand,
            note,
          });
          return new Response(JSON.stringify({ ok: true, reReview: true }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (resume) {
          if (!existing?.agentId && !existing?.sessionId)
            return new Response('no session id on file for this review', {
              status: 400,
            });
          // A plain reopen (no --re-review) stays promptless and interactive --
          // it must NEVER carry the re-review slash command (that belongs only
          // to the /review re-review flow above). An operator note, if any, is
          // the only thing sent as the first message.
          void launchReopen(
            existing,
            {
              mrUrl: parsed.mrUrl,
              iid: parsed.iid,
              cwd: config.reviewCwd,
              repo,
              workspaceLabel: config.reviewsWorkspace,
              workspaceKind: 'review',
              statePath: reviewFilePath(parsed.mrUrl),
              prompt: reopenPrompt(note),
              author,
              tabLabel: mrTabLabel(parsed.iid, author, '↺'),
              claudeCommand: config.claudeCommand,
              ...reopenLane(existing.boardTabId, tabId),
            },
            reviewReopenIo()
          );
          return new Response(JSON.stringify({ ok: true, resumed: true }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        {
          const dedup = await dedupInFlight(
            existing,
            REVIEW_IN_FLIGHT,
            focusOnly
          );
          if (dedup.kind === 'focused')
            return new Response(JSON.stringify({ ok: true, focused: true }), {
              headers: { 'content-type': 'application/json' },
            });
          if (dedup.kind === 'refused')
            return new Response(dedup.reason, { status: 409 });
        }
        const statePath = reviewFilePath(parsed.mrUrl);
        const reviewSkill = reviewSkillForTab(
          config,
          tabId,
          parsed.mrUrl,
          resolveLaunchSkillFor
        );
        const reviewRefusal = await skillBindRefusal(reviewSkill);
        if (reviewRefusal) {
          const message = launchErrorMessage('review', reviewRefusal);
          writeReviewState(statePath, {
            mrUrl: parsed.mrUrl,
            iid: parsed.iid,
            status: 'error',
            message,
          });
          return new Response(JSON.stringify({ ok: true, refused: message }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        writeReviewState(statePath, {
          mrUrl: parsed.mrUrl,
          iid: parsed.iid,
          status: 'queued',
          runStartedAt: Date.now(),
          ...FRESH_RUN_PANE,
          boardTabId: tabId ?? '',
          noPack: !launchPack(tabId),
        });
        // Spawn asynchronously; the badge reflects progress via the state file.
        void launchReview({
          mrUrl: parsed.mrUrl,
          iid: parsed.iid,
          cwd: config.reviewCwd,
          repo,
          workspaceLabel: config.reviewsWorkspace,
          statePath,
          skill: reviewSkill,
          pack: launchPack(tabId),
          author,
          ...loadAgentSettings(),
          note,
        })
          .then(result => {
            if (result.focusedExisting) {
              writeReviewState(statePath, {
                status: 'queued',
                ...lastRunPane(existing),
              });
              return;
            }
            // A fresh review starts the round ledger over, once its pane is
            // up: the old rounds belong to the run it replaces.
            dropRounds(parsed.mrUrl);
            writeReviewState(statePath, {
              status: 'queued',
              tabId: result.tabId,
              workspaceId: result.workspaceId,
              agentId: result.agentId,
              paneId: result.paneId,
            });
          })
          .catch(err => {
            console.error(
              `review launch failed: ${err instanceof Error ? err.message : err}`
            );
            writeReviewState(statePath, {
              status: 'error',
              message: launchErrorMessage('review', err),
            });
          });
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/respond/owner': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server) || !fromOperatorPage(req))
          return new Response('forbidden', { status: 403 });
        const notJson = requireJsonBody(req);
        if (notJson) return notJson;
        const body = (await req.json().catch(() => null)) as Record<
          string,
          unknown
        > | null;
        const parsed = parseRespondRequestBody(body);
        if (!body || !parsed)
          return new Response('Invalid request', { status: 400 });
        const mr = (await cache.get()).mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr || mr.iid !== parsed.iid)
          return new Response('Unknown MR', { status: 400 });
        const denied = requireOwnMr(mr);
        if (denied) return denied;
        const key = responseKey(mr);
        if (body.list === true) {
          const buddies = await chatBuddies();
          if (!buddies.ok)
            return new Response('Chat unavailable', { status: 503 });
          return Response.json({
            buddies:
              buddies.data?.buddies
                .filter(b => b.sessionId && !b.handle.startsWith('slack.'))
                .map(({ handle, name }) => ({
                  handle,
                  name: name ?? handle,
                })) ?? [],
          });
        }
        const [p] = await projections([key]);
        if (!p) return new Response('Ownership unavailable', { status: 503 });
        if (
          body.version !== p.version ||
          !(typeof body.handle === 'string' || body.handle === null)
        )
          return new Response('Owner changed', { status: 409 });
        const res = await rtCommand('mr-owner:set', {
          key,
          version: p.version,
          handle: body.handle,
        });
        if (!res.ok) return new Response(res.error, { status: 409 });
        sseNudge();
        return Response.json({ ok: true });
      }
      case '/respond': {
        // Launch the response-to-review skill in a fresh herdr pane for the
        // caller's own MR. Same shape as /review: local-only, dedup a running
        // response, kick the pane asynchronously, and let the state file
        // drive the badge.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        const cwd = config.respondCwd || config.reviewCwd;
        if (!cwd)
          return new Response('respondCwd (or reviewCwd) not configured', {
            status: 400,
          });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseRespondRequestBody(body);
        if (!parsed)
          return new Response(
            'expected { mrUrl: string, iid: number, person?: string }',
            { status: 400 }
          );
        const resume = (body as { resume?: unknown })?.resume === true;
        const focusOnly = (body as { focus?: unknown })?.focus === true;
        const boardTabId = requestBoardTab(body);
        const noteParse = parseLaunchNote(body);
        if (!noteParse.ok)
          return new Response(noteParse.error, { status: 400 });
        const note = noteParse.note;
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr) {
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        }
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        const author = mrAuthorLabel(mr);
        const existing = readRespondStates().get(parsed.mrUrl);
        const repo = resolveLaunchRepo(
          mr.rtRepo,
          config.forge.host,
          projectPathFromWebUrl(parsed.mrUrl, config) ?? '',
          parsed.mrUrl
        );
        if (resume) {
          if (!existing?.agentId && !existing?.sessionId)
            return new Response('no session id on file for this response', {
              status: 400,
            });
          if (existing.responseId && existing.status === 'error') {
            try {
              await reactivateResponse(existing, repo);
            } catch (err) {
              return new Response(String(err), { status: 409 });
            }
          }
          const [pending] = existing.responseId
            ? await projections([{ repo, iid: parsed.iid }])
            : [];
          if (
            responseStarting(parsed.mrUrl) ||
            readRespondStates().get(parsed.mrUrl)?.responseId !==
              existing.responseId
          )
            return new Response('Superseded response', { status: 409 });
          const consultationId =
            pending?.responseId === existing.responseId
              ? pending?.result?.consultationId
              : undefined;
          void launchReopen(
            existing,
            {
              mrUrl: parsed.mrUrl,
              iid: parsed.iid,
              cwd,
              repo,
              workspaceLabel: config.respondsWorkspace,
              workspaceKind: 'respond',
              statePath: respondFilePath(parsed.mrUrl),
              prompt:
                consultationId &&
                !existing.gateId &&
                (RESPOND_IN_FLIGHT.has(existing.status) ||
                  existing.status === 'error')
                  ? 'Resume Board response ' +
                    existing.responseId +
                    '. Call consult_with_owner({consultationId:"' +
                    consultationId +
                    '"}) and follow next before Gate 1. ' +
                    (reopenPrompt(note) ?? '')
                  : reopenPrompt(note),
              author,
              tabLabel: mrTabLabel(parsed.iid, author, '↺'),
              claudeCommand: config.claudeCommand,
              ...reopenLane(existing.boardTabId, boardTabId),
            },
            respondReopenIo(existing.responseId)
          )
            .then(async result => {
              const current = readRespondStates().get(parsed.mrUrl);
              if (
                result.kind === 'resumed' &&
                !result.focusedExisting &&
                existing.responseId &&
                current?.responseId === existing.responseId &&
                existing.agentId &&
                RESPOND_IN_FLIGHT.has(existing.status) &&
                RESPOND_IN_FLIGHT.has(current.status)
              ) {
                await registerResponse({
                  key: { repo, iid: parsed.iid },
                  responseId: existing.responseId,
                  agentId: existing.agentId,
                  mrUrl: parsed.mrUrl,
                  person: existing.person,
                });
              }
            })
            .catch(err => {
              const current = readRespondStates().get(parsed.mrUrl);
              if (
                current?.responseId !== existing.responseId ||
                !current ||
                !RESPOND_IN_FLIGHT.has(current.status)
              )
                return;
              updateByHandle(
                respondFilePath(parsed.mrUrl),
                {
                  status: 'error',
                  message:
                    'Response resume registration failed. ' + String(err),
                },
                Date.now(),
                getStateDb(),
                { responseId: existing.responseId }
              );
            });
          return new Response(JSON.stringify({ ok: true, resumed: true }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        const { person } = parsed;
        if (
          person &&
          !mr.respondTargets?.some(t => t.username === person) &&
          !Object.hasOwn(readRespondRounds().get(parsed.mrUrl) ?? {}, person)
        )
          return new Response(
            `person "${person}" has no feedback on this ${boardNoun()}`,
            {
              status: 400,
            }
          );
        {
          const dedup = await dedupInFlight(
            existing,
            RESPOND_IN_FLIGHT,
            focusOnly
          );
          if (dedup.kind === 'focused')
            return new Response(JSON.stringify({ ok: true, focused: true }), {
              headers: { 'content-type': 'application/json' },
            });
          if (dedup.kind === 'refused')
            return new Response(dedup.reason, { status: 409 });
        }
        const respondSkill = resolveLaunchSkillFor(
          'respond',
          parsed.mrUrl,
          boardTabId
        );
        const respondRefusal = await skillBindRefusal(respondSkill);
        if (
          responseStarting(parsed.mrUrl) ||
          readRespondStates().get(parsed.mrUrl)?.responseId !==
            existing?.responseId
        )
          return new Response('Response already starting', { status: 409 });
        if (respondRefusal) {
          const message = launchErrorMessage('respond', respondRefusal);
          writeRespondState(respondFilePath(parsed.mrUrl), {
            mrUrl: parsed.mrUrl,
            iid: parsed.iid,
            status: 'error',
            message,
          });
          return new Response(JSON.stringify({ ok: true, refused: message }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        const responseRound = person
          ? recordRespondRound(
              parsed.mrUrl,
              person,
              undefined,
              undefined,
              reviewerOutcome(mr, person)
            )
          : undefined;
        void launchFreshResponse(
          parsed.mrUrl,
          parsed.iid,
          {
            cwd,
            repo,
            workspaceLabel: config.respondsWorkspace,
            skill: respondSkill,
            pack: launchPack(boardTabId) ?? undefined,
            author,
            ...loadAgentSettings(),
            note,
          },
          {
            boardTabId,
            person,
            responseRound,
            rollback: () => {
              if (person && responseRound !== undefined)
                deleteRespondRound(parsed.mrUrl, person, responseRound);
            },
          }
        );
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/doctor': {
        // Launch the MR-doctor skill to fix mechanical breakage (CI red /
        // merge conflicts) on the caller's MR. Same shape as /respond.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseDoctorRequestBody(body);
        if (!parsed)
          return new Response('expected { mrUrl: string, iid: number }', {
            status: 400,
          });
        const focusOnly = (body as { focus?: unknown })?.focus === true;
        const boardTabId = requestBoardTab(body);
        const noteParse = parseLaunchNote(body);
        if (!noteParse.ok)
          return new Response(noteParse.error, { status: 400 });
        const note = noteParse.note;
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr) {
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        }
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        if (parsed.ring)
          return ringActiveWorker(
            { ...mr, webUrl: parsed.mrUrl },
            snapshot.mrs,
            parsed.mode
          );
        const cwd = config.doctorCwd || config.reviewCwd;
        if (!cwd)
          return new Response('doctorCwd (or reviewCwd) not configured', {
            status: 400,
          });
        const author = mrAuthorLabel(mr);
        const existing = readDoctorStates().get(parsed.mrUrl);
        const repo = resolveLaunchRepo(
          mr.rtRepo,
          config.forge.host,
          projectPathFromWebUrl(parsed.mrUrl, config) ?? '',
          parsed.mrUrl
        );
        {
          const dedup = await dedupInFlight(
            existing,
            DOCTOR_IN_FLIGHT,
            focusOnly
          );
          if (dedup.kind === 'focused')
            return new Response(JSON.stringify({ ok: true, focused: true }), {
              headers: { 'content-type': 'application/json' },
            });
          if (dedup.kind === 'refused')
            return new Response(dedup.reason, { status: 409 });
        }
        // A running rebase chain's row carries no tabId, so dedup lets an
        // ordinary launch through.
        if (parsed.mode !== 'rebase' && LOCAL_SYNCS.has(parsed.mrUrl))
          return new Response(
            `a sync is already running on this ${boardNoun()}`,
            {
              status: 409,
            }
          );
        const doctorSkill = resolveLaunchSkillFor(
          'doctor',
          parsed.mrUrl,
          boardTabId
        );
        const statePath = doctorFilePath(parsed.mrUrl);
        const doctorRefusal = await skillBindRefusal(doctorSkill);
        if (doctorRefusal) {
          const message = launchErrorMessage('doctor', doctorRefusal);
          writeDoctorState(statePath, {
            mrUrl: parsed.mrUrl,
            iid: parsed.iid,
            status: 'error',
            message,
          });
          return new Response(JSON.stringify({ ok: true, refused: message }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        let pausedTree: string | undefined;
        // The rebase chain's lock stays held through its doctor hand-off;
        // the row has no tabId until the launch settles, so dedup cannot
        // stop a second doctor in that window.
        let handOff = false;
        if (parsed.mode === 'rebase') {
          if (LOCAL_SYNCS.has(parsed.mrUrl))
            return new Response(
              `a sync is already running on this ${boardNoun()}`,
              {
                status: 409,
              }
            );
          LOCAL_SYNCS.add(parsed.mrUrl);
          // The forge wait has no clock, so it can outlast Bun's 60s idle
          // timeout.
          server.timeout(req, 0);
          const abort = new AbortController();
          REBASE_ABORTS.set(parsed.mrUrl, abort);
          const endLive = startLiveSync(parsed.mrUrl, repo, mr.sourceBranch);
          sseSyncStart(parsed.mrUrl);
          try {
            const priorPaused = existing?.pausedTree;
            const skipForge = !!mr.blockers?.hasConflicts;
            writeDoctorState(statePath, {
              mrUrl: parsed.mrUrl,
              iid: parsed.iid,
              status: skipForge ? 'syncing' : 'forge-rebasing',
              origin: 'manual',
              boardTabId: boardTabId ?? '',
              ...FRESH_SYNC_ROW,
              syncLog: [],
              forge: null as unknown as undefined,
            });
            const end = await runRebaseChain({
              forge: () =>
                rebaseOnForge(mr, abort.signal, message => {
                  // A read still out when a cancel ended the chain must not
                  // reopen the stopped row.
                  if (abort.signal.aborted) return;
                  writeDoctorState(statePath, {
                    status: 'forge-rebasing',
                    forge: {
                      forge: forgeWord(mr),
                      state: 'running',
                      ...(message ? { detail: message } : {}),
                    },
                  });
                }),
              forgeKind: forgeWord(mr),
              skipForge,
              sync: async () => {
                const outcome = await syncBranchLocally(
                  repo,
                  mr.sourceBranch,
                  priorPaused
                );
                // The reply's log is whole; streamed lines can land after it.
                return outcome.log.length
                  ? outcome
                  : {
                      ...outcome,
                      log: LIVE_SYNC_LOGS.get(parsed.mrUrl) ?? [],
                    };
              },
              write: patch =>
                writeDoctorState(
                  statePath,
                  patch as Partial<DoctorState> & { status: DoctorStatus }
                ),
              hasDoctor: !!doctorSkill,
              pipelineAtSync: mr.pipeline?.id,
            });
            switch (end.kind) {
              case 'forge-done':
                cache.invalidate();
                return Response.json({ ok: true, synced: end.message });
              case 'synced':
                return Response.json({ ok: true, synced: end.message });
              case 'stopped':
                return Response.json({ ok: true, stopped: end.message });
              case 'cancelled':
                return Response.json({ ok: true, cancelled: true });
            }
            if (!end.doctor)
              return Response.json({
                ok: true,
                stopped: `paused in ${end.tree}; no doctor on this tab`,
              });
            pausedTree = end.tree;
            handOff = true;
          } finally {
            endLive();
            if (!handOff) LOCAL_SYNCS.delete(parsed.mrUrl);
            REBASE_ABORTS.delete(parsed.mrUrl);
          }
        }
        let launched: Promise<void> | undefined;
        try {
          const triage = loadTriageConfig();
          // Token validation happens here, OUTSIDE the lock, since it's a
          // network round-trip and the lock must never sit open for that long.
          const identityRead = readMemory();
          const identityBefore = identityRead.identity;
          const identity = await launchIdentity(
            config.forge.kind,
            () => forgeSelf.get(),
            () =>
              resolveDispatchIdentity(identityRead, async () =>
                (await gitlab()).validateToken()
              )
          );
          // Only touch state/auto-dispatch.json when the identity actually
          // refreshed (a cache hit leaves identityRead.identity's reference
          // unchanged). bin/triage.ts serializes every access to this file
          // behind the same lock, so a slow pass and this manual launch never
          // clobber the SAME attempt budgets / lastHandledPipelineId /
          // budgetEscalatedDay in either direction; writeRefreshedIdentity
          // re-reads the CURRENT file under the lock rather than writing back
          // this stale pre-network-call snapshot, so a pass that wrote OTHER
          // fields during the round-trip is never reverted. A pass already
          // holding the lock just means this request's own identity refresh is
          // not persisted; it still applies to fixClasses below, and the next
          // request re-resolves it.
          if (identityRead.identity !== identityBefore) {
            const lockToken = tryClaimCron(Date.now());
            if (lockToken !== false) {
              try {
                writeRefreshedIdentity(identityRead.identity);
              } finally {
                releaseCron(lockToken);
              }
            }
          }
          // mode "rebase" is a scoped doctor: checkout tier (whose base
          // playbook is exactly worktree + rebase) with an EMPTY fix-class
          // allowlist, so CI triage and code fixes stay out of scope, plus a
          // note pinning the job to the rebase alone.
          const manual = manualDoctorFields(
            triage,
            mr.author.username,
            identity
          );
          const tier = parsed.mode === 'rebase' ? undefined : manual.tier;
          const fixClasses = parsed.mode === 'rebase' ? [] : manual.fixClasses;
          const launchNote =
            parsed.mode === 'rebase'
              ? [
                  'rebase-only: resolve the paused rebase and push; skip CI triage and any other fixes',
                  note,
                ]
                  .filter(Boolean)
                  .join('. ')
              : note;
          writeDoctorState(statePath, {
            mrUrl: parsed.mrUrl,
            iid: parsed.iid,
            status: 'queued',
            origin: 'manual',
            tier,
            fixClasses,
            boardTabId: boardTabId ?? '',
            noPack: !launchPack(boardTabId),
            ...(parsed.mode === 'rebase' ? {} : NO_SYNC_CARRY),
          });
          launched = launchDoctor({
            mrUrl: parsed.mrUrl,
            iid: parsed.iid,
            cwd,
            repo,
            workspaceLabel: config.doctorsWorkspace,
            statePath,
            skill: doctorSkill,
            pack: launchPack(boardTabId),
            author,
            ...loadAgentSettings(),
            note: launchNote,
            tier,
            fixClasses,
            draftBin: manual.draftBin,
            pausedTree,
          })
            .then(result => {
              void clearHandoffsAfterLaunch(parsed.mrUrl);
              if (result.focusedExisting) return;
              // Race guard: the row may have closed out (operator stand-down)
              // while this launch was in flight -- readDoctorStates() here is
              // a fresh read, not the `existing` this handler captured before
              // dispatching. A terminal row is never resurrected to 'queued'.
              // Only nudge the fresh pane when it's actually a stand-down
              // (readMemory, not the doctor row's message string) -- a terminal
              // row for some other reason gets left alone rather than handed a
              // misleading "operator stood down" message.
              const fresh = readDoctorStates().get(parsed.mrUrl);
              if (fresh && !DOCTOR_IN_FLIGHT.has(fresh.status)) {
                if (
                  result.paneId &&
                  readMemory().mrs[parsed.mrUrl]?.standDown
                ) {
                  void sendPaneText(
                    result.paneId,
                    STAND_DOWN_PANE_MESSAGE
                  ).catch(err =>
                    console.error(
                      `stand-down pane nudge (post-launch) failed: ${err instanceof Error ? err.message : err}`
                    )
                  );
                }
                return;
              }
              writeDoctorState(statePath, {
                status: 'queued',
                tabId: result.tabId,
                workspaceId: result.workspaceId,
                agentId: result.agentId,
                paneId: result.paneId,
              });
            })
            .catch(err => {
              console.error(
                `doctor launch failed: ${err instanceof Error ? err.message : err}`
              );
              writeDoctorState(statePath, {
                status: 'error',
                message: launchErrorMessage('doctor', err),
              });
            });
          return new Response(JSON.stringify({ ok: true }), {
            headers: { 'content-type': 'application/json' },
          });
        } finally {
          if (handOff) {
            const release = () => LOCAL_SYNCS.delete(parsed.mrUrl);
            if (launched) void launched.finally(release);
            else release();
          }
        }
      }
      case '/rebase/cancel': {
        // Ends a rebase chain while it waits on the forge. A forge rebase
        // already under way is not stopped.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const mrUrl = (body as { mrUrl?: unknown } | null)?.mrUrl;
        if (typeof mrUrl !== 'string')
          return new Response('expected { mrUrl: string }', { status: 400 });
        const abort = REBASE_ABORTS.get(mrUrl);
        const waiting =
          !!abort &&
          !abort.signal.aborted &&
          readDoctorStates().get(mrUrl)?.status === 'forge-rebasing';
        if (waiting) abort.abort();
        return Response.json({ ok: true, cancelled: waiting });
      }
      case '/review/finding-question': {
        // Types the human's question about one finding into the review
        // agent's own pane (see finding-question.ts).
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const result = await handleFindingQuestion(body, {
          reviewGate: mrUrl => gateCache.get(`mr:${mrUrl}`, 'review-post'),
          reviewPane: mrUrl => readReviewStates().get(mrUrl),
          sessionPane: async sessionId => {
            const res = await paneSelf({ sessionId });
            if (!res.ok || !res.data)
              throw new Error(res.error ?? 'no answer from rt');
            return res.data.paneId;
          },
          resumeReview: (mrUrl, prompt) =>
            resumeReviewWithPrompt(mrUrl, prompt),
          paneSend,
          readScreen: paneId => readPaneScreen(paneId),
          sendEscape: paneId => sendPaneEscape(paneId),
          sleep: ms => Bun.sleep(ms),
          writeQuestion: (gateId, findingId, question) =>
            writeQuestionFile(
              join(boardStateRoot(), 'finding-questions'),
              gateId,
              findingId,
              question
            ),
          focusPane,
          logError: message => console.error(message),
        });
        return typeof result.body === 'string'
          ? new Response(result.body, { status: result.status })
          : new Response(JSON.stringify(result.body), {
              status: result.status,
              headers: { 'content-type': 'application/json' },
            });
      }
      case '/drafts': {
        // The ONLY path from a held doctor draft to a forge note. The human
        // click is the approval (spec §6): the doctor tier writes drafts and
        // nothing here runs unattended.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, kind, action } = (body ?? {}) as {
          mrUrl?: unknown;
          kind?: unknown;
          action?: unknown;
        };
        if (
          typeof mrUrl !== 'string' ||
          typeof kind !== 'string' ||
          (action !== 'post' && action !== 'dismiss')
        ) {
          return new Response(
            'expected { mrUrl: string, kind: string, action: "post"|"dismiss" }',
            { status: 400 }
          );
        }
        const draft = readDrafts().find(
          d => d.mrUrl === mrUrl && d.kind === kind && d.status === 'held'
        );
        if (!draft)
          return new Response(`no held draft for that ${boardNoun()}/kind`, {
            status: 404,
          });
        if (action === 'dismiss') {
          writeDraft(mrUrl, kind, { status: 'dismissed' });
          return new Response(JSON.stringify({ ok: true, dismissed: true }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (config.forge.kind === 'gitlab' && !gitlabToken)
          return new Response('gitlab token not configured', { status: 400 });
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${mrUrl}"`, {
            status: 400,
          });
        if (onGitHub(mr) !== (config.forge.kind === 'github'))
          return new Response(FORGE_NOT_YET, { status: 400 });
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        if (config.forge.kind === 'github') {
          const repoName = githubRepoName(mr);
          if (!repoName) return new Response(noRtRepo(), { status: 400 });
          server.timeout(req, 0);
          const result = await githubPostNote(repoName, mr.iid, draft.body);
          if (result.kind !== 'done') return githubWriteFailure(result);
          cache.invalidate();
          try {
            writeDraft(mrUrl, kind, {
              status: 'posted',
              postedNoteId: result.noteId,
            });
          } catch (err) {
            console.error(
              `board: posted note but could not record the draft: ${err instanceof Error ? err.message : String(err)}`
            );
          }
          return Response.json({
            ok: true,
            posted: true,
            noteId: result.noteId,
          });
        }
        try {
          const projectId = parseRepoId(mr.repositoryId);
          const result = await gitlabPostNote(
            new NoteMutator(gitlabOnly(config), gitlabToken!),
            projectId,
            mr.iid,
            draft.body
          );
          if (result.kind === 'failed') throw new Error(result.message);
          writeDraft(mrUrl, kind, {
            status: 'posted',
            postedNoteId: result.noteId,
          });
          return new Response(
            JSON.stringify({ ok: true, posted: true, noteId: result.noteId }),
            {
              headers: { 'content-type': 'application/json' },
            }
          );
        } catch (err) {
          return new Response(
            `note post failed: ${err instanceof Error ? err.message : err}`,
            { status: 502 }
          );
        }
      }
      case '/draft': {
        // Flip one of your own MRs between draft and ready (setDraftFor).
        // Gated to your own MRs on both sides (the menu item only renders for
        // them, and this refuses others').
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (config.forge.kind === 'gitlab' && !gitlabToken)
          return new Response('gitlab token not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseReviewRequestBody(body);
        const draft = (body as { draft?: unknown })?.draft;
        if (!parsed || typeof draft !== 'boolean') {
          return new Response(
            'expected { mrUrl: string, iid: number, draft: boolean }',
            { status: 400 }
          );
        }
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        if (onGitHub(mr) !== (config.forge.kind === 'github'))
          return new Response(FORGE_NOT_YET, { status: 400 });
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        if (mr.isDraft === draft) {
          return new Response(JSON.stringify({ ok: true, unchanged: true }), {
            headers: { 'content-type': 'application/json' },
          });
        }
        // A GitHub write waits on the daemon past Bun's idle timeout.
        if (config.forge.kind === 'github') server.timeout(req, 0);
        const written = await setDraftFor(mr, draft);
        if (!written.ok) return written.response;
        // The cached snapshot still has the old state; drop it so the next
        // /data.json reflects the flip instead of waiting out the cache TTL.
        cache.invalidate();
        if (config.forge.kind === 'github')
          return Response.json({ ok: true, draft });
        const { title, recovered, verified } = written;
        return new Response(
          JSON.stringify({ ok: true, draft, title, recovered, verified }),
          {
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      case '/code/preview':
        // Reads the snapshot (a daemon call), so it waits here with the rest.
        return codePreviewResponse(req, {
          isLocal: isLocalRequest(req, server),
          rows: async () => {
            const visible = config.members.filter(m => !m.hidden);
            const snapshot = await cache.get();
            return (await withRowState(visibleMrsFor(snapshot.mrs, visible)))
              .mrs;
          },
          ctx: () => codeCtx({ me: actingSeat(), members: config.members }),
          sandbox: loadSandbox,
        });
      case '/ready': {
        // Set to ready: clear draft, then run the team's ready actions; or,
        // with `action`, run that one kind alone. Same guards as /draft.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (config.forge.kind === 'gitlab' && !gitlabToken)
          return new Response('gitlab token not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseReviewRequestBody(body);
        const action = (body as { action?: unknown })?.action;
        if (
          !parsed ||
          (action !== undefined &&
            !READY_ACTION_KINDS.includes(action as ReadyActionKind))
        ) {
          return new Response(
            `expected { mrUrl: string, iid: number, action?: ${READY_ACTION_KINDS.join(' | ')} }`,
            { status: 400 }
          );
        }
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        if (onGitHub(mr) !== (config.forge.kind === 'github'))
          return new Response(FORGE_NOT_YET, { status: 400 });
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        if (readyRunning.has(parsed.mrUrl))
          return new Response(`already setting this ${boardNoun()} to ready`, {
            status: 409,
          });
        server.timeout(req, 0);
        const ports = readyPortsFor(mr, {
          setDraft: setDraftFor,
          addLabels: addLabelsFor,
          addReviewers: (current, usernames) =>
            reviewerWriteFor(current, repoName =>
              forgeAddReviewers(repoName, current.iid, usernames)
            ),
          requestTeam: (current, slug) =>
            reviewerWriteFor(current, repoName =>
              forgeRequestTeam(repoName, current.iid, slug)
            ),
          postTeam: async current => {
            if (!slackToken)
              return { ok: false, error: 'slack not configured' };
            const channel = withReviewChannel(
              () => channelForMR(config, current),
              Boolean
            );
            if (!channel) return { ok: false, error: NO_REVIEW_CHANNEL };
            const result = await postReviewRequest(
              slackToken,
              [current],
              channel,
              null
            );
            switch (result.kind) {
              case 'posted':
                return { ok: true };
              case 'linked':
              case 'already':
                return { ok: true, note: 'already in slack' };
              case 'failed':
                return { ok: false, error: result.error };
            }
          },
          notifyPeers: async current => {
            const pc = peering.current();
            const out = sendReadyNotice(
              { webUrl: parsed.mrUrl, iid: current.iid },
              {
                team: activeTeamUsernames(),
                self: peerUsername(config.defaultMember),
                peered: !!pc,
                enrolled: pc?.enrolled() ?? null,
                enqueue: d => enqueueOutbox(d),
              }
            );
            if (pc && out.ok && out.note?.startsWith('notified'))
              kickOutbox(pc.client);
            return out;
          },
        });
        let steps;
        let skipped: string | undefined;
        readyRunning.add(parsed.mrUrl);
        try {
          // The plan comes from the served row, Slack and all, as the
          // snapshot's code saw it.
          const answer = await readyPlanFor(
            codeRunner,
            async () => (await joinRowState([mr])).mrs[0]!,
            codeCtx({ me: actingSeat(), members: config.members })
          );
          if (!answer.ok) return new Response(answer.message, { status: 409 });
          const which = (action as ReadyActionKind | undefined) ?? 'all';
          // A team action asked for alone has nothing to run while the
          // team's ready code fails; clearing draft still works, and only a
          // whole Set to ready skipped anything worth saying.
          if (answer.skipped && which !== 'all' && which !== 'clearDraft')
            return new Response(answer.skipped, { status: 409 });
          if (which === 'all') skipped = answer.skipped;
          steps = await runReadyActions({
            actions: answer.plan,
            which,
            isDraft: mr.isDraft,
            ports,
          });
        } catch (err) {
          if (err instanceof UnknownReadyAction)
            return new Response(err.message, { status: 400 });
          throw err;
        } finally {
          readyRunning.delete(parsed.mrUrl);
        }
        cache.invalidate();
        return Response.json({
          ok: true,
          steps,
          ...(skipped ? { skipped } : {}),
        });
      }
      case '/mr/refresh': {
        // Re-read one MR from its forge into the daemon's store. The store's
        // routine sync only re-reads MRs whose updatedAt moved, and some
        // changes (an approval) never move it.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, iid } = (body ?? {}) as {
          mrUrl?: unknown;
          iid?: unknown;
        };
        if (typeof mrUrl !== 'string' || typeof iid !== 'number')
          return new Response('expected { mrUrl: string, iid: number }', {
            status: 400,
          });
        const mr = (await cache.get()).mrs.find(m => m.webUrl === mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${mrUrl}"`, {
            status: 400,
          });
        {
          const mismatch = iidMismatch({ mrUrl, iid }, mr);
          if (mismatch) return mismatch;
        }
        const repoId = mr.rtRepo ? repoIdentityField(mr.rtRepo) : null;
        if (!repoId)
          return new Response(`this ${boardNoun()} has no rt repo`, {
            status: 400,
          });
        const res = await rtCommand(
          'mr:get',
          { repoName: repoId, iid, refresh: true },
          { timeoutMs: 30_000 }
        );
        if (!res.ok)
          return new Response(res.error ?? 'refresh failed', { status: 502 });
        cache.invalidate();
        return Response.json({ ok: true });
      }
      case '/flock/menu':
      case '/flock/open': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, iid, action, index, label, command } = (body ?? {}) as {
          mrUrl?: unknown;
          iid?: unknown;
          action?: unknown;
          index?: unknown;
          label?: unknown;
          command?: unknown;
        };
        if (typeof mrUrl !== 'string' || typeof iid !== 'number')
          return new Response('expected { mrUrl: string, iid: number }', {
            status: 400,
          });
        const mr = (await cache.get()).mrs.find(m => m.webUrl === mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${mrUrl}"`, {
            status: 400,
          });
        {
          const mismatch = iidMismatch({ mrUrl, iid }, mr);
          if (mismatch) return mismatch;
        }
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        const repoName = mr.rtRepo ? repoIdentityField(mr.rtRepo) : null;
        if (!repoName)
          return new Response(`this ${boardNoun()} has no rt repo`, {
            status: 400,
          });
        const commands = parseFlockCommands(
          boardSetting<unknown>('board.flockCommands')
        );
        let menu: FlockMenu;
        try {
          menu = await buildFlockMenu(
            { webUrl: mrUrl, sourceBranch: mr.sourceBranch },
            repoName,
            commands,
            pathname === '/flock/open' ? actionFlockIo : defaultFlockIo
          );
        } catch (err) {
          return new Response(
            err instanceof Error ? err.message : String(err),
            { status: 502 }
          );
        }
        if (pathname === '/flock/menu') return Response.json(menu);

        if (
          action !== 'shell' &&
          action !== 'claude' &&
          action !== 'resume' &&
          action !== 'command'
        )
          return new Response('expected action: shell|claude|resume|command', {
            status: 400,
          });
        // Picked by position, checked by content: a setting edited between
        // the menu read and the click must not run a different command.
        const saved =
          action === 'command' && typeof index === 'number'
            ? commands[index]
            : undefined;
        if (
          action === 'command' &&
          (!saved || saved.label !== label || saved.command !== command)
        )
          return new Response(
            'that saved command changed; open the menu again',
            { status: 409 }
          );
        if (FLOCK_OPENS.has(mrUrl))
          return new Response(`already opening this ${boardNoun()} in flock`, {
            status: 409,
          });
        // Provisioning a worktree can outlast Bun's 60s idle timeout.
        server.timeout(req, 0);
        FLOCK_OPENS.add(mrUrl);
        try {
          let folder: string;
          if (action === 'resume') {
            if (!menu.resume)
              return new Response(`no work session for this ${boardNoun()}`, {
                status: 409,
              });
            if (menu.resume.livePane) {
              // A failed focus is not a gone session: resuming it again
              // would put two Claudes on one transcript.
              const { focused } = await focusPane({
                paneId: menu.resume.livePane,
              });
              return focused
                ? Response.json({ ok: true, focused: true })
                : new Response("couldn't focus the running session", {
                    status: 502,
                  });
            }
            if (menu.resume.worktreeGone || !menu.resume.worktree)
              return new Response("the session's worktree is gone", {
                status: 409,
              });
            folder = menu.resume.worktree;
          } else {
            folder =
              menu.tree ?? (await provisionMrTree(repoName, mr.sourceBranch));
          }
          const target = flockOpenUrl({
            folder,
            repo: menu.repoRoot ?? folder,
            label: mrTabLabel(mr.iid),
            kind: action,
            run: actionCommand(action, {
              session: menu.resume?.session,
              command: saved?.command,
            }),
            token: readFlockToken(),
          });
          await openInFlock(target);
          return Response.json({
            ok: true,
            provisioned: action !== 'resume' && !menu.tree,
          });
        } catch (err) {
          return new Response(
            err instanceof Error ? err.message : String(err),
            { status: 502 }
          );
        } finally {
          FLOCK_OPENS.delete(mrUrl);
        }
      }
      case '/mr/action': {
        // Fire one MR action (merge / rebase / auto-merge arm or cancel) on the
        // board's forge from the row menu, on the seat's own MR only. Which of
        // them shows is the client's job (the view-model's button state); the
        // forge still has the last word on permission.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (config.forge.kind === 'gitlab' && !gitlabToken)
          return new Response('gitlab token not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseMrActionBody(body);
        if (!parsed) {
          return new Response(
            'expected { mrUrl: string, iid: number, action: merge|rebase|setAutoMerge|cancelAutoMerge }',
            { status: 400 }
          );
        }
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        if (onGitHub(mr) !== (config.forge.kind === 'github'))
          return new Response(FORGE_NOT_YET, { status: 400 });
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        if (config.forge.kind === 'github') {
          const repoName = githubRepoName(mr);
          if (!repoName) return new Response(noRtRepo(), { status: 400 });
          server.timeout(req, 0);
          const result = await githubMrWrite(
            repoName,
            parsed.iid,
            parsed.action
          );
          if (result.kind !== 'done') return githubWriteFailure(result);
          cache.invalidate();
          const { mergeQueued, sourceBranchNotDeleted } = result;
          return Response.json({
            ok: true,
            mergeQueued,
            sourceBranchNotDeleted,
          });
        }
        const path = projectPathFromWebUrl(parsed.mrUrl, config);
        if (!path)
          return new Response(
            `could not derive a project path from "${parsed.mrUrl}"`,
            { status: 400 }
          );
        const result = await gitlabMrWrite(
          gitlab,
          path,
          parsed.iid,
          parsed.action,
          message =>
            console.error(
              `mr action ${parsed.action} failed for !${parsed.iid}: ${message}`
            )
        );
        if (result.kind === 'refused')
          return new Response(JSON.stringify({ reason: result.reason }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          });
        if (result.kind === 'failed')
          return new Response(
            `gitlab ${parsed.action} failed: ${result.message}`,
            { status: 502 }
          );
        // The cached snapshot predates the action; drop it so the next
        // /data.json reflects it instead of waiting out the cache TTL.
        cache.invalidate();
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/gate/answer': {
        // Answer a gate from the board UI, addressed by its own id -- an MR
        // can carry more than one live gate at once (review alongside
        // respond/doctor), so a card answers exactly the gate it renders,
        // never "whichever gate this MR has". The facility's gate:answer is
        // the single CAS arbiter; this proxies it (gates/answer.ts) and maps
        // the pure result onto HTTP status codes. Resume of a parked gate is
        // no longer triggered here -- it hangs off the gate/answered EVENT
        // (see gates/ingest.ts) so a console-answered gate resumes too.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const gateId = (body as { gateId?: unknown })?.gateId;
        const answers = (body as { answers?: unknown })?.answers;
        if (
          typeof gateId !== 'string' ||
          !gateId ||
          typeof answers !== 'object' ||
          answers === null ||
          Array.isArray(answers)
        ) {
          return new Response('expected { gateId: string, answers: object }', {
            status: 400,
          });
        }
        {
          const refused = await requireGateOwner(
            gateCache.rows().find(r => r.id === gateId)
          );
          if (refused) return refused;
        }
        const result = await answerGate(gateId, answers as GateAnswers, {
          isAnswerable: id =>
            isRowAnswerable(gateCache.rows().find(r => r.id === id)),
          answeredRow: id =>
            answeredWinner(gateCache.rows().find(r => r.id === id)),
          recordWinner: row => {
            gateCache.applyRow(row);
            sseNudge();
          },
          gateAnswer: gateAnswerFacility,
        });
        switch (result.kind) {
          case 'ok': {
            try {
              const picked = parseReReview(body);
              if (picked.length > 0) {
                for (const [mrUrl, state] of readRespondStates()) {
                  if (state.gateId !== gateId) continue;
                  if (state.gateKind !== 'respond-post') break;
                  const mr = (await cache.get()).mrs.find(
                    m => m.webUrl === mrUrl
                  );
                  if (!mr) break;
                  const accepted = acceptedReReview(
                    picked,
                    mr.reviewerLatches ?? [],
                    state.person
                  );
                  // Re-read after the cache await: a fresh launch in between
                  // owns the row now, and the patch must carry today's status.
                  const current = readRespondStates().get(mrUrl);
                  if (
                    current?.gateId === gateId &&
                    current.gateKind === 'respond-post' &&
                    accepted.length > 0
                  )
                    writeRespondState(respondFilePath(mrUrl), {
                      status: current.status,
                      pendingReReview: accepted,
                    });
                  break;
                }
              }
            } catch (err) {
              console.error(
                `gate answer: storing the re-review pick failed: ${err}`
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              headers: { 'content-type': 'application/json' },
            });
          }
          case 'conflict':
            return new Response(
              JSON.stringify({ ok: false, conflict: true, row: result.row }),
              {
                status: 409,
                headers: { 'content-type': 'application/json' },
              }
            );
          case 'not-found':
            return new Response(`unknown gate "${gateId}"`, { status: 404 });
          case 'invalid':
            return new Response(result.reason, { status: 400 });
          case 'unreachable':
            console.error(`gate answer: daemon unreachable: ${result.reason}`);
            return new Response('rt daemon unreachable, try again', {
              status: 502,
            });
        }
      }
      case '/gate/focus': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const gateId = (body as { gateId?: unknown })?.gateId;
        if (typeof gateId !== 'string' || !gateId)
          return new Response('expected { gateId: string }', { status: 400 });
        const row = gateCache.rows().find(r => r.id === gateId);
        if (!row)
          return new Response(`unknown gate "${gateId}"`, { status: 404 });
        const resolved = resolveGateFocusTarget(
          gateOrigin(row),
          await livePanesOrNull(),
          mrLanesForSubject(row.subject)
        );
        if (!resolved.ok) {
          return new Response(
            JSON.stringify({ ok: false, error: resolved.reason }),
            {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        try {
          const { focused } = await focusPane({
            paneId: resolved.paneId,
            tabId: resolved.tabId,
          });
          if (!focused) {
            return new Response(
              JSON.stringify({ ok: false, error: 'focus failed' }),
              {
                status: 502,
                headers: { 'content-type': 'application/json' },
              }
            );
          }
        } catch (err) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
            {
              status: 502,
              headers: { 'content-type': 'application/json' },
            }
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/dismiss': {
        // The status line's "dismiss" on a failed lane: stamp the lane
        // dismissed so the row stops showing it. Nothing is deleted and no
        // status changes -- the stamp only outranks the state it was written
        // against (see laneDismissed), so a later launch or a status write
        // from the pane brings the lane back on its own.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, lane } = (body ?? {}) as {
          mrUrl?: unknown;
          lane?: unknown;
        };
        if (typeof mrUrl !== 'string' || !mrUrl)
          return new Response('expected { mrUrl: string, lane: string }', {
            status: 400,
          });
        if (lane !== 'review' && lane !== 'respond' && lane !== 'doctor')
          return new Response('lane must be review, respond or doctor', {
            status: 400,
          });
        const now = Date.now();
        // The stamp is the whole write: re-stating the status read a moment
        // ago could clobber one the pane wrote in between, and a dismissal
        // is not a lifecycle event.
        const handle =
          lane === 'review'
            ? reviewFilePath(mrUrl)
            : lane === 'respond'
              ? respondFilePath(mrUrl)
              : doctorFilePath(mrUrl);
        if (!dismissByHandle(handle, now))
          return new Response(`no ${lane} row at "${handle}"`, { status: 404 });
        return new Response(JSON.stringify({ ok: true, dismissedAt: now }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/review/drop': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl } = (body ?? {}) as { mrUrl?: unknown };
        if (typeof mrUrl !== 'string' || !mrUrl)
          return new Response('expected { mrUrl: string }', { status: 400 });
        const result = await dropReview(mrUrl, {
          rows: () => gateCache.rows(),
          gateClose,
          reviewLane: url => {
            const lane = readReviewStates().get(url);
            return lane && { ...lane, tabId: lane.tabId || undefined };
          },
          closeTab: tabId => closeTab(tabId),
          settleReview: url => {
            // The stamp must come last and share the write's clock: any
            // later write outranks a dismissal.
            const handle = reviewFilePath(url);
            const now = Date.now();
            writeReviewState(
              handle,
              { status: 'done', message: 'review discarded', tabId: '' },
              now
            );
            dismissByHandle(handle, now);
          },
          logError: message => console.error(message),
        });
        if (result.closed === 0 && result.failed > 0)
          return new Response('the daemon refused to close the review gate', {
            status: 502,
          });
        if (result.closed === 0)
          return new Response(
            `no open or parked review gate on this ${boardNoun()}`,
            {
              status: 404,
            }
          );
        return new Response(JSON.stringify({ ok: true, ...result }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/triage/stand-down': {
        // The row menu's "never diagnose this stack": a sticky per-MR flag
        // runTriage checks (self or any ancestor) before every dispatch --
        // see triage/run.ts's isStoodDown. Turning it on also cleans up
        // whatever the doctor left on THIS MR's own row, AND every
        // descendant's (a stand-down covers the whole stack, but only the
        // submitted MR's own memory flag is set -- descendants inherit it
        // via isStoodDown's ancestor walk): a stale error or open escalation
        // gate (writeDoctorState to a terminal status auto-closes it, see
        // gates/cache.ts's isAnsweredRowTerminal), any held draft note, and
        // a live pane if one is still running.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, on } = (body ?? {}) as {
          mrUrl?: unknown;
          on?: unknown;
        };
        if (typeof mrUrl !== 'string' || !mrUrl)
          return new Response('expected { mrUrl: string, on: boolean }', {
            status: 400,
          });
        if (typeof on !== 'boolean')
          return new Response('expected { mrUrl: string, on: boolean }', {
            status: 400,
          });
        // Resolve + authorize from the snapshot rather than trusting the
        // body: the client-side row-menu gate (own MRs only) is not a
        // security boundary on its own.
        const snapshot = await cache.get();
        const resolved = resolveStandDownTarget(
          mrUrl,
          snapshot.mrs,
          config.defaultMember,
          config.forge.kind
        );
        if (!resolved.ok)
          return new Response(resolved.error, { status: resolved.status });
        const { mr, descendants } = resolved;
        {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }

        const dayStamp = new Date().toISOString().slice(0, 10);
        // Serialized behind the same claim bin/triage.ts's own pass holds
        // across its read-await-write: without it, a triage pass reading
        // memory while this request is in flight (or vice versa) can drop
        // either side's write -- see writeStandDown and tryClaimCron's own
        // doc comment. A few short retries cover the common case (the claim
        // is usually free); a live holder mid-launch is rare enough that
        // refusing outright beats risking a silent lost write.
        const claimed = await claimTriageMemory();
        if (claimed === false)
          return new Response('triage is busy, try again', { status: 503 });
        try {
          writeStandDown(mr.webUrl!, on, dayStamp);
        } finally {
          releaseCron(claimed);
        }

        if (on) {
          for (const target of [mr, ...descendants]) {
            if (!target.webUrl) continue;
            const plan = planStandDown(
              readDoctorStates().get(target.webUrl),
              DOCTOR_IN_FLIGHT
            );
            if (plan.paneToNudge) {
              try {
                await sendPaneText(plan.paneToNudge, STAND_DOWN_PANE_MESSAGE);
              } catch (err) {
                console.error(
                  `stand-down pane nudge failed: ${err instanceof Error ? err.message : err}`
                );
              }
            }
            if (plan.clearDoctorState) {
              writeDoctorState(doctorFilePath(target.webUrl), {
                mrUrl: target.webUrl,
                iid: target.iid,
                status: 'done',
                message: 'stood down by operator',
              });
            }
            for (const d of heldDraftsByMr(readDrafts()).get(target.webUrl) ??
              []) {
              writeDraft(target.webUrl, d.kind, { status: 'dismissed' });
            }
          }
        }

        return new Response(JSON.stringify({ ok: true, standDown: on }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/note': {
        // The row's own note (B10): the seat's plain-text annotation on one
        // MR. An empty body clears it, which is the editor's only delete.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, text, expectedText } = (body ?? {}) as {
          expectedText?: unknown;
          mrUrl?: unknown;
          text?: unknown;
        };
        if (typeof mrUrl !== 'string' || !mrUrl || typeof text !== 'string')
          return new Response('expected { mrUrl: string, text: string }', {
            status: 400,
          });
        if (text.length > MAX_NOTE_LEN)
          return new Response(`note longer than ${MAX_NOTE_LEN} characters`, {
            status: 400,
          });
        if (expectedText !== undefined && typeof expectedText !== 'string')
          return new Response('expected a string for expectedText', {
            status: 400,
          });
        const note = saveNoteIfCurrent(mrUrl, text, expectedText);
        if (note === false)
          return new Response('note changed', { status: 409 });
        return new Response(
          JSON.stringify({
            ok: true,
            note: note?.text ?? null,
            noteAt: note?.at ?? null,
          }),
          { headers: { 'content-type': 'application/json' } }
        );
      }
      case '/reconciler/clear': {
        // Proxies the daemon's `reconciler:clear` command: tombstones a
        // dead/hidden executor's kv entry and closes its other gates. The
        // orphan strip's own "clear" button is the only caller. Same
        // pathname-is-command-name, envelope-in-the-body contract as
        // `fetchReconcilerView` above -- an `{ok: false}` envelope at HTTP
        // 200 is a daemon-side refusal, not success, and degrades to a 502
        // here rather than throwing, since the reconciler view itself is
        // refetched fresh on the next /data.json poll rather than cached.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const agentId = (body as { agentId?: unknown })?.agentId;
        if (typeof agentId !== 'string' || !agentId)
          return new Response('expected { agentId: string }', {
            status: 400,
          });
        const res = await clearClosedPeerReviews(agentId, {
          ...closedPeerReviewIO(),
          onReportError: err =>
            console.error(
              `closed pane report failed: ${err instanceof Error ? err.message : err}`
            ),
          clearExecutor: () =>
            rtCommand('reconciler:clear', { agentId }, { timeoutMs: 5000 }),
          settleReview: mrUrl =>
            writeReviewState(reviewFilePath(mrUrl), {
              status: 'error',
              message: 'pane closed',
            }),
          settleResponds: (clearedAgent, sessionId) => {
            const settle = lanesClearedByExecutor(
              clearedAgent,
              sessionId,
              new Map(),
              readRespondStates()
            );
            for (const mrUrl of settle.responds) {
              const state = writeRespondState(respondFilePath(mrUrl), {
                status: 'error',
                message: 'pane closed',
              });
              if (state.responseId)
                void retireResponse(state.responseId, getStateDb());
            }
          },
        });
        if (!res.ok) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: res.error ?? 'reconciler clear failed',
            }),
            { status: 502, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/nudge': {
        // Ask a peer's agent for a re-review of YOUR OWN MR. The board only
        // relays the human's click; all policy runs in the peer's triage.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        const pc = peering.current()?.client;
        if (!pc)
          return new Response('this board is not peering', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseReviewRequestBody(body);
        const reviewer = (body as { reviewer?: unknown })?.reviewer;
        const rawKind = (body as { kind?: unknown })?.kind;
        if (
          !parsed ||
          typeof reviewer !== 'string' ||
          !reviewer.trim() ||
          (rawKind !== undefined &&
            rawKind !== 'review' &&
            rawKind !== 're-review' &&
            rawKind !== 'respond')
        ) {
          return new Response(
            'expected { mrUrl: string, iid: number, reviewer: string, kind?: "review" | "re-review" | "respond" }',
            { status: 400 }
          );
        }
        const kind: AskKind = rawKind === undefined ? 're-review' : rawKind;
        const rawNote = (body as { note?: unknown })?.note;
        if (rawNote !== undefined && typeof rawNote !== 'string')
          return new Response('note must be a string', { status: 400 });
        const note = rawNote?.trim() || undefined;
        if (note && note.length > 500)
          return new Response('note is over 500 characters', { status: 400 });
        const snapshot = await cache.get();
        const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
        if (!mr)
          return new Response(`unknown ${boardNoun()} "${parsed.mrUrl}"`, {
            status: 400,
          });
        {
          const mismatch = iidMismatch(parsed, mr);
          if (mismatch) return mismatch;
        }
        // Review asks travel author -> reviewer about your own MR; a respond
        // ask is the reverse, reviewer -> author about theirs, and only ever
        // to the author.
        if (kind === 'respond') {
          if (ownedHere(mr))
            return new Response('cannot ask yourself to respond', {
              status: 403,
            });
          if (
            canonicalUsername(reviewer) !==
            canonicalUsername(mr.author.username)
          )
            return new Response(
              `a respond ask goes to the ${boardNoun()} author`,
              {
                status: 400,
              }
            );
        } else {
          const refused = requireOwnMr(mr);
          if (refused) return refused;
        }
        const { draft, unsentWhy } = await sealedAsk(
          sealDeps,
          reviewer,
          kind,
          { mrUrl: parsed.mrUrl, iid: parsed.iid },
          { title: mr.title, sourceBranch: mr.sourceBranch, note }
        );
        // Publish inline rather than queue-and-forget: a 4xx (usually 422, the
        // reviewer has no board on the switchboard) is permanent, and the drain
        // would drop it with only a log -- leaving the clicker an "ok" and a
        // chip reading "requested" for 48h for a send that can never happen.
        const status = await pc.publish(draft);
        const cls = classifySend(status);
        if (cls === 'drop') {
          // 422 is the relay's unknown-recipient answer, and the only 4xx a
          // human can act on -- the rest are this board's problem, not theirs.
          const why =
            status === 422
              ? `reviewer "${canonicalUsername(reviewer)}" is not on the switchboard`
              : `nudge rejected by relay (${status})`;
          return new Response(why, { status: 409 });
        }
        // Retryable (network or 5xx): queue it for the 60s tick. The chip
        // honestly reads "requested" while the outbox keeps trying.
        if (cls === 'retry') enqueueOutbox(draft);
        // Record the ask either way: an inbound outcome needs a file to resolve
        // against, even while the send is still queued.
        writeSentNudge({
          nudgeId: draft.id,
          mrUrl: parsed.mrUrl,
          iid: parsed.iid,
          reviewer: canonicalUsername(reviewer),
          sentAt: Date.now(),
          kind,
        });
        return new Response(
          JSON.stringify({
            ok: true,
            ...(cls === 'retry' ? { queued: true } : {}),
            ...(note && unsentWhy
              ? { noteSent: false, noteReason: unsentWhy }
              : {}),
          }),
          {
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      case '/asks/accept': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { id, alwaysAllow } = (body ?? {}) as {
          id?: unknown;
          alwaysAllow?: unknown;
        };
        if (
          typeof id !== 'string' ||
          !id ||
          (alwaysAllow !== undefined && typeof alwaysAllow !== 'boolean')
        )
          return new Response(
            'expected { id: string, alwaysAllow?: boolean }',
            {
              status: 400,
            }
          );
        const from = readNudges().find(n => n.id === id)?.from;
        const result = await acceptAsk(id, askDeps(await cache.get()));
        // Saved only once the accept went through: a refused or failed
        // accept leaves the teammate's next ask waiting for a go-ahead.
        if (alwaysAllow === true && from && result.ok) {
          try {
            setSetting(
              'board.peerAsksAlwaysAllow',
              [
                ...new Set([
                  ...loadPeerAsksAlwaysAllow(),
                  canonicalUsername(from),
                ]),
              ],
              'user'
            );
          } catch (err) {
            console.error(
              `board: could not save always-allow for ${from}: ${err instanceof Error ? err.message : err}`
            );
          }
        }
        return result.ok
          ? jsonOk()
          : new Response(result.message, { status: result.status });
      }
      case '/asks/decline': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { id, reason, note } = (body ?? {}) as {
          id?: unknown;
          reason?: unknown;
          note?: unknown;
        };
        if (
          typeof id !== 'string' ||
          !id ||
          (reason !== undefined &&
            (typeof reason !== 'string' ||
              !Object.hasOwn(DECLINE_REASONS, reason))) ||
          (note !== undefined &&
            (typeof note !== 'string' || note.length > 500))
        )
          return new Response(
            'expected { id: string, reason?: "busy" | "not-my-area" | "later", note?: string (500 max) }',
            { status: 400 }
          );
        const result = await declineAsk(
          id,
          {
            ...(reason ? { reason: reason as DeclineReason } : {}),
            ...(note ? { note } : {}),
          },
          askDeps(await cache.get())
        );
        return result.ok
          ? Response.json(result)
          : new Response(result.message, { status: result.status });
      }
      case '/asks/always-allow': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { username, allow } = (body ?? {}) as {
          username?: unknown;
          allow?: unknown;
        };
        if (
          typeof username !== 'string' ||
          !username.trim() ||
          typeof allow !== 'boolean'
        )
          return new Response('expected { username: string, allow: boolean }', {
            status: 400,
          });
        const who = canonicalUsername(username);
        const next = loadPeerAsksAlwaysAllow();
        if (allow) next.add(who);
        else next.delete(who);
        try {
          setSetting('board.peerAsksAlwaysAllow', [...next], 'user');
        } catch (err) {
          console.error(
            `board: could not save always-allow for ${who}: ${err instanceof Error ? err.message : err}`
          );
          return new Response('could not save always-allow', { status: 500 });
        }
        return jsonOk();
      }
      case '/nudge/dismiss': {
        // The sent-ask band's dismiss: drop this board's own record of the
        // ask for one MR, and stamp that reviewer's state dismissed so its
        // parked or errored review cannot take the band back. Nothing is sent
        // to the peer.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl } = (body ?? {}) as { mrUrl?: unknown };
        if (typeof mrUrl !== 'string' || !mrUrl)
          return new Response('expected { mrUrl: string }', { status: 400 });
        const dropped = dismissSentNudge(mrUrl);
        if (dropped) dismissPeerReview(mrUrl, dropped.reviewer);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/peer-review/dismiss': {
        // The band's dismiss of a review a peer's board lost: stamp this
        // board's copy of that reviewer's state. Nothing is sent to the peer.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, reviewer } = (body ?? {}) as {
          mrUrl?: unknown;
          reviewer?: unknown;
        };
        if (
          typeof mrUrl !== 'string' ||
          !mrUrl ||
          typeof reviewer !== 'string' ||
          !reviewer
        )
          return new Response('expected { mrUrl: string, reviewer: string }', {
            status: 400,
          });
        dismissPeerReview(mrUrl, reviewer);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }
      case '/peer-review/remind': {
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, reviewer } = (body ?? {}) as {
          mrUrl?: unknown;
          reviewer?: unknown;
        };
        if (
          typeof mrUrl !== 'string' ||
          !mrUrl ||
          typeof reviewer !== 'string' ||
          !reviewer
        )
          return new Response('expected { mrUrl: string, reviewer: string }', {
            status: 400,
          });
        // An MR this board does not list falls through to the handler's own 404.
        const listed = (await cache.get()).mrs.find(m => m.webUrl === mrUrl);
        const refused = listed ? requireOwnMr(listed) : null;
        if (refused) return refused;
        const result = await remindReviewer(mrUrl, reviewer);
        return 'message' in result
          ? new Response(result.message, { status: result.status })
          : new Response(JSON.stringify(result.body ?? {}), {
              status: result.status,
              headers: { 'content-type': 'application/json' },
            });
      }
      case '/peer/boards': {
        if (req.method !== 'GET')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        if (!switchboardAdminToken)
          return new Response(
            'this board holds no switchboard admin token, so it cannot list peered boards',
            {
              status: 400,
            }
          );
        const r = await listPeerBoards({
          url: config.switchboard.url,
          adminToken: switchboardAdminToken,
        });
        return new Response(r.body, {
          status: r.status,
          headers:
            r.status === 200
              ? { 'content-type': 'application/json' }
              : undefined,
        });
      }
      case '/review/report': {
        // The agent's written review markdown for one MR. Read-only display
        // data, so it's available on the tunnel too (like the status badge),
        // not local-gated the way launching a review is.
        const mrUrl = new URL(req.url).searchParams.get('mr');
        if (!mrUrl) return new Response('expected ?mr=<url>', { status: 400 });
        const report = readReviewReport(mrUrl);
        if (report === null)
          return new Response('no review yet', { status: 404 });
        return new Response(report, {
          headers: { 'content-type': 'text/markdown; charset=utf-8' },
        });
      }
      case '/review/report.json': {
        // The agent's structured review JSON for one MR, same read-only,
        // tunnel-available shape as /review/report above.
        const mrUrl = new URL(req.url).searchParams.get('mr');
        if (!mrUrl) return new Response('expected ?mr=<url>', { status: 400 });
        const report = readReviewReportJson(mrUrl);
        if (report === null)
          return new Response('no structured review yet', { status: 404 });
        return new Response(report, {
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      case '/respond/report': {
        // The fill's written adjudication markdown for one MR -- same
        // read-only, tunnel-available shape as /review/report above.
        const mrUrl = new URL(req.url).searchParams.get('mr');
        if (!mrUrl) return new Response('expected ?mr=<url>', { status: 400 });
        const report = readRespondReport(mrUrl);
        if (report === null)
          return new Response('no respond report yet', { status: 404 });
        return new Response(report, {
          headers: { 'content-type': 'text/markdown; charset=utf-8' },
        });
      }
      case '/slack/resolve': {
        // Find (and cache) the MR's review-request message in the team channel.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (!slackToken)
          return new Response('slack not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const parsed = parseReviewRequestBody(body);
        if (!parsed)
          return new Response('expected { mrUrl: string, iid: number }', {
            status: 400,
          });
        const { channel } = (body ?? {}) as { channel?: unknown };
        const allowedChannels = configuredSlackChannels(config);
        if (
          channel !== undefined &&
          (typeof channel !== 'string' || !allowedChannels.includes(channel))
        ) {
          return new Response(
            `"channel" must be one of ${allowedChannels.join(', ')}`,
            { status: 400 }
          );
        }
        try {
          const snapshot = await cache.get();
          const mr = snapshot.mrs.find(m => m.webUrl === parsed.mrUrl);
          const resolvedChannel = withReviewChannel(
            () =>
              typeof channel === 'string'
                ? channel
                : mr
                  ? channelForMR(config, mr)
                  : config.slack.channel,
            Boolean
          );
          if (!resolvedChannel)
            return new Response(NO_REVIEW_CHANNEL, { status: 400 });
          const ref = await resolveSlackRef(
            slackToken,
            resolvedChannel,
            parsed.mrUrl,
            parsed.iid
          );
          return new Response(
            JSON.stringify({
              ok: true,
              status: ref.status,
              permalink: ref.permalink,
              reactions: ref.reactions ?? [],
              checkedAt: ref.checkedAt,
            }),
            { headers: { 'content-type': 'application/json' } }
          );
        } catch (err) {
          return new Response(
            `slack resolve failed: ${err instanceof Error ? err.message : err}`,
            { status: 502 }
          );
        }
      }
      case '/slack/refresh': {
        // Forced sweep for the posted-to-slack filter: every notfound ref is
        // re-checked against a fresh channel index; found refs are left alone.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        // Bodyless, so requireJsonBody cannot stand in for the Origin check.
        if (!isLocalRequest(req, server) || !hasLocalOrigin(req))
          return new Response('forbidden', { status: 403 });
        if (!slackToken)
          return new Response('slack not configured', { status: 400 });
        try {
          const { resolved, failed } = await runSlackSweep(true);
          return new Response(JSON.stringify({ ok: true, resolved, failed }), {
            headers: { 'content-type': 'application/json' },
          });
        } catch (err) {
          return new Response(
            `slack refresh failed: ${err instanceof Error ? err.message : err}`,
            { status: 502 }
          );
        }
      }
      case '/slack/post': {
        // Post an MR (or a summary of many MRs) to the configured channel and
        // write a slack ref pinned to the new message so reactions target it.
        // Item lines always render server-side from config templates against
        // the board cache. The header line is client-supplied, but
        // sanitizeHeader Slack-escapes it, so it cannot form a <url|anchor>
        // link, an <@user> mention, or an <!channel>/<!here> broadcast. A bare
        // URL in the header still auto-links (Slack does that itself); that's
        // accepted -- it's the local user's own words under their own token.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (!slackToken)
          return new Response('slack not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrls, header, channel } = (body ?? {}) as {
          mrUrls?: unknown;
          header?: unknown;
          channel?: unknown;
        };
        if (
          !Array.isArray(mrUrls) ||
          mrUrls.length === 0 ||
          !mrUrls.every(u => typeof u === 'string')
        ) {
          return new Response('expected { mrUrls: string[] }', { status: 400 });
        }
        const headerOverride =
          header === undefined ? null : sanitizeHeader(header);
        if (header !== undefined && headerOverride === null) {
          return new Response(
            `"header" must be a non-empty string of at most ${MAX_HEADER_LEN} characters`,
            { status: 400 }
          );
        }
        const allowedChannels = configuredSlackChannels(config);
        if (
          channel !== undefined &&
          (typeof channel !== 'string' || !allowedChannels.includes(channel))
        ) {
          return new Response(
            `"channel" must be one of ${allowedChannels.join(', ')}`,
            { status: 400 }
          );
        }
        const snapshot = await cache.get();
        const byUrl = new Map(snapshot.mrs.map(m => [m.webUrl, m] as const));
        const picked = (mrUrls as string[])
          .map(u => byUrl.get(u))
          .filter((m): m is BoardMR => !!m);
        if (picked.length !== mrUrls.length) {
          return new Response('one or more mrUrls are not on the board', {
            status: 400,
          });
        }
        // A summary that lists someone else's MR is refused whole rather than
        // trimmed: the header was written for the list as sent.
        for (const m of picked) {
          const refused = requireOwnMr(m);
          if (refused) return refused;
        }
        // An explicit body channel (already validated above) always wins.
        // Otherwise derive per-MR: resolve/sweeper look in the tab's channel
        // via channelForMR, so a post with no explicit channel must land
        // there too, or the ref would pin the wrong channelId. A multi-MR
        // post only has one channel to post to, so every picked MR must
        // resolve to the same one.
        let targetChannel: string;
        if (typeof channel === 'string') {
          targetChannel = channel;
        } else {
          const resolved = withReviewChannel(
            () => new Set(picked.map(m => channelForMR(config, m))),
            channels => !channels.has('')
          );
          if (resolved.size > 1) {
            return new Response(
              `${boardNouns()} span Slack channels; post them per tab`,
              {
                status: 400,
              }
            );
          }
          targetChannel = [...resolved][0]!;
        }
        if (!targetChannel)
          return new Response(NO_REVIEW_CHANNEL, { status: 400 });
        const result = await postReviewRequest(
          slackToken,
          picked,
          targetChannel,
          headerOverride
        );
        switch (result.kind) {
          case 'linked':
            return Response.json({
              ok: true,
              linked: true,
              permalink: result.permalink,
            });
          case 'already':
            return new Response(`already in slack: ${result.refs.join(', ')}`, {
              status: 409,
            });
          case 'failed':
            return new Response(
              `slack ${result.step} failed: ${result.error}`,
              {
                status: 502,
              }
            );
          case 'posted':
            return Response.json({
              ok: true,
              posted: result.posted,
              permalink: result.permalink,
            });
        }
      }
      case '/slack/owners/preview':
      case '/slack/owners/post': {
        // Preview says which Code Owner channels an MR would post to; post
        // sends to the channels the user confirmed. Post rebuilds the plan
        // and takes only channels in it, so the request can never name a
        // channel the MR's own section names do not.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (!slackToken)
          return new Response('slack not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, team, channels, texts } = (body ?? {}) as {
          mrUrl?: unknown;
          team?: unknown;
          channels?: unknown;
          texts?: unknown;
        };
        if (typeof mrUrl !== 'string')
          return new Response('expected { mrUrl: string }', { status: 400 });
        const mr = (await cache.get()).mrs.find(m => m.webUrl === mrUrl);
        if (!mr)
          return new Response(`${boardNoun()} is not on the board`, {
            status: 400,
          });
        const refused = requireOwnMr(mr);
        if (refused) return refused;
        if (pathname === '/slack/owners/preview')
          return ownersPreviewOrPost(mr, slackToken, null);
        if (ownerPostsRunning.has(mrUrl))
          return new Response(
            `a post for this ${boardNoun()} is still running`,
            {
              status: 409,
            }
          );
        ownerPostsRunning.add(mrUrl);
        try {
          return await ownersPreviewOrPost(mr, slackToken, {
            team,
            channels,
            texts,
          });
        } finally {
          ownerPostsRunning.delete(mrUrl);
        }
      }
      case '/slack/react': {
        // Add or remove a review-signal reaction (eyes/speech_balloon/white_check_mark)
        // on the MR's cached review-request message. `remove: true` unreacts.
        if (req.method !== 'POST')
          return new Response('method not allowed', { status: 405 });
        if (!isLocalRequest(req, server))
          return new Response('forbidden', { status: 403 });
        {
          const notJson = requireJsonBody(req);
          if (notJson) return notJson;
        }
        if (!slackToken)
          return new Response('slack not configured', { status: 400 });
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response('invalid json', { status: 400 });
        }
        const { mrUrl, emoji, remove } = (body ?? {}) as {
          mrUrl?: unknown;
          emoji?: unknown;
          remove?: unknown;
        };
        const allowed = Object.values(config.slack.emoji);
        if (
          typeof mrUrl !== 'string' ||
          typeof emoji !== 'string' ||
          !allowed.includes(emoji)
        ) {
          return new Response(
            `expected { mrUrl: string, emoji: one of ${allowed.join('|')}, remove?: boolean }`,
            { status: 400 }
          );
        }
        try {
          const ref =
            remove === true
              ? await unreactFromMR(slackToken, mrUrl, emoji)
              : await reactToMR(slackToken, mrUrl, emoji);
          return new Response(
            JSON.stringify({
              ok: true,
              ...canonicalMarks({
                reactions: ref.reactions ?? [],
                reactedBy: ref.reactedBy,
              }),
            }),
            {
              headers: { 'content-type': 'application/json' },
            }
          );
        } catch (err) {
          return new Response(
            `slack react failed: ${err instanceof Error ? err.message : err}`,
            { status: 502 }
          );
        }
      }
      default:
        return new Response('not found', { status: 404 });
    }
  },
});

console.log(`the board serving on http://localhost:${port}`);

// Warm the cache at startup so the first visitor after a (re)start gets a
// ready snapshot instead of waiting on the cold fetch.
void cache.get().catch(() => {});

/**
 * Background sweep: resolve Slack refs for every MR on the board that doesn't
 * have one yet, and retry `notfound` refs older than one sweep interval (an MR
 * posted just now won't be in the index until the next sync). `force` retries
 * every `notfound` ref regardless of age; the posted-to-slack filter's
 * on-demand refresh uses it. Sweeps are serialized: one requested mid-sweep
 * runs after the current one, never alongside it.
 */
let sweepChain: Promise<unknown> = Promise.resolve();
let autoResolveTimer: ReturnType<typeof setTimeout> | undefined;

/** The token Slack last rejected, and why; cleared by a sweep Slack accepts. */
let slackRejection: { token: string; error: string } | null = null;

function currentSlackIssue(token: string | null): SlackIssue | null {
  return slackIssueFor({
    token,
    rejection: slackRejection,
    secretsFailure: token ? null : boardSecretsFailure(),
    channels: configuredSlackChannels(config),
  });
}

async function sweepOnce(
  force: boolean
): Promise<{ resolved: number; failed: number }> {
  const slackToken = await getSlackToken();
  if (!slackToken) return { resolved: 0, failed: 0 };
  const state = await slackTokenState(slackToken);
  if (typeof state === 'object') {
    slackRejection = { token: slackToken, error: state.rejected };
    // Read the store again next time: a reconnect writes a new token there.
    getSlackToken.invalidate();
    return { resolved: 0, failed: 0 };
  }
  if (state === 'ok') slackRejection = null;
  const snapshot = await cache.get().catch(() => null);
  if (!snapshot) return { resolved: 0, failed: 0 };
  const retryAfter =
    Date.now() - config.slack.autoResolveIntervalMinutes * 60_000;
  const targets = slackSweepTargets(snapshot.mrs, readSlackRefs(), {
    retryAfter,
    force,
  });
  const result = await sweepSlackRefs(
    slackToken,
    targets.flatMap(mr => {
      const channel = channelForMR(config, mr);
      return channel ? [{ mrUrl: mr.webUrl!, iid: mr.iid, channel }] : [];
    })
  );
  for (const e of result.errors) console.error(`auto-resolve ${e}`);
  const refs = readSlackRefs();
  const stale = snapshot.mrs.flatMap(mr => {
    const ref = mr.webUrl ? refs.get(mr.webUrl) : undefined;
    const channel = channelForMR(config, mr);
    return ref?.status === 'found' &&
      channel &&
      (force || ref.checkedAt < retryAfter)
      ? [{ ref, channel }]
      : [];
  });
  const verified = await verifyFoundRefs(slackToken, stale);
  for (const e of verified.errors) console.error(`slack verify ${e}`);
  const owners = await refreshOwnerPosts(
    slackToken,
    snapshot.mrs.flatMap(mr => (mr.webUrl ? [mr.webUrl] : [])),
    { retryAfter, force }
  );
  for (const e of owners.errors) console.error(`owner post check ${e}`);
  return { resolved: result.resolved, failed: result.failed };
}

function runSlackSweep(
  force = false
): Promise<{ resolved: number; failed: number }> {
  const run = () => sweepOnce(force);
  const result = sweepChain.then(run, run);
  sweepChain = result.catch(() => {});
  return result;
}

async function scheduleAutoResolve(): Promise<void> {
  const mins = config.slack.autoResolveIntervalMinutes;
  if (mins <= 0) {
    clearTimeout(autoResolveTimer);
    return;
  }
  await getSlackToken();
  // Cleared here, after this function's only await, not before it -- two
  // overlapping calls (e.g. boot racing a config reload) both suspend on the
  // same memoized getSlackToken() and resume in call order, so the second
  // one's clear reliably cancels whatever the first one just armed, instead
  // of both arming independently and orphaning a timer forever.
  clearTimeout(autoResolveTimer);
  // Armed with no token too: each sweep reads the store again, so a token
  // connected after boot starts sweeping without a board restart.
  const tick = () => {
    void runSlackSweep().catch(err =>
      console.error(
        `auto-resolve sweep failed: ${err instanceof Error ? err.message : err}`
      )
    );
    autoResolveTimer = setTimeout(tick, mins * 60_000);
  };
  // Kick a first sweep shortly after startup so the board fills in without a wait.
  autoResolveTimer = setTimeout(tick, 5_000);
}

void scheduleAutoResolve();

// ── rt relay → board push ────────────────────────────────────────────────
// An rt broadcast about a mapped repo means the store changed: refetch the
// snapshot (a socket read — the daemon already did the API work) and nudge
// every connected browser to re-pull /data.json. Coalesced so an event
// burst (one push = MR + pipeline + discussions frames) refreshes once.
const RELAY_TYPES = new Set([
  'project-mrs',
  'discussions:update',
  'discussions:new-comments',
]);
const RELAY_COALESCE_MS = 750;
const sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const sseEncoder = new TextEncoder();

const SSE_HEARTBEAT_MS = 25_000;

function sseSend(frame: Uint8Array): void {
  for (const client of sseClients) {
    try {
      client.enqueue(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

/** A running sync's lines so far, over whatever the row last saved. */
function withLiveSyncLogs(
  doctors: Map<string, DoctorState>
): Map<string, DoctorState> {
  for (const [mrUrl, log] of LIVE_SYNC_LOGS) {
    const row = doctors.get(mrUrl);
    if (row?.status === 'syncing')
      doctors.set(mrUrl, { ...row, syncLog: [...log] });
  }
  return doctors;
}

/** A named event, so the page's plain message handler (a full re-pull)
    never sees it. */
function sseSyncLine(mrUrl: string, line: string): void {
  sseSend(
    sseEncoder.encode(
      `event: sync-line\ndata: ${JSON.stringify({ mrUrl, line })}\n\n`
    )
  );
}

function sseSyncStart(mrUrl: string): void {
  sseSend(
    sseEncoder.encode(
      `event: sync-start\ndata: ${JSON.stringify({ mrUrl })}\n\n`
    )
  );
}

function sseNudge(): void {
  sseSend(sseEncoder.encode('data: changed\n\n'));
}

/** Dev live reload: the one message the client answers with a page reload
    instead of a data re-pull. */
function sseReload(): void {
  sseSend(sseEncoder.encode('data: reload\n\n'));
}

// Comment frames keep quiet connections under Bun's idleTimeout and prune
// clients that vanished without a cancel. EventSource ignores comment lines.
setInterval(() => sseSend(sseEncoder.encode(': ping\n\n')), SSE_HEARTBEAT_MS);

// ── Gate sweep: park unanswered gates, reconcile missed closes ────────────
const GATE_SWEEP_MS = 60_000;

// No wired escalation notifier fits a gate-park signal (notifyEscalation is
// triage/doctor-scoped and unused elsewhere); the console lines below are the
// courtesy notify -- the facility's own `gate/parked` event, relayed back
// through ingestRelayFrame, is what actually patches the cache and nudges
// SSE clients.
function sweepActionIo(): ExecuteSweepActionIo {
  return {
    gatePark,
    closeTab,
    review: { writeState: writeReviewState, filePath: reviewFilePath },
    respond: { writeState: writeRespondState, filePath: respondFilePath },
    doctor: { writeState: writeDoctorState, filePath: doctorFilePath },
    now: () => Date.now(),
    graceMinutes: config.gateGraceMinutes,
    reviewRunStartedAt: mrUrl => readReviewStates().get(mrUrl)?.runStartedAt,
    markReviewParked: recordLocalPark,
    onReviewParked: async (mrUrl, parkedAt) => {
      const lane = readReviewStates().get(mrUrl);
      if (lane)
        await sendReviewState(mrUrl, parkedPayload(lane, mrUrl, parkedAt));
    },
    log: message => console.log(message),
    logError: message => console.error(message),
  };
}

// Reopen io per domain (the operator "resume review/response" path).
function reviewReopenIo(): ReopenIo {
  return {
    resumeAgentPane,
    launchLegacyResume,
    writeState: (path, patch, now) =>
      writeReviewState(
        path,
        patch as Partial<ReviewState> & { status: ReviewStatus },
        now
      ),
    logError: message => console.error(message),
    focus: pane => focusPane(pane),
  };
}

/** Resumes a parked review's session with `prompt` as its first message (a
    question about one of its findings, finding-question.ts), the way the
    gate's answer would resume it: the same tab label, so an open resume tab
    is only focused, and the same state write, keeping the run's start. */
async function resumeReviewWithPrompt(
  mrUrl: string,
  prompt: string
): Promise<{ focusedExisting: boolean; paneId: string; tabId: string }> {
  const lane = readReviewStates().get(mrUrl);
  if (!lane?.agentId) throw new Error('no agent on file for this review');
  const pack = launchPack(lane.boardTabId);
  const result = await resumeAgentPane({
    agentId: lane.agentId,
    prompt,
    workspaceLabel: config.reviewsWorkspace,
    tabLabel: mrTabLabel(lane.iid, undefined, '↺'),
    env: resumePackEnv(pack),
  });
  if (result.focusedExisting) return result;
  // A new run launched during the resume owns the lane now.
  if (readReviewStates().get(mrUrl)?.runStartedAt !== lane.runStartedAt)
    return result;
  // The pane is up either way: a failed write must not report it lost.
  try {
    writeReviewState(reviewFilePath(mrUrl), {
      status: 'reviewing',
      noPack: !pack,
      agentId: result.agentId,
      ...(result.sessionId ? { sessionId: result.sessionId } : {}),
      paneId: result.paneId,
      tabId: result.tabId,
      workspaceId: result.workspaceId,
      ...(lane.runStartedAt !== undefined
        ? { runStartedAt: lane.runStartedAt }
        : {}),
    });
  } catch (err) {
    console.error(
      `finding question resume: pane ids not persisted: ${err instanceof Error ? err.message : err}`
    );
  }
  return result;
}

function respondReopenIo(responseId?: string): ReopenIo {
  return {
    resumeAgentPane,
    launchLegacyResume,
    writeState: (path, patch, now) =>
      updateByHandle(path, patch, now ?? Date.now(), getStateDb(), {
        responseId,
      }),
    logError: message => console.error(message),
    focus: pane => focusPane(pane),
  };
}

function reviewResumeIo(): KindResumeIo {
  return {
    readState: mrUrl => readReviewStates().get(mrUrl),
    writeState: (path, patch, now) =>
      writeReviewState(
        path,
        patch as Partial<ReviewState> & { status: ReviewStatus },
        now
      ),
    filePath: reviewFilePath,
    resolveSkill: (mrUrl, tabId) =>
      reviewLaunchForTab(config, mrUrl, tabId).skill,
    resolvePack: launchPack,
    prompt: (
      mrUrl,
      statePath,
      skill,
      resumedGate,
      resumedGateKind,
      resolvePath
    ) =>
      dispatchPrompt(
        'board:review',
        {
          mrUrl,
          statePath,
          statusBin: statusBinPath(),
          reportPath: reviewReportPath(statePath),
          skill,
          resumedGate,
          resumedGateKind,
        },
        resolvePath
      ),
    resumedStatus: 'reviewing',
    workspaceLabel: config.reviewsWorkspace,
  };
}

// Reopen the same attempt only if it is still rt's latest for this MR.
// Complete any queued retirement before reactivating the attempt.
async function reactivateResponse(
  state: RespondState,
  repo = state.responseRepo
) {
  const { responseId, agentId, iid, mrUrl, person } = state;
  if (!responseId || state.status !== 'error') return;
  if (!agentId || !repo) throw Error('Missing responder registration');
  await finishRetirement(responseId, getStateDb());
  if (readRespondStates().get(mrUrl)?.responseId !== responseId)
    throw Error('Superseded response');
  await registerResponse({
    key: { repo, iid },
    responseId,
    agentId,
    mrUrl,
    person,
    resume: true,
  });
}

function respondResumeIo(): KindResumeIo {
  return {
    readState: mrUrl => readRespondStates().get(mrUrl),
    beforeResume: async (mrUrl, gateId) => {
      const state = readRespondStates().get(mrUrl);
      if (!state?.responseId) return;
      if (state.gateId !== gateId) throw Error('Superseded response');
      await reactivateResponse(state);
    },
    writeState: (path, patch, now) =>
      writeRespondState(
        path,
        patch as Partial<RespondState> & { status: RespondStatus },
        now
      ),
    filePath: respondFilePath,
    resolveSkill: (mrUrl, tabId) =>
      resolveLaunchSkillFor('respond', mrUrl, tabId),
    resolvePack: launchPack,
    prompt: (
      mrUrl,
      statePath,
      skill,
      resumedGate,
      resumedGateKind,
      resolvePath
    ) =>
      dispatchPrompt(
        'board:respond',
        {
          mrUrl,
          statePath,
          statusBin: statusBinPath(),
          reportPath: respondReportPath(statePath),
          skill,
          resumedGate,
          resumedGateKind,
          ...respondResumeDispatchFields(readRespondStates().get(mrUrl)),
        },
        resolvePath
      ),
    resumedStatus: 'implementing',
    workspaceLabel: config.respondsWorkspace,
  };
}

function doctorResumeIo(): KindResumeIo {
  return {
    readState: mrUrl => readDoctorStates().get(mrUrl),
    writeState: (path, patch, now) =>
      writeDoctorState(
        path,
        patch as Partial<DoctorState> & { status: DoctorStatus },
        now
      ),
    filePath: doctorFilePath,
    resolveSkill: (mrUrl, tabId) =>
      resolveLaunchSkillFor('doctor', mrUrl, tabId),
    resolvePack: launchPack,
    prompt: (
      mrUrl,
      statePath,
      skill,
      resumedGate,
      resumedGateKind,
      resolvePath
    ) =>
      dispatchPrompt(
        'board:doctor',
        {
          mrUrl,
          statePath,
          statusBin: statusBinPath(),
          skill,
          resumedGate,
          resumedGateKind,
          ...doctorResumeDispatchFields(readDoctorStates().get(mrUrl)),
        },
        resolvePath
      ),
    resumedStatus: 'fixing',
    workspaceLabel: config.doctorsWorkspace,
  };
}

function gateResumeIo(): GateResumeEventIo {
  // Every respond-domain kind shares one wrapper (board:respond) and one
  // state file, so one KindResumeIo record answers for all of them.
  const respond = respondResumeIo();
  return {
    resumers: buildResumers({
      review: reviewResumeIo(),
      respond,
      doctor: doctorResumeIo(),
    }),
    rowsForSubject: subject => gateCache.rowsFor(subject),
    applyRow: row => gateCache.applyRow(row),
    gateList,
    resumeAgentPane,
    notify: message => console.error(`gate resume: ${message}`),
  };
}

/** What one lifecycle transition means to this board. Fed only by the
    agent-status feed, in journal order; a replayed `done` is safe because
    every step here is idempotent (a latch is posted only when none is armed,
    a repeated Slack reaction is a no-op) and the one step that is not, the
    tab close, is guarded on `emittedAt`. */
async function handleAgentSignal(
  signal: AgentSignal,
  emittedAt: number
): Promise<void> {
  // Off the memoized getters, as the request handler resolves them: nothing
  // here rides a request, so neither token is already in scope.
  const [gitlabToken, slackToken] = await Promise.all([
    getGitlabToken(),
    getSlackToken(),
  ]);
  const isCurrent = () =>
    signal.kind !== 'respond' ||
    signal.responseId === readRespondStates().get(signal.mrUrl)?.responseId;
  if (!isCurrent()) return;
  // Runs before the emoji early-return below, so transitions that map to no
  // emoji still sync.
  const pc = peering.current()?.client;
  // Respond sync: tell whoever asked for this respond how it is going, so
  // their chip confirms and retires. Addressed per asker from the nudge rows,
  // not broadcast; unknown types are dropped by older boards.
  if (pc && signal.kind === 'respond') {
    // Latest respond ask per asker, echoed back as nudgeId so their board
    // retires the exact ask instead of comparing two clocks.
    const latestByAsker = new Map<string, { id: string; receivedAt: number }>();
    for (const n of readNudges()) {
      if (n.kind !== 'respond' || n.mrUrl !== signal.mrUrl) continue;
      const asker = canonicalUsername(n.from);
      const prev = latestByAsker.get(asker);
      if (!prev || n.receivedAt > prev.receivedAt)
        latestByAsker.set(asker, { id: n.id, receivedAt: n.receivedAt });
    }
    for (const [asker, latest] of latestByAsker) {
      enqueueOutbox(
        respondStateEnvelope(asker, {
          mrUrl: signal.mrUrl,
          iid: signal.iid,
          status: signal.status,
          outcome: signal.outcome,
          updatedAt: emittedAt,
          nudgeId: latest.id,
        })
      );
    }
    if (latestByAsker.size) kickOutbox(pc);
  }
  if (signal.kind === 'review')
    await sendReviewState(signal.mrUrl, {
      mrUrl: signal.mrUrl,
      iid: signal.iid,
      ...wireReviewStatus(
        signal.status,
        signal.status === 'held'
          ? readReviewStates().get(signal.mrUrl)?.message
          : undefined
      ),
      outcome: signal.outcome,
      updatedAt: emittedAt,
    });
  // Land the follow-up a running latch waits on, arm a latch when a review
  // lands with a comment outcome, spend it when one lands approved.
  // Best-effort, like every other side effect here: the triage latch pass
  // reconciles anything a down or throwing board misses, so a failure must
  // never fail the agent's status write.
  const latchGw = boardLatchGateway(config, gitlabToken);
  // A held review lands the follow-up with no verdict, like a done one whose
  // post gate was abandoned.
  if (
    signal.kind === 'review' &&
    (signal.status === 'done' || signal.status === 'held') &&
    latchGw
  ) {
    try {
      // Arming honours board.reReview; landing and spending never do, since
      // a latch left running or armed on a team that switched re-review off
      // is a promise nothing keeps.
      // A held run posted nothing, whatever outcome rides along with it.
      const outcome =
        signal.status !== 'held' &&
        (signal.outcome === 'approve' || signal.outcome === 'comment')
          ? signal.outcome
          : null;
      const arm = loadReReviewConfig().enabled;
      const row = readLatchRow(signal.mrUrl);
      const landing =
        !!row && (row.phase === 'running' || row.phase === 'error');
      const acts =
        landing || outcome === 'approve' || (outcome === 'comment' && arm);
      const snapshot = acts ? await cache.get() : null;
      const mr = snapshot?.mrs.find(m => m.webUrl === signal.mrUrl);
      if (acts && mr) {
        // Latches belong to the reviewer whose token posted them. With no
        // resolvable identity this board cannot tell its own apart, so it
        // leaves the work to the triage pass rather than guess.
        const rtRepo = repoIdentityField(mr.rtRepo) ?? '';
        const self =
          config.forge.kind === 'github'
            ? await githubLatchSelf('latch step', signal.mrUrl, mr.iid, rtRepo)
            : await resolveDispatchIdentity(readMemory(), async () =>
                (await gitlab()).validateToken()
              );
        const detail = self ? await readLatchDetail(mr) : null;
        if (!self) {
          if (config.forge.kind === 'gitlab')
            console.error(
              `latch step skipped for ${signal.mrUrl}: no gitlab identity for this token`
            );
        } else if (detail) {
          const projectId =
            config.forge.kind === 'gitlab'
              ? parseRepoId(mr.repositoryId)
              : null;
          // A lane no longer reading done was relaunched after this signal
          // was emitted, and one done with another outcome is a later run
          // than this replayed event: either way the signal cannot vouch for
          // the run the latch waits on.
          const lane = readReviewStates().get(signal.mrUrl);
          const vouched =
            lane?.status === signal.status &&
            (lane.outcome ?? null) === outcome;
          await applyReviewLatch({
            outcome,
            arm,
            reviewRunStartedAt: vouched ? runStamp(lane) : null,
            runStamp: vouched ? runStamp(lane) : emittedAt,
            appendAudit: entry => appendAudit(entry),
            countNew: launchAt =>
              config.forge.kind === 'github' ||
              projectId === null ||
              !gitlabToken
                ? refreshedDiscussionCount(
                    { rtRepo, iid: mr.iid },
                    self,
                    launchAt
                  )
                : fetchNewDiscussionCount(
                    () =>
                      new MRDetailFetcher(
                        gitlabOnly(config),
                        gitlabToken
                      ).fetchDetail(projectId, mr.iid),
                    self,
                    launchAt
                  ),
            self,
            approvedBy: mr.reviews.approvedBy.map(r => r.username),
            detail,
            gateway: latchGw,
            mr: {
              projectId,
              projectPath: projectPathFromWebUrl(signal.mrUrl, config) ?? '',
              iid: mr.iid,
              rtRepo,
            },
            mrUrl: signal.mrUrl,
          });
        }
      }
    } catch (err) {
      console.error(
        `latch step failed for ${signal.mrUrl}: ${err instanceof Error ? err.message : err}`
      );
    }
  }
  // The status CLI writes the state file before it emits, so a live signal
  // always has updatedAt <= emittedAt. A newer write means a later transition
  // or launch superseded this event: the tab on file is not this event's to
  // close, nor its pick this event's to settle. Read once, before either
  // step runs.
  const stale =
    !isCurrent() || isStaleSignal(resolveSignalUpdatedAt(signal), emittedAt);
  // Close the launched pane's tab once its agent reports done -- error
  // never closes, so a failing pane stays open for forensics. Must run
  // above the emoji early-return below: most `done` signals have no
  // emoji and would never reach a close placed after it.
  if (!stale) {
    closeOnDone(
      signal,
      resolveSignalTabId,
      tabId => closeTab(tabId),
      clearSignalTabId
    );
  }
  // A picked re-review resolves its latch discussions once respond is done.
  // Runs after the close so no await separates the stale read from it.
  // Best-effort: a failure here must never fail the agent's status write.
  if (signal.kind === 'respond' && latchGw && !stale) {
    try {
      const pending = readRespondStates().get(signal.mrUrl)?.pendingReReview;
      const projectPath = projectPathFromWebUrl(signal.mrUrl, config) ?? '';
      const rtRepo = config.rtRepos[projectPath];
      const target = {
        projectId: null,
        projectPath,
        iid: signal.iid,
        rtRepo: (rtRepo && repoIdentityField(rtRepo)) || '',
      };
      if (pending?.length) {
        const clearPick = () => {
          const current = readRespondStates().get(signal.mrUrl);
          if (current && current.responseId === signal.responseId)
            writeRespondState(respondFilePath(signal.mrUrl), {
              status: current.status,
              pendingReReview: [],
            });
        };
        // An unverified login clears the pick the way a failed resolve does.
        const unverified =
          config.forge.kind === 'github' &&
          signal.status === 'done' &&
          (await githubLatchSelf(
            're-review settle',
            signal.mrUrl,
            signal.iid,
            target.rtRepo
          )) === null;
        let resolvedAny = false;
        if (unverified) clearPick();
        else
          await settleReReview(
            signal.status,
            pending,
            async id => {
              await latchGw.resolveDiscussion(target, id);
              resolvedAny = true;
            },
            clearPick,
            msg => console.error(msg)
          );
        // The row offers a re-review only while a latch is open: refresh it
        // now rather than after the snapshot TTL.
        if (resolvedAny) {
          cache.markStale();
          sseNudge();
        }
      }
    } catch (err) {
      console.error(
        `re-review settle failed for ${signal.mrUrl}: ${err instanceof Error ? err.message : err}`
      );
    }
  }
  const emoji = signalEmoji(
    signal.kind,
    signal.status,
    config.slack.emoji,
    signal.outcome
  );
  // Most transitions map to no emoji at all (see signalEmoji), and a
  // Slack-less install has nothing to react with.
  if (!emoji || !slackToken) return;
  // The sweeper usually resolves the ref first, but a review launched and
  // finished inside one sweep interval can beat it here.
  try {
    const signalSnapshot = await cache.get();
    const signalMr = signalSnapshot.mrs.find(m => m.webUrl === signal.mrUrl);
    const signalChannel = signalMr
      ? channelForMR(config, signalMr)
      : config.slack.channel;
    if (!signalChannel) return;
    const existing = readSlackRefs().get(signal.mrUrl);
    if (existing?.status !== 'found' || !existing.messageTs) {
      await resolveSlackRef(
        slackToken,
        signalChannel,
        signal.mrUrl,
        signal.iid
      );
    }
    await reactToMR(slackToken, signal.mrUrl, emoji);
  } catch (err) {
    console.error(
      `slack react failed for ${signal.mrUrl}: ${err instanceof Error ? err.message : err}`
    );
  }
}

/** The org's boards are told, the author's included; never this board's own
    MR. The ask id is judged against the report's own `updatedAt`.
    The local park clear and `alongside` commit with the envelopes, and still
    commit when nothing is sent: until then the closed pane sweep must keep
    seeing the park. */
async function sendReviewState(
  mrUrl: string,
  payload: ReviewStatePayload,
  alongside?: (db: ReturnType<typeof getStateDb>) => void
): Promise<void> {
  const settleOnly = () =>
    persistOrWarn('review state settle', () =>
      commitReviewState(mrUrl, payload.status, [], alongside)
    );
  const pc = peering.current()?.client;
  if (!pc || config.defaultMember === 'all') {
    settleOnly();
    return;
  }
  const authorUsername = (await cache.get()).mrs.find(m => m.webUrl === mrUrl)
    ?.author.username;
  const askId = authorUsername
    ? askIdForRun(
        readNudges(),
        mrUrl,
        authorUsername,
        readReviewStates().get(mrUrl)?.runStartedAt,
        payload.updatedAt
      )
    : null;
  const envelopes = await sealedReviewSyncEnvelopes(sealDeps, {
    author: authorUsername,
    self: config.defaultMember,
    recipients: presenceRecipientsFor,
    askId,
    payload,
  });
  if (!envelopes.length) {
    settleOnly();
    return;
  }
  commitReviewState(mrUrl, payload.status, envelopes, alongside);
  kickOutbox(pc);
}

/** Read before the closed frame applies: once closed, the row no longer says
    it was parked. */
function stoppedReviewFor(
  frame: GateEventFrame
): { payload: ReviewStatePayload; runStartedAt: number } | null {
  const closed = frame.payload as { id?: unknown; reason?: unknown } | null;
  if (typeof closed?.id !== 'string') return null;
  const row = gateCache.findById(closed.id);
  if (!row?.subject.startsWith('mr:')) return null;
  const mrUrl = row.subject.slice('mr:'.length);
  const lane = readReviewStates().get(mrUrl);
  if (!lane) return null;
  const payload = stoppedPayload(
    row,
    mrUrl,
    lane,
    typeof closed.reason === 'string' ? closed.reason : 'closed',
    Date.now()
  );
  return payload ? { payload, runStartedAt: lane.runStartedAt ?? 0 } : null;
}

/** A closed pane emits no agent signal; only the current writer may relay it. */
async function reportClosedPeerReviews(): Promise<void> {
  await sweepClosedPeerReviews(closedPeerReviewIO());
}

function peerStatuses(): Record<string, RoomStatus> | undefined {
  const runtime = peering.current();
  return runtime
    ? openStatuses(
        runtime.statuses(),
        sealedReader,
        sealDeps.self(),
        Date.now()
      )
    : undefined;
}

function presenceRecipientsFor(author: string): string[] {
  return reviewPresenceRecipients({
    orgMembers: config.orgMembers ?? [],
    self: config.defaultMember,
    author,
    enrolled: peering.current()?.enrolled() ?? null,
  });
}

function closedPeerReviewIO() {
  return {
    current: () => {
      const client = peering.current()?.client;
      return writer && client
        ? { self: config.defaultMember, client }
        : undefined;
    },
    readReviews: readReviewStates,
    fetchExecutors: async () => (await fetchReconcilerView()).executors,
    fetchAuthors: async () =>
      new Map(
        (await cache.get()).mrs.flatMap(m =>
          m.webUrl ? [[m.webUrl, m.author.username] as const] : []
        )
      ),
    readNudges,
    isParked: (mrUrl: string, runStartedAt: number) =>
      isReviewParked(gateCache.rowsFor(`mr:${mrUrl}`), mrUrl, runStartedAt),
    kickOutbox,
    recipients: presenceRecipientsFor,
  };
}

const agentStatusFeed = new AgentStatusFeed({
  eventsHead: () => eventsHead(),
  eventsList: (after, limit) =>
    eventsList({ pattern: AGENT_STATUS_PATTERN, after, limit }),
  readCursor: () => getKvValue<number | null>('agent-status', 'cursor', null),
  writeCursor: cursor =>
    persistOrWarn('agent-status cursor write', () =>
      setKvValue('agent-status', 'cursor', cursor)
    ),
  handle: handleAgentSignal,
  appRoot: boardStateRoot(),
  log: line => console.error(line),
});

function wakeAgentStatusFeed(): void {
  void agentStatusFeed
    .catchUp()
    .catch(err =>
      console.error(
        `agent-status feed failed: ${err instanceof Error ? err.message : err}`
      )
    );
}

// Reported once per gate id, not once per sweep pass -- an unrecognized kind
// stays retained (answered/closed included) until restart, and the sweep
// re-runs every GATE_SWEEP_MS forever.
const warnedUnknownGateIds = new Set<string>();

async function runGateSweep(): Promise<void> {
  void recoverResponseLaunches(getStateDb()).catch(err =>
    console.error('Response recovery failed', err)
  );
  void retryRetirements(getStateDb()).catch(err =>
    console.error('Response retirement failed', err)
  );
  const states = {
    reviews: readReviewStates(),
    responds: readRespondStates(),
    doctors: readDoctorStates(),
  };
  const actions = planSweep(
    gateCache.rows(),
    states,
    Date.now(),
    config.gateGraceMinutes * 60_000,
    row =>
      console.error(
        `gate sweep: unknown gate kind "${row.kind}" on ${row.subject}; skipping`
      ),
    warnedUnknownGateIds
  );
  const io = sweepActionIo();
  for (const action of actions) {
    await executeSweepAction(action, io);
  }
}

let sweepTimer: ReturnType<typeof setInterval> | undefined;
if (writer) {
  sweepTimer = setInterval(() => {
    void runGateSweep().catch(err =>
      console.error(
        `gate sweep failed: ${err instanceof Error ? err.message : err}`
      )
    );
    void reportClosedPeerReviews().catch(err =>
      console.error(
        `closed pane report failed: ${err instanceof Error ? err.message : err}`
      )
    );
    wakeAgentStatusFeed();
  }, GATE_SWEEP_MS);

  // Proving this process is still here, and noticing when it has been
  // displaced. Standing down stops the loops but leaves the read side up:
  // the UI a dev opened on this port keeps working.
  const leaseTimer = setInterval(() => {
    const result = renewWriterLease(writerLeaseIo);
    if (result === 'held') {
      lastHeldAt = Date.now();
      return;
    }
    // An unanswered db is not a displacement: a 250ms busy timeout means a
    // contended beat is ordinary, and the lease is still ours until it goes
    // stale enough for another board to claim it.
    if (result === 'unknown' && beatStillValid(lastHeldAt, Date.now())) {
      console.error('board: writer lease beat unanswered; keeping the lease');
      return;
    }
    writer = false;
    clearInterval(leaseTimer);
    clearInterval(sweepTimer);
    // Kills the peer tick, not the handle: the UI's own peer reads keep
    // working off the client this leaves in place.
    peering.stop();
    console.error(
      result === 'lost'
        ? `board: writer lease taken by pid ${writerLeaseIo.read()?.pid}; standing down to read-only`
        : 'board: writer lease unconfirmed past its stale window; standing down to read-only'
    );
  }, LEASE_BEAT_MS);
}

// One-shot migration: review/respond states that predate rt agent adoption
// still carry a bare Claude sessionId with no agentId on file, so a resume
// would fall back to the dead `claude --resume` path instead of the
// facility's agent-pane resume. Best-effort and silent on a clean install.
// Writer only: it rewrites shared state files, and two processes racing the
// same rewrite is the class this lease exists to stop.
if (writer) {
  try {
    migrateLegacySessions(
      'review',
      readReviewStates(),
      reviewFilePath,
      writeReviewState,
      m => console.log(m)
    );
    migrateLegacySessions(
      'respond',
      readRespondStates(),
      respondFilePath,
      writeRespondState,
      m => console.log(m)
    );
  } catch (err) {
    console.error(
      `legacy session migration skipped: ${err instanceof Error ? err.message : err}`
    );
  }
}

let relayTimer: ReturnType<typeof setTimeout> | undefined;
const stopRelay = FIXTURE_DIR
  ? () => {}
  : subscribe((type, data) => {
      tickOnPeerInbox(type, writer, peering.tickNow);
      if (
        type === 'mr:status' ||
        (type === 'event' &&
          (data as { topic?: string })?.topic === 'mr-consult/changed')
      )
        sseNudge();
      if (type === 'worktree:sync-line') {
        const taken = takeSyncLine(data);
        if (taken) sseSyncLine(taken.mrUrl, taken.line);
        return;
      }
      // The daemon sends mr:status on every socket open, so this is the
      // reconnect signal; it also fires on connection-state changes, which
      // only costs an extra idempotent resync.
      if (type === 'mr:status')
        void gateResync.run().then(changed => {
          if (changed) sseNudge();
        });
      if (type === 'event') {
        const frame = data as { topic?: unknown; payload?: unknown } | null;
        if (typeof frame?.topic === 'string') {
          const gateFrame = {
            topic: frame.topic,
            payload: frame.payload,
          } satisfies GateEventFrame;
          const stopped =
            writer && frame.topic.startsWith('gate/closed/')
              ? stoppedReviewFor(gateFrame)
              : null;
          ingestRelayFrame(gateCache, gateFrame, sseNudge);
          if (stopped)
            void sendReviewState(stopped.payload.mrUrl, stopped.payload, db =>
              markClosedPaneReported(
                stopped.payload.mrUrl,
                stopped.runStartedAt,
                db
              )
            ).catch(err =>
              console.error(
                `gate closed report failed: ${err instanceof Error ? err.message : err}`
              )
            );
          // Resume hangs off the event itself (not the board's own answer
          // endpoint) so a gate answered from any surface -- console, in-pane,
          // this board -- resumes the parked session the same way.
          // Writer only, both of these: a resume and a status effect are
          // owed once per transition, not once per board listening to it.
          if (writer && frame.topic.startsWith('gate/answered/')) {
            void handleAnsweredEvent(gateFrame, gateResumeIo()).catch(err =>
              console.error(
                `gate answered resume failed: ${err instanceof Error ? err.message : err}`
              )
            );
          }
          // The push is a wake-up, never the delivery: the journal is read
          // from the cursor so a frame that raced a reconnect is not lost.
          if (writer && isAgentStatusTopic(frame.topic)) wakeAgentStatusFeed();
        }
      }
      if (!RELAY_TYPES.has(type)) return;
      const repoName = (data as { repoName?: string } | null)?.repoName;
      // Relay events are keyed by the serialized identity now — compare
      // like-for-like. Recomputed per event (not cached): config reloads
      // after a settings write, so a cached Set could serve a stale allowlist.
      const trackedIds = new Set(
        Object.values(config.rtRepos)
          .map(repoIdentityField)
          .filter((id): id is string => id !== null)
      );
      if (!repoName || !trackedIds.has(repoName)) return;
      clearTimeout(relayTimer);
      relayTimer = setTimeout(() => {
        void cache
          .refreshNow()
          .then(sseNudge)
          .catch(() => {});
      }, RELAY_COALESCE_MS);
    });

if (!FIXTURE_DIR) {
  const resyncAndNudge = () =>
    void gateResync.run().then(changed => {
      if (changed) sseNudge();
    });
  resyncAndNudge();
  setInterval(resyncAndNudge, GATE_RESYNC_INTERVAL_MS);
  void reconcileRunGatesOnBoot(gateList, gateCache).catch(err =>
    console.error(
      `gate boot reconcile (runs) failed: ${err instanceof Error ? err.message : err}`
    )
  );
}

// Writer only, unlike the two cache reconciles above: those hydrate what the
// UI reads, while these two act on what they find.
if (writer) {
  // Independent of the cache reconcile above (reads the facility directly),
  // so it needs no ordering relative to it: catches an answered-parked gate
  // the board missed the live event for while it was down.
  void bootResumePass(gateResumeIo()).catch(err =>
    console.error(
      `gate boot resume pass failed: ${err instanceof Error ? err.message : err}`
    )
  );
  // Replays every transition emitted while the board was down. A board with
  // no cursor yet starts at the journal head instead and replays nothing.
  wakeAgentStatusFeed();
}

// Bridge-rule registration: reconcile this board's gate-opened rule in
// `rt.notify.eventBridges` (see installBoardBridgeRule). The deck lookup is a
// local `/api/v1/status` round trip, so the whole reconcile runs async and is
// caught so a stale rt-client copy without the key yet (or any other
// read/write/lookup failure) never blocks boot -- just skip and log once.
function readEventBridges(): EventBridgeRule[] {
  return getSetting<EventBridgeRule[]>('rt.notify.eventBridges').value ?? [];
}
function writeEventBridges(next: EventBridgeRule[]): void {
  setSetting('rt.notify.eventBridges', next, 'user');
}
// Writer only: a second board must not race the writer's reconcile.
if (writer) {
  void installBoardBridgeRule({
    read: readEventBridges,
    write: writeEventBridges,
    resolveUrl: () => deckAppUrl('board'),
    stillWriter: () => writer,
  }).catch(err =>
    console.error(
      `gate bridge-rule reconcile skipped: ${err instanceof Error ? err.message : err}`
    )
  );
}

// Reload the config in place after a settings write through this board (the
// /api/settings/ mount or /api/config/reload); a store edit from a shell
// needs a restart.
function reloadConfig(reason: string): void {
  try {
    Object.assign(config, loadConfig());
    forgeSelf.reset();
    namesFetchedAt = 0; // re-resolve display names, including new members
    // Stale, not dropped: checking a member in/out lands here (the board
    // writes the store itself), and dropping the snapshot would stall every
    // reader for a full team refetch. Serve the old board until this lands.
    cache.markStale();
    void refreshMemberNames();
    void cache.get().catch(() => {});
    void scheduleAutoResolve();
    console.log(`${reason} — reloaded members/settings (no restart needed)`);
  } catch (err) {
    console.error(
      `config reload skipped (invalid): ${err instanceof Error ? err.message : err}`
    );
  }
}

// Graceful shutdown: Sparkle replaces the whole bundle on update (this
// process's inode vanishes mid-run) and launchd sends SIGTERM before its
// grace period expires either way. All board state writes are already
// synchronous (writeFileSync), so nothing here is flushing buffered data --
// the point is closing the two long-lived connections cleanly instead of
// leaking them past process exit: SSE clients so a browser's EventSource
// reconnects immediately rather than waiting out a TCP timeout, and the
// rt-relay websocket so it doesn't attempt to reconnect into a process that
// is already gone. server.stop() stops accepting new connections and lets
// in-flight requests finish before this handler's own return.
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const client of sseClients) {
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }
  sseClients.clear();
  stopRelay();
  httpServer.stop();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
