---
node: ready_and_green
---

# Lane's MR ready for review with CI green?

Only for a lane whose domain rules say a human merges it on the forge. The
human's merge can take days, so the lane does not wait for it: once the
MR or PR is ready for review and its CI is green, the worker's part is
done and its pane closes.

- **Yes**: `mr_view` reads `state: opened` and `draft: false`, and
  `mr_pipeline` reads a pipeline whose `status` is `success`. Close the
  lane with `herd_close`.
  Leave its ticket alone: the merge, not the close, finishes the ticket,
  and the forge's own integration moves it then.
- **No**: still a draft, or the pipeline is `running`, `pending`, `failed`,
  `canceled` or `null` (no CI on the head). End the turn; the next report
  or watchdog nag reads it again. A nag on a lane that is not ready is
  normal here, like one on a lane awaiting the integration job.
- **Merged since the lanes read**: `mr_view` reads `state: merged`. Take
  the merged lane's path: flip its ticket when it has one, then close it.
- **Closed without a merge**: `mr_view` reads `state: closed`. A green
  pipeline on a closed MR is not finished work, so never close the lane on
  it: take it to the off-script gate quoting the state; the proposed move
  is to hand the lane back to the user.
- **Unknown**: either read returned an error. Take it to the off-script
  gate quoting the error; the proposed move is the close once the user
  confirms the MR is ready and green.

Both reads work on GitHub and GitLab: on GitHub `mrUrl` is the PR's URL
and the pipeline is the PR head's checks.
