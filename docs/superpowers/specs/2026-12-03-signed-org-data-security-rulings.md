# Signed org data: security rulings

Rulings by the security advisor for the whole-system review of signed org
data (2026-12-03). Matt handed security-engineering calls to this role.

How to read a ruling:

- **Pick** is the option chosen, verbatim where the question had options.
- **TECHNICAL** means the advisor decided. The default is the safer option
  that keeps the system usable for a small team.
- **PRODUCT** means the call trades something a user would notice, so Matt
  decides. Those carry a plain-words question and a recommendation.

Prior art leaned on: TUF (theupdateframework.io) and gittuf's design, with
the gittuf spike's findings.

## Batch 1: Matt's four answers on gate b7fce045, re-checked

### R1. Must a Mac notice it has seen nothing new? (q1, freeze)

- **Matt's answer:** leave it open for the redesign.
- **Pick: change.** "Require a warning: a Mac must tell its user when it
  has not been able to confirm it is current within a set time, and keeps
  working."
- **Why:** A freeze is the one failure in the model that is silent, and
  every other hold is required to be visible. A warning costs nothing a
  user would mind and gives the person the one signal that exposes a
  blocked or stalled sync. "Confirmed current" means a fetch from the forge
  that succeeded and verified, never just "the network is up". The design
  names the time; a few days is the right order.
- **Not picked:** expiry, as TUF does it. With no server of ours nobody can
  refresh a timestamp unattended, and the only parties able to freeze a Mac
  are the forge (out of scope) and someone blocking its network, whom the
  warning exposes. A hard stop would turn a forge outage or a week offline
  into everyone losing shared data. If Matt ever wants it, that is a
  PRODUCT call, and the recommendation is no.
- **TECHNICAL.**

### R2. Does reclaiming an org need a person at a terminal? (q2)

- **Matt's answer:** terminal only, no skip.
- **Pick: keep.** "Reclaim is a human-only decision: a person at a
  terminal, no flag that skips the question, never an agent. Same bar as
  accepting an anchor and choosing between histories. The skip flag that
  was built becomes a finding for the review."
- **Why:** A reclaim replaces who owns the org for every member, so it is
  the highest-stakes trust decision there is. A skip flag lets any script
  or agent holding a repo admin's sign-in finish it. It is rare and
  deliberate, so asking costs a small team nothing.
- **Addition:** a reclaim from a Mac with no saved trust must also show the
  root it authenticated from (the commit, who signed it, when), so the
  person confirms the history, not only the new owners.
- **TECHNICAL.**

### R3. Can push access capture or block the one-time upgrade? (q3)

- **Matt's answer:** require no capture and no block.
- **Pick: keep.** "Require both: a member with push access must not be able
  to capture the upgrade or block it, even by editing roles before the
  conversion. How is left to the design; the root anchor is the obvious
  candidate. As built this is a gap, recorded as a finding."
- **Why:** Capture is a takeover of the whole org by anyone with push
  access, at the moment every Mac is most exposed. Whatever tells the
  genuine conversion apart also lets a Mac pass over forged ones, so
  closing the block costs nothing extra.
- **Caveat that changes the threat model:** the "obvious candidate" does
  not work as built. On GitHub the pin can be written with push access
  (R5). On GitLab it can be read only by a group Owner (R7), so a
  read-only member's Mac cannot see it. The requirement must say the
  voucher has to be both unwritable with push access and obtainable by
  every upgrading Mac, and must not name a candidate.
- **TECHNICAL.**

### R4. Is a deliberate history purge a limit or a flow? (q4)

- **Matt's answer:** accept as a limit.
- **Pick: keep.** "Accept as a limit: purging signed history is rare and
  its cost is anchoring every Mac again. No purge flow is required of any
  design."
- **Why:** A signed "forget this history" operation is exactly the
  truncation an attacker wants, and TUF has nothing like it. A purge also
  fixes little: every Mac and every removed member already holds the
  content. The right answer to a leaked secret is to change the secret.
- **Addition:** user docs should say that plainly: rotate the secret, do
  not purge.
- **TECHNICAL.**

## Batch 2: the root pin (PR #1317 and what it rests on)

Forge facts these rest on, read from the forges' own docs on 2026-12-03:

- GitHub, "Repository roles for an organization": the rows "Create,
  update, and delete GitHub Actions variables on GitHub.com" and "...
  using the REST API" are allowed for Write, Maintain and Admin. The
  variables guide says: "To create secrets or variables on GitHub for an
  organization repository, you must have `write` access. For a personal
  account repository, you must be a repository collaborator."
- GitHub, same table, Admin only: "Manage webhooks and deploy keys",
  "Create autolink references", "Edit the custom property values for the
  repository", "Manage branch protection rules and repository rulesets".
- GitLab, group variables API: "You must have the Owner role for the
  group." Project variables: "You must be a project member with the
  Maintainer role." (GitLab's permissions table disagrees with that page
  and shows Owner only; the worse case is assumed.)
- rt grants role holders Write on GitHub and Developer on GitLab. So on
  GitHub every team owner can write a repository variable; on GitLab a
  Maintainer exists only where someone granted it by hand.

### R5. GitHub: is a repository variable a root anchor? (new finding)

- **Question:** the root pin on GitHub is the repository variable
  `MATTSTACK_SIGNED_ROOT`. The design and PR #1317's spec text say only a
  repo admin can write it. Is that true, and if not, what follows?
- **Pick: change. It is not an anchor.** Anyone with write access can
  create, update or delete a GitHub repository variable, and rt gives
  write access to every role holder. A team owner can rewrite the history
  with a root naming themselves and point the pin at it. A reclaim from a
  Mac with no saved trust then authenticates the forged history, keeps the
  forger's team owners, keys and pack, and the new owners anchor every
  member onto it.
- **What follows, in order:**
  1. No org on GitHub converts until this is fixed. Nothing is exposed
     today because no org has converted.
  2. PR #1317's spec text must stop saying the GitHub variable is
     admin-only.
  3. Until a real anchor exists, a reclaim with no saved trust on GitHub
     refuses instead of trusting the variable (fail closed), and says why.
  4. The lasting fix is chosen in the redesign. Recommended, in order of
     preference: (a) no forge setting at all: the root is vouched for by a
     statement signed with a key the forge lists on an account the forge
     says is a repo admin when the Mac checks, the same two live checks a
     reclaim already rests on; it works on both forges, every plan and
     every ownership shape, and goes stale safely when that admin leaves;
     (b) a forge setting that the forge's own permission table says only
     the top role can write.
  5. Whatever is chosen is proven against real forge accounts before any
     org converts: a write-role test user must be refused and an admin
     allowed, on both forges and for a user-owned repo. The build had no
     run against a real forge, which is how this got through.
- **TECHNICAL.**

### R6. GitLab personal namespace: pin in a project variable Maintainers can write (PR #1317 limit 1)

- **Pick: change.** Do not accept it as a known limit. A project in a
  personal namespace has no place for a pin that only its owner can write,
  so a reclaim with no saved trust refuses there and says why: move the
  project into a group and pin it from a Mac that trusts the org, or
  reclaim from a Mac that has saved trust.
- **Why:** An anchor that the people it guards against can write is not an
  anchor, and the caveat sits in a spec nobody reads at the moment they
  reclaim. The cost is close to nothing: a personal namespace's owner can
  never lose push access and is nearly always a recorded org owner, and a
  reclaim already refuses while a recorded owner has push access. So the
  path that is given up is one that almost never opens.
- **Note:** R5's option (a) removes this limit too, since the namespace
  owner's own account keys are something only they control.
- **TECHNICAL.** Told to Matt in the digest as a behaviour change: a
  reclaim with no saved trust is not offered for a GitLab project in a
  personal namespace.

### R7. GitLab: only a group Owner can read or write the pin (PR #1317 limit 2)

- **Pick: keep.**
- **Why:** It fails closed. The people who can write the pin are a subset
  of the repo's admins, since a group Owner is an Owner of every project in
  the group. A project Owner who is not a group Owner is told to ask a
  group Owner, and every GitLab group has one. A reclaim from a Mac with
  saved trust is unaffected.
- **Consequence to carry into the redesign:** this pin cannot be what
  vouches for the upgrade on members' Macs, because they cannot read it
  (see R3).
- **TECHNICAL.**

## Batch 3: rulings from the threat model review (round 1)

These came out of reviewing the threat model doc (commit ed8ad488f6 on
branch threat-model). Each is also a numbered finding sent to its author.

### R8. Should removing a person or key vouch for their last work unseen?

- **Question:** today a removal, a demotion or a key replacement re-signs,
  in the same change and with nobody looking, every unit whose current
  state the removed person or key last signed.
- **Pick: PRODUCT.** Recommendation: no. The person revoking is shown each
  such unit and what changed in it, and picks keep or put back. A person
  replacing their own Mac's key carries their own work over without being
  asked.
- **Why:** For a lost or compromised key, signing again launders whatever
  the attacker last signed, and it skips the keep or put back review that
  exists for exactly this case. The cost is one extra screen in a rare
  admin action.
- **Plain question for Matt:** "When you remove someone from the org, or
  cut off a lost Mac, should mattstack quietly approve everything they
  last changed, or show you what they last changed and ask keep or put
  back?" Recommended: show and ask.
- **Matt ruled, 2026-12-03: show and ask.** Relayed by the shepherd. The
  threat model's G35 is no longer pending.

### R9. May a conversion go live before it is vouched for?

- **Pick: no.** A conversion is published only once the thing that vouches
  for it is in place. If the person converting cannot produce it (they are
  not a repo admin), the conversion stops before publishing and names who
  can.
- **Why:** Matt ruled that push access must not capture or block the
  upgrade. A conversion with no voucher leaves upgrading Macs nothing to
  tell it from a forged one, so they either take it on sight or hold. This
  follows from his ruling; it is not a new trade.
- **TECHNICAL.**

### R10. Limits L5, L9 and B1: may verdicts depend on when a Mac looks?

- **Pick: change. A new design should remove them.** Required outcome: a
  change gets the same verdict on every Mac whenever it checks. Once a Mac
  with authority has rejected a change and published the put-back, no Mac
  later accepts the rejected change. Once someone with authority has
  accepted a forge-vouched change and built on it, later Macs need no
  forge answer for it.
- **Why:** L9 is worse than its text. A demoted role holder who still has
  push access can list the key later; Macs that were away then follow
  their line while every other Mac rejects it. Recording the verdict in
  the history closes L5, L9 and B1 together and costs users nothing.
- **Also:** a limit Matt accepted is a ceiling. A design may always do
  better than an accepted limit.
- **TECHNICAL.**

### R11. What does a reclaim from a Mac with no saved trust keep?

- **Pick: data, but no roles and no keys** other than the new owners'. The
  new owners name team owners again.
- **Why:** Someone with push access can force the history back to an older
  state that was valid when signed. A reclaim that keeps "what the history
  vouches for" then keeps a team owner who was removed later, with their
  keys. Keeping no authority makes the rollback worthless for takeover. It
  costs the new owner a few steps in a flow that is rare by design. The
  content rollback that remains is listed as a limit to be judged.
- **TECHNICAL.** In Matt's digest as a behaviour change.

### R12. A sole owner or admin whose only trusted Mac is gone

- **Pick: there must be a way back that needs no other person.** A
  recorded org owner or admin who can obtain the root anchor regains trust
  by verifying the history from the root, at a terminal, as one of the
  human-only decisions.
- **Why:** "A sole org owner is never locked out by losing a Mac" is
  promised, but only signing power comes back by signing in. Trust needs
  an anchor from another admin, and a reclaim refuses while an owner still
  has push access. As built this person is locked out.
- **TECHNICAL.**

### R13. Roles name forge usernames: what if the name changes hands?

- **Pick: bind roles and key records to the forge's permanent account
  id.** A key is believed only when the forge lists it on the same account
  that held the role. A username that now belongs to a different account
  holds nothing.
- **Why:** A username given up by a rename or a deleted account can be
  registered by anyone. Someone with push access who takes the old name
  and lists a key passes the "change your own key record" rule as that
  role holder, an org owner included. The accepted limit L1 leaves the old
  name in the roles, so it hides a takeover. Verified in the code: keys
  are looked up by username alone.
- **TECHNICAL.**

### R14. Must an anchor prove who issued it?

- **Pick: yes.** An anchor names its issuer and is signed with a key the
  forge lists on the issuer's account. The accepting Mac checks that and
  shows the issuer's forge username before asking. An anchor that
  disagrees with the root anchor is refused. A Mac that can verify from
  the root needs no anchor from a person.
- **Why:** "Trusted for who handed it over" rests a new Mac's whole trust
  on someone recognising a message, and a team owner with push access can
  hand a new or reinstalled colleague an anchor onto a forged history.
  TUF starts a new client from the root, never from a peer's word.
- **TECHNICAL.**

## Batch 4: rulings from the threat model review (round 2)

Round 2 reviewed commit 41cd20cc85 on branch threat-model. The author's
choices on three open points are confirmed here, and three new points are
ruled.

### R15. Regaining trust from the root: is an older state acceptable?

- **Question:** a Mac that starts from the root cannot tell the newest
  valid state from an older one, so a rolled-back history gives a sole
  owner an older state, old roles included.
- **Pick: acceptable as an open limit, with one rule added.** Before it
  asks, a regain from the root shows who holds each role in the state it
  reached and when each unit last changed there. A design may also let a
  repo admin move the root anchor forward to a later state, which shortens
  how far back a rollback can reach.
- **Why:** Nothing but another Mac's saved trust can prove recency, and
  the sole owner has none. The person is the only check left, so they must
  be shown what a rollback would change: the roles and the dates. The real
  fix is the same as for limit L3, removing the other person's push
  access.
- **TECHNICAL.**

### R16. Are positions working together in scope?

- **Pick: yes, as the author wrote it.** Every guarantee holds against any
  combination of the positions it holds against singly, and together they
  gain no more than the sum of what their roles allow.
- **Why:** A removed member with a friend who still has push access is the
  ordinary case, not an exotic one.
- **TECHNICAL.**

### R17. Must every key added to a record be listed by the forge?

- **Pick: yes, the stricter option the author took.** Any key added to
  anyone's record, by anyone, must be listed by the forge on that person's
  own account. Only removing a key needs no forge answer.
- **Why:** Identity is the forge account. A key recorded on a colleague's
  word lets an admin sign as someone else.
- **Limit of the claim:** a Mac that checks later relies on whoever with
  authority accepted the change (R19), so attribution rests on the forge's
  listing as checked at the time, not on every Mac asking the forge
  forever.
- **TECHNICAL.**

### R18. What does the one-time upgrade rest on?

- **Pick: the voucher alone.** An upgrading Mac accepts as its first
  trusted state exactly the conversion the voucher names, and nothing
  else. The Mac's own state from before the conversion decides nothing.
- **Why:** The condition "the author was an admin in this Mac's own last
  state" contradicts Matt's no-block ruling: a hand edit of the roles
  before the conversion, which push access allows, strands every Mac that
  last synced inside that window, and so does an honest late promotion.
  That state was never protected, so it adds no safety once a repo admin's
  voucher exists. With the voucher the upgrade stops being trust on first
  use.
- **TECHNICAL.**

### R19. When a rejection and an acceptance of one change collide

- **Question:** R10 gave two rules. A rejected change stays rejected once
  the put-back is published, and a forge-vouched change needs no forge
  answer once someone with authority built on it. A person acting in bad
  faith could build on a change that honest Macs reject.
- **Pick:** whichever of the two is published first settles it, for every
  Mac. "Someone with authority" means someone who could have made that
  change themselves, so nobody can settle a change to an org owner's keys
  but an org owner.
- **Why:** Both are statements in the history, so order decides and every
  Mac reads the same order. Limiting who can settle a change to those who
  could have made it gives a false witness nothing they could not do
  directly.
- **TECHNICAL.**

## Batch 5: rulings from the threat model review (round 3, the last)

Round 3 reviewed commit 0e302f8614 on branch threat-model. All eight round 2
findings were folded in as written. Two gaps remained, both in R19 as I
wrote it, so these two rulings correct my own.

### R20. A reclaim is judged by a voucher, never by who built on it

- **Question:** R19 says a change that needs a forge answer is settled once
  someone who could have made it builds on it. For a reclaim that person is
  a repo admin, which the history cannot show. Read loosely, a forger with
  push access could publish a reclaim naming themselves owner, build on it,
  and have later Macs accept it. Read strictly, a real reclaim turns
  unauthorized the day its author stops being a repo admin, and a former
  admin whose access comes back would undo it.
- **Pick:** a reclaim is accepted only if a repo admin vouches for it the
  way a root is vouched for (R5), and it is published only once that
  voucher is in place. Building on a reclaim or on the conversion settles
  nothing: each is judged by its voucher. A Mac that meets a reclaim after
  its author stopped being a repo admin never reaches the opposite verdict
  from a Mac that met it before; where it cannot tell, it holds. When the
  repo admin behind a signed statement stops being one, another repo admin
  can vouch again for the same state.
- **Why:** A reclaim replaces every owner, so its authority can only come
  from outside the history, exactly as a root's does. Anything inside the
  history, the forger can write.
- **TECHNICAL.**

### R21. A false voucher gains nothing above their role or after it

- **Question:** under R19 a person with authority over someone's key
  record can add a key the forge never listed and settle it at once by
  building on it. R19 claimed this gives them nothing they could not do
  directly. That is wrong in two cases: the named person is later promoted
  above them, and they are later removed but keep signing under the other
  name.
- **Pick:** four rules.
  1. A key never settles the change that added it, and whoever settles a
     change is named in the history as having done so.
  2. A key that stands only on someone's word gains no power when its
     named person is later promoted.
  3. Such a key is no longer accepted once the person who vouched for it
     is removed or demoted, or the key they vouched with is revoked.
  4. A person's own Mac tells them when their key record holds a key the
     forge does not list on their account.
- **Why:** No forge answer is signed, so someone has to be believed about
  what the forge said. The harm of believing them must stay inside their
  own role and end with it. Rule 4 is cheap, since anyone can read which
  keys an account lists, and it is the only thing that catches a key
  planted to make a change look like a colleague's.
- **Limit that remains:** while they hold their role, a person with
  authority over a colleague's key record can sign under that colleague's
  name. They gain no authority by it, only the name.
- **TECHNICAL.**

## Batch 6: rulings from the blind design review (round 1)

Round 1 reviewed the blind design at commit 0c2a4d8be6 on branch
blind-redesign, against the handed threat model and public prior art only.
These rulings answer its open questions and settle choices its findings
turned on. They say nothing about the existing build.

### R22. May a signed choice by an org owner move a Mac off a history it accepted?

- **Question:** the design lets an org owner settle two competing
  histories with a signed entry, and lets a Mac on the losing side follow
  it. G19 says a Mac never follows a rewrite on its own.
- **Pick: yes, with four conditions.** The entry is judged in that Mac's
  own accepted state, where its signer must be an org owner with a good
  key. The losing entries are kept in the repository, checked as a chain
  from the fork, and include that Mac's own head. The chosen history is
  valid from the fork and contains the entry the root anchor names,
  wherever that anchor can be read. The Mac tells its user it moved.
- **Why:** An org owner in a Mac's own state could have changed every unit
  to the same contents with ordinary changes, so the choice gives nobody
  new power, and the Mac follows a person with authority, not a rewrite.
- **Amended by R47 (2026-12-04):** that reason stops being true once the
  recovery key (R38) is built. A fifth condition then applies: a choice
  signed with a Mac key alone must be something that person's recovery key
  can undo, on every Mac that followed it.
- **TECHNICAL.**

### R23. May a repo admin's voucher confirm a person's replacement key?

- **Question:** a sole org owner who lost every Mac has nobody who may
  confirm their new key, so that key rests on the forge's listing for as
  long as they are alone. A repo admin's voucher at a later point could be
  read as confirming it.
- **Pick: no.** A voucher says a history is the org's. It never confirms a
  key. Instead, a person's own newer key, once the forge lists it on the
  same account, may confirm that person's older keys, so only the newest
  one rests on the listing.
- **Why:** Matt ruled that being repo admin is not a mattstack role. The
  forge already says which keys an account holds, so the person's own
  account can speak for its older keys without anyone gaining a say.
- **Limit that remains:** in an org with one org owner who has lost every
  Mac once, changes signed since then rest on the forge listing that
  owner's current key. A second org owner cures this only if named before
  the loss.
- **TECHNICAL.**

### R24. Does a reclaim with no saved trust keep people's encryption keys?

- **Pick: no.** It keeps the list of people and the data, and no key of
  any kind but the new owners'. Each member's encryption key comes back
  through a signed response, as when they first joined.
- **Why:** A history that was rolled back can list a removed person again.
  If their encryption key came back with them, the new owners' first
  re-encryption would hand that person the secrets. This reads R11's "no
  key" to cover encryption keys.
- **TECHNICAL** (digest item).

### R25. Background pickup of edited files, or an explicit save?

- **Pick: background pickup stays,** with two guards. A file or folder
  that cannot be read is never taken for a deletion. A missing unit folder,
  or the deletion of most of a unit, waits for the person's yes.
- **Why:** That sync publishes without asking is ground the threat model
  fixes (C4). The harm worth stopping is an accident, such as an emptied
  folder, being signed and sent to every teammate as a real change.
- **TECHNICAL.**

### R26. Who may undo a reclaim that cannot be verified?

- **Pick:** a Mac undoes a reclaim with no person asked only when the
  forge gives a definite answer that no repo admin vouched for it. Where
  the answer is "cannot tell" (the statement's signer is not a repo admin
  now), every Mac holds, and an owner or admin of the earlier state is
  asked, once per signer.
- **Why:** G50 says a Mac that cannot tell neither accepts nor undoes. A
  real reclaim must not be undone by software the day its author changes
  jobs and a former owner's access comes back.
- **TECHNICAL.**

### R27. What goes when a key is revoked?

- **Pick:** every key that was added under it goes too, unless someone
  confirms it again with a key outside that chain. A person replacing a
  key on the same Mac is the one exception, and it is their own act.
- **Why:** R21 says a key someone vouched for stops working once the key
  they vouched with is revoked. A person's own key vouches for the keys it
  adds, so a stolen key must not be able to leave a second key behind.
- **TECHNICAL.**

### R28. Must signing keys live in the Mac's secure hardware?

- **Pick: not now.** A key held in the login keychain and never exported
  meets G32 as written.
- **Why:** Secure hardware would add a second signature type for a gain
  the threat model does not ask for. It can be added later without
  changing anything else.
- **TECHNICAL.**

## Batch 7: rulings from the blind design review (round 2)

Round 2 reviewed the blind design at commit 90f010513d, on the same terms as
round 1. The designer raised three changes of its own for a ruling (R29, R30,
R33). Two rulings correct fixes I gave in round 1 (R31, R32).

### R29. Is the key that reports a lost Mac spared by its own cascade?

- **Question:** R27 removes every key added under a revoked key. A person's
  surviving Mac may itself have been confirmed by the lost one, so the report
  would remove the key that signs it.
- **Pick: yes, it is spared,** for that one change only. It stays marked as
  added under the lost key, it confirms no other key in that change, and a
  later removal signed by anyone else still takes it.
- **Why:** Whoever holds one of a person's keys can already remove that
  person's other keys one at a time, so this gives a thief nothing new. A
  thief's key that spares itself this way is still removed by the owner's own
  report.
- **TECHNICAL.**

### R30. May unauthorized files be written over, not kept in the history?

- **Question:** the first draft kept every unauthorized change in the signed
  history, marked rejected. The revision leaves such a file out, and the next
  honest change takes its place.
- **Pick: yes, on two conditions.** Every Mac must reach "unauthorized" from
  the signed history alone, by one stated rule, so no Mac writes over a
  change another Mac accepted. And a reclaim is written over only on the
  forge's own answer: an empty forge setting, or a signing key the forge does
  not list on its author. A missing file in the repository is never that
  answer, because anyone with push access can delete a file.
- **Why:** Junk then cannot grow the history or stop anyone. The danger is
  two Macs disagreeing about what is junk, so the rule has to be exact and
  the same everywhere.
- **Limit that remains:** a repo admin who takes the key behind their own
  reclaim off the forge by hand, before another repo admin has vouched for
  it, withdraws it for Macs that have not seen it yet. The product itself
  vouches again with the new key first.
- **TECHNICAL.**

### R31. Who may freeze new keys on an account?

- **Question:** round 1 asked for a per-person freeze, so a lost Mac whose
  forge sign-in is still alive cannot register a new key. As designed, any of
  the person's own keys could set it.
- **Pick:** a freeze set with the person's own key only stops other Macs
  from confirming that person's new keys with nobody asked. Only someone else
  with authority over that person's keys can set a freeze that refuses new
  keys outright. Either kind is lifted by the person or by that someone else.
- **Why:** A thief holds one of the person's own keys. With the full freeze
  the thief could remove the person's other keys, freeze the account, and
  the person could never register a key again. A sole org owner would be
  locked out for good, which G37 and G49 forbid. This corrects my round 1
  fix.
- **Limit that remains:** a person who reports their own lost Mac is exposed
  until they end that Mac's forge sign-in, as G37 already says.
- **TECHNICAL.**

### R32. A converted org with no voucher a Mac can verify: unsigned, or hold?

- **Question:** round 1 let a Mac that has not upgraded treat an org as
  unsigned when the forge gives a definite answer that there is no voucher.
- **Pick:** that stands only where the voucher is a forge setting. Where the
  voucher is a signed statement, a Mac that sees a well-formed first signed
  state and no statement it can verify holds, as T5 says.
- **Why:** A statement stops verifying when its signer changes keys, and a
  statement kept in the repository can be deleted by anyone with push access.
  Neither proves the org never converted. This narrows my round 1 fix.
- **TECHNICAL.**

### R33. Signed content that was never published: put back with nobody asked?

- **Pick: no, a person with authority over the unit is offered the
  put-back.**
- **Why:** A rewritten history can make an honest change look this way to a
  Mac that had not accepted it yet, and the author's own Mac restores the
  content by itself when it still has it. Undoing the change unasked would
  discard honest work on doubt (G40).
- **TECHNICAL.**

### R34. Should future releases enforce a minimum release per org?

- **Pick: no.**
- **Why:** Every release that knows signing already stops on a format it
  does not know, and nothing can bind releases that have shipped. A second
  mechanism would add nothing. The stated gap for the oldest releases stays.
- **TECHNICAL.**

## Batch 8: blind design review, round 3 and verdict

Round 3 reviewed the blind design at commit 4e590cdab8. It was the last
round. All fourteen round 2 findings were folded in.

### R35. May a new key that only the forge vouches for lift a freeze on its own account?

- **Question:** the designer added a rule of its own: a key that is still
  waiting to be confirmed cannot lift the freeze on its own person's
  account.
- **Pick: no, it cannot. The added rule stands.**
- **Why:** A lost Mac whose forge sign-in is still alive could register a
  key, lift the freeze with it, and then have another Mac confirm that key
  with nobody asked.
- **Limit that remains:** a person whose every key is of that kind (a sole
  org owner who lost every Mac) cannot lift a freeze on their own account.
  It costs them nothing, because nobody else confirms keys for them.
- **TECHNICAL.**

### R36. Is the blind design approved after three rounds?

- **Pick: no. One Critical finding remains,** in how a new key that only the
  forge vouches for is confirmed or rejected.
- **Why:** Such a key works as soon as the forge lists it. Its first change
  can remove the keys of every person who could reject it, and the design
  then no longer counts their rejection. So an org owner who reports a lost
  Mac at once, and ends its sign-in within the hour, can still lose the org
  for good if the lost Mac registered a key in that hour. Two such keys can
  also confirm each other, and a later rejection loses to them. This breaks
  G37 and G66.
- **What that area must guarantee:**
  1. A new key can never change who may confirm or reject it, by anything it
     signs or anything that follows from that.
  2. A decision by someone whose own standing is settled always beats a
     decision by someone whose standing is not, whichever came first.
  3. Two new keys can never confirm each other.
- **Why I am not giving a patch to approve:** every round found a Critical
  or Important fault in this one area, and two fixes I gave in it were
  unsafe. The second of them, R31, is what exposed this fault. The area
  should be rebuilt from the three properties above and reviewed again.
- **Everything else:** fixed. Outside this area the design would be
  approved, subject to the forge facts it lists as still to be proven.
- **TECHNICAL.** What happens next is for the shepherd and Matt.

## Batch 9: blind design review, round 4 (the rebuilt key rules)

Round 4 reviewed revision 4 of the blind design (commit 0da480d24d), limited
to how a new key is confirmed or rejected (5.3 with 4.6). The shepherd asked
for a plain verdict and no more patches from either side.

### R37. Is the rebuilt key area approved?

- **Pick: no. One Critical finding remains.** It is the mirror image of the
  last one, and it comes from the first property I set in R36, not from the
  designer's work.
- **What the rebuild got right:** it meets all three properties from R36.
  Both attacks from round 3 are closed. A thief's new key can always be
  rejected by a key that stood before it, and two new keys cannot confirm
  each other.
- **What is still wrong:** property 1 says a new key can never change who
  may reject it. That shields a stolen old key too. A person who lost their
  only Mac signs in on a new one, and the new key removes the lost Mac's
  key. Under the rebuilt rules the lost Mac's key can still reject the new
  key, and that rejection is final on every Mac. Where nobody else may
  manage that person's keys (a sole org owner), the stolen key keeps this
  power for good. One commit, pushed by anyone with push access, hands the
  org back to the stolen key and drops every change the owner made since
  the loss. This breaks G37 and G49.
- **Why it cannot be patched in place:** in the history, "a thief's new key
  removes the owner's old key" and "the owner's new key removes a stolen old
  key" are the same entries. Revision 3 let the new key win, which broke the
  first case. Revision 4 lets the old key win, which breaks the second. Only
  the forge knows which key is the person's now.
- **Correction to R36:** property 1 is one-sided as I wrote it. The
  requirement has two sides. A thief's new key must never remove the owner's
  old key for good, and a stolen old key must never cancel the owner's new
  key for good. No rule that reads the history alone can do both.
- **Also found, Important:** the rules for what each Mac does before a final
  decision are not fully defined. Three keys that reject each other in a
  ring have no outcome, and the order in which a Mac hears from the forge
  can decide which side it takes.
- **TECHNICAL.**

### R38. What should end a lost Mac's key when its owner has no other Mac and nobody else may manage their keys?

- **Decided by Matt (2026-12-03): a printed recovery key.** This entry first
  held the open question and my recommendation. It now records the decision.
- **The rule:**
  1. Everyone who holds a role gets a second key at setup, the recovery key.
     It is kept off the Mac, on paper or in a password manager. Members sign
     nothing, so they have none.
  2. The recovery key outranks that person's Mac keys. It can remove any of
     them and confirm a new one.
  3. A Mac key can never remove, replace or reject the recovery key.
  4. A dispute between one person's keys is settled by the history alone, so
     every Mac reaches the same verdict whenever it looks. G66 stays as
     written.
- **Why:** it is the only option that takes the forge out of the tie. R37
  showed that the history cannot tell owner from thief when both hold only
  Mac keys. A thief who holds the lost Mac's key, with or without its forge
  sign-in, does not hold the code. TUF and gittuf keep an offline root key
  for the same reason; Apple's recovery key and Keybase's paper keys are the
  same idea. It works the same on GitLab.
- **What it costs:** every role holder saves a code once. Whoever holds the
  code is that person.
- **Code and only Mac both lost:** the person falls back to a reclaim (Matt).
  G51 as written refuses that reclaim; R44 changes it.
- **Changes to the threat model:**
  1. G49: "without a stored code" now allows the recovery key.
  2. G37: with no other Mac, a lost Mac's key is ended from a new Mac with
     the recovery key. Signing in to the forge alone no longer does it. "A
     sole org owner is never locked out by losing a Mac" holds while they
     have the code; without it, a reclaim.
  3. A new guarantee for the recovery key itself: rules 2 and 3 above, and
     that it signs nothing except changes to its own person's keys. It is
     added under G9 like any other key. Where a person's record has none,
     that person may add one. Once it has one, only the recovery key itself
     or someone G7 lets change that record may replace it, never that
     person's Mac keys.
  4. Added after round 5 of the blind design review (finding 39, R45): a Mac
     key cannot beat its own person's recovery key by acting first. With the
     recovery key, a person can end a Mac key of theirs and be back in the
     role they held, whatever that key, or anything that rests on what it
     signed, did first. A change stands against this only once the recovery
     key itself has signed it, or someone whose own standing rests on
     nothing that Mac key signed has made or confirmed it. A repo admin's
     voucher over a later state of the org counts as such a confirmation,
     as a reclaim does (added by R48). G19 and G66 hold as written.
- **What follows from change 4:** a role holder's own step-down or handover
  that is signed only with a Mac key can be undone with the code until the
  code, or such a person, confirms it. Nothing in the history tells a real
  step-down from one a thief signed with the same key.
- **What it does not change:** a reclaim still sits above every key, the
  recovery key included, and still rests on a repo admin's voucher (R20).
- **My recommendation changed before the decision.** I first recommended the
  repo admin's voucher. I withdrew it: outside GitHub org repos that voucher
  is a signed statement checked against the forge when a Mac looks, which is
  the forge's key list with "must be a repo admin" added.
- **Options not chosen:**
  1. A fresh forge sign-in plus the forge's key list. Macs can disagree for
     a while, a Mac that was away cannot check it later (G66), and a stolen
     sign-in becomes as strong as a stolen key.
  2. The repo admin's voucher. See above; a sole owner who is not the repo
     admin would also need one.
  3. Another of the person's Macs approves. Already in the design, and no
     answer when there is no other Mac.
  4. Signing with no long-lived key (Sigstore style). It replaces the whole
     key design, depends on an outside service for every check, and fits
     GitLab poorly.
  5. Accept it as a limit.
- **PRODUCT.**

## Batch 10: reviews of the as-built code

Two reviews of documents written against the code as built (commit
a0e45dec4d). The blind rules do not apply to these. Findings went to each
author by chat.

### R39. Are the attack review's eleven successful attacks real, and are its severities right?

- **Reviewed:** the attack review at commit 758937e56f and its tests.
- **Pick: all eleven are real. The severities stand, with one open.**
- **Why:** I ran the three attack test files with the findings shown. All
  15 finding tests fail on their intended final check, none on setup.
- **Findings:**
  1. High. AR-11's block needs no hand-made admin. An account with push
     access alone can publish a conversion that names a real admin and
     carries its own key list, and every Mac that has not upgraded holds.
     Fix: add that test and reword the precondition.
  2. High. AR-4 stops every team, not only the org unit: each team's newer
     changes wait while the org unit is not accepted. Fix: assert it in the
     test and say it in the impact.
  3. Medium. AR-5 says a key reset is refused when the planted key is the
     newest org change. No test shows it. Fix: add the test, and try the
     owner's put-back from a second Mac in it. If the person has no route
     left, AR-5 is High.
  4. Medium. AR-2's test does not run the daemon's own round or a real
     put-back. Fix: drive both, or say the daemon round is shown by reading.
  5. Medium. AR-1 does not list which readers it reaches (team settings,
     the pack's skills list, the husk opt-in). Fix: list them and check each.
  6. Medium. AR-8 is High here and Critical in the design comparison. See
     R41.
  7. Low. AR-6's test never checks its second half. Fix: check both
     together.
  8. Four attacks I could not rule out by reading, each needing a test: a
     flipped data branch pointer (Medium), two team names that differ only
     in case (Medium), a forge answer that only some Macs can read (Low),
     and a merge whose push record names both sides (Low).
- **TECHNICAL.**

### R40. Are the design comparison's verdicts, severities and proofs right?

- **Reviewed:** the design comparison at commit 7a7ebff707.
- **Pick: the verdicts stand. Four changes to the fix list, three smaller
  ones.**
- **Why:** every code citation I checked was right, and the rebuild or keep
  call for each area follows from them. The fix list misses what the attack
  review found.
- **Findings:**
  1. Critical. Fixes 18 and 20 are rated Low. With push access alone, a
     folder whose name differs only in case replaces a signed team's files
     on a default Mac disk, readers take those files, and a role holder's
     daemon signs them. Fix: rate both Critical, widen each proof to that
     route, and add a row for paths that are equal after case folding.
  2. High. Fix 3 and the order of work rest on my three properties as first
     written. R37 corrected property 1 and R38 is not decided. Fix: mark fix
     3 as waiting on R38 and put that decision first.
  3. High. Missing fix. A link by someone with no authority over a unit can
     change that unit's verdict to one no verb clears, which stops every
     team. Fix: add it, with the attack test as proof.
  4. Medium. The comparison says every self-added key is checked with the
     forge. It is not when the link is signed with a key already on record.
     Fix: correct the row and add the fix: every added key is checked,
     whoever signs.
  5. Medium. Two severities differ from the attack review. See R41.
  6. Low. The keep list includes the role rules file, but one rule in it is
     an open fault: an admin may change another role holder's keys with no
     forge check. Fix: narrow the keep line.
  7. Low. The proof for the upgrade fix should include a forged conversion
     from an account with no role. Fix: add the case.
- **TECHNICAL.**

### R41. Where the two documents rate the same fault differently, which rating holds?

- **Pick:**
  1. Keys and roles follow usernames: **High, and it blocks conversion.**
  2. A removal signs the removed person's last work unseen: **Medium.**
  3. Readers take working tree files, and a Mac signs content that is not
     its user's own edit: **Critical** for both.
- **Why:**
  1. The attack needs a role holder to give up their name and the new
     account to get push access. The fix changes what is signed, so it
     cannot wait until after an org converts.
  2. The work was already accepted when it was signed. What is lost is the
     review R8 asks for.
  3. Push access alone changes what every Mac on a default disk reads, and
     gets it signed by a role holder.
- **TECHNICAL.**

### R42. Two ratings still differ after the design comparison's second revision. Which hold?

- **Reviewed:** the design comparison's revision 2 (commit 562bfe0562). All
  seven findings of R40 are folded in as written. One wording change of the
  author's is accepted: the keep list names the two role refusal rules.
- **Pick:**
  1. Capturing the upgrade: **Critical.** Blocking it stays **High.** The
     attack review should rate the two halves of AR-11 apart.
  2. A key added with no forge answer: the fix stays **High.** The attacks
     (AR-5, AR-6) stay **Medium** for now. Each document says why they
     differ.
- **Why:**
  1. Capture needs push access alone, before a Mac updates. Nobody has to be
     fooled, and the attacker ends up as the org owner on every Mac that
     upgrades. Blocking only stops Macs until each takes an anchor.
  2. In the build today, a change signed with a planted key is held for an
     owner's review, because every Mac asks the forge about the newest
     signer. So the attack alone gets nothing accepted. The rebuild removes
     that check (it is what breaks "one verdict on every Mac"), and then the
     check at the moment a key is added is the only one left. AR-5 becomes
     High if the test asked for in R39 shows the owner's reset is refused.
- **Rule used:** an attack is rated by what it does to the build as it
  stands. A fix is rated by how soon it must land.
- **TECHNICAL.**

### R43. Is the revised attack review right, and how severe is a pushed marker that holds every pull (AR-12)?

- **Reviewed:** the attack review's revision (commits 7c3208f3dc and
  e374f3892a). I ran its four attack test files with the findings shown: 26
  finding tests fail, each on its intended check, none on setup.
- **Pick: the revision is right. AR-12 is High.**
- **Why AR-12 is High, not Critical:** one pushed commit from any account
  with push access stops every Mac's pull, the owners' Macs included. No Mac
  puts it back, no rt command clears it, and the message tells people to
  update the app. But nothing wrong is read or signed: each Mac keeps what
  it last accepted, and one commit made by hand clears it.
- **Fix for AR-12:** a Mac reads the layout number, and the data branch,
  only from an org change it has accepted. A marker or pointer in a commit
  it has not accepted is judged like any other unauthorized change: held,
  put back by an owner's Mac, and the owner told. A daemon never switches
  branch because of an unsigned file. Proof: AR-12's two tests pass.
- **Other results I confirm:**
  1. AR-5 is High. The test shows a planted key blocks its owner's reset,
     and an org's only owner with one Mac then has no way back. This is the
     case R38 asks about, already failing in the build.
  2. AR-2 has a second outcome, also Critical: an admin's daemon puts the
     org unit back by deleting the stray folder, which on a default disk is
     the team's own, and then signs the team's settings away.
  3. AR-11 is rated in two halves, as R42 ruled.
  4. AR-13 is Low. AR-14 is Medium, and High if a member's Mac cannot read
     the forge's push record. An ordinary merge made by hand has that shape,
     so nobody needs to intend it.
- **Change to R42:** the reason given there for rating AR-5 Medium no longer
  holds. It still holds for AR-6.
- **TECHNICAL.**

## Batch 11: after Matt's decision on R38

### R44. Can a reclaim be the fallback when someone has lost both their only Mac and their recovery key?

- **Question:** Matt's decision on R38 sends that case to a reclaim. G51
  refuses a reclaim while any org owner or admin on record still has push
  access. The locked-out person is on record and still has push access, so
  as written the fallback is always refused. Admins on record block it too,
  and an admin cannot change an org owner's keys (G7).
- **Pick:** when the person reclaiming is on record as an org owner or admin
  (same forge account id), the check counts only the other people who could
  repair that person's keys under G7 without a reclaim. For an org owner
  that is another org owner. For an admin it is an org owner or another
  admin. For anyone else G51 stays as written. G50 does not change: a repo
  admin must still vouch.
- **Why:** G51 stops a repo admin taking an org from people who can still
  run it. Someone reclaiming an org they already lead takes it from nobody
  above them, and where a colleague can still repair their keys the reclaim
  stays refused. The check runs only on the reclaiming Mac, so no other
  Mac's verdict changes (G66).
- **What it costs:** a reclaim from a Mac with no saved trust keeps the data
  and drops every role and key but the new owner's (G52), so the owner names
  admins and team owners again. A sole owner who is not a repo admin needs
  one to vouch: for them "without another person" (G49) does not hold in
  this one case.
- **What it does not add:** other Macs accept a reclaim on its voucher and
  never check G51 (G51 says so). Someone who can produce a repo admin's
  voucher could already publish a reclaim with changed software. The
  recovery key does not guard against that. Ending the lost Mac's sign-in
  and key at the forge does (G37), and this ruling is also what lets the
  real owner reclaim the org back afterwards.
- **TECHNICAL.**

## Batch 12: blind design review, round 5 (the recovery key)

Round 5 reviewed revision 5 of the blind design (commit 424af84421): the key
area as rebuilt on R38 and R44 (4.6, 5.3, 8.5, 8.8 and the flows that
follow). Blind terms. Findings 39 to 43 went to the designer with what each
fix must guarantee and no design.

### R45. Is the key area approved at revision 5?

- **Pick: no. Two Critical findings remain.**
- **What holds:** findings 37 and 38 are closed. The reclaim's push access
  check matches R44. Against a key that the lost Mac registers, the person
  with the code wins whatever that key signed first.
- **39, Critical: a lost Mac's key that acts first defeats the code.** The
  key is valid until the history removes it, and what it signs is final.
  Before the owner acts it can remove or demote its own person, which takes
  the recovery key with the role. It can also add a key under a colleague
  who may change its person's keys, or name a helper as org owner, and have
  that key remove the recovery key or the owner. The owner then holds a code
  the history no longer knows, and a sole owner is left with a reclaim. This
  breaks rule 3 of R38 and G37 as changed. **Fix:** with the code, a person
  can end a Mac key of theirs and be back in the role they held, whatever
  that key, or anything resting on what it signed, did first. One verdict on
  every Mac (G66), and nobody goes back in the history (G19).
- **40, Critical: the recovery key stands on the same voucher as the Mac
  key that set it.** When the person who vouched is demoted, removed or
  loses the key they vouched with, the recovery key goes with every Mac key.
  Where nobody outside that chain holds a settled key, nobody can restore
  it: a sole org owner whose predecessor left, and every org owner once the
  founder of a created org is removed. Those people then hold only keys that
  wait on the forge, and nothing they sign can settle anything. The org runs
  on each Mac's own forge answers for good, a Mac that later regains trust
  from the root puts units back to an older state, and the reclaim is
  refused while a second org owner in the same state still has push access.
  **Fix:** an ordinary handover leaves at least one org owner with a settled
  key and a working recovery key, needing nobody but themselves or, at most,
  a repo admin's voucher. G34 and R21 must still hold. If the answer is that
  the org takes a new root at that point, the design says so as a flow and
  makes it possible.
- **41, High: the recovery key can rest on a Mac key of its own person.**
  This happens when it is set from a second Mac, or inside a first sign-up
  that nobody has confirmed yet. Removing that Mac key then disables the
  recovery key without naming it. A thief holding one of the person's Macs
  can do it, and so does the owner's own lost Mac report. **Fix:** the
  recovery key never rests on a Mac key of its own person, and no change
  signed with one can disable it. The design says what happens to a
  disabled recovery key when nobody else may restore it.
- **42, Medium: a lost Mac with no other Mac.** Nothing shows the lost
  Mac's forge sign-in gone and nothing pauses the account, so a key that
  sign-in registers afterwards is confirmed unattended by the person's own
  new Mac. **Fix:** after this report no Mac confirms a new key on that
  account without asking the person, until the person says otherwise.
- **43, Minor:** the rule for when a Mac counts the forge's yes does not say
  which account the key must be listed on. **Fix:** the new key's own
  account, and only keys that person added for themselves.
- **Addition to the recovery key guarantee (threat model):** now change 4
  under R38. My first wording was "nothing signed with a Mac key, and
  nothing that rests on what it signed, can put its person's recovery key
  out of use or keep that person from the role they held". I reworded it on
  2026-12-04: read literally, it forbade a person's own step-down signed
  with a Mac key, and it did not say when a change becomes final.
- **My part in finding 40:** R21 says a key someone vouched for stops
  working when that person goes, and the designer applied it to the recovery
  key. R21 is right. What is missing is a way for an org to get a new root
  when the people behind its keys leave.
- **TECHNICAL.**

### R46. Are the designer's four readings of R38 right?

- **1. Someone else who may change a person's keys removes a recovery key
  and never sets one. Accepted.** A second person then never holds a code.
  The cost is a record with a Mac key and no recovery key for a while,
  which is a fair limit.
- **2. The recovery key takes over the standing of the Mac key that set it.
  Not accepted as written.** The aim is right: no lost Mac report should
  reach it. The result is findings 40 and 41.
- **3. A rejection that has to restate shared data is signed with a Mac
  key, because the recovery key signs only key changes. Accepted.**
- **4. A conversion and a reclaim record only the signer's own recovery
  key. Accepted.** A reclaim from a Mac with saved trust may carry over
  recovery keys already on record that the forge still lists.
- **Also:** the two kinds of freeze (pause and block) stay as R31 ruled.
- **TECHNICAL.**

## Batch 13: blind design review, round 6 (the last)

Round 6 reviewed revision 6 of the blind design (commit ecc744ae9d): the
key area as revised on findings 39 to 43 (4.3, 4.4, 4.6, 5.3, 7.3, 8.4, 8.5
and 8.8), its table of when a change is final against a recovery key, and
the seven choices in its section 11 item 1. Blind terms. Matt allowed this
one revision and one review. Nothing here is designed further: the designer
records what is open.

### R47. Is the key area approved at revision 6?

- **Pick: no. One Critical finding remains.** Beside it: one High, three
  Medium and one Minor. Everything from round 5 is closed.
- **What holds:**
  - 39: the recovery key can disown a Mac key from a position in the
    history. What the key signed from there on is withdrawn on every Mac,
    with every entry by someone whose role or key came from it, and the
    disown is judged without them. So a key planted under a colleague and a
    helper named an org owner are gone before the owner's role and code are
    read. A Mac key can no longer remove or demote its own person at all.
  - 40: an org owner can take a new root (a "re-root") under a repo admin's
    voucher. Their own Mac keys and recovery key then rest on nobody in the
    org. No entry may leave its own signing key without standing, so the
    state where every owner's keys have lapsed cannot be reached by
    entries. A handover is the successor's re-root carrying the leaver's
    removal. G34 and R21 hold.
  - 41: the recovery key never rests on a Mac key of its own person.
  - 42: the lost Mac report with no other Mac pauses the account, and no
    Mac lifts the pause unattended.
  - 43: a sign-up is confirmed only by a key listed on its own account.
- **44, Critical: a choice between histories signed with the lost key still
  beats the code.** The design lets an org owner's Mac key sign the choice
  between two competing histories (R22), and says a disown never withdraws
  one. The history is files in the repository, so any account with push
  access can put a fork in place, and the lost Mac has its owner's sign-in.
  Whoever holds the lost key builds a history from an earlier state, signs
  the choice, and every Mac that still trusts the key moves to it. Then:
  1. If the fork is from before the person's current code was set or last
     replaced, the history every Mac now follows does not know that code,
     and no disown can be signed. This is any second org owner, and a sole
     owner who replaced their code, which the design offers after every
     use. A sole owner is left with a reclaim.
  2. If the fork is from before a removal, the removed person is back with
     keys that owe the lost key nothing. What they sign stands against the
     disown, the owner's removal included.
  3. In every case, what everyone else signed since the fork is discarded
     and the code does not bring it back.

  It is narrower than 39 was: only an org owner's key can do it, and every
  Mac that moves tells its user. Where it applies, the result is the one
  R38 exists to prevent. **Fix:** a Mac key alone cannot make a choice
  between histories that its person's recovery key cannot undo. Whatever
  the choice discarded, the person with the code is back in the role they
  held, with their code still on record, on every Mac that followed it.
- **45, High: an org can start with no org owner key on record.** The
  designer found this (its section 11 item 7) and left it alone because the
  round was limited. A root or a reclaim that records no Mac key for any
  org owner leaves every org owner on a sign-up nobody may confirm. What
  org owners sign then goes by each Mac's own forge answers for good, and
  no re-root is possible. It is the end state of finding 40, reached at a
  conversion run by an admin, or at a reclaim that names only people who
  have not run the product yet. A reclaim cures it. **Fix:** no root,
  reclaim or re-root is accepted unless it leaves at least one org owner
  with a Mac key in good standing.
- **46, Medium: a re-root can be kept from landing.** It is valid only when
  no sign-up is waiting, and its voucher binds it to one position. Any
  account with push access can publish a sign-up, so one pusher can send
  every re-root back to be settled, built and vouched for again, and a busy
  org does the same without meaning to. While that lasts a handover never
  becomes final, and an org owner cannot remove the person who vouched for
  them. **Fix:** an account with push access alone cannot keep a re-root
  from landing.
- **47, Medium: a re-root makes final, unseen, what another person's Mac
  key signed.** Everything at or before a re-root is final against every
  recovery key. If one owner's Mac was stolen yesterday and another owner
  re-roots today, the helper the stolen key named can no longer be
  withdrawn by the first owner's code. The same holds for a re-root built
  by such a helper and vouched for by a repo admin who was talked into it.
  The people who sign and vouch are shown who holds each role, not what a
  recovery key could still withdraw. **Fix:** before a re-root is signed,
  and before it is vouched for, each of the two people is shown every
  role, key and change in it that someone's recovery key could still
  withdraw.
- **48, Medium: a format change signed with the lost key stops every Mac
  before the disown.** An admin's key can raise the format to a number no
  release knows. Every Mac stops there and reads nothing after it, the
  disown included. Nothing wrong is read or signed, and a commit made by
  hand that drops the entry clears it, but no flow describes that. **Fix:**
  an entry that only a lost key signed cannot keep every Mac from reading
  the disown of that key.
- **49, Minor: two loose ends.** The person marks, once, the first entry
  they did not sign, and the mark cannot be moved earlier afterwards.
  **Fix:** the list is in the history's order, dated by when a Mac or the
  forge saw each entry and never by what the entry claims, and it says the
  choice cannot be corrected. Also, a recovery key whose forge listing is
  gone can be neither confirmed again nor named in a re-root, so once it
  lapses it stays lapsed. **Fix:** a Mac of its person puts the listing
  back, or tells the person to make a new code.
- **My part in finding 44:** R22 allowed the choice between histories
  because it gave an org owner's key nothing it could not do with ordinary
  changes. Since R38 that is no longer true. An ordinary change by a Mac
  key can be withdrawn with the code and cannot touch its person's recovery
  key. A choice between histories can do both.
- **R22 amended:** once R38 is built, a choice between histories needs a
  fifth condition. Signed with a Mac key alone, it must be something that
  person's recovery key can undo, on every Mac that followed it. A design
  may instead ask for the recovery key before such a choice is made.
- **TECHNICAL.**

### R48. Are the designer's seven choices, and its rule for when a change is final, right?

- **Pick: all seven accepted.**
  1. No entry signed with a Mac key works against its own author, so nobody
     steps down with their own key. This is stricter than the threat model
     asks. It closes the simplest route of finding 39, and a step-down that
     a thief could have signed no longer exists. The cost: someone else
     makes the change, and the last org owner hands over with a re-root.
  2. Where someone independent built on a person or team that the disowned
     key had added, that person or team stays, with no role, key or team.
     What stays gives nobody any power.
  3. A key is disowned once, and the disown confirms what the key signed
     before the stated position. Accepted with finding 49.
  4. The disown counts as a change to its own person's keys, though its
     effect reaches other records. Change 4 under R38 asks for exactly
     that.
  5. Where a signed statement is the voucher, a re-root signed by a repo
     admin is its own voucher, as a reclaim is. A repo admin's lost Mac
     with a living sign-in can then re-root as it could already reclaim,
     and the cure is the same: end the sign-in.
  6. A re-root is valid only when no sign-up is waiting. It makes the state
     the same on every Mac. Finding 46 is its cost. **Replaced by R52
     (2026-12-04):** a re-root rejects the sign-ups that are waiting, under
     the fixes S2 and S3 of R51.
  7. With no other Mac, the pause is lifted on the person's own statement,
     because a new Mac cannot see the old sign-in refused.
- **When a change is final against a recovery key: accepted.** It is final
  once it is at or before the newest root, reclaim or re-root; or someone
  whose role and key owe that Mac key nothing made it, or made it again; or
  the code disowned the key from a later position.
- **Change to the threat model:** change 4 under R38 gains one sentence. A
  repo admin's voucher over a later state of the org counts as a
  confirmation, as a reclaim does. Without it a sole owner could never hand
  over for good, because only their own Mac key signs the handover.
- **TECHNICAL.**


## Batch 14: review of the v2 design spec, round 1

Round 1 reviewed the v2 design spec (commit 1b829dcdca, branch
signed-data-v2-spec) against the code on main, the threat model with G67,
the blind design, the design comparison, the attack review and this log.
Blind terms no longer apply. Two decisions of Matt's came with the request
(relayed by the shepherd, 2026-12-04) and are logged first.

### R49. May a role holder sign before their recovery key is saved?

- **Decided by Matt (2026-12-04): no.**
- **The rule:** a Mac whose user holds a role, and whose key record holds no
  recovery key, signs nothing under that role until one is saved. It may
  sign only what gets it there: its own sign-up, and the entry that sets
  the code. Reading and syncing go on.
- **Why:** an empty slot can be filled by whoever holds a settled Mac key of
  that person, a thief included, and the person then has no code to answer
  with. The block shortens the time a record has an empty slot.
- **What it is not (my note):** a rule other Macs check. No Mac refuses an
  entry on this ground, because no Mac can tell whether another person
  saved their code.
- **Checked against the spec:** its section 5.7 matches, and covers the
  Mac's unattended repair too.
- **PRODUCT.**

### R50. Which GitLab hosts get the OAuth sign-in and signed org data?

- **Decided by Matt (2026-12-04): gitlab.com only.** Self-managed GitLab is
  out of scope.
- **What follows:** an org on any host but github.com and gitlab.com stays
  unsigned. It is created unsigned, a conversion there is refused with the
  reason, and its sign-in stays the pasted token.
- **Checked against the spec:** its sections 6.1 and 11.2 match.
- **PRODUCT.**

### R51. Is the v2 design spec approved? (round 1)

- **Pick: not yet. One High, seven Medium, five Minor. No Critical.**
- **What holds:**
  - The shape: one signed log, account ids, readers on the accepted store
    only, a Mac that signs only its own intents. AR-1 and AR-2 close by
    construction.
  - Finding 44: a choice between histories needs the author's recovery
    key, and an author whose standing nobody's code can withdraw. I tried
    the lost key alone, a helper it named, a key it planted under a
    colleague after having that colleague's code removed, and a code set
    on the fork. None moves a Mac that had accepted the genuine history.
  - Finding 45: a root, reclaim or re-root must leave an org owner with a
    Mac key in good standing.
  - Finding 48: a format change that fails its proof raises no format, so
    no Mac stops at it.
  - Finding 49, both halves.
  - All 24 fixes and all 26 finding tests are mapped, and the test names
    match the test files. The gate before any org converts is right.
- **S1, High: ending the product's sign-in does not end the lost Mac's
  other credentials (6.2, 6.4).** The spec says revoking the application
  "is the one step that ends every sign-in a lost Mac could hold", and that
  the lost Mac then "cannot push at all, and cannot register another key".
  Neither is true. A lost Mac usually holds the person's SSH keys, often a
  `gh` or `glab` sign-in, sometimes a pasted token. The build itself falls
  back to the `gh` sign-in (`lib/team/stored-forge-token.ts`). Any of them
  can push. On gitlab.com a token with the `api` scope, which `glab` and
  today's pasted token both have, can list a signing key. So after the
  person has done all the flow asks, the lost Mac can register a key on
  their account, the pause is lifted on their word, and a colleague's Mac
  then confirms that key with nobody asked. G37 fails. **Fix:**
  1. Step 1 of every lost Mac flow names three places, with links:
     authorized applications (the product, and any other tool signed in on
     that Mac), personal access tokens, and SSH keys. rt lists what the
     forge lets it read.
  2. The pause is lifted only when the person confirms all three.
  3. A role holder's Mac in a signed org uses only the application's token
     for rt's own forge calls, never the `gh` sign-in. A pasted token that
     the Mac held before is removed from its store, and the person is told
     to revoke it on the forge.
  4. The reason given for the forge-first order is rewritten: it is safe
     because nothing gets worse than publishing first, not because the
     lost Mac cannot push.
  5. A forge fact is added and proven: which token scopes can list a
     signing key, on each forge.
- **S2, Medium: finding 46 is not closed (5.4, point 2).** An entry by a
  settled key between `over` and the re-root makes it invalid. But honest
  Macs answer a pushed fake sign-up with entries of their own, with nobody
  asked: a rejection, and a restatement of the unit it held (BD 7.3). Those
  are signed with settled keys, the author's own Mac included. So one
  account with push access still sends every re-root back. The rule also
  misses a key that a fake sign-up's key added under someone else, which is
  neither in its set nor settled. **Fix:** judge by the state, not by the
  key. A re-root or reclaim is valid at a later position when no entry
  between `over` and it changes the state it carries, in the fold with
  every sign-up still waiting there left out. An entry in between is then a
  sign-up, or fails in that fold, or applies there without changing the
  authority state or any unit state. Proof: the pusher test runs with two
  other role holders' Macs repairing unattended.
- **S3, Medium: a re-root or reclaim rejects, unseen, sign-ups that arrive
  after it was built (5.4, point 1).** A re-root that waits for a repo
  admin can wait hours. A colleague's new Mac that signs up meanwhile, and
  whose key the forge lists, has its changes applied on other Macs. The
  re-root then withdraws them on every Mac, and neither of the two people
  saw that. BD 10.2 item 4 allows a rejection without a person only where
  the rejecting Mac never applied what it rejects. **Fix:**
  1. Before signing, the author is shown every sign-up the re-root will
     reject and what rests on each.
  2. Before the author's Mac signs the same body again at a later position,
     it asks the forge about each sign-up waiting there by an account that
     holds a role. Where the forge lists a key of one on that account, or
     cannot be asked, the Mac does not sign again unasked: it confirms or
     shows the sign-up and builds again. The fold's own rule stays a
     function of the log. A role holder who signs up again and again to
     hold a re-root back is blocked by someone who may edit their record.
- **S4, Medium: the code that proves the choice is checked in the second
  fold only (5.2).** That fold leaves out what other people's Mac keys
  signed. So a recovery key that someone else removed, because it had been
  seen, is still the author's key there. With the lost Mac key, the old
  code then makes a valid proof. Rule 3 says the opposite ("the one its own
  state records"), so the text disagrees with itself. **Fix:** the author's
  role, the signing Mac key and the recovery key must each hold in the
  ordinary fold and in the stand-alone fold. State the cost: a person whose
  code someone else removed, and who set a new one, cannot choose between
  histories or change the format until a re-root.
- **S5, Medium: a choice or a format change that rests on a waiting
  sign-up (5.2).** The spec does not say what happens. Under BD's rules it
  would stay in the log, be applied by the Macs that saw the forge list the
  key and wait on the others, and a later rejection would have to take back
  an entry no Mac can take back. **Fix:** a `resolve` or `migrate` whose
  author's role or keys rest on a waiting sign-up, in either fold, fails as
  an entry and is stray, as a settlement does (BD 5.3, rule 2). The
  stand-alone fold takes every waiting sign-up as left out. It costs
  nothing: the person has the code at hand and adds the key under it.
- **S6, Medium: the list of what a re-root makes final leaves out the
  people who need it most (5.5).** It is built for each person "who has a
  recovery key on record". A helper named by a stolen key can have that
  person's code removed, or the person. The code still works, because a
  disown is judged without those entries, yet nothing is listed under that
  person's name. That is the case finding 47 is about. **Fix:** build the
  list for every person whose Mac keys signed anything since the newest
  root, reclaim or re-root, whatever the state now records for them, named
  from the log. Show it at every reclaim, with or without saved trust, for
  the unit states the reclaim keeps.
- **S7, Medium: a person's own new Mac can start on a history that does not
  know their code (5.2, 6.4).** The spec says a history cut short before a
  code was replaced "takes the old code and the lost Mac key together".
  For Macs that had accepted the genuine history, yes. A new Mac that
  starts from the root has nothing to compare with. Whoever holds the lost
  Mac key and can push cuts the history short before the code was last
  replaced, which the product offers after every use. The owner's new Mac
  follows it, and the code in their hand is not on record. With nobody
  else who holds a role and saved trust, the owner is left with a reclaim.
  This is O2, which was accepted, but G37 says such an owner is never
  locked out while they have the code, and no flow says what they see.
  **Fix:** state it under limits with what it takes. In the flow with no
  other Mac, when the code entered is not the one on record, the Mac says
  the history may have been cut short, and names the ways on: an anchor
  from a role holder who has saved trust, the earlier code, or a reclaim.
- **S8, Medium: where a unit's files sit in the folder people edit (3.2,
  4.2).** BD gives each unit its own folder in the accepted store and in
  the workspace, so only clashes inside one unit matter. The spec keeps
  that for the accepted store and says the workspace "takes the path the
  clone's working tree has today", where team folders sit inside the org's
  folder. There, an org file at `teams/Widgets/x`, signed by an admin,
  lands in team `widgets`' folder on a Mac whose disk folds case, and
  another admin's Mac then signs it as its own user's change to the team.
  That is AR-2 again, from an admin. **Fix:** say that each unit has its
  own folder in the workspace too. Or, where today's layout is kept, the
  fold refuses an org file under `teams/<x>/` when x equals a listed
  team's name after case folding, and refuses a new team whose name
  clashes with such a path. Add it to the three rules of 4.2, with a test.
- **S9, Minor: the voucher's verdicts are in no plan before plan 7.** Plan
  2 accepts roots, and plan 3 builds the re-root and proves finding 46
  "with one ceremony". The voucher forms, the three verdicts and the
  ceremony are in plan 7. **Fix:** move the fold's side of the voucher
  (BD 4.7 and the verdicts of 6.2) into plan 2, with the body form in plan
  3. Or say plans 2 to 6 take the voucher's answer as an injected check,
  and name plan 7 beside plan 3 on that row.
- **S10, Minor: the lists of code kept and removed are incomplete (3.4).**
  Plan 9 accepts on "no file of the removed list is left". The lists do
  not account for `check-org.ts`, `org-state.ts`, `org-writes.ts`,
  `live-checks.ts`, `marker-lock.ts`, `canonical.ts`, `types.ts`, `git.ts`
  and `git-run.ts` under `lib/team/signing/`, for `lib/daemon/team-signing.ts`,
  or for the commands `team-adopt.ts`, `team-anchor.ts`, `team-keys.ts`,
  `team-recover.ts` and `team-review.ts`. `recover.ts` and `adopt.ts` are
  under `lib/team/`, not beside the rest. **Fix:** account for every file.
  Plan 9 also accepts on: nothing imports a removed file, and on a signed
  org no code reads roles, keys or the format from a file in the tree.
- **S11, Minor: the attack tests.**
  1. AR-13 is not closed. It is limit L13, kept. Say so in section 8 and
     list it in 11.1.
  2. The port of AR-6 also asserts that a change signed with the planted
     key, left as the newest, is held on every Mac until someone else with
     authority keeps it. That is what kept AR-6 at Medium (R42).
  3. The ports of AR-1 and AR-2 run on a disk that folds case. Plan 9's
     "all 26 pass" says so, so a skipped test does not count.
  4. Fix 2's proof lost the comparison's "a clone whose tracking record
     expired never signs a colleague's content". In v2 that is: with the
     workspace's base record missing or damaged, nothing is captured until
     it is rebuilt from accepted state.
  5. The proof for finding 44 adds two cases: a key the lost key planted
     under a colleague after having that colleague's code removed and set
     anew, and a proof copied to another position.
- **S12, Minor: what a Mac on the losing side says (5.2, rule 3).** Where
  the proof fails by the Mac's own records, "needs a new anchor" is the
  wrong first word: in the attack it is the genuine side that reads it.
  **Fix:** the Mac holds, and says it carries on by itself once the history
  it accepted is back with a choice it can check, and otherwise needs a new
  anchor. Status names who can choose between histories. An org owner who
  cannot is offered a re-root ahead of time, because a re-root is not
  possible once histories compete.
- **S13, Minor: the proof must be readable by every release (5.2, rule
  2).** **Fix:** say that the `own` field, its namespace and the bytes it
  signs are frozen with the envelope for these two kinds.
- **TECHNICAL.**

### R52. Are the spec's nine own calls right, and which are Matt's?

- **Pick: eight are technical and accepted, three of them with the fixes in
  R51. One is Matt's. I add one question for Matt.**
  1. **The proof by the recovery key: accepted.** It gives the code no
     power it lacked: whoever holds the code can already add a Mac key and
     sign anything as that person. It asks for both where one sufficed.
     With S4, S5 and S13.
  2. **The stand-alone test: accepted.** Without it a helper named by the
     lost key makes the choice with a code of their own. Its cost is real:
     an org owner named since the newest root cannot choose between
     histories, or change the format, until they re-root. With S12.
  3. **A re-root and a reclaim reject waiting sign-ups: accepted in
     principle, not as written.** S2 and S3. This replaces choice 6 of R48.
  4. **The voucher binds the entry's body, not its position: accepted.**
     The body names what the two people saw, and the entry stops being
     valid once the state under it changes (S2).
  5. **Three attack tests assert something else: accepted.** For AR-5's
     first test and AR-6's, R17 states the limit and R21 what must hold in
     its place. For AR-13, the threat model binds only a Mac that can read
     the answer (G36, L13), and holding on "may not read" would hold every
     member's Mac for good. With S11.
  6. **A Mac that holds a signing key signs in through the application:
     accepted, and required.** It is not enough by itself (S1).
  7. **The forge first, for a lost Mac: the order is safe. The reason
     given is wrong** (S1).
  8. **An author's own edit reaches their own tools about ten seconds
     later: Matt's.** See below.
  9. **AR-1 and AR-2 close with the rebuild: the plan order is right.** One
     correction: for anyone running the build they stay open until plan 9
     switches over, not until plans 4 and 5.
- **R48 amended:** choice 6 is replaced by call 3 above.
- **Changes to the threat model:**
  1. G67: the recovery key "signs nothing except changes to its own
     person's keys" gains: and its confirmation that one entry, signed
     with a Mac key of theirs at one position, is theirs. It is asked for a
     choice between competing histories and for a format change, and
     carries no operation and no content.
  2. G43: "only an org owner can settle it" gains: one whose role and keys
     no recovery key could withdraw, confirmed with their own recovery
     key. The same is added where the format is raised (G54, G55).
  3. O2: "can reach an older state, roles included" gains: and keys. Where
     the person replaced their recovery key since, the older state does not
     know the code they hold (S7).
  4. G37: "that Mac's forge sign-in" means every credential on that Mac
     that can push to the repository or list a key on the account (S1).
- **PRODUCT, for Matt:**
  1. **Call 8.** Today a file edited by hand in the org folder is read at
     once. In v2 the person's own tools act on it about ten seconds after
     they stop typing. Settings saved through the product are still
     instant. The other choice is a second way to read a unit, which is
     how AR-1 happened. My recommendation: accept the ten seconds.
  2. **New: what a release creates before the switch.** `rt team create`
     signs new orgs with the build today, and Matt holds no release for
     AR-1 and AR-2. An org signed that way is no safer against push access
     than an unsigned one, can be stopped by one pushed commit (AR-4,
     AR-12), and must be converted later. My recommendation: until plan 9,
     a release creates unsigned orgs, and signing with the build stays on
     dev builds only.
- **TECHNICAL, except the two items marked for Matt.**

## Batch 15: review of the v2 design spec, round 2

Round 2 reviewed the revised spec (commit 184d8c64d5, branch
signed-data-v2-spec) and the threat model edits under it (06c4a3c52e).

### R53. Is the v2 design spec approved? (round 2)

- **Pick: not yet. One Medium and two Minor are left.** All thirteen
  findings of R51 are closed, and R52's four threat model changes are in as
  worded. Round 3 is a check of these three items only.
- **What I checked:**
  - S1 to S13, each against the new text.
  - S10 against the code: all 35 files under `lib/team/signing/` are in one
    of the three tables, and every other file the section names exists.
  - S2 again as an attacker. Sign-ups, entries signed by a waiting
    sign-up's key or by a key added under one, and unattended repairs by
    honest Macs no longer send a re-root back. An entry that confirms a
    sign-up, pauses an account, or changes a role, a key or a file still
    does, and each of those takes a role holder.
  - S4 and S5 together. The code must be the person's in both folds, and
    nothing waiting counts in either. A person's second Mac that only the
    forge vouched for cannot sign a choice until their own key or code
    confirms it. They have the code in hand at that moment.
  - S8: the designer took the first option, one folder per unit in the
    folder people edit. It is the safer of the two, because nothing has to
    be refused by rule. Its cost is visible: team folders move out of the
    org's folder by one level.
- **T1, Medium: a block is still lifted with nobody asked (6.4, with BD
  8.5).** The spec keeps the pause until the person has confirmed all three
  places. A freeze set by someone else is a block, not a pause, and for
  that flow the spec still points to BD 8.5. There the person's other Mac
  lifts the block by itself as soon as its own old token is refused, and an
  admin lifts it "once the person says the sign-in is ended". A refused
  token shows that the product's sign-in is gone. It says nothing about SSH
  keys or other tokens. So when an admin acted first, and the person has
  revoked the application but not yet the rest, the block is lifted, the
  lost Mac lists a key with a token it still holds, and a colleague's Mac
  confirms it with nobody asked. This is S1 through the one flow the
  revision did not reach. **Fix:** 6.4 says that it replaces BD 8.5's lift
  in every flow. No Mac lifts a pause or a block because a token was
  refused. Either is lifted only when the person has confirmed the three
  places, on their own Mac or through the person who acts for them. Plan
  8's acceptance says "pause or block" and proves it in the admin's flow.
- **T2, Minor: what a Mac does while the voucher names a body that is not
  in the log (5.4, point 3).** The setting holds `ms2.<body>` from the
  moment the repo admin vouches until the entry lands. BD 6.2 says of
  `ms1`: where the tip's log lacks the vouched entry, the tip is not the
  genuine log, and the Mac holds and uses nothing there. Taken over as
  written, every Mac that reads the setting holds for that time, and for
  good if the re-root is given up. **Fix:**
  1. A Mac with saved trust reads the setting only to judge a reclaim or
     re-root that it meets. A body that is not in the log changes nothing
     for it.
  2. A Mac that starts from the root, or upgrades, waits. It says that a
     re-root or reclaim is under way, and uses up nothing (G56).
  3. When a re-root or reclaim is given up, or its body changes, the
     earlier value is put back by a repo admin's Mac, which kept it in its
     journal. Status on both people's Macs names a voucher whose entry has
     not landed, and offers to finish or withdraw.
- **T3, Minor: three things to state.**
  1. Under limits: where the two histories record different recovery keys
     for the person who chooses, because they replaced their code on one
     side of the fork, Macs on the other side cannot check the choice. They
     hold and need a new anchor (5.2, rule 4). That is the right outcome:
     those Macs cannot tell it from the attack the rule is for.
  2. Under "what is left" in 5.4: a settled key that keeps changing a
     file sends a reclaim or re-root back each time. That takes a lost Mac
     key and push access. A repo admin is part of every reclaim and
     re-root, and ends that push access at the forge first.
  3. In 3.4: nine more files import the signing folder than the callers it
     names. They are `commands/team.ts`, `lib/setup/generated-marketplace.ts`,
     `lib/setup/intent.ts`, `lib/setup/validators/org-trust.ts`, and under
     `lib/team/`: `invite-crypto.ts`, `join.ts`, `members.ts`,
     `org-folder-move.ts` and `rename.ts`. Plan 9's import test covers
     them. Name them, or say "and every other importer".
- **Change to the threat model:** G37's "keeps saying so until the forge
  shows it gone" gains: or, for a credential the software cannot see, until
  the person confirms it is ended. With R52's wider meaning of the sign-in,
  the forge cannot show most of it to the product.
- **For Matt to know, not to decide:** the folder move in S8, and that only
  an org owner who stands alone can choose between histories (R52).
- **TECHNICAL.**

## Batch 16: review of the v2 design spec, round 3 (the last)

Round 3 checked the three items of R53 against the revised spec and threat
model (commit 7731887eda, branch signed-data-v2-spec), and nothing else.

### R54. Is the v2 design spec approved? (round 3)

- **Pick: yes. Approved at 7731887eda, as the design the plans are written
  from.** No finding is open.
- **The three items:**
  - T1: 6.4 now replaces BD 8.5's lift in every flow. No Mac lifts a pause
    or a block because a token was refused. Either is lifted only when the
    person has confirmed the three places, on their own Mac or through the
    person who acts for them. Plan 8 proves it in the admin's flow.
  - T2: while the setting names a body that is not in the log, a Mac with
    saved trust carries on, a Mac that starts from the root or upgrades
    waits and uses up nothing, and a re-root that is given up puts the
    earlier value back. Plan 7 tests the three.
  - T3: the two limits are in 11.1, and 3.4 names the nine other
    importers.
  - The threat model's G37 carries R53's wording.
- **What the approval covers:** the design. It approves no code and no
  conversion. The spec's own gate stands: no org converts, and no new org
  is signed on v2, until fixes 1 to 5 are proven, every row of its section
  5.9 is proven, and the forge facts of its section 9 are proven on real
  test accounts. I review those results before the switch.
- **What it rests on that is not proven yet:** every forge fact. Where one
  fails, the spec names the fallback, and two of them would end the design
  as written: account ids that are not permanent (fix 5), and a product
  sign-in that outlives its revocation (G37).
- **Open with Matt:** the two questions of R52. The spec assumes yes on the
  ten seconds. If Matt rules no, its section 3.2 changes and comes back to
  me. It covers both answers on what a release creates before the switch.
- **Limits accepted in this review**, all stated in the spec's section
  11.1:
  1. Only an org owner who stands alone, with their recovery code, can
     choose between histories or change the format.
  2. A new Mac that starts from the root can start on a history cut short
     before its owner's code was last replaced.
  3. Credentials on a lost Mac that the product never made are ended only
     by the person, on their word.
  4. Real work by a role holder sends a waiting re-root or reclaim back to
     be built and vouched again.
  5. AR-13 stays open as limit L13, and R21's remaining limit stands.
- **TECHNICAL.**

## Batch 17: two changes to the approved v2 design spec

After R54 the pull request's own review raised two points on the form A
setting, the forge value that only a repo admin can write. The designer
changed approved text in its section 4.1 (commit 1ffe7f5730, not pushed)
and asked for a ruling before pushing.

### R55. Do the two changes keep the approval?

- **Pick: the second, yes. The first, yes in principle, with one fix
  before it is pushed.** The approval of R54 stays at 7731887eda until I
  have seen that fix.
- **Change 1: a value alone no longer marks the org as seen signed.** BD
  8.7 set the mark as soon as the setting held a value. A conversion writes
  the setting before it publishes and clears it when the publish fails. A
  member's Mac that read the value in between was held for good, with no
  signed org to get an anchor for. Now the mark is set when the Mac finds
  the vouched entry in a log. Until then the Mac holds, and it reads the
  org as unsigned again once the setting is cleared.
  - **Why it is sound in principle:** push access cannot clear the
    setting, so it cannot release the hold. A Mac that found the vouched
    entry keeps the mark for good. It also matches BD 4.9, which says the
    mark is set "by a verified voucher".
- **U1, Medium: the hold is not remembered.** Under BD the mark was saved
  the moment a value was read, so it also covered every later sync where
  the forge could not be asked. Now nothing is saved until the entry is
  found. So: the org converts, someone with push access puts the branch
  back to its unsigned state with their own files, and a member's Mac reads
  the value, misses the entry and holds. At a later sync that Mac cannot
  reach the forge's API, or its sign-in has expired, while git still
  fetches. BD's rule for "could not check" stops it only when the tip holds
  a log. This tip holds none, so the Mac loads the unsigned files. That
  could not happen before the change. **Fix:**
  1. The Mac saves that it read a value, with the repository id it was read
     from. From then on it loads nothing new until it finds the vouched
     entry, or until the forge answers, for that same repository id, that
     the setting holds no value.
  2. A sync where the setting cannot be read, or cannot be checked, keeps
     the hold.
  3. Plan 7 tests it: having read a value, with the forge out of reach and
     the tip put back to the unsigned state, the Mac loads nothing.
  4. The proof on real accounts says that a write-role account can neither
     set the value nor clear it, since "no value" now releases a Mac.
- **Change 2: undoing a voucher never overwrites another one. Accepted.**
  A Mac that withdraws a voucher it wrote reads the setting first, and
  writes only while the setting still holds its own value. That is safer
  than the write-back BD 7.7 had.
- **U2, Minor: the read and the write are two steps.** A second repo admin
  who vouches between them is overwritten, and Macs that had not yet
  accepted that admin's entry would then take it as not vouched. It needs
  two repo admins acting within the same moment. **Fix:** a Mac that
  vouched checks, once its entry has landed, that the setting still covers
  it, and writes the value again if not. State what is left under limits.
- **TECHNICAL.**

### R56. Are R55's fixes in, and does the approval move to the new commit?

- **Pick: yes. The v2 design spec is approved at e7bb296935.** No finding
  is open. I checked the diff against 1ffe7f5730 and nothing else.
- **U1:** a Mac that reads a value and does not find its entry saves that
  it read one, with the repository id. It then loads nothing new until it
  finds the vouched entry, or until the forge answers for that same
  repository id that the setting holds no value. A sync where the setting
  cannot be read or checked keeps the hold. Plan 7 tests the scene of R55.
  The proof on real accounts now covers clearing the value as well as
  setting it.
- **U2:** a Mac that vouched checks, once its entry has landed, that the
  setting still covers it, and writes its value again if not. What is left
  is stated under limits: two repo admins acting within the same moment.
- **Unchanged:** everything R54 says about what the approval covers, what
  it rests on, and what is open with Matt.
- **TECHNICAL.**

## Batch 18: Matt's answers to the two questions of R52

Relayed by the shepherd on 2026-12-04, after the v2 design spec merged at
the commit R56 covers.

### R57. May an author's own hand edit reach their own tools about ten seconds later than today?

- **Decided by Matt (2026-12-04): yes.**
- **What follows:** the spec's section 3.2 stands as approved. Every tool
  reads the accepted store plus this Mac's own captured edits, and there is
  no second way to read a unit. Settings saved through the product are
  still instant.
- **My recommendation was the same** (R52).
- **PRODUCT.**

### R58. What does a release create before v2 switches on?

- **Decided by Matt (2026-12-04): unsigned orgs.** Until the switch in plan
  9, a release build's `rt team create` makes an unsigned org. Signing with
  the current build stays on dev builds only.
- **Why:** an org signed by the current build is no safer against push
  access than an unsigned one (AR-1, AR-2), can be stopped by one pushed
  commit (AR-4, AR-12), and would have to be converted later.
- **What follows:**
  1. The first branch of the spec's section 10 applies. Orgs that releases
     create convert later as unsigned ones.
  2. The check that decides is the build's flavor, read where the org is
     created. No setting, flag or file in a repository turns signing on for
     a release build.
  3. Nothing changes for an org that already exists, signed or not.
- **My recommendation was the same** (R52).
- **PRODUCT.**

## Batch 19: the review is over

### R59. What happens to the signed org data work?

- **Decided by Matt (2026-12-04): it is reverted.** The v2 design stays on
  main as a spec. The shepherd relayed it through the milestone gate, with
  the instruction to log it as the final entry.
- **What I was told:** the two sentences above, and no more. I do not know
  which commits the revert covers, or when v2 is built.
- **What it means for this log:**
  1. The rulings stay as the record. The approval of R56 stands for the
     design as a spec. It still approves no code and no conversion, and the
     conditions of R54 apply whenever it is built.
  2. As I read the decision, the build's signing code is taken out. Every
     org is then unsigned. What a Mac loads from an org's repository is
     whatever an account with push access put there, as before this work
     began. Nothing in the product claims more until v2 is built.
  3. The attack review's findings AR-1 to AR-14 describe the code that is
     taken out. They are not fixed. Their tests are the acceptance tests of
     a later build (the spec's section 8).
  4. R58 is met by the revert: no build signs a new org.
- **One thing for the revert to check:** orgs that dev builds already
  signed carry layout marker 6 and a signed chain. A build that does not
  know that marker stops syncing them. The revert needs a stated way back
  for those orgs, or a statement that none is worth keeping.
- **PRODUCT.**
