/** Works out how much room this board's person has for another review, and
    reads what the others' boards sent. */
import { getReviewDisplayState } from '@mattstack/glance';
import type { BoardMR, Snapshot } from '../data.ts';
import type { ReviewState } from '../review-state.ts';
import { personApproved } from '../view.ts';
import { canonicalUsername } from './envelope.ts';
import type { NudgeState } from './nudges.ts';
import { reviewPresenceRecipients } from './presence.ts';
import type { OwnStatus, SealedStatus } from './room-exchange.ts';
import {
  readRoomFields,
  ROOM_STATUS_TTL_MS,
  roomBinding,
  type RoomLevel,
  type RoomStatus,
} from './room-status.ts';
import type { CachedReader } from './sealed.ts';

/** Assigned, and has not approved, commented or asked for changes. */
function waitsOn(mr: BoardMR, self: string): boolean {
  const assigned = mr.reviews.reviewers?.find(
    r => canonicalUsername(r.username) === self
  );
  if (!assigned || personApproved(mr, self)) return false;
  const state = getReviewDisplayState(assigned.reviewState ?? null);
  return state === 'awaiting_review' || state === 'reviewing';
}

/** How many of the board's MRs wait on `self`'s review, each once. */
export function reviewsOnPlate(i: {
  self: string;
  mrs: readonly BoardMR[];
  reviews: Iterable<Pick<ReviewState, 'mrUrl' | 'status'>>;
  asks: readonly Pick<NudgeState, 'mrUrl' | 'kind' | 'handled'>[];
}): number {
  const self = canonicalUsername(i.self);
  const busy = new Set<string>();
  for (const r of i.reviews)
    if (r.status === 'queued' || r.status === 'reviewing') busy.add(r.mrUrl);
  // A re-review ask written before kinds existed carries none.
  for (const a of i.asks)
    if (!a.handled && a.kind !== 'respond') busy.add(a.mrUrl);
  return i.mrs.filter(
    mr =>
      !mr.isDraft &&
      canonicalUsername(mr.author.username) !== self &&
      ((mr.webUrl && busy.has(mr.webUrl)) || waitsOn(mr, self))
  ).length;
}

export function levelForReviews(count: number): RoomLevel {
  if (count === 0) return 4;
  if (count <= 2) return 3;
  return count <= 4 ? 2 : 1;
}

/** Whether a snapshot holds every MR it should. `fetchedAt` is when this board
    last asked the daemon, `dataSyncedAt` when the daemon last heard from the
    forge. */
function countable(s: Snapshot, now: number): boolean {
  return (
    !s.fetchError &&
    s.scopeUncovered.length === 0 &&
    s.scopeUncoveredSections.length === 0 &&
    s.dataSyncedAt !== null &&
    now - Math.min(s.fetchedAt, s.dataSyncedAt) <= ROOM_STATUS_TTL_MS
  );
}

/** Null while the board cannot tell: one that has loaded no MRs yet would
    otherwise say "wide open", and so would one still reading a usage that is
    nearly gone. */
export async function ownStatus(i: {
  self: string | null;
  snapshot: Snapshot | null;
  now: number;
  count: (mrs: readonly BoardMR[]) => number;
  /** Null when it may not be shared or there is none. */
  usage: () => Promise<RoomLevel | null | 'unknown'>;
}): Promise<OwnStatus | null> {
  const usage = await i.usage().catch(() => 'unknown' as const);
  if (usage === 'unknown') return null;
  const { self, snapshot } = i;
  if (self === null || !snapshot || !countable(snapshot, i.now))
    return usage === null ? 'usage off' : null;
  const reviews = levelForReviews(i.count(snapshot.mrs));
  return usage === null ? { reviews } : { reviews, usage };
}

export function roomRecipients(i: {
  orgMembers: readonly string[];
  self: string;
  enrolled: readonly string[];
}): string[] {
  const self = canonicalUsername(i.self);
  // Listed first as the author, who here is this board itself.
  return reviewPresenceRecipients({ ...i, author: self }).slice(1);
}

/** Opened under the name the relay filed each one under, which the sender
    sealed inside it. Every resend is sealed anew, so without the one before
    a status would vanish while its resend is opened; that one is shown only if
    it is open already, since opening each one starts a process. */
export function openStatuses(
  statuses: Record<string, SealedStatus>,
  reader: CachedReader,
  self: string | null,
  now: number
): Record<string, RoomStatus> {
  const out: [string, RoomStatus][] = [];
  for (const [username, { sealed, before }] of Object.entries(statuses)) {
    if (self !== null && username === canonicalUsername(self)) continue;
    const binding = roomBinding(username);
    let read = reader.read(sealed, binding);
    if (read.state === 'pending' && before !== undefined)
      read = reader.peek(before, binding);
    const status =
      read.state === 'open' ? readRoomFields(read.fields, now) : null;
    if (status) out.push([username, status]);
  }
  return Object.fromEntries(out);
}
