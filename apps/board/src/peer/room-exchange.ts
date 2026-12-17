import type { SwitchboardClient } from './client.ts';
import { ROOM_STATUS_TTL_MS, type RoomStatus } from './room-status.ts';

const RESEND_MS = 6 * 60 * 60_000;

export interface RoomHost {
  /** This board's own status; null while it cannot tell. */
  facts(): Promise<RoomStatus | null>;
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
  let unsupported = false;
  let cursor = 0;
  let fetchedAt = 0;
  let held = new Map<string, string>();

  function took(answer: 'ok' | 'unsupported' | 'failed'): boolean {
    if (answer === 'unsupported') {
      unsupported = true;
      deps.log(
        'peer: this switchboard cannot carry room statuses; update the relay'
      );
    }
    return answer === 'ok';
  }

  async function report(): Promise<void> {
    const status = await room.facts();
    if (!status) return;
    const to = room.recipients(enrolled);
    const what = JSON.stringify([
      status.reviews,
      status.usage ?? 0,
      [...to].sort(),
    ]);
    if (sent?.what === what && deps.now() - sent.at < RESEND_MS) return;
    const sealed = to.length > 0 ? await room.seal(status, to) : null;
    if (sealed !== null) {
      if (!took(await client.putStatus(sealed))) return;
      sent = { what, at: deps.now() };
      cleared = false;
    } else if (!cleared && took(await client.clearStatus())) {
      sent = null;
      cleared = true;
    }
  }

  async function fetchOthers(): Promise<void> {
    const page = await client.statusesSince(cursor);
    if (!page) return;
    const live = new Set(page.boards);
    const next = new Map([...held].filter(([name]) => live.has(name)));
    for (const [name, { sealed }] of Object.entries(page.statuses))
      next.set(name, sealed);
    held = next;
    cursor = page.cursor;
    fetchedAt = deps.now();
  }

  return {
    /** `fresh` is the relay's enrolled list, null when this fetch failed. */
    async tick(fresh: readonly string[] | null): Promise<void> {
      if (unsupported) return;
      if (fresh) enrolled = fresh;
      try {
        await report();
      } catch {
        // The error's own words could carry the status.
        deps.log('peer: could not work out or send the room status');
      }
      if (!unsupported) await fetchOthers();
    },
    statuses: (): Record<string, string> =>
      deps.now() - fetchedAt > ROOM_STATUS_TTL_MS
        ? {}
        : Object.fromEntries(held),
  };
}
