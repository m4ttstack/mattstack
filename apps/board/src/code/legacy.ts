/// <reference path="./api.d.ts" />
// Today's ready and turn computation from the old settings (board.ready,
// board.readyActions, board.turn), used for a key until the team has
// converted it to team code.
import { hasChangesRequested, type BoardMR } from '../data.ts';
import {
  DEFAULT_READY,
  READY_SIGNALS,
  type ReadyAction,
  type ReadyConfig,
  type ReadyRow,
  type ReadyRule,
  type ReadySignal,
} from '../ready.ts';
import {
  AUTHOR_SIGNALS,
  REVIEWER_SIGNALS,
  type AuthorSignal,
  type ReviewerSignal,
  type TurnConfig,
} from '../turn.ts';
import type { ServedRow } from './to-code-mr.ts';
import { capReadyReason, type RowCode } from './types.ts';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmptyStrings = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every(s => typeof s === 'string' && s.length > 0);

export function toAction(raw: unknown): ReadyAction | null {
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

/** Whether the old rule can ever match on this board: a label signal needs
    label names (from the team's label actions), a Slack post needs Slack. */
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

function pick<T extends string>(v: unknown, all: readonly T[]): T[] {
  if (!Array.isArray(v)) return [...all];
  if (v.length === 0) return [];
  const known = all.filter(s => v.includes(s));
  return known.length > 0 ? known : [...all];
}

/** board.turn as stored. A list that is absent, not an array, or non-empty
    with no known signal name falls open to every signal, so a bad team write
    can never empty the board; only an explicit `[]` means none. */
export function resolveTurnConfig(raw: unknown): TurnConfig {
  const r =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    author: pick(r.author, AUTHOR_SIGNALS),
    reviewer: pick(r.reviewer, REVIEWER_SIGNALS),
  };
}

export function authorTurn(mr: BoardMR, cfg: TurnConfig): AuthorSignal | null {
  if (mr.mergeButton?.loading) return null;
  const on = (s: AuthorSignal) => cfg.author.includes(s);
  const b = mr.blockers;
  if (on('threads') && (mr.threadSummary?.awaiting ?? 0) > 0) return 'threads';
  if (on('changesRequested') && hasChangesRequested(mr))
    return 'changesRequested';
  if (on('conflicts') && b.hasConflicts) return 'conflicts';
  if (on('rebase') && b.needsRebase) return 'rebase';
  if (on('ciFailing') && b.pipelineFailing) return 'ciFailing';
  if (on('readyToMerge') && mr.reviews.isApproved && !b.any)
    return 'readyToMerge';
  return null;
}

/** A reset approval outranks my own awaiting thread: GitLab dropped the
    approval, so the reviewer owes a look regardless. An unassigned reviewer
    is only on the hook once the author has answered (replied), not for
    threads that were simply resolved. */
export function reviewerTurn(
  mr: BoardMR,
  self: string,
  cfg: TurnConfig
): ReviewerSignal | null {
  const on = (s: ReviewerSignal) => cfg.reviewer.includes(s);
  const me = mr.reviews.reviewers.find(r => r.username === self);
  const state = me?.reviewState;
  if (state === 'APPROVED') return null;
  if (state === 'UNAPPROVED' && on('approvalReset')) return 'approvalReset';
  const mine = mr.myThreads;
  if (mine && mine.awaiting > 0) return null;
  const answered = me
    ? (mine?.replied ?? 0) + (mine?.resolved ?? 0) > 0
    : (mine?.replied ?? 0) > 0;
  if (on('repliedThreads') && answered) return 'repliedThreads';
  if (on('assigned') && (state === 'UNREVIEWED' || state === 'REVIEW_STARTED'))
    return 'assigned';
  return null;
}

const SIGNAL_WORDS: Record<ReadySignal, string> = {
  label: 'label',
  slackPost: 'posted in Slack',
  reviewers: 'reviewers assigned',
  notDraft: 'out of draft',
};

/** Every ready signal this row shows, in the team's order, each worded for
    the marker's tooltip; a label signal names the labels that matched. */
export function readyMatches(mr: ReadyRow, cfg: ReadyConfig): string[] {
  return cfg.signals
    .filter(s => readySignal(mr, { ...cfg, signals: [s], rule: s }) !== null)
    .map(s => {
      if (s !== 'label') return SIGNAL_WORDS[s];
      const wanted = new Set(cfg.labels.map(l => l.toLowerCase()));
      const names = (mr.labels ?? []).filter(l => wanted.has(l.toLowerCase()));
      return `${names.join(', ')} label`;
    });
}

/** The old settings' raw values, as the stores hold them. */
export type LegacyRaw = {
  ready: unknown;
  readyActions: unknown;
  turn: unknown;
};

/** One row's four results from the old settings. With no reviewer seat
    there is no reviewer turn. */
export function legacyRowCode(
  row: ServedRow,
  ctx: CodeCtx,
  raw: LegacyRaw
): RowCode {
  const ready = resolveReadyConfig(raw.ready, raw.readyActions);
  const turn = resolveTurnConfig(raw.turn);
  return {
    ready:
      readySignal(row, ready) === null
        ? null
        : capReadyReason(readyMatches(row, ready).join(', ')),
    plan: structuredClone(ready.actions),
    authorTurn: authorTurn(row, turn),
    reviewerTurn: ctx.me === null ? null : reviewerTurn(row, ctx.me, turn),
  };
}
