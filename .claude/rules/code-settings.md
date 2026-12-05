---
paths:
  - "packages/code-settings/**"
  - "apps/board/src/code/**"
  - "packages/rt-client/src/settings/code.ts"
  - "apps/console/src/server/codeSettings.ts"
  - "commands/settings-code.ts"
---

# Code settings

A code setting is a registry row with `type: "code"` and a `code` block
(`CodeMeta`: the host app, the parameter types and the return type). Its
value is team code, never a stored value: a `.ts` and `.js` pair in
`mattstack/teams/<team>/code/<key>.ts` and `<key>.js` (`codeFileRel` in
`packages/rt-client/src/settings/code.ts`). The `.js` is the compiled `.ts`
and opens with `// source-sha256: <sha256 of the .ts>`; `writeCode` refuses
a pair whose header does not hash its source, and writes both files under
the same role rules as the team store (the team's owners, an org admin, an
org owner).

`readCode` reads the pair from the org clone (`orgDir`), like a plain team
setting, so a Console save runs on this Mac before its push lands. A
missing half or a stale header reads `incomplete`. `unpublishedCode` asks
git whether the clone's pair differs from HEAD, so the console can mark a
save whose push failed before it was committed.

The host runs team code in a QuickJS sandbox (`@mattstack/code-settings/sandbox`,
the single-file build with its wasm embedded): one batch per key over the
rows it has no fresh result for, 50 ms and 16 MB per batch, one retry after
a first timeout. Any failure gives that key what the host computes with no
team code, with a warning, for five minutes or until the `.js` changes;
then the key runs again, so it retries at most once per five minutes.

The board owns two, team scope only. `board.code.ready` returns a
`ReadyConfig`, `{ ready, actions }`: the Ready mark's reason (or null) and
the actions Set to ready carries out; one action outside the menu makes the
whole result the wrong shape. `board.code.turn` returns a `TurnConfig`,
`{ author, reviewer }`: why the author moves next and why this board's user,
as a reviewer, moves next, each a reason or null. Team code is the only way
to configure ready and turn: until a team has code for a key, the board runs
its built-in function (`src/code/defaults/`, run on the host by
`code/builtin.ts`). A failing ready function keeps the built-in reason with
no actions, and a Set to ready click while it fails still sets the MR ready,
skips the team's actions and says why. The old plain keys (`board.ready`,
`board.readyActions`, `board.turn`) are retired: a store that still holds
them is skipped silently (`RETIRED_KEYS`).

Warnings reach the board as `codeWarnings`; the server drops `ownersOnly`
ones for anyone who cannot write the team's code (`code/viewer.ts`), and
the client draws one banner each (`CodeWarnings.tsx`). Team code is edited
on the console's Settings page; `apps/console/AGENTS.md` describes it.
