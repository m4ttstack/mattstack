# Human Todos forwarding for herd workers (RT-633)

## Intent

A herd worker that needs Matt to act (look at screenshots, run a command, sign in) adds a Human Todos item in its own pane. Matt watches the shepherd's pane, so the item goes unseen and the worker waits on it. Seen on BOARD-79: the shepherd had to dig out the image paths and re-add the item by hand.

The fix: inside a herd, a worker's item shows in the shepherd's Human Todos pane, labelled with the job name. Whatever Matt does with it (Done, Dismiss, Run, a written note) goes back to the worker that added it, as if he had done it in the worker's own pane.

## Goals

- A worker's `add` shows the item in the shepherd's pane, labelled with the job name.
- Done, Dismiss, run results, Stop and the user's notes reach the worker that added the item, in the same words a local item's would.
- Image items open the worker's files from the shepherd's pane. Run items run in the worker's folder.
- The worker's `list` and `withdraw` keep working on items it forwarded.
- A session outside a herd behaves exactly as today.
- The shepherdr job template tells workers how to ask for a human step.

## Non-goals

- Forwarding between machines. Both sessions run on the same Mac.
- Forwarding chains (a shepherd forwarding on to someone else). Items that arrive by forwarding are never forwarded again.
- Any rt or herdr dependency in the mod. It stays usable on its own, as its README promises.

## Anti-goals

- An item that vanishes: if the shepherd can't take it, the worker keeps it in its own pane rather than sending it nowhere.
- A worker that hears a reply twice, or hears the shepherd's own items.
- Losing another session's saved list. Items do not travel through `$.store`, which is one JSON file per plugin that every session writes as a whole, so two sessions saving at once can overwrite each other.

## Approaches

1. **Mod to mod through a mailbox folder (picked).** A generic env var, `HUMAN_TODOS_FORWARD_TO=<session id>`, names the session that should take this session's items. `rt herd spawn` sets it to the herd's shepherd session. The two mods exchange one file per message under the mod's cache folder. The mod stays free of rt and works for any parent that sets the variable.
2. **A `herd_todo` verb through the rt daemon.** The worker calls an rt verb and the daemon hands the item over. The shepherd's mod would still need a way to take in items from another session, so this only adds a hop and ties the item flow to rt.

Matt picked 1. Within 1, `$.store` was ruled out as the transport for the reason under Anti-goals.

## Design

### Mailbox

- Folder: `$HOME/Library/Caches/human-todos/inbox/<session id>/`. It ignores `XDG_CACHE_HOME` on purpose (my call): a worker started from the daemon's environment and a shepherd started from Matt's shell must reach the same folder, and `HOME` is the one value both share.
- One JSON file per message, written to a temporary name and renamed into place (`$.fs` has no rename or delete, so `mv` and `rm` go through `$.process.run`) so a reader never sees half a file. The name starts with the time so files sort in order: `<epoch ms>-<random>.json`.
- The receiving session reads its folder on a 1 s poll (the mod already polls herdr runs every second), handles each message, then deletes the file. A message it can't parse is moved to `inbox/<session id>/bad/` and logged to debug.

Message kinds:

| Kind | From | Carries |
|---|---|---|
| `add` | worker to shepherd | the worker's session id, the job label, the worker's item id, the `AddInput` (with `cwd` filled in from the worker's folder when the item has none) |
| `withdraw` | worker to shepherd | worker session id, worker item id |
| `reply` | shepherd to worker | worker item id and the `Outcome` (`done`, `skipped`, `message`, `ran`, `stopped`, `ended`), with the run's log path in place of its output |
| `returned` | shepherd to worker | worker item id and the reason (the shepherd's session cleared or moved on) |

### Heartbeat

Every session with the mod writes `inbox/<session id>/.alive` (the current time) every 5 s while it runs, since the mod can't tell it is a shepherd (my call: one small file write each 5 s is cheap). It is removed, and at `session.end`. A worker treats a target whose heartbeat is missing or more than 15 s old as gone.

### Worker side (`HUMAN_TODOS_FORWARD_TO` is set and is not this session's own id)

- `add`: if the target is alive, write an `add` message, keep a local stub with `forwardedTo: <target>` and status `open`, and return the tool result saying the step is in the shepherd's pane. If the target is gone, add the item locally as today and say so in the tool result ("the shepherd's session isn't running, so it is in this pane").
- Stubs never show in the worker's own pane or band. `list` shows them with a "(in the shepherd's pane)" marker. `withdraw` on a stub removes it and sends `withdraw`.
- Each `reply` is settled against the worker's own stub with the worker's own `report`/`settle`, so the agent hears its own item id and title in the same words a local item would produce: a prompt for Done, a run result, Stop and notes, and a waiting notice for a dismissal.
- The worker deletes a `reply` file only once its prompt was accepted (or its notice stored). A prompt that fails leaves the file, and the next poll tries again. So the shepherd needs no acknowledgement: writing the reply file counts as sent (my call).
- A `returned` message turns the stub back into a normal item in the worker's own pane, and the agent is told: `#3 "…": the shepherd's session ended, so this step is back in your own Human Todos pane.`
- The job label comes from `HUMAN_TODOS_FORWARD_LABEL` when set, otherwise the repo name the mod already works out for herdr tab labels.

### Shepherd side (any session that finds messages in its inbox)

- `add` creates a normal item with a new local id, plus `from: { session, itemId, label }`. The pane shows the label as a prefix on the title, e.g. `[board-79] Look at the chip screenshots`.
- Every action works as it does on a local item: image Open uses the absolute paths, Run uses the carried `cwd`, run logs go in the shared cache folder, which the worker can Read.
- When `report` settles an item that has `from`, the mod writes a `reply` to `from.session`'s inbox instead of prompting the shepherd. A dismissal adds no notice for the shepherd.
- `withdraw` removes the matching item (by `from.session` + `from.itemId`) and runs the same cleanup a local withdraw does.
- Clearing finished items and the 30-day list expiry treat forwarded items like any other.
- When the shepherd's list is left (`session.end` for a clear, or the resume-away path in `leaveList`), every forwarded item that is still open, confirming or running goes back to its worker as `returned` before the list resets. A running item's script is stopped first, as a withdraw would. (Matt's call.)
- When a worker's heartbeat is stale, its forwarded items show `(worker gone)` beside the label, so Matt knows a reply will wait until that session is resumed.

### rt side

- `lib/daemon/handlers/herd.ts` spawn env adds `HUMAN_TODOS_FORWARD_TO: herd.shepherdSession` and `HUMAN_TODOS_FORWARD_LABEL: <job name>`.
- The shepherdr job template's block source under `plugins/mattstack/attachments/orchestration/shepherdr/` (so team packs that compile shepherdr from it pick it up), and the compiled `plugins/mattstack/skills/shepherdr/references/job-template.md`, tell a worker: for a step only Matt can do, add it with `mcp__human-todos__add` as usual; it shows in the shepherd's pane, and the result comes back to you.

### Docs and version

- The README gains a short "Forwarding to another session" section naming the two variables.
- `mod.json` version bump (0.7.4 to 0.8.0), with the matching mattstack plugin bump the release flow needs.

## Known limits

- The env var is fixed when the worker starts. If the shepherd's session id changes (adoption, clear, resume), the old target's heartbeat goes stale and new items stay in the worker's pane until the worker is respawned. Open items already forwarded come back as `returned`.
- A worker that clears its own session loses its stubs. Replies to it wait in an inbox nobody reads, and the shepherd shows `(worker gone)`.
- A reply written while the worker's session is gone waits in its inbox, and the worker handles it when the session is resumed.

## Left to the builder

- Exact module split (a new `forward.ts` next to `herdr.ts` and `local.ts` is the natural home).
- How the mailbox poll shares the existing timer and spinner code.
- Test layout in the existing harness (`harness/*.test.ts`), including a two-session world in `test-world.ts`.
