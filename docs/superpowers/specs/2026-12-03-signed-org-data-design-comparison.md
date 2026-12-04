# Signed org data: the build compared with the blind design

Step 3 of the whole-system design review. It compares what is on
`origin/main` (`a0e45dec4d`, PRs #1306, #1307, #1309, #1310, #1316, #1317)
with a design made from the same threat model by a reviewer who never saw the
code, and says, area by area, whether ours is the right design or a patched
one.

No code was changed for this document.

Revision 2 folds in the security advisor's review of revision 1
(`7a7ebff707`), the attack review (step 4), and rulings R37 and R38.
Revision 3 adds the two ratings the advisor settled in R42. Revision 4 picks
up the attack review's own revision (AR-12 to AR-14, AR-5 raised to High, a
second outcome of AR-2) and R43. After revision 4 Matt ruled R38 (a printed
recovery key); fix 4 in section 7 says what that changes.

## Inputs

| Input | Where | Commit |
|---|---|---|
| Threat model, with its as-built appendix A.1 (F1 to F16) | `2026-12-03-signed-org-data-threat-model.md`, branch `threat-model` | `5b06347083` |
| Blind design, revision 4 | `2026-12-03-signed-org-data-blind-design.md`, branch `blind-redesign` | `0da480d24d` |
| Security rulings R1 to R43 | `2026-12-03-signed-org-data-security-rulings.md`, branch `security-advisor` | `3b3f4b008a` |
| Attack review, AR-1 to AR-14 | `2026-12-03-signed-org-data-attack-review.md`, branch `attack-review` | `e374f3892a` |
| As-built spec | `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` | on `origin/main` |
| gittuf research | `docs/superpowers/research/2026-12-03-gittuf-fit.md`, branch `gittuf-spike` | `f5bff5423f` |
| The build | `lib/team/signing/**`, `lib/team/{recover,signed-conversion,adopt,trial-branch,members,create}.ts`, `commands/team-*.ts`, `scripts/move-to-signed-data.ts` | `a0e45dec4d` |

How to read the references: `file:line` is the build at `a0e45dec4d`. "BD 4.6"
is a section of the blind design. G, T, L, O and F numbers are the threat
model's. R numbers are the rulings. AR numbers are the attack review's.

A file named without a folder is in `lib/team/signing/`, with these
exceptions: `recover.ts`, `signed-conversion.ts`, `adopt.ts`, `members.ts`,
`create.ts`, `trial-branch.ts` and `pin-root.ts` are in `lib/team/`, and
`trust-serve.ts` is in `packages/rt-client/src/settings/`.

Blind design section 5.3 (how new keys are confirmed or rejected) is not
approved (R36, R37). That area is compared with the advisor's three
properties instead:

- **P1.** A new key never changes who may judge it.
- **P2.** A settled person's decision beats an unsettled one.
- **P3.** Two new keys never confirm each other.

R37 corrected P1 after the fourth review round. It has two sides: a thief's
new key must never remove the owner's old key for good, and a stolen old key
must never cancel the owner's new key for good. In the history those two
cases are the same entries, so no rule that reads the history alone gives
both. What settles it is R38, a product question that is open with Matt.

Every difference is sorted into one of three classes:

- **JUSTIFIED**: ours knows a real constraint the blind design missed. The
  constraint is written down so a redesign keeps it.
- **PATCH SCAR**: a mechanism the clean design does not need.
- **GAP**: something the blind design guards and ours does not. A security
  finding, tied to a G or T number.

## 1. The verdict on one page

Ours is not a patched mess everywhere. How a unit is held, the rule that
repair only moves forward, the role table, the accepted copies and team code
all match the blind design and should stay. It is a patched design in four
places, and they are the four places with the most fix commits: the walk
over git history with its trust record, keys, recovery, and signing an org
into being.

The two worst findings are not in the chain at all. The attack review showed
that the chain rules hold and the build breaks at its edges: what a Mac
reads from disk and what its own rt signs (AR-1, AR-2). Both come from
serving and signing the working tree, which the blind design never does.

One cause sits under most of it. Ours gives meaning to things the blind
design treats as noise: git ancestry, merge shapes, the forge's push record,
usernames, and each Mac's own moment of asking the forge. Each of those then
needed a mechanism to defend it, and each mechanism was fixed many times in
review.

| # | Area | Verdict | One line |
|---|---|---|---|
| 1 | Anchoring a fresh Mac | **REDESIGN** | Anchors prove no issuer, the upgrade rests on unprotected state, and no member can read a root anchor on either forge. |
| 2 | The signed chain and its records | **REDESIGN** | Order comes from git history and the push record, and the top three files by fix commits exist to defend that. Readers take the working tree, where push access alone changes what a Mac reads (AR-1), and one pushed marker stops every Mac's pull (AR-12). |
| 3 | Roles and authority | **REFACTOR** | The role model and rules are right. Authority is found by comparing two file states, which is where two scars and one gap live. |
| 4 | Keys and their confirmation | **REDESIGN** | No change is ever settled in the history, keys follow usernames, and a key can enter a record with no forge answer. What should settle a key is open (R38). |
| 5 | Conversion | **REDESIGN** what vouches, **KEEP** the review | The review step is right. It publishes before anything vouches for it. |
| 6 | Recovery and reclaim | **REDESIGN** | Every Mac judges a reclaim again at its own time, so a real reclaim breaks later. Highest rework ratio in the build. |
| 7 | Rollback and repair | **REFACTOR** | Put-back, notices and status stay. Restore and the owner's choice change with area 2. |
| 8 | Merging concurrent edits | **REFACTOR** | Rebase and re-sign stays. Judging merge commits goes, and the daemon must stop signing what a checkout wrote (AR-2). |
| 9 | Holds | **KEEP** | Same model as the blind design. Two hold kinds change as a result of areas 4 and 6. |
| 10 | Team code settings | **KEEP** | Matches, and reads accepted copies only. It inherits the gaps in areas 2, 4 and 8. |
| 11 | Freshness | **REDESIGN** (nothing is built) | Add BD 5.7 as written. Small. |

The fix list in section 7 is ordered by severity. Four items are Critical.
They and fix 5 must be closed before an org converts. Fixes 1 and 2 are live
today on any org that `rt team create` has signed.

One thing to check before choosing between "redesign" and "patch in place":
the rulings record no existing org as converted, but `rt team create` signs a
new org at creation (`lib/team/create.ts:374-387`). If any org made since
#1310 is in use, a new record format needs a path for it (BD 4.3 `migrate`,
or a fresh root).

## 2. Where the fix commits went

Method: the six PRs were squash-merged, so their branch commits are not on
`main`. I fetched each PR head and counted non-merge commits that are not on
`origin/main`, each commit owned by the earliest PR that holds it. "Later" is
commits that touch a file after the commit that created it. "Review" is the
subset made after the PR opened. "Rework" is lines changed by later commits
divided by the file's final length.

377 commits in all, 151 of them made after their PR opened.

| PR | Commits | After the PR opened |
|---|---|---|
| #1306 | 102 | 30 |
| #1307 | 39 | 22 |
| #1309 | 83 | 33 |
| #1310 | 51 | 7 |
| #1316 | 93 | 54 |
| #1317 | 9 | 5 |

| Later | Review | Lines | Rework | File | Area |
|---|---|---|---|---|---|
| 33 | 15 | 580 | 1.7 | `lib/team/signing/trust-store.ts` | 2 |
| 33 | 15 | 653 | 1.3 | `lib/team/signing/walk.ts` | 2, 4, 6 |
| 31 | 23 | 563 | 2.1 | `lib/team/recover.ts` | 6 |
| 30 | 21 | 793 | 1.6 | `commands/team-keys.ts` | 4 |
| 26 | 20 | 457 | 1.3 | `lib/team/signed-conversion.ts` | 5 |
| 22 | 12 | 734 | 0.6 | `lib/team/create.ts` | 5 |
| 17 | 9 | 293 | 1.8 | `lib/team/signing/sign-all.ts` | 5, 6 |
| 14 | 0 | 384 | 1.3 | `lib/team/signing/commit-signed.ts` | 8 |
| 13 | 3 | 341 | 0.8 | `packages/rt-client/src/settings/trust-serve.ts` | 2 |
| 12 | 9 | 168 | 1.0 | `scripts/move-to-signed-data.ts` | 5 |
| 11 | 4 | 208 | 1.7 | `lib/team/signing/line.ts` | 2, 8 |
| 11 | 9 | 395 | 0.9 | `lib/team/trial-branch.ts` | 5 |
| 11 | 5 | 209 | 1.6 | `lib/team/signing/anchor.ts` | 1 |
| 11 | 0 | 235 | 0.8 | `lib/team/signing/checked-pull.ts` | 8 |
| 9 | 5 | 190 | 0.7 | `commands/team-recover.ts` | 6 |
| 8 | 4 | 164 | 1.4 | `lib/team/signing/forge-push-record.ts` | 2 |
| 8 | 3 | 152 | 0.5 | `lib/team/signing/authority.ts` | 3 |
| 7 | 5 | 282 | 1.1 | `lib/team/adopt.ts` | 7 |
| 7 | 0 | 259 | 1.1 | `lib/team/signing/resign-rebase.ts` | 8 |
| 6 | 5 | 105 | 1.6 | `lib/team/signing/root-pin.ts` | 1, 6 |

Ranked by area: (1) the chain and its records, (2) recovery, (3) keys, (4)
signing an org into being, (5) anchors and trial copies, (6) writes. The
areas I looked at hardest are the first four. `authority.ts`, which holds the
actual rules, is near the bottom: the rules were stable and the plumbing
around them was not.

A limit of this ranking: the attack review's two Critical findings sit in
code the table puts in the middle or leaves out (`trust-serve.ts`, the
daemon's commit). Fix commits show where review pushed, not where nobody
looked.

## 3. Area by area

### 3.1 Anchoring a fresh Mac

**Ours.** A Mac gets a trust record in three ways. The Mac that creates,
converts, recovers or makes a trial writes its own record in the same step
(`recordSignedOrigin`, `lib/team/signing/sign-all.ts:222`). A Mac takes an
anchor from an admin, as a code or inside an invite (`anchor.ts:20`,
`commands/team-anchor.ts:170-226`). A Mac that was in the org before it
converted accepts the conversion once, judged by the roles in its own last
unsigned state (`bootstrap.ts:137-163`). A recovery with no record walks from
a root pinned in a GitLab group variable (`root-pin.ts:38-59`,
`recover.ts:122-137`).

**Blind design.** Four routes (BD 6.1): origin, a signed invitation anchor
(BD 4.8), from the root by a voucher (BD 8.7), and the upgrade by the same
voucher. The voucher is a GitHub custom property or a statement signed by a
repo admin's forge-listed key (BD 6.2).

| # | Ours | Blind design | Class |
|---|---|---|---|
| 1.1 | An anchor is `{identity, branch, mark, scopes, foreign, start, for}` with no issuer and no signature (`anchor.ts:20`, `anchor.ts:31-49`). Accept shows who it is for, the repo and the branch, never who issued it (`commands/team-anchor.ts:192-199`). | The anchor names its issuer and is signed with a key the forge lists on the issuer's account. The Mac checks that and shows the issuer before it asks (BD 4.8). | **GAP** T3, R14 (F11) |
| 1.2 | An anchor is never checked against a root anchor. | An anchor that disagrees with the voucher is refused wherever the voucher can be read (BD 6.1, BD 4.8). | **GAP** T3 |
| 1.3 | The upgrade accepts a conversion signed by anyone who was an admin in the Mac's own pre-conversion state (`bootstrap.ts:85`, `bootstrap.ts:149`). The first such candidate decides, and one that fails its forge check holds the Mac for good (`bootstrap.ts:159-160`). | The upgrade accepts exactly the entry the voucher covers. The Mac's earlier state decides nothing, and a forged conversion is passed over (BD 6.1, BD 8.7). | **GAP** T5, G56, G48, R3, R18 (F2) |
| 1.4 | No route from the root for a role holder. The only pinned-root walk is inside `rt team recover`, which refuses while a recorded owner has push access (`recover.ts:306-312`). | Any recorded org owner or admin can regain trust from the root at a terminal (BD 8.7). | **GAP** T4, G49, R12 (F13) |
| 1.5 | A root anchor exists only for a GitLab project in a group, and only a group Owner can read it (`root-pin.ts:4-7`, `root-pin.ts:45`). GitHub and a GitLab personal namespace keep none (`root-pin.ts:32-33`). No member's Mac can read a root anchor anywhere. | Every forge shape but "no forge" has a voucher, and outside one GitHub shape a read-only member can read it, subject to forge facts F2 and K1 (BD 6.2). | **GAP** T6, T7, O6 (F4, F5) |
| 1.6 | Accepting an anchor asks two yes or no questions (`commands/team-anchor.ts:199`, `commands/team-anchor.ts:209`). | One ceremony for all four human-only decisions: the person types back a code shown only there (BD 7.9). | **GAP** G44 |
| 1.7 | The "issued for" check is skipped when this Mac has no recorded forge username, and it compares usernames (`commands/team-anchor.ts:188-190`). | Bound to the account id the Mac is signed in as (BD 4.8, BD 4.1). | **GAP** G45, G65 |
| 1.8 | The anchor carries a commit mark, a start commit, a list of commits on losing merge sides, and one hash per scope (`anchor.ts:13-20`), and `anchoredState` moves the start back through the history to find each manifest (`anchor.ts:144-159`). | One log position and its digest fix the whole org (BD 1 closing note, BD 4.8). | **PATCH SCAR** (follows from 3.2) |
| 1.9 | The pinned root is a second, separate anchor used only by a recovery with no record, with its own rules for which of several commits holding the root manifest counts (`root-pin.ts:84-104`, `lib/team/pin-root.ts`). | One voucher serves the root, the upgrade, regaining trust and the reclaim (BD 6.2). | **PATCH SCAR** |
| 1.10 | A record that is there but cannot be read counts as present and must be discarded on purpose (`trust-store.ts:42-63`, `anchor.ts:201-208`). | Same (BD 4.9). | Match |
| 1.11 | A Mac past a signed marker in its history never reads the org as unsigned again, remembered per Mac (`checked-pull.ts:71-92`). | `signed_seen` (BD 4.9). | Match |

**Recommendation: REDESIGN.** Replace the anchor with BD 4.8 and the pin with
the voucher of BD 6.2, and put the four human-only decisions behind one
ceremony (BD 7.9). #1317 did the right thing by removing the GitHub pin, but
it left GitHub with no root anchor at all. Keep 1.10, 1.11 and the sealed
relay delivery.

### 3.2 The signed chain and its records

**Ours.** One `manifest.json` per scope, each a chain by `prev` and `seq`
(`manifest.ts:11-13`, `types.ts:11-25`). A link names its signer by forge
username and key fingerprint (`types.ts:19`). Roles, the team list and keys
are read from the files at the link's commit, once those files match the
manifest (`walk.ts:250-256`). The order of links comes from git: the commits
between the Mac's mark and the tip (`line.ts:199-207`), with merge commits
judged by which parent the forge's push record says was the tip
(`line.ts:74-132`, `forge-push-record.ts`). When two links follow the same
one, the earlier commit wins unless an owner chose otherwise
(`walk.ts:363-365`, `walk.ts:13-19`). The trust record holds a start, a mark,
foreign commits, per-scope accepted links, anchored links, local links, serve
entries, adoptions and choices (`types.ts:51-57`, `trust-store.ts:22-34`).

**Blind design.** One append-only log per line, one file per position, each
entry signing the digest of the one before (BD 3.2, BD 4.2). An entry carries
typed operations and the new digest of each unit it changes (BD 4.4, BD 4.5).
"Git history, commit authors, commit signatures and merge shapes carry no
meaning" (BD 3.2). Saved trust is a head and a pin (BD 4.9).

| # | Ours | Blind design | Class |
|---|---|---|---|
| 2.1 | The signer and every key directory entry are forge usernames (`types.ts:19`, `authority.ts:10`, `walk.ts:68-70`). Forge lookups go by username (`live-checks.ts:69-70`, `forge-keys.ts:48-57`). | Accounts are the forge's permanent id. A username is display only (BD 4.1, BD 5.1). | **GAP** G65, R13 (F6) |
| 2.2 | Order is git ancestry plus the forge's push record: `lineFrom`, `freshFrom`, `cutAt` and `mergeBases` (`line.ts:44-132`), `LiveChecks.wasTip` (`types.ts:40-41`), the merge loop (`walk.ts:522-554`). An answer the Mac cannot read cuts the walk (`line.ts:89-91`). | Position in one chain. The ref update orders two racing writers (BD 5.2). The push record only names a publisher (BD 10.1, O9 to O11). | **PATCH SCAR**, and **GAP** G15, G17, G66 (L4, L18): two honest Macs that can read different amounts of the push record can disagree |
| 2.3 | When the mark is not in the tip's history, the Mac looks for the first commit holding every accepted manifest and its files and starts again there (`line.ts:184-207`). A relocated walk that would add a team keeps none of its decisions (`walk.ts:561-581`, `walk.ts:630-638`). | The entries at and below the head must equal the pin byte for byte, else every unit holds (BD 5.6). Commit ids were never trusted, so nothing relocates. | **PATCH SCAR** |
| 2.4 | One chain per scope, then rules that tie the chains back together: each team link is judged by the org state at its position (`walk.ts:603-608`), a team's first link must be signed in the commit whose org link adds the team (`commit-signed.ts:271-276`), and a team link names the hash of the org link that added the team (`types.ts:20-24`, `generation.ts:48-75`, `walk.ts:425-453`). | One entry holds the operations and every unit state, chained over the whole line. A team has a random id that is never used twice (BD 4.1, BD 4.4). | **PATCH SCAR** (G18 is met, by 75 lines and three branches in the walk) |
| 2.5 | A Mac that was away can be shown one scope's older valid link beside other scopes' newer ones: nothing signed covers more than one scope. | Removed: every entry chains over the whole line (BD 1, BD 10.1 O3). | **GAP** G13, O3 |
| 2.6 | The org is named by `{host, path}` (`types.ts:7`, `anchor.ts:23-26`). | The org id is a hash of a nonce and the repository's permanent id, checked against the forge (BD 4.1). | **GAP** G14 (low): a repository made later at the same path reads as the org, and a renamed repository strands it |
| 2.7 | A line is named by its branch name (`types.ts:14`). | `trial:<random id>` (BD 4.1). | **GAP** G14, G61 (low): a trial branch made again under an old name |
| 2.8 | A scope is served from the working tree while `HEAD` is the commit the walk granted, else from a copy, else held (`trust-store.ts:478-490`, `trust-serve.ts:239-254`). | Consumers read the accepted store and nothing else (BD 3.3). | **PATCH SCAR**: three modes and a HEAD check where one store would do. And **GAP** G22, G23 (AR-1, Critical): `HEAD` matching says nothing about the bytes on disk, and nothing compares them with the accepted link's file list. Push access alone changes them (2.13), and so does a hand `git restore --source`. Team code already refuses the tree mode (`.claude/rules/code-settings.md:22-28`). |
| 2.9 | This Mac's own unpushed links live in the trust record (`local`) and count as accepted for serving (`trust-store.ts:19-29`, `trust-store.ts:560-579`). | Own work lives in an outbox, apart from saved trust (BD 3.3, BD 7.1). | **PATCH SCAR** (minor) |
| 2.10 | Each scope's accepted commit is tagged `mattstack/accepted/<scope>`, and refs that would shadow the tag are set aside (`trust-store.ts:367-425`). | Says nothing about how an agent's plugin installer reads the accepted store (G26). | **JUSTIFIED**: constraint J1 |
| 2.11 | One writer at a time per record across processes, and a walk whose starting state another writer replaced is thrown away and run again (`trust-store.ts:310-346`, `trust-store.ts:446-475`). | Atomic replace and a checksum (BD 4.9). | **JUSTIFIED**: constraint J2 |
| 2.12 | The files of a link are read from git objects at its commit, never from the checkout, so a sparse cone does not matter (`walk.ts:251`, `scopes.ts:41-56`). Non-regular files and oversize scopes are violations (`scopes.ts:45-56`). | Same idea: content digest over a listing, plain files only (BD 4.5, BD 4.10). | Match for what the walk reads (G12, G60). G10 is only partly met: see 2.13. |
| 2.13 | A path belongs to a team only when its folder name equals a listed team's exactly (`scopes.ts:29-32`), and nothing refuses two paths that are equal after case folding (`scopes.ts:45-56`). So a pushed `mattstack/teams/Widgets/...` lands in the org unit, which holds, while the `widgets` unit stays accepted and in tree mode (`trust-serve.ts:248-249`). On a disk that folds case, a Mac's default, the pull's checkout writes the pushed bytes over the team's file. A pushed `.gitattributes` changes the bytes of any fresh checkout the same way. | No two listed teams have names equal after case folding (BD 4.4). No two paths of one unit are equal after case folding, and each unit is written to its own folder in the accepted store (BD 4.10). Readers never touch the transport clone (BD 3.3). | **GAP** G10, G22, G23 (AR-1, Critical): with push access alone, a Mac reads pushed bytes as a team's accepted settings. With 8.5 it becomes a signature (AR-2). **GAP** G10, G22 (AR-3, low) for the attributes file. Accepted copies are not reached: they are written from git objects and checked against the link (`trust-store.ts:179-225`). |
| 2.14 | Before the checked pull, the daemon and `rt team pull` read the layout number and the data branch from the marker at the fetched tip, unsigned and unwalked (`layoutGate`, `lib/daemon/home-snapshot.ts:550-556`, asked at `lib/daemon/home-snapshot.ts:1198-1202` and `lib/team/org-pull.ts:86-87`; `lib/team/org-layout.ts:37-41`, `lib/team/org-layout.ts:93-99`). A layout above what this rt reads holds the pull. A root pointer that names another branch moves a Mac that remembers no data branch, by plain git (`lib/team/org-data-branch.ts:214-224`). | Software that knows signing never reads the marker for a verdict. It reads `format` from the authority state, which only an applied `migrate` signed by an admin raises. Any other file it cannot read is left out and looked at again (BD 5.8). | **GAP** G41, G38, G20 (AR-12, High): one pushed commit that raises the number stops every Mac's pull, the owners' Macs included. Nothing is integrated, so nothing reads as unauthorized, nothing is put back, no owner is told, and no rt command gets past it. |

**Recommendation: REDESIGN** to the single log of BD 3.2 and BD 4.2 to 4.5.
The reason is not taste. Closing 2.1 needs a new signed body. Closing the
gaps in area 4 needs somewhere in the history to record a settlement.
Closing area 6 needs a reclaim kind. Closing 2.5 needs one signature over
all scopes. That is four changes to the same record, and the blind design is
what doing them together looks like. Along the way scars 2.2, 2.3, 2.4, 1.8
and most of areas 7 and 8 fall away: `line.ts`, `forge-push-record.ts` as a
source of verdicts, `generation.ts`, the merge picks and the foreign lists.

Gap 2.13 does not wait for that redesign. The build already writes an
accepted copy of every accepted scope (`trust-store.ts:449`). Serving every
reader from those copies closes AR-1 and AR-3 on the reading side now, and
is the first step toward the blind design's one accepted store. Gap 2.14
does not wait either: a Mac should read the layout number and the data
branch only from an org change it has accepted.

Prior art for the same shape: gittuf's reference state log (a signed linear
push log, verified relative to the last verified state), TUF's rule that a
client never replaces trusted metadata with an older version, and
Certificate Transparency's prefix rule (BD 2). The gittuf research verdict
still stands: borrow the log, do not adopt the tool.

### 3.3 Roles and authority

**Ours.** Three roles in the org store's `mattstack.org` block, judged from
the state at the previous link (`walk.ts:253-256`). The rules are in
`authority.ts`: who may sign an org link (`orgLinkRefusal`,
`authority.ts:116-128`), who may sign a team link (`teamLinkRefusal`,
`authority.ts:140-145`), who may change whose keys (`keyChangeRefusal`,
`authority.ts:104-113`). The writer applies the same functions before it
signs (`commit-signed.ts:307-315`).

**Blind design.** The same three roles and the same "org owners are the
admins while none are named" rule, as typed operations with a required role
each (BD 4.4).

| # | Ours | Blind design | Class |
|---|---|---|---|
| 3.1 | Authority is judged from the state before the change, by every Mac (`walk.ts:253-256`). Only an org owner changes the owners, and a malformed roles block is refused (`authority.ts:116-128`). The team list comes from accepted org state. | Same (BD 4.4, BD 5.2). | Match (G1 to G6, G11, G16) |
| 3.2 | What a link did is worked out by comparing two states and the changed paths (`classifyOrgLink`, `authority.ts:88-102`). | Each entry lists typed operations, each with its own rule (BD 4.4). | **PATCH SCAR**: a comparison cannot tell why a key appeared, which is the root of gap 4.3 |
| 3.3 | A link whose signer holds no role, or a team owner's link that touches more than their own key entry, is taken to be a recovery (`authority.ts:89`, `authority.ts:99-101`). Junk from any forge user with a listed key therefore costs a repo-admin check and one push-access check per old owner before it is refused (`walk.ts:276-282`). | A reclaim is its own entry kind (BD 4.3). A file that is not a valid entry costs a lookup, not a forge call (BD 4.10). | **PATCH SCAR** |
| 3.4 | Roles stay in the org store, the file every reader and every unsigned org already uses (`authority.ts:27-32`). | Authority is carried only by the log and "never read from files in the tree" (BD 4.4). | **JUSTIFIED**: constraint J3 |
| 3.5 | Team owners cannot manage who is on their team. | Same (`person.teams` needs an admin, BD 4.4). | Match (L15) |

**Recommendation: REFACTOR.** Keep the role table and the rules for who may
sign what (`orgLinkRefusal`, `teamLinkRefusal`). One rule is an open defect
and changes: `keyChangeRefusal` lets an admin change another admin's or a
team owner's key entry with no forge answer (4.3, F15, AR-6). When the
record changes (3.2), make the kind of a link something it states and the
walk checks, which removes 3.2 and 3.3.

### 3.4 Keys and their confirmation

**Ours.** `keys.json` maps a username to public keys (`manifest.ts:5`,
`authority.ts:10`). A role holder adds or drops their own key with a
self-service link, checked against the forge's live key list
(`key-links.ts:34-61`, `walk.ts:261-275`). An admin may change an admin's or
team owner's entry (`authority.ts:104-113`). A promotion to org owner is
checked against the forge again (`walk.ts:283-285`). A link that needs a
forge answer is judged at the moment each Mac walks it
(`reduceLive`, `walk.ts:178-188`). The newest link's signer must still have
the key listed and push access, else the scope waits for a review
(`walk.ts:317-338`).

**Blind design.** A key record with who added it and on what basis, removal
that cascades to keys added under the removed one, attest, and a freeze
(BD 4.6, R27, R29, R31). Section 5.3 is unsound, so the comparison below is
with P1 to P3.

| # | Ours | Compared with | Class |
|---|---|---|---|
| 4.1 | Nothing in the history ever records that a change was accepted or rejected. A link that needs a forge answer gets `yes` from a Mac that walks it while the key is listed and `no` from one that walks it later (`walk.ts:178-188`, `walk.ts:274-286`). | P2. G66, R10, R19 | **GAP** G66, G21 (F8, L5, L9, L18). P2 cannot hold: there is no settled decision to win. A demoted person with push access can list a key afterwards, and Macs that were away follow their line (L9). |
| 4.2 | A link the forge no longer vouches for is downgraded from "tampered" to "can't bridge" when a later link chains on it and is signed (a) with a key the earlier directory lists for anyone at all, with no check that its signer may sign the org unit (`walk.ts:229-231`), or (b) by the same person with any key the forge lists for them now (`walk.ts:233-243`). | P3. G41. R19: only someone who could have made the change settles it | Three faults. **GAP** G66 (b): two keys that only the forge vouches for confirm each other. **GAP** G41, G38, G5 (a) (AR-4): a team owner chains one link on a forged org link, the org unit reads can't bridge on every Mac, an owner's daemon puts back only tampered (`revert.ts:45-48`), no verb clears it, and every team then reads waiting (`walk.ts:460`). And a **PATCH SCAR**: the mechanism exists only because of 4.1. |
| 4.3 | An admin can put any key under an admin's or team owner's name with no forge answer, and nothing records who added it (`authority.ts:104-113`). The key keeps working after the admin who planted it is removed. | G7, G9, R17, R21, R27; BD 4.6 `added_by` and cascade | **GAP** G9, G34, G66 (F15) |
| 4.4 | A key added by a self-service link carries its owner's whole role from that link on, including 4.3's power over other people's entries. Nobody can reject it: the only judge is the forge's list. | P1 as R37 corrected it. G37, G49, R36, R38 | **GAP** G37, G49, G66. P1 has two sides (R37) and the build guards neither. A thief's new key, once the forge lists it, can drop the owner's keys from the record. Whether the owner's new key ends a stolen old one rests on each Mac's own moment of asking the forge (4.1). No rule over the history alone gives both sides, so what settles it is R38, open with Matt. The case R38 asks about already fails in the build: AR-5's only-owner test (4.12). |
| 4.5 | A lost Mac whose forge sign-in is still alive can register its key again. The command file states this as a known limit (`commands/team-keys.ts:18-21`). There is no freeze. | G37, R31, R35; BD 8.5, BD 10.2 item 12 | **GAP** G37 (F12) |
| 4.6 | Removing or demoting a person deletes their key entry (`commit-signed.ts:291-304`) and, in the same commit with nobody shown anything, signs again every scope they last signed (`commit-signed.ts:251`, `commit-signed.ts:318-327`, `members.ts:211-225`). | G35, R8 | First half matches. Second half: **GAP** G35 (F7) |
| 4.7 | A key reset signs again what the person's own old key signed (`key-links.ts:67-91`, `commands/team-keys.ts:93-97`). | G35 allows it: a person carries their own work over unasked | Match. The mechanism is still a **PATCH SCAR**: in a log, past entries stay valid when a key goes (G21). |
| 4.8 | The newest valid link by someone who lost the key listing or push access holds for an owner's keep or put-back (`walk.ts:317-338`, `revert.ts:45-69`). A second decision before the push is refused (`revert.ts:26-29`). | G36, G46; BD 5.4 `departed-author` | Match, with one **GAP** G36, G66 (AR-13, low): the check holds on "no" and passes on "unreadable" (`walk.ts:317-324`), so a Mac that may not read another person's access accepts what an owner's Mac holds. |
| 4.9 | Private keys live in the login keychain, one per Mac (`keychain-key.ts`). | G32, R28 | Match |
| 4.10 | A key counts as a signing key on GitLab only by its usage type, expired keys are dropped, and only keys rt titled are ever removed (`forge-keys.ts:4-9`, `forge-keys.ts:36-46`, `commands/team-keys.ts:11-12`). | BD 6.4 K3 and F17 leave these "to prove" | **JUSTIFIED**: constraint J4 |
| 4.11 | Key commands keep three files of their own to survive a stop: a reset record with phases, a pending link record, and a lock with process start times (`commands/team-keys.ts:101-122`, `commands/team-keys.ts:332-470`). | One write-ahead journal for every multi-step operation (BD 7.7) | **PATCH SCAR** |
| 4.12 | A self-service link signed with a key the directory already lists asks the forge nothing (`authority.ts:148-151`, `walk.ts:263-264`), and the forge is asked about the signing key only, never about a key the link adds (`walk.ts:275`). So a role holder, or whoever holds their lost Mac, adds a key the forge never listed. The owner's reset drops the Mac's own key and the keys the forge listed, so the planted key stays. When the planted change is the newest on the org unit and the person takes the lost key off the forge, the unit holds as a stale signer's and the person's own reset is refused, because nothing is signed on a unit that is not accepted (`commit-signed.ts:336`, `key-links.ts:59`). | G9, G37, R17. BD 4.6: every added key is listed on its person's account | **GAP** G9, G37 (AR-5, High): a key planted from a lost Mac survives its owner's reset or blocks it. An org's only owner with one Mac then has no way back, by test. |

**Recommendation: REDESIGN.** Nothing here can be patched to meet the
properties, because the record has nowhere to put a decision. The key record
of BD 4.6 (who added a key, on what basis, cascade on removal) is sound and
approved. How a self-registered key is confirmed or ended is settled in
neither design: R37 found that the rebuilt 5.3 meets P1 to P3 as written and
still fails, because P1 was one-sided. That rule waits on R38.

Two parts do not wait and can be fixed in the build now: every key a link
adds is checked against the forge on its person's account (4.3, 4.12), and a
later link changes a unit's verdict only when its signer has authority over
that unit (4.2 a).

### 3.5 Conversion

**Ours.** `scripts/move-to-signed-data.ts` over
`lib/team/signed-conversion.ts`. It shows who holds each role and who last
changed that, then every file per scope and who last changed it
(`signed-conversion.ts:179-198`). It asks at a terminal and has no flag that
answers (`scripts/move-to-signed-data.ts:41-43`). It refuses if the clone or
origin moved since the review (`signed-conversion.ts:266-280`). It signs
every scope in one commit, writes this Mac's record, pushes, and only then
tries to pin the root (`signed-conversion.ts:285-316`).

**Blind design.** BD 8.6: the same review, then the voucher, then publish.

| # | Ours | Blind design | Class |
|---|---|---|---|
| 5.1 | The review, the terminal question with no skip flag, and the refusal when anything moved (`signed-conversion.ts:179-198`, `signed-conversion.ts:266-280`, `scripts/move-to-signed-data.ts:41-43`). | Same (BD 8.6). | Match (G53 first half) |
| 5.2 | Publishes, then pins. A refused pin is reported and "the conversion stands" (`signed-conversion.ts:314-324`). On GitHub and a GitLab personal namespace there is nothing to pin, and it publishes anyway (`scripts/move-to-signed-data.ts:76-80`). | A converter who cannot produce the voucher is stopped before anything is published and told who can (BD 8.6). | **GAP** G53, T6, R9 (F14) |
| 5.3 | What existing Macs accept is decided by 1.3, never by a voucher. | The voucher alone (BD 8.7). | **GAP** G56 (F2), listed under 1.3 |
| 5.4 | The key directory takes every signing key the forge lists for each role holder (`signed-conversion.ts:146-154`). | Only the product's own keys, told apart by title (BD 8.6, forge fact F17). | **GAP** G32 (low): a person's other signing keys gain signing power in the org without their asking. G9 itself is met. |
| 5.5 | Three records cover a stop: the conversion's intent file (`signed-conversion.ts:397-449`), the bootstrap marker with a `pending` prefix (`sign-all.ts:243-272`, `check-org.ts:14-23`), and the trust record's start. Create and recover each add their own (`recover.ts:503-528`). | One journal (BD 7.7). | **PATCH SCAR** (G59 is met; `signed-conversion.ts` had 20 review-round fixes and `sign-all.ts` 9) |
| 5.6 | The conversion runs only on the branch that `main`'s pointer names as the data branch (`signed-conversion.ts:125-141`). | "Only on the live data" (BD 8.6). | **JUSTIFIED**: constraint J5 |

**Recommendation: REDESIGN what vouches** (5.2, 5.3, with area 1), **KEEP
the review** (5.1), and fold 5.5 into one journal when the record changes.

### 3.6 Recovery and reclaim

**Ours.** `rt team recover` (`lib/team/recover.ts`). The caller must be a
repo admin (`recover.ts:260-263`). With a record it chains on the org state
this Mac accepted, or on a newest link held for a departed signer
(`recover.ts:293-298`). With none it walks from the pinned root
(`recover.ts:122-137`). It refuses while any earlier owner or admin has push
access (`recover.ts:299-313`), keeps team owners and the keys the forge
still lists for them (`recover.ts:195-211`, `recover.ts:319-320`), and asks
at a terminal unless `--yes` is passed (`commands/team-recover.ts:169-176`).

**Blind design.** A `reclaim` entry carrying the whole authority state
(BD 4.3), accepted only by a voucher, with three verdicts: applied, stray,
or cannot tell (BD 6.2, R26). A Mac that verified the voucher saves it and
never asks again.

| # | Ours | Blind design | Class |
|---|---|---|---|
| 6.1 | Every Mac that walks a recovery link asks the forge, at that moment, whether its signer is a repo admin and whether each earlier owner and admin still lacks push access (`walk.ts:276-282`). A signer who is no longer a repo admin reads as tampered (`walk.ts:278`). | Judged by its voucher. A Mac that relied on it keeps it. A Mac that cannot tell holds and neither accepts nor undoes (BD 6.2). Only the reclaiming Mac checks the old owners' access (G51). | **GAP** G50, G51, R20, R26 (F9): a real reclaim breaks the day its author changes jobs or a former owner is given access again |
| 6.2 | It keeps team owners and their keys with or without a record (`recover.ts:319-320`, `recover.ts:337-338`), and leaves the roster and its encryption keys as the history had them. | With no saved trust it keeps the data and the list of people, and no role and no key of any kind but the new owners' (BD 8.8, R11, R24). | **GAP** G52 (F10): a rollback can bring a removed team owner back with their keys |
| 6.3 | `--yes` answers the question with no terminal (`commands/team-recover.ts:171-176`). Agents are kept off it only by not being offered the verb. | No flag answers it (BD 7.9). | **GAP** G44, R2 (F1) |
| 6.4 | A recovery with no record works only for a GitLab project in a group, run by a group Owner (`recover.ts:68-81`, `root-pin.ts:38-48`). Elsewhere it refuses, which is the safe failure. | Open in every shape with a voucher (BD 6.2). | **GAP** O6 beyond what T6 allows (F4 fixed, F5 half fixed) |
| 6.5 | Nothing vouches for the recovery link itself. The pin names the root only. | "A reclaim is its own statement" in form B, or the property in form A (BD 6.2). Published only once vouched (G50). | **GAP** G50 |
| 6.6 | Two paths (record, no record) run through one function, with a pending file, a marker to restore, a record to undo, and a resume that judges again (`recover.ts:213-236`, `recover.ts:289-298`, `recover.ts:351-378`, `recover.ts:431-528`). | One entry kind, saved trust written in the same atomic step as the signing, one journal (BD 6.1, BD 7.7). | **PATCH SCAR**: rework 2.1, the highest in the build, with 23 review-round fixes |
| 6.7 | The recovery may chain on a link this Mac holds for a departed signer (`recover.ts:95-99`, `recover.ts:294`). | A reclaim restates every unit, so what it follows does not matter (BD 4.3). | **PATCH SCAR** |
| 6.8 | The reclaiming Mac checks once, before it signs, that no earlier owner or admin has push access, and "could not check" refuses (`recover.ts:299-313`). | Same (BD 8.8). | Match (G51 first half) |

**Recommendation: REDESIGN** to BD 4.3, BD 6.2 and BD 8.8. This is the area
where patching has demonstrably not converged.

### 3.7 Rollback and repair

**Ours.** An owner's daemon puts a tampered scope back with a forward
commit, signed as the next link (`revert.ts:45-58`,
`lib/daemon/team-signing.ts:156-164`). It restores rewritten history by
cherry-picking the lost commits onto the new tip, signing nothing
(`restore.ts:78-156`), and stops when a different valid link already follows
(`restore.ts:102-112`). An org owner settles a stopped restore, a fork or an
undecided merge at a terminal with `rt team adopt` (`lib/team/adopt.ts`,
`commands/team-adopt.ts:117`). Notices go to the scope's owners and the
org's admins and owners only (`notices.ts`).

**Blind design.** The guardian (BD 7.3), restore by putting the lost entry
files back byte for byte (BD 7.5), and a signed `resolve` entry for
competing histories (BD 7.6, R22).

| # | Ours | Blind design | Class |
|---|---|---|---|
| 7.1 | Repair is a commit on top. History is never reset (`revert.ts:41-44`). Only a Mac whose user holds the role repairs (`revert.ts:32-38`, `restore.ts:81-83`). | Same (BD 1 point 7, BD 7.3). | Match (G30, G38, G42) |
| 7.2 | Notices: who, once per event, rate limited, the pusher named from the push record or else the author marked unverified (`notices.ts`, `lib/daemon/team-signing.ts:56-73`). | Same (BD 7.8). | Match (G39) |
| 7.3 | The owner's choice is saved in that Mac's trust record (`trust-store.ts:16`, `trust-store.ts:31-32`, `adopt.ts:228-280`). Other Macs follow only through new anchors. | The choice is a `resolve` entry in the log, and a Mac on the losing side follows it under four conditions (BD 7.6). | **GAP** G43, O12 (R22): narrowed by the blind design, open in ours |
| 7.4 | Restore replays commits with `cherry-pick`, after a first commit that sets each touched scope back (`restore.ts:119-150`), and remembers a stopped restore by mark and tip (`restore.ts:63-76`). The Mac then finds its place again by 2.3. | Put the lost entry files back in one commit (BD 7.5). | **PATCH SCAR** (follows from 3.2) |
| 7.5 | A Mac whose accepted scopes never sat together in one commit reads the history as lost after a restore (as-built spec, known limits; threat model A.2). | Does not arise: one log (BD 5.6). | **PATCH SCAR** behind O11 |
| 7.6 | A link whose files are missing at its commit is invalid and is put back with nobody asked. | A person is offered the put-back (BD 7.3, R33). | No gap: ours writes a link and its files in one commit, so the case is a hand edit |

**Recommendation: REFACTOR.** Keep put-back, notices and the adopt
ceremony's rules. Replace restore and relocation with the prefix rule, and
move the owner's choice into the history, when area 2 changes.

### 3.8 Merging concurrent edits

**Ours.** A clone with commits of its own has its manifests set aside, is
rebased onto the checked tip, and is signed again as one commit
(`resign-rebase.ts:179-258`). Uncommitted work is kept under its own ref
(`resign-rebase.ts:110-129`). Commits ahead of the tip that came from the
remote are left behind, never signed as this Mac's
(`resign-rebase.ts:138-171`).

**Blind design.** A change is an intent. On a lost race the Mac fetches,
folds, rebuilds its entry from the intent and signs again (BD 7.2).

| # | Ours | Blind design | Class |
|---|---|---|---|
| 8.1 | Lose the race, replay your own work on the new tip, sign again. The earlier signature never leaves the Mac. | Same (BD 7.2 step 4). | Match (G57) |
| 8.2 | The replay is `git rebase`, so git's three-way merge resolves two people's edits to one text file, and the daemon keeps its own conflict handling (`resign-rebase.ts:97-107`, `checked-pull.ts:49-50`). | "Merged if the file type has a merger; otherwise that one intent stops" (BD 7.2). No merger is named. | **JUSTIFIED**: constraint J6 |
| 8.3 | Uncommitted work is kept under `refs/mattstack/kept-work/<sha>`, never the stash (`resign-rebase.ts:13-14`). | An outbox private to the Mac (BD 3.3). | **JUSTIFIED** while the clone is a checkout: constraint J7 |
| 8.4 | Merge commits are judged: which parents were ever the tip, which side is foreign, where to cut when the answer is unknown (`line.ts:44-132`), and an owner's merge pick (`walk.ts:522-554`, `adopt.ts:238-239`). | A merge commit is only a tree at the tip (BD 3.2). | **PATCH SCAR** |
| 8.5 | Four separate guards keep a Mac from signing someone else's content as its own: `leaveFetchedBehind` (`resign-rebase.ts:138-171`), `unsignedAhead` (`checked-pull.ts:147-159`), the cherry check (`checked-pull.ts:222-229`) and the reflog scan (`checked-pull.ts:140-141`). | The Mac signs accepted state plus its own intents, "never a listing of a folder that fetch writes to" (BD 7.1). | **PATCH SCAR**, and **GAP** G29, G6, G38 (AR-2, Critical): the guards know a fetched commit only from this record's mark and the tracking ref's reflog, and none looks at bytes a checkout wrote. After 2.13's push, git lists the team's real file as modified, and a team owner's daemon signs it as its user's change (`lib/daemon/team-signing.ts:138`). An admin's or owner's daemon instead puts the org unit back by deleting the stray folder, which on that disk is the team's own, and then signs the team's settings away. Every Mac accepts either. |
| 8.6 | A scope the signer cannot sign is left out and the rest commits (`commit-signed.ts:90-95`). Verbs that must land whole take the commit back (`commitInOrgWhole`, `org-writes.ts:117-121`), but member removal (`members.ts:225`) and the skills sync commit (`lib/skills/sync.ts:263`) use the partial form. | One intent per unit for background capture, so one held unit never keeps another back. A verb's change is one intent and lands whole (BD 7.1). | Match for the daemon's background commit (G57). **GAP** G31 (low) for the two verbs named. |
| 8.7 | The daemon commits whatever changed. No guard on an emptied folder was found in the write path. | A missing folder, or deleting most of a unit, waits for the person's yes (BD 7.1, R25). | **GAP** R25 (low; an accident, not an attack) |

**Recommendation: REFACTOR.** Keep 8.1 to 8.3. Remove 8.4 with area 2.
Gap 8.5 cannot wait for that: the daemon must sign only bytes its user's
own edit produced, never a listing of a folder that a pull writes to. The
blind design gets this from intents (BD 7.1). Short of that, the build needs
a check, before it signs, that every changed byte came from an edit made on
this Mac.

### 3.9 Holds

**Ours.** Outcomes per scope: accepted, unverifiable, stale-signer,
tampered, rewound, cant-bridge, waiting (`types.ts:60-68`). Only a check
that throws, a Mac with no record, or a rewound scope stops the whole pull
(`checked-pull.ts:17-21`, `checked-pull.ts:138-139`). Status says why, since
when, who, which files and what clears it (`status.ts:17-25`,
`status.ts:54-94`).

**Blind design.** BD 5.4.

| Ours | Blind design | Class |
|---|---|---|
| tampered | `content-mismatch` (junk that is not an entry is never a hold: it is stray) | Match |
| stale-signer | `departed-author` | Match (G36) |
| unverifiable | `could-not-check` | Match (G40) |
| rewound, restore stopped | `lost-history`, `competing-histories` | Match (G19, G43) |
| not anchored | `no-anchor` | Match (G24) |
| layout too new, read from the pushed marker before anything is checked (2.14) | `format-too-new`, raised only by an accepted `migrate` | **GAP** G41, counted under 2.14. G54 itself is met. |
| cant-bridge (`walk.ts:180`, `walk.ts:185`): a hold only a new anchor clears, and when every Mac holds there is no Mac to issue one (AR-4) | None. Removed with L5 (BD 10.1) | **GAP** G66 and G41, counted under 4.1 and 4.2 |
| A reclaim the Mac cannot judge reads as tampered (`walk.ts:278`) | `reclaim-cannot-tell` | **GAP** G50, counted under 6.1 |
| waiting, and `pushWaits` (`types.ts:68`, `resign-rebase.ts:24-25`) | Not a hold: the outbox | **PATCH SCAR** (minor) |

A held scope keeps serving its accepted copy while other scopes update, in
both designs (G25).

**Recommendation: KEEP.** The two hold kinds that change do so because of
areas 4 and 6. The can't bridge hold goes with fix 6.

### 3.10 Team code settings

**Ours.** Team code is a `.ts` and `.js` pair in the team's folder. It is
read only from this Mac's copy of the accepted or pending local link, never
from the clone. An unsigned org runs none. A held scope, a missing half or a
stale header gives the app's built-in behaviour
(`.claude/rules/code-settings.md:11-28`).

**Blind design.** BD 8.11: team code is an ordinary change to the team's
unit and runs from the accepted store.

No difference in design: G62 and G63 are met the same way. Team code reads
accepted copies only, so AR-1 does not reach it. The exposure is inherited:
gaps 2.1, 4.3 and 8.5 each get a change signed in a team owner's name, and
team code is the one place where that runs on a teammate's Mac.

**Recommendation: KEEP.**

### 3.11 Freshness

**Ours.** Nothing. The record's `updatedAt` is when the record was saved
(`trust-store.ts:33`), not when a fetch last succeeded and verified. A
search of `lib/team/signing/status.ts`, `notices.ts` and `trust-serve.ts`
finds no staleness warning.

**Blind design.** `last_confirmed`, set when a fetch succeeds, the fold
reaches the tip and every live check it needed ran. Past 72 hours the Mac
warns and says how long it has been. Nothing is held (BD 5.7).

**GAP** G64, R1 (F3).

**Recommendation: REDESIGN**, in the sense that nothing is built: add BD 5.7
as written. It does not depend on any other area.

## 4. What ours knows that the blind design does not

A redesign has to keep these. Each is a constraint, not a mechanism.

- **J1. A pack is installed from a git branch or tag name.** Claude Code
  clones a `git-subdir` source with `--branch`, which never takes a bare
  commit, and it reads a directory source live from its folder. So the
  accepted content of each scope must stay reachable under a ref that only
  this Mac moves, and a same-named branch or tag fetched from origin must
  not shadow it (`trust-store.ts:367-418`). Packs follow the data branch's
  record only, never a trial's (`trust-store.ts:420-425`).
- **J2. Several processes write saved trust on one Mac.** The daemon, the
  CLI and the console server run at once. Saved trust needs a lock across
  processes and a check that the state a walk started from is still the one
  on disk (`trust-store.ts:310-346`, `trust-store.ts:446-461`).
- **J3. Unconverted orgs share every reader.** Roles, the roster and
  settings are read from the org store on signed and unsigned orgs alike
  (`authority.ts:27-32`). A design that moves authority into a log must
  still give readers that view.
- **J4. What "the forge lists this key" means in practice.** GitLab keeps
  one key list for sign-in and signing, so only `signing` and
  `auth_and_signing` keys count, and an expired key is still listed and must
  be dropped (`forge-keys.ts:36-46`, `forge-keys.ts:62-64`). GitHub answers
  404 both for a missing key and for a token without the scope
  (`forge-keys.ts:22-31`, `forge-keys.ts:98-110`).
- **J4b. What "has push access" means in practice.** A GitHub custom role's
  name says nothing, so the permission flags decide
  (`forge-permission.ts:45-61`). A refusal to show someone else's permission
  is told from "not a collaborator" by the caller's own level
  (`forge-permission.ts:105-111`). A GitLab member must be active
  (`forge-permission.ts:133`), and a personal namespace's owner can show as
  Maintainer (`forge-permission.ts:134`, the blind design's K9).
- **J5. Where the data lives is named by an unsigned pointer.** `main` holds
  a pointer to the data branch, and the conversion must run on the branch it
  names (`signed-conversion.ts:125-141`). Under T1 a changed pointer can at
  worst stop a fresh join; nothing may trust it for more. The build trusts
  it for more today (2.14).
- **J6. Text files are merged by git.** Two people's edits to one settings
  store or skill file resolve through git's three-way merge today
  (`resign-rebase.ts:97-107`). The blind design leaves its merger unnamed.
- **J7. The stash is shared.** Every worktree and tool on the Mac shares one
  stash list, so parked work goes under its own ref
  (`resign-rebase.ts:13-14`).

## 5. The as-built findings, checked against the code

| # | Status | Evidence |
|---|---|---|
| F1 | **Confirmed** | `--yes` answers the reclaim question with no terminal (`commands/team-recover.ts:169-176`). |
| F2 | **Confirmed**, both halves | The signer must be an admin in the Mac's own pre-conversion roles (`bootstrap.ts:85`, `bootstrap.ts:149`). The first such candidate that fails its forge check holds the Mac (`bootstrap.ts:159-160`); a link naming a known admin, signed with a key that link's own directory lists, is such a candidate (`bootstrap.ts:88-94`). |
| F3 | **Confirmed** | No warning and no time. See 3.11. |
| F4 | **Fixed** by `a0e45dec4d` (#1317) | GitHub keeps no pin (`root-pin.ts:32`, `root-pin.ts:39`). What is left is 1.5: GitHub has no root anchor. |
| F5 | **Half fixed, half confirmed** | The personal-namespace pin is gone (`root-pin.ts:33`, `root-pin.ts:46`, `a0e45dec4d`). The group pin is still readable only by a group Owner (`root-pin.ts:45`, `recover.ts:76`), which R7 kept for recovery and ruled out as the upgrade's voucher. |
| F6 | **Confirmed** | `types.ts:19`, `authority.ts:10`, `walk.ts:68-70`, `live-checks.ts:69-70`, `forge-keys.ts:48-57`. GitLab's username is resolved to an id only at the moment of asking. |
| F7 | **Confirmed** for removal and demotion | `commit-signed.ts:251`, `commit-signed.ts:318-327`, `members.ts:211-225`. A person's own key reset (`key-links.ts:67-91`) is what G35 allows. |
| F8 | **Confirmed** | `walk.ts:178-188`, `walk.ts:223-246`, `walk.ts:274-286`. AR-13 and AR-14 are a further kind: a verdict that turns on what a Mac's forge sign-in may read. |
| F9 | **Confirmed** | `walk.ts:276-282`. |
| F10 | **Confirmed** | `recover.ts:195-211`, `recover.ts:319-320`, `recover.ts:337-338`. The roster's encryption keys are untouched too (R24). |
| F11 | **Confirmed** | `anchor.ts:20`, `commands/team-anchor.ts:150-155`, `commands/team-anchor.ts:192-199`. Use is counted only by the relay (`commands/team-anchor.ts:216-221`). |
| F12 | **Confirmed** | Stated in the file itself (`commands/team-keys.ts:18-21`). |
| F13 | **Confirmed** | No command regains trust from the root. `rt team recover` refuses while an owner has push access (`recover.ts:306-312`). AR-5 adds a case by test: one commit from a lost Mac leaves an org's only owner with no way back. |
| F14 | **Confirmed** | `signed-conversion.ts:292-324`, `scripts/move-to-signed-data.ts:76-80`. |
| F15 | **Confirmed**, and wider than stated | `authority.ts:104-113`. Only a promotion to org owner asks the forge (`walk.ts:283-285`). Any role holder can also add an unlisted key to their own record (4.12, AR-5). |
| F16 | **Confirmed** | Every forge call in the signing tests goes through fakes (`lib/team/__tests__/forge-fakes.ts`). No test under `lib`, `commands`, `e2e`, `scripts` or `packages/rt-client` reads real forge credentials. |

Fifteen of sixteen stand. #1317 closed F4 and half of F5 by removing an
unsafe anchor, not by supplying a safe one.

### The attack review's findings, mapped

The attack review drove the real code with tests. It confirms F2, F6, F7,
F8, F9, F11 and F15 by test. It found four things this document's first
revision did not have (AR-1, AR-2, AR-4, AR-12), one it had too narrowly
(AR-5), and two that sharpen rows it had (AR-13, AR-14).

| Finding | Its severity | Row here | Fix |
|---|---|---|---|
| AR-1 a case-variant folder is read as a team's settings | Critical | 2.8, 2.13 | 1 |
| AR-2 a role holder's rt signs the pushed bytes, or signs a team's settings away | Critical | 8.5 | 2 |
| AR-3 pushed checkout attributes | Low | 2.13 | 24 |
| AR-4 a team owner stops the org unit, and every team, for good | High | 4.2 | 6 |
| AR-5 an unlisted key added to one's own record survives or blocks the reset | High | 4.12 | 7 |
| AR-6 an admin signs as a team owner | Medium | 4.3 | 7 |
| AR-7 a removal vouches unseen | Medium | 4.6 | 13 |
| AR-8 a reused username | High | 2.1 | 5 |
| AR-9 a reclaim breaks later | High | 6.1, 4.1 | 8, 4 |
| AR-10 an anchor proves no issuer | High | 1.1 | 11 |
| AR-11 the upgrade captured (Critical) or blocked (High) | Critical, High | 1.3 | 3 |
| AR-12 a pushed marker holds every Mac's pull | High | 2.14 | 12 |
| AR-13 a Mac that cannot read someone's access accepts what an owner's Mac holds | Low | 4.8 | 17 |
| AR-14 a pushed merge stops a Mac that cannot read the push record | Medium | 2.2 | 17 |

One rating here differs from the attack review's, and R42 keeps both: fix 7
is High where AR-6 is Medium. The reason is in fix 7. The rule R42 used: an
attack is rated by what it does to the build as it stands, and a fix is
rated by how soon it must land.

## 6. The rulings, checked against the code

R1 to R21 are rulings on what any design must do. R22 to R38 are rulings on
the blind design; for those the table says what the build does today. R39
to R43 are the advisor's reviews of the attack review and of this document.
They rule on findings and ratings, and revisions 2 to 4 carry out the ones
that bear on this document (R40 to R43).

| Ruling | The build today |
|---|---|
| R1 warn on stale state | Not built (F3). |
| R2 reclaim needs a person at a terminal | Not met (F1). |
| R3 push access must not capture or block the upgrade | Not met (F2). |
| R4 a purge is a limit, no flow | Consistent: no purge flow, and restore brings the history back. |
| R5 a GitHub repository variable is not an anchor | Met by `a0e45dec4d`. The real-account proof it asks for has not been run (F16). |
| R6 no pin in a GitLab personal namespace | Met by `a0e45dec4d` (`root-pin.ts:46`). |
| R7 the group pin stays Owner-only | Built as ruled (`root-pin.ts:45`). Its stated consequence holds: it cannot vouch for the upgrade. |
| R8 show and ask on removal | Not built (F7). |
| R9 no publish before vouched | Not met (F14). |
| R10 verdicts must not depend on when a Mac looks | Not met (F8). |
| R11 a reclaim with no saved trust keeps no role or key | Not met (F10). |
| R12 a sole owner has a way back | Not met (F13). |
| R13 account ids | Not met (F6). |
| R14 an anchor proves its issuer | Not met (F11). |
| R15 regaining from the root shows roles and dates | The route does not exist (F13). |
| R16 positions working together are in scope | A scope ruling. It is why 4.3 counts: an admin with push access. |
| R17 every added key is forge-listed | Met at conversion (`signed-conversion.ts:146-154`), promotion (`walk.ts:283-285`, `commit-signed.ts:297-302`), recovery (`recover.ts:203-205`) and a self-service link signed with a new key (`walk.ts:275`). Not met for a self-service link signed with a key already listed, which may add any key (4.12, AR-5), and not met for an admin's edit (F15, AR-6). |
| R18 the upgrade rests on the voucher alone | Not met (F2). |
| R19 a rejection and an acceptance of one change | Nothing is recorded either way. Two competing links are ordered by the push record (`walk.ts:363-365`). |
| R20 a reclaim is judged by a voucher | Not met (F9). |
| R21 a false voucher gains nothing above the role or after it | Not met: nothing records who added a key (4.3). |
| R22 a signed choice between histories | The choice is local to the owner's Mac (7.3). |
| R23 a voucher never confirms a key | No voucher exists. A recovery link carries team owners' keys on the forge's word (`recover.ts:203-205`). |
| R24 a reclaim with no saved trust keeps no encryption keys | Not met: the roster is left as the history had it (`recover.ts:337`). |
| R25 background pickup with two guards | Pickup is built. Neither guard was found (8.7). |
| R26 who may undo an unverifiable reclaim | Not met: it reads as tampered with nobody asked (`walk.ts:278`). |
| R27 a revoked key takes the keys added under it | Not built (4.3). |
| R28 no secure hardware for now | Consistent: login keychain. |
| R29 the reporting key is spared by its own cascade | No cascade exists. |
| R30 junk is written over, by one exact rule | Put-backs go on top and junk stays in git history. What counts as junk depends on live checks (4.1), so the rule is not the same on every Mac. |
| R31 who may freeze new keys | No freeze exists (4.5). |
| R32 a converted org with no voucher holds | Consistent in effect: a Mac past a signed marker holds and asks for an anchor (`checked-pull.ts:71-92`, `bootstrap.ts:17`). |
| R33 signed content never published | Does not arise (7.6). |
| R34 no minimum release enforced | Consistent: the layout marker check only. |
| R35 a waiting key cannot lift a freeze | No freeze exists. |
| R36 the three properties | P2 and P3 are not met (4.1, 4.2). For P1 see R37. |
| R37 P1 is one-sided, and the rebuilt key rules are not approved | The build guards neither side of the corrected P1 (4.4). |
| R38 what ends a lost Mac's key when its owner has no other Mac (open, Matt's to decide) | Today it is the forge's key list at the moment each Mac looks. That is R38's option 1, and it is what G66 does not allow (4.1). |

## 7. The fix list, by severity

Each item names what a fix must prove. "Real accounts" means the forge test
accounts on both forges, in each ownership shape, never a real org. "AR-n's
test passes" means the attack review's test for that finding, which fails
today, passes as a plain test.

Severity uses the attack review's scale. Critical: an account with no role
changes what Macs run. High: a role is taken or kept against the rules, a
unit is stopped for good, or trust is captured. Medium: a rule about keys,
removal or authorship fails inside someone's existing authority. Low: a
nuisance with a narrow window. **Blocks conversion** marks an item that must
be closed before any org converts, whatever its severity.

### Critical

1. **Readers take the working tree** (2.8, 2.13; G22, G23, G10; AR-1).
   With push access alone, on a default Mac disk, a pushed folder changes
   what a Mac reads as a team's accepted settings. Live today on any signed
   org. **Blocks conversion.**
   *Proof:* no reader takes the working tree. AR-1's test passes for every
   reader of `servedRoot`, `servedPath`, `servedTeamRoot` and
   `servedTeamPath` (`trust-serve.ts:260-279`, `trust-serve.ts:337`), which
   the advisor lists as team settings, the pack skills list and the husk
   opt-in. With `HEAD` at the granted commit and a file changed by hand,
   every reader still returns the accepted content.
2. **A Mac signs bytes its user never wrote** (8.5; G29, G6, G38; AR-2;
   R25, R43). After the same push, one of two things happens, depending on
   whose daemon meets it first. A team owner's daemon signs the pushed
   bytes as that person's change. Or an admin's or owner's daemon puts the
   org unit back by deleting the stray folder, which on a default disk is
   the team's own, and then signs the team's settings away. Every Mac
   accepts either, including Macs whose disk does not fold case. It
   outlasts fix 1. **Blocks conversion.**
   *Proof:* a Mac signs only bytes this user's own edit produced. Both of
   AR-2's daemon-round tests pass. A checkout that changed or removed
   bytes on disk is never signed. A clone whose tracking reflog has
   expired, and one moved by a hand pull, never sign a colleague's
   content.
3. **The upgrade can be captured or blocked with push access** (1.3, 5.3;
   G56, T5; F2; AR-11; R3, R18, R42). Capture is Critical; blocking alone
   is High. **Blocks conversion.**
   *Proof:* (a) capture: a history where a member adds themselves as admin
   by hand and then authors a self-consistent conversion is passed over by
   an upgrading Mac; (b) block: a forged conversion published before the
   real one does not use up the Mac's upgrade, and the Mac accepts the real
   one once it is in the history. That is shown for a hand-made admin and
   for an account with no role whose conversion names a known admin and
   carries its own key directory (the F2 row); (c) with real accounts, a
   write-role account cannot produce or change the voucher and a read-only
   member's Mac can read it.
4. **A self-registered key cannot be rejected, and nothing is ever settled**
   (4.1, 4.2 b, 4.4, 4.5; G37, G49, G66; F8, F12; R10, R36, R37).
   **Blocks conversion.** It was blocked on R38. Matt has now ruled R38: a
   printed recovery key (relayed by the shepherd with the approval of this
   document; the rulings log at `3b3f4b008a` does not record it yet). This
   fix follows that ruling, and wherever this document calls R38 open, read
   it as decided.
   *Proof:* the rule chosen under R38 is met, and three tests exist. One,
   both sides of P1 as R37 corrected it: a thief's new key never removes
   the owner's old key for good, and a stolen old key never cancels the
   owner's new key for good. Two, a rejection by a settled person beats an
   acceptance by an unsettled one, whichever was published first. Three,
   two keys that only the forge vouches for cannot confirm each other.
   Then both scenarios end to end. R36's: a lost Mac with a live forge
   sign-in registers a key, the owner reports the loss from another Mac
   within the hour, and the org is not lost. R37's: a sole owner who lost
   their only Mac signs in on a new one, and one pushed commit signed with
   the lost Mac's key does not hand the org back. And for G66: two Macs
   that walk the same history a week apart, with a key delisted in
   between, reach the same state.

### High

5. **Keys and roles follow usernames** (2.1; G65; F6; AR-8; R13). Someone
   who registers a username a role holder gave up, lists a key and has push
   access signs as that person, an org owner included. High as exploited:
   the role holder must give the name up first. **Blocks conversion** all
   the same: the fix changes what every link signs, so it has to land
   before an org's first link.
   *Proof:* AR-8's test passes. With real accounts on each forge, rename a
   role holder, register the old username on a second account with a
   listed key, and show that every Mac rejects a link signed under it and
   that the renamed person still signs. A unit test that no forge call in
   the signing path takes a username as its key.
6. **A link by someone with no authority over a unit changes that unit's
   verdict** (4.2 a; G41, G38, G5; AR-4; R19). A team owner stops the org
   unit on every Mac with two pushed commits. No owner's Mac puts it back,
   no owner can sign past it, and no verb clears it.
   *Proof:* AR-4's two tests pass (an owner's Mac puts the org unit back,
   and an owner's own change is signed past it), with another team's link
   still accepted.
7. **A key can enter a key record with no forge answer, and it outlives
   whoever put it there** (4.3, 4.12; G9, G34, G37; F15; AR-5, AR-6; R17,
   R21, R27, R42, R43). AR-5 is High as an attack too: a key planted from
   a lost Mac survives its owner's reset or blocks it, and an org's only
   owner with one Mac then has no way back. AR-6 is Medium as an attack,
   and the fix is still High: today every Mac also asks the forge about
   the newest link's signer (`walk.ts:317-324`), so a change signed with
   a key an admin planted waits for an owner's review. The rebuild
   removes that check, because it is what breaks G66 (4.1), and then the
   check when a key is added is the only one left.
   *Proof:* every key any link adds is checked against the forge on that
   person's account, whoever signs. AR-5's tests and AR-6's test pass,
   including the reset that a planted key blocks today. AR-5's only-owner
   test is settled by R38 (fix 4): it passes, or the case is recorded as an
   accepted limit. Removing the person
   who added a key ends that key unless someone outside the chain
   confirmed it. A planted key gains nothing when its named person is
   promoted.
8. **A reclaim is judged again by every Mac at its own time** (6.1, 6.5;
   G50, G51; F9; AR-9; R20, R26).
   *Proof:* AR-9's two tests pass. With real accounts, complete a reclaim,
   then (a) remove the reclaimer's repo admin role and (b) give a former
   owner push access again; a Mac that had accepted it keeps it, a Mac
   that meets it afterwards holds without undoing it, and a second repo
   admin's voucher clears the hold. A reclaim no repo admin vouched for is
   never accepted.
9. **A conversion publishes before anything vouches for it, and no forge
   shape gives members a root anchor** (5.2, 1.5, 6.4; G53, T6, T7; F14,
   F4, F5; R5, R9).
   *Proof:* a converter who cannot produce the voucher is stopped with
   nothing pushed, in each ownership shape. With real accounts: forge facts
   F1 and F2 (a write or maintain account cannot set the GitHub custom
   property; a read-only account can read it) and K1 and K2 (a GitLab Guest
   can read the member list; a Maintainer cannot make an Owner).
10. **A reclaim with no saved trust keeps team owners, their keys and the
    roster's encryption keys** (6.2; G52; F10; R11, R24).
    *Proof:* roll a history back to a state that lists a removed team
    owner, reclaim from a Mac with no record, and show the result names no
    team owner, holds no key but the new owners', and re-encrypts secrets
    to nobody who was brought back.
11. **An anchor proves no issuer** (1.1, 1.2, 1.7; T3, G45; F11; AR-10;
    R14).
    *Proof:* AR-10's test passes. An anchor made by anyone who is not an
    admin or org owner in the state it fixes is refused; one signed with a
    key the forge does not list on its issuer is refused; one that
    disagrees with the voucher is refused; the issuer's name is on screen
    before the question.

12. **A pushed marker stops every Mac's pull** (2.14; G41, G38, G20;
    AR-12; R43). One commit from any account with push access raises the
    layout number. Every Mac's pull holds before anything is checked, no
    Mac puts it back, no owner is told, and no rt command clears it. A
    root pointer that names another branch moves a Mac that remembers no
    data branch.
    *Proof:* AR-12's two tests pass. A Mac reads the layout number and
    the data branch only from an org change it has accepted. A marker or
    pointer in a commit it has not accepted is judged like any other
    unauthorized change: held, put back by an owner's Mac, and the owner
    told. A daemon never switches branch because of an unsigned file.

### Medium

13. **A removal vouches unseen for the removed person's last work** (4.6;
    G35, G36; F7; AR-7; R8). Medium: the work was accepted when it was
    signed, and what is lost is the review.
    *Proof:* AR-7's test passes. Removing or demoting a person shows each
    scope their key last signed and what changed in it, and takes keep or
    put back per scope; with no answer nothing is signed again. A person's
    own key reset still carries their work over unasked.
14. **A reclaim can be completed with no person present** (6.3; G44; F1;
    R2). *Proof:* no flag, environment variable or piped input answers any
    of the four human-only decisions; each needs a code typed back; none is
    in a tool list given to agents (a test over the command tree).
15. **A sole owner or admin with no trusted Mac is locked out** (1.4; G49,
    T4; F13; R12, R15). *Proof:* such a person regains trust from the root
    at a terminal, is shown who holds each role and when each unit last
    changed, and needs nobody else.
16. **No warning on stale state** (3.11; G64; F3; R1). *Proof:* with an
    injected clock, a Mac whose fetches fail for 72 hours warns and says for
    how long; a reachable network with a failing verification does not
    count as current; nothing is held.
17. **Verdicts depend on the forge's push record, and on what each Mac's
    sign-in may read** (2.2, 4.8; G15, G17, G66, G41, G36; L4, L18; AR-13,
    AR-14). A merge of a pushed commit with a sibling that was never
    pushed cuts the walk on a Mac that cannot read the push record, while
    a Mac that can read it walks past. An ordinary merge made by hand has
    that shape. Medium, and High if a member's sign-in cannot read the
    push record on a real forge (forge proof 10).
    *Proof:* AR-13's and AR-14's tests pass. Two Macs given the same
    history and different forge answers (full, truncated, unreadable)
    reach the same state or hold; neither accepts what the other
    rejects.
18. **An owner's choice between histories reaches no other Mac** (7.3; G43,
    O12; R22). *Proof:* a Mac on the losing side follows the choice under
    R22's four conditions and tells its user; a Mac where the chooser is not
    an org owner holds.
19. **Units can be mixed across times for a Mac that was away** (2.5; G13,
    O3). *Proof:* a history showing one scope's older valid link beside
    newer links of the others is refused by a Mac that never saw the newer
    state.

### Low

20. **The conversion takes every signing key on each account** (5.4; G32).
    *Proof:* only keys the product made enter the directory (forge fact
    F17 with real accounts).
21. **The org and its trial lines are named by reusable strings** (2.6,
    2.7; G14, G61). *Proof:* a repository made again at the same path, and
    a trial made again under an old name, verify nothing signed for the
    earlier one.
22. **An emptied folder is signed as a deletion** (8.7; R25). *Proof:* an
    unreadable folder is never a deletion, and losing most of a unit waits
    for a yes.
23. **Two verbs can publish part of a change** (8.6; G31). *Proof:* a
    removal or a skills sync that meets a held unit publishes nothing.
24. **A pushed attributes file changes the bytes a fresh checkout writes**
    (2.13; G10, G22; AR-3). Closed for readers by fix 1. *Proof:* AR-3's
    test passes: under pushed attributes, what a reader gets for an
    accepted team equals the bytes its link lists.

### What must be closed before any org converts

- Fixes 1 to 4, the Critical ones.
- Fix 5. It is High as exploited, but it changes the signed link, so it
  cannot follow a conversion.
- The forge proofs below.

G18 and G59, which Matt ruled as preconditions, are met in the build (2.4,
5.5).

### The forge proofs required before any org converts

R5 and the threat model's 7.2 require every forge fact an anchor or a live
check rests on to be proven with real accounts, with a write-role account
refused and a repo admin allowed. None has been run (F16). In the order the
design depends on them, from BD 6.4:

| First | Fact | What fails if it is false |
|---|---|---|
| 1 | K1: a GitLab Guest or Reporter can read the project member list | Every GitLab member needs an anchor from a person (O5). |
| 2 | F1, F2: only a GitHub repo admin can set a custom property value; read access can read it | Form A is not an anchor (T7), or members cannot read it. |
| 3 | F15, K10: what revoking the product's authorization does to the keys it registered | Ending a lost Mac's sign-in could delist every Mac of that person. |
| 4 | F8, K5: account ids are permanent and resolvable | Fix 5 has nothing to stand on. |
| 5 | F7, K3, F17: who can list an account's signing keys, with usage type and title | `listed` and fix 20. |
| 6 | F10: who may read another account's permission on GitHub | L13 and the one GitHub shape that needs form B. |
| 7 | F13, K8, K9: repository ids, namespace kind, the personal-namespace owner shown as Maintainer | The org id and form B on GitLab. |
| 8 | F12, K7: revoking the app revokes its tokens | G37's "ending the sign-in". |
| 9 | F11, K6, F16: push record fields and reach, partial clone | Only notices and transport. |
| 10 | For the build as it stands: whether a member's sign-in can read the push record and another person's permission, or is refused | If the push record is refused, AR-14 is High: an ordinary merge made by hand stops every member's Mac. The permission answer decides which Macs accept a departed signer's change (AR-13). |

The tests of invitations, joins and put-backs through the shipped app that
F16 also names belong in the same run.

## 8. What I would do, in order

1. Close fixes 1 and 2 now. They are live on every org `rt team create` has
   signed, they need no design decision, and the build already writes the
   accepted copies that fix 1 serves from.
2. Run the forge proofs 1 to 4. They decide whether the voucher and account
   ids are available at all, and they cost no design work.
3. Get Matt's decision on R38. The key rules cannot be designed or reviewed
   before it.
4. Then take the key rule through the advisor, with facts 4.1, 4.2, 4.4 and
   4.12 of this document on the table.
5. Decide once whether to adopt the single log (3.2). If yes, areas 1, 4, 5
   and 6 are built on it and areas 3, 7 and 8 shed their scars as a side
   effect. If no, fixes 4, 5, 8 and 19 each need their own change to the
   signed body, and the scars in section 3 stay.
6. Whichever way that goes, these are independent and can start now: fix 6
   (a later link needs authority over the unit), fix 7 (every added key is
   forge-listed), fix 12 (the layout number and the data branch come from
   accepted state), fix 13 (show and ask), fix 14 (the ceremony), fix 16
   (freshness) and fix 20.
7. Keep, untouched: the role table and the rules for who may sign what in
   `authority.ts` (`orgLinkRefusal`, `teamLinkRefusal`), the accepted
   copies, hold reporting, put-back and notices, the conversion's review
   step, rebase and re-sign, kept-work refs, the pack pin tags, the forge
   permission and key-list reading, and team code. Not kept:
   `keyChangeRefusal` changes with fix 7, and `classifyOrgLink` goes when a
   link states its kind (3.3).
