import '../../icons';

import { renderWithProviders } from '@mattstack/app-kit/test-utils';
import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SettingsTeamContext } from '../useConsoleSettings';
import { refreshCodeList } from './codeList';
import { ReplacedNote } from './ReplacedNote';

let replaced: Record<string, { by: string[]; still: string[] }> = {};
const fetchMock = vi.fn(async (url: string) => {
  expect(url).toBe('/api/settings/code?team=web');
  return new Response(JSON.stringify({ team: 'web', settings: [], replaced }));
});

beforeEach(() => {
  replaced = {};
  vi.stubGlobal('fetch', fetchMock);
  refreshCodeList();
});

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockClear();
});

function show(key: string) {
  renderWithProviders(
    <SettingsTeamContext.Provider value="web">
      <ReplacedNote settingKey={key} />
    </SettingsTeamContext.Provider>
  );
}

describe('ReplacedNote', () => {
  it('names the team code that replaces an old key', async () => {
    replaced = {
      'board.turn': {
        by: ['board.code.authorTurn', 'board.code.reviewerTurn'],
        still: [],
      },
    };
    show('board.turn');
    const note = await screen.findByTestId('replaced-note');
    expect(note).toHaveTextContent(
      'Replaced by team code in board.code.authorTurn and board.code.reviewerTurn. Changing this has no effect on the board.'
    );
  });

  it('on a key code replaces only in part, says what still uses it', async () => {
    replaced = {
      'board.turn': {
        by: ['board.code.reviewerTurn'],
        still: ['board.code.authorTurn'],
      },
    };
    show('board.turn');
    const note = await screen.findByTestId('replaced-note');
    expect(note).toHaveTextContent(
      'Partly replaced by team code in board.code.reviewerTurn. board.code.authorTurn still uses this value.'
    );
  });

  it('says nothing on a key no code replaces', async () => {
    replaced = {
      'board.turn': { by: ['board.code.authorTurn'], still: [] },
    };
    show('board.ready');
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalled();
    expect(screen.queryByTestId('replaced-note')).toBeNull();
  });

  it('reads the list again after a save refreshes it', async () => {
    show('board.ready');
    await act(async () => {});
    expect(screen.queryByTestId('replaced-note')).toBeNull();
    replaced = { 'board.ready': { by: ['board.code.ready'], still: [] } };
    act(() => refreshCodeList());
    expect(await screen.findByTestId('replaced-note')).toBeVisible();
  });
});
