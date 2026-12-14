import { expect, test } from 'bun:test';

import { fixtureBrand } from '../../test/fixture.ts';
import { brand } from '../index.ts';

test('a fixture brand puts its next name ahead of the live names, and leaves the live brand alone', () => {
  const before = [...brand.allNames];
  const two = fixtureBrand({ nextNames: ['other'] });
  expect(two.allNames).toEqual([
    'other',
    brand.name,
    ...[...brand.previousNames].reverse(),
  ]);
  expect(two.bundleName('prod')).toBe(brand.bundleName('prod'));
  expect(brand.allNames).toEqual(before);
});

test('each call is a new frozen brand', () => {
  const a = fixtureBrand({ nextNames: ['other'] });
  const b = fixtureBrand({ nextNames: ['other'] });
  expect(a).not.toBe(b);
  expect(Object.isFrozen(a)).toBe(true);
});

test('a fixture brand is validated like the brand file', () => {
  expect(() => fixtureBrand({ nextNames: [brand.name] })).toThrow(
    /current name/
  );
});

test('previous repos come from the override', () => {
  const b = fixtureBrand({ previousRepos: ['oldrepo'] });
  expect(b.acceptedRepoNames).toContain('oldrepo');
  expect(b.repo).toEqual(brand.repo);
});
