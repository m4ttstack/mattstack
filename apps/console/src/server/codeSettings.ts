import { deckAppUrl } from '@mattstack/app-server/event-bridge';
import {
  isLocalRequest,
  type LocalServer,
} from '@mattstack/app-server/local-request';
import {
  checkCode,
  compileCode,
  type Diagnostic,
} from '@mattstack/code-settings/check';
import {
  activeTeam,
  codeWriteRefusal,
  currentOrg,
  getDef,
  readCode,
  removeCode,
  SettingsOwnershipRefusal,
  SharedStoreWriteRefused,
  TEAM_NAME_RE,
  writeCode,
  type CodeMeta,
} from '@mattstack/rt-client';
import { Hono } from 'hono';

import { createOrgPusher, type PushOrg } from './settingsSync';

/** What the console needs from the board, which owns the code API. */
export interface CodeBoard {
  /** The editor's types file and each key's starting code; null when the board does not answer. */
  types(): Promise<{ types: string; defaults: Record<string, string> } | null>;
  /** The board's preview answer for compiled code; null when the board does not answer. */
  preview(
    key: string,
    js: string
  ): Promise<{ status: number; body: unknown } | null>;
}

interface CodeSettingsDeps {
  board?: CodeBoard;
  pushOrg?: PushOrg;
  /** The design fixture: reads go through, writes are refused. */
  readOnly?: boolean;
}

const BOARD_OFFLINE = { error: 'board-offline' } as const;
const FIXTURE_READ_ONLY = 'the design fixture is read-only';
const UNSIGNED =
  'Team code needs signed org data, and this org is not signed yet.';
const TYPES_TIMEOUT_MS = 5_000;
const PREVIEW_TIMEOUT_MS = 30_000;

async function boardFetch(
  path: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response | null> {
  const origin = await deckAppUrl('board');
  if (!origin) return null;
  try {
    return await fetch(`${origin.replace(/\/+$/, '')}${path}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
}

/** The board on this Mac, found through deck the way boardLink.ts finds it. */
export const liveCodeBoard: CodeBoard = {
  async types() {
    const res = await boardFetch('/code/types', {}, TYPES_TIMEOUT_MS);
    if (!res?.ok) return null;
    const body = (await res.json().catch(() => null)) as {
      types?: unknown;
      defaults?: unknown;
    } | null;
    return typeof body?.types === 'string' &&
      body.defaults !== null &&
      typeof body.defaults === 'object'
      ? {
          types: body.types,
          defaults: body.defaults as Record<string, string>,
        }
      : null;
  },
  async preview(key, js) {
    const res = await boardFetch(
      '/code/preview',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, js }),
      },
      PREVIEW_TIMEOUT_MS
    );
    if (!res) return null;
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: res.status, body: { error: text } };
    }
  },
};

const codeMeta = (key: string): CodeMeta | null => {
  const def = getDef(key);
  return def?.type === 'code' && def.code ? def.code : null;
};

/** The compiler's module-shape refusals first, then the type check. */
function diagnose(ts: string, types: string, meta: CodeMeta): Diagnostic[] {
  const compiled = compileCode(ts);
  if (!compiled.ok) return compiled.diagnostics;
  return checkCode(ts, types, { params: meta.params, returns: meta.returns });
}

/** The named team, or the active one; undefined for a name that is not a team's. */
function teamOf(named: unknown): string | null | undefined {
  if (named === undefined || named === null || named === '')
    return activeTeam().team;
  return typeof named === 'string' && TEAM_NAME_RE.test(named)
    ? named
    : undefined;
}

/** A refused write's status: whose role it is not, or a pause on shared writes. */
function refusalStatus(err: unknown): 403 | 409 | null {
  if (err instanceof SettingsOwnershipRefusal) return 403;
  if (err instanceof SharedStoreWriteRefused) return 409;
  return null;
}

/**
 * Routes are CHAINED and handlers INLINE for Hono's RPC inference (see
 * routes.ts). Every route answers local requests only.
 */
export function codeSettingsRoutes({
  board = liveCodeBoard,
  pushOrg = createOrgPusher(),
  readOnly = false,
}: CodeSettingsDeps = {}) {
  return new Hono()
    .use('/api/settings/code/*', async (c, next) => {
      if (!isLocalRequest(c.req.raw, c.env as LocalServer | undefined))
        return c.json({ error: 'forbidden' }, 403);
      if (readOnly && c.req.method !== 'GET')
        return c.json({ error: FIXTURE_READ_ONLY }, 403);
      return next();
    })
    .get('/api/settings/code/:key', async c => {
      const key = c.req.param('key');
      const meta = codeMeta(key);
      if (!meta) return c.json({ error: 'not a code setting' }, 404);
      const team = teamOf(c.req.query('team'));
      if (team === undefined) return c.json({ error: 'not a team name' }, 400);
      if (team === null) return c.json({ error: 'name a team' }, 400);
      const read = readCode(key, { team });
      const served = await board.types();
      if (!served) return c.json(BOARD_OFFLINE, 503);
      const defaultTs = served.defaults[key] ?? '';
      const ts =
        (read.kind === 'ok' || read.kind === 'incomplete') && read.ts !== null
          ? read.ts
          : defaultTs;
      const readOnlyReason =
        read.kind === 'unsigned' ? UNSIGNED : codeWriteRefusal(key, team);
      return c.json(
        {
          state: read.kind,
          ts,
          defaultTs,
          types: served.types,
          canEdit: readOnlyReason === null,
          readOnlyReason,
          diagnostics: diagnose(ts, served.types, meta),
        },
        200
      );
    })
    .post('/api/settings/code/:key/check', async c => {
      const key = c.req.param('key');
      const meta = codeMeta(key);
      if (!meta) return c.json({ error: 'not a code setting' }, 404);
      const body = (await c.req.json().catch(() => null)) as {
        ts?: unknown;
      } | null;
      if (typeof body?.ts !== 'string')
        return c.json({ error: 'expected { ts: string }' }, 400);
      const served = await board.types();
      if (!served) return c.json(BOARD_OFFLINE, 503);
      return c.json(
        { diagnostics: diagnose(body.ts, served.types, meta) },
        200
      );
    })
    .post('/api/settings/code/:key/preview', async c => {
      const key = c.req.param('key');
      if (!codeMeta(key)) return c.json({ error: 'not a code setting' }, 404);
      const body = (await c.req.json().catch(() => null)) as {
        ts?: unknown;
      } | null;
      if (typeof body?.ts !== 'string')
        return c.json({ error: 'expected { ts: string }' }, 400);
      const compiled = compileCode(body.ts);
      if (!compiled.ok)
        return c.json({ diagnostics: compiled.diagnostics }, 422);
      const answer = await board.preview(key, compiled.js);
      if (!answer) return c.json(BOARD_OFFLINE, 503);
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' },
      });
    })
    .put('/api/settings/code/:key', async c => {
      const key = c.req.param('key');
      const meta = codeMeta(key);
      if (!meta) return c.json({ error: 'not a code setting' }, 404);
      const body = (await c.req.json().catch(() => null)) as {
        ts?: unknown;
        team?: unknown;
      } | null;
      if (typeof body?.ts !== 'string')
        return c.json({ error: 'expected { ts: string, team: string }' }, 400);
      const team = teamOf(body.team);
      if (team === undefined) return c.json({ error: 'not a team name' }, 400);
      if (team === null) return c.json({ error: 'name a team' }, 400);
      const org = currentOrg();
      if (org === null) return c.json({ error: 'this Mac has no org' }, 409);
      if (readCode(key, { team }).kind === 'unsigned')
        return c.json({ error: UNSIGNED }, 409);
      const served = await board.types();
      if (!served) return c.json(BOARD_OFFLINE, 503);
      const diagnostics = diagnose(body.ts, served.types, meta);
      if (diagnostics.length > 0) return c.json({ diagnostics }, 422);
      const compiled = compileCode(body.ts);
      if (!compiled.ok)
        return c.json({ diagnostics: compiled.diagnostics }, 422);
      try {
        writeCode(key, team, body.ts, compiled.js);
      } catch (err) {
        const status = refusalStatus(err);
        if (status === null) throw err;
        return c.json({ error: (err as Error).message }, status);
      }
      const push = await pushOrg(org);
      return c.json({ saved: true as const, push: push.body }, 200);
    })
    .delete('/api/settings/code/:key', async c => {
      const key = c.req.param('key');
      if (!codeMeta(key)) return c.json({ error: 'not a code setting' }, 404);
      const team = teamOf(c.req.query('team'));
      if (team === undefined) return c.json({ error: 'not a team name' }, 400);
      if (team === null) return c.json({ error: 'name a team' }, 400);
      const org = currentOrg();
      if (org === null) return c.json({ error: 'this Mac has no org' }, 409);
      try {
        removeCode(key, team);
      } catch (err) {
        const status = refusalStatus(err);
        if (status === null) throw err;
        return c.json({ error: (err as Error).message }, status);
      }
      const push = await pushOrg(org);
      return c.json({ saved: true as const, push: push.body }, 200);
    });
}
