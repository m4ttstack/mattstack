import { describe, expect, test } from 'bun:test';

import { NO_CODE } from '../../../code/types.ts';
import type { BoardMR } from '../../../data.ts';
import { turnSummary } from '../turn-summary.ts';

const base = {
  author: { username: 'pat' },
  reviews: { isApproved: false, required: 1, given: 0, reviewers: [] },
  blockers: { any: false },
  threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
};
type Turn = 'threads' | 'readyToMerge' | null;
const mr = (
  iid: number,
  authorTurn: Turn,
  over: Record<string, unknown> = {}
) =>
  ({
    ...base,
    iid,
    code: { ...NO_CODE, authorTurn },
    ...over,
  }) as unknown as BoardMR;

describe('turnSummary', () => {
  const rows = [
    mr(1, null),
    mr(2, 'threads'),
    mr(3, 'readyToMerge'),
    mr(4, null),
  ];
  test('every row lands in exactly one bucket', () => {
    const s = turnSummary(rows, m => m.iid === 4);
    expect(s).toEqual({
      needYou: 1,
      waitingOnAuthor: 1,
      readyToMerge: 1,
      needReviewer: 1,
    });
  });
  test('need you wins over an author signal', () => {
    const s = turnSummary(rows, m => m.iid === 2);
    expect(s.needYou).toBe(1);
    expect(s.waitingOnAuthor).toBe(0);
  });
  test("the row's code wins over its fields", () => {
    const awaiting = mr(5, null, {
      threadSummary: { awaiting: 3, replied: 0, resolved: 0 },
    });
    expect(turnSummary([awaiting], null).waitingOnAuthor).toBe(0);
    expect(turnSummary([mr(6, 'threads')], null).waitingOnAuthor).toBe(1);
  });
  test('a row from an older server with no code needs a reviewer', () => {
    const old = { ...base, iid: 7 } as unknown as BoardMR;
    expect(turnSummary([old], null).needReviewer).toBe(1);
  });
  test('a seatless board has no need-you bucket', () => {
    expect(turnSummary(rows, null).needYou).toBe(0);
  });
});
