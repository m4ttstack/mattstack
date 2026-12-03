import type { MonacoApi } from '@mattstack/app-kit/lazy';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { recheckSignatureOnEdit, signatureModel } from './monaco';

/** Just enough of Monaco for the hidden signature model. */
function fakeMonaco() {
  const models = new Map<
    string,
    { value: string; setValue(v: string): void; getValue(): string }
  >();
  const api = {
    Uri: { parse: (s: string) => ({ toString: () => s }) },
    editor: {
      getModel: (uri: { toString(): string }) =>
        models.get(uri.toString()) ?? null,
      createModel: (
        value: string,
        _lang: string,
        uri: { toString(): string }
      ) => {
        const m = {
          value,
          setValue(v: string) {
            m.value = v;
          },
          getValue: () => m.value,
        };
        models.set(uri.toString(), m);
        return m;
      },
    },
  } as unknown as MonacoApi;
  return { api, models };
}

function fakeSource() {
  const listeners = new Set<() => void>();
  return {
    onDidChangeContent(l: () => void) {
      listeners.add(l);
      return { dispose: () => listeners.delete(l) };
    },
    edit: () => listeners.forEach(l => l()),
  };
}

afterEach(() => vi.useRealTimers());

describe('recheckSignatureOnEdit', () => {
  it('rewrites the hidden model after each edit, so Monaco checks the signature again', () => {
    vi.useFakeTimers();
    const { api, models } = fakeMonaco();
    const uri = signatureModel(api, 'board.code.ready', {
      params: ['CodeMR'],
      returns: 'string | null',
    });
    const hidden = models.get(uri.toString())!;
    const first = hidden.value;
    const source = fakeSource();
    const stop = recheckSignatureOnEdit(api, source, uri);

    source.edit();
    vi.runAllTimers();
    const second = hidden.value;
    expect(second).not.toBe(first);
    expect(second).toContain(
      'const signature: (p0: CodeMR) => string | null = fn;'
    );

    source.edit();
    vi.runAllTimers();
    expect(hidden.value).not.toBe(second);

    stop();
    const last = hidden.value;
    source.edit();
    vi.runAllTimers();
    expect(hidden.value).toBe(last);
  });
});
