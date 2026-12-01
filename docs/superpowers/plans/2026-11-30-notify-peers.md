# Notify teammates (notifyPeers) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The `notifyPeers` ready action sends a `ready-notice` envelope to each enrolled teammate on the author's active team, and teammates' boards show it on the MR's row, once per MR.

**Architecture:** A new `apps/board/src/peer/ready-notice.ts` owns the envelope, recipients, the sender step and two kv stores (`ready-notice-sent`, `ready-notice`). The ready runner gains a `notifyPeers` port; the inbox gains a `ready-notice` branch; the `/data.json` peer fold adds `readyNotice` to rows; a quiet chip renders it.

**Tech Stack:** Bun, TypeScript 7, bun:sqlite (board state db `kv` table), React + app-kit for the chip.

**Spec:** `docs/superpowers/specs/2026-11-30-notify-peers-design.md`

## Global Constraints

- No `SCHEMA_VERSION` bump: storage is the existing `kv` table only.
- Wire payload is exactly `{ mrUrl, iid }`; nothing else, nothing sealed.
- Envelope type string: `ready-notice`. kv namespaces: `ready-notice-sent` (sender), `ready-notice` (receiver), keyed by MR web url.
- Step notes and errors, verbatim: `already sent`, `this board is not on the switchboard`, `teammates' boards not known yet, try again in a minute`, `no teammates on mattstack`, `notified N teammates` (N the count; `notified 1 teammate` for one), `no team to notify`.
- Edits to `ready-actions.ts`, `ready-ports.ts` and the `/ready` route stay minimal and additive (a sibling job edits the same files).
- Clean-code comments: a comment only states a constraint the code cannot show.
- Gates: `bun run board:test` and `bun run board:typecheck` from the repo root; single test files run from `apps/board` (`bun test src/__tests__/<file>`).

## Review Focus

1. The enrolled list includes the author: the author must never be a recipient. (Task 1 test)
2. A roster username in mixed case or with spaces against a canonical enrolled list: still matches once. (Task 1 test)
3. A redelivered or repeated `ready-notice` from a second sender: the stored notice keeps the first sender and time. (Task 2 test)
4. A malformed `ready-notice` payload (missing iid): logged and dropped, never thrown, so the inbox acks. (Task 2 test)
5. A failed enqueue (db write throws) must not write the sent row, so a retry can send. (Task 1 test)

---

### Task 1: ready-notice module (wire, recipients, stores, sender step)

**Files:**
- Modify: `apps/board/src/peer/envelope.ts` (add `READY_NOTICE_TYPE`, `ReadyNoticePayload`, `parseReadyNoticePayload`)
- Create: `apps/board/src/peer/ready-notice.ts`
- Modify: `apps/board/src/__tests__/no-plain-text-on-the-wire.test.ts` (add `'ready-notice': ['mrUrl', 'iid']` to `READABLE`, and run `readyNoticeEnvelopes` output through the same readable-keys check the other builders get)
- Test: `apps/board/src/__tests__/ready-notice.test.ts`

**Interfaces:**
- Produces (envelope.ts):
  - `export const READY_NOTICE_TYPE = 'ready-notice'`
  - `export interface ReadyNoticePayload { mrUrl: string; iid: number }`
  - `export function parseReadyNoticePayload(p: unknown): ReadyNoticePayload | null` (uses `mrBase`; returns only `{ mrUrl, iid }`)
- Produces (ready-notice.ts):
  - `export function readyNoticeRecipients(input: { team: readonly string[] | null; self: string; enrolled: readonly string[] }): string[]` — canonicalize with `canonicalUsername`, drop empty, `'*'`, self, non-enrolled, duplicates; keeps roster order.
  - `export function readyNoticeEnvelopes(recipients: readonly string[], p: ReadyNoticePayload, now?: number): DraftEnvelope[]`
  - `export interface SentReadyNotice { at: number; to: string[] }`
  - `export interface ReceivedReadyNotice { mrUrl: string; iid: number; from: string; receivedAt: number }`
  - `export function readSentReadyNotice(mrUrl: string, db?: Database): SentReadyNotice | null`
  - `export function writeSentReadyNotice(mrUrl: string, s: SentReadyNotice, db?: Database): void`
  - `export function writeReadyNotice(n: ReceivedReadyNotice, db?: Database): void` — no-op when a row for `n.mrUrl` already exists.
  - `export function readReadyNotices(db?: Database): Map<string, ReceivedReadyNotice>`
  - `export function pruneReadyNotices(keepUrls: ReadonlySet<string>, db?: Database): void` — deletes `ready-notice` rows whose key is not in `keepUrls`.
  - `export interface NotifyPeersDeps { team: readonly string[] | null; self: string; peered: boolean; enrolled: readonly string[] | null; enqueue(d: DraftEnvelope): void; db?: Database; now?: number }`
  - `export function sendReadyNotice(mr: { webUrl: string; iid: number }, deps: NotifyPeersDeps): StepOutcome` (synchronous; `StepOutcome` from `../ready-actions.ts`)
- Storage via `getKvValue` / `setKvValue` / `listKvValues` / `deleteKvValue` from `../state/kv-blob.ts`; writes wrapped in `runCriticalWrite` from `../state/index.ts` as `outbox.ts` does.

`sendReadyNotice` order (spec "Sender"): sent row exists → `{ ok: true, note: 'already sent' }`; `team === null` → `{ ok: false, error: 'no team to notify' }`; `!peered` → `{ ok: false, error: 'this board is not on the switchboard' }`; `enrolled === null` → `{ ok: false, error: "teammates' boards not known yet, try again in a minute" }`; no recipients → `{ ok: true, note: 'no teammates on mattstack' }` with nothing recorded; else enqueue each envelope, then write `{ at: now, to: recipients }`, return `{ ok: true, note: 'notified N teammates' }`.

- [ ] **Step 1: Write the failing tests** in `ready-notice.test.ts`, each on a fresh temp `Database` with the board schema (follow `peer-outbox.test.ts` for how a test db is opened):
  - `readyNoticeRecipients` — team `['Alice', ' bob ', 'carol', 'bob', 'dave']`, self `'alice'`, enrolled `['alice', 'BOB', 'carol']` → `['bob', 'carol']`.
  - `readyNoticeEnvelopes` — two recipients give two envelopes, `type: 'ready-notice'`, distinct ids, payload deep-equals `{ mrUrl, iid }`.
  - `parseReadyNoticePayload` — `{ mrUrl: 'u', iid: 3, title: 'x' }` → `{ mrUrl: 'u', iid: 3 }`; `{ mrUrl: 'u' }` → `null`.
  - `sendReadyNotice` happy path — team `['alice','bob','carol']`, self `alice`, enrolled `['bob','carol']`: enqueues 2, returns `{ ok: true, note: 'notified 2 teammates' }`, `readSentReadyNotice` gives `to: ['bob','carol']`.
  - second call for the same MR → `{ ok: true, note: 'already sent' }`, enqueue not called.
  - one recipient → note `'notified 1 teammate'`.
  - `team: null` → `{ ok: false, error: 'no team to notify' }`; `peered: false` → the switchboard error; `enrolled: null` → the not-known-yet error; none record a sent row.
  - no enrolled teammates → `{ ok: true, note: 'no teammates on mattstack' }`, `readSentReadyNotice` is `null`.
  - enqueue throws → `sendReadyNotice` throws (the runner's `attempt` turns it into a failed step) and `readSentReadyNotice` is `null`.
  - `writeReadyNotice` twice for one MR (from `bob` at 1, then `carol` at 2) → `readReadyNotices().get(url)` has `from: 'bob', receivedAt: 1`.
  - `pruneReadyNotices(new Set([urlA]))` with rows for A and B → only A remains.

- [ ] **Step 2: Run to verify they fail**
  Run (from `apps/board`): `bun test src/__tests__/ready-notice.test.ts`
  Expected: FAIL, module `../peer/ready-notice.ts` not found.

- [ ] **Step 3: Implement** the envelope.ts additions and `ready-notice.ts` per the Interfaces block.

- [ ] **Step 4: Add the privacy-test row** and run both files
  Run: `bun test src/__tests__/ready-notice.test.ts src/__tests__/no-plain-text-on-the-wire.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add apps/board/src/peer/envelope.ts apps/board/src/peer/ready-notice.ts apps/board/src/__tests__/ready-notice.test.ts apps/board/src/__tests__/no-plain-text-on-the-wire.test.ts && git commit -m "board: ready-notice envelope, recipients and stores"`

### Task 2: receive ready notices

**Files:**
- Modify: `apps/board/src/peer/inbox.ts` (`MaterializeDeps.writeReadyNotice`, new branch before the unknown-type log)
- Modify: `apps/board/src/peer/materialize-deps.ts` (wire `writeReadyNotice`)
- Modify: test fixtures that build a full `MaterializeDeps` (`peer-inbox.test.ts`, `peer-ask-inbox.test.ts`, any other `tsc` names) to add a `writeReadyNotice` recorder
- Test: `apps/board/src/__tests__/peer-inbox.test.ts`

**Interfaces:**
- Consumes: `READY_NOTICE_TYPE`, `parseReadyNoticePayload`, `ReceivedReadyNotice`, `writeReadyNotice` (Task 1).
- Produces: `MaterializeDeps.writeReadyNotice(n: ReceivedReadyNotice): void` (required member).

Spec deviation: the spec ignores a notice from this board's own user. The receiver has no self identity in `MaterializeDeps`, and recipients already exclude the author with one board per username, so there is no self check.

Branch: `e.type === READY_NOTICE_TYPE` → parse; on `null` `return deps.log(\`peer: malformed ready-notice from ${e.from} (${e.id})\`)`; else `deps.writeReadyNotice({ mrUrl, iid, from: e.from, receivedAt: e.receivedAt })`.

- [ ] **Step 1: Write the failing tests** in `peer-inbox.test.ts`:
  - `materializeEnvelope` of a `ready-notice` from `bob` with `{ mrUrl, iid: 4 }` calls `writeReadyNotice` once with `{ mrUrl, iid: 4, from: 'bob', receivedAt: <envelope receivedAt> }`.
  - a `ready-notice` whose payload lacks `iid` calls `log` with a line containing `malformed ready-notice` and never calls `writeReadyNotice`.
  - it never logs `ignoring unknown envelope type` for `ready-notice`.
- [ ] **Step 2: Run to verify they fail**
  Run: `bun test src/__tests__/peer-inbox.test.ts`
  Expected: FAIL (unknown type logged; `writeReadyNotice` not called).
- [ ] **Step 3: Implement** the branch, the deps member and the `boardMaterializeDeps` wiring (`writeReadyNotice: n => writeReadyNotice(n)`); add the recorder to fixtures.
- [ ] **Step 4: Run**
  Run: `bun test src/__tests__/peer-inbox.test.ts src/__tests__/peer-ask-inbox.test.ts` then `bun run board:typecheck` (repo root).
  Expected: PASS; typecheck clean.
- [ ] **Step 5: Commit** — `board: materialize ready-notice envelopes`

### Task 3: the notifyPeers ready action, prune and row payload

**Files:**
- Modify: `apps/board/src/ready-actions.ts` (`ReadyPorts.notifyPeers`, drop `notifyPeers` from `NOT_YET`, add its `case`)
- Modify: `apps/board/src/ready-ports.ts` (`ReadyPortDeps.notifyPeers(mr: M): Promise<StepOutcome>`, port passes `current`)
- Modify: `apps/board/src/config.ts` (export `activeTeamUsernames`)
- Modify: `apps/board/src/server.ts` (the `/ready` deps, `pruneReadyNotices(onBoard)` beside `pruneNudges(onBoard)`, `readyNotice` in `attachPeerState`/`PeerAttachments`)
- Modify: `apps/board/src/client/types.ts` (row field `readyNotice?: ReadyNoticeInfo`)
- Test: `apps/board/src/__tests__/ready-actions.test.ts`, `ready-ports.test.ts`, `server-ready.test.ts`

**Interfaces:**
- Consumes: `sendReadyNotice`, `NotifyPeersDeps`, `readReadyNotices`, `pruneReadyNotices` (Task 1).
- Produces:
  - `ReadyPorts.notifyPeers(): Promise<StepOutcome>`
  - `export function activeTeamUsernames(resolve: GetSettingFn = getSetting): string[] | null` in config.ts — `rosterFromStore(resolve)`; `null` when its `team` is `null`, else members' usernames lowercased and trimmed.
  - Row field `readyNotice?: { from: string; fromName?: string; receivedAt: number }` (server `PeerAttachments` and client `ReadyNoticeInfo` alike); `fromName` resolved with `reviewerDisplayName(from, config.members, memberNames)` as `sentNudge.reviewerName` is.
- `/ready` wiring: `notifyPeers: async current => { const pc = peering.current(); const out = sendReadyNotice({ webUrl: current.webUrl, iid: current.iid }, { team: activeTeamUsernames(), self: config.defaultMember, peered: !!pc, enrolled: pc?.enrolled() ?? null, enqueue: d => enqueueOutbox(d) }); if (pc && out.ok && out.note?.startsWith('notified')) kickOutbox(pc.client); return out; }`

- [ ] **Step 1: Write the failing tests**
  - `ready-actions.test.ts`: with actions `[{ kind: 'notifyPeers' }]` and `which: 'notifyPeers'`, a fake port returning `{ ok: true, note: 'notified 2 teammates' }` gives `[{ kind: 'notifyPeers', status: 'done', note: 'notified 2 teammates' }]`; in `which: 'all'` it runs after clearDraft; a fake that throws gives `status: 'failed'`. Remove or update any existing test asserting `notifyPeers` is skipped "not available yet" (leave the `reviewers`/`githubTeam` ones).
  - `ready-ports.test.ts`: add `notifyPeers` to the `deps` helper recording its row; after `clearDraft` with a new title, `notifyPeers` sees `isDraft: false` and the new title.
  - `server-ready.test.ts`: add `{ kind: 'notifyPeers' }` to the team's ready actions; `POST /ready` with `action: 'notifyPeers'` on alice's PR returns a step `{ kind: 'notifyPeers', status: 'failed', note: 'this board is not on the switchboard' }` (the test board has no switchboard token). Update the existing all-actions test's expected steps for the new entry.
- [ ] **Step 2: Run to verify they fail**
  Run: `bun test src/__tests__/ready-actions.test.ts src/__tests__/ready-ports.test.ts src/__tests__/server-ready.test.ts`
  Expected: FAIL.
- [ ] **Step 3: Implement** the runner case, port, `activeTeamUsernames`, the `/ready` dep, the prune call and the row fold.
- [ ] **Step 4: Run** the three files, then `bun run board:test` and `bun run board:typecheck` from the repo root.
  Expected: PASS; typecheck clean.
- [ ] **Step 5: Commit** — `board: notifyPeers ready action sends a ready notice to teammates`

### Task 4: the row chip (UI; done by the lead, validated by Matt)

Not delegated: UI is built and looked at with Matt (rule: UI work is not done until it is seen, both colour schemes).

**Files:**
- Modify: `apps/board/src/client/board/RowView.tsx` (a `ReadyNoticeMark` beside `SlackMarks` on line 0)
- Modify: the board stylesheet the row marks live in, only if a role token needs a class
- Test: a DOM test beside the existing RowView tests

**Behavior (spec "Row display"):** renders `ready · <fromName ?? from>` with the kit `Tooltip` reading `<name> flagged this ready for review <relative time>` (reuse the board's existing relative-time formatter in `client/board/format.ts`); renders nothing when the row has no `readyNotice`, is a draft, or is merged or closed.

- [ ] **Step 1: Failing DOM tests** — a row with `readyNotice: { from: 'bob', fromName: 'Bob', receivedAt }` shows text `ready · Bob`; the same row with `isDraft: true` shows no such text; with no `readyNotice` shows none.
- [ ] **Step 2: Run, verify fail** — `bun test <the RowView test file>`.
- [ ] **Step 3: Implement** with existing row-mark classes and role tokens per `docs/apps/ui-authoring.md`.
- [ ] **Step 4: Run, verify pass**, then `bun run board:test` and `bun run board:typecheck`.
- [ ] **Step 5: Render it** on a fixture board (seed one `ready-notice` kv row in its temp state db), screenshot light and dark, and send both to Matt through `herd_ask` (approve / change) before committing.
- [ ] **Step 6: Commit** — `board: show a teammate's ready notice on the row`
