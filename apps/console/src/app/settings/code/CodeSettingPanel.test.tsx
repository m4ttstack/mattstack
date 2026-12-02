import '../../icons';

import { renderWithProviders } from '@mattstack/app-kit/test-utils';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { CodeLoad, CodeSettingApi } from './codeApi';
import { answerText, CodeSettingPanel } from './CodeSettingPanel';

// jsdom cannot run Monaco; a text box stands in for the kit's editor.
vi.mock('@mattstack/app-kit/lazy', () => ({
  Monaco: (p: {
    value: string;
    onChange?: (v: string) => void;
    readOnly?: boolean;
  }) => (
    <textarea
      aria-label="code"
      value={p.value}
      readOnly={p.readOnly}
      onChange={e => p.onChange?.(e.target.value)}
    />
  ),
}));

const SAVED = "export default function () { return 'saved'; }\n";
const DEFAULT = 'export default function () { return null; }\n';

function api(over: Partial<CodeLoad> = {}, more: Partial<CodeSettingApi> = {}) {
  const loaded: CodeLoad = {
    state: 'ok',
    ts: SAVED,
    defaultTs: DEFAULT,
    types: 'declare type CodeMR = {};',
    canEdit: true,
    readOnlyReason: null,
    diagnostics: [],
    file: 'mattstack/teams/web/code/board.code.ready.ts',
    ...over,
  };
  return {
    load: vi.fn(async () => loaded),
    preview: vi.fn<CodeSettingApi['preview']>(async () => ({
      kind: 'changes',
      changed: [
        {
          url: 'https://forge.example/acme/web/-/merge_requests/412',
          title: 'Add retry backoff to the sync worker',
          before: { ready: null, actions: [] },
          after: {
            ready: 'Ready For Review label',
            actions: [{ kind: 'slack' }],
          },
        },
      ],
      unchanged: 16,
    })),
    save: vi.fn<CodeSettingApi['save']>(async () => ({ kind: 'saved' })),
    reset: vi.fn(async () => {}),
    ...more,
  } satisfies CodeSettingApi;
}

function show(a: CodeSettingApi, tab?: 'code' | 'preview' | 'where') {
  renderWithProviders(
    <CodeSettingPanel
      settingKey="board.code.ready"
      description="Team code that decides when an open MR is ready for review."
      signature={{ params: ['CodeMR', 'CodeCtx'], returns: 'ReadyConfig' }}
      api={a}
      team="web"
      tab={tab}
    />
  );
}

const editor = () => screen.findByRole('textbox', { name: 'code' });

describe('CodeSettingPanel', () => {
  it("opens on the team's code with Save off until it changes", async () => {
    const a = api();
    show(a);
    expect(await editor()).toHaveValue(SAVED);
    expect(
      screen.getByText('Saves to team (web), signed by you')
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('saves the edited code', async () => {
    const a = api();
    show(a);
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(a.save).toHaveBeenCalledWith('board.code.ready', DEFAULT);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    );
  });

  it("lists the server's problems when a save is refused", async () => {
    const a = api(
      {},
      {
        save: vi.fn<CodeSettingApi['save']>(async () => ({
          kind: 'diagnostics',
          diagnostics: [{ line: 2, column: 3, message: 'Bad return.' }],
        })),
      }
    );
    show(a);
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Bad return.')).toBeVisible();
    expect(screen.getByText('Ln 2')).toBeVisible();
  });

  it('Cancel puts the saved code back', async () => {
    show(api());
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await editor()).toHaveValue(SAVED);
  });

  it('shows a member the code read only, with the reason and no Save', async () => {
    show(
      api({
        canEdit: false,
        readOnlyReason: "only the web team's owners can change team code",
      })
    );
    expect(await editor()).toHaveAttribute('readonly');
    expect(
      screen.getByText(
        "Only the web team's owners can change team code. You can still preview an edit."
      )
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Reset/ })).toBeNull();
  });

  it('previews the draft and lists the rows that change', async () => {
    const a = api();
    show(a, 'preview');
    expect(await screen.findByText('1 of 17 open MRs change.')).toBeVisible();
    expect(a.preview).toHaveBeenCalledWith('board.code.ready', SAVED);
    expect(
      screen.getByRole('link', { name: 'Add retry backoff to the sync worker' })
    ).toBeVisible();
    expect(screen.getByText('not ready')).toBeVisible();
    expect(
      screen.getByText('Ready: Ready For Review label; then slack')
    ).toBeVisible();
  });

  it('shows an edit that changes only the actions, arguments included', async () => {
    const a = api(
      {},
      {
        preview: vi.fn<CodeSettingApi['preview']>(async () => ({
          kind: 'changes',
          changed: [
            {
              url: 'https://forge.example/acme/web/-/merge_requests/405',
              title: 'Move the audit log to its own table',
              before: {
                ready: 'posted in Slack',
                actions: [{ kind: 'label', names: ['Ready'] }],
              },
              after: {
                ready: 'posted in Slack',
                actions: [{ kind: 'label', names: ['Ready', 'Web'] }],
              },
            },
          ],
          unchanged: 3,
        })),
      }
    );
    show(a, 'preview');
    expect(
      await screen.findByText('Ready: posted in Slack; then label(Ready)')
    ).toBeVisible();
    expect(
      screen.getByText('Ready: posted in Slack; then label(Ready, Web)')
    ).toBeVisible();
  });

  it("says when the board couldn't run the code", async () => {
    show(
      api(
        {},
        {
          preview: vi.fn<CodeSettingApi['preview']>(async () => ({
            kind: 'failed',
            message: 'Timed out after 50 ms.',
          })),
        }
      ),
      'preview'
    );
    expect(
      await screen.findByText('Your code did not run: Timed out after 50 ms.')
    ).toBeVisible();
  });

  it('Reset asks first, then removes the team code', async () => {
    const a = api();
    show(a);
    await editor();
    await userEvent.click(
      screen.getByRole('button', { name: /Reset to default/ })
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove team code' })
    );
    expect(a.reset).toHaveBeenCalledWith('board.code.ready');
    await waitFor(async () => expect(await editor()).toHaveValue(DEFAULT));
  });

  it('a load that fails says why and can try again', async () => {
    const a = api(
      {},
      {
        load: vi
          .fn<CodeSettingApi['load']>()
          .mockRejectedValueOnce(new Error('board-offline'))
          .mockResolvedValue({
            state: 'none',
            ts: DEFAULT,
            defaultTs: DEFAULT,
            types: '',
            canEdit: true,
            readOnlyReason: null,
            diagnostics: [],
            file: 'mattstack/teams/web/code/board.code.ready.ts',
          }),
      }
    );
    show(a);
    expect(
      await screen.findByText('Could not load this setting: board-offline')
    ).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await editor()).toHaveValue(DEFAULT);
  });

  it("Where it's set names the team's file", async () => {
    show(api(), 'where');
    expect(
      await screen.findByText('mattstack/teams/web/code/board.code.ready.ts')
    ).toBeVisible();
  });
});

describe('answerText', () => {
  it('reads a ready answer and its actions', () => {
    expect(answerText('board.code.ready', { ready: null, actions: [] })).toBe(
      'not ready'
    );
    expect(
      answerText('board.code.ready', {
        ready: 'posted',
        actions: [{ kind: 'label' }, { kind: 'slack' }],
      })
    ).toBe('Ready: posted; then label, slack');
    expect(
      answerText('board.code.ready', {
        ready: null,
        actions: [{ kind: 'slack' }],
      })
    ).toBe('not ready; then slack');
    expect(
      answerText('board.code.ready', { ready: 'posted', actions: [] })
    ).toBe('Ready: posted');
  });

  it("names each action's arguments, so a change to them shows", () => {
    expect(
      answerText('board.code.ready', {
        ready: 'x',
        actions: [
          { kind: 'label', names: ['A', 'B'] },
          { kind: 'reviewers', usernames: ['ann', 'bo'] },
          { kind: 'githubTeam', slug: 'web' },
          { kind: 'slack' },
        ],
      })
    ).toBe(
      'Ready: x; then label(A, B), reviewers(ann, bo), githubTeam(web), slack'
    );
  });

  it('shows a ready answer that is not a ReadyConfig as it came', () => {
    expect(answerText('board.code.ready', 'posted')).toBe('"posted"');
    expect(answerText('board.code.ready', { ready: 3, actions: [] })).toBe(
      '{"ready":3,"actions":[]}'
    );
  });

  it('reads turns', () => {
    expect(answerText('board.code.authorTurn', null)).toBe('not their turn');
    expect(answerText('board.code.authorTurn', 'threads')).toBe('threads');
  });
});
