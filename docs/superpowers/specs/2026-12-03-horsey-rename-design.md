# Rename the product to horsey

## Intent

The product is called mattstack today, which puts Matt's name on everything
a user sees. It becomes **horsey**, a play on the "jockey riding a very fast
AI horse" line: Claude is the horse, the person steering it is the jockey.
The name joins the herding family the tools already use (herdr, shepherdr,
paddock, stable, pr-usher).

mattstack does not disappear. It stays as the **publisher**, the way a
maker's name sits above a product (`@vercel/next`): the npm scope, the
GitHub org, the plugin marketplace and the data folder keep it. Users meet
horsey; mattstack is the label on the box.

## Goals

- Every surface a user sees day to day says horsey: the app, its menu bar
  title and windows, CLI and setup text, the docs, the skill prefix.
- Every existing install ends up as `horsey.app` on disk. An install that
  keeps the `mattstack.app` filename after updating is a failure, not a
  leftover.
- Nobody re-grants macOS permissions or re-adds login items.
- Teammates on the work team (and any other installed team) move over
  through normal updates, without hand steps.

## Non-goals

- Renaming the publisher: `@mattstack/*` npm packages, the `m4ttstack`
  GitHub org, the `mattstack` plugin marketplace name.
- Moving the data folder. It stays `~/.mattstack`; `MATTSTACK_*` env vars
  stay with it.
- Changing bundle ids or launchd labels (`com.mattstack.*`).
- Renaming tools that are not named after Matt: `rt`, `deck`, `board`,
  `gitq`, `chat`, `console`, `boxscore`, fast-browser, herdr. The CLI
  stays `rt`; there is no `horsey` command (Matt's decision). flock is the
  exception: it becomes stable (see "flock becomes stable").
- Renaming code identifiers, file names and internal manifests
  (`mattstack.deck.json`, variables, module names). Users don't see them.

## Anti-goals

- An app that renamed itself but lost its login item, its daemon or deck
  agents, its permission grants, or its Dock tile.
- A stretch where some teammates' Claude sessions have neither
  `/mattstack:` nor `/horsey:` skills.
- Breaking the Sparkle update chain: an old install that can no longer find
  or accept updates.
- A rename sweep that touches strings asserted byte for byte (chat delivery
  frames, `--json` envelopes, usage strings) without updating the e2e and
  pty assertions that hold them.

## Constraints

- Sparkle 2.10.0 (stock, `rt-tray/deps.lock`) installs an update over the
  running bundle's own path, so the filename survives an update. Its
  `SPARKLE_NORMALIZE_INSTALLED_APPLICATION_NAME` build setting renames on
  install, but only when the *installed* copy's Sparkle has it, so it helps
  from the second update after it ships, and it needs a custom Sparkle
  build.
- Permission grants follow the bundle id and signature, not the path. A
  login item registered through SMAppService follows a move: one record,
  path updated (proven in Syrtis, below).
- The tray already runs work on the first launch after an update:
  `rt setup update`, and `AgentPlistRefresh`, which re-registers launch
  agents whose plist changed.
- Flavor exclusivity: one app (prod or dev) runs a machine at a time
  (`docs/release-and-distribution.md`, "Flavor exclusivity").
- `m4ttstack/mattstack` is renamed on GitHub. Installed apps reach the
  Sparkle feed through GitHub's redirect from the old repo name, so neither
  `m4ttstack/mattstack` nor `m4ttstack/rt` may ever be recreated (extends
  the existing AGENTS.md rule).
- The work team's pack lives in a repo the employer can see. Rewriting its
  `mattstack:` references to `horsey:` is allowed (no mattstack ticket ids
  go in).
- Team pack releases are decoupled from app releases; a pack only raises
  `minEngine` for a real need.

## Approaches

Two ways to ship it were considered:

- **A. One cut-over release.** App self-rename, plugin swap, docs, text and
  repo all land together. No mixed naming, but one very large change, and
  a failure in either migration (app rename or plugin swap) sends both back.
- **B. Two releases.** Release 1 is the brand and the app; release 2 swaps
  the skill prefix. Each migration ships and is checked on its own; the plugin
  swap, which touches Claude on every teammate's Mac and needs packs
  recompiled in step, gets its own release. The cost is a week or two where
  the app says horsey and the skills still say `/mattstack:`.

**Matt picked B.**

For the app rename itself, a Sparkle-only rename was ruled out (two updates
before it takes effect, plus a custom Sparkle build), and the
display-name-only option was ruled out by the goal that every install ends
up as `horsey.app`. The self-rename on launch is the approach.

## Release 1: brand and app

### App identity

- `rt-tray/build.sh`: `APP_NAME` and `DISPLAY_NAME` become `horsey` (prod)
  and `horsey-dev` (dev). Lowercase, as today. Bundle ids, daemon and deck
  labels unchanged.
- The DMG, zip and appcast enclosure names follow (`horsey-<version>.dmg`
  and so on).
- `SU_FEED_URL` points at `m4ttstack/horsey`. Old installs keep reaching
  the feed through the old URL's redirect.
- Dev builds follow the same rename: the dev zip
  (`mattstack-dev-<version>.zip`, `lib/dev/dev-app.ts`), its publishing
  (`lib/release/dev-publish.ts`, `dev-app-stage.ts`, `dev-app-cache.ts`),
  `DEV_RELEASE_REPO`, and the tray's `DevBuildWatcher`. A dev app installed
  before the rename must still find and accept the next dev build (added
  2026-12-04). The old dev app's own rt and tray look for the old zip
  name, the old `.app` name inside it and the old staged name, so for a
  bridge period the dev build is published and staged under the old names
  (`mattstack-dev-<version>.zip` holding `mattstack-dev.app`) and the
  self-rename converts it on first launch. A test runs the old lookup
  against the new publisher. (My call.)
- Release packaging changes in one PR: `release.yml`'s bundle paths, asset
  names, checksums and release globs; `appcast.sh`'s zip glob (new name
  only) and `zip_build`, which strips either prefix so old enclosures
  fetched for deltas still count; `lib/release/verify.ts`; the DMG volume
  name in `make-dmg.sh`. The "assert release assets are complete" step
  stays, since the release globs don't fail on no match.
- The executable inside the bundle (`CFBundleExecutable`) stays
  `mattstack` and `mattstack-dev` (Matt, 2026-12-04).

### Self-rename on first launch

The pattern is Syrtis's (`Nanako0129/syrtis#395`), adapted:

- Runs at the very start of `applicationDidFinishLaunching` (the plan's
  correction: only there are the launch origin and launch link readable),
  and the relaunch carries both, so a login-item launch comes back as one
  and never takes the Mac from the other flavor.
- Fires only when the running bundle's filename is exactly `mattstack.app`
  (prod) or `mattstack-dev.app` (dev), the launch is a user session, the
  path is not translocated, and no `horsey.app` / `horsey-dev.app` sits
  beside it.
- When the folder is not writable (a standard user under `/Applications`),
  the app asks once for admin authorization to rename itself, the way
  Sparkle does for a protected install (Matt's decision). Declining leaves
  it running in place and asks again at a later launch.
- Moves the bundle within its own folder (wherever that is, not only
  `/Applications`), relaunches the new path with `open -n`, exits.
- A failed move continues in place. A failed relaunch moves the bundle back
  and continues.
- The relaunched app repairs a pinned Dock tile, then re-registers the
  daemon and deck agents (the existing agent refresh, triggered by the path
  change if the plist hash alone wouldn't), and runs `rt setup update`.
- In that same first launch, before anything reads them: it rewrites the
  `mattstack.appPath` setting, re-points `~/.local/bin/rt` (a dangling link
  reads as "not prod" in `FlavorLaunch.swift` and fails `rt-health`), and
  registers the new path with LaunchServices (`lsregister -f`; nothing
  calls it today), so `mattstack://` links and the
  `urlForApplication == bundleURL` check in `AppDelegate.swift` see the
  new path, not the old one.
- A quarantined first launch runs translocated, where the rename can't
  happen; that launch skips it (the translocation rule above), and the
  first launch after the user moves the app (a Finder drag ends
  translocation) renames. Tested on a quarantined copy named `mattstack.app` carrying
  the new build (a downloaded new DMG already holds `horsey.app`).
- When it can't rename (a `horsey.app` already there, authorization
  declined, a move that fails), the app runs as it is and tells the user
  once, in plain words, with the fix (see "Left to the builder").

### Code that finds the app by path

Every non-test, non-doc place that finds the app by its bundle name
resolves it through one helper instead (one in TypeScript, one in Swift;
no script that runs on a user's Mac locates the app, so no shell helper:
the build, CI and VM scripts move to the new name). During the transition the helper accepts either filename,
so a not-yet-renamed install still works.

There are about 70 such files, not the handful first listed (recount
2026-12-04). The ones that break on the spot after a rename:

- deck's bundle lookup (`apps/deck/src/services/bundle-layout.ts`,
  `helper-owner.ts`, `apps/deck/src/api/*`).
- Flavor exclusivity, which finds the other flavor's bundle by name
  (`lib/flavor.ts`, `rt-tray/Sources-core/Flavor/FlavorHandoff.swift`,
  `FlavorLaunch.swift`, `Launch/LaunchGuard.swift`).
- The mattstack plugin's `hooks/load-skill.ts`.
- rt's own paths and setup (`lib/rt-paths.ts`, `lib/bundle-layout.ts`,
  `lib/bundled-tool.ts`, `lib/deps/*`, `lib/setup/**`, `commands/*`),
  the notifier and the secrets store.
- Release and CI (`release.yml`, `lib/release/*`, `scripts/build-dev-app.ts`,
  `scripts/lib/app-identity.ts`, `rt-tray/check-bundle.sh`,
  `scripts/ci/mac-runner/install.sh`, `scripts/e2e-cleanroom.sh`) and the
  `rt-build-dev-app` / `rt-release` skills.

Code that finds the app by name rather than path breaks the same way and
goes through the helper too:

- `tell application "mattstack" to quit` (`commands/flavor.ts:169`,
  `commands/post-install.ts:51`): AppleScript finds the app by its file or
  display name. It addresses the app by bundle id instead.
- pgrep and pkill patterns built from the path: `DEV_APP_ANCHOR`
  (`lib/release/app-swap.ts:20`, used by `update-machine.ts`, which would
  decide the dev app isn't running and never relaunch it) and
  `rt-tray/build.sh`'s install-mode `pkill -f`.
- rt's own updater (`lib/release/update-machine.ts`): looks for
  `mattstack.app` inside the DMG and installs to
  `/Applications/mattstack.app`. It finds the app in the DMG under either
  name and installs over whichever name is already on disk, never adding a
  second copy beside `horsey.app` (two bundles with one bundle id confuse
  LaunchServices and the login items).
- Hints that print a command to copy: `open -a mattstack`
  (`commands/services.ts:46`, `commands/apps.ts:85,99`),
  `open /Applications/mattstack.app` (`commands/dev.ts:188`), and
  "Grant Full Disk Access to mattstack.app" (`cli.ts:148`) print the name
  on disk.
- `isMattstackRemote` (`lib/dev/stages.ts:7-9`) accepts both repo names, so
  `rt dev setup` keeps working in a checkout cloned before the repo rename.

The rest only print the name and belong to the text sweep. The VM harness
(`rt-tray/vm`) and tests move to the new name. The full inventory, each
file marked "finds the app" or "says the name", is
`2026-12-04-horsey-rename-inventory.md` beside this spec.

### Brand

Done on the `horsey-rename-spec` branch, ahead of the rest of release 1:
the robo-pony mark, the regenerated app, menu bar and favicon icons, the
home site rebrand, and the horsey design system (logos, components,
tokens, including each app's icon color from the viewer). The new
`AppIcon.icns` and menu bar image reach users with release 1's build.

The mark has since moved from the robo-pony to the pixel horse, and the
icons follow it. The macOS app icon is the pixel horse on a squircle
that runs from cream #f6f4f0 at the top to mist #dde2e8 at the bottom (Matt,
2026-12-05, picked from mocks; it replaces the flat beige #f4f2ee of
2026-12-04). A dark variant, when one ships, uses the slate tile
(#34405a to #222b3f) with a cream #f4f1eb mane, as Stable's icon does
(Matt, 2026-12-05). The tile
sits in the macOS icon margin (824 of 1024 px), and the full logo spans
82.5% of the tile at the large sizes: 8x at 1024, 4x at 512, 2x at 256 and
1x at 128, the size the Dock draws (Matt picked the proportion in a mock, and
the full horse at 128 on 2026-12-05). The small sizes use the head mark: the
16 px mark at 3x for 64 and at 1x for 32 and 16; at 16 the tile fills the canvas. `scripts/gen-brand-assets.ts`
renders `AppIcon.icns`, the menu bar images and `brand/horsey/exports/app-icon/`
from the pixel masters in `brand/horsey/logos/` (rewritten 2026-12-04). The
site's favicons and apple-touch icon are drawn by hand and the script
leaves them alone.
The menu bar template image is the pixel head mark in one colour, with
the visor cut out and the eyes kept as dots inside it (option B, Matt,
2026-12-04): the 16 px mark for 1x and the 32 px mark for 2x. The site's
`og.png` is the logo lockup on beige with "an agentic application stack
for engineers" (done 2026-12-04; source `brand/horsey/og.html`).

The docs header shows the full logo at 42.5 × 24 (2026-12-04), from
`sites/docs/static/img/horsey-logo.svg`, which a test keeps identical to
the master.

The home site went live on mattstack.dev on 2026-12-03, deployed from this
branch ahead of release 1. Its join page says "Open horsey" while every
installed app is still `mattstack.app` and its deep link is still
`mattstack://join/<code>`. The link works either way; only the words
disagree. My call: leave the button as it is (the menu bar and about box
are what a user checks, and they move in release 1) and have release 1's
text sweep confirm the page and the app agree. Until this branch merges, a deploy from `main`
(`bun run deploy` in `sites/home`) puts the old mattstack site back.
The docs went live the same day, rebranded in look and prose (the app's
file name, paths, packages, plugin names and on-screen labels stay
literal until release 1 renames them). The same hazard applies, and it
is likelier: a release's publish leg runs `bun run docs:deploy` from
`main`, so a release cut before this branch merges puts the mattstack
docs back and drops `docs.horsey.dev` from the Worker.

### Window splash

The viewer window's splash (`rt-tray/Sources/Window/SplashView.swift`)
still draws the mattstack "m" and layers glyph, whose layers spring in
bottom-up. Release 1 replaces it with the horsey startup animation,
`brand/horsey/animations/horsey-startup.svg`: the full-body horse, whose
outer mane and sparkles fade in over about a second, then blinks every
3 seconds.

- SwiftUI cannot play an animated SVG, so the splash redraws the horse
  from the same shapes: fixed paths, the staggered fade-ins at the SVG's
  own delays, and the eyes squashed to a line for the blink. Colors come
  from the `logo` group in `brand/horsey/tokens.json`.
- Everything around the mark stays: the spinner while deck starts, the
  Can't reach deck panel, and `SplashTuning`'s minimum visible time,
  retuned to the new animation's length.
- Reduced motion shows the finished horse with no fades or blink, as the
  SVG does.
- `WindowPreview.swift`'s splash shots are the check, in both flavors.

Decided with the mock in front of Matt (2026-12-04; `Window splash ·
horsey` in `brand/horsey/brand-mocks.pen`, animated copies in the
session's scratch page):

- The background follows the Mac's appearance: beige #f4f2ee in light
  mode, brand-ink #0e1116 in dark mode. The Can't reach deck panel
  follows it, with dark text on beige and white on ink, and Retry takes
  the brand cyan.
- The dev flavor's horse turns amber: body #ffb347, far legs #c7802a,
  streaks #ff9f43, sparkles golden #f2b632 (darker than the first pale
  #ffd166, which vanished on beige; Matt, 2026-12-04); mane, visor and eyes
  stay. An amber "dev" badge sits in the window's top-right corner (Matt).
  The dev pill in the menu bar takes the same amber.
- Every logo has a dev copy in the same map, and the dev app's Dock icon is
  the horsey app icon in amber (Matt, 2026-12-04).
  `scripts/gen-brand-assets.ts` writes them: `brand/horsey/logos/*-dev.svg`,
  `brand/horsey/exports/app-icon-dev/` and `rt-tray/AppIcon-dev.icns`, which
  replaces the old "m" icon `make-icon.swift` drew.

### Setup window colors

The setup and onboarding window still wears mattstack's palette. Almost
all of it lives in `FastTheme` (`rt-tray/Sources/Setup/Fast/FastTheme.swift`):
the pink accent #E64980 and every wash, tile and glow made from it, the
purple #BE96F0 that starts the run screen's progress bar, and violet-grey
grounds and text (#0E0E14 window, #21212B cards, #9D9DA6 secondary text).
Release 1 moves it to the horsey tokens in `brand/horsey/tokens.json`.

- Accent: brand-signal #46d2e4, with its washes and glows rebuilt from it.
  The progress bar runs mint #38d394 to lime #7fe35e (see the horseys below).
- Grounds, lines and text: the dark theme tokens (brand-ink #0e1116,
  surface #161b22, line #2a313b, ink #e6edf3, mute #9aa4b2).
- The primary button's text turns dark (brand-ink), because white on
  cyan is about 1.8:1; the site's buttons do the same.
- Success, warning and failure keep their meaning; each is checked against
  the new grounds.
- Stray uses outside `FastTheme` follow it: `StepsSheet`'s tint already
  reads `FastTheme.accent`; `ChooseSheet` uses the system accent color,
  which should become the brand accent too.
- The window stays dark only, as `FastAppearance` has it today.
- Matt approved the colours in the mock (`Z · Fast setup in the horsey
  palette` in `docs/apps/design/setup/setup.pen`, 2026-12-04) and wants
  horseys in it: the Ready screen shows the full-body horse in place of
  the green check, under the heading "This Mac is ready to ride!" (Matt;
  today `ReadyScreen.swift` says "This Mac is ready"). The full logo
  (head with its streaks trailing) rides the leading edge of the run
  screen's progress bar at 42.5 × 24 pt, one logo pixel per screen pixel
  on a retina display, and the bar's fill runs mint #38d394 to lime
  #7fe35e, the logo's sparkle greens, so the cyan horse stands out
  against it (Matt picked it in the mock's `Rider options`). The 16 px
  head sits before "horsey" in every title bar, and the 32 px head replaces the hourglass tile on the
  waiting screen (all Matt).
- Built as UI work: mocked in pen.dev first, then built live with Matt,
  never handed to a subagent loop. `rt-tray --render-fast-setup-snapshots`
  renders every screen for the check, and the setup snapshot baselines
  are re-recorded once Matt signs off on the look.

Two more surfaces move with it:

- The worktree panel's blue accent #2f6feb (`WorktreeTokens.swift`, light
  and dark pairs) becomes the brand accent: brand-signal in dark, the
  #0a7383 signal-text in light, as the site does.
- The dev flavor's orange "dev" pill beside the menu bar mark
  (`devMarkImage` in `AppDelegate.swift`) gets a horsey treatment, decided
  with the splash's dev look so the two match.

### flock becomes stable

flock, the native Mac window onto herdr, is renamed **stable** and takes
the horsey in place of the ram (Matt's decision).

Its icon is two rearing horses facing each other, one cyan and one amber
(Matt, 2026-12-04; it replaces the head-with-echoes icon picked earlier
that day). The art is Matt's PNG traced onto a 15px grid, one cell per
block: 81 x 51 cells in the brand colours, solid visors, one-cell eyes,
square sparkles, the amber horse's pale sparkles in the new gold #f2b632.
Matt's later picks (same day): the manes and tails are cream #f4f1eb in
place of slate, the hooves light slate #9aa3b0, and the tile slate blue
(#34405a to #222b3f), all chosen from mocks. The traced source stays in
`brand/horsey/explorations/stable-rearing/`; the final cell grid, colours
baked in, is `brand/horsey/exports/stable/stable.grid`, and
`make-stable-icon.py` beside it renders `AppIcon.appiconset` and
`stable.icns` from it. From 128 px up the art scales by whole pixels;
below that it is scaled smoothly. The home site's `assets/stable.png` is
the 512 px render.

Done on this branch: the icon set, and the home site's section, which
says stable and shows the icon (its download still points at
`m4ttstack/flock` releases).

Left for the flock repo, on its own schedule:

- The app icon, from `brand/horsey/exports/stable/AppIcon.appiconset`.
- The app's name, window titles and menus.
- The ram everywhere else in the app (`HerdrRam`): the pane loader, the
  profile-switch loader, the no-herdr screen and the herds list.
- The bundle id, the repo name and the Sparkle feed. Not decided yet:
  renaming any of them strands installed copies unless the old feed
  redirects, so it needs its own plan.

An idea for stable, not decided yet: use the run of greens from yellow to
blue (`brand/horsey/explorations/robo-horse/color-options.png`) in the app
itself, for example one shade per herd, pane or profile.

### User-facing text

- App: menu bar title, about box, windows, setup screens, notifications,
  test-drive banner.
- CLI: rt's printed text, setup checklist wording, `--help` descriptions.
  `rt --help` opens with the horsey wordmark line and lists the apps by
  their plain names; the command stays `rt`.
- Docs site and READMEs: horsey throughout; mattstack named only as the
  publisher.
- Skill and rule prose that names the product: horsey. (The skill
  *prefix* waits for release 2.)
- Also user-visible, found 2026-12-04: the admin-password prompt reasons
  (`rt-tray/Sources-core/Needs/NeedModels.swift`), the console's tab title
  (`apps/console/index.html`, `mattstack-console`), deck's "mattstack"
  board section and manager label (`apps/deck/core/board/logic.ts:223`,
  `apps/deck/src/registry/lifecycle.ts:5`; its `key` stays), the DMG
  volume name, and the plugin and marketplace descriptions in `/plugin`
  (the plugin *names* wait for release 2).
- Every setup sentence lives twice, in `lib/setup/form.ts` and
  `rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift`; they change
  together.
- Sentences that mix the product name with a local host keep the host:
  "Open .mattstack links in the horsey window", `https://board.mattstack`.
  The sweep is by hand, not find-and-replace.
- New things setup creates carry the new name (the Slack app,
  `mattstack (<slug>)` today, and forge token names); existing ones keep
  theirs. (My call.)
- A rule for the sweep: a string changes when a user reads it; an
  identifier, path, key, label or manifest name stays. Stays, named so the
  sweep leaves them: keychain services (`mattstack-age-key`,
  `mattstack-signing-key`, account `mattstack`; renaming orphans the keys),
  the notary profile `mattstack-notary`, the home repo's commit identity
  (`mattstack` / `home@mattstack.local`), the tray's `/health` reply
  `"app":"mattstack"`, the MCP server name, CI cache keys, the herdr session
  `mattstack-bg`, and the `@mattstack/*` npm scope.

### Local URLs and URL scheme

- The local proxy is a root launch daemon whose plist pins
  `PORTLESS_TLD = "localhost,mattstack"`
  (`rt-tray/proxy-helper/Sources/ProxyInstall/LaunchdPlist.swift`), and
  changing it re-runs the privileged installer, which prompts for an admin
  password. So `.horsey` is **not** in release 1. It is added with the next
  portless version bump, which already prompts (Matt's decision). From
  then on `https://<app>.horsey` is the form rt prints and opens, and
  `<app>.mattstack` keeps working (both suffixes in the proxy and
  `OpenLink`). Until then, URLs stay `<app>.mattstack`.
- `horsey://` is registered alongside `mattstack://` in release 1 (no
  privilege needed), for every link kind: `open`, `join` and dev logins
  (`LaunchGuard.swift` `JoinLink`, `DevLoginLink.swift`, `OpenLink.swift`,
  and the TS parsers). A deck page already hands `horsey://` to macOS:
  `webviewNativeSchemes` lists the schemes the webview loads itself, and
  every other scheme opens externally (corrected 2026-12-04).
- What rt, invites and the join page *print* stays `mattstack://` through
  release 1, because an install that hasn't updated yet can't open
  `horsey://`. Printing switches to `horsey://` a release later. (My call;
  this replaces "rt prints the horsey form".)

### Docs and domains

- Release 1 ships on the current domains: the rebranded home page and docs
  stay at `mattstack.dev` and `docs.mattstack.dev`.
- horsey.dev is owned, and since 2026-12-03 it serves the home page too:
  it is a second custom domain on the `mattstack-dev` Pages project, so
  both domains show the same site and every deploy updates both.
  `docs.horsey.dev` serves the docs the same way, as a second custom
  domain on the `mattstack-docs` Worker (`sites/docs/wrangler.jsonc`).
- The rest of the move waits until trademark clearance for "horsey" is
  done (Matt's decision). Then:
  `horsey.dev` serves the home page (`sites/home`); `docs.horsey.dev`
  serves the docs (`sites/docs`, Worker `mattstack-docs` gains the route);
  `mattstack.dev`, `docs.mattstack.dev` and `install.mattstack.dev` 301 to
  the matching horsey.dev paths, and `install.horsey.dev` becomes the
  install link everything prints.
- `switchboard.mattstack.dev` and `deck.mattstack.dev` stay either way:
  installed clients call them and users don't see them.

### Other repos (first task, before release 1 ships)

Audit the herdr fork, paddock/flock, fast-browser, the superpowers fork,
matt-skills and every team pack for code that finds the app by
`/Applications/mattstack.app` or shows "mattstack" as the product name. Any
that finds the app by path ships a fix (accept either filename) before
release 1, because a self-renamed install breaks it on the spot. Product
name text in those repos can follow at their own pace. (The builder check
could not search outside this repo; this is my call.)

Audited 2026-12-04: nothing in herdr, herdr-core, herdr-ms, flock,
fast-browser, superpowers, matt-skills or the work org's team packs
finds the app by name. fast-browser's launcher check matches any
`*.app/Contents/Helpers/`, so `Contents/Helpers` keeps its name. Text that
names the product: fast-browser's `doctor` ("belongs to mattstack.app",
`lib/commands/doctor.mjs:731,732,755`, README and tests), and the fork
labels, which stay (Matt, 2026-12-04). The work team's settings
key `github.com/m4ttstack/mattstack` (`teams/acme/settings.team.jsonc`)
is covered under "Repo".

fast-browser's icon turns from pink #ff84ad to the yellow #f5c26b the viewer
and site draw for it, the same squircle and bolt, edge to edge (Matt,
2026-12-04): the app icon and store icon in m4ttstack/fast-browser#50, the
Chrome extension's icons in m4ttheweric/playwright#7. The extension shows
the new icon only after its next release, a `runtime-lock.json` pin and a
Chrome Web Store publish.

### Repo

- GitHub repo `m4ttstack/mattstack` renamed to `m4ttstack/horsey` in
  release 1 (Matt's decision).
  References in the repo (567 of them) follow; the AGENTS.md "never
  recreate" rule names both old names.
- Other `m4ttstack/*` repos (marketplace, herdr, gitq, fast-browser)
  keep their names. The flock repo is left to "flock becomes stable".
- Git reads and API GETs follow GitHub's redirect from the old name. Writes
  may not: `lib/release/release-app.ts` POSTs trees and commits and PATCHes
  `main` under `RT_REPO`, and a redirected POST can quietly turn into a
  GET. So every repo-name constant (`RT_REPO`, `DEV_RELEASE_REPO`,
  `scripts/gen-docs.ts`, `scripts/update-docs.ts`, `lib/team/invite.ts`,
  `lib/dev/*`, the tests that pin them) merges first, the rename happens
  next, and the release is cut after.
- Done with the rename, by hand, in the same sitting:
  - The Mac runner: `scripts/ci/macos-runner.ts`'s `REPO` and the
    installer constants change, and `scripts/ci/mac-runner/install.sh`
    re-runs on the Mac mini. The installed hook copy keeps the old name and
    refuses every job until then. A throwaway PR proves it.
  - Renovate: both entries in `.github/renovate-global.json5`; a missing
    repo fails the whole run.
  - Railway: confirm the switchboard service's connected repo after the
    rename and trigger a test deploy.
  - The work team settings key `github.com/m4ttstack/mattstack`, and
    any other `repos.<identity>` section, follows the identity decision
    below.
  - `package.json` `repository`/`homepage`/`bugs` in the published packages
    change at each package's next publish.
- Stored state keyed by the repo's identity: nothing re-keys until a
  checkout's `origin` URL changes, and git keeps working through the
  redirect, so without help everyone stays on the old key while fresh
  clones start empty under the new one, and the chat room splits
  (`#mattstack` and `#horsey`; the room comes from the identity). Settled
  under "Decided 2026-12-04" at the end.

### Release 1 order

1. Merge `horsey-rename-spec` (PR #1324) into `main` before any release is
   cut, so a release's docs deploy and a site deploy from `main` publish
   the horsey site and docs, not the old ones.
2. Ship the either-filename helper (and the other repos' fixes) in a
   release of its own, ahead of the rename, so every install can find the
   app under either name before any install renames itself.
3. Then the release that renames the app, with the text sweep and the
   repo rename (constants merge, rename, then tag; see "Repo").

Before the rename release is tagged:

- The VM walkthrough's update leg runs from the last released
  `mattstack-<version>.zip` to the built `horsey-<version>.zip` and checks
  the name on disk after the self-rename. Nothing else proves Sparkle in an
  old install accepts a zip holding `horsey.app` (same bundle id, key and
  team), and `SUVerifyUpdateBeforeExtraction` makes a failure silent.
- An `rt-release` preflight checks that `main` has the horsey site and both
  docs routes in `sites/docs/wrangler.jsonc`.

A footgun for every deploy in between: `bun run deploy` in `sites/home`
from any branch but `main` makes only a Cloudflare preview; the production
deploy is `bunx wrangler pages deploy dist --project-name mattstack-dev
--branch main`.

## Release 2: the skill prefix

- `plugins/mattstack` becomes `plugins/horsey`; `plugin.json` name
  `horsey`. In the marketplace (still named `mattstack`) the plugin id
  becomes `horsey@mattstack`.
- Every `mattstack:<skill>` reference becomes `horsey:<skill>` (about 400
  files: skills, compiled verbs, rules, team pack sources, docs, tests).
  `ENGINE_PACK_REF`, `BASE_PLUGINS` and the plugins setup step move to
  `horsey@mattstack`.
- **Order, so no Mac is left with neither prefix** (my call, from the
  builder check):
  1. The horsey-built team packs (the work team's and every other installed
     pack, recompiled with `horsey:` references, `minEngine` raised to the
     release-2 engine, the one real need for it) publish before the app
     release.
  2. The release-2 marketplace catalog lists `horsey` **and** keeps a
     frozen `mattstack` entry for one more release, so a Mac whose catalog
     refreshes before its app updates still resolves its installed plugin.
  3. Setup installs `horsey@mattstack` and confirms it loaded. It removes
     `mattstack@mattstack` only once every installed pack is built against
     the horsey engine; until then both stay installed.
  4. The release after drops the frozen `mattstack` catalog entry.
  Running sessions keep their skill list until `/reload-plugins`; the
  release notes say to run it.
- **MCP tool names change**: `mcp__plugin_mattstack_mattstack__*` becomes
  `mcp__plugin_horsey_mattstack__*`.
  - `lib/setup/base-permissions.ts`, `.claude/rules/mcp-and-gates.md`, the
    docs and skill text that name tools move to the new prefix.
  - The gate-form mod and plugin hooks (`mods/gate-form/src/register.tsx`,
    `plugins/gate-form/hooks/register.js`) match both prefixes, and ship
    before release 2, since they update on their own schedule.
  - Setup rewrites the old tool prefix to the new one in the permission
    lists of `~/.claude/settings.json`, including entries people added by
    hand, and touches nothing else in the file (Matt's decision).
- Rules the plugin ships into the shared Claude rules folder move with it;
  the reconcile removes the old copies.
- Matt's own memory and CLAUDE.md files that cite `mattstack:` skills are
  his to update; setup does not rewrite personal files. The release notes
  say so.

## Prior art

- Syrtis `#395` (TokenBar.app to Syrtis.app): self-rename before
  `NSApplication`, relaunch with `open -n`, Dock repair; verified the full
  Sparkle chain and that an SMAppService login item follows the move.
- EMSuite `#774`: the Sparkle normalize setting, and why it only helps
  from the second update.
- Cron to Notion Calendar: a shipped rename through auto-update, method
  unpublished.

## Decided 2026-12-04 (Matt)

- **The executable name** inside the bundle stays `mattstack` (and
  `mattstack-dev`). `pkill -x`, `TRAY_APP_NAME` and the bundle checks keep
  working as they are.
- **Repo identity after the rename**: setup rewrites each checkout's
  `origin` from `m4ttstack/mattstack` to `m4ttstack/horsey`, so every
  machine moves to the new key together. The daemon's rename detection
  then moves the stored state, as for any renamed repo (the migration
  itself never re-keys). A setup migration may not write the org or team stores,
  so team `repos.<identity>` sections (the work team's key included) move when
  an admin runs `rt repos reidentify` in the rename sitting.
- **The chat room** follows the identity and becomes `#horsey`.
- **Fork labels** stay: "mattstack fork" and "the mattstack build" name
  the publisher, like the `@mattstack` npm scope.

## Left to the builder

- How the "couldn't rename" notice reads and where it shows (tray menu row
  or a one-time alert); copy follows `rt:ui-copy`.
- Whether to also turn on the Sparkle normalize setting for later updates.
  My call: no, the self-rename already covers every case, and a custom
  Sparkle build is upkeep.
- The exact wording of the horsey docs pages, kept to the docs rules.
- How to split each release into PRs.
- How long the dual `.mattstack` / `.horsey` URL suffix and dual URL scheme
  stay. My call: keep them; they're cheap and old links live in chat
  history and tickets.
- Settled by the builder from the code, noted so the plan covers them:
  agent re-registration (the launch agent plists use a relative
  `BundleProgram`), the stored `mattstack.appPath` setting, re-linking
  `~/.local/bin`, and the repo identity change after the GitHub rename
  (the daemon's rename detection and `rt repos reidentify`).
