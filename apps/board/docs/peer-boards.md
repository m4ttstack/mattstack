# Peer boards and the switchboard

When your teammates each run their own board, a small relay called the
switchboard lets those boards ask each other for reviews and re-reviews
without either board talking to the other directly. It is entirely optional: skip it and the
board works exactly as it does without it.

What it adds:

- **Org announcements.** Org owners and admins can send everyone a macOS
  notification with `rt team announce`. A running board shows it within a
  minute, and anything over a day old is dropped.
- **Live peer badges.** When a peer's board reports a review going into or out
  of flight on one of your MRs, your row picks up the badge.
- **Request re-review.** A row action on your own MR ("ask `<reviewer>`'s
  agent to re-review") asks that reviewer's board directly. When the
  switchboard has heard nothing from that reviewer but their re-review latch
  is open on the MR, the same action resolves the latch thread instead, and
  their board picks it up on its next triage pass. It then shows "asked in the
  MR thread" until their board answers in the thread.
- **Request review.** "request review from…" on your own MR opens a picker of
  everyone not already engaged with it whose board takes asks, behind one
  search over names and teams. Picking someone opens the ask confirm, with an
  optional note, before their board is asked for a first look. A peer board
  running a version without this ask drops it silently; the chip self-expires
  to "no-response" after 48 hours.
- **Asking another team.** The picker runs in the Code Owner post's order:
  your team, then each owner of a Code Owner section on the MR that still has
  to approve, in CODEOWNERS order, then every other team. Owners carry a
  needs approval or approved badge ("checking…" while the MR has changed
  since its approvals were read), and your team carries one too when it owns
  a section. A section reaches its team through the Slack channel in its name
  and the team directory, the same way the Code Owner posts do; a channel no
  team claims is listed by its channel, and a section naming no channel by
  its section. An owner still to approve with nobody on a board offers
  "post in #channel…", which opens the Code Owner post dialog with only that
  channel ticked, or "posted in slack" once its channel has the post. A
  section naming no channel shows "slack channel not known". Selecting
  several rows keeps the teammates-only list.
- **Request response.** The reverse direction: once your review of a
  teammate's MR finishes with comments, "ask `<author>`'s agent to respond"
  asks the author's board to answer the feedback. Their board reports the
  respond lifecycle back so your chip confirms and clears.
- **The ask band.** Whatever you asked a teammate's agent for shows as a band
  at the foot of the row, outside the status line and its "+N active" count:
  requested, running, done (with the verdict), failed, declined or no answer.
  Clicking it opens the trail with times. A finished ask stays for 24 hours.
  **Dismiss** (done, failed, declined, no answer) drops it from the row;
  **Retry** (failed, declined, no answer) scraps the recorded ask and sends the
  same kind of ask to the same teammate again.
- **Enrollment-aware pickers.** The relay tells each peered board who is
  enrolled (usernames only, refreshed on the board's peer tick), and the ask
  actions offer only those teammates. Against an older relay without the
  listing, the pickers fall back to the whole roster and an ask to an
  unenrolled member surfaces the relay's refusal as before.
- **Who has room to review.** Each board shares a level from 1 to 4 for how
  many reviews are on its person's plate, and the "request review from…" picker
  shows it as a small icon. With `board.shareClaudeUsage` on (off by default;
  the org, a team or a person can set it) the level also counts how much Claude
  usage is left on the account the board's agents run on. An org or team
  setting covers company Claude plans only: a personal plan is shared only when
  that person turns the setting on themselves. Seeing the icons needs a key on
  the org's roster, which an admin's `rt team members sync` records; a new key can take
  an hour to work. A board whose MRs have not synced for a day shares nothing.
- **Ready notices.** When your team's ready actions include `notifyPeers`,
  setting an MR to ready tells every peered teammate's board, and their row
  for that MR shows that you marked it ready.
- **Author-driven re-review.** Independent of the switchboard: the MR author can
  ask by resolving the latch thread on the MR itself, with no peer board
  involved. See [agent actions](agent-actions.md#reviewer-side-automation).
- **Guarded auto re-review.** The reviewer side can run `bun run triage` on a
  cron so an incoming nudge is picked up and re-dispatched automatically. See
  [agent actions](agent-actions.md#reviewer-side-automation) for the
  guardrails.

## Teammate setup

Peer features need `defaultMember` set to your own GitLab username. That is how
the board tells your MRs from everyone else's, so with `"all"` it stays silent
and publishes nothing to peers.

`bun run setup` prompts once for a board invite. Paste the whole link your
operator gave you (`.../invite/<code>`) and setup redeems it, writing the
token it gets back to `.env` as `SWITCHBOARD_TOKEN`. Blank input keeps
whatever is already configured. The board only accepts an invite from
mattstack's own switchboard; an invite link on any other host is refused.

Everything degrades cleanly when peer features are not set up: no badges, no
nudge action, and `POST /nudge` returns `400`.

On a Mac in an rt team, `rt team join` with the invite your org admin sent
stores the board's switchboard token for you. If the switchboard ever stops
accepting this board's token, because the admin removed or re-minted it for
instance, ask the admin for a fresh invite (`rt team invite`) and run
`rt team join` with it.

## Operator setup: run a switchboard

The switchboard is a separate deployable in `switchboard/`: a store-and-forward
relay, one process, one SQLite file. To deploy it to
[Railway](https://railway.app):

- **Service root**: the apps repo root, not `apps/board/switchboard/`. The
  relay imports shared types from the board's `src/peer/`, so a service rooted
  at the switchboard folder cannot resolve them.
- **Builder**: Dockerfile, path `apps/board/switchboard/Dockerfile` (the
  `RAILWAY_DOCKERFILE_PATH` variable). It copies only the relay's files and
  runs no `bun install`, because the board's `package.json` has workspace
  dependencies that only resolve in the workspace.
- **Watch paths**: `apps/board/switchboard/**` and
  `apps/board/src/peer/envelope.ts`, so pushes elsewhere in the workspace do
  not trigger a redeploy of the relay.
- **Volume**: attach one and point `SWITCHBOARD_DB` at a path on it. Otherwise
  the database lives on ephemeral disk and every redeploy loses all board
  registrations.
- **Env**: `SWITCHBOARD_ADMIN_TOKEN` is the relay operator's token. Make it at
  least 32 random characters (`openssl rand -hex 32`); the relay warns when it
  is shorter and refuses to start when it starts with `sbo_`. It stays with the
  operator and is never shared with an org. `PORT` is supplied by Railway.
- **Orgs**: each org has its own switchboard token (`sbo_` and 64 hex
  characters). The first deploy puts today's boards in one legacy org. The
  operator mints and rotates org tokens with `apps/board/switchboard/operator.ts`.
  The move and the rotations are in `docs/switchboard-org-tokens.md`.
- **Env, optional**: `SWITCHBOARD_TELEMETRY_TOKEN`, a value you pick, turns on
  the version readout. Open `GET /telemetry?key=<token>` (or send the token as
  a bearer) to see which versions each Mac runs. Unset, the page returns 404.
  Store the same value with `rt secrets set rt switchboardTelemetryToken`, and
  `rt telemetry open` opens the page with it filled in.
  Macs report to `POST /telemetry/ping`; rows not seen for 90 days are dropped.

### Push

Asks reach a board in seconds rather than on its 60s poll. The rt daemon on
each Mac holds a long-poll on the relay
(`GET /inbox/wait?since=<cursor>&timeout=25`), which returns the moment mail
lands for that board without consuming it. The daemon then broadcasts
`peer-inbox`: the board pulls its inbox on that event, and rt's `board-peer`
cron trigger runs `board triage --peer` to start the agent. The board's own
60s poll stays as the fallback, so a daemon or relay that is down only costs
speed.

Deploy the relay before shipping a release that carries the waker; the relay
change is additive and older boards keep polling.

## Inviting teammates

Inviting and removing teammates is the CLI's job, run on the Mac that holds
the org's switchboard token (`rt team admin-secrets --token-stdin` stores it;
the relay operator mints it):

- `rt team peer` connects your own board: it registers your username and
  stores the token where `rt team join` would. `rt team create` runs it for
  you when the org's switchboard token is already on this Mac.
- `rt team invite --handle <username>` mints the teammate's board token and
  seals it into their team invite, so `rt team join` peers their board.
- `rt team members remove <username>` takes them off the team and deletes
  their board's registration on the switchboard. Their token stops working
  immediately, pending envelopes for them are dropped, and the handle leaves
  every board's enrolled list on its next refresh. Run on a Mac without the
  org's switchboard token, it does everything else and says their board is still
  connected: only the switchboard owner can disconnect it. Scripted, it is
  `DELETE $URL/boards/<username>` with the org's token as the bearer.
- `rt team status --json` carries a `peered` flag per member: true or false
  when the switchboard answered, null when nothing on this Mac can ask it.

The board's settings ("team members") shows the same thing read-only: with
the org's switchboard token in place, a teammate whose board is connected gets a
**peered** badge beside their name.

The invite code travels in the URL path, so it shows up in the relay host's
access logs (the platform's edge logs) even though the relay itself never logs
it. Treat invite links as short-lived secrets: hand them over the way you would
a password, and if one may have leaked, re-invite that handle. The relay keeps
one outstanding invite per handle, so minting a fresh one replaces the old code
and the leaked link stops working.

## Scripted operator setup

The relay endpoints stay plain HTTP with the org's switchboard token as the bearer, for scripting
or a headless operator setup:

```sh
# Mint a board directly. username = their GitLab username, lowercased; one board
# per username; re-minting rotates the token, so hand out the new one if you do.
curl -X POST $URL/boards \
  -H "Authorization: Bearer $SWITCHBOARD_ORG_TOKEN" \
  -H "content-type: application/json" \
  -d '{"username":"grace"}'

# Or mint a one-time invite link.
curl -X POST $URL/invites \
  -H "Authorization: Bearer $SWITCHBOARD_ORG_TOKEN" \
  -H "content-type: application/json" \
  -d '{"username":"grace"}'
# -> {"code":"...","username":"grace","expiresAt":...}; hand out "$URL/invite/<code>"
```

The invite link works in `bun run setup`'s prompt. A raw `POST /boards` token is for headless operator setups
only: put it in `.env` as `SWITCHBOARD_TOKEN` yourself.

## Privacy

The relay records an opaque org id per board and nothing else about the org.

The switchboard carries envelopes: who wrote to whom, when, about which MR, and
what state it is in. Text that people or agents write is sealed on the sender's
Mac with `age`, to the keys the org's roster holds for its recipients, and only
their Macs open it. The relay, and the person who runs it, cannot read it.

| Message                                                         | The relay can read                                                                      | Sealed                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------- |
| Asks (`review-request`, `re-review-request`, `respond-request`) | `mrUrl`, `iid`                                                                          | title, branch, note                |
| `nudge-outcome`                                                 | `mrUrl`, `iid`, `nudgeId`, `result`, `declined`, a fixed reason                         | the decline note, any other reason |
| `review-state`                                                  | `mrUrl`, `iid`, `status`, `outcome`, `updatedAt`, `nudgeId`, `parkedAt`, a fixed reason | any other reason                   |
| `respond-state`                                                 | `mrUrl`, `iid`, `status`, `outcome`, `updatedAt`, `nudgeId`                             | it carries no text                 |
| `ready-notice`                                                  | `mrUrl`, `iid`                                                                          | it carries no text                 |
| `announcement`                                                  | a placeholder title and message                                                         | the real ones                      |
| Board status (`PUT /status`)                                    | that a board sent one, and when                                                         | both levels and the time           |
| Support request                                                 | `id`, `to`, `kind`, `sentAt`, `mac`                                                     | the whole request                  |
| Support status                                                  | `requestId`, `state`, `at`                                                              | reason, persona, Slack link        |

Every envelope also carries its id, its type, its sender and its recipient, and
the times it was sent and received. A support host's Mac also tells the relay
its own name, so two of them do not answer at once. A fixed reason is one of the codes or
phrases the board itself writes, such as `cooldown` or "busy right now"
(`WIRE_REASONS` in `src/peer/sealed.ts`).

Sealed text is never sent in the clear instead. When a recipient has no key on
the roster, or this Mac cannot seal, an ask, outcome, review state or support
status goes without its text, and the sender of a note is told (`/nudge` and
`/asks/decline` answer `noteSent: false`). A support request or an announcement
is refused instead. An org admin's `rt team members sync` records the keys in
the roster (`mattstack.roster`), each as `agePublicKey`.

What this does not do:

- It does not hide who messages whom, about which MR, and when.
- It does not prove who wrote an ask's note. Anyone can encrypt to a public
  key, so the relay could invent one. Support messages carry the org's own
  signature.
- It does not protect an agent from what a teammate's text tells it to do.
- It does not protect against the app itself: whoever ships mattstack ships the
  code that encrypts. Nor does it encrypt text at rest on the recipient's Mac.

Board endpoints, `/nudge` included, stay local-only whether or not peer
features are configured. `src/__tests__/no-plain-text-on-the-wire.test.ts`
fails when a payload gains a field that is neither a routing fact nor sealed.
