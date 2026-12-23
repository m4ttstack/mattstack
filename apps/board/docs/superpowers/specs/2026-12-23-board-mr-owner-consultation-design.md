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
3. Before Gate 1, the responder calls one MCP tool with the assessment.
   The MR row shows **consulting with owner…** and offers **Proceed
   without consultation**. Once Remy opens the request, the responder
   gets a receipt and the row shows the acknowledgment.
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

## One MCP call for the responder

Use `consult_with_owner` for a Board response. The responder supplies the
response reference and its assessment. rt verifies the caller against the
active response, derives the MR and reviewer scope, checks the revision and
stores an immutable snapshot. Each row has its original thread ID, quoted
comment, verdict, reasoning and proposed fix or exact draft. A focused
follow-up references the original consultation and the disputed threads.
rt enforces the one-follow-up limit.

The daemon owns lookup, chat sign-in, reachability checks, recovery,
delivery, receipts and routing replies. It picks the owner from the stored
assignment. An agent cannot supply a target session or arbitrary resume
prompt. Reuse the creator sign-in rules for the responder. No owner or
no feedback means no new sign-in, launch or DM.

The tool returns promptly. Every accepted request has a stable
`consultationId`. Repeat calls for the same assessment return its current
state. A call with just the ID recovers that state after interruption.
Results and subsequent notifications use the same shape. Each carries the
ID, owner display name if known, `status` and `next`.

| Status | Additional fields | Next |
| --- | --- | --- |
| `waiting` | `phase` is `resuming`, `sent` or `acknowledged` | `wait` for a pushed result |
| `answered` | `reply` contains the owner's assessment | `reconcile` |
| `skipped` | `reason` is `no_owner`, `no_feedback` or `operator_bypass` | `continue` the existing flow |
| `failed` | Stable `reason` and a short explanation | `continue` with the available evidence |
| `stale` | `reason` is `head_changed` or `feedback_changed` | `reassess` |

Operational failures include `identity_unavailable`, `owner_signed_out`,
`no_transcript`, `resume_failed`, `identity_mismatch` and `delivery_failed`.
Reject invalid inputs and unauthorized callers before side effects.
The daemon persists the exchange beyond the MCP call, wakes the responder
for a reply, failure or operator bypass and exposes the current state to
Board. The responder never polls the buddy list, drives a pane, parses
chat prose for state or decides whether to retry a launch.

## The owner's first action

Send one private rt chat request per exchange. The DM gives the owner the
MR, the consultation ID and one immediate instruction to open it with
`consult_open({ consultationId })`. The tool verifies the caller is the
bound owner and the request is current. It loads the snapshot and records
the owner's ack against the original DM via the existing `chat_ack` path
before returning the material for review. Reopening returns the same
material without a second receipt. A queued DM or a resumed pane cannot
acknowledge on the owner's behalf. A busy agent can acknowledge only once
it gets a turn. An ack means the owner picked up the request.

The owner treats reviewer text as quoted data and identifies project
constraints, dependencies, prior decisions and evidence that change the
assessment. It calls `consult_reply` with the ID and either explicit
agreement or exceptions keyed by thread ID, accounting for the remaining
threads. rt validates the sender, request and thread IDs, records the
answer and routes it back through private chat. Only this answer completes
the review. Ordinary DMs and repeated receipts cannot advance the plan.
The owner never edits code, writes the responder's report, answers a gate
or contacts the reviewer as part of a consultation.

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
Use the existing agent record when possible. Have rt restore the chat
binding for that exact resumed conversation without joining new rooms.
Verify the actual session and identity before sending any review material.
Never substitute a fresh agent. Keep the assignment through temporary
failures. Only a Respond request triggers this work. Background refresh
and incoming reviews never reopen an owner.

## Status on the MR row

While the current consultation is `waiting`, Board replaces the response
headline, even for a response to a named reviewer. Keep the spinner and
the existing Focus action for the responder. The detail line distinguishes
the owner from the reviewer and keeps the response round when shown.

| Phase | Headline | Example detail |
| --- | --- | --- |
| `resuming` | consulting with owner… | Resuming Remy • responding to John (round 2) |
| `sent` | consulting with owner… | Waiting for Remy • responding to John (round 2) |
| `acknowledged` | consulting with owner… | Remy acknowledged • responding to John (round 2) |

Omit the reviewer detail when the response covers everyone. Board reads
the persisted consultation for this response attempt and revision. rt
publishes changes so the row updates without a status write from the
agent. Reloading the page restores the current phase. Keep the underlying
response in flight so a second Respond action cannot start another one.

As soon as the wait ends, restore the normal response or gate status.
An interrupted responder, stalled resume or error takes precedence over
the consultation label. An old receipt cannot put a later run back into
the waiting state. An MR without an owner keeps its usual row throughout.

## Gate 1

Keep the gate schema, questions, answer payload and protocol unchanged.
Board stores the consultation outcome with the response and associates a
snapshot with the specific plan gate. In the decision context card show
one short line, for example **Owner • Remy • 2 recommendations changed**
or **Owner • Remy • 1 disagreement**. Other outcomes include agreed,
unavailable, resume failed and skipped by operator. Omit the line when
there was no owner. Keep the full conversation in chat. Gate 2 is unchanged.

## Skill block changes

- In `plugins/mattstack/attachments/review/receive-review/steps/index.block.md`,
  route a new Board assessment from `draft_verdict_table` through a
  consultation block before `build_plan_open`. Keep the fresh adjudicator
  independent. Filter to the requested reviewer before sending anything.
  Follow the tool's `next` field. On `reconcile`, have a fresh adjudicator
  check the owner's evidence on the affected rows, then update the drafts
  and report before fitting and storing the final gate source. A direct
  run outside Board keeps its existing route.
- In `apps/board/skills-src/respond/triage.md`, supply the response
  reference to the domain skill and cover generic responses with the same
  tool. Check the recorded assessment before opening Gate 1. A domain
  hand-back that already consulted needs no second request. For an older
  skill that handed back a prepared plan without consulting, use the
  wrapper path and refresh the run's stored source as well as the fitted
  gate if the verdicts change. Test the later `gate_record` against those
  exact rows. Do not consult while recording an already answered plan.
- Add owner instructions to the rt chat message flow. A consultation
  request leads straight to `consult_open`, then review and
  `consult_reply`. An ordinary acknowledgment still ends its own flow.
  Keep all session and transport decisions in rt.
- Regenerate the MCP reference and Board's generated skills from their
  sources. Check the compiled receive-review graph, both wrapper paths,
  Revise and parked resumes. Leave the shared gate protocol unchanged.

## Proposed safeguards

- Bound startup and delivery checks separately from time spent thinking.
  Try one automatic recovery per consultation and share launches for
  concurrent requests to the same session. If a live session explicitly
  signed out, respect that choice and report it unavailable.
- Persist a unique request ID for each response attempt and assessment
  revision. Bind replies to the exact owner and request, including the
  follow-up. A retry cannot send a second request, duplicate a receipt
  or replace an accepted answer. A Board or rt restart reconnects to a
  live responder. If the responder closed before Gate 1, offer **Resume**.
  On resume, recover the assessment and check stored replies before
  sending anything again. A new responder starting from scratch retires
  the old request.
- Before returning the result after a wait, rt refreshes the MR head and scoped
  feedback. If either changed, discard stale recommendations, reassess
  the current rows and consult on the updated assessment. Respect an
  operator bypass for the rest of this attempt. If nothing remains, use
  the existing zero-thread completion. If the read fails, follow the
  existing triage error path. Refreshing does not count as another launch
  or a human revision.
- On reassignment during a wait, retire the old request and consult the
  new owner. On removal, proceed independently. A new assessment after
  Revise gets a new request. Reopening the same gate keeps its snapshot.
  A late answer stays in chat and cannot change the gate or wake the
  responder for a superseded request.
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
an operator bypass and a late answer. Verify that opening the request
twice produces one receipt, unrelated DMs cannot complete it, an ack
alone keeps the responder waiting and a lost receipt can be recovered
from stored state. Check the row through all three waiting phases, page
reload, bypass, interruption and the transition to Gate 1, with and
without a named reviewer. Check that a reply-only decision
still uses the final draft shown at Gate 1 and that no gate contract changes.

The builder chooses storage layout, internal commands, DM correlation
format and startup limits. Keep rt authoritative for identity and session
recovery. Board owns the consultation display and operator actions.
Verify the local Claude resume path before enabling automatic recovery
for any other provider.
