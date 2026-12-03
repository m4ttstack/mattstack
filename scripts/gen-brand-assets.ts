#!/usr/bin/env bun
/**
 * Renders every horsey brand raster from the master SVGs in brand/horsey/logos.
 * The masters are copied verbatim from the horsey design system; this script
 * never redraws the knight, it only removes the eye where the rules drop it
 * and wraps the app icon in macOS's icon margin.
 *
 *   bun scripts/gen-brand-assets.ts
 *
 * Needs rsvg-convert (brew install librsvg) and iconutil (macOS).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const KNIGHT_PATH =
  'M28 92 L80 92 L80 82 L75 82 C76 66 82 52 80 38 C78 23 68 13 56 10 L51 2 L45 12 C36 15 27 22 21 32 L13 45 C10.5 49.5 12.5 55.5 17.5 56 L23 56.5 C29 57 35 54.5 42 48.5 C39.5 59 34 70 33 82 L28 82 Z';

const ROOT = resolve(import.meta.dir, '..');
export const LOGOS = join(ROOT, 'brand/horsey/logos');
export const EXPORTS = join(ROOT, 'brand/horsey/exports');
export const TRAY = join(ROOT, 'rt-tray');
export const SITE = join(ROOT, 'sites/home');

export const MARKS = ['signal', 'ink', 'solid'] as const;
export const MARK_SIZES = [16, 32, 64, 128, 256, 512] as const;
/** Marks keep the eye at 24 px and up; the app icon keeps it at 32 px and up. */
export const MARK_EYE_MIN = 24;
export const ICON_EYE_MIN = 32;
/** macOS draws icons at full canvas; the art fills 824 of 1024 px so it matches other apps in the Dock. */
const ICON_ART = 824;

export function master(name: string): string {
  const svg = readFileSync(join(LOGOS, name), 'utf8');
  if (!svg.includes(`d="${KNIGHT_PATH}"`)) throw new Error(`${name}: knight path is not the master path`);
  return svg;
}

export function withoutEye(svg: string): string {
  return svg.replace(/<circle [^>]*><\/circle>/, '');
}

export function eyeFor(svg: string, px: number, min: number): string {
  return px >= min ? svg : withoutEye(svg);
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
      render(eyeFor(svg, px, MARK_EYE_MIN), px, join(EXPORTS, 'marks', `horsey-mark-${mark}-${px}.png`));
      render(eyeFor(svg, px * 2, MARK_EYE_MIN), px * 2, join(EXPORTS, 'marks', `horsey-mark-${mark}-${px}@2x.png`));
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
  for (const [name, px] of ICONSET) render(eyeFor(svg, px, ICON_EYE_MIN), px, join(dir, name));
  const r = Bun.spawnSync(['iconutil', '-c', 'icns', dir, '-o', icns]);
  if (r.exitCode !== 0) throw new Error(`iconutil ${icns}: ${r.stderr.toString()}`);
}

function appIcons(): void {
  const svg = master('horsey-app-icon.svg');
  for (const px of [16, 32, 64, 128, 256, 512, 1024]) {
    render(eyeFor(svg, px, ICON_EYE_MIN), px, join(EXPORTS, 'app-icon', `horsey-app-icon-${px}.png`));
  }
  iconset(join(TRAY, 'AppIcon.iconset'), join(TRAY, 'AppIcon.icns'));
  // flock is a separate repo; this is the set to copy into its Tauri icons folder.
  const tauri = join(EXPORTS, 'flock-tauri');
  const margined = iconWithMargin(svg);
  for (const [name, px] of [['32x32.png', 32], ['128x128.png', 128], ['128x128@2x.png', 256], ['icon.png', 512]] as const) {
    render(eyeFor(margined, px, ICON_EYE_MIN), px, join(tauri, name));
  }
  iconset(join(tauri, 'icon.iconset'), join(tauri, 'icon.icns'));
  rmSync(join(tauri, 'icon.iconset'), { recursive: true, force: true });
}

/** 18 pt template image for the menu bar: black knight, no eye, tinted by macOS. */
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
    render(eyeFor(svg, px, ICON_EYE_MIN), px, out);
    return { px, data: new Uint8Array(readFileSync(out)) };
  });
  writeFileSync(join(SITE, 'favicon.ico'), packIco(entries));
  // Tabs draw it at 16-32 px, below the eye threshold.
  writeFileSync(join(SITE, 'favicon.svg'), withoutEye(svg));
  render(svg, 180, join(SITE, 'apple-touch-icon.png'));
}

if (import.meta.main) {
  logoExports();
  appIcons();
  menuBar();
  favicons();
  console.log('horsey brand assets written');
}
