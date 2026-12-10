import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';

import { brand } from '@mattstack/brand/names';
import { ASK_HISTORY_MS } from '../peer/ask-inbox.ts';
import {
  parseReadyNoticePayload,
  type DraftEnvelope,
} from '../peer/envelope.ts';
import {
  pruneReadyNotices,
  readReadyNotices,
  readSentReadyNotice,
  readyNoticeEnvelopes,
  readyNoticeRecipients,
  sendReadyNotice,
  writeReadyNotice,
  type NotifyPeersDeps,
} from '../peer/ready-notice.ts';
import { openStateDb } from '../state/db.ts';

let dir: string | undefined;
function freshDb(): Database {
  dir = mkdtempSync(join(tmpdir(), 'ready-notice-'));
  return openStateDb(join(dir, 'state.db'));
}
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const MR = {
  webUrl: 'https://git.example.com/acme/app/-/merge_requests/7',
  iid: 7,
};

function setup(over: Partial<NotifyPeersDeps> = {}) {
  const db = freshDb();
  const sent: DraftEnvelope[] = [];
  const deps: NotifyPeersDeps = {
    team: ['alice', 'bob', 'carol'],
    self: 'alice',
    peered: true,
    enrolled: ['bob', 'carol'],
    enqueue: d => void sent.push(d),
    db,
    now: 5,
    ...over,
  };
  return { db, sent, deps };
}

describe('readyNoticeRecipients', () => {
  test('keeps roster order, drops self, non-enrolled, duplicates and blanks', () => {
    expect(
      readyNoticeRecipients({
        team: ['Alice', ' bob ', 'carol', 'bob', 'dave', '', '*'],
        self: 'alice',
        enrolled: ['alice', 'BOB', 'carol'],
      })
    ).toEqual(['bob', 'carol']);
  });
  test('a null team has no recipients', () => {
    expect(
      readyNoticeRecipients({ team: null, self: 'a', enrolled: ['b'] })
    ).toEqual([]);
  });
});

describe('readyNoticeEnvelopes', () => {
  test('one ready-notice per recipient with only mrUrl and iid', () => {
    const envs = readyNoticeEnvelopes(['bob', 'carol'], {
      mrUrl: 'u',
      iid: 3,
    });
    expect(envs.map(e => e.to)).toEqual(['bob', 'carol']);
    expect(new Set(envs.map(e => e.id)).size).toBe(2);
    for (const e of envs) {
      expect(e.type).toBe('ready-notice');
      expect(e.payload).toEqual({ mrUrl: 'u', iid: 3 });
    }
  });
});

describe('parseReadyNoticePayload', () => {
  test('keeps only mrUrl and iid', () => {
    expect(parseReadyNoticePayload({ mrUrl: 'u', iid: 3, title: 'x' })).toEqual(
      { mrUrl: 'u', iid: 3 }
    );
  });
  test('a payload without iid is malformed', () => {
    expect(parseReadyNoticePayload({ mrUrl: 'u' })).toBeNull();
  });
});

describe('sendReadyNotice', () => {
  test('enqueues one envelope per enrolled teammate and records the send', () => {
    const { db, sent, deps } = setup();
    expect(sendReadyNotice(MR, deps)).toEqual({
      ok: true,
      note: 'notified 2 teammates',
    });
    expect(sent.map(e => e.to)).toEqual(['bob', 'carol']);
    expect(sent.every(e => e.sentAt === 5)).toBe(true);
    expect(readSentReadyNotice(MR.webUrl, db)).toEqual({
      at: 5,
      to: ['bob', 'carol'],
    });
  });
  test('a second send for the same MR does nothing', () => {
    const { sent, deps } = setup();
    sendReadyNotice(MR, deps);
    sent.length = 0;
    expect(sendReadyNotice(MR, deps)).toEqual({
      ok: true,
      note: 'already sent',
    });
    expect(sent).toHaveLength(0);
  });
  test('one recipient reads singular', () => {
    const { deps } = setup({ enrolled: ['bob'] });
    expect(sendReadyNotice(MR, deps)).toEqual({
      ok: true,
      note: 'notified 1 teammate',
    });
  });
  test.each([
    [{ team: null }, 'no team to notify'],
    [{ peered: false }, 'this board is not on the switchboard'],
    [{ self: null }, "this board doesn't know which teammate it belongs to"],
    [
      { enrolled: null },
      "teammates' boards not known yet, try again in a minute",
    ],
  ] as [Partial<NotifyPeersDeps>, string][])(
    'refusal %#: %p records nothing',
    (over, error) => {
      const { db, sent, deps } = setup(over);
      expect(sendReadyNotice(MR, deps)).toEqual({ ok: false, error });
      expect(sent).toHaveLength(0);
      expect(readSentReadyNotice(MR.webUrl, db)).toBeNull();
    }
  );
  test('no enrolled teammates succeeds and records nothing', () => {
    const { db, sent, deps } = setup({ enrolled: [] });
    expect(sendReadyNotice(MR, deps)).toEqual({
      ok: true,
      note: `no teammates on ${brand.displayName}`,
    });
    expect(sent).toHaveLength(0);
    expect(readSentReadyNotice(MR.webUrl, db)).toBeNull();
  });
  test('an enqueue that throws leaves nothing recorded', () => {
    const { db, deps } = setup({
      enqueue: () => {
        throw new Error('disk full');
      },
    });
    expect(() => sendReadyNotice(MR, deps)).toThrow('disk full');
    expect(readSentReadyNotice(MR.webUrl, db)).toBeNull();
  });
});

describe('received ready notices', () => {
  test('the first notice for an MR wins', () => {
    const db = freshDb();
    writeReadyNotice({ mrUrl: 'u', iid: 1, from: 'bob', receivedAt: 1 }, db);
    writeReadyNotice({ mrUrl: 'u', iid: 1, from: 'carol', receivedAt: 2 }, db);
    expect(readReadyNotices(db).get('u')).toEqual({
      mrUrl: 'u',
      iid: 1,
      from: 'bob',
      receivedAt: 1,
    });
  });
  test('prune drops an off-board notice once it is older than the grace', () => {
    const db = freshDb();
    const now = 10 * ASK_HISTORY_MS;
    writeReadyNotice({ mrUrl: 'a', iid: 1, from: 'bob', receivedAt: 1 }, db);
    writeReadyNotice({ mrUrl: 'b', iid: 2, from: 'bob', receivedAt: 1 }, db);
    pruneReadyNotices(new Set(['a']), db, now);
    expect([...readReadyNotices(db).keys()]).toEqual(['a']);
  });
  test('prune keeps an off-board notice that has only just arrived', () => {
    const db = freshDb();
    const now = 10 * ASK_HISTORY_MS;
    writeReadyNotice(
      { mrUrl: 'new', iid: 1, from: 'bob', receivedAt: now - 1000 },
      db
    );
    writeReadyNotice(
      { mrUrl: 'edge', iid: 2, from: 'bob', receivedAt: now - ASK_HISTORY_MS },
      db
    );
    pruneReadyNotices(new Set(), db, now);
    expect([...readReadyNotices(db).keys()].sort()).toEqual(['edge', 'new']);
  });
});
