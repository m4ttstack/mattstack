# Rename the product to horsey

## Intent

The product is called mattstack today, which puts Matt's name on everything
a user sees. It becomes **horsey**, a play on the "jockey riding a very fast
AI horse" line: Claude is the horse, the person steering it is the jockey.
The name joins the herding family the tools already use (herdr, shepherdr,
flock, paddock, pr-usher).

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
- Teammates on the claimview team (and any other installed team) move over
  through normal updates, without hand steps.

## Non-goals

- Renaming the publisher: `@mattstack/*` npm packages, the `m4ttstack`
  GitHub org, the `mattstack` plugin marketplace name.
- Moving the data folder. It stays `~/.mattstack`; `MATTSTACK_*` env vars
  stay with it.
- Changing bundle ids or launchd labels (`com.mattstack.*`).
- Renaming tools that are not named after Matt: `rt`, `deck`, `board`,
  `gitq`, `chat`, `console`, `boxscore`, flock, herdr.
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
- The claimview pack lives in a repo the employer can see. Rewriting its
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

### Self-rename on first launch

The pattern is Syrtis's (`Nanako0129/syrtis#395`), adapted:

- Runs in the tray before `NSApplication` starts.
- Fires only when the running bundle's filename is exactly `mattstack.app`
  (prod) or `mattstack-dev.app` (dev), the launch is a user session, the
  path is not translocated, no `horsey.app` / `horsey-dev.app` sits beside
  it, and the folder is writable.
- Moves the bundle within its own folder (wherever that is, not only
  `/Applications`), relaunches the new path with `open -n`, exits.
- A failed move continues in place. A failed relaunch moves the bundle back
  and continues.
- The relaunched app repairs a pinned Dock tile, then re-registers the
  daemon and deck agents (the existing agent refresh, triggered by the path
  change if the plist hash alone wouldn't), and runs `rt setup update`.
- When it can't rename (folder not writable, name taken), the app runs as
  it is and tells the user once, in plain words, with the fix (see
  "Left to the builder").

### Code that finds the app by path

Every non-test, non-doc place that names `/Applications/mattstack.app` (or
the dev bundle) resolves the bundle through one helper instead:
`lib/rt-paths.ts`, `commands/post-install.ts`, `commands/dev.ts`,
`lib/release/app-swap.ts`, `scripts/build-dev-app.ts`,
`rt-tray/check-bundle.sh`, `scripts/ci/mac-runner/install.sh`, and the
`rt-build-dev-app` / `rt-release` skills. The VM harness (`rt-tray/vm`) and
tests move to the new name. During the transition the helper accepts
either filename, so a not-yet-renamed install still works.

### User-facing text

- App: menu bar title, about box, windows, setup screens, notifications,
  test-drive banner.
- CLI: rt's printed text, setup checklist wording, `--help` descriptions.
- Docs site and READMEs: horsey throughout; mattstack named only as the
  publisher.
- Skill and rule prose that names the product: horsey. (The skill
  *prefix* waits for release 2.)
- A rule for the sweep: a string changes when a user reads it; an
  identifier, path, key, label or manifest name stays.

### Local URLs and URL scheme

- `https://<app>.horsey` becomes the local URL form; `<app>.mattstack`
  keeps working (both suffixes accepted by the proxy and `OpenLink`).
- `horsey://open/...` is registered alongside `mattstack://open/...`.
  Everything rt prints or opens uses the horsey forms.

### Docs and domains

- `horsey.dev` serves the home page (`sites/home`); `docs.horsey.dev`
  serves the docs (`sites/docs`, Worker `mattstack-docs` gains the route).
- `mattstack.dev`, `docs.mattstack.dev` and `install.mattstack.dev` 301 to
  the matching horsey.dev paths. `install.horsey.dev` is the install link
  everything prints.
- `switchboard.mattstack.dev` and `deck.mattstack.dev` stay: installed
  clients call them and users don't see them.

### Repo

- GitHub repo `m4ttstack/mattstack` renamed to `m4ttstack/horsey`.
  References in the repo (567 of them) follow; the AGENTS.md "never
  recreate" rule names both old names.
- Other `m4ttstack/*` repos (marketplace, herdr, flock, gitq, fast-browser)
  keep their names.

## Release 2: the skill prefix

- `plugins/mattstack` becomes `plugins/horsey`; `plugin.json` name
  `horsey`. In the marketplace (still named `mattstack`) the plugin id
  becomes `horsey@mattstack`.
- Every `mattstack:<skill>` reference becomes `horsey:<skill>` (about 400
  files: skills, compiled verbs, rules, team pack sources, docs, tests).
  `ENGINE_PACK_REF`, `BASE_PLUGINS` and the plugins setup step move to
  `horsey@mattstack`.
- Setup swaps the plugin on every machine: installs `horsey@mattstack`,
  confirms it loaded, then uninstalls `mattstack@mattstack`, in that order,
  so no session is left with neither.
- Team packs: the claimview pack (and every other installed pack) is
  recompiled against the horsey engine and released with `horsey:`
  references. The pack's `minEngine` rises to the release-2 engine, the
  one real need for it.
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
