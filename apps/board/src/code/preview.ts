/// <reference path="./api.d.ts" />
import type { Sandbox } from '@mattstack/code-settings/sandbox';
import { requireJsonBody } from '../local.ts';
import { FIELD, isCodeKey, runCandidate, warning } from './runner.ts';
import { toCodeMR, type ServedRow } from './to-code-mr.ts';
import { CODE_KEYS, type RowCode } from './types.ts';

export const PREVIEW_BODY_MAX = 256 * 1024;

export type PreviewDeps = {
  isLocal: boolean;
  /** The rows the board serves now, each with the code it shows. */
  rows: () => Promise<(ServedRow & { code: RowCode })[]>;
  ctx: () => CodeCtx;
  sandbox: () => Promise<Sandbox>;
};

/** The body as text, or null once it passes `max` bytes; a streamed body
    with no length stops being read there. */
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** POST /code/preview: runs a candidate over the current rows with the
    board's limits and checks and lists what would change. Saves nothing. */
export async function codePreviewResponse(
  req: Request,
  deps: PreviewDeps
): Promise<Response> {
  if (req.method !== 'POST')
    return new Response('method not allowed', { status: 405 });
  if (!deps.isLocal) return new Response('forbidden', { status: 403 });
  const notJson = requireJsonBody(req);
  if (notJson) return notJson;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > PREVIEW_BODY_MAX)
    return new Response('body too large', { status: 413 });
  const text = await readCapped(req, PREVIEW_BODY_MAX);
  if (text === null) return new Response('body too large', { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response('invalid json', { status: 400 });
  }
  const { key, js } = (body ?? {}) as { key?: unknown; js?: unknown };
  if (!isCodeKey(key) || typeof js !== 'string')
    return new Response(
      `expected { key: ${Object.keys(CODE_KEYS).join(' | ')}, js: string }`,
      { status: 400 }
    );

  let sandbox: Sandbox;
  try {
    sandbox = await deps.sandbox();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({
      ok: false,
      warning: warning(
        key,
        'load',
        `The code sandbox did not start: ${message}`
      ),
    });
  }
  const rows = await deps.rows();
  const ran = runCandidate(
    key,
    sandbox,
    js,
    rows.map(row => ({ url: row.webUrl ?? '', mr: toCodeMR(row) })),
    deps.ctx()
  );
  if (!ran.ok) return Response.json({ ok: false, warning: ran.warning });
  const changed: {
    url: string;
    title: string;
    before: unknown;
    after: unknown;
  }[] = [];
  rows.forEach((row, i) => {
    const before = row.code[FIELD[key]];
    const after = ran.values[i];
    if (!same(before, after))
      changed.push({ url: row.webUrl ?? '', title: row.title, before, after });
  });
  return Response.json({
    ok: true,
    changed,
    unchanged: rows.length - changed.length,
  });
}
