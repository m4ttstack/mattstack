# Code settings 1: the board four, implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a general code setting type and move board ready, ready actions, author turn and reviewer turn onto it, run in a QuickJS sandbox on the board server, with the console's save, check and preview backend.

**Architecture:** A private package `@mattstack/code-settings` holds the sandbox (`/sandbox`, QuickJS) and the checker (`/check`, the TypeScript compiler API). rt-client gains `type: "code"` registry entries and reads code files only through signed org data's served paths. The board maps its rows to a stable `CodeMR`, runs all four functions once per refresh (batched, cached per MR), attaches the results to each row, and falls back to built-in defaults on any failure. The console server type-checks, compiles and saves; the board serves types and previews.

**Tech Stack:** Bun, TypeScript, quickjs-emscripten 0.31, typescript (catalog `~6`), Hono (console), the board's Bun server.

**Spec:** `docs/superpowers/specs/2026-12-01-code-settings-design.md` (builds on `docs/superpowers/specs/2026-12-01-signed-org-data-design.md`).

## Global Constraints

- Starts only after signed org data plans 1 to 5 have merged (layout 6). This plan consumes plan 3's `orgIsSigned` and `servedPath` (`packages/rt-client/src/settings/trust-serve.ts`).
- On an org where `orgIsSigned` is false, team code never runs: every function runs its default.
- The four keys are `board.code.ready`, `board.code.readyActions`, `board.code.authorTurn`, `board.code.reviewerTurn`, scopes `["team"]` only.
- Files: `mattstack/teams/<team>/code/<key>.ts` and `<key>.js`, written together.
- Sandbox limits: 50 ms per call (`timeoutMs`), 16 MB per runtime (`memoryBytes`).
- Team code has no imports except `import type`; it exports one default function.
- Defaults reproduce today's default behaviour exactly.
- Read `.claude/rules/settings.md`, `.claude/rules/workspace-packages.md` and `.claude/rules/apps/app-server.md` before starting; follow the `rt:settings` skill for registry entries.
- Run tests from the repo root for rt-client and `lib/`; run board and console suites with `bun run board:test` and `bun run console:test`, targeted to the files touched.
- No em dashes or en dashes in any copy. Copy follows the `rt:ui-copy` skill.
- Mock and fixture content is invented.
- UI work (the console's CodeMirror editor with its TypeScript worker, the board's warning banner, removing the turn and ready switch UI) is not in this plan. It is built last, live with Matt, from a pen.dev mock. This plan supplies every API it needs.

## Review Focus

1. A team's `.ts` is present but its `.js` is missing, empty or not valid JavaScript (a half-written save, a hand edit). Expect: that setting runs its default and the board warns; the other three keep running team code.
2. A scope that signed data holds (tampered, stale signer, no anchor). Expect: `servedPath` is null, the defaults run, and code from the working tree never runs.
3. A row whose late fields are absent (threads not fetched yet). Expect: `CodeMR` types them optional, a function that reads them without a guard throws, and the fallback catches it for that setting; the board never empties.
4. The board is not running when the console asks for a preview. Expect: the console's preview endpoint answers a clear "the board isn't running" error, and save still works.
5. One slow or throwing row in a batch of 300. Expect: the whole batch for that setting falls back to the default (the spec's "for every row"), one warning names the setting and the error.

---

## File Structure

| Path | Responsibility |
|---|---|
| `packages/code-settings/src/sandbox.ts` | QuickJS runtime: load once, run a compiled function over a batch, limits |
| `packages/code-settings/src/check.ts` | `compileCode` and `checkCode` with the TypeScript compiler API |
| `packages/rt-client/src/settings/code.ts` | `readCode`, `writeCode`, code key helpers |
| `packages/rt-client/src/settings/registry-defs.ts`, `registry-machinery.ts` | `type: "code"` and the four entries |
| `apps/board/src/code/api.ts` | Self-contained types for team code (`CodeMR` v1, `CodeCtx`, returns) |
| `apps/board/src/code/to-code-mr.ts` | `BoardMR` to `CodeMR` |
| `apps/board/src/code/defaults/*.ts` | The four default functions |
| `apps/board/src/code/runner.ts` | Load, run, cache, fall back, warn, re-check |
| `apps/board/src/code/convert.ts` | Generate team code from old setting values |
| `apps/board/src/server.ts`, `apps/board/src/client/**` | Payload and consumers |
| `apps/console/src/server/codeSettings.ts` | Console code endpoints |
| `commands/settings-code.ts` | `rt settings code convert` |

---

### Task 1: The sandbox

**Files:**
- Create: `packages/code-settings/package.json` (private, `exports` `./sandbox` and `./check`, `quickjs-emscripten` and `typescript` through the catalog), `packages/code-settings/tsconfig.json`, `packages/code-settings/src/sandbox.ts`
- Modify: root `package.json` catalog (`quickjs-emscripten: 0.31.0`), `bun.lock`
- Test: `packages/code-settings/src/sandbox.test.ts`

**Interfaces:**
- Produces:
  - `type RunLimits = { timeoutMs: number; memoryBytes: number }`, `DEFAULT_LIMITS = { timeoutMs: 50, memoryBytes: 16 * 1024 * 1024 }`.
  - `type BatchResult = { ok: true; values: unknown[] } | { ok: false; error: string; kind: "threw" | "timeout" | "memory" | "load" }`.
  - `loadSandbox(): Promise<Sandbox>` (loads the wasm once per process; later calls return the same instance).
  - `Sandbox.runBatch(js: string, inputs: unknown[], ctx: unknown, limits?: RunLimits): BatchResult`. `js` is CommonJS from `compileCode` (it assigns `exports.default`). Inputs and `ctx` cross as JSON; the function runs once per input inside one call; values come back as JSON. A fresh context per call, so state never leaks between calls.

- [ ] **Step 1: Write the failing tests**

```ts
test("runs a compiled default export over every input", ...);         // values in input order
test("a throw in any input fails the whole batch with kind threw", ...);
test("an endless loop stops at timeoutMs with kind timeout", ...);   // wall time < timeoutMs + 30
test("allocation past memoryBytes fails with kind memory", ...);
test("host globals are absent", ...);                                // typeof process, require, fetch, Bun, os, std are all "undefined"
test("invalid JavaScript fails with kind load", ...);
test("state set by one call is gone in the next", ...);
test("300 inputs of about 3 KB run under 20 ms after load", ...);      // the spike measured 4.4 ms
```

- [ ] **Step 2: Run** `bun test packages/code-settings/src/sandbox.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `loadSandbox` and `runBatch` with `getQuickJS`, `newRuntime` with `setMemoryLimit`, `setInterruptHandler(shouldInterruptAfterDeadline(...))`, every handle disposed (a leaked handle aborts `JS_FreeRuntime`, which the spike hit).
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"code-settings: QuickJS sandbox"`

---

### Task 2: Compile and check

**Files:**
- Create: `packages/code-settings/src/check.ts`
- Test: `packages/code-settings/src/check.test.ts`

**Interfaces:**
- Produces:
  - `type Diagnostic = { line: number; column: number; message: string }`.
  - `compileCode(source: string): { ok: true; js: string } | { ok: false; diagnostics: Diagnostic[] }`. `ts.transpileModule` with `module: CommonJS`, `target: ES2020`. Refuses any import or export other than `import type` and one `export default`.
  - `checkCode(source: string, types: string, signature: { fn: string; params: string[]; returns: string }): Diagnostic[]`. An in-memory program with `types` as a lib file and `strict: true`; adds a check that the default export is assignable to `(…params) => returns`. Empty means it passes.

- [ ] **Step 1: Write the failing tests**: a valid function compiles and its output runs in Task 1's sandbox; `import fs from "node:fs"` is refused; `import type { CodeMR } from "./api"` is allowed; a default export returning `number` where `string | null` is declared yields a diagnostic with a line; a type error inside the body yields a diagnostic; no default export yields a diagnostic.
- [ ] **Step 2: Run** `bun test packages/code-settings/src/check.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"code-settings: compile and type-check team code"`

---

### Task 3: The code setting type in rt-client

**Files:**
- Create: `packages/rt-client/src/settings/code.ts`
- Modify: `packages/rt-client/src/settings/registry-machinery.ts` (`SettingDef.type` gains `"code"`, plus `code?: CodeMeta`), `registry-defs.ts` (the four entries), the schema lock tooling (code keys carry no JSON schema; the lock check skips them), `packages/rt-client/src/index.ts`, `commands/settings*.ts` (`rt settings get` prints a code key's source and scope; `set` and `unset` refuse it, naming the console settings page)
- Test: `packages/rt-client/src/settings/__tests__/code.test.ts`

**Interfaces:**
- Consumes: `orgIsSigned`, `servedPath` (signed data plan 3); `activeTeam`; the write-time role check `setSetting` already uses (`orgStoreChangeRefusal`).
- Produces:
  - `type CodeMeta = { host: "board" | "shim" | "vscode"; fn: string; params: string[]; returns: string; limits?: Partial<RunLimits> }`.
  - `codeFileRel(team: string, key: string, ext: "ts" | "js"): string` → `mattstack/teams/<team>/code/<key>.<ext>`.
  - `readCode(key: string, opts?: { team?: string }): { ts: string; js: string; team: string } | null`. Null when the org is not signed, the scope is held (`servedPath` null), or either file is missing. Never reads the working tree directly.
  - `writeCode(key: string, team: string, ts: string, js: string): void`. Writes both files into the org clone; refuses with the role check's message for a member; refuses a non-code key. Pushing is the caller's (`rt team push`, as for every console save).
  - The four registry entries, `type: "code"`, `scopes: ["team"]`, `merge: "replace"`, `code.host: "board"`, with `fn`, `params` and `returns` from the spec's table (`params: ["CodeMR", "CodeCtx"]`; returns `string | null`, `ReadyPlan`, `AuthorReason | null`, `ReviewerReason | null`). No `default`: rt-client cannot import the board, so each entry has `defaultNote: "The board's built-in function"` and the board owns the default source (Task 4).

- [ ] **Step 1: Write the failing tests**: an unsigned org returns null even with both files present; a held scope returns null; a served copy that differs from the working tree returns the copy's content; a missing `.js` returns null; `writeCode` writes both files; a member is refused; `rt settings set board.code.ready` refuses and names the console.
- [ ] **Step 2: Run** `bun test packages/rt-client/src/settings/__tests__/code.test.ts commands/__tests__/settings*.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus the schema lock check (`bun test packages/rt-client/src/settings`). Expected: PASS.
- [ ] **Step 5: Commit** `"settings: code setting type and the four board code keys"`

---

### Task 4: The board's code API and defaults

**Files:**
- Create: `apps/board/src/code/api.ts`, `apps/board/src/code/to-code-mr.ts`, `apps/board/src/code/defaults/{ready,readyActions,authorTurn,reviewerTurn}.ts`
- Modify: `apps/board/src/server.ts` (`GET /code/types`, local requests only)
- Test: `apps/board/src/code/api.test.ts`, `apps/board/src/code/defaults.test.ts`

**Interfaces:**
- Produces:
  - `api.ts`, with no imports so its text is the editor's `.d.ts`: `CODE_API_VERSION = 1`; `CodeMR` (url, title, author, isDraft, labels, targetBranch, sourceBranch, updatedAt, slack `{ posted }`, reviewers `{ username, state }[]`, approved, blockers `{ any, conflicts, needsRebase, pipelineFailing }`, threads `{ awaiting, replied, resolved }` optional, myThreads optional, pipeline status); `CodeCtx { me: string; now: string; roster: string[] }`; `AuthorReason`, `ReviewerReason`; `ReadyAction` (today's six kinds) and `ReadyPlan = ReadyAction[]`.
  - `toCodeMR(mr: BoardMR): CodeMR`. Late fields stay `undefined` when the board has not fetched them.
  - Each default exports `default function (mr: CodeMR, ctx: CodeCtx)` and its source text (imported with `with { type: "text" }`), which is the editor's starting code.
  - `GET /code/types` answers `{ version: 1, types: <api.ts text>, defaults: Record<key, string> }` (each default's source).

- [ ] **Step 1: Write the failing tests**
  - `api.ts` has no `import` statements; `CODE_API_VERSION` is 1.
  - Every default type-checks against `api.ts` with Task 2's `checkCode` (the CI guard the spec asks for: a `BoardMR` change that breaks `toCodeMR` or a default fails here).
  - Over the board's existing fixture rows, the defaults equal today's behaviour with default settings: `ready` equals `readySignal(row, DEFAULT_READY)` mapped to its reason, `authorTurn` equals `authorTurn(row, ALL_TURN)`, `reviewerTurn` equals `reviewerTurn(row, me, ALL_TURN)`, `readyActions` equals `DEFAULT_READY.actions`.
  - `GET /code/types` answers the types text and the four default sources, and refuses a non-local request.
- [ ] **Step 2: Run** `bun run board:test -- src/code`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"board: code API types, CodeMR mapping and default functions"`

---

### Task 5: The runner

**Files:**
- Create: `apps/board/src/code/runner.ts`
- Test: `apps/board/src/code/runner.test.ts`

**Interfaces:**
- Consumes: `loadSandbox`, `runBatch` (Task 1); `checkCode` (Task 2); `readCode` and the registry's `CodeMeta` (Task 3); `toCodeMR`, defaults, `api.ts` text (Task 4).
- Produces:
  - `type RowCode = { ready: string | null; plan: ReadyPlan; authorTurn: AuthorReason | null; reviewerTurn: ReviewerReason | null }`.
  - `type CodeWarning = { key: string; message: string; kind: "threw" | "timeout" | "memory" | "load" | "shape" | "types" }`.
  - `createCodeRunner(deps: { readCode; sandbox: Promise<Sandbox>; now(): string }): CodeRunner`.
  - `CodeRunner.evaluate(rows: BoardMR[], ctx: CodeCtx): { byUrl: Map<string, RowCode>; warnings: CodeWarning[] }`. Per key: load the team's code (or the default), run the batch, validate each value's shape against the return type (a small hand-written validator per key: reason strings from the fixed lists, plan items from the six kinds with `label` names free of commas, as `toAction` does today), and on any failure use the default for every row and add one warning.
  - `CodeRunner.runOne(key: string, row: BoardMR, ctx: CodeCtx): { value: unknown; warning?: CodeWarning }` for click time.
  - Cache: per key, keyed by the `.js` content hash; per row, by URL plus `updatedAt`. A changed code file runs every row again; an unchanged one runs only changed rows.
  - Type re-check: when a key's `.ts` hash changes (including at start), run `checkCode` against the current `api.ts`; failures add a `types` warning but do not stop the function from running (runtime fallback still applies).
  - Defaults run natively, outside the sandbox.

- [ ] **Step 1: Write the failing tests**: no team code runs the defaults with no warning; team code runs in the sandbox and its values land per URL; a throw falls back for every row with one `threw` warning (Review Focus 5); a wrong-shape value (`"maybe"` from `authorTurn`) falls back with a `shape` warning; a `.ts` with a type error but a working `.js` runs and warns `types`; a missing `.js` runs the default (Review Focus 1, through `readCode` null); a second `evaluate` with one changed row runs one row (count calls through a fake sandbox); a changed `.js` runs every row; a row with no `threads` reaches the function with `threads` undefined (Review Focus 3).
- [ ] **Step 2: Run** `bun run board:test -- src/code/runner.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"board: code runner with cache, fallback and type re-check"`

---

### Task 6: Payload and client

**Files:**
- Modify: `apps/board/src/server.ts` (the snapshot payload near the `turn:`/`ready:` fields, the `/ready` handler), `apps/board/src/client/types.ts`, `apps/board/src/view.ts` (`readyCanMatch` users, `filterByShow`), `apps/board/src/client/board/{needs-me.ts,row-actions.ts,turn-summary.ts,ShowChips.tsx,ReadyMark.tsx,Controls.tsx}`
- Delete: `apps/board/src/ready-setting.ts`, `apps/board/src/turn-setting.ts`, `readyCanMatch` and `toggleTurnSignal`
- Move: `resolveReadyConfig`, `readyRule`, `readySignal`, `resolveTurnConfig`, and the old `authorTurn` and `reviewerTurn` into `apps/board/src/code/legacy.ts`, imported only by Task 4's equality tests and Task 9's conversion; keep `runReadyActions` and the action types it uses where they are
- Test: the existing tests of each touched file, updated; `apps/board/src/code/payload.test.ts`

**Interfaces:**
- Consumes: `CodeRunner` (Task 5).
- Produces:
  - Each row in the payload gains `code: RowCode`; the payload gains `codeWarnings: CodeWarning[]` and drops `turn` and `ready`.
  - The client reads `mr.code.ready`, `mr.code.authorTurn`, `mr.code.reviewerTurn` and `mr.code.plan` wherever it called `readySignal`, `authorTurn`, `reviewerTurn` or read `ready.actions`. The row's Ready actions menu lists the row's plan; "Set to ready" leads when the plan has an action other than `clearDraft` and `code.ready` is null.
  - The Ready and Not posted Show items are always offered.
  - `/ready` re-runs `readyActions` for that MR with `runOne` and passes the plan to `runReadyActions` (`which` still picks one kind).
  - `ctx` is `{ me: <this board's username>, now: <ISO>, roster: config.members usernames }`.

- [ ] **Step 1: Write the failing tests**: the payload carries `code` per row and `codeWarnings`; the turn summary, Needs me and `filterByShow` read `mr.code` (feed rows whose `code` disagrees with the old computation and assert the new values win); the menu lists a team plan of `[label, slack]` as two items; `/ready` with a team plan runs that plan; both Show items are offered with Slack off.
- [ ] **Step 2: Run** `bun run board:test`. Expected: FAIL on the new and updated tests only.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun run board:test` and `bun run board:typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `"board: rows carry code results; client reads them"`

---

### Task 7: Preview on the board

**Files:**
- Modify: `apps/board/src/server.ts` (`POST /code/preview`)
- Test: `apps/board/src/code/preview.test.ts`

**Interfaces:**
- Consumes: `CodeRunner`, `runBatch`, the current snapshot rows.
- Produces: `POST /code/preview` (local requests only, JSON body `{ key, js }`) → `{ ok: true; changed: { url: string; title: string; before: unknown; after: unknown }[]; unchanged: number }` or `{ ok: false; warning: CodeWarning }`. Runs the candidate over the current rows with the same shape validation, compares with the live results, saves nothing.

- [ ] **Step 1: Write the failing tests**: a candidate that marks every row ready lists every row whose `before` was null; a throwing candidate answers `ok: false` with the warning; an unknown key answers 400; a non-local request answers 403.
- [ ] **Step 2: Run** `bun run board:test -- src/code/preview.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"board: preview a code setting on the current rows"`

---

### Task 8: Console code endpoints

**Files:**
- Create: `apps/console/src/server/codeSettings.ts`
- Modify: `apps/console/src/server/routes.ts`
- Test: `apps/console/src/server/codeSettings.test.ts`

**Interfaces:**
- Consumes: `compileCode`, `checkCode` (Task 2); `readCode`, `writeCode`, the registry (Task 3); the board's `/code/types` and `/code/preview` (Tasks 4 and 7), reached the way `boardLink.ts` finds the board; the settings sync push (`settingsSync.ts`'s `pushOrg`).
- Produces (all local requests only):
  - `GET /api/settings/code/:key?team=` → `{ ts: string; isDefault: boolean; defaultTs: string; types: string; canEdit: boolean; diagnostics: Diagnostic[] }` (the re-check the spec asks for when the console loads the setting). `types` and `defaultTs` come from the board's `/code/types`; with the board offline the answer carries `error: "board-offline"` and no editor can open.
  - `POST /api/settings/code/:key/check` `{ ts }` → `{ diagnostics }`.
  - `POST /api/settings/code/:key/preview` `{ ts }` → compile, then the board's preview answer; `{ ok: false, error: "board-offline" }` when the board does not answer (Review Focus 4).
  - `PUT /api/settings/code/:key` `{ ts, team }` → refuses with the diagnostics while `checkCode` fails; else `writeCode` with the compiled JS, then `pushOrg` as other saves do; answers the push outcome.
  - `DELETE /api/settings/code/:key?team=` → removes both files (back to the default), then pushes.

- [ ] **Step 1: Write the failing tests**: GET on a team with no code answers the default with `isDefault: true`; a save with a type error is refused and writes nothing; a valid save writes both files and calls the push; a member's save is refused with the role message; preview with the board down answers `board-offline`; DELETE removes both files.
- [ ] **Step 2: Run** `bun run console:test -- src/server/codeSettings.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"console: code setting endpoints (load, check, preview, save)"`

---

### Task 9: Moving teams over

**Files:**
- Create: `apps/board/src/code/convert.ts`, `commands/settings-code.ts`
- Modify: the command tree registration (beside `rt settings`), `packages/rt-client/src/settings/registry-machinery.ts` (`RETIRED_KEYS` gains `board.ready`, `board.readyActions`, `board.turn`), `registry-defs.ts` (remove the three entries)
- Test: `apps/board/src/code/convert.test.ts`, `commands/__tests__/settings-code.test.ts`

**Interfaces:**
- Consumes: `apps/board/src/code/legacy.ts` (Task 6), `compileCode`, `writeCode`.
- Produces:
  - `generateReady(raw: unknown, actions: unknown): string`, `generateReadyActions(actions: unknown): string`, `generateAuthorTurn(raw: unknown): string`, `generateReviewerTurn(raw: unknown): string`. Each returns TypeScript source that behaves exactly as the old value did, or `null` when the value equals the default (no file is written).
  - `rt settings code convert [--team <slug>] [--json]` (an owner of the team, an admin or an org owner): reads the team's three old values from the team store, writes the generated code with `writeCode`, removes the three keys from the team store, then runs `rt team push`. Prints what it wrote. Personal values of the three keys need no step: retiring the keys means readers ignore them.

- [ ] **Step 1: Write the failing tests**: for each of a set of invented team values (the default, a label-only rule, `{ and: ["notDraft", { or: ["label", "slackPost"] }] }`, a turn config with only `threads` and `ciFailing`, an empty reviewer list), the generated code compiled and run in the sandbox over the board's fixture rows matches the old computation row for row; a default value writes no file; the command refuses a member; the command removes the team keys and leaves other team keys alone.
- [ ] **Step 2: Run** `bun run board:test -- src/code/convert.test.ts` and `bun test commands/__tests__/settings-code.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"settings: convert board ready and turn settings to team code"`

---

### Task 10: Docs

**Files:**
- Modify: `.claude/rules/settings.md` (code settings: where the files live, served reads only, the sandbox, the four keys), `skills/rt-settings/SKILL.md` (adding a code setting: `type: "code"`, `CodeMeta`, a self-contained types file, defaults, a host runner), `apps/board/AGENTS.md` (the code runner and `CodeMR` stability rule: grow `CodeMR` or bump `CODE_API_VERSION`, never reshape it in place)
- Test: `bun run skills:check:board` and the repo's doc checks in `bun run check` for the touched files

- [ ] **Step 1: Write** the three sections.
- [ ] **Step 2: Run** the checks. Expected: PASS.
- [ ] **Step 3: Commit** `"docs: code settings"`
