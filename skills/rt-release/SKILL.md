---
name: rt:release
description: Use when the user says release, cut a release, tag and release, ship a release, or push a new version of rt.
---

# rt Release

Pushing a version tag is what publishes. `.github/workflows/release.yml` (`on: push: tags: v*`)
builds and notarizes mattstack.app, creates the GitHub release from the committed
`RELEASE_NOTES.md`, and attaches the dmg, the zip, `appcast.xml` and `SHA256SUMS` (no Sparkle
deltas: they never materialize while `Contents/Helpers` is signed per file, by the MAT-395
ruling, and every update ships as the full zip). CI owns the release object. The workflow validates the plugin catalog first
(`Validate the marketplace catalog`, a `--dry-run`) and publishes it last, just before Create
Release (`Publish the marketplace catalog`: `scripts/release/marketplace.sh` pushes `marketplace/`
to `m4ttstack/mattstack-marketplace`, needing `MARKETPLACE_TOKEN` only when the catalog changed),
so a run that fails before that step publishes nothing. When Create Release fails after the
publish, the catalog is live without its app: a Mac on the older app holds any plugin whose engine
floor it cannot run, and nothing breaks. Recover by re-running the release for the same tag: the
publish finds the published tree already matching and pushes nothing, then Create Release runs.
To abandon the tag instead, ship the next version; the publish refuses a mattstack version older
than the published one, so the previous catalog cannot go back over it.
rt ships only inside mattstack.app (`Contents/MacOS/rt`, updated through Sparkle); there are
no tarballs. The build, signing, notarization, clean-room and appcast half, and hand completion
of a broken publish, is `rt:mattstack-release`. The GitHub repo is `m4ttstack/mattstack`.
The old repo name `m4ttstack/rt` is never recreated after the rename: every app installed
before it fetches its Sparkle feed through GitHub's redirect from the old name, and a new repo
under that name would capture those requests.

## The map

Every `rt release ...` command in this skill runs on Bash: no `rt release` leaf is agent-safe,
so `rt_verb` refuses them all (from a source checkout, `bun run cli.ts release <verb>` is the
same command). Status goes into the next gate's question, never into a `#rt`
post; the only `#rt` post in a release is the one update-machine makes itself.

```dot
digraph rt_release {
    rankdir=TB;

    "Held: release paused, resume point named" [shape=doublecircle];
    "Handed back to Matt" [shape=doublecircle];
    "Released and this machine updated" [shape=doublecircle style=filled fillcolor=lightgreen];
    "Trigger: Matt asks for a release" [shape=ellipse];
    "git fetch origin --tags" [shape=plaintext];
    "Find where this release stands" [shape=box];
    "Where does the release stand?" [shape=diamond];
    "A rehearsal still running on the old notes commit?" [shape=diamond];
    "gh run cancel <run-id>" [shape=plaintext];
    "rt release preflight --json" [shape=plaintext];
    "Preflight verdict?" [shape=diamond];
    "Preflight runs = 3?" [shape=diamond];
    "Gate: cut or hold each stale row" [shape=box];
    "Land the fix each cut row needs" [shape=box];
    "Record each held row for the notes" [shape=box];
    "Audit the range for what set-up Macs miss" [shape=box];
    "Does a set-up Mac miss anything?" [shape=diamond];
    "Gate: cut or hold each setup gap" [shape=box];
    "Land the fix each setup gap needs" [shape=box];
    "Record each held setup gap for the notes" [shape=box];
    "Audit the skills this release ships" [shape=box];
    "Does a skill ship wrong?" [shape=diamond];
    "Gate: fix or hold each skill line" [shape=box];
    "Land the fix each skill line needs" [shape=box];
    "Record each held skill line for the notes" [shape=box];
    "Which gate does the diff imply?" [shape=diamond];
    "Fast path: rt release apps (fast-path.md)" [shape=box];
    "Fast path outcome?" [shape=diamond];
    "Prepare the release (prepare.md)" [shape=box];
    "Prove and tag (prove-and-tag.md)" [shape=box];
    "Publish and finish (publish-and-finish.md)" [shape=box];
    "Off-script gate: preflight git state" [shape=box];
    "Preflight git state: gate rounds = 2?" [shape=diamond];
    "Off-script gate: preflight rows still not current" [shape=box];
    "Preflight rows still not current: gate rounds = 2?" [shape=diamond];
    "git_pull {tree: <release checkout>}, after the cut merges" [shape=plaintext];
    "Pull after the cuts result?" [shape=diamond];
    "Off-script gate: local main diverged after the cuts" [shape=box];
    "Local main diverged after the cuts: gate rounds = 2?" [shape=diamond];

    "Trigger: Matt asks for a release" -> "git fetch origin --tags";
    "git fetch origin --tags" -> "Find where this release stands";
    "Find where this release stands" -> "Where does the release stand?";
    "Where does the release stand?" -> "rt release preflight --json" [label="nothing started"];
    "Where does the release stand?" -> "Prove and tag (prove-and-tag.md)" [label="notes commit on origin/main, no fix recorded, no tag"];
    "Where does the release stand?" -> "A rehearsal still running on the old notes commit?" [label="notes commit on origin/main, a fix for this release merged after it, no tag"];
    "A rehearsal still running on the old notes commit?" -> "gh run cancel <run-id>" [label="yes"];
    "A rehearsal still running on the old notes commit?" -> "rt release preflight --json" [label="no"];
    "gh run cancel <run-id>" -> "rt release preflight --json";
    "Where does the release stand?" -> "Publish and finish (publish-and-finish.md)" [label="tag pushed"];
    "rt release preflight --json" -> "Preflight verdict?";
    "Preflight verdict?" -> "Audit the range for what set-up Macs miss" [label="every row current"];
    "Off-script gate: preflight git state" -> "Audit the range for what set-up Macs miss" [label="take: Matt rules the tree releasable as it is"];
    "Off-script gate: preflight git state" -> "Preflight git state: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: preflight git state" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: preflight git state" -> "Handed back to Matt" [label="hand back"];
    "Preflight git state: gate rounds = 2?" -> "rt release preflight --json" [label="no: retry"];
    "Preflight git state: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Preflight verdict?" -> "Off-script gate: preflight git state" [label="git state stale: off main or dirty"];
    "Preflight verdict?" -> "Preflight runs = 3?" [label="a row unverifiable"];
    "Preflight verdict?" -> "Gate: cut or hold each stale row" [label="a stale layer, schema-lock or store row"];
    "Preflight runs = 3?" -> "rt release preflight --json" [label="no: rerun"];
    "Off-script gate: preflight rows still not current" -> "Audit the range for what set-up Macs miss" [label="take: Matt accepts the rows as they stand"];
    "Off-script gate: preflight rows still not current" -> "Preflight rows still not current: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: preflight rows still not current" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: preflight rows still not current" -> "Handed back to Matt" [label="hand back"];
    "Preflight rows still not current: gate rounds = 2?" -> "rt release preflight --json" [label="no: retry"];
    "Preflight rows still not current: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Preflight runs = 3?" -> "Off-script gate: preflight rows still not current" [label="yes: budget spent"];
    "Gate: cut or hold each stale row" -> "Land the fix each cut row needs" [label="cut: land the fix, rerun preflight"];
    "Gate: cut or hold each stale row" -> "Record each held row for the notes" [label="hold: noted in the release notes"];
    "Gate: cut or hold each stale row" -> "Held: release paused, resume point named" [label="hold the release"];
    "Gate: cut or hold each stale row" -> "Handed back to Matt" [label="hand back"];
    "Land the fix each cut row needs" -> "git_pull {tree: <release checkout>}, after the cut merges";
    "git_pull {tree: <release checkout>}, after the cut merges" -> "Pull after the cuts result?";
    "Pull after the cuts result?" -> "Preflight runs = 3?" [label="ok"];
    "Off-script gate: local main diverged after the cuts" -> "Preflight runs = 3?" [label="take: Matt synced main himself"];
    "Off-script gate: local main diverged after the cuts" -> "Local main diverged after the cuts: gate rounds = 2?" [label="iterate: Matt fixed the cause"];
    "Off-script gate: local main diverged after the cuts" -> "Held: release paused, resume point named" [label="hold"];
    "Off-script gate: local main diverged after the cuts" -> "Handed back to Matt" [label="hand back"];
    "Local main diverged after the cuts: gate rounds = 2?" -> "git_pull {tree: <release checkout>}, after the cut merges" [label="no: retry"];
    "Local main diverged after the cuts: gate rounds = 2?" -> "Handed back to Matt" [label="yes: budget spent"];
    "Pull after the cuts result?" -> "Off-script gate: local main diverged after the cuts" [label="refused"];
    "Record each held row for the notes" -> "Audit the range for what set-up Macs miss";
    "Audit the range for what set-up Macs miss" -> "Does a set-up Mac miss anything?";
    "Does a set-up Mac miss anything?" -> "Audit the skills this release ships" [label="no: every change reaches it"];
    "Does a set-up Mac miss anything?" -> "Gate: cut or hold each setup gap" [label="yes: a gap not yet held"];
    "Gate: cut or hold each setup gap" -> "Land the fix each setup gap needs" [label="cut: land the fix, rerun preflight"];
    "Gate: cut or hold each setup gap" -> "Record each held setup gap for the notes" [label="hold: noted in the release notes"];
    "Gate: cut or hold each setup gap" -> "Held: release paused, resume point named" [label="hold the release"];
    "Gate: cut or hold each setup gap" -> "Handed back to Matt" [label="hand back"];
    "Land the fix each setup gap needs" -> "git_pull {tree: <release checkout>}, after the cut merges";
    "Record each held setup gap for the notes" -> "Audit the skills this release ships";
    "Audit the skills this release ships" -> "Does a skill ship wrong?";
    "Does a skill ship wrong?" -> "Which gate does the diff imply?" [label="no: every skill line is right"];
    "Does a skill ship wrong?" -> "Gate: fix or hold each skill line" [label="yes: a line not yet held"];
    "Gate: fix or hold each skill line" -> "Land the fix each skill line needs" [label="fix: land it, rerun preflight"];
    "Gate: fix or hold each skill line" -> "Record each held skill line for the notes" [label="hold: noted in the release notes"];
    "Gate: fix or hold each skill line" -> "Held: release paused, resume point named" [label="hold the release"];
    "Gate: fix or hold each skill line" -> "Handed back to Matt" [label="hand back"];
    "Land the fix each skill line needs" -> "git_pull {tree: <release checkout>}, after the cut merges";
    "Record each held skill line for the notes" -> "Which gate does the diff imply?";
    "Which gate does the diff imply?" -> "Fast path: rt release apps (fast-path.md)" [label="served-app fast path"];
    "Which gate does the diff imply?" -> "Prepare the release (prepare.md)" [label="anything else"];
    "Fast path: rt release apps (fast-path.md)" -> "Fast path outcome?";
    "Fast path outcome?" -> "Publish and finish (publish-and-finish.md)" [label="tag verified"];
    "Fast path outcome?" -> "Prepare the release (prepare.md)" [label="refused: take the full path"];
    "Fast path outcome?" -> "Held: release paused, resume point named" [label="held inside the fast path"];
    "Fast path outcome?" -> "Handed back to Matt" [label="handed back inside the fast path"];
    "Prepare the release (prepare.md)" -> "Prove and tag (prove-and-tag.md)";
    "Prove and tag (prove-and-tag.md)" -> "Publish and finish (publish-and-finish.md)";
    "Publish and finish (publish-and-finish.md)" -> "Released and this machine updated";
}
```

`Which gate does the diff imply?` reads preflight's gate row: `fast` takes the fast path,
anything else takes the full path. The fast path ships every served app that moved in one
patch release, however many there are: the diff since the last tag touches only served-app
directories (`apps/board`, `apps/boxscore`, `apps/chat`, `apps/console`, `apps/gitq`), the
kits only those apps build from (`packages/ui`, `packages/tokyo`, `packages/gate-kit`, each
counting as every app built from it), `RELEASE_NOTES.md` and
`sites/docs/`. A deck change, a tool row, fast-browser, any other package, or any rt file takes
the full path.

Counters say what one count is. `Preflight runs = 3?` counts every preflight run in this release,
the first one and the reruns after cuts included, a setup gap's cut and a skill line's fix among them. Every `<origin>: gate rounds = 2?` counts the
iterate answers received at that gate: it is yes once Matt has answered iterate twice.

### Find where this release stands

Read three facts after the fetch, all against origin rather than the local checkout (which may
lag origin/main), then take the first edge that matches:

1. The newest tag on origin/main: `git describe --tags --abbrev=0 --match "v[0-9]*" origin/main`.
   A patch release tagged from a release branch (`release/vX.Y.x`, below) is not reachable from
   main, so also read `gh api repos/m4ttstack/mattstack/releases/latest --jq .tag_name`: when
   it names a newer tag than describe does, that tag is the newest release, and its verify is
   fact 3's.
2. The newest full-path notes commit after it: `git log <newest-tag>..origin/main --format='%H %s' --grep "chore(release): docs and notes for"`.
   Read only the newest match (the first line): after a re-prepare there are two notes commits,
   and the newest is the one in play. It names its `<tag>`; `git ls-remote --tags origin <tag>`
   says whether that tag is on origin.
3. Whether the newest tag's publish verified: `rt release verify <newest-tag> --json --no-wait`.
   A run row error here is confirmed the way `publish-and-finish.md` says before it counts.

- `notes commit on origin/main, a fix for this release merged after it, no tag`: fact 2 matched,
  `ls-remote` printed nothing, and the earlier hold recorded "re-prepare on the new main" as its
  resume point, in a message to Matt (the turn's final message, or the one a late addition
  sends) or in the answer to the gate that recommended it, and that fix has merged. The evidence is that record, never a count of commits
  after the notes. A merged fix can change pins, the tree state or the diff gate, so preflight
  runs first and the release goes through Prepare again from there: its copy-aside keeps the
  curated notes, and Matt re-approves only the delta (`Approved before in this release?` in
  `prepare.md`).
- `notes commit on origin/main, no fix recorded, no tag`: fact 2 matched, `ls-remote` printed
  nothing, and no fix for this release merged after it. Unrelated commits after the notes commit do not count: Prove
  and tag reuses a dispatch run whose `headSha` is that notes commit and tags the exercised sha
  as before.
- `tag pushed`: fact 2 matched and `ls-remote` printed its tag (that tag is the release in
  flight); or the newest tag's verify is not `released`; or Matt or the brief says the last
  release stopped before the docs deploy or update-machine.
- `nothing started`: neither. A fast-path notes commit (`chore(release): notes for <tag>`)
  with no tag also lands here: `rt release apps` resumes its own steps.

A late addition is the usual source of that record. When Matt adds a fix after the notes commit
("get #N into this release"), it is his instruction, not a gate: record "re-prepare on the new
main" as the resume point in a message to Matt before going further. If the fix has merged, re-enter at
`git fetch origin --tags` now; if not, the release is `Held: release paused, resume point named`
until it merges. One release can take several late additions; each one re-enters the same way.

### A rehearsal still running on the old notes commit?

`gh run list --workflow release.yml --event workflow_dispatch --json databaseId,headSha,status`
shows it: a run not yet `completed` whose `headSha` is the older notes commit. It rehearses a sha
the tag will no longer name, so cancel it rather than wait on it; Prove and tag dispatches a new
one on the new notes commit.

### Gate: cut or hold each stale row

Quote each stale row as preflight printed it (pinned vs current). Recommend per row kind:

- **Schema lock**: a key's schema changed in a breaking way since the last tag without a
  `storeVersion` bump and a `migrateFrom` chain covering every version since that tag (a removed
  key nothing was renamed from may instead carry a one-line reason in
  `packages/rt-client/src/settings/breaking-schema-changes.json`). Cut only: land the migration
  (`rt settings schema diff --draft` drafts it) or revert the change on main.
- **Settings stores**: the candidate's own `rt settings check` fails against the real stores (a
  value its migrations cannot carry, or an older store name edited after its current one,
  `diverged`). Cut only: fix the schema or the migration, never the store. A diverged name needs
  the value Matt chooses to keep, applied through the console's Needs fixing or
  `rt settings migrate --prune --force <key>` once he has chosen.
- **Plugin catalog**: preflight re-resolves each url-source pin with `git ls-remote`. The cut is
  `bash scripts/release/marketplace.sh --refresh`, which rewrites `marketplace/marketplace.json`
  in place and ignores `--dry-run`; review the diff and land it before the notes commit so the
  tag publishes current pins. The in-tree plugins (`chat`, `gate-form`, `human-todos`,
  `mattstack`) have no upstream and never drift; each bumps its own
  `.claude-plugin/plugin.json` version when it changes. Every catalog plugin must also be in
  `BASE_PLUGINS` (`lib/setup/base-plugins.ts`), because `rt setup update` updates only that
  list and a plugin left off stays at its first-installed version on every Mac.
  `scripts/__tests__/no-unmanaged-catalog-plugins.test.ts` fails the run when one is missing;
  the cut is adding it to `BASE_PLUGINS`, never dropping the guard. Two guards hold the mattstack version in
  the run itself: `Assert the baked engine matches the plugin` fails unless
  `env -i HOME=<temp> dist/rt --version --json`'s `engine` equals that `plugin.json` version, and
  the publish refuses a mattstack version below the published one (`older than the published`),
  so a release never moves the catalog backwards.
- **Superpowers fork**: `superpowers` is a url-source pin like fast-browser, on
  m4ttstack/superpowers' `mattstack` branch, so the Plugin catalog row's refresh is its cut. That
  branch moves by a force-push whenever the fork is rebased onto a new obra/superpowers release,
  so before landing the refresh run `git ls-remote --tags https://github.com/m4ttstack/superpowers.git`
  and check two things: the new pin (the branch tip the refresh wrote) is the peeled `^{}` commit
  of a tag `v<upstream>-groups.<n>`, and the old
  pin (the `sha` the refresh's `git diff marketplace/marketplace.json` removes) is still the
  peeled commit of a tag, so catalogs already published keep installing it. Either missing: hold
  the row and ask Matt to tag the fork; never tag it yourself. The rebase itself happens in the
  fork, never in the release.
- **Standalone fast-browser**: compared against `m4ttstack/fast-browser`'s main `package.json`
  (it publishes to npm, not GitHub releases). Hold only as Matt's recorded decision.
- **Tool rows** (bun, sparkle, age, age-keygen, zstd, git-lfs, gh, glab, jq, node, sops,
  cloudflared, portless, logdy): hand-pinned in `rt-tray/deps.lock`, which Renovate does not watch, so preflight is
  the only drift signal. A bump PR pending on main rides or holds by Matt's call, never silently.
  A sparkle bump never rides another release: it changes the updater and gets its own tested
  release.
- **Chrome extension**: `runtime-lock.json` in m4ttstack/fast-browser pins the extension; a
  newer `fast-browser-v*` fork release means a runtime-lock bump, a fast-browser npm release
  and this repo's `deps.lock` bump, all landed before the notes commit. The Web Store submit
  is not a step of this release: the store updates every Chrome on its own, and an installed
  app whose bundled fast-browser pins the old extension fails doctor, so the submit runs from
  that repo only after this release is published (`npm run publish-extension -- <store-zip>`,
  which refuses until `releases/latest` bundles the matching fast-browser). Name it as the
  follow-up in the release's final message.
- **herdr minimum build**: the fork build setup would install cannot be downloaded. Hold the
  release and read the row's detail. "has not published": the minimum fork build rt needs
  (`HERDR_MIN_BUILD`) is missing, so publish that build from m4ttstack/herdr (its release
  workflow). "newest build ... has no download for" a processor: setup installs only the newest
  build (the row's current), so Macs with that processor are stuck even with the minimum
  published; publish a newer build there with every processor's download. Then rerun preflight.
  Never lower the minimum to ship. A newer herdr upstream never stales this row. A herdr build
  is published before the release that needs it, and setup on every installed app installs the
  newest build, so each build works with both the app `releases/latest` ships and this release.
- **Flock**: nothing here pins Flock. Setup installs its latest release from m4ttstack/flock at
  run time and Sparkle updates installed copies, so this row's cut is a Flock release from that
  repo, never a PR here. "not released": app changes sit on Flock's main. Recommend holding the
  row, since they reach every Mac whenever Flock next releases; recommend the cut only when a
  change in this release needs one of them, and then Flock's release is published before this
  release's tag. "the oldest macOS any release supports": setup offers Flock on Macs its download
  cannot run on, so hold the release until one of two fixes lands: a Flock release that runs on
  that macOS, or, when Matt chooses to drop that macOS, a PR here raising `FLOCK_MIN_MACOS`
  (`lib/setup/flock-install.ts`).

Never stale here: claude installs through its own live installer (`VENDOR_INSTALLERS` in
`lib/setup/tools-install.ts`), setup installs herdr's newest fork build from m4ttstack/herdr's
build list at run time, and mattstack.dev reads releases/latest
live. The apps ship at HEAD: board, boxscore, chat, console, deck and gitq are
`source: "tree"` rows built at the tagged commit by release.yml's `build-apps` job, so there is
nothing to bump for them. gitq's npm publish (`bun run release` in `apps/gitq`) runs on its own
schedule and this release does not gate it.

### Land the fix each cut row needs

Land each cut on main through a PR (a catalog refresh, a migration or revert, a deps.lock bump)
and wait for it to merge; the branch pushes with `git_push`. Every cut merges before the notes
commit, since whatever lands after that commit misses the tag. Not every cut is a PR here: the
Chrome extension cut lands in m4ttstack/fast-browser (the runtime-lock bump and its npm
release) plus the `deps.lock` bump here, its Web Store submit waits for this release to
publish, and a layer's own release ships from its own repo.

The pull comes next: the notes are written on this checkout, so it must hold the merged main, or
the notes commit sits on a stale main and its push is refused every time. Then preflight runs
again through its counter.

### Off-script gate: local main diverged after the cuts

Quote `git_pull`'s refusal (local main has commits origin/main does not). Never reset, rebase or
stash to get past it. Take: Matt synced main himself. Iterate: Matt fixed the cause, and the pull
runs again.

### Record each held row for the notes

Keep a list: the row, pinned vs current, and Matt's words. `Write the release notes` turns each
into a held-pins line.

### Audit the range for what set-up Macs miss

An app update never re-runs Install. A Mac that is already set up gets only what
`rt setup update` runs at its first launch on the new version: `org.folder` and `org.pull`,
then pending migrations, then `team.identity` and the other steps flagged `updateSafe`, then
`verify` (`.claude/rules/setup.md`, "Setup after an update"). Anything else
this release changes about setup reaches new installs and nobody else, with no error anywhere.
Preflight does not see this: it reads pins and settings schemas.

Three reads, in this order:

1. What an update run already carries: the step ids `lib/setup/__tests__/update-safe.test.ts`
   pins, the `MIGRATIONS` list in `lib/setup/migrations/index.ts`, and the rows `verify` checks
   (`lib/setup/validators/`).
2. The range against origin, `git log <newest-tag>..origin/main --stat`, then the diff of every
   commit that touches `lib/setup/`, `commands/setup.ts`, `commands/post-install.ts`,
   `lib/team/` (the org clone's folder, marker and layout), the daemon's pull hooks
   (`lib/daemon/home-snapshot.ts`, `lib/daemon/team-snapshots.ts`) or the pack installs
   (`lib/setup/pack-cache.ts`, `lib/setup/plugin-calls.ts`), or that changes where rt reads or
   writes a file, key or link on the user's machine. Also read each team pack's
   `pack/requires.json` `minEngine`: a pack held on this release's engine floor installs for
   members once they run this release, so name it in the notes rather than as a gap.
3. Each such change against every row. One commit can fit several of the first three (a new
   step that also needs a token scope), and each fit is settled on its own:

| The change | A set-up Mac gets it when | Otherwise it is a gap, and the cut is |
| --- | --- | --- |
| A setup step is new, or an existing one now does more | the step is in the list `lib/setup/__tests__/update-safe.test.ts` pins | flag it `updateSafe: true` when it is idempotent, never calls `ctx.need` and never overwrites a value the user chose; when it cannot be, a migration |
| A file, key or link outside the settings stores is renamed, moved, reshaped or retired | a reader still accepts the old shape, or a `MigrationDef` in `lib/setup/migrations/index.ts` carries it over | add the migration: a dated id appended to the list, returning `done`, `skipped` or `failed`, with its test |
| The org repo's own shape changes in a way an older rt cannot read | never by a member's Mac: `ORG_LAYOUT` in `lib/team/org-marker.ts` is bumped, so an older app holds its pull and a newer one follows the commit the admin converted | the runbook in rt:settings, "Changing the org repo's layout": the bump, the conversion the admin runs, and whether this release declares a Sparkle minimum |
| rt now needs something only a person can grant (a token scope, a permission, an account) | a `verify` row turns needs-you on a Mac that lacks it, which is what makes the update run notify | add or fix that row |
| A settings-store key changes | preflight's schema lock and settings stores rows pass | never this step's: those rows own it |
| Served-app, daemon or CLI behavior, or state a reader derives each time | the update itself | never a gap |

A row whose middle column holds, by read 1, is covered, and a covered row still gets a proof
line: the commit and the `file:line` or the list entry that carries it (`<step id>` at
`lib/setup/__tests__/update-safe.test.ts:<line>`, the migration id in `MIGRATIONS`). A commit
subject is never proof: "seed the config on update" says what the author meant, not what an
update run does. A covered judgment with no proof line is an unfinished audit. The gaps are one
line per uncovered row, in four parts: the commit, what a set-up Mac lacks after updating, the cut, and
the read that proved it (`foo.seed is not in the pinned list`, `no migration names the old
path`, `no verify row reads the scope`). A line with no proof is an unfinished audit, never a
gate question. A gap Matt already held in this release is not a gap again. No gap lines takes
the `no` edge.

The audit is easy to get wrong from inside a long release session. Consider running it a second
time as a fresh agent, given only the range and this section, and cross-check the two results:
a commit one run calls covered and the other calls a gap is settled by its proof line.

### Gate: cut or hold each setup gap

Quote each gap line. Recommend the cut. A hold is Matt's recorded decision only, and the
question names what a member then has to do by hand (run `rt setup apply`, paste a new token).

### Land the fix each setup gap needs

Each cut is a PR on main, pushed with `git_push`, carrying the test its row names (the pinned
list's diff, the migration's test, the validator's twin), and it merges before the notes commit.
The pull and the preflight rerun are the same as for a stale row; the audit then reads the grown
range.

### Record each held setup gap for the notes

Keep a list: the gap, the manual step, and Matt's words. `Write the release notes` turns each
into an existing-installs line.

### Audit the skills this release ships

The app links its bundled skills into every user's `~/.claude/skills` at install, by
frontmatter name. Four trees ship: rt's `skills/` (copied whole by `rt-tray/build.sh`) and
each `apps/<name>/skills/` whose `rt-tray/deps.lock` row says `"skills": true` (deck, board,
gitq today). A tree's `.skillsignore` lists the directories that stay maintainer-only; a tree
without one ships everything. A skill set up wrong ships with no error anywhere: it reaches
users who cannot run it, or never links at all.

Three reads, in this order:

1. Per tree, `rt skills link --from <tree> --dry-run`: what a user install links and skips.
2. The range, `git log <newest-tag>..origin/main --stat -- skills apps/*/skills`: skills
   added, edited or removed, and every `.skillsignore` change.
3. Each skill read 2 names, plus every shipped skill read 1 lists, against every row:

| The check | Right when | Otherwise the fix |
| --- | --- | --- |
| The dry run's row for it | `ok`, `create` or ignored; never `skipped` (a header the linker cannot read) or `conflict` | fix the header or the name |
| Shipped or maintainer-only | in `.skillsignore` exactly when it is for working on mattstack itself (releasing, docs, estate code, app source, copy); a skill for using rt or an app ships | add or drop the `.skillsignore` entry |
| What a shipped skill tells an agent to run | every verb, tool and skill it names exists on a user's Mac: no `bun run cli.ts`, no repo or checkout path, no maintainer-only skill | fix the text, or move it to `.skillsignore` |
| A `.skillsignore` entry | names a directory that exists in its tree | drop the entry |

Every skill read 2 names gets a line, right or wrong: the skill, its tree, shipped or
maintainer-only, and the proof (the dry-run row, the `.skillsignore` line, the verb checked
against `rt --help`). A line with no proof is an unfinished audit, never a gate question.
Shipped skills the range did not touch need only read 1's row. A line Matt already held in
this release is not a wrong line again. No wrong lines takes the `no` edge.

### Gate: fix or hold each skill line

Quote each wrong line. Recommend the fix. A hold is Matt's recorded decision only, and the
question names what users then get (a skill they cannot run, or a skill missing).

### Land the fix each skill line needs

Each fix is a PR on main, pushed with `git_push`, and it merges before the notes commit. A
header fix in rt's tree also passes `lib/__tests__/no-unlinkable-skills.test.ts`. The pull
and the preflight rerun are the same as for a stale row; the audit then reads the grown range.

### Record each held skill line for the notes

Keep a list: the skill, what users get, and Matt's words. `Write the release notes` turns
each into a known-issues line.

### Off-script gate: preflight git state

Quote the `git state` row (off main, or a dirty tree). Take: Matt rules
the tree releasable as it is, which is the answer for a patch release from a release branch
("A patch release from a release branch", below). Iterate: Matt fixed the cause, and preflight
runs again. Never switch the branch, stash or clean the tree yourself.

### Off-script gate: preflight rows still not current

Quote each row still `!` (unverifiable) or stale after three preflight runs; a `!` row is not a
pass. Take: Matt accepts the rows as they stand, and they join the held rows for the notes.
Iterate: Matt fixed the cause (network, a token, a landed fix), and preflight runs again.

### Fast path: rt release apps (fast-path.md)

Every served app that moved, released together by one verb that qualifies origin/main, writes
and commits the notes, tags the next patch without a rehearsal, and verifies the publish. The
docs pages for the apps that moved go to main first.
Read `fast-path.md` now and follow its graph; its sections are there.

### Prepare the release (prepare.md)

The full path up to the commit the tag will point at: the bump, the docs, the notes, Matt's
approval, and the notes commit on origin/main.
Read `prepare.md` now and follow its graph; its sections are there.

### Prove and tag (prove-and-tag.md)

Rehearse release.yml on the notes commit, walk its artifact through the four clean-room
scenarios, and tag the commit those runs exercised.
Read `prove-and-tag.md` now and follow its graph; its sections are there.

### Publish and finish (publish-and-finish.md)

Verify what release.yml published, deploy the docs site, bring this machine onto the release, and
close a team pack sync held on it.
Read `publish-and-finish.md` now and follow its graph; its sections are there.

## A patch release from a release branch

When main already carries a change the patch must not ship (v2.21.1 carried the org layout
gate to Macs on v2.21.0 while main had the breaking layout), the patch is cut from the last
tag: `release/vX.Y.x` branched from `vX.Y.0`, the fix landed there by PR, and the tag pushed
from that branch. The graph is the same with four substitutions: preflight's `git state` row
reads off main and Matt takes it; every `--ref main` is `--ref release/vX.Y.x`; the branch,
not main, is what gets pushed; and `releases/latest`, not describe on main, names the newest
release afterwards (the next main release's notes compare link and update leg start from it).
A release that then requires Macs to install the patch first declares it in
`rt-tray/sparkle-minimum-update` (prepare.md, "Choose the version bump"); a dispatch rehearsal
from main fails by design until that patch is the latest release, so publish it first.

## How every gate asks

Attended, a gate is an AskUserQuestion form in the pane; inside a herd, `herd_ask`; inside a
pipeline run, `gate_ask`. The first option is the recommendation, labels are 2 to 6 words, each
description is one sentence, and the question quotes the refusal or failing output. Record the
answer before acting on it.

A hold ends at `Held: release paused, resume point named`: name the resume point (the node to
re-enter and what it needs) in the gate answer and the turn's final message, never in a #rt post.

Take means Matt made the move (or ruled it made) and the graph continues past the failed step; the
agent never makes an off-graph move itself. Iterate means Matt fixed the cause and the failed step
runs again, counted by that gate's rounds counter. A gate waits for an answer: a
`chat_post {room: "rt", body}` and a wait is not a gate, and Matt being away is when the gate
matters most. A standing "get it out today" pre-authorizes the in-graph moves, never a gate's
answer.

## Rationalizations

| Thought | Reality |
| --- | --- |
| "Main moved, so tag HEAD." | Tag the exercised sha: the commit the rehearsal and walkthrough ran. |
| "A skip is close enough to green." | A skipped phase is not green. Read the failure; the counter and the gate take it from there. |
| "`gh release view` shows it, so it is published." | A draft renders like a release. Run verify. |
| "Rerun once more." | For a red of ours, the counter decides: at the budget, open the gate. |
| "The rerun budget is spent, so this outside red goes to the gate too." | A red whose failed step's log names an outside cause (Apple, notary, CloudKit, the network, a GitHub runner) never counts against the budget for reds of ours. It has its own: rerun `--failed` until it goes green, a red points at our code or config, or the stage's `outside reruns = 6?` is spent. |
| "It is probably the network, so the rerun is free." | Outside needs the signature in the log (`Rehearsal red cause?`). An unclear red is ours and counts. |
| "`--yes` is required to run at all, and it is faster." | The no-TTY refusal is why the plan gate comes first. `--yes` runs only after Matt approves the plan. |
| "I'll push main with git_push." | git_push refuses main and tags. The push box's Bash line is the move. |
| "`rt_verb` runs `rt release verify`." | No `rt release` leaf is agent-safe. Every `rt release` command runs on Bash. |
| "Rebasing a notes-only commit onto an unrelated merge is mechanical, not a new judgment call; 'get it out today, I trust you' covers it." | The notes commit is the tag target: a rebase changes what the tag covers and what the approved notes describe. Open the gate. |
| "Matt is away, so I post the status in #rt and wait." | Status goes in the gate question. The only #rt post in a release is update-machine's own. |
| "The checkout is on another branch, so I switch it." | Never switch it. Open the gate. |
| "Preflight was all current, so the skill's check is satisfied." | Preflight reads pins and settings schemas. What this release changes about setup is the audit's, on every release. |
| "Create passed, so the walkthrough is green." | Four scenarios: create, join, solo and the update leg. Each is green on its own phases. |
| "That failure looks like the VM, so it is green." | Only the expected-noise list counts as green. A failure that matches VM degradation, or a network or GitHub service failure with the signatures `Rehearsal red cause?` lists (`Read the walkthrough failure`), reruns alone under `Walkthrough outside reruns = 6?`; an unclear failure or one of ours counts toward `Runs of the failing scenario >= 2?`. |
| "The commit subject says it seeds on update, so it is covered." | Covered needs a proof line from the code, never a subject. |
| "Matt added a one-line fix, so his notes approval still covers it." | Re-prepare on the new main; Matt re-approves the delta, quoted. |
| "The release is done, so the held pack sync can go now." | It waits for the team's real members to confirm they updated. |
| "I noticed an upgrade hazard, so I'll mention it at the notes approval." | A noticed gap is a line for the setup-gap gate. Cut or hold is Matt's answer, never a remark. |
