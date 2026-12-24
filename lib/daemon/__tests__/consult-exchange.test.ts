import { expect, test } from 'bun:test';

import type { Discussion } from '../../../packages/rt-client/src/index.ts';
import { insertAgent, openStateDb, signIn } from '../../state/index.ts';
import { attemptStore } from '../../state/mr-consult.ts';
import { setOwner } from '../../state/mr-owner.ts';
import { exchange } from '../consult/exchange.ts';
import { reviewScope } from '../consult/scope.ts';

test('a restarted exchange shares one DM, ACK and validated answer', async () => {
  const db = openStateDb(':memory:');
  const store = attemptStore(db);
  const repo = 'remote:github.com%2Fx%2Fy',
    mrUrl = 'https://github.com/x/y/pull/1';
  const key = { repo, iid: 1 };
  const a = signIn({ sessionId: 'a' }, db)!,
    b = signIn({ sessionId: 'b' }, db)!;
  insertAgent(
    {
      repo,
      id: 'agent',
      sessionId: 'a',
      subject: 'mr:' + mrUrl,
      provider: 'claude',
      surface: 'herdr',
      cwd: '/tmp',
      createdAt: 1,
    },
    db
  );
  const attempt = store.register({ key, mrUrl, agentId: 'agent', responseId: 'run' });
  const scope = reviewScope('head', 'me', [
    { id: 't', notes: [{ id: 2, author: { username: 'john' }, body: 'missing test' }] } as Discussion,
  ]);
  store.save({ ...attempt, active: true, round: 1, scope });
  setOwner(key, { handle: b.handle, name: b.name }, 0, db);
  const input = {
    responseId: 'run',
    revision: scope.revision,
    rows: [
      {
        threadId: 't',
        comment: 'missing test',
        action: 'fix' as const,
        verdict: 'fix',
        reason: 'add coverage',
      },
    ],
  };
  const events: string[] = [];
  const start = () =>
    exchange(db, store, {
      human: 'operator',
      notify: () => events.push('dm'),
      receipt: () => events.push('ack'),
      changed: () => {},
    });
  const id = start().begin(input, 'a', a.handle).consultationId;
  expect(start().begin(input, 'a', a.handle).consultationId).toBe(id);
  expect(store.acceptsGate('run', 'mr:' + mrUrl, 'respond-plan', id)).toBe(false);
  start().send(id);
  start().send(id);
  expect(() => start().open(id, 'a')).toThrow();
  expect(start().open(id, 'b').rows).toEqual(input.rows);
  start().open(id, 'b');
  expect(events).toEqual(['dm', 'ack']);
  expect(start().get(id).result).toMatchObject({ status: 'waiting', phase: 'acknowledged' });
  expect(() => start().answer(id, 'a', { agreeAll: true })).toThrow();
  expect(() =>
    start().answer(id, 'b', { agreeRest: true, exceptions: [{ threadId: 'foreign', reason: 'no' }] })
  ).toThrow();
  start().answer(id, 'b', { agreeAll: true });
  expect(store.acceptsGate('run', 'mr:' + mrUrl, 'respond-plan', id)).toBe(true);
  expect(store.acceptsGate('run', 'mr:' + mrUrl, 'respond-plan', 'other')).toBe(false);
  expect(store.acceptsGate('run', 'mr:' + mrUrl, 'respond-post')).toBe(true);
  const changed = input.rows.map(row => ({ ...row, reason: 'different assessment' }));
  expect(() => start().begin({ ...input, rows: changed }, 'a', a.handle)).toThrow();
  expect(start().get(id).result.next).toBe('reconcile');
  expect(() => start().answer(id, 'b', { agreeAll: true })).toThrow();
  expect(db.query('SELECT COUNT(*) n FROM chat_messages').get()).toEqual({ n: 2 });
  start().save({
    ...start().get(id),
    result: { status: 'stale', consultationId: id, next: 'reassess', reason: 'feedback_changed' },
  });
  expect(() => start().late(id, 'b', { agreeAll: true })).toThrow();
  const second = { ...input, revision: reviewScope('head', 'me', [], undefined, 2).revision };
  store.save({ ...store.active('run'), scope: { ...scope, revision: second.revision }, request: undefined });
  expect(store.acceptsGate('run', 'mr:' + mrUrl, 'respond-plan', id)).toBe(false);
  const original = start().begin(second, 'a', a.handle).consultationId;
  start().send(original);
  start().open(original, 'b');
  start().answer(original, 'b', { agreeRest: true, exceptions: [{ threadId: 't', reason: 'stack' }] });
  const child = start().begin({ ...second, parent: original }, 'a', a.handle).consultationId;
  expect(start().begin(second, 'a', a.handle).consultationId).toBe(original);
  expect(start().history(original).result.status).toBe('answered');
  expect(() => start().begin({ ...second, parent: child }, 'a', a.handle)).toThrow();
  expect(start().begin({ ...second, parent: original }, 'a', a.handle).consultationId).toBe(child);
  expect(() => start().begin({ ...second, parent: original, rows: changed }, 'a', a.handle)).toThrow();
  expect(() => start().begin({ ...second, rows: changed }, 'a', a.handle)).toThrow();
  start().send(child);
  start().open(child, 'b');
  store.retire('run');
  expect(start().late(child, 'b', { agreeAll: true })).toEqual({ accepted: false });
  expect(db.query('SELECT COUNT(*) n FROM chat_messages').get()).toEqual({ n: 6 });
  db.close();
});
