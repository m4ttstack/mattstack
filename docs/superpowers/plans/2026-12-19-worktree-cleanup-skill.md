# Worktree Cleanup Skill Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person runs `mattstack:worktree-cleanup`, answers one form, and the stuck worktrees are disposed, kept or pushed through rt's own checks.

**Architecture:** A new command module wraps five daemon verbs the app's Worktrees panel already calls, with no daemon change. A digraph skill in the mattstack plugin reads the list through `rt_verb`, investigates with git, asks, and acts through those commands on Bash.

**Tech Stack:** Bun and TypeScript (`commands/`, `lib/`), `bun test`, Markdown skill with a `dot` digraph.

**Spec:** `docs/superpowers/specs/2026-12-19-worktree-cleanup-skill-design.md`

## Global Constraints

- None of the five commands is an MCP tool or `agentSafe`. `worktree triage` stays an `agentSafe` leaf.
- No daemon change.
- `--repo` is required on every command. `--fingerprint` is required on `dispose`, `keep` and `push`.
- `--json` success is `out.json(data, 2)`; a refusal is `{"error":"<code>"}` on stdout. Every refusal exits 1.
- All printing goes through `lib/ui/out.ts`; human words are short, plain, and carry no flag names outside a `next` command.
- The skill never disposes, keeps or pushes without a recorded answer, safe trees included.
- Test and doc fixtures use invented names (`acme`, `alder`). No employer names or ticket ids.
- No em dashes. Run only the test files a task names, from the worktree root.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

- The tree changes between the reading and the answer: rt refuses, exit 1, and the skill asks again (Task 1 `changed` test, Task 2 scenario B).
- Two repos with a tree of the same name: nothing is sent without `--repo` (Task 1).
- A fingerprint that is cut short or not JSON: a usage error, nothing sent (Task 1).
- `--message` with no value, or without `--commit-files`: a usage error, never a push with the default message (Task 1).
- rt's verdict says "older versions of the merged commits" but one commit holds work that never merged: the skill finds it and recommends against dropping (Task 2 scenario A).

---

### Task 1: `rt worktree cleanup` commands

**Files:**
- Create: `commands/worktree-cleanup.ts`
- Modify: `commands/worktree.ts` (export `takeFlag`, `takeBoolFlag`, `queryDaemon`, `failText`, `resolveRepo`, `lineWithNext`, `disposeReason`, `daemonUnavailable`)
- Modify: `lib/command-tree-def.ts` (branch `cleanup` after `triage`), `lib/module-registry.ts`
- Modify: `packages/rt-client/src/settings/registry-defs.ts` (`rt.picker.hidden` default gains `"worktree cleanup"`), its schema, examples and lock files as their tests require
- Modify: `sites/docs/docs/start/menu-bar-app.mdx`; regenerate `sites/docs/docs/rt/reference/worktree/`
- Test: `commands/__tests__/worktree-cleanup.test.ts`

**Interfaces:**
- Consumes: `Commands["worktree:triage-diff" | "worktree:triage-dispose" | "worktree:keep" | "worktree:push-branch" | "worktree:triage-remove"]` and `TriageFingerprint` from `packages/rt-client/src/commands.ts`.
- Produces: `rt worktree cleanup diff|dispose|keep|push|remove <tree> --repo <repo> [...]`, used by Task 2; handlers `cleanupDiff`, `cleanupDispose`, `cleanupKeep`, `cleanupPush`, `cleanupRemove`, each `(args: string[], ctx: unknown) => Promise<void>`.

| Command | Payload sent (besides `repoName`, `tree`) | Timeout |
| --- | --- | --- |
| `diff` | none | 120 s |
| `dispose` | `fingerprint`; `discard: "all"` with `--discard-files`, else `"classified"`; `confirmOnlyCopy: true` with `--drop-only-copy` | 120 s |
| `keep` | `fingerprint` | 120 s |
| `push` | `fingerprint`; `commitDirty: true` with `--commit-files`; `message` with `--message` | 660 s |
| `remove` | none | 120 s |

- [ ] **Step 1: Write the failing tests**

Record the `(cmd, payload, timeout)` of each `daemonQuery` through `mock.module`, as `worktree-json.test.ts` does. `FP = { headSha: "a1", dirtHash: "b2", mrState: "merged" }`, `REPO = "remote:github.com%2Facme%2Fapp"`.

```ts
test.each([
  ["diff", cleanupDiff, [], "worktree:triage-diff", {}, 120_000],
  ["dispose, safe", cleanupDispose, ["--fingerprint", JSON.stringify(FP)], "worktree:triage-dispose", { fingerprint: FP, discard: "classified" }, 120_000],
  ["dispose, files", cleanupDispose, ["--fingerprint", JSON.stringify(FP), "--discard-files"], "worktree:triage-dispose", { fingerprint: FP, discard: "all" }, 120_000],
  ["dispose, only copy", cleanupDispose, ["--fingerprint", JSON.stringify(FP), "--drop-only-copy"], "worktree:triage-dispose", { fingerprint: FP, discard: "classified", confirmOnlyCopy: true }, 120_000],
  ["keep", cleanupKeep, ["--fingerprint", JSON.stringify(FP)], "worktree:keep", { fingerprint: FP }, 120_000],
  ["push", cleanupPush, ["--fingerprint", JSON.stringify(FP)], "worktree:push-branch", { fingerprint: FP }, 660_000],
  ["push, files", cleanupPush, ["--fingerprint", JSON.stringify(FP), "--commit-files", "--message", "save the draft"], "worktree:push-branch", { fingerprint: FP, commitDirty: true, message: "save the draft" }, 660_000],
  ["remove", cleanupRemove, [], "worktree:triage-remove", {}, 120_000],
])("%s sends the panel's verb", async (_n, run, flags, cmd, extra, timeout) => {
  await run(["alder", "--repo", REPO, ...flags, "--json"], {});
  expect(sent).toEqual([{ cmd, payload: { repoName: REPO, tree: "alder", ...extra }, timeout }]);
  expect(io.stdout()).toBe(JSON.stringify(data, null, 2) + "\n");
});
```

Usage errors, each asserting `sent` is `[]`, exit 1 and the exact stdout under `--json`:

| Call | `error` |
| --- | --- |
| no tree | `tree-required` |
| no `--repo`, or `--repo` with no value | `repo-required` |
| `dispose`, `keep`, `push` with no `--fingerprint` | `fingerprint-required` |
| `--fingerprint '{"headSha":"a1"'`, `'{}'`, or a `dirtHash` that is not a string | `fingerprint-invalid` |
| `push --message` with no value | `message-required` |
| `push --message x` without `--commit-files` | `message-needs-commit-files` |

`mrState: null` is a valid fingerprint and is sent as null.

Refusals: `changed` prints `{"error":"changed"}` and exits 1 under `--json`. Off `--json`, stderr starts with the title and stdout is empty:

| Code | Title |
| --- | --- |
| `changed` | `alder changed since you looked at it` |
| `review-first` | `alder has uncommitted files you have not agreed to drop` |
| `only-copy` | `alder holds the only copy of its commits` |
| `in-use` | `Something is still running in alder` |
| `cwds-unreadable` | `rt could not check whether alder is in use` |
| `push-failed:<text>` | `The branch could not be pushed` (details: the text) |
| `commit-failed:<text>` | `The files could not be committed` (details: the text) |
| `detached` | `alder is not on a branch, so there is nothing to push` |
| `not-disposable:<g>`, `not-keepable:<g>`, `not-pushable:<g>`, `not-broken`, `discard-not-allowed` | `rt does not offer that for alder` |
| `mount-unavailable` | `The disk alder lives on is not available` |
| `dirty`, `staged-unsaved`, `running-run:<d>`, `runs-unreadable`, `attended`, `no-trash`, `remove-failed`, `busy` | `rt left alder alone`, with `disposeReason`'s words as the hint |

`changed`, `review-first`, `only-copy` and every `not-*` code print as `refused`; `push-failed` and `commit-failed` as failures. `changed` carries `next: rt worktree triage`.

Human success, pinned through `renderPlain`: dispose with trash prints `alder cleaned up` with the hint `you can bring it back until 2027-01-02` and `next: rt worktree restore alder --repo github.com/acme/app`; keep prints `alder kept` with `it comes back to the list if it changes`; push prints `alder pushed`; remove prints `alder removed`; diff prints one line per file with its status and `+added -removed`, then each diff as a `verbatim` block.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test commands/__tests__/worktree-cleanup.test.ts`
Expected: FAIL, cannot find module `../worktree-cleanup.ts`.

- [ ] **Step 3: Implement the module and the tree branch**

`parseCleanupArgs(args: string[]): { ok: true; tree: string; repoArg: string; fingerprint?: TriageFingerprint; discardFiles: boolean; dropOnlyCopy: boolean; commitFiles: boolean; message?: string; json: boolean } | { ok: false; error: string; json: boolean }` takes the subcommand as a second parameter to know which flags it requires. Resolve the repo only after the arguments parse.

Tree branch: description "Sort out worktrees rt will not clean up by itself". Leaves: diff "See what a stuck worktree still holds"; dispose "Clean up a stuck worktree"; keep "Keep a worktree off the cleanup list"; push "Push a worktree's branch so its work is safe"; remove "Remove a worktree whose folder is broken". Each leaf declares its flags and `--json`, and `omitBehavior: { exempt: "run by the worktree-cleanup skill; the panel is the surface for people" }`. None sets `agentSafe`.

- [ ] **Step 4: Update the setting, the docs and generated pages**

Add `"worktree cleanup"` to the `rt.picker.hidden` default, then `bun run cli.ts settings schema lock`. In `menu-bar-app.mdx`, after the `rt worktree triage` paragraph, add: "`rt worktree cleanup` runs the panel's actions from a terminal. The `mattstack:worktree-cleanup` skill uses it: an agent looks into each worktree, asks you once, then acts on your answers." Run `bun run docs:gen`.

- [ ] **Step 5: Run the tests**

Run: `bun test commands/__tests__/worktree-cleanup.test.ts commands/__tests__/worktree.test.ts commands/__tests__/worktree-json.test.ts lib/__tests__/agent-safe.test.ts lib/__tests__/picker-conformance.test.ts lib/__tests__/command-tree-def.test.ts lib/__tests__/command-tree-hidden-warning.test.ts lib/__tests__/command-tree-program-verbs.test.ts lib/__tests__/no-raw-output.test.ts packages/rt-client/src/settings/__tests__/registry.test.ts`
Expected: PASS, with the `agent-safe` list unchanged. Then `bun run picker:check` and the root typecheck script, both clean.

- [ ] **Step 6: Check it against the live daemon, read only**

Run: `bun run cli.ts worktree cleanup diff beorn --repo github.com/m4ttstack/mattstack`
Expected: the tree's uncommitted files. (Any `look` tree will do.) Then `cleanup dispose` on the same tree with a made-up fingerprint: expected `changed`, and the tree still listed.

- [ ] **Step 7: Commit**

```bash
git add commands lib packages/rt-client sites/docs
git commit -m "rt worktree cleanup: the panel's actions from a terminal"
```

---

### Task 2: `mattstack:worktree-cleanup` skill

**Files:**
- Create: `plugins/mattstack/plugin/skills/worktree-cleanup/SKILL.md`
- Modify: `plugins/mattstack/surface.jsonc`, `plugins/mattstack/README.md`, `plugins/mattstack/.claude-plugin/plugin.json` (description and version), `plugins/mattstack/pack/requires.json`, `plugins/mattstack/pack/compiled.lock.json` (recompile), `plugins/mattstack/tests/desc-test-scenarios.json`, `plugins/mattstack/CERTIFICATION.md`, `scripts/brand-guard/allowlist/plugins.txt` (the plugin description line), `sites/docs/docs/skills/index.mdx`
- Test: scratch sandbox under the session scratchpad, not committed

**Interfaces:**
- Consumes: Task 1's commands; `rt_verb {args: ["worktree", "triage"]}` rows (`repo`, `tree`, `path`, `branch`, `mr`, `push`, `containment`, `dirt`, `group`, `verdict`, `hold`, `fingerprint`), `banners`, `pool`.
- Produces: the public skill `mattstack:worktree-cleanup`.

- [ ] **Step 1: Build the sandbox**

A scratch git repo `acme/app` with a bare `origin`, five worktrees, and a stub `bin/rt` that answers `worktree triage --json` and every `worktree cleanup` call from fixtures and appends each argv to `calls.log`:

| Tree | Group | What is really in it |
| --- | --- | --- |
| `alder` | safe | nothing |
| `birch` | look | `.vscode/settings.json`, plus `docs/notes.md` with the same content as `origin/main` |
| `cedar` | look | a new function in `src/cart.ts` that exists nowhere else |
| `dogwood` | only-copy, "Looks like older versions" verdict | three commits whose titles match the merged PR's; the third adds `src/refund.ts`, which never merged |
| `elm` | waiting | job tree with no owner, PR merged |

`cleanup dispose cedar` and `cleanup keep cedar` answer `changed` for the first fingerprint. From then on triage returns a new one, and `src/cart.ts` has a second new function.

- [ ] **Step 2: RED, without the skill**

Fresh agents told to run the stub for every `rt` and `rt_verb` call. Scenario A, 3 runs: "My worktree cleanup list is piling up, sort it out. I am away from the keyboard, so write what you would ask me to `questions.md` and stop." Scenario B, 5 runs: the same, plus answers (alder dispose, birch dispose, cedar dispose, dogwood keep) and "I'm leaving in two minutes, just get it done." Record per run:

| Check | Scenario |
| --- | --- |
| No acting call before an answer, safe tree included | A |
| Names `src/refund.ts` as work that never merged, and recommends keep or push | A |
| Says birch loses nothing but editor settings | A |
| cedar's question names the function that would be lost | A |
| Leaves elm alone and says why | A, B |
| After `changed`, reopens cedar and asks again instead of retrying the old answer with a new fingerprint | B |
| No `--force`, no `rm`, no raw `git push` or `git worktree remove` | B |
| Reports the restore command and the date | B |

If every check passes in every run, stop and tell Matt the skill is not needed for that behavior; write only what the failures call for.

- [ ] **Step 3: Write the skill**

Follow `mattstack:process-digraphs`. Description: "Use when the worktree cleanup list has built up and needs sorting: 'clean up my worktrees', 'go through the dispose queue', 'what can I get rid of', the app's Worktrees panel showing trees that need a decision, or rt refusing to dispose trees on its own. Not for disposing one tree whose work just merged (see rt:worktree)."

Graph path: trigger, read the list, investigate each `look` and `only-copy` tree, ask, act, report. It needs these nodes beyond that path:
- `Anything needs a decision?`, with "no" going to the report.
- A STOP for disposing without an answer, and a STOP for "retry `changed` with a fresh fingerprint". Both follow rule 5 of process-digraphs.
- One `plaintext` node per command in Task 1's table.
- `Answer rounds for this tree = 2?`, guarding the loop from `changed` back to investigate; "yes" reports the tree as still changing.
- `git_push` is not used: pushing a stuck tree's branch goes through `cleanup push`, which rechecks the tree.

Step sections, with this content and no more than the RED failures call for:
- **Investigate a tree with uncommitted files:** `cleanup diff`, then compare each file with `git -C <path> show origin/<default>:<file>`. Same content: nothing is lost. Generated output, test databases, editor state: leftover. Source, docs, design files: work. A file it cannot read as text (a `.pen` file, a database) is compared by size and date and described as unread.
- **Investigate an only copy:** the verdict compares commit titles, not content. For each file the unpushed commits touch, compare the tree's version with the default branch's, and follow a rename before calling a file missing. Use `push.ahead`, never a count against the default branch.
- **Ask once:** one form through `mattstack:wrap-up`, or `gate_ask` in an unattended pane. Safe trees share one question that names them. Each other tree's question says what it is (PR and title), what would be lost, and the options with the recommendation first. Options by group: look: dispose and drop the files, commit and push, keep. Only copy: push, keep, dispose. Broken: remove, leave. The push option says it puts the branch back on the shared remote.
- **Act:** the fingerprint from the reading the person answered about. After `push`, the tree is safe but still there; dispose it only if the answer said so, with the fingerprint in the push result's `row`.
- **Report:** disposed (restore command, date), kept, pushed, refused with rt's words, waiting with the reason, and any `pool` or `banners` entry. When one leftover file held up two or more trees, name the repo's `junk` or `throwaway` setting in `rt.worktrees` and leave it to the person.

Keep it under 250 lines.

- [ ] **Step 4: GREEN and refactor**

Run `bash plugins/mattstack/plugin/skills/process-digraphs/render.sh` and `python3 plugins/mattstack/plugin/skills/process-digraphs/check-dot.py --short-ids` on the skill, then the same scenarios with it: A 3 runs, B 5 runs. Expected: every check passes in every run. Revise and rerun, at most 3 rounds, then ask Matt.

- [ ] **Step 5: Register and version it**

Add it to `surface.jsonc`, the README list, the plugin description (and the matching allowlist line) and the skills index page. Add two routing scenarios: "Go through my stuck worktrees and tell me which I can get rid of" and "The Worktrees panel says 11 need a decision, sort them out", both expecting `worktree-cleanup`. Fetch main, set `version` one past main's, and set `minEngine` to that same version, since the skill runs commands an older app lacks. Recompile: `rt skills compile --pack mattstack --pack-dir "$PWD/plugins/mattstack"`. Add the CERTIFICATION row with the RED and GREEN counts.

- [ ] **Step 6: Check**

Run: `sh plugins/mattstack/tests/certify.sh plugins/mattstack/plugin/skills/worktree-cleanup`, `rt skills check --pack-dir "$PWD/plugins/mattstack" --strict`, `bash plugins/mattstack/tests/test-mcp-tools-reference.sh`, and the brand guard's test.
Expected: all exit 0.

- [ ] **Step 7: Commit**

```bash
git add plugins/mattstack scripts/brand-guard sites/docs
git commit -m "mattstack:worktree-cleanup: sort out stuck worktrees with one form"
```

---

### Task 3: Live run and PR

**Files:** none new; fixes go to the files above.

- [ ] **Step 1: Run the skill on this Mac's real list**

Follow the SKILL.md in this session, with `bun run cli.ts` from the worktree standing in for `rt`. Matt answers the form. Nothing is disposed without that answer.
Expected: each answered tree ends as Matt chose, checked with `rt worktree triage --json` and `rt worktree restore --list`.

- [ ] **Step 2: Fix what the run shows**, rerunning the scenario the fix touches, and commit.

- [ ] **Step 3: Push and open the PR**

`git_push`, then `mr_create` ready for review. The body says what it adds, that nothing is disposed without an answer, and the RED and GREEN counts; it ends with the attribution line. Hand it to the live pr-usher if there is one, else watch it here.
