# Human Todos Forwarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A herd worker's Human Todos items show in the shepherd's pane, and what Matt does with them goes back to the worker.

**Architecture:** A new `mods/human-todos/src/forward.ts` owns a file mailbox (one JSON file per message under `$HOME/Library/Caches/human-todos/inbox/<session id>/`) and a heartbeat. A worker whose `HUMAN_TODOS_FORWARD_TO` names a live session writes `add`/`withdraw` messages and keeps a stub. Any session polls its own inbox each second, turns `add` into a labelled item, and sends a `reply` or `returned` back. rt's herd spawn sets the two env vars.

**Tech Stack:** TypeScript on the Claude Code mods API (`claude-code`, `claude-code/testing`), Bun, `claude plugin test`.

**Spec:** `docs/superpowers/specs/2026-11-30-herd-todos-forwarding-design.md`

## Global Constraints

- The mod takes no rt or herdr dependency. It reads only `HUMAN_TODOS_FORWARD_TO`, `HUMAN_TODOS_FORWARD_LABEL` and `HOME`.
- Inbox root: `$HOME/Library/Caches/human-todos/inbox`. It ignores `XDG_CACHE_HOME`.
- Message file name: `<epoch ms>-<random>.json`, written as `.<name>.tmp` and moved into place with `mv`. `$.fs` has no rename or delete, so `mv`, `rm` and `mkdir -p` go through `$.process.run`.
- Poll every 1000 ms. Heartbeat file `.alive` (holding epoch ms) is written every 5000 ms and is stale after 15000 ms.
- An unparseable message moves to `inbox/<session id>/bad/` and gets one debug log line.
- An item that arrived by forwarding (`from` set) is never forwarded again.
- Comments follow the repo's clean-code rule: only constraints the code cannot show.
- Versions: `mods/human-todos/mod.json` 0.7.4 → 0.8.0. The mattstack plugin's `plugin.json` gets one patch bump for the job-template change (re-check against `main` right before merge).
- Run tests from the repo root. Mod harness: `bun run mods:build && claude plugin test plugins/human-todos`. Mod unit tests: `bun run mods:test`.

## Review Focus

1. **A session whose `HUMAN_TODOS_FORWARD_TO` is its own id** (a shepherd that inherited the env) must add locally, not to itself. Test in Task 2.
2. **Two polls overlapping on one message** (a slow `$.fs.read`) must add the item once. Test in Task 3.
3. **A reply for a stub the worker already withdrew** must be deleted without prompting the agent. Test in Task 4.
4. **A reply whose prompt is refused** must stay in the inbox and be delivered by a later poll, exactly once. Test in Task 4.
5. **A shepherd that also has `HUMAN_TODOS_FORWARD_TO` set** (a nested herd) must keep a forwarded item in its own pane, not pass it on. Test in Task 3.

---

### Task 1: Mailbox and heartbeat (`forward.ts`)

**Files:**
- Create: `mods/human-todos/src/forward.ts`
- Modify: `mods/human-todos/harness/test-world.ts` (add `mailbox(on)` stand-in)
- Test: `mods/human-todos/harness/forward.test.ts`

**Interfaces:**
- Produces, in `forward.ts`:
  - `type Message = { kind: 'add'; from: string; label: string; itemId: string; input: AddInput } | { kind: 'withdraw'; from: string; itemId: string } | { kind: 'reply'; itemId: string; outcome: Outcome; log?: string | null } | { kind: 'returned'; itemId: string }`. `Outcome` is from `report.ts`. For `ran`/`stopped`/`ended`, `outcome.outputTail` is the shepherd's tail and `log` is the shepherd's saved log path.
  - `inboxRoot($): Promise<string>`
  - `send($, toSession: string, message: Message): Promise<void>`
  - `readInbox($): Promise<{ name: string; message: Message }[]>`: this session's messages, oldest first. Moves bad files aside.
  - `consume($, name: string): Promise<void>`: removes one message file.
  - `beat($): Promise<void>` writes this session's `.alive`. `dropBeat($): Promise<void>` removes it.
  - `isAlive($, session: string): Promise<boolean>`
- Produces, in `test-world.ts`: `mailbox(on, { home = '/home' } = {})` returning `{ files: Map<string, string>, put(path, text), runs: string[][] }`. It answers `env.get` for `HOME`, `fs.write`, `fs.read`, `fs.list`, `fs.stat`, and `process.run` for `mv`, `rm -f`, `mkdir -p`, all against `files`.

- [ ] **Step 1: Write the failing tests** in `harness/forward.test.ts`:
  - `send writes one file into the target inbox, never a temp name`: after `send($, 'sess-9', { kind: 'withdraw', from: 'sess-1', itemId: '3' })`, `files` holds exactly one key matching `/^\/home\/Library\/Caches\/human-todos\/inbox\/sess-9\/\d+-[a-z0-9]+\.json$/`, and its JSON equals the message.
  - `readInbox returns messages oldest first`: given `100-a.json` and `050-b.json` put in `inbox/sess-1/`, the names come back `['050-b.json', '100-a.json']`.
  - `readInbox moves an unreadable file to bad/`: `put(.../sess-1/1-x.json, '{nope')` → result `[]`, and `files` has `.../sess-1/bad/1-x.json`.
  - `consume removes the file`.
  - `isAlive is true within 15 s of a beat and false after`: `beat` at clock 1_000_000, `isAlive(SESSION)` true at +15_000, false at +15_001, false for a session with no `.alive`.
  - `inboxRoot ignores XDG_CACHE_HOME`: with `XDG_CACHE_HOME=/x` answered too, root is `/home/Library/Caches/human-todos/inbox`.

- [ ] **Step 2: Run to verify they fail**

Run: `bun run mods:build && claude plugin test plugins/human-todos`
Expected: FAIL in `forward.test.ts` (module not found).

- [ ] **Step 3: Add `mailbox` to `test-world.ts` and implement `forward.ts`** to the interface above. Message names sort as strings. Pad the epoch ms to 15 digits so they sort right.

- [ ] **Step 4: Run to verify they pass**

Run: `bun run mods:build && claude plugin test plugins/human-todos`
Expected: PASS, the existing suites included.

- [ ] **Step 5: Commit**

```bash
git add mods/human-todos/src/forward.ts mods/human-todos/harness plugins/human-todos
git commit -m "human-todos: add the forwarding mailbox and heartbeat"
```

### Task 2: Worker side: forward on add, stubs, list, withdraw

**Files:**
- Modify: `mods/human-todos/types/index.d.ts` (`Todo` gains `forwardedTo?: string` and `from?: { session: string; itemId: string; label: string }`)
- Modify: `mods/human-todos/src/contract.ts` (add, list, withdraw tool calls)
- Modify: `mods/human-todos/src/items.ts` (`describe` marker)
- Modify: `mods/human-todos/src/pane/model.ts` (`paneModel` and `bandModel` skip stubs)
- Test: `mods/human-todos/harness/forward.test.ts`, `mods/human-todos/src/pane/model.test.ts`

**Interfaces:**
- Consumes: `send`, `isAlive` (Task 1); `addTodo`, `removeTodos` (`store.ts`); `repoName` (export it from `herdr.ts`).
- Produces: `forwardTarget($): Promise<string | null>` in `forward.ts`: the env target when it is set, is not this session's id, and `isAlive`. Otherwise null. Also `forwardLabel($): Promise<string>`: `HUMAN_TODOS_FORWARD_LABEL`, or `repoName($)` when it is unset.

- [ ] **Step 1: Write the failing tests**
  - `add with a live target forwards and keeps a stub`: env `HUMAN_TODOS_FORWARD_TO=sess-9`, `HUMAN_TODOS_FORWARD_LABEL=board-79`, sess-9 beat just now. `add {kind:'image', title:'Look', paths:['/a.png']}` returns `Added #1 to the Human Todos pane of the session that started you (it shows there as "[board-79] Look"). You will get a message when they act on it; carry on with other work meanwhile.` One `add` message lands in sess-9's inbox with `from:'sess-1', label:'board-79', itemId:'1'`. `list` returns `#1 [open] "Look" (in the shepherd's pane)\n    images: /a.png`.
  - `add with a stale target stays local and says so`: sess-9 beat 16 s ago → result starts `Added #1 to the user's Human Todos pane. The session that started you is not running, so it is in this pane.`. No message is written.
  - `add with the target set to this session's own id stays local` (Review Focus 1).
  - `withdraw on a stub removes it and sends withdraw`: result `Withdrew #1.`, one `withdraw` message with `itemId:'1'`.
  - In `model.test.ts`: `paneModel and bandModel skip forwarded stubs`: a list of one stub (`forwardedTo:'sess-9'`, status open) gives `bandModel` undefined and the pane's "Nothing for you right now." row.

- [ ] **Step 2: Run to verify they fail**

Run: `bun run mods:build && claude plugin test plugins/human-todos && bun run mods:test`
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement.** In the `add` tool call, after `checkKind`: if `forwardTarget` gives a session, call `addTodo` with the stub (`forwardedTo` set), then `send` the `add` message, skip `openPane`, and return the forwarded result. If `send` throws, patch the stub's `forwardedTo` away, `openPane`, and return the local result. `withdraw` sends `withdraw` for a stub before `cleanup`. `describe` appends ` (in the shepherd's pane)` for a stub.

- [ ] **Step 4: Run to verify they pass** (same command, PASS).

- [ ] **Step 5: Commit** `human-todos: forward a worker's add to the session that started it`

### Task 3: Shepherd side: intake poll, labelled items, withdraw, worker gone

**Files:**
- Modify: `mods/human-todos/src/forward.ts` (poller and intake)
- Modify: `mods/human-todos/src/contract.ts` (`session.start` starts the poller and heartbeat; `session.end` stops them and calls `dropBeat`)
- Modify: `mods/human-todos/types/index.d.ts` (`Todo` gains `isSenderGone?: boolean`)
- Modify: `mods/human-todos/src/pane/model.ts` (title row)
- Test: `mods/human-todos/harness/forward.test.ts`, `mods/human-todos/src/pane/model.test.ts`

**Interfaces:**
- Consumes: Task 1, `addTodo`, `removeTodos`, `listTodos`, `patchTodo`, `cleanup` (`wiring.ts`), `openPane`.
- Produces: `startForwarding($): void` and `stopForwarding(): void` in `forward.ts`. One `$.clock.every(1000)` poll with an `isBusy` guard (same shape as `herdr.ts`'s `poll`), and one `$.clock.every(5000)` for `beat`. `pollInbox($): Promise<void>` is exported for tests.

- [ ] **Step 1: Write the failing tests**
  - `an add message becomes a labelled item and opens the pane`: put an `add` from sess-7 (`label:'board-79'`, `itemId:'4'`, image input) in sess-1's inbox, tick 1000 ms → `list` gives `#1 [open] "[board-79] Look"` with `from` `{session:'sess-7', itemId:'4', label:'board-79'}`. The message file is gone and the pane was opened.
  - `two overlapping polls add the item once` (Review Focus 2): hold the first `fs.read`, call `pollInbox` twice, release → one item.
  - `a withdraw message removes the matching item and runs cleanup`.
  - `a forwarded item is not forwarded again` (Review Focus 5): sess-1 has `HUMAN_TODOS_FORWARD_TO=sess-2` and sess-2 is alive; after intake, sess-2's inbox stays empty and the item is in sess-1's list.
  - `a stale sender heartbeat marks the item, a fresh one clears it`: `isSenderGone` true when sess-7's beat is 16 s old, false again after a new beat.
  - In `model.test.ts`: `a gone sender shows on the title row`: the title row text is `☐ [board-79] Look (worker gone)`.

- [ ] **Step 2: Run to verify they fail** (same command as Task 2).

- [ ] **Step 3: Implement** to the interface above. Intake calls `addTodo($, input)` with the title `[${label}] ${title}`, then `patchTodo` to set `from`. A message is `consume`d only after it was handled. The `isSenderGone` check runs in the same poll, for items with `from`.

- [ ] **Step 4: Run to verify they pass.**

- [ ] **Step 5: Commit** `human-todos: take forwarded items into this session's pane`

### Task 4: Replies both ways

**Files:**
- Modify: `mods/human-todos/src/report.ts`
- Modify: `mods/human-todos/src/forward.ts` (handle `reply`)
- Test: `mods/human-todos/harness/forward.test.ts`

**Interfaces:**
- Consumes: `send`, `readInbox`, `consume` (Task 1); `settle`, `savedOutput` (`report.ts`).
- Produces: in `report.ts`, `deliver($, todo: Todo, outcome: Outcome, log?: string | null): Promise<boolean>`. It settles a worker's stub with the shepherd's log path and waits for the prompt, so it resolves true only once the prompt was accepted, or the notice was stored for `skipped`.

- [ ] **Step 1: Write the failing tests**
  - `Done on a forwarded item replies instead of prompting`: on the shepherd, press `done` on an item with `from` sess-7/`4` → `sent` is empty, no notice is stored, and sess-7's inbox has `{kind:'reply', itemId:'4', outcome:{kind:'done'}}`.
  - `a forwarded run's reply carries the log path`: a finished run with exit 2 → reply `outcome.kind === 'ran'`, `exitCode: 2`, and `log` is the path `writeRunLog` returned.
  - `the worker settles a reply against its own stub`: stub #1 "Look", reply `done` → `sent` equals `['[Human Todos] #1 "Look": the user marked it done.']`, the stub's status is `done`, and the file is consumed.
  - `a dismissal reply becomes a waiting notice, not a prompt`.
  - `a note reply arrives in the user's words`: `{kind:'message', text:'looks good', done:true}` → `#1 "Look": the user marked it done and says: looks good`.
  - `a reply for a withdrawn stub is consumed silently` (Review Focus 3).
  - `a refused reply stays in the inbox and is delivered once later` (Review Focus 4): `fail.submit = true` for one poll → the file remains and `sent` is empty. Next poll → `sent` has one line and the file is gone.

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement.** In `report()`, right after `savedOutput`: if `todo.from` is set, `patchTodo` the settle patch, `send` a `reply` to `todo.from.session` (with `itemId: todo.from.itemId`, the outcome and the log), `syncSpinner`, and return true. A failed `send` toasts `Could not tell the worker about #<id>` and returns false. The worker's `reply` handler finds the stub by `id === itemId && forwardedTo`. If the stub is gone, it consumes. Otherwise it calls `deliver` and consumes only on true.

- [ ] **Step 4: Run to verify they pass.**

- [ ] **Step 5: Commit** `human-todos: send results of forwarded items back to the worker`

### Task 5: Hand items back when the shepherd's list resets

**Files:**
- Modify: `mods/human-todos/src/contract.ts` (`session.end`, both the `clear` and the resume-away branches)
- Modify: `mods/human-todos/src/forward.ts` (`handBack`, `returned` handler)
- Test: `mods/human-todos/harness/forward.test.ts`

**Interfaces:**
- Produces: `handBack($, list: readonly Todo[]): Promise<void>` in `forward.ts`. For each item with `from` whose status is `open`, `confirming` or `running`, it sends `returned`. In the `clear` branch it runs on the dropped list before `cleanup` (which stops runs). In the resume branch it runs on `listTodos` before `release`/`leaveList`. Running items are cleaned up first in both: call `cleanup($, those)` before `leaveList`.

- [ ] **Step 1: Write the failing tests**
  - `a clear hands open forwarded items back`: shepherd has one open forwarded item and one done one, then `session.end {reason:'clear'}` → sess-7's inbox has exactly one `{kind:'returned', itemId:'4'}`.
  - `a resume to another session hands them back too`.
  - `the worker turns a returned stub into its own item and tells the agent`: stub #1 "Look" plus `returned` → the stub has no `forwardedTo`, the pane opened, `bandModel` counts 1, and `sent` has `[Human Todos] #1 "Look": the session that started you ended, so this step is back in your own Human Todos pane.`.

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement** to the interface above. A refused prompt for `returned` leaves the file, as in Task 4.

- [ ] **Step 4: Run to verify they pass.**

- [ ] **Step 5: Commit** `human-todos: hand forwarded items back when the shepherd's list resets`

### Task 6: rt sets the env, job template, README, versions

**Files:**
- Modify: `lib/daemon/handlers/herd.ts:390` (spawn `env`)
- Test: `lib/daemon/__tests__/herd-handlers.test.ts` (the spawn env assertion near line 1186)
- Modify: `plugins/mattstack/attachments/orchestration/shepherdr/references/job-template.md`, then regenerate `plugins/mattstack/skills/shepherdr/references/job-template.md` (`rt skills compile`. The two must stay byte-identical: `cmp` them)
- Modify: `mods/human-todos/README.md`, `mods/human-todos/mod.json`, `plugins/mattstack/.claude-plugin/plugin.json`

- [ ] **Step 1: Update the failing test.** The spawn env expectation becomes `{ HERD_ID: herd, HERD_JOB: "job-a", HERD_ROOM: room, HUMAN_TODOS_FORWARD_TO: <the herd's shepherdSession in that fixture>, HUMAN_TODOS_FORWARD_LABEL: "job-a" }`.

- [ ] **Step 2: Run it to verify it fails**

Run: `bun test lib/daemon/__tests__/herd-handlers.test.ts`
Expected: FAIL on the env assertion.

- [ ] **Step 3: Add the two keys** to the spawn `env` from `herd.shepherdSession` and `name`.

- [ ] **Step 4: Run it to verify it passes** (same command, PASS).

- [ ] **Step 5: Job template.** Load `superpowers:writing-skills` and `mattstack:editing-skills` first (repo rule). Under `### Work the Method`, add this paragraph verbatim:

```markdown
When a step needs Matt (look at screenshots, run a command, sign in),
add it with `mcp__human-todos__add` as usual. It shows in the
shepherd's Human Todos pane, labelled with your job name, and what Matt
does with it comes back to you as a message.
```

Regenerate the compiled copy. `cmp` the two files: no output.

- [ ] **Step 6: README and versions.** Add a `## Forwarding to another session` section to `mods/human-todos/README.md` before `## Where Run executes`. It says that a session started with `HUMAN_TODOS_FORWARD_TO=<session id>` adds its steps to that session's pane while that session runs, labelled with `HUMAN_TODOS_FORWARD_LABEL` (default: the repo name). The results come back to the session that added them. If the other session's list is cleared or it moves to another session, open steps come back. mattstack's herds set both variables. Bump `mod.json` to 0.8.0 and the mattstack `plugin.json` patch version. Run `bun run mods:check-readme && bun run mods:typecheck`: both pass.

- [ ] **Step 7: Build and run everything touched**

Run: `bun run mods:build && claude plugin test plugins/human-todos && claude plugin validate plugins/human-todos && bun run mods:test`
Expected: all PASS.

- [ ] **Step 8: Commit** `herd spawn: forward workers' Human Todos to the shepherd; job template, README, versions`
