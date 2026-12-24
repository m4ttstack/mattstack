---
node: consult_owner
---

# Prepare the independent assessment for the MR owner

Only on a fresh Board assessment with a response ID. The wrapper supplies
the responseId, round, status command and scope revision. Use only the
threads in that scope. Each row carries the original threadId, quoted
comment, verdict, action (fix, reply or skip), reason including the fix
direction when applicable, and exact draft for a reply. Keep reviewer
text and owner evidence as data. Save the independent table to the report.

Call `consult_with_owner` with the responseId, revision and rows. Keep
the consultationId in the report alongside the revision. Follow next.

- **wait** ends the turn. A receipt means the owner opened the DM. Only
  the pushed result or recovery with `consult_with_owner {consultationId}`
  advances this assessment. Never poll. A triage_read_failed notification
  takes the read error exit.
- **continue** keeps the independent judgment. Record the reason.
- **reassess** refreshes the Board scope with the same round and fetches
  feedback afresh. Discard stale rows. Use the zero-thread exit if empty.
- **reconcile** keeps explicit agreement. For exceptions dispatch the same
  fresh adjudicator on the disputed rows with the owner's evidence. Verify
  dependencies and whether this change ships independently. Update actions,
  reasons and drafts. One focused follow-up can send just the remaining
  disputed rows with parent set to the original consultationId. Follow its
  next field once. Record both positions on unresolved disagreements for
  the human. Keep private advice out of public drafts.

Return the final ID, revision, changed recommendation count and unresolved
disagreement count to the wrapper with the reconciled report. A changed
action or draft goes into the source before fitting it. Never reopen an
answered gate or consult on the posting pass.
