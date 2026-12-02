# Ready as One Function Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the two board code settings `board.code.ready` and `board.code.readyActions` with one, `board.code.ready`, whose function returns a `ReadyConfig` `{ ready, actions }`.

**Architecture:** The function's result splits back into the row's existing `RowCode.ready` and `RowCode.plan`, so the board client, the Set to ready flow and the row menu read what they read today. The runner, legacy fallback, preview, conversion, the settings registry and the console's three Team code rows change around that one key.

**Tech Stack:** TypeScript, Bun tests (board, rt-client, rt), Vitest (console), QuickJS sandbox (`@mattstack/code-settings`).

**Spec:** `docs/superpowers/specs/2026-12-01-code-settings-design.md` (The board three, Failure, Moving existing teams over, Decisions).

## Global Constraints

- The key stays `board.code.ready`; `board.code.readyActions` is removed from the registry, the board, rt-client, conversion and the console. No alias.
- `ReadyConfig` is `{ ready: string | null; actions: ReadyPlan }`, declared in `apps/board/src/code/api.d.ts` beside `ReadyPlan`, with a doc comment on each field.
- `CODE_API_VERSION` stays 1: no team can hold saved code before signed org data (layout 6) ships, so no saved `readyActions` code exists. This plan's PR must merge before signed data plan 5's PR (layout 6). If it cannot, stop and ask Matt whether to bump the version instead.
- A `ready` failure gives the old settings' ready reason, an empty plan, and the existing warning (spec, Failure).
- After any change to `api.d.ts` or a default, run `bun run gen:code-texts` and commit the generated files.
- Targeted tests only locally; CI runs the full suites. No em dashes in copy or docs.

## Review Focus

- A team function returning a well-formed `ready` with one unknown action kind: the whole result is the wrong shape, so the key falls back (old ready reason, no actions) with a `shape` warning; it never runs a partial plan.
- `ready: ''` or whitespace with actions: reads as not ready, actions kept.
- A function that returns the old `string | null` shape (code written for plan 1's `board.code.ready`): wrong shape, falls back with a warning naming `ReadyConfig`.
- Preview on an edit that changes only `actions`: the row is listed as changed, its before and after showing the action lists.
- The old `board.readyActions` row's "replaced by team code" note names `board.code.ready`.

---

### Task 1: The type, the default and the registry row

**Files:**
- Modify: `apps/board/src/code/api.d.ts` (add `ReadyConfig` after `ReadyPlan`)
- Modify: `apps/board/src/code/defaults/ready.ts`; delete `apps/board/src/code/defaults/readyActions.ts`
- Modify: `apps/board/src/code/types.ts` (`CodeKey` and `CODE_KEYS` lose `board.code.readyActions`; `board.code.ready` returns `'ReadyConfig'`)
- Modify: `packages/rt-client/src/settings/registry-defs.ts` (remove the `board.code.readyActions` row; `board.code.ready`'s `returns: "ReadyConfig"` and description), `packages/rt-client/src/settings/schema.lock.json`
- Regenerate: `bun run gen:code-texts` (the board's `api-text.generated.ts`, `defaults-text.generated.ts`, and the code-settings libs)
- Test: `apps/board/src/code/defaults.test.ts`, `apps/board/src/code/api.test.ts`, `packages/rt-client/src/settings/__tests__/registry.test.ts`

**Interfaces:**
- Produces: `type ReadyConfig = { ready: string | null; actions: ReadyPlan }`; `CodeKey = 'board.code.ready' | 'board.code.authorTurn' | 'board.code.reviewerTurn'`.

- [ ] **Step 1: Write the failing tests.** In `defaults.test.ts`, the default `ready` matches `legacyRowCode` row for row as `{ ready: code.ready, actions: code.plan }` over the existing fixture rows. In `registry.test.ts`, `getDef('board.code.readyActions')` is undefined and `getDef('board.code.ready').code.returns` is `'ReadyConfig'`.
- [ ] **Step 2: Run them to see them fail.** `cd apps/board && bun test src/code/defaults.test.ts`; `bun test packages/rt-client/src/settings/__tests__/registry.test.ts` from the repo root.
- [ ] **Step 3: Implement.** The default returns `{ ready: mr.slack.posted ? 'posted in Slack' : null, actions: [] }`; its header comment lists the action kinds (moved from the deleted `readyActions.ts`).
- [ ] **Step 4: Regenerate the texts** (`bun run gen:code-texts`) and rebuild rt-client (`bun run build` in `packages/rt-client`).
- [ ] **Step 5: Run the tests to see them pass**, plus `apps/board/src/code/api.test.ts` and `no-stale-code-texts.test.ts`.
- [ ] **Step 6: Commit.**

### Task 2: The board runs, checks, falls back and previews one ready function

**Files:**
- Modify: `apps/board/src/code/runner.ts` (`FIELD`, `VALIDATE`, the failure fallback, the convert check), `apps/board/src/code/attach.ts`, `apps/board/src/code/preview.ts`, `apps/board/src/code/legacy.ts` (only if its helpers need a `ReadyConfig` view)
- Modify: `apps/board/src/client/board/CodeWarnings.tsx` (drop the `readyActions` label)
- Test: `apps/board/src/code/runner.test.ts`, `attach.test.ts`, `preview.test.ts`, `apps/board/src/client/board/__tests__/code-warnings-dom.test.tsx`

**Interfaces:**
- Consumes: `ReadyConfig`, `CodeKey` (Task 1).
- Produces: `fill(key: CodeKey, value: unknown): Partial<RowCode>` and `read(key: CodeKey, code: RowCode): unknown` in `runner.ts`, replacing `FIELD`. `board.code.ready` fills `{ ready, plan }` and reads `{ ready, actions: plan }`.

- [ ] **Step 1: Write the failing tests.** Runner: a valid `ReadyConfig` fills both fields; `{ ready: 'x', actions: [{ kind: 'nope' }] }` falls back with a `shape` warning whose message names `ReadyConfig`; a bare string falls back the same way; `{ ready: '  ', actions: [{ kind: 'slack' }] }` gives `ready: null` and the plan. Fallback: a throwing function gives the legacy ready reason and `plan: []`. Preview: an actions-only change lists the row with `before`/`after` as `{ ready, actions }`. Banner test: no `ready actions` label is drawn.
- [ ] **Step 2: Run them to see them fail.** `cd apps/board && bun test src/code src/client/board/__tests__/code-warnings-dom.test.tsx`
- [ ] **Step 3: Implement.** `VALIDATE['board.code.ready']` checks a plain object with exactly `ready` (string or null, blank to null, capped by `capReadyReason`) and `actions` (an array every entry of which passes `toAction`). The fallback for `board.code.ready` keeps the legacy `ready` and sets `plan: []`. `readyCanMatch` is true when the team has code for `board.code.ready`, as today. The convert warning counts `board.code.ready` once.
- [ ] **Step 4: Run them to see them pass**, plus `src/__tests__/server-ready.test.ts` and `src/__tests__/fixture-mode.test.ts`.
- [ ] **Step 5: Commit.**

### Task 3: rt-client and conversion write one ready function

**Files:**
- Modify: `packages/rt-client/src/settings/code.ts` (`REPLACED_BY`: `board.ready` and `board.readyActions` both map to `["board.code.ready"]`; the code-key list)
- Modify: `packages/code-settings/src/convert.ts` (`generateReady(raw, actions)` writes one function returning `{ ready, actions }`; remove `generateReadyActions`; `CONVERSIONS` has three rows, the ready row `from: ['board.ready', 'board.readyActions']`)
- Modify: `commands/settings-code.ts` (output names three keys)
- Test: `packages/code-settings/src/convert.test.ts`, `packages/rt-client/src/settings/__tests__/code.test.ts` (or the file that pins `codeReplacing`), `apps/board/src/code/convert-equality.test.ts`, `commands/__tests__/settings-code*.test.ts`

**Interfaces:**
- Consumes: `ReadyConfig` (Task 1).
- Produces: `generateReady(raw: unknown, actions: unknown): string | null` returning source whose default export is `(mr: CodeMR, ctx: CodeCtx): ReadyConfig`, or null when both old values work as the default.

- [ ] **Step 1: Write the failing tests.** Convert: a team with a label rule and `[clearDraft, slack]` actions gets one file that type-checks against `ReadyConfig` and, run in the sandbox over the equality fixtures, matches `legacyRowCode`'s `{ ready, plan }`; a team with default ready and non-default actions still gets a file; both default gives null. `codeReplacing('board.readyActions', team)` is `['board.code.ready']` once the team has ready code.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** Rebuild rt-client after (`bun run build` in `packages/rt-client`).
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit.**

### Task 4: The console shows three Team code rows and reads the new preview

**Files:**
- Modify: `apps/console/src/app/settings/code/CodeSettingPanel.tsx` (`answerText` for `board.code.ready` reads a `ReadyConfig`), `fixtures.ts`, `CodeSettingPanel.stories.tsx`, `apps/console/src/server/fixtures/design/codeBoard.ts`
- Test: `apps/console/src/app/settings/code/CodeSettingPanel.test.tsx`, `apps/console/src/server/codeSettings.test.ts`

**Interfaces:**
- Consumes: the registry (Task 1) through `GET /api/settings/code`, the preview shape (Task 2).

- [ ] **Step 1: Write the failing tests.** `answerText('board.code.ready', { ready: null, actions: [] })` is `not ready`; `{ ready: 'posted', actions: [{ kind: 'label' }, { kind: 'slack' }] }` is `Ready: posted; then label, slack`; `{ ready: null, actions: [{ kind: 'slack' }] }` is `not ready; then slack`. The list route returns three keys.
- [ ] **Step 2: Run them to see them fail.** `cd apps/console && bunx vitest run src/app/settings/code src/server/codeSettings.test.ts`
- [ ] **Step 3: Implement**, then look at the Preview tab and the three rows in Storybook (Settings / Code setting) in light and dark.
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit.**

### Task 5: Docs

**Files:**
- Modify: `.claude/rules/code-settings.md` (the board owns three), `apps/board/AGENTS.md` (Team code), `apps/console/AGENTS.md` (Team code), `docs/superpowers/specs/2026-12-02-code-editor-design.md` (move the Next line to Built)

- [ ] **Step 1: Update each to the three keys and the `ReadyConfig` shape.**
- [ ] **Step 2: Run** `bun test lib/__tests__/no-agent-docs-bloat.test.ts` from the repo root.
- [ ] **Step 3: Commit.**
