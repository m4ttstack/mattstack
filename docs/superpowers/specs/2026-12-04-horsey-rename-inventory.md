# horsey rename: where the code names the app

Companion to `2026-12-03-horsey-rename-design.md`. Every non-test, non-doc
file that names `mattstack.app` or `mattstack-dev.app` (or builds the name
from parts), as of 2026-12-04. A recount before the work starts is cheap:

```sh
git grep -l -E "mattstack(-dev)?\.app" -- ':!*__tests__*' ':!*Tests*' \
  ':!*.test.ts' ':!docs' ':!*.md' ':!*.mdx' ':!sites' ':!*.pen' ':!brand'
```

- **finds**: locates, launches, checks, copies, signs, quits or compares the
  bundle by its file name or path. It breaks the moment an install renames
  itself, so it goes through the either-name helper.
- **builds**: makes a file with that name.
- **says**: text a user reads. It belongs to the text sweep.

## finds

| File | Lines | What it does |
|---|---|---|
| `lib/rt-paths.ts` | 363-415, 444-447 | `TRAY_APP_BUNDLE`, `DEV_TRAY_APP_BUNDLE`, `installedTrayAppPath`, legacy paths. Most TS lookups go through it: the natural home for the helper. `TRAY_APP_NAME` is the executable, not the file. |
| `lib/flavor.ts` | 61 | File name per flavor (also printed in the version banner). |
| `lib/bundle-layout.ts` | 10, 253, 289 | File name per flavor; `bundleRoot` needs only `.app`. |
| `lib/deps/resolve.ts` | 21, 24, 37 | Roots are `/Applications/` plus the bundle constants. |
| `lib/release/app-swap.ts` | 13-20, 125 | `PROD_APP_PATH`, `DEV_APP_PATH`, `OPEN_DEV_APP`, and `DEV_APP_ANCHOR`, the pgrep pattern for the running dev app. |
| `lib/release/update-machine.ts` | 441, 444, 495, 739, 746, 831, 884 | Expects `mattstack.app` inside the DMG, installs to `PROD_APP_PATH`, reads its Info.plist, pgreps `DEV_APP_ANCHOR`. |
| `lib/release/dev-app-stage.ts` | 204, 256, 283 | Stages and returns `mattstack-dev.app`. |
| `lib/release/dev-publish.ts` | 42, 49 | Signs and notarizes `rt-tray/mattstack-dev.app`. |
| `lib/dev/dev-app.ts` | 6-9, 36, 77, 120-127 | Dev zip name, the `.app` inside it, `ditto` to `DEV_APP_PATH`. |
| `lib/dev/setup.ts` | 4, 14, 154 | `DEV_DECK` inside the dev bundle; prints `open <prod path>`. |
| `lib/dev/stages.ts` | 7-9 | `isMattstackRemote` matches only `m4ttstack/mattstack`. |
| `lib/setup/uninstall.ts` | 22, 161, 457-468 | Finds the other flavor's bundle, trashes the bundle. |
| `lib/setup/validators/rt-health.ts` | 21, 190-212, 301-332, 482 | Bundle in `/Applications` or `~/Applications`; `~/.local/bin/rt` links into it. |
| `lib/setup/steps/settings.ts` | 32-68 | Writes `mattstack.appPath` (the key stays; the value is the path). |
| `commands/daemon.ts` | 60-64, 160-368 | `installedTrayAppPath(TRAY_APP_BUNDLE)`; `open <path>` hints. |
| `commands/flavor.ts` | 17, 50, 125-126, 169-174 | `tell application "<name>" to quit`, then `pkill -x`. |
| `commands/post-install.ts` | 17-127 | Same quit pair; the stale `~/Applications/mattstack.app`. |
| `commands/dev.ts` | 188 | Prints `open /Applications/mattstack.app` as a command. |
| `commands/services.ts`, `commands/apps.ts` | 46; 85, 99 | Print `open -a mattstack` as a command. |
| `cli.ts` | 148, 181 | "Grant Full Disk Access to mattstack.app". |
| `rt-tray/Sources-core/Flavor/FlavorHandoff.swift` | 71 (+86-150) | `bundleName(ofFlavor:)` finds the sibling flavor. |
| `rt-tray/Sources-core/Flavor/FlavorLaunch.swift` | 138-152 | `prodLinkSuffix = "/mattstack.app/Contents/MacOS/rt"`. |
| `rt-tray/Sources/DevBuildWatcher.swift` | 18 | `staged/mattstack-dev.app`. |
| `rt-tray/Sources/AppDelegate.swift` | 605, 695-698, 910 | Bundle-id fallback, the `appPath` setting, `urlForApplication == bundleURL`. |
| `scripts/build-dev-app.ts` | 11, 90, 168 | `runningApp: "/Applications/mattstack-dev.app"`. |
| `scripts/ci/mac-runner/install.sh` | 29 | Falls back to the bundled `bun`. |
| `scripts/e2e-cleanroom.sh` | 6-7, 49, 53 | Copies `mattstack.app` out of the DMG. |
| `rt-tray/check-bundle.sh` | 2-177, 883 | `PROD=`/`DEV=` paths, `rm -rf`, asserts the executable names. |
| `rt-tray/vm/**` | about 20 files | The VM harness. Moves to the new name. |

Safe already (match any `.app`, or comment only): `lib/bundled-tool.ts`,
`lib/deps/links.ts` (message text), `lib/release/dev-app-cache.ts`,
`lib/ui/resolve.ts`, `apps/deck/src/services/{bundle-layout,helper-owner}.ts`,
`apps/deck/src/api/{dev-mode,register,status}.ts` (`MSDevBuild` key, not the
name), `apps/deck/src/registry/serve-shape.ts`, `apps/deck/core/board/logic.ts`,
`Sources-core/Launch/LaunchGuard.swift` (the setting key),
`scripts/lib/app-identity.ts`, `plugins/mattstack/hooks/load-skill.ts:98`
(message text).

## builds

| File | What it makes |
|---|---|
| `rt-tray/build.sh` | `APP_NAME`; `$APP_NAME.app`; install mode pkills `$APP_NAME.app/Contents/MacOS/$APP_NAME`, then replaces it. |
| `rt-tray/project.yml`, `rt-tray/Info.plist` | `PRODUCT_NAME`, `CFBundleName`, `CFBundleDisplayName`, `CFBundleExecutable`. |
| `.github/workflows/release.yml` | 281-352 bundle paths; 342-364 zip and dmg; 385 checksums; 419-420 asset assertions; 444-445 release globs (`fail_on_unmatched_files: false`). |
| `scripts/release/appcast.sh` | 34-36 `mattstack-*.zip` (exactly one); 117-123 `zip_build` strips `mattstack-`; 79-80 old enclosures. |
| `scripts/release/make-dmg.sh` | Volume name `mattstack` (user-visible). |
| `lib/release/verify.ts` | 69, asset names. |
| `.gitignore` | 14-15. |

## says

`cli.ts`; `commands/{apps,daemon,home,post-install,services,settings,setup,state-backup-init,uninstall}.ts`;
`lib/command-tree-def.ts` 3276-3312; `lib/{daemon-config,notifier}.ts`;
`lib/home/age-key.ts`; `lib/secrets/store.ts`; `lib/state/backup-{lfs,tools}.ts`;
`lib/setup/{apply,emit,form,need,permissions,state,update}.ts`;
`lib/setup/steps/{deck,home,services,step-utils,tools}.ts`;
`lib/setup/validators/{mac,tools}.ts`;
`packages/rt-client/src/settings/registry-defs.ts` 457-462 (the key's description);
`plugins/mattstack/attachments/parameterized-skills/scripts/merge-manifests.sh`;
`apps/chat/src/server/fixtures.ts`; `apps/chat/design/**` (mock text);
`rt-tray/Sources/Setup/ChecklistRowSnapshot.swift`.
