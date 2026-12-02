// A no-* guard, so CI's guards job runs it when a board-only change (its
// api.d.ts or a default) skips the unit shards.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';

import { alwaysRun } from '../../../scripts/ci/test-scope.ts';
import { renderTexts, REPO_ROOT } from '../scripts/gen-texts.ts';

const STALE = 'is stale: run `bun run gen:code-texts`';

test('the committed generated code texts match the generator', async () => {
  const texts = await renderTexts();
  for (const [rel, text] of Object.entries(texts)) {
    const path = join(REPO_ROOT, rel);
    const committed = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (committed !== text) throw new Error(`${rel} ${STALE}`);
  }
});

test('the guards job runs this file', () => {
  expect(
    alwaysRun().some(f =>
      f.endsWith('code-settings/src/no-stale-code-texts.test.ts')
    )
  ).toBe(true);
});
