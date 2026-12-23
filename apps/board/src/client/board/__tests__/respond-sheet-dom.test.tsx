/** The respond sheet decides every thread at once and builds the wire
    answer itself: every thread's pick, code-changes implied (`approve` with
    any fix, else the gate's own sentinel), `revise` only from the send-back
    action with its reason as the note, a trimmed thread note as
    `{ value, note }`, and a replies gate's checklist plus its
    disposition. */

import React from 'react';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { MotionGlobalConfig } from 'motion/react';
import { createRoot, type Root } from 'react-dom/client';

import type { GateRow } from '../../../gates/store.ts';
import type { BoardMRWithReview } from '../../types.ts';
import { DecisionQueueModal } from '../DecisionQueueModal.tsx';
import {
  installFakeResizeObserver,
  reserveOf,
} from './fake-resize-observer.ts';

GlobalRegistrator.register({ url: 'http://localhost/' });
// happy-dom's Web Animations stub rejects a cancelled animation, which motion
// raises as an unhandled error when a card folds; without `animate` motion
// falls back to its own frame loop.
delete (Element.prototype as { animate?: unknown }).animate;
// Folds finish at once, so an unticked card's body leaves the DOM in the
// same act() rather than after an exit animation.
MotionGlobalConfig.skipAnimations = true;

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const MR = {
  iid: 87,
  title: 'add retry to the fetch queue',
  sourceBranch: 'retry-queue',
  targetBranch: 'main',
  createdAt: new Date(Date.now() - 86_400_000).toISOString(),
  author: { username: 'alex', name: 'Alex Doe' },
  pipelineState: 'passed',
  behindTarget: null,
  blockers: { any: false, hasConflicts: false },
  reviews: { isApproved: false, given: 0, required: 1, remaining: 1 },
} as unknown as BoardMRWithReview;

const thread = (summary: string) =>
  JSON.stringify({
    'gate-ctx': 'thread@1',
    author: 'renee',
    severity: 'blocking',
    claim: { summary },
    verdict: { call: 'valid' },
    reply: { kind: 'verbatim', text: 'fixed, with a test.' },
  });

const threadQuestion = (n: number) => ({
  id: `thread-${n}`,
  label: `queue/enqueue.ts:${n * 10}`,
  multi: false,
  context: thread(`claim ${n}`),
  options: [
    { value: `reply:t${n}`, label: 'reply' },
    { value: `fix:t${n}`, label: 'fix' },
    { value: `skip:t${n}`, label: 'skip' },
  ],
});

function planGate(): GateRow {
  return {
    gateId: 'g-plan',
    subject: 'mr:https://gitlab.example.com/demo/app/-/merge_requests/87',
    kind: 'respond-plan',
    label: 'respond gate !87',
    status: 'open',
    openedAt: Date.now() - 60_000,
    context: JSON.stringify({
      'gate-ctx': 'plan@1',
      reviewer: 'renee',
      threads: { total: 2, blocking: 2 },
    }),
    questions: [
      threadQuestion(1),
      threadQuestion(2),
      {
        id: 'code-changes',
        label: 'Approve the proposed code changes?',
        multi: false,
        options: ['approve', 'revise', 'skip'],
      },
    ],
  };
}

function postGate(): GateRow {
  return {
    gateId: 'g-post',
    subject: 'mr:https://gitlab.example.com/demo/app/-/merge_requests/87',
    kind: 'respond-post',
    label: 'respond-post !87',
    status: 'open',
    openedAt: Date.now() - 60_000,
    context: JSON.stringify({
      'gate-ctx': 'post@1',
      reviewer: 'renee',
      replies: 2,
      fixes: [],
    }),
    questions: [
      {
        id: 'replies',
        label: 'Post which replies?',
        multi: true,
        context: JSON.stringify({
          'gate-ctx': 'replies@1',
          replies: [
            { thread: 'r1', file: 'a.ts:1', verb: 'reply', text: 'one' },
            { thread: 'r2', file: 'b.ts:2', verb: 'reply', text: 'two' },
          ],
        }),
        options: ['r1', 'r2'],
      },
      {
        id: 'disposition',
        label: 'After posting?',
        multi: false,
        options: ['resolve-addressed', 'leave-open'],
      },
    ],
  };
}

let root: Root;
let container: HTMLElement;
let posts: Array<{ url: string; body: unknown }>;
let answeredElsewhere: boolean;
let continues: number;
let closes: number;

beforeEach(() => {
  localStorage.clear();
  posts = [];
  answeredElsewhere = false;
  continues = 0;
  closes = 0;
  (globalThis as { fetch: unknown }).fetch = async (
    input: RequestInfo | URL,
    init?: { body?: string }
  ) => {
    const url = typeof input === 'string' ? input : input.toString();
    posts.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (answeredElsewhere && url === '/gate/answer')
      return new Response(
        JSON.stringify({
          ok: false,
          conflict: true,
          row: { answer: { answers: {}, by: 'pane' } },
        }),
        { status: 409 }
      );
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await React.act(async () => root.unmount());
  container.remove();
});

async function render(row: GateRow, mr: BoardMRWithReview = MR) {
  await React.act(async () => {
    root.render(
      <DecisionQueueModal
        gate={row}
        mr={mr}
        position={1}
        states={['active']}
        onClose={() => {
          closes++;
        }}
        onNext={() => {}}
        onBack={() => {}}
        onFocusPane={() => {}}
        onAnswered={() => {}}
        onContinue={() => {
          continues++;
        }}
      />
    );
  });
}

const $ = (selector: string) => document.body.querySelector(selector);

const planCards = () => [
  ...document.body.querySelectorAll<HTMLElement>('.tui-plan-card'),
];

/** A plan thread is picked on its card: the head's tick keeps it (unticked
    is skip), and the switch inside chooses fix or reply. Any other choice
    is an input carrying its value. */
async function pick(value: string) {
  const input = $(`input[value="${value}"]`) as HTMLInputElement | null;
  if (input) {
    await React.act(async () => {
      input.click();
    });
    return;
  }
  const m = /^(fix|reply|skip):t(\d+)$/.exec(value);
  const card = m ? planCards()[Number(m[2]) - 1] : undefined;
  if (!m || !card) throw new Error(`no choice ${value}`);
  const tick = card.querySelector<HTMLInputElement>(
    '.tui-reply-head input[type="checkbox"]'
  )!;
  if ((m[1] === 'skip') === tick.checked)
    await React.act(async () => {
      tick.click();
    });
  if (m[1] === 'skip') return;
  const label = m[1] === 'fix' ? 'Fix the code' : 'Reply only';
  const seg = [
    ...card.querySelectorAll<HTMLButtonElement>(
      '[data-part="segmented-option"]'
    ),
  ].find(b => b.textContent === label);
  if (!seg) throw new Error(`no switch ${label} for ${value}`);
  await React.act(async () => {
    seg.click();
  });
}

/** A note no longer has a control on the plan card; one restored from a
    saved draft still rides the answer. */
const seedNotes = (gateId: string, notes: Record<string, string>) =>
  localStorage.setItem(
    `gate-kit:draft:${gateId}`,
    JSON.stringify({ selections: {}, notes, texts: {}, item: null })
  );

const submit = () => $('.tui-sheet-submit') as HTMLButtonElement;

async function clickSubmit() {
  await React.act(async () => {
    submit().click();
    await new Promise(r => setTimeout(r, 0));
  });
}

const answer = () => posts.find(p => p.url === '/gate/answer')?.body;

test('every thread renders at once in the main column, each on its recommended pick', async () => {
  await render(planGate());
  expect(
    document.body.querySelectorAll('.tui-respond-list > .tui-plan-card')
  ).toHaveLength(2);
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 2 decided');
});

test("each thread's card is named by its thread and holds one fix-or-reply switch", async () => {
  await render(planGate());
  const cards = planCards();
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual(
    planGate()
      .questions.slice(0, 2)
      .map(q => q.label)
  );
  for (const card of cards) {
    const label = card.getAttribute('aria-label');
    expect(
      card
        .querySelector('.tui-reply-head input[type="checkbox"]')!
        .getAttribute('aria-label')
    ).toBe(`${label}: respond`);
    const groups = card.querySelectorAll('[role="group"]');
    expect(groups).toHaveLength(1);
    expect(groups[0]!.getAttribute('aria-label')).toBe(
      `Fix or reply on ${label}`
    );
    expect(
      [...groups[0]!.querySelectorAll('button')].map(b => b.textContent)
    ).toEqual(['Fix the code', 'Reply only']);
    expect(card.querySelector('input[type="radio"], textarea')).toBeNull();
  }
});

test('every thread opens decided, so submit is live from the start', async () => {
  await render(planGate());
  expect(submit().disabled).toBe(false);
  expect(submit().textContent).toBe('submit • 2 fixes');
  await pick('reply:t1');
  await pick('reply:t2');
  expect(submit().disabled).toBe(false);
  expect(submit().textContent).toBe('submit • 2 replies');
});

test('reset on the plan sheet puts every thread back on its recommended pick', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('skip:t2');
  await click($('.tui-sheet-reset'));
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 2 decided');
  expect(submit().disabled).toBe(false);
  expect(submit().textContent).toBe('submit • 2 fixes');
});

test('a thread the agent recommends skipping opens skipped, and reset skips it again', async () => {
  const gate = planGate();
  const q2 = gate.questions[1]!;
  gate.questions[1] = {
    ...q2,
    options: [
      { value: 'reply:t2', label: 'reply' },
      { value: 'fix:t2', label: 'fix' },
      { value: 'skip:t2', label: 'skip (Recommended)' },
    ],
  };
  await render(gate);
  const tick = () =>
    planCards()[1]!.querySelector(
      '.tui-reply-head input[type="checkbox"]'
    ) as HTMLInputElement;
  expect(tick().checked).toBe(false);
  expect(submit().textContent).toBe('submit • 1 fix • 1 skip');
  await pick('fix:t2');
  await click($('.tui-sheet-reset'));
  expect(tick().checked).toBe(false);
  expect(submit().textContent).toBe('submit • 1 fix • 1 skip');
});

async function pressSubmit() {
  await React.act(async () => {
    $('.tui-gate-sheet')!.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        metaKey: true,
        bubbles: true,
      })
    );
    await new Promise(r => setTimeout(r, 0));
  });
}

test('Cmd+Enter submits, and not while submit is off', async () => {
  const gate = planGate();
  gate.questions[2] = { ...gate.questions[2]!, options: ['approve', 'revise'] };
  await render(gate);
  await pick('reply:t1');
  await pick('reply:t2');
  await pressSubmit();
  expect(answer()).toBeUndefined();
  await pick('approve');
  await pressSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'reply:t1',
      'thread-2': 'reply:t2',
      'code-changes': 'approve',
    },
  });
});

test('with no fix picked, code-changes stays out of the rail and posts its sentinel', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('skip:t2');
  expect($('.tui-sheet-dock-question')).toBeNull();
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'reply:t1',
      'thread-2': 'skip:t2',
      'code-changes': 'skip',
    },
  });
});

test('a gate answered elsewhere offers continue, which retires it from the queue', async () => {
  answeredElsewhere = true;
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  await clickSubmit();
  expect($('.tui-sheet-lost')!.textContent).toContain('answered elsewhere');
  const cont = [
    ...document.body.querySelectorAll('.tui-sheet-lost button'),
  ].find(b => b.textContent === 'continue');
  await React.act(async () => {
    (cont as HTMLButtonElement).click();
  });
  expect(continues).toBe(1);
});

test('a plan gate without the skip sentinel asks code-changes in the dock', async () => {
  const gate = planGate();
  gate.questions[2] = { ...gate.questions[2]!, options: ['approve', 'revise'] };
  await render(gate);
  await pick('reply:t1');
  await pick('reply:t2');
  expect($('.tui-sheet-dock-question')).not.toBeNull();
  expect(submit().disabled).toBe(true);
  await pick('approve');
  expect(submit().disabled).toBe(false);
});

test('a fix implies approve: no code-changes question, submit is live', async () => {
  await render(planGate());
  await pick('fix:t1');
  await pick('reply:t2');
  expect($('.tui-sheet-dock-question')).toBeNull();
  expect($('input[value="approve"]')).toBeNull();
  expect(submit().disabled).toBe(false);
  expect(submit().textContent).toBe('submit • 1 fix • 1 reply');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'fix:t1',
      'thread-2': 'reply:t2',
      'code-changes': 'approve',
    },
  });
});

test('withdrawing the only fix drops code-changes back to the sentinel', async () => {
  await render(planGate());
  await pick('fix:t1');
  await pick('reply:t1');
  await pick('reply:t2');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'reply:t1',
      'thread-2': 'reply:t2',
      'code-changes': 'skip',
    },
  });
});

test("a thread's restored note travels trimmed with its pick", async () => {
  seedNotes('g-plan', { 'thread-1': '  say which test  ' });
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  await clickSubmit();
  expect(answer()).toMatchObject({
    answers: {
      'thread-1': { value: 'reply:t1', note: 'say which test' },
      'thread-2': 'reply:t2',
    },
  });
});

test('a replies gate posts its checklist and disposition', async () => {
  await render(postGate());
  expect($('.tui-sheet-list-title')!.textContent).toBe('Post which replies?');
  await pick('r2');
  await pick('resolve-addressed');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('1 of 2 selected');
  expect(submit().textContent).toBe('post 1 • resolve-addressed');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post',
    answers: { replies: ['r2'], disposition: 'resolve-addressed' },
  });
});

async function click(el: Element | null) {
  if (!el) throw new Error('nothing to click');
  await React.act(async () => {
    (el as HTMLElement).click();
  });
}

async function typeArea(label: string, text: string) {
  const area = $(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement;
  await React.act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!;
    setter.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('sending the plan back needs a reason and posts revise with it', async () => {
  await render(planGate());
  await pick('fix:t1');
  await click($('.tui-sheet-revise'));
  expect(submit().textContent).toBe('send back for revision');
  expect(submit().disabled).toBe(true);
  await typeArea(
    'What should the new plan change?',
    '  split the fix into its own MR  '
  );
  expect(submit().disabled).toBe(false);
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'fix:t1',
      'thread-2': 'fix:t2',
      'code-changes': {
        value: 'revise',
        note: 'split the fix into its own MR',
      },
    },
  });
});

test('a send-back reason survives leaving the gate and coming back', async () => {
  await render(planGate());
  await pick('fix:t1');
  await click($('.tui-sheet-revise'));
  await typeArea('What should the new plan change?', 'split the fix');
  await React.act(async () => root.unmount());
  root = createRoot(container);
  await render(planGate());
  const area = $(
    'textarea[aria-label="What should the new plan change?"]'
  ) as HTMLTextAreaElement | null;
  expect(area?.value).toBe('split the fix');
  expect(submit().textContent).toBe('send back for revision');
});

test('cancel leaves send-back mode and restores the submit', async () => {
  await render(planGate());
  await click($('.tui-sheet-revise'));
  await click($('.tui-sheet-reset'));
  expect(
    $('textarea[aria-label="What should the new plan change?"]')
  ).toBeNull();
  expect(submit().textContent).toBe('submit • 2 fixes');
});

test('a replies gate offers no send-back action', async () => {
  await render(postGate());
  expect($('.tui-sheet-revise')).toBeNull();
});

/** The answered plan gate a post gate follows: three threads, r1 and r2
    answered with replies, r3 skipped. */
function answeredPlan(): GateRow {
  return {
    ...planGate(),
    gateId: 'g-plan-done',
    status: 'answered',
    questions: ['r1', 'r2', 'r3'].map((id, i) => ({
      id: `thread-${i + 1}`,
      label: `${'abc'[i]}.ts:${i + 1}`,
      multi: false,
      context: thread(`claim ${id}`),
      options: [`reply:${id}`, `fix:${id}`, `skip:${id}`],
    })),
    answers: {
      'thread-1': 'reply:r1',
      'thread-2': 'reply:r2',
      'thread-3': 'skip:r3',
    },
  };
}

const withPlan = () =>
  ({ ...MR, gates: [answeredPlan()] }) as unknown as BoardMRWithReview;

test('with its plan gate on the row, the post step draws every plan thread as a card', async () => {
  await render(postGate(), withPlan());
  const cards = [...document.body.querySelectorAll('[data-step="post"]')];
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual([
    'a.ts:1',
    'b.ts:2',
    'c.ts:3',
  ]);
  expect(
    cards.map(c => c.querySelector('[data-outcome]')?.textContent)
  ).toEqual(['reply only', 'reply only', 'skipped']);
  expect(cards[0]!.querySelector('.tui-thread-claim')!.textContent).toBe(
    'claim r1'
  );
  expect(cards[2]!.textContent).toContain('Nothing to post for this thread.');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 2 posting');
});

test('a planned fix with nothing to post reads as held, never fixed', async () => {
  const plan = answeredPlan();
  plan.answers = { ...plan.answers, 'thread-3': 'fix:r3' };
  await render(postGate(), {
    ...MR,
    gates: [plan],
  } as unknown as BoardMRWithReview);
  const third = document.body.querySelectorAll('[data-step="post"]')[2]!;
  expect(third.querySelector('[data-outcome]')!.textContent).toBe('fix held');
});

test('the post step defaults every reply to post; hold keeps one back', async () => {
  await render(postGate(), withPlan());
  await pick('resolve-addressed');
  const holdFirst = document.body.querySelectorAll(
    '[data-step="post"] input[value="hold"]'
  )[0] as HTMLInputElement;
  await React.act(async () => {
    holdFirst.click();
  });
  expect($('.tui-sheet-list-tally')!.textContent).toBe('1 of 2 posting');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post',
    answers: { replies: ['r2'], disposition: 'resolve-addressed' },
  });
});

async function holdAll() {
  for (const hold of document.body.querySelectorAll(
    '[data-step="post"] input[value="hold"]'
  ))
    await React.act(async () => {
      (hold as HTMLInputElement).click();
    });
}

test('replies held on the post step stay held after leaving and coming back', async () => {
  await render(postGate(), withPlan());
  await holdAll();
  expect($('.tui-sheet-list-tally')!.textContent).toBe('0 of 2 posting');
  await React.act(async () => root.unmount());
  root = createRoot(container);
  await render(postGate(), withPlan());
  expect($('.tui-sheet-list-tally')!.textContent).toBe('0 of 2 posting');
});

test('reset on the post step restores the default of posting every reply', async () => {
  await render(postGate(), withPlan());
  await holdAll();
  await click($('.tui-sheet-reset'));
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 2 posting');
});

test('without its plan gate the post step keeps the plain checklist', async () => {
  await render(postGate());
  expect($('[data-step="post"]')).toBeNull();
  expect($('[data-gate-ctx="replies"]')).not.toBeNull();
});

/** The per-thread post gate: one multi question per offered thread with a
    post and a resolve option, resolve recommended on the fix only. */
function perThreadPostGate(): GateRow {
  const replyQ = (
    n: number,
    thread: string,
    verb: 'fix' | 'reply',
    text: string
  ) => ({
    id: `thread-${n}`,
    label: `${'ab'[n - 1]}.ts:${n}`,
    multi: true,
    context: JSON.stringify({
      'gate-ctx': 'reply@1',
      thread,
      file: `${'ab'[n - 1]}.ts:${n}`,
      verb,
      ...(verb === 'fix' ? { sha: 'ab12cd3' } : {}),
      text,
    }),
    options: [
      { value: `post:${thread}`, label: 'Post (Recommended)' },
      {
        value: `resolve:${thread}`,
        label: verb === 'fix' ? 'Resolve (Recommended)' : 'Resolve',
      },
    ],
  });
  return {
    ...postGate(),
    gateId: 'g-post-threads',
    questions: [
      replyQ(1, 'r1', 'fix', 'Fixed -- a.ts:1 now guards the retry.'),
      replyQ(2, 'r2', 'reply', 'The delay is fixed by design.'),
    ],
  };
}

const directionThread = (summary: string) =>
  JSON.stringify({
    'gate-ctx': 'thread@1',
    author: 'renee',
    severity: 'blocking',
    claim: { summary },
    verdict: { call: 'valid' },
    reply: { kind: 'direction', text: 'say the delay is by design.' },
  });

/** The plan the per-thread post step follows: a fix (r1); a reply override
    (r2, whose card showed only a direction, so Gate 2 offers its redraft);
    a skip (r3); and a reply-only thread (r4) Gate 2 does not offer, which
    posts as Gate 1 decided it, edited there when `text` is given. */
const withFixPlan = (text?: string) => {
  const plan = answeredPlan();
  plan.questions = [
    plan.questions[0]!,
    { ...plan.questions[1]!, context: directionThread('claim r2') },
    plan.questions[2]!,
    {
      id: 'thread-4',
      label: 'd.ts:4',
      multi: false,
      context: thread('claim r4'),
      options: ['reply:r4', 'fix:r4', 'skip:r4'],
    },
  ];
  plan.answers = {
    ...plan.answers,
    'thread-1': 'fix:r1',
    'thread-4': text ? { value: 'reply:r4', text } : 'reply:r4',
  };
  return { ...MR, gates: [plan] } as unknown as BoardMRWithReview;
};

/** Every card on the post step in order: a reply card, or a plan thread
    with nothing for this gate to decide. */
const postCards = () => [
  ...document.body.querySelectorAll<HTMLElement>(
    '.tui-respond-list > article.tui-reply-card, .tui-respond-list > [data-step="post"]'
  ),
];
/** A reply card's two ticks sit on the tab under its reply; a card whose
    reply did not fit the gate keeps the plain ticks. */
const control = (card: HTMLElement, value: 'post' | 'resolve') =>
  card.querySelector<HTMLInputElement>(
    `input[aria-label="${card.getAttribute('aria-label')}: ${
      value === 'post' ? 'post reply' : 'resolve thread'
    }"]`
  ) ?? card.querySelector<HTMLInputElement>(`input[value="${value}"]`);
/** Holding a reply is unticking its post box; a held reply stays held. */
const holdReply = (card: HTMLElement) =>
  React.act(async () => {
    const post = control(card, 'post')!;
    if (post.checked) post.click();
  });

test('per-thread post step: a card per plan thread, each reply with a post tick and a resolve tick', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const cards = postCards();
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual([
    'a.ts:1',
    'b.ts:2',
    'c.ts:3',
    'd.ts:4',
  ]);
  for (const card of cards.slice(0, 2)) {
    expect(control(card, 'post')?.type).toBe('checkbox');
    expect(control(card, 'resolve')?.type).toBe('checkbox');
  }
  expect(cards[2]!.textContent).toContain('Nothing to post for this thread.');
  expect(control(cards[2]!, 'resolve')).toBeNull();
  expect(control(cards[3]!, 'resolve')).toBeNull();
  // A post card approves the reply as shown; it takes no note.
  expect(
    document.body.querySelector('[data-step="post"] .tui-gate-note')
  ).toBeNull();
});

test('per-thread post step starts from the recommended picks: post everywhere, resolve on the fix', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const [fix, reply] = postCards();
  expect(control(fix!, 'post')!.checked).toBe(true);
  expect(control(fix!, 'resolve')!.checked).toBe(true);
  expect(control(reply!, 'post')!.checked).toBe(true);
  expect(control(reply!, 'resolve')!.checked).toBe(false);
  expect($('.tui-sheet-list-tally')!.textContent).toBe('3 of 3 posting');
  expect(submit().textContent).toBe('post 3 • resolve 1');
});

test('hold plus resolve resolves the thread without posting its reply', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await holdReply(reply);
  await React.act(async () => control(reply, 'resolve')!.click());
  expect(submit().textContent).toBe('post 2 • resolve 2');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post-threads',
    answers: {
      'thread-1': ['post:r1', 'resolve:r1'],
      'thread-2': ['resolve:r2'],
    },
  });
});

test('holding every offered thread with nothing resolved submits empty picks; the reply-only thread still posts', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const [fix, reply] = postCards();
  await holdReply(fix!);
  await React.act(async () => control(fix!, 'resolve')!.click());
  await holdReply(reply!);
  expect(submit().textContent).toBe('post 1');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('1 of 3 posting');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post-threads',
    answers: { 'thread-1': [], 'thread-2': [] },
  });
});

test('reset on the per-thread post step restores the recommended picks', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await holdReply(reply);
  await click($('.tui-sheet-reset'));
  const [fix, again] = postCards();
  expect(control(again!, 'post')!.checked).toBe(true);
  expect(control(fix!, 'resolve')!.checked).toBe(true);
  expect(submit().textContent).toBe('post 3 • resolve 1');
});

test('the dock lists each thread with what the submit does to it', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const rows = [
    ...document.body.querySelectorAll(
      '[data-card="responses"] .tui-sheet-card-row'
    ),
  ].map(r => r.textContent);
  expect(rows).toEqual(['postresolvea.ts:1', 'postb.ts:2', 'postd.ts:4']);
});

test('without its plan gate, each per-thread question still draws its reply and its controls', async () => {
  await render(perThreadPostGate());
  const cards = postCards();
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual([
    'a.ts:1',
    'b.ts:2',
  ]);
  expect(cards[0]!.textContent).toContain(
    'Fixed -- a.ts:1 now guards the retry.'
  );
  expect(cards[0]!.querySelector('.tui-reply-status')?.textContent).toBe(
    'Fixedab12cd3'
  );
  expect(control(cards[1]!, 'resolve')?.checked).toBe(false);
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 2 posting');
});

test('without its plan gate, each thread is one reply card: head mark and status, your reply, post and resolve in its footer', async () => {
  await render(perThreadPostGate());
  const [fix] = postCards();
  expect(fix!.tagName).toBe('ARTICLE');
  expect(fix!.querySelector('.tui-thread-card')).toBeNull();
  const head = fix!.querySelector('.tui-reply-head')!;
  const title = head.querySelector('.tui-reply-title')!;
  expect(title.textContent).toBe('a.ts:1');
  expect(title.hasAttribute('data-file')).toBe(true);
  expect(head.querySelector('.tui-reply-status')!.textContent).toBe(
    'Fixedab12cd3'
  );
  expect(head.querySelector('input')).toBeNull();
  expect(head.querySelector('.tui-reply-mark')).not.toBeNull();
  expect(fix!.querySelector('.tui-cte-lead')!.textContent).toBe('You:');
  const foot = fix!.querySelector('.tui-cte-footer')!;
  expect(foot.textContent).toBe('Post replyResolve thread');
  expect(foot.contains(control(fix!, 'post'))).toBe(true);
  expect(foot.contains(control(fix!, 'resolve'))).toBe(true);
});

test('an unticked post tick holds the reply in place and keeps both ticks', async () => {
  await render(perThreadPostGate());
  const card = () => postCards()[1]!;
  await holdReply(card());
  expect(control(card(), 'post')!.checked).toBe(false);
  expect(card().querySelector('.tui-cte')).toBeNull();
  const held = card().querySelector('.tui-reply-held')!;
  expect(held.textContent).toContain('No reply, stays unresolved');
  const resolve = control(card(), 'resolve')!;
  expect(resolve.closest('.tui-cte-footer')).not.toBeNull();
  expect(resolve.checked).toBe(false);
  await React.act(async () => resolve.click());
  expect(held.textContent).toContain('Not posting');
  expect(held.textContent).not.toContain('stays unresolved');
});

/** The same gate after `gate-ctx.sh fit` went over budget: every context,
    the gate's own included, flattened to prose. */
function prosePostGate(): GateRow {
  const gate = perThreadPostGate();
  return {
    ...gate,
    gateId: 'g-post-prose',
    context:
      "Posting replies to renee's review · 2 replies · fix pushed ab12cd3",
    questions: gate.questions.map((q, i) => ({
      ...q,
      context: [
        'a.ts:1 FIX · ab12cd3: Fixed -- a.ts:1 now guards the retry.',
        'b.ts:2 REPLY: The delay is fixed by design.',
      ][i],
    })),
  };
}

test('a per-thread gate flattened to prose still opens the post step with its defaults', async () => {
  await render(prosePostGate());
  const cards = postCards();
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual([
    'a.ts:1',
    'b.ts:2',
  ]);
  expect(cards[0]!.textContent).toContain(
    'a.ts:1 FIX · ab12cd3: Fixed -- a.ts:1 now guards the retry.'
  );
  expect(control(cards[0]!, 'resolve')!.checked).toBe(true);
  expect(control(cards[1]!, 'resolve')!.checked).toBe(false);
  expect($('.tui-sheet-context-card')!.textContent).toContain(
    "Posting replies to renee's review"
  );
  expect(submit().textContent).toBe('post 2 • resolve 1');
});

test('a thread with no usable reply context says where to read it, never raw JSON', async () => {
  const gate = perThreadPostGate();
  gate.questions = [
    { ...gate.questions[0]!, context: undefined },
    {
      ...gate.questions[1]!,
      context: JSON.stringify({
        'gate-ctx': 'reply@1',
        thread: 'r9',
        file: 'z.ts:9',
        verb: 'reply',
        text: 'a different thread',
      }),
    },
  ];
  await render(gate);
  const cards = postCards();
  for (const card of cards) {
    expect(card.textContent).toContain(
      'The reply text did not fit the gate; read it in the pane.'
    );
    expect(card.textContent).not.toContain('gate-ctx');
  }
});

test('each resolve checkbox is named by its thread', async () => {
  await render(perThreadPostGate(), withFixPlan());
  expect(
    postCards()
      .slice(0, 2)
      .map(c => control(c, 'resolve')!.getAttribute('aria-label'))
  ).toEqual(['a.ts:1: resolve thread', 'b.ts:2: resolve thread']);
});

test('a dock question on a per-thread gate joins the submit label once picked', async () => {
  const gate = perThreadPostGate();
  gate.questions = [
    ...gate.questions,
    {
      id: 'next',
      label: 'Next',
      multi: false,
      options: ['proceed', 'iterate', 'hold'],
    },
  ];
  await render(gate, withFixPlan());
  expect(submit().disabled).toBe(true);
  await pick('proceed');
  expect(submit().textContent).toBe('post 3 • resolve 1 • proceed');
  expect(submit().disabled).toBe(false);
});

test('a held thread stays held after leaving the per-thread post step and coming back', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await holdReply(reply);
  expect(submit().textContent).toBe('post 2 • resolve 1');
  await React.act(async () => root.unmount());
  root = createRoot(container);
  await render(perThreadPostGate(), withFixPlan());
  expect(control(postCards()[1]!, 'post')!.checked).toBe(false);
  expect(submit().textContent).toBe('post 2 • resolve 1');
});

/** A per-thread post gate that also answers an Overview comment: its
    question offers post alone, since that discussion cannot be resolved. */
function overviewPostGate(): GateRow {
  const gate = perThreadPostGate();
  return {
    ...gate,
    gateId: 'g-post-overview',
    questions: [
      ...gate.questions,
      {
        id: 'thread-3',
        label: 'Overview comment',
        multi: true,
        context: JSON.stringify({
          'gate-ctx': 'reply@1',
          thread: 'n1',
          file: 'Overview comment',
          verb: 'reply',
          text: 'Good catch, the follow-up is linked now.',
        }),
        options: [{ value: 'post:n1', label: 'Post (Recommended)' }],
      },
    ],
  };
}

const dockRowTexts = () =>
  [
    ...document.body.querySelectorAll(
      '[data-card="responses"] .tui-sheet-card-row'
    ),
  ].map(r => r.textContent);

test('an Overview comment reply offers post and no resolve, starts posting, and counts like any reply', async () => {
  await render(overviewPostGate());
  const card = postCards()[2]!;
  expect(card.getAttribute('aria-label')).toBe('Overview comment');
  expect(control(card, 'post')!.checked).toBe(true);
  expect(control(card, 'resolve')).toBeNull();
  expect($('.tui-sheet-list-tally')!.textContent).toBe('3 of 3 posting');
  expect(submit().textContent).toBe('post 3 • resolve 1');
  expect(dockRowTexts()).toEqual([
    'postresolvea.ts:1',
    'postb.ts:2',
    'postOverview comment',
  ]);
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post-overview',
    answers: {
      'thread-1': ['post:r1', 'resolve:r1'],
      'thread-2': ['post:r2'],
      'thread-3': ['post:n1'],
    },
  });
});

test('holding an Overview comment reply posts nothing for it', async () => {
  await render(overviewPostGate());
  await holdReply(postCards()[2]!);
  expect(submit().textContent).toBe('post 2 • resolve 1');
  expect(dockRowTexts()[2]).toBe('holdOverview comment');
  await clickSubmit();
  expect(
    (answer() as { answers: Record<string, unknown> }).answers['thread-3']
  ).toEqual([]);
});

const listTitle = () => $('.tui-sheet-list-title')!.textContent;
const sheetTitle = () => $('.tui-sheet-round-n')!.textContent;
const contextLead = () =>
  $('.tui-sheet-context-card .tui-id-card-lead')!.textContent;

test('a post sheet mixing threads and Overview comments says both in its heading', async () => {
  await render(overviewPostGate());
  expect(listTitle()).toBe('Post replies on 3 threads and comments');
  expect(sheetTitle()).toBe('Respond to renee');
  expect(contextLead()).toBe('renee reviewed your merge request');
});

/** A plan gate whose every item is one of the person's Overview comments. */
function commentsOnlyPlanGate(): GateRow {
  const gate = planGate();
  return {
    ...gate,
    gateId: 'g-plan-comments',
    questions: gate.questions.map(q =>
      q.id.startsWith('thread-') ? { ...q, label: 'Overview comment' } : q
    ),
  };
}

test('someone who only commented: the heading counts comments and the lead says commented', async () => {
  await render(commentsOnlyPlanGate());
  expect(listTitle()).toBe('2 comments');
  expect(sheetTitle()).toBe('Respond to renee');
  expect(contextLead()).toBe('renee commented on your merge request');
  expect($('[data-chip="threads"]')!.textContent).toBe('2 comments');
});

test('one Overview comment beside a thread reads as threads and comments, reviewed', async () => {
  const gate = planGate();
  gate.questions[1] = { ...gate.questions[1]!, label: 'Overview comment' };
  await render(gate);
  expect(listTitle()).toBe('2 threads and comments');
  expect($('[data-chip="threads"]')!.textContent).toBe(
    '2 threads and comments'
  );
  expect(contextLead()).toBe('renee reviewed your merge request');
});

const respondingTo = (person: string, respondTargets: unknown[] = []) =>
  ({
    ...MR,
    respond: { status: 'triaging', person, responseRound: 1 },
    respondTargets,
  }) as unknown as BoardMRWithReview;

test('the sheet names the person the live respond run answers, by the name the board knows', async () => {
  await render(
    planGate(),
    respondingTo('john', [
      { username: 'john', name: 'John Ward', openThreads: 2, openComments: 0 },
    ])
  );
  expect(sheetTitle()).toBe('Respond to John');
  expect(listTitle()).toBe('2 threads');
  expect(contextLead()).toBe('John reviewed your merge request');
});

test("a parked gate from an earlier run names its own reviewer, not the live run's person", async () => {
  await render(planGate(), {
    ...MR,
    respond: {
      status: 'triaging',
      person: 'priya',
      responseRound: 1,
      startedAt: Date.now(),
    },
  } as unknown as BoardMRWithReview);
  expect(sheetTitle()).toBe('Respond to renee');
  expect(listTitle()).toBe('2 threads');
  expect(contextLead()).toBe('renee reviewed your merge request');
});

test('a post sheet names the live run person too, and falls back to the handle', async () => {
  await render(perThreadPostGate(), respondingTo('john'));
  expect(sheetTitle()).toBe('Respond to john');
  expect(listTitle()).toBe('Post replies on 2 threads');
  expect(contextLead()).toBe('john reviewed your merge request');
});

const seedTexts = (
  texts: Record<string, string>,
  selections?: Record<string, string[]>
) =>
  localStorage.setItem(
    `gate-kit:draft:g-post-threads`,
    JSON.stringify({
      selections: selections ?? {
        'thread-1': ['post:r1', 'resolve:r1'],
        'thread-2': ['post:r2'],
      },
      notes: {},
      texts,
      item: null,
    })
  );

test('an edited posting thread answers with its text; the others stay bare', async () => {
  seedTexts({ 'thread-1': '\nFixed, and the retry is now bounded.  ' });
  await render(perThreadPostGate(), withFixPlan());
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post-threads',
    answers: {
      'thread-1': {
        value: ['post:r1', 'resolve:r1'],
        text: 'Fixed, and the retry is now bounded.',
      },
      'thread-2': ['post:r2'],
    },
  });
});

test('a held thread keeps its edit out of the answer', async () => {
  seedTexts(
    { 'thread-2': 'edited but held' },
    { 'thread-1': ['post:r1'], 'thread-2': [] }
  );
  await render(perThreadPostGate(), withFixPlan());
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post-threads',
    answers: { 'thread-1': ['post:r1'], 'thread-2': [] },
  });
});

test('an emptied reply on a posting thread disables submit', async () => {
  seedTexts({ 'thread-2': '   ' });
  await render(perThreadPostGate(), withFixPlan());
  expect(submit().disabled).toBe(true);
});

/** The reply's field: its text area while open, else the rendered reply
    that opens it on a click. */
const replyBox = (card: HTMLElement) =>
  card.querySelector<HTMLTextAreaElement>('textarea.tui-composer-input');
const replyView = (card: HTMLElement) =>
  card.querySelector<HTMLElement>('.tui-cte-view');
const replyText = (card: HTMLElement) =>
  replyBox(card)?.value ?? replyView(card)?.textContent ?? null;
const isEdited = (card: HTMLElement) =>
  card.querySelector('[data-section="comment"][data-edited]') !== null;
const heldText = (card: HTMLElement) =>
  card.querySelector('.tui-reply-held-text')?.textContent ?? null;
async function openReply(card: HTMLElement) {
  if (!replyBox(card))
    await React.act(async () => {
      replyView(card)!.click();
    });
  return replyBox(card)!;
}
async function typeInto(card: HTMLElement, text: string) {
  const el = await openReply(card);
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value'
    )!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test('the reply reads as the draft under your name, and a click opens it seeded with the draft', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  expect(replyBox(reply)).toBeNull();
  expect(replyView(reply)!.textContent).toBe('The delay is fixed by design.');
  expect(replyView(reply)!.hasAttribute('aria-readonly')).toBe(false);
  expect(reply.querySelector('.tui-cte-lead')!.textContent).toBe('You:');
  const box = await openReply(reply);
  expect(box.value).toBe('The delay is fixed by design.');
  expect(document.activeElement).toBe(box);
});

test('a changed reply is marked edited and posts; reset to draft clears both', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await typeInto(reply, 'The delay is fixed by design; see retry.ts.');
  expect(isEdited(reply)).toBe(true);
  const reset = reply.querySelector<HTMLButtonElement>(
    'button[aria-label="Reply on b.ts:2: reset to draft"]'
  )!;
  expect(reset.textContent).toBe('Reset to draft');
  await React.act(async () => reset.click());
  expect(isEdited(reply)).toBe(false);
  expect(replyText(reply)).toBe('The delay is fixed by design.');
  expect(document.activeElement).toBe(replyBox(reply));
});

test('an edit survives hold and back to post, and is what posts', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await typeInto(reply, 'Kept on purpose.');
  const post = control(reply, 'post')!;
  await React.act(async () => {
    post.focus();
    post.click();
  });
  expect(reply.querySelector('.tui-cte')).toBeNull();
  expect(heldText(reply)).toBe('Kept on purpose.');
  expect(document.activeElement).toBe(control(reply, 'post'));
  await React.act(async () => control(reply, 'post')!.click());
  expect(document.activeElement).toBe(control(reply, 'post'));
  expect(replyText(reply)).toBe('Kept on purpose.');
  expect(isEdited(reply)).toBe(true);
  await clickSubmit();
  expect(
    (answer() as { answers: Record<string, unknown> }).answers['thread-2']
  ).toEqual({
    value: ['post:r2'],
    text: 'Kept on purpose.',
  });
});

test('an emptied reply says so on its card', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await typeInto(reply, '  ');
  expect(reply.textContent).toContain('the comment is empty');
  expect(submit().disabled).toBe(true);
  const hint = replyBox(reply)!.getAttribute('aria-describedby');
  expect(hint && document.getElementById(hint)?.textContent).toBe(
    'the comment is empty'
  );
  expect(replyBox(reply)!.getAttribute('aria-invalid')).toBe('true');
});

test('the dock reset restores the picks but keeps an edited reply', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await typeInto(reply, 'Kept on purpose.');
  await holdReply(reply);
  await click($('.tui-sheet-reset'));
  const again = postCards()[1]!;
  expect(control(again, 'post')!.checked).toBe(true);
  expect(isEdited(again)).toBe(true);
  expect(replyText(again)).toBe('Kept on purpose.');
  await clickSubmit();
  expect(
    (answer() as { answers: Record<string, unknown> }).answers['thread-2']
  ).toEqual({ value: ['post:r2'], text: 'Kept on purpose.' });
});

const DOCK_EMPTY = 'a reply is empty: write it or hold the thread';

test('the dock says why submit is off while a posting reply is empty', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const dock = () => $('.tui-sheet-dock')!.textContent;
  expect(dock()).not.toContain(DOCK_EMPTY);
  const reply = postCards()[1]!;
  await typeInto(reply, '');
  expect(dock()).toContain(DOCK_EMPTY);
  await holdReply(reply);
  expect(dock()).not.toContain(DOCK_EMPTY);
  expect(submit().disabled).toBe(false);
});

test('the reply controls are named by their thread', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await typeInto(reply, 'Kept on purpose.');
  expect(
    [...reply.querySelectorAll('.tui-composer-act')].map(b =>
      b.getAttribute('aria-label')
    )
  ).toEqual(['Reply on b.ts:2: reset to draft']);
  expect(replyBox(reply)!.getAttribute('aria-label')).toBe('Reply on b.ts:2');
  expect(replyBox(reply)!.hasAttribute('aria-describedby')).toBe(false);
  expect(control(reply, 'post')!.getAttribute('aria-label')).toBe(
    'b.ts:2: post reply'
  );
});

test('an edit is marked in the reply field only, never in the card head', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const fix = postCards()[0]!;
  await typeInto(fix, 'Fixed, and bounded.');
  expect(isEdited(fix)).toBe(true);
  const head = fix.querySelector('.tui-reply-head')!;
  expect(head.textContent).not.toContain('dited');
  expect(head.querySelector('[data-edited]')).toBeNull();
});

test('Escape in a field leaves the field, not the sheet; a second Escape reaches the sheet', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const card = postCards()[1]!;
  const box = await openReply(card);
  const esc = (el: Element) =>
    React.act(async () => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      );
    });
  // The sheet's Escape listener sits on the document; counting what reaches
  // it keeps the test free of the layer stack other files leave behind.
  let reached = 0;
  const onDoc = (e: KeyboardEvent) => {
    if (e.key === 'Escape') reached++;
  };
  document.addEventListener('keydown', onDoc);
  try {
    await esc(box);
    expect(card.querySelector('.tui-cte')!.hasAttribute('data-editing')).toBe(
      false
    );
    expect(document.activeElement).toBe(replyView(card));
    expect(reached).toBe(0);
    expect(closes).toBe(0);
    await esc(document.body);
    expect(reached).toBe(1);
  } finally {
    document.removeEventListener('keydown', onDoc);
  }
});

test('a held reply tells assistive tech through its unticked post tick', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await holdReply(reply);
  const tick = control(reply, 'post')!;
  expect(tick.getAttribute('aria-label')).toBe('b.ts:2: post reply');
  expect(tick.checked).toBe(false);
  expect(reply.getAttribute('aria-label')).toBe('b.ts:2');
});

test('a card whose reply did not fit the gate offers no edit', async () => {
  const gate = perThreadPostGate();
  gate.questions = [
    { ...gate.questions[0]!, context: undefined },
    gate.questions[1]!,
  ];
  await render(gate);
  const [unfit, fit] = postCards();
  expect(unfit!.textContent).toContain(
    'The reply text did not fit the gate; read it in the pane.'
  );
  expect(unfit!.querySelector('.tui-cte')).toBeNull();
  expect(replyView(fit!)!.hasAttribute('aria-readonly')).toBe(false);
});

test('without its plan gate, an edited reply is still marked edited', async () => {
  await render(perThreadPostGate());
  const reply = postCards()[1]!;
  await typeInto(reply, 'Kept on purpose.');
  expect(isEdited(reply)).toBe(true);
});

test('a reply pick on the plan sheet can be edited and answers with its text', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  const card = planCards()[0]!;
  await typeInto(card, 'fixed in the next push, with a test.');
  expect(isEdited(card)).toBe(true);
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': {
        value: 'reply:t1',
        text: 'fixed in the next push, with a test.',
      },
      'thread-2': 'reply:t2',
      'code-changes': 'skip',
    },
  });
});

test('a fix or skip pick offers no edit, and an edit made under reply is not sent after switching to fix', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('skip:t2');
  const card = planCards()[0]!;
  await typeInto(card, 'an edit');
  await pick('fix:t1');
  expect(card.querySelector('.tui-cte')).toBeNull();
  expect(planCards()[1]!.hasAttribute('data-off')).toBe(true);
  expect(planCards()[1]!.querySelector('.tui-cte')).toBeNull();
  await clickSubmit();
  expect(
    (answer() as { answers: Record<string, unknown> }).answers['thread-1']
  ).toBe('fix:t1');
});

test('the dock says what happens next on the plan sheet', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  expect($('.tui-sheet-dock-next')!.textContent).toBe('Next, 2 replies post.');
  await pick('fix:t1');
  expect($('.tui-sheet-dock-next')!.textContent).toBe(
    'Next, 1 fix gets implemented, then you approve 1 reply before anything posts.'
  );
  await pick('skip:t1');
  await pick('skip:t2');
  expect($('.tui-sheet-dock-next')!.textContent).toBe('Next, nothing posts.');
  expect(submit().textContent).toBe('submit • 2 skips');
  await pick('fix:t1');
  await pick('fix:t2');
  expect(submit().textContent).toBe('submit • 2 fixes');
});

test('the plan dock says what comes next from the first paint, every thread on its pick', async () => {
  await render(planGate());
  expect($('.tui-sheet-dock-next')!.textContent).toBe(
    'Next, 2 fixes get implemented, then you approve 2 replies before anything posts.'
  );
  await pick('reply:t1');
  await pick('reply:t2');
  expect($('.tui-sheet-dock-next')!.textContent).toBe('Next, 2 replies post.');
});

const caption = (card: HTMLElement) =>
  card.querySelector('.tui-composer-k')!.textContent;

test('a plan card shows only what will post: a fix pick says what gets fixed, and reply brings the edit back', async () => {
  await render(planGate());
  const card = planCards()[0]!;
  expect(card.querySelector('.tui-plan-fix')!.textContent).toBe('fix');
  expect(card.querySelector('.tui-cte')).toBeNull();
  await pick('reply:t1');
  await pick('reply:t2');
  expect(card.querySelector('.tui-plan-fix')).toBeNull();
  expect(card.querySelector('.tui-cte-lead')!.textContent).toBe('You:');
  expect(replyText(card)).toBe('fixed, with a test.');
  await typeInto(card, 'fixed in the next push, with a test.');
  await pick('fix:t1');
  expect(card.querySelector('.tui-plan-fix')!.textContent).toBe('fix');
  expect(card.querySelector('.tui-cte')).toBeNull();
  expect(isEdited(card)).toBe(false);
  await pick('reply:t1');
  expect(replyText(card)).toBe('fixed in the next push, with a test.');
  expect(isEdited(card)).toBe(true);
});

test('a reply pick with no drafted words says it is drafted at posting', async () => {
  const gate = planGate();
  gate.questions[1] = {
    ...gate.questions[1]!,
    context: JSON.stringify({
      'gate-ctx': 'thread@1',
      author: 'renee',
      severity: 'blocking',
      claim: { summary: 'claim 2' },
      verdict: { call: 'valid' },
      reply: { kind: 'direction', text: 'say the retry is bounded now.' },
    }),
  };
  await render(gate);
  await pick('reply:t2');
  const card = planCards()[1]!;
  expect(card.querySelector('.tui-cte')).toBeNull();
  const later = card.querySelector('.tui-plan-later')!;
  expect(later.textContent).toBe('Drafted at posting');
  expect(later.querySelector('button')!.getAttribute('aria-label')).toContain(
    'drafted during the Post step'
  );
});

test('a reply card heads with the plan verdict, even with nothing to expand', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  expect(
    reply.querySelector('.tui-reply-mark')!.getAttribute('aria-label')
  ).toMatch(/^Agent /);
});

test('with no plan gate, a reply card claims no agent verdict', async () => {
  await render(perThreadPostGate());
  expect(
    postCards()[1]!.querySelector('.tui-reply-mark')!.getAttribute('aria-label')
  ).toBe('No agent verdict');
});

test('pressing the tab leaves the open field alone, so the click lands', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await openReply(reply);
  const press = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
  });
  control(reply, 'post')!.dispatchEvent(press);
  expect(press.defaultPrevented).toBe(true);
});

test('a reply emptied before holding says so', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await typeInto(reply, '');
  await holdReply(reply);
  expect(heldText(reply)).toBe('Empty comment');
});

test('a held post-step reply reads in its grey box; posting it again opens the field', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  expect(replyText(reply)).toBe('The delay is fixed by design.');
  await holdReply(reply);
  expect(reply.querySelector('.tui-cte')).toBeNull();
  expect(heldText(reply)).toBe('The delay is fixed by design.');
  await React.act(async () => control(reply, 'post')!.click());
  expect(replyText(reply)).toBe('The delay is fixed by design.');
});

test('a fix pick beside an edited reply approves bare and wraps the reply', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('fix:t2');
  const card = planCards()[0]!;
  await typeInto(card, 'fixed in the next push, with a test.');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': {
        value: 'reply:t1',
        text: 'fixed in the next push, with a test.',
      },
      'thread-2': 'fix:t2',
      'code-changes': 'approve',
    },
  });
});

test('sending the plan back carries no edited text and stays live', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  const card = planCards()[0]!;
  await typeInto(card, 'fixed in the next push, with a test.');
  await click($('.tui-sheet-revise'));
  await typeArea('What should the new plan change?', 'split the fix');
  expect(submit().disabled).toBe(false);
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'reply:t1',
      'thread-2': 'reply:t2',
      'code-changes': { value: 'revise', note: 'split the fix' },
    },
  });
});

test('a revise answered in the dock sends no edited text and is not blocked by an emptied reply', async () => {
  const gate = planGate();
  gate.questions[2] = { ...gate.questions[2]!, options: ['approve', 'revise'] };
  await render(gate);
  await pick('reply:t1');
  await pick('reply:t2');
  const card = planCards()[0]!;
  await typeInto(card, '   ');
  await pick('approve');
  expect(submit().disabled).toBe(true);
  expect(document.body.textContent).toContain(
    'a reply is empty: write it or skip the thread'
  );
  await pick('revise');
  expect(submit().disabled).toBe(false);
  expect(document.body.textContent).not.toContain('a reply is empty:');
  expect($('.tui-sheet-dock-next')).toBeNull();
  await typeInto(card, 'fixed in the next push, with a test.');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-plan',
    answers: {
      'thread-1': 'reply:t1',
      'thread-2': 'reply:t2',
      'code-changes': 'revise',
    },
  });
});

test('an emptied reply pick blocks submit with a reason; send-back mode ignores edits', async () => {
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  const card = planCards()[0]!;
  await typeInto(card, '   ');
  expect(submit().disabled).toBe(true);
  expect(document.body.textContent).toContain(
    'a reply is empty: write it or skip the thread'
  );
  await click($('.tui-sheet-revise'));
  expect(document.body.textContent).not.toContain('a reply is empty');
});

async function editThenHold(card: HTMLElement) {
  await typeInto(card, 'Kept on purpose.');
  await holdReply(card);
}

test('a held post card drops its edited mark; post brings the edit back', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const reply = postCards()[1]!;
  await editThenHold(reply);
  expect(heldText(reply)).toBe('Kept on purpose.');
  expect(isEdited(reply)).toBe(false);
  await React.act(async () => control(reply, 'post')!.click());
  expect(replyText(reply)).toBe('Kept on purpose.');
  expect(isEdited(reply)).toBe(true);
});

test('without its plan gate, a held post card also drops its edited mark until posted again', async () => {
  await render(perThreadPostGate());
  const reply = postCards()[1]!;
  await editThenHold(reply);
  expect(isEdited(reply)).toBe(false);
  await React.act(async () => control(reply, 'post')!.click());
  expect(replyText(reply)).toBe('Kept on purpose.');
  expect(isEdited(reply)).toBe(true);
});

const dockNext = () => $('.tui-sheet-dock-next')!.textContent;

test('a reply pick with a restored note is an override: you approve it at gate 2', async () => {
  seedNotes('g-plan', { 'thread-1': '  say which test  ' });
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  expect(dockNext()).toBe('Next, you approve 1 reply before anything posts.');
});

test('a reply pick with an edit and a restored note posts its edit: a plain reply', async () => {
  seedNotes('g-plan', { 'thread-1': 'say which test' });
  await render(planGate());
  await pick('reply:t1');
  await pick('skip:t2');
  const card = planCards()[0]!;
  await typeInto(card, 'fixed in the next push, with a test.');
  expect(dockNext()).toBe('Next, 1 reply posts.');
});

test('a reply pick on a thread with only a reply direction is an override', async () => {
  const gate = planGate();
  gate.questions[1] = {
    ...gate.questions[1]!,
    context: JSON.stringify({
      'gate-ctx': 'thread@1',
      author: 'renee',
      severity: 'blocking',
      claim: { summary: 'claim 2' },
      verdict: { call: 'valid' },
      reply: { kind: 'direction', text: 'say the retry is bounded now.' },
    }),
  };
  await render(gate);
  await pick('reply:t1');
  await pick('reply:t2');
  expect(dockNext()).toBe('Next, you approve 1 reply before anything posts.');
  await pick('fix:t1');
  expect(dockNext()).toBe(
    'Next, 1 fix gets implemented, then you approve 2 replies before anything posts.'
  );
});

const outcomeOf = (card: HTMLElement) =>
  [...card.querySelector('[data-outcome]')!.childNodes]
    .map(n =>
      n instanceof Element && n.classList.contains('tui-sep')
        ? ' • '
        : n.textContent
    )
    .join('');

test('a reply-only thread Gate 2 does not offer posts with this step: its draft, no controls', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const card = postCards()[3]!;
  expect(outcomeOf(card)).toBe('reply • posts with this step');
  expect(caption(card)).toBe('will post as reply');
  expect(card.querySelector('.tui-composer-text')!.textContent).toBe(
    'fixed, with a test.'
  );
  expect(card.querySelector('input')).toBeNull();
  expect(card.querySelector('.tui-composer[data-edited]')).toBeNull();
  expect(card.textContent).not.toContain('Nothing to post');
});

test('a reply-only thread edited at Gate 1 shows its edit, marked in its strip', async () => {
  await render(
    perThreadPostGate(),
    withFixPlan('fixed in the next push, with a test.')
  );
  const card = postCards()[3]!;
  expect(outcomeOf(card)).toBe('reply • posts with this step');
  expect(card.querySelector('.tui-composer-text')!.textContent).toBe(
    'fixed in the next push, with a test.'
  );
  expect(card.querySelector('.tui-composer-meta')!.textContent).toBe(
    'edited at Gate 1'
  );
});

test('a reply override is offered at Gate 2 with its redraft and its controls', async () => {
  await render(perThreadPostGate(), withFixPlan());
  const card = postCards()[1]!;
  expect(card.querySelector('.tui-reply-status')!.textContent).toBe(
    'Reply only'
  );
  expect(replyText(card)).toBe('The delay is fixed by design.');
  expect(control(card, 'post')!.checked).toBe(true);
  expect(control(card, 'resolve')!.checked).toBe(false);
});

test('holding everything with no reply-only thread still reads hold all', async () => {
  await render(perThreadPostGate());
  const [fix, reply] = postCards();
  await holdReply(fix!);
  await React.act(async () => control(fix!, 'resolve')!.click());
  await holdReply(reply!);
  expect(submit().textContent).toBe('hold all');
});

test('the plan dock says nothing about what comes next while a reply is empty', async () => {
  seedNotes('g-plan', { 'thread-1': 'say which test' });
  await render(planGate());
  await pick('reply:t1');
  await pick('reply:t2');
  const card = planCards()[0]!;
  await typeInto(card, '   ');
  expect($('.tui-sheet-dock-next')).toBeNull();
  await typeInto(card, 'fixed in the next push, with a test.');
  expect(dockNext()).toBe('Next, 2 replies post.');
});

const repliesChip = () => $('[data-chip="replies"]')!.textContent;

test('on a per-thread post sheet the rail counts the replies this submit posts', async () => {
  await render(perThreadPostGate(), withFixPlan());
  expect(repliesChip()).toBe('3 replies');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('3 of 3 posting');
  await holdReply(postCards()[1]!);
  expect(repliesChip()).toBe('2 replies');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 3 posting');
  expect(submit().textContent).toBe('post 2 • resolve 1');
});

test('a post sheet flattened to prose counts the replies its submit posts in the rail', async () => {
  await render(prosePostGate());
  expect(repliesChip()).toBe('2 replies');
  await holdReply(postCards()[1]!);
  expect(repliesChip()).toBe('1 reply');
  expect(submit().textContent).toBe('post 1 • resolve 1');
});

test('a prose-flattened post gate still counts the plan reply-only thread: holding the fix reads post 1', async () => {
  const gate = prosePostGate();
  gate.questions = [gate.questions[0]!];
  const plan = answeredPlan();
  plan.answers = {
    'thread-1': 'fix:r1',
    'thread-2': 'reply:r2',
    'thread-3': 'skip:r3',
  };
  await render(gate, { ...MR, gates: [plan] } as unknown as BoardMRWithReview);
  expect(repliesChip()).toBe('2 replies');
  const fix = postCards()[0]!;
  await holdReply(fix);
  await React.act(async () => control(fix, 'resolve')!.click());
  expect(submit().textContent).toBe('post 1');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('1 of 2 posting');
  expect(repliesChip()).toBe('1 reply');
});

test('a replies checklist joined to its plan counts a reply-only thread in the rail, the tally and the submit', async () => {
  const plan = answeredPlan();
  plan.answers = { ...plan.answers, 'thread-3': 'reply:r3' };
  await render(postGate(), {
    ...MR,
    gates: [plan],
  } as unknown as BoardMRWithReview);
  expect(repliesChip()).toBe('3 replies');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('3 of 3 posting');
  expect(submit().textContent).toBe('post 3');
  await holdAll();
  expect(repliesChip()).toBe('1 reply');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('1 of 3 posting');
  expect(submit().textContent).toBe('post 1');
});

test('a newer plan gate still open is never the one a post gate follows', async () => {
  const gate = prosePostGate();
  gate.questions = [gate.questions[0]!];
  const answered = answeredPlan();
  answered.openedAt = Date.now() - 180_000;
  answered.answers = {
    'thread-1': 'fix:r1',
    'thread-2': 'reply:r2',
    'thread-3': 'skip:r3',
  };
  await render(gate, {
    ...MR,
    gates: [answered, { ...planGate(), gateId: 'g-plan-next' }],
  } as unknown as BoardMRWithReview);
  expect(repliesChip()).toBe('2 replies');
  expect($('.tui-sheet-list-tally')!.textContent).toBe('2 of 2 posting');
});

/** A prose-flattened Gate 2 offering only the fix, after a plan whose
    Gate 1 reply-only thread (r2) posts with this step. */
async function renderProseWithReplyOnly(
  thread2: Partial<GateRow['questions'][number]> = {},
  answer2: NonNullable<GateRow['answers']>[string] = 'reply:r2'
) {
  const gate = prosePostGate();
  gate.questions = [gate.questions[0]!];
  const plan = answeredPlan();
  plan.questions = [
    plan.questions[0]!,
    { ...plan.questions[1]!, ...thread2 },
    plan.questions[2]!,
  ];
  plan.answers = {
    'thread-1': 'fix:r1',
    'thread-2': answer2,
    'thread-3': 'skip:r3',
  };
  await render(gate, { ...MR, gates: [plan] } as unknown as BoardMRWithReview);
}

const dockRows = () =>
  [
    ...document.body.querySelectorAll(
      '[data-card="responses"] .tui-sheet-card-row'
    ),
  ].map(r => r.textContent);

test('a prose-flattened post sheet shows the Gate 1 reply-only thread as a card, a dock row and in its title', async () => {
  await renderProseWithReplyOnly();
  expect($('.tui-sheet-list-title')!.textContent).toBe(
    'Post replies on 2 threads'
  );
  const cards = postCards();
  expect(cards.map(c => c.getAttribute('aria-label'))).toEqual([
    'a.ts:1',
    'b.ts:2',
  ]);
  const replyOnly = cards[1]!;
  expect(outcomeOf(replyOnly)).toBe('reply • posts with this step');
  expect(replyOnly.querySelector('.tui-composer-text')!.textContent).toBe(
    'fixed, with a test.'
  );
  expect(replyOnly.querySelector('input')).toBeNull();
  expect(dockRows()).toEqual(['postresolvea.ts:1', 'postb.ts:2']);
  const fix = cards[0]!;
  await holdReply(fix);
  await React.act(async () => control(fix, 'resolve')!.click());
  expect(dockRows()).toEqual(['holda.ts:1', 'postb.ts:2']);
  expect($('.tui-sheet-list-tally')!.textContent).toBe('1 of 2 posting');
  expect(submit().textContent).toBe('post 1');
  expect(repliesChip()).toBe('1 reply');
});

test('with the plan context flattened too, the reply-only card shows the Gate 1 edit, or says it was approved there', async () => {
  await renderProseWithReplyOnly(
    { context: 'b.ts:2 REPLY: fixed, with a test.' },
    { value: 'reply:r2', text: 'kept on purpose.' }
  );
  const edited = postCards()[1]!;
  expect(outcomeOf(edited)).toBe('reply • posts with this step');
  expect(edited.querySelector('.tui-composer-text')!.textContent).toBe(
    'kept on purpose.'
  );
  expect(edited.querySelector('.tui-composer[data-edited]')).not.toBeNull();
  await React.act(async () => root.unmount());
  root = createRoot(container);
  await renderProseWithReplyOnly({
    context: 'b.ts:2 REPLY: fixed, with a test.',
  });
  const bare = postCards()[1]!;
  expect(bare.textContent).toContain(
    'Approved at Gate 1; posts with this step.'
  );
  expect(bare.querySelector('.tui-composer[data-edited]')).toBeNull();
  expect(bare.querySelector('input')).toBeNull();
});

test('an unjoined replies checklist counts its ticked replies in the rail, as its submit does', async () => {
  await render(postGate());
  await pick('r1');
  await pick('r2');
  expect(repliesChip()).toBe('2 replies');
  expect(submit().textContent).toBe('post 2');
  await pick('r1');
  expect(repliesChip()).toBe('1 reply');
  expect(submit().textContent).toBe('post 1');
});

test('on a prose-flattened post sheet, a reply-only thread keeps its plan place before a later fix', async () => {
  const gate = perThreadPostGate();
  gate.context = "Posting replies to renee's review · 1 reply";
  gate.questions = [
    { ...gate.questions[1]!, context: 'b.ts:2 FIX · ab12cd3: Fixed.' },
  ];
  const plan = answeredPlan();
  plan.answers = {
    'thread-1': 'reply:r1',
    'thread-2': 'fix:r2',
    'thread-3': 'skip:r3',
  };
  await render(gate, { ...MR, gates: [plan] } as unknown as BoardMRWithReview);
  expect(postCards().map(c => c.getAttribute('aria-label'))).toEqual([
    'a.ts:1',
    'b.ts:2',
  ]);
  expect(outcomeOf(postCards()[0]!)).toBe('reply • posts with this step');
  expect(dockRows()).toEqual(['posta.ts:1', 'postb.ts:2']);
});

test('the plan dock, the post dock and the lost panel each reserve their height on the scroller', async () => {
  const restore = installFakeResizeObserver();
  try {
    await render(planGate());
    expect(await reserveOf('.tui-sheet-dock', 183)).toBe('183px');
    await render(postGate());
    expect(await reserveOf('.tui-sheet-dock', 185)).toBe('185px');
    answeredElsewhere = true;
    await render(planGate());
    await pick('reply:t1');
    await pick('reply:t2');
    await clickSubmit();
    expect(await reserveOf('.tui-sheet-lost', 332)).toBe('332px');
  } finally {
    restore();
  }
});

const withLatches = (
  latches: Array<{
    reviewer: string;
    discussionId: string;
    requested: boolean;
  }>,
  person?: string
) =>
  ({
    ...MR,
    reviewerLatches: latches,
    ...(person
      ? { respond: { status: 'drafting', person, responseRound: 1 } }
      : {}),
  }) as unknown as BoardMRWithReview;

const named = (mr: BoardMRWithReview, ...pairs: Array<[string, string]>) =>
  ({
    ...mr,
    respondTargets: pairs.map(([username, name]) => ({
      username,
      name,
      openThreads: 1,
      openComments: 0,
    })),
  }) as unknown as BoardMRWithReview;

const boLatch = { reviewer: 'bo', discussionId: 'd-bo', requested: false };
const reReviewTicks = () => [
  ...document.body.querySelectorAll<HTMLInputElement>(
    '[data-section="re-review"] input[type="checkbox"]'
  ),
];

test('a post sheet offers a ticked re-review ask for each unrequested latch', async () => {
  await render(postGate(), named(withLatches([boLatch]), ['bo', 'Bo Tanaka']));
  const ticks = reReviewTicks();
  expect(ticks).toHaveLength(1);
  expect(ticks[0]!.checked).toBe(true);
  expect(ticks[0]!.closest('label')!.textContent).toBe(
    'Ask Bo to re-reviewAfter the replies post'
  );
  expect(
    $('.tui-sheet-dock [data-section="re-review"]')!.getAttribute('aria-label')
  ).toBe('Re-review');
});

test('a ticked re-review ask rides the answer as the latch thread id', async () => {
  await render(postGate(), withLatches([boLatch]));
  await pick('r1');
  await pick('leave-open');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post',
    answers: { replies: ['r1'], disposition: 'leave-open' },
    reReview: ['d-bo'],
  });
});

test('an unticked re-review ask sends no reReview key', async () => {
  await render(postGate(), withLatches([boLatch]));
  await click(reReviewTicks()[0]!);
  expect(reReviewTicks()[0]!.closest('label')!.textContent).toContain(
    'won’t be asked'
  );
  await pick('r1');
  await pick('leave-open');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post',
    answers: { replies: ['r1'], disposition: 'leave-open' },
  });
});

test('a requested latch and a plan gate offer no re-review ask', async () => {
  await render(postGate(), withLatches([{ ...boLatch, requested: true }]));
  expect($('[data-section="re-review"]')).toBeNull();
  await render(planGate(), withLatches([boLatch]));
  expect($('[data-section="re-review"]')).toBeNull();
});

test("a run answering one person offers only that person's latch", async () => {
  await render(
    postGate(),
    named(
      withLatches(
        [boLatch, { reviewer: 'ana', discussionId: 'd-ana', requested: false }],
        'ANA'
      ),
      ['ana', 'Ana Ruiz']
    )
  );
  expect(reReviewTicks().map(t => t.closest('label')!.textContent)).toEqual([
    'Ask Ana to re-reviewAfter the replies post',
  ]);
});

test('the dock reset ticks the re-review asks again', async () => {
  await render(postGate(), withLatches([boLatch]));
  await click(reReviewTicks()[0]!);
  expect(reReviewTicks()[0]!.checked).toBe(false);
  await click($('.tui-sheet-reset')!);
  expect(reReviewTicks()[0]!.checked).toBe(true);
  await pick('r1');
  await pick('leave-open');
  await clickSubmit();
  expect(answer()).toEqual({
    gateId: 'g-post',
    answers: { replies: ['r1'], disposition: 'leave-open' },
    reReview: ['d-bo'],
  });
});

test("the status card names the forge's noun: mr status on GitLab, pr status on GitHub", async () => {
  const title = () =>
    $('[data-card="mr-status"] .tui-sheet-card-title')!.textContent;
  await render(planGate());
  expect(title()).toBe('mr status');
  await React.act(async () => root.unmount());
  root = createRoot(container);
  await render(planGate(), {
    ...MR,
    provider: 'github',
    webUrl: 'https://github.com/demo/app/pull/87',
  } as BoardMRWithReview);
  expect(title()).toBe('pr status');
});
test('the owner summary belongs only to the plan gate', async () => {
  const summary = 'Owner · Remy · 1 disagreement';
  const mr = { ...MR, ownerLines: { 'g-plan': summary, 'g-post': summary } };
  await render(planGate(), mr);
  expect(container.textContent).toContain(summary);
  await render(postGate(), mr);
  expect(container.textContent).not.toContain(summary);
});
