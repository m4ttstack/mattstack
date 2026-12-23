import { expect, test } from 'bun:test';

import { attachConsultations, ownerLine } from '../owner-consult.ts';
import {
  respondFreshDispatchFields,
  respondResumeDispatchFields,
} from '../respond-state.ts';

const key = { repo: 'remote:x', iid: 1 };
const p = {
  key,
  responseId: 'new',
  version: 1,
  owner: { handle: 'a.123', name: 'Remy' },
  result: {
    consultationId: 'id',
    owner: 'Remy',
    status: 'waiting' as const,
    next: 'wait' as const,
    phase: 'sent' as const,
  },
};
test('a resume keeps the response id and a fresh run rejects the old wait', () => {
  expect(
    respondResumeDispatchFields({ responseId: 'new', person: 'john', round: 2 })
  ).toEqual({ responseId: 'new', person: 'john', round: 2 });
  expect(
    respondFreshDispatchFields({ round: 2 }, undefined, undefined, 'fresh')
  ).toMatchObject({ round: 3, responseId: 'fresh' });
  const rows = attachConsultations(
    [{ respond: { responseId: 'old' } }, { respond: { responseId: 'new' } }],
    [p, p]
  );
  expect(rows[0]!.consult?.result).toBeUndefined();
  expect(rows[1]!.consult?.result).toEqual(p.result);
});
test('gate summary prioritizes unresolved disagreements and never invents an owner', () => {
  const answered = {
    ...p.result,
    status: 'answered' as const,
    next: 'reconcile' as const,
  };
  expect(ownerLine(answered, 2, 1)).toBe('Owner • Remy • 1 disagreement');
  expect(ownerLine({ ...answered, owner: undefined }, 0, 0)).toBeUndefined();
});
test('cleared or terminal responses retry failed retirements without retiring a replacement', async () => {
  const { retireResponse, retryRetirements } =
    await import('../owner-consult.ts');
  const { openStateDb } = await import('../state/db.ts');
  const db = openStateDb(':memory:');
  const seen: string[] = [];
  await retireResponse('cleared', db, async () => ({
    ok: false,
    error: 'offline',
  }));
  const send = async (responseId: string) => {
    seen.push(responseId);
    return { ok: true };
  };
  await retryRetirements(db, send);
  await retryRetirements(db, send);
  expect(seen).toEqual(['cleared']);
  db.close();
});
