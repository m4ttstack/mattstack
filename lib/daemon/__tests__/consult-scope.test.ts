import { expect, test } from 'bun:test';

import type { Discussion } from '../../../packages/rt-client/src/index.ts';
import { insertAgent, openStateDb } from '../../state/index.ts';
import { attemptStore } from '../../state/mr-consult.ts';
import { reviewScope } from '../consult/scope.ts';

const thread = (id: string, username: string, body = id) =>
  ({
    id,
    resolvable: !id.startsWith('gh-'),
    notes: [{ id: 1, author: { username }, body, createdAt: '2026-01-01' }],
  }) as Discussion;
test('scope is reviewer-specific, excludes answered overview and detects edits', () => {
  const rows = [
    thread('t-john', 'john'),
    thread('t-r', 'r'),
    thread('gh-review-23', 'john'),
    thread('gh-issue-comment-31', 'me', '<!-- mattstack-reply-to: gh-review-23 -->'),
  ];
  const a = reviewScope('head', 'me', rows, 'john');
  expect(a.threads.map(t => t.id)).toEqual(['t-john']);
  expect(reviewScope('head', 'me', [thread('t-john', 'john', 'edited')], 'john').revision).not.toBe(
    a.revision
  );
  expect(reviewScope('next', 'me', rows, 'john').revision).not.toBe(a.revision);
});

test('approved and automated Overview notes are not pending', () => {
  const approved = thread('event', 'john', 'approved this merge request');
  approved.notes[0]!.system = true;
  const old = { ...thread('old', 'john'), resolvable: false };
  expect(reviewScope('head', 'me', [old, approved], 'john').threads).toEqual([]);
  expect(reviewScope('head', 'me', [thread('auto', 'john', '<!-- linkback -->')], 'john').threads).toEqual(
    []
  );
});

test("supersession is per MR and a fork cannot read another session's assessment", () => {
  const db = openStateDb(':memory:');
  const store = attemptStore(db);
  for (const [id, project] of [
    ['a', 'one'],
    ['b', 'two'],
    ['c', 'one'],
  ] as const) {
    const repo = 'remote:github.com%2Fx%2F' + project;
    const mrUrl = 'https://github.com/x/' + project + '/pull/1';
    insertAgent(
      {
        id,
        repo,
        cwd: '/tmp',
        sessionId: id,
        subject: 'mr:' + mrUrl,
        surface: 'herdr',
        provider: 'claude',
        createdAt: 1,
      },
      db
    );
    // b's initial registration never reached rt. Resume must complete it
    // with the same verified pane, without ever displacing a known attempt.
    const row = { key: { repo, iid: 1 }, agentId: id, responseId: id, mrUrl };
    if (id === 'b') {
      expect(() => store.register({ ...row, agentId: 'missing', resume: true })).toThrow();
      store.register({ ...row, resume: true });
      expect(() => store.register({ ...row, responseId: 'other', resume: true })).toThrow();
    } else store.register(row);
  }
  expect(() => store.active('a')).toThrow();
  expect(store.active('b').sessionId).toBe('b');
  expect(() => store.active('c', 'b')).toThrow();
  const current = store.active('c', 'c');
  const registration = { key: current.key, responseId: 'c', agentId: 'c', mrUrl: current.mrUrl };
  store.retire('c');
  expect(store.project(current.key).latestResponseId).toBe('c');
  expect(store.project(current.key).responseId).toBeUndefined();
  expect(() => store.register(registration)).toThrow();
  expect(() => store.register({ ...registration, responseId: 'unknown', resume: true })).toThrow();
  expect(() => store.register({ ...registration, agentId: 'a', responseId: 'a', resume: true })).toThrow();
  store.register({ ...registration, resume: true });
  expect(store.active('c', 'c').agentId).toBe('c');
  db.close();
});
