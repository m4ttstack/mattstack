import { describe, expect, test } from 'bun:test';

import { compileCode } from '@mattstack/code-settings/check';
import {
  loadSandbox,
  type BatchResult,
  type Sandbox,
} from '@mattstack/code-settings/sandbox';
import type { CodeRead } from '@mattstack/rt-client';
import { FIXTURE_ROSTER, FIXTURE_ROWS, fixtureRow } from './fixtures.ts';
import { legacyRowCode, type LegacyRaw } from './legacy.ts';
import {
  createCodeRunner,
  type CodeRunnerDeps,
  type CodeWarning,
} from './runner.ts';
import type { ServedRow } from './to-code-mr.ts';
import type { CodeKey, RowCode } from './types.ts';

const CTX: CodeCtx = {
  me: 'kim',
  now: '2026-11-22T12:00:00.000Z',
  roster: FIXTURE_ROSTER,
};
const NOTHING: LegacyRaw = {
  ready: undefined,
  readyActions: undefined,
  turn: undefined,
};

const ROWS = FIXTURE_ROWS.slice(0, 6);

function team(ts: string): CodeRead {
  const compiled = compileCode(ts);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  return { kind: 'ok', ts, js: compiled.js, team: 'widgets' };
}

const READY_ALWAYS = `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: 'team says ' + mr.title.slice(0, 6), actions: [] };\n}\n`;
const READY_THROWS = `export default function (mr: CodeMR): ReadyConfig {\n  throw new Error('no ready today');\n}\n`;
/** A ready function whose body returns \`value\`, whatever its type. */
const readyReturning = (value: string) =>
  `export default function (mr: CodeMR): ReadyConfig {\n  return (${value}) as unknown as ReadyConfig;\n}\n`;
/** Old settings whose ready reason is not a draft and whose plan labels
    and posts, so a fallback's plan is visible. */
const OLD_PLAN: LegacyRaw = {
  ready: { signals: ['notDraft'] },
  readyActions: [{ kind: 'label', names: ['Ready'] }, { kind: 'slack' }],
  turn: undefined,
};

type Counting = { sandbox: () => Promise<Sandbox>; batches: unknown[][] };

/** The real sandbox, recording each batch's inputs; `script` replaces the
    first answers in order. */
function counting(script: BatchResult[] = []): Counting {
  const batches: unknown[][] = [];
  const queue = [...script];
  return {
    batches,
    sandbox: async () => {
      const real = await loadSandbox();
      return {
        runBatch: (js, inputs, ctx, limits, globals) => {
          batches.push(inputs);
          return (
            queue.shift() ?? real.runBatch(js, inputs, ctx, limits, globals)
          );
        },
      };
    },
  };
}

function runner(
  reads: Partial<Record<CodeKey, CodeRead>>,
  over: Partial<CodeRunnerDeps> = {},
  raw: LegacyRaw = NOTHING
) {
  const sandbox = counting();
  const scheduled: (() => void)[] = [];
  const deps: CodeRunnerDeps = {
    readCode: key => reads[key as CodeKey] ?? { kind: 'none' },
    readLegacy: () => raw,
    sandbox: sandbox.sandbox,
    schedule: fn => void scheduled.push(fn),
    log: () => {},
    ...over,
  };
  return { run: createCodeRunner(deps), batches: sandbox.batches, scheduled };
}

const legacy = (row: ServedRow, raw: LegacyRaw = NOTHING) =>
  legacyRowCode(row, CTX, raw);

describe('evaluate', () => {
  test('a key with no team code uses the legacy value and warns nothing', async () => {
    const { run, batches } = runner({});
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) expect(byUrl.get(row.webUrl!)).toEqual(legacy(row));
    expect(warnings).toEqual([]);
    expect(batches).toEqual([]);
  });

  test('an unsigned org uses the legacy value from the old settings and warns nothing', async () => {
    const raw: LegacyRaw = {
      ready: { signals: ['notDraft'] },
      readyActions: undefined,
      turn: undefined,
    };
    const { run } = runner(
      { 'board.code.ready': { kind: 'unsigned' } },
      {},
      raw
    );
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS)
      expect(byUrl.get(row.webUrl!)?.ready).toEqual(legacy(row, raw).ready);
    expect(warnings).toEqual([]);
  });

  test('team code runs in the sandbox and lands per URL, the other keys stay legacy', async () => {
    const { run, batches } = runner({ 'board.code.ready': team(READY_ALWAYS) });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) {
      expect(byUrl.get(row.webUrl!)).toEqual({
        ...legacy(row),
        ready: `team says ${row.title.slice(0, 6)}`,
        plan: [],
      });
    }
    expect(warnings).toEqual([]);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(ROWS.length);
  });

  test('evaluate says which keys team code answered, and hands back the old settings it read', async () => {
    const raw: LegacyRaw = {
      ready: { signals: ['notDraft'] },
      readyActions: [],
      turn: undefined,
    };
    const teamRan = runner({ 'board.code.ready': team(READY_ALWAYS) }, {}, raw);
    const ran = await teamRan.run.evaluate(ROWS, CTX);
    expect([...ran.teamKeys]).toEqual(['board.code.ready']);
    expect(ran.legacy).toEqual(raw);
    const failing = runner({ 'board.code.ready': team(READY_THROWS) });
    expect([...(await failing.run.evaluate(ROWS, CTX)).teamKeys]).toEqual([]);
    expect([...(await runner({}).run.evaluate(ROWS, CTX)).teamKeys]).toEqual(
      []
    );
  });

  test('team code can read CODE_API_VERSION', async () => {
    const ts = `export default function (): ReadyConfig {\n  return { ready: 'v' + CODE_API_VERSION, actions: [] };\n}\n`;
    const { run } = runner({ 'board.code.ready': team(ts) });
    const { byUrl } = await run.evaluate(ROWS.slice(0, 1), CTX);
    expect(byUrl.get(ROWS[0]!.webUrl!)?.ready).toBe('v1');
  });

  test('a throw falls back for every row with one warning, and sticks until the .js changes', async () => {
    const reads: Partial<Record<CodeKey, CodeRead>> = {
      'board.code.ready': team(READY_THROWS),
    };
    const { run, batches } = runner(reads);
    const first = await run.evaluate(ROWS, CTX);
    for (const row of ROWS)
      expect(first.byUrl.get(row.webUrl!)).toEqual(legacy(row));
    expect(first.warnings).toHaveLength(1);
    expect(first.warnings[0]).toMatchObject({
      key: 'board.code.ready',
      kind: 'threw',
      ownersOnly: false,
    });
    expect(first.warnings[0]!.message).toContain('no ready today');

    const second = await run.evaluate(ROWS, CTX);
    expect(batches).toHaveLength(1);
    expect(second.warnings).toEqual(first.warnings);

    reads['board.code.ready'] = team(READY_ALWAYS);
    const third = await run.evaluate(ROWS, CTX);
    expect(batches).toHaveLength(2);
    expect(third.warnings).toEqual([]);
  });

  test('a first timeout is retried once and the retry lands', async () => {
    const sandbox = counting([
      { ok: false, kind: 'timeout', error: 'Stopped after 50 ms' },
    ]);
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      { sandbox: sandbox.sandbox }
    );
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    expect(sandbox.batches).toHaveLength(2);
    expect(warnings).toEqual([]);
    expect(byUrl.get(ROWS[0]!.webUrl!)?.ready).toStartWith('team says');
  });

  test('a second timeout falls back with a timeout warning', async () => {
    const stop: BatchResult = {
      ok: false,
      kind: 'timeout',
      error: 'Stopped after 50 ms',
    };
    const sandbox = counting([stop, stop]);
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      { sandbox: sandbox.sandbox }
    );
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    expect(sandbox.batches).toHaveLength(2);
    expect(warnings).toMatchObject([
      { key: 'board.code.ready', kind: 'timeout' },
    ]);
    expect(byUrl.get(ROWS[0]!.webUrl!)).toEqual(legacy(ROWS[0]!));
  });

  test('a wrong-shape value falls back for every row with a shape warning', async () => {
    const ts = `export default function (): AuthorReason | null {\n  return 'sleeping' as AuthorReason;\n}\n`;
    const { run } = runner({ 'board.code.authorTurn': team(ts) });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) expect(byUrl.get(row.webUrl!)).toEqual(legacy(row));
    expect(warnings).toMatchObject([
      { key: 'board.code.authorTurn', kind: 'shape' },
    ]);
  });

  test('a plan item outside the menu, or a label with a comma, is the wrong shape', async () => {
    for (const plan of [
      `[{ kind: 'deploy' }]`,
      `[{ kind: 'label', names: ['a,b'] }]`,
      `'clearDraft'`,
    ]) {
      const ts = readyReturning(`{ ready: 'x', actions: ${plan} }`);
      const { run } = runner({ 'board.code.ready': team(ts) });
      const { warnings } = await run.evaluate(ROWS.slice(0, 1), CTX);
      expect(warnings).toMatchObject([
        { key: 'board.code.ready', kind: 'shape' },
      ]);
    }
  });

  test('a team plan lands as the row plan, with fields outside the menu dropped', async () => {
    const ts = `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: null, actions: [{ kind: 'label', names: ['ready'], color: 'red' } as ReadyAction, { kind: 'slack' }] };\n}\n`;
    const { run } = runner({ 'board.code.ready': team(ts) });
    const { byUrl } = await run.evaluate(ROWS.slice(0, 1), CTX);
    expect(byUrl.get(ROWS[0]!.webUrl!)?.plan).toEqual([
      { kind: 'label', names: ['ready'] },
      { kind: 'slack' },
    ]);
  });

  test('a ReadyConfig fills both the ready reason and the plan', async () => {
    const ts = readyReturning(
      `{ ready: 'ship it', actions: [{ kind: 'clearDraft' }, { kind: 'slack' }] }`
    );
    const { run } = runner({ 'board.code.ready': team(ts) }, {}, OLD_PLAN);
    const { byUrl, warnings, teamKeys } = await run.evaluate(ROWS, CTX);
    expect(warnings).toEqual([]);
    expect([...teamKeys]).toEqual(['board.code.ready']);
    for (const row of ROWS)
      expect(byUrl.get(row.webUrl!)).toEqual({
        ...legacy(row, OLD_PLAN),
        ready: 'ship it',
        plan: [{ kind: 'clearDraft' }, { kind: 'slack' }],
      });
  });

  test('one unknown action kind makes the whole result the wrong shape: the old reason, no plan, a shape warning', async () => {
    const ts = readyReturning(`{ ready: 'x', actions: [{ kind: 'nope' }] }`);
    const { run } = runner({ 'board.code.ready': team(ts) }, {}, OLD_PLAN);
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS)
      expect(byUrl.get(row.webUrl!)).toEqual({
        ...legacy(row, OLD_PLAN),
        plan: [],
      });
    expect(warnings).toMatchObject([
      { key: 'board.code.ready', kind: 'shape' },
    ]);
    expect(warnings[0]!.message).toContain('ReadyConfig');
  });

  test('the old string | null shape is the wrong shape, with a warning naming ReadyConfig', async () => {
    for (const value of [`'posted'`, 'null']) {
      const { run } = runner(
        { 'board.code.ready': team(readyReturning(value)) },
        {},
        OLD_PLAN
      );
      const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
      for (const row of ROWS)
        expect(byUrl.get(row.webUrl!)).toEqual({
          ...legacy(row, OLD_PLAN),
          plan: [],
        });
      expect(warnings).toMatchObject([
        { key: 'board.code.ready', kind: 'shape' },
      ]);
      expect(warnings[0]!.message).toContain('which is not ReadyConfig');
    }
  });

  test('a shape warning says which part of the ReadyConfig is wrong', async () => {
    for (const [value, why] of <[string, string][]>[
      [
        `{ ready: 'x', actions: [{ kind: 'slack' }, { kind: 'clearDraft' }, { kind: 'nope' }] }`,
        "action 3 is not one of the board's actions",
      ],
      [
        `{ ready: 'x', actions: [{ kind: 'label', names: [] }] }`,
        "action 1 is not one of the board's actions",
      ],
      [`{ ready: 3, actions: [] }`, 'ready is not a string or null'],
      [`{ ready: 'x', actions: { kind: 'slack' } }`, 'actions is not a list'],
      [`{ ready: 'x' }`, 'it needs exactly ready and actions'],
      [`'posted'`, 'it is not an object'],
    ]) {
      const { run } = runner({
        'board.code.ready': team(readyReturning(value)),
      });
      const { warnings } = await run.evaluate(ROWS.slice(0, 1), CTX);
      expect(warnings[0]!.message).toEndWith(
        `which is not ReadyConfig: ${why}`
      );
    }
  });

  test('a sandbox that did not start is one load warning, under ready when ready has code, so its banner names Set to ready', async () => {
    const { run } = runner(
      {
        'board.code.ready': team(READY_ALWAYS),
        'board.code.authorTurn': team(
          "export default function (): AuthorReason | null {\n  return 'threads';\n}\n"
        ),
      },
      { sandbox: () => Promise.reject(new Error('wasm would not start')) }
    );
    const { warnings } = await run.evaluate(ROWS, CTX);
    expect(warnings.map(w => [w.key, w.kind])).toEqual([
      ['board.code.ready', 'load'],
    ]);
  });

  test('a config missing a field, with an extra field, or not a plain object is the wrong shape', async () => {
    for (const value of [
      `{ ready: 'x' }`,
      `{ actions: [] }`,
      `{ ready: 'x', actions: [], note: 'hi' }`,
      `[{ ready: 'x', actions: [] }]`,
      `{ ready: 3, actions: [] }`,
      `{ ready: 'x', actions: { kind: 'slack' } }`,
    ]) {
      const { run } = runner({
        'board.code.ready': team(readyReturning(value)),
      });
      const { warnings } = await run.evaluate(ROWS.slice(0, 1), CTX);
      expect({ value, warnings }).toMatchObject({
        value,
        warnings: [{ key: 'board.code.ready', kind: 'shape' }],
      });
    }
  });

  test('a blank reason with actions reads as not ready and keeps the actions', async () => {
    const ts = readyReturning(`{ ready: '  ', actions: [{ kind: 'slack' }] }`);
    const { run } = runner({ 'board.code.ready': team(ts) });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    expect(warnings).toEqual([]);
    for (const row of ROWS) {
      expect(byUrl.get(row.webUrl!)?.ready).toBeNull();
      expect(byUrl.get(row.webUrl!)?.plan).toEqual([{ kind: 'slack' }]);
    }
  });

  test('a throwing ready function gives the old reason and an empty plan', async () => {
    const { run } = runner(
      { 'board.code.ready': team(READY_THROWS) },
      {},
      OLD_PLAN
    );
    const first = await run.evaluate(ROWS, CTX);
    const inWindow = await run.evaluate(ROWS, CTX);
    for (const { byUrl } of [first, inWindow])
      for (const row of ROWS)
        expect(byUrl.get(row.webUrl!)).toEqual({
          ...legacy(row, OLD_PLAN),
          plan: [],
        });
  });

  test('a ready sandbox that did not start gives the old reason and an empty plan', async () => {
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      { sandbox: () => Promise.reject(new Error('wasm would not start')) },
      OLD_PLAN
    );
    const { byUrl } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS)
      expect(byUrl.get(row.webUrl!)).toEqual({
        ...legacy(row, OLD_PLAN),
        plan: [],
      });
  });

  test('with no running ready code (none, unsigned, held, incomplete) the old reason and the old plan apply', async () => {
    for (const read of [
      { kind: 'none' },
      { kind: 'unsigned' },
      { kind: 'held' },
      { kind: 'incomplete', ts: READY_ALWAYS, why: 'stale' },
    ] as CodeRead[]) {
      const { run } = runner({ 'board.code.ready': read }, {}, OLD_PLAN);
      const { byUrl } = await run.evaluate(ROWS, CTX);
      for (const row of ROWS)
        expect(byUrl.get(row.webUrl!)).toEqual(legacy(row, OLD_PLAN));
      expect(legacy(ROWS[0]!, OLD_PLAN).plan).toHaveLength(2);
    }
  });

  test('a failing turn key keeps the old ready plan', async () => {
    const ts = `export default function (): AuthorReason | null {\n  throw new Error('no turn');\n}\n`;
    const { run } = runner({ 'board.code.authorTurn': team(ts) }, {}, OLD_PLAN);
    const { byUrl } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS)
      expect(byUrl.get(row.webUrl!)).toEqual(legacy(row, OLD_PLAN));
  });

  test('an 81-character reason is truncated to 80, not a failure', async () => {
    const ts = `export default function (): ReadyConfig {\n  return { ready: 'x'.repeat(81), actions: [] };\n}\n`;
    const { run } = runner({ 'board.code.ready': team(ts) });
    const { byUrl, warnings } = await run.evaluate(ROWS.slice(0, 1), CTX);
    expect(warnings).toEqual([]);
    expect(byUrl.get(ROWS[0]!.webUrl!)?.ready).toHaveLength(80);
  });

  test('an incomplete pair falls back with an incomplete warning for owners', async () => {
    const { run, batches } = runner({
      'board.code.ready': {
        kind: 'incomplete',
        ts: READY_ALWAYS,
        why: 'stale',
      },
    });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) expect(byUrl.get(row.webUrl!)).toEqual(legacy(row));
    expect(warnings).toMatchObject([
      { key: 'board.code.ready', kind: 'incomplete', ownersOnly: true },
    ]);
    expect(batches).toEqual([]);
  });

  test('a held scope falls back with a held warning', async () => {
    const { run, batches } = runner({ 'board.code.ready': { kind: 'held' } });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) expect(byUrl.get(row.webUrl!)).toEqual(legacy(row));
    expect(warnings).toMatchObject([
      { key: 'board.code.ready', kind: 'held', ownersOnly: false },
    ]);
    expect(batches).toEqual([]);
  });

  test('a second evaluate with one changed row runs only that row', async () => {
    const { run, batches } = runner({ 'board.code.ready': team(READY_ALWAYS) });
    await run.evaluate(ROWS, CTX);
    const changed = ROWS.map((row, i) =>
      i === 2 ? { ...row, title: 'WIDGET-0 Renamed' } : row
    );
    const { byUrl } = await run.evaluate(changed, CTX);
    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(1);
    expect(byUrl.get(ROWS[2]!.webUrl!)?.ready).toBe('team says WIDGET');
    expect(byUrl.size).toBe(ROWS.length);
  });

  test('a row whose threads arrive later runs again', async () => {
    const ts = `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: mr.threads === undefined ? null : 'threads ' + mr.threads.awaiting, actions: [] };\n}\n`;
    const { run, batches } = runner({ 'board.code.ready': team(ts) });
    const early = fixtureRow({
      threadSummary: undefined,
      myThreads: undefined,
    });
    expect(
      (await run.evaluate([early], CTX)).byUrl.get(early.webUrl!)?.ready
    ).toBeNull();
    const late = {
      ...early,
      threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
    };
    expect(
      (await run.evaluate([late], CTX)).byUrl.get(early.webUrl!)?.ready
    ).toBe('threads 2');
    expect(batches).toHaveLength(2);
  });

  test('a changed ctx.me runs every row again', async () => {
    const { run, batches } = runner({ 'board.code.ready': team(READY_ALWAYS) });
    await run.evaluate(ROWS, CTX);
    await run.evaluate(ROWS, { ...CTX, me: 'ravi' });
    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(ROWS.length);
  });

  test('a cached value older than five minutes runs again', async () => {
    const { run, batches } = runner({ 'board.code.ready': team(READY_ALWAYS) });
    await run.evaluate(ROWS, CTX);
    await run.evaluate(ROWS, { ...CTX, now: '2026-11-22T12:04:00.000Z' });
    expect(batches).toHaveLength(1);
    await run.evaluate(ROWS, { ...CTX, now: '2026-11-22T12:06:00.000Z' });
    expect(batches).toHaveLength(2);
  });

  test('a sandbox that fails to load answers legacy values and a load warning, and caches nothing', async () => {
    let fail = true;
    const working = counting();
    const sandbox = () =>
      fail
        ? Promise.reject(new Error('wasm would not start'))
        : working.sandbox();
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      { sandbox }
    );
    const first = await run.evaluate(ROWS, CTX);
    for (const row of ROWS)
      expect(first.byUrl.get(row.webUrl!)).toEqual(legacy(row));
    expect(first.warnings).toMatchObject([{ kind: 'load' }]);
    expect(first.warnings[0]!.message).toContain('wasm would not start');
    fail = false;
    const second = await run.evaluate(ROWS, CTX);
    expect(second.warnings).toEqual([]);
    expect(second.byUrl.get(ROWS[0]!.webUrl!)?.ready).toStartWith('team says');
  });

  test('a .ts with a type error but a working .js runs, and warns types on the next refresh', async () => {
    const ts = `export default function (mr: CodeMR): ReadyConfig {\n  const n: number = mr.title;\n  return { ready: 'ran', actions: [] };\n}\n`;
    const compiled = compileCode(ts);
    if (!compiled.ok) throw new Error('did not compile');
    const { run, scheduled } = runner({
      'board.code.ready': { kind: 'ok', ts, js: compiled.js, team: 'widgets' },
    });
    const first = await run.evaluate(ROWS.slice(0, 1), CTX);
    expect(first.byUrl.get(ROWS[0]!.webUrl!)?.ready).toBe('ran');
    expect(first.warnings).toEqual([]);
    expect(scheduled).toHaveLength(1);
    scheduled.shift()!();
    const second = await run.evaluate(ROWS.slice(0, 1), CTX);
    expect(second.byUrl.get(ROWS[0]!.webUrl!)?.ready).toBe('ran');
    expect(second.warnings).toMatchObject([
      { key: 'board.code.ready', kind: 'types', ownersOnly: true },
    ]);
    expect(second.warnings[0]!.message).toContain('line 2');
    await run.evaluate(ROWS.slice(0, 1), CTX);
    expect(scheduled).toHaveLength(0);
  });
});

describe('evaluate: fix round', () => {
  const AUTHOR_THREADS = `export default function (): AuthorReason | null {\n  return 'threads';\n}\n`;

  test("one key's failure leaves the other keys on team code", async () => {
    const { run } = runner({
      'board.code.ready': team(READY_THROWS),
      'board.code.authorTurn': team(AUTHOR_THREADS),
    });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) {
      expect(byUrl.get(row.webUrl!)?.ready).toEqual(legacy(row).ready);
      expect(byUrl.get(row.webUrl!)?.authorTurn).toBe('threads');
    }
    expect(warnings.map(w => [w.key, w.kind])).toEqual([
      ['board.code.ready', 'threw'],
    ]);
  });

  test('a .js that is not valid JavaScript falls back with a load warning that sticks until it changes', async () => {
    const broken: CodeRead = {
      kind: 'ok',
      ts: READY_ALWAYS,
      js: '"use strict";\nexports.default = function ( {',
      team: 'widgets',
    };
    const { run, batches } = runner({ 'board.code.ready': broken });
    const first = await run.evaluate(ROWS, CTX);
    expect(first.warnings.map(w => w.kind)).toEqual(['load']);
    for (const row of ROWS)
      expect(first.byUrl.get(row.webUrl!)).toEqual(legacy(row));
    const again = await run.evaluate(ROWS, CTX);
    expect(again.warnings.map(w => w.kind)).toEqual(['load']);
    expect(batches).toHaveLength(1);
  });

  test('an empty or blank ready reason reads as not ready', async () => {
    const blank = `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: mr.title.length > 3 ? '   ' : '', actions: [] };\n}\n`;
    const { run } = runner({ 'board.code.ready': team(blank) });
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) expect(byUrl.get(row.webUrl!)?.ready).toBeNull();
    expect(warnings).toEqual([]);
  });

  test("a /member evaluate of one author's rows does not throw away the other rows' cache", async () => {
    const { run, batches } = runner({ 'board.code.ready': team(READY_ALWAYS) });
    await run.evaluate(ROWS, CTX);
    await run.evaluate(ROWS.slice(0, 1), CTX);
    await run.evaluate(ROWS, CTX);
    expect(batches).toHaveLength(1);
  });

  test('cache entries for rows that left the board go once they are stale', async () => {
    const { run, batches } = runner({ 'board.code.ready': team(READY_ALWAYS) });
    await run.evaluate(ROWS, CTX);
    const later = {
      ...CTX,
      now: new Date(Date.parse(CTX.now) + 6 * 60_000).toISOString(),
    };
    await run.evaluate(ROWS.slice(0, 1), later);
    await run.evaluate(ROWS, later);
    expect(batches.map(b => b.length)).toEqual([
      ROWS.length,
      1,
      ROWS.length - 1,
    ]);
  });

  test('a function that reads absent late fields without a guard throws, and stays fallen back until its .js changes (spec: a failure sticks)', async () => {
    const unguarded = `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: mr.threads!.awaiting > 0 ? 'busy' : null, actions: [] };\n}\n`;
    const early = fixtureRow({
      threadSummary: undefined,
      myThreads: undefined,
    });
    const { run } = runner({ 'board.code.ready': team(unguarded) });
    const first = await run.evaluate([early], CTX);
    expect(first.warnings.map(w => w.kind)).toEqual(['threw']);
    const arrived = {
      ...early,
      threadSummary: { awaiting: 1, replied: 0, resolved: 0 },
    } as ServedRow;
    const second = await run.evaluate([arrived], CTX);
    expect(second.byUrl.get(arrived.webUrl!)?.ready).toEqual(
      legacy(arrived).ready
    );
    expect(second.warnings.map(w => w.kind)).toEqual(['threw']);
  });
});

describe('runOne', () => {
  const asConfig = (code: RowCode) => ({
    ready: code.ready,
    actions: code.plan,
  });

  test('a key with no team code answers the legacy value', async () => {
    const { run } = runner({}, {}, OLD_PLAN);
    const row = ROWS[0]!;
    expect(await run.runOne('board.code.ready', row, CTX)).toEqual({
      ok: true,
      value: asConfig(legacy(row, OLD_PLAN)),
      source: 'legacy',
    });
  });

  test('team code answers its value for that row', async () => {
    const ts = `export default function (): ReadyConfig {\n  return { ready: 'go', actions: [{ kind: 'label', names: ['ready'] }, { kind: 'slack' }] };\n}\n`;
    const { run } = runner({ 'board.code.ready': team(ts) });
    expect(await run.runOne('board.code.ready', ROWS[0]!, CTX)).toEqual({
      ok: true,
      value: {
        ready: 'go',
        actions: [{ kind: 'label', names: ['ready'] }, { kind: 'slack' }],
      },
      source: 'team',
    });
  });

  test('a failing run answers the warning and marks the key failed for the next refresh', async () => {
    const { run, batches } = runner(
      { 'board.code.ready': team(READY_THROWS) },
      {},
      OLD_PLAN
    );
    const answer = await run.runOne('board.code.ready', ROWS[0]!, CTX);
    expect(answer).toMatchObject({
      ok: false,
      warning: { key: 'board.code.ready', kind: 'threw' },
    });
    const { warnings } = await run.evaluate(ROWS, CTX);
    expect(warnings).toMatchObject([
      { key: 'board.code.ready', kind: 'threw' },
    ]);
    expect(batches).toHaveLength(1);
  });

  test('inside the failure window a click runs nothing and answers the failure, not the old plan', async () => {
    const { run, batches } = runner(
      { 'board.code.ready': team(READY_THROWS) },
      {},
      OLD_PLAN
    );
    await run.evaluate(ROWS, CTX);
    const answer = await run.runOne('board.code.ready', ROWS[0]!, {
      ...CTX,
      now: '2026-11-22T12:04:00.000Z',
    });
    expect(answer).toMatchObject({
      ok: false,
      warning: { key: 'board.code.ready', kind: 'threw' },
    });
    if (answer.ok) throw new Error('expected a failure');
    expect(answer.warning.message).toContain('no ready today');
    expect(batches).toHaveLength(1);
  });

  test('a sandbox that did not start answers the failure, not the old plan', async () => {
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      { sandbox: () => Promise.reject(new Error('wasm would not start')) },
      OLD_PLAN
    );
    const answer = await run.runOne('board.code.ready', ROWS[0]!, CTX);
    expect(answer).toMatchObject({
      ok: false,
      warning: { key: 'board.code.ready', kind: 'load' },
    });
    if (answer.ok) throw new Error('expected a failure');
    expect(answer.warning.message).toContain('wasm would not start');
  });

  test('a held key answers the legacy value, as the menu showed', async () => {
    const { run } = runner(
      { 'board.code.ready': { kind: 'held' } },
      {},
      OLD_PLAN
    );
    const row = ROWS[0]!;
    expect(await run.runOne('board.code.ready', row, CTX)).toEqual({
      ok: true,
      value: asConfig(legacy(row, OLD_PLAN)),
      source: 'legacy',
    });
  });

  test('a turn key answers its own field', async () => {
    const { run } = runner({});
    const row = ROWS[0]!;
    expect(await run.runOne('board.code.authorTurn', row, CTX)).toEqual({
      ok: true,
      value: legacy(row).authorTurn,
      source: 'legacy',
    });
  });
});

describe('the convert warning', () => {
  const OLD: LegacyRaw = {
    ready: { signals: ['label'] },
    readyActions: [{ kind: 'label', names: ['Ready'] }],
    turn: { reviewer: [] },
  };
  const converts = (warnings: CodeWarning[]) =>
    warnings.filter(w => w.kind === 'convert');

  test('a signed org whose team store still holds old values and no code gets one owners-only warning', async () => {
    const { run } = runner({}, { readTeamLegacy: () => OLD });
    const { warnings } = await run.evaluate(ROWS, CTX);
    expect(converts(warnings)).toEqual([
      {
        key: 'board.code',
        kind: 'convert',
        ownersOnly: true,
        message:
          "This team's ready and turn settings can move to code: rt settings code convert",
      },
    ]);
  });

  test('it goes away once every key the old values change has code', async () => {
    const reads = {
      'board.code.ready': team(READY_ALWAYS),
      'board.code.reviewerTurn': team(
        'export default function (): ReviewerReason | null {\n  return null;\n}\n'
      ),
    };
    const { run } = runner(reads, { readTeamLegacy: () => OLD });
    expect(converts((await run.evaluate(ROWS, CTX)).warnings)).toEqual([]);
  });

  test('one key the old values change still without code keeps it', async () => {
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      { readTeamLegacy: () => OLD }
    );
    expect(converts((await run.evaluate(ROWS, CTX)).warnings)).toHaveLength(1);
  });

  test('old values that work as the defaults ask for nothing', async () => {
    const { run } = runner(
      {},
      {
        readTeamLegacy: () => ({
          ready: { signals: ['slackPost'] },
          readyActions: [],
          turn: {},
        }),
      }
    );
    expect(converts((await run.evaluate(ROWS, CTX)).warnings)).toEqual([]);
  });

  test('an unsigned org gets no warning', async () => {
    const unsigned = {
      'board.code.ready': { kind: 'unsigned' },
      'board.code.authorTurn': { kind: 'unsigned' },
      'board.code.reviewerTurn': { kind: 'unsigned' },
    } as const;
    const { run } = runner(unsigned, { readTeamLegacy: () => OLD });
    expect(converts((await run.evaluate(ROWS, CTX)).warnings)).toEqual([]);
  });

  test('the team store is not read when no key reads none', async () => {
    let reads = 0;
    const all = {
      'board.code.ready': team(READY_ALWAYS),
      'board.code.authorTurn': { kind: 'held' },
      'board.code.reviewerTurn': { kind: 'held' },
    } as const;
    const { run } = runner(all, {
      readTeamLegacy: () => {
        reads++;
        return OLD;
      },
    });
    await run.evaluate(ROWS, CTX);
    expect(reads).toBe(0);
  });

  test('a code read that throws runs the old computation but asks owners for nothing', async () => {
    const { run } = runner(
      {},
      {
        readCode: key => {
          if (key === 'board.code.ready') throw new Error('unreadable copy');
          return key === 'board.code.authorTurn'
            ? { kind: 'none' }
            : team(
                'export default function (): ReviewerReason | null {\n  return null;\n}\n'
              );
        },
        readTeamLegacy: () => ({ ...OLD, turn: { reviewer: [] } }),
      }
    );
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    expect(converts(warnings)).toEqual([]);
    for (const row of ROWS)
      expect(byUrl.get(row.webUrl ?? '')!.ready).toEqual(legacy(row).ready);
  });

  test('runOne reads a throwing code read as the old computation', async () => {
    const { run } = runner(
      {},
      {
        readCode: () => {
          throw new Error('unreadable copy');
        },
      }
    );
    const row = ROWS[0]!;
    expect(await run.runOne('board.code.ready', row, CTX)).toEqual({
      ok: true,
      value: { ready: legacy(row).ready, actions: legacy(row).plan },
      source: 'legacy',
    });
  });

  test('a held key is not a key without code', async () => {
    const held = {
      'board.code.ready': { kind: 'held' },
      'board.code.reviewerTurn': { kind: 'held' },
    } as const;
    const { run } = runner(held, { readTeamLegacy: () => OLD });
    expect(converts((await run.evaluate(ROWS, CTX)).warnings)).toEqual([]);
  });
});

describe('a sandbox that throws on the host side', () => {
  test("is that key's failure: it falls back with a threw warning and the other keys still run", async () => {
    const real = await loadSandbox();
    const { run } = runner(
      {
        'board.code.ready': team(READY_ALWAYS),
        'board.code.authorTurn': team(
          "export default function (): AuthorReason | null {\n  return 'threads';\n}\n"
        ),
      },
      {
        sandbox: async () => ({
          runBatch: (js, inputs, ctx, limits, globals) => {
            if (js.includes('team says')) throw new Error('newRuntime failed');
            return real.runBatch(js, inputs, ctx, limits, globals);
          },
        }),
      }
    );
    const { byUrl, warnings } = await run.evaluate(ROWS, CTX);
    for (const row of ROWS) {
      const code = byUrl.get(row.webUrl ?? '')!;
      expect(code.ready).toEqual(legacy(row).ready);
      expect(code.authorTurn).toBe('threads');
    }
    expect(warnings).toEqual([
      expect.objectContaining({
        key: 'board.code.ready',
        kind: 'threw',
        message: expect.stringContaining('newRuntime failed'),
      }),
    ]);
  });
});

describe('a fallback leaves a trace', () => {
  test('the first failure of a .js logs one line naming the key; later runs log nothing more', async () => {
    const lines: string[] = [];
    const { run } = runner(
      { 'board.code.ready': team(READY_THROWS) },
      { log: line => void lines.push(line) }
    );
    await run.evaluate(ROWS, CTX);
    await run.evaluate(ROWS, CTX);
    expect(lines.filter(l => l.includes('board.code.ready'))).toHaveLength(1);
    expect(lines.find(l => l.includes('board.code.ready'))).toContain(
      'no ready today'
    );
  });
});

describe('a failure recorded while a run waited for the sandbox', () => {
  test('evaluate and runOne take the fallback instead of running the failed code again', async () => {
    const real = await loadSandbox();
    let batches = 0;
    const counted: Sandbox = {
      runBatch: (js, inputs, ctx, limits, globals) => {
        batches++;
        return real.runBatch(js, inputs, ctx, limits, globals);
      },
    };
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    const { run } = runner(
      { 'board.code.ready': team(READY_THROWS) },
      {
        sandbox: async () => {
          // The first caller waits; the second gets the sandbox at once.
          if (calls++ === 0) await held;
          return counted;
        },
      }
    );
    const first = run.evaluate(ROWS, CTX);
    const second = await run.evaluate(ROWS, CTX);
    expect(batches).toBe(1);
    expect(second.warnings.map(w => w.kind)).toEqual(['threw']);
    release();
    const late = await first;
    expect(batches).toBe(1);
    expect(late.warnings.map(w => w.kind)).toEqual(['threw']);
    for (const row of ROWS)
      expect(late.byUrl.get(row.webUrl ?? '')!.ready).toEqual(
        legacy(row).ready
      );
  });

  test('runOne takes the fallback the same way', async () => {
    const real = await loadSandbox();
    let batches = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    const { run } = runner(
      { 'board.code.ready': team(READY_THROWS) },
      {
        sandbox: async () => {
          if (calls++ === 0) await held;
          return {
            runBatch: (js, inputs, ctx, limits, globals) => {
              batches++;
              return real.runBatch(js, inputs, ctx, limits, globals);
            },
          };
        },
      }
    );
    const row = ROWS[0]!;
    const pending = run.runOne('board.code.ready', row, CTX);
    await run.evaluate(ROWS, CTX);
    release();
    expect(await pending).toMatchObject({
      ok: false,
      warning: { key: 'board.code.ready', kind: 'threw' },
    });
    expect(batches).toBe(1);
  });
});

describe('a failure expires after the stale window', () => {
  const at = (iso: string): CodeCtx => ({ ...CTX, now: iso });
  const TIMEOUT: BatchResult = {
    ok: false,
    kind: 'timeout',
    error: 'Stopped after 50 ms',
  };

  test('a failing key reruns once the window has passed, not before, and recovers if it now runs', async () => {
    const real = await loadSandbox();
    // Two timeouts (the first run and its one retry) fail the key; later
    // batches run for real.
    const script = [TIMEOUT, TIMEOUT];
    let batches = 0;
    const { run } = runner(
      { 'board.code.ready': team(READY_ALWAYS) },
      {
        sandbox: async () => ({
          runBatch: (js, inputs, ctx, limits, globals) => {
            batches++;
            return (
              script.shift() ?? real.runBatch(js, inputs, ctx, limits, globals)
            );
          },
        }),
      }
    );
    const failed = await run.evaluate(ROWS, at('2026-11-22T12:00:00.000Z'));
    expect(batches).toBe(2);
    expect(failed.warnings.map(w => w.kind)).toEqual(['timeout']);

    const within = await run.evaluate(ROWS, at('2026-11-22T12:04:59.000Z'));
    expect(batches).toBe(2);
    expect(within.warnings.map(w => w.kind)).toEqual(['timeout']);
    expect(within.teamKeys.has('board.code.ready')).toBe(false);

    const after = await run.evaluate(ROWS, at('2026-11-22T12:05:01.000Z'));
    expect(batches).toBe(3);
    expect(after.warnings).toEqual([]);
    expect(after.teamKeys.has('board.code.ready')).toBe(true);
  });
});
