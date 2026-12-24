import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { parseConfig } from '../config.ts';
import {
  readRespondStates,
  respondFilePath,
  writeRespondState,
} from '../respond-state.ts';
import {
  launchReReview,
  launchRespondAsk,
  recoverResponseLaunches,
  reviewLaunchForTab,
  type ReReviewCtx,
  type ReReviewIo,
  type RespondAskCtx,
  type RespondAskIo,
} from '../review-launch.ts';
import {
  readReviewStates,
  reviewFilePath,
  writeReviewState,
} from '../review-state.ts';
import { undoResponseLaunch } from '../state/agent-states.ts';
import { openStateDb } from '../state/db.ts';

const URL_A = 'https://gitlab.com/acme/webapp/-/merge_requests/4821';
const IID = 4821;

const SKILL = 'acme:review';

const CTX: ReReviewCtx = {
  cwd: '/repo/acme',
  repo: 'acme/webapp',
  workspaceLabel: 'reviews',
  forTab: () => ({ skill: SKILL }),
  author: 'Grace Hopper',
};

/** CTX whose every board tab (or none) resolves `pack`. */
function withPack(pack: string | undefined): ReReviewCtx {
  return { ...CTX, forTab: () => ({ skill: SKILL, pack }) };
}

const ASK_CTX: RespondAskCtx = {
  cwd: '/repo/acme',
  repo: 'acme/webapp',
  workspaceLabel: 'reviews',
  skill: SKILL,
  author: 'Grace Hopper',
};

/** Fixed skill-path resolver: none of these tests exercise --skill-path
    resolution, and the default resolver would spawn a real `claude plugin
    list` process. Always inject this. */
const fixtureSkillPath = async () => ({
  ok: true as const,
  path: '/fixture/acme/skills/board-review/SKILL.md',
});

let dir: string;
let db: Database;
let resumeCalls: Array<Record<string, unknown>>;
let legacyResumeCalls: Array<Record<string, unknown>>;
let reviewCalls: Array<Record<string, unknown>>;

/** io wired to the real state store (in a temp dir) with fake launchers, so
    the tests assert on the state files the launcher actually writes. */
function makeIo(over: Partial<ReReviewIo> = {}): ReReviewIo {
  return {
    resumeAgentPane: async opts => {
      resumeCalls.push(opts as unknown as Record<string, unknown>);
      return {
        agentId: 'agent-a',
        sessionId: 'sess-new',
        paneId: 'w1:p7',
        tabId: 'w1:t7',
        workspaceId: 'w1',
        focusedExisting: false,
      };
    },
    launchLegacyResume: async opts => {
      legacyResumeCalls.push(opts as unknown as Record<string, unknown>);
      return { tabId: 'w1:t7', workspaceId: 'w1' };
    },
    launchReview: async opts => {
      reviewCalls.push(opts as unknown as Record<string, unknown>);
      return {
        agentId: 'agent-b',
        sessionId: 'sess-fresh',
        paneId: 'w1:p9',
        tabId: 'w1:t9',
        workspaceId: 'w1',
        focusedExisting: false,
      };
    },
    reviewFilePath: mrUrl => reviewFilePath(mrUrl),
    writeReviewState: (path, patch, now) =>
      writeReviewState(path, patch, now, db),
    readReviewStates: () => readReviewStates(db),
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rl-'));
  db = openStateDb(join(dir, 'state.db'));
  resumeCalls = [];
  legacyResumeCalls = [];
  reviewCalls = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('launchReReview: agentId on file (arm i -- resumeAgentPane)', () => {
  beforeEach(() => {
    writeReviewState(
      reviewFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'done',
        sessionId: 'sess-old',
        agentId: 'agent-old',
      },
      Date.now(),
      db
    );
  });

  test('resumes through resumeAgentPane, never launchLegacyResume, with the dispatchPrompt re-review prompt', async () => {
    const res = await launchReReview(
      URL_A,
      IID,
      CTX,
      makeIo(),
      fixtureSkillPath
    );

    expect(res).toEqual({ kind: 'resumed' });
    expect(reviewCalls).toHaveLength(0);
    expect(legacyResumeCalls).toHaveLength(0);
    expect(resumeCalls).toHaveLength(1);
    expect(resumeCalls[0]).toMatchObject({
      agentId: 'agent-old',
      workspaceLabel: CTX.workspaceLabel,
      tabLabel: 'RE !4821 Grace Hopper',
    });
    const prompt = resumeCalls[0]!.prompt as string;
    expect(prompt.startsWith('/board:review ')).toBe(true);
    expect(prompt).toContain('--state');
    expect(prompt).toContain('--status-bin');
    expect(prompt).toContain('--report');
    expect(prompt).toContain('--re-review');
  });

  test('writes reviewing state, then stamps the tab/agent it landed in', async () => {
    await launchReReview(URL_A, IID, CTX, makeIo(), fixtureSkillPath);

    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('reviewing');
    expect(state?.tabId).toBe('w1:t7');
    expect(state?.workspaceId).toBe('w1');
    expect(state?.agentId).toBe('agent-a');
    expect(state?.paneId).toBe('w1:p7');
    expect(state?.sessionId).toBe('sess-old'); // untouched by this merge -- resumeAgentPane's result isn't written back onto sessionId here
  });

  test('appends the operator note to the re-review prompt', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...CTX, note: 'the schema change worries me' },
      makeIo(),
      fixtureSkillPath
    );
    expect(resumeCalls[0]!.prompt).toContain(
      '\n\nOperator note (from the human who launched this pane): the schema change worries me'
    );
  });

  test('a focusedExisting resume result leaves the state file untouched (no id overwrite)', async () => {
    const io = makeIo({
      resumeAgentPane: async opts => {
        resumeCalls.push(opts as unknown as Record<string, unknown>);
        return {
          agentId: '',
          sessionId: '',
          paneId: '',
          tabId: '',
          workspaceId: '',
          focusedExisting: true,
        };
      },
    });
    const res = await launchReReview(URL_A, IID, CTX, io, fixtureSkillPath);

    expect(res).toEqual({ kind: 'resumed' });
    const state = readReviewStates(db).get(URL_A);
    // Still the pre-existing tab/agent identity, not blanked by empty ids.
    expect(state?.agentId).toBe('agent-old');
    expect(state?.status).toBe('reviewing');
  });

  test('a thrown resume leaves the review in error', async () => {
    const io = makeIo({
      resumeAgentPane: async () => {
        throw new Error('rt agent: unreachable');
      },
    });

    const res = await launchReReview(URL_A, IID, CTX, io, fixtureSkillPath);

    expect(res.kind).toBe('error');
    expect(res).toMatchObject({ message: 'rt agent: unreachable' });
    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('error');
    expect(state?.message).toBe('rt agent: unreachable');
  });
});

describe('launchReReview: sessionId only on file, no agentId (arm ii -- launchLegacyResume)', () => {
  beforeEach(() => {
    writeReviewState(
      reviewFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'done',
        sessionId: 'sess-abc',
      },
      Date.now(),
      db
    );
  });

  test('resumes through launchLegacyResume, never resumeAgentPane, with the SAME dispatchPrompt re-review prompt', async () => {
    const res = await launchReReview(
      URL_A,
      IID,
      CTX,
      makeIo(),
      fixtureSkillPath
    );

    expect(res).toEqual({ kind: 'resumed' });
    expect(reviewCalls).toHaveLength(0);
    expect(resumeCalls).toHaveLength(0);
    expect(legacyResumeCalls).toHaveLength(1);
    expect(legacyResumeCalls[0]).toMatchObject({
      mrUrl: URL_A,
      iid: IID,
      cwd: CTX.cwd,
      repo: CTX.repo,
      workspaceLabel: CTX.workspaceLabel,
      statePath: reviewFilePath(URL_A),
      sessionId: 'sess-abc',
      workspaceKind: 'review',
      tabPrefix: 'RE',
      author: CTX.author,
    });
    const prompt = legacyResumeCalls[0]!.prompt as string;
    expect(prompt.startsWith('/board:review ')).toBe(true);
    expect(prompt).toContain('--state');
    expect(prompt).toContain('--status-bin');
    expect(prompt).toContain('--report');
    expect(prompt).toContain('--re-review');
  });

  test('writes reviewing state, then stamps the tab it landed in', async () => {
    await launchReReview(URL_A, IID, CTX, makeIo(), fixtureSkillPath);

    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('reviewing');
    expect(state?.tabId).toBe('w1:t7');
    expect(state?.workspaceId).toBe('w1');
    expect(state?.sessionId).toBe('sess-abc'); // preserved through the merge
  });

  test('appends the operator note to the re-review resume prompt', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...CTX, note: 'the schema change worries me' },
      makeIo(),
      fixtureSkillPath
    );
    expect(legacyResumeCalls[0]!.prompt).toContain(
      '\n\nOperator note (from the human who launched this pane): the schema change worries me'
    );
  });

  test('account/model/effort do not reach the legacy resume pane (plain claude)', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...CTX, account: 'matt@example.com', model: 'opus', effort: 'high' },
      makeIo(),
      fixtureSkillPath
    );
    expect(legacyResumeCalls[0]).not.toHaveProperty('account');
    expect(legacyResumeCalls[0]).not.toHaveProperty('model');
    expect(legacyResumeCalls[0]).not.toHaveProperty('effort');
  });

  test('threads claudeCommand through to the legacy resume pane', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...CTX, claudeCommand: 'cswap run 2 --' },
      makeIo(),
      fixtureSkillPath
    );
    expect(legacyResumeCalls[0]).toMatchObject({
      claudeCommand: 'cswap run 2 --',
    });
  });

  test('a thrown resume leaves the review in error', async () => {
    const io = makeIo({
      launchLegacyResume: async () => {
        throw new Error('herdr: no workspace');
      },
    });

    const res = await launchReReview(URL_A, IID, CTX, io, fixtureSkillPath);

    expect(res.kind).toBe('error');
    expect(res).toMatchObject({ message: 'herdr: no workspace' });
    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('error');
    expect(state?.message).toBe('herdr: no workspace');
  });
});

describe('launchReReview: nothing on file (arm iii -- fresh launchReview)', () => {
  test('launches a fresh review with the re-review framing', async () => {
    const res = await launchReReview(
      URL_A,
      IID,
      CTX,
      makeIo(),
      fixtureSkillPath
    );

    expect(res).toEqual({ kind: 'launched' });
    expect(resumeCalls).toHaveLength(0);
    expect(legacyResumeCalls).toHaveLength(0);
    expect(reviewCalls).toHaveLength(1);
    expect(reviewCalls[0]).toMatchObject({
      mrUrl: URL_A,
      iid: IID,
      cwd: CTX.cwd,
      repo: CTX.repo,
      workspaceLabel: CTX.workspaceLabel,
      statePath: reviewFilePath(URL_A),
      skill: SKILL,
      reReview: true,
      author: CTX.author,
    });
  });

  test('ctx.reReview false launches a plain first review', async () => {
    const res = await launchReReview(
      URL_A,
      IID,
      { ...CTX, reReview: false },
      makeIo(),
      fixtureSkillPath
    );
    expect(res).toEqual({ kind: 'launched' });
    expect(reviewCalls[0]).toMatchObject({ reReview: false });
  });

  test('threads the operator note through to the fresh launch', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...CTX, note: 'compare against !4700' },
      makeIo(),
      fixtureSkillPath
    );
    expect(reviewCalls[0]).toMatchObject({ note: 'compare against !4700' });
  });

  test('threads account/model/effort through to the fresh launch', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...CTX, account: 'matt@example.com', model: 'opus', effort: 'high' },
      makeIo(),
      fixtureSkillPath
    );
    expect(reviewCalls[0]).toMatchObject({
      account: 'matt@example.com',
      model: 'opus',
      effort: 'high',
    });
  });

  test('threads the pack through to the fresh launch', async () => {
    await launchReReview(
      URL_A,
      IID,
      withPack('widgets'),
      makeIo(),
      fixtureSkillPath
    );
    expect(reviewCalls[0]).toMatchObject({ pack: 'widgets' });
  });

  test('a launch with no pack marks the row noPack', async () => {
    await launchReReview(URL_A, IID, CTX, makeIo(), fixtureSkillPath);
    expect(readReviewStates(db).get(URL_A)?.noPack).toBe(true);
  });

  test('a launch with a pack clears a noPack an earlier launch left', async () => {
    writeReviewState(
      reviewFilePath(URL_A),
      { mrUrl: URL_A, iid: IID, status: 'done', noPack: true },
      1,
      db
    );
    await launchReReview(
      URL_A,
      IID,
      withPack('widgets'),
      makeIo(),
      fixtureSkillPath
    );
    expect(readReviewStates(db).get(URL_A)?.noPack).toBe(false);
  });

  test('writes a queued state carrying the MR identity, then stamps the tab and agent', async () => {
    await launchReReview(URL_A, IID, CTX, makeIo(), fixtureSkillPath);

    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('queued');
    expect(state?.mrUrl).toBe(URL_A);
    expect(state?.iid).toBe(IID);
    expect(state?.tabId).toBe('w1:t9');
    expect(state?.workspaceId).toBe('w1');
    expect(state?.agentId).toBe('agent-b');
    expect(state?.paneId).toBe('w1:p9');
  });

  test('a state file without a sessionId or agentId still takes the fresh path', async () => {
    writeReviewState(
      reviewFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'done',
      },
      Date.now(),
      db
    );

    const res = await launchReReview(
      URL_A,
      IID,
      CTX,
      makeIo(),
      fixtureSkillPath
    );

    expect(res).toEqual({ kind: 'launched' });
    expect(reviewCalls).toHaveLength(1);
  });

  test('a focusedExisting fresh-launch result leaves the state file at queued with no id overwrite', async () => {
    const io = makeIo({
      launchReview: async opts => {
        reviewCalls.push(opts as unknown as Record<string, unknown>);
        return {
          agentId: '',
          sessionId: '',
          paneId: '',
          tabId: '',
          workspaceId: '',
          focusedExisting: true,
        };
      },
    });
    const res = await launchReReview(URL_A, IID, CTX, io, fixtureSkillPath);

    expect(res).toEqual({ kind: 'launched' });
    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('queued');
    expect(state?.tabId).toBeUndefined();
  });

  test('a rejected launch reports the error and records it on the state file', async () => {
    const io = makeIo({
      launchReview: async () => {
        throw new Error('herdr: could not create review tab');
      },
    });

    const res = await launchReReview(URL_A, IID, CTX, io, fixtureSkillPath);

    expect(res).toEqual({
      kind: 'error',
      message: 'herdr: could not create review tab',
    });
    const state = readReviewStates(db).get(URL_A);
    expect(state?.status).toBe('error');
    expect(state?.message).toBe('herdr: could not create review tab');
  });
});

describe('launchRespondAsk (fresh respond for a peer ask)', () => {
  const registered: object[] = [];
  let respondCalls: Array<Record<string, unknown>>;
  function makeRespondIo(over: Partial<RespondAskIo> = {}): RespondAskIo {
    respondCalls = [];
    return {
      stateDb: () => db,
      launchRespond: async opts => {
        respondCalls.push(opts as unknown as Record<string, unknown>);
        return {
          agentId: 'agent-r',
          sessionId: 'sess-r',
          paneId: 'w1:p3',
          tabId: 'w1:t3',
          workspaceId: 'w1',
          focusedExisting: false,
        };
      },
      registerResponse: async r => {
        registered.push(r);
      },
      undoResponseLaunch: (path, id, previous) =>
        undoResponseLaunch(path, id, previous, db),
      readRespondStates: () => readRespondStates(db),
      respondFilePath: mrUrl => respondFilePath(mrUrl),
      writeRespondState: (path, patch, now) =>
        writeRespondState(path, patch, now, db),
      ...over,
    };
  }

  test('launches a fresh respond, settles state queued with the pane ids', async () => {
    const res = await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo(),
      fixtureSkillPath
    );
    expect(res).toEqual({ kind: 'launched' });
    expect(respondCalls).toHaveLength(1);
    const responseId = readRespondStates(db).get(URL_A)?.responseId;
    expect(responseId).toBeString();
    expect(respondCalls[0]?.responseId).toBe(responseId);
    expect(registered).toMatchObject([
      { responseId, agentId: 'agent-r', key: { iid: IID, repo: ASK_CTX.repo } },
    ]);
    expect(respondCalls[0]).toMatchObject({
      mrUrl: URL_A,
      iid: IID,
      cwd: ASK_CTX.cwd,
      skill: ASK_CTX.skill,
    });
  });

  test('restart restores the previous gate only if rt still owns the previous launch', async () => {
    const path = respondFilePath(URL_A);
    writeRespondState(
      path,
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'error',
        responseId: 'prior',
        gateId: 'parked',
      },
      1,
      db
    );
    const io = makeRespondIo({
      registerResponse: async () => {
        db.run('VACUUM INTO ?', [join(dir, 'restart.db')]);
      },
    });
    expect(
      await launchRespondAsk(URL_A, IID, ASK_CTX, io, fixtureSkillPath)
    ).toMatchObject({ kind: 'launched' });
    expect(readRespondStates(db).get(URL_A)?.responseId).not.toBe('prior');
    const snapshot = openStateDb(join(dir, 'restart.db'));
    const project = async (keys: { repo: string; iid: number }[]) => [
      { key: keys[0]!, version: 0, owner: null, latestResponseId: 'prior' },
    ];
    const current = readRespondStates(snapshot).get(URL_A)?.responseId;
    await recoverResponseLaunches(snapshot, project, () => true);
    expect(readRespondStates(snapshot).get(URL_A)?.responseId).toBe(current);
    await recoverResponseLaunches(snapshot, project, () => false);
    expect(readRespondStates(snapshot).get(URL_A)).toMatchObject({
      responseId: 'prior',
      gateId: 'parked',
    });
    snapshot.close();
  });
  test('two failed replacements cannot bury the last registered response', async () => {
    writeRespondState(
      respondFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'error',
        gateId: 'kept',
        responseId: 'original',
      },
      1,
      db
    );
    const io = makeRespondIo({
      registerResponse: async () => {
        throw Error('offline');
      },
    });
    expect(
      (await launchRespondAsk(URL_A, IID, ASK_CTX, io, fixtureSkillPath)).kind
    ).toBe('error');
    const failed = readRespondStates(db).get(URL_A)?.responseId;
    expect(failed).not.toBe('original');
    await recoverResponseLaunches(db, async () => []);
    expect(
      (await launchRespondAsk(URL_A, IID, ASK_CTX, io, fixtureSkillPath)).kind
    ).toBe('error');
    expect(respondCalls).toHaveLength(1);
    expect(readRespondStates(db).get(URL_A)?.responseId).toBe(failed);
    await recoverResponseLaunches(db, async keys => [
      { key: keys[0]!, owner: null, version: 0, latestResponseId: 'original' },
    ]);
    expect(readRespondStates(db).get(URL_A)).toMatchObject({
      responseId: 'original',
      gateId: 'kept',
    });
  });
  test('a final state write failure cannot roll back a registered responder', async () => {
    let active: string | undefined;
    const io = makeRespondIo({
      registerResponse: async row => {
        active = row.responseId;
      },
      writeRespondState: (path, patch, now) => {
        if (active) throw Error('write failed after registration');
        return writeRespondState(path, patch, now, db);
      },
    });
    await launchRespondAsk(URL_A, IID, ASK_CTX, io, fixtureSkillPath);
    expect(active).toBeString();
    expect(readRespondStates(db).get(URL_A)).toMatchObject({
      responseId: active,
      agentId: 'agent-r',
    });
  });
  test('a skill that does not resolve opens no pane and keeps the last run', async () => {
    writeRespondState(
      respondFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'done',
        agentId: 'agent-old',
        pendingReReview: ['d1'],
      },
      1000,
      db
    );
    const res = await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo(),
      async () => ({
        ok: false as const,
        failure: {
          reason: 'skill-missing' as const,
          plugin: 'acme',
          skill: 'x',
        },
      })
    );
    expect(res.kind).toBe('error');
    expect(respondCalls).toHaveLength(0);
    expect(readRespondStates(db).get(URL_A)).toMatchObject({
      status: 'error',
      message: expect.stringContaining('the acme plugin has no x skill'),
      agentId: 'agent-old',
      pendingReReview: ['d1'],
    });
  });

  test('a peer ask has no board tab, so it clears the one an earlier launch left', async () => {
    writeRespondState(
      respondFilePath(URL_A),
      { mrUrl: URL_A, iid: IID, status: 'done', boardTabId: 'gadgets-tab' },
      1000,
      db
    );
    await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo(),
      fixtureSkillPath
    );
    expect(readRespondStates(db).get(URL_A)?.boardTabId).toBe('');
  });

  test("a peer ask clears the last run's stale re-review pick", async () => {
    writeRespondState(
      respondFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'error',
        pendingReReview: ['d1'],
      },
      1000,
      db
    );
    await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo(),
      fixtureSkillPath
    );
    expect(readRespondStates(db).get(URL_A)?.pendingReReview).toEqual([]);
  });

  test("a peer ask clears the last run's person and round", async () => {
    writeRespondState(
      respondFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'done',
        person: 'renee',
        responseRound: 2,
      },
      1000,
      db
    );
    await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo(),
      fixtureSkillPath
    );
    const row = readRespondStates(db).get(URL_A);
    expect(row?.person).toBeUndefined();
    expect(row?.responseRound).toBeUndefined();
  });

  test("the launching row carries none of the last run's pane", async () => {
    writeRespondState(
      respondFilePath(URL_A),
      {
        mrUrl: URL_A,
        iid: IID,
        status: 'done',
        sessionId: 'sess-old',
        agentId: 'ag-old',
        paneId: 'w0:p1',
        tabId: 'w0:t1',
        workspaceId: 'w0',
      },
      1000,
      db
    );
    let duringLaunch: Record<string, unknown> | undefined;
    const base = makeRespondIo();
    const io = makeRespondIo({
      launchRespond: async (opts, launchIo) => {
        duringLaunch = { ...readRespondStates(db).get(URL_A) };
        return base.launchRespond(opts, launchIo);
      },
    });
    await launchRespondAsk(URL_A, IID, ASK_CTX, io, fixtureSkillPath);
    expect(duringLaunch).toMatchObject({ status: 'queued' });
    for (const key of [
      'sessionId',
      'agentId',
      'paneId',
      'tabId',
      'workspaceId',
    ])
      expect(duringLaunch?.[key]).toBeUndefined();
  });

  test("a launch that only focused the last run's open tab keeps that run's pane", async () => {
    const lastPane = {
      sessionId: 'sess-old',
      agentId: 'ag-old',
      paneId: 'w0:p1',
      tabId: 'w0:t1',
      workspaceId: 'w0',
    };
    writeRespondState(
      respondFilePath(URL_A),
      { mrUrl: URL_A, iid: IID, status: 'error', ...lastPane },
      1000,
      db
    );
    const io = makeRespondIo({
      launchRespond: async () => ({
        agentId: '',
        sessionId: '',
        paneId: '',
        tabId: '',
        workspaceId: '',
        focusedExisting: true,
      }),
    });
    await launchRespondAsk(URL_A, IID, ASK_CTX, io, fixtureSkillPath);
    expect(readRespondStates(db).get(URL_A)).toMatchObject(lastPane);
  });

  test('threads the pack through to the respond launch', async () => {
    await launchRespondAsk(
      URL_A,
      IID,
      { ...ASK_CTX, pack: 'widgets' },
      makeRespondIo(),
      fixtureSkillPath
    );
    expect(respondCalls[0]).toMatchObject({ pack: 'widgets' });
    expect(readRespondStates(db).get(URL_A)?.noPack).toBe(false);
  });

  test('a respond launch with no pack marks the row noPack', async () => {
    await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo(),
      fixtureSkillPath
    );
    expect(readRespondStates(db).get(URL_A)?.noPack).toBe(true);
  });

  test('a throwing launcher settles an error state and reports it', async () => {
    const res = await launchRespondAsk(
      URL_A,
      IID,
      ASK_CTX,
      makeRespondIo({
        launchRespond: async () => {
          throw new Error('no herdr');
        },
      }),
      fixtureSkillPath
    );
    expect(res).toEqual({ kind: 'error', message: 'no herdr' });
    const state = readRespondStates(db).get(URL_A);
    expect(state?.status).toBe('error');
    expect(state?.message).toBe('no herdr');
  });
});

describe('launchReReview: a resume re-resolves the pack', () => {
  for (const [arm, prior] of [
    ['agentId', { agentId: 'agent-a' }],
    ['sessionId', { sessionId: 'sess-a' }],
  ] as const) {
    test(`the ${arm} arm clears noPack when a pack is now chosen`, async () => {
      writeReviewState(
        reviewFilePath(URL_A),
        { mrUrl: URL_A, iid: IID, status: 'done', noPack: true, ...prior },
        1,
        db
      );
      await launchReReview(
        URL_A,
        IID,
        withPack('widgets'),
        makeIo(),
        fixtureSkillPath
      );
      expect(readReviewStates(db).get(URL_A)?.noPack).toBe(false);
    });

    test(`the ${arm} arm sets noPack when the pack is now gone`, async () => {
      writeReviewState(
        reviewFilePath(URL_A),
        { mrUrl: URL_A, iid: IID, status: 'done', noPack: false, ...prior },
        1,
        db
      );
      await launchReReview(URL_A, IID, CTX, makeIo(), fixtureSkillPath);
      expect(readReviewStates(db).get(URL_A)?.noPack).toBe(true);
    });
  }

  test('the agentId arm resumes with MATTSTACK_PACK when a pack is known, and an empty one to clear it otherwise', async () => {
    for (const [pack, env] of [
      ['widgets', { MATTSTACK_PACK: 'widgets' }],
      [undefined, { MATTSTACK_PACK: '' }],
    ] as const) {
      resumeCalls = [];
      writeReviewState(
        reviewFilePath(URL_A),
        { mrUrl: URL_A, iid: IID, status: 'done', agentId: 'agent-a' },
        1,
        db
      );
      await launchReReview(
        URL_A,
        IID,
        withPack(pack),
        makeIo(),
        fixtureSkillPath
      );
      expect(resumeCalls[0]?.env).toEqual(env);
    }
  });

  test('the sessionId arm hands the pack to the legacy resume', async () => {
    writeReviewState(
      reviewFilePath(URL_A),
      { mrUrl: URL_A, iid: IID, status: 'done', sessionId: 'sess-a' },
      1,
      db
    );
    await launchReReview(
      URL_A,
      IID,
      withPack('widgets'),
      makeIo(),
      fixtureSkillPath
    );
    expect(legacyResumeCalls[0]).toMatchObject({ pack: 'widgets' });
  });
});

describe('launchReReview: the lane keeps the pack of the board tab it launched from', () => {
  const home = mkdtempSync(join(tmpdir(), 'rl-home-'));
  const cfgWith = (pack?: string) =>
    parseConfig(
      JSON.stringify({
        gitlabHost: 'https://gitlab.com',
        projects: ['acme/webapp'],
        members: [{ username: 'alice' }],
        tabs: [
          {
            id: 'gadgets-tab',
            label: 'Gadgets',
            source: { kind: 'authors' },
            ...(pack ? { pack } : {}),
          },
        ],
      })
    );
  const fromConfig = (pack?: string): ReReviewCtx => ({
    ...CTX,
    forTab: tab => reviewLaunchForTab(cfgWith(pack), URL_A, tab, home),
  });
  const sent = () =>
    resumeCalls[0]
      ? (resumeCalls[0].env as Record<string, string>).MATTSTACK_PACK
      : ((legacyResumeCalls[0]?.pack ?? reviewCalls[0]?.pack) as
          string | undefined);

  for (const [arm, prior] of [
    ['agentId', { agentId: 'agent-a' }],
    ['sessionId', { sessionId: 'sess-a' }],
    ['fresh', {}],
  ] as const) {
    test(`the ${arm} arm resolves the gadgets tab's pack with no tab of its own, and clears it once the tab drops the pack`, async () => {
      for (const [pack, expected, noPack] of [
        ['gadgets', 'gadgets', false],
        [undefined, arm === 'agentId' ? '' : undefined, true],
      ] as const) {
        resumeCalls = [];
        legacyResumeCalls = [];
        reviewCalls = [];
        writeReviewState(
          reviewFilePath(URL_A),
          {
            mrUrl: URL_A,
            iid: IID,
            status: 'done',
            boardTabId: 'gadgets-tab',
            agentId: '',
            sessionId: '',
            ...prior,
          },
          1,
          db
        );
        await launchReReview(
          URL_A,
          IID,
          fromConfig(pack),
          makeIo(),
          fixtureSkillPath
        );
        expect(sent()).toBe(expected);
        const state = readReviewStates(db).get(URL_A);
        expect(state?.noPack).toBe(noPack);
        expect(state?.boardTabId).toBe('gadgets-tab');
      }
    });
  }

  test('a lane with no tab takes the asking tab and keeps it', async () => {
    await launchReReview(
      URL_A,
      IID,
      { ...fromConfig('gadgets'), boardTabId: 'gadgets-tab' },
      makeIo(),
      fixtureSkillPath
    );
    expect(reviewCalls[0]).toMatchObject({ pack: 'gadgets' });
    expect(readReviewStates(db).get(URL_A)?.boardTabId).toBe('gadgets-tab');
  });

  test('a launch with no tab anywhere records none', async () => {
    writeReviewState(
      reviewFilePath(URL_A),
      { mrUrl: URL_A, iid: IID, status: 'done', boardTabId: '' },
      1,
      db
    );
    await launchReReview(
      URL_A,
      IID,
      fromConfig('gadgets'),
      makeIo(),
      fixtureSkillPath
    );
    expect(reviewCalls[0]?.pack).toBeUndefined();
    expect(readReviewStates(db).get(URL_A)?.boardTabId).toBe('');
  });

  test("a tab's reviewSkill wins for the skill while the pack still comes from the tab", () => {
    const cfg = parseConfig(
      JSON.stringify({
        gitlabHost: 'https://gitlab.com',
        projects: ['acme/webapp'],
        members: [{ username: 'alice' }],
        tabs: [
          {
            id: 'gadgets-tab',
            label: 'Gadgets',
            source: { kind: 'authors' },
            pack: 'gadgets',
            reviewSkill: 'acme:deep-review',
          },
        ],
      })
    );
    expect(reviewLaunchForTab(cfg, URL_A, 'gadgets-tab', home)).toEqual({
      skill: 'acme:deep-review',
      pack: 'gadgets',
    });
  });
});

describe('launchReReview: a skill that does not resolve opens no pane', () => {
  const unresolved = async () => ({
    ok: false as const,
    failure: { reason: 'plugin-not-installed' as const, plugin: 'acme' },
  });

  test.each([
    ['agentId on file', { agentId: 'agent-a' }],
    ['sessionId only', { sessionId: 'sess-old' }],
    ['nothing on file', null],
  ] as const)(
    '%s: errors the row with the reason and fix',
    async (_arm, prior) => {
      if (prior)
        writeReviewState(
          reviewFilePath(URL_A),
          { mrUrl: URL_A, iid: IID, status: 'done', ...prior },
          Date.now(),
          db
        );

      const res = await launchReReview(URL_A, IID, CTX, makeIo(), unresolved);

      const expected = `Couldn't load ${SKILL}: the acme plugin isn't installed. Install it, then launch again (rt skills sync installs your team's).`;
      expect(res).toEqual({ kind: 'error', message: expected });
      expect(resumeCalls).toHaveLength(0);
      expect(legacyResumeCalls).toHaveLength(0);
      expect(reviewCalls).toHaveLength(0);
      expect(readReviewStates(db).get(URL_A)).toMatchObject({
        status: 'error',
        message: expected,
      });
    }
  );
});
