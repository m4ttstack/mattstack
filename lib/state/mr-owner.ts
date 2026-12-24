import type { Database } from 'bun:sqlite';

import type { Assignment, MrKey, Owner } from '../../packages/rt-client/src/mr-consult.ts';
import { parseIdentity, serializeIdentity } from '../settings/identity.ts';
import { getIdentity } from './identity-store.ts';
import { getKvValue, setKvValueCritical } from './kv-blob.ts';

export function mrKey({ repo, iid }: MrKey) {
  const id = typeof repo === 'string' && parseIdentity(repo);
  if (!id || !id.id || serializeIdentity(id) !== repo || !Number.isSafeInteger(iid) || iid < 1)
    throw Error('Invalid MR identity');
  return JSON.stringify([repo, iid]);
}

export function readOwner(key: MrKey, db: Database): Assignment {
  const a = getKvValue<Assignment>('mr-owner', mrKey(key), { version: 0, owner: null }, db, e => {
    throw e;
  });
  if (a.owner) a.owner.name = getIdentity(a.owner.handle, db)?.name ?? a.owner.name;
  return a;
}

export function setOwner(key: MrKey, owner: Owner | null, version: number, db: Database) {
  return db
    .transaction(() => {
      if (readOwner(key, db).version !== version) throw Error('Owner changed. Refresh and try again.');
      // A cleared assignment is a tombstone. A delayed create cannot fill it.
      const next = { owner, version: version + 1 };
      if (!setKvValueCritical('mr-owner', mrKey(key), next, db)) throw Error('Could not save MR owner');
      return next;
    })
    .immediate();
}

export function claimOwner(key: MrKey, owner: Owner, db: Database, explicit = false) {
  return db
    .transaction(() => {
      const current = readOwner(key, db);
      if (current.owner?.handle === owner.handle) return 'unchanged';
      if (current.owner || (current.version && !explicit)) return 'held';
      setOwner(key, owner, current.version, db);
      return 'claimed';
    })
    .immediate();
}
