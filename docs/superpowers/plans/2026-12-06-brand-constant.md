# One Brand File Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the app's name, repo and asset folder in `brand/brand.json`, make the app, CLI, apps, build, workflows and sites read it, convert every hard-coded product and repo name in code, and guard against new ones, so a later rename is brand edits plus `bun scripts/rebrand.ts`.

**Architecture:** A private workspace package `@mattstack/brand` validates the JSON with a zod schema and derives every name (TS reads it directly). Shell and workflows read it through `bun scripts/brand.ts get <field>`. Swift, `rt-tray/project.yml` and `brand/brand.schema.json` are generated, each with a staleness test. One name guard, ported from the copy guard on PR #1332's branch with the either-name guard folded in, fails on hard-coded names, starting from a per-area baseline that the conversion tasks shrink to empty.

**Tech Stack:** Bun + TypeScript (rt root, `bun test`), zod 4, Swift (rt-tray, `swift run mattstack-checks`), bash (`rt-tray/build.sh`), GitHub Actions YAML, Docusaurus (`sites/docs`), static `sites/home`.

**Spec:** `docs/superpowers/specs/2026-12-06-brand-constant-design.md`

## Global Constraints

- **Glossary.** "The copy guard" is `scripts/horsey-copy-candidates.ts` (with `isCandidate`, `isCandidateLine`, `AREA_PATHS`, `AREAS`), its test `scripts/__tests__/no-mattstack-copy.test.ts` and `scripts/horsey-copy-allowlist/<area>.txt`, all on `origin/horsey-r1-text-sweep` only (read with `git show origin/horsey-r1-text-sweep:<path>`). "The either-name code" is the code on main that accepts both `horsey` and `mattstack` (Task 10 lists it) and its guard `scripts/__tests__/no-single-app-name.test.ts`.
- The brand lands saying: `"name": "mattstack"`, `"displayName": "mattstack"`, `"repo": {"owner": "m4ttstack", "name": "mattstack"}`, `"assets": "brand/horsey"`, `"previousNames": []`, `"previousRepos": []`, `"nextNames": ["horsey"]`.
- `allNames` order: next names, then current, then previous newest first. `allDevNames` = `allNames` with `-dev`. Dev name is always `<name>-dev`, never stored.
- Identities and publisher names never read the brand: bundle ids, launchd labels, `~/.mattstack`, the executable and process name (`APP_NAME` in `build.sh`, `TRAY_APP_NAME`/`DEV_TRAY_APP_NAME` in `lib/rt-paths.ts`, `name:` and `PRODUCT_NAME:` in `project.yml`, the `mattstack.xcodeproj` file), keychain and defaults domains, `/health`, `@mattstack/*`, the marketplace, `m4ttstack`, `MATTSTACK_*`, code identifiers, `*.mattstack.dev` domains, "mattstack fork", the `mattstack:` plugin prefix, the `.mattstack` URL suffix, and history paths (`legacyUserAppPath`).
- Visible copy that says mattstack today reads exactly the same after conversion. The only visible change: the horsey copy in `sites/docs`, `sites/home` and the tray's `accessibilityDescription` becomes the brand name (mattstack).
- No second copy of a brand name anywhere: no fallback default in Swift, no hand-kept list in a script.
- Run `bun test` from the repo root. Run only targeted tests locally; CI runs the full suites.
- A built binary runs only under `env -i HOME=<temp>`. Never build, sign or install into `/Applications`; the dev app is built only through `bun scripts/build-dev-app.ts --local`.
- No em or en dashes in user-visible copy.
- One commit per task, short imperative messages ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **The executable keeps its name across a rename.** After `rebrand Newname`, the bundle is `newname.app` but the process is still `mattstack`, so quit (`pkill -x`), the Xcode project and the Xcode product path keep working. Pinned in Tasks 5 and 10.
2. **Both names installed at once.** `horsey.app` and `mattstack.app` both in `/Applications`: lookups return the next name first, exactly as the either-name code does today. Pinned in Task 10.
3. **Repo slugs are not product names.** `rebrand Newname` (no `--repo`) leaves `github.com/m4ttstack/mattstack` alone; `--repo newrepo` rewrites it. Pinned in Tasks 7 and 9.
4. **URL scheme versus skill prefix.** `mattstack://join` is a product-name hit; `mattstack:wrap-up` is not. Pinned in Task 7.
5. **History is never rewritten.** The rebrand leaves `docs/superpowers/**` and `CHANGELOG.md` untouched, and a line mixing an identity and the product name (`run mattstack, state in ~/.mattstack`) changes only the product word. Pinned in Tasks 7 and 9.

---

## File Structure

| Path | Responsibility |
|---|---|
| `brand/brand.json` | The brand (the only place names live) |
| `brand/brand.schema.json` | Generated from the zod schema, for editors |
| `packages/brand/src/index.ts` | `@mattstack/brand`: schema, validation, derived names (browser-safe) |
| `packages/brand/src/node.ts` | `@mattstack/brand/node`: `brandAssetsDir()` and anything needing the filesystem |
| `scripts/brand.ts` | `get <field>` for shell and workflows |
| `scripts/gen-brand.ts` | Writes `Brand.swift`, the brand fields of `project.yml`, and `brand.schema.json` |
| `rt-tray/brand-env.sh` | Sourced by `build.sh` and `check-bundle.sh` |
| `scripts/lib/brand-names.ts` | The matching rule |
| `scripts/brand-guard/areas.ts` | Areas, the plain-markdown set, baseline and allowlist I/O |
| `scripts/brand-guard/allowlist/<area>.txt`, `baseline/<area>.txt` | Kept lines with reasons; remaining hits |
| `scripts/__tests__/no-hardcoded-brand-name.test.ts` | The name guard |
| `scripts/rebrand.ts` | The rebrand command |

---

### Task 1: The brand file and `@mattstack/brand`

**Files:**
- Create: `brand/brand.json`
- Create: `packages/brand/package.json`, `packages/brand/tsconfig.json`, `packages/brand/src/index.ts`, `packages/brand/src/node.ts`
- Test: `packages/brand/src/__tests__/brand.test.ts`
- Modify: root `package.json` (add `./packages/brand` to the `test` script), `scripts/ci/test-scope.ts` (`brand/**` and `packages/brand/**` are rt paths), `turbo.json` (`brand/brand.json` in the inputs of the root rt tasks)

**Interfaces:**
- Produces from `@mattstack/brand` (browser-safe: no `node:*`, no `import.meta.dir`):
  - `const BrandFileSchema` (zod object), `type BrandFile = z.infer<typeof BrandFileSchema>` with `name`, `displayName`, `repo: { owner, name }`, `assets`, `previousNames`, `previousRepos`, `nextNames`
  - `type Flavor = "prod" | "dev"`
  - `function validateBrandFile(raw: unknown): BrandFile` (throws an `Error` whose message names the field)
  - `function deriveBrand(file: BrandFile): Brand`
  - `const brand: Brand`
  - `interface Brand extends BrandFile { devName: string; repoSlug: string; feedUrl: string; allNames: readonly string[]; allDevNames: readonly string[]; allRepoNames: readonly string[]; acceptedRepoNames: readonly string[]; bundleName(f: Flavor): string; allBundleNames(f: Flavor): readonly string[]; assetName(version: string): string }`
  - `allRepoNames` = current repo then previous newest first; `acceptedRepoNames` = unique `allRepoNames` then `allNames` (keeps today's remote check, which accepts `horsey`).
- Produces from `@mattstack/brand/node`: `function brandAssetsDir(): string` (absolute path of `brand.assets` from the repo root).

- [ ] **Step 1: Write the failing tests**

```ts
import { expect, test } from "bun:test";
import { brand, deriveBrand, validateBrandFile } from "../index.ts";
import { brandAssetsDir } from "../node.ts";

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
  expect(b.acceptedRepoNames).toEqual(["newrepo", "mattstack", "later", "newname", "oldest"]);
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
  expect(brandAssetsDir().endsWith("/brand/horsey")).toBe(true);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun test packages/brand`
Expected: FAIL, cannot resolve `../index.ts`.

- [ ] **Step 3: Implement**

`brand/brand.json` with the Global Constraints values. Schema rules: `name` matches `/^[a-z][a-z0-9]*$/`; `displayName.toLowerCase() === name`; `repo.owner` and `repo.name` non-empty; no name appears in two of `name`, `previousNames`, `nextNames`; `previousRepos` excludes `repo.name`. `index.ts` imports `../../../brand/brand.json` with `with { type: "json" }`. `package.json`: private, `"exports": { ".": "./src/index.ts", "./node": "./src/node.ts" }`, `zod` from the catalog, and no `test` script (rt's root `bun test` runs it; a vitest script would run over `bun:test` files).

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
- Consumes: `brand`, `brandAssetsDir`.
- Produces: `bun scripts/brand.ts get <field>` printing one value per line. Fields: `name`, `displayName`, `devName`, `repoOwner`, `repoName`, `repoSlug`, `feedUrl`, `assets`, `allNames`, `allDevNames`, `bundleName:prod`, `bundleName:dev`. Unknown field: exit 2, stderr lists the fields.

- [ ] **Step 1: Write the failing test** spawning the script with `childEnv()`: `get name` prints `mattstack\n`; `get allNames` prints `horsey\nmattstack\n`; `get bundleName:dev` prints `mattstack-dev.app\n`; `get nope` exits 2 with stderr containing `allNames`.
- [ ] **Step 2: Run** `bun test scripts/__tests__/brand-cli.test.ts`. Expected: FAIL, script missing.
- [ ] **Step 3: Implement** `scripts/brand.ts` as a field table over `brand`.
- [ ] **Step 4: Run** the test. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "add scripts/brand.ts get for shell and workflows"`

---

### Task 3: Generated Swift, `project.yml` fields and the schema file

**Files:**
- Create: `scripts/gen-brand.ts`, `rt-tray/Sources-core/Brand.swift` (generated), `brand/brand.schema.json` (generated)
- Modify: `rt-tray/project.yml` (lines 70, 73, 105, 106, 123, 124 become generator-owned)
- Test: `scripts/__tests__/brand-generated.test.ts`

**Interfaces:**
- Consumes: `brand`, `deriveBrand`, `BrandFileSchema`.
- Produces from `scripts/gen-brand.ts`: `renderBrandSwift(b: Brand): string`, `applyProjectYml(yml: string, b: Brand): string`, `renderSchema(): string` (`z.toJSONSchema(BrandFileSchema)`, pretty-printed). Running the script writes all three files.
- Swift output:

```swift
// Generated by scripts/gen-brand.ts from brand/brand.json. Do not edit.
public enum Brand {
    public static let name = "mattstack"
    public static let displayName = "mattstack"
    public static let devName = "mattstack-dev"
    public static let repoOwner = "m4ttstack"
    public static let repoName = "mattstack"
    public static let feedURL = "https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml"
    public static let allNames = ["horsey", "mattstack"]
    public static let allDevNames = ["horsey-dev", "mattstack-dev"]
}
```

- `applyProjectYml` rewrites only `CFBundleURLSchemes:` (from `allNames`), `SUFeedURL:` (from `feedUrl`), and both targets' `CFBundleDisplayName:` and `CFBundleName:` (lines 105-106 and 123-124; `displayName`, `devName`). `CFBundleName` is what the About panel shows, not an identity (my call); `CFBundleExecutable` is the identity. `name:`, `PRODUCT_NAME:`, `bundleIdPrefix` and `PRODUCT_BUNDLE_IDENTIFIER` stay literal (identities).

- [ ] **Step 1: Write the failing tests**: `Brand.swift` on disk equals `renderBrandSwift(brand)`; `project.yml` on disk equals `applyProjectYml(<it>, brand)`; `brand.schema.json` on disk equals `renderSchema()`; `renderBrandSwift(deriveBrand(FIXTURE))` contains `public static let allNames = ["later", "newname", "mattstack", "oldest"]`; `applyProjectYml(yml, deriveBrand(FIXTURE))` contains `CFBundleDisplayName: Newname` and `CFBundleName: Newname` and still contains `name: mattstack` and `PRODUCT_NAME: mattstack`.
- [ ] **Step 2: Run** `bun test scripts/__tests__/brand-generated.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the generator (same pattern as `scripts/gen-splash-horse.ts`); run `bun scripts/gen-brand.ts`.
- [ ] **Step 4: Run** the test, then `swift run mattstack-checks` in `rt-tray`. Expected: PASS; checks still 1050+ passing.
- [ ] **Step 5: Commit** `git commit -m "generate Brand.swift, project.yml brand fields and the brand schema"`

---

### Task 4: Asset generators read the asset folder from the brand

**Files:**
- Modify: `scripts/gen-brand-assets.ts:16-17`, `scripts/gen-splash-horse.ts:13` and its header line (`:64`)
- Test: `scripts/__tests__/brand-assets.test.ts`, `scripts/__tests__/splash-horse.test.ts` (existing)

**Interfaces:** Consumes `brandAssetsDir()` and `brand.assets`. `LOGOS = join(brandAssetsDir(), "logos")`, `EXPORTS = join(brandAssetsDir(), "exports")`, `SVG = join(brandAssetsDir(), "animations/horsey-startup.svg")` (asset file names keep their names). The generated Swift header names `${brand.assets}/animations/horsey-startup.svg`.

- [ ] **Step 1:** Add a test to `brand-assets.test.ts`: `LOGOS` starts with `brandAssetsDir()`.
- [ ] **Step 2:** Run both test files. Expected: the new test FAILS.
- [ ] **Step 3:** Change the constants; rerun `bun scripts/gen-splash-horse.ts` and confirm `git diff rt-tray/Sources/Window/SplashHorse.swift` is empty.
- [ ] **Step 4:** Run both test files. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "asset generators read the asset folder from the brand"`

---

### Task 5: `build.sh` and `check-bundle.sh` read the brand

**Files:**
- Create: `rt-tray/brand-env.sh`
- Modify: `rt-tray/build.sh` (flavor block `:36-46`; `:63` `SU_FEED_URL`; `:104-107` the Xcode build; the install path `:625-631`; the `Info.plist` URL scheme write), `rt-tray/Info.plist:41-45`, `rt-tray/check-bundle.sh` (`:579` and its other name assertions)
- Test: `scripts/__tests__/brand-env.test.ts`

**Interfaces:**
- Consumes: `bun scripts/brand.ts get`.
- Produces: `source rt-tray/brand-env.sh <prod|dev>` sets `BUNDLE_NAME` (`mattstack` / `mattstack-dev`, no `.app`), `DISPLAY_NAME` (`displayName`, or `devName` for dev), `URL_SCHEMES` (newline list from `allNames`), `SU_FEED_URL`. Exits 1 with `✗ brand: <reason>` when bun or a field is missing.
- `APP_NAME` stays the literal executable name (`mattstack` / `mattstack-dev`), commented as an identity. The Xcode project stays `mattstack.xcodeproj` and its product stays `$APP_NAME.app`; build.sh copies that product to `APP_BUNDLE="$SCRIPT_DIR/$BUNDLE_NAME.app"`, and installs `$BUNDLE_NAME.app`. `Info.plist`'s scheme array becomes `@@URL_SCHEMES@@`, filled the way build.sh already fills `@@DISPLAY_NAME@@`, one `<string>` per scheme. `CFBundleName` in `Info.plist` switches from `@@APP_NAME@@` to `@@DISPLAY_NAME@@`; `CFBundleExecutable` stays `@@APP_NAME@@`. The install block's `pkill`/`pgrep` pattern (`:625-626`) becomes `$BUNDLE_NAME.app/Contents/MacOS/$APP_NAME`.

- [ ] **Step 1: Write the failing test**: `bash -c 'source rt-tray/brand-env.sh dev && printf "%s|%s|%s" "$BUNDLE_NAME" "$DISPLAY_NAME" "$SU_FEED_URL"'` prints `mattstack-dev|mattstack-dev|https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml`; prod `URL_SCHEMES` is `horsey\nmattstack`.
- [ ] **Step 2:** Run `bun test scripts/__tests__/brand-env.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Write `brand-env.sh`; wire `build.sh` and `check-bundle.sh` to it.
- [ ] **Step 4:** Run the test (PASS). Then `bun scripts/build-dev-app.ts --local --yes > <scratchpad>/build-dev-app.log 2>&1` in the background; its last line must start with `✓ staged` (or read `✓ already running this build`), and the staged bundle is `mattstack-dev.app` with executable `mattstack-dev` and `CFBundleURLSchemes` `horsey`, `mattstack`. Do not ask Matt to restart for this check.
- [ ] **Step 5: Commit** `git commit -m "build.sh: bundle name, display name, schemes and feed from the brand"`

---

### Task 6: Workflows read the brand

**Files:**
- Modify: `.github/workflows/release.yml` (the `rt-tray/mattstack.app` paths around lines 281-333, and the asset names), `.github/workflows/checks.yml` (product-name lines; cache keys such as `mattstack-deps` stay)

**Interfaces:** Each job that names the bundle or assets gets a step right after checkout and bun setup: `run: echo "BUNDLE_NAME=$(bun scripts/brand.ts get name)" >> "$GITHUB_ENV"` (and `REPO_SLUG` the same way where used); later steps use `${{ env.BUNDLE_NAME }}`.

- [ ] **Step 1:** List the lines: `git grep -n -i -w mattstack .github/workflows`; classify each as product name or identity in the commit body.
- [ ] **Step 2:** Edit the workflows.
- [ ] **Step 3:** Verify: `actionlint .github/workflows/release.yml .github/workflows/checks.yml` if installed; otherwise `bun -e 'for (const f of [".github/workflows/release.yml",".github/workflows/checks.yml"]) Bun.YAML.parse(await Bun.file(f).text())'`. Expected: no errors.
- [ ] **Step 4: Commit** `git commit -m "workflows read the bundle and asset names from the brand"`

---

### Task 7: The matching rule

**Files:**
- Create: `scripts/lib/brand-names.ts`
- Test: `scripts/__tests__/brand-names.test.ts`

**Interfaces:**
- Produces:
  - `EXCLUDED: readonly RegExp[]`: `~/.mattstack`; `.mattstack` hosts (a `.` before the name); `mattstack:` followed by a letter (skill and tool refs; `mattstack://` is NOT excluded); `@mattstack/`; `mattstack.dev` and subdomains; `MATTSTACK_`; `com.mattstack.`; `mattstack.deck.json`; `mattstack-marketplace`; `mattstack-checks`; `mattstack-bg`; `mattstack-age-key`; `mattstack-signing-key`; `mattstack-notary`; `mattstack-deps`; `mcp__plugin_mattstack_`; `mattstack fork`; `m4ttstack`; asset file names (anything under the asset folder, and `<asset-folder-name>(-[a-z0-9@-]+)?\.(css|svg|png|pen|json)`).
  - `nameHits(line: string, names: readonly string[], owner: string): { name: string; index: number }[]`: case-insensitive; a hit has no letter, digit or `_` on either side; `-` does not end a hit; hits inside an `EXCLUDED` match, or directly after `<owner>/`, are dropped.
  - `repoHits(line: string, repos: readonly string[], owner: string): { repo: string; index: number }[]`: a repo name directly after `<owner>/`, by the same token rule and `EXCLUDED` filter (`m4ttstack/mattstack-marketplace` is not a hit; `m4ttstack/mattstack.git` is).
  - `isGuardedLine(file: string, line: string): boolean`: port of `isCandidateLine` (in code files, comments are skipped, and a line with no quote counts only when it reads as prose).
  - `rewriteNames(text: string, from: string, to: string, owner: string): string` (replaces each name hit, keeping its case pattern: `mattstack` to `newname`, `Mattstack` to `Newname`, `MATTSTACK` to `NEWNAME`) and `rewriteRepo(text: string, from: string, to: string, owner: string): string` (replaces repo hits only).

- [ ] **Step 1: Write the failing tests** (names `["horsey", "mattstack"]`, owner `m4ttstack`):
  - name hits: `"open mattstack"`, `"mattstack-dev.app"`, `"mattstack-1.2.0.zip"`, `"Mattstack is ready"`, `"horsey://open"`, `"mattstack://join"`
  - no name hits: `"~/.mattstack/rt"`, `"board.mattstack"`, `"mattstack:wrap-up"`, `"@mattstack/ui"`, `"docs.mattstack.dev"`, `"MATTSTACK_HOME"`, `"com.mattstack.app"`, `"mattstack-checks"`, `"mattstack-marketplace"`, `"mattstack-age-key"`, `"horsey-menubar.png"`, `"brand/horsey/logos"`, `"mattstackHome()"`, `"MattstackCore"`, `"github.com/m4ttstack/mattstack"`
  - `repoHits("see github.com/m4ttstack/mattstack/releases", ["mattstack"], "m4ttstack")` has one hit; so does `"git clone https://github.com/m4ttstack/mattstack.git"`; `"m4ttstack/mattstack-marketplace"` has none
  - mixed: `rewriteNames("run mattstack, state in ~/.mattstack", "mattstack", "newname", "m4ttstack")` is `"run newname, state in ~/.mattstack"`; `rewriteNames("clone m4ttstack/mattstack to run mattstack", ...)` is `"clone m4ttstack/mattstack to run newname"`; `rewriteRepo` of the same line to `newrepo` is `"clone m4ttstack/newrepo to run mattstack"`
  - `isGuardedLine("lib/x.ts", "// mattstack does X")` is false; `isGuardedLine("lib/x.ts", 'title: "mattstack"')` is true
- [ ] **Step 2:** Run `bun test scripts/__tests__/brand-names.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement, porting `isCandidate`/`isCandidateLine` from the copy guard and generalizing them to a name list. Note its `KEPT_AFTER` keeps `:` followed by `/`; this rule must not.
- [ ] **Step 4:** Run. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "add the brand name matching rule"`

---

### Task 8: The name guard with its baseline

**Files:**
- Create: `scripts/brand-guard/areas.ts`, `scripts/brand-guard/allowlist/<area>.txt`, `scripts/brand-guard/baseline/<area>.txt`
- Create: `scripts/__tests__/no-hardcoded-brand-name.test.ts`
- Delete: `scripts/__tests__/no-single-app-name.test.ts`

**Interfaces:**
- Consumes: `nameHits`, `repoHits`, `isGuardedLine`, `brand`.
- Produces:
  - `PLAIN_MARKDOWN`: every tracked `.md`/`.mdx` (READMEs, `docs/`, `AGENTS.md`, `CLAUDE.md`, `.claude/rules/`, `sites/docs/docs/`, plugin skills and rules) minus, at any depth: history (`**/docs/**/superpowers/**`, `**/.superpowers/**`, `**/CHANGELOG.md`, `**/RELEASE_NOTES.md`) and tests and fixtures (only the test alternatives of the copy guard's `SKIPPED`: `__tests__`, `Tests`, `tests`, `test`, `e2e`, `node_modules`, `*.test.*`, `*.spec.*`, plus `**/fixtures/**`; its `AGENTS.md`, `CLAUDE.md` and `apps/*/docs/` skips are not ported). The docs-mode guard and the rebrand both use exactly this set, and only the `docs` area holds `.md`/`.mdx` (the other areas drop them).
  - `AREAS = ["tray", "setup", "cli", "apps", "packages", "plugins", "scripts", "sites", "docs"]`. Start from the copy guard's `AREA_PATHS`, then: `tray` adds `rt-tray/Info.plist`, `rt-tray/LaunchAgent.plist`, `rt-tray/Package.swift`, `rt-tray/project.yml`, `rt-tray/proxy-helper/**`; `scripts` = `scripts/`, `rt-tray/**/*.sh`, `.github/`, root `package.json`, `.storybook/`; `sites` = `sites/home/`, `sites/docs/` minus `sites/docs/docs/`, `docs/**/*.html`; `plugins` adds `mods/*/src` and skips `plugins/*/hooks/*.js`; `docs` = `PLAIN_MARKDOWN`. Skip `brand/`, `packages/brand/`, tests and fixtures, generated files.
  - Two modes. Code (everything outside `PLAIN_MARKDOWN`): a line fails when `isGuardedLine` and either `nameHits(line, brand.allNames, brand.repo.owner)` or `repoHits(line, brand.allRepoNames, brand.repo.owner)` is non-empty. Docs: a line fails when it has a name hit for any name in `allNames` other than `brand.name`, or a repo hit for a name in `previousRepos`.
  - `remaining(area): Candidate[]` (failing lines minus allowlist minus baseline), `staleBaseline(area)`, `staleAllowlist(area)`.
  - `bun scripts/brand-guard/areas.ts [--area <a>] [--json] [--write-baseline]`.
  - Allowlist line format: `path:trimmed line text`, `#` lines are reasons (the copy guard's format). Baseline format: the same, compared as a multiset, so a second identical line in a file is a new hit.
  - The test: for every area, `remaining`, `staleBaseline` and `staleAllowlist` are empty. Plus the either-name guard's lookup rules (`BUILT`, `CONSTANT`) as their own test case, with those of its allowlist entries that still apply.
  - Generator-owned lines in `project.yml` carry the allowlist reason `generated from the brand by scripts/gen-brand.ts`.

- [ ] **Step 1:** Port the allowlists from `git show origin/horsey-r1-text-sweep:scripts/horsey-copy-allowlist/<area>.txt`, keeping only identity and history entries, each with its `#` reason. Add: `legacyUserAppPath` in `lib/rt-paths.ts` (history: the phase-1 install location), and `apps/gitq/package.json` `repository`/`homepage`/`bugs` (published npm metadata, cannot read the brand).
- [ ] **Step 2:** Write the test and `areas.ts`; run `bun scripts/brand-guard/areas.ts --write-baseline`.
- [ ] **Step 3:** Run `bun test scripts/__tests__/no-hardcoded-brand-name.test.ts`. Expected: PASS. Then prove it bites: add `const x = "mattstack.app";` and `const REPO = "m4ttstack/mattstack";` to `lib/flavor.ts`, rerun, expect FAIL naming both lines; revert.
- [ ] **Step 4:** Record each area's baseline count in the commit body (`wc -l scripts/brand-guard/baseline/*.txt`).
- [ ] **Step 5: Commit** `git commit -m "add the brand name guard with its baseline; fold in the either-name guard"`

---

### Task 9: The rebrand command

**Files:**
- Create: `scripts/rebrand.ts`
- Test: `scripts/__tests__/rebrand.test.ts`

**Interfaces:**
- Consumes: `validateBrandFile`, `rewriteNames`, `rewriteRepo`, `PLAIN_MARKDOWN`, the allowlist reader.
- Produces:
  - `planBrandEdit(file: BrandFile, args: { name?: string; repo?: string }): BrandFile` (pure)
  - `bun scripts/rebrand.ts [<NewName>] [--repo <name>] [--dry-run] [--no-generate] [--root <dir>]`: writes `brand.json`; unless `--no-generate`, runs `gen-brand.ts`, `gen-brand-assets.ts` and `gen-splash-horse.ts`; rewrites `PLAIN_MARKDOWN` (and `sites/home` pages without a build step) with `rewriteNames` and, for `--repo`, `rewriteRepo`, skipping allowlisted lines; prints `changed <n> lines in <m> files` and each skipped line. `--dry-run` writes nothing.

- [ ] **Step 1: Write the failing tests:**
  - `planBrandEdit(LANDING, { name: "Newname" })` gives `name` `newname`, `displayName` `Newname`, `previousNames` `["mattstack"]`, `nextNames` `["horsey"]`.
  - `planBrandEdit(LANDING, { name: "horsey" })` removes `horsey` from `nextNames`.
  - `planBrandEdit(LANDING, { repo: "newrepo" })` gives `repo.name` `newrepo`, `previousRepos` `["mattstack"]`.
  - In a temp git repo (`--root`, `--no-generate`) holding `brand/brand.json`, `README.md` with `Install mattstack to ~/.mattstack from github.com/m4ttstack/mattstack`, and `docs/superpowers/specs/x.md`, `docs/apps/superpowers/y.md` and `packages/p/CHANGELOG.md` each with `mattstack`: `--dry-run` writes nothing; the real run makes the README `Install newname to ~/.mattstack from github.com/m4ttstack/mattstack` and leaves the other three unchanged.
- [ ] **Step 2:** Run `bun test scripts/__tests__/rebrand.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expected: PASS. Then `bun scripts/rebrand.ts Newname --dry-run` on the real tree; expect a change list and a clean `git status`.
- [ ] **Step 5: Commit** `git commit -m "add scripts/rebrand.ts"`

---

### Task 10: The either-name code reads the brand

**Files:**
- Modify (TS): `lib/rt-paths.ts:368-375` (`TRAY_APP_BUNDLE = brand.bundleName("prod")`, `DEV_TRAY_APP_BUNDLE = brand.bundleName("dev")`, `TRAY_APP_BUNDLES = brand.allBundleNames("prod")`, `DEV_TRAY_APP_BUNDLES = brand.allBundleNames("dev")`; `TRAY_APP_NAME`, `DEV_TRAY_APP_NAME` and `legacyUserAppPath` stay literal), `lib/release/app-swap.ts` (`PROD_APP_PATH`, `DEV_APP_PATH`, and the `DEV_APP_ANCHOR` regex at `:28` built from `brand.allDevNames`), `lib/release/dev-app-stage.ts`, `lib/release/dev-publish.ts`, `lib/dev/stages.ts` (`isMattstackRemote` accepts `brand.acceptedRepoNames`), `lib/team/invite-crypto.ts:77` (the accepted link protocols from `brand.allNames`), `lib/flavor.ts`, `commands/flavor.ts`, `commands/daemon.ts` (copy that used `TRAY_APP_NAME` uses `brand.displayName`), `lib/setup/validators/rt-health.ts`
- Modify (Swift): `rt-tray/Sources-core/Flavor/FlavorLaunch.swift` (`prodLinkSuffixes = Brand.allNames.map { "/\($0).app/Contents/MacOS/rt" }`), `rt-tray/Sources-core/Launch/StagedDevApp.swift` (`names = Brand.allDevNames.map { "\($0).app" }`; `writtenPath` uses `Brand.devName`, not `names[1]`), `rt-tray/Sources-core/Launch/AppURLScheme.swift:6` (`all = Brand.allNames`), `rt-tray/Sources-core/Flavor/FlavorHandoff.swift`
- Modify: `scripts/brand-guard/baseline/*.txt` (shrinks)
- Test: the existing rt-paths, `lib/release/__tests__/*`, `lib/dev/__tests__/setup.test.ts` (its `m4ttstack/horsey` cases at `:426-429` stay green), `lib/tray-quit` tests, Swift core checks

**Interfaces:** Consumes `brand` and `Brand`. Exported identifiers keep their names so callers do not change.

- [ ] **Step 1:** Add pinning tests that pass on today's literals:
  - rt-paths: with both `/Applications/horsey.app` and `/Applications/mattstack.app` (fake `exists`), `installedTrayAppPath("prod", exists)` returns the `horsey.app` path; with only `mattstack.app`, that path.
  - `TRAY_APP_NAME === "mattstack"` and `trayAppName("dev") === "mattstack-dev"` (the process name `lib/tray-quit.ts` passes to `pkill -x`).
  - Swift core checks: `StagedDevApp.names == ["horsey-dev.app", "mattstack-dev.app"]`, `StagedDevApp.writtenPath` ends with `/mattstack-dev.app`, `AppURLScheme.all == ["horsey", "mattstack"]`.
- [ ] **Step 2:** Run them. Expected: PASS before the change.
- [ ] **Step 3:** Convert the listed sites. Run `bun scripts/brand-guard/areas.ts --write-baseline`; `git diff --stat scripts/brand-guard/baseline` shows deletions only.
- [ ] **Step 4:** Run `bun test lib/__tests__ lib/release lib/dev lib/team scripts/__tests__/no-hardcoded-brand-name.test.ts` and `swift run mattstack-checks`. Expected: PASS, pinning tests unchanged.
- [ ] **Step 5: Commit** `git commit -m "either-name code reads the brand"`

---

### Tasks 11 to 17: Convert each area

One task per area, in this order: **11 tray** (`rt-tray/Sources*` and the tray area's plist and proxy-helper files), **12 setup** (`lib/setup/`), **13 cli** (`cli.ts`, `commands/`, `lib/`, `packages/rt-client/src/`, `ui/`), **14 apps** (`apps/*`), **15 packages** (`packages/*` except rt-client and glance; glance's lines are identities and go on the allowlist), **16 plugins** (`plugins/*`, `mods/*/src`, `marketplace/`, `extensions/`), **17 scripts** (`scripts/`, `rt-tray/**/*.sh`, leftover workflow lines, root `package.json`, `.storybook/`).

Each task has the same shape:

**Files:** the lines `bun scripts/brand-guard/areas.ts --area <area>` lists from the baseline; `scripts/brand-guard/baseline/<area>.txt` (emptied); `scripts/brand-guard/allowlist/<area>.txt` (identities found along the way, each with a reason); the `package.json` of any app or package that newly depends on `@mattstack/brand`, and that package's `turbo.json` task inputs (add `brand/brand.json`).

**How each line converts:**

| What the line is | It becomes |
|---|---|
| Product name in TS copy | `brand.displayName` (copy) or `brand.name` (file names, URL schemes, ids derived from the name) via `@mattstack/brand` |
| `mattstack://` link built in code | `` `${brand.name}://...` `` (TS) or `"\(Brand.name)://..."` (Swift) |
| Bundle or asset name in TS | `brand.bundleName(flavor)`, `brand.allBundleNames(flavor)`, `brand.assetName(version)` |
| Repo slug or URL in TS | `brand.repoSlug`, `brand.feedUrl`, `` `https://github.com/${brand.repoSlug}` `` |
| Product name in Swift (either target) | `Brand.displayName` / `Brand.name` |
| Product name in a repo shell script | a variable set from `bun scripts/brand.ts get <field>` once at the top |
| Product name in a VM guest script (`rt-tray/vm/run/guest/*.sh`, no repo or bun inside the VM) | an env var or argument the host-side script passes in, set there from `bun scripts/brand.ts get` |
| Identity, publisher name or history the matching rule missed | an allowlist entry with its reason, or a new `EXCLUDED` pattern (with a Task 7 test) when the form recurs |

Generated hook bundles (`plugins/*/hooks/*.js`) are rebuilt from `mods/*/src` with the mod's own build script after its source changes, never edited.

- [ ] **Step 1:** List the area's baseline lines.
- [ ] **Step 2:** Convert them by the table.
- [ ] **Step 3:** `bun scripts/brand-guard/areas.ts --area <area> --write-baseline`; the file is empty at the end of the task (deletions only in any intermediate commit).
- [ ] **Step 4:** Run the guard test and the area's own tests: tray `swift run mattstack-checks`; setup, cli and scripts `bun test` on the directories touched; apps and packages `bun run <app>:test` and `bun run check` for the touched packages; plugins `claude plugin test plugins/<name>` for each plugin touched and `bun run mods:test`. Expected: PASS, with any copy assertion still reading "mattstack".
- [ ] **Step 5: Commit** `git commit -m "<area>: product and repo names read the brand"`

The cli area is the largest (about 1,000 non-comment lines); split its commits by top-level folder (`commands/`, `lib/<subfolder>`) when the diff passes about 800 lines, each commit shrinking the baseline.

---

### Task 18: The sites and the tray label read the brand

**Files:**
- Modify: `sites/docs/docusaurus.config.ts` (title from `brand.displayName`), `sites/docs/src/components/BrandName.tsx` (create: renders `brand.displayName`), the `sites/docs/docs/**/*.mdx` pages that say horsey (`<BrandName />` in prose where the page can use MDX components; plain text "mattstack" elsewhere), `sites/home/index.html`, `sites/home/join/*`, `sites/home/holding/*` (through `sites/home/build.sh` substituting `@@BRAND_NAME@@` from `bun scripts/brand.ts get displayName`, or plain text where a page has no build step), `rt-tray/Sources/AppDelegate.swift:1381` (`Brand.displayName`)
- Modify: `scripts/brand-guard/baseline/{sites,docs}.txt` (emptied)
- Test: `sites/home/pages.test.js` (existing, `node:test`)

- [ ] **Step 1:** Add to `sites/home/pages.test.js`: after `sites/home/build.sh` runs, the built `index.html` has no `horsey` name hit outside asset paths and contains `mattstack`.
- [ ] **Step 2:** Run `bun run --cwd sites/home test`. Expected: FAIL.
- [ ] **Step 3:** Convert. Asset file names (`horsey.css`, logo files) keep their names.
- [ ] **Step 4:** Run `bun run --cwd sites/home test`, the guard test, and `bun run --cwd sites/docs build`. Expected: PASS. Then look: serve both sites on 61xxx ports, open them in Fast Browser, screenshot the docs home and the home page in light and dark, and confirm the name reads "mattstack" with the horse art intact. Put the screenshots in one Human Todos image item for Matt.
- [ ] **Step 5: Commit** `git commit -m "docs and home sites and the menu bar label read the brand"`

---

### Task 19: Retire the baseline and document the brand

**Files:**
- Delete: `scripts/brand-guard/baseline/` and the baseline code path in `areas.ts` (`--write-baseline`, `staleBaseline`)
- Modify: `scripts/__tests__/no-hardcoded-brand-name.test.ts` (no baseline), `AGENTS.md` (a short "Brand" section: the brand file is the only place names live; code reads `@mattstack/brand`, `Brand`, or `scripts/brand.ts get`; a rename is a release that adds the name to `nextNames`, then `bun scripts/rebrand.ts <Name>`)

- [ ] **Step 1:** Confirm every baseline file is empty.
- [ ] **Step 2:** Remove the baseline; update the test.
- [ ] **Step 3:** Run the guard test; `bun scripts/rebrand.ts Newname --dry-run` (expect the change list to hold only `brand.json`, the generated files from Task 3, generated assets, and `PLAIN_MARKDOWN` files, with no hand-written code); and `bun run test:e2e` for the files covering `rt --version --json` and the flavor banner. Expected: PASS.
- [ ] **Step 4: Commit** `git commit -m "brand guard runs without a baseline; document the brand"`
