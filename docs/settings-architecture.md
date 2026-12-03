# The mattstack settings architecture

How every mattstack app (rt, deck, board, gitq) declares, reads, and writes
human-intent configuration. Read this before adding a key, porting an app, or
building anything that touches `~/.mattstack`. The dated design records live in
`docs/superpowers/specs/` (2026-08-20 suite spec, [2026-08-21 re-root spec](superpowers/specs/2026-08-21-home-repo-reroot.md)) and
Linear (MAT-374, RT-30/31/32); this file is the live contract.

## The three-layer rule

Every piece of app state is exactly one of:

1. **Human intent** → a settings store (git-backed, this document).
2. **Secret** → the sops/age-encrypted store under `user/secrets/` — NEVER a
   settings store, never plaintext on disk. Consumers read env-first, then the
   rt daemon's token-gated `secrets:read` verb (`lib/daemon/handlers/secrets.ts`,
   per-caller scopes with explicit whitelists).
3. **Runtime** → plain files under `~/.mattstack/<app>/` (state dirs: `rt/`,
   `deck/`, `shepherdr/`, `repos/`, `ci-attendants/`, `work/`). Machine-local,
   re-derivable or acceptable-to-lose, never in git.

If something is neither re-derivable nor declared, it is mis-filed — promote it
to a store or the secrets layer.

## Stores and scopes

Scope order, weakest first:
`default < org < team < user < org.repo < team.repo < user.repo < machine < machine.repo`
(VS Code-style most-specific-wins; repo sections are keyed by normalized remote
identity `host/path` — the RAW form, never the serialized `remote:…` wire form
that keys everything outside the settings stores; [repo-identity.md](repo-identity.md)
is the contract for which form goes where). On disk — scope in the filename,
identity in the path:

| Scope   | File | Tracked in |
|---|---|---|
| org     | `~/.mattstack/orgs/<org>/mattstack/org/settings.org.jsonc` | the org's repo, shared by every team |
| team    | `~/.mattstack/orgs/<org>/mattstack/teams/<team>/settings.team.jsonc` | the same repo, one folder per team |
| user    | `~/.mattstack/user/settings.user.jsonc` | the personal repo (`mattstack-home`) |
| machine | `~/.mattstack/user/local/<machine-key>/settings.local.jsonc` | the personal repo — tracked and KEYED per machine ("travels keyed"); machines never share a profile |

`~/.mattstack` itself is a plain directory, not a repo — `~/.mattstack/user` IS
the personal repo. The machine key is the hostname slug, overridable by the
untracked `~/.mattstack/machine-key` file; `machineKey()` in `lib/rt-paths.ts`
is the authority (override honored only as a safe single path segment). The rt
snapshot daemon auto-commits and pushes the personal repo (debounced; claimed
zones in `user/snapshot-owners.jsonc` excluded; `rt home claim|release`), so
every store write becomes a `snapshot:` commit within ~80s — by design.
The same engine runs one instance per org clone under `~/.mattstack/orgs/`
(`rt.teamSnapshot`, machine scope): it
commits only `mattstack/`, `.sops.yaml` and `.claude-plugin/` (never the
org's `packs/` or a team's `plugin/` folder, since packs publish only through
`rt skills sync`; the janitor saves a stale pack edit to a local ref and
publishes nothing), pulls (fast-forward or rebase) at boot, every
`pullIntervalSec` and before every push, and surfaces a rebase conflict as
the `team.sync` checklist row instead of resolving it. The one conflict it
settles itself is a history rewritten upstream: when the clone's commits
ahead of origin add nothing on top of it, the pull resets the clone to
origin (`git reset --keep`, after the layout gate). So a `--scope org` or `--scope team`
write or a `members sync` reaches every member's machine without a hand
commit, publish, or pull (`docs/home-repo.md`, "Team clones").

One org per machine: `rt team join` and `rt team create` refuse to add a
second org clone (`team-already-set-up`) and `rt setup` reports two as the
`team.one-per-machine` row, so the shared layers are always that one org plus
one team of it. A team is a folder under `mattstack/teams/` whose name matches
`^[a-z][a-z0-9-]*$`.

The org clone's folder is the org's name, the `org` field of its marker
(`mattstack/mattstack.jsonc`). `rt team rename <name>` (org owners only) commits
and publishes a new marker; the `org.folder` step of `rt setup update` then
moves each Mac's folder and its `~/.mattstack/rt/teams` and `rt/invites`
records to match, and moves a clone still under the legacy `~/.mattstack/teams/` root.
Every reader keys on the folder, so a Mac that has not converged yet keeps
working under the old name.
The marker also carries the org's layout version (`layout`, read by
`orgLayoutState`); an rt reads layouts up to `ORG_LAYOUT` and the daemon holds a
clone whose fetched tip of the checked-out branch names a higher layout until
the app updates. Layout 2 moved each team's pack into its plugin
(`scripts/move-team-packs-to-plugin.ts`); layout 3 moved each team's Linear key
and review channels into the org's `mattstack.directory`
(`bun scripts/move-to-team-directory.ts <clone-dir> --admin <username>
[--write]`); layout 4 moved the org's data onto its own data branch
(`bun scripts/move-to-data-branch.ts <clone-dir> --admin <username>`); and
layout 5 marks an org whose packs are all block packs
(`bun scripts/move-to-block-packs.ts <clone-dir> --admin <username>
[--write]`), so an app that reads only up to 4 holds its pull instead of
reading block-keyed bindings it cannot merge; layout 6 signs every scope
(`bun scripts/move-to-signed-data.ts <clone-dir> --admin <username>
[--write]`, see "Signed org data" below). A change to the org or team stores is a conversion like these,
or an admin's `rt settings set`, never a setup migration; the rt:settings
skill's "Changing the org repo's layout" is the runbook.

A string value can name paths through a closed set of variables, which the
resolver expands on read: `${repoRoot}`, `${worktree}`, `${home}` and
`${org}`, the current org clone's root. `${team:<name>}` is a deprecated
alias for `${org}`: the name is ignored (it must still be one path segment)
and the first use of each name in a process warns. Shared stores keep `${team:<name>}`
until every member runs an rt that knows `${org}`, since an older rt passes
`${org}` through verbatim. `${org}` and the alias throw on a Mac with no org.
Any other `${...}` (an interceptor's `${port}`) passes through untouched.

The `team` layer is the active team's store only. `activeTeam()` in rt-client
picks it from the org's roster (`mattstack.roster`, each entry's `teams`) and
this Mac's stored forge username (`forgeUsername` in
`~/.mattstack/rt/teams/<org>.json`): the team `mattstack.activeTeam` names
when the roster lists you on it, else the first team in your roster entry. A
Mac with no stored username takes the team `mattstack.activeTeam` names when
that folder exists (reason `setting-only`). A Mac with no active team reads
the org layer alone. Other teams' folders are
never folded in; a caller that needs one reads it by name
(`getSetting(key, { team: "<name>" })`, `setSetting(key, value, "team", {
team })`, `rt settings set --scope team --team <name>`), and a team write
with no name goes to the active team, or is refused when there is none. Every key that allows `team` also
allows `org`; `mattstack.roster` (each entry's `teams`) and `mattstack.org`
(`owners` and `admins`, and `owners` per team) are org only.

Roles, highest first: org owner, admin, team owner, member. `mattstack.org.owners`
lists the org owners; absent or empty, the admins are the org owners. A Mac
running an older rt reads only `admins`, so list new owners in `admins` too
until every Mac has updated. Only an
org owner renames the org or changes `owners`; a plain admin changes anything
else in the org store; a team owner changes only the `teams` array of existing
roster entries, and only for their own teams (`rt team members add|drop`); a
member changes nothing. `orgStoreChangeRefusal`
(`packages/rt-client/src/settings/org-store-guard.ts`) compares the org store
before and after a change and enforces this in `setSetting`/`unsetSetting`,
`publishTeam` (which judges the change by the roles at the remote head) and the
daemon's auto-commit scope (commits judged by the roles at HEAD, pushes by the
remote-tracking ref, failing closed when the roles cannot be read).

## Signed org data

From layout 6 every scope of the org (the org's shared files, and each team
folder) carries a signed `manifest.json`: the sorted list of its files and
their hashes, the org's identity and branch, a `seq` and the hash of the
manifest before it, signed with an owner's or admin's SSH key. A team's
manifests also name their generation, the org link that added the team. The
org scope holds `mattstack/org/keys.json`, the key directory, and the roles
block says who may sign what. The design is
`docs/superpowers/specs/2026-12-01-signed-org-data-design.md`.

- **Writes** go through `commitSigned` (`lib/team/signing/commit-signed.ts`),
  which signs each changed scope on top of this Mac's last accepted link, and
  **pulls** through `checkedPull`, which walks every new link by the rules
  before the clone moves.
- **Trust lives on each Mac**, never in the repo: the trust record under
  `~/.mattstack/rt/trust/<org>/` holds the links this Mac accepted per scope,
  and readers serve shared settings from those accepted links (`servedPath`
  in rt-client's `trust-serve.ts`), so a tampered file is never read.
- **How a Mac starts trusting:** `rt team create` and the conversion script
  write the signing Mac's own record; an existing member's Mac accepts the
  conversion once, judged by its own pre-conversion roles (the bootstrap);
  every other Mac takes an anchor, sealed into an invite or handed over with
  `rt team anchor issue <username>` and `rt team anchor accept`.
- **Owner and admin verbs:** `rt team keys register` and `rt team keys reset`
  manage this Mac's signing key on the forge; `rt team review <scope>` keeps
  or puts back a change signed by someone who lost access; `rt team adopt
  <scope>` (an org owner, at a terminal) picks a side where the history split
  or a restore stopped; `rt team recover --owners <u1,u2>` lets a repo admin
  on the forge re-root an org whose owners and admins are all gone, after
  it shows whose loss of access it checked and they confirm (`--yes` off a
  terminal). Without a trust record, on a GitLab project in a group, it
  walks the signed history from the org's first signed commit, the one
  pinned in the group's CI/CD variable `MATTSTACK_SIGNED_ROOT_<project id>`
  (only the group's Owners can read or write it), and refuses when the pin
  is missing, unreadable or names another root, or when the walk does not
  accept the org or a team at the tip. On GitHub and for a GitLab project
  in a personal namespace there is no setting push access cannot write, so
  rt keeps no pin and a recovery needs a Mac that trusts the org.
  `rt team create` and the conversion write the pin; when GitLab refuses
  it, a group Owner runs `rt team pin-root` from a Mac that trusts the org.
- **Membership:** from layout 6 only org admins and owners move people
  between teams; team owners no longer change the roster.

## The resolver and registry

One in-process resolver for the whole suite, in `@mattstack/rt-client`
(`packages/rt-client/src/settings/`): `getSetting(key, { team? })` re-reads the
stores on every call (no memoization); `setSetting(key, value, scope, opts)` does
comment-preserving jsonc edits with a refusal ladder (malformed/duplicate-key
files are never blind-edited). `lib/rt-paths.ts` is the PATH authority —
change it first, mirror in `packages/rt-client/src/settings/paths.ts`
(`lib/__tests__/settings-paths-parity.test.ts` fails the build on divergence).

Every key is declared in the suite registry
(`packages/rt-client/src/settings/registry-defs.ts`): name, type, allowed
scopes, merge (`deep` merges across scopes for objects), description, optional
default. `repoScoped: true` opens the three `*.repo` rungs; `repoOnly: true`
(which implies it) closes the three global ones, for a key that only means
something for one repo's code (roles, intercepts, worktree pool, ready
approval, hooks, sync, branch naming, run presets and variations, Doppler
template, ignored MRs). A repo-only key resolves to its repo sections plus the
registry default: a value in a global org/team/user/machine section is refused
like a disallowed scope (`invalid` in `explain`, skipped with a warning by
`getSetting`), `setSetting`, prune and `rt settings set` refuse a write with no
repo, and `unsetSetting` still removes a stray global value. A repo with no
remote (a path identity) has no repo sections, so it gets only the default.
Prefixes: `rt.*`, `deck.*`, `board.*`, `gitq.*`, `mattstack.*`,
`claude.*`, and `setup.*` for machine-local installer state such as
`setup.waived`. `rt settings set/get/explain/list` accept any registered key;
`rt settings explain <key>` shows per-scope provenance and is the first
debugging move.

A key's merge mode says how its layers combine:

- `replace` (the default): the strongest layer wins.
- `deep` (objects only): fields merge across layers, with per-field provenance.
- `add` (arrays only): every layer's list is concatenated weakest first, user
  and machine layers included, and duplicates are dropped. Nothing subtracts
  an inherited item. `getSetting` also returns `items`: each item, expanded
  like the value, with every layer that lists it, which is how setup tells a
  plugin you chose from one only the org or a team listed. `rt settings get
  --json` and `rt settings list --json` carry `items` too. `claude.plugins`
  and `claude.marketplaces`
  use it; another list opts in by setting `merge: "add"` on its registry row.

Apps read IN-PROCESS via rt-client (deck boots before the daemon, so daemon
round-trips for settings are wrong by design); the daemon's settings verbs
exist for out-of-process callers only.

## Adding a key (the checklist)

1. Add the registry row in `registry-defs.ts` (pick the scope by who the intent
   belongs to: every team in the org / how one team works / this human
   everywhere / this machine). A shared key lists `team` in `scopes` and the
   org scope is derived from it; a list that should add up across layers sets
   `merge: "add"`. A key
   whose value describes one repo's code is `repoScoped` and `repoOnly`; keep
   a per-repo key global-capable only when some field is read with no repo,
   as `rt.gitStatus`'s sweep switch and interval are.
   Then give the row its `default`, the value the app uses with nothing set
   (`[]` or `{}` for a key whose empty value means no config), or, for a key
   with none (an identity, a trust grant, a required or computed value), a
   `defaultNote`: one short plain sentence the console shows instead.
   `registry-console-ready.test.ts` fails a row with neither, or with both.
   A reader takes `getSetting(k).value` with no `?? fallback` of its own and
   asks whether anyone set a key with `unwritten`/`onlyDefault`
   (`lib/settings/presence.ts`), never `.value === undefined`.
2. Write the key's zod schema in `SCHEMAS`
   (`packages/rt-client/src/settings/registry-schemas.ts`), scalars included:
   the console edits only a key with a schema, and
   `packages/rt-client/src/settings/__tests__/registry-console-ready.test.ts`
   fails a new key without one. Write the value the code
   reading it accepts, not an ideal. `z.looseObject` unless a reader rejects
   unknown properties (`z.strictObject`), `.optional()` on anything a reader
   falls back on, the most important property first (a refusal names the
   first failing path). Where readers disagree, follow the most permissive.
   Readers take their type from it with `import type { Value } from
   "./settings/registry-schemas.ts"` (`Value<"rt.roles">`), which erases at
   build.
3. Add the key's `EXAMPLES` entry in `settings/__tests__/schema-examples.ts`:
   at least one `good` value, one `bad` value with the path its first issue
   must name, and for a `merge: "deep"` key one partial `layer`. The registry
   default must pass too. The example suite
   (`packages/rt-client/src/settings/__tests__/schema-examples.test.ts`) fails
   for a composite key with no schema or no entry.
4. Give every object property a title or description (`.meta`; labels
   and placeholders ride there too): the console draws its form
   fields from them. `registry-console-ready.test.ts` fails a new key with an
   unannotated property.
5. Give the key a console group in `apps/console/src/app/settings/groups.ts`
   (a `match` on an existing group, or a new group). The console's
   `apps/console/src/app/settings/groups.test.ts` fails unless every
   registered key lands in exactly one group.
6. `bun run cli.ts settings schema lock` regenerates `schema.lock.json`;
   commit it with the schema. CI regenerates it and fails on any difference.
7. `cd packages/rt-client && bun run build`: workspace consumers (board,
   console, deck, gitq) link the package and resolve `dist/` directly, so a
   stale `dist/` is what the dist-freshness test catches.
8. Deliver the new registry to every consumer: a node_modules copy never
   updates itself. Board, console, deck and gitq link `@mattstack/rt-client`
   as an in-tree `workspace:*` package, so the registry row lands for them
   on the next `bun install` (the root `postinstall` rebuilds rt-client's
   `dist/`) or the next turbo build; deck and gitq additionally bundle
   rt-client into their own compiled binaries, so each needs a rebuild at
   the next release to ship the change. gitq's npm bundle (`dist/gitq.js`)
   also carries rt-client, so an npm-installed `gitq` only sees the key
   after `bun run release` from `apps/gitq`.
9. Read via `getSetting`, write via `setSetting`. Never construct store paths
   by hand; never cache a path or a value at module load.
   `lib/__tests__/no-settings-bypass.test.ts` fails CI on a per-rung read
   (`explainSetting` and its kin), raw store read or store file path beyond
   its allowlist's pinned per-file counts.

## Schemas, the write gate and the lock

zod is authoring-only: a devDependency of rt-client that nothing on the
runtime path imports (a test greps `dist/index.js` for it). The committed
lock, `packages/rt-client/src/settings/schema.lock.json`
(`{ [key]: { storeVersion, schema } }`, JSON Schema from `z.toJSONSchema(schema,
{ io: "input" })`), is a static import the registry attaches to each def as
`def.schema`, so the lock and the running checks cannot disagree. A
`merge: "deep"` object key also carries `def.layerSchema`: the same schema with
`required` dropped at every object level outside array items, because one
layer holds only the fields it sets. Every check, server or browser, runs
through `@cfworker/json-schema`, and an issue is `{ path, message }` with the
path formatted `[0].pattern` or `emoji.looking`.

- **Writes are strict.** `validateWrite(def, value, { scope, repoIdentity?,
  team? })` is the one gate, and `setSetting`, `rt settings set` and
  settings-kit's `/set` all go through it: `validateValue` (type and path
  guard), then the layer (the layer schema for a deep key, the full schema
  otherwise), then the merged result against the full schema. The merged
  check refuses only a write that makes a passing merge fail, so a layer
  already broken elsewhere never blocks an unrelated edit. A team write
  names one team and merges only that team's store. An org write lands
  under every team, so it is checked in each team folder's view and in the
  view of members on no team, and the refusal names the view it breaks. A
  global write of a
  repo-scoped key checks the merge with no repo and once per repo that has a
  section in any store; a repo-only key refuses a global write first.
- **Reads are lenient.** `validateValue` alone is the resolver's skip rule
  (`invalid`). A value that fails only its schema stays in effect and is
  labeled `nonconforming`, with its issues, in `explain` and `list`; a
  merged value that fails the full schema is reported as `mergedIssues`.
- **`rt settings check`** lists every stored value (org, team, user and machine
  stores, global and repo sections) that fails its type check or layer
  schema, every merged value that fails the full schema, every global
  value on a repo-only key (as `invalid`), and the unregistered keys found in
  stores. It is read-only, uses the registry of
  the rt that runs it, takes `--json`, and exits 1 on any finding except an
  unregistered key. A finding against a real store is fixed in the schema,
  never in the store, with one exception: a global value on a repo-only key
  is misplaced, not malformed, so it moves into a repo section (`rt settings
  set ... --repo`) or is removed (`rt settings unset ... --scope <store>`).
- **Breaking changes.** `bun run cli.ts settings schema diff` classifies the
  registry's schemas against a lock: `origin/main` by default,
  `--against-ref <ref>` or `--against <file>` (one or the other), `--json`
  for the envelope; it runs from source only. A change is breaking when it
  can reject a value the previous schema accepted: a key removed; a property
  made required; a `type` narrowed or replaced, or added where there was none; an `enum`/`const` value
  removed, or one added where none was; an `anyOf` branch removed or
  tightened, or `anyOf` added; a `oneOf` branch added or removed, or `oneOf`
  added (dropping `oneOf` entirely is safe); a limit added or tightened;
  `pattern`/`format` added or changed; `items` or `propertyNames` added or
  tightened; `additionalProperties` tightened; `prefixItems` added or
  changed, or dropped while `items` stays restrictive; a property added where
  extras were checked by a schema; a property removed where the new extras
  are not open; and any change to a keyword outside the known set.
  Annotations (`title`, `description`, `default`, `labels`, `placeholder`
  and the like) never count, except inside a `oneOf` branch, which is
  compared as a whole.
  A breaking change passes only with the key's `storeVersion` bumped by one
  and a `migrateFrom` entry for the previous version whose schema matches
  the lock being diffed against. `breaking-schema-changes.json` (next to
  the registry) stands in for that, with a one-line reason, only for a key
  the lock at the latest release tag does not have (never shipped), and
  only in CI, no bump needed. A removed key needs either a rename heir
  (listed in `RENAMES`, whose chain then continues under the new name) or
  the same one-line reason. CI runs the diff against `main` on every PR
  (one `storeVersion` step allowed per key); release preflight's
  `schema lock` row runs it against the lock at the previous release tag,
  where the chain must cover every version since that tag and the
  never-shipped reason no longer applies (a key in that lock has shipped).
- A typed optional property added to a loose object is safe for the
  classifier but can collide with a stored extra of the same name and a
  different type; `rt settings check` before release is what catches that.

## Changing a key's shape (store versions and migrations)

A breaking schema change gives the key a new store name instead of
rewriting values in place: `key` at `storeVersion` 1, `key@N` above it.
Code keeps using the plain key. Readers on an older rt-client keep reading
the name they know; the resolver on the new one reads `key@N`, else the
highest older name it can migrate (`migrateFrom` steps in
`packages/rt-client/src/settings/migrations/index.ts`, run in memory).

- Every write lands on the current name. The first write of `key@N` into a
  section records `$migrated: { <older name>: <hash> }` for the older names
  there; afterwards an older name is `leftover` (its migrated value equals
  the current one), `stale` (unchanged since) or `diverged` (edited or
  created after). `$`-prefixed properties are store metadata.
- To change a shape: edit the zod schema, run `rt settings schema diff
  --draft` (it writes the step and the previous version's schema into
  `migrations/index.ts` and `migrations/schemas.ts`), finish any step that
  throws `TODO`, add real (invented) examples, bump `storeVersion` in
  `registry-defs.ts`, then `rt settings schema lock`. CI fails a breaking
  change until the bump and a `migrateFrom` entry matching main's lock are
  in; the proof test runs every step over generated samples.
- A renamed key lists its old key in `RENAMES` and keeps its version; the
  old key's names read as older names of the new one.
- `rt settings migrate` shows what is stored under older names; `--write`
  adds current names (additive, safe for every reader); `--prune` deletes
  leftover and stale older names after confirmation, the team store only
  with `--team`, a diverged one only with `--force <key>`.
- `rt settings check` fails on a diverged name or a value the chain cannot
  carry; release preflight runs the candidate's check against the real
  stores.

## Porting history

Until RT-487 an app's own config file could keep owning a key: the reader
fell back to the file while `getSetting(k).value` was `undefined`, so a
ported key carried no registry default. The
`2026-10-10-import-legacy-settings` and `2026-10-11-import-app-settings`
setup migrations copied the last live values into the user and machine
stores, deck copies its own at boot, and every reader now reads the store
alone. A new port goes in the same order: a migration copies the file's
values (user and machine scope only, never over a value a store holds),
verifies each copy read back, renames the file `<name>.imported`, and only
then does the reader drop the file.
`lib/setup/migrations/import-app-settings.ts` is the reference for
verifying before the rename.

## Footguns (each cost a real debugging session)

- Bun freezes `os.homedir()` and the spawn-PATH at process start. Resolve HOME
  at call time (`process.env.HOME ?? homedir()`) everywhere; tests repoint
  `process.env.HOME` at a temp dir via a bunfig preload — never remove those
  preloads, and never let a test touch the real `~/.mattstack`. bun reads
  `bunfig.toml` only from the cwd, so run tests from the repo root; a
  test-run write into the account's real stores throws instead of landing
  (`packages/rt-client/src/test-isolation.ts`).
- `file:` dependencies are COPIES (see step 3 above). Stale copies fail
  silently — old paths resolve nothing and every key reads as unset.
- sops resolves `.sops.yaml` and its `path_regex` relative to the spawn cwd;
  the cwd pin, the regex, and the `--filename-override` move in lockstep
  (`lib/secrets/store.ts`), and decrypting a `.tmp` staging file needs
  `--input-type json` (sops infers the store from the extension).
- The dev app's `rt` wrapper runs from the main repo-tools checkout: whatever
  branch that checkout has is what `rt` and a restarted daemon run.
- Settings are boot-read in deck/board — a store change needs an app restart;
  the config-file watchers do not see store edits.
- **A raw `readStore(...).global[key]` never sees `key@N`.** `identity.ts`,
  `lib/team/members.ts`, `lib/team/invite.ts` and `commands/team.ts` read
  their keys that way; move such a reader to `readSection` (or the
  resolver) before its key's `storeVersion` goes above 1.
- **Do not run `rt settings migrate --write` before the apps' rt-client
  moves.** Writing `key@N` starts divergence for every writer still on the
  old name.

## Per-app key tables

The authoritative per-app tables (which key, which scope, what shape) are in
`docs/superpowers/specs/2026-08-20-suite-settings-migration.md`; app-facing
summaries live in each app's README (gitq, board) and
`~/.mattstack/work/scratch/handoff-2026-08-21-deck-state-for-react-rewrite.md`
for deck.

For what each key resolves to on a NEW teammate's machine the moment Install
finishes ... who writes it, whether it travels with the team store, and what
is still missing ... see
[the day-one audit](superpowers/specs/2026-09-03-day-one-settings-audit-design.md).
