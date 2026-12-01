import { GlobalRegistrator } from '@happy-dom/global-registrator';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from 'bun:test';

GlobalRegistrator.register({ url: 'http://localhost/' });
(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let React: typeof import('react');
let createRoot: typeof import('react-dom/client').createRoot;
let RowView: typeof import('../RowView.tsx').RowView;
type RowContext = import('../../types.ts').RowContext;
type BoardMRWithReview = import('../../types.ts').BoardMRWithReview;

beforeAll(async () => {
  React = await import('react');
  ({ createRoot } = await import('react-dom/client'));
  ({ RowView } = await import('../RowView.tsx'));
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const NOW = Date.parse('2026-09-12T12:00:00Z');
const URL = 'https://gitlab.example.com/acme/webapp/-/merge_requests/1418';

function mr(over: Partial<BoardMRWithReview> = {}): BoardMRWithReview {
  return {
    iid: 1418,
    title: 'ACME-2214 Port the v2 quiet-mode flows',
    webUrl: URL,
    sourceBranch: 'feature/acme-2214',
    targetBranch: 'main',
    author: { username: 'pat', name: 'Pat' },
    reviews: {
      isApproved: false,
      required: 1,
      given: 0,
      remaining: 1,
      reviewers: [],
    },
    reviewerComments: 0,
    diff: { additions: 1455, deletions: 13, filesChanged: 4 },
    updatedAt: new Date(NOW - 32 * 3600_000).toISOString(),
    threadSummary: { awaiting: 1, replied: 0, resolved: 0 },
    generalComments: 0,
    blockers: { any: false },
    mergeButton: { visible: false, disabled: false, loading: false },
    rebaseButton: { visible: false, loading: false },
    autoMergeButton: { visible: false, isActive: false },
    behindTarget: null,
    isDraft: false,
    codeownerSections: [],
    gates: [],
    ...over,
  } as unknown as BoardMRWithReview;
}

function ctx(over: Partial<RowContext> = {}): RowContext {
  const noop = () => {};
  return {
    local: true,
    self: 'me',
    slackTemplates: { single: '{title}', multiHeader: '', multiItem: '' },
    slackEnabled: true,
    onContext: noop,
    onOpenReview: noop,
    onOpenRespond: noop,
    onOpenDraft: noop,
    onOpenComments: noop,
    draftResolved: new Map(),
    onResumeRespond: noop,
    onResumeReview: noop,
    onRedo: noop,
    onFocusPane: noop,
    onOpenGate: noop,
    selected: new Set(),
    onToggleSelect: noop,
    onClearOrphan: noop,
    onDismissLane: noop,
    noteEditing: null,
    onEditNote: noop,
    onSaveNote: noop,
    onLaunch: noop,
    onReReview: noop,
    onRespond: noop,
    onDoctor: noop,
    ...over,
  } as RowContext;
}

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  container.remove();
});

async function render(
  rows: BoardMRWithReview[],
  c = ctx(),
  showAuthor = false
) {
  await React.act(async () => {
    root.render(
      <RowView mrs={rows} now={NOW} showAuthor={showAuthor} ctx={c} />
    );
  });
}

test('a quiet row: four lines, no bar, no separator glyphs, the standing state on the status line', async () => {
  await render([mr()]);
  const row = container.querySelector('.tui-row')!;
  expect(row.querySelector('.tui-row-bar')).toBeNull();
  expect(row.getAttribute('data-tone')).toBeNull();
  expect(row.querySelector('.tui-mr-iid')!.textContent).toBe('!1418');
  const ticket = row.querySelector('.tui-row-2 a.tui-ticket-tag')!;
  expect(ticket.textContent).toBe('ACME-2214');
  expect(ticket.getAttribute('href')).toContain('ACME-2214');
  expect(row.querySelector('.tui-branch')).toBeNull();
  expect(row.querySelector('.tui-title')!.textContent).toBe(
    'Port the v2 quiet-mode flows'
  );
  expect(row.querySelector('.tui-diff')!.textContent).toBe('+1455 −13');
  expect(row.querySelector('.tui-threads')!.textContent).toBe('1 thread');
  expect(row.querySelector('.tui-age')!.textContent).toBe('32h');
  expect(row.querySelector('.tui-status')!.getAttribute('data-tone')).toBe(
    'quiet'
  );
  expect(row.querySelector('.tui-status-word')!.textContent).toBe(
    'waiting on the author'
  );
  expect(row.textContent).not.toContain('·');
  expect(row.textContent).not.toContain('|');
  expect(row.querySelector('.tui-row-sep')).toBeNull();
});

test('an interrupted review paints the warn bar and tone on the row', async () => {
  await render([
    mr({
      review: { status: 'reviewing', sessionId: 'sess-1' },
      orphan: {
        agentId: 'ag-1',
        repo: null,
        subject: 'agent:ag-1',
        surface: 'herdr',
        sessionId: 'sess-1',
        paneRef: null,
        state: 'gone',
        since: NOW - 60_000,
        openGateIds: [],
      },
    }),
  ]);
  const row = container.querySelector('.tui-row')!;
  expect(row.getAttribute('data-tone')).toBe('warn');
  expect(row.querySelector('.tui-row-bar')!.getAttribute('data-tone')).toBe(
    'warn'
  );
  expect(row.querySelector('.tui-status-word')!.textContent).toBe(
    'review interrupted'
  );
  expect(row.querySelector('button[data-verb="redo"]')).not.toBeNull();
  expect(row.querySelector('button[data-verb="clear"]')).not.toBeNull();
});

test('the slack ladder: logo only once posted, stage mark for the furthest reaction', async () => {
  await render([
    mr({ slack: { status: 'found', reactions: [], posted: false } }),
  ]);
  expect(
    container.querySelector('.tui-row-marks [data-slack-logo]')
  ).toBeNull();
  await render([
    mr({
      slack: {
        status: 'found',
        reactions: ['eyes', 'white_check_mark'],
        posted: true,
      },
    }),
  ]);
  const marks = container.querySelector('.tui-row-marks')!;
  const stage = marks.querySelector('[data-slack-stage]')!;
  expect(stage.getAttribute('data-slack-stage')).toBe('approved');
  expect(stage.textContent).toBe('✅');
  expect(stage.querySelector('svg')).toBeNull();
  expect(marks.querySelector('[data-slack-logo]')).not.toBeNull();
});

test('thread newness: the first sighting records a baseline, growth lights the link, opening the drawer clears it', async () => {
  await render([
    mr({ threadSummary: { awaiting: 3, replied: 0, resolved: 0 } }),
  ]);
  expect(
    container.querySelector('.tui-threads')!.getAttribute('data-new')
  ).toBeNull();
  expect(localStorage.getItem(`board.threads.seen:${URL}`)).toBe('3');

  const opened: number[] = [];
  const c = ctx({ onOpenComments: m => opened.push(m.iid) });
  await render(
    [mr({ threadSummary: { awaiting: 5, replied: 0, resolved: 0 } })],
    c
  );
  const link = container.querySelector<HTMLButtonElement>('.tui-threads')!;
  expect(link.getAttribute('data-new')).toBe('true');
  expect(link.getAttribute('title')).toBe('2 new since you last looked');

  await React.act(async () => link.click());
  expect(localStorage.getItem(`board.threads.seen:${URL}`)).toBe('5');
  expect(opened).toEqual([1418]);
  expect(container.querySelector('[data-part="sidedrawer"]')).toBeNull();
  // Settles on the click itself, before any board render carries the new
  // baseline back into `fresh`.
  const settled = container.querySelector<HTMLButtonElement>('.tui-threads')!;
  expect(settled.getAttribute('data-new')).toBeNull();
  expect(settled.getAttribute('title')).toBe('open the comments drawer');

  await render([
    mr({ threadSummary: { awaiting: 7, replied: 0, resolved: 0 } }),
  ]);
  expect(
    container.querySelector('.tui-threads')!.getAttribute('data-new')
  ).toBe('true');
});

test('a thread count that shrinks lowers the baseline instead of holding the old one', async () => {
  await render([
    mr({ threadSummary: { awaiting: 5, replied: 0, resolved: 0 } }),
  ]);
  await render([
    mr({ threadSummary: { awaiting: 3, replied: 0, resolved: 0 } }),
  ]);
  expect(
    container.querySelector('.tui-threads')!.getAttribute('data-new')
  ).toBeNull();
  expect(localStorage.getItem(`board.threads.seen:${URL}`)).toBe('3');
  await render([
    mr({ threadSummary: { awaiting: 4, replied: 0, resolved: 0 } }),
  ]);
  expect(
    container.querySelector('.tui-threads')!.getAttribute('data-new')
  ).toBe('true');
});

test('flags are icon-and-word tokens on the header line, keyed by data-flag; the title stands alone', async () => {
  await render([
    mr({
      isDraft: true,
      blockers: { any: true, hasConflicts: true, pipelineFailing: true },
    } as never),
  ]);
  const row = container.querySelector('.tui-row')!;
  const flags = [...row.querySelectorAll('.tui-row-0 .tui-flag')];
  expect(flags.map(f => f.getAttribute('data-flag'))).toEqual([
    'draft',
    'conflicts',
    'ci-failing',
  ]);
  expect(flags.map(f => f.textContent)).toEqual([
    'draft',
    'conflicts',
    'ci failing',
  ]);
  for (const f of flags) expect(f.querySelector('svg')).not.toBeNull();
  expect(row.querySelector('[data-part="chip"]')).toBeNull();
  expect(row.querySelector('.tui-row-0 .tui-phrase')).not.toBeNull();
  expect(row.querySelector('.tui-row-1')!.children).toHaveLength(1);
});

test('a stood-down MR shows an auto-doctor-off flag on the header line', async () => {
  await render([mr({ standDown: true } as never)]);
  const flag = container.querySelector('[data-flag="stood-down"]');
  expect(flag?.textContent).toBe('auto-doctor off');
  expect(flag?.getAttribute('title')).toBe(
    'auto-doctor stood down for this MR, right-click to re-enable'
  );
  expect(flag?.querySelector('svg')).not.toBeNull();
});

test('the state pill carries the merge blockers in its tooltip', async () => {
  await render([
    mr({
      blockers: { any: true, hasConflicts: true, awaitingApprovals: true },
    } as never),
  ]);
  const pill = container.querySelector('.tui-phrase')!;
  expect(pill.getAttribute('title')).toBe(
    'blocked:\n• merge conflicts with target branch\n• awaiting approvals (0/1)'
  );
  await render([mr()]);
  expect(container.querySelector('.tui-phrase')!.getAttribute('title')).toBe(
    'ready to merge'
  );
});

test('a row with no webUrl renders, records no seen count and lights no thread link', async () => {
  await render([
    mr({
      webUrl: null,
      threadSummary: { awaiting: 3, replied: 0, resolved: 0 },
    } as never),
  ]);
  const row = container.querySelector('.tui-row')!;
  expect(row.querySelector('.tui-title')!.textContent).toBe(
    'Port the v2 quiet-mode flows'
  );
  expect(row.querySelector('[data-part="selectbox"]')).toBeNull();
  const link = row.querySelector('.tui-threads')!;
  expect(link.textContent).toBe('3 threads');
  expect(link.getAttribute('data-new')).toBeNull();
  expect(localStorage.length).toBe(0);
  await React.act(async () => (link as HTMLButtonElement).click());
  expect(localStorage.length).toBe(0);
});

test('selection mode marks the list so the gutter checkboxes show at rest', async () => {
  await render([mr()], ctx({ selected: new Set([URL]) }));
  expect(
    container.querySelector('.tui-rows')!.getAttribute('data-selecting')
  ).toBe('true');
});

test('the pill carries its hue as data, no color class', async () => {
  await render([mr()]);
  const pill = container.querySelector('.tui-phrase')!;
  expect(pill.textContent).toBe('needs review');
  expect(pill.getAttribute('data-hue')).toBe('amber');
  expect(pill.className).toBe('tui-phrase');
});

test('the header line leads with the author when the view mixes authors', async () => {
  await render(
    [
      mr({
        behindTarget: 206,
        blockers: { any: true, hasConflicts: true },
      } as never),
    ],
    ctx(),
    true
  );
  const lead = container.querySelector('.tui-row-0 .tui-row-lead')!;
  const kinds = [...lead.children].map(c => c.className);
  expect(kinds).toEqual(['tui-author-tag', 'tui-flag', 'tui-behind']);
  expect(lead.querySelector('.tui-author-tag')!.textContent).toContain('Pat');
  const behind = lead.querySelector('.tui-behind')!;
  expect(behind.textContent).toBe('206 behind');
  expect(behind.getAttribute('title')).toBe('206 commits behind target');
  expect(behind.querySelector('svg')).not.toBeNull();
  expect(container.querySelector('.tui-row-2 .tui-behind')).toBeNull();
  expect(container.querySelector('.tui-row-2 .tui-author-tag')).toBeNull();
});

test('with the author hidden the header line holds only the flags; the ticket lives on the facts line', async () => {
  await render([mr({ blockers: { any: true, hasConflicts: true } } as never)]);
  const lead = container.querySelector('.tui-row-0 .tui-row-lead')!;
  expect([...lead.children].map(c => c.className)).toEqual(['tui-flag']);
  expect(lead.querySelector('.tui-ticket-tag')).toBeNull();
  expect(
    container.querySelector('.tui-row-2 a.tui-ticket-tag')!.textContent
  ).toBe('ACME-2214');
});

test('without a ticket the facts line falls back to the branch and the title keeps its words', async () => {
  await render([
    mr({
      title: 'warm the thumbnail cache',
      sourceBranch: 'ops/thumbnails',
      blockers: { any: true, pipelineFailing: true },
    } as never),
  ]);
  const row = container.querySelector('.tui-row')!;
  expect(row.querySelector('.tui-row-2 .tui-ticket-tag')).toBeNull();
  expect(row.querySelector('.tui-row-2 .tui-branch')!.textContent).toBe(
    'ops/thumbnails'
  );
  expect(row.querySelector('.tui-title')!.textContent).toBe(
    'warm the thumbnail cache'
  );
});

test('the threads token: icon, count, and no qualifier on a stranger MR', async () => {
  await render([
    mr({ threadSummary: { awaiting: 2, replied: 1, resolved: 2 } } as never),
  ]);
  const link = container.querySelector('.tui-threads')!;
  expect(link.querySelector('svg')).not.toBeNull();
  expect(link.querySelector('.tui-threads-count')!.textContent).toBe(
    '5 threads'
  );
  expect(link.textContent).toBe('5 threads');
  expect(link.querySelector('.tui-threads-await')).toBeNull();
  expect(link.querySelector('.tui-threads-replied')).toBeNull();
});

test('on my own MR the token says only how many threads wait on me; the total moves to the tooltip', async () => {
  await render(
    [
      mr({
        author: { username: 'me', name: 'Me' },
        threadSummary: { awaiting: 2, replied: 0, resolved: 2 },
      } as never),
    ],
    ctx({ self: 'me' })
  );
  const link = container.querySelector('.tui-threads')!;
  expect(link.querySelector('.tui-threads-count')).toBeNull();
  expect(link.querySelector('.tui-threads-await')!.textContent).toBe(
    '2 threads waiting'
  );
  expect(link.textContent).toBe('2 threads waiting');
  expect(link.getAttribute('title')).toBe('4 threads, 2 waiting on you');
  await render(
    [
      mr({
        author: { username: 'me', name: 'Me' },
        threadSummary: { awaiting: 1, replied: 0, resolved: 0 },
      } as never),
    ],
    ctx({ self: 'me' })
  );
  expect(container.querySelector('.tui-threads-await')!.textContent).toBe(
    '1 thread waiting'
  );
});

test("on someone else's MR the token says only that the author replied to my threads; the total moves to the tooltip", async () => {
  await render(
    [
      mr({
        threadSummary: { awaiting: 0, replied: 1, resolved: 1 },
        myThreads: { awaiting: 0, replied: 1, resolved: 1 },
      } as never),
    ],
    ctx({ self: 'me' })
  );
  const link = container.querySelector('.tui-threads')!;
  expect(link.querySelector('.tui-threads-replied')!.textContent).toBe(
    'author replied'
  );
  expect(link.querySelector('.tui-threads-count')).toBeNull();
  expect(link.textContent).toBe('author replied');
  expect(link.getAttribute('title')).toBe(
    '2 threads, the author answered yours'
  );
  await render(
    [
      mr({
        threadSummary: { awaiting: 1, replied: 1, resolved: 0 },
        myThreads: { awaiting: 1, replied: 1, resolved: 0 },
      } as never),
    ],
    ctx({ self: 'me' })
  );
  expect(container.querySelector('.tui-threads-replied')).toBeNull();
});

test('the replied qualifier goes quiet once I have approved', async () => {
  await render(
    [
      mr({
        reviews: {
          isApproved: true,
          required: 1,
          given: 1,
          reviewers: [{ username: 'me', reviewState: 'APPROVED' }],
        },
        threadSummary: { awaiting: 0, replied: 1, resolved: 1 },
        myThreads: { awaiting: 0, replied: 1, resolved: 1 },
      } as never),
    ],
    ctx({ self: 'me' })
  );
  expect(container.querySelector('.tui-threads-replied')).toBeNull();
});

test("a note renders as the row's last line, and only when there is one", async () => {
  await render([mr()]);
  expect(container.querySelector('.tui-row-note')).toBeNull();
  expect(container.querySelector('.tui-row')!.getAttribute('data-note')).toBe(
    null
  );

  await render([mr({ note: 'waiting on Dana to confirm the copy' })]);
  const row = container.querySelector('.tui-row')!;
  expect(row.getAttribute('data-note')).toBe('1');
  const band = row.querySelector('.tui-row-note')!;
  expect(band.querySelector('.tui-row-note-text')!.textContent).toBe(
    'waiting on Dana to confirm the copy'
  );
  // Last child of the body: under line 3, not between the row's own lines.
  const body = row.querySelector('.tui-row-body')!;
  expect(body.lastElementChild).toBe(band);
});

test('a review a peer board lost marks the row to grow for its band, as a sent ask does', async () => {
  await render([
    mr({
      author: { username: 'me', name: 'Me' },
      peerReviews: [
        {
          mrUrl: URL,
          iid: 1418,
          reviewer: 'grace',
          status: 'error',
          reason: 'pane closed',
          updatedAt: NOW - 60_000,
        },
      ],
    } as never),
  ]);
  const row = container.querySelector('.tui-row')!;
  expect(row.getAttribute('data-ask')).toBe('1');
  expect(row.querySelector('.tui-ask')).not.toBeNull();
});

test("a review a peer board lost on a teammate's MR leaves the row without a band", async () => {
  await render([
    mr({
      peerReviews: [
        {
          mrUrl: URL,
          iid: 1418,
          reviewer: 'grace',
          status: 'error',
          reason: 'pane closed',
          updatedAt: NOW - 60_000,
        },
      ],
    }),
  ]);
  const row = container.querySelector('.tui-row')!;
  expect(row.getAttribute('data-ask')).toBeNull();
  expect(row.querySelector('.tui-ask')).toBeNull();
});

test('"clear" saves an empty note, which is the clear', async () => {
  const saved: Array<[number, string]> = [];
  await render(
    [mr({ note: 'rebase after !1290 lands' })],
    ctx({ onSaveNote: (m, text) => saved.push([m.iid, text]) })
  );
  const verbs = [
    ...container.querySelectorAll<HTMLButtonElement>('.tui-row-note-verb'),
  ];
  expect(verbs.map(v => v.textContent)).toEqual(['edit', 'clear']);
  await React.act(async () => verbs[1]!.click());
  expect(saved).toEqual([[1418, '']]);
});

test("a note's links show by host on their own line, and open without editing", async () => {
  const edits: Array<string | null> = [];
  await render(
    [
      mr({
        note: 'rolled out to staging https://claude.ai/artifact/Xa91?sk=07 https://www.example.com/qa',
      }),
    ],
    ctx({ onEditNote: url => edits.push(url) })
  );
  const note = container.querySelector('.tui-row-note')!;
  expect(note.querySelector('.tui-row-note-text')!.textContent).toBe(
    'rolled out to staging'
  );
  const links = [
    ...note.querySelectorAll<HTMLAnchorElement>(
      '.tui-row-note-links .tui-row-note-link'
    ),
  ];
  expect(links.map(a => [a.textContent, a.getAttribute('href')])).toEqual([
    ['claude.ai', 'https://claude.ai/artifact/Xa91?sk=07'],
    ['example.com', 'https://www.example.com/qa'],
  ]);
  expect(links[0]!.getAttribute('target')).toBe('_blank');
  await React.act(async () => links[0]!.click());
  expect(edits).toEqual([]);
});

test('a note says when it was written, and turns stale after a week', async () => {
  await render([
    mr({
      note: 'waiting on QA',
      noteAt: new Date(NOW - 2 * 24 * 3600_000).toISOString(),
    }),
  ]);
  let age = container.querySelector('.tui-row-note-age')!;
  expect(age.textContent).toBe('noted 2d');
  expect(age.getAttribute('data-stale')).toBeNull();

  await render([
    mr({
      note: 'waiting on QA',
      noteAt: new Date(NOW - 15 * 24 * 3600_000).toISOString(),
    }),
  ]);
  age = container.querySelector('.tui-row-note-age')!;
  expect(age.textContent).toBe('noted 15d ago');
  expect(age.getAttribute('data-stale')).toBe('true');

  await render([mr({ note: 'saved before notes kept a time' })]);
  expect(container.querySelector('.tui-row-note-age')).toBeNull();
});

test('the editor offers "clear note" once a saved note is emptied', async () => {
  const saved: Array<[number, string]> = [];
  await render(
    [mr({ note: 'waiting on QA' })],
    ctx({
      noteEditing: URL,
      onSaveNote: (m, text) => saved.push([m.iid, text]),
    })
  );
  const box = container.querySelector<HTMLTextAreaElement>(
    '.tui-row-note-input'
  )!;
  const button =
    container.querySelector<HTMLButtonElement>('.tui-row-note-save')!;
  expect(button.textContent).toBe('save');
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!.call(box, '');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(button.textContent).toBe('clear note');
  expect(button.getAttribute('data-clear')).toBe('true');
  await React.act(async () => button.click());
  expect(saved).toEqual([[1418, '']]);
});

test('a new note starts on "save", and saving it unchanged only closes the editor', async () => {
  const saved: Array<[number, string]> = [];
  const edits: Array<string | null> = [];
  await render(
    [mr({ note: 'waiting on QA' })],
    ctx({
      noteEditing: URL,
      onSaveNote: (m, text) => saved.push([m.iid, text]),
      onEditNote: url => edits.push(url),
    })
  );
  await React.act(async () =>
    container.querySelector<HTMLButtonElement>('.tui-row-note-save')!.click()
  );
  expect(saved).toEqual([]);
  expect(edits).toEqual([null]);

  await render([mr()], ctx({ noteEditing: URL }));
  expect(container.querySelector('.tui-row-note-save')!.textContent).toBe(
    'save'
  );
});

test('a click anywhere in the note opens its editor, never the MR', async () => {
  const edits: Array<string | null> = [];
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url: string) => {
    opened.push(url);
    return null;
  }) as typeof window.open;
  try {
    await render(
      [mr({ note: 'waiting on QA https://example.com/qa' })],
      ctx({ onEditNote: url => edits.push(url) })
    );
    await React.act(async () =>
      container
        .querySelector<HTMLElement>('.tui-row-note-links')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    );
    expect(edits).toEqual([URL]);
    expect(opened).toEqual([]);
  } finally {
    window.open = realOpen;
  }
});

test('the row has no hover note or copy tools, and the editor saves on Enter', async () => {
  await render([mr()], ctx());
  expect(container.querySelector('.tui-status-tools')).toBeNull();

  const saved: Array<[number, string]> = [];
  await render(
    [mr()],
    ctx({
      noteEditing: URL,
      onSaveNote: (m, text) => saved.push([m.iid, text]),
    })
  );
  const box = container.querySelector<HTMLTextAreaElement>(
    '.tui-row-note-input'
  )!;
  // Opening the editor puts the caret in the box, so typing can start at once.
  expect(document.activeElement).toBe(box);
  expect(
    container.querySelector('.tui-row-note')!.getAttribute('data-editing')
  ).toBe('true');
  await React.act(async () => {
    // React tracks the value it last set, so a plain assignment looks like
    // no change to its onChange. Go through the prototype setter the way a
    // real keystroke does.
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!;
    setter.call(box, 'ping Nils about the capture set');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await React.act(async () => {
    box.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    );
  });
  expect(saved).toEqual([[1418, 'ping Nils about the capture set']]);
});

test('the slack marks are a button onto the post, and plain marks without one', async () => {
  const slack = { status: 'found' as const, reactions: ['eyes'], posted: true };
  await render([
    mr({ slack: { ...slack, permalink: 'https://slack.test/p/1' } }),
  ]);
  const marks = container.querySelector('.tui-row-marks')!;
  expect(marks.tagName).toBe('BUTTON');
  expect(marks.className).toContain('tui-copy-inline');
  expect(marks.getAttribute('aria-label')).toBe(
    'Someone marked this looking in Slack'
  );
  expect(marks.getAttribute('title')).toBe('');

  await render([mr({ slack })]);
  const plain = container.querySelector('.tui-row-marks')!;
  expect(plain.tagName).toBe('SPAN');
  expect(plain.getAttribute('title')).toBe('');
});

test('the slack marks tip says whether you left the furthest mark', async () => {
  await render([
    mr({
      slack: {
        status: 'found',
        reactions: ['eyes', 'white_check_mark'],
        reactedBy: {
          eyes: { you: false, others: ['U1'] },
          white_check_mark: { you: true, others: ['U2'] },
        },
        posted: true,
        permalink: 'https://slack.test/p/1',
      },
    }),
  ]);
  expect(
    container.querySelector('.tui-row-marks')!.getAttribute('aria-label')
  ).toBe('You and 1 other marked this approved in Slack');
});

test('with several posts the slack marks show the count and open the chooser', async () => {
  const chosen: number[] = [];
  await render(
    [
      mr({
        slack: {
          status: 'found',
          reactions: [],
          posted: true,
          permalink: 'https://slack.test/p/1',
        },
        ownerPosts: [
          {
            channel: 'pod-acme',
            permalink: 'https://slack.test/p/2',
            postedAt: 1,
          },
        ],
      }),
    ],
    ctx({ onOpenSlackPosts: m => chosen.push(m.iid) })
  );
  const marks = container.querySelector<HTMLButtonElement>('.tui-row-marks')!;
  expect(marks.querySelector('.tui-slack-count')!.textContent).toBe('2');
  expect(marks.getAttribute('aria-label')).toBe('open in slack');
  await React.act(async () => marks.click());
  expect(chosen).toEqual([1418]);
  expect(marks.hasAttribute('data-active')).toBe(false);
});

test('with several posts the mark is the furthest any channel reached, with how many reached it', async () => {
  await render(
    [
      mr({
        slack: {
          status: 'found',
          reactions: ['eyes'],
          posted: true,
          permalink: 'https://slack.test/p/1',
        },
        ownerPosts: [
          {
            channel: 'pod-acme',
            permalink: 'https://slack.test/p/2',
            postedAt: 1,
            reactions: ['white_check_mark'],
          },
          {
            channel: 'pod-billing',
            permalink: 'https://slack.test/p/3',
            postedAt: 2,
            reactions: ['eyes', 'white_check_mark'],
          },
        ],
      }),
    ],
    ctx({ onOpenSlackPosts: () => {} })
  );
  const marks = container.querySelector('.tui-row-marks')!;
  const stage = marks.querySelector('[data-slack-stage]')!;
  expect(stage.getAttribute('data-slack-stage')).toBe('approved');
  expect(marks.getAttribute('aria-label')).toBe(
    'Someone marked this approved in 2 of 3 Slack channels'
  );
  expect(
    [...marks.querySelectorAll('.tui-slack-count')].map(n => n.textContent)
  ).toEqual(['2', '3']);
});

test('the slack marks stay active while their chooser is open', async () => {
  await render(
    [
      mr({
        slack: {
          status: 'found',
          reactions: [],
          posted: true,
          permalink: 'https://slack.test/p/1',
        },
      }),
    ],
    ctx({ slackPostsOpen: URL })
  );
  expect(
    container.querySelector('.tui-row-marks')!.hasAttribute('data-active')
  ).toBe(true);
});

test('a code owner post alone still shows the marks, opening that post', async () => {
  await render([
    mr({
      ownerPosts: [
        {
          channel: 'pod-acme',
          permalink: 'https://slack.test/p/2',
          postedAt: 1,
        },
      ],
    }),
  ]);
  const marks = container.querySelector('.tui-row-marks')!;
  expect(marks.tagName).toBe('BUTTON');
  expect(marks.querySelector('.tui-slack-count')).toBeNull();
});

test("a teammate's ready notice shows on line 0 with who and when", async () => {
  const readyNotice = {
    from: 'bob',
    fromName: 'Bob',
    receivedAt: NOW - 3 * 3600_000,
  };
  await render([mr({ readyNotice })]);
  const mark = container.querySelector('.tui-row-0 .tui-ready-notice')!;
  expect(mark.querySelector('svg')).not.toBeNull();
  expect(mark.getAttribute('aria-label')).toBe(
    'Bob flagged this ready for review 3h ago'
  );

  await render([mr({ readyNotice: { from: 'bob', receivedAt: NOW } })]);
  expect(
    container.querySelector('.tui-ready-notice')!.getAttribute('aria-label')
  ).toBe('bob flagged this ready for review 0m ago');
});

test('no ready notice on a draft, merged or closed row, or without one', async () => {
  const readyNotice = { from: 'bob', fromName: 'Bob', receivedAt: NOW };
  for (const over of [
    { readyNotice, isDraft: true },
    { readyNotice, state: 'merged' },
    { readyNotice, state: 'closed' },
    {},
  ] as Partial<BoardMRWithReview>[]) {
    await render([mr(over)]);
    expect(container.querySelector('.tui-ready-notice')).toBeNull();
  }
});
