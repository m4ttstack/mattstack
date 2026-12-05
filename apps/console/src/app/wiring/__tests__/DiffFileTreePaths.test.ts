import { describe, expect, it } from 'vitest';

import { compactPaths, sharedFolder, treePaths } from '../DiffFileTree';

describe('sharedFolder', () => {
  it('is the folder every path sits under', () => {
    expect(sharedFolder(['a/b/c/x.md', 'a/b/d/y.md'])).toBe('a/b/');
    expect(sharedFolder(['a/x.md', 'b/y.md'])).toBe('');
    expect(sharedFolder(['a/b/x.md'])).toBe('a/b/');
  });
});

describe('compactPaths', () => {
  it('draws a chain of single-folder directories as one row', () => {
    const shown = compactPaths([
      'review/references/lore/rules/apps/src/Islands/.lore/a.lore',
      'review/SKILL.md',
      'ship/notes/x.md',
    ]);
    expect(shown.get('review/SKILL.md')).toBe('review/SKILL.md');
    expect(
      shown.get('review/references/lore/rules/apps/src/Islands/.lore/a.lore')
    ).toBe('review/references ∕ … ∕ Islands ∕ .lore/a.lore');
    expect(shown.get('ship/notes/x.md')).toBe('ship ∕ notes/x.md');
  });
});

describe('treePaths', () => {
  it('draws org files under an org folder and maps each back', () => {
    const tree = treePaths([
      'skills/plan/SKILL.md',
      'base:acme-base/x.md',
      'org:settings.org.jsonc',
    ]);
    expect([...tree.keys()]).toEqual([
      'skills/plan/SKILL.md',
      'org/packs/acme-base/x.md',
      'org/settings.org.jsonc',
    ]);
    expect(tree.get('org/packs/acme-base/x.md')).toBe('base:acme-base/x.md');
    expect(tree.get('org/settings.org.jsonc')).toBe('org:settings.org.jsonc');
  });

  it("keeps a pack's own org folder apart from the org's files", () => {
    const tree = treePaths([
      'org/settings.org.jsonc',
      'org:settings.org.jsonc',
    ]);
    expect(tree.size).toBe(2);
    expect(tree.get('org/settings.org.jsonc')).toBe('org/settings.org.jsonc');
    expect(tree.get('org (shared)/settings.org.jsonc')).toBe(
      'org:settings.org.jsonc'
    );
  });
});
