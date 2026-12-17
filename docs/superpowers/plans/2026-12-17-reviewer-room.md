# Reviewer Room Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each person in the board's "request review from…" picker gets a four-bar icon for how much room they have.

**Architecture:** Each board works out its own two levels (reviews, and Claude usage when shared), seals them to its org's roster keys and sends the sealed string to the switchboard on its peer tick. The relay keeps the latest per board and cannot read it; the other boards in the org fetch and open it. The picker shows the lower level as bars, with the reasons on hover.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, React, `@mattstack/tui-kit`.

**Spec:** `docs/superpowers/specs/2026-12-17-reviewer-room-design.md`

## Global Constraints

- A level is an integer 1 to 4. 4 is the most room.
- Reviews: 0 is 4, 1 or 2 is 3, 3 or 4 is 2, 5 or more is 1.
- Usage: under 50% is 4, 50% to under 75% is 3, 75% to under 90% is 2, 90% or more is 1.
- The icon shows the lower of the two. A status older than 24 hours shows no icon.
- No number or word is added to a picker row. Percentages and spend never leave the Mac.
- `board.shareClaudeUsage` is a boolean, scopes `["user", "team", "org"]`, default `false`.
- The relay never sees a level: only `sealed` crosses the wire. A status that cannot be sealed is never sent plain.
- An org or team setting shares usage only from a `claude_team` or `claude_enterprise` plan. Any other or unknown plan needs the person's own setting.
- `usage:level` is socket only. Statuses reach only a local request, and never a log line, telemetry, a support request or team code.
- The relay image holds only `switchboard/*.ts` and `src/peer/envelope.ts`; the relay code here needs neither levels nor their types.
- Invented names only in tests and fixtures; the repo is public.
- Run targeted tests only. Root tests run from the repo root, board tests from `apps/board`.

## Review Focus

- A board that has just started, or whose last fetch failed, has no MRs loaded: it reports nothing, never "wide open" (Task 4).
- `cswap list` can take two minutes: a usage read never delays a peer tick, so asks still arrive (Tasks 2 and 3).
- A person's agents run on a personal Claude plan and their org turns sharing on: nothing about that plan is shared (Task 2).
- The relay lowercases usernames and the roster may not: `Ada` still gets the icon reported by `ada` (Task 5).
- The relay is unreachable for over a day: the last fetched icons disappear (Task 3).

---

### Task 1: The relay keeps each board's sealed status

**Files:**
- Modify: `apps/board/switchboard/store.ts`, `apps/board/switchboard/server.ts` (after the board token check, beside `/peers`)
- Test: `apps/board/switchboard/__tests__/store.test.ts`, `apps/board/switchboard/__tests__/server.test.ts`

**Interfaces:**
- Produces, in `store.ts`: `STATUS_TTL_MS = 24 * 60 * 60_000`; `interface StatusPage { cursor: number; boards: string[]; statuses: Record<string, { sealed: string; receivedAt: number }> }`
- Produces, on `SwitchboardStore`: `setStatus(username: string, sealed: string, now: number): void`, `clearStatus(username: string): void`, `statusesSince(orgId: string, since: number, now: number): StatusPage`. `boards` is everyone in the org with a live status; `statuses` only those received after `since`; `cursor` is the newest `receivedAt`, or `since` when there is none.
- Produces over HTTP, all with a board token: `PUT /status` `{ sealed }`, `DELETE /status`, `GET /status?since=<n>`

- [ ] **Step 1: Write the failing store tests**
  - a second `setStatus` replaces the first; `clearStatus` removes it and is fine to repeat.
  - a status at `now - STATUS_TTL_MS` is returned, one a millisecond older is not, and `prune` deletes it.
  - `statusesSince(org, cursor)` after one of two boards writes again returns that one in `statuses` and both in `boards`.
  - org A's page never names a board of org B, in `boards` or `statuses`.
  - `deleteBoard('ada')`, then `ada` registered in another org: neither org sees a status.
- [ ] **Step 2: Write the failing server tests**
  - `PUT` then `GET` from another board in the org returns the same string; a board in another org gets `{ cursor: 0, boards: [], statuses: {} }`.
  - 400 for `{}`, `{ sealed: '' }`, `{ sealed: 7 }`, `{ sealed: 'not base64!' }`, invalid JSON, a body over 64 KB and a non-numeric `since`; 405 for `POST`.
  - 401 with no token, with the master, and with an org token.
  - a body `{ sealed, note: 'x' }` stores only `sealed`.
- [ ] **Step 3: Run to verify they fail**
  Run: `cd apps/board && bun test switchboard/__tests__/store.test.ts switchboard/__tests__/server.test.ts`
  Expected: FAIL, `setStatus` is not a function and 404 for `/status`.
- [ ] **Step 4: Implement.** Table `board_status (username TEXT PRIMARY KEY, sealed TEXT NOT NULL, received_at INTEGER NOT NULL)`. Reads join `boards` on `org_id`; `deleteBoard` deletes the row in its transaction; `prune` drops expired rows. The route reads with `readCappedText(req, 64 * 1024)`, takes its time from `stamp()`, and gets the org from `store.boardOrg(username)`, answering 401 when it is null, as `/peers` does.
- [ ] **Step 5: Run the two test files again.** Expected: PASS.
- [ ] **Step 6: Commit** `switchboard: keep each board's sealed status`

### Task 2: The daemon's shareable usage level, and the setting

**Files:**
- Create: `lib/usage-limits/level.ts`, `lib/daemon/handlers/usage-level.ts`
- Modify: `lib/usage-limits/read.ts` (`AccountUsage` gains `slot?: number`, from cswap's `number`), `lib/daemon/command-router.ts`
- Modify: `packages/rt-client/src/commands.ts`, `packages/rt-client/src/client.ts`, `packages/rt-client/src/index.ts`
- Modify: `packages/rt-client/src/settings/registry-defs.ts`, `packages/rt-client/src/settings/schema.lock.json`
- Test: `lib/usage-limits/__tests__/level.test.ts`, `lib/usage-limits/__tests__/read.test.ts`, `lib/daemon/handlers/__tests__/no-sealed-text-verb.test.ts`, `packages/rt-client/src/settings/__tests__/registry.test.ts`

**Interfaces:**
- Consumes: `readKnownAccounts`, `realReadDeps`, `KnownAccount` from `read.ts`; `cswapConfigDirs` from `lib/cswap.ts`; `readAccount` from `lib/usage/accounts.ts` (its `org` and `orgType`)
- Produces, in `level.ts`:
  - `type UsageLevel = 1 | 2 | 3 | 4`
  - `type Sharing = "off" | "company" | "any"`
  - `sharingOf(r: { value: boolean; provenance: { scope: string }[] }): Sharing`
  - `isCompanyPlan(orgType: string | null): boolean`
  - `levelForPct(pct: number): UsageLevel`
  - `levelOf(limits: UsageLimit[]): UsageLevel | null`
  - `pickAccount(known: KnownAccount[], want: { configured?: string; signedIn: { email: string; orgUuid?: string } | null }): KnownAccount | null`
  - `createUsageLevel(deps: { read: () => Promise<{ level: UsageLevel; company: boolean } | null>; sharing: () => Sharing; account: () => string; now: () => number; warn: (message: string) => void }): () => UsageLevel | null`
- Produces: socket command `"usage:level"`, payload `Record<string, never>`, data `{ level: 1 | 2 | 3 | 4 | null }`, where null also means "may not be shared"; rt-client `usageLevel(o?: RtClientOptions)`
- Produces: setting `board.shareClaudeUsage`

- [ ] **Step 1: Write the failing level tests**
  - `levelForPct`: 0 and 49.9 give 4; 50 and 74.9 give 3; 75 and 89.9 give 2; 90 and 130 give 1.
  - `levelOf` uses the highest `pct` among `spend`, `five_hour` and `seven_day`: `[five_hour 10, seven_day 80]` is 2. `scoped:` limits are skipped: `[five_hour 10, scoped:Opus 99]` is 4. No usable limit is null.
  - `pickAccount` finds by email, by slot (`'2'`) and by alias. An unknown account is null even when another account is signed in.
  - two accounts with one email: a configured email is null, a configured slot finds the right one, and with nothing configured the signed-in `orgUuid` finds the right one.
- [ ] **Step 2: Write the failing sharing tests**
  - `sharingOf`: false is `off` from any scope; true from `user` is `any`; true from `team`, `org` or any other scope is `company`.
  - `isCompanyPlan`: true for `claude_team` and `claude_enterprise`; false for `claude_max`, `claude_pro`, an unknown name and null.
  - `createUsageLevel` with `sharing` `off` returns null and never calls `read`.
  - with `company`, a `{ level: 2, company: false }` read returns null; with `any` it returns 2.
  - sharing turned from `any` to `off` returns null on the very next call, with the cache still warm.
- [ ] **Step 3: Write the failing cache tests**, with a hand-resolved `read` and `sharing` `any`
  - the first call returns null at once and starts one read; a second call before it lands starts no other.
  - after it lands, calls return the level; at 15 minutes a call returns the old level and starts a read; a value over 60 minutes old returns null.
  - a changed `account()` returns null and starts a read, and a read begun for the old account is dropped when it lands.
  - a rejected read calls `warn` with text holding no email, throws nothing, and is retried after 15 minutes.
- [ ] **Step 4: Write the failing guard and setting tests**
  - `no-sealed-text-verb.test.ts`: no command tree verb, MCP tool or HTTP route names `usage:level` or `usageLevel`.
  - `registry.test.ts`: default `false`, scopes `["user", "team", "org"]`; org `true` resolves `true`, team `false` beats it, user `true` beats both.
- [ ] **Step 5: Run to verify they fail**
  Run: `bun test lib/usage-limits/__tests__/level.test.ts packages/rt-client/src/settings/__tests__/registry.test.ts`
  Expected: FAIL, module not found and unknown key.
- [ ] **Step 6: Implement.** `read` runs `readKnownAccounts(realReadDeps)`, which lists every account, those without usage included, and `realReadDeps.readClaudeAccount()`. The account is `board.agent.account`, else `agent.claude.account`, else the signed-in one; an empty `board.agent.account` stops the fallback. The plan comes from `readAccount` with an empty `env`: on the `cswapConfigDirs` folder starting `<slot>-`, then on the home. It counts only when that sign-in's email and org both equal the picked account's and the org is not empty; otherwise the plan is unknown, so not a company one. Setting description: "Whether this board shares how much Claude usage is left on the account its agents run on, as a level from 1 to 4 and never a number or an amount. Teammates see it in the review picker. Off unless an org, a team or you turn it on. An org or team shares company Claude plans only; a personal plan is shared only when you turn this on yourself."
- [ ] **Step 7: Regenerate and build**
  Run: `bun run cli.ts settings schema lock && (cd packages/rt-client && bun run build)`
  Expected: `schema.lock.json` gains only `board.shareClaudeUsage`.
- [ ] **Step 8: Run**
  Run: `bun test lib/usage-limits packages/rt-client/src/settings lib/daemon/handlers/__tests__ && bun run console:test && bun run typecheck`
  Expected: PASS and a clean typecheck.
- [ ] **Step 9: Commit** `daemon: usage:level and the board.shareClaudeUsage setting`

### Task 3: The peer tick seals, sends and fetches

**Files:**
- Create: `apps/board/src/peer/room-status.ts` (pure: the client imports it too)
- Modify: `apps/board/src/peer/client.ts`, `apps/board/src/peer/runtime.ts`, `apps/board/docs/peer-boards.md`
- Test: `apps/board/src/__tests__/peer-room-status.test.ts`, `apps/board/src/__tests__/peer-runtime.test.ts`, `apps/board/src/__tests__/no-plain-text-on-the-wire.test.ts`, and every `SwitchboardClient` fake `bun run board:typecheck` names

**Interfaces:**
- Consumes: the `/status` routes (Task 1); `sealFields` from `sealed-send.ts`
- Produces, in `room-status.ts`:
  - `type RoomLevel = 1 | 2 | 3 | 4`; `interface RoomStatus { reviews: RoomLevel; usage?: RoomLevel }`
  - `roomBinding(from: string): SealBinding`, which is `{ type: 'board-status', from, subject: 'room' }`
  - `roomFields(s: RoomStatus, now: number): SealFields`, which is `{ reviews, usage, at }` as strings, `usage` `'0'` when absent
  - `readRoomFields(f: SealFields, now: number): RoomStatus | null`
- Produces, on `SwitchboardClient`: `putStatus(sealed: string)` and `clearStatus()`, each `Promise<'ok' | 'unsupported' | 'failed'>`; `statusesSince(since: number): Promise<StatusPage | null>`, with `StatusPage` declared in `client.ts` in the relay's shape
- Produces, on `PeeringHost`: `room?: { facts(): Promise<RoomStatus | null>; recipients(enrolled: readonly string[]): string[]; seal(s: RoomStatus, to: readonly string[]): Promise<string | null> }` and `now?: () => number`
- Produces, on `PeerRuntime`: `statuses(): Record<string, { sealed: string; before?: string }>`, username to the sealed string and the one it replaced

- [ ] **Step 1: Write the failing field tests**
  - `roomFields` then `readRoomFields` round-trips `{ reviews: 2, usage: 1 }` and `{ reviews: 2 }`.
  - the JSON of `roomFields` has the same length for all 20 possible statuses.
  - `readRoomFields` is null for `at` over 24 hours old, `at` more than 10 minutes ahead, a missing field, and levels `'0'` (reviews), `'5'`, `'2.5'` and `'x'`.
- [ ] **Step 2: Write the failing tick tests**
  - the same facts and recipients over two ticks seal and send once; a changed level, a lost `usage`, or a changed recipient list sends on the next tick.
  - unchanged facts are sent again once an hour has passed since the last `ok`.
  - `facts()` null sends nothing and clears nothing.
  - `seal` null, or no recipients, calls `clearStatus` once and never `putStatus`; sealing is tried again next tick. An unknown enrolled list counts as no recipients.
  - `failed` is retried next tick; `unsupported` logs once and is not tried again until `start`.
  - a throwing `facts()` is logged without the facts, and `onTick` still runs.
  - fetches pass the last `cursor`; a name gone from `boards` is dropped; `statuses()` is `{}` once the last good fetch is over 24 hours old.
  - `start` with a new token forgets every status and the cursor before its first fetch.
- [ ] **Step 3: Write the failing wire test.** With the file's real sealing and real `SwitchboardStore`: send `{ reviews: 1, usage: 2 }` through a tick, then assert the request body's only key is `sealed`, and that the body and the stored row contain neither `reviews` nor `usage`. With sealing down, assert no `PUT` was made.
- [ ] **Step 4: Run to verify they fail**
  Run: `cd apps/board && bun test src/__tests__/peer-room-status.test.ts src/__tests__/peer-runtime.test.ts src/__tests__/no-plain-text-on-the-wire.test.ts`
  Expected: FAIL, module not found.
- [ ] **Step 5: Implement**, after the asks block in `runTick` and following its `asksSent` / `asksUnsupported` pattern.
- [ ] **Step 6: Update `peer-boards.md`.** Privacy row: "Board status (`PUT /status`)", the relay can read "that a board sent one, and when", sealed "both levels and the time". Add a feature bullet naming `board.shareClaudeUsage`, the company-plan rule, and that seeing icons needs a roster key.
- [ ] **Step 7: Run** the three files again plus `src/__tests__/peer-tick.test.ts`, then `bun run board:typecheck` from the root. Expected: PASS and clean.
- [ ] **Step 8: Commit** `board: exchange sealed room statuses on the peer tick`

### Task 4: The board works out its own status and opens the others

**Files:**
- Create: `apps/board/src/peer/room.ts`
- Modify: `apps/board/src/server.ts` (the `makePeering` call, and `peerStatus` beside `peers` in `/data.json`), `apps/board/src/client/types.ts`
- Test: `apps/board/src/__tests__/peer-room.test.ts`, `apps/board/src/__tests__/server-locality.test.ts`

**Interfaces:**
- Consumes: `RoomLevel`, `RoomStatus`, `roomBinding`, `roomFields`, `readRoomFields`, `PeeringHost.room`, `PeerRuntime.statuses()` (Task 3); `usageLevel` from rt-client (Task 2); existing `sealFields`, `SealedReader`, `reviewPresenceRecipients`'s org and enrolled filtering, `personApproved`, `getReviewDisplayState`, `readReviewStates`, `readNudges`, `cache.peek()`, `peerUsername`, `isLocalRequest`
- Produces, in `room.ts`:
  - `reviewsOnPlate(i: { self: string; mrs: readonly BoardMR[]; reviews: Iterable<Pick<ReviewState, 'mrUrl' | 'status'>>; asks: readonly Pick<NudgeState, 'mrUrl' | 'kind' | 'handled'>[] }): number`
  - `levelForReviews(count: number): RoomLevel`
  - `ownStatus(i: { self: string | null; snapshot: Snapshot | null; now: number; count: (mrs: readonly BoardMR[]) => number; usage: () => Promise<RoomLevel | null> }): Promise<RoomStatus | null>`
  - `roomRecipients(i: { orgMembers: readonly string[]; self: string; enrolled: readonly string[] }): string[]`
  - `openStatuses(sealed: Record<string, string>, reader: SealedReader, now: number): Record<string, RoomStatus>`
- Produces, on `BoardData`: `peerStatus?: Record<string, RoomStatus>`, absent for a request that is not local

- [ ] **Step 1: Write the failing counting tests** (self is `ada`)
  - each source alone counts 1: a `queued` review, a `reviewing` review, an unhandled `review` ask, an unhandled `re-review` ask, an assigned reviewer who has not reviewed.
  - one MR in all of those sources counts 1.
  - not counted: `done`, `error` and `held` reviews; a handled ask; a `respond` ask; a draft; an MR `ada` wrote; an assigned MR `ada` approved, commented on or requested changes on.
  - the reviewer `Ada` matches self `ada`.
- [ ] **Step 2: Write the failing level and status tests**
  - `levelForReviews`: 0 is 4, 1 and 2 are 3, 3 and 4 are 2, 5 and 12 are 1.
  - `ownStatus` is null for a null `self`, a null snapshot, a snapshot with a `fetchError`, and one fetched over 24 hours ago; an empty healthy snapshot is `{ reviews: 4 }`.
  - usage level 2 gives `{ reviews: 4, usage: 2 }`; null or a rejected read gives `{ reviews: 4 }`.
  - `roomRecipients` keeps only org members who are enrolled, never self, canonical and once each. An enrolled board that is not in the org roster is left out.
  - `openStatuses` opens each under `roomBinding(username)`, so `ada`'s string filed under `grace` is dropped; pending and unreadable ones are left out.
- [ ] **Step 3: Write the failing locality test.** With a status held, `/data.json` from a local request has `peerStatus`; with each header in the file's `EDGES` the key is absent.
- [ ] **Step 4: Run to verify they fail**
  Run: `cd apps/board && bun test src/__tests__/peer-room.test.ts src/__tests__/server-locality.test.ts`
  Expected: FAIL, module not found.
- [ ] **Step 5: Implement and wire.** `usage` calls `usageLevel({ timeoutMs: 3_000, retryBudgetMs: 0 })`; the daemon decides what may be shared, so the board never reads the setting. Nothing here triggers an MR fetch or logs a level.
- [ ] **Step 6: Run** the two files again plus `src/__tests__/server-asks.test.ts`, then `bun run board:typecheck` from the root. Expected: PASS and clean.
- [ ] **Step 7: Commit** `board: report how much room this seat has`

### Task 5: The picker model carries room

**Files:**
- Create: `apps/board/src/client/board/room.ts`
- Modify: `apps/board/src/client/board/ask-picker.ts`, `apps/board/src/client/board/row-actions.ts` (`ActionEnv.peerStatus`), `apps/board/src/client/board/Board.tsx`
- Test: `apps/board/src/__tests__/client-room.test.ts`, `apps/board/src/__tests__/client-ask-picker.test.ts`

**Interfaces:**
- Consumes: `BoardData.peerStatus`, `RoomStatus`, `RoomLevel`
- Produces: `roomOf(status: RoomStatus | undefined): Room | null` with `interface Room { level: RoomLevel; text: string }`; `AskPerson.room?: Room`; `AskPickerEnv.peerStatus?: Record<string, RoomStatus>`

Copy, fixed here. `text` is the heading, then the reasons joined by a comma:

| Level | Heading | Reviews | Claude usage |
|---|---|---|---|
| 4 | wide open | no reviews waiting | plenty of Claude usage left |
| 3 | some room | a couple of reviews | Claude usage is fine |
| 2 | getting full | several reviews | Claude usage is getting low |
| 1 | little room | busy with reviews | low on Claude usage |

- [ ] **Step 1: Write the failing tests**
  - `roomOf({ reviews: 4, usage: 1 })` is `{ level: 1, text: 'little room: no reviews waiting, low on Claude usage' }`.
  - `roomOf({ reviews: 2 })` is `{ level: 2, text: 'getting full: several reviews' }`; `roomOf(undefined)` is null.
  - no `text` for any of the 20 possible statuses contains a digit.
  - the picker gives `Ada` the status reported under `ada`.
  - a person with no status has no `room` and is still listed; order is the same with and without statuses.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/board && bun test src/__tests__/client-room.test.ts src/__tests__/client-ask-picker.test.ts`
  Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** The status lookup lowercases the username.
- [ ] **Step 4: Run the two files again, then `bun run board:typecheck` from the root.** Expected: PASS and clean.
- [ ] **Step 5: Commit** `board: the ask picker knows who has room`

### Task 6: The icon, live with Matt

Done by the main session with Matt, never by a subagent or inside a review loop. Tests are written once the look is settled.

**Files:**
- Create: `docs/apps/design/board/reviewer-room.pen`, `apps/board/src/client/board/RoomBars.tsx`
- Modify: `apps/board/src/client/board/AskPicker.tsx`, the stylesheet holding `.tui-menu-ask-*`
- Test: `apps/board/src/client/board/__tests__/row-menu-ask-picker-dom.test.tsx`

**Interfaces:**
- Consumes: `AskPerson.room` (Task 5), the kit's `Tooltip`, `ContextMenu.Item`'s `trailing`
- Produces: `RoomBars({ room }: { room: Room })`, a `role="img"` with `aria-label={room.text}`

- [ ] **Step 1: Read** `docs/apps/ui-authoring.md`, then mock the picker in pen.dev with invented names: all four levels and a person with no icon, in both colour schemes. Matt picks the look.
- [ ] **Step 2: Build it** and run a fixture board on its own port. Iterate with Matt until he settles it.
- [ ] **Step 3: Write the DOM tests**
  - each level fills that many of four bars.
  - a person with no status has no `role="img"` in their row.
  - the row's accessible name includes the room text, and hovering the icon or focusing the row shows it in the tooltip.
  - clicking the icon picks the person, the same as clicking the row.
- [ ] **Step 4: Run**
  Run: `cd apps/board && bun test src/client/board/__tests__/row-menu-ask-picker-dom.test.tsx && bun run capture:compare`
  Expected: PASS, with no baseline changes outside the picker.
- [ ] **Step 5: Screenshot both colour schemes** from the fixture board and look at them.
- [ ] **Step 6: Commit** `board: show who has room in the ask picker`

### Task 7: One PR

- [ ] **Step 1: Run** `bun run check` from the root. Expected: PASS.
- [ ] **Step 2: Open the PR and hand it to a live pr-usher if there is one.** Say in the body that merging redeploys the switchboard, that icons appear for a teammate only once their Mac runs the next release, that older boards never call the new route, and that seeing icons needs a roster key.
- [ ] **Step 3: After the merge,** confirm the relay serves `/healthz` with a 200 and that `GET /status?since=0` answers this board.
- [ ] **Step 4: Before the release,** an org admin runs `rt team members sync`, then checks who in `rt settings get mattstack.roster` still has no `agePublicKey`.
