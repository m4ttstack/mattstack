#!/usr/bin/env bun
/**
 * Renders every horsey brand raster from the master SVGs in brand/horsey/logos.
 * The masters are copied verbatim from the horsey design system; this script
 * never redraws the robo-pony, it only removes face detail where the rules
 * drop it and wraps the app icon in macOS's icon margin.
 *
 *   bun scripts/gen-brand-assets.ts
 *
 * Needs rsvg-convert (brew install librsvg) and iconutil (macOS).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const HEAD_PATH =
  'M55.73 6.47C58.04 6.64 59.49 8.92 60.47 10.79C62.67 15.01 63.32 19.03 62.97 23.74C66.94 26.6 70.25 30.42 72.18 34.98C76.71 45.69 78.6 58.23 78.89 69.8C78.96 72.39 79.08 76.06 78.18 78.41C76.55 82.64 72.04 85.51 68.12 87.27C60.33 90.74 51.86 91.99 43.39 92C39.25 92 34.78 92.18 32.84 87.51C30.72 82.41 34.32 79.36 37.21 75.85C38.45 74.35 39.58 72.3 40.32 70.43C40.85 69.03 41.09 67.98 41.21 66.52C47.94 66.56 52.95 66.94 58.66 62.43C60.07 61.33 62.41 59.18 62.63 57.3C62.74 56.26 62.27 55.61 61.64 54.84C56 64.62 49.95 63.99 39.96 63.99C33.06 64.38 22.6 65.08 16.32 63.13C9.2 60.9 7.81 53.22 9.76 47.78C11.57 43.17 16.18 41.5 18.41 39.69C18.73 37.59 19.04 35.46 19.33 33.31C19.84 29.69 20.05 26.5 22.77 23.76C24.11 22.42 25.79 21.48 27.64 21.01C29.73 20.5 34.12 20.67 36.46 20.67L48.65 20.67C48.96 16.62 50.87 7.27 55.73 6.47Z';

const ROOT = resolve(import.meta.dir, '..');
export const LOGOS = join(ROOT, 'brand/horsey/logos');
export const EXPORTS = join(ROOT, 'brand/horsey/exports');
export const TRAY = join(ROOT, 'rt-tray');
export const SITE = join(ROOT, 'sites/home');

export const MARKS = ['signal', 'ink', 'solid'] as const;
export const MARK_SIZES = [16, 32, 64, 128, 256, 512] as const;
/** Marks keep the face (visor, nostril) at 24 px and up; the app icon at 32 px and up. */
export const MARK_FACE_MIN = 24;
export const ICON_FACE_MIN = 32;
/** The visor's glint is under a pixel below 64 px. */
export const GLINT_MIN = 64;
/** macOS draws icons at full canvas; the art fills 824 of 1024 px so it matches other apps in the Dock. */
const ICON_ART = 824;

export function master(name: string): string {
  const svg = readFileSync(join(LOGOS, name), 'utf8');
  if (!svg.includes(`d="${HEAD_PATH}"`)) throw new Error(`${name}: head path is not the master path`);
  return svg;
}

export function withoutFace(svg: string): string {
  return svg.replace(/<g id="face">.*?<\/g>/, '');
}

export function withoutGlint(svg: string): string {
  return svg.replace(/<circle id="glint"[^>]*><\/circle>/, '');
}

export function detailFor(svg: string, px: number, faceMin: number): string {
  if (px < faceMin) return withoutFace(svg);
  return px < GLINT_MIN ? withoutGlint(svg) : svg;
}

/** The app icon master inside the standard macOS icon margin. */
export function iconWithMargin(svg: string): string {
  const inner = svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');
  const inset = (1024 - ICON_ART) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024"><g transform="translate(${inset} ${inset}) scale(${ICON_ART / 1024})">${inner}</g></svg>`;
}

function render(svg: string, px: number, out: string): void {
  mkdirSync(dirname(out), { recursive: true });
  const r = Bun.spawnSync(['rsvg-convert', '-w', String(px), '-h', String(px), '-o', out], { stdin: Buffer.from(svg) });
  if (r.exitCode !== 0) throw new Error(`rsvg-convert ${out}: ${r.stderr.toString()}`);
}

/** An .ico holding PNG entries (supported by every current browser). */
export function packIco(pngs: { px: number; data: Uint8Array }[]): Uint8Array {
  const header = 6 + 16 * pngs.length;
  const total = header + pngs.reduce((n, p) => n + p.data.length, 0);
  const buf = new Uint8Array(total);
  const v = new DataView(buf.buffer);
  v.setUint16(2, 1, true);
  v.setUint16(4, pngs.length, true);
  let offset = header;
  pngs.forEach((p, i) => {
    const e = 6 + 16 * i;
    v.setUint8(e, p.px >= 256 ? 0 : p.px);
    v.setUint8(e + 1, p.px >= 256 ? 0 : p.px);
    v.setUint16(e + 4, 1, true);
    v.setUint16(e + 6, 32, true);
    v.setUint32(e + 8, p.data.length, true);
    v.setUint32(e + 12, offset, true);
    buf.set(p.data, offset);
    offset += p.data.length;
  });
  return buf;
}

function logoExports(): void {
  for (const mark of MARKS) {
    const svg = master(`horsey-mark-${mark}.svg`);
    for (const px of MARK_SIZES) {
      render(detailFor(svg, px, MARK_FACE_MIN), px, join(EXPORTS, 'marks', `horsey-mark-${mark}-${px}.png`));
      render(detailFor(svg, px * 2, MARK_FACE_MIN), px * 2, join(EXPORTS, 'marks', `horsey-mark-${mark}-${px}@2x.png`));
    }
  }
}

/** Iconset slots macOS reads: icon_<pt>x<pt>[@2x].png. */
const ICONSET: [string, number][] = [
  ['icon_16x16.png', 16], ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32], ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128], ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256], ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512], ['icon_512x512@2x.png', 1024],
];

function iconset(dir: string, icns: string): void {
  const svg = iconWithMargin(master('horsey-app-icon.svg'));
  rmSync(dir, { recursive: true, force: true });
  for (const [name, px] of ICONSET) render(detailFor(svg, px, ICON_FACE_MIN), px, join(dir, name));
  const r = Bun.spawnSync(['iconutil', '-c', 'icns', dir, '-o', icns]);
  if (r.exitCode !== 0) throw new Error(`iconutil ${icns}: ${r.stderr.toString()}`);
}

function appIcons(): void {
  const svg = master('horsey-app-icon.svg');
  for (const px of [16, 32, 64, 128, 256, 512, 1024]) {
    render(detailFor(svg, px, ICON_FACE_MIN), px, join(EXPORTS, 'app-icon', `horsey-app-icon-${px}.png`));
  }
  iconset(join(TRAY, 'AppIcon.iconset'), join(TRAY, 'AppIcon.icns'));
  // flock is a separate repo; this is the set to copy into its Tauri icons folder.
  const tauri = join(EXPORTS, 'flock-tauri');
  const margined = iconWithMargin(svg);
  for (const [name, px] of [['32x32.png', 32], ['128x128.png', 128], ['128x128@2x.png', 256], ['icon.png', 512]] as const) {
    render(detailFor(margined, px, ICON_FACE_MIN), px, join(tauri, name));
  }
  iconset(join(tauri, 'icon.iconset'), join(tauri, 'icon.icns'));
  rmSync(join(tauri, 'icon.iconset'), { recursive: true, force: true });
}

/** 18 pt template image for the menu bar: black robo-pony with the visor cut out, tinted by macOS. */
function menuBar(): void {
  const svg = master('horsey-mark-solid.svg');
  render(svg, 18, join(TRAY, 'Resources/horsey-menubar.png'));
  render(svg, 36, join(TRAY, 'Resources/horsey-menubar@2x.png'));
}

function favicons(): void {
  const svg = master('horsey-app-icon.svg');
  const tmp = join(EXPORTS, 'favicon');
  const entries = [16, 32, 48].map((px) => {
    const out = join(tmp, `favicon-${px}.png`);
    render(detailFor(svg, px, ICON_FACE_MIN), px, out);
    return { px, data: new Uint8Array(readFileSync(out)) };
  });
  writeFileSync(join(SITE, 'favicon.ico'), packIco(entries));
  // Tabs draw it at 16-32 px, too small for the face.
  writeFileSync(join(SITE, 'favicon.svg'), withoutFace(svg));
  render(svg, 180, join(SITE, 'apple-touch-icon.png'));
}

if (import.meta.main) {
  logoExports();
  appIcons();
  menuBar();
  favicons();
  console.log('horsey brand assets written');
}
