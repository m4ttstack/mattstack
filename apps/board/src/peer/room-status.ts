/** How much room a board's person has for another review. Pure, because the
    page reads these types too. */
import type { SealBinding, SealFields } from '@mattstack/rt-client';

/** 4 is the most room. */
export type RoomLevel = 1 | 2 | 3 | 4;

export interface RoomStatus {
  reviews: RoomLevel;
  /** Claude usage left; absent when it is not shared or not known. */
  usage?: RoomLevel;
}

export const ROOM_STATUS_TTL_MS = 24 * 60 * 60_000;
const CLOCK_DRIFT_MS = 10 * 60_000;

export const roomBinding = (from: string): SealBinding => ({
  type: 'board-status',
  from,
  subject: 'room',
});

/** Every status is the same length, so the sealed size says nothing: usage is
    '0' when it is not shared, never left out. */
export const roomFields = (s: RoomStatus, now: number): SealFields => ({
  reviews: String(s.reviews),
  usage: String(s.usage ?? 0),
  at: String(now),
});

function level(text: string | undefined): RoomLevel | null {
  return text !== undefined && /^[1-4]$/.test(text)
    ? (Number(text) as RoomLevel)
    : null;
}

/** Null for a status past its day, so a relay cannot replay an old one. */
export function readRoomFields(f: SealFields, now: number): RoomStatus | null {
  const reviews = level(f.reviews);
  const usage = level(f.usage);
  if (reviews === null || (usage === null && f.usage !== '0')) return null;
  if (f.at === undefined || !/^\d+$/.test(f.at)) return null;
  const age = now - Number(f.at);
  if (age > ROOM_STATUS_TTL_MS || age < -CLOCK_DRIFT_MS) return null;
  return usage === null ? { reviews } : { reviews, usage };
}
