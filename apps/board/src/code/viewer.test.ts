import { describe, expect, test } from 'bun:test';

import { warning } from './runner.ts';
import { visibleWarnings } from './viewer.ts';

describe('visibleWarnings', () => {
  const failed = warning('board.code.ready', 'threw', 'boom');
  const types = warning('board.code.ready', 'types', 'no longer type-checks');

  test('an owner sees every warning', () => {
    expect(visibleWarnings([failed, types], true)).toEqual([failed, types]);
  });

  test('a member sees only the warnings anyone can act on', () => {
    expect(visibleWarnings([failed, types], false)).toEqual([failed]);
  });
});
