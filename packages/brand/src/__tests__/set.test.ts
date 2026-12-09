import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, expect, test } from 'bun:test';

import { BRAND_REPO_ROOT } from '../node.ts';
import { readAssetSet, readTokens } from '../set.ts';

const VALID = {
  name: 'x',
  splash: 'stack',
  menuBar: 'wordmark',
  docsLogo: 'docs/app-icon.png',
  slots: { og: false, favicon: false },
} as const;

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setDir(files: Record<string, unknown>): string {
  dir = mkdtempSync(join(tmpdir(), 'set-test-'));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(
      join(dir, name),
      typeof body === 'string' ? body : JSON.stringify(body)
    );
  }
  return dir;
}

test('readAssetSet accepts a valid set.json', () => {
  const d = setDir({ 'set.json': { $schema: '../set.schema.json', ...VALID } });
  expect(readAssetSet(d)).toEqual(VALID);
});

test('readAssetSet refuses a folder with no set.json', () => {
  const d = setDir({});
  const rel = relative(BRAND_REPO_ROOT, d);
  expect(() => readAssetSet(d)).toThrow(
    `${rel} is not an asset set: it has no set.json`
  );
});

test('an unknown splash variant names the known ones', () => {
  const d = setDir({ 'set.json': { ...VALID, splash: 'horse' } });
  expect(() => readAssetSet(d)).toThrow(
    /set\.json is invalid: .*splash.*stack/
  );
});

test('a docs logo that is not a png under docs/ is refused', () => {
  const d = setDir({ 'set.json': { ...VALID, docsLogo: 'logo.svg' } });
  expect(() => readAssetSet(d)).toThrow(/docsLogo/);
});

test('an unknown key is refused', () => {
  const d = setDir({ 'set.json': { ...VALID, extra: 1 } });
  expect(() => readAssetSet(d)).toThrow(/set\.json is invalid/);
});

const palette = (
  light: Record<string, unknown>,
  dark: Record<string, unknown>
) => ({ light, dark });
const surfaces = (home: ReturnType<typeof palette>) => ({
  surfaces: {
    home,
    join: palette({ bg: '#000' }, { bg: '#111' }),
    docs: palette({ bg: '#000' }, { bg: '#111' }),
  },
});

test('tokens.json with a key in light that dark lacks is refused', () => {
  const d = setDir({
    'set.json': VALID,
    'tokens.json': surfaces(
      palette({ bg: '#fff', fg: '#000' }, { bg: '#000' })
    ),
  });
  expect(() => readTokens(d)).toThrow(/surfaces\.home.*fg/);
});

test('a token can carry a note', () => {
  const noted = {
    value: '#6e6e78',
    note: 'meets 4.5:1 on the light background',
  };
  const d = setDir({
    'set.json': VALID,
    'tokens.json': surfaces(palette({ dim: noted }, { dim: '#8a8a94' })),
  });
  expect(readTokens(d).surfaces.home.light.dim).toEqual(noted);
});

test('the mattstack set is valid', () => {
  const d = join(BRAND_REPO_ROOT, 'brand/mattstack');
  expect(readAssetSet(d)).toEqual({ ...VALID, name: 'mattstack' });
  expect(Object.keys(readTokens(d).surfaces)).toEqual(['home', 'join', 'docs']);
});

test('a set with no tokens.json names the missing file', () => {
  const d = setDir({ 'set.json': VALID });
  expect(() => readTokens(d)).toThrow(/has no tokens\.json/);
});

test('a set.json that is not JSON names the file', () => {
  const d = setDir({ 'set.json': '{ nope' });
  expect(() => readAssetSet(d)).toThrow(/set\.json is not valid JSON/);
});
