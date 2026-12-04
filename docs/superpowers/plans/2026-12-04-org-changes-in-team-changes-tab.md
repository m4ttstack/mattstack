# Org Changes in Every Team's Changes Tab Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A team pack's Changes tab in the console lists and diffs every change to its org's `org/` folder, marked as org, with org secrets shown by name only.

**Architecture:** The server finds the org folder beside the pack's `teams/` folder and adds it as one `:(top,literal)` pathspec to the unfiltered history log and to the diff route's second (base) diff, which it replaces. Org paths map to the existing `base:<name>/<path>` coordinate under `org/packs/<name>/` and to a new `org:<path>` coordinate elsewhere. The client tags org commits, groups org files under an `org` folder in the tree, and renders secret files as "content hidden".

**Tech Stack:** Bun, Hono, TypeScript, React, Vitest, `@pierre/trees`.

**Spec:** `docs/superpowers/specs/2026-12-04-org-changes-in-team-changes-tab-design.md`

## Global Constraints

- Console only: no change to rt, its verbs or its JSON.
- Secret dirs are exactly `secrets` and `admin-secrets` under the org folder. Their content never appears in any API response; their file names may.
- A pack with no `org` folder beside its `teams` folder behaves exactly as today (same git calls, same response keys).
- An org scope that cannot be resolved, or an org diff that fails, never fails the route: the pack's own history or diff still answers.
- A history request with `verb` or `path` keeps today's narrowing; only the unfiltered pack view (`/api/skills/history?pack=<p>`) widens to `org/`.
- Run only targeted tests locally (`cd apps/console && bun run test -- <file>`); CI runs the full suite.
- Comments state a constraint the code cannot show, nothing else.

## Review Focus

1. **Git pathspec magic.** `:(top,exclude,literal)<dir>` must be accepted by real git and actually drop the secret dirs: Task 3 pins it with a real-git test in a temp repo, since every route test fakes git.
2. **Working-tree range** (`from=HEAD&to=working`): a dirty secret file must still come back by name only: Task 3 test.
3. **A pack outside an org clone** (the mattstack pack; a `teams` folder with no `org` sibling): no org scope and unchanged git argv: Tasks 1 and 2 tests.
4. **An org-only commit in a team that binds no base fill** (the `a880b73b` case): it must appear in the unfiltered history: Task 2 test.
5. **Org diff failure**: a failing org diff or name-only call drops out and the pack diff still answers with no `hiddenFiles`: Task 3 test.

---

### Task 1: Org scope and coordinates (`baseScopes.ts`)

**Files:**
- Modify: `apps/console/src/server/baseScopes.ts`
- Test: `apps/console/src/server/baseScopes.test.ts`

**Interfaces:**
- Produces:
  - `interface OrgScope { top: string }`: the org folder relative to the repo top, no trailing slash (`mattstack/org`).
  - `orgScopeFor(packDir: string, repoRoot: string, realpath: (p: string) => Promise<string>): Promise<OrgScope | null>`: walks up from `packDir` (inside `repoRoot`) to the nearest folder named `teams`; returns its sibling `org` when `realpath(<parent>/org)` resolves and that folder is inside `repoRoot`; else null. Never throws.
  - `orgPathspec(scope: OrgScope): string` → `:(top,literal)<top>`.
  - `SECRET_DIRS = ['secrets', 'admin-secrets'] as const`.
  - `secretPathspecs(scope): string[]` → `:(top,literal)<top>/<dir>` each.
  - `secretExcludes(scope): string[]` → `:(top,exclude,literal)<top>/<dir>` each.
  - `toOrgCoordinate(path: string, scope: OrgScope | null): string`: a repo-top path under `<top>/packs/<name>/` → `base:<name>/<rest>`; under `<top>/` otherwise → `org:<rest>`; anything else unchanged.
  - `mapDiffPaths(diff: string, coordinate: (repoPath: string) => string): string`: the header rewrite `rewriteDiffPaths` does today (`diff --git a/X b/Y`, `--- a/X`, `+++ b/X`, headers only, `/dev/null` untouched), with the path mapping passed in. `rewriteDiffPaths` becomes a call to it with `toBaseCoordinate`.

- [ ] **Step 1: Write the failing tests** in `baseScopes.test.ts`, using `/o/acme` as the repo root and a fake `realpath` that resolves only listed paths:
  - `orgScopeFor('/o/acme/mattstack/teams/acme/packs/acme', '/o/acme', resolves(['/o/acme/mattstack/org']))` → `{ top: 'mattstack/org' }`.
  - same pack dir, `realpath` rejecting every path → `null`.
  - pack dir `/o/repo/plugins/mattstack` (no `teams` ancestor) → `null`.
  - `toOrgCoordinate('mattstack/org/packs/acme-base/attachments/review-common/SKILL.md', scope)` → `'base:acme-base/attachments/review-common/SKILL.md'`.
  - `toOrgCoordinate('mattstack/org/settings.org.jsonc', scope)` → `'org:settings.org.jsonc'`.
  - `toOrgCoordinate('mattstack/teams/acme/packs/acme/x.md', scope)` and `toOrgCoordinate('x', null)` → unchanged.
  - `secretExcludes(scope)` → `[':(top,exclude,literal)mattstack/org/secrets', ':(top,exclude,literal)mattstack/org/admin-secrets']`.
  - `mapDiffPaths` over a two-file diff (one `org/packs/acme-base/...` file, one `org/settings.org.jsonc` file, a body line that repeats a header's text) with `p => toOrgCoordinate(p, scope)`: headers rewritten to `base:` and `org:`, body line untouched.
  - The existing `rewriteDiffPaths` tests stay green unchanged.

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/console && bun run test -- src/server/baseScopes.test.ts`
Expected: FAIL, `orgScopeFor` / `toOrgCoordinate` / `mapDiffPaths` not exported.

- [ ] **Step 3: Implement** the Interfaces above in `baseScopes.ts`; refactor `rewriteDiffPaths` onto `mapDiffPaths` (split the `diff --git` line at its ` b/` side the way `rewriteFilePair` does today).

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/console && bun run test -- src/server/baseScopes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/console/src/server/baseScopes.ts apps/console/src/server/baseScopes.test.ts
git commit -m "console: org scope and org coordinates for pack history"
```

### Task 2: History route widens to the org folder

**Files:**
- Modify: `apps/console/src/server/skills.ts` (the `/api/skills/history` handler, ~1434-1550; `SkillsHistoryResponse` doc comments)
- Test: `apps/console/src/server/skills.test.ts` (new `describe('skills history route: the org folder', ...)` beside the org base fill tests, reusing `ACME_*`, `acmeRt`, `acmeGit`, `acmeLog`)

**Interfaces:**
- Consumes: `orgScopeFor`, `orgPathspec`, `toOrgCoordinate` (Task 1).
- Produces: for an unfiltered request with an org scope, `basePathspecs` is `[orgPathspec(scope)]` (the base fill pathspecs are subsumed and dropped); commit `files` and `runtime.dirtyFiles` are in the `base:` / `org:` coordinates. `mountSkills`'s injected `realpath` is the one passed to `orgScopeFor`.

- [ ] **Step 1: Write the failing tests** (fake `realpath` resolves `/o/acme/mattstack/org`):
  - unfiltered `?pack=acme`: the log argv ends `['--', '.', ':(top,literal)mattstack/org']`; body `basePathspecs` is `[':(top,literal)mattstack/org']`.
  - a log naming `mattstack/org/packs/acme-base/attachments/review-common/SKILL.md` and `mattstack/org/settings.org.jsonc` (no binding in the composition: `acmeComposition([])`) → `commits[0].files` is `['base:acme-base/attachments/review-common/SKILL.md', 'org:settings.org.jsonc']`.
  - `?pack=acme&verb=plan` keeps today's argv (`['--', 'skills/plan', ':(top,literal)<ACME_BASE_TOP>']`).
  - `realpath` that resolves nothing (no org folder): unfiltered argv ends `['--', '.']` and the body has no `basePathspecs` key.
  - status argv carries the org pathspec, and a dirty `mattstack/org/settings.org.jsonc` reads `org:settings.org.jsonc` in `runtime.dirtyFiles`.

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/console && bun run test -- src/server/skills.test.ts -t "the org folder"`
Expected: FAIL on the argv and coordinates.

- [ ] **Step 3: Implement** in the history handler: when `files.length === 0 && !verb`, resolve `orgScopeFor(packDir, repoRoot, realpath)`; with a scope, use `[scope, orgPathspec(org)]` as the pathspecs and map paths with `toOrgCoordinate` (after `toBaseCoordinate`); otherwise today's code path. Update the `basePathspecs` and `dirtyFiles` doc comments to name the org folder and the `org:` coordinate.

- [ ] **Step 4: Run to verify they pass**

Run: `cd apps/console && bun run test -- src/server/skills.test.ts -t "skills history route"`
Expected: PASS, the existing history tests included.

- [ ] **Step 5: Commit**

```bash
git add apps/console/src/server/skills.ts apps/console/src/server/skills.test.ts
git commit -m "console: a team pack's history includes its org folder"
```

### Task 3: Diff route covers the org folder, secrets by name only

**Files:**
- Modify: `apps/console/src/server/skills.ts` (the `/api/skills/diff` handler, ~1551-1669; `SkillsDiffResponse`)
- Test: `apps/console/src/server/skills.test.ts` (new `describe('skills diff route: the org folder', ...)`)
- Test: `apps/console/src/server/baseScopes.realGit.test.ts` (new)

**Interfaces:**
- Consumes: `orgScopeFor`, `orgPathspec`, `secretPathspecs`, `secretExcludes`, `toOrgCoordinate`, `mapDiffPaths` (Task 1).
- Produces: `SkillsDiffResponse.hiddenFiles?: string[]`: changed secret files in the `org:` coordinate, present only when non-empty. With an org scope, `baseDiff` holds the org folder's hunks (secrets excluded) in the `base:` / `org:` coordinates and `basePathspecs` is `[orgPathspec, ...secretExcludes]`.

- [ ] **Step 1: Write the failing route tests** (fake git: the `--relative` call answers the pack diff, a `--name-only` call answers `mattstack/org/secrets/rt.json\n`, the other diff answers an org diff over `mattstack/org/packs/acme-base/attachments/review-common/SKILL.md`):
  - with an org scope: the second diff's argv ends `['--', ':(top,literal)mattstack/org', ':(top,exclude,literal)mattstack/org/secrets', ':(top,exclude,literal)mattstack/org/admin-secrets']`; `baseDiff` names `base:acme-base/attachments/review-common/SKILL.md`; `hiddenFiles` is `['org:secrets/rt.json']`; no response text contains the fake secret body `SECRET-VALUE`.
  - the name-only argv is `['-C', <packDir>, 'diff', '--name-only', <rev>, '--', ':(top,literal)mattstack/org/secrets', ':(top,literal)mattstack/org/admin-secrets']`.
  - `from=HEAD&to=working`: same shape, `hiddenFiles` from the working tree.
  - the org diff exits non-zero: 200, pack diff only, no `baseDiff`, no `hiddenFiles`.
  - no org folder: today's base-fill behaviour, byte for byte (the existing `org base fills` diff tests stay green).

- [ ] **Step 2: Write the failing real-git test** `baseScopes.realGit.test.ts`: in a `mkdtemp` repo, commit `mattstack/org/settings.org.jsonc` and `mattstack/org/secrets/rt.json`, change both, commit again; run `git diff --name-only HEAD~1 HEAD -- :(top,literal)mattstack/org <...secretExcludes>` with `execFileSync('git', ...)` → lists only `mattstack/org/settings.org.jsonc`; and with `secretPathspecs` → lists only `mattstack/org/secrets/rt.json`.

- [ ] **Step 3: Run to verify they fail**

Run: `cd apps/console && bun run test -- src/server/skills.test.ts -t "the org folder" src/server/baseScopes.realGit.test.ts`
Expected: route tests FAIL; the real-git test may already pass (it pins git's pathspec behaviour, not new code).

- [ ] **Step 4: Implement** in the diff handler: after the pack diff, resolve the org scope; with one, run the org diff over `[orgPathspec, ...secretExcludes]` (no `--relative`), rewrite with `mapDiffPaths(_, p => toOrgCoordinate(p, org))`, bound it with the shared byte cap as today, then run the name-only call over `secretPathspecs` and set `hiddenFiles` when it lists any; either call failing drops only its own part. Without a scope, today's base-fill branch. Document `hiddenFiles` and the widened `baseDiff`/`basePathspecs` on `SkillsDiffResponse`.

- [ ] **Step 5: Run to verify they pass**

Run: `cd apps/console && bun run test -- src/server/skills.test.ts -t "skills diff route" src/server/baseScopes.realGit.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/console/src/server/skills.ts apps/console/src/server/skills.test.ts apps/console/src/server/baseScopes.realGit.test.ts
git commit -m "console: a team pack's diff covers its org folder, secrets by name only"
```

### Task 4: Client: org tag, org folder in the tree, hidden secrets

**Files:**
- Create: `apps/console/src/app/wiring/orgPaths.ts`
- Modify: `apps/console/src/app/wiring/PackHistory.tsx` (`commitRow`; the `files` memo ~503-515)
- Modify: `apps/console/src/app/wiring/PackHistory.module.css` (`.org` chip, styled like `.uncompiled`)
- Modify: `apps/console/src/app/wiring/CommitDiff.tsx` (`DiffFile.hidden`; render)
- Modify: `apps/console/src/app/wiring/DiffFileTree.tsx` (tree paths through `treePathOf`)
- Modify: `apps/console/AGENTS.md` ("Org base packs" bullet)
- Test: `apps/console/src/app/wiring/orgPaths.test.ts` (new), `apps/console/src/app/wiring/__tests__/PackHistory.test.tsx`, `apps/console/src/app/wiring/__tests__/CommitDiff.test.tsx`, `apps/console/src/app/wiring/__tests__/DiffFileTreePaths.test.ts`

**Interfaces:**
- Consumes: history `commits[].files` and diff `hiddenFiles` / `baseDiff` (Tasks 2, 3).
- Produces:
  - `isOrgPath(path: string): boolean`: starts with `base:` or `org:`.
  - `treePathOf(path: string): string`: `base:<name>/<rest>` → `org/packs/<name>/<rest>`; `org:<rest>` → `org/<rest>`; else unchanged.
  - `DiffFile.hidden?: true`.

- [ ] **Step 1: Write the failing tests**
  - `orgPaths.test.ts`: `isOrgPath('base:acme-base/a.md')`, `isOrgPath('org:settings.org.jsonc')` true, `isOrgPath('skills/plan/SKILL.md')` false; `treePathOf` for all three.
  - `PackHistory.test.tsx`: a commit whose `files` include `base:acme-base/attachments/review-common/SKILL.md` shows `getByTestId('org-<shortSha>')` with text `org`; a commit with only pack files has no such element. A diff response with `hiddenFiles: ['org:secrets/rt.json']` lists that file in the tree, and opening it shows `Content hidden: org secrets never show here.` and no patch.
  - `DiffFileTreePaths.test.ts`: pack files plus `base:acme-base/x.md` and `org:settings.org.jsonc` → the org files sit under an `org` top folder and selecting one calls `onSelect` with the original `base:` / `org:` path.

- [ ] **Step 2: Run to verify they fail**

Run: `cd apps/console && bun run test -- src/app/wiring/orgPaths.test.ts src/app/wiring/__tests__/PackHistory.test.tsx src/app/wiring/__tests__/CommitDiff.test.tsx src/app/wiring/__tests__/DiffFileTreePaths.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**
  - `orgPaths.ts` per Interfaces.
  - `commitRow`: after the sha in `.meta`, `{commit.files.some(isOrgPath) && <span className={classes.org} data-testid={`org-${commit.shortSha}`}>org</span>}`.
  - `files` memo: append `{ path, patch: '', added: 0, removed: 0, hidden: true }` for each `diff.data.hiddenFiles` entry.
  - `CommitDiff`: an open file with `hidden` renders `<Text size="sm" c="dimmed">Content hidden: org secrets never show here.</Text>` under its file header in place of `PatchView`.
  - `DiffFileTree`: run every path through `treePathOf` before `sharedFolder`/`compactPaths`, keeping a tree-path → original-path map so `selected`, the decorations and `onSelect` stay on original paths.
  - `AGENTS.md` "Org base packs" bullet: a team pack's unfiltered Changes view includes its whole org folder; other org paths read `org:<path>`; org secrets show by name only, as content hidden.

- [ ] **Step 4: Run to verify they pass**, plus the app's static gates

Run: `cd apps/console && bun run test -- src/app/wiring/orgPaths.test.ts src/app/wiring/__tests__/PackHistory.test.tsx src/app/wiring/__tests__/CommitDiff.test.tsx src/app/wiring/__tests__/DiffFileTreePaths.test.ts && cd ../.. && bun run console:typecheck && bun run console:lint`
Expected: PASS, no type or lint errors.

- [ ] **Step 5: Commit**

```bash
git add apps/console/src/app/wiring apps/console/AGENTS.md
git commit -m "console: tag org commits and group org files in the Changes tab"
```

### Task 5: See it rendered

**Files:** none (evidence only).

- [ ] **Step 1: Put the console live on this worktree**: `deck live console on --worktree console-org-changes`, then `deck list` for its localhost URL (never the `.mattstack` URL).
- [ ] **Step 2: Open the claimview pack's Changes tab with Fast Browser** at commit `a880b73b`: the row shows the `org` chip, the tree shows `org ∕ packs ∕ assured-base ∕ … ∕ review-common/SKILL.md`, and opening it shows the new "Review as the engineer…" paragraph. Screenshot light and dark.
- [ ] **Step 3: Check a commit that touched `org/secrets`** (`git log --oneline -- mattstack/org/secrets` in the org clone): the file shows, opens to "Content hidden", and no secret text is on the page.
- [ ] **Step 4: Say plainly what looks wrong**, fix it in the owning task's files, and recheck both schemes. Add one Human Todos `image` item with the light and dark screenshots for Matt.
- [ ] **Step 5: `deck live console off`** once Matt has looked.
