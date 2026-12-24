import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';

GlobalRegistrator.register({ url: 'http://localhost/' });
class FakeEvents {
  close() {}
  addEventListener() {}
}
Object.assign(globalThis, {
  EventSource: FakeEvents,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const { Board } = await import('../Board.tsx');
const { storyMr } = await import('../row-stories.fixtures.tsx');

const savedFetch = globalThis.fetch;
const folds = 'mrs-panel-collapsed';
const url = 'https://gitlab.example.com/demo/web/-/merge_requests/';
const author = { username: 'ava', name: 'Ava Hill' };
const project = { repositoryId: 'gitlab:1', author };
const parent = {
  ...storyMr(),
  ...project,
  iid: 186,
  title: 'Build handler',
  webUrl: url + 186,
  sourceBranch: 'feature/DEMO-41',
  gates: [
    {
      gateId: 'gate1',
      kind: 'review-post',
      status: 'open',
      label: 'review',
      questions: [],
      openedAt: 1,
    },
  ],
};
const child = {
  ...storyMr(),
  ...project,
  iid: 187,
  title: 'Retry failed callbacks',
  ticketTitle: 'Recover expired sessions',
  webUrl: url + 187,
  sourceBranch: 'feature/DEMO-42',
  targetBranch: parent.sourceBranch,
  isStacked: true,
};
const outside = {
  ...child,
  repositoryId: 'gitlab:2',
  webUrl: 'https://gitlab.example.com/demo/api/-/merge_requests/187',
  author: { username: 'lee', name: 'Lee' },
  title: 'Retry once',
};
function data() {
  return {
    title: 'Board',
    defaultMember: 'ava',
    members: [{ ...author, count: 2 }],
    allMembers: [{ ...author, count: 2, hidden: false }],
    mrs: [parent, child, outside],
    fetchedAt: Date.now(),
    dataSyncedAt: Date.now(),
    scopeUncovered: [],
    scopeUncoveredSections: [],
    scopeKnownSections: null,
    local: true,
    slackEnabled: true,
    slackTemplates: {
      single: '{title}',
      multiHeader: '{count} ready',
      multiItem: '- {title}',
    },
    tabs: [{ id: 'team', label: 'Team', source: { kind: 'authors' } }],
    fetchError: null as string | null,
  };
}

let snapshot = data();
const requests: string[] = [];
const posts: string[][] = [];
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
const field = () => host.querySelector<HTMLInputElement>('[role="searchbox"]')!;
const rows = () =>
  [...host.querySelectorAll<HTMLElement>('.tui-row')].map(
    row => row.dataset.mrIid
  );
const click = async (selector: string) =>
  React.act(async () => {
    document.querySelector<HTMLElement>(selector)!.click();
  });
const press = async (
  key: string,
  target: EventTarget = document,
  options: KeyboardEventInit = {}
) =>
  React.act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      })
    );
  });
async function type(value: string) {
  const input = field();
  expect(input).not.toBeNull();
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value'
    )!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(async () => {
  localStorage.clear();
  history.replaceState(null, '', '/?member=all&off=&group=author&sort=none');
  requests.length = posts.length = 0;
  snapshot = data();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    requests.push(path);
    if (path.startsWith('/data.json')) return Response.json(snapshot);
    if (path.startsWith('/member?'))
      return Response.json({
        ...snapshot,
        mrs: snapshot.mrs.filter(m => m.author.username === 'ava'),
      });
    if (path === '/slack/post')
      posts.push(JSON.parse(String(init?.body)).mrUrls);
    return Response.json({});
  }) as typeof fetch;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(Board));
  });
});
afterEach(async () => {
  await React.act(async () => root.unmount());
  host.remove();
});
afterAll(async () => {
  globalThis.fetch = savedFetch;
  Reflect.deleteProperty(globalThis, 'EventSource');
  await GlobalRegistrator.unregister();
});

test('search expands a folded stack temporarily and explains only title-dependent matches', async () => {
  expect(rows()).toEqual(['186', '187']);
  const summary = host.querySelector('.tui-turn-summary')!.textContent;
  await click('[data-part="panel-title"]');
  const saved = localStorage.getItem(folds);
  expect(rows()).toEqual([]);
  const before = [
    requests.length,
    location.href,
    localStorage.getItem('mrs-view-state'),
  ];
  await type('expired retry');
  expect(rows()).toEqual(['187']);
  expect(host.querySelector('.tui-row-nested')).toBeNull();
  expect(host.querySelector('.tui-row')?.textContent).toContain(
    'Recover expired sessions'
  );
  expect(host.textContent).toContain('1 of 2');
  expect(host.querySelector('.tui-turn-summary')!.textContent).toBe(summary);
  await click('[data-part="panel-title"]');
  expect(rows()).toEqual([]);
  await type('!187');
  expect(rows()).toEqual(['187']);
  expect(host.querySelector('.tui-row')?.textContent).not.toContain(
    'Recover expired sessions'
  );
  await click('[aria-label="Clear search"]');
  expect(rows()).toEqual([]);
  expect(localStorage.getItem(folds)).toBe(saved);
  expect([
    requests.length,
    location.href,
    localStorage.getItem('mrs-view-state'),
  ]).toEqual(before);
  expect(document.activeElement).toBe(field());
});

test('elsewhere uses a separate forge link outside all tabs and closes on edits and scope changes', async () => {
  await type('retry');
  const more = '.tui-search-more';
  const button = host.querySelector(more)!;
  expect(button.closest('header')).toBeNull();
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(button.textContent).toContain('1 match outside this view');
  expect(button.firstElementChild?.tagName.toLowerCase()).toBe('svg');
  expect(button.querySelector('.tui-search-query')?.textContent).toBe('retry');
  await click(more);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  const link = host.querySelector<HTMLAnchorElement>(
    '.tui-search-elsewhere a'
  )!;
  expect(link.href).toBe(outside.webUrl);
  expect(link.textContent).toContain('demo/api');
  expect(link.textContent).toContain('lee');
  expect(link.querySelector('.tui-search-title')?.textContent).toBe(
    outside.title
  );
  expect(link.textContent?.indexOf('Retry')).toBeLessThan(
    link.textContent!.indexOf('lee')
  );
  await click(more);
  expect(host.querySelector('.tui-search-elsewhere')).toBeNull();
  await click(more);
  expect(rows()).toEqual(['187']);
  await type('retry once');
  expect(host.querySelector('.tui-search-elsewhere')).toBeNull();
  expect(host.textContent).toContain('No matches in this view');
  await click(more);
  await click('button[title="Ava Hill"]');
  expect(host.querySelector('.tui-search-elsewhere')).toBeNull();
  expect(field().value).toBe('retry once');
});

test('slash respects editors, layers and composition, Escape clears then blurs and g still opens a hidden decision', async () => {
  const note = document.createElement('textarea');
  host.append(note);
  await press('/', note);
  await press('/', document, { isComposing: true });
  await press('/', document, { metaKey: true });
  note.setAttribute('role', 'dialog');
  await press('/');
  note.remove();
  expect(document.activeElement).not.toBe(field());
  await press('/');
  expect(document.activeElement).toBe(field());
  await type('missing');
  await press('Enter', field());
  await press('g', field());
  expect(posts).toEqual([]);
  expect(host.querySelector('.tui-gate-sheet')).toBeNull();
  await press('Escape', field());
  expect(field().value).toBe('');
  expect(document.activeElement).toBe(field());
  await press('Escape', field());
  expect(document.activeElement).not.toBe(field());
  await type('missing');
  expect(rows()).toEqual([]);
  await press('g');
  expect(document.querySelector('.tui-gate-sheet')).not.toBeNull();
});

test('a member refresh and a full refresh rerun the query, preserving error messages', async () => {
  await type('expired');
  await click('button[title="Ava Hill"]');
  snapshot.mrs = [parent];
  await click('[aria-label="refresh now"]');
  expect(requests).toContain('/member?u=ava&fresh=1');
  expect(rows()).toEqual([]);
  snapshot = data();
  await click('.tui-side-head button');
  await click('[aria-label="refresh now"]');
  expect(rows()).toEqual(['187']);
  expect(field().value).toBe('expired');
  snapshot.fetchError = 'fixture error';
  await click('[aria-label="refresh now"]');
  await type('nothing matches');
  expect(host.textContent).not.toContain('No matches in this view');
  expect(host.querySelector('.tui-banner')).not.toBeNull();
});

test('selected actions keep hidden rows while the general summary uses only hits', async () => {
  await click('[data-mr-iid="186"] [role="checkbox"]');
  await type('missing');
  expect(host.textContent).toContain('0 in view');
  await click('.tui-selbar-post');
  expect(posts).toEqual([[parent.webUrl]]);
  await type('retry');
  await click('.tui-burger');
  await click('[title="post this summary to slack"]');
  expect(posts).toEqual([[parent.webUrl], [child.webUrl]]);
});

test('same-number rows from two projects keep separate links and stable scope counters', async () => {
  const original = console.error;
  const duplicates: string[] = [];
  console.error = (...args) => {
    if (/same key|unique .*key/i.test(args.join(' ')))
      duplicates.push(args.join(' '));
    else original(...args);
  };
  try {
    snapshot.mrs = [parent, child, { ...outside, author, isStacked: false }];
    await click('[aria-label="refresh now"]');
    const counters = () =>
      Array.from(
        host.querySelectorAll('.tui-tab-count, .tui-show-chip-count'),
        el => el.textContent
      );
    const before = counters();
    expect(before.length).toBeGreaterThan(0);
    await type('!187');
    expect(
      Array.from(host.querySelectorAll('.tui-row'), el =>
        el.getAttribute('data-mr-url')
      ).sort()
    ).toEqual([child.webUrl, outside.webUrl].sort());
    expect(counters()).toEqual(before);
    await type('missing');
    expect(counters()).toEqual(before);
    await type('');
    expect(rows().length).toBe(3);
    expect(duplicates).toEqual([]);
  } finally {
    console.error = original;
  }
});

test('Shift can produce slash without enabling Shift+g', async () => {
  await press('g', document, { shiftKey: true });
  expect(document.querySelector('.tui-gate-sheet')).toBeNull();
  await press('/', document, { shiftKey: true });
  expect(document.activeElement === field()).toBe(true);
});

test('a pending note save stays read-only across a search remount', async () => {
  snapshot.mrs = [parent, { ...child, note: 'before' }, outside];
  await click('[aria-label="refresh now"]');
  await click('[data-mr-iid="187"] .tui-row-note');
  const editor = () =>
    host.querySelector<HTMLTextAreaElement>('.tui-row-note-input')!;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!.call(editor(), 'after');
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  const fallback = globalThis.fetch;
  const pending = Promise.withResolvers<Response>();
  let writes = 0;
  globalThis.fetch = ((url, init) => {
    if (String(url) !== '/note') return fallback(url, init);
    writes++;
    return pending.promise;
  }) as typeof fetch;
  await press('Enter', editor());
  await type('absent');
  await type('');
  expect(editor().readOnly).toBe(true);
  expect(editor().value).toBe('after');
  await press('Enter', editor());
  expect(writes).toBe(1);
  snapshot.mrs = [parent, { ...child, note: 'after' }, outside];
  await React.act(async () => {
    pending.resolve(Response.json({ ok: true, note: 'after' }));
  });
  expect(editor()).toBeNull();
  expect(host.querySelector('.tui-row-note-text')?.textContent).toBe('after');
});

test('a lost note reply reloads with a separate deadline and keeps the editor usable', async () => {
  snapshot.mrs = [parent, { ...child, note: 'before' }, outside];
  await click('[aria-label="refresh now"]');
  await click('[data-mr-iid="187"] .tui-row-note');
  const editor = host.querySelector<HTMLTextAreaElement>(
    '.tui-row-note-input'
  )!;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!.call(editor, 'after');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const fallback = globalThis.fetch;
  const signals: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = (async (url, init) => {
    if (String(url) === '/note') {
      signals.push(init?.signal);
      snapshot.mrs = [parent, { ...child, note: 'after' }, outside];
      throw new Error('reply lost');
    }
    if (String(url) === '/data.json') signals.push(init?.signal);
    return fallback(url, init);
  }) as typeof fetch;
  await press('Enter', editor);
  expect(document.body.textContent).toContain(
    'Could not confirm the save on !187. Check the note before retrying.'
  );
  expect(signals).toHaveLength(2);
  expect(signals.every(Boolean)).toBe(true);
  expect(signals[0] === signals[1]).toBe(false);
  expect(editor.readOnly).toBe(false);
  expect(editor.value).toBe('after');
  await press('Enter', editor);
  expect(signals).toHaveLength(2);
});

test.each([400, 403, 500])(
  'a rejected note save reports HTTP %i and the MR',
  async status => {
    snapshot.mrs = [parent, { ...child, note: 'before' }, outside];
    await click('[aria-label="refresh now"]');
    const fallback = globalThis.fetch;
    globalThis.fetch = (async (url, init) =>
      String(url) === '/note'
        ? new Response(null, { status })
        : fallback(url, init)) as typeof fetch;
    await click('[data-mr-iid="187"] .tui-row-note-verbs button:last-child');
    expect(document.body.textContent).toContain(
      `could not save the note on !187 (${status})`
    );
    expect(document.body.textContent).not.toContain(
      'Could not confirm the save'
    );
  }
);

test('a changed saved note needs explicit replacement after a search remount', async () => {
  snapshot.mrs = [parent, { ...child, note: 'before' }, outside];
  await click('[aria-label="refresh now"]');
  await click('[data-mr-iid="187"] .tui-row-note');
  const editor = () =>
    host.querySelector<HTMLTextAreaElement>('.tui-row-note-input')!;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!.call(editor(), '');
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await type('absent');
  snapshot.mrs = [parent, { ...child, note: 'newer note' }, outside];
  await click('[aria-label="refresh now"]');
  await type('');
  expect(editor().value).toBe('');
  await press('Enter', editor());
  expect(requests).not.toContain('/note');
  expect(host.querySelector('.tui-note-conflict')?.textContent).toContain(
    'newer note'
  );
  await click('.tui-row-note-save');
  expect(requests).toContain('/note');
});

test('an untouched note follows updates while filtered out and saves nothing', async () => {
  snapshot.mrs = [parent, { ...child, note: 'saved' }, outside];
  await click('[aria-label="refresh now"]');
  await click('[data-mr-iid="187"] .tui-row-note');
  field().focus();
  await type('absent');
  snapshot.mrs = [parent, { ...child, note: 'updated elsewhere' }, outside];
  await click('[aria-label="refresh now"]');
  await type('');
  const box = host.querySelector<HTMLTextAreaElement>('.tui-row-note-input');
  expect(box?.value).toBe('updated elsewhere');
  expect(document.activeElement === field()).toBe(true);
  await click('.tui-row-note-save');
  expect(requests).not.toContain('/note');
});

test('search preserves an open note draft and never steals focus back from the field', async () => {
  const noted = { ...child, note: 'saved' };
  snapshot.mrs = [parent, noted, outside];
  await click('[aria-label="refresh now"]');
  const box = () =>
    host.querySelector<HTMLTextAreaElement>('.tui-row-note-input');
  await click('[data-mr-iid="187"] .tui-row-note');
  expect(document.activeElement === box()).toBe(true);
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!.call(box(), 'unfinished');
    box()!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  // A refresh can move the editor out of its stack while the user types.
  const original = box();
  snapshot.mrs = [noted, outside];
  await click('[aria-label="refresh now"]');
  expect(box() === original).toBe(false);
  expect(box()?.value).toBe('unfinished');
  expect(document.activeElement === box()).toBe(true);
  snapshot.mrs = [parent, noted, outside];
  await click('[aria-label="refresh now"]');
  expect(document.activeElement === box()).toBe(true);
  field().focus();
  const editor = box();
  await type('demo');
  expect(box()?.value).toBe('unfinished');
  expect(box() === editor).toBe(true);
  // The child moves out of the stack once its parent stops matching.
  await type('retry');
  expect(box()?.value).toBe('unfinished');
  expect(document.activeElement === field()).toBe(true);
  await type('absent');
  expect(box()).toBeNull();
  await type('');
  expect(box()?.value).toBe('unfinished');
  expect(document.activeElement === field()).toBe(true);
  await press('Escape', box()!);
  await click('[data-mr-iid="187"] .tui-row-note');
  expect(box()?.value).toBe('saved');
  expect(document.activeElement === box()).toBe(true);
});

function marked(selector: string) {
  return Array.from(
    host.querySelectorAll(selector + ' mark'),
    el => el.textContent
  );
}

test('every matched field is highlighted in place and in extra results, then cleared', async () => {
  await type('RETRY expired sessions demo42 !187');
  expect(marked('.tui-title')).toEqual(['Retry']);
  expect(marked('.tui-mr-iid')).toEqual(['!187']);
  expect(marked('.tui-ticket-tag')).toEqual(['DEMO-42']);
  expect(marked('.tui-ticket-match')).toEqual(['expired', 'sessions']);
  expect(host.querySelector('.tui-ticket-match')!.textContent).toBe(
    child.ticketTitle
  );
  await click('.tui-search-more');
  expect(marked('.tui-search-elsewhere a').sort()).toEqual(
    ['!187', 'DEMO-42', 'Retry', 'expired', 'sessions'].sort()
  );
  await type('   ');
  expect(host.querySelectorAll('mark').length).toBe(0);
});

test('highlight ID prefixes and pasted links on the matching reference', async () => {
  await type('18 42');
  expect(marked('.tui-mr-iid')).toEqual(['18']);
  expect(marked('.tui-ticket-tag')).toEqual(['42']);
  await type('demo4 retry');
  expect(marked('.tui-ticket-tag')).toEqual(['DEMO-4']);
  expect(host.querySelector('.tui-ticket-tag')!.textContent).toBe('DEMO-42');
  await type(child.webUrl + '#note_7');
  expect(marked('.tui-mr-iid')).toEqual(['!187']);
  await type('https://linear.app/demo/issue/DEMO-42/slug');
  expect(marked('.tui-ticket-tag')).toEqual(['DEMO-42']);
});

test('highlight repeated and overlapping literal matches while preserving the original text', async () => {
  const titled = {
    ...child,
    title: 'İssue [401] Fix <b> retry Retry',
    ticketTitle: 'Recover expired EXPIRED sessions',
  };
  snapshot.mrs = [parent, titled, outside];
  await click('[aria-label="refresh now"]');
  await type('[401] <b> ret TRY expired');
  expect(marked('.tui-title')).toEqual(['[401]', '<b>', 'retry', 'Retry']);
  expect(host.querySelector('.tui-title')!.textContent).toBe(titled.title);
  expect(host.querySelector('.tui-title b')).toBeNull();
  expect(marked('.tui-ticket-match')).toEqual(['expired', 'EXPIRED']);
});

test('only the matching prefix is marked in each ID, including GitHub references', async () => {
  const github = {
    ...child,
    iid: 1212,
    provider: 'github' as const,
    webUrl: 'https://github.com/demo/web/pull/1212',
    sourceBranch: 'feature/DEMO-1212',
  };
  snapshot.mrs = [github];
  await click('[aria-label="refresh now"]');
  await type('12');
  expect(marked('.tui-mr-iid')).toEqual(['12']);
  expect(marked('.tui-ticket-tag')).toEqual(['12']);
  await type('#1212');
  expect(marked('.tui-mr-iid')).toEqual(['#1212']);
  expect(marked('.tui-ticket-tag')).toEqual([]);
});

test('marks keep the original spaces and extra links retain their full title once', async () => {
  const title = 'Fix\u202flogin\u202fflow';
  const extra = 'Draft: DEMO-42: Retry once';
  snapshot.mrs = [parent, { ...child, title }, { ...outside, title: extra }];
  await click('[aria-label="refresh now"]');
  await type('retry');
  await click('.tui-search-more');
  expect(host.querySelector('.tui-search-elsewhere a')!.textContent).toContain(
    extra
  );
  await type('retry demo42');
  await click('.tui-search-more');
  expect(
    host.querySelector('.tui-search-elsewhere a')!.textContent?.split('DEMO-42')
  ).toHaveLength(2);
  expect(marked('.tui-search-elsewhere a')).toEqual(['DEMO-42', 'Retry']);
  await type('login');
  expect(host.querySelector('.tui-title')!.textContent).toBe(title);
});

test('a ticket title has its own Linear logo line below the MR title only when needed', async () => {
  await type('expired');
  expect(
    host.querySelector('.tui-row-1 + .tui-ticket-match + .tui-row-2')
  ).not.toBeNull();
  const icon = '.tui-ticket-match [role="img"][aria-label="Linear ticket"] svg';
  expect(
    host.querySelector(icon)?.parentElement?.getAttribute('title')
  ).toContain('Unverified');
  expect(host.querySelector('.tui-row-2 .tui-ticket-tag')!.textContent).toBe(
    'DEMO-42'
  );
  await click('.tui-search-more');
  expect(host.querySelector('.tui-search-elsewhere a ' + icon)).not.toBeNull();
  await type('retry');
  expect(host.querySelector('.tui-ticket-match')).toBeNull();
});
