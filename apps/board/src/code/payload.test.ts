/// <reference path="./api.d.ts" />
import { describe, expect, test } from 'bun:test';

import type { ReadyPorts } from '../ready-actions.ts';
import { runReadyActions } from '../ready-actions.ts';
import {
  attachCode,
  codeCtx,
  fixtureCodeRunner,
  readLegacySettings,
  readyPlanFor,
} from './attach.ts';
import { fixtureRow } from './fixtures.ts';
import type { CodeRunner, CodeWarning } from './runner.ts';
import { codeOf, NO_CODE, type RowCode } from './types.ts';

const CTX: CodeCtx = {
  me: 'kim',
  now: '2026-11-21T12:00:00.000Z',
  roster: ['kim', 'ravi'],
};

const WARNING: CodeWarning = {
  key: 'board.code.readyActions',
  kind: 'threw',
  message: 'boom',
  ownersOnly: false,
};

function stubRunner(over: Partial<CodeRunner> = {}): CodeRunner {
  return {
    evaluate: async rows => ({
      byUrl: new Map(
        rows.map(r => [
          r.webUrl ?? '',
          { ...NO_CODE, ready: `team says ${r.iid}` } satisfies RowCode,
        ])
      ),
      warnings: [WARNING],
      teamKeys: new Set(),
      legacy: { ready: undefined, readyActions: undefined, turn: undefined },
    }),
    runOne: async () => ({ ok: true, value: [], source: 'legacy' }),
    ...over,
  };
}

describe('attachCode', () => {
  test('every row carries its code, and the warnings come back beside them', async () => {
    const rows = [fixtureRow(), fixtureRow()];
    const { mrs, codeWarnings } = await attachCode(stubRunner(), rows, CTX);
    expect(mrs.map(m => m.code.ready)).toEqual(
      rows.map(r => `team says ${r.iid}`)
    );
    expect(mrs[0]!.title).toBe(rows[0]!.title);
    expect(codeWarnings).toEqual([WARNING]);
  });

  test('a row the runner did not answer reads as NO_CODE', async () => {
    const runner = stubRunner({
      evaluate: async () => ({
        byUrl: new Map(),
        warnings: [],
        teamKeys: new Set(),
        legacy: { ready: undefined, readyActions: undefined, turn: undefined },
      }),
    });
    const { mrs } = await attachCode(runner, [fixtureRow()], CTX);
    expect(mrs[0]!.code).toEqual(NO_CODE);
  });
});

describe('readyCanMatch', () => {
  const legacyOnly = (ready: unknown, readyActions: unknown = []) =>
    stubRunner({
      evaluate: async () => ({
        byUrl: new Map(),
        warnings: [],
        teamKeys: new Set(),
        legacy: { ready, readyActions, turn: undefined },
      }),
    });

  test('the built-in check is a Slack post, so it can match only with Slack on', async () => {
    const off = await attachCode(legacyOnly(undefined), [], CTX, {
      slackEnabled: false,
    });
    expect(off.readyCanMatch).toBe(false);
    const on = await attachCode(legacyOnly(undefined), [], CTX, {
      slackEnabled: true,
    });
    expect(on.readyCanMatch).toBe(true);
  });

  test('an old label rule can match without Slack once the team names labels', async () => {
    const labels = [{ kind: 'label', names: ['ready-for-review'] }];
    const r = await attachCode(
      legacyOnly({ signals: ['label'] }, labels),
      [],
      CTX,
      { slackEnabled: false }
    );
    expect(r.readyCanMatch).toBe(true);
  });

  test('when team code answered ready, the board cannot tell, so the chips show', async () => {
    const runner = stubRunner({
      evaluate: async () => ({
        byUrl: new Map(),
        warnings: [],
        teamKeys: new Set(['board.code.ready' as const]),
        legacy: { ready: undefined, readyActions: undefined, turn: undefined },
      }),
    });
    const r = await attachCode(runner, [], CTX, { slackEnabled: false });
    expect(r.readyCanMatch).toBe(true);
  });
});

describe('codeOf', () => {
  test('a row from an older server with no code reads as NO_CODE', () => {
    expect(codeOf({})).toEqual({
      ready: null,
      plan: [],
      authorTurn: null,
      reviewerTurn: null,
    });
  });

  test('a row with code reads its code', () => {
    const code: RowCode = { ...NO_CODE, authorTurn: 'threads' };
    expect(codeOf({ code })).toBe(code);
  });
});

describe('codeCtx', () => {
  test('carries the seat, the roster usernames and an ISO now', () => {
    expect(
      codeCtx({
        me: 'kim',
        members: [{ username: 'kim' }, { username: 'ravi' }],
        now: new Date('2026-11-21T12:00:00Z'),
      })
    ).toEqual(CTX);
  });
});

describe('fixtureCodeRunner', () => {
  test('fixture rows get the built-in results from default settings', async () => {
    const posted = { ...fixtureRow(), slack: { posted: true } } as never;
    const quiet = fixtureRow({
      threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
    });
    const { mrs, codeWarnings } = await attachCode(
      fixtureCodeRunner(),
      [posted, quiet],
      CTX
    );
    expect(mrs[0]!.code.ready).toBe('posted in Slack');
    expect(mrs[1]!.code.ready).toBeNull();
    expect(mrs[1]!.code.plan).toEqual([]);
    expect(codeWarnings).toEqual([]);
  });
});

describe('readLegacySettings', () => {
  test('reads board.ready, board.readyActions and board.turn', () => {
    const seen: string[] = [];
    const raw = readLegacySettings((key: string) => {
      seen.push(key);
      return { value: `${key}-value` } as never;
    });
    expect(raw).toEqual({
      ready: 'board.ready-value',
      readyActions: 'board.readyActions-value',
      turn: 'board.turn-value',
    });
    expect(seen.sort()).toEqual([
      'board.ready',
      'board.readyActions',
      'board.turn',
    ]);
  });

  test('a key that cannot be read falls back to its default, and the others still read', () => {
    const raw = readLegacySettings(
      (key: string) => {
        if (key === 'board.turn') throw new Error('malformed store');
        return { value: [] } as never;
      },
      () => {}
    );
    expect(raw).toEqual({ ready: [], readyActions: [], turn: undefined });
  });
});

describe('readyPlanFor', () => {
  test('a team plan of a label and a Slack post is what /ready runs', async () => {
    const plan: ReadyPlan = [
      { kind: 'label', names: ['ready-for-review'] },
      { kind: 'slack' },
    ];
    const runner = stubRunner({
      runOne: async key => {
        expect(key).toBe('board.code.readyActions');
        return { ok: true, value: plan, source: 'team' };
      },
    });
    const answer = await readyPlanFor(runner, fixtureRow(), CTX);
    expect(answer).toEqual({ ok: true, plan });
    const calls: string[] = [];
    const ok = async () => ({ ok: true as const });
    const ports: ReadyPorts = {
      clearDraft: async () => (calls.push('clearDraft'), ok()),
      addLabels: async names => (calls.push(`label ${names}`), ok()),
      postTeam: async () => (calls.push('slack'), ok()),
      addReviewers: async () => (calls.push('reviewers'), ok()),
      requestTeam: async () => (calls.push('githubTeam'), ok()),
      notifyPeers: async () => (calls.push('notifyPeers'), ok()),
    };
    if (!answer.ok) throw new Error('expected a plan');
    await runReadyActions({
      actions: answer.plan,
      which: 'all',
      isDraft: false,
      ports,
    });
    expect(calls).toEqual(['label ready-for-review', 'slack']);
  });

  test('a failed run answers with the warning message and no plan', async () => {
    const runner = stubRunner({
      runOne: async () => ({ ok: false, warning: WARNING }),
    });
    expect(await readyPlanFor(runner, fixtureRow(), CTX)).toEqual({
      ok: false,
      message: 'boom',
    });
  });
});
