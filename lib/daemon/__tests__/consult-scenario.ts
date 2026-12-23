import pino from 'pino';

import type { Commands } from '../../../packages/rt-client/src/index.ts';
import { insertAgent, openStateDb, signIn } from '../../state/index.ts';
import { setOwner } from '../../state/mr-owner.ts';
import { consultHandlers } from '../handlers/mr-consult.ts';

// Keep the forge and terminal offline. Restart only the handler set, with the same durable state.
export async function scenario(host = 'github.com') {
  const db = openStateDb(':memory:');
  const repo = 'remote:' + host + '%2Fx%2Fy';
  const senders = new Map<string, ReturnType<typeof signIn>>();
  const owner = signIn({ sessionId: 'owner' }, db)!;
  const caller = { sessionId: 'author' };
  const recipient = { sessionId: 'owner' };
  const notified: number[] = [],
    acks: number[] = [],
    wakes: string[] = [],
    launches: string[] = [];
  let live = false,
    drop = false;
  const discussions = ['T1', 'T2', 'other'].map((id, i) => ({
    id,
    notes: [
      {
        id: i + 1,
        author: { username: i === 2 ? 'other' : 'renee' },
        body: 'comment ' + id,
      },
    ],
  }));
  const reject = async () => ({ ok: false as const, error: 'unexpected' });
  function restart() {
    return consultHandlers(
      db,
      async () => ({
        ok: true,
        data: {
          mr: { sha: 'head', author: { username: 'me' } },
        } as Commands['mr:get']['data'],
      }),
      async () => ({
        ok: true,
        data: { discussions } as Commands['discussions:refresh']['data'],
      }),
      {
        log: pino({ level: 'silent' }),
        chains: new Map(),
        emitEvent: () => {},
        ensureCaller: async ({ sessionId }) => senders.get(sessionId)!,
        'agent:resume': reject,
        'agent:adopt': reject,
        'chat:sign-in': reject,
        'inbox:probe': reject,
        'inbox:ring': async ({ text }) => {
          if (drop) {
            drop = false;
            return { ok: true, data: { delivered: false, reason: 'failed' } };
          }
          wakes.push(text);
          return { ok: true, data: { delivered: true } };
        },
      },
      {
        transport: {
          probe: async () => (live ? 'live' : 'closed'),
          launch: async session => {
            launches.push(session);
            live = true;
          },
          restore: async () => {
            throw Error('unexpected restore');
          },
        },
        chat: {
          human: 'operator',
          notify: (_room, _handle, id) => notified.push(id),
          receipt: ({ messageId }) => acks.push(messageId),
        },
      }
    );
  }
  const service = restart();
  async function register(iid: number, own = true) {
    const mrUrl = 'https://' + host + '/x/y/' + (host === 'github.com' ? 'pull/' : '-/merge_requests/') + iid;
    const key = { repo, iid },
      agentId = 'agent-' + iid,
      responseId = 'response-' + iid;
    const caller = { sessionId: iid === 1 ? 'author' : 'author-' + iid };
    senders.set(caller.sessionId, signIn(caller, db));
    insertAgent(
      {
        repo,
        id: agentId,
        sessionId: caller.sessionId,
        subject: 'mr:' + mrUrl,
        provider: 'claude',
        surface: 'herdr',
        cwd: '/tmp',
        createdAt: 1,
      },
      db
    );
    if (own) setOwner(key, { handle: owner.handle, name: owner.name }, 0, db);
    const registration = { key, agentId, responseId, mrUrl, person: 'renee' };
    const h = service.handlers;
    const registered = await h['consult:register'](registration);
    if (!registered.ok) throw Error(registered.error);
    const scope = await h['consult:scope']({ responseId, round: 1 });
    if (!scope.ok) throw Error(scope.error);
    const input = {
      responseId,
      revision: scope.data.revision,
      rows: scope.data.threads.map(t => ({
        threadId: t.id,
        comment: t.notes[0]!.body,
        verdict: 'pushback',
        action: 'reply' as const,
        reason: 'check evidence',
        draft: 'original',
      })),
    };
    const result = await h['consult:begin']({ caller, input });
    if (!result.ok) throw Error(result.error);
    return {
      key,
      caller,
      registration,
      input,
      ref: { consultationId: result.data.consultationId },
      result: result.data,
    };
  }
  return {
    db,
    owner,
    caller,
    recipient,
    service,
    restart,
    notified,
    acks,
    wakes,
    launches,
    register,
    discussions,
    dropNext: () => {
      drop = true;
    },
  };
}
