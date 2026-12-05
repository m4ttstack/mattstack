import { describe, expect, test } from 'bun:test';

import { builtinRowCode } from '../code/builtin.ts';
import type { BoardMR } from '../data.ts';

// The built-in turn functions, one side at a time.
const ctxFor = (me: string | null) => ({
  me,
  now: '2026-11-22T12:00:00Z',
  roster: [],
});
const authorTurn = (m: BoardMR) =>
  builtinRowCode(m as never, ctxFor(null)).authorTurn;
const reviewerTurn = (m: BoardMR, self: string) =>
  builtinRowCode(m as never, ctxFor(self)).reviewerTurn;

type Over = Record<string, unknown>;
const NO_BLOCKERS = {
  any: false,
  isDraft: false,
  hasConflicts: false,
  needsRebase: false,
  pipelineFailing: false,
  pipelineRunning: false,
  awaitingApprovals: false,
  hasUnresolvedDiscussions: false,
  hasMergeError: false,
  mergeError: null,
};
function mr(over: Over = {}): BoardMR {
  return {
    iid: 7,
    title: 'ACME-12 Tidy the widget',
    webUrl: 'https://gitlab.example.com/acme/webapp/-/merge_requests/7',
    author: { username: 'pat', name: 'Pat' },
    reviews: { isApproved: false, required: 1, given: 0, reviewers: [] },
    blockers: { ...NO_BLOCKERS },
    threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
    myThreads: { awaiting: 0, replied: 0, resolved: 0 },
    ...over,
  } as unknown as BoardMR;
}
const blocked = (b: Over) =>
  mr({ blockers: { ...NO_BLOCKERS, any: true, ...b } });

describe('authorTurn', () => {
  test("a merge in flight is nobody's turn", () => {
    const m = mr({
      mergeButton: { visible: true, disabled: false, loading: true },
      reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
      blockers: { ...NO_BLOCKERS, hasConflicts: true },
    });
    expect(authorTurn(m)).toBeNull();
  });
  test('each signal fires on its own', () => {
    expect(
      authorTurn(
        mr({ threadSummary: { awaiting: 1, replied: 0, resolved: 0 } })
      )
    ).toBe('threads');
    expect(authorTurn(blocked({ hasConflicts: true }))).toBe('conflicts');
    expect(authorTurn(blocked({ needsRebase: true }))).toBe('rebase');
    expect(authorTurn(blocked({ pipelineFailing: true }))).toBe('ciFailing');
    expect(
      authorTurn(
        mr({
          reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
        })
      )
    ).toBe('readyToMerge');
  });
  test('changes requested by a reviewer', () => {
    const m = mr({
      reviews: {
        isApproved: false,
        required: 1,
        given: 0,
        reviewers: [
          { username: 'sam', name: 'Sam', reviewState: 'REQUESTED_CHANGES' },
        ],
      },
    });
    expect(authorTurn(m)).toBe('changesRequested');
  });
  test('awaiting threads outrank changes requested', () => {
    const m = mr({
      threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
      reviews: {
        isApproved: false,
        required: 1,
        given: 0,
        reviewers: [
          { username: 'sam', name: 'Sam', reviewState: 'REQUESTED_CHANGES' },
        ],
      },
    });
    expect(authorTurn(m)).toBe('threads');
  });
  test("a running pipeline and an untouched MR are nobody's turn", () => {
    expect(authorTurn(blocked({ pipelineRunning: true }))).toBeNull();
    expect(authorTurn(mr())).toBeNull();
  });
  test('approved but still blocked is not ready to merge', () => {
    const m = mr({
      reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
      blockers: { ...NO_BLOCKERS, any: true, pipelineRunning: true },
    });
    expect(authorTurn(m)).toBeNull();
  });
});

describe('reviewerTurn', () => {
  const asReviewer = (reviewState: string, over: Over = {}) =>
    mr({
      reviews: {
        isApproved: false,
        required: 1,
        given: 0,
        reviewers: [{ username: 'me', name: 'Me', reviewState }],
      },
      ...over,
    });
  test('assigned and not finished', () => {
    expect(reviewerTurn(asReviewer('UNREVIEWED'), 'me')).toBe('assigned');
    expect(reviewerTurn(asReviewer('REVIEW_STARTED'), 'me')).toBe('assigned');
  });
  test('approval reset by a push', () => {
    expect(reviewerTurn(asReviewer('UNAPPROVED'), 'me')).toBe('approvalReset');
  });
  test('already approved is never my turn', () => {
    expect(
      reviewerTurn(
        asReviewer('APPROVED', {
          myThreads: { awaiting: 0, replied: 2, resolved: 0 },
        }),
        'me'
      )
    ).toBeNull();
  });
  test("my thread still awaiting the author is the author's turn", () => {
    expect(
      reviewerTurn(
        asReviewer('REVIEWED', {
          myThreads: { awaiting: 1, replied: 1, resolved: 0 },
        }),
        'me'
      )
    ).toBeNull();
  });
  test('assigned: replied or resolved threads mean re-review', () => {
    expect(
      reviewerTurn(
        asReviewer('REVIEWED', {
          myThreads: { awaiting: 0, replied: 0, resolved: 2 },
        }),
        'me'
      )
    ).toBe('repliedThreads');
  });
  test('unassigned: an answered thread is my turn', () => {
    expect(
      reviewerTurn(
        mr({ myThreads: { awaiting: 0, replied: 1, resolved: 3 } }),
        'me'
      )
    ).toBe('repliedThreads');
  });
  test('unassigned: only resolved threads are not my turn', () => {
    expect(
      reviewerTurn(
        mr({ myThreads: { awaiting: 0, replied: 0, resolved: 3 } }),
        'me'
      )
    ).toBeNull();
  });
  test("unassigned: my thread still awaiting the author is the author's turn", () => {
    expect(
      reviewerTurn(
        mr({ myThreads: { awaiting: 1, replied: 2, resolved: 0 } }),
        'me'
      )
    ).toBeNull();
  });
});
