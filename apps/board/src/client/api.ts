import type { DeclineReason } from '../peer/envelope.ts';
import type {
  BoardData,
  BoardMRWithReview,
  CommentThread,
  GeneralComment,
} from './types.ts';

/** The shape every board action's server round-trip normalizes into. `body`
    stays a loose grab-bag of the fields any action might reply with, since
    different actions read different keys off it (focused/queued/linked/…). */
export interface ActionResult {
  ok: boolean;
  status: number;
  body: {
    buddies?: import('@mattstack/rt-client').Owner[];
    focused?: boolean;
    queued?: boolean;
    noteReason?: 'no-key' | 'unavailable';
    linked?: boolean;
    status?: string;
    reactions?: string[];
    reason?: string;
    /** A GitHub merge that joined the forge's merge queue instead of landing. */
    mergeQueued?: { position: number | null; state: string };
    synced?: string;
    stopped?: string;
    cancelled?: boolean;
    provisioned?: boolean;
    /** The launch was refused before any pane opened; the row's reason. */
    refused?: string;
  } | null;
  text: string;
}

/** POST one board action and normalize its response -- never throws: a
    network failure (fetch rejects) comes back as the same typed shape a
    non-ok HTTP response would, so every caller has one failure branch. */
export async function postAction(
  path: string,
  payload: unknown,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<ActionResult> {
  try {
    const r = await fetcher(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(signal && { signal }),
    });
    const text = await r.text();
    let body: ActionResult['body'] = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    return { ok: r.ok, status: r.status, body, text };
  } catch {
    return { ok: false, status: 0, body: null, text: '' };
  }
}

/** End a one-click rebase while it waits on the forge. `cancelled` is false
    when the chain had already moved on to the local sync. */
export function cancelRebase(
  mrUrl: string,
  fetcher: typeof fetch = fetch
): Promise<ActionResult> {
  return postAction('/rebase/cancel', { mrUrl }, fetcher);
}

/** Give a peer's ask the go-ahead; `alwaysAllow` also starts that peer's
    later asks without waiting. */
export function acceptAsk(
  id: string,
  alwaysAllow: boolean,
  fetcher: typeof fetch = fetch
): Promise<ActionResult> {
  return postAction(
    '/asks/accept',
    alwaysAllow ? { id, alwaysAllow } : { id },
    fetcher
  );
}

/** Turn a peer's ask down, with an optional reason and note for them. */
export function declineAsk(
  id: string,
  reason: DeclineReason | null,
  note: string,
  fetcher: typeof fetch = fetch
): Promise<ActionResult> {
  const trimmed = note.trim();
  return postAction(
    '/asks/decline',
    {
      id,
      ...(reason ? { reason } : {}),
      ...(trimmed ? { note: trimmed } : {}),
    },
    fetcher
  );
}

/** Add or remove a peer from the always-allowed list. */
export function setAlwaysAllow(
  username: string,
  allow: boolean,
  fetcher: typeof fetch = fetch
): Promise<ActionResult> {
  return postAction('/asks/always-allow', { username, allow }, fetcher);
}

/** The board's own snapshot. Deliberately doesn't gate on `r.ok` -- a non-ok
    response with a JSON body still resolves here, matching today's board
    (which never checked status before parsing /data.json). */
export function getData(
  fresh = false,
  signal?: AbortSignal
): Promise<BoardData> {
  return fetch(
    fresh ? '/data.json?fresh=1' : '/data.json',
    signal ? { signal } : undefined
  ).then(r => r.json() as Promise<BoardData>);
}

/** A scoped, single-member refresh -- the 15s poll and the "refresh now"
    button use this instead of the whole-team snapshot. */
export function getMember(
  username: string,
  { fresh = false }: { fresh?: boolean } = {}
): Promise<{ mrs: BoardMRWithReview[]; fetchedAt: number }> {
  const query = `u=${encodeURIComponent(username)}${fresh ? '&fresh=1' : ''}`;
  return fetch(`/member?${query}`).then(r =>
    r.ok
      ? (r.json() as Promise<{ mrs: BoardMRWithReview[]; fetchedAt: number }>)
      : Promise.reject(new Error('bad status'))
  );
}

export type ThreadWriteOutcome =
  | { ok: true; threads: CommentThread[]; comments: GeneralComment[] }
  | { ok: false; error: string };

/** One drawer thread write (reply or resolve), answered with the MR's
    refreshed threads. Never throws: every failure carries the text to show. */
export async function postThreadWrite(
  path: '/discussions/reply' | '/discussions/resolve',
  payload: Record<string, unknown>,
  fetcher: typeof fetch = fetch
): Promise<ThreadWriteOutcome> {
  const r = await postAction(path, payload, fetcher);
  if (!r.ok) {
    const error =
      (r.body as { error?: unknown } | null)?.error ??
      (r.text ||
        (r.status ? `failed (${r.status})` : "couldn't reach the board"));
    return { ok: false, error: String(error) };
  }
  try {
    const d = JSON.parse(r.text) as {
      threads: CommentThread[];
      comments?: GeneralComment[];
    };
    return { ok: true, threads: d.threads, comments: d.comments ?? [] };
  } catch {
    return { ok: false, error: 'unreadable response from the board' };
  }
}

/** An MR's review threads plus general (non-thread) comments, for the
    comments drawer. `comments` defaults to `[]` for older servers that don't
    send it. */
export function getDiscussions(
  repo: string,
  iid: number,
  author: string
): Promise<{ threads: CommentThread[]; comments: GeneralComment[] }> {
  const params = new URLSearchParams({ repo, iid: String(iid), author });
  return fetch(`/discussions?${params}`)
    .then(r =>
      r.ok
        ? (r.json() as Promise<{
            threads: CommentThread[];
            comments?: GeneralComment[];
          }>)
        : Promise.reject(new Error('bad status'))
    )
    .then(d => ({
      threads: d.threads,
      comments: d.comments ?? [],
    }));
}
