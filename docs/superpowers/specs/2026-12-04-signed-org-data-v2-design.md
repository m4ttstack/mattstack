# Signed org data v2: design

Status: approved by the security advisor on 2026-12-04, as the design the
plans are written from. Three review rounds (R51 to R54) approved commit
7731887eda. The pull request's review then brought the changes of R55
(4.1), and the approval moved to commit e7bb296935 (R56).
Step 6 of the whole-system review of mattstack's signed org data.

The approval covers the design. It approves no code and no conversion: the
gate before any org converts stands (section 9, plan 9).

This is the design the rebuild implements. It turns the review's findings
into one design and a list of plans. It does not repeat its sources: where it
says "as written", the cited section is the design, and a plan is written
from it. Where it changes or completes a source, the change is spelled out
here, and this document wins.

Nothing in this document changes production code.

## Inputs

All six are in this pull request. The security advisor approved each, the
blind design outside its key area.

| Short name | Document | What it gives |
|---|---|---|
| TM | `2026-12-03-signed-org-data-threat-model.md` | Guarantees G1 to G67, anchors T1 to T7, limits. Updated in this PR with the recovery key rulings and with the changes of R52 and R53. |
| R | `2026-12-03-signed-org-data-security-rulings.md` | Rulings R1 to R56. Binding. R51 to R56 are the review of this document. |
| BD | `2026-12-03-signed-org-data-blind-design.md` | The design written from the threat model alone, revision 6. Approved outside the key area. Findings 44 to 49 are open in its section 11. |
| CMP | `2026-12-03-signed-org-data-design-comparison.md` | The build against BD: a verdict per area, constraints J1 to J7, and 24 fixes with proofs. |
| AR | `2026-12-03-signed-org-data-attack-review.md` | Findings AR-1 to AR-14, each with a test that fails today. The tests are under `lib/team/signing/__tests__/`. |
| GF | `../research/2026-12-03-gittuf-fit.md` | Do not adopt gittuf. Borrow its signed linear log, and pin the first root and walk forward. |

"The build" and "v1" mean the signing code on `main` at `a0e45dec4d` (PRs
#1306, #1307, #1309, #1310, #1316 and #1317). It is in no release.

## Decisions this design rests on

Matt, 2026-12-04:

- Spec first, then several plans run one after another (section 12).
- AR-1 and AR-2 are live on `main`. They are fixed as part of the rebuild.
  There is no separate hotfix and no release is held for them.
- The review documents land in the same pull request as this spec.
- R8: a removal shows the removed person's last changes and asks keep or put
  back.
- R38: every role holder keeps a printed recovery key. It outranks that
  person's Mac keys and takes the forge out of the tie. Code and only Mac
  both lost: a reclaim, under R44.
- GitLab is first class. It gets an OAuth sign-in like GitHub's device flow.
- Recovery always starts by ending the lost Mac's forge sign-in and key.
- rt checks the person's own two-factor setting on the forge at sign-in and
  warns.
- No SMS and no mattstack server.

Matt, relayed by the shepherd, 2026-12-04:

- R49: a role holder's Mac signs nothing else under their role until their
  recovery key is saved (5.7).
- R50: GitLab means gitlab.com. Self-managed GitLab hosts are a non-goal,
  and their pasted-token sign-in stays as it is (6.1, 11.2).
- The attack tests keep their shared helper, `attack-kit.ts`.

Asked of Matt by the security advisor (R52), not yet answered:

- Whether an author's own edit may reach their own tools about ten seconds
  later than today (3.2). The advisor recommends yes, and this document
  assumes yes.
- Whether a release before plan 9 should create signed orgs at all. The
  advisor recommends no. Section 10 says what each answer means.

## How to read it

Section 1 is the design on one page. Section 2 lists every place this
document says something its sources do not. Section 3 is the architecture.
Section 4 goes area by area: what is kept, refactored or rebuilt. Section 5
is the key area, complete. Section 6 is sign-in and losing a Mac. Sections 7
and 8 map every fix and every attack finding to what closes it and to its
proof. Section 9 is the proofs on real forge accounts. Section 10 moves
existing orgs. Section 11 is limits and non-goals. Section 12 is the plans.
Section 13 lists what I ask the advisor to look at first.

## 1. The design on one page

1. **v2 is the blind design.** BD is adopted section by section (3.1). The
   build's chain over git history is removed, not patched (CMP 3.2, 3.4,
   3.6).
2. **One signed log per line.** Order is position in one chain. Git
   history, merge shapes, the forge's push record and usernames decide
   nothing (BD 3.2, GF).
3. **Readers take the accepted store and nothing else.** No reader ever
   opens the clone. That closes AR-1 (3.2, 4.2).
4. **A Mac signs intents, never a folder a fetch writes to.** That closes
   AR-2 (4.8).
5. **People are forge account ids.** A username is display only (BD 4.1).
6. **Three things outside the repository vouch.** The forge's key listing,
   a repo admin's voucher, and an invitation signed by an admin (BD 3.1).
   The voucher has a form for every forge shape, and members can read it
   (BD 6.2).
7. **Verdicts come from the log.** A key that registers itself is the one
   thing that needs a forge answer, and the first settlement in the log
   decides it for every Mac (BD 5.3).
8. **Every role holder keeps a recovery key off the Mac.** It can end any
   of their Mac keys, and disown one from a point in the log (BD 4.6, 5.3).
   This document closes what was open there (section 5):
   - a choice between histories and a format change need the author's
     recovery key, and an author whose standing nobody's code can withdraw;
   - a root, reclaim or re-root must leave an org owner who can sign;
   - push access alone cannot hold a re-root back;
   - what a re-root makes final is shown before it is signed and before it
     is vouched for.
9. **Losing a Mac starts at the forge.** Every credential the lost Mac
   holds is ended there first, then its key in the log (6.4). gitlab.com
   signs in through OAuth, as GitHub does (6.2).
10. **No org converts, and no new org is signed, on v2** until fixes 1 to 5
    are proven, the key area's must-holds are proven, and the forge facts
    are proven on real test accounts (section 9, plan 9).
11. **Orgs the build has signed convert like unsigned ones.** Nothing a v1
    chain says is trusted (section 10).

## 2. Where this document goes beyond its sources

| # | What | Where | Why it is here |
|---|---|---|---|
| 1 | The `own` proof and the two folds for `resolve` and `migrate` | 5.2 | Findings 44 and 48, R22 as R47 amended it |
| 2 | A root, reclaim or re-root must record a usable Mac key for an org owner | 5.3 | Finding 45 |
| 3 | A re-root and a reclaim reject waiting registrations, may land later where the state they carry has not changed, and their voucher binds the body, not the position | 5.4 | Finding 46. Replaces choice 6 of R48 (R52) |
| 4 | The list of what a re-root makes final | 5.5 | Finding 47 |
| 5 | The disown list is dated by this Mac and the forge. A delisted recovery key is put back | 5.6 | Finding 49 |
| 6 | No signing under a role before the recovery key is saved | 5.7 | Shepherd's gate |
| 7 | The accepted store, a pin repository for packs, a generated authority view, a named merger | 3.2 | CMP constraints J1 to J7, which BD could not know |
| 8 | gitlab.com OAuth, the two-factor warning, the forge-first order for a lost Mac and the three places it names, ten more forge facts | 6 | Matt's rulings, R51 |
| 9 | Orgs signed by the build | 10 | CMP section 1, last paragraph |
| 10 | The recovery key guarantee is G67 in TM. BD calls it R38 | TM | BD was written before it had a number |
| 11 | In a form A shape `signed_seen` is set by a vouched entry found in a log, not by a value alone, and a value once read is remembered. Undoing a voucher never overwrites another | 4.1 | Review of the pull request, R55, R56 |

## 3. Architecture

### 3.1 The shape, adopted

These sections of BD are the design, as written, except where sections 3.2
to 6 of this document say otherwise.

| BD | Subject |
|---|---|
| 3.1 to 3.3 | What a Mac trusts, a line's tree, the components on a Mac |
| 4.1 | Account, key, home, org id, line, unit, entry digest |
| 4.2 | The entry: three lines, RFC 8785 payload, sshsig, frozen envelope |
| 4.3 | Entry kinds, the re-root (changed by 5.2 to 5.5 here) |
| 4.4 | Authority state, typed operations, role tests |
| 4.5 | Unit state, content digest, plain files only, partial clone |
| 4.6 | Key records, bases, attest, remove and cascade, the recovery key, freeze |
| 4.7 to 4.9 | Vouchers, invitation anchors, saved trust |
| 4.10 | Bounds, the path grammar, the case-folding rule |
| 5.1, 5.2 | Live checks, the fold |
| 5.3 | Registrations, P1 to P3, rules 1 to 4, the disown (changed by 5.2 and 5.8 here) |
| 5.4 to 5.8 | Holds, accepting content, lost history, staying current, format |
| 6.1 to 6.3 | Routes to trust, the voucher by shape, rotation |
| 6.4 | Forge facts (added to in 6.6 here) |
| 7.1 to 7.9 | Intents, publish and replay, guardian, restore, competing histories, journal, notices, the ceremony |
| 8.1 to 8.14 | Every flow, with its refusals |
| 9, 10 | Traceability and limits |

GF's two borrowings are both in that shape: the log is a signed linear
record verified relative to the last verified state (BD 4.2, 5.2), and a
Mac that starts from nothing pins a vouched root and walks forward (BD 8.7).
GF's verdict stands: the tool itself is not adopted.

### 3.2 Fitting the build's constraints

BD was written blind. CMP section 4 lists seven things the build knows that
it does not. Each is a constraint v2 keeps.

| # | Constraint | In v2 |
|---|---|---|
| J1 | A pack installs from a git branch or tag name, never a bare commit, and a directory source is read live from its folder | The accepted store is plain folders, one per line and unit, swapped whole (BD 3.3). Beside it sits a **pin repository**: a local git repository that this Mac alone writes and nothing is ever fetched into. Each time a unit is accepted, the Mac commits that unit's accepted files there and moves the tag `mattstack/accepted/<unit>`. A pack source names that repository and tag. Nothing fetched can shadow the tag, because nothing is fetched there. Packs follow the live line only, never a trial. A directory source reads the unit's folder in the accepted store. |
| J2 | Several processes write saved trust on one Mac | One lock across processes, and a fold whose starting state another writer replaced is thrown away and run again. The build's lock and durable write are kept (`withTrustLock`, `writeFileDurably`). |
| J3 | Unconverted orgs share every reader | Readers of roles, roster and team list go through one seam. On an unsigned org it reads the org store in the clone, as today. On a signed org it reads a **generated view**: the same shape, written into the accepted store by the fold from the authority state. Authority is never read from a file in the tree (BD 4.4). |
| J4, J4b | What "listed" and "has push access" mean on each forge | The build's reading is kept and becomes the live checks of BD 5.1, keyed by account id: GitLab usage types `signing` and `auth_and_signing`, expired keys dropped, GitHub's 404 read as "could not check" where the scope is missing, GitHub custom roles judged by permission flags, a GitLab member must be active, a personal namespace's owner is taken from the project object. |
| J5 | An unsigned pointer on `main` names the data branch | Only a Mac with no saved trust reads the pointer, to find where to look. What it finds must then pass the voucher or an anchor. A Mac with saved trust keeps the ref of its line there and never follows the pointer (fix 12). |
| J6 | Two people's edits to one text file merge by git | The merger BD 7.2 leaves unnamed is git's three-way file merge, run on the intent's base, the intent's bytes and the new accepted bytes. A conflict, or a file that is not text, stops that one intent and asks its author. |
| J7 | The stash is shared | The workspace is not a git checkout (BD 7.1), so nothing is ever stashed or parked under a ref. Captured edits live in the outbox. Uncaptured edits stay in the workspace. |

Two consequences a person would notice, stated plainly:

- **The author's own edit reaches their own tools after capture.** Today a
  file edited in the org clone is read at once. In v2 every consumer reads
  the accepted store plus this Mac's own outbox, so an edit is acted on once
  it is captured: after ten quiet seconds (BD 7.1). Capture runs from a file
  watcher as well as on each sync, so the wait is about ten seconds, not a
  sync interval.
- **The folder people edit keeps its place, with one subfolder per unit.**
  The workspace takes the path the clone's working tree has today. Inside
  it each unit the user has authority over has its own subfolder, as BD 7.1
  and 4.10 say, and no unit's subfolder is inside another's (4.2, rule 4).
  Today a team's folder sits inside the org's, so some files move by one
  folder: plan 5 names the subfolders and says which. The transport clone
  moves somewhere private. A unit the user has no authority over is not in
  the workspace and is read through the reader seam.

### 3.3 Signed and unsigned orgs side by side

An unsigned org keeps today's model: a clone with a checkout, plain commits,
and no verification. v2 changes nothing there. What decides which model a
Mac uses for an org is saved trust and `signed_seen` (BD 4.9, 8.7), never
the layout marker and never a file at the fetched tip.

### 3.4 What stays and what goes in the code

This follows CMP section 8, item 7, and accounts for every file of the
build's signing code. Behaviour marked "kept" keeps its tests. Plan 9
accepts on these lists.

**Under `lib/team/signing/`, kept.** Each is adapted to account ids and to
units, and keeps its job.

| File | Job in v2 |
|---|---|
| `forge-call.ts`, `forge-keys.ts`, `forge-permission.ts` | The live checks of BD 5.1, by account id (J4) |
| `sshsig.ts`, `keychain-key.ts` | Signatures and the Mac's key |
| `status.ts`, `notices.ts` | Hold reporting and notices (BD 5.4, 7.8) |
| `git.ts` | Reads git objects, for the verifier |
| `git-run.ts` | Git that writes with no hooks and no checkout, for the publisher and the pin repository |
| `marker-lock.ts` | The lock under saved trust (J2) |
| `org-state.ts` | Reads files at a commit, for the conversion's review and for unsigned orgs. Never for a verdict on a signed org |

**Under `lib/team/signing/`, kept in part.**

| File | Kept | Goes |
|---|---|---|
| `authority.ts` | Who may sign what: the logic of `orgLinkRefusal` and `teamLinkRefusal`, as the role tests of BD 4.4 | `keyChangeRefusal`, `classifyOrgLink` |
| `trust-store.ts` | `withTrustLock`, the durable write, the pin tag name | The v1 record, the scope copies and the pin sync. Saved trust (BD 4.9) and the accepted store replace them |
| `canonical.ts` | `sha256Hex`. `canonicalBytes` only if plan 2 shows it gives RFC 8785 bytes on the RFC's test vectors | Otherwise `canonicalBytes` |
| `types.ts` | The username pattern, where a typed username is resolved to an account id | The v1 record types |
| `forge-push-record.ts` | Naming a publisher in a notice, and dating an entry in the disown list (5.6) | Every use as a source of verdicts |

**Under `lib/team/signing/`, removed.**

| File | Replaced by |
|---|---|
| `walk.ts`, `line.ts`, `generation.ts`, `manifest.ts`, `scopes.ts`, `sign-scope.ts`, `sign-all.ts` | The log and the fold |
| `key-links.ts` | Typed key operations (BD 4.4, 4.6) |
| `live-checks.ts` | The live checks by account id (plan 1) |
| `anchor.ts`, `bootstrap.ts`, `root-pin.ts`, `check-org.ts` | Invitation anchors, the voucher, the verifier's one entry point |
| `restore.ts`, `revert.ts` | The guardian |
| `checked-pull.ts`, `commit-signed.ts`, `resign-rebase.ts`, `org-writes.ts` | The verifier, intents and the publisher |

**Outside that folder.**

| File | In v2 |
|---|---|
| `lib/daemon/team-signing.ts` | Rewritten. The daemon's round is fetch, fold, guardian, capture, publish |
| `lib/team/signed-conversion.ts`, `scripts/move-to-signed-data.ts` | The review step is kept (BD 8.6 steps 2, 3 and 7). What is written, and what vouches, is rebuilt |
| `lib/team/recover.ts`, `commands/team-recover.ts` | Rewritten as the reclaim (BD 8.8) |
| `lib/team/adopt.ts`, `commands/team-adopt.ts` | Removed. The owner's choice is a `resolve` through the ceremony (BD 7.6, 5.2 here) |
| `lib/team/pin-root.ts`, `commands/team-pin-root.ts` | Removed, with the verb |
| `commands/team-anchor.ts` | Rewritten onto invitation anchors, the start from the root and the ceremony |
| `commands/team-keys.ts` | Rewritten onto typed key operations, the recovery key and the lost Mac flows |
| `commands/team-review.ts` | Kept: keep or put back, through the guardian |
| `packages/rt-client/src/settings/trust-serve.ts` | The tree mode is removed. It serves the accepted store |
| `packages/rt-client/src/settings/trust-paths.ts`, `signed-org.ts` | Kept, with v2's paths and names |
| The callers the signing rule file names: `lib/team/create.ts`, `publish.ts`, `invite.ts`, `org-pull.ts` and `trial-branch.ts`, `lib/daemon/home-snapshot.ts`, `lib/skills/sync.ts`, the console's `settings-sync.ts` | Keep their jobs. On a signed org they reach the data only through the reader seam, intents, the publisher and the verifier |
| The other files that import the signing folder today: `commands/team.ts`, `lib/setup/generated-marketplace.ts`, `lib/setup/intent.ts`, `lib/setup/validators/org-trust.ts`, and under `lib/team/`: `invite-crypto.ts`, `join.ts`, `members.ts`, `org-folder-move.ts`, `rename.ts` | The same. Plan 9's import test covers every importer, named here or not |

Two rules over the code stay. One publisher and one verifier are the only
doors to a signed org, with the test that nothing else commits to one. And
the team code readers are unchanged (BD 8.11).

The three behaviours CMP asked to keep in area 8 stay: lose the race, replay
your own work, sign again; text files merge by git; never the stash. Their
mechanism changes from a rebase of a checkout to a replay of intents,
because fix 2 needs a Mac that signs only its own intents (CMP 3.8, row 8.5).

## 4. Area by area

The eleven areas are CMP's. "Rebuilt" means the build's code for the area is
replaced. "Refactored" means its rules stay and move onto the log. "Kept"
means the behaviour and its tests stay.

### 4.1 Anchoring a fresh Mac: rebuilt

- **Design:** BD 4.7, 4.8, 6.1 to 6.3, 7.9 and 8.7. Four routes: origin, a
  signed invitation anchor, from the root by the voucher, and the one-time
  upgrade by the same voucher.
- **Kept:** a record that is there and cannot be read counts as present
  (CMP 1.10). A Mac that has seen the org signed never reads it as unsigned
  again (CMP 1.11). Sealed delivery of an invitation through the relay.
- **Rebuilt:** the anchor names and proves its issuer and is checked against
  the voucher (CMP 1.1, 1.2). The upgrade rests on the voucher alone
  (CMP 1.3). A recorded owner or admin regains trust from the root at a
  terminal (CMP 1.4). Every forge shape has a voucher a member can read
  (CMP 1.5). The four human-only decisions share one ceremony (CMP 1.6).
- **Changed against BD:** the voucher for a reclaim or a re-root binds the
  entry's body (5.4). Two more changes, both on the form A setting:
  1. **A value alone is not "seen signed", and a value once read is
     remembered.** BD 8.7 sets `signed_seen` as soon as the setting holds a
     value. A conversion writes the setting before it publishes, and clears
     it when the publish fails (BD 8.6, steps 9 and 10). A Mac that read
     the value in between would hold for good, with no signed org to take
     an anchor for. So in a form A shape:
     - `signed_seen` is set when the Mac finds the vouched entry in a tip's
       log. BD's rule for a setting the account may not read is unchanged.
     - A Mac that reads a value and does not find its entry saves that it
       read one, with the repository id it was read from. The mark is kept
       apart from saved trust, as `signed_seen` is. From then on the Mac
       loads nothing new, and uses up nothing.
     - That hold ends in two ways only. The Mac finds the vouched entry.
       Or the forge answers, for that same repository id, that the setting
       holds no value, and the Mac reads the org as unsigned, as it was.
     - A sync where the setting is unreadable, or could not be checked,
       keeps the hold. So a Mac that cannot reach the forge's API, while
       git still fetches a branch that someone put back to its unsigned
       state, loads nothing.
     - A Mac that found the vouched entry keeps `signed_seen`, and a
       missing value never clears it: that Mac never reads the org as
       unsigned again, whatever the setting holds later.

     Reading the org as unsigned again is not a downgrade. The Mac never
     saw a signed log, and an account below repo admin can neither set the
     value nor clear it (forge facts F1 and F2, proven for both in section
     9).
  2. **Undoing never overwrites another voucher.** A Mac that withdraws a
     voucher it wrote, for a conversion, reclaim or re-root that did not
     land (BD 7.7), reads the setting first. It puts back the earlier
     value, or clears the setting, only while the setting still holds the
     value it wrote. If the setting holds anything else, someone has
     vouched since: the Mac leaves it alone and says so. The forge offers
     no compare-and-set, so the read is made directly before the write.
     They are still two steps, and a second repo admin who vouches between
     them is overwritten. So a Mac that vouched checks, once its entry has
     landed, that the setting still covers the entry, and writes its value
     again if it does not.

### 4.2 The signed chain and its records: rebuilt

- **Design:** BD 3.2, 4.1 to 4.5, 4.9, 4.10, 5.2, 5.5, 5.6 and 5.8.
- **Kept:** content is read from git objects and checked against what was
  signed, never from a checkout (CMP 2.12). The pin tag for packs (J1). One
  writer at a time for saved trust (J2).
- **Rebuilt:** one log, account ids, an org id from a nonce and the
  repository id, trial lines named by random ids, one accepted store, an
  outbox apart from saved trust.
- **Four rules a plan must not lose:**
  1. No two listed teams have names equal after case folding, no two paths
     of one unit are equal after case folding, and each unit is written to
     its own folder in the accepted store (BD 4.4, 4.10). This is the
     case-variant route of AR-1 and AR-2.
  2. No reader, and no writer, opens the transport clone. Only the verifier
     does (BD 3.3).
  3. The format number comes from the authority state. The layout marker is
     a plain file of the org unit, raised for old releases, and never read
     for a verdict. The data branch comes from saved trust (J5).
  4. Each unit has its own folder in the accepted store, in the workspace
     and in the pin repository, and no unit's folder is inside another's.
     An org file at `teams/Widgets/x` is a file of the org unit (BD 4.5).
     It never lands in team `widgets`' folder, on any disk. Test, on a disk
     that folds case: such a file, signed by an admin, is in the org unit's
     folder only, and another admin's Mac captures nothing from it as a
     change to the team.

### 4.3 Roles and authority: refactored

- **Design:** BD 4.4.
- **Kept:** the three roles, "the admins are the org owners while none are
  named", authority judged from the state before a change, only an org
  owner changes the owners, team owners do not manage their team's members.
- **Refactored:** a change states its typed operations, and each operation
  has its own rule. Nothing is worked out by comparing two file states
  (CMP 3.2, 3.3). Readers see roles through the generated view (J3).

### 4.4 Keys and their confirmation: rebuilt

Section 5 of this document. It is the one area BD left open.

### 4.5 Conversion: the review kept, what vouches rebuilt

- **Design:** BD 8.6.
- **Kept:** the review of roles and files with who last changed each, the
  question at a terminal with no flag that answers it, the refusal when the
  tip moved during the review, and running only on the branch the pointer
  names (CMP 5.1, 5.6).
- **Rebuilt:** the voucher is in place before anything is published, and a
  converter who cannot produce it is stopped and told who can (CMP 5.2).
  Existing Macs accept exactly the entry the voucher covers (CMP 5.3). Only
  keys the product made are recorded (CMP 5.4). One journal covers a stop
  (CMP 5.5).
- **Added:** the conversion is run by an org owner whose Mac key it records
  (5.3), and that person's recovery key is made in the same ceremony.

### 4.6 Recovery and reclaim: rebuilt

- **Design:** BD 4.3 (`reclaim`), 6.2 (three verdicts), 8.8 with R44.
- **Kept:** the reclaiming Mac checks once, before it signs, that nobody
  who could still act has push access, and "could not check" refuses
  (CMP 6.8).
- **Rebuilt:** a reclaim is its own entry kind, judged by its voucher. A
  Mac that relied on it keeps it, a Mac that cannot tell holds, and none
  undoes it (CMP 6.1). With no saved trust it keeps the data and the list
  of people, and no role or key but the new owners' (CMP 6.2). Nothing
  answers the question but a person at a terminal (CMP 6.3). It is open in
  every shape that has a voucher (CMP 6.4).
- **Changed against BD:** 5.3, 5.4 and 5.5 of this document apply to a
  reclaim.

### 4.7 Rollback and repair: refactored

- **Design:** BD 7.3 to 7.6 and 7.8.
- **Kept:** repair is a commit on top, history is never reset, only a Mac
  whose user holds the role repairs, and notices go to the people with
  authority, once per event, rate limited (CMP 7.1, 7.2).
- **Refactored:** lost history is the prefix rule and a byte-for-byte
  restore (BD 5.6, 7.5). The owner's choice between histories is a
  `resolve` entry that other Macs follow (BD 7.6), under 5.2 of this
  document.

### 4.8 Merging concurrent edits: refactored

- **Design:** BD 7.1 and 7.2.
- **Kept:** lose the race, replay your own work on the new tip, sign again,
  and the earlier signature never leaves the Mac. Git's three-way merge for
  text (J6). Never the stash (J7).
- **Refactored:** a change is an intent. Background capture makes one
  intent per unit from the workspace, which fetch never writes. A verb's
  change is one intent and lands whole. Merge commits are no longer judged,
  and the four guards against signing fetched content go, because there is
  no checkout for a fetch to write into (CMP 8.4, 8.5).
- **Added from R25:** a folder that cannot be read is never a deletion, and
  a missing folder or the loss of more than half a unit waits for a yes.

### 4.9 Holds: kept

- **Design:** BD 5.4.
- **Kept:** a held unit keeps serving its accepted content while other
  units update, and status says why, since when, who, which files and what
  clears it.
- **Changed with the other areas:** "can't bridge" goes (fix 6).
  `format-too-new` is raised only by an applied `migrate` (5.2). A reclaim
  or re-root a Mac cannot judge is `reclaim-cannot-tell`. Three reasons are
  new: an entry waiting on a registration, a unit a disown holds, and a
  review hold after a removal.

### 4.10 Team code settings: kept

BD 8.11. Team code is an ordinary change to a team's unit and runs from the
accepted store. It already refuses the tree mode. What it inherited from
other areas closes with them: fixes 2, 5 and 7.

### 4.11 Freshness: built new

BD 5.7 as written. `last_confirmed` is set when a fetch succeeds, the fold
reaches the tip and every live check it needed ran. Past 72 hours the Mac
warns and says for how long. Nothing is held and nothing expires (R1).

## 5. Keys

### 5.1 What is adopted

BD 4.6, 5.3, 8.4 and 8.5 are the design, with the seven choices R48
accepted:

- A key record says who added the key and on what basis: `root`,
  `voucher(V, Kv)` or `live(set)`.
- A removal by someone else cascades to every key added under the removed
  one. The key that reports a loss is spared by its own cascade (R27, R29).
- A registration is settled only in the log, by rules 1 to 4, and the first
  settlement in log order decides for every Mac (P1 to P3, G66).
- The recovery key can do to its person's record whatever a Mac key of
  theirs can, and can disown a Mac key from a position. No Mac key touches
  its own person's recovery key. No entry works against its own author.
- A handover between org owners ends with the successor's re-root.
- A freeze is a pause when the person's own key signs it and a block when
  someone else does (R31, R35).

**Every added key is checked against the forge, whoever signs (R17,
R40).** The product checks `listed` on the named person's account before it
signs any `key.add`, `key.attest` or `recovery.set`, before it records a key
in a root, reclaim or re-root, and again on a repo admin's Mac before that
Mac vouches. No Mac asks again later, because a verdict must not turn on
when a Mac looks (G66). What bounds someone who signs without asking is R21:
the key works only at the level of whoever vouched for it and only while
they hold their role and their vouching key, it gains nothing when its named
person is promoted, the log names who added it, and the named person's own
Mac tells them about any key in their record that the forge does not list.

### 5.2 Two entries need the code: `resolve` and `migrate`

Findings 44 and 48. R22 as R47 amended it allows a design to ask for the
recovery key before a choice between histories. v2 does, and asks the same
for a format change, because these are the two entries Macs cannot take
back.

**The `own` proof.** A `resolve` or `migrate` entry is signed with a Mac
key, like every entry that carries more than key changes. It also carries:

```
own = { key: <fingerprint of the author's recovery key>, signature }
```

`signature` is an sshsig by that recovery key, namespace
`mattstack-org-own-v1`, over the RFC 8785 bytes of
`{org, line, account, signer, pos, prev, body}`. `signer` is the fingerprint
of the Mac key that signs the entry. `body` is the SHA-256 of the entry's
payload without the `own` field. It says one thing: this entry, signed by
this Mac key of mine at this position, is mine. It carries no operation and
no unit state.

The proof names its entry and its position. Copied onto another entry, or
onto the same entry at another position, it does not verify.

The `own` field, its namespace and the bytes it signs are frozen with the
envelope for these two kinds, as BD 4.2 freezes "a `migrate` needs an
admin". So every release can check the proof on a `migrate` whose target
format it does not understand.

**The two folds.** The author of a `resolve` or `migrate` must hold their
role and their keys twice: as the log stands, and on a standing nobody's
recovery key can withdraw.

- The **ordinary fold** is the fold of BD 5.2 at the entry's position.
- The **stand-alone fold** starts at the newest `root`, `reclaim` or
  `reroot` at or below the entry. It leaves out every `change` entry signed
  with a Mac key of anyone but the author. Entries signed with a recovery
  key stay, and so do earlier `resolve` and `migrate` entries. An operation
  that cannot apply in that fold does nothing, as in the fold a disown
  makes (BD 5.3).
- Both folds take every registration that is unsettled at the entry's
  position as left out.
- In **each** fold the author must hold the role the entry needs, the
  signing Mac key must be on their record in good standing, and `own.key`
  must be their recovery key in good standing.

In plain words: the author's role and keys date from the newest root,
reclaim or re-root, or from what their own keys and other people's recovery
keys signed since. An org owner or admin who was named after it re-roots
first (BD 8.4), or asks someone who stands alone. And the code that proves
the choice is the one the log records now as well as the one that stands
alone: a recovery key that someone else removed, because it had been seen,
proves nothing, although the stand-alone fold by itself would still show
it.

**The rules.**

1. A `resolve` or `migrate` entry is applied only if it carries a valid
   `own` proof and passes in both folds, on top of every rule BD gives its
   kind. One that does not is not part of the log: it is stray, and the
   next publisher writes over it (BD 5.2).
2. It never waits. An entry of these kinds whose author's role or keys rest
   on a waiting registration fails in both folds. It is stray on every Mac,
   whatever the forge would say about the key, as a settlement that rests
   on a registration fails (BD 5.3, rule 2). So no Mac applies one that
   another Mac leaves waiting, and no rejection ever has to take one back.
   It costs nothing: the person has the code at hand, and a Mac key added
   under the code is not a registration.
3. A `migrate` that fails raises no format, so no Mac stops at it.
4. A Mac on the discarded side of a `resolve` judges the proof and both
   folds in **its own accepted state and history**, in addition to the four
   checks of BD 7.6. The recovery key it checks is the one its own state
   records for the author. Where the proof or a fold fails by its own
   records, it holds. It says that it carries on by itself once the history
   it accepted is back at the tip with a choice it can check, and that
   otherwise it needs a new anchor. In the attack this rule is for, the
   genuine side is the one that reads those words, so the first is the
   likely outcome and comes first.
5. A `resolve` or `migrate` is never left out or withdrawn by a disown, as
   in BD 5.3. That is now sound: the recovery key signed it, and nobody
   else's code could have withdrawn the author's standing.

**Who can choose is said ahead of time.** Status names, by this Mac's
records, who could choose between histories today. An org owner who could
not, because they do not stand alone or because their recovery key differs
between the two folds, is told so and offered a re-root now (BD 8.4). It
has to be ahead of time: once histories compete, a re-root cannot land.

**Why each part.** The proof stops the lost Mac key itself: whoever holds
it does not hold the code. The stand-alone fold stops the lost key acting
through someone it named: a helper made an org owner by the lost key has a
role that rests on that key's entry, which that fold leaves out, so the
helper's `resolve` or `migrate` fails on every Mac. The ordinary fold stops
a code that was removed or replaced for cause.

**What it costs.** Choosing between histories and changing the format each
ask one person for their recovery key, and only someone who stands alone
can do either. Both are rare, and both are decisions a person already makes
at a terminal. Who can make them is narrower than G43 said, and TM's G43,
G54 and G55 now say so (R52). A person whose recovery key someone else
removed, and who then set a new one, holds different codes in the two
folds, and can do neither until a re-root.

**What it does not cover.**

- A record with a Mac key and no recovery key is still open to whoever sets
  one first (BD 10.2, item 13).
- A new Mac that starts from the root. A Mac that had accepted the genuine
  history never follows one cut short: it holds as lost history. A Mac
  that starts from the root has nothing to compare with (O2). Whoever holds
  a lost Mac key and can push can cut the history short before the owner's
  code was last replaced, which the product offers after every use. The
  owner's new Mac then starts on a history that does not know the code in
  their hand. That takes the lost Mac key and push access, not the old
  code. 6.4 says what the owner sees and the ways on.

### 5.3 A root must leave an org owner who can sign

Finding 45. A `root`, `reclaim` or `reroot` entry is refused by the fold
unless, in the state it carries, at least one person who passes the org
owner test holds a Mac key in good standing at org owner level.

What follows for the flows:

- **Create.** The founder's key. Nothing changes.
- **Convert.** The conversion is run by an org owner, and records that
  person's Mac key. Where the org names no org owners, its admins are the
  org owners, so an admin runs it. Where it names org owners, an admin's
  conversion is refused before the review, and names who can run it.
- **Reclaim.** At least one new owner must have a Mac key the forge lists:
  the reclaimer names themselves, or names someone who has already run the
  product. Otherwise the reclaim is refused before the question, and says
  so.
- **Re-root.** Its author is an org owner with a Mac key that takes `root`
  basis, so it always passes.

### 5.4 A re-root that push access cannot hold back

Finding 46. BD made a re-root valid only where no registration is unsettled,
and bound its voucher to one position. Any account with push access can
publish a registration, so one pusher could send every re-root back. Three
changes close it. They apply to a reclaim as well, which has the same
weakness. Together they replace choice 6 of R48 (R52).

1. **It rejects what is waiting, and its author sees that first.** A
   re-root settles, as rejected, every registration that is unsettled at
   its position. Rules 1 to 3 of BD 5.3 apply to it as to any settlement:
   its author is an org owner, who may edit every key record, and its own
   signing key must rest on nothing unsettled. A reclaim carries the whole
   authority state and sits above every key (BD 8.8), so a registration it
   does not carry is gone the same way. The rejection is by rule, not by a
   list in the entry, so the entry's body does not change when another
   registration arrives. The state either carries is the fold with those
   registrations left out, after its own operations. That state is a
   function of the log, so it is the same on every Mac, which is what BD's
   precondition was for.

   Before building, the author's Mac keeps whatever its guardian may
   already keep (BD 7.3), so an honest colleague's new Mac is not dropped
   without need. Before the entry is signed, its author is shown every
   registration it will reject and what rests on each: the entries, and
   the roles, keys and units they changed on the Macs that applied them. A
   Mac whose registration is rejected this way registers again by itself.
2. **It may land later, where the state it carries has not changed.** The
   entry names `over`: the position and digest of the last entry its
   author's Mac had folded when it was built. It is valid at a later
   position when no entry between `over` and itself changes the state it
   carries. That is judged by the state, not by who signed, in the fold
   with every registration still waiting at its position left out. Each
   entry in between is then one of three things:
   - a registration;
   - an entry that fails in that fold, as everything does that a waiting
     registration's key signed, or that a key added under such a key
     signed;
   - an entry that applies there and leaves the authority state and every
     unit's content as they were.

   A rejection of a fake registration, and a restatement of the unit it
   held, are of the third kind. So honest Macs that repair with nobody
   asked (BD 7.3), the author's own included, do not send a re-root back.
   An entry that changes a role, a key, the roster, a team or a unit's
   content does, and the re-root is built again. That is right: such an
   entry is real work, and the re-root would state the org without it.
3. **Its voucher binds the body, not the position.** `body` is the SHA-256
   of the payload without `pos`, `prev` and `vouch`. It covers `over`, the
   operations, the whole state carried, every unit state and the keys
   named. In form B the statement, or the countersignature, is over
   `{org, home, body}`. In form A the setting holds `ms2.<body>`: 68
   characters, inside the limit of forge fact F4. A Mac that reads `ms2`
   looks in the tip's log for the newest `reclaim` or `reroot` whose body
   has that digest and whose signature is by a key the body names for its
   author. The root, and a voucher moved forward by hand (BD 8.14), keep
   `ms1.<pos>.<digest>`.

**While the setting names a body that is not in the log.** In form A the
setting holds `ms2.<body>` from the moment the repo admin vouches until the
entry lands. BD 6.2's rule for `ms1`, that a tip without the vouched entry
is not the genuine log, is not taken over for `ms2`. It would hold every
Mac for that time, and for good if the re-root were given up.

- A Mac with saved trust reads the setting only to judge a reclaim or
  re-root that it meets. A body that is not in the log changes nothing for
  it.
- A Mac that starts from the root, or upgrades, waits. It says that a
  re-root or reclaim is under way, and uses up nothing: its upgrade is
  still unused (G56).
- When a re-root or reclaim is given up, or its body changes, a repo
  admin's Mac puts back the earlier value, which it kept in its journal
  (BD 7.7), and only while the setting still holds the value it wrote for
  that entry (4.1). A voucher that someone else has written since is left
  alone. Status on both people's Macs names a voucher whose entry has not
  landed, and offers to finish or withdraw.

**Signing the same body again.** When the position is taken before the push
lands, the author's Mac signs the same body at the next position, but never
past a colleague it has not looked at. Before it signs again, it asks the
forge about each registration waiting there on an account that holds a
role.

- Where the forge says no for every one of them, it signs the same body
  again and pushes, with nobody asked: the person and the repo admin
  approved the body, and the body has not changed.
- Where the forge lists such a registration's key on that account, or
  cannot be asked, the Mac does not sign again by itself. Its guardian
  keeps the registration where it may, or the author is shown it, and the
  re-root is built, shown and vouched again.

This check belongs to the honest author's Mac, as the check before any
settlement does (BD 7.3). The fold's own rule stays a function of the log.

A role holder who registers again and again to hold a re-root back is
blocked by someone who may edit their record (BD 4.6). A registration made
under a block is rejected from the start, so it is not waiting.

When the body would change, it is built, shown and vouched again, as BD 7.7
says.

A voucher over a body is not a token that can be used later. The body names
`over`, and the entry stops being valid at the first entry after it that
changes the state.

What is left:

- Someone who pushes without pause can make any publisher lose the race for
  the ref, a re-root like any other entry. That is push access stopping
  work for as long as it keeps pushing, which the forge's owner ends, and
  it is no longer a person's ceremony repeated each time.
- A colleague whose new Mac registers a key the forge lists, while a
  re-root waits for its repo admin, sends it back once. That takes a role
  holder's forge account, not push access alone.
- A settled key that keeps changing a file sends a reclaim or re-root back
  each time. That takes a lost Mac key and push access. A repo admin is
  part of every reclaim and re-root, and ends that push access at the
  forge first.

### 5.5 What a re-root makes final is shown first

Finding 47. Everything at or before a re-root is final against every
recovery key. So before a re-root is signed, and before it is vouched for,
each of the two people is shown what that would close.

For each person P whose Mac keys signed anything since the newest root,
reclaim or re-root, the Mac folds again without what P's Mac keys signed
since then, as BD 5.3's finality test does. P is named from the log,
whatever the state now records. A person who has since been removed, and a
person whose recovery key has since been removed, are both listed: their
code still works against those entries, because a disown is judged without
them, and these are the people finding 47 is about. Every role, key, roster
row, team and unit state that differs between that fold and the state the
re-root carries is listed under P's name: "after this, P's recovery key
can no longer withdraw these".

- The author's Mac shows the list before it asks for the typed code.
- The repo admin's Mac builds the list itself, from the log, and never
  takes it from the request. If it cannot fetch and verify the log from the
  newest root, it refuses to vouch.
- An empty list is shown as empty.
- The same list is shown at every reclaim, from a Mac with saved trust or
  without, for the unit states and whatever else the reclaim keeps. Both
  walk the log, from saved trust or from the root (BD 8.8, step 2).

The people decide. Waiting costs nothing but time: a person who recognises
what is listed under their name need do nothing, and one who does not can
disown the key first.

### 5.6 The disown list, and a recovery key the forge no longer lists

Finding 49.

**(a) The list.** The person picks `from` once: a key is disowned once, and
the disown confirms what the key signed before it (R48, choice 3). So the
list they pick from:

- is in log order, never sorted by a date;
- dates each entry by when this Mac first folded it, which saved trust
  records per position, and by the forge's push record for the commit that
  brought it, where the forge can say. A new Mac has only the second. Where
  neither is known the date is blank and says so. The time an entry claims
  is never shown as its date;
- says, before the code is entered, that the choice cannot be moved earlier
  afterwards.

**(b) The listing.** A recovery key whose forge listing is gone can be
neither attested nor named in a re-root. On every sync a Mac compares its
user's recovery key with the forge's list. When the listing is missing it
asks the person: put it back, which needs only the public half the record
holds, or make a new code, which needs the old one or someone who may edit
their record (BD 8.5). It does not put it back without asking, because a
person may have taken a key off the forge on purpose.

### 5.7 No signing under a role before the recovery key is saved

A Mac whose user holds a role and whose record holds no recovery key signs
nothing under that role until one is saved. It may sign only what gets it
there: its own registration, and `recovery.set`. Reading and syncing go on.
Nobody else's Mac is blocked, and the fold does not refuse anything on this
ground: it is a rule of the honest product, and its purpose is to shorten
the time a record has an empty slot (BD 10.2, item 13).

This covers the guardian on that Mac too: it repairs and settles nothing
until the code is saved, and status says why.

### 5.8 When a change is final against a recovery key

BD 5.3's table, with one row added.

| Final when | Why |
|---|---|
| The entry is at or before the newest `root`, `reclaim` or `reroot` | A repo admin vouched for it, having been shown what it closes (5.5) |
| Someone whose own role and key rest on nothing that Mac key signed made the change, or made it again | Their entry is not withdrawn |
| The recovery key disowned the key from a later position | That confirmed what the key signed before it |
| The entry is a `resolve` or `migrate` | It carries its author's `own` proof and passed in both folds (5.2) |

### 5.9 The must-holds, checked

| Must hold | Met by | Proof (plan 3 unless named) |
|---|---|---|
| **44.** A Mac key alone cannot make a choice between histories its person's recovery key cannot undo. The person with the code is back in their role, code still on record, on every Mac that followed | 5.2: a Mac key alone cannot make the choice at all, and neither can a helper it named | None of these moves a Mac: a `resolve` signed with an org owner's Mac key and no `own` proof; one with a proof by a recovery key set on the fork; one by a helper the lost key named, with the helper's own proof; one by a colleague under whose name the lost key planted a key, after having that colleague's recovery key removed and set anew; one with a proof by a recovery key someone else had removed; one whose author's key rests on a waiting registration, whatever the forge says; one with a valid proof copied from another position. In each, a fork from before the code was set, and one from before a removal, leave every Mac on the genuine history, where the owner's disown then lands |
| **R22 as amended.** A choice signed with a Mac key alone must be undoable with the code, or the code is asked for first | 5.2 takes the second form | The same tests |
| **45.** No root, reclaim or re-root is accepted unless it leaves an org owner with a Mac key in good standing | 5.3 | A root, a reclaim and a re-root that record no org owner Mac key are each refused by the fold. The conversion and the reclaim refuse before the question (plan 8) |
| **46.** An account with push access alone cannot keep a re-root from landing | 5.4 | With a pusher that publishes a registration at every position, and two other role holders' Macs repairing with nobody asked, a re-root lands on one vouching. The same for a reclaim. An entry in between that changes a role, a key or a unit's content sends it back. A colleague's new Mac whose key the forge lists is shown to the author, not rejected unseen. Plan 3 injects the voucher's answer and counts the vouchings. Plan 8 repeats it with the real ceremony, once |
| **47.** Before a re-root is signed and before it is vouched for, each of the two people is shown every role, key and unit state in it that someone's recovery key could still withdraw | 5.5 | A helper named by one owner's Mac key yesterday is listed under that owner on the author's screen and on the repo admin's. So it is after the helper had that owner's recovery key removed, and after the owner was removed. The repo admin's Mac ignores a list in the request. It refuses when it cannot build one. A reclaim shows the list with saved trust and without (plans 7, 8) |
| **48.** An entry that only a lost key signed cannot keep every Mac from reading the disown of that key | 5.2 | A `migrate` to an unknown format signed with a lost Mac key, and one by a helper it named, are stray on every Mac, a release that does not know the target format included. No Mac stops, and the disown after them is read |
| **49a.** The list is in log order, dated by a Mac or the forge, and says the choice cannot be corrected | 5.6 | The list ignores an entry's own time. A new Mac shows the forge's date or none (plan 8) |
| **49b.** A Mac of its person puts the listing back, or tells them to make a new code | 5.6 | With the listing removed, the next sync asks. Put back, it can be attested again (plan 8) |
| **G67, change 4.** A Mac key cannot beat its own person's recovery key by acting first | BD 5.3, with 5.2 and 5.8 here | BD 5.3's table of known attacks, each as a test |

## 6. Sign-in and losing a Mac

### 6.1 Where signed org data is offered

On github.com and gitlab.com. An org on any other host stays unsigned: it
is created unsigned, a conversion there is refused with the reason, and its
sign-in is today's pasted token. Self-managed hosts are a non-goal (11.2).

### 6.2 Sign-in

- **GitHub.** The device flow the build has (`lib/setup/github-signin.ts`).
  It also asks for whatever scope forge fact F18 shows the two-factor check
  needs.
- **gitlab.com.** New: the OAuth device authorization grant (RFC 8628),
  against an application mattstack registers once on gitlab.com. The
  application is not confidential, so the product ships its id and holds no
  secret. It asks for the `api` scope, as the pasted token does today. The
  Mac keeps the access and refresh tokens in the keychain.
- **A Mac that holds a signing key signs in through the application, and
  rt uses nothing else there.** On both forges, a role holder's Mac in a
  signed org uses the device flow. rt's own forge calls on that Mac use
  only the application's token: never a `gh` or `glab` sign-in, which the
  build falls back to today (`lib/team/stored-forge-token.ts`), and never
  a pasted token. A pasted token that Mac held before is removed from rt's
  store when the person signs in, and the person is told to revoke it on
  the forge. A pasted token is still accepted for a member, who signs
  nothing, and for unsigned orgs.
- The reason is 6.4: the fewer credentials rt keeps on a Mac, the fewer
  there are to end when it is lost. It is not enough by itself. A Mac also
  holds credentials rt never made, and 6.4 names them.
- A sign-in as a different account than the Mac expects writes nothing
  (BD 8.5).

### 6.3 The two-factor check

After each sign-in, and again in status, rt reads the signed-in account's
own two-factor setting from the forge. When the forge says it is off, rt
warns: the forge account is what a signing key speaks for, and anyone who
can sign in to it can list a key. The warning blocks nothing. When the
forge cannot say, rt says nothing at sign-in and shows "could not check" in
status.

### 6.4 Losing a Mac: the forge first

Every flow for a lost Mac starts with the same steps at the forge, and only
then touches the log. This changes the order of BD 8.5's first flow, which
published first.

1. **End every credential the lost Mac holds.** A lost Mac holds more than
   the product's sign-in: usually the person's SSH keys, often a `gh` or
   `glab` sign-in, sometimes a pasted token. Any of them can push. On
   gitlab.com a token with the `api` scope, which `glab` and a pasted token
   both have, can also list a signing key (forge facts F20, K15). So rt
   names three places on the forge, with a link to each and what to do
   there:
   - **Authorized applications.** Revoke the product's authorization, and
     that of every other tool that was signed in on that Mac. Revoking the
     product's ends every token the application holds for the person, the
     lost Mac's included (F12, K7).
   - **Personal access tokens.** Revoke every token that Mac held.
   - **SSH keys.** Delete every key that Mac held.

   Under each, rt lists what the forge lets it read (F21, K16), and says
   what it cannot list.
2. **End the signing key.** The lost Mac's key is deleted from the forge
   account. rt does it once it is signed in: by the key's fingerprint from
   another Mac, and from a new Mac every key under the product's Mac title
   other than its own. The recovery key's listing is left alone.

Then the log, as BD 8.5 has it:

| The person has | Then |
|---|---|
| Another Mac | That Mac signs in again, lists its own key again if the forge dropped it with the authorization (F15, K10), and publishes the report: the lost key removed with cascade, a pause, keep or put back for each unit the lost key last signed, and an attest for other people's keys it had vouched for. With the recovery key the person can also disown the lost key from the first entry they did not sign. |
| No other Mac, and the recovery key | Sign in on a new Mac, regain trust (BD 8.7), pick the first entry they did not sign (5.6), enter the code. Entry 1, signed with the code: the disown, the new Mac's key, every other Mac key removed, a pause. Entry 2, signed with the new key: the rest of the report. |
| No other Mac, and no recovery key | Someone who may edit their record acts for them (BD 8.5). A sole org owner or admin reclaims the org (BD 8.8, R44). |

**When the code is not the one on record.** In the second row the new Mac
starts from the root, and may start on a history cut short before the
person's code was last replaced (5.2, O2). When the code entered is not the
recovery key on record, the Mac says so, says that the history it started
from may have been cut short, and names the ways on: an anchor from a role
holder whose Mac has saved trust, the earlier code if the person still has
it, or a reclaim.

**A pause or a block stays until all three places are confirmed.** The
freeze keeps colleagues' Macs from settling a key of that account with
nobody asked: a pause when the person's own key signed it, a block when
someone else did (BD 4.6). This section replaces BD 8.5's lift in every
flow, the one where an admin or org owner acts for the person included.

- No Mac lifts a pause or a block because a token was refused. A refused
  token shows that the product's sign-in is gone. It says nothing about
  SSH keys or other tokens.
- Either is lifted only when the person has confirmed each of the three
  places, one by one: on their own Mac, or through the person who acts for
  them, whose Mac shows the three places and records the person's answer
  to each.
- rt can see little of it: from another Mac it sees its own earlier token
  refused, and on a new Mac nothing. So it is the person's word (R48,
  choice 7). Until then rt says at every run that the account is paused or
  blocked and why, on the person's Macs and on the Mac of whoever blocked
  it.

**Why the forge first is safe.** Nothing gets worse than publishing first.
Each credential ended at the forge is ended sooner than it would have been.
What the lost Mac can still do until the removal lands in the log is what it
could do in the other order: push with whatever credential is still alive,
register a key where a live token of the person can list one, and sign with a
key that is delisted and still on the record. The first two are what the pause
or block is for. The last at worst makes colleagues' Macs hold what that key
signed last, as a departed author's work (G36), which is what the person
wants. BD 7.7's rule "publish the removal of a key before deleting it from the
forge" stays for a reset on the same Mac, where nothing is lost and a hold
would only be noise.

### 6.5 No SMS, no mattstack server

Sign-in talks to the forge and to nothing else. Signing, verifying and
recovery need the forge, the Mac and, for recovery, the printed code. No
code is ever sent to a phone or a mailbox, and no service that mattstack
runs holds a secret, a key or a copy of the log. The relay that carries an
invitation is transport only: a Mac trusts what the anchor's signature and
the voucher prove, never where the anchor came from (T3).

### 6.6 Forge facts this adds

BD 6.4 lists F1 to F17 and K1 to K10. These join them and are proven in the
same run (section 9).

| # | Fact | Used for |
|---|---|---|
| K11 | gitlab.com serves the device authorization grant to an application that is not confidential, with the `api` scope | 6.2 |
| K12 | A refresh token is refused once the person revokes the application, and how long an access token lives after that | 6.4, knowing the sign-in is gone |
| K13 | `GET /user` gives the signed-in account's two-factor setting under that token | 6.3 |
| K14 | A token from a new sign-in can delete a signing key that an earlier sign-in of the same application listed | 6.4, step 2 |
| F18 | `GET /user` gives the signed-in account's two-factor setting, and under which scope | 6.3 |
| F19 | The same as K14, on GitHub | 6.4, step 2 |
| F20, K15 | Which token scopes can list a signing key on an account, on each forge | 6.4, step 1: which credentials on a lost Mac can register a key |
| F21, K16 | Which of the three places a token of the product can list: authorized applications, personal access tokens, SSH keys | 6.4, step 1: what rt can show |

## 7. The 24 fixes

Numbers and wording are CMP section 7's. "Proof" is what CMP asks, plus
what this design adds. Where a proof names an AR test, section 8 says which.

### Critical

| # | Fix | Closed by | Proof | Plan |
|---|---|---|---|---|
| 1 | Readers take the working tree | 3.2 (J1, J3), 4.2 rules 1, 2 and 4 | AR-1's two tests pass on a disk that folds case, reader by reader: team settings, the pack skills list, the husk opt-in. With a file changed by hand in the workspace and in the clone, every reader returns the accepted content. A test over the code: no reader imports a path into the transport clone | 4 |
| 2 | A Mac signs bytes its user never wrote | 4.8, 4.2 rule 4, BD 7.1 and 7.2 | AR-2's three tests pass on a disk that folds case. A fetch writes nothing into the workspace. The publisher signs only journaled intents. A unit folder that cannot be read, or that lost most of its files, is not signed. With the workspace's base record missing or damaged, nothing is captured until it is rebuilt from accepted state. The test of 4.2's rule 4 | 5 |
| 3 | The upgrade can be captured or blocked | 4.1, BD 6.1 and 8.7 | AR-11's three tests pass. On real accounts: a write-role account cannot produce or change the voucher, and a read-only member's Mac reads it | 7, 1 |
| 4 | A self-registered key cannot be rejected, and nothing is settled | Section 5, BD 5.3 | CMP's three tests: both sides of P1, a settled rejection beats an unsettled acceptance, two keys only the forge vouches for cannot confirm each other. R36's scenario and R37's, end to end: with the recovery key the org is not lost, and without it the way back is a reclaim under R44. Two Macs that fold the same log a week apart, with a key delisted between, reach the same state. Every row of 5.9 | 3, 8 |

### High

| # | Fix | Closed by | Proof | Plan |
|---|---|---|---|---|
| 5 | Keys and roles follow usernames | BD 4.1, 5.1 | AR-8's test passes. On real accounts: rename a role holder, register the old name on a second account with a listed key, every Mac rejects an entry signed under it and the renamed person still signs. No forge call on the signing path takes a username as its key | 1, 2 |
| 6 | A link with no authority over a unit changes its verdict | BD 5.2, 5.3 rule 1 | AR-4's three tests pass | 2, 3 |
| 7 | A key enters a record with no forge answer and outlives its adder | 5.1, BD 4.6 | AR-5's tests and AR-6's test, in the form section 8 gives them. Removing the person who added a key ends it unless someone outside the chain attested it. A planted key gains nothing on promotion | 3 |
| 8 | A reclaim is judged again by every Mac | 4.6, BD 6.2 | AR-9's two tests pass. On real accounts: after a reclaim, remove the reclaimer's admin role, and give a former owner push access again. A Mac that accepted it keeps it, a Mac that meets it later holds without undoing it, and a second repo admin's voucher clears the hold. A reclaim no repo admin vouched for is never accepted | 7, 8 |
| 9 | A conversion publishes before it is vouched, and members have no root anchor | 4.5, BD 6.2 and 8.6 | A converter who cannot produce the voucher is stopped with nothing pushed, in each shape. Forge facts F1, F2, K1, K2 on real accounts | 7, 8, 1 |
| 10 | A reclaim with no saved trust keeps team owners, keys and encryption keys | 4.6, BD 8.8 step 5 | Roll back to a state that lists a removed team owner, reclaim from a Mac with no record: no team owner, no key but the new owners', secrets encrypted to nobody who was brought back | 8 |
| 11 | An anchor proves no issuer | 4.1, BD 4.8 | AR-10's test passes. An anchor from someone with no role in the state it fixes, one signed with a key the forge does not list, and one that disagrees with the voucher are each refused. The issuer is on screen before the question | 7 |
| 12 | A pushed marker stops every pull | 4.2 rule 3, J5, BD 5.8 | AR-12's two tests pass. A Mac with saved trust never switches branch because of an unsigned file | 2, 4, 6 |

### Medium

| # | Fix | Closed by | Proof | Plan |
|---|---|---|---|---|
| 13 | A removal vouches unseen | BD 8.4, the revocation routine (R8) | AR-7's test passes. With no answer nothing is signed again. A person's own reset still carries their work over unasked | 8 |
| 14 | A reclaim with no person present | BD 7.9 | No flag, environment variable or piped input answers any of the four decisions. Each needs a code typed back. None is in a tool list given to agents: a test over the command tree | 7 |
| 15 | A sole owner or admin locked out | BD 8.7 from the root, 6.4 here | Such a person, with their recovery key, regains trust from the root at a terminal, is shown roles and dates, and needs nobody else. AR-5's only-owner test passes | 7, 8 |
| 16 | No warning on stale state | 4.11 | With an injected clock, 72 hours of failed fetches warn and say for how long. A reachable network with a failing verification does not count as current. Nothing is held | 6 |
| 17 | Verdicts depend on the push record and on what a sign-in may read | BD 3.2, 5.3 (the two doubts) | AR-14's test passes. AR-13 is limit L13, kept: its test is ported in the form section 8 gives it. Two Macs given the same log and different forge answers reach the same state or hold. Neither accepts what the other rejects | 2 |
| 18 | An owner's choice between histories reaches no other Mac | BD 7.6, 5.2 here | A Mac on the losing side follows a `resolve` that passes BD's four checks and 5.2, and tells its user. Where the chooser is not known to it as an org owner who stands alone, it holds | 6 |
| 19 | Units mixed across times | BD 4.2: every entry chains over the whole line | A log that shows one unit's older state beside newer states of the others is refused by a Mac that never saw the newer state | 2 |

### Low

| # | Fix | Closed by | Proof | Plan |
|---|---|---|---|---|
| 20 | The conversion takes every signing key | BD 8.6 step 4 | Only keys under the product's title enter the root. Forge fact F17 on real accounts | 8, 1 |
| 21 | The org and trial lines are named by reusable strings | BD 4.1 | A repository made again at the same path, and a trial made again under an old name, verify nothing signed for the earlier one | 2 |
| 22 | An emptied folder is signed as a deletion | 4.8, BD 7.1 (R25) | An unreadable folder is never a deletion, and losing most of a unit waits for a yes | 5 |
| 23 | Two verbs publish part of a change | BD 7.1: a verb's change is one intent | A member removal and a skills sync that meet a held unit publish nothing | 5 |
| 24 | A pushed attributes file changes a checkout's bytes | 3.2: no checkout, and the pin repository holds one unit's own files | AR-3's test passes, for readers and for what a pack installs | 4 |

Before any org converts: fixes 1 to 5, every row of 5.9, and section 9.

## 8. The attack review's findings

The AR tests drive the build's own functions, which the rebuild removes. So
each is ported: it sets the same scene against v2's verifier, publisher or
daemon round, and makes the same assertion, as a plain test with the
`finding` wrapper gone. A port may change how the scene is built. It may
not change what is asserted, with three exceptions that the rulings and
the threat model force, marked below. A port lands in the first plan that
can drive its scene. Until then each test stays as it is and goes on
failing as expected.

A finding is closed in v2 when its port passes. For anyone running the
build it stays open until plan 9 switches over, AR-1 and AR-2 included. The
ports of AR-1 and AR-2 run on a disk that folds case: a skipped test is not
a pass.

| Finding | Severity | Closed by | Tests that flip |
|---|---|---|---|
| AR-1 a case-variant folder read as a team's settings | Critical | Fix 1 | `attack-push-access`: "a member's Mac serves the team's signed settings, never bytes pushed beside them", and the reader-by-reader test |
| AR-2 a role holder's rt signs pushed bytes, or signs a team's settings away | Critical | Fix 2 | `attack-push-access`: "a team owner's Mac never signs bytes an account with no role pushed". `attack-daemon-round`: the team owner's round and the admin's round |
| AR-3 pushed checkout attributes | Low | Fix 24 | `attack-push-access`: "a .gitattributes pushed into the org unit never changes the bytes a Mac reads" |
| AR-4 a team owner stops the org unit and every team | High | Fix 6 | `attack-role-holders`: the forged key change is put back by an owner's Mac, an org owner can still sign, another team's change is still accepted |
| AR-5 an unlisted key in one's own record survives or blocks the reset | High | Fixes 7, 4, 15 | `attack-role-holders`: the planted key has no signing power after the report, a team owner ends a lost Mac's key with nobody else even when the lost Mac's change is the newest on the org unit, and an org's only owner with one Mac has a way to end it. The first test, "a role holder cannot add a key the forge does not list", changes: see below |
| AR-6 an admin signs as a team owner | Medium | Fix 7 | `attack-role-holders`: "an admin cannot place a key under a team owner's name and sign as them" changes: see below |
| AR-7 a removal vouches unseen | Medium | Fix 13 | `attack-role-holders`: "what a removed person last signed is not vouched for again with nobody looking" |
| AR-8 a reused username | High | Fix 5 | `attack-role-holders`: "a username that now belongs to a different forge account holds no role and no key record" |
| AR-9 a reclaim breaks later | High | Fix 8 | `attack-anchors-and-reclaim`: the same verdict after a former owner regained access, and the former owner's Mac never undoes it |
| AR-10 an anchor proves no issuer | High | Fix 11 | `attack-anchors-and-reclaim`: "a Mac with no saved trust refuses an anchor that no role holder issued" |
| AR-11 the upgrade captured or blocked | Critical, High | Fix 3 | `attack-anchors-and-reclaim`: the capture test and the two block tests |
| AR-12 a pushed marker or pointer holds every pull | High | Fix 12 | `attack-daemon-round`: the marker test and the pointer test |
| AR-13 a Mac that cannot read someone's access accepts what an owner's holds | Low | Not closed: limit L13, kept (11.1) | `attack-role-holders`: "a member's Mac and an owner's Mac reach the same verdict" changes: see below |
| AR-14 a pushed merge stops a Mac that cannot read the push record | Medium | Fix 17 | `attack-push-access`: "a Mac that cannot read the forge's push record reaches what an owner's Mac reaches" |

**The three assertions that change.**

The first AR-5 test and the AR-6 test build an entry by hand that adds a
key the forge does not list, and assert that every Mac refuses it. No
design that keeps G66 can do that: a Mac that folds the entry later would
have to ask the forge, and its verdict would turn on when it asked. R17
states this limit, and R21 states what must hold in its place. So the ports
assert R21's four rules:

- the product refuses to sign the add (5.1);
- the entry made by hand is recorded with who added it. In AR-6 the key
  works only at the admin's level and only while the admin holds the role
  and the vouching key, and is gone when either ends. In AR-5 the key
  chains through the key that added it and goes with it in the lost Mac
  report;
- it gains nothing when its named person is promoted;
- the named person's Mac tells them their record holds a key the forge
  does not list;
- in AR-6, a change signed with the planted key and left as the newest on
  its unit is held on every Mac, because the forge does not list the key
  (G36, BD 5.3), until someone else with authority over the unit keeps it
  or puts it back. That is what kept AR-6 at Medium (R42).

What remains is R21's stated limit: while they hold their role, a person
with authority over a colleague's key record can sign under that
colleague's name, and gains the name only.

The AR-13 test asserts that a Mac which may not read another person's push
access holds a change exactly as an owner's Mac does. TM allows otherwise:
G36 binds a Mac "that can read it", and L13 is an accepted limit that BD
keeps. Holding on "may not read" would hold every member's Mac on every
newest change, for good, wherever the forge refuses members that answer
(forge fact F10). So the port asserts what G66 asks for: the two Macs
differ only between accepted and held, never between accepted and
rejected, the key listing is still checked on both, and the owner's keep or
put-back brings both to one state. AR-13 is therefore not closed. It is
limit L13, kept, and 11.1 lists it.

The tests that pass today stay as they are until their subject is rebuilt,
and are then ported the same way. The seven properties in
`property-chain.test.ts` are ported to the log in plan 2, with the same
seeds and run counts.

## 9. Proofs on real forge accounts

R5 and TM 7.2 require every forge fact an anchor or a live check rests on to
be proven on real accounts before any org converts, with a write-role
account refused and a repo admin allowed. None has been run. They run in
plan 1, and again through the built app in plan 9.

**Accounts.** The forge test accounts Matt keeps for harness testing
(`packages/glance/harness_credentials.json`, which git ignores). They are
test accounts and test repositories only. No real org, no real person's
account and no real keychain is used. Plan 1 first checks that the accounts
cover every shape below with a repo admin, a write-role account and a
read-only member, and names what is missing.

**Shapes.** A GitHub repository owned by an organization, with the custom
property and without it. A GitHub repository owned by a person. A gitlab.com
project in a group. A gitlab.com project in a personal namespace.

| Order | Facts | Pass | If it fails |
|---|---|---|---|
| 1 | K1 | A Guest and a Reporter can read the project member list with access levels | Every GitLab member needs an anchor from a person (O5), and a reclaim reaches members only through new anchors (L8) |
| 2 | F1, F2, F3 | Write and maintain can neither set the custom property nor clear it. Read access reads it | Form A is not an anchor. GitHub organization repositories use form B |
| 3 | F15, K10 | Recorded: whether revoking the authorization removes the keys the product listed | Nothing fails. 6.4 already lists the key again. The person is told before they revoke (BD 8.5) |
| 4 | F8, K5 | An account id is permanent and resolves after a rename | Fix 5 has nothing to stand on, and v2 cannot ship |
| 5 | F7, K3, F17 | Anyone can list an account's signing keys, with usage type and title | `listed` needs the person's own token, and fix 20 has no way to tell the product's keys |
| 6 | F10 | Recorded: whether a read-only member can read another account's permission | Only the GitHub shape without the property depends on it (BD 6.2) |
| 7 | F13, K8, K9 | Repository ids and namespace kind are stable across a rename and a transfer. The personal namespace owner is read from the project object | The org id, and form B on GitLab |
| 8 | F12, K7, K12 | Revoking the application ends its tokens, and a Mac sees its own token refused | The product's own sign-in outlives 6.4's step 1, and G37 fails until the forge offers another way to end it |
| 9 | F11, K6, F16 | Recorded: push record fields and reach. Both forges serve a partial clone | Notices name fewer publishers. The clone is full |
| 10 | K11, K13, K14, F18, F19 | The gitlab.com device flow works. The two-factor setting is readable. A new sign-in can delete an old key | 6.2, 6.3 or 6.4 step 2 changes. A key that cannot be deleted by rt is deleted by the person, with instructions |
| 11 | F20, K15, F21, K16 | Recorded: which token scopes can list a signing key, and which of the three places a token can list | 6.4's step 1 names more or fewer credentials, and rt shows less and says so |
| 12 | The flows | Through the built app, in each shape: create, convert, invite and join, a put-back, the upgrade, regain from the root, a reclaim with the two cases of fix 8, a re-root with a second repo admin vouching, a lost Mac in each of 6.4's three rows | Plan 9 does not pass |

CMP's proof 10, whether a member's sign-in can read the push record, was for
the build as it stands. In v2 the push record decides nothing, so it is
recorded under row 9 and no fix depends on it.

Each result is written into a results document under
`docs/superpowers/research/`, with the date, the forge, the shape and the
account role, and no token or account secret.

## 10. Existing orgs

**What exists.** No org has ever been converted. Orgs made by `rt team
create` on `main` are signed by the build at layout 6, and exist on dev
builds only. Every other org is unsigned.

**One path for both.** An org the build signed converts exactly as an
unsigned one does (BD 8.6, with 5.3 here). Nothing its v1 chain says is
used: AR-1 and AR-2 mean a v1 signature cannot vouch for the bytes under
it, and R18 already rules that an upgrade rests on the voucher alone. So
there is no reader for v1 chains in v2, and no `migrate` from them.

For an org the build signed, the conversion also:

- reviews roles and files as for an unsigned org. The roles come from the
  org store's roles block and the roster. `keys.json` and each
  `manifest.json` are shown as files that will be removed, and decide
  nothing;
- removes those files, the roles block and the roster from the tree in the
  conversion's commit, because the authority state replaces them (J3);
- raises the layout marker to 7, so a dev build that knows only layout 6
  stops reading the line, as every release from v2.22.0 does on a marker
  it does not know;
- records only keys under v2's title, `mattstack-org:`. v1's keys carry the
  title `mattstack ` and are not recorded.

**On each Mac.**

- A Mac that holds a v1 trust record does not use it as an anchor. It
  upgrades once, by the voucher, like any Mac that was in the org before it
  converted (BD 8.7). Its `signed_seen` carries over, so it never reads the
  org as unsigned in between.
- It makes a new key under v2's title. Once that key is settled it removes
  its own v1 key from the forge and the keychain, using its registry of
  keys it listed.
- Trial copies made under v1 are discarded. A trial belongs to the Mac that
  made it.
- A root pin in a GitLab group variable is removed by the converter's Mac
  where its user may, and is otherwise named in the conversion's report.
  Nothing in v2 reads it.

**What a release creates before the switch.** Matt holds no release for
AR-1 and AR-2, and `rt team create` signs new orgs with the build today.
The security advisor asked Matt whether a release before plan 9 should do
that (R52), and recommends not: an org signed by the build is no safer
against push access than an unsigned one, can be stopped by one pushed
commit (AR-4, AR-12), and must be converted later.

- If Matt rules as recommended, plan 1 carries the change: on a release
  build `rt team create` makes an unsigned org, and signing with the build
  stays on dev builds. Released orgs then convert as unsigned ones.
- If not, an org that such a release creates is signed by the build,
  carries both findings until it converts, and converts by the path above.

**New orgs.** `rt team create` signs with v2 from plan 9 on, and not
before: a new org is a `root` with origin `create`, and it rests on the same
proofs as a conversion.

## 11. Limits and non-goals

### 11.1 Limits

BD section 10 holds, with these changes.

| Limit | Change |
|---|---|
| BD 10.2 item 13, "a format change or a choice between histories" | Removed by 5.2 |
| BD 10.2 item 14, "a pusher who keeps publishing fake registrations can make its author settle them again" | Removed by 5.4 |
| BD section 11 item 7, an org with no org owner key on record | Removed by 5.3 |
| Who may choose between histories or change the format | Narrower: someone who stands alone, with their recovery key (5.2) |
| A registration waiting when a re-root or reclaim lands | Rejected, after the author was shown it. That Mac registers again by itself. One whose key the forge lists on a role holder's account is kept or shown first, and sends the re-root back once (5.4) |
| A person whose recovery key someone else removed, and who set a new one | Cannot choose between histories or change the format until a re-root (5.2) |
| A new Mac that starts from the root (O2) | Can start on a history cut short before its owner's code was last replaced. It takes the lost Mac key and push access. The Mac says so and names the ways on (5.2, 6.4) |
| Credentials on a lost Mac that rt never made: SSH keys, other tools' sign-ins, tokens | Ended only by the person. rt names the three places, lists what it can read, and keeps the pause or block until all three are confirmed (6.4) |
| Two histories that record different recovery keys for the person who chooses, because they replaced their code on one side of the fork | Macs on the other side cannot check the choice. They hold and need a new anchor (5.2, rule 4). That is the right outcome: those Macs cannot tell it from the attack the rule is for |
| A settled key that keeps changing a file while a reclaim or re-root waits | Sends it back each time. It takes a lost Mac key and push access, which the repo admin ends at the forge first (5.4) |
| L7, for a Mac that read a form A voucher whose conversion never landed | No longer held for good. It remembers that it read a value, holds until it finds the entry, and reads the org as unsigned again only when the forge answers that the setting holds no value (4.1). Form B is unchanged |
| Two repo admins who vouch and undo within the same moment | One can overwrite the other's value, because the forge offers no compare-and-set. The Mac that vouched writes its value again once its entry has landed. Until then a Mac that had not accepted that entry takes it as not vouched (BD 6.2). If a publisher writes over it in that window, it is built and vouched again (4.1) |
| L13, a Mac that may not read another person's push access | Kept. AR-13 is this limit: such a Mac checks only the key listing (section 8) |
| An author's own edit | Reaches their own tools after capture, about ten seconds (3.2) |
| A record with a Mac key and no recovery key | Unchanged in the log. Shorter in practice (5.7) |
| R21's remaining limit | Unchanged, and now stated against AR-6 (section 8) |

Limits that stay as BD states them and matter most: until a lost Mac's
sign-in is ended, a key it registers works where the forge lists it (item
12). A repo admin's stolen sign-in can reclaim or re-root (item 13). Old
software cannot be made to verify, and nothing enforces a minimum release
(item 8, R34). A Mac that was away follows a consistent rewrite (L3).

### 11.2 Non-goals

- **Self-managed GitLab, and any host but github.com and gitlab.com.** Not
  designed and not tested. Orgs there stay unsigned, with today's pasted
  token.
- **Adopting gittuf** (GF).
- **A minimum release per org** (R34). **Signing keys in secure hardware**
  (R28). **A flow for a deliberate history purge** (R4). **Expiry** (R1).
- **Approval by more than one person.** One signature is enough (TM
  section 8).
- **Moving an org to another repository or forge** (BD section 11, item 5).
- **A reader for v1 chains** (section 10).
- **Recovery by SMS, email or a mattstack service** (6.5).

## 12. Plans

Nine plans, run one after another. Each lands on `main` green. Plans 2 to 8
build v2 beside the build's code: reachable from tests, and from a dev-only
switch for end-to-end runs on test accounts, and from nothing a person
uses. Plan 9 switches over and removes v1. Plan 1's sign-in is the one
thing people see before then.

Every plan's acceptance includes: the tests it names pass, the AR tests it
does not port still fail as expected, and no org is converted or created on
v2 outside test accounts.

### Plan 1: forge ground

- **Scope:** the live checks of BD 5.1 by account id (`whoami`, `listed`,
  `can_push`, `is_admin`, `repo`, `voucher` read and write), each answering
  yes, no or could not check. The v2 forge client takes the application's
  token and nothing else (6.2). The gitlab.com application and device
  sign-in. The two-factor check and warning. The proof run of section 9,
  rows 1 to 11, with its results document. If Matt rules so (section 10):
  a release build's `rt team create` makes an unsigned org.
- **Needs from Matt:** the gitlab.com application registered once, and any
  test account or repository shape the harness lacks.
- **Acceptance:** every fact in BD 6.4 and 6.6 has a recorded result on
  real test accounts, in every shape it applies to. A write-role account is
  refused wherever the design needs a refusal. Each failed fact is reported
  with the fallback section 9 names, before plan 2 starts. A person signs
  in to gitlab.com with no pasted token. No forge call on the new path
  takes a username as its key. Fix 5's real-account proof passes at the
  level of the checks.

### Plan 2: the log and the fold

- **Scope:** BD 4.1 to 4.5, 4.9, 4.10, 5.1, 5.2, 5.4 to 5.8. The entry and
  its strict parsing. Kinds and typed operations. Unit digests, the path
  grammar and case folding. The fold as a pure function. Holds. The prefix
  rule. The format number from authority state. Saved trust with the lock
  (J2). The fold's side of the voucher: BD 4.7's forms with `ms1`, and the
  three verdicts of BD 6.2 for a root and a reclaim, on the answer of plan
  1's `voucher()` check. Keys in this plan are `root` and `voucher` basis
  only.
- **Acceptance:** the seven properties of `property-chain.test.ts`, ported.
  Ports of AR-4, AR-8, AR-13 and AR-14 pass. The format number is read
  from the authority state and from nowhere else. A root and a reclaim
  with a voucher, with none, and with one that cannot be read are applied,
  stray and held, as BD 6.2 says. Fixes 17, 19 and 21's proofs pass.
  Hostile input never crashes or hangs the fold (G60): random and mutated
  entries, deep nesting, oversize files.
  The fold reads no clock and no network.

### Plan 3: keys and settlement

- **Scope:** BD 4.6 and 5.3, and section 5 of this document: `live` basis
  and registrations, rules 1 to 4, the recovery key class, the disown, the
  freeze, the re-root with 5.4 and the body form of its voucher (`ms2`,
  and the statement over `{org, home, body}`), the `own` proof and the two
  folds, 5.3's rule for roots, the finality test. The voucher's answer is
  injected here. Writing one, and the ceremony, are plan 7's.
- **Acceptance:** every row of 5.9 that names plan 3. Fix 4's three tests
  and the G66 test. BD 5.3's table of known attacks, each as a test. Ports
  of AR-5 and AR-6 as section 8 gives them. Property tests: P1 on both
  sides, P2 and P3, over random logs with registrations, settlements and
  disowns in every order.

### Plan 4: the accepted store and its readers

- **Scope:** the accepted store and its atomic swap per unit. The reader
  seam, with every reader moved onto it. The pin repository and pack pins
  (J1). The generated authority view (J3). The data branch from saved trust
  (J5).
- **Acceptance:** fix 1's proof, with ports of AR-1's two tests, run on a
  disk that folds case, and AR-3's.
  AR-12's pointer test. The test that no reader imports a path into the
  transport clone. A pack installs from the pin repository, and a tag or
  branch pushed under a pin's name changes nothing.

### Plan 5: writing

- **Scope:** BD 7.1, 7.2 and 7.7. The workspace, capture with its file
  watcher, refresh, the two guards of R25, intents from product write
  paths, the outbox, the publisher, replay with git's three-way merge
  (J6), the one journal.
- **Acceptance:** fix 2's proof, with ports of AR-2's three tests, run on a
  disk that folds case, and the test of 4.2's rule 4. Fixes 22 and 23. A
  lost race replays and signs again, and the earlier signature never leaves
  the Mac. A crash at every journal step resumes to the same bytes (G59).
  Two people's edits to one text file merge; a conflict stops one intent
  and nobody else.

### Plan 6: repair and reporting

- **Scope:** BD 7.3 to 7.6 and 7.8, 5.7. The guardian, put-back, settlement
  without a person, restore, `resolve` under 5.2, notices, status,
  freshness.
- **Acceptance:** fixes 16 and 18, and the port of AR-12's marker test.
  Junk is put back with nobody asked, and two guardians do not undo each
  other. A demoted person's entry put in place of a newer one is replaced
  without a decision (BD 7.5). A unit held by a disown is shown to its
  owner for keep or put back.

### Plan 7: anchors, vouchers and the ceremony

- **Scope:** BD 4.8, 6.1 to 6.3, 7.9 and 8.7. Writing a voucher on a repo
  admin's Mac, in both forms and both value forms (its verdicts are in
  plans 2 and 3). Invitation anchors. From the root. The upgrade. The one
  ceremony. 5.5's list on the repo admin's Mac.
- **Acceptance:** fixes 3, 11 and 14, with ports of AR-10 and AR-11. While
  the setting names a body that has not landed, a Mac with saved trust
  carries on, and a Mac that starts from the root waits and uses up
  nothing. A re-root that is given up puts the earlier value back, and
  leaves the setting alone when someone else has vouched since. A Mac that
  read a value whose entry never reached a tip, and then finds the setting
  cleared, reads the org as unsigned and is not held. A Mac that found the
  vouched entry never does. Having read a value, with the forge out of
  reach and the tip put back to its unsigned state, a Mac loads nothing. A
  Mac whose landed entry the setting no longer covers writes its value
  again. Fix
  9's first half and fix 15. The must-hold 47 on the vouching side. On test
  accounts: a write-role account cannot vouch in any shape, and a read-only
  member's Mac reads the voucher wherever section 9 says it can.

### Plan 8: the flows

- **Scope:** BD 8.1 to 8.14 on top of plans 2 to 7. Create. Convert, with
  5.3 and section 10. Join and invite. The revocation routine and R8.
  Handover and re-root. The recovery key at setup, 5.7's block, 5.6. The
  three lost Mac flows of 6.4, with its three places and the pause or
  block.
  Reclaim with R44.
- **Acceptance:** fixes 8, 10, 13 and 20, with ports of AR-7 and AR-9. The
  rest of fix 4: R36's and R37's scenarios end to end. The rows of 5.9 that
  name plan 8. A conversion and a reclaim that would leave no org owner key
  are refused before the question. A removal with no answer signs nothing
  again. A pause or a block after a lost Mac is not lifted until all three
  places are confirmed, and never because a token was refused. That is proven
  in the admin's flow too: the admin acts first, the person revokes the
  application only, and the block stays. A new Mac whose code is not the one
  on record says the history may have been cut short, and names the ways on.

### Plan 9: switch over

- **Scope:** section 9's row 12, through the built app on test accounts.
  Then the switch: `rt team create`, setup, the daemon and the console use
  v2. Dev orgs the build signed are converted (section 10). The build's
  signing code and its tests are removed, with `rt team pin-root`. The
  attack tests' `finding` wrappers are gone. `.claude/rules/signed-org-data.md`,
  the docs and the as-built spec are brought in line.
- **Acceptance:** the gate before any org converts: fixes 1 to 5 proven,
  every row of 5.9 proven, every row of section 9 passed or its fallback in
  place and stated. All 26 finding tests pass as plain tests, in the form
  section 8 gives them, with AR-1's and AR-2's run on a disk that folds
  case: a skipped test does not count. Every file is where 3.4 puts it, and
  nothing imports a removed file. A test over the code shows that on a
  signed org nothing reads roles, keys or the format from a file in the
  tree. On a role holder's Mac in a signed org, no forge call of rt's uses
  a `gh` or `glab` sign-in or a pasted token. The security advisor has
  reviewed the proof results.

## 13. Calls made here, and how they were ruled

The points where this document made a call its sources did not make. R52
ruled on each in the first review.

1. **The `own` proof (5.2).** Accepted. It gives the code no power it
   lacked. TM's G67 now names the confirmation. With S4, S5 and S13 of R51,
   which 5.2 now carries.
2. **The stand-alone fold (5.2).** Accepted. Its cost stands: an org owner
   named since the newest root cannot choose between histories, or change
   the format, until they re-root. TM's G43, G54 and G55 now say so. With
   S12.
3. **A re-root and a reclaim reject waiting registrations (5.4).** Accepted
   in principle, and as revised by S2 and S3. It replaces choice 6 of R48.
4. **The voucher binds a body (5.4).** Accepted.
5. **Three AR tests change what they assert (section 8).** Accepted, with
   S11: AR-13 is limit L13, kept, and AR-6's port asserts the hold on the
   newest change as well.
6. **A Mac that holds a signing key signs in through the application
   (6.2).** Accepted and required. Not enough by itself (S1).
7. **The forge first, for a lost Mac (6.4).** The order is safe. The reason
   first given was wrong and is replaced (S1).
8. **The author's own edits reach their tools after capture (3.2).** Matt's
   call. The advisor recommends accepting the ten seconds: the other choice
   is a second way to read a unit, which is how AR-1 happened.
9. **No early patch for AR-1 and AR-2.** The plan order is right. For
   anyone running the build they stay open until plan 9 switches over
   (section 8).

The second review (R53) closed all thirteen findings of the first and left
three, which 6.4, 5.4, 11.1 and 3.4 now carry. The third (R54) approved the
design, with no finding open. Two things bring a section back to the
advisor: Matt ruling no on call 8, and a forge fact that fails without a
stated fallback. Account ids that are not permanent, or a product sign-in
that outlives its revocation, would end the design as written.

The pull request's review then raised two points on the form A setting.
4.1 carries both, as R55 ruled them: a value alone does not mark an org as
seen signed and a value once read is remembered, and undoing a voucher
never overwrites another. R56 approved them.

Open with Matt: call 8, and what a release creates before the switch
(section 10).

For Matt to know, not to decide (R53): the folder people edit gains one
subfolder per unit, so team folders move out of the org's folder by one
level (3.2). And only an org owner who stands alone can choose between
histories (5.2).
