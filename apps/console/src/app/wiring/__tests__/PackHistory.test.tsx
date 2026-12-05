import '../../icons';

import { renderWithProviders } from '@mattstack/app-kit/test-utils';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const COMMITS = [
  {
    sha: 'c3'.padEnd(40, '3'),
    shortSha: 'c333333',
    subject: 'newest change',
    authoredAt: '2026-10-27T12:00:00Z',
  },
  {
    sha: 'c2'.padEnd(40, '2'),
    shortSha: 'c222222',
    subject: 'middle change',
    authoredAt: '2026-10-26T12:00:00Z',
  },
  {
    sha: 'c1'.padEnd(40, '1'),
    shortSha: 'c111111',
    subject: 'oldest change',
    authoredAt: '2026-10-25T12:00:00Z',
  },
];
const [NEWEST, MIDDLE, OLDEST] = COMMITS as [
  (typeof COMMITS)[number],
  (typeof COMMITS)[number],
  (typeof COMMITS)[number],
];

const DIFF = [
  'diff --git a/skills/ship/SKILL.md b/skills/ship/SKILL.md',
  '--- a/skills/ship/SKILL.md',
  '+++ b/skills/ship/SKILL.md',
  '@@ -1 +1 @@',
  '-old',
  '+new',
].join('\n');

const summary = vi.hoisted(() => ({
  current: null as { count: number; trial: string | null } | null,
}));
const diffCalls = vi.hoisted(() => [] as (string | null)[][]);
const historyCommits = vi.hoisted(() => ({
  current: null as unknown[] | null,
}));
const hiddenFiles = vi.hoisted(() => ({
  current: undefined as { path: string; status: string }[] | undefined,
}));
const changesRead = vi.hoisted(() => ({ pending: false }));
const waiting = vi.hoisted(() => ({
  current: undefined as
    | {
        skills: string[];
        commits: string[];
        outside: {
          ref: string;
          builtVersion: string;
          version: string;
          skills: string[];
        }[];
      }
    | undefined,
}));

vi.mock('../useWiring', () => ({
  useCompileWaiting: () => ({ data: waiting.current }),
  useCompileDiff: () => ({ data: undefined, isPending: false, isError: false }),
  usePendingChanges: () => ({ isPending: changesRead.pending }),
  useSkillsHistory: () => ({
    data: {
      commits: (historyCommits.current ?? COMMITS).map(commit => ({
        files: [],
        ...(commit as object),
      })),
      truncated: false,
    },
    isPending: false,
    isError: false,
    error: null,
  }),
  useSkillsDiff: (pack: string, from: string | null, to: string | null) => {
    diffCalls.push([pack, from, to]);
    return {
      data:
        from && to
          ? {
              diff: DIFF,
              truncated: false,
              ...(hiddenFiles.current
                ? { hiddenFiles: hiddenFiles.current }
                : {}),
            }
          : undefined,
      isPending: false,
      isError: false,
      error: null,
    };
  },
}));

vi.mock('../graph/UnsyncedBanner', () => ({
  useUnsyncedSummary: () => summary.current,
  UnsyncedActions: ({ pack }: { pack: string }) => (
    <div data-testid="unsynced-actions">{pack}</div>
  ),
}));

vi.mock('../DiffFileTree', () => ({
  default: ({ files }: { files: { path: string }[] }) => (
    <ul data-testid="file-tree">
      {files.map(file => (
        <li key={file.path}>{file.path}</li>
      ))}
    </ul>
  ),
}));

vi.mock('../PatchView', () => ({
  default: ({ path }: { path: string }) => (
    <div data-testid="patch-view">{path}</div>
  ),
}));

const { COMPILE, HistoryMain, HistorySidebar, WORKING } =
  await import('../PackHistory');

const at = (search: string) =>
  window.history.replaceState(null, '', `/packs${search}`);
const commitsInUrl = () =>
  new URLSearchParams(window.location.search).get('commits');
const row = (commit: (typeof COMMITS)[number]) =>
  screen.getByTestId(`commit-${commit.shortSha}`);

beforeEach(() => {
  summary.current = null;
  changesRead.pending = false;
  waiting.current = undefined;
  historyCommits.current = null;
  hiddenFiles.current = undefined;
  diffCalls.length = 0;
  at('?tab=history&pack=acme');
});

afterEach(() => {
  at('');
  window.localStorage.clear();
});

describe('the Changes sidebar: unsynced changes', () => {
  it('keeps a link to the unsynced changes while the changes are still being read', async () => {
    at(`?tab=history&commits=${WORKING}`);
    changesRead.pending = true;
    renderWithProviders(<HistorySidebar pack="acme" />);

    await screen.findByTestId('commit-list');
    expect(commitsInUrl()).toBe(WORKING);
  });

  it('opens on the unsynced changes, a row above the committed log', async () => {
    summary.current = { count: 2, trial: null };
    renderWithProviders(<HistorySidebar pack="acme" />);

    await waitFor(() => expect(commitsInUrl()).toBe(WORKING));
    const working = screen.getByTestId('commit-working');
    expect(working).toHaveTextContent('Unsynced changes');
    expect(working).toHaveTextContent('2 changes');
    expect(working).toHaveTextContent('not synced yet');
    expect(working).toHaveAttribute('data-selected', 'true');
    expect(working).toHaveAttribute('aria-pressed', 'true');

    expect(
      working.compareDocumentPosition(row(NEWEST)) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('says the changes are on the trial branch only', () => {
    summary.current = { count: 1, trial: 'block-packs' };
    renderWithProviders(<HistorySidebar pack="acme" />);

    const working = screen.getByTestId('commit-working');
    expect(working).toHaveTextContent('1 change');
    expect(working).toHaveTextContent('on block-packs only');
  });

  it('hides the unsynced row when the pack is clean, and opens on the newest commit', async () => {
    renderWithProviders(<HistorySidebar pack="acme" />);

    await waitFor(() => expect(commitsInUrl()).toBe(NEWEST.sha));
    expect(screen.getByTestId('commit-working')).not.toBeVisible();
  });

  it('selects the card from a commit, and leaves it for a commit alone, never a compare', async () => {
    summary.current = { count: 2, trial: null };
    at(`?tab=history&pack=acme&commits=${MIDDLE.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    await userEvent.click(screen.getByTestId('commit-working'));
    expect(commitsInUrl()).toBe(WORKING);

    const user = userEvent.setup();
    await user.keyboard('{Shift>}');
    await user.click(row(OLDEST));
    await user.keyboard('{/Shift}');
    expect(commitsInUrl()).toBe(OLDEST.sha);
    expect(screen.getByTestId('commit-working')).not.toHaveAttribute(
      'data-selected'
    );
  });

  it('moves on to the newest commit once a sync empties the working tree', async () => {
    summary.current = { count: 2, trial: null };
    const view = renderWithProviders(<HistorySidebar pack="acme" />);
    await waitFor(() => expect(commitsInUrl()).toBe(WORKING));

    summary.current = null;
    view.rerender(<HistorySidebar pack="acme" />);
    await waitFor(() => expect(commitsInUrl()).toBe(NEWEST.sha));
  });
});

describe('the Changes sidebar: waiting for compile', () => {
  it('names what a compile would pick up and marks the uncompiled commits', async () => {
    waiting.current = {
      skills: ['work', 'shepherdr'],
      commits: [NEWEST.sha],
      outside: [
        {
          ref: 'mattstack:model-tiering',
          builtVersion: '0.32.45',
          version: '0.32.47',
          skills: ['work'],
        },
      ],
    };
    at(`?tab=history&pack=acme&commits=${MIDDLE.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    const row = await screen.findByTestId('compile-waiting');
    expect(row).toHaveTextContent('Waiting for compile');
    expect(row).toHaveTextContent('work, shepherdr');
    expect(row).toHaveTextContent('mattstack:model-tiering 0.32.45 → 0.32.47');
    expect(row).toHaveTextContent('1 commit below');
    expect(screen.getByTestId('uncompiled-c333333')).toBeInTheDocument();
    expect(screen.queryByTestId('uncompiled-c222222')).toBeNull();

    await userEvent.click(row);
    expect(commitsInUrl()).toBe(COMPILE);
  });

  it('shortens a long list of skills', async () => {
    waiting.current = {
      skills: ['a', 'b', 'c', 'd', 'e'],
      commits: [],
      outside: [],
    };
    renderWithProviders(<HistorySidebar pack="acme" />);
    expect(await screen.findByTestId('compile-waiting')).toHaveTextContent(
      'a, b, c +2 more'
    );
  });
});

describe('the Changes sidebar: compare', () => {
  async function compare(first: typeof NEWEST, second: typeof NEWEST) {
    at(`?tab=history&pack=acme&commits=${first.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);
    const user = userEvent.setup();
    await user.keyboard('{Shift>}');
    await user.click(row(second));
    await user.keyboard('{/Shift}');
  }

  it('offers the shift-click hint until two commits are picked', () => {
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(screen.getByText('⇧-click to compare')).toBeInTheDocument();
    expect(screen.queryByTestId('clear-compare')).not.toBeInTheDocument();
  });

  it('labels the older pick From and the newer pick To, whichever was picked first', async () => {
    await compare(OLDEST, NEWEST);

    expect(commitsInUrl()).toBe(`${OLDEST.sha},${NEWEST.sha}`);
    expect(row(NEWEST)).toHaveTextContent(/To$/);
    expect(row(OLDEST)).toHaveTextContent(/From$/);
    expect(row(MIDDLE)).not.toHaveTextContent(/(To|From)$/);
  });

  it('puts Clear compare in place of the hint, and clears both picks', async () => {
    await compare(NEWEST, MIDDLE);

    expect(screen.queryByText('⇧-click to compare')).not.toBeInTheDocument();
    await userEvent.click(screen.getByTestId('clear-compare'));

    // With nothing picked the page opens on the newest commit again.
    await waitFor(() => expect(commitsInUrl()).toBe(NEWEST.sha));
    expect(screen.queryByTestId('clear-compare')).not.toBeInTheDocument();
    expect(screen.getByText('⇧-click to compare')).toBeInTheDocument();
    expect(row(MIDDLE)).toHaveAttribute('aria-pressed', 'false');
    expect(row(NEWEST)).not.toHaveTextContent(/(To|From)$/);
  });

  it('drops a pick clicked again', async () => {
    await compare(NEWEST, MIDDLE);

    await userEvent.click(row(NEWEST));
    expect(commitsInUrl()).toBe(MIDDLE.sha);
  });
});

describe('the Changes sidebar: version-only commits', () => {
  const stamp = (n: number) => ({
    sha: `f${n}`.padEnd(40, String(n)),
    shortSha: `f${n}`.padEnd(7, String(n)),
    subject: 'sync the compiled skills',
    authoredAt: `2026-10-2${n}T12:00:00Z`,
    versionOnly: true,
  });
  const real = (commit: (typeof COMMITS)[number]) => ({
    ...commit,
    versionOnly: false,
  });
  const [S1, S2, S3] = [stamp(4), stamp(3), stamp(2)];
  const snap = (n: number, subject: string) => ({
    sha: `e${n}`.padEnd(40, String(n)),
    shortSha: `e${n}`.padEnd(7, String(n)),
    subject,
    authoredAt: `2026-10-2${n}T12:00:00Z`,
    versionOnly: false,
  });

  beforeEach(() => {
    historyCommits.current = [real(NEWEST), S1, S2, S3, real(OLDEST)];
  });

  const visibleRows = () =>
    within(screen.getByTestId('commit-list'))
      .getAllByTestId(/^(commit|fold)-/)
      .map(row => row.dataset.testid)
      .filter(id => id !== 'commit-working');

  it("folds a run of the daemon's snapshots apart from version-only commits", () => {
    const [P1, P2] = [
      snap(6, 'snapshot: mattstack'),
      snap(5, 'snapshot (manual): mattstack'),
    ];
    historyCommits.current = [real(NEWEST), P1, P2, S1, S2, real(OLDEST)];
    at(`?tab=history&pack=acme&commits=${OLDEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(screen.getByTestId(`fold-${P1.shortSha}`)).toHaveTextContent(
      '2 snapshot commits'
    );
    expect(screen.getByTestId(`fold-${S1.shortSha}`)).toHaveTextContent(
      '2 version-only commits'
    );
  });

  it('keeps the from end of the diff as its own row, and folds only the rest of the run', async () => {
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(visibleRows()).toEqual([
      `commit-${NEWEST.shortSha}`,
      `commit-${S1.shortSha}`,
      `fold-${S2.shortSha}`,
      `commit-${OLDEST.shortSha}`,
    ]);
    const fold = screen.getByTestId(`fold-${S2.shortSha}`);
    expect(fold).toHaveTextContent('2 version-only commits');
    expect(fold).toHaveTextContent('Show');
    expect(fold).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(fold);
    expect(fold).toHaveTextContent('Hide');
    expect(visibleRows()).toEqual([
      `commit-${NEWEST.shortSha}`,
      `commit-${S1.shortSha}`,
      `fold-${S2.shortSha}`,
      `commit-${S2.shortSha}`,
      `commit-${S3.shortSha}`,
      `commit-${OLDEST.shortSha}`,
    ]);

    await userEvent.click(fold);
    expect(
      screen.queryByTestId(`commit-${S2.shortSha}`)
    ).not.toBeInTheDocument();
  });

  it('compares across a fold, which then folds the rest of its run and stays open', async () => {
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);
    const user = userEvent.setup();

    await user.click(screen.getByTestId(`fold-${S2.shortSha}`));
    await user.keyboard('{Shift>}');
    await user.click(screen.getByTestId(`commit-${S3.shortSha}`));
    await user.keyboard('{/Shift}');

    expect(commitsInUrl()).toBe(`${NEWEST.sha},${S3.sha}`);
    expect(screen.getByTestId(`commit-${S3.shortSha}`)).toHaveTextContent(
      /From$/
    );
    const fold = screen.getByTestId(`fold-${S1.shortSha}`);
    expect(fold).toHaveTextContent('2 version-only commits');
    expect(fold).toHaveTextContent('Hide');
    expect(visibleRows()).toEqual([
      `commit-${NEWEST.shortSha}`,
      `fold-${S1.shortSha}`,
      `commit-${S1.shortSha}`,
      `commit-${S2.shortSha}`,
      `commit-${S3.shortSha}`,
      `commit-${OLDEST.shortSha}`,
    ]);
  });

  it('opens on the newest real commit, with a version-only newest commit as its own row above the fold', async () => {
    historyCommits.current = [S1, S2, S3, real(MIDDLE), real(OLDEST)];
    renderWithProviders(<HistorySidebar pack="acme" />);

    await waitFor(() => expect(commitsInUrl()).toBe(MIDDLE.sha));
    expect(visibleRows()).toEqual([
      `commit-${S1.shortSha}`,
      `fold-${S2.shortSha}`,
      `commit-${MIDDLE.shortSha}`,
      `commit-${OLDEST.shortSha}`,
    ]);
    expect(screen.getByTestId(`commit-${S1.shortSha}`)).toHaveTextContent(
      'newest'
    );
    expect(screen.getByTestId(`fold-${S2.shortSha}`)).toHaveTextContent(
      '2 version-only commits'
    );
  });

  it("opens past the daemon's snapshots on the newest real commit", async () => {
    historyCommits.current = [
      snap(6, 'snapshot: mattstack'),
      snap(5, 'snapshot: mattstack'),
      real(MIDDLE),
      real(OLDEST),
    ];
    renderWithProviders(<HistorySidebar pack="acme" />);

    await waitFor(() => expect(commitsInUrl()).toBe(MIDDLE.sha));
  });

  it('does not fold a single commit left hidden', () => {
    historyCommits.current = [real(NEWEST), S1, S2, real(OLDEST)];
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(visibleRows()).toEqual([
      `commit-${NEWEST.shortSha}`,
      `commit-${S1.shortSha}`,
      `commit-${S2.shortSha}`,
      `commit-${OLDEST.shortSha}`,
    ]);
  });

  it('keeps a commit not compiled yet as its own row, splitting the run', () => {
    historyCommits.current = [
      real(NEWEST),
      real(MIDDLE),
      S1,
      S2,
      S3,
      real(OLDEST),
    ];
    waiting.current = { skills: ['work'], commits: [S2.sha], outside: [] };
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(screen.getByTestId(`uncompiled-${S2.shortSha}`)).toBeInTheDocument();
    expect(screen.queryByText(/version-only commits/)).not.toBeInTheDocument();
  });

  it('leaves a lone version-only commit as its own row', () => {
    historyCommits.current = [real(NEWEST), S1, real(OLDEST)];
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(screen.getByTestId(`commit-${S1.shortSha}`)).toBeInTheDocument();
    expect(screen.queryByText(/version-only commits/)).not.toBeInTheDocument();
  });
});

describe('the Changes diff', () => {
  it('heads the unsynced changes by name, with their actions, diffed from HEAD', async () => {
    summary.current = { count: 1, trial: null };
    at(`?tab=history&pack=acme&commits=${WORKING}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    const diff = screen.getByTestId('commit-diff');
    expect(diff).toHaveTextContent('Unsynced changes');
    expect(diff).not.toHaveTextContent('→');
    expect(within(diff).getByTestId('unsynced-actions')).toHaveTextContent(
      'acme'
    );
    expect(diffCalls).toContainEqual(['acme', 'HEAD', WORKING]);
    expect(await screen.findByTestId('patch-view')).toHaveTextContent(
      'skills/ship/SKILL.md'
    );
  });

  it('heads a commit by its range, with no actions', () => {
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    const diff = screen.getByTestId('commit-diff');
    expect(diff).toHaveTextContent(`${MIDDLE.shortSha} → ${NEWEST.shortSha}`);
    expect(screen.queryByTestId('unsynced-actions')).not.toBeInTheDocument();
  });

  it('runs a compare from the older pick to the newer', () => {
    at(`?tab=history&pack=acme&commits=${NEWEST.sha},${OLDEST.sha}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    expect(screen.getByTestId('commit-diff')).toHaveTextContent(
      `${OLDEST.shortSha} → ${NEWEST.shortSha}`
    );
  });

  it('says there is nothing before the oldest commit', () => {
    at(`?tab=history&pack=acme&commits=${OLDEST.sha}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    expect(screen.getByTestId('compare-hint')).toHaveTextContent(
      'nothing before it to compare'
    );
  });

  it('sizes the file list from its resizer', () => {
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    const resizer = screen.getByRole('separator', {
      name: 'Resize the file list',
    });
    act(() => {
      resizer.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
    });
    expect(resizer).toHaveAttribute('aria-valuenow', '384');
    expect(screen.getByTestId('pack-history').style.gridTemplateColumns).toBe(
      '384px minmax(0, 1fr)'
    );
  });
});

describe('the Changes tab: org changes', () => {
  it('tags a commit that touched the org folder', () => {
    historyCommits.current = [
      {
        ...NEWEST,
        files: ['base:acme-base/attachments/review-common/SKILL.md'],
      },
      { ...MIDDLE, files: ['skills/ship/SKILL.md'] },
      OLDEST,
    ];
    renderWithProviders(<HistorySidebar pack="acme" />);

    expect(screen.getByTestId(`org-${NEWEST.shortSha}`)).toHaveTextContent(
      'org'
    );
    expect(
      screen.queryByTestId(`org-${MIDDLE.shortSha}`)
    ).not.toBeInTheDocument();
  });

  it('lists a changed org secret by name and never its content', () => {
    hiddenFiles.current = [{ path: 'org:secrets/rt.json', status: 'modified' }];
    at(
      `?tab=history&pack=acme&commits=${NEWEST.sha}&file=${encodeURIComponent('org:secrets/rt.json')}`
    );
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    expect(screen.getByTestId('file-tree')).toHaveTextContent(
      'org:secrets/rt.json'
    );
    expect(screen.getByTestId('commit-diff')).toHaveTextContent(
      'Content hidden: org secrets never show here.'
    );
    expect(screen.queryByTestId('patch-view')).not.toBeInTheDocument();
  });

  it('says the daemon pushes org changes when the unsynced changes hold some', () => {
    summary.current = { count: 1, trial: null };
    hiddenFiles.current = [{ path: 'org:secrets/rt.json', status: 'modified' }];
    at(`?tab=history&pack=acme&commits=${WORKING}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    expect(screen.getByTestId('diff-note')).toHaveTextContent(
      'Org changes are pushed by the daemon, not by Publish.'
    );
  });

  it('leaves the note off unsynced changes with no org files', () => {
    summary.current = { count: 1, trial: null };
    at(`?tab=history&pack=acme&commits=${WORKING}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    expect(screen.queryByTestId('diff-note')).not.toBeInTheDocument();
  });

  it('leaves the note off a commit that holds org files', () => {
    hiddenFiles.current = [{ path: 'org:secrets/rt.json', status: 'modified' }];
    at(`?tab=history&pack=acme&commits=${NEWEST.sha}`);
    renderWithProviders(<HistoryMain pack="acme" height="600px" />);

    expect(screen.queryByTestId('diff-note')).not.toBeInTheDocument();
  });
});
