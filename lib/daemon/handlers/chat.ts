/**
 * chat:* — daemon handlers for `rt chat` (RT-48 Task 6).
 * Thin validation + delegation; lib/state/chat-store.ts (and, for presence,
 * lib/state/presence-store.ts / dm-store.ts) owns every rule.
 */

import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  beginHandoff,
  cancelHandoff,
  completeHandoff,
  defaultHandoffDeps,
  dropHandoffFrom,
  handoffFromSession,
  markOldSessionEnded,
  pendingHandoffFor,
  type HandoffDeps,
  type HandoffRefusal,
} from "../../state/chat-handoff.ts";
import type { Logger } from "pino";
import {
  ackMessage,
  claimMessage,
  conversationById,
  conversationForAgent,
  conversationForRoom,
  releaseClaim,
  isValidChatName,
  joinRoom,
  leaveRoom,
  resolveMentions,
  postMessage,
  readUnread,
  peekUnread,
  listMessages,
  markRead,
  markDelivered,
  rewindReadCursors,
  pendingMessages,
  stalePendingPairs,
  listRooms,
  archiveRoom,
  roomArchivedAt,
  roomDefaultWake,
  listMembers,
  dmRoomFor,
  dmRoomName,
  dmParticipants,
  getAgent,
  getIdentity,
  identityName,
  identityNames,
  isSlackIdentity,
  latestConversationForRoom,
  resolveHandle,
  touchConversation,
  signIn,
  signOut,
  setAway,
  touchLastSeen,
  listBuddies,
  presenceForHandle,
  presenceForSession,
  signedInPresenceForPane,
  fixedIdentityRefusal,
  assertSessionOwnsHandle,
  assertSessionSignedIn,
  buddyStatus,
  presenceThresholds,
  snapshotRegistryDeps,
  type BuddyStatus,
  type PresenceRow,
  type RegistryDeps,
  type SlackConversation,
  type WakeMode,
  type StalePendingRow,
} from "../../state/index.ts";
import { SlackError, postHonouringRetryAfter, type SlackClient } from "../../slack/client.ts";
import { slackClientFromSecrets } from "../../slack/daemon-client.ts";
import { TICKET_ON_SLACK, namesTicket, redactSecrets, slackPrefix, withPrefix } from "../../slack/format.ts";
import { ticketsForChain } from "../../state/slack-conversation-store.ts";
import { slackPersona, type SlackPersona } from "../../slack/persona.ts";
import type { MilestoneDeps } from "../../slack/milestones.ts";
import { realHerdrRunnerFor } from "../../slack/support-pane.ts";
import { CHAT_NOTIFICATION_CATEGORY, notifyEnabled } from "../../notifier.ts";
import { chatViewerUrl, readChatViewerUrlSetting } from "../../chat-viewer-url.ts";
import { getSetting } from "../../settings/resolve.ts";
import { herdrRequest } from "../../herdr/client.ts";
import { injectIntoPane, herdrError } from "../inject.ts";
import { resolvePaneRef } from "../pane-ref-socket.ts";
import { finishClose, slackDeskNotify } from "../slack-lifecycle.ts";
import { realMilestoneDeps } from "./slack-milestones.ts";
import type { HerdrSnapshot } from "./pane.ts";
import { resolveInbox, inboxAlive } from "../../claude-registry.ts";
import { withProcessSession } from "../pane-process-session.ts";
import { deliverToInbox, deliveryLabel, renderDeliveries, replySteer, senderHints, wrapCrossSession, type HintSender } from "../inbox.ts";
import { repoForCwd, branchForCwd } from "../../repo-for-cwd.ts";
import { deriveRoomForCwdAsync } from "../../chat-room.ts";
import { baseOfHandle } from "../../chat-names.ts";
import { runCapture } from "../../subprocess.ts";
import { lazyChildLogger } from "../../daemon-logger.ts";
import { deleteChatSession } from "../../chat-session.ts";
import type { Commands } from "../../../packages/rt-client/src/commands.ts";
import type { CommandResult } from "./types.ts";

export type InboxDeps = { resolve: typeof resolveInbox; deliver: typeof deliverToInbox };
export const defaultInboxDeps: InboxDeps = { resolve: resolveInbox, deliver: deliverToInbox };
// Fallback only: real wiring threads ctx.log in from command-router.ts.
const defaultLog = lazyChildLogger("chat");

const CHAT_COMMANDS = [
  "chat:ack",
  "chat:claim",
  "chat:release",
  "chat:join",
  "chat:leave",
  "chat:post",
  "chat:read",
  "chat:rooms",
  "chat:who",
  "chat:mark",
  "chat:messages",
  "chat:sign-in",
  "chat:sign-out",
  "chat:handoff-begin",
  "chat:handoff-complete",
  "chat:handoff-cancel",
  "chat:away",
  "chat:back",
  "chat:buddies",
  "chat:dm",
  "chat:invite",
  "chat:archive",
  "chat:dm-open",
] as const;

const HANDOFF_REFUSALS: Record<HandoffRefusal["refused"], string> = {
  "not-signed-in": "This session is not signed in, so it has no chat name to hand off.",
  "already-handing-off": "This chat name is already handing off.",
  "no-handoff": "No hand-off is waiting from that session.",
  "not-this-session": "That hand-off belongs to another session.",
  busy: "The chat database is busy, so the hand-off did not start.",
};

function handoffRefusal(r: HandoffRefusal): { ok: false; error: string; failure: { code: string; message: string } } {
  const message = HANDOFF_REFUSALS[r.refused];
  return { ok: false, error: `chat: ${message.charAt(0).toLowerCase()}${message.slice(1, -1)}`, failure: { code: r.refused, message } };
}

const isSessionId = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function failureFrom(err: unknown): { ok: false; error: string; failure?: { code: string; message: string } } {
  const error = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? { ok: false, error, failure: { code, message: error } } : { ok: false, error };
}

function assertionError(fn: () => void): ReturnType<typeof failureFrom> | null {
  try {
    fn();
    return null;
  } catch (err) {
    return failureFrom(err);
  }
}

/** Generous, not tight: bounds a single message body without constraining any real conversation. */
export const MAX_BODY_BYTES = 64 * 1024;

export function isValidBody(body: unknown): body is string {
  return typeof body === "string" && body.length > 0 && Buffer.byteLength(body, "utf8") <= MAX_BODY_BYTES;
}

/** Rooms `handle` already belongs to whose name is a prefix/suffix of the typo'd one — the common shape of a "deck" vs "deck-main" miss. */
function closestRoomNames(typo: string, handle: string, db: Database): string[] {
  const known = listRooms(handle, db, { includeArchived: true }).map((r) => r.room);
  return known.filter((r) => r.startsWith(typo) || typo.startsWith(r)).slice(0, 3);
}

/**
 * `limit: -1` reaches `ORDER BY id ASC LIMIT ?`, where SQLite treats a
 * negative LIMIT as unlimited, so a viewer/agent bug returns and
 * JSON-serializes an entire (100k-row) room on the event loop; a
 * non-numeric limit hits a datatype-mismatch SQLite error instead.
 * Mirrors the events handler's `num()` coercion pattern.
 */
const MAX_CHAT_LIMIT = 500;

function clampLimit(v: unknown, fallback: number): number {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), 1), MAX_CHAT_LIMIT);
}

/** An unchecked value here lands on chat_members (and, on a join-creates, chat_room_defaults for every future joiner) and is silently treated as mention-only — never "none", never "all", never reported. */
const VALID_WAKE_ON = ["mention", "all", "none"] as const;

function isValidWakeOn(v: unknown): v is (typeof VALID_WAKE_ON)[number] {
  return typeof v === "string" && (VALID_WAKE_ON as readonly string[]).includes(v);
}

// herdr's report_metadata schema types `seq` as a uint64 INTEGER: a
// nanosecond-bigint string is rejected (invalid_request), and Date.now()
// alone repeats within the same millisecond -- either loses a badge, the
// first silently (herdr rejects it), the second because herdr drops a
// report whose seq does not advance. Monotonic and always a plain number:
// each call takes the greater of "now" and "one past the last seq sent."
let lastBadgeSeq = 0;
function nextBadgeSeq(): number {
  lastBadgeSeq = Math.max(Date.now(), lastBadgeSeq + 1);
  return lastBadgeSeq;
}

/**
 * Best-effort desk signal for a delivery the inbox socket never got: paints
 * the recipient's pane with an unread count through herdr so a failed push
 * isn't silent. No pane on presence (never signed in via `--pane`) means
 * nothing to paint, so this is a no-op rather than a guess. `herdrRequest`
 * never throws, but the try/catch is the contract this function promises
 * its caller regardless of that -- a badge that never lands must not break
 * message delivery.
 */
async function reportUnreadBadge(herdr: typeof herdrRequest, pane: string | undefined, count: number): Promise<void> {
  if (!pane) return;
  // presence.pane is bound in ref space (a bg row round-trips as `bg:...`);
  // herdr itself only ever knows the bare id, and only on its own socket.
  const { paneId, sockPath } = resolvePaneRef(pane);
  try {
    await herdr("pane.report_metadata", {
      pane_id: paneId,
      source: "rt-chat",
      // `count` is the failed delivery's OWN room, not a fleet-wide total:
      // each report_metadata call overwrites the `chat_unread` token
      // outright (herdr keeps only the latest value per source+pane), so a
      // second failure in a different room replaces rather than adds to
      // whatever the first one reported.
      tokens: { chat_unread: String(count) },
      ttl_ms: 600_000,
      seq: nextBadgeSeq(),
    }, { sockPath });
  } catch {
    /* best-effort */
  }
}

// One immediate retry before falling back to badge+park: cheap insurance
// against exactly the transient this file was built to survive (recipient
// briefly under load, not actually gone). Overridable so a test doesn't pay
// the real delay.
const DEFAULT_RETRY_DELAY_MS = 300;

/**
 * A resolver miss, a signed-out recipient, a dead binding, and a
 * still-failing-after-retry send are all the same outcome here: no cursor
 * advance. Recovery now has three layers, in order: this function's own
 * retry (a transient push failure self-heals invisibly, same call), a later
 * post to the same recipient (via pendingMessages, catches up everything
 * still behind the cursor -- not just its own message), and the periodic
 * delivery sweep for the case neither of those arrives (see
 * createChatDeliverySweep) -- a 2-party DM at a wait-point may never get a
 * "later post" from either side, so the sweep is not optional belt-and-
 * suspenders, it is what makes that case recover at all. This function does
 * not defend against a concurrent call for the same (room, handle): two
 * overlapping calls would both read the same pre-advance pending range and
 * duplicate it into two frames. Callers must go through deliverSerialized,
 * never call this directly from postAndNotify or the sweep.
 */
async function deliverPost(
  db: Database,
  deps: InboxDeps,
  herdr: typeof herdrRequest,
  log: Logger,
  retryDelayMs: number,
  recipient: string,
  msg: { room: string; dm: boolean; id: number },
): Promise<{ delivered: boolean; count: number }> {
  const presence = presenceForHandle(recipient, db);
  if (!presence || presence.signedOutAt !== undefined) return { delivered: false, count: 0 };
  const binding = deps.resolve(presence.sessionId);
  if (!binding || !inboxAlive(binding)) return { delivered: false, count: 0 };
  const pending = pendingMessages(msg.room, recipient, msg.id, db);
  // postMessage never self-advances the author's cursor, so a recipient's own
  // posts stay in their pending range and every later bundle would render them
  // back into their own pane. Presentational only -- markDelivered below still
  // advances the cursor past them.
  const others = pending.filter((m) => m.handle !== recipient);
  if (others.length === 0) return { delivered: false, count: 0 };
  const items = others.map((m) => ({ room: msg.room, dm: msg.dm, handle: m.handle, name: m.name, body: m.body, id: m.id }));
  const hintSenders = items.map((m) => ({ ...m, passedOn: resolveHandle(m.handle, db) !== m.handle }));
  const content = wrapCrossSession(deliveryLabel(items), `${renderDeliveries(items)}\n${replySteer(hintSenders)}`);
  // Keep a retried batch identifiable across a crash before markDelivered.
  // Include the recipient so two members of a room get distinct frame IDs.
  const bytes = createHash("sha256").update(JSON.stringify([recipient, msg.room, items.map(m => m.id)])).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const deliveryId = [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10), bytes.subarray(10, 16)]
    .map(chunk => chunk.toString("hex")).join("-");
  let result = await deps.deliver(binding.socketPath, content, { deliveryId });
  if (!result.ok) {
    await Bun.sleep(retryDelayMs);
    result = await deps.deliver(binding.socketPath, content, { deliveryId });
  }
  if (!result.ok) {
    // The error STRING (e.g. "timeout" vs a connect errno), not just a
    // boolean -- this is exactly what the incident's silent hour lacked.
    log.warn({ recipient, room: msg.room, err: result.error }, "chat: delivery push failed after retry");
    await reportUnreadBadge(herdr, presence.pane, others.length);
    return { delivered: false, count: 0 };
  }
  markDelivered(msg.room, recipient, msg.id, db);
  // Refreshes the SESSION heartbeat -- the only remaining route to it now
  // that chat:pulse is gone -- so a recipient actively receiving messages
  // never goes stale enough for prunePresence to delete its row.
  touchLastSeen(presence.sessionId, Date.now(), db);
  return { delivered: true, count: others.length };
}

const ACK_BODY_PREVIEW = 80;

/**
 * A receipt, not a message: no chat_messages row, no cursor movement, no room
 * fan-out. It reaches exactly one inbox, the author's, which is the whole
 * point -- acknowledging costs one wake instead of the room-wide one a posted
 * "ack" costs. The preview is whitespace-collapsed so a heredoc body cannot
 * turn a one-line receipt into a paragraph.
 */
async function deliverReceipt(
  db: Database,
  deps: InboxDeps,
  log: Logger,
  args: { to: string; from: string; kind: "ack" | "claim"; text: string; messageId: number },
): Promise<void> {
  const { to, from, kind, text, messageId } = args;
  const presence = presenceForHandle(to, db);
  if (!presence || presence.signedOutAt !== undefined) return;
  const binding = deps.resolve(presence.sessionId);
  if (!binding || !inboxAlive(binding)) return;
  const result = await deps.deliver(binding.socketPath, wrapCrossSession(`${identityName(from, db)} (${kind})`, text));
  if (!result.ok) log.warn({ to, from, id: messageId, err: result.error }, `chat: ${kind} receipt push failed`);
}

function previewBody(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > ACK_BODY_PREVIEW ? `${flat.slice(0, ACK_BODY_PREVIEW)}...` : flat;
}

export function deliverAck(
  db: Database,
  deps: InboxDeps,
  log: Logger,
  args: { author: string; acker: string; messageId: number; body: string },
): Promise<void> {
  const { author, acker, messageId, body } = args;
  const text = `${identityName(acker, db)} acknowledged your message #${messageId}: "${previewBody(body)}"`;
  return deliverReceipt(db, deps, log, { to: author, from: acker, kind: "ack", text, messageId });
}

/**
 * A won claim receipts the author (so an asker knows who is on it during the
 * minutes before the answer lands); a takeover of an expired claim also
 * receipts the previous holder, who may still be alive and composing. Losers
 * and re-claims of a held id wake nobody: silence is the whole point.
 */
async function deliverClaim(
  db: Database,
  deps: InboxDeps,
  log: Logger,
  args: { author: string; claimer: string; messageId: number; body: string; previousHolder?: string },
): Promise<void> {
  const { author, claimer, messageId, body, previousHolder } = args;
  const preview = previewBody(body);
  const claimerName = identityName(claimer, db);
  const takeover = previousHolder ? ` (took over from ${identityName(previousHolder, db)})` : "";
  await deliverReceipt(db, deps, log, {
    to: author,
    from: claimer,
    kind: "claim",
    text: `${claimerName} claimed your message #${messageId}${takeover}: "${preview}"`,
    messageId,
  });
  if (!previousHolder) return;
  await deliverReceipt(db, deps, log, {
    to: previousHolder,
    from: claimer,
    kind: "claim",
    text: `${claimerName} took over #${messageId} from you: "${preview}"`,
    messageId,
  });
}

function chainKey(room: string, handle: string): string {
  return `${room}:${handle}`;
}

/**
 * Runs `task` serialized per `key`: a delivery landing while an earlier one
 * for the same key is still in flight must wait for it rather than run
 * concurrently -- for message delivery that would read pendingMessages
 * against the same pre-advance cursor and duplicate a frame. The
 * predecessor's failure is swallowed before chaining, so one failure never
 * blocks the next. The map entry is deleted once nothing is chained behind
 * it, so a quiet key leaves no permanent entry. Generic over `task`'s result
 * so a caller (the delivery sweep) can read back what happened -- the chain
 * bookkeeping itself only ever needs to know settlement, never the value.
 */
function serializeDelivery<T>(chains: Map<string, Promise<void>>, key: string, task: () => Promise<T>): Promise<T> {
  const prior = chains.get(key) ?? Promise.resolve();
  const result = prior.catch(() => {}).then(() => task());
  const swallowed: Promise<void> = result.then(() => undefined, () => undefined);
  chains.set(key, swallowed);
  void swallowed.finally(() => {
    if (chains.get(key) === swallowed) chains.delete(key);
  });
  return result;
}

export function deliverSerialized(
  chains: Map<string, Promise<void>>,
  db: Database,
  deps: InboxDeps,
  herdr: typeof herdrRequest,
  log: Logger,
  retryDelayMs: number,
  recipient: string,
  msg: { room: string; dm: boolean; id: number },
): Promise<{ delivered: boolean; count: number }> {
  return serializeDelivery(chains, chainKey(msg.room, recipient), () =>
    deliverPost(db, deps, herdr, log, retryDelayMs, recipient, msg),
  );
}

/** The presence shape planSweepTargets actually needs -- a subset of PresenceRow, spelled out so the planner stays pure and testable with plain object literals instead of a full store row. */
type SweepPresence = { sessionId: string; signedOutAt?: number };

/**
 * Pure: given stalePendingPairs' raw candidates plus a presence snapshot and
 * which of those sessions have an alive registry binding, decides which
 * pairs are actually worth re-invoking delivery for. A candidate with no
 * presence row, a signed-out one, or a signed-in one whose binding is dead
 * is dropped -- deliverPost would reach the same conclusion itself, but
 * checking here means the sweep never even builds a delivery chain entry
 * for a candidate that can't receive anything. A wake_on:"none" candidate is
 * also dropped here, cheaply and unconditionally: no pending message can
 * ever make a "none" member a recipient, so there is nothing a per-message
 * check downstream could find. wake_on:"mention" is NOT resolved here --
 * that needs each pending message's author/mentions, which this function
 * deliberately does not have; see pendingIncludesRecipient, applied once
 * pendingMessages is fetched for a candidate that survives this filter.
 *
 * Takes stalePendingPairs' own row type directly (not a locally-declared
 * shape) so the planner's candidate contract can never silently drift from
 * what the store actually returns.
 */
export function planSweepTargets(
  stale: StalePendingRow[],
  presenceByHandle: Map<string, SweepPresence>,
  aliveSessionIds: Set<string>,
): StalePendingRow[] {
  return stale.filter((pair) => {
    if (pair.wakeOn === "none" || isSlackIdentity(pair.handle)) return false;
    const presence = presenceByHandle.get(pair.handle);
    if (!presence || presence.signedOutAt !== undefined) return false;
    return aliveSessionIds.has(presence.sessionId);
  });
}

/**
 * Mirrors recipientsFromMembers' per-member filter (lib/state/chat-store.ts)
 * applied to one already-fetched message instead of a room's member list:
 * true when `handle` would have been a recipient of `message` under the
 * normal push rules for `wakeOn` (never the author; never a quiet post, which
 * may only ride along in a bundle another message causes; "all" is
 * unconditional; "mention" needs an exact handle mention or @here).
 */
function isRecipientUnderWakeRules(message: { handle: string; mentions: string[]; quiet?: boolean }, handle: string, wakeOn: WakeMode): boolean {
  if (message.handle === handle || message.quiet || wakeOn === "none") return false;
  return wakeOn === "all" || message.mentions.includes("here") || message.mentions.includes(handle);
}

/**
 * True when at least one of `pending` would have named `handle` a recipient
 * under `wakeOn` -- the sweep's own analog of recipientsFor, needed because
 * (unlike a normal post, which only ever calls deliverPost for handles
 * recipientsFor already vetted) a sweep candidate arrives with no such
 * guarantee. Bundling still delivers the WHOLE pending range once this gate
 * passes, same as a normal post's own catch-up batching -- this only
 * decides whether the recipient should be swept at all, not which
 * individual messages in the batch they "should" see.
 */
export function pendingIncludesRecipient(pending: Array<{ handle: string; mentions: string[]; quiet?: boolean }>, handle: string, wakeOn: WakeMode): boolean {
  return pending.some((m) => isRecipientUnderWakeRules(m, handle, wakeOn));
}

/**
 * The daemon's periodic delivery sweep (the deadlock fix): finds every
 * (room, handle) whose cursor is behind that room's newest message via
 * stalePendingPairs, keeps only the ones planSweepTargets says a live
 * recipient could receive, and re-invokes the SAME deliverSerialized path a
 * normal post uses -- this and postAndNotify are the only two callers.
 * Sharing `deliveryChains` with createChatHandlers (see that factory's
 * `deliveryChains` opt) is what keeps a sweep re-delivery from racing a
 * post's own in-flight delivery to the same recipient.
 *
 * stalePendingPairs already excludes a self-authored-only backlog (its own
 * EXISTS clause), and planSweepTargets/pendingIncludesRecipient exclude
 * everything wake_on rules out -- so every target this function ever calls
 * deliverSerialized for is one a normal push would also have delivered to.
 */
/** How many consecutive sweep-triggered failures a (room, handle) pair tolerates before the sweep starts backing off it -- a permanently-broken pair must not cost a fresh deliverPost attempt (retry + warn log) on every tick forever. */
const DEFAULT_MAX_CONSECUTIVE_SWEEP_FAILURES = 5;

/**
 * Backoff, once past the ceiling, doubles per further failure (2^(count -
 * max) ticks) and saturates here -- about 60 minutes at the daemon's
 * current 30s sweep interval. The ceiling is a THROTTLE, never a permanent
 * stop: "eventually delivered" is the invariant a 2-party DM wait-point
 * depends on (the incident's own shape -- nobody posts again to shake a
 * stuck pair loose), so a saturated pair still gets retried roughly hourly
 * forever, not muted outright.
 */
const MAX_SWEEP_BACKOFF_TICKS = 120;

/**
 * The failure streak is scoped to the maxId it was accumulated against, not
 * just the (room, handle) pair: a pair backing off while stuck on an old
 * message gets a fresh streak the moment a NEWER message makes it stale
 * again (the room's maxId advanced), since that is a materially different
 * situation worth its own immediate attempt -- deliverPost bundles the
 * whole pending range regardless, so the new message deserves its own
 * chance rather than inheriting an old backoff window that had nothing to
 * do with it. `skipUntilTick` is only ever meaningful once `count` has
 * reached the ceiling; below it, every tick attempts.
 */
type SweepFailureEntry = { count: number; maxId: number; skipUntilTick: number };

/**
 * Records one sweep-triggered failure for `key` and returns whether this is
 * the exact tick the streak crossed the ceiling (the caller's cue to warn
 * once, not on every later backed-off retry that also fails).
 */
function recordSweepFailure(
  failureCounts: Map<string, SweepFailureEntry>,
  key: string,
  entry: SweepFailureEntry | undefined,
  target: StalePendingRow,
  tick: number,
  maxConsecutiveFailures: number,
): { crossedCeiling: boolean; count: number } {
  const priorStreak = entry && entry.maxId === target.maxId ? entry.count : 0;
  const count = priorStreak + 1;
  let skipUntilTick = tick;
  if (count >= maxConsecutiveFailures) {
    const backoffTicks = Math.min(2 ** (count - maxConsecutiveFailures), MAX_SWEEP_BACKOFF_TICKS);
    skipUntilTick = tick + backoffTicks;
  }
  failureCounts.set(key, { count, maxId: target.maxId, skipUntilTick });
  return { crossedCeiling: priorStreak < maxConsecutiveFailures && count >= maxConsecutiveFailures, count };
}

export function createChatDeliverySweep(opts: {
  db: Database;
  deliveryChains: Map<string, Promise<void>>;
  herdr?: typeof herdrRequest;
  inboxDeps?: InboxDeps;
  /** The registry probe for the sweep's OWN presence/binding pre-check, snapshotted once per run via snapshotRegistryDeps -- deliberately separate from `inboxDeps.resolve`, which stays a per-recipient call at actual delivery time (deliverPost). Real by default, fakeable the same way createChatHandlers' registryDeps is. */
  registryDeps?: RegistryDeps;
  log?: Logger;
  retryDelayMs?: number;
  /** Overridable so a test doesn't need to run a real 5-tick failure streak. */
  maxConsecutiveFailures?: number;
}): () => Promise<{ sweptPairs: number; recoveredMessages: number }> {
  const { db, deliveryChains } = opts;
  const herdr = opts.herdr ?? herdrRequest;
  const inboxDeps = opts.inboxDeps ?? defaultInboxDeps;
  const log = opts.log ?? defaultLog;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_SWEEP_FAILURES;
  // One map per sweep instance (one daemon), persisting across ticks --
  // that persistence is the whole point: a streak must survive from one
  // scheduleSweep call to the next to ever reach the ceiling and back off.
  const failureCounts = new Map<string, SweepFailureEntry>();
  // One tick per sweepPendingDeliveries() call -- the backoff clock. Counting
  // invocations rather than wall-clock time keeps the whole mechanism
  // deterministic for a test calling sweep() directly, independent of
  // whatever real interval scheduleSweep ends up driving it at.
  let tick = 0;
  // scheduleSweep drives this off a bare setInterval that never awaits the
  // tick, and one run is sequential over its targets at up to a retry pair
  // of inbox timeouts each -- so a slow run CAN outlive the interval. Two
  // overlapping runs would share `tick` (draining a backoff window in half
  // the wall-clock time it encodes) and interleave their read-modify-write
  // of `failureCounts`, letting a stale `entry` clobber the other run's
  // streak. Skipping is always safe: the next tick rescans from the store.
  let inFlight = false;

  return async function sweepPendingDeliveries(): Promise<{ sweptPairs: number; recoveredMessages: number }> {
    if (inFlight) return { sweptPairs: 0, recoveredMessages: 0 };
    inFlight = true;
    try {
      return await runSweep();
    } finally {
      inFlight = false;
    }
  };

  async function runSweep(): Promise<{ sweptPairs: number; recoveredMessages: number }> {
    tick += 1;
    const stale = stalePendingPairs(db);
    if (stale.length === 0) {
      failureCounts.clear(); // nothing stale at all: no streak is worth remembering
      return { sweptPairs: 0, recoveredMessages: 0 };
    }
    // Forget a pair's streak once it's no longer a stale candidate at all --
    // resolved through ANY path (a normal post succeeding, the member
    // leaving, wake_on changing), not just a sweep-triggered success.
    const staleKeys = new Set(stale.map((p) => chainKey(p.room, p.handle)));
    for (const key of failureCounts.keys()) {
      if (!staleKeys.has(key)) failureCounts.delete(key);
    }

    const presenceByHandle = new Map<string, SweepPresence>();
    for (const { handle } of stale) {
      if (presenceByHandle.has(handle)) continue;
      const presence = presenceForHandle(handle, db);
      if (presence) presenceByHandle.set(handle, presence);
    }
    // ONE registry scan for the whole run (snapshotRegistryDeps calls
    // deps.resolveAll() exactly once), not one resolveInbox call per stale
    // candidate -- resolveInbox itself is resolveAllInboxes().get(id), so a
    // per-candidate loop would have re-scanned the whole registry directory
    // per candidate (claude-registry.ts's own doc on resolveAllInboxes
    // names this exact multi-lookup case). Skipped entirely when no stale
    // handle has a presence row at all -- nothing could resolve regardless
    // of what the registry says, so the scan itself would be wasted work.
    // A signed-out presence is skipped before even doing the (now cheap,
    // in-memory) alive check -- its binding can never matter either.
    const aliveSessionIds = new Set<string>();
    if (presenceByHandle.size > 0) {
      const scoped = snapshotRegistryDeps(opts.registryDeps);
      for (const presence of presenceByHandle.values()) {
        if (presence.signedOutAt !== undefined) continue;
        const binding = scoped.resolve(presence.sessionId);
        if (binding && scoped.alive(binding)) aliveSessionIds.add(presence.sessionId);
      }
    }

    const targets = planSweepTargets(stale, presenceByHandle, aliveSessionIds);
    let sweptPairs = 0;
    let recoveredMessages = 0;
    for (const target of targets) {
      const pending = pendingMessages(target.room, target.handle, target.maxId, db);
      if (!pendingIncludesRecipient(pending, target.handle, target.wakeOn)) continue;

      const key = chainKey(target.room, target.handle);
      const entry = failureCounts.get(key);
      const backingOff = entry && entry.maxId === target.maxId && entry.count >= maxConsecutiveFailures;
      if (backingOff && tick <= entry.skipUntilTick) {
        log.debug({ recipient: target.handle, room: target.room, consecutiveFailures: entry.count, retryTick: entry.skipUntilTick + 1 }, "chat: sweep backing off a pair past its consecutive-failure ceiling");
        continue;
      }

      const noteFailure = () => {
        const { crossedCeiling, count } = recordSweepFailure(failureCounts, key, entry, target, tick, maxConsecutiveFailures);
        if (crossedCeiling) {
          log.warn({ recipient: target.handle, room: target.room, consecutiveFailures: count }, "chat: sweep pair crossed its consecutive-failure ceiling; backing off, never permanently stopping");
        }
      };
      const dm = dmParticipants(target.room, db) !== null;
      sweptPairs++;
      try {
        const result = await deliverSerialized(
          deliveryChains, db, inboxDeps, herdr, log, retryDelayMs, target.handle,
          { room: target.room, dm, id: target.maxId },
        );
        if (result.delivered) {
          failureCounts.delete(key);
          recoveredMessages += result.count;
          log.info({ recipient: target.handle, room: target.room, recovered: result.count }, "chat: sweep recovered a stale delivery");
        } else {
          noteFailure();
        }
      } catch (err) {
        // One target's delivery throwing (a programming error, a DB hiccup)
        // must not abort the rest of this tick's targets.
        noteFailure();
        log.warn({ err, recipient: target.handle, room: target.room }, "chat: sweep delivery threw; continuing with the remaining targets");
      }
    }
    return { sweptPairs, recoveredMessages };
  }
}

// Not a real room -- isValidChatName forbids '_' -- so this key can never
// collide with a genuine (room, handle) delivery chain. Deliberately its OWN
// chain, not the joined room's: the welcome is never ordered against a post
// delivery to the same recipient, only against another welcome for the same
// handle (a fast sign-out/sign-in pair) -- there is no correctness
// requirement that "you're signed in" land before or after a room message
// that happens to arrive the same tick, unlike two posts to the same room,
// which must not race past pendingMessages' shared cursor.
const WELCOME_CHAIN_ROOM = "__welcome__";
const WELCOME_CATCHUP_LIMIT = 10;

/**
 * Mirrors deliverPost's contract: an unresolvable/dead binding or a failed
 * send is silently skipped and, critically, never advances a cursor.
 * `catchupCursors` is the caller's peek of what the welcome's catch-up
 * section actually shows (peekUnread, not readUnread -- see renderWelcome's
 * caller) -- only a confirmed-delivered welcome may mark that range read, or
 * a welcome that never arrived would still have "shown" it.
 */
async function deliverWelcomeOnce(
  db: Database,
  deps: InboxDeps,
  sessionId: string,
  handle: string,
  content: string,
  catchupCursors: Array<{ room: string; upToId: number }>,
): Promise<void> {
  const binding = deps.resolve(sessionId);
  if (!binding || !inboxAlive(binding)) return;
  const result = await deps.deliver(binding.socketPath, content);
  if (!result.ok) return;
  for (const { room, upToId } of catchupCursors) markDelivered(room, handle, upToId, db);
  touchLastSeen(sessionId, Date.now(), db);
}

function deliverWelcome(
  db: Database,
  chains: Map<string, Promise<void>>,
  deps: InboxDeps,
  sessionId: string,
  handle: string,
  content: string,
  catchupCursors: Array<{ room: string; upToId: number }>,
): Promise<void> {
  return serializeDelivery(chains, chainKey(WELCOME_CHAIN_ROOM, handle), () =>
    deliverWelcomeOnce(db, deps, sessionId, handle, content, catchupCursors),
  );
}

// The mattstack plugin's chat-welcome mod matches this first line to keep
// these frames from starting a turn; changing it changes the mod with it.
const FRAME_MARKER = "[rt chat] This frame is for THIS session, from the rt daemon (not another agent).";

/** Sent when the session is signed out from outside it (`sign-out --pane`, flock's chip), so the agent stops posting. */
export function renderSignedOut(): string {
  return [
    FRAME_MARKER,
    "You were signed out of rt chat.",
    "Chat messages no longer arrive, and rt chat post and dm will fail until this session signs in again.",
  ].join("\n");
}

/**
 * The frame a freshly signed-in member gets, once, in place of the manual
 * "arm your tail" instruction: it explains that delivery is automatic and
 * carries whatever unread was already waiting in the rooms sign-in found the
 * name already a member of. `catchup` entries with no lines (nothing
 * unread in that room) are skipped. The reply contract is two lines, not
 * one: `rt chat post <room>` and `rt chat dm <handle>` take different first
 * arguments, so one merged `<#room|@handle>` form does not actually parse.
 */
export function renderWelcome(
  name: string,
  rooms: string[],
  catchup: Array<{ room: string; lines: string[] }>,
  senders: HintSender[] = [],
): string {
  const lines: string[] = [
    FRAME_MARKER,
    `You're signed in to rt chat as ${name}.`,
    rooms.length ? `Rooms: ${rooms.map((r) => `#${r}`).join(", ")}` : "Rooms: none yet.",
    "Messages will arrive in your context automatically; you never need to poll or arm anything.",
    'Reply in a room with: rt chat post <room> "..."',
    'Reply privately with: rt chat dm <id> "..." (every delivery names the sender\'s id)',
    "Chat replies go through rt chat only, never SendMessage, even though deliveries arrive framed as coming from another session.",
    "rt chat read shows a room's history.",
    "See the rt:chat skill for the full etiquette.",
  ];
  for (const entry of catchup) {
    const capped = entry.lines.slice(0, WELCOME_CATCHUP_LIMIT);
    if (capped.length === 0) continue;
    lines.push(`#${entry.room} catch-up:`);
    for (const line of capped) lines.push(`  ${line}`);
  }
  if (senders.length > 0) lines.push("Reply to a catch-up sender with:", ...senderHints(senders));
  return lines.join("\n");
}

/**
 * Herdr's own `pane:list` join (lib/daemon/handlers/pane.ts) reads
 * `agent_session.value` for its "which session is this pane" answer; sign-in
 * `--pane` needs the exact same fact, so it takes the identical snapshot
 * shape rather than growing a second reader. Pure (no herdr call): the
 * caller fetches the snapshot itself, so a herdr-unreachable failure and a
 * "found the pane, no claude session" miss stay distinguishable instead of
 * collapsing into one null.
 */
function findPaneSession(snapshot: HerdrSnapshot, paneId: string): { sessionId: string; cwd?: string } | null {
  const pane = snapshot.panes.find((p) => p.pane_id === paneId);
  if (!pane || pane.agent_session?.kind !== "id") return null;
  return { sessionId: pane.agent_session.value, cwd: pane.foreground_cwd ?? pane.cwd };
}

async function findPaneSessionOrProcess(
  herdr: typeof herdrRequest,
  snapshot: HerdrSnapshot,
  paneId: string,
  sockPath: string | undefined,
  registryRoots: string[] | undefined,
): Promise<{ sessionId: string; cwd?: string } | null> {
  const pane = snapshot.panes.find((p) => p.pane_id === paneId);
  if (!pane) return null;
  return findPaneSession({ ...snapshot, panes: [await withProcessSession(herdr, pane, sockPath, registryRoots)] }, paneId);
}

// Mirrors pane.ts's REGISTER_BUDGET_MS/REGISTER_POLL_MS wait: a few seconds
// at a short poll, bounded by wall-clock rather than an attempt count.
const PANE_SESSION_BUDGET_MS = 3000;
const PANE_SESSION_POLL_MS = 200;

/**
 * `findPaneSession`, re-polled: herdr-chat calls `sign-in --pane` right as a
 * pane starts, the exact window herdr has not yet reported that pane's
 * `agent_session` in a snapshot. An immediate miss is not yet a real
 * "no session" answer, so this re-fetches the snapshot until one appears or
 * the budget runs out. A herdr-unreachable failure is NOT retried -- that is
 * a different failure than a not-yet-registered session, and retrying it
 * would only spend the budget on a snapshot call that keeps failing the
 * same way.
 *
 * `paneId` here is always a bare herdr id; callers resolve the incoming ref
 * (bare or `bg:`) to `{ paneId, sockPath }` before calling in, same as
 * inject.ts's callers.
 */
async function findPaneSessionRetrying(
  herdr: typeof herdrRequest,
  paneId: string,
  budgetMs: number,
  pollMs: number,
  sockPath?: string,
  registryRoots?: string[],
): Promise<{ ok: true; session: { sessionId: string; cwd?: string } } | { ok: false; error: string }> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const snap = await herdr<{ snapshot: HerdrSnapshot }>("session.snapshot", {}, { sockPath });
    if (!snap.ok) return herdrError(snap);
    const resolved = await findPaneSessionOrProcess(herdr, snap.result.snapshot, paneId, sockPath, registryRoots);
    if (resolved) return { ok: true, session: resolved };
    if (Date.now() >= deadline) return { ok: false, error: `chat: no Claude session found for pane "${paneId}"` };
    await Bun.sleep(pollMs);
  }
}

/**
 * The row must commit before the viewer's `chat/<room>/msg` emit fires, or a
 * viewer reading the event finds no message yet. Shared by chat:post and
 * chat:dm so the desk-notify check (mentions merged the same way postMessage
 * merges them for storage) never diverges between the two entry points.
 * Recipient delivery is deferred a microtask past this function's return:
 * presenceForHandle plus a full registry scan run per recipient, and a
 * queued call lets chat:post's response get built before that work starts,
 * rather than paying it inline on the request path.
 *
 * `fromSlack` is the bridge's alone and never comes from a command payload.
 * Slack text must not cross the inbox socket, and slack_items is its delivery
 * record, so both participants are marked delivered in the same tick as the
 * insert: nothing can bundle or sweep it afterwards.
 */
export function postAndNotify(
  db: Database,
  emitEvent: (topic: string, payload?: unknown) => unknown,
  args: { room: string; handle: string; body: string; mentions?: string[]; quiet?: boolean; fromSlack?: boolean },
  inboxDeps: InboxDeps,
  herdr: typeof herdrRequest,
  deliveryChains: Map<string, Promise<void>>,
  log: Logger,
  retryDelayMs: number,
): { id: number; recipients: string[] } | undefined {
  const { room, handle, body, mentions, quiet, fromSlack } = args;
  const posted = postMessage({ room, handle, body, mentions, quiet }, db);
  if (!posted) return undefined;
  const dm = dmParticipants(room, db);
  if (fromSlack && dm) for (const member of [dm.a, dm.b]) markDelivered(room, member, posted.id, db);
  // Outbound activity is itself presence: shared by chat:post and chat:dm
  // (both funnel through here), so the author's own row never goes stale
  // just because it happens to be a quiet stretch of pure sending.
  const authorPresence = presenceForHandle(handle, db);
  if (authorPresence) touchLastSeen(authorPresence.sessionId, Date.now(), db);
  // The row is durable at this point. The msg emit is best-effort: a throw
  // here (a full disk, an orphan daemon holding an events.db lock) must
  // never surface as a failed post — the caller would retry and post the
  // message twice.
  try {
    emitEvent(`chat/${room}/msg`, { id: posted.id });
  } catch (err) {
    log.warn({ err, id: posted.id, room }, "chat: emit for the posted message threw; message is durable, this emit was not");
  }
  // A quiet post is the record without the interruption: it stays unread (so
  // peek and the viewer still surface it) and catches up inside whatever
  // bundle a later ordinary message causes, but it wakes nobody itself --
  // neither an agent's inbox below nor the human's desk further down.
  if (quiet) return { id: posted.id, recipients: [] };
  for (const recipient of fromSlack ? [] : posted.recipients) {
    queueMicrotask(() => {
      deliverSerialized(deliveryChains, db, inboxDeps, herdr, log, retryDelayMs, recipient, { room, dm: dm !== null, id: posted.id }).catch((err) => {
        log.warn({ err, room, recipient, id: posted.id }, "chat: inbox delivery failed");
      });
    });
  }
  // Independent of chat_members / wake_on: agents create rooms via
  // join-creates, so the human is typically not a member yet, and a
  // member with wake_on='none' must still get a desk alert. A DM counts only
  // when the human is dm.a or dm.b: dmRoomFor seats them as a silent member
  // of every DM between two agents.
  const humanHandle = getSetting<string>("chat.humanHandle").value;
  const slackRoom = dm !== null && (isSlackIdentity(dm.a) || isSlackIdentity(dm.b));
  const dmToHuman = dm !== null && (dm.a === humanHandle || dm.b === humanHandle);
  if (humanHandle && handle !== humanHandle && !slackRoom && (dmToHuman || resolveMentions(body, mentions, db).includes(humanHandle))) {
    try {
      const authorName = identityName(handle, db);
      const title = dm ? `DM from ${authorName}` : `#${room}`;
      // The click target: the viewer at this exact message, when the viewer is
      // configured. The tray opens `url` on a default click for any category.
      notifyEnabled(
        CHAT_NOTIFICATION_CATEGORY,
        title,
        `${authorName}: ${body}`,
        chatViewerUrl(readChatViewerUrlSetting(), room, posted.id),
        undefined,
        `chat:${posted.id}`,
      );
    } catch (err) {
      log.warn({ err, id: posted.id, room }, "chat: desk notify threw after a successful post");
    }
  }
  return posted;
}

/** A `fromSlack` post wakes no inbox, so the delivery seams never run. */
export function slackRoomPoster(
  db: Database,
  emitEvent: (topic: string, payload?: unknown) => unknown,
  log: Logger,
): (args: { room: string; handle: string; body: string; fromSlack: true }) => { id: number } | undefined {
  const unusedChains = new Map<string, Promise<void>>();
  return (args) => postAndNotify(db, emitEvent, args, defaultInboxDeps, herdrRequest, unusedChains, log, 0);
}

/**
 * A handle with no identity and no presence row can still post (unsigned
 * scripts, legacy handles), except from a pane or session signed in as
 * someone else: every reply hint would name an address no session reads.
 */
function unreachableSenderRefusal(
  handle: string,
  origin: { pane?: string; sessionId?: string },
  db: Database,
  registryDeps: RegistryDeps | undefined,
  handoffDeps: HandoffDeps = defaultHandoffDeps,
): { ok: false; error: string; failure: { code: string; message: string } } | null {
  if (fixedIdentityRefusal(handle) !== undefined || getIdentity(handle, db) || presenceForHandle(handle, db)) return null;
  const now = Date.now();
  const th = presenceThresholds();
  const live = (row: PresenceRow | null): row is PresenceRow => row !== null && row.handle !== handle && buddyStatus(row, now, th, registryDeps, (h) => pendingHandoffFor(h, db, handoffDeps) !== null) !== "offline";
  const byPane = typeof origin.pane === "string" ? signedInPresenceForPane(origin.pane, db) : null;
  const bySession = typeof origin.sessionId === "string" ? presenceForSession(origin.sessionId, db) : null;
  const holder = live(byPane) ? { row: byPane, where: "pane" } : live(bySession) ? { row: bySession, where: "session" } : null;
  if (!holder) return null;
  const message = `This ${holder.where} is signed in as ${holder.row.name}; post as ${holder.row.name}`;
  return { ok: false, error: `chat: ${message}`, failure: { code: "pane-signed-in", message } };
}

export type SlackRefusal = { ok: false; error: string; failure: { code: string; message: string } };

const SLACK_NOT_RECORDED = "Slack has this message, but it could not be saved to the room, so do not send it again";

const CHAT_CLOSED = "This Slack chat is closed, so the message was not sent";
const CHAT_CLOSED_CODE = "rt_chat_closed";

export function slackRefusal(message: string): SlackRefusal {
  return { ok: false, error: `chat: ${message}`, failure: { code: "slack-chat", message } };
}

/** Whether the session is the one signed in as this handle; a missing session never is. */
export function sessionSeatedOn(handle: string, sessionId: string | undefined, db: Database): boolean {
  return sessionId !== undefined && presenceForHandle(handle, db)?.sessionId === sessionId;
}

/**
 * Where a DM between these two goes, decided before the room exists so a
 * refusal leaves no orphan room. `conversation` set means Slack. That route
 * reaches a real person, so unlike an ordinary DM it requires the session
 * seated on the handle: assertSessionOwnsHandle passes a missing session or a
 * pruned row.
 */
function slackRoute(fromId: string, toId: string, sessionId: string | undefined, db: Database): { refused: SlackRefusal } | { refused?: undefined; conversation?: SlackConversation } {
  if (isSlackIdentity(fromId)) return { refused: slackRefusal(`${identityName(fromId, db)} speaks only through Slack`) };
  // A fresh agent that resumed a chat holds a row whose room is the old pair's, so the pair hash would miss it.
  const assigned = conversationForAgent(fromId, db);
  const latest = assigned?.slackHandle === toId ? assigned : latestConversationForRoom(dmRoomName(fromId, toId), db);
  if (latest && latest.closedAt !== null) return { refused: slackRefusal(CHAT_CLOSED) };
  if (latest?.agentHandle === fromId) {
    if (!sessionSeatedOn(fromId, sessionId, db)) {
      return { refused: slackRefusal("Only the session signed in as this pane can send to its Slack chat, so sign in and try again") };
    }
    return { conversation: latest };
  }
  if (isSlackIdentity(toId)) return { refused: slackRefusal(`Only the pane holding ${identityName(toId, db)}'s open Slack chat can message them`) };
  return {};
}

/**
 * Sends first so a failure reaches the pane with no chat row behind it.
 * `stored` is what the chat row keeps: redacted, and without the prefix.
 */
async function deliverSlackReply(
  client: () => Promise<SlackClient | null>,
  conversation: SlackConversation,
  body: string,
  sleep: (ms: number) => Promise<void>,
  log: Logger,
  persona: SlackPersona,
  db: Database,
): Promise<{ ok: true; stored: string; redacted: boolean } | { ok: false; error: string; failure?: SlackRefusal["failure"] }> {
  if (namesTicket(body, ticketsForChain(conversation.id, db))) return slackRefusal(TICKET_ON_SLACK);
  const { text, redacted } = redactSecrets(body);
  const outgoing = withPrefix(text, persona);
  const stored = outgoing.slice(slackPrefix(persona).length);
  if (!stored) return { ok: false, error: "chat: that message is empty without the prefix, so it was not sent" };
  // The host can stop the chat during any wait here, and Slack would take the message after its goodbye.
  const stillOpen = () => conversationById(conversation.id, db)?.closedAt === null;
  const sleepWhileOpen = async (ms: number) => {
    await sleep(ms);
    if (!stillOpen()) throw new SlackError(CHAT_CLOSED_CODE);
  };
  try {
    const slack = await client();
    if (!slack) return { ok: false, error: "chat: Slack is not connected on this machine, so the message was not sent" };
    if (!stillOpen()) return slackRefusal(CHAT_CLOSED);
    await postHonouringRetryAfter(slack, conversation.slackChannel, outgoing, sleepWhileOpen);
  } catch (err) {
    if (err instanceof SlackError && err.code === CHAT_CLOSED_CODE) return slackRefusal(CHAT_CLOSED);
    log.warn({ err, conversation: conversation.id }, "chat: Slack reply failed");
    return { ok: false, error: `chat: Slack did not take the message (${err instanceof SlackError ? err.code : "the token could not be read"})` };
  }
  return { ok: true, stored, redacted };
}

/** One line, because Claude Code dispatches a slash command from the first line only. */
export function inviteText(room: string, from: string, note?: string): string {
  const head = `/chat:join ${room}`;
  const body = note?.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();
  return body ? `${head} note from ${from}: ${body}` : head;
}

export function createChatHandlers(opts: {
  db: Database;
  emitEvent: (topic: string, payload?: unknown) => unknown;
  herdr?: typeof herdrRequest;
  inboxDeps?: InboxDeps;
  /** The registry probe behind buddyStatus (chat:who, chat:buddies) and signIn's reclaim check; real by default, fakeable the same way inboxDeps is. */
  registryDeps?: RegistryDeps;
  /** The registry probe behind a pending chat hand-off; real by default. */
  handoffDeps?: HandoffDeps;
  /** repo/branch/room derivation for `--pane` sign-in (lib/repo-for-cwd.ts, the same index-based, no-sync-git-spawn source pane.ts's own paneRow uses). */
  repoIndex?: () => Record<string, string>;
  exec?: typeof runCapture;
  /** `findPaneSessionRetrying`'s wall-clock budget/poll; overridable so a test whose fake herdr never resolves does not have to wait out the real production budget. */
  paneSessionBudgetMs?: number;
  paneSessionPollMs?: number;
  /** Claude Code session registry roots for the pane-process fallback; claude-registry.ts's own roots by default. */
  claudeRegistryRoots?: string[];
  /** Request logger; wired from ctx.log by command-router.ts. */
  log?: Logger;
  /** deliverPost's single-retry delay; overridable so a test doesn't pay the real ~300ms. */
  retryDelayMs?: number;
  /** Shared with createChatDeliverySweep so the periodic sweep chains behind the same in-flight post deliveries instead of racing them; defaults to a private map when the caller (a bare createChatHandlers test) has no sweep. */
  deliveryChains?: Map<string, Promise<void>>;
  /** Resolves null when no Slack token is set; real by default, fakeable the same way inboxDeps is. */
  slackClient?: () => Promise<SlackClient | null>;
  /** Real by default: the persona setting, read for each reply. */
  slackPersona?: () => SlackPersona;
  /** The wait for Slack's Retry-After; overridable so a test doesn't pay it. */
  slackSleep?: (ms: number) => Promise<void>;
  /** The operator's desk notice for a Slack chat a sign-out closed; real by default. */
  slackNotify?: (title: string, message: string) => void;
  /** How a closed milestone reaches its requester; real by default. */
  slackMilestones?: MilestoneDeps;
}): {
  // A mapped type over CHAT_COMMANDS with a direct `unknown` payload, not
  // `Pick<TypedHandlers, ...>`: a wider `unknown` param still satisfies
  // TypedHandlers' narrower one at the command-router.ts assembly site
  // (function parameter contravariance).
  [K in (typeof CHAT_COMMANDS)[number]]: (payload: unknown) => Promise<CommandResult<K>>;
} {
  const { db, emitEvent } = opts;
  const log = opts.log ?? defaultLog;
  const herdr = opts.herdr ?? herdrRequest;
  const inboxDeps = opts.inboxDeps ?? defaultInboxDeps;
  const registryDeps = opts.registryDeps;
  const handoffDeps = opts.handoffDeps ?? defaultHandoffDeps;
  const repoIndex = opts.repoIndex ?? (() => ({}));
  const exec = opts.exec ?? runCapture;
  const paneSessionBudgetMs = opts.paneSessionBudgetMs ?? PANE_SESSION_BUDGET_MS;
  const paneSessionPollMs = opts.paneSessionPollMs ?? PANE_SESSION_POLL_MS;
  const claudeRegistryRoots = opts.claudeRegistryRoots;
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  // One chain map per handler instance (one daemon, one db): shared across
  // every chat:post/chat:dm call so deliverSerialized actually serializes.
  // Also shared with the delivery sweep when the caller passes one in, so a
  // sweep re-delivery chains behind rather than races an in-flight post.
  const deliveryChains = opts.deliveryChains ?? new Map<string, Promise<void>>();
  const slackClient = opts.slackClient ?? slackClientFromSecrets;
  const slackSleep = opts.slackSleep ?? ((ms: number) => Bun.sleep(ms));
  const slackNotify = opts.slackNotify ?? slackDeskNotify;
  const slackCloseDeps = {
    db,
    client: slackClient,
    notify: slackNotify,
    post: slackRoomPoster(db, emitEvent, log),
    now: Date.now,
    milestones: opts.slackMilestones ?? realMilestoneDeps({ db, emitEvent, log, notify: slackNotify }),
    herdrRunnerFor: realHerdrRunnerFor,
  };
  const resolveMention = (m: string): string => (m === "here" ? m : resolveHandle(m, db));
  const namesOf = (ids: string[]): string[] => {
    const names = identityNames(ids, db);
    return ids.map((id) => names.get(id) ?? id);
  };

  /** A session that signed out leaves its Slack chat; not awaited, since sign-out runs on SessionEnd's short budget. finishClose marks the row closed before its first Slack send. */
  function closeHeldSlack(handle: string): void {
    const held = conversationForAgent(handle, db);
    if (!held) return;
    finishClose(held.id, "pane-gone", undefined, slackCloseDeps).catch((err) => {
      log.warn({ err, conversation: held.id }, "chat: sign-out could not close its Slack chat");
    });
  }

  /** The sign-in welcome: the session's rooms and its unread catch-up, and the read cursors it shows up to. */
  function composeWelcome(handle: string, name: string): { content: string; cursors: Array<{ room: string; upToId: number }>; newestAt: number } {
    const rooms = listRooms(handle, db).map((r) => r.room);
    // A non-advancing peek, not readUnread: the welcome is composed BEFORE
    // delivery is attempted, and readUnread's cursor write happens
    // unconditionally at read time -- a failed or unresolvable welcome
    // would then have permanently skipped whatever it "showed". The
    // cursor only actually advances, per room, once deliverWelcomeOnce
    // confirms the frame was sent.
    const peeked = peekUnread({ handle, limit: WELCOME_CATCHUP_LIMIT }, db);
    const catchup = peeked.map((r) => ({ room: r.room, lines: r.messages.map((m) => `${m.name}: ${m.body}`) }));
    const senders = peeked.flatMap((r) =>
      r.messages.map((m) => ({ handle: m.handle, name: m.name, room: r.room, passedOn: resolveHandle(m.handle, db) !== m.handle })),
    );
    const cursors = peeked.map((r) => ({ room: r.room, upToId: r.messages[r.messages.length - 1]!.id }));
    const newestAt = Math.max(0, ...peeked.flatMap((r) => r.messages.map((m) => m.postedAt)));
    return { content: wrapCrossSession("rt chat", renderWelcome(name, rooms, catchup, senders)), cursors, newestAt };
  }

  function queueSignedOut(sessionId: string, handle: string): void {
    const content = wrapCrossSession("rt chat", renderSignedOut());
    queueMicrotask(() => {
      serializeDelivery(deliveryChains, chainKey(WELCOME_CHAIN_ROOM, handle), async () => {
        const binding = inboxDeps.resolve(sessionId);
        if (!binding || !inboxAlive(binding)) return;
        await inboxDeps.deliver(binding.socketPath, content);
      }).catch((err) => {
        log.warn({ err, handle }, "chat: signed-out delivery failed");
      });
    });
  }

  /** Delivers the welcome once the caller has answered. */
  function queueWelcome(sessionId: string, handle: string, name: string): void {
    const { content, cursors } = composeWelcome(handle, name);
    queueMicrotask(() => {
      deliverWelcome(db, deliveryChains, inboxDeps, sessionId, handle, content, cursors).catch((err) => {
        log.warn({ err, handle }, "chat: welcome delivery failed");
      });
    });
  }


  return {
    "chat:join": async (rawPayload: unknown): Promise<CommandResult<"chat:join">> => {
      if (!rawPayload || typeof rawPayload !== "object") return { ok: false, error: "chat:join requires an object payload" };
      const payload = rawPayload as Commands["chat:join"]["payload"];
      const { room, wakeOn, cwd, pane } = payload;
      if (!isValidChatName(payload.handle)) return { ok: false, error: `invalid handle "${payload.handle}"` };
      if (!isValidChatName(room)) return { ok: false, error: `invalid room "${room}"` };
      if (wakeOn !== undefined && !isValidWakeOn(wakeOn)) {
        return { ok: false, error: `invalid wakeOn "${wakeOn}"; must be one of ${VALID_WAKE_ON.join(", ")}` };
      }
      const handle = resolveHandle(payload.handle, db);
      try {
        const data = joinRoom({ room, handle, wakeOn, cwd, pane }, db);
        return { ok: true, data: { ...data, name: identityName(data.handle, db) } };
      } catch (err) {
        return failureFrom(err);
      }
    },

    "chat:leave": async (rawPayload: unknown): Promise<CommandResult<"chat:leave">> => {
      const payload = rawPayload as Commands["chat:leave"]["payload"];
      leaveRoom(payload.room, resolveHandle(payload.handle, db), db);
      return { ok: true, data: {} };
    },

    "chat:post": async (rawPayload: unknown): Promise<CommandResult<"chat:post">> => {
      const payload = rawPayload as Commands["chat:post"]["payload"];
      const { room, body, quiet } = payload;
      if (!isValidChatName(room)) return { ok: false, error: `invalid room "${room}"` };
      if (!isValidChatName(payload.handle)) return { ok: false, error: `invalid handle "${payload.handle}"` };
      if (!isValidBody(body)) return { ok: false, error: `body must be a non-empty string under ${MAX_BODY_BYTES} bytes` };
      if (payload.mentions !== undefined && !Array.isArray(payload.mentions)) return { ok: false, error: "mentions must be an array of handles" };
      // Rejected rather than coerced: a truthy non-boolean (the string
      // "false", say) would silently suppress every wake this post owes.
      if (quiet !== undefined && typeof quiet !== "boolean") return { ok: false, error: "quiet must be a boolean" };
      const invalidMention = payload.mentions?.find((m) => !isValidChatName(m));
      if (invalidMention !== undefined) return { ok: false, error: `invalid handle "${invalidMention}"` };
      const handle = resolveHandle(payload.handle, db);
      if (isSlackIdentity(handle)) return slackRefusal(`${identityName(handle, db)} speaks only through Slack`);
      const conversation = conversationForRoom(room, db);
      if (conversation?.agentHandle === handle) {
        return slackRefusal(`A post here never reaches Slack, so reply to ${identityName(conversation.slackHandle, db)} with chat_dm`);
      }
      const unreachable = unreachableSenderRefusal(handle, { pane: payload.pane }, db, registryDeps, handoffDeps);
      if (unreachable) return unreachable;
      const mentions = payload.mentions?.map(resolveMention);
      // A typo'd room previously no-op'd through postMessage's REVIVE (a
      // no-op for a room with no chat_rooms row) and returned ok with no
      // recipients — unreachable except by the exact typo'd name.
      if (roomArchivedAt(room, db) === undefined) {
        const nearby = closestRoomNames(room, handle, db);
        return { ok: false, error: `unknown room "${room}"${nearby.length ? `... did you mean: ${nearby.join(", ")}` : ""}` };
      }
      // The human's post is the coordinator's: it wakes the whole room without
      // him having to mention anyone. Stored as an explicit @here so the live
      // push, the sweep, and the record all see the same thing. Rooms default
      // to wake-on mention, so an agent's un-addressed post wakes nobody.
      const effectiveMentions = handle === getSetting<string>("chat.humanHandle").value ? [...(mentions ?? []), "here"] : mentions;
      const posted = postAndNotify(db, emitEvent, { room, handle, body, mentions: effectiveMentions, quiet }, inboxDeps, herdr, deliveryChains, log, retryDelayMs);
      if (!posted) return { ok: false, error: "chat: post failed (retry budget exhausted)" };
      const others = listMembers(room, db).filter((m) => m.handle !== handle).length;
      return { ok: true, data: { ...posted, recipientNames: namesOf(posted.recipients), others } };
    },

    "chat:ack": async (rawPayload: unknown): Promise<CommandResult<"chat:ack">> => {
      const payload = rawPayload as Commands["chat:ack"]["payload"];
      const { id } = payload;
      if (!isValidChatName(payload.handle)) return { ok: false, error: `invalid handle "${payload.handle}"` };
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "id must be a positive message id" };
      const handle = resolveHandle(payload.handle, db);
      const res = ackMessage({ messageId: id, handle }, db);
      if (!res.ok) {
        const why =
          res.reason === "unknown-message"
            ? `no message #${id}`
            : res.reason === "own-message"
              ? `message #${id} is your own`
              : `you are not a member of the room message #${id} is in`;
        return { ok: false, error: why };
      }
      const ackerPresence = presenceForHandle(handle, db);
      if (ackerPresence) touchLastSeen(ackerPresence.sessionId, Date.now(), db);
      // Only a first ack owes a receipt: a repeat is already recorded, and
      // re-waking the author is exactly the noise this verb exists to avoid.
      if (!res.already) {
        const { author, body } = res;
        queueMicrotask(() => {
          deliverAck(db, inboxDeps, log, { author, acker: handle, messageId: id, body }).catch((err) => {
            log.warn({ err, id, handle }, "chat: ack delivery failed");
          });
        });
      }
      return { ok: true, data: { author: res.author, authorName: identityName(res.author, db), room: res.room, already: res.already } };
    },

    "chat:claim": async (rawPayload: unknown): Promise<CommandResult<"chat:claim">> => {
      const payload = rawPayload as Commands["chat:claim"]["payload"];
      const { id } = payload;
      if (!isValidChatName(payload.handle)) return { ok: false, error: `invalid handle "${payload.handle}"` };
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "id must be a positive message id" };
      const handle = resolveHandle(payload.handle, db);
      const res = claimMessage({ messageId: id, handle }, db);
      if (!res.ok) {
        const why = {
          "unknown-message": `no message #${id}`,
          "own-message": `message #${id} is your own`,
          "not-a-member": `you are not a member of the room message #${id} is in`,
          dm: `message #${id} is a DM; nobody else can answer it`,
        }[res.reason];
        return { ok: false, error: why };
      }
      if (res.outcome === "lost") {
        return { ok: true, data: { outcome: "lost", holder: res.holder, holderName: identityName(res.holder, db), claimedAt: res.claimedAt, expiresAt: res.expiresAt } };
      }
      if (res.outcome === "held") return { ok: true, data: { outcome: "held", author: res.author, authorName: identityName(res.author, db), room: res.room } };
      const { author, room, body, previousHolder } = res;
      const authorName = identityName(author, db);
      queueMicrotask(() => {
        deliverClaim(db, inboxDeps, log, { author, claimer: handle, messageId: id, body, previousHolder }).catch((err) => {
          log.warn({ err, id, handle }, "chat: claim delivery failed");
        });
      });
      return {
        ok: true,
        data: previousHolder
          ? { outcome: "claimed", author, authorName, room, previousHolder, previousHolderName: identityName(previousHolder, db) }
          : { outcome: "claimed", author, authorName, room },
      };
    },

    "chat:release": async (rawPayload: unknown): Promise<CommandResult<"chat:release">> => {
      const payload = rawPayload as Commands["chat:release"]["payload"];
      const { id } = payload;
      if (!isValidChatName(payload.handle)) return { ok: false, error: `invalid handle "${payload.handle}"` };
      if (!Number.isInteger(id) || id <= 0) return { ok: false, error: "id must be a positive message id" };
      const handle = resolveHandle(payload.handle, db);
      const res = releaseClaim({ messageId: id, handle }, db);
      if (!res.ok) {
        const why = {
          "unknown-message": `no message #${id}`,
          "not-claimed": `#${id} is not claimed`,
          "not-holder": `you are neither the holder of #${id} nor its author`,
        }[res.reason];
        return res.reason === "not-holder" ? { ok: false, error: why, failure: { code: "not-holder", message: why } } : { ok: false, error: why };
      }
      return { ok: true, data: { holder: res.holder, holderName: identityName(res.holder, db) } };
    },

    "chat:read": async (rawPayload: unknown): Promise<CommandResult<"chat:read">> => {
      const payload = rawPayload as Commands["chat:read"]["payload"];
      const { room, limit, sinceMs } = payload;
      const handle = resolveHandle(payload.handle, db);
      const rooms = readUnread({ handle, room, limit: clampLimit(limit, 20), sinceMs }, db);
      const readerPresence = presenceForHandle(handle, db);
      if (readerPresence) touchLastSeen(readerPresence.sessionId, Date.now(), db);
      return { ok: true, data: { rooms } };
    },

    "chat:rooms": async (rawPayload: unknown): Promise<CommandResult<"chat:rooms">> => {
      const payload = rawPayload as Commands["chat:rooms"]["payload"];
      const listed = listRooms(resolveHandle(payload.handle, db), db, { includeArchived: payload.includeArchived === true })
        .map((room) => ({ room, dm: dmParticipants(room.room, db) }));
      const names = identityNames(listed.flatMap(({ dm }) => (dm ? [dm.a, dm.b] : [])), db);
      const rooms = listed.map(({ room, dm }) => {
        const defaultWake = roomDefaultWake(room.room, db);
        const withDefault = defaultWake ? { ...room, defaultWake } : room;
        if (!dm) return withDefault;
        return { ...withDefault, kind: "dm" as const, participants: { ...dm, aName: names.get(dm.a) ?? dm.a, bName: names.get(dm.b) ?? dm.b } };
      });
      return { ok: true, data: { rooms } };
    },

    "chat:who": async (rawPayload: unknown): Promise<CommandResult<"chat:who">> => {
      const payload = rawPayload as Commands["chat:who"]["payload"];
      const now = Date.now();
      const th = presenceThresholds();
      const dm = dmParticipants(payload.room, db);
      let rows = listMembers(payload.room, db);
      if (dm) {
        const humanHandle = getSetting<string>("chat.humanHandle").value;
        // The silent wake_on=none row dm-store adds for the human is not a
        // DM participant — drop it, unless he's one of the two named ones.
        if (humanHandle !== dm.a && humanHandle !== dm.b) {
          rows = rows.filter((member) => member.handle !== humanHandle);
        }
      }
      // One registry scan for the whole room, reused by every member's status.
      const scoped = snapshotRegistryDeps(registryDeps);
      const members = rows.map((member) => {
        const presence = presenceForHandle(member.handle, db);
        // Status is a presence-only concept now: an unsigned plan-1 member
        // (no presence row, e.g. a chat_members row this task's deletions
        // left behind or a name never signed in) has no session to probe
        // the registry with, so it reads offline rather than guessing from
        // stale membership columns.
        const status: BuddyStatus = presence ? buddyStatus(presence, now, th, scoped, (h) => pendingHandoffFor(h, db, handoffDeps) !== null) : "offline";
        return { ...member, status };
      });
      return { ok: true, data: { members } };
    },

    "chat:mark": async (rawPayload: unknown): Promise<CommandResult<"chat:mark">> => {
      const payload = rawPayload as Commands["chat:mark"]["payload"];
      const { handle, room, upto } = payload;
      // isSafeInteger, not isInteger: an unsafe integer (2^53+1) survives the
      // > 0 check, then Math.min(upto, maxId) in markRead clamps it to maxId,
      // silently marking the whole room read instead of one message.
      if (upto !== undefined && (!Number.isSafeInteger(upto) || upto <= 0)) {
        return { ok: false, error: "upto must be a positive message id" };
      }
      markRead(resolveHandle(handle, db), room, upto, db);
      return { ok: true, data: {} };
    },

    "chat:messages": async (rawPayload: unknown): Promise<CommandResult<"chat:messages">> => {
      const payload = rawPayload as Commands["chat:messages"]["payload"];
      const { room, before, limit } = payload;
      const messages = listMessages({ room, before, limit: clampLimit(limit, 50) }, db);
      return { ok: true, data: { messages } };
    },

    "chat:sign-in": async (rawPayload: unknown): Promise<CommandResult<"chat:sign-in">> => {
      const payload = rawPayload as Commands["chat:sign-in"]["payload"];
      const { baseHandle, cwd, repo, branch, pane, statusText, viaPane, room: explicitRoom, noRoom } = payload;
      if (baseHandle !== undefined && !isValidChatName(baseHandle)) return { ok: false, error: `invalid handle "${baseHandle}"` };
      if (explicitRoom !== undefined && !isValidChatName(explicitRoom)) return { ok: false, error: `invalid room "${explicitRoom}"` };
      const requested = payload.continue;
      if (requested !== undefined && !isValidChatName(requested)) return { ok: false, error: `invalid handle "${requested}"` };

      let sessionId = payload.sessionId;
      let signInCwd = cwd;
      let signInRepo = repo;
      let signInBranch = branch;
      // The room --pane sign-in joins on its own: derived from the TARGET
      // pane's cwd (never the invoking process's, which never resolves one
      // for --pane at all -- see commands/chat.ts's runSignInViaPane) through
      // the SAME identity -> roomForIdentity codec the CLI's own sign-in uses
      // (lib/chat-room.ts), so a pane-signed-in and a normally-signed-in
      // agent for the same repo always land in the same room -- the
      // index-based repoForCwd label below is display-only (presence.repo)
      // and must not double as the room source, since it diverges from
      // roomForIdentity's path-kind rule on every pool-slot worktree. The
      // daemon uses `deriveRoomForCwdAsync`, not the CLI's sync
      // `deriveRoomForCwd`: this runs on the daemon thread, which must never
      // sync-exec (MAT-222). `--room` overrides the derivation outright;
      // `--no-room` skips it, same as a pane with no repo cwd. A derivation
      // failure degrades to no room rather than failing the sign-in --
      // exactly like a joinRoom failure below.
      let derivedRoom: string | null = null;

      if (viaPane) {
        if (!pane) return { ok: false, error: "chat: sign-in --pane requires a pane id" };
        const { paneId: paneRef, sockPath } = resolvePaneRef(pane);
        const resolved = await findPaneSessionRetrying(herdr, paneRef, paneSessionBudgetMs, paneSessionPollMs, sockPath, claudeRegistryRoots);
        if (!resolved.ok) return resolved;
        sessionId = resolved.session.sessionId;
        if (signInCwd === undefined) signInCwd = resolved.session.cwd;

        if (signInCwd) {
          if (signInRepo === undefined) signInRepo = repoForCwd(signInCwd, repoIndex()) ?? undefined;
          if (signInBranch === undefined) signInBranch = await branchForCwd(signInCwd, exec);
        }

        if (noRoom) {
          derivedRoom = null;
        } else if (explicitRoom) {
          derivedRoom = explicitRoom;
        } else if (signInCwd) {
          try {
            derivedRoom = await deriveRoomForCwdAsync(signInCwd, exec);
          } catch (err) {
            log.warn({ err, cwd: signInCwd }, "chat: --pane sign-in could not derive a room for this cwd");
            derivedRoom = null;
          }
        }
      }
      if (!sessionId) return { ok: false, error: "chat: sign-in requires a sessionId or --pane" };

      let continueId: string | undefined;
      let resolvedBase = baseHandle;
      if (requested !== undefined) continueId = resolveHandle(requested, db);
      // No explicit request: prefer a name someone CHOSE for this session
      // (registry nameSource "user": --name at launch, /rename). Claude Code's
      // auto-derived names (nameSource "derived") are skipped for a pool draw.
      if (continueId === undefined && resolvedBase === undefined) {
        const binding = inboxDeps.resolve(sessionId);
        if (binding?.name && binding.nameSource === "user" && isValidChatName(binding.name) && !isSlackIdentity(binding.name)) resolvedBase = binding.name;
      }
      // The identity `rt agent start` (or herd:spawn) reserved rides on the
      // agent record, never on the session name (that becomes the pane title).
      // A legacy reservation with no identity row resolves by name, which can
      // reach a newer identity sharing it; only an id resolving to itself is
      // this session's to continue.
      if (continueId === undefined && resolvedBase === undefined) {
        const reserved = getAgent(sessionId, db)?.handle;
        if (reserved && isValidChatName(reserved)) {
          if (resolveHandle(reserved, db) === reserved) continueId = reserved;
          else resolvedBase = baseOfHandle(reserved);
        }
      }

      const signInWith = (request: { baseHandle?: string; continueId?: string }) =>
        signIn({ sessionId, ...request, cwd: signInCwd, repo: signInRepo, branch: signInBranch, pane, statusText }, db, registryDeps);
      let data: ReturnType<typeof signIn>;
      try {
        try {
          data = signInWith({ baseHandle: resolvedBase, continueId });
        } catch (err) {
          // A typed NAME or a reservation live in another session retries under its base name, suffixed (remy-2); a typed ID is refused as-is, since a minted id reaches agents only through reply hints and a suffix would silently hand it a different identity.
          const typedTheId = requested !== undefined && requested === continueId && identityName(continueId, db) !== continueId;
          if (continueId === undefined || typedTheId || !(err instanceof Error) || !err.message.includes("handle reclaimed")) throw err;
          data = signInWith({ baseHandle: getIdentity(continueId, db)?.baseName ?? baseOfHandle(continueId) });
        }
      } catch (err) {
        return failureFrom(err);
      }
      // signIn retries a busy write, but still reports undefined once its
      // retry budget is exhausted.
      if (!data) return { ok: false, error: "chat: sign-in failed, database busy" };

      if (derivedRoom) {
        try {
          joinRoom({ room: derivedRoom, handle: data.handle, cwd: signInCwd, pane }, db);
        } catch (err) {
          log.warn({ err, room: derivedRoom, handle: data.handle }, "chat: --pane sign-in could not join the derived room");
          derivedRoom = null;
        }
      }

      queueWelcome(sessionId, data.handle, data.name);

      return { ok: true, data: { ...data, sessionId, room: derivedRoom } };
    },

    // A missing row is the common case, not a refusal: SessionEnd fires for
    // every session and most never sign in.
    //
    // viaPane resolves `pane` -> sessionId through the same findPaneSession
    // path chat:sign-in --pane uses, so a foreign CLAUDE_CODE_SESSION_ID the
    // caller happens to have inherited never substitutes for the target
    // pane's own session -- that would sign the wrong session out.
    "chat:sign-out": async (rawPayload: unknown): Promise<CommandResult<"chat:sign-out">> => {
      const payload = rawPayload as Commands["chat:sign-out"]["payload"];
      let sessionId = payload.sessionId;
      if (payload.viaPane) {
        if (!payload.pane) return { ok: false, error: "chat: sign-out --pane requires a pane id" };
        const { paneId: paneRef, sockPath } = resolvePaneRef(payload.pane);
        const snap = await herdr<{ snapshot: HerdrSnapshot }>("session.snapshot", {}, { sockPath });
        if (!snap.ok) return herdrError(snap);
        const resolved = await findPaneSessionOrProcess(herdr, snap.result.snapshot, paneRef, sockPath, claudeRegistryRoots);
        if (!resolved) return { ok: false, error: `chat: no Claude session found for pane "${payload.pane}"` };
        sessionId = resolved.sessionId;
      }
      if (!sessionId) return { ok: false, error: "chat: sign-out requires a sessionId or --pane" };
      deleteChatSession(sessionId);
      const presence = presenceForSession(sessionId, db);
      if (!presence) return { ok: true, data: { sessionId } };
      // A session clearing itself hands its identity to the next one; the
      // hand-off signs the row out itself if it never completes.
      // Only a /clear's sign-out waits for the next session to take the name; an exit or a
      // sign-out the session asked for ends the hand-off and signs out as always.
      if (payload.reason === "clear" && pendingHandoffFor(presence.handle, db, handoffDeps)?.fromSessionId === sessionId) {
        markOldSessionEnded(sessionId, db);
        return { ok: true, data: { sessionId } };
      }
      dropHandoffFrom(sessionId, db);
      signOut(sessionId, undefined, db);
      closeHeldSlack(presence.handle);
      if (payload.viaPane) queueSignedOut(sessionId, presence.handle);
      return { ok: true, data: { sessionId } };
    },

    "chat:handoff-begin": async (rawPayload: unknown): Promise<CommandResult<"chat:handoff-begin">> => {
      const payload = rawPayload as Commands["chat:handoff-begin"]["payload"];
      if (!isSessionId(payload?.sessionId) || !Number.isSafeInteger(payload.pid) || payload.pid <= 0) return { ok: false, error: "chat:handoff-begin requires a sessionId and a positive pid" };
      const now = Date.now();
      // Dated from when the reset was asked for, so the catch-up also covers what reached the old session before begin.
      const since = typeof payload.since === "number" && Number.isFinite(payload.since) && payload.since <= now ? payload.since : now;
      const r = beginHandoff({ sessionId: payload.sessionId, pid: payload.pid, now: since }, db, handoffDeps);
      if ("refused" in r) return handoffRefusal(r);
      return { ok: true, data: { handle: r.handle } };
    },

    "chat:handoff-complete": async (rawPayload: unknown): Promise<CommandResult<"chat:handoff-complete">> => {
      const payload = rawPayload as Commands["chat:handoff-complete"]["payload"];
      if (!isSessionId(payload?.fromSessionId) || !isSessionId(payload.sessionId)) return { ok: false, error: "chat:handoff-complete requires fromSessionId and sessionId" };
      const r = completeHandoff({ fromSessionId: payload.fromSessionId, sessionId: payload.sessionId }, db, handoffDeps);
      if ("refused" in r) return handoffRefusal(r);
      const name = identityName(r.handle, db);
      // What reached the old session during the reset went with its context; the catch-up shows it again.
      rewindReadCursors(r.handle, r.startedAt, db);
      if (payload.quiet) {
        // The caller adds the welcome to the new session itself, so it lands without starting a turn,
        // unless something arrived during the reset: that is owed a wake like any other delivery.
        const { content, cursors, newestAt } = composeWelcome(r.handle, name);
        if (newestAt < r.startedAt) {
          for (const { room, upToId } of cursors) markDelivered(room, r.handle, upToId, db);
          return { ok: true, data: { handle: r.handle, name, welcome: content } };
        }
      }
      queueWelcome(payload.sessionId, r.handle, name);
      return { ok: true, data: { handle: r.handle, name } };
    },

    "chat:handoff-cancel": async (rawPayload: unknown): Promise<CommandResult<"chat:handoff-cancel">> => {
      const payload = rawPayload as Commands["chat:handoff-cancel"]["payload"];
      if (!isSessionId(payload?.fromSessionId) || (payload.sessionId !== undefined && !isSessionId(payload.sessionId))) return { ok: false, error: "chat:handoff-cancel requires fromSessionId" };
      const handle = handoffFromSession(payload.fromSessionId, db)?.handle;
      const r = cancelHandoff({ fromSessionId: payload.fromSessionId, ...(payload.sessionId ? { sessionId: payload.sessionId } : {}) }, db, handoffDeps);
      if ("refused" in r) return handoffRefusal(r);
      if (r.signedOut && handle) closeHeldSlack(handle);
      return { ok: true, data: r };
    },

    "chat:away": async (rawPayload: unknown): Promise<CommandResult<"chat:away">> => {
      const payload = rawPayload as Commands["chat:away"]["payload"];
      const refused = assertionError(() => assertSessionSignedIn(payload.sessionId, db));
      if (refused) return refused;
      setAway(payload.sessionId, payload.text, db);
      return { ok: true, data: {} };
    },

    "chat:back": async (rawPayload: unknown): Promise<CommandResult<"chat:back">> => {
      const payload = rawPayload as Commands["chat:back"]["payload"];
      const refused = assertionError(() => assertSessionSignedIn(payload.sessionId, db));
      if (refused) return refused;
      setAway(payload.sessionId, null, db);
      return { ok: true, data: {} };
    },

    "chat:buddies": async (): Promise<CommandResult<"chat:buddies">> => {
      return { ok: true, data: { buddies: listBuddies(Date.now(), db, registryDeps, handoffDeps) } };
    },

    "chat:dm": async (rawPayload: unknown): Promise<CommandResult<"chat:dm">> => {
      const payload = rawPayload as Commands["chat:dm"]["payload"];
      const { from, to, body, sessionId } = payload;
      if (!isValidChatName(from)) return { ok: false, error: `invalid handle "${from}"` };
      if (!isValidChatName(to)) return { ok: false, error: `invalid handle "${to}"` };
      if (!isValidBody(body)) return { ok: false, error: `body must be a non-empty string under ${MAX_BODY_BYTES} bytes` };
      const fromId = resolveHandle(from, db);
      const toId = resolveHandle(to, db);
      const refused = assertionError(() => assertSessionOwnsHandle(fromId, sessionId, db)) ?? unreachableSenderRefusal(fromId, { pane: payload.pane, sessionId }, db, registryDeps, handoffDeps);
      if (refused) return refused;
      const route = slackRoute(fromId, toId, sessionId, db);
      if (route.refused) return route.refused;
      const humanHandle = getSetting<string>("chat.humanHandle").value;
      if (!isValidChatName(humanHandle)) {
        return { ok: false, error: `chat: chat.humanHandle setting is empty or invalid ("${humanHandle}")` };
      }
      const { conversation } = route;
      let room: string;
      try {
        room = conversation?.room ?? dmRoomFor(fromId, toId, humanHandle, db).room;
      } catch (dmErr) {
        return { ok: false, error: dmErr instanceof Error ? dmErr.message : String(dmErr) };
      }
      const sent = conversation ? await deliverSlackReply(slackClient, conversation, body, slackSleep, log, (opts.slackPersona ?? slackPersona)(), db) : undefined;
      if (sent && !sent.ok) return sent;
      // Recipient travels in `mentions`, not the body, so the transcript
      // shows the text as typed and the desk still notifies when `to` is
      // the human.
      let posted: ReturnType<typeof postAndNotify>;
      let writeError: unknown;
      // A Slack post can't be taken back, so a failure from here on would have the pane send it twice.
      try {
        posted = postAndNotify(db, emitEvent, { room, handle: fromId, body: sent?.stored ?? body, mentions: [toId] }, inboxDeps, herdr, deliveryChains, log, retryDelayMs);
        if (posted && conversation) {
          markDelivered(room, toId, posted.id, db);
          // The pane answers every check-in, so its reply can't count as activity, or a teammate who left is asked forever.
          if (conversation.checkedInAt === null) touchConversation(conversation.id, Date.now(), db);
        }
      } catch (err) {
        if (!conversation) throw err;
        writeError = err;
      }
      if (conversation && (!posted || writeError)) {
        log.warn({ err: writeError, conversation: conversation.id, recorded: posted !== undefined }, "chat: Slack took the reply but the chat records could not be finished");
      }
      if (!posted) {
        if (!conversation) return { ok: false, error: "chat: dm failed (retry budget exhausted)" };
        return { ok: true, data: { room, id: 0, recipients: [toId], recipientNames: namesOf([toId]), note: SLACK_NOT_RECORDED, ...(sent?.redacted ? { redacted: true as const } : {}) } };
      }
      const data = { room, id: posted.id, recipients: posted.recipients, recipientNames: namesOf(posted.recipients) };
      return { ok: true, data: sent?.redacted ? { ...data, redacted: true } : data };
    },

    "chat:invite": async (rawPayload: unknown): Promise<CommandResult<"chat:invite">> => {
      const payload = rawPayload as Commands["chat:invite"]["payload"];
      const { paneId, room, note, from, callerPane } = payload;
      if (!isValidChatName(room)) return { ok: false, error: `invalid room "${room}"` };
      if (!isValidChatName(from)) return { ok: false, error: `invalid handle "${from}"` };
      const resolved = resolvePaneRef(paneId);
      const res = await injectIntoPane({ paneId: resolved.paneId, text: inviteText(room, identityName(from, db), note), callerPane, herdr, sockPath: resolved.sockPath });
      if (!res.ok) return res;
      // Round-trip: echo the ref the caller addressed, not the bare id.
      return { ok: true, data: { ...res.data, paneId } };
    },

    "chat:archive": async (rawPayload: unknown): Promise<CommandResult<"chat:archive">> => {
      const payload = rawPayload as Commands["chat:archive"]["payload"];
      const { room, handle, archived } = payload;
      if (!isValidChatName(handle)) return { ok: false, error: `invalid handle "${handle}"` };
      if (!isValidChatName(room)) return { ok: false, error: `invalid room "${room}"` };
      if (typeof archived !== "boolean") return { ok: false, error: "archived must be true or false" };
      try {
        return { ok: true, data: archiveRoom(room, archived, db) };
      } catch (err) {
        return failureFrom(err);
      }
    },

    "chat:dm-open": async (rawPayload: unknown): Promise<CommandResult<"chat:dm-open">> => {
      const payload = rawPayload as Commands["chat:dm-open"]["payload"];
      const { from, to, sessionId } = payload;
      if (!isValidChatName(from)) return { ok: false, error: `invalid handle "${from}"` };
      if (!isValidChatName(to)) return { ok: false, error: `invalid handle "${to}"` };
      const fromId = resolveHandle(from, db);
      const toId = resolveHandle(to, db);
      const assertion = assertionError(() => assertSessionOwnsHandle(fromId, sessionId, db));
      if (assertion) return assertion;
      const route = slackRoute(fromId, toId, sessionId, db);
      if (route.refused) return route.refused;
      if (route.conversation) return { ok: true, data: { room: route.conversation.room, created: false } };
      const humanHandle = getSetting<string>("chat.humanHandle").value;
      if (!isValidChatName(humanHandle)) {
        return { ok: false, error: `chat: chat.humanHandle setting is empty or invalid ("${humanHandle}")` };
      }
      try {
        return { ok: true, data: dmRoomFor(fromId, toId, humanHandle, db) };
      } catch (dmErr) {
        return { ok: false, error: dmErr instanceof Error ? dmErr.message : String(dmErr) };
      }
    },
  };
}
