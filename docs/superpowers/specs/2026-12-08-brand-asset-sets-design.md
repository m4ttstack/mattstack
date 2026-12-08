# Brand asset sets: v2.39.0's look back, on a foundation a rebrand drops into

Status: design, awaiting Matt's review (2026-12-08). Builds on the brand file
work (PR #1334, `docs/superpowers/specs/2026-12-06-brand-constant-design.md`).

## Intent

Matt paused the horsey rebrand. Three merged PRs gave main the horsey look,
and no release has shipped it:

- #1324: the brand assets and the site redesign
- #1329: the app icon tile
- #1331: the horse splash and the Dock icon

The next release must look exactly like v2.39.0 and name mattstack in every
reference. v2.39.1 (2026-12-08) carries only #1333, a fast-browser pin, so its
look is v2.39.0's; the next main release's notes compare from v2.39.1. PR #1334 already makes every name read
`brand/brand.json`; this work does the same for the art and colors.

Matt hasn't picked the rebrand yet. When he does, he expects a full designed
kit: every file finished (icons, dev icon, menu bar mark, logos, og card,
color tokens). Applying it should be "drop the kit into a folder, point the
brand at it, run one command". It should not be a hunt through the tray, both
sites and the build scripts, as #1324 was.

The horsey work stays in the repo as reference only (Matt, 2026-12-08: "keep
the reference files around for later if we want them"). It is not a live,
switchable set.

## Goals

- **v2.39.0's look, byte for byte:** the app icon (prod and dev flavors), the
  menu bar mark, the splash, the docs site's logo and colors, and the home
  site's pages, all as v2.39.0 shipped them. The names stay brand-filled,
  as #1334 left them.
- **One folder per look, with fixed slots:** `brand/<set>/` holds one look.
  A small manifest names its files, and generators copy them to where the
  tray, the sites and the build read them. `brand.assets` names the active
  set.
- **Generic consumers:** they read set-neutral file names (`app-icon.png`,
  `logo.svg`, `tokens.css`), so swapping sets never renames a consumer file.
- **One known place for code-drawn marks:** the splash and the menu bar mark
  are drawn in code, and the set's manifest picks which code variant to draw.
- **Horsey as reference:** `brand/horsey/` keeps its art, tokens, animations
  and explorations. The code only horsey used leaves the tree, and git
  history keeps it.

## Non-goals

- **No new art.** Drawing the rebrand's kit is later work.
- **The served apps' UI themes stay as they are.** Board, console, chat,
  boxscore and deck use the Mantine kit (`packages/ui`, `packages/tokyo`).
  Those palettes are product UI, not brand, and a set does not drive them.
  This is my call; Matt can widen it on review.
- **The setup screens' Swift colors stay as they are.** They have not changed
  since v2.39.0; the horsey setup colors only ever existed in
  `docs/apps/design/setup/setup.pen`.
- **Brand-relative tests are a separate project.** About 286 unit tests pin
  literal names. Matt chose to make them read the brand as a follow-up to
  this one (2026-12-08), with its own spec.
- **No rename transition machinery.** That is the bundle-rename work the
  #1334 spec defers to the first rename release.

## Decisions from the review (Matt, 2026-12-08)

- **The paused rename's name list empties: `nextNames` goes from
  `["horsey"]` to `[]`.**
  - `allNames` becomes `["mattstack"]`, so these go back to v2.39.0's state:
    - the generated `Brand.swift`
    - `project.yml`'s URL schemes (no `horsey://`)
    - the either-name app lookups (no `horsey.app` or `horsey-dev.app`)
  - Tests that pin both names follow (check-bundle's scheme list,
    `StagedDevAppChecks`, the dev-mode and rt-paths tests, and the rest).
  - Leftover horsey comments in code go too (`OpenLink.swift`,
    `lib/flavor.ts`).
  - When a real name is picked, it enters `nextNames` one release ahead, as
    `.claude/rules/brand.md` describes.
- **The boxscore card stays on the home page.** It is the one intended
  difference from v2.39.0.
  - It is restyled to match v2.39.0's other app cards.
  - `boxscore` stays in `SITE_APPS` in `scripts/gen-app-icons.ts`.
- **The deck card's capital M stays.** v2.39.0 reads "Mattstack apps run
  alongside yours"; `sites/home/build.sh` gains `@@BRAND_NAME_CAP@@` (the
  display name, first letter upper-cased) so it matches and still follows a
  rename.
- **The `docs.horsey.dev` route goes.** It is removed from
  `sites/docs/wrangler.jsonc`, along with the check in
  `scripts/deploy-docs.sh` that refuses to deploy without it. The next docs
  deploy detaches the domain.

## Calls I made from the builder check

- **The home site's colors:**
  - v2.39.0 has no shared stylesheet. Each page sets its colors in an inline
    `<style>` block, and they disagree:
    - `index.html` uses `--bg: #0e0e14`.
    - `join` and `holding` use `#0e0e11` and a different light `--muted`.
    - The docs `tokens.css` copies `index.html`'s palette with contrast fixes
      (`--ms-dim`, `--ms-accent-text`).
  - So `tokens.json` holds one palette per surface: `home`, `join` (shared
    with `holding`) and `docs`, each in light and dark.
  - The generator writes one set-neutral `sites/home/assets/tokens.css`, with
    each palette scoped to its pages, plus the docs `tokens.css`.
  - The pages link the file in place of their inline variable blocks, and
    their other inline styles stay.
  - The values are unchanged, so the pages render exactly as before. The
    markup differs from v2.39.0 only by that link.
- **`fast-browser.svg` goes back to v2.39.0's pink (`#ff84ad`).** #1324's
  amber was part of the horsey look.
- **Icons:** v2.39.0 committed `rt-tray/AppIcon.icns` and `AppIcon-dev.icns`
  beside the iconset PNGs, and `iconutil` on the tag's iconsets reproduces
  both byte for byte (the installed 2.39.0 bundle matches too). The mattstack
  set ships the tag's iconset PNGs, the generator builds the icns from them,
  and verification checks both the PNGs and the icns bytes.
- **Plugin hook bundles:** the gate-form, human-todos and kit-gallery bundles
  embed a copy of `brand.json`, so switching `assets` and emptying
  `nextNames` rebuilds them.
  - The mods build in `GENERATORS` does that.
  - Each changed plugin gets a version bump.
- **Leftover check:** once horsey leaves `allNames`, the guard no longer
  flags the word. As a final check, a tracked-file search for "horsey"
  outside `brand/horsey/`, `docs/superpowers/` and history must come back
  empty, or every hit must be listed and justified.

## Anti-goals

- **Any visible difference from v2.39.0** in the icon, menu bar, splash or
  sites. A near match counts as a failure. The boxscore card on the home
  page is the one intended exception.
- **A consumer naming a set:** a path such as `horsey.css` or
  `horsey-menubar.png`, or `brand/<set>` written in code instead of read
  from the brand.
- **A second way to fill names:** the art system must not duplicate the
  brand file's job.

## Current state (main at the #1334 merge base)

- `brand/brand.json` has `"assets": "brand/horsey"`.
  `packages/brand/src/node.ts` resolves it with `brandAssetsDir()`.
- `scripts/gen-brand-assets.ts` renders the horsey pixel masters into:
  - `rt-tray/AppIcon.iconset` and `AppIcon.icns`, plus the `-dev` pair
  - `rt-tray/Resources/horsey-menubar.png` and `@2x`
  - the exports under `brand/horsey/exports/`
- `scripts/gen-splash-horse.ts` writes `rt-tray/Sources/Window/SplashHorse.swift`.
- Horsey-named consumers:
  - `rt-tray/build.sh`, which checks for and copies `horsey-menubar*.png`
  - `rt-tray/check-bundle.sh`
  - `AppDelegate.swift`'s `menuBarMark`
  - `SplashView.swift`, plus `SplashTiming.swift` in Sources-core
  - the home pages, through `horsey.css` and `horsey-logo.svg` / `horsey-mark*.svg`
  - the docs config, navbar logo and `tokens.css`
- v2.39.0 (tag `v2.39.0`) had:
  - icons drawn by `rt-tray/make-icon.swift`, which `build.sh` ran when an
    `.icns` was missing
  - an "m" plus a stacked-layers SF Symbol in the menu bar (`AppDelegate`)
  - a three-layer stack dropping into place as the splash (`SplashView.swift`)
  - `sites/docs/static/img/app-icon.png` as the docs logo
  - a hand-written docs `tokens.css`
  - home pages with their own markup, `assets/app-icon.png` and `assets/flock.png`
- `scripts/lib/brand-names.ts` excludes asset file names by
  `basename(brand.assets)`, so `horsey-*.svg` and `horsey.css` are not
  product-name hits today.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (picked)** | A set is a folder with fixed slots. Generators validate it and copy or derive its files into the consumers' set-neutral paths, and the outputs are committed. | Masters and copies are both committed, but nothing that consumes the art changes shape, the dev loop sees art without a build, and a rebrand is drop in, point, run. |
| B | Consumers read straight from `brand/<set>/` at build time, with no committed copies. | The Xcode resources, `build.sh`, both sites' builds and the dev loop all change, and art appears only after a build, which slows look-and-tweak. |
| C | Restore the v2.39.0 files where they lived, with no slots. | Cheapest and fastest, but the next rebrand is another hunt, which is the thing Matt wants gone. |

Matt picked A (2026-12-08).

## Design

### 1. A set's layout

```
brand/<set>/
  set.json                  manifest: name, which code variants, which optional slots
  app-icon/                 AppIcon.iconset contents (icon_16x16.png … icon_512x512@2x.png)
  app-icon-dev/             the dev flavor's iconset
  menubar/                  menubar.png + menubar@2x.png (only when set.json picks the image mark)
  site/                     app-icon.png, favicon.svg, favicon.ico, apple-touch-icon.png, og.png (optional)
  docs/                     logo (png or svg), favicon
  tokens.json               colors (and type, spacing, radius when the set has them) for the sites
  source/                   optional: whatever drew the art (reference, never run by the build)
```

`set.json` is validated by a zod schema in `packages/brand`, with a JSON
schema generated beside it, as `brand.schema.json` is:

```json
{
  "name": "mattstack",
  "splash": "stack",
  "menuBar": "wordmark",
  "docsLogo": "docs/app-icon.png",
  "slots": { "og": false, "favicon": false }
}
```

- `splash` and `menuBar` name code variants that exist in the tray. Today
  each has one value: `stack` and `wordmark`. A kit with a new splash or
  menu bar mark adds a variant in code and names it here.
- `menuBar: "image"` is the variant that reads `menubar/`. It is kept so a
  kit with a template image mark needs no code. The builder decides whether
  to keep it as a tested variant or leave it out until a kit needs it, and
  says which in the plan.
- The optional slots are files v2.39.0 didn't have (an og card, a favicon).
  When a slot is off, its consumers ship as v2.39.0 did, without it.

### 2. The mattstack set

`brand/mattstack/` holds v2.39.0's art, taken from the tag, never re-rendered:

- **Icons:** `app-icon/` and `app-icon-dev/` are the v2.39.0 iconset PNGs
  (`git show v2.39.0:rt-tray/AppIcon.iconset/...`). `source/make-icon.swift`
  is v2.39.0's drawing, kept as the source of record.
- **Sites:** `site/app-icon.png` and `docs/app-icon.png` are v2.39.0's files.
  `flock.png` is a sibling product's art, not brand, so it goes back to
  `sites/home/assets/` directly.
- **Colors:** `tokens.json` holds v2.39.0's palettes per surface: the home
  page's, the join and holding pages', and the docs palette from v2.39.0's
  `sites/docs/src/css/tokens.css`. Whatever the generator writes from it must
  match v2.39.0's values exactly.
- **Manifest:** `set.json` as above.

`brand.json` becomes `"assets": "brand/mattstack"`.

### 3. The generator

`scripts/gen-brand-assets.ts` becomes set-generic. It reads `brand.assets`,
validates `set.json` and checks that every required slot's files exist. It
fails naming the missing file. Then it writes:

- `rt-tray/AppIcon.iconset/`, `AppIcon-dev.iconset/`, and the two `.icns`
  through `iconutil`
- `rt-tray/Resources/menubar*.png`, only for the image variant; otherwise it
  removes any stale copy
- `sites/home/assets/` (`app-icon.png`, favicons, og) and
  `sites/docs/static/img/` (the docs logo and favicon), under set-neutral names
- `sites/docs/src/css/tokens.css` and `sites/home/assets/tokens.css` from
  `tokens.json`'s per-surface palettes (see "Calls I made")
- the code-variant choice, for Swift: `scripts/gen-brand.ts` already
  generates `Brand.swift`, so `Brand` gains `splash` and `menuBar` cases read
  from `set.json`

It stays in `GENERATORS` in `scripts/rebrand.ts`, and a freshness test fails
when a committed output differs from what the generator writes. The pixel
logic that only horsey needs leaves the generator. That covers the masters,
the scales, the dev amber recolor and the tile gradient, which git history
keeps.

### 4. The tray

- **Splash:** v2.39.0's stack splash comes back.
  - It is restored from the tag and keeps the brand-filled names #1334 added.
  - It is selected by `Brand.splash`.
  - `SplashHorse.swift` and `gen-splash-horse.ts` go.
  - `SplashTiming.swift` stays only if the restored splash or `WindowModel`
    needs it; v2.39.0's minimum-on-screen logic decides.
- **Menu bar:** v2.39.0's "m" plus stacked-layers mark comes back, selected
  by `Brand.menuBar`. The horsey `menuBarMark` goes.
- **Build:**
  - `build.sh` checks for and copies set-neutral files only: the two icns,
    plus `menubar*.png` when they exist.
  - `check-bundle.sh` drops its menu bar horse check.
  - Its icon check compares the bundle's icns to the committed one.
- **`make-icon.swift`** does not come back into `rt-tray/`. The committed
  icns is the source the build uses, and the drawing lives in
  `brand/mattstack/source/`.

### 5. The sites

- **Home:**
  - `index.html`, `join/index.html`, `join/app.js` and `holding/index.html`
    go back to v2.39.0's markup.
  - #1334's brand placeholders (`@@BRAND_NAME@@`, `@@BRAND_REPO@@`) are
    reapplied wherever v2.39.0 had a literal name or repo. `build.sh` keeps
    filling them.
  - `horsey.css`, the horsey logos and marks, `stable.png` and `og.png` leave
    `sites/home/assets/`.
  - The headline Matt kept ("All your agents in one place.") lived only in the
    horsey redesign, so v2.39.0's own copy returns with the markup.
  - The pages link the generated `assets/tokens.css` in place of their inline
    color variables.
  - The boxscore card is kept and restyled to v2.39.0's cards.
  - `fast-browser.svg` goes back to v2.39.0's color.
- **Docs:**
  - `docusaurus.config.ts`'s navbar logo, `Navbar/Logo/index.tsx`,
    `custom.css` and the favicon go back to v2.39.0's.
  - #1334's brand reads stay in place (the title, the links, the
    `site-logo` class, if v2.39.0's markup has a logo class).
  - `tokens.css` is generated from the set.
- **Tests (`sites/home/pages.test.js`):**
  - The "built pages name the brand" test stays.
  - The `horsey.css` matches `tokens.json` test is replaced by one that
    checks the generated CSS against the active set's `tokens.json`.

### 6. Horsey as reference

- **`brand/horsey/` stays as it is:** `tokens.json`, `logos/`, `exports/`,
  `animations/`, `explorations/`, `brand-mocks.pen` and `og.html`.
- **A README in the folder** says it is parked reference and not a valid set,
  and names the commits that held the code that used it:
  - #1331: the splash
  - #1324: the menu bar image and the site redesign
- **No consumer and no test** reads `brand/horsey` after this.
- **`og.html`** keeps its relative paths into `sites/home/assets/`. They will
  break once the horsey site assets leave. Copy what it links into
  `brand/horsey/site/`, so the reference still opens.

### 7. The guard and the matching rule

- **The asset-name exclusion goes:** with set-neutral consumer names, the
  `basename(brand.assets)` exclusion in `scripts/lib/brand-names.ts` has
  nothing left to protect. Remove it, so a set-named file in a consumer is a
  hit again.
- **The `brand.assets` path exclusion stays.**
- **No allowlist changes for `brand/**`:** it is already not scanned.
- **The guard stays green** after the change, and in a simulated
  `rebrand Horsey` copy, as the #1334 final review did it.

### 8. A rebrand with a kit

`.claude/rules/brand.md` gains the steps:

1. Put the kit in `brand/<set>/`, in the layout above, with its `set.json`.
   A new splash or menu bar mark is a new code variant first.
2. Set `brand.assets` to `brand/<set>`. With a new name, run
   `bun scripts/rebrand.ts <NewName>`. With art only, run
   `bun scripts/gen-brand-assets.ts`.
3. Run the freshness tests and the guard, and look at the app and both sites
   in both color schemes.

## Verification

- **Byte checks:**
  - The generated iconsets match v2.39.0's PNGs byte for byte.
  - The icns files match v2.39.0's, or carry identical PNGs if `iconutil`
    output differs only in the container.
  - The docs `tokens.css` values match v2.39.0's.
- **Visual checks:** these screenshots go to Matt in one Human Todos image
  item. Fast Browser takes the browser ones.
  - **The home and docs sites**, built from this branch and from v2.39.0,
    side by side in light and dark.
  - **The dev app**, built with `bun scripts/build-dev-app.ts --local`, next
    to an installed v2.39.0, showing the splash, the menu bar mark and the
    Dock icon.
  - The `/Applications` bundles are never rebuilt.
- **Tests:**
  - the generator's freshness test
  - `brand-generated` (for the `Brand` variant cases)
  - the guard
  - `sites/home` tests
  - `check-bundle.sh` on a scratch build
  - the tray's Swift checks for the restored splash, as v2.39.0 had them

## Left to the builder

- Exact slot file names beyond those named here, and whether `docs/` takes
  png or svg (v2.39.0 used png).
- Whether the `image` menu bar variant ships now as tested code, or waits for
  a kit (say which in the plan).
- How `tokens.json` is shaped for the mattstack palette, as long as the
  generated CSS matches v2.39.0.
- Whether `SplashTiming.swift` survives.
- The order of work, as long as each step leaves the guard and the freshness
  tests green.
