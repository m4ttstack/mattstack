/** DOM-level test for the board's toolbar, Also show line, turn summary and
    empty-queue copy: a real happy-dom document and a real Board render. The
    Show picks persist across tabs, including Needs me, so an empty view they
    caused has to say so rather than read as "this queue has no work". */

import { GlobalRegistrator } from '@happy-dom/global-registrator';
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from 'bun:test';

// The settings modal frames console; a test must never fetch it.
GlobalRegistrator.register({
  url: 'http://localhost/',
  settings: { disableIframePageLoading: true },
});

// Frozen for the whole suite (via setSystemTime in beforeAll below) so every
// fixture built from Date.now() -- module-level BOARD_DATA included, since
// it evaluates before any hook runs -- lands at the same instant the board's
// own freshness math reads at render time.
const NOW = Date.now();

class FakeEventSource {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  close(): void {}
  addEventListener(): void {}
}
(globalThis as unknown as { EventSource: unknown }).EventSource =
  FakeEventSource;
(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const BOARD_DATA = {
  title: 'MRs ready for review',
  defaultMember: 'robin-example',
  members: [{ username: 'robin-example', name: 'Robin Example', count: 0 }],
  allMembers: [
    {
      username: 'robin-example',
      name: 'Robin Example',
      hidden: false,
      count: 0,
    },
  ],
  mrs: [],
  fetchedAt: 1755600000000,
  fetchError: null,
  local: true,
  slackEnabled: true,
  readyCanMatch: true,
  slackTemplates: {
    single: '{title}: {url}',
    multiHeader: '{count} ready',
    multiItem: '- {title}',
  },
  // Always "now": a fixed past timestamp drifts stale over time, which
  // fires the freshness banner and, in turn, suppresses the empty-queue
  // check mark these tests assert on.
  dataSyncedAt: NOW,
  scopeUncovered: [],
  scopeUncoveredSections: [],
  scopeKnownSections: null,
  scopeWindowDays: null,
  staleAfterDays: 90,
  canInvite: false,
  peering: null,
  tabs: [{ id: 'team', label: 'Team', source: { kind: 'authors' } }],
};

let React: typeof import('react');
let createRoot: typeof import('react-dom/client').createRoot;
let Board: typeof import('../Board.tsx').Board;

const realFetch = globalThis.fetch;
let servedData: Record<string, unknown> = BOARD_DATA;
let posts: string[] = [];
let dataLoads = 0;

function needsMeMr(iid: number) {
  return {
    iid,
    title: `mr ${iid}`,
    webUrl: `https://gitlab.example.com/g/p/-/merge_requests/${iid}`,
    author: { username: 'robin-example', name: 'Robin Example' },
    sourceBranch: `b${iid}`,
    targetBranch: 'main',
    updatedAt: '2026-08-19T00:00:00Z',
    createdAt: '2026-08-19T00:00:00Z',
    reviews: { given: 0, required: 0, isApproved: false, reviewers: [] },
    blockers: { any: true, hasConflicts: true },
    mergeButton: { visible: false, disabled: false, loading: false },
    autoMergeButton: { visible: false, isActive: false },
    reviewerComments: 0,
    unresolvedThreads: 0,
    isDraft: false,
    pipelineState: 'none',
    repositoryId: `gitlab:${iid}`,
    rtRepo: null,
    codeownerSections: [],
    gates: [],
    slack: { posted: false },
    // As the server's built-in functions answer for this row: conflicts are
    // the author's move, and nothing is posted, so it is not ready.
    code: {
      ready: null as string | null,
      plan: [],
      authorTurn: 'conflicts',
      reviewerTurn: null,
    },
  };
}

/** The row once it is posted to the team channel, which the built-in ready check counts. */
function posted(row: ReturnType<typeof needsMeMr>) {
  return {
    ...row,
    slack: { posted: true, reactions: [] },
    code: { ...row.code, ready: 'posted in Slack' },
  };
}

beforeAll(async () => {
  setSystemTime(NOW);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    // The flock menu warm-up posts in the background for every own MR; these tests count posts a person's click sends.
    if (init?.method === 'POST' && url !== '/flock/menu') posts.push(url);
    if (url.startsWith('/data.json')) {
      dataLoads += 1;
      return new Response(JSON.stringify(servedData), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  React = await import('react');
  ({ createRoot } = await import('react-dom/client'));
  ({ Board } = await import('../Board.tsx'));
});

beforeEach(() => {
  servedData = BOARD_DATA;
  posts = [];
  dataLoads = 0;
  localStorage.clear();
  history.replaceState(null, '', '/');
});

afterAll(async () => {
  setSystemTime();
  globalThis.fetch = realFetch;
  delete (globalThis as unknown as { EventSource?: unknown }).EventSource;
  await GlobalRegistrator.unregister();
});

async function renderBoard(container: HTMLElement) {
  const root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Board));
  });
  await React.act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  return root;
}

async function openNeedsMe(container: HTMLElement) {
  const tab = [...container.querySelectorAll('[role="tab"]')].find(el =>
    el.textContent?.includes('Needs me')
  ) as HTMLElement | undefined;
  if (!tab) throw new Error('Needs me tab not found');
  await React.act(async () => {
    tab.click();
  });
}

function emptyCopy(container: HTMLElement): string {
  return container.querySelector('.tui-empty')?.textContent?.trim() ?? '';
}

function withRows(mrs: unknown[]) {
  return {
    ...BOARD_DATA,
    members: [
      { username: 'robin-example', name: 'Robin Example', count: mrs.length },
    ],
    allMembers: [
      {
        username: 'robin-example',
        name: 'Robin Example',
        hidden: false,
        count: mrs.length,
      },
    ],
    mrs,
  };
}

function chips(container: HTMLElement): HTMLLabelElement[] {
  return [...container.querySelectorAll<HTMLLabelElement>('.tui-show-chip')];
}

/** Each Show chip as "label count", for the unchecked ones only. */
function unchecked(container: HTMLElement): string[] {
  return chips(container)
    .filter(c => !c.querySelector('input')!.checked)
    .map(c => {
      const count = c.querySelector('.tui-show-chip-count')!.textContent;
      return `${c.textContent!.slice(0, -count!.length).trim()} ${count}`;
    });
}

function chip(container: HTMLElement, label: string): HTMLInputElement {
  const c = chips(container).find(c => c.textContent?.startsWith(label));
  if (!c) throw new Error(`no ${label} chip`);
  return c.querySelector('input')!;
}

async function mount(fn: (container: HTMLElement) => Promise<void>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = await renderBoard(container);
  try {
    await fn(container);
  } finally {
    await React.act(async () => root.unmount());
    container.remove();
  }
}

test('an empty Needs me queue with everything shown says nothing is waiting', async () => {
  await mount(async container => {
    await openNeedsMe(container);
    expect(emptyCopy(container)).toBe('nothing waiting on review ✓');
  });
});

test('an empty queue the picks did not empty keeps the nothing-waiting copy', async () => {
  history.replaceState(null, '', '?slack=posted');
  await mount(async container => {
    await openNeedsMe(container);
    expect(emptyCopy(container)).toBe('nothing waiting on review ✓');
    expect(unchecked(container)).toEqual(['Not ready 0']);
  });
});

test('a red freshness banner suppresses the empty-queue check mark', async () => {
  servedData = {
    ...BOARD_DATA,
    dataSyncedAt: 0,
    mrs: [],
    syncError: {
      since: NOW - 100 * 60_000,
      lastAt: NOW - 60_000,
      kind: 'timeout',
      message: 'GraphQL errors: Timeout on MergeRequest.id',
      projects: 1,
    },
  };
  await mount(async container => {
    const el = container.querySelector<HTMLElement>(
      '.tui-banner[role="status"]'
    );
    expect(el?.dataset.intent).toBe('bad');
    expect(container.querySelector('.tui-empty')).toBeNull();
  });
});

test('a queue the Show picks emptied says so and offers the rows back', async () => {
  servedData = withRows([needsMeMr(1), needsMeMr(2)]);
  history.replaceState(null, '', '?slack=posted');
  await mount(async container => {
    await openNeedsMe(container);
    expect(emptyCopy(container)).toBe('nothing to show with these picks');
    expect(unchecked(container)).toEqual(['Not ready 2']);
  });
});

test('unchecked drafts show as an unchecked chip, with no hidden-items note or footer', async () => {
  servedData = withRows([
    needsMeMr(1),
    { ...needsMeMr(2), isDraft: true },
    { ...needsMeMr(3), isDraft: true },
  ]);
  history.replaceState(null, '', '?drafts=hide');
  await mount(async container => {
    expect(container.querySelector('.tui-empty')).toBeNull();
    expect(unchecked(container)).toEqual(['My drafts 2']);
    expect(container.querySelector('.tui-hidden-note')).toBeNull();
    expect(container.querySelector('footer')).toBeNull();
    expect(rowCount(container)).toBe(1);
  });
});

test('checking an unchecked chip brings its rows back', async () => {
  servedData = withRows([
    posted(needsMeMr(1)),
    needsMeMr(2),
    posted({ ...needsMeMr(3), isDraft: true }),
  ]);
  history.replaceState(null, '', '?slack=posted&drafts=hide');
  await mount(async container => {
    expect(unchecked(container)).toEqual(['Not ready 1', 'My drafts 1']);
    expect(rowCount(container)).toBe(1);
    await React.act(async () => chip(container, 'My drafts').click());
    expect(unchecked(container)).toEqual(['Not ready 1']);
    expect(rowCount(container)).toBe(2);
  });
});

test('the turn summary replaces the subtitle and links need you to Needs me', async () => {
  history.replaceState(null, '', '/?off=');
  servedData = withRows([needsMeMr(1)]);
  await mount(async container => {
    const line = container.querySelector('.tui-turn-summary');
    expect(line?.textContent?.replace(/\s+/g, ' ')).toContain('1 need you');
    expect(container.textContent).not.toContain('awaiting review');
    expect(line?.querySelector('.tui-turn-synced')?.textContent).toMatch(
      /^synced \d{1,2}:\d{2}$/
    );
    expect(line?.textContent).not.toContain('·');
    const link = [...(line?.querySelectorAll('button') ?? [])].find(
      b => b.textContent === 'need you'
    )!;
    await React.act(async () => link.click());
    expect(
      container.querySelector('[role="tab"][aria-selected="true"]')?.textContent
    ).toContain('Needs me');
  });
});

test('the turn summary counts only what the Show picks leave on the board', async () => {
  servedData = withRows([needsMeMr(1)]);
  await mount(async container => {
    expect(container.querySelector('.tui-turn-summary')?.textContent).toContain(
      'nothing open'
    );
  });
});

test('a fresh board ticks only Ready', async () => {
  servedData = withRows([{ ...needsMeMr(1), slackChannel: 'team-reviews' }]);
  await mount(async container => {
    const ticked = chips(container).filter(
      c => c.querySelector('input')!.checked
    );
    expect(ticked.map(c => c.textContent)).toEqual([
      expect.stringContaining('Ready'),
    ]);
  });
});

test('with everything on, taking Not Posted off re-checks Slack', async () => {
  history.replaceState(null, '', '/?off=');
  servedData = withRows([
    { ...needsMeMr(1), slackChannel: 'team-reviews' },
    { ...needsMeMr(2), slackChannel: 'team-reviews' },
  ]);
  await mount(async container => {
    expect(chips(container)[0]!.textContent).toContain('Ready');
    expect(unchecked(container)).toEqual([]);
    await React.act(async () => chip(container, 'Not ready').click());
    await React.act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(chip(container, 'Not ready').checked).toBe(false);
    expect(posts).toEqual(['/slack/refresh']);
    await React.act(async () => chip(container, 'Not ready').click());
    expect(chip(container, 'Not ready').checked).toBe(true);
    expect(posts).toEqual(['/slack/refresh']);
  });
});

test('on a board without Slack, taking Not ready off re-checks nothing', async () => {
  history.replaceState(null, '', '/?off=');
  servedData = {
    ...withRows([
      {
        ...needsMeMr(1),
        labels: ['ready-for-review'],
        code: { ...needsMeMr(1).code, ready: 'ready-for-review label' },
      },
      { ...needsMeMr(2), labels: [] },
    ]),
    slackEnabled: false,
    readyCanMatch: true,
  };
  await mount(async container => {
    await React.act(async () => chip(container, 'Not ready').click());
    await React.act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(chip(container, 'Not ready').checked).toBe(false);
    expect(posts).toEqual([]);
  });
});

test("the Ready chips' tips name the team's ready check", async () => {
  servedData = withRows([needsMeMr(1)]);
  await mount(async container => {
    expect(chips(container)[0]!.textContent).toContain('Ready');
    expect(chips(container)[0]!.getAttribute('aria-description')).toBe(
      "Rows your team's ready check marks ready."
    );
    expect(chips(container)[1]!.getAttribute('aria-description')).toBe(
      "Rows your team's ready check does not mark ready yet."
    );
  });
});

test('the toolbar drops the copy-summary button and the old filter chips', async () => {
  servedData = withRows([needsMeMr(1)]);
  await mount(async container => {
    const header = container.querySelector('.tui-controls-header')!;
    expect(header.querySelector('[title="copy summary for Slack"]')).toBeNull();
    expect(header.querySelector('.tui-slack-filter')).toBeNull();
    expect(
      [...header.querySelectorAll('.tui-menu-button-label')].map(
        l => l.textContent
      )
    ).toEqual(['Group', 'Sort']);
  });
});

function rowCount(container: HTMLElement): number {
  return container.querySelectorAll('[data-mr-iid]').length;
}

test('a new client meeting an older server (no readyCanMatch, rows without code) shows every row and no ready chips', async () => {
  const { code: _code, ...plain } = needsMeMr(1);
  const { code: _code2, ...plain2 } = needsMeMr(2);
  const { readyCanMatch: _flag, ...older } = withRows([plain, plain2]);
  servedData = older;
  await mount(async container => {
    expect(rowCount(container)).toBe(2);
    const labels = chips(container).map(c => c.textContent ?? '');
    expect(labels.some(l => l.startsWith('Ready'))).toBe(false);
    expect(labels.some(l => l.startsWith('Not ready'))).toBe(false);
  });
});

test('an unverified seat needs nothing: Needs me follows the verified seat, as the server does', async () => {
  history.replaceState(null, '', '/?off=');
  servedData = { ...withRows([needsMeMr(1)]), seatUnverified: true };
  await mount(async container => {
    const line = container.querySelector('.tui-turn-summary');
    expect(line).not.toBeNull();
    expect(line!.textContent).not.toContain('need you');
  });
});

test('a Slack-less board with no team code shows every row by default and no ready chips', async () => {
  servedData = {
    ...withRows([needsMeMr(1), needsMeMr(2)]),
    slackEnabled: false,
    readyCanMatch: false,
  };
  localStorage.setItem(
    'mrs-view-state',
    JSON.stringify({ off: ['notPosted'] })
  );
  await mount(async container => {
    expect(rowCount(container)).toBe(2);
    const labels = chips(container).map(c => c.textContent ?? '');
    expect(labels.some(l => l.startsWith('Ready'))).toBe(false);
    expect(labels.some(l => l.startsWith('Not ready'))).toBe(false);
  });
});

test('with team code answering ready, a Slack-less board shows the chips and the pick applies', async () => {
  servedData = {
    ...withRows([
      { ...needsMeMr(1), code: { ...needsMeMr(1).code, ready: 'labelled' } },
      needsMeMr(2),
    ]),
    slackEnabled: false,
    readyCanMatch: true,
  };
  localStorage.setItem(
    'mrs-view-state',
    JSON.stringify({ off: ['notPosted'] })
  );
  await mount(async container => {
    expect(rowCount(container)).toBe(1);
    const labels = chips(container).map(c => c.textContent ?? '');
    expect(labels.some(l => l.startsWith('Ready'))).toBe(true);
    expect(labels.some(l => l.startsWith('Not ready'))).toBe(true);
  });
});

test('Needs me keeps its rows under a stored Waiting on author pick and offers no such item', async () => {
  servedData = withRows([needsMeMr(1), needsMeMr(2)]);
  localStorage.setItem(
    'mrs-view-state',
    JSON.stringify({ off: ['authorTurn'] })
  );
  await mount(async container => {
    await openNeedsMe(container);
    expect(rowCount(container)).toBe(2);
    const labels = chips(container).map(c => c.textContent ?? '');
    expect(labels.some(l => l.startsWith('Not ready'))).toBe(true);
    expect(labels.some(l => l.startsWith('Waiting on author'))).toBe(false);
  });
});

test('Settings opens console at the top of the board group, and a save there reloads the board', async () => {
  servedData = withRows([needsMeMr(1)]);
  await mount(async container => {
    await React.act(async () =>
      container
        .querySelector<HTMLButtonElement>('.tui-show-chips-settings')!
        .click()
    );
    const frame = document.querySelector<HTMLIFrameElement>(
      'iframe.tui-console-settings-frame'
    )!;
    const src = new URL(frame.src);
    expect(src.pathname).toBe('/embed/settings/board');
    expect(src.searchParams.get('explain')).toBeNull();

    const before = dataLoads;
    await React.act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            source: 'mattstack-settings-embed',
            type: 'saved',
            key: 'board.staleAfterDays',
            group: 'board',
          },
          source: frame.contentWindow,
        })
      );
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    expect(posts).toContain('/api/config/reload');
    expect(dataLoads).toBe(before + 1);
  });
});

test('the roster counts only the rows the Show picks leave on the board', async () => {
  servedData = withRows([posted(needsMeMr(1)), needsMeMr(2), needsMeMr(3)]);
  history.replaceState(null, '', '/?off=');
  const counts = (container: HTMLElement) =>
    [...container.querySelectorAll('.tui-sidebar .tui-side-count')].map(
      c => c.textContent
    );
  await mount(async container => {
    expect(counts(container)).toEqual(['3', '3']);
    await React.act(async () => chip(container, 'Not ready').click());
    await React.act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    // The board opens on your own entry, whose picks All does not share.
    expect(counts(container)).toEqual(['3', '1']);
    expect(rowCount(container)).toBe(1);
  });
});

test('your own entry and All each remember their own Show picks', async () => {
  servedData = withRows([posted(needsMeMr(1)), needsMeMr(2), needsMeMr(3)]);
  history.replaceState(null, '', '/?off=');
  const pick = (container: HTMLElement, name: string) =>
    [...container.querySelectorAll<HTMLElement>('.tui-sidebar button')]
      .find(b => b.textContent?.includes(name))!
      .click();
  const settle = () =>
    React.act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  await mount(async container => {
    await React.act(async () => chip(container, 'Not ready').click());
    await settle();
    expect(rowCount(container)).toBe(1);
    await React.act(async () => pick(container, 'All'));
    await settle();
    expect(rowCount(container)).toBe(3);
    await React.act(async () => pick(container, 'Robin'));
    await settle();
    expect(rowCount(container)).toBe(1);
  });
});
