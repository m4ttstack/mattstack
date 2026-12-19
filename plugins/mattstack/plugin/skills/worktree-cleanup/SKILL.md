---
name: worktree-cleanup
description: "Use when the worktree cleanup list has built up and needs sorting: 'clean up my worktrees', 'go through the dispose queue', 'what can I get rid of', the app's Worktrees panel showing trees that need a decision, or rt refusing to dispose trees on its own. Not for disposing one tree whose work just merged (see rt:worktree)."
---

# Worktree cleanup

rt clears a worktree by itself once its work is safely merged. The ones left
on the list need a person's decision. Find out what each one holds, ask once,
then do exactly what the person answered.

**The person decides about every tree, the safe ones included.** An answer
covers the tree as it was when they were asked: its fingerprint from that
reading.

`rt worktree cleanup` is the set of commands for this. It is left out of
`rt worktree --help` by default and works all the same. Run it in Bash with
`--json`.

| The answer | Command |
| --- | --- |
| Dispose | `rt worktree cleanup dispose <tree> --repo <repo> --fingerprint '<json>'` |
| ...and drop its uncommitted files | add `--discard-files` |
| ...and drop commits that exist nowhere else | add `--drop-only-copy` |
| Keep | `rt worktree cleanup keep <tree> --repo <repo> --fingerprint '<json>'` |
| Push its branch | `rt worktree cleanup push <tree> --repo <repo> --fingerprint '<json>'` |
| ...and commit its files first | add `--commit-files --message "<text>"` |
| Remove a broken one | `rt worktree cleanup remove <tree> --repo <repo>` |

`<repo>` and `<json>` are the row's `repo` and `fingerprint`, copied
unchanged.

```dot
digraph worktree_cleanup {
    trigger [label="Trigger: the worktree cleanup list needs sorting" shape=ellipse];
    rt_verb_triage [label="rt_verb {args: [\"worktree\", \"triage\"]}" shape=plaintext];
    needs_decision [label="What does the list need?" shape=diamond];
    look_into [label="Look into each tree" shape=box];
    person_here [label="A person at this pane?" shape=diamond];
    ask_once [label="Ask once" shape=box];
    gate_ask [label="gate_ask {questions, context}" shape=plaintext];
    gate_result [label="gate_ask result?" shape=diamond];
    rt_gate_wait [label="rt gate wait <id>" shape=plaintext];
    waiting [label="Waiting: the answer arrives when rt gate wait returns" shape=doublecircle];
    next_tree [label="Next answered tree: what was the answer?" shape=diamond];
    stop_no_answer [label="STOP: a tree with no answer stays as it is" shape=octagon style=filled fillcolor=red fontcolor=white];
    stop_by_hand [label="STOP: act on a stuck tree only with the cleanup commands" shape=octagon style=filled fillcolor=red fontcolor=white];
    rt_dispose [label="rt worktree cleanup dispose <tree> --repo <repo> --fingerprint '<json>' --json" shape=plaintext];
    rt_keep [label="rt worktree cleanup keep <tree> --repo <repo> --fingerprint '<json>' --json" shape=plaintext];
    rt_push [label="rt worktree cleanup push <tree> --repo <repo> --fingerprint '<json>' --json" shape=plaintext];
    rt_remove [label="rt worktree cleanup remove <tree> --repo <repo> --json" shape=plaintext];
    push_then_dispose [label="Pushed, and the answer said dispose too?" shape=diamond];
    rt_dispose_pushed [label="rt worktree cleanup dispose <tree> --repo <repo> --fingerprint '<row.fingerprint from the push>' --json" shape=plaintext];
    act_result [label="Command result?" shape=diamond];
    stop_old_answer [label="STOP: an old answer never covers a changed tree" shape=octagon style=filled fillcolor=red fontcolor=white];
    ask_again_list [label="Put the tree on the ask-again list" shape=box];
    any_changed [label="Any tree on the ask-again list?" shape=diamond];
    answer_rounds [label="Answer rounds for this tree = 2?" shape=diamond];
    rt_verb_reread [label="rt_verb {args: [\"worktree\", \"triage\"]}: the trees to ask about again" shape=plaintext];
    report [label="Report" shape=box];
    sorted [label="Every answer carried out or reported" shape=doublecircle style=filled fillcolor=lightgreen];

    trigger -> rt_verb_triage;
    rt_verb_triage -> needs_decision;
    needs_decision -> look_into [label="an answer: safe, look, only-copy or broken trees"];
    needs_decision -> next_tree [label="action: the person already answered, about a reading you have"];
    needs_decision -> report [label="nothing: only waiting or kept trees, or none"];
    look_into -> person_here;
    person_here -> ask_once [label="yes"];
    person_here -> gate_ask [label="no: unattended pane"];
    ask_once -> next_tree;
    gate_ask -> gate_result;
    gate_result -> next_tree [label="an answer recorded"];
    gate_result -> ask_once [label="presentation: form"];
    gate_result -> rt_gate_wait [label="presentation: wait"];
    rt_gate_wait -> waiting;
    next_tree -> rt_dispose [label="dispose"];
    next_tree -> rt_keep [label="keep"];
    next_tree -> rt_push [label="push"];
    next_tree -> rt_remove [label="remove a broken one"];
    next_tree -> any_changed [label="no answered tree left"];
    next_tree -> stop_no_answer [label="tempted to act on one nobody answered about"];
    next_tree -> stop_by_hand [label="tempted to force it or clear its files yourself"];
    stop_no_answer -> any_changed;
    stop_by_hand -> rt_dispose;
    rt_dispose -> act_result;
    rt_keep -> act_result;
    rt_remove -> act_result;
    rt_push -> push_then_dispose;
    push_then_dispose -> rt_dispose_pushed [label="yes"];
    push_then_dispose -> act_result [label="no, or the push was refused"];
    rt_dispose_pushed -> act_result;
    act_result -> next_tree [label="done, or refused for another reason: note rt's words"];
    act_result -> ask_again_list [label="changed or review-first"];
    act_result -> stop_old_answer [label="tempted to send the old answer with a new fingerprint"];
    stop_old_answer -> ask_again_list;
    ask_again_list -> next_tree;
    any_changed -> report [label="no"];
    any_changed -> answer_rounds [label="yes"];
    answer_rounds -> rt_verb_reread [label="no"];
    answer_rounds -> report [label="yes: say it keeps changing"];
    rt_verb_reread -> look_into;
    report -> sorted;
}
```

### Look into each tree

Read what it holds that the default branch does not: `rt worktree cleanup
diff <tree> --repo <repo> --json` for uncommitted files, the unpushed commits
for an `only-copy` tree. rt's "older versions" verdict compares commit titles,
not content. Leave `waiting` trees alone: rt offers no action for them.

### Ask once

One form for the whole list, through `mattstack:wrap-up` (after `gate_ask`,
record the answers with `gate_answer`). Safe trees share one question that
names them. Every other tree gets its own question with:

1. the tree, its PR number and title
2. what would be lost, named: the function, the file, the commits. Say so
   when nothing would be
3. the options for its group, the recommended one first

| Group | Options |
| --- | --- |
| `safe` | dispose, keep |
| `look` | dispose and drop the files; commit and push; commit, push and dispose; keep |
| `only-copy` | push; push and dispose; keep; dispose and drop the commits |
| `broken` | remove, leave |

A push option says it puts the branch back on the shared remote. An
`only-copy` tree that also has uncommitted files names both, and disposing it
takes both flags.

Keep the reading you asked about: its fingerprints are the ones you act with.

### Put the tree on the ask-again list

rt answers `changed` when the tree moved after the reading the person
answered about, and `review-first` when it holds files they did not agree to
drop. Their answer was about something else, so it is spent, even when they
are in a hurry or gone. When the other answers are done, read that tree
again, say what is new in it, and ask again. If nobody is there to answer, it
stays as it is and the report asks.

### Report

One line per tree:

- disposed: the date it can be brought back until, and
  `rt worktree restore <tree> --repo <host/path>`, with the repo in its plain
  form (`github.com/acme/app`). A removed broken tree cannot be brought back
  this way
- kept, or pushed (and whether it is still there)
- refused: rt's words
- waiting: rt's reason, untouched

Then any `pool` or `banners` entry from the reading. When one leftover file
held up two or more trees, name the repo's `junk` or `throwaway` list in the
`rt.worktrees` setting, which makes rt ignore it, and leave that choice to
the person.

## Rationalizations

| Thought | Reality |
| --- | --- |
| "rt refused it as dirty, and they said dispose, so `--force`." | `--force` skips the check for work that appeared since they answered. `cleanup dispose --discard-files` carries their answer and keeps the check. |
| "I'll clear the files first, then it disposes cleanly." | Files you clear are gone for good. `cleanup dispose` puts them in the trash with the tree. |
| "rt has no command to mark a tree as kept." | `rt worktree cleanup keep`. Help leaves it out. |
| "They already said dispose and they're leaving." | They said it about another version of the tree. Ask again, or leave it and report. |
| "It's safe, nothing to ask." | Safe trees share one question. Ask it. |
