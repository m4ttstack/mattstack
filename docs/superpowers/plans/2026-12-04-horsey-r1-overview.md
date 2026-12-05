# horsey release 1: overview and order

**Spec:** `docs/superpowers/specs/2026-12-03-horsey-rename-design.md` ("Release 1: brand and app"), with its inventory `docs/superpowers/specs/2026-12-04-horsey-rename-inventory.md`.

Release 1 is two app releases. The first (release A) teaches every install to find the app under either filename and to open `horsey://` links. The second (release B) renames the app, sweeps the text and moves the repo. Four plans carry the code; the window and setup visuals are live sessions with Matt, never a plan.

| Plan | File | Ships in |
|---|---|---|
| 1. Either name | `2026-12-04-horsey-r1-1-either-name.md` | release A |
| 2. The app becomes horsey.app | `2026-12-04-horsey-r1-2-app-rename.md` | release B |
| 3. The text sweep | `2026-12-04-horsey-r1-3-text-sweep.md` | release B |
| 4. The repo becomes m4ttstack/horsey | `2026-12-04-horsey-r1-4-repo-rename.md` | release B |

Each plan executes Native with reviews (`superpowers:executing-plans`, Native with reviews variant) in its own worktree off `main`, and lands as one PR. Plans 1 to 3 merge when ready; plan 4's PR merges only at the start of its rename sitting (step 5).

## Order

1. **Merge PR #1324** (`horsey-rename-spec`) into `main`. Until then a release's `docs:deploy` and a site deploy from `main` put the mattstack site and docs back. Matt confirms the merge.
2. **Plan 1**, then cut **release A** with `rt:release`. Nothing renames in it: it only reads both names and registers `horsey://`.
3. Release B sets `rt-tray/sparkle-minimum-update` to the latest release when B is cut (A or later; `rt:release` requires the minimum to equal `releases/latest`) (`docs/release-and-distribution.md`, "Requiring an intermediate update"), so every Mac passes through release A before it can take B. Plans 2 to 4 can start as soon as release A is out.
4. **Plans 2 and 3** and the **live UI sessions** (below) merge in any order. `main` now builds `horsey.app`; the dev bridge (plan 2, Task 3) keeps old dev apps updating. **Release freeze:** from plan 2's merge until release B, no release is cut from `main` (it would ship the rename without plan 4 and the gates); a needed fix ships as `rt:release`'s "A patch release from a release branch", cut before plan 2's merge.
5. **Plan 4**: its PR (Tasks 1 to 3) merges at the start of the rename sitting (its Task 4), which runs in one go: merge, rename on GitHub, Mac runner, Renovate, Railway, this Mac's checkout and the team settings.
6. **Pre-tag gates** for release B, all by hand, all must pass. First dispatch `release.yml` for a notarized release B candidate (the quarantined gate refuses an ad-hoc build):
   - The VM walkthrough's update leg from the last released `mattstack-<version>.dmg` to the built `horsey-<version>.zip` feed (plan 2, Task 9) ends with `/Applications/horsey.app`, no `mattstack.app`, and no dangling `~/.local/bin` link. Run it once on a rehearsal build as soon as plan 2 merges, too, so a failure surfaces early.
   - In the same VM session, `--quarantined-rename`: the release B build copied out as a quarantined `~/Downloads/mattstack.app` stays `mattstack.app` on its translocated launch, and becomes `/Applications/horsey.app` once moved into `/Applications` and opened.
   - `rt release preflight` passes its new horsey-site row (plan 2, Task 10).
7. Cut **release B** with `rt:release`. Its dev build is published by hand (`dev-publish` needs an unlocked Mac) under the bridge's old names.

## Live UI sessions (not plans)

Built with Matt looking, mocked in pen.dev first, per the spec and `feedback_ui_tasks_light_ceremony`:

- The window splash (spec, "Window splash"), both flavors, with the dev badge.
- The setup window's colours, the Ready screen horse, the progress-bar rider and the title-bar heads (spec, "Setup window colors"). Snapshot baselines are re-recorded after Matt signs off.
- The worktree panel accent and the dev pill (same section).

They need nothing from plans 1 to 4 and can run any time before release B is tagged.

## Done already, outside these plans

- The other-repos audit (spec, "Other repos"): nothing outside this repo finds the app by name, so release A needs no fixes elsewhere. fast-browser's `doctor` text follows at its own pace.
- The brand assets, the home site and docs rebrand, and stable's icon set, on PR #1324. The rest of flock becoming stable (its icon, name, menus and the ram) is the flock repo's, on its own schedule.

## Carried to release 2

- The dev bridge ends: dev builds publish as `horsey-dev-<version>.zip` holding `horsey-dev.app`, once every dev app has run a release B build.
- Printing `horsey://` instead of `mattstack://` (spec, "Local URLs and URL scheme").
