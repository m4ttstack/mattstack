import { describe, expect, test } from 'bun:test';

import { collapseLogin } from '../login.ts';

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
