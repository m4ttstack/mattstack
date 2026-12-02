import { readyRule } from './code/legacy.ts';

export { readyRule, readySignal, resolveReadyConfig } from './code/legacy.ts';

// The board owns these lists; rt-client's board.ready and board.readyActions
// schemas mirror them for validation.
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

/** Whether the rule can ever match on this board: a label signal needs label
    names (from the team's label actions), a Slack post needs Slack. */
export function readyCanMatch(
  cfg: ReadyConfig,
  slackEnabled: boolean
): boolean {
  const live = (rule: ReadyRule): boolean => {
    if (rule === 'label') return cfg.labels.length > 0;
    if (rule === 'slackPost') return slackEnabled;
    if (typeof rule === 'string') return true;
    return 'and' in rule ? rule.and.every(live) : rule.or.some(live);
  };
  return live(readyRule(cfg));
}

export type ReadyRow = {
  isDraft?: boolean;
  labels?: string[];
  reviews?: { reviewers?: unknown[] };
  slack?: { posted?: boolean } | null;
};
