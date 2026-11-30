/** The peer-message contract shared by the board's peer client and the
    switchboard relay. The relay never inspects payloads; every payload parser
    here is used only by the RECEIVING board when it materializes. */

export type NudgeResult = 'pending' | 'launched' | 'rejected' | 'expired';

export const DECLINE_REASONS = {
  busy: 'busy right now',
  'not-my-area': 'not my area',
  later: 'ask me later',
} as const;
export type DeclineReason = keyof typeof DECLINE_REASONS;

/** The ask flavors boards send each other. `review-request` (first look) and
    `re-review-request` go author -> reviewer about the author's MR;
    `respond-request` goes reviewer -> author asking them to answer review
    feedback. All three share one payload shape; older boards drop the types
    they don't know, and the sender's chip self-expires. */
export type AskKind = 'review' | 're-review' | 'respond';

/** What a sender builds. The relay stamps `from` (from the auth token) and
    `receivedAt` (its own clock -- the only clock freshness may be judged on). */
export interface DraftEnvelope {
  id: string;
  to: string;
  type: string;
  sentAt: number;
  payload: unknown;
}

export interface Envelope extends DraftEnvelope {
  from: string;
  receivedAt: number;
}

/** `parked` and `stopped` describe the reviewer's gate, not its lane: a
    board older than them stores the status and shows nothing for it. A
    respond-state reuses the payload with the respond lane's own statuses. */
export type WireReviewStatus =
  'queued' | 'reviewing' | 'done' | 'error' | 'parked' | 'stopped';

export interface ReviewStatePayload {
  mrUrl: string;
  iid: number;
  status: WireReviewStatus | (string & {});
  outcome?: string;
  updatedAt: number;
  /** On a respond-state or review-state: the inbound ask this report answers,
      echoed back so the asker retires by identity instead of comparing two
      boards' clocks. */
  nudgeId?: string;
  /** On an `error` or a `stopped`: why the run ended, in words the asker's
      band shows. */
  reason?: string;
  /** On a `parked`: the reviewer board's clock when its gate parked. */
  parkedAt?: number;
  /** The reason, sealed to the board it went to. */
  sealed?: string;
}

/** What a hold is called where its own words are not: the only thing that
    tells it from an agent that failed. */
export const HELD_REASON = 'review held';

/** A review lane's status as a peer board receives it. `held` goes out as
    `error` with its reason: a board older than `held` would store it and
    leave the asker with no ending. */
export function wireReviewStatus(
  status: string,
  message: string | undefined
): { status: string; reason?: string } {
  if (status === 'held')
    return { status: 'error', reason: message || HELD_REASON };
  return { status };
}

export interface ReReviewRequestPayload {
  mrUrl: string;
  iid: number;
  note?: string;
  title?: string;
  sourceBranch?: string;
  /** The note, title and branch, sealed to the teammate that was asked. The
      plain ones come only from a board older than this. */
  sealed?: string;
}

export interface NudgeOutcomePayload {
  mrUrl: string;
  iid: number;
  /** Envelope id of the originating re-review-request. */
  nudgeId: string;
  result: NudgeResult;
  reason?: string;
  /** A person declined, as opposed to a board rule refusing. */
  declined?: true;
  declineNote?: string;
  /** The decline note and any free-text reason, sealed to the asker. */
  sealed?: string;
}

/** Switchboard usernames are GitLab usernames, canonicalized. One board per username. */
export function canonicalUsername(u: string): string {
  return u.trim().toLowerCase();
}

export function makeEnvelope(
  to: string,
  type: string,
  payload: unknown,
  now: number = Date.now()
): DraftEnvelope {
  return {
    id: crypto.randomUUID(),
    to: to === '*' ? '*' : canonicalUsername(to),
    type,
    sentAt: now,
    payload,
  };
}

export function askWireType(kind: AskKind | undefined): string {
  return kind === 'review'
    ? 'review-request'
    : kind === 'respond'
      ? 'respond-request'
      : 're-review-request';
}

/** Draft the ask envelope for one of this board's own MRs. The wire type is
    the only thing kind changes; both asks share ReReviewRequestPayload. Its
    text goes in sealed (see `sealedAsk`), so a draft takes none. */
export function buildAskDraft(
  reviewer: string,
  kind: AskKind,
  payload: Pick<ReReviewRequestPayload, 'mrUrl' | 'iid'>,
  now: number = Date.now()
): DraftEnvelope {
  return makeEnvelope(reviewer, askWireType(kind), payload, now);
}

export function parseDraftEnvelope(body: unknown): DraftEnvelope | null {
  if (!body || typeof body !== 'object') return null;
  const { id, to, type, sentAt, payload } = body as Record<string, unknown>;
  if (typeof id !== 'string' || !id) return null;
  if (typeof to !== 'string' || !to.trim()) return null;
  if (typeof type !== 'string' || !type) return null;
  if (typeof sentAt !== 'number' || !Number.isFinite(sentAt)) return null;
  if (payload === undefined) return null;
  return {
    id,
    to: to === '*' ? '*' : canonicalUsername(to),
    type,
    sentAt,
    payload,
  };
}

export function parseEnvelope(v: unknown): Envelope | null {
  const draft = parseDraftEnvelope(v);
  if (!draft) return null;
  const { from, receivedAt } = v as Record<string, unknown>;
  if (typeof from !== 'string' || !from) return null;
  if (typeof receivedAt !== 'number' || !Number.isFinite(receivedAt))
    return null;
  return { ...draft, from: canonicalUsername(from), receivedAt };
}

function isSealed(v: unknown): v is string | undefined {
  return v === undefined || typeof v === 'string';
}

function mrBase(p: unknown): { mrUrl: string; iid: number } | null {
  if (!p || typeof p !== 'object') return null;
  const { mrUrl, iid } = p as Record<string, unknown>;
  if (typeof mrUrl !== 'string' || !mrUrl) return null;
  if (typeof iid !== 'number' || !Number.isFinite(iid)) return null;
  return { mrUrl, iid };
}

export const READY_NOTICE_TYPE = 'ready-notice';

/** A board telling its teammates one of its MRs is ready for review. Routing
    facts only: the receiver already knows the sender from the envelope. */
export interface ReadyNoticePayload {
  mrUrl: string;
  iid: number;
}

export function parseReadyNoticePayload(p: unknown): ReadyNoticePayload | null {
  return mrBase(p);
}

export function parseReviewStatePayload(p: unknown): ReviewStatePayload | null {
  const base = mrBase(p);
  if (!base) return null;
  const { status, outcome, updatedAt, nudgeId, reason, parkedAt, sealed } =
    p as Record<string, unknown>;
  if (!isSealed(sealed)) return null;
  if (typeof status !== 'string' || !status) return null;
  if (outcome !== undefined && typeof outcome !== 'string') return null;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  if (nudgeId !== undefined && typeof nudgeId !== 'string') return null;
  if (reason !== undefined && typeof reason !== 'string') return null;
  if (
    parkedAt !== undefined &&
    (typeof parkedAt !== 'number' || !Number.isFinite(parkedAt))
  )
    return null;
  return {
    ...base,
    status,
    outcome: outcome as string | undefined,
    updatedAt,
    nudgeId: nudgeId as string | undefined,
    reason: reason as string | undefined,
    ...(parkedAt !== undefined ? { parkedAt } : {}),
    ...(sealed !== undefined ? { sealed } : {}),
  };
}

export function parseReReviewRequestPayload(
  p: unknown
): ReReviewRequestPayload | null {
  const base = mrBase(p);
  if (!base) return null;
  const { note, title, sourceBranch, sealed } = p as Record<string, unknown>;
  if (!isSealed(sealed)) return null;
  if (note !== undefined && typeof note !== 'string') return null;
  if (title !== undefined && typeof title !== 'string') return null;
  if (sourceBranch !== undefined && typeof sourceBranch !== 'string')
    return null;
  return {
    ...base,
    note: note as string | undefined,
    title: title as string | undefined,
    sourceBranch: sourceBranch as string | undefined,
    ...(sealed !== undefined ? { sealed } : {}),
  };
}

const NUDGE_RESULTS: NudgeResult[] = [
  'pending',
  'launched',
  'rejected',
  'expired',
];

export function parseNudgeOutcomePayload(
  p: unknown
): NudgeOutcomePayload | null {
  const base = mrBase(p);
  if (!base) return null;
  const { nudgeId, result, reason, declined, declineNote, sealed } =
    p as Record<string, unknown>;
  if (!isSealed(sealed)) return null;
  if (typeof nudgeId !== 'string' || !nudgeId) return null;
  if (
    typeof result !== 'string' ||
    !(NUDGE_RESULTS as string[]).includes(result)
  )
    return null;
  if (reason !== undefined && typeof reason !== 'string') return null;
  if (declined !== undefined && declined !== true) return null;
  if (declineNote !== undefined && typeof declineNote !== 'string') return null;
  return {
    ...base,
    nudgeId,
    result: result as NudgeResult,
    reason: reason as string | undefined,
    ...(declined === true ? { declined: true as const } : {}),
    ...(typeof declineNote === 'string' ? { declineNote } : {}),
    ...(sealed !== undefined ? { sealed } : {}),
  };
}
