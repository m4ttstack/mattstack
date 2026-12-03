/// <reference path="./api.d.ts" />
import { describe, expect, spyOn, test } from 'bun:test';

import { compileCode } from '@mattstack/code-settings/check';
import { loadSandbox } from '@mattstack/code-settings/sandbox';
import { getDef } from '@mattstack/rt-client';
import type { ReadyPorts } from '../ready-actions.ts';
import { runReadyActions } from '../ready-actions.ts';
import { ALL_TURN } from '../turn.ts';
import {
  attachCode,
  codeCtx,
  fixtureCodeRunner,
  readLegacySettings,
  readTeamLegacySettings,
  readyPlanFor,
  resetLegacyWarnings,
} from './attach.ts';
import { fixtureRow } from './fixtures.ts';
import { legacyRowCode } from './legacy.ts';
import {
  createCodeRunner,
  type CodeRunner,
  type CodeWarning,
} from './runner.ts';
import { codeOf, NO_CODE, type RowCode } from './types.ts';

const CTX: CodeCtx = {
  me: 'kim',
  now: '2026-11-21T12:00:00.000Z',
  roster: ['kim', 'ravi'],
};

const WARNING: CodeWarning = {
  key: 'board.code.ready',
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
    runOne: async () => ({
      ok: true,
      value: { ready: null, actions: [] },
      source: 'legacy',
    }),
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

describe('readTeamLegacySettings', () => {
  test("passes the team store's values through", () => {
    const team = {
      ready: { signals: ['label'] },
      readyActions: undefined,
      turn: { reviewer: [] },
    };
    expect(readTeamLegacySettings(() => team)).toEqual(team);
  });

  test('a store that cannot be read reads as nothing set, and warns', () => {
    const warned: string[] = [];
    const raw = readTeamLegacySettings(
      () => {
        throw new Error('malformed store');
      },
      key => void warned.push(key)
    );
    expect(raw).toEqual({
      ready: undefined,
      readyActions: undefined,
      turn: undefined,
    });
    expect(warned).toEqual(['board.code']);
  });
});

describe('the old settings the built-in path reads', () => {
  test("board.ready's registry default is a Slack post only", () => {
    expect(getDef('board.ready')!.default).toEqual({ signals: ['slackPost'] });
  });
  test("board.turn's registry default is every signal", () => {
    expect(getDef('board.turn')!.default).toEqual(ALL_TURN);
  });
  test('a key that cannot be read warns once, not on every poll', () => {
    resetLegacyWarnings();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const throwing = (key: string) => {
      if (key === 'board.readyActions') throw new Error('unknown key');
      return { value: undefined };
    };
    readLegacySettings(throwing);
    readLegacySettings(throwing);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('attachCode when the runner itself fails', () => {
  const NOTHING = {
    ready: undefined,
    readyActions: undefined,
    turn: undefined,
  };
  const throwing = stubRunner({
    evaluate: async () => {
      throw new Error('host side broke');
    },
  });
  const WARNED = {
    key: 'board.code',
    kind: 'threw',
    message: 'The board could not run its code checks: host side broke',
    ownersOnly: false,
  } as const;

  test("every row gets the old settings' results and one warning says why", async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const rows = [
      { ...fixtureRow(), slack: { posted: true } } as never,
      fixtureRow(),
    ];
    const r = await attachCode(throwing, rows, CTX, {
      slackEnabled: true,
      readLegacy: () => NOTHING,
    });
    expect(r.mrs.map(m => m.code)).toEqual(
      rows.map(row => legacyRowCode(row, CTX, NOTHING))
    );
    expect(r.codeWarnings).toEqual([WARNED]);
    expect(r.readyCanMatch).toBe(true);
    error.mockRestore();
  });

  test('when the old settings cannot be read either, rows read as NO_CODE and nothing can be ready', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const r = await attachCode(throwing, [fixtureRow()], CTX, {
      slackEnabled: true,
      readLegacy: () => {
        throw new Error('store unreadable');
      },
    });
    expect(r.mrs.map(m => m.code)).toEqual([NO_CODE]);
    expect(r.codeWarnings).toEqual([WARNED]);
    expect(r.readyCanMatch).toBe(false);
    error.mockRestore();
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
        expect(key).toBe('board.code.ready');
        return {
          ok: true,
          value: { ready: 'go', actions: plan },
          source: 'team',
        };
      },
    });
    const answer = await readyPlanFor(runner, async () => fixtureRow(), CTX);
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

  test('a host-side throw answers a message, never a 500', async () => {
    const runner = stubRunner({
      runOne: async () => {
        throw new Error('row would not map');
      },
    });
    expect(await readyPlanFor(runner, async () => fixtureRow(), CTX)).toEqual({
      ok: false,
      message: 'The board could not work out the ready plan: row would not map',
    });
  });

  test('a row that fails to load answers the same message, never a 500', async () => {
    const runner = stubRunner({
      runOne: async () => {
        throw new Error('never reached');
      },
    });
    expect(
      await readyPlanFor(
        runner,
        async () => {
          throw new Error('state db is locked');
        },
        CTX
      )
    ).toEqual({
      ok: false,
      message:
        'The board could not work out the ready plan: state db is locked',
    });
  });

  test('a failed run answers an empty plan and the skipped reason', async () => {
    const runner = stubRunner({
      runOne: async () => ({ ok: false, warning: WARNING }),
    });
    expect(await readyPlanFor(runner, async () => fixtureRow(), CTX)).toEqual({
      ok: true,
      plan: [],
      skipped:
        "ready actions skipped: the team's ready code is failing (last error: boom)",
    });
  });

  test('a sandbox that did not start says the code could not run', async () => {
    const runner = stubRunner({
      runOne: async () => ({
        ok: false,
        warning: { ...WARNING, kind: 'load', message: 'wasm would not start' },
      }),
    });
    expect(await readyPlanFor(runner, async () => fixtureRow(), CTX)).toEqual({
      ok: true,
      plan: [],
      skipped:
        "ready actions skipped: the team's ready code could not run (wasm would not start)",
    });
  });
});

describe('readyPlanFor with a failing ready function', () => {
  const THROWS = compileCode(
    "export default function (): ReadyConfig {\n  throw new Error('no ready today');\n}\n"
  );
  const OLD = {
    ready: { signals: ['notDraft'] },
    readyActions: [{ kind: 'label', names: ['Ready'] }, { kind: 'slack' }],
    turn: undefined,
  };

  test('a click while the ready code fails clears draft only and says why, also inside the window', async () => {
    if (!THROWS.ok) throw new Error('did not compile');
    const runner = createCodeRunner({
      readCode: key =>
        key === 'board.code.ready'
          ? {
              kind: 'ok',
              ts: 'export default function () {}',
              js: THROWS.js,
              team: 'widgets',
            }
          : { kind: 'none' },
      readLegacy: () => OLD,
      sandbox: loadSandbox,
      log: () => {},
    });
    const calls: string[] = [];
    const ok = async () => ({ ok: true as const });
    const ports: ReadyPorts = {
      clearDraft: async () => (calls.push('clearDraft'), ok()),
      addLabels: async () => (calls.push('label'), ok()),
      postTeam: async () => (calls.push('slack'), ok()),
      addReviewers: async () => (calls.push('reviewers'), ok()),
      requestTeam: async () => (calls.push('githubTeam'), ok()),
      notifyPeers: async () => (calls.push('notifyPeers'), ok()),
    };
    for (const now of [
      '2026-11-21T12:00:00.000Z',
      '2026-11-21T12:03:00.000Z',
    ]) {
      const answer = await readyPlanFor(runner, async () => fixtureRow(), {
        ...CTX,
        now,
      });
      expect(answer).toMatchObject({ ok: true, plan: [] });
      if (!answer.ok) throw new Error('expected an empty plan');
      expect(answer.skipped).toStartWith(
        "ready actions skipped: the team's ready code is failing (last error: "
      );
      expect(answer.skipped).toContain('no ready today');
      await runReadyActions({
        actions: answer.plan,
        which: 'all',
        isDraft: true,
        ports,
      });
    }
    expect(calls).toEqual(['clearDraft', 'clearDraft']);
  });
});

describe('rows with no url', () => {
  test('each keeps its own result', async () => {
    const NOTHING = {
      ready: undefined,
      readyActions: undefined,
      turn: undefined,
    };
    const runner = createCodeRunner({
      readCode: () => ({ kind: 'none' }),
      readLegacy: () => NOTHING,
      sandbox: loadSandbox,
    });
    const posted = {
      ...fixtureRow({ webUrl: undefined }),
      slack: { status: 'found', reactions: [], posted: true },
    } as never;
    const quiet = fixtureRow({ webUrl: undefined });
    const r = await attachCode(runner, [posted, quiet], CTX);
    expect(r.mrs.map(m => m.code.ready)).toEqual(['posted in Slack', null]);
  });
});
