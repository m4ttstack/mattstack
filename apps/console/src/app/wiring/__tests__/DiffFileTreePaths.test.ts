import { describe, expect, it } from 'vitest';

import {
  compactPaths,
  sharedFolder,
  statusOf,
  treePaths,
} from '../DiffFileTree';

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

describe('statusOf', () => {
  const file = (patch: string) => ({ path: 'x', patch, added: 0, removed: 0 });

  it('reads a file status from its patch', () => {
    expect(statusOf(file('new file mode 100644\n'))).toBe('added');
    expect(statusOf(file('deleted file mode 100644\n'))).toBe('deleted');
    expect(statusOf(file('@@ -1 +1 @@\n'))).toBe('modified');
  });

  it('takes a hidden file status as the server gave it', () => {
    const secret = { ...file(''), hidden: true as const };
    expect(statusOf({ ...secret, status: 'added' })).toBe('added');
    expect(statusOf({ ...secret, status: 'deleted' })).toBe('deleted');
  });
});
