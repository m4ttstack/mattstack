---
paths:
  - "scripts/ci/**"
  - ".github/workflows/checks.yml"
  - "test-timings.json"
  - "lib/__tests__/no-*.test.ts"
  - "commands/__tests__/no-*.test.ts"
  - "scripts/__tests__/no-*.test.ts"
  - "e2e/**"
---

# CI shards and test scope

CI runs the unit suite as three ubuntu shards, each runner taking two
halves of its shard in parallel (`bun test --shard=i/6
--timings=test-timings.json`, balanced by the committed timings file,
which the Timings workflow regenerates). The tests in
`scripts/ci/macos-only-tests.txt` run in `unit-macos` instead, and
`nightly-macos.yml` runs the whole suite on macOS, plus `deck-macos`,
`deck-dom` and `tray-compile`, which the merge queue runs only when the
batch's diff reaches them (`jobsFor` in `test-scope.ts`). A new test that fails
on ubuntu goes on that list only if it cannot pass there: one that names a
Mac path, identity or tool gets made portable (`docs/ci.md`, "Tests that
need a Mac"). Two bun processes share a runner safely because the preload keys
HOME, the socket dir and tmp by pid; a test that binds a fixed port or
path outside them will flake under this and must be fixed, not serialized.
Each process still runs many files, so a test that leaves HOME, an env var
or module state behind fails a later file only when a shard happens to pair
them. `scripts/ci/test-scope.ts` decides a PR's scope from its diff, for
the shards and for every path-gated job (`go`, `deck-macos`, `deck-dom`, `tray-compile`, `e2e-tests`,
`glitter-pty`, `website`, the plugin jobs); `docs/ci.md` has the table.
Its "The unit shards' modes" section says which diffs skip the shards,
which run `--changed=HEAD^1` and which run the full suite. Whenever the shards
do not run in full, the ubuntu `guards` job runs every `no-*.test.ts`
guard in the unit directories.
Any other test that spawns
`cli.ts` or reads source as text is not selected by `--changed`, so it
must be named `no-*` to run on a PR at all; an un-prefixed one only runs
in the merge queue's full run, so a TypeScript-only PR can go green and
then fail to land. When
the shards' printed wall times drift more than a minute apart, refresh
the timings file by running the Timings workflow
(`gh workflow run timings.yml`) and committing its artifact;
`bun run test:timings` on a laptop produces a laptop-balanced file,
which is not the same thing.

`scripts/ci/local-check.ts` is mattstack's `rt.check` command, the pre-push
check `rt check` and `git_push` run. It asks `test-scope.ts` what a PR with
the diff `RT_CHECK_BASE..RT_CHECK_HEAD` would run, then runs `--changed` over
the unit directories in `cores / 2` processes (at most six) and the `extra`
tests in a separate call, as the `unit` job does; a `skip` runs nothing. A
`full` decision runs what the diff reaches without the files that each force
full, and names those in the summary's `leftToCi`: CI runs the full suite for
them. Only `RT_CHECK_FULL=1` builds `packages/rt-client` and runs the whole
suite. Stdout carries
only the last-line JSON summary (`mode: "error"` when it throws before running), so anything printed there by a change to
this script breaks `rt check`. It reads bun's `N pass` / `N fail` lines, each
`(fail)` line's test name and the file header before it, so keep `parseTestOutput` in step with
bun's output on a bun bump (a file that fails to load has no `(fail)` line, only `# Unhandled error between tests`). Its status is the pusher's attestation; the merge
queue still lands the tree.

`scripts/ci/macos-runner.ts` routes macOS jobs and is also the rule the Mac
runner's hook enforces, from a copy `scripts/ci/mac-runner/install.sh` installs.
A new macOS job in `checks.yml` or `e2e.yml` takes its `runs-on` from
`macos_runner`, and a change to the rule needs the installer rerun (`docs/ci.md`,
"The Mac runner"). Two jobs are pinned to `macos-latest` instead:
`tray-compile`, because the Intel mini cannot run the Xcode the tray needs,
and `deck-dom`, because Playwright's Chromium dies on the mini with SIGILL.
