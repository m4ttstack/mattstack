import { afterEach, describe, expect, spyOn, test } from 'bun:test';

import { getDef } from '@mattstack/rt-client';
import { readReadyConfig, resetReadyWarning } from '../ready-setting.ts';
import { DEFAULT_READY } from '../ready.ts';

const resolver = (values: Record<string, unknown>) =>
  ((key: string) => {
    if (key !== 'board.ready' && key !== 'board.readyActions')
      throw new Error(`unexpected ${key}`);
    return { value: values[key] };
  }) as never;

describe('readReadyConfig', () => {
  afterEach(resetReadyWarning);

  test('unset resolves to slack post only', () => {
    expect(readReadyConfig(resolver({}))).toEqual(DEFAULT_READY);
  });
  test('stored values are resolved', () => {
    const cfg = readReadyConfig(
      resolver({
        'board.ready': { signals: ['label'] },
        'board.readyActions': [{ kind: 'label', names: ['ready-for-review'] }],
      })
    );
    expect(cfg).toEqual({
      signals: ['label'],
      rule: { or: ['label'] },
      labels: ['ready-for-review'],
      actions: [{ kind: 'label', names: ['ready-for-review'] }],
    });
  });
  test('a resolver that throws falls back to the default and warns once', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const throwing = (() => {
      throw new Error('unknown key');
    }) as never;
    expect(readReadyConfig(throwing)).toEqual(DEFAULT_READY);
    readReadyConfig(throwing);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

test("board.ready's registry default is slack post only", () => {
  expect(getDef('board.ready')!.default).toEqual({ signals: ['slackPost'] });
});
