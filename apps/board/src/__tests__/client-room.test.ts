import { expect, test } from 'bun:test';

import { roomOf } from '../client/board/room.ts';
import type { RoomLevel } from '../peer/room-status.ts';

const LEVELS: RoomLevel[] = [1, 2, 3, 4];

test('the worse of the two sets the level, and both are explained', () => {
  expect(roomOf({ reviews: 4, usage: 1 })).toEqual({
    level: 1,
    text: 'little room: no reviews waiting, low on Claude usage',
  });
  expect(roomOf({ reviews: 1, usage: 4 })).toEqual({
    level: 1,
    text: 'little room: busy with reviews, plenty of Claude usage left',
  });
  expect(roomOf({ reviews: 3, usage: 3 })).toEqual({
    level: 3,
    text: 'some room: a couple of reviews, Claude usage is fine',
  });
});

test('usage nobody shared is not mentioned', () => {
  expect(roomOf({ reviews: 2 })).toEqual({
    level: 2,
    text: 'getting full: several reviews',
  });
  expect(roomOf({ reviews: 4 })).toEqual({
    level: 4,
    text: 'wide open: no reviews waiting',
  });
});

test('no status, no room', () => {
  expect(roomOf(undefined)).toBeNull();
});

test('no words carry a number, whatever the status', () => {
  const all = LEVELS.flatMap(reviews => [
    { reviews },
    ...LEVELS.map(usage => ({ reviews, usage })),
  ]);
  expect(all).toHaveLength(20);
  for (const status of all) {
    const { text } = roomOf(status)!;
    expect(text).not.toMatch(/\d|undefined/);
  }
});
