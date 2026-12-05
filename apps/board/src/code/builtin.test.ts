import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { builtinRowCode } from './builtin.ts';
import { FIXTURE_ROSTER, FIXTURE_ROWS } from './fixtures.ts';
import { legacyRowCode } from './legacy.ts';
import type { ServedRow } from './to-code-mr.ts';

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

const reviewersSeen = new Set(
  ROWS.flatMap(row => row.reviews.reviewers.map(r => r.username))
);
const SEATS = [...new Set([null, ...FIXTURE_ROSTER, ...reviewersSeen])];
const ctxFor = (me: string | null): CodeCtx => ({
  me,
  now: '2026-11-22T12:00:00Z',
  roster: FIXTURE_ROSTER,
});

describe('the built-in functions', () => {
  test('the rows cover the board fixtures too', () => {
    expect(ROWS.length).toBeGreaterThan(FIXTURE_ROWS.length + 10);
  });

  test('match what the board computed with no settings, row for row', () => {
    for (const me of SEATS)
      for (const row of ROWS)
        expect({
          me,
          url: row.webUrl,
          ...builtinRowCode(row, ctxFor(me)),
        }).toEqual({
          me,
          url: row.webUrl,
          ...legacyRowCode(row, ctxFor(me), NOTHING_SET),
        });
  });

  test('keep their results on every fixture row and seat', () => {
    const results = SEATS.map(me => ({
      me,
      rows: ROWS.map(row => {
        const code = builtinRowCode(row, ctxFor(me));
        return `${row.webUrl} ready=${code.ready} plan=${JSON.stringify(code.plan)} author=${code.authorTurn} reviewer=${code.reviewerTurn}`;
      }),
    }));
    expect(results).toMatchSnapshot();
  });
});
