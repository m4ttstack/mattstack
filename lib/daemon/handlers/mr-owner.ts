import type { Database } from 'bun:sqlite';

import type { Caller, Owner, OwnerCommands } from '../../../packages/rt-client/src/mr-consult.ts';
import { isValidSessionId, verifiedChatSession, writeChatSession } from '../../chat-session.ts';
import { fixedIdentityRefusal, getIdentity } from '../../state/identity-store.ts';
import { claimOwner, readOwner, setOwner } from '../../state/mr-owner.ts';
import { presenceForSession, signedInPresenceForPane } from '../../state/presence-store.ts';
import type { TypedHandlers } from './types.ts';

export function localAgent(handle: string, db: Database): Owner {
  const id = getIdentity(handle, db);
  if (!id?.sessionId || fixedIdentityRefusal(handle)) throw Error('Select a local chat agent');
  return { handle, name: id.name };
}

export function callerResolver(db: Database, signIn: TypedHandlers['chat:sign-in']) {
  const locks = new Map<string, Promise<void>>();
  return async function ensureCaller({ sessionId, pane }: Caller, allowSignIn: boolean): Promise<Owner> {
    if (!sessionId || !isValidSessionId(sessionId)) throw Error('Missing session identity');
    const previous = locks.get(sessionId);
    let release!: () => void;
    const lock = new Promise<void>(resolve => {
      release = resolve;
    });
    locks.set(sessionId, lock);
    try {
      await previous;
      const current = presenceForSession(sessionId, db);
      const occupant = pane && signedInPresenceForPane(pane, db);
      const file = verifiedChatSession(sessionId);
      if (occupant && occupant.sessionId !== sessionId) throw Error('Ambiguous chat pane');
      if (file && file.handle !== current?.handle) throw Error('Chat binding changed');
      if (current && current.signedOutAt === undefined) {
        if (getIdentity(current.handle, db)?.sessionId !== sessionId) throw Error('Chat identity changed');
        return localAgent(current.handle, db);
      }
      if (!allowSignIn) throw Error('Sign into chat first');
      const res = await signIn({ sessionId, pane, noRoom: true });
      if (!res.ok) throw Error(res.error);
      const { handle, name, baseHandle } = res.data;
      if (getIdentity(handle, db)?.sessionId !== sessionId) throw Error('Chat identity changed');
      writeChatSession({ sessionId, handle, name, baseHandle, signedInAt: Date.now() });
      return { handle, name };
    } finally {
      release();
      if (locks.get(sessionId) === lock) locks.delete(sessionId);
    }
  };
}

export async function result<T>(run: () => T | Promise<T>) {
  try {
    return { ok: true as const, data: await run() };
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
  }
}

// Socket input is unknown. Keep the catalog's payload type inside the handler.
export function command<T, R>(run: (payload: T) => R | Promise<R>) {
  return (raw: unknown) => result(() => run(raw as T));
}

export function ownerHandlers(
  db: Database,
  resolve: ReturnType<typeof callerResolver>,
  emit: (topic: string, payload: unknown) => void
) {
  return {
    'mr-owner:get': command((key: OwnerCommands['mr-owner:get']['payload']) => readOwner(key, db)),
    'mr-owner:claim': command(
      async ({ key, caller, created }: OwnerCommands['mr-owner:claim']['payload']) => {
        readOwner(key, db);
        const owner = await resolve(caller, created === true);
        const change = claimOwner(key, owner, db, !created);
        if (change === 'held') throw Error('The operator has already assigned or cleared this MR');
        if (change === 'claimed') emit('mr-consult/changed', key);
        return readOwner(key, db);
      }
    ),
    'mr-owner:set': command(({ key, handle, version }: OwnerCommands['mr-owner:set']['payload']) => {
      const a = setOwner(key, handle === null ? null : localAgent(handle, db), version, db);
      emit('mr-consult/changed', key);
      return a;
    }),
  };
}
