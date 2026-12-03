import { describe, expect, it, vi } from 'vitest';

import { acquireModel, type ModelApi } from './acquireModel';

/** Just the part of Monaco's api a model's lifetime touches. */
function fakeApi() {
  const made: { uri: unknown; dispose: ReturnType<typeof vi.fn> }[] = [];
  const api: ModelApi = {
    Uri: { parse: (s: string) => ({ path: s }) as never },
    editor: {
      getModel: (uri: unknown) =>
        (made.find(
          m =>
            (m.uri as { path?: string })?.path ===
            (uri as { path: string }).path
        ) ?? null) as never,
      createModel: (value: string, _language?: string, uri?: unknown) => {
        const model = {
          uri,
          dispose: vi.fn(),
          getValue: () => value,
          setValue: () => {},
        };
        made.push(model);
        return model as never;
      },
    },
  };
  return { api, made };
}

describe('acquireModel', () => {
  it('disposes a model it made with no path when released', () => {
    const { api, made } = fakeApi();
    const { release } = acquireModel(api, 'a', 'typescript');
    release();
    expect(made).toHaveLength(1);
    expect(made[0]!.dispose).toHaveBeenCalledTimes(1);
  });

  it('keeps a model named by its path, so a remount reuses it', () => {
    const { api, made } = fakeApi();
    acquireModel(api, 'a', 'typescript', 'file:///team/ready.ts').release();
    const again = acquireModel(api, 'a', 'typescript', 'file:///team/ready.ts');
    again.release();
    expect(made).toHaveLength(1);
    expect(made[0]!.dispose).not.toHaveBeenCalled();
    expect(again.model).toBe(made[0]);
  });
});
