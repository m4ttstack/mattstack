#!/usr/bin/env bun
/**
 * Renders the horsey app icon and the dev flavor's amber logos and app icon
 * from the pixel masters in the brand asset folder's logos/.
 * Pixel art stays sharp only at whole-number scales on whole-pixel offsets, so
 * every size names its own art and scale.
 *
 *   bun scripts/gen-brand-assets.ts
 *
 * Needs rsvg-convert (brew install librsvg) and iconutil (macOS). The site's
 * favicons and apple-touch icon are drawn by hand and are not written here.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { brandAssetsDir } from '../packages/brand/src/node.ts';

const ROOT = resolve(import.meta.dir, '..');
export const LOGOS = join(brandAssetsDir(), 'logos');
export const EXPORTS = join(brandAssetsDir(), 'exports');
export const TRAY = join(ROOT, 'rt-tray');
export const SITE = join(ROOT, 'sites/home');

/** The tile's vertical gradient, top to bottom: warm cream into a cool mist. */
export const TILE = { top: '#f6f4f0', bottom: '#dde2e8' };

/** The dev flavor turns the cyan family amber; the mane, visor and eyes keep their colours. */
export const DEV_COLOURS: Record<string, string> = {
  '#20c3d8': '#ffb347',
  '#21cabc': '#ff9f43',
  '#38d394': '#f2b632',
  '#148da0': '#c7802a',
};

export function toDev(svg: string): string {
  return svg.replace(/#[0-9a-f]{6}/gi, (c) => DEV_COLOURS[c.toLowerCase()] ?? c);
}

/** The painted area of each master, in its own pixels; centring uses this, not the canvas. */
export const ART = {
  logo: { file: 'horsey-logo.svg', x: 0, y: 0, w: 85, h: 48 },
  mark32: { file: 'horsey-mark-32.svg', x: 2, y: 4, w: 30, h: 23 },
  mark16: { file: 'horsey-mark-16.svg', x: 1, y: 2, w: 15, h: 11 },
} as const;
export type ArtName = keyof typeof ART;

/**
 * The full logo spans about 82.5% of the tile from 128 up (128 is the Dock's
 * size); below that it cannot land on whole pixels, so the head marks take over.
 */
export const ICON_SIZES: { px: number; art: ArtName; scale: number }[] = [
  { px: 1024, art: 'logo', scale: 8 },
  { px: 512, art: 'logo', scale: 4 },
  { px: 256, art: 'logo', scale: 2 },
  { px: 128, art: 'logo', scale: 1 },
  { px: 64, art: 'mark16', scale: 3 },
  { px: 32, art: 'mark16', scale: 1 },
  { px: 16, art: 'mark16', scale: 1 },
];

export function master(art: ArtName): string {
  return readFileSync(join(LOGOS, ART[art].file), 'utf8');
}

export function inner(svg: string): string {
  return svg
    .replace(/^[\s\S]*?<svg[^>]*>/, '')
    .replace(/<\/svg>\s*$/, '')
    .replace(/<title>[^<]*<\/title>/, '');
}

/**
 * macOS draws the tile inside a margin: 824 of 1024 px, so the icon sits level
 * with other apps in the Dock. At 16 px a margin leaves no room, so the tile
 * fills the canvas.
 */
export function tileBox(px: number): { offset: number; size: number } {
  if (px <= 16) return { offset: 0, size: px };
  const offset = Math.round((px * 100) / 1024);
  return { offset, size: px - 2 * offset };
}

/** Where the art's painted area lands, centred in the tile and floored to whole pixels. */
export function artOrigin(px: number, art: ArtName, scale: number): { x: number; y: number } {
  const a = ART[art];
  const { offset, size } = tileBox(px);
  const x = offset + Math.floor((size - a.w * scale) / 2) - a.x * scale;
  const y = offset + Math.floor((size - a.h * scale) / 2) - a.y * scale;
  return { x, y };
}

export function appIcon(px: number, art: ArtName, scale: number, dev = false): string {
  const { offset, size } = tileBox(px);
  const { x, y } = artOrigin(px, art, scale);
  const rx = Math.round(size * 0.225);
  const svg = inner(master(art));
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${px} ${px}" width="${px}" height="${px}">` +
    `<defs><linearGradient id="tile" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="${TILE.top}"/><stop offset="1" stop-color="${TILE.bottom}"/></linearGradient></defs>` +
    `<rect x="${offset}" y="${offset}" width="${size}" height="${size}" rx="${rx}" fill="url(#tile)"/>` +
    `<g transform="translate(${x} ${y}) scale(${scale})" shape-rendering="crispEdges">${dev ? toDev(svg) : svg}</g></svg>`
  );
}

function render(svg: string, px: number, out: string): void {
  mkdirSync(dirname(out), { recursive: true });
  const r = Bun.spawnSync(['rsvg-convert', '-w', String(px), '-h', String(px), '-o', out], { stdin: Buffer.from(svg) });
  if (r.exitCode !== 0) throw new Error(`rsvg-convert ${out}: ${r.stderr.toString()}`);
}

/** Iconset slots macOS reads: icon_<pt>x<pt>[@2x].png. */
const ICONSET: [string, number][] = [
  ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
];

function iconFor(px: number, dev: boolean): string {
  const size = ICON_SIZES.find((s) => s.px === px);
  if (!size) throw new Error(`no icon size for ${px} px`);
  return appIcon(size.px, size.art, size.scale, dev);
}

function appIcons(dev: boolean): void {
  const suffix = dev ? '-dev' : '';
  const exportsDir = join(EXPORTS, `app-icon${suffix}`);
  rmSync(exportsDir, { recursive: true, force: true });
  for (const { px } of ICON_SIZES) render(iconFor(px, dev), px, join(exportsDir, `horsey-app-icon${suffix}-${px}.png`));
  const dir = join(TRAY, `AppIcon${suffix}.iconset`);
  rmSync(dir, { recursive: true, force: true });
  for (const [name, px] of ICONSET) render(iconFor(px, dev), px, join(dir, name));
  const r = Bun.spawnSync(['iconutil', '-c', 'icns', dir, '-o', join(TRAY, `AppIcon${suffix}.icns`)]);
  if (r.exitCode !== 0) throw new Error(`iconutil: ${r.stderr.toString()}`);
}

/** The amber copies of the masters, written beside them as horsey-*-dev.svg. */
function devLogos(): void {
  for (const { file } of Object.values(ART)) {
    writeFileSync(join(LOGOS, file.replace(/\.svg$/, '-dev.svg')), toDev(readFileSync(join(LOGOS, file), 'utf8')));
  }
}

if (import.meta.main) {
  appIcons(false);
  appIcons(true);
  devLogos();
  console.log('horsey brand assets written');
}
