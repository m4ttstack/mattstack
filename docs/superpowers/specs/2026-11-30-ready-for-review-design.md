# Ready for review

Linear: P-BOARD-29 (RT-628, RT-629, RT-630, BOARD-75..80, RT-631).

## Intent

Teams use a Slack post as the "ready for review" signal. That ties the
signal to one channel and one habit. Some teams want a label, some Slack,
some neither. The draft flag alone is too broad: authors often want a small
group to look before the whole team. mattstack gives each team a
configurable "ready for review" action, and a Ready filter that still
counts teammates who are not on mattstack.

## Decisions

- **Set to ready**: one click on a board row, no dialog. Clears draft, then
  runs the team's configured ready actions.
- **Ready actions flyout**: every configured action, runnable one at a
  time, plus Clear draft.
- **Catalog** (`board.readyActions`, team and user scope): `clearDraft`,
  `label` (names), `slack` (post to team channel), `reviewers` (people),
  `githubTeam` (slug), `notifyPeers`. Ordered list of typed entries.
- **Ready filter** (`board.ready`, team and user scope, shaped like
  `board.turn`): signals `label`, `slackPost`, `reviewers`. Any one counts.
  Unset means `slackPost` only, which is today's Posted chip. The label the
  board looks for is the team's `label` action names.
- **Post to Slack** stays its own row menu item, unchanged. Code owner
  requests keep their own path ("request review from…").
- **`mr_ready`** stays a plain undraft. Agents never announce an MR.

## Principles

- "Ready" is derived from what anyone can see on the MR or in Slack. The
  board stores no ready flag.
- Forge writes go through the daemon's `mr:action`. The review Slack post
  stays in the board behind a small interface so RT-631 can move it to rt
  without touching ready actions.
- Every action is idempotent: a label already present is skipped, an MR
  already posted is linked, not reposted.
- Clear draft runs first. If it fails, nothing else runs. Other actions run
  independently and report their own result. Nothing rolls back.

## Approaches considered

- **A. The board owns ready actions** (chosen): the runner lives in the
  board server, forge writes through the daemon, Slack through the board's
  existing post. One caller today; the runner depends only on two
  interfaces so it can move later.
- **B. An rt verb owns them**: reusable from CLI and agents, but the Slack
  post and its state live in the board, and nothing asks for that reach.
  Moving Slack into rt is its own ticket (RT-631).
- **C. Labels only, Slack via team automation**: least code, drops Slack as
  a ready action for teams without automation.

## Out of scope here

- Settings UI (BOARD-77) and the row menu (BOARD-78) are built live with
  Matt after the server pieces land.
- Reviewers / GitHub team actions (RT-630) and notify (BOARD-79) are
  skipped by the runner with a clear note until their tickets land.
