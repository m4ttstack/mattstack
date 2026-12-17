# Who has room to review

## Why

Picking someone in "request review from…" is a guess: nothing shows who is
already buried in reviews or nearly out of Claude usage.

## Goal

Each person in the picker gets one small icon for how much room they have.
No numbers or words in the row. Hovering the icon says why.

Not goals: ranking or hiding people, blocking an ask, showing a teammate's
usage percentage or spend, changing the picker's order, or the multi-row
teammates-only list. Marking who knows the code is a separate, later change.

## What you see

The icon has four bars. More filled bars means more room.

| Filled bars | Meaning | Reviews on their plate | Claude usage, if shared |
|---|---|---|---|
| 4 | wide open | 0 | under 50% |
| 3 | some room | 1 or 2 | 50% to under 75% |
| 2 | getting full | 3 or 4 | 75% to under 90% |
| 1 | little room | 5 or more | 90% or more |
| no icon | their board has not reported in 24 hours | unknown | unknown |

Reviews and usage each give a level, and the icon shows the lower one.

Hover lists the reasons in words, such as "busy with reviews" and "low on
Claude usage". Keyboard focus on the row shows the same text, and the row's
accessible name includes it. Someone who does not share usage gets the icon
from reviews alone, and the hover says nothing about usage.

The icon's look is settled with Matt in a mock, in both colour schemes,
before it is built.

## Approaches

1. **Each board reports its own level to the switchboard (picked).** Counts
   are right across teams. It needs a relay deploy, and a person's icon
   appears once their Mac is updated.
2. **The asking board counts, and only usage is shared.** Works without
   teammates updating, but a board only knows the MRs it tracks, so people on
   other teams would look free when they are not.
3. **Boards message each other.** No relay change, but every change goes to
   every person and queues up for boards that are offline.

## How it works

**Reviews on a plate.** A person's own board counts distinct open, non-draft
MRs by others where any of these holds: a review is queued or running, an
ask is waiting for their go-ahead, or they are an assigned reviewer who has
not reviewed yet. The board reports nothing while some of its people or
codeowner sections are still being fetched. One MR counts once. An MR they commented on is waiting on
its author and does not count.

**Claude usage.** A new daemon command returns only a level, taken from the
limit closest to running out on the account the board's agents launch on:
`board.agent.account`, else `agent.claude.account`, else the signed-in
account. An empty `board.agent.account` means the signed-in account. It looks at monthly spend and the
5-hour and weekly limits, and skips limits on a single model. It reuses
`lib/usage-limits/read.ts` and caches for 15 minutes. If the account cannot be
matched or read, usage is left out; it never falls back to another account.
While the first read is still running the board sends nothing, so someone nearly
out of usage never shows as wide open meanwhile.
The command is on rt's socket only: no HTTP route, MCP tool or rt verb names it.

**Sharing.** A new on/off setting, `board.shareClaudeUsage`, can be set for
the org, a team or a person, and is off when nobody has set it. The most
specific one wins: a person's own choice beats their team's, and the team's
beats the org's. The console's settings page already shows the value in force
and where it came from. While it is off rt does not read usage for this, and
turning it off replaces the shared status on the next tick, or deletes it when
the board cannot count reviews right then, a fresh start included. The reviews level
is always sent by a peered board.

**Personal accounts.** An org or team can only turn sharing on for company
Claude plans (`claude_team`, `claude_enterprise`). One email can hold a work and
a personal account, so the plan counts only when a Claude folder is signed in
to the same email and the same org as the account whose usage was read. When rt
read the usage with Claude Code's own token rather than through cswap, the token
must name a company plan too. A
personal plan, or one rt cannot identify, is shared only when the person turned the setting on
themselves. The daemon decides this, so a level that may not be shared never
reaches the board.

**Sealing.** A status says something about a person, so it is not a routing
fact, and the relay must not read it. The board seals both levels and the time
with `text:seal`, to the roster keys of the org members whose boards are
enrolled, and sends only the sealed string. The fields have a fixed length and
usage reads `0` when it is not shared, so the size does not tell either. The
binding names the sender, so the relay cannot show one person's status as
another's; a status whose sealed time is over 24 hours old is ignored, so it
cannot replay an old one for long. A status that cannot be sealed is never
sent plain: the old one is deleted from the relay instead.

Only a teammate whose roster entry has a key can see the icons. Their own
status still shows to others without one. An admin's `rt team members sync`
records the keys.

**Relay.** `PUT /status` takes `{ sealed }` up to 64 KB, `DELETE /status`
clears it, and `GET /status?since=<cursor>` returns what changed since the
cursor plus who has a status, within the caller's org only. The relay keeps the
latest per board for 24 hours, shows it only in the org it was sent in, and
deletes it with the board. The board's 60
second peer tick starts an exchange that sends when its levels or the
recipients change, and every hour otherwise, so a teammate with a new roster
key waits an hour at most. The tick never waits for the exchange, so a slow one
holds up no asks. An older relay answers 404, and the board leaves it alone for
an hour before it tries again, so it notices when the relay is updated.

**On this Mac.** The board's page data can be opened through a public tunnel,
so statuses go only into a local request's answer. They are not given to team
code, logs, support requests or the version ping.

**What this does not do.** The relay still sees that a board sent a status and
when. Anyone can encrypt to a public key, so the relay could invent a status;
it is a hint in a picker and nothing acts on it. Anyone who can push to the
org's settings repo can turn sharing on, which is why that reaches only company
plans and only as a level.

## Order of work

1. Relay route and storage, deployed before the app release. Older boards
   never call the route.
2. The daemon usage level and the setting.
3. The board's count and reporting.
4. The icon: mocked, then built live with Matt.

## Tests

- Counting: each source, one MR in several sources, drafts, own MRs, MRs
  already commented on.
- Levels: both sides of every threshold, and the lower one winning.
- Usage: off by default, on from the org or the team, a person's own off
  beating both, left out when the account cannot be matched.
- Personal plans: an org or team setting never shares one; the person's own does.
- Wire: a relay database holding a status contains neither level, and a status
  that cannot be sealed sends nothing but a delete.
- Relay: another org's status is never returned.
- Tunnel: a request from a public edge gets no statuses.
- Picker: no icon for a missing or day-old status, and asking still works.

## My calls, easy to change

The thresholds, the 24 hour cutoff, usage being off by default,
a person being able to opt out of an org or team setting, and the reviews level always being shared.
