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
  'horsey-app-icon.svg': '2e842bcb45b0b52caf6778bc6c1c576774d1256108986443fb14fbce1d3906dd',
  'horsey-mark-ink.svg': '8c0c639e5716eab17f34bd76c3e75fb94be8e545b6796b66204588d41671ed98',
  'horsey-mark-signal.svg': '7fa7a6f4d3bceb202b617e2f2e1d9da1f0bd64cf6816dff22081995067c30357',
  'horsey-mark-solid.svg': 'fb452e380dc893bb1c66e873ba63b865b16b6d6e56aa0f994187244cb5065ceb',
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
