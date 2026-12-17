import {
  parseEnvelope,
  type DraftEnvelope,
  type Envelope,
} from './envelope.ts';

/** The relay's answer to `GET /status`: everyone with a live status, and the
    sealed ones received after the cursor asked for. */
export interface StatusPage {
  cursor: number;
  boards: string[];
  statuses: Record<string, { sealed: string; receivedAt: number }>;
}

/** "unsupported" is a relay that predates the route (404). */
type Sent = 'ok' | 'unsupported' | 'failed';

export interface SwitchboardClient {
  /** Resolves to the HTTP status, or "network" when the relay is unreachable. */
  publish(d: DraftEnvelope): Promise<number | 'network'>;
  /** Pending envelopes oldest-first, "unauthorized" when the relay rejected the
      token (401), or null for any other failed relay call. 401 is called out
      separately because it is the one failure a human can fix: the board's
      token was revoked or never valid, and the UI says so. */
  inbox(): Promise<Envelope[] | null | 'unauthorized'>;
  ack(ids: string[]): Promise<boolean>;
  /** Enrolled usernames, or null when the relay can't say (older relay
      without /peers, a bad body, or a network failure) -- callers treat
      null as "don't filter". */
  peers(): Promise<string[] | null>;
  /** Every enrolled board, asks on or off; null when the relay can't say. */
  enrolled(): Promise<string[] | null>;
  /** Tells the relay whether this board takes asks, so senders' pickers drop
      it. */
  setAsksEnabled(enabled: boolean): Promise<Sent>;
  /** Replaces this board's sealed room status. */
  putStatus(sealed: string): Promise<Sent>;
  clearStatus(): Promise<Sent>;
  /** Null when the relay can't say. */
  statusesSince(since: number): Promise<StatusPage | 'unsupported' | null>;
}

const REQUEST_MS = 10_000;

function isStatusPage(v: unknown): v is StatusPage {
  const { cursor, boards, statuses } = (v ?? {}) as Record<string, unknown>;
  return (
    typeof cursor === 'number' &&
    Array.isArray(boards) &&
    boards.every(b => typeof b === 'string') &&
    typeof statuses === 'object' &&
    statuses !== null &&
    Object.values(statuses).every(s => typeof s?.sealed === 'string')
  );
}

export function makeSwitchboardClient(
  url: string,
  token: string,
  fetchFn: typeof fetch = fetch
): SwitchboardClient {
  const base = url.replace(/\/+$/, '');
  const headers = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  async function send(
    path: string,
    method: 'PUT' | 'DELETE',
    body?: unknown
  ): Promise<Sent> {
    try {
      const res = await fetchFn(`${base}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(REQUEST_MS),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (res.status === 404) return 'unsupported';
      return res.ok ? 'ok' : 'failed';
    } catch {
      return 'failed';
    }
  }
  return {
    async publish(d) {
      try {
        const res = await fetchFn(`${base}/envelopes`, {
          method: 'POST',
          headers,
          body: JSON.stringify(d),
        });
        return res.status;
      } catch {
        return 'network';
      }
    },
    async inbox() {
      try {
        const res = await fetchFn(`${base}/inbox`, { headers });
        if (res.status === 401) return 'unauthorized';
        if (!res.ok) return null;
        const body = (await res.json()) as { envelopes?: unknown[] };
        if (!Array.isArray(body.envelopes)) return null;
        return body.envelopes
          .map(parseEnvelope)
          .filter((e): e is Envelope => e !== null);
      } catch {
        return null;
      }
    },
    async peers() {
      try {
        const res = await fetchFn(`${base}/peers`, { headers });
        if (!res.ok) return null;
        const body = (await res.json()) as {
          peers?: unknown;
          askable?: unknown;
        };
        if (
          !Array.isArray(body.peers) ||
          body.peers.some(p => typeof p !== 'string')
        )
          return null;
        const askable = body.askable;
        if (Array.isArray(askable) && askable.every(p => typeof p === 'string'))
          return askable as string[];
        return body.peers as string[];
      } catch {
        return null;
      }
    },
    async enrolled() {
      try {
        const res = await fetchFn(`${base}/peers`, { headers });
        if (!res.ok) return null;
        const body = (await res.json()) as { peers?: unknown };
        if (
          !Array.isArray(body.peers) ||
          body.peers.some(p => typeof p !== 'string')
        )
          return null;
        return body.peers as string[];
      } catch {
        return null;
      }
    },
    setAsksEnabled: enabled => send('/boards/self/asks', 'PUT', { enabled }),
    putStatus: sealed => send('/status', 'PUT', { sealed }),
    clearStatus: () => send('/status', 'DELETE'),
    async statusesSince(since) {
      try {
        const res = await fetchFn(`${base}/status?since=${since}`, {
          headers,
          signal: AbortSignal.timeout(REQUEST_MS),
        });
        if (res.status === 404) return 'unsupported';
        if (!res.ok) return null;
        const body: unknown = await res.json();
        return isStatusPage(body) ? body : null;
      } catch {
        return null;
      }
    },
    async ack(ids) {
      if (!ids.length) return true;
      try {
        const res = await fetchFn(`${base}/inbox/ack`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ids }),
        });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}
