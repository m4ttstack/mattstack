# Board search implementation plan

> **For agentic workers** — Use superpowers:executing-plans or superpowers:subagent-driven-development for implementation after design review. Track progress with the checkboxes below.

**Goal** — Filter the existing list immediately by MR number, MR title, ticket ID and ticket title in one field.

**Architecture** — Extract direct ticket titles during the existing discussion pass. Expose them only on local responses, then resolve shared titles in the browser over the currently loaded rows. Apply the search between Show and grouping.

**Stack** — Bun, TypeScript, React, tui-kit, happy-dom, Playwright.

**Spec** — [Search the Board](../specs/2026-12-22-board-search-design.md). Paths below are relative to `apps/board` unless marked as repo-root paths.

## Global constraints

- No new daemon calls, Linear requests, credentials, storage, dependencies or changes to the team code API. Use invented test data.
- Run `bun run board:test`, `bun run board:typecheck` and `bun run board:build` from the repository root. Use the app directory for capture scripts only. Never launch the compiled binary against a real home.
- Keep both existing refresh paths and their caches. Use the current request’s locality at serialization. Preserve Board’s existing bare-page shortcut guards, forge wording and role tokens.

## Review focus

| Risk | Proof |
| --- | --- |
| A description contains an unrelated Linear link | Task 1 accepts only the marked leading issue anchor. |
| A tunnel visitor gets a previous local response | Task 2 alternates request order through both caches. |
| Two projects use the same number or key | Task 3 distinguishes their rows, ticket sources and pasted URLs. |
| Filtering changes a selected action or hides a decision | Task 5 tests both with zero visible hits. |
| A narrow viewport clips the match or a fold hides it | Tasks 4 and 6 exercise stored folds and long titles. |

## Task 1. Extract the ticket title

**Files** — Create `src/ticket-title.ts` and `src/__tests__/ticket-title.test.ts`. Extend `src/__tests__/discussions.test.ts`. Reuse `extractTicketId` in `src/ticket.ts`.

**Interface** — `linkedTicketTitle(discussions: MRDetail['discussions'], ticketId: string | null): string | undefined`. Share `linearIssueId(value: string): string | undefined` with the query parser in Task 3.

- [ ] Add the two spec examples as separate notes. Assert `expect(linkedTicketTitle(notes, 'DEMO-42')).toBe('Recover expired sessions')` for each discussion collection. Check repeated identical links, whitespace, case, entities and a description containing a second issue.
- [ ] Assert `undefined` for a missing marker, wrong host or protocol, mismatched URL or label ID, no title, nested HTML, a missing ID and conflicting titles. Prove that the same notes contribute zero human comments in `summarizeDiscussions`.
- [ ] Run `bun run board:test`. Confirm failures point to the missing helper.
- [ ] Parse only the first anchor in a marked `details > summary` or `p`. Validate the exact Linear host and issue path using `URL`, split the identifier from the text, decode common HTML and numeric entities once, trim and deduplicate. Ignore malformed input without throwing. Never render HTML or save the description.
- [ ] Run `bun run board:test` again. Commit the passing parser and tests.

## Task 2. Deliver titles safely on both refresh paths

**Files** — Modify `src/server.ts`, `src/data.ts`, `src/client/types.ts` and `docs/api.md`. Create `src/__tests__/server-search.test.ts` using `board-server.ts` and the mock socket pattern in `server-respond-person.test.ts`.

**Interface** — `enrichReviewerComments(mrs: BoardMR[]): Promise<Map<string, string>>` returns direct titles by MR web URL. Keep this map as `ticketTitles?: ReadonlyMap<string, string>` on the in-memory snapshot and member read result. Add `ticketTitle?: string` to `BoardMRWithReview`.

- [ ] Serve fake `project-mrs:read` and `discussions:read` responses under an isolated test home. For both `/data.json` and `/member?u=ava`, assert `expect(local.mrs[0].ticketTitle).toBe('Recover expired sessions')` and `expect(remote.mrs[0]).not.toHaveProperty('ticketTitle')`. Use the forwarded-header cases from `server-locality.test.ts`. Exercise local → remote → local and the reverse. Check that descriptions never appear.
- [ ] Test missing and failed discussion reads, a stale snapshot, and a successful subsequent refresh that removes a title. Check existing thread counts and assert no new daemon verbs. Run `bun run board:test` and confirm the local title assertion fails.
- [ ] Collect titles beside the existing discussion summary in `enrichReviewerComments`. Keep failures independent from comment processing. Return the map with the snapshot. Change `fetchMemberMRs` to return rows and map together and carry both through `readMemberMRs` and `sharedMemberMRs`.
- [ ] After `withRowState` at each response boundary, project matching titles onto copies of returned rows only when `isLocalRequest(req, server)` is true. Never serialize the map, mutate shared rows or pass titles into Slack, team code or peer payloads. Document the optional local field.
- [ ] Run `bun run board:typecheck` and `bun run board:test`. Commit when both pass.

## Task 3. Match queries and partition the results

**Files** — Create `src/client/board/search.ts` and `src/client/board/__tests__/search.test.ts`. Consume `linearIssueId`, `extractTicketId`, `mrRef` and `BoardMRWithReview`.

**Interface** — `searchRows(all: BoardMRWithReview[], inView: BoardMRWithReview[], query: string): SearchResult` returns `{ rows: BoardMRWithReview[], elsewhere: BoardMRWithReview[], matches: Map<BoardMRWithReview, RowMatch> }`. A `RowMatch` holds the displayed title, literal search terms, matched reference and ticket ID prefixes, and an optional explanation for the first term that needs the ticket title. Preserve input objects for queue deduplication.

- [ ] Turn the spec table into parameterized cases. Given `!187`, “Retry failed callbacks”, DEMO-42 and “Recover expired sessions”, assert `expired retry` matches with an explanation, `retry` matches without one and `expired unknown` misses. Test mixed case, spaces, `#187`, `18`, `demo42`, `DEMO-4`, `oauth2`, punctuation, malformed links and exact Linear URLs.
- [ ] Test the same number in two projects. A reference matches both, a pasted MR link with a fragment matches one. Assert `expect(result.rows[0]).toBe(inView[0])`. A second tab containing the same row must never inflate the elsewhere count.
- [ ] Test shared titles within one repository, conflicting titles, missing repository identity and removal of the only source on a member refresh. Assert no reuse between projects. Run `bun run board:test` and confirm the missing matcher fails.
- [ ] Resolve shared titles per current row set using the existing `repositoryId` and normalized ticket ID. Skip missing identities. For each term, try the ordinary fields before the ticket title. Recognized references and whole URLs use exact comparisons. Compare canonical URL components without navigating. Split the matches by membership in `inView`, retaining order and deduplicating by web URL. Empty queries return `inView` with no extras or explanations.
- [ ] Run `bun run board:test` and `bun run board:typecheck`. Commit the matcher and its cases.

## Task 4. Let a search temporarily expand groups

**Files at repo root** — `packages/tui-kit/src/recipes/Panel/Panel.tsx` and `Panel.test.tsx` alongside it. The current Panel always reads and writes a storage key.

**Interface** — Allow `storageKey?: string | null`. Omission retains the default. Explicit null starts expanded and keeps manual toggles in memory only.

- [ ] In the existing browser test, seed a folded group, switch to null, toggle it and restore the original key. Assert the original group is folded again, storage is unchanged and null creates no new key. Run `bun run tui-kit:test` and confirm the new case fails.
- [ ] Branch in Panel’s mount effect and toggle handler for null. Retain the existing button, accessibility attributes and default persistence behavior. No generated CSS or theme changes.
- [ ] Run `bun run tui-kit:test` and `bun run tui-kit:build` from the root. Commit the backward-compatible Panel change.

## Task 5. Integrate the field, list and actions

**Files** — Create `src/client/board/BoardSearch.tsx` and `src/client/board/__tests__/board-search-dom.test.tsx`. Modify `Board.tsx`, `RowView.tsx` and `queue-key.ts` in `src/client/board/`, plus `src/style.css`. Follow `gate-deep-link-dom.test.tsx` for an actual Board render.

**Interface** — `BoardSearch` takes `query: string`, `onChange: (value: string) => void`, `result: SearchResult`, `total: number`, `scopeKey: string` and `forge: ForgeKind`. Give `RowView` an optional `matches?: ReadonlyMap<BoardMRWithReview, RowMatch>`.

- [ ] Test `/`, Escape twice, Clear, Enter, focus retention, composition, editors and open layers. Verify `g` still opens the queue outside the field. Assert typing leaves fetch count, URL and saved preferences unchanged.
- [ ] Render two projects, a folded group, a stack, a selected row, an open gate and a row outside every configured tab. Assert the example count, matching child alone, no duplicate keys, stable pre-search counters and a ticket explanation only when needed. Verify the elsewhere disclosure opens forge links and closes on scope changes.
- [ ] Assert zero hits show “No matches in this view”, retain existing alarms, show “0 in view” for hidden selections and leave the gate reachable. Check summary targets versus explicit selection targets with mocked requests. Simulate a scoped refresh and a full refresh while typing. Clear and verify previous folds and picks. Run `bun run board:test` and confirm missing field failures.
- [ ] Keep raw query state in `Board` outside `ViewState`. Share the bare-board shortcut guard from `queue-key.ts`. Render tui-kit `TextField` with `inputRef`, `role="searchbox"`, an accessible label, Clear and a polite count above the tab or selection band. Hide the count for a blank query. Collapse the disclosure on query or scope changes using a scope key derived from tab, member and active Show picks. Use `aria-expanded` and the row’s own forge link with `target="_blank"` and `rel="noopener noreferrer"`.
- [ ] Within `boardView`, keep the pre-search rows for `turnSummary` and the denominator. Pass `searchRows(mrs, preSearchRows, query).rows` to `arrangeGroups` and the existing in-view calculations. Include the query in memo dependencies. Retain the complete `mrs` for selection and hidden decisions. Keep existing tab changes, filters and deep links intact.
- [ ] Use null Panel storage during search and the original key on clear. Reset temporary folds when the trimmed query changes while keeping open editors mounted. Pass matches to grouped and subgrouped rows. Use `highlight.tsx` to mark matching text in both the list and the extra results. Test multiple terms, repetitions, overlapping words, mixed case, punctuation, ID prefixes, pasted links and clearing. Use web URL keys for rows and stack roots, with a repository plus number fallback. Put the existing Linear logo and the matching ticket title on a separate line below the MR title. For long titles, center the excerpt on the matching term and keep the full text accessible. Let the row grow for this line while keeping the link, status and controls visible.
- [ ] Run `bun run board:typecheck` and `bun run board:test`. Commit after the DOM cases and existing queue, selection and deep-link tests pass.

## Task 6. Check the finished interaction

**Files** — Update `README.md`, `tests/fixture/data.json`, `tests/capture.ts` and the intentional changes under `tests/baselines/`.

- [ ] Add an invented title-only match and a long title. Capture the active search and empty state at 1280px. Document shortcuts, scope, number matching and best-effort local ticket titles.
- [ ] From the root run `bun run board:build`, `bun run board:typecheck` and `bun run board:test`. All must pass. Use source and fixture mode for browser checks.
- [ ] In `apps/board`, run `bun run capture` then `bun run capture:compare`. Inspect the expected header differences and new captures. Resolve unrelated differences before running `bun run capture:baseline`. Repeat capture and compare and require a clean result.
- [ ] Use an unused raw localhost port with `BOARD_FIXTURE` and `PORT` to inspect both themes at 375px and 719px. Verify a long title remains understandable, Clear and the elsewhere control work by touch, the drawer remains reachable and no status line is clipped. Check GitHub wording with `tests/fixture-github`. Stop only the fixture started for this check.
- [ ] Review `git diff --check`, the changed baselines and the docs. Commit the verified fixtures, captures and help text.
