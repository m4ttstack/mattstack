---
paths:
  - "brand/**"
  - "packages/brand/**"
  - "scripts/brand.ts"
  - "scripts/rebrand.ts"
  - "scripts/gen-brand*.ts"
  - "scripts/brand-guard/**"
  - "scripts/lib/brand-names.ts"
  - "scripts/__tests__/no-hardcoded-brand-name.test.ts"
---

# Brand

`brand/brand.json` is the only place the product and repo names live. Code
reads them from `@mattstack/brand` (or `@mattstack/brand/names` in a bundle
that must not pull in zod), Swift from the generated `Brand`, and a shell
script from `bun scripts/brand.ts get <field>`. After editing the brand file,
run each generator listed in `GENERATORS` in `scripts/rebrand.ts`, and bump
the version of every plugin they change.

An identity stays literal: the executable, bundle ids, Xcode schemes,
`~/.mattstack`, the `mattstack` plugin and its `mattstack:` prefix, settings
keys, the org's data paths. The matching rule (`scripts/lib/brand-names.ts`)
already skips most of them; one it still flags goes on
`scripts/brand-guard/allowlist/<area>.txt` under a `#` reason.
`scripts/__tests__/no-hardcoded-brand-name.test.ts` fails on any other line
that names the brand (`bun scripts/brand-guard/areas.ts --area <a>` lists
them). Markdown, static text (`STATIC_TEXT` in `scripts/brand-guard/areas.ts`)
and home site pages with no `@@BRAND_NAME@@` are checked only for names other
than the current one, because the rebrand rewrites them.

A rename ships in two releases. The first adds the new name to `nextNames`,
so installed apps learn it. The second is `bun scripts/rebrand.ts <NewName>`
(`--repo <name>` renames the repo too, `--dry-run` lists the change first): it
moves the old name to `previousNames`, regenerates, and rewrites markdown and
static text.
Hyphenated app identities the guard does not flag, such as console's
`<title>mattstack-console</title>`, keep the old name, so check them by hand.
After the rename, also:

- Run the guard. The new name can collide with an identifier (`newName`
  matches `Newname`); allowlist each collision under a reason.
- Read the rewritten prose. It keeps each hit's case, so with a capitalized
  display name, a lowercase "the mattstack app" becomes "the newname app".
- Tests need no edits: they read the name from the brand, and the nightly
  rename rehearsal fails on one that pins it. To reproduce a red rehearsal, run
  `bun scripts/ci/rename-rehearsal.ts` (`--suites` picks suites, `--keep`
  keeps the renamed copy).
- The rehearsal cannot catch a test input that uses today's name, such as
  `mattstack.app` or `mattstack://`: after its rename that name is a previous
  one, so the test still passes, now checking the previous-name path. Build
  such inputs from `brand` when the test means the current name.

## A rebrand with a kit

`brand.assets` names the asset set the product wears: `brand/<set>/`, with a
`set.json` (`brand/set.schema.json` lists its fields), a `tokens.json` with
each surface's palettes, and the files `planBrandAssets` in
`scripts/gen-brand-assets.ts` reads. `brand/mattstack/` is the shipped set;
`brand/horsey/` is parked reference, not a set.

1. Put the kit in `brand/<set>/`. A new splash or menu bar mark is a code
   variant first: add it to `SPLASH_VARIANTS` or `MENU_BAR_VARIANTS` in
   `packages/brand/src/set.ts`, draw it in `SplashView`'s or
   `updateMenuBarTitle`'s `switch` (the tray does not compile until you do),
   and give a new splash its own `SplashTuning`.
2. Set `brand.assets` to `brand/<set>`. With a new name too, run
   `bun scripts/rebrand.ts <NewName>`, which runs every generator. With art
   only, run each command in `GENERATORS` (`scripts/rebrand.ts`) in order:
   `gen-brand.ts` writes the splash and menu bar choice into `Brand.swift`,
   `gen-brand-assets.ts` copies the art. Then bump each plugin they change
   (its `mods/<name>/mod.json` version, which `mods:build` copies).
3. A kit that turns on the `og` or `favicon` slot also adds their head tags
   to the home pages and the docs config: the generator only copies the files.
   The split wordmarks (`scripts/__tests__/no-brand-wordmarks.test.ts` lists
   them) are art, so a new name redraws them by hand; that test fails until
   it does.
4. Run the freshness tests (`no-brand-generated`, `no-brand-assets`), the
   guard, and `bun run --cwd sites/home test`, then look at the tray and both
   sites in both color schemes.
