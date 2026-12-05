import { describe, expect, it } from 'vitest';

import { isOrgPath, treePathOf } from './orgPaths';

describe('isOrgPath', () => {
  it('is true for the base and org coordinates only', () => {
    expect(isOrgPath('base:acme-base/a.md')).toBe(true);
    expect(isOrgPath('org:settings.org.jsonc')).toBe(true);
    expect(isOrgPath('skills/plan/SKILL.md')).toBe(false);
  });
});

describe('treePathOf', () => {
  it('places org paths under an org folder', () => {
    expect(treePathOf('base:acme-base/a.md')).toBe('org/packs/acme-base/a.md');
    expect(treePathOf('org:settings.org.jsonc')).toBe('org/settings.org.jsonc');
    expect(treePathOf('skills/plan/SKILL.md')).toBe('skills/plan/SKILL.md');
  });
});
