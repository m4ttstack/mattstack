import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';

import realFile from '../../../../brand/brand.json' with { type: 'json' };
import {
  brand,
  checkoutBrand,
  deriveBrand,
  validateBrandFile,
} from '../index.ts';
import { brandAssetsDir } from '../node.ts';

const FILE = {
  name: 'newname',
  displayName: 'Newname',
  repo: { owner: 'm4ttstack', name: 'newrepo' },
  assets: 'brand/x',
  previousNames: ['oldest', 'mattstack'],
  previousRepos: ['mattstack'],
  nextNames: ['later'],
};

test('allNames: next, current, previous newest first', () => {
  expect(deriveBrand(FILE).allNames).toEqual([
    'later',
    'newname',
    'mattstack',
    'oldest',
  ]);
  expect(deriveBrand(FILE).allDevNames).toEqual([
    'later-dev',
    'newname-dev',
    'mattstack-dev',
    'oldest-dev',
  ]);
});

test('derived names', () => {
  const b = deriveBrand(FILE);
  expect(b.devName).toBe('newname-dev');
  expect(b.bundleName('prod')).toBe('newname.app');
  expect(b.bundleName('dev')).toBe('newname-dev.app');
  expect(b.allBundleNames('dev')[0]).toBe('later-dev.app');
  expect(b.assetName('1.2.0')).toBe('newname-1.2.0.zip');
  expect(b.repoSlug).toBe('m4ttstack/newrepo');
  expect(b.feedUrl).toBe(
    'https://github.com/m4ttstack/newrepo/releases/latest/download/appcast.xml'
  );
  expect(b.allRepoNames).toEqual(['newrepo', 'mattstack']);
  expect(b.acceptedRepoNames).toEqual([
    'newrepo',
    'mattstack',
    'later',
    'newname',
    'oldest',
  ]);
});

test('validation refuses bad shapes', () => {
  expect(() => validateBrandFile({ ...FILE, name: 'New' })).toThrow(/name/);
  expect(() => validateBrandFile({ ...FILE, displayName: 'Other' })).toThrow(
    /displayName/
  );
  expect(() => validateBrandFile({ ...FILE, nextNames: ['newname'] })).toThrow(
    /nextNames/
  );
  expect(() =>
    validateBrandFile({ ...FILE, previousNames: ['later'] })
  ).toThrow(/previousNames/);
});

test('validation refuses a misspelled field rather than dropping it', () => {
  expect(() => validateBrandFile({ ...FILE, nextName: ['later'] })).toThrow(
    /nextName/
  );
  expect(() =>
    validateBrandFile({ ...FILE, repo: { ...FILE.repo, nmae: 'x' } })
  ).toThrow(/nmae/);
});

test('validation refuses a name listed twice', () => {
  expect(() =>
    validateBrandFile({ ...FILE, nextNames: ['later', 'later'] })
  ).toThrow(/nextNames/);
  expect(() =>
    validateBrandFile({ ...FILE, previousNames: ['oldest', 'oldest'] })
  ).toThrow(/previousNames/);
  expect(() =>
    validateBrandFile({ ...FILE, previousRepos: ['old', 'old'] })
  ).toThrow(/previousRepos/);
});

test("the editor's $schema key is not part of the brand", () => {
  expect(
    '$schema' in validateBrandFile({ ...FILE, $schema: './brand.schema.json' })
  ).toBe(false);
  expect('$schema' in brand).toBe(false);
});

test('the derived lists cannot be changed at runtime', () => {
  expect(Object.isFrozen(brand.allNames)).toBe(true);
  expect(Object.isFrozen(brand.nextNames)).toBe(true);
  expect(Object.isFrozen(brand)).toBe(true);
});

// Checked by tsc, never run: the frozen fields are readonly in the type too.
export const readonlyFields = () => {
  // @ts-expect-error nextNames is readonly
  brand.nextNames.push('x');
  // @ts-expect-error repo is readonly
  brand.repo.name = 'x';
};

test('the real brand file is valid and the brand is derived from it', () => {
  const derived = deriveBrand(validateBrandFile(realFile));
  expect(brand.name).toBe(realFile.name);
  expect(brand.allNames).toEqual(derived.allNames);
  expect(brand.bundleName('prod')).toBe(`${realFile.name}.app`);
  expect(existsSync(join(brandAssetsDir(), 'set.json'))).toBe(true);
});

test('the names entry gives the same brand without loading zod, for bundles that only need names', async () => {
  const names = await import('../names.ts');
  const { bundleName, allBundleNames, assetName, ...data } = names.brand;
  const {
    bundleName: b2,
    allBundleNames: a2,
    assetName: s2,
    ...expected
  } = brand;
  expect(data).toEqual(expected);
  expect(bundleName('dev')).toBe(b2('dev'));
  expect(allBundleNames('prod')).toEqual(a2('prod'));
  expect(assetName('1.2.3')).toBe(s2('1.2.3'));
  const src = await Bun.file(new URL('../names.ts', import.meta.url)).text();
  const derive = await Bun.file(
    new URL('../derive.ts', import.meta.url)
  ).text();
  expect(`${src}\n${derive}`).not.toMatch(
    /from ["']zod["']|from ["']\.\/index/
  );
});

test("a checkout's brand comes from its own brand file, ignoring fields this version does not know", () => {
  const text = JSON.stringify({ ...FILE, addedLater: true });
  const target = checkoutBrand(text);
  expect(target.name).toBe('newname');
  expect(target.bundleName('dev')).toBe('newname-dev.app');
  expect(target.repoSlug).toBe('m4ttstack/newrepo');
});

test('a checkout from before the brand file carries the first name the product shipped under', () => {
  const current = deriveBrand(FILE);
  const old = checkoutBrand(null, current);
  expect(old.name).toBe('oldest');
  expect(old.devName).toBe('oldest-dev');
  expect(old.repo).toEqual({ owner: 'm4ttstack', name: 'mattstack' });
  expect(checkoutBrand(null).name).toBe(
    brand.previousNames[0] ?? brand.name
  );
});
