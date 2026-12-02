# Signed Org Data, Plan 2 of 5: Keys and Forge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each owner and admin gets a per-Mac signing key held in the keychain and registered on their forge account, and rt gets the real `LiveChecks` that plan 1's walk consumes.

**Architecture:** Four modules under `lib/team/signing/`: the keychain key store (modelled on `lib/home/age-key.ts`), a forge signing-key client and a repo-permission reader (both through `forgeApi` from `lib/team/forge-access.ts`, tested with `lib/team/__tests__/forge-fakes.ts`), and `realLiveChecks` that combines them. Two verbs, `rt team keys register` and `rt team keys reset`, touch only the keychain and the forge; adding a key to the signed key directory is a write and lands in plan 4.

**Tech Stack:** Bun, TypeScript, `bun test`, macOS `security`, `gh api` / `glab api`, `ssh-keygen`.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md` (Keys, the key directory and the forge)

**Depends on:** plan 1 (`Signer`, `LiveChecks`, `Tri`, `fingerprintOf`).

## Global Constraints

- Run tests from the repo root: `bun test lib/team/signing commands/__tests__/team-keys.test.ts`.
- No test touches the real keychain: every keychain call goes through a seam with a fake in tests, as `AgeKeySeam` does.
- The private key is never written anywhere but the keychain, except a 0600 temp file inside a fresh `mkdtemp` folder for the length of one `ssh-keygen -Y sign`, removed in `finally`.
- Keychain item: service `mattstack-signing-key`, account `mattstack`. One key per Mac.
- Forge key title: `mattstack <hostname>` (`os.hostname()` with `.local` stripped). Reset and `--all` only ever remove keys whose title starts with `mattstack `.
- "Repo admin" is exactly GitHub `admin` (role name or `permissions.admin`) and GitLab access level 50 (Owner). Never `maintain`, Maintainer (40), or `levelOf` from `forge-access-github.ts`.
- Push access is GitHub `push`, `maintain` or `admin`, and GitLab access level 30 or above.
- Any transient forge error (timeout, rate limit, 5xx, expired token, CLI missing) maps to `"unknown"`, never `"no"`. A permission this Mac can never read (the caller is below push and the forge refuses to show another user's permission) maps to `"unreadable"`, never `"unknown"`, so plan 1 can tell "try again later" from "this Mac cannot check this".
- CLI output follows `.claude/rules/output-layer.md` and command descriptions follow `.claude/rules/command-tree.md`; read both before Task 6.

## Review Focus

1. **A 404 on another user's repo permission** (GitHub returns it to a read-only caller) must be `unreadable`, not `no`, or every member Mac calls every signer stale. Owner: Task 3.
2. **GitLab Maintainer and GitHub `maintain`** must not count as repo admin. Owner: Task 3.
3. **Reset on a Mac with no key yet** must register a new key and remove nothing. Owner: Task 7.
4. **`--all` must not remove a signing key the person added themselves** (title not starting `mattstack `). Owner: Task 7.
5. **The temp key file must be gone after a failed sign** (ssh-keygen exits non-zero). Owner: Task 1.

---

## File Structure

| File | Responsibility |
|---|---|
| `lib/team/signing/keychain-key.ts` | Mint, read and replace the Mac's signing key in the keychain; `keychainSigner` |
| `lib/team/signing/forge-keys.ts` | List a user's public signing keys; add and remove the caller's own |
| `lib/team/signing/forge-permission.ts` | A user's push and repo-admin level on the org repo |
| `lib/team/signing/forge-push-record.ts` | Whether a commit was ever the branch tip, from the forge's push record |
| `lib/team/signing/live-checks.ts` | `realLiveChecks` over the two forge modules |
| `lib/setup/token-create.ts` | Add the signing-key scope to the owner role |
| `commands/team-keys.ts` | `rt team keys register`, `rt team keys reset [--all]`, `rt team keys status` |

---

### Task 1: The keychain signing key

**Files:**
- Create: `lib/team/signing/keychain-key.ts`
- Test: `lib/team/signing/__tests__/keychain-key.test.ts`

**Interfaces:**
- Consumes: `Signer`, `fingerprintOf` (plan 1).
- Produces:
  - `interface SigningKeySeam { exec(argv: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> }` (the same shape as `AgeKeySeam`)
  - `readSigningKey(seam): Promise<{ privateKey: string; publicKey: string } | { absent: true }>` (exit 44 is absent; any other non-zero throws "keychain unreachable", never mints)
  - `ensureSigningKey(seam): Promise<{ publicKey: string; minted: boolean }>` (mints with `ssh-keygen -q -t ed25519 -N "" -C mattstack` into a temp folder, stores the private key with `security add-generic-password -U`, deletes the files)
  - `replaceSigningKey(seam): Promise<{ publicKey: string; previous: string | null }>`
  - `keychainSigner(seam, username: string): Promise<Signer>`
  - The public key is derived from the private key with `ssh-keygen -y -f`, never stored separately.

- [ ] **Step 1: Write the failing tests** with a fake seam that keeps one item in memory and records argv:

```ts
test("ensure mints once and reuses the stored key", async () => { const a = await ensureSigningKey(seam); const b = await ensureSigningKey(seam); expect(a.minted).toBe(true); expect(b).toEqual({ publicKey: a.publicKey, minted: false }); });
test("an unreachable keychain throws and never mints", async () => { seam.failFind(51); await expect(ensureSigningKey(seam)).rejects.toThrow(/keychain unreachable/); expect(seam.adds).toBe(0); });
test("replace returns the old public key and stores a new one", ...);
test("keychainSigner's signature verifies with its public key", async () => { const s = await keychainSigner(seam, "dev1"); expect(await verifySig(b, await s.sign(b), "dev1", s.publicKey)).toBe(true); });
test("the temp key file is removed even when signing fails", async () => { /* seam makes ssh-keygen -Y sign exit 1; assert the mkdtemp folder no longer exists */ });
```

The fake seam passes `ssh-keygen` calls through to the real binary and fakes only `security`.

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/keychain-key.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `keychain-key.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: per-Mac signing key in the keychain"`

---

### Task 2: Forge signing keys

**Files:**
- Create: `lib/team/signing/forge-keys.ts`
- Modify: `lib/team/__tests__/forge-fakes.ts` (signing-key endpoints on both fakes)
- Test: `lib/team/signing/__tests__/forge-keys.test.ts`

**Interfaces:**
- Consumes: `forgeApi`, `parseJson`, `httpStatus` (`lib/team/forge-access.ts`); `forgeAuthEnv`, `lookupGitlabUserId` (`lib/team/forge.ts`); `Probes`.
- Produces:
  - `type ForgeRef = { provider: "github" | "gitlab"; host: string; owner: string; repo: string; token: string | null }` and `forgeRefOf(remote: string, token: string | null): ForgeRef | null` (via `parseForgeRemote`)
  - `listSigningKeys(p: Probes, ref: ForgeRef, username: string): Promise<string[] | "unknown">` (GitHub `GET /users/{u}/ssh_signing_keys`; GitLab `GET /users/{id}/keys`, keeping keys whose `usage_type` is `signing` or `auth_and_signing`; each key normalised to `<type> <base64>`, comment dropped)
  - `addOwnSigningKey(p, ref, title: string, publicKey: string): Promise<{ id: string } | { refused: string }>` (GitHub `POST /user/ssh_signing_keys`; GitLab `POST /user/keys` with `usage_type=signing`)
  - `listOwnSigningKeys(p, ref): Promise<{ id: string; title: string; key: string }[] | "unknown">`
  - `removeOwnSigningKey(p, ref, id: string): Promise<boolean>`
  - `normalizeKey(publicKey: string): string`

- [ ] **Step 1: Write the failing tests** for both fakes:

```ts
for (const make of [fakeGitHub, fakeGitLab]) {
  test(`${make.name}: an added key is listed for that user, comment-free`, ...);
  test(`${make.name}: an auth-only GitLab key is not a signing key`, ...);   // GitLab only
  test(`${make.name}: a lookup failure is unknown`, ...);
  test(`${make.name}: remove deletes only the given id`, ...);
}
test("normalizeKey drops the comment and trims", () => expect(normalizeKey("ssh-ed25519 AAAA mattstack mac\n")).toBe("ssh-ed25519 AAAA"));
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/forge-keys.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `forge-keys.ts` and the fake endpoints.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: forge signing-key client"`

---

### Task 3: Repo permissions

**Files:**
- Create: `lib/team/signing/forge-permission.ts`
- Modify: `lib/team/__tests__/forge-fakes.ts` (permission endpoint that can answer 403 or 404 for a read-only caller)
- Test: `lib/team/signing/__tests__/forge-permission.test.ts`

**Interfaces:**
- Consumes: `ForgeRef` (Task 2), `forgeApi`.
- Produces:
  - `type RepoLevel = "admin" | "push" | "read" | "none" | "unknown" | "unreadable"`
  - `repoLevel(p: Probes, ref: ForgeRef, username: string): Promise<RepoLevel>` (GitHub `GET /repos/{o}/{r}/collaborators/{u}/permission`: `role_name` or `permission` `admin` → admin; `maintain`, `write`, `push` → push; `read`, `triage` → read; a 404 that says the user is not a collaborator, when the caller is push or above, → none; a 403 or 404 when the caller is below push → unreadable; timeout, 5xx, rate limit or CLI failure → unknown. GitLab `GET /projects/:id/members/all/:user_id`: 50 → admin; 30 or 40 → push; 10 or 20 → read; 404 for a user who exists, when the caller is push or above → none; a refusal to a caller below push → unreadable; else unknown)
  - `pushAccessOf(level: RepoLevel): Access` and `repoAdminOf(level: RepoLevel): Access` (`unknown` and `unreadable` pass through; admin is push)

- [ ] **Step 1: Write the failing tests**

```ts
test("GitHub maintain is push, not admin", ...);              // Review Focus 2
test("GitLab Maintainer (40) is push, not admin; Owner (50) is admin", ...);
test("a 404 to a read-only caller is unreadable, not none", ...); // Review Focus 1
test("a 403 to a read-only caller is unreadable", ...);
test("a timeout or rate limit is unknown", ...);
test("a non-collaborator seen by a caller with push is none", ...);
test("pushAccessOf and repoAdminOf map the levels", () => { expect(pushAccessOf("admin")).toBe("yes"); expect(repoAdminOf("push")).toBe("no"); expect(pushAccessOf("unknown")).toBe("unknown"); expect(pushAccessOf("unreadable")).toBe("unreadable"); });
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/forge-permission.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `forge-permission.ts`. Tell a read-only 404 from a non-collaborator 404 by whether the caller's own level (one extra call for the caller, cached per `ForgeRef`) is push or above.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: repo permission reader"`

---

### Task 4: The push record

**Files:**
- Create: `lib/team/signing/forge-push-record.ts`
- Modify: `lib/team/__tests__/forge-fakes.ts` (push activity endpoints)
- Test: `lib/team/signing/__tests__/forge-push-record.test.ts`

**Interfaces:**
- Consumes: `ForgeRef`, `forgeApi`.
- Produces:
  - `wasBranchTip(p: Probes, ref: ForgeRef, branch: string, commit: string, o: { since: string; isAncestor: (a: string, b: string) => Promise<boolean> }): Promise<Access>` (GitHub `GET /repos/{o}/{r}/activity?ref=refs/heads/<branch>&per_page=100`, GitLab `GET /projects/:id/events?action=pushed` on that branch, both paginated newest first: yes when any entry's tip (`after` / `push_data.commit_to`) equals `commit`. The scan stops at the first push whose tip is `since` or an ancestor of it: reaching it without seeing `commit` → no. Running out of record before reaching it → unknown. Dates are never used, since authors set them and clocks drift. A refusal to read the record → unreadable; transient errors → unknown)
  - `pusherOf(p: Probes, ref: ForgeRef, branch: string, commit: string): Promise<string | null>` (the forge username on the push record entry whose `after` / `commit_to` is `commit`; null when not found or unreadable). Plan 4's notices use it to name who pushed a bad change.

- [ ] **Step 1: Write the failing tests** on both fakes: a pushed tip is yes; a commit that only arrived as a merge parent is no; a genuine tip whose author date is hours in the future is still yes; a record that ends before reaching `since` is unknown; a refusal is unreadable; an outage is unknown.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/forge-push-record.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `forge-push-record.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: forge push record reader"`

---

### Task 5: Real live checks

**Files:**
- Create: `lib/team/signing/live-checks.ts`
- Test: `lib/team/signing/__tests__/live-checks.test.ts`

**Interfaces:**
- Consumes: `LiveChecks`, `Tri`, `Access` (plan 1); Tasks 2 to 4.
- Produces:
  - `realLiveChecks(p: Probes, ref: ForgeRef, branch: string): LiveChecks` (`keyListed` → `normalizeKey(publicKey)` in `listSigningKeys` → yes/no, unknown on unknown; `forgeKeys` → `listSigningKeys`; `pushAccess` → `pushAccessOf(repoLevel)`; `repoAdmin` → `repoAdminOf(repoLevel)`; `wasTip(commit, since)` → `wasBranchTip` with `isAncestor` from plan 1's `git.ts`)
  - Results are memoised per username (and per commit for `wasTip`) for the life of one `realLiveChecks` value, so one walk asks the forge once per person.

- [ ] **Step 1: Write the failing tests** on the GitHub fake: a listed key is yes; an unlisted key is no; a forge outage is unknown for all five; a read-only caller gets unreadable from `pushAccess`; two `keyListed` calls for one user make one API call.
- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/live-checks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `live-checks.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: real live checks"`

---

### Task 6: Token scope for signing keys

**Files:**
- Modify: `lib/setup/token-create.ts`
- Test: `lib/setup/__tests__/token-create.test.ts` (extend)

**Interfaces:**
- Produces: GitHub owner scopes become `["repo", "read:org", "admin:ssh_signing_key"]`; member scopes unchanged; GitLab unchanged (`api` already covers `/user/keys`). `IMPLIES` gains nothing.

- [ ] **Step 1: Write the failing test**: `forgeScopes("github", "owner")` contains `admin:ssh_signing_key`, `forgeScopes("github", "member")` does not, and `missingScopes("github", "owner", ["repo", "read:org"])` returns `["admin:ssh_signing_key"]`.
- [ ] **Step 2: Run** `bun test lib/setup/__tests__/token-create.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the scope change. Check every snapshot or exact-string test of the owner scope list (`rg "read:org" lib commands e2e`) and update the ones this change breaks.
- [ ] **Step 4: Run** the same file plus every file the search found. Expected: PASS.
- [ ] **Step 5: Commit** `"setup: owners' GitHub token asks for admin:ssh_signing_key"`

---

### Task 7: `rt team keys`

**Files:**
- Create: `commands/team-keys.ts`
- Modify: `commands/team.ts` (route `keys`), the command tree registration (follow how `members` is registered)
- Test: `commands/__tests__/team-keys.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 5; `forgeTokenLookupReal`, `tokenOrNull` (`lib/team/forge-token.ts`); the org remote (`teamRemote` in `lib/team/members.ts`).
- Produces:
  - `rt team keys register [--json]`: refuses for a member ("only owners and admins sign"); `ensureSigningKey`; if the forge does not list it, `addOwnSigningKey` with title `mattstack <host>`; prints the fingerprint. On a signed org, plan 4 extends this verb to add the key to the key directory with a self-service link; before signing is on, the key sits on the forge for the conversion (plan 5) to pick up.
  - `rt team keys reset [--all] [--json]`: `replaceSigningKey`; removes this Mac's old key from the forge (by matching the previous public key), or with `--all` every key whose title starts `mattstack `; registers the new one. Plan 4 adds the self-service link.
  - `rt team keys status [--json]`: this Mac's fingerprint, whether the forge lists it, and the role rt sees.
  - `--json` envelopes: `{ fingerprint, registered: boolean, removed: string[] }`.
  - None of the three needs a TTY: the console's keys buttons call them with `--json`.
  - Descriptions per `.claude/rules/command-tree.md`, for example "Make this Mac's signing key and add it to your forge account".

- [ ] **Step 1: Write the failing tests** with fake keychain and fake forge seams:

```ts
test("register mints, adds to the forge once, and is idempotent", ...);
test("register refuses for a member", ...);
test("reset on a Mac with no key registers a new key and removes nothing", ...);     // Review Focus 3
test("reset removes only this Mac's old key", ...);
test("reset --all removes only keys titled mattstack ...", ...);                     // Review Focus 4
test("status --json reports the fingerprint and registration", ...);
```

- [ ] **Step 2: Run** `bun test commands/__tests__/team-keys.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `commands/team-keys.ts` and the routing.
- [ ] **Step 4: Run** the file, then `bun test lib/team/signing commands/__tests__/team-keys.test.ts lib/__tests__/command-tree*.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `"team: rt team keys register, reset and status"`
