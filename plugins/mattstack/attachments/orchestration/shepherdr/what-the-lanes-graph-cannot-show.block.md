---
order: 6
props:
  rules:
    merge: add
    default: ""
---

# What the lanes graph cannot show

- **The two objective checks.** `herd_lanes {herd}` returns a row per active job (`commits`; `drift.files`, committed and uncommitted work since the merge base; `collidesWith`) plus herd-wide `collisions`. Compare each job's `drift.files` against its write fence yourself; no fence is stored. A job whose tree is gone has no row (it is in `skipped` with a reason), and the drift check skips it.
- **A report is a claim, not a merge.** Answer "Merged on the repo?" from the job's row `merge.state` (GitHub or GitLab) alone, never the report or a forge read of your own (the `mr_view` and `mr_pipeline` reads after it answer only the ready check of a lane a human merges): `merged` is yes; `open`, `closed` or `none` is no; `unknown` goes to the off-script gate with the read's error. A lane with no row (a merge can dispose its tree) goes there with its `skipped` reason, and the proposed move closes the lane once the user confirms the merge. The row's `unmergedReports` feeds `Unmerged reports for this lane spent?` (see **Budgets**).
- **The merge queue.** `mr_merge` returning `queued: true` is not a merge: the row reads `open` until the queue lands the PR. Call `mr_merge` with `wait: true` to hold until it lands; `dropped: true` is a merge call that did not land, and the PR stays out of the queue, even after a push, until its fix is reviewed and a call passes `requeue: true`; `timedOut: true` means call again.
- **Job state is the daemon's.** It marks a job `done` when its report is published.
- **The integration job.** Its brief merges or cherry-picks the job branches, runs full verification, carries the shipping conventions, and reports. The first is `integration-1`; a lane that joined after it spawned gets the next number, and that brief covers only the lanes no integration job has merged.
- **Domain hook: after the report.** Unbound: the integration job merges. Bound domain rules may define what follows a report (the worker ships through its own skill chain, the shepherd merges after a gate, or a human merges on the forge and the lane closes once its MR or PR is ready for review with CI green, without waiting for the merge or flipping its ticket; how jobs feeding one deliverable integrate) and whether it waits for the user to ask. Fixing and pushing stay with workers.
- **Domain hook: wrap-up.** Unbound: as drawn. Bound domain rules may state their own tree lifecycle (trees that dispose themselves on merge, what a disposal refusal means); follow it over the defaults here.

{{props.rules}}
