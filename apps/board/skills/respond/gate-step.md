Pointers here are `@keys`. Resolve them once per run: if you already hold a `skills_resolve` map that covers `skills:board:respond` and whose folder sits in the same plugin version folder as the loaded skill's own directory, use it; otherwise call `skills_resolve {id: "skills:board:respond", dir: "<the loaded skill's own directory>"}` and use the path it returns for each key, in anything you hand a subagent or a tool too. If it fails, stop and say so; never look for the file another way.

# board:respond: Gate step

This is the shared gate step of the board:respond skill: the Gate 1 box in
`triage.md`, the Gate 2 box in `post.md` and the off-script step in SKILL.md
send you here. Its SKILL.md holds "Gate 1 and Gate 2 shapes", "Reading
answers" and "Off-script step".

For a launch with `--response-id <id>`, pass that flag on every
`gate open`, `gate wait` and `gate answer`, including each loop iteration.
Pass it after the file to `open-gate.sh`. On a superseded response take
the Gone exit immediately and say why. A `Consultation changed` refusal
returns to triage for a fresh scope, assessment and consultation at the same
round. Neither refusal means the daemon is unavailable.

Gate 1 (`respond-plan`), Gate 2 (`respond-post`) and every off-script gate
(`respond-escalation`) take this step after their open. Any open, `gate
open` or `open-gate.sh`, prints one
JSON line, `{"gateId": "...", "presentation": "form"}` or `"wait"`. Keep
both: `Presentation (respond gate)?` reads `presentation`,
and `End the turn: holding at gate <gateId> (respond)` names `gateId`. The
step writes no status. The gate box that entered reads the outcome:

- **Answered:** the answers and `by` go back to the box.
- **Gone** (`Superseded response`, `Superseded response gate`, closed, not found, or `no gate open`): end cleanly, say so in
  the pane, write neither `done` nor `error`: whatever superseded the gate
  already owns this MR's board state.
- **Wait keeps failing:** Gate 1's and Gate 2's boxes present their
  degraded native forms; an escalation's box takes `gate unavailable`.

```dot
digraph respond_gate_step {
    rankdir=TB;

    "Trigger: a respond gate opened (Gate 1, Gate 2 or an escalation)" [shape=ellipse];
    "Presentation (respond gate)?" [shape=diamond];
    "STOP: fixes land and replies post only on a gate answer" [shape=octagon style=filled fillcolor=red fontcolor=white];
    "Ask the respond gate as pane forms, four questions per call" [shape=box];
    "<status-bin> gate answer <state> --answers <json> --by pane (respond form)" [shape=plaintext];
    "gate answer printed a JSON line (respond form)?" [shape=diamond];
    "Trigger: a doorbell arrives while a respond form is open" [shape=ellipse];
    "<status-bin> gate wait <state> --max-ms 1000 (respond doorbell)" [shape=plaintext];
    "One background Bash task looping <status-bin> gate wait <state> --max-ms 90000 (respond)" [shape=plaintext];
    "End the turn: holding at gate <gateId> (respond)" [shape=box];
    "Trigger: the respond wait loop finished" [shape=ellipse];
    "Respond wait result?" [shape=diamond];
    "Respond wait failures = 3?" [shape=diamond];
    "Trigger: a human answers a respond gate in the pane" [shape=ellipse];
    "<status-bin> gate answer <state> --answers <json> --by pane (respond escape hatch)" [shape=plaintext];
    "gate answer printed a JSON line (respond escape hatch)?" [shape=diamond];
    "Respond gate gone: back to its gate box" [shape=doublecircle];
    "Respond wait keeps failing: back to its gate box" [shape=doublecircle];
    "Respond gate answered: back to its gate box" [shape=doublecircle style=filled fillcolor=lightgreen];

    "Trigger: a respond gate opened (Gate 1, Gate 2 or an escalation)" -> "Presentation (respond gate)?";
    "Presentation (respond gate)?" -> "Ask the respond gate as pane forms, four questions per call" [label="form"];
    "Presentation (respond gate)?" -> "One background Bash task looping <status-bin> gate wait <state> --max-ms 90000 (respond)" [label="wait"];
    "Presentation (respond gate)?" -> "STOP: fixes land and replies post only on a gate answer" [label="tempted to act before the human answers"];
    "STOP: fixes land and replies post only on a gate answer" -> "One background Bash task looping <status-bin> gate wait <state> --max-ms 90000 (respond)";
    "Ask the respond gate as pane forms, four questions per call" -> "<status-bin> gate answer <state> --answers <json> --by pane (respond form)";
    "<status-bin> gate answer <state> --answers <json> --by pane (respond form)" -> "gate answer printed a JSON line (respond form)?" [label="success"];
    "<status-bin> gate answer <state> --answers <json> --by pane (respond form)" -> "Respond gate gone: back to its gate box" [label="Superseded response or Superseded response gate"];
    "gate answer printed a JSON line (respond form)?" -> "Respond gate answered: back to its gate box" [label="no: this answer stands"];
    "gate answer printed a JSON line (respond form)?" -> "Respond gate answered: back to its gate box" [label="yes: another surface won, proceed on its answer"];
    "Trigger: a doorbell arrives while a respond form is open" -> "<status-bin> gate wait <state> --max-ms 1000 (respond doorbell)";
    "<status-bin> gate wait <state> --max-ms 1000 (respond doorbell)" -> "Respond gate answered: back to its gate box" [label="success"];
    "<status-bin> gate wait <state> --max-ms 1000 (respond doorbell)" -> "Respond gate gone: back to its gate box" [label="Superseded response or Superseded response gate"];
    "One background Bash task looping <status-bin> gate wait <state> --max-ms 90000 (respond)" -> "End the turn: holding at gate <gateId> (respond)";
    "End the turn: holding at gate <gateId> (respond)" -> "Trigger: the respond wait loop finished" [style=dashed];
    "Trigger: the respond wait loop finished" -> "Respond wait result?";
    "Respond wait result?" -> "Respond gate answered: back to its gate box" [label="answered"];
    "Respond wait result?" -> "Respond gate gone: back to its gate box" [label="closed, not found, no gate open, Superseded response or Superseded response gate"];
    "Respond wait result?" -> "Respond wait failures = 3?" [label="any other failure"];
    "Respond wait failures = 3?" -> "One background Bash task looping <status-bin> gate wait <state> --max-ms 90000 (respond)" [label="no: wait again"];
    "Respond wait failures = 3?" -> "Respond wait keeps failing: back to its gate box" [label="yes"];
    "Trigger: a human answers a respond gate in the pane" -> "<status-bin> gate answer <state> --answers <json> --by pane (respond escape hatch)";
    "<status-bin> gate answer <state> --answers <json> --by pane (respond escape hatch)" -> "gate answer printed a JSON line (respond escape hatch)?" [label="success"];
    "<status-bin> gate answer <state> --answers <json> --by pane (respond escape hatch)" -> "Respond gate gone: back to its gate box" [label="Superseded response or Superseded response gate"];
    "gate answer printed a JSON line (respond escape hatch)?" -> "Respond gate answered: back to its gate box" [label="no: this answer stands"];
    "gate answer printed a JSON line (respond escape hatch)?" -> "Respond gate answered: back to its gate box" [label="yes: another surface won, tell the human which answer won"];
}
```

### Ask the respond gate as pane forms, four questions per call

For the rendering and conflict mechanics, see the gate protocol in
SKILL.md ("Gate step (gate-step.md)"), which also names the `<status-bin>
gate answer` call that records the pane's answer.
Three things stay local: your framing and reasoning go in the pane prose
or option descriptions, never into rewritten question or option text; no
option ever folds another question's answer in; and each gate's own
chunking below.

- **Gate 1.** Each thread's form question: header `Thread <n>`; question
  text its label, a newline, its prose context, then `Reply, fix, or
skip?`; options with the gate's labels and descriptions. The form tool
  takes at most four questions per call, so ask the thread questions in
  order, up to four per call, until every thread is asked. Then, if any
  thread's answer is a `fix:` value, ask `code-changes` in one more call;
  otherwise fill `code-changes: "skip"` without asking (the same hide rule
  the board and console cards apply).
- **Escalation.** A `respond-escalation` gate carries its one `action`
  question: render its label and the four options verbatim, in one call,
  and submit the chosen value verbatim, nuance in the `{value, note}`
  form.
- **Gate 2.** Each thread's form question: header `Thread <n>`; question
  text its label, a newline, its prose context, then `Post, resolve, both,
or neither?`; a multi-select with the gate's labels and descriptions,
  four questions per call. A thread with neither picked is its question
  answered as an explicit empty array, which the daemon records.
- **One answer.** Submit exactly one `<status-bin> gate answer <state>
--answers <json> --by pane` after the LAST call, carrying every thread
  question's answer (plus `code-changes` for Gate 1); never one per chunk.
  Each value is the chosen option's value verbatim.
- **Never `text`.** Whatever the human types in the form's free-text
  field, a full replacement reply included, rides as `note`: at Gate 1 that
  makes a `reply:` pick a reply override; at Gate 2 the report's finalized
  reply posts.
- **Fitted files.** A gate opened from a fitted file never shows its JSON
  in the form. A file this wrapper fitted with `gate_open` takes its prose
  from that hand-back: print `formContext` as one pane line before the
  first form call, and take each thread's prose context from its
  `formChunks` entry's `text` (the lines after its label). A file the
  domain skill fitted takes it from the file's own `pane` key, never from
  its stored `.questions[].context`: each thread's prose context from its
  `.pane.questions[]` entry (none when the entry has no `context`), and
  `.pane.context`, when present, as one pane line before the first form
  call. The `pane` is already fitted to the pane budget: render it as it
  stands. A Gate 2 prose
  line reads `<file> FIX · <sha>: <text>` or `<file> REPLY: <text>`. Never
  ask a `next` question an older file still carries.
- **Another surface won.** A JSON line printed by `gate answer`, or a
  doorbell while a form still sits open, means another surface answered
  first: proceed on the winning answer, never the one you meant to submit.
  The doorbell is verify-only: read the recorded answer with `<status-bin>
gate wait <state> --max-ms 1000`.
- **The hook.** A PreToolUse hook may deny native AskUserQuestion when no
  gate is open; that denial is the gate protocol speaking: the gate opens
  first, through its gate node. When the daemon is down the hook allows the
  native form, which is the degraded path.

### End the turn: holding at gate <gateId> (respond)

Read `@gate-cli-recipes/SKILL.md` with the Read
tool and follow its "Wait recipe": one background shell task loops
`<status-bin> gate wait <state> --max-ms 90000` while it prints
`{"status":"pending"}`; never launch a second while one runs. End the turn
in one line, `holding at gate <gateId>`, naming this gate (Gate 1's,
Gate 2's or an escalation's). The loop's completion re-invokes the pane
with the answer.

If the human ends the pane, or the board parks it, before the gate is
answered, nothing more moves and no terminal status is written. The board
parks a pane that holds past its grace window, and a later answer to the
same gate resumes it in a fresh invocation with `--resumed-gate`
("Resumed entry" in `launch.md`), for all three kinds.

A human who interrupts the wait and answers in the pane is the escape
hatch: record it with `<status-bin> gate answer <state> --answers <json>
--by pane` so a parked resume stays in sync. Per that file's "CAS loss and
reading answers back": silence and exit 0 means this answer stands; one
printed JSON line (`{answers, by, answeredAt}`) means another surface
answered first, so proceed on the printed answer and tell the human which
answer won.

Per "Closed or missing gate" and "A failing wait is not degradation": a
`gate <id> closed (<reason>)`, not-found or `no gate open for <url>`
result is terminal, so end cleanly without re-running it; any other
failing wait re-runs, and only the third failure falls through, saying
why: to the degraded native forms for Gate 1 and Gate 2, to `gate
unavailable` for an escalation.
