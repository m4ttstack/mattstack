import type { SwitchboardClient } from './client.ts';
import { ROOM_STATUS_TTL_MS, type RoomStatus } from './room-status.ts';

/** Also how long a teammate whose roster key is new waits to read it. */
const RESEND_MS = 60 * 60_000;
/** How long a relay with no status route is left alone. */
const UNSUPPORTED_RETRY_MS = 60 * 60_000;

/** A teammate's status as it arrived. */
export interface SealedStatus {
  sealed: string;
  /** The one it replaced, to show until the new one has been opened. */
  before?: string;
}

/** `usage off`: the reviews are unknown for now, and usage is not shared. */
export type OwnStatus = RoomStatus | 'usage off';

export interface RoomHost {
  /** This board's own status; null while it cannot tell. */
  facts(): Promise<OwnStatus | null>;
  /** Who may read it, of the boards enrolled on the relay. */
  recipients(enrolled: readonly string[]): string[];
  /** Null when it cannot be sealed. */
  seal(s: RoomStatus, to: readonly string[]): Promise<string | null>;
}

/** Sends this board's sealed status and keeps the others', for one client. A
    new client gets a new exchange, so nothing read with one token, even by a
    tick still running, is ever shown under another. */
export function createRoomExchange(deps: {
  client: Pick<
    SwitchboardClient,
    'putStatus' | 'clearStatus' | 'statusesSince'
  >;
  room: RoomHost;
  now(): number;
  log(line: string): void;
}) {
  const { client, room } = deps;
  let enrolled: readonly string[] = [];
  let sent: { what: string; at: number } | null = null;
  let cleared = false;
  // True at a start: the last run may have left one there.
  let usageOut = true;
  let unsupportedAt: number | null = null;
  let toldUnsupported = false;
  let cursor = 0;
  let fetchedAt = 0;
  let held = new Map<string, SealedStatus>();
  let running: Promise<void> | null = null;

  function took(answer: 'ok' | 'unsupported' | 'failed'): boolean {
    if (answer === 'unsupported') {
      unsupportedAt = deps.now();
      if (!toldUnsupported)
        deps.log(
          'peer: this switchboard cannot carry room statuses; update the relay'
        );
      toldUnsupported = true;
    }
    return answer === 'ok';
  }

  async function report(): Promise<void> {
    const status = await room.facts();
    if (!status) return;
    if (status === 'usage off') {
      if (usageOut) await clear();
      return;
    }
    const to = room.recipients(enrolled);
    const what = JSON.stringify([
      status.reviews,
      status.usage ?? 0,
      [...to].sort(),
    ]);
    if (sent?.what === what && deps.now() - sent.at < RESEND_MS) return;
    const sealed = to.length > 0 ? await room.seal(status, to) : null;
    if (sealed === null) {
      if (!cleared) await clear();
      return;
    }
    // A failed request may still have landed, so from here until an answer
    // comes back the relay could hold either status.
    sent = null;
    cleared = false;
    usageOut ||= status.usage !== undefined;
    if (!took(await client.putStatus(sealed))) return;
    sent = { what, at: deps.now() };
    usageOut = status.usage !== undefined;
  }

  async function clear(): Promise<void> {
    sent = null;
    cleared = took(await client.clearStatus());
    if (cleared) usageOut = false;
  }

  async function fetchOthers(): Promise<void> {
    const page = await client.statusesSince(cursor);
    if (page === 'unsupported') took(page);
    if (!page || page === 'unsupported') return;
    const live = new Set(page.boards);
    const next = new Map([...held].filter(([name]) => live.has(name)));
    for (const [name, { sealed }] of Object.entries(page.statuses)) {
      const before = held.get(name)?.sealed;
      if (before === sealed) continue;
      next.set(name, before === undefined ? { sealed } : { sealed, before });
    }
    held = next;
    cursor = page.cursor;
    fetchedAt = deps.now();
  }

  async function exchange(): Promise<void> {
    try {
      await report();
    } catch {
      // The error's own words could carry the status.
      deps.log('peer: could not work out or send the room status');
    }
    if (unsupportedAt === null) await fetchOthers();
  }

  return {
    /** `fresh` is the relay's enrolled list, null when this fetch failed. A
        call made while one is running does not start another. */
    begin(fresh: readonly string[] | null): void {
      if (fresh) enrolled = fresh;
      if (running) return;
      if (
        unsupportedAt !== null &&
        deps.now() - unsupportedAt < UNSUPPORTED_RETRY_MS
      )
        return;
      unsupportedAt = null;
      running = exchange().finally(() => {
        running = null;
      });
    },
    done: (): Promise<void> => running ?? Promise.resolve(),
    statuses: (): Record<string, SealedStatus> =>
      deps.now() - fetchedAt > ROOM_STATUS_TTL_MS
        ? {}
        : Object.fromEntries(held),
  };
}
