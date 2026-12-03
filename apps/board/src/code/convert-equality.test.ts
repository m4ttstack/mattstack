/// <reference path="./api.d.ts" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, test } from 'bun:test';

import { checkCode, compileCode } from '@mattstack/code-settings/check';
import {
  compileGenerated,
  CONVERSIONS,
} from '@mattstack/code-settings/convert';
import { loadSandbox, type Sandbox } from '@mattstack/code-settings/sandbox';
import { API_TEXT } from './api-text.generated.ts';
import { DEFAULT_SOURCES } from './defaults-text.generated.ts';
import { FIXTURE_ROSTER, FIXTURE_ROWS } from './fixtures.ts';
import { legacyRowCode, type LegacyRaw } from './legacy.ts';
import { read, runCandidate } from './runner.ts';
import { toCodeMR, type ServedRow } from './to-code-mr.ts';
import { CODE_KEYS, type CodeKey } from './types.ts';

const boardFixture = (dir: string): ServedRow[] =>
  (
    JSON.parse(
      readFileSync(
        join(import.meta.dir, '..', '..', 'tests', dir, 'data.json'),
        'utf8'
      )
    ) as { mrs?: ServedRow[] }
  ).mrs ?? [];

const ROWS: ServedRow[] = [
  ...FIXTURE_ROWS,
  ...boardFixture('fixture'),
  ...boardFixture('fixture-github'),
];

const LONG_LABELS = [
  'ready',
  'needs-a-second-pair-of-eyes-from-the-design-system-team',
  'READY-FOR-A-VERY-CAREFUL-REVIEW-BY-THE-PLATFORM-GROUP',
];

/** Invented team values, one per shape the old readers branch on. */
const VALUES: Record<string, LegacyRaw> = {
  'the default': { ready: undefined, readyActions: undefined, turn: undefined },
  'a label-only rule': {
    ready: { signals: ['label'] },
    readyActions: [
      { kind: 'clearDraft' },
      { kind: 'label', names: LONG_LABELS },
    ],
    turn: undefined,
  },
  'notDraft and (label or slackPost)': {
    ready: { rule: { and: ['notDraft', { or: ['label', 'slackPost'] }] } },
    readyActions: [{ kind: 'label', names: ['Ready'] }, { kind: 'slack' }],
    turn: undefined,
  },
  'reviewers or (notDraft and label)': {
    ready: { rule: { or: ['reviewers', { and: ['notDraft', 'label'] }] } },
    readyActions: [{ kind: 'label', names: ['ready'] }],
    turn: undefined,
  },
  'every signal listed': {
    ready: { signals: ['reviewers', 'notDraft', 'label', 'slackPost'] },
    readyActions: [{ kind: 'label', names: ['ready'] }],
    turn: undefined,
  },
  'a rule that names reviewers alone': {
    ready: { rule: 'reviewers' },
    readyActions: [
      { kind: 'reviewers', usernames: ['kim'] },
      { kind: 'githubTeam', slug: 'core' },
      { kind: 'notifyPeers' },
    ],
    turn: undefined,
  },
  'a label rule with clearDraft and slack': {
    ready: { signals: ['label'] },
    readyActions: [
      { kind: 'clearDraft' },
      { kind: 'label', names: ['Ready'] },
      { kind: 'slack' },
    ],
    turn: undefined,
  },
  'the default ready rule with clearDraft and slack': {
    ready: undefined,
    readyActions: [{ kind: 'clearDraft' }, { kind: 'slack' }],
    turn: undefined,
  },
  'an empty signals list with actions': {
    ready: { signals: [] },
    readyActions: [{ kind: 'slack' }],
    turn: undefined,
  },
  'an empty signals list': {
    ready: { signals: [] },
    readyActions: undefined,
    turn: undefined,
  },
  'a turn config with only threads and ciFailing': {
    ready: undefined,
    readyActions: undefined,
    turn: { author: ['threads', 'ciFailing'] },
  },
  'an empty reviewer list': {
    ready: undefined,
    readyActions: undefined,
    turn: { reviewer: [] },
  },
  'no author reasons and only assigned': {
    ready: undefined,
    readyActions: undefined,
    turn: { author: [], reviewer: ['assigned'] },
  },
  'only replied threads': {
    ready: undefined,
    readyActions: undefined,
    turn: { reviewer: ['repliedThreads'] },
  },
  'only an approval reset, and four author reasons': {
    ready: undefined,
    readyActions: undefined,
    turn: {
      author: ['rebase', 'readyToMerge', 'changesRequested', 'conflicts'],
      reviewer: ['approvalReset'],
    },
  },
};

const generated = (key: CodeKey, raw: LegacyRaw): string | null =>
  CONVERSIONS.find(c => c.key === key)!.generate(raw);

const KEYS = Object.keys(CODE_KEYS) as CodeKey[];
const reviewersSeen = ROWS.flatMap(row =>
  row.reviews.reviewers.map(r => r.username)
);
const SEATS = [
  ...new Set<string | null>([null, ...FIXTURE_ROSTER, ...reviewersSeen]),
];

let sandbox: Sandbox;
beforeAll(async () => {
  sandbox = await loadSandbox();
});

describe('generated code matches the old settings row for row', () => {
  test('the default value generates nothing for any key', () => {
    for (const key of KEYS)
      expect(generated(key, VALUES['the default']!)).toBeNull();
  });

  for (const [name, raw] of Object.entries(VALUES)) {
    for (const key of KEYS) {
      test(`${name}: ${key}`, () => {
        // A key that generates nothing keeps the built-in function.
        const converted = generated(key, raw);
        const source = converted ?? DEFAULT_SOURCES[key]!;
        // The module convert writes, or the console's compile of a default.
        let js: string;
        if (converted !== null) js = compileGenerated(converted);
        else {
          const compiled = compileCode(source);
          if (!compiled.ok)
            throw new Error(JSON.stringify(compiled.diagnostics));
          js = compiled.js;
        }
        expect(
          checkCode(source, API_TEXT, {
            params: ['CodeMR', 'CodeCtx'],
            returns: CODE_KEYS[key].returns,
          })
        ).toEqual([]);
        const mrs = ROWS.map(row => ({
          url: row.webUrl ?? '',
          mr: toCodeMR(row),
        }));
        for (const me of SEATS) {
          const ctx: CodeCtx = {
            me,
            now: '2026-11-22T12:00:00Z',
            roster: FIXTURE_ROSTER,
          };
          const ran = runCandidate(key, sandbox, js, mrs, ctx);
          if (!ran.ok) throw new Error(ran.warning.message);
          const want = ROWS.map(row => read(key, legacyRowCode(row, ctx, raw)));
          expect({ me, values: ran.values }).toEqual({ me, values: want });
        }
      });
    }
  }

  test('every value with actions converts ready to a file', () => {
    for (const [name, raw] of Object.entries(VALUES))
      if (Array.isArray(raw.readyActions) && raw.readyActions.length > 0)
        expect({
          name,
          file: generated('board.code.ready', raw) !== null,
        }).toEqual({ name, file: true });
  });

  test('the values cover a ready reason long enough to be cut', () => {
    const raw = VALUES['a label-only rule']!;
    const cut = ROWS.map(
      row =>
        legacyRowCode(row, { me: null, now: '', roster: [] }, raw).ready ?? ''
    ).filter(reason => reason.endsWith('...'));
    expect(cut.length).toBeGreaterThan(0);
  });
});
