# One brand file: the app's name and assets in one place

Date: 2026-12-06. Status: draft for Matt's approval.

## Intent

Matt is renaming the app from mattstack to horsey, and is not sure horsey is
the final name. He wants one brand, but a future change of mind must be
straightforward. Today a rename is a sweep: plan 3 of the horsey rename
(PR #1332) rewrites literal names in about 276 source files, plus docs.

This work puts the app's name and brand assets in one place that the app,
CLI, served apps, build and docs all read. A future rename is then an edit to
that one file plus one command, not another sweep.

It is the first phase of the horsey release: it lands before the horsey
release, and plans 2 (app rename) and 3 (text sweep) are reworked on top of it
so they read the brand instead of hard-coding "horsey".

## Goals

- One brand file holds every name and asset path that can change on a rename.
- Code never spells the product name: it reads it from the brand.
- Docs read the brand where they have a build step, and are rewritten by one
  command where they do not.
- Installed Macs follow a future rename with no new code: the machinery plan 2
  builds for mattstack to horsey reads its names from the brand.
- CI fails when a hard-coded name creeps back in.

## Non-goals

- White labeling. There is one brand at a time, chosen by the brand file, not
  per build or per team.
- Renaming identities (below). Those stay fixed across every rename.
- Renaming the repo, packages or domains. Those are open questions in the
  horsey rename spec; the brand file carries the repo name separately so that
  decision stays independent.

## Anti-goals

- A second copy of any brand name, anywhere, that a rename must remember to
  edit. A fallback default in Swift or a hand-kept list in a script counts.
- Placeholders in plain markdown that agents and GitHub read raw.
- A rename that strands installed Macs or breaks links already out in the
  world.

## Constraints

- **Identities never change on a rename.** Changing them breaks installed
  Macs, so they stay literal and outside the brand: the bundle ids
  (`com.mattstack.app`, `com.mattstack.app.dev`), launchd labels
  (`com.mattstack.daemon`, `com.mattstack.deck`), the `~/.mattstack` state
  folder, the Sparkle feed and the repo URL `m4ttstack/mattstack` it is read
  from, the executable name (`APP_NAME` in `build.sh`), the keychain and
  defaults domains, and the tray's `/health` reply. The guard allowlists them
  by name.
- The raw debug executable, `--window-preview` and the core checks run with no
  Info.plist, so Swift cannot get the name from the bundle at runtime.
- Plain markdown (READMEs, `docs/`, `AGENTS.md`, `.claude/rules/`) is read
  raw, with no build step.
- `bun build --compile` bundles a JSON import into the `rt` binary; Vite does
  the same for the served apps.

## Approaches

| | How Swift gets the name | Trade-off |
|---|---|---|
| A. Read at runtime | `build.sh` stamps Info.plist; Swift reads it | Nothing generated, but previews and checks have no Info.plist and need a fallback copy of the name (an anti-goal), and a key typo fails silently |
| B. Generate everything | A generator writes `Brand.swift`, `brand.ts` and a shell snippet | Works everywhere, but generates TS and shell that can read the JSON directly |
| C. TS constant only | Swift and `build.sh` keep copies, a test asserts they match | Cheapest now; a rename edits three places |

**Picked: a mix of A and B** (Matt, 2026-12-06): read the JSON directly
everywhere that can (TypeScript, `build.sh`, the docs site, compiled skills),
and generate only `Brand.swift`, the one place runtime reading breaks down.

For plain markdown, two options were weighed: templates rendered into `.md`
(agents keep editing the output by mistake) and literal names rewritten by a
rebrand script. **Picked: literal names plus the rebrand script.**

## The design

### The brand file

`brand/brand.json`:

```json
{
  "name": "horsey",
  "devName": "horsey-dev",
  "displayName": "horsey",
  "repo": { "owner": "m4ttstack", "name": "mattstack" },
  "assets": "brand/horsey",
  "previousNames": ["mattstack"]
}
```

- `name` is the lowercase product name used in copy, bundle file names
  (`<name>.app`), release asset names (`<name>-<ver>.zip`) and URL schemes.
- `devName` is the dev flavor's bundle and display name.
- `displayName` is what macOS shows (menu bar app name, About, Dock label).
- `repo` is the source repo. It is separate because the repo may keep its name
  through a product rename.
- `assets` is the folder holding the icon art, logo, tokens and animations
  (`tokens.json`, `animations/`, `exports/`).
- `previousNames` lists every earlier product name, oldest first. Each code
  path that accepts an old name reads it from here (below).

A JSON schema sits beside it, and a test validates the file against it.

### Who reads it

- **TypeScript** (`lib/`, `commands/`, the daemon, `packages/*`, `apps/*`):
  one module, `packages/brand` (or `lib/brand.ts` re-exported to the apps;
  builder's call), imports `brand.json` and exports typed accessors:
  `brand.name`, `brand.devName`, `brand.bundleName(flavor)`,
  `brand.assetName(version)`, `brand.allNames` (current plus previous). Copy
  is built from them: `` `Open ${brand.displayName}` ``.
- **`build.sh` and other shell scripts**: read fields with
  `plutil -extract name raw brand/brand.json`. `BUNDLE_NAME`,
  `LEGACY_BUNDLE_NAME` and `DISPLAY_NAME` come from it.
- **Swift**: `scripts/gen-brand.ts` writes `rt-tray/Sources-core/Brand.swift`
  (an `enum Brand` with the same fields and `allNames`). A staleness test
  fails when it differs from what the generator would write, the same
  pattern as `gen-splash-horse.ts`.
- **Brand assets**: `gen-brand-assets.ts`, `gen-splash-horse.ts` and anything
  else reading `brand/horsey/` take the folder from `brand.assets`.
- **The docs site** (`sites/docs`): `docusaurus.config.ts` imports the JSON
  for its title, and MDX pages use a small component or remark plugin for the
  name in prose.
- **Compiled skills**: the name is a skill prop, filled at compile time.

### Old names

Plan 2 hard-codes "mattstack" where the app must still accept its old name:
the self-renamer (`SelfRenamer.swift`), `prodLinkSuffixes`, the URL scheme set
in `AppURLScheme.swift`, release asset globs (`horsey-*.zip` or
`mattstack-*.zip` in `e2e-cleanroom.sh`), `LEGACY_BUNDLE_NAME`, and the
update-path checks. Each of these reads `allNames` or `previousNames` instead.
A future rename then adds `horsey` to `previousNames` and every old-name path
picks it up: an installed `horsey.app` (or `mattstack.app`) renames itself to
the new name on update.

### Plain markdown and the rebrand command

Plain markdown keeps the current name as literal text. `bun scripts/rebrand.ts`
does a whole rename:

1. Reads `brand.json` (already edited to the new name, with the old one
   appended to `previousNames`).
2. Runs `gen-brand.ts` (Swift) and the brand asset generators.
3. Rewrites the previous name to the new one in plain markdown, skipping
   lines on the guard's allowlist (identities, history, rulings logs).
4. Prints what it changed and what it skipped, for review.

Moving the asset folder (`brand/horsey/` to `brand/<new>/`) and drawing new art
stay manual.

### The guard

Plan 3's guard (`scripts/horsey-copy-candidates.ts`, the
`no-mattstack-copy` test and `scripts/horsey-copy-allowlist/`) matches the
literal "mattstack". It becomes one name guard:

- In code: fails on any current or previous product name (from `allNames`)
  outside the brand files, except allowlisted lines.
- In docs: fails on any previous name outside the allowlist, so a doc can't
  keep a name the rebrand missed. The current name is allowed in docs.
- The allowlist keeps its form (path, line text, a reason). Identities and
  history get entries; a stale entry fails the guard, as today.

### Order of work

1. This phase lands on main: the brand file, its schema test, the TS module,
   `Brand.swift` with its generator, the asset generators reading
   `brand.assets`, `build.sh` reading the brand, the rebrand script and the
   guard.
2. Plan 2 (branch `horsey-r1-app-rename`) rebases onto it and replaces its
   literals with brand reads, old-name paths included.
3. Plan 3 (PR #1332) is reworked: copy reads the brand, and its guard folds
   into the name guard.
4. The horsey release ships as planned, after Matt has seen the whole app.

Release A (the behind-the-scenes release from the branch before #1324) is
unaffected.

## Left to the builder

- Whether the TS module is a workspace package or a `lib/` module re-exported
  to the apps, given how `apps/*` already import shared code.
- How MDX pages render the name (component or remark plugin).
- The exact accessor names, as long as copy never assembles a name by hand.
- How the guard tokenizes code to tell a name in copy from part of an
  identifier (`MattstackCore`, `mattstack-checks` target names stay).
