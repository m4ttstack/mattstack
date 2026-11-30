# Ready for Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The board server can run a team's ready actions on an MR (all at once or one at a time) and filter rows by a configurable Ready signal.

**Architecture:** Two team/user settings (`board.ready`, `board.readyActions`) resolved per request like `board.turn`. A pure runner (`ready-actions.ts`) executes an ordered action list against three ports (clear draft, add labels, post to team channel); a `POST /ready` route wires the ports to the board's existing draft, label and Slack paths. The Ready filter replaces the `posted` Show item and reads labels, Slack posts and reviewers from the row.

**Tech Stack:** Bun, TypeScript, zod settings registry (`@mattstack/rt-client`), `@mattstack/glance` providers, `bun:test`.

**Spec:** `docs/superpowers/specs/2026-11-30-ready-for-review-design.md`

## Global Constraints

- `mr_ready` (MCP) and the daemon's `mr:action` stay unchanged.
- "Ready" is derived from the row; nothing stores a ready flag.
- Unset `board.ready` behaves exactly like today's Posted chip (`slackPost` only).
- Clear draft always runs first on "all"; if it fails nothing else runs; other actions never roll back.
- Every action is idempotent: already-not-draft is skipped, an MR already in Slack is linked, adding a label already present succeeds.
- Own MRs only, local requests only (same guards as `POST /draft`).
- Board gates run through the root scripts (`bun run board:test`, `bun run board:typecheck`), which build dependencies first as CI does. A single board test file runs from `apps/board` (`cd apps/board && bun test <file>`), where its preload loads. rt-client tests run from the repo root.
- `packages/glance` changes follow `packages/glance/AGENTS.md` (an added optional field is a minor version bump).
- UI (Settings, row menu, chip styling) is out of scope: built live with Matt afterwards. Only the label/hint strings the type change forces are touched here.

## Review Focus

1. A team whose `board.readyActions` lists `clearDraft` explicitly: it must not run twice on "all".
2. A label configured as `Ready-For-Review` and on the MR as `ready-for-review`: the Ready signal matches case-insensitively.
3. A stored view state that still has `posted` in its `off`/`ownOff` lists: it maps to `ready`, so a user's hidden chip stays hidden.
4. Running a single action (`which: 'label'`) on an MR still in draft: the label is added and draft is left alone.
5. Slack not configured or no review channel: the `slack` step fails with that reason while clear draft and label still report done.

---

### Task 1: Settings keys `board.ready` and `board.readyActions` (RT-628)

**Files:**
- Modify: `packages/rt-client/src/settings/registry-defs.ts` (next to `board.turn`, ~line 662)
- Modify: `packages/rt-client/src/settings/registry-schemas.ts` (next to `"board.turn"`, ~line 314)
- Modify: `packages/rt-client/src/settings/__tests__/schema-examples.ts` (~line 423)
- Modify: `packages/rt-client/src/settings/__tests__/registry.test.ts` (key list, ~line 382)
- Modify, if their tests fail on a new key: `apps/console/src/app/settings/testSchemas.ts`, `packages/settings-kit/src/__tests__/shapes.test.ts`, schema lock files

**Interfaces:**
- Produces: `READY_SIGNALS = ['label','slackPost','reviewers'] as const` and `READY_ACTION_KINDS = ['clearDraft','label','slack','reviewers','githubTeam','notifyPeers'] as const`, exported from rt-client (wherever `AUTHOR_SIGNALS` is imported from in `registry-schemas.ts`; follow that home).
- Value shapes:
  - `board.ready`: `{ signals?: ReadySignal[] }`, type `object`, scopes `["team","user"]`, merge `replace`, default `{ signals: ["slackPost"] }`.
  - `board.readyActions`: array of `{kind:'clearDraft'} | {kind:'label', names: string[]} | {kind:'slack'} | {kind:'reviewers', usernames: string[]} | {kind:'githubTeam', slug: string} | {kind:'notifyPeers'}`, type `array`, scopes `["team","user"]`, merge `replace`, default `[]`.
- Schema meta: `board.ready.signals` title "Counts as ready", labels `{label: "Ready label on the MR", slackPost: "Posted in the team channel", reviewers: "Reviewers assigned"}`. `board.readyActions` title "Ready actions"; each kind labelled `{clearDraft: "Clear draft", label: "Add label", slack: "Post to team channel", reviewers: "Assign reviewers", githubTeam: "Request a GitHub team", notifyPeers: "Notify mattstack teammates"}`.
- Descriptions (plain language): `board.ready` "Which signals put an MR in the board's Ready filter. Any one counts. Unset means a post in the team's Slack channel, as before." `board.readyActions` "What Set to ready does after clearing draft, in order. Each entry also shows in the row's Ready actions menu."

- [ ] **Step 1: Add schema-examples entries (the failing test)**

```ts
"board.ready": {
  good: [{}, { signals: [] }, { signals: ["label", "slackPost"] }],
  bad: [{ value: { signals: ["posted"] }, path: ["signals", 0] }],
},
"board.readyActions": {
  good: [[], [{ kind: "label", names: ["ready-for-review"] }, { kind: "slack" }]],
  bad: [
    { value: [{ kind: "label" }], path: [0, "names"] },
    { value: [{ kind: "label", names: [] }], path: [0, "names"] },
    { value: [{ kind: "shout" }], path: [0, "kind"] },
  ],
},
```
Add both keys to the `registry.test.ts` key list.

- [ ] **Step 2: Run to verify it fails**

Run: `bun test packages/rt-client/src/settings/__tests__/schema-examples.test.ts packages/rt-client/src/settings/__tests__/registry.test.ts`
Expected: FAIL (unknown keys).

- [ ] **Step 3: Add the defs and schemas.** `board.readyActions` is a `z.array(z.discriminatedUnion("kind", [...]))`; `label.names` and `reviewers.usernames` are `z.array(z.string().min(1)).min(1)`; `githubTeam.slug` is `z.string().min(1)`. The exact `path` the bad examples report depends on zod's discriminated-union errors; adjust the example path to what zod reports, not the schema.

- [ ] **Step 4: Run the rt-client settings tests**

Run: `bun test packages/rt-client/src/settings packages/settings-kit` and `bun run console:test`
Expected: PASS. Update any schema lock or console fixture the run names.

- [ ] **Step 5: Commit** `rt-client: add board.ready and board.readyActions settings`

---

### Task 2: Labels on PullRequest and BoardMR

**Files:**
- Modify: `packages/glance/src/types.ts` (`PullRequest`, near `assignees`, ~line 199)
- Modify: `packages/glance/src/GitLabProvider.ts` (MR GraphQL fragments ~lines 114 and 173, `GQL` MR type ~line 303, mapper ~line 531)
- Modify: `packages/glance/src/githubFill.ts` (query ~line 154, node type ~line 97, `toPullRequestFromNode` ~line 554)
- Modify: `packages/glance/src/MRDashboard.ts` (dashboard props: add `labels`)
- Test: the existing GitLab and GitHub mapper tests under `packages/glance/src/__tests__/` (find the ones asserting `assignees`)

**Interfaces:**
- Produces: `PullRequest.labels?: string[]` (doc: "Label names on the MR. Absent on a PullRequest built before this version."), and `labels: string[]` on the dashboard props, so `BoardMR.labels` is always an array (`mr.labels ?? []`).

- [ ] **Step 1: Failing tests.** In each provider's mapper test, add a node with labels `["ready-for-review","backend"]` and assert `pr.labels` equals them; a node with no labels maps to `[]`. In the dashboard props test, assert `labels` passes through and defaults to `[]`.
- [ ] **Step 2: Run to verify they fail.** `bun test packages/glance` (or the package's own script per its AGENTS.md). Expected: FAIL.
- [ ] **Step 3: Implement.** GitLab: `labels(first: 50) { nodes { title } }`, map `title`. GitHub: `labels(first: 50) { nodes { name } }`, map `name`.
- [ ] **Step 4: Run glance tests and board typecheck.** `bun test packages/glance`; `bun run board:typecheck`. Expected: PASS. Rebuild glance `dist/` if the board reads it (see `.claude/rules/workspace-packages.md`).
- [ ] **Step 5: Commit** `glance: carry MR labels on PullRequest and dashboard props`

---

### Task 3: Board readers for the ready settings

**Files:**
- Create: `apps/board/src/ready.ts`
- Create: `apps/board/src/ready-setting.ts`
- Modify: `apps/board/src/server.ts` (`/data.json` payload next to `turn: readTurnConfig()`, ~line 2794)
- Modify: `apps/board/src/client/types.ts` (next to `turn?: TurnConfig`, ~line 384)
- Test: `apps/board/src/__tests__/ready.test.ts`, `apps/board/src/__tests__/ready-setting.test.ts`

**Interfaces:**
- Consumes: Task 1's value shapes; Task 2's `BoardMR.labels`.
- Produces (in `ready.ts`):
  - `type ReadySignal = 'label' | 'slackPost' | 'reviewers'`
  - `type ReadyAction` (the Task 1 union) and `type ReadyActionKind = ReadyAction['kind']`
  - `interface ReadyConfig { signals: ReadySignal[]; labels: string[]; actions: ReadyAction[] }`
  - `const DEFAULT_READY: ReadyConfig = { signals: ['slackPost'], labels: [], actions: [] }`
  - `resolveReadyConfig(rawReady: unknown, rawActions: unknown): ReadyConfig`: unset or non-array `signals` gives `['slackPost']`; `[]` gives `[]`; unknown names dropped. Malformed action entries dropped. `labels` is every `label` action's `names`, flattened and de-duplicated.
  - `type ReadyRow = { labels?: string[]; reviews?: { reviewers?: unknown[] }; slack?: { posted?: boolean } | null }`
  - `readySignal(mr: ReadyRow, cfg: ReadyConfig): ReadySignal | null`: the first signal in `cfg.signals` order that matches. `label` matches when any MR label equals any `cfg.labels` entry, case-insensitive. `slackPost` is `!!mr.slack?.posted`. `reviewers` is `(mr.reviews?.reviewers?.length ?? 0) > 0`.
- Produces (in `ready-setting.ts`): `readReadyConfig(resolve: typeof getSetting = getSetting): ReadyConfig`, read per request, warns once and returns `DEFAULT_READY` on a throw; `resetReadyWarning()` test seam. Mirrors `turn-setting.ts`.
- `/data.json` gains `ready: readReadyConfig()`; client `ready?: ReadyConfig`, read as `data.ready ?? DEFAULT_READY`.

- [ ] **Step 1: Failing tests** in `ready.test.ts`:

```ts
test('unset ready is slack post only', () => {
  expect(resolveReadyConfig(undefined, undefined)).toEqual(DEFAULT_READY);
});
test('labels come from label actions', () => {
  const cfg = resolveReadyConfig({ signals: ['label'] }, [
    { kind: 'label', names: ['Ready-For-Review'] }, { kind: 'slack' }, { kind: 'label', names: ['ready-for-review'] },
  ]);
  expect(cfg.labels).toEqual(['Ready-For-Review']);
  expect(cfg.actions.map(a => a.kind)).toEqual(['label', 'slack', 'label']);
});
test('label signal matches case-insensitively', () => {
  const cfg = { signals: ['label'], labels: ['Ready-For-Review'], actions: [] } as ReadyConfig;
  expect(readySignal({ labels: ['ready-for-review'] }, cfg)).toBe('label');
});
test('first configured signal wins', () => {
  const cfg = { signals: ['reviewers', 'slackPost'], labels: [], actions: [] } as ReadyConfig;
  expect(readySignal({ slack: { posted: true }, reviews: { reviewers: [{}] } }, cfg)).toBe('reviewers');
});
test('empty signals means nothing is ready', () => {
  expect(readySignal({ slack: { posted: true } }, resolveReadyConfig({ signals: [] }, []))).toBeNull();
});
test('malformed action entries are dropped', () => {
  expect(resolveReadyConfig({}, [{ kind: 'label' }, { kind: 'slack' }, 'x']).actions).toEqual([{ kind: 'slack' }]);
});
```
In `ready-setting.test.ts`, the fake-resolver shape from `turn-setting.test.ts` (resolver keyed by `board.ready` / `board.readyActions`), a throwing resolver returning `DEFAULT_READY`, and `getDef('board.ready')!.default` equal to `{ signals: ['slackPost'] }`.

- [ ] **Step 2: Run to verify they fail.** `cd apps/board && bun test src/__tests__/ready.test.ts src/__tests__/ready-setting.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** `ready.ts`, `ready-setting.ts`, the payload field and the client type.
- [ ] **Step 4: Run tests and typecheck.** Same command, then `bun run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `board: read board.ready and board.readyActions`

---

### Task 4: Ready filter replaces the Posted Show item (BOARD-76)

**Files:**
- Modify: `apps/board/src/view.ts` (`ShowItem` ~line 17, `SHOW_ITEMS` ~28, `matchesShowItem` ~465, `filterByShow` ~492, `offeredShowItems` ~522, view state defaults ~922-981, `showItemsOf` ~1063)
- Modify: `apps/board/src/client/board/ShowChips.tsx`, `Controls.tsx`, `Board.tsx` (~1941 and every `matchesShowItem`/`filterByShow` call), `deep-link.ts`
- Test: `apps/board/src/__tests__/view.test.ts`, `apps/board/src/client/board/__tests__/` (any test naming `posted`)

**Interfaces:**
- Consumes: `ReadyConfig`, `readySignal` from Task 3.
- Produces: `ShowItem = 'ready' | 'notPosted' | 'authorTurn' | 'myDrafts' | 'mine'` (`'posted'` renamed to `'ready'`). `matchesShowItem(mr, item, cfg: TurnConfig, seat, ready: ReadyConfig = DEFAULT_READY)`; `filterByShow(mrs, off, offered, cfg, seat, ready = DEFAULT_READY)`; `counts.ready` replaces `counts.posted`. `offeredShowItems` offers `ready` when Slack is enabled or `ready.signals` contains anything but `slackPost`; it gains a `ready?: ReadyConfig` field in its options.
- Copy: label "Ready"; hint "Ready for review: <signals joined with ' or '>." using the Task 1 signal labels in lower case (for example "Ready for review: posted in #team-mrs."). With `DEFAULT_READY` and a known channel, the hint keeps today's wording ("Posted to the team Slack channel.").

- [ ] **Step 1: Failing tests** in `view.test.ts`: `matchesShowItem` with `item: 'ready'` and a label config matches a labelled row and not an unlabelled one; with `DEFAULT_READY` it equals today's `posted` behaviour on the existing fixtures (port each existing `posted` assertion to `ready`); `showItemsOf({ off: ['posted', 'myDrafts'] })` returns `off` as `['ready', 'myDrafts']`; `offeredShowItems({ slackEnabled: false, ready: labelCfg, ... })` includes `ready`.
- [ ] **Step 2: Run to verify they fail.** `cd apps/board && bun test src/__tests__/view.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the rename, legacy mapping in `showItemsOf` (and the default `off` lists), the new parameter threaded from `data.ready ?? DEFAULT_READY` in `Board.tsx` and `deep-link.ts`, and the label/hint copy.
- [ ] **Step 4: Run the board suite and typecheck.** `bun run board:test && bun run board:typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `board: Ready filter reads board.ready`

---

### Task 5: Ready actions runner (BOARD-75, pure part)

**Files:**
- Create: `apps/board/src/ready-actions.ts`
- Test: `apps/board/src/__tests__/ready-actions.test.ts`

**Interfaces:**
- Consumes: `ReadyAction`, `ReadyActionKind` from Task 3.
- Produces:
  - `type StepOutcome = { ok: true; note?: string } | { ok: false; error: string }`
  - `interface ReadyPorts { clearDraft(): Promise<StepOutcome>; addLabels(names: string[]): Promise<StepOutcome>; postTeam(): Promise<StepOutcome> }`
  - `interface StepResult { kind: ReadyActionKind; status: 'done' | 'skipped' | 'failed'; note?: string }`
  - `runReadyActions(input: { actions: ReadyAction[]; which: 'all' | ReadyActionKind; isDraft: boolean; ports: ReadyPorts }): Promise<StepResult[]>`
  - `class UnknownReadyAction extends Error` thrown when `which` is a kind the team has not configured (`clearDraft` is always available).
- Rules:
  - `all`: `clearDraft` first, then `actions` in order with any `clearDraft` entries removed.
  - `clearDraft` on a non-draft: `skipped`, note `not a draft`. If it fails, every later step is `skipped`, note `draft not cleared`.
  - `reviewers`, `githubTeam`, `notifyPeers`: `skipped`, note `not available yet`.
  - Two `label` entries run as two steps (each idempotent on the forge).
  - A port that throws counts as `failed` with the error message; later steps still run.

- [ ] **Step 1: Failing tests** (fake ports recording calls):

```ts
test('all clears draft first and never twice', async () => {
  const p = fakePorts();
  const steps = await runReadyActions({ actions: [{ kind: 'slack' }, { kind: 'clearDraft' }], which: 'all', isDraft: true, ports: p.ports });
  expect(p.calls).toEqual(['clearDraft', 'postTeam']);
  expect(steps.map(s => [s.kind, s.status])).toEqual([['clearDraft', 'done'], ['slack', 'done']]);
});
test('a failed clear draft stops the rest', async () => {
  const p = fakePorts({ clearDraft: { ok: false, error: 'forge said no' } });
  const steps = await runReadyActions({ actions: [{ kind: 'label', names: ['r'] }], which: 'all', isDraft: true, ports: p.ports });
  expect(p.calls).toEqual(['clearDraft']);
  expect(steps[1]).toEqual({ kind: 'label', status: 'skipped', note: 'draft not cleared' });
});
test('one action leaves draft alone', async () => {
  const p = fakePorts();
  await runReadyActions({ actions: [{ kind: 'label', names: ['r'] }], which: 'label', isDraft: true, ports: p.ports });
  expect(p.calls).toEqual(['addLabels:r']);
});
test('later actions run after one fails', async () => {
  const p = fakePorts({ addLabels: new Error('boom') });
  const steps = await runReadyActions({ actions: [{ kind: 'label', names: ['r'] }, { kind: 'slack' }], which: 'all', isDraft: false, ports: p.ports });
  expect(steps.map(s => s.status)).toEqual(['skipped', 'failed', 'done']);
});
test('unconfigured action is refused', async () => {
  await expect(runReadyActions({ actions: [], which: 'slack', isDraft: false, ports: fakePorts().ports })).rejects.toBeInstanceOf(UnknownReadyAction);
});
test('not-yet actions are skipped', async () => {
  const steps = await runReadyActions({ actions: [{ kind: 'notifyPeers' }], which: 'all', isDraft: false, ports: fakePorts().ports });
  expect(steps[1]).toEqual({ kind: 'notifyPeers', status: 'skipped', note: 'not available yet' });
});
```

- [ ] **Step 2: Run to verify they fail.** `cd apps/board && bun test src/__tests__/ready-actions.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `ready-actions.ts`. It imports nothing from `server.ts`, the UI or Slack.
- [ ] **Step 4: Run.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** `board: add ready actions runner`

---

### Task 6: `POST /ready` route and label writes (BOARD-75, wiring; replaces RT-629)

The daemon already adds labels on both forges through `mr:update` (`addLabels`), and glance's GitLab provider has `addPullRequestLabels`, so no daemon change is needed.

**Files:**
- Modify: `apps/board/src/forge-writes.ts` (label writes beside `githubSetDraft` / `gitlabSetDraft`)
- Modify: `apps/board/src/server.ts` (extract the `/draft` branch body into a reusable function; add `case '/ready':` beside `case '/draft':` ~line 4025)
- Test: `apps/board/src/__tests__/forge-writes.test.ts`, new `apps/board/src/__tests__/server-ready.test.ts` (harness from `server-slack-post-channel.test.ts` and the `/draft` tests)

**Interfaces:**
- Consumes: `runReadyActions`, `ReadyPorts`, `StepOutcome`, `UnknownReadyAction` (Task 5); `readReadyConfig` (Task 3); existing `postReviewRequest`, `channelForMR`, `githubSetDraft`, `gitlabSetDraft`, `requireOwnMr`, `NO_REVIEW_CHANNEL`.
- Produces:
  - `githubAddLabels(repoName: string, iid: number, labels: string[], command: Command = rtCommand): Promise<GithubWriteResult>` sending `mr:update` with `{ repoName, iid, addLabels: labels }` (check the `mr:update` payload type in rt-client `commands.ts` for the exact field names).
  - `gitlabAddLabels(provider: Source<Pick<GitLabProvider,'addPullRequestLabels'>>, path: string, iid: number, labels: string[], onError?): Promise<Written<'done' | 'failed'>>`
  - `setDraftFor(mr: BoardMR, draft: boolean): Promise<StepOutcome>` in `server.ts`, used by both `/draft` and `/ready`.
  - Route `POST /ready`, body `{ mrUrl: string; iid: number; action?: ReadyActionKind }` (absent means `all`). Guards exactly as `/draft`. Ports: `clearDraft` is `setDraftFor(mr, false)`; `addLabels` picks GitHub or GitLab like `/draft`; `postTeam` calls `postReviewRequest(slackToken, [mr], channelForMR(config, mr), null)`, mapping `linked` to `{ ok: true, note: 'already in slack' }`, `posted` to `{ ok: true }`, `failed` to `{ ok: false, error }`, no token to `{ ok: false, error: 'slack not configured' }`, no channel to `{ ok: false, error: NO_REVIEW_CHANNEL }`. Reply `200 { ok: true, steps: StepResult[] }`; `UnknownReadyAction` replies `400`. Ends with `cache.invalidate()`.

- [ ] **Step 1: Failing tests.**
  - `forge-writes.test.ts`: `githubAddLabels('remote:x', 7, ['r'], f.command)` records `['mr:update', { repoName: 'remote:x', iid: 7, addLabels: ['r'] }, { timeoutMs: FORGE_WRITE_TIMEOUT_MS }]`; `gitlabAddLabels` calls `addPullRequestLabels('g/p', 7, ['r'])` and maps a throw to `failed`.
  - `server-ready.test.ts`: a draft own MR, actions `[label r, slack]` returns steps `clearDraft done, label done, slack done` and posts once; the same MR already in Slack returns `slack done` with note `already in slack` and no post; no Slack token returns `slack failed: slack not configured` with the other steps done; `action: 'slack'` on a team with no `slack` action returns 400; someone else's MR is refused like `/draft`; `/draft` tests still pass unchanged.
- [ ] **Step 2: Run to verify they fail.** `cd apps/board && bun test src/__tests__/forge-writes.test.ts src/__tests__/server-ready.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the two writes, `setDraftFor`, and the route.
- [ ] **Step 4: Run the board suite and typecheck.** `bun run board:test && bun run board:typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `board: POST /ready runs a team's ready actions`
