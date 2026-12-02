import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';

import { renderTexts, REPO_ROOT } from '../scripts/gen-texts.ts';

const STALE = 'is stale: run `bun run gen:code-texts`';

describe('gen-texts', () => {
  test('the committed generated files match the generator', async () => {
    const texts = await renderTexts();
    for (const [rel, text] of Object.entries(texts)) {
      const path = join(REPO_ROOT, rel);
      const committed = existsSync(path) ? readFileSync(path, 'utf8') : '';
      if (committed !== text) throw new Error(`${rel} ${STALE}`);
    }
  });

  test('the lib list starts at es2020 and includes es5 and the decorator libs', async () => {
    const { LIB_FILES } = await import('./libs.generated.ts');
    const names = Object.keys(LIB_FILES);
    expect(names).toContain('lib.es2020.d.ts');
    expect(names).toContain('lib.es5.d.ts');
    expect(names).toContain('lib.decorators.d.ts');
    expect(names).toContain('lib.decorators.legacy.d.ts');
    expect(names).not.toContain('lib.dom.d.ts');
    for (const text of Object.values(LIB_FILES))
      expect(text.length).toBeGreaterThan(0);
  });
});
