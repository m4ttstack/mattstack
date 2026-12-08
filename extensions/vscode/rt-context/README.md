# RT Context

A VS Code / Cursor extension that keeps you oriented when working across multiple git worktrees. It shows the current worktree name, branch, and linked Linear ticket in the status bar — and lets you quickly switch between worktrees.

Part of [horsey](https://github.com/m4ttstack/mattstack), published by mattstack.

## Features

### Status bar context

Always see which worktree you're in and what you're working on, right in the status bar:

```
📁 my-repo-main  │  🔖 PROJ-1287: Add user photo uploads
```

- **Worktree name** — the folder name of the current worktree
- **Branch name** — shown when no Linear ticket is detected
- **Linear ticket** — identifier, title, and status, resolved automatically from the branch name

Clicking the status bar item opens the linked Linear ticket.

### Worktree switcher

Click the **Worktrees** button in the status bar to see the repo's worktrees at a glance. It uses `rt cd`'s rule and order: the main checkout first, then the rest A to Z, hiding spare (`on-deck/`) trees, the golden tree, gitq slots, trashed trees and folders that are gone.

- Each worktree shows its folder name, branch, and Linear ticket info
- **Select a worktree** to open it in a new window
- **Click the link icon** on any row to open its Linear ticket
- Automatically opens `.code-workspace` files if present (remembers your preference)

### Linear ticket resolution

The extension extracts Linear ticket identifiers (e.g. `ACME-1287`) from branch names using two strategies:

1. **Exact segment match** — `feature/acme-1287` matches directly
2. **Prefix match** — `feature/acme-1287-add-photos` extracts the `ACME-1287` prefix

With a Linear API key configured, it fetches the full ticket title and status.

### Pull request and merge request links

The PR or MR link comes from the rt daemon. On GitHub the daemon reads pull requests once GitHub is connected (`rt setup github connect --use-gh`), and a new branch's link appears after the daemon's next refresh. On GitLab the extension can also look the MR up itself with the GitLab token, and extract the ticket ID from the MR title for branches without one in the name (e.g. `[ACME-1287] Add damage photos`).

Known limit on GitHub: the daemon cannot scope a lookup by repo over its REST API, so when two repos share a branch name, the daemon may answer with the other repo's entry. The extension then drops that entry's PR link, so a branch name another repo also uses may show no PR link.

## Install

Installed automatically by the rt installer (`rt --post-install`). To reinstall manually:

```bash
rt extension install
```

## Setup

### API keys

The extension reads your Linear API key and GitLab token from rt's encrypted secrets, through the rt daemon. Set them from a terminal:

```bash
rt secrets set rt linearApiKey   # ticket titles and status
rt secrets set rt gitlabToken    # MR lookups for branches without a Linear ID in the name
```

## Commands

| Command | Description |
|---------|-------------|
| `RT Context: Show All Worktrees` | Open the worktree switcher |
| `RT Context: Open Linear Ticket` | Open the current branch's Linear ticket |
| `RT Context: Switch Branch` | Switch to a different branch |
| `RT Context: Refresh` | Clear caches and refresh the status bar |
| `RT Context: Reset Workspace File Preference` | Forget the saved `.code-workspace` file choice |

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `rtContext.maxTitleLength` | `50` | Max length for ticket titles in the status bar (0 = no limit) |
| `rtContext.statusBarPriority` | `200` | Status bar priority (higher = further left) |
| `rtContext.cacheTtlSeconds` | `300` | How long to cache Linear ticket info (seconds) |

## How it works

The extension uses the VS Code Git extension API to read the current branch, matching the repository to the workspace folder by `rootUri` so it picks the correct branch in multi-worktree setups. The worktree switcher shells out to `git worktree list`, since the Git API only exposes repositories open in the current window, then keeps the trees rt-client's shared rule says a person can pick.

Ticket and MR or PR data comes from the rt daemon's cache, scoped to this repo, on 127.0.0.1 at the port the daemon binds (`RT_API_PORT`, then the `rt.apiPort` setting, then 9401). When the cache has no entry for a branch, the extension asks Linear and GitLab itself, with the tokens the daemon gives it. With the daemon down, it shows the worktree, the branch and any ticket id in the branch name, without titles or links.

## License

[MIT](LICENSE)
