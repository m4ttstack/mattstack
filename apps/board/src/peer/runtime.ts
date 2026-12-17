import type { Database } from 'bun:sqlite';

import type { SwitchboardTokenRead } from '../config.ts';
import type { SwitchboardClient } from './client.ts';
import { runPeerTick, type MaterializeDeps } from './inbox.ts';
import {
  createRoomExchange,
  type RoomHost,
  type SealedStatus,
} from './room-exchange.ts';

/** Consecutive 401 inbox polls before the board calls its token dead. One 401
    can be a relay restart mid-rotation; three in a row is the token. */
const UNAUTHORIZED_AFTER = 3;

export interface PeerRuntime {
  client: SwitchboardClient;
  health(): 'ok' | 'unauthorized';
  /** Enrolled usernames from the last successful relay fetch, or null before
      one lands (or against a relay without /peers). A failed refresh keeps
      the last good list rather than blanking the pickers. */
  peers(): string[] | null;
  /** Every enrolled board, asks on or off. Null until a fetch lands; a
      failed refresh keeps the last good list. */
  enrolled(): string[] | null;
  /** The org's room statuses by username, still sealed. Empty once the last
      good fetch is over a day old. */
  statuses(): Record<string, SealedStatus>;
}

export interface PeeringHost {
  /** Injectable so tests never build a real client. */
  makeClient(url: string, token: string): SwitchboardClient;
  deps: Omit<MaterializeDeps, 'reportAuth'>;
  tickMs?: number;
  /** Whether this board takes asks; the tick tells the relay when it changes. */
  asksEnabled?: () => boolean;
  /** What each tick shares about how much room this person has for reviews. */
  room?: RoomHost;
  now?: () => number;
  /** Called after each tick; a throw is logged, never raised. */
  onTick?: () => void | Promise<void>;
  /** Outbox db to drain on each tick. Defaults to the shared state db, which
      is what production wants; tests must pin a temp db so a run never
      drains the real queue. */
  outboxDb?: Database;
}

/** The board's peering runtime, started once the token loads (spec I5). start() takes the token as an argument and never reads
    process.env -- a running process does not reload .env. Idempotent: a second
    start replaces the client and interval without stacking. Health flips to
    "unauthorized" after 3 consecutive 401 inbox polls (spec M11). */
export function makePeering(host: PeeringHost) {
  let runtime: PeerRuntime | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let strikes = 0;
  let peers: string[] | null = null;
  let enrolled: string[] | null = null;
  let asksSent: boolean | null = null;
  let asksUnsupported = false;
  let exchange: ReturnType<typeof createRoomExchange> | null = null;
  const deps: MaterializeDeps = {
    ...host.deps,
    reportAuth: state => {
      strikes = state === 'unauthorized' ? strikes + 1 : 0;
    },
  };

  let running: Promise<void> | null = null;
  let next: Promise<void> | null = null;

  function runTick(): Promise<void> {
    running = (async () => {
      if (!runtime) return;
      await runPeerTick(runtime.client, deps, host.outboxDb);
      const fetched = await runtime.client.peers();
      if (fetched) peers = fetched;
      const rooms = exchange;
      const all = await runtime.client.enrolled();
      if (all) enrolled = all;
      const want = host.asksEnabled?.();
      if (want !== undefined && !asksUnsupported && want !== asksSent) {
        const r = await runtime.client.setAsksEnabled(want);
        if (r === 'ok') asksSent = want;
        if (r === 'unsupported') {
          asksUnsupported = true;
          host.deps.log(
            'peer: this switchboard cannot take boards off ask pickers; update the relay'
          );
        }
      }
      // Not awaited: it reads usage, seals and makes two requests, and an ask
      // that arrives meanwhile must not wait for the next tick.
      rooms?.begin(all);
      try {
        await host.onTick?.();
      } catch (err) {
        host.deps.log(
          `peer: tick hook failed: ${err instanceof Error ? err.message : err}`
        );
      }
    })().finally(() => {
      running = null;
    });
    return running;
  }

  /** One tick against whatever client is current. Also the boot-time "run once
      now", so tests can drive ticks without faking timers.

      Ticks never overlap: a tick slower than the interval would otherwise have
      two outbox drains publishing the same queued envelope, which today only
      stays harmless because the relay dedupes on (id, recipient). Requests
      arriving mid-tick collapse into one follow-up run rather than a queue of
      them, and the returned promise resolves when the tick this caller
      triggered (or joined) has finished. */
  function tickNow(): Promise<void> {
    if (!running) return runTick();
    next ??= running.then(() => {
      next = null;
      return tickNow();
    });
    return next;
  }

  function start(url: string, token: string): PeerRuntime {
    if (timer) clearInterval(timer);
    strikes = 0;
    asksSent = null;
    asksUnsupported = false;
    const client = host.makeClient(url, token);
    const rooms = host.room
      ? createRoomExchange({
          client,
          room: host.room,
          now: host.now ?? Date.now,
          log: host.deps.log,
        })
      : null;
    exchange = rooms;
    runtime = {
      client,
      health: () => (strikes >= UNAUTHORIZED_AFTER ? 'unauthorized' : 'ok'),
      peers: () => peers,
      enrolled: () => enrolled,
      statuses: () => rooms?.statuses() ?? {},
    };
    // Once now so a restart (or a fresh join) picks up whatever queued while
    // this board was not listening, then on a slow tick -- peer state is
    // ambient context, not a hot path.
    void tickNow();
    timer = setInterval(() => void tickNow(), host.tickMs ?? 60_000);
    return runtime;
  }

  return {
    start,
    current: () => runtime,
    tickNow,
    /** Settles with the status exchange that is running, which no tick waits
        for. For tests. */
    exchanged: (): Promise<void> => exchange?.done() ?? Promise.resolve(),
    /** Kills the timer, not the handle: callers holding a PeerRuntime keep a
        usable client. For tests, which must not leave an interval running. */
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** Matches PEER_INBOX_EVENT in lib/daemon/peer-waker.ts. */
export const PEER_INBOX_EVENT = 'peer-inbox';

/** Ticks never overlap (tickNow collapses a burst into one follow-up), so a
    flurry of wakes costs one extra pull at most. */
export function tickOnPeerInbox(
  type: string,
  isWriter: boolean,
  tickNow: () => Promise<void>
): void {
  if (type === PEER_INBOX_EVENT && isWriter) void tickNow();
}

export const TOKEN_MISSING_LOG =
  'board: this Mac is in a team but no switchboard token is stored, so peer asks cannot arrive; ask your org admin to invite you again (rt team invite on their Mac), then run rt team join';

/** Tracks whether the last read found no token, for the board banner, and
    logs that once per process: the boot retry reads every minute forever. */
export function tokenMissingNotice(log: (line: string) => void) {
  let missing = false;
  let logged = false;
  return {
    note(read: SwitchboardTokenRead): string | null {
      missing = read.token === null && read.missing;
      if (missing && !logged) {
        logged = true;
        log(TOKEN_MISSING_LOG);
      }
      return read.token;
    },
    missing: () => missing,
  };
}

/** Every Mac in a team peers through the switchboard, so only there does a
    missing token deserve a banner. */
export function switchboardTokenBanner(s: {
  inTeam: boolean;
  peering: boolean;
  missing: boolean;
}): boolean {
  return s.inTeam && !s.peering && s.missing;
}

/** The token lives behind the rt daemon, which can come up after the board,
    so a null read retries for the life of the process. The default interval
    matches memoizeAsync's failure TTL: polling a memoized loader any faster
    only re-reads its cached null. `wanted` is re-read after every await
    because a board can lose the writer lease mid-wait, and a late token must
    never replace a client already started. */
export async function startPeeringWhenTokenLoads(opts: {
  peering: Pick<ReturnType<typeof makePeering>, 'current' | 'start'>;
  url: string;
  wanted: () => boolean;
  loadToken: () => Promise<string | null>;
  retryMs?: number;
}): Promise<void> {
  while (opts.wanted() && !opts.peering.current()) {
    const token = await opts.loadToken();
    if (!opts.wanted() || opts.peering.current()) return;
    if (token) opts.peering.start(opts.url, token);
    else await Bun.sleep(opts.retryMs ?? 60_000);
  }
}
