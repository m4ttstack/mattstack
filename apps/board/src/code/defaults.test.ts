import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import authorTurn from './defaults/authorTurn.ts';
import ready from './defaults/ready.ts';
import readyActions from './defaults/readyActions.ts';
import reviewerTurn from './defaults/reviewerTurn.ts';
import { FIXTURE_ROSTER, FIXTURE_ROWS } from './fixtures.ts';
import { legacyRowCode } from './legacy.ts';
import { toCodeMR, type ServedRow } from './to-code-mr.ts';
import type { RowCode } from './types.ts';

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

const NOTHING_SET = {
  ready: undefined,
  readyActions: undefined,
  turn: undefined,
};

function fromDefaults(row: ServedRow, ctx: CodeCtx): RowCode {
  const mr = toCodeMR(row);
  return {
    ready: ready(mr, ctx),
    plan: readyActions(mr, ctx),
    authorTurn: authorTurn(mr, ctx),
    reviewerTurn: reviewerTurn(mr, ctx),
  };
}

describe('the defaults reproduce the legacy computation with nothing set', () => {
  test('the rows cover the board fixtures too', () => {
    expect(ROWS.length).toBeGreaterThan(FIXTURE_ROWS.length + 10);
  });

  const reviewersSeen = new Set(
    ROWS.flatMap(row => row.reviews.reviewers.map(r => r.username))
  );
  const seats: (string | null)[] = [null, ...FIXTURE_ROSTER, ...reviewersSeen];
  for (const me of new Set(seats)) {
    test(`row for row, with ctx.me ${me === null ? 'null' : me}`, () => {
      const ctx: CodeCtx = {
        me,
        now: '2026-11-22T12:00:00Z',
        roster: FIXTURE_ROSTER,
      };
      for (const row of ROWS)
        expect({ url: row.webUrl, ...fromDefaults(row, ctx) }).toEqual({
          url: row.webUrl,
          ...legacyRowCode(row, ctx, NOTHING_SET),
        });
    });
  }

  test('each turn reason and the ready reason appear somewhere in the rows', () => {
    const ctx: CodeCtx = {
      me: 'kim',
      now: '2026-11-22T12:00:00Z',
      roster: FIXTURE_ROSTER,
    };
    const results = ROWS.map(row => fromDefaults(row, ctx));
    const author = new Set(results.map(r => r.authorTurn));
    const reviewer = new Set(results.map(r => r.reviewerTurn));
    for (const reason of [
      'threads',
      'changesRequested',
      'conflicts',
      'rebase',
      'ciFailing',
      'readyToMerge',
      null,
    ])
      expect(author.has(reason as AuthorReason | null)).toBe(true);
    for (const reason of ['assigned', 'approvalReset', 'repliedThreads', null])
      expect(reviewer.has(reason as ReviewerReason | null)).toBe(true);
    expect(results.some(r => r.ready === 'posted in Slack')).toBe(true);
    expect(results.some(r => r.ready === null)).toBe(true);
  });
});

describe('legacyRowCode with team values', () => {
  const ctx: CodeCtx = {
    me: 'kim',
    now: '2026-11-22T12:00:00Z',
    roster: FIXTURE_ROSTER,
  };
  const labelled = FIXTURE_ROWS[FIXTURE_ROWS.length - 1]!;

  test('a label rule names the matched labels, capped at 80 characters', () => {
    const code = legacyRowCode(labelled, ctx, {
      ready: { rule: { or: ['label', 'slackPost'] } },
      readyActions: [
        {
          kind: 'label',
          names: [
            'ready-for-a-very-careful-review-by-the-platform-group',
            'needs-a-second-pair-of-eyes-from-the-design-system-team',
          ],
        },
      ],
      turn: undefined,
    });
    expect(code.ready?.length).toBe(80);
    expect(code.ready?.endsWith('...')).toBe(true);
    expect(
      code.ready?.startsWith(
        'ready-for-a-very-careful-review-by-the-platform-group'
      )
    ).toBe(true);
    expect(code.plan).toEqual([
      {
        kind: 'label',
        names: [
          'ready-for-a-very-careful-review-by-the-platform-group',
          'needs-a-second-pair-of-eyes-from-the-design-system-team',
        ],
      },
    ]);
  });

  test('a turn config with every signal off reads no turns', () => {
    for (const row of FIXTURE_ROWS) {
      const code = legacyRowCode(row, ctx, {
        ready: undefined,
        readyActions: undefined,
        turn: { author: [], reviewer: [] },
      });
      expect(code.authorTurn).toBeNull();
      expect(code.reviewerTurn).toBeNull();
    }
  });
});
