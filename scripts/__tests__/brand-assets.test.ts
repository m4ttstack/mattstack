import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  eyeFor,
  ICON_EYE_MIN,
  iconWithMargin,
  KNIGHT_PATH,
  LOGOS,
  MARK_EYE_MIN,
  master,
  packIco,
  SITE,
  TRAY,
  withoutEye,
} from '../gen-brand-assets';

// SHA-256 of each master as published in the horsey design system.
const MASTERS: Record<string, string> = {
  'horsey-app-icon.svg': '58bbc8584c7444887ea3baf0fb66f210ed733ab707c47273d6733c1b1acfd8c2',
  'horsey-mark-ink.svg': '5a1247129f7613dd340c6a897a2b052681de3a621f5a1faae8175c932b8e1301',
  'horsey-mark-signal.svg': '82e00474a9613276263670994a39cc61749900bc240b47ceaaa650e48e31080e',
  'horsey-mark-solid.svg': 'df8f1c7cfd2b950c5c007f4540ad51b1c58a93cf18c009f1773ae1a20a975260',
};

describe('horsey brand masters', () => {
  for (const [name, sha] of Object.entries(MASTERS)) {
    test(`${name} is byte for byte the design system's master`, () => {
      const hash = createHash('sha256').update(readFileSync(join(LOGOS, name))).digest('hex');
      expect(hash).toBe(sha);
    });
  }
});

describe('eye rules', () => {
  const signal = master('horsey-mark-signal.svg');

  test('marks drop the eye below 24 px and keep it from 24 px', () => {
    expect(eyeFor(signal, 16, MARK_EYE_MIN)).not.toContain('<circle');
    expect(eyeFor(signal, MARK_EYE_MIN, MARK_EYE_MIN)).toContain('<circle');
  });

  test('the app icon drops the eye below 32 px', () => {
    const icon = master('horsey-app-icon.svg');
    expect(eyeFor(icon, 16, ICON_EYE_MIN)).not.toContain('<circle');
    expect(eyeFor(icon, 32, ICON_EYE_MIN)).toContain('<circle');
  });

  test('removing the eye leaves the knight path untouched', () => {
    expect(withoutEye(signal)).toContain(`d="${KNIGHT_PATH}"`);
  });

  test('the icon margin wraps the master without changing it', () => {
    const icon = master('horsey-app-icon.svg');
    const wrapped = iconWithMargin(icon);
    expect(wrapped).toContain('translate(100 100) scale(0.8046875)');
    expect(wrapped).toContain(`d="${KNIGHT_PATH}"`);
  });
});

describe('packIco', () => {
  test('writes an icon directory entry per PNG, pointing at its bytes', () => {
    const a = new Uint8Array([1, 2, 3]);
    const b = new Uint8Array([4, 5]);
    const ico = packIco([{ px: 16, data: a }, { px: 32, data: b }]);
    const v = new DataView(ico.buffer);
    expect(v.getUint16(2, true)).toBe(1);
    expect(v.getUint16(4, true)).toBe(2);
    expect(v.getUint8(6)).toBe(16);
    expect(v.getUint32(6 + 12, true)).toBe(38);
    expect(Array.from(ico.slice(38, 41))).toEqual([1, 2, 3]);
    expect(v.getUint32(22 + 12, true)).toBe(41);
  });
});

describe('generated files are committed', () => {
  test.each([
    join(TRAY, 'AppIcon.icns'),
    join(TRAY, 'Resources/horsey-menubar.png'),
    join(TRAY, 'Resources/horsey-menubar@2x.png'),
    join(SITE, 'favicon.ico'),
    join(SITE, 'favicon.svg'),
    join(SITE, 'apple-touch-icon.png'),
  ])('%s', (path) => {
    expect(existsSync(path)).toBe(true);
  });
});
