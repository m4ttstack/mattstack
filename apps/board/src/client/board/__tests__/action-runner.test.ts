import { expect, test } from 'bun:test';

import type { BoardMR } from '../../../data.ts';
import type { ActionResult } from '../../api.ts';
import {
  dispatchRowAction,
  mapLimit,
  runBulk,
  runMany,
  runOne,
  type RowHandlers,
  type RunnerDeps,
} from '../action-runner.ts';
import { runLaunchFlow } from '../launch-flow.ts';

const ok = (body: ActionResult['body'] = null): ActionResult => ({
  ok: true,
  status: 200,
  body,
  text: '',
});
const fail = (status: number, text = ''): ActionResult => ({
  ok: false,
  status,
  body: null,
  text,
});
const mr = (iid: number) =>
  ({
    iid,
    webUrl: `https://gitlab.example.com/acme/webapp/-/merge_requests/${iid}`,
  }) as BoardMR;

function fakeDeps(
  reply: (payload: Record<string, unknown>) => ActionResult = () => ok()
) {
  const events: string[] = [];
  const deps: RunnerDeps = {
    post: async (path, payload) => {
      events.push(`post ${path} ${JSON.stringify(payload)}`);
      return reply(payload);
    },
    launch: async (flow, m, opts) => {
      events.push(`launch ${flow} !${m.iid} ${JSON.stringify(opts)}`);
      return ok();
    },
    presence: () => null,
    addToast: t => events.push(`toast ${t}`),
    startToast: t => {
      events.push(`toast ${t}`);
      return {
        done: d => events.push(`done ${d}`),
        fail: f => events.push(`fail ${f}`),
        note: n => events.push(`note ${n}`),
      };
    },
    reload: fresh => events.push(`reload ${fresh}`),
    merging: {
      start: url => events.push(`hold ${url.split('/').at(-1)}`),
      fail: url => events.push(`release ${url.split('/').at(-1)}`),
    },
  };
  return { deps, events };
}

test('runOne merge: one toast from pending to done, fresh reload', async () => {
  const { deps, events } = fakeDeps();
  await runOne({ kind: 'mr', action: 'merge' }, mr(7), deps);
  expect(events).toEqual([
    'toast merging !7…',
    'hold 7',
    `post /mr/action {"mrUrl":"${mr(7).webUrl}","iid":7,"action":"merge"}`,
    'done merge accepted !7',
    'reload true',
  ]);
});

test('a refused merge lets go of the row so merge shows again', async () => {
  const { deps, events } = fakeDeps(() => fail(405));
  await runOne({ kind: 'mr', action: 'merge' }, mr(7), deps);
  expect(events.filter(e => /^(hold|release)/.test(e))).toEqual([
    'hold 7',
    'release 7',
  ]);
});

test('bulk merge holds every row and lets go of only the refused ones', async () => {
  const { deps, events } = fakeDeps(p => (p.iid === 2 ? fail(405) : ok()));
  await runMany({ kind: 'mr', action: 'merge' }, [1, 2].map(mr), deps);
  expect(events.filter(e => /^(hold|release)/.test(e)).sort()).toEqual([
    'hold 1',
    'hold 2',
    'release 2',
  ]);
});

test('only merge holds a row', async () => {
  const { deps, events } = fakeDeps(() => fail(409));
  await runOne({ kind: 'mr', action: 'rebase' }, mr(7), deps);
  expect(events.some(e => /^(hold|release)/.test(e))).toBe(false);
});

test('a refused GitLab action toasts the status and reloads fresh, so the row shows what GitLab now says', async () => {
  const { deps, events } = fakeDeps(() => fail(502));
  await runOne({ kind: 'mr', action: 'setAutoMerge' }, mr(7), deps);
  expect(events.slice(-2)).toEqual([
    "fail couldn't setAutoMerge !7 (502)",
    'reload true',
  ]);
});

test("a refused merge toasts GitLab's reason in place of the status", async () => {
  const { deps, events } = fakeDeps(() => ({
    ...fail(409),
    body: { reason: 'merge conflicts' },
  }));
  await runOne({ kind: 'mr', action: 'merge' }, mr(7), deps);
  expect(events.slice(-2)).toEqual([
    "fail couldn't merge !7: merge conflicts",
    'reload true',
  ]);
});

test('a failed slack reaction does not reload', async () => {
  const { deps, events } = fakeDeps(() => fail(500));
  await runOne(
    { kind: 'react', emoji: 'eyes', glyph: '👀', remove: false },
    mr(7),
    deps
  );
  expect(events.some(e => e.startsWith('reload'))).toBe(false);
});

test('bulk merge names the reason when one MR is refused', async () => {
  const { deps, events } = fakeDeps(p =>
    p.iid === 2 ? { ...fail(409), body: { reason: 'merge conflicts' } } : ok()
  );
  await runMany({ kind: 'mr', action: 'merge' }, [1, 2].map(mr), deps);
  expect(events.filter(e => e.startsWith('toast'))).toEqual([
    "toast merge accepted on !1; couldn't merge !2 (merge conflicts)",
  ]);
});

test('refresh words its pending toast by forge', async () => {
  const gh = fakeDeps();
  await runOne(
    { kind: 'refresh' },
    {
      iid: 12,
      webUrl: 'https://github.com/acme/webapp/pull/12',
      provider: 'github',
    } as BoardMR,
    gh.deps
  );
  expect(gh.events).toContain('toast refreshing #12 from github…');
  const gl = fakeDeps();
  await runOne({ kind: 'refresh' }, mr(7), gl.deps);
  expect(gl.events).toContain('toast refreshing !7 from gitlab…');
});

test('runOne draft words both directions', async () => {
  const a = fakeDeps();
  await runOne({ kind: 'draft', draft: false }, mr(7), a.deps);
  expect(a.events).toContain('toast marking !7 ready…');
  expect(a.events).toContain('done !7 is ready for review');
  const b = fakeDeps();
  await runOne({ kind: 'draft', draft: true }, mr(7), b.deps);
  expect(b.events).toContain('done !7 is back to draft');
});

test('runOne react has no pending toast and returns the reactions', async () => {
  const { deps, events } = fakeDeps(() => ok({ reactions: ['eyes'] }));
  const result = await runOne(
    { kind: 'react', emoji: 'eyes', glyph: '👀', remove: false },
    mr(7),
    deps
  );
  expect(events).toEqual([
    `post /slack/react {"mrUrl":"${mr(7).webUrl}","emoji":"eyes","remove":false}`,
    'toast marked 👀 on !7',
    'reload false',
  ]);
  expect(result?.body?.reactions).toEqual(['eyes']);
});

test("runOne ask prefers the server's refusal text, and says when it queued", async () => {
  const a = fakeDeps(() => fail(409, 'kim has no board on the switchboard'));
  await runOne({ kind: 'ask', ask: 'review', reviewer: 'kim' }, mr(7), a.deps);
  expect(a.events).toEqual([
    'toast requesting a review of !7 from kim…',
    `post /nudge {"mrUrl":"${mr(7).webUrl}","iid":7,"reviewer":"kim","kind":"review"}`,
    'fail kim has no board on the switchboard',
  ]);
  const b = fakeDeps(() => ok({ queued: true }));
  await runOne({ kind: 'ask', ask: 'review', reviewer: 'kim' }, mr(7), b.deps);
  expect(b.events).toContain(
    'done switchboard unreachable... queued the ask to kim'
  );
});

test('runOne resolve-latch on a GitHub row says the PR thread', async () => {
  const target = {
    ...mr(7),
    webUrl: 'https://github.com/acme/webapp/pull/7',
    provider: 'github',
    rtRepo: 'github.com/acme/webapp',
    author: { username: 'rae' },
  } as BoardMR;
  const a = fakeDeps();
  await runOne(
    { kind: 'resolve-latch', reviewer: 'kim', discussionId: 'd1' },
    target,
    a.deps
  );
  expect(a.events).toContain(
    "done asked kim's agent for a follow-up review of #7 through the PR thread"
  );
});

test("runOne resolve-latch resolves the reviewer's latch thread and reloads fresh", async () => {
  const target = {
    ...mr(7),
    rtRepo: 'gitlab.example.com/acme/webapp',
    author: { username: 'rae' },
  } as BoardMR;
  const req = {
    kind: 'resolve-latch',
    reviewer: 'kim',
    discussionId: 'd1',
  } as const;
  const a = fakeDeps();
  await runOne(req, target, a.deps);
  expect(a.events).toEqual([
    "toast asking kim's agent for a follow-up review of !7 through the MR thread…",
    'post /discussions/resolve {"repo":"gitlab.example.com/acme/webapp","iid":7,"discussionId":"d1","author":"rae","resolved":true}',
    "done asked kim's agent for a follow-up review of !7 through the MR thread",
    'reload true',
  ]);
  const b = fakeDeps(() => fail(403, 'not your thread'));
  await runOne(req, target, b.deps);
  expect(b.events.slice(-2)).toEqual([
    "fail couldn't resolve kim's latch on !7: not your thread",
    'reload true',
  ]);
});

test('an ask whose note did not go says so, alone and in bulk', async () => {
  const ask = { kind: 'ask', ask: 'review', reviewer: 'kim' } as const;
  for (const [noteReason, said] of [
    ['no-key', "Sent without your note. kim can't receive notes yet."],
    ['unavailable', 'Sent without your note. This Mac could not lock it.'],
  ] as const) {
    const reply = () => ok({ noteReason });
    const one = fakeDeps(reply);
    await runOne(ask, mr(7), one.deps);
    expect(one.events).toContain(`done ${said}`);
    const queued = fakeDeps(() => ok({ noteReason, queued: true }));
    await runOne(ask, mr(7), queued.deps);
    expect(queued.events).toContain(
      `done switchboard unreachable... queued the ask to kim. ${said.replace('Sent', 'Queued')}`
    );
  }
  const many = fakeDeps(p => ok(p.iid === 8 ? { noteReason: 'no-key' } : {}));
  await runMany(ask, [mr(7), mr(8), mr(9)], many.deps);
  const toast = many.events.find(e => e.includes('without your note'))!;
  expect(toast).toContain(
    "!8 went without your note, kim can't receive notes yet"
  );
  expect(toast).not.toContain('!7 went');
});

test('a delivered ask settles its pending toast as asked', async () => {
  const { deps, events } = fakeDeps(() => ok({}));
  await runOne({ kind: 'ask', ask: 'review', reviewer: 'kim' }, mr(7), deps);
  expect(events).toContain('done asked kim on !7');
});

test('runOne launch hands off to the launch flow with the note and intent', async () => {
  const { deps, events } = fakeDeps();
  await runOne(
    { kind: 'launch', flow: 'review', intent: 'focus' },
    mr(7),
    deps,
    'look at the api'
  );
  expect(events).toEqual([
    'launch review !7 {"note":"look at the api","intent":"focus"}',
  ]);
});

test('runOne without a url does nothing', async () => {
  const { deps, events } = fakeDeps();
  const result = await runOne(
    { kind: 'draft', draft: true },
    { iid: 7, webUrl: null } as unknown as BoardMR,
    deps
  );
  expect(result).toBeUndefined();
  expect(events).toEqual([]);
});

test('runMany speaks once: what it did, what failed, then what it skipped', async () => {
  const { deps, events } = fakeDeps(p => (p.iid === 3 ? fail(409) : ok()));
  await runMany(
    { kind: 'mr', action: 'rebase' },
    [mr(1), mr(2), mr(3)],
    deps,
    1
  );
  expect(events.filter(e => e.startsWith('toast'))).toEqual([
    "toast rebase started on !1, !2; couldn't rebase !3 (409); 1 didn't need it",
  ]);
  expect(events.at(-1)).toBe('reload true');
});

test('runMany names the first four and counts the rest', async () => {
  const { deps, events } = fakeDeps();
  await runMany(
    { kind: 'mr', action: 'rebase' },
    [1, 2, 3, 4, 5, 6].map(mr),
    deps
  );
  expect(events).toContain('toast rebase started on !1, !2, !3, !4 +2 more');
});

test('runMany with zero targets does nothing: no toast, no reload', async () => {
  const { deps, events } = fakeDeps();
  await runMany({ kind: 'mr', action: 'rebase' }, [], deps);
  expect(events).toEqual([]);
});

test('runMany with every one failing lists them without a status', async () => {
  const { deps, events } = fakeDeps(() => fail(500));
  await runMany({ kind: 'mr', action: 'merge' }, [mr(1), mr(2)], deps);
  expect(events).toContain("toast couldn't merge !1, !2");
});

test('runMany launches quietly and reloads once', async () => {
  const { deps, events } = fakeDeps();
  await runMany({ kind: 'launch', flow: 'review' }, [mr(1), mr(2)], deps);
  expect(events).toEqual([
    'launch review !1 {"quiet":true}',
    'launch review !2 {"quiet":true}',
    'toast review started on !1, !2',
    'reload false',
  ]);
});

test('runMany keeps at most four requests in flight', async () => {
  let live = 0;
  let peak = 0;
  const deps: RunnerDeps = {
    post: async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise(resolve => setTimeout(resolve, 1));
      live--;
      return ok();
    },
    launch: async () => ok(),
    presence: () => null,
    addToast: () => {},
    startToast: () => ({ done: () => {}, fail: () => {}, note: () => {} }),
    reload: () => {},
    merging: { start: () => {}, fail: () => {} },
  };
  await runMany(
    { kind: 'mr', action: 'rebase' },
    [1, 2, 3, 4, 5, 6].map(mr),
    deps
  );
  expect(peak).toBe(4);
});

test('mapLimit never runs more than the limit at once', async () => {
  let live = 0;
  let peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async n => {
    live++;
    peak = Math.max(peak, live);
    await new Promise(resolve => setTimeout(resolve, 1));
    live--;
    return n * 2;
  });
  expect(peak).toBe(4);
  expect(out).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18]);
});

test('runBulk asks the picked person only on the MRs they can take', async () => {
  const { deps, events } = fakeDeps();
  await runBulk(
    {
      request: { kind: 'ask', ask: 'review' },
      targets: [mr(1), mr(2), mr(3)],
      selected: 3,
      pickTargets: new Map([['kim', [mr(1), mr(3)]]]),
    },
    { pick: 'kim' },
    deps
  );
  expect(events.filter(e => e.startsWith('post'))).toEqual([
    `post /nudge {"mrUrl":"${mr(1).webUrl}","iid":1,"reviewer":"kim","kind":"review"}`,
    `post /nudge {"mrUrl":"${mr(3).webUrl}","iid":3,"reviewer":"kim","kind":"review"}`,
  ]);
  expect(events).toContain("toast asked kim on !1, !3; 1 didn't need it");
});

test('runBulk says how many checked MRs did not need the action', async () => {
  const { deps, events } = fakeDeps();
  await runBulk(
    {
      request: { kind: 'launch', flow: 'doctor' },
      targets: [mr(7)],
      selected: 4,
    },
    {},
    deps
  );
  expect(events).toContain("toast doctor called on !7; 3 didn't need it");
});

test('runBulk does nothing for an ask without a pick or a one-row request', () => {
  const { deps } = fakeDeps();
  expect(
    runBulk(
      { request: { kind: 'ask', ask: 'review' }, targets: [mr(1)] },
      {},
      deps
    )
  ).toBeUndefined();
  expect(
    runBulk({ request: { kind: 'copy' }, targets: [mr(1)] }, {}, deps)
  ).toBeUndefined();
});

test('dispatchRowAction routes one-row requests to their handlers', async () => {
  const calls: string[] = [];
  const h: RowHandlers = {
    copy: m => calls.push(`copy !${m.iid}`),
    note: m => calls.push(`note !${m.iid}`),
    open: url => calls.push(`open ${url}`),
    viewReport: (m, lane) => calls.push(`view ${lane} !${m.iid}`),
    dismiss: (m, lane) => calls.push(`dismiss ${lane} !${m.iid}`),
    standDown: (m, on) => calls.push(`stand-down ${on} !${m.iid}`),
    dropReview: m => calls.push(`drop review !${m.iid}`),
    postSlack: m => calls.push(`post !${m.iid}`),
    slackPosts: m => calls.push(`slack posts !${m.iid}`),
    help: m => calls.push(`help !${m.iid}`),
  };
  const { deps, events } = fakeDeps();
  dispatchRowAction({ kind: 'copy' }, mr(7), {}, deps, h);
  dispatchRowAction({ kind: 'open', url: '' }, mr(7), {}, deps, h);
  dispatchRowAction(
    { kind: 'open', url: 'https://x.example' },
    mr(7),
    {},
    deps,
    h
  );
  dispatchRowAction(
    { kind: 'view-report', lane: 'respond' },
    mr(7),
    {},
    deps,
    h
  );
  dispatchRowAction({ kind: 'stand-down', on: true }, mr(7), {}, deps, h);
  dispatchRowAction({ kind: 'drop-review' }, mr(7), {}, deps, h);
  dispatchRowAction({ kind: 'slack-posts' }, mr(7), {}, deps, h);
  dispatchRowAction({ kind: 'help' }, mr(7), {}, deps, h);
  await dispatchRowAction(
    { kind: 'ask', ask: 'review' },
    mr(7),
    { pick: 'jo' },
    deps,
    h
  );
  expect(calls).toEqual([
    'copy !7',
    'open https://x.example',
    'view respond !7',
    'stand-down true !7',
    'drop review !7',
    'slack posts !7',
    'help !7',
  ]);
  expect(events).toContain(
    `post /nudge {"mrUrl":"${mr(7).webUrl}","iid":7,"reviewer":"jo","kind":"review"}`
  );
});

test('a respond launch carries the picked or request person', async () => {
  const { deps, events } = fakeDeps();
  const h = {} as RowHandlers;
  await dispatchRowAction(
    { kind: 'launch', flow: 'respond' },
    mr(7),
    { pick: 'john' },
    deps,
    h
  );
  await dispatchRowAction(
    { kind: 'launch', flow: 'respond', person: 'priya' },
    mr(8),
    {},
    deps,
    h
  );
  expect(events).toContain('launch respond !7 {"person":"john"}');
  expect(events).toContain('launch respond !8 {"person":"priya"}');
});

test('an ask carries its note to /nudge', async () => {
  const { deps, events } = fakeDeps();
  await runOne(
    {
      kind: 'ask',
      ask: 'review',
      reviewer: 'mira',
      note: 'mostly the retry path',
    },
    mr(7),
    deps
  );
  expect(events).toContain(
    `post /nudge {"mrUrl":"${mr(7).webUrl}","iid":7,"reviewer":"mira","kind":"review","note":"mostly the retry path"}`
  );
});

test('a bulk review skips MRs a peer is reviewing and names them', async () => {
  const { deps, events } = fakeDeps();
  deps.presence = (_flow, m) => (m.iid === 2 ? 'mira' : null);
  await runBulk(
    {
      request: { kind: 'launch', flow: 'review' },
      targets: [mr(1), mr(2)],
      selected: 2,
    },
    {},
    deps
  );
  expect(events).toEqual([
    'launch review !1 {"quiet":true}',
    'toast review started on !1; skipped !2, mira is reviewing',
    'reload false',
  ]);
});

test('the toast still shows when every selected MR was skipped for presence', async () => {
  const { deps, events } = fakeDeps();
  deps.presence = () => 'mira';
  await runBulk(
    {
      request: { kind: 'launch', flow: 'review' },
      targets: [mr(1)],
      selected: 1,
    },
    {},
    deps
  );
  expect(events).toEqual(['toast skipped !1, mira is reviewing']);
});

test('a presence skip on a GitHub PR names it #<n>', async () => {
  const { deps, events } = fakeDeps();
  deps.presence = () => 'mira';
  await runBulk(
    {
      request: { kind: 'launch', flow: 'review' },
      targets: [
        {
          iid: 7,
          webUrl: 'https://github.com/acme/webapp/pull/7',
          provider: 'github',
        } as BoardMR,
      ],
      selected: 1,
    },
    {},
    deps
  );
  expect(events).toEqual(['toast skipped #7, mira is reviewing']);
});

test("presence skips stay out of the didn't-need-it count", async () => {
  const { deps, events } = fakeDeps();
  deps.presence = (_flow, m) => (m.iid === 2 ? 'mira' : null);
  await runBulk(
    {
      request: { kind: 'launch', flow: 'review' },
      targets: [mr(1), mr(2)],
      selected: 3,
    },
    {},
    deps
  );
  expect(events[1]).toBe(
    "toast review started on !1; 1 didn't need it; skipped !2, mira is reviewing"
  );
});

test('presence never filters a respond bulk run', async () => {
  const { deps, events } = fakeDeps();
  deps.presence = () => 'mira';
  await runBulk(
    {
      request: { kind: 'launch', flow: 'respond' },
      targets: [mr(1)],
      selected: 1,
    },
    {},
    deps
  );
  expect(events[0]).toBe('launch respond !1 {"quiet":true}');
});

test('a bulk doctor skips MRs a live work run owns and names them', async () => {
  const { deps, events } = fakeDeps();
  deps.activeRun = (_flow, m) =>
    m.iid === 2
      ? { runId: 'run-7', stage: 'implement', name: 'Pip' }
      : m.iid === 3
        ? { runId: 'run-8', stage: null }
        : null;
  await runBulk(
    {
      request: { kind: 'launch', flow: 'doctor' },
      targets: [mr(1), mr(2), mr(3)],
      selected: 3,
    },
    {},
    deps
  );
  expect(events).toEqual([
    'launch doctor !1 {"quiet":true}',
    "toast doctor called on !1; skipped !2, Pip's run is active; skipped !3, a work run is active",
    'reload false',
  ]);
});

test('a bulk rebase skips MRs a live work run owns too', async () => {
  const { deps, events } = fakeDeps();
  deps.activeRun = (_flow, m) =>
    m.iid === 2 ? { runId: 'run-7', stage: 'implement', name: 'Pip' } : null;
  await runBulk(
    {
      request: { kind: 'launch', flow: 'rebase' },
      targets: [mr(1), mr(2)],
      selected: 2,
    },
    {},
    deps
  );
  expect(events).toEqual([
    'launch rebase !1 {"quiet":true}',
    "toast rebase ran on !1; skipped !2, Pip's run is active",
    'reload false',
  ]);
});

test('a bulk rebase launches only the targets and says how many it skipped', async () => {
  const { deps, events } = fakeDeps();
  await runBulk(
    {
      request: { kind: 'launch', flow: 'rebase' },
      targets: [mr(1), mr(3)],
      selected: 3,
    },
    {},
    deps
  );
  expect(events).toEqual([
    'launch rebase !1 {"quiet":true}',
    'launch rebase !3 {"quiet":true}',
    "toast rebase ran on !1, !3; 1 didn't need it",
    'reload false',
  ]);
});

test('a bulk rebase counts a stopped reply as failed and names its reason', async () => {
  const { deps, events } = fakeDeps();
  deps.launch = (_flow, m) =>
    runLaunchFlow(
      {
        post: async () =>
          m.iid === 2 ? ok({ stopped: 'tree is dirty' }) : ok({ synced: 'x' }),
        setQueued: () => {},
        rollback: () => {},
        addToast: () => {},
        startToast: () => ({ done: () => {}, fail: () => {}, note: () => {} }),
        reload: () => {},
        verbing: 'rebasing',
        noun: 'rebase',
        started: 'doctor called on the conflicts',
        stoppedMessage: r =>
          r.body?.stopped ? `couldn't rebase: ${r.body.stopped}` : undefined,
      },
      m,
      {}
    );
  await runMany({ kind: 'launch', flow: 'rebase' }, [mr(1), mr(2)], deps);
  expect(events).toEqual([
    "toast rebase ran on !1; couldn't launch rebase for !2 (tree is dirty)",
    'reload false',
  ]);
});

test('a bulk review counts a refused reply as failed and names its reason', async () => {
  const { deps, events } = fakeDeps();
  deps.launch = (_flow, m) =>
    runLaunchFlow(
      {
        post: async () =>
          m.iid === 2 ? ok({ refused: 'the acme plugin is turned off' }) : ok(),
        setQueued: () => {},
        rollback: () => {},
        addToast: () => {},
        startToast: () => ({ done: () => {}, fail: () => {}, note: () => {} }),
        reload: () => {},
        verbing: 'launching review',
        noun: 'review',
        started: 'review started',
      },
      m,
      {}
    );
  await runMany({ kind: 'launch', flow: 'review' }, [mr(1), mr(2)], deps);
  expect(events).toEqual([
    expect.stringMatching(
      /^toast .* on !1; couldn't launch review for !2 \(the acme plugin is turned off\)$/
    ),
    'reload false',
  ]);
});

test('the live-run skip never filters a review bulk run', async () => {
  const { deps, events } = fakeDeps();
  deps.activeRun = () => ({ runId: 'run-7', stage: 'implement' });
  await runBulk(
    {
      request: { kind: 'launch', flow: 'review' },
      targets: [mr(1)],
      selected: 1,
    },
    {},
    deps
  );
  expect(events[0]).toBe('launch review !1 {"quiet":true}');
});

const ghMr = (iid: number) =>
  ({
    iid,
    webUrl: `https://github.com/acme/webapp/pull/${iid}`,
    provider: 'github',
  }) as BoardMR;
const reply = (
  status: number,
  body: ActionResult['body'] = null
): ActionResult => ({ ok: status < 400, status, body, text: '' });
const merge = { kind: 'mr', action: 'merge' } as const;

test('a queued merge says it joined the queue and lets go of the row', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(200, { mergeQueued: { position: 2, state: 'QUEUED' } })
  );
  await runOne(merge, ghMr(7), deps);
  expect(events).toContain('done #7 joined the merge queue at position 2');
  expect(events.filter(e => /^release/.test(e))).toEqual(['release 7']);
  expect(events.some(e => /merge accepted/.test(e))).toBe(false);
});

test('a queued merge with no position leaves the position out', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(200, { mergeQueued: { position: null, state: 'QUEUED' } })
  );
  await runOne(merge, ghMr(7), deps);
  expect(events).toContain('done #7 joined the merge queue');
});

test('a merge with no answer keeps the hold and says it may still land', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(504, { reason: 'the merge may still land' })
  );
  await runOne(merge, ghMr(7), deps);
  expect(events).toContain('note no answer for #7; the merge may still land');
  expect(events.some(e => /^fail/.test(e))).toBe(false);
  expect(events.some(e => /^release/.test(e))).toBe(false);
});

test('a merge refused with 409 still settles the toast as failed', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(409, { reason: 'merge conflicts' })
  );
  await runOne(merge, ghMr(7), deps);
  expect(events).toContain("fail couldn't merge #7: merge conflicts");
  expect(events.some(e => /^note/.test(e))).toBe(false);
});

test('a reasonless 504 still settles the toast as failed', async () => {
  const { deps, events } = fakeDeps(() => reply(504));
  await runOne(merge, ghMr(7), deps);
  expect(events).toContain("fail couldn't merge #7 (504)");
  expect(events.some(e => /^note/.test(e))).toBe(false);
});

test('a cancel of auto-merge with no answer says it may still apply', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(504, { reason: 'it may still apply' })
  );
  await runOne({ kind: 'mr', action: 'cancelAutoMerge' }, ghMr(7), deps);
  expect(events).toContain('note no answer for #7; it may still apply');
});

test('a draft toggle with no answer says it may still apply', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(504, { reason: 'it may still apply' })
  );
  await runOne({ kind: 'draft', draft: true }, ghMr(7), deps);
  expect(events).toContain('note no answer for #7; it may still apply');
  expect(events.some(e => /couldn't/.test(e))).toBe(false);
});

test("a refused draft toggle toasts the forge's reason", async () => {
  const { deps, events } = fakeDeps(() => reply(409, { reason: 'x' }));
  await runOne({ kind: 'draft', draft: true }, ghMr(7), deps);
  expect(events).toContain("fail couldn't mark #7 draft: x");
});

test('a GitLab merge refusal keeps its wording and lets go of the row', async () => {
  const { deps, events } = fakeDeps(() =>
    reply(409, { reason: 'not approved yet' })
  );
  await runOne(merge, mr(7), deps);
  expect(events).toContain("fail couldn't merge !7: not approved yet");
  expect(events.filter(e => /^release/.test(e))).toEqual(['release 7']);
});

test('bulk merge names merged, queued and unanswered rows apart', async () => {
  const { deps, events } = fakeDeps(p =>
    p.iid === 8
      ? reply(200, { mergeQueued: { position: 1, state: 'QUEUED' } })
      : p.iid === 10
        ? reply(504, { reason: 'the merge may still land' })
        : reply(200)
  );
  await runMany(merge, [7, 8, 10].map(ghMr), deps);
  const summary = events.find(e => e.startsWith('toast ')) ?? '';
  expect(summary).toContain('merge accepted on #7');
  expect(summary).toContain('#8 joined the merge queue');
  expect(summary).toContain('no answer for #10 (the merge may still land)');
  expect(summary).not.toContain("couldn't");
  expect(events.filter(e => /^release/.test(e)).sort()).toEqual(['release 8']);
});

test('a refused auto-merge change on GitHub names the action readably', async () => {
  const { deps, events } = fakeDeps(() => reply(409, { reason: 'x' }));
  await runOne({ kind: 'mr', action: 'setAutoMerge' }, ghMr(7), deps);
  await runOne({ kind: 'mr', action: 'cancelAutoMerge' }, ghMr(7), deps);
  expect(events).toContain("fail couldn't arm auto-merge on #7: x");
  expect(events).toContain("fail couldn't cancel auto-merge on #7: x");
});

test('bulk merge keeps the merged list apart from the queued one', async () => {
  const { deps, events } = fakeDeps(p =>
    p.iid === 8
      ? reply(200, { mergeQueued: { position: 1, state: 'QUEUED' } })
      : reply(200)
  );
  await runMany(merge, [7, 9, 8].map(ghMr), deps);
  expect(events).toContain(
    'toast merge accepted on #7, #9; #8 joined the merge queue'
  );
});

test('a merge answered 504 with no reason releases the hold and keeps its wording', async () => {
  const { deps, events } = fakeDeps(() => reply(504));
  await runOne(merge, mr(7), deps);
  expect(events).toContain("fail couldn't merge !7 (504)");
  expect(events.filter(e => /^release/.test(e))).toEqual(['release 7']);
});

test('runOne ready posts /ready and words the steps it ran and the ones that failed', async () => {
  const a = fakeDeps(() =>
    ok({
      steps: [
        { kind: 'clearDraft', status: 'done' },
        { kind: 'label', status: 'done' },
        { kind: 'slack', status: 'failed', note: 'no channel' },
      ],
    } as never)
  );
  await runOne({ kind: 'ready' }, mr(7), a.deps);
  expect(a.events).toContain(`post /ready {"mrUrl":"${mr(7).webUrl}","iid":7}`);
  expect(a.events).toContain('toast setting !7 ready…');
  expect(a.events).toContain(
    'done !7: cleared draft, added label; posted to the team channel failed (no channel)'
  );
});

test('runOne ready with one action sends it and names only that step', async () => {
  const a = fakeDeps(() =>
    ok({ steps: [{ kind: 'label', status: 'done' }] } as never)
  );
  await runOne({ kind: 'ready', action: 'label' }, mr(7), a.deps);
  expect(a.events).toContain(
    `post /ready {"mrUrl":"${mr(7).webUrl}","iid":7,"action":"label"}`
  );
  expect(a.events).toContain('done !7: added label');
});

test('runOne ready words a done step that wrote nothing by its note', async () => {
  const a = fakeDeps(() =>
    ok({
      steps: [
        { kind: 'slack', status: 'done', note: 'already in slack' },
        {
          kind: 'notifyPeers',
          status: 'done',
          note: 'no teammates on mattstack',
        },
      ],
    } as never)
  );
  await runOne({ kind: 'ready' }, mr(7), a.deps);
  expect(a.events).toContain(
    'done !7: already in slack, no teammates on mattstack'
  );
});

test("runOne ready shows the server's plain-text refusal", async () => {
  const a = fakeDeps(() => fail(409, 'ready actions already running for !7\n'));
  await runOne({ kind: 'ready' }, mr(7), a.deps);
  expect(a.events).toContain(
    "fail couldn't set !7 ready: ready actions already running for !7"
  );
});

test('runMany ready names each MR whose steps failed apart from the clean ones', async () => {
  const a = fakeDeps(p =>
    p.iid === 2
      ? ok({
          steps: [
            { kind: 'label', status: 'done' },
            { kind: 'slack', status: 'failed', note: 'no channel' },
          ],
        } as never)
      : ok({ steps: [{ kind: 'label', status: 'done' }] } as never)
  );
  await runMany({ kind: 'ready' }, [mr(1), mr(2)], a.deps);
  expect(a.events.join('\n')).toContain(
    'ran ready actions on !1; !2: added label; posted to the team channel failed (no channel)'
  );
});

test('runOne ready words skipped team actions after the steps it ran', async () => {
  const a = fakeDeps(() =>
    ok({
      steps: [{ kind: 'clearDraft', status: 'done' }],
      skipped:
        "ready actions skipped: the team's ready code failed (Stopped after 50 ms)",
    } as never)
  );
  await runOne({ kind: 'ready' }, mr(7), a.deps);
  expect(a.events).toContain(
    "done !7: cleared draft; ready actions skipped: the team's ready code failed (Stopped after 50 ms)"
  );
});

test('runMany ready names an MR whose team actions were skipped apart from the clean ones', async () => {
  const a = fakeDeps(p =>
    p.iid === 2
      ? ok({
          steps: [{ kind: 'clearDraft', status: 'done' }],
          skipped: "ready actions skipped: the team's ready code failed (boom)",
        } as never)
      : ok({ steps: [{ kind: 'label', status: 'done' }] } as never)
  );
  await runMany({ kind: 'ready' }, [mr(1), mr(2)], a.deps);
  expect(a.events.join('\n')).toContain(
    "ran ready actions on !1; !2: cleared draft; ready actions skipped: the team's ready code failed (boom)"
  );
});
