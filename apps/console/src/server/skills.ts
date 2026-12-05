import {
  realpath as fsRealpath,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Hono } from 'hono';
import { validator } from 'hono/validator';

import { pluginRootOf, pluginSkillDirs } from '../shared/pluginRoot';
import {
  basePathspec,
  baseScopesFor,
  mapDiffPaths,
  orgPathspec,
  orgScopeFor,
  rewriteDiffPaths,
  secretExcludes,
  secretPathspecs,
  toBaseCoordinate,
  toOrgCoordinate,
  type BaseScope,
} from './baseScopes';
import type { BlocksPayload } from './blocksPayload';
import { runGit as liveRunGit, type RunGit } from './git-bin';
import { GIT_LOG_FORMAT, parseGitLog, type GitCommit } from './gitLog';
import {
  runRt as liveRunRt,
  READ_TIMEOUT_MS,
  RtNotFoundError,
  WRITE_TIMEOUT_MS,
  type RunRt,
} from './rt-bin';
import { compileDiff, waitingForCompile } from './waiting';

interface SkillsPackRow {
  name: string;
  dir: string;
  layout: 'flat' | 'grouped';
  /** The team whose folder holds the pack; null for a plugin or base pack.
      Absent from an rt that predates the field. */
  team?: string | null;
  /** The org whose copy holds a team pack; null otherwise. Absent from an rt
      that predates the field. */
  org?: string | null;
}
interface SkillsPacksResponse {
  packs: SkillsPackRow[];
}

/** A pack no team owns is the mattstack plugin's own source, seen on its
    developer's machine, so only the dev app lists it. Deck sets the flavor;
    a process nobody labelled reads as prod. */
function devPacksOnlyInDev(payload: SkillsPacksResponse): SkillsPacksResponse {
  if (process.env.MATTSTACK_FLAVOR === 'dev') return payload;
  return { ...payload, packs: payload.packs.filter(p => p.team !== null) };
}

/** One value a prop keeps for the default pipeline. A prop no layer binds
    keeps its non-empty `default` as layer "default"; an add prop keeps one
    value per layer that adds to it. */
interface SkillsCompositionPropValue {
  boundTo: string;
  /** "default", "base:<pack>", "pack" or "override". */
  layer: string;
  fillSourcePath: string | null;
  fillVersion: string | null;
  registered: boolean | null;
  inlined: boolean | null;
  resolveError?: string;
  /** Set when the fill came from a base. */
  origin?: 'base';
  base?: string;
  baseVersion?: string | null;
}
/** `required` is a prop with no `default`. */
interface SkillsCompositionPropSpec {
  name: string;
  merge: 'add' | 'replace';
  contract: string | null;
  required: boolean;
  default: string | null;
}
interface SkillsCompositionProp extends SkillsCompositionPropSpec {
  values: SkillsCompositionPropValue[];
}
interface SkillsCompositionVerb {
  name: string;
  engine: string;
  engineRef: string | null;
  plugin: string | null;
  description: string;
  public: boolean;
  sourcePath: string | null;
  artifactPath: string;
  /** Keyed by block id; only blocks that declare a prop appear. */
  props: Record<string, SkillsCompositionProp[]>;
  /** The `{{include:<name>}}` attachments the compiler inlines, in source
      order. */
  includes: string[];
  engineError?: string;
  /** The pipeline a work verb runs, when its stub names one. */
  pipeline?: string;
}
/** A pipeline's own fill for a binder prop. rt states no origin for it, so
    the team pack owns it. */
interface SkillsCompositionBinderOverride {
  pipeline: string;
  boundTo: string;
  layer: string | null;
}
/** `ref` is a bindings key: `<plugin>:<block id>`, so a nested block's props
    sit on a binder of their own. */
interface SkillsCompositionBinder {
  ref: string;
  verb: string | null;
  kind: 'verb' | 'stage' | 'skill' | 'external';
  props: {
    name: string;
    /** "" when only pipeline overrides bind the prop. */
    boundTo: string;
    layer: string | null;
    /** Set when the fill came from a base. */
    origin?: 'base';
    base?: string;
    baseVersion?: string | null;
    /** Present only when a pipeline overrides the prop. */
    overrides?: SkillsCompositionBinderOverride[];
  }[];
  /** The console's own addition, on an `external` binder: the SKILL.md the
      app installed under that name, or null when none is installed. */
  skillFile?: string | null;
}
interface SkillsCompositionFill {
  binding: string;
  provides: string;
  sourcePath: string;
  registered: boolean;
  /** Set when the fill came from a base. Optional because an rt older than the field answers without it. */
  origin?: 'base';
  base?: string;
  baseVersion?: string | null;
}
/** One compile target: a roster verb or a stage, with where its template and
    its compiled artifact live. `placeholders[].line` counts the block file's
    frontmatter, so it opens the template at the right line. */
interface SkillsCompositionTarget {
  name: string;
  kind: 'verb' | 'stage';
  public: boolean;
  artifactPath: string;
  templatePath: string | null;
  /** A prop placeholder is `kind: "prop"` with `arg` `<block id>.<prop>`.
      `file` is the block file, relative to its plugin. */
  placeholders: {
    kind: string;
    arg: string | null;
    file: string;
    line: number;
  }[];
  /** The props the template's blocks declare, keyed by block id. */
  props: Record<string, SkillsCompositionPropSpec[]>;
  engineError: string | null;
  /** A stage copy's own stage and the pipeline it was compiled for; absent
      on every other target. */
  engine?: string;
  pipeline?: string;
}
interface SkillsCompositionResponse {
  pack: string;
  packDir: string;
  verbs: SkillsCompositionVerb[];
  fills: SkillsCompositionFill[];
  binders: SkillsCompositionBinder[];
  /** Work type -> its ordered stage refs. The payload's only record of
      execution order: `binders[].kind` says a ref IS a stage, never where it
      runs. Optional because an rt older than the field answers without it,
      and the client has to be able to tell that apart from a pack with no
      pipelines. */
  pipelines?: Record<string, string[]>;
  /** Every compile target, stages included. Optional because an rt older than
      the field answers without it. */
  targets?: SkillsCompositionTarget[];
  /** The manifest's absolute path on disk, or `null` for a rosterless pack.
      Optional because an rt older than this field answers without it --
      absent and null both mean "no path to show," and neither is a path a
      caller may fabricate. */
  manifestPath?: string | null;
  /** The base this pack extends, or null for a pack that extends none. Optional because an rt older than the field answers without it. */
  extends?: { name: string; version: string | null } | null;
}

interface SkillsCheckVerbRow {
  name: string;
  status: 'in-sync' | 'stale' | 'never-compiled';
  staleFiles: string[];
  orphanFiles: string[];
  /** Optional because an rt older than the field answers without it. */
  staleBecause?: SkillsDriftCause[];
}
/** Installed-plugin-cache comparison. Optional because an rt older than the
    field answers without it; null when rt could not derive it (no marketplace
    registration, or a fixture-mode run with no plugin list). */
interface SkillsCheckInstalled {
  plugin: string;
  marketplace: string;
  version: string | null;
  sourceVersion: string;
  status: 'current' | 'lagging' | 'missing';
}
/** One attachment file set the pack vendors, from its own plugin or a base. */
interface SkillsCheckAttachmentRow {
  name: string;
  base: string | null;
  status: 'in-sync' | 'stale' | 'never-compiled' | 'orphaned';
  staleFiles: string[];
  orphanFiles: string[];
  /** Set on a base reference skill's public entry, which shares its name with the copy. */
  side?: 'skills';
}
interface SkillsCheckResponse {
  pack: string;
  packDir: string;
  verbs: SkillsCheckVerbRow[];
  installed?: SkillsCheckInstalled | null;
  /** Optional because an rt older than the field answers without it. */
  attachments?: SkillsCheckAttachmentRow[];
  baseErrors?: string[];
  /** Compiled stage copies no pipeline needs any more. rt sends it only when non-empty. */
  staleCopies?: string[];
  /** Pipeline overrides materialize ignored because a later layer's stage list dropped their stage. rt sends it only when non-empty. */
  droppedOverrides?: SkillsCheckDroppedOverride[];
}
interface SkillsCheckDroppedOverride {
  /** `<pipeline>/<engine ref> <prop>`, as materialize writes it. */
  key: string;
  layer: string;
}

/** `rt skills sync --pack <x> --json`, passed through verbatim. Exit 1 with
    a parseable payload is rt ANSWERING (a refusal or failed step the report
    itself describes), never a transport error; `ok` is the verdict. The
    pre-chain refusal shape `{ ok: false, error }` rides the same channel. */
interface SkillsSyncStep {
  name: string;
  status: 'ran' | 'skipped' | 'refused' | 'failed';
  detail: string;
}
interface SkillsSyncReport {
  ok: boolean;
  pack?: string;
  error?: string;
  steps?: SkillsSyncStep[];
  versions?: {
    engine: { before: string | null; after: string | null };
    pack: {
      source: string;
      installedBefore: string | null;
      installedAfter: string | null;
    };
  };
  warnings?: string[];
  restartNeeded?: boolean;
}

interface SkillsSurfaceRow {
  name: string;
  kind: 'compiled' | 'hand-authored' | 'missing';
  status: 'public' | 'internal';
  /** Names the base a base-owned row came from. Optional because an rt older than the field answers without it. */
  base?: string;
  /** Set on a base fill, which cannot be switched on. Optional because an rt older than the field answers without it. */
  fill?: true;
  /** The base pack's own file for a row copied from one. Optional because an rt older than the field answers without it. */
  basePath?: string;
  /** The row's SKILL.md. Optional because an rt older than the field answers without it. */
  path?: string;
  /** Absent on a row that cannot have model invocation disabled. */
  disableModelInvocation?: 'on' | 'off' | 'locked';
}
interface SkillsSurfaceResponse {
  pack: string;
  packDir: string;
  rows: SkillsSurfaceRow[];
}

/** One `rt skills surface set <name...> --public|--internal` invocation and
    what it did. `ok: false` on the direction that failed; a direction never
    attempted (the sequence stopped before it) has no entry at all. */
interface SkillsSurfaceApplyStep {
  direction: 'public' | 'internal';
  names: string[];
  ok: boolean;
  error?: string;
}

interface SkillsSurfaceApplyResponse {
  pack: string;
  /** In attempt order -- at most two entries, since a delta is bounded to
      one `--public` call and one `--internal` call. */
  steps: SkillsSurfaceApplyStep[];
  /** Re-read from disk after the attempt, whatever it landed at -- the
      honest partial-failure answer. Null ONLY when that re-read itself
      could not be parsed: never backfilled with the pre-write roster this
      route validated against, which would dress stale data as current
      truth. `reReadError` carries why when this is null. */
  rows: SkillsSurfaceRow[] | null;
  reReadError?: string;
}

interface SkillsCompilePreviewResponse {
  content: string;
}

type SkillsDriftCause =
  | 'frontmatter'
  | 'source'
  | 'fill'
  | 'include'
  | 'structure'
  | 'vendored'
  | 'team';

interface SkillsAnatomySource {
  ref: string;
  path: string;
  version: string;
  builtVersion: string | null;
  lines: number;
  /** Set when the source came from a base. Optional because an rt older than the field answers without it. */
  origin?: 'base';
  base?: string;
  baseVersion?: string | null;
}
interface SkillsAnatomyTarget {
  skill: string;
  path: string;
  lines: number | null;
}
/** Line ranges are 1-based and inclusive. A prop part's `name` is
    `<block id>.<prop>`; an add prop has one part per value. */
interface SkillsAnatomyPart {
  kind: 'text' | 'block' | 'include' | 'prop' | 'section';
  name: string | null;
  templateLines: [number, number] | null;
  renderedLines: [number, number] | null;
  mode: 'inline' | 'reference' | null;
  source: SkillsAnatomySource | null;
  target: SkillsAnatomyTarget | null;
  changed: boolean;
}
interface SkillsAnatomyResponse {
  pack: string;
  skill: string;
  kind: 'verb' | 'stage';
  public: boolean;
  description: string | null;
  template: SkillsAnatomySource;
  /** A husk pack commits only the husk at `path`; `text` is the full skill
      compiled from the working tree. */
  rendered: {
    path: string;
    exists: boolean;
    lines: number;
    husk?: true;
    text?: string;
  };
  status: 'in-sync' | 'stale' | 'never-compiled';
  staleBecause: SkillsDriftCause[];
  parts: SkillsAnatomyPart[];
  links: { path: string; line: number }[];
}

interface SkillsSourceResponse {
  path: string;
  content: string;
  lines: number;
  /** For a SKILL.md, the other Markdown files beside it: a fill can keep
      its text in those and leave SKILL.md as frontmatter alone. */
  companions?: { path: string; content: string }[];
}

/** `from` is set only on a rename or copy, naming where the file came from. */
interface SkillsPendingFile {
  path: string;
  status: string;
  from?: string;
}
/** `hash` is git's blob id for what is on disk at `path`, null once it is gone. */
interface SkillsChangedFile extends SkillsPendingFile {
  hash: string | null;
}
/** `engineRef` is the bindings key, `<plugin>:<block id>`. rt froze the
    envelope, so `slot` is the prop's name. */
interface SkillsBindingChange {
  engineRef: string;
  slot: string;
  from: string | null;
  to: string | null;
  /** The pipeline whose override changed; absent for a default change. */
  pipeline?: string;
}
interface SkillsSurfaceChange {
  skill: string;
  from: 'public' | 'internal';
  to: 'public' | 'internal';
}
/** `signature` covers the in-scope files, their content and the binding and
    surface changes; a sync or discard sent with it refuses once the pack
    no longer matches. */
interface SkillsChangesResponse {
  pack: string;
  packDir: string;
  dirty: boolean;
  files: SkillsChangedFile[];
  outsideScope: SkillsPendingFile[];
  bindings: SkillsBindingChange[];
  surface: SkillsSurfaceChange[];
  signature: string;
  /** Set when the org copy is on a trial branch: a sync installs on this Mac only. */
  trialBranch?: string;
}
/** The part of `rt team status --json` that says whether the org copy is on
    a trial branch; a Mac with no team answers `mode: "solo"` and none of it. */
interface TeamStatusTrial {
  branch?: string | null;
  dataBranch?: string;
  trial?: boolean;
}
/** A team pack's trial branch and the data branch it is not on; null off a trial. */
type PackTrial = { branch: string; dataBranch: string } | null;
interface SkillsDiscardResponse {
  pack: string;
  packDir: string;
  discarded: SkillsPendingFile[];
}

/**
 * What is true of this machine right now, as opposed to what the log says.
 * `null` for a fact this request failed to measure -- unmeasured and clean
 * are different answers, and collapsing them would report a dirty tree as a
 * clean one whenever `git status` fell over.
 */
interface SkillsRuntimeFacts {
  /** Paths `git status` reported as changed within `scope`, relative to the
      REPOSITORY ROOT (the same frame `--name-only` uses), capped. A path in
      an org base pack is named `base:<name>/<path>`, any other path in the
      org folder `org:<path>`. Null when status did not answer. */
  dirtyFiles: string[] | null;
  /** True when `dirtyFiles` was cut to the cap. */
  moreDirtyFiles: boolean;
  /** The version the pack's own `.claude-plugin/plugin.json` declares --
      what an install of this pack registers. Null when the pack carries no
      such manifest, or it does not parse. */
  packVersion: string | null;
}

interface SkillsHistoryResponse {
  pack: string;
  packDir: string;
  /** The pack is a SUBDIRECTORY of its repo, not the repo -- for the live
      demo pack, `packDir` sits three levels under this root. Reported
      so a reader can see what the history was actually taken over. */
  repoRoot: string;
  /** The pathspec the log was scoped to, relative to `packDir`; a block's
      files, space-separated, when the request named them. */
  scope: string;
  /** The `:(top,literal)` pathspecs added after `scope`: the org folder
      beside the pack's `teams` folder for the whole-pack view, else the org
      base fill folders the verb binds. Absent when there are none. */
  basePathspecs?: string[];
  verb: string | null;
  /** The bound actually applied, which is the requested one clamped. */
  limit: number;
  /** True when the repo holds more history than `limit` returned. */
  truncated: boolean;
  commits: (GitCommit & { versionOnly: boolean })[];
  /** Deliberately a SEPARATE object rather than extra rows in `commits`:
      these are momentary and true only of this machine, and the surface
      renders them as their own region for that reason. */
  runtime: SkillsRuntimeFacts;
}

interface SkillsDiffResponse {
  pack: string;
  packDir: string;
  repoRoot: string;
  /** The pathspec the diff was taken over, relative to `packDir`. Whole-pack:
      a verb's prop fills live under `attachments/`, outside its own
      `skills/<verb>/`, so scoping to the verb would drop exactly the hunks a
      seam can attribute. */
  scope: string;
  from: string;
  to: string;
  /** True when the diff, or the base diff, was cut at the shared byte
      bound. */
  truncated: boolean;
  /** Unified diff text, verbatim, with paths relative to `packDir`. */
  diff: string;
  /** The same range outside the pack: for a pack in an org clone, the whole
      org folder beside its `teams` folder, its secret folders left out;
      otherwise the org base fill folders the pack's verbs bind. A base pack
      path reads `base:<name>/<path inside the base pack>`, any other org
      path `org:<path>`. Absent when there is nothing outside the pack. */
  baseDiff?: string;
  /** The pathspecs `baseDiff` was taken over; absent with it. */
  basePathspecs?: string[];
  /** Changed files in the org's secret folders, `org:<path>`, named and
      never diffed. Absent when none changed. */
  hiddenFiles?: string[];
  /** Each hidden file's change, by path. Apart from `hiddenFiles` so a page
      loaded before either side changed still reads the paths. */
  hiddenStatus?: Record<string, HiddenFile['status']>;
}

export interface HiddenFile {
  path: string;
  status: 'added' | 'deleted' | 'modified';
}

const HIDDEN_STATUS: Record<string, HiddenFile['status']> = {
  A: 'added',
  D: 'deleted',
};

/** `diff --name-status --no-renames -z` output: a status letter, then its
    path, each NUL-ended. */
function hiddenOfNameStatus(stdout: string): HiddenFile[] {
  const fields = stdout.split('\0');
  const files: HiddenFile[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [code, path] = [fields[i]!, fields[i + 1]!];
    if (!code || !path) continue;
    files.push({ path, status: HIDDEN_STATUS[code[0]!] ?? 'modified' });
  }
  return files;
}

const historyQuery = validator(
  'query',
  (
    value
  ): { pack?: string; verb?: string; limit?: string; path?: string[] } => {
    const v = value as {
      pack?: unknown;
      verb?: unknown;
      limit?: unknown;
      path?: unknown;
    };
    const paths = typeof v?.path === 'string' ? [v.path] : v?.path;
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      verb: typeof v?.verb === 'string' ? v.verb : undefined,
      limit: typeof v?.limit === 'string' ? v.limit : undefined,
      path: Array.isArray(paths)
        ? paths.filter((p): p is string => typeof p === 'string')
        : undefined,
    };
  }
);

const diffQuery = validator(
  'query',
  (value): { pack?: string; from?: string; to?: string } => {
    const v = value as { pack?: unknown; from?: unknown; to?: unknown };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      from: typeof v?.from === 'string' ? v.from : undefined,
      to: typeof v?.to === 'string' ? v.to : undefined,
    };
  }
);

/** The verb reaches git as a pathspec, so it is checked against the shape rt
    gives a verb rather than escaped: this rejects `../`, an absolute path,
    and a leading `:` (which would make it one of git's magic pathspecs). */
const VERB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A block file reaches git as a literal pathspec relative to the pack, so
    it is held to plain segments: no `..`, no leading `/` or `:`. */
const PACK_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const isPackPath = (path: string) =>
  PACK_PATH.test(path) && !path.split('/').some(segment => segment === '..');

/** A commit reaches git as a revision, where a branch name, `HEAD@{1}` and
    `..` all mean something. Only an object name gets through, so the only
    revisions this route can name are ones the history route listed. */
const COMMIT_SHA = /^[0-9a-f]{7,40}$/;
/** The diff route's `to` for the working tree, against `from=HEAD`. */
const WORKING_TREE = 'working';
/** New files a working-tree diff lists, at most. */
const MAX_UNTRACKED = 200;

/** The pack's new files as diffs against nothing: `git diff` skips a file
    git does not track yet, and a sync adds it all the same. */
async function untrackedDiff(runGit: RunGit, packDir: string): Promise<string> {
  return newFileDiffs(
    runGit,
    packDir,
    await untrackedPaths(runGit, packDir, ['.'])
  );
}

/** Untracked files under `pathspecs`, relative to the cwd, or to the repo
    top with `fullName`; none when git fails. */
async function untrackedPaths(
  runGit: RunGit,
  cwd: string,
  pathspecs: string[],
  fullName = false
): Promise<string[]> {
  const listed = await runGit([
    '-C',
    cwd,
    'ls-files',
    '--others',
    '--exclude-standard',
    ...(fullName ? ['--full-name'] : []),
    '-z',
    '--',
    ...pathspecs,
  ]);
  if (listed.code !== 0) return [];
  return listed.stdout.split('\0').filter(Boolean).slice(0, MAX_UNTRACKED);
}

async function newFileDiffs(
  runGit: RunGit,
  cwd: string,
  paths: string[],
  quotePathOff = false
): Promise<string> {
  // One at a time, and no further once the diff is past what the page shows.
  let out = '';
  for (const path of paths) {
    const result = await runGit([
      '-C',
      cwd,
      ...(quotePathOff ? ['-c', 'core.quotePath=false'] : []),
      'diff',
      '--no-color',
      '--no-index',
      '--',
      '/dev/null',
      path,
    ]);
    // `--no-index` exits 1 when the two sides differ, which a new file always does.
    if (result.code <= 1) out += result.stdout;
    if (out.length > MAX_DIFF_BYTES) break;
  }
  return out;
}

/** The title rt's CLI gives a failure it did not expect. */
const RT_UNEXPECTED = 'rt hit an unexpected error';

const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 100;

/** A cold classify diffs every listed commit; the history waits on it, so it
    gets far less than a read before every commit reads as a real change. */
export const CLASSIFY_TIMEOUT_MS = 10_000;

/** A restamp of a large pack rewrites every compiled verb at once, so a diff
    across two of them is genuinely big; past this it is cut and says so
    rather than streaming megabytes into a drawer. */
const MAX_DIFF_BYTES = 400_000;

/** The dirty list is a signal, not an inventory -- past this the count is
    what matters and the surface says there are more. */
const MAX_DIRTY_FILES = 20;

const PLUGIN_MANIFEST = '.claude-plugin/plugin.json';

/** An unbounded `git log` is a hot endpoint waiting to happen, so there is no
    way to ask for one: an absent, unparseable or oversized limit lands on a
    bound rather than an error, and the payload reports what was applied. */
function clampLimit(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_HISTORY_LIMIT;
  return Math.min(Math.floor(parsed), MAX_HISTORY_LIMIT);
}

/**
 * `git status --porcelain` C-quotes a path that carries a space, a quote or a
 * non-ASCII byte, and leaves every other path bare. Unquoted here so the list
 * holds the same names `--name-only` prints; left quoted, such a path could
 * never match anything a reader is looking at.
 */
function unquoteStatusPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const body = raw.slice(1, -1);
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] !== '\\') {
      out += body[i];
      continue;
    }
    const next = body[i + 1];
    // Octal is how git writes a non-ASCII byte; it emits three digits, and
    // the bytes of one UTF-8 character arrive as consecutive escapes, so
    // decoding them one at a time and letting them concatenate is correct
    // only because the result is re-read as UTF-8 below.
    if (next >= '0' && next <= '7') {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    const simple: Record<string, string> = {
      n: '\n',
      t: '\t',
      r: '\r',
      '"': '"',
      '\\': '\\',
    };
    out += simple[next] ?? next;
    i += 1;
  }
  // The octal escapes above produced raw BYTES as char codes; this is what
  // turns a multi-byte sequence back into the character it spells.
  return new TextDecoder().decode(Uint8Array.from(out, c => c.charCodeAt(0)));
}

/**
 * Paths out of `git status --porcelain`, which prints `XY <path>` and, for a
 * rename, `XY <orig> -> <new>`. The new name is the one that matches a
 * `--name-only` path and a seam's source, so a rename reports as its
 * destination.
 */
function parseGitStatus(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split('\n')) {
    if (line.length < 4) continue;
    const entry = line.slice(3);
    // Only a rename or a copy carries the arrow. Splitting on it regardless
    // would truncate a file whose own name contains ` -> `, which git quotes
    // but does not escape.
    const renamed = line[0] === 'R' || line[0] === 'C';
    const arrow = renamed ? entry.lastIndexOf(' -> ') : -1;
    paths.push(
      unquoteStatusPath(arrow === -1 ? entry : entry.slice(arrow + 4))
    );
  }
  return paths;
}

/** Cut at a line boundary, so the tail of a truncated diff is never half a
    hunk header that a parser would then read as a real one. */
function boundDiff(
  stdout: string,
  max: number = MAX_DIFF_BYTES
): { diff: string; truncated: boolean } {
  if (stdout.length <= max) return { diff: stdout, truncated: false };
  const cut = max > 0 ? stdout.lastIndexOf('\n', max - 1) : -1;
  return { diff: stdout.slice(0, cut + 1), truncated: true };
}

function findPackDir(payload: unknown, pack: string): string | null {
  const packs = (payload as SkillsPacksResponse | undefined)?.packs;
  if (!Array.isArray(packs)) return null;
  const row = packs.find(p => p?.name === pack);
  return typeof row?.dir === 'string' && row.dir.length > 0 ? row.dir : null;
}

type RtRunResult = { code: number; stdout: string; stderr: string };

type RtFailureEnvelope = { error?: { code?: string; message?: string } };

/**
 * `rt skills check`/`compile` set exit 1 for the NORMAL case this surface
 * exists to show (drift, lint errors) as well as for every usage error --
 * the exit code alone can't tell those apart. A parseable JSON payload on
 * stdout is what actually distinguishes "rt answered" from "rt refused."
 */
function parseJsonPayload(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** The one filesystem read on this surface, injected the same way `runRt`
    and `runGit` are so the routes stay testable without touching a real
    pack. Only ever handed a path built from a server-resolved `packDir`. */
export type ReadPackFile = (path: string) => Promise<string>;

const liveReadPackFile: ReadPackFile = path => readFile(path, 'utf8');

const packQuery = validator('query', (value): { pack?: string } => {
  const v = value as { pack?: unknown };
  return { pack: typeof v?.pack === 'string' ? v.pack : undefined };
});

/** A malformed `toPublic`/`toInternal` (missing, or not an array of
    strings) comes back `undefined` rather than coerced -- the route treats
    that as a 400, never as an empty delta that would silently no-op. */
function stringArray(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every(v => typeof v === 'string')
    ? (value as string[])
    : undefined;
}

const surfaceApplyBody = validator(
  'json',
  (value): { pack?: string; toPublic?: string[]; toInternal?: string[] } => {
    const v = value as {
      pack?: unknown;
      toPublic?: unknown;
      toInternal?: unknown;
    };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      toPublic: stringArray(v?.toPublic),
      toInternal: stringArray(v?.toInternal),
    };
  }
);

const SIGNATURE = /^[0-9a-f]{64}$/;

/** A non-string `expect` reads as the empty string, so it fails the
    signature check rather than reading as "not sent". */
function expectOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : '';
}

const BAD_EXPECT =
  'expect must be the signature the changes read printed (64 hex characters)';

const syncBody = validator(
  'json',
  (value): { pack?: string; commitPending?: boolean; expect?: string } => {
    const v = value as {
      pack?: unknown;
      commitPending?: unknown;
      expect?: unknown;
    };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      commitPending: v?.commitPending === true ? true : undefined,
      expect: expectOf(v?.expect),
    };
  }
);

const compileBody = validator('json', (value): { pack?: string } => {
  const v = value as { pack?: unknown };
  return { pack: typeof v?.pack === 'string' ? v.pack : undefined };
});

/** `rt skills compile --json`: what it wrote, and each verb that failed. */
interface SkillsCompileReport {
  pack: string;
  written: boolean;
  verbs: { name: string; status: string; errors?: string[] }[];
}

const discardBody = validator(
  'json',
  (value): { pack?: string; expect?: string } => {
    const v = value as { pack?: unknown; expect?: unknown };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      expect: expectOf(v?.expect),
    };
  }
);

/** Both strings reach rt's argv, so the route checks them against `VERB_NAME`. */
const disableModelInvocationBody = validator(
  'json',
  (value): { pack?: string; name?: string; on?: boolean } => {
    const v = value as { pack?: unknown; name?: unknown; on?: unknown };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      name: typeof v?.name === 'string' ? v.name : undefined,
      on: typeof v?.on === 'boolean' ? v.on : undefined,
    };
  }
);

/** `rt skills disable-model-invocation set --json`: the choice is saved
    whenever this answers; `applied` says whether the installed copy took it.
    A refusal saves nothing and carries `error`. */
type SkillsDisableModelInvocationReport =
  | { names: string[]; on: boolean; applied: boolean; warnings: string[] }
  | { ok: false; error: string };

/** A skill name as rt and the apps spell it; a board skill carries its app's prefix, as in `board:respond`. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/** Both reach rt's argv, so a value shaped like a flag never passes. */
const skillQuery = validator('query', (value, c) => {
  const v = value as { pack?: unknown; skill?: unknown };
  const pack = typeof v?.pack === 'string' ? v.pack : undefined;
  const skill = typeof v?.skill === 'string' ? v.skill : undefined;
  if (pack && !VERB_NAME.test(pack)) {
    return c.json({ error: `invalid pack name: ${pack}` }, 400);
  }
  if (skill && !SKILL_NAME.test(skill)) {
    return c.json({ error: `invalid skill name: ${skill}` }, 400);
  }
  return { pack, skill };
});

const sourceQuery = validator(
  'query',
  (value): { pack?: string; path?: string } => {
    const v = value as { pack?: unknown; path?: unknown };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      path: typeof v?.path === 'string' ? v.path : undefined,
    };
  }
);

const MAX_SOURCE_BYTES = 1_048_576;

/** Parity with rt's own file line count (`fileLineCount` in
    `commands/skills.ts`), which anatomy's line ranges are measured against:
    a trailing newline ends the last line rather than starting another. */
function fileLineCount(text: string): number {
  if (text === '') return 0;
  const count = text.split('\n').length;
  return text.endsWith('\n') ? count - 1 : count;
}

const compileQuery = validator(
  'query',
  (value): { pack?: string; verb?: string } => {
    const v = value as { pack?: unknown; verb?: unknown };
    return {
      pack: typeof v?.pack === 'string' ? v.pack : undefined,
      verb: typeof v?.verb === 'string' ? v.verb : undefined,
    };
  }
);

/** A Wiring page load fetches four routes for one pack at once -- four
    `claude` subprocesses inside four `rt` subprocesses. Scoped inside
    `mountSkills` so every mounted app gets its own cache lifetime rather
    than sharing one across unrelated app instances (tests included). */
const CACHE_TTL_MS = 5_000;

const WRITE = { timeoutMs: WRITE_TIMEOUT_MS };

/** Bun drops a request idle past 10s; a write's stays open as long as its
    spawn may run, and a little longer to answer. The window counts from
    this call, so a route arms it again before each spawn: armed once, a
    read and two writes would outlast it. */
function holdOpenForWrite(env: unknown, request: Request): void {
  holdOpen(env, request, WRITE_TIMEOUT_MS);
}

/** Bun's 10s idle drop reaches the browser as the proxy's HTML 502, which
    the page cannot parse; a read stays open past its own spawn timeout so
    the route answers with its JSON error instead. */
function holdOpenForRead(env: unknown, request: Request): void {
  holdOpen(env, request, READ_TIMEOUT_MS);
}

function holdOpen(env: unknown, request: Request, spawnMs: number): void {
  (
    env as { timeout?: (request: Request, seconds: number) => void } | undefined
  )?.timeout?.(request, spawnMs / 1000 + 10);
}

/** An app-owned skill's installed name: `<app>:<skill>`, no path in it. */
const APP_SKILL_REF = /^[\w-]+:[\w-]+$/;

/** The skills folder Claude Code loads installed skills from. */
function installedSkillsDir(): string {
  return join(
    process.env.CLAUDE_CONFIG_DIR ||
      join(process.env.HOME ?? homedir(), '.claude'),
    'skills'
  );
}

/**
 * `runRt` defaults to the real, Bun-backed spawner; tests inject a fake with
 * no `Bun` global involved. The return type is left inferred -- annotating
 * it `Hono` erases the chained route types and `AppType` loses this surface.
 */
export function mountSkills(
  app: Hono,
  runRt: RunRt = liveRunRt,
  runGit: RunGit = liveRunGit,
  readPackFile: ReadPackFile = liveReadPackFile,
  realpath: (path: string) => Promise<string> = path => fsRealpath(path),
  skillsDir: () => string = installedSkillsDir
) {
  /** `at` is null while the spawn is in flight. */
  type CacheEntry = { at: number | null; result: Promise<RtRunResult> };
  const cache = new Map<string, CacheEntry>();

  /** Where an app installed a skill the pack fills (`board:review`), by the
      name rt reports for it; never a name from the request. */
  const appSkillDir = (ref: string) =>
    APP_SKILL_REF.test(ref) ? join(skillsDir(), ref) : null;

  async function installedSkillFile(ref: string): Promise<string | null> {
    const dir = appSkillDir(ref);
    if (!dir) return null;
    const file = join(dir, 'SKILL.md');
    return realpath(file).then(
      () => file,
      () => null
    );
  }

  /** `runRt` for a write route: every spawn, read or write, first holds the
      request open for as long as a write may run. */
  const heldOpen =
    (env: unknown, request: Request): RunRt =>
    (argv, opts) => {
      holdOpenForWrite(env, request);
      return runRt(argv, opts);
    };

  /** The pack's registered version, or null. Never throws: a pack with no
      plugin manifest is a pack whose version nothing states, which the
      surface renders as such -- it is not a reason to fail the timeline. */
  async function packVersionOf(packDir: string): Promise<string | null> {
    try {
      const raw = await readPackFile(join(packDir, PLUGIN_MANIFEST));
      const version = (JSON.parse(raw) as { version?: unknown }).version;
      return typeof version === 'string' && version.length > 0 ? version : null;
    } catch {
      return null;
    }
  }

  /** The shas rt reads as only moving version stamps. Never throws: a
      classifier that cannot answer leaves every commit a real change. */
  async function versionOnlyOf(
    repoRoot: string,
    shas: string[]
  ): Promise<Set<string>> {
    if (shas.length === 0) return new Set();
    try {
      const { code, stdout } = await runRt(
        [
          'skills',
          'history-classify',
          '--repo-dir',
          repoRoot,
          ...shas.flatMap(sha => ['--sha', sha]),
          '--json',
        ],
        { timeoutMs: CLASSIFY_TIMEOUT_MS }
      );
      if (code !== 0) return new Set();
      const listed = (
        parseJsonPayload(stdout) as { versionOnly?: unknown } | undefined
      )?.versionOnly;
      if (!Array.isArray(listed)) return new Set();
      return new Set(listed.filter((s): s is string => typeof s === 'string'));
    } catch {
      return new Set();
    }
  }

  /** Null when status did not answer -- see `SkillsRuntimeFacts.dirtyFiles`. */
  async function dirtyFilesIn(
    packDir: string,
    scopes: string[]
  ): Promise<string[] | null> {
    const status = await runGit([
      '-C',
      packDir,
      'status',
      '--porcelain',
      '--',
      ...scopes,
    ]);
    return status.code === 0 ? parseGitStatus(status.stdout) : null;
  }

  /** The org base fill folders `verb` (every verb, for null) binds outside
      the pack. A composition rt cannot give is no base scopes, never a
      failed route: the pack's own history still answers. */
  async function baseScopesOf(
    pack: string,
    packDir: string,
    verb: string | null,
    repoRoot: string
  ): Promise<BaseScope[]> {
    try {
      const { stdout } = await cachedRun([
        'skills',
        'composition',
        '--pack',
        pack,
        '--json',
      ]);
      const payload = parseJsonPayload(stdout) as
        Partial<SkillsCompositionResponse> | undefined;
      if (!Array.isArray(payload?.verbs)) return [];
      return await baseScopesFor(
        { packDir, verbs: payload.verbs },
        verb,
        repoRoot,
        realpath
      );
    } catch {
      return [];
    }
  }

  /** Concurrent identical reads share one spawn: the rail and the page ask
      for the same composition at once, and every extra rt competes for the
      same CPU on a cold load. A read in flight is shared however long it
      runs; only a settled one with output is served from cache. */
  function cachedRun(argv: string[]): Promise<RtRunResult> {
    const key = JSON.stringify(argv);
    const hit = cache.get(key);
    if (hit && (hit.at === null || Date.now() - hit.at < CACHE_TTL_MS))
      return hit.result;
    const entry: CacheEntry = { at: null, result: runRt(argv) };
    cache.set(key, entry);
    const forget = () => {
      if (cache.get(key) === entry) cache.delete(key);
    };
    entry.result.then(result => {
      if (result.stdout.trim()) entry.at = Date.now();
      else forget();
    }, forget);
    return entry.result;
  }

  /** Every cached read whose argv names this pack: a write to the pack makes
      composition, check, compile and anatomy answers stale together. */
  function dropCachedReads(pack: string): void {
    for (const key of cache.keys()) {
      let argv: unknown;
      try {
        argv = JSON.parse(key);
      } catch {
        continue;
      }
      if (Array.isArray(argv) && argv.includes(pack)) cache.delete(key);
    }
  }

  app.use('/api/skills/*', async (c, next) => {
    holdOpenForRead(c.env, c.req.raw);
    await next();
  });

  return app
    .get('/api/skills/packs', async c => {
      try {
        const { stdout, stderr } = await cachedRun([
          'skills',
          'packs',
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(devPacksOnlyInDev(payload as SkillsPacksResponse), 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/composition', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        const { stdout, stderr } = await cachedRun([
          'skills',
          'composition',
          '--pack',
          pack,
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        const composition = payload as SkillsCompositionResponse;
        const binders = await Promise.all(
          (composition.binders ?? []).map(async binder =>
            binder.kind === 'external'
              ? { ...binder, skillFile: await installedSkillFile(binder.ref) }
              : binder
          )
        );
        return c.json({ ...composition, binders }, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/check', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        const { stdout, stderr } = await cachedRun([
          'skills',
          'check',
          '--pack',
          pack,
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsCheckResponse, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .post('/api/skills/sync', syncBody, async c => {
      const { pack, commitPending, expect } = c.req.valid('json');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      // Committing pending edits is only ever done against the list a
      // person was shown, so it never runs without that list's signature.
      if (
        (commitPending || expect !== undefined) &&
        !SIGNATURE.test(expect ?? '')
      ) {
        return c.json({ error: BAD_EXPECT }, 400);
      }
      const rt = heldOpen(c.env, c.req.raw);
      try {
        // Never `cachedRun`: sync mutates checkouts and installed caches, and
        // every click must reach the real chain, not a memoized report.
        // Swept whatever the outcome: a chain that stopped at recheck, or was
        // killed, has still pulled, bumped, and compiled.
        const { stdout, stderr } = await rt(
          [
            'skills',
            'sync',
            '--pack',
            pack,
            '--json',
            ...(commitPending ? ['--commit-pending'] : []),
            ...(expect !== undefined ? ['--expect', expect] : []),
          ],
          WRITE
        ).finally(() => dropCachedReads(pack));
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsSyncReport, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/surface', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        const { stdout, stderr } = await cachedRun([
          'skills',
          'surface',
          'list',
          '--pack',
          pack,
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsSurfaceResponse, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .post('/api/skills/surface/apply', surfaceApplyBody, async c => {
      const { pack, toPublic, toInternal } = c.req.valid('json');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      if (toPublic === undefined || toInternal === undefined) {
        return c.json(
          { error: 'toPublic and toInternal must be arrays of strings' },
          400
        );
      }
      if (toPublic.length === 0 && toInternal.length === 0) {
        return c.json({ error: 'delta is empty' }, 400);
      }

      const allNames = [...toPublic, ...toInternal];
      for (const name of allNames) {
        if (!VERB_NAME.test(name)) {
          return c.json({ error: `invalid name: ${name}` }, 400);
        }
      }
      const publicSet = new Set(toPublic);
      const bothDirections = toInternal.find(name => publicSet.has(name));
      if (bothDirections) {
        return c.json(
          { error: `"${bothDirections}" is staged in both directions` },
          400
        );
      }

      const rt = heldOpen(c.env, c.req.raw);
      try {
        // Never `cachedRun` here: this is about to write, so the roster it
        // validates against -- and the roster it reports back -- must be
        // what is really on disk right now, not up to CACHE_TTL_MS stale.
        const before = await rt([
          'skills',
          'surface',
          'list',
          '--pack',
          pack,
          '--json',
        ]);
        const beforePayload = parseJsonPayload(before.stdout);
        if (beforePayload === undefined) {
          return c.json(
            { error: before.stderr.trim() || 'rt produced no output' },
            502
          );
        }
        const roster = beforePayload as SkillsSurfaceResponse;
        const known = new Set(roster.rows.map(row => row.name));
        // Checked against the roster BEFORE any name reaches an argv -- an
        // unknown name is rejected here, never handed to a spawn.
        const unknown = allNames.find(name => !known.has(name));
        if (unknown) {
          return c.json(
            { error: `"${unknown}" is not in ${pack}'s surface roster` },
            400
          );
        }

        const plan: { direction: 'public' | 'internal'; names: string[] }[] =
          [];
        if (toPublic.length > 0)
          plan.push({ direction: 'public', names: toPublic });
        if (toInternal.length > 0)
          plan.push({ direction: 'internal', names: toInternal });

        // Sequential, never concurrent: both directions write surface.jsonc
        // and run git in the same pack directory. Stops at the first
        // failure so a partial result is reported honestly rather than
        // papered over by a second write racing the first.
        //
        // REQUIRES an rt whose `skills surface set` accepts more than one
        // name in a single call -- feat/skills-json `7c4b02c` or later. On
        // an older rt (single-name `set` only), a step with >1 name exits
        // non-zero with a usage error; `ok` below goes false and that step's
        // `error` carries rt's own message. It never partially applies and
        // never reports success against an rt that cannot do this.
        // `surface set` runs a full pack recompile, so it changes far more than
        // the roster: composition (a verb's public flag), check (drift), and
        // compile all read the pack too, and every one of them is cached in
        // this same map under an argv that names the pack. Dropping only the
        // `surface list` key would leave those answering pre-write for the rest
        // of the TTL. Invalidate every entry whose argv carries this pack,
        // whatever the outcome: a step that failed or was killed may have
        // written.
        const steps: SkillsSurfaceApplyStep[] = [];
        try {
          for (const step of plan) {
            const run = await rt(
              [
                'skills',
                'surface',
                'set',
                ...step.names,
                `--${step.direction}`,
                '--pack',
                pack,
              ],
              WRITE
            );
            const ok = run.code === 0;
            steps.push({
              direction: step.direction,
              names: step.names,
              ok,
              error: ok ? undefined : run.stderr.trim() || 'rt exited nonzero',
            });
            if (!ok) break;
          }
        } finally {
          dropCachedReads(pack);
        }

        const after = await rt([
          'skills',
          'surface',
          'list',
          '--pack',
          pack,
          '--json',
        ]);
        const afterPayload = parseJsonPayload(after.stdout);
        // Never the pre-write `roster.rows` here: an apply that landed and
        // then hit an unparseable re-read must say "could not re-read", not
        // silently show the caller what disk looked like before the write.
        const rows =
          afterPayload !== undefined
            ? (afterPayload as SkillsSurfaceResponse).rows
            : null;
        const reReadError =
          afterPayload !== undefined
            ? undefined
            : after.stderr.trim() || 'rt produced no output';

        const allOk = steps.every(step => step.ok);
        const response: SkillsSurfaceApplyResponse = {
          pack,
          steps,
          rows,
          reReadError,
        };
        return c.json(response, allOk ? 200 : 502);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/compile', compileQuery, async c => {
      const { pack, verb } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      if (!verb) return c.json({ error: 'verb is required' }, 400);
      try {
        // `--preview`'s contract is stdout-is-the-body -- unlike the other
        // routes here, a successful result is the raw compiled SKILL.md
        // text, not JSON, so it's wrapped rather than parsed.
        const { stdout, stderr } = await cachedRun([
          'skills',
          'compile',
          '--pack',
          pack,
          '--verb',
          verb,
          '--preview',
        ]);
        if (!stdout.trim()) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json({ content: stdout } as SkillsCompilePreviewResponse, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/history', historyQuery, async c => {
      const { pack, verb, limit: rawLimit, path } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      if (verb !== undefined && !VERB_NAME.test(verb)) {
        return c.json({ error: `invalid verb name: ${verb}` }, 400);
      }
      const files = path ?? [];
      const outside = files.find(file => !isPackPath(file));
      if (outside !== undefined) {
        return c.json({ error: `not a path inside the pack: ${outside}` }, 400);
      }
      const limit = clampLimit(rawLimit);

      try {
        // The pack DIRECTORY comes from rt, never from the request: git is
        // handed a path this server resolved, so no query string reaches the
        // filesystem as a directory.
        const packs = await cachedRun(['skills', 'packs', '--json']);
        const payload = parseJsonPayload(packs.stdout);
        if (payload === undefined) {
          return c.json(
            { error: packs.stderr.trim() || 'rt produced no output' },
            502
          );
        }
        const packDir = findPackDir(payload, pack);
        if (packDir === null) {
          return c.json({ error: `no pack named "${pack}"` }, 404);
        }

        const root = await runGit([
          '-C',
          packDir,
          'rev-parse',
          '--show-toplevel',
        ]);
        if (root.code !== 0 || !root.stdout.trim()) {
          return c.json(
            { error: root.stderr.trim() || `${packDir} is not in a git repo` },
            502
          );
        }

        const repoRoot = root.stdout.trim();
        const scope =
          files.length > 0 ? files.join(' ') : verb ? `skills/${verb}` : '.';
        // Only the whole-pack view widens to the org folder, which holds
        // every base fill folder.
        const org =
          files.length === 0 && !verb
            ? await orgScopeFor(packDir, repoRoot, realpath)
            : null;
        // A block's files name exactly what to log; the verb's base folders
        // would widen it back to the whole skill.
        const baseScopes =
          files.length > 0 || org
            ? []
            : await baseScopesOf(pack, packDir, verb ?? null, repoRoot);
        const basePathspecs = org
          ? [orgPathspec(org)]
          : baseScopes.map(basePathspec);
        const pathspecs =
          files.length > 0
            ? files.map(file => `:(literal)${file}`)
            : [scope, ...basePathspecs];
        const toCoordinate = (path: string) =>
          toOrgCoordinate(toBaseCoordinate(path, baseScopes, repoRoot), org);
        // One over the bound, so "there is more history" is observed rather
        // than inferred from a full page.
        const log = await runGit([
          '-C',
          packDir,
          'log',
          `--max-count=${limit + 1}`,
          '--no-color',
          '--name-only',
          `--format=${GIT_LOG_FORMAT}`,
          '--',
          ...pathspecs,
        ]);
        if (log.code !== 0) {
          return c.json({ error: log.stderr.trim() || 'git log failed' }, 502);
        }

        const listed = parseGitLog(log.stdout);
        const shown = listed.slice(0, limit);
        const [rawDirtyFiles, packVersion, versionOnly] = await Promise.all([
          dirtyFilesIn(packDir, pathspecs),
          packVersionOf(packDir),
          versionOnlyOf(
            repoRoot,
            shown.map(commit => commit.sha)
          ),
        ]);
        const dirtyFiles = rawDirtyFiles && rawDirtyFiles.map(toCoordinate);

        const commits = shown.map(commit => ({
          ...commit,
          files: commit.files.map(toCoordinate),
          versionOnly: versionOnly.has(commit.sha),
        }));
        const response: SkillsHistoryResponse = {
          pack,
          packDir,
          repoRoot,
          scope,
          ...(basePathspecs.length > 0 ? { basePathspecs } : {}),
          verb: verb ?? null,
          limit,
          truncated: listed.length > limit,
          commits,
          runtime: {
            dirtyFiles: dirtyFiles && dirtyFiles.slice(0, MAX_DIRTY_FILES),
            moreDirtyFiles: (dirtyFiles?.length ?? 0) > MAX_DIRTY_FILES,
            packVersion,
          },
        };
        return c.json(response, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/diff', diffQuery, async c => {
      const { pack, from, to } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      if (!from || !to) {
        return c.json({ error: 'from and to are required' }, 400);
      }
      // Both are checked BEFORE a pack dir is even resolved, so a revision
      // that is not an object name never reaches git in any form. The one
      // other pair is HEAD against the working tree: the pack's unsynced
      // changes.
      const working = from === 'HEAD' && to === WORKING_TREE;
      if (!working) {
        for (const sha of [from, to]) {
          if (!COMMIT_SHA.test(sha)) {
            return c.json({ error: `invalid commit: ${sha}` }, 400);
          }
        }
      }
      const revs = working ? ['HEAD'] : [`${from}..${to}`];

      try {
        // Same rule as the history route: the directory comes from rt, never
        // from the request.
        const packs = await cachedRun(['skills', 'packs', '--json']);
        const payload = parseJsonPayload(packs.stdout);
        if (payload === undefined) {
          return c.json(
            { error: packs.stderr.trim() || 'rt produced no output' },
            502
          );
        }
        const packDir = findPackDir(payload, pack);
        if (packDir === null) {
          return c.json({ error: `no pack named "${pack}"` }, 404);
        }

        const root = await runGit([
          '-C',
          packDir,
          'rev-parse',
          '--show-toplevel',
        ]);
        if (root.code !== 0 || !root.stdout.trim()) {
          return c.json(
            { error: root.stderr.trim() || `${packDir} is not in a git repo` },
            502
          );
        }

        // `--relative` is what makes attribution possible at all: without it
        // git prints repo-root paths, and a seam's `path` is relative to its
        // own plugin root -- for this pack's fills, the same
        // `attachments/<fill>/SKILL.md` the pack dir holds.
        const diff = await runGit([
          '-C',
          packDir,
          'diff',
          '--no-color',
          '--relative',
          ...revs,
          '--',
          '.',
        ]);
        if (diff.code !== 0) {
          return c.json(
            { error: diff.stderr.trim() || 'git diff failed' },
            502
          );
        }

        const repoRoot = root.stdout.trim();
        const untracked = working ? await untrackedDiff(runGit, packDir) : '';
        const bounded = boundDiff(
          untracked === '' ? diff.stdout : diff.stdout + untracked
        );
        const response: SkillsDiffResponse = {
          pack,
          packDir,
          repoRoot,
          scope: '.',
          from,
          to,
          truncated: bounded.truncated,
          diff: bounded.diff,
        };

        const org = await orgScopeFor(packDir, repoRoot, realpath);
        if (org) {
          // No `--relative`: the org folder sits outside the pack dir. Secret
          // folders never reach a content diff, only the name list below.
          const orgSpecs = [orgPathspec(org), ...secretExcludes(org)];
          const [orgDiff, secrets, newOrgFiles, newSecrets] = await Promise.all(
            [
              // Unquoted, so a non-ASCII org path still maps to its coordinate.
              runGit([
                '-C',
                packDir,
                '-c',
                'core.quotePath=false',
                'diff',
                '--no-color',
                ...revs,
                '--',
                ...orgSpecs,
              ]),
              runGit([
                '-C',
                packDir,
                'diff',
                '--name-status',
                '--no-renames',
                '-z',
                ...revs,
                '--',
                ...secretPathspecs(org),
              ]),
              // `git diff` skips untracked files, and the daemon pushes them all
              // the same.
              working
                ? untrackedPaths(runGit, packDir, orgSpecs, true)
                : Promise.resolve([]),
              working
                ? untrackedPaths(runGit, packDir, secretPathspecs(org), true)
                : Promise.resolve([]),
            ]
          );
          if (orgDiff.code === 0) {
            const added = await newFileDiffs(
              runGit,
              repoRoot,
              newOrgFiles,
              true
            );
            const boundedOrg = boundDiff(
              mapDiffPaths(orgDiff.stdout + added, p =>
                toOrgCoordinate(p, org)
              ),
              MAX_DIFF_BYTES - bounded.diff.length
            );
            response.baseDiff = boundedOrg.diff;
            response.basePathspecs = orgSpecs;
            response.truncated = bounded.truncated || boundedOrg.truncated;
          }
          const hidden: HiddenFile[] = [
            ...(secrets.code === 0 ? hiddenOfNameStatus(secrets.stdout) : []),
            ...newSecrets.map(path => ({ path, status: 'added' as const })),
          ].map(file => ({ ...file, path: toOrgCoordinate(file.path, org) }));
          if (hidden.length > 0) {
            response.hiddenFiles = hidden.map(file => file.path);
            response.hiddenStatus = Object.fromEntries(
              hidden.map(file => [file.path, file.status])
            );
          }
          return c.json(response, 200);
        }

        const baseScopes = await baseScopesOf(pack, packDir, null, repoRoot);
        const basePathspecs = baseScopes.map(basePathspec);
        if (basePathspecs.length > 0) {
          // No `--relative`: a base fill sits outside the pack dir, so its
          // paths are repo paths until rewritten to the base coordinate.
          const base = await runGit([
            '-C',
            packDir,
            'diff',
            '--no-color',
            ...revs,
            '--',
            ...basePathspecs,
          ]);
          // A base diff that fails drops out: the pack diff still answers.
          if (base.code === 0) {
            const boundedBase = boundDiff(
              rewriteDiffPaths(base.stdout, baseScopes, repoRoot),
              MAX_DIFF_BYTES - bounded.diff.length
            );
            response.baseDiff = boundedBase.diff;
            response.basePathspecs = basePathspecs;
            response.truncated = bounded.truncated || boundedBase.truncated;
          }
        }
        return c.json(response, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/waiting', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        const packs = await cachedRun(['skills', 'packs', '--json']);
        const found = findPackDir(parseJsonPayload(packs.stdout), pack);
        if (found === null) {
          return c.json({ error: `no pack named "${pack}"` }, 404);
        }
        const packDir = await realpath(found);
        const root = await runGit([
          '-C',
          packDir,
          'rev-parse',
          '--show-toplevel',
        ]);
        if (root.code !== 0 || !root.stdout.trim()) {
          return c.json(
            { error: root.stderr.trim() || `${packDir} is not in a git repo` },
            502
          );
        }
        const waiting = await waitingForCompile(
          pack,
          packDir,
          root.stdout.trim(),
          {
            runRt: cachedRun,
            parse: parseJsonPayload,
            runGit,
            readPackFile,
          }
        );
        return c.json(waiting, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/waiting-diff', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        const packs = await cachedRun(['skills', 'packs', '--json']);
        const found = findPackDir(parseJsonPayload(packs.stdout), pack);
        if (found === null) {
          return c.json({ error: `no pack named "${pack}"` }, 404);
        }
        const result = await compileDiff(pack, await realpath(found), {
          runRt: cachedRun,
          parse: parseJsonPayload,
          runGit,
          scratch: async content => {
            const dir = await mkdtemp(join(tmpdir(), 'console-compile-'));
            const path = join(dir, 'SKILL.md');
            await writeFile(path, content);
            return {
              path,
              drop: () => void rm(dir, { recursive: true, force: true }),
            };
          },
        });
        return c.json({ ...result, truncated: false }, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/anatomy', skillQuery, async c => {
      const { pack, skill } = c.req.valid('query');
      if (!pack || !skill) {
        return c.json({ error: 'pack and skill are required' }, 400);
      }
      try {
        const { stdout, stderr } = await cachedRun([
          'skills',
          'anatomy',
          '--pack',
          pack,
          '--skill',
          skill,
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsAnatomyResponse, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/blocks', skillQuery, async c => {
      const { pack, skill } = c.req.valid('query');
      if (!pack || !skill) {
        return c.json({ error: 'pack and skill are required' }, 400);
      }
      try {
        const { code, stdout, stderr } = await cachedRun([
          'skills',
          'blocks',
          '--pack',
          pack,
          '--skill',
          skill,
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        // A skill rt will not build (an unbound required prop, a missing
        // fill, a value it cannot resolve) exits 1 with its failure on
        // stderr; a crash says it was unexpected.
        const said = stderr.trim();
        if (
          payload === undefined &&
          code === 1 &&
          said &&
          !said.startsWith(RT_UNEXPECTED)
        ) {
          return c.json({ error: said }, 422);
        }
        if (payload === undefined) {
          return c.json({ error: said || 'rt produced no output' }, 502);
        }
        // rt prints its failure envelope on stdout and exits 1
        const refusal = (payload as RtFailureEnvelope).error;
        if (refusal?.code === 'not-a-block-tree') {
          return c.json({ error: refusal.message }, 404);
        }
        if (refusal?.code === 'stale-engine') {
          return c.json(
            { error: refusal.message, code: 'stale-engine' as const },
            409
          );
        }
        if (refusal) {
          return c.json(
            {
              error:
                refusal.message ?? refusal.code ?? 'rt skills blocks failed',
            },
            502
          );
        }
        return c.json(payload as BlocksPayload, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/source', sourceQuery, async c => {
      const { pack, path } = c.req.valid('query');
      if (!pack || !path) {
        return c.json({ error: 'pack and path are required' }, 400);
      }
      const notFound = () =>
        c.json({ error: 'not a skill file of this pack' }, 404);
      if (
        !path.startsWith('/') ||
        !path.endsWith('.md') ||
        path.split('/').includes('..')
      ) {
        return notFound();
      }
      try {
        // The readable roots come from rt, never from the request: the pack
        // directory plus the skill folders of the engines its verbs compile
        // from, never the rest of an engine's plugin. A base fill adds only
        // the skill folders of the base this pack extends, and only when the
        // fill is named for that base: rt also tags a fill by a folder's
        // compiled.json, which can sit inside an unrelated plugin.
        const { stdout } = await cachedRun([
          'skills',
          'composition',
          '--pack',
          pack,
          '--json',
        ]);
        const composition = parseJsonPayload(stdout) as
          SkillsCompositionResponse | undefined;
        if (!composition || !composition.packDir) return notFound();
        const roots = new Set<string>([composition.packDir]);
        for (const verb of composition.verbs ?? []) {
          const root = verb.sourcePath ? pluginRootOf(verb.sourcePath) : null;
          if (root) for (const dir of pluginSkillDirs(root)) roots.add(dir);
        }
        for (const binder of composition.binders ?? []) {
          const dir =
            binder.kind === 'external' ? appSkillDir(binder.ref) : null;
          if (dir) roots.add(dir);
        }
        for (const fill of composition.fills ?? []) {
          if (fill.origin !== 'base') continue;
          const plugin = fill.binding.split(':')[0];
          if (
            !fill.base ||
            plugin !== fill.base ||
            fill.base !== composition.extends?.name
          ) {
            continue;
          }
          const root = pluginRootOf(fill.sourcePath);
          if (root) for (const dir of pluginSkillDirs(root)) roots.add(dir);
        }
        const base = composition.extends?.name;
        if (base) {
          const surface = await cachedRun([
            'skills',
            'surface',
            'list',
            '--pack',
            pack,
            '--json',
          ]).catch(() => null);
          const roster = surface
            ? (parseJsonPayload(surface.stdout) as
                SkillsSurfaceResponse | undefined)
            : undefined;
          const rows =
            roster?.packDir === composition.packDir ? roster.rows : [];
          for (const row of rows) {
            const root =
              row.base === base && row.basePath
                ? pluginRootOf(row.basePath)
                : null;
            // A row's own tag is not proof, as with a fill's: the file must
            // sit in the folder named for the base this pack extends.
            if (root?.endsWith(`/${base}`)) {
              for (const dir of pluginSkillDirs(root)) roots.add(dir);
            }
          }
        }
        // Confinement compares resolved against resolved, so a symlink inside
        // a root cannot lead out of it and a root reached through a symlink
        // still admits its own files.
        const realRoots = await Promise.all(
          [...roots].map(root => realpath(root).catch(() => root))
        );
        const real = await realpath(path);
        if (!realRoots.some(r => real === r || real.startsWith(`${r}/`))) {
          return notFound();
        }
        const content = await readPackFile(real);
        if (Buffer.byteLength(content, 'utf8') > MAX_SOURCE_BYTES) {
          return c.json({ error: 'file too large' }, 413);
        }
        const companions: NonNullable<SkillsSourceResponse['companions']> = [];
        if (basename(real) === 'SKILL.md') {
          const folder = dirname(path);
          // The file asked for still answers when its folder cannot be listed.
          const names = (await readdir(dirname(real)).catch(() => []))
            .filter(name => name.endsWith('.md') && name !== 'SKILL.md')
            .sort();
          for (const name of names) {
            const realCompanion = await realpath(
              join(dirname(real), name)
            ).catch(() => null);
            if (
              !realCompanion ||
              !realRoots.some(r => realCompanion.startsWith(`${r}/`))
            ) {
              continue;
            }
            const text = await readPackFile(realCompanion).catch(() => null);
            if (
              text !== null &&
              Buffer.byteLength(text, 'utf8') <= MAX_SOURCE_BYTES
            ) {
              companions.push({ path: join(folder, name), content: text });
            }
          }
        }
        return c.json(
          {
            path,
            content,
            lines: fileLineCount(content),
            ...(companions.length > 0 ? { companions } : {}),
          } as SkillsSourceResponse,
          200
        );
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return notFound();
      }
    })
    .get('/api/skills/changes', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        // Never `cachedRun`: the answer is what is on disk right now, and the
        // page polls it to notice an edit made outside the console.
        const { stdout, stderr } = await runRt([
          'skills',
          'changes',
          '--pack',
          pack,
          '--json',
        ]);
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsChangesResponse, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .get('/api/skills/trial', packQuery, async c => {
      const { pack } = c.req.valid('query');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      try {
        const packs = await cachedRun(['skills', 'packs', '--json']);
        const listed = parseJsonPayload(packs.stdout) as
          SkillsPacksResponse | undefined;
        if (packs.code !== 0 || listed === undefined) {
          return c.json(
            { error: packs.stderr.trim() || 'rt produced no output' },
            502
          );
        }
        // Only a team pack lives in an org copy, so only it can be on a trial.
        const row = listed.packs.find(
          p => p.name === pack && typeof p.team === 'string'
        );
        if (!row) return c.json({ trial: null as PackTrial }, 200);
        // Name the pack's org: with more than one org on the Mac, a bare
        // `team status` refuses as ambiguous.
        const status = await cachedRun([
          'team',
          'status',
          ...(row.org ? ['--team', row.org] : []),
          '--json',
        ]);
        const team = parseJsonPayload(status.stdout) as
          TeamStatusTrial | undefined;
        if (status.code !== 0 || team === undefined) {
          return c.json(
            { error: status.stderr.trim() || 'rt team status failed' },
            502
          );
        }
        const trial: PackTrial =
          team.trial === true &&
          typeof team.branch === 'string' &&
          typeof team.dataBranch === 'string'
            ? { branch: team.branch, dataBranch: team.dataBranch }
            : null;
        return c.json({ trial }, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .post('/api/skills/compile', compileBody, async c => {
      const { pack } = c.req.valid('json');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      const rt = heldOpen(c.env, c.req.raw);
      try {
        // Compiling writes the pack's compiled files and nothing else: the
        // result is unsynced changes until a publish shares them.
        const { stdout, stderr } = await rt(
          ['skills', 'compile', '--pack', pack, '--json'],
          WRITE
        ).finally(() => dropCachedReads(pack));
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsCompileReport, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .post('/api/skills/discard', discardBody, async c => {
      const { pack, expect } = c.req.valid('json');
      if (!pack) return c.json({ error: 'pack is required' }, 400);
      if (expect === undefined || !SIGNATURE.test(expect)) {
        return c.json({ error: BAD_EXPECT }, 400);
      }
      const rt = heldOpen(c.env, c.req.raw);
      try {
        // Swept whatever the outcome: rt restores tracked paths and then
        // cleans untracked ones as separate steps, so a failure or a kill in
        // the second has still changed what the cached reads describe.
        const { stdout, stderr } = await rt(
          ['skills', 'discard', '--pack', pack, '--json', '--expect', expect],
          WRITE
        ).finally(() => dropCachedReads(pack));
        const payload = parseJsonPayload(stdout);
        if (payload === undefined) {
          return c.json(
            { error: stderr.trim() || 'rt produced no output' },
            502
          );
        }
        return c.json(payload as SkillsDiscardResponse, 200);
      } catch (err) {
        if (err instanceof RtNotFoundError) {
          return c.json({ error: err.message }, 503);
        }
        return c.json({ error: (err as Error).message }, 502);
      }
    })
    .post(
      '/api/skills/disable-model-invocation',
      disableModelInvocationBody,
      async c => {
        const { pack, name, on } = c.req.valid('json');
        if (!pack || !VERB_NAME.test(pack)) {
          return c.json({ error: 'pack is required' }, 400);
        }
        if (!name || !VERB_NAME.test(name)) {
          return c.json({ error: `invalid name: ${name ?? ''}` }, 400);
        }
        if (on === undefined) {
          return c.json({ error: 'on must be true or false' }, 400);
        }
        const rt = heldOpen(c.env, c.req.raw);
        try {
          const { stdout, stderr } = await rt(
            [
              'skills',
              'disable-model-invocation',
              'set',
              name,
              on ? '--on' : '--off',
              '--pack',
              pack,
              '--json',
            ],
            WRITE
          ).finally(() => dropCachedReads(pack));
          const payload = parseJsonPayload(stdout);
          if (payload === undefined) {
            return c.json(
              { error: stderr.trim() || 'rt produced no output' },
              502
            );
          }
          return c.json(payload as SkillsDisableModelInvocationReport, 200);
        } catch (err) {
          if (err instanceof RtNotFoundError) {
            return c.json({ error: err.message }, 503);
          }
          return c.json({ error: (err as Error).message }, 502);
        }
      }
    );
}
