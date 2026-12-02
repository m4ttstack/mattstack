# Signed Org Data, Plan 4 of 5: Writes and Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every commit rt makes in the org clone is signed, every path that moves the clone checks first, rebases re-sign instead of text-merging manifests, owner Macs revert tampering and restore rewinds, owners can review stale-signer changes, removals and role changes re-sign, and owners hear about all of it.

**Architecture:** Two choke points. `commitSigned` (`lib/team/signing/commit-signed.ts`) is the only way rt commits in an org clone: it signs every changed scope in the index against this Mac's latest link (local, else accepted), records the local link, then commits. `checkedPull` (`lib/team/signing/checked-pull.ts`) is the only way rt moves an org clone: fetch, `checkOrg` on the fetched tip, hold on a failed check or a rewind, else integrate (fast-forward, or strip-rebase-resign). Guard tests keep raw `git commit`, `git pull`, `git rebase` and `git merge` out of org-clone code. All of it is inert on an unsigned org (`orgIsSigned` false).

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (Writes; Reverting and restoring; Adopt; Stale signer; Outcomes; Keys: self-service, reset, promotion, removal)

**Depends on:** plan 1 (`signScope`, `walk`, `scopesAt`, authority rules), plan 2 (`keychainSigner`, `realLiveChecks`), plan 3 (`checkOrg`, `TrustRecord`, `recordLocalSign`, `orgIsSigned`).

## Global Constraints

- Read `.claude/rules/daemon.md`, `.claude/rules/settings.md`, `.claude/rules/team-switchboard.md` and `.claude/rules/mcp-and-gates.md` before starting.
- Run tests from the repo root: `bun test lib/team lib/daemon/__tests__/home-snapshot*.test.ts lib/skills lib/__tests__/no-unsigned-org-commits.test.ts commands/__tests__/team-keys.test.ts commands/__tests__/team-review.test.ts commands/__tests__/team-status-signing.test.ts`.
- Daemon tests never start a real daemon; they drive `startSnapshot` with fake deps as the existing snapshot tests do.
- `manifest.json` is never text-merged by git. No rebase runs while a local commit changes a manifest.
- A failed or throwing check holds the pull (fails closed); it never lets an unchecked tip in.
- Only `tampered` leads to a revert and only `rewound` to a restore, and only on a Mac whose signer holds the role for that scope. A restore signs nothing.
- A Mac signs only on top of an accepted base: a write into a tampered scope waits for the revert; a write into a stale-signer scope waits for `rt team review`.
- A member's rt never signs.
- Notices for one scope are rate-limited to one per kind per hour.
- On an unsigned org every behaviour here is off and existing tests pass unchanged.

## Review Focus

1. **Two auto-commits to one scope before a push**: the second chains on the first (seq + 2, `prev` = the first's hash), so other Macs accept both. Owner: Task 1.
2. **A local signed change plus a colleague's push to the same scope**: after the pull, the local change is re-signed at the colleague's `seq` + 1, and no rebase conflict on `manifest.json` ever stops the clone. Owner: Task 3.
3. **A force-push while this Mac has local commits** holds the pull as rewound instead of squashing the lost history into a new link. Owner: Task 2.
4. **A stale owner Mac seeing a tamper** reverts to the newest valid link, not its own older state, and two owners reverting at once end with one revert link. Owner: Task 4.
5. **`rt team members remove` of the last signer of a team scope** re-signs that scope and deletes the person's key entry in the same commit. Owner: Task 7.

---

## File Structure

| File | Responsibility |
|---|---|
| `lib/team/signing/commit-signed.ts` | Sign the index against this Mac's latest link, record it, commit |
| `lib/team/signing/checked-pull.ts` | Fetch, check, then integrate or hold |
| `lib/team/signing/resign-rebase.ts` | Strip local manifests before a rebase, re-sign after |
| `lib/team/signing/revert.ts` | Revert a tampered scope |
| `lib/team/signing/restore.ts` | Re-play lost commits after a rewind |
| `lib/team/signing/key-links.ts` | Self-service key links |
| `lib/team/signing/notices.ts` | Owner notices |
| `lib/__tests__/no-unsigned-org-commits.test.ts` | Guard: no raw commit or pull in org-clone code |
| `commands/team-review.ts` | `rt team review <scope>` for stale-signer changes |
| `lib/daemon/home-snapshot.ts`, `lib/team/org-pull.ts`, `lib/team/publish.ts`, `lib/team/create.ts`, `lib/team/invite.ts`, `lib/team/join.ts`, `lib/skills/sync.ts`, `lib/team/members.ts`, `commands/team-keys.ts` | Call the choke points |

---

### Task 1: `commitSigned`

**Files:**
- Create: `lib/team/signing/commit-signed.ts`
- Test: `lib/team/signing/__tests__/commit-signed.test.ts`

**Interfaces:**
- Consumes: `scopesAt`, `signScope`, `manifestPath`, `serializeManifest`, `orgLinkRefusal`, `teamLinkRefusal`, `classifyOrgLink`, `keyChangeRefusal`, `promotedOwners`, `parseKeyDirectory`, `KEYS_REL` (plan 1); `TrustRecord`, `recordLocalSign` (plan 3); `listSigningKeys` (plan 2); `Signer`.
- Produces:
  - `commitSigned(o: { git: Git; p: Probes; org: string; record: TrustRecord | null; signer: Signer | null; identity: OrgIdentity; branch: string; message: string; paths?: string[] }): Promise<{ commit: string | null; signed: ScopeId[]; held: { scope: ScopeId; why: string }[] }>`:
    - unsigned org (`orgIsSigned` false): plain `git commit`, exactly as today;
    - signed with no record (not anchored): holds every scope and commits nothing;
    - signed: writes the index to a tree, finds each scope whose entries differ from its base link (`record.local[scope]` if present, else `record.state.scopes[scope]`);
    - holds (unstages, leaves dirty) any scope whose base outcome is not accepted, any scope this signer has no authority for under the base org state, and everything when `signer` is null (a member);
    - for an org-scope change that edits roles: demotes or removes someone → also deletes their key entry and re-signs every scope whose base manifest they signed, in the same commit; promotes someone to org owner → drops each of their directory keys `listSigningKeys` does not return, and holds the org-scope change when `listSigningKeys` answers `unknown`;
    - signs each remaining scope with `prev` = its base link, adds the manifests to the index, commits, and calls `recordLocalSign` for each.

- [ ] **Step 1: Write the failing tests** on `chainWorld()`:

```ts
test("an unsigned org commits exactly as before", ...);
test("an admin's change to the org store is signed at base seq + 1 and recorded as local", ...);
test("two consecutive commits to one scope chain: the second's prev is the first", ...);   // Review Focus 1
test("a team owner's change to another team is held and left dirty", ...);
test("a change to a tampered or stale-signer scope is held", ...);
test("a member commits nothing and the change stays dirty", ...);
test("a demotion deletes the person's key entry and re-signs the scopes they last signed, in one commit", ...);
test("a promotion drops the promoted person's keys the forge does not list", ...);
test("the result walks as accepted on a second Mac", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/commit-signed.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: commitSigned, the one way rt commits in an org clone"`

---

### Task 2: `checkedPull`

**Files:**
- Create: `lib/team/signing/checked-pull.ts`
- Test: `lib/team/signing/__tests__/checked-pull.test.ts`

**Interfaces:**
- Consumes: `checkOrg`, `loadTrustRecord`, `saveTrustRecord` (plan 3), `realLiveChecks` (plan 2), `stripLocalManifests` and `resignAfterRebase` (Task 3).
- Produces:
  - `type CheckedPull = { outcome: "up-to-date" | "fast-forwarded" | "rebased" | "held"; why?: string; record?: TrustRecord }`
  - `checkedPull(o: { p: Probes; org: string; dir: string; branch: string; fetch: () => Promise<void> }): Promise<CheckedPull>`:
    - unsigned org: today's behaviour (fetch, fast-forward or rebase), returned in the same shape;
    - fetch first, always. A Mac with no record decides signed-ness from history, never from the tip's marker alone: when any commit in `HEAD`'s history or on the path from `HEAD` to the fetched tip carries a layout-6 marker, the org is signed. Before integrating anything it then saves `preBumpHead` = current `HEAD` (if not saved yet) for plan 5's bootstrap. A later commit setting the marker back to 5 changes nothing;
    - signed: `checkOrg` on the remote-tracking ref, under the caller's git lock;
    - the history scan for a layout-6 marker remembers the last sha it scanned (`trust/<org>/marker-scan`), so each pull scans only new commits;
    - a throwing check, `notAnchored`, or any scope `rewound` → `held` with the reason; nothing is integrated;
    - otherwise integrate, in this order:
      1. not ahead → fast-forward;
      2. `HEAD` not an ancestor of the tip and `git cherry <tip> HEAD` marks every local-only commit present upstream (`-`) → `git reset --keep <tip>` (Task 5's rule for leaving lost commits behind);
      3. otherwise → Task 3's strip, rebase, re-sign (the rebase drops local commits already upstream and keeps this Mac's own);
    - after integrating, re-run `applyWalk` with the new `HEAD` so `tree` is granted for it.

- [ ] **Step 1: Write the failing tests**:

```ts
test("an unsigned org pulls exactly as before", ...);
test("a valid remote change fast-forwards and serves the tree at the new HEAD", ...);
test("a throwing check holds the pull", ...);
test("a force-push while this Mac has local commits holds as rewound and integrates nothing", ...);  // Review Focus 3
test("a not-anchored Mac holds and integrates nothing", ...);
test("the first layout-6 tip records preBumpHead before integrating", ...);
test("conversion C, then a pusher's D (marker back to 5, self as admin), then E (a forged conversion): a Mac at C's parent bootstraps from C and reads D and E as tampered", ...);
test("a Mac whose older rt fast-forwarded through D holds and asks for a re-anchor", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/checked-pull.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: checkedPull, the one way rt moves an org clone"`

---

### Task 3: Rebase re-sign

**Files:**
- Create: `lib/team/signing/resign-rebase.ts`
- Test: `lib/team/signing/__tests__/resign-rebase.test.ts`

**Interfaces:**
- Consumes: `commitSigned` (Task 1).
- Produces:
  - The one sequence, on a signed org with local commits:
    1. `stripLocalManifests(git: Git, base: string): Promise<{ stripped: boolean }>`: when local commits since `base` (the merge base with the remote-tracking ref) change any manifest, soft-resets to `base`, restores every manifest path to its `base` version, and commits the content as one plain commit (no manifests), with the first local commit's message; no-op when no local commit touched a manifest. It clears `record.local` for every scope it strips and saves the record, so the re-sign in step 3 chains on the remote tip's accepted link, not on a local link the strip removed from history.
    2. The existing rebase onto the remote-tracking ref, with today's conflict handling in `home-snapshot.ts` unchanged.
    3. `resignAfterRebase(o: same fields as commitSigned): Promise<{ commit: string | null; held: ... }>`: `commitSigned` with `amend: true` against the record the check just saved, so the base is the remote tip's accepted link and the manifests land in the rebased commit.
  - `commitSigned` gains `amend?: boolean` (sign the scopes `HEAD` changed against the base and `git commit --amend`).
  - When `commitSigned` holds a scope (its remote base is tampered or stale-signer), the content stays staged and uncommitted, and the daemon's push waits until a revert or review clears it; the status says why.
  - A content conflict still stops as today.

- [ ] **Step 1: Write the failing tests**:

```ts
test("a local signed change and a colleague's push to the same scope rebase cleanly and re-sign at their seq + 1", ...); // Review Focus 2
test("local commits that never touched a manifest rebase exactly as today", ...);
test("a content conflict still stops as today", ...);
test("a re-sign held by a tampered remote base leaves the change staged and the push waiting", ...);
test("after re-sign, a second Mac walks the result as accepted", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/resign-rebase.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: re-sign after a rebase instead of merging manifests"`

---

### Task 4: Revert

**Files:**
- Create: `lib/team/signing/revert.ts`
- Test: `lib/team/signing/__tests__/revert.test.ts`

**Interfaces:**
- Consumes: `Outcome` (`tampered` carries `at`, the newest valid link from the forward search), `commitSigned`.
- Produces:
  - `revertScope(o: { git; p; org; record: TrustRecord; scope: ScopeId; signer: Signer; identity; branch }): Promise<{ commit: string } | { skipped: string }>`: puts `at.commit`'s scope files into the index (removing paths added since), signs at `at.seq + 1` with `prev` = `at.manifestHash` (bypassing the "base not accepted" hold, for this one commit only), commits "revert changes to <scope> made outside mattstack". Never resets history. Skips when the signer lacks the role or the scope is no longer tampered after a fresh check.
  - The caller pushes; on a rejected push it runs `checkedPull` and, if the scope is now accepted, drops its revert commit.

- [ ] **Step 1: Write the failing tests**:

```ts
test("a hand edit is reverted to the last valid link and other Macs accept the revert", ...);
test("a stale owner Mac reverts to the newest valid link, keeping links it had not seen", ...);  // Review Focus 4
test("two owners reverting at once end with one revert link", ...);                              // Review Focus 4
test("a member's Mac never reverts", ...);
test("unverifiable, stale-signer and cant-bridge are never reverted", ...);
test("a revert past a huge forged seq signs at the valid seq + 1", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/revert.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: owner Macs revert tampered scopes"`

---

### Task 5: Restore

**Files:**
- Create: `lib/team/signing/restore.ts`
- Modify: `lib/team/signing/checked-pull.ts` (the lost-commit rule below, step 2 of its integrate order)
- Test: `lib/team/signing/__tests__/restore.test.ts`

**Interfaces:**
- Consumes: `TrustRecord` (its accepted commits are still in local git objects), `lineFrom`, `walk`.
- Produces:
  - `restoreRewound(o: { git: Git; record: TrustRecord; tip: string }): Promise<{ result: string; replayed: string[] } | { stopped: { scope: ScopeId; reason: string } } | { nothing: true }>`, all built on a temporary `git worktree add` under a temp folder, never the clone's checkout:
    1. commit each scope to re-play back to its newest link still in the new history (or empty), so that link reappears byte-equal;
    2. re-play this Mac's lost commits after that point in order (`git cherry-pick --allow-empty`), each bringing its original manifest;
    3. before each re-played commit, if its manifest's `prev` already has a different valid successor in the new history, stop before it and return `stopped`;
    4. return the result commit. It signs nothing.
  - The caller pushes `result`, then every Mac (the restoring one included) moves through `checkedPull`.
  - **Leaving lost commits behind** (in `checkedPull`, Task 2): when the clone's `HEAD` is not an ancestor of the checked tip, and `git cherry <tip> HEAD` marks every local-only commit as already present (`-`), the clone moves to the tip with `git reset --keep <tip>`, which keeps uncommitted changes and refuses rather than overwrite them. When some local-only commit is not present upstream (an owner's unpushed change during someone else's restore), `checkedPull` falls through to Task 3's strip, rebase and re-sign, which keeps that change and drops the rest.

- [ ] **Step 1: Write the failing tests**:

```ts
test("a force-push that drops accepted links is restored link for link with original signatures", ...);
test("the restoring Mac lands on the restored tip and its working tree matches HEAD (no reverse diff for the next commit)", ...);
test("a member Mac holding the lost commits lands on the restored tip", ...);
test("the empty commits cherry-pick --allow-empty makes read as present upstream to git cherry; if not, the fall-through rebase still lands the clone on the restored tip", ...);
test("an owner with an unpushed change during someone else's restore keeps the change and lands on the restored tip", ...);
test("a restore re-plays scopes this Mac has no role for, and they verify", ...);
test("a second owner with a longer chain re-plays only what is missing", ...);
test("a re-played link that would lose a fork stops the restore and reports it", ...);
test("restore never runs on a member's Mac", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/restore.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: owner Macs restore rewound history by re-play"`

---

### Task 6: Route every path through the choke points

**Files:**
- Modify: `lib/daemon/home-snapshot.ts` (the team spec's commit uses `commitSigned`; its pull uses `checkedPull`; after a check it runs `revertScope` for tampered scopes and `restoreRewound` for rewound ones on a Mac with the role, then pushes), `lib/daemon/team-snapshots.ts`, `lib/team/org-pull.ts` (`pullOrgClone`), `lib/team/publish.ts`, `lib/team/create.ts` (`commitFiles`), `lib/team/invite.ts` (the `pull --rebase --autostash` at the invite's branch check, and `publishRoster`), `lib/team/join.ts`, `lib/skills/sync.ts` (the pack publish's commit and push, and its pull), rename and share-pack callers of `commitFiles`
- Create: `lib/__tests__/no-unsigned-org-commits.test.ts`
- Test: extend each touched module's tests

**Interfaces:**
- Produces:
  - Each listed site calls `commitSigned` instead of `git commit` and `checkedPull` instead of `git pull`, `git rebase` or `git merge` against the org clone. A `held` result surfaces in that verb's own words ("rt held the pull: widgets was changed outside mattstack").
  - The guard test scans `lib/team`, `lib/skills`, `lib/daemon` and `commands` for `"commit"`, `"pull"`, `"rebase"`, `"merge"` git argv against an org clone path and fails outside `commit-signed.ts`, `checked-pull.ts`, `resign-rebase.ts`, `revert.ts`, `restore.ts` and the conversion script, naming the choke point to use.

- [ ] **Step 1: Write the guard test** and run it. Expected: FAIL, listing today's raw sites (the inventory).
- [ ] **Step 2: Write failing behaviour tests**: an invitee's roster commit is signed and accepted by another Mac; `rt team pull` holds on a tampered tip; the pack publish in `rt skills sync` signs its commit; the daemon reverts a tamper and pushes.
- [ ] **Step 3: Implement** each site.
- [ ] **Step 4: Run** the guard, the behaviour tests and `bun test lib/team lib/skills lib/daemon`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: route every org-clone commit and pull through the choke points"`

---

### Task 7: Key links and removal

**Files:**
- Create: `lib/team/signing/key-links.ts`
- Modify: `commands/team-keys.ts` (register and reset end with a self-service link on a signed org), `lib/team/members.ts` (`membersRemove` goes through `commitSigned`, which already re-signs and deletes the key entry)
- Test: `lib/team/signing/__tests__/key-links.test.ts`, extend `commands/__tests__/team-keys.test.ts` and `lib/team/__tests__/members.test.ts`

**Interfaces:**
- Consumes: `commitSigned`, `parseKeyDirectory`, `KEYS_REL`.
- Produces:
  - `selfServiceKeyLink(o: { git; p; org; record; signer: Signer; username: string; publicKey: string; dropKeys?: string[] }): Promise<string>`: edits only `keys.json[username]` (adds `publicKey`, removes `dropKeys`), signs the org scope with the new key through `commitSigned`, commits. Refuses when the person holds no role.
  - `resignScopesSignedBy(o: { git; p; org; record; signer: Signer; fingerprint: string }): Promise<ScopeId[]>`: every scope whose latest link (local, else accepted) was signed by the key with that fingerprint gets a link with unchanged files, signed by `signer`, in one commit. `rt team keys reset` calls it right after its self-service link, with the old key's fingerprint, so nothing that key last signed reads as stale signer.

- [ ] **Step 1: Write the failing tests**:

```ts
test("register adds the key by a self-service link that other Macs accept", ...);
test("reset swaps the key by a self-service link signed with the new key", ...);
test("a sole owner can reset with no other admin", ...);
test("a reset re-signs the scopes the old key last signed, so another Mac never sees stale signer", ...);
test("removing the last signer of a team re-signs that team and deletes their key entry in one commit", ...); // Review Focus 5
test("a self-service link that also edits roles is refused", ...);
```

- [ ] **Step 2: Run** the touched test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: self-service key links and removal re-signs"`

---

### Task 8: `rt team review`

**Files:**
- Create: `commands/team-review.ts`
- Modify: `commands/team.ts`, command tree registration
- Test: `commands/__tests__/team-review.test.ts`

**Interfaces:**
- Consumes: `loadTrustRecord`, `commitSigned`, `revertScope`.
- Produces: `rt team review <scope> [--json]` (an owner of the scope, an admin or an org owner): shows the held stale-signer change (who signed it, what files changed against the last accepted link), then asks "keep it (re-sign as you) or put it back?". Keep → a link with the tip's files signed by the caller, `prev` = the stale link, built with the same one-commit bypass of the "base not accepted" hold that `revertScope` uses, with the stale link as its base. Put back → `revertScope`. `--keep` and `--put-back` decide without asking and need no TTY (the console's buttons run them); with neither flag it asks at a terminal, and with no TTY it refuses, naming the two flags. With `--json` and neither flag it prints the held change (`{ scope, signer, signedAt, files: { path, change }[], lastAccepted }`) and decides nothing; the console's held change card reads it. Not added to the MCP roster.

- [ ] **Step 1: Write the failing tests**: keep makes the scope accepted on another Mac; put back reverts; a member is refused; `--keep` and `--put-back` work with no TTY; neither flag with no TTY refuses and names the flags; `--json` alone prints the held change and leaves the scope held.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-review.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team review for stale-signer changes"`

---

### Task 9: Owner notices

**Files:**
- Create: `lib/team/signing/notices.ts`
- Modify: `packages/rt-client/src/settings/notification-events.ts` (new event keys, default on), the daemon's check path
- Test: `lib/team/signing/__tests__/notices.test.ts`

**Interfaces:**
- Consumes: outcomes and `mergesDecided` from `checkOrg`; the forge push record where available (plan 2's push-record reader also returns the pusher), else the commit author.
- Produces:
  - Event keys `org.tampered`, `org.staleSigner`, `org.rewound`, `org.restoreStopped`, `org.reverted`, `org.mergePushed`, following the existing event pattern.
  - `noticeFor(kind, scope, pusher: { name: string; verified: boolean }): { key; title; body } | null` with plain sentences from the spec ("widgets was changed outside mattstack by sam (unverified). rt put it back.").
  - Rate limit: one notice per scope and key per hour, kept in the daemon's KV.
  - Recipients: the scope's owners and the org admins only.

- [ ] **Step 1: Write the failing tests**: each kind yields its sentence; an unverified pusher is labelled "(unverified)"; a second notice inside the hour is dropped; a member is never a recipient; a decided merge with no scope change still sends `org.mergePushed`.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/notices.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: owner notices for tamper, rewind, stale signers and merges"`

---

### Task 10: Signing state in `rt team status --json`

**Files:**
- Modify: `commands/team.ts` (the sync half of `rt team status --json`), `lib/daemon/home-snapshot.ts` (the snapshot status it reports), `apps/console/src/shared/settings-sync.ts` (`TeamStatusJson` gains the field, typed only; no UI)
- Test: `commands/__tests__/team-status-signing.test.ts`

**Interfaces:**
- Consumes: `loadTrustRecord`, `orgIsSigned` (plan 3); the hold reason `commitSigned` returns (Task 1); `restoreRewound`'s stop (Task 5).
- Produces: a `signing` field on `rt team status --json`:
  - `null` when the org is not signed on this Mac.
  - Else `{ anchored: boolean; held: HeldScope[]; pushWaitsOn: ScopeId[] }`, where `HeldScope = { scope: ScopeId; reason: "tampered" | "stale-signer" | "rewound" | "restore-stopped" | "waiting" | "cant-bridge" | "unverifiable"; since: string; by: { name: string; verified: boolean } | null; files: string[]; clears: "review" | "anchor" | "adopt" | "recover" | "wait" | "none" }`.
  - `anchored: false` means every shared scope is held until an anchor is accepted (`clears: "anchor"` on each).
  - `pushWaitsOn` lists the scopes whose staged content is waiting because `commitSigned` held them.
  - The human `rt team status` prints one line per held scope with the command that clears it.

- [ ] **Step 1: Write the failing tests**: an unsigned org prints `signing: null`; an unanchored Mac lists every scope with `clears: "anchor"`; a stale-signer scope lists the signer, its files and `clears: "review"`; a save into a held scope appears in `pushWaitsOn`; a tampered scope that was put back reads `reason: "tampered"`, `clears: "none"`.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-status-signing.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test lib/daemon/__tests__/home-snapshot*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: signing state in rt team status --json"`
