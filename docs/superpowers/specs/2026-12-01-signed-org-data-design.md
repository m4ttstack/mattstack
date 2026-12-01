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
  admin". This keeps the org scope signed by admins and org owners only,
  with no special case in the check.
- A tampered file is ignored on every Mac (last good version used) and
  reverted in the repo by the next owner's rt that sees it; owners are told
  who made the change.
- A fired owner loses power as soon as they leave the forge org.
- An org whose last owner is gone can recover without a recovery code.

## Non-goals

- No proposal or approval queue for members' changes (members are blocked).
- User and machine settings are not signed; they never leave the Mac.
- No CODEOWNERS or branch protection; nothing is required of the forge's
  settings.
- Not a defence against a forge admin: they already control the repo.

## Anti-goals

- A teammate clicking through a "keys changed, accept?" prompt as the trust
  step.
- Trust that depends on something pinned per Mac that cannot change when
  people do (a key pinned at join).
- A partially applied tamper: a Mac never runs a mix of good and bad files
  from one folder.

## Approaches considered

- **Signed commits:** each change a commit signed by the owner; rt walks
  history checking every commit that touches a folder. Rejected: the daemon
  auto-commits, merges and rebases, which drop or confuse signatures, and a
  history walk is slow and fragile.
- **A `.sig` beside every file:** simple, but hundreds of signature files,
  and deleting a file with its `.sig` leaves no trace.
- **One signed manifest per folder (chosen, Matt picked C):** each scope
  holds a manifest listing every file and its hash, signed by whoever made
  the last change. One hash pass checks it; a mismatch names exactly which
  file was added, changed or deleted, which is what the revert needs; merges
  and rebases do not matter because only the end state is checked.

## Design

### Scopes and manifests

- **Team scope:** `mattstack/teams/<team>/`, signed by a team owner of that
  team, an admin or an org owner.
- **Org scope:** the managed roots (`ORG_MANAGED_ROOTS`) minus team folders,
  signed by an admin or an org owner.

Each scope has a `manifest.json` at its root: format version, scope, the
sorted list of `{path, sha256}` for every file in the scope (the manifest
itself excluded), the signer's forge username, signing time, the signer's
key fingerprint, and a signature over the canonical bytes of all of it.
Secrets files are hashed as stored (ciphertext); nothing is decrypted to
check them.

### Keys and the forge

- Each owner and admin has a signing key. rt creates it, keeps the private
  key in the Mac's keychain, and registers the public key on the person's
  forge account as an SSH signing key, through OAuth (rt already has a
  GitHub OAuth app, `lib/setup/github-signin.ts`).
- A Mac checking a signature asks the forge for the signer's signing keys
  (GitHub `GET /users/{name}/ssh_signing_keys`; GitLab user keys with
  signing usage) and whether the signer is still a member of the forge org
  or group that holds the org repo.
- **Reset:** the owner signs in again; rt removes the old key from their
  account and registers a new one. Every Mac picks it up on its next fetch.
- **Offline:** rt checks against the keys and membership it last fetched.

### Trust order

1. A signature counts when the signer holds the role for that scope in the
   org's roles block (`mattstack.org`) **and** the forge confirms the key is
   theirs **and** they are still a member of the forge org.
2. The roles block lives in the org scope, so it is itself signed. When no
   listed owner or admin can sign (all gone from the forge org), rt accepts
   an org manifest signed by a **forge admin** of the org or group (GitHub
   org owner, GitLab group Owner). They already control the repo, so this
   adds no new power.

The only thing pinned on a Mac is the org's identity (forge host and org
path), recorded at join.

### Checking and reverting

- rt checks a scope after every org pull, before anything reads from it
  (settings resolver, pack install, board).
- A scope whose files match a validly signed manifest is used.
- On a mismatch or a bad signature, the Mac uses the last good copy of the
  scope it holds (a last-good snapshot per scope, kept outside the clone)
  and shows "<scope> was changed outside mattstack". The whole scope falls
  back, never single files.
- An owner's or admin's rt that sees the mismatch, and holds the role for
  that scope, restores the last good files, re-signs and pushes, then
  notifies the scope's owners naming the commit author of the bad change.
- Members are blocked at write time as today; a member's rt never signs.

### Writes

- Every rt write to a scope (settings, secrets, pack publish, team admin
  verbs) updates that scope's manifest and signs it in the same commit.
- The daemon's auto-commit signs before committing; a Mac without a role
  for the scope never auto-commits into it.
- **Two owners at once:** when a pull brings in another owner's validly
  signed manifest and this Mac has local signed changes to the same scope,
  rt merges the files as today, checks both sides were validly signed, and
  re-signs the merged result.

### Rollout

- Existing orgs are unsigned. After the update, the first owner's or
  admin's rt to start signs every scope as it stands.
- Until a scope has its first manifest, Macs accept it unsigned and show
  "not yet signed".
- New owners: an existing owner's signed change to the roles block adds
  them; their rt registers a key on first run.

## Decisions made with Matt

- Code settings and signed org data are separate projects; signed org data
  first.
- Members are blocked, not given proposals.
- A tampered scope is ignored and reverted (not just ignored, not alert
  only).
- Keys are vouched for by the forge through OAuth; an owner resets by
  signing in again.
- Forge admins are the backstop when no owner is left.
- Coverage is all team and org data, team packs included.
- Approach C, one signed manifest per scope.
- Team owners no longer change team membership; admins and org owners do.

## My calls (the builder may revisit)

- Signing keys are SSH ed25519, so the forge's existing signing-key APIs
  hold them.
- Only shared stores are signed; user and machine stores are not.
- Fallback is per scope, not per file.
- The last-good snapshot lives outside the org clone, so a `git clean` or a
  hard reset cannot remove it.
- **Check git objects, not the working tree.** Hashes are taken from the
  scope's tree at the fetched commit (`git ls-tree`/`git show`), so a
  member's sparse cone can still check `.claude-plugin` and other folders,
  and uncommitted local edits are never tamper. "Last good" per scope is a
  commit sha plus the copy of its files.
- **No rollback to an older signed state.** Each manifest names the hash of
  the manifest it replaces and must be signed later than the last good one
  a Mac holds. A force-push or a repointed data branch that brings back an
  older, validly signed tree is treated as tamper. The root pointer
  `.mattstack.jsonc` and `ADMIN_ROOT_FILES` join the org scope.
- **Revert is a new commit on top**, never a reset, so it stays clear of
  the data-branch guard. Two owners restoring at once: the second push
  rebases, finds the scope already restored, and drops its commit.
- **Older rt during rollout:** signing ships behind an `ORG_LAYOUT` bump, so
  an owner's older rt holds its pull instead of writing unsigned changes
  that newer rt would revert. It follows the layout-bump runbook.
- **Conversion scripts and `rt team rename` sign** as their last step, with
  the running admin's key, across every scope they touched, in one commit.

## Left to the builder

- Manifest canonical encoding and signature format (SSHSIG is the natural
  fit).
- Where the last-good snapshots live and how they are pruned.
- How often keys and membership are refetched, and cache lifetime offline.
- The OAuth scopes needed per forge to manage signing keys and read
  membership, and the GitLab equivalents of each GitHub call.
- How the revert notification reaches owners (chat, board, setup row).
