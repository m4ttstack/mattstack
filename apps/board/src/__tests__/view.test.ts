import { describe, expect, test } from 'bun:test';

import { legacyRowCode } from '../code/legacy.ts';
import type { RowCode } from '../code/types.ts';
import type { TabConfig } from '../config.ts';
import type { BoardMR, BoardSyncError } from '../data.ts';
import {
  activeOff,
  ageText,
  approvalSlots,
  arrangeGroups,
  behindToken,
  boardSeat,
  dataAgeLabel,
  DEFAULT_VIEW,
  descendantsOf,
  effectiveSeat,
  effectiveSort,
  filterByMember,
  filterByShow,
  filterByTab,
  freshnessBanner,
  groupMRs,
  groupOnLeavingSeat,
  hasStackDescendants,
  isOwnMr,
  isOwnView,
  isPeered,
  matchesShowItem,
  NEEDS_ME_TAB,
  nestStacks,
  offeredShowItems,
  oldestFirst,
  parseTabPicks,
  parseViewState,
  resolveStandDownTarget,
  rosterUsernamesFor,
  seatOf,
  serializeViewState,
  sortKeysFor,
  statusFlags,
  tabDimsEmpty,
  visibleByAuthor,
} from '../view.ts';

function mr(overrides: Partial<BoardMR>): BoardMR {
  return {
    iid: 1,
    title: 'MR',
    author: { id: 'x', username: 'alice', name: 'Alice', avatarUrl: null },
    createdAt: '2026-07-01T00:00:00Z',
    updatedAt: '2026-07-01T00:00:00Z',
    pipelineState: 'none',
    unresolvedThreads: 0,
    reviewerComments: 0,
    reviews: { required: 2, given: 0, remaining: 2, isApproved: false },
    blockers: {},
    autoMergeButton: { visible: false, isActive: false },
    ...overrides,
  } as unknown as BoardMR;
}

/** A served row: the built-in results under default settings, unless a test names its own. */
function served<M extends BoardMR>(row: M, code: Partial<RowCode> = {}) {
  const builtIn = legacyRowCode(
    row as never,
    { me: null, now: '2026-07-02T00:00:00Z', roster: [] },
    { ready: undefined, readyActions: undefined, turn: undefined }
  );
  return { ...row, code: { ...builtIn, ...code } };
}

describe('isOwnMr', () => {
  test("the seat owns what it authored and nothing it didn't", () => {
    expect(isOwnMr(mr({}), seatOf('alice'))).toBe(true);
    expect(isOwnMr(mr({}), seatOf('bob'))).toBe(false);
  });

  test('usernames compare the way GitLab does, ignoring case', () => {
    expect(isOwnMr(mr({}), seatOf('Alice'))).toBe(true);
  });

  test('an "all" board has no seat, so it owns nothing', () => {
    const named = mr({
      author: { id: 'y', username: 'all', name: 'All', avatarUrl: null },
    } as never);
    expect(seatOf('all')).toBeNull();
    expect(seatOf('')).toBeNull();
    expect(seatOf(undefined)).toBeNull();
    expect(isOwnMr(named, seatOf('all'))).toBe(false);
  });
});

describe('effectiveSeat', () => {
  test('the seat stands while the token user is unknown or the same person', () => {
    expect(effectiveSeat('alice', null)).toBe('alice');
    expect(effectiveSeat('alice', 'Alice')).toBe('alice');
  });

  test("a seat that is not the token's user is no seat at all", () => {
    expect(effectiveSeat('alice', 'carol')).toBeNull();
    expect(effectiveSeat('all', 'alice')).toBeNull();
  });
});

describe('boardSeat', () => {
  test('is the effective seat while the seat is verified', () => {
    expect(boardSeat({ defaultMember: 'alice', tokenUser: null })).toBe(
      'alice'
    );
    expect(
      boardSeat({
        defaultMember: 'alice',
        tokenUser: 'carol',
        seatUnverified: false,
      })
    ).toBeNull();
  });

  test('is no seat at all once the server says the seat is unverified', () => {
    expect(
      boardSeat({
        defaultMember: 'alice',
        tokenUser: null,
        seatUnverified: true,
      })
    ).toBeNull();
  });
});

describe('filterByShow', () => {
  const posted = served(
    mr({
      iid: 1,
      slack: { status: 'found', reactions: [], posted: true },
    } as any)
  );
  const notPosted = served(
    mr({
      iid: 2,
      slack: { status: 'found', reactions: [], posted: false },
    } as any)
  );
  const unresolved = served(mr({ iid: 3 }));
  const draft = served(
    mr({
      iid: 4,
      isDraft: true,
      slack: { status: 'found', reactions: [], posted: true },
    } as any)
  );
  const authorsTurn = served(
    mr({
      iid: 5,
      slack: { status: 'found', reactions: [], posted: true },
      threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
    } as any)
  );
  const list = [posted, notPosted, unresolved, draft, authorsTurn];
  const ALL = ['ready', 'notPosted', 'authorTurn', 'myDrafts'] as const;

  test('drafts stay hidden wherever My drafts is not offered', () => {
    const offered = ['ready', 'notPosted', 'authorTurn'] as const;
    const r = filterByShow(list, [], offered);
    expect(r.rows).not.toContain(draft);
    expect(r.rows).toHaveLength(4);
  });

  test('nothing off shows everything, and counts cover every row', () => {
    const r = filterByShow(list, [], ALL);
    expect(r.rows).toHaveLength(5);
    expect(r.counts).toEqual({
      ready: 3,
      notPosted: 2,
      authorTurn: 1,
      myDrafts: 1,
      mine: 0,
    });
  });
  test('Not Posted off keeps only posted rows (old slack=posted)', () => {
    expect(filterByShow(list, ['notPosted'], ALL).rows.map(m => m.iid)).toEqual(
      [1, 4, 5]
    );
  });
  test('a row is dropped when any item that matches it is off', () => {
    expect(
      filterByShow(list, ['authorTurn'], ALL).rows.map(m => m.iid)
    ).toEqual([1, 2, 3, 4]);
    expect(
      filterByShow(list, ['myDrafts', 'notPosted'], ALL).rows.map(m => m.iid)
    ).toEqual([1, 5]);
  });
  test('an item that is not offered never filters, even if stored off', () => {
    const offered = ['authorTurn', 'myDrafts'] as const;
    expect(filterByShow(list, ['notPosted'], offered).rows).toHaveLength(5);
  });
  test("waiting on author follows the row's code, not its fields", () => {
    const quiet = list.map(m => ({
      ...m,
      code: { ...m.code, authorTurn: null },
    }));
    expect(filterByShow(quiet, ['authorTurn'], ALL).rows).toHaveLength(5);
    const turned = {
      ...unresolved,
      code: { ...unresolved.code, authorTurn: 'rebase' as const },
    };
    expect(filterByShow([turned], ['authorTurn'], ALL).rows).toHaveLength(0);
  });
  test("Ready and Not ready follow the row's code, not its Slack post", () => {
    const readyByCode = {
      ...notPosted,
      code: { ...notPosted.code, ready: 'team check' },
    };
    const notByCode = { ...posted, code: { ...posted.code, ready: null } };
    const r = filterByShow([readyByCode, notByCode], ['notPosted'], ALL);
    expect(r.rows.map(m => m.iid)).toEqual([2]);
    expect(r.counts).toMatchObject({ ready: 1, notPosted: 1 });
  });
  test('a row from an older server with no code is not ready and waits on nobody', () => {
    const old = mr({
      iid: 9,
      threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
    } as any);
    expect(matchesShowItem(old, 'ready')).toBe(false);
    expect(matchesShowItem(old, 'notPosted')).toBe(true);
    expect(matchesShowItem(old, 'authorTurn')).toBe(false);
  });
  test('a count leaves out rows another off item still hides', () => {
    const both = served(
      mr({
        iid: 6,
        slack: { status: 'found', reactions: [], posted: false },
        threadSummary: { awaiting: 1, replied: 0, resolved: 0 },
      } as any)
    );
    const r = filterByShow([posted, both], ['authorTurn'], ALL);
    expect(r.rows.map(m => m.iid)).toEqual([1]);
    expect(r.counts.notPosted).toBe(0);
    expect(r.counts.authorTurn).toBe(1);
  });
  test('your own MRs never count as waiting on author', () => {
    const own = served(
      mr({
        iid: 7,
        author: { id: 'a', username: 'Alice', name: 'Alice', avatarUrl: null },
        slack: { status: 'found', reactions: [], posted: true },
        threadSummary: { awaiting: 1, replied: 0, resolved: 0 },
      } as any)
    );
    const r = filterByShow([own], ['authorTurn'], ALL, 'alice');
    expect(r.rows).toHaveLength(1);
    expect(r.counts.authorTurn).toBe(0);
  });
  test("My MRs off hides the seat's own rows and counts them", () => {
    const own = served(
      mr({
        iid: 8,
        author: { id: 'p', username: 'Pat', name: 'Pat', avatarUrl: null },
        slack: { status: 'found', reactions: [], posted: true },
      } as any)
    );
    const r = filterByShow(
      [posted, own],
      ['mine'],
      ['ready', 'notPosted', 'mine'],
      'pat'
    );
    expect(r.rows.map(m => m.iid)).toEqual([1]);
    expect(r.counts.mine).toBe(1);
  });
  test('an off item counts the rows switching it on would bring back', () => {
    const r = filterByShow(list, ['notPosted', 'authorTurn'], ALL);
    expect(r.counts).toEqual({
      ready: 2,
      notPosted: 2,
      authorTurn: 1,
      myDrafts: 1,
      mine: 0,
    });
  });
});

describe('offeredShowItems', () => {
  const base = {
    seatTab: false,
    seat: 'alice',
    member: 'all',
    readyCanMatch: true,
  };
  test('the All view offers everything but your drafts, plus My MRs', () => {
    expect(offeredShowItems(base)).toEqual([
      'ready',
      'notPosted',
      'authorTurn',
      'mine',
    ]);
  });
  test('picking yourself drops waiting on author', () => {
    expect(offeredShowItems({ ...base, member: 'Alice' })).toEqual([
      'ready',
      'notPosted',
      'myDrafts',
    ]);
  });
  test('picking someone else keeps waiting on author, not your drafts', () => {
    const items = offeredShowItems({ ...base, member: 'bob' });
    expect(items).toContain('authorTurn');
    expect(items).not.toContain('myDrafts');
    expect(items).not.toContain('mine');
  });
  test('the seat tab and a seatless board drop their items', () => {
    expect(offeredShowItems({ ...base, seatTab: true })).not.toContain(
      'authorTurn'
    );
    expect(offeredShowItems({ ...base, seatTab: true })).not.toContain('mine');
    expect(offeredShowItems({ ...base, seat: null })).toEqual([
      'ready',
      'notPosted',
      'authorTurn',
    ]);
  });
});

describe('visibleByAuthor', () => {
  const author = (username: string) =>
    ({ id: username, username, name: username, avatarUrl: null }) as any;
  const posted = { status: 'found', reactions: [], posted: true };
  const waiting = { awaiting: 1, replied: 0, resolved: 0 };
  const rows = [
    served(mr({ iid: 1, author: author('alice'), slack: posted } as any)),
    served(
      mr({
        iid: 2,
        author: author('alice'),
        slack: posted,
        threadSummary: waiting,
      } as any)
    ),
    served(
      mr({
        iid: 3,
        author: author('bob'),
        slack: posted,
        threadSummary: waiting,
      } as any)
    ),
  ];
  const ALL = ['ready', 'notPosted', 'authorTurn', 'myDrafts'] as const;

  test('the counts add up to the total, own MRs never waiting on you', () => {
    const v = visibleByAuthor(rows, ['authorTurn'], ALL, 'alice');
    expect(v.byAuthor.get('alice')).toBe(2);
    expect(v.byAuthor.has('bob')).toBe(false);
    expect(v.total).toBe(2);
  });
});

describe('filterByMember', () => {
  const list = [
    mr({ iid: 1, author: { username: 'alice' } as any }),
    mr({ iid: 2, author: { username: 'bob' } as any }),
  ];
  test('all returns everything', () => {
    expect(filterByMember(list, 'all')).toHaveLength(2);
  });
  test('filters to one member', () => {
    expect(filterByMember(list, 'bob').map(m => m.iid)).toEqual([2]);
  });
});

describe('rosterUsernamesFor', () => {
  const configUsernames = ['ada', 'grace'];
  const rows = [
    mr({
      iid: 1,
      author: { username: 'ada' } as any,
      codeownerSections: ['Acme'],
    } as any),
    mr({
      iid: 2,
      author: { username: 'outsider' } as any,
      codeownerSections: ['Acme'],
    } as any),
    mr({
      iid: 3,
      author: { username: 'drifter' } as any,
      codeownerSections: [],
    } as any),
  ];

  test('an authors tab answers with the configured roster', () => {
    const team: TabConfig = {
      id: 't',
      label: 'T',
      source: { kind: 'authors' },
    };
    expect([...rosterUsernamesFor(rows, team, configUsernames)].sort()).toEqual(
      ['ada', 'grace']
    );
  });

  test('a codeowners tab answers with the authors of the rows it shows', () => {
    const q: TabConfig = {
      id: 'q',
      label: 'Q',
      source: { kind: 'codeowners', section: 'Acme', excludeMembers: true },
    };
    const valid = rosterUsernamesFor(rows, q, configUsernames);
    expect([...valid]).toEqual(['outsider']); // the picked author survives re-validation
    expect(valid.has('ada')).toBe(false); // excludeMembers still applies
    expect(valid.has('drifter')).toBe(false); // untagged row is not on this tab
  });

  test('no tab falls back to the configured roster', () => {
    expect(
      [...rosterUsernamesFor(rows, undefined, configUsernames)].sort()
    ).toEqual(['ada', 'grace']);
  });

  /* Board resolves the first load in two passes for this reason: the member's
     valid set depends on which tab wins, so validating against the config
     roster alone drops a stored codeowners-tab author on every reload. */
  test('two-pass resolution keeps a stored codeowners-tab author across a reload', () => {
    const q: TabConfig = {
      id: 'q',
      label: 'Q',
      source: { kind: 'codeowners', section: 'Acme', excludeMembers: true },
    };
    const stored = { tab: 'q', member: 'outsider' };
    const tabIds = ['t', 'q'];

    // Single pass drops the stored author as "not on the team" and lands on
    // defaultMember, so a reload on the queue would silently filter to you.
    const onePass = parseViewState('', stored, configUsernames, 'ada', tabIds);
    expect(onePass.tab).toBe('q');
    expect(onePass.member).toBe('ada');

    const valid = [...rosterUsernamesFor(rows, q, configUsernames)];
    expect(parseViewState('', stored, valid, 'ada', tabIds).member).toBe(
      'outsider'
    );
  });
});

describe('filterByTab', () => {
  const members = new Set(['ada']);
  const rows = [
    mr({
      iid: 1,
      author: { username: 'ada' } as any,
      codeownerSections: ['Acme'],
    } as any),
    mr({
      iid: 2,
      author: { username: 'outsider' } as any,
      codeownerSections: ['Acme'],
    } as any),
    mr({
      iid: 3,
      author: { username: 'outsider' } as any,
      codeownerSections: [],
    } as any),
  ];

  test('authors tab excludes a tagged stranger, keeps roster rows', () => {
    const team: TabConfig = {
      id: 't',
      label: 'T',
      source: { kind: 'authors' },
    };
    expect(filterByTab(rows, team, members).map(m => m.iid)).toEqual([1]);
  });

  test('codeowners tab filters to the section and excludes roster authors', () => {
    const q: TabConfig = {
      id: 'q',
      label: 'Q',
      source: { kind: 'codeowners', section: 'Acme', excludeMembers: true },
    };
    expect(filterByTab(rows, q, members).map(m => m.iid)).toEqual([2]);
  });

  test('codeowners tab without excludeMembers keeps roster authors in the section', () => {
    const q: TabConfig = {
      id: 'q',
      label: 'Q',
      source: { kind: 'codeowners', section: 'Acme' },
    };
    expect(filterByTab(rows, q, members).map(m => m.iid)).toEqual([1, 2]);
  });

  test('codeowners tab drops rows outside the section regardless of authorship', () => {
    const q: TabConfig = {
      id: 'q',
      label: 'Q',
      source: { kind: 'codeowners', section: 'Acme', excludeMembers: true },
    };
    expect(filterByTab(rows, q, members).some(m => m.iid === 3)).toBe(false);
  });

  test('the needs-me tab is the union of every other tab, itself excluded', () => {
    const team: TabConfig = {
      id: 't',
      label: 'T',
      source: { kind: 'authors' },
    };
    const q: TabConfig = {
      id: 'q',
      label: 'Q',
      source: { kind: 'codeowners', section: 'Acme', excludeMembers: true },
    };
    const tabs = [team, q, NEEDS_ME_TAB];
    expect(
      filterByTab(rows, NEEDS_ME_TAB, members, tabs)
        .map(m => m.iid)
        .sort()
    ).toEqual([1, 2]);
    expect(filterByTab(rows, NEEDS_ME_TAB, members, [NEEDS_ME_TAB])).toEqual(
      []
    );
  });
});

describe('groupMRs by need', () => {
  test("rows bucket by the caller's need, in its order; unclaimed rows land in other", () => {
    const a = mr({ iid: 1 });
    const b = mr({ iid: 2 });
    const c = mr({ iid: 3 });
    const needOf = (m: BoardMR) =>
      m.iid === 1
        ? { label: 'review', order: 5 }
        : m.iid === 2
          ? { label: 'decide', order: 0 }
          : null;
    const groups = groupMRs(
      [a, b, c],
      'needs',
      [],
      Date.parse('2026-07-13T12:00:00Z'),
      needOf
    );
    expect(groups.map(g => [g.label, g.mrs.map(m => m.iid)])).toEqual([
      ['decide', [2]],
      ['review', [1]],
      ['other', [3]],
    ]);
  });
});

describe('statusFlags', () => {
  test('flags carry a key, draft first, stacked last', () => {
    const flags = statusFlags(
      mr({
        isDraft: true,
        isStacked: true,
        targetBranch: 'parent-branch',
        blockers: { hasConflicts: true, pipelineFailing: true },
      } as any)
    );
    expect(flags.map(f => f.key)).toEqual([
      'draft',
      'conflicts',
      'ci-failing',
      'stacked',
    ]);
    expect(flags[0]).toEqual({
      key: 'draft',
      text: 'draft',
      title: 'draft, right-click to mark ready',
    });
    expect(flags[3]!.title).toBe('stacked on parent-branch');
  });

  test('statusFlags adds the stacked flag last for stacked MRs', () => {
    const flags = statusFlags(
      mr({
        isStacked: true,
        targetBranch: 'parent-branch',
        blockers: { hasConflicts: true },
      } as any)
    );
    expect(flags[flags.length - 1]).toEqual({
      key: 'stacked',
      text: 'stacked',
      title: 'stacked on parent-branch',
    });
    expect(flags[0]).toEqual({ key: 'conflicts', text: 'conflicts' });
  });

  test('statusFlags has no stacked flag for default-target MRs', () => {
    const flags = statusFlags(mr({ targetBranch: 'main' } as any));
    expect(flags.some(f => f.text.startsWith('stacked'))).toBe(false);
  });

  test('nested option drops the stacked flag but keeps the rest', () => {
    const flags = statusFlags(
      mr({
        isStacked: true,
        targetBranch: 'parent-branch',
        blockers: { hasConflicts: true },
      } as any),
      { nested: true }
    );
    expect(flags.some(f => f.text.startsWith('stacked'))).toBe(false);
    expect(flags[0]).toEqual({ key: 'conflicts', text: 'conflicts' });
  });

  test('armed auto-merge shows an auto-merge flag, before the stacked flag', () => {
    const flags = statusFlags(
      mr({
        isStacked: true,
        targetBranch: 'parent-branch',
        autoMergeButton: { isActive: true },
      } as any)
    );
    expect(flags[0]).toEqual({ key: 'auto-merge', text: 'auto-merge' });
    expect(flags.at(-1)?.text).toBe('stacked');
  });

  test('no auto-merge flag when it is not armed', () => {
    const flags = statusFlags(
      mr({ autoMergeButton: { isActive: false } } as any)
    );
    expect(flags.some(f => f.text === 'auto-merge')).toBe(false);
  });

  test('a stood-down MR shows an auto-doctor-off flag, before the stacked flag', () => {
    const flags = statusFlags(
      mr({
        standDown: true,
        isStacked: true,
        targetBranch: 'parent-branch',
      } as any)
    );
    expect(flags).toEqual([
      {
        key: 'stood-down',
        text: 'auto-doctor off',
        title: 'auto-doctor stood down for this MR, right-click to re-enable',
      },
      { key: 'stacked', text: 'stacked', title: 'stacked on parent-branch' },
    ]);
  });

  test('a stood-down GitHub row names the PR in its tooltip', () => {
    const flags = statusFlags(
      mr({ standDown: true, provider: 'github' } as any)
    );
    expect(flags.find(f => f.key === 'stood-down')?.title).toBe(
      'auto-doctor stood down for this PR, right-click to re-enable'
    );
  });

  test('no auto-doctor-off flag when not stood down', () => {
    const flags = statusFlags(mr({ standDown: false } as any));
    expect(flags.some(f => f.key === 'stood-down')).toBe(false);
  });
});

describe('behindToken', () => {
  test('behind by N reads "N behind" with a plural title', () => {
    expect(behindToken(mr({ behindTarget: 3 } as any))).toEqual({
      text: '3 behind',
      title: '3 commits behind target',
    });
    expect(behindToken(mr({ behindTarget: 1 } as any))).toEqual({
      text: '1 behind',
      title: '1 commit behind target',
    });
  });

  test('zero behind renders nothing', () => {
    expect(behindToken(mr({ behindTarget: 0 } as any))).toBeNull();
  });

  test('null is unknown, not zero — renders nothing', () => {
    expect(behindToken(mr({ behindTarget: null } as any))).toBeNull();
  });
});

describe('nestStacks', () => {
  const url = (iid: number, project = 'acme/webapp') =>
    `https://gitlab.com/${project}/-/merge_requests/${iid}`;
  const smr = (
    iid: number,
    source: string,
    target: string,
    opts: { project?: string; stacked?: boolean } = {}
  ) =>
    mr({
      iid,
      webUrl: url(iid, opts.project),
      sourceBranch: source,
      targetBranch: target,
      isStacked: opts.stacked ?? target !== 'master',
    } as any);

  test('child nests under its parent; root keeps its position', () => {
    const parent = smr(1, 'feat-a', 'master');
    const child = smr(2, 'feat-b', 'feat-a');
    const other = smr(3, 'feat-c', 'master');
    const nodes = nestStacks([other, parent, child]);
    expect(nodes.map(n => n.mr.iid)).toEqual([3, 1]);
    expect(nodes[1]!.children.map(n => n.mr.iid)).toEqual([2]);
  });

  test('three-layer chain nests recursively', () => {
    const nodes = nestStacks([
      smr(1, 'l1', 'master'),
      smr(2, 'l2', 'l1'),
      smr(3, 'l3', 'l2'),
    ]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.children[0]!.mr.iid).toBe(2);
    expect(nodes[0]!.children[0]!.children[0]!.mr.iid).toBe(3);
  });

  test('siblings under one parent keep input order', () => {
    const nodes = nestStacks([
      smr(1, 'l1', 'master'),
      smr(3, 'l2b', 'l1'),
      smr(2, 'l2a', 'l1'),
    ]);
    expect(nodes[0]!.children.map(n => n.mr.iid)).toEqual([3, 2]);
  });

  test('missing parent leaves the child top-level', () => {
    const nodes = nestStacks([smr(2, 'feat-b', 'feat-a')]);
    expect(nodes.map(n => n.mr.iid)).toEqual([2]);
    expect(nodes[0]!.children).toEqual([]);
  });

  test('same branch name in another project never links', () => {
    const parent = smr(1, 'feat-a', 'master', { project: 'other/repo' });
    const child = smr(2, 'feat-b', 'feat-a');
    const nodes = nestStacks([parent, child]);
    expect(nodes.map(n => n.mr.iid)).toEqual([1, 2]);
  });

  test('non-stacked MR never attaches even when branches line up', () => {
    const parent = smr(1, 'feat-a', 'master');
    const child = smr(2, 'feat-b', 'feat-a', { stacked: false });
    const nodes = nestStacks([parent, child]);
    expect(nodes.map(n => n.mr.iid)).toEqual([1, 2]);
  });

  test('a branch cycle renders flat instead of dropping MRs', () => {
    const a = smr(1, 'feat-a', 'feat-b', { stacked: true });
    const b = smr(2, 'feat-b', 'feat-a', { stacked: true });
    const nodes = nestStacks([a, b]);
    expect(nodes.map(n => n.mr.iid).sort()).toEqual([1, 2]);
  });

  test('MR without a webUrl stays top-level and breaks no one', () => {
    const parent = smr(1, 'feat-a', 'master');
    const orphan = mr({
      iid: 2,
      webUrl: undefined,
      sourceBranch: 'feat-b',
      targetBranch: 'feat-a',
      isStacked: true,
    } as any);
    const nodes = nestStacks([parent, orphan]);
    expect(nodes.map(n => n.mr.iid)).toEqual([1, 2]);
  });

  describe('hasStackDescendants', () => {
    // Stand-down only ever cascades DOWN (an MR's descendants inherit it via
    // their own ancestor walk -- see triage/run.ts's isStoodDown). So the
    // "ignore this MR" vs "ignore this stack" copy has to ask "does toggling
    // THIS row affect anything besides itself", not "is this row isStacked"
    // -- a leaf child is isStacked but toggling it cascades nowhere.
    test('a root with a resolved child: toggling it cascades, so it counts', () => {
      const parent = smr(1, 'feat-a', 'master');
      const child = smr(2, 'feat-b', 'feat-a');
      expect(hasStackDescendants(parent, [parent, child])).toBe(true);
    });

    test('a leaf child (isStacked, no children of its own) does not count', () => {
      const parent = smr(1, 'feat-a', 'master');
      const child = smr(2, 'feat-b', 'feat-a');
      expect(child.isStacked).toBe(true);
      expect(hasStackDescendants(child, [parent, child])).toBe(false);
    });

    test('a standalone MR (no parent, no child) does not count', () => {
      const solo = smr(1, 'feat-a', 'master');
      expect(hasStackDescendants(solo, [solo])).toBe(false);
    });

    test('a middle-of-chain MR with its own child counts', () => {
      const root = smr(1, 'l1', 'master');
      const middle = smr(2, 'l2', 'l1');
      const leaf = smr(3, 'l3', 'l2');
      const mrs = [root, middle, leaf];
      expect(hasStackDescendants(middle, mrs)).toBe(true);
      expect(hasStackDescendants(leaf, mrs)).toBe(false);
    });
  });

  describe('resolveStandDownTarget', () => {
    test('unknown MR: 400', () => {
      const solo = smr(1, 'feat-a', 'master');
      expect(resolveStandDownTarget('https://x/nope', [solo], 'alice')).toEqual(
        { ok: false, status: 400, error: 'unknown MR "https://x/nope"' }
      );
    });

    test("someone else's MR: 403, even though the URL resolves", () => {
      const theirs = mr({
        iid: 1,
        webUrl: url(1),
        sourceBranch: 'feat-a',
        targetBranch: 'master',
        isStacked: false,
        author: { id: 'x', username: 'bob', name: 'Bob', avatarUrl: null },
      } as any);
      expect(resolveStandDownTarget(url(1), [theirs], 'alice')).toEqual({
        ok: false,
        status: 403,
        error: 'not your MR',
      });
    });

    test('a GitHub board refuses in PR words', () => {
      const solo = smr(1, 'feat-a', 'master');
      expect(
        resolveStandDownTarget('https://x/nope', [solo], 'alice', 'github')
      ).toEqual({
        ok: false,
        status: 400,
        error: 'unknown PR "https://x/nope"',
      });
      expect(resolveStandDownTarget(url(1), [solo], 'all', 'github')).toEqual({
        ok: false,
        status: 403,
        error: 'not your PR',
      });
    });

    test('own MR with no descendants: ok, empty descendants list', () => {
      const solo = smr(1, 'feat-a', 'master');
      const result = resolveStandDownTarget(url(1), [solo], 'alice');
      expect(result).toEqual({ ok: true, mr: solo, descendants: [] });
    });

    test('own MR with descendants: ok, descendants populated (whole stack)', () => {
      const parent = smr(1, 'feat-a', 'master');
      const child = smr(2, 'feat-b', 'feat-a');
      const grandchild = smr(3, 'feat-c', 'feat-b');
      const mrs = [parent, child, grandchild];
      const result = resolveStandDownTarget(url(1), mrs, 'alice');
      expect(result.ok).toBe(true);
      expect(
        (result as { descendants: typeof mrs }).descendants.map(m => m.iid)
      ).toEqual([2, 3]);
    });

    test('an "all" board (no single owner) always refuses -- never a real username', () => {
      const solo = smr(1, 'feat-a', 'master');
      expect(resolveStandDownTarget(url(1), [solo], 'all')).toEqual({
        ok: false,
        status: 403,
        error: 'not your MR',
      });
    });
  });

  describe('descendantsOf', () => {
    test('a root returns every descendant at every depth, nearest first', () => {
      const root = smr(1, 'l1', 'master');
      const middle = smr(2, 'l2', 'l1');
      const leaf = smr(3, 'l3', 'l2');
      const mrs = [root, middle, leaf];
      expect(descendantsOf(root, mrs).map(m => m.iid)).toEqual([2, 3]);
    });

    test('a leaf has no descendants', () => {
      const root = smr(1, 'l1', 'master');
      const leaf = smr(2, 'l2', 'l1');
      expect(descendantsOf(leaf, [root, leaf])).toEqual([]);
    });

    test("siblings are not one another's descendants", () => {
      const root = smr(1, 'l1', 'master');
      const a = smr(2, 'l2a', 'l1');
      const b = smr(3, 'l2b', 'l1');
      const mrs = [root, a, b];
      expect(descendantsOf(a, mrs)).toEqual([]);
      expect(
        descendantsOf(root, mrs)
          .map(m => m.iid)
          .sort()
      ).toEqual([2, 3]);
    });
  });
});

test('dataAgeLabel: fresh, stale, unknown', () => {
  const now = Date.parse('2026-07-29T15:00:00Z');
  expect(dataAgeLabel(now - 60_000, now).stale).toBe(false);
  expect(dataAgeLabel(now - 11 * 60_000, now).stale).toBe(true);
  expect(dataAgeLabel(null, now)).toEqual({
    text: 'data age unknown',
    clock: null,
    stale: true,
  });
});

test('dataAgeLabel: exposes the sync clock on its own', () => {
  const at = new Date(2026, 6, 29, 9, 5).getTime();
  expect(dataAgeLabel(at, at)).toEqual({
    text: 'data as of 9:05',
    clock: '9:05',
    stale: false,
  });
});

test('dataAgeLabel: epoch-zero syncedAt (cold shell record) reads as unknown, not 1:00', () => {
  const now = Date.parse('2026-07-29T15:00:00Z');
  expect(dataAgeLabel(0, now)).toEqual({
    text: 'data age unknown',
    clock: null,
    stale: true,
  });
});

describe('tabDimsEmpty', () => {
  test('an authors tab keeps everyone at full strength by default', () => {
    expect(tabDimsEmpty({ source: { kind: 'authors' } })).toBe(false);
  });
  test('every other kind fades empty members by default', () => {
    expect(tabDimsEmpty({ source: { kind: 'codeowners', section: 'x' } })).toBe(
      true
    );
    expect(tabDimsEmpty({ source: { kind: 'needs-me' } })).toBe(true);
  });
  test("the tab's own dimEmpty wins", () => {
    expect(tabDimsEmpty({ source: { kind: 'authors' }, dimEmpty: true })).toBe(
      true
    );
  });
});

describe('oldestFirst', () => {
  test('oldest last activity (updatedAt) first, nulls last', () => {
    const list = [
      mr({ iid: 1, updatedAt: '2026-07-05T00:00:00Z' }),
      mr({ iid: 2, updatedAt: null }),
      mr({ iid: 3, updatedAt: '2026-07-01T00:00:00Z' }),
    ];
    expect(oldestFirst(list).map(m => m.iid)).toEqual([3, 1, 2]);
  });

  test('does not mutate input', () => {
    const list = [
      mr({ iid: 1, updatedAt: '2026-07-05T00:00:00Z' }),
      mr({ iid: 2, updatedAt: '2026-07-01T00:00:00Z' }),
    ];
    oldestFirst(list);
    expect(list.map(m => m.iid)).toEqual([1, 2]);
  });
});

describe('arrangeGroups', () => {
  const bob = { id: 'y', username: 'bob', name: 'Bob', avatarUrl: null };
  const list = [
    mr({ iid: 1, updatedAt: '2026-07-05T00:00:00Z' }),
    mr({ iid: 2, author: bob, updatedAt: '2026-07-04T00:00:00Z' }),
    mr({ iid: 3, updatedAt: '2026-07-01T00:00:00Z' }),
  ];
  const at = Date.parse('2026-07-06T00:00:00Z');

  test("'none' keeps each group whole, rows oldest first", () => {
    const groups = arrangeGroups(list, 'status', 'none', [], at);
    expect(groups.every(g => g.sub === undefined)).toBe(true);
    expect(groups.flatMap(g => g.mrs.map(m => m.iid))).toEqual([3, 2, 1]);
  });

  test('a Sort grouping splits each group into labelled sub-groups', () => {
    const [group] = arrangeGroups(
      list,
      'status',
      'author',
      ['bob', 'alice'],
      at
    );
    expect(group!.sub!.map(p => [p.label, p.author])).toEqual([
      ['Bob', 'bob'],
      ['Alice', 'alice'],
    ]);
    expect(group!.sub![1]!.mrs.map(m => m.iid)).toEqual([3, 1]);
    expect(group!.mrs.map(m => m.iid)).toEqual([2, 3, 1]);
  });

  test('a stack stays in its root’s sub-group when the child’s age differs', () => {
    const parent = mr({
      iid: 1,
      webUrl: 'https://gitlab.com/acme/webapp/-/merge_requests/1',
      sourceBranch: 'feat-a',
      targetBranch: 'master',
      updatedAt: '2026-07-05T00:00:00Z',
    } as any);
    const child = mr({
      iid: 2,
      webUrl: 'https://gitlab.com/acme/webapp/-/merge_requests/2',
      sourceBranch: 'feat-b',
      targetBranch: 'feat-a',
      isStacked: true,
      updatedAt: '2026-06-01T00:00:00Z',
    } as any);
    const [group] = arrangeGroups([parent, child], 'status', 'age', [], at);
    expect(group!.sub!.map(p => p.mrs.map(m => m.iid).sort())).toEqual([
      [1, 2],
    ]);
  });

  test('a Sort matching the grouping splits nothing', () => {
    const groups = arrangeGroups(list, 'author', 'author', [], at);
    expect(groups.every(g => g.sub === undefined)).toBe(true);
  });
});

describe('sortKeysFor and effectiveSort', () => {
  const keys = ['age', 'author', 'status'] as const;
  test('offers none plus every other grouping', () => {
    expect(sortKeysFor('status', keys)).toEqual(['none', 'age', 'author']);
  });
  test('looking at one person, author is not offered and an author pick reads as age', () => {
    expect(sortKeysFor('status', keys, 'alice')).toEqual(['none', 'age']);
    expect(effectiveSort('author', 'status', keys, 'alice')).toBe('age');
    expect(effectiveSort('author', 'age', keys, 'alice')).toBe('none');
    expect(effectiveSort('author', 'status', keys, 'all')).toBe('author');
  });
  test('a Sort the tab does not offer falls back to none', () => {
    expect(effectiveSort('status', 'status', keys)).toBe('none');
    expect(effectiveSort('needs', 'status', keys)).toBe('none');
    expect(effectiveSort('author', 'status', keys)).toBe('author');
  });
});

const NOW = Date.parse('2026-07-13T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

describe('groupMRs stack cohesion', () => {
  const url = (iid: number, project = 'acme/webapp') =>
    `https://gitlab.com/${project}/-/merge_requests/${iid}`;
  const smr = (
    iid: number,
    source: string,
    target: string,
    extra: Record<string, unknown> = {}
  ) =>
    mr({
      iid,
      webUrl: url(iid),
      sourceBranch: source,
      targetBranch: target,
      isStacked: target !== 'master',
      ...extra,
    } as any);

  test("a child in another age bucket follows its parent's group", () => {
    const parent = smr(1, 'feat-a', 'master', { updatedAt: daysAgo(0) });
    const child = smr(2, 'feat-b', 'feat-a', { updatedAt: daysAgo(9) });
    const groups = groupMRs([parent, child], 'age', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['Today']);
    expect(groups[0]!.mrs.map(m => m.iid).sort()).toEqual([1, 2]);
  });

  test("a whole chain lands in the root's group, however deep", () => {
    const list = [
      smr(1, 'l1', 'master', { updatedAt: daysAgo(30) }),
      smr(2, 'l2', 'l1', { updatedAt: daysAgo(0) }),
      smr(3, 'l3', 'l2', { updatedAt: daysAgo(1) }),
    ];
    const groups = groupMRs(list, 'age', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['Older']);
    expect(groups[0]!.mrs.map(m => m.iid).sort()).toEqual([1, 2, 3]);
  });

  test('a child follows its parent across status buckets too', () => {
    const parent = smr(1, 'feat-a', 'master', {
      reviews: { given: 1, required: 1, isApproved: true },
    });
    const child = smr(2, 'feat-b', 'feat-a', {
      blockers: { hasConflicts: true },
    });
    const groups = groupMRs([parent, child], 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['approved']);
    expect(groups[0]!.mrs.map(m => m.iid).sort()).toEqual([1, 2]);
  });

  test("a cross-author stack renders under the root author's group", () => {
    const parent = smr(1, 'feat-a', 'master', {
      author: { username: 'alice', name: 'Alice' },
    });
    const child = smr(2, 'feat-b', 'feat-a', {
      author: { username: 'bob', name: 'Bob' },
    });
    const groups = groupMRs([parent, child], 'author', ['alice', 'bob'], NOW);
    expect(groups.map(g => g.label)).toEqual(['Alice']);
    expect(groups[0]!.mrs.map(m => m.iid).sort()).toEqual([1, 2]);
  });

  test('an orphaned child (parent out of view) stays in its own group', () => {
    const child = smr(2, 'feat-b', 'feat-a', { updatedAt: daysAgo(9) });
    const other = smr(3, 'feat-c', 'master', { updatedAt: daysAgo(0) });
    const groups = groupMRs([child, other], 'age', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['Today', 'Last week']);
  });

  test('a branch cycle never collapses or drops its members', () => {
    const a = smr(1, 'feat-a', 'feat-b', { updatedAt: daysAgo(0) });
    const b = smr(2, 'feat-b', 'feat-a', { updatedAt: daysAgo(9) });
    const groups = groupMRs([a, b], 'age', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['Today', 'Last week']);
    expect(
      groups
        .flatMap(g => g.mrs)
        .map(m => m.iid)
        .sort()
    ).toEqual([1, 2]);
  });
});

describe('groupMRs age', () => {
  test('buckets by last activity (updatedAt), by day then week, ordered', () => {
    const list = [
      mr({ iid: 1, updatedAt: daysAgo(0) }),
      mr({ iid: 2, updatedAt: daysAgo(1) }),
      mr({ iid: 3, updatedAt: daysAgo(3) }),
      mr({ iid: 4, updatedAt: daysAgo(9) }),
      mr({ iid: 5, updatedAt: daysAgo(30) }),
    ];
    const groups = groupMRs(list, 'age', [], NOW);
    expect(groups.map(g => g.label)).toEqual([
      'Today',
      'Yesterday',
      '3 days ago',
      'Last week',
      'Older',
    ]);
  });
});

describe('groupMRs author', () => {
  test('one group per member in config order, skips empty', () => {
    const list = [
      mr({ iid: 1, author: { username: 'bob', name: 'Bob' } as any }),
      mr({ iid: 2, author: { username: 'alice', name: 'Alice' } as any }),
    ];
    const groups = groupMRs(list, 'author', ['alice', 'bob', 'carol'], NOW);
    expect(groups.map(g => g.label)).toEqual(['Alice', 'Bob']);
  });
});

describe('groupMRs status', () => {
  test('mechanical blockers (conflicts/ci) do not form their own groups; MRs bucket by review state', () => {
    const list = [
      // conflicts but no review yet -> needs review, not a "conflicts" group
      mr({
        iid: 1,
        blockers: { hasConflicts: true } as any,
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }),
      // ci failing but approved -> still approved
      mr({
        iid: 2,
        blockers: { pipelineFailing: true } as any,
        reviews: { required: 2, given: 2, isApproved: true } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['needs review', 'approved']);
  });

  test('partial approvals fold into needs review', () => {
    const list = [
      mr({
        iid: 1,
        blockers: {} as any,
        reviews: { required: 2, given: 1, isApproved: false } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['needs review']);
  });

  test('commented: unresolved comments, no formal review, not approved', () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 3,
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['commented']);
  });

  test("changes requested: a reviewer's REQUESTED_CHANGES state buckets separately from comments", () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 3,
        reviews: {
          required: 2,
          given: 0,
          isApproved: false,
          reviewers: [{ reviewState: 'REQUESTED_CHANGES' }],
        } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['changes requested']);
  });

  test('approved outranks commented: approved MR with comments still buckets approved', () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 3,
        reviews: { required: 2, given: 2, isApproved: true } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['approved']);
  });

  test("all comments resolved, not approved: 'comments resolved', not 'needs review'", () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 0,
        threadSummary: { awaiting: 0, replied: 0, resolved: 3 },
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['comments resolved']);
  });

  test("no thread breakdown (never commented) stays 'needs review'", () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 0,
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['needs review']);
  });

  test("still some unresolved: stays 'commented', not 'comments resolved'", () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 2,
        threadSummary: { awaiting: 1, replied: 1, resolved: 4 },
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['commented']);
  });

  test('approved outranks all-resolved: approved MR with resolved threads buckets approved', () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 0,
        threadSummary: { awaiting: 0, replied: 0, resolved: 2 },
        reviews: { required: 2, given: 2, isApproved: true } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['approved']);
  });

  test('every assigned reviewer approved stays out of approved while a rule is short', () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 2,
        threadSummary: { awaiting: 0, replied: 0, resolved: 4 },
        reviews: {
          required: 2,
          given: 1,
          remaining: 1,
          isApproved: false,
          reviewers: [{ reviewState: 'APPROVED' }],
        } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['needs review']);
  });

  test('an approval that fills no rule slot keeps the conversation state', () => {
    const list = [
      mr({
        iid: 1,
        reviewerComments: 2,
        reviews: {
          required: 2,
          given: 1,
          remaining: 2,
          isApproved: false,
          reviewers: [{ reviewState: 'APPROVED' }],
        } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['commented']);
  });

  test('a reviewer still pending keeps a part-approved MR out of the approved bucket', () => {
    const list = [
      mr({
        iid: 1,
        reviews: {
          required: 2,
          given: 1,
          isApproved: false,
          reviewers: [
            { reviewState: 'APPROVED' },
            { reviewState: 'UNREVIEWED' },
          ],
        } as any,
      }),
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual(['needs review']);
  });

  test('review-state order, what to look at first: needs review, changes requested, commented, comments resolved, approved', () => {
    const list = [
      mr({
        iid: 1,
        blockers: {} as any,
        reviews: { required: 2, given: 2, isApproved: true } as any,
      }), // approved
      mr({
        iid: 2,
        reviewerComments: 2,
        blockers: {} as any,
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }), // commented
      mr({
        iid: 3,
        blockers: {} as any,
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }), // needs review
      mr({
        iid: 5,
        reviewerComments: 0,
        threadSummary: { awaiting: 0, replied: 0, resolved: 1 },
        blockers: {} as any,
        reviews: { required: 2, given: 0, isApproved: false } as any,
      }), // comments resolved
      mr({
        iid: 4,
        blockers: {} as any,
        reviews: {
          required: 2,
          given: 0,
          isApproved: false,
          reviewers: [{ reviewState: 'REQUESTED_CHANGES' }],
        } as any,
      }), // changes requested
    ];
    const groups = groupMRs(list, 'status', [], NOW);
    expect(groups.map(g => g.label)).toEqual([
      'needs review',
      'changes requested',
      'commented',
      'comments resolved',
      'approved',
    ]);
  });
});

describe('groupMRs review', () => {
  const reviewed = (iid: number, status?: string) =>
    mr({ iid, ...(status ? { review: { status } } : {}) } as any);

  test("buckets by app-initiated review status, most-active first; unlaunched fall to 'not reviewed'", () => {
    const list = [
      reviewed(1, 'done'),
      reviewed(2),
      reviewed(3, 'reviewing'),
      reviewed(4, 'error'),
      reviewed(5, 'queued'),
    ];
    const groups = groupMRs(list, 'review', [], NOW);
    expect(groups.map(g => g.label)).toEqual([
      'reviewing',
      'queued',
      'review ready',
      'review failed',
      'not reviewed',
    ]);
  });

  test('a standing hold groups as review held; one the MR has moved past is not reviewed', () => {
    const held = (iid: number, mrUpdated: string) =>
      mr({
        iid,
        updatedAt: mrUpdated,
        review: {
          status: 'held',
          updatedAt: Date.parse('2026-01-02T00:00:00Z'),
        },
      } as any);
    const groups = groupMRs(
      [held(1, '2026-01-01T00:00:00Z'), held(2, '2026-01-03T00:00:00Z')],
      'review',
      [],
      NOW
    );
    expect(groups.map(g => [g.label, g.mrs.map(m => m.iid)])).toEqual([
      ['review held', [1]],
      ['not reviewed', [2]],
    ]);
  });

  test('collapses MRs sharing a status into one group', () => {
    const list = [reviewed(1, 'done'), reviewed(2, 'done'), reviewed(3)];
    const groups = groupMRs(list, 'review', [], NOW);
    expect(groups.map(g => [g.label, g.mrs.length])).toEqual([
      ['review ready', 2],
      ['not reviewed', 1],
    ]);
  });
});

describe('parseViewState', () => {
  const members = ['alice', 'bob'];
  test('defaults when nothing provided', () => {
    expect(parseViewState('', null, members)).toEqual(DEFAULT_VIEW);
  });
  test('URL wins over localStorage', () => {
    expect(
      parseViewState(
        '?member=bob&group=status',
        { member: 'alice', sort: 'author' },
        members
      )
    ).toEqual({
      member: 'bob',
      group: 'status',
      sort: 'author',
      tab: '',
      off: DEFAULT_VIEW.off,
      ownOff: DEFAULT_VIEW.off,
    });
  });
  test('your own view keeps its stored Show picks apart from the rest', () => {
    const v = parseViewState(
      '?off=notPosted',
      { off: ['posted'], ownOff: ['authorTurn', 'posted'] } as any,
      members
    );
    expect(v.off).toEqual(['notPosted']);
    expect(v.ownOff).toEqual(['ready', 'authorTurn']);
  });
  test('with no stored own picks, your view starts from the shared ones', () => {
    expect(parseViewState('?off=myDrafts', null, members).ownOff).toEqual([
      'myDrafts',
    ]);
  });
  test('a pre-split sort value (oldest, progress) reads as the default', () => {
    expect(
      parseViewState('?sort=progress', { sort: 'oldest' } as never, members)
        .sort
    ).toBe(DEFAULT_VIEW.sort);
  });
  test('a legacy sort in the URL beats a stored split and reads as the default', () => {
    expect(
      parseViewState('?sort=oldest', { sort: 'author' }, members).sort
    ).toBe(DEFAULT_VIEW.sort);
  });
  test('ignores unknown member and invalid group/sort', () => {
    expect(
      parseViewState('?member=ghost&group=bogus&sort=bogus', null, members)
    ).toEqual(DEFAULT_VIEW);
  });

  test('uses defaultMember when no URL or stored value', () => {
    expect(parseViewState('', null, members, 'bob').member).toBe('bob');
  });

  test('falls back to all when defaultMember is not in the valid set', () => {
    expect(parseViewState('', null, members, 'ghost').member).toBe('all');
  });

  test('URL still wins over defaultMember', () => {
    expect(parseViewState('?member=alice', null, members, 'bob').member).toBe(
      'alice'
    );
  });

  test('stored value still wins over defaultMember', () => {
    expect(parseViewState('', { member: 'alice' }, members, 'bob').member).toBe(
      'alice'
    );
  });

  test('no validTabs known yet resolves tab to empty, matching DEFAULT_VIEW', () => {
    expect(parseViewState('?tab=q', null, members).tab).toBe('');
  });

  test('a known tab id from the URL wins', () => {
    expect(parseViewState('?tab=q', null, members, 'all', ['t', 'q']).tab).toBe(
      'q'
    );
  });

  test('an unknown tab id falls back to the first configured tab', () => {
    expect(
      parseViewState('?tab=zzz', null, members, 'all', ['t', 'q']).tab
    ).toBe('t');
  });

  test('no tab in the URL falls back to the first configured tab', () => {
    expect(parseViewState('', null, members, 'all', ['t', 'q']).tab).toBe('t');
  });

  test('off defaults to only Posted on', () => {
    expect(parseViewState('', null, members).off).toEqual([
      'notPosted',
      'authorTurn',
      'myDrafts',
    ]);
  });
  test('an empty off in the url means everything on', () => {
    expect(parseViewState('?off=', null, members).off).toEqual([]);
  });

  test('off: url wins, unknown items dropped', () => {
    expect(parseViewState('?off=notPosted,bogus', null, []).off).toEqual([
      'notPosted',
    ]);
  });
  test('legacy slack=posted and drafts=hide map onto off', () => {
    expect(parseViewState('?slack=posted&drafts=hide', null, []).off).toEqual([
      'notPosted',
      'myDrafts',
    ]);
    expect(parseViewState('', { slack: 'posted' } as any, []).off).toEqual([
      'notPosted',
    ]);
  });
  test('an explicit off param outranks legacy keys', () => {
    expect(
      parseViewState('?off=authorTurn&slack=posted', null, []).off
    ).toEqual(['authorTurn']);
  });
  test('stored off is honoured', () => {
    expect(parseViewState('', { off: ['myDrafts'] }, members).off).toEqual([
      'myDrafts',
    ]);
  });
});

describe('default grouping', () => {
  test('a board with nothing stored groups by status', () => {
    expect(parseViewState('', null, []).group).toBe('status');
  });
});

describe('groupOnLeavingSeat', () => {
  test('hands back the grouping you had before the seat tab', () => {
    expect(groupOnLeavingSeat('author')).toBe('author');
    expect(groupOnLeavingSeat('age')).toBe('age');
  });
  test('falls back to status with nothing remembered', () => {
    expect(groupOnLeavingSeat(null)).toBe('status');
  });
  test('never hands back the seat grouping or an unknown one', () => {
    expect(groupOnLeavingSeat('needs')).toBe('status');
    expect(groupOnLeavingSeat('bogus')).toBe('status');
  });
});

describe('serializeViewState', () => {
  test('omits defaults', () => {
    expect(serializeViewState(DEFAULT_VIEW)).toBe('');
  });
  test('includes non-defaults', () => {
    expect(
      serializeViewState({ ...DEFAULT_VIEW, member: 'bob', group: 'age' })
    ).toBe('?member=bob&group=age');
  });
  test('includes a set tab, even a first-tab id', () => {
    expect(serializeViewState({ ...DEFAULT_VIEW, tab: 'team' })).toBe(
      '?tab=team'
    );
  });
  test('everything on serializes as an empty off', () => {
    expect(serializeViewState({ ...DEFAULT_VIEW, off: [] })).toBe('?off=');
  });
  test('off serializes in canonical order and drops when default', () => {
    expect(
      serializeViewState({ ...DEFAULT_VIEW, off: ['myDrafts', 'notPosted'] })
    ).toBe('?off=notPosted%2CmyDrafts');
    expect(serializeViewState(DEFAULT_VIEW)).toBe('');
  });
});

describe('activeOff', () => {
  const v = { off: ['notPosted' as const], ownOff: ['ready' as const] };
  test('your own roster entry uses your own picks', () => {
    expect(activeOff({ ...v, member: 'Alice' }, 'alice')).toEqual(['ready']);
    expect(isOwnView({ member: 'alice' }, 'alice')).toBe(true);
  });
  test('All and teammates share the other picks', () => {
    expect(activeOff({ ...v, member: 'all' }, 'alice')).toEqual(['notPosted']);
    expect(activeOff({ ...v, member: 'bob' }, 'alice')).toEqual(['notPosted']);
    expect(activeOff({ ...v, member: 'alice' }, null)).toEqual(['notPosted']);
  });
});

describe('isPeered', () => {
  test('peered only when listed, never before the list loads', () => {
    expect(isPeered('grace', ['grace', 'bob'])).toBe(true);
    expect(isPeered('dana', ['grace'])).toBe(false);
    expect(isPeered('grace', null)).toBe(false);
  });
  test('comparison is canonical: case and padding do not hide a peer', () => {
    expect(isPeered('Grace ', ['grace'])).toBe(true);
  });
});

describe('ageText', () => {
  test('minutes under an hour, hours and minutes from an hour', () => {
    expect(ageText(0)).toBe('0m');
    expect(ageText(59 * 60_000 + 59_000)).toBe('59m');
    expect(ageText(60 * 60_000)).toBe('1h 0m');
    expect(ageText(103 * 60_000)).toBe('1h 43m');
    expect(ageText(25 * 60 * 60_000 + 3 * 60_000)).toBe('25h 3m');
  });

  test('a negative age (clock skew) reads as 0m', () => {
    expect(ageText(-5 * 60_000)).toBe('0m');
  });
});

describe('freshnessBanner', () => {
  // Local-time constructor, so the clock labels hold in any TZ.
  const at = (h: number, m: number) => new Date(2026, 8, 22, h, m).getTime();
  const now = at(16, 11);
  const timeout: BoardSyncError = {
    since: at(14, 31),
    lastAt: at(16, 5),
    kind: 'timeout',
    message: 'GraphQL errors: Timeout on MergeRequest.id',
    projects: 1,
  };
  const base = {
    fetchError: null,
    dataSyncedAt: at(14, 28),
    syncError: null,
    now,
  };

  test('fresh data: no banner, even with a sync error on record', () => {
    expect(freshnessBanner({ ...base, dataSyncedAt: at(16, 9) })).toBeNull();
    expect(
      freshnessBanner({ ...base, dataSyncedAt: at(16, 9), syncError: timeout })
    ).toBeNull();
  });

  test('stale data with a sync error names the cause; past 30 minutes it is bad', () => {
    expect(freshnessBanner({ ...base, syncError: timeout })).toEqual({
      text: '⚠ GitLab timing out since 14:31... board data is 1h 43m old (as of 14:28)',
      intent: 'bad',
      title: 'GraphQL errors: Timeout on MergeRequest.id',
    });
  });

  test('stale data without a cause is a warn up to 30 minutes', () => {
    expect(freshnessBanner({ ...base, dataSyncedAt: at(15, 56) })).toEqual({
      text: '⚠ board data is 15m old (as of 15:56)... rt sync is behind',
      intent: 'warn',
    });
  });

  test('thresholds: 10m exactly is fresh, 30m exactly is still warn, 31m is bad', () => {
    expect(
      freshnessBanner({ ...base, dataSyncedAt: now - 10 * 60_000 })
    ).toBeNull();
    expect(
      freshnessBanner({ ...base, dataSyncedAt: now - 30 * 60_000 })!.intent
    ).toBe('warn');
    expect(
      freshnessBanner({ ...base, dataSyncedAt: now - 31 * 60_000 })!.intent
    ).toBe('bad');
  });

  test('each kind has its own wording', () => {
    const text = (kind: BoardSyncError['kind']) =>
      freshnessBanner({ ...base, syncError: { ...timeout, kind } })!.text;
    expect(text('server-error')).toStartWith(
      '⚠ GitLab returning server errors since 14:31'
    );
    expect(text('rate-limited')).toStartWith(
      '⚠ GitLab rate-limiting rt since 14:31'
    );
    expect(text('auth')).toStartWith(
      "⚠ GitLab rejecting rt's token since 14:31"
    );
    expect(text('other')).toStartWith('⚠ GitLab sync failing since 14:31');
  });

  test("a GitHub board's sync error names GitHub", () => {
    expect(
      freshnessBanner({ ...base, syncError: timeout, forge: 'github' })!.text
    ).toStartWith('⚠ GitHub timing out since 14:31');
  });

  test('auth is bad even while the data is only 15 minutes old', () => {
    expect(
      freshnessBanner({
        ...base,
        dataSyncedAt: at(15, 56),
        syncError: { ...timeout, kind: 'auth' },
      })!.intent
    ).toBe('bad');
  });

  test('unknown data age with a sync error still shows, escalating from since', () => {
    expect(
      freshnessBanner({
        ...base,
        dataSyncedAt: null,
        syncError: { ...timeout, since: at(16, 0) },
      })
    ).toEqual({
      text: '⚠ GitLab timing out since 16:00',
      intent: 'warn',
      title: 'GraphQL errors: Timeout on MergeRequest.id',
    });
    expect(
      freshnessBanner({ ...base, dataSyncedAt: 0, syncError: timeout })!.intent
    ).toBe('bad');
  });

  test('unknown data age and no sync error: no banner (the footer covers it)', () => {
    expect(freshnessBanner({ ...base, dataSyncedAt: null })).toBeNull();
  });

  test("the board's own refresh failure outranks everything and is always bad", () => {
    expect(
      freshnessBanner({
        ...base,
        fetchError: 'g/p: daemon unreachable',
        dataSyncedAt: at(16, 9),
        syncError: timeout,
      })
    ).toEqual({
      text: "⚠ board can't refresh... data is 2m old (as of 16:09)",
      intent: 'bad',
      title: 'g/p: daemon unreachable',
    });
    expect(
      freshnessBanner({ ...base, fetchError: 'x', dataSyncedAt: null })!.text
    ).toBe("⚠ board can't refresh");
  });

  test('several failing projects are counted in the tooltip', () => {
    expect(
      freshnessBanner({ ...base, syncError: { ...timeout, projects: 3 } })!
        .title
    ).toBe('GraphQL errors: Timeout on MergeRequest.id (3 projects failing)');
  });

  test('a syncedAt ahead of the board clock reads as fresh', () => {
    expect(freshnessBanner({ ...base, dataSyncedAt: at(16, 20) })).toBeNull();
  });

  test('a missing syncError key (older server) falls back to the age-only banner', () => {
    expect(
      freshnessBanner({ fetchError: null, dataSyncedAt: at(14, 28), now })!.text
    ).toBe('⚠ board data is 1h 43m old (as of 14:28)... rt sync is behind');
  });
});

describe('approvalSlots', () => {
  test('pairs filled and required slots for a known count', () => {
    expect(
      approvalSlots(
        mr({ reviews: { required: 2, given: 1, remaining: 1 } as never })
      )
    ).toEqual({ filled: 1, required: 2 });
  });

  test('returns null for an unknown count', () => {
    expect(
      approvalSlots(
        mr({ reviews: { required: null, given: 0, remaining: 0 } as never })
      )
    ).toBeNull();
  });
});

describe('the Ready Show item', () => {
  const labelled = served(
    mr({ iid: 21, labels: ['ready-for-review'] } as any),
    {
      ready: 'ready-for-review label',
    }
  );
  const plain = served(mr({ iid: 22, labels: [] } as any));
  const posted = served(
    mr({
      iid: 23,
      slack: { status: 'found', reactions: [], posted: true },
    } as any)
  );

  test('a row is ready when its code gives a reason, whatever its fields say', () => {
    expect(matchesShowItem(labelled, 'ready')).toBe(true);
    expect(matchesShowItem(plain, 'ready')).toBe(false);
    expect(
      matchesShowItem(
        { ...posted, code: { ...posted.code, ready: null } },
        'ready'
      )
    ).toBe(false);
  });
  test('the built-in check counts a team Slack post, as Posted was', () => {
    expect(matchesShowItem(posted, 'ready')).toBe(true);
  });
  test('the default picks keep a ready row and hide one that is not', () => {
    const r = filterByShow([labelled, plain], DEFAULT_VIEW.off, [
      'ready',
      'notPosted',
    ]);
    expect(r.rows.map(m => m.iid)).toEqual([21]);
    expect(r.counts.ready).toBe(1);
    expect(r.counts.notPosted).toBe(1);
  });
  test('Not ready is the complement of Ready', () => {
    for (const row of [labelled, plain, posted])
      expect(matchesShowItem(row, 'notPosted')).toBe(
        !matchesShowItem(row, 'ready')
      );
  });
  test('a stored posted pick maps to ready', () => {
    const v = parseViewState(
      '',
      { off: ['posted', 'myDrafts'], ownOff: ['posted'] } as any,
      []
    );
    expect(v.off).toEqual(['ready', 'myDrafts']);
    expect(v.ownOff).toEqual(['ready']);
  });
  test('a posted pick in the URL maps to ready', () => {
    expect(parseViewState('?off=posted', null, []).off).toEqual(['ready']);
  });
  test('stored tab picks map posted to ready', () => {
    const picks = parseTabPicks({
      t: { member: 'all', off: ['posted', 'myDrafts'], ownOff: ['posted'] },
    });
    expect(picks.t).toEqual({
      member: 'all',
      off: ['ready', 'myDrafts'],
      ownOff: ['ready'],
    });
  });
  test('Ready and Not ready are offered when the ready check can match, and neither when it cannot', () => {
    const base = { seatTab: false, seat: 'alice', member: 'all' };
    const can = offeredShowItems({ ...base, readyCanMatch: true });
    expect(can).toContain('ready');
    expect(can).toContain('notPosted');
    const cannot = offeredShowItems({ ...base, readyCanMatch: false });
    expect(cannot).not.toContain('ready');
    expect(cannot).not.toContain('notPosted');
  });
  test('with neither offered, the default picks hide no unready row', () => {
    const offered = offeredShowItems({
      seatTab: false,
      seat: 'alice',
      member: 'all',
      readyCanMatch: false,
    });
    const r = filterByShow(
      [labelled, plain, posted],
      DEFAULT_VIEW.off,
      offered
    );
    expect(r.rows).toHaveLength(3);
  });
});
