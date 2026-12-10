# Brand-relative tests

## Intent

A rename is supposed to be `bun scripts/rebrand.ts <NewName> --repo <repo>`
followed by a green run. Today it is not. Renaming a scratch copy of main
(d49ccfc9) and its repo to Horsey breaks 397 tests across the test suites,
and every one of them passes on the unrenamed copy. Each pins a name the rename
rewrites: user-facing copy, an app bundle name, a URL scheme, a setup row,
the repo slug or the checkout folder.

Matt wants the rename to need no hand edits to tests, and wants that to stay
true as new tests land. He also wants back the tests that proved the app
finds or accepts the old name and the new one side by side, which
brand-asset-sets deleted when `nextNames` emptied.

## Goals

- After `rebrand.ts <NewName> --repo <newrepo>`, every test suite CI runs
  passes with no test edits (Matt, 2026-12-09: "every suite CI runs", and
  the repo rename is covered too). A test suite is a job step that runs
  tests: rt unit, apps, mods, e2e, pty, Go UI, deck DOM, the plugins'
  `claude plugin test`, plugin-mattstack's hook tests, `desc-test.spec.ts`
  and `test-check-dot.sh`. Non-test gates stay out: format, typecheck and
  generated-fresh pass because the rename regenerates, and
  `plugin-version-bumped.ts` fails after any rename by design (my call).
- A nightly rehearsal keeps it that way (Matt, 2026-12-09).
- The two-name lookup tests return, run against a fixture brand with two
  names.
- Two leftovers from brand-asset-sets are fixed in passing (Matt folded them
  in, 2026-12-09).

## Non-goals

- No change to what the product does. Every product code change here exists
  only to let a test pass a brand in.
- No guard over test files. Matt picked the rehearsal over it: the name
  guard flags 2,667 test lines, and about 2,470 of those survive a rename.
- No change to which identities stay literal (`.claude/rules/brand.md`):
  `~/.mattstack`, bundle ids, settings keys, the org's data paths, the
  `mattstack` plugin and so on. A test that pins one of those keeps it.
- No rename itself, and no new art.

## Anti-goals

- A test that stops checking the copy. A converted assertion still pins the
  whole sentence, with the name read from the brand, never a looser
  `toContain` of the part after the name.
- A test-only switch inside product code (an env var that swaps the brand at
  run time). The brand stays a static import.
- A rehearsal that goes red for reasons other than the rename and gets
  ignored. Its failures must mean "a test pins the name".

## Measured scope (d49ccfc9, `rebrand.ts Horsey --repo horsey`)

Every count below passes on the unrenamed copy. Two failures seen in the
run are this Mac's environment and are out of scope:
`lib/__tests__/chat-face-png.test.ts`, and the e2e plugin scaffold test,
which hits a broken `mise` node shim.

| Suite | Command | Rename failures | Product name only |
|---|---|---|---|
| rt unit | `bun run test` | 348 | 166 |
| apps | `scripts/turbo.sh test` | 23 (deck 16, board 3, app-kit 2, app-server 1, console 1) | 23 |
| Swift checks | `swift run --package-path rt-tray mattstack-checks` | 15 | not measured |
| e2e | `bun run test:e2e` | 5 | 1 |
| mods | `bun run mods:test` | 3 (gate-form) | 3 |
| deck DOM | `bun run --cwd apps/deck test:dom` | 2 | not measured |
| plugin-mattstack | `claude plugin test plugins/mattstack` | 1 | not measured |
| pty, Go UI, VM shell, the other four plugins' harness tests, plugin-mattstack's hook tests, `desc-test.spec.ts`, `test-check-dot.sh` | | 0 | 0 |
| **Total** | | **397** | |

The repo rename roughly doubles the unit count. Most of the extra sit in
`lib/release/__tests__/update-machine.test.ts` (115), `release-app-run`
(26), `lib/dev/` (`auto-update` 23, `setup` 14, `update` 9): tests that pin
the repo slug or the checkout folder `~/Documents/GitHub/mattstack`. The
product-name failures are led by `lib/setup/` (validators, steps,
uninstall, forms), `lib/__tests__/rt-paths.test.ts`, `lib/team/` and
`commands/`.

## Approaches

All three convert the 397 tests to read the brand.

1. **Convert, plus a nightly rename rehearsal. (Picked by Matt.)** The nightly Mac
   job renames a scratch copy and runs the suites. It catches exactly what a
   rename breaks, including names a test builds indirectly, a day late, for
   about an hour of Mac runner time (the measurement took that long here,
   Swift checks and the dependency fetch included).
2. **Convert, plus the name guard over test files.** Catches a new pinned
   name on its PR, but needs 2,667 lines in 437 test files converted or
   allowlisted first, most of which a rename never breaks.
3. **Convert only.** Re-measure before the real rename. Cheapest; drift
   returns.

A fourth, running every suite under a made-up brand all the time, was
dropped: the brand is read at import and baked into generated files
(`Brand.swift`, the plugin hook bundles, deck's `board.js`), the compiled
binary and the apps, so it would need a test-only override in product code.

## Design

### Converting a test

A test that pins the product name reads it from the brand instead, in the
form the code under test uses:

- TypeScript: `brand.name`, `brand.displayName`, `brand.allNames`, and the
  derived bundle names from `@mattstack/brand` (or `@mattstack/brand/names`
  where the code under test uses that entry). Prefer the same derived value
  the code reads (an app bundle name from the helper that builds it, not
  `` `${brand.name}.app` `` rebuilt by hand) so test and code cannot drift.
- Swift checks: the generated `Brand`.
- Repo slug and checkout folder: `brand.repo.owner`, `brand.repo.name` and
  whatever helper the code under test derives the slug or folder from.
- Shell tests: `bun scripts/brand.ts get <field>`, as the scripts under test
  do.
- JSON fixtures that carry the name (`lib/team/fixtures/invite-code-inputs.json`
  and any the work finds): either generated from the brand at test time or
  given a placeholder the test fills. The builder picks per fixture.

The whole expected string stays pinned. A sentence-initial name uses the
display name the code uses there; where the code capitalizes the lowercase
name itself, the test does the same.

### Two-name lookups

Each function the deleted tests covered takes the names it searches as a
parameter that defaults to the live brand's, so production callers do not
change and a test passes a fixture brand built with `derive()` from
`packages/brand/src/derive.ts` (a `BrandFile` with `nextNames: ["other"]` or
`previousNames`). Module-level lists such as `TRAY_APP_BUNDLES` stay as they
are for callers; the function that reads them gains the parameter.

Restore, from 3b4be3d's parent and rewritten against the fixture brand:

- `lib/__tests__/rt-paths.test.ts` (either app name: finds each, prefers the
  new, a setting naming the old beats `/Applications/<new>`, falls through
  when the old is gone, `~/Applications`)
- `lib/release/__tests__/app-swap.test.ts`, `lib/release/__tests__/update-machine.test.ts`,
  `lib/release/__tests__/verify.test.ts`
- `lib/__tests__/post-install-sweep.test.ts`
- `lib/dev/__tests__/dev-app.test.ts`, `lib/dev/__tests__/setup.test.ts`
- `lib/setup/__tests__/uninstall.test.ts`, `lib/setup/__tests__/validators-rt-health.test.ts`
- `lib/team/fixtures/invite-code-inputs.json` (the old-scheme join links)
- `rt-tray/vm/lib/__tests__/common.test.sh` (the next-name block)
- Swift: `StagedDevAppChecks`, `DevLoginLinkChecks`, `OpenLinkChecks`,
  `LaunchChecks`, `FlavorLaunchChecks`

Where Swift code reads `Brand.allNames` directly, the same pattern applies:
the function takes the list, defaulting to `Brand`'s.

### The nightly rehearsal

A new job in `.github/workflows/nightly-macos.yml`. On a scratch copy of
main it runs `bun scripts/rebrand.ts <name> --repo <repo>` (all generators),
then every test suite the Goals list, plus the VM shell tests
(`rt-tray/vm/check-vm-scripts.sh`, where the restored next-name cases live)
and the Swift checks after `scripts/fetch-deps.sh arm64`. A failure lands on
the job's existing "not green" issue, worded so a reader knows a test pins
the name.

The rehearsal must be fully green, with no failure diff against an
unrenamed run (my call). The two failures the local measurement hit
(`chat-face-png`, the e2e plugin scaffold's `mise` shim) are this Mac's
environment; both pass in CI today. The Swift checks and the VM
shell tests are not run by CI today, so the plan first proves both green on
unrenamed main and fixes any that are not, before the rehearsal depends on
them.

The rehearsal name is invented (`Zzrehearsal` is a placeholder; the builder
picks one that collides with no identifier, so the guard step in the rename
does not need allowlist entries). It must not be `Horsey`, which is a real
candidate.

The job runs the rename with `--root` on a copy, never the checkout CI
tests, and runs no step that publishes, signs or pushes.

### The two leftovers

- `rt-tray/Sources/Window/SplashView.swift:43`: reword "The set's
  source/make-icon.swift's own per-flavor accent".
- `commands/__tests__/services.test.ts:89`: the `for` over one app path
  becomes a plain test.

## Constraints

- Targeted tests locally; the full suites run in CI (Matt's standing rule
  for this repo).
- Built binaries run only under an isolated HOME (AGENTS.md).
- No em or en dashes in new text; no ticket ids.
- Plugins whose hook bundles change get a version bump one past main.

## Left to the builder

- Grouping the 397 conversions into tasks (by suite and folder is the
  obvious split).
- The rehearsal name and the exact job wiring.
- Per JSON fixture: generate it or template it.

## My calls (for Matt to check)

- **Swift checks and the VM shell tests are in scope** although CI never
  runs them: the deleted two-name tests live there, and the rehearsal runs
  them so they stay true.
- **The rehearsal must be fully green**, not diffed against an unrenamed
  run: half the runner time, and a red that is not the rename is a real
  failure worth the issue anyway.
- **Non-test gates are out of "every suite"** (format, typecheck,
  generated-fresh, the plugin version bump).
- **The rehearsal runs on main only,** nightly, not on PRs.
- **The deck, board and console app tests convert the same way,** through
  the brand package each app already imports (checked per app by the
  builder).
