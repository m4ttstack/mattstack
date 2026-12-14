import { describe, expect, test } from 'bun:test';

import { DEFAULT_LIMITS, loadSandbox } from './sandbox.ts';

const fn = (body: string) =>
  `"use strict";\nexports.default = function (input, ctx) {\n${body}\n};\n`;

describe('sandbox', () => {
  test('runs a compiled default export over every input', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      fn('return input.n * ctx.factor;'),
      [{ n: 1 }, { n: 2 }, { n: 3 }],
      { factor: 10 }
    );
    expect(result).toEqual({ ok: true, values: [10, 20, 30] });
  });

  test('loadSandbox returns the same promise on later calls', () => {
    expect(loadSandbox()).toBe(loadSandbox());
  });

  test('a throw in any input fails the whole batch with kind threw', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      fn("if (input === 2) throw new Error('two is bad'); return input;"),
      [1, 2, 3],
      {}
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('threw');
    expect(result.error).toContain('two is bad');
  });

  test('an endless loop stops with kind timeout', async () => {
    const sandbox = await loadSandbox();
    const started = performance.now();
    const result = sandbox.runBatch(fn('for (;;) {}'), [1], {});
    const elapsed = performance.now() - started;
    expect(result).toMatchObject({ ok: false, kind: 'timeout' });
    expect(elapsed).toBeLessThan(DEFAULT_LIMITS.timeoutMs + 500);
  });

  // The regex engine runs natively; it must poll the interrupt too, or one
  // backtracking pattern holds the host's event loop past the limit.
  test.each([
    ['a nested quantifier', "/^(a+)+$/.test('a'.repeat(27) + '!')"],
    [
      'a title check',
      "/^(\\w+\\s?)+$/.test('Fix the login redirect loops now and then!')",
    ],
  ])('a catastrophic regex (%s) stops with kind timeout', async (_, body) => {
    const sandbox = await loadSandbox();
    const started = performance.now();
    const result = sandbox.runBatch(fn(`return ${body};`), [1], {});
    const elapsed = performance.now() - started;
    expect(result).toMatchObject({ ok: false, kind: 'timeout' });
    expect(elapsed).toBeLessThan(DEFAULT_LIMITS.timeoutMs + 500);
  });

  test('a thrown value the host cannot print is a threw failure, and the sandbox keeps working', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      fn('throw { toString: 1, valueOf: 1 };'),
      [1],
      {}
    );
    expect(result).toMatchObject({ ok: false, kind: 'threw' });
    expect(sandbox.runBatch(fn('return input + 1;'), [1], {})).toEqual({
      ok: true,
      values: [2],
    });
  });

  test('allocation past memoryBytes fails with kind memory', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      // Arrays, not a doubling string: QuickJS builds strings as ropes and
      // stops them at its length cap before memory runs out. Small literals:
      // filling long arrays took seconds on a hosted Mac and hit the timeout.
      fn('const a = []; for (;;) a.push([1, 2, 3, 4, 5, 6, 7, 8]);'),
      [1],
      {},
      {
        timeoutMs: 5000,
        memoryBytes: 4 * 1024 * 1024,
      }
    );
    expect(result).toMatchObject({ ok: false, kind: 'memory' });
  });

  test('host globals are absent', async () => {
    const sandbox = await loadSandbox();
    const names = ['process', 'require', 'fetch', 'Bun', 'os', 'std'];
    const body = `return ${JSON.stringify(names)}.map((name) => typeof globalThis[name]);`;
    const result = sandbox.runBatch(fn(body), [null], {});
    expect(result).toEqual({
      ok: true,
      values: [names.map(() => 'undefined')],
    });
  });

  test('invalid JavaScript fails with kind load', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch('exports.default = function (', [1], {});
    expect(result).toMatchObject({ ok: false, kind: 'load' });
  });

  test('a module with no default function fails with kind load', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch('exports.other = 1;', [1], {});
    expect(result).toMatchObject({ ok: false, kind: 'load' });
  });

  test('state set by one call is gone in the next', async () => {
    const sandbox = await loadSandbox();
    const js = fn(
      'globalThis.count = (globalThis.count || 0) + 1; return globalThis.count;'
    );
    expect(sandbox.runBatch(js, [null], {})).toEqual({ ok: true, values: [1] });
    expect(sandbox.runBatch(js, [null], {})).toEqual({ ok: true, values: [1] });
  });

  test('a long error message is capped at 300 characters', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      fn("throw new Error('e'.repeat(2000));"),
      [1],
      {}
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.length).toBeLessThanOrEqual(300);
  });

  test('an undefined return crosses as null', async () => {
    const sandbox = await loadSandbox();
    expect(sandbox.runBatch(fn('return undefined;'), [1, 2], {})).toEqual({
      ok: true,
      values: [null, null],
    });
  });
  test('team code that replaces JSON or push cannot change what the host reads', async () => {
    const sandbox = await loadSandbox();
    for (const override of [
      "JSON.stringify = () => '[1,2,3,4]';",
      'JSON.parse = () => [];',
      'Array.prototype.push = function () { return 0; };',
      "__json.stringify = () => '[1,2,3,4]';",
    ]) {
      const js = `${override}\nexports.default = function (input) { return input; };\n`;
      expect(sandbox.runBatch(js, [1], {})).toEqual({ ok: true, values: [1] });
    }
  });

  test('a batch whose output does not line up with its inputs fails with kind threw', async () => {
    const sandbox = await loadSandbox();
    const js = `Array.prototype.toJSON = function () { return [1, 2, 3, 4]; };\nexports.default = function (input) { return input; };\n`;
    expect(sandbox.runBatch(js, [1], {})).toMatchObject({
      ok: false,
      kind: 'threw',
    });
  });

  test('a thrown promise is reported as a throw, not a handle error', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(fn('throw Promise.resolve(1);'), [1], {});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.kind).toBe('threw');
    expect(result.error).not.toContain('Lifetime');
  });

  test('a promise thrown while loading fails with kind load', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch('throw Promise.resolve(1);', [1], {});
    expect(result).toMatchObject({ ok: false, kind: 'load' });
  });
  test('globals the host passes are readable by team code', async () => {
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      fn('return CODE_API_VERSION;'),
      [1],
      {},
      DEFAULT_LIMITS,
      { CODE_API_VERSION: 1 }
    );
    expect(result).toEqual({ ok: true, values: [1] });
  });

  test('team code may declare a top-level name that a global or the runner also uses', async () => {
    const sandbox = await loadSandbox();
    const js = `const CODE_API_VERSION = 2;\nconst __json = 'mine';\nexports.default = function () { return [CODE_API_VERSION, __json]; };\n`;
    const result = sandbox.runBatch(js, [1], {}, DEFAULT_LIMITS, {
      CODE_API_VERSION: 1,
    });
    expect(result).toEqual({ ok: true, values: [[2, 'mine']] });
  });
});
