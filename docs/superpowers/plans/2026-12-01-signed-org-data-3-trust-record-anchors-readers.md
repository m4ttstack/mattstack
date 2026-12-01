# Signed Org Data, Plan 3 of 5: Trust Record, Anchors and Readers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist each Mac's trust record, give new and reinstalled Macs an anchor from an admin, and make every reader of shared data (settings, secrets, team packs) use the accepted state instead of whatever sits in the clone.

**Architecture:** The trust record lives under `~/.mattstack/rt/trust/<org>/`, outside the clone: a JSON file per branch plus a copy of each accepted scope's files. Writing it (`lib/team/signing/trust-store.ts`) happens after a walk; reading which folder to serve (`packages/rt-client/src/settings/trust-serve.ts`) is synchronous so the resolver can use it. Anchors reuse invite sealing. All reader changes are gated on the org being signed (`SIGNED_LAYOUT`), so an unsigned org behaves exactly as today until plan 5 bumps the layout.

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (The trust record and the anchor; Readers use the accepted state; the walk mark's first value)

**Depends on:** plan 1 (`TrustState`, `walk`, `Outcome`, `scopesAt`, `manifestPath`).

## Global Constraints

- Read `.claude/rules/settings.md`, `.claude/rules/workspace-packages.md` and `.claude/rules/setup.md` before starting; rebuild rt-client's `dist/` when the rules say so.
- Run tests from the repo root: `bun test lib/team/signing packages/rt-client/src/settings lib/setup commands/__tests__/team-anchor.test.ts`.
- Trust folder: `~/.mattstack/rt/trust/<org>/<branch>.json` and `~/.mattstack/rt/trust/<org>/<branch>/<scope-dir>/` where `<scope-dir>` is `org` or `team-<name>`. Paths come from one helper, never rebuilt by hand.
- Record writes are atomic (temp file plus rename) and copies are swapped in by directory rename, so a reader never sees half a copy.
- `SIGNED_LAYOUT` is `ORG_LAYOUT + 1` from `lib/team/org-marker.ts`. Nothing in this plan bumps `ORG_LAYOUT`; plan 5 does.
- An unsigned org (marker layout below `SIGNED_LAYOUT`): every reader behaves exactly as before this plan.
- A signed org with no trust record (not anchored): shared scopes are held, meaning the resolver sees empty org and team stores and packs are not served.
- An accepted state is never re-checked: the record keeps it until a later walk moves it.

## Review Focus

1. **A crash between writing copies and writing the record** must leave the previous record and copies in force. Owner: Task 1.
2. **An unsigned org must resolve settings byte-identically to today** (same values, same warnings). Owner: Task 2.
3. **A Mac that holds a record must refuse an anchor** unless the person passes `--discard-record`, and an anchor naming another org identity must be refused even then. Owner: Task 4.
4. **A tampered team pack at the tip must not be served** while the accepted commit is older. Owner: Task 6.
5. **The resolver must not run git or any subprocess** (it is synchronous and hot). Owner: Task 2.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/rt-client/src/settings/trust-paths.ts` | Trust folder paths |
| `packages/rt-client/src/settings/trust-serve.ts` | Sync read of the record: which folder serves each scope, or held |
| `lib/team/signing/trust-store.ts` | Load, save and apply a walk result; write scope copies from git objects |
| `lib/team/signing/anchor.ts` | Build, encode and accept anchors |
| `packages/rt-client/src/settings/resolve.ts` | Read org and team stores from the served folder |
| `lib/secrets/team-store.ts` | Read secrets from the served folder |
| `lib/setup/generated-marketplace.ts` | Pin each plugin source to its scope's accepted commit |
| `lib/team/invite.ts`, `lib/team/join.ts`, `lib/setup/intent.ts` | Carry the anchor in the invite and accept it at join |
| `commands/team-anchor.ts` | `rt team anchor issue <username>`, `rt team anchor accept <code> [--discard-record]` |
| `lib/setup/validators/org-trust.ts` | The setup row showing held scopes |

---

### Task 1: The trust record on disk

**Files:**
- Create: `packages/rt-client/src/settings/trust-paths.ts`, `lib/team/signing/trust-store.ts`
- Test: `lib/team/signing/__tests__/trust-store.test.ts`

**Interfaces:**
- Consumes: `TrustState`, `Outcome`, `ScopeId`, `scopesAt`, `blob` (plan 1).
- Produces:
  - `trustRecordPath(org: string, branch: string): string`, `trustCopyDir(org: string, branch: string, scope: ScopeId): string`
  - `type ServeMode = "tree" | "copy" | "held"`
  - `type TrustRecord = { v: 1; org: string; branch: string; identity: OrgIdentity; state: TrustState; outcomes: Partial<Record<ScopeId, Outcome>>; serve: Partial<Record<ScopeId, ServeMode>>; updatedAt: string }`
  - `loadTrustRecord(org: string, branch: string): TrustRecord | null` (null when absent; throws on a record it cannot parse, so a broken record is never treated as "not anchored")
  - `saveTrustRecord(record: TrustRecord): void` (atomic)
  - `writeScopeCopy(git: Git, org: string, branch: string, scope: ScopeId, commit: string): Promise<void>` (writes every file in the scope at that commit, plus its manifest, into a temp sibling folder, then renames it over the old copy)
  - `applyWalk(o: { git: Git; record: TrustRecord; result: { outcomes; state }; tip: string; head: string }): Promise<TrustRecord>`: writes a copy for each scope whose accepted link changed (before saving the record), sets `serve` to `tree` when the outcome is accepted and `head === tip`, `copy` when a copy exists for the accepted link, otherwise `held`; then saves.

- [ ] **Step 1: Write the failing tests** on `chainWorld()` with HOME isolated by the preload:

```ts
test("save then load round-trips", ...);
test("an unparseable record throws rather than reading as absent", ...);
test("applyWalk writes a copy for a newly accepted scope and serves the tree at HEAD", ...);
test("a tampered tip serves the copy of the last accepted link", ...);
test("a scope never accepted is held", ...);
test("a crash after copies but before the record keeps the old record and old copies in force", async () => {
  // make saveTrustRecord throw once via an injected writer; expect loadTrustRecord to equal the old record and the old copy dir to still hold the old files
});
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/trust-store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Copies are keyed by accepted manifest hash inside the scope folder (`<scope-dir>/<hash>/`), the record names the hash it serves, and older hash folders are pruned only after the record that stops naming them is saved. That ordering is what makes Review Focus 1 hold.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: trust record and scope copies on disk"`

---

### Task 2: Settings and secrets read the served folder

**Files:**
- Create: `packages/rt-client/src/settings/trust-serve.ts`
- Modify: `packages/rt-client/src/settings/resolve.ts` (`readStores`), `lib/secrets/team-store.ts`, `lib/team/org-marker.ts` (export `SIGNED_LAYOUT`)
- Test: `packages/rt-client/src/settings/__tests__/trust-serve.test.ts`, extend the resolver's existing tests

**Interfaces:**
- Consumes: `trustRecordPath`, `trustCopyDir`, `TrustRecord` shape (Task 1; rt-client reads the JSON itself, no import from `lib/`).
- Produces:
  - `SIGNED_LAYOUT = ORG_LAYOUT + 1`
  - `orgIsSigned(org: string): boolean` (marker layout ≥ `SIGNED_LAYOUT`)
  - `servedRoot(org: string, scope: ScopeId): string | null` (unsigned org → `orgDir(org)`; signed: `serve` tree → `orgDir(org)`, copy → the copy folder of the served hash, laid out like the clone so the same relative paths work, held or no record → null)
  - `readStores` reads `ORG_STORE_REL` and the team store under `servedRoot(...)`; null means an empty store
  - The team secrets reader reads under `servedRoot(org, "org")`
  - No subprocess and no git anywhere in `trust-serve.ts`

- [ ] **Step 1: Write the failing tests**

```ts
test("an unsigned org resolves exactly as before", ...);             // Review Focus 2: compare full resolved output with and without the module
test("a signed org serving copy reads the copied store, not the clone", ...);
test("a signed org with no record resolves org and team settings as empty", ...);
test("held team scope: team settings empty, org settings still served", ...);
test("trust-serve spawns nothing", () => { /* spy on Bun.spawn / child_process; expect zero calls during servedRoot */ }); // Review Focus 5
```

- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.** `servedRoot` caches by the record file's mtime and size, as `readStore` does for stores.
- [ ] **Step 4: Run** them plus `bun test packages/rt-client/src/settings`. Expected: PASS.
- [ ] **Step 5: Commit** `"settings: serve shared stores from the accepted state on a signed org"`

---

### Task 3: Applying a walk end to end

**Files:**
- Create: `lib/team/signing/check-org.ts`
- Test: `lib/team/signing/__tests__/check-org.test.ts`

**Interfaces:**
- Consumes: `walk` (plan 1), `applyWalk`, `loadTrustRecord` (Task 1), `LiveChecks`.
- Produces:
  - `checkOrg(o: { org: string; branch: string; identity: OrgIdentity; git: Git; tip: string; head: string; live: LiveChecks }): Promise<{ record: TrustRecord } | { notAnchored: true }>` (no record → `notAnchored`, nothing written; else walk from the record's state and apply). Plan 4 calls this from the pull path.

- [ ] **Step 1: Write the failing tests**: an anchored Mac moves to the tip after a valid change; a hand edit leaves `serve` on copy and outcome tampered; a non-anchored Mac returns `notAnchored` and writes nothing; an unverifiable walk keeps the old accepted link and `serve` unchanged.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/check-org.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `check-org.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: check an org and apply the walk"`

---

### Task 4: Anchors

**Files:**
- Create: `lib/team/signing/anchor.ts`
- Modify: `lib/setup/intent.ts` (`InvitePointer.anchor?: Anchor`), `lib/team/invite.ts` (an admin's invite includes `anchorFrom(record)` when the org is signed), `lib/team/join.ts` (accept it)
- Test: `lib/team/signing/__tests__/anchor.test.ts`, extend `lib/team/__tests__/invite.test.ts` and `join.test.ts`

**Interfaces:**
- Consumes: `TrustRecord`, `saveTrustRecord`, `writeScopeCopy`, `walk`.
- Produces:
  - `type Anchor = { v: 1; identity: OrgIdentity; branch: string; mark: string; scopes: Partial<Record<ScopeId, { manifestHash: string; seq: number }>> }` (every scope the issuing admin has accepted, read or not)
  - `anchorFrom(record: TrustRecord): Anchor` (refuses when any scope's outcome is not accepted: an admin only anchors from a clean state)
  - `acceptAnchor(o: { org: string; anchor: Anchor; git: Git; live: LiveChecks; knownIdentity: OrgIdentity | null; discardRecord: boolean }): Promise<TrustRecord>`:
    - refuses when `knownIdentity` is set and differs from `anchor.identity`, whatever `discardRecord` says;
    - refuses when a record exists and `discardRecord` is false ("this Mac already trusts a state of this org; pass --discard-record only if an admin told you to");
    - requires `anchor.mark` to be in the fetched history and each anchored manifest to be in that commit's tree, byte-equal;
    - builds `TrustState` with `mark` = `anchor.mark`, `anchored` = `anchor.scopes`, `scopes` empty, then runs `checkOrg` once so the Mac walks forward from the anchor.

- [ ] **Step 1: Write the failing tests**

```ts
test("anchorFrom carries every accepted scope and the mark", ...);
test("anchorFrom refuses while any scope is held", ...);
test("acceptAnchor on a fresh Mac walks forward to the tip", ...);
test("a Mac holding a record refuses an anchor without --discard-record", ...);   // Review Focus 3
test("an anchor naming another org identity is refused even with --discard-record", ...);
test("an anchor whose mark is not in history is refused", ...);
test("an invite from an admin on a signed org carries the anchor; join accepts it", ...);
```

- [ ] **Step 2: Run** the test files. Expected: FAIL.
- [ ] **Step 3: Implement.** The invite's existing sealing carries the anchor unchanged; no new crypto.
- [ ] **Step 4: Run** them plus `bun test lib/team/__tests__/invite.test.ts lib/team/__tests__/join.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: anchors in invites and at join"`

---

### Task 5: `rt team anchor`

**Files:**
- Create: `commands/team-anchor.ts`
- Modify: `commands/team.ts` (route `anchor`), command tree registration
- Test: `commands/__tests__/team-anchor.test.ts`

**Interfaces:**
- Consumes: `anchorFrom`, `acceptAnchor` (Task 4); `realSealedText` (`lib/team/sealed-text.ts`) for sealing, as invites do.
- Produces:
  - `rt team anchor issue <username> [--json]`: admin or org owner only; seals `anchorFrom(record)` for that person and prints a code to send them "through a channel you both already trust".
  - `rt team anchor accept <code> [--discard-record] [--json]`: opens the code and runs `acceptAnchor`.
  - Descriptions per `.claude/rules/command-tree.md`, output per `.claude/rules/output-layer.md`.

- [ ] **Step 1: Write the failing tests**: issue refuses for a member; issue then accept on a second fake home anchors it; accept on a Mac with a record refuses without the flag and names the flag; `--json` envelopes `{ anchored: true, scopes: [...] }`.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-anchor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team anchor issue and accept"`

---

### Task 6: Team packs from the accepted commit

**Files:**
- Modify: `lib/setup/generated-marketplace.ts` (`generatedMarketplaceRef`, `renderGeneratedMarketplace`), and any caller in `lib/skills/sync.ts`, `lib/setup/pack-cache.ts`, `lib/claude-rules/packs.ts` that reads a pack at `generatedMarketplaceRef`
- Test: extend `lib/setup/__tests__/generated-marketplace.test.ts`

**Interfaces:**
- Consumes: `loadTrustRecord`, `orgIsSigned`.
- Produces:
  - `packRefs(p, org): { marketplace: string | null; teams: Record<string, string | null> }` (unsigned: the data branch for all, as today; signed: the org scope's accepted commit for `marketplace.json` and each team scope's accepted commit for that team's plugin; null when held)
  - `renderGeneratedMarketplace` takes a per-plugin ref function instead of one ref; a plugin whose team is held is dropped with the reason "held: not yet trusted".
  - Pack readers that `git show <ref>:...` use the same per-team ref.

- [ ] **Step 1: Write the failing tests**: unsigned org renders exactly as before; signed org pins each plugin `ref` to its team's accepted commit; a tampered team pack at the tip is served from the older accepted commit (Review Focus 4); a held team is dropped with its reason.
- [ ] **Step 2: Run** `bun test lib/setup/__tests__/generated-marketplace.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Find every reader with `rg "generatedMarketplaceRef" lib` and move each to `packRefs`.
- [ ] **Step 4: Run** the file plus each touched module's tests. Expected: PASS.
- [ ] **Step 5: Commit** `"packs: serve team packs from their accepted commit on a signed org"`

---

### Task 7: The setup row

**Files:**
- Create: `lib/setup/validators/org-trust.ts`
- Modify: the validator registry (follow how `org.ts` is registered)
- Test: `lib/setup/validators/__tests__/org-trust.test.ts`

**Interfaces:**
- Consumes: `loadTrustRecord`, `orgIsSigned`.
- Produces: row id `org.trust`. Unsigned org: skipped. Signed and not anchored: needs-you, "Ask an org admin to anchor this Mac: rt team anchor issue <you>". All accepted: ok. Any held scope: needs-you, one line per scope in plain words, using the spec's messages ("can't check widgets right now", "widgets was changed outside mattstack", "waiting for an owner to restore widgets", "ask an org admin to re-anchor this Mac").

- [ ] **Step 1: Write the failing tests**, one per state above.
- [ ] **Step 2: Run** `bun test lib/setup/validators/__tests__/org-trust.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, following `.claude/rules/setup.md` for row shape and wording.
- [ ] **Step 4: Run** again plus the registry's tests. Expected: PASS.
- [ ] **Step 5: Commit** `"setup: org.trust row for held scopes"`
