# One brand file: the app's name and assets in one place

Date: 2026-12-06. Status: draft for Matt's approval. A builder read it first; the calls that
read settled it are marked "my call". The horsey rebrand is paused; this
lands on its own.

## Intent

Matt planned to rename the app from mattstack to horsey, and is not sure
horsey is the final name. He wants one brand, but a future change of mind must be
straightforward. Today a rename is a sweep: plan 3 of the horsey rename
(PR #1332) rewrites literal names in about 276 source files, plus docs.

This work puts the app's name and brand assets in one place that the app,
CLI, served apps, build and docs all read. A future rename is then an edit to
that one file plus one command, not another sweep.

The horsey rebrand is paused (Matt, 2026-12-06) while the name and the
visuals get more thought. This foundation lands first, independent of that
decision: the brand file says "mattstack", and every existing name in code is
converted to read it (Matt's pick over landing the file alone). Whatever name
comes next, horsey or another, then needs no sweep: it is brand edits plus
one command, plus, the first time only, plan 2's machinery that renames an
installed bundle (below, "Old names").
Release A (the behind-the-scenes release for the flock Stable app) is
unaffected. Plans 2 to 4 of the horsey release stay parked on their branches
until a name is chosen.

## Goals

- One brand file holds every name and asset path that can change on a rename.
- Code never spells the product name: it reads it from the brand.
- Docs read the brand where they have a build step, and are rewritten by one
  command where they do not.
- Installed Macs follow a rename through plan 2's machinery (the
  self-renamer, the legacy bundle handling), which lands with the first
  rename and reads its names from the brand, so every later rename needs no
  new code.
- CI fails when a hard-coded name creeps back in.

## Non-goals

- White labeling. There is one brand at a time, chosen by the brand file, not
  per build or per team.
- Renaming identities (below). Those stay fixed across every rename.
- Deciding any rename. The repo rename to `m4ttstack/horsey` is already
  decided (rename spec, "Repo"; plan 4); this work only makes it, and every
  later one, read from the brand.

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
  folder, the executable name (`APP_NAME` in `build.sh`), the keychain and
  defaults domains, and the tray's `/health` reply. The guard allowlists them
  by name.
- **Publisher and identifier names stay too**, as the rename spec's non-goals
  keep them: the `@mattstack/*` npm scope, the `mattstack` marketplace and
  `mattstack-marketplace` repo, the `m4ttstack` org, `MATTSTACK_*` env vars,
  manifest and code identifiers (`mattstack.deck.json`, `MattstackCore`,
  `mattstack-checks`, `mattstackHome()`), the `mattstack.dev`,
  `docs.mattstack.dev`, `switchboard.mattstack.dev` and `deck.mattstack.dev`
  domains, the "mattstack fork" labels, the mattstack plugin's name (the
  `mattstack:` skill and MCP tool prefix) and the `.mattstack` local URL
  suffix. None of these reads the brand. Renaming the plugin or the URL suffix
  is its own project (the rename spec's release 2 and its portless bump), not
  a brand edit.
- The raw debug executable, `--window-preview` and the core checks run with no
  Info.plist, so Swift cannot get the name from the bundle at runtime.
- Plain markdown (READMEs, `docs/`, `AGENTS.md`, `.claude/rules/`) is read
  raw, with no build step.
- A rename cannot ship in one release when installed builds must accept the
  new name first (a URL scheme, a bundle name, a repo). Release 1 needed
  release A for this. The brand supports that step (`nextNames`, below)
  rather than pretending it away.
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

Shape, as it reads once the horsey release ships:

```json
{
  "name": "horsey",
  "displayName": "horsey",
  "repo": { "owner": "m4ttstack", "name": "horsey" },
  "assets": "brand/horsey",
  "previousNames": ["mattstack"],
  "previousRepos": ["mattstack"],
  "nextNames": []
}
```

**What it says when this phase lands** (my call): today's names, so main keeps
building `mattstack.app`: `"name": "mattstack"`, `"repo"` `mattstack`, empty
`previousNames` and `previousRepos`, `assets` `brand/horsey` (the horsey art is
already on main), and `"nextNames": ["horsey"]`, which plan 1's either-name
code already accepts. Plan 2's flip to horsey is then the first real run of
the rebrand command, and the release freeze stays tied to plan 2's merge as
the overview has it.

- `name` is the lowercase product name used in copy, bundle file names
  (`<name>.app`), release asset names (`<name>-<ver>.zip`) and URL schemes.
  The dev flavor's name is always `<name>-dev`: an accessor derives it, it is
  never stored.
- `displayName` is what macOS shows (menu bar app name, About, Dock label).
  It differs from `name` only in case, and the rebrand command sets both.
- `repo` is the source repo. It drives every repo constant: `SUFeedURL`,
  `RT_REPO`, `RELEASE_REPO`, `GH_REPO`, `DEV_RELEASE_REPO`, the clone URLs
  and copy that names the repo. It is separate from `name` because the two
  need not change together.
- `assets` is the folder holding the icon art, logo, tokens and animations
  (`tokens.json`, `animations/`, `exports/`).
- `previousNames` and `previousRepos` list every earlier product and repo
  name, oldest first. Each code path that accepts an old name reads them
  (below).
- `nextNames` lists names a coming rename will use. Builds accept them
  before the rename ships (URL schemes, bundle lookups, remote checks), which
  is the release A step done by a brand edit.

A JSON schema sits beside it, and a test validates the file against it.

### Who reads it

- **TypeScript** (`lib/`, `commands/`, the daemon, `packages/*`, `apps/*`):
  one module, `packages/brand` (or `lib/brand.ts` re-exported to the apps;
  builder's call), imports `brand.json` and exports typed accessors:
  `brand.name`, `brand.devName` (`<name>-dev`), `brand.bundleName(flavor)`,
  `brand.assetName(version)`, `brand.allNames` and `brand.allDevNames`. Copy
  is built from them: `` `Open ${brand.displayName}` ``.

  `allNames` is every name an installed Mac may carry, in lookup order: the
  next names, then the current name, then the previous names newest first.
  New comes first because plan 1's lookups return the first name they find
  (`lib/rt-paths.ts`, `StagedDevApp.swift`). `allDevNames` is the same list
  with `-dev` added. Both are the only definition: Swift, shell and the guard
  use the same order.
- **`build.sh` and other shell scripts**: read fields through a small helper,
  `bun scripts/brand.ts get <field>` (it prints lists one per line, which
  `plutil` does awkwardly). Today `APP_NAME` in `build.sh` is both the
  executable name and the bundle file name (`APP_BUNDLE="$SCRIPT_DIR/$APP_NAME.app"`,
  and the install path). This work splits them: a new `BUNDLE_NAME` comes from
  the brand (`name`, or `devName` for the dev flavor) and names the bundle and
  its install path, `DISPLAY_NAME` comes from `displayName`, and `APP_NAME`
  stays the literal executable name (an identity). The URL schemes in
  `Info.plist` are written from `allNames`.
- **Workflows and YAML** (`.github/workflows/release.yml`, `checks.yml`,
  `rt-tray/project.yml`): workflows read the brand through the same helper
  into job env at the start of each job (`rt-tray/mattstack.app` paths become
  `rt-tray/${BUNDLE_NAME}.app`). `project.yml` carries the product name, the
  URL schemes and a `SUFeedURL`; `gen-brand.ts` rewrites those fields in it, or
  it is generated from a template (builder's call), with the same staleness
  test as `Brand.swift`.
- **Swift**: `scripts/gen-brand.ts` writes `rt-tray/Sources-core/Brand.swift`
  (an `enum Brand` with the same fields, `devName`, `allNames` and
  `allDevNames`). A staleness test
  fails when it differs from what the generator would write, the same
  pattern as `gen-splash-horse.ts`.
- **Brand assets**: `gen-brand-assets.ts`, `gen-splash-horse.ts` and anything
  else reading `brand/horsey/` take the folder from `brand.assets`.
- **Caches**: every app and package that imports `brand.json` lists it in its
  turbo inputs, so a cached build cannot survive a rename.
- **Not readers**: `packages/glance` publishes to npm with its source and
  cannot depend on a private workspace package. Its mentions are all
  publisher or identity names, so it reads nothing from the brand.
- **The docs site** (`sites/docs`): `docusaurus.config.ts` imports the JSON
  for its title, and MDX pages use a small component or remark plugin for the
  name in prose.
- **Compiled skills**: the name is a skill prop, filled at compile time.

### Old names

Plan 1 (on main) and plan 2 hard-code both names where the app must accept
either: the rt path lookup, the dev app install, the rt link owner, the
`horsey://` scheme in `Info.plist`, `isMattstackRemote`, and in plan 2
the self-renamer (`SelfRenamer.swift`), `prodLinkSuffixes`, the URL scheme set
in `AppURLScheme.swift`, release asset globs (`horsey-*.zip` or
`mattstack-*.zip` in `e2e-cleanroom.sh`), `LEGACY_BUNDLE_NAME`, and the
update-path checks. Plan 1's code is on main and is converted here: each of
its lists reads `allNames` or `allDevNames`. Plan 2's pieces do not exist on
main; this work does not build them. When plan 2 lands with the first rename,
its code reads the same accessors.

A rename is then two brand edits:

1. Add the new name to `nextNames` and ship. Installed Macs learn the name.
2. Run the rebrand: the new name becomes `name`, the old one moves to
   `previousNames`. Once plan 2's machinery exists, an installed `horsey.app`
   (or `mattstack.app`) renames itself on update with no new code.

### Plain markdown and the rebrand command

Plain markdown keeps the current name as literal text. `bun scripts/rebrand.ts`
does a whole rename:

1. Takes the new name as an argument and edits `brand.json`: the current name
   moves to `previousNames`, the new one leaves `nextNames` and becomes
   `displayName` as given and `name` lowercased (`rebrand Horsey` sets
   `displayName` "Horsey", `name` "horsey"). A repo rename (`--repo <name>`) does the same for
   `repo` and `previousRepos`. No other field holds a name.
2. Runs `gen-brand.ts` (Swift) and the brand asset generators.
3. Rewrites the previous name to the new one in plain markdown, by the
   matching rule below, skipping lines on the guard's allowlist (history,
   rulings logs).
4. Prints what it changed and what it skipped, for review.

Moving the asset folder (`brand/horsey/` to `brand/<new>/`) and drawing new art
stay manual.

### The matching rule

Today the product name is the same string as many identities, so the guard
and the rebrand match it the same way, by token, never by line or substring:

- A hit is the name with no letter, digit or `_` on either side,
  case-insensitive. A `-` does not end a hit, so `mattstack-dev.app` and
  `mattstack-1.2.0.zip` are hits; compounds that are identities
  (`mattstack-checks`, `mattstack-marketplace`, `mattstack-bg` and the like)
  sit in the excluded list instead.
- A hit inside an excluded pattern is not a hit. The patterns are the
  identities and publisher names in Constraints: `~/.mattstack`,
  `.mattstack` hosts, `mattstack:` skill and tool refs, `@mattstack/`,
  `mattstack.dev` and its subdomains, `MATTSTACK_`, `com.mattstack.`,
  `mattstack.deck.json`, `mattstack-marketplace`, `mattstack-checks`,
  `mcp__plugin_mattstack_`, "mattstack fork", and `m4ttstack`. Two whole
  categories are excluded too: asset file names, which keep their names
  across a rename (`horsey-menubar.png`, `horsey-startup.svg`, `horsey.css`,
  `horsey-logo.svg`, and the `brand/horsey/` folder where code does not read
  it from `brand.assets`), and storage keys such as the `mattstack-deps`
  cache key in `release.yml` and the `mattstack-age-key` keychain service. They live in one list beside the guard, and the rebrand reads
  that list.
- A line that mixes an identity and the product name is rewritten in its
  product-name hits only, so it never goes stale.

### The guard

Two guards exist today. Plan 1's `scripts/__tests__/no-single-app-name.test.ts`
is on main; its allowlist pins the literal bundle lists this work replaces.
Plan 3's (`scripts/horsey-copy-candidates.ts`, the `no-mattstack-copy` test
and `scripts/horsey-copy-allowlist/`) lives only on PR #1332's branch and
matches the literal "mattstack". This work ports plan 3's from that branch,
folds plan 1's into it and deletes plan 1's, leaving one name guard:

- In code (TS, JS, Swift, shell, YAML, JSON, HTML, CSS; generated hook
  bundles under `plugins/*/hooks/` skipped, their `mods/*/src` sources
  scanned): fails on any name in `allNames`, by the matching rule, outside the
  brand files, except allowlisted lines. Dev names need no separate list:
  `<name>-dev` is a hit for `<name>`.
- In docs: fails on any previous name outside the allowlist, so a doc can't
  keep a name the rebrand missed. The current name is allowed in docs.
- The allowlist keeps its form (path, line text, a reason). Identities and
  history get entries; a stale entry fails the guard, as today.

### Converting the existing code

Today the code spells "mattstack" (and, since plan 1, "horsey") in a few
hundred files. This work converts every one that names the product or the
repo into a brand read, in the tray, `lib/`, `commands/`, the daemon,
`packages/*`, `apps/*`, `plugins/*`, `mods/*/src`, the scripts, the workflows
and YAML, the docs site and `sites/home`. Identities and publisher names,
the plugin name among them (`mattstack:`, `mcp__plugin_mattstack_*`), stay
literal: the matching rule excludes them. Generated hook bundles
(`plugins/*/hooks/*.js`, built from `mods/*/src`) change by rebuilding, never
by hand.

Plan 3's text sweep (PR #1332) already found and classified every site:
product name, repo name, identity, history. Its candidate list and allowlists
are the inventory for this conversion; the difference is that each product
site becomes a brand read instead of the literal "horsey". On plan 3's branch,
`bun scripts/horsey-copy-candidates.ts --area <tray|setup|cli|apps|packages|plugins|docs>`
prints every line naming mattstack that is not allowlisted, the allowlists
(`scripts/horsey-copy-allowlist/*.txt`) group the kept lines under reasons
(plugin name, repo name, file names, keys, hosts, fork labels), and main's
copy of a swept line is `git show c339d42:<path>`.

User-visible copy that says mattstack today stays exactly as it reads, so for
it the conversion changes no behavior. The one visible change is the horsey
copy below, which goes back to mattstack.

**Copy that already says horsey on main.** The site redesign (#1324) put
"horsey" in the docs site (`sites/docs/docusaurus.config.ts` title and about
33 pages), the home site (`sites/home`: `index.html`, `join/`, `holding/`,
`horsey.css`), and the tray's menu bar icon label
(`rt-tray/Sources/AppDelegate.swift`, `accessibilityDescription`). Neither site
is deployed until the next release. These read the brand too (Matt,
2026-12-06), so they say "mattstack" until a name is picked: the docs site
through the brand import and its MDX component, `sites/home` through its build
step (`sites/home/build.sh`) or, where a page has none, as plain text the
rebrand rewrites. The horse artwork stays; only the name text changes. File
names such as `horsey.css` and asset paths under `brand/horsey/` keep their
names, as asset paths do.

### The guard at landing

The conversion runs in steps, so the guard lands with a baseline (my call): a
committed list of the remaining hits per file. It fails on any hit not in the
baseline, so nothing new creeps in, and on any baseline entry that no longer
matches, so the baseline only shrinks. The conversion steps shrink it to
empty within this work; then the baseline file is deleted and the guard runs
plain.

### Order of work

1. The foundation: the brand file and schema test, the TS module,
   `Brand.swift` and its generator, the asset generators reading
   `brand.assets`, `build.sh` reading the brand (`BUNDLE_NAME`,
   `DISPLAY_NAME` and the URL schemes), `scripts/brand.ts get`, the workflow
   and `project.yml` readers, the rebrand command, and the guard with its
   baseline.
2. Plan 1's either-name code (on main) converted to `allNames` reads.
3. The conversion, area by area (tray, CLI and daemon, packages and apps,
   plugins and mods, scripts and workflows, the docs site and `sites/home`),
   each shrinking the baseline, until it is empty and removed.

Later, when Matt picks a name: plans 2 to 4 are reworked onto the brand
(their literals become brand reads, plan 2's flip is `rebrand <name>`, plan
4's is a `repo` edit), or replaced outright by a rebrand run where the brand
already covers what they did.

Release A (the behind-the-scenes release from the branch before #1324) is
unaffected.

## Left to the builder

- Whether the TS module is a workspace package or a `lib/` module re-exported
  to the apps, given how `apps/*` already import shared code.
- How MDX pages render the name (component or remark plugin).
- The exact accessor names, as long as copy never assembles a name by hand.
- How the guard tokenizes code to tell a name in copy from part of an
  identifier (`MattstackCore`, `mattstack-checks` target names stay).
