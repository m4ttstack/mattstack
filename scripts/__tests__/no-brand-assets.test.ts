import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ART,
  type ArtName,
  appIcon,
  DEV_COLOURS,
  EXPORTS,
  artOrigin,
  ICON_SIZES,
  LOGOS,
  master,
  menuBarTemplate,
  NECK_CUTS,
  SITE,
  tileBox,
  TRAY,
  toDev,
} from '../gen-brand-assets';
import { brandAssetsDir } from '../../packages/brand/src/node.ts';
import { SVG } from '../gen-splash-horse';

test('the masters are read from the brand asset folder', () => {
  for (const dir of [LOGOS, EXPORTS, SVG]) expect(dir.startsWith(brandAssetsDir())).toBe(true);
  for (const gen of ['gen-brand-assets.ts', 'gen-splash-horse.ts']) {
    const code = readFileSync(join(import.meta.dir, '..', gen), 'utf8').replace(/^\s*(\*|\/\/).*$/gm, '');
    expect({ gen, hardCoded: /["'`]brand\/horsey/.test(code) }).toEqual({ gen, hardCoded: false });
  }
});

/** Painted cells of a mark drawn as one-row runs (M<x> <y>h<w>v1H…Z). */
function paintedBox(svg: string): { x: number; y: number; w: number; h: number } {
  const runs = [...svg.matchAll(/M(\d+) (\d+)h(\d+)/g)].map(
    (m) => [Number(m[1]), Number(m[2]), Number(m[3])] as const,
  );
  const xs = runs.flatMap(([x, , w]) => [x, x + w]);
  const ys = runs.flatMap(([, y]) => [y, y + 1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

describe('pixel masters', () => {
  test.each([
    ['horsey-logo.svg', 'horsey-logo.svg'],
    ['horsey-mark-16.svg', 'horsey-mark.svg'],
    ['horsey-mark-32.svg', 'horsey-mark-32.svg'],
  ])('the site serves %s byte for byte', (masterFile, siteFile) => {
    expect(readFileSync(join(SITE, 'assets', siteFile), 'utf8')).toBe(readFileSync(join(LOGOS, masterFile), 'utf8'));
  });

  test('the docs site serves horsey-logo.svg byte for byte', () => {
    expect(readFileSync(join(SITE, '../docs/static/img/horsey-logo.svg'), 'utf8')).toBe(
      readFileSync(join(LOGOS, 'horsey-logo.svg'), 'utf8'),
    );
  });

  test.each(['mark16', 'mark32'] as const)('the painted area recorded for %s matches its pixels', (art) => {
    const { x, y, w, h } = ART[art];
    expect(paintedBox(master(art))).toEqual({ x, y, w, h });
  });
});

describe('app icon', () => {
  test('the tile sits in the macOS margin, except at 16 px', () => {
    expect(tileBox(1024)).toEqual({ offset: 100, size: 824 });
    expect(tileBox(256)).toEqual({ offset: 25, size: 206 });
    expect(tileBox(16)).toEqual({ offset: 0, size: 16 });
  });

  test.each(ICON_SIZES)('$px px: $art at $scale x lands on whole pixels inside the tile', ({ px, art, scale }) => {
    expect(Number.isInteger(scale)).toBe(true);
    const a = ART[art as ArtName];
    const { x, y } = artOrigin(px, art, scale);
    const left = x + a.x * scale;
    const top = y + a.y * scale;
    const { offset, size } = tileBox(px);
    expect(Number.isInteger(left) && Number.isInteger(top)).toBe(true);
    expect(left).toBeGreaterThanOrEqual(offset);
    expect(top).toBeGreaterThanOrEqual(offset);
    expect(left + a.w * scale).toBeLessThanOrEqual(offset + size);
    expect(top + a.h * scale).toBeLessThanOrEqual(offset + size);
  });

  test('the full logo spans 82.5% of the tile at 1024, 512 and 256', () => {
    for (const px of [1024, 512, 256]) {
      const s = ICON_SIZES.find((i) => i.px === px)!;
      expect(s.art).toBe('logo');
      expect((ART.logo.w * s.scale) / tileBox(px).size).toBeCloseTo(0.825, 2);
    }
  });

  test('the Dock size (128) shows the full horse at 1x, like the large sizes', () => {
    expect(ICON_SIZES.find((i) => i.px === 128)).toEqual({ px: 128, art: 'logo', scale: 1 });
  });

  test('the art keeps crisp edges and the tile runs cream to mist, top to bottom', () => {
    const svg = appIcon(1024, 'logo', 8);
    expect(svg).toContain('<linearGradient id="tile" x1="0" y1="0" x2="0" y2="1">');
    expect(svg).toContain('<stop offset="0" stop-color="#f6f4f0"/><stop offset="1" stop-color="#dde2e8"/>');
    expect(svg).toContain('fill="url(#tile)"');
    expect(svg).toContain('translate(172 320) scale(8)" shape-rendering="crispEdges"');
  });
});

describe('dev flavor', () => {
  test('only the cyan family turns amber; mane, visor and eyes keep their colours', () => {
    const svg = toDev(master('logo'));
    for (const [prod, dev] of Object.entries(DEV_COLOURS)) {
      expect(svg).not.toContain(prod);
      if (master('logo').includes(prod)) expect(svg).toContain(dev);
    }
    for (const kept of ['#3a424c', '#4a5460', '#f4f1eb']) expect(svg).toContain(kept);
  });

  test.each(Object.values(ART))('$file has a committed amber copy that matches the master', ({ file }) => {
    const dev = join(LOGOS, file.replace(/\.svg$/, '-dev.svg'));
    expect(readFileSync(dev, 'utf8')).toBe(toDev(readFileSync(join(LOGOS, file), 'utf8')));
  });

  test('the dev app icon is the same tile and art in amber', () => {
    expect(appIcon(1024, 'logo', 8, true)).toBe(toDev(appIcon(1024, 'logo', 8)));
  });
});

describe('menu bar template', () => {
  test.each([['mark16', 18], ['mark32', 36]] as const)('%s is black, with the visor as a hole', (art, canvas) => {
    const svg = menuBarTemplate(art, canvas);
    const fills = new Set([...svg.matchAll(/fill="([^"]+)"/g)].map((m) => m[1]));
    expect([...fills].sort()).toEqual(['#000', '#fff', 'none']);
    expect(svg).not.toContain('#3a424c');
  });

  test('the neck cuts are masked out of the mark', () => {
    const svg = menuBarTemplate('mark32', 36);
    for (const [row, c0, c1] of NECK_CUTS.mark32) {
      expect(svg).toContain(`<rect x="${c0}" y="${row}" width="${c1 - c0 + 1}" height="1" fill="#000"/>`);
    }
    expect(svg).toContain('mask="url(#neck)"');
  });
});

describe('generated files are committed', () => {
  test.each([
    join(TRAY, 'AppIcon.icns'),
    join(TRAY, 'AppIcon-dev.icns'),
    join(TRAY, 'Resources/horsey-menubar.png'),
    join(TRAY, 'Resources/horsey-menubar@2x.png'),
    join(SITE, 'favicon.ico'),
    join(SITE, 'favicon.svg'),
    join(SITE, 'apple-touch-icon.png'),
  ])('%s', (path) => {
    expect(existsSync(path)).toBe(true);
  });
});
