import { writeFileSync } from 'node:fs';
import { expect, test } from 'bun:test';

import { readChatSession, sessionFilePath } from '../../chat-session.ts';
import { openStateDb, presenceForSession } from '../../state/index.ts';
import { claimOwner, readOwner, setOwner } from '../../state/mr-owner.ts';
import { createChatHandlers } from '../handlers/chat.ts';
import { callerResolver } from '../handlers/mr-owner.ts';

const key = { repo: 'remote:github.com%2Fexample%2Frepo', iid: 41 };
test('stack creation signs in once without a room and preserves existing presence', async () => {
  const db = openStateDb(':memory:');
  const chat = createChatHandlers({
    db,
    emitEvent: () => 0,
    inboxDeps: { resolve: () => null, deliver: async () => ({ ok: true }) },
  });
  const calls: unknown[] = [];
  const resolve = callerResolver(db, async p => {
    calls.push(p);
    await Bun.sleep(1);
    return chat['chat:sign-in'](p);
  });
  const caller = { sessionId: crypto.randomUUID(), pane: 'p1' };
  const owners = await Promise.all(Array.from({ length: 10 }, () => resolve(caller, true)));
  expect(new Set(owners.map(o => o.handle)).size).toBe(1);
  expect(calls).toEqual([{ ...caller, noRoom: true }]);
  expect(readChatSession(caller.sessionId)?.handle).toBe(owners[0]!.handle);
  const before = presenceForSession(caller.sessionId, db);
  expect(await resolve(caller, false)).toEqual(owners[0]!);
  expect(presenceForSession(caller.sessionId, db)).toEqual(before);
  await expect(resolve({ ...caller, sessionId: 'fork' }, true)).rejects.toThrow();
  const broken = crypto.randomUUID();
  writeFileSync(sessionFilePath(broken), '{');
  await expect(resolve({ sessionId: broken }, true)).rejects.toThrow();
  expect(calls).toHaveLength(1);
  db.close();
});

test('clearing persists against delayed auto claims and stale operator edits', () => {
  const db = openStateDb(':memory:');
  const owner = { handle: 'remy.123', name: 'remy' };
  expect(claimOwner(key, owner, db)).toBe('claimed');
  expect(claimOwner(key, owner, db)).toBe('unchanged');
  expect(claimOwner(key, { ...owner, handle: 'remy.456' }, db)).toBe('held');
  setOwner(key, null, 1, db);
  expect(claimOwner(key, owner, db)).toBe('held');
  expect(readOwner(key, db)).toEqual({ owner: null, version: 2 });
  expect(() => setOwner(key, owner, 1, db)).toThrow();
  expect(claimOwner(key, owner, db, true)).toBe('claimed');
  db.close();
});
