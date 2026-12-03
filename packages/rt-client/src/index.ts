export {
  rtCommand, DEFAULT_SOCK, DAEMON_UNREACHABLE_PREFIX, isDaemonTimeout,
  DAEMON_RETRY_BUDGET_MS, DAEMON_DOWN_COOLOFF_MS, nextRetryDelay, isUnavailable, defaultRetryBudget,
} from "./transport.ts";
export type { RtResponse, RtClientOptions } from "./transport.ts";
export { guardTestDaemonEnv } from "./test-isolation.ts";
export { redactCredentials } from "./redact.ts";
export { SWITCHBOARD_URL, switchboardUrl } from "./switchboard.ts";
export {
  SUPPORT_AWAY_MS, SUPPORT_BODY_MAX_BYTES, SUPPORT_MACHINE_HOLD_MS, SUPPORT_PARTS_MAX, SUPPORT_PART_MAX, SUPPORT_REQUEST_MAX_BYTES, SUPPORT_TEXT_MAX, SUPPORT_TTL_MS,
  parseSupportDraft, parseSupportMessage, supportBodyTooLarge,
} from "./support.ts";
export type {
  SupportDirection, SupportDraft, SupportHostState, SupportHostView, SupportKind, SupportMessage, SupportMissing, SupportOrg, SupportPart, SupportRequest, SupportSent, SupportState,
} from "./support.ts";
export type { OpenResult, SealBinding, SealFields, SealResult } from "./sealed-text.ts";

export {
  readProjectMRs,
  readDiscussions,
  readMrsByBranch,
  readBranchCache,
  resolveForgeToken,
  readGitlabToken,
  listRuns,
  getRun,
  abandonRun,
  holdRun,
  redoGate,
  runEvidence,
  runEvidenceAt,
  usageMrs,
  usageMr,
  usageRun,
  usageActivity,
  usageTrends,
  usageStatus,
  chatJoin,
  chatLeave,
  chatAck,
  chatClaim,
  chatRelease,
  chatPost,
  chatRead,
  chatRooms,
  chatWho,
  chatMark,
  chatMessages,
  chatSignIn,
  chatSignOut,
  chatHandoffBegin,
  chatHandoffComplete,
  chatHandoffCancel,
  chatAway,
  chatBack,
  chatBuddies,
  chatDm,
  chatArchive,
  chatDmOpen,
  chatSlackClose,
  chatSlackDelivered,
  chatSlackOpen,
  chatSlackPending,
  chatSlackPeople,
  chatSlackAvatarFile,
  chatSlackAvatars,
  chatSlackDm,
  chatSlackStatus,
  chatSlackTicket,
  chatSlackRequest,
  chatSlackResume,
  chatSlackStart,
  chatSlackAssignment,
  supportAccept,
  supportAvailability,
  supportContext,
  supportEnable,
  supportHost,
  supportMine,
  supportSend,
  supportStop,
  textOpen,
  textSeal,
  eventsHead,
  eventsEmit,
  eventsWait,
  eventsList,
  agentStart,
  agentResume,
  agentAdopt,
  agentGet,
  agentList,
  paneList,
  panePeek,
  paneSpawn,
  paneAccounts,
  paneDirectories,
  chatInvite,
  paneSend,
  paneSelf,
  paneFocus,
  paneAttachPlan,
  reconcilerStatus,
  reconcilerClear,
  gateOpen,
  gateAsk,
  gateForkCheck,
  gateAnswer,
  gateWait,
  gateList,
  gatePark,
  gateClose,
  gateSubscribe,
  gateUnsubscribe,
  gateSubscriptions,
  herdStart,
  herdSpawn,
  herdRespawn,
  herdDiagnose,
  herdNudge,
  herdLanes,
  herdAsk,
  herdMilestone,
  herdAnswer,
  herdReport,
  herdGates,
  herdStatus,
  herdList,
  herdRoster,
  herdResume,
  herdClose,
  herdFollowUp,
  herdAttend,
  herdWrapUp,
  herdStopHidden,
  bgEnsure,
  bgStatus,
  bgStop,
  bgRelease,
  herdrStart,
  inboxRing,
  inboxProbe,
} from "./client.ts";

export { COMMAND_NAMES, GATE_BY_PANE, gateOptionValue, gateOptionLabel } from "./commands.ts";
export { GATE_FORM_OPTION_CAP, gatePresentation } from "./gate-presentation.ts";
export { normalizeGateOptions, normalizeGateQuestions } from "./gate-options.ts";
export type { GateOptionObject } from "./gate-options.ts";
export { RUN_CONTROL_NEXT, isRunControl, unwrapGateAnswerValue, validateGateAnswers } from "./gate-answers.ts";
export type { GateAnswerWire } from "./gate-answers.ts";
export type {
  Discussion,
  DemandDecl,
  ProjectMRsScope,
  ProjectSyncError,
  ProjectSyncErrorKind,
  ProjectMRsData,
  DiscussionsData,
  MrByBranchEntry,
  MrByBranchData,
  MrByTargetData,
  MrListState,
  MrListLiveFilters,
  MrListLiveData,
  MrCreateFailedStep,
  MrLiveByBranchData,
  ProjectLabel,
  PipelineListRow,
  ForgeGetData,
  ForgeFileDiff,
  ForgeFileDiffData,
  MrTargetSummary,
  BranchEnrichment,
  Commands,
  CommandName,
  ForgeSlug,
  ForgeTokenData,
  Attention,
  RunSummary,
  RunOutcome,
  RunStageRow,
  RunFieldRow,
  RunDecisionRow,
  RunDetail,
  UsageKind,
  UsageTotals,
  UsageModelRow,
  UsageSplits,
  UsageBilling,
  UsageAccount,
  UsageMrRow,
  UsageMrsData,
  UsageStageRow,
  UsageMrEntry,
  UsageMrData,
  UsageOutside,
  UsageRunData,
  UsageActivityData,
  UsageActivityQuery,
  UsageWeekRow,
  UsagePipelineRow,
  UsageTrendsData,
  UsageStatusData,
  WakeMode,
  ChatMember,
  ChatMessage,
  ChatClaimOutcome,
  RoomSummary,
  BuddyStatus,
  PresenceRow,
  AgentRecord,
  AgentSurface,
  AgentStatus,
  ExecutorState,
  ExecutorView,
  ReconcilerStatus,
  ChatPane,
  PaneAccount,
  PaneDirectory,
  InviteResult,
  PaneDelivery,
  PaneSendResult,
  PaneFocusResult,
  GateStatus,
  GateOption,
  GateOrigin,
  GateQuestion,
  GateAnswer,
  GateRow,
  GateSubscription,
  HerdInfo,
  HerdListRow,
  HerdRosterRow,
  HerdJobInfo,
  HerdBudget,
  HerdJobBudgets,
  HerdDiagnoseVerdict,
  HerdLaneRow,
  HerdStatusData,
  WorktreeTreeRow,
  WorktreePickerRow,
  WorktreePickerData,
  WorktreeListData,
  WorktreeTreeRef,
  WorktreeProvisionCheckData,
  WorktreeSyncData,
  WorktreeSyncKind,
} from "./commands.ts";

export { subscribe, createRelay, DEFAULT_WS_URL } from "./relay.ts";
export type { RelayEventType } from "./relay.ts";

export { daemonHealth } from "./health.ts";

export { repoNameForPath } from "./repos.ts";

export { extractLinearId } from "./linear-id.ts";

export {
  isTrashPath,
  isPickableWorktree,
  listPickableWorktrees,
  listWorktreeRows,
} from "./worktrees.ts";
export type { PickableWorktreeRow, PickableSort, ListPickableOpts } from "./worktrees.ts";
export { AGENT_STATUS_WORDS, agentStatusKey, agentStartedBy, herdWords, modelWords } from "./agent-words.ts";
export type { AgentStatusKey, StartedByKind } from "./agent-words.ts";

export { decidePlacement, openSmartPane } from "./smart-pane.ts";
export type { Placement, PlacementOpts, HerdrCall } from "./smart-pane.ts";

export { BG_PREFIX, parsePaneRef, formatPaneRef } from "./pane-ref.ts";
export type { PaneServer, PaneRef } from "./pane-ref.ts";

// ─── Settings (RT-50) ────────────────────────────────────────────────────────

export { getSetting, getOrgSetting, listSettings, explainSetting, expandVariables, isSharedScope, SCOPE_ORDER, setSettingsWarnSink, setSettingsLogSink, teamAliasesSeen, teamAliasesIn, mergedValueWith, currentMergedValue, listStoreRepoIdentities, listUnregisteredSettings, repoSectionsFor } from "./settings/resolve.ts";
export type {
  Scope,
  Provenance,
  ItemSource,
  ResolveOpts,
  Resolved,
  InvalidScope,
  ListedSetting,
  ExplainRow,
  ExpandCtx,
} from "./settings/resolve.ts";

export { setSetting, setSettingsNoticeSink, unsetSetting, pruneStoreName, SettingsOwnershipRefusal, refuseSharedWrites, SharedStoreWriteRefused } from "./settings/write.ts";
export type { SetSettingOpts, PruneOpts, SettingsNoticeSink, SettingsNotice } from "./settings/write.ts";
export { validateWrite } from "./settings/validate-write.ts";
export type { WriteRefusalKind, WriteVerdict } from "./settings/validate-write.ts";

export { readSection, currentStoreName, olderStoreNames, storeNameStatus, worstLabel, valueHash, MIGRATED_PROP } from "./settings/migrate.ts";
export type { SectionRead, OlderNameRead, OlderLabel, StoreNameStatus } from "./settings/migrate.ts";

export { getDef, allDefs, validateValue, isMigrated } from "./settings/registry-machinery.ts";
export type { SettingDef, SettingScope, MigrationStep, CodeMeta } from "./settings/registry-machinery.ts";
export { codeFileRel, codeInClone, codeReplaceable, codeReplacing, codeWriteRefusal, readCode, removeCode, teamBoardSettings, unpublishedCode, writeCode, type CodeOrgOpts } from "./settings/code.ts";
export type { CodeRead, CodeWriteRefusal } from "./settings/code.ts";
export { checkSchema, validateJson, layerJsonSchema, formatIssuePath, firstIssueText, hasSchema } from "./settings/schema.ts";
export type { SchemaIssue, JsonSchema } from "./settings/schema.ts";
export { checkStores } from "./settings/check.ts";
export type { CheckFinding, CheckReport } from "./settings/check.ts";
export { storeSections, planStoreMigrations } from "./settings/migrate-stores.ts";
export type { StoreSection, MigrationPlan, MigrationWrite, MigrationFailure, OlderName } from "./settings/migrate-stores.ts";
export { REGISTRY } from "./settings/registry-defs.ts";
export { NOTIFICATION_EVENT_KEYS, NOTIFICATION_DEFAULTS } from "./settings/notification-events.ts";

export { readStore, parseStoreText, listOrgs, currentOrg, listTeamFolders, sharedStoreFiles, TEAM_NAME_RE } from "./settings/stores.ts";
export { activeTeam, activeTeamPack, activeTeamRoster, decideActiveTeam, mergeTeamRoster, readOrgRoles, readOrgRoster, sameUser } from "./settings/active-team.ts";
export type { ActiveTeam, ActiveTeamReason, OrgRoles, RosterEntry } from "./settings/active-team.ts";
export {
  KNOWN_CHANNEL_KINDS,
  channelsOfKind,
  directoryEntry,
  directoryIssues,
  myDirectoryTeam,
  normalizeChannel,
  teamChannels,
  teamForChannel,
  type DirectoryTeam,
  type TeamDirectory,
} from "./settings/team-directory.ts";
export { readForgeUsername } from "./settings/team-local-read.ts";
export { currentRole, isOrgAdmin, mayWritePath, ORG_MANAGED_ROOTS, orgStoreRefusal, ownedRoots, roleOf, writeRefusalFor } from "./settings/org-roles.ts";
export type { OrgRole } from "./settings/org-roles.ts";
export { orgStoreChangeRefusal } from "./settings/org-store-guard.ts";
export type { StoreFile } from "./settings/stores.ts";
export { diffStoreKeys } from "./settings/store-diff.ts";
export type { PendingKey } from "./settings/store-diff.ts";

export {
  normalizeRemote, identityFromRemote, deriveRepoIdentity, clearIdentityMemo,
  serializeIdentity, parseIdentity, resolveNameToIdentity,
  type RepoIdentity,
} from "./settings/identity.ts";

export {
  adoptLegacyCiLease, boardDoctorOwner, ciLeaseDir, ciLeaseFileName, CiLeaseError, CiLeaseLockBusyError, claimCiLease,
  DEFAULT_CI_LEASE_TTL_SECONDS, heartbeatCiLease, isLeaseFresh, leaseOwner, parseMrIid, readCiLease,
  readCiLeaseByBranch, releaseCiLease,
} from "./ci-lease.ts";
export type { CiLease, CiLeaseHolder, CiLeaseOpts, ClaimRequest, ClaimResult, HeartbeatResult, ReleaseResult } from "./ci-lease.ts";
export * from "./evidence.ts";
export {
  LATCH_MARKER, LATCH_MARKER_ERROR, LATCH_MARKER_QUEUED, LATCH_MARKER_RUNNING, LATCH_MARKER_SPENT, latchKindOf,
} from "./latch.ts";
export type { LatchKind } from "./latch.ts";
export { matchSlackFaces, type SlackPerson } from "./slack-faces.ts";
export * from "./announcement.ts";
export { mayOfferGitLabTokenToHost } from "./forge-trust.ts";
