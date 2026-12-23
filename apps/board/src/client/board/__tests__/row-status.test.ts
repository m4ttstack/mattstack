import { describe, expect, test } from 'bun:test';

import { domainForKind } from '@mattstack/gate-kit';
import type { BoardMRWithReview } from '../../types.ts';
import { doctorInterrupted } from '../format.ts';
import { people } from '../people.ts';
import {
  candidateLines,
  DELIVERY_STUCK_MESSAGE,
  EXECUTION_UNASSIGNED_MESSAGE,
  rowStatus,
  statusPhrase,
  statusReasons,
} from '../row-status.ts';

const NOW = Date.parse('2026-09-12T12:00:00Z');
const NONE: ReadonlyMap<string, 'posted' | 'dismissed'> = new Map();
const ME = 'me';

function mr(over: Partial<BoardMRWithReview> = {}): BoardMRWithReview {
  return {
    iid: 1418,
    title: 'ACME-2214 Port the v2 quiet-mode flows',
    webUrl: 'https://gitlab.example.com/acme/webapp/-/merge_requests/1418',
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
    blockers: { any: false },
    mergeButton: { visible: false, disabled: false, loading: false },
    gates: [],
    ...over,
  } as unknown as BoardMRWithReview;
}

const gate = (over: Record<string, unknown> = {}) => ({
  gateId: 'g1',
  subject: 'mr:https://gitlab.example.com/acme/webapp/-/merge_requests/1418',
  kind: 'review-post',
  label: 'review',
  status: 'open',
  openedAt: NOW - 60_000,
  questions: [
    {
      id: 'tiers',
      label: 'Post which findings?',
      multi: true,
      options: ['Minor'],
    },
  ],
  ...over,
});

type Over = Record<string, unknown>;
const own = (over: Over = {}) =>
  mr({ author: { username: 'me', name: 'Me' }, ...over } as never);
const settled = (over: Over = {}) =>
  mr({
    reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
    blockers: { any: false },
    threadSummary: { awaiting: 0, replied: 0, resolved: 2 },
    ...over,
  } as never);
const unapproved = (given: number, required: number) => ({
  reviews: {
    isApproved: false,
    required,
    given,
    remaining: required - given,
    reviewers: [],
  },
});
const blockedBy = (flags: Over) => ({ blockers: { any: true, ...flags } });
const MERGEABLE = {
  mergeButton: { visible: true, disabled: false, loading: false },
};

describe('rowStatus: the quiet row', () => {
  test("someone else's settled MR earns the sun: all clear, open verb, no bar", () => {
    const s = rowStatus(settled(), NOW, NONE, ME);
    expect(s.line.tone).toBe('clear');
    expect(s.line.word).toBe('all clear');
    expect(s.line.detail).toBeUndefined();
    expect(s.line.verbs.map(v => v.kind)).toEqual(['open-mr']);
    expect(s.more).toEqual([]);
    expect(s.bar).toBeNull();
  });

  test("someone else's unapproved MR: the review verb, and who has approved so far (the pill already says needs review)", () => {
    const [line] = candidateLines(mr(), NOW, NONE, ME);
    expect(line).toMatchObject({
      tone: 'quiet',
      word: 'no approvals yet',
      verbs: [{ kind: 'launch-review', label: 'review' }],
    });
    expect(line!.detail).toBeUndefined();
    const [tally] = candidateLines(
      mr(unapproved(1, 2) as never),
      NOW,
      NONE,
      ME
    );
    expect(tally!.word).toBe('1 of 2 approvals');
    const [named] = candidateLines(
      mr({
        reviews: {
          isApproved: false,
          required: 2,
          given: 1,
          reviewers: [
            { username: 'tom', name: 'Tom', reviewState: 'APPROVED' },
            { username: 'bea', name: 'Bea', reviewState: 'UNREVIEWED' },
          ],
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(named!.word).toBe('Tom approved');
    expect(named!.detail).toBeUndefined();
    const [noRule] = candidateLines(
      mr(unapproved(0, 0) as never),
      NOW,
      NONE,
      ME
    );
    expect(noRule!.word).toBe('no review yet');
  });

  test("conflicts on someone else's unapproved MR do not change whose move it is", () => {
    const [line] = candidateLines(
      mr(blockedBy({ hasConflicts: true, pipelineFailing: true }) as never),
      NOW,
      NONE,
      ME
    );
    expect(line!.word).toBe('no approvals yet');
    expect(line!.verbs[0]!.kind).toBe('launch-review');
  });

  test('threads awaiting the author, or an approved MR still blocked, wait on the author', () => {
    const [threads] = candidateLines(
      mr({ threadSummary: { awaiting: 2, replied: 0, resolved: 0 } }),
      NOW,
      NONE,
      ME
    );
    expect(threads).toMatchObject({
      tone: 'quiet',
      word: 'waiting on the author',
      verbs: [{ kind: 'open-mr' }],
    });
    const [rebase] = candidateLines(
      settled(blockedBy({ hasConflicts: true })),
      NOW,
      NONE,
      ME
    );
    expect(rebase).toMatchObject({
      word: 'waiting on the author',
      detail: 'for a rebase',
    });
  });

  test('my own MR: a settled one is ready to merge (go), never the sun', () => {
    const [line] = candidateLines(
      settled({ author: { username: 'me', name: 'Me' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'go',
      word: 'ready to merge',
      verbs: [{ kind: 'open-mr' }],
    });
  });

  test('my own MR: repair first, worded by what the doctor would do', () => {
    const [both] = candidateLines(
      own(blockedBy({ hasConflicts: true, pipelineFailing: true })),
      NOW,
      NONE,
      ME
    );
    expect(both).toMatchObject({
      tone: 'quiet',
      word: 'needs a rebase and a ci fix',
      verbs: [{ kind: 'call-doctor', label: 'call doctor' }],
    });
    const [ci] = candidateLines(
      own(blockedBy({ pipelineFailing: true })),
      NOW,
      NONE,
      ME
    );
    expect(ci!.word).toBe('needs a ci fix');
    const [rebase] = candidateLines(
      own(blockedBy({ needsRebase: true })),
      NOW,
      NONE,
      ME
    );
    expect(rebase!.word).toBe('needs a rebase');
  });

  test('my own MR: threads awaiting me carry the respond verb; otherwise I wait on reviewers', () => {
    const [one] = candidateLines(
      own({ threadSummary: { awaiting: 1, replied: 0, resolved: 0 } }),
      NOW,
      NONE,
      ME
    );
    expect(one).toMatchObject({
      word: 'a thread awaits you',
      verbs: [{ kind: 'launch-respond', label: 'respond' }],
    });
    const [three] = candidateLines(
      own({ threadSummary: { awaiting: 3, replied: 1, resolved: 0 } }),
      NOW,
      NONE,
      ME
    );
    expect(three!.word).toBe('3 threads await you');
    const [waiting] = candidateLines(own(unapproved(1, 2)), NOW, NONE, ME);
    expect(waiting).toMatchObject({
      tone: 'quiet',
      word: 'waiting on reviewers',
      detail: '1 of 2 approvals',
      verbs: [{ kind: 'open-mr' }],
    });
  });

  test('a running pipeline is a working line for either seat', () => {
    const [theirs] = candidateLines(
      settled(blockedBy({ pipelineRunning: true })),
      NOW,
      NONE,
      ME
    );
    expect(theirs).toMatchObject({
      tone: 'work',
      word: 'ci running…',
      spin: true,
    });
    const [mine] = candidateLines(
      own(blockedBy({ pipelineRunning: true })),
      NOW,
      NONE,
      ME
    );
    expect(mine!.word).toBe('ci running…');
  });

  test('as an assigned reviewer: the author answering my threads, or a push resetting my approval, is my move again', () => {
    const asMe = (reviewState: string, over: Over = {}) =>
      mr({
        reviews: {
          isApproved: true,
          required: 1,
          given: 1,
          reviewers: [{ username: 'me', name: 'Me', reviewState }],
        },
        blockers: { any: false },
        threadSummary: { awaiting: 0, replied: 2, resolved: 1 },
        ...over,
      } as never);
    const [answered] = candidateLines(
      asMe('REVIEWED', { myThreads: { awaiting: 0, replied: 2, resolved: 0 } }),
      NOW,
      NONE,
      ME
    );
    expect(answered).toMatchObject({
      tone: 'quiet',
      word: 'author answered you',
      detail: '2 threads',
      verbs: [{ kind: 'open-mr' }],
    });
    const [reset] = candidateLines(asMe('UNAPPROVED'), NOW, NONE, ME);
    expect(reset).toMatchObject({
      word: 'your approval was reset',
      verbs: [{ kind: 'launch-review', label: 'review' }],
    });
    const [stillMine] = candidateLines(
      asMe('REVIEWED', {
        threadSummary: { awaiting: 1, replied: 1, resolved: 0 },
        myThreads: { awaiting: 1, replied: 1, resolved: 0 },
      }),
      NOW,
      NONE,
      ME
    );
    expect(stillMine!.word).toBe('waiting on the author');
    const [approved] = candidateLines(
      asMe('APPROVED', { myThreads: { awaiting: 0, replied: 2, resolved: 0 } }),
      NOW,
      NONE,
      ME
    );
    expect(approved!.word).toBe('all clear');
  });

  test('with no self, every row reads from the reviewer seat', () => {
    const [line] = candidateLines(
      settled({ author: { username: 'me', name: 'Me' } }),
      NOW,
      NONE,
      null
    );
    expect(line!.word).toBe('all clear');
  });
});

describe('rowStatus: review lane', () => {
  test('queued is quiet with the lane prefix', () => {
    const [line] = candidateLines(
      mr({ review: { status: 'queued' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'quiet',
      word: 'review queued',
      verbs: [],
    });
  });

  test('reviewing is a working line with a spinner, the started-ago detail and a muted focus verb', () => {
    const [line] = candidateLines(
      mr({ review: { status: 'reviewing', startedAt: NOW - 4 * 60_000 } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'work',
      word: 'review running…',
      spin: true,
      detail: 'started 4m ago',
    });
    expect(line!.verbs).toEqual([
      { kind: 'focus', label: 'focus', domain: 'review' },
    ]);
  });

  test('done with a report is a go line whose verb opens the review; the outcome stays off the line once the pill shows the approval', () => {
    const review = {
      status: 'done',
      reportReady: true,
      outcome: 'approve',
    } as const;
    const [line] = candidateLines(mr({ review }), NOW, NONE, ME);
    expect(line).toMatchObject({
      tone: 'go',
      word: 'review ready',
      detail: 'approved',
    });
    expect(line!.verbs[0]).toEqual({ kind: 'read-review', label: 'read ↗' });
    const [posted] = candidateLines(
      mr({ review, ...settled() } as never),
      NOW,
      NONE,
      ME
    );
    expect(posted!.word).toBe('review ready');
    expect(posted!.detail).toBeUndefined();
    const [commented] = candidateLines(
      mr({ review: { ...review, outcome: 'comment' }, ...settled() } as never),
      NOW,
      NONE,
      ME
    );
    expect(commented!.detail).toBe('commented');
  });

  test('error is a bad line with the launch-again verb and a red bar', () => {
    const s = rowStatus(
      mr({
        review: {
          status: 'error',
          message: 'pane closed',
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({
      tone: 'bad',
      word: 'review failed',
      detail: 'pane closed',
    });
    expect(s.line.verbs[0]).toEqual({
      kind: 'launch-review',
      label: 'launch again',
    });
    expect(s.bar).toBe('bad');
  });

  test('held is a quiet line with its reason and no bar, until the MR moves after the hold', () => {
    const review = {
      status: 'held',
      message: 'author is closing this MR',
      updatedAt: NOW - 60_000,
    };
    const s = rowStatus(
      mr({ review, updatedAt: new Date(NOW - 120_000).toISOString() } as never),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({
      tone: 'quiet',
      word: 'review held',
      detail: 'author is closing this MR',
    });
    expect(s.line.verbs).toEqual([
      { kind: 'launch-review', label: 'review anyway' },
      { kind: 'dismiss', label: 'dismiss', domain: 'review' },
    ]);
    expect(s.bar).toBeNull();
    const [moved] = candidateLines(
      mr({ review, updatedAt: new Date(NOW - 30_000).toISOString() } as never),
      NOW,
      NONE,
      ME
    );
    expect(moved?.word).not.toBe('review held');
  });
});

describe('rowStatus: interrupted executor', () => {
  const orphan = {
    agentId: 'ag-1',
    repo: 'acme/webapp',
    subject: 'agent:ag-1',
    surface: 'herdr',
    sessionId: 'sess-1',
    paneRef: null,
    state: 'gone' as const,
    since: NOW - 12 * 60_000,
    openGateIds: [],
  };

  test('a gone orphan on a running review is the warn line with resume, redo, then clear', () => {
    const s = rowStatus(
      mr({ review: { status: 'reviewing', sessionId: 'sess-1' }, orphan }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({
      tone: 'warn',
      word: 'review interrupted',
      detail: 'pane closed 12m ago',
    });
    expect(s.line.verbs).toEqual([
      { kind: 'resume', label: 'resume', domain: 'review' },
      { kind: 'redo', label: 'redo', domain: 'review' },
      { kind: 'clear', label: 'clear', agentId: 'ag-1' },
    ]);
    expect(s.bar).toBe('warn');
    // The review lane itself must not also emit a running line.
    expect(s.more).toEqual([]);
  });

  test('a gone orphan on a running response names the response lane', () => {
    const s = rowStatus(
      own({ respond: { status: 'implementing', sessionId: 'sess-1' }, orphan }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('response interrupted');
    expect(s.line.verbs.slice(0, 2)).toEqual([
      { kind: 'resume', label: 'resume', domain: 'respond' },
      { kind: 'redo', label: 'redo', domain: 'respond' },
    ]);
  });

  test('a hidden orphan is a quiet off-screen line with a focus verb', () => {
    const [line] = candidateLines(
      mr({
        review: { status: 'reviewing', sessionId: 'sess-1' },
        orphan: { ...orphan, state: 'hidden' },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'quiet',
      word: 'off-screen',
      detail: 'pane hidden, still running',
    });
    expect(line!.verbs[0]).toEqual({
      kind: 'focus',
      label: 'focus',
      domain: 'review',
    });
    const [idle] = candidateLines(
      mr({ orphan: { ...orphan, state: 'hidden' } }),
      NOW,
      NONE,
      ME
    );
    expect(idle!.verbs).toEqual([]);
  });

  test('a queued review (no session yet) is interrupted by a gone orphan', () => {
    const s = rowStatus(
      mr({ review: { status: 'queued' }, orphan }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ tone: 'warn', word: 'review interrupted' });
    // No session on file yet, so nothing to resume.
    expect(s.line.verbs.map(v => v.kind)).toEqual(['redo', 'clear']);
    expect(s.more).toEqual([]);
    expect(s.bar).toBe('warn');
  });

  test('a done review keeps its ready line; the gone orphan is a quiet pane-gone line', () => {
    const s = rowStatus(
      mr({
        review: {
          status: 'done',
          reportReady: true,
          outcome: 'approve',
          sessionId: 'sess-1',
        },
        orphan,
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ tone: 'go', word: 'review ready' });
    expect(s.line.verbs).toEqual([{ kind: 'read-review', label: 'read ↗' }]);
    expect(s.more).toEqual([
      {
        tone: 'quiet',
        word: 'pane gone',
        detail: 'pane closed 12m ago',
        source: 'Agent',
        verbs: [{ kind: 'clear', label: 'clear', agentId: 'ag-1' }],
      },
    ]);
    expect(s.bar).toBeNull();
  });

  test('a doctor-only row with a gone orphan keeps the doctor line and counts the pane', () => {
    const s = rowStatus(
      mr({ doctor: { status: 'fixing', origin: 'manual' }, orphan }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ tone: 'work', word: 'fixing…' });
    expect(s.more.map(l => l.word)).toEqual(['pane gone']);
    expect(s.bar).toBeNull();
  });

  test('no lane at all with a gone orphan is the quiet pane-gone line with clear only', () => {
    const s = rowStatus(mr({ orphan }), NOW, NONE, ME);
    expect(s.line).toMatchObject({
      tone: 'quiet',
      word: 'pane gone',
      detail: 'pane closed 12m ago',
    });
    expect(s.line.verbs).toEqual([
      { kind: 'clear', label: 'clear', agentId: 'ag-1' },
    ]);
    expect(s.more).toEqual([]);
    expect(s.bar).toBeNull();
  });

  test('a lane relaunched on a fresh session is not interrupted by the old pane', () => {
    const s = rowStatus(
      mr({ review: { status: 'reviewing', sessionId: 'sess-2' }, orphan }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('review running…');
    expect(s.more.map(l => l.word)).toEqual(['pane gone']);
  });
});

describe('rowStatus: gates', () => {
  test('an open gate is the decide line: the first question, lowercased, with answer', () => {
    const s = rowStatus(mr({ gates: [gate()] as never }), NOW, NONE, ME);
    expect(s.line).toMatchObject({
      tone: 'warn',
      word: 'post which findings?',
    });
    expect(s.line.verbs).toEqual([
      { kind: 'answer', label: 'answer', gateId: 'g1', domain: 'review' },
    ]);
  });

  test('a respond gate counts its threads instead of reading a thread path', () => {
    const thread = (n: number) => ({
      id: `thread-${n}`,
      label: `src/features/quiet-mode/flows/port-v2-handler.ts:${n}`,
      multi: false,
      options: [],
    });
    const word = (over: Record<string, unknown>) =>
      rowStatus(mr({ gates: [gate(over)] as never }), NOW, NONE, ME).line.word;
    expect(
      word({
        kind: 'respond-plan',
        questions: [thread(1), thread(2)],
        context:
          '{"gate-ctx":"plan@1","reviewer":"pat","threads":{"total":2,"blocking":1}}',
      })
    ).toBe('2 threads to decide');
    expect(
      word({
        kind: 'respond-post',
        questions: [thread(1)],
        context:
          '{"gate-ctx":"post@1","reviewer":"pat","replies":1,"fixes":[]}',
      })
    ).toBe('one reply to post');
    expect(word({ kind: 'respond-plan', questions: [thread(1)] })).toBe(
      'one question to answer'
    );
  });

  test('a long question collapses to a count; the sheet carries the text', () => {
    const long = {
      id: 'q',
      label:
        'Gate 1 picked fix on a tenant-logo thread, but no code fix was proposed. What should change?',
      multi: false,
      options: [],
    };
    const word = (questions: unknown[]) =>
      rowStatus(mr({ gates: [gate({ questions })] as never }), NOW, NONE, ME)
        .line.word;
    expect(word([long])).toBe('one question to answer');
    expect(word([long, long, long])).toBe('3 questions to answer');
  });

  test('a parked gate waits on you and names what it asks', () => {
    const [line] = candidateLines(
      mr({ gates: [gate({ status: 'parked' })] as never }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: 'waiting on you',
      detail: 'parked, post which findings?',
    });
    expect(line!.verbs.map(v => v.kind)).toEqual(['answer']);
  });

  test('a parked gate whose pane closed is not an interruption: answering resumes it', () => {
    const s = rowStatus(
      mr({
        gates: [gate({ status: 'parked' })] as never,
        review: { status: 'reviewing', sessionId: 'sess-1' },
        orphan: {
          agentId: 'ag-1',
          repo: null,
          subject: 'agent:ag-1',
          surface: 'herdr',
          sessionId: 'sess-1',
          paneRef: null,
          state: 'gone',
          since: NOW,
          openGateIds: [],
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('waiting on you');
    expect(s.more).toEqual([]);
  });

  test("a parked gate from before the lane's current run does not hide its interruption", () => {
    const s = rowStatus(
      mr({
        gates: [gate({ status: 'parked', openedAt: NOW - 60_000 })] as never,
        review: {
          status: 'reviewing',
          sessionId: 'sess-1',
          runStartedAt: NOW - 30_000,
        },
        orphan: {
          agentId: 'ag-1',
          repo: null,
          subject: 'agent:ag-1',
          surface: 'herdr',
          sessionId: 'sess-1',
          paneRef: null,
          state: 'gone',
          since: NOW,
          openGateIds: [],
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.more.map(l => l.word)).toEqual(['review interrupted']);
  });

  test('a review the board just resumed reads resuming until its pane writes', () => {
    const word = (review: Record<string, unknown>) =>
      rowStatus(mr({ review } as never), NOW, NONE, ME).line.word;
    const resumedAt = NOW - 5_000;
    expect(word({ status: 'reviewing', resumedAt, updatedAt: resumedAt })).toBe(
      'review resuming…'
    );
    expect(
      word({ status: 'reviewing', resumedAt, updatedAt: resumedAt + 1 })
    ).toBe('review running…');
  });

  test('a resume with no status write for three minutes reads stalled, with focus', () => {
    const resumedAt = NOW - 3 * 60_000;
    const review = rowStatus(
      mr({
        review: { status: 'reviewing', resumedAt, updatedAt: resumedAt },
      } as never),
      NOW,
      NONE,
      ME
    ).line;
    expect(review.word).toBe('review resume stalled');
    expect(review.verbs.map(v => v.kind)).toEqual(['focus']);
    const respond = rowStatus(
      own({
        respond: { status: 'implementing', resumedAt, updatedAt: resumedAt },
      }),
      NOW,
      NONE,
      ME
    ).line;
    expect(respond.word).toBe('response resume stalled');
  });

  test('an open login-expired gate on the row reads Claude login expired over the resuming lane', () => {
    const resumedAt = NOW - 5_000;
    const s = rowStatus(
      mr({
        gates: [
          gate({
            kind: 'pane-attention',
            questions: [
              {
                id: 'action',
                label: 'Claude login expired',
                multi: false,
                options: ['log-in', 'logged-in', 'dismiss'],
              },
            ],
            meta: { agentId: 'ag-1', reason: 'login-expired', account: 'work' },
          }),
        ] as never,
        review: { status: 'reviewing', resumedAt, updatedAt: resumedAt },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('Claude login expired');
    expect(s.line.verbs.map(v => v.label)).toEqual(['log in']);
  });

  test('a response the board just resumed reads resuming until its pane writes', () => {
    const resumedAt = NOW - 5_000;
    const s = rowStatus(
      own({
        respond: { status: 'implementing', resumedAt, updatedAt: resumedAt },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('response resuming…');
  });

  test('decide beats interrupted: same tone, gates come first', () => {
    const s = rowStatus(
      mr({
        gates: [gate()] as never,
        review: { status: 'reviewing', sessionId: 'sess-1' },
        orphan: {
          agentId: 'ag-1',
          repo: null,
          subject: 'agent:ag-1',
          surface: 'herdr',
          sessionId: 'sess-1',
          paneRef: null,
          state: 'gone',
          since: NOW,
          openGateIds: [],
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('post which findings?');
    expect(s.more.map(l => l.word)).toEqual(['review interrupted']);
  });

  test('a stuck delivery is a bad line whose retry opens the queue', () => {
    const s = rowStatus(
      mr({
        gates: [
          gate({
            status: 'answered',
            answers: { tiers: [] },
            delivery: { outcome: 'stuck', at: NOW },
          }),
        ] as never,
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ tone: 'bad', word: DELIVERY_STUCK_MESSAGE });
    expect(s.line.verbs).toEqual([
      { kind: 'answer', label: 'retry', gateId: 'g1', domain: 'review' },
    ]);
  });

  test('an unassigned execution is a bad line whose relaunch opens the queue', () => {
    const s = rowStatus(
      mr({
        gates: [
          gate({
            status: 'answered',
            answers: { tiers: [] },
            execution: 'unassigned',
          }),
        ] as never,
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({
      tone: 'bad',
      word: EXECUTION_UNASSIGNED_MESSAGE,
    });
    expect(s.line.verbs).toEqual([
      { kind: 'answer', label: 'relaunch', gateId: 'g1', domain: 'review' },
    ]);
  });

  test('a plainly answered gate offers no Decision line', () => {
    const lines = candidateLines(
      mr({
        gates: [
          gate({
            status: 'answered',
            answers: { tiers: ['Minor'], outcome: 'comment' },
          }),
        ] as never,
      }),
      NOW,
      NONE,
      ME
    );
    expect(lines.some(l => l.source === 'Decision')).toBe(false);
  });
});

describe('rowStatus: respond lane', () => {
  test('in-flight statuses are working lines with spinners', () => {
    for (const [status, word] of [
      ['triaging', 'triaging…'],
      ['implementing', 'implementing…'],
      ['drafting', 'drafting replies…'],
    ] as const) {
      const [line] = candidateLines(
        own({ respond: { status } }),
        NOW,
        NONE,
        ME
      );
      expect(line).toMatchObject({ tone: 'work', word, spin: true });
      expect(line!.verbs[0]).toEqual({
        kind: 'focus',
        label: 'focus',
        domain: 'respond',
      });
    }
  });

  test('done and fully posted is go with the read verb', () => {
    const [line] = candidateLines(
      mr({
        respond: { status: 'done', posted: 3, threads: 3, reportReady: true },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'go',
      word: 'replies posted',
      detail: '3 of 3',
    });
    expect(line!.verbs[0]).toEqual({ kind: 'read-respond', label: 'read ↗' });
  });

  test('posted but the reviewer came back: warn with respond again leading', () => {
    const [line] = candidateLines(
      own({
        respond: { status: 'done', posted: 3, threads: 3, reportReady: true },
        threadSummary: { awaiting: 2, replied: 1, resolved: 0 },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: 'replies posted',
      detail: 'reviewer came back',
    });
    expect(line!.verbs).toEqual([
      { kind: 'restart-respond', label: 'respond again' },
      { kind: 'read-respond', label: 'read ↗' },
    ]);
  });

  test('the changes-requested badge alone does not reopen a posted line', () => {
    const [line] = candidateLines(
      mr({
        respond: { status: 'done', posted: 3, threads: 3, reportReady: true },
        threadSummary: { awaiting: 0, replied: 3, resolved: 0 },
        reviews: {
          isApproved: false,
          required: 1,
          given: 0,
          reviewers: [{ username: 'pat', reviewState: 'REQUESTED_CHANGES' }],
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'go',
      word: 'replies posted',
      detail: '3 of 3',
    });
    expect(line!.verbs).toEqual([{ kind: 'read-respond', label: 'read ↗' }]);
  });

  test('partially posted is warn with the resume verb', () => {
    const [line] = candidateLines(
      own({
        respond: { status: 'done', posted: 2, threads: 3, sessionId: 's' },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: '2 of 3 posted',
      detail: 'one thread waiting',
    });
    expect(line!.verbs[0]).toEqual({
      kind: 'resume-respond',
      label: 'resume ↗',
    });
  });

  test('a held reply finishes the run: go tone, no resume', () => {
    const [line] = candidateLines(
      mr({
        respond: {
          status: 'done',
          posted: 1,
          threads: 2,
          held: 1,
          reportReady: true,
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'go',
      word: 'replies posted',
      detail: '1 posted, 1 held',
    });
    expect(line!.verbs[0]).toEqual({ kind: 'read-respond', label: 'read ↗' });
  });

  test('a held thread still awaiting on GitLab is not the reviewer coming back', () => {
    const [line] = candidateLines(
      mr({
        respond: { status: 'done', posted: 1, threads: 2, held: 1 },
        threadSummary: { awaiting: 1, replied: 1, resolved: 0 },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'go', word: 'replies posted' });
  });

  test('awaiting beyond the held threads is the reviewer coming back', () => {
    const [line] = candidateLines(
      mr({
        respond: { status: 'done', posted: 1, threads: 2, held: 1 },
        threadSummary: { awaiting: 2, replied: 1, resolved: 0 },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: 'replies posted',
      detail: 'reviewer came back',
    });
  });

  test('every reply held per gate is a clean finish, not a drafted nag', () => {
    const [line] = candidateLines(
      mr({
        respond: { status: 'done', posted: 0, threads: 2, held: 2 },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'go',
      word: 'replies held',
      detail: '2 of 2 held',
    });
    expect(line!.verbs.some(v => v.kind === 'resume-respond')).toBe(false);
  });

  test('a held thread shrinks the waiting count on a partial finish', () => {
    const [line] = candidateLines(
      mr({
        respond: {
          status: 'done',
          posted: 1,
          threads: 4,
          held: 1,
          sessionId: 's',
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: '1 of 4 posted',
      detail: '2 threads waiting',
    });
  });

  test('drafted but not posted is warn with resume', () => {
    const [line] = candidateLines(
      mr({
        respond: { status: 'done', posted: 0, threads: 2, sessionId: 's' },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'warn', word: 'drafted, not posted' });
  });

  test('error is bad with restart', () => {
    const [line] = candidateLines(
      own({ respond: { status: 'error' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'bad', word: 'response failed' });
    expect(line!.verbs[0]).toEqual({
      kind: 'restart-respond',
      label: 'restart',
    });
  });

  test('done with no posted/threads counts is a quiet response-done line', () => {
    const [line] = candidateLines(
      mr({ respond: { status: 'done' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'quiet', word: 'response done' });
  });

  const people = {
    respondTargets: [
      { username: 'john', name: 'John', openThreads: 0, openComments: 0 },
      { username: 'darryl', name: 'Darryl', openThreads: 2, openComments: 0 },
    ],
    respondRounds: { john: 2, darryl: 1 },
  };

  for (const [phase, detail] of [
    ['sent', 'Waiting for Remy'],
    ['resuming', 'Resuming Remy'],
    ['acknowledged', 'Remy acknowledged'],
  ] as const) {
    test(
      'consultation ' + phase + ' takes precedence over named responding',
      () => {
        const [line] = candidateLines(
          own({
            ...people,
            respond: {
              status: 'triaging',
              responseId: 'r',
              person: 'john',
              responseRound: 2,
            },
            consult: {
              responseId: 'r',
              result: { status: 'waiting', owner: 'Remy', phase },
            },
          } as never),
          NOW,
          NONE,
          ME
        );
        expect(line).toMatchObject({
          word: 'consulting with owner…',
          detail: detail + ' · responding to John (round 2)',
          spin: true,
        });
        expect(line!.verbs.map(v => v.kind)).toEqual(['focus', 'proceed']);
      }
    );
  }

  test('in-flight line names the person and round', () => {
    const [line] = candidateLines(
      own({
        ...people,
        respond: {
          status: 'triaging',
          person: 'john',
          responseRound: 2,
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'work',
      word: 'responding to John (round 2)',
      detail: 'triaging',
      spin: true,
    });
    expect(line!.verbs[0]).toEqual({
      kind: 'focus',
      label: 'focus',
      domain: 'respond',
    });
  });

  test('in-flight detail keeps the run message after the phase', () => {
    const [line] = candidateLines(
      own({
        ...people,
        respond: {
          status: 'drafting',
          person: 'darryl',
          responseRound: 1,
          message: '3 of 5',
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      word: 'responding to Darryl',
      detail: 'drafting replies • 3 of 5',
    });
  });

  test('a queued response names the person', () => {
    const [line] = candidateLines(
      own({
        ...people,
        respond: { status: 'queued', person: 'john', responseRound: 2 },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      word: 'response to John (round 2) queued',
    });
  });

  test('a person with no target reads as the username', () => {
    const [line] = candidateLines(
      own({
        respond: { status: 'implementing', person: 'priya' },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      word: 'responding to priya',
      detail: 'implementing',
    });
  });

  test('done and error lines prefix who and keep their words', () => {
    const [done] = candidateLines(
      own({
        ...people,
        respond: {
          status: 'done',
          posted: 3,
          threads: 3,
          person: 'john',
          responseRound: 2,
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(done).toMatchObject({
      word: 'responded to John (round 2)',
      detail: '3 posted',
    });
    const [failed] = candidateLines(
      own({
        ...people,
        respond: {
          status: 'error',
          message: 'pane died',
          person: 'darryl',
          responseRound: 1,
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(failed).toMatchObject({
      word: 'response failed',
      detail: 'Darryl • pane died',
    });
    expect(failed!.verbs[0]).toEqual({
      kind: 'restart-respond',
      label: 'restart',
      person: 'darryl',
    });
  });

  test('came back counts only that person', () => {
    const [line] = candidateLines(
      own({
        ...people,
        respond: {
          status: 'done',
          posted: 3,
          threads: 3,
          person: 'darryl',
          responseRound: 1,
        },
        threadSummary: { awaiting: 0, replied: 1, resolved: 0 },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: 'replies posted',
      detail: 'Darryl • reviewer came back',
    });
    expect(line!.verbs[0]).toEqual({
      kind: 'restart-respond',
      label: 'respond to Darryl (round 2)',
      person: 'darryl',
    });
  });

  test('another person awaiting does not reopen this person', () => {
    const [line] = candidateLines(
      own({
        ...people,
        respond: {
          status: 'done',
          posted: 3,
          threads: 3,
          person: 'john',
          responseRound: 2,
        },
        threadSummary: { awaiting: 2, replied: 1, resolved: 0 },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'go',
      word: 'responded to John (round 2)',
      detail: '3 posted',
    });
  });

  test('legacy row without a person reads exactly as before', () => {
    const [working] = candidateLines(
      own({
        ...people,
        respond: { status: 'triaging', message: 'x' },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(working).toMatchObject({ word: 'triaging…', detail: 'x' });
    const [queued] = candidateLines(
      own({ respond: { status: 'queued' } }),
      NOW,
      NONE,
      ME
    );
    expect(queued).toMatchObject({ word: 'response queued' });
    expect(queued!.detail).toBeUndefined();
    const [failed] = candidateLines(
      own({ respond: { status: 'error' } }),
      NOW,
      NONE,
      ME
    );
    expect(failed!.verbs[0]).toEqual({
      kind: 'restart-respond',
      label: 'restart',
    });
  });
});

describe('rowStatus: doctor lane', () => {
  test('a stopped sync names itself, not a stuck doctor', () => {
    const [line] = candidateLines(
      mr({ doctor: { status: 'sync-stopped', message: 'tree is dirty' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'bad',
      word: 'sync stopped',
      detail: 'tree is dirty',
    });
    expect(line?.verbs.map(v => v.kind)).toEqual(['dismiss']);
  });

  test('a local sync spins with nothing to focus', () => {
    const [line] = candidateLines(
      mr({ doctor: { status: 'syncing', origin: 'manual' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'work',
      word: 'syncing…',
      spin: true,
      verbs: [],
    });
  });

  test('an auto doctor watching CI is a working line with the auto detail', () => {
    const [line] = candidateLines(
      mr({ doctor: { status: 'watching', origin: 'auto' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'work',
      word: 'watching CI…',
      detail: 'auto',
      spin: true,
    });
  });

  const goneDoctorPane = {
    agentId: 'ag-doc',
    repo: null,
    subject: 'agent:ag-doc',
    surface: 'herdr',
    sessionId: null,
    paneRef: null,
    state: 'gone',
    since: NOW,
    openGateIds: [],
  };

  test('a watching doctor with no write past the quiet limit reads interrupted; with its pane still open it offers focus and dismiss', () => {
    const [line] = candidateLines(
      own({
        doctor: {
          status: 'watching',
          origin: 'manual',
          updatedAt: NOW - 46 * 60_000,
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: 'doctor interrupted',
      detail: 'no update for 46m',
    });
    expect(line!.spin).toBeUndefined();
    expect(line!.verbs).toEqual([
      { kind: 'focus', label: 'focus', domain: 'doctor' },
      { kind: 'dismiss', label: 'dismiss', domain: 'doctor' },
    ]);
  });

  test('a quiet doctor whose pane is gone offers redo', () => {
    const line = candidateLines(
      own({
        doctor: {
          status: 'watching',
          origin: 'manual',
          agentId: 'ag-doc',
          updatedAt: NOW - 46 * 60_000,
        },
        orphan: goneDoctorPane,
      } as never),
      NOW,
      NONE,
      ME
    ).find(l => l.word === 'doctor interrupted');
    expect(line!.verbs).toEqual([
      { kind: 'redo', label: 'redo', domain: 'doctor' },
    ]);
  });

  test('a watching doctor that wrote inside the quiet limit is still working', () => {
    const [line] = candidateLines(
      own({
        doctor: {
          status: 'watching',
          origin: 'manual',
          updatedAt: NOW - 44 * 60_000,
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'work', word: 'watching CI…' });
  });

  test('a doctor held at its escalation gate never ages out', () => {
    const at = NOW - 3 * 60 * 60_000;
    const [line] = candidateLines(
      own({
        doctor: {
          status: 'watching',
          origin: 'manual',
          updatedAt: at,
          gateId: 'g-esc',
          gateOpenedAt: at,
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'work', word: 'watching CI…' });
  });

  test('a gate an older board opened, with no open stamp, still holds', () => {
    const [line] = candidateLines(
      own({
        doctor: {
          status: 'watching',
          origin: 'manual',
          updatedAt: NOW - 3 * 60 * 60_000,
          gateId: 'g-legacy',
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'work', word: 'watching CI…' });
  });

  test('a quiet doctor with its pane open is not interrupted for the row menus; with its pane gone it is', () => {
    const quiet = {
      status: 'fixing',
      agentId: 'ag-doc',
      updatedAt: NOW - 50 * 60_000,
    };
    expect(doctorInterrupted(own({ doctor: quiet }))).toBe(false);
    expect(
      doctorInterrupted(own({ doctor: quiet, orphan: goneDoctorPane } as never))
    ).toBe(true);
  });

  test('a doctor queued a moment ago is a quiet queued line', () => {
    const [line] = candidateLines(
      mr({ doctor: { status: 'queued', updatedAt: NOW - 60_000 } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'quiet', word: 'doctor queued' });
  });

  test('a doctor queued for over ten minutes with no report did not start', () => {
    const [line] = candidateLines(
      own({ doctor: { status: 'queued', updatedAt: NOW - 11 * 60_000 } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'warn',
      word: "doctor didn't start",
      detail: 'queued 11m ago',
    });
    expect(line!.verbs).toEqual([
      { kind: 'focus', label: 'open pane', domain: 'doctor' },
      { kind: 'dismiss', label: 'dismiss', domain: 'doctor' },
    ]);
  });

  test('a queued doctor row with no timestamp stays a plain queued line', () => {
    const [line] = candidateLines(
      mr({ doctor: { status: 'queued' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'quiet', word: 'doctor queued' });
  });

  test('stuck is bad with call again', () => {
    const [line] = candidateLines(
      own({ doctor: { status: 'error' } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'bad', word: 'doctor stuck' });
    expect(line!.verbs).toEqual([
      { kind: 'call-doctor', label: 'call again' },
      { kind: 'dismiss', label: 'dismiss', domain: 'doctor' },
    ]);
  });

  test('stood down outranks a stuck doctor and never expires like a finished run does', () => {
    const [line] = candidateLines(
      mr({
        standDown: true,
        doctor: { status: 'error', message: 'registry push flake' },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'quiet', word: 'auto-doctor off' });
    expect(line!.verbs).toEqual([]);
  });

  test('stood down with no doctor row at all still shows the mute', () => {
    const [line] = candidateLines(mr({ standDown: true }), NOW, NONE, ME);
    expect(line).toMatchObject({ tone: 'quiet', word: 'auto-doctor off' });
  });

  test('a dismissed lane says nothing: the row falls through to its next line', () => {
    const [line] = candidateLines(
      mr({ doctor: { status: 'error', dismissedAt: 100 } }),
      NOW,
      NONE,
      ME
    );
    expect(line!.word).not.toBe('doctor stuck');
    // The state layer drops the stamp on any other write, so a relaunched
    // lane arrives here without one and speaks again.
    const [back] = candidateLines(
      mr({ doctor: { status: 'error' } }),
      NOW,
      NONE,
      ME
    );
    expect(back!.word).toBe('doctor stuck');
  });

  const SELF_URL =
    'https://gitlab.example.com/acme/webapp/-/merge_requests/1418';
  const handoff = (over: Over = {}) => ({
    runId: 'run-7',
    session: 'sess-7',
    stage: 'implement',
    pipelineId: 7310,
    viaMr: SELF_URL,
    viaBranch: 'feature/acme-2214',
    at: NOW - 60_000,
    ...over,
  });

  test('handoff shows handed to worker', () => {
    const [line] = candidateLines(
      mr({ handoffs: { 'pipeline-red': handoff() } } as Over),
      NOW,
      NONE,
      ME
    );
    expect(line).toEqual({
      tone: 'quiet',
      word: 'handed to worker',
      detail: 'stage implement',
      source: 'Doctor',
      verbs: [],
    });
  });

  test("an own handoff's stage outranks a parent's", () => {
    const [line] = candidateLines(
      mr({
        handoffs: {
          'needs-rebase': handoff({
            viaMr:
              'https://gitlab.example.com/acme/webapp/-/merge_requests/1400',
          }),
          'pipeline-red': handoff({ stage: 'self-review' }),
        },
      } as Over),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ detail: 'stage self-review' });
  });

  test('a handoff outranks a finished or stuck doctor', () => {
    for (const doctor of [
      { status: 'done', updatedAt: NOW - 60_000 },
      { status: 'error' },
      { status: 'watching', updatedAt: NOW - 46 * 60_000 },
    ]) {
      const [line] = candidateLines(
        mr({ doctor, handoffs: { 'pipeline-red': handoff() } } as Over),
        NOW,
        NONE,
        ME
      );
      expect(line).toMatchObject({ word: 'handed to worker' });
    }
  });

  test("a live CI handoff replaces the author's call-doctor repair", () => {
    const s = rowStatus(
      own({
        ...blockedBy({ pipelineFailing: true }),
        handoffs: { 'pipeline-red': handoff() },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ word: 'handed to worker' });
    expect(s.more.map(l => l.word)).not.toContain('needs a ci fix');
    expect(
      [s.line, ...s.more].flatMap(l => l.verbs.map(v => v.kind))
    ).not.toContain('call-doctor');
  });

  test('a CI handoff leaves a rebase repair the worker was not handed', () => {
    const s = rowStatus(
      own({
        ...blockedBy({ pipelineFailing: true, needsRebase: true }),
        handoffs: { 'pipeline-red': handoff() },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.more.map(l => l.word)).toContain('needs a rebase and a ci fix');
  });

  test("parent handoff says parent's worker", () => {
    for (const viaMr of [
      'https://gitlab.example.com/acme/webapp/-/merge_requests/1400',
      null,
    ]) {
      const [line] = candidateLines(
        mr({ handoffs: { 'needs-rebase': handoff({ viaMr }) } } as Over),
        NOW,
        NONE,
        ME
      );
      expect(line).toMatchObject({
        word: 'handed to worker',
        detail: "parent's worker",
      });
    }
  });

  test('an in-flight doctor outranks a handoff', () => {
    const [line] = candidateLines(
      mr({
        doctor: { status: 'fixing', origin: 'manual' },
        handoffs: { 'pipeline-red': handoff() },
      } as Over),
      NOW,
      NONE,
      ME
    );
    expect(line!.word).not.toBe('handed to worker');
    expect(line).toMatchObject({ tone: 'work' });
  });

  test('stand-down outranks a handoff', () => {
    const [line] = candidateLines(
      mr({
        standDown: true,
        handoffs: { 'pipeline-red': handoff() },
      } as Over),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'quiet', word: 'auto-doctor off' });
  });

  test('review and response failures carry the same dismiss secondary', () => {
    const [review] = candidateLines(
      mr({ review: { status: 'error' } }),
      NOW,
      NONE,
      ME
    );
    expect(review!.verbs[1]).toEqual({
      kind: 'dismiss',
      label: 'dismiss',
      domain: 'review',
    });
    const [respond] = candidateLines(
      own({ respond: { status: 'error' } }),
      NOW,
      NONE,
      ME
    );
    expect(respond!.verbs[1]).toEqual({
      kind: 'dismiss',
      label: 'dismiss',
      domain: 'respond',
    });
  });

  test('a fresh done run is a quiet note with the message and a dismiss', () => {
    const [line] = candidateLines(
      mr({
        doctor: {
          status: 'done',
          message: 'rebased on target',
          updatedAt: NOW - 20 * 60_000,
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'quiet',
      word: 'diagnosed',
      detail: 'rebased on target',
    });
    expect(line!.verbs.map(v => v.kind)).toEqual(['dismiss']);
  });

  // Yesterday's run was standing in front of what the MR needs: a finished
  // doctor stops being a candidate once it is stale.
  test('a stale done run stops speaking and the standing state takes the line', () => {
    const stale = mr({
      doctor: {
        status: 'done',
        message: 'rebased on target',
        updatedAt: NOW - 25 * 3600_000,
      },
    } as never);
    expect(
      candidateLines(stale, NOW, NONE, ME).some(l => l.word === 'diagnosed')
    ).toBe(false);
    expect(rowStatus(stale, NOW, NONE, ME).line.tone).toBe('quiet');
  });
});

describe('rowStatus: social lanes', () => {
  test('an inbound ask a stale row still carries is ignored', () => {
    const stale = mr({
      nudges: [{ from: 'jo', receivedAt: NOW - 30 * 60_000 }],
    } as never);
    expect(candidateLines(stale, NOW, NONE, ME)).toEqual(
      candidateLines(mr({}), NOW, NONE, ME)
    );
  });

  test("a pending ask hides that peer's own reviewing line like a requested one", () => {
    const peerReviews = [
      {
        mrUrl: 'u',
        iid: 1,
        reviewer: 'mira',
        status: 'reviewing',
        updatedAt: NOW,
      },
    ];
    const words = (display: 'pending' | 'requested') =>
      candidateLines(
        own({
          peerReviews,
          sentNudge: { display, reviewer: 'mira', sentAt: NOW },
        }),
        NOW,
        NONE,
        ME
      ).map(l => l.word);
    expect(words('pending')).toEqual(words('requested'));
    expect(words('pending')).not.toContain('mira is reviewing…');
  });

  test('a held draft is warn with the read verb carrying the draft; a resolved one is skipped', () => {
    const draft = { kind: 'verification note', body: 'x', createdAt: NOW };
    const url = 'https://gitlab.example.com/acme/webapp/-/merge_requests/1418';
    const [line] = candidateLines(mr({ drafts: [draft] }), NOW, NONE, ME);
    expect(line).toMatchObject({
      tone: 'warn',
      word: 'held: verification note',
      detail: 'doctor draft',
    });
    expect(line!.verbs[0]).toMatchObject({
      kind: 'read-note',
      label: 'read',
      draft,
    });
    const resolved: ReadonlyMap<string, 'posted' | 'dismissed'> = new Map([
      [`${url}#${draft.kind}`, 'posted'],
    ]);
    expect(
      candidateLines(settled({ drafts: [draft] }), NOW, resolved, ME)
    ).toEqual([expect.objectContaining({ tone: 'clear' })]);
  });

  test('a sent ask is not a status candidate: it has its own band', () => {
    const base = candidateLines(mr({}), NOW, NONE, ME);
    for (const display of [
      'requested',
      'confirmed',
      'launched',
      'rejected',
      'no-response',
      'done',
      'failed',
    ] as const)
      expect(
        candidateLines(
          mr({
            sentNudge: { display, reviewer: 'jo', sentAt: NOW } as never,
          }),
          NOW,
          NONE,
          ME
        )
      ).toEqual(base);
  });

  test('a live peer review is a quiet cloud line with the view verb', () => {
    const [line] = candidateLines(
      own({
        peerReviews: [
          {
            mrUrl: 'u',
            iid: 1,
            reviewer: 'mira',
            status: 'reviewing',
            updatedAt: NOW,
          },
        ],
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'quiet',
      word: 'mira is reviewing',
      spin: 'cloud',
      rankAs: 'work',
    });
    expect(line!.verbs[0]).toEqual({ kind: 'view-peer', label: 'view ↗' });
  });

  test("a live peer review on my MR outranks another peer's finished one", () => {
    const s = rowStatus(
      own({
        peerReviews: [
          {
            mrUrl: 'u',
            iid: 1,
            reviewer: 'nia',
            status: 'done',
            outcome: 'comment',
            updatedAt: NOW,
          },
          {
            mrUrl: 'u',
            iid: 1,
            reviewer: 'mira',
            status: 'reviewing',
            updatedAt: NOW,
          },
        ],
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ word: 'mira is reviewing', spin: 'cloud' });
    expect(s.more.map(l => l.word)).toContain('nia commented');
  });

  test('a peer review my own ask started is left to the ask band', () => {
    const lines = candidateLines(
      own({
        sentNudge: {
          display: 'confirmed',
          reviewer: 'mira',
          sentAt: NOW,
        },
        peerReviews: [
          {
            mrUrl: 'u',
            iid: 1,
            reviewer: 'mira',
            status: 'reviewing',
            updatedAt: NOW,
          },
        ],
      }),
      NOW,
      NONE,
      ME
    );
    expect(lines.some(l => l.word === 'mira is reviewing…')).toBe(false);
  });

  test('a finished peer review is a go line naming the outcome', () => {
    const [line] = candidateLines(
      own({
        peerReviews: [
          {
            mrUrl: 'u',
            iid: 1,
            reviewer: 'mira',
            status: 'done',
            outcome: 'approve',
            updatedAt: NOW,
          },
        ],
      }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ tone: 'go', word: 'mira approved' });
  });

  test("a peer is named by the board's full name, not their handle", () => {
    const [line] = candidateLines(
      own({
        peerReviews: [
          {
            mrUrl: 'u',
            iid: 1,
            reviewer: 'dcf417',
            status: 'done',
            outcome: 'approve',
            updatedAt: NOW,
          },
        ],
      }),
      NOW,
      NONE,
      ME,
      people([{ username: 'dcf417', name: 'Dana Fisher' }])
    );
    expect(line).toMatchObject({ tone: 'go', word: 'Dana Fisher approved' });
  });

  describe('on a board that is not the author', () => {
    const peer = (status: string, receivedAt = NOW) => ({
      mrUrl: 'u',
      iid: 1,
      reviewer: 'mira',
      status,
      updatedAt: receivedAt,
      receivedAt,
    });

    test('a fresh peer review is a quiet line with the cloud spinner', () => {
      const [line] = candidateLines(
        mr({ peerReviews: [peer('reviewing')] }),
        NOW,
        NONE,
        ME
      );
      expect(line).toMatchObject({
        tone: 'quiet',
        word: 'mira is reviewing',
        spin: 'cloud',
      });
      expect(line!.verbs[0]).toEqual({ kind: 'view-peer', label: 'view ↗' });
    });

    test('done, error and stale states fall through to the reviewer line', () => {
      const base = candidateLines(mr({}), NOW, NONE, ME);
      for (const p of [
        peer('done'),
        peer('error'),
        peer('reviewing', NOW - 2 * 60 * 60 * 1000 - 1),
      ])
        expect(candidateLines(mr({ peerReviews: [p] }), NOW, NONE, ME)).toEqual(
          base
        );
    });

    test('two peers reviewing show one line each', () => {
      const lines = candidateLines(
        mr({
          peerReviews: [
            peer('reviewing'),
            { ...peer('queued'), reviewer: 'ada' },
          ],
        }),
        NOW,
        NONE,
        ME
      );
      expect(lines.map(l => l.word)).toEqual([
        'mira is reviewing',
        'ada is reviewing',
      ]);
    });

    test('an all board (no seat) follows the non-author rule', () => {
      const [line] = candidateLines(
        own({ peerReviews: [peer('reviewing')] }),
        NOW,
        NONE,
        null
      );
      expect(line).toMatchObject({ tone: 'quiet', spin: 'cloud' });
    });
  });

  test('on the author board a stale reviewing state shows no line', () => {
    const stale = {
      mrUrl: 'u',
      iid: 1,
      reviewer: 'mira',
      status: 'reviewing',
      updatedAt: NOW - 3 * 60 * 60 * 1000,
    };
    expect(
      candidateLines(own({ peerReviews: [stale] }), NOW, NONE, ME)
    ).toEqual(candidateLines(own({}), NOW, NONE, ME));
  });

  test('a human reviewing right now is a quiet line', () => {
    const [line] = candidateLines(
      mr({
        reviews: {
          isApproved: false,
          required: 1,
          given: 0,
          reviewers: [
            { username: 'kim', name: 'Kim', reviewState: 'REVIEW_STARTED' },
          ],
        },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      tone: 'quiet',
      word: 'Kim is reviewing right now',
    });
  });
});

describe('rowStatus: the stress row', () => {
  test('one line wins, the rest are counted, the bar follows the winner', () => {
    const s = rowStatus(
      mr({
        gates: [gate()] as never,
        respond: { status: 'implementing' },
        doctor: { status: 'watching', origin: 'auto' },
        review: { status: 'reviewing', sessionId: 'sess-1' },
        orphan: {
          agentId: 'ag-1',
          repo: null,
          subject: 'agent:ag-1',
          surface: 'herdr',
          sessionId: 'sess-1',
          paneRef: null,
          state: 'gone',
          since: NOW,
          openGateIds: [],
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('post which findings?');
    expect(s.more).toHaveLength(3);
    expect(s.bar).toBe('warn');
  });
});

describe('a finished review that left threads for the author', () => {
  const reviewed = (over: Over = {}) =>
    mr({
      author: { username: ME, name: 'Me' },
      review: { status: 'done', outcome: 'comment', reportReady: true },
      threadSummary: { awaiting: 5, replied: 0, resolved: 0 },
      ...over,
    } as never);

  test('respond leads the line, with the report one hover away', () => {
    const s = rowStatus(reviewed(), NOW, NONE, ME);
    expect(s.line.word).toBe('review ready');
    expect(s.line.verbs.map(v => v.kind)).toEqual([
      'launch-respond',
      'read-review',
    ]);
  });

  test("nothing awaiting, or someone else's MR: the report alone", () => {
    const settledThreads = rowStatus(
      reviewed({ threadSummary: { awaiting: 0, replied: 0, resolved: 3 } }),
      NOW,
      NONE,
      ME
    );
    expect(settledThreads.line.verbs.map(v => v.kind)).toEqual(['read-review']);
    const theirs = rowStatus(
      reviewed({ author: { username: 'pat', name: 'Pat' } }),
      NOW,
      NONE,
      ME
    );
    expect(theirs.line.verbs.map(v => v.kind)).toEqual(['read-review']);
  });
});

describe("the status line's respond verb answers one person", () => {
  const john = {
    username: 'john',
    name: 'John',
    openThreads: 2,
    openComments: 0,
  };
  const darryl = {
    username: 'darryl',
    name: 'Darryl',
    openThreads: 0,
    openComments: 1,
  };
  const awaiting = (over: Over = {}) =>
    own({ threadSummary: { awaiting: 2, replied: 0, resolved: 0 }, ...over });
  const changesRequested = (over: Over = {}) =>
    own({
      reviews: {
        isApproved: false,
        required: 1,
        given: 0,
        reviewers: [{ username: 'john', reviewState: 'REQUESTED_CHANGES' }],
      },
      ...over,
    });
  const reviewReady = (over: Over = {}) =>
    awaiting({
      review: { status: 'done', outcome: 'comment', reportReady: true },
      ...over,
    });

  test('one person to answer: the verb names them and carries their username', () => {
    const [line] = candidateLines(
      awaiting({ respondTargets: [john] }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      word: '2 threads await you',
      verbs: [
        { kind: 'launch-respond', label: 'respond to John', person: 'john' },
      ],
    });
  });

  test('a later round shows on the label', () => {
    const [line] = candidateLines(
      changesRequested({ respondTargets: [john], respondRounds: { john: 1 } }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({
      word: 'changes requested',
      verbs: [
        {
          kind: 'launch-respond',
          label: 'respond to John (round 2)',
          person: 'john',
        },
      ],
    });
  });

  test('a person answered before with nothing open reads as a redo', () => {
    const [line] = candidateLines(
      changesRequested({ respondTargets: [], respondRounds: { john: 2 } }),
      NOW,
      NONE,
      ME
    );
    expect(line!.verbs).toEqual([
      {
        kind: 'launch-respond',
        label: 'redo response to john (round 3)',
        person: 'john',
      },
    ]);
  });

  test('a finished review hands the verb to the one person too', () => {
    const s = rowStatus(reviewReady({ respondTargets: [john] }), NOW, NONE, ME);
    expect(s.line.word).toBe('review ready');
    expect(s.line.verbs[0]).toEqual({
      kind: 'launch-respond',
      label: 'respond to John',
      person: 'john',
    });
  });

  test('several people: no respond verb on the line', () => {
    const many = { respondTargets: [john, darryl] };
    const [threads] = candidateLines(awaiting(many), NOW, NONE, ME);
    expect(threads).toMatchObject({ word: '2 threads await you', verbs: [] });
    const [changes] = candidateLines(changesRequested(many), NOW, NONE, ME);
    expect(changes).toMatchObject({ word: 'changes requested', verbs: [] });
    const ready = rowStatus(reviewReady(many), NOW, NONE, ME);
    expect(ready.line.verbs.map(v => v.kind)).toEqual(['read-review']);
  });

  test('nobody to answer on a row that has targets: no respond verb', () => {
    const [line] = candidateLines(
      changesRequested({ respondTargets: [] }),
      NOW,
      NONE,
      ME
    );
    expect(line).toMatchObject({ word: 'changes requested', verbs: [] });
  });

  test('a row without targets keeps the verb that answers everyone', () => {
    const [line] = candidateLines(changesRequested(), NOW, NONE, ME);
    expect(line!.verbs).toEqual([{ kind: 'launch-respond', label: 'respond' }]);
  });
});

describe('merge from the row', () => {
  const verbs = (m: BoardMRWithReview) =>
    rowStatus(m, NOW, NONE, ME).line.verbs.map(v => v.kind);
  const mine = (over: Over = {}) =>
    settled({ author: { username: ME, name: 'Me' }, ...MERGEABLE, ...over });
  const reviewDone = {
    review: { status: 'done', outcome: 'approve', reportReady: true },
  };

  test('my approved, mergeable MR with a finished review: merge leads, the report one hover away', () => {
    const s = rowStatus(mine(reviewDone), NOW, NONE, ME);
    expect(s.line.word).toBe('review ready');
    expect(s.line.verbs).toEqual([
      { kind: 'merge', label: 'merge' },
      { kind: 'read-review', label: 'read ↗' },
    ]);
  });

  test('a finished response on my mergeable MR: merge leads, the report one hover away', () => {
    expect(
      verbs(
        mine({
          respond: {
            status: 'done',
            posted: 3,
            threads: 3,
            reportReady: true,
          },
        })
      )
    ).toEqual(['merge', 'read-respond']);
  });

  test('ready to merge: merge leads, open one hover away', () => {
    const [line] = candidateLines(mine(), NOW, NONE, ME);
    expect(line!.word).toBe('ready to merge');
    expect(line!.verbs.map(v => v.kind)).toEqual(['merge', 'open-mr']);
  });

  test('my approved, mergeable GitHub PR offers merge like the same row on GitLab', () => {
    const pr = mine({
      ...reviewDone,
      webUrl: 'https://github.com/acme/webapp/pull/7',
      provider: 'github',
    });
    expect(verbs(pr)).toEqual(['merge', 'read-review']);
    expect(
      candidateLines(pr, NOW, NONE, ME)[0]!.verbs.find(v => v.kind === 'merge')
    ).toMatchObject({ kind: 'merge', label: 'merge' });
    expect(verbs(mine(reviewDone))).toEqual(['merge', 'read-review']);
  });

  test("someone else's MR never offers merge", () => {
    expect(
      verbs(mine({ ...reviewDone, author: { username: 'pat', name: 'Pat' } }))
    ).toEqual(['read-review']);
  });

  test('no merge while GitLab would refuse it: conflicts, a disabled button, or no approval', () => {
    const cases: Over[] = [
      { mergeButton: { visible: true, disabled: true, loading: false } },
      { mergeButton: { visible: false, disabled: false, loading: false } },
      unapproved(0, 1),
    ];
    for (const over of cases)
      expect(verbs(mine({ ...reviewDone, ...over }))).toEqual(['read-review']);
  });

  test('a needed rebase leads over a finished review, which folds into the rest', () => {
    const s = rowStatus(
      mine({
        ...reviewDone,
        ...blockedBy({ hasConflicts: true }),
        mergeButton: { visible: true, disabled: true, loading: false },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line).toMatchObject({ word: 'needs a rebase' });
    expect(s.line.verbs.map(v => v.kind)).toEqual(['call-doctor']);
    expect(s.more.map(l => l.word)).toEqual(['review ready']);
  });

  test("a needed rebase leads over a peer's finished review", () => {
    const s = rowStatus(
      mine({
        ...blockedBy({ hasConflicts: true }),
        mergeButton: { visible: true, disabled: true, loading: false },
        peerReviews: [{ reviewer: 'pat', status: 'done', outcome: 'approve' }],
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('needs a rebase');
    expect(s.more.map(l => l.word)).toEqual(['pat approved']);
  });

  test("a peer's finished review on my mergeable MR: merge leads, the review one hover away", () => {
    const peerDone = {
      peerReviews: [{ reviewer: 'pat', status: 'done', outcome: 'approve' }],
    } as never;
    expect(verbs(mine(peerDone))).toEqual(['merge', 'view-peer']);
    expect(
      verbs(
        mine({
          ...(peerDone as Over),
          mergeButton: { visible: true, disabled: true, loading: false },
        })
      )
    ).toEqual(['view-peer']);
  });

  test('a finished review or response gives the line back once it is stale', () => {
    const old = NOW - 3 * 3600_000;
    const s = rowStatus(
      mine({
        review: { ...reviewDone.review, updatedAt: old },
        respond: {
          status: 'done',
          posted: 3,
          threads: 3,
          reportReady: true,
          updatedAt: old,
        },
      }),
      NOW,
      NONE,
      ME
    );
    expect(s.line.word).toBe('ready to merge');
    expect(s.more).toEqual([]);
  });

  test('a stale response the reviewer came back to keeps its line', () => {
    const line = rowStatus(
      mine({
        respond: {
          status: 'done',
          posted: 3,
          threads: 3,
          updatedAt: NOW - 3 * 3600_000,
        },
        threadSummary: { awaiting: 2 },
      } as never),
      NOW,
      NONE,
      ME
    ).line;
    expect(line.word).toBe('replies posted');
  });

  test('a merge in flight spins in place of every other line, with nothing to click', () => {
    const merging = {
      mergeButton: { visible: true, disabled: true, loading: true },
    };
    for (const m of [
      mine({ ...reviewDone, ...merging }),
      mine(merging),
      settled(merging),
      mine({ ...merging, gates: [gate()] }),
    ]) {
      const s = rowStatus(m, NOW, NONE, ME);
      expect(s.line).toEqual({
        tone: 'work',
        word: 'merging…',
        spin: true,
        verbs: [],
      });
      expect(s.more).toEqual([]);
      expect(s.bar).toBeNull();
    }
  });

  test('threads awaiting me keep respond in the lead', () => {
    expect(
      verbs(
        mine({
          ...reviewDone,
          threadSummary: { awaiting: 2, replied: 0, resolved: 0 },
        })
      )
    ).toEqual(['launch-respond', 'read-review']);
  });
});

describe('statusPhrase: the pill says what the status group says', () => {
  test('changes requested is red', () => {
    const m = settled({
      reviews: {
        isApproved: false,
        required: 2,
        given: 0,
        reviewers: [{ username: 'pat', reviewState: 'REQUESTED_CHANGES' }],
      },
    });
    expect(statusPhrase(m)).toEqual({ text: 'changes requested', hue: 'red' });
  });

  test('approved is green', () => {
    expect(statusPhrase(settled())).toEqual({ text: 'approved', hue: 'green' });
  });

  test('a partial approval count is cyan', () => {
    expect(statusPhrase(settled(unapproved(1, 3)))).toEqual({
      text: '1/3 approved',
      hue: 'cyan',
    });
  });

  test('every assigned reviewer approved but a codeowner rule still open reads partial, not approved', () => {
    const rosterApproved = {
      reviews: {
        isApproved: false,
        required: 2,
        given: 1,
        remaining: 1,
        reviewers: [{ username: 'pat', reviewState: 'APPROVED' }],
      },
    };
    expect(statusPhrase(settled(rosterApproved))).toEqual({
      text: '1/2 approved',
      hue: 'cyan',
    });
    expect(
      statusPhrase(settled({ ...rosterApproved, reviewerComments: 2 }))
    ).toEqual({ text: '1/2 approved', hue: 'cyan' });
  });

  test('the count is rule slots filled, not approvers: one approver can fill many rules', () => {
    const wide = settled({
      reviews: {
        isApproved: false,
        required: 83,
        given: 1,
        remaining: 64,
        reviewers: [{ username: 'pat', reviewState: 'APPROVED' }],
      },
      blockers: { any: true, awaitingApprovals: true },
    });
    expect(statusPhrase(wide)).toEqual({ text: '19/83 approved', hue: 'cyan' });
    expect(statusReasons(wide)).toBe('blocked:\n• awaiting approvals (19/83)');
  });

  test('an untouched MR is amber', () => {
    expect(statusPhrase(settled(unapproved(0, 2)))).toEqual({
      text: 'needs review',
      hue: 'amber',
    });
  });

  // The pill and the "status" grouping read the same bucket, so a row can
  // never sit under a `commented` header wearing a `needs review` badge.
  test('reviewer comments make it commented, in accent', () => {
    expect(
      statusPhrase(settled({ ...unapproved(0, 2), reviewerComments: 3 }))
    ).toEqual({ text: 'commented', hue: 'accent' });
  });

  test('a reviewed MR with every thread resolved is purple', () => {
    expect(
      statusPhrase(
        settled({
          ...unapproved(0, 2),
          reviewerComments: 0,
          threadSummary: { awaiting: 0, replied: 0, resolved: 4 },
        })
      )
    ).toEqual({ text: 'comments resolved', hue: 'purple' });
  });

  test('changes requested and approval still outrank the conversation', () => {
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: false,
            required: 2,
            given: 0,
            reviewers: [{ username: 'pat', reviewState: 'REQUESTED_CHANGES' }],
          },
          reviewerComments: 5,
        })
      )
    ).toEqual({ text: 'changes requested', hue: 'red' });
    expect(statusPhrase(settled({ reviewerComments: 5 }))).toEqual({
      text: 'approved',
      hue: 'green',
    });
  });

  test('a reviewer who submitted a review with no threads reads commented', () => {
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: false,
            required: 2,
            given: 0,
            remaining: 2,
            reviewers: [{ username: 'sam', reviewState: 'REVIEWED' }],
          },
          threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
        })
      )
    ).toEqual({ text: 'commented', hue: 'accent' });
  });

  test('a submitted review whose threads are all resolved still reads comments resolved', () => {
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: false,
            required: 2,
            given: 0,
            remaining: 2,
            reviewers: [{ username: 'sam', reviewState: 'REVIEWED' }],
          },
          reviewerComments: 0,
          threadSummary: { awaiting: 0, replied: 0, resolved: 3 },
        })
      )
    ).toEqual({ text: 'comments resolved', hue: 'purple' });
  });

  test("a member's plain note or an armed latch reads commented on an MR GitLab never marked", () => {
    expect(
      statusPhrase(
        settled({
          ...unapproved(0, 2),
          quietReview: true,
          threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
        })
      )
    ).toEqual({ text: 'commented', hue: 'accent' });
  });

  test('approval still outranks a submitted review', () => {
    expect(statusPhrase(settled({ quietReview: true }))).toEqual({
      text: 'approved',
      hue: 'green',
    });
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: true,
            required: 1,
            given: 1,
            remaining: 0,
            reviewers: [{ username: 'sam', reviewState: 'REVIEWED' }],
          },
        })
      )
    ).toEqual({ text: 'approved', hue: 'green' });
  });

  test("an approver's own summary note does not hide a partial approval count", () => {
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: false,
            required: 2,
            given: 1,
            remaining: 1,
            reviewers: [
              { username: 'sam', reviewState: 'APPROVED' },
              { username: 'kit', reviewState: 'UNREVIEWED' },
            ],
          },
          quietReview: true,
          threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
        })
      )
    ).toEqual({ text: '1/2 approved', hue: 'cyan' });
  });

  test('a quiet review with no listed reviewers but a filled approval slot reads the count', () => {
    expect(
      statusPhrase(
        settled({
          ...unapproved(1, 2),
          quietReview: true,
          threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
        })
      )
    ).toEqual({ text: '1/2 approved', hue: 'cyan' });
  });

  test('a quiet review never outranks changes requested', () => {
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: false,
            required: 2,
            given: 0,
            remaining: 2,
            reviewers: [{ username: 'sam', reviewState: 'REQUESTED_CHANGES' }],
          },
          quietReview: true,
          threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
        })
      )
    ).toEqual({ text: 'changes requested', hue: 'red' });
  });

  test('a submitted review outranks a partial approval count', () => {
    expect(
      statusPhrase(
        settled({
          reviews: {
            isApproved: false,
            required: 2,
            given: 1,
            remaining: 1,
            reviewers: [
              { username: 'sam', reviewState: 'REVIEWED' },
              { username: 'kit', reviewState: 'APPROVED' },
            ],
          },
          threadSummary: { awaiting: 0, replied: 0, resolved: 0 },
        })
      )
    ).toEqual({ text: 'commented', hue: 'accent' });
  });
});

describe('rowStatus: a launch that ran with no pack', () => {
  test('marks every lane line whose launch resolved no pack', () => {
    const lines = candidateLines(
      mr({
        review: { status: 'reviewing', noPack: true },
        respond: { status: 'queued', noPack: true },
        doctor: { status: 'fixing', noPack: true },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(lines.map(l => [l.word, l.noPack])).toEqual([
      ['review running…', true],
      ['response queued', true],
      ['fixing…', true],
    ]);
  });

  test('a launch that chose a pack, or predates the flag, is unmarked', () => {
    const [chosen] = candidateLines(
      mr({ review: { status: 'queued', noPack: false } } as never),
      NOW,
      NONE,
      ME
    );
    const [unknown] = candidateLines(
      mr({ review: { status: 'queued' } }),
      NOW,
      NONE,
      ME
    );
    expect(chosen!.noPack).toBeUndefined();
    expect(unknown!.noPack).toBeUndefined();
  });

  test('a stood-down doctor is not a launch and carries no marker', () => {
    const [line] = candidateLines(
      mr({
        standDown: true,
        doctor: { status: 'error', noPack: true },
      } as never),
      NOW,
      NONE,
      ME
    );
    expect(line!.word).toBe('auto-doctor off');
    expect(line!.noPack).toBeUndefined();
  });
});

describe("author-only verbs stay off someone else's row", () => {
  // Independent of row-status.ts's own list: anything not named here as a
  // reviewer's verb counts as the author's, so a new author verb that the
  // filter misses fails these tests rather than slipping through.
  const REVIEWER_VERBS = new Set([
    'read-review',
    'read-respond',
    'open-mr',
    'view-peer',
    'dismiss',
    'clear',
    'launch-review',
    're-review',
    'read-note',
  ]);
  const reviewerSafe = (
    v: { kind: string; domain?: string; gateId?: string },
    row: BoardMRWithReview
  ) => {
    if (REVIEWER_VERBS.has(v.kind)) return true;
    if (v.kind === 'focus' || v.kind === 'resume' || v.kind === 'redo')
      return v.domain === 'review';
    if (v.kind === 'answer') {
      const kind = row.gates.find(g => g.gateId === v.gateId)?.kind ?? '';
      const lane = domainForKind(kind);
      return lane !== 'respond' && lane !== 'doctor';
    }
    return false;
  };
  const orphan = {
    agentId: 'ag-1',
    repo: 'acme/webapp',
    subject: 'agent:ag-1',
    surface: 'herdr',
    sessionId: 'sess-1',
    paneRef: null,
    state: 'gone' as const,
    since: NOW - 60_000,
    openGateIds: [],
  };
  const rows: Array<[string, Over]> = [
    [
      'a response the reviewer came back to',
      {
        respond: { status: 'done', posted: 3, threads: 3 },
        threadSummary: { awaiting: 2, replied: 1, resolved: 0 },
      },
    ],
    ['a failed response', { respond: { status: 'error' } }],
    [
      'a half-posted response',
      { respond: { status: 'done', posted: 1, threads: 3 } },
    ],
    ['a stuck doctor', { doctor: { status: 'error' } }],
    ['a running doctor', { doctor: { status: 'fixing' } }],
    ['a running response', { respond: { status: 'drafting' } }],
    [
      'an interrupted response',
      { respond: { status: 'implementing', sessionId: 'sess-1' }, orphan },
    ],
    [
      'a merge-ready MR with posted replies',
      {
        ...MERGEABLE,
        reviews: { isApproved: true, required: 1, given: 1, reviewers: [] },
        respond: { status: 'done', posted: 2, threads: 2 },
      },
    ],
    [
      'an open respond gate',
      { gates: [gate({ kind: 'respond-plan', domain: 'respond' })] },
    ],
    [
      'an open doctor gate',
      { gates: [gate({ kind: 'doctor-escalation', domain: 'doctor' })] },
    ],
    [
      'a respond answer that never reached its pane',
      {
        gates: [
          gate({
            kind: 'respond-post',
            domain: 'respond',
            status: 'answered',
            delivery: { outcome: 'stuck', at: NOW },
          }),
        ],
      },
    ],
    [
      'a doctor answer with no pane to run it',
      {
        gates: [
          gate({
            kind: 'doctor-escalation',
            domain: 'doctor',
            status: 'answered',
            execution: 'unassigned',
          }),
        ],
      },
    ],
  ];
  const verbsOf = (row: BoardMRWithReview, self: string | null) =>
    candidateLines(row, NOW, NONE, self).flatMap(l => l.verbs);
  const unsafe = (row: BoardMRWithReview, self: string | null) =>
    verbsOf(row, self).filter(v => !reviewerSafe(v, row));

  for (const [name, over] of rows) {
    test(`${name}: none on someone else's MR`, () => {
      expect(unsafe(mr(over as never), ME)).toEqual([]);
    });
    test(`${name}: offered on your own`, () => {
      expect(unsafe(own(over), ME).length).toBeGreaterThan(0);
    });
    test(`${name}: none on an "all" board`, () => {
      expect(unsafe(own(over), null)).toEqual([]);
    });
  }

  test("a review gate on someone else's MR keeps its answer verb", () => {
    const row = mr({ gates: [gate()] } as never);
    expect(verbsOf(row, ME).map(v => v.kind)).toContain('answer');
  });
});

test('a working doctor whose own pane is gone offers redo, not a focus the server refuses', () => {
  const row = {
    ...own({
      doctor: { status: 'watching', agentId: 'doc-1' },
      orphan: { state: 'gone', agentId: 'doc-1', since: NOW } as never,
    }),
  };
  const lines = candidateLines(row, NOW, NONE, ME);
  const doctor = lines.find(l => l.word === 'watching CI…');
  expect(doctor?.verbs).toEqual([
    { kind: 'redo', label: 'redo', domain: 'doctor' },
  ]);
});

describe('rowStatus: a local sync that pushed', () => {
  const synced = (pipelineId: string) =>
    own({
      ...blockedBy({ pipelineFailing: true }),
      pipeline: { id: pipelineId },
      doctor: {
        status: 'synced',
        message: 'rebased and pushed',
        updatedAt: NOW,
        pipelineAtSync: 'p1',
      },
    });

  test('outranks a ci failure from the pipeline it found', () => {
    expect(rowStatus(synced('p1'), NOW, NONE, ME).line.word).toBe('synced');
  });

  test("yields to a ci failure on the push's own pipeline", () => {
    const s = rowStatus(synced('p2'), NOW, NONE, ME);
    expect(s.line.word).toBe('needs a ci fix');
    expect(s.more.map(l => l.word)).toContain('synced');
  });
});

describe('rowStatus: equal-ranked lines', () => {
  const row = (respondAt: number, syncAt: number) =>
    own({
      respond: {
        status: 'done',
        posted: 3,
        threads: 3,
        reportReady: true,
        updatedAt: respondAt,
      },
      doctor: { status: 'synced', message: 'rebased', updatedAt: syncAt },
    });

  test('a sync newer than the response leads the row', () => {
    const s = rowStatus(row(NOW - 60_000, NOW), NOW, NONE, ME);
    expect(s.line.word).toBe('synced');
  });

  test('a response newer than the sync leads the row', () => {
    const s = rowStatus(row(NOW, NOW - 60_000), NOW, NONE, ME);
    expect(s.line.word).not.toBe('synced');
    expect(s.more.map(l => l.word)).toContain('synced');
  });
});
