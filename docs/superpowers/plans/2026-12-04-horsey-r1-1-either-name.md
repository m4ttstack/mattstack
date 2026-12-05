# horsey release 1, plan 1: Find the App Under Either Name

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every rt and tray lookup finds the installed app as `horsey.app` or `mattstack.app` (dev: `horsey-dev.app` or `mattstack-dev.app`), and the app opens `horsey://` links, so release A can ship before any install renames itself.

**Architecture:** `lib/rt-paths.ts` grows the name lists and a flavor-keyed `installedTrayAppPath`; every TS lookup goes through it. The updater and the dev-app installer find the bundle in a DMG or zip under either name and install over whichever name is on disk. The tray accepts either rt link target and either staged dev name. One Swift helper decides which URL schemes are the app's. Nothing in this plan writes the new name.

**Tech Stack:** Bun + TypeScript (`bun test`), Swift (`rt-tray`, the `Check` harness: `cd rt-tray && swift run mattstack-checks <filter>`, full `swift test --package-path rt-tray`).

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("Code that finds the app by path", "Local URLs and URL scheme", "Release 1 order" step 2); inventory `2026-12-04-horsey-rename-inventory.md`.

## Global Constraints

- New names first, old second, in every list: `["horsey.app", "mattstack.app"]`, `["horsey-dev.app", "mattstack-dev.app"]`. A lookup that finds both returns the first.
- `TRAY_APP_BUNDLE` and `DEV_TRAY_APP_BUNDLE` keep meaning "the name this build ships under" and stay `mattstack.app` / `mattstack-dev.app` in this plan. Plan 2 flips them.
- The executable names stay `mattstack` / `mattstack-dev` (`TRAY_APP_NAME`, `DEV_TRAY_APP_NAME`, `CFBundleExecutable`), so `pkill -x` keeps working (spec, "Decided 2026-12-04").
- Bundle ids `com.mattstack.app` / `com.mattstack.app.dev` and launchd labels never change.
- What rt and the app *print* as a link stays `mattstack://` (spec: printing switches a release later).
- No shell helper: no script that runs on a user's Mac locates the app (build, CI and VM scripts move in plan 2). This replaces the spec's "one for shell".
- Tests never touch `/Applications`: every lookup takes an injected `exists` (TS) or a closure (Swift). Swift check files must not contain `launchctl`, `pkill`, `tccutil`, `osascript`, `/usr/bin/open` or `SystemCommandRunner(` (`SourceGuardChecks`). New check files are appended to `allChecks` in `rt-tray/Tests/MattstackCoreChecks/AllChecks.swift`.
- Run tests from the repo root (bunfig preload). Targeted tests locally; CI runs the rest. No em dashes in copy.

## Review Focus

- A Mac with both `/Applications/horsey.app` and `/Applications/mattstack.app` (a half-finished rename, or a hand copy): every lookup, the updater and uninstall pick `horsey.app`, and nothing deletes the other copy.
- The `mattstack.appPath` machine setting still holding `/Applications/mattstack.app` after the bundle became `horsey.app`: the lookup falls through to the fixed locations and finds `horsey.app`, never returns the stale path.
- `~/.local/bin/rt` linking into `/Applications/horsey.app/Contents/MacOS/rt`: the tray reads it as the prod link (`RtLinkOwner`), not "nobody's".
- `post-install`'s stale-copy sweep on a Mac whose real install is `~/Applications/horsey.app`: it removes only `~/Applications/mattstack.app`, and never the running bundle.
- A `horsey://join/ABCD-...` pasted into the join field, in upper or mixed case: accepted like `mattstack://`.

---

### Task 1: The name lists and the flavor-keyed lookup

**Files:**
- Modify: `lib/rt-paths.ts:355-455`
- Modify: `lib/bundle-layout.ts:285-290`, `lib/setup/uninstall.ts:161`, `commands/daemon.ts:64,96`, `lib/deps/resolve.ts:37`
- Test: `lib/__tests__/rt-paths.test.ts` (the block at 395-407 and the pins at 322-358), `lib/__tests__/bundle-layout.test.ts`, `lib/setup/__tests__/uninstall.test.ts`

**Interfaces:**
- Produces:
  - `export type TrayFlavor = "prod" | "dev"`
  - `export const TRAY_APP_BUNDLES: readonly string[] = ["horsey.app", "mattstack.app"]`
  - `export const DEV_TRAY_APP_BUNDLES: readonly string[] = ["horsey-dev.app", "mattstack-dev.app"]`
  - `export function trayBundleNames(flavor: TrayFlavor): readonly string[]`
  - `export function installedTrayAppPath(flavor: TrayFlavor, exists?: (p: string) => boolean): string | null`, replacing the `bundle: string` parameter. Order: the `mattstack.appPath` setting when its basename is one of the flavor's names and it exists; then `/Applications/<name>` for each name; then `~/Applications/<name>` for each name.
  - `trayAppPath()` and `devTrayAppPath()` keep their signatures and fallbacks.
  - `legacyUserAppPath()` returns the literal `join(home(), "Applications", "mattstack.app")`, no longer `TRAY_APP_BUNDLE` (it names the pre-`/Applications` location, which only ever held that name).

- [ ] **Step 1: Write the failing tests** in `rt-paths.test.ts`:
  - `installedTrayAppPath("prod", exists)` returns `/Applications/horsey.app` when only it exists, `/Applications/mattstack.app` when only it exists, and `/Applications/horsey.app` when both do.
  - The setting `/custom/place/mattstack.app` (existing) wins over `/Applications/horsey.app`; the setting `/Applications/mattstack.app` that no longer exists falls through to `/Applications/horsey.app`.
  - `installedTrayAppPath("dev", exists)` mirrors these with the dev names; a prod name in the setting is ignored for `"dev"`.
  - `~/Applications/horsey.app` is found when `/Applications` holds neither.
  - `legacyUserAppPath()` ends in `/Applications/mattstack.app`.
  - `uninstall.test.ts`: with both `/Applications/horsey.app` and `/Applications/mattstack.app` present, the other-flavor lookup names `horsey.app` and the uninstall plan deletes neither prod copy.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/__tests__/rt-paths.test.ts lib/setup/__tests__/uninstall.test.ts`
- [ ] **Step 3: Implement** the interfaces above. Move the three callers to the flavor form: `appBundleRoot` passes `processFlavor()`, `uninstall`'s `otherFlavorApp` passes the other flavor, `trayAppHintPath` passes `"prod"`. `candidateBundleRoots` lists `appBundlePath(p)` plus `/Applications/<name>` for all four names.
- [ ] **Step 4: Run the tests**, plus `bun test lib/__tests__/bundle-layout.test.ts lib/setup/__tests__/uninstall.test.ts lib/setup/__tests__/validators-rt-health.test.ts lib/deps/__tests__/resolve.test.ts`, then `bunx tsc --noEmit -p .`
- [ ] **Step 5: Commit** `rt-paths: find the app as horsey.app or mattstack.app`

### Task 2: Quit by bundle id, hints print the name on disk

**Files:**
- Modify: `commands/flavor.ts:50,123-126,169-174`, `commands/post-install.ts:51-52,84-88`, `commands/services.ts:46`, `commands/apps.ts:85,99`, `commands/dev.ts:188`, `cli.ts:146-148,181`, `lib/setup/validators/rt-health.ts:482`
- Modify: `lib/flavor.ts` (bundle ids)
- Test: `commands/__tests__/flavor-takeover.test.ts`, `lib/__tests__/post-install-sweep.test.ts`, `lib/__tests__/flavor.test.ts`, `lib/setup/__tests__/validators-rt-health.test.ts`

**Interfaces:**
- Produces: `export function bundleIdFor(flavor: TrayFlavor): string` in `lib/flavor.ts` (`com.mattstack.app`, `com.mattstack.app.dev`); `quitTrayApp(flavor: TrayFlavor)` in `commands/flavor.ts` running `osascript -e 'tell application id "<id>" to quit'` (3 s timeout), then `pkill -x <executable>` as today.

- [ ] **Step 1: Write the failing tests.** The flavor stand-down runs `tell application id "com.mattstack.app.dev" to quit` (no `tell application "mattstack-dev"`), then `pkill -x mattstack-dev`. `post-install`'s sweep quits by id; with the real install at `~/Applications/horsey.app` and a stale `~/Applications/mattstack.app`, the sweep removes only the stale copy, and with the running bundle at `~/Applications/mattstack.app` it removes nothing. The services error's `next` is `open "/Applications/horsey.app"` when that is what `installedTrayAppPath("prod")` finds, and `open "/Applications/mattstack.app"` when that is. rt-health's "Open …" message names the found bundle's basename. The dev-mode callout prints `open "<found prod path>"`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** Hints that print a command build it from the found path, quoted, falling back to `trayAppPath()`. `commands/apps.ts` and `cli.ts` sentences that name the app take the found basename without `.app` only where they print a command; plain sentences wait for plan 3.
- [ ] **Step 4: Run the tests and `bunx tsc --noEmit -p .`**
- [ ] **Step 5: Commit** `quit the tray by bundle id; hints print the app name on disk`

### Task 3: The updater installs over whichever name is on disk

**Files:**
- Modify: `lib/release/app-swap.ts:13-20,125`, `lib/release/update-machine.ts:82,408-448,490-495,739,746,831,884`, `lib/dev/setup.ts:4,14,144,154`
- Test: `lib/release/__tests__/update-machine.test.ts` (`fakeSeams`, the assertions at 467 and 494-514), `lib/release/__tests__/app-swap.test.ts`

**Interfaces:**
- Produces, in `app-swap.ts`:
  - `export const PROD_APP_PATHS = ["/Applications/horsey.app", "/Applications/mattstack.app"] as const`, `DEV_APP_PATHS` likewise; `PROD_APP_PATH` and `DEV_APP_PATH` stay as the defaults for a Mac with neither.
  - `export async function installedAppPath(seams: AppSwapSeams, flavor: TrayFlavor): Promise<string>`: the first of the flavor's paths for which `test -d <path>` exits 0, else the default.
  - `export async function bundleInDir(seams: AppSwapSeams, dir: string, flavor: TrayFlavor): Promise<string | null>`: runs `ls -1 <dir>` and returns `<dir>/<name>` for the first of the flavor's names listed.
  - `DEV_APP_ANCHOR = "/Applications/(horsey-dev|mattstack-dev)\\.app/Contents/MacOS/"` (`pgrep -f` reads it as an extended regex).
  - `openDevApp(path: string): string[]` replaces `OPEN_DEV_APP`.

- [ ] **Step 1: Write the failing tests.** With the DMG listing `horsey.app` and `/Applications/mattstack.app` on disk, `runProdAppLeg` runs `ditto /Volumes/mattstack/horsey.app /Applications/mattstack.app` (installs over the existing name, never beside it). With the DMG listing `mattstack.app` and `/Applications/horsey.app` on disk: `ditto …/mattstack.app /Applications/horsey.app`. With both `/Applications/horsey.app` and `/Applications/mattstack.app` on disk, the leg installs over `horsey.app` and never removes `mattstack.app`. A DMG listing neither fails the leg with "no app in the disk image". The dev-bundle leg hands `swapDevApp` whatever `bundleInDir(seams, "<bundleDir>/rt-tray", "dev")` finds (a build emitting `horsey-dev.app` or `mattstack-dev.app`), and fails naming the folder when it finds neither. `rt dev setup`'s deck path, its open command and its timeout hint use `installedAppPath` for the flavor. `runVerifyLeg` reads the Info.plist of the found path. `pgrepPids` receives the regex anchor and matches a process line under either dev name (assert the argv).
- [ ] **Step 2: Run them to see them fail.** `bun test lib/release/__tests__/update-machine.test.ts lib/release/__tests__/app-swap.test.ts`
- [ ] **Step 3: Implement.** `fakeSeams` answers `ls -1 /Volumes/mattstack` and `test -d /Applications/<name>` from its options.
- [ ] **Step 4: Run the tests and `bunx tsc --noEmit -p .`**
- [ ] **Step 5: Commit** `update-machine: install over whichever app name is on disk`

### Task 4: The dev-app installer and stage read either name

**Files:**
- Modify: `lib/dev/dev-app.ts:77-127`
- Modify: `rt-tray/Sources/DevBuildWatcher.swift:18`
- Test: `lib/dev/__tests__/dev-app.test.ts`, a new `rt-tray/Tests/MattstackCoreChecks/StagedDevAppChecks.swift`

**Interfaces:**
- Consumes: `bundleInDir`, `installedAppPath` (Task 3).
- Produces: `public enum StagedDevApp { static func path(root: String, exists: (String) -> Bool) -> String? }` in `rt-tray/Sources-core/Launch/StagedDevApp.swift`, returning `<root>/staged/horsey-dev.app` or `<root>/staged/mattstack-dev.app`, new first.

- [ ] **Step 1: Write the failing tests.** `installDevAppFromRelease` unpacks a zip holding `horsey-dev.app` or `mattstack-dev.app` and installs it over whichever dev name is on disk, or to `DEV_APP_PATH` when none is. `StagedDevApp.path` returns the existing one, `nil` for neither.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement**, with `DevBuildWatcher.stagedApp` reading `StagedDevApp.path`. What gets *written*, including `dev-app-stage.ts`'s staged `mattstack-dev.app`, keeps the old names (plan 2's bridge).
- [ ] **Step 4: Run** `bun test lib/dev/__tests__/dev-app.test.ts` and `cd rt-tray && swift run mattstack-checks StagedDevApp`
- [ ] **Step 5: Commit** `dev app: install and stage under either name`

### Task 5: The tray reads either rt link

**Files:**
- Modify: `rt-tray/Sources-core/Flavor/FlavorLaunch.swift:138-152`
- Test: `lib/__tests__/dev-mode.test.ts:76-79`, `rt-tray/Tests/MattstackCoreChecks/FlavorHandoffChecks.swift` (or the file holding the `RtLinkOwner` checks)

**Interfaces:**
- Produces: `RtLinkOwner.prodLinkSuffixes: [String] = ["/horsey.app/Contents/MacOS/rt", "/mattstack.app/Contents/MacOS/rt"]`, replacing `prodLinkSuffix`; `flavor(linkTarget:linkTargetExists:prefix:)` returns `"prod"` for an existing target with either suffix.

- [ ] **Step 1: Write the failing tests.** Swift: an existing target ending in `/horsey.app/Contents/MacOS/rt` reads `"prod"`; a dangling one reads nobody's, as today. TS: `dev-mode.test.ts` asserts the Swift source contains both suffixes built from `TRAY_APP_BUNDLES` and `RT_BUNDLE_PATH`.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test lib/__tests__/dev-mode.test.ts` and `cd rt-tray && swift run mattstack-checks RtLink`
- [ ] **Step 5: Commit** `tray: either app name owns the rt link`

### Task 6: `horsey://` opens the app

**Files:**
- Create: `rt-tray/Sources-core/Launch/AppURLScheme.swift`
- Modify: `rt-tray/Sources-core/Launch/LaunchGuard.swift:67,81`, `DevLoginLink.swift:6`, `OpenLink.swift:38`; `rt-tray/Info.plist:41-44`, `rt-tray/project.yml:70`, `rt-tray/check-bundle.sh:127`
- Modify: `lib/team/invite-crypto.ts:64-84`
- Test: `rt-tray/Tests/MattstackCoreChecks/{LaunchChecks,OpenLinkChecks,DevLoginLinkChecks}.swift`, `lib/team/fixtures/invite-code-inputs.json`, `lib/team/__tests__/invite*.test.ts`

**Interfaces:**
- Produces: `public enum AppURLScheme { static let all: Set<String> = ["mattstack", "horsey"]; static func isApp(_ url: URL) -> Bool }` (case-insensitive). `JoinLink`, `DevLoginLink` and `OpenLink.request(from:)` call it.

- [ ] **Step 1: Write the failing tests.** `horsey://join/<code>`, `HORSEY://join/<code>`, `horsey://dev-logins/add?origin=…` and `horsey://open/console/x` parse exactly as their `mattstack://` twins; `JoinLink.code(fromText:)` finds a pasted `horsey://join/…`; `WindowNavigation.opensExternally(horsey://open/x)` is true (the spec's "horsey joins webviewNativeSchemes" was inverted: an app scheme must open externally, and it already does). Add `horsey://join/…` rows to `invite-code-inputs.json` expecting the same codes.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks Link` and `bun test lib/team/__tests__/`
- [ ] **Step 3: Implement.** Info.plist and project.yml list `mattstack` then `horsey` in the one `CFBundleURLSchemes` array; `check-bundle.sh` also asserts `CFBundleURLSchemes:1` is `horsey`. `codeFromUrl` accepts protocol `horsey:`.
- [ ] **Step 4: Run the tests.** `rt-tray/check-bundle.sh` runs in CI's bundle job, not locally (never build the app here).
- [ ] **Step 5: Commit** `register horsey:// beside mattstack://`

### Task 7: `rt dev setup` accepts the new repo name

**Files:**
- Modify: `lib/dev/stages.ts:7-9`
- Test: `lib/dev/__tests__/setup.test.ts:403-409`

**Interfaces:**
- Produces: `isMattstackRemote(url)` true for `m4ttstack/mattstack` and `m4ttstack/horsey`, https or ssh, with or without `.git`.

- [ ] **Step 1: Write the failing test**: the four horsey forms are true; `someone/horsey.git` is false.
- [ ] **Step 2: Run it to see it fail.** `bun test lib/dev/__tests__/setup.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run it to see it pass.**
- [ ] **Step 5: Commit** `dev setup: accept the horsey repo remote`

### Task 8: Prove nothing else finds the app by one name

**Files:**
- Create: `scripts/__tests__/no-single-app-name.test.ts`

- [ ] **Step 1: Write the test.** It runs the inventory's `git grep` (spec inventory, top) over non-test TS and Swift sources and fails on any line holding `mattstack.app` or `mattstack-dev.app` as a path segment or quoted name (including inside template literals such as `` `${bundleDir}/rt-tray/mattstack-dev.app` ``), or an `/Applications/mattstack` path, outside an allowlist: `lib/rt-paths.ts` (the lists and `legacyUserAppPath`), `lib/release/app-swap.ts` (the lists), `rt-tray/Sources-core/Flavor/FlavorLaunch.swift` (the suffixes), `lib/release/dev-app-stage.ts` and `lib/release/dev-publish.ts` (written names, the bridge), comments, and the text files plan 3 owns (each listed by path with the reason "copy, plan 3").
- [ ] **Step 2: Run it.** `bun test scripts/__tests__/no-single-app-name.test.ts`. Every hit outside the allowlist is a lookup this plan missed: fix it in the task that owns its area, not by widening the allowlist.
- [ ] **Step 3: Commit** `guard: no lookup finds the app by one name`
