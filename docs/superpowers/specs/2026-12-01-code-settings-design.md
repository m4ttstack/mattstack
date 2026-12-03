# Code settings

## Intent

Some settings are really functions squeezed into config. Board ready is a
list of signals, an and/or rule, and label names borrowed from a separate
actions list. Waiting on author and reviewer turn are fixed checks with on
and off switches. They are hard to read and hard to get right. Matt, as an
engineer, would rather write the function.

Code settings are a new kind of setting whose value is a small TypeScript
function. An app declares the function's inputs and output as types. An
owner writes it in an in-browser editor that type-checks against those
types and previews the effect on real data before saving. Every app that
reads the setting runs it in the same sandbox.

This builds on signed org data
(`docs/superpowers/specs/2026-12-01-signed-org-data-design.md`): team code
is a file in the team's signed scope, so only an owner's signed change can
alter what runs on a teammate's Mac. Code settings are built after signed
org data has shipped (layout 6). On an org that is not signed, team code
does not run: each key is computed as it is today.

## Goals

- A general code setting type: any setting can declare a function
  signature (input types, output type) and the host that runs it.
- The first version covers three board settings, as team code:
  - `ready(mr, ctx)`, replacing `board.ready` and `board.readyActions`: one
    function answers both whether an MR is ready and what Set to ready
    does, so the two cannot disagree.
  - `authorTurn(mr, ctx)`, replacing `board.turn.author`.
  - `reviewerTurn(mr, ctx)`, replacing `board.turn.reviewer`.
- Owners edit on the console settings page, with type checking as they
  write and a live preview on the board's current MRs before saving. The
  console server compiles on save, so the saved `.js` is always derived
  from the checked `.ts`.
- One sandbox, QuickJS compiled to WebAssembly, in every host that runs
  team code: the board server (which also runs previews), rt's command
  shim and the VS Code extension. The engine is quickjs-emscripten 0.32
  (QuickJS 2025-09-13), whose regex engine honours the time limit; an
  older build let one backtracking regex hold the board for seconds.
- Later plans, in this order: `rt.branchNaming` (VS Code extension host),
  then `rt.intercepts` (rt's command shim host).

## Non-goals

- Tab contents as code (`board.tabs` sources). Later, as a filter over what
  the board already fetches.
- `rt.roles`. It stays data. Its `hook` stays a shell command, protected by
  signing.
- Personal overrides of the three board functions. They are team only.
- Code that performs side effects. Functions return data or a plan; the app
  carries the plan out.
- Changing what the board fetches.

## Anti-goals

- A bug in a team's function empties or freezes the board, or hangs a dev
  command.
- A team's function reaches files, the network, tokens or the host app.
- Two ways to configure the same thing (switches and code side by side).
- A sandbox that changes how the host app's own JavaScript behaves.

## Approaches considered

Matt picked A after a timing spike of A and B.

- **A. QuickJS in WebAssembly, the same engine in every host** (picked).
  The function sees only the values passed in and returns one value.
  Time and memory limits are built in. It leaves the host app untouched.
- **B. SES lockdown in the host's own JavaScript.** Same speed in the
  spike, but `lockdown()` freezes JavaScript for the whole process: adding
  a method to a built-in throws, and newer built-ins such as
  `Map.prototype.getOrInsert` disappear from the whole app (and in VS Code,
  from the shared extension host). An endless loop hangs the app unless it
  runs on a separate thread.
- **C. Each host's own isolation** (Worker, child process, Node `vm`). Three
  sandboxes with different rules; Node's `vm` is not a security boundary;
  a process per shim launch is slow. Dropped before the spike.

Spike numbers (Bun 1.4.3 and Node 24, 300 MRs of about 3 KB each, three
functions):

| | QuickJS | SES |
|---|---|---|
| Fresh process to first answer | 22 ms (no sandbox: 9 ms) | 20 ms |
| Load once, Bun / Node | 6 / 3 ms | 15 / 14 ms |
| 300 rows x 3 functions in one call, Bun / Node | 4.4 / 7.2 ms | 4.9 / 5.4 ms |
| Re-check 20 rows | 0.3 ms | under 0.1 ms |
| 900 separate calls | 16 ms | 13 ms |
| Endless loop | stopped at the 50 ms limit | would hang |
| Size | 508 KB wasm | 204 KB |

## Design

### The code setting type

A registry entry in `packages/rt-client/src/settings/registry-defs.ts`
gains a `type: "code"` with:

- `signature`: the function's name, its parameter types and its return
  type, each named by a TypeScript type the app exports (for the board,
  `BoardMR`, `CodeCtx` and the return types below).
- `host`: where it runs (`board`, `shim`, `vscode`).
- `scopes`: as any setting. The board three are `["team"]`.
- No registry `default`: the app that hosts the setting owns the built-in
  function and its source (the board serves its defaults with its types).
- Limits: `timeoutMs` (default 50) and `memoryBytes` (default 16 MB).

The value is not stored in the settings jsonc. It is a pair of files in the
scope's folder:

- `mattstack/teams/<team>/code/<setting key>.ts`, the source owners edit.
- `mattstack/teams/<team>/code/<setting key>.js`, the compiled JavaScript
  hosts run.

Both are ordinary files in the team's signed scope, so the manifest covers
them and the readers serve the accepted copy. A team with no file runs the
default.

### The board three

The input is the board's MR, through a stable type made for team code:
`CodeMR` (version 1), a forge-neutral view the board maps from its own
`BoardMR` (Slack post, labels, draft, reviewers and their states, threads,
blockers, CI, approvals). The board keeps changing `BoardMR` freely;
`CodeMR` only grows, or gets a new version, on purpose, and the mapping
keeps saved code working. A field that is fetched late (by the discussions
fetch) is typed as optional, so code has to handle its absence.

Saved team code is re-type-checked against the current `CodeMR` when the
board starts and when the console loads the setting. A failure warns the
team's owners before it bites; at run time the function still falls back
to the default (below). A test in the board suite type-checks every
default function against `CodeMR`, so a board change that breaks the
mapping fails CI.

`ctx` carries what the row does not: `me` (this board's user), `now` (an
ISO time), and the team's roster usernames.

| Function | Returns | Replaces |
|---|---|---|
| `ready(mr, ctx)` | a `ReadyConfig`: `{ ready, actions }`, where `ready` is `null` (not ready) or a short reason shown on the Ready mark, and `actions` is the plan Set to ready carries out, drawn from the fixed action menu | `board.ready` and `board.readyActions` |
| `authorTurn(mr, ctx)` | `null` or one of `threads`, `changesRequested`, `conflicts`, `rebase`, `ciFailing`, `readyToMerge` | `board.turn.author` |
| `reviewerTurn(mr, ctx)` | `null` or one of `assigned`, `approvalReset`, `repliedThreads` | `board.turn.reviewer` |

The action menu is today's `ReadyAction` kinds: `clearDraft`,
`label(names)`, `slack`, `reviewers(usernames)`, `githubTeam(slug)`,
`notifyPeers`. The board validates the plan and carries it out as today
(`apps/board/src/ready-actions.ts`). Turn reasons keep their fixed lists
because the board sorts Needs me (respond, fix, merge) by them.

The defaults reproduce today's default behaviour exactly.

### Where it runs on the board

The board server runs the functions, not the browser:

- Once per data refresh, one sandbox call per function over every row
  (the spike's batched path), all three functions, and attaches the results
  to each row in the payload: its ready reason, its ready plan, its author
  turn and its reviewer turn.
- On later refreshes, only rows whose MR changed since the last run.
- Marking an MR ready carries out that row's plan, re-run for that MR at
  click time so it is current.

Because each row carries its plan, the row's Ready actions menu still
lists each planned action and can run one alone (`runReadyActions`'s
`which` path), and "Set to ready" still leads the menu when the plan has
actions besides clearing draft and no ready reason shows. `readyCanMatch`
stays, as a flag the server sends with each board: on the old settings or
the default it is computed as before (a label rule needs label names, a
Slack post needs Slack), and when team code answers ready it is true,
since a function cannot be inspected for whether it can ever match. The
client hides the Ready and Not posted Show items when it is false, so a
board with no way to be ready never hides every row; a missing flag, from
an older server, reads as false.

The client stops computing ready and turns itself (`turn.ts`, `ready.ts`'s
`readySignal`, `needs-me.ts`, `view.ts`, `row-actions.ts`) and reads the
attached results. `filterByShow`, the turn summary and Needs me keep their
behaviour on top of those results.

### Failure

A function that throws, passes its time or memory limit, or returns the
wrong shape:

- falls back for that setting, for every row, to the value computed from
  the old settings (with nothing set, that is what the default function
  returns), for five minutes or until the code changes, whichever comes
  first; then it runs again, so a transient timeout or one bad MR
  recovers, and code that keeps failing reruns at most once per five
  minutes;
- shows a warning on the board naming the setting and the error;
- never empties or freezes the board.

For `ready`, the fallback during a failure and its five-minute window is
the old settings' ready reason with an empty plan: the row menu lists no
ready actions, and Set to ready still marks the MR ready (it clears draft)
but carries out none of the team's actions, and tells the person who
marked it ready why. A team with no running code for `ready` (no file, an
unsigned org, a held scope, an incomplete pair) is not a failure: its old
settings' reason and plan apply, as before code settings. A sandbox that
did not start counts as a failure.

### The editor

On the console settings page, a code setting opens an editor in place of
the usual control:

- CodeMirror (already in `packages/ui`), with TypeScript type checking from
  a TypeScript language service in a Web Worker, fed the setting's
  declared types as a `.d.ts`. This adds a dependency to the console.
- **Preview** runs the edited function on the board's current MRs and shows
  what changes against the live function: "3 rows become Ready, 1 stops
  waiting on author", with the rows listed. The console sends the compiled
  JavaScript to the board's API, which runs it in the sandbox over its
  current rows and returns the difference. Nothing is saved.
- **Save** is refused while the type check fails. It writes the `.ts` and
  the compiled `.js` together, then goes through `rt team push` like every
  other console save, which signs the change.
- Members see the code read-only. Saving needs an owner, an admin or an
  org owner, as the signed data spec already enforces.

### Moving existing teams over

Code replaces the switches; there is one way to configure each setting.
`rt settings code convert` (a team's owner, an admin or an org owner)
writes the team's current `board.ready` and `board.readyActions` values
as one generated `ready` function, and `board.turn` as the two turn
functions, in the team's `code/` folder,
signed by the owner who runs it, then pushes. It reads each value as the
team resolves it without the user layer (the team's store, else the
org's). A key whose value works as the default gets no file, and a key
that already has team code is skipped and never overwritten. Personal
(user-scope) values of the three keys lose to team code; nobody has one
today.

The old keys stay in the team store, so an older app keeps reading them
during rollout. Once a team has code for a key, the board ignores the old
value, and writing that old key says the team's code replaces it. Until a
team converts, the board keeps computing each key from the old setting
exactly as today, and tells owners on a signed org that the settings can
move to code (only for a key with no code whose old value converts to real
code). Conversion refuses on an unsigned org. A later release retires the
old keys once teams have converted.

### Later hosts

- **`rt.branchNaming`** (second): `branchName(ticket, ctx) -> string`,
  run by the VS Code extension in the same sandbox under Node. Scopes stay
  as today (every scope), so a person may override the team's function.
- **`rt.intercepts`** (third): `intercept(cmd, cwd, args, ctx) ->
  { role, args } | null`, run by rt's command shim on every dev command.
  The spike measured about 13 ms added to a fresh process; the shim loads
  the engine only when the repo's intercepts are code. Scopes stay as
  today.

Each gets its own spec section and plan when it comes up.

## Decisions made with Matt

- Code settings are a general type; the board three come first, then
  `rt.branchNaming`, then `rt.intercepts`.
- The input is the board's MR, not raw forge data.
- Code replaces the switches.
- The board three are team only, with no personal overrides.
- Type checking plus a live preview before saving; no agent review.
- The editor lives on the console settings page.
- QuickJS everywhere, after the spike.
- `rt.roles` stays data; tabs come later.
- Personal values of the old keys are dropped.
- Team code reads a stable, versioned `CodeMR`, and saved code is
  re-type-checked when the board starts and in the console.
- Ready and ready actions are one function returning `{ ready, actions }`,
  a config shape like a module's export, after plan 1 shipped them as two
  (decided 2026-12-02: the split was a side effect of the old keys, never
  intended).
- While the team's ready code fails, Set to ready still clears draft and
  skips the team's actions, saying why (decided 2026-12-02).

## My calls (the builder may revisit)

- Code is stored as a `.ts` and a compiled `.js` file pair in the scope
  folder, not inline in the jsonc, so diffs, signing and the editor work on
  real files and no host compiles TypeScript.
- `ready`'s `ready` field is a reason string instead of a boolean, so the
  Ready mark can still say why.
- `ctx` carries `me`, `now` and the roster. The Slack post is already on
  the MR.
- The board server runs the functions once per refresh, batched, and only
  for changed rows after that.
- A failing function falls back and warns: to the value computed from the old settings, which with nothing set is the default's.
- Limits: 50 ms per call and 16 MB per sandbox.
- Code settings wait for signed org data; on unsigned orgs team code does not run.
- `ready` runs on every refresh, actions included, so the row menu keeps working;
  the server's `readyCanMatch` flag decides whether the Ready and Not
  posted Show items are offered.

## Left to the builder

- The exact `.d.ts` generation from the board's exported types.
- The TypeScript worker setup and how the compiled output is produced.
- Error message wording, following the `rt:ui-copy` skill.
