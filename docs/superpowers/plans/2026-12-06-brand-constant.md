# One Brand File Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the app's name, repo and asset folder in `brand/brand.json`, make the app, CLI, apps, build, workflows and sites read it, convert every hard-coded product and repo name in code, and guard against new ones, so a later rename is brand edits plus `bun scripts/rebrand.ts`.

**Architecture:** A private workspace package `@mattstack/brand` imports the JSON and derives every name (TS reads it directly). Shell and workflows read it through `bun scripts/brand.ts get <field>`. Swift and `rt-tray/project.yml` get generated output with a staleness test. One name guard (ported from PR #1332's copy guard, plan 1's guard folded in) fails on hard-coded names, starting from a per-area baseline that the conversion tasks shrink to empty.

**Tech Stack:** Bun + TypeScript (rt root, `bun test`), Swift (rt-tray, `swift run mattstack-checks`), bash (`rt-tray/build.sh`), GitHub Actions YAML, Docusaurus (`sites/docs`), static `sites/home`.

**Spec:** `docs/superpowers/specs/2026-12-06-brand-constant-design.md`

## Global Constraints

- The brand lands saying: `"name": "mattstack"`, `"displayName": "mattstack"`, `"repo": {"owner": "m4ttstack", "name": "mattstack"}`, `"assets": "brand/horsey"`, `"previousNames": []`, `"previousRepos": []`, `"nextNames": ["horsey"]`.
- `allNames` order: next names, then current, then previous newest first. `allDevNames` = `allNames` with `-dev`. Dev name is always `<name>-dev`, never stored.
- Identities and publisher names never read the brand (the spec's Constraints list): bundle ids, launchd labels, `~/.mattstack`, the executable name (`APP_NAME`), keychain and defaults domains, `/health`, `@mattstack/*`, the marketplace, `m4ttstack`, `MATTSTACK_*`, code identifiers, `*.mattstack.dev` domains, "mattstack fork", the `mattstack:` plugin prefix, the `.mattstack` URL suffix.
- Visible copy that says mattstack today reads exactly the same after conversion. The only visible change: the horsey copy in `sites/docs`, `sites/home` and the tray's `accessibilityDescription` becomes the brand name (mattstack).
- No second copy of a brand name anywhere: no fallback default in Swift, no hand-kept list in a script.
- Run `bun test` from the repo root. Run only targeted tests locally; CI runs the full suites.
- A built binary runs only under `env -i HOME=<temp>`. Never build, sign or install into `/Applications`; the dev app is built only through `bun scripts/build-dev-app.ts --local`.
- No em or en dashes in user-visible copy.
- One commit per task, short imperative messages ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Both names installed at once.** `horsey.app` and `mattstack.app` both in `/Applications`: lookups return the next name first, exactly as plan 1's lists do today. Pinned in Task 10.
2. **A display name that differs in case.** `rebrand Newname`: bundle files, schemes and assets use `newname`, menus and copy use `Newname`. Pinned in Tasks 1 and 9.
3. **A line mixing an identity and the product name.** `"run mattstack, state in ~/.mattstack"`: the guard flags it, the rebrand rewrites only the first word. Pinned in Task 7.
4. **Dashed compounds.** `mattstack-dev.app` and `mattstack-1.2.0.zip` are hits; `mattstack-checks`, `mattstack-marketplace`, `mattstack-age-key`, `horsey-menubar.png` are not. Pinned in Task 7.
5. **Edited brand file, stale output.** Changing `brand.json` without rerunning the generator fails a test, and turbo rebuilds anything importing it. Pinned in Tasks 1 and 3.

---

## File Structure

| Path | Responsibility |
|---|---|
| `brand/brand.json` | The brand (the only place names live) |
| `brand/brand.schema.json` | Editor schema for `brand.json` |
| `packages/brand/package.json`, `src/index.ts` | `@mattstack/brand`: validate the file, derive every name |
| `packages/brand/src/__tests__/brand.test.ts` | Derivation and validation tests |
| `scripts/brand.ts` | `get <field>` for shell and workflows |
| `scripts/gen-brand.ts` | Writes `rt-tray/Sources-core/Brand.swift` and the brand fields of `rt-tray/project.yml` |
| `rt-tray/brand-env.sh` | Sourced by `build.sh` and `check-bundle.sh`: sets `BUNDLE_NAME`, `DISPLAY_NAME`, `URL_SCHEMES`, `SU_FEED_URL` |
| `scripts/lib/brand-names.ts` | The matching rule: `nameHits`, `isGuardedLine`, `rewriteNames`, the excluded list |
| `scripts/brand-guard/areas.ts` | Area definitions, candidate listing, baseline and allowlist I/O, `--write-baseline` |
| `scripts/brand-guard/allowlist/<area>.txt`, `baseline/<area>.txt` | Kept lines with reasons; remaining hits |
| `scripts/__tests__/no-hardcoded-brand-name.test.ts` | The name guard (replaces `no-single-app-name.test.ts`) |
| `scripts/rebrand.ts` | The rebrand command |

---

### Task 1: The brand file and `@mattstack/brand`

**Files:**
- Create: `brand/brand.json`, `brand/brand.schema.json`
- Create: `packages/brand/package.json`, `packages/brand/tsconfig.json`, `packages/brand/src/index.ts`
- Test: `packages/brand/src/__tests__/brand.test.ts`
- Modify: `package.json` (add `./packages/brand` to the `test` script's directory list), `turbo.json` (add `brand/brand.json` to the inputs of every task whose package depends on `@mattstack/brand`, added as those packages adopt it in later tasks; here add it to the root rt tasks), `scripts/ci/test-scope.ts` (treat `brand/**` and `packages/brand/**` as rt paths)

**Interfaces:**
- Produces:
  - `interface BrandFile { name: string; displayName: string; repo: { owner: string; name: string }; assets: string; previousNames: string[]; previousRepos: string[]; nextNames: string[] }`
  - `type Flavor = "prod" | "dev"`
  - `function validateBrandFile(raw: unknown): BrandFile` (throws `Error` naming the field)
  - `function deriveBrand(file: BrandFile): Brand`
  - `const brand: Brand` (derived from `brand/brand.json`)
  - `interface Brand extends BrandFile { devName: string; repoSlug: string; feedUrl: string; allNames: readonly string[]; allDevNames: readonly string[]; allRepoNames: readonly string[]; bundleName(f: Flavor): string; allBundleNames(f: Flavor): readonly string[]; assetName(version: string): string; assetsDir: string /* absolute */ }`

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, expect, test } from "bun:test";
import { brand, deriveBrand, validateBrandFile } from "../index.ts";

const FILE = { name: "newname", displayName: "Newname", repo: { owner: "m4ttstack", name: "newrepo" }, assets: "brand/x", previousNames: ["oldest", "mattstack"], previousRepos: ["mattstack"], nextNames: ["later"] };

test("allNames: next, current, previous newest first", () => {
  expect(deriveBrand(FILE).allNames).toEqual(["later", "newname", "mattstack", "oldest"]);
  expect(deriveBrand(FILE).allDevNames).toEqual(["later-dev", "newname-dev", "mattstack-dev", "oldest-dev"]);
});
test("derived names", () => {
  const b = deriveBrand(FILE);
  expect(b.devName).toBe("newname-dev");
  expect(b.bundleName("prod")).toBe("newname.app");
  expect(b.bundleName("dev")).toBe("newname-dev.app");
  expect(b.allBundleNames("dev")[0]).toBe("later-dev.app");
  expect(b.assetName("1.2.0")).toBe("newname-1.2.0.zip");
  expect(b.repoSlug).toBe("m4ttstack/newrepo");
  expect(b.feedUrl).toBe("https://github.com/m4ttstack/newrepo/releases/latest/download/appcast.xml");
  expect(b.allRepoNames).toEqual(["newrepo", "mattstack"]);
});
test("validation refuses bad shapes", () => {
  expect(() => validateBrandFile({ ...FILE, name: "New" })).toThrow(/name/);
  expect(() => validateBrandFile({ ...FILE, displayName: "Other" })).toThrow(/displayName/);
  expect(() => validateBrandFile({ ...FILE, nextNames: ["newname"] })).toThrow(/nextNames/);
  expect(() => validateBrandFile({ ...FILE, previousNames: ["later"] })).toThrow(/previousNames/);
});
test("the real brand file is valid and says mattstack", () => {
  expect(brand.name).toBe("mattstack");
  expect(brand.allNames).toEqual(["horsey", "mattstack"]);
  expect(brand.bundleName("prod")).toBe("mattstack.app");
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun test packages/brand`
Expected: FAIL, cannot resolve `../index.ts`.

- [ ] **Step 3: Implement**

`brand/brand.json` with the Global Constraints values. `brand.schema.json` mirrors `validateBrandFile`'s rules (for editors). `validateBrandFile` rules: `name` matches `/^[a-z][a-z0-9]*$/`; `displayName.toLowerCase() === name`; `repo.owner` and `repo.name` non-empty; no name appears in two of `name`, `previousNames`, `nextNames`; `previousRepos` excludes `repo.name`. `index.ts` imports `../../../brand/brand.json` with `with { type: "json" }`. `package.json` follows `packages/tokens`: private, `"exports": { ".": "./src/index.ts" }`.

- [ ] **Step 4: Run to verify it passes**

Run: `bun test packages/brand`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

`git commit -m "add brand/brand.json and @mattstack/brand"`

---

### Task 2: `scripts/brand.ts get`

**Files:**
- Create: `scripts/brand.ts`
- Test: `scripts/__tests__/brand-cli.test.ts`

**Interfaces:**
- Consumes: `brand` from Task 1.
- Produces: `bun scripts/brand.ts get <field>` printing one value per line. Fields: `name`, `displayName`, `devName`, `repoOwner`, `repoName`, `repoSlug`, `feedUrl`, `assets`, `allNames`, `allDevNames`, `bundleName:prod`, `bundleName:dev`. Unknown field: exit 2, stderr lists the fields.

- [ ] **Step 1: Write the failing test** spawning the script with `childEnv()`: `get name` prints `mattstack\n`; `get allNames` prints `horsey\nmattstack\n`; `get bundleName:dev` prints `mattstack-dev.app\n`; `get nope` exits 2 with stderr containing `allNames`.
- [ ] **Step 2: Run** `bun test scripts/__tests__/brand-cli.test.ts`. Expected: FAIL, script missing.
- [ ] **Step 3: Implement** `scripts/brand.ts` as a field table over `brand`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "add scripts/brand.ts get for shell and workflows"`

---

### Task 3: Generated Swift and `project.yml`

**Files:**
- Create: `scripts/gen-brand.ts`, `rt-tray/Sources-core/Brand.swift` (generated)
- Modify: `rt-tray/project.yml` (lines 1, 70, 73, 97 become generator-owned)
- Test: `scripts/__tests__/brand-generated.test.ts`

**Interfaces:**
- Consumes: `brand`.
- Produces:
  - `renderBrandSwift(b: Brand): string`, `applyProjectYml(yml: string, b: Brand): string` exported from `scripts/gen-brand.ts`; running the script writes both files.
  - Swift: `public enum Brand { static let name, displayName, devName, repoOwner, repoName, feedURL: String; static let allNames, allDevNames: [String] }`, header `// Generated by scripts/gen-brand.ts from brand/brand.json. Do not edit.`
  - `project.yml`: `name:` and `PRODUCT_NAME:` from `brand.name`, `CFBundleURLSchemes:` from `allNames` (current name first in the YAML is not required; use `allNames` order), `SUFeedURL:` from `feedUrl`. `bundleIdPrefix` and `PRODUCT_BUNDLE_IDENTIFIER` stay literal.

- [ ] **Step 1: Write the failing tests**: `Brand.swift` on disk equals `renderBrandSwift(brand)`; `project.yml` on disk equals `applyProjectYml(<it>, brand)`; `renderBrandSwift(deriveBrand(FIXTURE))` contains `static let allNames = ["later", "newname", "mattstack", "oldest"]`; `applyProjectYml` leaves `com.mattstack.app` untouched.
- [ ] **Step 2: Run** `bun test scripts/__tests__/brand-generated.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the generator (same pattern as `scripts/gen-splash-horse.ts`), run `bun scripts/gen-brand.ts`.
- [ ] **Step 4: Run** the test, then `swift run mattstack-checks` in `rt-tray`. Expected: PASS; checks still 1050+ passing.
- [ ] **Step 5: Commit** `git commit -m "generate Brand.swift and project.yml brand fields"`

---

### Task 4: Asset generators read `brand.assets`

**Files:**
- Modify: `scripts/gen-brand-assets.ts:16-17`, `scripts/gen-splash-horse.ts:13` and its header line (`:64`)
- Test: `scripts/__tests__/brand-assets.test.ts`, `scripts/__tests__/splash-horse.test.ts` (existing)

**Interfaces:** Consumes `brand.assetsDir`. `LOGOS = join(brand.assetsDir, "logos")`, `EXPORTS = join(brand.assetsDir, "exports")`, `SVG = join(brand.assetsDir, "animations/horsey-startup.svg")` (asset file names keep their names). The generated Swift header names the path relative to the repo, built from `brand.assets`.

- [ ] **Step 1:** Add a test to `brand-assets.test.ts`: `LOGOS` starts with `brand.assetsDir`.
- [ ] **Step 2:** Run both test files. Expected: the new test FAILS.
- [ ] **Step 3:** Change the constants; rerun `bun scripts/gen-splash-horse.ts` and confirm `git diff rt-tray/Sources/Window/SplashHorse.swift` is empty.
- [ ] **Step 4:** Run both test files. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "asset generators read brand.assets"`

---

### Task 5: `build.sh` and `check-bundle.sh` read the brand

**Files:**
- Create: `rt-tray/brand-env.sh`
- Modify: `rt-tray/build.sh:36-46` (flavor block, `APP_BUNDLE`), `:63` (`SU_FEED_URL`), the install path (`:625-631`), the `Info.plist` URL scheme write; `rt-tray/Info.plist:41-45` (schemes array becomes `@@URL_SCHEMES@@` filled by build.sh, or written by `plist` calls; match how build.sh already fills `@@DISPLAY_NAME@@`); `rt-tray/check-bundle.sh:579` and its other name assertions
- Test: `scripts/__tests__/brand-env.test.ts`

**Interfaces:**
- Consumes: `bun scripts/brand.ts get`.
- Produces: `source rt-tray/brand-env.sh <prod|dev>` sets `BUNDLE_NAME` (`mattstack` / `mattstack-dev`, no `.app`), `DISPLAY_NAME` (`displayName`, or `displayName-dev` for dev), `URL_SCHEMES` (newline list from `allNames`), `SU_FEED_URL`. Fails with exit 1 and `✗ brand: <reason>` when bun or the field is missing.
- `APP_NAME` stays the literal executable name (`mattstack` / `mattstack-dev`) with a comment that it is an identity; `APP_BUNDLE="$SCRIPT_DIR/$BUNDLE_NAME.app"`.

- [ ] **Step 1: Write the failing test**: `bash -c 'source rt-tray/brand-env.sh dev && printf "%s|%s|%s" "$BUNDLE_NAME" "$DISPLAY_NAME" "$SU_FEED_URL"'` prints `mattstack-dev|mattstack-dev|https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml`; prod `URL_SCHEMES` is `horsey\nmattstack`.
- [ ] **Step 2:** Run `bun test scripts/__tests__/brand-env.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Write `brand-env.sh`; wire `build.sh` and `check-bundle.sh` to it.
- [ ] **Step 4:** Run the test (PASS). Then `bun scripts/build-dev-app.ts --local --yes > <scratchpad>/build-dev-app.log 2>&1` in the background; the last line must be `✓ staged` (or `✓ already running this build`), and the staged bundle is `mattstack-dev.app` with `CFBundleURLSchemes` `horsey`, `mattstack`. Do not ask Matt to restart for this check.
- [ ] **Step 5: Commit** `git commit -m "build.sh: bundle name, display name, schemes and feed from the brand"`

---

### Task 6: Workflows read the brand

**Files:**
- Modify: `.github/workflows/release.yml` (the `rt-tray/mattstack.app` paths, around lines 281-333, and the asset names), `.github/workflows/checks.yml` (product-name lines; cache keys such as `mattstack-deps` stay)

**Interfaces:** Each job that names the bundle or assets adds a first step `run: bun scripts/brand.ts get bundleName:prod | sed 's/\.app$//' | xargs -I{} echo "BUNDLE_NAME={}" >> "$GITHUB_ENV"` (or the equivalent for `name`, `repoSlug`), and later steps use `${{ env.BUNDLE_NAME }}`.

- [ ] **Step 1:** List the product-name lines: `bun scripts/brand-guard/areas.ts --area workflows` is not built yet, so use `git grep -n -i -w mattstack .github/workflows` and classify each line (product name or identity) in the commit body.
- [ ] **Step 2:** Edit the workflows.
- [ ] **Step 3:** Verify: `actionlint .github/workflows/release.yml .github/workflows/checks.yml` (if installed) and `bun test scripts/__tests__/no-*workflow*` if present; otherwise a YAML parse: `bun -e 'for (const f of [".github/workflows/release.yml",".github/workflows/checks.yml"]) Bun.YAML.parse(await Bun.file(f).text())'`. Expected: no errors.
- [ ] **Step 4: Commit** `git commit -m "workflows read the bundle and asset names from the brand"`

---

### Task 7: The matching rule

**Files:**
- Create: `scripts/lib/brand-names.ts`
- Test: `scripts/__tests__/brand-names.test.ts`

**Interfaces:**
- Produces:
  - `EXCLUDED: readonly RegExp[]` (the spec's list: `~/.mattstack`, `.mattstack` hosts, `mattstack:` refs, `@mattstack/`, `mattstack.dev` and subdomains, `MATTSTACK_`, `com.mattstack.`, `mattstack.deck.json`, `mattstack-marketplace`, `mattstack-checks`, `mattstack-bg`, `mattstack-age-key`, `mattstack-signing-key`, `mattstack-notary`, `mattstack-deps`, `mcp__plugin_mattstack_`, `mattstack fork`, `m4ttstack`, and asset file names: anything under the assets folder and `<asset-folder-name>(-[a-z0-9@-]+)?\.(css|svg|png|pen|json)`)
  - `nameHits(line: string, names: readonly string[]): { name: string; index: number }[]` (case-insensitive; a hit has no letter, digit or `_` on either side; `-` does not end a hit; hits inside an `EXCLUDED` match are dropped)
  - `isGuardedLine(file: string, line: string): boolean` (port of plan 3's `isCandidateLine`: in code files, comments are skipped, and a line with no quote counts only when it reads as prose)
  - `rewriteNames(text: string, from: string, to: string): string` (replaces each hit of `from`, preserving the hit's case pattern: `mattstack` to `newname`, `Mattstack` to `Newname`, `MATTSTACK` to `NEWNAME`)

- [ ] **Step 1: Write the failing tests** (names `["horsey", "mattstack"]`):
  - hits: `"open mattstack"`, `"mattstack-dev.app"`, `"mattstack-1.2.0.zip"`, `"Mattstack is ready"`, `"horsey://open"`
  - no hits: `"~/.mattstack/rt"`, `"board.mattstack"`, `"mattstack:wrap-up"`, `"@mattstack/ui"`, `"docs.mattstack.dev"`, `"MATTSTACK_HOME"`, `"com.mattstack.app"`, `"mattstack-checks"`, `"mattstack-marketplace"`, `"mattstack-age-key"`, `"m4ttstack/mattstack-marketplace"`, `"horsey-menubar.png"`, `"brand/horsey/logos"`, `"mattstackHome()"`, `"MattstackCore"`
  - mixed: `nameHits("run mattstack, state in ~/.mattstack", N)` has exactly one hit at index 4; `rewriteNames` of it to `newname` gives `"run newname, state in ~/.mattstack"`
  - `isGuardedLine("lib/x.ts", "// mattstack does X")` is false; `isGuardedLine("lib/x.ts", 'title: "mattstack"')` is true
- [ ] **Step 2:** Run `bun test scripts/__tests__/brand-names.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement, porting `isCandidate`/`isCandidateLine` from `git show origin/horsey-r1-text-sweep:scripts/horsey-copy-candidates.ts` and generalizing them to a name list.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "add the brand name matching rule"`

---

### Task 8: The name guard with its baseline

**Files:**
- Create: `scripts/brand-guard/areas.ts`, `scripts/brand-guard/allowlist/<area>.txt`, `scripts/brand-guard/baseline/<area>.txt`
- Create: `scripts/__tests__/no-hardcoded-brand-name.test.ts`
- Delete: `scripts/__tests__/no-single-app-name.test.ts`

**Interfaces:**
- Consumes: `nameHits`, `isGuardedLine`, `brand`.
- Produces:
  - `AREAS = ["tray", "setup", "cli", "apps", "packages", "plugins", "scripts", "sites", "docs"]`. Area paths: plan 3's `AREA_PATHS`, plus `scripts` = `scripts/`, `rt-tray/*.sh`, `.github/`; `sites` = `sites/home/`, `sites/docs/` minus `sites/docs/docs/`; `plugins` adds `mods/*/src` and skips `plugins/*/hooks/*.js`. Skip `brand/`, `packages/brand/`, tests, generated files.
  - Two modes by extension. Code (everything but `.md`/`.mdx`): a line fails when `isGuardedLine` and `nameHits(line, brand.allNames)` is non-empty. Docs (`.md`/`.mdx`): a line fails when it hits any name in `allNames` other than `brand.name`.
  - `remaining(area): Candidate[]` (failing lines minus allowlist minus baseline), `staleBaseline(area)`, `staleAllowlist(area)`.
  - `bun scripts/brand-guard/areas.ts [--area <a>] [--json] [--write-baseline]`: lists failing lines; `--write-baseline` rewrites `baseline/<area>.txt` to the current failing lines not on the allowlist.
  - Allowlist and baseline line format: `path:trimmed line text`; `#` lines are reasons (plan 3's format).
  - The test: for every area, `remaining` is empty, `staleBaseline` is empty, `staleAllowlist` is empty. Plus plan 1's lookup rules, kept as their own test case: `BUILT` and `CONSTANT` from the deleted test, with its non-name allowlist entries that still apply.

- [ ] **Step 1:** Port the allowlists: `git show origin/horsey-r1-text-sweep:scripts/horsey-copy-allowlist/<area>.txt`, keeping only entries that are identities or history (drop entries whose reason is product copy); every kept entry keeps its `#` reason.
- [ ] **Step 2:** Write the test and `areas.ts`; run `bun scripts/brand-guard/areas.ts --write-baseline`.
- [ ] **Step 3:** Run `bun test scripts/__tests__/no-hardcoded-brand-name.test.ts`. Expected: PASS. Then prove it bites: add `const x = "mattstack.app";` to a scratch line in `lib/flavor.ts`, rerun, expect FAIL naming that line; revert.
- [ ] **Step 4:** Record each area's baseline count in the commit body (`wc -l scripts/brand-guard/baseline/*.txt`).
- [ ] **Step 5: Commit** `git commit -m "add the brand name guard with its baseline; fold in the single-app-name guard"`

---

### Task 9: The rebrand command

**Files:**
- Create: `scripts/rebrand.ts`
- Test: `scripts/__tests__/rebrand.test.ts`

**Interfaces:**
- Consumes: `validateBrandFile`, `rewriteNames`, `renderBrandSwift`/`applyProjectYml`, the guard's allowlist reader.
- Produces:
  - `planBrandEdit(file: BrandFile, args: { name?: string; repo?: string }): BrandFile` (pure)
  - `bun scripts/rebrand.ts <NewName> [--repo <name>] [--dry-run]`: writes `brand.json`, runs `gen-brand.ts`, `gen-brand-assets.ts` and `gen-splash-horse.ts`, rewrites every tracked `.md`/`.mdx` (and `sites/home` plain-text pages) by `rewriteNames`, skipping allowlisted lines, then prints `changed <n> lines in <m> files` and each skipped line. `--dry-run` prints without writing.

- [ ] **Step 1: Write the failing tests:**
  - `planBrandEdit(LANDING, { name: "Newname" })` gives `name` `newname`, `displayName` `Newname`, `previousNames` `["mattstack"]`, `nextNames` `["horsey"]`.
  - `planBrandEdit(LANDING, { name: "horsey" })` removes `horsey` from `nextNames`.
  - `planBrandEdit(LANDING, { repo: "newrepo" })` gives `repo.name` `newrepo`, `previousRepos` `["mattstack"]`.
  - In a temp git repo with a `brand/brand.json` and a `README.md` containing `Install mattstack to ~/.mattstack`, `--dry-run` writes nothing and the real run makes it `Install newname to ~/.mattstack`.
- [ ] **Step 2:** Run `bun test scripts/__tests__/rebrand.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. The script takes `--root <dir>` (default the repo root) so the test can point it at the temp repo.
- [ ] **Step 4:** Run. Expected: PASS. Then `bun scripts/rebrand.ts Newname --dry-run` on the real tree; expect a change list and no diff in `git status`.
- [ ] **Step 5: Commit** `git commit -m "add scripts/rebrand.ts"`

---

### Task 10: Plan 1's either-name code reads the brand

**Files:**
- Modify: `lib/rt-paths.ts:364-375` (`TRAY_APP_BUNDLE = brand.bundleName("prod")`, `DEV_TRAY_APP_BUNDLE = brand.bundleName("dev")`, `TRAY_APP_BUNDLES = brand.allBundleNames("prod")`, `DEV_TRAY_APP_BUNDLES = brand.allBundleNames("dev")`, `TRAY_APP_NAME`/`DEV_TRAY_APP_NAME` from `brand.name`/`brand.devName`), `lib/rt-paths.ts:424` (`legacyUserAppPath` uses `brand.bundleName("prod")`), `lib/release/app-swap.ts` (`PROD_APP_PATH`, `DEV_APP_PATH`), `lib/release/dev-app-stage.ts`, `lib/release/dev-publish.ts`, `lib/dev/stages.ts` and `lib/dev/setup.ts` (`isMattstackRemote` accepts `brand.allRepoNames`), `lib/flavor.ts`, `commands/flavor.ts`, `lib/setup/validators/rt-health.ts`
- Modify: `rt-tray/Sources-core/Flavor/FlavorLaunch.swift` (`prodLinkSuffixes = Brand.allNames.map { "/\($0).app/Contents/MacOS/rt" }`), `rt-tray/Sources-core/Launch/StagedDevApp.swift` (`names = Brand.allDevNames.map { "\($0).app" }`), `rt-tray/Sources-core/Flavor/FlavorHandoff.swift`
- Modify: `scripts/brand-guard/baseline/*.txt` (shrinks)
- Test: existing `lib/__tests__/rt-paths*.test.ts`, `lib/release/__tests__/*`, `lib/dev/__tests__/setup.test.ts`, Swift core checks

**Interfaces:** Consumes `brand` and `Brand`. Names stay exported under their current identifiers so callers do not change.

- [ ] **Step 1:** Add a test to the rt-paths suite: with both `/Applications/horsey.app` and `/Applications/mattstack.app` present (fake `exists`), `installedTrayAppPath("prod", exists)` returns the `horsey.app` path; with only `mattstack.app`, it returns that. Add a Swift core check: `StagedDevApp.names == ["horsey-dev.app", "mattstack-dev.app"]`.
- [ ] **Step 2:** Run them; they pass on today's literals (they pin behavior before the change).
- [ ] **Step 3:** Convert the listed sites. Run `bun scripts/brand-guard/areas.ts --write-baseline`; the baseline must only lose lines (`git diff --stat` shows deletions only).
- [ ] **Step 4:** Run `bun test lib/__tests__ lib/release lib/dev scripts/__tests__/no-hardcoded-brand-name.test.ts` and `swift run mattstack-checks`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "either-name lists read allNames from the brand"`

---

### Tasks 11 to 17: Convert each area

One task per area, in this order: **11 tray** (`rt-tray/Sources*`), **12 setup** (`lib/setup/`), **13 cli** (`cli.ts`, `commands/`, `lib/`, `packages/rt-client/src/`, `ui/`), **14 apps** (`apps/*`), **15 packages** (`packages/*` except rt-client and glance), **16 plugins** (`plugins/*`, `mods/*/src`, `marketplace/`, `extensions/`), **17 scripts** (`scripts/`, `rt-tray/*.sh`, leftover workflow lines).

Each task has the same shape:

**Files:** the lines `bun scripts/brand-guard/areas.ts --area <area>` lists from the baseline; `scripts/brand-guard/baseline/<area>.txt` (emptied); `scripts/brand-guard/allowlist/<area>.txt` (identities found along the way, each with a reason); the `package.json` and `turbo.json` inputs of any app or package that newly depends on `@mattstack/brand`.

**How each line converts:**

| What the line is | It becomes |
|---|---|
| Product name in TS copy | `brand.displayName` (copy) or `brand.name` (file names, schemes, ids derived from the name) via `@mattstack/brand` |
| Bundle or asset name in TS | `brand.bundleName(flavor)`, `brand.allBundleNames(flavor)`, `brand.assetName(version)` |
| Repo slug or URL in TS | `brand.repoSlug`, `brand.feedUrl`, `` `https://github.com/${brand.repoSlug}` `` |
| Product name in Swift | `Brand.displayName` / `Brand.name` |
| Product name in shell | a variable set from `bun scripts/brand.ts get <field>` once at the top of the script |
| Identity or publisher name the matching rule missed | an allowlist entry with its reason, or a new `EXCLUDED` pattern (with a Task 7 test) when the form recurs |
| A test fixture | not scanned; leave it |

Generated hook bundles (`plugins/*/hooks/*.js`) are rebuilt from `mods/*/src` with the mod's own build script after its source changes, never edited.

- [ ] **Step 1:** List the area's baseline lines.
- [ ] **Step 2:** Convert them by the table.
- [ ] **Step 3:** `bun scripts/brand-guard/areas.ts --area <area> --write-baseline`; the file must be empty (or deleted lines only, if the area is split across commits).
- [ ] **Step 4:** Run the guard test and the area's own tests: tray `swift run mattstack-checks`; setup, cli and scripts `bun test` on the directories touched; apps and packages `bun run <app>:test` and `bun run check` for the touched packages; plugins `claude plugin test plugins/<name>` for each plugin touched and `bun run mods:test`. Expected: PASS, with any copy assertion still reading "mattstack".
- [ ] **Step 5: Commit** `git commit -m "<area>: product and repo names read the brand"`

The cli area is the largest (about 1,000 non-comment lines); split its commits by top-level folder (`commands/`, `lib/<subfolder>`) if the diff passes about 800 lines, each commit shrinking the baseline.

---

### Task 18: The sites and the tray label read the brand

**Files:**
- Modify: `sites/docs/docusaurus.config.ts` (title from `brand.displayName`), `sites/docs/src/components/BrandName.tsx` (create: renders `brand.displayName`), the about 33 `sites/docs/docs/**/*.mdx` pages that say horsey (use `<BrandName />` in prose where the page imports MDX components; plain text "mattstack" elsewhere), `sites/home/index.html`, `sites/home/join/*`, `sites/home/holding/*` (through `sites/home/build.sh` substituting `@@BRAND_NAME@@` from `bun scripts/brand.ts get displayName`, or plain text where a page has no build step), `rt-tray/Sources/AppDelegate.swift:1381` (`Brand.displayName`)
- Modify: `scripts/brand-guard/baseline/{sites,docs}.txt` (emptied)
- Test: `sites/home/pages.test.js` (existing), the docs site build

- [ ] **Step 1:** Add to `sites/home/pages.test.js`: the built `index.html` contains no `horsey` word hit outside asset paths and contains `mattstack`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Convert. Asset file names (`horsey.css`, logo files) keep their names.
- [ ] **Step 4:** Run `bun test sites/home/pages.test.js`, the guard test, and `bun run --cwd sites/docs build`. Expected: PASS. Then look: serve both sites locally on a 61xxx port, open them in Fast Browser, screenshot the docs home and the home page in light and dark, and confirm the name reads "mattstack" with the horse art intact. Put the screenshots in one Human Todos image item for Matt.
- [ ] **Step 5: Commit** `git commit -m "docs and home sites and the menu bar label read the brand"`

---

### Task 19: Retire the baseline and document the brand

**Files:**
- Delete: `scripts/brand-guard/baseline/` and the baseline code path in `areas.ts` (`--write-baseline`, `staleBaseline`)
- Modify: `scripts/__tests__/no-hardcoded-brand-name.test.ts` (no baseline), `AGENTS.md` (a short "Brand" section: the brand file is the only place names live; code reads `@mattstack/brand`, `Brand`, or `scripts/brand.ts get`; a rename is `bun scripts/rebrand.ts <Name>`, after a release that adds the name to `nextNames`)

- [ ] **Step 1:** Confirm every baseline file is empty.
- [ ] **Step 2:** Remove the baseline; update the test.
- [ ] **Step 3:** Run the guard test, `bun scripts/rebrand.ts Newname --dry-run` (expect only markdown and `brand.json` in the change list, no code), and `bun run test:e2e` for the files covering `rt --version --json` and the flavor banner. Expected: PASS.
- [ ] **Step 4: Commit** `git commit -m "brand guard runs without a baseline; document the brand"`
