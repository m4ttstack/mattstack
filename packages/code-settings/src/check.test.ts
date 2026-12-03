import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';

import { checkCode, compileCode, sourceHashOf } from './check.ts';
import { loadSandbox } from './sandbox.ts';

const TYPES = `
declare const CODE_API_VERSION: 1;
interface CodeMR { title: string; labels: string[]; threads?: { awaiting: number } }
interface CodeCtx { me: string | null }
`;
const SIGNATURE = { params: ['CodeMR', 'CodeCtx'], returns: 'string | null' };

const VALID = `export default function (mr: CodeMR, ctx: CodeCtx): string | null {
  return mr.labels.includes('ready') ? 'Labelled ready' : null;
}
`;

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('compileCode', () => {
  test('a valid function compiles and its output runs in the sandbox', async () => {
    const compiled = compileCode(VALID);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;
    const sandbox = await loadSandbox();
    const result = sandbox.runBatch(
      compiled.js,
      [{ labels: ['ready'] }, { labels: [] }],
      { me: null }
    );
    expect(result).toEqual({ ok: true, values: ['Labelled ready', null] });
  });

  test("the output's header hash matches the source", () => {
    const compiled = compileCode(VALID);
    if (!compiled.ok) throw new Error('did not compile');
    expect(compiled.js.split('\n')[0]).toBe(`// source-sha256: ${sha(VALID)}`);
    expect(sourceHashOf(compiled.js)).toBe(sha(VALID));
  });

  test('a value import is refused', () => {
    const compiled = compileCode(
      `import fs from "node:fs";\nexport default function () { return null; }`
    );
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics[0]?.line).toBe(1);
  });

  test('a type-only import is refused', () => {
    const compiled = compileCode(
      `import type { X } from "./a";\nexport default function () { return null; }`
    );
    expect(compiled.ok).toBe(false);
  });

  test('a top-level await is refused at the await, since the sandbox cannot load it', () => {
    for (const source of [
      `await Promise.resolve(1);\nexport default function (): string | null { return null; }\n`,
      `for await (const x of []) {}\nexport default function (): string | null { return null; }\n`,
      `await using x = { async [Symbol.asyncDispose]() {} };\nexport default function (): string | null { return null; }\n`,
    ]) {
      const compiled = compileCode(source);
      expect(compiled.ok).toBe(false);
      if (compiled.ok) continue;
      expect(compiled.diagnostics[0]).toMatchObject({ line: 1, column: 1 });
      expect(compiled.diagnostics[0]!.message).toMatch(/await/);
    }
  });

  test('await inside an async function is not a top-level await', () => {
    const compiled = compileCode(
      `async function later() { await Promise.resolve(1); }\nvoid later;\nexport default function (): string | null { return null; }\n`
    );
    expect(compiled.ok).toBe(true);
  });

  test('a dynamic import is refused', () => {
    const compiled = compileCode(
      `export default function () { void import("node:fs"); return null; }`
    );
    expect(compiled.ok).toBe(false);
  });

  test('a named export is refused', () => {
    const compiled = compileCode(
      `export const x = 1;\nexport default function () { return null; }`
    );
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics[0]?.line).toBe(1);
  });

  test('a re-export is refused', () => {
    const compiled = compileCode(
      `export { x } from "./x";\nexport default function () { return null; }`
    );
    expect(compiled.ok).toBe(false);
  });

  test('a syntax error is a diagnostic with a line', () => {
    const compiled = compileCode(
      `export default function () {\n  return (;\n}`
    );
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics[0]?.line).toBe(2);
  });
  test('import.meta is refused', () => {
    const compiled = compileCode(
      `export default function () {\n  return import.meta.url;\n}`
    );
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics[0]?.line).toBe(2);
  });

  test.each([
    ['// @ts-nocheck', 1],
    ['  // @ts-ignore', 2],
    ['  /* @ts-expect-error */', 2],
  ])('%s, which turns the type check off, is refused', (comment, line) => {
    const source =
      line === 1
        ? `${comment}\n${VALID}`
        : VALID.replace('  return', `${comment}\n  return`);
    const compiled = compileCode(source);
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics).toEqual([
      expect.objectContaining({
        line,
        message: 'Team code cannot turn off the type check.',
      }),
    ]);
  });

  test('a directive before a property-access dot is refused too', () => {
    const source = `export default function (mr: CodeMR, ctx: CodeCtx): string | null {
  return mr
    // @ts-ignore
    .titel;
}
`;
    const compiled = compileCode(source);
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics).toEqual([
      expect.objectContaining({
        line: 3,
        message: 'Team code cannot turn off the type check.',
      }),
    ]);
  });

  test('the same words inside a string are not a directive', () => {
    const compiled = compileCode(
      VALID.replace("'Labelled ready'", "'// @ts-ignore'")
    );
    expect(compiled.ok).toBe(true);
  });

  test('a second default export is reported at its own line', () => {
    const compiled = compileCode(
      `export default function () { return null; }\nconst x = 1;\nexport default x;\n`
    );
    expect(compiled.ok).toBe(false);
    if (compiled.ok) return;
    expect(compiled.diagnostics.map(d => d.line)).toContain(3);
  });
});

describe('checkCode', () => {
  test('a valid function passes', () => {
    expect(checkCode(VALID, TYPES, SIGNATURE)).toEqual([]);
  });

  test('a default export with the wrong return type yields a diagnostic with a line', () => {
    const source = `// returns a count\nexport default function (mr: CodeMR) {\n  return mr.labels.length;\n}\n`;
    const diagnostics = checkCode(source, TYPES, SIGNATURE);
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]?.line).toBe(2);
  });

  test('a type error inside the body yields a diagnostic', () => {
    const source = `export default function (mr: CodeMR) {\n  const n: number = mr.title;\n  return null;\n}\n`;
    const diagnostics = checkCode(source, TYPES, SIGNATURE);
    expect(diagnostics.map(d => d.line)).toContain(2);
  });

  test('an unguarded read of an optional field yields a diagnostic under strict', () => {
    const source = `export default function (mr: CodeMR) {\n  return mr.threads.awaiting > 0 ? 'x' : null;\n}\n`;
    expect(checkCode(source, TYPES, SIGNATURE).length).toBeGreaterThan(0);
  });

  test('no default export yields a diagnostic', () => {
    const diagnostics = checkCode(`const x = 1;\n`, TYPES, SIGNATURE);
    expect(diagnostics.length).toBe(1);
    expect(diagnostics[0]?.message).toContain('export default');
  });

  test('Array.prototype.includes and optional chaining type-check', () => {
    const source = `export default function (mr: CodeMR, ctx: CodeCtx): string | null {
  return [1, 2].includes(mr.threads?.awaiting ?? 0) && ctx.me?.startsWith('a') ? 'ok' : null;
}
`;
    expect(checkCode(source, TYPES, SIGNATURE)).toEqual([]);
  });

  test('the global types are visible without an import', () => {
    const source = `export default function (): string | null {\n  return CODE_API_VERSION === 1 ? null : 'old';\n}\n`;
    expect(checkCode(source, TYPES, SIGNATURE)).toEqual([]);
  });
});
