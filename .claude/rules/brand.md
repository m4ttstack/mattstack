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
- Update the test fixtures. Tests are never scanned, and many still pin the
  current name in paths and copy.
