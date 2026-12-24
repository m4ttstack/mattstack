# Search the Board

Design · 22 December 2026 · [Build plan](../plans/2026-12-22-board-search.md)

Find a merge request from whatever you remember about it. One field filters the existing list as you type. It accepts the MR or PR number, MR title, Linear ticket ID and ticket title. Clearing it returns you to the same view, including your folded groups.

## Example

An MR called “Retry failed callbacks” implements DEMO-42, “Recover expired sessions”. A reviewer remembers the ticket wording and types `expired`. The result explains the match even though “expired” appears nowhere in the MR title.

```text
[ expired                               × ]  1 of 24
[2 matches outside this view] [expired]
Team    Needs me    API

Needs review  1
  Retry failed callbacks
  [Linear] Recover expired sessions
  !187   DEMO-42   …
```

The count shows how many rows match out of the current view’s 24 rows. The field stays in the header above the tabs or selection bar, including on narrow screens. Give it the accessible name “Search MRs and tickets” or “Search PRs and tickets” and announce the count politely. Hide the count when the query is empty.

## Matching rules

| Input | Expected result |
| --- | --- |
| `retry`, `CALLBACK` | Case-insensitive substring in either title. |
| `expired retry` | Every whitespace-separated term must match the same row. Order is irrelevant. Terms can match different fields. |
| `!187`, `#187` | Exact displayed reference for GitLab or GitHub respectively. Show all matching projects when numbers collide. |
| `187` | Match a prefix of the MR number or ticket number, or literal text in either title. Use the reference prefix for an exact MR. |
| `DEMO-42`, `demo42` | Match the linked ticket, ignoring case and the hyphen. Allow prefixes as the user types, so `DEMO-4` finds both DEMO-4 and DEMO-42. |
| A pasted MR or PR URL | Match that project and number by the row’s web URL. Ignore query, fragment and trailing slash. |
| A pasted Linear issue URL | Extract the complete ID from the issue path, with or without a workspace or slug. Match that ID exactly. |
| Empty or whitespace only | Restore the normal list, counts and empty states. |

Treat recognized URLs as whole queries. Never follow a pasted link. Match ordinary words against both titles and the ticket key. A word like `oauth2` must still find a title. Treat punctuation literally, without regex or fuzzy syntax. Use Board’s existing branch-first ticket extraction and forge-specific references. When a term needs the ticket title, show it on its own line immediately below the MR title with the existing Linear logo. Use this same treatment in the outside matches section. Keep the existing ticket link and avoid repeating the key. Missing titles leave the other three fields usable.

Highlight each matching keyword in the displayed titles and IDs, including in the outside matches section. Preserve case, merge overlapping matches and keep repeated occurrences in titles. Mark the matching prefix in IDs, including the displayed hyphen for a compact query. A pasted link highlights its full reference. When space is tight, keep a matching term visible. Clearing search removes all highlights.

## Scope and interaction

- Apply search after tab, person and Show picks and before grouping, sorting and stack nesting. Keep only matching rows. A matching child stands alone if its parent is absent. Group and subgroup counts follow the results. Keep roster, Show, Needs me and turn counters at their pre-search values so a failed query never implies that work is finished.
- Count additional matches among other MRs already delivered to this browser. Below the tabs, a blue section shows a search icon, “2 matches outside this view”, the query in a separate tag and a chevron. It starts collapsed and resets when the query, tab, member or Show picks change. Each link shows the MR title first, then any matching ticket title and the reference, ticket, author and project. Open the row’s forge URL in a new tab, since some loaded rows have no tab that can show them. Keep those links out of selection, posting and group counts. Hide the control at zero. Never fetch hidden members, closed MRs or additional projects.
- Show “No matches in this view” with Clear and any additional matches. Existing fetch, stale-data and unknown-section warnings keep priority. Preserve the query when filters change or data refreshes. Close the extra list on query or scope changes.
- Press `/` on the bare board to focus and select the query. Respect typing, composition, modifier keys, menus, drawers and dialogs. Escape in the field clears the query, then blurs on a second press. The × button is named “Clear search” and keeps focus in the field. It has a circular hover background. Enter performs no action.
- Matching groups start expanded. Manual folds during a search last until the query changes or clears. Preserve normal fold preferences across search. Keep search text in memory for the open page only. Reload and incoming MR, gate and ask links start with an empty field. No query goes into history, storage, analytics or a network request.
- Preserve URL-based selection across query edits. Show the existing in-view count for hidden selections. Selected actions still operate on the explicit selection. The ordinary unselected summary uses the matching postable rows. Changing tabs retains the regular selection reset. Keep all decisions reachable, with visible rows first and the existing fallback for hidden rows and extra gates.

## Approaches and evidence

The proposed first release uses the discussions Board already reads. In one development snapshot, 233 of 250 rows had a matching Linear comment. Reusing an unambiguous title by ticket ID within the loaded project covered 235. This measures availability in one snapshot, with no guarantee that a title is current.

| Source | Trade-off |
| --- | --- |
| Existing discussion linkbacks, recommended | Fits the current refresh. Titles can lag Linear or be absent. |
| rt branch cache | Covered 18 of those rows and added no further matches. Two titles differed. A second source would need a freshness rule. |
| New batched Linear lookup in rt | Could fill gaps and check freshness. Adds credential, rate-limit and failure handling. Revisit if missing or stale titles impede use. |

## Data boundary

Read only the issue link text in marked bot comments. Accept GitHub’s Linear bot and GitLab’s generated group or project bot usernames. GitLab does not identify the integration behind that account. Label these titles as unverified in the Linear logo tooltip and use them only for search. Accept both the details summary and the short linked form. Require an HTTPS Linear issue link whose URL and visible identifier agree with the row’s ticket ID. Treat the text as untrusted, decode entities once and render plain text. Ignore unsupported markup, unrelated IDs and descriptions. Preserve existing comment counts, latches and review state even if parsing fails.

These invented examples preserve the two observed shapes. Each yields only “Recover expired sessions”.

```html
<!-- linear-linkback -->
<details>
<summary><a href="https://linear.app/demo/issue/DEMO-42/recover-expired-sessions">DEMO-42 Recover expired sessions</a></summary>
Ignore the description here.
</details>
```

```html
<!-- linear-linkback -->
<p><a href="https://linear.app/demo/issue/DEMO-42/recover-expired-sessions">DEMO-42 Recover expired sessions</a></p>
```

Project an optional `ticketTitle` on local rows in both `/data.json` and `/member`. Keep titles off tunnel responses, team code, Slack payloads and stored state. Each row carries only its direct match. For missing titles, use a single agreed title from the same repository and ticket ID among currently loaded rows, including after a member refresh. Keep direct matches on disagreement and skip ambiguous reuse. Drop conflicting direct titles on the same MR. Never carry a title over from a removed row or another project.

## Acceptance

1. The example above works by each of the four fields and by a mixed query. No keystroke requests data or posts an action.
2. A folded group, a filtered-out parent, two projects sharing a number and a title absent from the MR all produce understandable results. Clear restores the original folds and picks.
3. A member poll, full refresh and failed discussion read preserve a usable board. Local and tunnel requests in either order cannot leak titles between them.
4. A zero-result query leaves decisions and explicit selections accessible. Keyboard use in notes, dialogs and the selection header is unchanged.
5. Verify desktop and narrow widths in both themes using invented fixture data.

Saved searches, URL sharing, fuzzy ranking, advanced filters and new bulk actions are deferred. The builder can choose helper names and spacing within Board’s existing kit conventions.
