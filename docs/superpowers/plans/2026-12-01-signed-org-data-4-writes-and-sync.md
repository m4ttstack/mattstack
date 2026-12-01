# Signed Org Data, Plan 4 of 5: Writes and Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every rt write to shared data is signed in the same commit, every pull is checked before it is integrated, rebases re-sign instead of text-merging manifests, owner Macs revert tampering and restore rewinds, removals re-sign, and owners hear about all of it.

**Architecture:** One signing helper (`sign-writes.ts`) is called from the daemon's commit cycle (through a new `beforeCommit` hook on `SnapshotSpec` in `lib/daemon/home-snapshot.ts`) and from `publishTeam`. The pull's existing `gate` hook runs `checkOrg` (plan 3) on the fetched ref before integration. Revert and restore are separate modules the daemon runs after a check, only on a Mac with the role. All of it is inert on an unsigned org (`orgIsSigned` false).

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (Writes; Reverting and restoring; Outcomes; Keys: self-service, reset, promotion, removal re-sign)

**Depends on:** plan 1 (`signScope`, `walk`, `scopesAt`), plan 2 (`keychainSigner`, `realLiveChecks`, forge keys), plan 3 (`checkOrg`, `TrustRecord`, `orgIsSigned`).

## Global Constraints

- Read `.claude/rules/daemon.md`, `.claude/rules/settings.md` and `.claude/rules/team-switchboard.md` before starting.
- Run tests from the repo root: `bun test lib/team/signing lib/daemon/__tests__/home-snapshot*.test.ts lib/team/__tests__/publish.test.ts lib/team/__tests__/members.test.ts commands/__tests__/team-keys.test.ts`.
- Daemon tests never start a real daemon; they drive `startSnapshot` with fake deps as the existing snapshot tests do.
- `manifest.json` is never text-merged by git. No code path runs a rebase while a local commit changes a manifest.
- Only a `tampered` outcome leads to a revert and only `rewound` to a restore, and only on a Mac whose signer holds the role for that scope. A restore signs nothing.
- A Mac signs only on top of an accepted base: a write into a tampered scope reverts first, then signs the write on top.
- A member's rt never signs; the daemon never auto-commits into a scope this Mac has no role for (already true through `ownedRoots`).
- Notices for one scope are rate-limited to one per kind per hour.
- On an unsigned org every behaviour in this plan is off and existing tests pass unchanged.

## Review Focus

1. **A local unpushed signed change plus a colleague's push to the same scope**: after the pull, the local change is re-signed at the colleague's `seq` + 1, and no rebase conflict on `manifest.json` ever stops the clone. Owner: Task 3.
2. **Two owner Macs reverting the same tamper at once**: the second drops its revert after rebasing; the scope ends with one revert link. Owner: Task 4.
3. **A stale owner Mac (offline through two legitimate changes) seeing a tamper** reverts to the newest valid link, not its own older state. Owner: Task 4.
4. **A restore whose next re-played link would land after a different valid link with the same `prev`** stops before it and sends the "restore stopped" notice. Owner: Task 5.
5. **`rt team members remove` of the last signer of a team scope** re-signs that scope in the same commit, so other Macs never see a stale-signer outcome for it. Owner: Task 6.

---

## File Structure

| File | Responsibility |
|---|---|
| `lib/team/signing/sign-writes.ts` | Sign every changed scope in the index against its accepted manifest |
| `lib/daemon/home-snapshot.ts` | `beforeCommit` hook; the gate calls `checkOrg`; rebase re-sign |
| `lib/team/signing/resign-rebase.ts` | Strip manifest changes before a rebase, re-sign after |
| `lib/team/signing/revert.ts` | Build and commit a revert link |
| `lib/team/signing/restore.ts` | Re-play lost commits after a rewind |
| `lib/team/signing/key-links.ts` | Self-service key links; removal and demotion re-signs |
| `lib/team/signing/notices.ts` | Owner notices for tampered, stale signer, rewound, restore stopped |
| `lib/team/publish.ts`, `lib/team/members.ts`, `commands/team-keys.ts` | Call the above |

---

### Task 1: Signing writes

**Files:**
- Create: `lib/team/signing/sign-writes.ts`
- Test: `lib/team/signing/__tests__/sign-writes.test.ts`

**Interfaces:**
- Consumes: `scopesAt`, `signScope`, `manifestPath`, `serializeManifest`, `orgLinkRefusal`, `teamLinkRefusal`, `classifyOrgLink` (plan 1); `TrustRecord` (plan 3); `Signer`.
- Produces:
  - `signIndex(o: { git: Git; record: TrustRecord; signer: Signer; identity: OrgIdentity; branch: string }): Promise<{ signed: ScopeId[]; refused: { scope: ScopeId; why: string }[] }>`: writes the index to a tree (`git write-tree`), finds each scope whose entries differ from its accepted manifest's files, refuses scopes whose accepted outcome is not `accepted`, or whose authority check fails for this signer against the accepted org state, and for the rest writes a manifest with `prev` = the accepted manifest into the index (`git update-index --add --cacheinfo`). It never touches the working tree beyond the manifest files.

- [ ] **Step 1: Write the failing tests** on `chainWorld()`:

```ts
test("an admin's staged change to the org store is signed at accepted seq + 1", ...);
test("a team owner's staged change to their team is signed; one to another team is refused", ...);
test("a change to a tampered scope is refused (revert comes first)", ...);
test("an unchanged scope is not re-signed", ...);
test("a change touching two scopes signs both in one index", ...);
test("the signed index passes the walk on a second Mac", ...);   // run walk() from a copy of the record; expect accepted
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/sign-writes.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `sign-writes.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: sign staged changes against the accepted state"`

---

### Task 2: The daemon signs commits and checks pulls

**Files:**
- Modify: `lib/daemon/home-snapshot.ts` (`SnapshotSpec.beforeCommit?: () => Promise<{ refused: string[] }>`, called after staging and before `git commit`; `teamSnapshotSpec` wires it and wires the `gate` to run `checkOrg` before `layoutGate`), `lib/team/publish.ts` (call `signIndex` before its commit)
- Test: extend `lib/daemon/__tests__/home-snapshot*.test.ts` (team spec cases) and `lib/team/__tests__/publish.test.ts`

**Interfaces:**
- Consumes: `signIndex` (Task 1), `checkOrg`, `loadTrustRecord`, `orgIsSigned` (plan 3), `keychainSigner`, `realLiveChecks` (plan 2).
- Produces:
  - `beforeCommit` on the team spec: unsigned org → no-op; signed → `signIndex`; refused scopes are unstaged (`git restore --staged`) and kept dirty, and the status sentence says why ("held: widgets is waiting for an owner to restore it").
  - The gate on a signed org: `checkOrg({ tip: <remote-tracking ref>, head: "HEAD" })` and save the record; it returns no verdict of its own (readers already use the accepted state), so `layoutGate` still decides holds.
  - `publishTeam` signs before committing, with the same refusal handling.

- [ ] **Step 1: Write the failing tests**:

```ts
test("team spec on an unsigned org commits exactly as before", ...);
test("team spec on a signed org adds the manifest to the auto-commit", ...);
test("a refused scope stays dirty and the status names why", ...);
test("the gate records the fetched tip's outcomes before integration", ...);
test("the gate never holds a pull on its own", ...);
test("rt team publish signs before committing", ...);
```

- [ ] **Step 2: Run** the touched test files. Expected: FAIL.
- [ ] **Step 3: Implement.** The gate's `checkOrg` runs under the same git lock the pull already holds.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"daemon: sign auto-commits and check fetched tips on a signed org"`

---

### Task 3: Rebase re-sign

**Files:**
- Create: `lib/team/signing/resign-rebase.ts`
- Modify: `lib/daemon/home-snapshot.ts` (the `ahead > 0` rebase branch)
- Test: `lib/team/signing/__tests__/resign-rebase.test.ts`, extend the snapshot tests

**Interfaces:**
- Consumes: `signIndex`.
- Produces:
  - `stripLocalManifests(git: Git, base: string): Promise<{ stripped: boolean }>`: when local commits since `base` (the merge base with the remote-tracking ref) change any manifest, soft-resets to `base`, restores every manifest path to its `base` version, and recommits the content as one commit with the first local commit's message. No-op when no local commit touched a manifest.
  - `resignAfterRebase(o: { git; record; signer; identity; branch }): Promise<void>`: after a successful rebase, stages nothing new, runs `signIndex` against the record the gate just saved (whose accepted state is the remote tip), and amends the rebased commit with the manifests.
  - The pull path: `ahead > 0` on a signed org → `stripLocalManifests`, rebase, then `resignAfterRebase`. A content conflict still stops as today.

- [ ] **Step 1: Write the failing tests**:

```ts
test("a local signed change and a colleague's push to the same scope rebase cleanly and re-sign at their seq + 1", ...); // Review Focus 1
test("local commits that never touched a manifest rebase exactly as today", ...);
test("a content conflict still stops the rebase as today", ...);
test("after re-sign, a second Mac walks the result as accepted", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/resign-rebase.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus the snapshot tests. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: re-sign after a rebase instead of merging manifests"`

---

### Task 4: Revert

**Files:**
- Create: `lib/team/signing/revert.ts`
- Modify: `lib/daemon/team-snapshots.ts` (after a pull's check, run reverts for tampered scopes this Mac may sign, then push)
- Test: `lib/team/signing/__tests__/revert.test.ts`

**Interfaces:**
- Consumes: `Outcome` (`tampered` carries `at`, the newest valid link from the forward search), `writeScopeCopy`, `signScope`, `signIndex`.
- Produces:
  - `revertScope(o: { git: Git; record: TrustRecord; scope: ScopeId; signer: Signer; identity: OrgIdentity; branch: string }): Promise<{ commit: string } | { skipped: string }>`: checks out the files of `at.commit`'s scope into the index (removing paths added since), signs at `at.seq + 1` with `prev` = `at.manifestHash`, commits "revert changes to <scope> made outside mattstack", never resets history. Skips with a reason when this Mac's signer lacks the role, or when the scope is no longer tampered after a fresh fetch.
  - The daemon pushes the revert; on a rejected push it pulls (which rebases and re-checks) and, if the scope is now accepted, drops its revert commit.

- [ ] **Step 1: Write the failing tests**:

```ts
test("a hand edit is reverted to the last valid link and other Macs accept the revert", ...);
test("a stale owner Mac reverts to the newest valid link, keeping links it had not seen", ...); // Review Focus 3
test("two owners reverting at once end with one revert link", ...);                            // Review Focus 2
test("a member's Mac never reverts", ...);
test("an unverifiable or stale-signer outcome is never reverted", ...);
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
- Modify: `lib/daemon/team-snapshots.ts` (run a restore for rewound scopes on a Mac with a role)
- Test: `lib/team/signing/__tests__/restore.test.ts`

**Interfaces:**
- Consumes: `TrustRecord` (its accepted commits are still in local git objects), `lineFrom`, `walk`.
- Produces:
  - `restoreRewound(o: { git: Git; record: TrustRecord; tip: string }): Promise<{ replayed: string[] } | { stopped: { scope: ScopeId; reason: string } } | { nothing: true }>`:
    1. For each scope to re-play, commits it back to its newest link still in the new history (or empty), so that link reappears byte-equal;
    2. re-plays this Mac's lost commits after that point in order (`git cherry-pick --allow-empty` of each, on a detached work tree from `git worktree add` under a temp folder, never the shared clone's checkout), each bringing its original manifest;
    3. before each re-played commit, checks whether its manifest's `prev` already has a different valid successor in the new history; if so, stops before it and returns `stopped`;
    4. moves the branch to the result for the daemon to push. It signs nothing.
  - After a restore, the record's accepted commits and the pack pins move to the re-played commits (plan 3's `applyWalk` does this on the next check).

- [ ] **Step 1: Write the failing tests**:

```ts
test("a force-push that drops accepted links is restored link for link with original signatures", ...);
test("a restore re-plays scopes this Mac has no role for, and they verify", ...);
test("a second owner with a longer chain re-plays only what is missing", ...);
test("a re-played link that would lose a fork stops the restore and reports it", ...);  // Review Focus 4
test("restore never runs on a member's Mac", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/restore.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: owner Macs restore rewound history by re-play"`

---

### Task 6: Key links and removal re-signs

**Files:**
- Create: `lib/team/signing/key-links.ts`
- Modify: `commands/team-keys.ts` (register and reset end with a self-service link), `lib/team/members.ts` (`membersRemove` re-signs), the `mattstack.org` write path for demotions and promotions
- Test: `lib/team/signing/__tests__/key-links.test.ts`, extend `commands/__tests__/team-keys.test.ts` and `lib/team/__tests__/members.test.ts`

**Interfaces:**
- Consumes: `signIndex`, `parseKeyDirectory`, `KEYS_REL`, `promotedOwners`, `listSigningKeys`.
- Produces:
  - `selfServiceKeyLink(o: { git; record; signer: Signer; username: string; publicKey: string; dropKeys?: string[] }): Promise<string>`: edits only `keys.json[username]` (adds `publicKey`, removes `dropKeys`), signs the org scope with the new key, commits. Refuses when the person holds no role.
  - `resignScopesSignedBy(o: { git; record; signer: Signer; username: string }): Promise<ScopeId[]>`: every scope whose accepted manifest names `username` as signer gets a link with unchanged files, signed by `signer`, in one commit.
  - `membersRemove`, a demotion in `mattstack.org`, and `rt team keys reset` call `resignScopesSignedBy` in the same commit as their own change.
  - A promotion to org owner drops, in the same link, every directory key of the promoted person that `listSigningKeys` does not return.

- [ ] **Step 1: Write the failing tests**:

```ts
test("register adds the key by a self-service link that other Macs accept", ...);
test("reset swaps the key by a self-service link signed with the new key", ...);
test("a sole owner can reset with no other admin", ...);
test("removing the last signer of a team re-signs that team in the same commit", ...);   // Review Focus 5
test("a promotion drops the promoted person's keys the forge does not list", ...);
test("a self-service link that also edits roles is refused", ...);
```

- [ ] **Step 2: Run** the touched test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: self-service key links and removal re-signs"`

---

### Task 7: Owner notices

**Files:**
- Create: `lib/team/signing/notices.ts`
- Modify: `packages/rt-client/src/settings/notification-events.ts` (new event keys, default on), the daemon's check path
- Test: `lib/team/signing/__tests__/notices.test.ts`

**Interfaces:**
- Consumes: outcomes from `checkOrg`; the forge push record where available (GitHub `GET /repos/{o}/{r}/activity?ref=<branch>`, GitLab project push events), else the commit author.
- Produces:
  - Event keys `org.tampered`, `org.staleSigner`, `org.rewound`, `org.restoreStopped`, `org.reverted`, following the existing event pattern.
  - `noticeFor(outcome, scope, pusher: { name: string; verified: boolean }): { key; title; body } | null` with plain sentences from the spec ("widgets was changed outside mattstack by sam (unverified). rt put it back.").
  - Rate limit: one notice per scope and key per hour, kept in the daemon's KV.
  - Notices go to the scope's owners and the org admins only.

- [ ] **Step 1: Write the failing tests**: each outcome yields its sentence; an unverified pusher is labelled "(unverified)"; a second notice inside the hour is dropped; a member is never a recipient.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/notices.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: owner notices for tamper, rewind and stale signers"`
