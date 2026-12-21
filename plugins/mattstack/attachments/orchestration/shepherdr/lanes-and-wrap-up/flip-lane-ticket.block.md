---
node: flip_lane_ticket
---

# Flip the lane's ticket, when it has one

Flip it just before `herd_close`, for each lane an integration report
merges. Only you close a done job's pane. The watchdog nags past
`herd.watchdog.nagMins` (default 30): for a merged lane this step was
skipped; for a lane awaiting the integration job or a merge gate it is
normal, so end the turn. A lane a human merges on the forge closes without
this step, at `Lane's MR ready for review with CI green?`.
