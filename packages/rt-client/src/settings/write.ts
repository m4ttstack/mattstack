/**
 * The settings write path (RT-47): `setSetting` — a single, comment-preserving
 * write into one of the AUTHORED stores (user/org/team/machine; `default` is
 * a read-only rung and never appears here).
 *
 * Writes go through jsonc-parser's `modify`/`applyEdits` rather than
 * parse-mutate-stringify, so existing comments and formatting in the store
 * file survive a write to an unrelated key (verified: `modify` only rewrites
 * the minimal edit range needed for the touched path; everything else in the
 * document — including comments — is untouched text).
 *
 * JSONPath segments are literal object keys, not `.`-namespaced walks: a
 * global write targets `[key]` (e.g. `["rt.hooks"]`) and a repoScoped write
 * targets `["repos", identity, key]`. A dotted key like `"rt.roles"` is one
 * path segment, not two — jsonc-parser never splits on `.` (verified with a
 * throwaway script against the installed 3.3.1). Missing parents (`"repos"`,
 * or the identity's section under it) are created by `modify` itself, and
 * that creation is comment-safe — no special-casing needed here.
 *
 * Creating an absent store file (user/machine only; see "Store selection"
 * below for why shared stores are never auto-created): the file is seeded
 * in-memory as `// header comment\n{}\n` BEFORE the first `modify` call.
 * This is required, not cosmetic — a verified footgun: running `modify` on a
 * comment-only document with NO braces at all (e.g. just `// header\n`)
 * places the new object first and re-emits the header AFTER the closing
 * brace, which is backwards. Seeding an empty object ahead of time gives
 * `modify` real JSON structure to edit into, and the header comment stays
 * exactly where it was written, above the object.
 *
 * ── Refusals ────────────────────────────────────────────────────────────
 * In order: unregistered key, migrated:false (naming `def.legacyFile`), a
 * scope the def does not list, a
 * repoIdentity supplied for a key that is not `repoScoped`, `validate-write.ts`'s
 * `validateWrite` (type check and path-literal guard, then the layer schema,
 * then the merged result), and finally, only for `scope: "org"` or `"team"`, a
 * shared store that cannot be resolved (see below). Filesystem-touching checks
 * (store resolution) run last, after every pure/in-memory refusal, so a bad call
 * never creates or touches a file it was going to refuse anyway. Last of all,
 * at the store seam itself (so `unsetSetting` is covered too), a test run may
 * not touch a store under the account's real ~/.mattstack (test-isolation.ts).
 *
 * ── The path-literal guard is scope-aware ──────────────────────────────
 * `validateWrite` mirrors `resolve.ts`'s `validateForScope`: `def.pathGuardFields`
 * (wave 1: `rt.roles.hook`) is enforced at `user`, `org` and `team` scope, where a
 * path literal would silently stop applying the moment a teammate's checkout
 * (or this developer's own machine) sits at a different path. `machine` scope
 * is exempt: it is the one store where a path literal is the CORRECT way to
 * express something local-only, so writes there skip the guard entirely.
 *
 * ── Store selection ─────────────────────────────────────────────────────
 * A `scope: "org"` write takes no name: it lands in the one org on this Mac.
 * A `scope: "team"` write lands in the team folder `opts.team` names, or in
 * this Mac's active team when it names none; with neither, it refuses.
 * Neither store is ever created by a write: both live in the org repo, which
 * needs a commit and push to reach anyone, so conjuring one here would
 * produce an uncommitted, unshared file masquerading as shared state.
 * A shared store is written only by a role that owns it (see org-roles.ts);
 * the refusal names who can. A write or removal in the org store by a plain admin or a
 * team owner is decided by org-store-guard.ts instead, which compares the
 * store before and after. User and machine writes are never guarded.
 *
 * A successful write or removal prints nothing unless the daemon cannot sync
 * the user or org repo on its own; then one tip line says what to do
 * (`shareTip`).
 *
 * ── Malformed stores refuse rather than edit around the damage ─────────
 * An existing store's on-disk text is parsed and checked (`assertEditableJsonc`)
 * before `modify` ever runs: real parse errors, a non-object root, or a
 * duplicate key anywhere in the tree all refuse with one message naming the
 * file. The duplicate-key case is the sharp one — it is not a parse error at
 * all (JSON's grammar permits it), but `modify` edits the FIRST occurrence by
 * offset while every reader takes the LAST, so a naive edit-in-place would
 * report success while the effective value never changes, and the file would
 * still degrade to empty on the next `readStore`. Refusing is the only
 * option that doesn't either lie about success or write a still-broken file.
 *
 * ── Writes are write-temp-then-rename ───────────────────────────────────
 * Mirrors `lib/json-store.ts`'s `writeJson`: the edited text is written to a
 * `<path>.<pid>.<random>.tmp` file in the SAME directory, then renamed onto
 * the real path — stores never tear, matching the rest of rt's persistence.
 * All three stores are tracked repos now, but nothing auto-commits a write
 * (H2, the snapshot daemon, is unbuilt) — a torn write would sit as a
 * corrupt uncommitted file until a human noticed. The tmp file carries the
 * edited TEXT exactly as `applyEdits` produced it, never round-tripped
 * through `JSON.stringify` — that's what keeps comments alive.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { applyEdits, modify, parse, parseTree, type JSONPath, type Node, type ParseError } from "jsonc-parser";
import { randomBytes } from "crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { isDeepStrictEqual } from "util";
import { assertNotRealStoreInTest } from "../test-isolation.ts";
import { baselinesOf, baselinesToRecord, currentStoreName, MIGRATED_PROP, olderStoreNames, readSection } from "./migrate.ts";
import { activeTeam, readOrgRoles } from "./active-team.ts";
import { codeReplaceable, codeReplacing } from "./code.ts";
import { machineSettingsPath, orgDir, orgSettingsPath, orgsDir, teamSettingsPath, userSettingsPath } from "./paths.ts";
import { getDef, isMigrated, isRetiredKey, type SettingDef, type SettingScope } from "./registry-machinery.ts";
import { orgOwnersAsk, roleOf, writeRefusalFor, type OrgRole } from "./org-roles.ts";
import { orgStoreChangeRefusal } from "./org-store-guard.ts";
import { orgMarkerLayout } from "./trust-serve.ts";
import { expandVariables, getSetting } from "./resolve.ts";
import { currentOrg, forgetStoreReads, parseStoreText, readStore, TEAM_NAME_RE } from "./stores.ts";
import { readForgeUsername } from "./team-local-read.ts";
import { directoryIssues } from "./team-directory.ts";
import { validateWrite } from "./validate-write.ts";

export interface SetSettingOpts {
  /** Normalized repo identity — required to target a repoScoped key's `repos.<identity>` section. */
  repoIdentity?: string;
  /** The team folder a `scope: "team"` write lands in; the active team when omitted. Ignored for every other scope. */
  team?: string;
}

const FORMAT = { tabSize: 2, insertSpaces: true, eol: "\n" };

function refuse(message: string): never {
  throw new Error(`rt: ${message}`);
}

interface StoreEdit {
  path: JSONPath;
  value: unknown;
}

/** An org- or team-scope write made while shared writes are refused. Its message is the refusal sentence. */
export class SharedStoreWriteRefused extends Error {}

let sharedWriteRefusal: string | null = null;

/** While set, org- and team-scope writes throw SharedStoreWriteRefused with this sentence. Returns the previous value so a caller can restore it. */
export function refuseSharedWrites(sentence: string | null): string | null {
  const was = sharedWriteRefusal;
  sharedWriteRefusal = sentence;
  return was;
}

export function assertSharedWriteAllowed(scope: SettingScope): void {
  if (sharedWriteRefusal !== null && (scope === "org" || scope === "team")) throw new SharedStoreWriteRefused(sharedWriteRefusal);
}

function sectionOf(root: Record<string, unknown>, repoIdentity: string | undefined): Record<string, unknown> | undefined {
  if (repoIdentity === undefined) return root;
  const repos = root.repos;
  if (repos === null || typeof repos !== "object" || Array.isArray(repos)) return undefined;
  const section = (repos as Record<string, unknown>)[repoIdentity];
  return section !== null && typeof section === "object" && !Array.isArray(section) ? (section as Record<string, unknown>) : undefined;
}

function sectionPathOf(repoIdentity: string | undefined): JSONPath {
  return repoIdentity !== undefined ? ["repos", repoIdentity] : [];
}

/**
 * Writes `value` for `key` into the given scope's store, preserving every
 * existing comment and creating the file/section it needs. See the module
 * doc for the full refusal list and the store-selection rule.
 */
export function setSetting(key: string, value: unknown, scope: SettingScope, opts: SetSettingOpts = {}): void {
  assertSharedWriteAllowed(scope);
  const def = getDef(key);
  if (!def) {
    refuse(`unknown setting "${key}" — not in the settings registry (see \`rt settings list\`)`);
  }

  if (def.type === "code") refuse(codeKeyMessage(key));

  if (!isMigrated(def)) {
    refuse(migratedFalseMessage(key, def));
  }

  if (!def.scopes.includes(scope)) {
    refuse(`"${key}" cannot be set in the ${scope} store (allowed: ${def.scopes.join(", ")})`);
  }

  if (opts.repoIdentity !== undefined && def.repoScoped !== true) {
    refuse(`"${key}" is not repo-scoped — omit the repo identity`);
  }

  const verdict = validateWrite(def, value, { scope, repoIdentity: opts.repoIdentity, team: opts.team });
  if (!verdict.ok) {
    const hint = verdict.kind === "pathGuard" ? "; use ${org} or ${repoRoot} instead" : "";
    refuse(`refusing to set "${key}": ${verdict.reason}${hint}`);
  }

  const { path: storePath, check } = resolveStoreTarget(scope, opts);
  const sectionPath = sectionPathOf(opts.repoIdentity);
  const name = currentStoreName(def);

  writeIntoStore(
    storePath,
    (root) => {
      const section = sectionOf(root, opts.repoIdentity);
      const baselines = baselinesToRecord(def, section);
      if (Object.keys(baselines).length === 0) return [{ path: [...sectionPath, name], value }];
      const rawMigrated = section?.[MIGRATED_PROP];
      // A garbage $migrated (null, an array, a string) cannot take a property edit
      // underneath it (jsonc-parser's modify throws adding an index to it), so it is
      // replaced wholesale with a fresh object holding only the new baselines.
      const migratedIsObject = rawMigrated === undefined || (rawMigrated !== null && typeof rawMigrated === "object" && !Array.isArray(rawMigrated));
      return [
        { path: [...sectionPath, name], value },
        ...(migratedIsObject
          ? Object.entries(baselines).map(([older, hash]) => ({ path: [...sectionPath, MIGRATED_PROP, older], value: hash }))
          : [{ path: [...sectionPath, MIGRATED_PROP], value: baselines }]),
      ];
    },
    /* createIfMissing */ scope === "user" || scope === "machine",
    check,
  );

  if (key === "mattstack.directory") {
    for (const u of directoryIssues(value as never).unknownKinds)
      notify({ text: `#${u.channel.replace(/^#/, "")} on ${u.team} has kind "${u.kind}", which no app reads yet.` });
  }

  if (key === "rt.mcp.uploadRoots" && Array.isArray(value)) {
    const home = process.env.HOME;
    const entries = value.filter((e): e is string => typeof e === "string");
    for (const entry of home ? broadUploadRoots(entries, home) : [])
      notify({ text: `${entry} is a very broad folder: mr_upload and evidence_attach may send any image or video under it off this Mac. Name a narrower folder.` });
  }

  if (scope === "team" || scope === "user") {
    const team = scope === "team" ? (opts.team ?? activeTeam().team) : activeTeam().team;
    const replacing = codeReplacing(key, team);
    const still = codeReplaceable(key).filter((k) => !replacing.includes(k));
    if (replacing.length > 0 && still.length === 0)
      notify({ text: `The ${team} team's code for ${replacing.join(" and ")} replaces ${key}, so this value changes nothing on the board. Change the team code instead.` });
    else if (replacing.length > 0)
      notify({ text: `The ${team} team's code for ${replacing.join(" and ")} replaces that part of ${key}; ${still.join(" and ")} still uses this value.` });
  }

  shareTip("saved", key, scope, storePath);
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function expandedEntry(entry: string, home: string): string {
  try {
    const org = currentOrg();
    const ctx = { home, orgDir: org === null ? null : orgDir(org) };
    return expandVariables(entry, ctx) as string;
  } catch {
    return entry;
  }
}

function broadUploadRoots(entries: string[], home: string): string[] {
  const realHome = realOrResolved(home);
  return entries.filter((entry) => {
    const path = expandedEntry(entry, home);
    if (!isAbsolute(path)) return false;
    const real = realOrResolved(path);
    return real === "/" || real === realHome || realHome.startsWith(real + sep);
  });
}

export interface SettingsNotice {
  /** One plain sentence: what was saved or removed, where, and why it stays on this Mac. */
  text: string;
  /** The command that shares it, when one exists. */
  next?: string;
}

/**
 * `line` is the sentence and the command joined for a plain log; `notice`
 * carries them apart for a renderer. The write path always passes both; the
 * second is optional so a one-argument sink, and a caller that only has a
 * line, both type-check.
 */
export type SettingsNoticeSink = (line: string, notice?: SettingsNotice) => void;

export function noticeLine(notice: SettingsNotice): string {
  return notice.next ? `${notice.text} Run: ${notice.next}` : notice.text;
}

const stderrSink: SettingsNoticeSink = (line) => console.error(line);
let noticeSink: SettingsNoticeSink = stderrSink;

/**
 * Where a write's share tip goes, returning the sink it replaces so a caller
 * can restore it; null restores the default. The default is stderr because a
 * library caller may own stdout as a JSON channel. A tip is informational, so
 * a caller that has a neutral channel (a TTY's stdout, a setup step's log)
 * routes it there instead of letting it read as an error.
 */
export function setSettingsNoticeSink(sink: SettingsNoticeSink | null): SettingsNoticeSink {
  const previous = noticeSink;
  noticeSink = sink ?? stderrSink;
  return previous;
}

function notify(notice: SettingsNotice): void {
  noticeSink(noticeLine(notice), notice);
}

/**
 * The daemon's snapshot engines commit and push the user and org repos on
 * their own, so a write normally needs no follow-up and prints nothing. A tip
 * prints only when that sync cannot happen: the repo has no origin, or
 * rt.homeSnapshot / rt.teamSnapshot is disabled (a read failure counts as
 * enabled, as the daemon treats it). A role that does not own the store never
 * gets here: resolveStoreTarget refuses the write. It assumes the daemon is
 * running; nothing here checks.
 */
function shareTip(verb: "saved" | "removed", key: string, scope: SettingScope, storePath: string): void {
  if (scope === "machine") return;
  const did = verb === "saved" ? `Saved ${key}` : `Removed ${key}`;
  const prep = verb === "saved" ? "in" : "from";
  const it = verb === "saved" ? "it" : "the change";
  if (scope === "user") {
    const repo = dirname(storePath);
    if (!hasOrigin(repo)) {
      notify({ text: `${did} on this Mac only. Your home repo has no remote yet, so ${it} will not reach your other Macs.`, next: "rt home remote set" });
    } else if (!snapshotEnabled("rt.homeSnapshot")) {
      notify({ text: `${did} ${prep} your user settings, but automatic home sync is off. Commit and push your home repo to share ${it} with your other Macs.` });
    }
    return;
  }
  const org = currentOrg();
  if (org === null) return;
  const repo = orgDir(org);
  const whose = scope === "org" ? `the ${org} org's settings` : `the ${basename(dirname(storePath))} team's settings`;
  if (!hasOrigin(repo)) {
    notify({ text: `${did} ${prep} ${whose} on this Mac only. The org repo has no remote yet.`, next: "rt team publish --remote <url>" });
  } else if (!snapshotEnabled("rt.teamSnapshot")) {
    notify({ text: `${did} ${prep} ${whose}, but automatic team sync is off.`, next: "rt team publish" });
  }
}

/**
 * Mirrors parseOriginUrl in lib/setup/team-settings.ts, which the team
 * snapshot uses to decide whether a clone has a remote at all. A `.git` file
 * (a linked worktree or submodule) is followed one hop; anything it cannot
 * resolve answers true, so an unreadable layout never prints a wrong tip.
 */
function hasOrigin(repo: string): boolean {
  const dotGit = join(repo, ".git");
  let gitDir = dotGit;
  try {
    if (statSync(dotGit).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
      if (!pointer) return true;
      gitDir = resolve(repo, pointer);
      const common = join(gitDir, "commondir");
      if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, "utf8").trim());
      if (!existsSync(join(gitDir, "config"))) return true;
    }
  } catch {
    return false;
  }
  try {
    return /\[remote "origin"\][^[]*?(?:^|\n)\s*url\s*=\s*(\S+)/m.test(readFileSync(join(gitDir, "config"), "utf8"));
  } catch {
    return false;
  }
}

function snapshotEnabled(key: "rt.homeSnapshot" | "rt.teamSnapshot"): boolean {
  try {
    return getSetting<{ enabled?: boolean } | undefined>(key).value?.enabled !== false;
  } catch {
    return true;
  }
}

/**
 * Removes `key` from the given scope's store, comment-preserving. The refusal
 * ladder is `setSetting`'s minus the value check (there is no value): unknown
 * key, unmigrated, scope not in `def.scopes`, repoIdentity on a non-repoScoped
 * key, and the store-selection rule. Divergences from set, both because
 * removal has nothing to act on: a store FILE that does not exist is a clean
 * no-op rather than a refusal (no org, no active team, or a team with no
 * settings file included: nothing to remove is success, not an error),
 * and a key not present in the store is a no-op. Returns whether anything was
 * actually removed; the share tip prints only on a real removal.
 * A retired key is not in the registry but may linger in a store, so it can
 * still be removed from any scope.
 */
export function unsetSetting(key: string, scope: SettingScope, opts: SetSettingOpts = {}): boolean {
  assertSharedWriteAllowed(scope);
  const def = getDef(key);
  if (!def && isRetiredKey(key)) {
    if (opts.repoIdentity !== undefined) refuse(`"${key}" is not repo-scoped; omit the repo identity`);
    return removeKeyFromScope(key, scope, opts, () => [[key]]);
  }
  if (!def) {
    refuse(`unknown setting "${key}" — not in the settings registry (see \`rt settings list\`)`);
  }

  if (def.type === "code") refuse(codeKeyMessage(key));

  if (!isMigrated(def)) {
    refuse(migratedFalseMessage(key, def));
  }

  if (!def.scopes.includes(scope)) {
    refuse(`"${key}" cannot be unset in the ${scope} store (allowed: ${def.scopes.join(", ")})`);
  }

  if (opts.repoIdentity !== undefined && def.repoScoped !== true) {
    refuse(`"${key}" is not repo-scoped — omit the repo identity`);
  }

  const sectionPath = sectionPathOf(opts.repoIdentity);
  return removeKeyFromScope(key, scope, opts, (root) => {
    const section = sectionOf(root, opts.repoIdentity);
    if (!section) return [];
    const diverged = readSection(def, section, { layer: true }).older.filter((o) => o.label === "diverged");
    if (diverged.length > 0) {
      refuse(
        `"${key}" has an older store name edited after its current one (${diverged.map((o) => o.storeName).join(", ")}) in the ${scope} store; compare both values with \`rt settings migrate\`, then remove the older one with \`rt settings migrate --prune --force ${key}\` (add --team for an org or team store name); prune lists every name it will delete before asking to confirm`,
      );
    }
    const names = [currentStoreName(def), ...olderStoreNames(def).map((o) => o.name)].filter((n) => section[n] !== undefined);
    const baselines = baselinesOf(section);
    return [
      ...names.map((n) => [...sectionPath, n]),
      ...names.filter((n) => baselines[n] !== undefined).map((n) => [...sectionPath, MIGRATED_PROP, n]),
    ];
  });
}

function removeKeyFromScope(key: string, scope: SettingScope, opts: SetSettingOpts, planPaths: (root: Record<string, unknown>) => JSONPath[]): boolean {
  const target = resolveRemovalTarget(scope, opts);
  if (target === null || !existsSync(target.path)) return false;
  const storePath = target.path;

  const removed = removeFromStore(storePath, planPaths, target.check);

  if (removed) shareTip("removed", key, scope, storePath);
  return removed;
}

function codeKeyMessage(key: string): string {
  return `"${key}" is team code, not a stored value: edit it on the console's settings page`;
}

function migratedFalseMessage(key: string, def: SettingDef): string {
  const legacyPart = def.legacyFile ? ` — it is still read from ${def.legacyFile}` : "";
  return `"${key}" is not writable through the settings resolver yet${legacyPart}`;
}

/** A shared store is written only by a role that owns its file: an org admin, or the team's owner for a team folder. */
function ownershipRefusal(org: string, storePath: string): { role: OrgRole; refusal: { message: string; why: string } | null } {
  const relPath = relative(orgDir(org), storePath).split(sep).join("/");
  const roles = readOrgRoles(org);
  const role = roleOf(readForgeUsername(org), roles);
  return { role, refusal: writeRefusalFor(role, roles, relPath) };
}

/** A shared write this Mac's role does not own. Its message is the same `rt: ` sentence every other refusal throws. */
export class SettingsOwnershipRefusal extends Error {
  constructor(
    readonly role: OrgRole,
    readonly refusal: { message: string; why: string },
  ) {
    super(`rt: ${refusal.message.replace(/^rt /, "")}. ${refusal.why}`);
  }
}

export function refuseUnlessOwned(org: string, storePath: string): void {
  const { role, refusal } = ownershipRefusal(org, storePath);
  if (refusal) throw new SettingsOwnershipRefusal(role, refusal);
}

/** Refuses the rendered text of a write before it is saved. */
type StoreCheck = (nextText: string) => void;

/**
 * The org store is one file, so for a plain admin (who may not change the
 * owners list) and a team owner (who may change their own team's
 * membership) path ownership cannot decide: the guard compares the store
 * before and after the write. Every other role keeps the path refusal.
 */
function orgStoreCheck(org: string, storePath: string): StoreCheck | undefined {
  const { role, refusal } = ownershipRefusal(org, storePath);
  // Plain admin test on purpose: isOrgAdmin would include org owners, who write the whole store.
  if (role.kind !== "admin" && role.kind !== "owner") {
    if (refusal) throw new SettingsOwnershipRefusal(role, refusal);
    return undefined;
  }
  const why = refusal?.why ?? orgOwnersAsk(readOrgRoles(org));
  return (nextText) => {
    const message = orgStoreChangeRefusal(role, readStore(storePath), parseStoreText(storePath, nextText), orgMarkerLayout(org));
    if (message !== null) throw new SettingsOwnershipRefusal(role, { message: message.replace(/\.$/, ""), why });
  };
}

function requireOrg(): string {
  const org = currentOrg();
  if (org === null) refuse("this Mac has no org yet, so there are no shared settings to write");
  return org;
}

function sharedStoreTarget(scope: "org" | "team", opts: SetSettingOpts): { org: string; path: string; label: string } {
  const org = requireOrg();
  if (scope === "org") return { org, path: orgSettingsPath(org), label: `the ${org} org` };
  const team = opts.team ?? activeTeam().team;
  if (team === null) refuse("no active team on this Mac; name the team to write to");
  if (!TEAM_NAME_RE.test(team)) refuse(`"${team}" is not a team name (lowercase letters, digits and dashes, starting with a letter)`);
  return { org, path: teamSettingsPath(org, team), label: `the ${team} team` };
}

/** Resolves which store file a write targets, and the check its new text must pass. A shared store is never created here: it lives in a repo that has to be committed and pushed to reach anyone. */
function resolveStoreTarget(scope: SettingScope, opts: SetSettingOpts): { path: string; check?: StoreCheck } {
  if (scope === "user") return { path: userSettingsPath() };
  if (scope === "machine") return { path: machineSettingsPath() };
  const { org, path, label } = sharedStoreTarget(scope, opts);
  if (!existsSync(path)) refuse(`${label} has no settings file on this Mac (${path}); pull the org before writing to it`);
  if (scope === "org") return { path, check: orgStoreCheck(org, path) };
  refuseUnlessOwned(org, path);
  return { path };
}

/** `resolveStoreTarget` for removal and pruning: no store to target answers null (nothing to remove) instead of refusing. */
function resolveRemovalTarget(scope: SettingScope, opts: SetSettingOpts): { path: string; check?: StoreCheck } | null {
  if (scope === "user") return { path: userSettingsPath() };
  if (scope === "machine") return { path: machineSettingsPath() };
  if (currentOrg() === null) return null;
  if (scope === "team" && opts.team === undefined && activeTeam().team === null) return null;
  const { org, path } = sharedStoreTarget(scope, opts);
  if (!existsSync(path)) return null;
  if (scope === "org") return { path, check: orgStoreCheck(org, path) };
  refuseUnlessOwned(org, path);
  return { path };
}

/** `// header comment\n{}\n` — see module doc for why the object must be seeded before the first `modify`. */
function seedHeader(): string {
  return `// rt settings — created by \`rt settings set\`. JSONC: comments and trailing commas are fine.\n{}\n`;
}

/**
 * Refuses to edit a store whose on-disk text is not a single well-formed
 * JSONC object. Two failure classes:
 *  - genuine parse errors (unbalanced braces, trailing garbage, etc.) —
 *    caught by jsonc-parser's own error collection, the same check
 *    `stores.ts#readStore` runs on the read side;
 *  - a document that PARSES but is unsafe to `modify`: a non-object root, or
 *    a duplicate key anywhere in the tree. `modify` edits the FIRST
 *    occurrence of a duplicate key by offset, while every reader (`parse`,
 *    `JSON.parse`) takes the LAST — so a naive edit-in-place would report
 *    success while the effective value never changes (verified with a
 *    throwaway script: `modify` touched offset 14 in `{"rt.hooks":1,"rt.hooks":2}`,
 *    but re-parsing the "fixed" text still returned `2`). Both classes refuse
 *    rather than silently editing around the damage — the alternative is a
 *    write that reports success but does nothing, or one that writes a still-
 *    broken file that the NEXT read honest-degrades to an empty store.
 */
function assertEditableJsonc(file: string, content: string): void {
  const errors: ParseError[] = [];
  const tree = parseTree(content, errors, { allowTrailingComma: true });

  const malformed =
    errors.length > 0 || tree === undefined || tree.type !== "object" || findDuplicateKey(tree) !== undefined;

  if (malformed) {
    refuse(`fix the JSONC syntax error in ${file} first — refusing to edit a malformed store`);
  }
}

/** Depth-first search for the first duplicate property name in any object in the tree. */
function findDuplicateKey(node: Node): string | undefined {
  if (node.type === "object" && node.children) {
    const seen = new Set<string>();
    for (const property of node.children) {
      const keyNode = property.children?.[0];
      if (keyNode !== undefined && typeof keyNode.value === "string") {
        if (seen.has(keyNode.value)) return keyNode.value;
        seen.add(keyNode.value);
      }
      const valueNode = property.children?.[1];
      if (valueNode !== undefined) {
        const nested = findDuplicateKey(valueNode);
        if (nested !== undefined) return nested;
      }
    }
    return undefined;
  }
  if (node.type === "array" && node.children) {
    for (const child of node.children) {
      const nested = findDuplicateKey(child);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function writeIntoStore(storePath: string, planEdits: (root: Record<string, unknown>) => StoreEdit[], createIfMissing: boolean, check?: StoreCheck): void {
  assertNotRealStoreInTest(storePath);
  let content: string;
  if (existsSync(storePath)) {
    content = readFileSync(storePath, "utf8");
    if (content.trim() === "") {
      content = seedHeader();
    } else {
      assertEditableJsonc(storePath, content);
    }
  } else {
    if (!createIfMissing) {
      // Unreachable via setSetting today: resolveStoreTarget already refuses
      // every shared path that lacks a file before we get here. Kept as a
      // defensive guard against a future caller of writeIntoStore directly.
      refuse(`store file ${storePath} does not exist`);
    }
    mkdirSync(dirname(storePath), { recursive: true });
    content = seedHeader();
  }

  const root = (parse(content, [], { allowTrailingComma: true }) ?? {}) as Record<string, unknown>;
  let next = content;
  for (const edit of planEdits(root)) {
    next = applyEdits(next, modify(next, edit.path, edit.value, { formattingOptions: FORMAT }));
  }
  const finalText = next.endsWith("\n") ? next : `${next}\n`;
  check?.(finalText);

  // Write-temp-then-rename in the same directory, mirroring
  // lib/json-store.ts's writeJson — stores never tear. All three stores are
  // tracked repos now, but nothing auto-commits a write (H2 is unbuilt), so
  // a torn write would sit as a corrupt uncommitted file until a human
  // noticed. The edited TEXT is written as-is, never round-tripped through
  // JSON.stringify, so comments and formatting survive.
  writeTempThenRename(storePath, finalText);
}

/**
 * Removes every path `planPaths` plans against the store's root from an
 * existing store file. A path that isn't present yields zero edits from
 * `modify`, and the resulting text is compared byte-for-byte against the
 * original: no textual change means no write and no mtime churn. Malformed
 * stores refuse exactly as on the set side...
 * `modify`-by-offset against a duplicate-key document is as wrong for
 * removal as it is for writes.
 */
function removeFromStore(storePath: string, planPaths: (root: Record<string, unknown>) => JSONPath[], check?: StoreCheck): boolean {
  assertNotRealStoreInTest(storePath);
  const content = readFileSync(storePath, "utf8");
  if (content.trim() === "") return false;
  assertEditableJsonc(storePath, content);

  const root = (parse(content, [], { allowTrailingComma: true }) ?? {}) as Record<string, unknown>;
  const paths = planPaths(root);
  let next = content;
  for (const path of paths) next = applyEdits(next, modify(next, path, undefined, { formattingOptions: FORMAT }));
  next = dropEmptyMigrated(next, paths);
  if (next === content) return false;

  const finalText = next.endsWith("\n") ? next : `${next}\n`;
  check?.(finalText);
  writeTempThenRename(storePath, finalText);
  return true;
}

/** A `$migrated` map emptied by this removal goes too; one left non-empty stays. */
function dropEmptyMigrated(content: string, removed: JSONPath[]): string {
  let next = content;
  const owners = new Set(removed.filter((p) => p.at(-2) === MIGRATED_PROP).map((p) => JSON.stringify(p.slice(0, -1))));
  for (const owner of owners) {
    const path = JSON.parse(owner) as string[];
    const root = parse(next, [], { allowTrailingComma: true }) as unknown;
    const node = path.reduce<unknown>((at, seg) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[seg] : undefined), root);
    if (node !== null && typeof node === "object" && Object.keys(node).length === 0) {
      next = applyEdits(next, modify(next, path, undefined, { formattingOptions: FORMAT }));
    }
  }
  return next;
}

function writeTempThenRename(storePath: string, finalText: string): void {
  const tmp = `${storePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, finalText);
    renameSync(tmp, storePath);
    forgetStoreReads(storePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // tmp file never got created, or was already cleaned up — nothing to do
    }
    throw err;
  }
}

export interface PruneOpts extends SetSettingOpts {
  /** Delete the name even when it diverged from the current one. */
  force?: boolean;
}

/**
 * Deletes one older store name of `key`, and its `$migrated` baseline, from
 * a section whose current name is present. Its own path rather than
 * unsetSetting: the name is not a registry key, and a diverged name needs
 * `force`. `authored` is the value it removed.
 */
export function pruneStoreName(key: string, storeName: string, scope: SettingScope, opts: PruneOpts = {}): { removed: boolean; authored?: unknown } {
  assertSharedWriteAllowed(scope);
  const def = getDef(key);
  if (!def) refuse(`unknown setting "${key}"; not in the settings registry (see \`rt settings list\`)`);
  if (!def.scopes.includes(scope)) refuse(`"${key}" is not stored in the ${scope} store (allowed: ${def.scopes.join(", ")})`);
  if (opts.repoIdentity !== undefined && def.repoScoped !== true) refuse(`"${key}" is not repo-scoped; omit the repo identity`);
  if (!opts.repoIdentity && def.repoOnly === true) refuse(`"${key}" is repo-only: name the repo (--repo)`);
  if (!olderStoreNames(def).some((o) => o.name === storeName)) refuse(`"${storeName}" is not an older store name of "${key}"`);

  const target = resolveRemovalTarget(scope, opts);
  if (target === null || !existsSync(target.path)) return { removed: false };
  const storePath = target.path;
  const sectionPath = sectionPathOf(opts.repoIdentity);
  let authored: unknown;
  const removed = removeFromStore(storePath, (root) => {
    const section = sectionOf(root, opts.repoIdentity);
    if (section?.[storeName] === undefined) return [];
    const current = currentStoreName(def);
    if (section[current] === undefined) {
      refuse(`"${key}" has no "${current}" in the ${scope} store yet; run \`rt settings migrate --write\` before pruning "${storeName}"`);
    }
    const older = readSection(def, section, { layer: true }).older.find((o) => o.storeName === storeName)!;
    if (older.label === "diverged" && opts.force !== true) {
      refuse(`"${storeName}" diverged from "${current}" in the ${scope} store; deleting it needs force`);
    }
    authored = older.authored;
    return [[...sectionPath, storeName], ...(baselinesOf(section)[storeName] !== undefined ? [[...sectionPath, MIGRATED_PROP, storeName]] : [])];
  }, target.check);
  if (!removed) return { removed };
  shareTip("removed", storeName, scope, storePath);
  return { removed, authored };
}

/**
 * True when a store file exists with content the writer would refuse to edit.
 * `readStore` reads such a file as empty, so a caller that treats "no section
 * found" as an all-clear must ask this first.
 */
export function storeUnparseable(storePath: string): boolean {
  if (!existsSync(storePath)) return false;
  const content = readFileSync(storePath, "utf8");
  if (content.trim() === "") return false;
  try {
    assertEditableJsonc(storePath, content);
    return false;
  } catch {
    return true;
  }
}

/**
 * True when this Mac's user store cannot be trusted for a read-modify-write of `key`: the file exists but
 * cannot be read or parsed, or the value it holds for `key` fails the key's own schema. The resolver reads
 * both as "not set", so a caller that acts on an empty read must ask this first.
 */
export function userStoreUnreadableFor(key: string): boolean {
  const file = userSettingsPath();
  if (!existsSync(file)) return false;
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return true;
  }
  if (content.trim() === "") return false;
  try {
    assertEditableJsonc(file, content);
  } catch {
    return true;
  }
  const stored = (parse(content, [], { allowTrailingComma: true }) as Record<string, unknown>)[key];
  const def = getDef(key);
  if (stored === undefined || !def) return false;
  return !validateWrite(def, stored, { scope: "user" }).ok;
}

export type SectionRename = "moved" | "already" | "none" | "refused" | "skipped";

function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The org clone a store file sits in, by real path, so a symlinked clone and every spelling through it are found.
 * Only the directory is resolved: the write replaces the entry in it, so a store file that is itself a link
 * still lands in the clone wherever the link points.
 */
function orgHolding(storePath: string): { org: string; rest: string[] } | null {
  let names: string[];
  try {
    names = readdirSync(orgsDir());
  } catch {
    return null;
  }
  const real = join(realPathOf(dirname(storePath)), basename(storePath));
  for (const org of names.sort()) {
    const rel = relative(realPathOf(orgDir(org)), real);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    return { org, rest: rel.split(sep) };
  }
  return null;
}

/**
 * Moves one `repos.<oldId>` section onto `repos.<newId>` in a single store
 * file, keeping every other key and comment. The rename is two edits on the
 * same jsonc document (set the new section, remove the old), then a re-read
 * proves both landed. A write that throws comes back as `refused`, so one
 * store's failure never stops a caller walking the others.
 */
export function renameRepoSection(
  storePath: string,
  oldId: string,
  newId: string,
  opts: { dryRun?: boolean } = {},
): { status: SectionRename; keys: number; detail?: string } {
  if (sharedWriteRefusal !== null && orgHolding(storePath) !== null) throw new SharedStoreWriteRefused(sharedWriteRefusal);
  if (!existsSync(storePath)) return { status: "none", keys: 0 };
  if (storeUnparseable(storePath)) return { status: "refused", keys: 0, detail: `unparseable store ${storePath}` };
  const before = readStore(storePath);
  const oldSection = before.repos[oldId];
  const newSection = before.repos[newId];
  if (oldSection === undefined && newSection !== undefined) return { status: "already", keys: 0 };
  if (oldSection === undefined) return { status: "none", keys: 0 };
  const keys = Object.keys(oldSection).length;
  // Equal sections on both ids are what a rename interrupted between its two
  // writes leaves behind; only the removal is left to do.
  const interrupted = newSection !== undefined && isDeepStrictEqual(oldSection, newSection);
  if (newSection !== undefined && !interrupted) return { status: "refused", keys, detail: "both populated" };
  try {
    const held = orgHolding(storePath);
    if (held !== null) {
      const { org } = held;
      const inOrg = join(orgDir(org), ...held.rest);
      const { role, refusal } = ownershipRefusal(org, inOrg);
      // A member or owner is never meant to change another layer's shared
      // file, so that is not a failure of the rename; an unknown role is.
      if (refusal && (role.kind === "member" || role.kind === "owner")) {
        return { status: "skipped", keys, detail: `Not yours to change. ${refusal.message}. ${refusal.why}` };
      }
      refuseUnlessOwned(org, inOrg);
    }
    if (opts.dryRun) return { status: "moved", keys };
    if (!interrupted) writeIntoStore(storePath, () => [{ path: ["repos", newId], value: oldSection }], false);
    removeFromStore(storePath, () => [["repos", oldId]]);
  } catch (err) {
    return { status: "refused", keys, detail: String(err) };
  }
  const after = readStore(storePath);
  if (!isDeepStrictEqual(after.repos[newId], oldSection) || after.repos[oldId] !== undefined) {
    return { status: "refused", keys, detail: `${storePath} did not persist the rename` };
  }
  return { status: "moved", keys };
}
