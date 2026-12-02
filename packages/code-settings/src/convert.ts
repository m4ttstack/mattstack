// Turns a team's old board settings (board.ready, board.readyActions,
// board.turn) into team code that behaves the same way. The generators read
// the old values as the board does: an entry outside the accepted subset is
// dropped, and a value that leaves a list unusable falls back to the default.
// The board's equality test runs the generated code against the board's own
// reading of the same values.
import { createHash } from 'node:crypto';

const READY_SIGNALS = ['label', 'slackPost', 'reviewers', 'notDraft'] as const;
type ReadySignal = (typeof READY_SIGNALS)[number];
type ReadyRule = ReadySignal | { and: ReadyRule[] } | { or: ReadyRule[] };

const AUTHOR_SIGNALS = [
  'threads',
  'changesRequested',
  'conflicts',
  'rebase',
  'ciFailing',
  'readyToMerge',
] as const;
const REVIEWER_SIGNALS = [
  'assigned',
  'approvalReset',
  'repliedThreads',
] as const;

type ReadyAction =
  | { kind: 'clearDraft' }
  | { kind: 'label'; names: string[] }
  | { kind: 'slack' }
  | { kind: 'reviewers'; usernames: string[] }
  | { kind: 'githubTeam'; slug: string }
  | { kind: 'notifyPeers' };

/** The board refuses a rule nested deeper than this. */
const READY_RULE_DEPTH = 4;
const COMMAND = 'rt settings code convert';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmptyStrings = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every(s => typeof s === 'string' && s.length > 0);

const isSignal = (v: unknown): v is ReadySignal =>
  (READY_SIGNALS as readonly unknown[]).includes(v);

function toAction(raw: unknown): ReadyAction | null {
  if (!isRecord(raw)) return null;
  switch (raw.kind) {
    case 'clearDraft':
    case 'slack':
    case 'notifyPeers':
      return { kind: raw.kind };
    case 'label':
      // GitLab takes labels as one comma-separated string.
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

function toActions(raw: unknown): ReadyAction[] {
  return Array.isArray(raw)
    ? raw.map(toAction).filter((a): a is ReadyAction => a !== null)
    : [];
}

function toRule(raw: unknown, depth = READY_RULE_DEPTH): ReadyRule | null {
  if (isSignal(raw)) return raw;
  if (!isRecord(raw) || depth === 0) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1) return null;
  const op = keys[0]!;
  const parts = raw[op];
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

function readyRuleOf(raw: unknown): ReadyRule {
  const rawSignals = isRecord(raw) ? raw.signals : undefined;
  const listed = Array.isArray(rawSignals)
    ? rawSignals.filter(isSignal)
    : ['slackPost' as const];
  return toRule(isRecord(raw) ? raw.rule : undefined) ?? { or: listed };
}

/** An absent or non-list value is every signal; a list naming none it knows
    is every signal too; only an explicit [] is none. */
function pick<T extends string>(v: unknown, all: readonly T[]): T[] {
  if (!Array.isArray(v)) return [...all];
  if (v.length === 0) return [];
  const known = all.filter(s => v.includes(s));
  return known.length > 0 ? known : [...all];
}

const turnRecord = (raw: unknown): Record<string, unknown> =>
  isRecord(raw) ? raw : {};

const str = (s: string) => JSON.stringify(s);

/** A plain value as TypeScript source, with bare keys. */
function literal(value: unknown): string {
  if (typeof value === 'string') return str(value);
  if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`;
  if (isRecord(value))
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${k}: ${literal(v)}`)
      .join(', ')} }`;
  return JSON.stringify(value);
}

const SIGNAL_VAR: Record<ReadySignal, string> = {
  label: 'label',
  slackPost: 'posted',
  reviewers: 'reviewers',
  notDraft: 'notDraft',
};

function ruleExpression(rule: ReadyRule, top = true): string {
  if (typeof rule === 'string') return SIGNAL_VAR[rule];
  const [parts, op] = 'and' in rule ? [rule.and, ' && '] : [rule.or, ' || '];
  if (parts.length === 1) return ruleExpression(parts[0]!, top);
  const joined = parts.map(p => ruleExpression(p, false)).join(op);
  return top ? joined : `(${joined})`;
}

/** board.ready (with the label names from board.readyActions) as team code,
    or null when it behaves as the default: ready once posted in Slack. */
export function generateReady(raw: unknown, actions: unknown): string | null {
  const rule = readyRuleOf(raw);
  const signals = ruleSignals(rule);
  if (signals.length === 1 && signals[0] === 'slackPost') return null;
  const head = [
    `// Converted from board.ready by ${COMMAND}.`,
    '// Return a short reason to show on the Ready mark, or null when the MR is',
    '// not ready. The reason lists every signal the MR shows, in rule order.',
  ];
  if (signals.length === 0)
    return [
      ...head,
      '// The old rule named no signal, so no MR is ever ready.',
      'export default function (mr: CodeMR, ctx: CodeCtx): string | null {',
      '  return null;',
      '}',
      '',
    ].join('\n');
  const body: string[] = [];
  if (signals.includes('label')) {
    const wanted: string[] = [];
    for (const action of toActions(actions)) {
      if (action.kind !== 'label') continue;
      for (const name of action.names) {
        const lower = name.toLowerCase();
        if (!wanted.includes(lower)) wanted.push(lower);
      }
    }
    body.push(
      '  // Labels are matched without regard to case.',
      `  const wanted: string[] = ${literal(wanted)};`,
      '  const labels = mr.labels.filter(l => wanted.includes(l.toLowerCase()));',
      '  const label = labels.length > 0;'
    );
  }
  if (signals.includes('slackPost'))
    body.push('  const posted = mr.slack.posted;');
  if (signals.includes('reviewers'))
    body.push('  const reviewers = mr.reviewers.length > 0;');
  if (signals.includes('notDraft'))
    body.push('  const notDraft = mr.isDraft === false;');
  body.push(`  if (!(${ruleExpression(rule)})) return null;`);
  body.push('  const reasons: string[] = [];');
  for (const signal of signals) {
    const reason =
      signal === 'label'
        ? "`${labels.join(', ')} label`"
        : str(
            signal === 'slackPost'
              ? 'posted in Slack'
              : signal === 'reviewers'
                ? 'reviewers assigned'
                : 'out of draft'
          );
    body.push(`  if (${SIGNAL_VAR[signal]}) reasons.push(${reason});`);
  }
  body.push("  return reasons.join(', ');");
  return [
    ...head,
    'export default function (mr: CodeMR, ctx: CodeCtx): string | null {',
    ...body,
    '}',
    '',
  ].join('\n');
}

/** board.readyActions as team code, or null when it holds no action the
    board accepts (the default plan is empty). */
export function generateReadyActions(actions: unknown): string | null {
  const plan = toActions(actions);
  if (plan.length === 0) return null;
  return [
    `// Converted from board.readyActions by ${COMMAND}.`,
    '// The actions "Set to ready" carries out, in order.',
    'export default function (mr: CodeMR, ctx: CodeCtx): ReadyPlan {',
    '  return [',
    ...plan.map(action => `    ${literal(action)},`),
    '  ];',
    '}',
    '',
  ].join('\n');
}

const AUTHOR_LINES: Record<(typeof AUTHOR_SIGNALS)[number], string[]> = {
  threads: ["  if ((mr.threads?.awaiting ?? 0) > 0) return 'threads';"],
  changesRequested: [
    "  if (mr.reviewers.some(r => r.state === 'REQUESTED_CHANGES'))",
    "    return 'changesRequested';",
  ],
  conflicts: ["  if (mr.blockers.conflicts) return 'conflicts';"],
  rebase: ["  if (mr.blockers.needsRebase) return 'rebase';"],
  ciFailing: ["  if (mr.blockers.pipelineFailing) return 'ciFailing';"],
  readyToMerge: [
    "  if (mr.approved && !mr.blockers.any) return 'readyToMerge';",
  ],
};

/** board.turn's author list as team code, or null when it lists every
    reason (the default). */
export function generateAuthorTurn(raw: unknown): string | null {
  const on = pick(turnRecord(raw).author, AUTHOR_SIGNALS);
  if (on.length === AUTHOR_SIGNALS.length) return null;
  return [
    `// Converted from board.turn's author list by ${COMMAND}.`,
    '// Why the author moves next, or null. The first reason that holds wins.',
    'export default function (mr: CodeMR, ctx: CodeCtx): AuthorReason | null {',
    '  if (mr.merging) return null;',
    ...on.flatMap(signal => AUTHOR_LINES[signal]),
    '  return null;',
    '}',
    '',
  ].join('\n');
}

/** board.turn's reviewer list as team code, or null when it lists every
    reason (the default). */
export function generateReviewerTurn(raw: unknown): string | null {
  const on = pick(turnRecord(raw).reviewer, REVIEWER_SIGNALS);
  if (on.length === REVIEWER_SIGNALS.length) return null;
  const head = [
    `// Converted from board.turn's reviewer list by ${COMMAND}.`,
    "// Why this board's user, as a reviewer, moves next, or null.",
    'export default function (mr: CodeMR, ctx: CodeCtx): ReviewerReason | null {',
  ];
  if (on.length === 0)
    return [
      ...head,
      '  // The old setting listed no reviewer reason.',
      '  return null;',
      '}',
      '',
    ].join('\n');
  const body = [
    '  if (ctx.me === null) return null;',
    '  const me = mr.reviewers.find(r => r.username === ctx.me);',
    '  const state = me?.state;',
    "  if (state === 'APPROVED') return null;",
  ];
  if (on.includes('approvalReset'))
    body.push(
      '  // A reset approval outranks my own open thread: the reviewer owes a look.',
      "  if (state === 'UNAPPROVED') return 'approvalReset';"
    );
  if (on.includes('repliedThreads') || on.includes('assigned'))
    body.push(
      '  const mine = mr.myThreads;',
      '  if (mine && mine.awaiting > 0) return null;'
    );
  if (on.includes('repliedThreads'))
    body.push(
      '  // Someone not assigned is on the hook only once the author has replied.',
      '  const answered = me',
      '    ? (mine?.replied ?? 0) + (mine?.resolved ?? 0) > 0',
      '    : (mine?.replied ?? 0) > 0;',
      "  if (answered) return 'repliedThreads';"
    );
  if (on.includes('assigned'))
    body.push(
      "  if (state === 'UNREVIEWED' || state === 'REVIEW_STARTED') return 'assigned';"
    );
  return [...head, ...body, '  return null;', '}', ''].join('\n');
}

/** The old board settings as a team's store holds them. */
export type OldBoardSettings = {
  ready: unknown;
  readyActions: unknown;
  turn: unknown;
};

/** Each board code key, the old key it comes from, and its generator. */
export const CONVERSIONS: readonly {
  key:
    | 'board.code.ready'
    | 'board.code.readyActions'
    | 'board.code.authorTurn'
    | 'board.code.reviewerTurn';
  from: 'board.ready' | 'board.readyActions' | 'board.turn';
  generate: (old: OldBoardSettings) => string | null;
}[] = [
  {
    key: 'board.code.ready',
    from: 'board.ready',
    generate: old => generateReady(old.ready, old.readyActions),
  },
  {
    key: 'board.code.readyActions',
    from: 'board.readyActions',
    generate: old => generateReadyActions(old.readyActions),
  },
  {
    key: 'board.code.authorTurn',
    from: 'board.turn',
    generate: old => generateAuthorTurn(old.turn),
  },
  {
    key: 'board.code.reviewerTurn',
    from: 'board.turn',
    generate: old => generateReviewerTurn(old.turn),
  },
];

const DEFAULT_EXPORT = /^export default function /m;

/** A generated module as the sandbox runs it, with the header that ties it
    to its source. The generators write only one default function, so Bun's
    own transpiler strips the types; rt needs no TypeScript to convert. The
    transpiler drops comments and prints the export first, so its first
    match is the export even when a string in the body reads like one. */
export function compileGenerated(ts: string): string {
  const esm = new Bun.Transpiler({ loader: 'ts' }).transformSync(ts);
  if (!DEFAULT_EXPORT.test(esm))
    throw new Error(
      'A generated module has exactly one export default function.'
    );
  const hash = createHash('sha256').update(ts).digest('hex');
  return `// source-sha256: ${hash}\n"use strict";\n${esm.replace(DEFAULT_EXPORT, 'exports.default = function ')}`;
}
