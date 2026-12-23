# Worktree cleanup skill

Approved by Matt on 2026-12-19.

## Why

rt's cleanup list (`rt worktree triage`, the app's Worktrees panel) holds the
trees rt will not dispose by itself: uncommitted files, commits that exist
nowhere else. Deciding each one means reading it, and nobody does that until
the list is long. An agent can do the reading. The person still decides.

## Goals

- A person runs one skill, `mattstack:worktree-cleanup`, answers one form and
  ends with a shorter list.
- Every question says what would be lost and what the skill recommends.
- Every action goes through the same checks the panel's buttons use.

Not goals: a schedule, an agent step in rt's own flow (ruled out
2026-12-18), disposing anything without an answer, clearing trees rt reports
as waiting. Failure would be a tree disposed on a stale reading, or a
recommendation made without opening the files.

## Approaches

1. **Commands plus a skill (picked).** Terminal commands over the daemon
   verbs the panel already uses, and a skill that investigates, asks and acts
   through them.
2. Skill only. `worktree_dispose` covers clean, merged trees; the person
   clicks the rest through in the panel. Quicker to build, but leaves the
   person most of the work.
3. A script that calls the daemon directly. It works, but it is not a
   surface rt ships or tests.

The commands are Bash commands, not MCP tools and not `agentSafe`. Every tool
on the mattstack server runs on every Mac with no permission prompt, and
these discard work.

## Commands

A new branch, `rt worktree cleanup`:

| Command | Daemon verb |
| --- | --- |
| `diff <tree> --repo <repo>` | `worktree:triage-diff` |
| `dispose <tree> --repo <repo> --fingerprint <json> [--discard-files] [--drop-only-copy]` | `worktree:triage-dispose` |
| `keep <tree> --repo <repo> --fingerprint <json>` | `worktree:keep` |
| `push <tree> --repo <repo> --fingerprint <json> [--commit-files [--message <text>]]` | `worktree:push-branch` |
| `remove <tree> --repo <repo>` | `worktree:triage-remove` |

- They are not `rt worktree triage` subcommands, because `triage` is
  `agentSafe` and only a leaf may be.
- `--fingerprint` takes the row's `fingerprint` object from
  `rt worktree triage --json`, unchanged. rt refuses `changed` when the tree
  no longer matches it.
- `--repo` is always required: these act on any repo's tree, so none guesses
  from the current folder.
- `--discard-files` is needed for a tree in the `look` group, and
  `--drop-only-copy` for one in `only-copy`. Without the flag rt refuses.
- `remove` is for a tree whose folder or git link is broken. It was not in
  the list Matt approved; it is added because the list counts those trees as
  needing a decision.
- Every command takes `--json`, and is hidden from the pickers
  (`rt.picker.hidden`), since the panel is the surface for people.
- No daemon change.

## The skill

`plugins/mattstack/plugin/skills/worktree-cleanup/SKILL.md`, a process skill
with a digraph.

1. Read the list through `rt_verb`. Take the rows in `safe`, `look`,
   `only-copy` and `broken`. Keep each row's fingerprint from this read.
2. Investigate every `look` and `only-copy` row:
   - Uncommitted files: compare each with the default branch's version.
     Same content means nothing is lost. Generated files, test leftovers and
     editor state are leftovers. Source, docs and design files are work.
   - Only copies: compare the commits with what the MR or PR merged, by
     content and not by commit count, since a squash merge never catches up.
3. Ask in one form. Safe trees share one question. Each other tree has its
   own: what it is, what would be lost, the recommendation first.
4. Act on each answer with the fingerprint from step 1. On `changed`,
   investigate that tree again and ask again; never retry with a fresh
   fingerprint on the old answer. Any other refusal is reported, not worked
   around.
5. Report what was disposed, kept and pushed, what rt refused, the restore
   command and the date trash is kept until. Say what is waiting and why.

Pushing recreates a branch on the shared remote, so the question says so.

When the same leftover file holds up several trees, the report suggests the
repo's `junk` or `throwaway` setting. The skill does not set it.

## Testing

- Commands: payloads, required arguments, refusal words, frozen `--json`.
- Skill: fresh agents on a scratch copy of the list, without and then with
  the skill, through `superpowers:writing-skills`.
- One live run on this Mac, with Matt answering the form.

## Separate work

Job trees whose PR merged and that have no owner wait forever. That is a rule
for rt's own logic, not this skill.
