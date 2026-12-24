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
unchanged. A flag goes on only when the answer says what it drops or commits,
and the dispose that follows a push takes none. A push that worked returns the
tree's new `row`. It can take minutes, and rt commits and pushes with the
repo's git hooks off: no secret scan, lint or test looks at what goes out.

```dot
digraph worktree_cleanup {
    trigger [label="Trigger: the worktree cleanup list needs sorting" shape=ellipse];
    trigger_gate [label="Trigger: the gate was answered" shape=ellipse];
    rt_verb_triage [label="rt_verb {args: [\"worktree\", \"triage\"]}" shape=plaintext];
    list_says [label="What does the list say?" shape=diamond];
    look_into [label="Look into each tree" shape=box];
    person_here [label="Who can answer?" shape=diamond];
    ask_once [label="Ask once" shape=box];
    gate_ask [label="gate_ask {questions, context}" shape=plaintext];
    pane_action [label="gate_ask's paneAction?" shape=diamond];
    ask_in_pane [label="Ask the gate's questions in the pane" shape=box];
    gate_answer [label="gate_answer {id, answers}" shape=plaintext];
    answer_recorded [label="gate_answer result?" shape=diamond];
    rt_gate_wait [label="rt gate wait <id> as a background Bash task" shape=plaintext];
    waiting [label="Waiting: end the turn; the answer starts a new one" shape=doublecircle];
    gate_reconcile [label="gate_reconcile {id}" shape=plaintext];
    gate_status [label="gate_reconcile status?" shape=diamond];
    next_tree [label="Next answered tree: what was the answer?" shape=diamond];
    stop_no_answer [label="STOP: a tree with no answer stays as it is" shape=octagon style=filled fillcolor=red fontcolor=white];
    stop_by_hand [label="STOP: act on a stuck tree only with the cleanup commands" shape=octagon style=filled fillcolor=red fontcolor=white];
    rt_dispose [label="rt worktree cleanup dispose <tree> --repo <repo> --fingerprint '<json>' --json" shape=plaintext];
    rt_keep [label="rt worktree cleanup keep <tree> --repo <repo> --fingerprint '<json>' --json" shape=plaintext];
    rt_push [label="rt worktree cleanup push <tree> --repo <repo> --fingerprint '<json>' --json as a background Bash task" shape=plaintext];
    find_folder [label="find <path> -exec stat -f '%HT %z %c %N' {} +" shape=plaintext];
    folder_same [label="The same files, sizes and change times the question listed?" shape=diamond];
    rt_remove [label="rt worktree cleanup remove <tree> --repo <repo> --json" shape=plaintext];
    push_then_dispose [label="Pushed, and the answer said dispose too?" shape=diamond];
    rt_dispose_pushed [label="rt worktree cleanup dispose <tree> --repo <repo> --fingerprint '<row.fingerprint from the push>' --json" shape=plaintext];
    act_result [label="Command result?" shape=diamond];
    rt_verb_outcome [label="rt_verb {args: [\"worktree\", \"triage\"]}: did it happen?" shape=plaintext];
    outcome_known [label="Can rt still read the list?" shape=diamond];
    stop_old_answer [label="STOP: an old answer never covers a changed tree" shape=octagon style=filled fillcolor=red fontcolor=white];
    answer_rounds [label="Answer rounds for this tree = 2?" shape=diamond];
    ask_again_list [label="Put the tree on the ask-again list" shape=box];
    any_changed [label="Any tree on the ask-again list?" shape=diamond];
    rt_verb_reread [label="rt_verb {args: [\"worktree\", \"triage\"]}: the trees to ask about again" shape=plaintext];
    report [label="Report" shape=box];
    sorted [label="Every answer carried out or reported" shape=doublecircle style=filled fillcolor=lightgreen];

    trigger -> rt_verb_triage;
    trigger_gate -> gate_reconcile;
    rt_verb_triage -> list_says;
    list_says -> look_into [label="trees to ask about: safe, look, only-copy, broken"];
    list_says -> next_tree [label="the person already answered, about a reading you have"];
    list_says -> report [label="only waiting or kept trees, none, or the read failed"];
    look_into -> person_here;
    person_here -> ask_once [label="a person at this pane"];
    person_here -> gate_ask [label="an unattended pane"];
    person_here -> report [label="nobody: the report asks"];
    ask_once -> next_tree;
    gate_ask -> pane_action;
    pane_action -> ask_in_pane [label="form"];
    pane_action -> waiting [label="kit"];
    pane_action -> rt_gate_wait [label="wait"];
    pane_action -> report [label="an error instead: the report asks"];
    ask_in_pane -> gate_answer;
    gate_answer -> answer_recorded;
    answer_recorded -> next_tree [label="answered: act on the answers it returns"];
    answer_recorded -> report [label="an error: the report asks"];
    rt_gate_wait -> waiting;
    gate_reconcile -> gate_status;
    gate_status -> next_tree [label="answered: act with the fingerprints in the gate's context"];
    gate_status -> waiting [label="open"];
    gate_status -> report [label="closed with no answer, or an error"];
    next_tree -> rt_dispose [label="dispose"];
    next_tree -> rt_keep [label="keep"];
    next_tree -> rt_push [label="push"];
    next_tree -> find_folder [label="remove a broken one"];
    next_tree -> any_changed [label="none left; a broken tree to leave needs no command"];
    next_tree -> stop_no_answer [label="tempted to act on one nobody answered about"];
    next_tree -> stop_by_hand [label="tempted to clear its files or push it yourself"];
    stop_no_answer -> next_tree;
    stop_by_hand -> next_tree;
    rt_dispose -> act_result;
    rt_keep -> act_result;
    find_folder -> folder_same;
    folder_same -> rt_remove [label="yes, or there is no folder"];
    folder_same -> answer_rounds [label="no, or find exited non-zero"];
    rt_remove -> act_result;
    rt_push -> push_then_dispose;
    push_then_dispose -> rt_dispose_pushed [label="yes"];
    push_then_dispose -> act_result [label="no, or it was not pushed"];
    rt_dispose_pushed -> act_result;
    act_result -> next_tree [label="done, or refused for another reason: note rt's words"];
    act_result -> answer_rounds [label="changed or review-first"];
    act_result -> rt_verb_outcome [label="no JSON, or it timed out: outcome unknown"];
    act_result -> stop_old_answer [label="tempted to send the old answer with a new fingerprint"];
    act_result -> stop_by_hand [label="tempted to force past a refusal"];
    rt_verb_outcome -> outcome_known;
    outcome_known -> next_tree [label="yes: note what the list shows, never send it twice"];
    outcome_known -> report [label="no: rt is not answering"];
    stop_old_answer -> answer_rounds;
    answer_rounds -> ask_again_list [label="no"];
    answer_rounds -> next_tree [label="yes: note that it keeps changing"];
    ask_again_list -> next_tree;
    any_changed -> rt_verb_reread [label="yes"];
    any_changed -> report [label="no"];
    rt_verb_reread -> look_into;
    report -> sorted;
}
```

### Look into each tree

Read what it holds that the default branch does not: `rt worktree cleanup
diff <tree> --repo <repo> --json` for uncommitted files, the unpushed commits
for an `only-copy` tree (which can have uncommitted files too). rt's "older
versions" verdict compares commit titles, not content. Its unpushed commits
are the ones rt counts in `push.ahead`: in the tree,
`git log -p --cc HEAD refs/heads/<branch> --not refs/remotes/origin/<default branch> refs/remotes/origin/<branch> --`,
with the row's `branch`. Leave out `refs/heads/<branch>` when `branch` is null
or `git rev-parse --verify -q refs/heads/<branch>` finds nothing, and
`refs/remotes/origin/<branch>` when the remote has no such branch. The newest commits on
the branch can be ones merged in from the default branch.

You are the only check before a push. Read the files and commits it would send
for secrets: a key, a token, a password, an `.env`. When you find one, name the
file, never the value, and leave out every option that would push it.

The diff can be partial. With `truncatedFiles`, or `truncated` on a file, read
the rest from the row's `path`, and its staged copy too (`git show :<file>` in
the tree): a push commits the staged copy when the file on disk is back at
HEAD. A path that `git diff --cached --name-status HEAD` lists as deleted, or
as a rename's old name, sends nothing, so there is nothing to read. Say which files you could not read (a binary, a design file, a
database, in the uncommitted files or in the unpushed commits), with their
size and date, instead of saying nothing would be lost.

A `broken` tree has no git link to read: look at its folder at `path`, if
there is one, and list its files in the question. Read them with
`find <path> -exec stat -f '%HT %z %c %N' {} +` (type, size, change time to
the second, name, for every file, folder and link), and keep that listing in
the question's `context`: any write moves a change time. When `find` exits
non-zero the listing is partial, so say which part could not be read and do
not offer remove. Leave `waiting` trees alone.
When a row's `actions` has `stop-process`, `release` or `open-run`, the app's
Worktrees panel has that button: say so in the report.

### Ask once

One form for the whole list, through `mattstack:wrap-up`. Safe trees share
one question that names them and says exceptions can be typed (on a gate, set
`writeIn: true` on it). Every other tree gets its own question with:

1. the tree, its PR number and title
2. what would be lost, named: the function, the file, the commits. Say so
   when nothing would be
3. the options for its group, the recommended one first

| Group | Options |
| --- | --- |
| `safe` | dispose, keep |
| `look` | dispose and drop the files; commit and push; commit, push and dispose; keep |
| `only-copy` | push; push and dispose; keep; dispose and drop the commits |
| `only-copy` with uncommitted files | commit, push and dispose; push the commits only, the files stay here; keep; dispose and drop both |
| `broken` | remove, leave |

A question holds four options at most. `gate_ask` and the gate-form `ask` tool
take every question in one call: a second gate closes the first, and its
questions are lost. Only `AskUserQuestion` stops at four questions, so there
send the next form when the first is answered.

A push option names the files it commits and says it puts the branch back on
the shared remote.

Act with the fingerprints of the reading you asked about. A gate's answer can
arrive in a session that no longer has that reading, so put each tree's
`repo` and `fingerprint` in its question's `context`. An answer whose
fingerprint is gone is spent: ask again.

### Ask the gate's questions in the pane

Ask them with `AskUserQuestion`, with the same labels and options, four
questions to a form. Send all the answers in one `gate_answer`, then act on the
`answers` it returns: with `conflict: true` someone answered the gate first, and
theirs count.

### Put the tree on the ask-again list

rt answers `changed` when the tree moved after the reading the person
answered about, and `review-first` when it holds files they did not agree to
drop. A broken folder whose listing differs from the one the question kept
has changed too: rt does not check that one. Their answer was
about something else, so it is spent, even when they are in a hurry or gone. When the other answers are done, read that tree
again, say what is new in it, and ask again. If nobody is there to answer, it
stays as it is and the report asks.

### Report

One line per tree:

- disposed, with `trash.keptUntil` in the result: that date, and
  `rt worktree restore <tree> --repo <host/path>`, with the repo in its plain
  form (`github.com/acme/app`). With `trash` but no `keptUntil`, say restore
  cannot bring it back and where its files are (`trash.path`); with no
  `trash`, say rt kept no copy. `restore` does not cover a removed broken tree
- a removed broken tree: where its files are (`trash.path`), and until when
  only when the result has `keptUntil`
- kept, or pushed (and whether it is still there)
- refused: what rt's code means, in plain words. After `push-failed`, the
  files it was told to commit are committed on this Mac, and the push failed:
  check the remote branch before saying whether the commits reached it
- unknown: what you ran, and what the list shows now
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
