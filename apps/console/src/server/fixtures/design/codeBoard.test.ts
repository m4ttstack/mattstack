import { describe, expect, it } from 'vitest';

import { fixtureCodeBoard } from './codeBoard';

type Rows = { body: { changed: { before: unknown; after: unknown }[] } };
const answers = async (key: string) =>
  ((await fixtureCodeBoard.preview(key, '')) as Rows).body.changed.flatMap(
    r => [r.before, r.after]
  );

describe('the design fixture board previews each key in its own shape', () => {
  it('ready answers are ReadyConfigs', async () => {
    const values = await answers('board.code.ready');
    expect(values.length).toBeGreaterThan(0);
    for (const v of values)
      expect(v).toMatchObject({ actions: expect.any(Array) });
  });

  it('turn answers carry both sides, each a reason or null', async () => {
    const values = await answers('board.code.turn');
    expect(values.length).toBeGreaterThan(0);
    for (const v of values)
      expect(v).toEqual({
        author: expect.toBeOneOf([null, expect.any(String)]),
        reviewer: expect.toBeOneOf([null, expect.any(String)]),
      });
  });
});
