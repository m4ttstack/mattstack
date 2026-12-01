import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';

import type { SwitchboardClient } from '../peer/client.ts';
import {
  makePeering,
  startPeeringWhenTokenLoads,
  tokenMissingNotice,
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
