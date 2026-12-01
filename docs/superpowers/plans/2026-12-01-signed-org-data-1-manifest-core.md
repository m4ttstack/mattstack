# Signed Org Data, Plan 1 of 5: Manifest Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (Native, or its Native with reviews variant) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A pure library that builds, signs and verifies scope manifests from git objects, and walks an org repo's history to decide each scope's outcome (accepted, unverifiable, stale signer, tampered, rewound, can't bridge, waiting).

**Architecture:** New folder `lib/team/signing/`. Everything reads git objects through one injected `Git` runner, signs and verifies through `ssh-keygen -Y` (SSHSIG), and takes live forge checks through an injected `LiveChecks` interface, so this plan ships with fakes and no forge, keychain or trust-record storage. Plans 2 to 5 wire it into keys, storage, readers, writes and rollout.

**Tech Stack:** Bun, TypeScript, `bun test`, git CLI, OpenSSH `ssh-keygen -Y sign/verify`.

**Spec:** `docs/superpowers/specs/2026-12-01-signed-org-data-design.md`

**The five plans:**
1. Manifest core (this plan)
2. Keys and forge: keychain keys, forge signing-key registration, the real `LiveChecks`
3. Trust record, anchors and readers: persisting `TrustState`, anchors in invites, resolver and pack pinning
4. Writes and sync: signing on every write, verify before integrate, rebase re-sign, revert, restore, notices
5. Rollout and admin verbs: `ORG_LAYOUT` bump, conversion, bootstrap, roster change, `rt team recover`, `rt team adopt`, trial branches

## Global Constraints

- Run tests from the repo root: `bun test lib/team/signing` (bun reads `bunfig.toml` only from the cwd; the preload isolates HOME).
- Every git call passes `-c core.hooksPath=/dev/null` and runs with `childEnv()` from `lib/subprocess.ts`.
- Manifests are read only from git objects at a commit, never from the working tree.
- SSHSIG namespace is exactly `mattstack-manifest`.
- Ordering comes only from `seq`, `prev` and commit ancestry, never wall-clock time.
- Only `tampered` may lead to a revert; every other non-accepted outcome holds.
- Comments state only constraints the code cannot show (clean-code comments rule).
- No new runtime dependency: hashing uses `node:crypto`, signing shells out to `ssh-keygen`.

## Review Focus

1. **A merge commit whose two parents both descend from the walk mark** must hold as `cant-bridge`, and the mark must not move past it. Owner: Task 7.
2. **A back-dated link on a merge's foreign side** (parent not descending from the mark, even when that parent is first) must never count. Owner: Task 7.
3. **An older manifest re-committed byte-for-byte at the tip** must read as the same link, and the scope as tampered (the tip is not the newest valid link). Owner: Task 8.
4. **A held link (unverifiable) must be acceptable on a later walk** after the mark has moved past it. Owner: Task 8.
5. **A symlink, or a file swapped for a symlink with the same blob**, inside a scope must be tamper even when path and content hash match. Owner: Task 3.

---

## File Structure

| File | Responsibility |
|---|---|
| `lib/team/signing/types.ts` | Shared types: `ScopeId`, `ManifestBody`, `Manifest`, `FileEntry`, `OrgIdentity`, `Outcome`, `TrustState`, `LiveChecks`, `Git` |
| `lib/team/signing/canonical.ts` | Canonical JSON bytes and sha256 helpers |
| `lib/team/signing/manifest.ts` | Build, parse, hash manifests; `manifestPath(scope)` |
| `lib/team/signing/sshsig.ts` | `sign` and `verify` through `ssh-keygen -Y`; key fingerprint |
| `lib/team/signing/git.ts` | The `Git` runner and object reads (`lsTree`, `blob`, `isAncestor`, `ancestryPath`, `revList`) |
| `lib/team/signing/scopes.ts` | Scope layout at a commit: team list from the roles block, path to scope, entries with mode and sha256 |
| `lib/team/signing/sign-scope.ts` | Produce a signed manifest for a scope at a commit |
| `lib/team/signing/authority.ts` | Pure rules: org link authority, key directory change rule, promotion, self-service, recovery |
| `lib/team/signing/line.ts` | The walk mark: counting commits, foreign sides, undecided merges, mark relocation |
| `lib/team/signing/walk.ts` | Per-scope chain walk and outcomes |
| `lib/team/signing/__tests__/chain-world.ts` | Test world: org repo plus ssh keys, helpers to sign and commit links |

---

### Task 1: Types, canonical bytes and manifests

**Files:**
- Create: `packages/rt-client/src/settings/signed-org.ts` (shared with rt-client readers in plan 3, which cannot import from `lib/`), `lib/team/signing/types.ts`, `lib/team/signing/canonical.ts`, `lib/team/signing/manifest.ts`
- Test: `lib/team/signing/__tests__/manifest.test.ts`

**Interfaces:**
- Produces:
  - In `packages/rt-client/src/settings/signed-org.ts`: `type ScopeId = "org" | \`team:${string}\``, `SIGNED_LAYOUT = 6` (a literal, never derived from `ORG_LAYOUT`), `scopeDirName(scope: ScopeId): string` (`org` or `team-<name>`). `lib/team/signing/types.ts` re-exports them.
  - `FORGE_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,38})$/`
  - `type OrgIdentity = { host: string; path: string }`
  - `type FileEntry = { path: string; mode: "100644" | "100755"; sha256: string }`
  - `type ManifestBody = { v: 1; org: OrgIdentity; branch: string; scope: ScopeId; seq: number; prev: string | null; files: FileEntry[]; signer: { username: string; fingerprint: string } }`
  - `type Manifest = { body: ManifestBody; sig: string }`
  - `type Tri = "yes" | "no" | "unknown"` (`unknown`: the check could not run this time, such as an outage, a rate limit or an expired token)
  - `type Access = Tri | "unreadable"` (`unreadable`: this Mac can never read the answer, such as a read-only member asking for someone else's repo permission)
  - `type LiveChecks = { keyListed(username: string, publicKey: string): Promise<Tri>; forgeKeys(username: string): Promise<string[] | "unknown">; pushAccess(username: string): Promise<Access>; repoAdmin(username: string): Promise<Access>; wasTip(commit: string, since: string): Promise<Access> }` (`wasTip`: whether the forge's push record shows this commit was ever the branch tip, reading the record back as far as the push whose tip is `since` or an ancestor of it)
  - `canonicalBytes(value: unknown): Uint8Array` (UTF-8 JSON, object keys sorted recursively, no whitespace, arrays kept in order)
  - `sha256Hex(bytes: Uint8Array | string): string`
  - `manifestPath(scope: ScopeId): string` (`"org"` → `mattstack/manifest.json`; `team:<t>` → `mattstack/teams/<t>/manifest.json`)
  - `KEYS_REL = "mattstack/org/keys.json"`
  - `signedBytes(body: ManifestBody): Uint8Array` (= `canonicalBytes(body)`)
  - `manifestHash(m: Manifest): string` (= `sha256Hex(canonicalBytes(m))`)
  - `serializeManifest(m: Manifest): string` (pretty JSON plus trailing newline)
  - `parseManifest(text: string): Manifest | null` (null on any shape error: wrong `v`, `seq` not a positive integer, `prev` null with `seq` ≠ 1 or non-null with `seq` = 1, files unsorted or duplicated, mode not in the two allowed values, extra keys, `signer.username` not matching `FORGE_HANDLE_RE`, since it reaches a forge API path and an allowed-signers file)

- [ ] **Step 1: Write the failing tests**

```ts
describe("canonicalBytes", () => {
  test("sorts keys recursively and drops whitespace", () => {
    expect(new TextDecoder().decode(canonicalBytes({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } })))
      .toBe('{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}');
  });
});
describe("manifest", () => {
  test("round-trips and hashes stably", () => {
    const m = sampleManifest();
    expect(parseManifest(serializeManifest(m))).toEqual(m);
    expect(manifestHash(m)).toBe(manifestHash(parseManifest(serializeManifest(m))!));
  });
  test("rejects seq 1 with a prev, seq 2 without one, unsorted files, a symlink mode, an extra key, a signer that is not a forge handle", () => {
    for (const bad of [withBody({ seq: 1, prev: "ab" }), withBody({ seq: 2, prev: null }), withFiles(["b", "a"]), withMode("120000"), { ...sampleManifest(), extra: 1 }, withSigner("../x\nevil")])
      expect(parseManifest(JSON.stringify(bad))).toBeNull();
  });
  test("manifestPath", () => {
    expect(manifestPath("org")).toBe("mattstack/manifest.json");
    expect(manifestPath("team:widgets")).toBe("mattstack/teams/widgets/manifest.json");
  });
});
```

`sampleManifest`, `withBody`, `withFiles`, `withMode` are local helpers in the test file.

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/manifest.test.ts`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** the four files to the interfaces above.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git add lib/team/signing packages/rt-client/src/settings/signed-org.ts && git commit -m "signing: manifest types, canonical bytes, parse and hash"`

---

### Task 2: SSHSIG sign and verify

**Files:**
- Create: `lib/team/signing/sshsig.ts`
- Test: `lib/team/signing/__tests__/sshsig.test.ts`

**Interfaces:**
- Produces:
  - `type Signer = { username: string; publicKey: string; fingerprint: string; sign(bytes: Uint8Array): Promise<string> }`
  - `fileSigner(username: string, privateKeyPath: string): Promise<Signer>` (reads `<path>.pub`; signs with `ssh-keygen -Y sign -n mattstack-manifest -f <path>` on stdin)
  - `verifySig(bytes: Uint8Array, sig: string, username: string, publicKey: string): Promise<boolean>` (writes a temp allowed-signers file `<username> <publicKey>`, runs `ssh-keygen -Y verify -n mattstack-manifest -I <username> -f <file> -s <sigfile>`; false on any non-zero exit)
  - `fingerprintOf(publicKey: string): Promise<string>` (`ssh-keygen -lf -`, the `SHA256:...` field)
- Test helper (used by `chain-world.ts` in Task 6, but first needed here): `makeKey(dir: string, name: string): Promise<string>` runs `ssh-keygen -q -t ed25519 -N "" -C <name> -f <dir>/<name>` and returns the private key path. Put it in `lib/team/signing/__tests__/keys.ts` now; Task 6 reuses it.

- [ ] **Step 1: Write the failing tests**

```ts
test("a signature verifies for its signer and bytes", async () => {
  const s = await fileSigner("dev1", await makeKey(tmp, "dev1"));
  const sig = await s.sign(bytes("hello"));
  expect(await verifySig(bytes("hello"), sig, "dev1", s.publicKey)).toBe(true);
});
test("it fails for other bytes, another key, or another username", async () => {
  const a = await fileSigner("dev1", await makeKey(tmp, "a"));
  const b = await fileSigner("dev2", await makeKey(tmp, "b"));
  const sig = await a.sign(bytes("hello"));
  expect(await verifySig(bytes("hellp"), sig, "dev1", a.publicKey)).toBe(false);
  expect(await verifySig(bytes("hello"), sig, "dev1", b.publicKey)).toBe(false);
  expect(await verifySig(bytes("hello"), sig, "dev2", a.publicKey)).toBe(true); // identity binds via the manifest body, not the allowed-signers name
});
test("a signature in another namespace does not verify", async () => { /* sign with -n other via execFile, expect false */ });
test("fingerprintOf returns SHA256:", async () => { expect(await fingerprintOf(a.publicKey)).toMatch(/^SHA256:/); });
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/sshsig.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `sshsig.ts`. Temp files go in a fresh `mkdtemp` folder removed in `finally`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: SSHSIG sign and verify through ssh-keygen"`

---

### Task 3: Git object reads and scope layout

**Files:**
- Create: `lib/team/signing/git.ts`, `lib/team/signing/scopes.ts`
- Test: `lib/team/signing/__tests__/scopes.test.ts`

**Interfaces:**
- Consumes: `ScopeId`, `FileEntry`, `manifestPath` (Task 1); `ORG_STORE_REL`, `parseStoreTextStrict`, `rolesFrom` from rt-client.
- Produces:
  - `type Git = { run(args: string[]): Promise<{ code: number; stdout: string }> }` and `gitAt(repoDir: string): Git` (prefixes `-C <dir> -c core.hooksPath=/dev/null`, 5 s timeout via `runCapture`)
  - `lsTree(git: Git, commit: string): Promise<{ mode: string; type: string; oid: string; path: string }[]>` (`ls-tree -r -z --full-tree`)
  - `blob(git: Git, oid: string): Promise<Uint8Array>`
  - `isAncestor(git: Git, a: string, b: string): Promise<boolean>` (`merge-base --is-ancestor`)
  - `mergeBase(git: Git, a: string, b: string): Promise<string | null>`
  - `revList(git: Git, args: string[]): Promise<{ sha: string; parents: string[] }[]>` (`rev-list --parents` plus the given args, in git's output order)
  - `ancestryPath(git: Git, from: string, to: string): Promise<{ sha: string; parents: string[] }[]>` (`rev-list --ancestry-path --topo-order --reverse --parents <from>..<to>`)
  - `teamsAt(git: Git, commit: string): Promise<string[]>` (roles block in `ORG_STORE_REL` at the commit; `[]` when absent or unparseable)
  - `scopeOf(path: string, teams: string[]): ScopeId` (inside a listed `mattstack/teams/<t>/` → `team:<t>`; everything else → `org`)
  - `type ScopeSnapshot = { entries: FileEntry[]; manifestOid: string | null; violations: string[] }`
  - `scopesAt(git: Git, commit: string): Promise<Map<ScopeId, ScopeSnapshot>>` (every listed team gets an entry even when empty; the scope's own `manifest.json` is excluded from `entries` and reported as `manifestOid`; a symlink (`120000`), submodule (`160000`) or any mode outside the two regular modes adds a violation naming the path)

- [ ] **Step 1: Write the failing tests** against a real repo from `orgWorld()` (`lib/team/__tests__/org-world.ts`):

```ts
test("team folders listed in the roles block are team scopes; everything else is org", async () => {
  const w = orgWorld();
  const s = await scopesAt(gitAt(w.root), "HEAD");
  expect([...s.keys()].sort()).toEqual(["org", "team:widgets"]);
  expect(s.get("team:widgets")!.entries.map(e => e.path)).toContain("mattstack/teams/widgets/settings.team.jsonc");
  expect(s.get("org")!.entries.map(e => e.path)).toContain(".claude-plugin/marketplace.json");
});
test("an unlisted folder under teams/ belongs to the org scope", async () => { /* add mattstack/teams/rogue/x, commit, expect org entries contain it */ });
test("a stray root file belongs to the org scope", async () => { /* add notes.txt */ });
test("sha256 is of the blob content, mode is recorded", async () => { /* chmod +x a file, expect mode 100755 and sha256 of its bytes */ });
test("a symlink inside a scope is a violation even with the same content", async () => { /* ln -s, expect violations to name the path */ });
test("the scope's manifest.json is reported, not listed", async () => { /* write a manifest file, expect manifestOid set and not in entries */ });
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/scopes.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `git.ts` and `scopes.ts`. Read blobs in one `git cat-file --batch` process per call to `scopesAt`, not one process per file.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: scope layout and entries from git objects"`

---

### Task 4: Signing a scope and checking a link's shape

**Files:**
- Create: `lib/team/signing/sign-scope.ts`
- Test: `lib/team/signing/__tests__/sign-scope.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces:
  - `buildBody(o: { org: OrgIdentity; branch: string; scope: ScopeId; prev: Manifest | null; entries: FileEntry[]; signer: Signer }): ManifestBody` (`seq` = `prev.body.seq + 1` or 1; `prev` = `manifestHash(prev)` or null)
  - `signScope(o: same as buildBody): Promise<Manifest>`
  - `type ShapeFailure = "files" | "identity" | "seq" | "prev" | "violation" | "parse"`
  - `checkShape(o: { manifest: Manifest; snapshot: ScopeSnapshot; org: OrgIdentity; branch: string; scope: ScopeId; previous: Manifest | null }): ShapeFailure | null` (files must equal `snapshot.entries` exactly; identity must match org, branch and scope; `seq` and `prev` must follow `previous`, or be 1 and null when `previous` is null; any snapshot violation fails)

- [ ] **Step 1: Write the failing tests**

```ts
test("a fresh scope signs at seq 1 with no prev", async () => { const m = await signScope({ ..., prev: null }); expect(m.body.seq).toBe(1); expect(m.body.prev).toBeNull(); });
test("the next link chains by seq and prev hash", async () => { const m2 = await signScope({ ..., prev: m1 }); expect(m2.body).toMatchObject({ seq: 2, prev: manifestHash(m1) }); });
test("checkShape passes a matching link and names each failure", () => {
  expect(checkShape(ok)).toBeNull();
  expect(checkShape({ ...ok, snapshot: withExtraFile })).toBe("files");
  expect(checkShape({ ...ok, branch: "trial" })).toBe("identity");
  expect(checkShape({ ...ok, org: { host: "github.com", path: "fork/acme" } })).toBe("identity");
  expect(checkShape({ ...ok, previous: m2 })).toBe("seq");
  expect(checkShape({ ...ok, snapshot: withSymlink })).toBe("violation");
});
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/sign-scope.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `sign-scope.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: sign a scope and check a link's shape"`

---

### Task 5: Authority rules

**Files:**
- Create: `lib/team/signing/authority.ts`
- Test: `lib/team/signing/__tests__/authority.test.ts`

**Interfaces:**
- Consumes: `OrgRoles`, `roleOf`, `orgStoreChangeRefusal` (rt-client); `KEYS_REL` (Task 1).
- Produces:
  - `type KeyDirectory = Record<string, string[]>` and `parseKeyDirectory(text: string | null): KeyDirectory` (`{}` on absent or malformed)
  - `type OrgState = { roles: OrgRoles; keys: KeyDirectory; storeText: string | null; layout: number }` (`layout` is the marker's layout at that commit; plan 5 makes `orgStoreChangeRefusal` depend on it)
  - `type LinkKind = "normal" | "self-service" | "recovery"`
  - `classifyOrgLink(o: { prior: OrgState; next: OrgState; signer: string; signerKey: string }): LinkKind` (self-service: `signerKey` is not in `prior.keys[signer]`, the signer holds a role in `prior.roles`, and the only difference between `prior` and `next` is `keys[signer]`; recovery: the signer holds no role in `prior.roles`; otherwise normal)
  - `orgLinkRefusal(o: { prior: OrgState; next: OrgState; signer: string; kind: LinkKind }): string | null` (normal: signer is an admin or org owner in `prior.roles`, `orgStoreChangeRefusal(roleOf(signer, prior.roles), priorStore, nextStore)` passes, and `keyChangeRefusal` passes; self-service: always null here, the live check decides; recovery: null here, the live checks decide, and the `orgStoreChangeRefusal` rerun is skipped)
  - `keyChangeRefusal(o: { prior: OrgState; next: OrgState; signer: string }): string | null` (for every username whose key list changed: an org owner's entry may change only by an org owner or that owner; an admin's or team owner's entry by an admin, an org owner or that person)
  - `promotedOwners(prior: OrgRoles, next: OrgRoles): string[]` (usernames newly in `owners`)
  - `teamLinkRefusal(o: { org: OrgState; team: string; signer: string }): string | null` (signer is an owner of that team, an admin or an org owner in `org.roles`)
  - `signerKeyFor(o: { kind: LinkKind; keys: KeyDirectory; signer: string; fingerprint: string }): "directory" | "forge"` (forge for self-service and recovery, directory otherwise; the walk then fetches the key accordingly)

- [ ] **Step 1: Write the failing tests**

```ts
test("a member cannot sign an org link", () => expect(orgLinkRefusal(asSigner("dev3"))).not.toBeNull());
test("an admin cannot change owners by hand", () => expect(orgLinkRefusal(adminChangesOwners)).toMatch(/org owner/));
test("an edit cannot grant itself the role that approves it", () => expect(orgLinkRefusal(memberAddsSelfAsAdmin)).not.toBeNull());
test("an admin cannot add a key under an org owner's name", () => expect(keyChangeRefusal(adminAddsOwnerKey)).not.toBeNull());
test("an admin may add a key for another admin or a team owner", () => expect(keyChangeRefusal(adminAddsAdminKey)).toBeNull());
test("a role holder changing only their own entry with a new key is self-service", () => expect(classifyOrgLink(selfService)).toBe("self-service"));
test("a self-service link that also changes roles is not self-service", () => expect(classifyOrgLink(selfServicePlusRoles)).toBe("normal"));
test("a signer with no prior role is a recovery link", () => expect(classifyOrgLink(noRoleSigner)).toBe("recovery"));
test("promotedOwners lists new owners only", () => expect(promotedOwners(rolesA, rolesB)).toEqual(["dev4"]));
test("a team link needs that team's owner, an admin or an org owner", () => {
  expect(teamLinkRefusal({ org, team: "widgets", signer: "dev2" })).toBeNull();
  expect(teamLinkRefusal({ org, team: "gadgets", signer: "dev2" })).not.toBeNull();
});
```

Fixtures are plain `OrgState` literals built in the test file.

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/authority.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `authority.ts`. It is pure: no git, no I/O.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: authority rules for org, key directory and team links"`

---

### Task 6: Chain test world

**Files:**
- Create: `lib/team/signing/__tests__/chain-world.ts`
- Test: `lib/team/signing/__tests__/chain-world.test.ts`

**Interfaces:**
- Consumes: `orgWorld` (`lib/team/__tests__/org-world.ts`), `makeKey`, `fileSigner`, `scopesAt`, `signScope`, `manifestPath`, `KEYS_REL`.
- Produces (test-only):
  - `chainWorld(): Promise<ChainWorld>`: an `orgWorld()` with keys for `dev1` (admin), `dev2` (widgets owner), `dev3` (member), `owner1` (org owner; roles become `{ owners: ["owner1"], admins: ["dev1"], teams: { widgets: { owners: ["dev2"] } } }`), `keys.json` listing dev1, dev2 and owner1, every scope signed at seq 1 by `owner1` and committed as the conversion commit `w.conversion`
  - `ChainWorld` = the `orgWorld` fields plus `identity: OrgIdentity` (`{ host: "github.com", path: "acme/org" }`), `branch: "main"`, `signers: Record<"dev1" | "dev2" | "dev3" | "owner1", Signer>`, `git: Git`
  - `w.change(o: { scope: ScopeId; edit: (root: string) => void; signer: keyof signers | Signer; prev?: Manifest | "current" | null }): Promise<{ commit: string; manifest: Manifest }>`: applies the edit, signs the scope against `prev` (default the scope's current manifest), writes the manifest, commits
  - `w.tamper(edit: (root: string) => void): Promise<string>`: commits an edit with no re-sign
  - `w.mergeOnTop(o: { first: string; second: string }): Promise<string>`: creates a merge commit with the given parent order (`git commit-tree`), moves the branch to it
  - `w.rewrite(commits: string[]): Promise<void>`: resets the branch onto a rebuilt history (for rewind tests)
  - `w.manifest(scope: ScopeId, commit?: string): Promise<Manifest>`
  - `w.live`: a `FakeLiveChecks` implementing `LiveChecks` (Task 1) whose answers tests set per username and key, defaulting to "yes"

- [ ] **Step 1: Write the failing test**

```ts
test("the conversion commit signs every scope at seq 1 and they verify", async () => {
  const w = await chainWorld();
  for (const scope of ["org", "team:widgets"] as const) {
    const m = await w.manifest(scope, w.conversion);
    expect(m.body.seq).toBe(1);
    expect(await verifySig(signedBytes(m.body), m.sig, "owner1", w.signers.owner1.publicKey)).toBe(true);
  }
});
test("change chains the next link", async () => { const { manifest } = await w.change({ scope: "team:widgets", edit: setTitle("x"), signer: "dev2" }); expect(manifest.body.seq).toBe(2); });
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/chain-world.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `chain-world.ts`. Keys go in a temp folder cleaned by `cleanupOrgWorlds()` in `afterEach`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: chain test world"`

---

### Task 7: The walk mark (which commits count)

**Files:**
- Create: `lib/team/signing/line.ts`
- Modify: `lib/team/signing/types.ts` (add `TrustState`)
- Test: `lib/team/signing/__tests__/line.test.ts`

**Interfaces:**
- Consumes: `Git`, `isAncestor`, `revList` (Task 3); `ScopeId`.
- Produces:
  - `type AcceptedLink = { manifestHash: string; seq: number; commit: string }`
  - `type TrustState = { start: string; mark: string; foreign: string[]; scopes: Partial<Record<ScopeId, AcceptedLink>>; anchored: Partial<Record<ScopeId, { manifestHash: string; seq: number }>> }` (`start` is the mark's first value: the anchored commit, the conversion commit or the creating commit; it never moves except on a relocation, where it becomes the new mark)
  - `type Line = { kind: "line"; walked: string[]; fresh: string[]; foreign: string[]; mergesDecided: string[]; undecided: { merge: string; split: string } | null; nextMark: string; start: string } | { kind: "rewound"; missing: ScopeId[] }` (`start` is `state.start`, or the relocated mark after a rewrite)
  - `lineFrom(git: Git, state: TrustState, tip: string, o: { acceptedAt: (commit: string) => Promise<boolean>; wasTip: (commit: string, since: string) => Promise<Access> }): Promise<Line>`
    - **Normal case**, `state.mark` an ancestor of `tip`: `fresh` = `ancestryPath(mark, tip)`. For each merge among them: a parent that is not `mark` and not on the ancestry path is foreign (its commits go in `foreign`) and the merge goes in `mergesDecided`. A merge with two or more parents on the ancestry path (or equal to `mark`) asks `wasTip(parent, split)` of each such parent other than `mark` (a parent equal to `mark` was a tip by definition and counts as "yes" with no call): a parent answering "no" is foreign; if every one answers "no", all are foreign and the merge is in `mergesDecided`; if two or more answer "yes", or any answers "unknown" or "unreadable", it sets `undecided` to that merge and the merge-base of those parents, and `fresh` is cut to commits that are ancestors of that split. `nextMark` is `tip`, or the split when `undecided` is set.
    - **walked** = commits on `ancestryPath(state.start, state.mark)` plus `state.start`, minus `state.foreign`. Commits before `start` never appear, so nothing before a Mac's anchor yields a candidate.
    - **Rewrite**, `state.mark` not an ancestor of `tip`: the new mark is the first commit in `ancestryPath`-order from the root to `tip` (`rev-list --topo-order --reverse --parents <tip>`) for which `acceptedAt(commit)` is true (the caller checks that the commit's tree holds every accepted manifest, byte-equal); the result is then computed exactly as the normal case from that mark, with `start` and `walked` reset to just that commit. When none qualifies: `rewound` with the scopes whose accepted manifest is in no commit's tree.

- [ ] **Step 1: Write the failing tests** on `chainWorld()`:

```ts
test("linear history: everything after the mark is fresh", async () => { /* two changes; fresh equals both commits in order; nextMark = tip */ });
test("a merge's foreign side never counts, even as the first parent", async () => {
  // back-dated commit B on a parent before the mark; mergeOnTop({ first: B, second: realTip })
  const line = await lineFrom(w.git, state, merge, { acceptedAt: async () => true, wasTip: async () => "unknown" });
  expect(line.kind === "line" && line.fresh).not.toContain(B);
  expect(line.kind === "line" && line.foreign).toContain(B);
});
test("two sibling parents after the mark with an unreadable push record: undecided, fresh cut at the split, mark held before it", async () => {
  // branch two changes from the tip; merge them; wasTip answers "unreadable"
  expect(line.undecided).toEqual({ merge, split });
  expect(line.nextMark).toBe(split);
  expect(line.fresh.every(c => isAncestorSync(c, split))).toBe(true);
});
test("two sibling parents where the push record shows only one was ever the tip: the other is foreign", async () => { /* wasTip yes for A, no for B; expect foreign contains B's commits, undecided null */ });
test("two sibling parents neither of which was ever the tip: both foreign, merge decided", async () => { /* expect mergesDecided contains merge */ });
test("walked history excludes recorded foreign commits", async () => { /* state.foreign = [B]; walked not containing B */ });
test("walked history never reaches before start, even through an old merge's foreign side", async () => {
  // an old merge (before the anchor) whose foreign side holds a back-dated link; state.start = anchored commit
  expect(line.kind === "line" && line.walked).not.toContain(backDated);
});
test("a rewrite relocates the mark to the first commit holding every accepted manifest", async () => {
  // rewrite: O11, slipped team link, O12 re-committed byte-for-byte
  expect(line.kind === "line" && line.walked).toEqual([reCommittedO12]);
  expect(line.kind === "line" && [...line.walked, ...line.fresh]).not.toContain(slipped);
});
test("after a rewrite the merge rules still apply from the relocated mark", async () => { /* add a back-dated merge after the relocated mark; expect it foreign */ });
test("a rewrite that drops an accepted manifest everywhere is rewound", async () => { expect(line).toEqual({ kind: "rewound", missing: ["team:widgets"] }); });
```

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/line.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `line.ts`.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Commit** `"signing: the walk mark and which commits count"`

---

### Task 8: The chain walk and outcomes

**Files:**
- Create: `lib/team/signing/walk.ts`
- Modify: `lib/team/signing/types.ts` (add `Outcome`)
- Test: `lib/team/signing/__tests__/walk.test.ts`

**Interfaces:**
- Consumes: everything above, including `Tri` and `LiveChecks` (Task 1).
- Produces:
  - `type Outcome = { kind: "accepted"; link: AcceptedLink } | { kind: "unverifiable"; at: AcceptedLink | null } | { kind: "stale-signer"; at: AcceptedLink | null; tip: string } | { kind: "tampered"; at: AcceptedLink | null; reason: string } | { kind: "rewound" } | { kind: "cant-bridge"; at: AcceptedLink | null; reason: string } | { kind: "waiting"; at: AcceptedLink | null }`
  - `type Choice = { scope: ScopeId; kind: "fork" | "merge"; keep: string }` (an org owner's pick through `rt team adopt` in plan 5: the commit whose side wins a fork or an undecided merge)
  - `walk(o: { git: Git; identity: OrgIdentity; branch: string; state: TrustState; tip: string; live: LiveChecks; choices?: Choice[] }): Promise<{ outcomes: Partial<Record<ScopeId, Outcome>>; state: TrustState; mergesDecided: string[] }>`

The walk, per scope, org first:
1. Build the counting order: `walked` then `fresh` from `lineFrom`. Index each scope's manifest blob at each commit; a manifest whose bytes equal an earlier one is the same link (first occurrence). On the normal path only `fresh` is indexed; `walked` is indexed lazily, only when a scope has a held link or needs a first acceptance.
2. The set of team scopes at any point comes from the org state accepted at that point, never from the commit's own roles block. A team listed at the tip but not in the accepted org state is not a scope yet; a team dropped by a tampered org link is still a scope.
3. Start from `state.scopes[scope]`, else `state.anchored[scope]`, else genesis (no accepted link; the `seq` 1 link is the first candidate). A first acceptance whose `seq` 1 link lies before `state.start` (after a relocation) is `cant-bridge`.
4. Candidates = indexed manifests whose `prev` is the current link's hash (or `seq` 1 at genesis). Drop any that fail `checkShape`, the signature (key from the directory of the org state accepted at the previous org link, or, for a team link, the newest accepted org link at or before its commit; from `live.forgeKeys` for self-service and recovery links) or authority (`orgLinkRefusal` with the layout at that commit / `teamLinkRefusal`). Of the rest, the earliest in counting order wins, unless a `Choice` for this scope names a fork's other side.
5. Forge-vouched links (self-service, recovery, any org link where `promotedOwners` is non-empty: each promoted owner's every directory key must be `keyListed` "yes"; recovery also needs `repoAdmin` "yes" and every prior owner and admin `pushAccess` "no") get live checks at any position:
   - `unknown` → `unverifiable`; `unreadable` → `cant-bridge`;
   - `no` at the tip → `tampered`;
   - `no` before the tip → `cant-bridge` only when a later candidate link vouches for it (signed by a key the directory listed before it, or by the same person with a key `forgeKeys` lists now); otherwise `tampered`;
   - a recovery link whose signer gets `repoAdmin` "no" → `tampered` at any position.
6. Team scope: if the org scope's outcome is not `accepted` and the team link's commit is after the org scope's last accepted commit, stop with `waiting`.
7. At the end: the tip's scope must be the last accepted link (tip manifest bytes equal, files match); otherwise `tampered`. A new tip link's signer gets `keyListed` and `pushAccess`: `unknown` → `unverifiable`; `no` → `stale-signer`; `unreadable` skips the push-access part. Held outcomes keep `at` = the last accepted link, and `state.scopes` keeps it too.
8. `rewound` from `lineFrom` gives `rewound` for its missing scopes. An undecided merge gives `cant-bridge` for any scope whose next link would be past the split, unless a `Choice` of kind "merge" names the side to keep, which then counts as the only side.
9. A decided merge whose foreign side changed files in a scope leaves that scope's tip files unmatched, so it reads as `tampered`; every decided merge is returned in `mergesDecided` so plan 4 can send a notice even when no scope changed.
10. The returned `state.mark` is `nextMark` and `state.start` is `line.start`, and `state.foreign` adds the new foreign commits.

- [ ] **Step 1: Write the failing tests** (each on `chainWorld()`, live answers default to "yes"):

```ts
test("a valid chain is accepted to the tip", ...);                                     // accepted, link.seq 3
test("Carol made admin at seq 2 can sign seq 3", ...);                                 // accepted
test("Mallory demoted at seq 2 cannot sign seq 3", ...);                               // tampered, at.seq 2
test("a demoted admin's M2' pushed after the genuine M2 loses the fork", ...);         // tampered at tip, at = M2
test("a hand edit with no re-sign is tampered", ...);                                  // reason mentions files
test("an older manifest re-committed byte-for-byte at the tip is tampered", ...);       // Review Focus 3
test("a forged tip with a junk prev keeps the legitimate links behind it", ...);       // tampered, at = newest legit link
test("forge down at the tip is unverifiable and the link is accepted on a later walk", ...); // Review Focus 4
test("a tip signer who lost push access is stale-signer, not tampered", ...);
test("a self-service key link with the new key listed is accepted", ...);
test("a self-service link whose key the forge no longer lists, vouched by a later link, is cant-bridge", ...);
test("a forged self-service link under someone else's name with nothing vouching for it is tampered", ...);
test("an admin's key under the org owner's name is tampered", ...);
test("a promotion keeping an unlisted key is tampered at the tip", ...);
test("a recovery link is accepted only when the signer is repo admin and no prior owner has push access", ...);
test("a recovery link whose signer is not a repo admin is tampered, even before the tip", ...);
test("a recovery link on a Mac that cannot read permissions is cant-bridge", ...);   // unreadable
test("a recovery link during a forge outage is unverifiable", ...);                   // unknown
test("a team listed only by a tampered org link is not a scope; one dropped by it still is", ...);
test("a decided merge with foreign content is tampered and listed in mergesDecided", ...);
test("a first acceptance needing a link before a relocated mark is cant-bridge", ...);
test("a sibling merge resolved by the push record walks on; an owner's merge choice resolves an undecided one", ...);
test("a team link signed by a removed owner after the removal is tampered", ...);
test("a team link waits while the org scope ahead of it is tampered", ...);              // waiting
test("a team owner's link made while the org scope sat tampered is judged by the last good org state", ...);
test("first acceptance of a team scope walks from seq 1", ...);
test("a back-dated team link on a merge's foreign side never counts", ...);            // Review Focus 2
test("an undecided merge is cant-bridge and the mark stays before the split", ...);     // Review Focus 1
test("a replayed manifest from a trial branch is tampered", ...);                      // identity
test("a rewrite that drops an accepted manifest is rewound", ...);
```

Each test names its expected `Outcome.kind` and, for held outcomes, `at.seq`.

- [ ] **Step 2: Run** `bun test lib/team/signing/__tests__/walk.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `walk.ts` to the algorithm above. Read each commit's scopes once (`scopesAt`) and cache by commit within one `walk` call.
- [ ] **Step 4: Run** again. Expected: PASS.
- [ ] **Step 5: Run the folder** `bun test lib/team/signing`. Expected: PASS, every file.
- [ ] **Step 6: Commit** `"signing: chain walk and outcomes"`

---

## Self-review notes

- Spec coverage for this plan: Scopes, Manifests, the key directory rules, Accepting new states (walk mark, forks, link checks, live checks, first acceptance) and Outcomes. Reverting and restoring, readers, writes, the trust record's storage, anchors, rollout, recovery and adopt verbs are plans 3 to 5; their pure decisions (newest valid link, outcome kinds) come from Task 8's output.
- `TrustState` is in-memory here; plan 3 persists it.
- The real `LiveChecks` is plan 2; this plan uses `FakeLiveChecks` only.
