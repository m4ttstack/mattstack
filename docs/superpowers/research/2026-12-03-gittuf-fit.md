# gittuf as the trust layer for signed org data: fit findings

Date: 2026-12-03. Scope: whether mattstack could adopt
[gittuf](https://github.com/gittuf/gittuf) (v0.18.0) in place of the signed
org data design (`docs/superpowers/specs/2026-12-01-signed-org-data-design.md`,
`.claude/rules/signed-org-data.md`, and the "Recovering from a Mac with no
trust record" section on `signed-data-5`, PR #1316).

## Verdict: no, do not adopt (revisit at 1.0)

gittuf does the core well: in a hands-on spike it refused a push by someone
with push access but no authority over a team folder, refused a removed
owner's later push while keeping their earlier signatures valid, nested a
team owner's delegation correctly, rotated a root key TUF style, and let a
Mac that already held state detect and even undo a rollback ([spike](#appendix-spike-transcript)).
But the parts it would replace (per-scope manifest chains, the key directory,
role authority over paths, ordering of concurrent pushes) are the parts we
have already built and tested. The parts that make our design hard are still
ours with gittuf: forge-vouched keys and live checks, per-scope holds that
keep serving the last accepted copy, a state anchor for a Mac with no record
(a fresh `gittuf clone` accepted a consistent rollback and reported success,
S9), owner auto-revert, the stale-signer review, and the repo-admin backstop
for an org with no owners left. On top of that we would take on a beta, 0.x
tool with no independent audit, five policy-bypass advisories in seven
months, no JSON output and no embeddable Go API, a 44 MB helper, and two
operational traps the spike hit (non-atomic pushes and a diverged
policy-staging ref). Partial adoption would mean running two trust systems
side by side, which is worse than either. Two ideas are worth borrowing
instead; see [A6](#a6-gaps-what-we-would-still-build).

## A1. Maturity

- **Version:** v0.18.0, published 2026-11-12; every release is 0.x
  ([release](https://github.com/gittuf/gittuf/releases/tag/v0.18.0),
  [releases](https://github.com/gittuf/gittuf/releases)). The README says
  "gittuf is currently in beta"
  ([README](https://github.com/gittuf/gittuf/blob/main/README.md)); the binary
  I ran reports `gittuf version 0.18.0` (S0).
- **Cadence:** about one release every one to two months over the last year
  (v0.13.0 2026-03-05, v0.14.0 2026-05-01, v0.15.0 2026-06-30, v0.16.0
  2026-09-04, v0.17.0 2026-10-19, v0.18.0 2026-11-12), with a six-month gap
  between v0.12.0 (2025-09-12) and v0.13.0
  ([releases](https://github.com/gittuf/gittuf/releases)).
- **Stability promises:** only the README's "gittuf's metadata is versioned,
  and updates should not require reinitializing a repository's gittuf
  policy" ([README](https://github.com/gittuf/gittuf/blob/main/README.md)).
  There is no API or CLI stability policy. v0.17.0 added an upgrade message
  when "the policy metadata uses a schema version this client does not
  implement", so an older client refuses newer metadata
  ([CHANGELOG](https://github.com/gittuf/gittuf/blob/main/CHANGELOG.md)). Some
  features are still behind `GITTUF_DEV=1`; v0.18.0 moved multi-repository
  features back there (CHANGELOG; the `trust --help` listing marks six
  subcommands "developer mode only", S0).
- **Maintainers and backing:** six maintainers from NYU, Chainguard,
  Bloomberg, NJIT and Entire
  ([MAINTAINERS.txt](https://github.com/gittuf/gittuf/blob/main/MAINTAINERS.txt));
  an OpenSSF incubating project
  ([README](https://github.com/gittuf/gittuf/blob/main/README.md)); about 72
  contributors (`gh api repos/gittuf/gittuf/contributors`).
- **License:** Apache-2.0
  ([LICENSE](https://github.com/gittuf/gittuf/blob/main/LICENSE)).
- **Independent audit:** none published. An OpenSSF TAC funding request
  proposed one for mid-2026 ([ossf/tac#608](https://github.com/ossf/tac/issues/608));
  I found no report. The project's own security insights file says "Self
  assessment has not yet been completed"
  ([SECURITY_INSIGHTS.yml](https://github.com/gittuf/gittuf/blob/main/SECURITY_INSIGHTS.yml)).
- **Security issues:** five published advisories since May 2026, all policy
  enforcement bypasses rated low or medium: special-character filenames
  (GHSA-hxqr-h35w-2898), propagated controller policies not loaded
  (GHSA-pchw-g6rm-gxvh), invalid policies trusted when the update workflow is
  bypassed (GHSA-774m-m728-236h), rules bypassed with global rules
  (GHSA-qc8j-pcph-6q9x), and policy rollback to a prior valid version
  (GHSA-vxvc-cg7j-rwqj)
  ([advisories](https://github.com/gittuf/gittuf/security/advisories)). For a
  layer whose only job is enforcement, that rate is the main maturity signal.
  Reporting follows [SECURITY.md](https://github.com/gittuf/gittuf/blob/main/SECURITY.md).

## A2. Model map

gittuf concepts, briefly: **root of trust** metadata in `refs/gittuf/policy`
lists root keys and the keys allowed to sign the primary rule file, signed
by a threshold of root keys; a new root must be signed by a threshold of the
previous root's keys
([design: Root of Trust](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#root-of-trust)).
**Rule files** (TUF targets) name principals and protect `git:` refs and
`file:` paths with thresholds; a rule's principals may sign a same-named rule
file that delegates further
([design: Rule Files](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#rule-files)).
The **reference state log** (RSL, `refs/gittuf/reference-state-log`) is a
linear, hash-chained log of signed entries recording each ref move, plus
annotation entries that can mark earlier entries skipped
([design: RSL](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#reference-state-log-rsl)).
**Verification** (`gittuf verify-ref`) walks RSL entries, checks each entry's
signer against the `git:` rule and each commit's signer against the `file:`
rules in force at that entry
([design: Verifying Changes Made](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#verifying-changes-made)).
It is not run on fetch: "the implementation does not verify new entries in
the remote automatically"
([design: RSLFetch](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#rslfetch-receiving-remote-rsl-changes)),
which the spike confirmed (`gittuf sync` exits 0 on a tampered tip, S2).

### Roles

| Our role | gittuf concept | Fit | Evidence |
|---|---|---|---|
| Org owner | Root key holder and primary rule file signer | Fits | S1 |
| Admin | Primary rule file (targets) signer without a root key | Fits | `trust add-policy-key` (S0) |
| Team owner | Principal on the team's `file:mattstack/teams/<team>/*` rule, may sign a delegated rule file for it | Fits | S1, S10 |
| Member with push access | Not a principal on any `file:` rule; their push lands on the forge but fails verification on every reader | Fits | S2 |
| Removed member | Remove from every rule, then `remove-person`; earlier signatures still verify, later ones fail | Fits with work: rule files they signed must be re-signed first or `policy apply` refuses | S6, S11 |
| Lost or compromised Mac | Remove that key from the person; skip the bad RSL entries and revert | Fits with work: no "key still listed on the forge" check, no self-service key link | S5, A4 |
| Forge admin | Out of model; can rewrite refs. Readers with state detect a rollback and re-push the newer state; fresh readers accept a consistent rollback | No fit for the backstop role (repo admin recovers an ownerless org) | S9 |

### Flows

| Our flow | gittuf | Fit | Evidence |
|---|---|---|---|
| Create org | `trust init`, `trust add-policy-key`, `policy init`, `add-person`, `add-rule`, `policy stage`, `policy apply`, push `refs/gittuf/*` | Fits | S1 |
| Create team | `policy add-rule` for the team folder, optional delegated rule file | Fits | S10 |
| Add or remove member, owner | `add-person`, `update-rule`, `remove-person`, then stage and apply | Fits with work (re-sign cascade, staging divergence) | S6, S11 |
| Key rotation (root) | `add-root-key`, `remove-root-key`, `trust sign`, stage, apply | Fits, but a fresh clone must still pin the **original** root keys | S7, [sync.go](https://github.com/gittuf/gittuf/blob/v0.18.0/experimental/gittuf/sync.go#L79-L101) |
| Key rotation (per-Mac signing key) | A policy signer edits the person's keys | Fits with work: an admin must act, a person cannot self-serve | S10 (only a rule file's signers may change it) |
| Convert an existing unsigned org | `trust init` on the existing repo; history before it is trusted | Fits; the review step stays ours | [get-started](https://github.com/gittuf/gittuf/blob/main/docs/get-started.md#create-a-git-repository) |
| Recover a Mac with a trust record | The local RSL is the record; a rolled-back remote is caught and re-pushed | Fits | S9 |
| Recover a Mac with no trust record | `gittuf clone --root-key` pins first-root keys only | No fit: a consistent rollback verifies green | S9 |
| Merge picks (concurrent edits) | The RSL is linear and signed, so it orders pushes for a reader that kept the last entry it verified (a rewound log shows no order, S9); a second writer's push is refused and must be re-recorded | Fits with work: `rsl remote reconcile` refuses changes to the same ref, which is always our case | S8 |
| Roll back a tamper | Skip annotation plus a tree-same revert | Fits with work: automation ours; an annotation from someone in no policy stalls `gittuf sync` | S4, S12 |
| Team code settings | Files in the team folder under its `file:` rule | Fits; the sandbox stays ours | S10 |
| Per-scope hold, serve accepted copy | `verify-ref` is pass or fail for the whole ref | No fit | S2 |
| Stale signer, live forge checks | Nothing equivalent | No fit | [design](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#actors-and-authentication) |

## A3. Hands-on spike

Run entirely under an isolated HOME in this session's temp folder
(`env -i HOME=<temp>/home PATH=<temp>/bin:/usr/bin:/bin GIT_CONFIG_NOSYSTEM=1`),
with throwaway ed25519 keys made there and a local bare repo as the remote.
Actors: alice (org owner, root), bob (team-alpha owner), carol (push access,
on `protect-main` only), dave (member), mallory (in no policy). Layout:
`mattstack/org/`, `mattstack/teams/alpha/`, `mattstack/teams/beta/`. Every
step is in the [appendix](#appendix-spike-transcript) with its command and
output. Results:

| Step | Outcome |
|---|---|
| S1 org root, rules for `main`, the org folder and team alpha | Created; `policy list-rules` shows them |
| S2 allowed: bob changes team alpha | Verifies on a fresh clone |
| S2 forbidden: carol changes team alpha | The push lands; every reader's `verify-ref` fails; `gittuf sync` exits 0 regardless; a failed `gittuf clone` leaves the tampered files checked out |
| S3 wrong root key on clone | Refused: "cloned root keys do not match the expected keys" |
| S4 recovery | alice skips carol's entry and reverts; fresh clones verify again |
| S6, S11 member removed | bob's next push fails verification (file rule, then ref rule after full removal); his earlier entries still count |
| S7 root rotation | Works; a fresh clone pinned to the old root key succeeds, pinned to the new key alone it is refused |
| S8 two writers from one tip | Second push refused; plain `git push` is not atomic, so `main` moved without its RSL entry until `--atomic` was used |
| S9 rollback | A reader with state ignores a forced-back `main` and RSL and silently pushes the newer state back; a brand-new reader accepts the consistent older state, including an older roles file, and verifies successfully |
| S10 delegation | Team owner's own rule file gives dave the team's `pack/` folder; dave's pack write verifies, his settings write fails; carol cannot apply an edit to that file |
| S12 skip annotation from someone in no policy | A fresh clone ignores it; a reader with state stops following `main` after `gittuf sync` and then fails verification |

Two more facts from the binary and its source:

- Metadata carries an `expires` date one year out (S7 `inspect-root`), but
  expiry is "currently unenforced"
  ([tuf.go](https://github.com/gittuf/gittuf/blob/v0.18.0/internal/tuf/tuf.go#L76-L80),
  [root.go](https://github.com/gittuf/gittuf/blob/v0.18.0/internal/policy/root.go#L15-L18)),
  so there is no freshness guarantee. The design treats freeze attacks as out
  of scope
  ([design: Threat Model](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#threat-model))
  and has no TUF timestamp role
  ([design: RSL](https://github.com/gittuf/gittuf/blob/main/docs/design-document.md#reference-state-log-rsl)).
- Clone compares `--root-key` with the root in the **first** policy state
  (`policy.LoadFirstState`,
  [sync.go](https://github.com/gittuf/gittuf/blob/v0.18.0/experimental/gittuf/sync.go#L79-L101)),
  which explains S7.

## A4. Keys

- **Types:** SSH key files, GPG (`gpg:<fingerprint>`) and Sigstore
  (`fulcio:<identity>::<issuer>`); the `-k` help text names all three (S0,
  [CLI docs](https://github.com/gittuf/gittuf/blob/main/docs/cli/gittuf_trust_add-root-key.md)).
- **How SSH signing works:** gittuf shells out to
  `ssh-keygen -Y sign -n <ns> -f <path>`
  ([ssh.go](https://github.com/gittuf/gittuf/blob/v0.18.0/internal/signerverifier/ssh/ssh.go#L76-L91)).
  The path may be a private key file, or a public key whose private half an
  ssh-agent holds ([ssh-keygen(1)](https://man.openbsd.org/ssh-keygen),
  `-Y sign`). File rules also need every protected commit signed by git
  (`gpg.format ssh`, `user.signingkey`), as in the spike's `gitcfg` (S1).
- **Forge keys:** gittuf never reads the forge's listed keys; principals and
  keys exist only in its rule files
  ([policy add-person](https://github.com/gittuf/gittuf/blob/main/docs/cli/gittuf_policy_add-person.md)).
  The only forge identity is the GitHub app's
  `providerID::username+ID` string for approvals
  ([github-app](https://github.com/gittuf/github-app/blob/main/README.md)). So
  "key still listed on the forge", "has push access" and the self-service key
  link stay ours, and rt would copy forge keys into rule files.
- **macOS keychain:** our design keeps each Mac's private key in the keychain.
  gittuf and git both need either a key file on disk (a regression) or an
  ssh-agent that serves the keychain key, which rt would have to provide and
  keep running for the daemon.

## A5. Shipping

- **Binary:** `gittuf_0.18.0_darwin_arm64` is a raw 43,923,362-byte Mach-O,
  ad hoc linker-signed (`codesign -dv`: `Signature=adhoc`, S0); the checksum
  matched `checksums.txt`, which is cosign-signed
  ([release](https://github.com/gittuf/gittuf/releases/tag/v0.18.0),
  [.goreleaser.yml](https://github.com/gittuf/gittuf/blob/main/.goreleaser.yml)).
  We would re-sign it with our Developer ID and notarize it with the bundle,
  like the other helpers in `Contents/Helpers` (where gh, glab and sops are
  already 80 to 110 MB each). The `git-remote-gittuf` transport is a separate
  project ([git-remote-gittuf](https://github.com/gittuf/git-remote-gittuf/blob/main/README.md)).
- **Driving it from Bun:** spawn and read exit codes. There is no JSON output
  mode in the CLI docs, and the Go code is mostly `internal/`, with only a few
  packages under `pkg/` ([tree](https://github.com/gittuf/gittuf/tree/main/pkg)).
  The only per-entry detail is `--verbose` debug logging (S2), which is not a
  contract. Mapping a failure back to a scope would mean parsing it.
- **Cost per run:** a `verify-ref` over four RSL entries forked git 50 times
  and took 0.55 s (`--storer-trace`, S13). Each run starts at the ref's first
  RSL entry (the `--verbose` log says "Identifying first RSL entry", S2);
  resuming from an entry (`--from-entry`) is developer mode only (S0).
- **Forges:** GitHub accepts `refs/gittuf/*`: gittuf's own repo serves
  `refs/gittuf/attestations`, `policy`, `policy-staging` and
  `reference-state-log` (S13, `git ls-remote https://github.com/gittuf/gittuf "refs/gittuf/*"`).
  GitLab is unverified: the brief forbids a forge account, and no gittuf doc
  names GitLab. Neither forge enforces anything; a forbidden push lands and
  only readers refuse it (S2), the same as our design.

## A6. Gaps: what we would still build

| Gap | gittuf today | What we would build anyway |
|---|---|---|
| Merge picks | The RSL orders pushes, which would replace our "ask the forge's push record which side was the tip", but only for a Mac that kept the last entry it verified: someone who can rewind the ref can drop an entry (S9), so a Mac with no record still needs an anchor outside the log. `rsl remote reconcile` refuses two writers on one ref (S8) | Our strip, rebase and re-sign, rewritten as drop, rebase and re-record |
| Team code settings | Just files under a team rule (S10) | The sandbox and the board wiring, unchanged |
| Converting existing orgs | `trust init` blesses history as it stands ([get-started](https://github.com/gittuf/gittuf/blob/main/docs/get-started.md#create-a-git-repository)) | The admin review step and the existing-Mac bootstrap |
| Offline Macs | `--local-only` on every write; local entries are lost on `sync --overwrite` (S8) | Kept-work handling and re-recording after reconnect |
| Recovery without a record | Root-key pin only; a consistent rollback verifies (S9) | The anchor: we would pin an RSL entry id and check it is an ancestor of the RSL tip |
| Ownerless org | No repo-admin backstop; lost root keys mean re-initializing | `rt team recover` and re-anchoring every Mac |
| Per-scope holds | Whole-ref pass or fail (S2) | Serving each scope's accepted copy, or one ref per team so gittuf can fail per team |
| Forge-vouched keys, stale signer, owner notices | None | All of it |
| Auto-revert by owners' daemons | Manual skip plus revert (S4) | The settle loop, plus a guard against unauthorized annotations (S12) |

**Ideas worth borrowing instead of the tool:**

1. **A signed, linear push log.** Our hardest open case is a merge whose two
   sides both descend from a Mac's walk mark, which holds as "can't bridge"
   unless the forge's push record answers. An RSL-style log, where every rt
   push appends a signed entry naming the new tip, would order pushes
   without the forge. The log does not guard its own order against someone
   who can rewind the ref: a Mac that kept the last entry it verified sees
   the rewind, and a Mac with no record needs an anchor outside the log
   (S9).
2. **Pin the first root, walk forward.** gittuf's clone pins the first
   root's keys and walks root rotations forward (S7). That matches the
   signed-data-5 "pinned root" option and supports writing the root link to
   an admin-only forge variable.

## Appendix: spike transcript

Paths are shortened to `$H` (the temp HOME), `$K` (`$H/keys`) and `$W`
(`$H/work`). Output lines start with `|`; `->` is the exit code. Long debug
output is trimmed to the verdict lines.

### S0. Binary and isolation

```
$ gh release download v0.18.0 -R gittuf/gittuf -p gittuf_0.18.0_darwin_arm64 -p checksums.txt -p checksums.txt.sigstore.json
$ shasum -a 256 gittuf_0.18.0_darwin_arm64
  | e7c61008909ed06c5db9b7838cf8ccc62089715de9038ca0207f04dedca4ba57
$ grep darwin_arm64 checksums.txt
  | e7c61008909ed06c5db9b7838cf8ccc62089715de9038ca0207f04dedca4ba57  gittuf_0.18.0_darwin_arm64
$ file gittuf; codesign -dv gittuf
  | Mach-O 64-bit executable arm64
  | Identifier=a.out ... flags=0x20002(adhoc,linker-signed) ... Signature=adhoc
$ env -i HOME=$H PATH=<temp>/bin:/usr/bin:/bin:/usr/sbin:/sbin GIT_CONFIG_NOSYSTEM=1 TERM=dumb LANG=C gittuf version
  | gittuf version 0.18.0
$ gittuf trust --help   (excerpt)
  | add-controller-repository    Add a controller repository (developer mode only, set GITTUF_DEV=1)
  | add-policy-key               Add Policy key to gittuf root of trust
  | -k, --signing-key string     signing key to use to sign root of trust (path to SSH key, "gpg:<fingerprint>" for GPG, "fulcio:" for Sigstore)
$ gittuf verify-ref --help   (excerpt)
  | --from-entry string          perform verification from specified RSL entry (developer mode only, set GITTUF_DEV=1)
```

`git config --global --list` and the login keychain list were recorded
before the spike and compared after it (see the job report).

### S1. Org root and rules (alice)

```
$ for p in alice alice2 bob carol dave mallory; do ssh-keygen -q -t ed25519 -N '' -C $p -f $K/$p; done
$ git init -q --bare $W/remote.git
$ git commit -q -m "initial org data"            (signed by alice: git config gpg.format ssh, user.signingkey $K/alice, commit.gpgsign true)
$ gittuf trust init -k $K/alice --location file://$W/remote.git                    -> exit 0
$ gittuf trust add-policy-key -k $K/alice --policy-key $K/alice.pub               -> exit 0
$ gittuf policy init -k $K/alice                                                   -> exit 0
$ gittuf policy add-person -k $K/alice --person-ID {alice,bob,carol} --public-key $K/<p>.pub   -> exit 0
$ gittuf policy add-rule -k $K/alice --rule-name protect-main --rule-pattern git:refs/heads/main --authorize alice --authorize bob --authorize carol
$ gittuf policy add-rule -k $K/alice --rule-name org-scope --rule-pattern 'file:mattstack/org/*' --authorize alice
$ gittuf policy add-rule -k $K/alice --rule-name team-alpha --rule-pattern 'file:mattstack/teams/alpha/*' --authorize alice --authorize bob
$ gittuf policy stage --local-only                                                 -> exit 0
$ gittuf policy apply --local-only                                                 -> exit 0
$ gittuf rsl record main --local-only                                              -> exit 0
$ git push -q origin main 'refs/gittuf/*'                                          -> exit 0
$ git ls-remote $W/remote.git
  | e69018f4...  refs/heads/main
  | 8839e971...  refs/gittuf/policy
  | 8839e971...  refs/gittuf/policy-staging
  | 549b609d...  refs/gittuf/reference-state-log
```

Without `policy stage`, `policy apply` failed with "invalid policy state (is
policy reference out of sync with corresponding RSL entry?)". With the
team-alpha rule naming only bob, alice's own initial commit touching
`teams/alpha` failed verification, which is correct gittuf behaviour and why
the rule names alice too.

### S2. Allowed and forbidden pushes

```
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/bob                 -> exit 0
[bob] echo '{"x":2}' > mattstack/teams/alpha/settings.json; git commit -q -m "alpha: x=2"
[bob] gittuf rsl record main --local-only; git push -q origin main 'refs/gittuf/*' -> exit 0
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/verifier            -> exit 0
[verifier] gittuf verify-ref --verbose main
  | "Identifying first RSL entry for 'refs/heads/main'..."
  | "Public key 'SHA256:Yko8...' belonging to principal 'bob' successfully used to verify signature of Git object '663aab1...'"
  | "Verification successful!"                                                      -> exit 0

[carol] echo '{"x":666}' > mattstack/teams/alpha/settings.json; git commit -q -m "carol tampers alpha"
[carol] gittuf rsl record main --local-only                                         -> exit 0
[carol] git push -q origin main 'refs/gittuf/*'                                     -> exit 0
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/fresh1
  | Error: verifying file namespace policies failed, gittuf policy verification failed   -> exit 1
$ cat $W/fresh1/mattstack/teams/alpha/settings.json
  | {"x":666}
[alice] gittuf sync origin                                                          -> exit 0
[alice] gittuf verify-ref main
  | "Verifying entry '2e8cb763...'..."
  | "Violation found: verifying file namespace policies failed, gittuf policy verification failed"   -> exit 1
```

`gittuf sync` moves local refs but not the checkout: after it, `git status`
showed the old file staged against the new `main`.

### S3. Wrong root key

```
$ gittuf clone --root-key $K/mallory.pub file://$W/remote.git $W/wrongroot
  | Error: unable to clone repository
  | cloned root keys do not match the expected keys                                 -> exit 1
```

### S4. Recovery from carol's tamper (alice)

```
$ gittuf rsl annotate --skip -m "carol changed team alpha without authority" --local-only 2e8cb763...   -> exit 0
$ git revert --no-edit HEAD                                                         -> exit 0
$ gittuf rsl record main --local-only; git push -q origin main 'refs/gittuf/*'      -> exit 0
$ gittuf verify-ref main
  | "Violation found: verifying file namespace policies failed ..."   (carol's skipped entry, logged)
  | "Verification successful!"                                                      -> exit 0
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/fresh2              -> exit 0
$ cat mattstack/teams/alpha/settings.json
  | {"x":2}
```

### S5, S6. Removing bob from team alpha only (bob keeps `protect-main`)

```
[alice] gittuf policy update-rule -k $K/alice --rule-name team-alpha --rule-pattern 'file:mattstack/teams/alpha/*' --authorize alice
[alice] gittuf policy stage --local-only; gittuf policy apply --local-only; git push ...        -> exit 0
[bob] echo '{"x":3}' > mattstack/teams/alpha/settings.json; git commit -q -m "bob after removal"
[bob] gittuf rsl record main --local-only; git push ...                              -> exit 0
[fresh2] gittuf sync origin; gittuf verify-ref main
  | "Violation found: verifying file namespace policies failed, gittuf policy verification failed"   -> exit 1
[fresh2] gittuf verify-ref --verbose main | grep -c "principal 'bob' successfully"
  | 3          (his pre-removal signatures still count)
[alice] gittuf rsl annotate --skip ...; git revert --no-edit HEAD; gittuf rsl record ...; push
[alice] gittuf verify-ref main
  | "Verification successful!"                                                      -> exit 0
```

### S7. Root rotation (alice to alice2)

```
$ gittuf trust add-root-key -k $K/alice --root-key $K/alice2.pub                    -> exit 0
$ gittuf trust remove-root-key -k $K/alice --root-key-ID SHA256:6g7sEN04...          -> exit 0
$ gittuf trust sign -k $K/alice2                                                     -> exit 0
$ gittuf trust stage --local-only; gittuf trust apply --local-only                   -> exit 0
$ git push -q origin 'refs/gittuf/*'                                                 -> exit 0
$ gittuf trust inspect-root   (excerpt)
  | "schemaVersion": "https://gittuf.dev/policy/root/v0.2",
  | "expires": "2027-12-03T08:34:50-06:00",
  | root v4, roles.root = { principalIDs: [SHA256:cZUk... (alice2)], threshold: 1 }
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/f-old                 -> exit 0
$ gittuf clone --root-key $K/alice2.pub file://$W/remote.git $W/f-new
  | Error: unable to clone repository
  | cloned root keys do not match the expected keys                                  -> exit 1
$ gittuf trust add-policy-key -k $K/alice --policy-key $K/dave.pub
  | Error: unauthorized key presented when updating gittuf metadata                  -> exit 1
```

### S8. Two writers from one tip (alice edits the org folder, carol edits team beta)

```
[alice] git commit -q -m "org: roles v2"; gittuf rsl record main --local-only; git push ...    -> exit 0
[carol] git commit -q -m "beta: y=2"; gittuf rsl record main --local-only
[carol] git push -q origin main 'refs/gittuf/*'
  | ! [rejected]  refs/gittuf/reference-state-log -> refs/gittuf/reference-state-log (fetch first)
  | ! [rejected]  main -> main (fetch first)                                         -> exit 1
[carol] gittuf sync origin
  | References have diverged:
  | refs/gittuf/reference-state-log
  | To apply upstream changes locally, rerun the command with --overwrite. WARNING: this operation may result in the loss of local work!   -> exit 0
[carol] gittuf rsl remote reconcile origin
  | Error: unable to reconcile local RSL with remote; both RSLs contain changes to the same refs [refs/heads/main]   -> exit 1
[carol] git pull -q --rebase origin main; gittuf rsl record main --local-only
[carol] git push -q origin main 'refs/gittuf/*'
  |    4112ab2..0a18d3f  main -> main
  |  ! [rejected]        refs/gittuf/reference-state-log -> refs/gittuf/reference-state-log (non-fast-forward)   -> exit 1
[carol] gittuf sync --overwrite origin; git reset -q --hard 0a18d3f
[carol] gittuf rsl record main --local-only; git push -q --atomic origin main 'refs/gittuf/*'    -> exit 0
[fresh2] gittuf sync origin; gittuf verify-ref main
  | "Verification successful!"                                                       -> exit 0
```

### S9. Rollback

```
G1: main only, forced back by someone with push access
[mal] git push -q -f origin 8c13779b:refs/heads/main                                 -> exit 0
[fresh2] gittuf sync origin
  | local main 0a18d3fe  origin/main 0a18d3fe  RSL says 0a18d3fe   (sync pushed main back)

G2: main and the RSL forced back to a matching older entry
[mal] git push -f origin 8c13779b:refs/heads/main 1863d7de:refs/gittuf/reference-state-log
  |  + 2d731c5...1863d7d  -> refs/gittuf/reference-state-log (forced update)
  |  + 0a18d3f...8c13779  -> main (forced update)                                    -> exit 0
brand-new reader, before any reader with state syncs:
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/f-roll3              -> exit 0
  | RSL 1863d7de...  main 8c13779b...
$ gittuf verify-ref main
  | "Verification successful!"                                                       -> exit 0
$ cat mattstack/teams/alpha/settings.json mattstack/org/roles.json mattstack/teams/beta/settings.json
  | {"x":2}
  | {"roles":"v1"}      (current is v2)
  | {"y":1}             (current is 2)
reader with state:
[fresh2] gittuf sync origin                                                          -> exit 0  (no message)
$ git ls-remote $W/remote.git refs/heads/main refs/gittuf/reference-state-log
  | 2d731c5d...  refs/gittuf/reference-state-log
  | 0a18d3fe...  refs/heads/main                       (restored by fresh2's sync)
[f-roll3] gittuf sync origin; gittuf verify-ref main
  | RSL 2d731c5d...  main 0a18d3fe...  "Verification successful!"
```

### S10. Team delegation

```
[alice] gittuf policy add-person -k $K/alice --person-ID dave --public-key $K/dave.pub
[alice] gittuf policy add-rule -k $K/alice --rule-name team-beta --rule-pattern 'file:mattstack/teams/beta/*' --authorize alice --authorize bob
[alice] stage, apply, push                                                           -> exit 0
[bob] gittuf policy init -k $K/bob --policy-name team-beta                            -> exit 0
[bob] gittuf policy add-person -k $K/bob --policy-name team-beta --person-ID dave --public-key $K/dave.pub
[bob] gittuf policy add-rule -k $K/bob --policy-name team-beta --rule-name beta-pack --rule-pattern 'file:mattstack/teams/beta/pack/*' --authorize dave
[bob] stage, apply, push                                                             -> exit 0
$ gittuf policy list-rules   (excerpt)
  | Rule team-beta:  file:mattstack/teams/beta/*  alice, bob
  |     Rule beta-pack:  file:mattstack/teams/beta/pack/*  dave
[carol] gittuf policy add-rule -k $K/carol --policy-name team-beta --rule-name carol-sneak ...  -> exit 0 (local)
[carol] gittuf policy stage --local-only; gittuf policy apply --local-only
  | Error: staged policy is invalid: verifier's key and threshold constraints not met   -> exit 1
[dave] git commit -q -m "beta pack: add skill"; record; push; gittuf verify-ref main
  | "Verification successful!"                                                       -> exit 0
[dave] git commit -q -m "dave edits beta settings"; gittuf rsl record main --local-only; gittuf verify-ref main
  | "Violation found: verifying file namespace policies failed, gittuf policy verification failed"   -> exit 1
```

### S11. Removing bob from the org entirely (clean run)

```
first attempt, without re-signing bob's delegated file:
[alice] gittuf policy update-rule ... team-beta --authorize alice; gittuf policy remove-person --person-ID bob
  | Error: principal is still in use                                                  (still on team-alpha)
[alice] gittuf policy apply --local-only
  | Error: staged policy is invalid: verifier's key and threshold constraints not met -> exit 1

clean run:
[alice] gittuf policy update-rule ... protect-main --authorize alice --authorize carol --authorize dave
[alice] gittuf policy update-rule ... team-alpha --authorize alice
[alice] gittuf policy update-rule ... team-beta --authorize alice
[alice] gittuf policy remove-person -k $K/alice --person-ID bob                       -> exit 0
[alice] gittuf policy sign -k $K/alice --policy-name team-beta                        -> exit 0
[alice] stage, apply, push                                                            -> exit 0
[bob] git commit -q -m "bob after removal applied"; record; push                     -> exit 0
[alice] gittuf sync origin; gittuf verify-ref main
  | "Violation found: verifying Git namespace policies failed, gittuf policy verification failed"   -> exit 1
[alice] skip, revert, record, push; gittuf verify-ref main                            -> "Verification successful!"
[dave] git commit -q -m "beta pack: dave after bob removed"; record; push; gittuf verify-ref main
  | "Verification successful!"                                                        -> exit 0
```

The first attempt's failed `apply` left a staged state on the remote's
`refs/gittuf/policy-staging`, after which `policy discard` locally made every
later `--atomic` push fail on that ref (non-fast-forward) until the run was
rebuilt.

### S12. Skip annotation from someone in no policy (clean run)

```
[mallory] gittuf rsl annotate --skip -m "mallory skips bob" --local-only 712c34bf...   -> exit 0
[mallory] git push -q --atomic origin 'refs/gittuf/*'                                 -> exit 0
brand-new reader:
$ gittuf clone --root-key $K/alice.pub file://$W/remote.git $W/r1                     -> exit 0
$ gittuf verify-ref main
  | "Verifying entry '712c34bf...'..."  "Verification successful!"                     -> exit 0
reader with state:
[alice] gittuf sync origin                                                            -> exit 0
[alice] git rev-parse --short=8 main
  | c0e29d90          (did not move to bob's 9c08e99f)
[alice] gittuf verify-ref main
  | Error: unable to enumerate commits in range: ... rev-list c0e29d90...9c08e99f ... fatal: Invalid revision range   -> exit 1
```

### S13. Cost and forge refs

```
[r1] time gittuf verify-ref main --storer-trace --storer-trace-file $H/trace.txt    (4 RSL entries)
  | real 0m0.549s
  | git forks: 50
$ git ls-remote https://github.com/gittuf/gittuf "refs/gittuf/*"
  | 94345c52...  refs/gittuf/attestations
  | 9efa26ed...  refs/gittuf/policy
  | 9efa26ed...  refs/gittuf/policy-staging
  | 400fc99b...  refs/gittuf/reference-state-log
```
