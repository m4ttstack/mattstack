/** POST /ready on a GitHub team's board: it boots the real board against a
    fake rt daemon that records the forge writes, with slack.com answered by
    slack-api-mock-preload.ts. The team's ready actions are a label and a
    post to the team channel, then asking bob to review. A second board has no Slack token, so its slack
    step fails while the forge steps still land. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { compileCode } from '@mattstack/code-settings/check';
import {
  fakeHead,
  HASH_1,
  SHA_A,
  writeTrustCopy,
  writeTrustRecord,
} from '../../../../packages/rt-client/test/trust-fixture.ts';
import { bootBoardServer, type BoardServer } from './board-server.ts';

const HOST = 'https://github.test';
const prUrl = (iid: number) => `${HOST}/o/r/pull/${iid}`;
const ALICE = { id: 'github:1', username: 'alice', name: 'Alice' };
const BOB = { id: 'github:2', username: 'bob', name: 'Bob' };

function fakePr(iid: number, author: Record<string, unknown>, draft: boolean) {
  return {
    id: `github:${iid}`,
    iid,
    provider: 'github',
    repositoryId: 'github:9',
    title: draft ? '[Draft] A PR' : 'A PR',
    description: null,
    state: 'opened',
    draft,
    conflicts: false,
    webUrl: prUrl(iid),
    sourceBranch: `feat/${iid}`,
    targetBranch: 'main',
    isStacked: false,
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: new Date().toISOString(),
    sha: null,
    author,
    assignees: [],
    labels: [],
    reviewers: [],
    roles: [],
    pipeline: null,
    unresolvedThreadCount: 0,
    approvalsLeft: 1,
    approved: false,
    approvedBy: [],
    diffStats: null,
    detailedMergeStatus: null,
    autoMergeEnabled: false,
    autoMergeStrategy: null,
    mergeUser: null,
    mergeAfter: null,
    divergedCommitsCount: null,
    rebaseInProgress: false,
    mergeOngoing: false,
    inProgressMergeCommitSha: null,
    mergeError: null,
    shouldBeRebased: false,
    mergeabilityChecks: [],
    blockingMergeRequestsCount: 0,
    approvalsRequired: 1,
    squash: false,
    squashOnMerge: false,
    mergeTrainIndex: null,
  };
}

const PRS = [
  fakePr(7, ALICE, true),
  fakePr(8, ALICE, false),
  fakePr(9, ALICE, false),
  fakePr(10, ALICE, false),
  fakePr(20, BOB, false),
];

interface Board {
  server: BoardServer;
  writes: Array<{ cmd: string; body: Record<string, unknown> }>;
  postLog: string;
  stop(): void;
}

const READY_THROWS =
  "export default function (mr: CodeMR, ctx: CodeCtx): ReadyConfig {\n  throw new Error('no ready today');\n}\n";

/** Signs the test org (layout 6, both scopes served from the tree) and puts a
    ready function that throws in the web team's signed copy. */
function signWithFailingReady(home: string, teamSettings: unknown): void {
  const prior = process.env.HOME;
  process.env.HOME = home;
  try {
    writeFileSync(
      join(
        home,
        '.mattstack',
        'orgs',
        'testteam',
        'mattstack',
        'mattstack.jsonc'
      ),
      JSON.stringify({ role: 'org', org: 'testteam', layout: 6 })
    );
    fakeHead('testteam', SHA_A);
    writeTrustRecord('testteam', {
      serve: {
        org: { mode: 'tree', head: SHA_A },
        'team:web': { mode: 'tree', head: SHA_A },
      },
      scopes: {
        org: { manifestHash: HASH_1, seq: 1, commit: SHA_A },
        'team:web': { manifestHash: HASH_1, seq: 1, commit: SHA_A },
      },
    });
    const compiled = compileCode(READY_THROWS);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    writeTrustCopy('testteam', 'team:web', HASH_1, {
      'mattstack/teams/web/settings.team.jsonc': JSON.stringify(teamSettings),
      'mattstack/teams/web/code/board.code.ready.ts': READY_THROWS,
      'mattstack/teams/web/code/board.code.ready.js': compiled.js,
    });
  } finally {
    process.env.HOME = prior;
  }
}

function board(
  slackToken: string,
  opts: { failingReady?: boolean } = {}
): Board {
  const home = mkdtempSync(join(tmpdir(), 'board-ready-'));
  const teamDir = join(
    home,
    '.mattstack',
    'orgs',
    'testteam',
    'mattstack',
    'org'
  );
  mkdirSync(teamDir, { recursive: true });
  writeFileSync(
    join(teamDir, 'settings.org.jsonc'),
    JSON.stringify({
      'mattstack.integrations': {
        forge: { provider: 'github', host: 'github.test' },
      },
      'board.projects': ['o/r'],
      'mattstack.roster': [
        { username: 'alice', teams: ['web'] },
        { username: 'bob', teams: ['web'] },
      ],
      'mattstack.directory': {
        teams: {
          web: {
            slack: { channels: [{ name: 'code-review', kind: 'review' }] },
          },
        },
      },
    })
  );
  const webTeamDir = join(teamDir, '..', 'teams', 'web');
  mkdirSync(webTeamDir, { recursive: true });
  const teamSettings = {
    'board.readyActions': [
      { kind: 'label', names: ['ready-for-review'] },
      { kind: 'slack' },
      { kind: 'reviewers', usernames: ['bob'] },
      { kind: 'notifyPeers' },
    ],
  };
  writeFileSync(
    join(webTeamDir, 'settings.team.jsonc'),
    JSON.stringify(teamSettings)
  );
  if (opts.failingReady) signWithFailingReady(home, teamSettings);
  const userDir = join(home, '.mattstack', 'user');
  mkdirSync(userDir, { recursive: true });
  writeFileSync(
    join(userDir, 'settings.user.jsonc'),
    JSON.stringify({
      'mattstack.activeTeam': 'web',
      'board.defaultMember': 'alice',
    })
  );
  writeFileSync(join(home, '.mattstack', 'machine-key'), 'testmachine');
  const machineDir = join(home, '.mattstack', 'user', 'local', 'testmachine');
  mkdirSync(machineDir, { recursive: true });
  writeFileSync(
    join(machineDir, 'settings.local.jsonc'),
    JSON.stringify({ 'board.cwds': { review: home } })
  );
  const teamRecordDir = join(home, '.mattstack', 'rt', 'teams');
  mkdirSync(teamRecordDir, { recursive: true });
  writeFileSync(
    join(teamRecordDir, 'testteam.json'),
    JSON.stringify({ forgeUsername: 'alice' })
  );

  const writes: Board['writes'] = [];
  const daemon = Bun.serve({
    unix: join(home, '.mattstack', 'rt', 'rt.sock'),
    async fetch(req) {
      const cmd = new URL(req.url).pathname.slice(1);
      const body =
        req.method === 'POST' ? await req.json().catch(() => null) : null;
      if (cmd === 'project-mrs:read') {
        const mrs: Record<string, unknown> = {};
        for (const pr of PRS)
          mrs[pr.id] = { pr, fetchedAt: Date.now(), codeownerSections: [] };
        return Response.json({
          ok: true,
          data: {
            mrs,
            listSyncedAt: Date.now(),
            source: 'poll',
            syncedAt: Date.now(),
          },
        });
      }
      if (cmd === 'mr:action' || cmd === 'mr:update') {
        const write = (body ?? {}) as Record<string, unknown>;
        writes.push({ cmd, body: write });
        // PR 10's label write is slow, so a second click lands while the first runs.
        if (write.iid === 10) await Bun.sleep(500);
        if (cmd === 'mr:update')
          return Response.json({
            ok: true,
            data: {
              iid: write.iid,
              url: prUrl(write.iid as number),
              applied: ['addLabels'],
            },
          });
        return Response.json({ ok: true });
      }
      if (cmd === 'gate:list')
        return Response.json({ ok: true, data: { gates: [], cursor: 0 } });
      if (cmd === 'events:head')
        return Response.json({ ok: true, data: { cursor: 0 } });
      if (cmd === 'events:list')
        return Response.json({ ok: true, data: { events: [], cursor: 0 } });
      return Response.json({ ok: false, error: 'not implemented' });
    },
  });

  const postLog = join(home, 'slack-posts.log');
  writeFileSync(postLog, '');
  const server = bootBoardServer({
    preload: join(import.meta.dir, 'slack-api-mock-preload.ts'),
    env: {
      HOME: home,
      CLAUDE_BIN: join(home, 'no-claude-here'),
      BOARD_APP_ROOT: home,
      BOARD_STATE_DB: join(home, 'state.db'),
      GITLAB_TOKEN: '',
      SLACK_TOKEN: slackToken,
      SWITCHBOARD_TOKEN: '',
      SWITCHBOARD_ADMIN_TOKEN: '',
      SLACK_MOCK_HISTORY: JSON.stringify({ C_DEFAULT: [prUrl(8)] }),
      SLACK_MOCK_POST_LOG: postLog,
      SLACK_MOCK_HISTORY_DELAY_MS: '300',
    },
  });
  return { server, writes, postLog, stop: () => daemon.stop(true) };
}

const withSlack = board('fake-slack-token');
const noSlack = board('');
const failing = board('fake-slack-token', { failingReady: true });
afterAll(() => {
  failing.stop();
  withSlack.stop();
  noSlack.stop();
});

async function ready(b: Board, body: unknown) {
  const res = await fetch(`${b.server.origin}/ready`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: {
    ok?: boolean;
    steps?: Array<{ kind: string; status: string; note?: string }>;
    skipped?: string;
  } = {};
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

const posts = (b: Board) =>
  readFileSync(b.postLog, 'utf8').split('\n').filter(Boolean);
const shape = (
  steps: Array<{ kind: string; status: string; note?: string }> = []
) => steps.map(s => [s.kind, s.status, s.note ?? null]);

beforeAll(async () => {
  for (const b of [withSlack, noSlack, failing]) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const data = (await (
        await fetch(`${b.server.origin}/data.json`)
      ).json()) as { mrs?: Array<{ webUrl: string }> };
      if ((data.mrs ?? []).length >= PRS.length) break;
      await Bun.sleep(200);
    }
  }
}, 40_000);

describe('rows carry code', () => {
  const PLAN = [
    { kind: 'label', names: ['ready-for-review'] },
    { kind: 'slack' },
    { kind: 'reviewers', usernames: ['bob'] },
    { kind: 'notifyPeers' },
  ];
  test('/data.json rows carry the built-in results, with codeWarnings and no turn or ready', async () => {
    const data = (await (
      await fetch(`${withSlack.server.origin}/data.json`)
    ).json()) as Record<string, unknown> & {
      mrs: Array<{ webUrl: string; code?: { plan: unknown; ready: unknown } }>;
    };
    expect(data.mrs.length).toBeGreaterThan(0);
    for (const row of data.mrs) expect(row.code?.plan).toEqual(PLAN);
    expect(data.codeWarnings).toEqual([]);
    expect('turn' in data).toBe(false);
    expect('ready' in data).toBe(false);
  }, 20_000);

  test('readyCanMatch follows Slack on the built-in check', async () => {
    const read = async (b: Board) =>
      (
        (await (await fetch(`${b.server.origin}/data.json`)).json()) as {
          readyCanMatch?: boolean;
        }
      ).readyCanMatch;
    expect(await read(withSlack)).toBe(true);
    expect(await read(noSlack)).toBe(false);
  }, 20_000);

  test('/member rows carry code too', async () => {
    const res = await fetch(`${withSlack.server.origin}/member?u=alice`);
    const data = (await res.json()) as {
      mrs: Array<{ code?: { plan: unknown } }>;
    };
    expect(data.mrs.length).toBeGreaterThan(0);
    for (const row of data.mrs) expect(row.code?.plan).toEqual(PLAN);
  }, 20_000);
});

describe('POST /ready', () => {
  test('a draft own PR clears draft, adds the label and posts once', async () => {
    const from = withSlack.writes.length;
    const res = await ready(withSlack, { mrUrl: prUrl(7), iid: 7 });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([
      ['clearDraft', 'done', null],
      ['label', 'done', null],
      ['slack', 'done', null],
      ['reviewers', 'done', null],
      ['notifyPeers', 'failed', 'this board is not on the switchboard'],
    ]);
    expect(withSlack.writes.slice(from)).toEqual([
      {
        cmd: 'mr:action',
        body: expect.objectContaining({
          iid: 7,
          action: 'toggleDraft',
          args: [false],
        }),
      },
      {
        cmd: 'mr:update',
        body: expect.objectContaining({
          iid: 7,
          addLabels: ['ready-for-review'],
        }),
      },
      {
        cmd: 'mr:update',
        body: expect.objectContaining({ iid: 7, addReviewers: ['bob'] }),
      },
    ]);
    expect(posts(withSlack)).toHaveLength(1);
  }, 20_000);

  test('a PR already in Slack links instead of posting', async () => {
    const before = posts(withSlack).length;
    const res = await ready(withSlack, { mrUrl: prUrl(8), iid: 8 });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([
      ['clearDraft', 'skipped', 'not a draft'],
      ['label', 'done', null],
      ['slack', 'done', 'already in slack'],
      ['reviewers', 'done', null],
      ['notifyPeers', 'failed', 'this board is not on the switchboard'],
    ]);
    expect(posts(withSlack)).toHaveLength(before);
  }, 20_000);

  test('one action runs alone', async () => {
    const from = withSlack.writes.length;
    const res = await ready(withSlack, {
      mrUrl: prUrl(9),
      iid: 9,
      action: 'label',
    });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([['label', 'done', null]]);
    expect(withSlack.writes.slice(from).map(w => w.cmd)).toEqual(['mr:update']);
  }, 20_000);

  test('notifyPeers alone fails when the board is not on the switchboard', async () => {
    const res = await ready(withSlack, {
      mrUrl: prUrl(9),
      iid: 9,
      action: 'notifyPeers',
    });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([
      ['notifyPeers', 'failed', 'this board is not on the switchboard'],
    ]);
  }, 20_000);

  test('an action the team has not configured is refused', async () => {
    const res = await ready(withSlack, {
      mrUrl: prUrl(9),
      iid: 9,
      action: 'githubTeam',
    });
    expect(res.status).toBe(400);
  }, 20_000);

  test('the reviewers action asks the daemon to add its usernames', async () => {
    const from = withSlack.writes.length;
    const res = await ready(withSlack, {
      mrUrl: prUrl(9),
      iid: 9,
      action: 'reviewers',
    });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([['reviewers', 'done', null]]);
    expect(withSlack.writes.slice(from)).toEqual([
      {
        cmd: 'mr:update',
        body: expect.objectContaining({ iid: 9, addReviewers: ['bob'] }),
      },
    ]);
  }, 20_000);

  test('an unknown action name is refused', async () => {
    const res = await ready(withSlack, {
      mrUrl: prUrl(9),
      iid: 9,
      action: 'shout',
    });
    expect(res.status).toBe(400);
  }, 20_000);

  test("someone else's PR is refused like /draft", async () => {
    const res = await ready(withSlack, { mrUrl: prUrl(20), iid: 20 });
    expect(res.status).toBe(403);
    expect(res.text).toBe('not your PR');
  }, 20_000);

  test('a second click while the first still runs is refused', async () => {
    const from = withSlack.writes.length;
    const body = { mrUrl: prUrl(10), iid: 10, action: 'label' };
    const [a, b] = await Promise.all([
      ready(withSlack, body),
      ready(withSlack, body),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(
      withSlack.writes.slice(from).filter(w => w.body.iid === 10)
    ).toHaveLength(1);
  }, 20_000);

  test('Set to ready and Post to Slack at once post one review request', async () => {
    const before = posts(withSlack).length;
    const [viaReady, viaPost] = await Promise.all([
      ready(withSlack, { mrUrl: prUrl(9), iid: 9, action: 'slack' }),
      fetch(`${withSlack.server.origin}/slack/post`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mrUrls: [prUrl(9)] }),
      }),
    ]);
    expect(viaReady.status).toBe(200);
    expect(viaPost.status).toBeGreaterThan(0);
    expect(posts(withSlack)).toHaveLength(before + 1);
  }, 20_000);

  test('without a Slack token the slack step fails and the others land', async () => {
    const res = await ready(noSlack, { mrUrl: prUrl(7), iid: 7 });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([
      ['clearDraft', 'done', null],
      ['label', 'done', null],
      ['slack', 'failed', 'slack not configured'],
      ['reviewers', 'done', null],
      ['notifyPeers', 'failed', 'this board is not on the switchboard'],
    ]);
  }, 20_000);
});

describe('POST /ready while the team ready code fails', () => {
  test('a draft is still set to ready, the team actions are skipped, and the answer says why', async () => {
    const from = failing.writes.length;
    const res = await ready(failing, { mrUrl: prUrl(7), iid: 7 });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([['clearDraft', 'done', null]]);
    expect(res.json.skipped).toContain(
      "ready actions skipped: the team's ready code is failing"
    );
    expect(res.json.skipped).toContain('no ready today');
    expect(failing.writes.slice(from)).toEqual([
      {
        cmd: 'mr:action',
        body: expect.objectContaining({
          iid: 7,
          action: 'toggleDraft',
          args: [false],
        }),
      },
    ]);
    expect(posts(failing)).toHaveLength(0);
  }, 20_000);

  test('clear draft asked for alone just clears draft, with nothing reported skipped', async () => {
    const from = failing.writes.length;
    const res = await ready(failing, {
      mrUrl: prUrl(7),
      iid: 7,
      action: 'clearDraft',
    });
    expect(res.status).toBe(200);
    expect(shape(res.json.steps)).toEqual([['clearDraft', 'done', null]]);
    expect(res.json.skipped).toBeUndefined();
    expect(failing.writes.slice(from)).toHaveLength(1);
  }, 20_000);

  test('one team action asked for alone is refused with the reason, and nothing runs', async () => {
    const from = failing.writes.length;
    const res = await ready(failing, {
      mrUrl: prUrl(9),
      iid: 9,
      action: 'label',
    });
    expect(res.status).toBe(409);
    expect(res.text).toContain(
      "ready actions skipped: the team's ready code is failing"
    );
    expect(failing.writes.slice(from)).toEqual([]);
  }, 20_000);
});
