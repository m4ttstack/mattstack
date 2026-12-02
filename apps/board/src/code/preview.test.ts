/// <reference path="./api.d.ts" />
import { describe, expect, test } from 'bun:test';

import { compileCode } from '@mattstack/code-settings/check';
import { loadSandbox } from '@mattstack/code-settings/sandbox';
import { FIXTURE_ROWS } from './fixtures.ts';
import { legacyRowCode } from './legacy.ts';
import { codePreviewResponse, PREVIEW_BODY_MAX } from './preview.ts';
import type { ServedRow } from './to-code-mr.ts';
import type { RowCode } from './types.ts';

const CTX: CodeCtx = {
  me: 'kim',
  now: '2026-11-21T12:00:00.000Z',
  roster: ['kim', 'ravi', 'noor'],
};

/** The served rows with the code the board shows for them now. */
const ROWS: (ServedRow & { code: RowCode })[] = FIXTURE_ROWS.slice(0, 6).map(
  row => ({
    ...row,
    code: legacyRowCode(row, CTX, {
      ready: undefined,
      readyActions: undefined,
      turn: undefined,
    }),
  })
);

function js(ts: string): string {
  const compiled = compileCode(ts);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  return compiled.js;
}

const READY_ALWAYS = js(
  `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: 'always', actions: [] };\n}\n`
);
const READY_THROWS = js(
  `export default function (mr: CodeMR): ReadyConfig {\n  throw new Error('no ready today');\n}\n`
);
/** The same ready reasons the rows show now, with a Slack post planned. */
const ACTIONS_ONLY = js(
  `export default function (mr: CodeMR): ReadyConfig {\n  return { ready: mr.slack.posted ? 'posted in Slack' : null, actions: [{ kind: 'slack' }] };\n}\n`
);

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/code/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const deps = (isLocal = true) => ({
  isLocal,
  rows: async () => ROWS,
  ctx: () => CTX,
  sandbox: loadSandbox,
});

describe('POST /code/preview', () => {
  test('a candidate that marks every row ready lists every row whose before was null', async () => {
    const res = await codePreviewResponse(
      post({ key: 'board.code.ready', js: READY_ALWAYS }),
      deps()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: true;
      changed: {
        url: string;
        title: string;
        before: unknown;
        after: unknown;
      }[];
      unchanged: number;
    };
    const wasNull = ROWS.filter(r => r.code.ready === null);
    expect(wasNull.length).toBeGreaterThan(0);
    expect(body.ok).toBe(true);
    expect(body.changed).toEqual(
      ROWS.filter(r => r.code.ready !== 'always').map(r => ({
        url: r.webUrl ?? '',
        title: r.title,
        before: { ready: r.code.ready, actions: r.code.plan },
        after: { ready: 'always', actions: [] },
      }))
    );
    expect(body.unchanged).toBe(ROWS.length - body.changed.length);
    for (const row of wasNull)
      expect(body.changed.map(c => c.url)).toContain(row.webUrl!);
  });

  test('an edit that changes only the actions lists every row, before and after as ready and actions', async () => {
    const res = await codePreviewResponse(
      post({ key: 'board.code.ready', js: ACTIONS_ONLY }),
      deps()
    );
    const body = (await res.json()) as {
      ok: true;
      changed: { url: string; before: unknown; after: unknown }[];
      unchanged: number;
    };
    expect(body.ok).toBe(true);
    expect(body.unchanged).toBe(0);
    expect(body.changed).toEqual(
      ROWS.map(r => ({
        url: r.webUrl ?? '',
        title: r.title,
        before: { ready: r.code.ready, actions: [] },
        after: { ready: r.code.ready, actions: [{ kind: 'slack' }] },
      }))
    );
  });

  test('a throwing candidate answers ok: false with its warning', async () => {
    const res = await codePreviewResponse(
      post({ key: 'board.code.ready', js: READY_THROWS }),
      deps()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: false;
      warning: { key: string; kind: string; message: string };
    };
    expect(body.ok).toBe(false);
    expect(body.warning.key).toBe('board.code.ready');
    expect(body.warning.kind).toBe('threw');
    expect(body.warning.message).toContain('no ready today');
  });

  test('a candidate that returns the wrong shape answers ok: false', async () => {
    const res = await codePreviewResponse(
      post({
        key: 'board.code.authorTurn',
        js: js(
          `export default function (): AuthorReason | null {\n  return 'lunch' as AuthorReason;\n}\n`
        ),
      }),
      deps()
    );
    const body = (await res.json()) as {
      ok: boolean;
      warning: { kind: string };
    };
    expect(body.ok).toBe(false);
    expect(body.warning.kind).toBe('shape');
  });

  test('an unknown key answers 400', async () => {
    const res = await codePreviewResponse(
      post({ key: 'board.title', js: READY_ALWAYS }),
      deps()
    );
    expect(res.status).toBe(400);
  });

  test('a body without js answers 400', async () => {
    const res = await codePreviewResponse(
      post({ key: 'board.code.ready' }),
      deps()
    );
    expect(res.status).toBe(400);
  });

  test('a non-local request answers 403', async () => {
    const res = await codePreviewResponse(
      post({ key: 'board.code.ready', js: READY_ALWAYS }),
      deps(false)
    );
    expect(res.status).toBe(403);
  });

  test('a non-JSON body is refused', async () => {
    const res = await codePreviewResponse(
      post('key=board.code.ready', { 'content-type': 'text/plain' }),
      deps()
    );
    expect(res.status).toBe(415);
    const bad = await codePreviewResponse(post('{not json'), deps());
    expect(bad.status).toBe(400);
  });

  test('a body over 256 KB answers 413', async () => {
    expect(PREVIEW_BODY_MAX).toBe(256 * 1024);
    const big = JSON.stringify({
      key: 'board.code.ready',
      js: `// ${'x'.repeat(PREVIEW_BODY_MAX)}\n${READY_ALWAYS}`,
    });
    const res = await codePreviewResponse(post(big), deps());
    expect(res.status).toBe(413);
  });

  test('a streamed body with no length is cut off at 256 KB', async () => {
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 8) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const req = new Request('http://localhost/code/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      duplex: 'half',
    });
    expect(req.headers.get('content-length')).toBeNull();
    const res = await codePreviewResponse(req, deps());
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(8);
  });

  test('only POST is allowed', async () => {
    const res = await codePreviewResponse(
      new Request('http://localhost/code/preview'),
      deps()
    );
    expect(res.status).toBe(405);
  });

  test('a preview saves nothing: the live rows keep their code', async () => {
    const before = ROWS.map(r => r.code.ready);
    await codePreviewResponse(
      post({ key: 'board.code.ready', js: READY_ALWAYS }),
      deps()
    );
    expect(ROWS.map(r => r.code.ready)).toEqual(before);
  });
});
