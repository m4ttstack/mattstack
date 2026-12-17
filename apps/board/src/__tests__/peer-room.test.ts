import { describe, expect, test } from 'bun:test';

import type { MergeRequestReviewState } from '@mattstack/glance';
import type { BoardMR, Snapshot } from '../data.ts';
import type { NudgeState } from '../peer/nudges.ts';
import {
  roomBinding,
  roomFields,
  type RoomLevel,
} from '../peer/room-status.ts';
import {
  levelForReviews,
  openStatuses,
  ownStatus,
  reviewsOnPlate,
  roomRecipients,
} from '../peer/room.ts';
import type { CachedReader, SealedReader } from '../peer/sealed.ts';
import type { ReviewState, ReviewStatus } from '../review-state.ts';

const NOW = 1_800_000_000_000;
const url = (n: number) =>
  `https://git.example.com/acme/app/-/merge_requests/${n}`;

function mr(
  n: number,
  over: {
    author?: string;
    isDraft?: boolean;
    reviewers?: [string, MergeRequestReviewState | null][];
    approvedBy?: string[];
  } = {}
): BoardMR {
  return {
    iid: n,
    webUrl: url(n),
    isDraft: over.isDraft ?? false,
    author: { username: over.author ?? 'grace' },
    reviews: {
      reviewers: (over.reviewers ?? []).map(([username, reviewState]) => ({
        username,
        reviewState,
      })),
      approvedBy: (over.approvedBy ?? []).map(username => ({ username })),
    },
  } as unknown as BoardMR;
}
const review = (
  n: number,
  status: ReviewStatus
): Pick<ReviewState, 'mrUrl' | 'status'> => ({
  mrUrl: url(n),
  status,
});
const ask = (
  n: number,
  over: Partial<NudgeState> = {}
): Pick<NudgeState, 'mrUrl' | 'kind' | 'handled'> => ({
  mrUrl: url(n),
  kind: 'review',
  ...over,
});
const plate = (
  mrs: BoardMR[],
  reviews: Pick<ReviewState, 'mrUrl' | 'status'>[] = [],
  asks: Pick<NudgeState, 'mrUrl' | 'kind' | 'handled'>[] = [],
  self = 'ada'
) => reviewsOnPlate({ self, mrs, reviews, asks });

describe('reviewsOnPlate', () => {
  const assigned = { reviewers: [['ada', 'UNREVIEWED']] } as const;
  const mine = (state: MergeRequestReviewState | null) =>
    mr(1, { reviewers: [['ada', state]] });

  test('each source counts on its own', () => {
    expect(plate([mr(1)], [review(1, 'queued')])).toBe(1);
    expect(plate([mr(1)], [review(1, 'reviewing')])).toBe(1);
    expect(plate([mr(1)], [], [ask(1)])).toBe(1);
    expect(plate([mr(1)], [], [ask(1, { kind: 're-review' })])).toBe(1);
    expect(plate([mr(1)], [], [ask(1, { kind: undefined })])).toBe(1);
    expect(plate([mine('UNREVIEWED')])).toBe(1);
    expect(plate([mine('REVIEW_STARTED')])).toBe(1);
    expect(plate([mine(null)])).toBe(1);
  });

  test('one MR counts once, and two count twice', () => {
    const all = mine('UNREVIEWED');
    expect(
      plate(
        [all],
        [review(1, 'reviewing')],
        [ask(1), ask(1, { kind: 're-review' })]
      )
    ).toBe(1);
    expect(plate([all, mr(2)], [review(2, 'queued')])).toBe(2);
  });

  test('finished, failed and held reviews are off the plate', () => {
    for (const status of ['done', 'error', 'held'] as const)
      expect(plate([mr(1)], [review(1, status)])).toBe(0);
  });

  test('an ask that is answered, or asks for something else, is not a review to do', () => {
    expect(
      plate(
        [mr(1)],
        [],
        [
          ask(1, {
            handled: { at: 1, result: 'launched' },
          }),
        ]
      )
    ).toBe(0);
    expect(plate([mr(1)], [], [ask(1, { kind: 'respond' })])).toBe(0);
  });

  test('someone who has reviewed is waiting on the author', () => {
    for (const state of ['APPROVED', 'REVIEWED', 'REQUESTED_CHANGES'] as const)
      expect(plate([mine(state)])).toBe(0);
    expect(
      plate([mr(1, { reviewers: [['ada', null]], approvedBy: ['Ada'] })])
    ).toBe(0);
  });

  test('a draft, an MR of their own and an MR gone from the board do not count', () => {
    const asks = [ask(1)];
    const running = [review(1, 'reviewing')];
    expect(
      plate([mr(1, { ...assigned, isDraft: true } as never)], running, asks)
    ).toBe(0);
    expect(
      plate([mr(1, { ...assigned, author: 'Ada' } as never)], running, asks)
    ).toBe(0);
    expect(plate([], running, asks)).toBe(0);
  });

  test('names match whatever their case', () => {
    expect(plate([mr(1, { reviewers: [['Ada', 'UNREVIEWED']] })])).toBe(1);
    expect(plate([mine('UNREVIEWED')], [], [], 'Ada')).toBe(1);
  });
});

describe('ownStatus', () => {
  const snapshot = (over: Partial<Snapshot> = {}) =>
    ({
      mrs: [],
      fetchedAt: NOW,
      fetchError: null,
      dataSyncedAt: NOW,
      scopeUncovered: [],
      scopeUncoveredSections: [],
      ...over,
    }) as unknown as Snapshot;
  const status = (over: Partial<Parameters<typeof ownStatus>[0]> = {}) =>
    ownStatus({
      self: 'ada',
      snapshot: snapshot(),
      now: NOW,
      count: () => 0,
      usage: async () => null,
      ...over,
    });

  test('levels by how many are waiting', () => {
    const cases: [number, RoomLevel][] = [
      [0, 4],
      [1, 3],
      [2, 3],
      [3, 2],
      [4, 2],
      [5, 1],
      [12, 1],
    ];
    for (const [count, level] of cases)
      expect([count, levelForReviews(count)]).toEqual([count, level]);
  });

  test('a board that does not know says nothing, never "wide open"', async () => {
    const usage = async () => 2 as const;
    expect(await status({ self: null, usage })).toBeNull();
    expect(await status({ snapshot: null, usage })).toBeNull();
    for (const over of [
      { fetchError: 'down' },
      { scopeUncovered: ['grace'] },
      { scopeUncoveredSections: ['@acme/web'] },
      { fetchedAt: NOW - 24 * 3_600_000 - 1 },
    ])
      expect(await status({ snapshot: snapshot(over), usage })).toBeNull();
    expect(await status()).toEqual({ reviews: 4 });
  });

  test('a board whose MRs were never synced, or not for a day, says nothing', async () => {
    const DAY = 24 * 3_600_000;
    for (const dataSyncedAt of [null, 0, NOW - DAY - 1])
      expect(
        await status({
          snapshot: snapshot({ dataSyncedAt }),
          usage: async () => 2,
        })
      ).toBeNull();
    expect(
      await status({ snapshot: snapshot({ dataSyncedAt: NOW - DAY }) })
    ).toEqual({ reviews: 4 });
  });

  test('the count sees the MRs on the board', async () => {
    const mrs = [mr(1), mr(2), mr(3)];
    expect(
      await status({ snapshot: snapshot({ mrs }), count: all => all.length })
    ).toEqual({ reviews: 2 });
  });

  test('usage joins when it is shared and known, and is left out otherwise', async () => {
    expect(await status({ usage: async () => 2 })).toEqual({
      reviews: 4,
      usage: 2,
    });
    expect(await status()).toEqual({ reviews: 4 });
  });

  test('usage it cannot tell yet says nothing, rather than a rosier status without it', async () => {
    expect(await status({ usage: async () => 'unknown' })).toBeNull();
    expect(
      await status({
        usage: async () => {
          throw new Error('down');
        },
      })
    ).toBeNull();
  });

  test('usage no longer shared is taken back even while the reviews are unknown', async () => {
    const failing = snapshot({ fetchError: 'down' });
    expect(await status({ snapshot: failing })).toBe('usage off');
    expect(await status({ snapshot: null })).toBe('usage off');
    expect(
      await status({ snapshot: failing, usage: async () => 2 })
    ).toBeNull();
    expect(
      await status({ snapshot: failing, usage: async () => 'unknown' })
    ).toBeNull();
  });
});

describe('roomRecipients', () => {
  test('only org members whose boards are enrolled, once each, never this board', () => {
    expect(
      roomRecipients({
        orgMembers: ['Ada', 'Grace', 'grace', 'linus', '*', ''],
        self: 'ada',
        enrolled: ['ada', 'grace', 'Kim'],
      })
    ).toEqual(['grace']);
  });
});

describe('openStatuses', () => {
  test("opens each under its sender's name, so one person's cannot pass as another's", () => {
    const boxes: Record<
      string,
      { from: string; read: ReturnType<SealedReader['read']> }
    > = {
      a: {
        from: 'ada',
        read: {
          state: 'open',
          fields: roomFields({ reviews: 2, usage: 1 }, NOW),
        },
      },
      g: {
        from: 'grace',
        read: { state: 'open', fields: roomFields({ reviews: 3 }, NOW) },
      },
      p: { from: 'linus', read: { state: 'pending' } },
      old: {
        from: 'kim',
        read: { state: 'open', fields: roomFields({ reviews: 3 }, 1) },
      },
    };
    const read: SealedReader['read'] = (sealed, binding) => {
      const box = boxes[sealed]!;
      return JSON.stringify(binding) === JSON.stringify(roomBinding(box.from))
        ? box.read
        : { state: 'unreadable' };
    };
    const reader: CachedReader = { read, peek: read };
    expect(
      openStatuses(
        {
          ada: { sealed: 'a' },
          grace: { sealed: 'g' },
          linus: { sealed: 'p' },
          kim: { sealed: 'old' },
        },
        reader,
        null,
        NOW
      )
    ).toEqual({ ada: { reviews: 2, usage: 1 }, grace: { reviews: 3 } });
    expect(openStatuses({ grace: { sealed: 'a' } }, reader, null, NOW)).toEqual(
      {}
    );
  });

  test('a new status still opening shows the one before; one that will not open shows nothing', () => {
    const open = (reviews: 3 | 2, at: number) =>
      ({ state: 'open', fields: roomFields({ reviews }, at) }) as const;
    const reads: Record<string, ReturnType<SealedReader['read']>> = {
      opened: open(3, NOW),
      expired: open(3, 1),
      opening: { state: 'pending' },
      broken: { state: 'unreadable' },
      fresh: open(2, NOW),
    };
    const asked: string[] = [];
    const reader: CachedReader = {
      read: sealed => (asked.push(sealed), reads[sealed]!),
      peek: sealed => reads[sealed]!,
    };
    const show = (sealed: string, before: string) =>
      openStatuses({ grace: { sealed, before } }, reader, null, NOW);
    expect(show('opening', 'opened')).toEqual({ grace: { reviews: 3 } });
    expect(show('opening', 'opening')).toEqual({});
    expect(show('opening', 'expired')).toEqual({});
    expect(show('broken', 'opened')).toEqual({});
    expect(show('fresh', 'opened')).toEqual({ grace: { reviews: 2 } });
    expect(asked).toEqual(['opening', 'opening', 'opening', 'broken', 'fresh']);
  });

  test("this board's own status, sealed to everyone else, is never opened", () => {
    const asked: string[] = [];
    const read: SealedReader['read'] = sealed => {
      asked.push(sealed);
      return { state: 'pending' };
    };
    openStatuses(
      { ada: { sealed: 'mine' }, grace: { sealed: 'g' } },
      { read, peek: read },
      'Ada',
      NOW
    );
    expect(asked).toEqual(['g']);
  });
});
