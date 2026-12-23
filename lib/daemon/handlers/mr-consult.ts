import type { Database } from 'bun:sqlite';
import type { Logger } from 'pino';

import type {
  Assessment,
  Caller,
  ConsultCommands,
  ConsultFailure,
  ConsultResult,
  Registration,
  ReviewScope,
} from '../../../packages/rt-client/src/mr-consult.ts';
import { consultSchemas } from '../../consult-schema.ts';
import { herdrRequest } from '../../herdr/client.ts';
import { getSetting } from '../../settings/resolve.ts';
import { pendingHandoffFor } from '../../state/chat-handoff.ts';
import { attemptStore, type Response } from '../../state/mr-consult.ts';
import { readOwner } from '../../state/mr-owner.ts';
import { exchange, validateAssessment } from '../consult/exchange.ts';
import { ownerRecovery, transport } from '../consult/recovery.ts';
import { scopeReader } from '../consult/scope.ts';
import { defaultInboxDeps, deliverAck, deliverSerialized } from './chat.ts';
import { command, type callerResolver } from './mr-owner.ts';
import type { TypedHandlers } from './types.ts';

type Payload<K extends keyof ConsultCommands> = ConsultCommands[K]['payload'];
type Deps = Pick<
  TypedHandlers,
  'agent:adopt' | 'agent:resume' | 'chat:sign-in' | 'inbox:probe' | 'inbox:ring'
> & {
  log: Logger;
  chains: Map<string, Promise<void>>;
  ensureCaller: ReturnType<typeof callerResolver>;
  emitEvent: (topic: string, payload: unknown) => void;
};

export function consultHandlers(
  db: Database,
  get: TypedHandlers['mr:get'],
  refresh: TypedHandlers['discussions:refresh'],
  deps: Deps,
  io?: {
    transport: ReturnType<typeof transport>;
    chat: Omit<Parameters<typeof exchange>[2], 'changed'>;
  }
) {
  const store = attemptStore(db);
  const readScope = scopeReader(get, refresh);
  const ensure = ownerRecovery(db, io?.transport ?? transport(db, deps));
  const changed = () => deps.emitEvent('mr-consult/changed', {});
  const ex = exchange(db, store, {
    get human() {
      return getSetting<string>('chat.humanHandle').value;
    },
    notify(room, handle, id) {
      deps.emitEvent('chat/' + room + '/msg', { id });
      void deliverSerialized(deps.chains, db, defaultInboxDeps, herdrRequest, deps.log, 1000, handle, {
        room,
        id,
        dm: true,
      }).catch(err => deps.log.warn({ err }, 'Consultation delivery pending'));
    },
    receipt(args) {
      void deliverAck(db, defaultInboxDeps, deps.log, args).catch(err =>
        deps.log.warn({ err }, 'Consultation receipt failed')
      );
    },
    ...io?.chat,
    changed,
  });
  function stale(a: Response, scope: ReviewScope, id: string): ConsultResult | undefined {
    if (scope.revision === a.scope?.revision) return;
    return {
      status: 'stale',
      next: 'reassess',
      consultationId: id,
      reason: scope.headSha === a.scope?.headSha ? 'feedback_changed' : 'head_changed',
    };
  }
  async function check(id: string) {
    const a = ex.response(id);
    const scope = await readScope(a, a.round!);
    const r = ex.get(id);
    const outdated = stale(a, scope, id);
    if (outdated && r.result.status !== 'stale') {
      ex.save({
        ...r,
        result: outdated,
        wake: r.wake || r.result.status === 'waiting',
      });
      changed();
    }
    return ex.get(id).result;
  }
  async function begin(input: Assessment, caller: Caller) {
    if (!caller?.sessionId) throw Error('Missing session');
    const a = store.active(input.responseId, caller.sessionId);
    validateAssessment(a, input);
    const live = await readScope(a, a.round!);
    const current = store.active(input.responseId, caller.sessionId);
    const mismatch = stale(current, live, current.request?.result.consultationId ?? crypto.randomUUID());
    if (mismatch) return mismatch;
    let sender: string | undefined;
    if (!current.bypass && input.rows.length && readOwner(a.key, db).owner) {
      try {
        sender = (await deps.ensureCaller(caller, true)).handle;
      } catch {
        /* begin records a typed failure without repeating sign-in */
      }
    }
    const result = ex.begin(input, caller.sessionId, sender);
    if (result.status === 'waiting') schedule(result.consultationId);
    return result;
  }
  function fail(id: string, reason: ConsultFailure) {
    const r = ex.current(id);
    ex.save({
      ...r,
      result: {
        consultationId: id,
        owner: r.result.owner,
        status: 'failed',
        next: 'continue',
        reason,
        explanation: reason.replaceAll('_', ' '),
      },
      wake: true,
    });
    changed();
  }
  async function processRequest(id: string) {
    const a = ex.response(id);
    const r = a.request!;
    if (r.result.status === 'waiting') {
      const assignment = readOwner(a.key, db);
      if (assignment.version !== r.version) {
        const original = r.input.parent ? ex.history(r.input.parent).input : r.input;
        const next = ex.begin(original, a.sessionId, r.sender);
        if (next.status !== 'waiting') ex.save({ ...ex.get(next.consultationId), wake: true });
        schedule(next.consultationId);
        return;
      }
      if (pendingHandoffFor(r.owner!, db)) return;
      try {
        await ensure({
          handle: r.owner!,
          repo: a.key.repo,
          recoveryAt: r.recoveryAt,
          valid: () => {
            try {
              ex.current(id);
              return true;
            } catch {
              return false;
            }
          },
          mark: at => ex.save({ ...ex.current(id), recoveryAt: at }),
        });
        ex.send(id);
      } catch (e) {
        if (ex.get(id).result.status === 'waiting' && !pendingHandoffFor(r.owner!, db)) {
          const reason = e instanceof Error ? e.message : '';
          const known: ConsultFailure[] = [
            'owner_signed_out',
            'identity_mismatch',
            'no_transcript',
            'resume_failed',
            'identity_unavailable',
          ];
          fail(id, known.find(k => k === reason) ?? 'delivery_failed');
        }
      }
    }
    if (ex.get(id).wake) await wake(id);
  }
  const notifying = new Map<string, Promise<void>>();
  function wake(id: string) {
    if (!notifying.has(id))
      notifying.set(
        id,
        push(id)
          .catch(err => deps.log.warn({ err, id }, 'Consultation wake pending'))
          .finally(() => notifying.delete(id))
      );
    return notifying.get(id)!;
  }
  async function push(id: string) {
    const a = ex.response(id);
    if (!a.request?.wake) return;
    const result = await check(id).catch(() => ({
      consultationId: id,
      error: 'triage_read_failed',
    }));
    const latest = ex.response(id);
    if (!latest.request?.wake || ('status' in result && latest.request.result.status !== result.status))
      return;
    store.active(a.responseId, latest.sessionId);
    const ring = await deps['inbox:ring']({
      session: latest.sessionId,
      label: 'MR consultation',
      deliveryId: id,
      text: JSON.stringify(result),
    });
    const after = ex.get(id);
    if (ring.ok && ring.data.delivered && after.event === latest.request.event)
      ex.save({ ...after, wake: false });
  }
  const running = new Map<string, Promise<void>>();
  function schedule(id: string) {
    if (!running.has(id))
      running.set(
        id,
        Promise.resolve()
          .then(() => processRequest(id))
          .catch(err => deps.log.warn({ err, id }, 'Consultation pending'))
          .finally(() => running.delete(id))
      );
    return running.get(id)!;
  }
  async function sweep() {
    await Promise.all(
      store
        .pending()
        .flatMap(a =>
          a.request && (a.request.wake || a.request.result.status === 'waiting')
            ? [schedule(a.request.result.consultationId)]
            : []
        )
    );
  }
  const handlers = {
    'consult:register': command((r: Registration) => store.register(r)),
    'consult:retire': command(({ responseId }: Payload<'consult:retire'>) => store.retire(responseId)),
    'consult:project': command(({ keys }: Payload<'consult:project'>) => keys.map(store.project)),
    'consult:scope': command(async ({ responseId, round }: Payload<'consult:scope'>) => {
      if (!Number.isSafeInteger(round) || round < 1) throw Error('Invalid round');
      const scope = await readScope(store.active(responseId), round);
      const a = store.active(responseId);
      if ((a.round ?? 0) > round) throw Error('Outdated round');
      store.save({
        ...a,
        scope,
        round,
        request: a.scope?.revision === scope.revision ? a.request : undefined,
      });
      return scope;
    }),
    'consult:begin': command(async ({ caller, input }: Payload<'consult:begin'>) => {
      const parsed = consultSchemas['consult:begin'].parse(input);
      if (!('consultationId' in parsed)) return begin(parsed, caller);
      const id = parsed.consultationId;
      const saved = ex.history(id);
      const a = store.active(saved.input.responseId);
      if (!caller.sessionId) throw Error('Missing session');
      store.active(a.responseId, caller.sessionId);
      if (a.request?.input.parent === id && a.request.version === saved.version) {
        const live = await readScope(a, a.round!);
        return stale(a, live, id) ?? saved.result;
      }
      const result = await check(id);
      // Reading the result is also a receipt. A restart after the inbox
      // write but before the delivery marker should not ring again.
      const current = ex.get(id);
      if (current.wake && result.status !== 'waiting' && current.result.status === result.status)
        ex.save({ ...current, wake: false });
      return result;
    }),
    'consult:open': command(({ caller, input }: Payload<'consult:open'>) => {
      const { consultationId } = consultSchemas['consult:open'].parse(input);
      return ex.open(consultationId, caller.sessionId);
    }),
    'consult:reply': command(async ({ caller, input }: Payload<'consult:reply'>) => {
      const { consultationId: id, reply } = consultSchemas['consult:reply'].parse(input);
      try {
        ex.current(id, caller.sessionId);
      } catch {
        return ex.late(id, caller.sessionId, reply);
      }
      // Persist the private reply first. Only a fresh result is released by push or recovery.
      ex.answer(id, caller.sessionId, reply);
      void wake(id);
      return { accepted: true };
    }),
    'consult:proceed': command(({ responseId, consultationId: id }: Payload<'consult:proceed'>) => {
      const a = ex.response(id);
      if (a.responseId !== responseId) throw Error('Mismatched response');
      const r = ex.current(id);
      const result: ConsultResult = {
        status: 'skipped',
        next: 'continue',
        reason: 'operator_bypass',
        consultationId: id,
        owner: r.result.owner,
      };
      store.save({
        ...a,
        bypass: true,
        request: { ...r, result, wake: true, event: r.event + 1 },
      });
      changed();
      void wake(id);
      return result;
    }),
  };
  return { handlers, sweep };
}
