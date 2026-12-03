# Ready as One Function Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the two board code settings `board.code.ready` and `board.code.readyActions` with one, `board.code.ready`, whose function returns a `ReadyConfig` `{ ready, actions }`.

**Architecture:** The function's result splits back into the row's existing `RowCode.ready` and `RowCode.plan`, so the board client and the row menu read what they read today. The runner (both its batch `evaluate` and its click-time `runOne`), the Set to ready path, the preview, conversion, the settings registry and the console's three Team code rows change around that one key.

**Tech Stack:** TypeScript, Bun tests (board, rt-client, code-settings, rt), Vitest (console), QuickJS sandbox (`@mattstack/code-settings`).

**Spec:** `docs/superpowers/specs/2026-12-01-code-settings-design.md` (The board three, Failure, Moving existing teams over, Decisions).

## Global Constraints

- The key stays `board.code.ready`; `board.code.readyActions` is removed from the registry, the board, rt-client, conversion and the console. No alias.
- `ReadyConfig` is `{ ready: string | null; actions: ReadyPlan }`, a global type in `apps/board/src/code/api.d.ts` beside `ReadyPlan`, with a doc comment on each field. The board's existing `interface ReadyConfig` in `apps/board/src/ready.ts` (the old settings' resolved rules) is renamed `ReadyRules` in Task 1, with `resolveReadyConfig` renamed `resolveReadyRules`, so one name means one shape.
- `CODE_API_VERSION` stays 1: no team can hold saved code before signed org data (layout 6) ships, so no saved `readyActions` code exists. This plan's PR must merge before signed data plan 5's PR (layout 6). If it cannot, stop and ask Matt whether to bump the version instead.
- Which old value `board.code.ready` gives, in both `evaluate` and `runOne`:
  - The team has no running code for it (no file, unsigned org, held scope, incomplete pair): the old settings' ready reason and plan, as today.
  - The team's code failed (threw, timed out, memory, wrong shape, a sandbox that did not start) and inside the five-minute failure window after it: in `evaluate`, the old settings' ready reason and an empty plan, with the existing warning; in `runOne`, `{ ok: false }` with the failure's message, and the Set to ready click still clears draft, runs none of the team's actions and answers why (`/ready`'s `skipped`).
  - Saved code that no longer type-checks only warns owners, as today: its result still applies.
- After any change to `api.d.ts` or a default, run `bun run gen:code-texts` and commit the generated files.
- Targeted tests only locally; CI runs the full suites. `bun test` does not typecheck: each task ends with the typecheck it names. No em dashes in copy or docs.
- The tree does not typecheck between the start of Task 1 and the end of Task 2 (the board still names the removed key). The board typechecks again at the end of Task 2; the root `tsc` and `commands/__tests__/settings-code.test.ts` stay red until Task 3 (`commands/settings-code.ts` still types `from: string`).

## Review Focus

- Clicking Set to ready while the team's ready code is failing, or inside its five-minute window: the draft is cleared, none of the team's actions run (not the old `board.readyActions` plan), and the click answers why.
- A team function returning a well-formed `ready` with one unknown action kind: the whole result is the wrong shape, so the key gives the old ready reason and no actions, with a `shape` warning; never a partial plan.
- A function that returns the old `string | null` shape (code written for plan 1's `board.code.ready`): wrong shape, with a warning naming `ReadyConfig`.
- `ready: ''` or whitespace with actions: reads as not ready, actions kept.
- Preview on an edit that changes only `actions`: the row is listed as changed, its before and after showing the action lists.

---

### Task 1: The type, the default, the registry row, and the old name freed

**Files:**
- Modify: `apps/board/src/code/api.d.ts` (add `ReadyConfig` after `ReadyPlan`)
- Modify: `apps/board/src/code/defaults/ready.ts`; delete `apps/board/src/code/defaults/readyActions.ts`
- Modify: `apps/board/src/code/types.ts` (`CodeKey` and `CODE_KEYS` lose `board.code.readyActions`; `board.code.ready` returns `'ReadyConfig'`; the "four" comments say three)
- Rename: `ReadyConfig` to `ReadyRules` and `resolveReadyConfig` to `resolveReadyRules` in `apps/board/src/ready.ts`, `apps/board/src/code/legacy.ts`, `apps/board/src/code/attach.ts` and their tests (`ready.test.ts`, `ready-mark.test.tsx`)
- Modify: `packages/rt-client/src/settings/registry-defs.ts` (remove the `board.code.readyActions` row; `board.code.ready` gets `returns: "ReadyConfig"` and a description naming both the reason and the actions)
- Regenerate: `bun run gen:code-texts`; rebuild rt-client (`bun run build` in `packages/rt-client`)
- Test: `apps/board/src/code/defaults.test.ts`, `packages/rt-client/src/settings/__tests__/code.test.ts` (the "four board keys" pin at line 55), `packages/rt-client/src/settings/__tests__/registry.test.ts` (the exact key list at line 386), `packages/code-settings/src/no-stale-code-texts.test.ts`

**Interfaces:**
- Produces: global `type ReadyConfig = { ready: string | null; actions: ReadyPlan }`; `CodeKey = 'board.code.ready' | 'board.code.authorTurn' | 'board.code.reviewerTurn'`; `ReadyRules` and `resolveReadyRules(ready: unknown, actions: unknown): ReadyRules` (renames only).

- [ ] **Step 1: Write the failing tests.** In `defaults.test.ts`, the default `ready` gives `{ ready: code.ready, actions: code.plan }` of `legacyRowCode` over the existing fixture rows. In `code.test.ts`, the pin reads three board keys, with `board.code.ready` returning `'ReadyConfig'` and no `board.code.readyActions`; `registry.test.ts`'s exact key list drops `board.code.readyActions`, and its test name's suite-key count goes from 123 to 122.
- [ ] **Step 2: Run them to see them fail.** `cd apps/board && bun test src/code/defaults.test.ts`; from the repo root, `bun test packages/rt-client/src/settings/__tests__/code.test.ts packages/rt-client/src/settings/__tests__/registry.test.ts`.
- [ ] **Step 3: Implement.** The default returns `{ ready: mr.slack.posted ? 'posted in Slack' : null, actions: [] }`; its header comment lists the action kinds (moved from the deleted `readyActions.ts`). Do the rename.
- [ ] **Step 4: Regenerate the texts and rebuild rt-client.**
- [ ] **Step 5: Run the tests to see them pass**, plus `packages/code-settings/src/no-stale-code-texts.test.ts` and `apps/board/src/code/api.test.ts`.
- [ ] **Step 6: Commit.**

### Task 2: The board and conversion run one ready function

**Files:**
- Modify: `apps/board/src/code/runner.ts` (`FIELD`, `VALIDATE`, the failure rules in `evaluate` and `runOne`, the convert-notice count)
- Modify: `apps/board/src/code/attach.ts` (`readyPlanFor` asks for `board.code.ready` and returns its `actions`; the team-code check for `readyCanMatch`), `apps/board/src/code/preview.ts`
- Modify: `packages/code-settings/src/convert.ts` (`generateReady(raw, actions)` writes one function returning `{ ready, actions }`; remove `generateReadyActions`; `CONVERSIONS` has three rows, and `from` becomes `string[]` on every row, `['board.ready', 'board.readyActions']` on the ready row)
- Modify: `apps/board/src/client/board/CodeWarnings.tsx` (drop the `readyActions` label)
- Test: `apps/board/src/code/runner.test.ts`, `apps/board/src/code/payload.test.ts` (pins `'board.code.readyActions'` at lines 34 and 314), `apps/board/src/code/preview.test.ts`, `apps/board/src/code/convert-equality.test.ts`, `packages/code-settings/src/convert.test.ts`, `apps/board/src/client/board/__tests__/code-warnings-dom.test.tsx`

**Interfaces:**
- Consumes: `ReadyConfig`, `CodeKey`, `resolveReadyRules` (Task 1).
- Produces: in `runner.ts`, `fill(key: CodeKey, value: unknown): Partial<RowCode>` and `read(key: CodeKey, code: RowCode): unknown` replace `FIELD` (`board.code.ready` fills `{ ready, plan }` and reads `{ ready, actions: plan }`); `convert-equality.test.ts` uses `read`. In `convert.ts`, `generateReady(raw: unknown, actions: unknown): string | null` returns source whose default export is `(mr: CodeMR, ctx: CodeCtx): ReadyConfig`, or null when both old values work as the default; `CONVERSIONS: readonly { key: CodeKey; from: string[]; generate: (old: OldBoardSettings) => string | null }[]`.

- [ ] **Step 1: Write the failing tests.**
  - Runner: a valid `ReadyConfig` fills both fields; `{ ready: 'x', actions: [{ kind: 'nope' }] }` gives the old ready reason, `plan: []` and a `shape` warning whose message names `ReadyConfig`; a bare string does the same; `{ ready: '  ', actions: [{ kind: 'slack' }] }` gives `ready: null` and the plan; a throwing function gives the old ready reason and `plan: []`; with no team code, the old reason and the old plan.
  - `runOne`: inside the failure window, and when the sandbox did not start, `board.code.ready` answers `{ ok: false }` with the failure's message.
  - `payload.test.ts`: `readyPlanFor` asks for `board.code.ready` and returns the result's `actions`; a click-time failure answers `{ ok: false, message }` and runs nothing.
  - Preview: an actions-only change lists the row with `before` and `after` as `{ ready, actions }`.
  - Conversion: a team with a label rule and `[clearDraft, slack]` actions gets one file that type-checks against `ReadyConfig` and, in `convert-equality.test.ts`, matches `legacyRowCode`'s `{ ready, plan }` over the fixtures; default ready with non-default actions still gets a file; both default gives null.
  - Banner: no `ready actions` label is drawn.
- [ ] **Step 2: Run them to see them fail.** `cd apps/board && bun test src/code src/client/board/__tests__/code-warnings-dom.test.tsx`; from the repo root, `bun test packages/code-settings/src/convert.test.ts`.
- [ ] **Step 3: Implement.** `VALIDATE['board.code.ready']` accepts a plain object with exactly `ready` (string or null, blank to null, capped by `capReadyReason`) and `actions` (an array every entry of which passes `toAction`). Apply the Global Constraints' rules in `evaluate` and `runOne`; the `runOne` rule holds for every key (production only calls it for `board.code.ready`). `readyCanMatch` is true when the team has running code for `board.code.ready`, as today. The convert notice counts `board.code.ready` once.
- [ ] **Step 4: Run them to see them pass**, plus `src/__tests__/server-ready.test.ts` and `src/__tests__/fixture-mode.test.ts` in `apps/board`.
- [ ] **Step 5: Typecheck and grep.** `bun run board:typecheck`; `git grep -n "code\.readyActions"` lists only spec, plan, console files (Task 4), rt-client's `REPLACED_BY` and the command (Task 3), and `.claude/rules/code-settings.md` and `apps/board/AGENTS.md` (Task 5).
- [ ] **Step 6: Commit.**

### Task 3: rt-client and the convert command

**Files:**
- Modify: `packages/rt-client/src/settings/code.ts` (only `REPLACED_BY`: `board.ready` and `board.readyActions` both map to `["board.code.ready"]`)
- Modify: `commands/settings-code.ts` (`from` is `string[]`: the text lines join it with " and " (`from board.ready and board.readyActions`, `board.ready and board.readyActions work as the built-in function`); the `--json` envelope carries `from` as an array on every row)
- Test: `packages/rt-client/src/settings/__tests__/code.test.ts` (the `codeReplacing` cases), `commands/__tests__/settings-code.test.ts` (its verbatim envelope)

**Interfaces:**
- Consumes: `CONVERSIONS` (Task 2).

- [ ] **Step 1: Write the failing tests.** `codeReplacing('board.readyActions', team)` is `['board.code.ready']` once the team has running ready code. The command's text and `--json` output for a team with both old ready keys set shows one ready row `from: ["board.ready", "board.readyActions"]` and the two turn rows with `from: ["board.turn"]`.
- [ ] **Step 2: Run them to see them fail.** From the repo root: `bun test packages/rt-client/src/settings/__tests__/code.test.ts commands/__tests__/settings-code.test.ts`.
- [ ] **Step 3: Implement**, then rebuild rt-client (`bun run build` in `packages/rt-client`).
- [ ] **Step 4: Run them to see them pass**; `bunx tsc --noEmit -p tsconfig.json` at the root is clean.
- [ ] **Step 5: Commit.**

### Task 4: The console shows three Team code rows

**Files:**
- Modify: `apps/console/src/app/settings/code/CodeSettingPanel.tsx` (`answerText` for `board.code.ready` reads a `ReadyConfig`), `fixtures.ts`, `CodeSettingPanel.stories.tsx`, `fixture-api.d.ts.txt` (add `ReadyConfig`, matching `api.d.ts`), `apps/console/src/server/fixtures/design/codeBoard.ts`
- Modify: `apps/console/src/server/code-bundle-probe.ts` (its `board.code.ready` probe source and types stub return `ReadyConfig`)
- Test: `apps/console/src/app/settings/code/CodeSettingPanel.test.tsx`, `apps/console/src/server/codeSettings.test.ts` (its `VALID_TS`, types stub, the list's three keys, and "names the old key a saved function replaces", which now also expects `board.readyActions`), `apps/console/src/server/codeBundle.test.ts`

**Interfaces:**
- Consumes: the registry (Task 1) through `GET /api/settings/code`, the preview shape (Task 2), `REPLACED_BY` (Task 3).

- [ ] **Step 1: Write the failing tests.** `answerText('board.code.ready', { ready: null, actions: [] })` is `not ready`; `{ ready: 'posted', actions: [{ kind: 'label' }, { kind: 'slack' }] }` is `Ready: posted; then label, slack`; `{ ready: null, actions: [{ kind: 'slack' }] }` is `not ready; then slack`. The list route returns three keys, and after a ready save `replaced` is `{ 'board.ready': ['board.code.ready'], 'board.readyActions': ['board.code.ready'] }`.
- [ ] **Step 2: Run them to see them fail.** `cd apps/console && bunx vitest run src/app/settings/code src/server/codeSettings.test.ts src/server/codeBundle.test.ts`
- [ ] **Step 3: Implement**, then look at the three rows and the Preview tab in Storybook (Settings / Code setting) in light and dark.
- [ ] **Step 4: Run them to see them pass**; `bunx tsc --noEmit -p tsconfig.json` in `apps/console` is clean.
- [ ] **Step 5: Commit.**

### Task 5: Docs

**Files:**
- Modify: `.claude/rules/code-settings.md` (the board owns three), the root `AGENTS.md` rules index row (line 21, "the board's four keys"), `apps/board/AGENTS.md` (Team code), `apps/console/AGENTS.md` (Team code), `apps/board/src/client/types.ts` and `apps/board/src/code/legacy.ts` comments that say four, `docs/superpowers/specs/2026-12-02-code-editor-design.md` (move the Next line to Built)

- [ ] **Step 1: Update each to the three keys and the `ReadyConfig` shape.**
- [ ] **Step 2: Run** `bun test lib/__tests__/no-agent-docs-bloat.test.ts` from the repo root; `git grep -n "code\.readyActions"` lists only spec and plan files.
- [ ] **Step 3: Commit.**
