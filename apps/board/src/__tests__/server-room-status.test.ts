/** Room statuses on a running board: what leaves for the relay, and who gets
    the opened ones back. A fake relay and a fake rt daemon, so the test sees
    every byte that leaves. */
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, expect, test } from 'bun:test';

import type { SealBinding } from '@mattstack/rt-client';
import { writeNudge } from '../peer/nudges.ts';
import { roomFields } from '../peer/room-status.ts';
import { openStateDb } from '../state/db.ts';
import { bootBoardServer } from './board-server.ts';

const home = mkdtempSync(join(tmpdir(), 'board-room-'));
const HOST = 'https://gitlab.example.com';

function write(path: string[], value: unknown): void {
  const file = join(home, '.mattstack', ...path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}
write(['orgs', 'testteam', 'mattstack', 'org', 'settings.org.jsonc'], {
  'board.gitlabHost': HOST,
  'board.projects': ['g/p'],
  'mattstack.roster': [
    { username: 'ada' },
    { username: 'grace' },
    { username: 'linus' },
  ],
});
write(['user', 'settings.user.jsonc'], { 'board.defaultMember': 'ada' });
write(['rt', 'teams', 'testteam.json'], { forgeUsername: 'ada' });

const asked: { cmd: string; body: Record<string, unknown> }[] = [];
const daemon = Bun.serve({
  unix: join(home, '.mattstack', 'rt', 'rt.sock'),
  async fetch(req) {
    const cmd = new URL(req.url).pathname.slice(1);
    const body = (
      req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    ) as Record<string, unknown>;
    asked.push({ cmd, body });
    const reply = (data: unknown) => Response.json({ ok: true, data });
    if (cmd === 'project-mrs:read')
      return reply({
        mrs: {},
        listSyncedAt: Date.now(),
        source: 'poll',
        syncedAt: Date.now(),
      });
    if (cmd === 'usage:level') return reply({ level: 2, reading: false });
    if (cmd === 'text:seal')
      return reply({ ok: true, sealed: 'b3Vycw==', unreachable: [] });
    if (cmd === 'text:open')
      return reply(
        (body.binding as SealBinding).from === 'grace'
          ? {
              ok: true,
              fields: roomFields({ reviews: 3, usage: 1 }, Date.now()),
            }
          : { ok: false, reason: 'mismatch' }
      );
    return Response.json({ ok: false, error: 'not implemented' });
  },
});

const puts: unknown[] = [];
const relay = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/inbox') return Response.json({ envelopes: [] });
    if (pathname === '/peers')
      return Response.json({ peers: ['ada', 'grace', 'kim'] });
    if (pathname === '/status' && req.method === 'PUT')
      puts.push(await req.json());
    if (pathname === '/status' && req.method === 'GET')
      return Response.json({
        cursor: 5,
        boards: ['grace', 'linus'],
        statuses: {
          grace: { sealed: 'Z3JhY2U=', receivedAt: 5 },
          linus: { sealed: 'bGludXM=', receivedAt: 5 },
        },
      });
    return Response.json({ ok: true });
  },
});

const dbPath = join(home, 'state.db');
const db = openStateDb(dbPath);
const board = bootBoardServer({
  env: {
    HOME: home,
    BOARD_APP_ROOT: home,
    BOARD_STATE_DB: dbPath,
    GITLAB_TOKEN: '',
    SLACK_TOKEN: '',
    SWITCHBOARD_TOKEN: 'board-token',
    SWITCHBOARD_ADMIN_TOKEN: '',
    RT_SWITCHBOARD_URL: `http://127.0.0.1:${relay.port}`,
  },
});

afterAll(() => {
  daemon.stop(true);
  relay.stop(true);
});

const EDGES: Record<string, string>[] = [
  { 'x-mattstack-edge': 'public' },
  { 'cf-connecting-ip': '203.0.113.9' },
  { 'tailscale-funnel-request': '?1' },
  { 'x-forwarded-for': '203.0.113.9' },
];

const data = async (headers: Record<string, string> = {}) =>
  (await (
    await fetch(`${board.origin}/data.json`, { headers })
  ).json()) as Record<string, unknown>;

/** Declining an ask is a route that runs a peer tick at once. */
async function tick(id: string): Promise<void> {
  const mrUrl = `${HOST}/g/p/-/merge_requests/7`;
  writeNudge({ id, mrUrl, iid: 7, from: 'grace', receivedAt: Date.now() }, db);
  await fetch(`${board.origin}/asks/decline`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, reason: 'busy' }),
  });
}

async function until(what: string, cond: () => unknown): Promise<void> {
  for (let i = 0; i < 400 && !(await cond()); i++) await Bun.sleep(25);
  if (!(await cond())) throw new Error(`never happened: ${what}`);
}

test("this seat's status leaves as one sealed string, for enrolled org members alone", async () => {
  await data();
  let n = 0;
  await until('the status leaves', async () => {
    if (puts.length === 0) await tick(`n${n++}`);
    return puts.length > 0;
  });
  expect(puts[0]).toEqual({ sealed: 'b3Vycw==' });
  const seal = asked.find(
    a =>
      a.cmd === 'text:seal' &&
      (a.body.binding as SealBinding).type === 'board-status'
  )!;
  expect(seal.body).toMatchObject({
    to: ['grace'],
    binding: { type: 'board-status', from: 'ada', subject: 'room' },
    fields: { reviews: '4', usage: '2' },
  });
}, 60_000);

test('a local page gets the opened statuses, and one opened under the wrong name is left out', async () => {
  await until(
    "grace's status opens",
    async () => Object.keys((await data()).peerStatus ?? {}).length > 0
  );
  expect((await data()).peerStatus).toEqual({
    grace: { reviews: 3, usage: 1 },
  });
  const log = board.output();
  expect(log).not.toMatch(/peerStatus|\b(reviews|usage|level)\W{0,4}[1-4]\b/i);
  for (const sealed of ['b3Vycw==', 'Z3JhY2U=', 'bGludXM='])
    expect(log).not.toContain(sealed);
}, 60_000);

test('a page opened through any public edge gets no statuses', async () => {
  for (const edge of EDGES) {
    const body = await data(edge);
    expect(body.mrs).toEqual([]);
    expect({ edge, has: 'peerStatus' in body }).toEqual({ edge, has: false });
  }
}, 60_000);
