// The board owns these lists; rt-client's board.ready and board.readyActions
// schemas mirror them for validation.
export {
  readyCanMatch,
  readyRule,
  readySignal,
  resolveReadyConfig,
} from './code/legacy.ts';

export const READY_SIGNALS = [
  'label',
  'slackPost',
  'reviewers',
  'notDraft',
] as const;
export type ReadySignal = (typeof READY_SIGNALS)[number];

/** A JsonLogic subset: a signal, or an and/or over rules. */
export type ReadyRule =
  ReadySignal | { and: ReadyRule[] } | { or: ReadyRule[] };

export type ReadyAction =
  | { kind: 'clearDraft' }
  | { kind: 'label'; names: string[] }
  | { kind: 'slack' }
  | { kind: 'reviewers'; usernames: string[] }
  | { kind: 'githubTeam'; slug: string }
  | { kind: 'notifyPeers' };
export type ReadyActionKind = ReadyAction['kind'];
export const READY_ACTION_KINDS: readonly ReadyActionKind[] = [
  'clearDraft',
  'label',
  'slack',
  'reviewers',
  'githubTeam',
  'notifyPeers',
];

export interface ReadyConfig {
  /** The rule's signals, in rule order, once each. */
  signals: ReadySignal[];
  /** Absent from an older server's payload: read it through `readyRule`. */
  rule?: ReadyRule;
  /** The team's `label` action names: the labels the Ready signal looks for. */
  labels: string[];
  actions: ReadyAction[];
}

export const DEFAULT_READY: ReadyConfig = {
  signals: ['slackPost'],
  rule: { or: ['slackPost'] },
  labels: [],
  actions: [],
};

export type ReadyRow = {
  isDraft?: boolean;
  labels?: string[];
  reviews?: { reviewers?: unknown[] };
  slack?: { posted?: boolean } | null;
};
