// The board owns these lists; rt-client's board.ready and board.readyActions
// schemas mirror them for validation.
export const READY_SIGNALS = [
  'label',
  'slackPost',
  'reviewers',
  'notDraft',
] as const;
export type ReadySignal = (typeof READY_SIGNALS)[number];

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
  signals: ReadySignal[];
  /** The team's `label` action names: the labels the Ready signal looks for. */
  labels: string[];
  actions: ReadyAction[];
}

export const DEFAULT_READY: ReadyConfig = {
  signals: ['slackPost'],
  labels: [],
  actions: [],
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmptyStrings = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every(s => typeof s === 'string' && s.length > 0);

function toAction(raw: unknown): ReadyAction | null {
  if (!isRecord(raw)) return null;
  switch (raw.kind) {
    case 'clearDraft':
    case 'slack':
    case 'notifyPeers':
      return { kind: raw.kind };
    case 'label':
      // GitLab takes labels as one comma-separated string, so a comma would split a name.
      return nonEmptyStrings(raw.names) &&
        raw.names.every(n => !n.includes(','))
        ? { kind: 'label', names: raw.names }
        : null;
    case 'reviewers':
      return nonEmptyStrings(raw.usernames)
        ? { kind: 'reviewers', usernames: raw.usernames }
        : null;
    case 'githubTeam':
      return typeof raw.slug === 'string' && raw.slug.length > 0
        ? { kind: 'githubTeam', slug: raw.slug }
        : null;
    default:
      return null;
  }
}

export function resolveReadyConfig(
  rawReady: unknown,
  rawActions: unknown
): ReadyConfig {
  const rawSignals = isRecord(rawReady) ? rawReady.signals : undefined;
  const signals = Array.isArray(rawSignals)
    ? rawSignals.filter((s): s is ReadySignal =>
        (READY_SIGNALS as readonly unknown[]).includes(s)
      )
    : [...DEFAULT_READY.signals];
  const actions = Array.isArray(rawActions)
    ? rawActions.map(toAction).filter((a): a is ReadyAction => a !== null)
    : [];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const a of actions) {
    if (a.kind !== 'label') continue;
    for (const name of a.names) {
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(name);
    }
  }
  return { signals, labels, actions };
}

/** The signals that can ever match on this board: a label signal needs label
    names (from the team's label actions), a Slack post needs Slack. */
export function liveSignals(
  cfg: ReadyConfig,
  slackEnabled: boolean
): ReadySignal[] {
  return cfg.signals.filter(
    s =>
      (s !== 'label' || cfg.labels.length > 0) &&
      (s !== 'slackPost' || slackEnabled)
  );
}

export type ReadyRow = {
  isDraft?: boolean;
  labels?: string[];
  reviews?: { reviewers?: unknown[] };
  slack?: { posted?: boolean } | null;
};

/** The first signal, in the team's order, that this row shows; null when none does. */
export function readySignal(
  mr: ReadyRow,
  cfg: ReadyConfig
): ReadySignal | null {
  const wanted = new Set(cfg.labels.map(l => l.toLowerCase()));
  for (const signal of cfg.signals) {
    if (
      signal === 'label' &&
      (mr.labels ?? []).some(l => wanted.has(l.toLowerCase()))
    )
      return signal;
    if (signal === 'slackPost' && mr.slack?.posted) return signal;
    if (signal === 'reviewers' && (mr.reviews?.reviewers?.length ?? 0) > 0)
      return signal;
    if (signal === 'notDraft' && mr.isDraft === false) return signal;
  }
  return null;
}
