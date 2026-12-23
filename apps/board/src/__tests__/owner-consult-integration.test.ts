import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test } from 'bun:test';

import type { Projection } from '@mattstack/rt-client';
import { gateOpen, type GateVerbIo } from '../gates/verbs.ts';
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
    status: 'skipped',
    reason: 'operator_bypass',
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
test('a bypassed plan keeps its report and owner snapshot across restart, late advice and a new assessment', async () => {
  const { path, db, dbPath, io } = fixture();
  await recordOutcome(key, responseId, 'c', 0, 0, db, async () => [projection]);
  writeFileSync(reportPathForHandle(path), 'Independent draft');
  await gateOpen(path, 'respond-plan', '[]', io);
  db.close();
  const restarted = openStateDb(dbPath);
  const initial = gateOwner('g', restarted);
  expect(initial).toBe('Owner · Remy · skipped by operator');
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
    'Owner · Remy · 1 recommendation changed'
  );
  restarted.close();
});
test('a gate result in flight cannot stamp a replacement response or ingest its report', async () => {
  const { path, db, io } = fixture();
  const ask = io.gateAsk;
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
  await expect(gateOpen(path, 'respond-plan', '[]', io)).rejects.toThrow(
    'Superseded response'
  );
  expect(readRespondStates(db).get(mrUrl)?.gateId).toBeUndefined();
  expect(readReport('respond', mrUrl, db)).toBeNull();
  db.close();
});
