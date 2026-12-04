# Org changes in every team's Changes tab

## Intent

An org-level change (an org base pack, org settings, org scripts) affects
every team, so anyone reading a team pack's Changes tab in the console must
see it there. Today the tab shows an org change only when the team binds
the edited base fill to a slot; an edit to a base attachment the team reads
through `{{pack.path:...}}` (such as `assured-base/attachments/review-common`)
does not appear at all.

## Goals

- A team pack inside an org clone lists every commit that touches its org's
  `org/` folder, beside its own commits, in `/api/skills/history`.
- `/api/skills/diff` for such a pack includes those org hunks after the
  pack's own.
- Org commits and files are visibly org, never mistaken for team edits:
  an `org` tag on the commit row and an `org` group in the Changes tree.
- Changes under `org/secrets/` and `org/admin-secrets/` appear as a changed
  file with no diff content.

## Non-goals

- A separate org-level history page.
- Working out which org files a given team actually reads (approach B).
- Any change to rt.

## Anti-goals

- Secret values ever reaching the page or the API response.
- An org change shown under a team path, so it reads as the team's own edit.
- The pack's own history failing because the org scope could not be read.

## Approaches

- **A. The whole `org/` folder joins every team pack's scope (picked).** The
  history and diff routes add the org folder to the pack's pathspecs.
  Matches "org changes affect every team"; console-only.
- **B. Only the org files the team reads.** Follows `pack.path` links and
  includes as well as bindings. Needs rt's composition to report those
  links, and hides org changes Matt wants everyone to see. Dropped.
- **C. A separate org page.** Fails "anyone looking at this page". Dropped.

## Design

- **Scope.** For a pack whose dir sits under an org clone
  (`<repo>/mattstack/teams/<team>/plugin`, with `<repo>/mattstack/org/`
  beside `teams/`), add the `org/` folder as a `:(top,literal)` pathspec in
  both routes. The bound-fill base scopes stay as they are (they already
  sit under `org/packs/<base>/`, so they dedupe into the org scope). A pack
  with no org folder beside it (the mattstack pack, a pack outside an org)
  gets no org scope and behaves exactly as today.
- **Coordinates.** Paths under `org/packs/<base>/` keep the existing
  `base:<base>/<path>` coordinate. Other org paths take a new
  `org:<path>` coordinate (`org:settings.org.jsonc`, `org:scripts/...`).
- **Secrets.** The diff route passes `:(exclude)` pathspecs for
  `org/secrets/` and `org/admin-secrets/` to the content diff, and lists
  each changed secret file with a "content hidden" marker instead of hunks.
  The history route still lists those commits and file names.
- **Failure.** If the org scope cannot be resolved or its diff fails, the
  route answers with the pack's own history or diff, as base scopes do now.
- **Client.** `PackHistory.tsx` tags a commit `org` when any of its files is
  a `base:` or `org:` coordinate; the Changes tree groups those files under
  an `org` heading. (`layerLabel.ts` is untouched: a prop layer is never
  an `org:` path.)
- **Verb and file filters.** A history request filtered to a verb or to
  explicit files keeps today's narrowing; only the unfiltered pack view
  widens to `org/`.

## Left to the builder

- Exact tag and group styling, matching the existing row chips.
- Whether `versionOnly` folding treats an org-only version bump as
  version-only (follow the existing rule).
- Tests: server route tests for the org scope, the secret exclusion and the
  no-org-folder case; a `PackHistory` test for the tag and group; a
  rendered check of the tab in both colour schemes.
