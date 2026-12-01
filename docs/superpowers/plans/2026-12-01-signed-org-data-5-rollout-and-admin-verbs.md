# Signed Org Data, Plan 5 of 5: Rollout and Admin Verbs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn signing on: layout 6, the admin-run conversion with its review step, the existing-Mac bootstrap, the team-owner roster change, trial branches, and the two recovery verbs, `rt team recover` and `rt team adopt`.

**Architecture:** `ORG_LAYOUT` moves from 5 to 6 and `READABLE_LAYOUTS` gains 6, so every reader from plans 3 and 4 switches on for converted orgs and older rt holds its pull. The conversion is `scripts/move-to-signed-data.ts` (plans by default, `--write` acts), following the runbook in `skills/rt-settings/SKILL.md`, "Changing the org repo's layout". The bootstrap, recover and adopt verbs are thin commands over plan 1 to 4 functions.

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (Rollout; Recovering an org; Adopt; Writes: trial branches; Goals: team membership)

**Depends on:** plans 1 to 4.

## Global Constraints

- Follow the layout runbook in `skills/rt-settings/SKILL.md` exactly; this is a layout change, never a setup migration (`no-shared-store-migrations` enforces it).
- Read `.claude/rules/settings.md` and `.claude/rules/setup.md` before starting.
- Run tests from the repo root: `bun test lib/team scripts/__tests__/move-to-signed-data.test.ts commands/__tests__/team-recover.test.ts commands/__tests__/team-adopt.test.ts packages/rt-client/src/settings`, then `bun run test:e2e e2e/tests/org-teams.test.ts`.
- `SIGNED_LAYOUT` (plan 3) equals the new `ORG_LAYOUT`, 6.
- The conversion never runs automatically. It plans unless given `--write`, and with `--write` it still shows the review and asks before signing. Tests answer the prompt through an injected `confirm` seam; there is no `--yes` flag.
- The bootstrap is the only place rt trusts state it fetched without an anchor, and only when the signer is an admin or org owner in the Mac's own pre-bump `HEAD`.
- Team owners no longer change team membership from layout 6 on; on layout 5 or below, today's allowance stays.

## Review Focus

1. **A member's Mac that was offline through the conversion and later pulls** must bootstrap from the conversion commit judged by its own pre-bump `HEAD`, not by roles in the fetched tree. Owner: Task 3.
2. **A conversion signed by someone who is not an admin in this Mac's pre-bump `HEAD`** must hold and ask for a re-anchor, never read as tampered. Owner: Task 3.
3. **A team owner on layout 6 running `rt team members set` for their own team** must be refused with "ask an org admin", while the same on layout 5 still works. Owner: Task 4.
4. **`rt team adopt` must refuse a chain that is not valid from a link this Mac already accepted.** Owner: Task 6.
5. **`rt team recover` while any prior owner or admin still has push access** must refuse, and must refuse when push access cannot be read. Owner: Task 5.

---

## File Structure

| File | Responsibility |
|---|---|
| `lib/team/org-marker.ts` | `ORG_LAYOUT = 6`, `READABLE_LAYOUTS` gains 6 |
| `scripts/move-to-signed-data.ts` | The conversion: review, key directory, sign every scope at `seq` 1 |
| `lib/team/signing/bootstrap.ts` | Existing Macs accept the conversion commit |
| `packages/rt-client/src/settings/org-store-guard.ts` | Drop the team-owner roster allowance on layout 6 |
| `lib/team/trial-branch.ts` | Re-sign every scope for a trial; re-sign on return |
| `commands/team-recover.ts` | `rt team recover` |
| `commands/team-adopt.ts` | `rt team adopt <scope>` |
| `skills/rt-settings/SKILL.md`, `docs/settings-architecture.md` | Document layout 6 |

---

### Task 1: Layout 6

**Files:**
- Modify: `lib/team/org-marker.ts`, every test that pins `ORG_LAYOUT` or `READABLE_LAYOUTS` (`rg "ORG_LAYOUT|READABLE_LAYOUTS" lib packages scripts e2e`)
- Test: extend `lib/team/__tests__/org-layout.test.ts`

**Interfaces:**
- Produces: `ORG_LAYOUT = 6`; `READABLE_LAYOUTS = [3, 4, 5, 6]`; `SIGNED_LAYOUT` (plan 3) now equals `ORG_LAYOUT`. `rt team create` writes layout 6 and signs every scope at creation (Task 2's `signAllScopes`).

- [ ] **Step 1: Write the failing tests**: a layout 6 marker reads ready; an rt pinned at 5 (simulate by a test seam) holds its pull on a layout 6 tip; `orgIsSigned` is true at 6 and false at 5.
- [ ] **Step 2: Run** `bun test lib/team/__tests__/org-layout.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then update each test the search found that pins the old number.
- [ ] **Step 4: Run** `bun test lib/team packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: layout 6 (signed org data)"`

---

### Task 2: The conversion script

**Files:**
- Create: `scripts/move-to-signed-data.ts`, `lib/team/signing/sign-all.ts`
- Modify: `lib/team/create.ts` (new orgs sign at creation)
- Test: `scripts/__tests__/move-to-signed-data.test.ts`

**Interfaces:**
- Consumes: `scopesAt`, `signScope`, `parseKeyDirectory`, `keychainSigner`, `listSigningKeys` (plans 1, 2).
- Produces:
  - `signAllScopes(o: { git; identity; branch; signer; keys: KeyDirectory }): Promise<Manifest[]>` (writes `keys.json`, then every scope's `manifest.json` at `seq` 1, into the index)
  - `bun scripts/move-to-signed-data.ts <clone-dir> --admin <username> [--write]`:
    1. refuses unless the clone is on layout 5 and `--admin` is an admin or org owner in its roles;
    2. prints the review: the roles block (owners, admins, team owners, and the commit and author that last changed it), then per scope the files and who last changed each;
    3. builds the key directory from every owner and admin whose forge lists a key titled `mattstack ...` (`listSigningKeys`), and lists who has none yet ("they can sign once they run rt team keys register");
    4. with `--write`, asks for confirmation, then in one commit: drops nothing, writes `keys.json`, signs every scope at `seq` 1 with the admin's keychain key, and writes `layout: 6` in the marker.

- [ ] **Step 1: Write the failing tests** on `orgWorld()` with fake keychain and fake forge seams:

```ts
test("planning prints the roles block first and changes nothing", ...);
test("it refuses a non-admin and a clone not on layout 5", ...);
test("--write signs every scope at seq 1 in one commit and marks layout 6", ...);
test("the result walks as accepted on a second Mac anchored at the conversion commit", ...);
test("owners and admins with no registered key are listed, not blocking", ...);
```

- [ ] **Step 2: Run** `bun test scripts/__tests__/move-to-signed-data.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"scripts: move-to-signed-data conversion"`

---

### Task 3: Existing-Mac bootstrap

**Files:**
- Create: `lib/team/signing/bootstrap.ts`
- Modify: `lib/team/signing/check-org.ts` (no record on a signed org → try the bootstrap before returning `notAnchored`)
- Test: `lib/team/signing/__tests__/bootstrap.test.ts`

**Interfaces:**
- Consumes: `readStoreAt` (`lib/team/org-store-scope.ts`), `rolesFrom`, `verifySig`, `LiveChecks`, `acceptAnchor`-style record creation (plan 3).
- Produces:
  - `bootstrapFromConversion(o: { git; org; branch; identity; preBumpHead: string; tip: string; live: LiveChecks }): Promise<{ record: TrustRecord } | { hold: string }>`:
    - finds the conversion commit: the first commit after `preBumpHead` on the ancestry path to `tip` whose marker says layout 6;
    - judges its org manifest's signer by the roles in `preBumpHead`'s org store (admin or org owner), verifies the signature with a key the forge lists for them (`forgeKeys`), and requires `keyListed` and, where readable, `pushAccess` to be yes;
    - on success creates a record with `mark` = the conversion commit and every scope accepted at `seq` 1, then `checkOrg` walks forward;
    - on failure returns `hold` with "ask an org admin to anchor this Mac"; never tampered.
  - `preBumpHead` is the clone's `HEAD` at the moment the pull gate first sees a layout 6 tip; the gate records it in the trust folder before integrating.

- [ ] **Step 1: Write the failing tests**:

```ts
test("an existing Mac accepts the conversion signed by an admin it knew", ...);
test("a Mac offline through the conversion and later changes bootstraps, then walks forward", ...); // Review Focus 1
test("a conversion signed by someone not an admin in this Mac's pre-bump HEAD holds", ...);         // Review Focus 2
test("roles promoted inside the conversion commit do not count", ...);
test("an unverifiable forge holds without writing a record", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/bootstrap.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `check-org.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: existing Macs bootstrap from the conversion commit"`

---

### Task 4: Team membership moves to admins

**Files:**
- Modify: `packages/rt-client/src/settings/org-store-guard.ts` (`orgStoreChangeRefusal` takes the layout), `lib/team/members.ts`, `lib/team/invite.ts`, `commands/team.ts` (refusal text)
- Test: extend `packages/rt-client/src/settings/__tests__/org-store-guard.test.ts` and `lib/team/__tests__/members.test.ts`

**Interfaces:**
- Produces: `orgStoreChangeRefusal(role, before, after, layout: number)`: at layout 6 and above, a team owner changing any roster `teams` list is refused with "Only an org admin can move people between teams. Ask an org admin."; below 6, today's rule. The verifier in plan 1's `orgLinkRefusal` passes the layout at the link's commit.

- [ ] **Step 1: Write the failing tests**: Review Focus 3 both ways; an admin still moves people at layout 6; the invite path for an invitee already on the roster refuses a team owner at layout 6.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.** Update every caller of `orgStoreChangeRefusal` (`rg "orgStoreChangeRefusal" lib packages`).
- [ ] **Step 4: Run** them plus `bun test lib/team`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: from layout 6 only org admins move people between teams"`

---

### Task 5: `rt team recover`

**Files:**
- Create: `commands/team-recover.ts`
- Modify: `commands/team.ts`, command tree registration
- Test: `commands/__tests__/team-recover.test.ts`

**Interfaces:**
- Consumes: `realLiveChecks`, `keychainSigner`, `signIndex`, `parseKeyDirectory` (plans 2, 4).
- Produces: `rt team recover --owners <u1,u2> [--json]`:
  - refuses unless the caller is repo admin (`repoAdmin` yes) and every owner and admin in the accepted roles block has `pushAccess` "no"; any "unknown" refuses with "rt can't confirm the old owners lost access";
  - writes a roles block naming the new owners, a key directory holding the caller's forge-listed key, and signs the org scope with that key (a recovery link);
  - prints the follow-up: "Re-anchor each member: rt team anchor issue <username>".

- [ ] **Step 1: Write the failing tests**: Review Focus 5 both cases; a successful recovery is accepted by an owner-capable Mac's walk; a read-only member Mac's walk holds at the recovery link as can't bridge; non-admin refused.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-recover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team recover"`

---

### Task 6: `rt team adopt`

**Files:**
- Create: `commands/team-adopt.ts`
- Modify: `commands/team.ts`, command tree registration
- Test: `commands/__tests__/team-adopt.test.ts`

**Interfaces:**
- Consumes: `walk`, `loadTrustRecord`, `saveTrustRecord`.
- Produces: `rt team adopt <scope> [--yes] [--json]` (org owner only):
  - shows both chains for the scope: the one in history (links, signers) and the one this Mac holds but could not re-play;
  - on confirmation, replaces this Mac's accepted link for that scope with the newest link of the history chain, but only when that chain is valid by the normal rules from some link this Mac had already accepted; otherwise refuses;
  - logs the adopt in the record (`adopted: [{ scope, at, by }]`);
  - prints the follow-up: re-apply lost changes as new signed changes, and re-anchor Macs that stay rewound.
  - When the history chain no longer names the caller as an owner, refuses and prints the exit: remove the other person's push access on the forge, then `rt team recover`.

- [ ] **Step 1: Write the failing tests**: adopt after a stopped restore makes the scope accepted; Review Focus 4; a chain that removed the caller refuses with the recover hint; a non-owner is refused.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-adopt.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team adopt"`

---

### Task 7: Trial branches

**Files:**
- Modify: `lib/team/trial-branch.ts` (`useBranch`)
- Test: extend `lib/team/__tests__/trial-branch.test.ts` (or create it if absent)

**Interfaces:**
- Consumes: `signIndex`, `loadTrustRecord`, trust records per branch (plan 3).
- Produces:
  - Making a trial on a signed org: after creating the branch, re-signs every scope for the trial's name (`prev` = the data-branch manifest) in one commit, and starts a trust record for the trial branch from the data branch's record.
  - Returning to the data branch with trial content to keep: the admin's rt re-signs each changed scope on the data branch at its data-branch `seq` + 1. Trial manifests never verify on the data branch (plan 1 identity check).

- [ ] **Step 1: Write the failing tests**: a new trial walks as accepted on the admin's Mac; a trial manifest merged or cherry-picked onto the data branch reads as tampered; returning with changes re-signs on the data branch and walks as accepted.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test lib/team`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: trial branches re-sign for their own name"`

---

### Task 8: Docs and the end-to-end check

**Files:**
- Modify: `skills/rt-settings/SKILL.md` (layout 6 in the runbook list, with `bun scripts/move-to-signed-data.ts <clone-dir> --admin <username>`), `docs/settings-architecture.md` (signed org data: what is signed, the trust record, anchors, the verbs), `.claude/rules/settings.md` (one paragraph pointing at the spec)
- Test: `e2e/tests/org-teams.test.ts` (extend)

- [ ] **Step 1: Write the failing e2e test**: create an org (layout 6, signed at creation), invite and join a second home (anchored by the invite), a team owner changes their team's settings, the second home sees the change; a hand edit at the origin is ignored on the second home and reverted by the owner's next pull.
- [ ] **Step 2: Run** `bun run test:e2e e2e/tests/org-teams.test.ts`. Expected: FAIL on the new case.
- [ ] **Step 3: Fix** whatever the e2e exposes; update the docs.
- [ ] **Step 4: Run** the e2e file, then `bun run test` and `bun run check`. Expected: PASS.
- [ ] **Step 5: Commit** `"docs: signed org data and layout 6"`
