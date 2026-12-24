import { expect, test } from 'bun:test';
import pino from 'pino';

import type { Commands } from '../../../packages/rt-client/src/index.ts';
import { insertAgent, openStateDb, signIn, signOut } from '../../state/index.ts';
import { setOwner } from '../../state/mr-owner.ts';
import { consultHandlers } from '../handlers/mr-consult.ts';
import { scenario } from './consult-scenario.ts';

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
  const wakes: string[] = [],
    attempted: unknown[] = [];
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
      'inbox:ring': async ({ text, deliveryId }) => {
        attempted.push(deliveryId);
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
    planScopeCurrent: service.planScopeCurrent,
    wakes,
    attempted,
    hold,
    sweep: service.sweep,
    unavailable: async () => {
      signOut('b', Date.now(), db);
      hold.resolve();
      await service.sweep();
    },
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
test('owner sign-out wakes once during a blocked probe and rejects a late owner', async () => {
  const { h, wakes, unavailable, caller, input, consultationId } = await fixture();
  expect(await h['consult:begin']({ caller, input })).toMatchObject({
    data: { consultationId, next: 'wait' },
  });
  await unavailable();
  expect(wakes).toHaveLength(1);
  expect(JSON.parse(wakes[0]!)).toMatchObject({
    consultationId,
    next: 'continue',
    reason: 'owner_signed_out',
  });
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
test('a gate check refreshes the head even after a terminal result', async () => {
  const f = await fixture();
  await f.unavailable();
  expect(await f.planScopeCurrent('run')).toBe(true);
  f.forged.sha = 'moved';
  expect(await f.planScopeCurrent('run')).toBe(false);
  f.disconnect();
  await expect(f.planScopeCurrent('run')).rejects.toThrow();
});
test('head movement during a wait returns reassess and never releases stale recommendations', async () => {
  const { h, forged, caller, consultationId, hold } = await fixture();
  forged.sha = 'updated';
  expect(await h['consult:begin']({ caller, input: { consultationId } })).toMatchObject({
    data: { next: 'reassess', reason: 'head_changed' },
  });
  hold.resolve();
});
test('a read outage after sign-out wakes triage instead of silently continuing', async () => {
  const { wakes, unavailable, disconnect, consultationId } = await fixture();
  disconnect();
  await unavailable();
  expect(JSON.parse(wakes[0]!)).toMatchObject({ consultationId, error: 'triage_read_failed' });
});
test('a dropped push is retried once by the next sweep', async () => {
  const { wakes, unavailable, sweep, consultationId, attempted } = await fixture(true);
  await unavailable();
  await sweep();
  await sweep();
  expect(wakes).toHaveLength(1);
  expect(attempted).toEqual([consultationId, consultationId]);
});
test('an explicit read after a lost receipt consumes the pending result', async () => {
  const { h, unavailable, caller, consultationId, sweep, wakes } = await fixture(true);
  await unavailable();
  expect(await h['consult:begin']({ caller, input: { consultationId } })).toMatchObject({
    data: { reason: 'owner_signed_out' },
  });
  await sweep();
  expect(wakes).toHaveLength(0);
});
test('a partial follow-up reroutes the complete original assessment on replacement', async () => {
  const f = await scenario();
  const { caller, recipient, db, service } = f,
    h = service.handlers;
  const { key, input, ref } = await f.register(1);
  await service.sweep();
  expect(input.rows.map(r => r.threadId)).toEqual(['T1', 'T2']);
  expect((await h['consult:open']({ caller: recipient, input: ref })).ok).toBe(true);
  const reply = { agreeRest: true, exceptions: [{ threadId: 'T2', reason: 'check docs' }] };
  expect((await h['consult:reply']({ caller: recipient, input: { ...ref, reply } })).ok).toBe(true);
  await service.sweep();
  const follow = await h['consult:begin']({
    caller,
    input: { ...input, rows: input.rows.slice(1), parent: ref.consultationId },
  });
  if (!follow.ok) throw Error(follow.error);
  await service.sweep();
  const second = { consultationId: follow.data.consultationId };
  const changed = signIn({ sessionId: 'c' }, db)!;
  setOwner(key, changed, 1, db);
  const retry = await h['consult:begin']({
    caller,
    input: { ...input, rows: input.rows.slice(0, 1), parent: ref.consultationId },
  });
  expect(retry.ok).toBe(false);
  expect((await h['consult:open']({ caller: recipient, input: second })).ok).toBe(false);
  await service.sweep();
  await service.sweep();
  const projection = await h['consult:project']({ keys: [key] });
  if (!projection.ok) throw Error(projection.error);
  const replacement = { consultationId: projection.data[0]!.result!.consultationId };
  expect(replacement).not.toEqual(second);
  expect(await h['consult:open']({ caller: { sessionId: 'c' }, input: replacement })).toMatchObject({
    data: input,
  });
  expect(f.notified).toHaveLength(3);
  db.close();
});

for (const host of ['github.com', 'gitlab.com'])
  test(
    host + ' keeps simultaneous MRs, restart, retirement, late answers and empty refresh isolated',
    async () => {
      const f = await scenario(host);
      const [a, b] = await Promise.all([f.register(1), f.register(2)]);
      await f.service.sweep();
      expect(f.launches).toEqual(['owner']);
      expect(f.notified).toHaveLength(2);
      const absent = await f.register(3, false);
      expect(absent.result).toMatchObject({ next: 'continue', reason: 'no_owner' });
      expect(f.notified).toHaveLength(2);
      for (const item of [a, b])
        expect(
          await f.service.handlers['consult:open']({ caller: f.recipient, input: item.ref })
        ).toMatchObject({ data: item.input });
      const service = f.restart(),
        h = service.handlers;
      const keys = [a.key, b.key];
      const caller = f.recipient;
      const reply = { agreeAll: true };
      expect(await h['consult:retire']({ responseId: a.input.responseId })).toMatchObject({ data: true });
      await service.sweep();
      const snapshot = await h['consult:project']({ keys });
      if (!snapshot.ok) throw Error(snapshot.error);
      expect(snapshot.data[0]!.result).toBeUndefined();
      expect(snapshot.data[1]!.result).toMatchObject({ phase: 'acknowledged' });
      expect(await h['consult:reply']({ caller, input: { ...a.ref, reply } })).toMatchObject({
        data: { accepted: false },
      });
      expect(await h['consult:project']({ keys })).toEqual(snapshot);
      f.dropNext();
      expect(await h['consult:reply']({ caller, input: { ...b.ref, reply } })).toMatchObject({
        data: { accepted: true },
      });
      await service.sweep();
      await service.sweep();
      expect(f.wakes.map(w => JSON.parse(w).consultationId)).toEqual([b.ref.consultationId]);
      expect(JSON.stringify(await h['consult:project']({ keys }))).not.toContain('agreeAll');
      signOut('owner', Date.now(), f.db);
      const signedOut = await f.register(4);
      await f.service.sweep();
      expect(await h['consult:begin']({ caller: signedOut.caller, input: signedOut.ref })).toMatchObject({
        data: { reason: 'owner_signed_out' },
      });
      f.discussions.length = 0;
      expect(await h['consult:begin']({ caller: b.caller, input: b.ref })).toMatchObject({
        data: { next: 'reassess' },
      });
      const responseId = b.input.responseId;
      const refresh = await h['consult:scope']({ responseId, round: 1 });
      if (!refresh.ok) throw Error(refresh.error);
      expect(refresh.data.threads).toEqual([]);
      expect(
        await h['consult:begin']({
          caller: b.caller,
          input: { responseId, revision: refresh.data.revision, rows: [] },
        })
      ).toMatchObject({ data: { reason: 'no_feedback' } });
      expect(f.launches).toHaveLength(1);
      expect(f.notified).toHaveLength(2);
      f.db.close();
    }
  );
