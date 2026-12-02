# Signed Org Data, Plan 5 of 5: Rollout and Admin Verbs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn signing on: signing at org creation, the admin-run conversion with its review step, the existing-Mac bootstrap, the team-owner roster change, trial branches, `rt team recover` and `rt team adopt`, and last, layout 6.

**Architecture:** Everything that writes or reads a signed org is built and tested first against orgs whose marker says 6 (plans 3 and 4 already key on `SIGNED_LAYOUT`, the literal 6). Only the final code task moves `ORG_LAYOUT` from 5 to 6 and adds 6 to `READABLE_LAYOUTS`, so the suite stays green at every commit and older rt holds its pull once a converted org appears. The conversion is `scripts/move-to-signed-data.ts`, following the runbook in `skills/rt-settings/SKILL.md`, "Changing the org repo's layout".

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (Rollout; Recovering an org; Adopt; Writes: trial branches; Goals: team membership)

**Depends on:** plans 1 to 4.

## Global Constraints

- Follow the layout runbook in `skills/rt-settings/SKILL.md`; this is a layout change, never a setup migration (`no-shared-store-migrations` enforces it).
- Read `.claude/rules/settings.md`, `.claude/rules/setup.md` and `.claude/rules/mcp-and-gates.md` before starting.
- Run tests from the repo root: `bun test lib/team scripts/__tests__/move-to-signed-data.test.ts commands/__tests__/team-recover.test.ts commands/__tests__/team-adopt.test.ts packages/rt-client/src/settings`, then `bun run test:e2e e2e/tests/org-teams.test.ts`.
- The conversion never runs automatically. It plans unless given `--write`, and with `--write` it shows the review and asks before signing. Tests answer through an injected `confirm` seam; there is no `--yes`.
- The bootstrap is the only place rt trusts fetched state without an anchor, only once per Mac, and only when the signer is an admin or org owner in the Mac's own pre-bump `HEAD`.
- Every Mac that signs an org into being (create, convert, recover) writes its own trust record in the same step.
- `rt team adopt` asks at a terminal, has no `--yes`, and is never on the agent verb roster.
- Team owners stop changing team membership at layout 6; at 5 or below, today's allowance stays.

## Review Focus

1. **A member's Mac that took the conversion through `rt team pull` (not the daemon)** must bootstrap from the conversion commit judged by its own pre-bump `HEAD`. Owner: Task 3.
2. **A conversion signed by someone who is not an admin in this Mac's pre-bump `HEAD`** must hold and ask for a re-anchor, never read as tampered; a Mac that already bootstrapped once and lost its record must ask for a re-anchor, not bootstrap again. Owner: Task 3.
3. **A team owner on layout 6 running `rt team members set` for their own team** is refused with "ask an org admin", while the same on layout 5 still works. Owner: Task 4.
4. **`rt team adopt` must refuse a chain that is not valid from a link this Mac already accepted.** Owner: Task 6.
5. **`rt team recover` while any prior owner or admin still has push access, or when that cannot be read,** must refuse. Owner: Task 5.

---

## File Structure

| File | Responsibility |
|---|---|
| `lib/team/signing/sign-all.ts` | Write the key directory and sign every scope at `seq` 1; write the signer's own trust record |
| `lib/team/create.ts` | New orgs are signed at creation (marker 6 once Task 8 lands) |
| `scripts/move-to-signed-data.ts` | The conversion: review, key directory, sign every scope at `seq` 1 |
| `lib/team/signing/bootstrap.ts` | Existing Macs accept the conversion commit, once |
| `packages/rt-client/src/settings/org-store-guard.ts` | Drop the team-owner roster allowance at layout 6 |
| `commands/team-recover.ts` | `rt team recover` |
| `commands/team-adopt.ts` | `rt team adopt <scope>` |
| `lib/team/trial-branch.ts` | Re-sign every scope for a trial |
| `lib/team/org-marker.ts` | `ORG_LAYOUT = 6`, `READABLE_LAYOUTS` gains 6 (last) |
| `skills/rt-settings/SKILL.md`, `docs/settings-architecture.md` | Document layout 6 |

---

### Task 1: Signing everything at once

**Files:**
- Create: `lib/team/signing/sign-all.ts`
- Test: `lib/team/signing/__tests__/sign-all.test.ts`

**Interfaces:**
- Consumes: `scopesAt`, `signScope`, `KEYS_REL` (plan 1); `saveTrustRecord`, `writeScopeCopy` (plan 3); `Signer`.
- Produces:
  - `signAllScopes(o: { git: Git; identity: OrgIdentity; branch: string; signer: Signer; keys: KeyDirectory; markerLayout: 6 }): Promise<{ manifests: Manifest[] }>`: writes `keys.json` and `layout: 6` in the marker, then every scope's `manifest.json` at `seq` 1, into the index.
  - `recordSignedOrigin(o: { git; org; identity; branch; commit: string }): Promise<TrustRecord>`: the signing Mac's own record, `start` = `mark` = `commit`, each scope accepted at the manifest present at that commit (whatever its `seq`: 1 after create or convert, higher after recover or a trial), and writes the one-time bootstrap marker (`trust/<org>/bootstrapped`), so this Mac never bootstraps.

- [ ] **Step 1: Write the failing tests** on `orgWorld()`: every scope signed at `seq` 1 verifies; the signer's record serves every scope from the tree; a second Mac anchored at that commit walks it as accepted.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/sign-all.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: sign every scope at once and record the origin"`

---

### Task 2: The conversion script and signed creation

**Files:**
- Create: `scripts/move-to-signed-data.ts`
- Modify: `lib/team/create.ts` (when creating at layout 6, call `signAllScopes` and `recordSignedOrigin`; `rt team create` keeps writing `ORG_LAYOUT`, so this activates with Task 8)
- Test: `scripts/__tests__/move-to-signed-data.test.ts`, extend `lib/team/__tests__/create.test.ts`

**Interfaces:**
- Consumes: Task 1; `keychainSigner`, `listSigningKeys` (plan 2).
- Produces: `bun scripts/move-to-signed-data.ts <clone-dir> --admin <username> [--write]`:
  1. refuses unless the clone is on layout 5 and `--admin` is an admin or org owner in its roles;
  2. prints the review: the roles block first (owners, admins, team owners, and the commit and author that last changed it), then per scope the files and who last changed each;
  3. builds the key directory from every signing key the forge lists for each owner and admin (`listSigningKeys`), and lists who has none yet ("they can sign once they run rt team keys register");
  4. with `--write`, asks to confirm, then in one commit: `signAllScopes` with the admin's keychain key; then `recordSignedOrigin` for the admin's Mac; then pushes.
  - `rt team create` at layout 6 does steps 3 and 4 for the creator, with no review (there is nothing yet to review).

- [ ] **Step 1: Write the failing tests** with fake keychain and fake forge seams:

```ts
test("planning prints the roles block first and changes nothing", ...);
test("it refuses a non-admin and a clone not on layout 5", ...);
test("--write signs every scope at seq 1 in one commit, marks layout 6 and writes the admin's record", ...);
test("the converted org walks as accepted on a second Mac anchored at the conversion commit", ...);
test("owners and admins with no signing key are listed, not blocking", ...);
test("rt team create at layout 6 signs and records the creator's org (seam forces layout 6)", ...);
```

- [ ] **Step 2: Run** the test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"scripts: move-to-signed-data conversion; signed creation"`

---

### Task 3: Existing-Mac bootstrap

**Files:**
- Create: `lib/team/signing/bootstrap.ts`
- Modify: `lib/team/signing/check-org.ts` (no record on a signed org → try the bootstrap before returning `notAnchored`)
- Test: `lib/team/signing/__tests__/bootstrap.test.ts`

**Interfaces:**
- Consumes: `readStoreAt` (`lib/team/org-store-scope.ts`), `rolesFrom`, `verifySig`, `checkShape`, `scopesAt`, `LiveChecks`; `preBumpHead` saved by plan 4's `checkedPull` on every path that moves the clone.
- Produces:
  - `bootstrapFromConversion(o: { git; org; branch; identity; tip: string; live: LiveChecks }): Promise<{ record: TrustRecord } | { hold: string }>`:
    - refuses (hold, "ask an org admin to re-anchor this Mac") when a bootstrap marker file exists in the trust folder: a Mac bootstraps once;
    - reads `preBumpHead` from the trust folder; none → hold;
    - any layout-6 marker in `preBumpHead`'s own history → hold ("ask an org admin to re-anchor this Mac"), so a Mac that already sits past a forged marker change never bootstraps onto a later forged conversion;
    - otherwise the candidates are the layout-6 commits on `ancestryPath(preBumpHead, tip)`, earliest first; the conversion is the earliest candidate that passes every check below, so a hand edit flipping the marker before the real conversion cannot block every Mac's bootstrap;
    - for **every** scope at that commit: `checkShape` at `seq` 1, signature verified against a key the forge lists for the signer (`forgeKeys`); the signer must be an admin or org owner in `preBumpHead`'s org store roles, with `keyListed` yes and `pushAccess` yes (`unreadable` skips the push part);
    - on success writes the bootstrap marker and a record with `start` = `mark` = the conversion commit and every scope accepted at `seq` 1, then `checkOrg` walks forward;
    - on any failure, hold with "ask an org admin to anchor this Mac"; never tampered.

- [ ] **Step 1: Write the failing tests**:

```ts
test("an existing Mac accepts the conversion signed by an admin it knew", ...);
test("a Mac that took the conversion via rt team pull bootstraps, then walks forward", ...);   // Review Focus 1
test("a conversion signed by someone not an admin in this Mac's pre-bump HEAD holds", ...);     // Review Focus 2
test("a Mac that bootstrapped once and lost its record asks for a re-anchor", ...);             // Review Focus 2
test("a team scope at the conversion with a bad signature holds the bootstrap", ...);
test("roles promoted inside the conversion commit do not count", ...);
test("an unverifiable forge holds without writing a record", ...);
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/bootstrap.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `check-org.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: existing Macs bootstrap from the conversion commit, once"`

---

### Task 4: Team membership moves to admins

**Files:**
- Modify: `packages/rt-client/src/settings/org-store-guard.ts` (`orgStoreChangeRefusal` takes the layout), `lib/team/members.ts`, `lib/team/invite.ts`, `commands/team.ts` (refusal text), plan 1's `orgLinkRefusal` call site (passes `OrgState.layout`)
- Test: extend `packages/rt-client/src/settings/__tests__/org-store-guard.test.ts`, `lib/team/__tests__/members.test.ts`, `lib/team/signing/__tests__/authority.test.ts`

**Interfaces:**
- Produces: `orgStoreChangeRefusal(role, before, after, layout: number)`: at layout 6 and above, a team owner changing any roster `teams` list is refused with "Only an org admin can move people between teams. Ask an org admin."; below 6, today's rule.

- [ ] **Step 1: Write the failing tests**: Review Focus 3 both ways; an admin still moves people at layout 6; the invite path for an invitee already on the roster refuses a team owner at layout 6; plan 1's verifier treats a team owner's roster change at layout 6 as tampered.
- [ ] **Step 2: Run** the test files. Expected: FAIL.
- [ ] **Step 3: Implement**, updating every caller (`rg "orgStoreChangeRefusal" lib packages`).
- [ ] **Step 4: Run** them plus `bun test lib/team`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: from layout 6 only org admins move people between teams"`

---

### Task 5: `rt team recover`

**Files:**
- Create: `commands/team-recover.ts`
- Modify: `commands/team.ts`, command tree registration
- Test: `commands/__tests__/team-recover.test.ts`

**Interfaces:**
- Consumes: `realLiveChecks`, `keychainSigner`, `commitSigned`, `recordSignedOrigin`, `walk`.
- Produces: `rt team recover --owners <u1,u2> [--json]`, runnable from a fresh clone with no trust record (the spec's case: every owner gone, an IT admin who never joined):
  - the prior owners and admins are taken from the caller's trust record when it has one, else from the roles block of the newest org manifest at the tip whose own signature verifies against the key directory at its commit (it need not be accepted: the check below is about forge access, which the forge answers, not the repo);
  - refuses unless the caller is repo admin (`repoAdmin` yes) and every one of those prior owners and admins has `pushAccess` "no"; any "unknown" or "unreadable" refuses with "rt can't confirm the old owners lost access";
  - writes a roles block naming the new owners and a key directory holding the caller's forge-listed key, builds the recovery link directly with `signScope` (not `commitSigned`, which needs a record), `prev` = the tip org manifest it verified, commits, pushes, and writes the caller's own record with `recordSignedOrigin`;
  - prints the follow-up: "Re-anchor each member: rt team anchor issue <username>".

- [ ] **Step 1: Write the failing tests**: Review Focus 5 (push access yes → refused; unreadable → refused); a successful recovery from a fresh clone is accepted by an owner-capable Mac's walk; a read-only member Mac's walk holds at the recovery link as can't bridge; a non-admin is refused.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-recover.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team recover"`

---

### Task 6: `rt team adopt`

**Files:**
- Create: `commands/team-adopt.ts`
- Modify: `commands/team.ts`, command tree registration, the MCP roster guard test (adopt absent)
- Test: `commands/__tests__/team-adopt.test.ts`

**Interfaces:**
- Consumes: `walk` with `choices` (plan 1), `loadTrustRecord`, `saveTrustRecord`, `TrustRecord.choices` and `adopted` (plan 3), `checkOrg`.
- Produces: `rt team adopt <scope>` (org owner only, terminal only):
  - finds what is stuck for the scope: a stopped restore, an undecided merge, or a fork the owner wants to overturn;
  - shows the candidates side by side (links, signers, files changed);
  - after the owner picks and confirms, adds a `Choice` to `record.choices` and an entry to `record.adopted`, then runs `checkOrg`; the walk accepts the chosen side only when it is valid by the normal rules from a link this Mac had already accepted, otherwise adopt refuses and removes the choice;
  - for a stopped restore, the choice keeps the history's chain, and the follow-up says to re-apply lost changes as new signed changes and re-anchor Macs that stay rewound;
  - the follow-up always says: this choice lives on this Mac only; other Macs follow it only through an anchor issued after it (`rt team anchor issue <username>`);
  - when the chosen chain no longer names the caller as an org owner, refuses and prints the exit: remove the other person's push access on the forge, then `rt team recover`;
  - no `--yes`; refuses when stdin is not a TTY.

- [ ] **Step 1: Write the failing tests**: adopt after a stopped restore makes the scope accepted; adopt picks a side of an undecided merge; Review Focus 4; a chain that removed the caller refuses with the recover hint; a non-owner is refused; no TTY refuses; the MCP roster does not list adopt.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-adopt.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team adopt"`

---

### Task 7: Trial branches

**Files:**
- Modify: `lib/team/trial-branch.ts` (`useBranch`)
- Test: extend `lib/team/__tests__/trial-branch.test.ts` (create it if absent)

**Interfaces:**
- Consumes: `commitSigned`, `loadTrustRecord`, `saveTrustRecord`, `recordSignedOrigin`.
- Produces:
  - Making a trial on a signed org: after creating the branch, `commitSigned` re-signs every scope for the trial's branch name (`prev` = the data-branch manifest, identity naming the trial), and the admin's Mac starts a trust record for the trial branch with that commit as `start`.
  - Returning to the data branch: `rt team branch use` never carries trial commits back, as today. Whatever the admin then changes on the data branch goes through `commitSigned` like any write. Trial manifests never verify on the data branch (plan 1 identity check).

- [ ] **Step 1: Write the failing tests**: a new trial walks as accepted on the admin's Mac; a trial manifest merged or cherry-picked onto the data branch reads as tampered; switching back serves the data branch's record.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again plus `bun test lib/team`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: trial branches re-sign for their own name"`

---

### Task 8: Layout 6

**Files:**
- Modify: `lib/team/org-marker.ts`, every test that pins `ORG_LAYOUT` or `READABLE_LAYOUTS` (`rg "ORG_LAYOUT|READABLE_LAYOUTS" lib packages scripts e2e`)
- Test: extend `lib/team/__tests__/org-layout.test.ts`

**Interfaces:**
- Produces: `ORG_LAYOUT = 6`; `READABLE_LAYOUTS = [3, 4, 5, 6]`. `SIGNED_LAYOUT` stays the literal 6 and now equals `ORG_LAYOUT`. `rt team create` now writes layout 6 and, through Task 2, signs and records.

- [ ] **Step 1: Write the failing tests**: a layout 6 marker reads ready; an rt pinned at 5 (test seam) holds its pull on a layout 6 tip; `orgIsSigned` is true at 6.
- [ ] **Step 2: Run** `bun test lib/team/__tests__/org-layout.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, then update each test the search found that pins the old number.
- [ ] **Step 4: Run** `bun test lib/team packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: layout 6 (signed org data)"`

---

### Task 9: Docs and the end-to-end check

**Files:**
- Modify: `skills/rt-settings/SKILL.md` (layout 6 in the runbook list with `bun scripts/move-to-signed-data.ts <clone-dir> --admin <username>`, and one line: every future `scripts/move-*.ts` signs as its last step through `commitSigned`), `docs/settings-architecture.md` (signed org data: what is signed, the trust record, anchors, the verbs), `.claude/rules/settings.md` (one paragraph pointing at the spec)
- Test: `e2e/tests/org-teams.test.ts` (extend)

- [ ] **Step 1: Write the failing e2e test**: create an org (layout 6, signed at creation), invite and join a second home (anchored by the invite), a team owner changes their team's settings and the second home sees it; a hand edit at the origin is ignored on the second home and reverted by the owner's next pull.
- [ ] **Step 2: Run** `bun run test:e2e e2e/tests/org-teams.test.ts`. Expected: FAIL on the new case.
- [ ] **Step 3: Make it pass.** For each failure, use superpowers:systematic-debugging, find the owning module from plans 1 to 4, add a unit test there that reproduces it, fix it, and commit that fix on its own. Then update the docs.
- [ ] **Step 4: Run** the e2e file, then `bun run test` and `bun run check`. Expected: PASS.
- [ ] **Step 5: Commit** `"docs: signed org data and layout 6"`
