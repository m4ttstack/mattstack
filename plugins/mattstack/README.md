# mattstack

mattstack is a Claude Code skill collection for orchestration and infra work:
fanning tasks out across parallel agents, picking the right model for each
one, running a ticket through a repeatable provision-to-ship pipeline, and
reviewing MRs and PRs before they merge. Every skill installs under the
`mattstack:` prefix and ships as a Claude Code plugin through the mattstack
marketplace.

mattstack is one piece of a small estate of tools. [rt](https://github.com/m4ttstack/mattstack)
is the developer CLI (daemon, tray app, plugin system) that some of these
skills shell out to. [gitq](https://github.com/m4ttstack/mattstack/tree/main/apps/gitq) is a
deterministic stacked-branch engine for git. [board](https://github.com/m4ttstack/mattstack/tree/main/apps/board)
is a one-page view of a team's open MRs or PRs, on GitLab or GitHub. [glance](https://github.com/m4ttstack/mattstack/tree/main/packages/glance)
is one client for GitHub and GitLab behind a single set of types.
[deck](https://github.com/m4ttstack/mattstack/tree/main/apps/deck) gives a local app a name, keeps it
running, and gives it a real address. [fast-browser](https://github.com/m4ttstack/fast-browser)
drives the Chrome already open on the machine (see [Browser](#browser)
below). Agent-to-agent coordination runs over [herdr](https://github.com/herdrdev/herdr)
panes and [herdr-chat](https://github.com/m4ttstack/mattstack/tree/main/plugins/herdr-chat). Distribution
is the [mattstack marketplace](https://github.com/m4ttstack/mattstack-marketplace).
Skills wired to one operator's own machine, domains, and data live separately
under the `matt:` prefix; what's here is what someone else could actually
pick up.

## Table of contents

- [What's inside](#whats-inside)
  - [Orchestration](#orchestration)
  - [Infra](#infra)
  - [The parameterized-skill primitive](#the-parameterized-skill-primitive)
  - [Pipeline](#pipeline)
  - [Review](#review)
  - [Forge](#forge)
  - [Browser](#browser)
- [Installation](#installation)
- [Getting started: your team's pack](#getting-started-your-teams-pack)
- [Usage](#usage)
- [Configuration](#configuration)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Getting started: your team's pack

Two skills are the front door for teams. Nothing else here needs to be read
first.

- **`mattstack:creating-a-pack`** puts the pipeline on a repo that has no
  pack yet. Say "we want the work pipeline on this repo" in the repo and it
  runs `rt skills init`, proves the result with a real run, and asks whether
  the team has rules to add. A pack starts with zero rules and still runs
  every stage.
- **`mattstack:extending-a-pack`** teaches an existing pack one thing at a
  time: a rule a stage should follow, a new verb, a reworded description.
  Say what should change ("make ship run lint before it opens an MR") and it
  sorts the ask, writes the rule test-first, binds it, and publishes.

The step-by-step version, with what each command writes, is
[docs/your-first-pack.md](docs/your-first-pack.md).

## What's inside

Only a handful of skills are directly invocable once the plugin is
installed: `mattstack:shepherdr`, `mattstack:subagent-review-loop`,
`mattstack:editing-skills`, `mattstack:creating-a-pack`,
`mattstack:extending-a-pack`, `mattstack:getting-current-time`,
`mattstack:process-digraphs`, `mattstack:wrap-up`, and the three
writing-style presets (see [Usage](#usage)). Everything else below is an
engine: it is not on any slash menu, and it becomes runnable only once a
team's own pack compiles it into a verb with `rt skills compile`. That split
is deliberate; see [Configuration](#configuration).

### Orchestration

- **mattstack:shepherdr** -- transport for a herd of Claude Code agents via
  herdr panes: breaks work into jobs, spawns an agent per job, watches,
  relays questions, and integrates. Model, method, and account policy arrive
  through its root block's `tiering`, `strategy` and `accounts` props
  (`model-tiering@1`, `execution-strategy@1`, `account-pool@1`), and a
  team's fan-out rules through its `rules` props. The engine is a block
  tree at `attachments/orchestration/shepherdr/`; this pack compiles it into
  its own public verb at `skills/shepherdr/` with the props' default fills
  and no rules bound (`pack/stubs.jsonc` + `pack/skills.jsonc`, built
  by `rt skills compile --pack mattstack`), and a team pack compiles its own
  domain-bound copy for its repo. Requires the
  [herdr skill](https://github.com/herdrdev/herdr/blob/master/skills/herdr/SKILL.md)
  (auto-installed if missing).
- **mattstack:pr-usher** (public skill, invocable by name) -- the always-on
  agent that keeps a repo's ready PRs moving: reviewed (CodeRabbit, or an
  Opus fallback), threads settled with the author agent over rt chat, CI
  green, merged. It walks only PRs opened under its own forge login and
  aimed at the default branch, and runs under `/loop`. Authors find it
  through the shipped `pr-usher-handoff` rule.
- **mattstack:worktree-cleanup** (public skill, invocable by name) -- sorts out
  the worktrees rt will not clear by itself: finds out what each one still
  holds, asks about all of them in one form, then disposes, keeps or pushes
  each as answered through `rt worktree cleanup`, which stops when a tree
  changed after the person looked.
- **mattstack:model-tiering** (public skill, invocable by name) -- pick the least capable model tier and effort
  that can succeed at each unit of work, for both spawn-time (a shepherd
  picking worker models) and delegation-time (a worker dispatching
  sub-agents) decisions.
- **mattstack:cswap-accounts** -- cswap provider for the `account-pool@1`
  contract: the account-pool question, per-spawn picking via
  `pick-account.py` (scoped per-model pools, spread penalty), and the
  exhaustion decision tree. Binding-only; reached through shepherdr's
  `accounts` prop.
- **mattstack:execution-strategy** -- name the method an executor should run
  for a unit of work (trivial, direct-tdd, from-spec, from-plan, superpowers, delegate)
  and the report contract that method owes, including the boundary rules for
  running the superpowers chain inside a dispatched worker.

### Infra

- **mattstack:editing-skills** -- use when adding, editing, publishing, or
  debugging why a change isn't live in any mattstack-connected skill
  surface: the mattstack plugin, a team pack, or a compiled/vendored
  pipeline verb built with `rt skills compile`. Owns the
  edit-bump-update-recompile loop.
- **mattstack:getting-current-time** -- read the clock only when no
  hook-injected `Current time:` stamp is in context or the work needs
  sub-5-minute precision. The plugin's `hooks/hooks.json` runs this skill's
  `inject-time.sh` on every prompt and, throttled, during long turns, so the
  stamp is normally already there.
- **mattstack:process-digraphs** -- the standard for writing a process skill
  as a `dot` digraph an agent walks from start to end, with `render.sh` and
  `check-dot.py` to render and lint the graph. Use it when writing or
  revising a pipeline stage, a review verb, shepherdr or any other process
  skill.

### The parameterized-skill primitive

The parameterized-skill primitive ships as a Claude Code plugin from the
`plugin/` subtree: a wrapper skill declares named slots in its SKILL.md
`metadata`; a pack binds each slot to an installed skill in
`pack/skills.jsonc`, which `rt skills materialize` layers into one file per
repo and pack under `~/.mattstack/repos/<slug>/packs/<pack>/`; the wrapper's
vendored `scripts/resolve-args.sh` reads that file (the board launches with
`MATTSTACK_PACK` set from the tab's `pack`, else your active team's pack) and
resolves and validates the bindings deterministically (POSIX sh,
machine-readable JSON both ways). Enforcement lives in the script, never in
prose.

- **parameterized-skills** -- authoring guide for the primitive: slot and
  provides declarations, the bindings manifest, and wiring the resolver into
  a wrapper. Convention:
  `attachments/parameterized-skills/references/convention.md`. Manifest
  schema: `plugin/schemas/`. Model-free test matrix:
  `plugin/tests/test-resolve-args.sh`.

The runtime resolver serves runtime-native wrappers, such as the board's
`board:*` bindings. The mattstack engines are compile-native block trees
instead (see [The block layout](#the-block-layout)): `rt skills compile`
inlines their fills, and nothing resolves them at run time.

A domain team gets its pack from `rt skills init` (the `creating-a-pack`
skill walks through it) and grows it with `extending-a-pack`; both are
public doors of this plugin.

### Pipeline

The do-a-unit-of-work pipeline is built on the primitive. `work` and its
eight stage skills all set `disable-model-invocation`; they are reached only
through a pack's compiled work verbs (`/<pack>:work`, plus a `work-<kind>`
verb per specialized pipeline), which the pack's surface config makes
public. Each work verb runs one pipeline from the manifest's `pipelines`:
`work` runs the pack's only pipeline, else `feature`, and a `work-<kind>`
verb names its own with `"pipeline"`. A pipeline a work verb runs starts
with `stage-provision`, ends with `stage-watch-ci`, and includes
`stage-implement` and `stage-ship`; in between, any order the
consumes/produces chain check accepts. A pipeline can override the
pack's fills per prop, and compile then writes a `<stage>--<pipeline>`
stage copy for it. Two of the stages also ship a standalone counterpart for
running that one step outside a full pipeline.

- **mattstack:work** -- run one unit of work through the stages of its
  verb's pipeline, gating each decision through gate-protocol.
- **mattstack:stage-provision** -- provision the environment: ticket + repo
  in, branch + worktree out.
- **mattstack:stage-plan** -- approach triage; prints the APPROACH
  commitment block before any implementation action.
- **mattstack:stage-gates** -- run the domain's gates for the touched paths;
  a no-op without a bound domain.
- **mattstack:stage-evidence** -- capture the before-state per the evidence
  plan, before implementation.
- **mattstack:stage-implement** -- do the implementation under the TDD
  floor, then run the bound rule selector's optional `check:` once
  (`rule-selector` prop).
- **mattstack:stage-self-review** -- self-review checkpoint between
  implementation and ship.
- **mattstack:stage-ship** -- publish the unit of work: push, open the
  MR/PR, attach evidence.
- **mattstack:stage-watch-ci** -- watch CI after the push and triage
  failures before calling the work done.
- **ship** -- the stage-ship step run on its own, outside a pipeline: "ship
  this", "push and open an MR", when there was no `work` run to begin with.
- **watch-ci** -- the stage-watch-ci step run on its own: "watch CI", "is
  the pipeline green", "babysit this MR" after a push made outside a
  pipeline.

### Review

The review cluster: a shared engine plus the protocols around it.
`review-posting` and `subagent-review-loop` are model-visible; `review`,
`self-review`, and `receive-review` are hidden via `disable-model-invocation`
and reached only as a pack's compiled verbs. The review skills plug into
domain packs via the `review-criteria@1`, `reviewer-dispatch@1`,
`rule-selector@1`, and `reply-rules@1` contracts, while `subagent-review-loop` is a standalone
one-off with no props.

- The review flow lives in seven internal include bodies
  (`review-core-body`, `review-core-body-after`, `review-core-body-tail`,
  `review-dispatch-body`, `review-dispatch-body-after`,
  `review-rules-select-body`, `review-rules-verdicts-body`) that the
  compiler inlines into `review`, `self-review`, and `receive-review`
  (`receive-review` takes only the rule select body); not for direct
  invocation.
- **mattstack:review** -- review someone else's MR/PR before it merges, from
  a pasted link, a bare `!iid`/`#number`, or a ticket id: resolve the
  target, dispatch the judgment to a fresh context, return the structured
  draft (`criteria`, `reviewer` and `rule-selector` props).
- **mattstack:self-review** -- review this session's own work on the
  current branch before shipping; the bias gate against grading your own
  homework (`criteria`, `reviewer` and `rule-selector` props; provides
  `self-review-domain@1`, the stage's default adapter).
- **mattstack:receive-review** -- process the feedback on your own MR/PR
  with technical rigor instead of performative agreement (`criteria`,
  `reply-rules` and `rule-selector` props).
- **mattstack:review-posting** -- executes a decided `{findings | levels,
  disposition}` selection against the MR/PR: inline threads for what was
  selected, one summary comment, then the disposition; it never decides
  what posts.
- **mattstack:subagent-review-loop** -- adversarial review loop for a spec
  or plan document before implementation: one reviewer subagent (model via
  `mattstack:model-tiering` unless the operator names one), fix and
  re-review with that same reviewer until it returns `Status: Approved`.

### Forge

Two clusters share this name: a legacy adapter for a CI forge, and
worktree/branch operations against a
code forge (GitHub or GitLab). Both are engines, reached only through a
binding or a pack's compile, never directly.

- **mattstack:ci-forge-gitlab** -- legacy fill for the watch-ci stage's
  `forge` prop. CI watch and triage go through the `ci_watch` and
  `ci_triage` tools on both GitLab and GitHub.
- **checkout** -- get a local worktree for someone else's branch, given a
  branch name, an MR/PR link or number, or a ticket id, without starting
  work on it.
- **checkout-and-open** -- the same checkout, plus opening it in an editor
  in one step.
- **map-open-mrs** -- pair every one of the user's open MRs or PRs with the
  local worktree holding its branch, in one `mr_map` call.
- **rebase-worktree** -- rebase one worktree's feature branch onto a moved
  default branch.
- **sync-open-mrs** -- rebase every open MR/PR in one sweep: it maps with
  `mr_map` on both forges, then syncs with
  `branch_sync_sweep` when every listed branch is selected, and one
  `branch_sync` per branch otherwise.

### Browser

Catalogued here so they are findable, but they install with
[Fast Browser](https://github.com/m4ttstack/fast-browser), not from this
repo:

- **fast-browsing** -- drive a browser through Fast Browser's tools at
  near-human speed: macro check first, scout once, batch whole flows into
  one script, read targeted.
- **browser-macros** -- library of pre-written flow scripts run via
  `browser_run_code_unsafe` (filename + args). Index in `MACROS.md`.
- **mine-macros** -- sweep session logs for repeated browser flows, propose
  parameterized macros with evidence, and update the library after
  per-macro approval.
- **reviewing-flows** -- triage the pending flow queue before approval:
  clear out recorded flows that can never replay, and read a flow's real
  steps before consenting to it.
- **annotating-screenshots** -- mark up a browser screenshot before it's
  shown or shared: highlight a changed value, point at a control, label a
  step, or blur out PII.
- **capturing-flows** -- record a browser session and deliver it as a GIF
  when motion is the evidence: a multi-step flow, a transition, a loading
  state, a bug that only shows while it happens.

## Installation

This plugin is part of the mattstack monorepo; install it from the
`mattstack` marketplace (`rt setup` adds it in its plugins.install step) or,
for development, point a local marketplace's `mattstack` entry at the
monorepo as a git-subdir source (`file://` URL, path `plugins/mattstack`, ref
`main`), or run one session with `claude --plugin-dir plugins/mattstack`.

### The mattstack plugin

```bash
claude plugin marketplace add m4ttstack/mattstack-marketplace
claude plugin install mattstack@mattstack
```

That loads the invocable skills (`plugin/skills/`, `skills/review/`) and the
pack's own compiled verb (`skills/shepherdr/`, from `pack/stubs.jsonc` and
`pack/skills.jsonc` via `rt skills compile --pack mattstack`). The other
engines, includes, and fills under `attachments/` are not invocable on their
own: a team pack compiles them into its verbs with `rt skills compile` (the
props and `{{include}}` markers are resolved at compile time, and
`rt skills check` reports which compiled verb drifted and why).
`mattstack:editing-skills` carries the edit-bump-update-recompile loop.

### The block layout

Every engine under `attachments/` is a folder of blocks:

```
attachments/pipeline/ship/
  index.block.md            the root block: the verb's frontmatter and intro
  domain-rules.block.md     one section of the verb, with a `rules` prop
  flow/
    index.block.md          a section with children: its Mermaid graph
    domain-fast-checks.block.md   one node of that graph, with a `rules` prop
  ...
```

A block's id is its path under the engine, with the engine's name for
the root (`ship`, `ship/domain-rules`, `ship/flow/domain-fast-checks`).
A block that takes a team's text declares props in its frontmatter
(`merge`, an optional `contract`, a `default`) and marks where each lands
with `{{props.<name>}}`. A pack binds a fill to a prop with
`rt skills bind <verb> <block> <prop> <fill>`, which writes
`"mattstack:<block id>": { "<prop>": "<fill>" }` into `pack/skills.jsonc`.
`rt skills blocks --skill <verb> --pack <pack>` prints a verb's tree;
`plugin/skills/extending-a-pack/props.md` lists every engine's props.

A skill's prefix is the `name:` field in its SKILL.md frontmatter; the
plugin name supplies the `mattstack:` namespace.

To pick up new versions later:

```bash
claude plugin update mattstack@mattstack
```

### The block editor server

The plugin registers `rt skills lsp` with Claude Code (`.lsp.json`) for
skill block files: diagnostics after an edit and code navigation. Claude
Code matches a file by its last extension only, so the registration maps
`.md` and `.jsonc`, and the server ignores every file that is not a skill
file (and stays idle until it sees one).

- Claude Code starts the server on the first edit of a matching file.
- `rt` must be on the `PATH` of the shell `claude` starts from; otherwise
  the `/plugin` Errors tab shows "Executable not found in $PATH".
- Each file extension gets one server, the first registered. Another
  enabled plugin that claims `.md` or `.jsonc` (a markdown language
  server, say) means one of the two loses every such file, and the
  Errors tab shows `LSP server "<name>" is not used for <ext> files`.

### Browser skills

The browser skills (`fast-browsing`, `browser-macros`, `reviewing-flows`,
and the rest of the [Browser](#browser) list) ship inside Fast Browser, not
this plugin:

```bash
npx @mattstack/fast-browser setup --host both
```

It is MIT licensed; the Playwright-derived runtime and extension artifacts
it installs remain Apache-2.0. See the
[Fast Browser README](https://github.com/m4ttstack/fast-browser#readme) for
requirements, safe and full profiles, unpublished local builds, Chrome
developer-mode loading, diagnostics, migration, rollback, uninstall,
privacy, and security guidance.

Fast Browser is its own repo and its own package. It started life inside
this one, so its history is a filtered copy of this repo's, but nothing
about it lives here now. Anyone still on the old symlink-only browser setup
can review and migrate that state with
`npx @mattstack/fast-browser migrate --dry-run` followed by
`npx @mattstack/fast-browser migrate --host both`.

## Usage

Once the plugin is installed, the public doors listed under [What's
inside](#whats-inside) are on the slash menu (or trigger on the phrasing in
their own description).

**Get a pack.** In a repo with no pack yet:

```
$ claude
> we want the mattstack work pipeline on this repo, our team is widgets
```

`mattstack:creating-a-pack` runs `rt skills init`, has you run
`/reload-plugins` and `/widgets:work <ticket>` once, and asks whether any team rules are already
written down. See [Getting started](#getting-started-your-teams-pack) and
[docs/your-first-pack.md](docs/your-first-pack.md).

**Add to a pack.** In a repo whose pack exists:

```
$ claude
> make ship run bun run lint before it opens an MR on this repo
```

`mattstack:extending-a-pack` sorts the ask (a context skill, a fill on one
stage, a new verb, or a reworded one), writes it test-first, binds it, and
hands the publish to `mattstack:editing-skills`. One ask per round.

**The other doors:**

```
$ claude
> /mattstack:shepherdr fan out these 4 tickets across parallel agents
```

```
$ claude
> /mattstack:subagent-review-loop have a subagent review this spec until it signs off
```

`mattstack:editing-skills` and `mattstack:getting-current-time` mostly
trigger on their own: the first when a skill or pipeline change isn't
showing up where it should, the second almost never (a hook already stamps
the time into context on every prompt).

Everything else in [What's inside](#whats-inside) (the pipeline, the review
cluster proper, the forge adapters, `execution-strategy`,
`cswap-accounts`, `parameterized-skills`) is an engine with no slash menu
entry of its own. It becomes usable once a team builds its own pack on top;
see [Configuration](#configuration).

## Configuration

A domain team does not fork this repo. It runs `rt skills init` in its repo
(the `creating-a-pack` skill walks through it), which scaffolds a pack in
the team's folder of the org repo (`mattstack/teams/<team>/plugin/`, the
team's Claude plugin): a `work` verb compiled from the engines here with no
rules bound, so the generic pipeline runs on day one. Rules are added
later as fills, one prop at a time, through the `extending-a-pack` skill;
each fill is a small skill declaring `metadata.provides` and bound with
`rt skills bind <verb> <block> <prop> <fill>`.

The bindings manifest schema lives at
`plugin/schemas/skills-manifest.schema.json`, with a worked explanation in
`plugin/schemas/skills-manifest.md`. A team pack may declare
`"extends": "acme-base"` to build on its org's base pack: on an `add` prop
the team's fill follows the base's, and on a `replace` prop it replaces
it. The base lives at `mattstack/org/packs/acme-base/` in
the org repo, marks itself `"base": true`, keeps its fills under
`attachments/`, and is never installed: a team's compile inlines its fills,
except a fill only `board:*` bindings name, which it copies into the team
pack for the board to open.
`pack/skills.jsonc` in this repo is a
real example: it binds nothing, so `mattstack:shepherdr` compiles with its
`tiering`, `strategy` and `accounts` props' default fills.

Once a pack's manifest and fills are in place:

```bash
rt skills compile --pack <pack>
rt skills check --pack <pack>
```

`compile` writes the pack's public verbs and internal stages;
`check` reports which compiled verb has drifted from its manifest and why.

## Development

Tests are plain scripts and `bun:test` files; there is no build step.

```bash
git clone https://github.com/m4ttstack/mattstack.git
cd mattstack/plugins/mattstack
bun test tests/desc-test.spec.ts         # the CLI runs only *.test.ts; this one imports bun:test
claude plugin test .                  # the mod tests (hooks/slack-support.test.ts)
tests/certify.sh <skill-dir>          # certification gate for one skill
../../scripts/repo-purity.sh          # whole-tree purity sweep at the repo root
plugin/tests/test-resolve-args.sh     # model-free matrix for the primitive's resolver
plugin/tests/test-merge-manifests-wrapper.sh  # offline, stubs rt on PATH
hooks/tests/test-herdr-doorbell.sh    # offline, stubs herdr on PATH
tests/stubs-no-source-collision.sh    # attachments/<verb>/ vs a hand-written source
```

Skill-local tests live beside the skills they cover, for example
`attachments/ci-forge-gitlab/tests/` and
`attachments/pipeline/stage-watch-ci/tests/`.

## Contributing

Every skill this repo ships is certified against the written purity rule in
[CERTIFICATION.md](CERTIFICATION.md):

1. Nothing domain-specific to any one team ships here. Domain conventions,
   examples, and routing live in domain-owned packs that bind to the seams
   in this repo (props, pipelines, manifests).
2. Nothing personal to one operator ships in prose or scripts: no personal
   names, home paths, or account hints. The bar is what someone else could
   actually pick up.
3. House style: no em or en dashes, trigger-only descriptions
   ("Use when...", 500 characters or fewer).

Before opening a pull request, run the certification gate on any skill
touched and the repo-wide purity sweep:

```bash
tests/certify.sh <skill-dir>
../../scripts/repo-purity.sh
```

`tests/certify.sh <skill-dir> --domain` is the domain-pack variant (skips
the two purity greps; a domain pack is allowed to be domain-specific). The
ledger in CERTIFICATION.md records each skill's pass.

## License

MIT licensed. See [LICENSE](LICENSE). Fast Browser's own Playwright-derived
runtime and extension artifacts remain Apache-2.0; see its
[README](https://github.com/m4ttstack/fast-browser#readme) for details.
