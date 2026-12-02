import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { childEnv } from '../../../../lib/subprocess.ts';

const PROBE = join(
  import.meta.dir,
  '..',
  '..',
  'scripts',
  'code-bundle-probe.ts'
);

function run(cmd: string[], cwd: string) {
  const res = Bun.spawnSync(cmd, {
    cwd,
    env: childEnv(),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: res.exitCode,
    out: res.stdout.toString(),
    err: res.stderr.toString(),
  };
}

/** Only what the build wrote: no node_modules, no typescript/lib, no .wasm. */
function onlyBuilt(dir: string): void {
  const names = readdirSync(dir, { recursive: true }).map(String);
  expect(names.some(n => n.includes('node_modules'))).toBe(false);
  expect(names.some(n => n.endsWith('.wasm'))).toBe(false);
  expect(names.some(n => n.startsWith('lib.') && n.endsWith('.d.ts'))).toBe(
    false
  );
}

describe('the board code defaults work from a bundle alone', () => {
  test('bun build --target bun, run from a folder with nothing beside it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-code-bundle-'));
    try {
      const built = run(
        ['bun', 'build', '--target', 'bun', '--outdir', dir, PROBE],
        dir
      );
      expect(built.err).not.toContain('error');
      expect(built.code).toBe(0);
      onlyBuilt(dir);
      const ran = run(['bun', join(dir, 'code-bundle-probe.js')], dir);
      expect(ran.err).toBe('');
      expect(ran.out.trim()).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('bun build --compile, the binary run alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'board-code-compile-'));
    try {
      const bin = join(dir, 'probe');
      const built = run(
        ['bun', 'build', '--compile', '--outfile', bin, PROBE],
        dir
      );
      expect(built.code).toBe(0);
      expect(existsSync(bin)).toBe(true);
      onlyBuilt(dir);
      const ran = run([bin], dir);
      expect(ran.err).toBe('');
      expect(ran.out.trim()).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
