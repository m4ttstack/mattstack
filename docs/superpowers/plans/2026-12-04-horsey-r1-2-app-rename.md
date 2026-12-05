# horsey release 1, plan 2: The App Becomes horsey.app

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The build ships `horsey.app` / `horsey-dev.app`, the release assets are `horsey-<version>.*`, and an installed `mattstack.app` renames itself to `horsey.app` on its first launch after updating, keeping its login item, agents, permissions, Dock tile, `~/.local/bin` links and launch intent.

**Architecture:** build.sh separates the bundle's file name (horsey) from its executable (mattstack). Release packaging and rt's updater move to the new asset names; dev builds keep publishing under the old names (the bridge). The rename runs first thing in `applicationDidFinishLaunching`, where the launch origin and link are readable: a pure planner decides, the executor moves the bundle (with admin authorization when the folder needs it) and relaunches it carrying the origin and link. Every launch compares its bundle path with the last one it recorded; a change (this rename, a Finder rename, a move) repairs the `~/.local/bin` links, LaunchServices, the agents and the Dock tile before the flavor plan reads them.

**Tech Stack:** bash (`rt-tray/build.sh`, `check-bundle.sh`, `scripts/release/*`, `rt-tray/vm`), GitHub Actions, Bun + TypeScript, Swift (`Check` harness: `cd rt-tray && swift run mattstack-checks <filter>`).

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("App identity", "Self-rename on first launch", "Release 1 order"). Plan 1 (`2026-12-04-horsey-r1-1-either-name.md`) shipped in release A.

## Global Constraints

- Bundle file names: `horsey.app` (prod), `horsey-dev.app` (dev). `CFBundleName` and `CFBundleDisplayName`: `horsey`, `horsey-dev`. `CFBundleExecutable` stays `mattstack` / `mattstack-dev`. Bundle ids, daemon and deck labels, the notary profile and keychain names do not change.
- Release assets: `horsey-<version>.dmg`, `horsey-<version>.zip`; DMG volume name `horsey`.
- Dev bridge: dev builds publish as `mattstack-dev-<version>.zip` holding `mattstack-dev.app`, and stage as `~/.mattstack/rt/dev-app/staged/mattstack-dev.app`, until release 2. Dev publishing needs an unlocked Mac (notary profile), so the `dev-publish` leg runs by hand on Matt's Mac for each release in the bridge.
- The rename fires only when all hold: the bundle's file name is exactly `mattstack.app` (prod) or `mattstack-dev.app` (dev); the process's security session has graphic access (`SessionGetInfo(callerSecuritySession, nil, &attrs)` reports `sessionHasGraphicAccess`; a login-item launch counts, ssh or headless does not); the path is not translocated or under `/Volumes/` (`LaunchGuard.isTranslocatedOrOnRemovableVolume`); no `horsey.app` / `horsey-dev.app` sits beside it.
- It runs at the top of `applicationDidFinishLaunching`, not before `NSApplication` as the spec first said: only there are the launch origin (`TrayLaunchOrigin.current`) and the launch link (`TrayLaunchOrigin.launchURL`) readable, and the relaunch must carry both, or a login-item launch would come back as a user launch and take the Mac from the other flavor (`FlavorLaunch.plan`). It runs before anything else there: before the translocation alert, `FlavorLaunch.plan`, services and `SMAppService.mainApp` registration.
- Never build, sign, install or launch an app bundle while implementing (AGENTS.md "Operating on this machine"). Swift is proven by checks and `swift build`; the bundle by CI and the VM.
- Swift check files must not contain `launchctl`, `pkill`, `tccutil`, `osascript`, `/usr/bin/open` or `SystemCommandRunner(`; new files go in `allChecks`.
- `SUFeedURL` moves in plan 4 (it names the repo), not here.
- Editing a skill (Task 10): load `superpowers:writing-skills` and `mattstack:editing-skills` first.
- Targeted tests locally; no em dashes in copy.

## Review Focus

- A user who declines the admin prompt: the app runs in place as `mattstack.app`, says so once, and asks again only after the next update, not every launch. The same holds after a failed move or relaunch, with or without admin rights: no retry and no second alert at the same version.
- The relaunch fails (`open -n` exits non-zero): the bundle moves back to `mattstack.app`, the record says `failed`, and this process carries on in place with its original origin.
- A login-item launch of the prod app on a Mac the dev app owns: the renamed app comes back as a login-item launch and stands down, as the unrenamed one would have.
- One repair step failing (lsregister missing, the Dock plist unreadable): the later repair steps still run, and the last-path record still moves to the new path.
- The ordinary rename: the relaunched app has no recorded last path (the renaming process terminated before recording one), yet it repairs from the old path it was handed. A rename that lands on a later launch at the same version (the first launch was over ssh or blocked) repairs too, because repairs key on the path change, not on a version change.
- A `mattstack://join/…` click that launches the old app and triggers the rename: the renamed app opens the invite.

---

### Task 1: build.sh ships horsey.app with the mattstack executable

**Files:**
- Modify: `rt-tray/build.sh:36-46,107-109,160,423-424,620-628`, `rt-tray/Info.plist:7-14`, `rt-tray/project.yml` (display and bundle names only), `rt-tray/check-bundle.sh:45-65,108-130,175-177,393,501`, `.gitignore:14-15`, `scripts/ci/mac-runner/install.sh:29` (the bundled-bun fallback tries `/Applications/horsey.app` then `/Applications/mattstack.app`)
- Modify: `lib/rt-paths.ts:364-368` (`TRAY_APP_BUNDLE`, `DEV_TRAY_APP_BUNDLE`), `lib/release/app-swap.ts` (`PROD_APP_PATH`, `DEV_APP_PATH` defaults)
- Test: `lib/__tests__/rt-paths.test.ts:322-358`, `lib/release/__tests__/app-swap.test.ts`

**Interfaces:**
- Produces: build.sh `BUNDLE_NAME` (`horsey`, `horsey-dev`) for the `.app` file, `APP_NAME` (`mattstack`, `mattstack-dev`) for the executable, `DISPLAY_NAME` (`horsey`, `horsey-dev`). Info.plist: `CFBundleExecutable=@@APP_NAME@@`, `CFBundleName=@@DISPLAY_NAME@@`, `CFBundleDisplayName=@@DISPLAY_NAME@@`. `check_identity <app> <bundle id> <exe> <display name> <daemon label> <dev>`. `TRAY_APP_BUNDLE = "horsey.app"`, `DEV_TRAY_APP_BUNDLE = "horsey-dev.app"`; `PROD_APP_PATH = "/Applications/horsey.app"`, `DEV_APP_PATH = "/Applications/horsey-dev.app"`.

- [ ] **Step 1: Write the failing tests**: the rt-paths pins read the new shipped names (plan 1's lists stay); the app-swap defaults read the new paths.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/__tests__/rt-paths.test.ts lib/release/__tests__/app-swap.test.ts`
- [ ] **Step 3: Implement.** `APP_BUNDLE="$SCRIPT_DIR/$BUNDLE_NAME.app"`. project.yml keeps `PRODUCT_NAME: mattstack` / `mattstack-dev` (CI compile only; changing it renames the executable) and sets `CFBundleName` and `CFBundleDisplayName` to `horsey` / `horsey-dev`. Install mode: `pkill -f "\.app/Contents/MacOS/$APP_NAME\$"` and its pgrep wait; the destination is whichever of `$INSTALL_DIR/$BUNDLE_NAME.app` and the old name exists, else the new name (plan 1's updater rule). `check-bundle.sh`'s `PROD=`/`DEV=` and `rm -rf` use the new names; the `$exe` comparisons at 393 and 501 keep the executable names; display-name assertions take the new 4th argument.
- [ ] **Step 4: Run the tests**, `bunx tsc --noEmit -p .`, and `bash -n rt-tray/build.sh rt-tray/check-bundle.sh scripts/ci/mac-runner/install.sh`. CI's bundle job runs `check-bundle.sh`.
- [ ] **Step 5: Commit** `build: ship horsey.app with the mattstack executable`

### Task 2: Release packaging and rt's updater use the horsey asset names

**Files:**
- Modify: `.github/workflows/release.yml:281-445` (step names, bundle paths, zip, dmg, cleanroom, notarize, checksums glob at 385, asserts at 419-420, release globs at 444-445)
- Modify: `scripts/release/appcast.sh:34-36,118-124`, `scripts/release/make-dmg.sh:3,40`, `lib/release/verify.ts:68-71`, `scripts/e2e-cleanroom.sh:6-7,40-53`, `lib/release/update-machine.ts:409-418` (the DMG name)
- Test: `scripts/__tests__/release-appcast.test.ts`, `lib/release/__tests__/verify.test.ts:33-47`, `lib/release/__tests__/update-machine.test.ts`

**Interfaces:**
- Produces: `requiredAssetNames(tag)` returns `horsey-<v>.dmg`, `horsey-<v>.zip`, `appcast.xml`, `SHA256SUMS`. `appcast.sh` requires exactly one `horsey-*.zip`; `zip_build` strips `horsey-` or `mattstack-`. `runProdAppLeg` downloads `SHA256SUMS` first and takes the DMG name it lists (`horsey-<v>.dmg`, else `mattstack-<v>.dmg`), so it works for tags on both sides of release B.

- [ ] **Step 1: Write the failing tests.** `verify.test.ts` fixtures use the horsey names; a release missing `horsey-<v>.dmg` fails. `release-appcast.test.ts`: archives with `horsey-2.12.0.zip` plus a previous `mattstack-2.11.0.zip` enclosure give an appcast whose delta source is 2.11.0's; archives with only `mattstack-*.zip` fail "expected exactly one horsey-*.zip". `update-machine.test.ts`: a `SHA256SUMS` listing `horsey-2.12.0.dmg` downloads that name; one listing `mattstack-2.11.0.dmg` downloads that; one listing neither fails the leg naming the tag.
- [ ] **Step 2: Run them to see them fail.** `bun test scripts/__tests__/release-appcast.test.ts lib/release/__tests__/verify.test.ts lib/release/__tests__/update-machine.test.ts`
- [ ] **Step 3: Implement.** release.yml: every `mattstack.app` bundle path becomes `horsey.app`, `out/mattstack-*` becomes `out/horsey-*`; the "assert release assets are complete" step stays and checks the horsey names. `make-dmg.sh` volume `horsey`. `e2e-cleanroom.sh` downloads `-p 'horsey-*.zip' -p 'mattstack-*.zip'` and takes whichever `.app` the archive holds.
- [ ] **Step 4: Run the tests** and `actionlint .github/workflows/release.yml` if installed.
- [ ] **Step 5: Commit** `release: horsey-<version> assets`

### Task 3: The dev bridge publishes under the old names

**Files:**
- Modify: `lib/release/dev-publish.ts:41-56`, `lib/release/dev-app-stage.ts:204,256,283`, `scripts/build-dev-app.ts:7-12,80-90,145-168` (strings and the running-app path)
- Test: `lib/release/__tests__/dev-publish.test.ts`, `lib/release/__tests__/dev-app-stage.test.ts`, `lib/dev/__tests__/dev-app.test.ts`

**Interfaces:**
- Consumes: the build produces `rt-tray/horsey-dev.app` (Task 1).
- Produces: `publishDevApp` notarizes `rt-tray/horsey-dev.app`, copies it to `<scratch>/mattstack-dev.app` with `ditto`, and zips that (`ditto -c -k --keepParent`) as `mattstack-dev-<version>.zip`. `dev-app-stage` copies the built bundle (found with plan 1's `bundleInDir` in `<scratch>/rt-tray`) to `staged/mattstack-dev.app`.

- [ ] **Step 1: Write the failing tests.** `dev-publish`: the uploaded asset is `mattstack-dev-<v>.zip`, its `ditto -c` source ends `/mattstack-dev.app`, notarize gets `rt-tray/horsey-dev.app`. "an old dev app finds the new dev build": feed the published asset list to `devReleaseCandidates`/`chooseDevRelease` and the zip listing (holding `mattstack-dev.app`) to the release-A unpack, and assert they pick it. `dev-app-stage` returns `…/staged/mattstack-dev.app` from a `horsey-dev.app` build.
- [ ] **Step 2: Run them to see them fail.**
- [ ] **Step 3: Implement.** One comment at `publishDevApp` names the bridge and release 2 as its end.
- [ ] **Step 4: Run the tests and `bunx tsc --noEmit -p .`**
- [ ] **Step 5: Commit** `dev builds: publish under the old names for old dev apps`

### Task 4: The rename planner and its record

**Files:**
- Create: `rt-tray/Sources-core/Launch/SelfRename.swift`
- Test: create `rt-tray/Tests/MattstackCoreChecks/SelfRenameChecks.swift`

**Interfaces:**
- Produces, on `public enum SelfRename`:
  - `enum Skip: String, Codable { case notOldName, notUserSession, translocated, targetExists }`
  - `enum Plan: Equatable { case skip(Skip); case rename(from: String, to: String, needsAdmin: Bool) }`
  - `static func plan(bundlePath: String, isUserSession: Bool, exists: (String) -> Bool, folderWritable: (String) -> Bool) -> Plan` (checks in order: name, session, translocation, sibling, writability)
  - `static func newName(for oldName: String) -> String?` (`mattstack.app` → `horsey.app`, `mattstack-dev.app` → `horsey-dev.app`, else nil)
  - `static let promptText = "horsey wants to rename mattstack.app to horsey.app."`
- Produces `public struct SelfRenameRecord: Codable, Equatable { var outcome: Outcome; var version: String; var folder: String; var shownAt: Date? }`, `enum Outcome: String, Codable { case declined, failed, blocked }`, `static func path(home: String) -> String` = `<home>/.mattstack/rt/self-rename.json`, and `static func shouldAsk(_ record: SelfRenameRecord?, version: String) -> Bool`: false only for `declined` or `failed` at this same version.

- [ ] **Step 1: Write the failing checks**: `/Applications/mattstack.app` writable, user session, no sibling → `.rename(…, needsAdmin: false)`; not writable → `needsAdmin: true`; `~/Desktop/stuff/mattstack.app` renames within `~/Desktop/stuff`; `/Applications/horsey.app` and `/Applications/mattstack copy.app` → `.skip(.notOldName)`; `/AppTranslocation/` or `/Volumes/` paths → `.skip(.translocated)`; `horsey.app` beside it → `.skip(.targetExists)`; no GUI session → `.skip(.notUserSession)`; `shouldAsk`: nil → true, `declined` or `failed` at 2.12.0 running 2.12.0 → false, running 2.12.1 → true, `blocked` → true; the record round-trips through JSON with and without `shownAt`.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks SelfRename`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to see them pass.**
- [ ] **Step 5: Commit** `tray: self-rename planner`

### Task 5: Relaunch carries the launch origin and link

**Files:**
- Modify: `rt-tray/Sources/LaunchKind.swift` (`TrayLaunchOrigin`), `rt-tray/Sources-core/Flavor/LaunchKind.swift` (raw type), `rt-tray/Sources/AppRelaunch.swift`, `rt-tray/Sources/AppDelegate.swift:863-` (`handleLaunchLink`); create `rt-tray/Sources-core/Launch/RenameRelaunchArgs.swift`
- Test: create `rt-tray/Tests/MattstackCoreChecks/RelaunchArgsChecks.swift`

**Interfaces:**
- Produces:
  - `LaunchOrigin` (`Sources-core/Flavor/LaunchKind.swift`) gains a `String` raw type.
  - `public struct RenameRelaunch: Equatable { var origin: LaunchOrigin; var url: URL?; var renamedFrom: String }` and `public enum RenameRelaunchArgs { static func encode(_ r: RenameRelaunch) -> [String]; static func decode(_ args: [String]) -> RenameRelaunch? }`: `["--after-rename", "--renamed-from", <old bundle path>, "--launch-origin", <raw value>]` plus `["--launch-url", <url>]` when there is one.
  - `TrayLaunchOrigin.current(_:)` and `launchURL()` return the decoded values when `CommandLine.arguments` carries them, before reading the Apple Event.
  - `AppRelaunch.relaunch(at path: String, passthrough: [String]) -> Int32`: the existing empty-environment `open -n` with the appcast override, for a given path, returning `open`'s exit code instead of terminating; `relaunchInPlace` calls it with `Bundle.main.bundlePath` and then terminates as today, and drops the rename args from the passthrough the way it drops the `--resume-setup` pair (a pure `RenameRelaunchArgs.strip(_ args: [String]) -> [String]`), so a later in-place relaunch never replays the rename.
  - `AppDelegate.handleLaunchLink(_ url: URL)`: the body of `handleGetURL` after it reads the URL (the hand-off forward, join, dev-login and open routing), which `handleGetURL` now calls. `continueLaunching` calls it with the decoded URL when the launch carries `--after-rename` and a URL, right after the flavor plan sets `FlavorLaunchState.handOffApp` (the hand-off branch reads it; the `launchURLs` dedupe covers a double delivery), since the relaunched process never receives the Apple Event.

- [ ] **Step 1: Write the failing checks**: encode then decode round-trips each `LaunchOrigin` case with and without a URL, keeping `renamedFrom`; decode of args without `--after-rename` is nil; a URL with a query survives; a decoded `mattstack://join/ABCD-…` gives the same `JoinLink.code(from:)` as the original; `strip` removes every rename arg and keeps `--resume-setup <screen>` and other args in order.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks RelaunchArgs`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks RelaunchArgs`
- [ ] **Step 5: Commit** `tray: a relaunch keeps its launch origin and link`

### Task 6: The rename runs at the start of launch

**Files:**
- Create: `rt-tray/Sources/SelfRenamer.swift`
- Modify: `rt-tray/Sources/AppDelegate.swift:156-170` (`applicationDidFinishLaunching` splits: read origin and URL, run the renamer, then the rest as `continueLaunching(origin:url:)`)
- Test: `SelfRenameChecks.swift`

**Interfaces:**
- Consumes: `SelfRename.plan`, `SelfRenameRecord` (Task 4); `RenameRelaunchArgs`, `AppRelaunch.relaunch(at:passthrough:)` (Task 5); `AuthorizationServicesEscalator.runAsAdmin(executable:args:prompt:)` (async, `Sources/Services/PrivilegedInstaller.swift`).
- Produces: `enum SelfRenamer { @MainActor static func run(origin: LaunchOrigin, url: URL?, then carryOn: @escaping () -> Void) }`. It calls `carryOn` on the main actor unless it relaunched, in which case it calls `NSApp.terminate(nil)`. `continueLaunching(origin:url:)` uses the `url` passed in, never a later `TrayLaunchOrigin.launchURL()` read (after the admin prompt the Apple Event is gone). `SelfRename.outcome(moved: Bool?, relaunchExit: Int32?) -> SelfRenameRecord.Outcome?` in core.

- [ ] **Step 1: Write the failing check** for `outcome`: declined (moved nil) → `declined`; move failed (false) → `failed`; relaunch non-zero → `failed`; relaunch 0 → nil (no record).
- [ ] **Step 2: Run it to see it fail.** `cd rt-tray && swift run mattstack-checks SelfRename`
- [ ] **Step 3: Implement `run`.** `.skip(.notOldName)` deletes any record (the app is horsey now) and carries on. `.skip(.targetExists)` writes `blocked` and carries on. Other skips carry on. A record is written only when its outcome or version differs from the stored one, so `shownAt` survives every rewrite. Both rename branches run only when `shouldAsk` is true; otherwise carry on. `.rename(needsAdmin: false)`: `FileManager.moveItem`. `needsAdmin: true`: `Task { await runAsAdmin(executable: "/bin/mv", args: [from, to], prompt: SelfRename.promptText) }`, then back on the main actor with the result (no blocking wait). After a move: `AppRelaunch.relaunch(at: to, passthrough: RenameRelaunchArgs.encode(RenameRelaunch(origin:url:renamedFrom: from)))`; exit 0 terminates; non-zero moves the bundle back by the same privilege path, writes `failed`, carries on. Declined or a failed move writes its record and carries on.
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks SelfRename`
- [ ] **Step 5: Commit** `tray: rename mattstack.app to horsey.app at launch`

### Task 7: A changed bundle path repairs what points at the old one

**Files:**
- Create: `rt-tray/Sources-core/Launch/RenameRepair.swift`, `rt-tray/Sources/RenameRepairRunner.swift`
- Modify: `rt-tray/Sources/AppDelegate.swift` (`continueLaunching`, before the translocation check and `FlavorLaunch.plan`)
- Test: create `rt-tray/Tests/MattstackCoreChecks/RenameRepairChecks.swift`

**Interfaces:**
- Produces, pure, in core:
  - `RenameRepair.lastPathKey = "MSLastBundlePath"`; `static func pathChanged(last: String?, renamedFrom: String?, current: String) -> (from: String, to: String)?`: `renamedFrom` (from the relaunch args) wins over `last`; nil when both are nil or the winner equals `current`.
  - `static func relinks(links: [(name: String, target: String)], from: String, to: String) -> [(name: String, newTarget: String)]`: every `~/.local/bin` symlink whose target is inside `from`, mapped to the same path inside `to`. Regular files (the dev wrapper) are not links and never appear.
  - `static func dockApps(_ persistentApps: [[String: Any]], from: String, to: String) -> [[String: Any]]?`: tiles whose `tile-data.file-data._CFURLString` names `from` (`file://` and plain forms, trailing slash kept) rewritten to `to`, `tile-data.file-label` set to the new name without `.app`, and the stale `book` bookmark removed so the Dock rebuilds it; nil when nothing matched.
  - `static func agentHashKeys(labels: [String]) -> [String]`: `MSAgentPlistHash.<label>` for each.
  - `static func runAll(_ steps: [(name: String, run: () throws -> Void)]) -> [String]`: runs every step, returns the names that threw.
- Produces `RenameRepairRunner.runIfMoved(store:renamedFrom:)`: does nothing on a translocated or removable-volume launch (`LaunchGuard.isTranslocatedOrOnRemovableVolume`), so a random translocation path is never recorded. Otherwise it reads `MSLastBundlePath` from `UserDefaults.standard` (the store `AgentPlistRefresh` uses, `AppDelegate.swift:269`); when `pathChanged` answers, runs through `runAll`: re-point the `relinks`; `lsregister -f <to>` and `-u <from>`; clear the daemon's and deck's plist hashes for this flavor's labels; rewrite `com.apple.dock` `persistent-apps` through `CFPreferences` and restart the Dock only when `dockApps` is non-nil. Then it records `MSLastBundlePath = Bundle.main.bundlePath` whether or not steps failed, and logs failed step names. `recordAppPath()` already writes `mattstack.appPath` every launch; with the plist hashes cleared, `AgentPlistRefresh` re-registers both agents from the new bundle when services start.

- [ ] **Step 1: Write the failing checks**: `pathChanged(last: nil, renamedFrom: nil, x)` and `(x, nil, x)` nil, `(old, nil, new)` the pair, `(nil, old, new)` the pair (the ordinary rename), `(stale, old, new)` gives `old`; `relinks` maps `deck` → `/Applications/mattstack-dev.app/Contents/Helpers/deck` to the horsey path and leaves a link into `~/Documents/GitHub/repo-tools/dist/rt` alone; `dockApps` rewrites `file:///Applications/mattstack.app/` and its label, drops `book`, leaves other tiles, nil for a Dock without the app; `agentHashKeys(["com.mattstack.daemon","com.mattstack.deck"])` both keys; `runAll` with the second of three steps throwing runs the third and returns the second's name.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks RenameRepair`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks RenameRepair`
- [ ] **Step 5: Commit** `tray: repair links, agents and the Dock after the bundle moves`

### Task 8: Say once when the rename could not happen, and name the sibling as it is on disk

**Files:**
- Modify: `rt-tray/Sources/SelfRenamer.swift`, `rt-tray/Sources-core/Launch/SelfRename.swift` (copy), `rt-tray/Sources-core/Flavor/FlavorHandoff.swift:69-71` and its copy callers, `rt-tray/Sources/AppDelegate.swift:477-478`
- Test: `SelfRenameChecks.swift`, `rt-tray/Tests/MattstackCoreChecks/FlavorHandoffChecks.swift`

**Interfaces:**
- Produces: `SelfRename.notice(for record: SelfRenameRecord) -> (title: String, body: String)?`: nil once `shownAt` is set; shown as one `NSAlert` after launch settles, then `shownAt` is written. `FlavorIdentity.bundleName(ofFlavor:installedAt:)`: the sibling's `lastPathComponent` from `urlForApplication(withBundleIdentifier:)` when installed, else `horsey-dev.app` / `horsey.app`.

Copy (follow `rt:ui-copy` for any change):
- Title, every case: "horsey couldn't rename itself"
- `blocked`: "There's already a horsey.app in <folder>. Quit this app, move the older copy to the Trash, and open horsey.app."
- `declined`: "Renaming mattstack.app to horsey.app needs your password. It will ask again after the next update. Everything works under the old name meanwhile."
- `failed`: "Rename mattstack.app to horsey.app in Finder, then open it again. Everything works under the old name meanwhile."

- [ ] **Step 1: Write the failing checks**: each outcome's copy with its folder; nil once `shownAt` is set; a sibling installed as `mattstack-dev.app` is named that in the stand-down copy, none installed names `horsey-dev.app`.
- [ ] **Step 2: Run them to see them fail.** `cd rt-tray && swift run mattstack-checks SelfRename FlavorHandoff`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `cd rt-tray && swift build && swift run mattstack-checks`
- [ ] **Step 5: Commit** `tray: tell the user once when the rename can't happen`

### Task 9: The VM harness and its update leg

**Files:**
- Modify: `rt-tray/vm/run/make-dmg.sh:2-8`, `run/make-appcast.sh:21-22,61-81`, `run/guest/install-app.sh:13,30-33`, `run/guest/trigger-update.sh:16`, `run/guest/assert-installed.sh`, `run/guest/ax.sh:16` (System Events process name), `run/walkthrough.sh:143-305,553-566`, `lib/common.sh`, `check-vm-scripts.sh`, `rt-tray/vm/README.md`, the `run/helpers/__tests__` fixtures
- Test: `rt-tray/vm/lib/__tests__/common.test.sh`, `bun test rt-tray/vm/run/helpers`

- [ ] **Step 1: Write the failing tests**: `assert-installed.sh --expect-name horsey.app` fails when `/Applications/mattstack.app` still exists, when `/Applications/horsey.app` does not, and when a `~/.local/bin` symlink dangles; the helper fixtures read `horsey-*.zip`.
- [ ] **Step 2: Run them to see them fail.** `bash rt-tray/vm/lib/__tests__/common.test.sh && bun test rt-tray/vm/run/helpers`
- [ ] **Step 3: Implement.** The harness takes the app name from the DMG it is given and the volume from `hdiutil attach` output. `ax.sh` takes the process name from the installed bundle's `CFBundleName`. `walkthrough.sh --update-dir` installs an old `mattstack-<v>.dmg`, updates through a `horsey-<v>.zip` feed, runs `assert-installed.sh --expect-name horsey.app`, and prints the Dock's app tile (`defaults read com.apple.dock persistent-apps`) to the run's log. A `--quarantined-rename` mode (it needs a notarized build: a release B candidate from `release.yml`, not the ad-hoc rehearsal build) copies the new build out as `~/Downloads/mattstack.app` with a `com.apple.quarantine` attribute and opens it: it stays `mattstack.app` (translocated launch; confirm Gatekeeper's first-open dialog and dismiss the move-to-Applications alert through `ax.sh`, rather than treating the `CoreServicesUIAgent` window as blocked the way `install-app.sh:65-70` does). Then it moves the copy into `/Applications` the way `install-app.sh` simulates a Finder drag (quarantine cleared), opens it, and expects `/Applications/horsey.app`.
- [ ] **Step 4: Run the tests and `rt-tray/vm/check-vm-scripts.sh`.**
- [ ] **Step 5: Commit** `vm: install either name, prove the update leg renames`

### Task 10: The release skills and preflight

**Files:**
- Modify: `lib/release/preflight.ts` (a new row), `skills/rt-release/{SKILL.md,prove-and-tag.md,publish-and-finish.md}`, `skills/mattstack-release/{SKILL.md,reference.md}`, `skills/rt-build-dev-app/SKILL.md`
- Test: `lib/release/__tests__/preflight.test.ts`

**Interfaces:**
- Produces: a preflight row `horsey-site` that reads `origin/main`'s `sites/docs/wrangler.jsonc` and `sites/home/index.html` (`git show`) and passes when the wrangler file routes both `docs.mattstack.dev` and `docs.horsey.dev` and the home page's `<title>` names horsey.

- [ ] **Step 1: Write the failing tests**: the row fails on a `main` whose wrangler lacks `docs.horsey.dev`, passes on one with both routes and a horsey title.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/release/__tests__/preflight.test.ts`
- [ ] **Step 3: Implement the row.** Then the skills (writing-skills first): the `rt:release` "Preflight verdict?" step routes the `horsey-site` row to a fix-or-hold gate like the store rows; asset names `horsey-<ver>.*`; `/Applications/horsey.app`; the update-leg walkthrough from an old `mattstack-<ver>.dmg` to the new feed with `--expect-name horsey.app`, and `--quarantined-rename`; release B's `rt-tray/sparkle-minimum-update` set to the latest release when B is cut (A or later; it must equal `releases/latest`) (`docs/release-and-distribution.md`, "Requiring an intermediate update"); the dev bridge's old asset name and its by-hand `dev-publish`.
- [ ] **Step 4: Run the tests and `rt skills check`.**
- [ ] **Step 5: Commit** `release: preflight the horsey site; skills name horsey.app`
