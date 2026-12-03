---
name: rt:settings
description: Use when reading or writing any mattstack app setting (rt, deck, mr-board, gitq, console), adding or registering a settings key, choosing its scope (org/team/user/machine), reading or writing another team's value, porting an app's config file into ~/.mattstack, changing a setting from a script, writing a setup migration (MigrationDef) that would touch the org or team stores, or writing code that reads configuration from anywhere other than the settings resolver (a hand-edited settings jsonc, an invented config file or store path, an env var for something a human configures). Also use when a setting resolves undefined (or getSetting throws unknown-key) for a key that looks configured, and when the org repo's shape changes in a way an older rt cannot read (bumping ORG_LAYOUT, writing a conversion, trying a new org layout on the dev app, or an org.layout row that reads skipped or needs-you).
---

# The settings contract

Every mattstack app setting is a declared key in the suite settings stores,
resolved by one shared resolver. The instinct "just write a config file" —
or "just sed the jsonc" — is the bug this contract exists to prevent.

## The contract

1. Read with `getSetting`, write with `setSetting` — from
   `@mattstack/rt-client` in apps, from `lib/settings/resolve.ts` /
   `lib/settings/write.ts` inside the mattstack repo, and `rt settings
   get/set/list/explain` from shells and scripts (a `set` takes a JSON
   value, so wrap string values in JSON double-quotes: a literal as
   `'"matt"'`, a shell variable as `"\"$var\""`; and it always names its
   scope with `--scope org|team|user|machine`, since scope is never
   inferred). Never edit a settings `*.jsonc` by hand (sed/jq included),
   never invent an app config file, never construct a store path —
   `setSetting` preserves comments and refuses malformed or duplicate-key
   files that a hand edit would silently corrupt into a store that reads
   as empty.
2. Every key is DECLARED: a registry row in
   `packages/rt-client/src/settings/registry-defs.ts` (type, allowed scopes,
   merge, description, and a `default` or `defaultNote` per line 5).
   Before the console can edit it, a new key also needs a zod schema in
   `registry-schemas.ts` (every key, scalars too), examples in
   `schema-examples.ts`, a title or description (`.meta`) on every object
   property, a console group in
   `apps/console/src/app/settings/groups.ts` and a regenerated lock
   (`bun run cli.ts settings schema lock`), enforced by
   `registry-console-ready.test.ts`, `schema-examples.test.ts` and the
   console's `groups.test.ts`. An explicit `getSetting` of an undeclared key
   THROWS; an undeclared key found in a store file warns and is skipped.
   A new key is the registry row first, then delivery: rt itself sees the
   row immediately. Board, console, deck and gitq link rt-client as an
   in-tree `workspace:*` package, so the next `bun install` (root
   `postinstall` rebuilds rt-client's `dist/`) or turbo build picks up the
   new key; deck and gitq additionally bundle rt-client into their own
   compiled binaries, so each needs a rebuild at the next release to ship
   it. gitq's npm bundle (`dist/gitq.js`) also carries rt-client, so an
   npm-installed `gitq` only sees the key after `bun run release` from
   `apps/gitq`; the add-a-key checklist in the routed doc carries the real
   per-consumer delivery steps. A key that resolves undefined (or throws
   unknown-key) in one app while `rt settings` knows it is a stale
   `dist/` (rebuild rt-client), not a missing value.
3. Scopes, weakest to strongest: `default < org < team < user < org.repo <
   team.repo < user.repo < machine < machine.repo`. Most-specific wins:
   machine outranks user outranks team outranks org. Pick the scope by whose
   intent it is: the same for every team in the org goes to `org`, how one
   team works goes to `team`, this human on every machine goes to `user`,
   this machine only goes to `machine`. Every key that allows `team` also
   allows `org`. Path literals are legal only in the machine store; a
   shared value names a path with a variable the resolver expands on read:
   `${repoRoot}`, `${worktree}`, `${home}`, or `${org}` (the org clone's
   root, so `"bun ${org}/mattstack/scripts/hook.sh"`; the clone is sparse
   (cone mode): an org owner's or admin's holds `.claude-plugin/` and
   `mattstack/`, anyone else's holds `.claude-plugin/`, `mattstack/org/`
   and their own teams' folders, plus the files directly under each of
   those folders' parents, so a path under `${org}` must name something
   the Mac's role reaches). `${team:<name>}` is a
   deprecated alias for `${org}` that ignores the name and warns, and both
   throw on a Mac with no org. An older
   rt passes `${org}` through verbatim, so an org or team store keeps
   `${team:<org>}`, in existing values and new ones, until every member
   runs an rt that knows `${org}`; then one commit rewrites them all. A
   machine store takes `${org}` now.
   The `team` layer is the ACTIVE team's folder only; other teams' folders
   are never folded in. The active team is the one `mattstack.activeTeam`
   names when the roster lists you on it, else your first roster team; a
   Mac with no stored forge username takes the folder `mattstack.activeTeam`
   names when it exists. Name one to reach it: read with
   `getSetting(key, { team: "gadgets" })`, write with
   `setSetting(key, value, "team", { team: "gadgets" })` or
   `rt settings set <key> <value> --scope team --team gadgets` (`--team`
   goes only with `--scope team`). A team write that names no team lands in
   the active team, and is refused when there is none. An `org` write takes
   no name.
   The row's `merge` says how layers combine: `replace` (strongest layer
   wins), `deep` (objects merge field by field, so the org can hold one
   field of an object and a team another), `add` (arrays from every
   layer, user and machine included, concatenate weakest first with
   duplicates dropped; `claude.plugins` and `claude.marketplaces` use it,
   and `getSetting` also returns `items` with each item's layers).
4. The stores are git-backed and travel — scope lives in the filename. The
   user store (`user/settings.user.jsonc`) AND the machine store
   (`user/local/<machine-key>/settings.local.jsonc` — tracked, keyed per
   machine) live in the personal home repo (`~/.mattstack/user` IS that
   repo), and the home-snapshot daemon auto-commits and pushes them within
   ~80s. The org store
   (`~/.mattstack/orgs/<org>/mattstack/org/settings.org.jsonc`) and each
   team store
   (`~/.mattstack/orgs/<org>/mattstack/teams/<team>/settings.team.jsonc`)
   live in the one org repo on this Mac, which the team sync engine
   commits and pushes the same way, so an `org` or `team` write reaches
   every member with no hand commit. The engine reads, pulls and pushes the
   branch the clone has checked out (`orgBranch`), auto-commits only on
   the org's data branch or a trial branch `rt team branch use` recorded
   (the `org.branch` row of `rt setup status` says when it is paused), and
   never pulls a clone onto a tip whose layout is above this rt's
   `ORG_LAYOUT` (the section below). `setSetting` prints a tip only when that sync cannot
   run. Which team you work as is `rt team use <team>`, which also swaps
   the team pack and restarts the apps that read it; the org-only
   `mattstack.directory` holds each team's review channel and Linear key. Roles in the org's `mattstack.org` setting decide
   who writes: an org owner writes anything (`owners` empty means the admins
   are the org owners), an admin writes the org store except `owners` and
   every team's, a team's owner writes that team's store and, in the org
   store, only which of their own teams people are on (`rt team members add
   <user> --to <team>`, `drop <user> --from <team>`), and a member writes
   neither. `orgStoreChangeRefusal` judges every org store write. A refused
   team write names that team's owners, then the org's admins; a refused
   org write names the admins, or the org owners when an admin tries to
   change `owners`.
5. A key's default lives in its registry row and nowhere else: `default:`
   for a key whose app falls back to a fixed value or to an empty `[]`/`{}`,
   and `defaultNote:` (one short plain sentence the console shows) for a key
   with none, such as an identity, a trust grant, a required value or one
   computed from the machine. `registry-console-ready.test.ts` fails a row
   with neither. A reader takes `getSetting(k).value`, which carries the
   default, and adds no `?? fallback` of its own. Whether anyone set a key
   is a provenance question: `unwritten(key)` or `onlyDefault(resolved)`
   (`lib/settings/presence.ts`; in an app, `resolved.provenance`), never
   `.value === undefined`, which a default makes always false
   (`lib/__tests__/no-presence-by-undefined.test.ts`). Any registry block's
   own comment binds every row added under it.
6. A secret is never a setting: tokens and keys live in the sops-encrypted
   secrets store, read env-first, then the daemon's token-gated
   `secrets:read`.
7. Repo-scoped sections key on the RAW `host/path` identity, never the
   serialized `remote:…` wire form — the rt:repo-identity skill owns that
   boundary.
8. A `repoOnly` key (`rt.roles`, `rt.intercepts`, `rt.worktrees`,
   `rt.worktreeReadyApproval`, `rt.hooks`, `rt.sync`, `rt.branchNaming`,
   `rt.presets`, `rt.variations`, `rt.dopplerTemplate`, `rt.ignoredMrs`,
   `board.codeowners`, `chat.autoSignIn`)
   lives only in repo sections: every write names the repo (`--repo`,
   `repoIdentity`), and a global value is refused on read and write. The
   same value for several repos is one write per repo; a convention for
   every team goes in each repo's section of the org store, one team's in
   that repo's section of the team store. `rt.gitStatus` is the one
   per-repo key that also takes a global value.

`rt settings explain <key>` shows per-scope provenance and is the first
move on any "why is this value what it is" question.

## Adding a code setting

A code setting's value is team code: a TypeScript function a team writes
and a host app runs, such as the board's `board.code.ready`. It is never a
stored value, so `getSetting` and `setSetting` do not apply to it. Adding
one takes these parts:

1. **The registry row**, in `registry-defs.ts`: `type: "code"`,
   `scopes: ["team"]`, `merge: "replace"`, a `defaultNote` naming the
   built-in function (`"The board's built-in function."`), and a `code`
   block (`CodeMeta`): `{ host, params, returns }`, with each parameter and
   the return type named as the host's types file declares them. No
   `default` and no zod schema (`registry-console-ready.test.ts` refuses a
   schema on a code row).
2. **A global types file** in the host, written as global declarations so
   team code names its types with no import (the board's is
   `apps/board/src/code/api.d.ts`). It only grows: a change to an existing
   type bumps the host's code API version.
3. **The default**, one file per key under the host's `defaults/` folder,
   written against those types. The host serves the defaults and the types
   file as generated text (the board's `defaults-text.generated.ts` and
   `api-text.generated.ts`, from `packages/code-settings/scripts/gen-texts.ts`;
   a new host adds its paths there), and answers `/code/types` with them so
   the console's editor can load and check code.
4. **A host runner** that reads the pair with `readCode` (served data only),
   runs the `.js` in `@mattstack/code-settings/sandbox`, checks the return
   value, and on any failure uses the host's own computation with a warning
   (the board's is `apps/board/src/code/runner.ts`).

The files live in the team's folder, `mattstack/teams/<team>/code/<key>.ts`
and `<key>.js`; `writeCode` writes the pair and `readCode` reads the copy
signed org data serves, never the working tree (on an unsigned org
it answers `unsigned`). `.claude/rules/code-settings.md` in the mattstack
checkout has the read and run rules.

After a TypeScript bump (the catalog's `typescript`), and after changing a
host's types file or a default, run `bun run gen:code-texts`: it regenerates
the TypeScript lib texts `checkCode` loads (`libs.generated.ts`) and each
host's generated texts.

## Changing the org repo's layout

First, which tool a change takes:

- **Only this Mac** (user or machine settings, local files, cron, app
  config): a setup migration (`MigrationDef`).
- **The org or team stores, even one added key or one seeded value**: never
  a migration.
  - A value older apps ignore or read correctly (a new key, a value every
    team should get once): no layout bump. The admin writes it with
    `rt settings set <key> <value> --scope team --team <team>`, once per
    team (or `--scope org`), or with a one-off script the admin runs.
  - A shape an older app would misread or lose (a moved, renamed or deleted
    key, a moved folder): a layout change, an `ORG_LAYOUT` bump plus a
    conversion script the admin runs, by the runbook below.

Why: a migration runs unreviewed on the first admin Mac that launches, on
whatever branch the clone has checked out, and sync carries the result to
every member, older apps included. CI (`no-shared-store-migrations`) and the
runtime both refuse a migration that writes the org or team stores.

A layout change is a change to the org repo's shape that an older rt cannot
read: a moved folder, a renamed store, or a change to the shape of the
shared settings that an older app would misread or lose, such as a
conversion that moves keys into a new org key and deletes the old ones (the
team directory did this). Each gets the same `ORG_LAYOUT` bump and branch
flow below. The marker
(`mattstack/mattstack.jsonc`) carries `layout`; `ORG_LAYOUT` in
`lib/team/org-marker.ts` is the highest layout this rt reads, and it moves
only with such a change, never with a release. A clone on a layout outside
`READABLE_LAYOUTS` (3, 4, 5 and 6, which share every path) is
`waiting`, not a failure: materialize writes nothing, the `rt skills`
verbs refuse with the waiting sentence, the apps run as on a Mac with no
org, and the `org.layout` row of `rt setup status` says why. The daemon
never pulls a clone onto a tip above its `ORG_LAYOUT`: it holds at the last
commit it reads and the row says to update the app (every app from v2.21.1
on holds this way; `rt team pull` and `rt skills sync` hold too). rt reads,
syncs and publishes the branch the clone has checked out, so an admin can
try the new shape on a branch while every member stays on the data branch.
Automatic org migrations, where rt converts the admin's clone itself, are
a planned follow-up and not built: the conversion is a script the admin
runs once.

From layout 4 the org's data lives on its own branch (`mattstack` by
default), named by the marker's `dataBranch`, and `main` keeps only the
marker as a pointer. The two branches share no history: the data branch is
never merged into `main`, nor `main` into it. `rt team invite` reads
`main`'s pointer and refuses unless the clone is on the branch it names
(`main` itself for a layout 3 org, whose `main` holds no pointer);
the invite carries `dataBranch`, and a join clones that branch alone. An
admin tries a change on a trial branch with `rt team branch use
<name>` (org admins and owners): it switches the clone in place and
records the trial so the daemon auto-commits there. On a layout 4, 5 or 6 clone it
makes the branch from the data branch's published tip when origin has
none. On a layout 3 clone it switches only to an existing branch, such as
one the conversion script made, because there is no data branch yet to
start from. It refuses a branch that holds no org store, and the switch
holds while the clone has unsaved changes or unpublished commits. Whether
a target is a trial is decided by origin `main`'s pointer: the data branch
is the `dataBranch` it names, or `main` itself when it names none.
`rt team branch use main` (layout 3) or `rt team branch use <data
branch>` (layout 4, 5 or 6) switches back and clears the trial. On a signed
org (layout 6) a new trial re-signs every scope for its own name, so it needs
this Mac's trust record and signing key (else `trial-branch-unsigned`).

From layout 6 every scope is signed, so every later conversion script
(`scripts/move-*.ts`) signs as its last step through `commitSigned`, with
the running admin's key.

In this order:

1. **Land the rt change on main** (a PR, as any rt change): bump `ORG_LAYOUT`, write the readers
   for the new shape, and write the conversion script. Layout 2's is
   `bun scripts/move-team-packs-to-plugin.ts <clone-dir> --admin <username>`
   layout 3's is
   `bun scripts/move-to-team-directory.ts <clone-dir> --admin <username>`
   layout 4's is
   `bun scripts/move-to-data-branch.ts <clone-dir> --admin <username>`
   layout 5's (every pack in block form) is
   `bun scripts/move-to-block-packs.ts <clone-dir> --admin <username>`
   and layout 6's (signed org data) is
   `bun scripts/move-to-signed-data.ts <clone-dir> --admin <username>`
   (each plans; `--write` acts; layout 6's shows the roles and every file
   first and asks before it signs). A conversion to layout 3 or later
   also writes `layout: <n>` in the marker. Every marker rt writes carries
   an explicit `layout` (`rt team create` writes `ORG_LAYOUT`, the layout 2
   script writes 2, the layout 3 script writes 3, the layout 4 script
   writes 4 with `dataBranch`, the layout 5 script writes 5 and keeps
   `dataBranch`, the layout 6 script writes 6 and signs every scope), and a `role: "org"`
   marker with no field reads 2, a fixed default
   (`ORG_LAYOUT_ABSENT_DEFAULT`) that never follows the bump, so an
   unconverted clone never reads as ready.
2. **Test it on the dev app** (not for layout 4, 5 or 6: see their paragraphs
   below the steps). The dev app runs rt from the shared checkout (the one
   `rt dev setup` recorded, else
   `~/Documents/GitHub/mattstack`), which sits on main, so once the change
   is merged, pulled there and the daemon restarted (rt:build-dev-app's
   pull and restart, with its #rt notice) its rt reads the new layout and
   your own clone, still on the old layout, reads as waiting. Put the clone
   on a branch and convert there: in `~/.mattstack/orgs/<org>`,
   `git switch -c <branch>` and `git push -u origin <branch>` (the script
   needs origin to have the branch); turn team sync off on this Mac
   (`rt settings set rt.teamSnapshot '{"enabled": false}' --scope machine`,
   then `rt daemon restart`; the script refuses while sync is on, since
   sync could publish the move before you review it); run the script with
   `--write`; review with `git show`; `rt team publish`; turn sync back on
   (`rt settings unset rt.teamSnapshot --scope machine`, then
   `rt daemon restart`). `rt setup status` now shows `org.layout` as
   `ready` on your Mac, read from that branch, and members' clones stay on
   main. Use it until you are happy; to try again, reset the branch and
   rerun the script.
3. **Merge the converted branch into the org repo's main** (not for layout
   4, 5 or 6: their data lives on the data branch; see below), before or after
   the release. Merge first: every member's daemon holds at the last
   old-layout commit and their row names the app update, so nothing on
   their Macs changes until they update. Release first: a member on the new
   app sees the waiting row and runs without their org settings until the
   merge lands. Before merging, check the branch keeps the marketplace name
   and plugin name in `.claude-plugin/marketplace.json`: a renamed
   marketplace is a new registration no member's Mac can make.
4. **Release the rt that reads the new layout** with rt:release. If any
   member could be on an app older than the gate (below v2.21.1), declare
   the intermediate update in `rt-tray/sparkle-minimum-update`
   (`release=<this version>`, `minimum=<the latest published release>`,
   which must be v2.21.1 or later). The release's appcast step
   (`scripts/release/appcast.sh`) refuses unless the published feed
   already carries the minimum's item, and the prepare leg of rt:release
   checks `releases/latest` before the tag.
5. **Members convert on their own.** On the new app, the daemon's next pull
   fast-forwards the clone onto the converted commit, and its pull hooks
   update the pack plugin and rewrite the bindings; a launch's `rt setup
   update` (`org.folder`, `org.pull`, migrations, then the update-safe
   steps) sees a ready org. Nobody but the admin runs the conversion.
6. **Delete the branch** (not for layout 4, 5 or 6; see below) once main holds
   the conversion and every member is on the layout release, and switch
   your clone back: `git switch main`.

Layout 4's conversion has its own shape, so steps 2, 3 and 6 above do not
apply to it. The script creates the data branch from scratch (`--data-branch
<name>`, default `mattstack`) holding `mattstack/`, `.sops.yaml`,
`.claude-plugin/`, `.gitignore` and a `README.md`, then commits to `main` a
pointer: the marker alone. A run refuses when origin already has the data
branch or, without `--no-pointer`, the `<data branch>-pointer` branch. When
`main` refuses the push, the pointer goes to `<data branch>-pointer` and the
script says to land it by the repo's own rules, for example a merge
request. `--no-pointer` pushes only the data branch and leaves `main`
untouched, so no Mac moves. To try the conversion first, run the script
with `--data-branch <trial> --no-pointer --write`, then `rt team branch
use <trial>` on the dev app's Mac; no other Mac switches to it. After
pushing a pointer the script prints `rt team pull` first, since forge
access reads this Mac's own copy, which is still on `main` (this Mac's
daemon must run v2.25.0 or later), then the forge-access steps (`rt team
manage-membership on`, then `rt team forge-access --apply`); with
`--no-pointer` it prints how to try the branch instead. Once the pointer is on `main`, each layout 3 clone on an updated app moves
onto the data branch in place: the daemon's pull holds with a "moved"
verdict and runs the move when the clone is clean, and `rt team pull` runs
the same move, as does the `org.folder` step of `rt setup update` on a Mac
with no daemon running. A clone an older rt or a hand `git pull` left on
`main`'s pointer (its marker names the data branch, but it holds no org
store) moves the same way. Unpublished
org commits are carried across; a dirty clone, a detached HEAD, or commits
that touch paths outside the org's data or clash hold the move. The
`org.layout` row names the dirty, detached and outside-the-data holds; a
clash shows only when the move tries, in `rt team pull`, the setup update
and the daemon log.

Layout 5's conversion runs on a data-branch org, so steps 2, 3 and 6 above
do not apply to it either; the admin order in the docs' Teams and invites
page ("Moving to block packs") is the runbook. Never merge into `main` or
switch the clone to `main`: `main` holds only the pointer, and org data
merged there is what the `org.main` row says to revert. Instead: turn team
sync off; `rt team branch use <trial>` (made from the data branch's
published tip); convert every pack there and `rt team publish`; run
`bun scripts/move-to-block-packs.ts <clone-dir> --admin <username>`, then
again with `--write` (it sets `layout: 5` in the branch's marker, keeps
`dataBranch`, writes no pointer on `main`); review with
`git -C <clone-dir> show`; `rt team publish`; turn sync back on. After the
release, merge the trial branch into the data branch on the forge, then
switch back with `rt team branch use <data branch>`. Never merge the trial
branch locally and push the result to the data branch. Then `rt team pull`
and run the script once more without `--write`: on a layout 5 clone it
checks every pack and names any old slot key the merge brought back. Order
against the release: merge after it. Since `READABLE_LAYOUTS` still
includes 4, a member on the new app reads either layout and never sees a
waiting row; a member on an app that reads only up to 4 holds its org pull
until it updates, so a merge before the release would hold every member's
pull.

Layout 6's conversion signs the org's data, so steps 2, 3 and 6 above do
not apply, and it never runs on a trial: every manifest names the branch it
was signed for, and one signed on a trial reads as tampered on the data
branch, so from layout 6 on a trial is never merged on the forge; what a
trial proves comes back as fresh signed changes on the data branch. Convert
after the release, since an app that reads only up to 5 holds its pull on a
layout 6 tip. On the data branch itself: register your signing key
(`rt team keys register`; the conversion refuses until the forge lists it);
turn team sync off; run `bun scripts/move-to-signed-data.ts <clone-dir>
--admin <username>` and read the review (the roles block first, then every
file and who last changed it; owners and admins with no key yet are
listed); run it again with `--write`, which asks before it signs every scope
in one commit, writes your own trust record, pushes, and on a GitLab
project in a group pins the conversion commit in a CI/CD variable on the
group; turn sync back on. Only an Owner of the group can write the pin, so
if the script says GitLab refused it, a group Owner runs `rt team pin-root`.
GitHub and a GitLab personal namespace keep no pin, so a recovery there needs
a Mac that trusts the org.
Each member's Mac accepts the conversion once, judged by its own roles from
before the conversion; a Mac that cannot asks for an anchor, which an admin
issues with `rt team anchor issue <username>`.

The gate itself reached the old line as v2.21.1, a patch release tagged from
`release/v2.21.x`, a branch cut from the v2.21.0 tag because main already
carried the breaking change; a fix that must reach Macs before the next
minor goes the same way.

## Where the details live

| Need | Read |
|---|---|
| Full architecture: three-layer rule, store files on disk, resolver semantics, the add-a-key checklist, defaults and default notes, the porting history, the marker's layout version, footguns (call-time HOME, stale copies, sops cwd) | `docs/settings-architecture.md` in the mattstack checkout (on a dev Mac the one `rt dev setup` recorded, else `~/Documents/GitHub/mattstack`; the app bundle's skills folder carries no docs) |
| Which identity form keys what — raw vs serialized | `docs/repo-identity.md`, same checkout |
| Per-app key tables (which key, which scope, what shape) | `docs/superpowers/specs/2026-08-20-suite-settings-migration.md`, same checkout |
| Resolver API | `packages/rt-client/README.md`, same checkout (every consumer links the workspace package; nothing is published) |
