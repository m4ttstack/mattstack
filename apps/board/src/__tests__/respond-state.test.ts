import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  parseRespondRequestBody,
  pruneRespondStates,
  readRespondReport,
  readRespondStates,
  respondFilePath,
  respondFreshDispatchFields,
  respondReportPath,
  respondResumeDispatchFields,
  writeRespondState,
} from '../respond-state.ts';
import { setReportByHandle, updateByHandle } from '../state/agent-states.ts';
import { openStateDb } from '../state/db.ts';

let dir: string;
let db: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rp-'));
  db = openStateDb(join(dir, 'state.db'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const URL_A = 'https://gitlab.com/acme/webapp/-/merge_requests/4821';

test('status from an old pane cannot finish the replacement response', () => {
  const path = respondFilePath(URL_A);
  writeRespondState(
    path,
    {
      mrUrl: URL_A,
      iid: 4821,
      status: 'triaging',
      responseId: 'fresh',
      gateId: 'old-gate',
    },
    1000,
    db
  );
  for (const responseId of ['old', undefined])
    expect(
      updateByHandle(path, { status: 'done' }, 2000, db, { responseId })
    ).toBeNull();
  expect(
    updateByHandle(path, { gateId: null, round: 2 }, 3000, db, {
      responseId: 'fresh',
    })
  ).toMatchObject({ status: 'triaging', round: 2 });
  expect(readRespondStates(db).get(URL_A)?.gateId).toBeUndefined();
});

describe('writeRespondState boardTabId', () => {
  test('the launch write keeps the board tab, and a launch with none clears it', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'queued', boardTabId: 'gadgets-tab' },
      1000,
      db
    );
    writeRespondState(p, { status: 'implementing', tabId: 'w1:t1' }, 2000, db);
    expect(readRespondStates(db).get(URL_A)?.boardTabId).toBe('gadgets-tab');
    writeRespondState(p, { status: 'queued', boardTabId: '' }, 3000, db);
    expect(readRespondStates(db).get(URL_A)?.boardTabId).toBe('');
  });
});

describe('writeRespondState pendingReReview', () => {
  test('survives a later write and is cleared by an empty array', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'queued', pendingReReview: ['d1'] },
      1000,
      db
    );
    writeRespondState(p, { status: 'done' }, 2000, db);
    expect(readRespondStates(db).get(URL_A)?.pendingReReview).toEqual(['d1']);
    writeRespondState(p, { status: 'queued', pendingReReview: [] }, 3000, db);
    expect(readRespondStates(db).get(URL_A)?.pendingReReview).toEqual([]);
  });
});

describe('writeRespondState counts', () => {
  test('round-trips posted and threads', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'queued' },
      1000,
      db
    );
    const done = writeRespondState(
      p,
      { status: 'done', posted: 2, threads: 3 },
      2000,
      db
    );
    expect(done.posted).toBe(2);
    expect(done.threads).toBe(3);
    expect(readRespondStates(db).get(URL_A)?.posted).toBe(2);
  });

  test('keeps a zero posted count, which a truthiness merge would drop', () => {
    const p = respondFilePath(URL_A);
    const done = writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'done', posted: 0, threads: 3 },
      1000,
      db
    );
    expect(done.posted).toBe(0);
    expect(done.threads).toBe(3);
  });

  test('a later write without counts preserves the ones already on file', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'done', posted: 0, threads: 3 },
      1000,
      db
    );
    const resumed = writeRespondState(
      p,
      { status: 'done', tabId: 'w9:t2' },
      2000,
      db
    );
    expect(resumed.posted).toBe(0);
    expect(resumed.threads).toBe(3);
  });

  test('a run that reports no counts leaves them undefined', () => {
    const p = respondFilePath(URL_A);
    const done = writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'done' },
      1000,
      db
    );
    expect(done.posted).toBeUndefined();
    expect(done.threads).toBeUndefined();
  });

  test('round-trips the round the wrapper recorded on delegation', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'drafting', round: 1 },
      1000,
      db
    );
    expect(readRespondStates(db).get(URL_A)?.round).toBe(1);
    const revised = writeRespondState(
      p,
      { status: 'drafting', round: 2 },
      2000,
      db
    );
    expect(revised.round).toBe(2);
  });

  test('a later write without round preserves the one already on file, so a resumed pane can recover it', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'drafting', round: 1 },
      1000,
      db
    );
    const resumed = writeRespondState(p, { status: 'implementing' }, 2000, db);
    expect(resumed.round).toBe(1);
  });
});

describe('respondResumeDispatchFields', () => {
  test('carries the round from state onto the resume dispatch', () => {
    expect(respondResumeDispatchFields({ round: 2 })).toEqual({ round: 2 });
  });

  test('a state with no round on file (pre-upgrade) resumes with round omitted', () => {
    expect(respondResumeDispatchFields(undefined)).toEqual({
      round: undefined,
    });
  });
});

describe('respondResumeDispatchFields person', () => {
  test('carries the person from state onto the resume dispatch', () => {
    expect(respondResumeDispatchFields({ round: 2, person: 'john' })).toEqual({
      round: 2,
      person: 'john',
    });
  });

  test('a legacy state with no person resumes with person omitted', () => {
    expect(respondResumeDispatchFields({ round: 2 }).person).toBeUndefined();
  });
});

describe('respondFreshDispatchFields', () => {
  test('a prior round on file bumps to the next round for the fresh launch', () => {
    expect(respondFreshDispatchFields({ round: 2 })).toEqual({ round: 3 });
  });

  test('no prior state (first-ever run on this MR) omits the flag', () => {
    expect(respondFreshDispatchFields(undefined)).toEqual({
      round: undefined,
    });
  });

  test('a prior state with no round on file (pre-upgrade) omits the flag', () => {
    expect(respondFreshDispatchFields({ round: undefined })).toEqual({
      round: undefined,
    });
  });
});

describe('respondFreshDispatchFields with a person round', () => {
  test('a given response round wins over the prior run round', () => {
    expect(respondFreshDispatchFields({ round: 4 }, 2)).toEqual({ round: 2 });
  });

  test('no response round keeps the prior-round fallback', () => {
    expect(respondFreshDispatchFields({ round: 4 })).toEqual({ round: 5 });
  });

  test('the launch person rides beside the round', () => {
    expect(respondFreshDispatchFields({ round: 4 }, 2, 'john')).toEqual({
      round: 2,
      person: 'john',
    });
  });
});

describe('writeRespondState person', () => {
  test('person and responseRound round-trip', () => {
    const handle = respondFilePath(URL_A);
    writeRespondState(
      handle,
      {
        mrUrl: URL_A,
        iid: 1,
        status: 'drafting',
        person: 'john',
        responseRound: 2,
      },
      1000,
      db
    );
    const state = readRespondStates(db).get(URL_A);
    expect(state?.person).toBe('john');
    expect(state?.responseRound).toBe(2);
  });
});

describe('writeRespondState identity', () => {
  test('a write with no prior row and no identity throws loudly', () => {
    expect(() =>
      writeRespondState(
        respondFilePath(URL_A),
        { status: 'drafting' },
        1000,
        db
      )
    ).toThrow(/no prior row and no identity/);
  });
});

describe('respondReportPath', () => {
  test('swaps the .json state suffix for .md, same slug convention as reviewReportPath', () => {
    expect(respondReportPath(respondFilePath(URL_A))).toBe(
      respondFilePath(URL_A).replace(/\.json$/, '.md')
    );
    expect(respondReportPath('/s/1.json')).toBe('/s/1.md');
  });
});

describe('gate fields (merge-list widening)', () => {
  test("gateId, gateKind, and resumedGateId all survive an interleaving write that doesn't mention them", () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      {
        mrUrl: URL_A,
        iid: 4821,
        status: 'implementing',
        gateId: 'gate-1',
        gateKind: 'respond-plan',
      },
      1000,
      db
    );
    const second = writeRespondState(
      p,
      { status: 'implementing', tabId: 'w9:t2' },
      2000,
      db
    );
    expect(second.gateId).toBe('gate-1');
    expect(second.gateKind).toBe('respond-plan');

    const third = writeRespondState(
      p,
      { status: 'implementing', resumedGateId: 'gate-1' },
      3000,
      db
    );
    expect(third.resumedGateId).toBe('gate-1');
    const fourth = writeRespondState(
      p,
      { status: 'drafting', gateKind: 'respond-post', gateId: 'gate-2' },
      4000,
      db
    );
    expect(fourth.resumedGateId).toBe('gate-1'); // preserved across the next gate's own open
    expect(fourth.gateKind).toBe('respond-post');
    expect(fourth.gateId).toBe('gate-2');
  });
});

describe('respond report', () => {
  test('readRespondReport returns the saved markdown, or null when absent', () => {
    expect(readRespondReport(URL_A, db)).toBeNull();
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'drafting' },
      1000,
      db
    );
    setReportByHandle(p, '# adjudication\n\nlooks good', db);
    expect(readRespondReport(URL_A, db)).toBe('# adjudication\n\nlooks good');
  });

  test('readRespondStates flags reportReady when a report is on file', () => {
    const p = respondFilePath(URL_A);
    writeRespondState(
      p,
      { mrUrl: URL_A, iid: 4821, status: 'drafting' },
      10_000,
      db
    );
    expect(readRespondStates(db).get(URL_A)?.reportReady).toBe(false);
    setReportByHandle(p, '# adjudication', db);
    expect(readRespondStates(db).get(URL_A)?.reportReady).toBe(true);
  });
});

describe('pruneRespondStates', () => {
  const OTHER = 'https://gitlab.com/acme/webapp/-/merge_requests/1';
  test("deletes an off-board state's sibling report with it", () => {
    const pathA = respondFilePath(URL_A);
    writeRespondState(
      pathA,
      { mrUrl: URL_A, iid: 4821, status: 'done' },
      1000,
      db
    );
    setReportByHandle(pathA, '# adjudication A', db);
    const pathOther = respondFilePath(OTHER);
    writeRespondState(
      pathOther,
      { mrUrl: OTHER, iid: 1, status: 'done' },
      1000,
      db
    );
    setReportByHandle(pathOther, '# adjudication OTHER', db);

    pruneRespondStates(new Set([URL_A]), db);

    expect(readRespondStates(db).has(URL_A)).toBe(true);
    expect(readRespondReport(URL_A, db)).toBe('# adjudication A');
    expect(readRespondStates(db).has(OTHER)).toBe(false);
    expect(readRespondReport(OTHER, db)).toBeNull();
  });
});

describe('parseRespondRequestBody person', () => {
  const base = { mrUrl: URL_A, iid: 4821 };
  test('accepts a person and omits it when absent', () => {
    expect(parseRespondRequestBody({ ...base, person: 'john' })).toEqual({
      ...base,
      person: 'john',
    });
    expect(parseRespondRequestBody(base)).toEqual(base);
  });
  test('refuses a person that is not a non-empty string', () => {
    expect(parseRespondRequestBody({ ...base, person: 7 })).toBeNull();
    expect(parseRespondRequestBody({ ...base, person: '' })).toBeNull();
    expect(parseRespondRequestBody({ ...base, person: null })).toBeNull();
  });
});
