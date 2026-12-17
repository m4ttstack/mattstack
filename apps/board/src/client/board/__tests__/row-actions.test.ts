import { expect, test } from 'bun:test';

import { NO_CODE } from '../../../code/types.ts';
import { SEAT_HINT, SEAT_UNVERIFIED_HINT } from '../format.ts';
import { bulkActions, rowActions } from '../row-actions.ts';
import {
  actionEnvOf,
  busyEnv,
  failedEnv,
  failedLanes,
  ghOwnIdle,
  mrx,
  ownBusy,
  ownEnv,
  ownIdle,
  teammateReviewed,
} from './menu-fixtures.ts';
import { MENU_STATES } from './menu-states.ts';

const keys = (mr: typeof ownIdle, env: typeof ownEnv) =>
  rowActions(mr, actionEnvOf(env, mr)).map(a => a.key);

const sections = (mr: typeof ownIdle, env: typeof ownEnv) =>
  rowActions(mr, actionEnvOf(env, mr)).map(a => `${a.section}:${a.key}`);

test('an idle own MR: every action, by section, in menu order', () => {
  expect(sections(ownIdle, ownEnv)).toEqual([
    'top:post-slack',
    'agent:respond',
    'agent:rebase',
    'agent:request-review',
    'sessions:review',
    'gitlab:merge',
    'gitlab:setAutoMerge',
    'gitlab:mark-draft',
    'gitlab:open-gitlab',
    'gitlab:refresh-mr',
    'slack:open-slack-post',
    'slack:copy',
    'more:note',
    'more:stand-down',
  ]);
});

test('help comes last, only while there is someone to ask, named for the forge', () => {
  const help = (mr: typeof ownIdle) =>
    rowActions(mr, { ...actionEnvOf(ownEnv, mr), help: true }).at(-1)!;
  expect(help(ownIdle)).toMatchObject({
    section: 'help',
    key: 'help',
    label: 'need help with this MR?',
    request: { kind: 'help' },
  });
  expect(help(ghOwnIdle).label).toBe('need help with this PR?');
  expect(keys(ownIdle, ownEnv)).not.toContain('help');
  expect(
    bulkActions([ownIdle, teammateReviewed], {
      ...actionEnvOf(ownEnv, ownIdle),
      help: true,
    } as never).map(a => a.key)
  ).not.toContain('help');
});

test('the flock flyout: resume and saved commands join once /flock/menu answers, each with its own glyph', () => {
  const rows = rowActions(ownIdle, {
    ...actionEnvOf(ownEnv, ownIdle),
    flock: {
      installed: true,
      tree: null,
      resume: { livePane: null, worktreeGone: true },
      commands: [
        { label: 'runner', command: 'rt runner', icon: 'rt' },
        { label: 'tests', command: 'bun run test' },
      ],
    },
  }).filter(a => a.section === 'flock');
  expect(
    rows.map(a => [a.label, a.glyph, a.hint ?? a.blocked ?? null])
  ).toEqual([
    ['shell', { kind: 'menu', name: 'shell' }, 'creates a worktree'],
    ['claude', { kind: 'agent' }, 'creates a worktree'],
    [
      'resume work session',
      { kind: 'menu', name: 'resume' },
      "the session's worktree is gone",
    ],
    ['runner', { kind: 'rt' }, 'creates a worktree'],
    ['tests', { kind: 'menu', name: 'command' }, 'creates a worktree'],
  ]);
});

test('no flock rows until /flock/menu answers, and none without Flock installed', () => {
  const flockKeys = (flock?: Parameters<typeof rowActions>[1]['flock']) =>
    rowActions(ownIdle, { ...actionEnvOf(ownEnv, ownIdle), flock })
      .filter(a => a.section === 'flock')
      .map(a => a.key);
  expect(flockKeys(undefined)).toEqual([]);
  expect(
    flockKeys({
      installed: false,
      tree: null,
      resume: null,
      commands: [],
    })
  ).toEqual([]);
  expect(
    flockKeys({ installed: true, tree: '/t', resume: null, commands: [] })
  ).toEqual(['flock-shell', 'flock-claude']);
});

test('a teammate MR offers no flock rows', () => {
  expect(
    sections(teammateReviewed, ownEnv).filter(k => k.startsWith('flock:'))
  ).toEqual([]);
});

test('an idle own MR blocks what its state cannot run, and hides session rows with nothing to act on', () => {
  const blocked = Object.fromEntries(
    rowActions(ownIdle, actionEnvOf(ownEnv, ownIdle))
      .filter(a => a.blocked)
      .map(a => [a.key, a.blocked])
  );
  expect(blocked).toEqual({ 'open-slack-post': 'no thread' });
});

test("a teammate's reviewed MR with a found thread", () => {
  expect(sections(teammateReviewed, ownEnv)).toEqual([
    'agent:re-review',
    'agent:ask-respond',
    'sessions:review',
    'sessions:resume-review',
    'sessions:view-review',
    'gitlab:open-gitlab',
    'gitlab:refresh-mr',
    'slack:react-eyes',
    'slack:react-speech_balloon',
    'slack:unreact-white_check_mark',
    'slack:open-slack-post',
    'slack:copy',
    'more:note',
  ]);
});

test('a remote board drops local-only rows and says why', () => {
  const actions = rowActions(
    ownIdle,
    actionEnvOf({ ...ownEnv, local: false }, ownIdle)
  );
  expect(actions.map(a => `${a.section}:${a.key}`)).toEqual([
    'agent:local-hint',
    'gitlab:open-gitlab',
    'slack:copy',
    'more:note',
  ]);
  expect(actions[0]?.blocked).toBe('need a local board');
});

test('on an own MR, follow-up review and review both sit under sessions', () => {
  // Reviewed only on GitLab: a plain review, nothing to confirm.
  const mr = MENU_STATES['own broken']!.mr;
  const actions = rowActions(mr, actionEnvOf(ownEnv, mr));
  expect(actions.find(a => a.key === 're-review')?.section).toBe('sessions');
  const fresh = actions.find(a => a.key === 'review');
  expect(fresh?.section).toBe('sessions');
  expect(fresh?.label).toBe('review');
  expect(fresh?.redo).toBeUndefined();
  // The board's own finished review: redo, which asks first.
  const done = { ...mr, review: { status: 'done' as const } };
  const redo = rowActions(done, actionEnvOf(ownEnv, done)).find(
    a => a.key === 'review'
  );
  expect(redo).toMatchObject({ label: 'redo review', redo: 'review' });
});

test("a teammate's MR someone else reviewed offers a plain review, no follow-up", () => {
  const mr = mrx(1430, {
    author: { username: 'kim', name: 'Kim' },
    reviews: {
      isApproved: false,
      required: 4,
      given: 1,
      approvedBy: [
        {
          id: 'gitlab:fabian',
          username: 'fabian',
          name: 'Fabian',
          avatarUrl: null,
        },
      ],
      reviewers: [],
    },
  });
  const actions = rowActions(mr, actionEnvOf(ownEnv, mr));
  expect(actions.find(a => a.key === 're-review')).toBeUndefined();
  expect(actions.find(a => a.key === 'review')).toMatchObject({
    section: 'agent',
    label: 'review',
  });
  const mine = {
    ...mr,
    reviews: {
      ...mr.reviews,
      approvedBy: [
        { id: 'gitlab:pat', username: 'pat', name: 'Pat', avatarUrl: null },
      ],
    },
  };
  expect(
    rowActions(mine, actionEnvOf(ownEnv, mine)).find(a => a.key === 're-review')
      ?.section
  ).toBe('agent');
});

test('each lane shows exactly one primary row in agent, in every state; an own MR keeps only a running review there', () => {
  const REVIEW = new Set(['review', 're-review', 'focus-review']);
  const RESPOND = new Set(['respond', 'focus-respond']);
  for (const [name, { mr, env }] of Object.entries(MENU_STATES)) {
    if (env.local === false) continue;
    const agent = rowActions(mr, actionEnvOf(env, mr)).filter(
      a => a.section === 'agent'
    );
    const own = env.self !== null && mr.author.username === env.self;
    const reviewRows = agent.filter(a => REVIEW.has(a.key));
    if (own)
      expect([name, reviewRows.every(a => a.key === 'focus-review')]).toEqual([
        name,
        true,
      ]);
    else expect([name, reviewRows.length]).toEqual([name, 1]);
    expect([name, agent.filter(a => RESPOND.has(a.key)).length]).toEqual([
      name,
      own ? 1 : 0,
    ]);
  }
});

test('every blocked row carries a reason', () => {
  for (const { mr, env } of Object.values(MENU_STATES))
    for (const a of rowActions(mr, actionEnvOf(env, mr)))
      if ('blocked' in a)
        expect(typeof a.blocked === 'string' && a.blocked.length > 0).toBe(
          true
        );
});

test('a draft blocks merge and auto-merge, and offers set to ready', () => {
  const mr = MENU_STATES['own draft']!.mr;
  const by = Object.fromEntries(
    rowActions(mr, actionEnvOf(ownEnv, mr)).map(a => [a.key, a])
  );
  expect(by.merge?.blocked).toBe('draft');
  expect(by.setAutoMerge?.blocked).toBe('draft');
  expect(by['set-ready']?.blocked).toBeUndefined();
  expect(by.rebase).toBeUndefined();
});

test('a draft with auto-merge armed offers cancel auto-merge, unblocked', () => {
  const armedDraft = mrx(1418, {
    isDraft: true,
    mergeButton: { visible: false, disabled: false, loading: false },
    autoMergeButton: { visible: false, isActive: true },
  });
  const by = Object.fromEntries(
    rowActions(armedDraft, actionEnvOf(ownEnv, armedDraft)).map(a => [a.key, a])
  );
  expect(by.setAutoMerge).toBeUndefined();
  expect(by.cancelAutoMerge).toBeDefined();
  expect(by.cancelAutoMerge?.blocked).toBeUndefined();
  expect(by.merge?.blocked).toBe('draft');

  const armed = mrx(1419, {
    autoMergeButton: { visible: true, isActive: true },
  });
  const bulk = bulkActions(
    [armed, armedDraft],
    actionEnvOf(ownEnv, armed)
  ).find(e => e.key === 'cancelAutoMerge');
  expect(bulk?.targets.map(t => t.iid)).toEqual([1419, 1418]);
});

test('a running merge and rebase say so', () => {
  const mr = mrx(1418, {
    mergeButton: { visible: true, disabled: true, loading: true },
    rebaseButton: { visible: true, loading: true },
    autoMergeButton: { visible: true, isActive: false },
  });
  const by = Object.fromEntries(
    rowActions(mr, actionEnvOf(ownEnv, mr)).map(a => [a.key, a])
  );
  expect(by.merge?.blocked).toBe('merging');
  expect(by.rebase?.blocked).toBe('rebasing');
});

test('merge and auto-merge stay blocked while glance hides their buttons', () => {
  const mr = mrx(1418, {
    mergeButton: { visible: false, disabled: false, loading: false },
    autoMergeButton: { visible: false, isActive: false },
  });
  const by = Object.fromEntries(
    rowActions(mr, actionEnvOf(ownEnv, mr)).map(a => [a.key, a])
  );
  expect(by.merge?.blocked).toBe('not mergeable yet');
  expect(by.setAutoMerge?.blocked).toBe('not mergeable yet');
});

test("gitlab rows follow glance's buttons", () => {
  const armed = mrx(1418, {
    autoMergeButton: { visible: true, isActive: true },
  });
  const armedKeys = rowActions(armed, actionEnvOf(ownEnv, armed)).map(
    a => a.key
  );
  expect(armedKeys).toContain('cancelAutoMerge');
  expect(armedKeys).not.toContain('setAutoMerge');
  const raised = mrx(1418, {
    mergeButton: { visible: true, disabled: true, loading: false },
    statusDetail: 'ci_still_running',
    rebaseButton: { visible: true, loading: false },
    behindTarget: 0,
  });
  const by = Object.fromEntries(
    rowActions(raised, actionEnvOf(ownEnv, raised)).map(a => [a.key, a])
  );
  expect(by.rebase).toBeDefined();
  expect(by.rebase?.blocked).toBeUndefined();
  expect(by.merge?.blocked).toBe('pipeline running');
});

test('a null behind count alone offers no rebase', () => {
  const mr = mrx(1418, { behindTarget: null });
  expect(keys(mr, ownEnv)).not.toContain('rebase');
});

test('auto-doctor ignore is blocked when triage is off and no doctor runs', () => {
  const off = rowActions(
    ownIdle,
    actionEnvOf({ ...ownEnv, triageEnabled: false }, ownIdle)
  );
  expect(off.find(a => a.key === 'stand-down')?.blocked).toBe(
    'auto-doctor is off'
  );
  const running = mrx(1418, { doctor: { status: 'diagnosing' } });
  const live = rowActions(
    running,
    actionEnvOf({ ...ownEnv, triageEnabled: false }, running)
  );
  expect(live.find(a => a.key === 'stand-down')?.blocked).toBeUndefined();
  const unknown = rowActions(ownIdle, actionEnvOf(ownEnv, ownIdle));
  expect(unknown.find(a => a.key === 'stand-down')?.blocked).toBeUndefined();
  const stood = mrx(1418, { standDown: true });
  const reenable = rowActions(
    stood,
    actionEnvOf({ ...ownEnv, triageEnabled: false }, stood)
  );
  expect(reenable.find(a => a.key === 'stand-down')?.blocked).toBeUndefined();
});

test("a teammate's MR without my commented review blocks the respond ask", () => {
  const mr = MENU_STATES['teammate fresh']!.mr;
  const ask = rowActions(mr, actionEnvOf(ownEnv, mr)).find(
    a => a.key === 'ask-respond'
  );
  expect(ask?.label).toBe("ask Kim's agent to respond");
  expect(ask?.blocked).toBe('no finished review with comments');
});

test('the respond ask names an author whose board takes no asks', () => {
  const ask = rowActions(
    teammateReviewed,
    actionEnvOf({ ...ownEnv, peers: ['pat'] }, teammateReviewed)
  ).find(a => a.key === 'ask-respond');
  expect(ask?.blocked).toBe("author's board isn't taking asks");
});

test('an outstanding ask blocks request review and leaves no re-review placeholder', () => {
  const mr = mrx(1418, {
    sentNudge: { display: 'requested', reviewer: 'kim' },
  });
  const by = Object.fromEntries(
    rowActions(mr, actionEnvOf(ownEnv, mr)).map(a => [a.key, a])
  );
  expect(by['request-review']?.blocked).toBe('ask already sent');
  expect(by['nudge-none']).toBeUndefined();
});

test('a teammate respond report and a live teammate lane error stay reachable', () => {
  const mr = mrx(1430, {
    author: { username: 'kim', name: 'Kim' },
    respond: { status: 'error', reportReady: true },
    doctor: { status: 'error' },
  });
  const keys = rowActions(mr, actionEnvOf(ownEnv, mr)).map(a => a.key);
  expect(keys).toContain('view-respond');
  expect(keys).toContain('dismiss-respond');
  expect(keys).toContain('dismiss-doctor');
});

test('the bulk menu never targets a blocked row and keeps its three headings', () => {
  const draft = MENU_STATES['own draft']!.mr;
  const inSlack = {
    ...ownIdle,
    slack: { status: 'found' as const, reactions: [], posted: true },
  };
  const entries = bulkActions([inSlack, draft], actionEnvOf(ownEnv, inSlack));
  expect(entries.some(e => e.key === 'setAutoMerge')).toBe(false);
  expect(new Set(entries.map(e => e.section))).toEqual(
    new Set(['agent', 'gitlab', 'slack'])
  );
});

test('only the bulk-capable actions carry a bulk label', () => {
  const bulk = Object.fromEntries(
    rowActions(ownIdle, actionEnvOf(ownEnv, ownIdle))
      .filter(a => a.bulk)
      .map(a => [a.key, a.bulk])
  );
  expect(bulk).toEqual({
    review: 'review',
    'request-review': 'request review from…',
    merge: 'merge',
    rebase: 'rebase',
    setAutoMerge: 'set auto-merge',
    'mark-draft': 'mark as draft',
  });
});

test('running lanes focus their pane and carry no note or bulk', () => {
  const actions = rowActions(ownBusy, actionEnvOf(busyEnv, ownBusy));
  const focusReview = actions.find(a => a.key === 'focus-review');
  expect(focusReview?.request).toEqual({
    kind: 'launch',
    flow: 'review',
    intent: 'focus',
  });
  expect(focusReview?.notable).toBeUndefined();
  expect(focusReview?.bulk).toBeUndefined();
  // The response's pane is gone: a redo, not a focus that would refuse.
  expect(actions.find(a => a.key === 'focus-respond')).toBeUndefined();
  expect(actions.find(a => a.key === 'respond')).toMatchObject({
    label: 'redo response',
    redo: 'respond',
    request: { kind: 'launch', flow: 'respond' },
  });
  expect(actions.find(a => a.key === 'doctor')).toMatchObject({
    label: 'call doctor',
    lane: 'doctor',
    notable: true,
    bulk: 'call doctor',
    request: { kind: 'launch', flow: 'doctor' },
  });
  expect(actions.find(a => a.key === 'stand-down')?.label).toBe(
    'auto-doctor: ignore this stack'
  );
});

test('merge arms before it fires; a slack mark stays open and knows its state', () => {
  const idle = rowActions(ownIdle, actionEnvOf(ownEnv, ownIdle));
  expect(idle.find(a => a.key === 'merge')?.confirm).toBe('really merge?');
  const mates = rowActions(
    teammateReviewed,
    actionEnvOf(ownEnv, teammateReviewed)
  );
  expect(mates.find(a => a.key === 'unreact-white_check_mark')).toMatchObject({
    label: 'unmark approved',
    marked: true,
    keepOpen: true,
    glyph: { kind: 'emoji', glyph: '✅' },
    request: {
      kind: 'react',
      emoji: 'white_check_mark',
      glyph: '✅',
      remove: true,
    },
  });
});

test('with another team to ask, request review carries the picker even once no teammate is left', () => {
  const env = {
    ...actionEnvOf({ self: 'pat', roster: ['pat'] }, ownIdle),
    teams: [{ name: 'gadgets', members: [{ username: 'lea' }] }],
    ownTeam: 'widgets',
  };
  const ask = rowActions(ownIdle, env).find(a => a.key === 'request-review')!;
  expect(ask.blocked).toBeUndefined();
  expect(ask.section).toBe('agent');
  expect(ask.pick).toBeUndefined();
  expect(ask.askPicker?.sections.map(g => g.team)).toEqual(['gadgets']);
});

test('a board with no teams still opens the picker on its own team', () => {
  const ask = rowActions(failedLanes, actionEnvOf(failedEnv, failedLanes)).find(
    a => a.key === 'request-review'
  )!;
  expect(
    ask.askPicker?.sections.map(g => [g.role, g.people.map(p => p.username)])
  ).toEqual([['mine', ['jo']]]);
});

test('the picker shows the room each teammate reported', () => {
  const env = {
    ...actionEnvOf(failedEnv, failedLanes),
    peerStatus: { jo: { reviews: 2 as const } },
  };
  const ask = rowActions(failedLanes, env).find(
    a => a.key === 'request-review'
  )!;
  expect(ask.askPicker?.sections[0]?.people[0]?.room?.level).toBe(2);
});

test('an owning team with no board offers the Slack post only where the repo posts to code owners', () => {
  const mrx = {
    ...ownIdle,
    rtRepo: 'shop',
    ownerTeams: [{ team: 'ledger', approved: false }],
  };
  const env = {
    ...actionEnvOf({ self: 'pat', roster: ['pat', 'jo'], peers: ['jo'] }, mrx),
    teams: [{ name: 'ledger', members: [{ username: 'kofi' }] }],
    ownTeam: 'widgets',
  };
  const slackOf = (e: typeof env) =>
    rowActions(mrx, e)
      .find(a => a.key === 'request-review')!
      .askPicker?.sections.find(s => s.team === 'ledger')?.slack;
  expect(slackOf(env)).toBeUndefined();
  expect(slackOf({ ...env, ownerSlackRepos: ['shop'] })).toBeUndefined();
  expect(
    slackOf({ ...env, ownerSlackRepos: ['shop'], slackEnabled: true })
  ).toEqual({});
});

test('switchboard asks close the top level together, under the cloud robot', () => {
  const own = rowActions(failedLanes, actionEnvOf(failedEnv, failedLanes));
  expect(own.filter(a => a.section === 'agent').map(a => a.key)).toEqual([
    'respond',
    'doctor',
    'rebase',
    'nudge-kim',
    'request-review',
  ]);
  const theirs = rowActions(
    teammateReviewed,
    actionEnvOf(ownEnv, teammateReviewed)
  );
  const glyphs = [...own, ...theirs]
    .filter(a => a.request?.kind === 'ask')
    .map(a => [a.key, a.glyph]);
  expect(glyphs).toEqual([
    ['nudge-kim', { kind: 'agent-cloud' }],
    ['request-review', { kind: 'agent-cloud' }],
    ['ask-respond', { kind: 'agent-cloud' }],
  ]);
});

test("a latch from a reviewer the switchboard hasn't heard from offers the re-review through the MR thread", () => {
  const latched = {
    ...ownIdle,
    reviewerLatches: [{ reviewer: 'jo', discussionId: 'd9', requested: false }],
  };
  const agent = rowActions(latched, actionEnvOf(ownEnv, latched)).filter(
    a => a.section === 'agent'
  );
  expect(agent.map(a => a.key)).toEqual([
    'respond',
    'rebase',
    'latch-jo',
    'request-review',
  ]);
  expect(agent.find(a => a.key === 'latch-jo')).toMatchObject({
    label: "ask jo's agent for a follow-up review",
    glyph: { kind: 'agent-cloud' },
    request: { kind: 'resolve-latch', reviewer: 'jo', discussionId: 'd9' },
  });
});

test('a latch already resolved waits greyed out instead of asking twice', () => {
  const asked = {
    ...ownIdle,
    reviewerLatches: [{ reviewer: 'jo', discussionId: 'd9', requested: true }],
  };
  const item = rowActions(asked, actionEnvOf(ownEnv, asked)).find(
    a => a.key === 'latch-jo'
  );
  expect(item?.blocked).toBe('asked in the MR thread');
});

test('a GitHub latch already resolved waits in the PR thread', () => {
  const asked = {
    ...ownIdle,
    webUrl: 'https://github.com/acme/webapp/pull/9',
    provider: 'github',
    reviewerLatches: [{ reviewer: 'jo', discussionId: 'd9', requested: true }],
  } as typeof ownIdle;
  const item = rowActions(asked, actionEnvOf(ownEnv, asked)).find(
    a => a.key === 'latch-jo'
  );
  expect(item?.blocked).toBe('asked in the PR thread');
});

test('a reviewer the switchboard reaches keeps the switchboard ask, not the latch', () => {
  const both = {
    ...failedLanes,
    reviewerLatches: [
      { reviewer: 'kim', discussionId: 'd9', requested: false },
    ],
  };
  const keys = rowActions(both, actionEnvOf(failedEnv, both)).map(a => a.key);
  expect(keys).toContain('nudge-kim');
  expect(keys).not.toContain('latch-kim');
});

const erroredReview = {
  ...ownIdle,
  peerReviews: [
    {
      mrUrl: 'https://gitlab.example.com/acme/webapp/-/merge_requests/231',
      iid: ownIdle.iid,
      reviewer: 'jo',
      status: 'error',
      updatedAt: 1,
    },
  ],
  reviewerLatches: [{ reviewer: 'jo', discussionId: 'd9', requested: false }],
};

test('a switchboard peer whose review errored gets the switchboard follow-up review, not the latch', () => {
  const keys = rowActions(
    erroredReview,
    actionEnvOf({ ...ownEnv, peers: ['jo'] }, erroredReview)
  ).map(a => a.key);
  expect(keys).toContain('nudge-jo');
  expect(keys).not.toContain('latch-jo');
});

test('an errored peer review reads as a retry, not a follow-up review', () => {
  const item = rowActions(
    erroredReview,
    actionEnvOf({ ...ownEnv, peers: ['jo'] }, erroredReview)
  ).find(a => a.key === 'nudge-jo');
  expect(item?.label).toBe("retry jo's agent review");
});

test("a reviewer off the switchboard whose review errored keeps the latch's follow-up review", () => {
  const keys = rowActions(
    erroredReview,
    actionEnvOf({ ...ownEnv, peers: [] }, erroredReview)
  ).map(a => a.key);
  expect(keys).toContain('latch-jo');
  expect(keys).not.toContain('nudge-jo');
});

test('request review from… carries its picker; asks name their reviewer', () => {
  const actions = rowActions(failedLanes, actionEnvOf(failedEnv, failedLanes));
  expect(actions.find(a => a.key === 'request-review')).toMatchObject({
    request: { kind: 'ask', ask: 'review' },
    pick: {
      title: 'request review from',
      aria: 'request review',
      options: [{ value: 'jo' }],
    },
  });
  expect(actions.find(a => a.key === 'nudge-kim')?.request).toEqual({
    kind: 'ask',
    ask: 're-review',
    reviewer: 'kim',
  });
  const dismiss = actions.filter(a => a.key.startsWith('dismiss-'));
  expect(dismiss.map(a => a.key)).toEqual(['dismiss-review', 'dismiss-doctor']);
  expect(dismiss.some(a => a.blocked)).toBe(false);
});

const visible = { visible: true, disabled: false, loading: false };
const env3 = (allMrs: ReturnType<typeof mrx>[]) => ({
  local: true,
  slackEnabled: true,
  self: 'pat',
  roster: ['pat', 'kim', 'jo'],
  allMrs,
});
const a = mrx(201, { mergeButton: visible, behindTarget: 2 });
const b = mrx(202, { mergeButton: visible, isDraft: true });
const c = mrx(203, {
  author: { username: 'kim', name: 'Kim' },
  blockers: { any: true, pipelineFailing: true },
});

test('bulk shows only what fits every checked MR, in the mock order, with no counts', () => {
  const entries = bulkActions([a, b, c], env3([a, b, c]));
  expect(entries.map(e => `${e.key} | ${e.label}`)).toEqual([
    'review | review',
  ]);
  expect(entries.every(e => e.hint === undefined)).toBe(true);
});

test('an action acts on the MRs that need it and skips the ones already there', () => {
  const entries = bulkActions([a, b, c], env3([a, b, c]));
  const byKey = Object.fromEntries(
    entries.map(e => [e.key, e.targets.map(t => t.iid)])
  );
  expect(byKey.review).toEqual([201, 202, 203]);
  expect(entries.every(e => e.selected === 3)).toBe(true);
  const mine = bulkActions([a, b], env3([a, b]));
  expect(mine.find(e => e.key === 'rebase')?.targets.map(t => t.iid)).toEqual([
    201,
  ]);
});

test('bulk rebase skips an MR whose behind count is unknown', () => {
  const behind = mrx(301, { behindTarget: 2 });
  const unknown = mrx(302, { behindTarget: null });
  const rebase = bulkActions([behind, unknown], env3([behind, unknown])).find(
    e => e.key === 'rebase'
  );
  expect(rebase?.targets.map(t => t.iid)).toEqual([301]);
});

test('one checked MR that cannot take an action hides it', () => {
  const keys = bulkActions([a, b, c], env3([a, b, c])).map(e => e.key);
  for (const k of ['merge', 'request-review', 'set-ready', 'mark-draft'])
    expect(keys).not.toContain(k);
});

test('merge always confirms; launches confirm only past three', () => {
  const m1 = mrx(211, { mergeButton: visible });
  const m2 = mrx(212, { mergeButton: visible });
  const m3 = mrx(218, { mergeButton: visible });
  const four = [a, m1, m2, m3];
  const entries = bulkActions(four, env3(four));
  expect(entries.find(e => e.key === 'merge')?.confirm).toBe('really merge 4?');
  expect(entries.find(e => e.key === 'review')?.confirm).toBe(
    'really start 4 reviews?'
  );
  const three = bulkActions([a, b, m1], env3([a, b, m1]));
  expect(three.find(e => e.key === 'review')?.confirm).toBeUndefined();
});

test('nothing fits when no checked MR needs any bulk action', () => {
  const running = (iid: number) =>
    mrx(iid, {
      author: { username: 'kim', name: 'Kim' },
      review: { status: 'reviewing' },
    });
  const r1 = running(214);
  const r2 = running(215);
  const env = { ...env3([r1, r2]), slackEnabled: false };
  expect(bulkActions([r1, r2], env)).toEqual([]);
});

test('a remote board has no bulk actions', () => {
  expect(bulkActions([a, b], { ...env3([a, b]), local: false })).toEqual([]);
});

test('a checked MR stacked on an open MR blocks merge for the selection', () => {
  const child = mrx(205, {
    isStacked: true,
    targetBranch: 'f-201',
    mergeButton: visible,
  });
  const sibling = mrx(219, { mergeButton: visible });
  const all = [a, b, c, sibling, child];
  const blocked = bulkActions([sibling, child], env3(all)).find(
    e => e.key === 'merge'
  );
  expect(blocked?.blocked).toBe('!205 sits on !201, which is still open');
  const parentGone = bulkActions(
    [sibling, child],
    env3([b, c, sibling, child])
  ).find(e => e.key === 'merge');
  expect(parentGone?.blocked).toBeUndefined();
});

test('mark wins over unmark until every checked thread has the mark', () => {
  const found = (iid: number, reactions: string[]) =>
    mrx(iid, { slack: { status: 'found', reactions, posted: true } });
  const e = found(206, ['eyes']);
  const f = found(207, []);
  const mixed = bulkActions([e, f], env3([e, f])).map(x => x.key);
  expect(mixed).toContain('react-eyes');
  expect(mixed).not.toContain('unreact-eyes');
  expect(
    bulkActions([e, f], env3([e, f]))
      .find(x => x.key === 'react-eyes')
      ?.targets.map(t => t.iid)
  ).toEqual([207]);
  const g = found(208, ['eyes']);
  const both = bulkActions([e, g], env3([e, g]));
  expect(both.find(x => x.key === 'unreact-eyes')?.label).toBe(
    'unmark looking'
  );
  expect(both.map(x => x.key)).not.toContain('react-eyes');
});

test('a checked MR with no slack thread hides the marks', () => {
  const found = mrx(216, {
    slack: { status: 'found', reactions: [], posted: true },
  });
  const missing = mrx(217, {
    slack: { status: 'notfound', reactions: [], posted: false },
  });
  const entries = bulkActions([found, missing], env3([found, missing]));
  expect(entries.filter(x => x.key.includes('react-'))).toEqual([]);
  expect(entries.map(x => x.key)).not.toContain('find-thread');
});

test('bulk slack marks follow the ladder, not first-seen order', () => {
  const found = (iid: number, reactions: string[]) =>
    mrx(iid, { slack: { status: 'found', reactions, posted: true } });
  const h = found(209, ['eyes']);
  const i = found(210, []);
  const slackKeys = bulkActions([h, i], env3([h, i]))
    .filter(e => e.section === 'slack')
    .map(e => e.key);
  expect(slackKeys).toEqual([
    'react-eyes',
    'react-speech_balloon',
    'react-white_check_mark',
  ]);
});

test('request review from… lists each person once, asked only where they are not already on it', () => {
  const entry = bulkActions([a, b], env3([a, b])).find(
    e => e.key === 'request-review'
  );
  expect(entry?.pick?.options).toEqual([{ value: 'kim' }, { value: 'jo' }]);
  expect(entry?.pickTargets?.get('kim')?.map(t => t.iid)).toEqual([201, 202]);
  const kimOn = mrx(213, {
    peerReviews: [
      {
        mrUrl: 'https://gitlab.example.com/acme/webapp/-/merge_requests/213',
        iid: 213,
        reviewer: 'kim',
        status: 'reviewing',
        updatedAt: 1,
      },
    ],
  });
  const mixed = bulkActions([a, kimOn], env3([a, kimOn])).find(
    e => e.key === 'request-review'
  );
  expect(mixed?.pickTargets?.get('kim')?.map(t => t.iid)).toEqual([201]);
  expect(mixed?.pickTargets?.get('jo')?.map(t => t.iid)).toEqual([201, 213]);
});

test('one-row-only actions never reach the bulk menu', () => {
  const keys = bulkActions([a, b, c], env3([a, b, c])).map(e => e.key);
  for (const k of [
    'respond',
    'stand-down',
    'open-gitlab',
    'post-slack',
    'copy',
    'note',
  ])
    expect(keys).not.toContain(k);
});

const AUTHOR_ONLY = [
  'merge',
  'rebase',
  'setAutoMerge',
  'cancelAutoMerge',
  'doctor',
  'focus-doctor',
  'respond',
  'focus-respond',
  'resume-respond',
  'post-slack',
];

const brokenAndMergeable = (over: Record<string, unknown> = {}) =>
  mrx(230, {
    mergeButton: visible,
    rebaseButton: { visible: true, loading: false },
    behindTarget: 4,
    autoMergeButton: { visible: true, isActive: false },
    blockers: { any: true, pipelineFailing: true, hasConflicts: true },
    respond: { status: 'done', sessionId: 'resp-9' },
    slack: { status: 'notfound', reactions: [], posted: false },
    ...over,
  });

test("someone else's MR offers no author-only action", () => {
  const theirs = brokenAndMergeable({
    author: { username: 'kim', name: 'Kim' },
  });
  const offered = keys(theirs, ownEnv);
  for (const k of AUTHOR_ONLY) expect(offered).not.toContain(k);
  expect(offered).toContain('open-gitlab');
});

test("someone else's armed auto-merge cannot be cancelled from the menu", () => {
  const theirs = brokenAndMergeable({
    author: { username: 'kim', name: 'Kim' },
    autoMergeButton: { visible: true, isActive: true },
  });
  expect(keys(theirs, ownEnv)).not.toContain('cancelAutoMerge');
});

test('the same broken, mergeable MR offers every author-only action to its author', () => {
  const offered = keys(brokenAndMergeable(), ownEnv);
  for (const k of [
    'merge',
    'rebase',
    'setAutoMerge',
    'doctor',
    'respond',
    'resume-respond',
    'post-slack',
  ])
    expect(offered).toContain(k);
});

test('an "all" board treats nothing as own', () => {
  const offered = keys(brokenAndMergeable(), { ...ownEnv, self: null });
  for (const k of AUTHOR_ONLY) expect(offered).not.toContain(k);
});

test("bulk never offers an author-only action once someone else's MR is checked", () => {
  const mine = brokenAndMergeable();
  const theirs = brokenAndMergeable({
    iid: 231,
    webUrl: 'https://gitlab.example.com/acme/webapp/-/merge_requests/231',
    author: { username: 'kim', name: 'Kim' },
  });
  const entries = bulkActions([mine, theirs], env3([mine, theirs]));
  for (const k of AUTHOR_ONLY) expect(entries.map(e => e.key)).not.toContain(k);
});

test('a seatless board says where author actions went, and nothing more', () => {
  const actions = rowActions(
    brokenAndMergeable(),
    actionEnvOf({ ...ownEnv, self: null }, brokenAndMergeable())
  );
  const hint = actions.find(a => a.key === 'seat-hint');
  expect(hint?.blocked).toBe(
    'set your seat in board settings to act on your own MRs'
  );
  expect(hint?.bulk).toBeUndefined();
  expect(keys(brokenAndMergeable(), ownEnv)).not.toContain('seat-hint');
  expect(
    keys(brokenAndMergeable(), { ...ownEnv, self: null, local: false })
  ).not.toContain('seat-hint');
});

test('an unverified seat gets the login hint, and no author action', () => {
  const env = { ...ownEnv, self: null, seatUnverified: true };
  const actions = rowActions(
    brokenAndMergeable(),
    actionEnvOf(env, brokenAndMergeable())
  );
  const hint = actions.find(a => a.key === 'seat-hint');
  expect(hint?.blocked).toBe(SEAT_UNVERIFIED_HINT);
  expect(hint?.blocked).toBe('run rt setup to add your GitHub login');
  expect(hint?.bulk).toBeUndefined();
  const offered = actions.map(a => a.key);
  for (const k of [...AUTHOR_ONLY, 'mark-draft', 'unmark-draft'])
    expect(offered).not.toContain(k);
  expect(keys(brokenAndMergeable(), { ...env, local: false })).not.toContain(
    'seat-hint'
  );
});

test('an unset seat keeps its own hint when the flag is off', () => {
  const actions = rowActions(
    brokenAndMergeable(),
    actionEnvOf({ ...ownEnv, self: null }, brokenAndMergeable())
  );
  expect(actions.find(a => a.key === 'seat-hint')?.blocked).toBe(SEAT_HINT);
});

test('a GitHub row says PR in its seat hint and its stand-down label', () => {
  const gh = mrx(910, {
    webUrl: 'https://github.com/acme/webapp/pull/910',
    provider: 'github',
  });
  const seatless = rowActions(gh, actionEnvOf({ ...ownEnv, self: null }, gh));
  expect(seatless.find(a => a.key === 'seat-hint')?.blocked).toBe(
    'set your seat in board settings to act on your own PRs'
  );
  const own = rowActions(gh, actionEnvOf(ownEnv, gh));
  expect(own.find(a => a.key === 'stand-down')?.label).toBe(
    'auto-doctor: ignore this PR'
  );
});

const REPO = 'gitlab.example.com/acme/webapp';
const ownersEnv = { ...ownEnv, ownerSlackRepos: [REPO] };
const inOptedRepo = (over: Record<string, unknown> = {}) =>
  mrx(240, { rtRepo: REPO, ...over });

const notFound = { status: 'notfound', reactions: [], posted: false };
const found = {
  status: 'found',
  reactions: [],
  permalink: 'https://x',
  posted: true,
};
const postItem = (mr: typeof ownIdle, env: typeof ownEnv = ownersEnv) =>
  rowActions(mr, actionEnvOf(env, mr)).find(a => a.key === 'post-slack');

test('slack posting is one item: no code owners item, no find item', () => {
  for (const mr of [
    inOptedRepo({ slack: notFound }),
    inOptedRepo({ slack: found }),
    mrx(242, { slack: notFound }),
  ]) {
    const offered = keys(mr, ownersEnv);
    expect(offered.filter(k => k === 'post-slack')).toHaveLength(1);
    expect(offered).not.toContain('post-owners');
    expect(offered).not.toContain('find-thread');
  }
});

test('an own MR not yet in slack leads with post to slack', () => {
  for (const [mr, env] of [
    [inOptedRepo({ slack: notFound }), ownersEnv],
    [mrx(260, { slackChannel: 'code-review', slack: notFound }), ownEnv],
  ] as const) {
    const post = postItem(mr, env)!;
    expect(post.section).toBe('top');
    expect(post.label).toBe('post to slack');
    expect(post.blocked).toBeUndefined();
    expect(post.request).toEqual({ kind: 'post-slack' });
    expect(post.bulk).toBeUndefined();
  }
});

test('posted to only some code owners, the item leads the menu and offers the rest', () => {
  const post = postItem(
    inOptedRepo({ slack: found, ownerPostsLeft: ['pod-docs'] })
  )!;
  expect(post.label).toBe('post to other codeowners…');
  expect(post.section).toBe('top');
  expect(post.blocked).toBeUndefined();
});

test('posted everywhere, the item stays on offer in the slack flyout, since approvals can reset', () => {
  const post = postItem(inOptedRepo({ slack: found, ownerPostsLeft: [] }))!;
  expect(post.section).toBe('slack');
  expect(post.label).toBe('post to slack');
  expect(post.blocked).toBeUndefined();
});

test('with only the team channel left, the item is the plain post and leads', () => {
  const post = postItem(
    inOptedRepo({
      slackChannel: 'code-review',
      slack: notFound,
      ownerPostsLeft: ['code-review'],
    })
  )!;
  expect(post.label).toBe('post to slack');
  expect(post.section).toBe('top');
});

test('a team thread found outside the dialog still offers the other code owners', () => {
  const post = postItem(inOptedRepo({ slack: found }))!;
  expect(post.label).toBe('post to other codeowners…');
  expect(post.blocked).toBeUndefined();
});

test('outside an opted-in repo a found thread blocks the post', () => {
  const post = postItem(mrx(261, { slack: found }), ownEnv)!;
  expect(post.label).toBe('post to slack');
  expect(post.blocked).toBe('posted');
});

test('no slack post without slack, off the local board, or on a teammate MR', () => {
  expect(
    keys(inOptedRepo(), { ...ownersEnv, slackEnabled: false })
  ).not.toContain('post-slack');
  expect(keys(inOptedRepo(), { ...ownersEnv, local: false })).not.toContain(
    'post-slack'
  );
  const theirs = inOptedRepo({ author: { username: 'kim', name: 'Kim' } });
  expect(keys(theirs, ownersEnv)).not.toContain('post-slack');
});

const topKeys = (mr: typeof ownIdle) =>
  rowActions(mr, actionEnvOf(ownEnv, mr))
    .filter(a => a.section === 'top')
    .map(a => a.key);

test('an own MR with a found thread keeps its reactions in the slack flyout', () => {
  const mr = mrx(261, {
    slack: {
      status: 'found',
      reactions: [],
      permalink: 'https://slack.example.com/archives/C1/p2',
      posted: true,
    },
  });
  expect(topKeys(mr)).toEqual([]);
  expect(
    rowActions(mr, actionEnvOf(ownEnv, mr))
      .filter(a => a.key.startsWith('react-'))
      .every(a => a.section === 'slack')
  ).toBe(true);
  expect(postItem(mr, ownEnv)!.section).toBe('slack');
});

test("a teammate's MR with no thread has nothing to lead with", () => {
  const mr = mrx(262, {
    author: { username: 'kim', name: 'Kim' },
    slack: { status: 'notfound', reactions: [], posted: false },
  });
  expect(topKeys(mr)).toEqual([]);
  expect(keys(mr, ownEnv)).not.toContain('post-slack');
});

const rereviewKeys = (peers?: string[]) => {
  const reviewed = mrx(1418, {
    peerReviews: [
      { reviewer: 'tom', status: 'done', outcome: 'comment' },
      { reviewer: 'mira', status: 'done', outcome: 'comment' },
    ],
  });
  return rowActions(
    reviewed,
    actionEnvOf({ ...ownEnv, ...(peers ? { peers } : {}) }, reviewed)
  )
    .map(a => a.key)
    .filter(k => k.startsWith('nudge-'));
};

test('a teammate outside peers gets no re-review item', () => {
  expect(rereviewKeys(['tom'])).toEqual(['nudge-tom']);
});

test('without a peers list every finished reviewer is offered a re-review', () => {
  expect(rereviewKeys()).toEqual(['nudge-tom', 'nudge-mira']);
});

test('call doctor says what it does at the api tier', () => {
  const broken = MENU_STATES['own broken']!.mr;
  const doctor = rowActions(
    broken,
    actionEnvOf({ ...ownEnv, doctorTier: 'api' }, broken)
  ).find(a => a.key === 'doctor');
  expect(doctor?.label).toBe('call doctor (CI only)');
  expect(doctor?.bulk).toBe('call doctor (CI only)');
});

test('a running doctor whose pane is gone offers redo, not focus', () => {
  const mr = mrx(2101, {
    blockers: { any: true, pipelineFailing: true },
    doctor: { status: 'watching' },
    orphan: { state: 'gone' } as never,
  });
  const actions = rowActions(mr, actionEnvOf(ownEnv, mr));
  expect(actions.find(a => a.key === 'focus-doctor')).toBeUndefined();
  expect(actions.find(a => a.key === 'doctor')).toMatchObject({
    label: 'redo doctor',
    redo: 'doctor',
  });
});

test("a gone pane on a row with a running review stays the review's", () => {
  const mr = mrx(2102, {
    blockers: { any: true, pipelineFailing: true },
    review: { status: 'reviewing' },
    doctor: { status: 'watching' },
    orphan: { state: 'gone' } as never,
  });
  const actions = rowActions(mr, actionEnvOf(ownEnv, mr));
  expect(actions.find(a => a.key === 'focus-doctor')?.label).toBe(
    'focus doctor'
  );
});

test("a stale pane from another run never reads as the doctor's", () => {
  const mr = mrx(2103, {
    blockers: { any: true, pipelineFailing: true },
    doctor: { status: 'watching', agentId: 'doc-1' },
    orphan: { state: 'gone', agentId: 'old-review' } as never,
  });
  const actions = rowActions(mr, actionEnvOf(ownEnv, mr));
  expect(actions.find(a => a.key === 'focus-doctor')?.label).toBe(
    'focus doctor'
  );
  const dead = {
    ...mr,
    orphan: { state: 'gone', agentId: 'doc-1' } as never,
  };
  expect(
    rowActions(dead, actionEnvOf(ownEnv, dead)).find(a => a.key === 'doctor')
      ?.label
  ).toBe('redo doctor');
});

const person = (
  username: string,
  name: string,
  openThreads: number,
  openComments: number
) => ({ username, name, openThreads, openComments });

const respondRows = (over: Record<string, unknown>) => {
  const mr = mrx(2100, over);
  const actions = rowActions(mr, actionEnvOf(ownEnv, mr));
  return {
    respond: actions.find(a => a.key === 'respond'),
    focus: actions.find(a => a.key === 'focus-respond'),
    resume: actions.find(a => a.key === 'resume-respond'),
    all: actions,
  };
};

test('one person with feedback: the item names them and launches for them', () => {
  const { respond, all } = respondRows({
    respondTargets: [person('john', 'John', 2, 1)],
  });
  expect(respond).toMatchObject({
    label: 'respond to John',
    request: { kind: 'launch', flow: 'respond', person: 'john' },
    notable: true,
  });
  expect(respond?.pick).toBeUndefined();
  expect(respond?.redo).toBeUndefined();
  expect(all.filter(a => a.key.includes('respond')).every(a => !a.bulk)).toBe(
    true
  );
});

test('a person on a later round shows the round on the item', () => {
  const { respond } = respondRows({
    respondTargets: [person('john', 'John', 1, 0)],
    respondRounds: { john: 2 },
  });
  expect(respond?.label).toBe('respond to John (round 3)');
  expect(respond?.request).toMatchObject({ person: 'john' });
});

test('one person with nothing open is a redo that names the next round', () => {
  const { respond } = respondRows({ respondRounds: { john: 1 } });
  expect(respond).toMatchObject({
    label: 'redo response to john (round 2)',
    redo: 'respond',
    request: { kind: 'launch', flow: 'respond', person: 'john' },
  });
});

test('a redo names the person the way resume does, not by handle', () => {
  const { respond } = respondRows({
    respondRounds: { dk42: 3 },
    reviews: {
      isApproved: false,
      required: 1,
      given: 0,
      reviewers: [{ username: 'dk42', name: 'Dana Kerr' }],
    },
  });
  expect(respond?.label).toBe('redo response to Dana (round 4)');
});

test('several people: one picker item, an option per person, sorted by name', () => {
  const { respond } = respondRows({
    respondTargets: [
      person('priya', 'Priya', 0, 2),
      person('john', 'John', 3, 2),
    ],
    respondRounds: { john: 1, darryl: 2 },
  });
  expect(respond?.label).toBe('respond to…');
  expect(respond?.request).toEqual({ kind: 'launch', flow: 'respond' });
  expect(respond?.bulk).toBeUndefined();
  expect(respond?.pick).toEqual({
    title: 'respond to',
    aria: 'respond',
    options: [
      {
        value: 'darryl',
        label: 'darryl',
        hint: 'round 3 • nothing open • redo',
      },
      {
        value: 'john',
        label: 'John',
        hint: 'round 2 • 3 threads • 2 comments',
      },
      { value: 'priya', label: 'Priya', hint: '2 comments' },
    ],
  });
});

test('picker hints drop a zero part and singularise one', () => {
  const { respond } = respondRows({
    respondTargets: [
      person('john', 'John', 1, 0),
      person('priya', 'Priya', 0, 1),
    ],
  });
  expect(respond?.pick?.options.map(o => o.hint)).toEqual([
    '1 thread',
    '1 comment',
  ]);
});

test('a running response names its person and round', () => {
  const { focus, respond } = respondRows({
    respondTargets: [person('darryl', 'Darryl', 1, 0)],
    respond: {
      status: 'implementing',
      sessionId: 's1',
      person: 'darryl',
      responseRound: 2,
    },
  });
  expect(respond).toBeUndefined();
  expect(focus).toMatchObject({
    label: 'focus response to Darryl (round 2)',
    request: { kind: 'launch', flow: 'respond', intent: 'focus' },
  });
});

test('a running first-round response shows no round', () => {
  const { focus } = respondRows({
    respond: { status: 'queued', person: 'darryl', responseRound: 1 },
  });
  expect(focus?.label).toBe('focus response to darryl');
});

test('the resume item names the person and round of the parked response', () => {
  const { resume } = respondRows({
    respond: {
      status: 'done',
      sessionId: 's1',
      person: 'darryl',
      responseRound: 3,
    },
  });
  expect(resume?.label).toBe('resume response to darryl (round 3)');
});

test('no choices and no respond state: no respond item', () => {
  const { respond, focus } = respondRows({ respondTargets: [] });
  expect(respond).toBeUndefined();
  expect(focus).toBeUndefined();
});

test('discussions never read: a plain respond item launches for everyone', () => {
  const fresh = respondRows({});
  expect(fresh.respond).toMatchObject({
    label: 'respond',
    request: { kind: 'launch', flow: 'respond' },
  });
  expect(fresh.respond?.request).not.toHaveProperty('person');
  const errored = respondRows({ respond: { status: 'error' } });
  expect(errored.respond?.label).toBe('respond');
});

test("legacy state with no person keeps today's wording", () => {
  const running = respondRows({
    respond: { status: 'implementing', sessionId: 's1' },
  });
  expect(running.focus?.label).toBe('focus response');
  expect(running.resume?.label).toBe('resume response');
  const done = respondRows({ respond: { status: 'done', sessionId: 's1' } });
  expect(done.respond).toMatchObject({
    label: 'redo response',
    redo: 'respond',
    request: { kind: 'launch', flow: 'respond' },
  });
});

test('approved and only waiting on ci: set auto-merge leads the menu', () => {
  const waiting = (over: Record<string, unknown> = {}) =>
    mrx(1418, {
      ...ownIdle,
      reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
      blockers: { any: false, pipelineRunning: true },
      mergeButton: { visible: true, disabled: true, loading: false },
      ...over,
    } as never);
  expect(sections(waiting(), ownEnv).slice(0, 2)).toEqual([
    'top:setAutoMerge',
    'top:post-slack',
  ]);
  expect(sections(waiting(), ownEnv)).not.toContain('gitlab:setAutoMerge');

  const notApproved = waiting({
    reviews: { isApproved: false, required: 1, given: 0, reviewers: [] },
  });
  expect(sections(notApproved, ownEnv)).toContain('gitlab:setAutoMerge');
  const ciDone = waiting({ blockers: { any: false } });
  expect(sections(ciDone, ownEnv)).toContain('gitlab:setAutoMerge');

  const bulk = bulkActions([waiting()], actionEnvOf(ownEnv, waiting()));
  expect(bulk.find(e => e.key === 'setAutoMerge')?.section).toBe('gitlab');
});

test('a draft of your own: set to ready leads the menu, in the accent', () => {
  const draft = mrx(1418, { ...ownIdle, isDraft: true } as never);
  expect(sections(draft, ownEnv).slice(0, 2)).toEqual([
    'top:set-ready',
    'top:post-slack',
  ]);
  const setReady = rowActions(draft, actionEnvOf(ownEnv, draft)).find(
    a => a.key === 'set-ready'
  );
  expect(setReady?.request).toEqual({ kind: 'ready' });
  expect(setReady?.tone).toBe('accent');
  expect(sections(ownIdle, ownEnv)).toContain('gitlab:mark-draft');

  const bulk = bulkActions([draft], actionEnvOf(ownEnv, draft));
  expect(bulk.find(e => e.key === 'set-ready')?.section).toBe('gitlab');
});

const FORGE_WRITES = [
  'merge',
  'setAutoMerge',
  'cancelAutoMerge',
  'mark-draft',
  'set-ready',
  'refresh-mr',
];

test('a GitHub own MR holds every forge write a GitLab own row does', () => {
  const forgeKeys = (m: typeof ghOwnIdle) =>
    rowActions(m, actionEnvOf(ownEnv, m))
      .filter(a => a.section === 'gitlab')
      .map(a => a.key);
  const glOwnIdle = {
    ...ghOwnIdle,
    webUrl: 'https://gitlab.com/acme/webapp/-/merge_requests/7',
    provider: 'gitlab',
  } as typeof ghOwnIdle;
  const gh = forgeKeys(ghOwnIdle);
  for (const key of FORGE_WRITES) {
    if (forgeKeys(glOwnIdle).includes(key)) expect(gh).toContain(key);
  }
  const refresh = rowActions(ghOwnIdle, actionEnvOf(ownEnv, ghOwnIdle)).find(
    a => a.key === 'refresh-mr'
  );
  expect(refresh?.label).toBe('refresh from github');
});

test('auto-merge leads the menu on a GitHub MR as on GitLab', () => {
  const ready = mrx(8, {
    webUrl: 'https://github.com/acme/webapp/pull/8',
    provider: 'github',
    reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
    blockers: { any: false, pipelineRunning: true },
    autoMergeButton: { visible: true, isActive: false },
  });
  expect(sections(ready, ownEnv)).toContain('top:setAutoMerge');
});

test('bulk actions over GitHub rows offer merge and auto-merge', () => {
  const other = mrx(9, {
    webUrl: 'https://github.com/acme/webapp/pull/9',
    provider: 'github',
    behindTarget: 4,
    rebaseButton: { visible: true, loading: false },
    mergeButton: { visible: true, disabled: false, loading: false },
    autoMergeButton: { visible: true, isActive: false },
  });
  const entries = bulkActions(
    [ghOwnIdle, other],
    actionEnvOf(ownEnv, ghOwnIdle)
  ).map(e => e.key);
  expect(entries).toContain('merge');
  expect(entries).toContain('setAutoMerge');
});

test('a GitHub teammate row offers no respond ask; review asks stay', () => {
  const gh = {
    ...teammateReviewed,
    webUrl: 'https://github.com/acme/webapp/pull/1418',
    provider: 'github',
  } as typeof teammateReviewed;
  const keys = rowActions(gh, actionEnvOf(ownEnv, gh)).map(a => a.key);
  expect(keys).not.toContain('ask-respond');
  expect(keys).toContain('re-review');
  expect(
    rowActions(teammateReviewed, actionEnvOf(ownEnv, teammateReviewed)).map(
      a => a.key
    )
  ).toContain('ask-respond');
});

const rebaseItems = (mr: ReturnType<typeof mrx>, env = ownEnv) =>
  rowActions(mr, actionEnvOf(env, mr)).filter(a => a.key.startsWith('rebase'));

test('an own behind MR shows one rebase item', () => {
  const items = rebaseItems(mrx(401, { behindTarget: 3 }));
  expect(items.map(a => `${a.section}:${a.key}:${a.label}`)).toEqual([
    'agent:rebase:rebase',
  ]);
  expect(items[0]).toMatchObject({
    request: { kind: 'launch', flow: 'rebase' },
    notable: true,
    bulk: 'rebase',
  });
});

test.each([
  ['conflicts', { blockers: { any: true, hasConflicts: true } }],
  ['the GitLab button', { rebaseButton: { visible: true, loading: false } }],
  [
    'needs-rebase readiness',
    { readiness: { state: 'blocked', reasons: ['behind'] } },
  ],
])('rebase shows for %s alone', (_name, over) => {
  expect(rebaseItems(mrx(402, over)).map(a => a.key)).toEqual(['rebase']);
});

test('rebase shows on a GitHub row', () => {
  const gh = mrx(403, {
    webUrl: 'https://github.com/acme/webapp/pull/403',
    provider: 'github',
    behindTarget: 2,
  });
  expect(rebaseItems(gh).map(a => `${a.section}:${a.key}`)).toEqual([
    'agent:rebase',
  ]);
});

test('rebase shows on a tab with no doctor skill', () => {
  const behind = mrx(404, { behindTarget: 3, doctorSkillTabs: ['other'] });
  const items = rowActions(behind, {
    ...actionEnvOf(ownEnv, behind),
    tab: 'team',
  });
  expect(items.map(a => a.key)).toContain('rebase');
});

test.each(['forge-rebasing', 'syncing'])(
  'rebase is blocked while the doctor row is %s',
  status => {
    const running = mrx(405, { behindTarget: 3, doctor: { status } });
    expect(rebaseItems(running)[0]?.blocked).toBe('rebasing');
  }
);

test('rebase is hidden on an up-to-date MR and on teammates MRs', () => {
  expect(rebaseItems(mrx(406, { behindTarget: 0 }))).toEqual([]);
  expect(
    rebaseItems(
      mrx(407, {
        behindTarget: 3,
        author: { username: 'kim', name: 'Kim' },
      })
    )
  ).toEqual([]);
});

test('bulk rebase targets only the MRs needing one', () => {
  const rows = [
    mrx(411, { behindTarget: 2 }),
    mrx(412, { behindTarget: 0 }),
    mrx(413, { rebaseButton: { visible: true, loading: false } }),
  ];
  const entry = bulkActions(rows, env3(rows)).find(e => e.key === 'rebase');
  expect(entry?.request).toEqual({ kind: 'launch', flow: 'rebase' });
  expect(entry?.label).toBe('rebase');
  expect(entry?.targets.map(t => t.iid)).toEqual([411, 413]);
});

test('discard review shows only while a review gate waits, and confirms first', () => {
  const gate = (over: Record<string, unknown>) => ({
    gateId: 'g1',
    subject: 'mr:x',
    kind: 'review-post',
    label: 'review',
    status: 'open',
    openedAt: 1,
    questions: [],
    domain: 'review',
    ...over,
  });
  const drop = (gates: unknown[]) => {
    const mr = mrx(1418, { gates });
    return rowActions(mr, actionEnvOf(ownEnv, mr)).find(
      a => a.key === 'drop-review'
    );
  };
  expect(drop([gate({})])).toMatchObject({
    section: 'agent',
    label: 'discard review',
    request: { kind: 'drop-review' },
    confirm: 'really discard?',
  });
  expect(drop([gate({ status: 'parked' })])).toBeDefined();
  expect(drop([gate({ status: 'answered' })])).toBeUndefined();
  expect(
    drop([gate({ kind: 'respond-post', domain: 'respond' })])
  ).toBeUndefined();
  expect(drop([])).toBeUndefined();
});

test('bulk set to ready asks first when it runs the team actions on several MRs', () => {
  const a = mrx(1418, { ...ownIdle, isDraft: true } as never);
  const b = mrx(1419, { ...ownIdle, isDraft: true } as never);
  const one = bulkActions([a], actionEnvOf(ownEnv, a));
  const two = bulkActions([a, b], actionEnvOf(ownEnv, a));
  expect(one.find(e => e.key === 'set-ready')?.confirm).toBeUndefined();
  expect(two.find(e => e.key === 'set-ready')?.confirm).toBe(
    'run every ready action on 2?'
  );
});

test('a non-draft MR whose plan is only clear draft is not offered set to ready', () => {
  const onlyClear = {
    ...ownIdle,
    code: { ...NO_CODE, plan: [{ kind: 'clearDraft' as const }] },
  } as typeof ownIdle;
  expect(sections(onlyClear, ownEnv)).not.toContain('top:set-ready');
});

test('a team plan of a label and a Slack post: set to ready leads, and the menu lists both', () => {
  const planned = {
    ...ownIdle,
    slackChannel: 'team-mrs',
    code: {
      ...NO_CODE,
      plan: [
        { kind: 'label' as const, names: ['ready-for-review'] },
        { kind: 'slack' as const },
      ],
    },
  } as typeof ownIdle;
  const actions = rowActions(planned, actionEnvOf(ownEnv, planned));
  expect(actions.map(a => `${a.section}:${a.key}`)).toContain('top:set-ready');
  const menu = actions.find(a => a.key === 'ready-actions');
  expect(menu?.pick?.options.map(o => [o.value, o.hint])).toEqual([
    ['label', 'ready-for-review'],
    ['slack', '#team-mrs'],
  ]);
});

test("a row the team's ready check already marks ready does not lead with set to ready", () => {
  const ready = {
    ...ownIdle,
    code: { ...NO_CODE, ready: 'labelled', plan: [{ kind: 'slack' as const }] },
  } as typeof ownIdle;
  expect(sections(ready, ownEnv)).not.toContain('top:set-ready');
});
