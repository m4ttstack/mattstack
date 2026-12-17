import type { RoomLevel, RoomStatus } from '../../peer/room-status.ts';

/** How much room someone has for a review: the worse of their reviews and
    their Claude usage, with both explained in `text`. */
export interface Room {
  level: RoomLevel;
  text: string;
}

const WORDS: Record<
  RoomLevel,
  { heading: string; reviews: string; usage: string }
> = {
  4: {
    heading: 'wide open',
    reviews: 'no reviews waiting',
    usage: 'plenty of Claude usage left',
  },
  3: {
    heading: 'some room',
    reviews: 'a couple of reviews',
    usage: 'Claude usage is fine',
  },
  2: {
    heading: 'getting full',
    reviews: 'several reviews',
    usage: 'Claude usage is getting low',
  },
  1: {
    heading: 'little room',
    reviews: 'busy with reviews',
    usage: 'low on Claude usage',
  },
};

export function roomOf(status: RoomStatus | undefined): Room | null {
  if (!status) return null;
  const { reviews, usage } = status;
  const level = Math.min(reviews, usage ?? 4) as RoomLevel;
  const reasons = [
    WORDS[reviews].reviews,
    ...(usage ? [WORDS[usage].usage] : []),
  ];
  return { level, text: `${WORDS[level].heading}: ${reasons.join(', ')}` };
}
