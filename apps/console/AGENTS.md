# AGENTS.md

Contract for anyone (human or agent) working in this repo.

## UI colour and type

Colour and type follow the repo-wide authoring guide: `docs/apps/ui-authoring.md`.
Read it before writing any colour, contrast, or font
decision; tokens are picked by role there, and raw values fail lint and the
contrast gates.

## Kit contract lives upstream

This app consumes `@mattstack/app-kit` and `@mattstack/app-server` as workspace packages
(`workspace:*` in `package.json`; the packages live in `packages/` of this same repo). The kit's
own contract, covering the Mantine import walls, theme layering, facades (modals, notifications,
forms), the icon registry, `MattstackShell`, and the server package's `serveMattstackApp` surface,
is documented in `apps/AGENTS.md`. Read that before touching anything that imports
from `@mattstack/app-kit/*` or `@mattstack/app-server`.

This file covers only what's specific to console: its routes, its runs domain, the Packs page, and
how it wires up the shell and server packages.

## What this app is

A local web app for the mattstack pipeline: what's running, what needs you, and what a run
actually did. One `Bun.serve` process (Hono, via `@mattstack/app-server`) serves a built Vite SPA
and an `/api` + `/ws` surface backed by `@mattstack/rt-client`, called in-process, with no
shelling out to `rt` and nothing proxied through to another service. The dev server defaults to port `11011` (`PORT`, and the `vite.config.ts` proxy); the production
`deck` service runs on `11001` (`mattstack.deck.json`).

## Routes and chrome (`src/app/App.tsx`, `src/app/routes.ts`)

Routing is `wouter`, via `useAppRoute()` (`src/app/routes.ts`), which maps the current location to
a structured `AppRoute` union: `board`, `run`, `slack-gates`, `team`, `search`, `packs` (and `old-wiring`, its redirect), `settings`, `settings-embed`,
`config`, `not-found`.
`/settings` is the grouped, filterable page over every registered key (`src/app/settings/`);
one row at a time opens in place on its Value | Where it's set panel (Value first, and a
structured value in its JSON editor first), kept in `?explain=<key>`
(with `?tab=where` and `?fix=<layer>` when they apply) through replaced history entries, so a
reload or a link reopens that row and scrolls to it; old `/config/:key` links redirect there. `/embed/settings/<group>` renders one group with no
shell for another app to frame in a modal (`SettingsEmbed.tsx`): it takes the host's `?scheme=`,
paints no background, and talks to the host only through `@mattstack/settings-kit/embed`'s
messages (`height`, `saved`, `close`). Run
detail's effective inputs open a key inline (its value per scope) and link
here through "Change it in Settings →"; nothing on a run opens a modal or a
second drawer over the inputs drawer. The
`/runs/:repo/:runId` route carries a percent-encoded, possibly `remote:`/`path:`-prefixed repo
identity in the `repo` segment; `canonicalRepo()` decodes and re-serializes it back to the exact
wire form `@mattstack/rt-client`'s `serializeIdentity` produces, because a repo identity containing
a slash would otherwise 404 every lookup. A malformed percent-escape reads as `not-found`, never a
thrown error.

`App.tsx` mounts `MattstackShell` (from `@mattstack/app-kit/app`) with `name="console"` and no
`appName` (the mattstack viewer owns app switching), a `MattstackShell.Rail` of `RailLink`s (Runs, Search) plus the app-specific
`WiringRailEntry`, and routes each `AppRoute` to its page component inside a per-path
`RouteErrorBoundary` (keyed on `path` so a caught error on one route doesn't linger after
navigating away, since Mantine has no error boundary of its own and the run-detail suspense query
throws on failure).

`/slack-gates` lists the open `slack-open` gates (a pane's request for a Slack support chat, or a
teammate asking to resume a closed one) with Approve and Decline, answering through
`POST /api/gates/:id/answer` like any gate (`src/app/gates/SlackGates.tsx`, `GET /api/gates/slack`).
Its rail entry carries the open count, requests past their 30 minutes drop out client-side, and
`/gates/<id>` notification links for these gates land there with `?gate=<id>`.

`/team` is where an org owner or admin approves teammates waiting to join (`src/app/team/`,
`GET /api/team`, `POST /api/team/confirm`). Only teams whose role is `org-owner` or `admin` show;
a team whose read failed shows only beside at least one of those. With none, the rail entry and the
Runs pill hide and the page shows a short empty state.
One centred panel per team, behind a segmented switch when there are several: a replied invite is a
Members row with "Waiting for approval" and the Approve button, which runs the team's one
`members sync`. rt puts an invitee on the roster before it makes the invite, so a member with an
open invite shows only as that invite (`settledMembers`). Approve and Update access share one
guard per org (`teamWriteKey`, held by the query client) and the server answers a second write
to the same org with 409. A `relayFailed` read shows a note that replies may be waiting. The rail entry carries the waiting count, and the Runs page shows a once-per-list
pill (`WaitingToast`, built on the shared `toast/ToastPill` the Packs page's unsynced toast uses)
that opens `/team`. A team whose `adminSecrets` (from `rt team status --json`) reads `needs-sync`
shows a warn notice above its tabs whose Update access runs `rt team admin-secrets`
(`POST /api/team/admin-secrets`), its segment carries a lock mark, and the same pill says so after any waiting one, once per list. Review opens `/team?team=<slug>` on the team it names.
Editing `mattstack.org` in Settings warns when admins are listed with no owners and refreshes the
Team read on save. The design fixture draws one `org-owner` team with someone waiting, an `admin`
team whose access needs updating, and a third team whose read fails.

Team code (`src/app/settings/code/`, `src/server/codeSettings.ts`): the settings list leaves out
`type: "code"` keys, so the Board group draws them itself as a "Team code" run of three rows
(`CodeSettingRows`: ready, authorTurn, reviewerTurn; a ready preview answer reads
`Ready: <reason>; then <actions with their arguments>`), each opening `CodeSettingPanel` in place, flat in the list, with Code,
Preview and Where it's set. The editor is the kit's lazy `Monaco` (`@mattstack/app-kit/lazy`);
the console adds the board's types, a hidden model that checks the default export against the
setting's declared signature as the server does, and the problems strip. `GET
/api/settings/code` lists the code settings with each one's state and, under `replaced`, the old
keys whose value team code now replaces (`codeReplacing`), which `ReplacedNote` shows on those
rows; the per-key routes load, check, preview, save and delete. The design fixture answers them
from an invented board (`fixtures/design/codeBoard.ts`) and refuses writes.

Settings shows whether org and team changes have left this Mac (`src/server/settingsSync.ts`,
`src/shared/settings-sync.ts`). `GET /api/settings/sync` reads `rt team status --json` per org
clone and derives one state (`deriveSyncState`): unknown (no status, or a daemon whose status has
no `pending`), stuck (conflict, push error, commit error, an unreachable org repo, a trial branch,
a layout hold, in that order), waiting (`pending` non-empty), else pushed with this Mac's own
`lastPushAt`. `POST /api/settings/sync/push` runs `rt team push --json` (one per org at a time;
a push asked for meanwhile waits and shares one trailing push; 409 on a failed push), which runs
the daemon's own snapshot round, so every push
guard still applies. The daemon's `team-snapshot-updated` event reaches the client through the
relay as the `settings-sync` topic. `SyncPill` (after the team in the
Settings bar) shows the state and opens what is waiting, why it is stuck and Push now; an org or team
save pushes at once and its row's `SyncNote` walks pushing → pushed, and `NotPushedMark` marks a row
still waiting. The design fixture draws one state per
`CONSOLE_FIXTURE_SYNC` (`pushed` by default, `waiting`, `stuck`, `unknown`) and refuses Push now. The
settings routes are not fixtured, so `CONSOLE_FIXTURE_SYNC_ORG` and `CONSOLE_FIXTURE_SYNC_TEAM` rename
its `acme` org and `web` team to the ones the page reads.

## Runs domain (`src/app/runs/`, `src/server/runs.ts`)

The runs page (`runs-page/`), run detail, search, and their supporting pieces (the `derive/`
selectors, aging, liveness, timeline, failure excerpts, command provenance, effective-inputs) all live under
`src/app/runs/`, backed by `src/server/runs.ts` and `src/server/effectiveInputs.ts` on the server
side. `src/server/routes.ts` chains these Hono sub-routers plus `enrich`, `settings`, and `skills`
into one `routes` export; handlers stay inline and routes stay chained because Hono's RPC type
inference (`AppType = typeof routes`, consumed by `src/app/api.ts`) breaks if a handler is lifted
into a named function or a route is registered unchained.

**The `run-updated` → `runs` relay**: `src/server/index.ts` configures `serveMattstackApp` with
`relay: [{ match: t => t === 'run-updated', topic: 'runs' }]`. `@mattstack/rt-client` emits
`run-updated` events; the relay re-broadcasts them over the app-kit WebSocket surface under the
`runs` topic, which is what `src/app/runs/useRuns.ts` subscribes to for live updates. If a new
server-side event needs to reach the client live, it goes through this relay list, not a bespoke
WebSocket wire-up.

## Usage (`src/app/usage/`, `src/server/usage.ts`)

`/usage` and `/usage/:mrKey` show estimated token cost per MR on this Mac, read from rt's
`usage:*` verbs. rt's sweep fills `usage.db` every 5 minutes, so these pages lag live runs. The
list has two views, MRs and Trends, in `?view=`; range and repo are `?range=` and `?repo=`, and the
MR rows are windowed by `VirtualList`, sorted by `?sort=` and `?dir=`. A finished run's header
shows its cost from `usage:run` and links to its MR's page. A step row on the MR page opens
`StepActivity.tsx`, which reads that row's prompts, subagents and tool counts from its transcript
through `usage:activity`. The text is never stored, the verb has no daemon REST route, and the
Console route answers local requests only. An MR
key is a repo identity plus `!<number>`, so its route re-canonicalizes it the way `/runs/:repo`
does. Titles and MR state are not in the store: they come from the runs pages' branch enrichment.
A teammate's review has no run on this Mac, so `steps.ts` draws it as "not on this Mac".

## Packs page (`src/app/wiring/`)

The Packs page (`WiringMap.tsx`, route `/packs`; old `/wiring` links redirect there with their query) shows a mattstack skill pack read from
`@mattstack/rt-client` in three tabs: Overview, Config and Changes. Its state lives in the URL
(`graph/useWiringUrl.ts`; tab ids `graph`, `config` and `history`, with old `surface` and
`health` links opening Config), so every view, selection and open block is a link. Each tab
reports when its content is ready through `contentReady.ts`, and the unsynced toast waits for it.

- **Pack picker.** The kit's `TeamMenu` groups the packs as Org, Teams and Dev. Org is the org
  base pack (`base=1` in the URL, a view of its own since rt never installs it), and a team pack
  that extends a base names it beside the pack actions.
- **Overview** (`graph/`). The sidebar's focus list (`FocusList.tsx`) groups the pack by Config's
  terms: Pipelines (each a row that folds its stages), Commands, Board, Reference skills and
  Fills, the fills grouped and washed by the pack they come from (`FillsBySource`). A row is
  named as Claude Code names it, `/<pack>:<command>`, only when rt marks the skill public; a
  stage or a verb that is off keeps its plain name. The base view swaps in `BaseSidebar`. The
  first pipeline stands in when the URL names no focus, so the stage always shows a block view
  (`GraphTab.tsx`); with no pipeline it shows only the pack's load error or a focus the pack
  does not have.
- **Block view** (`blocks/`). A focused skill or stage opens one skill as a tree of blocks
  (`rt skills blocks`, `useBlocks`): `BlockSidebar.tsx` (the skill switcher and the block tree)
  replaces the focus list, and `BlockStage.tsx` renders `BlockView.tsx` under a `Trail`
  (`src/app/nav/`) that starts at the pipeline, at the zoom level the URL's `block` sets: the
  skill (its document card, then a foldable band per section, "Other blocks" for the loose ones
  and "Includes" for included trees), a parent block (its document and "Inside this block") or a
  single block (its document with the Layers strip and each prop in a box, Around this block,
  Copy for Claude). The document card (`DocumentCard.tsx`) folds, names its file and opens it in
  the editor, and its Blocks | Rendered switch adds Husk for a husk pack's whole skill: Rendered
  reads anatomy's `rendered.text`, the full skill compiled from the working tree, and Husk reads
  the committed husk file; a row folds open in place and Open goes into its block. An included block shows
  Used by, and the skill or block its "Files in this block" or "Files in this skill" table
  (`BuiltFrom.tsx`: its own file and the files its props include, each with a role badge and a
  link to any page it has). A fill from another pack carries a "From <pack>" card
  (`PackFills.tsx`). A standard skill, one not built from blocks (its installed `SKILL.md`,
  composition's `binders[].skillFile`), is read from its file's headings
  (`model/headingTree.ts`) into the same view, read-only, and each other `.md` file beside it
  becomes a block. Pure models live in `blocks/model/*`.
- **Block graphs** (`blocks/`). A block's Diagram opens `BlockMap.tsx`, the block map: blocks
  only, other steps folded into dotted links, shared forks as small dots, and one jump as a pill
  naming its target or several as a jumps chip. `FlowGraph.tsx` draws Every step and Around this
  block, with each exit label by the step it leads into, and `graphCanvas.tsx` holds the page
  (trail, title, view switch, Mermaid source), the canvas, and the loading, error and empty states
  they share. The pure models in `blocks/model/` decide what they draw: `blockMap`, `splits`,
  `mapLayout`, `bandLayout`, `foldBand`, `mapFocus`, `flowLayout`, `labels` and `elkGraph`.
  Layout runs elkjs through `blocks/layoutEngine.ts`, lazy-loaded and run in a web worker. The
  open graph lives in the URL as `select=graph` (the block map) or `select=graph-steps` (Every
  step). `MermaidSource.tsx`'s `SourceLines` colours Mermaid and Graphviz source alike.
- **Config** (`ConfigTab.tsx`). One status bar (`PackStatusBar`): how many skills are up to date,
  need a compile or were never compiled, then what Claude has and the one step that moves it on
  (Compile Skill Pack, then N changes to publish with See changes and Publish, or Install latest).
  Under it, the org base and pipeline cards (`health.tsx`'s helpers) and the skills list
  (`SurfaceTab.tsx`): only what a switch can change, in foldable groups
  (`model/surfaceGroups.ts`: commands and reference skills), each row with its switch, the base
  pack's name if it came from one, and a health note when it needs attention. Stages and fills
  are one line linking to Overview, unless one is already public or Needs attention lists it. A
  base reference skill can be switched on, and its pencil opens the base pack's file. A row with
  `disableModelInvocation` has a gear with one menu item that posts at once, outside the staged
  changes and the pack's write lock, since it writes the person's settings and installed copy, not
  the pack; on or locked, the row says so on a second line.
- **Changes** (`PackHistory.tsx`). The pack's commit log with the unsynced working tree as its
  first row; a row or a two-commit compare (From and To, Clear compare) shows its diff
  (`CommitDiff.tsx`, `DiffFileTree.tsx`, `PatchView.tsx`, the working range through the diff
  route's `to=working`). The commit list and the file tree resize (`src/app/PaneResizer.tsx`).
  Unsynced changes carry Discard and Publish (`UnsyncedActions`, `graph/UnsyncedBanner.tsx`),
  and the tab's badge counts them; off this tab, `graph/UnsyncedToast.tsx` says so once per
  change set.
- **Trial branch.** While the org copy is on a trial branch (`rt team branch use`), a team pack
  shows `TrialBanner` (`graph/TrialBanner.tsx`) on Config and Changes, with the command that goes
  back, and neither tab offers Publish; its changes read as trial changes. `usePackTrial` reads
  `/api/skills/trial`, which answers from `rt team status --json`'s `trial` and `dataBranch`,
  and falls back to the changes read's `trialBranch` until that answers.
- **Template model** (`graph/model/*`). Pure functions from rt's payloads (composition, check,
  anatomy, changes) to what the pages show: `focusModel` (the focus list), `templateModel`
  (the stage status and file labels the block view reads), `pendingChanges` (what an unsynced
  change set lists) and `statusTone`. A change to what a page shows starts in the model and its
  tests.
- **Writes** (surface, compile, publish, discard) confirm through `modals.confirm` and report
  through `notifications`, and one write per pack runs at a time. Compile only writes the pack's
  compiled files, which then wait as unsynced changes. Publish and Discard send the `signature`
  of the `changes` read their confirm listed; the server refuses a commit-pending publish or a
  discard without one, and rt refuses either once the pack no longer matches it.
- **Org base packs.** rt tags a fill, prop value, binder prop or anatomy source from an org base pack with `origin: "base"`, `base` and `baseVersion` (a team-pack copy carrying `compiled.json` included), names the pack's base in composition's `extends`, and marks surface rows with `base`. Every view reads the owner through `ownerOf` (`owner.ts`), never by comparing plugin names or reading rt's `org` version token. History, diff and dirty files name a base path as `base:<name>/<path in the base>`. The design fixture's `org-base` and `org-base-drift` scenarios draw all of that. A team pack's unfiltered Changes view also covers its whole org folder (the `org/` beside its `teams/`), since an org change reaches every team: other org paths read `org:<path>`, a commit that touched any is tagged `org`, the tree groups them under an `org` folder (`orgPaths.ts`), and the org's `secrets/` and `admin-secrets/` show by name only (the diff route's `hiddenFiles`), as content hidden. No fixture scenario draws these: the fixture's pack is its own repo top, so it has no org folder.

`WiringRailEntry` (the rail's Packs entry) is the one component that reaches into the shell's rail context (`useShellRail`
from `@mattstack/app-kit/app`) to badge the rail entry with attention state.

### Design parity

The pipeline viewer boards in `docs/apps/design/console/` (its README lists them) drew the old
Graph tab's template canvas and drawer, which the Packs page no longer has, so they are history
rather than a parity target for it. The runs and settings boards still are: a UI change to those
pages ends with a parity run for their boards in light and dark, following
`apps/console/scripts/parity/run.md`.

The parity data source is the design fixture: started with `CONSOLE_FIXTURE=design`, the server
answers the skills routes from the invented `acme` pack in `src/server/fixtures/design/`, with no
rt, git or pack on the machine. `CONSOLE_FIXTURE_SCENARIO` picks the data: `clean` (the default),
`unsynced` for the two unsynced boards, or one of the states no board draws (listed in
`scenarios.ts`). The runs and run pages have boards too: `runs` and `runs-empty` answer the runs,
gates and evidence routes from the invented `acme/web` runs (`runsFixture.ts`), with the board's
clock as `asOf`, which the pages read through `nowOf` (`src/app/runs/derive/clock.ts`). Under a
fixture scenario the server never calls the daemon and refuses every write.

## Embedded server / `build:bundle`

```bash
bun run build         # tsc -p tsconfig.json && vite build -> dist/
bun run build:bundle  # vite build && mattstack-embed-assets && bun build --target bun -> dist-bin/app
```

`mattstack-embed-assets` (the bin shipped by `@mattstack/app-server`) reads the built `dist/` and
generates `src/server/embedded/manifest.ts` (gitignored, build-time only, never hand-edited, and
never committed). `src/server/index.ts` imports it dynamically as `import('./embedded/manifest' as
string)`. The `as string` cast keeps `tsc` from trying to resolve the gitignored path at
typecheck time, while `bun build` still sees the literal specifier and bundles the module. Its
file imports land beside `main.js` in `dist-bin/app`, the helper bundle the app's
`Contents/Helpers/console` launcher runs on the bundled bun. `serveMattstackApp`'s embedded-mode
detection (`decideServingMode` / `loadEmbeddedManifest`, both in the app-server package) is what
lets that bundle serve its own assets with no `dist/` on disk next to it. See
`apps/console/scripts/serve-check.sh` (run by the `serve-check` task) for the end-to-end proof
(build the bundle, hide `dist/`, curl it).

## Formatting, linting, testing

Same toolchain as any app built on the kit: `bun run format` / `format:check` (Prettier, import
order via `@ianvs/prettier-plugin-sort-imports`), `bun run lint` (ESLint over `src`, including the
kit's Mantine import wall), `bun run typecheck` (`tsc -p tsconfig.json`), `bun run test` (Vitest).
See `apps/AGENTS.md` for what each of those enforces and why.
