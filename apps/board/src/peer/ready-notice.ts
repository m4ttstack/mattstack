import { Database } from 'bun:sqlite';

import { brand } from '@mattstack/brand/names';
import type { StepOutcome } from '../ready-actions.ts';
import { getStateDb, persistOrWarn, runCriticalWrite } from '../state/index.ts';
import {
  deleteKvValue,
  getKvValue,
  listKvValues,
  setKvValue,
  setKvValueIfAbsent,
} from '../state/kv-blob.ts';
import { ASK_HISTORY_MS } from './ask-inbox.ts';
import {
  canonicalUsername,
  makeEnvelope,
  READY_NOTICE_TYPE,
  type DraftEnvelope,
  type ReadyNoticePayload,
} from './envelope.ts';

const SENT_NS = 'ready-notice-sent';
const RECEIVED_NS = 'ready-notice';

export interface SentReadyNotice {
  at: number;
  to: string[];
}

export interface ReceivedReadyNotice {
  mrUrl: string;
  iid: number;
  from: string;
  receivedAt: number;
}

/** Teammates who are on the team, on the switchboard, and not this board's
    own user, in roster order. */
export function readyNoticeRecipients(input: {
  team: readonly string[] | null;
  self: string;
  enrolled: readonly string[];
}): string[] {
  const self = canonicalUsername(input.self);
  const enrolled = new Set(input.enrolled.map(canonicalUsername));
  const out: string[] = [];
  for (const raw of input.team ?? []) {
    const name = canonicalUsername(raw);
    if (!name || name === '*' || name === self) continue;
    if (!enrolled.has(name) || out.includes(name)) continue;
    out.push(name);
  }
  return out;
}

export function readyNoticeEnvelopes(
  recipients: readonly string[],
  p: ReadyNoticePayload,
  now: number = Date.now()
): DraftEnvelope[] {
  return recipients.map(to =>
    makeEnvelope(to, READY_NOTICE_TYPE, { mrUrl: p.mrUrl, iid: p.iid }, now)
  );
}

export function readSentReadyNotice(
  mrUrl: string,
  db: Database = getStateDb()
): SentReadyNotice | null {
  return getKvValue<SentReadyNotice | null>(SENT_NS, mrUrl, null, db);
}

export function writeSentReadyNotice(
  mrUrl: string,
  s: SentReadyNotice,
  db: Database = getStateDb()
): void {
  runCriticalWrite('ready notice sent write', () =>
    setKvValue(SENT_NS, mrUrl, s, db)
  );
}

/** At-least-once delivery means a notice can arrive twice; the first wins. */
export function writeReadyNotice(
  n: ReceivedReadyNotice,
  db: Database = getStateDb()
): void {
  runCriticalWrite('ready notice write', () =>
    setKvValueIfAbsent(RECEIVED_NS, n.mrUrl, n, db)
  );
}

export function readReadyNotices(
  db: Database = getStateDb()
): Map<string, ReceivedReadyNotice> {
  return listKvValues(RECEIVED_NS, db) as Map<string, ReceivedReadyNotice>;
}

/** An off-board notice younger than the ask history stays: a teammate's
    notice lands in seconds, but this board syncs the MR minutes later. */
export function pruneReadyNotices(
  keepUrls: ReadonlySet<string>,
  db: Database = getStateDb(),
  now: number = Date.now()
): void {
  const stale = [...listKvValues(RECEIVED_NS, db)]
    .filter(
      ([url, v]) =>
        !keepUrls.has(url) &&
        now - (v as ReceivedReadyNotice).receivedAt > ASK_HISTORY_MS
    )
    .map(([url]) => url);
  if (stale.length === 0) return;
  persistOrWarn('ready notice prune', () => {
    db.transaction(() => {
      for (const url of stale) deleteKvValue(RECEIVED_NS, url, db);
    })();
  });
}

export interface NotifyPeersDeps {
  team: readonly string[] | null;
  /** Null when this board has no recorded username and shows everyone. */
  self: string | null;
  peered: boolean;
  /** Null until the switchboard roster has been fetched. */
  enrolled: readonly string[] | null;
  enqueue(d: DraftEnvelope): void;
  db?: Database;
  now?: number;
}

export function sendReadyNotice(
  mr: { webUrl: string; iid: number },
  deps: NotifyPeersDeps
): StepOutcome {
  if (readSentReadyNotice(mr.webUrl, deps.db)) {
    return { ok: true, note: 'already sent' };
  }
  if (deps.team === null) return { ok: false, error: 'no team to notify' };
  if (!deps.peered)
    return { ok: false, error: 'this board is not on the switchboard' };
  if (deps.self === null)
    return {
      ok: false,
      error: "this board doesn't know which teammate it belongs to",
    };
  if (deps.enrolled === null)
    return {
      ok: false,
      error: "teammates' boards not known yet, try again in a minute",
    };
  const self = deps.self;
  const recipients = readyNoticeRecipients({
    team: deps.team,
    self,
    enrolled: deps.enrolled,
  });
  if (recipients.length === 0)
    return { ok: true, note: `no teammates on ${brand.displayName}` };
  const now = deps.now ?? Date.now();
  for (const d of readyNoticeEnvelopes(
    recipients,
    { mrUrl: mr.webUrl, iid: mr.iid },
    now
  ))
    deps.enqueue(d);
  writeSentReadyNotice(mr.webUrl, { at: now, to: recipients }, deps.db);
  const n = recipients.length;
  return { ok: true, note: `notified ${n} teammate${n === 1 ? '' : 's'}` };
}
