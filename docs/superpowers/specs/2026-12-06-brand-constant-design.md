# One brand file: the app's name and assets in one place

Date: 2026-12-06. Status: draft for Matt's approval. A builder read it first; the calls that
read settled it are marked "my call".

## Intent

Matt is renaming the app from mattstack to horsey, and is not sure horsey is
the final name. He wants one brand, but a future change of mind must be
straightforward. Today a rename is a sweep: plan 3 of the horsey rename
(PR #1332) rewrites literal names in about 276 source files, plus docs.

This work puts the app's name and brand assets in one place that the app,
CLI, served apps, build and docs all read. A future rename is then an edit to
that one file plus one command, not another sweep.

It is the first phase of the horsey release: it lands before the horsey
release, and the release's four plans read the brand instead of hard-coding
names: plan 1 (either name, already on main) is converted in this phase, and
plans 2 (app rename), 3 (text sweep) and 4 (repo rename) are reworked on top
of it.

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
  "devName": "horsey-dev",
  "displayName": "horsey",
  "repo": { "owner": "m4ttstack", "name": "horsey" },
  "pluginName": "mattstack",
  "localDomain": "mattstack",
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
- `devName` is the dev flavor's bundle and display name.
- `displayName` is what macOS shows (menu bar app name, About, Dock label).
- `repo` is the source repo. It drives every repo constant: `SUFeedURL`,
  `RT_REPO`, `RELEASE_REPO`, `GH_REPO`, `DEV_RELEASE_REPO`, the clone URLs
  and copy that names the repo. It is separate from `name` because the two
  need not change together.
- `pluginName` and `localDomain` are the mattstack plugin's name (the
  `mattstack:` skill and MCP tool prefix) and the `.mattstack` local URL
  suffix. The rename spec renames both in release 2; they sit in the brand now
  so release 2 is a brand edit too (my call).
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

Plan 1 (on main) and plan 2 hard-code both names where the app must accept
either: the rt path lookup, the dev app install, the rt link owner, the
`horsey://` scheme in `Info.plist`, `isMattstackRemote`, and in plan 2
the self-renamer (`SelfRenamer.swift`), `prodLinkSuffixes`, the URL scheme set
in `AppURLScheme.swift`, release asset globs (`horsey-*.zip` or
`mattstack-*.zip` in `e2e-cleanroom.sh`), `LEGACY_BUNDLE_NAME`, and the
the update-path checks. Each reads `allNames` (current, previous and next)
instead; `Info.plist`'s URL schemes are written from it by `build.sh`.

A future rename is two brand edits:

1. Add the new name to `nextNames` and ship. Installed Macs learn the name.
2. Run the rebrand: the new name becomes `name`, the old one moves to
   `previousNames`. An installed `horsey.app` (or `mattstack.app`) renames
   itself on update with no new code.

### Plain markdown and the rebrand command

Plain markdown keeps the current name as literal text. `bun scripts/rebrand.ts`
does a whole rename:

1. Takes the new name as an argument and edits `brand.json`: the current name
   moves to `previousNames`, the new one becomes `name` and leaves
   `nextNames`. A repo rename does the same for `repo` and `previousRepos`.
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

### The guard at landing

Main still holds the literal "mattstack" in the files plan 3 sweeps, so the
guard lands with a baseline (my call): a committed list of today's hits per
file. It fails on any hit not in the baseline, so nothing new creeps in, and
on any baseline entry that no longer matches, so the baseline only shrinks.
Plans 2 to 4 shrink it as they convert code; when it is empty it is deleted
and the guard runs plain.

### Order of work

1. This phase lands on main: the brand file and schema test, the TS module,
   `Brand.swift` and its generator, the asset generators reading
   `brand.assets`, `build.sh` reading the brand (`DISPLAY_NAME` and the URL
   schemes on main today), plan 1's code converted to brand reads, the
   rebrand command, and the guard with its baseline.
2. Plan 2 (branch `horsey-r1-app-rename`, Matt's session owns it) rebases
   onto it: its literals become brand reads, and its flip to horsey is
   `rebrand horsey`.
3. Plan 3 (PR #1332, chana) is reworked: copy reads the brand, its guard folds
   into the name guard, and its allowlists become baseline or allowlist
   entries.
4. Plan 4 (repo rename) is reworked: repo constants read `brand.repo`, and its
   flip is a `repo` edit through the rebrand command.
5. The horsey release ships as planned, after Matt has seen the whole app.

Release A (the behind-the-scenes release from the branch before #1324) is
unaffected.

## Left to the builder

- Whether the TS module is a workspace package or a `lib/` module re-exported
  to the apps, given how `apps/*` already import shared code.
- How MDX pages render the name (component or remark plugin).
- The exact accessor names, as long as copy never assembles a name by hand.
- How the guard tokenizes code to tell a name in copy from part of an
  identifier (`MattstackCore`, `mattstack-checks` target names stay).
