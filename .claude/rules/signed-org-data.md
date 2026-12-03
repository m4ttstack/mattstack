---
paths:
  - "lib/team/signing/**"
  - "lib/team/publish.ts"
  - "lib/team/invite.ts"
  - "lib/team/org-pull.ts"
  - "lib/daemon/home-snapshot.ts"
  - "lib/daemon/team-signing.ts"
  - "lib/skills/sync.ts"
  - "commands/team-review.ts"
  - "commands/team-keys.ts"
  - "commands/team-recover.ts"
  - "commands/team-adopt.ts"
  - "lib/team/recover.ts"
  - "lib/team/adopt.ts"
  - "lib/team/create.ts"
  - "lib/team/trial-branch.ts"
  - "lib/team/signed-conversion.ts"
  - "scripts/move-to-signed-data.ts"
  - "apps/console/src/shared/settings-sync.ts"
---

# Signed org data: writes and sync

Read `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` before
changing any of this.

## The two choke points

On an org whose history carries a layout 6 marker (`signedFromHistory` in
`lib/team/signing/checked-pull.ts`), rt commits in the clone only through
`commitSigned` and moves it only through `checkedPull`. Verbs reach them
through `commitInOrg`, `commitInOrgWhole` and `pullOrg`
(`lib/team/signing/org-writes.ts`), which take an `OrgSigning` seam (signer
and live checks); tests pass one and never reach the real keychain. On an
unsigned org both are plain git. `lib/__tests__/no-unsigned-org-commits.test.ts`
lists every other module that runs commit, pull, rebase, merge, cherry-pick,
reset, commit-tree, update-ref or checkout -B, with its count and why it
never touches an org clone, so a new site fails it.

## What holds a pull

Only a check that throws, a Mac with no trust record, or a rewound scope
holds the whole pull: nothing moves. A tampered, stale-signer, can't-bridge,
unverifiable or waiting scope still integrates: it serves its accepted copy,
writes into it hold, and the pull lists it in `scopesHeld`.

## Local commits

A clone with commits of its own is stripped (its manifests set aside),
rebased and re-signed as one commit (`stripRebaseResign`). Uncommitted work
is kept under `refs/mattstack/kept-work/<sha>`, never the shared stash list,
and put back with its index. A held scope's content stays staged, out of the
commit, and the push waits (`pushWaits`). Commits ahead of the tip that came
from the remote (reachable from the record's mark or the tracking ref's
reflog) are left behind and never re-signed (`leaveFetchedBehind`). A commit
nobody signed, such as a hand rebase, is re-signed by the next checked pull;
`rt team publish` refuses it and names `rt team pull`, as the invite's clash
remedy does on a signed org.

Undoing an rt commit after a failed push takes back the local link it
recorded too (`forgetUndoneSign`). A verb whose commit must land whole uses
`commitInOrgWhole`, which takes back a partial commit when a scope held.

## Owners

An owner's daemon puts a tampered scope back (`revertScope`, from the settle
step in `lib/daemon/team-signing.ts`, only onto a HEAD that holds origin's
tip) and restores rewritten history (`restoreRewound`; a stopped restore is
remembered by mark and tip). A change signed by someone who lost access
waits for `rt team review <scope> --keep` or `--put-back`; a second decision
before the push is refused, so the chain never forks. Notices
(`lib/team/signing/notices.ts`) go only to the scope's owners and the org's
admins and owners, once per event, and a new event for the same scope and
kind waits out the hour.

## Status and keys

`rt team status --json` and its `--sync` half carry `signing`: null on an
unsigned org, absent when unreadable, else `anchored`, the held scopes (with
reason, since, by, files and what clears them) and `pushWaitsOn`. The
console's `TeamStatusJson` mirrors it, and `adminSecrets` stays the full
envelope's last key. A key register or reset signs the person's own key
directory entry (`selfServiceKeyLink`), and a reset re-signs what the old
key signed.

## Signing an org into being

Create, the layout 6 conversion and `rt team recover` sign every scope at
once through `lib/team/signing/sign-all.ts` (`signAllScopes`, then
`commitSignedState`), and the Mac that signs writes its own trust record in
the same step (`recordSignedOrigin`); every other Mac starts from a
conversion bootstrap (`bootstrap.ts`) or an anchor. A new trial on a signed
org re-signs every scope for its own name, chained on the data branch's
accepted links, and keeps a record of its own; a trial is never merged on
the forge. `rt team adopt` (terminal only, owners) settles forks and merges
the walk left undecided.
