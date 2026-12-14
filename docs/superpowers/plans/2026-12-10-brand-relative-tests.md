# Brand-relative tests Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After `rebrand.ts <Name> --repo <repo>`, every test suite passes with no test edits; a nightly rehearsal keeps it so; the old-or-new-name lookup tests come back against a fixture brand.

**Architecture:** A rehearsal script copies the working tree, renames the copy and runs chosen suites. It is built first and is the failing test for every later task: a conversion task is done when the rehearsal shows none of its tests failing. Lookups that search the brand's names take a `Brand` (default: the live one), so tests pass a two-name fixture brand. The nightly macOS workflow runs the rehearsal over every suite.

**Tech Stack:** Bun/TypeScript (rt, apps, mods), Swift (`mattstack-checks`), bash (VM shell tests), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-09-brand-relative-tests-design.md`

## Global Constraints

- The rehearsal name is `Zinnober`, repo `zinnober` (collides with nothing in the tree today). Never `Horsey`.
- The brand stays a static import. No env var or global switches the brand in product code.
- A converted assertion keeps the whole expected string; only the name inside it reads the brand.
- Identities stay literal (`.claude/rules/brand.md`): `~/.mattstack`, bundle ids, settings keys, org data paths, the `mattstack` plugin and its `mattstack:` prefix. A test pinning one keeps it.
- No change to product behavior; product code changes only to let a test pass a brand in.
- Targeted tests locally (the rehearsal for the task's suite counts as one); full suites in CI.
- Built binaries run only under an isolated HOME.
- No em or en dashes in new text; no ticket ids. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- A plugin whose hook bundle changes gets its `mods/<name>/mod.json` version bumped one past main.

## Review Focus

1. **Uncommitted work in the rehearsal copy.** A conversion run before commit must be renamed with its edits in place, or every task's RED/GREEN lies. Pinned in Task 1 (`copyTree` copies untracked and modified files).
2. **A converted test that passes on both brands because it stopped checking.** `toContain(" manages who can reach")` passes either way. Every conversion task's final step re-runs its files on the unrenamed tree and the rehearsal, and the reviewer reads the diff for loosened assertions.
3. **The fixture brand leaking into a later test file.** bun runs many files in one process; a fixture must be a value passed in, never a mutated module. Pinned in Task 3 (`fixtureBrand` returns a fresh frozen `Brand`; the live `brand` is asserted unchanged after).
4. **A two-name lookup that prefers the wrong name.** Next name first, then current, then previous (`derive`'s `allNames` order). Pinned in Task 3 and Task 4 (both-present cases).
5. **The rehearsal going red for a reason other than a pinned name** (runner setup, a missing tool). Task 12 runs it once on a PR touching the workflow and requires green before merge.

---

### Task 1: The rename rehearsal

**Files:**
- Create: `scripts/ci/rename-rehearsal.ts`
- Test: `scripts/__tests__/rename-rehearsal.test.ts`

**Interfaces:**
- Produces:
  - `export type SuiteId = "unit" | "apps" | "mods" | "e2e" | "pty" | "ui" | "deck-dom" | "plugins" | "vm" | "swift"`
  - `export const SUITES: Record<SuiteId, { label: string; steps: string[][]; cwd?: string }>`: the commands from the spec's Goals (unit = `bun run test`; apps = `scripts/turbo.sh test --continue --output-logs=errors-only`; mods = `bun run mods:test`; e2e/pty build `dist/rt` as `e2e.yml` does, codesign ad hoc, set `RT_BINARY`; ui = `bun run ui:test`; deck-dom = `bun run --cwd apps/deck test:dom`; plugins = `claude plugin test plugins/<each of the five>`, plugin-mattstack's hook test list and `desc-test.spec.ts` as in `checks.yml`, and `test-check-dot.sh`; vm = `bash rt-tray/vm/check-vm-scripts.sh`; swift = `scripts/fetch-deps.sh arm64` then `swift run --package-path rt-tray mattstack-checks`)
  - `export function copyTree(src: string, dest: string): void`: tracked and untracked-not-ignored files from the working tree (`git ls-files -co --exclude-standard -z`), contents as on disk
  - `export async function rehearse(opts: { suites: SuiteId[]; name: string; repo: string; keep: boolean }): Promise<{ suite: SuiteId; ok: boolean; log: string }[]>`
  - CLI: `bun scripts/ci/rename-rehearsal.ts --suites unit,apps [--keep]`; defaults `name=Zinnober`, `repo=zinnober`; prints one line per suite (`unit ok` / `unit FAILED <log path>`), exits 1 on any failure; `--keep` leaves the copy and prints its path.

- [ ] **Step 1: Write the failing tests**

```ts
test("copyTree carries an uncommitted edit and an untracked file, never an ignored one", () => {
  // temp git repo: committed a.txt, then a.txt modified, b.txt untracked, node_modules/x ignored
  copyTree(src, dest);
  expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("edited");
  expect(existsSync(join(dest, "b.txt"))).toBe(true);
  expect(existsSync(join(dest, "node_modules/x"))).toBe(false);
});
test("every suite the spec names has steps", () => {
  expect(Object.keys(SUITES).sort()).toEqual(["apps","deck-dom","e2e","mods","plugins","pty","swift","ui","unit","vm"]);
  for (const s of Object.values(SUITES)) expect(s.steps.length).toBeGreaterThan(0);
});
test("plugins runs claude plugin test for each plugin checks.yml tests", () => {
  const tested = SUITES.plugins.steps.filter((s) => s[0] === "claude" && s[1] === "plugin" && s[2] === "test").map((s) => s[3]);
  const inCi = [...readFileSync(".github/workflows/checks.yml", "utf8").matchAll(/claude plugin test (\S+)/g)].map((m) => m[1]);
  expect([...new Set(tested)].sort()).toEqual([...new Set(inCi)].sort());
});
```

- [ ] **Step 2: Run, expect FAIL** `bun test scripts/__tests__/rename-rehearsal.test.ts` (module missing).
- [ ] **Step 3: Implement.** `rehearse` makes a temp dir, `copyTree`, `bun install --frozen-lockfile`, `bun scripts/rebrand.ts <name> --repo <repo> --root <copy>`, then each suite's steps in the copy under its own log; it never pushes, signs with a real identity or publishes. Removes the copy unless `keep`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Measure.** `bun scripts/ci/rename-rehearsal.ts --suites unit,apps,mods,e2e,deck-dom,plugins,swift`. Expected: failures in the files the spec's table names (about 397 tests; `chat-face-png` and the e2e plugin scaffold may also fail on this Mac and are out of scope). `--suites pty,ui,vm` expected all ok. Record the failing files per suite in the SDD ledger: they are the RED for Tasks 7 to 11.
- [ ] **Step 6: Commit** `add the rename rehearsal`.

### Task 2: The two leftovers

**Files:** Modify `rt-tray/Sources/Window/SplashView.swift:43`, `commands/__tests__/services.test.ts:89`

- [ ] **Step 1:** Reword the comment to "The per-flavor accent from the set's source/make-icon.swift (prodPalette.fg / devPalette.fg):".
- [ ] **Step 2:** Replace the one-element `for` with the single test it generates, same name and body.
- [ ] **Step 3:** `bun test commands/__tests__/services.test.ts` PASS; `swift build --package-path rt-tray --product rt-tray` succeeds.
- [ ] **Step 4: Commit** `tidy: splash accent comment, services test loop`.

### Task 3: Fixture brand, tray paths and app swap

**Files:**
- Create: `packages/brand/test/fixture.ts`
- Modify: `lib/rt-paths.ts:374-412`, `lib/release/app-swap.ts:29-48`, `lib/deps/resolve.ts:37` (only if it must follow)
- Test: `packages/brand/src/__tests__/fixture.test.ts`, `lib/__tests__/rt-paths.test.ts`, `lib/release/__tests__/app-swap.test.ts`

**Interfaces:**
- Produces:
  - `export function fixtureBrand(over: Partial<Pick<BrandFile, "nextNames" | "previousNames" | "previousRepos">>): Brand`: `derive({ ...committedBrandFile, ...over })`, a new frozen value per call
  - `trayBundleNames(flavor: TrayFlavor, b: Brand = brand): readonly string[]` (`b.allBundleNames(flavor)`)
  - `trayAppCandidates(flavor: TrayFlavor, b: Brand = brand): string[]`
  - `installedTrayAppPath(flavor: TrayFlavor, exists = existsSync, b: Brand = brand): string | null`
  - `devAppAnchor(b: Brand = brand): string`; `DEV_APP_ANCHOR = devAppAnchor()` stays exported
  - `installedAppPath(seams, flavor)` and `bundleInDir(seams, dir, flavor)` read `seams.brand ?? brand`; `AppSwapSeams` gains `brand?: Brand`
  - `TRAY_APP_BUNDLES`, `DEV_TRAY_APP_BUNDLES` unchanged for callers.

- [ ] **Step 1: Write the failing tests.** `fixture.test.ts`: `fixtureBrand({ nextNames: ["other"] }).allNames` equals `["other", brand.name]`, and `brand.allNames` is unchanged afterwards. Restore from `3b4be3d^` and rewrite against `const two = fixtureBrand({ nextNames: ["other"] })`, with `other.app` / `other-dev.app` as the new names and `brand.bundleName(...)` as the current:
  - `rt-paths.test.ts`, "the brand's app names": for prod and dev, finds the new name when only it exists; finds the current when only it exists; picks the new when both exist; a setting naming the current beats `/Applications/<new>`; a setting naming a gone `/Applications/<current>` falls through to the new; finds `~/Applications/<new>` when `/Applications` holds neither.
  - `app-swap.test.ts`, "either app name": `installedAppPath` picks new, then current, then the default; `bundleInDir` finds either in a listing, new first, null for neither; `devAppAnchor(two)` matches `/Applications/other-dev.app/Contents/MacOS/x` and `/opt/apps/<current>-dev.app/Contents/MacOS/x`, not `/Applications/otherXdev.app/Contents/MacOS/x`.
- [ ] **Step 2: Run, expect FAIL** (no `fixtureBrand`, extra parameters ignored).
- [ ] **Step 3: Implement** the signatures above.
- [ ] **Step 4: Run** the three test files PASS; `bun scripts/ci/rename-rehearsal.ts --suites unit` shows none of these three files failing.
- [ ] **Step 5: Commit** `brand: tray lookups take a brand; either-name tests return`.

### Task 4: Release legs

**Files:**
- Modify: `lib/release/verify.ts:71`, `lib/release/update-machine.ts:425`, `lib/dev/dev-app.ts:38,121`, the post-install sweep `runPostInstall` reaches (`commands/post-install.ts` and what it calls)
- Test: `lib/release/__tests__/verify.test.ts`, `lib/release/__tests__/update-machine.test.ts`, `lib/dev/__tests__/dev-app.test.ts`, `lib/__tests__/post-install-sweep.test.ts`

**Interfaces:**
- Consumes: Task 3's `fixtureBrand`, `seams.brand`, `trayBundleNames(flavor, b)`.
- Produces: `VerifySeams`, `UpdateMachineSeams` (via `AppSwapSeams`), `DevAppInstallSeams` and `ApplyDeps` gain `brand?: Brand`; every name read in these legs goes through `seams.brand ?? brand`.

- [ ] **Step 1: Restore the tests** from `3b4be3d^`, rewritten with `fixtureBrand({ nextNames: ["other"] })` passed through the seams:
  - verify: a release published under another of the product's names counts its own disk image and zip.
  - update-machine: a DMG holding `other.app` installs over the current app on disk, never beside it; a DMG holding the current installs over `other.app`; both on disk installs over `other.app` and never removes the current; a release under another name downloads the disk image its SHA256SUMS lists; the dev leg swaps a build that emits `other-dev.app` over the dev app on disk; pgrep gets the anchor matching either dev name.
  - dev-app: a release under another name keeps its own dev zip name; reads the dev app installed as `other-dev.app`; a zip holding `other-dev.app` goes to the default path when none is installed; a zip holding the current is swapped over `other-dev.app`, never beside it; a zip holding both installs `other-dev.app`.
  - post-install sweep: real install at `~/Applications/other.app` removes only the stale `~/Applications/<current>.app`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** the seams.
- [ ] **Step 4: Run** the four files PASS.
- [ ] **Step 5: Commit** `brand: release legs take a brand; either-name tests return`.

### Task 5: Setup, uninstall, dev setup and invites

**Files:**
- Modify: `lib/setup/uninstall.ts`, `lib/setup/validators/rt-health.ts` (the app-to-open lookup), `lib/dev/setup.ts`, `lib/dev/stages.ts:10`, `lib/team/invite-crypto.ts:78`
- Test: `lib/setup/__tests__/uninstall.test.ts`, `lib/setup/__tests__/validators-rt-health.test.ts`, `lib/dev/__tests__/setup.test.ts`, `lib/team/__tests__/invite*.test.ts`, `lib/team/fixtures/invite-code-inputs.json`

**Interfaces:**
- Produces: `UninstallSeams`, `Probes` (or the rt-health validator's own seam) and `DevSeams` gain `brand?: Brand`; `isMattstackRemote(url: string, b: Brand = brand): boolean`; the invite parser that matches URL schemes takes `b: Brand = brand`.

- [ ] **Step 1: Restore the tests** against `fixtureBrand`:
  - uninstall: dev uninstall with both prod copies installed names the new one and keeps deck's rows; dev uninstall plan with both trashes neither; prod uninstall with both trashes the new one and leaves the current.
  - rt-health: the app to open is the one on disk, under either name.
  - dev setup: the dev app and the way back are the bundles on disk, under either name; deck is the dev app's own on disk, under either name; the repo under its previous name (`fixtureBrand({ previousRepos: ["oldrepo"] })`, `isMattstackRemote("git@github.com:<owner>/oldrepo.git", b)` is true).
  - invites: `invite-code-inputs.json` regains the old-scheme join rows, written with a placeholder scheme the test fills from `fixtureBrand({ nextNames: ["other"] })`; an `other://join/...` link parses under that brand and is refused under the live one.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files PASS.
- [ ] **Step 5: Commit** `brand: setup, dev setup and invites take a brand; either-name tests return`.

### Task 6: Swift and shell lookups

**Files:**
- Modify: `rt-tray/Sources-core/Launch/DevLoginLink.swift`, `OpenLink.swift`, the staged dev app, launch and flavor-launch sources that read `Brand.allNames` or the bundle lists
- Test: `rt-tray/Tests/MattstackCoreChecks/{StagedDevAppChecks,DevLoginLinkChecks,OpenLinkChecks,LaunchChecks,FlavorLaunchChecks}.swift`, `rt-tray/vm/lib/__tests__/common.test.sh`

**Interfaces:**
- Produces: each Swift entry point that searches names takes `names: [String] = Brand.allNames` (or the bundle-name list) as its last parameter; callers unchanged.

- [ ] **Step 1: Restore the checks** from `3b4be3d^` with `["other", Brand.name]` as the list: parses `other://` links; finds `other-dev.app` staged; prefers the new name; launch and flavor-launch pick the bundle on disk under either name. In `common.test.sh`, restore the next-name block with `BRAND_ALL_NAMES="other <current>"` set for those cases only (the shell lib already reads that variable).
- [ ] **Step 2: Run, expect FAIL** `swift run --package-path rt-tray mattstack-checks` (after `scripts/fetch-deps.sh arm64` if deps are missing); `bash rt-tray/vm/check-vm-scripts.sh`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** both PASS; `swift build --package-path rt-tray --product rt-tray` succeeds.
- [ ] **Step 5: Commit** `brand: Swift and shell lookups take the name list; either-name checks return`.

### Tasks 7 to 11: Conversions

Each follows the same steps. RED is the rehearsal's failing list for the task's files (Task 1, Step 5).

- [ ] **Step 1:** `bun scripts/ci/rename-rehearsal.ts --suites <suite>`; note the failing tests in this task's files.
- [ ] **Step 2:** Convert each per the spec's "Converting a test": read the name from the brand in the form the code under test uses (prefer the same derived value or helper the code reads); keep the whole expected string; fixtures with the name get a placeholder the test fills.
- [ ] **Step 3:** Run the task's files on the unrenamed tree: PASS.
- [ ] **Step 4:** Rehearsal for the suite: none of this task's files fail.
- [ ] **Step 5: Commit** `tests: <area> read the brand`.

| Task | Files | Suite |
|---|---|---|
| 7 | `lib/setup/**`, `commands/**` | unit |
| 8 | `lib/release/**`, `lib/dev/**` (the repo slug and checkout folder: read `brand.repo.*` or the helper that builds the path) | unit |
| 9 | every other unit failure: rest of `lib/**`, `packages/**`, `scripts/**`, `rt-tray/Tests/stub-rt` | unit |
| 10 | `apps/deck`, `apps/board`, `apps/console`, `packages/ui` (app-kit), `packages/server` (app-server), deck DOM | apps, deck-dom |
| 11 | `mods/gate-form`, `e2e/tests/**`, `plugins/mattstack` harness tests, Swift checks (`FlavorHandoffChecks` and the rest the rehearsal names) | mods, e2e, plugins, swift |

Task 10: an app reads the brand through the package it already imports (`@mattstack/brand` or `@mattstack/brand/names`); if an app has none, add the workspace dependency and note it. Task 11: a plugin whose hook bundle changes gets its `mod.json` bumped.

### Task 12: The nightly rehearsal job

**Files:**
- Modify: `.github/workflows/nightly-macos.yml`
- Modify: `.claude/rules/brand.md` (the "Update the test fixtures" bullet becomes: tests read the brand; the nightly rehearsal fails on one that pins a name; run `bun scripts/ci/rename-rehearsal.ts` to reproduce)
- Modify: `docs/ci.md` (one row for the job)

- [ ] **Step 1:** Add job `rename-rehearsal` on `macos-latest`, `timeout-minutes: 90`, installing what its suites need, copied from the existing jobs: bun 1.4.4, Go (from `checks.yml`'s `go` job), cargo `termwright` (from `e2e.yml`), Claude Code CLI `@anthropic-ai/claude-code@2.1.318` (from the plugin jobs), Playwright Chromium, graphviz, the Swift package cache (from `tray-compile`). It runs `bun scripts/ci/rename-rehearsal.ts --suites unit,apps,mods,e2e,pty,ui,deck-dom,plugins,vm,swift` and uploads the logs as an artifact on failure.
- [ ] **Step 2:** Add it to `report`'s `needs`, its `if` and `RESULT` (`rename-rehearsal ${{ needs.rename-rehearsal.result }}`), so a red lands on the open issue; the issue body names the rehearsal as "a test pins the product or repo name".
- [ ] **Step 3:** Push the branch; the workflow's `pull_request` path trigger runs it. Expected: the rehearsal job green. A failure that is a runner gap (missing tool) is fixed in the job; one that is a pinned name goes back to its conversion task.
- [ ] **Step 4:** Edit the brand rule and `docs/ci.md`.
- [ ] **Step 5: Commit** `nightly: the rename rehearsal`.
