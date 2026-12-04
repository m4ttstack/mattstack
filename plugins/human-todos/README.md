# Human Todos

A pane of steps only you can do. Claude adds a step, you tick it, run it or dismiss it, and Claude hears back without you typing "done".

![The Human Todos pane beside a Claude Code session](docs/human-todos.png)

## Install

Using mattstack? `human-todos` comes with the mattstack plugin. Nothing else to do.

On its own:

```
/plugin marketplace add m4ttstack/mattstack-marketplace
/plugin install human-todos@mattstack
```

It is built and tested on Claude Code 2.1.322, and does not need the mattstack app, rt or herdr.

The buttons need the fullscreen renderer (`"tui": "fullscreen"` in settings, or `/tui fullscreen` at the start of a session). In the inline renderer the pane draws inside the transcript and its buttons cannot be clicked.

## What Claude can add

Claude adds steps with the `add` tool, reads them with `list` and removes one it no longer needs with `withdraw`. To change a step, `replace` withdraws it and adds the new one in one call; if the new step is not valid, or the old one cannot be withdrawn, nothing changes. Each step has a kind, and the kind sets the buttons.

| Kind | For | Buttons |
|---|---|---|
| `task` | Something you do by hand | Done, Dismiss |
| `run` | A command you can run from the pane | Run, Copy, Done without running, Dismiss |
| `terminal` | A command that needs your own terminal (sudo, a login) | Copy, Done, Dismiss |
| `link` | A web page to open | Open, Done, Dismiss |
| `image` | Screenshots or other images to look at | Open, Done, Dismiss |

An `image` step lists its file names; SVG files are refused, since they can open in a browser and run scripts. Open shows every image in your default image app in one go.

Claude hears about Done, a finished run and Stop right away. A Dismiss starts no turn: Claude hears about it with the next message. A run report is one line: the exit code and the path of a file holding the whole output (past 21 MiB, its first 20 MiB and its last 1 MiB), which Claude can read. The last 20 such files are kept, and any older than 30 days go at the next session start. Copy, Open, Show, Open log, Run and Cancel send nothing.

Run always asks first: press Run, then Confirm. Confirm shows the script and the folder it runs in. A script with control, direction-changing or zero-width characters is refused, so nothing in it is hidden. Run starts the script itself, outside Claude's Bash tool, so Confirm is the check on it. If a script ignores Stop, the pane offers Force stop, which ends it and everything it started.

## Commands

- `/todos` opens the pane again after you close it. While it is hidden, the band above the prompt says how many steps wait, with a Show button (Open in VS Code and on mobile).
- `/todos-runner auto|herdr|local` picks where Run executes. `auto`, the default, uses herdr when it is installed and the plugin otherwise; `herdr` uses only herdr and says so when it cannot; `local` always runs scripts in Claude Code.

## Keyboard

In the terminal and the desktop app, focus the pane (click it), then:

- ↑ and ↓, or Tab and Shift+Tab, move between steps, with Clear finished last.
- ← and → move between a step's buttons.
- Enter presses the selected button.
- Esc goes back to the prompt.

The first key only shows where the selection is; the next one moves or presses. Using the mouse hides the selection until you press a key again.

## Forwarding to another session

A session started with `HUMAN_TODOS_FORWARD_TO=<session id>` adds its steps to that session's pane instead of its own, while that session is running. Each one is labelled with `HUMAN_TODOS_FORWARD_LABEL`, or the repo name when that is unset: `[board-79] Look at the screenshots`. Whatever you do with it there (Done, Dismiss, a run, a note) goes back to the session that added it, in the same words it would have heard from its own pane. If that other session is not running, the step stays in the adding session's own pane.

When the other session's list is cleared, or it moves to another session, the steps still waiting come back to the sessions that added them. If it quits or crashes instead, each adding session takes its steps back once the other has been gone for a minute. mattstack's herds set both variables, so a worker's steps show in the shepherd's pane, labelled with the job.

## Where Run executes

With [herdr](https://github.com/herdrdev/herdr) installed, Run opens a tab for the script on a herdr server you do not have on screen, so nothing appears in your own herdr. That is mattstack's background server, `mattstack-bg`, when it is running; otherwise the plugin's own `human-todos` server, which it starts when it needs it and never stops. The pane shows the run's last lines, and Show opens everything it has printed so far in your text editor. To watch a run live, attach to its server: `herdr session attach human-todos` (or `mattstack-bg`). On that server every session shares one workspace, named Human Todos, and each tab is named after the session's repo, then the step: `mattstack #3 Deploy`.

Without herdr, or when its server will not start, the plugin runs the script itself and shows the last 15 lines, with an Open log button for the latest output. The report Claude gets names a log file with the whole run. herdr is optional.

Open, Open log, Show and the log folder (`~/Library/Caches/human-todos`, unless `XDG_CACHE_HOME` is set) are macOS only: they use `open` and the Library cache folder.

The list belongs to the session and is kept for 30 days.
