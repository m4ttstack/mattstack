import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';

import type { StatusPage, SwitchboardClient } from '../peer/client.ts';
import type { RoomStatus } from '../peer/room-status.ts';
import {
  makePeering,
  startPeeringWhenTokenLoads,
  tokenMissingNotice,
  type PeerRuntime,
} from '../peer/runtime.ts';
import { openStateDb } from '../state/db.ts';

/** Every peering built here pins its own outbox db. Without this the runtime
    falls back to the shared state db and a test run would publish and delete
    whatever a real board had queued -- including from start()'s unawaited boot
    tick, which can land after the test that spawned it has finished. */
let dir: string | undefined;
function freshDb(): Database {
  dir = mkdtempSync(join(tmpdir(), 'peer-runtime-'));
  return openStateDb(join(dir, 'state.db'));
}
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const noStatus = {
  putStatus: async () => 'ok' as const,
  clearStatus: async () => 'ok' as const,
  statusesSince: async () => null,
};
function fakeClient(
  inboxResult: () => Awaited<ReturnType<SwitchboardClient['inbox']>>
): SwitchboardClient {
  return {
    publish: async () => 201,
    inbox: async () => inboxResult(),
    ack: async () => true,
    peers: async () => null,
    enrolled: async () => null,
    setAsksEnabled: async () => 'ok',
    ...noStatus,
  };
}
const noDeps = {
  writePeerReview: () => {},
  writeNudge: () => {},
  writeReadyNotice: () => {},
  resolveSentNudge: () => {},
  finishSentNudge: () => {},
  isOrgAdmin: () => false,
  notifyAnnouncement: async () => {},
  keepAnnouncement: () => {},
  log: () => {},
};

describe('makePeering', () => {
  test('start is idempotent: a second start replaces, never stacks intervals', () => {
    let made = 0;
    const peering = makePeering({
      makeClient: () => (made++, fakeClient(() => [])),
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    peering.start('https://sb', 'tok1');
    peering.start('https://sb', 'tok2');
    expect(made).toBe(2);
    expect(peering.current()).not.toBeNull();
    peering.stop();
    expect(peering.current()).not.toBeNull(); // stop kills the timer, not the handle
  });

  test('overlapping ticks coalesce: never two in flight at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const blocked: Array<() => void> = [];
    const client: SwitchboardClient = {
      publish: async () => 201,
      ack: async () => true,
      peers: async () => null,
      enrolled: async () => null,
      setAsksEnabled: async () => 'ok',
      ...noStatus,
      inbox: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise<void>(resolve => blocked.push(resolve));
        inFlight--;
        return [];
      },
    };
    const peering = makePeering({
      makeClient: () => client,
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    peering.start('https://sb', 'tok'); // start's own boot tick blocks in inbox
    await Promise.resolve();
    const a = peering.tickNow();
    const b = peering.tickNow();
    // Release whatever is blocked, repeatedly: a coalesced follow-up tick
    // blocks again, so both callers only settle after a few rounds.
    let settled = false;
    void Promise.all([a, b]).then(() => {
      settled = true;
    });
    for (let i = 0; i < 20 && !settled; i++) {
      for (const resolve of blocked.splice(0)) resolve();
      await new Promise(r => setTimeout(r, 0));
    }
    await Promise.all([a, b]);
    expect(peak).toBe(1);
    peering.stop();
  });

  test('three consecutive unauthorized ticks flip health; one ok clears it', async () => {
    let result: Awaited<ReturnType<SwitchboardClient['inbox']>> =
      'unauthorized';
    const peering = makePeering({
      makeClient: () => fakeClient(() => result),
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    const rt = peering.start('https://sb', 'tok');
    // Drive ticks manually via the exported tick hook rather than timers:
    for (let i = 0; i < 3; i++) await peering.tickNow();
    expect(rt.health()).toBe('unauthorized');
    result = [];
    await peering.tickNow();
    expect(rt.health()).toBe('ok');
    peering.stop();
  });
});

describe('makePeering: enrolled boards cache', () => {
  test('a tick caches the enrolled list; a null fetch keeps the last good one', async () => {
    let answer: string[] | null = ['ada', 'grace', 'kim'];
    const client: SwitchboardClient = {
      publish: async () => 201,
      inbox: async () => [],
      ack: async () => true,
      peers: async () => null,
      enrolled: async () => answer,
      setAsksEnabled: async () => 'ok',
      ...noStatus,
    };
    const peering = makePeering({
      makeClient: () => client,
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    const rt = peering.start('https://sb', 'tok');
    expect(rt.enrolled()).toBeNull();
    await peering.tickNow();
    expect(rt.enrolled()).toEqual(['ada', 'grace', 'kim']);
    answer = null;
    await peering.tickNow();
    expect(rt.enrolled()).toEqual(['ada', 'grace', 'kim']);
    peering.stop();
  });
});

describe('makePeering: enrolled peers cache', () => {
  test('a tick caches the relay peers list; a null fetch keeps the last good one', async () => {
    let answer: string[] | null = ['ada', 'grace'];
    const client: SwitchboardClient = {
      publish: async () => 201,
      inbox: async () => [],
      ack: async () => true,
      peers: async () => answer,
      enrolled: async () => null,
      setAsksEnabled: async () => 'ok',
      ...noStatus,
    };
    const peering = makePeering({
      makeClient: () => client,
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    const rt = peering.start('https://sb', 'tok');
    await peering.tickNow();
    expect(rt.peers()).toEqual(['ada', 'grace']);
    answer = null;
    await peering.tickNow();
    expect(rt.peers()).toEqual(['ada', 'grace']);
    peering.stop();
  });

  test('peers() is null before any successful fetch', async () => {
    const peering = makePeering({
      makeClient: () => fakeClient(() => []),
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    const rt = peering.start('https://sb', 'tok');
    await peering.tickNow();
    expect(rt.peers()).toBeNull();
    peering.stop();
  });
});

describe('startPeeringWhenTokenLoads', () => {
  test('keeps retrying a null token read until the daemon hands one over', async () => {
    const tokens: Array<string | null> = [null, null, 'tok'];
    const made: string[] = [];
    const peering = makePeering({
      makeClient: (url, token) => (
        made.push(`${url} ${token}`),
        fakeClient(() => [])
      ),
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    await startPeeringWhenTokenLoads({
      peering,
      url: 'https://sb',
      wanted: () => true,
      loadToken: async () => tokens.shift() ?? null,
      retryMs: 0,
    });
    expect(made).toEqual(['https://sb tok']);
    peering.stop();
  });

  test('stands down when peering already started while the token loaded', async () => {
    const made: string[] = [];
    const peering = makePeering({
      makeClient: (_url, token) => (made.push(token), fakeClient(() => [])),
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    await startPeeringWhenTokenLoads({
      peering,
      url: 'https://sb',
      wanted: () => true,
      loadToken: async () => {
        peering.start('https://sb', 'joined');
        return 'boot';
      },
      retryMs: 0,
    });
    expect(made).toEqual(['joined']);
    peering.stop();
  });

  test('never starts once the board has stood down from the writer lease', async () => {
    const made: string[] = [];
    const peering = makePeering({
      makeClient: (_url, token) => (made.push(token), fakeClient(() => [])),
      deps: noDeps,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    let writer = true;
    await startPeeringWhenTokenLoads({
      peering,
      url: 'https://sb',
      wanted: () => writer,
      loadToken: async () => {
        writer = false;
        return 'tok';
      },
      retryMs: 0,
    });
    expect(made).toEqual([]);
    peering.stop();
  });
});

describe('tokenMissingNotice', () => {
  test('a daemon that answers without a token flags it and logs once', () => {
    const lines: string[] = [];
    const notice = tokenMissingNotice(line => lines.push(line));
    expect(notice.note({ token: null, missing: true })).toBeNull();
    expect(notice.note({ token: null, missing: true })).toBeNull();
    expect(notice.missing()).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('rt team invite');
  });

  test('an unreachable daemon is not a missing token', () => {
    const lines: string[] = [];
    const notice = tokenMissingNotice(line => lines.push(line));
    notice.note({ token: null, missing: false });
    expect(notice.missing()).toBe(false);
    expect(lines).toEqual([]);
  });

  test('a token that arrives later clears the flag and passes through', () => {
    const notice = tokenMissingNotice(() => {});
    notice.note({ token: null, missing: true });
    expect(notice.note({ token: 'tok', missing: false })).toBe('tok');
    expect(notice.missing()).toBe(false);
  });
});

describe('tickOnPeerInbox', () => {
  test('the writer ticks on peer-inbox', async () => {
    const { PEER_INBOX_EVENT, tickOnPeerInbox } =
      await import('../peer/runtime.ts');
    let ticks = 0;
    tickOnPeerInbox(PEER_INBOX_EVENT, true, async () => void ticks++);
    expect(ticks).toBe(1);
  });

  test('a non-writer never ticks: it does not own the peer state', async () => {
    const { PEER_INBOX_EVENT, tickOnPeerInbox } =
      await import('../peer/runtime.ts');
    let ticks = 0;
    tickOnPeerInbox(PEER_INBOX_EVENT, false, async () => void ticks++);
    expect(ticks).toBe(0);
  });

  test('other daemon events are ignored', async () => {
    const { PEER_INBOX_EVENT, tickOnPeerInbox } =
      await import('../peer/runtime.ts');
    let ticks = 0;
    tickOnPeerInbox('project-mrs', true, async () => void ticks++);
    expect(ticks).toBe(0);
  });

  test('the event name matches the daemon waker', async () => {
    const { PEER_INBOX_EVENT } = await import('../peer/runtime.ts');
    expect(PEER_INBOX_EVENT).toBe('peer-inbox');
  });
});

describe('makePeering: asks state and tick hook', () => {
  test('the tick sends asks state only when it changes, and stops on an old relay', async () => {
    let enabled = true;
    const sent: boolean[] = [];
    let answer: 'ok' | 'unsupported' = 'ok';
    const logs: string[] = [];
    const client = {
      ...fakeClient(() => []),
      setAsksEnabled: async (e: boolean) => (sent.push(e), answer),
    };
    const p = makePeering({
      makeClient: () => client,
      deps: { ...noDeps, log: l => logs.push(l) },
      asksEnabled: () => enabled,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    p.start('http://relay', 't');
    await p.tickNow();
    await p.tickNow();
    expect(sent).toEqual([true]);
    enabled = false;
    await p.tickNow();
    expect(sent).toEqual([true, false]);
    answer = 'unsupported';
    enabled = true;
    await p.tickNow();
    enabled = false;
    await p.tickNow();
    await p.tickNow();
    expect(sent).toEqual([true, false, true]);
    expect(logs.filter(l => l.includes('update the relay'))).toHaveLength(1);
    p.stop();
  });

  test('onTick runs once per tick and a throwing onTick is logged, not thrown', async () => {
    let ran = 0;
    const logs: string[] = [];
    const p = makePeering({
      makeClient: () => fakeClient(() => []),
      deps: { ...noDeps, log: l => logs.push(l) },
      onTick: () => {
        ran++;
        throw new Error('boom');
      },
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    p.start('http://relay', 't');
    await p.tickNow();
    const before = ran;
    await p.tickNow();
    expect(ran).toBe(before + 1);
    expect(logs.some(l => l.includes('boom'))).toBe(true);
    p.stop();
  });
});

describe('makePeering: room statuses', () => {
  const HOUR = 60 * 60_000;
  const page = (
    cursor: number,
    boards: string[],
    statuses: Record<string, string> = {}
  ): StatusPage => ({
    cursor,
    boards,
    statuses: Object.fromEntries(
      Object.entries(statuses).map(([u, sealed]) => [
        u,
        { sealed, receivedAt: cursor },
      ])
    ),
  });

  function harness() {
    const state = {
      now: 1_000,
      facts: (): RoomStatus | 'usage off' | null => ({ reviews: 3, usage: 2 }),
      recipients: ['grace', 'linus'],
      sealing: true,
      enrolled: ['ada', 'grace', 'linus'] as string[] | null,
      answer: 'ok' as 'ok' | 'unsupported' | 'failed',
      page: null as StatusPage | 'unsupported' | null,
    };
    const calls: string[] = [];
    const sealed: [RoomStatus, readonly string[]][] = [];
    const logs: string[] = [];
    let hooks = 0;
    let onInbox = () => {};
    const p = makePeering({
      makeClient: (_url, token) => ({
        ...fakeClient(() => (onInbox(), [])),
        enrolled: async () => state.enrolled,
        putStatus: async s => (calls.push(`put ${s}`), state.answer),
        clearStatus: async () => (calls.push('clear'), state.answer),
        statusesSince: async since => (
          calls.push(`since ${since} ${token}`),
          state.page
        ),
      }),
      deps: { ...noDeps, log: l => logs.push(l) },
      room: {
        facts: async () => state.facts(),
        recipients: enrolled =>
          state.recipients.filter(r => enrolled.includes(r)),
        seal: async (s, to) => {
          sealed.push([s, to]);
          return state.sealing ? `box${sealed.length}` : null;
        },
      },
      now: () => state.now,
      onTick: () => void hooks++,
      tickMs: 999_999,
      outboxDb: freshDb(),
    });
    const sent = () => calls.filter(c => !c.startsWith('since'));
    /** A tick and the exchange it starts, which the tick itself never awaits. */
    const tick = async () => {
      await p.tickNow();
      await p.exchanged();
    };
    return {
      state,
      calls,
      sealed,
      logs,
      p,
      sent,
      tick,
      hooks: () => hooks,
      onInbox: (f: () => void) => void (onInbox = f),
    };
  }
  const newest = (rt: PeerRuntime) =>
    Object.fromEntries(
      Object.entries(rt.statuses()).map(([u, s]) => [u, s.sealed])
    );
  const started = async () => {
    const h = harness();
    h.p.start('http://relay', 't');
    await h.tick();
    return h;
  };

  test('the same status to the same people is sealed and sent once', async () => {
    const h = await started();
    await h.tick();
    expect(h.sent()).toEqual(['put box1']);
    expect(h.sealed).toEqual([[{ reviews: 3, usage: 2 }, ['grace', 'linus']]]);
    h.p.stop();
  });

  test('a changed level, a usage no longer shared, or other recipients send at the next tick', async () => {
    const h = await started();
    h.state.facts = () => ({ reviews: 1, usage: 2 });
    await h.tick();
    h.state.facts = () => ({ reviews: 1 });
    await h.tick();
    h.state.enrolled = ['ada', 'grace'];
    await h.tick();
    expect(h.sent()).toEqual(['put box1', 'put box2', 'put box3', 'put box4']);
    expect(h.sealed.slice(2)).toEqual([
      [{ reviews: 1 }, ['grace', 'linus']],
      [{ reviews: 1 }, ['grace']],
    ]);
    h.p.stop();
  });

  test('usage taken back while the reviews are unknown clears what was sent, once', async () => {
    const h = await started();
    h.state.facts = () => 'usage off';
    h.state.answer = 'failed';
    await h.tick();
    h.state.answer = 'ok';
    await h.tick();
    await h.tick();
    expect(h.sent()).toEqual(['put box1', 'clear', 'clear']);
    h.state.facts = () => ({ reviews: 3 });
    await h.tick();
    expect(h.sent().at(-1)).toBe('put box2');
    h.p.stop();
  });

  test('a status that never carried usage stays up while the reviews are unknown', async () => {
    const h = harness();
    h.state.facts = () => ({ reviews: 3 });
    h.p.start('http://relay', 't');
    await h.tick();
    h.state.facts = () => 'usage off';
    await h.tick();
    expect(h.sent()).toEqual(['put box1']);
    h.p.stop();
  });

  test('usage sent before a restart, or in a request whose answer was lost, is taken back too', async () => {
    const h = harness();
    h.state.facts = () => 'usage off';
    h.p.start('http://relay', 't');
    await h.tick();
    expect(h.sent()).toEqual(['clear']);
    h.state.facts = () => ({ reviews: 3, usage: 1 });
    h.state.answer = 'failed';
    await h.tick();
    h.state.facts = () => 'usage off';
    h.state.answer = 'ok';
    await h.tick();
    expect(h.sent()).toEqual(['clear', 'put box1', 'clear']);
    h.p.stop();
  });

  test('an unchanged status goes again an hour after it last landed', async () => {
    const h = await started();
    h.state.now += HOUR - 1;
    await h.tick();
    expect(h.sent()).toHaveLength(1);
    h.state.now += 1;
    await h.tick();
    expect(h.sent()).toHaveLength(2);
    h.p.stop();
  });

  test('a board that knows nothing yet neither sends nor clears', async () => {
    const h = harness();
    h.state.facts = () => null;
    h.p.start('http://relay', 't');
    await h.tick();
    expect(h.sent()).toEqual([]);
    h.p.stop();
  });

  test('a status that cannot be sealed is cleared once, never sent, and tried again', async () => {
    const h = harness();
    h.state.sealing = false;
    h.p.start('http://relay', 't');
    await h.tick();
    await h.tick();
    expect(h.sent()).toEqual(['clear']);
    expect(h.sealed.length).toBeGreaterThanOrEqual(2);
    h.state.sealing = true;
    await h.tick();
    expect(h.sent()).toHaveLength(2);
    expect(h.sent()[1]).toStartWith('put box');
    h.state.sealing = false;
    h.state.facts = () => ({ reviews: 4 });
    await h.tick();
    expect(h.sent()[2]).toBe('clear');
    h.p.stop();
  });

  test('nobody to seal to, or an unknown enrolled list, clears without sealing', async () => {
    for (const enrolled of [['ada'], null]) {
      const h = harness();
      h.state.enrolled = enrolled;
      h.p.start('http://relay', 't');
      await h.tick();
      await h.tick();
      expect(h.sent()).toEqual(['clear']);
      expect(h.sealed).toEqual([]);
      h.p.stop();
    }
  });

  test('a failed send or clear is tried again at the next tick', async () => {
    const h = harness();
    h.state.answer = 'failed';
    h.p.start('http://relay', 't');
    await h.tick();
    const tries = h.sent().length;
    h.state.answer = 'ok';
    await h.tick();
    await h.tick();
    expect(h.sent()).toHaveLength(tries + 1);
    h.state.answer = 'failed';
    h.state.enrolled = ['ada'];
    await h.tick();
    await h.tick();
    expect(h.sent().filter(c => c === 'clear')).toHaveLength(2);
    h.p.stop();
  });

  test('after a send or clear whose answer was lost, the next tick says it again', async () => {
    const h = await started();
    h.state.facts = () => ({ reviews: 1 });
    h.state.answer = 'failed';
    await h.tick();
    h.state.answer = 'ok';
    h.state.facts = () => ({ reviews: 3, usage: 2 });
    await h.tick();
    expect(h.sent()).toHaveLength(3);
    expect(h.sent()[2]).toStartWith('put');

    h.state.sealing = false;
    h.state.facts = () => ({ reviews: 2 });
    await h.tick();
    h.state.sealing = true;
    h.state.answer = 'failed';
    await h.tick();
    h.state.sealing = false;
    h.state.answer = 'ok';
    await h.tick();
    expect(h.sent().at(-1)).toBe('clear');
    expect(h.sent().filter(c => c === 'clear')).toHaveLength(2);
    h.p.stop();
  });

  test('an exchange that hangs holds up no asks, and only one runs at a time', async () => {
    const h = harness();
    let inboxes = 0;
    let land!: (s: RoomStatus | null) => void;
    let asked = 0;
    const slow = new Promise<RoomStatus | null>(r => (land = r));
    h.state.facts = () => (asked++, slow as unknown as RoomStatus);
    h.onInbox(() => void inboxes++);
    h.p.start('http://relay', 't');
    await h.p.tickNow();
    await h.p.tickNow();
    const seen = inboxes;
    await h.p.tickNow();
    expect(inboxes).toBe(seen + 1);
    expect(h.hooks()).toBeGreaterThan(0);
    expect(asked).toBe(1);
    land({ reviews: 2 });
    await h.p.exchanged();
    expect(h.sent()).toEqual(['put box1']);
    h.p.stop();
  });

  test('a relay with no status route is asked once when there is nothing to send', async () => {
    const h = harness();
    h.state.facts = () => null;
    h.state.page = 'unsupported';
    h.p.start('http://relay', 't');
    await h.tick();
    await h.tick();
    expect(h.calls).toEqual(['since 0 t']);
    expect(h.logs.filter(l => l.includes('update the relay'))).toHaveLength(1);
    h.p.stop();
  });

  test('an older relay is asked again each hour, so an update is noticed without a restart', async () => {
    const h = harness();
    h.state.answer = 'unsupported';
    h.p.start('http://relay', 't');
    await h.tick();
    h.state.now += HOUR - 1;
    await h.tick();
    expect(h.calls).toEqual(['put box1']);
    h.state.now += 1;
    await h.tick();
    expect(h.calls).toEqual(['put box1', 'put box2']);
    expect(h.logs.filter(l => l.includes('update the relay'))).toHaveLength(1);
    h.state.now += HOUR;
    h.state.answer = 'ok';
    h.state.page = page(5, ['grace'], { grace: 'g1' });
    await h.tick();
    await h.tick();
    expect(h.sent()).toEqual(['put box1', 'put box2', 'put box3']);
    expect(h.p.current()!.statuses()).toEqual({ grace: { sealed: 'g1' } });
    h.p.stop();
  });

  test('an older relay is told once, logged once, and tried again at the next start', async () => {
    const h = harness();
    h.state.answer = 'unsupported';
    h.p.start('http://relay', 't');
    await h.tick();
    await h.tick();
    expect(h.calls).toEqual(['put box1']);
    expect(h.logs.filter(l => l.includes('update the relay'))).toHaveLength(1);
    h.p.start('http://relay', 't');
    await h.tick();
    expect(h.calls).toEqual(['put box1', 'put box2']);
    h.p.stop();
  });

  test('a status that cannot be worked out is logged without its facts, and the tick goes on', async () => {
    const h = harness();
    h.state.facts = () => {
      throw new Error('reviews 3 usage 2 for ada');
    };
    h.state.page = page(5, ['grace'], { grace: 'g1' });
    const rt = h.p.start('http://relay', 't');
    await h.tick();
    expect(h.hooks()).toBeGreaterThan(0);
    expect(newest(rt)).toEqual({ grace: 'g1' });
    expect(h.logs.length).toBeGreaterThan(0);
    expect(h.logs.join()).not.toContain('usage 2');
    h.p.stop();
  });

  test('a fetch asks for what changed since the last, and drops whoever is gone', async () => {
    const h = harness();
    h.state.page = page(5, ['grace', 'linus'], { grace: 'g1', linus: 'l1' });
    const rt = h.p.start('http://relay', 't');
    await h.tick();
    expect(newest(rt)).toEqual({ grace: 'g1', linus: 'l1' });
    h.calls.length = 0;
    h.state.page = page(9, ['grace', 'linus'], { linus: 'l2' });
    await h.tick();
    expect(h.calls).toEqual(['since 5 t']);
    expect(newest(rt)).toEqual({ grace: 'g1', linus: 'l2' });
    h.state.page = page(9, ['linus']);
    await h.tick();
    expect(newest(rt)).toEqual({ linus: 'l2' });
    h.p.stop();
  });

  test('a replaced status keeps the one before it, to show until the new one opens', async () => {
    const h = harness();
    h.state.page = page(5, ['grace'], { grace: 'g1' });
    const rt = h.p.start('http://relay', 't');
    await h.tick();
    expect(rt.statuses()).toEqual({ grace: { sealed: 'g1' } });
    h.state.page = page(9, ['grace'], { grace: 'g2' });
    await h.tick();
    expect(rt.statuses()).toEqual({ grace: { sealed: 'g2', before: 'g1' } });
    h.p.stop();
  });

  test('a failed fetch keeps the last statuses for a day', async () => {
    const h = harness();
    h.state.page = page(5, ['grace'], { grace: 'g1' });
    const rt = h.p.start('http://relay', 't');
    await h.tick();
    h.state.page = null;
    h.state.now += 24 * HOUR;
    await h.tick();
    expect(newest(rt)).toEqual({ grace: 'g1' });
    h.state.now += 1;
    expect(newest(rt)).toEqual({});
    h.p.stop();
  });

  test('a start with another token forgets everything, and a fetch still out for the old one is dropped', async () => {
    const h = harness();
    h.state.page = page(5, ['grace'], { grace: 'g1' });
    h.p.start('http://relay', 'old');
    await h.tick();
    let land!: (p: StatusPage) => void;
    const slow = new Promise<StatusPage>(r => (land = r));
    h.state.page = slow as unknown as StatusPage;
    const tick = h.tick();
    while (h.calls.filter(c => c.endsWith('old')).length < 3)
      await Bun.sleep(0);
    h.state.page = page(2, ['kim'], { kim: 'k1' });
    h.calls.length = 0;
    const rt = h.p.start('http://relay', 'new');
    expect(newest(rt)).toEqual({});
    land(page(9, ['grace'], { grace: 'g2' }));
    await tick;
    await h.tick();
    expect(h.calls.filter(c => c.startsWith('since'))[0]).toBe('since 0 new');
    expect(newest(rt)).toEqual({ kim: 'k1' });
    h.p.stop();
  });
});
