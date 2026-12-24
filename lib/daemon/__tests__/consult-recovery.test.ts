import { expect, test } from 'bun:test';

import { openStateDb, signIn, signOut } from '../../state/index.ts';
import { ownerRecovery } from '../consult/recovery.ts';

test('two MRs share one recovery, then a live sign-out prevents another launch', async () => {
  const db = openStateDb(':memory:');
  const owner = signIn({ sessionId: 'bound' }, db)!;
  let live = false;
  const launches: string[] = [];
  const recover = ownerRecovery(db, {
    probe: async () => (live ? 'live' : 'closed'),
    launch: async id => {
      launches.push(id);
      live = true;
    },
    restore: async () => {
      throw Error('already signed in');
    },
  });
  const args = { handle: owner.handle, repo: 'remote:x', valid: () => true, mark: () => {} };
  expect(await Promise.all([recover(args), recover(args)])).toEqual(['bound', 'bound']);
  expect(launches).toEqual(['bound']);
  signOut('bound', Date.now(), db);
  await expect(recover(args)).rejects.toThrow('owner_signed_out');
  await expect(recover({ ...args, recoveryAt: 1 })).rejects.toThrow('owner_signed_out');
  expect(launches).toEqual(['bound']);
  db.close();
});
test('a live sign-out during launch cannot be reversed by recovery', async () => {
  const db = openStateDb(':memory:');
  const owner = signIn({ sessionId: 'owner' }, db)!;
  let live = false;
  const recover = ownerRecovery(db, {
    probe: async () => (live ? 'live' : 'closed'),
    launch: async id => {
      signOut(id, Date.now(), db);
      live = true;
    },
    restore: async () => {
      throw Error('unexpected restore');
    },
  });
  await expect(
    recover({ handle: owner.handle, repo: 'remote:x', valid: () => true, mark: () => {} })
  ).rejects.toThrow('owner_signed_out');
  db.close();
});

test('a failed probe never launches and a restart never repeats a recorded launch', async () => {
  const db = openStateDb(':memory:');
  const owner = signIn({ sessionId: 'bound' }, db)!;
  let calls = 0;
  const args = { handle: owner.handle, repo: 'remote:x', valid: () => true, mark: () => {}, recoveryAt: 1 };
  for (const state of ['unknown', 'closed'] as const) {
    const recover = ownerRecovery(db, {
      probe: async () => state,
      launch: async () => {
        calls++;
      },
      restore: async () => {},
    });
    await expect(recover(args)).rejects.toThrow();
  }
  expect(calls).toBe(0);
  db.close();
});
test('a blocked startup is bounded', async () => {
  const db = openStateDb(':memory:');
  const owner = signIn({ sessionId: 'bound' }, db)!;
  const recover = ownerRecovery(db, {
    budget: 10,
    probe: async () => {
      await Bun.sleep(50);
      return 'unknown';
    },
    launch: async () => {},
    restore: async () => {},
  });
  await expect(
    recover({ handle: owner.handle, repo: 'remote:x', valid: () => true, mark: () => {} })
  ).rejects.toThrow('resume_failed');
  db.close();
}, 200);
test('retiring one MR during launch leaves the second waiting for its own owner', async () => {
  const db = openStateDb(':memory:');
  const owner = signIn({ sessionId: 'bound' }, db)!;
  let live = false,
    valid = true;
  const recover = ownerRecovery(db, {
    probe: async () => (live ? 'live' : 'closed'),
    launch: async () => {
      valid = false;
      live = true;
    },
    restore: async () => {},
  });
  const route = { handle: owner.handle, repo: 'remote:x', valid: () => true, mark: () => {} };
  const both = await Promise.allSettled([recover({ ...route, valid: () => valid }), recover(route)]);
  expect(both[1]!.status).toBe('fulfilled');
  db.close();
});
test('recorded recovery restores pruned presence and rejects a handoff during the probe', async () => {
  const db = openStateDb(':memory:');
  const owner = signIn({ sessionId: 'bound' }, db)!;
  db.run('DELETE FROM chat_presence');
  const route = {
    handle: owner.handle,
    repo: 'remote:x',
    valid: () => true,
    mark: () => {},
    recoveryAt: Date.now(),
  };
  let transfer = false;
  const recover = ownerRecovery(db, {
    probe: async () => {
      if (transfer)
        (await import('../../state/identity-store.ts')).bindIdentitySession(owner.handle, 'new', db);
      return 'live';
    },
    launch: async () => {
      throw Error('unexpected launch');
    },
    restore: async (sessionId, continueId) => {
      signIn({ sessionId, continueId }, db);
    },
  });
  expect(await recover(route)).toBe('bound');
  transfer = true;
  await expect(recover(route)).rejects.toThrow('identity_mismatch');
  db.close();
});
