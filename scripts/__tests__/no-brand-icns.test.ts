import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { brandAssetsDir } from '../../packages/brand/src/node.ts';
import { planBrandAssets } from '../gen-brand-assets';

const ROOT = resolve(import.meta.dir, '../..');

let out = '';
afterEach(() => {
  if (out) rmSync(out, { recursive: true, force: true });
  out = '';
});

// iconutil ships only with macOS, so this runs in the unit-macos job (scripts/ci/macos-only-tests.txt).
test.skipIf(process.platform !== 'darwin')('the icns files are what iconutil builds from the committed iconsets', () => {
  out = mkdtempSync(join(tmpdir(), 'icns-'));
  for (const { iconset, out: committed } of planBrandAssets(brandAssetsDir(), ROOT).icns) {
    const built = join(out, 'x.icns');
    const r = Bun.spawnSync(['iconutil', '-c', 'icns', iconset, '-o', built]);
    expect(r.exitCode).toBe(0);
    expect(readFileSync(built).equals(readFileSync(committed))).toBe(true);
  }
});
