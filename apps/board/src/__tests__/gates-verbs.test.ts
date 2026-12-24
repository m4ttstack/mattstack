import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';

import {
  gatePresentation,
  type Commands,
  type GateRow,
  type RtResponse,
  type RunDetail,
} from '@mattstack/rt-client';
import type { DoctorState } from '../doctor-state.ts';
import { GateRefused } from '../gates/review-post-check.ts';
import {
  gateAnswer,
  gateOpen,
  gateWait,
  parseWaitMaxMs,
  readGateOpenFile,
  type GateVerbIo,
} from '../gates/verbs.ts';
import { statusBinPath } from '../herdr.ts';
import type { RespondState } from '../respond-state.ts';
import type { ReviewState } from '../review-state.ts';
import {
  dbPathForRoot,
  insertAgentState,
  mintHandle,
  openStateDb,
  readByHandle,
  reportPathForHandle,
} from '../state/index.ts';

const MR_URL = 'https://gitlab.com/acme/webapp/-/merge_requests/4821';
const IID = 4821;

const QUESTIONS = [
  {
    id: 'tiers',
    label: 'Which tiers?',
    multi: true,
    options: ['nit', 'must-fix'],
  },
  {
    id: 'outcome',
    label: 'Outcome?',
    multi: false,
    options: ['comment', 'approve'],
  },
];

/** Fills in every GateRow field a fixture doesn't care about, so each test
    only spells the fields its assertions actually depend on. */
function gateRow(overrides: Partial<GateRow> & { id: string }): GateRow {
  return {
    subject: `mr:${MR_URL}`,
    kind: 'review-post',
    questions: QUESTIONS,
    meta: null,
    status: 'open',
    answer: null,
    openedAt: 1000,
    parkedAt: null,
    closedAt: null,
    closedReason: null,
    agent: null,
    pane: null,
    nudge: null,
    delivery: null,
    released: false,
    supersededBy: null,
    owner: null,
    escalatedAt: null,
    consumedAt: null,
    ...overrides,
  };
}

interface FakeIoCalls {
  gateAsk: Array<Commands['gate:ask']['payload']>;
  gateWait: Array<Commands['gate:wait']['payload']>;
  gateAnswer: Array<Commands['gate:answer']['payload']>;
  getRun: string[];
}

function fakeIo(
  overrides: {
    openResult?: RtResponse<Commands['gate:ask']['data']>;
    waitResults?: Array<RtResponse<Commands['gate:wait']['data']>>;
    answerResult?: RtResponse<Commands['gate:answer']['data']>;
    runResult?: RtResponse<RunDetail>;
    /** Advances the fake clock by this much per gateWait call (0 = frozen). */
    msPerWait?: number;
  } = {}
): { io: GateVerbIo; calls: FakeIoCalls } {
  const calls: FakeIoCalls = {
    gateAsk: [],
    gateWait: [],
    gateAnswer: [],
    getRun: [],
  };
  const waitResults = overrides.waitResults ?? [];
  let waitIdx = 0;
  let clock = 0;
  const io: GateVerbIo = {
    gateClose: async () => ({ ok: true, data: { ok: true } }),
    now: () => clock,
    getRun: async runId => {
      calls.getRun.push(runId);
      return overrides.runResult ?? { ok: true, data: {} as RunDetail };
    },
    gateAsk: async payload => {
      calls.gateAsk.push(payload);
      return (
        overrides.openResult ?? {
          ok: true,
          data: {
            id: 'gate-1',
            presentation: 'form',
            boardOnly: false,
            subject: `mr:${MR_URL}`,
            supersededId: null,
          },
        }
      );
    },
    gateWait: async payload => {
      calls.gateWait.push(payload);
      clock += overrides.msPerWait ?? 0;
      const res = waitResults[Math.min(waitIdx, waitResults.length - 1)]!;
      waitIdx++;
      return res;
    },
    gateAnswer: async payload => {
      calls.gateAnswer.push(payload);
      return (
        overrides.answerResult ?? {
          ok: true,
          data: { row: gateRow({ id: payload.id }) },
        }
      );
    },
  };
  return { io, calls };
}

let dir: string;
let db: Database;
let statePath: string;

/** Seeds (or fully replaces) the review row the module-level `statePath`
    handle addresses -- gateOpen/gateWait/gateAnswer resolve their own db
    from the handle, so the row has to live in the same file this test's
    `db` points at (see mintHandle's root-derived depth). */
function writeState(patch: Partial<ReviewState> = {}): void {
  insertAgentState(
    'review',
    MR_URL,
    IID,
    {
      mrUrl: MR_URL,
      iid: IID,
      status: 'reviewing',
      agentId: 'agent-1',
      sessionId: 'session-1',
      paneId: 'pane-1',
      tabId: 'tab-1',
      startedAt: 1,
      updatedAt: 1,
      ...patch,
    },
    statePath,
    db
  );
}

function readState(): ReviewState {
  return readByHandle(statePath, db) as ReviewState;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gv-'));
  db = openStateDb(dbPathForRoot(dir), 'cli');
  statePath = mintHandle('review', MR_URL, dir);
  writeState();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('gateOpen', () => {
  test('calls the facility with subject mr:<url>, kind review-post, and an !<iid> label', async () => {
    const { io, calls } = fakeIo();

    const gateId = (
      await gateOpen(statePath, 'review-post', JSON.stringify(QUESTIONS), io)
    ).gateId;

    expect(gateId).toBe('gate-1');
    expect(calls.gateAsk.length).toBe(1);
    const payload = calls.gateAsk[0]!;
    expect(payload).toEqual({
      subject: `mr:${MR_URL}`,
      kind: 'review-post',
      questions: QUESTIONS,
      paneId: 'pane-1',
      meta: {
        label: `review gate !${IID}`,
        headline: `Your review of !${IID} is ready`,
        summary: 'Pick what to post',
      },
      origin: { surface: 'board', tabId: 'tab-1' },
    });
  });

  test('a GitHub PR gate names the row #<n> in its label and headline', async () => {
    const ghUrl = 'https://github.com/acme/webapp/pull/4103';
    const ghPath = mintHandle('review', ghUrl, dir);
    insertAgentState(
      'review',
      ghUrl,
      4103,
      {
        mrUrl: ghUrl,
        iid: 4103,
        status: 'reviewing',
        startedAt: 1,
        updatedAt: 1,
      },
      ghPath,
      db
    );
    const { io, calls } = fakeIo();

    await gateOpen(ghPath, 'review-post', JSON.stringify(QUESTIONS), io);

    expect(calls.gateAsk[0]!.meta).toEqual({
      label: 'review gate #4103',
      headline: 'Your review of #4103 is ready',
      summary: 'Pick what to post',
    });
  });

  test('persists the returned gateId and gateKind onto review state, leaving other fields untouched', async () => {
    const { io } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'gate-xyz',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });

    await gateOpen(statePath, 'review-post', JSON.stringify(QUESTIONS), io);

    const state = readState();
    expect(state.gateId).toBe('gate-xyz');
    expect(state.gateKind).toBe('review-post');
    expect(state.mrUrl).toBe(MR_URL);
    expect(state.status).toBe('reviewing');
    expect(state.agentId).toBe('agent-1');
  });

  test('malformed --questions JSON throws rather than calling the facility', async () => {
    const { io, calls } = fakeIo();

    await expect(
      gateOpen(statePath, 'review-post', '{ not valid json', io)
    ).rejects.toThrow();

    expect(calls.gateAsk.length).toBe(0);
  });

  test('an unrecognized kind throws rather than calling the facility', async () => {
    const { io, calls } = fakeIo();

    await expect(
      gateOpen(statePath, 'mystery-kind', JSON.stringify(QUESTIONS), io)
    ).rejects.toThrow(/unrecognized kind/);

    expect(calls.gateAsk.length).toBe(0);
  });

  test('a facility failure throws loudly instead of writing a gateId', async () => {
    const { io } = fakeIo({
      openResult: { ok: false, error: 'daemon unreachable' },
    });

    await expect(
      gateOpen(statePath, 'review-post', JSON.stringify(QUESTIONS), io)
    ).rejects.toThrow(/daemon unreachable/);
    expect(readState().gateId).toBeUndefined();
  });

  test('gateId survives an interleaving reviewing-status write (the merge-list trap)', async () => {
    const { io } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'gate-survives',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });
    const { writeReviewState } = await import('../review-state.ts');

    await gateOpen(statePath, 'review-post', JSON.stringify(QUESTIONS), io);
    expect(readState().gateId).toBe('gate-survives');

    // An unrelated status write (e.g. a resume) that doesn't mention gateId
    // must not clobber it -- gateId has to be on writeReviewState's explicit
    // merge-field list, not just settable by the one call that minted it.
    writeReviewState(
      statePath,
      { status: 'reviewing', paneId: 'pane-2' },
      Date.now(),
      db
    );
    expect(readState().gateId).toBe('gate-survives');

    const { io: waitIo, calls: waitCalls } = fakeIo({
      waitResults: [
        {
          ok: true,
          data: {
            status: 'answered',
            row: gateRow({
              id: 'gate-survives',
              status: 'answered',
              answer: {
                answers: { tiers: ['nit'], outcome: 'comment' },
                by: 'board-ui',
                answeredAt: 9000,
              },
            }),
          },
        },
      ],
    });
    const result = await gateWait(statePath, waitIo);

    expect(waitCalls.gateWait[0]!.id).toBe('gate-survives');
    expect(result).toEqual({
      status: 'answered',
      answers: { tiers: ['nit'], outcome: 'comment' },
      by: 'board-ui',
      answeredAt: 9000,
    });
  });

  test('ingests a sibling report on open, so a mid-gate hold can already serve it', async () => {
    const reportPath = reportPathForHandle(statePath);
    mkdirSync(dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, '# review\n\nlgtm');
    const { io } = fakeIo();

    await gateOpen(statePath, 'review-post', JSON.stringify(QUESTIONS), io);

    const row = readByHandle(statePath, db) as ReviewState;
    expect(row.reportReady).toBe(true);
    const { readReviewReport } = await import('../review-state.ts');
    expect(readReviewReport(MR_URL, db)).toContain('lgtm');
  });
});

describe('gateOpen: a plain review gate over a structured report', () => {
  const FINDING = {
    id: 'f1',
    tier: 'Minor',
    title: 'Comment names the wrong helper',
    body: 'The comment still names the old helper.',
  };
  const REPORT = {
    version: 3,
    summary: { readiness: 'with-fixes', reasoning: 'One note.' },
    findings: [FINDING],
  };
  const OUTCOME = {
    id: 'outcome',
    label: 'Verdict',
    multi: false,
    options: ['approve', 'comment'],
  };
  const PLAIN = [
    {
      id: 'findings-1',
      label: 'Post which findings?',
      multi: true,
      options: [
        { value: 'f1', label: '[Minor] Comment names the wrong helper' },
      ],
    },
    OUTCOME,
  ];
  const FITTED = [
    {
      ...PLAIN[0],
      context: JSON.stringify({
        'gate-ctx': 'findings@1',
        findings: [
          {
            id: 'f1',
            severity: 'minor',
            title: FINDING.title,
            body: FINDING.body,
          },
        ],
      }),
    },
    OUTCOME,
  ];
  const reviewCtx = (extra: object = {}) =>
    JSON.stringify({
      'gate-ctx': 'review@1',
      readiness: 'with-fixes',
      summary: 'One note.',
      findings: { minor: 1 },
      ...extra,
    });
  const RUN_START = 1_700_000_000_000;

  /** The report json sits at the handle's own path (see readReviewReportJson). */
  function writeReport(report: unknown, writtenAt = RUN_START + 60_000): void {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(
      statePath,
      typeof report === 'string' ? report : JSON.stringify(report)
    );
    utimesSync(statePath, writtenAt / 1000, writtenAt / 1000);
  }

  function writeMarkdown(text: string): void {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(reportPathForHandle(statePath), text);
  }

  beforeEach(() => {
    db.run('DELETE FROM agent_states');
    writeState({ runStartedAt: RUN_START });
    writeMarkdown('# review\n\nreview-run: run-1\n');
  });

  interface Extras {
    context?: string;
    plainReason?: string;
    noRunReason?: string;
  }

  async function refused(
    questions: unknown,
    extras: Extras = {},
    run: RtResponse<RunDetail> = { ok: true, data: {} as RunDetail }
  ): Promise<string> {
    const { io, calls } = fakeIo({ runResult: run });
    const err = await gateOpen(
      statePath,
      'review-post',
      JSON.stringify(questions),
      io,
      extras
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GateRefused);
    expect(calls.gateAsk).toEqual([]);
    expect(readState().gateId).toBeUndefined();
    return (err as Error).message;
  }

  async function opened(
    questions: unknown,
    extras: Extras = {},
    kind = 'review-post',
    run?: RtResponse<RunDetail>
  ): Promise<Commands['gate:ask']['payload']> {
    const { io, calls } = fakeIo({ runResult: run });
    await gateOpen(statePath, kind, JSON.stringify(questions), io, extras);
    return calls.gateAsk[0]!;
  }

  test('hand-built questions are refused, naming the skipped step and the flag', async () => {
    writeReport(REPORT);
    const message = await refused(PLAIN, { context: 'Ready with fixes' });
    expect(message).toContain('review-source.sh');
    expect(message).toContain('gate_open');
    expect(message).toContain('handBack');
    expect(message).toContain('--plain-reason');
  });

  test('tier questions over a structured report are refused too', async () => {
    writeReport(REPORT);
    await refused(QUESTIONS);
  });

  test('a clean structured report still needs its review@1 context', async () => {
    writeReport({ ...REPORT, findings: [] });
    await refused([OUTCOME], { context: 'Ready to merge' });
  });

  test('review@1 over a findings question with no findings@1 is refused', async () => {
    writeReport(REPORT);
    await refused(PLAIN, { context: reviewCtx() });
  });

  test('review@1 with the findings questions left out is refused', async () => {
    writeReport(REPORT);
    await refused([OUTCOME], { context: reviewCtx() });
  });

  test('a fitted open goes through as it is', async () => {
    writeReport(REPORT);
    const context = reviewCtx();
    const payload = await opened(FITTED, { context });
    expect(payload.context).toBe(context);
    expect(payload.questions).toEqual(FITTED as never);
  });

  test('a clean fitted open goes through', async () => {
    writeReport({ ...REPORT, findings: [] });
    await opened([OUTCOME], { context: reviewCtx({ findings: {} }) });
  });

  test('a re-review whose fitted open carries only threads goes through', async () => {
    writeReport({ ...REPORT, findings: [], threads: [{ discussionId: 'd1' }] });
    const thread = {
      id: 'thread-1',
      label: 'a.ts:1',
      multi: true,
      context: JSON.stringify({ 'gate-ctx': 'carryover@1', thread: 'd1' }),
      options: ['post:d1', 'resolve:d1'],
    };
    await opened([thread, OUTCOME], {
      context: reviewCtx({ findings: {}, re_review: true, round: 2 }),
    });
  });

  test('a stated reason opens the plain gate and heads its context', async () => {
    writeReport(REPORT);
    const payload = await opened(PLAIN, {
      context: 'Ready with fixes',
      plainReason: ' review-source.sh exit 2: cannot read extras ',
    });
    expect(payload.context).toBe(
      'Plain gate: review-source.sh exit 2: cannot read extras\n\nReady with fixes'
    );
  });

  test('a stated reason stands alone when the gate has no context', async () => {
    writeReport(REPORT);
    const payload = await opened(PLAIN, { plainReason: 'gate_open refused' });
    expect(payload.context).toBe('Plain gate: gate_open refused');
  });

  test('a blank reason is no reason', async () => {
    writeReport(REPORT);
    await refused(PLAIN, { plainReason: '  ' });
  });

  test('a reason never touches a fitted open', async () => {
    writeReport(REPORT);
    const context = reviewCtx();
    const payload = await opened(FITTED, { context, plainReason: 'unneeded' });
    expect(payload.context).toBe(context);
  });

  test.each<[string, unknown]>([
    ['no report json', null],
    ['unparseable json', '{ nope'],
    ['a legacy report with no version', { ...REPORT, version: undefined }],
  ])('%s still opens a plain gate', async (_name, report) => {
    if (report !== null) writeReport(report);
    await opened(PLAIN);
  });

  test('a versioned report with malformed findings still needs the fitted context and the run', async () => {
    writeReport({ ...REPORT, findings: 'x' });
    writeMarkdown('# review\n');
    const message = await refused(QUESTIONS);
    expect(message).toContain('review-source.sh');
    expect(message).toContain('run_enter');
  });

  test('a stated reason opens the plain gate over malformed findings', async () => {
    writeReport({ ...REPORT, findings: 'x' });
    const payload = await opened(QUESTIONS, {
      plainReason: 'review-source.sh exit 1: findings: required array',
    });
    expect(payload.context).toBe(
      'Plain gate: review-source.sh exit 1: findings: required array'
    );
  });

  test('a reason over a partly fitted gate flattens its review@1 context to prose', async () => {
    writeReport(REPORT);
    const payload = await opened(PLAIN, {
      context: reviewCtx(),
      plainReason: 'gate_open refused',
    });
    expect(payload.context).toStartWith('Plain gate: gate_open refused\n\n');
    expect(payload.context).toContain('One note.');
    expect(payload.context).not.toContain('gate-ctx');
  });

  test('a report json from before this run is stale, as on the generic path', async () => {
    writeReport(REPORT, RUN_START - 60_000);
    await opened(QUESTIONS);
  });

  test('other review gates are left alone', async () => {
    writeReport(REPORT);
    await opened([OUTCOME], {}, 'review-escalation');
  });

  describe('the run the review recorded', () => {
    const NOT_FOUND: RtResponse<RunDetail> = {
      ok: false,
      error: 'run not found',
    };

    test('a fitted open with no review-run line is refused, naming run_enter', async () => {
      writeReport(REPORT);
      writeMarkdown('# review\n');
      const message = await refused(FITTED, { context: reviewCtx() });
      expect(message).toContain('run_enter');
      expect(message).toContain('review-run:');
      expect(message).toContain('--no-run-reason');
      expect(message).not.toContain('review-source.sh');
    });

    test('a missing report markdown has no run either', async () => {
      writeReport(REPORT);
      rmSync(reportPathForHandle(statePath));
      await refused(FITTED, { context: reviewCtx() });
    });

    test('a review-run line naming no known run is refused', async () => {
      writeReport(REPORT);
      const message = await refused(
        FITTED,
        { context: reviewCtx() },
        NOT_FOUND
      );
      expect(message).toContain('run_enter');
    });

    test('the last review-run line is the one that is checked', async () => {
      writeReport(REPORT);
      writeMarkdown('review-run: run-old\n\nreview-run: run-2\n');
      const { io, calls } = fakeIo();
      await gateOpen(statePath, 'review-post', JSON.stringify(FITTED), io, {
        context: reviewCtx(),
      });
      expect(calls.getRun).toEqual(['run-2']);
    });

    test('a daemon that cannot answer is not taken for a missing run', async () => {
      writeReport(REPORT);
      await opened(FITTED, { context: reviewCtx() }, 'review-post', {
        ok: false,
        error: 'timeout',
      });
    });

    test('a plain gate with no run names both missing pieces at once', async () => {
      writeReport(REPORT);
      writeMarkdown('# review\n');
      const message = await refused(PLAIN);
      expect(message).toContain('review-source.sh');
      expect(message).toContain('run_enter');
    });

    test('each piece needs its own reason', async () => {
      writeReport(REPORT);
      writeMarkdown('# review\n');
      expect(await refused(PLAIN, { plainReason: 'exit 2' })).not.toContain(
        'review-source.sh'
      );
      expect(await refused(PLAIN, { noRunReason: 'refused' })).not.toContain(
        'run_enter'
      );
    });

    test('a stated reason opens a fitted gate with its context untouched', async () => {
      writeReport(REPORT);
      writeMarkdown('# review\n');
      const context = reviewCtx();
      const payload = await opened(FITTED, {
        context,
        noRunReason: 'run_enter: flags refused',
      });
      expect(payload.context).toBe(context);
    });

    test('a blank reason is no reason', async () => {
      writeReport(REPORT);
      writeMarkdown('# review\n');
      await refused(FITTED, { context: reviewCtx(), noRunReason: ' ' });
    });

    test('a review with no structured report needs no run', async () => {
      writeMarkdown('# review\n');
      await opened(QUESTIONS);
    });
  });
});

describe('gate verbs: stale pre-upgrade handle', () => {
  test('open/wait/answer fail loudly instead of creating a stray db at a foreign root', async () => {
    const staleRoot = mkdtempSync(join(tmpdir(), 'gv-stale-'));
    const staleHandle = mintHandle('review', MR_URL, staleRoot);
    const { io } = fakeIo();

    await expect(
      gateOpen(staleHandle, 'review-post', JSON.stringify(QUESTIONS), io)
    ).rejects.toThrow(/stale pre-upgrade handle\?/);
    await expect(gateWait(staleHandle, io)).rejects.toThrow(
      /stale pre-upgrade handle\?/
    );
    await expect(
      gateAnswer(staleHandle, JSON.stringify({}), 'pane', io)
    ).rejects.toThrow(/stale pre-upgrade handle\?/);

    rmSync(staleRoot, { recursive: true, force: true });
  });
});

describe("gateOpen: label and writer by kind's domain", () => {
  test("a respond-plan open labels 'respond gate !<iid>' and persists gateId/gateKind onto respond state", async () => {
    const respondPath = mintHandle('respond', MR_URL, dir);
    insertAgentState(
      'respond',
      MR_URL,
      IID,
      {
        mrUrl: MR_URL,
        iid: IID,
        status: 'implementing',
        agentId: 'agent-1',
        startedAt: 1,
        updatedAt: 1,
      },
      respondPath,
      db
    );
    const { io, calls } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'gate-respond',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });

    const gateId = (
      await gateOpen(respondPath, 'respond-plan', JSON.stringify(QUESTIONS), io)
    ).gateId;

    expect(gateId).toBe('gate-respond');
    expect(calls.gateAsk[0]!.meta).toEqual({
      label: `respond gate !${IID}`,
      headline: `Replies on !${IID} need you`,
      summary: '2 review threads waiting on your call',
    });
    const respondState = readByHandle(respondPath, db) as RespondState;
    expect(respondState.gateId).toBe('gate-respond');
    expect(respondState.gateKind).toBe('respond-plan');
    expect(respondState.status).toBe('implementing');
    // The respond-only fields on the row before this open must survive the
    // write untouched -- proof gateOpen went through writeRespondState's own
    // merge list, not a review-shaped one that would silently drop them.
    expect(respondState.agentId).toBe('agent-1');
  });

  test("a doctor-escalation open labels 'doctor gate !<iid>' and persists gateId/gateKind onto doctor state", async () => {
    const doctorPath = mintHandle('doctor', MR_URL, dir);
    insertAgentState(
      'doctor',
      MR_URL,
      IID,
      {
        mrUrl: MR_URL,
        iid: IID,
        status: 'fixing',
        origin: 'manual',
        startedAt: 1,
        updatedAt: 1,
      },
      doctorPath,
      db
    );
    const { io, calls } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'gate-doctor',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });

    const gateId = (
      await gateOpen(
        doctorPath,
        'doctor-escalation',
        JSON.stringify(QUESTIONS),
        io
      )
    ).gateId;

    expect(gateId).toBe('gate-doctor');
    expect(calls.gateAsk[0]!.meta).toEqual({
      label: `doctor gate !${IID}`,
      headline: `!${IID} needs your call`,
      summary: 'Waiting on your decision',
    });
    const doctorState = readByHandle(doctorPath, db) as DoctorState;
    expect(doctorState.gateId).toBe('gate-doctor');
    expect(doctorState.gateKind).toBe('doctor-escalation');
    expect(doctorState.status).toBe('fixing');
    expect(doctorState.origin).toBe('manual');
    expect(doctorState.gateOpenedAt).toBe(doctorState.updatedAt);
  });
});

describe('gateWait', () => {
  test('returns the answer once the facility reports answered', async () => {
    writeState({ gateId: 'gate-42' });
    const { io, calls } = fakeIo({
      waitResults: [
        {
          ok: true,
          data: {
            status: 'answered',
            row: gateRow({
              id: 'gate-42',
              status: 'answered',
              answer: {
                answers: { tiers: [], outcome: 'approve' },
                by: 'board-ui',
                answeredAt: 3000,
              },
            }),
          },
        },
      ],
    });

    const result = await gateWait(statePath, io);

    expect(result).toEqual({
      status: 'answered',
      answers: { tiers: [], outcome: 'approve' },
      by: 'board-ui',
      answeredAt: 3000,
    });
    expect(calls.gateWait.length).toBe(1);
    expect(calls.gateWait[0]!.id).toBe('gate-42');
  });

  test('registry-status-first: an already-answered gate returns on the first call, no extra looping', async () => {
    writeState({ gateId: 'gate-preanswered' });
    const { io, calls } = fakeIo({
      waitResults: [
        {
          ok: true,
          data: {
            status: 'answered',
            row: gateRow({
              id: 'gate-preanswered',
              status: 'answered',
              answer: {
                answers: { tiers: ['must-fix'], outcome: 'comment' },
                by: 'board-ui',
                answeredAt: 2000,
              },
            }),
          },
        },
      ],
    });

    const result = await gateWait(statePath, io);

    expect(result).toEqual({
      status: 'answered',
      answers: { tiers: ['must-fix'], outcome: 'comment' },
      by: 'board-ui',
      answeredAt: 2000,
    });
    expect(calls.gateWait.length).toBe(1);
  });

  test('a timeout re-enters the wait until an answer lands', async () => {
    writeState({ gateId: 'gate-looped' });
    const { io, calls } = fakeIo({
      waitResults: [
        { ok: true, data: { status: 'timeout' } },
        { ok: true, data: { status: 'timeout' } },
        {
          ok: true,
          data: {
            status: 'answered',
            row: gateRow({
              id: 'gate-looped',
              status: 'answered',
              answer: {
                answers: { tiers: ['nit'], outcome: 'comment' },
                by: 'board-ui',
                answeredAt: 4000,
              },
            }),
          },
        },
      ],
    });

    const result = await gateWait(statePath, io);

    expect(result).toEqual({
      status: 'answered',
      answers: { tiers: ['nit'], outcome: 'comment' },
      by: 'board-ui',
      answeredAt: 4000,
    });
    expect(calls.gateWait.length).toBe(3);
    expect(calls.gateWait.every(p => p.id === 'gate-looped')).toBe(true);
  });

  test('timeouts past the bounded window return pending instead of looping forever', async () => {
    writeState({ gateId: 'gate-slow' });
    const { io, calls } = fakeIo({
      waitResults: [{ ok: true, data: { status: 'timeout' } }],
      msPerWait: 40_000,
    });

    const result = await gateWait(statePath, io, 90_000);

    expect(result).toEqual({ status: 'pending' });
    // 40s + 40s < 90s deadline, third call crosses it: exactly 3 re-entries.
    expect(calls.gateWait.length).toBe(3);
    // The remaining budget rides into each facility poll, so a single
    // long-poll can never overshoot the window.
    expect(calls.gateWait.map(p => p.waitMs)).toEqual([90_000, 50_000, 10_000]);
  });

  test('a custom max window bounds the wait', async () => {
    writeState({ gateId: 'gate-quick-window' });
    const { io, calls } = fakeIo({
      waitResults: [{ ok: true, data: { status: 'timeout' } }],
      msPerWait: 30_000,
    });

    const result = await gateWait(statePath, io, 25_000);

    expect(result).toEqual({ status: 'pending' });
    expect(calls.gateWait.length).toBe(1);
    expect(calls.gateWait[0]!.waitMs).toBe(25_000);
  });

  test('sessionId flows into the gate:wait payload when the caller passes one', async () => {
    writeState({ gateId: 'gate-with-session' });
    const { io, calls } = fakeIo({
      waitResults: [
        {
          ok: true,
          data: {
            status: 'answered',
            row: gateRow({
              id: 'gate-with-session',
              status: 'answered',
              answer: {
                answers: { tiers: [], outcome: 'approve' },
                by: 'board-ui',
                answeredAt: 1000,
              },
            }),
          },
        },
      ],
    });

    await gateWait(statePath, io, undefined, { sessionId: 'session-abc' });

    expect(calls.gateWait[0]!.sessionId).toBe('session-abc');
  });

  test('sessionId is absent from the gate:wait payload when the caller passes none', async () => {
    writeState({ gateId: 'gate-no-session' });
    const { io, calls } = fakeIo({
      waitResults: [
        {
          ok: true,
          data: {
            status: 'answered',
            row: gateRow({
              id: 'gate-no-session',
              status: 'answered',
              answer: {
                answers: { tiers: [], outcome: 'approve' },
                by: 'board-ui',
                answeredAt: 1000,
              },
            }),
          },
        },
      ],
    });

    await gateWait(statePath, io);

    expect(calls.gateWait[0]!.sessionId).toBeUndefined();
  });

  test('parseWaitMaxMs: absent defaults, valid parses, junk and bare flags reject', () => {
    expect(parseWaitMaxMs([])).toBeUndefined();
    expect(parseWaitMaxMs(['--max-ms', '30000'])).toBe(30_000);
    expect(parseWaitMaxMs(['--max-ms=45000'])).toBe(45_000);
    for (const argv of [
      ['--max-ms', 'abc'],
      ['--max-ms', 'Infinity'],
      ['--max-ms', '-5'],
      ['--max-ms', '0'],
      ['--max-ms'],
      ['--max-ms='],
    ]) {
      expect(() => parseWaitMaxMs(argv)).toThrow('finite positive');
    }
  });

  test('a closed gate surfaces as a clean terminal error instead of hanging', async () => {
    writeState({ gateId: 'gate-closed' });
    const { io } = fakeIo({
      waitResults: [
        {
          ok: true,
          data: {
            status: 'closed',
            row: gateRow({
              id: 'gate-closed',
              status: 'closed',
              closedReason: 'superseded',
            }),
          },
        },
      ],
    });

    await expect(gateWait(statePath, io)).rejects.toThrow(/closed/);
  });

  test('a facility failure fails loudly instead of treating it as absence', async () => {
    writeState({ gateId: 'gate-fail' });
    const { io } = fakeIo({
      waitResults: [{ ok: false, error: 'daemon unreachable' }],
    });

    await expect(gateWait(statePath, io)).rejects.toThrow(/daemon unreachable/);
  });

  test('no gateId on review state throws rather than waiting on nothing', async () => {
    const { io } = fakeIo();

    await expect(gateWait(statePath, io)).rejects.toThrow(/no gate open/);
  });
});

describe('gateAnswer', () => {
  test('calls gate:answer with by: pane and reports no conflict on a clean win', async () => {
    writeState({ gateId: 'gate-pane' });
    const { io, calls } = fakeIo({
      answerResult: {
        ok: true,
        data: {
          row: gateRow({
            id: 'gate-pane',
            status: 'answered',
            answer: {
              answers: { tiers: ['must-fix'], outcome: 'approve' },
              by: 'pane',
              answeredAt: 6000,
            },
          }),
        },
      },
    });

    const result = await gateAnswer(
      statePath,
      JSON.stringify({ tiers: ['must-fix'], outcome: 'approve' }),
      'pane',
      io
    );

    expect(calls.gateAnswer.length).toBe(1);
    expect(calls.gateAnswer[0]).toEqual({
      id: 'gate-pane',
      answers: { tiers: ['must-fix'], outcome: 'approve' },
      by: 'pane',
    });
    expect(result).toEqual({
      conflict: false,
      answers: { tiers: ['must-fix'], outcome: 'approve' },
      by: 'pane',
      answeredAt: 6000,
    });
  });

  test("a CAS-lost answer reports conflict and returns the winning row's answer, not the loser's", async () => {
    writeState({ gateId: 'gate-race' });
    const { io } = fakeIo({
      answerResult: {
        ok: true,
        data: {
          conflict: true,
          row: gateRow({
            id: 'gate-race',
            status: 'answered',
            answer: {
              answers: { tiers: [], outcome: 'comment' },
              by: 'board-ui',
              answeredAt: 5500,
            },
          }),
        },
      },
    });

    const result = await gateAnswer(
      statePath,
      JSON.stringify({ tiers: ['must-fix'], outcome: 'approve' }),
      'pane',
      io
    );

    expect(result).toEqual({
      conflict: true,
      answers: { tiers: [], outcome: 'comment' },
      by: 'board-ui',
      answeredAt: 5500,
    });
  });

  test('no gateId on review state throws rather than answering nothing', async () => {
    const { io } = fakeIo();

    await expect(
      gateAnswer(statePath, JSON.stringify({}), 'pane', io)
    ).rejects.toThrow(/no gate open/);
  });
});

describe('gateOpen W4 (origin, nudge, presentation, context)', () => {
  const FORM_QUESTIONS = JSON.stringify([
    {
      id: 'outcome',
      label: 'Outcome?',
      multi: false,
      options: ['comment', 'approve'],
    },
  ]);
  const OVER_CAP_QUESTIONS = JSON.stringify([
    {
      id: 'threads-1',
      label: 'Threads',
      multi: true,
      options: ['a', 'b', 'c', 'd', 'e'],
    },
  ]);

  function stateWithPane(
    dir: string,
    db: Database,
    lane: 'review' | 'respond' = 'review'
  ): string {
    const statePath = mintHandle(lane, MR_URL, dir);
    insertAgentState(
      lane,
      MR_URL,
      IID,
      {
        mrUrl: MR_URL,
        iid: IID,
        status: lane === 'review' ? 'reviewing' : 'drafting',
        paneId: 'pane-3',
        tabId: 'tab-3',
        startedAt: 1,
        updatedAt: 1,
      },
      statePath,
      db
    );
    return statePath;
  }

  test("origin, paneId and context reach the payload, the session never does, so the gate parks for the board; result.presentation is the facility's", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-verbs-w4-'));
    const db = openStateDb(dbPathForRoot(dir), 'cli');
    const { io, calls } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'g1',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });
    const result = await gateOpen(
      stateWithPane(dir, db),
      'review-post',
      FORM_QUESTIONS,
      io,
      {
        worktree: '/tmp/wt',
        context: 'tier counts',
      }
    );
    expect(result).toEqual({ gateId: 'g1', presentation: 'form' });
    const payload = calls.gateAsk[0]!;
    expect(payload.origin).toEqual({
      surface: 'board',
      tabId: 'tab-3',
      worktree: '/tmp/wt',
    });
    expect(payload.paneId).toBe('pane-3');
    expect(payload.sessionId).toBeUndefined();
    expect(payload.context).toBe('tier counts');
    rmSync(dir, { recursive: true, force: true });
  });

  test('over the option cap: the result presentation is whatever the facility returns, not locally computed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-verbs-w4-'));
    const db = openStateDb(dbPathForRoot(dir), 'cli');
    const { io } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'g2',
          presentation: 'wait',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });
    const result = await gateOpen(
      stateWithPane(dir, db, 'respond'),
      'respond-plan',
      OVER_CAP_QUESTIONS,
      io,
      {
        worktree: '/tmp/wt',
      }
    );
    expect(result.presentation).toBe('wait');
    rmSync(dir, { recursive: true, force: true });
  });

  test('a 40,000-byte context is sent verbatim with no warning, and the open still succeeds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-verbs-w4-'));
    const db = openStateDb(dbPathForRoot(dir), 'cli');
    const oversized = 'x'.repeat(40_000);
    const warn = spyOn(console, 'error').mockImplementation(() => {});
    const { io, calls } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'g3',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });
    await gateOpen(stateWithPane(dir, db), 'review-post', FORM_QUESTIONS, io, {
      context: oversized,
    });
    expect(calls.gateAsk[0]!.context).toBe(oversized);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('gateOpen result', () => {
  const QS = JSON.stringify([
    {
      id: 'outcome',
      label: 'Outcome?',
      multi: false,
      options: ['comment', 'approve'],
    },
  ]);

  async function openWith(data: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), 'gate-verbs-omitted-'));
    const db = openStateDb(dbPathForRoot(dir), 'cli');
    const handle = mintHandle('respond', MR_URL, dir);
    insertAgentState(
      'respond',
      MR_URL,
      IID,
      {
        mrUrl: MR_URL,
        iid: IID,
        status: 'triaging',
        startedAt: 1,
        updatedAt: 1,
      },
      handle,
      db
    );
    const { io } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'g-om',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
          ...data,
        },
      },
    });
    const result = await gateOpen(handle, 'respond-plan', QS, io);
    rmSync(dir, { recursive: true, force: true });
    return result;
  }

  test('a daemon that kept the contexts adds nothing', async () => {
    const result = await openWith({});
    expect(JSON.stringify(result)).toBe(
      '{"gateId":"g-om","presentation":"form"}'
    );
  });
});

describe('bin/gate.ts malformed --questions', () => {
  test('exits nonzero with a stderr message, without ever reaching the facility', async () => {
    const proc = Bun.spawn(
      [
        statusBinPath(),
        'gate',
        'open',
        statePath,
        '--kind',
        'review-post',
        '--questions',
        '{ not valid json',
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    const code = await proc.exited;
    expect(code).not.toBe(0);
    const stderr = await new Response(proc.stderr).text();
    expect(stderr.length).toBeGreaterThan(0);
  });
});

describe('readGateOpenFile', () => {
  const write = (body: string) => {
    const file = join(dir, 'open.json');
    writeFileSync(file, body);
    return file;
  };

  test('reads a question set over 1 MB and its context whole', () => {
    const questions = Array.from({ length: 40 }, (_, i) => ({
      ...QUESTIONS[0]!,
      id: `findings-${i}`,
      context: 'x'.repeat(30_000),
    }));
    const context = 'c'.repeat(50_000);
    const file = write(JSON.stringify({ context, questions }));
    const open = readGateOpenFile(file);
    expect(open.questionsJson.length).toBeGreaterThan(1_048_576);
    expect(JSON.parse(open.questionsJson)).toEqual(questions);
    expect(open.context).toBe(context);
  });

  test('a file with no context leaves context undefined', () => {
    const open = readGateOpenFile(
      write(JSON.stringify({ questions: QUESTIONS }))
    );
    expect(open.context).toBeUndefined();
    expect(JSON.parse(open.questionsJson)).toEqual(QUESTIONS);
  });

  test('refuses a file that is not a gate open', () => {
    expect(() => readGateOpenFile(write('not json'))).toThrow();
    expect(() => readGateOpenFile(write('{"context":"c"}'))).toThrow(
      /questions/
    );
    expect(() =>
      readGateOpenFile(write(JSON.stringify({ context: 1, questions: [] })))
    ).toThrow(/context/);
  });
});

describe('bin/gate.ts --open-file', () => {
  test('a gate over 1 MB reaches the daemon whole through the file', async () => {
    const questions = Array.from({ length: 40 }, (_, i) => ({
      ...QUESTIONS[0]!,
      id: `findings-${i}`,
      context: 'x'.repeat(30_000),
    }));
    const file = join(dir, 'big-open.json');
    writeFileSync(file, JSON.stringify({ context: 'c', questions }));
    // A short path: macOS caps a unix socket path at 104 bytes.
    const sockDir = mkdtempSync('/tmp/gvs-');
    const sock = join(sockDir, 'rt.sock');
    const received: Array<Record<string, unknown>> = [];
    const daemon = Bun.serve({
      unix: sock,
      maxRequestBodySize: 16 * 1024 * 1024,
      async fetch(req) {
        received.push((await req.json()) as Record<string, unknown>);
        return Response.json({
          ok: true,
          data: { id: 'g-big', presentation: 'form' },
        });
      },
    });
    try {
      const proc = Bun.spawn(
        [
          statusBinPath(),
          'gate',
          'open',
          statePath,
          '--kind',
          'review-post',
          '--open-file',
          file,
        ],
        {
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, RT_DAEMON_SOCK: sock },
        }
      );
      const code = await proc.exited;
      expect(await new Response(proc.stderr).text()).toBe('');
      expect(code).toBe(0);
      expect(JSON.parse(await new Response(proc.stdout).text())).toEqual({
        gateId: 'g-big',
        presentation: 'form',
      });
      expect(received).toHaveLength(1);
      expect(JSON.stringify(received[0]!.questions).length).toBeGreaterThan(
        1_048_576
      );
      expect(received[0]!.questions).toEqual(questions);
      expect(received[0]!.context).toBe('c');
    } finally {
      await daemon.stop(true);
      rmSync(sockDir, { recursive: true, force: true });
    }
  });

  test('refuses --open-file alongside --questions', async () => {
    const proc = Bun.spawn(
      [
        statusBinPath(),
        'gate',
        'open',
        statePath,
        '--kind',
        'review-post',
        '--open-file',
        join(dir, 'x.json'),
        '--questions',
        '[]',
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toContain(
      'usage: gate open'
    );
  });
});

describe('bin/gate.ts missing --kind', () => {
  test('exits nonzero with a usage message, without ever reaching the facility', async () => {
    const proc = Bun.spawn(
      [
        statusBinPath(),
        'gate',
        'open',
        statePath,
        '--questions',
        JSON.stringify(QUESTIONS),
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    const code = await proc.exited;
    expect(code).not.toBe(0);
    const stderr = await new Response(proc.stderr).text();
    expect(stderr).toContain('usage: gate open');
    expect(stderr).toContain('--kind');
  });
});

describe('presentation parity (BOARD-31)', () => {
  // The CLI's gate open command prints exactly `JSON.stringify` of gateOpen's
  // return value; the two spawn suites above only cover failure paths, and a
  // success-path spawn would hit the real live rt daemon on this machine, so
  // these assert JSON.stringify(result) directly instead.

  // Computes the returned presentation from the SAME rt-client rule the real
  // daemon runs, over the paneId/sessionId/questions the payload actually
  // carries -- a hard-coded 'form'/'wait' literal here would make the option
  // counts inert, since gateOpen only relays whatever `io.gateAsk` returns.
  function fakeIoWithRealPresentation(id: string): {
    io: GateVerbIo;
    calls: FakeIoCalls;
  } {
    const calls: FakeIoCalls = {
      gateAsk: [],
      gateWait: [],
      gateAnswer: [],
      getRun: [],
    };
    const io: GateVerbIo = {
      gateClose: async () => ({ ok: true, data: { ok: true } }),
      now: () => 0,
      getRun: async () => ({ ok: true, data: {} as RunDetail }),
      gateAsk: async payload => {
        calls.gateAsk.push(payload);
        return {
          ok: true,
          data: {
            id,
            presentation: gatePresentation({
              paneId: payload.paneId,
              sessionId: payload.sessionId,
              questions: payload.questions,
            }),
            boardOnly: false,
            subject: `mr:${MR_URL}`,
            supersededId: null,
          },
        };
      },
      gateWait: async () => {
        throw new Error('not used in presentation parity tests');
      },
      gateAnswer: async () => {
        throw new Error('not used in presentation parity tests');
      },
    };
    return { io, calls };
  }

  test('a board gate parks: with every option count at or under 4 it still yields wait, since no session rides the ask', async () => {
    const { io } = fakeIoWithRealPresentation('gate-1');

    const result = await gateOpen(
      statePath,
      'review-post',
      JSON.stringify(QUESTIONS),
      io
    );

    expect(JSON.stringify(result)).toBe(
      '{"gateId":"gate-1","presentation":"wait"}'
    );
  });

  test('unchanged: a question with 5 options yields wait', async () => {
    const fiveOptionQuestions = JSON.stringify([
      {
        id: 'threads',
        label: 'Threads',
        multi: true,
        options: ['a', 'b', 'c', 'd', 'e'],
      },
    ]);
    const { io } = fakeIoWithRealPresentation('gate-2');

    const result = await gateOpen(
      statePath,
      'review-post',
      fiveOptionQuestions,
      io,
      {}
    );

    expect(JSON.stringify(result)).toBe(
      '{"gateId":"gate-2","presentation":"wait"}'
    );
  });

  test('delta 1: missing paneId and sessionId now opens as wait instead of the old form-guard refusal', async () => {
    const noPaneDir = mkdtempSync(join(tmpdir(), 'gate-verbs-parity-'));
    const noPaneDb = openStateDb(dbPathForRoot(noPaneDir), 'cli');
    const noPaneState = mintHandle('review', MR_URL, noPaneDir);
    insertAgentState(
      'review',
      MR_URL,
      IID,
      {
        mrUrl: MR_URL,
        iid: IID,
        status: 'reviewing',
        startedAt: 1,
        updatedAt: 1,
      },
      noPaneState,
      noPaneDb
    );
    const { io, calls } = fakeIoWithRealPresentation('gate-wait-only');

    const result = await gateOpen(
      noPaneState,
      'review-post',
      JSON.stringify(QUESTIONS),
      io
    );

    expect(calls.gateAsk[0]!.paneId).toBeUndefined();
    expect(calls.gateAsk[0]!.sessionId).toBeUndefined();
    expect(JSON.stringify(result)).toBe(
      '{"gateId":"gate-wait-only","presentation":"wait"}'
    );

    rmSync(noPaneDir, { recursive: true, force: true });
  });

  test('delta 3: paneId set but no sessionId still opens as wait, the realistic case where CLAUDE_CODE_SESSION_ID is unset', async () => {
    const panedDir = mkdtempSync(join(tmpdir(), 'gate-verbs-parity-'));
    const panedDb = openStateDb(dbPathForRoot(panedDir), 'cli');
    const panedState = mintHandle('review', MR_URL, panedDir);
    insertAgentState(
      'review',
      MR_URL,
      IID,
      {
        mrUrl: MR_URL,
        iid: IID,
        status: 'reviewing',
        startedAt: 1,
        updatedAt: 1,
        paneId: 'pane-1',
      },
      panedState,
      panedDb
    );
    const { io, calls } = fakeIoWithRealPresentation('gate-paned-no-session');

    const result = await gateOpen(
      panedState,
      'review-post',
      JSON.stringify(QUESTIONS),
      io
    );

    expect(calls.gateAsk[0]!.paneId).toBe('pane-1');
    expect(calls.gateAsk[0]!.sessionId).toBeUndefined();
    expect(JSON.stringify(result)).toBe(
      '{"gateId":"gate-paned-no-session","presentation":"wait"}'
    );

    rmSync(panedDir, { recursive: true, force: true });
  });

  test('delta 2: a 40,000-byte context is sent verbatim, the gate still opens, and nothing is warned', async () => {
    const oversized = 'x'.repeat(40_000);
    const { io, calls } = fakeIo({
      openResult: {
        ok: true,
        data: {
          id: 'gate-oversized',
          presentation: 'form',
          boardOnly: false,
          subject: `mr:${MR_URL}`,
          supersededId: null,
        },
      },
    });
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = await gateOpen(
        statePath,
        'review-post',
        JSON.stringify(QUESTIONS),
        io,
        { context: oversized }
      );

      expect(calls.gateAsk[0]!.context).toBe(oversized);
      expect(JSON.stringify(result)).toBe(
        '{"gateId":"gate-oversized","presentation":"form"}'
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
