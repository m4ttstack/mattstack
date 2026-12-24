import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, expect, test } from 'bun:test';

import { bootBoardServer } from './board-server.ts';

const home = mkdtempSync(join(tmpdir(), 'board-search-'));
const host = 'https://gitlab.example.com';
const org = join(home, '.mattstack', 'orgs', 'testteam', 'mattstack', 'org');
mkdirSync(org, { recursive: true });
writeFileSync(
  join(org, 'settings.org.jsonc'),
  JSON.stringify({
    'board.gitlabHost': host,
    'board.projects': ['g/p'],
    'mattstack.roster': [{ username: 'ava' }],
  })
);
const rt = join(home, '.mattstack', 'rt');
mkdirSync(rt, { recursive: true });
const pr = {
  id: 'gitlab:187',
  iid: 187,
  repositoryId: 'gitlab:12',
  title: 'Retry callbacks',
  state: 'opened',
  webUrl: host + '/g/p/-/merge_requests/187',
  sourceBranch: 'feature/DEMO-42-retry',
  targetBranch: 'main',
  author: { id: 'gitlab:1', username: 'ava', name: 'Ava' },
  reviewers: [],
  assignees: [],
  approvedBy: [],
  roles: [],
  mergeabilityChecks: [],
  draft: false,
  approved: false,
  unresolvedThreadCount: 0,
  updatedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
};
const body =
  '<!-- linear-linkback --> <details><summary><a href="https://linear.app/demo/issue/DEMO-42">DEMO-42 Recover expired sessions</a></summary>private description</details>';
const discussions = [
  {
    id: 'd1',
    notes: [
      {
        body,
        author: { id: 'gitlab:user:7', username: 'group_42_bot_deadbeef' },
        resolvable: false,
        system: false,
      },
    ],
  },
];
let mode: 'linked' | 'missing' | 'offline' | 'failed' = 'linked';
const extraReads: string[] = [];
const daemon = Bun.serve({
  unix: join(rt, 'rt.sock'),
  fetch(req) {
    const cmd = new URL(req.url).pathname;
    const reply = (data: unknown) => Response.json({ ok: true, data });
    if (cmd === '/project-mrs:read' && mode !== 'offline')
      return reply({
        mrs: { 187: { pr, fetchedAt: 1 } },
        syncedAt: Date.now(),
        source: 'poll',
        listSyncedAt: Date.now(),
      });
    if (cmd === '/discussions:read' && mode !== 'failed')
      return reply({
        discussions: mode === 'missing' ? [] : discussions,
        fetchedAt: 1,
      });
    if (/cache:|branch:|linear:/.test(cmd)) extraReads.push(cmd);
    return Response.json({ ok: false, error: 'fixture offline' });
  },
});
const board = bootBoardServer({
  env: {
    HOME: home,
    BOARD_APP_ROOT: home,
    BOARD_STATE_DB: join(home, 'state.db'),
    GITLAB_TOKEN: '',
    SLACK_TOKEN: '',
    SWITCHBOARD_TOKEN: '',
    SWITCHBOARD_ADMIN_TOKEN: '',
  },
});
afterAll(() => daemon.stop(true));

async function read(path: string, remote = false) {
  const response = await fetch(board.origin + path, {
    headers: remote ? { 'x-forwarded-for': '203.0.113.9' } : {},
  });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toContain('private description');
  if (remote) expect(text).not.toContain('Recover expired sessions');
  const data = JSON.parse(text);
  expect(data.mrs).toHaveLength(1);
  return data;
}

test('both caches project direct titles per request without exposing them to a tunnel', async () => {
  for (const path of ['/data.json', '/member?u=ava']) {
    const firstRemote = path.startsWith('/member');
    for (const remote of [firstRemote, !firstRemote, firstRemote]) {
      const row = (await read(path, remote)).mrs[0];
      expect(row.generalComments).toBe(0);
      expect(row.reviewerComments).toBe(0);
      if (remote) expect(row).not.toHaveProperty('ticketTitle');
      else expect(row.ticketTitle).toBe('Recover expired sessions');
    }
  }
  expect(extraReads).toEqual([]);
}, 15000);

test('a stale snapshot retains its title until replaced, failed or empty discussions omit it', async () => {
  try {
    mode = 'linked';
    await read('/data.json?fresh=1');
    mode = 'offline';
    const stale = await read('/data.json?fresh=1');
    expect(stale.fetchError).toBeTruthy();
    expect(stale.mrs[0].ticketTitle).toBe('Recover expired sessions');
    await read('/data.json', true);
    for (const state of ['failed', 'missing'] as const) {
      mode = state;
      const current = await read('/data.json?fresh=1');
      expect(current.fetchError).toBeNull();
      expect(current.mrs[0]).not.toHaveProperty('ticketTitle');
    }
  } finally {
    mode = 'linked';
  }
}, 15000);
