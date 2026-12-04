# Signed org data: blind design

Status: draft for review, 2026-12-04. Step 2 of the whole-system design review.
Revision 6 answers the security advisor's five reviews, with its rulings
R22 to R36 and R44, and Matt's ruling R38: every role holder keeps a
recovery key off the Mac, and it outranks their Mac keys. This revision
changes the key area only, on findings 39 to 43 of the fifth review:

- 39: the recovery key can disown a Mac key of its person, which withdraws
  what that key signed and what rested on it (4.6, 5.3);
- 40: an org owner can take a new root, the re-root, so that a handover
  leaves them standing on their own (4.3, 8.4);
- 41: the recovery key never stands on a Mac key of its own person (4.6);
- 42: a lost Mac report with no other Mac pauses the account (8.5);
- 43: a registration is confirmed only by a key on its own account (5.3).

The sections touched are 4.2 to 4.4, 4.6, 4.9, 5.2 to 5.4, 6.1 to 6.3, 7.3,
7.7, 7.9, 8.4, 8.5, 8.7, 8.8, 8.13, 9, 10.2 and 11. Everything outside the
key area was approved in the third review, subject to the forge facts in
6.4.

The security advisor reviewed revision 6 on 2026-12-04, in the last review
of this job. Verdict: not approved. Findings 39 to 43 are closed. Six new
findings are open: 44 (Critical), 45 (High), 46 to 48 (Medium) and 49
(Minor). They are recorded in section 11 with what must hold for each, and
none of them is designed here.

Input: the threat model and invariants (approved 2026-12-03), and public prior
art. This design was written blind. No code, document, rule file, history or
pull request of the existing build was read. Identifiers such as G19, T6, C12,
L3 and O2 point into the threat model. R38 and R44 changed G37, G49 and G51
there and added a guarantee for the recovery key. This revision designs to
that text as the security advisor gave it. The new guarantee has no number
yet and is called R38 here. After the fifth review the advisor added to it:
a Mac key cannot beat its own person's recovery key by acting first, and a
change stands against the recovery key only once that key has signed it, or
someone whose own standing rests on nothing the Mac key signed has made or
confirmed it.

How to read it: section 1 is the whole design on one page. Sections 3 to 7 are
the parts a builder plans from. Section 8 walks every required flow, with its
refusals. Section 9 maps every guarantee and anchor requirement to a design
element. Section 10 says which limits this design removes, narrows or keeps.
Section 11 lists what is still open.

Four platform facts came from the shepherd and are used here. Releases
from v2.22.0 on stop syncing on a layout marker they do not know, and
earlier releases do not (5.8). Whether a read-only GitLab member can read
the project member list has not been tested (6.4, K1). Pack files are edited
in place with any editor and picked up by background sync, while settings
and team code are saved through the product (7.1). Nothing enforces a
minimum release for an org, and no Mac can see which release another runs
(8.6).

## 1. The design on one page

1. **One signed log per line.** Each line (the live data, or one trial copy)
   carries an append-only log of signed entries, stored as files in the line's
   own tree. Every entry names the digest of the entry before it. The position
   in that chain is the only order the system knows (G15, G16, G17).
2. **One entry is one change.** An entry is signed by its author's Mac. It
   carries typed operations on roles, roster, teams and keys, and the new
   content digest of every unit it changes. It lands whole or not at all (G31).
3. **Authority is a fold over the log.** A Mac walks the log from the state it
   last trusted. Each entry is judged against the state before it, never
   against itself (G3). The result is the same on every Mac because it is a
   function of the log, plus settlements that are themselves in the log (G66).
4. **Macs act on a verified copy, never on the clone.** Content whose digest
   matches the signed state is copied into an accepted store on the Mac.
   Everything that consumes shared data reads that store and nothing else
   (G22). Saved trust pins the last verified log entry (G13, G19).
5. **Three things outside the repository vouch, and nothing inside does.**
   The forge's listing of a key on an account vouches for a new key (G9). A
   repo admin's voucher vouches for the root and for a reclaim (T6, G50). An
   invitation signed by an admin vouches for a starting state (T3).
6. **Verdicts come from the log.** A file that the log alone shows to be
   unauthorized never becomes part of it. The one thing that needs a forge
   answer is a key that registers itself: what rests on it is applied where
   the forge has said yes and waits elsewhere, until an entry that owes
   that key nothing settles it in the log. The first such settlement in log
   order decides for every Mac (G66). A Mac never turns "could not check" into yes or no (G40).
7. **Repair moves forward.** Unauthorized content is never followed. A Mac
   with authority restores content, settles registrations and restores lost
   log entries by ordinary commits on top of whatever is there. No flow in
   this design force-pushes (G38, G42).
8. **Four decisions belong to a person at a terminal**, through one shared
   ceremony (G44).
9. **Writes are intents, never a scan of fetched files.** A change enters as
   a named set of edits, from a product write path or from the user's own
   workspace folder, which only verified content ever reaches. It is
   journaled on the Mac, signed on top of accepted state, published, and
   re-signed automatically if a colleague's entry landed first (C4, G29,
   G57, G59).
10. **Every role holder keeps a recovery key off the Mac.** It can remove
    any of their Mac keys and add a new one, and no Mac key of theirs can
    remove, replace or reject it. It can also disown a Mac key from a point
    in the log: what that key signed from there on, and what rested on it,
    is withdrawn on every Mac. So a stolen Mac key cannot shut its person
    out, not even by acting first (R38, G37, G49). A change is final
    against a recovery key once someone who owes that Mac key nothing has
    made it, or once the org has taken a new root that a repo admin vouches
    for. That is how a handover between org owners ends.

What this shape buys beyond the stated guarantees: because every entry chains
over the whole line, a Mac cannot be shown one unit's old state beside other
units' new state (O3 is removed), a single digest fixes the whole org for an
anchor, and full verification from the root needs only the log, not the git
history.

## 2. Prior art reused

| Source | What is taken | Where it is used | What is not taken |
|---|---|---|---|
| [TUF specification](https://theupdateframework.github.io/specification/latest/) | Trusted metadata kept on the client; "Clients MUST NOT replace a metadata file with a version number less than the one currently trusted" ([file formats, root](https://theupdateframework.github.io/specification/latest/#file-formats-root)); delegation of a subset of paths ([targets](https://theupdateframework.github.io/specification/latest/#targets)); a snapshot that defeats mix-and-match and rollback ([goals](https://theupdateframework.github.io/specification/latest/#goals-to-protect-against-specific-attacks)); a new root signed under the old root ([update root](https://theupdateframework.github.io/specification/latest/#update-root)); root keys that "MUST be kept very secure and thus should be kept offline" ([root role](https://theupdateframework.github.io/specification/latest/#root)), and "To replace a compromised root key or any other top-level role key, the root role signs a new root.json file" ([key management](https://theupdateframework.github.io/specification/latest/#key-management-and-migration)) | Saved trust (4.9), units as delegated paths (4.5), the single log as snapshot (5.2), key rotation signed by the old key, the recovery key as each person's offline key that replaces their online ones (4.6), and the re-root, a new root signed under the old authority (4.3) | The timestamp role and expiry. R1 ruled expiry out (O1). Thresholds: one signature is enough (non-goal). |
| [gittuf design document](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md) | The reference state log as a hash chain; verification that is "relative" to the last verified state; skip annotations ("an annotation entry must be used to communicate to gittuf clients to skip the corresponding entries"); recovery by a forward revert plus a record; fetch, re-apply, retry on a lost push race | The log (4.2), the fold (5.2), `rejects` (5.3), put-back (7.3), publish and replay (7.2) | The log as a separate commit graph in its own ref. Here it lives in the data tree so one commit lands data and entry together (G31). gittuf's first root is "out-of-band mechanisms or ... trust-on-first-use"; here the root is vouched by a repo admin (T6). gittuf leaves the freeze attack and fork attacks out of scope; here saved trust and G19 cover the fork case, and O1 stays open. |
| [DSSE](https://github.com/secure-systems-lab/dsse/blob/master/protocol.md) | Sign the exact bytes; bind the payload type into the signature; "implementations MUST NOT re-parse the envelope after verification" | Entry envelope (4.2) | The DSSE wire format itself. The sshsig namespace does the type binding. |
| [RFC 8785, JSON Canonicalization Scheme](https://www.rfc-editor.org/rfc/rfc8785) | One byte form for a JSON value | Entry payload (4.2) | It is a filter on what counts as an entry. The signature still covers the stored bytes. |
| [git partial clone](https://git-scm.com/docs/partial-clone) | Fetching commits and trees without file contents | Transport clone (4.5) | Nothing omitted. |
| [OpenSSH sshsig](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig) | The signature format, and the namespace as "an unambiguous interpretation domain for the signature" | Every signature (4.2, 4.7, 4.8) | Nothing omitted. |
| [Certificate Transparency, RFC 9162](https://www.rfc-editor.org/rfc/rfc9162.html) | Append-only log; a client's earlier view must be a prefix of the later one; the lesson that a log "that shows different, inconsistent views of itself to different clients" needs outside comparison | Lost history rule (5.6) | Merkle proofs and gossip. C1 leaves no third party, so each Mac's saved trust is the only witness. Stated in O1 and O2. |
| [Sigstore](https://docs.sigstore.dev/about/overview/) | Identity is vouched by an identity provider at signing time, not by a long-lived key ceremony | Forge key listing as the identity root (4.6) | Short-lived certificates and the transparency log (C1). |
| [in-toto](https://github.com/in-toto/specification/blob/master/in-toto-spec.md) | A signed layout that names which keys may perform which step | The operation table (4.4) | Supply chain steps. |
| [OpenPGP, RFC 4880](https://www.rfc-editor.org/rfc/rfc4880#section-5.2.3.23) and [X.509, RFC 5280](https://www.rfc-editor.org/rfc/rfc5280#section-5.3.2) | A key can end in two ways: "If a key has been revoked because of a compromise, all signatures created by that key are suspect. However, if it was merely superseded or retired, old signatures are still valid." X.509 adds an invalidity date to a revocation: the date from which the private key is known or suspected to have been compromised | `key.remove` retires a key and keeps what it signed; `key.disown` withdraws what it signed from a stated position (4.6, 5.3) | Taking the stated date on trust. Here the position is checked against the log, and a change that someone else made or confirmed stays. |

## 3. Architecture

### 3.1 What a Mac trusts, and from where

Nothing inside the repository can make a history genuine (threat model,
section 3). So trust enters from exactly four places:

| Source | Vouches for | Checked how |
|---|---|---|
| Saved trust on the Mac | Every state this Mac already accepted | Local record (4.9) |
| The forge's key listing | "This key speaks for this account" when a key is added | Live check by account id (5.1) |
| A repo admin's voucher | "This log entry belongs to the org's genuine log" (root, reclaim, re-root) | Forge setting or signed statement (6.2) |
| An invitation anchor | "Start from this log entry" for one named account | Signature by an admin whose key the forge lists (4.8) |

### 3.2 A line in the repository

The live data is one ref. Each trial copy is its own ref. A line's tree holds:

```
_log/e/<pos>            one signed entry per position, from 0, no gaps
_log/v/<pos>.<account>  voucher statements (form B, section 6.2)
_log/f/<pos>/<n>        entries of a discarded history, kept by a resolve entry
teams/<name>/...        one folder per listed team: that team's unit
(everything else)       the org unit
```

Git history, commit authors, commit signatures and merge shapes carry no
meaning. Only the tree at the fetched tip is read, plus older commits as a
place to find content whose digest is already signed (5.5).

### 3.3 Components on a Mac

| Component | Job | Trust boundary |
|---|---|---|
| Transport clone | A private bare clone, partial (4.5), with a local pin on the last verified tip (4.9). Fetches and pushes the line refs. | Untrusted bytes. Nothing but the verifier reads it. No checkout, no hooks, no filters, no submodules. |
| Forge client | Live checks (5.1), key registration, voucher reads and writes. | Every answer is yes, no, or could not check. |
| Keystore | Makes and holds this Mac's signing key in the login keychain, device-only (G32). Makes a recovery key, shows it once and erases it (4.6). | The Mac's private key never leaves. A recovery key is never stored. |
| Verifier | The fold (section 5). Pure function of saved trust, fetched tree and live answers. | Hostile input (4.10). |
| Accepted store | Verified content per line and unit, swapped per unit atomically (G23). | The only thing consumers read (G22). |
| Saved trust | Log head, authority state, unit states, unsettled registrations, flags (4.9). | Never in the repository. |
| Workspace | A plain folder per line holding the units this Mac's user has authority over, for editing with any editor (7.1). | Written by the Mac only from accepted state and its own outbox. Fetch never writes it. |
| Outbox and journal | The user's intents and signed, unpublished entries; a write-ahead record of every multi-step operation (7.1, 7.7). | Private to the Mac; never shared with other tools (G58). |
| Publisher | Commits and pushes; replays on a lost race (7.2). | Signs only own intents (G29). |
| Guardian | On a Mac whose user has authority: put-back, settlement, restore (7.3 to 7.5). | Acts only inside its user's authority (G30). |
| Ceremony | The one terminal confirmation used by all human-only decisions (7.9). | Not reachable from agent interfaces. |
| Notifier and status | Notices (7.8) and the per-unit view (G28). | Local. |

## 4. Data model

### 4.1 Identities

- **Account:** `{forge kind, forge host, account id}`. The permanent id, never
  the username (G65). Usernames are looked up live for display only. Because
  roles hang on the id, a rename does not cost a person their role (L1 goes
  away, apart from a stale display name).
- **Key:** an Ed25519 SSH key made on the Mac, named by its SHA-256
  fingerprint. One per Mac and forge account (G32). Registered on the user's
  forge account as a signing key (6.4, facts F7 and K3). Each role holder
  also has one recovery key of the same kind, which no Mac stores (4.6).
- **Home:** `{forge kind, host, repository id}`, the forge's permanent id of
  the org repository.
- **Org id:** the SHA-256 of the root entry's genesis block
  `{random 256-bit nonce, home}`. It never changes: not on rename, not on
  reclaim. Every signature covers it. A Mac checks, when it is anchored and
  whenever its remote resolves to a different URL, that the forge reports the
  home's repository id for that remote. A copy or fork has another repository
  id, so a Mac refuses to read it as this org and a writer refuses to sign
  into it (G14).
- **Line:** `live`, or `trial:<random id>`.
- **Unit:** `org`, or `team:<uid>`. A team's uid is 128 random bits chosen in
  the entry that creates the team. A uid is never used twice in one log (G18).
- **Entry digest:** SHA-256 over the entry file's exact bytes.

### 4.2 The entry

An entry is one file with exactly this layout: three lines, each ended by one
line feed, and nothing after the last.

```
mattstack-org-entry-v1
<payload>
<signature>
```

- **Payload.** UTF-8 JSON in the one byte form that
  [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) defines, so it holds no
  line break and no spare space. Numbers are integers. A verifier parses it
  with a strict parser (a duplicate key is a failure), writes the parsed
  value out again under RFC 8785, and requires the same bytes.
- **Signature.** Base64
  ([RFC 4648, section 4](https://www.rfc-editor.org/rfc/rfc4648#section-4),
  padded, unbroken) of an OpenSSH sshsig blob over the payload bytes:
  version 1, an `ssh-ed25519` public key that is the key the payload names
  as its author's, namespace `mattstack-org-entry-v1`, an empty reserved
  field, hash `sha512`, and a 64-byte signature whose scalar is in canonical
  range. A verifier decodes the line, checks each field, encodes the blob
  again and requires the same bytes, so spare base64 bits and bytes after
  the last field are refused.

A file that departs from this in any byte is not an entry. So what is signed
is exactly what is parsed, and nobody without the key can make a second file
that carries the same payload (G13). Voucher statements, anchors, key proofs
and join responses use the same layout, each with its own first line, which
is also its sshsig namespace.

```
payload = {
  v: 1,
  org: <org id>,
  line: "live" | "trial:<id>",
  pos: <position, from 0>,
  prev: <digest of the entry at pos - 1> | null,
  kind: "root" | "change" | "reclaim" | "reroot" | "resolve" | "migrate" |
        "trial-root",
  author: { account: <account id>, key: <fingerprint> },
  time: <author's clock, shown to people, never used in a verdict>,
  ops:     [ authority operations, section 4.4 ],
  units:   [ { unit, state: <content digest, 4.5>, tree: <git tree id, hint> } ],
  keeps:   [ <pos> ... ],           // registrations settled as kept, 5.3
  rejects: [ <pos> ... ],           // registrations settled as rejected, 5.3
  ...kind-specific fields (4.3)
}
```

`v`, `org`, `line`, `pos`, `prev`, `kind` and `author` are the envelope. Their
meaning is frozen, so that old software can always check who signed an entry
and where it sits, even when it does not understand the body (G54). The
rule that a `migrate` entry needs an admin is frozen with them (5.8).

The kinds, the fields of each kind and the operations are fixed by the org's
format number at that position (5.8). A file that uses anything else is not
an entry. A new kind, field or operation can appear only after a `migrate`
entry has raised the format.

Because `prev` is signed, an entry is valid at exactly one position after
exactly one history. A signature from another org, line, fork, trial copy,
removed team or earlier position cannot be placed anywhere else (G13, G14,
G18, G61).

### 4.3 Entry kinds

| Kind | Who signs | What it carries | How it is accepted |
|---|---|---|---|
| `root` | The founder or the converter | Genesis block, origin (`create` or `convert`), the full first authority state, the first state of every unit | Only at position 0. By the origin Mac itself (T2), by a voucher (T5, T6) or by an anchor that fixes a later entry (T3). |
| `change` | A role holder | Operations, unit states, settlements | The fold (section 5). Put-backs, keeps, key changes, removals and team code are all ordinary changes. |
| `reclaim` | A repo admin, who may hold no role | The full authority state after the reclaim, as a root carries it, the state of every unit restated, the reclaimer's public key | Only by a voucher (G50, 6.2). |
| `reroot` | An org owner | Operations as a change carries them, the full authority state after them, every unit at its current state, which of the author's keys become root keys, and in form B a repo admin's countersignature when the author is not one | As a change, and only under a voucher at its own position or later (6.2). |
| `resolve` | An org owner | The discarded history's first position and head digest | Section 7.6 (G43). |
| `migrate` | An admin or org owner | `format: n`, and every unit the migration rewrote | As a change. Raises the format the org is in (G54, G55). |
| `trial-root` | An admin or org owner | The live log head it copies, the full authority state, every unit's state | Only at position 0 of a trial line, and only on the Mac that made it (T2, G61). |

**The re-root.** A `reroot` entry gives the org a new starting point
without a reclaim. Its author is an org owner in the state before it,
signing with a Mac key in good standing, so the old authority signs the
new root, as in TUF (section 2). A repo admin vouches for it, as for a
root. It differs from a change in four ways:

- It carries the whole state after its operations, as a root does. A Mac
  that starts from the root can start here (8.7), and no disown reaches
  back past it (5.3).
- The keys of its author that it names, Mac keys and the recovery key, get
  `root` basis before its operations apply. From then on the author's
  standing rests on the voucher and on nobody in the org.
- Its operations may remove or demote the person who vouched for its
  author, which a change may not (4.4). They may not take the author off
  the roster, off a role or to a lower level. Other people's keys keep the
  basis they had, or are attested in the entry (4.6).
- It is valid only when no registration is unsettled at its position, and
  it states every unit at the state the fold already has for it. So what it
  carries is final, and the same, on every Mac.

In form B, a re-root whose author is a repo admin is its own statement, as
a reclaim is (4.7). Otherwise it carries `vouch: {account, key, signature}`:
an sshsig by a repo admin's Mac key, namespace `mattstack-org-voucher-v1`,
over `{org, home, pos, prev, body}`, where `body` is the SHA-256 of the
payload without the `vouch` field. The voucher is then part of the entry,
so no file that a pusher could delete decides the verdict (R32). In form A
the setting is written at the entry's position before it is published.

### 4.4 Authority state and operations

The authority state is the structured part of the org unit. It is carried by
the log itself, as operations, so that it can be recomputed from the log alone
(G11, G12, G21). It is never read from files in the tree.

```
authority = {
  format: 1,
  name: <org name>,
  people: { <account id>: { teams: [uid], enc_key, keys: [key record, 4.6] } },
  org_owners: [account id], admins: [account id],
  teams: { <uid>: { name, owners: [account id] } },
  retired: [uid],
  frozen: { <account id>: "pause" | "block" }
}
```

Role tests, always on the state before the entry (G3):

- **org owner:** listed in `org_owners`, or `org_owners` is empty and the
  account is listed in `admins`.
- **admin:** listed in `admins`, or an org owner.
- **owner of team t:** listed in `teams[t].owners`.
- **level:** 2 for an org owner, 1 for an admin or any team owner, else 0.

| Operation | Effect | Author must be |
|---|---|---|
| `person.add(account, teams)` | Adds to the roster | admin |
| `person.teams(account, teams)` | Sets team membership | admin |
| `person.enckey(account, key)` | Sets the encryption key | admin |
| `person.remove(account)` | Off the roster and off every role | admin; an org owner when the target is an org owner |
| `role.admin(account, on or off)` | | admin |
| `role.orgowner(account, on or off)` | | org owner (G4) |
| `team.create(uid, name, owners)` | New unit; the same entry must carry its first state | admin |
| `team.owners(uid, owners)` | | admin |
| `team.remove(uid)` | Ends the unit; the uid moves to `retired` | admin |
| `org.rename(name)` | | org owner |
| `key.add(account, key, label, proof)` | Section 4.6 | someone who may edit that key record |
| `key.remove(account, fingerprint, cascade)` | Section 4.6 | someone who may edit that key record |
| `key.attest(account, fingerprint)` | Section 4.6 | someone who may edit that key record |
| `key.freeze(account, on or off)` | Section 4.6 | someone who may edit that key record |
| `recovery.set(account, key, proof)` | Section 4.6 | that person, as 4.6 allows |
| `key.disown(fingerprint, from)` | Sections 4.6 and 5.3 | that person, with their recovery key |
| `format(n)` | Only in a `migrate` entry | admin |

Who may edit a person's key record (G7): that person, if they hold a role; any
org owner; an admin, unless the person is an org owner before the entry or
becomes one in it. A person's recovery key is the one part of their record
that their own Mac keys may not change (4.6).

Rules the fold applies to every entry:

- An entry made only of the author's own key operations, with `keeps` and
  `rejects` that name registrations of their own account, is open to any
  role holder (G8). Any other operation by a team owner is refused (G5).
- An entry signed with a recovery key may hold nothing but such operations,
  and no unit state (4.6).
- A `change`, `migrate` or `resolve` entry signed with a Mac key may not
  work against its own author. It may not take the author off the roster,
  off a role or to a lower level, and it may not leave the key that signs
  it, or the author's recovery key, removed or lapsed. So nobody steps down
  with their own key, and nobody removes the person who vouched for them in
  a plain change: someone else does it, or an org owner does it in a
  re-root (4.3, 8.4).
- A unit state for `team:<uid>` needs the author to be an owner of that team,
  an admin or an org owner (G1). A unit state for `org` needs an admin or org
  owner (G2).
- A `uid` that is listed or retired cannot be created again (G18). A team
  name is one path component (4.10), and no two listed teams have names that
  are equal after case folding.
- After the operations apply: a person left at level 0 has every key removed
  with cascade (4.6, G35). A person promoted to org owner can use only keys
  whose standing is good at level 2. Every account named in a role must be
  on the roster.

### 4.5 Unit state and content

- **Path ownership (G10, G11).** With the team list of the authority state:
  `teams/<name>/` for a listed team is that team's unit. `_log/` is the log.
  Every other path, a folder under `teams/` that no listed team owns included,
  is the org unit.
- **Content digest.** The SHA-256, in lowercase hex, of the unit's listing.
  The listing is these bytes: the line `mattstack-unit-v1`, then one line
  per file, sorted by the bytes of the path, each line being `f` or `x`
  (plain or executable), a space, the SHA-256 of the file's bytes in
  lowercase hex, a space, the size in bytes as a decimal number, a space,
  and the path relative to the unit's folder. Every line ends with one line
  feed. Paths follow the grammar in 4.10.
- **Only plain files.** A symlink, a nested repository or any other entry
  type cannot be listed, and neither can a path outside the grammar. Content
  that holds one matches no signed state. Files that steer a checkout
  (attribute and module files) are plain files of the org unit like any
  other, and no Mac performs a checkout in any case.
- **The tree hint.** `tree` is the git tree id of the unit folder when the
  entry was made. It only helps a Mac find content. What is trusted is the
  SHA-256 recomputed over what was found.
- **Partial data (C7).** The transport clone is a
  [partial clone](https://git-scm.com/docs/partial-clone) that takes commits
  and trees but no file contents. The Mac then asks for the file contents
  under `_log/` and under the folders of the units it loads: the org unit
  always, team units for its own teams. Trees are enough to build a commit
  that leaves other units as they are. An unloaded unit's files are never
  fetched and never read. That both forges serve such a clone is to be
  proven (6.4); if one does not, the clone is full and the rule about what
  is read stays the same.

### 4.6 Keys

```
key record = { key, class, label, added_at: pos, added_by, basis, removed_at }
```

`class` is `mac` or `recovery`. A person's record holds any number of Mac
keys and at most one recovery key that is not removed. `label` is the Mac's
name as its user set it. It is shown to people, marked unverified, and
decides nothing. `added_by` is the account and key that signed the key's add
or its latest attest, or `root` for a key recorded by a `root` or `reclaim`
entry or made a root key by a re-root (4.3). Following `added_by` from key
to key gives a key's **chain**. A removed key keeps its record, marked
removed, so that chains can still be followed. A removed key is never added
again; its Mac makes a new one.

How a Mac key enters a record:

| Way | The entry is signed with | Result |
|---|---|---|
| Recorded by a `root` or `reclaim` entry, or named as its author's own in a re-root | The founder's, converter's, reclaimer's or re-rooting owner's key | Basis `root` |
| Added or attested by another person V who may edit the record | V's key Kv | Basis `voucher(V, Kv)` |
| Self-add | Another key K' of the same person, in good standing: a Mac key or the recovery key. The new key countersigns (`proof`) | The basis K' has at that moment, copied |
| Registration | The new key itself. Own account only | Basis `live(set)`, unsettled (5.3) |

An entry signed with a key is valid only while the key is not removed and its
standing is good at that position:

| Basis | Standing is good while | Reaches level |
|---|---|---|
| `root` | Always | The level its person had in that entry |
| `voucher(V, Kv)` | V may still edit this person's key record, and Kv is in V's record with good standing | 2 if V is an org owner, else 1 |
| `live(set)` | Section 5.3 | Any |

A key whose voucher no longer backs it has **lapsed**. It stays in the
record, unusable, until someone eligible attests it. A key is usable by its
person only at a level its basis reaches, so a person promoted to org owner
needs their keys attested by an org owner, unless the key is `live` or is a
`root` key recorded when they already were an org owner (R21).

**Attest.** `key.attest` is allowed only for a key that needs it: one that
has lapsed, one that does not reach its person's level, or one that a
cascade in the same entry would remove. A `live` key is not attested: its
registration is kept (5.3), and a keep does to each key of the set what an
attest would. The signing key must not be the attested key and must not have
it in its chain. A Mac key never attests its own person's recovery key. The
attested key's `added_by` becomes the signing key, and its basis becomes the
signing key's own (same person) or `voucher` (another person).

**Remove.** `key.remove` takes a `cascade` flag (R27).

- With cascade, the fold also removes every key, on any account, whose chain
  leads through the removed key, unless the same entry attests it and the
  entry's signing key is outside that chain.
- Cascade is forced when the author is not the key's person, and when a
  person is removed or left at level 0. A person may leave it off for their
  own key: that is the reset on the same Mac (8.5).
- Cascade may name a key that is already removed, to remove what still
  chains through it.
- The key that signs a cascade is not removed by it, even when it is in that
  chain. It stays in the chain and can attest nothing in it. Without this, a
  person whose surviving Mac was attested by the lost one could not report
  the loss. It gives a thief nothing that removing the person's other keys
  one by one does not already give. A later cascade signed with any other
  key still removes it (R29), which is why a lost Mac report always names
  the lost key (8.5). This is about chains among one person's own keys,
  whose standing does not depend on each other. An entry that would leave
  its own signing key lapsed, because the person or key that vouched for it
  goes, is refused (4.4).
- A Mac key never removes its own person's recovery key. An entry signed
  with one may not name it, and may not leave it removed or lapsed in any
  other way (4.4).

`key.remove` retires a key and keeps what it signed. The other way to end a
Mac key is to disown it, which only the recovery key can do.

**The recovery key (R38).** Every role holder has a second key that is kept
off the Mac. The Mac makes it at setup, shows its private half once, as text
and as a QR code, to print or to put in a password manager, has the person
type part of it back, and then erases it. The private half is never stored
on a Mac. The public half is listed on the person's forge account like any
key (G9), under a title that starts with `mattstack-org-recovery:`, and is
recorded with class `recovery`. A member who holds no role signs nothing and
has none. To use it, the person enters it on a Mac, which checks it against
the record, signs its entry and erases it again (8.5).

It outranks its own person's Mac keys:

- It can do to its person's key record whatever a Mac key of theirs can: add
  a Mac key under itself (the self-add above), remove any Mac key with or
  without cascade, attest a Mac key, freeze, and keep or reject that
  person's registrations (5.3).
- It can **disown** a Mac key of its person: `key.disown(fingerprint,
  from)`. The key is removed, and every entry it signed at or after position
  `from` is withdrawn on every Mac, together with what rested on it (5.3).
  This is how the code wins against a Mac key that acted first.
- No entry signed with a Mac key touches its own person's recovery key. Such
  an entry may not name it in `key.remove` or `key.attest`, may not replace
  it, and may not leave it removed or lapsed in any other way: not by a
  cascade, and not by removing or demoting whoever vouched for it (4.4).
  What a Mac key gets someone else to do to it, through a helper it named
  or a key it added under a colleague, is withdrawn by a disown.
- It signs nothing else. An entry signed with a recovery key holds only
  operations on its own person's key record, and no unit state (4.4). A
  rejection that has to restate units (5.3) is therefore signed with a Mac
  key, and so is the restatement of the units a disown holds. Anchors,
  voucher statements and join responses must be signed with a Mac key too.
  So a code that was once typed into a Mac can change that person's keys,
  withdraw what those keys signed, and nothing more.

The slot is filled by `recovery.set(account, key, proof)`:

| Signed with | Allowed when | The new key gets | The old key |
|---|---|---|---|
| A `root` or `reclaim` entry, which records it, or a re-root for its own author | The forge lists it on that account | Basis `root` | Root and reclaim: not carried over. Re-root: the same key stays, and one is set only where the slot is empty |
| A Mac key of the same person | The record holds no recovery key, and the Mac key's own basis is `root` or `voucher`. A key whose registration is still unsettled sets none | That Mac key's basis. Its `added_by` is the key that basis names, or `root` | None |
| The recovery key itself | Always. This is how a person changes their code | The old key's basis and `added_by`, copied | Removed, without cascade |

Someone else who may edit the record (G7) does not set a person's recovery
key. They remove it with `key.remove`, or attest it when it has lapsed, and
the person's own Mac fills an empty slot. A person never removes their own
recovery key, only replaces it. Whoever signs, the writer checks first that
the forge lists the new key on that account (G9).

**What the recovery key stands on (findings 40 and 41).** The basis of a
settled key is `root` or names another person's key. It never names a key
of the same person, because a self-add copies its basis and does not point
at the key that signed it. The recovery key takes its basis from the Mac key that set it,
and its `added_by` from that basis. So neither its standing nor its chain
ever passes through a Mac key of its own person. A lost Mac report cannot
reach it, and neither can the removal of the Mac key that set it. Mac keys
added under the recovery key chain through it.

It stands or falls with whoever vouched for it, like every key that person
vouched for (G34, R21):

- When that person is demoted it lapses. When that person is removed, or
  the key they vouched with is removed with cascade, it is removed. Either
  way unless the same entry attests it, which the revocation routine does
  when the forge lists it (8.4).
- Only an entry by someone else can do this. One signed with a Mac key of
  the same person is refused (4.4).
- A lapsed recovery key signs nothing until someone else who may edit the
  record attests it. A guardian does that unattended when the forge lists
  it (7.3). A removed one leaves the slot empty, and the person's Mac fills
  it again.
- Where nobody else is eligible, an org owner who holds a Mac key in good
  standing re-roots, and the re-root gives their recovery key `root` basis
  (4.3). Everyone below an org owner has an org owner above them. An org in
  which no org owner holds a Mac key in good standing is reclaimed (8.8).
  Lapse alone cannot bring that about: an org owner's key rests only on an
  org owner or on a root, and no entry leaves its own signing key lapsed,
  so whoever signed the last removal still stands.

A `root` basis never lapses. An org owner gets it at creation, at a
conversion or reclaim that records their key, and at their own re-root.

**Freeze.** `key.freeze(account, on)` slows new keys for an account while a
lost Mac's forge sign-in may still be alive (8.5, R31). What it does depends
on who signs it:

- Signed with a key of that account, it is a **pause**: no Mac keeps a
  registration or attests a key for that account without asking a person.
  Registrations go on as before, so the person's own new Mac can always
  register.
- Signed by someone else who may edit the record, it is a **block**: a
  registration made on that account while the block stands is rejected from
  the start. It stays in the log, as every registration does (5.2). No Mac
  ever takes it as confirmed, and a keep of it fails. The block's author is
  the one who rejected it. Once the block is lifted, the Mac registers
  again.

Either is lifted by `key.freeze(account, off)` from the person or from
anyone who may edit the record. So a thief with a stolen key can pause, but
can never lock the person out. An entry that rests on an unsettled
registration for that account never lifts it, so a key the lost Mac
registers cannot end the pause. Neither kind touches the recovery key:
adding a Mac key under it is not a registration.

`proof` is an sshsig by the added key over `{org, account, key, pos, prev}`
with the first line `mattstack-org-keyproof-v1`. It is required for a
self-add and for `recovery.set`. It stops anyone from linking a key they do
not hold into another person's chain.

Why this shape (G7, G8, G9, G34, G37, G49, G66, R17, R21, R27, R38):

- An honest writer checks the forge before it signs any `key.add`,
  `key.attest` or `recovery.set`, and refuses if the key is not listed on
  that account (G9).
- Someone with authority who vouches falsely gets a key that works only at
  their own level and only while they hold their role and their vouching key.
  When they are demoted the key lapses. When they are removed, or the key
  they vouched with is removed with cascade, it is removed (G34, G66).
- A stolen key can add keys without the forge, but every one of them chains
  through it, so reporting the loss removes them all, and a disown withdraws
  them with everything else it signed.
- A key never vouches for itself or for a key it descends from.
- Rotation is the TUF root pattern: the new key is added under the old key.
  Retiring the old key on the same Mac does not weaken the new one, because
  the basis was copied.
- The recovery key is each person's offline key, as TUF keeps its root keys
  offline and uses them to replace the others (section 2). A stolen Mac key
  and its owner's recovery key are not equals that race in the log. One can
  end the other at any time and withdraw what it signed, however much that
  was and whatever it led to. The reverse is refused by the fold. That is
  what settles a dispute between one person's keys the same way on every
  Mac (G66), and it is why losing a Mac cannot shut a person out while they
  hold the code (G37).
- Ending a key has the two forms OpenPGP has (section 2). `key.remove` says
  the key is retired, and what it signed stays. `key.disown` says the key
  was not its person's from a stated position, and what it signed from there
  is withdrawn.
- Nothing is final against a person's code merely because a Mac key of
  theirs signed it. It is final once someone who owes that key nothing has
  made it, or made it again, or once the org has taken a re-root (5.3). That
  is why a handover is a re-root (8.4).
- The `live` basis is the only one that needs a forge answer after the fact.
  It exists for a key that nothing already on the record signed for: a newly
  named role holder's first key, a new Mac while the person's other Mac and
  code are elsewhere, or someone who lost every Mac and the code and has
  somebody else to keep it for them.

### 4.7 Vouchers

A voucher is a repo admin's statement that the entry at `pos` with digest `D`
belongs to this org's genuine log. Because entries chain, it covers the whole
prefix up to `pos`. Two forms, one per forge shape (6.2):

- **Form A, a forge setting.** A repository value that the forge lets only
  repo admins write and every reader read. Its content is
  `ms1.<pos>.<base64url of D, unpadded>`.
- **Form B, a signature the forge ties to a repo admin.** A `root` or
  `reclaim` entry whose author is a repo admin is its own statement, so
  there is nothing separate that a person with push access could delete.
  Any other vouching is a file `{org, home, pos, entry: D, signer account,
  signer public key, time}` in the entry file layout with the first line
  `mattstack-org-voucher-v1`, stored at `_log/v/<pos>.<account id>`. Either
  counts when the forge lists the signing key on that account and reports
  the account as a repo admin, both at the time the Mac checks.

A voucher at a later position replaces an earlier one. The root is vouched by
a voucher at position 0 or later. A reclaim is vouched by a voucher at its
own position or later.

### 4.8 Invitation anchors

```
anchor = {
  org, home, line: "live",
  for: <account id the invitation was made for>,
  issuer: { account, key: <fingerprint> },
  issued, expires,
  base:  { pos, entry: <digest>, authority, units: { unit: content digest } },
  head:  { pos, entry: <digest> },
  state: { authority: <full authority state>, units: { unit: content digest } },
  unsettled: [ { pos, stance: "confirmed" | "undecided",
                 yes: <when the issuer recorded the forge's yes> | null } ],
  held: [ { unit, reason, since } ]
}
```

In the entry file layout, with the first line `mattstack-org-anchor-v1`. The
head digest fixes the whole log before it. `base` is the issuer's own base
(4.9): the state before the oldest registration that is still unsettled, or
the head itself when there is none. The joiner folds from the base to the
head. With the issuer's stances taken as given, the result must
be `state`: that checks the anchor against the log. What the joiner then
accepts is narrower. It takes the issuer's stance only for
registrations on records the issuer may edit (G7). For the others it forms
its own (5.3, rule 4), and what rests on an undecided one waits. It keeps the
base, so it can follow a later rejection as the issuer can. A unit the issuer
holds starts held for the joiner. How the anchor is sealed for transport is
the relay's concern and no trust rests on it (T3).

### 4.9 Saved trust and other local records

Per org and line, in the Mac's own application data:

- `org`, `home`, the line.
- `head`: position and digest of the last entry this Mac applied,
  provisionally or not. Waiting entries after it are folded again on every
  sync and are not yet part of what this Mac accepted.
- The authority state and every unit's state at that head, as this Mac
  accepted them.
- For each unsettled registration: this Mac's stance (5.3, rule 4), and
  whether and when it recorded a yes from the forge for a key of its set. A
  recorded yes is kept.
- A base: the state just before the oldest unsettled registration, so that a
  later rejection can be folded again.
- The position of the newest `root`, `reclaim` or `reroot` entry at or
  below the head. That entry carries the whole state, and a disown is
  folded again from it (5.3). The pin keeps the log from there on.
- Per unit: accepted or held, with reason, since when, and the evidence (G28).
- Verified vouchers, kept so that deleting them from the repository later
  does not matter to this Mac.
- `last_confirmed`: when a fetch last succeeded and verified (G64).

In the transport clone, the Mac keeps a local ref on the last tip it
verified, the **pin**. The pin keeps every entry and all accepted content
from being pruned, and is what the log is compared with on each fetch (5.6).

Kept apart from saved trust, so that discarding trust does not reset them:

- `signed_seen`: this org has been seen signed. It is set by a verified
  voucher, by a well-formed root at position 0 in a form B shape, and where
  the voucher is unreadable (8.7). Once set, the Mac never treats the org as unsigned
  again (G20, L7).
- `upgrade_used` (T5).
- A tombstone `{org, home}` left by a deliberate discard (G45).

Saved trust is written by atomic replace and carries a checksum. A record that
fails its checksum counts as present and damaged: the Mac loads nothing and
says so, and only a deliberate discard removes it (T4).

### 4.10 Bounds and hostile input

Every size is bounded before parsing (O7): entry file 1 MiB; operations per
entry 10,000; JSON depth 16; unit content 20,000 files and 1 GiB; a git tree
is walked only up to those counts; log length is unbounded but read
incrementally. Parsers are iterative and strict.

**Paths.** A path in a unit is a sequence of components joined by `/`. It is
at most 1,024 bytes and 32 components. Each component is 1 to 255 bytes of
UTF-8 in NFC, is not `.` or `..`, is not `.git` under case folding, and holds
no control byte, no `/` and no backslash. No two paths of one unit are equal
after case folding. Each unit is written to its own folder in the accepted
store and in the workspace, so only collisions inside one unit matter.

**Order of checks.** Size, layout, payload form, envelope, the author's role
(a lookup), the key in their record, and only then the signature. A junk
file costs a lookup, not a signature check.

Input that breaks a bound, the layout or the path grammar is invalid input,
with a definite verdict (5.2). A failure of the Mac itself (a read error, a
crashed tool, no memory, a full disk) is "could not check" (G40, G60). The two
are different code paths and can never be confused: an invalid result is
produced only from bytes that were fully read.

## 5. Verification

### 5.1 Live checks

Every question to the forge returns `yes`, `no` or `could not check`.

| Check | Question | `no` means |
|---|---|---|
| `listed(account, key)` | Does the forge list this key on the account with this id? | The account exists and the key is not on it, or the account id does not exist (G41) |
| `can_push(account)` | Does this account have push access? | The forge answered and it does not |
| `is_admin(account)` | Is this account a repo admin? | The forge answered and it is not |
| `voucher()` | What does the form A setting hold? | The forge answered: no value |
| `whoami()` | Which account is this Mac signed in as? | Not signed in |
| `repo()` | Repository id and owner | n/a |

"This account may not read that" is its own answer, `unreadable`, and is
never treated as yes or no. No network, an outage, a rate limit, an expired
sign-in and a malformed forge reply are all `could not check` (G40). `listed`
is answered from one read of that account's key list per sync. `voucher()`
is read after each fetch and never from a cache. Other answers are cached
for minutes at most.

### 5.2 The fold

Input: saved trust, the tree at the fetched tip, live answers. For each
position after `head`, in order:

1. **Is it an entry?** The file is within bounds, has the exact layout
   (4.2), uses only what its kind and the org's format allow, and has the
   expected `org`, `line`, `pos` and `prev`.
2. **Who signed it?** For `change`, `migrate` and `resolve`: the author
   holds a role in the current state, the key is in their record (a Mac
   key, or their recovery key for an entry of own-key operations), is not
   removed and has good standing (4.6), and then the signature verifies. For
   a registration the key is the one being added (5.3). For `reclaim`:
   section 6.2. For `reroot`: as a change, and section 6.2. An entry that
   disowns a key is judged in the fold it makes, without what it disowns
   (5.3).
3. **Was it allowed?** Every operation and unit state passes the rules in
   4.4 and 4.6 against the current state.
4. **Outcome.** The fold takes every unsettled registration as kept, and
   works out from the log alone which of them the entry rests on (5.3).
   - It fails step 1, or its signature does not verify, or it fails step 2
     or 3 while resting on no unsettled registration: it is **not part of
     the log**. The log ends at the position before it, the file is stray
     content, and the next publisher writes its own entry over it (7.2).
   - It passes and rests on no unsettled registration: **applied**.
   - It rests on one or more, whether it passes or fails: it **stays in the
     log**, and later entries chain over it. Each Mac acts on its verdict
     or lets it **wait**, by its own stance on those registrations (5.3,
     rule 4).
   - An entry that lists registrations in `keeps` or `rejects` is judged
     again with those left out (5.3, rule 1).
   - A `reclaim` or `reroot` is applied when a voucher covers it, stray on
     a definite no, and holds every unit when the Mac cannot tell (6.2).
   - An entry that disowns a key withdraws what that key signed from the
     stated position, and what rested on it (5.3).
5. **Effects of an applied entry.** Operations update the authority state,
   with the automatic consequences in 4.4 and 4.6. Each unit state becomes
   that unit's head. `keeps` and `rejects` are processed (5.3).

Junk therefore never becomes part of the log, and a Mac's head is never on
a junk file. Whether a file is stray depends on the log alone, so every Mac
agrees, and no Mac writes over what another applied. The only entries that
stay in the log without being applied are those that rest on a registration.
An applied entry is withdrawn later only by a rejection or a disown (5.3).
It stays in the log, and nothing that chains over it moves.
A registration rests on itself. So a well-formed registration that its own
key signed always stays in the log, whether it is kept, rejected, or made
under a block (4.6).

A Mac that catches up on many entries applies this one entry at a time, so a
person made admin by one entry can author the next and a person demoted by one
cannot (G16). Two entries that both name the same `prev` cannot both be in one
log. The git ref update decides which was published first (G17).

### 5.3 Registrations, doubts and settlement

How a registration is settled was rebuilt in revision 4 from three
properties the security advisor set (finding 34). Revision 5 cut it down,
because R38 gives every role holder a recovery key (4.6). Revision 6 adds
the disown, which decides between a person's recovery key and a Mac key of
theirs (finding 39). The properties still hold, and each rule says which
it gives.

- **P1.** A registration never changes who may settle it.
- **P2.** A settlement that rests on nothing unsettled overrides one that
  does, whenever it comes. Here the second kind is no settlement at all
  (rule 2), so there is nothing left to override.
- **P3.** Two registrations can never settle each other.

**Registrations.** A registration is an entry in which a key adds itself to
its own person's record. It founds a **set**: that key, plus every Mac key
added to the same person's record under a key of the set while the
registration is unsettled. A key joins a set in no other way. A key that a
key of the set adds to someone else's record rests on the registration
(below) and is not in its set. A registration sets no recovery key: the
person's Mac sets one once its own key is settled (4.6). Only the forge can
say that the key is that person's (G9), so a registration is **unsettled**
until a settlement decides it (rule 3).

A registration is how a key enters when no key already on the record is at
hand to sign for it: a first key, a new Mac while the person's other Mac is
elsewhere, or after every Mac and the code are lost. A person whose
recovery key is in good standing never depends on one. That is what finding 36 turned on.

**Resting.** The fold in 5.2 is one provisional fold: it takes every
unsettled registration as kept. It is a function of the log alone, so every
Mac gets the same result (R30). As it goes, it marks what rests on what:

- the keys of a registration's set carry that registration;
- an entry carries everything carried by the facts it was judged on: its
  author's role, its signing key, and whatever its operations read;
- whatever an entry gives, changes or removes (a role, a key, a roster row,
  a freeze, a unit state) carries what the entry carries;
- an entry that fails carries what the fact it failed on carries.

What an entry carries is the set of unsettled registrations it **rests on**:
the ones whose fate could change its verdict or its effect. An entry with an
empty set has a final verdict. An entry with a set stays in the log whatever
its verdict. Where the software cannot be sure, it counts an entry as
resting. That only delays a verdict, and never makes one.

To **leave a registration out** is to fold again from the base (4.9) as if
the registration, and every entry signed with a key of its set, were not
there. Every other entry is judged afresh in that fold. One that passed only
because of what those keys signed now fails, and one that failed only
because of it now passes.

**Rule 1. A settlement is judged without what it settles.** A settlement is
an entry S, later in the log than the registration R, that lists R's
position in `keeps` or `rejects`. Nothing else settles a registration. S is
judged in two folds, and must pass both:

- **Who may settle** is read from the fold with every registration S names
  left out. There, S's signing
  key must be in its author's record with good standing, and the author
  must be allowed to edit the key record of R's person (G7). For a
  registration on the author's own account the key may be their recovery
  key.
- **Whether S is a valid entry** is read from the fold S makes: the
  registrations it rejects left out, the ones it keeps left in. An
  operation in S on a key of a registration it rejects does nothing there.

This gives P1. Whatever R's keys signed is gone before the settler's
standing is read, so removing the settler's keys, taking their role,
blocking their account or promoting a helper changes nothing. And nothing
that needs R can settle it: with R left out, such an entry has no key or no
role. The second fold keeps a settlement honest about its own result: a
person whose key R's key removed can reject R, and cannot keep it.

**Rule 2. A settlement rests on nothing unsettled.** Judged that way, S may
still rest on a registration that no earlier entry has settled and that S
does not name. Its own, for one, when S is signed with a key that is itself
unsettled. Then S fails as an entry. Whether it does is read from the log up
to S, so it is the same on every Mac and never changes: S stays in the log
(5.2) and is applied nowhere, even if the registration it rested on is kept
later. A Mac whose own key or role rests on an unsettled registration
publishes no settlement. A Mac that settles names, in one entry, every
registration its settlement would otherwise rest on and that its user may
settle. If one is left that its user may not settle, it waits for that one.

Revision 4 let such a settlement count on the Macs that had confirmed what
it rested on. That existed for a sole org owner who had lost every key, and
it is where finding 37 found a ring with no outcome. R38 gives that person
the recovery key, or failing that a reclaim, so the conditional kind is
gone.

**Rule 3. The first settlement in log order decides.**

- It decides R for every Mac. It is a function of the log alone, and no Mac
  asks the forge about R again (G21, G66). It is undone only when the
  settling entry is itself withdrawn by a disown (below), which every Mac
  sees alike.
- **Kept:** the keys of R's set that are still in the record stand as if the
  settling key had attested them (4.6). What rested only on R rests on
  nothing.
- **Rejected:** R is left out, on every Mac. The rejecting
  entry must restate every unit whose state that changes, and the restated
  states must equal the folded ones, so a put-back cannot carry a change of
  its own. A Mac that had applied the rejected entries moves forward onto
  the restated states. A Mac on which they were waiting finds nothing
  changed. Both end on the same state (G46, G66), and nobody went back in
  the log (G19).

A settlement rests on nothing unsettled, so no key of an unsettled
registration ever signed one. Registrations never settle each other (P3).
The settler is named in the log as the author of the settling entry.

Two settlements of one registration by keys of the same person, a stolen Mac
key and the recovery key say, are ordered by the log like any others. Where
the stolen key came first, its owner does not argue with the settlement.
They disown the key, and its settlement is withdrawn with everything else
it signed (below). Every Mac reaches one verdict either way (G66).

**Rule 4. Until a settlement, each Mac goes by the forge's answer.** A Mac
reads each role holder's key list from the forge once per sync, so a flood
of registrations costs one call per role holder. For each unsettled
registration it records the first time the forge listed a key of the set on
the registration's own account: the account whose record the registering
key added itself to. A key that the set's keys added for any other account
is not in the set, and its listing confirms nothing (finding 43). That
record is kept: a later no changes nothing for this Mac
(G21). Each Mac then holds a **stance** on every unsettled registration:

| Stance | When |
|---|---|
| Confirmed | The Mac recorded the forge's yes |
| Undecided | Otherwise: the forge says no, or could not be asked |

The Mac's own fold takes every unsettled registration as kept.

| An entry, in the Mac's own fold | What the Mac does |
|---|---|
| Rests on no undecided registration | Acts on the verdict. A passing entry is applied, provisionally while it rests on a confirmed registration. A failing one is left unapplied. |
| Rests on an undecided registration | The entry waits, whether it would pass or fail. A unit holds from the first waiting entry that states it. |

A registration holds nothing by itself. An entry that rests on none is
judged and applied as usual, so a later entry by someone else with authority
that states a held unit moves that unit on (7.3).

A Mac's stance on a registration turns on one thing: what the forge told
that Mac about that registration's keys. Nothing that one registration signs
changes a Mac's stance on another. So there is no ring for registrations to
chase each other around, and the order in which the forge's answers arrive
decides nothing (finding 37). Before a settlement, two Macs differ only in
how far they have got: one acts on an entry and the other still waits on
it. Two Macs with the same answers act alike (G66).

**Disowning a Mac key (R38, finding 39).** A Mac key that acts before its
owner must not win by being first. So the recovery key can say from which
position a Mac key of its person stopped being theirs. `key.disown(K,
from)` appears in an entry D signed with the recovery key of K's person.
Nothing else disowns a key. D may disown several keys of that person, each
from its own position, and all of them are left out together.

To **leave K out from `from`** is to fold again, from the newest `root`,
`reclaim` or `reroot` entry, without the `change` entries K signed at or
after `from`. A `migrate` or `resolve` entry is never left out or
withdrawn: Macs have already changed format or history on it, and neither
can be taken back (10.2). This is where findings 44 and 48 are open
(section 11). Every other entry is judged again, in order:

- If its author holds no role there, or its signing key is not on the
  author's record in good standing there, the entry is **withdrawn** whole.
  That takes out the helper the key named and the key it added under a
  colleague, with whatever either of them signed.
- Otherwise the entry stands: someone who owed the disowned key nothing
  made it. Each operation, unit state and settlement in it applies where
  4.4 and 4.6 allow it in this fold, and one that cannot apply does
  nothing. Where it names a person or a team that only a left-out or
  withdrawn entry had added, that person or team stays, bare: on the roster
  with no team, key or role, or listed with no owner. Its author relied on
  that much, and so confirmed it. A `key.attest` of a key that is gone adds
  the key on its author's word.
- Entries K signed before `from` stand. With D, the recovery key has
  confirmed them.

D is judged in the fold it makes, with K left out from `from`:

- `from` is later than the newest `root`, `reclaim` or `reroot` entry and
  no later than D. K is a Mac key on its person's record at `from`, and has
  not been disowned before. It may have been removed since.
- At D's position the author holds a role, and the signing key is their
  recovery key in good standing.

So nothing K signed, and nothing anyone did on the strength of it, can stop
D: removing the person, taking their role, removing their recovery key
through a colleague's record, removing whoever vouched for it, naming a
helper who does any of these. All of that is gone before D's author and key
are read. D gives its author nothing that K's entries had not taken away
(G3). The person is back in the role they held, and D's other operations
apply there: a new Mac key under the recovery key, the removal of other
keys, a pause (8.5).

What D does, on every Mac:

- From D on, the fold is the one with K left out. K is removed at D. A key
  that K vouched for before `from` keeps its standing up to D and lapses
  there, until it is attested again (8.5).
- A registration that K settled at or after `from` is unsettled again, and
  is settled afresh.
- Each unit whose state differs between the two folds is **held**, on every
  Mac alike, at whatever that Mac had accepted. It moves on with the next
  applied entry that states it, from someone with authority over it. The
  recovery key signs no unit state, so that is the person's next entry,
  signed with their new Mac key. They are shown each such unit and what
  changed in it, and pick keep or put back (G35). A Mac that had applied a
  withdrawn entry moves forward onto the restated state, as after a
  rejection, and nobody goes back in the log (G19, G21).
- A disown stays in force. A later disown, by anyone, only leaves out more.

D is a function of the log, so every Mac gives it the same verdict and
reaches the same state (G66). Where D, or an entry it touches, rests on an
unsettled registration, rule 4 applies to it as to any entry.

**When a change is final against a recovery key.** A change that a Mac key
signed, or that rests on what one signed, can be withdrawn by that person's
recovery key until one of these holds:

| Final when | Why |
|---|---|
| The entry is at or before the newest `root`, `reclaim` or `reroot` | A repo admin vouched for that entry and the state it carries (6.2), and no disown reaches back past it |
| Someone whose own role and key rest on nothing that Mac key signed made the change, or made it again in an entry of their own | Their entry is not withdrawn, and what it states holds from its position on |
| The recovery key disowned the key from a later position | That confirmed what the key signed before it |

A Mac can test this for any entry. It folds without everything the Mac
keys of the person in question signed since the newest `root`, `reclaim` or
`reroot`, and sees whether the entry still stands. The revocation routine
does that and acts on it (8.4).

A Mac that started from an anchor holds the log back to that entry, with
every digest fixed by its own head (4.9). Before it follows a disown, it
folds from that entry to its own base and requires the state its anchor
gave it. If the two differ, it holds every unit and needs a new anchor.

**What the rules do to the known attacks.**

| Attack | What happens |
|---|---|
| A key the lost Mac registers removes the person's other keys, and removes, demotes or blocks the other org owners | Every one of those effects rests on the registration. A rejection signed with any key that stood before it is judged with them left out (rule 1), rests on nothing unsettled (rule 2), and removes the registration and all it did on every Mac (rule 3). |
| Two registrations on one account keep each other | Neither keep is a settlement (rule 2). A Mac confirms each only if the forge listed it. |
| A registration gives a helper a role, and the helper keeps it | The helper's role rests on the registration. With it left out the helper may not edit the record (rule 1), and the keep rests on it besides (rule 2). |
| A registration rejects the person's own newer registration while the lost Mac's sign-in still lives | It fails (rule 2). What the registered key signs is still applied where the forge lists it, until it is rejected. That is the window G37 states. |
| A stolen key that was already on the record keeps the thief's registration | A settlement, as anything that key signs counts until it is removed. The kept key's `added_by` is the stolen key, so the cascade in the lost Mac report removes it (4.6). A disown withdraws the keep itself. |
| A stolen key that was already on the record rejects its owner's new registration (finding 36) | The owner disowns the stolen key from before that entry. The rejection is withdrawn, and the registration is settled afresh. They need not wait for that: with the recovery key they add the new Mac's key, and no registration is involved (4.6, 8.5). Another Mac of theirs can add it too. With neither, someone else who may edit their record removes the stolen key first, and a sole owner reclaims (8.8). |
| A stolen Mac key removes or replaces its person's recovery key, by name or through a cascade | The fold does not allow it (4.4, 4.6). |
| A stolen Mac key removes its own person, or takes their role (finding 39) | Refused: no entry works against its own author (4.4). |
| A stolen Mac key adds a key under a colleague, or names a helper, who then removes the person, their role or their recovery key (finding 39) | The owner disowns the stolen key. The colleague's key and the helper's role came from entries that are left out, so what they signed is withdrawn before the disown is judged. |
| A stolen Mac key removes or demotes whoever vouched for its person's recovery key (finding 41) | Refused: no entry leaves its own author's recovery key lapsed (4.4). Done through a helper, it is withdrawn by the disown. |
| An org owner removes the person who vouched for them, and is left with lapsed keys (finding 40) | Refused as a change. In a re-root, the author's keys become root keys first (4.3). |
| Three registrations reject each other in a ring (finding 37) | None of the three is a settlement (rule 2), and none changes a Mac's stance on another (rule 4). |
| A fake registration is confirmed by a key listed on the pusher's own account (finding 43) | A Mac records a yes only for a key of the set on the registration's own account (rule 4). |

Who settles, and when without a person, is in 7.3.

**Two doubts about a unit's newest change.** These are judged when a Mac is
about to accept a unit's newest state, not when it folds the entry:

| Doubt | Why it needs more than the log | A Mac without authority | A Mac whose user has authority over the unit |
|---|---|---|---|
| **A person's trailing run.** The newest consecutive entries of a unit authored by one person | That person may have been removed on the forge before the log says so (G36) | `listed(author, signing key)` and, where readable, `can_push(author)`. All yes: accepts. Any `no`: holds the unit at the state before the run. Could not check: holds. | Same checks. On `no`: holds, and offers its user keep or put back (G46). |
| **Review hold.** A removal, demotion or key removal that left a unit's trailing run signed by a revoked key without restating that unit | G35 forbids vouching for it unseen | Holds the unit at the state before the run, unless this Mac had already accepted the run | Offers its user keep or put back. |

Both are settled by a later applied entry that states the same unit, by a
different person with authority over it: with the unit's current state it is
a keep, with the state before the run it is a put-back. The first in log
order decides for every Mac.

Before settlement, two Macs can differ only between "accepted" and "held",
never between "accepted" and "rejected". That is what G66 allows.

### 5.4 Holds

A hold keeps the last accepted state of a unit (G25). Other units keep
updating. Reasons, each shown with since when, who signed or pushed, which
files, and what clears it (G28):

| Reason | Scope | Cleared by |
|---|---|---|
| `content-mismatch` | One unit | Content with the signed digest appears (5.5), or a put-back |
| `departed-author` | One unit | Keep or put back by someone with authority (G46) |
| `review-hold` | One unit | Keep or put back |
| `forge-answer-needed` | Each unit a waiting entry states | The forge lists a key of the set, a settlement, or a later applied entry by someone else that states the unit, which a guardian publishes when the forge says no (7.3) |
| `disowned` | Each unit whose state a disown changed | The next applied entry that states the unit, from someone with authority over it (5.3) |
| `could-not-check` | Whatever the check gated | The check runs (G40) |
| `lost-history` | Every unit | The log at or below the Mac's head matches its pin again (5.6) |
| `competing-histories` | Every unit | A resolve entry (7.6) |
| `reclaim-cannot-tell` | Every unit | A current repo admin vouches again, or the decision in 6.2 |
| `format-too-new` | Every unit | Updating the software (5.8) |
| `no-anchor` | Every unit | An anchor (section 6) |

### 5.5 Accepting content

A unit's accepted state moves only when its head entry is applied and
content with exactly that digest is in hand (G12, G23). The Mac looks for the
content in this order: the unit folder at the fetched tip; the commit that
introduced the head entry, found by walking back from the tip (the tree hint
makes this cheap); its own accepted store. Content is hashed in full before
use; an unchanged git blob already hashed by this Mac is not hashed again
(C11). When found, the unit is written to a new folder in the accepted store
and switched in one rename.

So junk committed on top of a signed state does not stall teammates when the
signed content is still in the history: they read it from there, and the
junk at the tip is only something for the guardian to clean (G25, G41).

The fold never looks at content, because a Mac that does not load a unit
could not (C7). An entry whose own commit does not hold content with the
digest it signed leaves its unit held until a successor states it (7.3).

### 5.6 Lost history

On every fetch the Mac compares the entries at and below its head in the
tip's `_log/e/` with those in its pin (4.9), byte for byte. Comparing git
object ids makes this cheap. If any is missing or different, the history
this Mac accepted is no longer there. The Mac holds every unit and accepts
nothing until those entries are back as they were, or a resolve entry moves
it (G19, 7.6). This is the certificate transparency rule: an earlier view
must be a prefix of a later one.

It covers an old entry as much as the newest. A Mac that starts from the
root, upgrades or checks an anchor needs every entry, so damage far below
the head is repaired like damage at it (7.5).

### 5.7 Staying current

`last_confirmed` is set when a fetch from the forge succeeds, the fold
reaches the tip's last entry, and every live check that the fold needed ran.
When it is older than **72 hours** the Mac warns its user and says how long
it has been. Nothing is held and nothing expires (G64, O1). Tests inject the
clock.

### 5.8 Format

The authority state carries `format`. Only an applied `migrate` entry raises
it, and the rule that a `migrate` needs an admin is frozen with the envelope
(4.2). A Mac that meets a `migrate` to a format its software does not know,
signed by an admin of the state before it, stops syncing that line, holds
every unit and says an update is needed. Any other file it cannot read it
leaves out of the log and looks at again on the next sync. So junk cannot
stop old Macs, and neither can a team owner with a kind the old software
has never seen (G41, G54).

**Software that predates signing.** It cannot verify anything, so the only
lever is what it already does. Releases from v2.22.0 on check a layout
marker in the shared data and stop syncing when it is newer than they know.
Earlier releases have no such check (platform fact from the shepherd). So:

- The commit that carries a `root` entry raises that marker, and a `migrate`
  raises it again when the layout changes. The marker is a plain file of the
  org unit, so its value is part of the signed org state, and lowering it at
  the tip is a content mismatch that a guardian puts back (7.3).
- Software that knows signing never reads the marker for a verdict. It reads
  `format` from the authority state.
- A Mac on a release without the check does not stop. It reads the line as
  unsigned data, and anything it publishes is unsigned content that
  guardians put back. Every Mac has to be on a release with the check before
  an org converts (8.6). Nothing enforces a minimum release, and no Mac can
  see which release another runs, so the conversion can only tell the
  converter. This is the one gap against G54 (10.2).

## 6. Trust anchors

### 6.1 How a Mac with no saved trust comes to trust an org

A Mac with no saved trust loads no shared data (G24, T1). It never reads the
repository to decide whom to trust. It says it needs an anchor, and names
people to ask only from a state it could verify from the root (shown as "from
the root, may be out of date"), otherwise it names nobody.

| Route | What the Mac trusts | Open to | Person at a terminal |
|---|---|---|---|
| Origin (T2) | Its own act of signing a `root`, `reclaim` or `trial-root` entry. Saved trust is written in the same atomic step as the signing. | The Mac that signs | Reclaim only |
| Invitation anchor (T3, T4) | An admin's or org owner's signed statement of a starting entry, cross-checked against the voucher where obtainable | The account it was issued for | Yes |
| From the root (T4) | The voucher, then the log folded from the newest `root`, `reclaim` or `reroot` entry the voucher covers | A recorded org owner or admin | Yes |
| Upgrade (T5) | The voucher, then the log folded the same way | A Mac that was in the org before it converted, once | No |

### 6.2 The voucher, by forge and ownership shape

| Shape | Form | Who can produce it | How any Mac reads it |
|---|---|---|---|
| GitHub, repository owned by an organization | A: the repository custom property `mattstack-anchor` | Whoever the forge lets set that property's value: organization owners, and repository admins when the property allows repository actors (F1, F3) | `GET` custom property values, open to read access (F2) |
| GitHub, repository owned by an organization where the property cannot be defined | B: statement signed by an account with admin permission on the repository | Repository admins | Only a Mac whose account may read another account's permission (F10). Other members fall under O5 and need an anchor from a person. |
| GitHub, repository owned by a person | B: statement signed by the repository's owner account | The owner. Collaborators cannot be admins there (F6) | `repo()` gives the owner's id (F13); `listed` (F7) |
| GitLab, project in a group | B: statement signed by an account with the Owner role on the project, direct or inherited | Project Owners. A Maintainer cannot grant Owner (K2) | Project members API (K1); `listed` (K3) |
| GitLab, project in a personal namespace | B: statement signed by the namespace owner, or by another member with the Owner role | The namespace owner and any other project Owner | The owner from the project object (K8), since older projects show that owner as Maintainer in the member list (K9); other Owners from the members API (K1) |
| No forge behind the repository | None | Nobody | The org cannot be signed |

Why these and not others: on GitHub, write access can set Actions variables
and maintain can edit topics and the description (F5), so none of those can
be an anchor (T7). A custom property value is admin-only to write and open to
every reader. On GitLab, group variables are Owner-only to read as well as to
write (K4), so a member's Mac could not obtain a voucher kept there, and G56
needs every upgrading Mac to obtain it. A signed statement checked against
the member list has both properties, if K1 holds for read-only members.

How a Mac reads a voucher:

- **Form A.** `voucher()` is read after the fetch, every time, never from a
  cache. It returns `ms1.<pos>.<D>`. The log at the tip is the org's if its
  entry at `pos` has digest `D`. If the tip's log does not have that entry,
  the tip is not the genuine log: the Mac holds and waits for the genuine
  log to come back (5.6), and nothing at the tip is used.
- **Form B.** The Mac first reads the set of repo admins: the owner from the
  repository object, and on GitLab the members at Owner level. An entry is
  covered when one of these holds. It is a `root`, `reclaim` or `reroot`
  whose author is in that set, with its signing key `listed` on the author.
  Or it is a `reroot` that carries the countersignature of an account in
  that set, made with a key `listed` on that account (4.3). Or a
  statement in `_log/v/` at or after its position verifies, names an entry
  of this log, and is signed by an account of that set with a `listed` key.
  Or a voucher this Mac saved covers it. The Mac opens only the statements
  whose file name carries an account of the set, so a flood of statements
  costs no forge call.
- A voucher covers the log up to its position. The root needs a voucher at
  any position. A `reclaim` or `reroot` entry needs a voucher at its own
  position or later (G50). A Mac that starts from the root starts at the
  newest `root`, `reclaim` or `reroot` entry at or below the voucher's
  position, having checked the
  digest chain from that entry up to the vouched one (8.7).
- A Mac that verified a voucher keeps it in saved trust and does not ask
  again for the entries it covered. That is how the verdict stops depending
  on when a Mac looks: a Mac that relied on it keeps its state, a Mac that
  could not rely on it holds, and neither ever undoes it (G50).
- `unreadable` or could not check: the Mac holds and says it needs an anchor
  from a person, or tries again, as T5 says. Its upgrade is not used up.

A `reclaim` entry gets one of three verdicts (R26), and a `reroot` gets the
same three. For a `reroot` that carries a countersignature, read "its
author" below as the account that countersigned:

| The Mac finds | Verdict |
|---|---|
| A voucher that covers the entry | Applied |
| A definite no. Form A: the value read after the fetch does not cover it. Form B: the entry's signing key is not on its author's account, and nothing else covers it. | Stray. Nothing holds, and the next publisher writes over it (5.2). A reclaim no repo admin vouched for is never accepted (G50). |
| It cannot tell. Form B: the signing key is on the author's account, the author is not a repo admin now, and nothing else covers it. | Every Mac that had not accepted it holds (`reclaim-cannot-tell`). |

In form B the verdict must not turn on a file anyone can delete, or on a key
its owner later retires (R32). So a reclaim is its own statement, and a Mac
whose key stands behind a voucher vouches again with its new key before the
old one leaves the forge (8.5).

The third case clears for everyone when a current repo admin vouches again
(T6). Until then no Mac accepts the entry and no Mac undoes it by itself. A
Mac whose user is an org owner or admin in the state before the reclaim asks
that person at a terminal, once per signer, whether to go on waiting or to
treat the entry as forged; the answer is remembered, so the same signer
cannot make the Mac ask again. If the person says forged, the Mac's
guardian removes the entry, and whatever chains after it, in a commit of
its own: every unit is held, so nothing else would be published. If the entry then comes back, because a Mac
that had accepted it restored it, the Mac does not write over it a second
time: it holds for competing histories and tells its user (7.6). A re-root
that cannot be told is handled the same way.

### 6.3 How anchors rotate

| Anchor | Rotation |
|---|---|
| A Mac's signing key | New key added under the old one, or registered against the forge listing (4.6, 8.5). No other Mac is asked anything (G48). |
| An org owner's standing | A re-root gives its author's own keys `root` basis under a repo admin's voucher, so they no longer rest on whoever named that person (4.3, 8.4). |
| An invitation anchor | Expires (default 7 days). A new one can be issued at any time. Never reused across accounts. |
| The voucher | Any current repo admin can vouch again, at the same position or a later one. Vouching at a later position is the "move the root anchor forward" that O2 invites: a Mac starting from the root then refuses any log that lacks that later entry (8.14). In form B, when the admin behind a statement leaves, another admin signs a new one; until then, Macs that had not relied on it hold (T6). Form A outlives its writer. |
| Saved trust | Never replaced silently. Only a deliberate discard, then a new anchor (G45). |
| The org's home | Unchanged by a rename or transfer of the repository, as long as the forge keeps the repository id (to be proven, 6.4). Moving an org to another repository is not designed here (11). |

### 6.4 Forge facts this design rests on

Every fact below is something an anchor or a live check rests on. R5 requires
each to be proven with real accounts on both forges and in each ownership
shape before any org converts: a write-role account must be refused and a
repo admin allowed. "Docs" gives what the forge's own documentation says
today. "To prove" marks what the documentation does not state.

| # | Fact | Docs | Status |
|---|---|---|---|
| F1 | GitHub: only repository admins (and holders of the "edit custom property values" permission) can set a repository's custom property values | "Repository admins and other users with the repository-level 'edit custom property values' fine-grained permission can use this endpoint." [REST, custom property values](https://docs.github.com/en/rest/repos/custom-properties#create-or-update-custom-property-values-for-a-repository); [repository roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization) | Stated. Prove that write and maintain are refused, and audit custom roles that carry the permission. |
| F2 | GitHub: read access can read those values | "Users with read access to the repository can use this endpoint." [REST, get values](https://docs.github.com/en/rest/repos/custom-properties#get-all-custom-property-values-for-a-repository) | Stated |
| F3 | GitHub: a property is defined by an organization admin; its values are editable by organization actors by default, and by repository actors only if the definition says so | [REST, organization custom properties](https://docs.github.com/en/rest/orgs/custom-properties#create-or-update-a-custom-property-for-an-organization); [managing custom properties](https://docs.github.com/en/organizations/managing-organization-settings/managing-custom-properties-for-repositories-in-your-organization#adding-custom-properties-on-github) | Stated |
| F4 | GitHub: a value holds up to 75 printable ASCII characters except the double quote; the voucher value needs at most 58 | "This value cannot exceed 75 characters in length." [allowed characters](https://docs.github.com/en/organizations/managing-organization-settings/managing-custom-properties-for-repositories-in-your-organization#allowed-characters) | Stated |
| F5 | GitHub: write can manage Actions variables; maintain can edit topics and the description | [repository roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization) | Stated. Reason they are not anchors. |
| F6 | GitHub: a repository owned by a person has an owner and collaborators; collaborators cannot be read-only and cannot administer | "Collaborators can't have read-only access to repositories owned by a personal account." [permission levels](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-user-account-settings/permission-levels-for-a-personal-account-repository) | Stated |
| F7 | GitHub: anyone can list an account's SSH signing keys; adding one needs `write:ssh_signing_key`, deleting one `admin:ssh_signing_key` | "This operation is accessible by anyone." [REST, SSH signing keys](https://docs.github.com/en/rest/users/ssh-signing-keys#list-ssh-signing-keys-for-a-user) | Stated |
| F8 | GitHub: an account has a durable numeric id and can be fetched by it | "takes their durable user ID instead of their login, which can change over time" [REST, get a user using their ID](https://docs.github.com/en/rest/users/users#get-a-user-using-their-id) | Stated |
| F9 | GitHub: a username given up by a rename can be claimed by anyone | "your old username becomes available for anyone else to claim" [changing your username](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-user-account-settings/changing-your-github-username) | Stated |
| F10 | GitHub: who may read another account's permission on a repository | Listing collaborators needs "write, maintain, or admin privileges" [REST, collaborators](https://docs.github.com/en/rest/collaborators/collaborators#list-repository-collaborators). The single-user permission endpoint states no requirement. | To prove. The design assumes a read-only member cannot (C6, L13). Only the shape where the property cannot be defined depends on it (6.2). |
| F11 | GitHub: the repository activity list gives actor, before, after, ref, time and type (push, force push, branch deletion) | [REST, list repository activities](https://docs.github.com/en/rest/repos/repos#list-repository-activities) | Fields stated. Read access and retention: to prove. Used only to name a publisher (7.8). |
| F12 | GitHub: deleting an app's grant deletes every token the app holds for that user; the app-side endpoints need the client secret | "Deleting an application's grant will also delete all OAuth tokens associated with the application for the user." [REST, OAuth applications](https://docs.github.com/en/rest/apps/oauth-applications#delete-an-app-authorization) | Stated for the API. Prove that the user's own "Revoke" does the same (8.5). |
| F13 | GitHub: the repository object carries a numeric id and the owner's id and type | [REST, get a repository](https://docs.github.com/en/rest/repos/repos#get-a-repository) | Stated. Stability across rename and transfer: to prove. |
| F14 | GitHub: custom properties exist for organization-owned repositories; plan limits | [managing custom properties](https://docs.github.com/en/organizations/managing-organization-settings/managing-custom-properties-for-repositories-in-your-organization) | Plans and private repositories: to prove. |
| K1 | GitLab: the project members API returns each member's access level, inherited members included; 50 is Owner | "including inherited members, invited users, and permissions through ancestor groups" [project members API](https://docs.gitlab.com/api/project_members/#list-all-members-of-a-project) | Fields stated. That a Guest or Reporter may call it: to prove. This is what G56 rests on for GitLab. |
| K2 | GitLab: a Maintainer can assign roles up to Maintainer only; removing an Owner needs Owner | "Maintainer (`40`), if you have the Maintainer role on the project." [which roles you can assign](https://docs.gitlab.com/user/project/members/#which-roles-you-can-assign) | Stated |
| K3 | GitLab: anyone can list an account's SSH keys by numeric id; a key can be added for signing only | "This endpoint does not require authentication." [user SSH keys API](https://docs.gitlab.com/api/user_keys/#list-all-ssh-keys-for-a-user); `usage_type` of `signing` on [add an SSH key](https://docs.gitlab.com/api/user_keys/#add-an-ssh-key); [signing commits with SSH keys](https://docs.gitlab.com/user/project/repository/signed_commits/ssh/) | Stated. Whether the list shows the usage type, and the token scope to add a key: to prove. |
| K4 | GitLab: group variables can be read and written only by a group Owner | "You must have the Owner role for the group." [group-level variables API](https://docs.gitlab.com/api/group_level_variables/) | Stated. Reason they are not the voucher. |
| K5 | GitLab: `GET /users/:id` returns the numeric id and the current username; a path given up by a rename can be claimed | [users API](https://docs.gitlab.com/api/users/#retrieve-a-single-user); "as long as the original path is not claimed by another group, user, or project" [repository path changes](https://docs.gitlab.com/user/project/repository/#repository-path-changes) | Stated in part. Permanence of the id: to prove. |
| K6 | GitLab: push events carry author, ref, from and to commits; events older than 3 years are removed; large pushes collapse into one event without detail | "GitLab removes user activity events older than 3 years" [event time period limit](https://docs.gitlab.com/user/profile/contributions_calendar/#event-time-period-limit); [events API](https://docs.gitlab.com/api/events/) | Stated. Who may read project events: to prove. Used only to name a publisher. |
| K7 | GitLab: revoking an authorized application revokes its tokens for that user | "When you revoke an application, GitLab revokes your tokens for the application" [OAuth provider](https://docs.gitlab.com/integration/oauth_provider/#revoke-an-application-with-fine-grained-permissions) | Stated for one case. Prove in general. |
| K8 | GitLab: the project object carries a numeric id and the namespace kind (user or group) | [projects API](https://docs.gitlab.com/api/projects/#retrieve-a-project) | Stated. Stability across rename and transfer: to prove. |
| K9 | GitLab: on older projects in a personal namespace the namespace owner is shown as Maintainer in the member list while holding the Owner's permissions | [members of a project](https://docs.gitlab.com/user/project/members/) | Raised by the security advisor from GitLab's members documentation. To prove. The design takes that owner from the project object (K8). |
| F15 | GitHub: what revoking the product's authorization does to the SSH signing keys the product registered | Not stated on [OAuth applications](https://docs.github.com/en/rest/apps/oauth-applications#delete-an-app-authorization) | To prove. If the keys are deleted, every Mac of that person loses its listing at once (8.5). |
| K10 | GitLab: the same question for a revoked application | Not stated on [OAuth provider](https://docs.gitlab.com/integration/oauth_provider/) | To prove. |
| F16 | GitHub and GitLab serve a partial clone without file contents | [git partial clone](https://git-scm.com/docs/partial-clone) | To prove on both. If one does not, the clone is full (4.5). |
| F17 | GitHub and GitLab: the key list gives each key's title | [GitHub SSH signing keys](https://docs.github.com/en/rest/users/ssh-signing-keys#list-ssh-signing-keys-for-a-user); [GitLab user SSH keys](https://docs.gitlab.com/api/user_keys/#list-all-ssh-keys-for-a-user) | To prove. Used to tell the product's keys at conversion (8.6). |

One note for whoever compares designs: the threat model (C2) says GitLab
project variables can be written at Maintainer. GitLab's permissions page
today lists "Manage project CI/CD variables" under Owner only
([project CI/CD](https://docs.gitlab.com/user/permissions/#project-cicd)).
This design uses no CI/CD variable on either forge, so it does not depend on
which is right.

## 7. Writing and repair

### 7.1 Intents, the workspace and signing

A change enters as an **intent**: a named set of edits. An intent holds
authority operations, and for each unit it touches the exact files written
or deleted, each with the digest of the version it was based on. Intents
come from two places:

- **Product write paths.** Settings, roles, roster, keys and team code are
  saved through the product, which journals the intent directly.
- **The workspace.** Pack files and other content that people edit with any
  editor live in the workspace: a plain folder per line, outside the
  transport clone, with one subfolder per unit the Mac's user has authority
  over. It is not a git checkout, and a history a person keeps there means
  nothing.

Workspace rules:

- **Only accepted content is written into it.** The Mac writes a unit's
  subfolder from accepted state plus its own outbox, and records a base: the
  digest of every file it wrote there. Fetched content that was not accepted
  never reaches the workspace.
- **Capture.** On each sync, once nothing in a unit's subfolder has changed
  for 10 seconds, the paths whose bytes differ from the base (added,
  changed, deleted) are the change. Their bytes are copied into the journal
  as one intent per unit, each path with its base digest, and the base moves
  to the captured bytes. One intent per unit means a hold on one unit never
  keeps another unit's edits back (G57). Names on an ignore list built into
  the software (editor swap and backup files, `.DS_Store`) are skipped.
  Anything that is not a plain file, or whose path is outside the grammar
  (4.10), is never captured and is reported.
- **An accident is not a deletion (R25).** A subfolder or file that cannot
  be read is "could not check": nothing is captured and the Mac tries
  again. A subfolder that is missing, or a change that deletes more than
  half of a unit's files, is not captured until the person says yes in the
  product. No terminal is needed for that.
- **Refresh.** When accepted state or the outbox changes, a file whose bytes
  still equal its base is rewritten and its base updated. A file the person
  has edited since is left alone with its old base, so the capture that
  follows carries the old based-on digest and the conflict rule in 7.2
  applies to that file only.
- **No authority, no capture.** A unit the user has no authority over has no
  subfolder and is read through the accepted store. If the user loses
  authority while edits sit uncaptured or unpublished, the edits stay where
  they are, are named in status as not publishable with whom to ask, and
  are removed only by the person (G30, G58).

That is how a Mac signs only its own user's change (G29). What it signs is
accepted state plus intents, never a listing of a folder that fetch writes
to. Content a colleague published is in the base, so it is never a
difference and is never signed again as this user's, not even after a
rewrite dropped it from the repository. Junk that someone pushed never
reaches the workspace at all.

Before an intent is journaled the Mac checks, against accepted state, that
its user has authority over every unit it touches. If not, it is refused and
the user is told who can make the change (G30, L16). If a touched unit is
held, the intent waits whole and says what it waits on (G28, G31).

To sign, the Mac applies the intent to its accepted state plus its own
earlier unpublished entries, computes each unit's new content digest, builds
one entry and signs it. The author's own Mac acts on its outbox at once;
nobody else's does until the entry is published and accepted (G27, G62).

### 7.2 Publish and replay

1. Fetch and fold (section 5). The Mac only ever signs on top of entries it
   has folded.
2. Build one commit on the fetched tip: the touched unit folders rewritten in
   full from the new states, and the entry file written at the next position
   (over a stray file, if one sits there).
3. Push. The forge's ref update is the single point that orders two racing
   publishers (G17, G47).
4. If the push is refused because the ref moved: fetch, fold the new entries,
   then rebuild each outbox entry from its intent on the new state and sign
   again at the new position. The earlier signature never left the Mac. An
   edit to a file whose based-on digest still matches applies cleanly. An
   edit to a file a colleague changed is merged if the file type has a
   merger; otherwise that one intent stops and its author is asked, and
   nobody else is affected (G57).
5. If the outcome of the push is unknown: 7.7.

Chaining over an entry is not vouching for it. A Mac chains its entry after
the log's last entry, a waiting one included, and writes over a stray file.
Settlement is only what 5.3 says it is.

### 7.3 Put-back and settlement

The guardian runs after every fold, only on a Mac whose user has authority
over the thing repaired, with no person asked unless stated (G30, G38):

| It sees | It does |
|---|---|
| A unit folder at the tip whose content matches neither this Mac's head state for the unit nor the signed state of any later entry in the log for that unit | Commits its head state's content back. No log entry: the signed state did not change. |
| Stray files under `_log/` (org authority): junk after the log's end, files that are neither entries nor statements | Removes them. Voucher statements it has verified and that went missing are put back. |
| An entry at or below its head that is missing or differs from its pin | Restores it byte for byte (7.5). |
| An unsettled registration for which its Mac has recorded the forge's yes for every key of its set, on the registration's own account, when its user may edit that key record, this Mac's own key and role rest on nothing unsettled, and the account is neither paused nor blocked | Settles it as kept: publishes its position in `keeps`. It needs no new forge answer, and a later no does not change it. |
| An unsettled registration its Mac never applied, with `listed` = no, when its user may edit that key record and every entry that rests on it is signed with a key of its set | Publishes a rejection (5.3). |
| Any other unsettled registration that the forge does not list | Shows an eligible user what rests on it and takes keep or reject. Nothing else is rejected without a person. |
| A lapsed key of someone whose key record its user may edit, with `listed` = yes and the account neither paused nor blocked. A lapsed recovery key only when it is someone else's | Publishes `key.attest`. |
| An unsettled registration, or a lapsed key, on an account that is paused | Asks an eligible person before it keeps or attests anything, and rejects the registration on a no (8.5). |
| A unit held only by a waiting entry that this Mac never applied, where the forge says no for every key of the registrations it rests on, and its user has authority over the unit | Publishes an entry restating the unit's last accepted state. The registration stays unsettled; only the unit moves on, as with junk (G38). |
| A trailing run or review hold it cannot accept | Shows its user, or an agent acting for them, the change and what it replaces, and takes keep or put back (G46). Members are shown only that the unit is held and whom to ask. |
| A unit held because a disown changed its state (5.3), when its user has authority over the unit | Shows its user what differs between the state this Mac holds and the state the fold now has, and takes keep or put back. On the Mac of the person who disowned, this is part of the same report (8.5). |
| A unit whose head entry's own commit does not hold content with the digest it signed, and no Mac has put that content back | Tells its user that the signed content is not in the repository, and who signed the entry, since that person's Mac restores the content by itself while it still has it. Offers a put-back: an entry restating the last accepted state. Every Mac then moves to it (G41, R33). |
| A reclaim it cannot tell about, when its user is an org owner or admin in the state before it | Asks at a terminal (6.2). |

Whether a user may edit a key record is judged without the registration in
question (5.3, rule 1). So a Mac whose own key or role was taken away by an
entry that rests on a registration can still reject that registration. It
signs the rejection with that key, and its publish check allows exactly
this case. A Mac whose own key or role rests on an unsettled registration
publishes no settlement at all (5.3, rule 2).

The first row is what keeps honest guardians from undoing each other. Two
Macs can differ between accepted and held for the same unit (5.3), so a Mac
that holds must not treat the newer signed content as tampering. Content that
matches no signed state at all is put back by either; if they pick different
states, the Mac with the older one sees a signed later state at the tip and
leaves it.

The state a unit returns to is always the fold's own head for it. Nothing in
the unauthorized content is read to decide it (G38). Authorized entries that
landed meanwhile are untouched, because repair is a commit on top.

### 7.4 Racing guardians

Two Macs that repair the same thing push commits on the same tip. One push
wins. The other fetches, finds the unit already matches or the entry already
settled, and drops its repair. A keep and a put-back of the same change are
the same race: the first in the log settles it, and the loser's Mac tells its
user the change was already decided (G46, G47).

### 7.5 Restoring lost history

When the log at or below a Mac's head differs from its pin (5.6), and its
user holds a role:

1. Find the first position where the tip and the pin differ. The pin's
   entries from there to the Mac's head are the lost entries. What the tip
   holds from there on are the newcomers.
2. Sort the newcomers, judged from this Mac's state just before that
   position:
   - **Junk:** a file that is not an entry; one the fold would leave out of
     the log (5.2); a file whose payload bytes equal the lost entry's at
     that position, which is a copy in another encoding; a registration
     whose key the forge does not list, and whatever rests on it; a reclaim
     with a definite no; an entry whose author no longer holds, in this
     Mac's own accepted head state, the role or the key it was signed
     under, and whatever rests only on that entry (G17).
   - **Cannot say yet:** a registration whose listing could not be checked;
     a reclaim the Mac cannot tell about. The Mac holds and tries again.
   - **Competing:** an entry that applies; a registration the forge lists,
     and what rests on it; a vouched reclaim.
3. If any newcomer competes, stop, hold, notify (7.8), go to 7.6.
4. Otherwise, if the Mac's user has authority over every unit the lost
   entries touch (an admin or org owner always has), commit on top of the
   tip: the tip's log from that position replaced by the lost entries, byte
   for byte, and each unit folder this Mac loads and has authority over
   rewritten from its accepted state. If not, the Mac holds and says it is
   waiting for an admin's Mac (G30).

So junk alone can never force a person's decision: a fake registration or a
fake reclaim put in place of the newest entry is replaced without anyone
being asked. Neither can someone who was demoted or removed: an entry they
sign for the state before their demotion, put in its place, is junk to every
Mac that accepted the demotion. A Mac that never accepted it sees the two
compete and stops, so two Macs cannot undo each other. Entries by anyone
else on top of such an entry still compete (L6).

The lost entries come back with their original signatures. Nobody re-signs
them and nobody gains authorship (G29, G42). Two Macs that hold different
amounts restore in turn: the one with less restores first or second, and the
one with more then finds its head still missing and adds the rest; a Mac
whose entries are already a prefix of the tip has nothing to do.

### 7.6 Competing histories

Two histories compete when both hold an entry that applies after the same
state. Nothing chooses automatically. Every Mac on either side holds. The
owners are notified.

An org owner settles it through the ceremony (7.9). Their Mac shows both
histories from the fork: every entry, its author and time, and every unit
whose state the choice would replace. They may choose only a history that
folds cleanly from the fork state (which their Mac had accepted), in which
they are still an org owner at its head (G43), and which holds the vouched
entry wherever the voucher can be read. Without the last condition every Mac
that starts from the root would refuse the chosen history. Their Mac then
publishes, on the chosen history, a `resolve` entry naming the discarded
history's first position and head digest, and stores the discarded entries
under `_log/f/`.

Who follows a resolve entry (R22):

- A Mac on the chosen history: it is an ordinary applied entry.
- A Mac whose head is on the discarded history checks four things. The
  entries under `_log/f/` form a chain from the fork, each naming the digest
  of the one before, and its own head is one of them, so its accepted state
  is part of the recorded history again. The resolve's author is an org
  owner with a key in good standing **in this Mac's own accepted state**.
  The chosen history folds cleanly from the fork. The chosen history holds
  the vouched entry, where this Mac can read the voucher. Then it moves to
  the chosen history and tells its user that it moved, from which entry to
  which, and who decided. An org owner in that Mac's own state could have
  changed every unit to those contents anyway, so this gives nobody new
  power, and the Mac did not follow a rewrite on its own (G19).
- A Mac on the discarded history in which the resolver is not an org owner:
  it holds, and needs a new anchor. This is what remains of O12, and it is
  the L3 case.

### 7.7 Interruption

Every operation that signs or changes trust runs from a write-ahead journal
on the Mac: intent recorded, entry signed and saved, saved trust updated,
side effects on the forge done, commit pushed, outcome confirmed. On start
the Mac resumes the journal before anything else. The rules (G59):

- A signed entry is saved before it is pushed and is never signed again while
  its position and history are unchanged. After a crash the same bytes are
  pushed.
- **Unknown publish.** Fetch. If the entry is at its position in the tip's
  log, it landed. If another entry holds that position after the same
  history, the race was lost and the entry is rebuilt from its intent (7.2).
  If the Mac's head is not in the tip's log, it is lost history (7.5), and
  the entry is one of the lost entries, restored as it is.
- Edits a person made meanwhile are separate intents in the outbox, or still
  uncaptured in the workspace, and are kept.
- Forge side effects are idempotent and ordered so that stopping between any
  two steps leaves a state the next run can finish: register a key before
  publishing it; publish the removal of a key before deleting it from the
  forge; write the voucher before publishing what it vouches for.
- Saved trust changes by one atomic replace. Accepting an anchor, regaining
  trust and the upgrade are each exactly one such write, after all checks.

| Operation | If interrupted |
|---|---|
| Create an org | The saved root entry is published again unchanged. |
| Convert | Before the voucher is written: nothing happened, run again. After it, before the push lands: the same entry is pushed if the line has not moved; if it has, the voucher is withdrawn or replaced and the review starts over (8.6). |
| Reclaim | Before the voucher is written: nothing happened, run again. After it, before the push lands: the same entry is pushed if the line has not moved. If it has, the journal writes back the voucher value and the saved trust that were there before, and the reclaim starts over. |
| Re-root | As a reclaim. Before the voucher is in place: nothing happened, run again. After it, before the push lands: the same entry is pushed if the line has not moved. If it has, the journal writes back the voucher value that was there before, and the re-root is built and vouched again. |
| Trial copy | The trial root is pushed again, or the local trial is discarded; the live line is never touched. |
| Change keys | Forward only: the new key is registered, then published, then the old key is removed from the record, then from the forge. No step brings an old key back. A recovery key is held in memory only, until the entry it signed has landed. If the Mac stops first, or the entry loses a race after the key was erased, the person enters it again. The entries a report signs with the new Mac key are journaled and pushed with it. |
| Accept an anchor, regain from the root, upgrade | Nothing is saved until the single final write. A refusal deletes what was fetched. |
| Rename the org | One entry. Local records are keyed by org id, so there is nothing to fix up. |

### 7.8 Notices

Each Mac raises notices locally, from its own fold. Only a Mac whose user is
an owner of the unit, an admin or an org owner raises them; everyone else
sees the hold in status and whom to ask (G39, O9). Events: unauthorized
content or a stray entry, a hold for a departed author or a review hold, a
registration the forge denies, lost history, a restore that stopped, a
reclaim that is stray or cannot be told.

A notice names whoever published the change when the forge's push record can
say (F11, K6): the account whose push moved the ref onto the commit that
brought the change. When it cannot (out of reach, unreadable, automation, a
collapsed bulk event), the notice names the entry's claimed author or the
commit's, marked unverified (O10).

Repeats are limited per unit and reason: the first notice at once, then at
most one a day carrying a count, reset when the publisher or the reason
changes. Separately, every Mac compares its own user's key record with the
forge listing on each sync and tells that user about any key the forge does
not list (G39). It also tells them when a key joins their record from
another Mac, and when one of their keys is removed.

### 7.9 The ceremony

One function serves the four human-only decisions (accept an anchor, choose
between histories, reclaim, regain trust from the root) and, by choice, the
conversion, a re-root, a repo admin's vouching for someone else's
conversion or re-root, the decision on a reclaim or re-root that cannot be
told, and the discard of saved trust. It:

- runs only when standard input and output are a terminal, and reads the
  answer from the controlling terminal device, not from standard input;
- has no flag, environment variable, setting or stored answer;
- is not exposed through any agent tool, automation interface or app button;
- prints what is at stake, built by the caller from verified data, then a
  random code shown only there, and continues only when the person types the
  code back (G44).

It cannot tell a person from an agent that drives a real terminal (O4).

## 8. Flows

Every flow runs under sections 4 to 7. "Refuses" means nothing is written,
locally or to the repository, unless a step says otherwise.

### 8.1 Create an org

1. The founder names a repository. `repo()` must answer: a repository with no
   forge behind it is refused, because nothing could vouch for keys or root.
2. `whoami()`. If the founder's forge identity is not known yet, the org
   stays a local draft and nothing is published until it is.
3. The keystore makes this Mac's key and registers it on the founder's
   account, after checking `whoami()` is the expected account. The Mac
   also makes the founder's recovery key and lists its public half (8.5).
   If the forge refuses, creation goes on, says so, and repeats it on every run until
   `listed` is yes. Until then nobody can verify an invitation from the
   founder (T3) and form B cannot be produced.
4. Build the `root` entry: genesis, origin `create`, the founder as org owner
   and as owner of the first team (fresh uid), the founder's key and recovery key with
   `root` basis, the first state of the org unit and the team unit. The org unit
   carries the layout marker at the signed value (5.8).
5. Sign. Write saved trust and the journal in one step (T2).
6. Voucher. Form A: write the setting if the founder may. Form B: the root
   is its own statement if `is_admin(founder)`. If the founder cannot, creation still
   completes, names who can (6.2), and repeats it on every run. Until a
   voucher exists no Mac can start from the root; invitations still work.
7. Publish one commit with the content, the entry and any statement. The org
   is never published without its root entry.

Failure paths: a crash after step 5 republishes the same entry (7.7). A line
that already has content is refused.

### 8.2 Create a team, remove a team, rename the org

**Create.** An admin or org owner saves an intent with `team.create(uid,
name, owners)`, membership for its people, and the first content of
`teams/<name>/`. One entry carries the operation and the team unit's first
state, so the unit exists from that entry and is tied to it (G18). The
owners can sign for it from the next position. Refused: a name a listed team
already has, also under case folding; an author who is not an admin.

**Remove.** One entry with `team.remove(uid)`, whose commit deletes the
folder and restates the org unit if needed. Each Mac that applies it drops
the unit from its accepted store, uninstalls its pack and stops its code. A
later team of the same name gets a new uid; nothing signed for the old uid
can apply to it.

**Rename.** One entry with `org.rename` by an org owner. Saved trust is keyed
by org id and survives, interrupted or not.

### 8.3 Add and remove members

**Invite** (admin or org owner, on a Mac with accepted state and no hold on
the org unit; otherwise refused):

1. Resolve the invited username to an account id, live, and show it.
2. Publish `person.add(account, teams)`. Grant forge read access where the
   product manages it.
3. Build the anchor (4.8) for that account id from this Mac's base, its
   accepted head, its unsettled registrations and its holds, with an expiry.
   Sign it, seal it, hand it to the relay.

**Join** (the invited person's Mac):

1. Refuse if this Mac holds saved trust for the org, damaged included, until
   the user discards it on purpose. Refuse if a tombstone names another org
   for the same home (G45).
2. `whoami()` must equal the anchor's `for`. Refuse if expired.
3. Verify the anchor's signature. `listed(issuer, key)` must be yes. The
   issuer must be an admin or org owner, with that key in their record, in
   the authority state the anchor carries. Could not check: stop, keep
   nothing, try later.
4. Fetch the line. `repo()` must report the home's repository id. The tip's
   log must hold the anchor's head entry at its position. Fold from the
   anchor's base to its head, taking the issuer's stances as given.
   The result must be the state the anchor carries. The Mac then keeps those
   stances only for records the issuer may edit, and asks the forge
   about the rest (4.8).
5. If the voucher can be obtained: check the tip's log against it and walk
   from the root as in 8.7, steps 3 and 4, up to the anchor's head. Refuse
   an anchor whose entries are not in that log, or whose state differs from
   the walk's by more than the entries the walk left waiting. If the voucher is absent or unreadable, go on with the anchor
   alone. The anchor is used either way, because only it says how new the
   starting state is.
6. Ceremony: the org name and home, the issuer's forge username and id as
   the forge reports them now, the head's position and time, who holds each
   role. The person types the code.
7. Write saved trust at the anchor's head, with its base. Only now is shared
   data read:
   sync forward from the head.
8. Make an encryption key and this Mac's signing key, register the signing
   key, and send the join response `{org, account, encryption key}`, signed
   with that key (namespace `mattstack-org-join-v1`), through the relay.

Any refusal deletes what was fetched and leaves nothing behind.

**Confirm.** The admin's Mac verifies the response's signature and
`listed(joiner, key)`, the admin confirms, and one entry sets
`person.enckey` and re-encrypts the secrets the joiner should read. The
relay cannot swap the encryption key, because it cannot sign as the joiner.

**Change teams.** `person.teams` by an admin or org owner. A team owner's
attempt is refused when saved, and rejected by every Mac if forced (G5).

**Remove a person.** The revocation routine (8.4). An admin's attempt to
remove an org owner is refused (4.4).

### 8.4 Add and remove owners; the revocation routine

Naming: `team.owners` and `role.admin` by an admin or org owner;
`role.orgowner` by an org owner only. A promotion to org owner attests the
person's keys in the same entry, after `listed` is yes for each, or leaves
them to be attested later (4.6). The recovery key is one of those keys. A
newly named role holder's Mac registers its own key with nobody's help, and
sets their recovery key once that key is settled (8.5). People who hold a role and have no usable key,
or no recovery key, are listed in status, not blocked.

Nobody lowers their own role with their own key: the fold refuses it (4.4).
A person who steps down asks someone who may make that change. The last org
owner hands over, as below.

**The revocation routine** runs for a removal, a demotion, and a key removed
by someone else. It first tests the change (5.3):

- Would it leave the revoker's own signing key or recovery key removed or
  lapsed? Then the fold refuses it as a change (4.4).
- Does the revoker's role or key rest on something that a Mac key of the
  person signed since the newest `root`, `reclaim` or `reroot`? Then the
  change is valid and not final: that person's recovery key could withdraw
  it, and the revoker's role with it.

In either case the routine builds a re-root where the revoker is an org
owner (below), and otherwise names who can make the change: an org owner,
or anyone else with the authority whose standing does not rest on that
person. In every other case the change is final as it lands. The routine
produces one entry (G35):

1. Work out which keys the change removes or lets lapse: the person's own,
   and every key that chains through them (4.6). A removal by someone else
   always cascades.
2. For each of those that belongs to someone else: `listed`. Yes, the
   revoker may edit that record, and the revoker's signing key is outside
   the removed chain: `key.attest` in the same entry. Otherwise the key is
   removed or lapses, its owner is told on their Mac, and that Mac registers
   a new key or an eligible guardian attests it later (7.3). If the forge
   cannot be asked, the routine says so and offers to wait.
3. List each unit whose trailing run's newest entry was signed with a key
   from step 1 that is not re-attested. Show the revoker each one and what
   changed in it since the state before the run. The revoker picks keep
   (the entry restates the unit's current state under the revoker's name) or
   put back (the entry restates the state before the run).
4. For a removal: re-encrypt secrets without the person.
5. Sign everything as one entry. If a touched unit is held for another
   reason, the whole intent waits (G31).
6. Remove the person's forge access where the product manages it.

If a colleague's entry lands first, the Mac recomputes steps 1 to 3. If the
person slipped in a new change meanwhile, the removal still lands at once,
without restating that unit, and the fold puts the unit on review hold
(5.3) until the revoker has seen it. Nothing is vouched for unseen.

**Handover, and how it becomes final.** An org owner who leaves hands over
in three steps. The third makes it final.

1. They name the successor an org owner. The successor's Mac key is
   attested in that entry, or registers and is kept, and the successor's Mac
   sets their recovery key (8.5).
2. The successor's Mac builds a `reroot` entry (4.3). It settles every
   unsettled registration first, in an entry of its own. The re-root names
   the successor's own Mac keys and recovery key, after `listed` is yes for
   each, and carries the removal or demotion of the person leaving, through
   the routine above: other people's keys that the leaver vouched for are
   attested where the forge lists them and removed where it does not (G34,
   R21).
3. A repo admin vouches, through the ceremony. A successor who is a repo
   admin does it in the same step: in form A the setting is written at the
   entry's position, in form B the entry is its own statement. Otherwise
   the Mac produces a request that carries the whole entry. A repo admin
   opens it at a terminal on their own Mac. That Mac checks the entry's
   signature, asks the forge about every key the entry names for its author
   and refuses on a no (R17), shows the org's name and home, who holds each
   role after the entry and who loses one, and takes the typed code. Then it
   writes the setting or returns the countersignature. Only then is the
   entry published (G50). If the log moved meanwhile, the entry is built
   and vouched again (7.7).

Afterwards the successor holds a Mac key and a recovery key with `root`
basis and needs nobody else. The leaver's recovery key cannot bring them
back: the re-root is now the newest root, and no disown reaches past it
(5.3). Until the third step nothing is published, and the leaver is still
an org owner.

The same entry serves whenever an org owner must stand on their own: before
removing a person whose key vouched for them, when their recovery key has
lapsed and nobody else may attest it (4.6), or ahead of time, with no change
of roles in it. A Mac whose account cannot read the voucher holds at a
re-root as at a reclaim, and needs a new anchor (L8).

### 8.5 Rotate keys

All of these first check `whoami()` against the account the Mac expects, and
write nothing if it differs. A key the product registers on the forge gets a
title that starts with `mattstack-org:`, or `mattstack-org-recovery:` for a
recovery key, so that the product's keys can be told from the person's other
keys (8.6).

**The recovery key.** A Mac makes one when its user holds a role and their
record has none: at creation (8.1), for the converter at a conversion (8.6),
for the reclaimer at a reclaim (8.8), for the author of a re-root whose
record has none (8.4), once a first key is settled, and at the next run of
a Mac whose user was recorded without one. The Mac shows the private half
once, as text and as a QR code, and says what it is: the only way back when
every Mac is lost. The person prints it or puts it in a password manager,
then types part of it back. The Mac lists the public half on the forge
account, confirms `listed`, and publishes `recovery.set` signed with its own
key, or records it in the root, reclaim or re-root entry it is building. Then it
erases the private half. If the person stops before typing it back, nothing
is published and the Mac asks again at its next run.

To use it, the person enters it on a Mac. The Mac checks that its public
half is the recovery key on their record, signs its entry, publishes it and
erases the key once the entry has landed. Until then the key is held in
memory only (7.7). The same steps replace it, for a person who thinks it was
seen or wants a fresh one: the Mac makes a new key, lists it, and publishes
`recovery.set` signed with the old one. A person who lost the code and still
has a Mac asks someone who may edit their record to remove the old one, and
their Mac then makes a new one. A sole org owner has nobody to ask (10.2).

**A new Mac, or a first key.** The Mac is anchored first (8.7). It makes its
key, registers it on the forge account and confirms `listed`. Then:

- **With the recovery key at hand.** The person enters it. One entry signed
  with the recovery key carries `key.add(new, proof)`. The key is on the
  record at once and nothing waits.
- **Otherwise.** The Mac publishes a registration: `key.add` for its own
  user, labelled with the Mac's name and signed with the new key (5.3).
  Macs that see the key listed apply what it signs. It is settled by the first keep (5.3), which
  comes unattended from the person's other Mac, or from an admin's or org
  owner's Mac within G7, once that Mac has recorded the forge's yes (7.3).
  Once it is kept, the Mac sets the person's recovery key if they have
  none.

The person's other Macs tell them that a key joined their record from
another Mac.

**A reset on the same Mac.** The Mac still holds the old key. Entry 1,
signed with the old key: `key.add(new, proof)`. Entry 2, signed with the new
key: `key.remove(old)` without cascade, a restatement of each unit whose
trailing run is this person's, and `key.attest` for each key of someone else
that the old key vouched for, after `listed` is yes. Then the old key is
deleted from the forge and from the keychain. The person's work now rests on
the new key, so no Mac sees a departed author, and nobody was asked.
Interrupted, the journal continues forward and never restores the old key
(7.7).

**A lost Mac, from another Mac of theirs.** One entry signed with the
surviving key:

- `key.remove` with cascade that names the lost Mac's key, even when that
  key is already removed, so that a key which spared itself in an earlier
  cascade is still caught (4.6). The person is shown every key on their
  record with its label, when it joined, which key added it and when it
  last signed. Every key that joined after the day they last had the lost
  Mac is preselected, and each key they do not recognise is removed the
  same way. Every key that chains through a removed key goes with it; a
  Mac that loses its key this way registers a new one by itself.
- The recovery key is shown with them: when it was set, and by which key.
  No cascade from this report reaches it (4.6). If the person does not
  recognise it, because the lost Mac set it in a slot that was empty, this
  Mac cannot remove it, and says who can: an admin or org owner within G7,
  or, for a sole owner, a reclaim (8.8).
- What the lost key signed since the person last had the Mac is listed,
  with what rests on it: people and keys it added, roles it gave, units it
  changed. This report undoes none of that. The person can undo all of it
  at once by entering their recovery key, which disowns the lost key from
  the first entry they did not sign, as in the flow with no other Mac
  below. Or they undo single changes by hand.
- `key.freeze(on)` for the person's account. Signed with the person's own
  key, it is a pause (4.6).
- For each unit whose trailing run was last signed with a removed key, the
  person's keep or put back, shown as in 8.4.
- `key.attest` for other people's keys that a removed key vouched for,
  after `listed` is yes, when the signing key is outside the removed chain.
  Otherwise those keys are removed and their Macs register again.

The Mac then deletes the removed keys from the forge account and tells the
person how to end the lost Mac's sign-in: revoke the product's authorization
in the forge's settings, which ends every token under it (F12, K7). It keeps
saying so until its own token, issued before the report, is refused by the
forge. That refusal is the forge showing the sign-in gone. Then it signs in
again, lists its own key on the forge again if the forge removed it with the
authorization (F15, K10), and publishes `key.freeze(off)`.

While the account is paused, no Mac settles a registration or attests a key
for it unattended. This Mac asks its user about every registration on their
account, keeps it on a yes and rejects it on a no. So a key that the lost
Mac registers on the forge with its still-living sign-in is never settled
as kept, and is rejected as soon as the person sees it. Until the sign-in is
ended, though, what such a key signs is applied wherever the forge lists it:
that is the window G37 states. Nothing such a key signs can stop the
rejection. It is judged with that registration left out, so a key it
removed, or a role it took away, still counts (5.3). If the forge does remove the
product's keys with the authorization, the person is told before they
revoke: every Mac of theirs must sign in again, and until it has, colleagues'
Macs may hold that person's newest changes (5.3). Those holds clear by
themselves.

**A lost Mac, with no other Mac.** The person needs their recovery key
(G37, R38). The order matters, because the lost Mac's sign-in can otherwise
go on registering keys:

1. In the forge's settings, the person revokes the product's authorization.
   That ends the lost Mac's sign-in before anything else. The software says
   exactly where, and does not go on until the person confirms it. Where the
   forge removes the product's keys with the authorization, the new Mac also
   checks that the lost key is no longer listed.
2. Sign in on the new Mac. Make and register a key.
3. Regain trust: from a person, or from the root for a recorded owner or
   admin (8.7).
4. The Mac lists what the lost key signed, newest first, with what rests on
   each entry. The person marks the first entry they did not sign. With
   none marked, nothing is disowned. A key on the record that the person
   does not recognise is treated the same way, from the first entry it
   signed: someone else's guardian may have kept a key that the lost Mac
   registered.
5. Enter the recovery key. Entry 1, signed with it:
   - `key.disown(key, from)` for each key the person marked an entry for.
     Everything the lost key signed from there on is withdrawn, with the
     helpers it named and the keys it added (5.3). Whatever was done to the
     person's role, keys or recovery key on the strength of it is gone
     before this entry is judged, so nothing the lost key did can stop it;
   - `key.add(new, proof)`, which puts the new Mac's key under the recovery
     key;
   - `key.remove` naming every other Mac key on the record, apart from keys
     that an unsettled registration brought in, which entry 2 deals with;
   - `key.freeze(on)`. Signed with a key of the account, it is a pause
     (4.6).
6. Entry 2, signed with the new key and pushed with entry 1, is the rest of
   the report as from another Mac: `rejects` for every unsettled
   registration on the account that the person does not recognise, with
   the units that must be restated; the person's keep or put back for each
   unit that the disown holds, or whose trailing run was last signed with a
   removed key; and `key.attest` for other people's keys that a removed key
   vouched for, after `listed` is yes.
7. The Mac erases the recovery key and offers to replace it.

The pause stays until the person lifts it, or someone else who may edit
their record does so for them (4.6). No Mac lifts it unattended. This Mac
has no older token to see refused, so nothing can show it that the sign-in
is gone. While the
pause stands, no Mac keeps a registration on the account unattended. This
Mac asks the person about each one, keeps it on a yes and rejects it on a
no. It says at every run that the account is paused and why, and publishes
`key.freeze(off)` when the person states that the authorization is revoked.
Where the forge removes the product's keys with the authorization (F15,
K10), it also requires that the lost key is no longer listed.

A sole org owner needs nobody for this (G49). A key that the lost Mac
registered in the meantime can do nothing that entry 2's rejection does not
remove (5.3).

**A lost Mac and a lost recovery key.** Signing in alone no longer brings
signing power back (G37, as R38 changed it). Where someone else may edit the
person's record, they act for them, as below. A sole org owner or admin
reclaims the org (8.8). R44 lets them, because nobody else on record could
repair their keys.

**By an admin or org owner for someone else** (within G7). `key.remove`,
with cascade as the fold requires, and `key.freeze(on)`, through the
revocation routine (8.4). If the person has lost their recovery key too, or
does not recognise the one on record, the same entry removes it. What the
lost key signed is not undone by this: only the person's recovery key
disowns it. Where the lost key is one that the helper's own keys rest on,
the routine's test stops the change (8.4). Then the person uses their code,
another org owner acts, or the helper re-roots first. The helper can block
the account meanwhile. Signed by
someone else, the freeze is a block: a registration made on that account
before it is lifted is rejected from the start (4.6). The lost Mac's sign-in
can only be ended by its owner, so the owner's Macs carry the instruction,
and the first of them to see its old token refused publishes
`key.freeze(off)`. A person who still holds their recovery key needs no
lift: adding a key under it is not a registration. If the person has
neither a Mac nor the code, the admin turns the freeze off once the person
says the sign-in is ended, and the person's new Mac registers a key and
sets a new recovery key. The admin is also offered the complete stop:
suspend the person's roles until then. Without a role, a registration fails
on every Mac (4.4).

**Remove every key the product registered.** The Mac deletes from the forge
only keys that are in its own registry of keys it registered. Keys the person
added themselves are untouched. A recovery key stays valid in the log when
its listing is removed: the forge is asked about it only when it is set or
attested.

**A key that stands behind a voucher.** In a form B shape, a repo admin's
key may be what vouches for the root or a reclaim (4.7). Before such a key
leaves the forge, in a reset, a lost Mac report or the removal of every
key, the Mac publishes a statement for the same position signed with a key
that stays, while the old one is still listed where it can be. Otherwise
Macs that come later could no longer verify the voucher (R32).

### 8.6 Convert an existing unsigned org

Run by an admin or org owner, on the live data only, through the ceremony.
There is no flag that answers it and no trial copy path.

1. Refuse unless `whoami()` is the expected account and `listed(converter,
   this Mac's key)` is yes.
2. Fetch. Record the tip commit and list every path in its tree. A listing
   that fails to read stops the conversion.
3. Show who holds each role in the unsigned data and who last changed that
   (from the history and, where it can say, the push record; marked
   unverified otherwise). Then, for each unit, the files about to be signed
   and who last changed each. This review is the only defense against
   tampering done before signing existed (L11).
4. Build the `root` entry: genesis, origin `convert`, the authority state
   with fresh team uids, and for every org owner, admin and team owner the
   keys that are `listed` on that person's account now and carry the
   product's title prefix (G9). A person's other signing keys are not
   recorded. The converter's recovery key is made in this ceremony and
   recorded. Nobody else's is: a key that is merely listed under the
   recovery title says nothing about who holds its other half. Unit states are computed with the layout marker raised (5.8).
5. Show who is not ready. A role holder with no such key has not yet run a
   release that knows signing, on any Mac; they register a key later (8.5).
   A role holder recorded with a key and no recovery key gets one from
   their own Mac at its next run (4.6).
   Nothing can tell which release a member's Mac runs, and nothing enforces
   a minimum release, so the converter is told plainly: a Mac on a release
   from before v2.22.0 will go on reading the line as unsigned data, and
   every Mac should be updated first (5.8).
6. The person confirms by typing the code.
7. Check again that the tip is the recorded commit and the path list is
   identical. A file added during the review stops it.
8. Sign. Write saved trust and the journal (T2).
9. Put the voucher in place first (G53). Form A: write the setting. Form B:
   nothing more if `is_admin(converter)`, since the root is then its own
   statement (4.7). A converter who cannot is
   stopped here, before anything is published, and is told who can (6.2)
   and given a request that carries the whole root entry. A repo admin
   opens it at a terminal on their own Mac. That Mac checks the entry's
   signature, and asks the forge about every key the root records, the
   converter's included, refusing on a no (R17). It shows the org's
   name and home, who holds each role in the entry and how many files each
   unit has, and takes the typed code. Then it writes the setting or signs
   the statement. The conversion resumes when `voucher()` returns it, or
   when the imported statement verifies. A converter's Mac that vouches for
   itself makes the same check of every recorded key first.
10. Publish one commit on the recorded tip: the entry, any statement, the
    raised layout marker, and the removal of the files the authority state
    replaces. A file already at position 0 that no voucher covers is
    replaced, with everything else under `_log/`, so a fake root cannot
    block the real conversion (L7). If the line has moved, the publish
    fails. Undo: withdraw the
    voucher (form A: clear the setting; form B: the statement was never
    published), discard the entry and the saved trust from step 8, and start
    again from step 2.
11. Other Macs upgrade (8.7). Macs on pre-signing releases that check the
    layout marker stop syncing (5.8).

Between steps 9 and 10, with form A, Macs see a voucher for a log that is not
there yet. They hold for those seconds; nothing is treated as unauthorized
(8.7, upgrade step 3).

### 8.7 A Mac gains or regains trust

**With saved trust.** Nothing to do. Every anchor is refused (G45).

**From a person (T3, T4).** As Join in 8.3, steps 1 to 7. For an existing
member the admin issues the anchor without changing the roster.

**From the root (T4).** For the Mac that has nobody to ask.

1. A terminal, and no saved trust (or a deliberate discard).
2. `voucher()`. Absent, unreadable, or a shape without one: refuse, say why,
   and point to an anchor from a person (O6).
3. Fetch. The tip's log must hold the vouched entry. Find the newest `root`,
   `reclaim` or `reroot` entry at or below the voucher's position, and check the
   digest chain from it up to the vouched entry. Start from the authority
   state and unit states that entry carries, and fold forward to the tip
   under section 5. Nothing older is needed, so people who left before a
   reclaim cannot stop the walk (C11).
4. Unsettled registrations do not stop the walk either. Each is checked
   against the forge now. Where the forge lists a key of the set, what rests
   on it is applied. Where it does not, those entries wait, and the units
   they change start held.
5. The account from `whoami()` must be an org owner or admin in the state
   reached. Otherwise refuse and point to an anchor from a person.
6. Ceremony. Shown before the question: the entry the walk started from
   (root, reclaim or re-root, its position, who signed it, when), the voucher (form,
   position, who is behind it), who holds each role in the state reached,
   when each unit last changed and by whom, any unit that would start held,
   and a statement that the root proves this history is the org's, not that
   it is current (O2). Also shown: each unsettled registration of the
   signed-in account, with its key, its date, whether the forge lists it,
   how many entries rest on it and which units they changed.
7. Write saved trust. If the Mac has no usable key, continue with 8.5: with
   the recovery key, or as a first key. What the person says about those
   registrations is published there as `keeps` and `rejects`.

**The upgrade (T5).** For a Mac that was in the org before it converted. No
person is asked.

1. Eligible only if the Mac has the org's earlier unsigned state, no saved
   trust, no tombstone, and `upgrade_used` is not set.
2. Look for the conversion.
   - **Form A shapes.** The Mac reads the setting on every sync. A value
     there means the org has converted, whatever the tip shows: set
     `signed_seen`, stop loading the unsigned data (G24), go on. No value:
     files under `_log/` are junk, and the org is unsigned as before (C10).
     Unreadable: set `signed_seen`, hold, and say an anchor from a person
     is needed.
   - **Form B shapes.** The Mac looks when the tip holds a well-formed root
     at position 0. With a voucher that covers it: set `signed_seen`, stop
     loading the unsigned data, go on. With none that verifies, for any
     reason: set `signed_seen` and hold (L7). A statement can be deleted by
     anyone with push access, so its absence is never read as "unsigned".
     The hold ends when a voucher covers the root at the tip. A real
     conversion replaces a fake root (8.6).
   - Could not check: try again, and until then load nothing new from a tip
     that holds a file at position 0.
   - A hold here does not use up the upgrade.
3. The tip's log must hold the vouched entry. If it does not (a forged
   conversion, or a replaced log), the Mac holds and waits. Nothing was used
   up, and once the genuine log is at the tip again it carries on with no
   anchor (G56).
4. Fold as in steps 3 and 4 of the walk from the root. No person is asked,
   so a unit that a waiting entry changes starts held.
5. Write saved trust and `upgrade_used` together.

The Mac's own earlier state plays no part. A conversion the voucher does not
name is never read past step 3.

**Moving a Mac to a different history.** Discard saved trust through the
ceremony (a tombstone stays), then accept an anchor through the ceremony. An
anchor for another org id on the same home is refused even then.

### 8.8 Reclaim an org with no owners or admins left

Run by a repo admin with a clone, through the ceremony. It is also the way
back for a sole org owner or admin who lost their only Mac and their
recovery key (R38, R44). An org owner who still holds a Mac key in good
standing does not need it: a re-root gives them standing of their own
(8.4).

1. `whoami()`, and `is_admin` for it must be yes. Could not check is a
   refusal.
2. Authenticate a base state. With saved trust: fetch and fold to the tip;
   the base is this Mac's accepted state. With none: obtain the voucher and
   walk from the root (8.7, from the root, steps 2 to 4); the base is the
   state reached. No voucher: refuse (O6). The tip's content is never judged
   by itself (G51).
3. Check push access (G51, R44). Who is checked depends on whether the
   reclaimer's own account, by id, holds a role in the base:
   - an org owner there: every other org owner;
   - an admin there: every org owner and every other admin;
   - neither: every org owner and admin.

   For a reclaimer on record these are the people who could repair the
   reclaimer's keys under G7, so the reclaim is refused while one of them
   can still act. `can_push` for each. Any yes: refuse and name them. Any
   could not check or unreadable: refuse. This check is made here, once. No
   other Mac repeats it.
4. The repo admin names the new org owners by username; ids are resolved
   live and shown. Their keys are recorded where `listed` is yes now;
   others register later. The reclaimer's recovery key is made in this
   ceremony and recorded (8.5). A reclaimer who was on record names
   themselves again, and none of their old keys is carried over, the lost
   recovery key included.
5. Work out what is kept (G52, R21, R24).
   - With saved trust: every team, its data and its owners, and the roster
     with its encryption keys. A role holder's signing key, and their
     recovery key, is kept only where `listed` is yes for it now, asked by
     this Mac as it builds the entry. A key the forge does not list, or that could not be checked, is
     left out, and its Mac registers again. The old org owners and admins
     lose their roles and keys.
   - With none: the roster's accounts and teams, and every unit's data. No
     role, no signing key other than the new owners', and no encryption
     key, because a rolled-back roster would have the new owners encrypt
     secrets to someone who was removed. Each member's Mac sends its
     encryption key again in a signed response, as in a join (8.3), and an
     owner's or admin's Mac records it after `listed` is yes.
6. Shown before the question: the new owners; each recorded owner and admin
   and the result of step 3; what is kept and what is left out; that members
   whose Macs cannot obtain the voucher will need new anchors; and, with no
   saved trust, the entry the walk started from, as in 8.7.
7. Sign a `reclaim` entry after the log's last entry. It carries the full
   authority state after the reclaim, every unit restated, and the
   reclaimer's public key. Keys it records have `root` basis. A reclaim
   sits above every key, recovery keys included: a key it does not carry
   over is gone (G50). Write saved
   trust (T2).
8. Put the voucher in place at the entry's position. Form A: write the
   setting, keeping the previous value in the journal. Form B: the entry is
   its own statement, since its author is the repo admin (4.7). Only then
   publish (G50).
9. Other Macs whose head is in the log before the reclaim accept it once
   their voucher check covers it. A Mac that cannot read the voucher holds
   and needs a new anchor (L8). A Mac whose head is not in that log holds as
   lost history (O2).
10. The new owners name team owners where none were kept, and their changes
    to a team unit are what vouch for it from then on.

### 8.9 Routine sync, and concurrent edits

Every few minutes, unattended: fetch, fold (5.2), accept content (5.5),
refresh and capture the workspace (7.1), run the guardian if the user has
authority (7.3), publish the outbox (7.2), update `last_confirmed` (5.7).

What consumers read: settings, roles and roster, which teams this Mac is
on, secret recipients, forge access management, packs, rules, team code and
tool requirements all read the accepted store of the live line through one
interface. A pack is installed from a path the Mac derives from the org id
and the team uid inside the accepted store. No fetched value can name
another location, and a trial copy's store is never on that path (G22, G26).

Two authorized people editing at once (G57): different units, or different
files of one unit, both land; the second publisher's Mac signs its entry
again at the next position, unattended. Each entry names its own author. The
same file: a merger for that file type, or the second author alone is asked.
Nobody makes a trust decision.

### 8.10 Roll back a bad change

| The change was | What happens |
|---|---|
| Authorized but wrong | Someone with authority saves the old content as a new entry. The old entry is never accepted again as itself (G13). |
| Unauthorized | Put back by the guardian, unasked (7.3). |
| By someone who has since lost access | Held; an owner keeps it or puts it back (5.3). |
| Lost with rewritten history | Restored (7.5); if the restore stops, an org owner chooses (7.6). |

History is never rewritten by this design.

### 8.11 Team code

1. A team owner, admin or org owner saves the team's code through the
   product. The save runs the check; a failing check refuses the save. Code
   files edited in the workspace get the same check at capture; a failing
   check leaves the edit in place, uncaptured, and says so.
2. The save is an intent on the team unit, signed and published like any
   change. Source files are the signed content.
3. A teammate's Mac runs the code only from its accepted state of that team
   unit. The runnable form is derived on each Mac from the accepted source
   and cached under the source's digest. If the source is missing or
   incomplete, the derivation fails, or the unit is held with no accepted
   code, the app's built-in behaviour applies, without an error (G63).
4. On an org that is not signed, no team code runs, and moving older
   settings into code is refused. On a signed org that move is an ordinary
   signed change by the owner who runs it.

### 8.12 Try a change on a trial copy

1. On an admin's Mac: fetch and fold the live line. Refuse unless the Mac's
   head is the log's last entry and no unit is held.
2. Sign a `trial-root` entry for a new line id: the live head it copies, the
   full authority state, every unit's state. That signs only what this Mac
   had accepted. Write separate saved trust for the trial line (T2).
3. Publish it as a new ref: the live tree with a fresh log.
4. Changes on the trial are ordinary entries whose `line` is the trial's.
   They cannot verify on the live line, and live entries cannot verify on
   the trial (G61).
5. The admin looks at the result through the trial's own accepted store.
   Nobody else's Mac has trust for the trial line, so nobody else reads it.
   Packs and everything unattended keep reading the live store.
6. To go live: the Mac turns the trial's difference from its base into a
   live intent, and the admin saves it as a fresh signed change on the live
   line.

Refused: a conversion on a trial; a trial copy from a Mac that is behind.

### 8.13 See what is going on

For the org and each team: accepted or held, and for a hold the reason,
since when, who signed or pushed, which files, and what clears it (5.4).
Someone with authority sees the actions open to them (keep, put back,
attest, restore, resolve at a terminal). A member sees whom to ask, from
accepted roles. Also shown: role holders with no usable key, lapsed keys, unsettled
registrations and what rests on them,
waiting saves and what they wait on, workspace edits that cannot be
published, and the staleness warning (5.7). Role holders with no recovery
key on record, and recovery keys that have lapsed, are listed too. So are
removals and demotions that a recovery key could still withdraw, with what
would make each final (5.3).

### 8.14 Advance the voucher (optional)

A repo admin whose Mac holds saved trust vouches for its accepted head:
form A, the setting is rewritten with the later position; form B, a new
statement is signed and published. It runs through the ceremony, since it
produces an anchor. Afterwards a Mac starting from the root refuses any log
without that entry, so a rollback cannot reach behind it (O2).

## 9. Traceability

| # | Met by | Where |
|---|---|---|
| G1 | Unit state rule: author is the team's owner, an admin or org owner in the state before, with a key in good standing | 4.4, 4.6, 5.2 |
| G2 | Org unit rule. The only other routes: an entry of own key operations, a vouched reclaim, the vouched root | 4.4, 6.2 |
| G3 | The fold judges each entry against the state before it. A key that registers itself is believed on the forge's listing, never on the entry that adds it | 5.2, 5.3 |
| G4 | `role.orgowner` is org owner only; no entry lowers its own author's role, so the set of org owners changes only by another org owner's hand or in a re-root; a file that uses an unknown kind, field or operation is not an entry | 4.2, 4.3, 4.4 |
| G5 | A team owner may sign only their team's unit state and their own key operations | 4.4 |
| G6 | An author with no role is rejected at step 2, whatever the forge allows | 5.2 |
| G7 | "Who may edit a key record", with the becomes-org-owner clause, checked by every Mac in the fold; a person's own Mac keys never change their recovery key | 4.4, 4.6 |
| G8 | Own-key entries are open to any role holder, signed with a Mac key or the recovery key; a removal under an on-record key, and a disown under the recovery key, need no forge answer; an added key is checked by the writer, and is unsettled when it registers itself | 4.4, 4.6, 5.3 |
| G9 | Writer check, the recovery key included; a registration rests on `listed` for a key on its own account until settled; a `root`, `reclaim` or re-root records only keys the forge lists; `voucher` basis bounded by the voucher's level and tenure; promotion needs attestation at the new level | 4.3, 4.6, 5.3, 8.6, 8.8 |
| G10 | Path ownership; only plain files with paths inside one grammar can be in a content digest; unlisted team folders belong to the org unit | 4.5, 4.10 |
| G11 | The team list is part of the authority state, computed from the log | 4.4, 4.5 |
| G12 | Authority comes from signed operations; content is used only when its digest equals the signed state | 4.4, 5.5 |
| G13 | Head pinned in saved trust; `prev` in every signature; one exact file layout; a put-back is a new entry | 4.2, 5.5, 5.6 |
| G14 | Org id (which commits to the home), line and unit in every signed payload; home checked against the forge | 4.1, 4.2 |
| G15 | Order is log position. A change cannot be placed earlier without replacing entries, which is lost history for every Mac that accepted them. Competing histories hold | 5.2, 5.6, 7.6 |
| G16 | One entry at a time | 5.2 |
| G17 | The ref update orders racing publishers; a second successor of the same state is not an entry; on a restore, an entry by someone since demoted, signed for the earlier state, is junk | 5.2, 7.2, 7.5 |
| G18 | Team uid in the unit name, never reused; `prev` binding | 4.1, 4.4 |
| G19 | Every entry at or below the head is compared with the pin; a resolve entry moves a Mac only when signed by an org owner of that Mac's own state, with its head in the recorded chain; a disown withdraws entries in the fold and takes none out of the log | 5.3, 5.6, 7.6 |
| G20 | `signed_seen`; with saved trust a missing log is lost history | 4.9, 5.6 |
| G21 | Verdicts are positional; settled registrations and verified vouchers need no forge answer; a recorded yes is kept; a rejection or a disown is a later signed entry, and a Mac that had applied what it withdraws moves forward onto a restated state | 5.2, 5.3, 6.2 |
| G22 | Consumers read the accepted store only; the clone is private transport | 3.3, 8.9 |
| G23 | A unit is switched by one rename, only when all its content matches | 5.5 |
| G24 | No saved trust, no shared data | 6.1 |
| G25 | Holds keep the last accepted state; a registration holds nothing by itself and other units keep moving; signed content is found in history under junk | 5.3, 5.4, 5.5 |
| G26 | Pack path derived from org id and team uid in the live accepted store | 8.9 |
| G27 | The outbox applies only on its own Mac | 7.1 |
| G28 | Hold reasons with evidence; waiting saves say what they wait on | 5.4, 7.1, 8.13 |
| G29 | What is signed is accepted state plus intents; the workspace receives only accepted content, so a difference there is the user's own edit; signing only on folded state; restored entries are republished, never re-signed | 7.1, 7.2, 7.5 |
| G30 | Authority checked before journaling; a workspace subfolder only for units the user has authority over; guardian and restore act only within the user's authority | 7.1, 7.3, 7.5 |
| G31 | One entry per change; a waiting entry waits whole; a save into a held unit waits whole | 4.2, 5.3, 7.1 |
| G32 | Per-Mac key made in the keystore, device-only, never exported. The recovery key is the exception R38 makes: shown once to its person, never stored on a Mac, never written to the repository or sent | 3.3, 4.1, 4.6 |
| G33 | Author account and key in every entry; key standing recorded with its basis | 4.2, 4.6 |
| G34 | Positional fold; keys the removed person vouched for are removed with theirs, and lapse on a demotion; a removal is final against the removed person's recovery key when its author owes that person's Mac keys nothing, or when it is in a re-root, and the revocation routine tests which | 4.6, 5.2, 5.3, 8.4 |
| G35 | Revocation routine in one entry; keys removed with cascade; review hold as the backstop; after a disown the person is shown each unit it holds and picks keep or put back | 4.4, 4.6, 5.3, 8.4, 8.5 |
| G36 | Trailing run check before accepting a unit's newest change; hold, not undo | 5.3 |
| G37 | Lost Mac flows: from another Mac, or with no other Mac from a new one with the recovery key, in an entry that nothing the lost key signed can stop, because it is judged without it; a disown withdraws what the lost key signed and what rested on it; cascade removes what the lost key added; a pause or a block slows new keys while its sign-in lives and can never lock the person out; with no other Mac the sign-in is ended first and the account stays paused until the person lifts it; a sole owner with neither Mac nor code reclaims | 4.6, 5.3, 8.5, 8.8 |
| G38 | Guardian put-back, unasked, to the fold's own head | 7.3 |
| G39 | Notices to authority only, limited per unit and reason, publisher from the push record or marked unverified; own-key listing check | 7.8 |
| G40 | Three-valued live checks; local failure is never "invalid" | 4.10, 5.1 |
| G41 | Junk never becomes part of the log and is written over; signed content is read from history; a rejection settles a denied registration; a guardian restates a unit held only by a waiting entry the forge denies; a reclaim with a definite no is stray; a missing account is `no` | 5.1, 5.2, 5.3, 5.5, 6.2, 7.3 |
| G42 | Restore republishes the lost entries byte for byte; damage below the head is restored the same way; Macs with more add the rest | 5.6, 7.5 |
| G43 | Competing histories stop; junk alone never does; an org owner resolves at a terminal within the stated limits | 7.5, 7.6 |
| G44 | One ceremony; the extra displays for reclaim and regain | 7.9, 8.7, 8.8 |
| G45 | Join steps 1 and 2; tombstone | 4.9, 8.3, 8.7 |
| G46 | Keep or put back by those with authority, agents allowed; first settlement wins; members see only the hold | 5.3, 7.3, 7.4 |
| G47 | One ref update orders everything; losers re-fold and drop moot repairs | 7.2, 7.4 |
| G48 | Keys rest on the forge listing; first trust rests on a voucher or a signed anchor, never on first sight | 4.6, 6.1 |
| G49 | The recovery key is the stored code R38 allows: sign in, enter it, regain from the root alone, needing nobody; the walk starts at the newest root, reclaim or re-root and old registrations do not stop it; after a handover the successor's re-root leaves them standing on their own; Mac and code both lost, or nobody left, is a reclaim. **Gap:** a root or reclaim that records no Mac key for any org owner leaves no owner with a settled key (finding 45, open); a pusher can keep a re-root from landing (finding 46, open) | 4.3, 4.6, 8.4, 8.5, 8.7, 8.8 |
| G50 | A reclaim is applied only under a voucher at or after its position, in place before publishing; in form B it is its own statement, so no deletable file decides; a definite no from the forge makes it stray; where a Mac cannot tell it holds and never undoes it by itself; a re-root is vouched the same way, with the voucher inside the entry in form B | 4.3, 4.7, 6.2, 8.8 |
| G51 | Base state from saved trust or from the root; push access checked once by the reclaiming Mac: of every recorded owner and admin, or, when the reclaimer is on record as one, of those who could repair the reclaimer's keys under G7 (R44) | 8.8 |
| G52 | Kept and left out by route, and shown; signing keys only where the forge lists them now; no encryption keys without saved trust | 8.8 |
| G53 | Conversion steps 1 to 10; a repo admin who vouches is shown the entry's roles first | 8.6 |
| G54 | Frozen envelope and `format`: software that does not know the format stops. Pre-signing releases that check the layout marker stop when the conversion raises it. **Gap:** releases without that check do not stop, nothing enforces a minimum release, and the conversion can only tell the converter | 5.8, 8.6, 10.2 |
| G55 | `migrate` entries are signed by the admin who ran them | 4.3 |
| G56 | The upgrade trusts only the voucher; a forged conversion is never read and never blocks the real one; nothing is used up while holding; the voucher is unwritable below repo admin and readable by members (subject to F2, K1) | 6.2, 8.6, 8.7 |
| G57 | Replay re-signs unattended; conflicts stop only their author | 7.2, 8.9 |
| G58 | Unpublished work stays in the workspace and the Mac's private journal, never in a place other tools share; a unit without authority is never captured; edits that cannot be published stay in place and are named | 3.3, 7.1 |
| G59 | Journal and the per-operation table; an undo writes back the voucher and saved trust that were there before | 7.7 |
| G60 | Bounds before parsing, one file layout, one path grammar, strict iterative parsers, two separate failure paths | 4.2, 4.10 |
| G61 | `line` in every signature; separate log and saved trust; going live is a fresh change | 4.2, 8.12 |
| G62 | Code runs from the accepted team unit only; none on an unsigned org | 8.11 |
| G63 | Runnable form derived locally from accepted source; fallback to built-in behaviour | 8.11 |
| G64 | 72 hour warning after the last verified fetch | 5.7 |
| G65 | Account id everywhere; usernames are display only | 4.1 |
| G66 | A settlement is judged without what it settles and rests on nothing unsettled, so it is a function of the log, the same on every Mac; the first one decides; until then a Mac's stance on a registration turns only on the forge's answer about it, so Macs differ only in what they still wait on; a dispute between one person's keys is decided by rank in the log, never by which side acted first or which a Mac heard first: a disown is judged in the fold it makes and holds the units it changes on every Mac alike until they are restated; a rejection folds every Mac onto one state; false vouching is bounded by key standing and ends with the voucher's role or key | 4.6, 5.2, 5.3 |
| R38 | The recovery key guarantee, not yet numbered: one per role holder, made at setup and never stored on a Mac; it removes any Mac key of its person and adds a new one; no Mac key of that person removes, replaces or rejects it, by name, by cascade or by removing whoever vouched for it; a Mac key cannot beat it by acting first, because a disown is judged without what the key signed and withdraws it with what rested on it; a change is final against it once someone who owes the Mac key nothing made it or made it again, once the recovery key confirmed it by disowning from a later position, or at a re-root; its standing never rests on a Mac key of its own person; it signs only own-key operations; the forge lists it when it is set (G9); an empty slot is filled by the person's settled Mac key, a filled one changes only by the key itself or by someone G7 allows; a reclaim sits above it. **Gap:** a `resolve` signed with a Mac key is not withdrawn, so a choice between histories can still beat the code (finding 44, Critical, open); a `migrate` to an unknown format can stop every Mac before the disown (finding 48, open); a re-root makes final what a stolen key signed without showing it (finding 47, open) | 4.3, 4.4, 4.6, 5.3, 8.4, 8.5, 8.8 |
| T1 | No anchor, no data; the repository is never asked whom to trust | 6.1 |
| T2 | Saved trust is written in the same step as signing a root, reclaim or trial root | 6.1, 8.1, 8.6, 8.8, 8.12 |
| T3 | Anchor format; join steps 2 to 7 | 4.8, 8.3 |
| T4 | From a person, or from the root for a recorded owner or admin; a damaged record counts as present | 4.9, 8.7 |
| T5 | Upgrade steps; `upgrade_used` kept apart from saved trust | 4.9, 8.7 |
| T6 | Voucher forms A and B; conversion publishes only after it; a re-root is vouched as a root is | 4.3, 4.7, 6.2, 8.6 |
| T7 | Per-shape table and the forge facts with their proof status | 6.2, 6.4 |

## 10. Limits

### 10.1 The threat model's limits under this design

| # | Outcome here |
|---|---|
| L1 | Removed. Roles and sign-in go by account id. Only a cached display name can be stale. |
| L2 | Kept. |
| L3 | Kept. Narrowed by the resolve entry, which brings back Macs on the discarded history when the resolver is an org owner there. |
| L4 | Does not arise. A tip holds one chain. A shaped history is either followed (L3) or is lost history for the Mac. |
| L5 | Removed, except residual 1 below. |
| L6 | Kept, narrowed: the resolve entry reaches honest Macs on both sides without new anchors. |
| L7 | Kept for form B shapes and where the voucher is unreadable. Removed for form A, where the setting is read from the forge (8.7). |
| L8 | Kept, narrowed: every Mac that can read the voucher accepts. |
| L9 | Removed. A rejection is in the log and final. |
| L10, L11, L12, L13 | Kept as stated. |
| L14 | Kept. Registrations also stay in the log (10.2, item 7). |
| L15, L16, L17 | Decisions, unchanged. |
| L18 | Removed. No verdict depends on what a particular Mac can ask. |
| O1 | Kept. |
| O2 | Kept, narrowed by advancing the voucher (8.14). |
| O3 | Removed. Every entry chains over the whole line, so units cannot be mixed across times. |
| O4 | Kept. |
| O5 | A GitHub organization where the property cannot be defined: members there need anchors. Elsewhere none, if F2 and K1 are proven. If K1 fails, GitLab members fall under O5. |
| O6 | Only a repository with no forge, and any shape whose facts fail their proof. |
| O7 | Kept, with the bounds named in 4.10. |
| O8 | Narrowed. The clone is private transport and the workspace is not a checkout. Moving either by hand changes nothing that is read, and a hand edit in the workspace is an ordinary change by that user. |
| O9, O10, O11 | Kept. The push record is used only to name a publisher, never for a verdict. |
| O12 | Narrowed as L3. |

### 10.2 Limits this design adds

1. **A key nobody has kept yet.** A registration rests on the forge listing
   its key when a Mac first asks. A Mac that recorded the yes keeps it. A
   Mac that folds later, after the key has left the forge and before anyone
   kept the registration, waits on what that key signed and holds the units
   those entries changed. A keep by anyone who may edit the record ends it.
   A sole org owner can always avoid this: their keys enter under a key
   already on record, or under the recovery key, and need no forge answer
   afterwards (R38).
2. **Lost history holds every unit**, not only the units whose entries were
   dropped, because the log is shared.
3. **Restoring the log needs authority over every unit the lost entries
   touch.** A team owner's Mac often waits for an admin's.
4. **Rejecting a registration rejects what rested on it.** The decider is
   shown the affected units, and the effect can be wide. It happens without
   a person only when everything that rests on the registration was signed
   with its own keys and the rejecting Mac never applied it.
5. **A fake registration can hold a unit for a while.** Anyone with push
   access can publish a registration that names a role holder, then an
   entry signed with the fake key that states one unit or all of them. The
   forge says no, so those units hold on every Mac until a Mac whose user
   has authority over the unit syncs and restates it, as with junk (7.3).
   The registration itself stays unsettled until a Mac that may edit that
   person's key record rejects it. The same restatement can undo an honest
   change whose key left the forge before any Mac with authority saw it
   listed.
6. **A reclaim that cannot be told.** In form B, a reclaim whose signer has
   stopped being a repo admin holds every Mac that had not accepted it,
   until a current repo admin vouches again or an owner of the earlier state
   decides. A repo admin can also withdraw a voucher for Macs that come
   later: in form A by clearing the setting by hand, in form B by removing
   from the forge, by hand, the key that stands behind it. Both are within
   a repo admin's power, since they could reclaim again. The product never
   clears the setting except to undo its own conversion (7.7).
7. **Registrations, and entries that rest on them, stay in the log**, fake
   ones included. They are bounded in size and a rejected one is never
   applied. Other junk never becomes part of the log.
8. **Old software cannot be made to verify.** A Mac on a pre-signing release
   with the marker check stops only while the tip carries the raised marker.
   A pusher who lowers it makes that Mac read unverified data until a
   guardian puts it back. A Mac on a release without the check never stops.
   Nothing enforces a minimum release, and no Mac can see which release
   another runs. Updating is the only cure.
9. **Whatever is left in the workspace is published.** Capture is unattended,
   so a file that a person, or a tool running as them, leaves in a unit's
   subfolder becomes their signed change. A missing subfolder and the
   deletion of most of a unit wait for the person's yes (7.1).
10. **A cascade can remove honest keys.** When a lost key vouched for other
    people's keys and the key that reports the loss is in the same chain,
    those keys are removed with it. Their Macs register again without anyone
    being asked, and until they have, their newest changes may be held. Someone
    else's recovery key that the lost key vouched for goes the same way, and
    its person prints a new one.
11. **In form B, deleting `_log/` makes the org look unconverted** to a Mac
    that has not upgraded yet. Any commit can do it, not only a rewind. A
    Mac that never saw the conversion cannot know one happened, and reads
    the unsigned data as it did before. Form A is read from the forge and is
    not affected.
12. **Until a lost Mac's sign-in is ended, a key it registers works where
    the forge lists it.** The pause keeps other Macs from settling such a
    key without a person, and the person rejects it when they see it. This
    is the window G37 states.
13. **What the recovery key does not cover (R38).**
    - Mac and code both lost. Someone else who may edit the record acts for
      the person (8.5). A sole org owner or admin reclaims (8.8).
    - The code lost while a Mac remains. The person cannot make a new one
      themselves, because a Mac key never replaces it. Someone else who may
      edit their record removes the old one. A sole org owner has nobody,
      so the old one stays until a reclaim, and until then losing the Mac
      means a reclaim.
    - A record with a Mac key and no recovery key: after a conversion until
      the person's Mac next runs, after a first key until it is settled, or
      after someone else's removal took the recovery key with the key that
      vouched for it. Whoever can sign with a settled Mac key of that person
      can fill the slot. A thief who does so from a stolen Mac holds a key
      that the person's other Macs cannot remove, and the person has no
      code to disown with. Someone else who may edit the record removes it,
      or a reclaim does.
    - A change someone else stands behind. A disown withdraws what the Mac
      key signed and what rested on it. It does not withdraw what a person
      who owed that key nothing made, or made again. If an org owner of
      independent standing names the thief's helper an org owner, that
      stands, and it is for that org owner to undo.
    - A format change or a choice between histories. A `migrate` or
      `resolve` entry that the disowned key signed stands, because Macs
      have already moved on it. Ordinary changes do not always repair what
      it did: a `resolve` can discard the history that holds the person's
      recovery key, and a `migrate` to a format no release knows stops
      every Mac before it reads the disown. Both are open findings (44 and
      48, section 11).
    - A stolen sign-in that is a repo admin's. Whoever holds a repo admin's
      lost Mac, with its sign-in still alive, can vouch: for a reclaim, as
      before, and now for a re-root, behind which no disown reaches. The
      cure is to end the sign-in and reclaim (8.8). This is the repo
      admin's power, which sits above every key.
    - The code itself. Whoever holds it can change that person's keys, and
      so sign as them from a Mac key of their own. They can also disown:
      withdraw what that person's Mac keys signed since the newest root,
      reclaim or re-root, where nobody else stands behind it. A person who
      thinks it was seen replaces it at once, with the code (8.5).
14. **A change by a Mac key is not final by itself (R38).** Until someone
    who owes that key nothing has made it or made it again, or the org has
    taken a re-root, the person's recovery key can withdraw it. So:
    - An org owner who was removed by people they had named themselves can
      come back with their code, and withdraw those people's roles, until a
      re-root. The revocation routine tests for this and builds the re-root
      (8.4). A removal forced past it as a plain change stays open to this,
      and status says so (8.13).
    - A disown can be wide. It withdraws entries by other people whose role
      or key came from the disowned key, and holds every unit whose state
      that changes until someone with authority restates it. The person is
      shown all of it before they enter the code.
    - A re-root needs a repo admin, as a reclaim does, and a Mac whose
      account cannot read the voucher holds at it until it has a new anchor
      (L8). A pusher who keeps publishing fake registrations can make its
      author settle them again before it lands.
    - An org owner cannot remove the person who vouched for them, or that
      person's lost key, in a plain change. They re-root first, or someone
      else acts, or the person uses their own code.
    - Nobody steps down with their own key. This is stricter than the
      threat model asks, and it is what keeps a stolen key from removing
      its own person.

## 11. Open questions

The security advisor ruled on the questions the earlier drafts raised: the
resolve entry (R22), a voucher never settles a registration (R23), what a
reclaim keeps (R24), background capture (R25), the key that signs a cascade
(R29), junk written over instead of chained over (R30), a put-back offered
to a person where signed content was never published (R33), no Secure
Enclave for now (R28), and no minimum release enforced by future releases
(R34). It also ruled on the freeze (R31, R35) and on form B vouchers (R30,
R32). Matt ruled on finding 36 with the recovery key (R38), and the advisor
ruled on who a reclaim checks (R44) and on when a change is final against a
recovery key. What is left:

1. **The key area as revised on findings 39 to 43 (4.3, 4.4, 4.6, 5.3, and
   the flows in 8.4 and 8.5).** Reviewed on 2026-12-04 and not approved.
   This was the last revision of this job, so the open findings are
   recorded below and not designed further. Findings 39 to 43 are closed.
   They were answered this way:
   - **39.** `key.disown`, signed with the recovery key and judged without
     what it disowns (5.3). Route a of the finding is also refused
     outright: no entry works against its own author (4.4).
   - **40.** The re-root (4.3, 8.4). An org owner cannot remove the person
     who vouched for them in a plain change, so the state the finding
     describes is not reachable by entries. In a re-root their own keys
     become root keys under a repo admin's voucher. G34 and R21 hold: other
     keys the leaver vouched for go unless the forge lists them.
   - **41.** The recovery key takes its basis and its `added_by` from
     another person's key or from the root, never from a Mac key of its own
     person, and a registration sets none (4.6). No entry signed with a Mac
     key of its person can leave it lapsed (4.4). Where it has lapsed and
     nobody else is eligible, an org owner re-roots.
   - **42.** Entry 1 of the report pauses the account. No Mac lifts the
     pause unattended: the person does, or someone acting for them within
     G7 (8.5).
   - **43.** Rule 4 and the definition of a set name the registration's own
     account (5.3).

   The advisor's addition to the recovery key guarantee, that a change is
   final against the code only once the code signed it or someone
   independent made or confirmed it, is met by the table in 5.3. A handover
   becomes final by the successor's re-root (8.4). The advisor accepted
   that table. The threat model gains one sentence for it: a repo admin's
   voucher over a later state of the org counts as a confirmation, as a
   reclaim does.

   Seven choices here are mine. The advisor accepted all seven, the third
   with finding 49a and the sixth with finding 46 as its cost:
   - No entry works against its own author (4.4). So nobody steps down
     with their own key, and the case of a step-down that a thief could
     have signed does not arise. The threat model does not ask for this.
   - "Made or confirmed" is read to cover an entry that builds on the
     disowned key's work: where an independent author named a person or a
     team that the key had added, that person or team stays, bare (5.3).
   - A key is disowned once, and the disown confirms what the key signed
     before the stated position. The recovery key has no other way to
     confirm a single change.
   - The disown counts as a change to its own person's keys, which is all
     R38 lets the recovery key sign, though its effect reaches other
     records through what the key had signed.
   - A re-root signed by a repo admin with a key the forge lists is its own
     voucher in form B, as a reclaim is. So a repo admin's lost Mac with a
     living sign-in can re-root as it could already reclaim (10.2).
   - A re-root is valid only when no registration is unsettled, so that the
     state it carries is the same on every Mac.
   - The pause after a report with no other Mac is lifted on the person's
     statement, because nothing on a new Mac can show the sign-in gone.
     Someone else who may edit the record can still lift it, as 4.6 has
     allowed since R31.

   **Open findings from the last review.** Each is stated with what must
   hold. None is answered in this document.
   - **44, Critical. A choice between histories signed with the lost key
     still beats the code.** An org owner's Mac key may sign a `resolve`
     (7.6), and a `resolve` is never left out or withdrawn (5.3). Anyone
     with push access can put a fork in place, and the lost Mac has its
     owner's sign-in. The holder of the lost key builds a history from a
     fork state in which that key already was an org owner's, signs entries
     on it, and publishes a `resolve` that discards the genuine history.
     Every Mac whose accepted state has the key in good standing passes the
     checks in 7.6 and moves. Forked from before the person's recovery key
     was set or last replaced, the chosen history holds no code for them,
     or the old one, so no disown can be signed. Forked from before a
     removal, the removed person is back with keys that owe the lost key
     nothing. In every case what everyone else signed since the fork is
     discarded. R22 allowed the `resolve` because it gave an org owner's
     key nothing that ordinary changes did not. Since R38 that no longer
     holds. Must hold: a Mac key alone cannot make a choice between
     histories that its person's recovery key cannot undo. Whatever the
     choice discarded, the person with the code is back in the role they
     held, with their code still on record, on every Mac that followed the
     choice.
   - **45, High. A root or reclaim that records no Mac key for any org
     owner** (item 7 below). Must hold: no root, reclaim or re-root is
     accepted unless it leaves at least one org owner with a Mac key in
     good standing.
   - **46, Medium. A re-root can be kept from landing.** It is valid only
     where no registration is unsettled, and its voucher binds it to one
     position. One account with push access can publish registrations and
     send every re-root back to be settled, built and vouched again. A busy
     org does the same without meaning to. Meanwhile a handover never
     becomes final, an org owner cannot remove the person who vouched for
     them, and a lapsed recovery key with nobody else eligible stays
     lapsed. Must hold: an account with push access alone cannot keep a
     re-root from landing.
   - **47, Medium. A re-root makes final, unseen, what another person's
     Mac key signed.** Everything at or before it is final against every
     recovery key. A helper that a stolen key named yesterday is in the
     state a re-root carries today, and the first owner's code can no
     longer withdraw them. The ceremony shows who holds each role and who
     loses one, and not what a recovery key could still withdraw. Must
     hold: before a re-root is signed, and before it is vouched for, each
     of the two people is shown every role, key and unit state in it that
     someone's recovery key could still withdraw.
   - **48, Medium. A `migrate` signed with the lost key to a format no
     release knows.** Every Mac stops at it (5.8) and reads nothing after
     it, the disown included. A commit by hand that drops the entry clears
     it, and no flow says so. Must hold: an entry that only a lost key
     signed cannot keep every Mac from reading the disown of that key.
   - **49, Minor. Two loose ends.** (a) The person marks `from` once and
     cannot move it earlier afterwards. The list must be in log order,
     dated by when a Mac or the forge saw each entry and never by the time
     the entry claims, and must say that the choice cannot be corrected.
     (b) A recovery key whose forge listing is gone, which F15 may cause,
     can be neither attested nor named in a re-root, so once it lapses it
     stays lapsed. A Mac of its person puts the listing back, or tells the
     person to make a new code.
2. **Forge facts marked "to prove" in 6.4**, above all K1 (a read-only
   GitLab member can read the member list), F1 (nothing below admin can set
   the custom property), and F15 with K10 (what revoking the product's
   authorization does to the keys it registered). K1 has not been run
   against real accounts. If it fails, GitLab members' Macs cannot verify
   the voucher: they need anchors from a person (O5), and a reclaim reaches
   them only through new anchors (L8).
3. **Releases without the layout marker check (G54).** The gap stays as
   stated in 5.8 and 8.6. Nothing can bind what has shipped.
4. **Rewrite detection from the push record.** A Mac that was away could ask
   the forge whether the line was force-updated since its last fetch, and
   hold instead of following (L3). Left out because the record's reach and
   read access are unproven (F11, K6).
5. **Moving an org to another repository or forge.** The home is part of
   the org id. A move needs its own vouched entry kind.
6. **Anchor size.** The anchor carries two authority states, the base and
   the head. If the relay limits size, the sealed anchor can carry only
   their digests, and the states themselves can travel beside it, checked
   against those digests.
7. **An org whose root or reclaim recorded no Mac key for any org owner.**
   Those owners' first keys are registrations that only an org owner may
   keep, and none has a settled key. Then nothing at org owner level is
   ever settled, and no re-root is possible, until a reclaim that records a
   listed key for at least one new owner. A conversion run by an admin, or
   a reclaim that names only people who have not yet run the product, can
   leave an org there. It was so before this revision. It is not changed
   here because this round was limited to findings 39 to 43. The cure is
   small: refuse a root or reclaim that records no Mac key for any org
   owner. The last review made this finding 45 (High), with that cure as
   what must hold.
