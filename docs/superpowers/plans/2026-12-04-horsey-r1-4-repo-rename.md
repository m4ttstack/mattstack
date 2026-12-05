# horsey release 1, plan 4: The Repo Becomes m4ttstack/horsey

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The GitHub repo is renamed `m4ttstack/horsey`; every constant, feed, page and runner points at it; every Mac's indexed checkout moves to the new remote through setup and its stored per-repo state follows; old installs keep finding the feed through GitHub's redirect.

**Architecture:** One PR moves every repo-name reference (writes must not ride a redirect) and adds a setup migration that rewrites each indexed checkout's `origin` once GitHub confirms the rename. The migration only changes git config; the daemon's existing rename detector (`lib/daemon/rename-detect.ts`) sees the new origin, confirms the redirect and runs `reidentify`, the same path any renamed repo takes. The PR merges at the start of the rename sitting (Task 4), which runs in one go.

**Tech Stack:** Bun + TypeScript, bash, GitHub Actions, the setup migration framework (`lib/setup/migrations/`), Docusaurus.

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("Repo", "Decided 2026-12-04", "Release 1 order"). Plan 1 (`isMattstackRemote` accepts both names) shipped in release A.

## Global Constraints

- New repo: `m4ttstack/horsey`. Neither `m4ttstack/mattstack` nor `m4ttstack/rt` is ever recreated: installed apps reach the Sparkle feed through GitHub's redirect from those names.
- Unchanged repos: `m4ttstack/mattstack-marketplace` (`lib/setup/steps/plugins.ts:55`, `scripts/release/marketplace.sh:30`), herdr, gitq, fast-browser, flock. `m4ttstack/mattstack` is a prefix of the marketplace's name, so every search in this plan uses `m4ttstack/mattstack(?!-marketplace)` (`git grep -P`, or the same lookahead in a TS regex).
- Plugin and skill edits: load `superpowers:writing-skills` and `mattstack:editing-skills` first, bump each changed plugin's `plugin.json`, and right before the sitting's merge re-merge `main` and set each bumped version one past `main`'s.
- Repo identity's serialized form is `remote:github.com%2Fm4ttstack%2Fmattstack` (the index key, `RepoIndexEntry.repoName`); the raw form is `github.com/m4ttstack/mattstack`. Build either with `serializeIdentity` / the codec, never by hand (`rt:repo-identity`).
- A setup migration changes only this Mac's git config and never writes the org or team stores itself (setup runs it with shared-store writes refused). So it never calls `reidentify` or the daemon. The daemon's rename detector, which the new `origin` sets off, is the spec's mover for stored state, as for any renamed repo: its `reidentify` moves this Mac's stores, and a team `repos.<identity>` section only on a Mac whose role owns that team's store (a member's Mac reports it `skipped`, not its to change). The spec's rule is that team sections move through an admin's `rt repos reidentify` in the rename sitting (Task 4); an admin's detector getting there first is the same move, and Task 4's run then reports nothing left.
- Historical records keep the old name: `docs/superpowers/**` and `plugins/mattstack/docs/superpowers/**` (pathspec `':(exclude,glob)**/docs/superpowers/**'`, which matches the top-level folder too). Every other reference moves.
- The worktree pool folder (`gh-m4ttstack-mattstack`) keeps its name; `reidentify` leaves it by design.
- `package.json` `repository`/`homepage`/`bugs` change in source now and reach npm at each package's next publish.
- Source-reading tests are guards: `scripts/__tests__/no-*.test.ts` (`.claude/rules/ci-and-tests.md`).
- Targeted tests locally. The Mac runner refuses every job between the rename and its reinstall, and Renovate fails while its config names a missing repo, so the PR's merge and the rename happen in one sitting.

## Review Focus

- A checkout whose `origin` is ssh (`git@github.com:m4ttstack/mattstack.git`): rewritten to the ssh form of the new name, not https.
- A checkout with `remote.origin.pushurl` set: the push URL is rewritten too; a fork whose `origin` is someone else's `mattstack` is left alone.
- Setup running before the GitHub rename (a dev build from `main` while the PR is merged but the sitting not done): the migration sees no redirect, rewrites nothing, and stays pending to retry next launch.
- A linked pool worktree of the indexed checkout: it shares the main checkout's config, so one rewrite covers it, and the rewrite never touches a working tree other sessions use.
- A clone that is not in the repo index: nothing rewrites it; it keeps working through GitHub's redirect and keeps its old identity until its owner changes its origin (the daemon then re-keys it).

---

### Task 1: Every repo-name reference names m4ttstack/horsey

**Files:**
- Modify (code): `lib/release/release-app.ts:20,58`, `lib/release/update-machine.ts:76`, `lib/release/dev-publish.ts:12` (export it as `DEV_PUBLISH_REPO`), `lib/release/verify.ts:56` (export `GH_REPO`), `lib/dev/dev-app.ts:6`, `lib/dev/setup.ts:13,91`, `lib/dev/tools.ts:21`, `lib/team/invite.ts:88`, `scripts/ci/macos-runner.ts:14`, `scripts/ci/mac-runner/{install,uninstall}.sh` (`REPO=`), `scripts/gen-docs.ts:29`, `scripts/update-docs.ts:20`, `scripts/release/appcast.sh:28`, `scripts/e2e-cleanroom.sh:40`, `scripts/build-dev-app.ts:12,168`, `.github/renovate-global.json5:15,38`, `rt-tray/build.sh:63`, `rt-tray/Info.plist:57`, `rt-tray/project.yml:73`, `rt-tray/check-bundle.sh:578`, `rt-tray/Sources/DevBuildWatcher.swift:29` with `rt-tray/Sources-core/Services/RebuildSources.swift:48` (`sources(from:repoNames:)` takes a list; the watcher passes the horsey form, then the mattstack form, since the index re-keys a little after setup runs), `extensions/vscode/*/package.json:10`, and each `packages/*`, `apps/gitq` `package.json` repository field
- Modify (sites): `sites/home/index.html:519,523,564,813,852` (`resolveLatest("m4ttstack/horsey", …)`), `sites/home/join/app.js:47,59`, `sites/home/join/index.html:127`, `sites/docs/docusaurus.config.ts:41,57-59,66-67`
- Modify (prose): every `.md`/`.mdx` that `git grep -lP 'm4ttstack/mattstack(?!-marketplace)' -- '*.md' '*.mdx' ':(exclude,glob)**/docs/superpowers/**' ':!RELEASE_NOTES.md'` lists, except the generated pages under `sites/docs/docs/rt/reference/` (their links come from `scripts/gen-docs.ts`; regenerate with `bun run docs:gen`, then `bun run docs:check`, never hand-edit them). Past release notes in `RELEASE_NOTES.md` keep their links (GitHub redirects them). The list: (README.md, CONTRIBUTING.md, AGENTS.md, docs/ci.md, docs/release-and-distribution.md, plugins and skills READMEs and SKILL files, the docs-site pages, extensions' READMEs). AGENTS.md "Release & distribution" says the repo is `m4ttstack/horsey` and never to recreate `m4ttstack/mattstack` or `m4ttstack/rt`.
- Test: modify `lib/release/__tests__/repo-name.test.ts`; create `scripts/__tests__/no-old-repo-name.test.ts`; update every test `git grep -lP 'm4ttstack/mattstack(?!-marketplace)' -- '*__tests__*' '*.test.ts' e2e rt-tray/Tests` lists (among them `uninstall.test.ts`, `update-machine.test.ts`, `lib/dev/__tests__/setup.test.ts`, `e2e/tests/release-apps.test.ts:19-23`, `rt-tray/Tests/stub-rt/stub.ts:934`), and `rt-tray/Tests/MattstackCoreChecks/RebuildSourcesChecks.swift`

**Interfaces:**
- Produces: `RT_REPO`, `RELEASE_REPO`, `DEV_RELEASE_REPO`, `DEV_PUBLISH_REPO`, `GH_REPO`, the runner's `REPO` all `"m4ttstack/horsey"`; `SUFeedURL` `https://github.com/m4ttstack/horsey/releases/latest/download/appcast.xml`.

- [ ] **Step 1: Write the failing tests.** `repo-name.test.ts` expects each constant above to be `m4ttstack/horsey`, and the marketplace source in `lib/setup/steps/plugins.ts` still to name `m4ttstack/mattstack-marketplace`. `RebuildSourcesChecks`: rows under either identity are found. `no-old-repo-name.test.ts` runs `git grep -nP 'm4ttstack/mattstack(?!-marketplace)|m4ttstack%2Fmattstack(?!-marketplace)'` and fails on any hit outside: `docs/superpowers/**`, `plugins/mattstack/docs/superpowers/**`, `RELEASE_NOTES.md`, `lib/dev/stages.ts` (`isMattstackRemote`'s accepted old name) and its cases in `lib/dev/__tests__/setup.test.ts`, the either-identity rows in `RebuildSourcesChecks.swift`, Task 2's migration and its test, `DevBuildWatcher.swift`'s fallback, comments that explain the redirect, and the never-recreate warning (the AGENTS.md "Release & distribution" line that names `m4ttstack/mattstack` as a name never recreated, matched by file and the phrase `never recreated`, so the guard keeps the warning and still catches any other AGENTS.md hit).
- [ ] **Step 2: Run them to see them fail.** `bun test lib/release/__tests__/repo-name.test.ts scripts/__tests__/no-old-repo-name.test.ts`
- [ ] **Step 3: Implement**, moving the tests' fixtures to the new name.
- [ ] **Step 4: Run** the listed tests, `bun test e2e/tests/release-apps.test.ts --preload ./e2e/setup.ts`, `bunx tsc --noEmit -p .`, `cd rt-tray && swift build && swift run mattstack-checks RebuildSources`, `rt skills check`, `bun run docs:build`.
- [ ] **Step 5: Commit** `repo: every reference names m4ttstack/horsey`

### Task 2: Setup moves each indexed checkout to the new remote

**Files:**
- Create: `lib/setup/migrations/horsey-origin.ts`
- Modify: `lib/setup/migrations/index.ts` (`MIGRATIONS`), `lib/setup/migrations/ids.ts` (`MIGRATION_IDS`), `lib/daemon/rename-detect.ts` (export the redirect check; keep a pending record for a re-key that did not complete)
- Test: create `lib/setup/__tests__/migration-horsey-origin.test.ts`; `lib/setup/__tests__/migrations-ids.test.ts`; `lib/daemon/__tests__/rename-detect*.test.ts`

**Interfaces:**
- Consumes: `loadRepoIndexEntries()` (`lib/repo-index.ts:388`, entries `{ repoName, path, updatedAt }` with `repoName` serialized); `serializeIdentity` (`lib/settings/identity.ts`).
- Produces:
  - `export async function confirmRepoRenamed(from: { owner: string; repo: string }, to: string, fetchImpl?: typeof fetch): Promise<boolean>` in `rename-detect.ts`: the detector's existing `redirect: "manual"` 301 check, now shared by both.
  - `export function horseyRemote(url: string): string | null`: the URL with `m4ttstack/mattstack` replaced by `m4ttstack/horsey`, keeping scheme, user, `.git` and trailing slash; null for any URL `isMattstackRemote` rejects or that already names horsey.
  - The migration `{ id: "<yyyy-mm-dd the task is written>-horsey-origin", title: "Move this Mac's mattstack checkouts to the horsey repo", run }`:
    - No entry whose `repoName` equals `serializeIdentity` of `github.com/m4ttstack/mattstack`: `skipped`.
    - `confirmRepoRenamed` false (no redirect yet, or offline): `partial`, detail "Waiting for the repo rename on GitHub".
    - Else, for that entry's path, in this order: first `git -C <path> remote set-url --push origin <horseyRemote(pushurl)>` when `remote.origin.pushurl` is set and names the old repo, then `git -C <path> remote set-url origin <horseyRemote(origin)>`: `done`, detail "Moved <path> to m4ttstack/horsey; rt re-keys it shortly". A failed `set-url`: `partial` naming the path, and it stops there. The push URL goes first because the `origin` change is what lets the daemon re-key the index entry; once it has, a rerun finds no old entry and skips, so a push URL left behind would never be retried. A push URL changed with `origin` still old is retried whole next launch (`horseyRemote` of an already-horsey push URL is null, so that half is a no-op).
  - No call to `reidentify` or the daemon.
  - The detector's pending record: `reidentify` moves the index key first, so a later store that comes back `refused` (`ok: false`) would otherwise be orphaned, since the next pass finds the entry already under the new key and sees no rename. When `reidentify` does not complete, the detector stores `{ from, to }` (one kv entry per `from`, in the daemon's kv store), retries `reidentify(from, to)` for each pending record on every pass (moved stores report `none` or `already`, so a retry only touches what is left), and clears the record only once `reidentify` returns `ok: true`. A `skipped` team store (not this Mac's to change) does not fail `ok`, so it never holds a record.

- [ ] **Step 1: Write the failing tests** for `horseyRemote` (https with and without `.git`, ssh, trailing slash, `someone/mattstack` → null, already horsey → null) and for the migration with injected git and fetch seams and an index holding the serialized key: no matching entry → `skipped`; no redirect → `partial`, no git call; redirect confirmed → `set-url` in the origin's own scheme, the push URL too when set and before `origin`; a failing push `set-url` → `partial` naming the path with `origin` untouched; a failing `origin` `set-url` → `partial` naming the path; no reidentify seam exists to call. `migrations-ids.test.ts` stays in step. For the detector: a `reidentify` returning `ok: false` leaves a pending record; the next pass retries it even though the index entry already carries the new key; an `ok: true` retry clears it; an `ok: true` first run writes none.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/setup/__tests__/migration-horsey-origin.test.ts lib/setup/__tests__/migrations-ids.test.ts lib/daemon/__tests__/rename-detect*.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and `bunx tsc --noEmit -p .`**
- [ ] **Step 5: Commit** `setup: move the indexed checkout to the m4ttstack/horsey remote`

### Task 3: Pin the new chat room

**Files:**
- Test: `lib/__tests__/chat-room*.test.ts`

- [ ] **Step 1: Add a case**: identity `github.com/m4ttstack/horsey` → `roomForIdentity` gives `horsey`. Run `bun test lib/__tests__/chat-room*.test.ts`; it passes as is, pinning what the spec relies on.
- [ ] **Step 2: Commit** `chat: pin the horsey room for the renamed repo`

### Task 4: The rename sitting (runbook, by hand, Matt present)

Tasks 1 to 3 are one PR. It merges at the start of this sitting, and nothing else is pushed until the sitting ends.

- [ ] Re-merge `main` into the PR, set each bumped `plugin.json` one past `main`'s, wait for green. Confirm `main` holds plans 2 and 3 and no release workflow is running. Merge it (`mr_merge`, Matt confirms).
- [ ] Rename `m4ttstack/mattstack` to `m4ttstack/horsey` in GitHub settings.
- [ ] Prove the redirect: `curl -sI https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml` answers 301 toward `m4ttstack/horsey`; `gh api repos/m4ttstack/mattstack --include` answers 301.
- [ ] Mac runner: on the Mac mini, re-run `scripts/ci/mac-runner/install.sh` from an updated checkout (the installed hook copy still names the old repo and refuses every job). Open a throwaway PR; its Mac jobs run; close it.
- [ ] Renovate: trigger the self-hosted run (`docs/ci.md`); it finds `m4ttstack/horsey` and does not fail on a missing repo.
- [ ] Railway: the switchboard service's connected repo shows `m4ttstack/horsey`; trigger a test deploy and see it go live.
- [ ] This Mac: `rt repos` gives the indexed checkout's path (here `~/Documents/GitHub/repo-tools`); check its branch (`git -C <path> branch --show-current`; the checkout is shared), then `git -C <path> remote set-url origin https://github.com/m4ttstack/horsey.git`. Run `rt repos reidentify github.com/m4ttstack/mattstack github.com/m4ttstack/horsey --dry-run`, read the report, then run it without `--dry-run`. The daemon's detector may already have re-keyed after the `set-url`; a report with nothing left to move under the old identity means that, not a failure. This is an admin's Mac, so its re-key also moves the team `repos.<identity>` sections its role may write: confirm the work team's `settings.team.jsonc` now holds `repos.github.com/m4ttstack/horsey`, that the org change is published, and that a teammate's Mac (or `rt settings get` at team scope) sees it.
- [ ] `#mattstack`: post that the room is now `#horsey`, and sessions join it once their checkout moves.
- [ ] The history-purge GitHub Support ticket (`project_mattstack_history_purge_pending`): add a note that the repo is now `m4ttstack/horsey`.
- [ ] Hand back to the overview's pre-tag gates.
