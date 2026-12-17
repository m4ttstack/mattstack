import { describe, expect, test } from 'bun:test';

import {
  readRoomFields,
  roomBinding,
  roomFields,
  type RoomLevel,
  type RoomStatus,
} from '../peer/room-status.ts';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60_000;
const LEVELS: RoomLevel[] = [1, 2, 3, 4];
const ALL: RoomStatus[] = LEVELS.flatMap(reviews => [
  { reviews },
  ...LEVELS.map(usage => ({ reviews, usage })),
]);

describe('room status fields', () => {
  test('every status survives the trip', () => {
    expect(ALL).toHaveLength(20);
    for (const s of ALL)
      expect(readRoomFields(roomFields(s, NOW), NOW)).toEqual(s);
  });

  test('the size tells nothing: every status is as long as every other', () => {
    expect(
      new Set(ALL.map(s => JSON.stringify(roomFields(s, NOW)).length)).size
    ).toBe(1);
  });

  test('a status is good for a day, with ten minutes of clock drift allowed', () => {
    const at = (ms: number) =>
      readRoomFields(roomFields({ reviews: 2 }, ms), NOW);
    expect(at(NOW - DAY)).toEqual({ reviews: 2 });
    expect(at(NOW - DAY - 1)).toBeNull();
    expect(at(NOW + 10 * 60_000)).toEqual({ reviews: 2 });
    expect(at(NOW + 10 * 60_000 + 1)).toBeNull();
  });

  test('anything else is no status', () => {
    const good = roomFields({ reviews: 2, usage: 1 }, NOW);
    for (const key of ['reviews', 'usage', 'at']) {
      const { [key]: _, ...rest } = good;
      expect(readRoomFields(rest, NOW)).toBeNull();
    }
    for (const bad of ['5', '2.5', 'x', '', ' 2'])
      for (const key of ['reviews', 'usage'])
        expect(readRoomFields({ ...good, [key]: bad }, NOW)).toBeNull();
    expect(readRoomFields({ ...good, reviews: '0' }, NOW)).toBeNull();
    expect(readRoomFields({ ...good, at: 'soon' }, NOW)).toBeNull();
  });

  test('the binding names the sender', () => {
    expect(roomBinding('ada')).toEqual({
      type: 'board-status',
      from: 'ada',
      subject: 'room',
    });
  });
});
