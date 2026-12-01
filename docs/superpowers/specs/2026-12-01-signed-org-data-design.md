# Signed org data

Status: design, 2026-12-01. Follow-on: code settings (a new setting kind
holding a typed TypeScript function, run in a sandbox) builds on this.

## Intent

Shared org data reaches every teammate through the org repo. Today rt refuses
a member's write to a team folder (`mayWritePath`,
`packages/rt-client/src/settings/org-roles.ts`), but that check only stops
accidents: anyone who can push to the org repo can hand-edit a team's
settings or pack, and it syncs to everyone within minutes. Team packs are
instructions agents act on, and code settings will be functions boards run,
so a hand edit by someone without the role is a real risk.

The goal: someone who is not allowed to change shared org data cannot, even
by editing the repo directly. A change they make is ignored everywhere and
undone.

## Goals

- Everything under the org's managed roots is covered: org settings, every
  team folder (settings, secrets, team pack), `.sops.yaml`, `.claude-plugin`.
- Roles stay as today, with one narrowing: a team owner changes only their
  team's folder; admins and org owners change everything; members are
  blocked with "ask a team owner".
- **Team membership moves to admins and org owners.** Today a team owner may
  add or remove their own team on a person's `mattstack.roster` entry
  (`orgStoreChangeRefusal`, `lib/team/members.ts`, `lib/team/invite.ts` for
  an invitee already on the roster). That allowance is removed: shuffling
  people between teams is the org's job, and a team owner's domain is what
  sits in their team's folder. A team owner who tries gets "ask an org
  admin". The org scope is then signed by admins and org owners only.
- A tampered scope is ignored on every Mac (last accepted state used) and
  reverted in the repo by the next owner's or admin's rt that sees it;
  owners are told who pushed the change.
- Someone removed from the org repo loses signing power at once: a new
  signature of theirs stops counting as soon as they lose push access.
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
- A partially applied tamper: a Mac never runs a mix of good and bad files
  from one scope.
- Reverting legitimate work because something could not be checked.

## Approaches considered

- **Signed commits:** each change a commit signed by the owner; rt walks
  history checking every commit that touches a folder. Rejected: the daemon
  auto-commits and rebases, which drop or confuse signatures, and a history
  walk is slow and fragile.
- **A `.sig` beside every file:** simple, but hundreds of signature files,
  and deleting a file with its `.sig` leaves no trace.
- **One signed manifest per scope (chosen, Matt picked C):** each scope
  holds a manifest listing every file and its hash, signed by whoever made
  the last change. One hash pass checks it; a mismatch names exactly which
  file was added, changed or deleted; rebases do not matter because only the
  end state is checked.

## Design

### Scopes

- **Team scopes:** one per team listed in the org scope's roles block
  (`mattstack.org` `teams`), at `mattstack/teams/<team>/`. The set of team
  scopes comes from the signed org scope, never from a directory listing.
- **Org scope:** everything under `ORG_MANAGED_ROOTS` that is not inside a
  listed team's folder. A folder under `mattstack/teams/` that the roles
  block does not list (including a name that fails `TEAM_NAME_RE`) is
  therefore in the org scope, absent from its manifest, and so tamper.
- Every path under the managed roots falls in exactly one scope.
- **Outside every scope:** the root pointer `.mattstack.jsonc` on `main`
  and `ADMIN_ROOT_FILES`. They are unsigned and never reverted. This is
  acceptable because a Mac never takes trust from them: an existing Mac
  keeps `dataBranch` in its team record, and an invite seals the branch and
  the trust anchor (below). A repointed `main` can at worst stop a fresh
  join, which then fails its anchor check.

### Manifests

Each scope has `manifest.json` at its root. The signed bytes are a
canonical encoding of:

- format version;
- the org's identity (forge host and repo path), the branch, and the scope
  path, so a manifest cannot be replayed onto another branch (a trial
  branch onto the data branch), another org, or a fork;
- `seq`, a per-scope counter that each new manifest raises by at least one;
- the sorted list of `{path, mode, sha256}` for every file in the scope (the
  manifest excluded). Only regular files are allowed: a symlink or a
  submodule entry in a scope is tamper;
- the signer's forge username and key fingerprint.

Secrets files are hashed as stored (ciphertext). Hashes are taken from the
scope's tree in git objects at the commit being checked, never from the
working tree, so a narrowed clone can check scopes it has not checked out.

### Keys and the forge

- Each owner and admin has one signing key per Mac. rt creates it, keeps
  the private key in the Mac's keychain, and registers the public key on the
  person's forge account as an SSH signing key through OAuth, titled with
  the Mac's name.
- **Reset:** the owner signs in again; rt removes that Mac's key from their
  account and registers a new one. `--all` removes every key rt registered
  on the account (a lost Mac).
- **Access** means push permission on the org repo itself, read from the
  forge's repo permission API (GitHub's collaborator permission for the
  repo; GitLab's project access level, inherited from groups included). This
  covers an org-owned repo, a user-owned repo and outside collaborators the
  same way, matching how `rt team members add/remove` grants and revokes
  access.
- **Repo admin** (the backstop) means the forge's top repo permission:
  GitHub `admin` (org owners, repo admins, or the owning user of a personal
  repo), GitLab Owner. Never `maintain` or Maintainer, and never rt's own
  `levelOf` mapping, which folds those into "admin".

### The trust record and the anchor

Each Mac keeps a trust record per org, outside the clone: for each scope it
reads, the last accepted commit, `seq`, manifest hash, and a copy of the
scope's files.

A Mac with no trust record accepts nothing on its own. Its anchor comes
from an admin:

- **Join:** the invite, already sealed by an admin, also carries the org
  scope's `seq` and manifest hash at invite time. The joining Mac accepts
  that org manifest (it must be in the fetched history), then moves forward
  from it by the normal rules.
- **Reinstall or lost record:** the Mac is treated as not yet anchored. Its
  shared scopes are held (no team settings, packs or code settings load) and
  a setup row says "ask an org admin to re-anchor this Mac". An admin issues
  a sealed anchor the same way as an invite.

### Accepting a new manifest

A Mac accepts a scope's new state only when all of these hold:

1. The files at the commit match the manifest exactly.
2. The manifest names this org, branch and scope, and its `seq` is greater
   than the accepted `seq` (equal is fine when the manifest is identical).
   A Mac that missed several manifests just compares with its accepted
   `seq`; it does not need the ones in between.
3. **Authority**, checked live against the forge at acceptance time:
   - The signer's key is on their forge account and they have push access.
   - For the org scope, the signer's role is judged by the roles block in
     the Mac's **accepted** org scope, never the one being accepted, so an
     edit cannot grant itself the role that approves it. The verifying Mac
     also reruns `orgStoreChangeRefusal` on the roles block, from accepted
     to new, with the signer's prior role, so an admin cannot make
     themselves an org owner by hand.
   - For a team scope, the signer's role is judged by the org scope just
     accepted at the same commit. The org scope is always checked first.
4. **Recovery case:** an org manifest whose signer holds no role in the
   accepted roles block is still accepted when the signer is a repo admin
   on the forge **and** a live check shows that no owner or admin in the
   accepted roles block still has push access.

Authority is judged when a Mac accepts a manifest. An accepted state stays
good afterwards, even when its signer later leaves, is demoted or resets
their key, so nothing has to be re-signed when people change. Re-checking
an accepted state offline uses the cached keys; accepting a new state
always needs a live lookup.

### Three outcomes

- **Accepted:** the state passes every check. It becomes the accepted state.
- **Unverifiable:** a check could not run (no network, forge outage, rate
  limit, expired token). The Mac holds at its accepted state, shows "can't
  check <scope> right now", and retries. It never reverts.
- **Tampered:** a check ran and failed (hash mismatch, bad or missing
  signature, a key the forge does not list, no authority, `seq` not
  greater, wrong org or branch, a missing manifest, a symlink). The Mac
  holds at its accepted state and shows "<scope> was changed outside
  mattstack". The whole scope holds, never single files.

After the layout bump, being signed is permanent: a missing manifest is
tamper, never "not yet signed".

### Reverting

An owner's or admin's rt that sees a tampered scope it holds the role for:

1. Finds the newest commit in the fetched history whose state for that
   scope is accepted by the rules above (not its own snapshot, which may be
   stale after time offline).
2. Commits those files on top of the tip, with a manifest signed at `seq` =
   the highest `seq` seen for the scope plus one. It never resets history,
   which keeps clear of the data-branch guard.
3. Pushes. Other Macs accept the restore as a normal new state.
4. Notifies the scope's owners, naming who pushed the bad change from the
   forge's push record where the forge provides one, otherwise the commit
   author marked "unverified".

Two owners restoring at once: the second push rebases, finds the scope
already accepted, and drops its commit. Notifications for one scope are
rate-limited, so repeated tampering by a member is noise, never a stall:
readers keep using the accepted state throughout.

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
- **Verify before integrating.** A pull fetches, checks every scope the Mac
  reads or signs at the fetched tip, then integrates. rt signs only on top
  of an accepted base: when the base scope is tampered, an owner's rt
  reverts first, then applies its own change.
- **Concurrent changes.** The pull is a fast-forward or a rebase
  (`home-snapshot.ts`). `manifest.json` is never text-merged: while
  rebasing local commits, rt drops their manifest changes, rebases the other
  files as today, checks the fetched base, and re-signs with `seq` = base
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
  (the files and who last changed each) and asks before signing. The first
  signature blesses the repo as it stands; the review step is the only
  defence against a tamper made before signing existed, and that risk is
  accepted.
- The conversion also drops the team-owner roster allowance and signs every
  scope at `seq` 1, in one commit.
- Conversion scripts (`scripts/move-*.ts`) sign as their last step with the
  running admin's key.

### Recovering an org with no owners or admins left

A repo admin on the forge who has rt and a clone of the org repo runs
`rt team recover`. It checks live that no owner or admin in the accepted
roles block still has push access, writes a roles block naming the new
owners, and signs the org scope. Other Macs accept it by the recovery case
above. The new owners then re-sign team scopes as they change them; the old
team manifests stay accepted until then.

## Known limits

- Roles name forge usernames. A forge rename drops that person's role until
  an admin edits the roles block.
- A member can tamper repeatedly; it produces reverts and notifications but
  never changes what anyone runs.
- A Mac that is not anchored runs without shared scopes until an admin
  anchors it.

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
- Only shared stores are signed; user and machine stores are not.
- A scope holds as a whole, never per file.
- Checks read git objects, not the working tree.
- Ordering is a per-scope `seq`, never wall-clock time.
- Authority is judged at acceptance time; accepted states never expire.
- Unverifiable never reverts.
- A Mac with no trust record needs an admin's sealed anchor (invite or
  re-anchor); there is no trust on first use.
- The root pointer on `main` stays unsigned, for the reason in Scopes.
- Rollout is the admin-run conversion with a review step.

## Left to the builder

- Manifest canonical encoding and signature format (SSHSIG is the natural
  fit).
- Where trust records live and how old copies are pruned.
- How often keys and access are refetched, and the offline cache lifetime.
- The OAuth scopes needed per forge to manage signing keys and read repo
  permissions, the GitLab equivalent of each GitHub call, and whether a
  member's token can read another user's repo permission on each forge. If
  a forge does not allow that, say so in the plan: the access check then
  falls back to the roles block alone, and removal from the roles block is
  the revocation path on that forge.
- How the revert notification reaches owners (chat, board, setup row).
- The anchor's sealed format, reusing the invite's sealing.
