import { expect, test } from 'bun:test';
import pino from 'pino';

import type { Commands } from '../../../packages/rt-client/src/index.ts';
import { insertAgent, openStateDb, signIn } from '../../state/index.ts';
import { setOwner } from '../../state/mr-owner.ts';
import { consultHandlers } from '../handlers/mr-consult.ts';

async function fixture(drop = false) {
  const db = openStateDb(':memory:');
  const repo = 'remote:github.com%2Fx%2Fy',
    mrUrl = 'https://github.com/x/y/pull/1',
    key = { repo, iid: 1 };
  const sender = signIn({ sessionId: 'a' }, db)!,
    owner = signIn({ sessionId: 'b' }, db)!;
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
  setOwner(key, { handle: owner.handle, name: owner.name }, 0, db);
  const wakes: string[] = [];
  const hold = Promise.withResolvers<void>();
  let offline = false;
  const forged = { sha: 'h', author: { username: 'me' } };
  const reject = async () => ({ ok: false as const, error: 'refused' });
  const service = consultHandlers(
    db,
    async () => (offline ? reject() : { ok: true, data: { mr: forged } as Commands['mr:get']['data'] }),
    async () => ({
      ok: true,
      data: {
        discussions: [{ id: 't', notes: [{ id: 1, author: { username: 'j' }, body: 'test' }] }],
      } as Commands['discussions:refresh']['data'],
    }),
    {
      ensureCaller: async () => sender,
      log: pino({ level: 'silent' }),
      chains: new Map(),
      emitEvent: () => {},
      'agent:resume': reject,
      'agent:adopt': reject,
      'chat:sign-in': reject,
      'inbox:probe': async () => {
        await hold.promise;
        return { ok: true, data: { reachable: true } };
      },
      'inbox:ring': async ({ text }) => {
        if (drop) {
          drop = false;
          return { ok: true, data: { delivered: false, reason: 'failed' } };
        }
        wakes.push(text);
        return { ok: true, data: { delivered: true } };
      },
    }
  );
  const h = service.handlers;
  await h['consult:register']({ responseId: 'run', agentId: 'agent', mrUrl, key });
  const scope = await h['consult:scope']({ responseId: 'run', round: 1 });
  if (!scope.ok) throw Error(scope.error);
  const caller = { sessionId: 'a' };
  const input = {
    responseId: 'run',
    revision: scope.data.revision,
    rows: [{ threadId: 't', comment: 'test', action: 'fix', verdict: 'fix', reason: 'fix it' }],
  };
  const start = await h['consult:begin']({ caller, input });
  if (!start.ok) throw Error(start.error);
  return {
    h,
    wakes,
    hold,
    sweep: service.sweep,
    db,
    key,
    disconnect: () => {
      offline = true;
    },
    forged,
    caller,
    input,
    consultationId: start.data.consultationId,
  };
}
test('bypass wakes once even during a blocked probe and rejects a late owner', async () => {
  const { h, wakes, hold, caller, input, consultationId } = await fixture();
  expect(await h['consult:begin']({ caller, input })).toMatchObject({
    data: { consultationId, next: 'wait' },
  });
  expect(await h['consult:proceed']({ responseId: 'run', consultationId })).toMatchObject({
    data: { reason: 'operator_bypass' },
  });
  await Bun.sleep(5);
  expect(wakes).toHaveLength(1);
  hold.resolve();
  expect(
    (
      await h['consult:reply']({
        caller: { sessionId: 'b' },
        input: { consultationId, reply: { agreeAll: true } },
      })
    ).ok
  ).toBe(false);
  await Bun.sleep(5);
  expect(wakes).toHaveLength(1);
});
test('head movement during a wait returns reassess and never releases stale recommendations', async () => {
  const { h, forged, caller, consultationId, hold } = await fixture();
  forged.sha = 'updated';
  expect(await h['consult:begin']({ caller, input: { consultationId } })).toMatchObject({
    data: { next: 'reassess', reason: 'head_changed' },
  });
  hold.resolve();
});
test('a read outage during bypass wakes triage rather than silently continuing', async () => {
  const { h, wakes, hold, disconnect, consultationId } = await fixture();
  disconnect();
  await h['consult:proceed']({ responseId: 'run', consultationId });
  await Bun.sleep(5);
  expect(JSON.parse(wakes[0]!)).toMatchObject({ consultationId, error: 'triage_read_failed' });
  hold.resolve();
});
test('a dropped push is retried once by the next sweep', async () => {
  const { h, wakes, hold, sweep, consultationId } = await fixture(true);
  await h['consult:proceed']({ responseId: 'run', consultationId });
  await Bun.sleep(5);
  hold.resolve();
  await sweep();
  await sweep();
  expect(wakes).toHaveLength(1);
});
test('a partial follow-up reroutes the complete original assessment on replacement', async () => {
  const { db, key, sweep, hold, consultationId } = await fixture();
  const { attemptStore } = await import('../../state/mr-consult.ts');
  const store = attemptStore(db);
  const a = store.active('run');
  const next = signIn({ sessionId: 'c' }, db)!;
  store.save({
    ...a,
    request: { ...a.request!, input: { ...a.request!.input, rows: [], parent: consultationId } },
  });
  setOwner(key, next, 1, db);
  hold.resolve();
  await sweep();
  await sweep();
  expect(store.active('run').request?.owner).toBe(next.handle);
  expect(store.active('run').request?.input.rows).toHaveLength(1);
});
