Pointers here are `@keys`. Resolve them once per run: if you already hold a `skills_resolve` map that covers `skills:board:respond` and whose folder sits in the same plugin version folder as the loaded skill's own directory, use it; otherwise call `skills_resolve {id: "skills:board:respond", dir: "<the loaded skill's own directory>"}` and use the path it returns for each key, in anything you hand a subagent or a tool too. If it fails, stop and say so; never look for the file another way.

# board:respond: triage and Gate 1

This is a stage of the board:respond skill. Its SKILL.md holds the flags, the
status contract and the shared sections the sections here name in quotes
("Off-script step", "Gate 1 and Gate 2 shapes", "Reading answers", "Reply
overrides", "Counts and the badge"); "Gate step" is in `gate-step.md`.

Adjudicate every unresolved human thread (only the `--person`'s threads and
Overview comments when the launch names one), through the domain skill or on
the generic path, write the verdict table and drafts to `--report`, and open Gate 1
and wait for its answer.

```dot
digraph respond_triage_and_gate_1 {
    rankdir=TB;

    "Trigger: a fresh generic run with the style loaded (from Launch and resume)" [shape=ellipse];
    "Trigger: a fresh run with a domain skill (from Launch and resume)" [shape=ellipse];
    "Trigger: revise brought a new round (from Implement the plan)" [shape=ellipse];
    "Trigger: a resumed triage escalation (from Launch and resume)" [shape=ellipse];
    "Which triage call refused (resumed)?" [shape=diamond];
    "Delegate adjudication to the domain skill" [shape=box];
    "Domain adjudication result?" [shape=diamond];
    "Drop verdict rows outside the --person's feedback" [shape=box];
    "Backstop entered on a revise round?" [shape=diamond];
    "mr_view {mrUrl} (respond source branch)" [shape=plaintext];
    "mr_view result (respond)?" [shape=diamond];
    "STOP: MR reads go through mr_view (respond)" [shape=octagon style=filled fillcolor=red fontcolor=white];
    "Fixed the mr_view call once already (respond)?" [shape=diamond];
    "Fix what the mr_view error names (respond)" [shape=box];
    "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [shape=plaintext];
    "mr_threads result (fetch)?" [shape=diamond];
    "STOP: threads are read with mr_threads" [shape=octagon style=filled fillcolor=red fontcolor=white];
    "Fixed the fetch mr_threads call once already?" [shape=diamond];
    "Fix what the fetch mr_threads error names" [shape=box];
    "Adjudicate each unresolved thread" [shape=box];
    "Unresolved human threads = 0?" [shape=diamond];
    "Write the verdict table and drafts to --report" [shape=box];
    "Board consultation needed?" [shape=diamond];
    "consult_with_owner {responseId, revision, rows, parent?}" [shape=plaintext];
    "Consultation next?" [shape=diamond];
    "Waiting for the pushed consultation result" [shape=doublecircle];
    "Trigger: pushed consultation result or resumed wait" [shape=ellipse];
    "consult_with_owner {consultationId}" [shape=plaintext];
    "Reconcile the owner evidence" [shape=box];
    "One follow-up needed and still available?" [shape=diamond];
    "Record the consultation outcome" [shape=box];
    "<status-bin> respond-status <state> drafting --round <n>" [shape=plaintext];
    "Fitted respond-plan open file handed back?" [shape=diamond];
    "@respond/scripts/open-gate.sh <status-bin> <state> respond-plan <open-file>" [shape=plaintext];
    "Build the Gate 1 source" [shape=box];
    "Refit the handed Gate 1 source" [shape=box];
    "gate_open {kind: respond-plan, sourcePath: <dir>/respond-plan.source.json, handBack: true, outPath: <dir>/respond-plan.open.json, runDb?, stage?, scope: respond-plan}" [shape=plaintext];
    "respond-plan gate_open result?" [shape=diamond];
    "Fixed the Gate 1 source once already?" [shape=diamond];
    "Fix the Gate 1 source the gate_open refusal names" [shape=box];
    "Build the Gate 1 questions as prose (plain open)" [shape=box];
    "<status-bin> gate open <state> --kind respond-plan --questions <json> [--context <text>]" [shape=plaintext];
    "respond-plan open exit?" [shape=diamond];
    "Gate 1 context dropped?" [shape=diamond];
    "Write gate-1-context: dropped into --report" [shape=box];
    "Gate 1: take the respond gate step" [shape=box];
    "Gate 1 step outcome?" [shape=diamond];
    "Ask Gate 1 as native forms (degraded)" [shape=box];
    "respond off-script gate: mr_view refused" [shape=box];
    "Off-script outcome (mr_view, respond)?" [shape=diamond];
    "Off-script rounds = 2 (mr_view, respond)?" [shape=diamond];
    "respond off-script gate: mr_threads refused (fetch)" [shape=box];
    "Off-script outcome (fetch mr_threads)?" [shape=diamond];
    "Off-script rounds = 2 (fetch mr_threads)?" [shape=diamond];
    "Triage error: continue at the error write" [shape=doublecircle];
    "No unresolved threads: continue at the done write" [shape=doublecircle];
    "Gate 1 answered: continue at Implement the plan" [shape=doublecircle style=filled fillcolor=lightgreen];
    "Triage gate gone: continue at Respond gate gone" [shape=doublecircle];
    "Held at a triage off-script gate: continue at Held" [shape=doublecircle];

    "Trigger: revise brought a new round (from Implement the plan)" -> "Drop verdict rows outside the --person's feedback";
    "Trigger: a fresh run with a domain skill (from Launch and resume)" -> "Delegate adjudication to the domain skill";
    "Trigger: a fresh generic run with the style loaded (from Launch and resume)" -> "mr_view {mrUrl} (respond source branch)";
    "Trigger: a resumed triage escalation (from Launch and resume)" -> "Which triage call refused (resumed)?";
    "Which triage call refused (resumed)?" -> "Delegate adjudication to the domain skill" [label="a domain skill resolved on this resume: it adjudicates afresh"];
    "Which triage call refused (resumed)?" -> "mr_view {mrUrl} (respond source branch)" [label="mr_view iterate at round 1"];
    "Which triage call refused (resumed)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="mr_view take (the branch from its note), or a hand back or round-2 iterate (no branch)"];
    "Which triage call refused (resumed)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="fetch mr_threads iterate at round 1"];
    "Which triage call refused (resumed)?" -> "Adjudicate each unresolved thread" [label="fetch mr_threads take: the threads from its note"];
    "Delegate adjudication to the domain skill" -> "Domain adjudication result?";
    "Domain adjudication result?" -> "Drop verdict rows outside the --person's feedback" [label="a verdict table handed back"];
    "Drop verdict rows outside the --person's feedback" -> "Backstop entered on a revise round?";
    "Backstop entered on a revise round?" -> "Write the verdict table and drafts to --report" [label="yes: the new round's table"];
    "Backstop entered on a revise round?" -> "Unresolved human threads = 0?" [label="no: the domain skill's first table"];
    "Domain adjudication result?" -> "Triage error: continue at the error write" [label="failed"];
    "mr_view {mrUrl} (respond source branch)" -> "mr_view result (respond)?";
    "mr_view result (respond)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="ok: keep sourceBranch"];
    "mr_view result (respond)?" -> "Fixed the mr_view call once already (respond)?" [label="tool error"];
    "mr_view result (respond)?" -> "STOP: MR reads go through mr_view (respond)" [label="tempted to read the MR with the forge CLI"];
    "STOP: MR reads go through mr_view (respond)" -> "Fixed the mr_view call once already (respond)?";
    "Fixed the mr_view call once already (respond)?" -> "Fix what the mr_view error names (respond)" [label="no"];
    "Fixed the mr_view call once already (respond)?" -> "respond off-script gate: mr_view refused" [label="yes"];
    "Fix what the mr_view error names (respond)" -> "mr_view {mrUrl} (respond source branch)";
    "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" -> "mr_threads result (fetch)?";
    "mr_threads result (fetch)?" -> "Adjudicate each unresolved thread" [label="ok"];
    "mr_threads result (fetch)?" -> "Fixed the fetch mr_threads call once already?" [label="tool error"];
    "mr_threads result (fetch)?" -> "STOP: threads are read with mr_threads" [label="tempted to read them with the forge CLI"];
    "STOP: threads are read with mr_threads" -> "Fixed the fetch mr_threads call once already?";
    "Fixed the fetch mr_threads call once already?" -> "Fix what the fetch mr_threads error names" [label="no"];
    "Fixed the fetch mr_threads call once already?" -> "respond off-script gate: mr_threads refused (fetch)" [label="yes"];
    "Fix what the fetch mr_threads error names" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)";
    "Adjudicate each unresolved thread" -> "Unresolved human threads = 0?";
    "Adjudicate each unresolved thread" -> "Fixed the fetch mr_threads call once already?" [label="the marker read errored"];
    "Unresolved human threads = 0?" -> "No unresolved threads: continue at the done write" [label="yes: no unresolved threads, 0 and 0"];
    "Unresolved human threads = 0?" -> "Write the verdict table and drafts to --report" [label="no"];
    "Write the verdict table and drafts to --report" -> "Board consultation needed?";
    "Board consultation needed?" -> "<status-bin> respond-status <state> drafting --round <n>" [label="no response ID"];
    "Board consultation needed?" -> "Record the consultation outcome" [label="domain returned a final result for this revision"];
    "Board consultation needed?" -> "consult_with_owner {responseId, revision, rows, parent?}" [label="generic or earlier hand-back"];
    "consult_with_owner {responseId, revision, rows, parent?}" -> "Consultation next?";
    "Consultation next?" -> "Waiting for the pushed consultation result" [label="wait, including ack"];
    "Trigger: pushed consultation result or resumed wait" -> "consult_with_owner {consultationId}";
    "consult_with_owner {consultationId}" -> "Consultation next?";
    "Consultation next?" -> "Record the consultation outcome" [label="continue"];
    "Consultation next?" -> "Reconcile the owner evidence" [label="reconcile"];
    "Consultation next?" -> "Delegate adjudication to the domain skill" [label="reassess with domain at same round"];
    "Consultation next?" -> "mr_view {mrUrl} (respond source branch)" [label="reassess generic at same round"];
    "Consultation next?" -> "Triage error: continue at the error write" [label="failed read"];
    "Reconcile the owner evidence" -> "One follow-up needed and still available?";
    "One follow-up needed and still available?" -> "consult_with_owner {responseId, revision, rows, parent?}" [label="yes, disputed subset with parent"];
    "One follow-up needed and still available?" -> "Record the consultation outcome" [label="no"];
    "Record the consultation outcome" -> "<status-bin> respond-status <state> drafting --round <n>";
    "<status-bin> respond-status <state> drafting --round <n>" -> "Fitted respond-plan open file handed back?";
    "Fitted respond-plan open file handed back?" -> "@respond/scripts/open-gate.sh <status-bin> <state> respond-plan <open-file>" [label="yes, unchanged after consultation and filtering, its reviewer the --person or no --person"];
    "Fitted respond-plan open file handed back?" -> "Refit the handed Gate 1 source" [label="yes, but consultation changed a row, a row dropped or its reviewer is someone else"];
    "Fitted respond-plan open file handed back?" -> "Build the Gate 1 source" [label="no"];
    "Build the Gate 1 source" -> "gate_open {kind: respond-plan, sourcePath: <dir>/respond-plan.source.json, handBack: true, outPath: <dir>/respond-plan.open.json, runDb?, stage?, scope: respond-plan}";
    "Refit the handed Gate 1 source" -> "gate_open {kind: respond-plan, sourcePath: <dir>/respond-plan.source.json, handBack: true, outPath: <dir>/respond-plan.open.json, runDb?, stage?, scope: respond-plan}";
    "gate_open {kind: respond-plan, sourcePath: <dir>/respond-plan.source.json, handBack: true, outPath: <dir>/respond-plan.open.json, runDb?, stage?, scope: respond-plan}" -> "respond-plan gate_open result?";
    "respond-plan gate_open result?" -> "@respond/scripts/open-gate.sh <status-bin> <state> respond-plan <open-file>" [label="handed back: open outPath"];
    "respond-plan gate_open result?" -> "Fixed the Gate 1 source once already?" [label="refused"];
    "Fixed the Gate 1 source once already?" -> "Fix the Gate 1 source the gate_open refusal names" [label="no"];
    "Fixed the Gate 1 source once already?" -> "Build the Gate 1 questions as prose (plain open)" [label="yes"];
    "Fix the Gate 1 source the gate_open refusal names" -> "gate_open {kind: respond-plan, sourcePath: <dir>/respond-plan.source.json, handBack: true, outPath: <dir>/respond-plan.open.json, runDb?, stage?, scope: respond-plan}";
    "Build the Gate 1 questions as prose (plain open)" -> "<status-bin> gate open <state> --kind respond-plan --questions <json> [--context <text>]";
    "@respond/scripts/open-gate.sh <status-bin> <state> respond-plan <open-file>" -> "respond-plan open exit?";
    "<status-bin> gate open <state> --kind respond-plan --questions <json> [--context <text>]" -> "respond-plan open exit?";
    "respond-plan open exit?" -> "Gate 1 context dropped?" [label="0"];
    "respond-plan open exit?" -> "Triage gate gone: continue at Respond gate gone" [label="Superseded response"];
    "respond-plan open exit?" -> "Delegate adjudication to the domain skill" [label="Consultation changed: refresh scope with domain at same round"];
    "respond-plan open exit?" -> "mr_view {mrUrl} (respond source branch)" [label="Consultation changed: refresh scope for generic at same round"];
    "respond-plan open exit?" -> "Triage error: continue at the error write" [label="triage_read_failed or other refusal"];
    "respond-plan open exit?" -> "Ask Gate 1 as native forms (degraded)" [label="daemon unavailable"];
    "Gate 1 context dropped?" -> "Write gate-1-context: dropped into --report" [label="yes: the open file's pane reads contextDropped true"];
    "Gate 1 context dropped?" -> "Gate 1: take the respond gate step" [label="no"];
    "Write gate-1-context: dropped into --report" -> "Gate 1: take the respond gate step";
    "Gate 1: take the respond gate step" -> "Gate 1 step outcome?";
    "Gate 1 step outcome?" -> "Gate 1 answered: continue at Implement the plan" [label="answered"];
    "Gate 1 step outcome?" -> "Triage gate gone: continue at Respond gate gone" [label="gate gone"];
    "Gate 1 step outcome?" -> "Ask Gate 1 as native forms (degraded)" [label="the wait keeps failing"];
    "Ask Gate 1 as native forms (degraded)" -> "Gate 1 answered: continue at Implement the plan";
    "respond off-script gate: mr_view refused" -> "Off-script outcome (mr_view, respond)?";
    "Off-script outcome (mr_view, respond)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="take: the human names the source branch"];
    "Off-script outcome (mr_view, respond)?" -> "Off-script rounds = 2 (mr_view, respond)?" [label="iterate: the cause is fixed"];
    "Off-script outcome (mr_view, respond)?" -> "Held at a triage off-script gate: continue at Held" [label="hold"];
    "Off-script outcome (mr_view, respond)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="hand back: source branch unknown, fixed threads held"];
    "Off-script outcome (mr_view, respond)?" -> "Triage gate gone: continue at Respond gate gone" [label="gate gone"];
    "Off-script outcome (mr_view, respond)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="gate unavailable: source branch unknown, fixed threads held"];
    "Off-script rounds = 2 (mr_view, respond)?" -> "mr_view {mrUrl} (respond source branch)" [label="no: read again"];
    "Off-script rounds = 2 (mr_view, respond)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="yes: source branch unknown, fixed threads held"];
    "respond off-script gate: mr_threads refused (fetch)" -> "Off-script outcome (fetch mr_threads)?";
    "Off-script outcome (fetch mr_threads)?" -> "Adjudicate each unresolved thread" [label="take: the human supplies the threads"];
    "Off-script outcome (fetch mr_threads)?" -> "Off-script rounds = 2 (fetch mr_threads)?" [label="iterate: the cause is fixed"];
    "Off-script outcome (fetch mr_threads)?" -> "Held at a triage off-script gate: continue at Held" [label="hold"];
    "Off-script outcome (fetch mr_threads)?" -> "Triage error: continue at the error write" [label="hand back"];
    "Off-script outcome (fetch mr_threads)?" -> "Triage gate gone: continue at Respond gate gone" [label="gate gone"];
    "Off-script outcome (fetch mr_threads)?" -> "Triage error: continue at the error write" [label="gate unavailable"];
    "Off-script rounds = 2 (fetch mr_threads)?" -> "mr_threads {mrUrl, refresh: true, filter: unresolved-human} (fetch)" [label="no: read again"];
    "Off-script rounds = 2 (fetch mr_threads)?" -> "Triage error: continue at the error write" [label="yes: the refusals are the reason"];
}
```

### Board consultation needed?

Before **each new adjudication**, generic or domain, run
`<status-bin> respond-status <state> scope <response-id> <round>` when
`--response-id` was supplied. Keep its revision and exact scoped thread
IDs and note contents. No threads follows the existing zero-thread path.
Use the scope to filter before dispatch. A failed read takes the triage
error path. A refresh stays at this round. Revise increments the round.

After independent adjudication, reuse a domain result only for this
response and revision. For generic or older prepared hand-backs call
`consult_with_owner` once with responseId, revision and rows. Each row
has threadId, comment (quoted), verdict, action (fix, reply or skip),
reason (include fix direction) and draft (exact text for replies). Keep
the ID with the report. Follow next. On wait end the turn until push.
An ack alone keeps waiting. Recover with the pushed consultationId,
including a replacement owner's new ID. Use the saved ID to ignore a
duplicate wake already reconciled for this revision. Never repeat a gate
or forge write on redelivery. Never poll, launch or DM an owner.
A triage_read_failed wake takes the triage error exit.

### Reconcile the owner evidence

Have a fresh adjudicator verify exceptions against the code and any stack
dependencies. Keep both positions in the verdict note for unresolved
differences. One focused follow-up may pass parent set to the original
consultationId with disputed rows only. Update the table and exact reply
drafts in `--report`. Keep private chat out of public replies.

### Record the consultation outcome

Before opening Gate 1 run `<status-bin> respond-status <state> consulted <response-id> <consultationId> <changed-count> <disagreement-count>`
for the final result, including continue with zero counts. If refused,
recover the current result before proceeding. A changed hand-back must
be refitted. When the domain has a run, use its original runDb, stage
and scope respond-plan on the handBack gate_open with outPath. Recover
the run from the receive-review-run line if necessary. This replaces
extra.gate-source.respond-plan so gate_record reads the displayed drafts.
Never consult when recording a decision or preparing Gate 2.

### Delegate adjudication to the domain skill

If a rule in the domain skill asks for a move this graph marks STOP, take the off-script edge instead.

Here that means the STOP's redirect: the move passes the same fix-once counter and goes through the tool the STOP names. On the domain path, a move the domain skill cannot make that way is its reported failure, which takes the `error` exit.

Pass the response ID, scope revision and threads, status command and
round when present. Ask for the final consultation ID and counts alongside
the fitted file, runDb and stage. Also pass these five things:

- the MR url;
- the `--report <path>`;
- the round: `1` on the first delegation, one more for each `revise`
  re-adjudication, unless this launch carries `--round <n>` (a fresh run
  the board started for an MR with a prior recorded round, such as a
  further round of review), in which case `<n>` is this run's round;
- that this wrapper owns both gates, so it opens neither: it hands back
  instead, including the path of each fitted open file it builds;
- the person, when the launch carries `--person <username>`: answer only
  that person's feedback, the unresolved resolvable threads whose first
  note is theirs plus their open Overview comments, and nothing else on
  the MR. Without `--person`, say nothing here: every unresolved human
  thread is in scope.

Pass the operator note along as context when the launch carries one.

The domain skill owns the real work: resolving the MR and ticket, fetching
the unresolved human threads, adjudicating each one, drafting replies and
proposed fixes, and writing `--report` with the thread ids verbatim as row
keys. It hands back the adjudication: a verdict table (one row per thread,
with its recommended reply, fix or skip), whether it proposes code
changes, and the absolute path of a fitted Gate 1 open file when it built
one. It never presents a gate or decides what gets implemented or posted.
A verdict table with no rows is zero unresolved threads. A failure it
reports is `error` with its message.

### Drop verdict rows outside the --person's feedback

The backstop for a domain skill bound before the person reached it: it may
hand back rows for everyone. It runs on the domain skill's first table
and on every new round's table after a `revise`, on either path (a generic
round's table already holds only the person's rows, so nothing drops). Without `--person`, keep every row and move
on. With `--person <username>`, keep a row only when its thread's first
note is that person's (a resolvable thread they started, or their Overview
comment), as the domain skill's row or its `--report` entry names it. A
row that names no author is dropped too: only a row shown to be the
person's goes on. Drop every other row from the verdict table, from `--report` and from any
fitted Gate 1 open file it handed back (a file that held a dropped row is
no longer the gate: `Refit the handed Gate 1 source` rebuilds it from the
kept rows). Say in the pane which rows were dropped, one line each with the
thread id, its `<file>:<line>` (or `Overview comment`) and its author, for
example `dropped d-102 src/cache.ts:88 (darryl): outside --person john`.
Nothing outside the person's feedback reaches Gate 1, so nothing outside
it can post.

### Fix what the mr_view error names (respond)

`mr_view` refused its input. Correct what the error names (`mrUrl` the
MR's https URL, `.../-/merge_requests/<iid>` on GitLab or
`https://github.com/<owner>/<repo>/pull/<n>` on GitHub, whose project is
registered with rt; `maxAgeMs` a number when you pass it) and read
again, once. An error that names no input (the forge's own refusal, such
as a 404 or 403, or the repo is not registered with rt) is quoted as
written and has nothing to correct: read again unchanged, once, and the
off-script gate follows. An error is never a reason to read the MR with
the forge CLI.

### Fix what the fetch mr_threads error names

`mr_threads` refused its input on the fetch. Correct what the error
names (`mrUrl` the MR's https URL, `.../-/merge_requests/<iid>` on
GitLab or `https://github.com/<owner>/<repo>/pull/<n>` on GitHub, whose
project is registered with rt; `refresh` a boolean; `filter` the string
`unresolved-human`) and read again, once. An error that names no input
(the daemon down, a forge fetch failure) has nothing to correct: read
again unchanged, once, and the off-script gate follows. An error is
never a reason to read the threads with the forge CLI or the API.

### Adjudicate each unresolved thread

The generic path, in the loaded voice. The MR record `mr_view` returned
gives the title and description for context. The `mr_threads` result
holds only the unresolved threads a human opened: the `unresolved-human`
filter already dropped resolved threads, system notes, bot threads and
mattstack's own re-review latch threads, and `dropped` counts each kind.

On GitHub, before judging, drop two kinds of PR-level row
(`gh-issue-comment-<n>` or `gh-review-<n>`) from the read: a row whose
note is by the account this run posts as is out of scope, never
adjudicated or replied to; and a row that a later PR-level comment by
this account answers is already answered: that comment's marker line
(per the PR-level reply shape) names the row's id. Look for that comment
in one more read, `mr_threads {mrUrl, refresh: true}` with no filter: the
filter drops a comment whose author reads as a bot, so a reply posted by
a bot-named account is missing from the filtered read. Only the filtered
rows are ever adjudicated. A marker read that errors is a fetch error:
it takes the fetch read's fix-once path and its off-script gate, quoting
the error, and nothing is adjudicated until both reads succeed or that
gate's take supplies the threads. Rows dropped this way count
as no thread for `Unresolved human threads = 0?`.

With `--person <username>`, keep only that person's feedback:

- the unresolved resolvable threads whose first note is theirs;
- their Overview comments (`resolvable: false` in `mr_threads`) that are
  still open: the MR author has not replied on that comment's discussion
  and has not left an Overview comment of their own after it.

On GitHub any `gh-issue-comment-<n>` or `gh-review-<n>` row is an Overview
comment (a `gh-issue-comment` row carries `resolvable: null`), but it is
not tested by the author-reply rule above: it is still open when no
PR-level comment by this account carries its marker line (per the PR-level
reply shape), decided per comment, so an author reply to one comment never
drops another.

Every other thread and comment on the MR is out of scope, however much it
seems to need an answer. An Overview comment's row is keyed by its
discussion `id` like any thread, its location reads `Overview comment` in
place of `<file>:<line>`, and its reply goes through `mr_reply_thread` on
that discussion id: as a live note rather than a draft review, when it
posts, on that comment's own discussion (GitLab's "Reply to comment",
then "Add comment now"). It cannot be resolved, so its Gate 2 question
offers `post:` alone.

On GitHub an Overview comment is a `gh-issue-comment-<n>` or
`gh-review-<n>` row, and `mr_reply_thread` refuses those ids. Its reply
posts as a new PR comment with `mr_comment {mrUrl, body, resolvable:
false}`: the body is `> <the comment's first line>`, a blank line,
`@<author>`, the reply, a blank line, then the marker line
`<!-- mattstack-reply-to: <the row's id> -->` (for example
`<!-- mattstack-reply-to: gh-issue-comment-12 -->`), last. It cannot be resolved either, so its Gate 2
question offers `post:` alone.

Judge each thread on its merits and pick one verdict:

- **fix:** the reviewer is right and the code should change. Draft the fix
  direction for the card and the reply that will post once it lands.
- **reply:** answer, explain or push back with no code change. Draft the
  exact reply.
- **skip:** nothing to say and nothing to change.

Honor the operator note (for example "push back on the naming comment",
"only handle thread 2"). Zero unresolved threads is not an error:
`Unresolved human threads = 0?` writes `done "no unresolved threads"
--posted 0 --threads 0` and neither gate opens. With `--person`, the
message names the person instead: `done "no open feedback from <person>"
--posted 0 --threads 0`, on either path.

### Write the verdict table and drafts to --report

Before Gate 1 opens, `--report <path>` holds, as Markdown:

- on the generic path, a `source-branch: <branch>` line when this run
  knows the branch (see below);
- the verdict table: one row per unresolved thread in verdict order, keyed
  by its thread id VERBATIM (the same `<threadId>` the gate's
  `reply:<threadId>`, `fix:<threadId>` and `skip:<threadId>` values carry),
  with its `<file>:<line>`, the recommendation, and the drafted reply or
  fix direction.

A resumed pane has no other way to recover them once this pane's session
ends, and it joins the gate's answers to the rows by that key. Whoever
produces the adjudication writes the file: on the domain path the domain
skill wrote it, so confirm it holds the table and drafts keyed by thread
id and write only what is missing. On a new round after `revise`, replace
the table and drafts and drop any earlier `gate-1-context: dropped` line;
the new Gate 1 records its own. On every new table, a fresh run's
included, drop any earlier `gate-1-answer:` or `gate-2-answer:` line:
they answer an earlier table's gates.

On the generic path the `source-branch:` line always describes this
run, since the file outlives it. This run knows the branch when its
`mr_view` gave `sourceBranch`, an `mr_view` take named it, or a resumed
`mr_threads` origin read it from the line the pre-step below wrote:
write that branch, replacing any earlier line. Otherwise (a hand back,
gate unavailable, a spent round budget, a resumed round-2 iterate)
delete any earlier `source-branch:` line, so the push check finds no
branch and holds every fixed thread.

### Build the Gate 1 source

No fitted open file came back, so build Gate 1 yourself: write
`<dir>/respond-plan.source.json` as "Gate context" in SKILL.md draws it,
a plan@1 gate context and one single-select question per unresolved
thread, in verdict-table order, each with its thread@1 context, plus one
`code-changes` question, exactly as "Gate 1 and Gate 2 shapes" draws
them. Every context goes in whole ("Byte budget" in SKILL.md). The open
that follows prints one JSON line (see "Gate step" in `gate-step.md`);
keep `gateId` and `presentation`.

### Refit the handed Gate 1 source

The domain skill's fitted file is no longer the gate: consultation changed a
verdict, action, reasoning or draft, triage dropped a row, or `--person` is set and its source's gate `reviewer` is
someone else (the board names whoever `reviewer` says). Write
`<dir>/respond-plan.source.json` from its source as "Gate context" in
SKILL.md describes a refit: the kept questions renumbered, the thread
and adjudication counts recomputed after reconciliation, `round` this
run's round and `reviewer` the `--person` if supplied. Omit runDb and
stage when no domain run exists.

### Fix the Gate 1 source the gate_open refusal names

Fix exactly the question and field each refusal line names in
`<dir>/respond-plan.source.json`, never by shortening a reply, then fit
again, once.

### Build the Gate 1 questions as prose (plain open)

`gate_open` refused the source twice. Build the same questions with each
thread's reviewer quote and draft as its prose `context`, and `--context`
the shared frame (the MR and the round, one or two lines). The board then
shows its generic respond face; the gate works the same.

### Write gate-1-context: dropped into --report

The open came from a file whose `pane` reads `contextDropped: true`, so
the pane form left question contexts out. Write one
line, `gate-1-context: dropped`, into `--report` right after the open and
before waiting on any answer. A resumed pane has no other way to know
those pane cards never showed their drafts, and the line turns every `reply:`
answer with no `text` into a reply override.

### Gate 1: take the respond gate step

Read `gate-step.md` and take "Gate step" with Gate 1's `gateId` and `presentation`. Its outcome
comes back here: answered (the answers and `by`, from the pane form's
`gate answer`, its CAS-loss line, or the wait), gate gone (end cleanly with
no status write), or the wait keeps failing (the degraded native forms).
Nothing is implemented and no reply posts before the answer.

### Ask Gate 1 as native forms (degraded)

Only a daemon outage at open or three failed waits take this path.
On `Superseded response`, say why and take Gone without writing.
On `Consultation changed`, discard the old result, refresh scope and repeat
adjudication and owner consultation at the same round before opening Gate 1.
A failed scope read takes the triage error exit. Never degrade a refusal.

For an outage, present Gate 1 as native forms
alone, chunked exactly as the form branch in `gate-step.md` does: the thread questions in
order, up to four per call, then `code-changes` in one more call only when
some thread's answer is a `fix:` value, otherwise fill `code-changes:
"skip"` without asking. Proceed on the combined answers with `by: pane`.
When the daemon is down the PreToolUse hook allows the native form.

### respond off-script gate: mr_view refused

In the gate labels, options, waits and errors this section spells out, `<MR>` is `MR` on GitLab and `PR` on GitHub, and `<ref>` is `!<iid>` on GitLab and `#<iid>` on GitHub.
Take "Off-script step" with this question. Label: `mr_view refused twice
on !<iid>: <second error>`. Context: both `mr_view` errors, quoted, and
that the push check needs the MR's source branch.

| Value                                                                                            | Label                | Description                                                          |
| ------------------------------------------------------------------------------------------------ | -------------------- | -------------------------------------------------------------------- |
| `take: you tell me the <MR>'s source branch (mr_view refused, round <k>)`                        | Tell me the branch   | You name the <MR>'s source branch and I use it for the push check.   |
| `iterate: you fixed the cause, read the <MR> again (mr_view refused, round <k>)`                 | Fixed it, read again | You fixed what refused the read and I read the <MR> again.           |
| `hold: keep this pane open with nothing moved (mr_view refused, round <k>)`                      | Hold this pane       | I stop before reading the threads and the pane stays open.           |
| `hand back: carry on without the source branch, fixed replies held (mr_view refused, round <k>)` | Carry on without it  | I carry on without the branch and hold any fixed thread at the push. |

A take keeps the branch the human names as the source branch. Iterate
passes `Off-script rounds = 2 (mr_view, respond)?` before reading again.
Hand back, gate unavailable and a spent round budget carry on to
`mr_threads` with the source branch unknown: any earlier
`source-branch:` line is deleted from the report, and the push check
later holds every fixed thread rather than pushing it.

### respond off-script gate: mr_threads refused (fetch)

Take "Off-script step" with this question. Label: `mr_threads refused
twice on !<iid>: <second error>`. Context: both `mr_threads` errors,
quoted. Before the step, make the report's `source-branch:` line
describe this run, as "Write the verdict table and drafts to --report"
does: write `source-branch: <branch>` when this run's `mr_view` gave the
branch or an `mr_view` take named it, replacing any earlier line, and
otherwise delete any earlier line. A pane resumed on this gate has no
other way to learn the branch.

| Value                                                                                              | Label                | Description                                                                    |
| -------------------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------ |
| `take: you paste the unresolved threads with their discussion ids (mr_threads refused, round <k>)` | Paste the threads    | You paste each unresolved thread with its discussion id and I adjudicate them. |
| `iterate: you fixed the cause, read the threads again (mr_threads refused, round <k>)`             | Fixed it, read again | You fixed what refused the read and I read the threads again.                  |
| `hold: keep this pane open with nothing moved (mr_threads refused, round <k>)`                     | Hold this pane       | I stop before adjudicating and the pane stays open.                            |
| `hand back: write an error naming the refusal (mr_threads refused, round <k>)`                     | Hand it back         | I write an error naming the refusal and you take over.                         |

A take adjudicates the threads the human pasted, keyed by the discussion
ids they give. Iterate passes `Off-script rounds = 2 (fetch mr_threads)?`
before reading again. Hand back, gate unavailable and a spent round budget
write `error` naming the refusal.

A pane resumed on either triage gate enters at `Trigger: a resumed triage
escalation (from Launch and resume)`, and `Which triage call refused
(resumed)?` reads the value's origin: a take never repeats the call the
human answered for (the branch or the threads come from its note), a
round-1 iterate reads again, and at `mr_view` a hand back or round-2
iterate carries on without the branch, as the live spent budget does.
The source branch of a `mr_threads` origin comes from the report's
`source-branch:` line.
Every triage origin is on the generic path; when this resume resolves a
domain skill after all, it adjudicates afresh.
