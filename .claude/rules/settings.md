---
paths:
  - "packages/rt-client/src/settings/**"
  - "lib/team/**"
  - "packages/settings-kit/**"
  - "scripts/move-*.ts"
---

# Settings

## Settings architecture

Every key any mattstack app reads lives in the suite settings stores behind
the resolver in `packages/rt-client`. Before adding a key, porting config, or
touching `~/.mattstack`, read `docs/settings-architecture.md` (scope model,
registry checklist, defaults and default notes, the call-time HOME and sops footguns).
The working rules for `getSetting`/`setSetting`, scope choice and defaults are
the `rt-settings` skill (`skills/rt-settings/SKILL.md`); this file does not
repeat them.

Shared settings live in an org clone (`~/.mattstack/orgs/<org>/`) as an
org store and one store per team folder. The resolver reads the org layer
and the active team's layer (`activeTeam()` in rt-client). A shared write is
refused unless this Mac's role owns the file
(`packages/rt-client/src/settings/org-roles.ts`, `lib/team/roles.ts`). Read
`docs/settings-architecture.md` and
`docs/superpowers/specs/2026-10-01-org-and-teams-design.md` for the layout,
selection and ownership rules.

From layout 6 the org's data is signed (`docs/superpowers/specs/2026-12-01-signed-org-data-design.md`; "Signed org data" in `docs/settings-architecture.md`).
The org store is guarded by `orgStoreChangeRefusal`
(`packages/rt-client/src/settings/org-store-guard.ts`) in `setSetting`,
`publishTeam` and the daemon's auto-commit scope: below layout 6 a team owner may change only which of their own teams people are on (from 6, only org admins and owners move people), and only an org owner may change `owners`. A team owner may append or remove their own team on a member's
list but never reorder it, since the first team is the start team. For every
role the guard refuses a pending change whose `mattstack.org` roles block is
malformed (admins and owners must be lists of usernames, teams an object);
`hasMalformedOrgBlock` lives beside the guard in `org-store-guard.ts` and
`lib/team/org-store-scope.ts` reuses it.

A team's pack is its Claude plugin at `mattstack/teams/<team>/plugin/`
(`teamPackDir`, `lib/team/team-pack-path.ts`). The older layout, with the
pack nested in a `packs/` folder inside the team folder, is read by
nothing but the detector that names the conversion, and
`lib/__tests__/no-nested-team-pack.test.ts` keeps that spelling out of
source and live docs.

The branch an org clone has checked out is the branch rt reads, syncs and
publishes on that Mac (`orgBranch` in `lib/team/org-branch.ts`), so an admin
can try a breaking change on a branch while every other member stays on the
org's data branch. Team pack installs are the exception: they always read
the data branch (`generatedMarketplaceRef`), so a clone on a trial branch
keeps its packs at the data branch's last local commit. From layout 4 the
data branch is the marker's `dataBranch` (`mattstack` by default;
`dataBranchOf` in `lib/team/org-branch.ts`) and
`main` keeps only a pointer (`lib/team/main-pointer.ts`): the root file
`.mattstack.jsonc` (`POINTER_REL`, with a header saying what the data
branch is), or on an org that moved before it existed the old
`mattstack/mattstack.jsonc`. Every reader takes the root file first and the
folder file second: `markerState` on a copy, `showMarkerAt` (in
`lib/team/org-layout.ts`) for a `git show` at a ref, so org detection, the
`org.branch` row, the daemon's pull gate and the data-branch move all read
either. `scripts/move-pointer-to-root.ts` moves an org's pointer in two
admin-only phases, each a dry run until `--write`: `add` puts the root file
beside the folder file (safe for every rt), `drop` deletes the folder file
and refuses without `--members-confirmed`, because rt v2.25.1 and older read
only the folder file and rt keeps no record of members' versions. Its
commits go to `main` from a scratch repo and name no tickets, since the host
repo can be employer-visible.
Each Mac also keeps `dataBranch` in its team record
(`~/.mattstack/rt/teams/<org>.json`), written by join, the data-branch move
and the `org.folder` step (`rememberDataBranch` in
`lib/team/org-data-branch.ts`, never for this Mac's trial and never
overwriting a different branch), with `dataBranchTip`, origin's last known
tip of it. `knownDataBranch` (`lib/team/org-branch.ts`) reads the record,
then the copy's own marker, and every recovery uses it before main's
pointer: a copy on `main` or a branch with no org store moves back, a
detached copy's fix and the `org.branch` row's fix name the data branch,
never `main`.
Never hard-code `main` for the org clone's data: publish, team sync, pack
sync, `rt team status` and the conversion scripts follow the checkout or
the marker. `main` is named only where the pointer is read or written.
`rt team create` starts a new org on its data branch, with the data
branch's README and the root pointer alone (an older rt never reads it: every
invite seals the data branch, and a clone made from one never reads `main`), and `publishTeam`
pushes the pending pointer to `main`, refusing a non-empty origin. An org
admin's publish from the data branch also brings its README to the current
words (`DATA_README`). `rt team invite` takes the data branch from
`knownDataBranch`, else `main`'s pointer, and refuses unless the clone is on
it (`main` for a layout 3 org, which has no data branch); the invite seals `dataBranch`, and `rt team join` clones
that branch alone, then narrows the cone after the redeem. An invite naming
no branch reads the pointer, then tries `mattstack`, then refuses with
`invite-no-data-branch`.
`lib/team/data-branch-guard.ts` watches for two losses the forge's
protection does not stop. The `org.data-branch` row (every Mac) and the
daemon's `org-guard` sweep report a data branch gone from origin while this
copy has it; `rt team restore-data-branch` (owners and admins) shows the
push, pushes the copy back with `--yes`, re-protects the branch through
forge access, and refuses a copy behind `dataBranchTip`. The `org.main` row
(admins) and the same sweep report org files merged onto `main`. rt puts no
CI or other tooling on the host repo.
`rt team branch use <name>` (`lib/team/trial-branch.ts`; org admins and
owners) switches the clone in place to a trial branch and records it in
the team-local record. On a layout 4, 5 or 6 clone a missing branch is made from
the data branch's published tip; on a layout 3 clone only an existing
branch holding the org store is accepted (a script `--no-pointer` trial),
since there is no data branch to start from; a new trial of a signed org re-signs every scope for its own name, so it needs this Mac's trust record and key (`trial-branch-unsigned`). A target is a trial unless it
is the data branch origin `main`'s pointer names, or `main` itself when it
names none, so `rt team branch use main` (layout 3) or `rt team branch use
<dataBranch>` (layout 4, 5 or 6) returns and clears the trial, leaving unpushed
trial commits on the local trial branch (`leave`), never carried; going back
resumes them (`keepLocal`). `rt team status --json` carries `trial`. The trial flow is
the script with `--data-branch <trial> --no-pointer --write`, then `rt team
branch use <trial>` on the dev app's Mac. The daemon auto-commits only on an approved branch, the
data branch or the recorded trial (`approvedBranches` in
`lib/team/approved-branch.ts`); the `org.branch` row says when it is paused.
Each Mac's sparse cone follows its role (`coneFor` in `lib/team/org-cone.ts`):
org owners and admins hold `.claude-plugin` and `mattstack`, everyone else
the org files and their teams. The one shared `.claude-plugin/marketplace.json`
still lists every team's pack as `./mattstack/teams/<team>/plugin` and is
never edited for an install. Claude Code loads a directory-source plugin from
its source folder, so rt registers a per-Mac generated folder instead:
`~/.mattstack/rt/marketplaces/<org>/.claude-plugin/marketplace.json`
(`generatedMarketplaceDir` in `lib/rt-paths.ts`, written by
`writeGeneratedMarketplace` in `lib/setup/generated-marketplace.ts`). It keeps
the org file's `name` and turns each entry into a `git-subdir` source (a
`file://` URL to this Mac's org clone, the pack's path, `ref` = the data
branch), built from `git show <ref>:.claude-plugin/marketplace.json`, so it
lists only what is committed there and a sparse cone missing other teams'
folders does not matter. Claude then loads the cache copy. Re-registering it
is a same-name `claude plugin marketplace add`, never `marketplace remove`,
which uninstalls every plugin. A dropped team folder with changes stays, and
the `org.sparse` row names it.
The org marker carries a layout version (`layout` in `mattstack/mattstack.jsonc`;
an explicit positive integer wins, and absent reads as 2 for `role: "org"` and 1
for a one-team `role: "team"`, a fixed default (`ORG_LAYOUT_ABSENT_DEFAULT`),
never `ORG_LAYOUT`, so a bump never reads an unconverted repo as ready). Every
marker rt writes carries an explicit `layout`: `rt team create` writes
`ORG_LAYOUT`, `scripts/move-team-packs-to-plugin.ts` writes 2,
`scripts/move-to-team-directory.ts` writes 3, and
`scripts/move-to-data-branch.ts` writes 4 with `dataBranch`
(`--data-branch <name>`; `--no-pointer` leaves `main` alone for a trial;
a pointer `main` refuses lands on `<data branch>-pointer`), and
`scripts/move-to-block-packs.ts` writes 5 on the checked-out branch, keeping
`dataBranch`, once every pack is in block form (no pointer on `main`).
`scripts/move-to-signed-data.ts` writes 6 and signs every scope in the same
commit. `ORG_LAYOUT` in `lib/team/org-marker.ts` is 6 (signed org data);
layouts 3, 4, 5 and 6 (`READABLE_LAYOUTS`) share every path, so all four are readable. It moves only with a breaking change to the repo's shape or to the shared settings' shape, never with a
release; the admin's runbook for such a change is the `rt-settings` skill
(`skills/rt-settings/SKILL.md`, "Changing the org repo's layout"). `orgLayoutState` (`lib/team/org-layout.ts`) is the one classifier
every reader uses, and it shares `pickOrgClone` with `readZonesFrom`: a clone
needs `.git/config`, the first by name holding the org store wins, else the
first org-kind clone, and a stale folder beside it is skipped. A clone on a
layout outside `READABLE_LAYOUTS` is `waiting`: materialize writes nothing, `rt skills` verbs
(`rt skills init` too) draw a `refused` note and exit 2, the migrations that
read the org skip, and the `org.layout` row reads a clone below the readable layouts
as a calm `skipped` row and a clone above it, or a held pull, as `needs-you`
with the update step.
The daemon's team pull holds a clone whose fetched tip is above `ORG_LAYOUT`
(`layoutGate` in `lib/daemon/home-snapshot.ts`, `git show` under `LC_ALL=C`),
so an older app never fast-forwards onto a layout it cannot read; a git
failure other than a missing marker throws, and the engine logs it once and
lets the pull through. A layout 3 clone whose `main` now holds a pointer is
held with a `moved` verdict instead: `convergeDataBranch`
(`lib/team/org-data-branch.ts`) moves it in place onto the data branch when
it is clean, from the daemon, `rt team pull` and, on a Mac with no daemon
running, the `org.folder` step. A HEAD marker naming a data branch counts as
layout 4 only when HEAD holds the org store (`headHoldsOrgStore` in
`lib/team/org-layout.ts`), so a clone a hand pull or an older rt left on
`main`'s pointer moves too; the daemon asks the gate on an up-to-date pull
for that reason, where only a `moved` verdict holds;
unpublished org commits are cherry-picked across, and a dirty clone, a
detached HEAD, or commits outside the data paths or that clash hold the
move, as does a local copy of the data branch holding commits origin lacks
(the move never resets it). The `org.layout` row names the first three; a
clash or such a branch shows only when the move tries (`moveBlocker` cannot
see it), in `rt team pull`, the setup update and the daemon log. `team.sync` gives a held clone
no remedy. After every pull that moves a clone, or a signed pull that changes
where a scope serves from, the daemon converges (`createOnPulled` in
`lib/daemon/team-snapshots.ts`), then runs `composePullHooks` over the
intercept hook, `createMaterializePullHook` and `createToolNoticePullHook`.
Any other pull that finds nothing new runs only the tool-notice hook, through
`afterUpToDatePull`.
The old `~/.mattstack/teams/` root is legacy: `lib/__tests__/no-legacy-teams-root.test.ts`
keeps it out of source, and the `org.folder` step of `rt setup update` moves a
clone found there.

An org's name is its marker's `org` (`mattstack/mattstack.jsonc`), and the
clone's folder follows it: the `org.folder` step converges the folder, the
`rt/teams` and `rt/invites` records, the repo index and the Claude
marketplace on every `rt setup update` and full `rt setup apply`, and, with no
daemon running, moves a layout 3 clone onto its data branch and narrows its
sparse cone (`convergeDataBranch`; a running daemon makes that move on
`org.pull`'s round trip) but writes nothing else into the clone. `rt team rename <name>` (admins only) commits and
publishes the new marker and converges this Mac at once; a member's Mac
follows at its next update. The `${org}` placeholder and its deprecated
`${team:<name>}` alias are described in `docs/settings-architecture.md` and
the `rt-settings` skill; shared stores keep the alias until every member
runs an rt that knows `${org}`. Read
`docs/superpowers/specs/2026-10-06-orgs-root-design.md` before touching
converge, rename or either placeholder.
