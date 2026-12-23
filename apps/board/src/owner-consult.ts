import type { Database } from 'bun:sqlite';

import {
  rtCommand,
  type MrKey,
  type Projection,
  type PublicResult,
  type Registration,
  type ReviewScope,
} from '@mattstack/rt-client';
import { joinBullet } from './client/board/bullet.ts';
import {
  deleteKvValue,
  getKvValue,
  listKvValues,
  setKvValue,
  setKvValueIfAbsent,
} from './state/kv-blob.ts';

export function attachConsultations<
  T extends { respond?: { responseId?: string } },
>(rows: T[], projected: Projection[]) {
  return rows.map((row, i) => {
    const p = projected[i];
    const consult = p && {
      ...p,
      result:
        p.responseId && p.responseId === row.respond?.responseId
          ? p.result
          : undefined,
    };
    return { ...row, consult };
  });
}

export function ownerLine(
  result: PublicResult,
  changes: number,
  disputes: number
) {
  if (!result.owner || result.status === 'stale' || result.status === 'waiting')
    return;
  const label =
    result.status === 'failed'
      ? result.reason === 'resume_failed'
        ? 'resume failed'
        : 'unavailable'
      : result.status === 'skipped'
        ? result.reason === 'operator_bypass'
          ? 'skipped by operator'
          : 'skipped'
        : disputes
          ? disputes + ' disagreement' + (disputes === 1 ? '' : 's')
          : changes
            ? changes +
              ' recommendation' +
              (changes === 1 ? '' : 's') +
              ' changed'
            : 'agreed';
  return joinBullet(['Owner', result.owner, label]);
}

export function freezeOwner(responseId: string, gateId: string, db: Database) {
  const line = getKvValue<string | null>(
    'response-owner',
    responseId,
    null,
    db
  );
  setKvValueIfAbsent('gate-owner', gateId, line, db);
}
export function gateOwner(gateId: string, db?: Database) {
  return (
    getKvValue<string | undefined>('gate-owner', gateId, undefined, db) ??
    undefined
  );
}

export async function projections(keys: MrKey[]) {
  if (!keys.length) return [];
  const res = await rtCommand<Projection[]>(
    'consult:project',
    { keys },
    { timeoutMs: 1500 }
  );
  return res.ok && Array.isArray(res.data) ? res.data : [];
}

export async function registerResponse(r: Registration) {
  const res = await rtCommand(
    'consult:register',
    { ...r },
    { timeoutMs: 5000 }
  );
  if (!res.ok) throw Error(res.error ?? 'Response registration failed');
}

export async function responseScope(
  responseId: string,
  round: number,
  db: Database
) {
  for (let i = 0; ; i++) {
    const r = await rtCommand<ReviewScope>(
      'consult:scope',
      { responseId, round },
      { timeoutMs: 60_000 }
    );
    if (r.ok && r.data) {
      setKvValue('response-owner', responseId, null, db);
      return r.data;
    }
    if (i >= 15 || !r.error?.includes('Inactive'))
      throw Error(r.error ?? 'Scope unavailable');
    await Bun.sleep(200);
  }
}
export async function recordOutcome(
  key: MrKey,
  responseId: string,
  id: string,
  changes: number,
  disputes: number,
  db: Database,
  project = projections
) {
  const [p] = await project([key]);
  if (
    !p?.result ||
    p.responseId !== responseId ||
    p.result.consultationId !== id ||
    p.result.status === 'waiting' ||
    p.result.status === 'stale' ||
    ![changes, disputes].every(n => Number.isSafeInteger(n) && n >= 0)
  )
    throw Error('Consultation no longer matches this response');
  setKvValue(
    'response-owner',
    responseId,
    ownerLine(p.result, changes, disputes) ?? null,
    db
  );
}

const retirementQueue = 'response-retirement';
const sendRetirement = (responseId: string) =>
  rtCommand('consult:retire', { responseId });
type Retire = (responseId: string) => Promise<{ ok: boolean }>;

// Keep a failed terminal write independent of the lane, which a new launch
// may reuse before the next reconciliation.
export async function retireResponse(
  responseId: string,
  db: Database,
  send: Retire = sendRetirement
) {
  setKvValue(retirementQueue, responseId, true, db);
  const result = await send(responseId).catch(() => ({ ok: false }));
  if (result.ok) deleteKvValue(retirementQueue, responseId, db);
}
export async function retryRetirements(
  db: Database,
  send: Retire = sendRetirement
) {
  for (const id of listKvValues(retirementQueue, db).keys())
    await retireResponse(id, db, send);
}
