/** What the row menu offers, as data. One MR's actions come from
    rowActions; the bulk menu groups several MRs' lists (bulkActions), so the
    one-row and bulk menus can never disagree about what an MR can take.
    DOM-free, so both menus and their tests share it. */
import { mergeBlockedReason } from '@mattstack/glance';
import { codeOf } from '../../code/types.ts';
import type { BoardMR } from '../../data.ts';
import type { MrAction } from '../../mr-action.ts';
import { forgeWord, mrNoun, mrRef, onGitHub } from '../../mr-ref.ts';
import type { RoomStatus } from '../../peer/room-status.ts';
import type { ReadyAction, ReadyActionKind } from '../../ready.ts';
import { hasStackDescendants, isOwnMr, stackParents } from '../../view.ts';
import type { BoardMRWithReview, OrgTeam } from '../types.ts';
import { askPickerModel, type AskPickerModel } from './ask-picker.ts';
import {
  askOutstanding,
  DOCTOR_ACTIVE,
  doctorInterrupted,
  doctorItemLabel,
  firstReviewTargets,
  getSlackMarks,
  laneInterrupted,
  latchTargets,
  nudgeTargets,
  onSwitchboard,
  respondAskBlock,
  respondAskTarget,
  respondChoiceLabel,
  respondChoices,
  reviewedBy,
  reviewLogged,
  reviewMenuItems,
  roundSuffix,
  SEAT_UNVERIFIED_HINT,
  seatHint,
} from './format.ts';
import { boardPeople, NO_PEOPLE, type People } from './people.ts';
import { laneDismissed } from './row-status.ts';
import { slackPosts } from './slack-posts.ts';

const READY_ACTION_LABEL: Record<ReadyActionKind, string> = {
  clearDraft: 'clear draft',
  label: 'add label',
  slack: 'post to team channel',
  reviewers: 'assign reviewers',
  githubTeam: 'request a GitHub team',
  notifyPeers: 'notify teammates',
};

const READY_ACTION_GLYPH: Record<ReadyActionKind, ActionGlyph> = {
  clearDraft: { kind: 'flag', name: 'draft' },
  label: { kind: 'menu', name: 'tag' },
  slack: { kind: 'slack' },
  reviewers: { kind: 'menu', name: 'people' },
  githubTeam: { kind: 'menu', name: 'people' },
  notifyPeers: { kind: 'menu', name: 'bell' },
};

/** The Ready actions flyout: clear draft while it is a draft, then each of
    the row's plan actions once, in the plan's order. */
export function readyActionOptions(
  mr: { isDraft: boolean; slackChannel?: string | null },
  plan: readonly ReadyAction[]
): Array<{ value: string; label: string; hint?: string; glyph: ActionGlyph }> {
  const seen = new Set<ReadyActionKind>();
  const out: Array<{
    value: string;
    label: string;
    hint?: string;
    glyph: ActionGlyph;
  }> = [];
  if (mr.isDraft) {
    seen.add('clearDraft');
    out.push({
      value: 'clearDraft',
      label: READY_ACTION_LABEL.clearDraft,
      glyph: READY_ACTION_GLYPH.clearDraft,
    });
  }
  for (const a of plan) {
    if (a.kind === 'clearDraft' && !mr.isDraft) continue;
    if (seen.has(a.kind)) continue;
    seen.add(a.kind);
    const hint =
      a.kind === 'label'
        ? plan.flatMap(x => (x.kind === 'label' ? x.names : [])).join(', ')
        : a.kind === 'slack' && mr.slackChannel
          ? `#${mr.slackChannel}`
          : a.kind === 'reviewers'
            ? plan
                .flatMap(x => (x.kind === 'reviewers' ? x.usernames : []))
                .join(', ')
            : a.kind === 'githubTeam'
              ? plan
                  .flatMap(x => (x.kind === 'githubTeam' ? [x.slug] : []))
                  .join(', ')
              : undefined;
    out.push({
      value: a.kind,
      label: READY_ACTION_LABEL[a.kind],
      glyph: READY_ACTION_GLYPH[a.kind],
      ...(hint ? { hint } : {}),
    });
  }
  return out;
}

export type Lane = 'review' | 'respond' | 'doctor';
export type Section =
  | 'top'
  | 'agent'
  | 'flock'
  | 'sessions'
  | 'ready'
  | 'gitlab'
  | 'slack'
  | 'more'
  | 'help';

export type ActionGlyph =
  | {
      kind: 'menu';
      name:
        | 'file'
        | 'people'
        | 'copy'
        | 'branch'
        | 'dismiss'
        | 'note'
        | 'refresh'
        | 'shell'
        | 'resume'
        | 'command'
        | 'cd'
        | 'folder'
        | 'play'
        | 'pulse'
        | 'checks'
        | 'tag'
        | 'bell';
    }
  | { kind: 'flag'; name: 'conflicts' | 'auto-merge' | 'draft' }
  | { kind: 'out' }
  | { kind: 'agent-cloud' }
  | { kind: 'agent' }
  | { kind: 'slack' }
  | { kind: 'flock' }
  | { kind: 'rt' }
  | { kind: 'shredder' }
  | { kind: 'hand' }
  | { kind: 'help' }
  | { kind: 'emoji'; glyph: string };

export type LaunchFlow =
  | 'review'
  | 're-review'
  | 'resume-review'
  | 'respond'
  | 'resume-respond'
  | 'doctor'
  | 'rebase';

export type ActionRequest =
  | { kind: 'launch'; flow: LaunchFlow; intent?: 'focus'; person?: string }
  | { kind: 'mr'; action: MrAction }
  | { kind: 'refresh' }
  | { kind: 'draft'; draft: boolean }
  | { kind: 'ready'; action?: ReadyActionKind }
  | { kind: 'react'; emoji: string; glyph: string; remove: boolean }
  | {
      kind: 'ask';
      ask: 'review' | 're-review' | 'respond';
      reviewer?: string;
      note?: string;
    }
  | { kind: 'resolve-latch'; reviewer: string; discussionId: string }
  | { kind: 'post-slack' }
  | { kind: 'copy' }
  | { kind: 'note' }
  | { kind: 'open'; url: string }
  | { kind: 'slack-posts' }
  | { kind: 'view-report'; lane: 'review' | 'respond' }
  | { kind: 'dismiss'; lane: Lane }
  | { kind: 'stand-down'; on: boolean }
  | { kind: 'drop-review' }
  | { kind: 'help' }
  | {
      kind: 'flock';
      action: FlockAction;
      /** A saved command: its position, label and command, which the
          server checks still match before running it. */
      saved?: { index: number; label: string; command: string };
    };

export type FlockAction = 'shell' | 'claude' | 'resume' | 'command';

/** What `/flock/menu` says about an own MR: its worktree, the work session
    a resume would reach, and the saved commands. */
export interface FlockMenuData {
  installed: boolean;
  tree: string | null;
  resume: { livePane: string | null; worktreeGone: boolean } | null;
  commands: { label: string; command: string; icon?: string }[];
}

export interface MenuEntry {
  key: string;
  section: Section;
  /** A top entry's home section: the heading it leads under. */
  from?: 'gitlab' | 'slack';
  /** The bulk menu heading for a loose top entry, which has no `from`. */
  bulkSection?: BulkSection;
  label: string;
  /** Null for an agent action, which leads with the bot mark in its lane's
      color instead. */
  glyph: ActionGlyph | null;
  lane?: Lane;
  /** The menu's lead action for this MR: drawn in the accent colour. */
  tone?: 'accent';
  hint?: string;
  /** The first click arms the item and swaps its label for this; the
      second click fires it. */
  confirm?: string;
  /** A redo starts its lane over from scratch, so it asks first in a
      dialog (redo-copy.ts) rather than firing on the click. */
  redo?: Lane;
  /** Shown with this reason under the label, and never clickable. */
  blocked?: string;
  /** Alt-click opens the note box before firing. */
  notable?: boolean;
  marked?: boolean;
  /** The menu stays open while it runs, so several can be set in a row. */
  keepOpen?: boolean;
  pick?: {
    title: string;
    aria: string;
    options: Array<{
      value: string;
      label?: string;
      hint?: string;
      /** Overrides the entry's own glyph for this option. */
      glyph?: ActionGlyph;
    }>;
  };
  /** A row menu opens this two-view picker in place of the pick submenu.
      The bulk menu keeps `pick`: owning teams differ per MR. */
  askPicker?: AskPickerModel;
}

export interface RowAction extends MenuEntry {
  request: ActionRequest;
  /** Present only when the action can join the bulk menu: its grouped
      wording ("review" covers a first review and a redo). */
  bulk?: string;
}

/** A pick option for a teammate's agent: the username stays the payload. */
function peerOption(people: People, value: string) {
  const name = people.full(value);
  return name !== value ? { value, label: name } : { value };
}

export interface ActionEnv {
  local: boolean;
  slackEnabled: boolean;
  /** Auto-doctor on for this board; undefined = unknown. */
  triageEnabled?: boolean;
  /** The tier a menu-launched doctor runs at; undefined = unknown. */
  doctorTier?: 'api' | 'checkout';
  /** The board tab the menu was opened on, which picks the launch's pack. */
  tab?: string;
  /** The rt repos (as stamped on a row's `rtRepo`) whose Code Owner section
      names carry Slack channels; absent means none. */
  ownerSlackRepos?: string[];
  /** The board's seat; null on an "all" board. */
  self: string | null;
  /** The seat is set but unverified; `self` is null for that reason. */
  seatUnverified?: boolean;
  roster: string[];
  /** Everyone the board knows; absent, a row names only its own MR's
      people and the org's teams. */
  people?: People;
  /** Enrolled peer usernames when the relay has said; undefined = unknown. */
  peers?: string[];
  /** How much room teammates have, by username; absent when not known. */
  peerStatus?: Record<string, RoomStatus>;
  /** Every team of the org roster; absent on older servers. */
  teams?: OrgTeam[];
  /** The seat's active team. */
  ownTeam?: string | null;
  /** The board has someone to ask for help. */
  help?: boolean;
  /** Every MR on the board, for the stack checks. */
  allMrs: BoardMR[];
  /** The open row's flock menu once loaded; absent while it loads. */
  flock?: FlockMenuData;
}

export interface RunOpts {
  note?: string;
  pick?: string;
  /** The one Code Owner channel a Slack post starts with ticked. */
  channel?: string;
}

const FILE: ActionGlyph = { kind: 'menu', name: 'file' };
const PEOPLE: ActionGlyph = { kind: 'menu', name: 'people' };
const DISMISS: ActionGlyph = { kind: 'menu', name: 'dismiss' };
const COPY: ActionGlyph = { kind: 'menu', name: 'copy' };
const NOTE: ActionGlyph = { kind: 'menu', name: 'note' };
const REFRESH: ActionGlyph = { kind: 'menu', name: 'refresh' };
const DRAFT: ActionGlyph = { kind: 'flag', name: 'draft' };
const READY: ActionGlyph = { kind: 'hand' };
const AGENT_CLOUD: ActionGlyph = { kind: 'agent-cloud' };
const SLACK: ActionGlyph = { kind: 'slack' };
const SHELL: ActionGlyph = { kind: 'menu', name: 'shell' };
const CLAUDE: ActionGlyph = { kind: 'agent' };
const RESUME: ActionGlyph = { kind: 'menu', name: 'resume' };
const COMMAND: ActionGlyph = { kind: 'menu', name: 'command' };
const GITLAB_GLYPH: Record<Exclude<MrAction, 'rebase'>, ActionGlyph> = {
  merge: { kind: 'flag', name: 'conflicts' },
  setAutoMerge: { kind: 'flag', name: 'auto-merge' },
  cancelAutoMerge: { kind: 'flag', name: 'auto-merge' },
};

function agentItem(
  lane: Lane,
  key: string,
  label: string,
  request: ActionRequest,
  extra: Partial<RowAction> = {}
): RowAction {
  return { key, section: 'agent', label, glyph: null, lane, request, ...extra };
}

function item(
  section: Section,
  key: string,
  label: string,
  glyph: ActionGlyph,
  request: ActionRequest,
  extra: Partial<RowAction> = {}
): RowAction {
  return { key, section, label, glyph, request, ...extra };
}

const block = (
  reason: string | null | false | undefined
): Partial<RowAction> => (reason ? { blocked: reason } : {});

/** Block reasons that only say there is nothing yet to act on; the session
    rows carrying them are left out rather than shown disabled. */
const ABSENT = new Set(['no session', 'no report yet', 'nothing to dismiss']);

/** A review gate still waiting in the decision queue: one a drop can close. */
export function hasDroppableReviewGate(mrx: BoardMRWithReview): boolean {
  return (mrx.gates ?? []).some(
    g => g.domain === 'review' && (g.status === 'open' || g.status === 'parked')
  );
}

/** Every action this MR offers, in menu order, each in one section. A row
    is omitted for who is looking (local board, own MR, seat, Slack on, an
    opted-in repo) and in these state cases: call doctor on a healthy MR,
    rebase on a current one, and a session row (resume, view report,
    dismiss) with nothing to act on. Every other state blocks
    the row with a reason instead of removing it. */
export function rowActions(
  mrx: BoardMRWithReview,
  env: ActionEnv
): RowAction[] {
  const people =
    env.people ??
    boardPeople({ allMembers: [], mrs: [mrx], teams: env.teams ?? [] });
  const own = isOwnMr(mrx, env.self);
  const top: RowAction[] = [];
  const agent: RowAction[] = [];
  const sessions: RowAction[] = [];
  const readyActions: RowAction[] = [];
  const gitlab: RowAction[] = [];
  const slack: RowAction[] = [];
  const more: RowAction[] = [];
  const flock = env.local && own ? flockActions(env.flock) : [];

  if (env.local) {
    const reviewItems = reviewMenuItems(
      mrx.review?.status,
      laneInterrupted(mrx.orphan, mrx.review),
      own ? reviewLogged(mrx) : reviewedBy(mrx, env.self),
      mrx.review?.rounds
    );
    const followUpOffered = reviewItems.some(it => it.kind === 'follow-up');
    for (const it of reviewItems) {
      if (it.kind === 'focus')
        agent.push(
          agentItem('review', 'focus-review', it.label, {
            kind: 'launch',
            flow: 'review',
            intent: 'focus',
          })
        );
      else if (it.kind === 'follow-up')
        (own ? sessions : agent).push(
          agentItem(
            'review',
            're-review',
            it.label,
            { kind: 'launch', flow: 're-review' },
            {
              notable: true,
              bulk: 'follow-up review',
              ...(own ? { section: 'sessions' as const } : {}),
            }
          )
        );
      else
        (own || followUpOffered ? sessions : agent).push(
          agentItem(
            'review',
            'review',
            it.label,
            { kind: 'launch', flow: 'review' },
            {
              notable: true,
              bulk: 'review',
              ...(own || followUpOffered
                ? { section: 'sessions' as const }
                : {}),
              ...(it.kind === 'redo' ? { redo: 'review' as const } : {}),
            }
          )
        );
    }
    sessions.push(
      agentItem(
        'review',
        'resume-review',
        'resume review',
        { kind: 'launch', flow: 'resume-review' },
        {
          section: 'sessions',
          notable: true,
          ...block(!mrx.review?.sessionId && 'no session'),
        }
      )
    );
    if (own) {
      const r = mrx.respond;
      const interrupted = laneInterrupted(mrx.orphan, r);
      const running =
        !!r && r.status !== 'done' && r.status !== 'error' && !interrupted;
      const aboutPerson = (who: string | undefined, round?: number) =>
        who ? ` to ${people.short(who)}${roundSuffix(round ?? 0)}` : '';
      const choices = respondChoices(mrx);
      const respondItem = (): RowAction | null => {
        if (running)
          return agentItem(
            'respond',
            'focus-respond',
            `focus response${aboutPerson(r.person, r.responseRound)}`,
            { kind: 'launch', flow: 'respond', intent: 'focus' }
          );
        const only = choices.length === 1 ? choices[0]! : undefined;
        if (only)
          return agentItem(
            'respond',
            'respond',
            respondChoiceLabel(only, people.short(only.username)),
            { kind: 'launch', flow: 'respond', person: only.username },
            {
              notable: true,
              ...(only.open === 0 ? { redo: 'respond' as const } : {}),
            }
          );
        if (choices.length > 1)
          return agentItem(
            'respond',
            'respond',
            'respond to…',
            { kind: 'launch', flow: 'respond' },
            {
              pick: {
                title: 'respond to',
                aria: 'respond',
                options: choices.map(c => ({
                  value: c.username,
                  label: c.name,
                  hint: c.hint,
                })),
              },
            }
          );
        const redo = !!r && (r.status === 'done' || interrupted);
        // No discussions read (no rtRepo, or the read failed): nobody to
        // pick, so launch for everyone as the board did before persons.
        if (mrx.respondTargets === undefined && !redo)
          return agentItem(
            'respond',
            'respond',
            'respond',
            { kind: 'launch', flow: 'respond' },
            { notable: true }
          );
        if (redo)
          return agentItem(
            'respond',
            'respond',
            'redo response',
            { kind: 'launch', flow: 'respond' },
            { notable: true, redo: 'respond' }
          );
        return null;
      };
      const respond = respondItem();
      if (respond) agent.push(respond);
      sessions.push(
        agentItem(
          'respond',
          'resume-respond',
          `resume response${aboutPerson(r?.person, r?.responseRound)}`,
          { kind: 'launch', flow: 'resume-respond' },
          {
            section: 'sessions',
            notable: true,
            ...block(!mrx.respond?.sessionId && 'no session'),
          }
        )
      );
    }
    if (own && (mrx.blockers?.pipelineFailing || mrx.blockers?.hasConflicts)) {
      const label = doctorItemLabel(
        mrx.doctor?.status,
        doctorInterrupted(mrx),
        env.doctorTier
      );
      agent.push(
        label === 'focus doctor'
          ? agentItem('doctor', 'focus-doctor', label, {
              kind: 'launch',
              flow: 'doctor',
              intent: 'focus',
            })
          : agentItem(
              'doctor',
              'doctor',
              label,
              { kind: 'launch', flow: 'doctor' },
              {
                notable: true,
                bulk: doctorItemLabel(undefined, false, env.doctorTier),
                ...(label === 'redo doctor' ? { redo: 'doctor' as const } : {}),
              }
            )
      );
    }
    if (
      own &&
      (mrx.blockers?.hasConflicts ||
        mrx.rebaseButton.visible ||
        (mrx.behindTarget ?? 0) > 0 ||
        mrx.readiness?.reasons.includes('behind'))
    ) {
      const status = mrx.doctor?.status;
      agent.push(
        agentItem(
          'doctor',
          'rebase',
          'rebase',
          { kind: 'launch', flow: 'rebase' },
          {
            notable: true,
            bulk: 'rebase',
            ...block(
              (mrx.rebaseButton.loading ||
                status === 'forge-rebasing' ||
                status === 'syncing') &&
                'rebasing'
            ),
          }
        )
      );
    }
  }

  sessions.push(
    item(
      'sessions',
      'view-review',
      'view agent review',
      FILE,
      { kind: 'view-report', lane: 'review' },
      block(!mrx.review?.reportReady && 'no report yet')
    )
  );
  if (own || mrx.respond?.reportReady)
    sessions.push(
      item(
        'sessions',
        'view-respond',
        'view agent response',
        FILE,
        { kind: 'view-report', lane: 'respond' },
        block(!mrx.respond?.reportReady && 'no report yet')
      )
    );
  if (env.local)
    for (const lane of ['review', 'respond', 'doctor'] as const) {
      const state = mrx[lane];
      const live = state?.status === 'error' && !laneDismissed(state);
      // A live error line must never lose its dismiss, whoever owns the MR.
      if (lane !== 'review' && !own && !live) continue;
      sessions.push(
        item(
          'sessions',
          `dismiss-${lane}`,
          `dismiss ${lane} line`,
          DISMISS,
          { kind: 'dismiss', lane },
          block(!live && 'nothing to dismiss')
        )
      );
    }
  if (env.local && hasDroppableReviewGate(mrx))
    agent.push(
      item(
        'agent',
        'drop-review',
        'discard review',
        { kind: 'shredder' },
        { kind: 'drop-review' },
        { confirm: 'really discard?' }
      )
    );
  if (env.local && own) {
    const peers = nudgeTargets(mrx, env.peers);
    for (const peer of peers)
      agent.push(
        item(
          'agent',
          `nudge-${peer.reviewer}`,
          peer.status === 'error'
            ? `retry ${people.short(peer.reviewer)}'s agent review`
            : `ask ${people.short(peer.reviewer)}'s agent for a follow-up review`,
          AGENT_CLOUD,
          { kind: 'ask', ask: 're-review', reviewer: peer.reviewer }
        )
      );
    for (const latch of latchTargets(mrx, env.peers))
      agent.push(
        item(
          'agent',
          `latch-${latch.reviewer}`,
          `ask ${people.short(latch.reviewer)}'s agent for a follow-up review`,
          AGENT_CLOUD,
          {
            kind: 'resolve-latch',
            reviewer: latch.reviewer,
            discussionId: latch.discussionId,
          },
          block(latch.requested && `asked in the ${mrNoun(mrx)} thread`)
        )
      );
    const askTargets = firstReviewTargets(mrx, env.roster, env.peers);
    const askPicker = askPickerModel(mrx, {
      roster: env.roster,
      peers: env.peers,
      teams: env.teams ?? [],
      ownTeam: env.ownTeam ?? null,
      people,
      peerStatus: env.peerStatus,
      canPostOwners:
        env.slackEnabled &&
        !!mrx.rtRepo &&
        !!env.ownerSlackRepos?.includes(mrx.rtRepo),
    });
    const canAsk = askTargets.length > 0 || askPicker !== null;
    (canAsk ? agent : sessions).push(
      item(
        canAsk ? 'agent' : 'sessions',
        'request-review',
        'request review from…',
        AGENT_CLOUD,
        { kind: 'ask', ask: 'review' },
        canAsk
          ? {
              ...(askTargets.length
                ? {
                    pick: {
                      title: 'request review from',
                      aria: 'request review',
                      options: askTargets.map(value =>
                        peerOption(people, value)
                      ),
                    },
                    bulk: 'request review from…',
                  }
                : {}),
              ...(askPicker ? { askPicker } : {}),
            }
          : {
              blocked: askOutstanding(mrx)
                ? 'ask already sent'
                : env.peers &&
                    !env.roster.some(
                      u =>
                        u !== mrx.author.username && onSwitchboard(u, env.peers)
                    )
                  ? 'no teammate boards connected'
                  : 'no teammate left to ask',
            }
      )
    );
  }
  if (env.local && env.self !== null && !own && !onGitHub(mrx)) {
    const target = respondAskTarget(mrx, env.peers);
    const who = target ?? mrx.author.username;
    agent.push(
      item(
        'agent',
        'ask-respond',
        `ask ${people.short(who)}'s agent to respond`,
        AGENT_CLOUD,
        { kind: 'ask', ask: 'respond', reviewer: who },
        target ? {} : { blocked: respondAskBlock(mrx) }
      )
    );
  }
  if (env.local && env.self === null)
    agent.push(
      item(
        'agent',
        'seat-hint',
        'author actions',
        PEOPLE,
        { kind: 'open', url: '' },
        { blocked: env.seatUnverified ? SEAT_UNVERIFIED_HINT : seatHint(mrx) }
      )
    );
  if (!env.local)
    agent.push(
      item(
        'agent',
        'local-hint',
        'agent actions',
        PEOPLE,
        { kind: 'open', url: '' },
        { blocked: 'need a local board' }
      )
    );

  if (env.local && own) {
    // glance hides both buttons on a draft or an MR that is not open; the
    // board lists only open MRs, so a hidden button past draft is a state
    // the row blocks rather than one it trusts.
    const hidden = mrx.isDraft ? 'draft' : 'not mergeable yet';
    gitlab.push(
      item(
        'gitlab',
        'merge',
        'merge',
        GITLAB_GLYPH.merge,
        { kind: 'mr', action: 'merge' },
        {
          bulk: 'merge',
          confirm: 'really merge?',
          ...block(
            mergeBlockedReason(mrx) || (!mrx.mergeButton.visible && hidden)
          ),
        }
      )
    );
    // An armed auto-merge stays cancellable on a draft, where glance hides
    // the button: GitLab's cancel checks only that auto-merge is on.
    const autoMerge = mrx.autoMergeButton;
    // Approved with only CI left: arming auto-merge is the author's move, so
    // it leads the menu until the pipeline settles.
    const autoMergeLeads =
      !autoMerge.isActive &&
      autoMerge.visible &&
      mrx.reviews.isApproved &&
      !mrx.blockers.any &&
      !!mrx.blockers.pipelineRunning;
    (autoMergeLeads ? top : gitlab).push(
      autoMerge.isActive
        ? item(
            'gitlab',
            'cancelAutoMerge',
            'cancel auto-merge',
            GITLAB_GLYPH.cancelAutoMerge,
            { kind: 'mr', action: 'cancelAutoMerge' },
            { bulk: 'cancel auto-merge' }
          )
        : item(
            autoMergeLeads ? 'top' : 'gitlab',
            'setAutoMerge',
            'set auto-merge',
            GITLAB_GLYPH.setAutoMerge,
            { kind: 'mr', action: 'setAutoMerge' },
            {
              bulk: 'set auto-merge',
              ...(autoMergeLeads ? { from: 'gitlab' as const } : {}),
              ...block(!autoMerge.visible && hidden),
            }
          )
    );
    // An MR of yours that is not ready yet leads with Set to ready: a draft,
    // or one whose plan has actions to run and whose ready check is not met.
    const code = codeOf(mrx);
    if (
      mrx.isDraft ||
      (code.plan.some(a => a.kind !== 'clearDraft') && code.ready === null)
    )
      top.push(
        item(
          'top',
          'set-ready',
          'set to ready',
          READY,
          { kind: 'ready' },
          { bulk: 'set to ready', tone: 'accent', bulkSection: 'gitlab' }
        )
      );
    const readyOptions = readyActionOptions(mrx, code.plan);
    if (readyOptions.length > 0)
      readyActions.push(
        item(
          'ready',
          'ready-actions',
          'ready actions',
          READY,
          { kind: 'ready' },
          {
            pick: {
              title: 'ready actions',
              aria: 'ready actions',
              options: readyOptions,
            },
          }
        )
      );
    if (!mrx.isDraft)
      gitlab.push(
        item(
          'gitlab',
          'mark-draft',
          'mark as draft',
          DRAFT,
          { kind: 'draft', draft: true },
          { bulk: 'mark as draft' }
        )
      );
  }
  gitlab.push(
    item(
      'gitlab',
      'open-gitlab',
      `open in ${forgeWord(mrx)}`,
      { kind: 'out' },
      { kind: 'open', url: mrx.webUrl ?? '' }
    )
  );
  if (env.local)
    gitlab.push(
      item('gitlab', 'refresh-mr', `refresh from ${forgeWord(mrx)}`, REFRESH, {
        kind: 'refresh',
      })
    );

  const s = mrx.slack;
  if (env.local && env.slackEnabled) {
    const found = s?.status === 'found';
    if (found) {
      const reactions = s.reactions ?? [];
      for (const m of getSlackMarks()) {
        const marked = reactions.includes(m.emoji);
        const label = marked ? `unmark ${m.word}` : `mark as ${m.word}`;
        slack.push(
          item(
            'slack',
            `${marked ? 'unreact' : 'react'}-${m.emoji}`,
            label,
            { kind: 'emoji', glyph: m.glyph },
            { kind: 'react', emoji: m.emoji, glyph: m.glyph, remove: marked },
            { marked, keepOpen: true, bulk: label }
          )
        );
      }
    }
    const posts = slackPosts(mrx);
    slack.push(
      posts.length > 1
        ? item(
            'slack',
            'open-slack-post',
            `open ${mrNoun(mrx)} post in slack…`,
            SLACK,
            { kind: 'slack-posts' },
            { hint: `${posts.length} posts` }
          )
        : item(
            'slack',
            'open-slack-post',
            `open ${mrNoun(mrx)} post in slack`,
            SLACK,
            { kind: 'open', url: posts[0]?.permalink ?? '' },
            block(
              posts.length === 0 &&
                (found && !s.permalink ? 'no link yet' : 'no thread')
            )
          )
    );
    if (own) {
      // The author leads with posting while anything is left to post. In a
      // repo whose code owners have channels the item is never blocked: a
      // push can reset approvals, and the dialog reads them fresh. With no
      // record of what the dialog offered, a team thread still offers the
      // code owners.
      const owners =
        !!mrx.rtRepo && !!env.ownerSlackRepos?.includes(mrx.rtRepo);
      const left = mrx.ownerPostsLeft;
      const othersLeft =
        owners && (left ? left.some(c => c !== mrx.slackChannel) : found);
      const leads = !found || othersLeft;
      (leads ? top : slack).push(
        item(
          leads ? 'top' : 'slack',
          'post-slack',
          othersLeft ? 'post to other codeowners…' : 'post to slack',
          SLACK,
          { kind: 'post-slack' },
          {
            ...(leads ? { from: 'slack' as const } : {}),
            ...block(!owners && found && 'posted'),
          }
        )
      );
    }
  }
  slack.push(item('slack', 'copy', 'copy for slack', COPY, { kind: 'copy' }));
  more.push(
    item('more', 'note', mrx.note ? 'edit note' : 'add a note', NOTE, {
      kind: 'note',
    })
  );
  if (env.local && own) {
    // Auto-doctor only ever acts on the seat's own MRs. Matched by url: the MR
    // handed in can be a copy (optimistic overlay, live slack marks), and the
    // stack walk compares objects.
    const onBoard = env.allMrs.find(m => m.webUrl === mrx.webUrl) ?? mrx;
    const doctorActive =
      !!mrx.doctor?.status && DOCTOR_ACTIVE.has(mrx.doctor.status);
    more.push(
      item(
        'more',
        'stand-down',
        mrx.standDown
          ? 're-enable auto-doctor'
          : `auto-doctor: ignore this ${hasStackDescendants(onBoard, env.allMrs) ? 'stack' : mrNoun(mrx)}`,
        DISMISS,
        { kind: 'stand-down', on: !mrx.standDown },
        block(
          !mrx.standDown &&
            env.triageEnabled === false &&
            !doctorActive &&
            'auto-doctor is off'
        )
      )
    );
  }

  return [
    ...top,
    ...agent,
    ...flock,
    ...sessions.filter(a => !a.blocked || !ABSENT.has(a.blocked.trim())),
    ...readyActions,
    ...gitlab,
    ...slack,
    ...more,
    ...(env.help
      ? [
          item(
            'help',
            'help',
            `need help with this ${mrNoun(mrx)}?`,
            { kind: 'help' },
            { kind: 'help' }
          ),
        ]
      : []),
  ];
}

/** Launches past this many ask for a second click. */
export const LAUNCH_CONFIRM_OVER = 3;

export interface BulkEntry extends MenuEntry {
  section: BulkSection;
  request: ActionRequest;
  /** The checked MRs that need the action; the rest are already there. */
  targets: BoardMRWithReview[];
  /** How many MRs are checked, so a run can say how many it skipped. */
  selected: number;
  /** request review from…: who can be asked on which of the targets. */
  pickTargets?: Map<string, BoardMRWithReview[]>;
  /** How many targets already had a run, when any did (see `redo`). */
  redoCount?: number;
}

/** Bulk keys someone else's MR can never reach, so it never counts as
    already there for them: checking it hides the action. */
const AUTHOR_ONLY_BULK = new Set([
  'merge',
  'rebase',
  'setAutoMerge',
  'cancelAutoMerge',
  'doctor',
  'set-ready',
  'mark-draft',
  'request-review',
]);

/** A checked MR that does not offer a bulk action is either already where
    the action would take it (skipped) or cannot get there (the action
    hides). Read off the MR's own rowActions keys, so the rules stay there. */
function alreadyThere(
  key: string,
  offered: ReadonlySet<string>,
  own: boolean
): boolean {
  if (!own && AUTHOR_ONLY_BULK.has(key)) return false;
  const mark = /^(un)?react-(.+)$/.exec(key);
  if (mark) return offered.has(`${mark[1] ? '' : 'un'}react-${mark[2]}`);
  switch (key) {
    // Reviewed, or a review or doctor is running; healthy; up to date;
    // thread already found. None of these has a "cannot" case on a local
    // board.
    case 'review':
    case 'doctor':
    case 'rebase':
      return true;
    case 're-review':
      return offered.has('focus-review');
    case 'setAutoMerge':
      return offered.has('cancelAutoMerge');
    case 'cancelAutoMerge':
      return offered.has('setAutoMerge');
    // An own row that does not offer it is ready already.
    case 'set-ready':
      return true;
    case 'mark-draft':
      return offered.has('set-ready');
    default:
      return false;
  }
}

export type BulkSection = 'agent' | 'gitlab' | 'slack';
/** The bulk menu keeps its three headings; each row section folds onto one. */
export const BULK_SECTION: Record<Section, BulkSection> = {
  top: 'slack',
  agent: 'agent',
  flock: 'agent',
  sessions: 'agent',
  ready: 'gitlab',
  gitlab: 'gitlab',
  slack: 'slack',
  more: 'slack',
  help: 'slack',
};
const SECTION_RANK: Record<BulkSection, number> = {
  agent: 0,
  gitlab: 1,
  slack: 2,
};
const BULK_RANK = [
  'review',
  're-review',
  'doctor',
  'request-review',
  'rebase',
  'setAutoMerge',
  'cancelAutoMerge',
  'set-ready',
  'mark-draft',
  'merge',
  'react',
];

function bulkRank(key: string): number {
  const emoji = key.startsWith('react-')
    ? key.slice('react-'.length)
    : key.startsWith('unreact-')
      ? key.slice('unreact-'.length)
      : null;
  if (emoji !== null) {
    const marks = getSlackMarks();
    const rung = marks.findIndex(m => m.emoji === emoji);
    // Ladder position lands as a fraction so every mark still sorts after
    // the react slot.
    return (
      BULK_RANK.indexOf('react') +
      (rung === -1 ? marks.length : rung) / (marks.length + 1)
    );
  }
  const i = BULK_RANK.indexOf(key);
  return i === -1 ? BULK_RANK.length : i;
}

const BULK_CONFIRM: Record<string, (n: number) => string | undefined> = {
  merge: n => `really merge ${n}?`,
  review: n =>
    n > LAUNCH_CONFIRM_OVER ? `really start ${n} reviews?` : undefined,
  're-review': n =>
    n > LAUNCH_CONFIRM_OVER
      ? `really start ${n} follow-up reviews?`
      : undefined,
  doctor: n =>
    n > LAUNCH_CONFIRM_OVER ? `really call doctor on ${n}?` : undefined,
  'set-ready': n => (n > 1 ? `run every ready action on ${n}?` : undefined),
};

/** Merging a child before its parent lands it in the parent's branch, not
    the target, so a checked child of an open MR stops the whole merge. */
function mergeBlock(checked: BoardMR[], allMrs: BoardMR[]): string | undefined {
  const parentByUrl = new Map(
    [...stackParents(allMrs)].map(([child, parent]) => [child.webUrl, parent])
  );
  for (const mr of checked) {
    const parent = parentByUrl.get(mr.webUrl);
    if (parent)
      return `${mrRef(mr)} sits on ${mrRef(parent)}, which is still open`;
  }
  return undefined;
}

/** The bulk menu: an action shows when every checked MR either offers it
    (a target) or is already where it leads (skipped); one checked MR that
    cannot get there hides it. Eligibility comes only from rowActions; what
    is added here exists only for a group (confirms, the stack block, mark
    over unmark, the merged picker). */
export function bulkActions(
  mrs: BoardMRWithReview[],
  env: ActionEnv
): BulkEntry[] {
  if (!env.local) return [];
  const rows = mrs.map(mr => {
    const actions = rowActions(mr, env).filter(a => !a.blocked);
    return {
      mr,
      actions,
      offered: new Set(actions.map(a => a.key)),
      own: isOwnMr(mr, env.self),
    };
  });
  const firstOf = new Map<string, RowAction>();
  for (const { actions } of rows)
    for (const action of actions)
      if (action.bulk && !firstOf.has(action.key))
        firstOf.set(action.key, action);

  const groups = new Map<
    string,
    {
      first: RowAction;
      targets: BoardMRWithReview[];
      picks: Map<string, BoardMRWithReview[]>;
      redo?: Lane;
      redoCount: number;
    }
  >();
  for (const [key, first] of firstOf) {
    const targets: BoardMRWithReview[] = [];
    const picks = new Map<string, BoardMRWithReview[]>();
    let redo: Lane | undefined;
    let redoCount = 0;
    let fits = true;
    for (const { mr, actions, offered, own: isOwn } of rows) {
      const offeredAction = actions.find(a => a.key === key);
      if (offeredAction) {
        targets.push(mr);
        if (offeredAction.redo) {
          redo = offeredAction.redo;
          redoCount++;
        }
        for (const o of offeredAction.pick?.options ?? [])
          picks.set(o.value, [...(picks.get(o.value) ?? []), mr]);
      } else if (!alreadyThere(key, offered, isOwn)) fits = false;
    }
    if (fits) groups.set(key, { first, targets, picks, redo, redoCount });
  }
  for (const key of [...groups.keys()])
    if (
      key.startsWith('unreact-') &&
      groups.has(`react-${key.slice('unreact-'.length)}`)
    )
      groups.delete(key);

  const entries = [...groups].map(([key, g]): BulkEntry => {
    const entry: BulkEntry = {
      key,
      section:
        g.first.bulkSection ?? BULK_SECTION[g.first.from ?? g.first.section],
      label:
        g.redo && g.redoCount === g.targets.length
          ? g.first.label
          : (g.first.bulk ?? g.first.label),
      glyph: g.first.glyph,
      lane: g.first.lane,
      request: g.first.request,
      targets: g.targets,
      selected: mrs.length,
      confirm: g.redo ? undefined : BULK_CONFIRM[key]?.(g.targets.length),
      ...(g.redo ? { redo: g.redo, redoCount: g.redoCount } : {}),
      blocked: key === 'merge' ? mergeBlock(mrs, env.allMrs) : undefined,
    };
    if (g.first.pick) {
      entry.pick = {
        ...g.first.pick,
        options: [...g.picks.keys()].map(value =>
          peerOption(env.people ?? NO_PEOPLE, value)
        ),
      };
      entry.pickTargets = g.picks;
    }
    return entry;
  });
  return entries.sort(
    (x, y) =>
      SECTION_RANK[x.section] - SECTION_RANK[y.section] ||
      bulkRank(x.key) - bulkRank(y.key)
  );
}

/** A saved command's chosen icon (board.flockCommands' `icon`), the
    prompt chevron when it names none or one this board doesn't know. */
function commandGlyph(icon: string | undefined): ActionGlyph {
  switch (icon) {
    case 'rt':
      return { kind: 'rt' };
    case 'agent':
      return { kind: 'agent' };
    case 'cd':
    case 'folder':
    case 'branch':
    case 'play':
    case 'pulse':
    case 'shell':
    case 'refresh':
    case 'file':
    case 'note':
      return { kind: 'menu', name: icon };
    default:
      return COMMAND;
  }
}

/** The flock section on the seat's own MR: each row opens a focused Flock
    tab in the MR's worktree. Nothing shows until `/flock/menu` answers, and
    nothing on a Mac without Flock. */
function flockActions(data: FlockMenuData | undefined): RowAction[] {
  if (!data?.installed) return [];
  const creates = data.tree ? undefined : 'creates a worktree';
  const rows: RowAction[] = [
    item(
      'flock',
      'flock-shell',
      'shell',
      SHELL,
      { kind: 'flock', action: 'shell' },
      { hint: creates }
    ),
    item(
      'flock',
      'flock-claude',
      'claude',
      CLAUDE,
      { kind: 'flock', action: 'claude' },
      { hint: creates }
    ),
  ];
  if (data.resume) {
    const { livePane, worktreeGone } = data.resume;
    rows.push(
      item(
        'flock',
        'flock-resume',
        'resume work session',
        RESUME,
        { kind: 'flock', action: 'resume' },
        livePane
          ? { hint: 'running' }
          : block(worktreeGone && "the session's worktree is gone")
      )
    );
  }
  data.commands.forEach((c, index) =>
    rows.push(
      item(
        'flock',
        `flock-command-${index}`,
        c.label,
        commandGlyph(c.icon),
        {
          kind: 'flock',
          action: 'command',
          saved: { index, label: c.label, command: c.command },
        },
        { hint: creates ?? c.command }
      )
    )
  );
  return rows;
}
