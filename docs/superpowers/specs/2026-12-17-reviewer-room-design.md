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
not reviewed yet. One MR counts once. An MR they commented on is waiting on
its author and does not count.

**Claude usage.** A new daemon command returns only a level, taken from the
limit closest to running out on the account in `board.agent.account`, or the
signed-in account when that is unset. It looks at monthly spend and the
5-hour and weekly limits, and skips limits on a single model. It reuses `lib/usage-limits/read.ts`
and caches for 15 minutes. If the account cannot be matched or read, usage
is left out; it never falls back to another account.

**Sharing.** A new on/off setting, `board.shareClaudeUsage`, can be set for
the org, a team or a person, and is off when nobody has set it. The most
specific one wins: a person's own choice beats their team's, and the team's
beats the org's. So an org or team can turn it on for everyone, and anyone
can still turn it off for themselves. The console's settings page
already shows the value in force and where it came from. While it is off the board neither reads nor
sends usage, and turning it off clears the shared level on the next tick.
The reviews level is always sent by a peered board.

**Relay.** `PUT /boards/self/status` takes `{ reviews, usage? }`, each a level
from 1 to 4. The relay keeps the latest per board with its own
clock, replaces it whole on each write, and deletes it with the board.
`GET /peers` adds a `status` map, limited to the caller's org. The board's
60 second peer tick sends on change and at least hourly. An older relay
answers 404, and the board stops trying until it restarts, as it does for
`/boards/self/asks`.

**Privacy.** Only the levels leave a Mac. The relay can read them, so they go
in the Privacy table in `apps/board/docs/peer-boards.md`. They are
not text a person wrote, so they are not sealed.

## Order of work

1. Relay route and storage, deployed before the app release. Older boards
   ignore the new field.
2. The daemon usage level and the setting.
3. The board's count and reporting.
4. The icon: mocked, then built live with Matt.

## Tests

- Counting: each source, one MR in several sources, drafts, own MRs, MRs
  already commented on.
- Levels: both sides of every threshold, and the lower one winning.
- Usage: off by default, on from the org or the team, a person's own off
  beating both, cleared when turned off, left out when the account
  cannot be matched.
- Relay: another org's status is never returned; anything but 1 to 4 is refused.
- Picker: no icon for a missing or day-old status, and asking still works.

## My calls, easy to change

The thresholds, the 24 hour cutoff, usage being off by default,
a person being able to opt out of an org or team setting, and the reviews level always being shared.
