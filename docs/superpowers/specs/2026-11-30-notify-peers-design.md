# Notify teammates (notifyPeers ready action)

Linear: BOARD-79. Stacks on the ready-for-review work
(`2026-11-30-ready-for-review-design.md`, PR #1296).

## Intent

A team that wants neither a Slack post nor a label has no way to tell
teammates on mattstack that an MR is ready. `notifyPeers` sends a
board-to-board heads-up over the switchboard, and each teammate's board shows
it on the MR's row.

## Goals

- Running the `notifyPeers` ready action (on its own, or as part of Set to
  ready) sends one heads-up per teammate on the author's active team whose
  board is enrolled on the relay. The author never notifies themself.
- Teammates' boards show the heads-up on the MR's row.
- Sending twice for the same MR does not notify twice.
- Teammates not on mattstack get nothing and see nothing.

## Non-goals

- The Ready filter. A received heads-up does not make an MR count as Ready
  (the ready principle: Ready is derived from what anyone can see). A later
  ticket can add an opt-in `peerNotice` signal if a team asks.
- macOS notifications. Row only.
- The Settings UI (BOARD-77, which will say teammates not on mattstack see
  nothing) and the row menu (BOARD-78). Matt builds both live.
- Anything on the author's own row. The step result is the author's feedback.

## Anti-goals

- A heads-up that stacks: two clicks, a relay redelivery, or a second Mac for
  the same author must never show two notices.
- A heads-up that reaches anyone outside the active team.
- Plain text on the wire. The payload carries routing facts only.

## Approaches

- **A. kv rows + outbox, no schema bump** (chosen): a new `ready-notice`
  envelope queued through the existing outbox; the sender and receiver each
  keep one kv row per MR in the board state db. Fits the existing seams and
  needs no dev app rebuild.
- **B. New tables in a v8 migration**: typed columns, but a `SCHEMA_VERSION`
  bump makes the bundled board (cron triage, status writers) refuse the
  migrated state.db until the dev app is rebuilt.
- **C. Reuse the nudges (asks) table** with a `ready` kind: least storage,
  but triage and the ask band read nudges as asks to act on, so every reader
  would need a guard.

## Design

### Wire

- New envelope type `ready-notice`, payload `{ mrUrl, iid }`, built with
  `makeEnvelope` and parsed by a new `parseReadyNoticePayload` in
  `apps/board/src/peer/envelope.ts` (reuses `mrBase`).
- Both fields are routing facts already on the wire, so nothing is sealed.
  The privacy test (`no-plain-text-on-the-wire.test.ts`) gets a
  `ready-notice: [mrUrl, iid]` row in its readable list and exercises the
  new builder.
- Older boards log and drop the unknown type (existing behavior), which is
  correct: a board without this feature shows nothing.

### Recipients

- The active team's members from `mattstack.roster` (the same narrowing
  `rosterFromStore` does), intersected with the relay's enrolled list
  (`peering.current().enrolled()`), minus the author (`config.defaultMember`),
  canonicalized and de-duplicated. A pure helper, `readyNoticeRecipients`.
- No active team (the everyone view): the step fails with "no team to
  notify". It never falls back to the whole org.

### Sender (the ready action)

- `ReadyPorts` gains `notifyPeers()`, `ReadyPortDeps` gains
  `notifyPeers(mr)`; `notifyPeers` leaves the runner's `NOT_YET` set and
  gets its own case. Additive only: a sibling job edits the same files.
- The step, in order:
  1. A kv row for this MR in namespace `ready-notice-sent` exists: done,
     note "already sent". Nothing is queued.
  2. The board is not peered (no peering runtime): failed, "this board is
     not on the switchboard".
  3. The enrolled list is not known yet (null): failed, "teammates' boards
     not known yet, try again in a minute".
  4. No recipients: done, note "no teammates on mattstack". Nothing is
     recorded, so a later send reaches teammates who join.
  5. Otherwise enqueue one envelope per recipient through `enqueueOutbox`,
     then write the `ready-notice-sent` row `{ at, to }`. Done, note
     "notified N teammates". The next peer tick drains the outbox; delivery
     failures follow the outbox's own retry and drop rules.
- The route already refuses a second `/ready` for an MR while one runs, so
  two quick clicks cannot both pass step 1.

### Receiver

- `materializeEnvelope` gets a `ready-notice` branch: a malformed payload is
  logged and dropped; a notice from this board's own user is ignored;
  otherwise `deps.writeReadyNotice({ mrUrl, iid, from, receivedAt })`.
- `writeReadyNotice` keeps one kv row per MR in namespace `ready-notice`.
  If a row already exists it is left alone (the first notice wins and keeps
  its time), so redeliveries and repeat sends never stack.
- A prune drops `ready-notice` rows for MRs gone from the board, following
  the existing prune pattern for MR-keyed state (only on a complete
  snapshot, never on one with a sync error).

### Board payload

- The peer fold (`attachPeerState` in `server.ts`) adds
  `readyNotice?: { from, fromName?, receivedAt }` to a row with a stored
  notice; `fromName` comes from the roster's display name the way
  `reviewerName` does today. The client type gains the same field.

### Row display (UI, validated by Matt by eye)

Minimal: one quiet chip on line 0 of the teammate's row, beside the Slack
marks, using the existing row-marks styling and role tokens.

```
 !1234  Fix the cart total rounding         ready · Alice   [slack]
```

- Text `ready · <first name or username>`; tooltip
  "<name> flagged this ready for review <relative time>".
- Hidden when the row is a draft, merged or closed (derived on the client
  from the row's own state, so no clearing write is needed).
- Checked in both colour schemes before it is called done; tests do not
  stand in for that look.

## Left to the builder

- Module layout: a `src/peer/ready-notice.ts` for the envelope builder,
  recipients helper, sender step and kv store is the expected shape.
- Exact chip markup and token choice, within the kit and
  `docs/apps/ui-authoring.md`.

## Follow-ups outside this job's write fence

- `apps/board/docs/peer-boards.md`: a "What it adds" bullet and the Privacy
  table row for `ready-notice` (the switchboard rule asks for both).
