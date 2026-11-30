import { describe, expect, test } from 'bun:test';

import { collapseLogin, collapseLoginWithAliases } from '../login.ts';

const login = (id: string, account?: string) => ({
  id,
  kind: 'pane-attention',
  meta: { reason: 'login-expired', ...(account ? { account } : {}) },
});

describe('collapseLogin', () => {
  test('keeps the first login gate per account and every other gate', () => {
    const items = [
      login('a1', 'work'),
      { id: 'blocked', kind: 'pane-attention', meta: { reason: 'blocked' } },
      login('a2', 'work'),
      login('p1', 'personal'),
      login('d1'),
      login('d2'),
      { id: 'stage', kind: 'stage' },
    ];
    expect(collapseLogin(items, g => g).map(g => g.id)).toEqual([
      'a1',
      'blocked',
      'p1',
      'd1',
      'stage',
    ]);
  });
});

describe('collapseLoginWithAliases', () => {
  test("maps each dropped gate to its account's kept gate, so a link to it still opens", () => {
    const items = [
      login('a1', 'work'),
      login('a2', 'work'),
      login('p1', 'personal'),
      login('a3', 'work'),
    ];
    const { kept, alias } = collapseLoginWithAliases(
      items,
      g => g,
      g => g.id
    );
    expect(kept.map(g => g.id)).toEqual(['a1', 'p1']);
    expect([...alias]).toEqual([
      ['a2', 'a1'],
      ['a3', 'a1'],
    ]);
  });
});
