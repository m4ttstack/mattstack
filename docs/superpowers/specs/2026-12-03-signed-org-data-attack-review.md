# Signed org data: attack review

Step 4 of the whole-system design review. This attacks the code as built on
`origin/main` at `a0e45dec4d` (PRs #1306 to #1317) from each role in the
threat model
(`docs/superpowers/specs/2026-12-03-signed-org-data-threat-model.md`), and
says for each guarantee tried whether it holds or how it breaks.

No production code was changed. Every attack that could be tried is a test
that drives the real pull, walk, commit, revert, key-link, anchor and
bootstrap code against temp git repos, a fake forge and an isolated HOME.

## Result

**Fourteen attacks succeed.** Seven are new (AR-1 to AR-4 and AR-12 to
AR-14). Seven confirm, by test, shortfalls the threat model's appendix
already lists (F2, F6, F7, F9 with F8, F11, F15) or sharpen one (G9, G37).

The chain rules themselves held. Across random histories with forks,
rewrites, replays, truncations, reorders, duplicates, stale signers and junk
entries, no walk kept a link nobody with authority signed, went back to an
older link, or called a unit accepted while the tip held something else.
Every break found is at an edge of the chain: what a Mac reads from disk,
what a Mac's own rt signs, what is read before the check runs, what the
forge is asked and when, and where trust starts.

| Id | Severity | Who can do it | Breaks | What happens |
|---|---|---|---|---|
| AR-1 | Critical | Anyone with push access | G22, G23, G10 | A pushed folder whose name differs from a team's only in case makes a Mac read the attacker's bytes as that team's accepted settings, and lets the attacker add files to the team's folder. New. |
| AR-2 | Critical | Anyone with push access | G29, G6, G38 | After AR-1, a team owner's daemon signs the attacker's bytes as that person's change, and every Mac then accepts them. An admin's or owner's daemon signs the team's settings away instead. New. |
| AR-11 (capture) | Critical | Anyone with push access, before the conversion | G56, T5 | A member who made themselves an admin by hand authors the conversion a Mac upgrades to, and is its org owner from then on. Confirms F2. |
| AR-12 | High | Anyone with push access | G41, G38, G20 | One pushed commit that raises the layout number in the marker holds every Mac's pull before anything is checked. No Mac puts it back and no rt command clears it. New. |
| AR-4 | High | A team owner (anyone with a listed key) | G38, G41, G5 | Two pushed commits stop the org unit, and with it every team's changes, on every Mac. No owner's Mac puts it back and no owner can sign past it. New. |
| AR-5 | High | A role holder, or whoever holds their lost Mac | G9, G37 | A role holder can add a key the forge does not list to their own record. A key planted from a lost Mac survives the reset, or blocks the reset; an org's only owner with one Mac then has no way back. Sharpens F15. |
| AR-9 | High | Nobody: it happens by itself | G50, G66, G38, G21 | A reclaim that Macs accepted reads as unauthorized the day a former owner gets push access again, and that former owner's Mac undoes it. Confirms F9, F8. |
| AR-10 | High | Anyone with push access, plus a teammate who accepts a file | T3, T7 | An anchor carries no proof of who made it. A Mac with no saved trust that accepts a forged one takes the forger as org owner. Confirms F11. |
| AR-11 (block) | High | Anyone with push access, before the conversion | G56 | A conversion that names a real admin as its signer, made with a key that is not theirs, leaves every Mac that meets it needing an anchor, even after the genuine conversion. Confirms F2. |
| AR-8 | High | Whoever registers a username a role holder gave up | G65 | The new account, with its own listed key, passes as the old role holder. Confirms F6. Must be fixed before any org converts. |
| AR-7 | Medium | An admin or owner removing someone, without meaning to | G35, G36 | Removing a person signs again, unseen, for every unit that person last signed. Confirms F7. |
| AR-6 | Medium | An org admin (or org owner) | G9, G33 | An admin places a key under a team owner's name and signs as them. Confirms F15. |
| AR-14 | Medium | Anyone with push access | G66, G41 | A pushed merge stops the org unit on any Mac that cannot read the forge's push record, while an owner's Mac walks past it. How many Macs that is depends on the real forge (F16). New. |
| AR-3 | Low | Anyone with push access | G10, G22 | A pushed `.gitattributes` changes the bytes a fresh checkout writes for a team the Mac accepted, and the Mac reads those bytes. New, same cause as AR-1. |
| AR-13 | Low | A person who lost push access and kept a listed key | G36, G66 | A Mac that cannot read another person's access accepts their change, where an owner's Mac holds it for review. New. |

## How this was done

- **Tests.** Five test files beside the signing code's own tests, plus a
  shared kit:
  - `lib/team/signing/__tests__/attack-push-access.test.ts`
  - `lib/team/signing/__tests__/attack-role-holders.test.ts`
  - `lib/team/signing/__tests__/attack-anchors-and-reclaim.test.ts`
  - `lib/team/signing/__tests__/attack-daemon-round.test.ts` (drives the
    daemon's snapshot engine: its pull gate, checked pull, settle step and
    auto-commit)
  - `lib/team/signing/__tests__/property-chain.test.ts`
  - `lib/team/signing/__tests__/attack-kit.ts` (not a test file)
- **An attack that succeeds** is a test that states the guarantee, so it
  fails. It runs through `finding` (bun's `test.failing`), so the suite stays
  green, and its name starts with the finding id. `ATTACK_SHOW=1` runs the
  findings as plain tests and prints the one assertion each breaks on.
- **Each finding test is the proof of its fix.** It keeps its id in its
  name, and a fix turns it from an expected failure into a pass.
- **AR-1 and AR-2 need a disk that folds case** in file names, as a Mac's
  does by default. On a disk that does not, their tests are skipped by id.
- **The attacker's commits are built with git plumbing**, never the work
  tree, so any history a push could produce can be made. The forge is the
  suite's own `FakeLiveChecks`.
- **No finding needs a force push.** rt protects the data branch against
  one (`forge-access-github.ts:138`, `forge-access-gitlab.ts:207`), which
  leaves it to repo admins. Every finding's commits sit on top of the tip.
  The fixtures do force the ref for convenience, and the rows that do need a
  rewrite (L3, the cut and rewritten histories, a merge whose two sides both
  held the tip) say so.
- **Where an existing test already tries an attack**, the tables cite it
  rather than repeat it.
- **Severity** weighs who can do it against what it gives them. Critical: an
  account with no role changes what Macs run or becomes the org's owner,
  with nobody fooled. High: a role is taken or kept against the rules, a
  unit is stopped for good, or trust is captured with a person's help.
  Medium: a rule about keys, removal or authorship fails inside someone's
  existing authority. Low: a nuisance with a narrow window.

Run them from the repo root:

```
bun test lib/team/signing/__tests__/attack-push-access.test.ts \
  lib/team/signing/__tests__/attack-role-holders.test.ts \
  lib/team/signing/__tests__/attack-anchors-and-reclaim.test.ts \
  lib/team/signing/__tests__/attack-daemon-round.test.ts \
  lib/team/signing/__tests__/property-chain.test.ts
```

## Attack trees by role

"Holds" means the attack was tried and failed. "Breaks" names a finding.
"Limit" means the threat model already accepts it (the L and O rows).
Paths under `__tests__` are in `lib/team/signing/`.

### Team member with push access

The widest role: a member's own account, a leaked forge token, a forge role
between push and repo admin, or automation on the forge. It can push any
commit and sign nothing a Mac trusts. It could attack G6, G10, G13, G14,
G17, G19 to G26, G29, G38, G41, G54, G56, G60, G61, G66 and T5.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Push a team's settings under a folder name that differs only in case | `attack-push-access.test.ts`, AR-1 (two tests: the served settings, then reader by reader) | **Breaks** | Critical | G22, G23, G10 |
| Wait for a team owner's daemon to run after that push | `attack-daemon-round.test.ts`, AR-2 (the engine's pull and auto-commit, then the org owner's real put-back); `attack-push-access.test.ts`, AR-2 (`commitSigned` alone) | **Breaks** | Critical | G29, G6, G38 |
| The same push, met by an admin's or owner's daemon | `attack-daemon-round.test.ts`, AR-2 (second test) | **Breaks**: the daemon signs the team's settings file away | Critical | G29, G38 |
| Raise the layout number in the marker, or add a root pointer file that does | `attack-daemon-round.test.ts`, AR-12 (first test). `rt team pull` asks the same gate first (`lib/team/org-pull.ts:86`), by reading. | **Breaks** | High | G41, G38 |
| Add a root pointer file that names another branch, and push that branch | `attack-daemon-round.test.ts`, AR-12 (second test) | **Breaks** on a Mac whose marker and team record name no data branch. A Mac that remembers its data branch does not follow it, by reading (see AR-12). | High | G41, G20 |
| Push a merge of a pushed commit with one never pushed alone | `attack-push-access.test.ts`, AR-14 | **Breaks** on a Mac that cannot read the push record | Medium | G66, G41 |
| Push a `.gitattributes` that re-encodes a team's files on checkout | `attack-push-access.test.ts`, AR-3 | **Breaks** (fresh checkouts only) | Low | G10, G22 |
| Hand edit a unit's files, with or without its manifest | `property-chain.test.ts` (handEdit, junk); `walk.test.ts` "a hand edit with no re-sign is tampered" | Holds | | G6, G38 |
| Put an older signed state back at the tip | `property-chain.test.ts` (replay); `walk.test.ts` "an older manifest re-committed byte-for-byte at the tip is tampered" | Holds | | G13 |
| Sign a well-formed link with a key of their own, or under an admin's name | `property-chain.test.ts` (wrongSigner) | Holds | | G6, G2 |
| Replay a link signed for a trial copy or another org | `property-chain.test.ts` (wrongContext); `walk.test.ts` "a replayed manifest from a trial branch is tampered" | Holds | | G14, G61 |
| Skip or repeat a number in the chain | `property-chain.test.ts` (badCount) | Holds | | G13, G17 |
| Cut the history short, rewrite it, reorder it, or duplicate commits | `property-chain.test.ts` "a history cut short, rewritten or reordered"; `walk.test.ts` "a rewrite that drops an accepted manifest is rewound" | Holds on Macs that accepted the dropped state. A Mac that was away follows a rewrite to an older valid state. | Limit (L2, O2, O3) | G19, G13 |
| Flip the marker back to unsigned and delete the manifests | `attack-push-access.test.ts` "G20" | Holds | | G20, G54 |
| Push tags and a branch under the names packs install from | `attack-push-access.test.ts` "G26" | Holds: the tags are moved back, the branch is set aside | | G26 |
| Get a Mac with unpushed work to rebase onto and sign pushed content | `attack-push-access.test.ts` "G29: a pull that rebases" | Holds | | G29 |
| Crash or stall the check with deep nesting, junk bytes, prototype keys | `attack-push-access.test.ts` "content that tries to break the check"; `walk.test.ts` "a keyless junk link beside hostile store" | Holds, and an owner's change is still taken past the junk | | G60, G41 |
| Make themselves an admin by hand before the conversion, then convert | `attack-anchors-and-reclaim.test.ts`, AR-11 (capture) | **Breaks** | Critical | G56, T5 |
| Publish a conversion that fails its check, to use up Macs' one upgrade. No role and no role edit: name a real admin as the signer. | `attack-anchors-and-reclaim.test.ts`, AR-11 (block, push access alone); AR-11 (block) is the same from a hand-made admin | **Breaks** | High | G56 |
| Convert under the name of someone the Mac never knew as an admin | `attack-anchors-and-reclaim.test.ts` "G56, bounded"; `bootstrap.test.ts` "roles promoted inside the conversion commit do not count" | Holds: it is passed over, and the genuine conversion behind it is still taken | | G56 |
| Repeat unauthorized pushes to cost put-backs and notices | Reasoning: each put-back is one commit; nothing stops the next push | Limit (L14) | | G41 |

### Team owner

Push access, a listed key, and authority over one team. Could attack G1 to
G5, G9, G11, G12, G17, G38, G41 and T7.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Stop the org unit: forge a key change under an admin's name, then build on it with their own key | `attack-role-holders.test.ts`, AR-4 (three tests: no put-back, no owner's change, another team's change waits) | **Breaks** | High | G38, G41, G5 |
| Add a key the forge does not list to their own record | `attack-role-holders.test.ts`, AR-5 (G9) | **Breaks** | High (as AR-5) | G9 |
| Sign a change to the org's files: make themselves admin or owner, drop the owner's key, change the marker, add a file | `attack-role-holders.test.ts` "G5, G2" | Holds | | G5, G2, G4 |
| Sign a change to another team's unit | `attack-role-holders.test.ts` "G5, G1" | Holds | | G5, G1 |
| Move people onto or off their own team | `walk.test.ts` "a team owner's own signed roster move reads as tampered" | Holds | | G5 (L15) |
| Sign a team link in the commit that removes them | `walk.test.ts` "an owner removed by an org link cannot sign a team link in the same commit" | Holds | | G3 |
| Get an org link accepted by naming a team in it that only they could list | `walk.test.ts` "a team listed only by a tampered org link is not a scope" | Holds | | G11, G12 |
| Rewrite history and move the root anchor to match | Reading: #1317 keeps no pin on GitHub (`root-pin.ts:32`), so the write is gone and so is the anchor there | Holds, at the cost of O6 | | T7 (F4) |

### Org admin

Could attack G4, G7, G9, G33 and G34.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Place a key under a team owner's (or another admin's) name and sign as them | `attack-role-holders.test.ts`, AR-6 | **Breaks** | Medium | G9, G33 |
| Make an org owner: add themselves, empty the owners list so admins count as owners, or add a key under the owner's name | `attack-role-holders.test.ts` "G4, G7"; `walk.test.ts` "an admin's key under the org owner's name is tampered", "an admin's link that plants a versioned roles block" | Holds | | G4, G7 |
| Plant a key under a team owner's name, then get that person promoted to org owner | `attack-role-holders.test.ts` "G9: a planted key gains no power"; `walk.test.ts` "a promotion keeping an unlisted key is tampered at the tip" | Holds: the owner's rt drops the unlisted key, and a hand-made promotion that keeps it is refused | | G9 |
| List a second team whose name differs from a real team's only in case | `attack-role-holders.test.ts` "two team names that differ only in case" | Holds: the name is no team (`TEAM_NAME_RE`), so no second unit exists and its folder stays the org unit's. On a disk that folds case the folder is still the real team's, which is AR-1's cause with an admin as the pusher; an admin already has authority over every team. | | G11, G22 |
| After being demoted, sign with a key they planted under someone else's name | Reasoning from the AR-6 test: the link verifies against the planted key, and at the tip the forge says the key is not listed, so it holds as a stale signer. It is never accepted as the newest change, but it is held for an owner's keep or put back, not rejected. | Partly holds | Low | G34, G66 |

### Org owner

The top of the product's own authority, so most of what an owner does is
allowed. What still binds an owner, and what an owner's Mac can be made to
do for someone else, is G9, G29, G33, G35, G38, G44, G46 and G47:

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Sign as another person by placing a key under their name | Reading plus AR-6: `keyChangeRefusal` (`authority.ts:104`) asks for no forge answer, and an org owner may change any entry, another owner's included | **Breaks** (as AR-6, wider) | Medium | G9, G33 |
| Use an owner's or admin's Mac to sign for pushed bytes | `attack-daemon-round.test.ts`, AR-2 (second test). An owner's or admin's Mac holds every team's folder; its daemon puts the org unit back and then signs the team's settings file away. | **Breaks** | Critical | G29, G38 |
| Make a former owner's Mac undo a reclaim | `attack-anchors-and-reclaim.test.ts`, AR-9 (second test) | **Breaks** | High | G38, G21 |
| Have a removal vouch for the removed person's last work | `attack-role-holders.test.ts`, AR-7 | **Breaks** | Medium | G35 |
| Two owners putting back at once fork the chain | `revert.test.ts` "two owners reverting at once end with one revert link" | Holds | | G47 |
| Decide twice on a held change before the push | Reading: `revert.ts:49` refuses a second decision | Holds | | G46 |
| Purge signed history on purpose | Reasoning: other authorized Macs restore it | Limit (L17) | | G42 |
| Reclaim, adopt or accept an anchor without a person | Reading: adopt and anchor accept refuse without a terminal (`commands/team-adopt.ts:117`, `commands/team-anchor.ts:171`); recover takes `--yes` off a terminal (`commands/team-recover.ts:169`) | Reclaim **breaks** as F1 says; the other two hold | (F1) | G44 |

### Removed or demoted member

Had a role and a listed key. May still have push access. Could attack G34,
G35, G36, G19, G65 and G66.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Leave a change behind that the removal vouches for | `attack-role-holders.test.ts`, AR-7 | **Breaks** | Medium | G35, G36 |
| Give up the username; someone else registers it and lists a key | `attack-role-holders.test.ts`, AR-8 | **Breaks** | High | G65 |
| Sign with the removed key after the removal | `attack-role-holders.test.ts` "G34, G35"; `walk.test.ts` "a team link signed by a removed owner after the removal is tampered" | Holds | | G34 |
| Put their own role and key back by hand | `attack-role-holders.test.ts` "G34, G35" | Holds | | G34, G6 |
| Rewrite history so the removal never happened | `attack-role-holders.test.ts` "L3, bounded" | Holds on every Mac that accepted the removal. A Mac that was away follows the rewrite while the person still has push access, and holds it once the forge says they are gone. | Limit (L3) | G19, G36 |
| Fork the chain with a later link of their own | `walk.test.ts` "a demoted admin's M2' pushed after the genuine M2 loses the fork" | Holds | | G17 |
| Keep a role and a listed key, lose push access, and get a change in through someone else's push | `attack-role-holders.test.ts`, AR-13 | **Breaks** on a Mac that cannot read their access: it accepts what an owner's Mac holds | Low | G36, G66 |

### Lost or compromised Mac

Holds a role holder's listed key, a live forge sign-in and saved trust until
the person acts. Could attack G37, G9, G32 and T3.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Before the reset, add a key of the thief's own to the user's record, with someone else's change after it | `attack-role-holders.test.ts`, AR-5 (G37) "a key the lost Mac added" | **Breaks**: the key survives the reset | High | G37, G9 |
| The same, with nothing after it: the planted key is the newest change to the org unit | `attack-role-holders.test.ts`, AR-5 (G37) "a team owner resets"; "AR-5, bounded: an org owner's put-back clears the way" | **Breaks**: the person's own reset is refused until an org owner reviews | High | G37 |
| The same, when the person is the org's only owner and the lost Mac was their only one | `attack-role-holders.test.ts`, AR-5 (G37) "an org's only owner"; "AR-5, bounded: an owner who still has a second Mac" | **Breaks**: no way back is left | High | G37 |
| After the reset, sign with the lost Mac's key | `attack-role-holders.test.ts` "G37, G34" | Holds | | G37, G34 |
| Register a key again through the Mac's live forge sign-in | Cannot be tested without a real forge session. Reading: nothing in rt ends the session. | Untestable here; stands as F12 | | G37 |
| Hand out anchors from the lost Mac's saved trust | Same cause as AR-10: an anchor names no issuer, so one made on a lost Mac is as good as any | **Breaks** (as AR-10) | High | T3 |
| Read the private key off the Mac | Out of reach of a test: tests must not touch the keychain. Where the key lives is the subject of ruling R28. | Untestable here | | G32 |

### Forge admin

Repo admin on the forge, with or without a role in the org. By design a
repo admin can reclaim an org once its owners and admins have lost push
access, and a repo admin can take that access away. The reclaim is a stated
power, not a break. Could attack G50, G51, G52, T6 and T7.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| A real reclaim, then a former owner is given push access again | `attack-anchors-and-reclaim.test.ts`, AR-9 (first test) | **Breaks**: two honest Macs disagree for good | High | G50, G66 |
| That former owner's Mac then acts by itself | `attack-anchors-and-reclaim.test.ts`, AR-9 (second test) | **Breaks**: it puts the org unit back to before the reclaim | High | G38, G21 |
| Reclaim while an owner or admin still has push access | `attack-anchors-and-reclaim.test.ts` "G50"; `walk.test.ts` "a recovery link is accepted only when" | Holds | | G50 |
| Reclaim by someone who is not a repo admin | Same tests; `walk.test.ts` "a recovery link whose signer is not a repo admin is tampered, even before the tip" | Holds | | G50 |
| A reclaim that names no owner | Reading: `orgLinkRefusal` (`authority.ts:121`) | Holds | | G49 |
| A reclaim that keeps team owners and keys a rollback brought back | Not tried: it needs `rt team recover` end to end against a root pin. | Untested; stands as F10 | | G52 |
| Force two sides onto the tip in turn, then push their merge | `attack-push-access.test.ts` "a merge whose two sides both held the tip"; `walk.test.ts` "an undecided merge is cant-bridge and the mark stays before the split" | Holds as designed, at a cost: the org unit stops on every Mac until an owner picks a side at a terminal (G44), the pick moves that owner's Mac alone, and every other Mac needs an anchor issued after it (`commands/team-adopt.ts:231`). It takes a force push, which rt's branch protection leaves to repo admins. | Limit | G41, G43 |
| Write the root pin as less than a repo admin | Reading: GitHub and a GitLab personal namespace keep no pin (`root-pin.ts`); a GitLab group variable needs group Owner | Holds for writes; members cannot read it (F5) | | T7, T6 |

### Outside attacker

No push access and no key. Everything they can try needs a foothold: a
leaked token (then they are the push-access role above), a person who
accepts a file from them, or a username. Could attack T1, T3, T7, G14, G45,
G60 and G65.

| Attack | How tried | Result | Severity | Targets |
|---|---|---|---|---|
| Hand a new or recovering teammate a forged anchor (with an accomplice who can push one commit) | `attack-anchors-and-reclaim.test.ts`, AR-10, and "what that anchor buys" | **Breaks** | High | T3, T7 |
| Register a username a role holder gave up | AR-8 | **Breaks** | High | G65 |
| An anchor for another org, another branch, or history the Mac does not hold | `attack-anchors-and-reclaim.test.ts` "T1, G45"; `anchor.test.ts` "an anchor naming another org identity is refused even with discardRecord" | Holds | | T1, G14 |
| Replace a Mac's saved trust with an anchor, unasked | Same test; `anchor.test.ts` "a Mac holding a record refuses an anchor without discardRecord" | Holds | | G45 |
| Invite someone into a look-alike org of their own | Reasoning: the Mac then trusts the attacker's repo, not the real org. Nothing in the real org is touched. | Out of scope for these guarantees | | |
| Feed junk to the parser | `property-chain.test.ts` "parseManifest never throws on junk" | Holds | | G60 |

## Findings

### AR-1: a case-variant folder makes a Mac read pushed bytes as a team's accepted settings

Critical. Targets G22, G23, G10. New.

- **Attack.** With push access alone, push one commit that adds
  `mattstack/teams/Widgets/settings.team.jsonc` beside the real
  `mattstack/teams/widgets/settings.team.jsonc`.
- **What the check sees.** `scopeOf` (`lib/team/signing/scopes.ts:29`)
  compares names exactly, so the new path is not the widgets team's. It
  falls to the org unit, which reads tampered and serves its accepted copy.
  The widgets unit is untouched in git, stays accepted, and is served from
  the clone's own work tree (`packages/rt-client/src/settings/trust-serve.ts:248`,
  the `tree` mode).
- **What the disk does.** On a disk that folds case, both paths are one
  file. The pull's checkout writes the new entry over it. The pull reports
  only the org unit as held.
- **Result.** `servedTeamPath` returns the clone's file, which now holds the
  attacker's bytes. The test reads `"attacker"` where the signed title is
  `"widgets"`.
- **Why it matters.** This is the adversary the whole design is built
  against, on the default Mac disk, changing what a Mac acts on with no
  signature. The attacker can also add files the team never had: a pushed
  `Widgets/plugin/pack/skills.jsonc` shows up in the widgets team's folder.
- **What it reaches**, each asserted in the "reader by reader" test. In
  `tree` mode (`trust-serve.ts:248`) the clone's folder is what these read:
  - team settings (`readServedTeamStore`, `stores.ts:254`, and the folder
    list at `stores.ts:238`): the attacker's values;
  - the pack's skills list (`active-team.ts:140`): the attacker's file;
  - the husk opt-in (`render-paths.ts:104`): turned on by the attacker's
    file, which makes the daemon load the compile.
- **What it does not reach**, asserted in the same test: readers of the
  accepted copy. Those are team code (`signedTeamRoot`, `code.ts:69`) and
  what installs, the Claude rules and packs (`acceptedTeamCopyRoot`,
  `packs.ts:80`, and the pin tags). The org unit's readers are not reached
  either, because the case-variant folder lands in the org unit and holds
  it.
- **Cause, in one line.** A unit served from the work tree is trusted
  because git's HEAD matches, and nothing compares the bytes on disk with
  the accepted link's file list.

### AR-2: a role holder's rt signs the pushed bytes

Critical. Targets G29, G6, G38. New.

- **Attack.** The same push as AR-1. Nothing more is needed from the
  attacker.
- **What happens.** After the pull, git sees the team's real file as
  modified. The daemon's next round commits what git lists as changed
  inside the roots its user's role owns (`home-snapshot.ts:609`), through
  `spec.signing.commit` (`team-signing.ts:138`) and `commitSigned`. The
  widgets unit is accepted and the tree at HEAD holds its accepted link, so
  nothing holds the commit.
- **Result on a team owner's Mac**, through the real round
  (`attack-daemon-round.test.ts`, first test): the snapshot engine pulls,
  then its auto-commit signs a new widgets link over the attacker's bytes
  with the team owner's key. While the org unit is still held that link
  waits. Once an org owner's Mac puts the org unit back (the test runs the
  real `revertScope`, which that Mac's daemon runs unasked), every Mac
  accepts the link, with `"attacker"` as the team's accepted title and the
  team owner as its signer. That holds on Macs whose disk does not fold case
  too.
- **Result on an admin's or org owner's Mac** (second test): the same
  round's settle step puts the org unit back by deleting the stray folder.
  On this disk that is the team's own folder, so the team's settings file
  goes with it, and the round's auto-commit then signs a widgets link that
  lists no settings file. Every Mac accepts it. One push from an account
  with no role has wiped a team's settings for everyone, under an admin's
  signature.
- **Why it matters.** It turns push access into a signature, names an
  innocent author, and outlasts any fix to AR-1 on the reading side. Which
  of the two results a team gets depends only on whose daemon meets the push
  first.
- **Related ruling.** R25 kept background pickup of edited files and named
  the harm it must not cause: an accident "being signed and sent to every
  teammate as a real change". This is that harm, caused on purpose.

### AR-3: pushed checkout attributes change the bytes a fresh checkout writes

Low. Targets G10 ("files that change what bytes a checkout writes"), G22.
New, same cause as AR-1.

- **Attack.** Push a `.gitattributes` at the repo root that sets
  `working-tree-encoding` for a team's files.
- **What happens.** The file belongs to the org unit, which holds. The team
  stays accepted and served from the work tree. Any fresh checkout of the
  team's file (a new Mac's clone, a sparse cone that widens, a file restored
  after a delete) is written through the attributes. `git status` stays
  clean.
- **Result.** The bytes the Mac reads differ from the bytes the accepted
  link lists. The attacker picks an encoding, not the content, so the usual
  effect is a team's settings that no longer parse on that Mac.
- **Bound.** A Mac that already has the file keeps its bytes until
  something checks the file out again.

### AR-4: a team owner stops the org unit for good

High. Targets G38, G41, G5. New.

- **Attack.** Two commits. First, a key change under an admin's name: a new
  key added to that admin's record, signed with the new key itself. The
  forge does not list it. Second, any org link chained on the first, signed
  with the attacker's own listed key.
- **What the check does.** Alone, the first link reads tampered and is put
  back. With the second on top, `vouched` (`lib/team/signing/walk.ts:223`)
  finds a later link signed by a key the directory listed, so the first
  reads "can't bridge" instead. `vouched` does not ask whether the later
  signer had any authority over the org unit or over that admin's keys.
- **Result, on every Mac.** The org unit is held as can't-bridge. An
  owner's daemon puts back only `tampered` (`revert.ts:47`), so nothing puts
  it back (first test). An owner's own change is refused with "rt can't
  check the org's shared files right now" (second test). `rt team review`
  takes only a stale signer's change and `rt team adopt` takes forks, merges
  and stopped restores, so no verb clears it.
- **It stops every team too** (third test). While the org unit is not
  accepted, a team's link past the last accepted org position reads
  "waiting" (`walk.ts:460`). In the test a second team's own later change,
  signed by its owner, is not accepted. One team owner stops every team's
  changes, not only the org's.
- **Why it matters.** With the org unit stopped, nobody can be removed or
  demoted, including the person who did it, no key can be reset, and no
  team's change lands. A team owner has no authority over the org unit
  (G5), and G41 says unjudgeable content cannot stop a unit for good.
- **What still works.** `walk.test.ts` "a forged self-service link vouched
  by a later link does not hold back the owner's revert" shows the walk
  accepts a hand-made put-back. The product has no path that makes one.
- **Related ruling.** R19 foresaw "a person acting in bad faith could build
  on a change that honest Macs reject" and ruled that only someone who could
  have made the change themselves settles it. As built, any listed key
  counts.

### AR-5: a role holder adds an unlisted key to their own record, and a lost Mac's planted key survives or blocks the reset

High. Targets G9, G37. Sharpens F15, which names only admins.

- **Attack.** A role holder signs a change to their own key record with a
  key the directory already lists, adding a second key the forge never
  listed.
- **Why it passes.** A self-service link signed by a listed key is checked
  against the directory only (`signerKeyFor`, `authority.ts:148`). The forge
  is asked about the signing key when it is new, never about the key being
  added.
- **The fix.** The design comparison's fix 7 covers the key rule
  (`docs/superpowers/specs/2026-12-03-signed-org-data-design-comparison.md`).
- **Lost Mac, with someone else's change after the planted key.** The
  owner's reset (`rt team keys reset`) drops the Mac's own key and the keys
  the forge listed. The planted key is neither, so it stays in the record.
  A later change signed with it is not proven unauthorized: it holds as a
  stale signer's, which an owner can keep. G37 says the lost Mac's signing
  power is ended.
- **Lost Mac, with the planted key as the newest change to the org unit.**
  The person takes the lost key off the forge, as they must. That turns the
  planted change into a stale signer's, the org unit holds, and the person's
  own reset is refused: `commitSigned` signs nothing on a unit that is not
  accepted (`baseHold`, `commit-signed.ts:336`), so `selfServiceKeyLink`
  throws "rt held the key link" (`key-links.ts:59`). Tested through the key
  link step.
  - A team owner or admin then waits for an org owner's
    `rt team review org --put-back`. After it the reset lands and the
    planted key is gone (tested, "AR-5, bounded: an org owner's put-back").
    G37 says the reset needs nobody else.
  - An org's only owner, whose lost Mac was their only one, has no way
    back (tested, "an org's only owner"). The reset is held. Their own
    put-back from the new Mac is refused, because the new key is not in the
    directory. The admin's put-back is refused, because an admin may not
    change an owner's keys. A reclaim is refused while that owner still has
    push access (G50).
  - An owner who still has a second Mac, with a key both the directory and
    the forge list, puts the org unit back from it (tested, "AR-5, bounded:
    an owner who still has a second Mac").
- **Why it is High.** Whoever holds a lost Mac needs one commit to make a
  sole owner's org impossible to recover through the product, or to keep a
  key in any role holder's record past the reset.
- **Open ruling.** The only-owner result is the case ruling R38 asks Matt
  about ("What should end a lost Mac's key when its owner has no other Mac
  and nobody else may manage their keys?"). It already fails in the build.

### AR-6: an admin signs as a team owner

Medium. Targets G9, G33. Confirms F15.

- **Attack.** An admin's ordinary org link adds a key under a team owner's
  name. No forge answer is asked (`keyChangeRefusal`, `authority.ts:104`).
  The admin then signs the team's unit with that key under the team owner's
  name, and once more under their own name so the tip's signer check
  passes.
- **Result.** Every Mac accepts the key under the team owner's name (G9)
  and a team change in the accepted chain that names the team owner as its
  author (G33). The team owner never made it. The test asserts both.
- **Bound.** An admin already has authority over every team's unit, so this
  forges authorship, not access. It cannot reach an org owner's record from
  an admin (G7 holds), and a planted key gains nothing on promotion (tested,
  holds). An org owner can do the same to anyone, another owner included.
- **What the planted key gets alone.** Nothing accepted. In the build today
  a change signed with a planted key, left as the newest, reads as a stale
  signer's and waits for an owner's review. It is accepted only with the
  admin's own signature on top, which the admin can add alone, so the attack
  needs nobody else. The design comparison's fix 7 covers the key rule.

### AR-7: removing a person vouches again, unseen, for what they last signed

Medium. Targets G35, G36. Confirms F7.

- **Attack.** None needed. A team owner signs a change. An admin removes
  them.
- **Result.** The admin's one commit signs the org unit and also re-signs
  the team's unit, files unchanged (`scopesSignedByDemoted`,
  `commit-signed.ts:318`). Nobody is shown what the removed person last
  changed, and afterwards no Mac holds it for review.
- **Related ruling.** R8: show and ask; nothing is approved unseen.

### AR-8: a reused username passes as the old role holder

High. Targets G65. Confirms F6.

- **Attack.** A role holder gives up their username. Another account
  registers it, lists a key of its own, and has push access to the repo.
  It signs a change to "its own" key record, then to the team's unit.
- **Result.** Both are accepted. The forge seam (`LiveChecks`,
  `types.ts:35`) asks by username only, so no code path can tell the two
  accounts apart.
- **Bound.** Without push access under the reused name, the change holds at
  the tip as a stale signer's. An org-wide default of write access removes
  that bound.
- **Severity, and when to fix.** High as exploited: the role holder has to
  give the name up and the new account needs push access. The design
  comparison rates the same defect Critical (its fix 1) because the fix puts
  the forge's account id into every signed link, which cannot be added to
  links already signed. It must be fixed before any org converts.

### AR-9: a reclaim breaks the day a former owner regains access

High. Targets G50, G66, G38, G21. Confirms F9 and F8.

- **Attack.** None needed. A repo admin reclaims an org correctly. Later
  the former owner is given push access again, say as an ordinary member.
- **Result, first test.** A Mac that walked before still holds the reclaim
  as accepted. A Mac that walks after reads it as tampered, because every
  walk asks again whether the earlier owners lost push access
  (`walk.ts:281`).
- **Result, second test.** The former owner's own Mac, away during the
  reclaim, reads it as unauthorized and its put-back (`revertScope`, what
  its daemon runs) signs the org unit back to the state before the reclaim.
  The Macs that accepted the reclaim then read the org unit as tampered in
  turn, so each side keeps undoing the other.
- **Related rulings.** R20 (a reclaim is judged by a voucher) and R26, whose
  reason is this case exactly: "a real reclaim must not be undone by
  software the day its author changes jobs and a former owner's access
  comes back".
- **Note.** `walk.test.ts` "a recovery link is accepted only when the
  signer is repo admin and no prior owner has push access" asserts the flip
  as the intended behavior of the build.

### AR-10: an anchor proves nothing about who made it

High. Targets T3, T7. Confirms F11.

- **Attack.** With push access, push one commit that names the attacker org
  owner, signed with the attacker's own key. Write an anchor file that
  points at it. Get a teammate with no saved trust (a new Mac, or one told
  to take a new anchor) to accept the file.
- **Result.** `acceptAnchor` (`anchor.ts:167`) checks the org's identity,
  the branch, and that the named commit and manifests exist. It checks no
  signature and no issuer. The Mac takes the attacker as org owner and
  accepts the attacker's later changes to any unit. Every Mac with genuine
  trust reads the same history as unauthorized, so the two never agree.
- **Bound.** It needs a person to accept the file at a terminal (G44, G45
  hold). L8 already notes that after a reclaim members are asked to do
  exactly that.

### AR-11: push access before the conversion captures or blocks the upgrade

Capture: Critical. Block: High. Targets G56, T5. Confirms F2. The two
halves are rated apart, as the advisor's ruling R42 asks.

- **Capture (Critical).** While the org is unsigned nothing checks a pushed
  role edit. A member adds themselves as an admin, every Mac pulls it, and
  that state is what each Mac later judges the conversion by. The member
  then authors a conversion that keeps only themselves as admin.
  `bootstrapFromConversion` accepts it as the Mac's first trusted state. It
  takes push access alone, nobody has to be fooled, and the attacker is the
  org's owner on every Mac that upgrades. The design comparison's fix 3.
- **Block (High), with push access alone.** No role and no role edit are
  needed. `judgeConversion` takes the signer's name from the manifest
  (`bootstrap.ts:85`) and checks the signature against the commit's own key
  directory (`bootstrap.ts:88`). So an account with no role publishes a
  conversion that names a real admin as its signer, signed with a key of its
  own that the forged directory lists under that admin. It is a candidate.
  The forge lists no such key for the admin, so the verdict is "no" and the
  Mac holds (`bootstrap.ts:160`). The forged commit stays the earliest
  candidate, so the Mac holds on every later run too, after the genuine
  admin's conversion is in the history it fetches. Tested with no role edit
  ("AR-11 (G56 block, push access alone)") and from a hand-made admin
  ("AR-11 (G56 block)"). Macs stop until each takes an anchor; nothing is
  taken over.
- **Bound.** A conversion under the name of someone the Mac never knew as an
  admin is passed over and does not use up the upgrade: the genuine
  conversion behind it is still taken (tested, holds). Both halves need the
  push to land before the Mac's rt learns about signing.

### AR-12: a pushed marker holds every Mac's pull before anything is checked

High. Targets G41, G38, G20. New.

- **Attack.** With push access alone, push one commit that raises `layout`
  in `mattstack/mattstack.jsonc`, or that adds a root `.mattstack.jsonc`
  saying the same. Nothing is signed.
- **What happens.** Before the checked pull, the daemon asks the layout gate
  about the marker at the fetched tip (`layoutGate`, `home-snapshot.ts:550`,
  asked at `home-snapshot.ts:1202`). `showMarkerAt` takes the root file
  first, then the folder file (`org-layout.ts:37`). A layout above the one
  this rt reads holds the pull. The gate reads the marker as pushed: no
  signature, no walk.
- **Result.** In the test an org owner's daemon skips the pull, twice, with
  "Your org uses layout 99 and this app reads up to 6. Update the app." The
  commit is never integrated, so the org unit never reads as unauthorized,
  nothing is put back, and no owner is told. `rt team pull` asks the same
  gate first (`lib/team/org-pull.ts:86`, by reading), so no rt command gets
  past it either. Every Mac of the org stops taking changes until someone
  pushes the number back by hand with plain git.
- **Second form, a pointer that names another branch.** A root pointer file
  that names another data branch gives a "moved" verdict on a Mac whose own
  marker names no data branch. The pull is held, and the daemon's move
  (`convergeDataBranch`, `lib/team/org-data-branch.ts:214`) then switches
  the clone to the named branch with plain git, unchecked. In the test the
  Mac ends on the attacker's branch, which has no trust record, and serves
  nothing for the team. This is the advisor's missing attack 8a.
  - **Bound.** It needs a Mac whose marker and team record both name no data
    branch, as the test fixture's do. A Mac that remembers its data branch
    does not move (`org-data-branch.ts:224`, by reading), and an org whose
    marker names its data branch gets no "moved" verdict at all
    (`gateVerdict`, `org-layout.ts:97`). The layout form has no such bound.
  - **Main's pointer, flipped.** By reading, no Mac that is on its data
    branch follows main's pointer: `knownDataBranch` and `approvedBranches`
    take the Mac's own record first. What still reads it is a join from an
    invite that names no branch (`join.ts:680`) and `rt team branch use`
    (`trial-branch.ts:120`), each run by a person. Not tested.
- **Why it matters.** G41 says unjudgeable content cannot stop a unit for
  good, and G38 that an owner's Mac puts unauthorized content back unasked.
  Here content nobody judged stops every unit on every Mac, the owners' Macs
  included, and while it stands nobody can be removed and no key reset
  through rt.
- **Why not Critical** (the advisor's ruling R43). Nothing wrong is read or
  signed: each Mac keeps what it last accepted, and one commit made by hand
  clears it.
- **Fix to record** (R43). A Mac reads the layout number, and the data
  branch, only from an org change it has accepted. A marker or pointer in a
  commit it has not accepted is judged like any other unauthorized change:
  held, put back by an owner's Mac, the owner told. A daemon never switches
  branch because of an unsigned file. The two AR-12 tests passing is the
  proof.

### AR-13: a Mac that cannot read someone's access accepts what an owner's Mac holds

Low. Targets G36, G66. New. The advisor's missing attack 8c.

- **Attack.** None needed beyond a change by a person who has lost push
  access and still has a listed key, pushed for them by anyone.
- **What happens.** `signerCheck` (`walk.ts:317`) holds the newest link when
  the signer's push access reads "no" and leaves it unverifiable on
  "unknown". The third answer, "unreadable", is what a Mac gets when it may
  never read another person's permission, and it passes.
- **Result.** In the test an owner's Mac holds the change as a stale
  signer's, and a Mac whose forge answer is "unreadable" accepts it. The two
  never agree on the same history.
- **Bound.** The key check still runs on every Mac, so a person whose key is
  also gone is held everywhere. Which Macs get "unreadable" depends on the
  real forge (F16).

### AR-14: a pushed merge stops a Mac that cannot read the push record

Medium. Targets G66, G41. New. The advisor's missing attack 8d.

- **Attack.** With push access alone and no force push: push a commit, then
  push a merge of it with a sibling that was never pushed by itself. Neither
  changes a signed file. Nobody has to intend it: an ordinary merge made by
  hand, a plain `git pull` with a local commit, has this shape. rt itself
  rebases, so it only comes from hand use of git.
- **What happens.** At a merge with two sides on the line, the walk asks the
  forge's push record which side held the tip (`line.ts:88`). One "yes" and
  one "no" decides it. Any "unknown" or "unreadable" answer cuts the walk at
  the merge (`line.ts:89`).
- **Result.** In the test a Mac that can read the record walks past the
  merge and accepts an admin's change after it. A Mac that reads
  "unreadable" stops: the org unit is held as can't-bridge and the admin's
  change is not accepted. Team changes after it then wait, as in AR-4.
- **What clears it.** `rt team adopt` on that Mac, which is for org owners
  at a terminal. A member's Mac needs an anchor issued after an owner's
  pick (`commands/team-adopt.ts:231`).
- **Bound, and why Medium.** The push record reads "unreadable" when the
  forge refuses the call for good (`forge-push-record.ts:51`). Whether a
  member's token gets that on a real forge is not something the fake can
  say (F16). If it does, this is every member's Mac stopped by one push, and
  High.
- **The two-tips case.** A merge whose two sides both held the tip is
  undecided on every Mac by design, and an owner picks a side (G43, G44).
  Making one takes a force push, which rt's branch protection leaves to repo
  admins. Tested as built ("a merge whose two sides both held the tip"): the
  pick moves that owner's Mac alone.

## Property tests

`lib/team/signing/__tests__/property-chain.test.ts`. The repo has no
fast-check, so the generator is a small seeded one in the kit. A failure
prints its seed; `PROPERTY_SEED=<n>` repeats a run and `PROPERTY_RUNS=<n>`
multiplies how many histories each property tries.

Every property builds random valid histories on one signed org (changes to
either unit by people with authority, and commits that change nothing) and
runs the real `walk`, from a Mac that was away and from one that was caught
up.

| Property | Result |
|---|---|
| A valid history is accepted to its newest link, and walking it in two stretches reaches what one walk does (G16) | Holds |
| Nothing appended with push access is accepted: a hand edit, a junk or cut or flipped manifest, a body edited under the old signature, an older state replayed, a link by an account with no role or by a key the directory never listed, a link signed for a trial copy or another org, a late fork, a skipped or repeated number | Holds; each is tampered and the unit stays on its newest valid link |
| An authorized put-back is taken past whatever was appended (G41) | Holds |
| A history cut short, rewritten without its newest commits, reordered, or with commits duplicated never takes a Mac back or onto an unsigned link; the same commits under new ids stay accepted | Holds |
| A newest link whose signer lost access is held, never accepted and never called unauthorized (G36); a Mac that accepted it earlier keeps it (G21) | Holds. A team's newer links read "waiting" while the org unit is held. |
| `checkShape` passes a link that follows its predecessor and refuses any single change to its count, predecessor, org, branch, unit, file list or generation | Holds |
| `parseManifest` never throws on junk; a signed manifest written with other key order or spacing is the same link or none; one changed character gives no link, the same link, or one whose signature does not verify | Holds |

After every walk the same four checks run, whatever the history:

1. Each unit's kept link chains, link by link, through links people with
   authority signed, down to the conversion.
2. It is never older than the link the Mac came in with.
3. A unit reads accepted only when the tip holds exactly that link and the
   files it lists.
4. A link new to this Mac is accepted only when its signer still has
   access.

## The threat model's shortfalls, cross-checked

| Item | Status after this review |
|---|---|
| F1 (G44, reclaim skippable) | Confirmed by reading: `commands/team-recover.ts:169` takes `--yes` with no terminal. Adopt and anchor accept refuse without one. Not written as a test. |
| F2 (G56) | Confirmed by test, both halves: AR-11. The block half needs no role edit, only push access. |
| F3 (G64, no stale warning) | I found none either: a search of the signing code and the serving code shows no last-confirmed time and no warning about one. |
| F4 (T7 on GitHub) | Closed for writes by #1317, which keeps no pin on GitHub. What is left is O6: no root anchor there. |
| F5 (T6, GitLab pin readable only by a group Owner) | Not re-tested: it needs a real forge. |
| F6 (G65) | Confirmed by test: AR-8. Must be fixed before any org converts. |
| F7 (G35) | Confirmed by test: AR-7. |
| F8 (G66) | Confirmed by test: AR-9. AR-4 is a second case, a verdict that turns on what was pushed later. AR-13 and AR-14 are a third kind: a verdict that turns on what this Mac's forge sign-in may read. |
| F9 (G50, G51) | Confirmed by test: AR-9, including the put-back by the former owner's Mac. |
| F10 (G52) | Not tested: needs `rt team recover` end to end. |
| F11 (T3) | Confirmed by test: AR-10. |
| F12 (G37, forge sign-in) | Not testable here. AR-5 adds a second way a lost Mac keeps a foothold. |
| F13 (G49, T4, sole owner) | Not tested as stated. AR-5 adds a sole-owner case by test: one commit from the lost Mac leaves a sole owner with no way back. |
| F14 (G53) | Not tested. |
| F15 (G9) | Confirmed by test: AR-6. Wider than stated: AR-5 shows any role holder can do it to their own record, and an org owner to anyone's. |
| F16 (real forge) | Still open. Every forge answer here comes from the suite's fake. AR-13 and AR-14 turn on which Macs a real forge answers "unreadable". |

## What could not be tested, and why

- **Anything that needs a real forge**: the root pin's read and write
  rules, push records, a live sign-in on a lost Mac, whether the forge
  really reuses a username. The fake answers what a test tells it to.
- **The keychain**: tests must not touch it, so every key is a file key.
- **The human-only verbs end to end** (`rt team recover`, `rt team adopt`,
  `rt team anchor accept`, `rt team pin-root`): read, not driven.
- **`rt team pull`**: AR-12 is driven through the daemon's pull. That
  `rt team pull` asks the same gate first is by reading.
- **Main's pointer, flipped**: by reading only, see AR-12.
- **Branch protection on a real forge**: that a push-access account cannot
  force push is rt's protection setting, read, not exercised.
- **A disk that does not fold case**: AR-1 and AR-2 are skipped there.

## Changes after the security advisor's review

The advisor ran the finding tests and confirmed all of the first round's
attacks, AR-1 to AR-11. This revision answers its findings (chat message 10153, and ruling
R42):

1. AR-11's block half needs no role edit: new finding test, reworded. Its
   capture half is now Critical (R42).
2. AR-4 stops every team's changes too: new finding test.
3. AR-5's blocked reset is tested through the key link step, with an org
   owner's put-back, a sole owner with one Mac, and a second Mac. The sole
   owner has no way back, so AR-5 is High.
4. AR-2 is driven through the snapshot engine's round, with the org owner's
   real put-back. That showed a second result: an admin's daemon signs the
   team's settings away.
5. AR-1 lists what it reaches and does not, with one assertion per reader.
6. AR-8 stays High and says it must be fixed before any org converts.
7. AR-6 asserts both halves in one comparison.
8. The four attacks the advisor could not rule out:
   - 8a, the data branch pointer: AR-12's second form, with its bound.
     Looking at the gate also found AR-12's first form, which has no bound.
   - 8b, two team names that differ only in case: holds, tested.
   - 8c, a signer check that passes on "unreadable": AR-13.
   - 8d, a merge the push record cannot settle: AR-14, and the two-tips case
     recorded as built.

The advisor checked that revision (R43): every rating stands, AR-12 is High.
Its three small edits are in: the "nothing accepted alone" sentence moved
from AR-5 to AR-6, AR-14 says an ordinary hand merge has the shape, and AR-5
points at R38.
