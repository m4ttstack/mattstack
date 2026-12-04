# Signed org data: threat model and invariants

Status: approved 2026-12-03, after three review rounds by the security
advisor. Step 1 of the whole-system design review.

Updated 2026-12-04 with the rulings made after approval: Matt's decision on
the recovery key (R38) and the security advisor's R44, R45, R47 and R48. They
change C3, G37, G49 and G51 and add G67. G66 is unchanged.

Updated again 2026-12-04 with R52 and R53, from the security advisor's review
of the v2 design. They change G37, G43, G54, G55, G67 and O2.

This document says what must hold for mattstack's signed org data. It says
nothing about how any implementation achieves it. It is written to be handed,
alone, to a designer who has seen no code, so that they can design the system
from it. Where a past decision was really a choice of mechanism, only the
requirement behind it is kept here.

How to read it: section 4 holds the guarantees, numbered G1 to G67, each
phrased so that a test or an attack could prove it false. Section 5 holds the
trust anchor requirements, numbered T1 to T7. The other sections give the
ground those stand on. "Matt ruled" marks a decision by the product owner.
A tag such as "(R5)" marks a ruling by the security advisor Matt handed the
security engineering calls to on 2026-12-03. Both are binding on any design.

The handed copy ends at the line "End of the handed copy". The appendix after
it describes the system as built. It is for comparing designs afterwards and
is removed before this document is handed to a designer.

## Context and terms

### What the system is

A mattstack org is a group of people who share configuration through one git
repository hosted on a forge (GitHub or GitLab). Each person's Mac keeps a
clone. A background sync on every Mac fetches the shared data every few
minutes and applies it with no person looking. On Macs whose user may change
shared data, the same background sync also commits and publishes local
changes, and replays them on top of colleagues' changes when both moved.

The shared data is acted on, not just displayed. It holds instructions that AI
agents on teammates' Macs follow with the teammate's own access, commands that
run on teammates' Macs, functions the apps run, the list of who may decrypt
secrets, and the roles that decide who may change all of this.

Before signing, the only check on a change was the writer's own software
refusing a write its user's role did not allow. Anyone able to push to the
repository could edit anything by hand, and it reached every Mac within
minutes. Signed org data exists to close that: someone who is not allowed to
change a piece of shared data cannot, even by editing the repository directly.
A change they make is ignored everywhere and undone.

### Terms

- **Org repository:** the forge-hosted git repository that carries the shared
  data.
- **Unit:** the piece of shared data one set of people has authority over.
  There is one org unit (everything shared that is not a team's) and one team
  unit per team (that team's settings, secrets, pack and code).
- **Accepted state:** the state of a unit that a Mac has verified and acts on.
- **Saved trust:** what a Mac remembers about the states it has accepted. It
  lives on the Mac, never in the repository.
- **Anchor:** whatever a Mac with no saved trust starts from.
- **Hold:** a Mac keeps using its last accepted state of a unit and neither
  accepts nor undoes what the repository now shows.
- **Put back:** a unit is returned to its newest authorized state by someone
  with authority over it, without any Mac giving up state it accepted.
- **Live check:** asking the forge a question now (is this key listed on this
  account, does this person have push access, is this person a repo admin).
- **Forge account:** a person's account on the forge. It has a permanent id
  and a username. The username can change.
- **Push access:** permission, on the forge, to push to the org repository,
  inherited permissions included.
- **Repo admin:** the forge's top permission on the repository (GitHub admin,
  GitLab Owner). The level below it (GitHub maintain, GitLab Maintainer) is
  not repo admin. Where a forge lets only a narrower set than the repo admins
  write what the root anchor rests on (on GitLab, an Owner of the group above
  the project), "repo admin" in T6 means that narrower set.
- **Reclaim:** a repo admin installing new owners in an org whose owners and
  admins are all gone.
- **Trial copy:** a separate line of the shared data an admin uses to try a
  change before it becomes live.

### Ground a design must stand on

These are facts about the product and the forges, and decisions already made.
A design has to live within them.

- C1. **No server of ours is in the trust path.** Only the forge and the Macs
  take part. A relay may carry sealed invitations between people; it is not
  trusted with their content, and no trusted party exists that could count or
  time anything.
- C2. **Nothing is required of the forge's protection settings.** No branch
  protection, required reviews or path ownership rules. On many plans the
  forge cannot limit who pushes the shared data, so anyone with write access
  to the repository can push it, rewrite its history or delete it. A design
  may rely on the forge only for what the forge's own permission rules
  reserve to repo admins, and those rules differ by forge. As the forges
  document them (read 2026-12-03):
  - GitHub: roles below admin can write repository variables, the
    description and topics. Only admin can manage webhooks, deploy keys,
    autolink references, rulesets and branch protection, and the repository's
    custom property values.
  - GitLab: project variables can be written at Maintainer. Group variables
    can be read and written only by an Owner of the group. A project in a
    personal namespace has no store that only its owner can write.
- C3. **Identity is the forge account.** A forge account has a permanent id
  and a username. The username can be changed, and a username given up by a
  rename or a deleted account can be registered by anyone. A signing key
  speaks for a person because the forge lists it on that person's account,
  which the person arranges by signing in. A person who holds a role also
  keeps one recovery key off their Mac (G67). There are no other codes to
  store safely, no key ceremonies, and no teammate is ever asked to approve
  changed keys. (Matt ruled; the recovery key on 2026-12-03, R38.)
- C4. **Sync is unattended and reorders work.** Background sync publishes a
  role holder's changes without asking, and replays unpublished changes on top
  of a colleague's. Proof of who authorized a change must survive that replay.
- C5. **Macs go offline and the forge fails.** A Mac must keep working on its
  accepted state through no network, a forge outage, a rate limit or an
  expired sign-in.
- C6. **Members are read-only on the forge**, and on some forges a read-only
  account cannot read other people's permission on the repository. Such a Mac
  can still read which keys an account lists.
- C7. **A Mac may keep only part of the data on disk** (its own teams). It
  must still be able to verify everything it reads.
- C8. **Both forges, every ownership shape:** GitHub and GitLab, repositories
  owned by an organization or by a person, outside collaborators, inherited
  access.
- C9. **The repository may hold other things.** Application code can live on
  other lines of the same repository, and mattstack never lowers anyone's
  access to it. So people hold push access for reasons that have nothing to do
  with their mattstack role.
- C10. **An org that has not converted is untouched.** It behaves exactly as
  it did before signing existed.
- C11. **Cost follows new changes.** A routine sync verifies what is new, not
  the whole history again.
- C12. **The forge's record of pushes is partial.** The forge keeps a record
  of who pushed what. It is finite, differs by forge and plan, and some
  accounts cannot read it. Automation with push access appears in it with no
  person behind it. Past its reach the forge has no answer about the order of
  two pushes or about who made one.
- C13. **Forge access the product gives by role.** Org owners, admins and
  team owners get write access to the repository (GitHub write, GitLab
  Developer). Members get read access. So every team owner is, to the forge,
  able to push anything anywhere in the shared data.

## 1. Assets

| # | Asset | Why it matters |
|---|---|---|
| A1 | Roles: who is an org owner, an admin, a team's owner | The root of all authority. Whoever controls it controls everything below. |
| A2 | Roster: who is in the org, which teams each person is on, and each person's encryption public key | Decides whose Mac loads which team's data, and who secrets are encrypted to. |
| A3 | The list of teams | Decides which units exist and who answers for each. |
| A4 | The record of which signing keys speak for which person | Whoever can add a key under a name can sign as that person. |
| A5 | Org settings | Apply to every team. Include commands that run on members' Macs, tools every Mac is asked to install, forge and integration settings. |
| A6 | Team settings | Same, for one team. |
| A7 | Team packs: instructions, skills and rules AI agents act on | Agents run with the teammate's shell, repositories and credentials. A hostile pack is code execution on every teammate's Mac. Highest impact. |
| A8 | Team code: small functions the apps run for every teammate | Runs unattended on every teammate's Mac; its results drive actions taken in the teammate's name. |
| A9 | The index that decides which pack content a Mac installs | Re-pointing it swaps a team's pack for another. |
| A10 | Secrets (stored encrypted) and the rules that decide who they are encrypted to | Changing recipients, or a person's encryption key on the roster, leaks secrets at the next re-encryption. |
| A11 | Each Mac's saved trust and its copy of accepted data | It is the only thing that tells accepted from unaccepted on that Mac. |
| A12 | Each role holder's signing keys, and their forge sign-in, which can register more | Signing power. |
| A13 | The org's identity and its root anchor | Decides which repository and which history is "the org" for a Mac starting from nothing. |
| A14 | The history of changes and who made them | Attribution, audit, and the ability to restore what was lost. |
| A15 | Availability | Teammates keep working on good data while something is wrong. |
| A16 | The forge-side permissions and settings the anchors and live checks rest on | Whoever can write one of them can stand in for the anchor. |
| A17 | Invitations and anchors in transit | A Mac with no saved trust starts from one. Whoever can forge, swap or replay one chooses that Mac's history. |

Confidentiality of the non-secret data is not an asset: every member can read
every team's data (section 8).

## 2. Roles and what each may do

Roles are recorded in the shared data itself (A1, A2). "May" below is what the
role is allowed; what a hostile holder of each position can attempt is
section 3.

| Role or position | May do |
|---|---|
| **Org owner** | Change anything in the org unit and any team unit. The only role that changes who the org owners are, and the only one that renames the org. Chooses between competing histories (G43). In an org that names no org owners, its admins hold this role. |
| **Admin** | Change anything in the org unit except who the org owners are: settings, admins, team owners, the list of teams, the roster, team membership, secrets. Change any team unit. Invite people and anchor their Macs. Run the conversion. Make trial copies. |
| **Team owner** | Change their own team's unit: its settings, secrets, pack and code. Change their own signing key record. Nothing else: not another team, not org settings, not roles, not who is on any team, their own included. (Matt ruled: team membership belongs to admins and org owners.) |
| **Member** | Change nothing shared. Read everything in the repository. Their Mac only fetches. A blocked member is told who to ask; there is no way to propose a change (Matt ruled). |
| **Team member with push access** | The same as a member. The forge lets them push (inherited access, or write access granted for other work in the same repository), but push access grants no authority. |
| **A forge role between push access and repo admin** (GitHub maintain, GitLab Maintainer) | The same as a member with push access. A higher forge role grants no authority over shared data. |
| **Removed member** | Nothing. |
| **A lost or compromised Mac** | Not a role. It acts as its user until that user's power on it is revoked. |
| **Forge-side automation with push access** (deploy keys, access tokens, CI jobs, installed apps, bots) | Nothing. It holds no role and no person stands behind it. |
| **Forge repo admin** | Produce the org's root anchor (T6); where the forge lets only a narrower set write what the anchor rests on, that narrower set. Reclaim an org when none of its recorded owners or admins still has push access, or as a recorded owner or admin locked out of their own keys with nobody left who could repair them (G51). Otherwise no authority over shared data: being repo admin is not a mattstack role. (Matt ruled: repo admins are the backstop.) |
| **The forge itself** | Vouch for which keys belong to which account, who has what permission, who pushed what, and the root anchor. It is trusted for those answers (section 8). |
| **The relay's operator** | Carry sealed invitations between people. Nothing else (C1). |
| **Whoever ends a Mac's encrypted connection to the forge** (an inspection proxy, a planted root certificate) | Nothing. |
| **Outside attacker** | Nothing. |
| **An AI agent or automation on a member's Mac** | Whatever its user's role allows for ordinary changes, including the keep or put back decision (G46). Never the human-only decisions (G44). |

Positions working together are in scope. Every guarantee holds against any
combination of the positions it holds against singly (a removed member and a
team owner, say). Together they gain no more than the sum of what their roles
allow. (R16.)

## 3. Adversary capabilities

What each position can do when hostile. "Sign validly" means produce a
signature other Macs will accept for that change under section 4. The last
column is what the position can write in the forge's own settings for the
repository (C2), which matters because anchors rest there.

| Position | Write | Read | Replay | Rewrite | Withhold | Forge settings they can write |
|---|---|---|---|---|---|---|
| **Org owner** (hostile, or their account or Mac taken) | Sign validly for everything. | Everything, all secrets. | Anything. | Can rewrite history, but cannot make another Mac follow it (G19). | Can remove others' changes by rewriting until an owner's Mac restores them. | What their forge role allows. With the access the product gives (C13), on GitHub that includes repository variables. |
| **Admin** (same) | Sign validly for everything except changing org owners or an org owner's keys. | Everything, all secrets. | Anything. | As above. | As above. | As above. |
| **Team owner** | Sign validly for their own team and their own key record. Push any bytes anywhere else in the shared data: other teams, org data, roles, keys, look-alike signed states made with their own key. Register any key on their own forge account. | Every team's data, every ciphertext, everyone's public keys, the whole history. Plaintext only of secrets encrypted to them. | Any state or signature ever published, from any unit, any trial copy, any fork. | The whole history, its first state included. Can join side lines, reset the line, delete it. | Can drop others' changes by rewriting. Cannot stop others pushing. | As above. |
| **Team member with push access** | Push any bytes anywhere, in any history shape. Sign validly for nothing. Register any key on their own forge account. | As a team owner. | As a team owner. | As a team owner. | As a team owner. | What plain push access allows: on GitHub, repository variables. |
| **A forge role between push access and repo admin** | As a team member with push access. | As a team owner. | As a team owner. | As a team owner. | As a team owner. | More than plain push: on GitHub also the description and topics, on GitLab project variables. Nothing the forge reserves to repo admins. |
| **Member without push access** | Nothing to the repository. Can hand a colleague a forged anchor or ask them to discard saved trust. | As above. | Nothing (cannot push). | No. | No. | None. |
| **Removed member** | Until the forge access is gone (it can linger, or be inherited): everything a team member with push access can. Still holds their signing keys, still controls the forge account that lists them, and holds signatures that were valid before removal. | Everything they fetched before removal, including secrets they could decrypt. | Their own old valid signatures and anyone else's. | As above while push access lasts. | As above while push access lasts. | As their remaining forge role, while it lasts. |
| **A lost or compromised Mac** | Everything its user could, with the user's key, until revoked. With the user's forge sign-in it can register further keys on the user's account for as long as that session lives. Can change what that one Mac itself accepts and runs. | The clone, saved trust, secrets that Mac could decrypt, the forge sign-in. | Anything in the clone. | With the user's push access, as above. | Its own Mac only. | Its user's, through the sign-in. |
| **Forge-side automation with push access** | Push any bytes anywhere, with no person behind it. Sign validly for nothing. The forge's record shows the automation, so "who pushed" may name no person. | The whole repository. | Anything ever published. | The whole history, where its grant allows. | Can drop others' changes by rewriting. | Whatever its grant allows, which can be more than push. |
| **Forge repo admin** | Grant and remove anyone's push access. Produce the root anchor. Push, rewrite, delete. Reclaim once no recorded owner or admin has push access, a condition they can bring about. | Everything in the repository (not secrets). | Anything. | Everything. | Everything. | All of them. |
| **The forge itself** | Anything a repo admin can, plus false answers about keys, permissions, who pushed, and the root anchor. Cannot produce a signature for a key it does not hold, but can say an attacker's key belongs to any account. | Everything in the repository. | Anything, to chosen Macs. | Everything, and can show different histories to different Macs. | Can show any Mac an old state for as long as it likes (G64). | All, and can misreport any. |
| **The relay's operator** | Nothing to the repository. Can drop, delay and replay the invitations it carries, and send things shaped like them. | Who invites whom and when. Not the sealed content. | Any invitation it carried. | No. | Any invitation. | None. |
| **Whoever ends a Mac's encrypted connection to the forge** | For that one Mac, everything the forge itself can do: false answers, any history shown or withheld. Cannot sign for a key they do not hold. | Everything that Mac sends and fetches, its forge sign-in included. | Anything, to that Mac. | What that Mac sees. | Anything, from that Mac. | None on the forge. Can misreport any of them to that Mac. |
| **Outside attacker** | Nothing to a private repository. Can send forged invitations and anchors, ask people to discard saved trust, phish a sign-in, block or delay a Mac's network. | Only what leaks. | Whatever leaked. | No. | A Mac whose network they control. | None. |
| **An AI agent on a member's Mac** | What its user can, by running the product's commands. May be steered by text it reads. | What its user can. | n/a | With its user's push access. | n/a | Its user's, through the sign-in. |

Three things follow and shape every guarantee:

- Everyone with push access can produce any repository content, including a
  complete, internally consistent history that names them as an org owner
  from the very first state, signed with a key their own forge account
  really lists. Nothing inside the repository can be what makes a history
  genuine.
- The forge cannot be asked to enforce anything about content. Every check is
  made by the Mac that is about to act on the data.
- Every position, an outside attacker included, can register a forge username
  that a role holder gave up by renaming or deleting their account (C3), and
  list keys of their own on it.

## 4. Guarantees

Unless a guarantee says otherwise it is about a Mac that holds saved trust for
the org, and "accepts" means that Mac starts acting on the change.

Only two things here depend on the time on a Mac's clock: the expiry of an
invitation (T3) and the warning in G64. No other verdict changes with a Mac's
clock.

### Authority

- **G1.** A Mac accepts a change to a team's unit only if its author was, in
  the org state that Mac accepted immediately before the change, an owner of
  that team, an admin or an org owner, and the change is signed with a key
  that org state records for the author.
- **G2.** A Mac accepts a change to the org unit only if its author was an
  admin or an org owner in the org state accepted immediately before it, and
  it is signed with a key that state records for the author. The only other
  ways an org change is accepted are a person's change to their own key
  record (G8), a reclaim (G50) and the conversion (G53, T5).
- **G3.** Authority is always judged from the state accepted before a change,
  never from the change. No change can give its author, or anyone, the role or
  the key that makes that same change acceptable.
- **G4.** Only an org owner can change who the org owners are. An admin's
  change that alters the set of org owners is rejected. A change that carries
  role data this version of the software does not understand is rejected.
- **G5.** A team owner's change to anything outside their own team's unit is
  rejected, except a change to their own key record under G8. That includes
  who is on a team (their own team too), roles, the list of teams, org
  settings and another team's unit.
- **G6.** A change by a person who holds no role is never accepted, whatever
  access the forge gives them.
- **G7.** An org owner's key record can be changed only by an org owner or by
  that person. An admin's or team owner's key record can be changed only by an
  admin, an org owner or that person. A person counts as an org owner for this
  rule if they are one before the change or become one in it. Every Mac
  rechecks this; it is not left to the writer's software. Whoever makes the
  change, a key it adds must pass G9.
- **G8.** A person who holds a role can change their own key record with
  nobody else's help. The change is accepted only if it touches nothing but
  that person's own keys. Removing a key (a lost Mac's, say) needs no forge
  answer when the change is signed with a key already on record for them. A
  key it adds always needs one (G9).
- **G9.** A key is added to a person's key record, by anyone, only if the
  forge lists that key on that person's own account (G65). This holds for the
  person's own change (G8), an admin's or org owner's change (G7), the
  conversion and a reclaim. Nobody without authority over a person's key
  record can place a key under that person's name. Someone with that authority
  who vouches falsely for a key the forge does not list (G66) can sign under
  that name only within their own role and only while they hold it; a later
  promotion cannot give a planted key power. (R17, R21.)
- **G10.** Every file in the shared data belongs to exactly one unit. A file,
  a folder, or an entry that is not a plain file (a link, a nested repository)
  that the unit's signed state does not account for is an unauthorized change
  to that unit. A folder that looks like a team's but is not a listed team's
  belongs to the org unit. Files that change what bytes a checkout writes to
  disk are covered like any other.
- **G11.** Which teams exist, and so which units exist, is read only from
  accepted org state. It is never read from a folder listing or from what the
  repository's latest content claims.
- **G12.** A Mac reads roles, roster, team list and keys from a state only
  when that state's content matches what was signed. Content edited beside a
  genuine signature grants nothing.

### Order, replay and rollback

- **G13.** Once a Mac has accepted a state of a unit, an earlier state of that
  unit appearing as the latest is rejected as unauthorized, even when it is
  byte for byte a state that was once validly signed, and even when it has
  been re-encoded.
- **G14.** A signed state is valid only for the org, the line (live data or
  one named trial copy) and the unit it was signed for. Offered for another
  org, a fork or copy of the repository, another trial copy, the live data, or
  another unit, it is rejected.
- **G15.** A change counts only from the point where it was published. Nobody
  with push access can make a change count earlier than that: not before
  changes a Mac has already accepted, and not before a demotion that in fact
  came first. Where the order of two changes cannot be established, the Mac
  holds.
- **G16.** A Mac that catches up on several changes at once judges each
  against the state after the one before it. Someone made admin by one change
  can author the next; someone demoted by one change cannot author the next.
- **G17.** When two valid changes both follow the same state, every Mac picks
  the same one: the one published first. The other is unauthorized. A demoted
  person cannot win by publishing, afterwards, a competing successor to the
  state before their demotion.
- **G18.** State signed for a team that has since been removed is never
  accepted as state of a later team with the same name, even after the
  history has been rewritten. (Matt ruled, 2026-12-02: this must hold before
  any org converts.)
- **G19.** If the shared history no longer contains a state a Mac accepted
  (rewritten, reset or replaced), that Mac holds every affected unit and
  accepts nothing from the new history until its accepted state is part of
  the history again. It never follows a rewrite on its own.
- **G20.** Once a Mac holds saved trust for an org, nothing in the repository
  can make it treat the org, or any unit, as unsigned again. On a converted
  org, missing signature data is an unauthorized change, never "not signed
  yet".
- **G21.** A state a Mac has accepted is never un-accepted by later events
  such as a key being removed or its author leaving. Past changes stay
  verifiable from the history alone, with no forge answer. For the kinds whose
  rule needs a forge answer (G8, G9), G66 says when that answer is no longer
  needed. A reclaim and the conversion are judged by their vouchers (G50, T5).

### What a Mac acts on

- **G22.** Everything on a Mac that consumes shared data reads accepted state
  only: settings, roles and roster, which team the Mac is on, who secrets are
  encrypted to, forge access management, packs installed for agents, rules,
  team code and tool requirements. Unaccepted content in the clone is never
  read, including when the user moved the clone by hand with git.
- **G23.** A unit is all or nothing. A Mac never acts on a mix of accepted and
  unaccepted files from one unit, and a hold covers the whole unit.
- **G24.** A Mac with no saved trust for a signed org loads no shared org or
  team data until it is anchored (section 5).
- **G25.** While a unit is held for any reason, every Mac keeps acting on its
  last accepted state of that unit, and its other units keep updating.
  Unauthorized change produces put-backs and notices; it never changes what
  anyone runs.
- **G26.** The pack content a Mac installs is fixed to an accepted state. It
  cannot be re-pointed by anything fetched from the repository, and it never
  follows a trial copy.
- **G27.** A person's unpublished edits affect only their own Mac.
- **G28.** For every held unit a Mac can say why it is held, since when, who
  signed or pushed the change, which files, and what clears it. Nothing is
  held silently. A save into a held unit waits and says what it waits on; it
  is not dropped.

### What a Mac signs

- **G29.** A Mac signs only its own user's change, on top of a state it has
  accepted. It never signs content it fetched but did not accept, never signs
  as its own a change that came from the repository (including one a rewrite
  later dropped), and never signs files that happen to sit in the local copy
  but are not part of the intended change.
- **G30.** A Mac whose user holds no role for a unit never signs for it, never
  puts it back and never restores it. Background sync writes into a unit only
  on a Mac whose user has authority over it.
- **G31.** A change lands whole or not at all. A change that spans units is
  one change, and a part that cannot be signed because its unit is held stops
  the whole change rather than publishing the rest.
- **G32.** A private signing key is made on the Mac that uses it and is never
  written into the repository or sent anywhere. It is as safe as its user's
  login session on that Mac: reading it takes that session. Each Mac has its
  own key, so losing one Mac does not force the others to change keys.
- **G33.** Every accepted change names its author (the forge account and the
  key), and any Mac can verify that later from the history. The attribution
  rests on the forge's listing of the key on that account, as checked when
  the key was added (G9) by the Macs present and by whoever with authority
  built on it (G66).

### Revocation

- **G34.** Once a Mac accepts the change that removes or demotes a person, it
  accepts no later change from that person that needs the lost role. That
  includes a change signed with a key the person vouched for falsely under
  someone else's name (G66).
- **G35.** Removing a person, demoting them, or replacing a key deletes the
  key records that no longer apply and takes the person off every role they
  lose, in one change. Nothing the revoked person or key last signed is
  vouched for unseen: the person revoking is shown each unit whose current
  state the revoked key last signed, and what changed in it, and picks keep or
  put back for each. A person replacing their own Mac's key carries their own
  work over without being asked. No valid work is left resting only on someone
  who is gone. (Matt ruled, 2026-12-03, on the security advisor's
  recommendation R8: show and ask; nothing is approved unseen.)
- **G36.** A change that is validly signed, but whose author has, by the time
  a Mac comes to accept it as the newest, lost the key's listing on the forge
  or (on a Mac that can read it) lost push access, is neither accepted nor
  undone by that Mac on its own. The Mac holds it, because it cannot tell a
  last legitimate change from one made after removal. This applies to the
  newest valid change even when unauthorized content sits on top of it.
- **G37.** A role holder can end a lost Mac's signing power without touching
  the lost Mac and without anyone else: from another Mac of theirs, or, with
  no other Mac, from a new Mac with their recovery key (G67). Signing in to
  the forge alone does not end it. Ending it includes ending that Mac's forge
  sign-in, so it cannot register a key again. That sign-in means every
  credential on that Mac that can push to the repository or list a key on the
  account (R52). Where the software cannot end the sign-in itself, it tells
  the person exactly how and keeps saying so until the forge shows it gone or,
  for a credential the software cannot see, until the person confirms it is
  ended (R53). An admin or org owner can do all of this for them within G7. A
  sole org owner is never locked out by losing a Mac while they have their
  recovery key: signing power comes back with the code, and trust comes back
  under T4. Without the code, the way back is a reclaim (G49, G51). (Matt
  ruled, 2026-12-03, R38.)

### Unauthorized change, lost history and doubt

- **G38.** When a unit's latest content is proven unauthorized, it is
  returned to its newest authorized state with no person asked, as soon as a
  Mac whose user has authority over that unit sees it. Authorized changes
  made meanwhile are kept. No Mac has to follow a rewrite or give up anything
  it accepted for this to happen, and nothing in the unauthorized content can
  influence which state the unit returns to.
- **G39.** The unit's owners and the org's admins and owners are told about
  unauthorized change, a hold for a departed author, lost history, and a
  restore that stopped. The notice names whoever published the change where
  that can be established, and otherwise the claimed author, marked
  unverified. Nobody else is notified, and repeats for one unit are limited so
  tampering cannot flood anyone. A person is also told, on their own Mac, when
  their key record holds a key the forge does not list on their account.
- **G40.** A check that could not run (no network, forge outage, rate limit,
  expired sign-in, a local tool or disk failure) never counts as failed and
  never counts as passed. The Mac holds and tries again. Nothing is put back
  or discarded on doubt.
- **G41.** Unauthorized or unjudgeable content cannot stop a unit for good.
  Once an authorized successor exists (an owner's put-back), every Mac moves
  to it. Junk that names accounts which do not exist gets a definite "no"
  from the checks, not "unknown".
- **G42.** When history was lost (G19), the lost changes come back exactly as
  they were accepted, and nobody gains authorship of them. Any Mac whose user
  has authority and which still holds them brings them back with no person
  asked. Every Mac then finds its accepted state in the history and carries
  on. Two such Macs holding different amounts of the lost history converge.
- **G43.** When bringing lost history back would put a restored change in
  competition with a different valid change, the restore stops and the owners
  are told. Only an org owner can settle it: one whose role and keys no
  recovery key could withdraw, confirmed with their own recovery key (G67,
  R52). They are shown both histories
  and every unit the choice replaces, and can choose only a history that is
  valid under these rules from a state their Mac had already accepted, and
  that still names them an org owner. How other Macs come to follow the
  choice is the design's; it must not weaken G19.
- **G44.** Four decisions are made by a person and by nobody else: accepting
  an anchor, choosing between competing histories, reclaiming an org, and
  regaining trust by verifying from the root (T4). For each of them:
  - it runs only in an interactive terminal;
  - no flag, environment variable, setting or piped input answers the
    question;
  - it is absent from every interface the product gives to agents and
    automation;
  - the person is shown what is at stake and has to type back something
    shown only there.

  A reclaim, or a regain of trust, on a Mac with no saved trust also shows
  the root it authenticated the history from: which state that is, who signed
  it and when. A regain of trust from the root also shows, before it asks,
  who holds each role in the state it reached and when each unit last changed
  there. (Matt ruled reclaim into this list. R2, R12, R15.)
- **G45.** A Mac that holds saved trust refuses an anchor unless its user
  first explicitly discards that trust. An anchor that names a different org
  identity than the Mac knows is refused even then. An anchor issued for one
  person is refused on a Mac signed in as another.
- **G46.** The decision to keep or put back a change held under G36 belongs to
  the unit's owners, admins and org owners. Whoever keeps it answers for it
  under their own name. It needs no terminal and an agent acting for that
  person may make it (Matt ruled). Two decisions about the same change never
  compete: every Mac ends on one. The held change is shown only to people who
  may decide it.
- **G47.** Two authorized Macs acting on the same unit at the same time
  (two put-backs, a put-back and an edit, two restores) end with one outcome
  that every Mac accepts.

### Reclaim, conversion and upgrade

- **G48.** No teammate is ever asked to approve changed keys, and no Mac ever
  trusts what it fetches merely because it is the first thing it saw. The
  upgrade is no exception: it rests on a voucher, not on first sight (T5).
- **G49.** An org can always get working owners back, and without another
  person where only one is left and that person kept their recovery key. The
  recovery key (G67) is the only stored code. A sole owner or admin who lost
  their only trusted Mac gets signing power back with it (G37) and trust back
  by verifying from the root (T4). One who lost the code as well falls back
  to a reclaim (G50, G51). A reclaim needs a repo admin to vouch, so for a
  sole owner who is not a repo admin "without another person" does not hold
  in that one case. An org with nobody left is reclaimed (G50). (R12; Matt
  ruled, 2026-12-03, R38; R44.)
- **G50.** A reclaim is accepted only if a repo admin vouches for it in the
  way T6 vouches for a root (T6, T7), and it is published only once that
  voucher is in place. The verdict does not turn on when a Mac looks: a Mac
  that meets the reclaim after its author stopped being a repo admin never
  reaches the opposite verdict from one that met it before. Where it cannot
  tell, it holds; it neither accepts nor undoes the reclaim. A reclaim that no
  repo admin ever vouched for is never accepted. (R20.)
- **G51.** A reclaim builds only on state its Mac has authenticated: with
  saved trust, the state that Mac accepted; with none, the state reached by
  verifying the whole history from the root anchor forward under these rules
  (T6). It never judges the repository's latest content by itself. It refuses
  unless the forge confirms, at that time, that no owner or admin recorded in
  that state still has push access; "could not check" is a refusal. When the
  person reclaiming is on record in that state as an org owner or admin (the
  same forge account id), the check counts only the other people who could
  repair that person's keys under G7 without a reclaim: for an org owner,
  another org owner; for an admin, an org owner or another admin. For anyone
  else the check stays as written. This is checked once, by the reclaiming
  Mac. Other Macs do not check it again. (Matt ruled, 2026-12-03; the
  exception for a locked-out owner or admin is R44.)
- **G52.** What a reclaim keeps depends on what its Mac could authenticate.
  From a Mac with saved trust it keeps each team's data, owners and keys as
  far as that Mac's accepted state vouches for them. From a Mac with no saved
  trust it keeps the data but no role and no key other than the new owners':
  the new owners name team owners again. Either way it tells the person what
  it kept and what it left out. (R11.)
- **G53.** Converting an unsigned org is a deliberate act by an admin or org
  owner. Before anything is signed it shows who holds each role and who last
  changed that, then for each unit what is about to be signed and who last
  changed each file, and asks. It is never automatic and has no flag that
  skips the question. It signs exactly the state that was reviewed: a file
  added during the review, or a listing that failed to read, stops it. It
  runs only on the live data, never through a trial copy. It is published
  only once what vouches for it (G56, T6) is in place: a converter who cannot
  produce that is stopped before anything is published and told who can.
  (R9.)
- **G54.** Software that predates signing, or that does not understand the
  org's current format, stops syncing rather than write changes that newer
  Macs would treat as unauthorized. What the current format is follows G55:
  a change that does not meet it raises no format, so no Mac stops at it
  (R52).
- **G55.** Every later migration of the shared data's format ends with the
  result signed by the admin who ran it: one whose role and keys no recovery
  key could withdraw, confirmed with their own recovery key (G67, R52).
- **G56.** Someone with push access cannot capture or block the upgrade (T5),
  even by changing roles before the conversion. Capture: a Mac never takes as
  its first trusted state a conversion other than the org's genuine one, even
  when the author held an admin role in that Mac's own earlier state because
  they gave it to themselves by hand. Block: nothing published with push
  access alone uses up a Mac's one upgrade, and nothing so published leaves a
  Mac needing an anchor once the genuine conversion is in the history it
  fetches. What tells the genuine conversion apart, its voucher, has two
  properties: nobody can write it, change it or take it away for good with
  push access or with any forge role below repo admin (T7), and every
  upgrading Mac can obtain it, a read-only member's included (C6). What it is,
  is the design's choice. Where a forge or ownership shape offers nothing with
  both properties, upgrading Macs there hold and need an anchor; that is a
  stated exception (O5). (Matt ruled, 2026-12-03. R3.)

### Concurrency, interruption and hostile input

- **G57.** Two authorized people editing at the same time both land, each
  still attributable to its own author, with no trust decision by anyone.
  Different units land independently. Nothing needs merging by hand except a
  real conflict in content, and that stops only for the person whose change
  it is.
- **G58.** Sync never loses a person's unpublished work, never publishes it
  unasked into a unit they hold no role for, and never parks it anywhere
  shared with other tools on the Mac.
- **G59.** Every operation that signs or changes trust can be interrupted at
  any point (a crash, a lost network, a publish whose outcome is unknown) and
  then either finishes on the next run or is cleanly undone. It never signs
  the same thing twice as two changes, never leaves the org where nobody can
  continue, never discards edits a person made meanwhile, and treats an
  unknown publish as possibly landed. This covers creating an org, the
  conversion, a reclaim, making a trial copy, changing keys, accepting an
  anchor, regaining trust from the root, the upgrade and renaming the org.
  (Matt ruled, 2026-12-02: these windows are closed, not accepted as limits.)
- **G60.** Content cannot break verification. Malformed, oversized, deeply
  nested or oddly encoded input in a candidate change reads as invalid. It
  never makes a check crash or hang, and is never misread as "no teams" or
  "unsigned". A local failure reads as "could not check" (G40), never as
  invalid.
- **G61.** State signed for a trial copy never verifies as live data, and
  live state never verifies as a trial copy's. Making a trial copy signs only
  what the admin's Mac had accepted from the live data. Bringing a trial's
  content live is a fresh signed change on the live data.

### Team code

- **G62.** Team code runs on a Mac only from that Mac's accepted state of the
  team's unit, so only a team owner's, admin's or org owner's signed change
  alters what runs on a teammate's Mac. A saved but unpublished version runs
  on no other Mac. On an org that is not signed, no team code runs.
- **G63.** What runs is derived from the source that was checked on save. A
  version whose runnable form does not match its source does not run. When a
  team's unit is held, or its code is missing or incomplete, the app's
  built-in behaviour applies; that is not an error state.

### Staying current

- **G64.** A Mac tells its user when it has not been able to confirm, within
  a set time, that what it acts on is current, and says how long it has been.
  "Confirmed current" means a fetch from the forge that succeeded and
  verified, never just that the network is up. The Mac keeps working on its
  accepted state: the warning is not a hold, and nothing expires. The design
  names the time (a few days is the right order), and a test can wait it
  out. (R1, which changed Matt's first answer.)

### Account identity

- **G65.** Roles and key records are bound to the forge account's permanent
  id, not to its username. A key is believed for a person only when the forge
  lists it on that same account. A username that now belongs to a different
  account holds nothing: no role, no key record, no invitation. (R13.)

### One verdict on every Mac

- **G66.** A change gets the same verdict on every Mac, whenever that Mac
  checks. Once the people with authority have settled a change, every Mac acts
  on the same state, whenever it looked. A Mac that accepted a change before
  its author left keeps it (G21) while a later Mac holds it (G36); the
  decision under G46 brings both to one state. Once a Mac with authority has
  rejected a change and the put-back is published, no Mac later accepts the
  rejected change. Once someone with authority has accepted a change whose
  rule needs a forge answer and has built on it, later Macs need no forge
  answer for that change. Whichever of the two is published first, the
  put-back or the building on, settles the change for every Mac. "Someone with
  authority" here means someone who could have made that change themselves, so
  only an org owner settles a change to an org owner's keys. A reclaim and the
  conversion are not settled by building on them: each is judged by its
  voucher (G50, T5). A key never settles the change that added it, and whoever
  settles a change is named in the history as having done so. A person who
  settles a change falsely gains nothing above their own role and nothing that
  outlasts it: a key they vouched for that the forge never listed on its named
  person's account gains no power when that person is later promoted, and is
  no longer accepted once the person who vouched for it is removed or demoted,
  or the key they vouched with is revoked. (R10, R19, R21.)

### The recovery key

- **G67.** Everyone who holds a role has a second key, the recovery key, made
  at setup and kept off the Mac, on paper or in a password manager. Members
  sign nothing, so they have none. (Matt ruled, 2026-12-03, R38.)
  - It outranks that person's Mac keys: it can remove any of them and confirm
    a new one. A Mac key can never remove, replace or reject it.
  - It signs nothing except changes to its own person's keys, and its
    confirmation that one entry, signed with a Mac key of theirs at one
    position, is theirs. That confirmation is asked for a choice between
    competing histories (G43) and for a format change (G55). It carries no
    operation and no content. (R52.)
  - It is added under G9 like any other key. Where a person's record has
    none, that person may add one. Once it has one, only the recovery key
    itself or someone G7 lets change that record may replace it, never that
    person's Mac keys.
  - A Mac key cannot beat its own person's recovery key by acting first. With
    the recovery key, a person can end a Mac key of theirs and be back in the
    role they held, whatever that key, or anything that rests on what it
    signed, did first. A change stands against this only once the recovery
    key itself has signed it, or someone whose own standing rests on nothing
    that Mac key signed has made or confirmed it. A repo admin's voucher over
    a later state of the org counts as such a confirmation, as a reclaim
    does. (R45, R48.)
  - That covers a choice between competing histories (G43): signed with a Mac
    key alone, it must be something that person's recovery key can undo, on
    every Mac that followed it. A design may instead ask for the recovery
    key before such a choice is made. (R47.)
  - So a role holder's own step-down or handover that is signed only with a
    Mac key can be undone with the code until the code, or such a person,
    confirms it. Nothing in the history tells a real step-down from one a
    thief signed with the same key.
  - A dispute between one person's keys is settled by the history alone, so
    every Mac reaches the same verdict whenever it looks. G19 and G66 hold as
    written.
  - A reclaim still sits above every key, the recovery key included, and
    still rests on a repo admin's voucher (G50).

## 5. Trust anchors

An anchor is the one thing nothing earlier can judge. These are the
requirements on every way a Mac comes to trust an org.

- **T1. No anchor, no trust.** A Mac with no saved trust accepts nothing on
  its own (G24). It says so and names who to ask. The repository's content is
  never an anchor, and neither is anything in it that tells a fresh clone
  where the shared data lives; changing such a locator can at worst stop a
  fresh join.
- **T2. The origin anchors itself.** The Mac that signs an org into being
  (creating it, converting it, reclaiming it, or making a trial copy) holds
  trust from that act, in the same step, and needs no other anchor.
- **T3. Joining: the invitation carries the anchor, and the anchor proves who
  issued it.** An admin or org owner issues it from a Mac that itself holds
  accepted state. It names the org's identity and fixes, for each unit the
  issuer has accepted, the state the joiner starts from, so everything earlier
  in those units is fixed too. It names its issuer and is signed with a key
  the forge lists on the issuer's account. It is bound to the forge account it
  was made for, and it expires. The accepting Mac checks the signature against
  the forge, checks that the issuer is an admin or org owner in the org state
  the anchor fixes, shows the issuer's forge username before it asks (G44),
  and accepts before reading any shared setting. An anchor that disagrees with
  the root anchor (T6) is refused. A Mac that can obtain the root anchor
  verifies the history from it as well, and refuses an anchor whose states are
  not in that history. A Mac that has an anchor from a person still uses it,
  because only the anchor says how new the starting state is. (R14.)
  - What it lets the Mac trust: that this history is the org's, from the
    issuer's accepted states forward.
  - Why a member with push access cannot forge it: it does not come from the
    repository, and it has to carry a signature the forge ties to the account
    of someone the joiner can see named. A forger can issue one only under
    their own name, which the joiner is shown before deciding, and, where
    the Mac can obtain the root anchor, only for a history that agrees with
    it. A Mac that already holds trust refuses until its user deliberately
    discards it (G45).
  - What is not a trust property: that it is sealed to the person it was
    made for keeps the relay from reading it, nothing more. Nothing counts
    how often it is used, because no trusted party exists to count (C1). The
    binding to one account and the expiry are what limit reuse.
- **T4. A Mac that lost its saved trust gets it back in one of two ways.** A
  reinstall, a new Mac for an existing member, or a damaged record: shared
  data stays unloaded and the Mac says what to do. A damaged record counts as
  present: it must be discarded on purpose, never silently replaced.
  - From a person: an admin or org owner issues an anchor for that person as
    in T3.
  - From the root: a Mac that can obtain the root anchor (T6) verifies the
    whole history from it, at a terminal, as one of the human-only decisions
    (G44). Before it asks, it shows who holds each role in the state it
    reached and when each unit last changed there, because the root proves
    the history is the org's, not that it is current (O2). This is for the
    Mac that has nobody to ask, and must be open at least to a recorded org
    owner or admin, so that a sole owner or admin needs nobody else (G49).
    (R12, R15.)
- **T5. The upgrade, once per Mac.** A Mac that was already in the org when it
  converted has no saved trust and no invitation. It accepts as its first
  trusted state exactly the conversion the voucher names (G56), and nothing
  else. The Mac's own state from before the conversion decides nothing: that
  state was never protected. A Mac uses this at most once; a Mac that used it
  and later lost its trust needs T4. If the forge answers that there is no
  voucher, or that this account may not read it, the Mac holds and says it
  needs an anchor; it does not treat the conversion as unauthorized, and its
  one upgrade is not used up. A check that could not run (G40) is tried again.
  A conversion the voucher does not name, whether it fails its own internal
  consistency or is forged to pass it, is passed over and cannot block the
  genuine one (G56). (R18.)
  - What it trusts: the voucher, which only a repo admin can produce (T7).
  - Why a member with push access cannot forge it: they cannot produce the
    voucher. Roles they gave themselves by hand before the conversion, and
    anything else in the unprotected history, play no part.
- **T6. The root anchor.** The first signed state of an org (its creation or
  its conversion) is the one state nothing before it can judge. A member with
  push access can push a whole rewritten history whose first state names
  themselves an owner and is signed with a key their forge account really
  lists, so nothing in the repository can vouch for the root. The root is
  vouched for by something only a repo admin can produce and the forge
  confirms. Two kinds of thing can meet that: a forge setting that the forge's
  own permission rules let only the top role write, or a statement signed with
  a key the forge lists on an account that the forge says is a repo admin when
  the Mac checks. On a forge or ownership shape that offers neither, a Mac
  with no saved trust refuses to start from the root and says why (O6). When
  the repo admin behind a signed statement stops being one, another repo admin
  can vouch again for the same state. Until one does, a Mac that had not yet
  relied on the statement holds.
  - A Mac that starts from the root (a reclaim with no saved trust under
    G51, or T4's second way) obtains the root anchor, verifies the whole
    history from that root forward under section 4, and refuses a history
    whose root differs. If the anchor is absent or cannot be obtained it
    refuses and says why.
  - A conversion is published only once the root anchor is in place (G53).
    Creating an org sets it, or tells a founder who cannot produce it who
    can.
  - History of the ruling: Matt first ruled (2026-12-03) that the root be
    pinned in a repository-level value on the forge that only repo admins
    can write. The security advisor then found that the forges do not
    reserve such a value the way the ruling assumed (C2), and replaced the
    means with the requirement above (R5, R6, R7). The intent of Matt's
    ruling stands: the root is vouched for from outside the repository, by
    something push access cannot produce.
  - Why a member with push access cannot forge it: producing it takes repo
    admin on the forge, which push access does not give, on every forge and
    ownership shape where the anchor is offered (T7).
- **T7. An anchor is out of the adversary's reach.** Nothing counts as an
  anchor if any position this document defends against can write it, change it
  or take it away for good: not push access, and not any forge role below repo
  admin (section 3). This holds on both forges and in every ownership shape
  (C8). It is checked against what each forge actually permits, not against
  what a role is called, and it is proven with real accounts before any org
  converts (7.2). (R5.)

The forge is itself an anchor for one thing throughout: which keys belong to
which account (C3). A key is believed for a person only because the forge
lists it on that person's account, by its permanent id, when the key is added
(G9, G65).

## 6. Required flows

Each flow is stated as its outcome. All of them run under section 4.

### Create an org

- The founder is recorded as org owner and as owner of the first team.
- The first state of every unit is signed by the founder, and the founder's
  Mac holds trust from that moment (T2).
- The root anchor is set. A founder who cannot produce it is told who can,
  and until it exists no Mac can start from the root (T6).
- The founder's signing key is registered on their own forge account and on
  nobody else's. If the forge refuses, creation still completes, says so, and
  keeps saying so on every run until the key is listed.
- An org is never published half signed. When the founder's forge identity is
  not known yet, nothing is published until it is known and the org is signed.
- An org on a repository with no forge behind it cannot be signed and is
  refused.

### Create, remove and rename

- An admin or org owner creates a team and names its owners. The team's unit
  begins in that change, signed by its creator, and is tied to the creation
  so G18 holds. The team's owner can sign for it from then on.
- An admin or org owner removes a team. Its unit stops existing on every Mac
  that accepts the removal. Making a team with the same name later starts a
  new team.
- An org owner renames the org. Every Mac keeps its saved trust across the
  rename, including when the rename was interrupted.

### Add and remove members

- An admin or org owner invites a named forge account to named teams. The
  invitation carries the anchor (T3). A person on a Mac that is not itself
  anchored cannot invite.
- The joiner's Mac refuses an invitation made for a different forge account,
  shows who issued it, accepts the anchor before reading any shared setting,
  and leaves nothing behind when the join is refused.
- An admin confirms the joiner, which adds the joiner's encryption key to the
  roster and re-encrypts the secrets they should read. That is an org change
  like any other.
- An admin or org owner changes which teams a person is on. A team owner
  cannot (G5).
- An admin or org owner removes a person. In one change the person leaves the
  roster and every role, their key records are deleted, and secrets are
  re-encrypted without them. What they last signed is kept or put back as
  G35 says. Their forge access is removed where the product manages it. An
  admin cannot remove an org owner.

### Add and remove owners

- An admin or org owner names and removes team owners and admins. Only an org
  owner names and removes org owners (G4).
- A newly named role holder registers their own key with nobody's help (G8,
  G9).
- A demotion follows G35.
- Owners and admins who have no key yet are listed, not blocked: they can sign
  once they register one.

### Rotate keys

- A new Mac: its user registers that Mac's key on their forge account by
  signing in, and publishes the change to their own key record.
- A reset on the same Mac: the old key leaves the forge account and the key
  record, a new one takes its place, and the person's own work stays valid
  under the new key, so no other Mac sees a departed author (G35).
- A lost Mac: G37, the lost Mac's forge sign-in included. With no other Mac
  it is done from a new Mac with the recovery key (G67).
- The recovery key: each role holder gets one at setup and keeps it off the
  Mac. It is replaced only with itself, or by someone G7 lets change that
  person's key record (G67).
- Removing every key the product registered for a person leaves keys that
  person added themselves untouched.
- A sign-in as a different forge account than expected writes nothing.
- An interrupted rotation finishes on the next run and never brings the old
  key back (G59).

### Convert an existing unsigned org

- An admin or org owner runs it on purpose, reviews, confirms (G53). It
  refuses when the converter's own key is not listed on the forge.
- Every unit is signed in one change. The key record holds the keys of every
  org owner, admin and team owner who has registered one, each listed by the
  forge on that person's account (G9).
- What vouches for the conversion (the root anchor, T6, and the upgrade's
  voucher, G56) is in place before anything is published. A converter who
  cannot produce it is stopped and told who can.
- Exactly the reviewed state is published, and only if the shared history has
  not moved since the review. A failed publish is undone and the conversion is
  run again.
- Existing members' Macs come across by T5 and G56. Macs on older software
  hold (G54) and come across when they update.
- The converter's Mac holds trust from the conversion (T2).

### A Mac gains or regains trust

- With saved trust: nothing to do. It refuses anchors (G45).
- With none (a reinstall, a second Mac, a lost record): T4, from a person or
  from the root.
- A sole owner or admin with no trusted Mac left: ends the lost Mac's
  sign-in and key from a new Mac with their recovery key (G37, G67), then
  regains trust from the root at a terminal, shown the roles and dates of the
  state it reached (T4, G44). They need nobody else. Without the recovery
  key they reclaim the org (G49, G51).
- A Mac whose user means to move it to a different history: discard on
  purpose, then accept an anchor at a terminal.

### Reclaim an org with no owners or admins left

- A repo admin with a clone runs it, names the new owners, and confirms after
  being shown the new owners, whose loss of access was checked, what is kept
  and what is left out (G52), and that members will need new anchors. The
  repo admin decides in person under G44.
- From a Mac with saved trust it builds on that Mac's accepted state. From a
  Mac with none it authenticates the history from the root anchor, shows that
  root (which state, who signed it, when) before asking, and keeps no role
  and no key but the new owners' (G51, G52, T6).
- Every Mac that can obtain the voucher accepts it (G50). Macs that cannot
  hold until they are anchored again (T4).
- The new owners name team owners where none were kept, and vouch for team
  units as they change them.

### Merge concurrent edits

- G57 and G47. Nobody makes a trust decision, nothing is lost, and nothing
  authorized is treated as unauthorized.

### Roll back a bad change

- A change that was authorized but wrong: someone with authority publishes a
  new signed change that returns the content. The old state is never accepted
  again as itself (G13).
- An unauthorized change: put back automatically (G38).
- A change by someone who has since lost access: an owner keeps it or puts it
  back (G46).
- Lost history: restored (G42); if the restore stops, an org owner chooses
  (G43).
- History is never rewritten as a way to roll back.

### Team code

- A team owner, admin or org owner writes or changes a team's code. It is
  checked before it can be saved, then published as a signed change to the
  team's unit like any other.
- Teammates' Macs run it only once they have accepted that change (G62).
- Moving a team's older settings into code is a signed change by the owner who
  runs it, and is refused on an org that is not signed.
- What the code can reach while it runs is the sandbox's design, outside this
  document (section 8).

### Try a change on a trial copy

- An admin makes a trial copy, changes it, and looks at the result on their
  own Mac. Nobody else's Mac is affected. G61 holds throughout, and the
  admin's Mac keeps separate saved trust for the trial.
- A trial copy is refused when the admin's Mac has not accepted the live
  data's latest state.

### See what is going on

- Every Mac can show, for the org and each team, whether it is accepted or
  held and the details in G28. A person with authority sees what they can do
  about it; a member sees who to ask.
- A Mac that has not confirmed it is current says so (G64).

## 7. Accepted limits

An accepted limit is a ceiling, not a target. A design may always do better
than a limit listed here.

### 7.1 Limits that were ruled on

"Design approval" is Matt's approval of the first design on 2026-12-01, which
listed these as known limits or decisions. L5 and L9 were on that list and
have moved to 7.3.

| # | Limit | Ruling |
|---|---|---|
| L1 | A person who renames their forge account can be shown under the old name, and can lose the use of their role, until an admin edits the roles. The role never passes to whoever registers the old name (G65). | Accepted at design approval. Narrowed by R13: the old name's new owner gets nothing. |
| L2 | No branch protection is required, so anyone with push access can rewrite the shared history. Macs that accepted what was dropped hold until a Mac of someone with authority restores it. | Accepted. Design approval. |
| L3 | A person who was demoted and still has push access can rewrite history so that their own change sits where the genuine demotion was. Macs that never saw the demotion follow it. The restore stops, and an org owner has to choose the genuine history and apply the demotion again. The real fix is removing their push access. | Accepted. Design approval. |
| L4 | Someone with push access can shape the history so that a Mac that was away cannot tell which of two lines came first. That Mac holds until it is anchored again. Loud, attributable, and a denial of service, not a takeover. | Accepted. Design approval. |
| L6 | After history is lost, a change signed before every authorized Mac has restored can end up competing with a restored one. The restore stops and an org owner chooses. | Accepted. Design approval. |
| L7 | On an org that has not converted, a hand edit that marks it as converted makes Macs with no saved trust hold. Undoing the edit does not release them; converting does. | Accepted. Design approval. |
| L8 | After a reclaim, members whose Macs cannot obtain its voucher are asked to discard saved trust and take a new anchor, which is what a forger would also ask. T3 narrows this: the anchor names its issuer, the forge ties the signature to that account, and it must agree with the root anchor. | Accepted. Design approval. Narrowed by R14. |
| L10 | A Mac with no anchor runs without any shared data until it is anchored. | Accepted. Design approval. |
| L11 | The conversion signs the repository as it stands. Tampering done before signing existed is caught only by the review step (G53). | Accepted. Design approval ("that risk is accepted"). |
| L12 | Where the upgrade's voucher is obtainable, the upgrade (T5) is not trust on first use. Where it is not, the Mac holds and needs an anchor (O5). | Design approval accepted the upgrade as the one case of trust on first use. Matt then ruled that push access must not capture or block it (G56, 2026-12-03), and R18 replaced the first-use rule with the voucher. |
| L13 | A Mac on a read-only forge account may be unable to read other people's push access. For G36 it checks only that the key is still listed; removal reaches it through the recorded roles and keys. | Accepted. Design approval. |
| L14 | Unauthorized change costs put-backs and notices, and someone with push access can repeat it. It never changes what anyone runs. | Accepted. Design approval. |
| L15 | Team owners cannot manage who is on their own team. | Decided, not a defect. Matt ruled at design approval. |
| L16 | Members cannot propose changes. | Decided. Matt ruled at design approval. |
| L17 | An owner who deliberately purges signed history (to remove something that should never have been committed) is undone by other authorized Macs, which bring it back as lost history. A real purge means anchoring every Mac again. The answer to a leaked secret is to change the secret, not to purge. | Accepted. Matt ruled, 2026-12-03, and R4 kept it: a purge is rare and that is its cost. No design has to provide a purge flow. |

### 7.2 Ruled out as limits

These are requirements, so no design may list them as limits.

| Was proposed, built or assumed | Ruling |
|---|---|
| Replaying a removed team's old state as a new team of the same name after a history rewrite. | Must not be possible before any org converts. Matt, 2026-12-02. Now G18. |
| Crash and outage windows in the conversion, reclaim, creation and trial copies. | Fix all of them; no known limits. Matt, 2026-12-02. Now G59. |
| A reclaim from a Mac with no saved trust judging the repository's latest state by itself. | Authenticate the whole history from the root. Matt, 2026-12-03. Now G51. |
| The root needing no anchor beyond the repository. | Matt, 2026-12-03. Now T6. |
| An anchor that a position below repo admin can write. | R5. Now T7. |
| A forge fact that an anchor or a live check rests on being taken from the forge's documents alone. | R5: every such fact is proven with real test accounts, on both forges and in each ownership shape, before any org converts. A write-role account must be refused and a repo admin allowed. |
| A forged, internally consistent conversion, published before the real one, holding every upgrading Mac until each is anchored. | Push access must not block the upgrade. Matt, 2026-12-03. Now G56. |
| Someone with push access making themselves an admin by hand before the conversion and then authoring a conversion that upgrading Macs accept. | Push access must not capture the upgrade. Matt, 2026-12-03. Now G56. |
| A conversion going live before anything vouches for it. | R9. Now G53. |
| The upgrade resting on a Mac's own state from before the conversion, which was never protected. | R18: it rests on the voucher alone. Now T5. |
| A reclaim completed by a script or an agent with nobody at a terminal. | Reclaim is a human-only decision. Matt, 2026-12-03, kept by R2. Now G44. |
| A reclaim from a Mac with no saved trust keeping roles and keys from the history it read. | R11. Now G52. |
| A lost Mac whose forge sign-in is still live registering a key again. | Ending a lost Mac's power includes its sign-in. Now G37. |
| A sole owner or admin whose only trusted Mac is gone having no way back. | R12. Now G49 and T4: with the recovery key (R38), and by a reclaim without it (R44). |
| A forge username that changed hands carrying a role or a key record with it. | R13. Now G65. |
| An anchor trusted for who handed it over, with no proof of its issuer. | R14. Now T3. |
| A removal, a demotion or a key replacement vouching again, unseen, for what the revoked person or key last signed. | Matt, 2026-12-03 (R8): show and ask. Now G35. |
| A key recorded under a person's name on someone else's word. | Every added key is listed by the forge on that person's account. Now G9. |
| A Mac silently acting on stale state for any length of time. | R1: it warns. Now G64. |

### 7.3 Limits a new design should remove

These were accepted in the first design. R10 ruled that verdicts must not
depend on when a Mac looks (G66), so a new design should remove all three.

| # | Limit as it was accepted | Why it must go |
|---|---|---|
| L5 | A change whose acceptance needs a forge answer (a person's own key change, a promotion to org owner, a reclaim) can stop being checkable when the key behind it has since left the forge. A Mac that had not yet accepted it cannot get past it and needs a new anchor. | Under G66 a change that someone with authority accepted and built on needs no forge answer later. A reclaim is judged by its voucher (G50). |
| L9 | A change that needs a forge answer and was rejected because its key was not yet listed can look valid to a Mac that checks later, once the key is listed. | Worse than it reads: a demoted role holder who still has push access can list the key later, and Macs that were away then follow their line while every other Mac rejects it. Under G66 a rejected change stays rejected everywhere. |
| L18 | Macs that can ask the forge different things can disagree about which of two competing changes is valid, until someone with authority settles it. | The same cause: the verdict depended on who asked and when. |

### 7.4 Open limits

Nobody has ruled these acceptable. Each is stated as its outcome. A design
should remove them where it can and say so where it cannot.

| # | Limit | Cost |
|---|---|---|
| O1 | There is no hard stop on stale state. A Mac that cannot confirm it is current warns (G64) and keeps acting on its last accepted state. R1 ruled out expiry: with no server of the product's own, nobody could refresh a timestamp, and a hard stop would turn a forge outage into everyone losing shared data. | Whoever controls what a Mac fetches can hold back newer state, a removal included, for as long as they keep it up. The user is warned; the Mac is not stopped. |
| O2 | A Mac that starts from the root cannot tell the newest valid state from an older valid one. Someone with push access can force the history back to an older state that was valid when signed. Nothing but another Mac's saved trust can prove how new a state is. | After a reclaim with no saved trust, content can be older than it was (roles and keys are not kept, G52). A Mac regaining trust from the root (T4) can reach an older state, roles and keys included. Where the person replaced their recovery key since, the older state does not know the code they hold (R52). The person is the only check, which is why they are shown the roles and dates (G44). The real fix is removing the other person's push access, as in L3. A design may also let a repo admin move the root anchor forward to a later state, which shortens how far back a rollback can reach. An upgrading Mac (T5) is in the same position with nobody asked: it can reach an older valid state until it sees the newer one. R15 accepted this as open. |
| O3 | G13 protects only a Mac that accepted the newer state. A Mac that was away can be shown one unit's older valid state beside other units' newer state. | That Mac acts on the older state of that unit until an authorized Mac puts it back. |
| O4 | An agent that can drive an interactive terminal could answer a human-only question (G44). | G44 rests on agents not being given a terminal they can type into as the user. |
| O5 | Where a forge or ownership shape offers nothing that can vouch for the upgrade to every Mac (G56), upgrading Macs there hold. | Each such Mac needs an anchor from a person. |
| O6 | Where a forge or ownership shape offers no root anchor (T6), no Mac can start from the root. | A reclaim there needs a Mac with saved trust, and T4's second way is closed. |
| O7 | Sizes are bounded so hostile input cannot exhaust a Mac (G60). | A legitimate file or unit over the bound can never be signed. |
| O8 | A clone its user moved by hand is judged only at the next sync. G22 still holds meanwhile. | Unauthorized content can sit unjudged in that clone until then; nothing reads it. |
| O9 | Notices reach a person only on their own Mac. | An owner who is away hears later. |
| O10 | Past what the forge can attest (C12), the order of two changes and who published them cannot be established. | More holds under G15, and notices that name an unverified author. |
| O11 | A Mac that was away while history was lost and restored can still find that its accepted state is not in the history. | That Mac needs a new anchor. |
| O12 | An org owner's choice between competing histories (G43) may not reach other Macs by itself. | Other Macs may need new anchors to follow it. |

## 8. Non-goals

- **Defending against the forge or its repo admins.** They control the
  repository, the permissions and the answers every live check depends on. A
  repo admin can remove every owner's access and then reclaim. (Matt ruled.)
- **Defending a Mac against whoever ends its encrypted connection to the
  forge.** An inspection proxy or a planted root certificate stands where the
  forge stands for that Mac. The guarantee is that it gains nothing on any
  other Mac beyond that user's role.
- **Defending against the software's own publisher and update path.**
  Whoever can ship the software to a Mac can change everything it does. That
  is out of scope here.
- **Defending against a role holder's compromised forge account, or a stolen
  sign-in that can register signing keys.** Either one is that person's
  signing power. The damage is bounded by the role: a team owner's reaches one
  team.
- **Defending against an authorized person acting badly within their role.**
  A change by someone entitled to make it is accepted. Nothing reviews its
  content.
- **Approval by more than one person.** One authorized person's signature is
  enough. There is no proposal or approval queue (Matt ruled), and no rule
  that needs two owners.
- **Requiring forge protection.** No branch protection, required reviews or
  path ownership (C2).
- **Signing personal and per-Mac settings.** They never leave the Mac.
- **Confidentiality of the shared data.** Every member can read every team's
  non-secret data. What a removed person already fetched, including secrets
  they could decrypt, stays with them; changing secret values after a removal
  belongs to the secrets design. In scope here is only the integrity of who
  secrets are encrypted to (A2, A10).
- **Protecting a Mac from someone who controls it.** A local attacker can
  change that Mac's saved trust and what it runs. The guarantee is that this
  gives them nothing on any other Mac beyond its user's role.
- **What team code can do while it runs.** Its sandbox, limits and failure
  behaviour are a separate design. This document covers only who can change
  team code and which version a Mac runs.
- **Orgs that have not converted.** They keep the behaviour they had (C10).
- **A defence at the moment of conversion against tampering done before
  it**, beyond the review step (L11).
- **A flow for purging signed history.** None is required (L17).
- **Expiry of accepted state.** A Mac warns (G64) and is never stopped for
  being out of date (O1).
- **An independent witness.** No third party logs or co-signs the history.

End of the handed copy.

## Appendix: the system as built

This appendix is not part of the handed copy. It records where the system as
built falls short of the document above, what its builders accepted, and
where each ruling came from, so the designs can be compared afterwards. It
describes behaviour and names nothing in the code.

### A.1 Where the build falls short

"Advisor" means the security advisor reported it in the first review; I did
not check those against the code myself.

| # | Requirement | As built | Source |
|---|---|---|---|
| F1 | G44: reclaiming an org is decided by a person at a terminal. | The question can be skipped with a flag when no terminal is attached, so a script can complete a reclaim. Agents are kept from the human-only commands only by a list of what agents may run. | The builder's own report. |
| F2 | G56: push access cannot capture or block the upgrade. | The upgrade rests only on the Mac's own state from before the conversion. Someone with push access who made themselves an admin by hand before the conversion can author a conversion that upgrading Macs accept. A forged, internally consistent conversion published first holds upgrading Macs until each is anchored. | Read in the build; the builder flagged the second half. |
| F3 | G64: a Mac warns when it has not confirmed it is current. | No time is set and I found no such warning. | A search of the build. |
| F4 | T7: no anchor is writable below repo admin. | On GitHub the value that holds the root anchor can be written by anyone with write access to the repository, which the product gives every role holder. A team owner can rewrite the history and point the anchor at it. Rated high. | Advisor (R5). |
| F5 | T6, G56: the root anchor and the upgrade's voucher are obtainable where they are needed. | On GitLab the value can be read and written only by an Owner of the group, so a member's Mac cannot read it. A project in a personal namespace keeps it where a Maintainer can write it. | Advisor (R6, R7). |
| F6 | G65: roles and keys follow the forge account's permanent id. | Keys are looked up by username alone. Someone who registers a username a role holder gave up, and lists a key, passes as that role holder, an org owner included. | Advisor (R13). |
| F7 | G35: nothing a revoked person or key last signed is vouched for unseen. | A removal, a demotion or a key replacement vouches again, in the same change and with nobody looking, for every unit the revoked key last signed. | Advisor (R8); it is also what the first design specified. |
| F8 | G66: one verdict on every Mac. | Changes that need a forge answer are judged against the forge at each Mac's own check time, so honest Macs can disagree for good (L5, L9, L18). | Advisor (R10). |
| F9 | G50, G51: only the reclaiming Mac checks that earlier owners and admins lost push access. | Every Mac checks it again whenever it meets the reclaim, so the reclaim breaks the day a former owner is given access again. | Advisor. |
| F10 | G52: a reclaim with no saved trust keeps no role and no key but the new owners'. | It keeps team owners and keys as far as the history it read vouches for them, including ones a rollback brought back. | Advisor (R11). |
| F11 | T3: an anchor proves who issued it. | An anchor is trusted for who handed it over. It carries no proof of its issuer, and nothing trusted counts its uses. | Advisor (R14). |
| F12 | G37: ending a lost Mac's power includes its forge sign-in. | A lost Mac whose forge sign-in is still live can register its key again until the user ends that session on the forge. | The builder's own report. |
| F13 | G49, T4: a sole owner or admin with no trusted Mac has a way back. | Only signing power comes back by signing in. Trust needs an anchor from another admin, and a reclaim refuses while an owner still has push access, so this person is locked out. | Advisor (R12). |
| F14 | G53: a conversion is published only once it is vouched for. | A converter who is not a repo admin is told so, and the conversion is published anyway. | Advisor (R9). |
| F15 | G9: every added key is listed by the forge on that person's account. | An admin can record a key under an admin's or a team owner's name with no forge answer, and then sign as them. | Advisor. |
| F16 | 7.2: forge facts are proven against real accounts. | No run against a real forge account was part of the build. Invitations, joins and put-backs were not exercised end to end through the shipped app. | The builders' own reports; advisor (R5). |

### A.2 Limits the builders accepted, in their own terms

These describe the build, mechanism included. Where one survives as an
outcome it is listed in 7.4.

| Limit as the builders stated it | Where it went |
|---|---|
| Between a key reset and the publish of its change, other Macs see the old key's changes as signed by a departed author and hold for a short while. | Not kept as a limit; G35 says a person's own work carries over. |
| Someone with push access can place a forged competitor so that a restore stops and an org owner has to choose by hand. | The hostile case of L6; a cost under L14. |
| A private key is briefly visible to other processes of the same user while it is being stored. | Inside what G32 now promises (as safe as the login session). |
| An org owner's choice between histories is kept on their Mac only; other Macs follow through anchors issued afterwards. | O12. |
| A notice names whoever pushed the newest state, which may not be who made the bad change earlier. | Inside G39 ("where that can be established"). |
| A Mac whose accepted units never existed together in one state of the repository reads the history as lost after a restore. | O11. |
| The forge's record of pushes is finite and differs by forge and plan; some indirect grants of access may be misread as no access. | C12 and O10. |
| Anyone who can reach the relay can make something shaped like an anchor. | Closed by T3 (the issuer is proven). The agent half is O4. |

### A.3 Where the rulings came from

| Ruling | Source |
|---|---|
| Known limits and decisions of the first design | Matt's design approval, 2026-12-01. |
| G18 before any org converts; G59 with no known limits | Matt, 2026-12-02. |
| G51: a reclaim with no saved trust authenticates from the root | Matt, 2026-12-03. |
| Pinned root | Matt, 2026-12-03, herd gate c2d33647. Replaced in part by R5, R6 and R7. |
| Freshness, reclaim at a terminal, the upgrade, the purge | Matt, 2026-12-03, herd gate b7fce045. Re-checked by the security advisor as R1 to R4; R1 changed the first. |
| R5 to R7 | The security advisor's rulings on the root anchor, 2026-12-03. |
| R8 to R14 | The security advisor's first review of this document (its 23 findings), 2026-12-03. R8 was a product call; Matt ruled it on 2026-12-03 as the advisor recommended (show and ask). |
| R20, R21 | The security advisor's third and last review, 2026-12-03. They correct R19: a reclaim and the conversion are judged by their vouchers, and a false voucher for a key is bounded. |
| R38, R44, R45, R47, R48 | Matt's decision on the recovery key (2026-12-03) and the security advisor's rulings that follow from it, made after this document was approved. Now C3, G37, G49, G51 and G67. |
| R52, R53 | The security advisor's review of the v2 design, 2026-12-04. Now part of G37, G43, G54, G55, G67 and O2. |
| R15 to R19 | The security advisor's second review, 2026-12-03. R16 and R17 confirm two choices I made where its findings offered one: positions working together are in scope, and G9 is the general rule for added keys. |
