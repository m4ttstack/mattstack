import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  detailFor,
  GLINT_MIN,
  HEAD_PATH,
  ICON_FACE_MIN,
  iconWithMargin,
  LOGOS,
  MARK_FACE_MIN,
  master,
  packIco,
  SITE,
  TRAY,
  withoutFace,
} from '../gen-brand-assets';

// SHA-256 of each master as published in the horsey design system.
const MASTERS: Record<string, string> = {
  'horsey-app-icon.svg': '57edae76cc6c3fbacb413dfdcbd3c8c159fb6b68b0eb782f4c8ab949dee3535b',
  'horsey-mark-ink.svg': '537a20877e3ab167393cf88f5af99c3b33010e3fcf72d081a92f9ba8ac002158',
  'horsey-mark-signal.svg': 'd4feaf97d4292640dba8e8af16955a460982b7988df3dba457210b4e7c4a35d0',
  'horsey-mark-solid.svg': 'd2f2d2766644cba7ae601325ee02365c0b209a57043aba2204606c21d77dfd87',
};

describe('horsey brand masters', () => {
  for (const [name, sha] of Object.entries(MASTERS)) {
    test(`${name} is byte for byte the design system's master`, () => {
      const hash = createHash('sha256').update(readFileSync(join(LOGOS, name))).digest('hex');
      expect(hash).toBe(sha);
    });
  }
});

describe('face rules', () => {
  const signal = master('horsey-mark-signal.svg');

  test('marks drop the face below 20 px and keep it from 20 px', () => {
    expect(detailFor(signal, 16, MARK_FACE_MIN)).not.toContain('id="face"');
    expect(detailFor(signal, MARK_FACE_MIN, MARK_FACE_MIN)).toContain('id="face"');
  });

  test('the app icon drops the face below 32 px', () => {
    const icon = master('horsey-app-icon.svg');
    expect(detailFor(icon, 16, ICON_FACE_MIN)).not.toContain('id="face"');
    expect(detailFor(icon, 32, ICON_FACE_MIN)).toContain('id="face"');
  });

  test('the glint shows from 64 px only', () => {
    expect(detailFor(signal, 32, MARK_FACE_MIN)).not.toContain('id="glint"');
    expect(detailFor(signal, GLINT_MIN, MARK_FACE_MIN)).toContain('id="glint"');
  });

  test('the solid mark cuts the visor out, and fills it in below the face size', () => {
    const solid = master('horsey-mark-solid.svg');
    expect(solid).toContain('mask="url(#visor)"');
    expect(solid).toContain('<g id="face">');
    expect(detailFor(solid, 16, MARK_FACE_MIN)).not.toContain('<g id="face">');
  });

  test('removing the face leaves the head path untouched', () => {
    expect(withoutFace(signal)).toContain(`d="${HEAD_PATH}"`);
  });

  test('the icon margin wraps the master without changing it', () => {
    const icon = master('horsey-app-icon.svg');
    const wrapped = iconWithMargin(icon);
    expect(wrapped).toContain('translate(100 100) scale(0.8046875)');
    expect(wrapped).toContain(`d="${HEAD_PATH}"`);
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
