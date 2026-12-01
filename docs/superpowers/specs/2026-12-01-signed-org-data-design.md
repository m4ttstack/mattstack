# Signed org data

Status: design, 2026-12-01. Follow-on: code settings (a new setting kind
holding a typed TypeScript function, run in a sandbox) builds on this.

## Intent

Shared org data reaches every teammate through the org repo. Today rt refuses
a write to a scope the person does not own (`mayWritePath`,
`packages/rt-client/src/settings/org-roles.ts`), but that check only stops
accidents: anyone with push access to the org repo can hand-edit any team's
settings or pack, and it syncs to everyone within minutes. Under rt's own
access plan (`lib/team/forge-access-plan.ts`) plain members are read-only,
so the people who can push are team owners, admins, and anyone with access
inherited from the forge org or group. A team owner hand-editing another
team's pack, or a removed person whose access lingers, is the real threat.
Team packs are instructions agents act on, and code settings will be
functions boards run.

The goal: someone who is not allowed to change shared org data cannot, even
by editing the repo directly. A change they make is ignored everywhere and
undone.

## Goals

- Everything under the org's managed roots is covered: org settings, every
  team folder (settings, secrets, team pack), `.sops.yaml`, `.claude-plugin`,
  and the data branch's own root files.
- Roles stay as today, with one narrowing: a team owner changes only their
  team's folder; admins and org owners change everything; members are
  blocked with "ask a team owner".
- **Team membership moves to admins and org owners.** Today a team owner may
  add or remove their own team on a person's `mattstack.roster` entry
  (`orgStoreChangeRefusal`, `lib/team/members.ts`, `lib/team/invite.ts` for
  an invitee already on the roster). That allowance is removed from the code
  and takes effect at the new layout: shuffling people between teams is the
  org's job, and a team owner's domain is what sits in their team's folder.
  A team owner who tries gets "ask an org admin". The org scope is then
  signed by admins and org owners only.
- A tampered scope is ignored on every Mac (last accepted state used) and
  reverted in the repo by the next owner's or admin's rt that sees it;
  owners are told who pushed the change.
- Someone removed from the org loses signing power: a new signature of
  theirs stops counting once they lose push access or are removed from the
  roles block.
- An org whose owners and admins are all gone can recover without a
  recovery code.

## Non-goals

- No proposal or approval queue for members' changes (members are blocked).
- User and machine settings are not signed; they never leave the Mac.
- No CODEOWNERS or branch protection; nothing is required of the forge's
  settings.
- Not a defence against the forge or its repo admins: they already control
  the repo.
- Not a defence against a compromised owner forge account or a stolen rt
  OAuth token that can register signing keys: either is signing power.

## Anti-goals

- A teammate clicking through a "keys changed, accept?" prompt as the trust
  step.
- Trust on first use: a Mac with no anchor accepting whatever it fetches.
  There is one stated exception, the upgrade of a Mac that was already in
  the org (Rollout).
- A partially applied tamper: a Mac never runs a mix of good and bad files
  from one scope.
- Reverting legitimate work because something could not be checked.

## Approaches considered

- **Signed commits:** each change a commit signed by the owner; rt walks
  history checking every commit that touches a folder. Rejected: the daemon
  auto-commits and rebases, which drop or confuse signatures.
- **A `.sig` beside every file:** simple, but hundreds of signature files,
  and deleting a file with its `.sig` leaves no trace.
- **One signed manifest per scope (chosen, Matt picked C):** each scope
  holds a manifest listing every file and its hash, signed by whoever made
  the last change. A mismatch names exactly which file was added, changed
  or deleted, and rebases do not matter because manifests, not commits, are
  what get checked.

## Design

### Scopes

- **Team scopes:** one per team listed in the org scope's roles block
  (`mattstack.org` `teams`), at `mattstack/teams/<team>/`. The set of team
  scopes comes from the signed org scope, never from a directory listing.
- **Org scope:** everything under `ORG_MANAGED_ROOTS` that is not inside a
  listed team's folder, plus the data branch's root files
  (`ADMIN_ROOT_FILES`, `.gitignore`, `.gitattributes`). A root
  `.gitattributes` or `.gitignore` can change the bytes a checkout writes,
  so they are signed. A folder under `mattstack/teams/` that the roles block
  does not list (including a name that fails `TEAM_NAME_RE`) is in the org
  scope, absent from its manifest, and so tamper.
- Every path on the data branch falls in exactly one scope.
- **Outside every scope:** only the root pointer `.mattstack.jsonc` on
  `main`, which shares no history with the data branch. It is unsigned and
  never reverted. A Mac never takes trust from it: an existing Mac keeps
  `dataBranch` in its team record, and an invite seals the branch and the
  anchor. A repointed `main` can at worst stop a fresh join, which then fails
  its anchor check.

### Manifests

Each scope has `manifest.json` at its root. The signed bytes are a
canonical encoding of:

- format version;
- the org's identity (forge host and repo path), the branch, and the scope
  path, so a manifest cannot be replayed onto another branch (a trial
  branch onto the data branch), another org, or a fork;
- `seq`: each accepted manifest's `seq` is exactly the previous accepted
  manifest's `seq` plus one;
- the sorted list of `{path, mode, sha256}` for every file in the scope (the
  manifest excluded). Only regular files are allowed: a symlink or a
  submodule entry in a scope is tamper;
- the signer's forge username and key fingerprint.

Secrets files are hashed as stored (ciphertext). Hashes are taken from git
objects at the commit being checked, never from the working tree, so a
narrowed clone can check scopes it has not checked out.

### Keys, the key directory and the forge

- Each owner and admin has one signing key per Mac. rt creates it, keeps
  the private key in the Mac's keychain, and registers the public key on the
  person's forge account as an SSH signing key through OAuth, titled with
  the Mac's name.
- **Key directory:** the org scope holds `keys.json`, mapping each owner's
  and admin's username to their public signing keys. Because it is signed,
  any manifest in history can be checked against the directory as it stood
  at that point, with no forge call, even after the key was removed from the
  forge.
- A key enters the directory only through an admin's or org owner's signed
  change, and their rt adds it only after checking live that the forge lists
  that key on that person's account. A person's own rt asks for this on
  first run (a pending-key notice to admins), much as a join waits for
  approval.
- **Reset:** the owner signs in again; rt removes that Mac's key from their
  forge account and registers a new one; an admin's change swaps it in the
  directory. `--all` removes every key rt registered on the account (a lost
  Mac).
- **Push access** means push permission on the org repo itself, from the
  forge's repo permission API (GitHub's collaborator permission; GitLab's
  project access level, inherited included). It covers an org-owned repo, a
  user-owned repo and outside collaborators the same way.
- **Repo admin** (the backstop) means the forge's top repo permission:
  GitHub `admin` (org owners, repo admins, or the owning user of a personal
  repo), GitLab Owner. Never `maintain` or Maintainer, and never rt's own
  `levelOf` mapping, which folds those into "admin".
- **Who can check what live.** A forge lists anyone's signing keys publicly,
  so every Mac can check that a key is still listed. Reading another user's
  repo permission may need push access (GitHub, for one), so read-only
  member Macs may not be able to check push access. On those Macs the live
  check is "key still listed on the forge"; revocation reaches them through
  the signed roles block and key directory, which an admin updates when
  removing someone.

### The trust record and the anchor

Each Mac keeps a trust record per org, outside the clone: for each scope it
reads or signs, the last accepted commit, `seq`, manifest hash, and a copy of
the scope's files. This Mac's own signed, unpushed state counts as accepted.

**Anchors.** A Mac with no trust record accepts nothing on its own. An
anchor gives it a starting point: the org identity plus, for every scope the
issuing admin has accepted, that scope's `seq` and manifest hash.

- **Join:** the invite carries the anchor.
- **Reinstall or lost record:** the Mac is not anchored. Its shared scopes
  are held (no team settings, packs or code settings load) and a setup row
  says "ask an org admin to re-anchor this Mac". An admin issues a sealed
  anchor the same way as an invite.
- **What makes an anchor trusted:** who handed it over, exactly as with an
  invite. An invite is a code sealed under a fresh key with no admin
  identity in it (`lib/team/invite.ts`); the person trusts the colleague who
  sent it. The anchor must name the org identity the Mac already knows, if
  any.
- **A Mac that holds a trust record refuses an anchor** unless the person
  explicitly discards the record first. This stops someone who forged an
  org state from moving a colleague onto it with a "re-anchor" code.

### Accepting new states: walk the chain

A Mac moves a scope forward by walking, in commit order, every manifest for
that scope in the fetched history after its accepted commit, accepting each
in turn. Commits whose files do not match any manifest (the intermediate
commits a rebase leaves before its re-sign) are skipped; only manifests are
links in the chain. Org scope first, then each team scope.

Each manifest in the walk is accepted when:

1. The files at its commit match it exactly.
2. It names this org, branch and scope, and its `seq` is the previous
   accepted `seq` plus one.
3. **Signature:** it verifies with a key that the key directory, in the org
   state accepted at the previous link, lists for the signer.
4. **Authority:**
   - Org scope: the signer's role is judged by the roles block in the
     previous accepted org state, never the one being accepted, so an edit
     cannot grant itself the role that approves it. The Mac also reruns
     `orgStoreChangeRefusal` on the roles block from the previous accepted
     state to this one, with the signer's prior role, so an admin cannot make
     themselves an org owner by hand.
   - Team scope: the signer's role is judged by the org state accepted at
     the same commit. A team scope is never judged tampered on authority
     grounds while the org scope at that commit is not accepted; it waits.

Walking link by link means a role change in the middle of a pull interval
is applied in order: Carol made admin at seq 12 can sign seq 13, and Mallory
demoted at seq 12 cannot sign seq 13.

**The tip gets a live check too.** After the walk, the newest manifest's
signer must still pass the live check for this Mac (key still listed on the
forge, and push access where this Mac can read it). Historical links never
need one: the key directory carries them.

**First acceptance of a team scope** with no accepted state (a person newly
added to a team, a team the anchor did not cover) walks that scope from its
first manifest (`seq` 1, written at conversion or team creation), with each
link judged by the org state at its commit. A replayed older team state at
the tip breaks the `seq` chain and is tamper.

### Outcomes

- **Accepted:** the walk reaches the tip and the tip passes its live check.
- **Unverifiable:** a check could not run (no network, forge outage, rate
  limit, expired token). The Mac holds at its accepted state, shows "can't
  check <scope> right now", and retries. It never reverts.
- **Stale signer:** the walk is valid but the tip's signer fails the live
  check (left the forge org, lost push access, key removed). This is either
  their last legitimate change or a change made after they were removed, and
  a Mac cannot tell which. The Mac holds at its accepted state, shows
  "<scope>'s latest change was signed by someone who no longer has access",
  and notifies the scope's owners. It never reverts and never re-signs on
  its own. An owner reviews the change, then re-signs or reverts it.
  Removing a person (`rt team members remove`, a demotion, a key reset)
  re-signs every scope that person last signed, as part of the same change,
  so this outcome is rare.
- **Can't bridge:** the Mac's accepted commit is not in the fetched history
  (a rewritten branch) or the walk cannot get from it to the tip. The Mac
  holds and asks for a re-anchor. It never reverts.
- **Tampered:** a check ran and failed (hash mismatch, bad or missing
  signature, a key the directory does not list, no authority, a broken
  `seq` chain, wrong org or branch, a missing manifest, a symlink). The Mac
  holds at its accepted state and shows "<scope> was changed outside
  mattstack".

In every outcome but accepted the whole scope holds, never single files.
After the layout bump, being signed is permanent: a missing manifest is
tamper, never "not yet signed".

### Reverting

Only a tampered outcome reverts. An owner's or admin's rt that sees one, for
a scope it holds the role for:

1. Takes the newest accepted state from the walk (the last good link before
   the tamper), not its own snapshot, which may be stale after time offline.
2. Commits those files on top of the tip, with a manifest signed at that
   state's `seq` plus one. Tampered manifests never count toward `seq`, so a
   huge `seq` in a forged manifest changes nothing. It never resets history,
   which keeps clear of the data-branch guard.
3. Pushes. Other Macs walk past the tampered commit (it matches no accepted
   link) and accept the restore as the next link.
4. Notifies the scope's owners, naming who pushed the bad change from the
   forge's push record where the forge provides one, otherwise the commit
   author marked "unverified".

Two owners restoring at once: the second push rebases, finds the scope
already restored, and drops its commit. Notifications for one scope are
rate-limited, so repeated tampering is noise, never a stall: readers keep
using the accepted state throughout.

### Readers use the accepted state

- **Settings resolver:** reads a scope's files from the working tree only
  when the scope at `HEAD` is the accepted state; otherwise from the trust
  record's copy. A user's uncommitted edits on top only affect their own
  Mac, as today.
- **Team packs:** the generated marketplace entry is pinned to the scope's
  accepted commit sha instead of the data branch ref
  (`generatedMarketplaceRef`), so a tampered pack at the tip is never
  served.
- Board, boxscore and the other apps read through the resolver.
- A Mac checks only the scopes it reads (the org scope and its own teams).
  An owner or admin also checks the scopes it can sign, so it can revert
  them.

### Writes

- Every rt write to a scope (settings, secrets, pack publish, team admin
  verbs, `rt team rename`) updates that scope's manifest and signs it in the
  same commit. A write that touches several scopes signs each one, in one
  commit.
- **Verify before integrating.** A pull fetches, walks every scope the Mac
  reads or signs up to the fetched tip, then integrates. rt signs only on
  top of an accepted base: when the base scope is tampered, an owner's rt
  reverts first, then applies its own change.
- **Concurrent changes.** The pull is a fast-forward or a rebase
  (`home-snapshot.ts`). `manifest.json` is never text-merged: while
  rebasing local commits, rt drops their manifest changes, rebases the other
  files as today, walks the fetched base, and re-signs with `seq` = base
  `seq` + 1. A conflict in a content file stops as today.
- The daemon auto-commits into a scope only on a Mac with a role for it,
  and signs before committing.
- Members are blocked at write time as today; a member's rt never signs.

### Rollout

- Signing ships behind an `ORG_LAYOUT` bump and follows the layout-bump
  runbook (`skills/rt-settings/SKILL.md`, "Changing the org repo's layout").
  An older rt holds its pull (`layoutGate`) instead of writing unsigned
  changes that newer rt would revert.
- The conversion is a script an admin runs on purpose, never an automatic
  write on first launch. It shows, per scope, what is about to be signed
  (the files and who last changed each) and asks before signing. It writes
  the key directory with the keys of every owner and admin who has
  registered one, and signs every scope at `seq` 1, in one commit. The first
  signature blesses the repo as it stands; the review step is the only
  defence against a tamper made before signing existed, and that risk is
  accepted.
- **Existing Macs bootstrap from the conversion commit (the one trust on
  first use).** A Mac that was already in the org has no trust record when
  the conversion lands. It accepts the conversion commit when the signer is
  an admin or org owner in the roles block at the Mac's own pre-bump `HEAD`,
  the signature verifies with a key the forge lists for them, and they pass
  the live check. That becomes its first accepted state, and it walks
  forward from there. A Mac whose older rt held its pull and updates later
  does the same, then walks the later links. This trusts the Mac's own last
  pre-signing state, not whatever it fetches.
- Conversion scripts (`scripts/move-*.ts`) sign as their last step with the
  running admin's key.

### Recovering an org with no owners or admins left

A repo admin on the forge who has rt and a clone of the org repo runs
`rt team recover`. It checks live that no owner or admin in the accepted
roles block still has push access, writes a roles block and key directory
naming the new owners, and signs the org scope. Macs that can read repo
permissions accept it as a recovery link: the signer is a repo admin and no
prior owner or admin still has push access. The `orgStoreChangeRefusal`
rerun is skipped for this link, since the signer has no prior role.
Read-only member Macs cannot run those checks, so the recovered org is
unverifiable for them; the new owner re-anchors each of them, the same way
as a reinstall. The new owners then re-sign team scopes as they change them.

## Known limits

- Roles name forge usernames. A forge rename drops that person's role until
  an admin edits the roles block.
- A rewritten history (no branch protection is required) can hide a
  demotion from a Mac that had not yet walked past it. A Mac whose accepted
  commit disappears gets "can't bridge" and asks for a re-anchor.
- Tampering produces reverts and notifications but never changes what
  anyone runs.
- A Mac that is not anchored runs without shared scopes until an admin
  anchors it.
- After a recovery, member Macs need a re-anchor each.

## Decisions made with Matt

- Code settings and signed org data are separate projects; signed org data
  first.
- Members are blocked, not given proposals.
- A tampered scope is ignored and reverted (not just ignored, not alert
  only).
- Keys are vouched for by the forge through OAuth; an owner resets by
  signing in again.
- Repo admins on the forge are the backstop when no owner is left.
- Coverage is all team and org data, team packs included.
- Approach C, one signed manifest per scope.
- Team owners no longer change team membership; admins and org owners do.

## My calls (the builder may revisit)

- Signing keys are SSH ed25519, one per Mac, so the forges' signing-key
  APIs hold them.
- A signed key directory in the org scope, so history verifies without the
  forge, with the forge checked when a key is added and at the tip.
- Only shared stores are signed; user and machine stores are not.
- A scope holds as a whole, never per file.
- Checks read git objects, not the working tree.
- Ordering is a strict per-scope `seq` chain, never wall-clock time.
- A Mac walks every link, never jumps to the tip.
- Only "tampered" reverts. Unverifiable, stale signer and can't bridge all
  hold.
- A Mac with no trust record needs an admin's anchor (invite or re-anchor),
  except the one-time upgrade bootstrap.
- The root pointer on `main` stays unsigned, for the reason in Scopes.
- Rollout is the admin-run conversion with a review step.

## Left to the builder

- Manifest canonical encoding and signature format (SSHSIG is the natural
  fit).
- Where trust records live and how old copies are pruned.
- How often keys and access are refetched, and the offline cache lifetime.
- The OAuth scopes needed per forge to manage signing keys and read repo
  permissions, the GitLab equivalent of each GitHub call, and exactly which
  checks a read-only member's token can run on each forge.
- How the revert, stale-signer and pending-key notices reach people (chat,
  board, setup row).
- The anchor's sealed format, reusing the invite's sealing.
- Walk performance: caching accepted links so a pull walks only new
  manifests.
