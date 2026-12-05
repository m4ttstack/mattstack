# horsey release 1, plan 2: The App Becomes horsey.app

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The build ships `horsey.app` / `horsey-dev.app`, the release assets are `horsey-<version>.*`, and an installed `mattstack.app` renames itself to `horsey.app` on its first launch after updating, keeping its login item, agents, permissions, Dock tile and rt link.

**Architecture:** build.sh separates the bundle's file name (horsey) from its executable (mattstack). Release packaging moves to the new asset names in one task; dev builds keep publishing under the old names (the bridge) so old dev apps still find them. A pure Swift planner decides whether to rename; a small executor runs before `NSApplication`, moves the bundle (with admin authorization when the folder needs it), relaunches and leaves a marker file; the relaunched app reads the marker and repairs the setting, the rt link, LaunchServices, the agents and the Dock tile before anything reads them.

**Tech Stack:** bash (`rt-tray/build.sh`, `check-bundle.sh`, `scripts/release/*`, `rt-tray/vm`), GitHub Actions, Bun + TypeScript, Swift (`Check` harness).

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("App identity", "Self-rename on first launch", "Release 1 order"). Plan 1 (`2026-12-04-horsey-r1-1-either-name.md`) must have shipped in release A.

## Global Constraints

- Bundle file names: `horsey.app` (prod), `horsey-dev.app` (dev). `CFBundleName` and `CFBundleDisplayName`: `horsey`, `horsey-dev`. `CFBundleExecutable` stays `mattstack` / `mattstack-dev`. Bundle ids, daemon and deck labels, the notary profile and keychain names do not change.
- Release assets: `horsey-<version>.dmg`, `horsey-<version>.zip`; DMG volume name `horsey`.
- Dev bridge: dev builds publish as `mattstack-dev-<version>.zip` holding `mattstack-dev.app`, and stage as `~/.mattstack/rt/dev-app/staged/mattstack-dev.app`, until release 2.
- The self-rename fires only when all hold: the running bundle's file name is exactly `mattstack.app` (prod) or `mattstack-dev.app` (dev); the launch is a user session (the process's security session has graphic access: `SessionGetInfo(callerSecuritySession, …)` reports `sessionHasGraphicAccess`; a login-item launch counts, an ssh or headless launch does not); the path is not translocated or on `/Volumes/` (`LaunchGuard.isTranslocatedOrOnRemovableVolume`); no `horsey.app` / `horsey-dev.app` sits beside it.
- Never build, sign, install or launch an app bundle while implementing (AGENTS.md "Operating on this machine"). The Swift work is proven by checks and `swift build`; the bundle by CI and the VM gate.
- Swift check files must not contain `launchctl`, `pkill`, `tccutil`, `osascript`, `/usr/bin/open` or `SystemCommandRunner(`; new files go in `allChecks`.
- `SUFeedURL` moves in plan 4 (it names the repo), not here.
- Editing a skill (Task 10): load `superpowers:writing-skills` and `mattstack:editing-skills` first.
- Targeted tests locally; no em dashes in copy.

## Review Focus

- A user who declines the admin prompt: the app runs in place as `mattstack.app`, says so once (Task 7), and asks again at the next launch of a newer version, not every launch.
- The relaunch fails (the `open -n` exits non-zero, or the new path never starts): the bundle moves back to `mattstack.app`, the marker is removed, and the app carries on in place.
- The first launch after a rename runs with no network and no deck: every repair (setting, link, lsregister, agents, Dock) still runs, and a later `rt setup update` failure does not undo them.
- A Dock with no pinned tile for the app: the Dock plist is not written and the Dock is not restarted.
- A launch with no GUI session (over ssh, or a headless CI runner): it skips without prompting, and the next launch in a user session renames.

---

### Task 1: build.sh ships horsey.app with the mattstack executable

**Files:**
- Modify: `rt-tray/build.sh:36-46,107-109,160,423-424,620-628`, `rt-tray/Info.plist:7-14`, `rt-tray/project.yml` (display and bundle names only), `rt-tray/check-bundle.sh:45-65,108-130,175-177,393,501`, `.gitignore:14-15`
- Modify: `lib/rt-paths.ts:364-368` (`TRAY_APP_BUNDLE`, `DEV_TRAY_APP_BUNDLE`), `lib/release/app-swap.ts` (`PROD_APP_PATH`, `DEV_APP_PATH` defaults)
- Test: `lib/__tests__/rt-paths.test.ts:322-358`, `lib/release/__tests__/app-swap.test.ts`

**Interfaces:**
- Produces: build.sh variables `BUNDLE_NAME` (`horsey`, `horsey-dev`) for the `.app` file, `APP_NAME` (`mattstack`, `mattstack-dev`) for the executable, `DISPLAY_NAME` (`horsey`, `horsey-dev`). Info.plist: `CFBundleExecutable=@@APP_NAME@@`, `CFBundleName=@@DISPLAY_NAME@@`, `CFBundleDisplayName=@@DISPLAY_NAME@@`. `check_identity <app> <bundle id> <exe> <display name> <daemon label> <dev>`. `TRAY_APP_BUNDLE = "horsey.app"`, `DEV_TRAY_APP_BUNDLE = "horsey-dev.app"`; `PROD_APP_PATH = "/Applications/horsey.app"`, `DEV_APP_PATH = "/Applications/horsey-dev.app"`.

- [ ] **Step 1: Write the failing tests**: the rt-paths pins read the new shipped names (the lists from plan 1 stay); the app-swap defaults read the new paths.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/__tests__/rt-paths.test.ts lib/release/__tests__/app-swap.test.ts`
- [ ] **Step 3: Implement.** `APP_BUNDLE="$SCRIPT_DIR/$BUNDLE_NAME.app"`. project.yml keeps `PRODUCT_NAME: mattstack` / `mattstack-dev` (it only compiles in CI; changing it renames the executable) and sets `CFBundleName` and `CFBundleDisplayName` to `horsey` / `horsey-dev`. Install mode: `pkill -f "\.app/Contents/MacOS/$APP_NAME\$"` and its pgrep wait; the destination is whichever of `$INSTALL_DIR/$BUNDLE_NAME.app` and `$INSTALL_DIR/<old name>.app` exists, else the new name (the same rule as plan 1's updater); then `open` it. `check-bundle.sh`'s `PROD=`/`DEV=` and `rm -rf` use the new names; the `$exe` comparisons at 393 and 501 keep the executable names; display-name assertions take the new 4th argument.
- [ ] **Step 4: Run the tests**, `bunx tsc --noEmit -p .`, and `bash -n rt-tray/build.sh rt-tray/check-bundle.sh`. CI's bundle job runs `check-bundle.sh`.
- [ ] **Step 5: Commit** `build: ship horsey.app with the mattstack executable`

### Task 2: Release packaging uses the horsey asset names

**Files:**
- Modify: `.github/workflows/release.yml:281-445` (step names, bundle paths, zip, dmg, cleanroom, notarize, checksums glob at 385, asserts at 419-420, release globs at 444-445)
- Modify: `scripts/release/appcast.sh:34-36,118-124`, `scripts/release/make-dmg.sh:3,40`, `lib/release/verify.ts:68-71`, `scripts/e2e-cleanroom.sh:6-7,40-53`
- Test: `scripts/__tests__/release-appcast.test.ts`, `lib/release/__tests__/verify.test.ts:33-47`

**Interfaces:**
- Produces: `requiredAssetNames(tag)` returns `horsey-<v>.dmg`, `horsey-<v>.zip`, `appcast.xml`, `SHA256SUMS`. `appcast.sh` requires exactly one `horsey-*.zip`; `zip_build` strips `horsey-` or `mattstack-` (old enclosures fetched for deltas keep their build number).

- [ ] **Step 1: Write the failing tests.** `verify.test.ts` fixtures use the horsey names, and a release missing `horsey-<v>.dmg` fails. `release-appcast.test.ts`: an archives dir with `horsey-2.12.0.zip` plus a previous `mattstack-2.11.0.zip` enclosure produces an appcast whose delta source build is 2.11.0's; an archives dir with only `mattstack-*.zip` fails "expected exactly one horsey-*.zip".
- [ ] **Step 2: Run them to see them fail.** `bun test scripts/__tests__/release-appcast.test.ts lib/release/__tests__/verify.test.ts`
- [ ] **Step 3: Implement.** release.yml: every `mattstack.app` bundle path becomes `horsey.app`, `out/mattstack-*` becomes `out/horsey-*`; the "assert release assets are complete" step stays and checks the horsey names (the globs pass silently on no match). `make-dmg.sh` volume `horsey`. `e2e-cleanroom.sh` downloads `-p 'horsey-*.zip' -p 'mattstack-*.zip'` and takes whichever `.app` the archive holds, so it still runs against an older tag.
- [ ] **Step 4: Run the tests** and `actionlint .github/workflows/release.yml` if installed.
- [ ] **Step 5: Commit** `release: horsey-<version> assets`

### Task 3: The dev bridge publishes under the old names

**Files:**
- Modify: `lib/release/dev-publish.ts:41-56`, `lib/release/dev-app-stage.ts:204,283`, `scripts/build-dev-app.ts:7-12,80-90,145-168` (strings and the running-app path)
- Test: `lib/release/__tests__/dev-publish.test.ts`, `lib/release/__tests__/dev-app-stage.test.ts`, `lib/dev/__tests__/dev-app.test.ts`

**Interfaces:**
- Consumes: the build now produces `rt-tray/horsey-dev.app` (Task 1).
- Produces: `publishDevApp` notarizes `rt-tray/horsey-dev.app`, copies it to `<scratch>/mattstack-dev.app` with `ditto`, and zips that (`ditto -c -k --keepParent`) as `mattstack-dev-<version>.zip`. `dev-app-stage` copies the built bundle to `staged/mattstack-dev.app`.

- [ ] **Step 1: Write the failing tests.** `dev-publish`: the uploaded asset is `mattstack-dev-<v>.zip`, its `ditto -c` source is a path ending `/mattstack-dev.app`, and notarize gets `rt-tray/horsey-dev.app`. A test named "an old dev app finds the new dev build" feeds the published asset list to the release-A `devReleaseCandidates`/`chooseDevRelease` and to a zip listing holding `mattstack-dev.app`, and asserts the old lookup picks it. `dev-app-stage` returns `…/staged/mattstack-dev.app` from a `horsey-dev.app` build.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** Comment the bridge once, at `publishDevApp`, naming release 2 as its end.
- [ ] **Step 4: Run the tests and `bunx tsc --noEmit -p .`**
- [ ] **Step 5: Commit** `dev builds: publish under the old names for old dev apps`

### Task 4: The rename planner

**Files:**
- Create: `rt-tray/Sources-core/Launch/SelfRename.swift`
- Test: create `rt-tray/Tests/MattstackCoreChecks/SelfRenameChecks.swift`

**Interfaces:**
- Produces:
  - `public enum SelfRenameSkip: String, Codable { case notOldName, notUserSession, translocated, targetExists }`
  - `public enum SelfRenamePlan: Equatable { case skip(SelfRenameSkip); case rename(from: String, to: String, needsAdmin: Bool) }`
  - `public static func plan(bundlePath: String, isUserSession: Bool, exists: (String) -> Bool, folderWritable: (String) -> Bool) -> SelfRenamePlan` on `public enum SelfRename`
  - `public static func newName(for oldName: String) -> String?` (`mattstack.app` → `horsey.app`, `mattstack-dev.app` → `horsey-dev.app`, anything else nil)
  - `public struct SelfRenameMarker: Codable, Equatable { var from: String; var to: String; var at: Date; var outcome: Outcome }` with `enum Outcome: String, Codable { case renamed, declined, failed, blocked }` and `var version: String` (the app version that wrote it); `static func path(home: String) -> String` = `<home>/.mattstack/rt/self-rename.json`

- [ ] **Step 1: Write the failing checks**: `/Applications/mattstack.app` writable, user session, no sibling → `.rename(…, needsAdmin: false)`; not writable → `needsAdmin: true`; `~/Desktop/stuff/mattstack.app` renames within `~/Desktop/stuff`; `/Applications/horsey.app` → `.skip(.notOldName)`; `/Applications/mattstack copy.app` → `.skip(.notOldName)`; a path under `/AppTranslocation/` or `/Volumes/` → `.skip(.translocated)`; `horsey.app` already beside it → `.skip(.targetExists)`; not a user session → `.skip(.notUserSession)`; the marker round-trips through JSON.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks SelfRename`
- [ ] **Step 3: Implement** (order of checks as listed: name, session, translocation, sibling, writability).
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** `tray: self-rename planner`

### Task 5: The rename runs before NSApplication

**Files:**
- Create: `rt-tray/Sources/SelfRenamer.swift`
- Modify: `rt-tray/Sources/main.swift` (call it after the DEBUG preview flags, before `installTrayCrashHandlers()`), `rt-tray/Sources-core/Needs/NeedModels.swift:23-29` (a `renamePromptText`)
- Test: `SelfRenameChecks.swift` (the decline rule)

**Interfaces:**
- Consumes: `SelfRename.plan`, `SelfRenameMarker` (Task 4); `AuthorizationServicesEscalator.runAsAdmin(executable:args:prompt:)` (`Sources/Services/PrivilegedInstaller.swift`).
- Produces: `enum SelfRenamer { static func runIfNeeded() }`: returns to carry on in place, or calls `exit(0)` after a successful relaunch. `SelfRename.shouldAsk(marker: SelfRenameMarker?, version: String) -> Bool` in core: false only when the marker says `declined` at this same version.

- [ ] **Step 1: Write the failing checks** for `shouldAsk`: no marker → true; `declined` at 2.12.0 while running 2.12.0 → false; `declined` at 2.12.0 while running 2.12.1 → true.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement `runIfNeeded`.** `isUserSession` is `SessionGetInfo(callerSecuritySession, nil, &attrs) == errSecSuccess && attrs.contains(.sessionHasGraphicAccess)`. On `.rename(needsAdmin: false)`: `FileManager.moveItem`. On `needsAdmin: true` and `shouldAsk`: `runAsAdmin(executable: "/bin/mv", args: [from, to], prompt: NeedModels.renamePromptText)`, waited on with a semaphore (no run loop yet). Then write the marker `renamed`, run `/usr/bin/open -n <to>` and wait for its exit; a non-zero exit moves the bundle back (same privilege path), writes `failed`, and returns. Declined or a failed move writes `declined` or `failed` and returns. `.skip(.targetExists)` writes `blocked`. Other skips write nothing. `renamePromptText`: "horsey wants to rename mattstack.app to horsey.app."
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks SelfRename`
- [ ] **Step 5: Commit** `tray: rename mattstack.app to horsey.app before launch`

### Task 6: The first launch after the rename repairs what points at the old path

**Files:**
- Create: `rt-tray/Sources-core/Launch/RenameRepair.swift`, `rt-tray/Sources/RenameRepairRunner.swift`
- Modify: `rt-tray/Sources/AppDelegate.swift` (`applicationDidFinishLaunching`, before `FlavorLaunch.plan` and `recordAppPath()`), `rt-tray/Sources/Services/ServicesRegistrar.swift` (expose clearing the recorded plist hashes)
- Test: create `rt-tray/Tests/MattstackCoreChecks/RenameRepairChecks.swift`

**Interfaces:**
- Consumes: `SelfRenameMarker` (`outcome == .renamed`, `to == Bundle.main.bundlePath`).
- Produces, pure, in core:
  - `RenameRepair.relink(linkTarget: String?, from: String, to: String) -> String?`: the new target when the `~/.local/bin/rt` link points inside `from`, else nil.
  - `RenameRepair.dockApps(_ persistentApps: [[String: Any]], from: String, to: String) -> [[String: Any]]?`: the array with every tile whose `tile-data.file-data._CFURLString` names `from` rewritten to `to` (both `file://` URL and plain-path forms, trailing slash kept), or nil when nothing matched.
  - `RenameRepair.agentHashKeys(labels: [String]) -> [String]`: the `MSAgentPlistHash.<label>` keys to clear.
- Produces, in `RenameRepairRunner.run(marker:)`, in this order: write `mattstack.appPath` (`AppPathSetting.arguments`); re-point `~/.local/bin/rt` when `relink` says so; `lsregister -f <to>` (and `-u <from>`); clear the daemon and deck plist hashes so `AgentPlistRefresh` re-registers them from the new bundle; rewrite `com.apple.dock` `persistent-apps` through `CFPreferences` and restart the Dock only when `dockApps` returned non-nil; delete the marker. `runSetupUpdateAfterLaunch` then runs as on any launch. Each step logs and carries on when it fails.

- [ ] **Step 1: Write the failing checks**: `relink` maps `/Applications/mattstack.app/Contents/MacOS/rt` to `/Applications/horsey.app/Contents/MacOS/rt`, and leaves a link into `~/Documents/GitHub/mattstack/dist/rt` (the dev wrapper) alone; `dockApps` rewrites `file:///Applications/mattstack.app/` to `file:///Applications/horsey.app/`, leaves other tiles untouched, and returns nil for a Dock without the app; `agentHashKeys(["com.mattstack.daemon", "com.mattstack.deck"])` gives both keys.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks RenameRepair`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks RenameRepair`
- [ ] **Step 5: Commit** `tray: repair the setting, rt link, agents and Dock after the rename`

### Task 7: Say once when the rename could not happen

**Files:**
- Modify: `rt-tray/Sources/RenameRepairRunner.swift` (or a sibling), `rt-tray/Sources-core/Launch/SelfRename.swift` (copy)
- Test: `SelfRenameChecks.swift`

**Interfaces:**
- Produces: `SelfRename.notice(for marker: SelfRenameMarker, folder: String) -> (title: String, body: String)?`: nil for `renamed`; shown as one `NSAlert` after launch, then the marker records it was shown (`shownAt`) so it shows once per outcome and version.

Copy (follow `rt:ui-copy` for any change):
- Title, every case: "horsey couldn't rename itself"
- `blocked`: "There's already a horsey.app in <folder>. Quit this app, move the older copy to the Trash, and open horsey.app."
- `declined`: "Renaming mattstack.app to horsey.app needs your password. It will ask again after the next update. Everything works under the old name meanwhile."
- `failed`: "Rename mattstack.app to horsey.app in Finder, then open it again. Everything works under the old name meanwhile."

- [ ] **Step 1: Write the failing checks** for each outcome's copy, nil for `renamed`, and nil once `shownAt` is set.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks SelfRename`
- [ ] **Step 5: Commit** `tray: tell the user once when the rename can't happen`

### Task 8: Swift lookups of the sibling flavor

**Files:**
- Modify: `rt-tray/Sources-core/Flavor/FlavorHandoff.swift:69-71` and its copy callers, `rt-tray/Sources/AppDelegate.swift:477-478`
- Test: `rt-tray/Tests/MattstackCoreChecks/FlavorHandoffChecks.swift`

**Interfaces:**
- Produces: `FlavorHandoff.bundleName(ofFlavor:installedAt:)` taking the sibling's URL from `urlForApplication(withBundleIdentifier:)` when there is one and returning its `lastPathComponent`, else `horsey-dev.app` / `horsey.app`.

- [ ] **Step 1: Write the failing checks**: a sibling installed as `mattstack-dev.app` is named that in the stand-down copy; none installed names `horsey-dev.app`.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks FlavorHandoff`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** `tray: name the sibling app as it is on disk`

### Task 9: The VM harness and its update leg

**Files:**
- Modify: `rt-tray/vm/run/make-dmg.sh:2-8`, `run/make-appcast.sh:21-22,61-81`, `run/guest/install-app.sh:13,30-33`, `run/guest/trigger-update.sh:16`, `run/guest/assert-installed.sh`, `run/walkthrough.sh:143-305,553-566`, `lib/common.sh`, `check-vm-scripts.sh`, `rt-tray/vm/README.md`, and the `run/helpers/__tests__` fixtures
- Test: `rt-tray/vm/lib/__tests__/common.test.sh`, `bun test rt-tray/vm/run/helpers`

- [ ] **Step 1: Write the failing tests**: `assert-installed.sh` gains `--expect-name horsey.app` and fails when `/Applications/mattstack.app` still exists or `/Applications/horsey.app` does not; the helper fixtures read `horsey-*.zip`.
- [ ] **Step 2: Run them to see them fail.** `bash rt-tray/vm/lib/__tests__/common.test.sh && bun test rt-tray/vm/run/helpers`
- [ ] **Step 3: Implement.** The harness takes the app name from the DMG it is given (`horsey.app` or `mattstack.app`) instead of asserting one. The DMG volume is read from `hdiutil attach` output, not `/Volumes/mattstack`. `walkthrough.sh --update-dir` accepts an old `mattstack-<v>.dmg` as the install and a `horsey-<v>.zip` feed as the update, then runs `assert-installed.sh --expect-name horsey.app` after the relaunch.
- [ ] **Step 4: Run the tests and `rt-tray/vm/check-vm-scripts.sh`.**
- [ ] **Step 5: Commit** `vm: install either name, prove the update leg renames`

### Task 10: The release skills and preflight

**Files:**
- Modify: `lib/release/preflight.ts` (a new row), `skills/rt-release/{SKILL.md,prove-and-tag.md,publish-and-finish.md}`, `skills/mattstack-release/{SKILL.md,reference.md}`, `skills/rt-build-dev-app/SKILL.md`
- Test: `lib/release/__tests__/preflight.test.ts`

**Interfaces:**
- Produces: a preflight row `horsey-site` that reads `main`'s `sites/docs/wrangler.jsonc` and `sites/home/index.html` through `git show origin/main:<path>` and passes when the wrangler file routes both `docs.mattstack.dev` and `docs.horsey.dev` and the home page's `<title>` names horsey.

- [ ] **Step 1: Write the failing tests**: the row fails on a `main` whose wrangler lacks `docs.horsey.dev`, and passes on one with both routes and a horsey title.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/release/__tests__/preflight.test.ts`
- [ ] **Step 3: Implement the row.** Then the skills (writing-skills first): asset names `horsey-<ver>.*`, `/Applications/horsey.app`, the update-leg walkthrough command from an old `mattstack-<ver>.dmg` to the new feed with `--expect-name horsey.app`, the quarantined-install check (download the DMG in a browser on the VM, open twice, `horsey.app` after the second), and the dev bridge's old asset name.
- [ ] **Step 4: Run the tests and `rt skills check`.**
- [ ] **Step 5: Commit** `release: preflight the horsey site; skills name horsey.app`
