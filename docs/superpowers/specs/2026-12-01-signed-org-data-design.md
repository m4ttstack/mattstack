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
  signed by admins and org owners only, except a team owner's
  self-service link changing their own key entry.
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
- **Org scope:** everything on the data branch that is not inside a listed
  team's folder: `ORG_MANAGED_ROOTS`, the root files (`ADMIN_ROOT_FILES`,
  `.gitignore`, `.gitattributes`) and any stray file anywhere. A root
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
- `prev`: the hash of the manifest it replaces (absent only at `seq` 1).
  The `prev` links form a hash chain per scope, so every earlier state of a
  scope is fixed by the hash of any later accepted manifest;
- the sorted list of `{path, mode, sha256}` for every file in the scope (the
  manifest excluded). Only regular files are allowed: a symlink or a
  submodule entry in a scope is tamper;
- the signer's forge username and key fingerprint;
- `generation`, in a team's manifest only: the hash of the org link that
  added (or re-added) the team. Every link of one generation of a team names
  the same org link, and a team's first link counts only when it names the
  org link that added the team in the history being walked: the newest
  walked org link that added it back, or else the one found by following the
  org chain's `prev` hashes back from the first walked org link. A retired
  generation's root names the org link that added the old team, so it can
  never root the re-created one, even after a rewrite. When that org link
  cannot be traced, the team holds as can't bridge.

Secrets files are hashed as stored (ciphertext). Hashes are taken from git
objects at the commit being checked, never from the working tree, so a
narrowed clone can check scopes it has not checked out.

### Keys, the key directory and the forge

- Each owner and admin has one signing key per Mac. rt creates it, keeps
  the private key in the Mac's keychain, and registers the public key on the
  person's forge account as an SSH signing key through OAuth, titled with
  the Mac's name.
- **Key directory:** the org scope holds `keys.json`, mapping each owner's
  and admin's username to their public signing keys. Because it is signed
  and hash-chained, a manifest in history can be checked against the
  directory as it stood at that point, with no forge call.
- **Who may change whose keys**, judged by the signer's role in the previous
  accepted roles block and rechecked by every verifying Mac:
  - an org owner's entry: only an org owner, or that owner themselves;
  - an admin's or team owner's entry: an admin or org owner, or that person
    themselves.
  So an admin cannot add a key under an org owner's name.
- **Promotion re-checks keys.** When a link promotes someone to org owner,
  the signer's rt re-checks that person's whole directory entry against the
  forge and drops any key the forge does not list, in the same link.
  Verifying Macs refuse a promotion link whose new owner's entry still holds
  a key the forge does not list (checked live, like a forge-vouched link;
  the outcome follows "Live checks" below: tamper at the tip, can't bridge
  further back). So an admin cannot plant a key under another admin's name and wait for a
  promotion.
- **Self-service key link** (a new Mac, a reset, a lost Mac): a person who
  holds a role in the previous accepted roles block may sign, with their new
  key, a link that changes only their own directory entry. It is accepted
  when the forge lists that new key on their account, checked live. This
  keeps "an owner resets by signing in again" working for a sole owner.
- **Reset:** the owner signs in again; rt removes that Mac's key from their
  forge account, registers a new one, and signs a self-service link. `--all`
  removes every key rt registered on the account.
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

Each Mac keeps a trust record per org and per branch, outside the clone:
for each scope it reads or signs, the accepted manifest hash, its commit,
`seq`, and a copy of the scope's files. This Mac's own signed, unpushed state
counts as accepted. An accepted state stays accepted: its checks, live ones
included, are never repeated.

**Anchors.** A Mac with no trust record accepts nothing on its own. An
anchor gives it a starting point: the org identity, the branch, and for
every scope the issuing admin has accepted, that scope's manifest hash and
`seq`. Because manifests are hash-chained, an anchored manifest also fixes
every earlier state of its scope.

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

### Accepting new states: follow the chain

**Linear history only.** rt itself only fast-forwards and rebases
(`merge --ff-only` in `lib/team/org-pull.ts` and `home-snapshot.ts`), so
honest work never makes a merge commit. A merge commit on the data branch is
tamper. (A restore, below, re-plays commits linearly and never merges.)

**The walk mark.** The trust record holds one mark per org and branch: the
last remote tip this Mac finished walking. It is not per scope. Its first
value is the commit holding the anchored manifests (join or re-anchor) or
the conversion commit (upgrade bootstrap).

A link counts when its commit is on the line this Mac has walked (at or
before the mark, excluding foreign sides) or comes after the mark. Walked
history is fixed by git's own hashes, so a link that was held (unverifiable,
stale signer, can't bridge, a team link waiting on the org scope) can still
be accepted later, and a newly read team scope can be walked from `seq` 1. A
commit that is neither never counts: a merge's foreign side, or anything a
rewrite placed before the moved mark. Position never comes from first
parent, since whoever pushes a merge picks which parent is first. The trust
record remembers which side of each walked merge was foreign.

- **The mark is an ancestor of the tip** (the normal case). For each merge
  commit between the mark and the tip:
  - a parent that does not descend from the mark is the foreign side, and
    nothing on it counts, so a commit cannot be back-dated into the chain;
  - if two parents both descend from the mark (the split happened after
    this Mac's last walk), the Mac asks the forge's push record which side
    was ever the branch tip. A side that never was is foreign. If neither
    was, the merge and both sides are tamper, and an owner's Mac reverts to
    the newest valid link before the split. If both were, or the record
    cannot be read, the Mac accepts nothing from the split onward and holds
    as can't bridge; an org owner can pick a side with `rt team adopt`
    (below), and an admin can anchor others from the last accepted links.
- **The mark is not an ancestor of the tip** (a rewrite or a restore). The
  mark moves to the first commit in the new history whose tree holds every
  manifest this Mac had accepted, in every scope. Links before that commit
  never count as new, so a rewrite that slips a link in before re-committing
  an accepted one is tamper, not history. Commits before the moved mark are
  not walked history either, so a first acceptance that needs them holds
  and asks for a re-anchor. If there is no such commit, the Mac treats it as
  rewound (even when no single manifest is missing) and an owner's Mac
  restores.

After each finished walk the mark moves to the tip it walked, but never
past an undecided merge: while a split is held as can't bridge, the mark
stays before it, so nothing pushed after the merge counts on that Mac.

The trust record keeps the anchor's entry for every scope, read or not, so
a person added to a team later starts from the admin's anchored manifest
for it rather than walking history older than their join.

Links are manifests, joined by `prev`. Commits whose files match no
manifest (the intermediate commits a rebase leaves before its re-sign) are
skipped. A manifest whose bytes equal one already seen earlier in the
history is the same link reappearing, never a new one.

To move a scope forward, a Mac searches forward along that history from its
accepted manifest and accepts the next valid link, then the next, until none
is left. Org scope first, then each team scope.

**Forks.** When two valid links share a `prev`, the earlier one in the
history wins and the later one is tamper. The forge serialises pushes, so a
genuine change (a demotion, say) always comes before anything pushed on top
of it: Mallory, demoted at M12, cannot win with her own M12' pushed later.

The tested "accepted manifest" for tamper, rewound and forks is the last
accepted manifest that came from the remote. This Mac's own signed,
unpushed state counts as accepted for its readers, but a colleague pushing
first makes it a normal rebase, never "rewound".

Each link is accepted when:

1. The files at its commit match it exactly.
2. It names this org, branch and scope, its `seq` is the previous link's
   plus one, and its `prev` is the previous link's hash.
3. **Signature:** it verifies with a key that the key directory, in the org
   state accepted at the previous link, lists for the signer. For a team
   link, that is the newest accepted org link before it in the history.
4. **Authority:**
   - Org scope: the signer's role is judged by the roles block in the
     previous accepted org state, never the one being accepted, so an edit
     cannot grant itself the role that approves it. The Mac reruns
     `orgStoreChangeRefusal` on the roles block, and the key-change rule
     above on `keys.json`, from the previous state to this one, with the
     signer's prior role.
   - Team scope: the signer's role and keys are judged by the newest
     accepted org link before the team link in the history. So a team owner
     whose daemon commits while the org scope sits tampered is still judged
     by the last good org state, and someone removed at an org link cannot
     sign a team link after it. A team link is never judged tampered on
     authority grounds while the org scope ahead of it is still being
     checked; it waits.

Checking link by link applies a role change in the middle of a pull interval
in order: Carol made admin at seq 12 can sign seq 13, and Mallory demoted at
seq 12 cannot sign seq 13.

**Live checks.**
- **The tip:** after the chain, the newest link's signer must pass the live
  check for this Mac (key still listed on the forge, and push access where
  this Mac can read it).
- **Forge-vouched links, at any position:** a self-service key link, a
  recovery link and a promotion link are checked live against the forge
  wherever they sit in the chain. A Mac that cannot run those checks holds
  there as can't bridge. When the check fails on a link that is not the tip,
  the link is can't bridge only if a later link vouches for it: one signed
  by a key the directory listed before it, or by the same person with a key
  the forge lists now. Otherwise it is tampered and reverted, so a forged
  "self-service" link under someone else's name cannot freeze the scope. A
  recovery link whose signer the forge says is not a repo admin is tampered
  at any position. A link a Mac has already accepted is never rechecked.
- Every other historical link needs no forge call: the key directory
  carries it.

**First acceptance of a team scope** with no accepted state (a person newly
added to a team, a team the anchor did not cover) walks that team's chain
from its `seq` 1 link forward; that link must name the team's generation
(see Manifests). The org states those links are judged by are
fixed by hash: each is in the `prev` chain of an org manifest this Mac
accepted, so a history rewritten before the join cannot slip a forged early
chain under a genuine anchor. A replayed older team state at the tip breaks
the chain and is tamper.

### Outcomes

- **Accepted:** the chain reaches the tip and every check passes.
- **Unverifiable:** a check could not run (no network, forge outage, rate
  limit, expired token). The Mac holds at its accepted state, shows "can't
  check <scope> right now", and retries. It never reverts.
- **Stale signer:** the chain is valid but the tip's signer fails the live
  check (left the forge org, lost push access, key removed). This is either
  their last legitimate change or a change made after they were removed, and
  a Mac cannot tell which. The Mac holds at its accepted state, shows
  "<scope>'s latest change was signed by someone who no longer has access",
  and notifies the scope's owners. It never reverts and never re-signs on
  its own. An owner reviews the change, then re-signs or reverts it.
  Removing a person (`rt team members remove`, a demotion, a key reset)
  re-signs every scope that person last signed, as part of the same change,
  so this outcome is rare.
- **Tampered:** the Mac's accepted manifest is in the history, and the
  scope at the tip is not the newest valid link forward from it (hash
  mismatch, bad or missing signature, a key the directory does not list, no
  authority, a broken `seq` or `prev`, wrong org or branch, a missing
  manifest, a symlink, a losing fork, a merge commit, an older link
  reappearing). The Mac holds and shows "<scope> was changed outside
  mattstack". An owner's or admin's Mac reverts it.
- **Rewound:** the Mac's accepted manifest is not in the history at all (a
  force-push or a rewritten branch, deliberate or not). An owner's or
  admin's Mac restores it (below). Any other Mac holds and shows "waiting
  for an owner to restore <scope>"; once the restore lands, its accepted
  manifest is back in the history and it carries on.
- **Can't bridge:** the Mac cannot get from its accepted state to the tip
  for a reason no owner's Mac can fix: a forge-vouched link it cannot check,
  a merge whose two sides both descend from its walk mark, a first
  acceptance that needs commits before a moved mark, or a rewound branch
  with no restore after an owner has looked. It holds and asks for a
  re-anchor. It never reverts.

In every outcome but accepted the whole scope holds, never single files.
After the layout bump, being signed is permanent: a missing manifest is
tamper, never "not yet signed". It is permanent per Mac too: a Mac that
holds a trust record treats the org as signed whatever the marker in the
clone says, so a marker edited back to an older layout changes nothing.

### Reverting and restoring

**Revert** (tampered). An owner's or admin's rt, for a scope it holds the
role for:

1. Searches forward from its accepted manifest and takes the newest valid
   link, not its own snapshot. Legitimate links pushed while it was offline
   are kept even when a forged tip sits on top.
2. Commits that link's files on top of the tip, with a new manifest at that
   link's `seq` plus one and `prev` pointing at it. Tampered manifests never
   count, so a huge `seq` or a forged `prev` changes nothing. It never
   resets history, which keeps clear of the data-branch guard.
3. Pushes. Other Macs reach the new link from the same valid link.

**Restore** (rewound). Manifests sign their content, not their commit, so
lost links can be re-played. An owner's or admin's rt still holds its
accepted commits in its local git objects. On top of the new tip it:

1. Commits each scope it will re-play back to its newest link that is still
   in the history (or empty, if none is), so the files match that link's
   manifest again. That link simply reappears; nothing new is signed.
2. Re-plays its lost commits in order, linearly, as a rebase would. Each
   commit brings back its manifest unchanged, so the lost chain reappears
   link for link with its original signatures.
3. Pushes. Every Mac then finds its accepted manifest in the history again
   and walks forward as normal.

A restore signs nothing. It re-plays whole commits, so scopes the restoring
Mac holds no role for come back too, and that is safe: every link in them
carries its original signature and is checked as usual.

Two owner Macs with different accepted states: the one with the shorter
chain may restore first; the other then finds its chain's earlier links
already back and re-plays only the rest on top. If a re-played link would
land after a different valid link with the same `prev` (someone signed a new
change in between, or a rewrite placed a link there), the restore stops
before it, since that link would lose the fork, and notifies the owners.

**Adopt** (the exit when a restore stops). An org owner runs
`rt team adopt <scope>`. It shows both chains (what is in the history, and
what this Mac holds but could not re-play) and, on confirmation, discards
this Mac's record for that scope and accepts the chain in the history, as a
logged, deliberate step. The owner then re-applies any lost changes they
still want as new signed links, which reverses a demotion the rewrite
undid, and re-anchors the Macs that stay rewound. Adopt is the only way
past a stopped restore; nothing does it automatically. Adopt accepts only a
chain that is valid by the normal rules from a link this Mac had already
accepted; it never accepts an arbitrary tip. If the chain in the history no
longer names the adopting owner (a rewrite that removed them), adopt cannot
help: the exit is to remove the other person's push access on the forge and
run `rt team recover`.

Adopt also resolves an undecided merge: the owner sees both sides and picks
one, which is accepted from the split and the other side treated as
foreign. Adopt and accepting an anchor are the human trust decisions: both
ask for confirmation at a terminal, neither has a `--yes`, and neither is on
the verbs agents may run.

**Stale signer** has its own owner step: `rt team review <scope>` shows the
held change, then re-signs it as a new link signed by the owner, or reverts
it. `--keep` and `--put-back` decide without asking, so the console can run
it like any other command; unlike anchor accept and adopt, it needs no
terminal, and an agent with an owner's role may run it. Writes to a scope
held as stale signer wait until then.

**After a restore** a link's commit sha changes. A Mac moves its trust
record's commit, and the pack marketplace pin that uses it, to the
re-played commit; the old sha may no longer be reachable.

**Both:** rt notifies the scope's owners, naming who pushed the bad change
from the forge's push record where the forge provides one, otherwise the
commit author marked "unverified". Two owners reverting at once: the second
push rebases, finds the scope already reverted, and drops its commit.
Notifications for one scope are rate-limited, so repeated tampering is
noise, never a stall: readers keep using the accepted state throughout.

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
  `seq` + 1 and `prev` = the base manifest. A conflict in a content file
  stops as today.
- **Trial branches** (`rt team branch use <name>`). Making a trial re-signs
  every scope for the trial's branch name, continuing each chain (`prev` =
  the data branch manifest). The trust record is kept per branch, so the
  admin's Mac checks the trial against its own trial record. When a trial's
  content moves to the data branch, the admin's rt re-signs each scope on
  the data branch at its data-branch `seq` plus one; trial manifests never
  verify on the data branch.
- The daemon auto-commits into a scope only on a Mac with a role for it,
  and signs before committing.
- Members are blocked at write time as today; a member's rt never signs.
- **Every path that moves or pushes the clone goes through the check and
  the signing step**: the daemon, `rt team pull`, `rt team publish`,
  `rt skills sync` and its pack publish, invite, join, create, rename and
  share-pack. A path that moves `HEAD` unchecked (a hand `git pull`) is
  caught by the readers, which serve the working tree only for the exact
  `HEAD` commit that was checked.
- **Every reader of shared data goes through the accepted state**, not only
  the settings resolver: the active team and roster, roles, the role cone,
  materialize and the rules reconcile read the same served folder.
- **Signed removal and demotion** also delete the person's key directory
  entry in the same link.

### Console

The console settings page saves through `setSetting` and `rt team push`, and
reads through the resolver, so the writes and readers above cover it with no
console change. What it needs is a way to show the new states:

- **Sync pill.** `rt team status --json` gains a `signing` field (plan 4):
  whether this Mac is anchored, and each held scope with its reason
  (tampered and put back, signed by someone who lost access, rewound,
  restore stopped, waiting, can't bridge), who signed or pushed it, the
  files, and which step clears it. A save into a held scope waits, and the
  pill says which scope it waits on and why.
- **Held change card.** For a stale-signer hold, the page shows the change
  (`rt team review <scope> --json`) with **Keep** and **Put back**
  buttons, which run `rt team review <scope> --keep` or `--put-back` the
  way the console runs every other command.
- **Keys.** Buttons for register, reset and status call
  `rt team keys ... --json` directly. They change only this Mac's own key,
  which gives an agent on the Mac nothing it lacks: the daemon already
  signs that Mac's commits.
- **Team page.** At layout 6, team owners see no roster edits; only admins
  and org owners do.
- Anchor accept and adopt stay terminal-only, with no console button. The
  console names the command to run.

The console work is built last, with Matt: mocked in pen.dev, then built
live. It is not a task in the five plans; plan 4 supplies the status field
and the read-only review output it needs.

### Rollout

- Signing ships behind an `ORG_LAYOUT` bump and follows the layout-bump
  runbook (`skills/rt-settings/SKILL.md`, "Changing the org repo's layout").
  An older rt holds its pull (`layoutGate`) instead of writing unsigned
  changes that newer rt would revert.
- The conversion is a script an admin runs on purpose, never an automatic
  write on first launch. It shows the roles block first (who is an owner or
  admin, and who last changed that), then, per scope, what is about to be
  signed (the files and who last changed each), and asks before signing.
  Someone who promoted themselves before signing existed is caught only by
  this review. It writes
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
  pre-signing state, not whatever it fetches. If the check fails (the
  signer was not an admin in this Mac's pre-bump `HEAD`, or has since left),
  the Mac holds and asks for a re-anchor; it never treats this as tamper.
- Conversion scripts (`scripts/move-*.ts`) sign as their last step with the
  running admin's key.
- Signing an org into being (create, the conversion, a recovery) builds the
  signed tree in a private index from the commit it reviewed, never the live
  index, so a file staged by hand is never signed and a stop before the
  commit leaves the copy untouched. The branch moves only while it still
  sits on that commit, and the copy follows it the way a checkout would,
  keeping every other change. Taking back an unpublished signing works the
  same way in reverse, and leaves the commit in place when a file it wrote
  changed since.

### Recovering an org with no owners or admins left

A repo admin on the forge who has rt and a clone of the org repo runs
`rt team recover`. It checks live that no owner or admin in the accepted
roles block still has push access, writes a roles block and key directory
naming the new owners, and signs the org scope with a key the forge lists on
the admin's account. This recovery link is forge-vouched: every Mac checks
it live wherever it sits in the chain, now or later. It is accepted when the
forge lists the signing key, the signer is a repo admin, and no owner or
admin in the previous accepted roles block still has push access. The
`orgStoreChangeRefusal` rerun is skipped for this link, since the signer
has no prior role. A Mac that cannot run those checks (a read-only member
Mac) holds at the recovery link as can't bridge; the new owner re-anchors
each of them, the same way as a reinstall. The new owners then re-sign team
scopes as they change them.

### Recovering from a Mac with no trust record

A recovery that runs from a Mac with no trust record never judges the tip
alone. It walks the signed chain under the normal rules from the root link
(the org link with no prev, the conversion or the creating commit) to the
tip, exactly as an anchored Mac walks from its record. It then chains the
recovery link on the newest link that walk accepts. The key directory,
roles block and team links at the tip count only as far as that walk
accepts them. A retired generation, a replayed older state, or a forged
link signed with a directory key the tip alone vouches for never reaches
the recovery.

The root is the one link nothing before it can judge, so it needs an
anchor that a member with push access cannot produce. That member can push
any commit, including a whole rewritten history whose root names
themselves as an admin and is signed with their own forge-listed key. So
the anchor comes from something only a repo admin can set: a **pinned
root**, the root link's commit kept in a forge setting that push access
cannot write. Only GitLab has one: a CI/CD variable on the project's group
named `MATTSTACK_SIGNED_ROOT_<project id>`. GitLab lets only the group's
Owners read or write group variables. The key carries the project's id, so
several org repos in one group each keep their own pin. The conversion and
`rt team create` write it.

Where no such setting exists, rt keeps no pin, never reads one, and a
recovery with no trust record refuses (fail closed):

- On GitHub, anyone with write access can change a repository variable
  (GitHub's role table gives it to Write, Maintain and Admin), and rt gives
  write access to every role holder, so a team owner could point a
  variable at a forged root.
- A GitLab project in a personal namespace has only project variables,
  which its Maintainers can write, and no setting that only the
  namespace's owner can write and others can read (custom attributes are
  instance-admin only, and absent from GitLab.com).

There the refusal names the way out: run the recovery from a Mac that
trusts the org's signed data, which walks from its own record and needs no
pin. On GitLab, moving the project into a group and pinning it from such a
Mac with `rt team pin-root` also works. The lasting anchor for these forges
belongs to a later design.

A project variable never stands in for the group's pin. Builds before the
group pin kept a GitLab group project's pin in a project variable; no
release carried them. rt never reads that variable, as a fallback or to
migrate it, because a Maintainer could have written it, and a missing
group pin is exactly when a planted one would be believed. Such an org
reads as unpinned until an Owner of the group runs `rt team pin-root` from
a Mac that trusts the org.

A recovery with no trust record on a GitLab group project reads the pin
and refuses when it is missing or cannot be read, saying why, and when the
history holds no first link at that commit. When GitLab refuses the write
(the admin converting is not an Owner of the project's group), the org
works as before and a group Owner pins it later from a Mac that trusts the
org with `rt team pin-root`, which pins the root of the chain that Mac's
record accepted.

## Known limits

- With no trust record, a recovery trusts whatever valid chain origin
  holds from the pinned root. Someone with push access can force-push
  origin back to an older state that was valid when it was signed (a prefix
  of the real chain). The walk accepts it, so the recovery chains on that
  older state: changes signed after it are dropped, and the older roles
  decide whose loss of access is checked. A Mac with a trust record reads
  the same push as a rewind and refuses.
- On GitHub, and for a GitLab project in a personal namespace, a recovery
  needs a Mac that trusts the org's signed data. When every such Mac is
  gone, rt cannot recover the org.
- On GitLab the pin needs an Owner of the project's group, both to write
  it and to read it. A repo admin who is an Owner of the project alone,
  not of its group, cannot pin the root, and a recovery with no trust
  record they run refuses because it cannot read the pin.
- Roles name forge usernames. A forge rename drops that person's role until
  an admin edits the roles block.
- A rewritten history (no branch protection is required) rewinds Macs
  until an owner's or admin's Mac restores it. A rewrite that puts a demoted
  person's own link where the genuine one was wins the fork ("earlier
  wins"), even when owner Macs hold the genuine link: the restore stops, and
  an org owner has to adopt and re-apply the demotion.
- Someone who still has push access can push a merge whose two sides both
  descend from a stale Mac's walk mark. That Mac holds as can't
  bridge until it is re-anchored. This is a loud, attributable denial of
  service, never a takeover.
- A forge-vouched link (self-service key, recovery, promotion) is checked
  live. If its key has since been removed from the forge (a later reset
  before a Mac caught up), a Mac that had not yet accepted it gets "can't
  bridge".
- After a rewind, a change signed before every owner Mac has restored can
  fork with a re-played link; the restore stops there and an org owner
  runs `rt team adopt`.
- On an org that has not converted yet, a hand edit setting the marker to layout 6 makes Macs with no record treat the org as signed and hold their pulls (no candidate conversion passes). Putting the marker back does not undo it; converting the org does.
- Someone with push access can push, before the real conversion, a forged conversion that names a known admin as its signer and verifies against its own key directory. A Mac with no record holds on it (the forge does not list that key) and needs an anchor, even after the real conversion lands. A conversion that does not verify against its own key directory is passed over. This is a loud, attributable denial of service, never a takeover.
- After a recovery, every member is asked to discard their record and
  re-anchor, which is the same request a forger would make. The new owner
  should send it through a channel the member already trusts.
- Tampering produces reverts and notifications but never changes what
  anyone runs.
- A forge-vouched link rejected at the tip (its key not yet on the forge)
  can look valid to a Mac that walks it later, once the key is listed. A
  revert link that names the link it rejects would keep every Mac on the
  same side; this needs a role holder acting in bad faith and a stale Mac.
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
- The console shows the signing states. Keys and review get console
  buttons that run the rt commands like every other console button, so
  review needs no terminal and agents may run it.
- A team's manifests carry their generation, the org link that added the
  team, so a retired generation's root can never root a re-created team.

## My calls (the builder may revisit)

- Signing keys are SSH ed25519, one per Mac, so the forges' signing-key
  APIs hold them.
- A signed key directory in the org scope, so history verifies without the
  forge, with the forge checked when a key is added and at the tip.
- Only shared stores are signed; user and machine stores are not.
- A scope holds as a whole, never per file.
- Checks read git objects, not the working tree.
- Ordering is a strict per-scope `seq` chain, never wall-clock time.
- Manifests are hash-chained by `prev`. A link counts only on history the
  Mac has walked or after its walk mark, never by first parent; a merge commit is tamper and its
  foreign side never counts. A Mac checks every link, never just the tip.
- A restore re-plays lost commits linearly and signs nothing.
- Only "tampered" reverts and only "rewound" restores. Unverifiable, stale
  signer and can't bridge all hold.
- Who may change whose keys follows the roles; a person may always
  self-service their own entry with a forge-listed key.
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
