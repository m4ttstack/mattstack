# rt release: publish and finish

This is a stage of the rt:release skill; the `How every gate asks` section of its SKILL.md
applies to every gate here. Every `rt release ...` command here runs on Bash: no `rt release`
leaf is agent-safe, so `rt_verb` refuses them.

Verify what release.yml published, deploy the docs site, bring this machine onto the release, and close
a team pack sync held on it.

Verify reports rows, not a status; `Verify status?` reads them. Every row ok reads as `released`;
only pending rows (the rest ok) read as `pending`; any stale row reads as `failed run`,
`draft left behind` or `missing assets` by its detail, and a stale row none of those name (a
release marked prerelease, a release body that does not match the committed notes, or
releases/latest resolving another tag past the propagation window) reads as `release state
wrong`. An `error` row (verify could not check,
for example "rt could not reach GitHub") takes the `pending, or an error row other than the run
row` edge: verify reruns through `Verify reruns = 4?`. A run row that errors with "no release.yml
run found for a tag push" is confirmed first (`A tag-push run for <tag> listed?`).

```dot
digraph publish_and_finish {
    rankdir=TB;

    "Held: release paused, resume point named" [shape=doublecircle];
    "Handed back to Matt" [shape=doublecircle];
    "Released and this machine updated" [shape=doublecircle style=filled fillcolor=lightgreen];
    "Trigger: the tag is pushed" [shape=ellipse];
    "rt release verify <tag> --json" [shape=plaintext];
    "Verify status?" [shape=diamond];
    "Verify reruns = 4?" [shape=diamond];
    "gh run list --workflow release.yml --event push --branch <tag> --json databaseId,headBranch,status,conclusion" [shape=plaintext];
    "A tag-push run for <tag> listed?" [shape=diamond];
    "rt release verify <tag> --json, rerun after the wait" [shape=plaintext];
    "Publish run failure cause?" [shape=diamond];
    "Publish outside reruns = 6?" [shape=diamond];
    "Outside failure inside Create Release?" [shape=diamond];
    "Off-script gate: publish outside failure persists" [shape=box];
    "Publish outside failure persists: gate rounds = 2?" [shape=diamond];
    "gh release delete <tag>" [shape=plaintext];
    "gh run rerun <run-id> --failed, after the delete" [shape=plaintext];
    "gh run rerun <run-id> --failed, an outside cause before Create Release" [shape=plaintext];
    "Draft flips = 1?" [shape=diamond];
    "gh release edit <tag> --draft=false" [shape=plaintext];
    "STOP: CI owns the release object; rerun verify instead" [shape=octagon style=filled fillcolor=red fontcolor=white];
    "bash scripts/deploy-docs.sh" [shape=plaintext];
    "Docs deploy result?" [shape=diamond];
    "Docs deploy attempts = 2?" [shape=diamond];
    "bash scripts/deploy-docs.sh, retried once" [shape=plaintext];
    "bun run docs:smoke" [shape=plaintext];
    "Docs smoke result?" [shape=diamond];
    "rt release update-machine --plan --json" [shape=plaintext];
    "Gate: approve the update-machine legs" [shape=box];
    "Update-machine plan answer?" [shape=diamond];
    "STOP: --yes runs only after Matt approves the plan" [shape=octagon style=filled fillcolor=red fontcolor=white];
    "rt release update-machine --yes --json" [shape=plaintext];
    "Update-machine summary?" [shape=diamond];
    "STOP: never switch the shared checkout's branch" [shape=octagon style=filled fillcolor=red fontcolor=white];
    "Update-machine runs = 2?" [shape=diamond];
    "Fix what the halted leg names" [shape=box];
    "rt release update-machine --yes --json, rerun after the fix" [shape=plaintext];
    "Off-script gate: assets missing" [shape=box];
    "Assets missing: gate rounds = 2?" [shape=diamond];
    "Off-script gate: release state wrong after publish" [shape=box];
    "Release state wrong after publish: gate rounds = 2?" [shape=diamond];
    "Off-script gate: publish still pending" [shape=box];
    "Publish still pending: gate rounds = 2?" [shape=diamond];
    "Off-script gate: publish run failed another way" [shape=box];
    "Publish run failed another way: gate rounds = 2?" [shape=diamond];
    "Off-script gate: draft will not publish" [shape=box];
    "Draft will not publish: gate rounds = 2?" [shape=diamond];
    "Off-script gate: docs site setup missing" [shape=box];
    "Docs site setup missing: gate rounds = 2?" [shape=diamond];
    "Off-script gate: docs site deploy failing" [shape=box];
    "Docs site deploy failing: gate rounds = 2?" [shape=diamond];
    "Off-script gate: shared checkout off main" [shape=box];
    "Shared checkout off main: gate rounds = 2?" [shape=diamond];
    "Off-script gate: update-machine leg halted" [shape=box];
    "Update-machine leg halted: gate rounds = 2?" [shape=diamond];
    "Is a team pack sync held on this release?" [shape=diamond];
    "Gate: have the team's members updated to <tag>?" [shape=box];
    "rt_verb {args: [\"skills\", \"sync\", \"--pack\", \"<pack>\", \"--json\"]}" [shape=plaintext];
    "Pack sync result?" [shape=diamond];
    "Off-script gate: held pack sync refused" [shape=box];
    "Held pack sync refused: gate rounds = 2?" [shape=diamond];

    "Trigger: the tag is pushed" -> "rt release verify <tag> --json";
    "rt release verify <tag> --json" -> "Verify status?";
    "rt release verify <tag> --json, rerun after the wait" -> "Verify status?";
    "Verify status?" -> "bash scripts/deploy-docs.sh" [label="released"];
    "Verify status?" -> "Verify reruns = 4?" [label="pending, or an error row other than the run row"];
    "Verify status?" -> "gh run list --workflow release.yml --event push --branch <tag> --json databaseId,headBranch,status,conclusion" [label="the run row errors: no release.yml run found"];
    "gh run list --workflow release.yml --event push --branch <tag> --json databaseId,headBranch,status,conclusion" -> "A tag-push run for <tag> listed?";
    "A tag-push run for <tag> listed?" -> "Verify reruns = 4?" [label="yes: verify misread it, rerun from the source checkout"];
    "A tag-push run for <tag> listed?" -> "Verify reruns = 4?" [label="no: not started yet"];
    "Verify status?" -> "Publish run failure cause?" [label="failed run"];
    "Verify status?" -> "Draft flips = 1?" [label="draft left behind"];
    "Off-script gate: assets missing" -> "rt release verify <tag> --json, rerun after the wait" [label="take: Matt hand-completed them with rt:mattstack-release"];
    "Off-script gate: assets missing" -> "Assets missing: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: assets missing" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: assets missing" -> "Handed back to Matt" [label="hand back"];
    "Assets missing: gate rounds = 2?" -> "rt release verify <tag> --json, rerun after the wait" [label="no: retry"];
    "Assets missing: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Verify status?" -> "Off-script gate: assets missing" [label="missing assets"];
    "Off-script gate: release state wrong after publish" -> "bash scripts/deploy-docs.sh" [label="take: Matt rules the release right as it stands"];
    "Off-script gate: release state wrong after publish" -> "Release state wrong after publish: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: release state wrong after publish" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: release state wrong after publish" -> "Handed back to Matt" [label="hand back"];
    "Release state wrong after publish: gate rounds = 2?" -> "rt release verify <tag> --json, rerun after the wait" [label="no: retry"];
    "Release state wrong after publish: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Verify status?" -> "Off-script gate: release state wrong after publish" [label="release state wrong"];
    "Verify status?" -> "STOP: CI owns the release object; rerun verify instead" [label="tempted to create the release or edit its notes by hand"];
    "STOP: CI owns the release object; rerun verify instead" -> "rt release verify <tag> --json, rerun after the wait";
    "Verify reruns = 4?" -> "rt release verify <tag> --json, rerun after the wait" [label="no"];
    "Off-script gate: publish still pending" -> "bash scripts/deploy-docs.sh" [label="take: Matt confirms the release is live"];
    "Off-script gate: publish still pending" -> "Publish still pending: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: publish still pending" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: publish still pending" -> "Handed back to Matt" [label="hand back"];
    "Publish still pending: gate rounds = 2?" -> "rt release verify <tag> --json, rerun after the wait" [label="no: retry"];
    "Publish still pending: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Verify reruns = 4?" -> "Off-script gate: publish still pending" [label="yes: budget spent"];
    "Publish run failure cause?" -> "Publish outside reruns = 6?" [label="outside: Apple, notary, CloudKit, network, runner or the asset-upload 500"];
    "Publish outside reruns = 6?" -> "Outside failure inside Create Release?" [label="no"];
    "Publish outside reruns = 6?" -> "Off-script gate: publish outside failure persists" [label="yes: budget spent"];
    "Outside failure inside Create Release?" -> "gh release delete <tag>" [label="yes: the asset-upload 500, or a runner or network loss mid-upload"];
    "Outside failure inside Create Release?" -> "gh run rerun <run-id> --failed, an outside cause before Create Release" [label="no: an earlier step, no release made"];
    "Off-script gate: publish outside failure persists" -> "rt release verify <tag> --json, rerun after the wait" [label="take: Matt recovered the run by hand"];
    "Off-script gate: publish outside failure persists" -> "Publish outside failure persists: gate rounds = 2?" [label="iterate: the service is back"];
    "Off-script gate: publish outside failure persists" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: publish outside failure persists" -> "Handed back to Matt" [label="hand back"];
    "Publish outside failure persists: gate rounds = 2?" -> "Outside failure inside Create Release?" [label="no: retry"];
    "Publish outside failure persists: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "gh run rerun <run-id> --failed, an outside cause before Create Release" -> "rt release verify <tag> --json, rerun after the wait";
    "Off-script gate: publish run failed another way" -> "rt release verify <tag> --json, rerun after the wait" [label="take: Matt recovered the run by hand"];
    "Off-script gate: publish run failed another way" -> "Publish run failed another way: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: publish run failed another way" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: publish run failed another way" -> "Handed back to Matt" [label="hand back"];
    "Publish run failed another way: gate rounds = 2?" -> "rt release verify <tag> --json, rerun after the wait" [label="no: retry"];
    "Publish run failed another way: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Publish run failure cause?" -> "Off-script gate: publish run failed another way" [label="ours: our code or config, or unclear"];
    "gh release delete <tag>" -> "gh run rerun <run-id> --failed, after the delete";
    "gh run rerun <run-id> --failed, after the delete" -> "rt release verify <tag> --json, rerun after the wait";
    "Draft flips = 1?" -> "gh release edit <tag> --draft=false" [label="no"];
    "gh release edit <tag> --draft=false" -> "rt release verify <tag> --json, rerun after the wait";
    "Off-script gate: draft will not publish" -> "rt release verify <tag> --json, rerun after the wait" [label="take: Matt published the draft himself"];
    "Off-script gate: draft will not publish" -> "Draft will not publish: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: draft will not publish" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: draft will not publish" -> "Handed back to Matt" [label="hand back"];
    "Draft will not publish: gate rounds = 2?" -> "gh release edit <tag> --draft=false" [label="no: retry"];
    "Draft will not publish: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Draft flips = 1?" -> "Off-script gate: draft will not publish" [label="yes: budget spent"];
    "bash scripts/deploy-docs.sh" -> "Docs deploy result?";
    "bash scripts/deploy-docs.sh, retried once" -> "Docs deploy result?";
    "Docs deploy result?" -> "bun run docs:smoke" [label="deployed"];
    "bun run docs:smoke" -> "Docs smoke result?";
    "Docs smoke result?" -> "rt release update-machine --plan --json" [label="pass: every check ok"];
    "Docs smoke result?" -> "Off-script gate: docs site deploy failing" [label="failed: quote the failing lines"];
    "Off-script gate: docs site setup missing" -> "rt release update-machine --plan --json" [label="take: Matt deployed the docs site himself"];
    "Off-script gate: docs site setup missing" -> "Docs site setup missing: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: docs site setup missing" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: docs site setup missing" -> "Handed back to Matt" [label="hand back"];
    "Docs site setup missing: gate rounds = 2?" -> "bash scripts/deploy-docs.sh" [label="no: retry"];
    "Docs site setup missing: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Docs deploy result?" -> "Off-script gate: docs site setup missing" [label="setup missing"];
    "Docs deploy result?" -> "Docs deploy attempts = 2?" [label="failed"];
    "Docs deploy attempts = 2?" -> "bash scripts/deploy-docs.sh, retried once" [label="no"];
    "Off-script gate: docs site deploy failing" -> "rt release update-machine --plan --json" [label="take: Matt deployed the docs site himself"];
    "Off-script gate: docs site deploy failing" -> "Docs site deploy failing: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: docs site deploy failing" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: docs site deploy failing" -> "Handed back to Matt" [label="hand back"];
    "Docs site deploy failing: gate rounds = 2?" -> "bash scripts/deploy-docs.sh, retried once" [label="no: retry"];
    "Docs site deploy failing: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Docs deploy attempts = 2?" -> "Off-script gate: docs site deploy failing" [label="yes: budget spent"];
    "rt release update-machine --plan --json" -> "Gate: approve the update-machine legs";
    "Gate: approve the update-machine legs" -> "Update-machine plan answer?";
    "Update-machine plan answer?" -> "rt release update-machine --yes --json" [label="approve every leg"];
    "Update-machine plan answer?" -> "Held: release paused, resume point named" [label="hold"];
    "Update-machine plan answer?" -> "Handed back to Matt" [label="hand back: Matt runs it with its own prompts"];
    "Update-machine plan answer?" -> "STOP: --yes runs only after Matt approves the plan" [label="tempted to run --yes before the answer"];
    "STOP: --yes runs only after Matt approves the plan" -> "Gate: approve the update-machine legs";
    "rt release update-machine --yes --json" -> "Update-machine summary?";
    "rt release update-machine --yes --json, rerun after the fix" -> "Update-machine summary?";
    "Update-machine summary?" -> "Is a team pack sync held on this release?" [label="every leg ok and the verify sweep clean"];
    "Off-script gate: shared checkout off main" -> "Is a team pack sync held on this release?" [label="take: Matt finished the halted legs himself"];
    "Off-script gate: shared checkout off main" -> "Shared checkout off main: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: shared checkout off main" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: shared checkout off main" -> "Handed back to Matt" [label="hand back"];
    "Shared checkout off main: gate rounds = 2?" -> "rt release update-machine --yes --json, rerun after the fix" [label="no: retry"];
    "Shared checkout off main: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Update-machine summary?" -> "Off-script gate: shared checkout off main" [label="the shared checkout is off main"];
    "Update-machine summary?" -> "STOP: never switch the shared checkout's branch" [label="tempted to switch the shared checkout's branch"];
    "STOP: never switch the shared checkout's branch" -> "Off-script gate: shared checkout off main";
    "Update-machine summary?" -> "Update-machine runs = 2?" [label="any other leg halted"];
    "Update-machine runs = 2?" -> "Fix what the halted leg names" [label="no"];
    "Fix what the halted leg names" -> "rt release update-machine --yes --json, rerun after the fix";
    "Off-script gate: update-machine leg halted" -> "Is a team pack sync held on this release?" [label="take: Matt finished the halted legs himself"];
    "Off-script gate: update-machine leg halted" -> "Update-machine leg halted: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: update-machine leg halted" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: update-machine leg halted" -> "Handed back to Matt" [label="hand back"];
    "Update-machine leg halted: gate rounds = 2?" -> "rt release update-machine --yes --json, rerun after the fix" [label="no: retry"];
    "Update-machine leg halted: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Update-machine runs = 2?" -> "Off-script gate: update-machine leg halted" [label="yes: budget spent"];
    "Update-machine summary?" -> "Off-script gate: update-machine leg halted" [label="a halt only Matt can clear: the #rt announce failed or a sha256 mismatch"];
    "Is a team pack sync held on this release?" -> "Released and this machine updated" [label="no"];
    "Is a team pack sync held on this release?" -> "Gate: have the team's members updated to <tag>?" [label="yes"];
    "Gate: have the team's members updated to <tag>?" -> "rt_verb {args: [\"skills\", \"sync\", \"--pack\", \"<pack>\", \"--json\"]}" [label="confirmed: every real member updated"];
    "Gate: have the team's members updated to <tag>?" -> "Held: release paused, resume point named" [label="not yet: hold"];
    "Gate: have the team's members updated to <tag>?" -> "Handed back to Matt" [label="hand back: Matt syncs it himself"];
    "rt_verb {args: [\"skills\", \"sync\", \"--pack\", \"<pack>\", \"--json\"]}" -> "Pack sync result?";
    "Pack sync result?" -> "Released and this machine updated" [label="synced"];
    "Pack sync result?" -> "Off-script gate: held pack sync refused" [label="refused"];
    "Off-script gate: held pack sync refused" -> "Released and this machine updated" [label="take: Matt synced it himself"];
    "Off-script gate: held pack sync refused" -> "Held pack sync refused: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: held pack sync refused" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: held pack sync refused" -> "Handed back to Matt" [label="hand back"];
    "Held pack sync refused: gate rounds = 2?" -> "rt_verb {args: [\"skills\", \"sync\", \"--pack\", \"<pack>\", \"--json\"]}" [label="no: retry"];
    "Held pack sync refused: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
}
```

Run `rt release verify <tag> --json` in the background: it finds the tag's release.yml run and
watches it for up to about an hour, tolerating transient API errors (`--no-wait` takes one
snapshot instead). It confirms the published body equals the committed `RELEASE_NOTES.md`, all
four assets (`mattstack-<ver>.dmg`, `mattstack-<ver>.zip`, `appcast.xml`, `SHA256SUMS`) are
attached, the release is neither a draft nor a prerelease, and the public releases/latest endpoint
resolves to the tag with the same assets. releases/latest caches and can lag up to about 20
minutes behind the flip; the verb says "still propagating" rather than failing, so wait about five
minutes between pending reruns. The verb never recovers anything; it only names the recovery. The
asset-upload 500 on the large files is the known flake: deleting the release keeps the git tag,
and the failed jobs rerun. The release action creates a draft and flips it public last, so a run
that dies mid-upload leaves a draft that `gh release view` renders exactly like a published
release while the public API and mattstack.dev keep serving the previous tag; completing its
assets by hand does not publish it, the flip does.

Counters: the first `rt release verify <tag> --json` is not a rerun, so `Verify reruns = 4?` is
yes after the fourth rerun. `Draft flips = 1?` counts flips done, so it is yes after the first. `Publish
outside reruns = 6?` counts the reruns after an outside failure, delete-and-reruns included, so
it is yes after the sixth has also failed outside. `Docs deploy attempts = 2?`
counts every deploy run, the first included. `Update-machine runs = 2?` counts every `--yes` run
in this release, the first included. Every `<origin>: gate rounds = 2?` counts the iterate
answers received at that gate: it is yes once Matt has answered iterate twice.

### A tag-push run for <tag> listed?

The `rt` on the PATH has reported "no release.yml run found for a tag push" while the run
existed, and the same verify from the source checkout reported it correctly. Before treating
the row as real, list the tag's runs (`--branch <tag>` keeps an older tag's run inside the
default 20-row page) and look for a row whose `headBranch` is the tag. Listed:
every verify rerun from here runs from the source checkout,
`bun run cli.ts release verify <tag> --json`, still counted by `Verify reruns = 4?`. Not listed:
the tag push may not have started a run yet; the reruns (also from the source checkout, about five
minutes apart) wait for it, and the publish-still-pending gate quotes this listing once they run
out.

### Publish run failure cause?

Read the failed step's log (`gh run view <run-id> --log-failed`) and decide whose failure it is,
by the same signatures as prove-and-tag's `Rehearsal red cause?` (a job that never started has no
step log: read its status and annotations with `gh run view <run-id>`). It is outside only when the
failing step's error names a service or machine we do not run: `NSURLErrorDomain` code `-1001`,
`-1004` or `-1005`; a CloudKit or notary service error while notarization already reads
`status: Accepted` (for example `stapler` failing with Error 68 after its lookup to
api.apple-cloudkit.com lost the connection); a GitHub runner or network failure; or the
asset-upload 500 from GitHub. Everything else is ours, and so is an unclear failure or one where
any failed step is ours.

Where it failed picks the recovery. Create Release is the step that makes the release object, so
a failure inside it (the asset-upload 500, or a runner or network loss mid-upload) leaves a
release behind: delete it, which keeps the git tag, then rerun the failed jobs. A failure in any
earlier step left no release, so the failed jobs rerun with no delete. An outside failure reruns until
`Publish outside reruns = 6?` is spent, then stops at its gate; the first failure that points at
our code or config takes the publish-run-failed gate.

Every status names the kind and quotes the log line it rests on, for example
`publish run red (outside: stapler NSURLError -1005 after Accepted), outside rerun 1 of 6` or
`publish run red (ours: Assert release assets are complete)`.

### Gate: approve the update-machine legs

Show each leg's `label` and `detail` from the `--plan` envelope. Say plainly that `--yes` skips
every per-leg confirm: the prod app replace, the dev app replace, the dev app upload to the release,
and the daemon restart announced in #rt. From Bash there is no TTY, and without `--yes` the verb refuses outright rather than guess
at consent; that refusal is why this gate comes first, not a reason to pass `--yes` unasked. The
legs, in order:

- **Prod app**: downloads the released dmg, checks it against SHA256SUMS (a mismatch aborts before
  anything mounts), replaces `/Applications/mattstack.app` by moving the old one aside, and never
  launches either copy.
- **Dev bundle**: builds in a scratch tree at the released commit, replaces
  `/Applications/mattstack-dev.app` the same way, and, only if it was running, reopens it and
  waits for a fresh pid.
- **Dev app publish**: notarizes the dev app the previous leg built, zips it as
  `mattstack-dev-<version>.zip`, and attaches it and its line in `SHA256SUMS` to the release, so
  collaborators' `rt dev setup` and `rt dev update` can install it. It needs a saved notary profile
  (`NOTARY_PROFILE`, default `mattstack-notary`), checked once before any leg runs; without one this
  leg is skipped, with no prompt, and its detail carries the one-time
  `xcrun notarytool store-credentials` command. The profile lives in the login keychain, which
  locks with the Mac, so while Matt is away from it this leg skips or errors exactly as if no
  profile were saved (`No Keychain password item found for profile` or `could not read the notary
  profile`). When Matt was away for the run, the report tells him to rerun update-machine once he
  is back at the unlocked Mac, never to save the profile again. When he is at it,
  `xcrun notarytool history --keychain-profile <profile>` printing
  `Successfully received submission history.` means the profile is saved: rerun update-machine.
  Only that check failing on an unlocked Mac calls for the store-credentials command. This leg is
  also skipped when the dev bundle leg did not build. A failed publish never halts the legs after it: it shows as an error in the
  summary while checkout sync, the daemon and the served suite still run.
- **Shared checkout sync**: the shared checkout (the one dev mode recorded through `rt dev setup`
  or `rt settings source-path`, else `~/Documents/GitHub/mattstack`, or the older
  `~/Documents/GitHub/repo-tools` folder on a machine that has not moved it); refuses unless it is
  on main, then fast-forwards it and runs a frozen install.
- **Daemon**: announces in #rt first, retrying for up to 30 seconds while the daemon comes back from
  the dev app's relaunch, and refuses to restart if the announce never lands, then checks
  the daemon's `sourceRev` against the released commit (a prod daemon's null `sourceRev` counts as
  a mismatch).
- **Served suite**: re-registers board, console, chat, boxscore and deck from the shared checkout,
  builds board, console, chat and boxscore there (each manifest's `dev.build`, only after a clean
  checkout sync this run), restarts deck's managed apps and restarts stragglers; user-managed rows
  are left alone. A failed build still restarts, then fails the leg with the app's build output.
- **Verify**: a read-only sweep of all of the above, including a 200 from each managed app's root
  URL.

A leg that ends aborted or in error halts every later state-changing leg, except a failed dev app
publish, which halts none; the verify sweep still runs and the envelope's `haltedAfter` names the leg that halted. `--verify-only` runs the sweep
alone (refused with `--plan`). Hand back means Matt runs the verb on a terminal and answers each
leg's prompt himself; declining a prompt skips only that leg.

### Fix what the halted leg names

Only transient halts are fixed here: a download that failed, or a deck-managed app that did not
come back after the restart. A served app that did not build is not transient: quote its build
output to Matt. Confirm the cause is gone, then rerun. Read the daemon's state with
`rt_verb {args: ["daemon", "status"]}`. Never restart the daemon, post the #rt announce, or pull
or switch the shared checkout by hand: the legs own those moves, and the halts only Matt can clear
have their own edges.

### Off-script gate: assets missing

Quote verify's asset rows. Take: Matt hand-completed them with `rt:mattstack-release` (zip
re-derive, appcast re-sign, draft flip). Iterate: Matt fixed the cause, and verify runs again.

### Off-script gate: release state wrong after publish

Quote verify's stale rows and their details: `release state` marked prerelease, `release notes`
not matching the committed `RELEASE_NOTES.md`, or `releases/latest` still resolving another tag
after the propagation window. CI owns the release object, so never flip the prerelease flag or
edit the notes yourself; a wrong notes body is fixed only by a new tag. Take: Matt rules the
release right as it stands, and the docs site deploys. Iterate: Matt fixed the cause, and verify runs
again, counted by `Release state wrong after publish: gate rounds = 2?`.

### Off-script gate: publish still pending

Quote the rows still pending or in error after four reruns (past the releases/latest lag). Take:
Matt confirms the release is live. Iterate: Matt fixed the cause, and verify runs again.

### Off-script gate: publish outside failure persists

Six outside reruns have failed with an outside cause. Quote the last failure's log line and name
the service it points at. Take: Matt recovered the run by hand (for example with
`rt:mattstack-release`). Iterate: the service is back (Matt checked, or says to try again), and
the recovery runs once more, counted by `Publish outside failure persists: gate rounds = 2?`.

### Off-script gate: publish run failed another way

Quote the failing job, step and error lines (`gh run view <run-id> --log-failed`) and the line
that makes the failure ours. Take: Matt recovered the run by hand. Iterate: Matt fixed the cause, and verify runs again.

### Off-script gate: draft will not publish

Quote the flip's output and the release's draft state (`gh release view <tag> --json isDraft`).
Take: Matt published the draft himself. Iterate: Matt fixed the cause, and the flip runs again.

### bun run docs:smoke

The deploy is not done until the site answers. `bun run docs:smoke` requests five URLs without
following redirects, each with a 15 second timeout: 200 from the docs home
`https://docs.mattstack.dev/`, from `/rt/reference/cd/` and from `/gitq/` (the slash forms, since
the host answers a bare path with a 307 to its slash form), a 301 from
`https://rt.cool/reference/cd` to `https://docs.mattstack.dev/rt/reference/cd`, and 200 from
`https://docs.horsey.dev/`, the same Worker's second domain. A failing check
is retried once after 5 seconds, as a grace window for the fresh deploy. It prints
`docs smoke: <ok>/5 ok`, writes one line per check that still fails to stderr (the URL and what
it expected and got, or `fetch failed (<message>)` when the request itself failed) and exits 1
on any failure. Pass means every check ok; any failure goes to
`Off-script gate: docs site deploy failing` with those lines quoted.

rt.cool is a redirect-only Cloudflare Pages project, `rt-cool`, deployed by
`scripts/deploy-rt-cool-redirects.sh`. The release never redeploys it, so when only the rt.cool
line fails, say so in the gate: the fix is on that project, not the docs deploy.

### Off-script gate: docs site setup missing

`scripts/deploy-docs.sh` builds the site and deploys it with `wrangler deploy` to the Cloudflare
Worker `mattstack-docs`, which serves the build as static assets on its custom domains
docs.mattstack.dev and docs.horsey.dev. `sites/docs/wrangler.jsonc` holds the Worker's config,
domains included, so the deploy attaches them itself. The one setup it needs is wrangler auth (`wrangler login` or
`CLOUDFLARE_API_TOKEN`), as the script's header describes. Quote what is missing and give Matt
that step; never log in for him. Take: Matt deployed the docs site himself. Iterate: Matt did the setup, and the deploy runs again.

### Off-script gate: docs site deploy failing

Quote the failing output of both deploy attempts, or the failing lines of `bun run docs:smoke`.
Take: Matt deployed the docs site himself (or fixed what the smoke check named), and the release
goes on to update-machine. Iterate: Matt fixed the cause, and the deploy runs again, followed by
the smoke check.

### Off-script gate: shared checkout off main

The shared checkout (the one dev mode recorded, else `~/Documents/GitHub/mattstack`, or the older
`~/Documents/GitHub/repo-tools` folder on a machine that has not moved it) is shared with other sessions, and the branch it sits
on is the dev daemon's deployed code, so it is not always on main. Quote the leg's refusal and the
branch it names. Take: Matt finished the halted legs himself. Iterate: Matt put it on main, and
update-machine runs again.

### Off-script gate: update-machine leg halted

Quote the `haltedAfter` leg and its `detail` from the envelope (the failed #rt announce, a sha256
mismatch, or a leg still halting after the fix). Take: Matt finished the halted legs himself.
Iterate: Matt fixed the cause, and update-machine runs again.

### Is a team pack sync held on this release?

Team packs normally sync any time, on their own schedule, independent of the app; a pack sync is
never a standing step of a release. This question asks only whether one was held waiting on this
release: Matt or the team recorded the hold because the pack's recompiled skills call an MCP tool
or rt verb that only this release ships. Check the recorded hold's tool or verb against the range
(`git log <previous-tag>..<tag>`). No such hold takes `no`, with nothing to do. A hold whose tool
or verb this range does not ship stays held for a later release: it also takes `no`, and the
turn's final message says it is still held and why.

### Gate: have the team's members updated to <tag>?

A held sync closes the release only once the team's real members run the new app: a teammate's
daemon pulls the org clone (`~/.mattstack/orgs/<org>`), installs the pack from
`mattstack/teams/<team>/plugin/` and re-materializes on its own, so a sync that lands before
they update hands them skills that call a tool they lack. Name the pack, the tool or verb it waited
for, and the members still to confirm. Confirmed recommends the sync; not yet holds, naming
`Gate: have the team's members updated to <tag>?` as the resume point.

### rt_verb {args: ["skills", "sync", "--pack", "<pack>", "--json"]}

The sync itself is mattstack:editing-skills' to explain; this is its agent-safe call. A refusal
(content drift, a failed recompile, an org layout hold because this Mac's app reads below the
org's layout, a pack from another org, or a path this Mac's role does not own) goes to its gate;
never edit the pack or the org clone by hand to get past it.

### Off-script gate: held pack sync refused

Quote the sync's refusal. Take: Matt synced it himself. Iterate: Matt fixed the cause, and the
sync runs again.
