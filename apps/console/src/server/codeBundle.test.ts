// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const PROBE = join(__dirname, 'code-bundle-probe.ts');

describe('the console server checks team code from its bundle alone', () => {
  it('bun build --target bun as build:bundle runs it, from a folder with no node_modules', () => {
    const dir = mkdtempSync(join(tmpdir(), 'console-code-bundle-'));
    // The probe imports rt-client; it reads a throwaway home, never the real one.
    const home = mkdtempSync(join(tmpdir(), 'console-code-bundle-home-'));
    const env = { ...process.env, HOME: home, NODE_ENV: 'test' };
    try {
      const built = spawnSync(
        'bun',
        [
          'build',
          '--target',
          'bun',
          '--define',
          'MATTSTACK_HELPER_BUNDLE=true',
          '--outdir',
          dir,
          PROBE,
        ],
        { cwd: dir, env, encoding: 'utf8' }
      );
      expect(built.status, built.stderr).toBe(0);
      const names = readdirSync(dir, { recursive: true }).map(String);
      expect(
        names.some(
          n =>
            n.includes('node_modules') ||
            n.endsWith('.wasm') ||
            (n.startsWith('lib.') && n.endsWith('.d.ts'))
        )
      ).toBe(false);
      const ran = spawnSync('bun', [join(dir, 'code-bundle-probe.js')], {
        cwd: dir,
        env,
        encoding: 'utf8',
      });
      expect(ran.stderr).toBe('');
      expect(ran.stdout.trim()).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});
