import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';

import { makeSwitchboardClient } from '../peer/client.ts';
import type { DraftEnvelope } from '../peer/envelope.ts';
import {
  classifySend,
  drainOutbox,
  enqueueOutbox,
  readOutbox,
} from '../peer/outbox.ts';
import { openStateDb } from '../state/db.ts';

let dir: string | undefined;
function freshDb(): Database {
  dir = mkdtempSync(join(tmpdir(), 'outbox-'));
  return openStateDb(join(dir, 'state.db'));
}
// Only classifySend's tests skip freshDb(), so guard against the unset case
// rather than calling rmSync on an undefined path.
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const d = (id: string): DraftEnvelope => ({
  id,
  to: 'grace',
  type: 'review-state',
  sentAt: 1,
  payload: {},
});

describe('classifySend', () => {
  test('2xx sent, other 4xx drop, 5xx and network retry', () => {
    expect(classifySend(201)).toBe('sent');
    expect(classifySend(422)).toBe('drop');
    expect(classifySend(404)).toBe('drop');
    expect(classifySend(503)).toBe('retry');
    expect(classifySend('network')).toBe('retry');
  });
  test('401 and 403 retry: an unauthorized window is temporary, not a bad envelope', () => {
    expect(classifySend(401)).toBe('retry');
    expect(classifySend(403)).toBe('retry');
  });
});

describe('outbox', () => {
  test('enqueue then read round-trips; enqueue is idempotent per id', () => {
    const db = freshDb();
    enqueueOutbox(d('e1'), db, 5);
    enqueueOutbox(d('e1'), db, 9);
    const entries = readOutbox(db);
    expect(entries.length).toBe(1);
    expect(entries[0]!.queuedAt).toBe(5);
  });
  test('drain sends, drops 4xx, keeps retryables with attempts bumped', async () => {
    const db = freshDb();
    enqueueOutbox(d('ok'), db, 1);
    enqueueOutbox(d('gone'), db, 1);
    enqueueOutbox(d('later'), db, 1);
    const statuses: Record<string, number | 'network'> = {
      ok: 201,
      gone: 422,
      later: 'network',
    };
    const result = await drainOutbox(async env => statuses[env.id]!, db);
    expect(result).toEqual({ sent: 1, dropped: 1, kept: 1 });
    const remaining = readOutbox(db);
    expect(remaining.map(e => e.envelope.id)).toEqual(['later']);
    expect(remaining[0]!.attempts).toBe(1);
  });
  test("drain keeps a 401'd envelope queued so it survives a token rotation", async () => {
    const db = freshDb();
    enqueueOutbox(d('stale-token'), db, 1);
    const denied = await drainOutbox(async () => 401, db);
    expect(denied).toEqual({ sent: 0, dropped: 0, kept: 1 });
    expect(readOutbox(db).map(e => e.envelope.id)).toEqual(['stale-token']);
    // and it goes out once the board has re-joined with a fresh token
    const after = await drainOutbox(async () => 201, db);
    expect(after).toEqual({ sent: 1, dropped: 0, kept: 0 });
    expect(readOutbox(db)).toEqual([]);
  });
});

describe('makeSwitchboardClient', () => {
  test('publish posts the draft with bearer auth and returns the status', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (
      url: string | URL | Request,
      init?: RequestInit
    ) => {
      calls.push({ url: String(url), init: init! });
      return new Response(JSON.stringify({ ok: true, delivered: 1 }), {
        status: 201,
      });
    }) as typeof fetch;
    const client = makeSwitchboardClient('https://sb.test', 'tok', fetchFn);
    expect(await client.publish(d('e1'))).toBe(201);
    expect(calls[0]!.url).toBe('https://sb.test/envelopes');
    expect(
      (calls[0]!.init.headers as Record<string, string>).authorization
    ).toBe('Bearer tok');
  });
  test("publish returns 'network' on a thrown fetch", async () => {
    const fetchFn = (async () => {
      throw new Error('down');
    }) as unknown as typeof fetch;
    const client = makeSwitchboardClient('https://sb.test', 'tok', fetchFn);
    expect(await client.publish(d('e1'))).toBe('network');
  });
  test('inbox parses envelopes and returns null on failure', async () => {
    const env = {
      id: 'e',
      from: 'ada',
      to: 'grace',
      type: 't',
      sentAt: 1,
      receivedAt: 2,
      payload: {},
    };
    const good = (async () =>
      new Response(JSON.stringify({ envelopes: [env, { junk: true }] }), {
        status: 200,
      })) as unknown as typeof fetch;
    const envelopes = await makeSwitchboardClient(
      'https://sb.test',
      't',
      good
    ).inbox();
    expect(
      Array.isArray(envelopes) ? envelopes.map(e => e.id) : envelopes
    ).toEqual(['e']);
    const bad = (async () =>
      new Response('nope', { status: 500 })) as unknown as typeof fetch;
    expect(
      await makeSwitchboardClient('https://sb.test', 't', bad).inbox()
    ).toBeNull();
  });
  test('inbox distinguishes a 401 from any other relay failure', async () => {
    const denied = (async () =>
      new Response('nope', { status: 401 })) as unknown as typeof fetch;
    expect(
      await makeSwitchboardClient('https://sb.test', 't', denied).inbox()
    ).toBe('unauthorized');
  });
});

describe('makeSwitchboardClient.peers', () => {
  const clientWith = (respond: () => Response) =>
    makeSwitchboardClient('https://relay.example', 'tok-1', (async (
      url: string | URL | Request
    ) => {
      if (!String(url).endsWith('/peers')) throw new Error('wrong path');
      return respond();
    }) as typeof fetch);

  test('returns the usernames on 200', async () => {
    const c = clientWith(
      () => new Response(JSON.stringify({ peers: ['ada', 'grace'] }))
    );
    expect(await c.peers()).toEqual(['ada', 'grace']);
  });

  test('returns null on a 404 (older relay), a bad body, or a network error', async () => {
    expect(
      await clientWith(() => new Response('nope', { status: 404 })).peers()
    ).toBeNull();
    expect(
      await clientWith(() => new Response(JSON.stringify({}))).peers()
    ).toBeNull();
    const dead = makeSwitchboardClient(
      'https://relay.example',
      'tok-1',
      (async () => {
        throw new Error('down');
      }) as unknown as typeof fetch
    );
    expect(await dead.peers()).toBeNull();
  });
});

describe('makeSwitchboardClient.peers askable', () => {
  const clientFor = (body: unknown) =>
    makeSwitchboardClient(
      'https://relay.example',
      'tok-1',
      (async () =>
        new Response(JSON.stringify(body))) as unknown as typeof fetch
    );

  test('prefers askable, and falls back to peers on an older relay', async () => {
    expect(
      await clientFor({ peers: ['ada', 'grace'], askable: ['ada'] }).peers()
    ).toEqual(['ada']);
    expect(await clientFor({ peers: ['ada'] }).peers()).toEqual(['ada']);
  });

  test('a status goes out as its sealed string alone, and 404 reads as unsupported', async () => {
    const sent: [string, string | undefined, unknown][] = [];
    const mk = (status: number) =>
      makeSwitchboardClient('http://relay/', 't', (async (
        url: string,
        init?: RequestInit
      ) => {
        sent.push([url, init?.method, init?.body]);
        return new Response('{}', { status });
      }) as unknown as typeof fetch);
    expect(await mk(200).putStatus('box')).toBe('ok');
    expect(await mk(200).clearStatus()).toBe('ok');
    expect(sent).toEqual([
      ['http://relay/status', 'PUT', '{"sealed":"box"}'],
      ['http://relay/status', 'DELETE', undefined],
    ]);
    expect(await mk(404).putStatus('box')).toBe('unsupported');
    expect(await mk(404).clearStatus()).toBe('unsupported');
    expect(await mk(500).putStatus('box')).toBe('failed');
    expect(await mk(401).clearStatus()).toBe('failed');
  });

  test('a page of statuses in any other shape is no page', async () => {
    const good = {
      cursor: 5,
      boards: ['ada'],
      statuses: { ada: { sealed: 'box', receivedAt: 5 } },
    };
    const read = (body: unknown, status = 200) =>
      makeSwitchboardClient('http://relay', 't', (async (url: string) => {
        expect(url).toBe('http://relay/status?since=3');
        return new Response(JSON.stringify(body), { status });
      }) as unknown as typeof fetch).statusesSince(3);
    expect(await read(good)).toEqual(good);
    for (const bad of [
      null,
      {},
      { ...good, cursor: '5' },
      { ...good, boards: 'ada' },
      { ...good, boards: [7] },
      { ...good, statuses: null },
      { ...good, statuses: { ada: { sealed: 7, receivedAt: 5 } } },
      { ...good, statuses: { ada: null } },
    ])
      expect(await read(bad)).toBeNull();
    expect(await read(good, 500)).toBeNull();
    expect(await read(good, 404)).toBe('unsupported');
  });

  test('every status request gives up on a relay that never answers', async () => {
    const limits: boolean[] = [];
    const client = makeSwitchboardClient('http://relay', 't', (async (
      _url: string,
      init?: RequestInit
    ) => {
      limits.push(init?.signal instanceof AbortSignal);
      return new Response('{}');
    }) as unknown as typeof fetch);
    await client.putStatus('box');
    await client.clearStatus();
    await client.statusesSince(0);
    expect(limits).toEqual([true, true, true]);
  });

  test('setAsksEnabled maps 404 to unsupported', async () => {
    const mk = (status: number) =>
      makeSwitchboardClient(
        'https://relay.example',
        't',
        (async () => new Response('', { status })) as unknown as typeof fetch
      );
    expect(await mk(200).setAsksEnabled(false)).toBe('ok');
    expect(await mk(404).setAsksEnabled(false)).toBe('unsupported');
    expect(await mk(500).setAsksEnabled(false)).toBe('failed');
  });
});

describe('makeSwitchboardClient.enrolled', () => {
  const clientFor = (body: unknown, status = 200) =>
    makeSwitchboardClient(
      'https://relay.example',
      'tok-1',
      (async () =>
        new Response(JSON.stringify(body), {
          status,
        })) as unknown as typeof fetch
    );

  test('reads peers, never askable', async () => {
    expect(
      await clientFor({ peers: ['ada', 'grace'], askable: ['ada'] }).enrolled()
    ).toEqual(['ada', 'grace']);
  });

  test('null on a bad body or a failed call', async () => {
    expect(await clientFor({}).enrolled()).toBeNull();
    expect(await clientFor({ peers: ['ada'] }, 404).enrolled()).toBeNull();
  });
});
