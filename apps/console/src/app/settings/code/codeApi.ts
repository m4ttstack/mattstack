export type Diagnostic = { line: number; column: number; message: string };

export type Signature = { params: string[]; returns: string };

/** GET /api/settings/code/:key */
export type CodeLoad = {
  state: 'ok' | 'none' | 'incomplete' | 'held' | 'unsigned';
  ts: string;
  defaultTs: string;
  types: string;
  canEdit: boolean;
  readOnlyReason: string | null;
  /** The team's source file, relative to the org clone. */
  file: string;
  diagnostics: Diagnostic[];
  /** A save (`ts`) or removal (`ts: null`) on this Mac its push has not published yet. */
  unpublished: { ts: string | null } | null;
};

export type PreviewChange = {
  url: string;
  title: string;
  before: unknown;
  after: unknown;
};

/** POST /api/settings/code/:key/preview, as the board answers it. */
export type PreviewAnswer =
  | { kind: 'changes'; changed: PreviewChange[]; unchanged: number }
  | { kind: 'failed'; message: string }
  | { kind: 'diagnostics'; diagnostics: Diagnostic[] };

/** A write lands on this Mac first; `pushError` says why its push did not publish it. */
export type SaveAnswer =
  | { kind: 'saved'; pushError: string | null }
  | { kind: 'diagnostics'; diagnostics: Diagnostic[] };

export interface CodeSettingApi {
  load(key: string): Promise<CodeLoad>;
  preview(key: string, ts: string): Promise<PreviewAnswer>;
  save(key: string, ts: string): Promise<SaveAnswer>;
  reset(key: string): Promise<{ pushError: string | null }>;
}

type PushBody =
  | {
      ok: true;
      result: {
        committed: boolean;
        pushed: boolean;
        error: string | null;
        skipped: string | null;
      };
    }
  | { error: string };

/** Why the org push a write ran did not publish it; null when it did. */
function pushErrorOf(push: PushBody | undefined): string | null {
  if (!push) return 'the push did not answer';
  if ('error' in push) return push.error;
  const { committed, pushed, error, skipped } = push.result;
  if (error) return error;
  if (skipped) return `skipped: ${skipped}`;
  if (committed && !pushed) return 'the commit was not pushed';
  return null;
}

async function errorOf(res: Response): Promise<Error> {
  const body = (await res.json().catch(() => null)) as {
    error?: string;
  } | null;
  return new Error(body?.error ?? `${res.status} ${res.statusText}`);
}

const path = (key: string, team: string | null, rest = '') =>
  `/api/settings/code/${encodeURIComponent(key)}${rest}${
    team ? `?team=${encodeURIComponent(team)}` : ''
  }`;

const post = (url: string, body: unknown, method = 'POST') =>
  fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** The console's own code routes, for the team the settings page shows. */
export function liveCodeApi(team: string | null): CodeSettingApi {
  return {
    async load(key) {
      const res = await fetch(path(key, team));
      if (!res.ok) throw await errorOf(res);
      return (await res.json()) as CodeLoad;
    },
    async preview(key, ts) {
      const res = await post(path(key, null, '/preview'), { ts });
      if (res.status === 422) {
        const body = (await res.json()) as { diagnostics: Diagnostic[] };
        return { kind: 'diagnostics', diagnostics: body.diagnostics };
      }
      if (!res.ok) throw await errorOf(res);
      const body = (await res.json()) as
        | { ok: true; changed: PreviewChange[]; unchanged: number }
        | { ok: false; warning: { message: string } };
      return body.ok
        ? { kind: 'changes', changed: body.changed, unchanged: body.unchanged }
        : { kind: 'failed', message: body.warning.message };
    },
    async save(key, ts) {
      const res = await post(path(key, null), { ts, team }, 'PUT');
      if (res.status === 422) {
        const body = (await res.json()) as { diagnostics: Diagnostic[] };
        return { kind: 'diagnostics', diagnostics: body.diagnostics };
      }
      if (!res.ok) throw await errorOf(res);
      const body = (await res.json()) as { push?: PushBody };
      return { kind: 'saved', pushError: pushErrorOf(body.push) };
    },
    async reset(key) {
      const res = await fetch(path(key, team), { method: 'DELETE' });
      if (!res.ok) throw await errorOf(res);
      const body = (await res.json()) as { push?: PushBody };
      return { pushError: pushErrorOf(body.push) };
    },
  };
}
