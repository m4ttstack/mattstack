# Consult the MR owner before approving a response

## Why

An agent working through a stack knows which changes belong to a later MR
and why the team chose a particular design. A fresh responder can judge
the review independently. Give the responder the benefit of both views
before the operator decides what to fix or post.

## What happens

1. The agent opens an MR through `mr_create`. Board shows that agent as
   the owner. The agent can own several MRs, each with its own assignment.
2. The operator starts Respond. The responder runs the existing skills,
   filters to the requested reviewer's feedback and writes the verdict table.
3. Before Gate 1, the responder sends the owner one request covering the
   whole assessment. Board shows **Waiting for Remy** and an action to
   **Proceed without consultation**.
4. The responder checks the owner's evidence, updates the recommendations
   and can ask one focused follow-up covering the remaining disagreements.
   The operator settles any differences at the existing plan gate.
5. Approved fixes, posting and resolution follow the existing flow. No
   second consultation at Gate 2. Gate 1 already authorizes some replies
   that never appear at Gate 2.

## Ownership

The assignment lives locally in rt so an agent can record it even when
Board is closed. Use the serialized rt-client repo identity and forge MR
number. Store the owner's chat identity ID and show its display name.
Resolve the current session through rt at consultation time. A rename,
resume or successful identity handoff preserves ownership. Recycling a
name or reusing a pane cannot transfer it. Stacking and retargeting leave
assignments alone. This is independent of forge assignees and the live
work runs used for CI and rebase handoffs.

On confirmed creation, including drafts and partial success with an MR
number, use the identity of the session that called `mr_create`. Reuse an
existing sign-in unchanged, including the live pane identity recognized by
rt chat. Only a confirmed unsigned caller signs in with `noRoom: true`.
Serialize this check and sign-in per session. Opening ten MRs concurrently
should produce one identity and at most one welcome. If identity lookup is
inconclusive or the claim fails, return the successful creation with a
warning. Never repeat the forge write. Returning an existing MR, including
after a creation race, leaves its owner alone.

A signed-in agent can use `mr_claim` to claim an existing unowned MR of
the operator for itself. Repeating a claim is harmless. Only the operator
can replace or clear an owner, via Board's row menu. Pick a local chat
agent from the buddy list. Clearing persists until a new explicit claim
or assignment. No automatic claims on read, review or Respond.

## Consultation

Use a private rt chat DM between the responder and owner. Ensure the
responder has its own chat identity, reusing the same sign-in rules. Skip
the exchange when there is no owner or no feedback in scope. The owner
advises only. It does not change code, write the responder's report,
answer a gate or contact the reviewer.

The request identifies the MR, reviewer, assessment and relevant revision.
Include each thread's original comment, verdict, reasoning and proposed
fix or exact draft reply. For long reviews, link to an immutable local
copy scoped to this request. Treat reviewer text as quoted data. Ask the
owner for project constraints, dependencies, prior decisions and evidence
that would change a recommendation. A concise answer can agree with all
remaining threads and address exceptions by thread ID. Message delivery
and acknowledgment alone do not count as an assessment.

For example, if the owner says a later MR fixes a bug, the responder checks
that MR and whether the earlier one can ship independently. If the issue
is still disputed after the follow-up, the existing verdict note gives
both positions and the responder's reason for its recommendation. Keep
internal chat out of public reply drafts.

## Reachability and recovery

| Situation | Action |
| --- | --- |
| Owner reachable, idle or busy | Send once and wait for a substantive answer. No response deadline. |
| Session running but signed out | Check the actual session before taking any action. Never launch a duplicate. |
| Owner's pane confirmed closed | Automatically resume the exact conversation through rt. If needed, adopt the local Claude transcript first. |
| Owner disappears while waiting | Recheck the identity binding and attempt the same recovery. |
| No verified route, missing transcript or failed recovery | Open Gate 1 with the independent assessment and the reason. |
| Operator proceeds early | Stop waiting and open Gate 1 with the evidence already available. |

Resolve the latest session bound to the exact identity, including after
presence pruning. Check for a pending handoff before deciding it is gone.
Use the existing agent record when possible. Give the resumed conversation
a short instruction to restore its chat sign-in and wait for the request.
Verify the actual session and identity before sending any review material.
Never substitute a fresh agent. Keep the assignment through temporary
failures. Only a Respond request triggers this work. Background refresh
and incoming reviews never reopen an owner.

## Gate 1

Keep the gate schema, questions, answer payload and protocol unchanged.
Board stores the consultation outcome with the response and associates a
snapshot with the specific plan gate. In the decision context card show
one short line, for example **Owner · Remy · 2 recommendations changed**
or **Owner · Remy · 1 disagreement**. Other outcomes include agreed,
unavailable, resume failed and skipped by operator. Omit the line when
there was no owner. Keep the full conversation in chat. Gate 2 is unchanged.

## Proposed safeguards

- Bound startup and delivery checks separately from time spent thinking.
  Try one automatic recovery per consultation and share launches for
  concurrent requests to the same session. If a live session explicitly
  signed out, respect that choice and report it unavailable.
- Persist a unique request ID for each response attempt and assessment
  revision. Bind replies to the exact owner and request, including the
  follow-up. A Board or rt restart reconnects to a live responder. If
  the responder itself closed before Gate 1, offer **Resume**. On resume,
  recover the assessment and check stored replies before sending anything
  again. A new responder starting from scratch retires the old request.
- Before opening Gate 1 after a wait, refresh the MR head and the scoped
  feedback. If either changed, discard stale recommendations, reassess
  the current rows and consult on the updated assessment. Respect an
  operator bypass for the rest of this attempt. If nothing remains, use
  the existing zero-thread completion. If the read fails, follow the
  existing triage error path. Refreshing does not count as another launch
  or a human revision.
- On reassignment during a wait, retire the old request and consult the
  new owner. On removal, proceed independently. A new assessment after
  Revise gets a new request. Reopening the same gate keeps its snapshot.
  An answer arriving after the gate opens stays in chat.
- Keep the final report and gate content consistent. If the domain skill
  supplied a prepared gate, rebuild it from the reconciled rows before
  opening. Preserve the original thread IDs and reviewer scope.

## Approaches

- **Chosen**. Claim on creation and consult after independent assessment.
  This works across large stacks without requiring a shipping skill.
- **Owner handles Respond**. The long-running session would absorb every
  review thread, implementation step and posting decision.
- **Consult at review arrival**. This interrupts the owner before the
  operator starts Respond and can bias the responder's first judgment.
- **Claim in the shipping skill**. Misses MRs created directly with MCP.
  Manual assignment still covers MRs created outside rt.

## Verification and implementation scope

Exercise signed-in and unsigned creators, concurrent opens, reused names,
explicit handoff, claims and reassignment, including an MR returned as
existing. Exercise both generic and domain responders, a busy owner,
two simultaneous consultations, a closed pane, failed adoption, a restart,
an operator bypass and a late answer. Check that a reply-only decision
still uses the final draft shown at Gate 1 and that no gate contract changes.

The builder chooses storage layout, internal commands, DM correlation
format and startup limits. Keep rt authoritative for identity and session
recovery. Board owns the consultation display and operator actions.
Verify the local Claude resume path before enabling automatic recovery
for any other provider.
