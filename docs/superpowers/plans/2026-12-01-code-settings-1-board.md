# Code settings 1: the board four, implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a general code setting type and move board ready, ready actions, author turn and reviewer turn onto it, run in a QuickJS sandbox on the board server, with the console's save, check and preview backend.

**Architecture:** A private package `@mattstack/code-settings` holds the sandbox (`/sandbox`, QuickJS) and the checker (`/check`, the TypeScript compiler API). rt-client gains `type: "code"` registry entries and reads code files only through signed org data's served paths. The board maps each served row (after `withRowState`, so Slack is on it) to a stable `CodeMR`, runs all four functions per refresh (batched, cached per row content), attaches the results to each row, and falls back on any failure. Until a team has converted, the board keeps computing from the old keys. The console server type-checks, compiles and saves; the board serves types and previews.

**Tech Stack:** Bun, TypeScript, quickjs-emscripten-core 0.32 (the single-file variant, wasm embedded), typescript (catalog `~6`), Hono (console), the board's Bun server.

**Spec:** `docs/superpowers/specs/2026-12-01-code-settings-design.md` (builds on `docs/superpowers/specs/2026-12-01-signed-org-data-design.md`).

## Global Constraints

- Builds on signed org data plans 1 to 5 (layout 6), stacked on their branches if they have not merged yet. This plan consumes plan 3's `orgIsSigned` and `servedPath` (`packages/rt-client/src/settings/trust-serve.ts`).
- On an org where `orgIsSigned` is false, team code never runs.
- The four keys are `board.code.ready`, `board.code.readyActions`, `board.code.authorTurn`, `board.code.reviewerTurn`, scopes `["team"]` only.
- Files: `mattstack/teams/<team>/code/<key>.ts` and `<key>.js`, written together. The `.js` starts with `// source-sha256: <hex of the .ts>`.
- Sandbox limits: 50 ms per call (`timeoutMs`), 16 MB per runtime (`memoryBytes`).
- Team code has no `import` or `export` except one `export default` function. The code API types are global declarations, so team code names `CodeMR` without importing it.
- With no team code for a key, the board computes that key from today's settings (`board.ready`, `board.readyActions`, `board.turn`) exactly as it does now. Those keys are not retired in this plan; a later release retires them once teams have converted.
- Read `.claude/rules/settings.md`, `.claude/rules/workspace-packages.md` and `.claude/rules/apps/app-server.md` before starting; follow the `rt:settings` skill for registry entries.
- Run tests from the repo root for rt-client and `lib/`; run board and console suites with `bun run board:test` and `bun run console:test`, targeted to the files touched.
- No em dashes or en dashes in any copy. Copy follows the `rt:ui-copy` skill. Mock and fixture content is invented.
- UI work (the console's CodeMirror editor with its TypeScript worker, the board's warning banner, removing the turn and ready switch UI) is not in this plan. It is built last, live with Matt, from a pen.dev mock. This plan supplies every API it needs.

## Review Focus

1. A team's `.ts` is present but its `.js` is missing or stale (its source hash differs). Expect: that key falls back and the board warns `incomplete`. A `.js` with a matching header that is not valid JavaScript falls back with a `load` warning. The other three keys keep running team code.
2. A scope that signed data holds (tampered, stale signer, no anchor). Expect: `readCode` answers `held`, that key falls back, and code from the working tree never runs.
3. A row whose late fields are absent (threads not fetched yet). Expect: `CodeMR` types them optional; a function that reads them without a guard throws and the fallback catches it; when the fields arrive the row re-runs, because the cache keys on content.
4. The board is not running when the console asks for types or a preview. Expect: a clear `board-offline` answer; nothing is written.
5. One slow or throwing row in a batch of 300. Expect: one retry on a timeout, then the whole key falls back for every row until its `.js` changes, with one warning naming the key and the error.

---

## File Structure

| Path | Responsibility |
|---|---|
| `packages/code-settings/src/sandbox.ts` | QuickJS runtime: load once, run a compiled function over a batch, limits |
| `packages/code-settings/src/check.ts` | `compileCode` and `checkCode` with the TypeScript compiler API |
| `packages/code-settings/scripts/gen-texts.ts` | Writes `libs.generated.ts` and the board's `api-text.generated.ts` and `defaults-text.generated.ts` |
| `packages/code-settings/src/convert.ts` | Generate team code from old setting values (no board imports) |
| `packages/rt-client/src/settings/code.ts` | `readCode`, `writeCode`, `removeCode`, path helpers |
| `packages/rt-client/src/settings/registry-defs.ts`, `registry-machinery.ts`, `write.ts` | `type: "code"`, the four entries, set and unset refusals |
| `apps/board/src/code/api.d.ts` | Global types for team code (`CodeMR` v1, `CodeCtx`, returns) |
| `apps/board/src/code/to-code-mr.ts` | Served row to `CodeMR` |
| `apps/board/src/code/defaults/*.ts` | The four default functions |
| `apps/board/src/code/legacy.ts` | Today's computation from the old keys, used until a team converts |
| `apps/board/src/code/runner.ts` | Load, run, cache, fall back, warn, re-check |
| `apps/board/src/code/api-text.generated.ts`, `defaults-text.generated.ts`, `version.ts` | `api.d.ts` and the default sources as strings; the runtime `CODE_API_VERSION` |
| `apps/board/src/server.ts`, `apps/board/src/client/**` | Payload and consumers |
| `apps/console/src/server/codeSettings.ts` | Console code endpoints |
| `commands/settings-code.ts` | `rt settings code convert` |

---

### Task 1: The sandbox

**Files:**
- Create: `packages/code-settings/package.json` (private; `exports` `./sandbox`, `./check` and `./convert`, each with `bun` -> `src/*.ts` and `import` -> `dist/*.js` as rt-client does; a `build` script; dependencies through the catalog), `packages/code-settings/tsconfig.json`, `packages/code-settings/src/sandbox.ts`
- Modify: root `package.json` (catalog `quickjs-emscripten-core: 0.32.0` and `@jitl/quickjs-singlefile-mjs-release-sync: 0.32.0`; add `packages/code-settings` to the `test` script's directory list, its build to `postinstall` beside rt-client's, and a `gen:code-texts` script running `packages/code-settings/scripts/gen-texts.ts`), `turbo.json` (the package's `build` under `^build`), `scripts/ci/test-scope.ts` (a change under `packages/code-settings` runs rt's unit shards and the board and console suites), `bun.lock`
- Test: `packages/code-settings/src/sandbox.test.ts`

**Interfaces:**
- Produces:
  - `type RunLimits = { timeoutMs: number; memoryBytes: number }`, `DEFAULT_LIMITS = { timeoutMs: 50, memoryBytes: 16 * 1024 * 1024 }`.
  - `type BatchResult = { ok: true; values: unknown[] } | { ok: false; error: string; kind: "threw" | "timeout" | "memory" | "load" }`. `error` is capped at 300 characters.
  - `loadSandbox(): Promise<Sandbox>`: loads the single-file variant (`newQuickJSWASMModuleFromVariant` with `@jitl/quickjs-singlefile-mjs-release-sync`), so no `.wasm` file has to sit beside a bundle. Once per process; later calls return the same promise.
  - `Sandbox.runBatch(js: string, inputs: unknown[], ctx: unknown, limits?: RunLimits): BatchResult`. `js` is CommonJS from `compileCode` (it assigns `exports.default`). Inputs and `ctx` cross as JSON; the function runs once per input inside one call; values come back as JSON. A fresh context per call, so state never leaks between calls.

- [ ] **Step 1: Write the failing tests**

```ts
test("runs a compiled default export over every input", ...);         // values in input order
test("a throw in any input fails the whole batch with kind threw", ...);
test("an endless loop stops with kind timeout", ...);                 // wall time under timeoutMs + 500
test("allocation past memoryBytes fails with kind memory", ...);
test("host globals are absent", ...);                                // typeof process, require, fetch, Bun, os, std are all "undefined"
test("invalid JavaScript fails with kind load", ...);
test("state set by one call is gone in the next", ...);
test("a long error message is capped at 300 characters", ...);
```

- [ ] **Step 2: Run** `bun test packages/code-settings/src/sandbox.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** with `newRuntime`, `setMemoryLimit`, `setInterruptHandler(shouldInterruptAfterDeadline(...))`, every handle disposed (a leaked handle aborts `JS_FreeRuntime`, which the spike hit).
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"code-settings: QuickJS sandbox"`

---

### Task 2: Compile and check

**Files:**
- Create: `packages/code-settings/src/check.ts`, `packages/code-settings/scripts/gen-texts.ts`, `packages/code-settings/src/libs.generated.ts` (committed output)
- Test: `packages/code-settings/src/check.test.ts`, `packages/code-settings/src/gen-texts.test.ts`

Text imports of `.d.ts` files work only under Bun's runtime (tsc refuses them and Node yields an object), so lib and type texts reach code as generated string modules. `gen-texts.ts` starts from `lib.es2020.d.ts` in the installed `typescript/lib/`, follows every `/// <reference lib="...">` recursively (about 40 files, the decorator libs included), and writes `libs.generated.ts` exporting `LIB_FILES: Record<string, string>` (file name to text). It also writes the board's `apps/board/src/code/api-text.generated.ts` from `api.d.ts` and `apps/board/src/code/defaults-text.generated.ts` (exporting `DEFAULT_SOURCES: Record<key, string>`) from the four default files, once Task 4 has made them. `bun run gen:code-texts` runs it. `libs.generated.ts` follows the installed `typescript`, so a TypeScript bump fails the freshness test until the generator runs again; the test's failure message says to run `bun run gen:code-texts`.

**Interfaces:**
- Produces:
  - `type Diagnostic = { line: number; column: number; message: string }`.
  - `compileCode(source: string): { ok: true; js: string } | { ok: false; diagnostics: Diagnostic[] }`. `ts.transpileModule` with `module: CommonJS`, `target: ES2020`; refuses any `import` or `export` other than one `export default`; prefixes the output with `// source-sha256: <hex of source>`.
  - `checkCode(source: string, types: string, signature: { params: string[]; returns: string }): Diagnostic[]`. An in-memory program with `noLib: true`, every entry of `LIB_FILES` as a root file, `types` as a global declaration file, and `strict: true`; adds a check that the default export is assignable to `(…params) => returns`. Empty means it passes. TypeScript is imported lazily on first call.
  - `sourceHashOf(js: string): string | null` (reads the header line).

- [ ] **Step 1: Write the failing tests**: a valid function compiles and its output runs in Task 1's sandbox; `import fs from "node:fs"` is refused; `import type { X } from "./a"` is refused; a named `export const` is refused; the output's header hash matches the source; a default export returning `number` where `string | null` is declared yields a diagnostic with a line; a type error inside the body yields a diagnostic; no default export yields a diagnostic; `Array.prototype.includes` and optional chaining type-check (the libs load). `gen-texts.test.ts`: running the generator into a temp folder produces exactly the committed `libs.generated.ts` (freshness), and its file list includes `lib.es5.d.ts` and the decorator libs.
- [ ] **Step 2: Run** `bun test packages/code-settings/src/check.test.ts packages/code-settings/src/gen-texts.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"code-settings: compile and type-check team code"`

---

### Task 3: The code setting type in rt-client

**Files:**
- Create: `packages/rt-client/src/settings/code.ts`
- Modify: `registry-machinery.ts` (`SettingDef.type` gains `"code"`, plus `code?: CodeMeta`), `registry-defs.ts` (the four entries), `write.ts` (`setSetting` and `unsetSetting` refuse a code key), `registry-machinery.ts`'s `checkType` (a `code` case), the schema lock tooling (code keys carry no JSON schema; the lock check skips them), `packages/settings-kit/src/server.ts` (its list and explain leave code keys out until the editor ships), `packages/rt-client/src/index.ts`, `commands/settings*.ts` (`rt settings get` prints a code key's state and source), plan 3's `no-unserved-org-reads` writer allowlist (add `code.ts`'s writers)
- Test: `packages/rt-client/src/settings/__tests__/code.test.ts`

**Interfaces:**
- Consumes: `orgIsSigned`, `servedPath` (signed data plan 3); `activeTeam`; `TEAM_NAME_RE` (`stores.ts`); `mayWritePath` and `ownershipRefusal` (`org-roles.ts`, `write.ts`).
- Produces:
  - `type CodeMeta = { host: "board" | "shim" | "vscode"; params: string[]; returns: string; timeoutMs?: number; memoryBytes?: number }`.
  - `codeFileRel(team: string, key: string, ext: "ts" | "js"): string` → `mattstack/teams/<team>/code/<key>.<ext>`; throws on a team failing `TEAM_NAME_RE` or a non-code key.
  - `type CodeRead = { kind: "ok"; ts: string; js: string; team: string } | { kind: "none" } | { kind: "unsigned" } | { kind: "held" } | { kind: "incomplete"; ts: string | null; why: "no-js" | "no-ts" | "stale" }`.
  - `readCode(key: string, opts?: { team?: string }): CodeRead`. `unsigned` when `orgIsSigned` is false; `held` when `servedPath` is null; `none` when neither file exists; `incomplete` when one is missing or the `.js` header hash differs from the `.ts`. Never reads the working tree directly.
  - `writeCode(key, team, ts, js): void` and `removeCode(key, team): void`. Validate `team`; refuse through `ownershipRefusal` for a role without the team path; write each file by temp file plus rename. Pushing is the caller's.
  - The four registry entries: `type: "code"`, `scopes: ["team"]`, `merge: "replace"`, `code.host: "board"`, `params: ["CodeMR", "CodeCtx"]`, returns `string | null`, `ReadyPlan`, `AuthorReason | null`, `ReviewerReason | null`. No `default`; `defaultNote: "The board's built-in function"`.

- [ ] **Step 1: Write the failing tests**: an unsigned org reads `unsigned` with both files present; a held scope reads `held`; a served copy that differs from the working tree reads the copy's content; a missing `.js` reads `incomplete/no-js`; a `.js` whose header hash differs reads `incomplete/stale`; `writeCode` writes both files; a member is refused; `team: "../org"` throws; `removeCode` removes both; `setSetting("board.code.ready", ...)` and `unsetSetting` refuse, naming the console settings page; settings-kit's list has no code keys.
- [ ] **Step 2: Run** `bun test packages/rt-client/src/settings/__tests__/code.test.ts commands/__tests__/settings*.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test packages/rt-client/src/settings` and the settings-kit suite. Expected: PASS.
- [ ] **Step 5: Commit** `"settings: code setting type and the four board code keys"`

---

### Task 4: The board's code API, defaults and legacy path

**Files:**
- Create: `apps/board/src/code/api.d.ts`, `apps/board/src/code/api-text.generated.ts` and `apps/board/src/code/defaults-text.generated.ts` (from Task 2's generator), `apps/board/src/code/version.ts` (`export const CODE_API_VERSION = 1`), `apps/board/src/code/types.ts` (`RowCode`), `apps/board/src/code/to-code-mr.ts`, `apps/board/src/code/defaults/{ready,readyActions,authorTurn,reviewerTurn}.ts`, `apps/board/src/code/legacy.ts`, `apps/board/src/code/fixtures.ts` (invented rows)
- Modify: `apps/board/src/server.ts` (`GET /code/types`, local requests only)
- Test: `apps/board/src/code/api.test.ts`, `apps/board/src/code/defaults.test.ts`

**Interfaces:**
- Produces:
  - `api.d.ts`, global declarations with no `import` or `export`, whose text (through `api-text.generated.ts`, exporting `API_TEXT`) is the editor's types file: `declare const CODE_API_VERSION: 1`; `CodeMR` (url, title, author, isDraft, merging, labels, targetBranch, sourceBranch, updatedAt, slack `{ posted: boolean }`, reviewers `{ username, state }[]`, approved, blockers `{ any, conflicts, needsRebase, pipelineFailing }`, threads `{ awaiting, replied, resolved }` optional, myThreads optional, pipeline status); `CodeCtx { me: string | null; now: string; roster: string[] }`; `AuthorReason`, `ReviewerReason`; `ReadyAction` (today's six kinds) and `ReadyPlan = ReadyAction[]`.
  - `type ServedRow` is the row `withRowState` returns (the board's client row type, Slack included). `toCodeMR(row: ServedRow): CodeMR`; `merging` is `!!row.mergeButton?.loading`; late fields stay `undefined` until fetched.
  - Each default is `export default function (mr: CodeMR, ctx: CodeCtx)`. Its source text, the editor's starting code, reaches the server only through `defaults-text.generated.ts` (Task 2's generator); never import a source file `with { type: "text" }`, because a bundle that also imports it as code returns the function instead of the text. The default `ready` returns today's tooltip text (`readyMatches(...).join(', ')` under `DEFAULT_READY`) or null, capped at 80 characters.
  - `types.ts`: `type RowCode = { ready: string | null; plan: ReadyPlan; authorTurn: AuthorReason | null; reviewerTurn: ReviewerReason | null }` (Task 5 consumes it).
  - `legacy.ts`: today's `resolveReadyConfig`, `readyRule`, `readySignal`, `readyMatches`, `resolveTurnConfig`, `authorTurn`, `reviewerTurn` moved here, plus `legacyRowCode(row, ctx, raw: { ready; readyActions; turn }): RowCode`. Until Task 6 moves the client over, `ready.ts` and `turn.ts` re-export the moved names, so nothing else changes in this task.
  - `GET /code/types` → `{ version: CODE_API_VERSION, types: API_TEXT, defaults: DEFAULT_SOURCES }`.

- [ ] **Step 1: Write the failing tests**
  - `api.d.ts` has no `import` or `export`; `api-text.generated.ts` and `defaults-text.generated.ts` equal the current source texts (freshness); every `DEFAULT_SOURCES` value is a non-empty string; `version.ts`'s value equals the `CODE_API_VERSION` declared in `api.d.ts`.
  - Every default type-checks against `api.d.ts` with Task 2's `checkCode` (the CI guard the spec asks for: a change that breaks `toCodeMR` or a default fails here).
  - Over `fixtures.ts` (invented rows: a merging row, rows with no threads, changes requested, each reviewer state, drafts, Slack posted and not, approved with and without blockers, a row matching several long label names) plus the board's existing fixture rows: each default equals `legacyRowCode` with nothing set, row for row, with `ctx.me` set and null.
  - `GET /code/types` answers the types text and the four default sources, and refuses a non-local request.
- [ ] **Step 2: Run** `bun run board:test -- src/code`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun run board:test -- src/__tests__/ready.test.ts src/__tests__/turn.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"board: code API types, CodeMR mapping, defaults and legacy path"`

---

### Task 5: The runner

**Files:**
- Create: `apps/board/src/code/runner.ts`
- Test: `apps/board/src/code/runner.test.ts`

**Interfaces:**
- Consumes: `loadSandbox`, `runBatch` (Task 1); `checkCode` (Task 2); `readCode`, `CodeMeta` (Task 3); `toCodeMR`, defaults, `legacyRowCode`, `RowCode`, `API_TEXT` (Task 4).
- Produces:
  - `type CodeWarning = { key: string; message: string; kind: "threw" | "timeout" | "memory" | "load" | "shape" | "types" | "incomplete" | "held" | "convert"; ownersOnly: boolean }` (`message` capped at 300 characters; `ownersOnly` is true for `convert`, `types` and `incomplete`, which only an owner can act on).
  - `createCodeRunner(deps: { readCode: typeof readCode; readLegacy(): { ready; readyActions; turn }; sandbox: () => Promise<Sandbox> }): CodeRunner`.
  - `CodeRunner.evaluate(rows: ServedRow[], ctx: CodeCtx): Promise<{ byUrl: Map<string, RowCode>; warnings: CodeWarning[] }>`. Per key, by `readCode`:
    - `ok`: run the batch in the sandbox; validate each value (reason strings from the fixed lists; `ready` a string or null, truncated to 80 characters by the validator rather than failing; plan items from the six kinds, `label` names free of commas as `toAction` does today).
    - `none` or `unsigned`: the legacy value for that key, no warning.
    - `incomplete` or `held`: the legacy value, plus a warning of that kind.
    - A failed batch: a `timeout` is retried once; any failure then uses the legacy value for every row and one warning, and the failure sticks until that key's `.js` changes.
    - A sandbox load that rejects: legacy values and one `load` warning, nothing cached, retried on the next refresh.
  - `CodeRunner.runOne(key: string, row: ServedRow, ctx: CodeCtx): Promise<{ ok: true; value: unknown; source: "team" | "legacy" } | { ok: false; warning: CodeWarning }>` for click time. It follows `evaluate`'s rules for which source runs (`none`, `unsigned`, `incomplete`, `held` and a sticky failure all give the legacy value, so the click matches what the menu showed); `ok: false` only when team code runs now and fails; that failure also marks the key failed (sticky, as in `evaluate`) for the next refresh.
  - Cache: per key, by the `.js` hash; per row, by a hash of the serialized `CodeMR` plus `ctx.me` and the roster. `ctx.now` is the time of the evaluation that produced a cached value; entries older than 5 minutes re-run, so a function that reads `now` is at most 5 minutes stale.
  - Type re-check: when a key's `.ts` hash changes (including at start), `checkCode` runs off the request path (after the response, on a timer); a failure adds a `types` warning on later refreshes and does not stop the function.

- [ ] **Step 1: Write the failing tests**: a `none` key uses the legacy value with no warning; team code runs and lands per URL; a throw falls back for every row with one `threw` warning, and the next `evaluate` does not run the sandbox again for that key (sticky) until the `.js` changes (Review Focus 5); a first timeout retries and succeeds; a wrong-shape value falls back with `shape`; an 81-character reason is truncated to 80, not a failure; `incomplete` falls back with an `incomplete` warning (Review Focus 1); `held` falls back with a `held` warning (Review Focus 2); a second `evaluate` with one changed row runs one row; a row whose `threads` arrive later runs again (Review Focus 3); a changed `ctx.me` runs every row; a rejected sandbox load answers legacy values and a `load` warning and caches nothing; a `.ts` with a type error but a working `.js` runs and warns `types` on the next refresh.
- [ ] **Step 2: Run** `bun run board:test -- src/code/runner.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"board: code runner with cache, fallback and type re-check"`

---

### Task 6: Payload and client

**Files:**
- Modify: `apps/board/src/server.ts` (`withRowState` attaches `code`; `/data.json` and `/member` both serve it; fixture mode runs the same attach over fixture rows; the `/ready` handler), `apps/board/src/client/types.ts`, `apps/board/src/view.ts` (`readyCanMatch` users, `filterByShow`), `apps/board/src/client/board/{needs-me.ts,row-actions.ts,turn-summary.ts,ShowChips.tsx,ReadyMark.tsx,Controls.tsx,Board.tsx,deep-link.ts,Toolbar.stories.tsx}`
- Delete: `apps/board/src/ready-setting.ts`, `apps/board/src/turn-setting.ts` (their reads move into `readLegacy`), `readyCanMatch`, `toggleTurnSignal`
- Test: the existing tests of each touched file, updated; `apps/board/src/code/payload.test.ts`

**Interfaces:**
- Consumes: `CodeRunner` (Task 5).
- Produces:
  - Each served row gains `code: RowCode`; the snapshot payload gains `codeWarnings: CodeWarning[]` and drops `turn` and `ready`. A row from an older server with no `code` reads as `NO_CODE` (`{ ready: null, plan: [], authorTurn: null, reviewerTurn: null }`), following the existing "older server" pattern.
  - The client reads `mr.code` wherever it called `readySignal`, `authorTurn`, `reviewerTurn` or read `ready.actions` / `ready.signals`. `Board.tsx`'s Slack re-check gate (`signals.includes('slackPost')`) becomes "Slack is on". The row's Ready actions menu lists the row's plan; "Set to ready" leads when the plan has an action other than `clearDraft` and `code.ready` is null. The Ready and Not posted Show items are always offered; `ShowChips`' `readyTip` reads "Rows your team's ready check marks ready".
  - `ctx` is `{ me: <the verified seat's username from boardSeat, else null>, now: <ISO>, roster: config.members usernames }`.
  - `/ready`: re-runs `readyActions` for that served row with `runOne` and carries out the plan it returns (team or legacy); on `ok: false` it runs nothing, answers 409 with the warning's message, and the client shows it. `which` still picks one kind.
  - The "Waiting on author" Show tip (`showTip`) loses its `turn` input; its copy reads "Rows where your team's turn check says the author moves next".

- [ ] **Step 1: Write the failing tests**: `/data.json` and `/member` rows both carry `code`; fixture mode rows carry `code`; a row without `code` reads as `NO_CODE`; the turn summary, Needs me and `filterByShow` read `mr.code` (rows whose `code` disagrees with the old computation: the new values win); the menu lists a team plan of `[label, slack]` as two items; `/ready` with a team plan runs that plan; `/ready` when `runOne` fails runs nothing and answers 409; both Show items are offered with Slack off.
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
- Consumes: `CodeRunner`, `runBatch`, the current served rows.
- Produces: `POST /code/preview` (local requests only, `requireJsonBody`, body capped at 256 KB, `{ key, js }`) → `{ ok: true; changed: { url: string; title: string; before: unknown; after: unknown }[]; unchanged: number }` or `{ ok: false; warning: CodeWarning }`. Runs the candidate over the current served rows with the same validation, compares with the live results, saves nothing.

- [ ] **Step 1: Write the failing tests**: a candidate that marks every row ready lists every row whose `before` was null; a throwing candidate answers `ok: false`; an unknown key answers 400; a non-local request answers 403; a non-JSON body is refused; a body over 256 KB answers 413.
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
- Consumes: `compileCode`, `checkCode` (Task 2); `readCode`, `writeCode`, `removeCode`, the registry (Task 3); the board's `/code/types` and `/code/preview` (Tasks 4 and 7), reached the way `boardLink.ts` finds the board; `settingsSync.ts`'s `pushOrg`.
- Produces (all local requests only; `team` validated with `TEAM_NAME_RE`):
  - `GET /api/settings/code/:key?team=` → `{ state: CodeRead["kind"]; ts: string; defaultTs: string; types: string; canEdit: boolean; diagnostics: Diagnostic[] }`. `ts` is the team's `.ts` when one exists (including `incomplete`), else the default. `diagnostics` is the re-check the spec asks for. `types` and `defaultTs` come from the board; with the board offline the answer is `{ error: "board-offline" }`.
  - `POST /api/settings/code/:key/check` `{ ts }` → `{ diagnostics }` (needs the board's types; `board-offline` otherwise).
  - `POST /api/settings/code/:key/preview` `{ ts }` → compile, then the board's preview answer; `board-offline` when the board does not answer.
  - `PUT /api/settings/code/:key` `{ ts, team }` → refuses with diagnostics while `checkCode` fails, and on an unsigned org (`readCode` answers `unsigned`), saying team code needs signed org data; else `writeCode` with the compiled JS, then `pushOrg`; answers the push outcome.
  - `DELETE /api/settings/code/:key?team=` → `removeCode`, then `pushOrg`.

- [ ] **Step 1: Write the failing tests**: GET with no code answers `state: "none"` and the default; GET with an `incomplete` pair answers the team's `.ts`; a save with a type error is refused and writes nothing; a save on an unsigned org is refused; a valid save writes both files and calls the push; a member's save is refused with the role message; `team=../org` answers 400; the board offline answers `board-offline` for GET, check and preview; DELETE removes both files and pushes.
- [ ] **Step 2: Run** `bun run console:test -- src/server/codeSettings.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"console: code setting endpoints (load, check, preview, save)"`

---

### Task 9: Moving teams over

**Files:**
- Create: `packages/code-settings/src/convert.ts` (no imports from any app), `commands/settings-code.ts`
- Modify: the command tree registration (beside `rt settings`), the board runner (the `convert` warning)
- Test: `packages/code-settings/src/convert.test.ts` (output shape), `apps/board/src/code/convert-equality.test.ts` (behaviour against `legacy.ts`), `commands/__tests__/settings-code.test.ts`

**Interfaces:**
- Consumes: `compileCode`, `writeCode`, `readCode`; the board's `legacy.ts` only in the equality test. The generators re-read the old value shapes themselves (the same subset `resolveReadyConfig` and `resolveTurnConfig` accept), and the board's equality test is what proves they agree.
- Produces:
  - `generateReady(raw: unknown, actions: unknown): string | null`, `generateReadyActions(actions: unknown): string | null`, `generateAuthorTurn(raw: unknown): string | null`, `generateReviewerTurn(raw: unknown): string | null`. TypeScript source that behaves exactly as the old value did, or `null` when the value equals the default (no file is written).
  - `rt settings code convert [--team <slug>] [--json]` (an owner of the team, an admin or an org owner): refuses on an unsigned org; reads the team's three old values from the team store; for each key that already has team code (`readCode` answers anything but `none`), skips it and says so, never overwriting signed code; writes the generated code for the rest with `writeCode`; leaves the three keys in the team store, so older apps and the legacy fallback keep reading them; runs `rt team push`. Prints what it wrote, and one line saying teammates on an app older than this release see the default behaviour until they update. Personal values are left alone (nobody has one; the later release that retires the keys drops them).
  - On a signed org where a team still has any of the three old keys and no code for it, the runner adds one `convert` warning per team, `ownersOnly: true` ("This team's ready and turn settings can move to code: rt settings code convert").

- [ ] **Step 1: Write the failing tests**: for each invented team value (the default, a label-only rule, `{ and: ["notDraft", { or: ["label", "slackPost"] }] }`, a turn config with only `threads` and `ciFailing`, an empty reviewer list), the generated code compiled and run in the sandbox over `fixtures.ts` matches `legacyRowCode` row for row; a default value writes no file; the command refuses a member; the command refuses on an unsigned org; a key that already has team code is skipped and reported, and its files are unchanged; it leaves the three team keys and every other team key unchanged; the `convert` warning appears on a signed org with old keys and goes away after converting.
- [ ] **Step 2: Run** `bun test packages/code-settings/src/convert.test.ts commands/__tests__/settings-code.test.ts` and `bun run board:test -- src/code/convert-equality.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"settings: convert board ready and turn settings to team code"`

---

### Task 10: Built bundles and docs

**Files:**
- Modify: `.claude/rules/settings.md` (code settings: where the files live, served reads only, the sandbox, the four keys, the later retirement of the old keys), `skills/rt-settings/SKILL.md` (adding a code setting: `type: "code"`, `CodeMeta`, a global types file, defaults served as generated text, a host runner; after a TypeScript bump run `bun run gen:code-texts`), `apps/board/AGENTS.md` (the code runner and the `CodeMR` stability rule: grow `CodeMR` or bump `CODE_API_VERSION`, never reshape it in place)
- Create: `packages/code-settings/scripts/bundle-probe.ts` (imports `@mattstack/code-settings/sandbox` and `/check`, compiles and runs a function, checks its source, prints `ok`), `apps/board/scripts/code-bundle-probe.ts` (imports the board's `DEFAULT_SOURCES` and one default as code, prints `ok` when every source is a non-empty string)
- Test: `packages/code-settings/src/bundle.test.ts` (the package probe), `apps/board/src/code/bundle.test.ts` (the board probe, in the board suite so a board-only PR runs it)

- [ ] **Step 1: Write the bundle proof**: `bun build --target bun --outdir <temp> scripts/bundle-probe.ts` (the flags the board's and console's `build:bundle` scripts use), copy nothing else, run `bun <temp>/bundle-probe.js` from the temp folder (spawned with `childEnv()` from `lib/subprocess.ts`) so no `node_modules` resolves, and expect `ok`. Then the same once with `bun build --compile`, running the binary. Do the same for `apps/board/scripts/code-bundle-probe.ts`. Both pass with no `typescript/lib` or `.wasm` file present.
- [ ] **Step 2: Run** `bun test packages/code-settings/src/bundle.test.ts` and `bun run board:test -- src/code/bundle.test.ts`. Expected: PASS. If it fails, fix the packaging (the single-file variant, the generated lib texts) before going on.
- [ ] **Step 3: Write** the three doc sections and run `bun run skills:check:board` and the doc checks in `bun run check` for the touched files. Expected: PASS.
- [ ] **Step 4: Commit** `"code-settings: bundle proofs and docs"`
