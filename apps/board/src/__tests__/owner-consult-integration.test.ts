import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'bun:test';

import type { Projection } from '@mattstack/rt-client';
import {
  gateAnswer,
  gateOpen,
  gateWait,
  type GateVerbIo,
} from '../gates/verbs.ts';
import { freezeOwner, gateOwner, recordOutcome } from '../owner-consult.ts';
import { readRespondStates, writeRespondState } from '../respond-state.ts';
import {
  dbPathForRoot,
  mintHandle,
  openStateDb,
  readReport,
  reportPathForHandle,
} from '../state/index.ts';

const mrUrl = 'https://github.com/x/y/pull/9';
const key = { repo: 'remote:github.com%2Fx%2Fy', iid: 9 };
const responseId = 'first';
const projection: Projection = {
  key,
  owner: { name: 'Remy', handle: 'agent.2' },
  version: 1,
  responseId,
  result: {
    owner: 'Remy',
    consultationId: 'c',
    status: 'failed',
    reason: 'resume_failed',
    explanation: 'resume failed',
    next: 'continue',
  },
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'board-consult-'));
  const path = mintHandle('respond', mrUrl, root);
  mkdirSync(dirname(path), { recursive: true });
  const dbPath = dbPathForRoot(root);
  const db = openStateDb(dbPath);
  writeRespondState(
    path,
    { mrUrl, iid: key.iid, status: 'drafting', responseId },
    1000,
    db
  );
  const unused = async () => {
    throw Error('no gate answer expected');
  };
  const io: GateVerbIo = {
    now: Date.now,
    gateClose: unused,
    gateWait: unused,
    gateAnswer: unused,
    getRun: unused,
    gateAsk: async ({ subject }) => ({
      ok: true,
      data: {
        id: 'g',
        presentation: 'wait',
        boardOnly: true,
        subject: subject!,
        supersededId: null,
      },
    }),
  };
  return { path, db, dbPath, io };
}
test('a plan after a failed owner resume keeps its report and owner snapshot across restart, late advice and a new assessment', async () => {
  const { path, db, dbPath, io } = fixture();
  await recordOutcome(key, responseId, 'c', 0, 0, db, async () => [projection]);
  const ask = io.gateAsk;
  io.gateAsk = async payload => {
    expect(payload.meta).toMatchObject({ boardConsultationId: 'c' });
    await recordOutcome(key, responseId, 'c', 0, 0, db, async () => [
      {
        ...projection,
        result: {
          owner: 'Other',
          consultationId: 'c',
          status: 'answered',
          next: 'reconcile',
        },
      },
    ]);
    return ask(payload);
  };
  writeFileSync(reportPathForHandle(path), 'Independent draft');
  await gateOpen(path, 'respond-plan', '[]', io, { responseId });
  db.close();
  const restarted = openStateDb(dbPath);
  const initial = gateOwner('g', restarted);
  expect(initial).toBe('Owner • Remy • resume failed');
  expect(readReport('respond', mrUrl, restarted)).toBe('Independent draft');
  const next: Projection = {
    ...projection,
    result: {
      consultationId: 'changed',
      owner: 'Remy',
      status: 'answered',
      next: 'reconcile',
    },
  };
  await expect(
    recordOutcome(key, responseId, 'c', 1, 0, restarted, async () => [next])
  ).rejects.toThrow();
  await recordOutcome(key, responseId, 'changed', 1, 0, restarted, async () => [
    next,
  ]);
  freezeOwner(responseId, 'g', restarted);
  expect(gateOwner('g', restarted)).toBe(initial);
  freezeOwner(responseId, 'revision', restarted);
  expect(gateOwner('revision', restarted)).toBe(
    'Owner • Remy • 1 recommendation changed'
  );
  restarted.close();
});
test('a gate result in flight cannot stamp a replacement response or ingest its report', async () => {
  const { path, db, io } = fixture();
  await recordOutcome(key, responseId, 'c', 0, 0, db, async () => [projection]);
  const ask = io.gateAsk;
  const closed: object[] = [];
  io.gateClose = async payload => {
    closed.push(payload);
    return { ok: true, data: { ok: true } };
  };
  io.gateAsk = async payload => {
    writeRespondState(
      path,
      { status: 'triaging', responseId: 'replacement' },
      2000,
      db
    );
    writeFileSync(reportPathForHandle(path), 'not ready');
    return ask(payload);
  };
  await expect(
    gateOpen(path, 'respond-plan', '[]', io, { responseId })
  ).rejects.toThrow('Superseded response');
  expect(closed).toEqual([{ id: 'g', reason: 'superseded' }]);
  expect(readRespondStates(db).get(mrUrl)?.gateId).toBeUndefined();
  expect(readReport('respond', mrUrl, db)).toBeNull();
  db.close();
});
test('a previous pane cannot use its replacement gate by sharing the state handle', async () => {
  const { path, db, io } = fixture();
  let calls = 0;
  const denied = async () => {
    calls++;
    throw Error('must not dispatch');
  };
  io.gateAsk = io.gateWait = io.gateAnswer = denied;
  writeRespondState(
    path,
    { status: 'drafting', responseId: 'replacement', gateId: 'new' },
    2000,
    db
  );
  for (const id of [responseId, undefined]) {
    await expect(
      gateOpen(path, 'respond-plan', '[]', io, { responseId: id })
    ).rejects.toThrow('Superseded response');
    await expect(gateWait(path, io, 20, { responseId: id })).rejects.toThrow(
      'Superseded response'
    );
    await expect(gateAnswer(path, '{}', 'pane', io, id)).rejects.toThrow(
      'Superseded response'
    );
  }
  expect(calls).toBe(0);
  db.close();
});
