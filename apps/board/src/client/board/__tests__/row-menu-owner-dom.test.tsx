import { expect, test } from 'bun:test';

import { ownerEntry } from '../RowMenu.tsx';

test('the menu displays names but chooses stable handles and offers clear only with an assignment', () => {
  const choices = [
    { handle: 'agent.1', name: 'Remy' },
    { handle: 'agent.2', name: 'Remy' },
    { handle: 'clear', name: 'Clear' },
  ];
  expect(ownerEntry(choices, choices[0]!).label).toBe('Owner • Remy');
  expect(ownerEntry(choices, null).pick?.options.map(o => o.value)).toEqual([
    'agent.1',
    'agent.2',
    'clear',
  ]);
  expect(
    ownerEntry(choices, choices[0]!).pick?.options.map(o => o.value)
  ).toEqual(['agent.2', 'clear', ':clear']);
});
