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

  it('turn answers are a reason or null', async () => {
    for (const key of ['board.code.authorTurn', 'board.code.reviewerTurn']) {
      const values = await answers(key);
      expect(values.length).toBeGreaterThan(0);
      for (const v of values)
        expect(v === null || typeof v === 'string').toBe(true);
    }
  });
});
