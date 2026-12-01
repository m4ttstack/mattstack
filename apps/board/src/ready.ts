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

const isSignal = (v: unknown): v is ReadySignal =>
  (READY_SIGNALS as readonly unknown[]).includes(v);

/** rt-client's board.ready schema refuses a rule nested deeper than this. */
const READY_RULE_DEPTH = 4;

/** Null for anything outside the subset, so a typo is never read as false. */
function toRule(raw: unknown, depth = READY_RULE_DEPTH): ReadyRule | null {
  if (isSignal(raw)) return raw;
  if (!isRecord(raw) || depth === 0) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1) return null;
  const op = keys[0];
  const parts = raw[op as string];
  if ((op !== 'and' && op !== 'or') || !Array.isArray(parts)) return null;
  if (parts.length === 0) return null;
  const rules = parts.map(p => toRule(p, depth - 1));
  if (rules.some(r => r === null)) return null;
  return op === 'and'
    ? { and: rules as ReadyRule[] }
    : { or: rules as ReadyRule[] };
}

function ruleSignals(rule: ReadyRule, out: ReadySignal[] = []): ReadySignal[] {
  if (typeof rule === 'string') {
    if (!out.includes(rule)) out.push(rule);
  } else {
    for (const part of 'and' in rule ? rule.and : rule.or)
      ruleSignals(part, out);
  }
  return out;
}

export const readyRule = (cfg: ReadyConfig): ReadyRule =>
  cfg.rule ?? { or: cfg.signals };

export function resolveReadyConfig(
  rawReady: unknown,
  rawActions: unknown
): ReadyConfig {
  const rawSignals = isRecord(rawReady) ? rawReady.signals : undefined;
  const listed = Array.isArray(rawSignals)
    ? rawSignals.filter(isSignal)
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
  const rule = toRule(isRecord(rawReady) ? rawReady.rule : undefined) ?? {
    or: listed,
  };
  return { signals: ruleSignals(rule), rule, labels, actions };
}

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

/** When the rule matches, the first signal in rule order that this row
    shows; null when the rule does not match. */
export function readySignal(
  mr: ReadyRow,
  cfg: ReadyConfig
): ReadySignal | null {
  const wanted = new Set(cfg.labels.map(l => l.toLowerCase()));
  const shows = (signal: ReadySignal): boolean => {
    switch (signal) {
      case 'label':
        return (mr.labels ?? []).some(l => wanted.has(l.toLowerCase()));
      case 'slackPost':
        return !!mr.slack?.posted;
      case 'reviewers':
        return (mr.reviews?.reviewers?.length ?? 0) > 0;
      case 'notDraft':
        return mr.isDraft === false;
    }
  };
  const match = (rule: ReadyRule): ReadySignal | null => {
    if (typeof rule === 'string') return shows(rule) ? rule : null;
    if ('or' in rule) {
      for (const part of rule.or) {
        const hit = match(part);
        if (hit) return hit;
      }
      return null;
    }
    let first: ReadySignal | null = null;
    for (const part of rule.and) {
      const hit = match(part);
      if (!hit) return null;
      first ??= hit;
    }
    return first;
  };
  return match(readyRule(cfg));
}
