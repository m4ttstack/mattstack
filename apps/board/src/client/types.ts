import type { MouseEvent } from 'react';

import type { GateDomain } from '@mattstack/gate-kit';
import type { CodeWarning } from '../code/runner.ts';
import type { RowCode } from '../code/types.ts';
import type { TabConfig } from '../config.ts';
import type { BoardMR, BoardSyncError } from '../data.ts';
import type { GateRow } from '../gates/store.ts';
import type { RoomStatus } from '../peer/room-status.ts';
import type { RespondStatus } from '../respond-outcome.ts';
import type { ReviewRevision } from '../review-revision.ts';
import type { ReactedBy } from '../slack-emoji.ts';
import type { SlackTemplates } from '../template.ts';
import type { Handoff, HandoffKind } from '../triage/memory.ts';

export interface RosterMember {
  username: string;
  name: string | null;
  count: number;
}

/** Every configured member with its hidden state and MR count — for the settings modal.
    `count` is null for checked-out members, whose MRs the server doesn't fetch. */
export interface ConfigMember {
  username: string;
  name: string | null;
  hidden: boolean;
  count: number | null;
}

/** One row from the rt daemon's `/reconciler` sweep (SDD executor-reconciler,
    task 12) -- defined locally rather than imported from rt-client, since
    that endpoint's client-side type lands in a parallel lane. */
export type ExecutorState =
  'live' | 'blocked' | 'hidden' | 'gone' | 'cleared' | 'unknown';
export interface ExecutorView {
  agentId: string;
  repo: string | null;
  subject: string | null;
  surface: string;
  sessionId: string;
  paneRef: string | null;
  state: ExecutorState;
  since: number;
  openGateIds: string[];
}

export type ReviewStatus = 'queued' | 'reviewing' | 'done' | 'error' | 'held';
export interface ReviewInfo {
  status: ReviewStatus;
  message?: string;
  reportReady?: boolean;
  sessionId?: string;
  tabId?: string;
  startedAt?: number;
  /** When the current run began (a launch, a re-review or a redo). */
  runStartedAt?: number;
  outcome?: string;
  /** Clock of the lane's last write, and of an operator dismissing its line
      (see laneDismissed): the row skips the lane while the stamp is the
      newer of the two. */
  updatedAt?: number;
  dismissedAt?: number;
  /** When the board relaunched the pane for an answered parked gate, on the
      same clock as that write's updatedAt (see laneResuming). */
  resumedAt?: number;
  /** The launch resolved no pack and ran the generic skill. */
  noPack?: boolean;
  /** The highest review round the board has recorded for this MR. */
  rounds?: number;
  /** What each recorded round posted, in round order. */
  outcomes?: Array<'comment' | 'approve'>;
}
export interface RespondInfo {
  responseId?: string;
  status: RespondStatus;
  message?: string;
  reportReady?: boolean;
  sessionId?: string;
  posted?: number;
  threads?: number;
  held?: number;
  tabId?: string;
  startedAt?: number;
  /** Clock of the lane's last write, and of an operator dismissing its line
      (see laneDismissed): the row skips the lane while the stamp is the
      newer of the two. */
  updatedAt?: number;
  dismissedAt?: number;
  /** When the board relaunched the pane for an answered parked gate, on the
      same clock as that write's updatedAt (see laneResuming). */
  resumedAt?: number;
  /** The launch resolved no pack and ran the generic skill. */
  noPack?: boolean;
  /** Username the run answers, and that person's response round. */
  person?: string;
  responseRound?: number;
}
export type DoctorStatus =
  | 'queued'
  | 'forge-rebasing'
  | 'syncing'
  | 'diagnosing'
  | 'rebasing'
  | 'fixing'
  | 'watching'
  | 'done'
  | 'error'
  | 'sync-stopped'
  | 'synced';
/** The forge's own rebase, as the server's doctor row carries it. */
export interface ForgeStep {
  forge: 'gitlab' | 'github';
  state: 'running' | 'done' | 'failed' | 'skipped';
  detail?: string;
}
export interface DoctorInfo {
  status: DoctorStatus;
  /** The rt agent running the doctor, matched against a gone pane. */
  agentId?: string;
  message?: string;
  origin?: 'auto' | 'manual';
  tabId?: string;
  startedAt?: number;
  /** Clock of the lane's last write, and of an operator dismissing its line
      (see laneDismissed): the row skips the lane while the stamp is the
      newer of the two. */
  updatedAt?: number;
  dismissedAt?: number;
  /** When the board relaunched the pane for an answered parked gate, on the
      same clock as that write's updatedAt (see laneResuming). */
  resumedAt?: number;
  /** The launch resolved no pack and ran the generic skill. */
  noPack?: boolean;
  /** What the last local sync printed, in rt's plain line form. */
  syncLog?: string[];
  /** The pipeline the MR showed when the sync pushed. */
  pipelineAtSync?: string;
  /** The forge's own rebase, the first step of a one-click rebase. */
  forge?: ForgeStep;
  /** The escalation gate the pane last opened, and the clock of that write
      (see doctorHeldAtGate). */
  gateId?: string;
  gateOpenedAt?: number;
}
export interface DraftInfo {
  kind: string;
  body: string;
  createdAt: number;
}
export interface SlackInfo {
  status: 'found' | 'notfound';
  permalink?: string;
  reactions: string[];
  reactedBy?: ReactedBy;
  posted: boolean;
  /** When the board last looked for the thread (ms). */
  checkedAt?: number;
}
/** How a peer's board says their review of one of our MRs is going. `status`
    and `outcome` stay loose strings: they're another board's lifecycle words,
    relayed verbatim, and a peer may run a version whose vocabulary we don't know. */
export interface PeerReviewInfo {
  mrUrl: string;
  iid: number;
  reviewer: string;
  status: string;
  outcome?: string;
  /** The peer's own words for an error or a stop. */
  reason?: string;
  updatedAt: number;
  receivedAt?: number;
  /** On a `parked`: the reviewer board's clock when its gate parked. */
  parkedAt?: number;
  /** When this board's owner last sent the reviewer a reminder. */
  remindedAt?: number;
  /** When this board's owner dismissed an errored or parked review from the row. */
  dismissedAt?: number;
}
/** A teammate's board told this one the MR is ready for review. */
export interface ReadyNoticeInfo {
  from: string;
  /** The roster's name for the sender, when the roster has one. */
  fromName?: string;
  receivedAt: number;
}
/** The re-review this board asked a peer for, and where that ask now stands.
    `reason` only comes with a rejection (the peer's own words for the refusal). */
export interface SentNudgeInfo {
  display:
    | 'requested'
    | 'confirmed'
    | 'pending'
    | 'launched'
    | 'parked'
    | 'no-update'
    | 'rejected'
    | 'expired'
    | 'no-response'
    | 'done'
    | 'failed';
  reviewer: string;
  /** The roster's name for the reviewer, when the roster has one. */
  reviewerName?: string;
  /** The peer's own words: why a rejection, or what a failed run hit. */
  reason?: string;
  sentAt?: number;
  /** When the latest answer (started, finished) landed here. */
  resolvedAt?: number;
  /** The finished run's verdict word ('approve', 'comment'), on 'done'. */
  outcome?: string;
  declined?: boolean;
  declineNote?: string;
  finishedAt?: number;
  /** Absent means re-review (older boards never send the other kinds). */
  kind?: 'review' | 're-review' | 'respond';
}
/** The live work run that owns an MR: its own, or an ancestor's (`viaIid`),
    or a parent's known only by branch (`viaBranch`). */
export interface ActiveRun {
  runId: string;
  stage: string | null;
  name?: string;
  viaIid?: number;
  viaBranch?: string;
}

export type BoardMRWithReview = BoardMR & {
  consult?: import('@mattstack/rt-client').Projection;
  ownerLines?: Record<string, string>;
  /** Unverified title from a bot linkback on this row, for local search only. */
  ticketTitle?: string;
  review?: ReviewInfo;
  respond?: RespondInfo;
  doctor?: DoctorInfo;
  /** The board tabs a doctor launch on this MR reaches a domain skill from,
      so it can rebase in a checkout; absent on older servers. */
  doctorSkillTabs?: string[];
  /** Operator stood auto-doctor down on THIS MR (row-menu toggle); true only
      on the row it was set from, never computed for a descendant -- see
      attachStandDown. */
  standDown?: true;
  activeRun?: ActiveRun;
  /** Worker handoffs whose edge still holds against this row. */
  handoffs?: Partial<Record<HandoffKind, Handoff>>;
  slack?: SlackInfo;
  /** The three board functions' results for this row. Absent from an older
      server: read it through `codeOf`. */
  code?: RowCode;
  /** The channel "post to slack" sends this MR to. */
  slackChannel?: string;
  /** Channels the last "post to slack" offered and did not post to. Absent
      when the MR was never posted through the dialog. */
  ownerPostsLeft?: string[];
  /** The MR's posts to Code Owner channels, oldest first. */
  ownerPosts?: Array<{
    channel: string;
    permalink: string;
    postedAt: number;
    reactions?: string[];
    reactedBy?: ReactedBy;
  }>;
  /** The other teams that own a Code Owner section on this MR, on the seat's
      own MRs once the server has read its approval rules. */
  ownerTeams?: OwnerTeam[];
  drafts?: DraftInfo[];
  /** The seat's own note on this MR (B10), kept in the board's state db and
      shown as the row's last line. */
  note?: string;
  /** When the note was last saved (ISO); absent on notes saved before the
      board kept a time. */
  noteAt?: string;
  peerReviews?: PeerReviewInfo[];
  sentNudge?: SentNudgeInfo;
  readyNotice?: ReadyNoticeInfo;
  /** Each gate carries `executor` when the reconciler sweep's `openGateIds`
      names it -- the pane state currently blocking on that gate. */
  gates: Array<GateRow & { executor?: ExecutorState }>;
  /** A dead/hidden reconciler executor whose subject matched this row --
      distinct from `BoardData.orphans`, which only holds the leftover
      entries no MR row claimed. */
  orphan?: ExecutorView;
  /** The findings the open review gate revised from the gate it
      superseded, each with its original; absent when nothing changed. */
  reviewRevision?: ReviewRevision;
};

export type AskKind = 'review' | 're-review' | 'respond';

/** One peer's ask for this board's agent, waiting or handled. */
export interface AskCardData {
  id: string;
  from: string;
  /** The asker's roster name, when the roster knows them. */
  fromName?: string;
  kind: AskKind;
  mrUrl: string;
  iid: number;
  title?: string;
  sourceBranch?: string;
  note?: string;
  /** Why the title, branch and note are not here. */
  textState?: 'pending' | 'unreadable';
  receivedAt: number;
  handled?: {
    at: number;
    result: 'pending' | 'launched' | 'rejected' | 'expired';
    reason?: string;
    note?: string;
    declined?: boolean;
    /** A board rule's plain words, on a skipped or expired row. */
    reasonText?: string;
  };
}

/** An owner of Code Owner sections on an MR: a directory team (`mine` for
    the active one), else a channel no team claims, else a section naming no
    channel. `approved` is null while the server has not re-read the MR since
    it last changed. */
export interface OwnerTeam {
  team?: string;
  /** A GitHub `@login` owner: one person, not a team. */
  person?: string;
  channel?: string;
  section?: string;
  mine?: true;
  approved: boolean | null;
  /** The MR's review request in one of the team's channels. */
  posted?: string;
}

/** One team of the org roster with its members. */
export interface OrgTeam {
  name: string;
  members: Array<{ username: string; name?: string }>;
}

export interface BoardData {
  title: string;
  /** The board's forge, which names MRs or PRs in board-wide copy; absent
      on older servers and in fixtures. */
  forge?: 'gitlab' | 'github';
  defaultMember: string;
  /** The GitLab token's user once the server has learned it; with the seat
      it decides what is the board's own (effectiveSeat). */
  tokenUser?: string | null;
  /** The server could not tie the seat to the signed-in forge user (a GitHub
      board with no recorded username), so the seat owns nothing. */
  seatUnverified?: boolean;
  members: RosterMember[];
  allMembers: ConfigMember[];
  /** Picture URL by username, for the people whose name matched one Slack person. */
  slackFaces?: Record<string, string>;
  /** The matched Slack person's own name by username, for the same people. */
  slackNames?: Record<string, string>;
  mrs: BoardMRWithReview[];
  /** Enrolled peer-board usernames from the relay; absent when peering is off
      or the relay hasn't answered yet, and the ask pickers then fall back to
      the whole roster. */
  peers?: string[];
  /** How much room teammates have for a review, by username. Absent when
      peering is off, on older servers, and for a page that is not local. */
  peerStatus?: Record<string, RoomStatus>;
  /** Every team in the org roster with its members; absent on older servers. */
  teams?: OrgTeam[];
  /** The seat's active team; null on no team, absent on older servers. */
  ownTeam?: string | null;
  fetchedAt: number;
  fetchError: string | null;
  local: boolean;
  slackEnabled: boolean;
  /** Whether auto-doctor (triage) is on for this board; absent on older
      servers. */
  triageEnabled?: boolean;
  /** The tier a menu-launched doctor runs at; absent on older servers. */
  doctorTier?: 'api' | 'checkout';
  /** The rt repos whose Code Owner section names carry Slack channels;
      absent on older servers. */
  ownerSlackRepos?: string[];
  /** Configured review-signal emoji names by role; absent on older servers. */
  slackEmoji?: { looking: string; commented: string; approved: string };
  slackTemplates: SlackTemplates;
  /** Oldest daemon syncedAt across projects; null when no daemon read reached
      this snapshot. Drives the honest footer (distinct from `fetchedAt`, which
      only says the board's own poll succeeded). */
  dataSyncedAt: number | null;
  /** The longest-running rt project sync failure behind this snapshot;
      null when rt reported none. Names the cause in the freshness banner. */
  syncError: BoardSyncError | null;
  /** Authors this board demanded but rt hasn't finished backfilling yet. */
  scopeUncovered: string[];
  /** Codeowners sections this board demanded but rt hasn't finished backfilling
      yet -- drives the "codeowner queue syncing" badge on the matching tab. */
  scopeUncoveredSections: string[];
  /** Section headers in the projects' default-branch CODEOWNERS, unioned; null
      when rt did not report them. Drives the wrong-section banner, chip and
      editor hints; null disables all three. */
  scopeKnownSections: string[] | null;
  /** Narrowest sync window (days) among the daemon reads; null when none carried one. */
  scopeWindowDays: number | null;
  /** The board's explicitly configured stale cutoff (days), for comparing
      against `scopeWindowDays` -- a board asking for more history than rt
      syncs. null when unset: the board then follows rt's window. */
  staleAfterDays: number | null;
  /** Why team code fell back on this snapshot. Absent from an older server. */
  codeWarnings?: CodeWarning[];
  /** False when nothing on this board can be ready (the built-in check with
      no Slack, say), so the Ready and Not ready chips hide. Absent from an
      older server: read it as false, since that server's rows carry no code
      and none of them can be ready. */
  readyCanMatch?: boolean;
  /** Whether this board can hand out peer-board invites: local request, and the
      board holds the switchboard admin credential. */
  canInvite: boolean;
  /** Peering health: "ok" when the switchboard accepts us, "unauthorized" when
      it rejects us, null when this board isn't peering at all. */
  peering: 'ok' | 'unauthorized' | null;
  /** This Mac is in a team but the rt daemon holds no board token, so
      peering never starts and no ask can arrive. Absent from an older
      server. */
  switchboardTokenMissing?: boolean;
  /** What stops the board using Slack: Slack rejected the stored token, or
      the secrets holding it could not be read. Null or absent when Slack
      works or is not set up. */
  slackIssue?:
    | { kind: 'rejected'; error: string }
    | { kind: 'unreadable'; detail: string }
    | null;
  /** Board tabs, in display order. Always non-empty (config.tabs falls back to
      IMPLICIT_TABS server-side). */
  tabs: TabConfig[];
  /** Human-owned gates (pane-attention or otherwise), plus escalated
      herd-owned gates, admitted by non-"mr:" subject prefix -- an
      unescalated herd-owned gate never reaches this list. */
  queueExtras: GateRow[];
  /** Superseded gate id to the gate that replaced it, for the gates the
      server's cache still remembers replacing. Absent from an older
      server. */
  gateReplacements?: Record<string, string>;
  /** Reconciler executors in state "gone" that matched no MR row's subject;
      one that did match rides that row's own `orphan` field instead. */
  orphans: ExecutorView[];
  /** Peer asks for this board's agent: waiting ones oldest first, the last
      14 days of handled ones newest first, and who starts without asking.
      Absent from an older server. */
  asks?: {
    pending: AskCardData[];
    history: AskCardData[];
    alwaysAllow: string[];
  };
}

export type ThemeMode = 'light' | 'dark' | 'system';

export interface RowMenuState {
  x: number;
  y: number;
  mr: BoardMR;
}

/** Shared per-render context threaded through RowView and RowMenu: the
    board-owned bits every row and menu needs that are not specific to one
    MR. */
export interface RowContext {
  local: boolean;
  /** Opens the chooser for an MR posted to several Slack channels. */
  onOpenSlackPosts?: (mr: BoardMRWithReview) => void;
  /** The MR whose Slack posts chooser is open, by web URL. */
  slackPostsOpen?: string | null;
  /** The board's own seat (`BoardData.defaultMember`): rows this user
      authored word their standing state as the author's move, every other
      row as the reviewer's. Null when the board is set to "all". */
  self: string | null;
  slackTemplates: SlackTemplates;
  slackEnabled: boolean;
  onContext: (e: MouseEvent, mr: BoardMR) => void;
  onOpenReview: (mr: BoardMRWithReview) => void;
  onOpenRespond: (mr: BoardMRWithReview) => void;
  onOpenDraft: (mr: BoardMRWithReview, draft: DraftInfo) => void;
  /** Opens the comments drawer. Board mounts it outside every row, so its
      events never reach a row's click or context-menu handler. */
  onOpenComments: (mr: BoardMR) => void;
  draftResolved: ReadonlyMap<string, 'posted' | 'dismissed'>;
  onResumeRespond: (mr: BoardMR, note?: string) => void;
  onResumeReview: (mr: BoardMR) => void;
  /** Starts a lane over from scratch, after the redo confirm dialog. */
  onRedo: (mr: BoardMR, lane: 'review' | 'respond' | 'doctor') => void;
  /** Jumps into the pane behind a gate's own domain (review/respond/doctor) --
      the same dedup-and-focus path launching that domain again already takes
      (see the review sheet's and pane notice's "focus pane"), not a
      distinct endpoint. */
  onFocusPane: (mr: BoardMRWithReview, domain: GateDomain) => void;
  onLaunch: (mr: BoardMR, note?: string, intent?: 'launch' | 'focus') => void;
  onReReview: (mr: BoardMR, note?: string) => void;
  onRespond: (
    mr: BoardMR,
    note?: string,
    intent?: 'launch' | 'focus',
    person?: string
  ) => void;
  onDoctor: (mr: BoardMR, note?: string, intent?: 'launch' | 'focus') => void;
  /** Opens the decision queue modal at this gate: the status line's answer
      verb, which never mounts a form on the row itself. */
  onOpenGate: (gateId: string) => void;
  selected: ReadonlySet<string>;
  onToggleSelect: (webUrl: string) => void;
  /** The status line's clear verb: POSTs /reconciler/clear for the gone
      orphan's agentId, whether or not an attention gate still exists. */
  onClearOrphan: (agentId: string) => void;
  /** The status line's merge verb, through the same /mr/action call the row
      menu's merge item makes. */
  onMerge: (mr: BoardMR) => void;
  /** Stop showing a failed lane's line on the row; nothing is deleted. */
  onDismissLane: (mr: BoardMR, lane: 'review' | 'respond' | 'doctor') => void;
  /** The sent-ask band's retry: scraps the recorded ask and sends the same
      kind of ask to the same teammate again. */
  onAskRetry: (mr: BoardMRWithReview) => void;
  /** The sent-ask band's dismiss: drops the board's record of the ask. */
  onAskDismiss: (mr: BoardMRWithReview) => void;
  /** The parked band's remind: a Slack DM to the reviewer. */
  onAskRemind?: (mr: BoardMRWithReview) => Promise<void>;
  /** The matched Slack person's own name by username; the parked band's
      Remind needs the reviewer among them and names who gets the DM. */
  slackNames?: Record<string, string>;
  /** Row menu's "never diagnose this stack" toggle: mutes auto-doctor for
      this MR and every descendant (server-enforced), and on -> true clears
      whatever's currently on this row -- see POST /triage/stand-down. */
  onStandDown: (mr: BoardMR, on: boolean) => void;
  /** The MR whose note is open for editing, by webUrl: one row at a time,
      and the row menu's item opens the same editor the note tool does. */
  noteEditing: string | null;
  savingNotes?: ReadonlySet<string>;
  /** Undefined before opening, null until the first input. */
  noteDraft?: { current: NoteDraft | null | undefined };
  onEditNote: (mrUrl: string | null) => void;
  /** Write the row's note; an empty string clears it. */
  onSaveNote: (mr: BoardMRWithReview, text: string) => void;
}

export type ThreadStatus = 'resolved' | 'replied' | 'awaiting';
export type CommentNote = {
  id: number;
  name: string;
  username: string | null;
  at: string;
  body: string;
};
export type CommentThread = {
  discussionId: string;
  status: ThreadStatus;
  notes: CommentNote[];
};
export type GeneralComment = CommentNote & { discussionId: string };

export type NoteDraft = { base: string; text: string };
