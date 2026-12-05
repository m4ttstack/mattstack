# horsey release 1, plan 3: The Text Sweep

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every sentence a user reads names the product horsey, while identifiers, paths, keys, hosts, packages and the skill prefix keep mattstack.

**Architecture:** A candidates script lists every quoted string or prose line that says "mattstack" and is not one of the kept forms, per area. Each task sweeps one area by hand from that list, updates the tests and byte-frozen assertions that pin those strings in the same commit, and shrinks the script's allowlist. The last task turns the script into a guard.

**Tech Stack:** Bun + TypeScript, Swift, Docusaurus (`sites/docs`), Markdown skills.

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("User-facing text", "Local URLs and URL scheme", "Brand"); inventory "says" list.

## Global Constraints

- **The rule:** a string changes when a user reads it as the product's name. An identifier, path, key, label, host, package, manifest name or the skill prefix stays.
- **Stays, named so the sweep leaves them** (spec): the `~/.mattstack` folder and `MATTSTACK_*` env vars; `<app>.mattstack` hosts and `https://board.mattstack`-style URLs; `mattstack://` links rt and the app print; `@mattstack/*` packages; `mattstack:` skill names, `plugins/mattstack`, the `mattstack` marketplace and `/plugin` plugin names; settings keys (`mattstack.appPath`, `mattstack.roster`); keychain services `mattstack-age-key`, `mattstack-signing-key`, account `mattstack`; notary profile `mattstack-notary`; the home repo's commit identity `mattstack` / `home@mattstack.local`; the tray's `/health` `"app":"mattstack"`; the MCP server name; CI cache keys; the herdr session `mattstack-bg`; bundle ids and launchd labels; `mattstack.deck.json`; deck's board section `key`; the executable names; fork labels ("mattstack fork", "the mattstack build"); the GitHub org `m4ttstack`; mattstack named as the publisher.
- **Mixed sentences keep the host**: "Open .mattstack links in the horsey window". The sweep is by hand, never find-and-replace.
- The app's file name in prose is `horsey.app` (plan 2 ships it).
- Every setup sentence lives in both `lib/setup/form.ts` and `rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift`; they change in the same commit.
- New things setup creates carry the new name: the Slack app `horsey (<slug>)`, forge token names. Existing ones keep theirs.
- Byte-frozen strings (e2e, pty, `--json` envelopes, usage strings, chat frames) change only with their assertions in the same commit (spec anti-goal). Run `bun run test:all`, or at least the e2e or pty file covering the surface, before calling a task done.
- Editing a skill or rule: load `superpowers:writing-skills`, and `mattstack:editing-skills` for anything under `plugins/` or `skills/`.
- Docs pages: follow `rt:docs` (`docs:gen` for generated reference, the lint gate, look at each touched page in Fast Browser in both colour schemes).
- UI copy: `rt:ui-copy`. No em dashes.
- Per the iterating-tests rule, snapshot baselines change only after Matt has looked (the setup window's live session re-records them).

## Review Focus

- A sentence with both the product and a host or path ("mattstack opens https://board.mattstack"): only the product word changes.
- A string that is both shown and parsed (a `--json` field, a log line a test greps, a label a test clicks): its consumers change with it, or it stays.
- A `mattstack:` skill reference or `/mattstack:` slash command in prose next to the product name: the prefix stays until release 2.
- The join page on mattstack.dev and the app's join flow name the app the same way after release B (spec, "Brand").
- `rt --help`'s first line: the horsey wordmark line, and the command list still says `rt`.

---

### Task 1: The candidates script

**Files:**
- Create: `scripts/horsey-copy-candidates.ts`
- Test: create `scripts/__tests__/horsey-copy-candidates.test.ts`

**Interfaces:**
- Produces: `bun scripts/horsey-copy-candidates.ts [--area <name>] [--json]`. Areas: `tray` (`rt-tray/Sources*` minus `FastSetupSnapshot.swift`, which only the `setup` area lists, so Task 3 changes it in the same commit as `form.ts`), `setup` (`lib/setup/**`, `FastSetupSnapshot.swift`), `cli` (`cli.ts`, `commands/**`, `lib/**` minus setup, `lib/command-tree-def.ts`), `apps` (`apps/**`), `plugins` (`plugins/**`, `skills/**`, `mods/**`, `marketplace/**`, `extensions/**`), `docs` (`sites/docs/docs/**`, `README.md`, `**/README.md`). Exported `isCandidate(line: string): boolean` and `candidates(area): {file, line, text}[]`, skipping tests and `docs/superpowers/**`. Each area has an allowlist file `scripts/horsey-copy-allowlist/<area>.txt` of `path:line-text` entries for strings reviewed and kept.
- `isCandidate` is true for a line with `mattstack` (any case) that is not only kept forms: it ignores `mattstack` followed by `/`, `.json`, `-age-key`, `-signing-key`, `-notary`, `-bg`, `:` (skill), `_` or `.appPath`/`.roster`; preceded by `@`, `.` (host), `~/.`, `m4ttstack/` (repo, plan 4), `com.`, `MATTSTACK_`; and ignores code identifiers (`mattstack` adjacent to `[A-Za-z0-9]` on either side, e.g. `isMattstackRemote`, `MattstackCore`).

- [ ] **Step 1: Write the failing tests** for `candidates`: `FastSetupSnapshot.swift` appears under `setup` and never under `tray`. For `isCandidate`: true for `"mattstack is not open"`, `title: "mattstack"`, `# What mattstack does`; false for `~/.mattstack/rt`, `https://board.mattstack`, `@mattstack/ui`, `/mattstack:work`, `com.mattstack.app`, `MATTSTACK_FLAVOR`, `mattstack-notary`, `MattstackCore`; true for `"Open .mattstack links in the mattstack window"` (one product word remains).
- [ ] **Step 2: Run them to see them fail.** `bun test scripts/__tests__/horsey-copy-candidates.test.ts`
- [ ] **Step 3: Implement**, with empty allowlists.
- [ ] **Step 4: Run the tests**; run the script per area and paste the per-area counts into the commit message.
- [ ] **Step 5: Commit** `scripts: list the horsey copy candidates`

### Task 2: The tray app's text

**Files:**
- Modify: every file `bun scripts/horsey-copy-candidates.ts --area tray` lists, first among them the menu bar title, the about box, `AppDelegate.swift` alerts (the move-to-Applications alert at ~857), `FlavorHandoff.swift` copy (`FlavorStandDownCopy`, `FlavorSwitchCopy`, `devTakeoverUnavailable`), `Sources-core/Needs/NeedModels.swift:23-29` prompts, `Sources/Setup/ChecklistRowSnapshot.swift`, notifications, the test-drive banner
- Test: the Swift checks that pin these strings (`swift run mattstack-checks` lists failures), `rt-tray/Tests/stub-rt/stub.ts`

- [ ] **Step 1: List the candidates** and decide each: change, or keep with an allowlist entry and reason.
- [ ] **Step 2: Update the checks that pin the changed strings to the new copy**; run `cd rt-tray && swift run mattstack-checks` to see them fail.
- [ ] **Step 3: Change the strings.**
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks` and `bun test rt-tray/Tests/stub-rt`; the area's candidate list is empty.
- [ ] **Step 5: Commit** `tray: say horsey`

### Task 3: Setup's text, both copies

**Files:**
- Modify: `lib/setup/form.ts` with `rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift`; the rest of the `setup` area list (`lib/setup/{apply,emit,need,permissions,state,update}.ts`, `steps/{deck,home,services,settings,step-utils,tools}.ts`, `validators/{mac,tools,rt-health}.ts`, `uninstall.ts`); the Slack app name and forge token name builders
- Test: `lib/setup/__tests__/**` that pin the strings, the setup snapshot parity check between `form.ts` and `FastSetupSnapshot.swift`, the e2e setup tests

**Interfaces:**
- Produces: new Slack apps named `horsey (<slug>)`; new forge tokens named with `horsey`. Code that *finds* an existing Slack app or token by its name accepts both names.

- [ ] **Step 1: List the candidates and decide each.**
- [ ] **Step 2: Update the pinning tests**, including one that an existing `mattstack (<slug>)` Slack app is still found and reused; run them to see them fail.
- [ ] **Step 3: Change the strings in both copies together.**
- [ ] **Step 4: Run** `bun test lib/setup` and the e2e setup files; `cd rt-tray && swift run mattstack-checks FastSetup`.
- [ ] **Step 5: Commit** `setup: say horsey`

### Task 4: rt's CLI text

**Files:**
- Modify: the `cli` area list: `cli.ts`, `commands/{apps,daemon,home,post-install,services,settings,setup,state-backup-init,uninstall}.ts`, `lib/command-tree-def.ts:3276-3312` and every other description, `lib/{daemon-config,notifier}.ts`, `lib/home/age-key.ts`, `lib/secrets/store.ts`, `lib/state/backup-{lfs,tools}.ts`, `lib/team/invite.ts:90-95` (the paste block's product words, keeping `mattstack://join/`), `packages/rt-client/src/settings/registry-defs.ts:457-462` (description only)
- Regenerate: `bun run docs:gen`
- Test: the commands' tests, `lib/team/__tests__/invite.test.ts:183,372`, `commands/__tests__/team.test.ts:1041`, `rt-tray/Tests/stub-rt/stub.ts:934`, `e2e/` and `e2e/pty/` files that assert help or usage text

**Interfaces:**
- Produces: `rt --help`'s first line is `horsey: an agentic application stack for engineers` (the og image's tagline), then the apps by their plain names; the command stays `rt`.

- [ ] **Step 1: List the candidates and decide each.**
- [ ] **Step 2: Update the pinning tests and frozen assertions**; run them to see them fail.
- [ ] **Step 3: Change the strings**; run `bun run docs:gen`.
- [ ] **Step 4: Run** the touched tests, `bun run test:e2e` filtered to the help and team files, and `bun run test:pty` if any glitter or rt-ui text changed; `bun run docs:check`.
- [ ] **Step 5: Commit** `rt: say horsey`

### Task 5: The served apps

**Files:**
- Modify: `apps/console/index.html` (`<title>` from `mattstack-console`), `apps/deck/core/board/logic.ts:223` (the section's label, not its `key`), `apps/deck/src/registry/lifecycle.ts:5` (the manager label), `apps/chat/src/server/fixtures.ts`, and the rest of the `apps` area list (mock text under `apps/chat/design/**` included)
- Test: each app's suite (`bun run <app>:test`), the deck DOM tests (`bun run --cwd apps/deck test:dom`)

- [ ] **Step 1: List the candidates and decide each.**
- [ ] **Step 2: Update the pinning tests**; run them to see them fail.
- [ ] **Step 3: Change the strings.**
- [ ] **Step 4: Run the suites**; look at the console tab title and deck's board in Fast Browser at their localhost URLs (`deck list`), light and dark.
- [ ] **Step 5: Commit** `apps: say horsey`

### Task 6: Plugin, marketplace and skill prose

**Files:**
- Modify: the `plugins` area list: plugin and marketplace `description` fields (`plugins/*/.claude-plugin/plugin.json`, `marketplace/marketplace.json`, `marketplace/README.md`), the mods' user-read strings (`mods/gate-form/src/board-band.tsx:8`, `mods/gate-form/src/register.tsx:76`, the kit-gallery titles, the other mods' bands and toasts), the VS Code extensions' `displayName`/`description` and README prose (`extensions/vscode/*`), skill and rule prose that names the product (`plugins/mattstack/**`, `skills/**`, team pack sources in this repo), `plugins/mattstack/attachments/parameterized-skills/scripts/merge-manifests.sh:13,17`, `plugins/mattstack/hooks/load-skill.ts:98`
- Recompile: `rt skills compile` for every compiled verb whose sources changed
- Test: `rt skills check`, `claude plugin test plugins/mattstack`, `bun run mods:test`

- [ ] **Step 1: Load writing-skills and editing-skills; list the candidates and decide each.** Skill names and `mattstack:` references stay.
- [ ] **Step 2: Change the prose**; bump `plugin.json` versions per `mattstack:editing-skills`. Right before the PR merges, re-merge `main` and set each bumped `plugin.json` one past `main`'s (the plugin version race).
- [ ] **Step 3: Recompile and run the checks.**
- [ ] **Step 4: Commit** `plugins: say horsey in descriptions and prose`

### Task 7: Docs and READMEs

**Files:**
- Modify: the `docs` area list: `sites/docs/docs/**` hand-written pages (the app's file name, paths and on-screen labels now `horsey.app`), `README.md` and package READMEs (mattstack named only as the publisher)
- Check: `sites/home` join page wording against the app's join flow from Task 3

- [ ] **Step 1: Follow `rt:docs`**: list the candidates and decide each.
- [ ] **Step 2: Change the pages**; lint each touched page (`python3 skills/doc-standards/scripts/check_docs.py <page> --no-vale`).
- [ ] **Step 3: Run** `bun run docs:check` and `bun run docs:build`; look at each touched page in Fast Browser, light and dark.
- [ ] **Step 4: Commit** `docs: say horsey`

### Task 8: The guard

**Files:**
- Create: `scripts/__tests__/no-mattstack-copy.test.ts`
- Modify: `scripts/__tests__/no-single-app-name.test.ts` (plan 1): drop the "copy, plan 3" allowlist entries

- [ ] **Step 1: Write the test**: for every area, `candidates(area)` minus that area's allowlist is empty.
- [ ] **Step 2: Run it**: `bun test scripts/__tests__/no-mattstack-copy.test.ts scripts/__tests__/no-single-app-name.test.ts`. A hit is a missed string: fix it in its area's task, or allowlist it with a reason.
- [ ] **Step 3: Commit** `guard: user-facing text says horsey`
