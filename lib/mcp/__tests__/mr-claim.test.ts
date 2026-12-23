import { expect, test } from 'bun:test';

import { finishCreate } from '../mr-claim.ts';

const key = { repo: 'remote:x', iid: 41 };
test('partial creation claims by iid and retains success if ownership fails', async () => {
  const calls: unknown[] = [];
  const created = { iid: 41, url: null, squashApplied: false };
  const result = await finishCreate(key, { sessionId: 'a' }, created, async payload => {
    calls.push(payload);
    throw Error('offline');
  });
  expect(result).toMatchObject(created);
  expect(result.ownerWarning).toContain('offline');
  expect(calls).toEqual([{ key, caller: { sessionId: 'a' }, created: true }]);
  expect((await finishCreate(key, null, created)).ownerWarning).toBeTruthy();
});
