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
    unpublished: null,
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
    save: vi.fn<CodeSettingApi['save']>(async () => ({
      kind: 'saved',
      pushError: null,
    })),
    reset: vi.fn<CodeSettingApi['reset']>(async () => ({ pushError: null })),
    ...more,
  } satisfies CodeSettingApi;
}

const loadOf = (ts: string): CodeLoad => ({
  state: 'ok',
  ts,
  defaultTs: DEFAULT,
  types: '',
  canEdit: true,
  readOnlyReason: null,
  diagnostics: [],
  file: 'mattstack/teams/web/code/board.code.ready.ts',
  unpublished: null,
});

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
    expect(screen.getByText('Saves to team (web)')).toBeVisible();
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
    expect(
      await screen.findByText(
        "1 of 17 open MRs on this Mac's board change, as you see them."
      )
    ).toBeVisible();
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
            unpublished: null,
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

  it("a slower load for the team before never replaces the new team's code", async () => {
    const pending = (ts: string) => {
      let resolve!: () => void;
      const done = new Promise<CodeLoad>(r => {
        resolve = () => r(loadOf(ts));
      });
      return { done, resolve };
    };
    const first = pending('// web\n');
    const second = pending('// mobile\n');
    const a = api({}, { load: vi.fn(() => first.done) });
    const b = api({}, { load: vi.fn(() => second.done) });
    const panel = (x: CodeSettingApi, team: string) => (
      <CodeSettingPanel
        settingKey="board.code.ready"
        signature={{ params: [], returns: 'string | null' }}
        api={x}
        team={team}
      />
    );
    const { rerender } = renderWithProviders(panel(a, 'web'));
    rerender(panel(b, 'mobile'));
    second.resolve();
    expect(await editor()).toHaveValue('// mobile\n');
    first.resolve();
    await new Promise(r => setTimeout(r, 0));
    expect(await editor()).toHaveValue('// mobile\n');
  });

  it("after the team changes, the old team's draft is gone until the new one loads", async () => {
    let resolveB!: (v: CodeLoad) => void;
    const a = api();
    const b = api(
      {},
      { load: vi.fn(() => new Promise<CodeLoad>(r => (resolveB = r))) }
    );
    const panel = (x: CodeSettingApi, team: string) => (
      <CodeSettingPanel
        settingKey="board.code.ready"
        signature={{ params: [], returns: 'string | null' }}
        api={x}
        team={team}
      />
    );
    const { rerender } = renderWithProviders(panel(a, 'web'));
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    rerender(panel(b, 'mobile'));
    expect(screen.queryByRole('textbox', { name: 'code' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    resolveB(loadOf('// mobile\n'));
    expect(await editor()).toHaveValue('// mobile\n');
  });

  it("a save that finishes after the team changes leaves the new team's code open", async () => {
    let finishSave!: () => void;
    const a = api(
      {},
      {
        save: vi.fn(
          () =>
            new Promise<{ kind: 'saved'; pushError: string | null }>(r => {
              finishSave = () => r({ kind: 'saved', pushError: null });
            })
        ),
      }
    );
    const b = api({}, { load: vi.fn(async () => loadOf('// mobile\n')) });
    const panel = (x: CodeSettingApi, team: string) => (
      <CodeSettingPanel
        settingKey="board.code.ready"
        signature={{ params: [], returns: 'string | null' }}
        api={x}
        team={team}
      />
    );
    const { rerender } = renderWithProviders(panel(a, 'web'));
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    rerender(panel(b, 'mobile'));
    expect(await editor()).toHaveValue('// mobile\n');
    finishSave();
    await new Promise(r => setTimeout(r, 0));
    expect(await editor()).toHaveValue('// mobile\n');
  });

  it("a refused save that comes back after the team changes leaves the new team's problems and tab alone", async () => {
    let refuse!: () => void;
    const a = api(
      {},
      {
        save: vi.fn(
          () =>
            new Promise<{
              kind: 'diagnostics';
              diagnostics: { line: number; column: number; message: string }[];
            }>(r => {
              refuse = () =>
                r({
                  kind: 'diagnostics',
                  diagnostics: [{ line: 1, column: 1, message: 'Old team.' }],
                });
            })
        ),
      }
    );
    const b = api({}, { load: vi.fn(async () => loadOf('// mobile\n')) });
    const panel = (x: CodeSettingApi, team: string) => (
      <CodeSettingPanel
        settingKey="board.code.ready"
        signature={{ params: [], returns: 'string | null' }}
        api={x}
        team={team}
      />
    );
    const { rerender } = renderWithProviders(panel(a, 'web'));
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    rerender(panel(b, 'mobile'));
    expect(await editor()).toHaveValue('// mobile\n');
    refuse();
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByText('Old team.')).toBeNull();
  });

  it("a reset that finishes after the team changes leaves the new team's code open", async () => {
    let finishReset!: () => void;
    const a = api(
      {},
      {
        reset: vi.fn(
          () =>
            new Promise<{ pushError: string | null }>(r => {
              finishReset = () => r({ pushError: null });
            })
        ),
      }
    );
    const b = api({}, { load: vi.fn(async () => loadOf('// mobile\n')) });
    const panel = (x: CodeSettingApi, team: string) => (
      <CodeSettingPanel
        settingKey="board.code.ready"
        signature={{ params: [], returns: 'string | null' }}
        api={x}
        team={team}
      />
    );
    const { rerender } = renderWithProviders(panel(a, 'web'));
    await editor();
    await userEvent.click(
      screen.getByRole('button', { name: /Reset to default/ })
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove team code' })
    );
    rerender(panel(b, 'mobile'));
    expect(await editor()).toHaveValue('// mobile\n');
    finishReset();
    await new Promise(r => setTimeout(r, 0));
    expect(await editor()).toHaveValue('// mobile\n');
  });

  it('holds the editor and the write buttons while a reset is pending', async () => {
    let finish!: (ok: boolean) => void;
    const a = api(
      {},
      {
        reset: vi.fn(
          () =>
            new Promise<{ pushError: string | null }>((res, rej) => {
              finish = ok =>
                ok ? res({ pushError: null }) : rej(new Error('push failed'));
            })
        ),
      }
    );
    show(a);
    fireEvent.change(await editor(), { target: { value: '// typed\n' } });
    await userEvent.click(
      screen.getByRole('button', { name: /Reset to default/ })
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove team code' })
    );
    expect(await editor()).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /Reset to default/ })
    ).toBeDisabled();
    finish(false);
    await waitFor(async () =>
      expect(await editor()).not.toHaveAttribute('readonly')
    );
    expect(await editor()).toHaveValue('// typed\n');
  });

  it('a first preview that fails can be run again', async () => {
    const preview = vi
      .fn<CodeSettingApi['preview']>()
      .mockRejectedValueOnce(new Error('board-offline'))
      .mockResolvedValue({ kind: 'changes', changed: [], unchanged: 4 });
    show(api({}, { preview }), 'preview');
    expect(
      await screen.findByText('Preview failed: board-offline')
    ).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Run again' }));
    expect(
      await screen.findByText(
        "Nothing changes on this Mac's board (4 open MRs, as you see them)."
      )
    ).toBeVisible();
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it("Where it's set says a key with no team code falls back to the old settings", async () => {
    show(api({ state: 'none', ts: DEFAULT }), 'where');
    expect(
      await screen.findByText(
        "Not set. Every teammate's board falls back to the old board settings."
      )
    ).toBeVisible();
  });

  it('a save whose push fails says it is saved here but not pushed', async () => {
    const a = api(
      {},
      {
        save: vi.fn<CodeSettingApi['save']>(async () => ({
          kind: 'saved',
          pushError: 'skipped: conflict',
        })),
      }
    );
    show(a);
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'Saved on this Mac, not pushed yet. Teammates get it after a push.'
      )
    ).toBeVisible();
  });

  it('a first save whose push fails is team code this Mac runs, so Reset removes it', async () => {
    const a = api(
      { state: 'none', ts: DEFAULT },
      {
        save: vi.fn<CodeSettingApi['save']>(async () => ({
          kind: 'saved',
          pushError: 'skipped: conflict',
        })),
      }
    );
    show(a);
    fireEvent.change(await editor(), { target: { value: `${DEFAULT}\n` } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('button', { name: 'Push again' });
    await userEvent.click(screen.getByRole('button', { name: /Reset/ }));
    expect(await screen.findByText("Remove the team's code?")).toBeVisible();
  });

  it('a save whose push failed can be pushed again from the same button', async () => {
    const a = api(
      {},
      {
        save: vi
          .fn<CodeSettingApi['save']>()
          .mockResolvedValueOnce({
            kind: 'saved',
            pushError: 'skipped: conflict',
          })
          .mockResolvedValueOnce({ kind: 'saved', pushError: null }),
      }
    );
    show(a);
    fireEvent.change(await editor(), { target: { value: DEFAULT } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const again = await screen.findByRole('button', { name: 'Push again' });
    expect(again).toBeEnabled();
    await userEvent.click(again);
    expect(a.save).toHaveBeenNthCalledWith(2, 'board.code.ready', DEFAULT);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    );
  });

  it('a removal whose push fails keeps Reset, so the removal can be pushed again', async () => {
    const a = api(
      {},
      {
        reset: vi.fn<CodeSettingApi['reset']>(async () => ({
          pushError: 'skipped: conflict',
        })),
      }
    );
    show(a);
    await editor();
    await userEvent.click(
      screen.getByRole('button', { name: /Reset to default/ })
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove team code' })
    );
    expect(
      await screen.findByText(
        'Removed on this Mac, not pushed yet. Teammates keep the code until a push.'
      )
    ).toBeVisible();
    expect(await editor()).toHaveValue(DEFAULT);
    expect(
      screen.getByRole('button', { name: /Reset to default/ })
    ).toBeEnabled();
  });

  it('an unpublished draft is marked, and Reset discards it on the server', async () => {
    const a = api({
      state: 'none',
      ts: SAVED,
      unpublished: { ts: SAVED },
    });
    show(a);
    expect(await editor()).toHaveValue(SAVED);
    expect(
      screen.getByText(
        'Saved on this Mac, not pushed yet. Teammates get it after a push.'
      )
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole('button', { name: /Reset to default/ })
    );
    await userEvent.click(
      await screen.findByRole('button', { name: 'Discard unpushed code' })
    );
    expect(a.reset).toHaveBeenCalledWith('board.code.ready');
    await waitFor(async () => expect(await editor()).toHaveValue(DEFAULT));
    expect(
      screen.queryByText(
        'Saved on this Mac, not pushed yet. Teammates get it after a push.'
      )
    ).toBeNull();
  });

  it("Reset's confirm says boards go back to the old settings", async () => {
    show(api());
    await editor();
    await userEvent.click(
      screen.getByRole('button', { name: /Reset to default/ })
    );
    expect(await screen.findByText("Remove the team's code?")).toBeVisible();
    expect(
      await screen.findByText(
        "This removes your team's code for this setting. Every teammate's board goes back to the team's old settings, or the built-in function when none are set."
      )
    ).toBeVisible();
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

  it('shows each action with its arguments, so an edit to them shows', () => {
    expect(
      answerText('board.code.ready', {
        ready: null,
        actions: [
          { kind: 'label', names: ['ready', 'review'] },
          { kind: 'reviewers', usernames: ['dev2'] },
          { kind: 'githubTeam', slug: 'web-core' },
        ],
      })
    ).toBe(
      'not ready; then label(ready, review), reviewers(dev2), githubTeam(web-core)'
    );
  });

  it('reads turns, one side, both sides or neither', () => {
    const turn = (author: string | null, reviewer: string | null) =>
      answerText('board.code.turn', { author, reviewer });
    expect(turn(null, null)).toBe("nobody's turn");
    expect(turn('threads', null)).toBe('author: threads');
    expect(turn(null, 'assigned')).toBe('reviewer: assigned');
    expect(turn('ciFailing', 'approvalReset')).toBe(
      'author: ciFailing; reviewer: approvalReset'
    );
    expect(answerText('board.code.turn', 'threads')).toBe('"threads"');
  });
});
