import { afterEach, describe, expect, it, vi } from 'vitest';

import { liveCodeApi } from './codeApi';

const PUSHED = {
  ok: true,
  result: { committed: true, pushed: true, error: null, skipped: null },
};

function answer(body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body)))
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('liveCodeApi save and reset read the push', () => {
  it('a pushed save and removal carry no push error', async () => {
    const api = liveCodeApi('web');
    answer({ saved: true, push: PUSHED });
    expect(await api.save('board.code.ready', 'x')).toEqual({
      kind: 'saved',
      pushError: null,
    });
    answer({ saved: true, push: PUSHED });
    expect(await api.reset('board.code.ready')).toEqual({ pushError: null });
  });

  it('a push that failed, errored, was skipped or did not leave says why', async () => {
    const api = liveCodeApi('web');
    for (const [push, why] of [
      [{ error: 'rt team push failed' }, 'rt team push failed'],
      [
        {
          ok: true,
          result: {
            committed: true,
            pushed: false,
            error: 'rejected',
            skipped: null,
          },
        },
        'rejected',
      ],
      [
        {
          ok: true,
          result: {
            committed: false,
            pushed: false,
            error: null,
            skipped: 'conflict',
          },
        },
        'skipped: conflict',
      ],
      [
        {
          ok: true,
          result: {
            committed: true,
            pushed: false,
            error: null,
            skipped: null,
          },
        },
        'the commit was not pushed',
      ],
    ] as const) {
      answer({ saved: true, push });
      expect(await api.save('board.code.ready', 'x')).toEqual({
        kind: 'saved',
        pushError: why,
      });
      answer({ saved: true, push });
      expect(await api.reset('board.code.ready')).toEqual({ pushError: why });
    }
  });
});
