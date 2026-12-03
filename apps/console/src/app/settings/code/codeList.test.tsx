import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { refreshCodeList, useCodeList } from './codeList';

const ROW = {
  key: 'board.code.ready',
  description: 'Ready.',
  signature: { params: [], returns: 'string | null' },
  state: null,
};

let answers: (() => Response)[] = [];
const fetchMock = vi.fn(async () => answers.shift()!());

beforeEach(() => {
  answers = [];
  vi.stubGlobal('fetch', fetchMock);
  refreshCodeList();
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockClear();
});

describe('useCodeList', () => {
  it('a failed read is an error, not an empty list, and is read again on retry', async () => {
    answers = [
      () => new Response('{"error":"down"}', { status: 503 }),
      () => new Response(JSON.stringify({ settings: [ROW], replaced: {} })),
    ];
    const { result } = renderHook(() => useCodeList('web'));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.list).toBeNull();
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.list?.settings).toEqual([ROW]));
    expect(result.current.failed).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a request that throws is not cached either', async () => {
    answers = [
      () => {
        throw new TypeError('network');
      },
      () => new Response(JSON.stringify({ settings: [], replaced: {} })),
    ];
    const first = renderHook(() => useCodeList('web'));
    await waitFor(() => expect(first.result.current.failed).toBe(true));
    first.unmount();
    const second = renderHook(() => useCodeList('web'));
    await waitFor(() =>
      expect(second.result.current.list).toEqual({ settings: [], replaced: {} })
    );
    expect(second.result.current.failed).toBe(false);
  });
});
