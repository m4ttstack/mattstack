# Reviewer Room Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each person in the board's "request review from…" picker gets a four-bar icon for how much room they have.

**Architecture:** Each board works out its own two levels (reviews, and Claude usage when shared) and sends them to the switchboard on its peer tick. The relay keeps the latest per board and returns them in `/peers`. The picker shows the lower level as bars, with the reasons on hover.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, React, `@mattstack/tui-kit`.

**Spec:** `docs/superpowers/specs/2026-12-17-reviewer-room-design.md`

## Global Constraints

- A level is an integer 1 to 4. 4 is the most room.
- Reviews: 0 is 4, 1 or 2 is 3, 3 or 4 is 2, 5 or more is 1.
- Usage: under 50% is 4, 50% to under 75% is 3, 75% to under 90% is 2, 90% or more is 1.
- The icon shows the lower of the two. A status older than 24 hours shows no icon.
- No number or word is added to a picker row. Percentages and spend never leave the Mac.
- `board.shareClaudeUsage` is a boolean, scopes `["user", "team", "org"]`, default `false`.
- The relay image holds only `switchboard/*.ts` and `src/peer/envelope.ts`: `envelope.ts` gains no import.
- Invented names only in tests and fixtures; the repo is public.
- Run targeted tests only. Root tests run from the repo root, board tests from `apps/board`.

## Review Focus

- A board that has just started, or whose last fetch failed, has no MRs loaded: it reports nothing, never "wide open" (Task 4).
- `cswap list` can take two minutes: a usage read never delays a peer tick, so asks still arrive (Tasks 2 and 3).
- Two Claude accounts can share one email across orgs: usage is left out, never guessed (Task 2).
- The relay lowercases usernames and the roster may not: `Ada` still gets the icon reported by `ada` (Task 5).
- The relay is unreachable for over a day: the last fetched icons disappear (Task 3).

---

### Task 1: The relay keeps each board's status

**Files:**
- Modify: `apps/board/src/peer/envelope.ts`, `apps/board/switchboard/store.ts`, `apps/board/switchboard/server.ts` (beside `/boards/self/asks` and `/peers`)
- Modify: `apps/board/docs/peer-boards.md` (Privacy table and the feature list)
- Test: `apps/board/switchboard/__tests__/store.test.ts`, `apps/board/switchboard/__tests__/server.test.ts`

**Interfaces:**
- Produces, in `envelope.ts`:
  - `type RoomLevel = 1 | 2 | 3 | 4`
  - `interface RoomStatus { reviews: RoomLevel; usage?: RoomLevel }`
  - `parseRoomStatus(v: unknown): RoomStatus | null` (null for any bad level; unknown fields dropped)
  - `const ROOM_STATUS_TTL_MS = 24 * 60 * 60_000`
- Produces, in `SwitchboardStore`: `setStatus(username: string, status: RoomStatus, now: number): void` and `listStatuses(orgId: string, now: number): Record<string, RoomStatus>`
- Produces over HTTP: `PUT /boards/self/status` with a `RoomStatus` body; `GET /peers` gains `status: Record<string, RoomStatus>`

- [ ] **Step 1: Write the failing store tests**
  - `setStatus` twice keeps only the second, and a second write without `usage` drops the first one's: `{ reviews: 3, usage: 1 }` then `{ reviews: 2 }` lists `{ ada: { reviews: 2 } }`.
  - a status at `now - ROOM_STATUS_TTL_MS` is listed; one a millisecond older is not.
  - `listStatuses(orgA)` never holds a board of org B.
  - `deleteBoard('ada')` then registering `ada` again lists no status.
- [ ] **Step 2: Write the failing server tests**
  - `PUT` `{ reviews: 2, usage: 4 }` is 200, and another board in the org reads `status.grace` equal to `{ reviews: 2, usage: 4 }`.
  - 400 for each of `{}`, `{ reviews: 0 }`, `{ reviews: 5 }`, `{ reviews: 2.5 }`, `{ reviews: '2' }`, `{ reviews: 2, usage: 9 }` and invalid JSON; 405 for `GET`; 401 with no token.
  - extra fields are not stored: `{ reviews: 2, note: 'x' }` reads back `{ reviews: 2 }`.
  - the existing exact-match `/peers` org test expects `status: {}` too.
- [ ] **Step 3: Run to verify they fail**
  Run: `cd apps/board && bun test switchboard/__tests__/store.test.ts switchboard/__tests__/server.test.ts`
  Expected: FAIL, `setStatus` is not a function and 404 for the new route.
- [ ] **Step 4: Implement.** Table `board_status (username TEXT PRIMARY KEY, reviews INTEGER NOT NULL, usage INTEGER, received_at INTEGER NOT NULL)`; `listStatuses` joins `boards` on `org_id`; `deleteBoard` deletes the row in its transaction. The route uses the server's own `stamp()` clock.
- [ ] **Step 5: Update `peer-boards.md`.** Add a Privacy row: "Board status (`PUT /boards/self/status`)", readable `reviews`, `usage` (levels from 1 to 4), sealed "it carries no text". Add one feature bullet naming `board.shareClaudeUsage`.
- [ ] **Step 6: Run the two test files again.** Expected: PASS.
- [ ] **Step 7: Commit** `switchboard: keep each board's room status`

### Task 2: The daemon's Claude usage level, and the setting

**Files:**
- Create: `lib/usage-limits/level.ts`, `lib/daemon/handlers/usage-level.ts`
- Modify: `lib/usage-limits/read.ts` (`AccountUsage` gains `slot?: number`, from cswap's `number`), `lib/daemon/command-router.ts`
- Modify: `packages/rt-client/src/commands.ts`, `packages/rt-client/src/client.ts`, `packages/rt-client/src/index.ts`
- Modify: `packages/rt-client/src/settings/registry-defs.ts`, `packages/rt-client/src/settings/schema.lock.json`
- Test: `lib/usage-limits/__tests__/level.test.ts`, `lib/usage-limits/__tests__/read.test.ts`, `packages/rt-client/src/settings/__tests__/registry.test.ts`

**Interfaces:**
- Consumes: `readAccountUsage`, `realReadDeps`, `AccountUsage`, `UsageLimit` from `read.ts`; `listCswapAccounts` from `lib/cswap.ts` for aliases
- Produces, in `level.ts`:
  - `type UsageLevel = 1 | 2 | 3 | 4`
  - `levelForPct(pct: number): UsageLevel`
  - `pickAccount(accounts: AccountUsage[], want: { configured?: string; aliases: PaneAccount[]; signedIn: { email: string; orgUuid?: string } | null }): AccountUsage | null`
  - `levelOf(usage: AccountUsage): UsageLevel | null`
  - `createUsageLevel(deps: { read: () => Promise<UsageLevel | null>; account: () => string | undefined; now: () => number; warn: (message: string) => void }): () => UsageLevel | null`
- Produces: socket command `"usage:level"`, payload `Record<string, never>`, data `{ level: 1 | 2 | 3 | 4 | null }`; rt-client `usageLevel(o?: RtClientOptions)`
- Produces: setting `board.shareClaudeUsage`

- [ ] **Step 1: Write the failing level tests**
  - `levelForPct`: 0 and 49.9 give 4; 50 and 74.9 give 3; 75 and 89.9 give 2; 90 and 130 give 1.
  - `levelOf` uses the highest `pct` among `spend`, `five_hour` and `seven_day`: `[five_hour 10, seven_day 80]` is 2. `scoped:` limits are skipped: `[five_hour 10, scoped:Opus 99]` is 4. No usable limit is null.
  - `pickAccount` finds by email, by slot (`'2'`) and by alias. An unknown account is null even when another account is signed in.
  - two accounts with one email: a configured email is null, a configured slot finds the right one, and with nothing configured the signed-in `orgUuid` finds the right one.
  - with nothing configured and nobody signed in, null.
- [ ] **Step 2: Write the failing cache tests** for `createUsageLevel`, with a hand-resolved `read`
  - the first call returns null at once and starts one read; a second call before it lands starts no other.
  - after it lands, calls return the level; at 15 minutes a call returns the old level and starts a read.
  - a value over 60 minutes old returns null.
  - a changed `account()` returns null and starts a read, and a read begun for the old account is dropped when it lands.
  - a rejected read calls `warn`, throws nothing, and is retried after 15 minutes.
- [ ] **Step 3: Write the failing setting test** in `registry.test.ts`: default `false`, scopes `["user", "team", "org"]`; org `true` resolves `true`, team `false` beats it, user `true` beats both.
- [ ] **Step 4: Run to verify they fail**
  Run: `bun test lib/usage-limits/__tests__/level.test.ts packages/rt-client/src/settings/__tests__/registry.test.ts`
  Expected: FAIL, module not found and unknown key.
- [ ] **Step 5: Implement.** The handler's `read` runs `readAccountUsage(realReadDeps)`, `realReadDeps.readClaudeAccount()` and, only when `board.agent.account` is set, `listCswapAccounts()`. Setting description: "Whether this board shares how much Claude usage is left on the account its agents run on, as a level from 1 to 4 and never a number or an amount. Teammates see it in the review picker. Off unless an org, a team or you turn it on."
- [ ] **Step 6: Regenerate and build**
  Run: `bun run cli.ts settings schema lock && (cd packages/rt-client && bun run build)`
  Expected: `schema.lock.json` gains only `board.shareClaudeUsage`.
- [ ] **Step 7: Run**
  Run: `bun test lib/usage-limits packages/rt-client/src/settings lib/daemon/handlers/__tests__ && bun test apps/console/src/app/settings/groups.test.ts; bun run typecheck`
  Expected: PASS and a clean typecheck. If the console test needs its own runner, use `bun run console:test`.
- [ ] **Step 8: Commit** `daemon: usage:level and the board.shareClaudeUsage setting`

### Task 3: The peer tick sends and reads statuses

**Files:**
- Modify: `apps/board/src/peer/client.ts`, `apps/board/src/peer/runtime.ts`
- Test: `apps/board/src/__tests__/peer-runtime.test.ts`, and every `SwitchboardClient` fake `bun run board:typecheck` names

**Interfaces:**
- Consumes: `RoomStatus`, `parseRoomStatus`, `ROOM_STATUS_TTL_MS` (Task 1)
- Produces, on `SwitchboardClient`: `statuses(): Promise<Record<string, RoomStatus> | null>` (null on failure or an older relay; a bad entry is dropped, the rest kept) and `setStatus(s: RoomStatus): Promise<'ok' | 'unsupported' | 'failed'>`
- Produces, on `PeeringHost`: `status?: () => Promise<RoomStatus | null>` and `now?: () => number`
- Produces, on `PeerRuntime`: `statuses(): Record<string, RoomStatus>`

- [ ] **Step 1: Write the failing tests**
  - the same status over two ticks is sent once; a changed one is sent on the next tick.
  - an unchanged status is sent again once 60 minutes have passed since the last `ok`.
  - `status()` resolving null sends nothing.
  - losing `usage` counts as a change: `{ reviews: 3, usage: 1 }` then `{ reviews: 3 }` sends both.
  - `failed` is retried next tick; `unsupported` logs once and is not tried again until `start`.
  - a throwing `status()` is logged, and `onTick` still runs.
  - `statuses()` keeps the last good map through failed fetches and returns `{}` once that fetch is over 24 hours old.
- [ ] **Step 2: Run to verify they fail**
  Run: `cd apps/board && bun test src/__tests__/peer-runtime.test.ts`
  Expected: FAIL, `statuses` is not a function.
- [ ] **Step 3: Implement**, after the asks block in `runTick` and following its `asksSent` / `asksUnsupported` pattern.
- [ ] **Step 4: Run**
  Run: `bun test src/__tests__/peer-runtime.test.ts src/__tests__/peer-tick.test.ts && (cd ../.. && bun run board:typecheck)`
  Expected: PASS and a clean typecheck.
- [ ] **Step 5: Commit** `board: exchange room statuses on the peer tick`

### Task 4: The board works out its own status

**Files:**
- Create: `apps/board/src/peer/room.ts`
- Modify: `apps/board/src/server.ts` (the `makePeering` call, and `peerStatus` beside `peers` in the data payload), `apps/board/src/client/types.ts`
- Test: `apps/board/src/__tests__/peer-room.test.ts`

**Interfaces:**
- Consumes: `RoomLevel`, `RoomStatus` (Task 1); `usageLevel` from rt-client and `board.shareClaudeUsage` (Task 2); `PeeringHost.status`, `PeerRuntime.statuses()` (Task 3); existing `personApproved` (`view.ts`), `getReviewDisplayState`, `readReviewStates`, `readNudges`, `cache.peek()`, `peerUsername`
- Produces, in `room.ts`:
  - `reviewsOnPlate(i: { self: string; mrs: readonly BoardMR[]; reviews: Iterable<Pick<ReviewState, 'mrUrl' | 'status'>>; asks: readonly Pick<NudgeState, 'mrUrl' | 'kind' | 'handled'>[] }): number`
  - `levelForReviews(count: number): RoomLevel`
  - `ownStatus(i: { self: string | null; snapshot: Snapshot | null; now: number; count: (mrs: readonly BoardMR[]) => number; shareUsage: () => boolean; usage: () => Promise<RoomLevel | null> }): Promise<RoomStatus | null>`
- Produces, on `BoardData`: `peerStatus?: Record<string, RoomStatus>`

- [ ] **Step 1: Write the failing counting tests** (self is `ada`)
  - each source alone counts 1: a `queued` review, a `reviewing` review, an unhandled `review` ask, an unhandled `re-review` ask, an assigned reviewer who has not reviewed.
  - one MR in all of those sources counts 1.
  - not counted: `done`, `error` and `held` reviews; a handled ask; a `respond` ask; a draft; an MR `ada` wrote; an assigned MR `ada` approved, commented on or requested changes on.
  - the reviewer `Ada` matches self `ada`.
- [ ] **Step 2: Write the failing level and status tests**
  - `levelForReviews`: 0 is 4, 1 and 2 are 3, 3 and 4 are 2, 5 and 12 are 1.
  - `ownStatus` is null for a null `self`, a null snapshot, a snapshot with a `fetchError`, and one fetched over 24 hours ago.
  - an empty healthy snapshot is `{ reviews: 4 }`.
  - with sharing off, `usage` is never called and the result has no `usage` key.
  - with sharing on, level 2 gives `{ reviews: 4, usage: 2 }`; null or a rejected read gives `{ reviews: 4 }`.
- [ ] **Step 3: Run to verify they fail**
  Run: `cd apps/board && bun test src/__tests__/peer-room.test.ts`
  Expected: FAIL, module not found.
- [ ] **Step 4: Implement and wire.** `server.ts` passes `status: () => ownStatus(...)` with `usage` calling `usageLevel({ timeoutMs: 3_000, retryBudgetMs: 0 })`, reads the setting through `boardSetting`, and adds `peerStatus: peering.current()?.statuses()` to the payload. It never triggers an MR fetch.
- [ ] **Step 5: Run**
  Run: `bun test src/__tests__/peer-room.test.ts src/__tests__/server-asks.test.ts && (cd ../.. && bun run board:typecheck)`
  Expected: PASS and a clean typecheck.
- [ ] **Step 6: Commit** `board: report how much room this seat has`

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
- [ ] **Step 2: Open the PR and hand it to a live pr-usher if there is one.** Say in the body that merging redeploys the switchboard, that icons appear for a teammate only once their Mac runs the next release, and that older boards ignore the new field.
- [ ] **Step 3: After the merge,** confirm the relay serves `/healthz` with a 200 and that `/peers` answers with a `status` map for this board.
