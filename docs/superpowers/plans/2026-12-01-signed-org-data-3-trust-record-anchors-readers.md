# Signed Org Data, Plan 3 of 5: Trust Record, Anchors and Readers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist each Mac's trust record, give new and reinstalled Macs an anchor from an admin, and make every reader of shared data (settings, roster, roles, secrets, team packs, materialize, rules) use the accepted state instead of whatever sits in the clone.

**Architecture:** The trust record lives under `~/.mattstack/rt/trust/<org>/`, outside the clone: a JSON file per branch plus a copy of each accepted scope's files. Writing it (`lib/team/signing/trust-store.ts`) happens after a walk or a local sign; reading which folder serves a scope (`packages/rt-client/src/settings/trust-serve.ts`) is synchronous file reads only, so the resolver can use it. The working tree is served only for the exact `HEAD` commit that was checked. Every reader of shared paths goes through served-path helpers, enforced by a guard test. Anchors reuse the invite's fresh-key code. Signed-ness is sticky per Mac: true once a trust record exists, whatever the marker says.

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (The trust record and the anchor; Readers use the accepted state; Writes: every reader; Outcomes: permanent signed-ness)

**Depends on:** plan 1 (`TrustState`, `walk`, `Outcome`, `scopesAt`, `manifestPath`, `ScopeId`, `SIGNED_LAYOUT`, `scopeDirName` from `packages/rt-client/src/settings/signed-org.ts`), plan 2 (`realLiveChecks`).

## Global Constraints

- Read `.claude/rules/settings.md`, `.claude/rules/workspace-packages.md`, `.claude/rules/setup.md` and `.claude/rules/mcp-and-gates.md` before starting; rebuild rt-client's `dist/` when the rules say so.
- Run tests from the repo root: `bun test lib/team/signing packages/rt-client/src/settings lib/setup lib/__tests__/no-unserved-org-reads.test.ts commands/__tests__/team-anchor.test.ts`.
- Trust folder: `~/.mattstack/rt/trust/<org>/<enc-branch>.json` and `~/.mattstack/rt/trust/<org>/<enc-branch>/<scope-dir>/<manifest-hash>/` (with `pre-bump-head`, `bootstrapped` and `marker-scan` beside them in `trust/<org>/`), moved with the org on a rename (Task 8), where `<enc-branch>` is `encodeURIComponent(branch)` (so `a/org` never nests into another branch's folder) and `<scope-dir>` is `scopeDirName(scope)`. Paths come from one helper, never rebuilt by hand.
- Record writes are atomic (temp file plus rename); copies are written to a fresh hash folder and older hash folders are pruned only after the record stops naming them, so a reader never sees half a copy.
- `SIGNED_LAYOUT` is the literal 6 from plan 1. Nothing in this plan bumps `ORG_LAYOUT`; plan 5 does.
- `orgIsSigned(org)` is true when a trust record exists for the org, or when the marker layout is at least `SIGNED_LAYOUT`. A marker edited back to an older layout never turns signing off on a Mac that holds a record.
- An unsigned org (no record and marker below 6): every reader behaves exactly as before this plan.
- A signed org with no trust record (not anchored): shared scopes are held. The resolver sees empty org and team stores, the roster and roles read as empty, packs are not served.
- No reader of shared data runs git or any subprocess.
- The anchor verbs that change what a Mac trusts ask at a terminal and are never on the agent verb roster (`lib/mcp/**`).

## Review Focus

1. **A crash between writing copies and writing the record** must leave the previous record and copies in force. Owner: Task 1.
2. **`HEAD` moved by something other than a checked pull** (a hand `git pull`, `rt team pull` before plan 4 routes it) must drop the reader to the copy, because `tree` is granted only for the `HEAD` sha that was checked. Owner: Task 2.
3. **A marker set back to layout 5 at the tip on a Mac that holds a record** must keep the Mac signed. Owner: Task 2.
4. **A team owner hand-editing the roster to move a colleague onto their team** must not change which team that colleague's Mac reads, because the roster is read from the served org scope. Owner: Task 3.
5. **A tampered team pack at the tip must not be served** while the accepted commit is older. Owner: Task 7.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/rt-client/src/settings/trust-paths.ts` | Trust folder paths |
| `packages/rt-client/src/settings/trust-serve.ts` | Sync read of the record: `orgIsSigned`, `servedRoot`, served-path helpers |
| `lib/team/signing/trust-store.ts` | Load, save, apply a walk, record a local sign; write scope copies from git objects |
| `lib/team/signing/check-org.ts` | Walk an org from its record and apply the result |
| `lib/team/signing/anchor.ts` | Build, encode and accept anchors |
| `packages/rt-client/src/settings/resolve.ts`, `active-team.ts` | Read stores, roster and roles from served paths |
| Every reader the Task 3 inventory finds | Move to served paths |
| `lib/__tests__/no-unserved-org-reads.test.ts` | Guard: raw org paths only in allowed writer modules |
| `lib/setup/generated-marketplace.ts` and pack readers | Pin each plugin source to its scope's accepted commit |
| `lib/team/invite.ts`, `lib/team/join.ts`, `lib/setup/intent.ts` | Carry the anchor in the invite and accept it at join |
| `commands/team-anchor.ts` | `rt team anchor issue <username>`, `rt team anchor accept` |
| `lib/setup/validators/org-trust.ts` | The setup row showing held scopes |

---

### Task 1: The trust record on disk

**Files:**
- Create: `packages/rt-client/src/settings/trust-paths.ts`, `lib/team/signing/trust-store.ts`
- Test: `lib/team/signing/__tests__/trust-store.test.ts`

**Interfaces:**
- Consumes: `TrustState`, `AcceptedLink`, `Outcome`, `ScopeId`, `scopeDirName`, `scopesAt`, `blob` (plan 1).
- Produces:
  - `trustRecordPath(org: string, branch: string): string`, `trustCopyDir(org: string, branch: string, scope: ScopeId, manifestHash: string): string`
  - `type ServeEntry = { mode: "tree"; head: string } | { mode: "copy"; manifestHash: string } | { mode: "held" }` (`tree` names the `HEAD` sha it was granted for)
  - `type TrustRecord = { v: 1; org: string; branch: string; identity: OrgIdentity; state: TrustState; local: Partial<Record<ScopeId, AcceptedLink>>; outcomes: Partial<Record<ScopeId, Outcome>>; serve: Partial<Record<ScopeId, ServeEntry>>; adopted: { scope: ScopeId; kind: "fork" | "merge" | "restore"; keep: string; at: string; by: string }[]; choices: Choice[]; updatedAt: string }` (`state.scopes` is what the remote has that this Mac accepted; `local` is this Mac's own signed, unpushed links; `choices` feed plan 1's `walk`). `preBumpHead` and the one-time bootstrap marker are separate files in the trust folder (`trust/<org>/pre-bump-head`, `trust/<org>/bootstrapped`), so they outlive a lost record
  - `loadTrustRecord(org: string, branch: string): TrustRecord | null` (null when absent; throws on a record it cannot parse, so a broken record is never treated as "not anchored")
  - `saveTrustRecord(record: TrustRecord): void` (atomic)
  - `writeScopeCopy(git: Git, org: string, branch: string, scope: ScopeId, commit: string, manifestHash: string): Promise<void>` (every file in the scope at that commit plus its manifest, laid out at the same relative paths as the clone, into the hash folder)
  - `applyWalk(o: { git: Git; record: TrustRecord; result: { outcomes; state }; tip: string; head: string }): Promise<TrustRecord>`: writes copies for scopes whose accepted link changed, drops `local` links the remote now contains, sets `serve` per scope to `{ tree, head }` when the outcome is accepted, `head === tip` and no `local` link is pending, to `copy` of the accepted (or newest local) link otherwise, and to `held` when there is neither; saves; prunes unnamed hash folders.
  - `recordLocalSign(o: { git: Git; record: TrustRecord; scope: ScopeId; manifest: Manifest; commit: string; head: string }): Promise<TrustRecord>`: sets `local[scope]` to the new link (plan 4 chains the next local sign on it), writes its copy, sets `serve[scope]` to `{ tree, head }`, saves.

- [ ] **Step 1: Write the failing tests** on `chainWorld()`:

```ts
test("save then load round-trips", ...);
test("an unparseable record throws rather than reading as absent", ...);
test("applyWalk writes a copy for a newly accepted scope and grants tree for that HEAD only", ...);
test("a tampered tip serves the copy of the last accepted link", ...);
test("a scope never accepted is held", ...);
test("a local sign is served from the tree at the new HEAD and kept until the remote has it", ...);
test("branch names with a slash get their own folder", ...);
test("a crash after copies but before the record keeps the old record and old copies in force", ...); // Review Focus 1
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/trust-store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: trust record and scope copies on disk"`

---

### Task 2: Served roots

**Files:**
- Create: `packages/rt-client/src/settings/trust-serve.ts`
- Test: `packages/rt-client/src/settings/__tests__/trust-serve.test.ts`

**Interfaces:**
- Consumes: `trustRecordPath`, `trustCopyDir` (Task 1), `SIGNED_LAYOUT`, `ScopeId` (plan 1). rt-client reads the JSON itself.
- Produces:
  - `orgIsSigned(org: string): boolean` (any trust record exists for the org, on any branch, or the marker layout ≥ `SIGNED_LAYOUT`)
  - `headSha(org: string): string | null` (reads `.git/HEAD`, then the loose ref or `packed-refs`; file reads only)
  - `servedRoot(org: string, scope: ScopeId): string | null` (unsigned → `orgDir(org)`; signed: `tree` whose `head` equals `headSha(org)` → `orgDir(org)`; `tree` with another head, or `copy` → the copy folder of the served (or accepted) hash; `held` or no record → null)
  - `servedPath(org: string, scope: ScopeId, rel: string): string | null` (`join(servedRoot, rel)`)
  - Cached by the record file's mtime and size and the `HEAD` file's, as `readStore` does for stores.

- [ ] **Step 1: Write the failing tests**:

```ts
test("an unsigned org serves the clone", ...);
test("tree is served only while HEAD is the sha it was granted for", ...);       // Review Focus 2
test("a marker at layout 5 with a record present still reads as signed", ...);    // Review Focus 3
test("signed with no record: every scope is null", ...);
test("copy mode serves the copy folder at the same relative paths", ...);
test("trust-serve spawns nothing", ...);
```

- [ ] **Step 2: Run** `bun test packages/rt-client/src/settings/__tests__/trust-serve.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"settings: served roots for signed org data"`

---

### Task 3: Every reader uses served paths

**Files:**
- Modify: `packages/rt-client/src/settings/resolve.ts` (`readStores`), `packages/rt-client/src/settings/active-team.ts` (`activeTeam`, `readOrgRoster`, `readOrgRoles` and every other direct `orgSettingsPath` read), `lib/team/roles.ts` (`rolesFor`), `lib/secrets/team-store.ts`, the daemon's owned-roots reader (`ownedFor`), `lib/team/org-cone.ts`, materialize, `lib/claude-rules/**` reconcile, and every other reader the inventory finds
- Create: `lib/__tests__/no-unserved-org-reads.test.ts`
- Test: extend the resolver and active-team tests

**Interfaces:**
- Consumes: `servedPath`, `servedRoot`, `orgIsSigned` (Task 2).
- Produces:
  - **Inventory first** (Step 1): `rg -n "orgSettingsPath|teamSettingsPath|teamFolderDir|teamFoldersDir|orgSecretsDir|teamPackDir|orgPacksDir|ORG_STORE_REL|listTeamFolders" lib packages commands apps --glob '!**/__tests__/**'`. Classify each hit as a reader or a writer in a table committed at the top of the guard test.
  - Each reader switches to `servedPath(org, scope, rel)`; a null path reads as empty (an empty store, an empty roster, no roles, no secrets, no team folders).
  - The guard test fails on any raw path use outside an allowlist of writer modules (settings write, signing, publish, the conversion script, the trust store itself), with a message naming `servedPath`.

- [ ] **Step 1: Run the inventory** and write the classification table into the guard test.
- [ ] **Step 2: Write the failing tests**:

```ts
test("an unsigned org resolves byte-identically to before", ...);
test("a signed org serving copy reads stores, roster and roles from the copy", ...);
test("a roster hand-edit at the tip does not change the active team", ...);           // Review Focus 4
test("signed with no record: settings, roster and roles read as empty", ...);
test("no-unserved-org-reads: a raw orgSettingsPath read outside the allowlist fails", ...);
```

- [ ] **Step 3: Run** them. Expected: FAIL.
- [ ] **Step 4: Implement** each reader change.
- [ ] **Step 5: Run** them plus `bun test packages/rt-client/src/settings lib/team lib/secrets lib/claude-rules`. Expected: PASS.
- [ ] **Step 6: Commit** `"settings: every reader of shared data uses the accepted state"`

---

### Task 4: Checking an org

**Files:**
- Create: `lib/team/signing/check-org.ts`
- Test: `lib/team/signing/__tests__/check-org.test.ts`

**Interfaces:**
- Consumes: `walk` (plan 1), `applyWalk`, `loadTrustRecord` (Task 1), `LiveChecks`.
- Produces:
  - `checkOrg(o: { org: string; branch: string; identity: OrgIdentity; git: Git; tip: string; head: string; live: LiveChecks }): Promise<{ record: TrustRecord; mergesDecided: string[] } | { notAnchored: true }>` (no record → `notAnchored`, nothing written; else walk from `record.state` with `record.choices` and apply). Plan 4 routes every pull path through this; plan 5 adds the bootstrap before `notAnchored`.

- [ ] **Step 1: Write the failing tests**: an anchored Mac moves to the tip after a valid change; a hand edit leaves `serve` on copy and the outcome tampered; a non-anchored Mac returns `notAnchored` and writes nothing; an unverifiable walk keeps the old accepted link and `serve` unchanged; a recorded choice resolves an undecided merge.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/check-org.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: check an org and apply the walk"`

---

### Task 5: Anchors

**Files:**
- Create: `lib/team/signing/anchor.ts`
- Modify: `lib/setup/intent.ts` (`InvitePointer.anchor?: Anchor`), `lib/team/invite.ts` (an admin's invite includes `anchorFrom(record)` when the org is signed), `lib/team/join.ts` (accept it)
- Test: `lib/team/signing/__tests__/anchor.test.ts`, extend `lib/team/__tests__/invite.test.ts` and `join.test.ts`

**Interfaces:**
- Consumes: `TrustRecord`, `saveTrustRecord`, `checkOrg`.
- Produces:
  - `type Anchor = { v: 1; identity: OrgIdentity; branch: string; mark: string; scopes: Partial<Record<ScopeId, { manifestHash: string; seq: number }>> }`
  - `anchorFrom(record: TrustRecord): Anchor` (each scope's last accepted link, including scopes currently held, so an admin can anchor others while a scope is stuck; `mark` = `record.state.mark`; refuses only when the org scope has never been accepted)
  - `acceptAnchor(o: { org: string; anchor: Anchor; git: Git; live: LiveChecks; knownIdentity: OrgIdentity | null; discardRecord: boolean }): Promise<TrustRecord>`:
    - refuses when `knownIdentity` is set and differs from `anchor.identity`, whatever `discardRecord` says;
    - refuses when a record exists and `discardRecord` is false;
    - requires `anchor.mark` in the fetched history and each anchored manifest, byte-equal, at some commit on the line at or before the mark (a held scope's anchored link is older than the mark's tree, by design);
    - builds `TrustState` with `start` = `mark` = `anchor.mark`, `anchored` = `anchor.scopes`, `scopes` empty, `foreign` empty, then runs `checkOrg` once.

- [ ] **Step 1: Write the failing tests**:

```ts
test("anchorFrom carries every scope's last accepted link and the mark", ...);
test("anchorFrom still works while a team scope is held", ...);
test("acceptAnchor accepts an anchor whose team scope was held, and holds that scope the same way", ...);
test("acceptAnchor on a fresh Mac walks forward to the tip", ...);
test("a Mac holding a record refuses an anchor without discardRecord", ...);
test("an anchor naming another org identity is refused even with discardRecord", ...);
test("an anchor whose mark is not in history is refused", ...);
test("an invite from an admin on a signed org carries the anchor; join accepts it", ...);
```

- [ ] **Step 2: Run** the test files. Expected: FAIL.
- [ ] **Step 3: Implement.** The invite's existing fresh-key code (`lib/team/invite-crypto.ts`) carries the anchor; no new crypto.
- [ ] **Step 4: Run** them plus `bun test lib/team/__tests__/invite.test.ts lib/team/__tests__/join.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: anchors in invites and at join"`

---

### Task 6: `rt team anchor`

**Files:**
- Create: `commands/team-anchor.ts`
- Modify: `commands/team.ts` (route `anchor`), command tree registration
- Test: `commands/__tests__/team-anchor.test.ts`

**Interfaces:**
- Consumes: `anchorFrom`, `acceptAnchor` (Task 5); the invite's fresh-key code and its relay path (`lib/team/invite.ts`, `lib/team/invite-crypto.ts`), chosen over sealed text because a reinstalled Mac may no longer hold the roster age key that sealed text needs.
- Produces:
  - `rt team anchor issue <username> [--json]`: admin or org owner only; encodes `anchorFrom(record)` as a one-time code and prints it with "send it through a channel you both already trust".
  - `rt team anchor accept`: reads the code from the terminal (never an argument, so it does not land in shell history or an agent transcript), shows the org identity and the scopes it will trust, and asks to confirm. With an existing record it also asks "discard what this Mac trusts now?"; there is no flag that skips either question. Refuses when stdin is not a TTY.
  - Neither verb is added to the MCP tool roster or `rt_verb`'s allowed verbs; a guard test in `lib/mcp` asserts it.
  - Descriptions per `.claude/rules/command-tree.md`, output per `.claude/rules/output-layer.md`.

- [ ] **Step 1: Write the failing tests**: issue refuses for a member; issue then accept (through a fake TTY seam) on a second home anchors it; accept with no TTY refuses; accept on a Mac with a record asks the discard question and refuses on "no"; the MCP roster does not list either verb.
- [ ] **Step 2: Run** `bun test commands/__tests__/team-anchor.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it plus the MCP roster tests. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team anchor issue and accept"`

---

### Task 7: Team packs from the accepted commit

**Files:**
- Modify: `lib/setup/generated-marketplace.ts` (`generatedMarketplaceRef`, `renderGeneratedMarketplace`) and every caller that reads a pack at a ref, including `lib/skills/sync.ts`, `lib/setup/pack-cache.ts`, `lib/claude-rules/packs.ts`, `lib/skills/render-cache.ts`, `lib/runs/installed-provenance.ts`, `lib/daemon/team-snapshots.ts` and `commands/skills-sync.ts`
- Test: extend `lib/setup/__tests__/generated-marketplace.test.ts`

**Interfaces:**
- Consumes: `loadTrustRecord`, `orgIsSigned`.
- Produces:
  - The pin for a scope with a `local` link (an owner's unpushed pack change) is that local link's commit, matching the resolver.
  - **Step 1 proves the pin**: a test that installs a `git-subdir` plugin source from a local clone with `ref` set to a full commit sha and to a local ref name, under an isolated HOME, and records which works. The plan uses the sha when it works; otherwise rt keeps a local ref per scope, `refs/mattstack/accepted/<scope-dir>`, updated by `applyWalk`, and pins to that.
  - `packRefs(p, org): { marketplace: string | null; teams: Record<string, string | null> }` (unsigned: the data branch for all, as today; signed: the org scope's accepted commit (or its local ref) for `marketplace.json` and each team scope's for that team's plugin; null when held)
  - `renderGeneratedMarketplace` takes a per-plugin ref function; a plugin whose team is held is dropped with the reason "held: not yet trusted".

- [ ] **Step 1: Write the pin-proof test** described above and run it. Expected: it reports which form works; keep the test as a regression check.
- [ ] **Step 2: Write the failing tests**: unsigned renders exactly as before; signed pins each plugin to its team's accepted commit; a tampered team pack at the tip is served from the older accepted commit (Review Focus 5); a held team is dropped with its reason.
- [ ] **Step 3: Run** `bun test lib/setup/__tests__/generated-marketplace.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement**, moving every reader found by `rg -n "generatedMarketplaceRef" lib commands` to `packRefs`.
- [ ] **Step 5: Run** the file plus each touched module's tests. Expected: PASS.
- [ ] **Step 6: Commit** `"packs: serve team packs from their accepted commit on a signed org"`

---

### Task 8: Rename carries the trust folder

**Files:**
- Modify: `lib/team/org-folder-move.ts` (the records stage copies `~/.mattstack/rt/trust/<old>/` to `trust/<new>/` first, alongside the `teams` and `invites` records, and removes the old folder only in its cleanup stage; the copy step's transform rewrites each record's `org` field to the new name)
- Test: extend `lib/team/__tests__/org-folder-move.test.ts` and `lib/team/__tests__/rename.test.ts`

**Interfaces:**
- Consumes: `trustRecordPath` (Task 1); `RecordCopies` and the move stages in `org-folder-move.ts`.
- Produces: `RecordCopies` gains a `trust` piece (`copied` | `present` | `none`), and a move interrupted after copying leaves both folders, as the other records do.

- [ ] **Step 1: Write the failing tests**: after `rt team rename`, the record loads under the new name with `org` rewritten and every scope still serves on the renaming Mac; a second Mac whose folder converges through the same move still serves every scope; an interrupted move leaves the old folder intact and the record readable.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them plus `bun test lib/team`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: a rename carries the trust folder"`

---

### Task 9: The setup row

**Files:**
- Create: `lib/setup/validators/org-trust.ts`
- Modify: the validator registry (follow how `org.ts` is registered)
- Test: `lib/setup/validators/__tests__/org-trust.test.ts`

**Interfaces:**
- Consumes: `loadTrustRecord`, `orgIsSigned`.
- Produces: row id `org.trust`. Unsigned org: skipped. Signed and not anchored: needs-you, "Ask an org admin to anchor this Mac: rt team anchor issue <you>". All accepted: ok. Any held scope: needs-you, one line per scope in the spec's words ("can't check widgets right now", "widgets was changed outside mattstack", "waiting for an owner to restore widgets", "widgets' latest change was signed by someone who no longer has access", "ask an org admin to re-anchor this Mac").

- [ ] **Step 1: Write the failing tests**, one per state above.
- [ ] **Step 2: Run** `bun test lib/setup/validators/__tests__/org-trust.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, following `.claude/rules/setup.md`.
- [ ] **Step 4: Run** again plus the registry's tests. Expected: PASS.
- [ ] **Step 5: Commit** `"setup: org.trust row for held scopes"`
