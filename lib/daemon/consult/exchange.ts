import { isDeepStrictEqual } from 'node:util';
import type { Database } from 'bun:sqlite';

import type { Assessment, ConsultResult, OwnerReply } from '../../../packages/rt-client/src/mr-consult.ts';
import { ackMessage, postMessage } from '../../state/chat-store.ts';
import { dmRoomFor } from '../../state/dm-store.ts';
import { fixedIdentityRefusal, getIdentity } from '../../state/identity-store.ts';
import { getKvValue, setKvValueCritical } from '../../state/kv-blob.ts';
import type { AttemptStore, Request, Response } from '../../state/mr-consult.ts';
import { readOwner } from '../../state/mr-owner.ts';
import { assertSessionSignedIn } from '../../state/presence-store.ts';

interface Effects {
  human: string;
  notify: (room: string, handle: string, id: number) => void;
  receipt: (args: { author: string; acker: string; messageId: number; body: string }) => void;
  changed: () => void;
}

export function validateAssessment(a: Response, input: Assessment, history: (id: string) => Request) {
  if (!a.scope || a.scope.revision !== input.revision) throw Error('Read the current response scope first');
  const ids = new Set(a.scope.threads.map(t => t.id));
  const current = a.request;
  if (input.parent) {
    const prior = current?.input.parent === input.parent ? history(input.parent) : current;
    if (
      !prior ||
      prior.result.consultationId !== input.parent ||
      prior.input.parent ||
      prior.result.status !== 'answered' ||
      !('exceptions' in prior.result.reply) ||
      !input.rows.length
    )
      throw Error('No follow-up available');
    ids.clear();
    for (const item of prior.result.reply.exceptions) ids.add(item.threadId);
  }
  for (const row of input.rows) {
    if (
      !ids.delete(row.threadId) ||
      !row.comment.trim() ||
      !row.verdict.trim() ||
      !row.reason.trim() ||
      (row.action === 'reply' && !row.draft?.trim())
    )
      throw Error('Invalid or out-of-scope assessment');
  }
  if (!input.parent && ids.size) throw Error('Missing review threads');
}

export function exchange(db: Database, store: AttemptStore, effects: Effects) {
  function response(id: string) {
    if (!id) throw Error('Missing consultation id');
    const a = store.active(getKvValue('consult-index', id, '', db));
    if (a.request?.result.consultationId !== id) throw Error('Superseded consultation');
    return a;
  }
  function get(id: string) {
    return response(id).request!;
  }
  function current(id: string, sessionId?: string) {
    const a = response(id),
      r = a.request!;
    if (
      !r.owner ||
      r.result.status !== 'waiting' ||
      r.version !== readOwner(a.key, db).version ||
      r.input.revision !== a.scope?.revision
    )
      throw Error('Inactive consultation');
    if (
      sessionId !== undefined &&
      (!sessionId ||
        getIdentity(r.owner, db)?.sessionId !== sessionId ||
        assertSessionSignedIn(sessionId, db).handle !== r.owner)
    )
      throw Error('Only the assigned owner can open or answer');
    return r;
  }
  function history(id: string) {
    const r = getKvValue<Request | null>('consult-history', id, null, db);
    if (!r) throw Error('Unknown consultation');
    return r;
  }
  function record(r: Request) {
    if (!setKvValueCritical('consult-history', r.result.consultationId, r, db))
      throw Error('Cannot record consultation');
  }
  function save(r: Request) {
    const a = response(r.result.consultationId);
    db.transaction(() => {
      const next = { ...r, event: r.event + 1 };
      record(next);
      store.save({ ...a, request: next });
    })();
  }
  function begin(
    input: Assessment,
    sessionId: string,
    sender?: string,
    initial?: ConsultResult
  ): ConsultResult {
    const a = store.active(input.responseId, sessionId);
    const { owner, version } = readOwner(a.key, db);
    const prior = a.request;
    validateAssessment(a, input, history);
    if (input.parent && prior?.version !== version) throw Error('Owner changed during follow-up');
    if (
      prior &&
      prior.version === version &&
      prior.input.revision === input.revision &&
      (prior.input.parent === input.parent || !input.parent)
    ) {
      const saved = !input.parent && prior.input.parent ? history(prior.input.parent) : prior;
      if (!isDeepStrictEqual(saved.input.rows, input.rows))
        throw Error('Assessment changed. Capture a new round before consulting again.');
      return saved.result;
    }
    const consultationId = crypto.randomUUID();
    const base = { consultationId, owner: owner?.name };
    const reason = !input.rows.length ? 'no_feedback' : !owner ? 'no_owner' : undefined;
    const result: ConsultResult = initial
      ? { ...initial, ...base }
      : reason
        ? { ...base, status: 'skipped', next: 'continue', reason }
        : !sender ||
            sender === owner?.handle ||
            getIdentity(sender, db)?.sessionId !== sessionId ||
            fixedIdentityRefusal(sender) ||
            !owner ||
            fixedIdentityRefusal(owner.handle)
          ? {
              ...base,
              status: 'failed',
              next: 'continue',
              reason: 'identity_unavailable',
              explanation: 'No distinct signed-in responder',
            }
          : { ...base, status: 'waiting', phase: 'resuming', next: 'wait' };
    db.transaction(() => {
      if (!setKvValueCritical('consult-index', consultationId, a.responseId, db))
        throw Error('Cannot index consultation');
      const request = {
        input,
        sender,
        version,
        owner: owner?.handle,
        result,
        event: (prior?.event ?? 0) + 1,
      };
      record(request);
      store.save({ ...a, request });
    }).immediate();
    effects.changed();
    return result;
  }
  function dm(from: string, to: string, body: string, quiet = false) {
    if (!getIdentity(from, db)?.sessionId || !getIdentity(to, db)?.sessionId || !effects.human)
      throw Error('Cannot resolve private chat');
    const { room } = dmRoomFor(from, to, effects.human, db);
    const post = postMessage({ room, handle: from, mentions: [to], body, quiet }, db);
    if (!post) throw Error('Chat delivery failed');
    return { room, id: post.id };
  }
  function send(id: string) {
    const r = current(id);
    if (r.messageId) return;
    const to = r.owner!;
    const a = response(id);
    if (assertSessionSignedIn(getIdentity(to, db)!.sessionId!, db).handle !== to)
      throw Error('Identity changed');
    const message = db
      .transaction(() => {
        const post = dm(
          r.sender!,
          to,
          'Owner consultation for ' +
            a.mrUrl +
            '. Immediately call consult_open({consultationId:"' +
            id +
            '"}) to acknowledge and read. Then use consult_reply. Do not act on the MR.'
        );
        save({
          ...r,
          messageId: post.id,
          result: { ...r.result, status: 'waiting', next: 'wait', phase: 'sent' },
        });
        return post;
      })
      .immediate();
    effects.notify(message.room, to, message.id);
    effects.changed();
  }
  function open(id: string, sessionId: string) {
    if (!sessionId) throw Error('Missing owner session');
    const r = current(id, sessionId);
    if (!r.messageId) throw Error('Request has not been sent');
    const messageId = r.messageId,
      handle = r.owner!;
    const ack = db
      .transaction(() => {
        const ack = ackMessage({ messageId, handle }, db);
        if (!ack.ok) throw Error('Cannot acknowledge request');
        if (r.result.status === 'waiting' && r.result.phase !== 'acknowledged')
          save({ ...r, result: { ...r.result, phase: 'acknowledged' } });
        return ack;
      })
      .immediate();
    if (!ack.already) effects.receipt({ messageId, acker: handle, author: ack.author, body: ack.body });
    effects.changed();
    return r.input;
  }
  function answer(id: string, sessionId: string, reply: OwnerReply) {
    if (!sessionId) throw Error('Missing owner session');
    const r = current(id, sessionId);
    if (r.result.status !== 'waiting' || r.result.phase !== 'acknowledged')
      throw Error('Open the request before answering');
    const ids = new Set(r.input.rows.map(row => row.threadId));
    if (
      'exceptions' in reply &&
      (!reply.exceptions.length || reply.exceptions.some(x => !ids.delete(x.threadId) || !x.reason.trim()))
    )
      throw Error('Expected unique in-scope exceptions');
    const result: ConsultResult = {
      consultationId: id,
      owner: r.result.owner,
      status: 'answered',
      next: 'reconcile',
      reply,
    };
    db.transaction(() => {
      // Keep the answer in private history. The typed inbox result is the sole wake.
      dm(r.owner!, r.sender!, JSON.stringify(result), true);
      save({ ...r, result, answered: true, wake: true });
    }).immediate();
    effects.changed();
    return result;
  }
  function late(id: string, sessionId: string, reply: OwnerReply) {
    const r = history(id);
    if (
      !r.owner ||
      !sessionId ||
      !r.sender ||
      !r.messageId ||
      r.answered ||
      getIdentity(r.owner, db)?.sessionId !== sessionId ||
      assertSessionSignedIn(sessionId, db).handle !== r.owner ||
      !db.query('SELECT 1 FROM chat_acks WHERE message_id=? AND handle=?').get(r.messageId, r.owner)
    )
      throw Error('No open request for this owner');
    const ids = new Set(r.input.rows.map(row => row.threadId));
    if ('exceptions' in reply && reply.exceptions.some(x => !ids.delete(x.threadId)))
      throw Error('Invalid exceptions');
    db.transaction(() => {
      if (getKvValue('consult-late', id, false, db)) return;
      dm(r.owner!, r.sender!, JSON.stringify({ consultationId: id, late: true, reply }), true);
      if (!setKvValueCritical('consult-late', id, true, db)) throw Error('Cannot record late answer');
    }).immediate();
    return { accepted: false };
  }
  return { begin, response, get, current, save, send, open, answer, history, late };
}
