import type { Database } from 'bun:sqlite';

import type {
  Assessment,
  Attempt,
  ConsultResult,
  MrKey,
  Projection,
  Registration,
  ReviewScope,
} from '../../packages/rt-client/src/mr-consult.ts';
import { parseIdentity } from '../settings/identity.ts';
import { getAgent } from './agents-store.ts';
import { getKvValue, listKvValues, setKvValueCritical } from './kv-blob.ts';
import { mrKey, readOwner } from './mr-owner.ts';

export interface Request {
  input: Assessment;
  result: ConsultResult;
  version: number;
  owner?: string;
  sender?: string;
  messageId?: number;
  recoveryAt?: number;
  answered?: boolean;
  wake?: boolean;
  event: number;
}

export interface Response extends Attempt {
  active: boolean;
  round?: number;
  scope?: ReviewScope;
  request?: Request;
}

export function attemptStore(db: Database) {
  const ns = 'mr-response';
  const read = (id: string) => getKvValue<Response | null>(ns, id, null, db);
  const current = (key: MrKey) => getKvValue('mr-current', mrKey(key), '', db);
  function save(a: Response) {
    if (!setKvValueCritical(ns, a.responseId, a, db)) throw Error('Cannot save response');
  }
  function verify(r: Registration) {
    const agent = getAgent(r.agentId, db);
    const id = parseIdentity(r.key.repo);
    const url = new URL(r.mrUrl);
    const suffix = url.hostname === 'github.com' ? '/pull/' : '/-/merge_requests/';
    if (
      !r.responseId ||
      !agent ||
      agent.id !== r.agentId ||
      agent.repo !== r.key.repo ||
      agent.subject !== 'mr:' + r.mrUrl ||
      !agent.sessionId ||
      id?.kind !== 'remote' ||
      url.protocol !== 'https:' ||
      url.host + url.pathname !== id.id + suffix + r.key.iid
    )
      throw Error('Not the registered MR responder');
    return agent.sessionId;
  }
  function active(id: string, sessionId?: string) {
    const a = read(id);
    if (
      !a?.active ||
      current(a.key) !== id ||
      (sessionId !== undefined && (sessionId !== a.sessionId || verify(a) !== sessionId))
    )
      throw Error('Inactive or mismatched response');
    return a;
  }
  // A plan needs the exact terminal result recorded for this assessment.
  // Other gates only depend on the launch still owning this MR.
  function acceptsGate(id: string, subject: string, kind?: string, consultationId?: unknown) {
    const a = active(id);
    if (subject !== 'mr:' + a.mrUrl) return false;
    if (kind !== 'respond-plan') return true;
    const r = a.request;
    return (
      !!r &&
      r.result.consultationId === consultationId &&
      r.input.revision === a.scope?.revision &&
      r.version === readOwner(a.key, db).version &&
      r.result.status !== 'waiting' &&
      r.result.status !== 'stale'
    );
  }
  function retire(id: string) {
    const a = read(id);
    if (!a?.active) return false;
    save({ ...a, active: false });
    return true;
  }
  function register({ resume, ...r }: Registration & { resume?: boolean }): Attempt {
    return db
      .transaction(() => {
        const sessionId = verify(r);
        const prev = read(r.responseId);
        if (prev) {
          if (
            (!prev.active && resume !== true) ||
            prev.agentId !== r.agentId ||
            prev.person !== r.person ||
            current(r.key) !== r.responseId
          )
            throw Error('Response already registered');
          save({ ...prev, sessionId, active: true });
        } else {
          // A verified first pane can outlive its failed registration. Resume
          // may finish that write only if no prior attempt (even retired) exists.
          const previous = current(r.key);
          if (resume && previous) throw Error('Unknown response');
          if (previous) retire(previous);
          save({ ...r, sessionId, active: true });
          if (!setKvValueCritical('mr-current', mrKey(r.key), r.responseId, db))
            throw Error('Cannot register response');
        }
        return { ...r, sessionId };
      })
      .immediate();
  }
  function project(key: MrKey): Projection {
    const a = read(current(key));
    const r = a?.active ? a.request?.result : undefined;
    const result =
      r?.status === 'answered'
        ? { consultationId: r.consultationId, owner: r.owner, status: r.status, next: r.next }
        : r;
    return {
      key,
      ...readOwner(key, db),
      latestResponseId: a?.responseId,
      responseId: a?.active ? a.responseId : undefined,
      result,
    };
  }
  return {
    active,
    acceptsGate,
    save,
    register,
    retire,
    project,
    pending: () => Object.values(listKvValues<Response>(ns, db)).filter(a => a.active),
  };
}
export type AttemptStore = ReturnType<typeof attemptStore>;
