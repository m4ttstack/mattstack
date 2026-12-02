import { describe, expect, test } from 'bun:test';

import { warning } from './runner.ts';
import { visibleWarnings } from './viewer.ts';

describe('visibleWarnings', () => {
  const failed = warning('board.code.ready', 'threw', 'boom');
  const convert = warning('board.code', 'convert', 'can move to code');

  test('an owner sees every warning', () => {
    expect(visibleWarnings([failed, convert], true)).toEqual([failed, convert]);
  });

  test('a member sees only the warnings anyone can act on', () => {
    expect(visibleWarnings([failed, convert], false)).toEqual([failed]);
  });
});
