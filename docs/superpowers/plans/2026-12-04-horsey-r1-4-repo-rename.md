# horsey release 1, plan 4: The Repo Becomes m4ttstack/horsey

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The GitHub repo is renamed `m4ttstack/horsey`; every constant, feed and runner points at it; every Mac's checkout and stored per-repo state move to the new identity through setup; old installs keep finding the feed through GitHub's redirect.

**Architecture:** One PR moves every repo-name constant (writes must not ride a redirect). A setup migration rewrites each indexed checkout's `origin` once GitHub confirms the rename, then reidentifies; the daemon's existing rename detector catches any checkout it missed. The rename itself and its by-hand follow-ups run in one sitting from a runbook (Task 4).

**Tech Stack:** Bun + TypeScript, bash, GitHub Actions, the setup migration framework (`lib/setup/migrations/`).

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("Repo", "Decided 2026-12-04", "Release 1 order"). Plan 1 (`isMattstackRemote` accepts both names) shipped in release A.

## Global Constraints

- New repo: `m4ttstack/horsey`. Neither `m4ttstack/mattstack` nor `m4ttstack/rt` is ever recreated: installed apps reach the Sparkle feed through GitHub's redirect from those names.
- Unchanged repos: `m4ttstack/mattstack-marketplace` (`lib/setup/steps/plugins.ts:55`, `scripts/release/marketplace.sh:30`), herdr, gitq, fast-browser, flock.
- Order: Task 1 merges; Task 4's rename follows in the same sitting; release B is tagged after. Writes under the old name (`lib/release/release-app.ts` POST/PATCH) never run between the rename and Task 1's merge.
- A setup migration changes only this Mac: it never writes the org or team stores (`SHARED_STORE_MIGRATIONS` is frozen). Team `repos.<identity>` sections move through an admin's `rt repos reidentify` (Task 4).
- The worktree pool folder (`gh-m4ttstack-mattstack`) keeps its name; `reidentify` leaves it by design.
- `package.json` `repository`/`homepage`/`bugs` change in source now and reach npm at each package's next publish.
- Targeted tests locally. The Mac runner refuses every job between the rename and its reinstall (Task 4), so push nothing else in that window.

## Review Focus

- A checkout whose `origin` is ssh (`git@github.com:m4ttstack/mattstack.git`): rewritten to the ssh form of the new name, not to https.
- A checkout with a separate push URL (`remote.origin.pushurl`), or a fork whose `origin` is someone else's `mattstack`: the push URL is rewritten too; the fork is left alone.
- Setup running on a Mac before the GitHub rename has happened (a dev build from `main` in the window): the migration sees no redirect, rewrites nothing, and stays pending to retry at the next launch.
- A linked pool worktree of the same repo: its `origin` is the main checkout's config, so it is rewritten once, and the rewrite runs while other sessions use the checkout without touching its working tree.
- Two index entries for the same identity (the main checkout and a second clone): both are rewritten, and reidentify runs once.

---

### Task 1: Every repo-name constant names m4ttstack/horsey

**Files:**
- Modify: `lib/release/release-app.ts:20,58`, `lib/release/update-machine.ts:76`, `lib/release/dev-publish.ts:12`, `lib/release/verify.ts:56`, `lib/dev/dev-app.ts:6`, `lib/dev/setup.ts:13,91`, `lib/dev/tools.ts:21`, `lib/team/invite.ts:88`, `scripts/ci/macos-runner.ts:14`, `scripts/ci/mac-runner/{install,uninstall}.sh` (`REPO=`), `scripts/gen-docs.ts:29`, `scripts/update-docs.ts:20`, `scripts/release/appcast.sh:28`, `scripts/e2e-cleanroom.sh:40`, `scripts/build-dev-app.ts:12,168`, `.github/renovate-global.json5:15,38`, `rt-tray/build.sh:63`, `rt-tray/Info.plist:57`, `rt-tray/project.yml:73`, `rt-tray/check-bundle.sh:578`, `extensions/vscode/*/package.json:10`, `extensions/vscode/rt-context/README.md:5`, and each `packages/*`, `apps/gitq` `package.json` repository field the grep finds
- Modify: `AGENTS.md` ("Release & distribution": the repo is `m4ttstack/horsey`; never recreate `m4ttstack/mattstack` or `m4ttstack/rt`), `docs/release-and-distribution.md` where it names the repo
- Test: `lib/release/__tests__/repo-name.test.ts`, and every test the grep `git grep -l "m4ttstack/mattstack" -- '*__tests__*' '*.test.ts' e2e rt-tray/Tests` lists (about 25 files, among them `lib/setup/__tests__/steps-c.test.ts`, `uninstall.test.ts`, `update-machine.test.ts`, `lib/dev/__tests__/setup.test.ts`, `e2e/tests/release-apps.test.ts:19-23`, `rt-tray/Tests/stub-rt/stub.ts:934`)

**Interfaces:**
- Produces: `RT_REPO = "m4ttstack/horsey"` and the same value in every constant above; `SU_FEED_URL` / `SUFeedURL` `https://github.com/m4ttstack/horsey/releases/latest/download/appcast.xml`.

- [ ] **Step 1: Write the failing test.** `repo-name.test.ts` imports `RT_REPO`, `RELEASE_REPO`, `DEV_RELEASE_REPO` and the exported runner `REPO` and expects each to be `m4ttstack/horsey`; a second case reads the non-TS files above (build.sh, Info.plist, project.yml, check-bundle.sh, the runner shell scripts, appcast.sh, renovate-global.json5) and expects none to contain `m4ttstack/mattstack` outside a comment.
- [ ] **Step 2: Run it to see it fail.** `bun test lib/release/__tests__/repo-name.test.ts`
- [ ] **Step 3: Implement**, and move the tests' fixtures to the new name.
- [ ] **Step 4: Run** the listed tests, `bun test e2e/tests/release-apps.test.ts --preload ./e2e/setup.ts`, `bunx tsc --noEmit -p .`. `git grep -n "m4ttstack/mattstack" -- ':!docs' ':!*.md' ':!*.mdx'` lists only comments, `isMattstackRemote`'s accepted old name, and Task 2's migration.
- [ ] **Step 5: Commit** `repo: every constant names m4ttstack/horsey`

### Task 2: Setup moves each checkout to the new remote

**Files:**
- Create: `lib/setup/migrations/horsey-origin.ts`
- Modify: `lib/setup/migrations/index.ts` (`MIGRATIONS`), `lib/setup/migrations/ids.ts` (`MIGRATION_IDS`), `lib/daemon/rename-detect.ts` (export the redirect check)
- Test: create `lib/setup/__tests__/migration-horsey-origin.test.ts`; `lib/setup/__tests__/migrations-ids.test.ts`

**Interfaces:**
- Consumes: `loadRepoIndexEntries()` (`lib/repo-index.ts:368`); `reidentifyRepo({ from, to, dryRun })` (`lib/repo-reidentify-dispatch.ts`); the GitHub 301 check from `lib/daemon/rename-detect.ts`.
- Produces:
  - `export async function confirmRepoRenamed(from: { owner: string; repo: string }, to: string, fetchImpl?: typeof fetch): Promise<boolean>` in `rename-detect.ts` (the detector's existing `redirect: "manual"` check, now shared).
  - `export function horseyRemote(url: string): string | null` in `horsey-origin.ts`: the same URL with `m4ttstack/mattstack` replaced by `m4ttstack/horsey`, keeping scheme, user, `.git` and trailing slash; null for any URL `isMattstackRemote` rejects or that already names horsey.
  - The migration `{ id: "<yyyy-mm-dd the task is written>-horsey-origin", title: "Move this Mac's mattstack checkouts to the horsey repo", run }`: if no index entry's identity is `github.com/m4ttstack/mattstack`, `skipped`. If `confirmRepoRenamed` is false (no redirect yet, or offline), `partial` with detail "Waiting for the repo rename on GitHub" (reruns next launch). Else, per entry: `git -C <path> remote set-url origin <horseyRemote(origin)>`, and `--push` when `remote.origin.pushurl` is set and matches; then one `reidentifyRepo({ from: "github.com/m4ttstack/mattstack", to: "github.com/m4ttstack/horsey" })`. `done` when every entry moved; `partial` naming the paths that failed.

- [ ] **Step 1: Write the failing tests** for `horseyRemote` (https with and without `.git`, ssh, trailing slash, `someone/mattstack` → null, already horsey → null) and for the migration with injected git, fetch and reidentify seams: no matching entry → `skipped`; no redirect → `partial`, no git or reidentify call; redirect confirmed → `set-url` per entry in its own scheme, push URL rewritten when set, reidentify called once; one entry's `set-url` failing → `partial` naming it, the others still moved. `migrations-ids.test.ts` stays in step.
- [ ] **Step 2: Run them to see them fail.** `bun test lib/setup/__tests__/migration-horsey-origin.test.ts lib/setup/__tests__/migrations-ids.test.ts lib/daemon/__tests__/rename-detect*.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and `bunx tsc --noEmit -p .`**
- [ ] **Step 5: Commit** `setup: move checkouts to the m4ttstack/horsey remote`

### Task 3: The new chat room and the old one

**Files:**
- Modify: none in code. `roomForIdentity` (`lib/chat-room.ts`) already gives `horsey` from the new identity.
- Test: `lib/__tests__/chat-room*.test.ts` gains a case: identity `github.com/m4ttstack/horsey` → room `horsey`.

- [ ] **Step 1: Add the test and run it** (`bun test lib/__tests__/chat-room*.test.ts`); it passes as is, pinning the behavior the spec relies on.
- [ ] **Step 2: Commit** `chat: pin the horsey room for the renamed repo`

### Task 4: The rename sitting (runbook, by hand, Matt present)

Runs right after Task 1's PR merges, before anything else is pushed. Each line is checked off as it is done.

- [ ] Confirm `main` holds Task 1 and plans 2 and 3, and that no release workflow is running.
- [ ] Rename `m4ttstack/mattstack` to `m4ttstack/horsey` in GitHub settings.
- [ ] Prove the redirect: `curl -sI https://github.com/m4ttstack/mattstack/releases/latest/download/appcast.xml` answers 301 toward `m4ttstack/horsey`, and `gh api repos/m4ttstack/mattstack --include` answers 301.
- [ ] Mac runner: on the Mac mini, re-run `scripts/ci/mac-runner/install.sh` from an updated checkout (the installed hook copy still names the old repo and refuses every job). Open a throwaway PR; its Mac jobs run; close it.
- [ ] Renovate: trigger the self-hosted run (`docs/ci.md`); it finds `m4ttstack/horsey` and does not fail on a missing repo.
- [ ] Railway: the switchboard service's connected repo shows `m4ttstack/horsey`; trigger a test deploy and see it go live (`reference_switchboard_railway_deploy`).
- [ ] This Mac: `git -C ~/Documents/GitHub/mattstack remote set-url origin https://github.com/m4ttstack/horsey.git` (check the branch first; the checkout is shared), then `rt repos reidentify github.com/m4ttstack/mattstack github.com/m4ttstack/horsey --dry-run`, read the report, then without `--dry-run`. Team sections move only for stores this Mac's role may write: confirm the claimview team's `repos.github.com/m4ttstack/horsey` section exists in its `settings.team.jsonc` and the org change is published, and have a teammate's Mac (or `rt settings get` against the team scope) see it.
- [ ] `#mattstack`: post that the room is now `#horsey` and sessions join it after their checkout moves.
- [ ] Hand back to the overview's pre-tag gates.
