import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "fs";
import { orgIsSigned } from "../../packages/rt-client/src/settings/trust-serve.ts";
import { basename, dirname, join, posix, relative, sep } from "path";
import { CLAUDE_BIN_FALLBACKS } from "../claude-bin.ts";
import { fullyInScope, needsStaging, outOfScopeSides, packRelative, packSideChanges, parsePorcelain, parsePorcelainEntries, pendingSignature, pruneEmptiedDirs, touchesPack, withHashes, type HashedFile, type PendingFile, type PorcelainEntry } from "./changes.ts";
import { gateVerdict, MOVED_SENTENCE, showMarkerAt, shownDataBranch, updateSentence, type GateVerdict } from "../team/org-layout.ts";
import { ORG_MARKER_REL, markerState, parseMarker } from "../team/org-marker.ts";
import { readOrgRoster, sameUser } from "../../packages/rt-client/src/settings/active-team.ts";
import { readForgeUsername } from "../../packages/rt-client/src/settings/team-local-read.ts";
import { parseFragment, type Fragment } from "./manifest-merge.ts";
import { FLOOR_REL, heldCopy, readFloor, refusalCopy, runnableEngine, type Floor } from "../engine-floor.ts";
import { admit, updateArgs } from "../setup/plugin-calls.ts";
import { mattstackFloor } from "../setup/mattstack-floor.ts";
import { createRealProbes } from "../setup/probes.ts";
import { scopeOfManifestPath } from "../team/signing/manifest.ts";
import { gitAt, isAncestor } from "../team/signing/git.ts";
import { forgetUndoneSign } from "../team/signing/trust-store.ts";
import { scopeOf } from "../team/signing/scopes.ts";
import type { ScopeId } from "../team/signing/types.ts";
import { commitInOrg, heldSentence, pullOrg, scopeHeldSentence, type OrgSigning } from "../team/signing/org-writes.ts";
import { generatedMarketplaceRef } from "../setup/generated-marketplace.ts";
import { disableModelInvocationConfigDirs, disableModelInvocationHome, readDisableModelInvocationChoices, reconcileDisableModelInvocation } from "./disable-model-invocation.ts";
import type { PackInfo } from "./packs.ts";
import { installedVersionFor, type PluginListEntry } from "./sources.ts";

export type RunResult = { code: number; stdout: string; stderr: string };

export type SyncDeps = {
  mayCompile(packName: string): boolean;
  run: (cmd: string, args: string[], opts?: { cwd?: string }) => Promise<RunResult>;
  /** A git command that reaches the pack's origin. An https org clone has no credential helper of its own, so the real one retries with rt's forge token; without it, `run` is used. */
  runOrigin?: (args: string[], opts: { cwd: string; push?: boolean }) => Promise<RunResult>;
  claudeBin: string | null;
  /**
   * `handErrors`: hand-written skills a recompile cannot fix, each `file:line:col: reason`.
   * `pointerErrors`: compiled pointers that lead nowhere in what a recompile would write, so the fix is in the pack's sources.
   * `pointerConflicts`: two units claiming one key, which leaves check no map to trust.
   * `brokenSkills`: with a conflict, each target whose compile failed in that check, which is what lends its stale map.
   */
  checkPack: (packName: string) => Promise<{
    drift: boolean;
    lintHits: number;
    strict: boolean;
    handErrors?: string[];
    pointerErrors?: string[];
    pointerConflicts?: string[];
    brokenSkills?: string[];
  }>;
  /** `written` and `removed` are the pack-relative files the compile touched: the version commit holds exactly these and the manifest. */
  compilePack: (packName: string) => Promise<{ ok: boolean; errors: string[]; written: string[]; removed: string[] }>;
  /** Regenerates every registered repo's per-pack files; a base pack the pack extends may have moved since the last install. Only the named pack's failures fail the step. */
  materialize(packName: string): Promise<{ ok: boolean; detail: string; warnings?: string[] }>;
  configDir: string;
  cswapSessionsDir: string;
  inTreeRoot: string | null;
  /** Where org clones live: a pack inside one follows whatever branch that clone has checked out. */
  orgsRoot?: string | null;
  /** The ref an org clone's packs install from: the org's data branch, or main for an org with none. */
  orgInstallRef?: (cloneDir: string) => string;
  /** Whether an org clone's org is signed, read from this Mac's home (never from where the clones live). */
  orgSigned?: (cloneDir: string) => boolean;
  /** The engine version this rt runs; null when it cannot tell. */
  engine?: () => string | null;
  /** The floor the mattstack marketplace's cached copy publishes. */
  engineFloor?: () => Promise<Floor>;
  /** This Mac's forge username in an org, which the org's roster lists it by. */
  forgeUsername?: (org: string) => string | null;
  /** An org clone's pull and commit, through the signing choke points; real by default. */
  orgGit?: OrgCloneGit;
  /** Where the member's disabled-model-invocation choices and the config folders they apply to come from. */
  disableModelInvocation?: { configDirs: () => string[]; choices: () => Record<string, string[]> };
};

/**
 * Set only on a pull-pack the org layout gate held; a caller tells the hold
 * from a failed pull by this, never by the sentence. A symbol key, so the
 * --json envelope (JSON.stringify) never carries it.
 */
export const LAYOUT_HOLD: unique symbol = Symbol("layoutHold");

/** A step changed installed skills with no plugin update; a symbol, so the frozen --json report never carries it. */
export const RELOAD_NEEDED: unique symbol = Symbol("reloadNeeded");

export type SyncStep = { name: string; status: "ran" | "skipped" | "refused" | "failed"; detail: string; [LAYOUT_HOLD]?: true; [RELOAD_NEEDED]?: true };

/** `expect` is the signature `rt skills changes` printed: the sync refuses when the pack's pending changes no longer match it. */
export type SyncOptions = { commitPending?: boolean; expect?: string };

export type SyncReport = {
  ok: boolean;
  pack: string;
  steps: SyncStep[];
  versions: {
    engine: { before: string | null; after: string | null };
    pack: { source: string; installedBefore: string | null; installedAfter: string | null };
  };
  warnings: string[];
  restartNeeded: boolean;
};

function writeManifestVersion(packDir: string, version: string): void {
  const path = join(packDir, ".claude-plugin", "plugin.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...manifest, version }, null, 2) + "\n");
}

export function bumpPatchVersion(packDir: string): { before: string; after: string } {
  const path = join(packDir, ".claude-plugin", "plugin.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { version?: string };
  const before = manifest.version;
  const m = typeof before === "string" ? before.match(/^(\d+)\.(\d+)\.(\d+)$/) : null;
  if (!m) throw new Error(`The version in ${path} is not semver (${String(before)}), so rt cannot bump it`);
  const after = `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  writeManifestVersion(packDir, after);
  return { before: before as string, after };
}

function originGit(deps: SyncDeps, args: string[], opts: { cwd: string; push?: boolean }): Promise<RunResult> {
  return deps.runOrigin ? deps.runOrigin(args, opts) : deps.run("git", args, { cwd: opts.cwd });
}

type Outcome = Pick<SyncStep, "status" | "detail" | typeof LAYOUT_HOLD | typeof RELOAD_NEEDED>;

function ran(detail: string): Outcome {
  return { status: "ran", detail };
}
function skipped(detail: string): Outcome {
  return { status: "skipped", detail };
}
function refused(detail: string): Outcome {
  return { status: "refused", detail };
}
function failed(detail: string): Outcome {
  return { status: "failed", detail };
}

/** Every dep/subprocess call is fallible; a throw here becomes the step's own "failed" entry rather than an escaped rejection. */
async function tryStep(fn: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await fn();
  } catch (e) {
    return failed(e instanceof Error ? e.message : String(e));
  }
}

function stops(o: Outcome): boolean {
  return o.status === "refused" || o.status === "failed";
}

const hitCount = (n: number): string => `${n} ${n === 1 ? "hit" : "hits"}`;
/** git's own messages often end in a period already. */
const ended = (text: string): string => (text.endsWith(".") ? text : `${text}.`);
const sentenceCase = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function pluginId(info: PackInfo): string {
  return `${info.name}@${info.marketplace}`;
}

function manifestVersionOrNull(dir: string): string | null {
  try {
    return readManifestVersion(dir);
  } catch {
    return null;
  }
}

function readManifestVersion(dir: string): string {
  const path = join(dir, ".claude-plugin", "plugin.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { version?: string };
  if (typeof manifest.version !== "string") throw new Error(`${path} has no version`);
  return manifest.version;
}

/** True only when pluginsPath is a symlink whose fully resolved target matches target. */
function isAlignedSymlink(pluginsPath: string, target: string): boolean {
  try {
    readlinkSync(pluginsPath);
  } catch {
    return false;
  }
  try {
    return existsSync(target) && realpathSync(pluginsPath) === realpathSync(target);
  } catch {
    return false;
  }
}

/** Unlike existsSync, true for a dangling symlink -- that entry must reach isAlignedSymlink (and its warning) rather than be skipped as absent. */
function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function realRoot(root: string | null): string | null {
  if (root === null) return null;
  try {
    return realpathSync(root);
  } catch {
    return null;
  }
}

/**
 * The top of the git checkout holding dir, when that checkout carries an org
 * marker: its pull must pass the same layout gate the daemon's team pull does.
 */
type GitOut = { code: number; stdout: string; stderr: string };

/**
 * `held` is rt's sentence for each scope a pull moved past, or for what a commit held back. A commit that held every
 * scope fails; one that held some commits the rest and lists the held scopes, whose files stay uncommitted.
 */
export type OrgCloneGit = {
  /** Fast-forwards the clone to the fetched `tip`, through the check. */
  pull(clone: string, tip: string): Promise<GitOut & { held?: string[] }>;
  /** Commits the clone's whole index, as `git commit` does; stdout carries git's `[branch sha] subject` line. */
  commit(clone: string, message: string): Promise<GitOut & { held?: string; heldScopes?: ScopeId[] }>;
  /** Moves HEAD back off `sha` while HEAD is still exactly it, and takes back any local link that commit recorded. */
  undo?(clone: string, sha: string, reflog: string): Promise<GitOut>;
};

/** The signing scope a pack folder inside an org clone belongs to. */
function packScopeIn(clone: string, packDir: string): ScopeId {
  const rel = relative(clone, realRoot(packDir) ?? packDir).split(sep).join("/");
  const team = /^mattstack\/teams\/([^/]+)/.exec(rel)?.[1];
  return team === undefined ? "org" : `team:${team}`;
}

/** The org a clone belongs to, by its marker; its folder name only when the marker names none. */
function orgOfClone(clone: string): string {
  const marker = parseMarker(readFileOrNull(join(clone, ORG_MARKER_REL)));
  return marker.kind === "org" ? marker.org : basename(clone);
}

export function realOrgCloneGit(signing?: OrgSigning): OrgCloneGit {
  const probes = createRealProbes();
  const via = signing === undefined ? {} : { signing };
  return {
    async pull(clone, tip) {
      const git = gitAt(clone);
      const head = (await git.run(["rev-parse", "--verify", "HEAD"])).stdout.trim();
      // A merge of the gated tip, as before signing: a clone with commits of its own that origin moved past is left for rt team pull.
      if (!(await isAncestor(git, head, tip)) && !(await isAncestor(git, tip, head))) {
        return { code: 1, stdout: "", stderr: "your copy of the org has commits origin does not, and origin moved past them, so it is not possible to fast-forward. Run rt team pull to bring them together" };
      }
      const r = await pullOrg(probes, orgOfClone(clone), { dir: clone, tipRef: tip, fetch: async () => {}, ...via });
      const held = r.scopesHeld.map((s) => scopeHeldSentence(s.scope, s.kind));
      if (r.outcome === "held") return { code: 1, stdout: "", stderr: heldSentence("pull", r.why ?? "rt could not check the org's changes") };
      if (r.outcome === "refused" || r.outcome === "conflict") return { code: 1, stdout: "", stderr: r.why ?? `the pull ${r.outcome === "conflict" ? "clashed with your changes" : "was refused"}` };
      return { code: 0, stdout: r.outcome === "up-to-date" ? "" : r.outcome, stderr: "", ...(held.length > 0 ? { held } : {}) };
    },
    async undo(clone, sha, reflog) {
      const move = await probes.exec(["git", "update-ref", "-m", reflog, "HEAD", `${sha}~1`, sha], { cwd: clone });
      if (move.code === 0) await forgetUndoneSign({ git: gitAt(clone), org: orgOfClone(clone), branch: (await probes.exec(["git", "symbolic-ref", "-q", "--short", "HEAD"], { cwd: clone })).stdout.trim(), undone: sha });
      return { code: move.code, stdout: move.stdout, stderr: move.stderr };
    },
    async commit(clone, message) {
      try {
        const r = await commitInOrg(probes, orgOfClone(clone), { message, dir: clone, ...via });
        const why = r.held.length > 0 ? heldSentence("commit", r.held[0]!.why) : null;
        if (r.commit === null) return { code: 1, stdout: "", stderr: why ?? "nothing to commit", ...(why === null ? {} : { held: why }) };
        const branch = (await probes.exec(["git", "symbolic-ref", "-q", "--short", "HEAD"], { cwd: clone })).stdout.trim();
        return { code: 0, stdout: `[${branch} ${r.commit.slice(0, 12)}] ${message}\n`, stderr: "", ...(why === null ? {} : { held: why, heldScopes: r.held.map((h) => h.scope) }) };
      } catch (err) {
        return { code: 1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}

function orgCloneTop(dir: string): string | null {
  let at = realRoot(dir) ?? dir;
  for (;;) {
    if (existsSync(join(at, ".git"))) {
      const marker = join(at, ORG_MARKER_REL);
      return existsSync(marker) && parseMarker(readFileSync(marker, "utf8")).kind === "org" ? at : null;
    }
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
}

/** The layout that says every pack in the org is a block pack. */
const BLOCK_PACKS_LAYOUT = 5;

const RUNBOOK = "Moving to block packs (docs.mattstack.dev/start/teams#moving-to-block-packs, or the release notes)";

/** The first command of that runbook: an admin turns team sync off before anything moves. */
export const BLOCK_PACKS_FIRST_STEP = `rt settings set rt.teamSnapshot '{"enabled": false}' --scope machine`;

/** A block-form key names a block under its engine: `<plugin>:<engine>/<block path>`. */
function blockFormKeys(fragment: Fragment): string[] {
  const keysOf = (bindings: Record<string, unknown> | undefined) => Object.keys(bindings ?? {}).filter((key) => key.indexOf("/") > key.indexOf(":") && key.includes(":"));
  const pipelines = Object.values(fragment.pipelines ?? {}).flatMap((value) => (Array.isArray(value) ? [] : keysOf(value.bindings)));
  return [...keysOf(fragment.bindings), ...pipelines];
}

/**
 * An older app cannot merge block-form bindings, so a pack holding them reaches
 * an org's data branch only once the org is on layout 5. A Just Me org, whose
 * roster lists no one but this Mac's user, has no older app to break.
 */
function orgLayoutGate(clone: string, packDir: string, forgeUsername: (org: string) => string | null): Outcome {
  const marker = markerState({ readFile: readFileOrNull }, clone);
  if (marker.kind !== "org") return skipped("the pack's checkout is not an org's");
  if (marker.layout >= BLOCK_PACKS_LAYOUT) return skipped(`the org is on layout ${marker.layout}, which reads block packs`);
  const text = readFileOrNull(join(packDir, "pack", "skills.jsonc"));
  if (text === null) return skipped("the pack has no bindings");
  let keys: string[];
  try {
    keys = blockFormKeys(parseFragment(text, join(packDir, "pack", "skills.jsonc")));
  } catch {
    return skipped("the pack's bindings do not parse; the check step says why");
  }
  if (keys.length === 0) return skipped("the pack has no block-form bindings");
  const me = forgeUsername(marker.org);
  const others = readOrgRoster(marker.org).filter((entry) => me === null || !sameUser(entry.username, me));
  if (others.length === 0) return skipped("no one else is on the org's roster");
  if (me === null) {
    return refused(
      `This pack's bindings are in block form (${keys[0]}), and the ${marker.org} org is still on layout ${marker.layout}. This Mac's forge username is not recorded, so rt cannot tell whether the org has other members, whose older apps cannot read block-form bindings. Move the org to layout 5 first: your org admin follows ${RUNBOOK}`,
    );
  }
  return refused(
    `This pack's bindings are in block form (${keys[0]}), and the ${marker.org} org is still on layout ${marker.layout}. Members on an older app cannot read block-form bindings, so the org moves to layout 5 before a converted pack syncs. Your org admin follows ${RUNBOOK}`,
  );
}

/** Pack dirs arrive realpath'd, so the root is compared in the same form. */
function isInside(dir: string, root: string | null): boolean {
  if (root === null) return false;
  return dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Whether dir sits inside the shared checkout, compared by realpath on both sides so a symlinked path still matches. */
export function insideCheckout(dir: string, root: string | null): boolean {
  return isInside(realRoot(dir) ?? dir, realRoot(root));
}

/** Claude Code installs an in-tree plugin from its git-subdir source's ref, never the checkout's working tree. */
const IN_TREE_REF = "main";

async function readInTreeVersion(deps: SyncDeps, root: string, dir: string, ref: string = IN_TREE_REF): Promise<string> {
  const rel = relative(root, dir).split(sep).join("/");
  const spec = `${ref}:${rel === "" ? "" : rel + "/"}.claude-plugin/plugin.json`;
  const res = await deps.run("git", ["show", spec], { cwd: root });
  if (res.code !== 0) throw new Error(`git show ${spec} failed in ${root}: ${res.stderr.trim()}`);
  const manifest = JSON.parse(res.stdout) as { version?: string };
  if (typeof manifest.version !== "string") throw new Error(`${spec} has no version`);
  return manifest.version;
}

/** The floor an in-tree plugin installs with is the one on its source's ref, the same ref its version comes from. */
async function readInTreeFloor(deps: SyncDeps, root: string, dir: string): Promise<Floor> {
  const rel = relative(root, dir).split(sep).join("/");
  const res = await deps.run("git", ["show", `${IN_TREE_REF}:${rel === "" ? "" : rel + "/"}${FLOOR_REL}`], { cwd: root });
  return readFloor(() => (res.code === 0 ? res.stdout : null), dir);
}

async function inTreeBranchNote(deps: SyncDeps, root: string): Promise<string> {
  const res = await deps.run("git", ["branch", "--show-current"], { cwd: root });
  if (res.code !== 0) return `; rt could not read the shared checkout's branch (${res.stderr.trim()}), and the plugin installs from ${IN_TREE_REF}`;
  const branch = res.stdout.trim();
  if (branch === IN_TREE_REF) return "";
  const where = branch === "" ? "is detached" : `is on ${branch}`;
  return `; the shared checkout at ${root} ${where}, not ${IN_TREE_REF}, and the plugin installs from ${IN_TREE_REF}`;
}

/** The org clone a pack sits in: the first folder under the orgs root, the one the generated marketplace's git-subdir url names. */
function orgCloneOf(packDir: string, orgsRoot: string | null): string | null {
  const root = realRoot(orgsRoot);
  const dir = realRoot(packDir) ?? packDir;
  if (root === null || dir === root || !isInside(dir, root)) return null;
  return join(root, relative(root, dir).split(sep)[0]!);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function deadPointers(n: number): string {
  return n === 1 ? "1 pointer that leads nowhere" : `${n} pointers that lead nowhere`;
}

function guardSummary(engineInTree: boolean, packInTree: boolean, engineCache: string | null, pendingCount: number): string {
  const base = guardBase(engineInTree, packInTree, engineCache);
  return pendingCount > 0 ? `${base}, apart from ${plural(pendingCount, "pack file")} waiting to commit` : base;
}

function guardBase(engineInTree: boolean, packInTree: boolean, engineCache: string | null): string {
  if (engineCache !== null) {
    const packPart = packInTree ? "the pack is in the shared checkout, so its git checks are skipped" : "pack checkout clean on main";
    return `${packPart}; the engine is Claude Code's installed cache at ${engineCache}, which git never touches`;
  }
  if (engineInTree && packInTree) return "the engine and the pack are in the shared checkout, so git checks are skipped";
  if (engineInTree) return "pack checkout clean on main; the engine is in the shared checkout, so its git checks are skipped";
  if (packInTree) return "engine checkout clean on main; the pack is in the shared checkout, so its git checks are skipped";
  return "engine and pack checkouts clean on main";
}

function hashPending<T extends PendingFile>(deps: SyncDeps, dir: string, files: T[]): Promise<(T & { hash: string | null })[]> {
  return withHashes(dir, files, async (paths) => {
    const res = await deps.run("git", ["hash-object", "--", ...paths], { cwd: dir });
    if (res.code !== 0) throw new Error(`git hash-object failed in ${dir}: ${res.stderr.trim()}`);
    return res.stdout;
  });
}

/** The signature over files already hashed, worked out the way `rt skills changes` works it out. */
async function signatureOf(deps: SyncDeps, dir: string, hashed: HashedFile[]): Promise<string> {
  const side = await packSideChanges(dir, async (rel) => {
    const res = await deps.run("git", ["show", `HEAD:./${rel}`], { cwd: dir });
    return res.code === 0 ? res.stdout : null;
  });
  return pendingSignature({ files: hashed, ...side });
}

async function signPending(deps: SyncDeps, dir: string, files: PendingFile[]): Promise<string> {
  return signatureOf(deps, dir, await hashPending(deps, dir, files));
}

/** Every pending file in the pack's repo, spelled from the pack the way the guard spells it. */
async function readRepoPending(deps: SyncDeps, dir: string, prefix: string): Promise<PorcelainEntry[]> {
  const status = await deps.run("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: dir });
  if (status.code !== 0) throw new Error(`git status failed in ${dir}: ${status.stderr.trim()}`);
  return packRelative(parsePorcelainEntries(status.stdout), prefix);
}

function sameEntry(a: HashedFile, b: HashedFile): boolean {
  return a.path === b.path && (a.from ?? null) === (b.from ?? null) && a.status === b.status && a.hash === b.hash;
}

const MANIFEST_REL = ".claude-plugin/plugin.json";
/** How many manifest commits sync reads looking for the one that set the current version; it diffs from the oldest it reads. */
const BUMP_SEARCH_DEPTH = 50;

const literal = (path: string): string => `:(literal)${path}`;

/** git add refuses an ignored path named outright. */
async function ignoredUntracked(deps: SyncDeps, dir: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const res = await deps.run("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...paths.map(literal)], { cwd: dir });
  if (res.code !== 0) throw new Error(`git ls-files failed in ${dir}: ${res.stderr.trim()}`);
  return new Set(res.stdout.split("\0").filter(Boolean));
}

const ZERO_ID = /^0+$/;

/**
 * Every path the index holds a change for, spelled from the pack, with the
 * blob id the index now has there (null where the index drops the path, a
 * rename's source included). `--no-relative` keeps a staged file outside the
 * pack in the list even when diff.relative is set.
 */
async function stagedBlobs(deps: SyncDeps, dir: string, prefix: string): Promise<Map<string, string | null>> {
  const res = await deps.run("git", ["diff", "--cached", "--raw", "-z", "--no-relative", "--no-abbrev"], { cwd: dir });
  if (res.code !== 0) throw new Error(`git diff --cached failed in ${dir}: ${res.stderr.trim()}`);
  const fields = res.stdout.split("\0");
  const rel = (p: string) => (prefix === "" ? p : posix.relative(prefix, p));
  const blobs = new Map<string, string | null>();
  for (let i = 0; i < fields.length; ) {
    const meta = fields[i++] ?? "";
    if (!meta.startsWith(":")) continue;
    const [, , , dstId = "", status = ""] = meta.slice(1).split(" ");
    const now = ZERO_ID.test(dstId) ? null : dstId;
    if (status.startsWith("R")) {
      blobs.set(rel(fields[i++]!), null);
      blobs.set(rel(fields[i++]!), now);
    } else if (status.startsWith("C")) {
      i++;
      blobs.set(rel(fields[i++]!), now);
    } else blobs.set(rel(fields[i++]!), now);
  }
  return blobs;
}

/**
 * The staged paths a commit made now would carry without anyone having seen
 * them: a path rt never staged, or one whose staged content is not what rt
 * recorded when it staged it (null: rt staged it gone).
 */
async function unseenStaged(deps: SyncDeps, dir: string, prefix: string, expected: Map<string, string | null>): Promise<string[]> {
  return [...(await stagedBlobs(deps, dir, prefix))].filter(([path, blob]) => !expected.has(path) || expected.get(path) !== blob).map(([path]) => path);
}

/** What the index must hold for each staged entry: its content id at its path, and nothing at a rename's source. */
function expectedBlobs(files: HashedFile[]): Map<string, string | null> {
  const expected = new Map<string, string | null>();
  for (const f of files) {
    if (f.from !== undefined) expected.set(f.from, null);
    expected.set(f.path, f.hash);
  }
  return expected;
}

/** `sha` is null when rt could not tell which commit git made; `short` is what git's own summary line printed, if anything. */
type CommitId = { sha: string | null; short: string | null };

/**
 * The commit `git commit` just made, from its own "[main 1a2b3c4] ..." line:
 * reading HEAD afterwards could name a commit another process made on top.
 */
async function madeCommit(deps: SyncDeps, dir: string, stdout: string): Promise<CommitId> {
  const short = /^\[[^\]]* ([0-9a-f]{7,})\]/m.exec(stdout)?.[1] ?? null;
  if (short === null) return { sha: null, short };
  const full = await deps.run("git", ["rev-parse", "--verify", `${short}^{commit}`], { cwd: dir });
  const sha = full.code === 0 ? full.stdout.trim() : "";
  // A ref named like the short sha resolves ahead of the object itself.
  return { sha: sha.startsWith(short) ? sha : null, short };
}

function shownPath(f: PendingFile): string {
  return f.from === undefined ? f.path : `${f.from} -> ${f.path}`;
}

/** Every pending file that touches the pack, pack-relative, read the way `rt skills changes` reads them. */
async function readPackDirPending(deps: SyncDeps, dir: string): Promise<PendingFile[]> {
  const status = await deps.run("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all"], { cwd: dir });
  if (status.code !== 0) throw new Error(`git status failed in ${dir}: ${status.stderr.trim()}`);
  const prefix = await deps.run("git", ["rev-parse", "--show-prefix"], { cwd: dir });
  if (prefix.code !== 0) throw new Error(`git rev-parse --show-prefix failed in ${dir}: ${prefix.stderr.trim()}`);
  return packRelative(parsePorcelain(status.stdout), prefix.stdout.trim()).filter(touchesPack);
}

function changedSinceShown(pack: string): Outcome {
  return refused(`The ${pack} pack changed since its pending changes were shown, so rt synced nothing. Look over the changes again, then sync`);
}

/** Claude Code installs by version, so pack files committed after the last version change never install until the version moves again. */
async function committedSinceBump(deps: SyncDeps, dir: string, version: string): Promise<boolean> {
  const log = await deps.run("git", ["log", "--topo-order", `--max-count=${BUMP_SEARCH_DEPTH}`, "--format=%H", "--", MANIFEST_REL], { cwd: dir });
  if (log.code !== 0) return false;
  // A manifest edit that keeps the version is not a bump: walk back to the
  // oldest of the newest commits that all carry this version.
  let bumpedAt: string | null = null;
  for (const sha of log.stdout.split("\n").filter(Boolean)) {
    const shown = await deps.run("git", ["show", `${sha}:./${MANIFEST_REL}`], { cwd: dir });
    if (shown.code !== 0 || manifestVersionOf(shown.stdout) !== version) break;
    bumpedAt = sha;
  }
  if (bumpedAt === null) return false;
  const diff = await deps.run("git", ["diff", "--quiet", bumpedAt, "HEAD", "--", "."], { cwd: dir });
  return diff.code === 1;
}

function manifestVersionOf(text: string): string | null {
  try {
    const version = (JSON.parse(text) as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

async function listInstalled(deps: SyncDeps): Promise<PluginListEntry[]> {
  const res = await deps.run(deps.claudeBin!, ["plugin", "list", "--json"]);
  if (res.code !== 0) throw new Error(`Listing Claude Code's plugins failed: ${res.stderr.trim()}`);
  return JSON.parse(res.stdout) as PluginListEntry[];
}

/**
 * The engine as sync sees it. `installedCache` marks an engine installed from
 * a non-directory marketplace: its dir is Claude Code's own plugin cache, so
 * sync never runs git in it; Claude Code refreshes it before the pack compiles.
 * `scope` is the chosen listing entry's install scope: the same id can sit at
 * user, project and local scope at once, and an update without it moves the
 * user copy.
 */
export type SyncEngine = PackInfo & { installedCache?: boolean; scope?: string };

/** The version of the one entry sync chose (last enabled match at that scope), never merely the first entry with the id. */
function chosenEntryVersion(list: PluginListEntry[], id: string, scope: string | undefined): string | null {
  const entry = list.findLast((e) => e.id === id && e.enabled !== false && (scope === undefined || e.scope === scope));
  return entry ? installedVersionFor([entry], id) : null;
}

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export async function syncPack(pack: PackInfo, engine: SyncEngine, deps: SyncDeps, opts: SyncOptions = {}): Promise<SyncReport> {
  const mayWritePack = deps.mayCompile(pack.name);
  const NOT_YOURS = "This pack is out of date, but only its team's owners recompile it";
  const steps: SyncStep[] = [];
  const warnings: string[] = [];
  const sameCheckout = pack.dir === engine.dir;
  // A plugin inside the shared checkout installs from the git-subdir
  // source's ref (main), and update-machine owns that checkout, so only
  // read-only git runs there.
  const inTreeRoot = realRoot(deps.inTreeRoot);
  const engineCached = engine.installedCache === true && !sameCheckout;
  const engineInTree = !engineCached && isInside(engine.dir, inTreeRoot);
  const engineGit = !engineInTree && !engineCached;
  const packInTree = isInside(pack.dir, inTreeRoot);
  const packGit = !sameCheckout && !packInTree;
  // Claude Code installs an org clone's pack from a git-subdir source at the
  // org's data branch, so only what is committed there ever installs.
  const orgClone = packGit ? orgCloneOf(pack.dir, deps.orgsRoot ?? null) : null;
  let orgRef: string | null = null;
  let orgOffRef: string | null = null;

  let installedEngineBefore: string | null = null;
  let installedPackBefore: string | null = null;
  let installedEngineAfter: string | null = null;
  let installedPackAfter: string | null = null;
  let engineSourceVersion = "";
  let packSourceVersion = "";
  let bumpBefore: string | null = null;
  let bumpAfter: string | null = null;
  let drift = false;
  let branchNote = "";
  let pending: PorcelainEntry[] = [];
  let pendingHashed: HashedFile[] = [];
  let packPrefix: string | null = null;
  let published = false;
  let staged: HashedFile[] = [];
  let compiled: { written: string[]; removed: string[] } = { written: [], removed: [] };
  let builtBlobs = new Map<string, string | null>();
  /** rt's own commit this run, once made: at most one. */
  const made: (CommitId & { subject: string })[] = [];

  /** Where the pack sits in its repo, read once: git diff and status print repo-root paths. */
  const prefixOfPack = async (): Promise<string> => {
    if (packPrefix !== null) return packPrefix;
    const res = await deps.run("git", ["rev-parse", "--show-prefix"], { cwd: pack.dir });
    if (res.code !== 0) throw new Error(`git rev-parse --show-prefix failed in ${pack.dir}: ${res.stderr.trim()}`);
    packPrefix = res.stdout.trim();
    return packPrefix;
  };

  /** Only ever names the directory in a refusal that must still reach abandon, so a failed read names the pack instead. */
  const repoRootOf = async (): Promise<string> => {
    const res = await deps.run("git", ["rev-parse", "--show-toplevel"], { cwd: pack.dir });
    return res.code === 0 ? res.stdout.trim() : pack.dir;
  };

  /** Reconcile failures warn; a plugin update replaces the installed copy, so the choices go back on after one. */
  const reapplyDisableModelInvocation = async (): Promise<void> => {
    const outcome = await tryStep(async () => {
      const choices = (deps.disableModelInvocation?.choices ?? readDisableModelInvocationChoices)();
      if (Object.keys(choices).length === 0) return skipped("no skills have model invocation disabled");
      const configDirs = (deps.disableModelInvocation?.configDirs ?? (() => disableModelInvocationConfigDirs(process.env, disableModelInvocationHome())))();
      if (configDirs.length === 0) return ran("no Claude config folders found, nothing changed");
      const result = reconcileDisableModelInvocation({ configDirs, choices });
      warnings.push(...result.warnings);
      const n = result.changed.length;
      const applied = `reapplied to ${n} ${n === 1 ? "skill" : "skills"}`;
      const reload = n > 0 ? { [RELOAD_NEEDED]: true as const } : {};
      if (result.warnings.length > 0) return { ...ran(n === 0 ? "some skills were left alone, see the warnings" : `${applied}, some left alone, see the warnings`), ...reload };
      return { ...ran(n === 0 ? "nothing needed changing" : applied), ...reload };
    });
    if (outcome.status === "failed") {
      warnings.push(`Could not keep model invocation disabled: ${outcome.detail}`);
      steps.push({ name: "disable-model-invocation", status: "skipped", detail: "could not run, see the warnings" });
      return;
    }
    steps.push({ name: "disable-model-invocation", ...outcome });
  };

  const finish = (): SyncReport => ({
    ok: !steps.some(stops),
    pack: pack.name,
    steps,
    versions: {
      engine: { before: installedEngineBefore, after: installedEngineAfter ?? installedEngineBefore },
      pack: { source: packSourceVersion, installedBefore: installedPackBefore, installedAfter: installedPackAfter ?? installedPackBefore },
    },
    warnings,
    restartNeeded: steps.some((s) => (s.name === "update-engine" || s.name === "update-pack") && s.status === "ran"),
  });

  // guards also seeds the installed-list "before" bookkeeping every later
  // step reads, so a throw during that seeding still resolves to a single
  // "guards" failure rather than an uncaught rejection. Manifest versions are
  // NOT read here -- pull-engine/pull-pack can move them, so they are read
  // fresh right after each pull instead (see below).
  const guards = await tryStep(async () => {
    if (!deps.claudeBin) {
      return refused(
        `Claude Code is not on your PATH or at ${CLAUDE_BIN_FALLBACKS.join(", ")}. Install it, then run this again`,
      );
    }
    if (!pack.marketplace) {
      return refused(`The ${pack.name} pack was not installed from a marketplace, so rt has nothing to sync it from`);
    }
    if (!engine.marketplace) {
      return refused(`The ${engine.name} engine was not installed from a marketplace. Install it from one, then run this again`);
    }
    // A git-subdir install carries only committed files, so a worktrees folder never reaches an org clone's pack or an in-tree or cached engine.
    const copiedRoots = [...(orgClone === null ? [pack.dir] : []), ...(engineGit && !sameCheckout ? [engine.dir] : [])];
    for (const dir of copiedRoots.flatMap((root) => [join(root, ".worktrees"), join(root, ".claude", "worktrees")])) {
      if (existsSync(dir)) {
        return refused(`There is a worktrees folder at ${dir}, and an update would copy it into the plugin. Remove it, then run this again`);
      }
    }

    if (engineGit) {
      const engineStatus = await deps.run("git", ["status", "--porcelain"], { cwd: engine.dir });
      if (engineStatus.code !== 0) return failed(`git status failed in ${engine.dir}: ${engineStatus.stderr.trim()}`);
      if (engineStatus.stdout.trim() !== "") {
        return refused(`The engine checkout at ${engine.dir} has uncommitted changes (${engineStatus.stdout.trim()}). Commit or stash them, then run this again`);
      }
    }
    if (packGit) {
      const fullStatus = opts.commitPending || opts.expect !== undefined;
      const statusArgs = fullStatus ? ["status", "--porcelain=v1", "--untracked-files=all"] : ["status", "--porcelain"];
      const packStatus = await deps.run("git", statusArgs, { cwd: pack.dir });
      if (packStatus.code !== 0) return failed(`git status failed in ${pack.dir}: ${packStatus.stderr.trim()}`);
      if (packStatus.stdout.trim() !== "") {
        if (!mayWritePack) return refused(`This pack has changes, but only its team's owners can commit them. Undo them with rt skills discard --pack ${pack.name}`);
        if (!opts.commitPending) return refused(`The pack checkout at ${pack.dir} has uncommitted changes (${packStatus.stdout.trim()}). Commit or stash them, then run this again`);
        // The status covers the whole repo, so a dirty file beside a pack
        // that sits in a subdirectory still refuses rather than riding along
        // in the commit.
        const prefix = await deps.run("git", ["rev-parse", "--show-prefix"], { cwd: pack.dir });
        if (prefix.code !== 0) return failed(`git rev-parse --show-prefix failed in ${pack.dir}: ${prefix.stderr.trim()}`);
        packPrefix = prefix.stdout.trim();
        pending = packRelative(parsePorcelainEntries(packStatus.stdout), packPrefix);
        const outside = pending.flatMap(outOfScopeSides);
        if (outside.length > 0) {
          return refused(`The pack checkout at ${pack.dir} has changes outside the pack: ${outside.join(", ")}. Commit or stash those, then run this again`);
        }
      }
      // Hashed and signed from this same read, so what passes the check is
      // what commit-pending compares the pack against after the pull.
      if (fullStatus) {
        pendingHashed = await hashPending(deps, pack.dir, pending);
        if (opts.expect !== undefined && (await signatureOf(deps, pack.dir, pendingHashed)) !== opts.expect) return changedSinceShown(pack.name);
      }
    } else if ((opts.commitPending || opts.expect !== undefined) && packInTree) {
      const inPackDir = await readPackDirPending(deps, pack.dir);
      if (opts.commitPending && inPackDir.length > 0) {
        return refused(`The ${pack.name} pack is in the shared checkout at ${pack.dir} and has changes that are not synced. rt never commits there: commit them in a pull request to the monorepo`);
      }
      if (opts.expect !== undefined && (await signPending(deps, pack.dir, inPackDir.filter(fullyInScope))) !== opts.expect) return changedSinceShown(pack.name);
    } else if (opts.expect !== undefined) {
      const inPackDir = await readPackDirPending(deps, pack.dir);
      if ((await signPending(deps, pack.dir, inPackDir.filter(fullyInScope))) !== opts.expect) return changedSinceShown(pack.name);
    }

    if (engineGit) {
      const engineBranchRes = await deps.run("git", ["branch", "--show-current"], { cwd: engine.dir });
      if (engineBranchRes.code !== 0) return failed(`git branch --show-current failed in ${engine.dir}: ${engineBranchRes.stderr.trim()}`);
      const engineBranch = engineBranchRes.stdout.trim();
      if (engineBranch !== "main") {
        return refused(`The engine checkout is on ${engineBranch}, not main. Switch it to main, then run this again`);
      }
    }
    if (packGit) {
      const packBranchRes = await deps.run("git", ["branch", "--show-current"], { cwd: pack.dir });
      if (packBranchRes.code !== 0) return failed(`git branch --show-current failed in ${pack.dir}: ${packBranchRes.stderr.trim()}`);
      const packBranch = packBranchRes.stdout.trim();
      if (packBranch === "") {
        return refused("The pack checkout has no branch checked out. Switch it to a branch, then run this again");
      }
      if (packBranch !== "main" && !isInside(realRoot(pack.dir) ?? pack.dir, realRoot(deps.orgsRoot ?? null))) {
        return refused(`The pack checkout is on ${packBranch}, not main. Switch it to main, then run this again`);
      }
      if (orgClone !== null) {
        orgRef = (deps.orgInstallRef ?? ((dir: string) => generatedMarketplaceRef(createRealProbes(), dir)))(orgClone);
        if (packBranch !== orgRef) {
          const lands = (deps.orgSigned ?? ((dir: string) => orgIsSigned(basename(dir))))(orgClone) ? `committed on ${orgRef} and accepted` : `committed on ${orgRef}`;
          orgOffRef = `the org clone is on ${packBranch}, not ${orgRef}, and only work ${lands} installs`;
          warnings.push(`The org clone at ${orgClone} is on ${packBranch}, not ${orgRef}. Only work ${lands} installs, so the installed pack stays as it is until the clone is back on ${orgRef}`);
        }
      }
    }

    if (inTreeRoot !== null && (engineInTree || packInTree)) {
      branchNote = await inTreeBranchNote(deps, inTreeRoot);
      if (branchNote !== "") warnings.push(sentenceCase(branchNote.slice(2)));
    }

    const list = await listInstalled(deps);
    installedEngineBefore = engineCached ? chosenEntryVersion(list, pluginId(engine), engine.scope) : installedVersionFor(list, pluginId(engine));
    installedPackBefore = installedVersionFor(list, pluginId(pack));

    return ran(guardSummary(engineInTree, packInTree, engineCached ? engine.dir : null, pending.length));
  });
  steps.push({ name: "guards", ...guards });
  if (stops(guards)) return finish();

  const pullEngine = sameCheckout
    ? skipped("The engine and the pack share a checkout, so it is pulled once, with the pack")
    : await tryStep(async () => {
        if (engineCached) {
          engineSourceVersion = readManifestVersion(engine.dir);
          return skipped(`The engine is Claude Code's installed cache from the ${engine.marketplace} marketplace, so rt never pulls it; the next step refreshes it`);
        }
        if (engineInTree) {
          engineSourceVersion = await readInTreeVersion(deps, inTreeRoot!, engine.dir);
          return skipped(`The engine is in the shared checkout at ${engine.dir}, which rt keeps current when it updates this Mac${branchNote}`);
        }
        const res = await originGit(deps, ["pull", "--ff-only"], { cwd: engine.dir });
        if (res.code !== 0) return refused(`Pulling ${engine.dir} failed: ${res.stderr.trim()}. Sort it out by hand, then run this again`);
        engineSourceVersion = readManifestVersion(engine.dir);
        return ran(res.stdout.trim() || "up to date");
      });
  steps.push({ name: "pull-engine", ...pullEngine });
  if (stops(pullEngine)) return finish();

  const pullPack = await tryStep(async () => {
    if (packInTree) {
      packSourceVersion = await readInTreeVersion(deps, inTreeRoot!, pack.dir);
      if (sameCheckout) engineSourceVersion = packSourceVersion;
      return skipped(`The pack is in the shared checkout at ${pack.dir}, which rt keeps current when it updates this Mac${branchNote}`);
    }
    const pullFailed = (stderr: string) => refused(`Pulling ${pack.dir} failed: ${stderr.trim()}. Sort it out by hand, then run this again`);
    const clone = orgCloneTop(pack.dir);
    let res: RunResult;
    if (clone !== null) {
      const branch = await deps.run("git", ["branch", "--show-current"], { cwd: clone });
      if (branch.code !== 0) return pullFailed(branch.stderr);
      const current = branch.stdout.trim();
      if (current === "") return pullFailed(`the org clone at ${clone} is not on a branch`);
      const tip = `refs/remotes/origin/${current}`;
      // Named, because an org clone's refspec is narrowed to the data branch and a trial branch would never move.
      const fetched = await originGit(deps, ["fetch", "origin", `+refs/heads/${current}:${tip}`], { cwd: clone });
      if (fetched.code !== 0) return pullFailed(fetched.stderr);
      const show = (spec: string) => deps.run("git", ["show", spec], { cwd: clone });
      const shown = await showMarkerAt(show, tip);
      const own = await showMarkerAt(show, "HEAD");
      let verdict: GateVerdict | null;
      try {
        verdict = gateVerdict(shown, current, shownDataBranch(own));
      } catch (e) {
        return pullFailed(e instanceof Error ? e.message : String(e));
      }
      if (verdict) return { ...refused(verdict.kind === "above" ? updateSentence(verdict.layout) : MOVED_SENTENCE(verdict.dataBranch)), [LAYOUT_HOLD]: true };
      // The gated ref, not a pull: a pull fetches again and could land a newer tip the gate never read.
      const pulled = await (deps.orgGit ?? realOrgCloneGit()).pull(clone, tip);
      if (pulled.held !== undefined) warnings.push(...pulled.held);
      res = pulled;
    } else {
      res = await originGit(deps, ["pull", "--ff-only"], { cwd: pack.dir });
    }
    if (res.code !== 0) return pullFailed(res.stderr);
    packSourceVersion = readManifestVersion(pack.dir);
    if (sameCheckout) engineSourceVersion = packSourceVersion;
    return ran(res.stdout.trim() || "up to date");
  });
  steps.push({ name: "pull-pack", ...pullPack });
  if (stops(pullPack)) return finish();

  // After the pull, so the gate reads the marker and roster origin holds now; before anything is staged or written.
  const clone = packInTree ? null : orgCloneTop(pack.dir);
  if (clone !== null && mayWritePack) {
    const orgLayout = await tryStep(async () => orgLayoutGate(clone, pack.dir, deps.forgeUsername ?? readForgeUsername));
    // Listed only when it stops the sync, so a settled org's every sync stays as it was.
    if (stops(orgLayout)) {
      steps.push({ name: "org-layout", ...orgLayout });
      return finish();
    }
  }

  // Staging only, after the pull: the commit waits for commit-push, so a stop
  // anywhere before it leaves the edits uncommitted, where changes and discard
  // still see them, and never strands an unpushed local commit.
  if (opts.commitPending) {
    const commitPending = await tryStep(async () => {
      if (pending.length === 0) return skipped("nothing waiting to commit");
      // Read again because the pull can settle a pending entry (a deletion
      // upstream made too), which git add would then fail to match. An entry
      // may only drop out: one that is new or reads differently now was never
      // listed to whoever asked for this.
      const now = await hashPending(deps, pack.dir, await readRepoPending(deps, pack.dir, await prefixOfPack()));
      const moved = now.filter((e) => !pendingHashed.some((was) => sameEntry(was, e)));
      if (moved.length > 0) {
        return refused(`The ${pack.name} pack changed while rt was syncing it (${moved.map(shownPath).join(", ")}), so rt staged and committed nothing. Look over the changes again, then sync`);
      }
      if (now.length === 0) return skipped("the pull already holds every pending change");
      const toStage = needsStaging(now).filter((f) => f.status !== "??" || pathExists(join(pack.dir, f.path)));
      if (toStage.length > 0) {
        const add = await deps.run("git", ["add", "--", ...toStage.map((f) => literal(f.path))], { cwd: pack.dir });
        if (add.code !== 0) return failed(`git add failed: ${add.stderr.trim()}`);
      }
      published = true;
      staged = now;
      return ran(`staged ${plural(now.length, "file")}`);
    });
    steps.push({ name: "commit-pending", ...commitPending });
    if (stops(commitPending)) return finish();
  }

  /**
   * A cached engine older than the one the pack was last compiled against
   * would compile, recheck clean and push a downgrade, so the cache is brought
   * current through Claude Code (which owns it) before check ever runs, and a
   * refresh that fails stops the chain here. The update installs into a new
   * version folder, so the version is re-read from a fresh listing.
   */
  async function refreshCachedEngine(): Promise<Outcome> {
    const id = pluginId(engine);
    const stopped = "rt stopped so the pack is not compiled against an old engine";
    const market = await deps.run(deps.claudeBin!, ["plugin", "marketplace", "update", engine.marketplace!]);
    if (market.code !== 0) {
      return refused(`Updating the ${engine.marketplace} marketplace failed: ${market.stderr.trim()}. ${stopped}`);
    }
    const floor = await (deps.engineFloor ?? (() => mattstackFloor(createRealProbes(), (a) => deps.run(deps.claudeBin!, a), { refresh: false })))();
    const admission = admit(floor, (deps.engine ?? runnableEngine)());
    if (!admission.ok) return refused(refusalCopy(admission.engine, "the engine on main", admission.floor));
    const scopeArgs = engine.scope ? ["--scope", engine.scope] : [];
    const update = await deps.run(deps.claudeBin!, updateArgs(admission, id, [...scopeArgs, "-y"]));
    if (update.code !== 0) return refused(`Updating ${id} failed: ${update.stderr.trim()}. ${stopped}`);
    installedEngineAfter = chosenEntryVersion(await listInstalled(deps), id, engine.scope);
    if (installedEngineAfter === null) return refused(`${id} is not installed after its update. ${stopped}`);
    engineSourceVersion = installedEngineAfter;
    if (installedEngineAfter === installedEngineBefore) return skipped(`engine already current at ${installedEngineAfter} in the ${engine.marketplace} marketplace`);
    return ran(`refreshed ${id} from the ${engine.marketplace} marketplace: ${installedEngineBefore ?? "unknown"} -> ${installedEngineAfter}`);
  }

  const updateEngine = await tryStep(async () => {
    if (sameCheckout) return skipped("The engine and the pack share a checkout, so it is updated once, with the pack");
    if (engineCached) return refreshCachedEngine();
    if (installedEngineBefore === engineSourceVersion) return skipped(`engine already at ${engineSourceVersion}`);
    const id = pluginId(engine);
    const floor = engineInTree ? await readInTreeFloor(deps, inTreeRoot!, engine.dir) : readFloor(readFileOrNull, engine.dir);
    const admission = admit(floor, (deps.engine ?? runnableEngine)());
    if (!admission.ok) return refused(refusalCopy(admission.engine, "the engine on main", admission.floor));
    const res = await deps.run(deps.claudeBin!, updateArgs(admission, id));
    if (res.code !== 0) return failed(`Updating ${id} failed: ${res.stderr.trim()}`);
    installedEngineAfter = engineSourceVersion;
    return ran(`updated ${id}`);
  });
  steps.push({ name: "update-engine", ...updateEngine });
  if (stops(updateEngine)) return finish();

  const materialize = await tryStep(async () => {
    const result = await deps.materialize(pack.name);
    warnings.push(...(result.warnings ?? []));
    return result.ok ? ran(result.detail) : failed(result.detail);
  });
  steps.push({ name: "materialize", ...materialize });
  if (stops(materialize)) return finish();

  const checkStep = await tryStep(async () => {
    const result = await deps.checkPack(pack.name);
    drift = result.drift;
    const handErrors = result.handErrors ?? [];
    const pointerErrors = result.pointerErrors ?? [];
    const pointerConflicts = result.pointerConflicts ?? [];
    const brokenSkills = pointerConflicts.length > 0 ? result.brokenSkills ?? [] : [];
    if (pointerConflicts.length > 0 && mayWritePack) {
      const cause = brokenSkills.length === 0
        ? ["Compile the whole pack with rt skills compile, then sync again."]
        : brokenSkills.length === 1
          ? ["A skill in this pack no longer compiles, so the pointer map its last compile wrote is still in place. Its error:", ...brokenSkills, "Fix it, then compile the whole pack with rt skills compile and sync again."]
          : [`${brokenSkills.length} skills in this pack no longer compile, so the pointer maps their last compiles wrote are still in place. Their errors:`, ...brokenSkills, "Fix them, then compile the whole pack with rt skills compile and sync again."];
      return refused(["Compiled skills in this pack disagree about where a pointer leads, so rt stopped before the version bump:", ...pointerConflicts, ...cause].join("\n"));
    }
    if (handErrors.length > 0 && mayWritePack) {
      const problems = plural(handErrors.length, "problem");
      return refused([`Hand-written skills have ${problems} a recompile cannot fix, so rt stopped before the version bump. Fix each file, then sync again:`, ...handErrors].join("\n"));
    }
    if (pointerErrors.length > 0 && mayWritePack) {
      const it = pointerErrors.length === 1 ? "it" : "them";
      return refused([`Compiled skills in this pack have ${deadPointers(pointerErrors.length)}, and a recompile cannot fix ${it}, so rt stopped before the version bump. Fix ${it} in the pack's source files, then sync again:`, ...pointerErrors].join("\n"));
    }
    // A member who cannot write the pack still installs it; only its owners can fix the files.
    warnings.push(...handErrors.map((e) => `For the pack's owners to fix: ${e}`));
    warnings.push(...pointerErrors.map((e) => `For the pack's owners to fix in its source files: ${e}`));
    warnings.push(...pointerConflicts.map((e) => `For the pack's owners to fix with a full compile: ${e}`));
    warnings.push(...brokenSkills.map((e) => `For the pack's owners to fix, a skill that no longer compiles: ${e}`));
    if (result.strict && result.lintHits > 0) {
      return refused(`This pack is strict, and mcp lint found ${hitCount(result.lintHits)}. Fix them before syncing`);
    }
    const lintNote = result.lintHits > 0 ? `; mcp lint found ${hitCount(result.lintHits)}, advisory for this pack` : "";
    const handNote = handErrors.length > 0 ? `; hand-written skills have ${plural(handErrors.length, "problem")} for the pack's owners, listed in the warnings` : "";
    const pointerNote = pointerErrors.length > 0 ? `; compiled skills have ${deadPointers(pointerErrors.length)}, for the pack's owners, listed in the warnings` : "";
    return ran(`${drift ? "the compiled skills are out of date" : "the compiled skills are current"}${lintNote}${handNote}${pointerNote}`);
  });
  steps.push({ name: "check", ...checkStep });
  if (stops(checkStep)) return finish();

  // A published commit can leave check with no drift to report, yet the
  // installed cache is keyed by version, so it must still bump, push and update.
  // So must a pack commit made by hand, which never bumped.
  const unbumped =
    !drift && !published && mayWritePack && packGit && orgOffRef === null && installedPackBefore === packSourceVersion && (await committedSinceBump(deps, pack.dir, packSourceVersion));
  const rebuild = drift || published || unbumped;
  const noOp = !rebuild && installedPackBefore === packSourceVersion;
  if (noOp) {
    await reapplyDisableModelInvocation();
    return finish();
  }
  const mine = !rebuild || mayWritePack;

  const bump = await tryStep(async () => {
    if (!mine) return skipped(NOT_YOURS);
    if (!rebuild) return skipped("nothing changed, so the version stays");
    if (packInTree) {
      return refused(
        `This pack is in the shared checkout at ${pack.dir}, and its compiled skills are out of date. rt never bumps, compiles or commits there: recompile it and bump its version in a pull request to the monorepo`,
      );
    }
    const { before, after } = bumpPatchVersion(pack.dir);
    bumpBefore = before;
    bumpAfter = after;
    packSourceVersion = after;
    return ran(unbumped ? `bumped ${before} -> ${after}: the pack changed in a commit that kept the version` : `bumped ${before} -> ${after}`);
  });
  steps.push({ name: "bump", ...bump });
  if (stops(bump)) return finish();

  const compile = await tryStep(async () => {
    if (!mine) return skipped(NOT_YOURS);
    if (!rebuild) return skipped("nothing changed, so there is nothing to recompile");
    const putBack = (): void => {
      if (!bumpBefore) return;
      writeManifestVersion(pack.dir, bumpBefore);
      packSourceVersion = bumpBefore;
    };
    let result: Awaited<ReturnType<SyncDeps["compilePack"]>>;
    try {
      result = await deps.compilePack(pack.name);
    } catch (e) {
      putBack();
      return failed(`${e instanceof Error ? e.message : String(e)}. rt put the version back to ${bumpBefore}`);
    }
    if (!result.ok) {
      // A refused compile must leave the checkout as the guard found it
      // (clean, or holding only the pending edits commit-pending staged) so a
      // re-run does not strand a bare-file bump the guard cannot see committed
      // anywhere -- revert the write-back, no git.
      putBack();
      const leftAs = published ? "your pack edits are still staged, not committed" : "the checkout stays clean";
      return refused(`${result.errors.join("; ")}. rt put the version back to ${bumpBefore}, so ${leftAs}`);
    }
    compiled = { written: result.written, removed: result.removed };
    const built = await hashPending(deps, pack.dir, [MANIFEST_REL, ...compiled.written].map((path) => ({ path, status: "" })));
    builtBlobs = new Map([...built.map((f): [string, string | null] => [f.path, f.hash]), ...compiled.removed.map((path): [string, null] => [path, null])]);
    return ran("compiled clean");
  });
  steps.push({ name: "compile", ...compile });
  if (stops(compile)) return finish();

  const recheck = await tryStep(async () => {
    if (!mine) return skipped(NOT_YOURS);
    if (!rebuild) return skipped("nothing changed, so there is nothing to check again");
    const result = await deps.checkPack(pack.name);
    if (result.drift) {
      return refused(
        `The compiled skills are still out of date after a recompile. The checkout keeps the uncommitted version bump (${bumpBefore} -> ${bumpAfter}) and the compiled output; finish by hand with the mattstack:editing-skills skill, from this working tree`,
      );
    }
    return ran("now current");
  });
  steps.push({ name: "recheck", ...recheck });
  if (stops(recheck)) return finish();

  const syncSubject = `skills sync: ${pack.name} v${bumpAfter}`;
  /** The index just before rt stages its build, checked to hold the person's staged edits; an undo puts those paths back from it. */
  let pendingTree: string | null = null;

  /**
   * Moves HEAD back past rt's commit in one compare-and-move, so it only
   * happens while HEAD is still exactly that commit; the index is left alone.
   * Null once undone, else why the commit stays.
   */
  async function undoCommit(): Promise<string | null> {
    if (made.length === 0) return null;
    const sha = made[0]!.sha;
    if (sha === null) return "rt left it in place";
    const reflog = `rt skills sync: undo ${pack.name} v${bumpAfter}`;
    const clone = orgCloneTop(pack.dir);
    const orgGit = clone === null ? undefined : (deps.orgGit ?? realOrgCloneGit());
    const move = clone !== null && orgGit?.undo !== undefined ? await orgGit.undo(clone, sha, reflog) : await deps.run("git", ["update-ref", "-m", reflog, "HEAD", `${sha}~1`, sha], { cwd: pack.dir });
    if (move.code === 0) {
      made.length = 0;
      return null;
    }
    const head = await deps.run("git", ["rev-parse", "HEAD"], { cwd: pack.dir });
    if (head.code !== 0) return `rt could not read HEAD (${head.stderr.trim()}), so it left it in place`;
    if (head.stdout.trim() !== sha) return "HEAD has moved past it, so rt left it in place";
    return `rt could not undo it (${move.stderr.trim()})`;
  }

  const keptCommit = (why: string, pushed: boolean): string => {
    const c = made[0]!;
    const name = `${c.sha?.slice(0, 12) ?? c.short ?? ""} (${c.subject})`.trimStart();
    const hold = published ? "your pack edits, the version bump and the rebuilt skills are in rt's" : "the version bump and the rebuilt skills are in rt's";
    const unpushed = pushed ? "" : ", which is not pushed";
    return `${hold} commit ${name}${unpushed}; ${why}`;
  };

  /**
   * Leaves only the person's own work behind once a commit or push will not
   * happen: rt undoes its own commit, takes back its version staging, puts
   * the manifest and every file compile wrote or removed back the way the
   * pending tree holds them (HEAD plus the person's staged edits), and
   * deletes what compile added. A path in `unseen` is someone else's now, so
   * it is left as found. `versionStaged` is what rt's own staging landed in
   * the index, so a failed add passes nothing.
   */
  async function abandon(lead: string, unseen: string[], versionStaged: string[], outcome: (detail: string) => Outcome, next: string, pushed = false): Promise<Outcome> {
    const skip = new Set(unseen);
    const undid = made.length > 0;
    const kept = await undoCommit();
    const pushNote = pushed ? "The push may have reached the remote, and the next sync's pull will show it" : "rt pushed nothing";
    const rtThen = pushed ? "; rt " : " and ";
    if (kept !== null) return outcome(`${ended(lead)} ${pushNote}${pushed ? "; " : ", and "}${keptCommit(kept, pushed)}. ${next}`);
    const undone = undid ? "undid its commit, but " : "";

    const ours = versionStaged.filter((p) => !skip.has(p));
    // pendingTree may also hold another process's stage of rt's own output,
    // so only the person's paths come back from it.
    const personal = new Set(pendingTree === null ? [] : expectedBlobs(staged).keys());
    const resets: [string, string[]][] = [["HEAD", ours.filter((p) => !personal.has(p))]];
    if (pendingTree !== null) resets.push([pendingTree, ours.filter((p) => personal.has(p))]);
    for (const [source, paths] of resets) {
      if (paths.length === 0) continue;
      const reset = await deps.run("git", ["reset", "-q", source, "--", ...paths.map(literal)], { cwd: pack.dir });
      if (reset.code !== 0) {
        const edits = published ? ", and your pack edits are still staged, not committed" : "";
        return outcome(
          `${ended(lead)} ${pushNote}${rtThen}${undone}could not take its own version staging back out of the index (${reset.stderr.trim()}), so that staging is still in the index: ${paths.join(", ")}; the worktree keeps the version bump (${bumpBefore} -> ${bumpAfter}) and the rebuilt skills${edits}. ${next}`,
        );
      }
    }

    const touched = [MANIFEST_REL, ...compiled.written, ...compiled.removed];
    const leftAsFound = touched.filter((p) => skip.has(p));
    const ownTouched = touched.filter((p) => !skip.has(p));
    try {
      const listed = ownTouched.length === 0 ? { code: 0, stdout: "", stderr: "" } : await deps.run("git", ["ls-files", "-z", "--", ...ownTouched.map(literal)], { cwd: pack.dir });
      if (listed.code !== 0) throw new Error(`git ls-files failed: ${listed.stderr.trim()}`);
      const indexed = new Set(listed.stdout.split("\0").filter(Boolean));
      if (indexed.size > 0) {
        const restore = await deps.run("git", ["restore", "--worktree", "--", ...[...indexed].map(literal)], { cwd: pack.dir });
        if (restore.code !== 0) throw new Error(`git restore failed: ${restore.stderr.trim()}`);
      }
      const added = compiled.written.filter((p) => !skip.has(p) && !indexed.has(p));
      for (const path of added) rmSync(join(pack.dir, path), { force: true });
      pruneEmptiedDirs(pack.dir, added);
      if (!skip.has(MANIFEST_REL)) packSourceVersion = bumpBefore ?? packSourceVersion;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return outcome(`${ended(lead)} ${pushNote}${rtThen}${undone}could not put the build back (${why}): the checkout keeps the version bump (${bumpBefore} -> ${bumpAfter}) and the compiled output. ${next}`);
    }

    const which = leftAsFound.length === 1 ? "it" : "them";
    const putBack =
      leftAsFound.length === 0
        ? "put the version and the rebuilt skills back"
        : ownTouched.length > 0
          ? `put back what it built, except ${leftAsFound.join(", ")}, which it left as it found ${which}`
          : `left what it built as it found it (${leftAsFound.join(", ")})`;
    const stillBumped = skip.has(MANIFEST_REL) && bumpAfter !== null && manifestVersionOrNull(pack.dir) === bumpAfter ? `; ${MANIFEST_REL} still carries rt's version bump (${bumpBefore} -> ${bumpAfter})` : "";
    const left = published ? "your pack edits are still staged, not committed" : "nothing is committed";
    return outcome(`${ended(lead)} ${pushNote}${rtThen}${putBack}${stillBumped}, so ${left}. ${next}`);
  }

  const unstage = "Unstage those, then run this again";
  const unseenLead = (unseen: string[]) => `The index in ${pack.dir} holds changes rt did not stage: ${unseen.join(", ")}`;

  const commitPush = await tryStep(async () => {
    if (!mine) return skipped(NOT_YOURS);
    if (!rebuild) return skipped("nothing changed, so there is nothing to commit");
    const stop = (what: string, versionStaged: string[], pushed = false): Promise<Outcome> => abandon(what, [], versionStaged, failed, "Run this again once that is sorted", pushed);
    /** The build is already in the worktree, so a read that throws must still go through abandon. */
    const readOrStop = async <T>(versionStaged: string[], read: () => Promise<T>): Promise<T | Outcome> => {
      try {
        return await read();
      } catch (e) {
        return stop(e instanceof Error ? e.message : String(e), versionStaged);
      }
    };
    /** Refuses when the commit's tree is not the index snapshot taken just before it: whatever was staged meanwhile rode in. */
    const rodeIn = async (sha: string, snapshot: string, what: string, versionStaged: string[], heldScopes: ScopeId[] = []): Promise<Outcome | null> => {
      const tree = await deps.run("git", ["rev-parse", `${sha}^{tree}`], { cwd: pack.dir });
      if (tree.code === 0 && tree.stdout.trim() === snapshot) return null;
      const diff = await deps.run("git", ["diff", "--name-only", "-z", "--no-renames", "--no-relative", snapshot, `${sha}^{tree}`], { cwd: pack.dir });
      // A signed org's commit adds the manifests it signed; only anything else rode in.
      const changed = diff.stdout.split("\0").filter(Boolean);
      const teams = [...new Set(changed.map((p) => /^mattstack\/teams\/([^/]+)\//.exec(p)?.[1]).filter((t): t is string => t !== undefined))];
      // The manifests a signed commit adds, and the files of a scope the commit held back, are not things that rode in.
      const paths = changed.filter((p) => scopeOfManifestPath(p) === null && !heldScopes.includes(scopeOf(p, teams)));
      if (diff.code === 0 && paths.length === 0) return null;
      const prefix = await prefixOfPack();
      const where = prefix === "" ? pack.dir : await repoRootOf();
      const fromPack = paths.map((p) => (prefix === "" ? p : posix.relative(prefix, p)));
      return abandon(`Something was staged in ${where} while rt committed ${what}: ${paths.join(", ") || "rt could not tell what"}`, fromPack, versionStaged, refused, unstage);
    };
    // Only the files this run's compile wrote or removed, by literal name: a
    // file dropped into a compiled folder meanwhile stays out of the commit.
    const ignored = await readOrStop([], () => ignoredUntracked(deps, pack.dir, compiled.written));
    if (!(ignored instanceof Set)) return ignored;
    const addPaths = [MANIFEST_REL, ...compiled.written.filter((p) => !ignored.has(p))];
    const versionStaged = [...addPaths, ...compiled.removed];
    const built = versionStaged.map((p): [string, string | null] => [p, builtBlobs.get(p) ?? null]);
    if (published) {
      const tree = await deps.run("git", ["write-tree"], { cwd: pack.dir });
      if (tree.code !== 0) return stop(`git write-tree failed: ${tree.stderr.trim()}`, []);
      pendingTree = tree.stdout.trim();
    }
    // Checked before rt's add, which would overwrite a differing stage of the same path.
    // A path the person staged must still hold their content here, even where rt then stages its build.
    const beforeAdd = new Map([...built, ...expectedBlobs(staged)]);
    const unseenBefore = await readOrStop([], async () => unseenStaged(deps, pack.dir, await prefixOfPack(), beforeAdd));
    if (!Array.isArray(unseenBefore)) return unseenBefore;
    if (unseenBefore.length > 0) return abandon(unseenLead(unseenBefore), unseenBefore, versionStaged, refused, unstage);
    const add = await deps.run("git", ["add", "--", ...addPaths.map(literal)], { cwd: pack.dir });
    if (add.code !== 0) return stop(`git add failed: ${add.stderr.trim()}`, []);
    if (compiled.removed.length > 0) {
      const rm = await deps.run("git", ["rm", "--cached", "--ignore-unmatch", "--quiet", "--", ...compiled.removed.map(literal)], { cwd: pack.dir });
      if (rm.code !== 0) return stop(`git rm failed: ${rm.stderr.trim()}`, addPaths);
    }
    const snapshot = await deps.run("git", ["write-tree"], { cwd: pack.dir });
    if (snapshot.code !== 0) return stop(`git write-tree failed: ${snapshot.stderr.trim()}`, versionStaged);
    // git commit takes the whole index, so rt first checks the index holds
    // exactly what it staged, content included, and then that the commit
    // holds exactly the index it checked.
    const expected = new Map([...expectedBlobs(staged), ...built]);
    const unseen = await readOrStop(versionStaged, async () => unseenStaged(deps, pack.dir, await prefixOfPack(), expected));
    if (!Array.isArray(unseen)) return unseen;
    if (unseen.length > 0) return abandon(unseenLead(unseen), unseen, versionStaged, refused, unstage);
    const inClone = orgCloneTop(pack.dir);
    const commit = inClone !== null ? await (deps.orgGit ?? realOrgCloneGit()).commit(inClone, syncSubject) : await deps.run("git", ["commit", "-m", syncSubject], { cwd: pack.dir });
    const heldWhy = "held" in commit && typeof commit.held === "string" ? commit.held : null;
    const heldScopes: ScopeId[] = "heldScopes" in commit && Array.isArray(commit.heldScopes) ? commit.heldScopes : [];
    const heldNext = "Run this again once an owner's rt has put the held scope back";
    if (commit.code !== 0) return heldWhy !== null ? abandon(heldWhy, [], versionStaged, refused, heldNext) : stop(`git commit failed: ${commit.stderr.trim()}`, versionStaged);
    const id = await madeCommit(deps, pack.dir, commit.stdout);
    made.push({ subject: syncSubject, ...id });
    // A held pack scope means the edits and the bump are not in the commit; recorded first, so abandon undoes what did commit.
    if (inClone !== null && heldScopes.includes(packScopeIn(inClone, pack.dir))) return abandon(heldWhy!, [], versionStaged, refused, heldNext);
    if (heldWhy !== null) warnings.push(heldWhy);
    const what = published ? "your pack edits and the version bump" : "the version bump";
    if (id.sha === null) return abandon(`rt could not tell which commit git made for ${what}`, [], versionStaged, refused, "Look over the commit, then run this again");
    const rode = await rodeIn(id.sha, snapshot.stdout.trim(), what, versionStaged, heldScopes);
    if (rode !== null) return rode;
    const push = await originGit(deps, ["push"], { cwd: pack.dir, push: true });
    if (push.code !== 0) return stop(`git push failed: ${push.stderr.trim()}`, versionStaged, true);
    return ran(`committed and pushed v${bumpAfter}`);
  });
  steps.push({ name: "commit-push", ...commitPush });
  if (stops(commitPush)) return finish();

  // Reached only when rebuild is true, or the installed pack lags the source
  // (the noOp return above already exited the other case) -- an update is
  // due unless a member's drifted source already matches its installed copy.
  const notInstalled = `${pack.name} is not installed on this Mac`;
  let packHeld = false;
  const updatePack = await tryStep(async () => {
    if (installedPackBefore === null) return skipped(notInstalled);
    if (orgOffRef !== null) return skipped(orgOffRef);
    if (!mine && installedPackBefore === packSourceVersion) return skipped("the installed copy already matches the source");
    const id = pluginId(pack);
    const floor = packInTree ? await readInTreeFloor(deps, inTreeRoot!, pack.dir) : readFloor(readFileOrNull, pack.dir);
    const admission = admit(floor, (deps.engine ?? runnableEngine)());
    if (!admission.ok) {
      packHeld = true;
      return skipped(heldCopy(pack.name, packSourceVersion, admission.floor));
    }
    const res = await deps.run(deps.claudeBin!, updateArgs(admission, id));
    if (res.code !== 0) return failed(`Updating ${id} failed: ${res.stderr.trim()}`);
    return ran(`updated ${id}`);
  });
  steps.push({ name: "update-pack", ...updatePack });
  if (stops(updatePack)) return finish();

  const verifyInstalled = await tryStep(async () => {
    if (installedPackBefore === null) return skipped(notInstalled);
    if (packHeld) return skipped("held for the app");
    if (orgOffRef !== null) return skipped(orgOffRef);
    const list = await listInstalled(deps);
    installedPackAfter = installedVersionFor(list, pluginId(pack));
    installedEngineAfter = installedVersionFor(list, pluginId(engine));
    const installable = orgClone !== null && orgRef !== null ? await readInTreeVersion(deps, orgClone, realRoot(pack.dir) ?? pack.dir, orgRef) : packSourceVersion;
    if (installedPackAfter !== installable) {
      return failed(`The installed copy is at ${installedPackAfter ?? "unknown"}, but the source is at ${installable}`);
    }
    return ran(`the installed copy matches the source at ${installable}`);
  });
  steps.push({ name: "verify-installed", ...verifyInstalled });
  if (stops(verifyInstalled)) return finish();

  await reapplyDisableModelInvocation();

  const cswapSweep = await tryStep(async () => {
    if (!existsSync(deps.cswapSessionsDir)) return skipped(`no cswap sessions folder at ${deps.cswapSessionsDir}`);
    const target = join(deps.configDir, "plugins");
    let flagged = 0;
    for (const entry of readdirSync(deps.cswapSessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pluginsPath = join(deps.cswapSessionsDir, entry.name, "plugins");
      if (!pathExists(pluginsPath)) continue;
      if (!isAlignedSymlink(pluginsPath, target)) {
        flagged++;
        warnings.push(`The ${entry.name} cswap account's plugins folder (${pluginsPath}) does not point at ${target}`);
      }
    }
    return ran(flagged === 0 ? "every cswap account links the current plugins" : `${flagged} cswap ${flagged === 1 ? "account links" : "accounts link"} another plugins folder`);
  });
  steps.push({ name: "cswap-sweep", ...cswapSweep });

  return finish();
}
