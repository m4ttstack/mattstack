import { describe, expect, test } from 'bun:test';

describe('gen-texts', () => {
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
