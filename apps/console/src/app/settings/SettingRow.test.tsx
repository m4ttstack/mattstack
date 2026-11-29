import '../icons';

import { readFileSync } from 'node:fs';
import type { ReactElement } from 'react';
import { MantineProvider } from '@mattstack/app-kit/core';
import { theme } from '@mattstack/app-kit/design-system';
import { renderWithProviders } from '@mattstack/app-kit/test-utils';
import type {
  ExplainRowWire,
  SettingDefWire,
} from '@mattstack/settings-kit/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  allLayerActionNames,
  clickLayerAction,
  clickNamedLayerAction,
  layerAction,
  namedLayerAction,
} from './layerActions.testutil';
import { SettingRow } from './SettingRow';
import { schemaFields } from './testSchemas';
import { SettingsRepoContext, SettingsTeamContext } from './useConsoleSettings';

const explainGet = vi.fn();
vi.stubGlobal('fetch', (url: string) =>
  url.startsWith('/api/settings/explain/')
    ? explainGet(url)
    : Promise.resolve({
        ok: false,
        status: 404,
        json: async () => ({ error: 'not found' }),
      })
);
const ok = (data: unknown) => ({
  ok: true,
  status: 200,
  json: async () => data,
});
function explains(rows: ExplainRowWire[]) {
  explainGet.mockResolvedValue(ok({ def: null, rows }));
}
beforeEach(() => explains([]));
afterEach(() => explainGet.mockReset());

/** A layer line's file link reads the editor preference through a query. */
function renderRow(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderWithProviders(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>
  );
}

/** Opens a row and turns to Where it's set, wherever it landed. */
async function openWhere(key: string) {
  await userEvent.click(screen.getByRole('button', { name: `open ${key}` }));
  const tabs = await screen.findByRole('radiogroup', { name: `${key} panel` });
  await userEvent.click(
    within(tabs).getByRole('radio', { name: "Where it's set" })
  );
}

function def(key: string, over: Partial<SettingDefWire> = {}): SettingDefWire {
  return {
    key,
    type: 'string',
    scopes: ['user', 'machine'],
    merge: 'replace',
    secret: false,
    teamLocked: false,
    repoScoped: false,
    writable: true,
    description: 'What it does. A second sentence nobody needs here.',
    hasDefault: false,
    defaultValue: null,
    effective: { scope: null, file: null },
    storeVersion: 1,
    ...schemaFields(key),
    ...over,
  };
}

function store() {
  return {
    set: vi.fn(async () => null as string | null),
    unset: vi.fn(async () => null as string | null),
    move: vi.fn(async () => null as string | null),
    prune: vi.fn(async () => null as string | null),
  };
}

describe('SettingRow disclosure', () => {
  const scalar = () =>
    def('board.agent.model', {
      effective: { scope: 'user', file: '/u', value: 'm-1' },
    });

  it('a click anywhere on the row opens it on Value; a second click closes it', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    await userEvent.click(screen.getByText('What it does.'));
    expect(await screen.findByRole('radio', { name: 'Value' })).toBeChecked();
    await userEvent.click(screen.getByText('model'));
    expect(screen.queryByRole('radio', { name: 'Value' })).toBeNull();
  });

  it('an open Value tab shows the full description once, below the tabs', async () => {
    const long = def('board.agent.model', {
      description: 'What it does. And the rest of it.',
      effective: { scope: 'user', file: '/u', value: 'm-1' },
    });
    renderWithProviders(
      <SettingRow def={long} store={store()} subhead={null} query="" />
    );
    expect(screen.getByText('What it does.')).toBeInTheDocument();
    await userEvent.click(screen.getByText('What it does.'));
    await screen.findByRole('radio', { name: 'Value' });
    expect(screen.queryByText('What it does.')).toBeNull();
    expect(
      screen.getAllByText('What it does. And the rest of it.')
    ).toHaveLength(1);
  });

  it('an unset key opens on Where it’s set', async () => {
    renderRow(
      <SettingRow
        def={def('board.agent.model')}
        store={store()}
        subhead={null}
        query=""
      />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'open board.agent.model' })
    );
    expect(
      await screen.findByRole('radio', { name: "Where it's set" })
    ).toBeChecked();
  });

  it('a set key opens on Value', async () => {
    renderRow(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'open board.agent.model' })
    );
    expect(await screen.findByRole('radio', { name: 'Value' })).toBeChecked();
  });

  it('an unset repo-only key still opens on Value', async () => {
    renderRow(
      <SettingRow
        def={def('rt.worktreeCwd', { repoScoped: true, repoOnly: true })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'open rt.worktreeCwd' })
    );
    expect(await screen.findByRole('radio', { name: 'Value' })).toBeChecked();
  });

  it('hovering a closed row reads its layers ahead, once', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    await userEvent.hover(screen.getByText('What it does.'));
    await waitFor(() => expect(explainGet).toHaveBeenCalledTimes(1));
    expect(explainGet).toHaveBeenCalledWith(
      '/api/settings/explain/board.agent.model'
    );
    await userEvent.unhover(screen.getByText('What it does.'));
    await userEvent.hover(screen.getByText('What it does.'));
    expect(explainGet).toHaveBeenCalledTimes(1);
  });

  it('focusing a closed row’s chevron reads its layers ahead', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    screen.getByRole('button', { name: 'open board.agent.model' }).focus();
    await waitFor(() => expect(explainGet).toHaveBeenCalledTimes(1));
  });

  it('a double-click on the key name toggles the row once', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    await userEvent.dblClick(screen.getByText('model'));
    expect(
      screen.getByRole('button', { name: 'close board.agent.model' })
    ).toHaveAttribute('aria-expanded', 'true');
  });

  it('a click that ends a text selection in the header never toggles the row', () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    const words = screen.getByText('What it does.');
    const range = document.createRange();
    range.setStart(words.firstChild!, 0);
    range.setEnd(words.firstChild!, 4);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.click(words);
    window.getSelection()!.removeAllRanges();
    expect(
      screen.getByRole('button', { name: 'open board.agent.model' })
    ).toHaveAttribute('aria-expanded', 'false');
  });

  it('a click inside the control never toggles the row', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    await userEvent.click(
      screen.getByRole('textbox', { name: 'board.agent.model' })
    );
    expect(
      screen.getByRole('button', { name: 'open board.agent.model' })
    ).toHaveAttribute('aria-expanded', 'false');
  });

  it('picking an enum option from its dropdown does not toggle the row', async () => {
    renderWithProviders(
      <SettingRow
        def={def('agent.provider', { effective: { scope: null, file: null } })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    const chevron = screen.getByRole('button', { name: 'open agent.provider' });
    await userEvent.click(
      screen.getByRole('combobox', { name: 'agent.provider' })
    );
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(await screen.findByRole('option', { name: 'Codex' }));
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
  });

  it('a click on a portalled dropdown, off its options, does not toggle the row', async () => {
    // The shared harness sets env="test", which renders every portal in
    // place; the page's dropdowns portal out of the row.
    render(
      <MantineProvider theme={theme}>
        <SettingRow
          def={def('agent.provider', {
            effective: { scope: null, file: null },
          })}
          store={store()}
          subhead={null}
          query=""
        />
      </MantineProvider>
    );
    const chevron = screen.getByRole('button', { name: 'open agent.provider' });
    await userEvent.click(
      screen.getByRole('combobox', { name: 'agent.provider' })
    );
    const dropdown = (await screen.findByRole('listbox', { hidden: true }))
      .parentElement!;
    expect(
      document.querySelector('[data-key="agent.provider"]')!.contains(dropdown)
    ).toBe(false);
    await userEvent.click(dropdown);
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
  });

  it('the chevron is the keyboard door', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    const chevron = screen.getByRole('button', {
      name: 'open board.agent.model',
    });
    expect(chevron).toHaveAttribute('aria-expanded', 'false');
    chevron.focus();
    await userEvent.keyboard('{Enter}');
    expect(
      screen.getByRole('button', { name: 'close board.agent.model' })
    ).toHaveAttribute('aria-expanded', 'true');
  });

  it('the chevron controls the panel, a region named for its key', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    const chevron = screen.getByRole('button', {
      name: 'open board.agent.model',
    });
    const controls = chevron.getAttribute('aria-controls');
    expect(controls).toBeTruthy();
    expect(document.getElementById(controls!)).not.toBeNull();
    await userEvent.click(chevron);
    const panel = await screen.findByRole('region', {
      name: 'board.agent.model settings',
    });
    expect(panel.id).toBe(controls);
    expect(panel).toContainElement(
      screen.getByRole('radiogroup', { name: 'board.agent.model panel' })
    );
  });

  it('a composite row opens on Value and shows its summary as text, not a toggle', async () => {
    renderWithProviders(
      <SettingRow
        def={def('rt.homeSnapshot', {
          type: 'object',
          merge: 'deep',
          effective: {
            scope: 'machine',
            file: '/m',
            value: {
              enabled: true,
              debounceSec: 5,
              pushDelaySec: 1,
              janitorThresholdHours: 2,
              janitorIntervalMin: 3,
            },
          },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(screen.getAllByRole('button', { expanded: false })).toHaveLength(1);
    await userEvent.click(
      screen.getByRole('button', { name: 'open rt.homeSnapshot' })
    );
    expect(await screen.findByRole('radio', { name: 'Value' })).toBeChecked();
  });

  it('Escape in a field keeps the row open; Escape elsewhere in the panel closes it', async () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'open board.agent.model' })
    );
    await userEvent.click(await screen.findByRole('radio', { name: 'Value' }));
    screen.getByRole('textbox', { name: 'board.agent.model' }).focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('radio', { name: 'Value' })).toBeInTheDocument();
    screen.getByRole('radio', { name: 'Value' }).focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('radio', { name: 'Value' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'open board.agent.model' })
    ).toHaveFocus();
  });

  it('a scalar row’s Value tab shows the full description', async () => {
    renderWithProviders(
      <SettingRow
        def={scalar()}
        store={store()}
        subhead={null}
        query=""
        defaultOpen={{ tab: 'value', fix: null }}
      />
    );
    expect(
      await screen.findByText(
        'What it does. A second sentence nobody needs here.'
      )
    ).toBeInTheDocument();
  });

  it('a refused write keeps the row open and shows the refusal', async () => {
    const s = { ...store(), set: vi.fn(async () => 'store is read-only') };
    renderWithProviders(
      <SettingRow def={scalar()} store={s} subhead={null} query="" />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'open board.agent.model' })
    );
    const input = await screen.findByRole('textbox', {
      name: 'board.agent.model',
    });
    await userEvent.clear(input);
    await userEvent.type(input, 'm-2{Enter}');
    expect(await screen.findByText('store is read-only')).toBeInTheDocument();
    expect(
      screen.getByRole('radio', { name: "Where it's set" })
    ).toBeInTheDocument();
  });

  it('has no actions menu', () => {
    renderWithProviders(
      <SettingRow def={scalar()} store={store()} subhead={null} query="" />
    );
    expect(screen.queryByRole('button', { name: /actions$/ })).toBeNull();
  });

  it('a controlled row follows its prop and reports the next state', async () => {
    const onOpenChange = vi.fn();
    renderWithProviders(
      <SettingRow
        def={scalar()}
        store={store()}
        subhead={null}
        query=""
        open={null}
        onOpenChange={onOpenChange}
      />
    );
    await userEvent.click(
      screen.getByRole('button', { name: 'open board.agent.model' })
    );
    expect(onOpenChange).toHaveBeenCalledWith({ tab: 'value', fix: null });
    expect(
      screen.getByRole('button', { name: 'open board.agent.model' })
    ).toHaveAttribute('aria-expanded', 'false');
  });

  describe('while the panel collapses', () => {
    // With no animation frames the collapse never leaves its exit, as a
    // browser is mid-animation.
    beforeEach(() => {
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
      explains([
        { scope: 'default', file: null, present: false },
        { scope: 'user', file: '/u', present: true, value: 'm-1' },
        { scope: 'machine', file: '/m', present: false },
      ]);
    });
    afterEach(() => vi.restoreAllMocks());

    const openRow = () =>
      renderRow(
        <SettingRow
          def={scalar()}
          store={store()}
          subhead={null}
          query=""
          defaultOpen={{ tab: 'where', fix: null }}
        />
      );

    it('closing keeps the last tab drawn', async () => {
      openRow();
      await screen.findByTestId('layer-user');
      await userEvent.click(
        screen.getByRole('button', { name: 'close board.agent.model' })
      );
      expect(
        screen.getByRole('button', { name: 'open board.agent.model' })
      ).toHaveAttribute('aria-expanded', 'false');
      expect(screen.getByTestId('layer-user')).toBeInTheDocument();
    });

    it('the closing panel is inert and hidden from assistive tech', async () => {
      openRow();
      await screen.findByTestId('layer-user');
      const region = document.querySelector<HTMLElement>(
        '[aria-label="board.agent.model settings"]'
      )!;
      expect(region).not.toHaveAttribute('inert');
      await userEvent.click(
        screen.getByRole('button', { name: 'close board.agent.model' })
      );
      expect(region).toContainElement(screen.getByTestId('layer-user'));
      expect(region).toHaveAttribute('aria-hidden', 'true');
      expect(region).toHaveAttribute('inert');
    });

    it('reopening starts a fresh panel', async () => {
      openRow();
      await clickNamedLayerAction('set board.agent.model at user');
      await userEvent.click(
        screen.getByRole('button', { name: 'close board.agent.model' })
      );
      await userEvent.click(
        screen.getByRole('button', { name: 'open board.agent.model' })
      );
      await userEvent.click(
        screen.getByRole('radio', { name: "Where it's set" })
      );
      expect(
        await namedLayerAction('set board.agent.model at user')
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('menuitem', {
          name: 'cancel editing board.agent.model at user',
        })
      ).toBeNull();
    });
  });

  describe('the open card’s frame', () => {
    afterEach(() => vi.restoreAllMocks());

    const openRow = () =>
      renderRow(
        <SettingRow
          def={scalar()}
          store={store()}
          subhead={null}
          query=""
          defaultOpen={{ tab: 'where', fix: null }}
        />
      );

    it('moves over the same time as the panel’s collapse', async () => {
      // jsdom lays nothing out; a measured panel is what makes the
      // collapse write its transition.
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(
        120
      );
      openRow();
      const item = document.querySelector<HTMLElement>(
        '[data-key="board.agent.model"]'
      )!;
      const motion = item.style.getPropertyValue('--row-motion');
      expect(motion).toMatch(/^\d+ms$/);
      const region = document.querySelector<HTMLElement>(
        '[aria-label="board.agent.model settings"]'
      )!;
      await userEvent.click(
        screen.getByRole('button', { name: 'close board.agent.model' })
      );
      await waitFor(() =>
        expect(region.style.transition).toContain(`height ${motion}`)
      );
    });

    it('transitions its margins and border over that time, and holds still under reduced motion', () => {
      const sheet = document.createElement('style');
      sheet.textContent = readFileSync(
        'src/app/settings/SettingRow.module.css',
        'utf8'
      );
      document.head.appendChild(sheet);
      try {
        const rules = Array.from(sheet.sheet!.cssRules);
        const item = rules.find(
          (r): r is CSSStyleRule =>
            r instanceof CSSStyleRule && r.selectorText === '.item'
        )!;
        const moved = item.style.getPropertyValue('transition-property');
        expect(moved).toContain('margin');
        expect(moved).toContain('border-width');
        expect(item.style.getPropertyValue('transition-duration')).toBe(
          'var(--row-motion)'
        );
        const reduced = rules.find(
          (r): r is CSSMediaRule =>
            r instanceof CSSMediaRule &&
            r.media.mediaText.includes('prefers-reduced-motion: reduce')
        )!;
        const still = Array.from(reduced.cssRules).find(
          (r): r is CSSStyleRule =>
            r instanceof CSSStyleRule && r.selectorText.includes('.item')
        )!;
        expect(still.style.getPropertyValue('transition')).toBe('none');
      } finally {
        sheet.remove();
      }
    });

    it('under reduced motion the chevron names the panel only while it is there', async () => {
      const real = window.matchMedia;
      vi.spyOn(window, 'matchMedia').mockImplementation(query =>
        query.includes('prefers-reduced-motion')
          ? { ...real(query), matches: true }
          : real(query)
      );
      renderRow(
        <SettingRow def={scalar()} store={store()} subhead={null} query="" />
      );
      const chevron = screen.getByRole('button', {
        name: 'open board.agent.model',
      });
      await waitFor(() => expect(chevron).not.toHaveAttribute('aria-controls'));
      await userEvent.click(chevron);
      const controls = screen
        .getByRole('button', { name: 'close board.agent.model' })
        .getAttribute('aria-controls');
      expect(controls).toBeTruthy();
      expect(document.getElementById(controls!)).not.toBeNull();
    });

    it('under reduced motion the panel closes at once', async () => {
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
      const real = window.matchMedia;
      vi.spyOn(window, 'matchMedia').mockImplementation(query =>
        query.includes('prefers-reduced-motion')
          ? { ...real(query), matches: true }
          : real(query)
      );
      explains([
        { scope: 'default', file: null, present: false },
        { scope: 'user', file: '/u', present: true, value: 'm-1' },
      ]);
      openRow();
      await screen.findByTestId('layer-user');
      await userEvent.click(
        screen.getByRole('button', { name: 'close board.agent.model' })
      );
      expect(screen.queryByTestId('layer-user')).toBeNull();
    });
  });
});

describe('SettingRow', () => {
  it('a repo-only key with no repo picked offers no editor, only "set per project"', () => {
    const d = def('rt.logDir', {
      repoScoped: true,
      repoOnly: true,
      scopes: ['team', 'user', 'machine'],
    });
    renderWithProviders(
      <SettingRow def={d} store={store()} subhead={null} query="" />
    );
    expect(screen.getByText('set per project')).toBeInTheDocument();
    expect(screen.queryByText('unset')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a repo-only key with a repo picked is edited as usual', () => {
    const d = def('rt.logDir', {
      repoScoped: true,
      repoOnly: true,
      scopes: ['team', 'user', 'machine'],
    });
    renderWithProviders(
      <SettingsRepoContext.Provider value="gitlab.example.com/acme/app">
        <SettingRow def={d} store={store()} subhead={null} query="" />
      </SettingsRepoContext.Provider>
    );
    expect(screen.queryByText('set per project')).toBeNull();
    expect(
      screen.getByRole('textbox', { name: 'rt.logDir' })
    ).toBeInTheDocument();
  });

  it('shows the key, the first sentence and the source', () => {
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'default', file: null, value: 'high' },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(screen.getByText('agent.claude.')).toBeInTheDocument();
    expect(screen.getByText('effort')).toBeInTheDocument();
    expect(screen.getByText('What it does.')).toBeInTheDocument();
    expect(screen.getByText('default')).toBeInTheDocument();
  });

  it('clamps the description to one line', () => {
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort')}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(screen.getByText('What it does.')).toHaveAttribute(
      'data-line-clamp'
    );
  });

  it('an unset scalar says so as a placeholder, never a blank box', () => {
    renderWithProviders(
      <>
        <SettingRow
          def={def('rt.daemonPath')}
          store={store()}
          subhead={null}
          query=""
        />
        <SettingRow
          def={def('board.gateGraceMinutes', { type: 'number' })}
          store={store()}
          subhead={null}
          query=""
        />
      </>
    );
    expect(screen.getByLabelText('rt.daemonPath')).toHaveAttribute(
      'placeholder',
      'unset'
    );
    expect(screen.getByLabelText('board.gateGraceMinutes')).toHaveAttribute(
      'placeholder',
      'unset'
    );
  });

  it('saves a string on blur to the winning layer', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'machine', file: '/m', value: 'high' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('agent.claude.effort');
    await userEvent.clear(input);
    await userEvent.type(input, 'low');
    input.blur();
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith(
        'agent.claude.effort',
        'machine',
        'low'
      )
    );
    expect(await screen.findByText('saved')).toBeInTheDocument();
  });

  it('clearing a string unsets it instead of writing an empty string', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'user', file: '/u', value: 'high' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('agent.claude.effort');
    await userEvent.clear(input);
    input.blur();
    await waitFor(() =>
      expect(s.unset).toHaveBeenCalledWith('agent.claude.effort', 'user')
    );
  });

  it('emptying a value that comes from the default restores it without a write', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'default', file: null, value: 'high' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('agent.claude.effort');
    await userEvent.clear(input);
    input.blur();
    await waitFor(() =>
      expect(screen.getByLabelText('agent.claude.effort')).toHaveValue('high')
    );
    expect(s.unset).not.toHaveBeenCalled();
    expect(s.set).not.toHaveBeenCalled();
    expect(screen.queryByText('saved')).toBeNull();
  });

  it('emptying a number that comes from the default restores it without a write', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('rt.runsPruneDays', {
          type: 'number',
          effective: { scope: 'default', file: null, value: 30 },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('rt.runsPruneDays');
    await userEvent.clear(input);
    input.blur();
    await waitFor(() =>
      expect(screen.getByLabelText('rt.runsPruneDays')).toHaveValue('30')
    );
    expect(s.unset).not.toHaveBeenCalled();
  });

  it('follows a refreshed effective value and writes nothing on a bare blur', async () => {
    const s = store();
    const { rerender } = renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'user', file: '/u', value: 'high' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    rerender(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'default', file: null, value: 'medium' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('agent.claude.effort');
    expect(input).toHaveValue('medium');
    await userEvent.click(input);
    input.blur();
    await new Promise(r => setTimeout(r, 0));
    expect(s.set).not.toHaveBeenCalled();
    expect(s.unset).not.toHaveBeenCalled();
  });

  it('Enter on a highlighted suggestion saves the suggestion, once', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('board.agent.model')}
        store={s}
        subhead={null}
        query=""
        suggestions={['sonnet-long', 'opus']}
      />
    );
    const input = screen.getByRole('combobox', {
      name: 'board.agent.model',
    });
    await userEvent.type(input, 'son');
    await userEvent.keyboard('{ArrowDown}{Enter}');
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith(
        'board.agent.model',
        'user',
        'sonnet-long'
      )
    );
    expect(s.set).toHaveBeenCalledTimes(1);
  });

  it("shows rt's refusal verbatim under the row", async () => {
    const s = store();
    s.set.mockResolvedValue('rt: nope');
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort')}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('agent.claude.effort');
    await userEvent.type(input, 'x');
    input.blur();
    expect(await screen.findByText('rt: nope')).toBeInTheDocument();
  });

  it('an invalid winning layer says so and the next save still targets it', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.yolo', {
          type: 'boolean',
          effective: { scope: 'user', file: '/u', invalid: 'expected boolean' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    expect(
      screen.getByText('stored value rejected: expected boolean')
    ).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText('agent.claude.yolo'));
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('agent.claude.yolo', 'user', true)
    );
  });

  it('toggles a boolean immediately', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.yolo', { type: 'boolean' })}
        store={s}
        subhead={null}
        query=""
      />
    );
    await userEvent.click(screen.getByLabelText('agent.claude.yolo'));
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('agent.claude.yolo', 'user', true)
    );
  });

  it('a Switch keeps its node and focus across a save and refresh', async () => {
    const s = store();
    const at = (value: boolean) =>
      def('agent.claude.yolo', {
        type: 'boolean',
        effective: { scope: 'user', file: '/u', value },
      });
    const { rerender } = renderWithProviders(
      <SettingRow def={at(false)} store={s} subhead={null} query="" />
    );
    const toggle = screen.getByLabelText('agent.claude.yolo');
    await userEvent.click(toggle);
    await waitFor(() => expect(s.set).toHaveBeenCalled());
    rerender(<SettingRow def={at(true)} store={s} subhead={null} query="" />);
    const after = screen.getByLabelText('agent.claude.yolo');
    expect(after).toBe(toggle);
    expect(after).toHaveFocus();
    expect(after).toBeChecked();
  });

  it('offers the ENUMS options as a select', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('rt.logLevel', {
          scopes: ['machine', 'user'],
          effective: { scope: 'default', file: null, value: 'info' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    await userEvent.click(
      screen.getByRole('combobox', { name: 'rt.logLevel' })
    );
    await userEvent.click(await screen.findByRole('option', { name: 'debug' }));
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('rt.logLevel', 'machine', 'debug')
    );
  });

  it('labels the provider options by product name and writes the id', async () => {
    const s = store();
    renderWithProviders(
      <SettingRow
        def={def('agent.provider', {
          effective: { scope: 'default', file: null, value: 'claude' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const select = screen.getByRole('combobox', { name: 'agent.provider' });
    expect(select).toHaveValue('Claude');
    await userEvent.click(select);
    await userEvent.click(await screen.findByRole('option', { name: 'Codex' }));
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('agent.provider', 'user', 'codex')
    );
  });

  it('hides the badge under a matching subhead and still moves from the open row', async () => {
    const s = store();
    explains([
      { scope: 'default', file: null, present: false },
      { scope: 'user', file: '/u', present: false },
      { scope: 'machine', file: '/m', present: true, value: 'x' },
    ]);
    renderRow(
      <SettingRow
        def={def('board.agent.model', {
          effective: { scope: 'machine', file: '/m', value: 'x' },
        })}
        store={s}
        subhead="machine"
        query=""
      />
    );
    expect(screen.queryByText('machine')).toBeNull();
    await openWhere('board.agent.model');
    await clickLayerAction(
      await screen.findByTestId('layer-machine'),
      'Move to user'
    );
    await waitFor(() =>
      expect(s.move).toHaveBeenCalledWith(
        'board.agent.model',
        'machine',
        'user'
      )
    );
  });

  it('removes a stored value from its layer in the open row', async () => {
    const s = store();
    explains([
      { scope: 'default', file: null, present: false },
      { scope: 'user', file: '/u', present: true, value: false },
      { scope: 'machine', file: '/m', present: false },
    ]);
    renderRow(
      <SettingRow
        def={def('agent.claude.yolo', {
          type: 'boolean',
          effective: { scope: 'user', file: '/u', value: false },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    await openWhere('agent.claude.yolo');
    await clickNamedLayerAction('remove agent.claude.yolo from user');
    await waitFor(() =>
      expect(s.unset).toHaveBeenCalledWith('agent.claude.yolo', 'user')
    );
  });

  it('a save from the header re-reads the open Where it’s set', async () => {
    const s = store();
    let rows: ExplainRowWire[] = [
      { scope: 'default', file: null, present: true, value: 'medium' },
      { scope: 'user', file: '/u', present: false },
      { scope: 'machine', file: '/m', present: false },
    ];
    explainGet.mockImplementation(async () => ok({ def: null, rows }));
    s.set.mockImplementation(async () => {
      rows = rows.map(r =>
        r.scope === 'user' ? { ...r, present: true, value: 'low' } : r
      );
      return null;
    });
    renderRow(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'default', file: null, value: 'medium' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    await openWhere('agent.claude.effort');
    expect(await screen.findByTestId('layer-value-default')).toHaveAttribute(
      'data-role',
      'winner'
    );
    const input = screen.getByLabelText('agent.claude.effort');
    await userEvent.clear(input);
    await userEvent.type(input, 'low{Enter}');
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('agent.claude.effort', 'user', 'low')
    );
    expect(await screen.findByTestId('layer-value-user')).toHaveTextContent(
      /^low$/
    );
    expect(screen.getByTestId('layer-value-user')).toHaveAttribute(
      'data-role',
      'winner'
    );
    expect(screen.getByTestId('layer-value-default')).toHaveAttribute(
      'data-role',
      'overridden'
    );
  });

  it('a stored secret or an unwritable stored row offers no remove', async () => {
    explains([{ scope: 'user', file: '/u', present: true, value: 'x' }]);
    renderRow(
      <>
        <SettingRow
          def={def('chat.apiToken', {
            secret: true,
            writable: false,
            effective: { scope: 'user', file: '/u' },
          })}
          store={store()}
          subhead={null}
          query=""
        />
        <SettingRow
          def={def('rt.roles', {
            writable: false,
            effective: { scope: 'user', file: '/u', value: 'x' },
          })}
          store={store()}
          subhead={null}
          query=""
        />
      </>
    );
    await openWhere('chat.apiToken');
    await openWhere('rt.roles');
    await waitFor(() =>
      expect(screen.getAllByTestId('layer-user')).toHaveLength(2)
    );
    expect(
      (await allLayerActionNames()).filter(n => n.startsWith('remove '))
    ).toEqual([]);
  });

  it('the team badge names the machine team when the page knows it', () => {
    renderWithProviders(
      <SettingsTeamContext.Provider value="acme">
        <SettingRow
          def={def('board.title', {
            scopes: ['team'],
            effective: { scope: 'team', file: '/t', value: 'x' },
          })}
          store={store()}
          subhead={null}
          query=""
        />
      </SettingsTeamContext.Provider>
    );
    expect(screen.getByText('team (acme)')).toBeInTheDocument();
  });

  it('a value from the registry default offers no remove', async () => {
    explains([
      { scope: 'default', file: null, present: true, value: 'info' },
      { scope: 'user', file: '/u', present: false },
      { scope: 'machine', file: '/m', present: false },
    ]);
    renderRow(
      <SettingRow
        def={def('rt.logLevel', {
          effective: { scope: 'default', file: null, value: 'info' },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    await openWhere('rt.logLevel');
    await screen.findByTestId('layer-default');
    expect(
      (await allLayerActionNames()).filter(n => n.startsWith('remove '))
    ).toEqual([]);
  });

  it('an unset secret says unset once and shows no mask', () => {
    renderWithProviders(
      <SettingRow
        def={def('rt.linearToken', { secret: true, writable: false })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(screen.getAllByText('unset')).toHaveLength(1);
    expect(screen.queryByText('•••')).toBeNull();
  });

  it('an external row summarises and names its owner', () => {
    renderWithProviders(
      <SettingRow
        def={def('board.hiddenMembers', {
          type: 'array',
          scopes: ['user'],
          writable: false,
          effective: { scope: 'user', file: '/u', value: ['a', 'b', 'c'] },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(screen.getByText('3 members · edited in board')).toBeInTheDocument();
  });
});

describe('with a repo picked', () => {
  const REPO = 'gitlab.example.com/acme/app';
  const inRepo = (ui: ReactElement) =>
    renderRow(
      <SettingsRepoContext.Provider value={REPO}>
        {ui}
      </SettingsRepoContext.Provider>
    );

  it('an edit of a repo-scoped key inherited from a global layer writes a repo override', async () => {
    const s = store();
    inRepo(
      <SettingRow
        def={def('rt.worktreeCwd', {
          scopes: ['user', 'team', 'machine'],
          repoScoped: true,
          effective: { scope: 'team', file: '/t', value: 'a' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('rt.worktreeCwd');
    await userEvent.clear(input);
    await userEvent.type(input, 'b');
    await userEvent.tab();
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('rt.worktreeCwd', 'team', 'b', REPO)
    );
  });

  it('emptying a repo-scoped scalar inherited from a global layer resets it instead of writing an empty repo section', async () => {
    const s = store();
    inRepo(
      <SettingRow
        def={def('rt.worktreeCwd', {
          scopes: ['user', 'team', 'machine'],
          repoScoped: true,
          effective: { scope: 'team', file: '/t', value: 'a' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('rt.worktreeCwd');
    await userEvent.clear(input);
    await userEvent.tab();
    await waitFor(() =>
      expect(screen.getByLabelText('rt.worktreeCwd')).toHaveValue('a')
    );
    expect(s.unset).not.toHaveBeenCalled();
    expect(s.set).not.toHaveBeenCalled();
  });

  it('a key that is not repo-scoped writes as before, with no repo argument', async () => {
    const s = store();
    inRepo(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'user', file: '/u', value: 'high' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    const input = screen.getByLabelText('agent.claude.effort');
    await userEvent.clear(input);
    await userEvent.type(input, 'low');
    await userEvent.tab();
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('agent.claude.effort', 'user', 'low')
    );
  });

  it('a value from a repo rung can be removed but not moved', async () => {
    const s = store();
    explains([
      { scope: 'default', file: null, present: false },
      { scope: 'team', file: '/t', present: false },
      { scope: 'team.repo', file: '/t', present: true, value: 'a' },
    ]);
    inRepo(
      <SettingRow
        def={def('rt.worktreeCwd', {
          scopes: ['user', 'team', 'machine'],
          repoScoped: true,
          effective: { scope: 'team.repo', file: '/t', value: 'a' },
        })}
        store={s}
        subhead={null}
        query=""
      />
    );
    expect(
      screen.getByText(
        (_, el) =>
          !!el?.matches('.mantine-Badge-label') &&
          el.textContent === 'team · repo'
      )
    ).toBeInTheDocument();
    await openWhere('rt.worktreeCwd');
    const rung = await screen.findByTestId('layer-team.repo');
    const remove = await layerAction(
      rung,
      'remove rt.worktreeCwd from team · repo'
    );
    expect(screen.queryByRole('menuitem', { name: /^Move to / })).toBeNull();
    await userEvent.click(remove);
    await waitFor(() =>
      expect(s.unset).toHaveBeenCalledWith('rt.worktreeCwd', 'team', REPO)
    );
  });
});

describe('issues while Where it’s set is open', () => {
  const rowOf = (key: string) =>
    document.querySelector<HTMLElement>(`[data-key="${key}"]`)!;

  it('an issue on a global layer shows once, on its layer; a secret’s diverged issue stays in the row', async () => {
    explainGet.mockImplementation(async (url: string) =>
      ok({
        def: null,
        rows: url.includes('chat.apiToken')
          ? [{ scope: 'user', file: '/u', present: true }]
          : [
              { scope: 'default', file: null, present: false },
              { scope: 'user', file: '/u', present: false },
              {
                scope: 'machine',
                file: '/m',
                present: true,
                invalid: 'not a model',
              },
            ],
      })
    );
    renderRow(
      <>
        <SettingRow
          def={def('board.agent.model', {
            effective: { scope: 'machine', file: '/m', invalid: 'not a model' },
            issues: [
              {
                scope: 'machine',
                file: '/m',
                kind: 'invalid',
                path: [],
                message: 'not a model',
              },
            ],
          })}
          store={store()}
          subhead={null}
          query=""
        />
        <SettingRow
          def={def('chat.apiToken', {
            secret: true,
            writable: false,
            effective: { scope: 'user', file: '/u' },
            issues: [
              {
                scope: 'user',
                file: '/u',
                kind: 'diverged',
                path: [],
                message: 'older store name changed',
                storeName: 'chat.token',
              },
            ],
          })}
          store={store()}
          subhead={null}
          query=""
        />
      </>
    );
    const model = rowOf('board.agent.model');
    const token = rowOf('chat.apiToken');
    expect(within(model).getAllByText(/not a model/)).toHaveLength(1);

    await openWhere('board.agent.model');
    const machine = await within(model).findByTestId('layer-machine');
    expect(within(model).getAllByText(/not a model/)).toEqual([
      within(machine).getByText('not a model'),
    ]);

    await openWhere('chat.apiToken');
    await within(token).findByTestId('layer-user');
    expect(
      within(token).getByText(
        'user · chat.token differs from the current value'
      )
    ).toBeInTheDocument();
    expect(
      within(token).queryByText(/still holds a different value/)
    ).toBeNull();
  });

  it('a rejected value shows once, on its layer, and returns to the row when it closes', async () => {
    explains([
      { scope: 'default', file: null, present: false },
      { scope: 'user', file: '/u', present: false },
      { scope: 'machine', file: '/m', present: true, invalid: 'not a model' },
    ]);
    renderRow(
      <SettingRow
        def={def('board.agent.model', {
          effective: { scope: 'machine', file: '/m', invalid: 'not a model' },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(
      screen.getByText('stored value rejected: not a model')
    ).toBeInTheDocument();

    await openWhere('board.agent.model');
    const machine = await screen.findByTestId('layer-machine');
    expect(screen.getAllByText(/not a model/)).toEqual([
      within(machine).getByText('not a model'),
    ]);

    await userEvent.click(
      screen.getByRole('button', { name: 'close board.agent.model' })
    );
    expect(
      await screen.findByText('stored value rejected: not a model')
    ).toBeInTheDocument();
  });

  it('while the panel collapses, an issue it still draws stays off the row', async () => {
    // With no animation frames the collapse never leaves its exit.
    const frames = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation(() => 0);
    try {
      explains([
        { scope: 'default', file: null, present: false },
        { scope: 'user', file: '/u', present: false },
        { scope: 'machine', file: '/m', present: true, invalid: 'not a model' },
      ]);
      renderRow(
        <SettingRow
          def={def('board.agent.model', {
            effective: { scope: 'machine', file: '/m', invalid: 'not a model' },
            issues: [
              {
                scope: 'machine',
                file: '/m',
                kind: 'invalid',
                path: [],
                message: 'not a model',
              },
            ],
          })}
          store={store()}
          subhead={null}
          query=""
          defaultOpen={{ tab: 'where', fix: null }}
        />
      );
      const machine = await screen.findByTestId('layer-machine');
      await userEvent.click(
        screen.getByRole('button', { name: 'close board.agent.model' })
      );
      expect(screen.getAllByText(/not a model/)).toEqual([
        within(machine).getByText('not a model'),
      ]);
    } finally {
      frames.mockRestore();
    }
  });
});

describe('repo reach', () => {
  it('a repo-scoped row says it edits all repos and how many repos set it', () => {
    renderWithProviders(
      <SettingRow
        def={def('rt.worktreeCwd', {
          scopes: ['user', 'team'],
          repoScoped: true,
          repos: [
            { identity: 'gitlab.example.com/acme/app', scopes: ['team'] },
            { identity: 'gitlab.example.com/acme/web', scopes: ['user'] },
          ],
          effective: { scope: 'user', file: '/u', value: 'a' },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(
      screen.getByText('per project · set in 2 projects')
    ).toBeInTheDocument();
  });

  it('a key that is not repo-scoped says nothing about repos', () => {
    renderWithProviders(
      <SettingRow
        def={def('agent.claude.effort', {
          effective: { scope: 'user', file: '/u', value: 'high' },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    expect(screen.queryByText(/all repos/)).toBeNull();
  });
});

describe('a choice setting that explains each option', () => {
  const lines = {
    chatty: 'Stops to ask you at every step.',
    normal: 'Handles small steps on its own.',
    quiet: 'Also pushes on its own.',
    yolo: 'Goes all the way.',
  };
  const gateMode = () =>
    def('rt.work.gateMode', {
      effective: { scope: 'user', file: '/u', value: 'chatty' },
      optionDescriptions: lines,
    });
  const panel = () =>
    screen.findByRole('region', { name: 'rt.work.gateMode settings' });
  const open = (key: string) =>
    userEvent.click(screen.getByRole('button', { name: `open ${key}` }));

  it('lists every option with its line on the Value tab', async () => {
    renderRow(
      <SettingRow def={gateMode()} store={store()} subhead={null} query="" />
    );
    await open('rt.work.gateMode');
    const region = await panel();
    const options = await within(region).findAllByRole('radio', {
      name: /^(chatty|normal|quiet|yolo)/,
    });
    expect(options).toHaveLength(4);
    for (const line of Object.values(lines))
      expect(within(region).getByText(line)).toBeInTheDocument();
    expect(
      within(region).getByRole('radio', { name: /^chatty/ })
    ).toBeChecked();
    // The radios stand in for the header's dropdown while Value is open.
    expect(
      screen.queryByRole('combobox', { name: 'rt.work.gateMode' })
    ).toBeNull();
  });

  it('picking an option saves it the way the dropdown does', async () => {
    const s = store();
    renderRow(
      <SettingRow def={gateMode()} store={s} subhead={null} query="" />
    );
    await open('rt.work.gateMode');
    await userEvent.click(
      await within(await panel()).findByRole('radio', { name: /^quiet/ })
    );
    await waitFor(() =>
      expect(s.set).toHaveBeenCalledWith('rt.work.gateMode', 'user', 'quiet')
    );
    expect(s.set).toHaveBeenCalledTimes(1);
  });

  it('picking the option already in effect writes nothing', async () => {
    const s = store();
    renderRow(
      <SettingRow def={gateMode()} store={s} subhead={null} query="" />
    );
    await open('rt.work.gateMode');
    await userEvent.click(
      await within(await panel()).findByRole('radio', { name: /^chatty/ })
    );
    expect(s.set).not.toHaveBeenCalled();
  });

  it('an enum with no option lines keeps its dropdown on the Value tab', async () => {
    renderRow(
      <SettingRow
        def={def('rt.logLevel', {
          scopes: ['machine', 'user'],
          effective: { scope: 'machine', file: '/m', value: 'info' },
        })}
        store={store()}
        subhead={null}
        query=""
      />
    );
    await open('rt.logLevel');
    const region = await screen.findByRole('region', {
      name: 'rt.logLevel settings',
    });
    expect(
      await within(region).findByRole('combobox', { name: 'rt.logLevel' })
    ).toBeInTheDocument();
    expect(within(region).queryByRole('radio', { name: /^info/ })).toBeNull();
  });
});
