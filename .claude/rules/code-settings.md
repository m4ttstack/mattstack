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

Code is read only from what was signed: `readCode` answers `unsigned` on an
org that is not signed, `held` when the team's scope is held or its folder
is missing, and otherwise reads the folder `signedTeamRoot` names: this
Mac's copy of the accepted or pending local link, never the clone, even
while HEAD is the sha a tree grant names. So a Console save that is not
pushed yet, or any other working-tree file, never runs. A missing half or a
stale header reads `incomplete`.

The host runs team code in a QuickJS sandbox (`@mattstack/code-settings/sandbox`,
the single-file build with its wasm embedded): one batch per key over the
rows it has no fresh result for, 50 ms and 16 MB per batch, one retry after
a first timeout. Any failure gives that key what the host computes with no
team code, with a warning, for five minutes or until the `.js` changes;
then the key runs again, so it retries at most once per five minutes.

The board owns three: `board.code.ready`, `board.code.authorTurn` and
`board.code.reviewerTurn`, team scope only. `board.code.ready` returns a
`ReadyConfig`, `{ ready, actions }`: the Ready mark's reason (or null) and
the actions Set to ready carries out; one action outside the menu makes the
whole result the wrong shape. Until a team has code for one, the board
computes it from the old keys (`board.ready` and `board.readyActions` for
ready, `board.turn` for the two turns) as before. A failing ready function
keeps the old settings' reason with no actions, and a Set to ready click
while it fails still sets the MR ready, skips the team's actions and says
why. `rt settings code convert` writes
a team's old values as code (both ready keys as one function), skips a key
that already has code, and leaves the old keys in the team store; a later
release retires them.

Warnings reach the board as `codeWarnings`; the server drops `ownersOnly`
ones for anyone who cannot write the team's code (`code/viewer.ts`), and
the client draws one banner each (`CodeWarnings.tsx`). Team code is edited
on the console's Settings page; `apps/console/AGENTS.md` describes it.
