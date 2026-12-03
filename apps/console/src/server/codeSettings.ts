import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  hasLocalOrigin,
  isLocalRequest,
  type LocalServer,
} from '@mattstack/app-server/local-request';
import {
  checkCode,
  compileCode,
  type Diagnostic,
} from '@mattstack/code-settings/check';
import { CONVERSIONS } from '@mattstack/code-settings/convert';
import {
  activeTeam,
  allDefs,
  codeFileRel,
  codeReplaceable,
  codeReplacing,
  codeWriteRefusal,
  currentOrg,
  getDef,
  readCode,
  removeCode,
  SettingsOwnershipRefusal,
  SharedStoreWriteRefused,
  TEAM_NAME_RE,
  teamBoardSettings,
  unpublishedCode,
  writeCode,
  type CodeMeta,
} from '@mattstack/rt-client';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';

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
const DECK_TIMEOUT_MS = 2_000;
const TYPES_TIMEOUT_MS = 5_000;
const PREVIEW_TIMEOUT_MS = 30_000;
/** The board's own cap on a preview body; source past it is refused everywhere. */
const CODE_MAX_BYTES = 256 * 1024;
const TOO_LARGE = { error: 'the code is larger than 256 KB' } as const;
const tooLarge = (ts: string) => Buffer.byteLength(ts, 'utf8') > CODE_MAX_BYTES;
/** JSON escaping can grow source under the cap, so the body gets room for it. */
const BODY_MAX_BYTES = 2 * CODE_MAX_BYTES + 4096;
const limitBody = bodyLimit({
  maxSize: BODY_MAX_BYTES,
  onError: c => c.json({ error: 'the request body is too large' }, 413),
});

/** The one fetch call these helpers make, so a test can stand in for it. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * The board's loopback origin from deck's status. Deck's row also carries a
 * display url (https://board.mattstack), which only the viewer app resolves,
 * so a server-side fetch takes the port. Where deck writes api.json mirrors
 * app-server's event-bridge, which keeps that path private.
 */

export async function boardLoopbackOrigin(
  opts: { stateDir?: string; fetch?: FetchLike } = {}
): Promise<string | null> {
  const fetchImpl: FetchLike = opts.fetch ?? fetch;
  const stateDir =
    opts.stateDir ??
    process.env.LOCAL_STATE_DIR ??
    join(process.env.HOME ?? homedir(), '.mattstack', 'deck');
  try {
    const info = JSON.parse(
      await readFile(join(stateDir, 'api.json'), 'utf8')
    ) as { port?: unknown };
    if (!Number.isInteger(info.port)) return null;
    const res = await fetchImpl(`http://127.0.0.1:${info.port}/api/v1/status`, {
      signal: AbortSignal.timeout(DECK_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      apps?: { name?: unknown; port?: unknown }[];
    };
    const row = (body.apps ?? []).find(a => a.name === 'board');
    return Number.isInteger(row?.port) ? `http://127.0.0.1:${row!.port}` : null;
  } catch {
    return null;
  }
}

/** The board's code routes over HTTP; every failure to answer reads as null, which callers answer as board-offline. */
export function createLiveCodeBoard(
  deps: {
    origin?: () => Promise<string | null>;
    fetch?: FetchLike;
  } = {}
): CodeBoard {
  const origin = deps.origin ?? (() => boardLoopbackOrigin());
  const fetchImpl: FetchLike = deps.fetch ?? fetch;

  async function boardFetch(
    path: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<{ res: Response; text: string } | null> {
    const base = await origin();
    if (!base) return null;
    try {
      const res = await fetchImpl(`${base}${path}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { res, text: await res.text() };
    } catch {
      return null;
    }
  }

  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  };

  return {
    async types() {
      const got = await boardFetch('/code/types', {}, TYPES_TIMEOUT_MS);
      if (!got?.res.ok) return null;
      const body = parse(got.text) as {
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
      const got = await boardFetch(
        '/code/preview',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key, js }),
        },
        PREVIEW_TIMEOUT_MS
      );
      // A board without the route (older) or a failing one cannot preview.
      if (!got || got.res.status === 404 || got.res.status >= 500) return null;
      const body = parse(got.text);
      if (body !== undefined) return { status: got.res.status, body };
      return got.res.ok
        ? null
        : { status: got.res.status, body: { error: got.text.trim() } };
    },
  };
}

/** The board on this Mac, at the loopback port deck reports for it. */
export const liveCodeBoard: CodeBoard = createLiveCodeBoard();

/** Bun's server as Hono passes it in `c.env`; 0 seconds lifts the idle timeout for one request. */
type BunTimeout = { timeout?: (req: Request, seconds: number) => void };

/** A push can wait out a running one and then its own round, past the server's 255 s idle timeout. */
const holdOpen = (c: { env: unknown; req: { raw: Request } }) =>
  (c.env as BunTimeout | undefined)?.timeout?.(c.req.raw, 0);

const codeMeta = (key: string): CodeMeta | null => {
  const def = getDef(key);
  return def?.type === 'code' && def.code ? def.code : null;
};

/** The compiler's module-shape refusals first, then the type check; the compiled JS when both pass. */
function diagnose(
  ts: string,
  types: string,
  meta: CodeMeta
): { diagnostics: Diagnostic[]; js: string | null } {
  const compiled = compileCode(ts);
  if (!compiled.ok) return { diagnostics: compiled.diagnostics, js: null };
  const diagnostics = checkCode(ts, types, {
    params: meta.params,
    returns: meta.returns,
  });
  return { diagnostics, js: diagnostics.length === 0 ? compiled.js : null };
}

/** The named team, or the active one; undefined for a name that is not a team's. */
/** A team with no code for `key` starts editing from its old settings as
    code, as `rt settings code convert` would write them, so a save does not
    drop what they did (the ready actions, say); null when they work as the
    built-in function or cannot be read. */
function fromOldSettings(key: string, team: string): string | null {
  const conversion = CONVERSIONS.find(c => c.key === key);
  if (!conversion) return null;
  try {
    return conversion.generate(teamBoardSettings({ team }));
  } catch {
    return null;
  }
}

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
  const guard = async (
    c: Context,
    next: () => Promise<void>
  ): Promise<Response | void> => {
    if (!isLocalRequest(c.req.raw, c.env as LocalServer | undefined))
      return c.json({ error: 'forbidden' }, 403);
    // routes.ts guards every API write the same way; these routes repeat
    // it so they stay safe mounted on their own.
    if (c.req.method !== 'GET' && !hasLocalOrigin(c.req.raw))
      return c.json({ error: 'forbidden' }, 403);
    // The fixture still checks and previews an edit; only saves and removals write.
    if (readOnly && (c.req.method === 'PUT' || c.req.method === 'DELETE'))
      return c.json({ error: FIXTURE_READ_ONLY }, 403);
    if (c.req.method === 'GET') return next();
    return limitBody(c, next);
  };
  return new Hono()
    .use('/api/settings/code', guard)
    .use('/api/settings/code/*', guard)
    .get('/api/settings/code', c => {
      const team = teamOf(c.req.query('team'));
      if (team === undefined) return c.json({ error: 'not a team name' }, 400);
      const settings = allDefs()
        .filter(d => d.type === 'code' && d.code)
        .map(d => ({
          key: d.key,
          description: d.description,
          signature: { params: d.code!.params, returns: d.code!.returns },
          state: team === null ? null : readCode(d.key, { team }).kind,
        }));
      // Old keys team code replaces, as a write of one warns: the code keys
      // that replace it, and the ones with no running code that still use it.
      const replaced =
        team === null
          ? {}
          : Object.fromEntries(
              allDefs()
                .map(d => {
                  const by = codeReplacing(d.key, team);
                  const still = codeReplaceable(d.key).filter(
                    k => !by.includes(k)
                  );
                  return [d.key, { by, still }] as const;
                })
                .filter(([, r]) => r.by.length > 0)
            );
      return c.json({ team, settings, replaced }, 200);
    })
    .get('/api/settings/code/:key', async c => {
      const key = c.req.param('key');
      const meta = codeMeta(key);
      if (!meta) return c.json({ error: 'not a code setting' }, 404);
      const team = teamOf(c.req.query('team'));
      if (team === undefined) return c.json({ error: 'not a team name' }, 400);
      if (team === null) return c.json({ error: 'name a team' }, 400);
      const org = currentOrg() ?? undefined;
      const read = readCode(key, { team, org });
      // A save not committed yet (its push failed first) stays in the clone;
      // the editor shows it, so the next save builds on it. One the daemon
      // committed but could not push is not caught until plan 4 signs locally
      // (unpublishedCode says why).
      const unpublished = unpublishedCode(key, team, { org });
      const served = await board.types();
      if (!served) return c.json(BOARD_OFFLINE, 503);
      const defaultTs = served.defaults[key] ?? '';
      const signedTs =
        (read.kind === 'ok' || read.kind === 'incomplete') && read.ts !== null
          ? read.ts
          : read.kind === 'none'
            ? (fromOldSettings(key, team) ?? defaultTs)
            : defaultTs;
      const ts = unpublished ? (unpublished.ts ?? defaultTs) : signedTs;
      const readOnlyReason = readOnly
        ? FIXTURE_READ_ONLY
        : read.kind === 'unsigned'
          ? UNSIGNED
          : (codeWriteRefusal(key, team, { org })?.message ?? null);
      return c.json(
        {
          state: read.kind,
          ts,
          defaultTs,
          types: served.types,
          canEdit: readOnlyReason === null,
          readOnlyReason,
          diagnostics: diagnose(ts, served.types, meta).diagnostics,
          unpublished,
          file: codeFileRel(team, key, 'ts'),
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
      if (tooLarge(body.ts)) return c.json(TOO_LARGE, 413);
      const served = await board.types();
      if (!served) return c.json(BOARD_OFFLINE, 503);
      return c.json(
        { diagnostics: diagnose(body.ts, served.types, meta).diagnostics },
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
      if (tooLarge(body.ts)) return c.json(TOO_LARGE, 413);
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
        return c.json({ error: 'expected { ts: string, team?: string }' }, 400);
      if (tooLarge(body.ts)) return c.json(TOO_LARGE, 413);
      const team = teamOf(body.team);
      if (team === undefined) return c.json({ error: 'not a team name' }, 400);
      if (team === null) return c.json({ error: 'name a team' }, 400);
      const org = currentOrg();
      if (org === null) return c.json({ error: 'this Mac has no org' }, 409);
      if (readCode(key, { team, org }).kind === 'unsigned')
        return c.json({ error: UNSIGNED }, 409);
      // The final refusal first: a member's save is refused for the role
      // before the board or the type check is asked.
      const refusal = codeWriteRefusal(key, team, { org });
      if (refusal)
        return c.json(
          { error: refusal.message },
          refusal.kind === 'role' ? 403 : 409
        );
      const served = await board.types();
      if (!served) return c.json(BOARD_OFFLINE, 503);
      const { diagnostics, js } = diagnose(body.ts, served.types, meta);
      if (js === null) return c.json({ diagnostics }, 422);
      try {
        writeCode(key, team, body.ts, js, { org });
      } catch (err) {
        const status = refusalStatus(err);
        if (status === null) throw err;
        return c.json({ error: (err as Error).message }, status);
      }
      holdOpen(c);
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
      let removed: boolean;
      try {
        removed = removeCode(key, team, { org });
      } catch (err) {
        const status = refusalStatus(err);
        if (status === null) throw err;
        return c.json({ error: (err as Error).message }, status);
      }
      // Pushed either way: a DELETE retried after a failed push finds the
      // files gone, and its push is what carries the removal.
      holdOpen(c);
      const push = await pushOrg(org);
      return c.json({ saved: removed, push: push.body }, 200);
    });
}
