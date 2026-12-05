/// <reference path="./api.d.ts" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { builtinRowCode } from './builtin.ts';
import { FIXTURE_ROSTER, FIXTURE_ROWS } from './fixtures.ts';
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

  test('each turn reason and the ready reason appear somewhere in the rows', () => {
    const results = ROWS.map(row => builtinRowCode(row, ctxFor('kim')));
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

  // The snapshot was taken from the board's no-settings results before the
  // plain ready and turn settings were removed: it pins them unchanged.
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
