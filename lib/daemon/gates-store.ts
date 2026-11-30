/**
 * Gates store — the daemon's registry for human-decision gates: a subject
 * (`<prefix>:<id>`, opaque to the daemon) pauses on a question set until a
 * human answers, parks it, or it's closed out from under them. One SQLite
 * file (~/.mattstack/rt/gates.db, WAL), mirroring events-bus.ts's open idiom
 * (mkdirSync + the corruption quarantine guard from ../state/db.ts).
 */

import { Database } from "bun:sqlite";
import { mkdirSync, renameSync } from "fs";
import { dirname } from "path";
import type { Logger } from "pino";
import { isCorruptionError } from "../state/db.ts";
import {
  GATE_BY_PANE,
  type GateStatus,
  type GateQuestion,
  type GateAnswer,
  type GateRow,
  type GateOrigin,
  type GateSubscription,
  type ExecutorState,
} from "../../packages/rt-client/src/commands.ts";
import { normalizeGateQuestions } from "../../packages/rt-client/src/gate-options.ts";
import { assertNotRealDataInTest } from "../../packages/rt-client/src/test-isolation.ts";

export type { GateStatus, GateQuestion, GateAnswer, GateRow, GateOrigin, GateSubscription, ExecutorState };
export { GATE_BY_PANE };

export type WaitResult =
  | { status: "answered" | "closed"; row: GateRow }
  | { status: "timeout" }
  | { status: "not-found" };

export interface OpenResult { row: GateRow; supersededId: string | null }

/** `released` reports whether THIS call transitioned the row to released
    (pane-answer reconciliation), not the row's resulting released value --
    a caller emitting `gate/released` needs to know it happened here, not
    that it happened at all (an already-released row must not re-emit). */
export type AnswerResult =
  | { ok: true; row: GateRow; released: boolean }
  | { ok: false; reason: "not-found"; row: null; released: false }
  | { ok: false; reason: "closed" | "already-answered"; row: GateRow; released: boolean };

export interface GatesStore {
  open(input: {
    /** Minted by the caller only when the question text has to name it; the store mints one otherwise. */
    id?: string;
    subject: string;
    kind: string;
    questions: GateQuestion[];
    meta?: Record<string, unknown>;
    agent?: string;
    pane?: string;
    nudge?: { session: string };
    context?: string;
    origin?: GateOrigin;
    owner?: string;
  }): OpenResult;
  get(id: string): GateRow | null;
  list(filter: { open?: boolean; subject?: string; subjectPrefix?: string; status?: GateStatus[]; kind?: string; run?: string; linked?: boolean; limit?: number; cursor?: number }): { gates: GateRow[]; cursor: number };
  /** `opts.session` is the writer's own session id, recorded on the answer
      so gate-push can skip notifying the surface that wrote it. */
  answer(id: string, answers: GateAnswer["answers"], by: string, opts?: { overridden?: boolean; session?: string }): AnswerResult;
  park(id: string): { ok: true } | { ok: false; reason: "not-found" | "not-open"; row: GateRow | null };
  close(id: string, reason: "abandoned" | "superseded" | "pruned" | "resolved"): { ok: true } | { ok: false; reason: "not-found" | "already-answered" | "already-closed" };
  /** The one exception to close()'s open/parked-only CAS: an attention-gate
      "dismiss" answer needs its row to end status "closed" too, even though
      answering already moved it to "answered" (see gates-store.test.ts's
      "closing an answered gate is a no-op rejection" -- that invariant
      stays intact for every other gate kind/path, which all go through
      close(), never this). */
  closeAnswered(id: string, reason: "abandoned" | "resolved"):{ ok: true } | { ok: false; reason: "not-found" | "not-answered" };
  markDelivery(id: string, outcome: "delivered" | "dead-pane" | "confirmed" | "stuck"): void;
  /** CAS on IS NULL, so an already-consumed row keeps its first stamp.
      Returns whether the row exists, not whether this call stamped it. */
  markConsumed(id: string, at?: number): boolean;
  /** `null` clears the stamp (row goes back to no `execution` field on read). */
  markExecution(id: string, execution: "unassigned" | null): void;
  /** `null` clears the stamp (row goes back to no `executor` field on read). */
  markExecutor(id: string, executor: ExecutorState | null): void;
  wait(id: string, opts: { waitMs?: number; signal?: AbortSignal }): Promise<WaitResult>;
  /** Idempotent on (scope, subjectPrefix, ownerRef, session): a live match
      returns the existing row rather than minting a duplicate. */
  subscribe(input: { subjectPrefix: string; session: string; scope?: "prefix" | "owner"; ownerRef?: string }): GateSubscription;
  unsubscribe(id: string): boolean;
  subscriptions(filter?: { live?: boolean; session?: string }): GateSubscription[];
  markSubscriptionDelivery(id: string, outcome: "delivered" | "failed"): void;
  markSubscriptionDead(id: string): void;
  /** Stamps escalatedAt once (CAS on IS NULL); a second call on an already-escalated row is a no-op. */
  markEscalated(id: string): void;
  /** Adds a paragraph to the context of a gate that is still open or parked, and merges `meta` into its meta when given. */
  appendContext(id: string, text: string, meta?: Record<string, unknown>): void;
  /** Nudge-bearing, unreleased rows whose last push was dead-pane, in either
      terminal state: an answered gate's answer and a closed gate's ending are
      the same unwoken pane. */
  deadPanePushes(): GateRow[];
  /** Rows the re-delivery sweep should chase: answered, nudged, never
      consumed, unreleased, delivered/confirmed/stuck (dead-pane stays with
      the existing retry pass), on any subject, and answered within the last
      hour (older rows are presumed abandoned rather than chased across every
      daemon restart). Self-answered rows are excluded even though the
      backfill and answer-time stamp already cover them -- belt and braces.
      `now` defaults to Date.now() and exists so a test can drive the age
      bound. */
  unconsumedAnsweredPushes(now?: number): GateRow[];
  /** Deletes closed/answered rows past the retention window, floor respected.
      Returns the number of rows removed. */
  sweep(): number;
  /** Deletes dead subscription rows whose last delivery attempt is older
      than `olderThanMs`; a dead row that was never delivered is pruned
      immediately, regardless of `olderThanMs`. Returns rows removed. */
  pruneDeadSubscriptions(olderThanMs: number, now?: number): number;
  /** Ends every pending wait with a timeout; the store stays usable. */
  settleWaiters(): void;
  close_(): void;
  /** Test-only debug accessor for the underlying handle (e.g. pragma checks). Not for feature code. */
  __db?: Database;
}

interface GateColumns {
  id: string;
  subject: string;
  kind: string;
  questions: string;
  meta: string | null;
  status: GateStatus;
  answer: string | null;
  openedAt: number;
  parkedAt: number | null;
  closedAt: number | null;
  closedReason: "abandoned" | "superseded" | "pruned" | "resolved" | null;
  supersededBy: string | null;
  agent: string | null;
  pane: string | null;
  nudge: string | null;
  delivery: string | null;
  released: number;
  context: string | null;
  origin: string | null;
  owner: string | null;
  escalatedAt: number | null;
  execution: string | null;
  executor: string | null;
  consumedAt: number | null;
}

interface SubscriptionColumns {
  id: string;
  subjectPrefix: string;
  session: string;
  createdAt: number;
  lastDelivery: string | null;
  dead: number;
  scope: "prefix" | "owner";
  ownerRef: string | null;
}

function rowToSubscription(row: SubscriptionColumns): GateSubscription {
  return {
    id: row.id,
    subjectPrefix: row.subjectPrefix,
    session: row.session,
    createdAt: row.createdAt,
    lastDelivery: row.lastDelivery == null ? null : JSON.parse(row.lastDelivery),
    dead: row.dead === 1,
    scope: row.scope,
    ownerRef: row.ownerRef,
  };
}

function rowToGate(row: GateColumns): GateRow {
  return {
    id: row.id,
    subject: row.subject,
    kind: row.kind,
    questions: JSON.parse(row.questions),
    meta: row.meta == null ? null : JSON.parse(row.meta),
    status: row.status,
    answer: row.answer == null ? null : JSON.parse(row.answer),
    openedAt: row.openedAt,
    parkedAt: row.parkedAt,
    closedAt: row.closedAt,
    closedReason: row.closedReason,
    supersededBy: row.supersededBy ?? null,
    agent: row.agent,
    pane: row.pane,
    nudge: row.nudge == null ? null : JSON.parse(row.nudge),
    delivery: row.delivery == null ? null : JSON.parse(row.delivery),
    released: row.released === 1,
    context: row.context ?? null,
    origin: row.origin == null ? null : JSON.parse(row.origin),
    owner: row.owner ?? null,
    escalatedAt: row.escalatedAt ?? null,
    consumedAt: row.consumedAt ?? null,
    ...(row.execution === "unassigned" ? { execution: row.execution } : {}),
    ...(row.executor != null ? { executor: row.executor as ExecutorState } : {}),
  };
}

/** Session precedence: an explicit answer.session decides on its own, so a
    foreign surface that also stamps `by: "pane"` can never suppress the
    nudged pane's own reconciliation. The `by === "pane"` fallback stands
    only for a writer that supplied no session (the board status-bin case). */
export function answeredBySession(row: Pick<GateRow, "answer">, session: string | undefined): boolean {
  const answer = row.answer;
  if (!answer || !session) return false;
  return answer.session === session;
}

export function answeredByNudgedPane(row: Pick<GateRow, "answer" | "nudge">): boolean {
  if (!row.answer) return false;
  if (!row.answer.session) return row.answer.by === GATE_BY_PANE;
  return answeredBySession(row, row.nudge?.session);
}

/** answeredByNudgedPane's mirror for an answer ATTEMPT that was never
    recorded: a CAS loser is judged on what it sent, since the row carries the
    winner's answer, not its own. Same precedence -- a session decides when
    there is one, and `by` is only the fallback for callers that send none. */
function attemptByNudgedPane(by: string, session: string | undefined, nudgeSession: string): boolean {
  if (!session) return by === GATE_BY_PANE;
  return session === nudgeSession;
}

/** Same reasoning as events-bus.ts's quarantineEventsDb: a corrupt gates.db
    is recreated empty rather than repaired. Renames the main file plus its
    WAL sidecars (best-effort, since they're meaningless without it). */
function quarantineGatesDb(path: string, log: Logger): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantinedPath = `${path}.corrupt-${stamp}`;
  log.warn(
    { path, quarantinedPath },
    "gates db could not be opened (corrupt), quarantining and recreating empty",
  );
  renameSync(path, quarantinedPath);
  for (const sidecar of [`${path}-wal`, `${path}-shm`]) {
    try {
      renameSync(sidecar, `${sidecar}.corrupt-${stamp}`);
    } catch {
      // sidecar absent, fine: WAL mode doesn't always leave one
    }
  }
}

/** Non-empty, with a non-empty remainder after the first ":": the daemon never
    interprets a subject beyond that split. */
function assertValidSubject(subject: string): void {
  const colonAt = subject.indexOf(":");
  if (!subject || colonAt === -1 || colonAt === subject.length - 1) {
    throw new Error(`invalid gate subject (must be "<prefix>:<id>" with a non-empty id): ${JSON.stringify(subject)}`);
  }
}

const DEAD_SUBSCRIPTION_RETENTION_MS = 24 * 60 * 60 * 1000;
// A restart resets the in-memory give-up counters in gate-push.ts, so this
// age bound is the only thing stopping a week-old answered row from re-arming
// five more re-deliveries on every restart. It bounds a row whose pane never
// reads its answer through any stamping verb, too.
const UNCONSUMED_ANSWERED_HORIZON_MS = 60 * 60 * 1000;

export function createGatesStore(opts: {
  dbPath: string;
  log: Logger;
  retentionFloor?: number;
  retentionMs?: number;
  /** When set, a terminal `run:<id>` gate is kept for as long as this says the run exists. */
  runExists?: (runId: string) => boolean;
}): GatesStore {
  assertNotRealDataInTest(opts.dbPath);
  const log = opts.log.child({ module: "gates" });
  // Same defaults as events-bus.ts's retention family: a week, with a row
  // floor so a quiet week never drops below it.
  const retentionFloor = opts.retentionFloor ?? 50_000;
  const retentionMs = opts.retentionMs ?? 7 * 24 * 60 * 60 * 1000;
  mkdirSync(dirname(opts.dbPath), { recursive: true });

  let db: Database;
  try {
    db = new Database(opts.dbPath, { create: true });
    db.exec("PRAGMA busy_timeout = 250;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.query("PRAGMA user_version").get();
  } catch (err) {
    if (!isCorruptionError(err)) throw err;
    quarantineGatesDb(opts.dbPath, log);
    db = new Database(opts.dbPath, { create: true });
    db.exec("PRAGMA busy_timeout = 250;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS gates (
      id            TEXT PRIMARY KEY,
      subject       TEXT NOT NULL,
      kind          TEXT NOT NULL,
      questions     TEXT NOT NULL,
      meta          TEXT,
      status        TEXT NOT NULL,
      answer        TEXT,
      openedAt      INTEGER NOT NULL,
      parkedAt      INTEGER,
      closedAt      INTEGER,
      closedReason  TEXT,
      supersededBy  TEXT,
      agent         TEXT,
      pane          TEXT,
      nudge         TEXT,
      delivery      TEXT,
      released      INTEGER NOT NULL DEFAULT 0,
      context       TEXT,
      origin        TEXT,
      owner         TEXT,
      escalatedAt   INTEGER,
      execution     TEXT,
      executor      TEXT,
      consumedAt    INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_gates_subject_kind_status ON gates(subject, kind, status);

    CREATE TABLE IF NOT EXISTS gate_subscriptions (
      id            TEXT PRIMARY KEY,
      subjectPrefix TEXT NOT NULL,
      session       TEXT NOT NULL,
      createdAt     INTEGER NOT NULL,
      lastDelivery  TEXT,
      dead          INTEGER NOT NULL DEFAULT 0,
      scope         TEXT NOT NULL DEFAULT 'prefix',
      ownerRef      TEXT
    );
  `);

  // Idempotent migration for a gates.db predating the newer columns:
  // CREATE TABLE IF NOT EXISTS above never adds columns to an existing table.
  const gateCols = new Set(
    (db.query("PRAGMA table_info(gates)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  for (const col of ["context", "origin", "owner", "supersededBy", "execution", "executor"]) {
    if (!gateCols.has(col)) db.exec(`ALTER TABLE gates ADD COLUMN ${col} TEXT;`);
  }
  if (!gateCols.has("escalatedAt")) db.exec("ALTER TABLE gates ADD COLUMN escalatedAt INTEGER;");
  if (!gateCols.has("consumedAt")) {
    // One transaction: if the ALTER commits without the backfill (a crash
    // between the two exec calls), the column-probe above never re-enters
    // this branch on the next open, so the backfill would be skipped forever.
    const addConsumedAtTxn = db.transaction(() => {
      db.exec("ALTER TABLE gates ADD COLUMN consumedAt INTEGER;");
      // Backfill: without this, every pre-existing answered row (self-answered
      // included) reads as unconsumed at the first restart on this schema,
      // making the re-push sweep chase dead sessions that already reconciled.
      db.exec(
        "UPDATE gates SET consumedAt = COALESCE(json_extract(answer,'$.answeredAt'), closedAt, openedAt) WHERE status = 'answered' AND consumedAt IS NULL;",
      );
    });
    addConsumedAtTxn();
  }
  // A reconciler before 2026-10-06 marked a delivery stuck when the pane
  // closed after reading the answer. Those rows read "answer not delivered"
  // on the board for as long as their MR's lane is live.
  // The CASE keeps json_extract off a malformed delivery text, which would
  // otherwise raise and stop the store opening.
  db.exec(
    "UPDATE gates SET delivery = json_set(delivery, '$.outcome', 'confirmed') WHERE consumedAt IS NOT NULL AND (CASE WHEN json_valid(delivery) THEN json_extract(delivery, '$.outcome') END) = 'stuck';",
  );

  const subCols = new Set(
    (db.query("PRAGMA table_info(gate_subscriptions)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!subCols.has("scope")) {
    db.exec("ALTER TABLE gate_subscriptions ADD COLUMN scope TEXT;");
    db.exec("UPDATE gate_subscriptions SET scope = 'prefix' WHERE scope IS NULL;");
  }
  if (!subCols.has("ownerRef")) db.exec("ALTER TABLE gate_subscriptions ADD COLUMN ownerRef TEXT;");

  const performPruneDeadSubscriptions = (olderThanMs: number, now = Date.now()): number => {
    const { changes } = pruneDeadSubStmt.run(now - olderThanMs);
    return changes;
  };

  const getStmt = db.prepare("SELECT * FROM gates WHERE id = ?");
  const insertStmt = db.prepare(`
    INSERT INTO gates (
      id, subject, kind, questions, meta, status, answer,
      openedAt, parkedAt, closedAt, closedReason, agent, pane, nudge, delivery, released,
      context, origin, owner, escalatedAt
    ) VALUES (?, ?, ?, ?, ?, 'open', NULL, ?, NULL, NULL, NULL, ?, ?, ?, NULL, 0, ?, ?, ?, NULL)
  `);
  // supersededBy is the new gate's own id, already minted before this runs
  // (open() generates it up front) -- no follow-up query needed to answer
  // "closed by what" for the rejection gate:answer returns on this row.
  // A parked gate is superseded too: a session resumed off its park (a
  // question about a review finding) re-raises the gate, and the parked row
  // must not stay behind as a second live gate.
  const supersedeStmt = db.prepare(
    "UPDATE gates SET status = 'closed', closedReason = 'superseded', closedAt = ?, supersededBy = ? WHERE subject = ? AND kind = ? AND status IN ('open', 'parked')",
  );
  const findOpenSameKindStmt = db.prepare(
    "SELECT id FROM gates WHERE subject = ? AND kind = ? AND status IN ('open', 'parked')",
  );
  // CAS guards: each is a single UPDATE gated on current status; a `changes`
  // count of 0 means the row didn't qualify, and the caller re-reads to classify why.
  const answerStmt = db.prepare(
    "UPDATE gates SET status = 'answered', answer = ? WHERE id = ? AND status IN ('open', 'parked')",
  );
  const parkStmt = db.prepare(
    "UPDATE gates SET status = 'parked', parkedAt = ? WHERE id = ? AND status = 'open'",
  );
  const closeStmt = db.prepare(
    "UPDATE gates SET status = 'closed', closedReason = ?, closedAt = ? WHERE id = ? AND status IN ('open', 'parked')",
  );
  // closeAnswered's own CAS, deliberately separate from closeStmt above:
  // widening closeStmt itself to accept 'answered' would make gate:close
  // succeed on any already-answered gate, breaking the terminal-state
  // distinction gates-store.test.ts pins down.
  const closeAnsweredStmt = db.prepare(
    "UPDATE gates SET status = 'closed', closedReason = ?, closedAt = ? WHERE id = ? AND status = 'answered'",
  );
  const releaseStmt = db.prepare("UPDATE gates SET released = 1 WHERE id = ?");
  const markDeliveryStmt = db.prepare("UPDATE gates SET delivery = ? WHERE id = ?");
  const markConsumedStmt = db.prepare("UPDATE gates SET consumedAt = ? WHERE id = ? AND consumedAt IS NULL");
  const markExecutionStmt = db.prepare("UPDATE gates SET execution = ? WHERE id = ?");
  const markExecutorStmt = db.prepare("UPDATE gates SET executor = ? WHERE id = ?");
  const appendContextStmt = db.prepare(
    "UPDATE gates SET context = CASE WHEN context IS NULL OR context = '' THEN ? ELSE context || char(10) || char(10) || ? END WHERE id = ? AND status IN ('open', 'parked')",
  );
  const appendContextMetaStmt = db.prepare(
    "UPDATE gates SET context = CASE WHEN context IS NULL OR context = '' THEN ? ELSE context || char(10) || char(10) || ? END, meta = json_patch(COALESCE(meta, '{}'), ?) WHERE id = ? AND status IN ('open', 'parked')",
  );
  const markEscalatedStmt = db.prepare("UPDATE gates SET escalatedAt = ? WHERE id = ? AND escalatedAt IS NULL");
  const maxRowidStmt = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS maxId FROM gates");
  // Row floor scoped to terminal rows only: open/parked rows are never swept
  // regardless, so they shouldn't consume floor headroom meant for terminal ones.
  const sweepStmt = db.prepare(`
    DELETE FROM gates
    WHERE status IN ('closed', 'answered')
      AND (? = 0 OR subject NOT LIKE 'run:%')
      AND COALESCE(closedAt, json_extract(answer, '$.answeredAt'), openedAt) < ?
      AND id NOT IN (
        SELECT id FROM gates
        WHERE status IN ('closed', 'answered')
        ORDER BY COALESCE(closedAt, json_extract(answer, '$.answeredAt'), openedAt) DESC
        LIMIT ?
      )
  `);
  const oldRunSubjectsStmt = db.prepare(`
    SELECT DISTINCT subject FROM gates
    WHERE status IN ('closed', 'answered') AND subject LIKE 'run:%'
      AND COALESCE(closedAt, json_extract(answer, '$.answeredAt'), openedAt) < ?
  `);
  const deleteTerminalBySubjectStmt = db.prepare(`
    DELETE FROM gates
    WHERE subject = ? AND status IN ('closed', 'answered')
      AND COALESCE(closedAt, json_extract(answer, '$.answeredAt'), openedAt) < ?
      AND id NOT IN (
        SELECT id FROM gates
        WHERE status IN ('closed', 'answered')
        ORDER BY COALESCE(closedAt, json_extract(answer, '$.answeredAt'), openedAt) DESC
        LIMIT ?
      )
  `);

  const getSubStmt = db.prepare("SELECT * FROM gate_subscriptions WHERE id = ?");
  // ownerRef = ? never matches a NULL-bound column in SQLite, which would
  // break idempotence for prefix rows (ownerRef always NULL there): IS binds
  // NULL-safely for both the prefix and owner scopes.
  const findLiveSubStmt = db.prepare(
    "SELECT * FROM gate_subscriptions WHERE scope = ? AND subjectPrefix = ? AND ownerRef IS ? AND session = ? AND dead = 0 LIMIT 1",
  );
  const insertSubStmt = db.prepare(
    "INSERT INTO gate_subscriptions (id, subjectPrefix, session, createdAt, lastDelivery, dead, scope, ownerRef) VALUES (?, ?, ?, ?, NULL, 0, ?, ?)",
  );
  const deleteSubStmt = db.prepare("DELETE FROM gate_subscriptions WHERE id = ?");
  const subDeliveryStmt = db.prepare("UPDATE gate_subscriptions SET lastDelivery = ? WHERE id = ?");
  const subDeadStmt = db.prepare("UPDATE gate_subscriptions SET dead = 1 WHERE id = ?");
  const pruneDeadSubStmt = db.prepare(
    "DELETE FROM gate_subscriptions WHERE dead = 1 AND (lastDelivery IS NULL OR json_extract(lastDelivery, '$.at') <= ?)",
  );
  // Closed rows belong here as much as answered ones: a form-blocked pane
  // whose gate was superseded or abandoned gets the same doorbell-then-Escape
  // wake (gate-push's onClosed), and this pass is the only thing that retries
  // it. `delivery IS NOT NULL` keeps rows that never had a push attempted out.
  // An answered row with `consumedAt` already stamped is excluded: the
  // nudged pane already read the answer, so a retry would inject a stray
  // doorbell/Escape into whatever the pane moved on to. Closed rows carry
  // no such signal, so they stay eligible regardless.
  const deadPaneStmt = db.prepare(
    "SELECT * FROM gates WHERE nudge IS NOT NULL AND released = 0 AND delivery IS NOT NULL AND (status = 'closed' OR (status = 'answered' AND consumedAt IS NULL)) ORDER BY openedAt",
  );
  // Subject-blind on purpose: every nudge-bearing subject family has a read
  // that stamps consumedAt (herd:answer for herd workers, gate:wait for the
  // run:/mr:/agent: panes gate:ask nudges), so scoping this query by prefix
  // would only re-open the interrupt-loss class for the families left out.
  // `nudge IS NOT NULL` is the real bound: a gate with no nudge has no pane
  // to re-push and never enters this set.
  const unconsumedAnsweredStmt = db.prepare(
    "SELECT * FROM gates WHERE status = 'answered' AND nudge IS NOT NULL AND consumedAt IS NULL AND released = 0 AND COALESCE(json_extract(answer,'$.answeredAt'), closedAt, openedAt) >= ? ORDER BY openedAt",
  );

  const get = (id: string): GateRow | null => {
    const row = getStmt.get(id) as GateColumns | null;
    return row ? rowToGate(row) : null;
  };

  const openTxn = db.transaction((input: {
    id: string;
    subject: string;
    kind: string;
    questions: string;
    meta: string | null;
    openedAt: number;
    agent: string | null;
    pane: string | null;
    nudge: string | null;
    context: string | null;
    origin: string | null;
    owner: string | null;
  }): string | null => {
    const existing = findOpenSameKindStmt.get(input.subject, input.kind) as { id: string } | undefined;
    if (existing) supersedeStmt.run(input.openedAt, input.id, input.subject, input.kind);
    insertStmt.run(
      input.id,
      input.subject,
      input.kind,
      input.questions,
      input.meta,
      input.openedAt,
      input.agent,
      input.pane,
      input.nudge,
      input.context,
      input.origin,
      input.owner,
    );
    return existing?.id ?? null;
  });

  // Winner-path answer + release must commit together: a reader between two
  // separate auto-commits could observe status='answered' with released=0.
  const answerWinTxn = db.transaction((answerJson: string, id: string, by: string): { changed: boolean; released: boolean } => {
    const result = answerStmt.run(answerJson, id);
    if (result.changes === 0) return { changed: false, released: false };
    const row = getStmt.get(id) as GateColumns; // pane is immutable after insert
    let released = false;
    if (by === GATE_BY_PANE && row.pane) { releaseStmt.run(id); released = true; }
    // Self-answer by the nudged pane has already reconciled: stamp consumedAt
    // here rather than waiting on a push the pane will never need. Gated on
    // row.nudge because answeredByNudgedPane's by===GATE_BY_PANE fallback
    // (answer.session absent) says nothing about whether this gate was ever
    // nudged at all -- consumption is only a concept for nudge-bearing gates.
    if (row.nudge && answeredByNudgedPane(rowToGate(row))) markConsumedStmt.run(Date.now(), id);
    return { changed: true, released };
  });

  // In-memory waiter registry, mirroring events-bus.ts's idiom: one Set per
  // gate id so answer/close/supersede can wake exactly the waiters watching
  // that gate. Waiters never survive a status read taken before registration
  // (wait() is registry-status-first: registration only happens for
  // open/parked rows), so wake-up is the only path that settles a waiter.
  const MAX_WAIT_MS = 240_000; // under the 255s socket idle timeout, same cap as events-bus
  interface Waiter {
    resolve: (r: WaitResult) => void;
    timer: ReturnType<typeof setTimeout>;
    onAbort?: () => void;
    signal?: AbortSignal;
  }
  const waiters = new Map<string, Set<Waiter>>();

  const settle = (gateId: string, w: Waiter, result: WaitResult): void => {
    const set = waiters.get(gateId);
    if (!set || !set.has(w)) return;
    set.delete(w);
    if (set.size === 0) waiters.delete(gateId);
    clearTimeout(w.timer);
    if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
    w.resolve(result);
  };

  // Called after the transaction that produced this status has committed:
  // answer/close call it directly, and open calls it for the id it superseded.
  const wake = (gateId: string, status: "answered" | "closed"): void => {
    const set = waiters.get(gateId);
    if (!set || set.size === 0) return;
    const row = get(gateId);
    if (!row) return;
    for (const w of [...set]) settle(gateId, w, { status, row });
  };

  // Ending a wait without an answer is not an answer, so it reads as a timeout.
  const settleWaiters = (): void => {
    for (const [gateId, set] of [...waiters]) {
      for (const w of [...set]) settle(gateId, w, { status: "timeout" });
    }
  };

  return {
    open(input) {
      assertValidSubject(input.subject);
      const id = input.id ?? crypto.randomUUID();
      const openedAt = Date.now();
      // Both openers (the gate:open handler and the reconciler's direct
      // attention-gate opens) call this store method directly, and the
      // reconciler's attention gates never go through the gate:open handler
      // at all -- normalizing at the handler level instead would leave every
      // attention row in the pre-normalized string shape.
      const questions = normalizeGateQuestions(input.questions);
      const supersededId = openTxn({
        id,
        subject: input.subject,
        kind: input.kind,
        questions: JSON.stringify(questions),
        meta: input.meta ? JSON.stringify(input.meta) : null,
        openedAt,
        agent: input.agent ?? null,
        pane: input.pane ?? null,
        nudge: input.nudge ? JSON.stringify(input.nudge) : null,
        context: input.context ?? null,
        origin: input.origin ? JSON.stringify(input.origin) : null,
        owner: input.owner ?? null,
      });
      log.debug({ id, subject: input.subject, kind: input.kind, supersededId }, "gate opened");
      // The supersede path must not bypass wake-up: a waiter on the
      // superseded gate is watching for exactly this closed transition.
      if (supersededId) wake(supersededId, "closed");
      return { row: get(id)!, supersededId };
    },

    get,

    list(filter) {
      // Paged in rowid order (== insertion == openedAt order, since rows are
      // never reordered): mirrors events-bus.ts's list, cursor pointing at
      // the last DELIVERED row on a truncated page, or the table's rowid
      // head otherwise, so an omitted limit still resumes correctly if a
      // caller starts paging later.
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (filter.cursor != null) { clauses.push("rowid > ?"); params.push(filter.cursor); }
      if (filter.open) { clauses.push("status = 'open'"); }
      if (filter.subjectPrefix) { clauses.push("subject LIKE ? ESCAPE '\\'"); params.push(`${filter.subjectPrefix.replace(/[%_\\]/g, "\\$&")}%`); }
      if (filter.subject) { clauses.push("subject = ?"); params.push(filter.subject); }
      if (filter.run) {
        clauses.push("(subject = ? OR json_extract(origin, '$.runId') = ?)");
        params.push(`run:${filter.run}`, filter.run);
      }
      if (filter.linked) {
        clauses.push("(subject LIKE 'run:%' OR json_extract(origin, '$.runId') IS NOT NULL)");
      }
      if (filter.status?.length) {
        clauses.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
        params.push(...filter.status);
      }
      if (filter.kind) { clauses.push("kind = ?"); params.push(filter.kind); }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const safeLimit = filter.limit == null ? undefined : Math.max(1, Math.floor(filter.limit));
      const limitClause = safeLimit != null ? "LIMIT ?" : "";
      const queryParams = safeLimit != null ? [...params, safeLimit] : params;
      const rows = db.query(`SELECT *, rowid AS rowid FROM gates ${where} ORDER BY rowid ${limitClause}`)
        .all(...queryParams) as (GateColumns & { rowid: number })[];
      const gates = rows.map(rowToGate);
      const cursor = rows.length && safeLimit != null && rows.length === safeLimit
        ? rows[rows.length - 1]!.rowid
        : (maxRowidStmt.get() as { maxId: number }).maxId;
      return { gates, cursor };
    },

    answer(id, answers, by, opts) {
      const answer: GateAnswer = {
        answers, by, answeredAt: Date.now(),
        ...(opts?.overridden ? { overridden: true } : {}),
        ...(opts?.session ? { session: opts.session } : {}),
      };
      // Winner: a pane that decided has provably reconciled (release commits with the answer).
      const { changed, released: winReleased } = answerWinTxn(JSON.stringify(answer), id, by);
      if (changed) { wake(id, "answered"); return { ok: true, row: get(id)!, released: winReleased }; }
      let row = get(id);
      if (!row) return { ok: false, reason: "not-found", row: null, released: false };
      // Loser: a pane that only read the winning answer has also reconciled.
      // Only a NEW release (row wasn't already released) is reported, so a
      // caller emitting `gate/released` on it doesn't re-fire on every
      // subsequent redundant answer attempt from the same reconciled pane.
      let released = false;
      if (by === GATE_BY_PANE && row.pane && !row.released) {
        releaseStmt.run(id);
        row = get(id)!;
        released = true;
      }
      // The same reconciliation, recorded for the gates `released` cannot
      // speak for: release needs a `pane` column, consumption needs only a
      // nudge, so a pane-less gate's losing pane read was invisible to the
      // re-delivery sweep and to herd status while it chased an answer that
      // had already landed.
      if (row.nudge && attemptByNudgedPane(by, opts?.session, row.nudge.session)) {
        markConsumedStmt.run(Date.now(), id);
        row = get(id)!;
      }
      if (row.status === "closed") return { ok: false, reason: "closed", row, released };
      return { ok: false, reason: "already-answered", row, released };
    },

    park(id) {
      const result = parkStmt.run(Date.now(), id);
      if (result.changes > 0) return { ok: true };
      const row = get(id);
      if (!row) return { ok: false, reason: "not-found", row: null };
      return { ok: false, reason: "not-open", row };
    },

    close(id, reason) {
      const result = closeStmt.run(reason, Date.now(), id);
      if (result.changes > 0) { wake(id, "closed"); return { ok: true }; }
      const row = get(id);
      if (!row) return { ok: false, reason: "not-found" };
      return { ok: false, reason: row.status === "closed" ? "already-closed" : "already-answered" };
    },

    closeAnswered(id, reason) {
      const result = closeAnsweredStmt.run(reason, Date.now(), id);
      if (result.changes > 0) { wake(id, "closed"); return { ok: true }; }
      const row = get(id);
      if (!row) return { ok: false, reason: "not-found" };
      return { ok: false, reason: "not-answered" };
    },

    markDelivery(id, outcome) {
      markDeliveryStmt.run(JSON.stringify({ outcome, at: Date.now() }), id);
    },

    markConsumed(id, at = Date.now()) {
      markConsumedStmt.run(at, id);
      return get(id) != null;
    },

    markExecution(id, execution) {
      markExecutionStmt.run(execution, id);
    },

    markExecutor(id, executor) {
      markExecutorStmt.run(executor, id);
    },

    wait(id, opts) {
      return new Promise<WaitResult>((resolve) => {
        // Registry-status-first: the read and the registration decision are
        // synchronous and adjacent, so there's no window for an answer/close
        // to land between "read the row" and "decide whether to register".
        const row = get(id);
        if (!row) { resolve({ status: "not-found" }); return; }
        if (row.status === "answered" || row.status === "closed") {
          resolve({ status: row.status, row });
          return;
        }
        const capMs = Math.min(Math.max(opts.waitMs ?? MAX_WAIT_MS, 0), MAX_WAIT_MS);
        const w: Waiter = {
          resolve,
          signal: opts.signal,
          timer: setTimeout(() => settle(id, w, { status: "timeout" }), capMs),
        };
        if (opts.signal) {
          w.onAbort = () => settle(id, w, { status: "timeout" });
          if (opts.signal.aborted) { clearTimeout(w.timer); resolve({ status: "timeout" }); return; }
          opts.signal.addEventListener("abort", w.onAbort, { once: true });
        }
        let set = waiters.get(id);
        if (!set) { set = new Set(); waiters.set(id, set); }
        set.add(w);
      });
    },

    subscribe(input) {
      // Idempotent on (scope, subjectPrefix, ownerRef, session): a blind
      // re-subscribe (e.g. a shepherd re-arming after a crash) must never
      // double the fan-out. A DEAD row does not block a fresh one -- only a
      // live match short-circuits. One shepherd session running two herds
      // subscribes with two distinct ownerRef values, so each holds its own row.
      const scope = input.scope ?? "prefix";
      const ownerRef = input.ownerRef ?? null;
      const existing = findLiveSubStmt.get(scope, input.subjectPrefix, ownerRef, input.session) as SubscriptionColumns | null;
      if (existing) return rowToSubscription(existing);
      const id = crypto.randomUUID();
      const createdAt = Date.now();
      insertSubStmt.run(id, input.subjectPrefix, input.session, createdAt, scope, ownerRef);
      return rowToSubscription(getSubStmt.get(id) as SubscriptionColumns);
    },

    unsubscribe(id) {
      return deleteSubStmt.run(id).changes > 0;
    },

    subscriptions(filter) {
      const clauses: string[] = [];
      const params: string[] = [];
      if (filter?.live) clauses.push("dead = 0");
      if (filter?.session) { clauses.push("session = ?"); params.push(filter.session); }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      // rowid tiebreak: two subscriptions minted in the same millisecond (a
      // shepherd's prefix + owner rows, subscribed back to back) would
      // otherwise sort in whatever order SQLite feels like, and callers that
      // dedupe "first match wins" by session (gate-push.ts's fanOut) need
      // that order to be insertion order, deterministically, every run.
      const rows = db.query(`SELECT * FROM gate_subscriptions ${where} ORDER BY createdAt, rowid`).all(...params) as SubscriptionColumns[];
      return rows.map(rowToSubscription);
    },

    markSubscriptionDelivery(id, outcome) {
      subDeliveryStmt.run(JSON.stringify({ outcome, at: Date.now() }), id);
    },

    markSubscriptionDead(id) {
      subDeadStmt.run(id);
    },

    appendContext(id, text, meta) {
      if (meta) appendContextMetaStmt.run(text, text, JSON.stringify(meta), id);
      else appendContextStmt.run(text, text, id);
    },

    markEscalated(id) {
      markEscalatedStmt.run(Date.now(), id);
    },

    pruneDeadSubscriptions(olderThanMs, now) {
      return performPruneDeadSubscriptions(olderThanMs, now);
    },

    deadPanePushes() {
      return (deadPaneStmt.all() as GateColumns[]).map(rowToGate).filter((r) => r.delivery?.outcome === "dead-pane");
    },

    unconsumedAnsweredPushes(now = Date.now()) {
      return (unconsumedAnsweredStmt.all(now - UNCONSUMED_ANSWERED_HORIZON_MS) as GateColumns[])
        .map(rowToGate)
        .filter((r) => r.delivery != null && ["delivered", "confirmed", "stuck"].includes(r.delivery.outcome))
        .filter((r) => !answeredByNudgedPane(r));
    },

    sweep() {
      const cutoff = Date.now() - retentionMs;
      const exempt = opts.runExists ? 1 : 0;
      let changes = sweepStmt.run(exempt, cutoff, retentionFloor).changes;
      if (opts.runExists) {
        for (const { subject } of oldRunSubjectsStmt.all(cutoff) as { subject: string }[]) {
          if (!opts.runExists(subject.slice("run:".length))) {
            changes += deleteTerminalBySubjectStmt.run(subject, cutoff, retentionFloor).changes;
          }
        }
      }
      if (changes > 0) log.debug({ deleted: changes }, "gates retention sweep");
      const deadSubDeleted = performPruneDeadSubscriptions(DEAD_SUBSCRIPTION_RETENTION_MS);
      if (deadSubDeleted > 0) log.info({ deleted: deadSubDeleted }, "pruned dead subscriptions");
      return changes;
    },

    settleWaiters,

    close_() {
      settleWaiters();
      db.close();
    },

    __db: db,
  };
}
