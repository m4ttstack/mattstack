/**
 * rt skills -- compile pack verbs from step sources + manifest bindings into
 * committed SKILL.md files, check compiled output against its sources, and
 * materialize skill bindings for registered repos.
 *
 *   rt skills compile [--team <name>] [--verb <name> ...] [--manifest <path>] [--dry-run]
 *   rt skills check [--team <name>] [--verb <name> ...] [--manifest <path>]
 *   rt skills materialize [--repo <name> | --dir <path>] [--json]
 *
 * --pack-dir names the pack directory to act on directly, bypassing registry
 * discovery -- the way to target a worktree's sources from outside its tree
 * (from inside, cwd resolution already prefers the enclosing pack).
 *
 * --mattstack-dir is a test-only escape hatch (hidden from the command
 * tree): it lets tests point the whole resolution chain at a mkdtemp
 * fixture instead of the real ~/.mattstack, without a PATH-shimmed `claude`
 * binary -- execSync inside this process ignores runtime PATH mutations
 * (resolved at Bun's own startup), so a fake `claude` on PATH is not a
 * reliable test seam. It stands in for both the ~/.mattstack root (pack-dir
 * and manifest defaults) and the Claude plugin cache (mirrored under
 * <dir>/plugins/<name>/) that resolvePluginRoots() queries for real via
 * `claude plugin list --json`. One deliberate hole in the seam: enclosing-
 * cwd resolution runs before it, so a test that wants the fixture must
 * either chdir into the fixture pack or pass --pack-dir -- running from
 * inside a real pack tree is not isolated.
 */

import type { CommandContext } from "../lib/command-tree.ts";
import { execFileSync, spawnSync } from "child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "fs";
import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree } from "jsonc-parser";
import { homedir, tmpdir } from "os";
import { basename, dirname, isAbsolute as isAbsolutePath, join, relative as relativePath, resolve as resolvePath, sep } from "path";
import { registeredSkillRoots } from "../lib/skills/skill-roots.ts";
import { otherOrgRefusal, packOrg } from "../lib/skills/pack-org.ts";
import { readOrgRoles } from "../packages/rt-client/src/settings/active-team.ts";
import { readForgeUsername } from "../packages/rt-client/src/settings/team-local-read.ts";
import { roleOf, writeRefusalFor } from "../packages/rt-client/src/settings/org-roles.ts";
import { mattstackHome } from "../lib/rt-paths.ts";
import { TEAM_PACK_FOLDER, teamOfPackDir } from "../lib/team/team-pack-path.ts";
import { childEnv, runCapture } from "../lib/subprocess.ts";
import { resolveSharedCheckout } from "../lib/release/shared-checkout.ts";
import { readDevModeConfig } from "./settings.ts";
import { insideCheckout } from "../lib/skills/sync.ts";
import { interactive } from "../lib/ui/gate.ts";
import * as out from "../lib/ui/out.ts";
import type { Block } from "../lib/ui/protocol.ts";
import { usageFailure } from "../lib/ui/usage.ts";
import { envelope } from "../lib/setup/contract.ts";
import { UserActionableError, exitUserError, failureFor, userErrorPayload } from "../lib/errors.ts";
import { createRealProbes } from "../lib/setup/probes.ts";
import { teamBindings } from "../lib/skills/materialize.ts";
import { findEnginePackDir, materializeSkills, registeredCheckoutForSlug, setAsideLine, type MaterializeSkillsResult } from "../lib/setup/skills-materialize.ts";
import { FLOOR_REL, readFloor } from "../lib/engine-floor.ts";
import { validateChain } from "../lib/skills/chain.ts";
import { fieldContractErrors, routeFieldContract, type CompiledDoc } from "../lib/skills/field-contract.ts";
import { pipelinesWrite } from "../lib/skills/pipeline-manifest.ts";
import { isEmittedAttachmentDir, isSkippedAttachmentPath, maskProvenanceVersion, planBaseAttachments, plannedAttachmentsOf, PROVENANCE_FILE, type BaseAttachmentPlan, type EmittedAttachment } from "../lib/skills/base-attachments.ts";
import { dedupePreserveOrder, hasCompiledHeader, isInlined, type CompileSkillOpts } from "../lib/skills/compile.ts";
import { blockPropValues, compileBlockSkill, includeNamesIn, includeSitesIn, oldSlotBindingMessage, replacedSlots, unclaimedBlockKeys, type BlockValues } from "../lib/skills/compile-blocks.ts";
import { keptLayers, type LayerValue } from "../lib/skills/blocks/props.ts";
import { BlockError, formatDiagnostic, type BlockDiagnostic } from "../lib/skills/blocks/diagnostics.ts";
import { brokenSkillPathDiagnostics, teamInputPathDiagnostics } from "../lib/skills/hand-paths.ts";
import { buildBlocksPayload, type BlocksPayload, type PayloadBlock } from "../lib/skills/blocks/payload.ts";
import { isBlockTree, walk } from "../lib/skills/blocks/tree.ts";
import type { Block as BlockNode, BlockTree, PropSpec } from "../lib/skills/blocks/types.ts";
import { builtVersionsOf, linksIn, partsFromMarkers, type AnatomyPayload, type AnatomySource } from "../lib/skills/anatomy.ts";
import { LOCK_REL, lockEntryOf, lockWrite, mergeLock, readLock, serializeLock, type CompiledLock } from "../lib/skills/compiled-lock.ts";
import { describeGitFailure, fullyInScope, isNotARepo, literalPathspecs, packRelative, packSideChanges, parseCleanDryRun, parsePorcelain, pendingSignature, pruneEmptiedDirs, SIGNATURE_RE, touchesPack, withHashes, type ChangesPayload, type GitRun, type HashedFile, type PackSideChanges, type PendingFile } from "../lib/skills/changes.ts";
import { changedPartKeys, partExtents, skillMdDriftCauses, type DriftCause } from "../lib/skills/drift.ts";
import { isBasePack, readZonesFrom, zonePackDir, type InitFs } from "../lib/skills/init.ts";
import { FragmentError, layeredFromManifest, parseFragment, readManifestDropped, readManifestProvenance, type DroppedOverride } from "../lib/skills/manifest-merge.ts";
import { huskFor, huskToolPathErrors } from "../lib/skills/husk.ts";
import { inputHash } from "../lib/skills/render.ts";
import { manifestPack, manifestRepoKey, packManifestPath, repoSlug } from "../lib/skills/manifest-paths.ts";
import { dropProvenanceLine, removePipelineOverride } from "../lib/skills/pipeline-edit.ts";
import { DISABLE_MODEL_INVOCATION_SETTING, neverDisabled, disableModelInvocationConfigDirs, disableModelInvocationHome, providesContract, readDisableModelInvocationChoices, reconcileDisableModelInvocation, withInstalledPlugins } from "../lib/skills/disable-model-invocation.ts";
import { sourceSetsDisableModelInvocation } from "../lib/skills/disable-model-invocation-line.ts";
import { setSetting, userStoreUnreadableFor } from "../lib/settings/write.ts";
import { discoverPacks, findEnclosingPack, solePack, surfaceFileFor, whichPackWhy, type PackInfo } from "../lib/skills/packs.ts";
import { mcpTools } from "../lib/mcp/tools.ts";
import { deriveRules, formatHit, lintPackDir, lintPackScripts, type LintHit } from "../lib/skills/mcp-lint.ts";
import { listAgentSafe } from "../lib/command-tree-resolve.ts";
import { TREE } from "../lib/command-tree-def.ts";
import { assertNoTeamMarkerInAllowedTools, findPlaceholders, packPathResolves } from "../lib/skills/placeholders.ts";
import { HUSKS_MIN_ENGINE, newTeamContext, POINTER_KEYS_MIN_ENGINE, readTeamValues, TEAM_MARKERS_MIN_ENGINE, VERSIONLESS_IDS_MIN_ENGINE, type MissingMarker, type TeamContext } from "../lib/skills/team-params.ts";
import { unitId, type PointerMap } from "../lib/skills/pointers.ts";
import {
  attachMaps,
  emittedUnits,
  withMapFile,
  fileCheckFor,
  MAP_FILE,
  pointerErrorsIn,
  PointerConflictError,
  readPackIdentity,
  renderedTreeErrors,
  stageReadsOf,
  unitsInMemory,
  unitsOnDisk,
  unitTableOf,
  type Identity,
  type PackIdentity,
} from "../lib/skills/unit-maps.ts";
import { compareVersions } from "../lib/skills/installed-plugins.ts";
import { buildStageEntries, hostDir, outDirFor, otherSideDir, targetOutDirs } from "../lib/skills/layout.ts";
import { defaultPipeline, effectiveBindings, engineRefOf, lastWinsBindings, pipelineBindingKey, pipelineNameError, type BindingsMap } from "../lib/skills/pipelines.ts";
import { originFor, originOf, originOfDir, type Origin } from "../lib/skills/origin.ts";
import { maskProvenance, mattstackProvenance, packPluginIdentity } from "../lib/skills/provenance.ts";
import {
  frontmatterYamlError,
  installedVersionFor,
  invocableRoster,
  loadAttachment,
  loadInclude,
  loadStepSource,
  NotABlockTreeError,
  orgBasePackRoots,
  orgOfPackDir,
  manifestBindingsOf,
  manifestPipelinesOf,
  readManifestBindings,
  readManifestLayered,
  readManifestPipelineBindings,
  readManifestPipelineLayered,
  readManifestPipelines,
  readSurface,
  readVerbRoster,
  resolvePluginRoots,
  resolvePluginRootsFromDir,
  stageRoster,
  stripFrontmatter,
  type PluginRoots,
  type SurfaceConfig,
} from "../lib/skills/sources.ts";
import { approvedBranches, currentBranchSync } from "../lib/team/approved-branch.ts";
import { shellQuote } from "../lib/herdr-launch.ts";
import type { AttachmentSource, CompiledFile, CompileResult, PlannedAttachments, Side, StageEntry, StepSource, VerbDef } from "../lib/skills/types.ts";
import { brand } from "../packages/brand/src/index.ts";

export const NO_PACKS_WHY = "A pack is a folder with a surface file: a plugin from a directory marketplace, or a team's or the org's pack folder in your org repo.";

/**
 * An expected, user-facing condition (bad flags, an absent binding, an
 * unknown verb) rather than a bug in this command. `message` is the technical
 * text: it also travels inside --json envelopes and other verbs' errors, so
 * it never changes for the sake of the screen. `shown` is what a person reads
 * in its place; without it the message is the failure's title.
 */
export class SkillsUsageError extends Error {
  constructor(
    message: string,
    readonly shown?: out.FailureInput,
  ) {
    super(message);
  }
}

export class SkillsRefusal extends SkillsUsageError {}

const STALE_ENGINE_UPDATE = `Update the plugin, or update the ${brand.displayName} app, which updates it.`;
const STALE_ENGINE_NEXT = "claude plugin update mattstack@mattstack";
const STALE_ENGINE_WHY = `Its skills are single SKILL.md files, and this rt compiles only block trees. ${STALE_ENGINE_UPDATE}`;

/** A new rt over an old plugin cache meets an engine that is one SKILL.md on every verb, so the failure names the update. */
export function staleEngineFailure(message: string): out.FailureInput {
  return {
    title: "The installed mattstack plugin is older than this rt",
    why: STALE_ENGINE_WHY,
    next: out.cmd(STALE_ENGINE_NEXT),
    details: message,
  };
}

class StaleEngineError extends SkillsUsageError {
  constructor(message: string) {
    super(message, staleEngineFailure(message));
  }
}

function refuseUnlessPackOwned(packDir: string): void {
  const owner = packOrg(packDir);
  if (owner.kind === "outside") return;
  if (owner.kind === "other") {
    const { message, why } = otherOrgRefusal(owner.org, owner.current);
    throw new SkillsRefusal(`${message}. ${why}`, { title: message, why });
  }
  const roles = readOrgRoles(owner.org);
  const refusal = writeRefusalFor(roleOf(readForgeUsername(owner.org), roles), roles, owner.rel);
  if (refusal) throw new SkillsRefusal(`${refusal.message}. ${refusal.why}`, { title: refusal.message, why: refusal.why });
}

export function skillsFailure(err: SkillsUsageError): out.FailureInput {
  if (err.shown) return err.shown;
  const [title, ...rest] = err.message.split("\n");
  return { title: title ?? err.message, ...(rest.length > 0 ? { details: rest.join("\n") } : {}) };
}

/** A layout the admin has not moved yet is a refusal by policy, never a failure: one refused line with the sentence, no command. */
export function refuseLayoutWaiting(err: UserActionableError, json: boolean): never {
  if (json) exitUserError(err, json);
  out.note(out.line("refused", err.message));
  process.exit(2);
}

async function withCleanErrors(args: string[], fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof UserActionableError && err.code === "org-layout-waiting") refuseLayoutWaiting(err, args.includes("--json"));
    if (err instanceof SkillsRefusal) {
      const shown = skillsFailure(err);
      out.note(out.line("refused", shown.title), ...(shown.why ? [out.callout("why", shown.why)] : []));
      process.exit(2);
    }
    if (err instanceof SkillsUsageError) {
      out.fail(skillsFailure(err));
      process.exit(1);
    }
    throw err;
  }
}

/** A forgotten flag value must not fall through to a different resolution
    path (a bare `--pack-dir` would otherwise compile whatever cwd/registry
    resolution picks) -- reject absent or flag-shaped values. */
function requireFlagValue(flag: string, value: string | undefined): string {
  if (!value || value.startsWith("--")) throw new SkillsUsageError(`${flag} needs a value`);
  return value;
}

type Flags = {
  team: string | null;
  verbs: string[] | null;
  manifest: string | null;
  repo: string | null;
  dryRun: boolean;
  preview: boolean;
  packDir: string | null;
  mattstackDir: string | null;
  json: boolean;
  strict: boolean;
  bind?: boolean;
  /** A render's bindings, built in memory; with it, no bindings file is looked up. */
  manifestText?: string;
  /** The repo key a render's bindings belong to, which no file path carries. */
  repoKey?: string;
  /** A render's plugin roots, listed by its caller; with them, `claude plugin list` is not run. */
  pluginRoots?: PluginRoots;
};

function parseFlags(args: string[]): Flags {
  const verbs: string[] = [];
  let team: string | null = null;
  let manifest: string | null = null;
  let repo: string | null = null;
  let dryRun = false;
  let preview = false;
  let packDir: string | null = null;
  let mattstackDir: string | null = null;
  let json = false;
  let strict = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--pack":
      case "--team": team = args[++i] ?? team; break;
      case "--verb": { const v = args[++i]; if (v) verbs.push(v); break; }
      case "--manifest": manifest = args[++i] ?? null; break;
      case "--repo": repo = requireFlagValue("--repo", args[++i]); break;
      case "--dry-run": dryRun = true; break;
      case "--preview": preview = true; break;
      case "--pack-dir": packDir = requireFlagValue("--pack-dir", args[++i]); break;
      case "--mattstack-dir": mattstackDir = args[++i] ?? null; break;
      case "--json": json = true; break;
      case "--strict": strict = true; break;
      default:
        throw new SkillsUsageError(`unrecognized argument "${a}"`);
    }
  }

  return { team, verbs: verbs.length ? verbs : null, manifest, repo, dryRun, preview, packDir, mattstackDir, json, strict };
}

function packRootDir(mattstackRoot: string, team: string): string | null {
  const zone = readZonesFrom(realInitFs, join(mattstackRoot, "orgs")).find((z) => z.team === team);
  return zone ? zonePackDir(zone) : null;
}

/** `pack` is set only when discovery chose it, so a caller can read its marketplace without discovering again. */
type PackTarget = { team: string; packDir: string; pack?: PackInfo };

/**
 * Which pack a command acts on, in resolution order: an explicit --pack-dir
 * wins; then the pack tree enclosing cwd (a worktree compile must act on the
 * tree the user is standing in, not the checkout the registry points at --
 * announced on stderr, since a same-named copy is exactly where "which tree
 * am I writing?" must not be a surprise); then a named --pack through
 * marketplace discovery, falling back to the teams-zone path for packs
 * installed by hand; no name at all offers a picker over what is actually
 * installed, auto-selecting when only one pack exists, and names the
 * choices instead of guessing when there is no tty.
 */
/**
 * A pack directory is named for its pack in every layout that produces one
 * (`packs/<name>/`, `plugins/<name>/`) except a team's, which is always
 * `plugin/` and takes its team folder's name, so the directory answers "which
 * pack" when the pack carries no plugin identity and `--pack` was omitted. Naming
 * a specific team here instead meant a general-purpose tool carried one
 * team's slug as its default.
 */
function packNameFor(packDir: string): string {
  const dir = resolvePath(packDir);
  return teamOfPackDir(dir) ?? (basename(dir) || "pack");
}

function packTeamFor(packDir: string): string {
  return packPluginIdentity(packDir)?.name ?? packNameFor(packDir);
}

/** A pack opts into --strict by declaring it in its own manifest; an unreadable or absent manifest is never strict. */
function packStrictLint(packDir: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(packDir, ".claude-plugin", "plugin.json"), "utf8")) as { strictLint?: unknown };
    return parsed.strictLint === true;
  } catch {
    return false;
  }
}

async function resolvePack(flags: { team: string | null; packDir: string | null; mattstackDir: string | null }): Promise<PackTarget> {
  const mattstackRoot = flags.mattstackDir ?? mattstackHome();
  if (flags.packDir) {
    const packDir = resolvePath(flags.packDir);
    if (!existsSync(packDir) || !statSync(packDir).isDirectory()) {
      throw new SkillsUsageError(`--pack-dir ${packDir} is not an existing directory`, { title: "That pack folder does not exist", details: packDir });
    }
    return { team: flags.team || packTeamFor(packDir), packDir };
  }

  const enclosing = findEnclosingPack(process.cwd());
  if (enclosing) {
    const name = packTeamFor(enclosing.dir);
    if (!flags.team || flags.team === name) {
      out.note(out.callout("note", ["Using the pack this folder is inside: ", out.strong(enclosing.dir)]));
      return { team: name, packDir: enclosing.dir };
    }
    out.note(out.line("warn", `This folder is inside the ${name} pack, but you asked for ${flags.team}`, "using the one you asked for"));
  }

  const packs = flags.mattstackDir ? [] : discoverPacks();
  if (flags.team) {
    const pack = packs.find((p) => p.name === flags.team);
    if (pack) return { team: pack.name, packDir: pack.dir, pack };
    const byFolder = packRootDir(mattstackRoot, flags.team);
    if (byFolder && existsSync(byFolder)) return { team: flags.team, packDir: byFolder };
    throw new SkillsUsageError(
      `no pack named "${flags.team}" (discovered: ${packs.map((p) => p.name).join(", ") || "none"})`,
      { title: `No pack is called ${flags.team}`, next: out.cmd("rt skills packs"), details: `Packs here: ${packs.map((p) => p.name).join(", ") || "none"}` },
    );
  }

  const sole = solePack(packs);
  if (sole) return { team: sole.name, packDir: sole.dir, pack: sole };
  if (packs.length === 0) {
    throw new SkillsUsageError("no packs discovered (no directory marketplace plugin, team folder or org folder carries a surface.jsonc); pass --pack <name>", {
      title: "No packs found",
      why: NO_PACKS_WHY,
      next: ["Run it again with ", out.cmd("--pack <name>"), " or ", out.cmd("--pack-dir <folder>")],
    });
  }

  if (!process.stdin.isTTY) {
    throw new SkillsUsageError(`which pack? pass --pack <name> (discovered: ${packs.map((p) => p.name).join(", ")})`, {
      title: "Which pack?",
      why: whichPackWhy(packs),
      next: ["Run it again with ", out.cmd("--pack <name>")],
    });
  }
  const picked = await pickPack(packs);
  if (!picked) process.exit(0);
  return { team: picked.name, packDir: picked.dir, pack: picked };
}

async function pickPack(packs: PackInfo[]): Promise<PackInfo | null> {
  const { filterableSelect } = await import("../lib/pick-wrappers.ts");
  const value = await filterableSelect({
    message: "which pack?",
    options: packs.map((p) => ({ value: p.name, label: p.name, hint: `${p.layout}  ${p.dir}` })),
    stderr: true,
  });
  return packs.find((p) => p.name === value) ?? null;
}

function leadingCommentBlock(raw: string): string {
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().startsWith("//")) {
      lines.push(line);
      continue;
    }
    break;
  }
  return lines.join("\n");
}

function listSubdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const realInitFs: InitFs = {
  exists: existsSync,
  readFile: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
  readDir: (p) => (existsSync(p) ? readdirSync(p) : []),
  writeFile: (p, text) => writeFileSync(p, text),
  mkdirp: (p) => mkdirSync(p, { recursive: true }),
};

type SkillEntry = { name: string; group: string | null; dir: string };

/**
 * Skill dirs live either flat (skills/<name>) or one group deep
 * (skills/<group>/<name>, the mattstack plugin's layout); a depth-1 dir
 * without its own SKILL.md is a group, and its leaves are the skills.
 */
function enumerateSkillEntries(root: string, into: Map<string, SkillEntry> = new Map()): Map<string, SkillEntry> {
  // surface.jsonc is keyed by bare skill name, so two groups carrying the same
  // leaf would be indistinguishable to every surface operation -- refuse rather
  // than let one silently shadow the other. A base skill's door gives way to
  // a team skill of its name: compile removes the door.
  const isDoor = (entry: SkillEntry) => entry.group === null && isEmittedAttachmentDir(entry.dir) && basename(root) === "skills";
  const add = (entry: SkillEntry) => {
    const clash = into.get(entry.name);
    if (clash && clash.dir !== entry.dir) {
      if (isDoor(entry)) return;
      if (isDoor(clash)) {
        into.set(entry.name, entry);
        return;
      }
      throw new SkillsUsageError(
        `skill name "${entry.name}" appears twice (${clash.dir} and ${entry.dir}); skill names must be unique within a pack`,
      );
    }
    into.set(entry.name, entry);
  };
  for (const top of listSubdirs(root)) {
    const topDir = join(root, top);
    if (existsSync(join(topDir, "SKILL.md"))) {
      add({ name: top, group: null, dir: topDir });
      continue;
    }
    let sawLeaf = false;
    for (const leaf of listSubdirs(topDir)) {
      const leafDir = join(topDir, leaf);
      if (!existsSync(join(leafDir, "SKILL.md"))) continue;
      sawLeaf = true;
      add({ name: leaf, group: top, dir: leafDir });
    }
    if (!sawLeaf) add({ name: top, group: null, dir: topDir });
  }
  return into;
}

function enumerateRegistered(packDir: string): Map<string, SkillEntry> {
  const entries = new Map<string, SkillEntry>();
  for (const root of registeredSkillRoots(packDir)) enumerateSkillEntries(root, entries);
  return entries;
}

function listFilesRecursive(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(join(dir, entry.name), relPath));
    } else {
      files.push(relPath);
    }
  }
  return files;
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolvePath(p);
  }
}

function isUnder(parent: string, child: string): boolean {
  const rel = relativePath(canonicalPath(parent), canonicalPath(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolutePath(rel);
}

function repoSlugArg(repo: string): string {
  const slash = repo.indexOf("/");
  return slash === -1 ? repo : repoSlug(repo.slice(0, slash), repo.slice(slash + 1));
}

/**
 * A team pack is compiled against its own per-pack file for one repo: the
 * only one, `--repo`, or the first project its zone declares. A standalone
 * pack (the mattstack plugin) has no repo; its pack/skills.jsonc IS its
 * manifest, and so is a base pack's when binding it. The base check runs
 * before the repo lookup because a file left under repos/<slug>/packs/<base>/
 * from before the pack became a base is never swept.
 */
function findDefaultManifest(mattstackRoot: string, team: string, packDir: string, repo: string | null, bind = false): string {
  const ownManifest = join(packDir, "pack", "skills.jsonc");
  if (isBasePack(realInitFs, packDir)) {
    if (bind) return ownManifest;
    throw new SkillsUsageError(
      `pack "${team}" is a base pack and has no bindings file of its own; bind it to edit its shared fills, or compile a pack that extends it`,
    );
  }

  const reposRoot = join(mattstackRoot, "repos");
  const candidates = listSubdirs(reposRoot)
    .map((slug) => ({ slug, path: packManifestPath(mattstackRoot, slug, team) }))
    .filter((c) => existsSync(c.path));

  if (repo) {
    const wanted = repoSlugArg(repo);
    const hit = candidates.find((c) => c.slug === wanted);
    if (hit) return hit.path;
    throw new SkillsUsageError(
      `no ${team} bindings file for repo "${repo}" under ${reposRoot} (have: ${candidates.map((c) => c.slug).join(", ") || "none"}); run rt skills materialize`,
      {
        title: `No ${team} bindings file for ${repo} yet`,
        next: out.cmd("rt skills materialize"),
        details: `Repos that have one: ${candidates.map((c) => c.slug).join(", ") || "none"}`,
      },
    );
  }
  if (candidates.length === 1) return candidates[0]!.path;

  if (candidates.length > 1) {
    const zones = readZonesFrom(realInitFs, join(mattstackRoot, "orgs"))
      .filter((z) => z.team === team && existsSync(zonePackDir(z)));
    for (const { host, projects } of zones) {
      if (!host) continue;
      for (const project of projects) {
        const hit = candidates.find((c) => c.slug === repoSlug(host, project));
        if (hit) return hit.path;
      }
    }
    const hostless = zones.length > 0 && zones.every((z) => !z.host);
    throw new SkillsUsageError(
      `pack "${team}" binds ${candidates.length} repos (${candidates.map((c) => c.slug).join(", ")})` +
        (hostless ? `; its team declares no forge host, so its projects cannot pick one` : "") +
        `; pass --repo <slug or host/path>`,
      {
        title: "Which repo?",
        why:
          `The ${team} pack is bound in ${candidates.length} repos: ${candidates.map((c) => c.slug).join(", ")}.` +
          (hostless ? " Its team names no forge host, so rt cannot pick one." : ""),
        next: ["Run it again with ", out.cmd("--repo <slug>")],
      },
    );
  }

  // Team packs sit at <repo>/mattstack/teams/<team>/plugin; that path
  // shape survives worktrees, unlike the clone's location, and a team pack's
  // pack/skills.jsonc is a merge fragment, never its manifest.
  const parts = resolvePath(packDir).split(sep);
  const teamShaped = parts.at(-1) === TEAM_PACK_FOLDER && parts.at(-3) === "teams" && parts.at(-4) === "mattstack";
  const standalone = !isUnder(join(mattstackRoot, "orgs"), packDir) && !teamShaped;
  if (standalone && existsSync(ownManifest)) return ownManifest;
  throw new SkillsUsageError(
    `no repos/*/packs/${team}/skills.jsonc under ${reposRoot}` +
      (standalone ? ` and ${ownManifest} is absent` : "") +
      `; run rt skills materialize, or pass --manifest explicitly`,
    {
      title: `No ${team} bindings file was found`,
      next: out.cmd("rt skills materialize"),
      details: `Looked for repos/*/packs/${team}/skills.jsonc under ${reposRoot}` + (standalone ? `, and for ${ownManifest}` : ""),
    },
  );
}

type Resolved = {
  packDir: string;
  team: string;
  // Unfiltered by --verb: the roster/stage universe is scoped by --verb once
  // inside compileTargets (across both name spaces together), not here --
  // composition (which must never truncate its binding universe on a stray
  // --verb) also reads this directly, unfiltered.
  fullRoster: VerbDef[];
  bindings: Record<string, Record<string, string>>;
  pluginRoots: PluginRoots;
  invocable: Set<string>;
  surface: SurfaceConfig | null;
  internalRoster: Set<string>;
  /** A file path, or for a render's in-memory bindings only the label diagnostics name them by. */
  manifestPath: string | null;
  manifestText: string | null;
  /** Set only for bind with no --manifest: the manifest is the base pack's own fragment. */
  base: boolean;
  provenance: Record<string, string>;
  pipelines: Record<string, string[]>;
  pipelineBindings: Record<string, BindingsMap>;
  stages: VerbDef[];
  stageEntries: Record<string, StageEntry[]>;
  repoKey: string;
  /** The mattstack checkout's short sha and dirty bit, which the lock keeps beside a target; the plain version when mattstack is not a checkout. */
  mattstackSha: string;
  mattstackDirty: 0 | 1;
  /** Built once per resolve(), so each compile run starts with nothing missing or used; null for a pack with no plugin identity. */
  teamContext: TeamContext | null;
  /** `<plugin>:<root id>` of every block tree a compile in this run resolved props for. */
  claimedTrees: Set<string>;
  /** Read once per resolve(); `planUnits` refuses a run that writes or checks a unit without it. */
  identity: PackIdentity;
  /** The pack's own fragment sets `"husks": true`: a compile into the pack writes husks, a render writes full skills. */
  husks: boolean;
};

function readHusks(packDir: string): boolean {
  const path = join(packDir, "pack", "skills.jsonc");
  const text = readIfPresent(path);
  if (text === null) return false;
  try {
    return parseFragment(text, path).husks === true;
  } catch (err) {
    if (err instanceof FragmentError) throw new SkillsUsageError(err.message);
    throw err;
  }
}

/**
 * Internal roster tokens mirror invocableRoster's "<team>:<name>" shape so
 * they line up with body-prose tokens and fill bindings. A dir under
 * <packDir>/skills/ not (yet) named in surface.jsonc's public list is
 * internal by default -- this is what lets a fill inline through the
 * transition window before it physically moves. Non-public stub verbs seed
 * the roster too: a retired verb's dir is deleted, so the dir scan alone
 * would let dangling references to it slip through. attachments/ dirs seed
 * it as well: `surface apply` moves a skill there once it goes internal, so
 * without this a name that migrated from skills/ to attachments/ falls out
 * of the roster and a body token naming it downgrades from a compile error
 * to a mere "not invocable" warning.
 */
function computeInternalRoster(
  team: string,
  packDir: string,
  surface: SurfaceConfig | null,
  fullRoster: VerbDef[],
): Set<string> {
  const internal = new Set<string>();
  if (!surface) return internal;
  const publicSet = new Set(surface.public);
  for (const name of enumerateRegistered(packDir).keys()) {
    if (!publicSet.has(name)) internal.add(`${team}:${name}`);
  }
  for (const name of enumerateSkillEntries(join(packDir, "attachments")).keys()) {
    if (!publicSet.has(name)) internal.add(`${team}:${name}`);
  }
  for (const verb of fullRoster) {
    if (!publicSet.has(verb.name)) internal.add(`${team}:${verb.name}`);
  }
  return internal;
}

async function resolve(flags: Flags): Promise<Resolved> {
  const mattstackRoot = flags.mattstackDir ?? mattstackHome();
  const { team, packDir } = await resolvePack(flags);

  let fullRoster: VerbDef[];
  try {
    fullRoster = readVerbRoster(packDir);
  } catch (err) {
    throw new SkillsUsageError((err as Error).message);
  }
  // A pack with no verb roster needs no manifest: bindings only feed compile targets.
  const manifestPath = fullRoster.length === 0
    ? null
    : flags.manifestText !== undefined
      ? `${team} team bindings`
      : (flags.manifest ?? findDefaultManifest(mattstackRoot, team, packDir, flags.repo, flags.bind === true));
  const manifestText = manifestPath === null ? null : (flags.manifestText ?? readFileSync(manifestPath, "utf8"));
  const base = flags.bind === true && flags.manifest === null && isBasePack(realInitFs, packDir);
  const bindings = manifestText !== null ? manifestBindingsOf(manifestText) : {};
  const provenance = manifestText !== null ? readManifestProvenance(manifestText) : {};
  // No compile targets means nothing needs plugin roots or the invocable roster;
  // skipping the `claude plugin list` subprocess keeps rosterless packs usable
  // even where the Claude CLI is absent. A husk pack renders with mattstack even with no verbs.
  const husks = readHusks(packDir);
  const pluginRoots: PluginRoots = fullRoster.length === 0 && !husks
    ? { byName: {}, list: [] }
    : flags.pluginRoots
      ? { ...flags.pluginRoots, byName: { ...flags.pluginRoots.byName } }
      : flags.mattstackDir
      ? resolvePluginRootsFromDir(mattstackRoot)
      : resolvePluginRoots();
  // The pack being compiled is the plugin its own fills are bound as. The installed
  // cache is the previous release of it, so reading fills from there inlines stale
  // bodies and pins their version token one release behind -- every `check` after a
  // release would report stale until the next bump.
  const self = packPluginIdentity(packDir);
  if (self && fullRoster.length > 0) pluginRoots.byName[self.name] = { dir: packDir, version: self.version };
  const invocable = fullRoster.length === 0 ? new Set<string>() : invocableRoster(pluginRoots);
  // After the invocable roster: a base pack is never installed, so nothing in it is invocable.
  const packOrg = fullRoster.length > 0 ? orgOfPackDir(packDir) : null;
  if (packOrg) {
    for (const baseRoot of orgBasePackRoots(packOrg.root)) {
      if (baseRoot.name === self?.name) continue;
      if (pluginRoots.byName[baseRoot.name]) {
        throw new SkillsUsageError(`org base pack ${baseRoot.name} has the same name as an installed plugin`, {
          title: "An org base pack has the same name as an installed plugin",
          details: `Rename the base pack folder ${baseRoot.dir} so its fills do not replace ${baseRoot.name}'s.`,
        });
      }
      pluginRoots.byName[baseRoot.name] = { dir: baseRoot.dir, version: baseRoot.version, baseVersion: baseRoot.baseVersion };
      (pluginRoots.folderOnly ??= new Set()).add(baseRoot.name);
    }
  }
  const surface = readSurface(packDir);
  const internalRoster = computeInternalRoster(team, packDir, surface, fullRoster);

  const normalized = manifestText !== null ? manifestPipelinesOf(manifestText) : { stages: {}, bindings: {} };
  const pipelines = normalized.stages;
  const pipelineBindings = normalized.bindings;
  const layeredManifest = manifestText !== null ? layeredFromManifest(manifestText) : { layered: {}, pipelineLayered: {} };
  let stages: VerbDef[];
  try {
    stages = stageRoster(pipelines, layeredManifest.pipelineLayered, layeredManifest.layered);
  } catch (err) {
    throw new SkillsUsageError((err as Error).message);
  }
  const repoKey = flags.repoKey ?? (manifestPath ? manifestRepoKey(manifestPath) : "");
  const { sha: mattstackSha, dirty: mattstackDirty } = mattstackProvenance(pipelines, pluginRoots.byName.mattstack);
  let stageEntries: Record<string, StageEntry[]>;
  try {
    const copies = new Set(stages.filter((s) => s.pipeline !== undefined).map((s) => s.name));
    stageEntries = buildStageEntries({ pipelines, pluginRoots, publicSet: surface ? new Set(surface.public) : null, copies });
  } catch (err) {
    if ((err as Error).cause instanceof NotABlockTreeError) throw new StaleEngineError((err as Error).message);
    throw new SkillsUsageError((err as Error).message);
  }

  let teamContext: TeamContext | null = null;
  if (self) {
    try {
      teamContext = newTeamContext(readTeamValues(packDir, self.name, self.version), pluginRoots.folderOnly ?? new Set());
    } catch (err) {
      throw new SkillsUsageError((err as Error).message);
    }
  }

  return {
    packDir, team, fullRoster, bindings, pluginRoots, invocable, surface, internalRoster, manifestPath, manifestText, base, provenance,
    pipelines, pipelineBindings, stages, stageEntries, repoKey, mattstackSha, mattstackDirty, teamContext,
    claimedTrees: new Set<string>(), identity: readPackIdentity(packDir), husks,
  };
}

/** The `{{include:<name>}}` names written directly in these bodies; an include's own includes are not followed. */
function includeNames(bodies: string[]): string[] {
  const names: string[] = [];
  for (const body of bodies) {
    for (const p of findPlaceholders(body)) {
      if (p.kind === "include" && p.arg && !names.includes(p.arg)) names.push(p.arg);
    }
  }
  return names;
}

/** Every block's text, joined, for the scans that look for one placeholder anywhere in an engine. */
function stepText(step: StepSource): string {
  return walk(step.tree).map((b) => b.text).join("\n");
}

/** Block text names includes, and an include tree's text names more, so the walk follows tree includes until none is new. */
function loadBlockIncludes(tree: BlockTree, resolved: Resolved, loaded: Record<string, AttachmentSource> = {}): Record<string, AttachmentSource> {
  const queue = includeSitesIn(tree);
  while (queue.length > 0) {
    const { name, ...at } = queue.shift()!;
    if (Object.hasOwn(loaded, name)) continue;
    try {
      loaded[name] = loadInclude(name, resolved.pluginRoots);
    } catch (err) {
      if (err instanceof BlockError) throw err;
      throw new BlockError([{ ...at, code: "fill-missing", message: (err as Error).message }]);
    }
    const inner = loaded[name]!.tree;
    if (inner) queue.push(...includeSitesIn(inner));
  }
  return loaded;
}

/**
 * An inlined value's own `{{include}}` lines name flat includes and trees
 * alike; a tree it names is walked like a block's include. Returns whether
 * anything new loaded, since a new tree's props need values of their own.
 */
function loadValueIncludes(values: BlockValues, loaded: Record<string, AttachmentSource>, resolved: Resolved, where: string): boolean {
  const bodies = [...values.values()].flatMap((props) => [...props.values()].flatMap((v) => v.sources.filter((s) => s.mode === "inline").map((s) => s.fill.body)));
  let grew = false;
  for (const name of includeNames(bodies)) {
    if (Object.hasOwn(loaded, name)) continue;
    try {
      loaded[name] = loadInclude(name, resolved.pluginRoots);
    } catch (err) {
      throw new SkillsUsageError(`${where}: ${(err as Error).message}`);
    }
    grew = true;
    const inner = loaded[name]!.tree;
    if (inner) loadBlockIncludes(inner, resolved, loaded);
  }
  return grew;
}

/** Values can name includes whose trees carry props of their own, so includes and values grow together until no value names anything new. */
function loadIncludesAndValues(step: StepSource, resolved: Resolved, where: string, pipeline?: string): { includes: Record<string, AttachmentSource>; values: BlockValues } {
  const includes = loadBlockIncludes(step.tree, resolved);
  let values = loadPropValuesFor(step, resolved, where, pipeline, includes);
  while (loadValueIncludes(values, includes, resolved, where)) values = loadPropValuesFor(step, resolved, where, pipeline, includes);
  return { includes, values };
}

/** Every block's prop values, the engine's and its tree includes', from each layer the manifest records; keys come from `effectiveBindings`. */
function loadPropValuesFor(
  step: StepSource,
  resolved: Resolved,
  where: string,
  pipeline?: string,
  includes: Record<string, AttachmentSource> = {},
): BlockValues {
  const path = resolved.manifestPath;
  const text = resolved.manifestText;
  const { layered, pipelineLayered } = path !== null && text !== null ? layeredFromManifest(text) : { layered: {}, pipelineLayered: {} };
  const trees = [
    { tree: step.tree, plugin: step.plugin, version: step.version },
    ...Object.values(includes).flatMap((inc) => (inc.tree ? [{ tree: inc.tree, plugin: inc.plugin, version: inc.version }] : [])),
  ];
  for (const { tree, plugin } of trees) resolved.claimedTrees.add(`${plugin}:${tree.root.id}`);
  try {
    return blockPropValues(
      trees,
      {
        layered,
        manifest: path !== null && text !== null ? { path, text } : null,
        pipelineSections: pipelineLayered,
        ...(pipeline !== undefined && Object.hasOwn(pipelineLayered, pipeline) ? { pipeline, pipelineLayered: pipelineLayered[pipeline] } : {}),
      },
      (binding, prop) => loadAttachment(binding, prop, resolved.pluginRoots),
      resolved.internalRoster,
    );
  } catch (err) {
    if (err instanceof BlockError) throw new SkillsUsageError(err.message);
    throw new SkillsUsageError(`${where}: ${(err as Error).message}`);
  }
}

/** Run once every verb has compiled: only then has every tree a binding key could name been loaded. */
function unclaimedBlockKeyErrors(resolved: Resolved): string[] {
  const path = resolved.manifestPath;
  const text = resolved.manifestText;
  if (path === null || text === null) return [];
  const { layered, pipelineLayered } = layeredFromManifest(text);
  const bindings = { layered, pipelineSections: pipelineLayered, manifest: { path, text } };
  return unclaimedBlockKeys(bindings, resolved.claimedTrees).map(formatDiagnostic);
}

/** Every stage's own rules plus its bound fills' rules; unioned into the orchestrator because a stage read as a file loads no frontmatter of its own. */
function stageAllowedToolsFor(resolved: Resolved, entries: Record<string, StageEntry[]>): string[] {
  const rules: string[] = [];
  const seen = new Set<string>();
  for (const [type, list] of Object.entries(entries)) {
    for (const entry of list) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      const step = loadStepSource(entry.engine, resolved.pluginRoots);
      rules.push(...step.allowedTools);
      const { values } = loadIncludesAndValues(step, resolved, `stage "${entry.name}"`, type);
      for (const props of values.values()) {
        for (const value of props.values()) {
          for (const { fill } of value.sources) {
            assertNoTeamMarkerInAllowedTools(fill);
            rules.push(...fill.allowedTools);
          }
        }
      }
    }
  }
  return rules;
}

class PackIdentityError extends SkillsUsageError {}

function identityRefusal(identity: Extract<PackIdentity, { ok: false }>): PackIdentityError {
  return new PackIdentityError(`${identity.file} ${identity.fault}; every compiled skill is stamped with the pack's name and version`, {
    title: `This pack's plugin.json ${identity.fault.split(":")[0]}`,
    why: "Each compiled skill is stamped with its pack's name and version, so its pointers resolve against the copy that is installed.",
    next: ["Fix it, then run ", out.cmd("rt skills compile")],
    details: identity.file,
  });
}

/** The identity a read-only view keys with when it has one; such a view never refuses for want of it. */
function identityIfAny(resolved: Resolved): Identity | null {
  return resolved.identity.ok ? resolved.identity : null;
}

/**
 * A view of one target shows its files as a compile would write them: the
 * units it reads lend the maps their last compile wrote, as in a scoped
 * `--verb` compile. A conflict leaves the files unclosed; compile reports it.
 */
function closedViewFiles(resolved: Resolved, target: CompileTarget, files: CompiledFile[], pointers: CompileResult["pointers"], verbSides: Record<string, Side>, planned: PlannedAttachments, mapsFrom: string = resolved.packDir): CompiledFile[] {
  const identity = identityIfAny(resolved);
  if (!identity || !pointers) return files;
  try {
    const { maps } = attachMaps({ packDir: mapsFrom, identity, units: unitTableOf(verbSides, emittedUnits(planned)), compiled: [{ leaf: target.verb.name, files, pointers }], emits: [] });
    return withMapFile(files, maps.get(target.verb.name));
  } catch (err) {
    if (err instanceof PointerConflictError) return files;
    throw err;
  }
}

/** A fresh resolve adds the org base packs again and refuses one it already holds. */
function rootsForRender(roots: PluginRoots): PluginRoots {
  const { folderOnly, ...rest } = roots;
  return { ...rest, byName: Object.fromEntries(Object.entries(roots.byName).filter(([name]) => !folderOnly?.has(name))) };
}

/**
 * The bindings a husk pack's working render uses. A member's Mac renders with
 * the team's bindings, never the publisher's personal overrides, so a pack in
 * an org clone renders with those too; anywhere else, with the manifest the
 * pack resolved.
 */
export function huskCheckBindings(resolved: Pick<Resolved, "packDir" | "manifestText" | "repoKey" | "pluginRoots">): { text: string; repoKey: string } | { error: string } {
  const fallback = { text: resolved.manifestText ?? "", repoKey: resolved.repoKey };
  const probes = createRealProbes();
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  const zone = readZonesFrom(probes, join(mattstackHome(), "orgs")).find((z) => z.hasPack && real(zonePackDir(z)) === real(resolved.packDir));
  const engine = resolved.pluginRoots.byName.mattstack?.dir;
  if (!zone || engine === undefined) return fallback;
  const bound = teamBindings({ fs: probes, mattstackRoot: mattstackHome(), enginePackDir: engine }, zone, zone.team);
  return "error" in bound ? { error: bound.error } : { text: bound.text, repoKey: bound.repoKey };
}

/**
 * A husk pack commits no compiled maps, so its views and checks read a full
 * render of the working tree instead, never the member's render cache, which
 * holds the installed version rather than uncommitted edits.
 */
async function withWorkingRender<T>(resolved: Resolved, fn: (render: { dir: string; errors: string[] }) => T): Promise<T> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rt-working-render-")));
  try {
    const bindings = huskCheckBindings(resolved);
    if ("error" in bindings) return fn({ dir, errors: [bindings.error] });
    const rendered = await renderPackInto({ packDir: resolved.packDir, manifestText: bindings.text, repoKey: bindings.repoKey, outRoot: dir, pluginRoots: rootsForRender(resolved.pluginRoots) });
    return fn({ dir, errors: rendered.ok ? [] : rendered.errors });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Where a view's sibling maps come from: the pack itself, or for a husk pack a render of its working tree. */
async function withViewMaps<T>(resolved: Resolved, fn: (mapsFrom: string) => T): Promise<T> {
  return resolved.husks ? withWorkingRender(resolved, ({ dir }) => fn(dir)) : fn(resolved.packDir);
}

/** What a compile resolved, for anatomy and blocks: the engine, its includes and every block's prop values. */
type CompileAnatomy = {
  step: StepSource;
  includes: Record<string, AttachmentSource>;
  values: BlockValues;
};

function compileVerb(
  target: CompileTarget,
  resolved: Resolved,
  emittedTargetDirs: string[],
  verbSides: Record<string, Side>,
  planned: PlannedAttachments | undefined,
  identity: Identity | null,
): CompileResult & { anatomy: CompileAnatomy } {
  const { isPublic, isStage } = target;
  let verb = target.verb;
  const where = `${isStage ? "stage" : "verb"} "${verb.name}"`;
  let step: StepSource;
  try {
    step = loadStepSource(verb.engine, resolved.pluginRoots);
  } catch (err) {
    // A block diagnostic already names its file, line and column.
    if (err instanceof BlockError) throw new SkillsUsageError(err.message);
    if (err instanceof NotABlockTreeError) throw new StaleEngineError(`${where}: ${err.message}`);
    throw new SkillsUsageError(`${where}: ${(err as Error).message}`);
  }
  if (isStage) verb = { ...verb, description: step.description };

  const entries = resolved.stageEntries;
  const allEntries = Object.values(entries).flat();
  const allStageDirs = allEntries.map((e) => e.dir);
  const stageNames = new Set(resolved.stages.map((s) => s.name));
  // Only a public roster verb is ever invoked by name, so only its ${CLAUDE_SKILL_DIR}
  // is its own directory; every other target is read as a file from a public skill.
  const stageDir = isStage
    ? hostDir(verb.name, isPublic ? "skills" : "attachments")
    : isPublic ? null : hostDir(verb.name, "attachments");
  const internalVerbDirs = Object.entries(verbSides)
    .filter(([name, side]) => side === "attachments" && !stageNames.has(name))
    .map(([name]) => hostDir(name, "attachments"));
  const isOrchestrator = findPlaceholders(stepText(step)).some((p) => p.kind === "pipeline.stages");
  const pipeline = !isStage && rendersTable(step) ? verbPipeline(verb, resolved.pipelines).pipeline : null;

  const opts = (includes: Record<string, AttachmentSource>): CompileSkillOpts => ({
    internalRoster: resolved.internalRoster,
    includes,
    pipelines: entries,
    repoKey: resolved.repoKey,
    stageDir,
    stageAllowedTools: isOrchestrator ? stageAllowedToolsFor(resolved, entries) : [],
    emittedSiblingDirs: [...allStageDirs, ...internalVerbDirs],
    packRoot: resolved.packDir,
    team: resolved.teamContext,
    compiledDir: outDirFor(resolved.packDir, verb.name, isPublic),
    emittedTargetDirs,
    where,
    verbSides,
    side: isPublic ? "skills" : "attachments",
    plannedAttachments: planned,
    pipeline,
    loadInclude: (name) => loadInclude(name, resolved.pluginRoots),
    packName: identity?.name ?? resolved.team,
    ...(identity ? { identity, units: unitTableOf(verbSides, emittedUnits(planned)) } : {}),
  });

  try {
    const { includes, values } = loadIncludesAndValues(step, resolved, where, isStage ? verb.pipeline : undefined);
    const result = compileBlockSkill(verb, step, values, resolved.invocable, opts(includes));
    if (result.diagnostics.length > 0) throw new BlockError(result.diagnostics);
    // An orchestrator reads its pipeline's stages by path, so they join its reads whether or not a placeholder recorded them.
    const stageReads = stageReadsOf(entries, pipeline, isOrchestrator);
    const pointers = result.pointers && { ...result.pointers, reads: dedupePreserveOrder([...result.pointers.reads, ...stageReads]) };
    return { ...result, ...(pointers ? { pointers } : {}), anatomy: { step, includes, values } };
  } catch (err) {
    if (err instanceof BlockError) throw new SkillsUsageError(err.message);
    const message = (err as Error).message;
    // loadPropValuesFor/loadValueIncludes's SkillsUsageError already carries
    // this same `where` prefix; a bare Error from compileBlockSkill (e.g. a
    // fill's own illegal placeholder) never does, and would otherwise surface
    // with no verb or stage named at all.
    const isPrefixed = err instanceof SkillsUsageError || message.startsWith(`${where}: `);
    throw new SkillsUsageError(isPrefixed ? message : `${where}: ${message}`);
  }
}

/** The files a compile wrote and removed, pack-relative, so a caller commits exactly them and nothing that merely sits beside them. */
export type CompileWrites = { written: string[]; removed: string[] };

function packRelativeFiles(packDir: string, dir: string, files: string[]): string[] {
  const rel = relativePath(packDir, dir).split(sep).join("/");
  return files.map((f) => `${rel}/${f}`);
}

/** Sweeps a stale compiled dir, reporting each file it held as removed. */
function removeCompiledDir(packDir: string, dir: string, into: CompileWrites): void {
  into.removed.push(...packRelativeFiles(packDir, dir, listFilesRecursive(dir)));
  rmSync(dir, { recursive: true, force: true });
}

/** Removes an emitted base unit; a group folder goes with its last unit only when nothing else is left in it. */
function removeEmittedUnit(packDir: string, rel: string, into: CompileWrites): void {
  removeCompiledDir(packDir, join(packDir, "attachments", rel), into);
  const slash = rel.indexOf("/");
  if (slash < 0) return;
  const groupDir = join(packDir, "attachments", rel.slice(0, slash));
  if (existsSync(groupDir) && readdirSync(groupDir).length === 0) rmdirSync(groupDir);
}

function writeCompiledVerb(packDir: string, outDir: string, result: { files: CompiledFile[] }, into: CompileWrites): void {
  const before = listFilesRecursive(outDir);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  for (const file of result.files) {
    const dest = join(outDir, file.path);
    mkdirSync(dirname(dest), { recursive: true });
    if ("content" in file) {
      writeFileSync(dest, file.content);
    } else {
      copyFileSync(file.copyFrom, dest);
      chmodSync(dest, statSync(file.copyFrom).mode);
    }
  }
  const written = new Set(result.files.map((f) => f.path));
  into.written.push(...packRelativeFiles(packDir, outDir, [...written]));
  into.removed.push(...packRelativeFiles(packDir, outDir, before.filter((f) => !written.has(f))));
}

type CompileVerbStatus = "compiled" | "errored";
type CompileVerbRow = {
  name: string;
  status: CompileVerbStatus;
  files: { path: string }[];
  warnings: string[];
  errors: string[];
  side: Side;
};

type CompileOutcome = { ok: true; result: CompileResult } | { ok: false; message: string; staleEngine?: boolean };

/**
 * compileVerb fails two ways: it throws (loadStepSource/loadAttachment/
 * compileBlockSkill's lints and prop resolution), or it returns a result whose
 * errors[] is non-empty (lintInternalRoster only). Every skillsCompile mode
 * needs both outcomes as data rather than a thrown SkillsUsageError -- --json
 * and --preview to report them, the writing mode to collect every target's
 * verdict before touching disk -- so this is the one place that catches both.
 */
function tryCompileVerb(
  target: CompileTarget,
  resolved: Resolved,
  emittedTargetDirs: string[],
  verbSides: Record<string, Side>,
  planned: PlannedAttachments | undefined,
  identity: Identity | null,
): CompileOutcome {
  const { verb, isStage } = target;
  try {
    const result = compileVerb(target, resolved, emittedTargetDirs, verbSides, planned, identity);
    if (result.errors.length > 0) {
      return { ok: false, message: `${isStage ? "stage" : "verb"} "${verb.name}": ${result.errors.join("; ")}` };
    }
    return { ok: true, result };
  } catch (err) {
    return { ok: false, message: (err as Error).message, ...(err instanceof StaleEngineError ? { staleEngine: true } : {}) };
  }
}

/** What `run-start` puts in the run record before the first stage runs; every other field has to be produced by a stage. */
const PIPELINE_SEED = ["work-type", "ticket", "repo", "mode"];

function pipelineChainErrors(resolved: Resolved): string[] {
  return Object.entries(resolved.stageEntries).flatMap(([type, list]) =>
    validateChain(type, list, PIPELINE_SEED),
  );
}

function rendersTable(step: StepSource): boolean {
  return findPlaceholders(stepText(step)).some((p) => p.kind === "pipeline.table");
}

/** Roster verbs whose engine renders `{{pipeline.table}}`; an engine that cannot load is compile's error to report, not this one's. */
function tableVerbs(resolved: Resolved): VerbDef[] {
  return resolved.fullRoster.filter((verb) => {
    try {
      return rendersTable(loadStepSource(verb.engine, resolved.pluginRoots));
    } catch {
      return false;
    }
  });
}

type VerbPipeline = { pipeline: string; error: null } | { pipeline: null; error: string };

function verbPipeline(verb: VerbDef, pipelines: Record<string, string[]>): VerbPipeline {
  if (verb.pipeline !== undefined) {
    const nameError = pipelineNameError(verb.pipeline);
    if (nameError) return { pipeline: null, error: nameError };
    if (!Object.hasOwn(pipelines, verb.pipeline)) {
      return { pipeline: null, error: `verb "${verb.name}" runs pipeline "${verb.pipeline}", which the manifest does not declare` };
    }
    return { pipeline: verb.pipeline, error: null };
  }
  const fallback = defaultPipeline(pipelines);
  if (fallback !== null) return { pipeline: fallback, error: null };
  return Object.keys(pipelines).length === 0
    ? { pipeline: null, error: `verb "${verb.name}" names no pipeline and the manifest declares none` }
    : { pipeline: null, error: `verb "${verb.name}" names no pipeline and the manifest declares several with none named feature` };
}

/** The work digraph walks back to implement, holds against watch-ci, and needs `mr` and `ci`, so a pipeline it runs needs these stages. */
function runsAsWork(entries: StageEntry[]): boolean {
  const engines = entries.map((e) => e.engine);
  return engines[0] === "stage-provision" && engines.at(-1) === "stage-watch-ci" && engines.includes("stage-implement") && engines.includes("stage-ship");
}

/** Every pack-level pipeline error compile refuses on and check reports, so a placeholder never has to throw one. */
function pipelineErrors(resolved: Resolved): string[] {
  const errors = pipelineChainErrors(resolved);
  for (const [type, refs] of Object.entries(resolved.pipelineBindings)) {
    const stages = Object.hasOwn(resolved.pipelines, type) ? resolved.pipelines[type]! : null;
    if (!stages) {
      errors.push(`pipeline "${type}" has bindings but no layer gives it stages`);
      continue;
    }
    for (const ref of Object.keys(refs)) {
      if (!stages.includes(engineRefOf(ref))) errors.push(`pipeline "${type}" binds ${ref} but does not list it`);
    }
  }
  const shaped = new Set<string>();
  for (const verb of tableVerbs(resolved)) {
    const run = verbPipeline(verb, resolved.pipelines);
    if (run.error !== null) {
      errors.push(run.error);
      continue;
    }
    if (shaped.has(run.pipeline)) continue;
    shaped.add(run.pipeline);
    if (!runsAsWork(resolved.stageEntries[run.pipeline] ?? [])) {
      errors.push(`pipeline "${run.pipeline}" must start with stage-provision, end with stage-watch-ci, and include stage-implement and stage-ship`);
    }
  }
  return errors;
}

type CompileTarget = { verb: VerbDef; isPublic: boolean; isStage: boolean };

type CompilePlan = { targets: CompileTarget[]; verbSides: Record<string, Side>; knownTargetDirs: string[] };

/**
 * A roster verb keeps today's default-public rule; a stage is internal
 * unless surface.jsonc names it explicitly. `verbFilter` (--verb) scopes
 * both name spaces together, in the order named: `--verb stage-plan`
 * targets exactly that stage, `--verb work` targets exactly that roster
 * verb -- neither pulls in every stage a pipeline declares, which is what
 * `resolved.stages` being unfiltered would otherwise do to --preview's
 * one-body contract and to a scoped compile/check. `verbSides` is built
 * before the filter applies: a scoped compile still exempts the host dirs
 * of, and renders {{verb.path}} to, targets it is not emitting.
 */
function compileTargets(resolved: Resolved, publicSet: Set<string> | null, verbFilter: string[] | null): CompilePlan {
  const rosterNames = new Set(resolved.fullRoster.map((v) => v.name));
  for (const stage of resolved.stages) {
    if (rosterNames.has(stage.name)) {
      throw new SkillsUsageError(`"${stage.name}" is both a roster verb and a pipeline stage; a name may be one or the other`);
    }
  }

  const all: CompileTarget[] = [
    ...resolved.fullRoster.map((verb) => ({ verb, isPublic: !publicSet || publicSet.has(verb.name), isStage: false })),
    ...resolved.stages.map((verb) => ({ verb, isPublic: publicSet?.has(verb.name) ?? false, isStage: true })),
  ];
  const verbSides: Record<string, Side> = {};
  for (const t of all) verbSides[t.verb.name] = t.isPublic ? "skills" : "attachments";
  const knownTargetDirs = targetOutDirs(resolved, all);
  if (!verbFilter) return { targets: all, verbSides, knownTargetDirs };

  const byName = new Map(all.map((t) => [t.verb.name, t]));
  const targets = verbFilter.map((name) => {
    const target = byName.get(name);
    if (!target) throw new SkillsUsageError(`verb "${name}" not found in roster or pipeline stages`);
    return target;
  });
  return { targets, verbSides, knownTargetDirs };
}

/** Sections and param values land in base text after its own check, so theirs runs on them where they are written. */
function teamInputErrors(resolved: Resolved, verbSides: Record<string, Side>, planned: PlannedAttachments): string[] {
  if (!resolved.teamContext) return [];
  const view = { verbSides, packRoot: resolved.packDir, plannedAttachments: planned };
  const fix = { verbs: new Set(Object.keys(verbSides)), packSource: (arg: string) => packPathResolves(view, arg) };
  return teamInputPathDiagnostics(resolved.packDir, fix).map(formatDiagnostic);
}

/** A pack that extends a base only for its fills copies nothing, so it needs no plugin name; one that would copy an attachment does. */
function basePlanFor(resolved: Resolved, verbSides: Record<string, Side>): BaseAttachmentPlan {
  const pluginName = packPluginIdentity(resolved.packDir)?.name;
  const plan = planBaseAttachments({
    packDir: resolved.packDir,
    packName: pluginName ?? resolved.team,
    verbSides,
    team: resolved.teamContext,
    loadInclude: (name) => loadInclude(name, resolved.pluginRoots),
    identity: identityIfAny(resolved),
    publicNames: new Set(resolved.surface?.public ?? []),
  });
  if (pluginName || plan.base === null || plan.emits.length === 0) return plan;
  return { base: null, emits: [], kept: [], stale: [], retired: [], doors: [], staleDoors: [], errors: [`${resolved.team} extends ${plan.base.name}, but it has no .claude-plugin/plugin.json name to give {{pack.name}}`] };
}

/** What a compile or check writes or reads: its targets, the base plan, and the identity each unit's id is stamped with. */
type UnitPlan = CompilePlan & { base: BaseAttachmentPlan; identity: Identity | null };

/**
 * The one place a run that writes or checks a unit, a target or a base copy,
 * refuses without a usable plugin.json. A run with no unit needs no identity.
 */
function planUnits(resolved: Resolved, verbFilter: string[] | null): UnitPlan {
  const publicSet = resolved.surface ? new Set(resolved.surface.public) : null;
  const targets = compileTargets(resolved, publicSet, verbFilter);
  const base = basePlanFor(resolved, targets.verbSides);
  if (targets.targets.length === 0 && base.emits.length === 0) return { ...targets, base, identity: null };
  if (!resolved.identity.ok) throw identityRefusal(resolved.identity);
  return { ...targets, base, identity: resolved.identity };
}

function requireBasePlan(resolved: Resolved, verbSides: Record<string, Side>): BaseAttachmentPlan {
  return refuseBaseErrors(basePlanFor(resolved, verbSides));
}

function refuseBaseErrors(plan: BaseAttachmentPlan): BaseAttachmentPlan {
  if (plan.errors.length > 0) {
    const errors = plan.errors.join("\n");
    throw new SkillsUsageError(errors, { title: "This pack's base cannot be used", details: errors });
  }
  return plan;
}

/** Paths stay pack-relative: they are what a field-contract error prints. */
function compiledDocsOf(outcomes: { target: CompileTarget; outcome: CompileOutcome }[], emits: EmittedAttachment[] = []): CompiledDoc[] {
  const docs: CompiledDoc[] = [];
  const add = (dir: string, files: CompiledFile[]) => {
    for (const file of files) {
      if (!file.path.endsWith(".md")) continue;
      docs.push({ path: `${dir}/${file.path}`, text: "content" in file ? file.content : readFileSync(file.copyFrom, "utf8") });
    }
  };
  for (const { target, outcome } of outcomes) {
    if (outcome.ok) add(`${target.isPublic ? "skills" : "attachments"}/${target.verb.name}`, outcome.result.files);
  }
  for (const emit of emits) add(`attachments/${emit.name}`, emit.files);
  return docs;
}

function readIfPresent(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The team pack's generated floor mirrors the engine it compiled against; the mattstack pack's own floor is hand-maintained and never written here.
 * A husk pack carries no engine text, so its floor is the husk release and its own rule-based needs.
 */
export function floorWrite(
  resolved: { packDir: string; pluginRoots: PluginRoots },
  readFile: (path: string) => string | null,
  write: boolean,
  usesTeamMarkers: boolean,
  carriesKeys = false,
  husks = false,
): { written: string[]; removed: string[]; stale: boolean } {
  const engineDir = resolved.pluginRoots.byName.mattstack?.dir ?? null;
  if (engineDir !== null && resolvePath(engineDir) === resolvePath(resolved.packDir)) return { written: [], removed: [], stale: false };
  if (!husks && engineDir === null && !usesTeamMarkers && !carriesKeys) return { written: [], removed: [], stale: false };
  const engineFloor = husks ? HUSKS_MIN_ENGINE : engineDir === null ? null : readFloor(readFile, engineDir);
  const raises = [...(usesTeamMarkers ? [TEAM_MARKERS_MIN_ENGINE] : []), ...(carriesKeys ? [POINTER_KEYS_MIN_ENGINE, VERSIONLESS_IDS_MIN_ENGINE] : [])];
  const floor = raises.reduce<string | null>((high, v) => (high === null || compareVersions(high, v) < 0 ? v : high), engineFloor);
  const target = join(resolved.packDir, FLOOR_REL);
  const current = readFile(target);
  const want = floor === null ? null : JSON.stringify({ minEngine: floor }) + "\n";
  const same = want === null ? current === null : current !== null && readFloor(readFile, resolved.packDir) === floor;
  if (same) return { written: [], removed: [], stale: false };
  if (!write) return { written: [], removed: [], stale: true };
  if (want === null) {
    rmSync(target, { force: true });
    return { written: [], removed: [FLOOR_REL], stale: false };
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, want);
  return { written: [FLOOR_REL], removed: [], stale: false };
}

function lockTarget(packDir: string, name: string, isPublic: boolean): string {
  return relativePath(packDir, outDirFor(packDir, name, isPublic));
}

/** The lock entries of the targets this compile wrote; mattstack compiled from a git tree keeps its sha beside its plain version. */
function compiledLockOf(resolved: Resolved, outcomes: { target: CompileTarget; outcome: CompileOutcome }[], base: BaseAttachmentPlan): CompiledLock {
  const lock: CompiledLock = { targets: {}, bases: {}, mattstackSha: {}, mattstackDirty: {} };
  if (base.base?.version && (base.emits.length > 0 || base.doors.length > 0)) lock.bases[base.base.name] = base.base.version;
  const mattstack = resolved.pluginRoots.byName.mattstack;
  const fromGitTree = mattstack !== undefined && resolved.mattstackSha !== "" && resolved.mattstackSha !== mattstack.version;
  for (const { target, outcome } of outcomes) {
    if (!outcome.ok) continue;
    const key = lockTarget(resolved.packDir, target.verb.name, target.isPublic);
    const texts = outcome.result.files.flatMap((f) => ("content" in f ? [f.content] : []));
    lock.targets[key] = lockEntryOf(texts, (plugin) => resolved.pluginRoots.byName[plugin]?.version);
    if (fromGitTree) {
      lock.mattstackSha[key] = resolved.mattstackSha;
      lock.mattstackDirty[key] = resolved.mattstackDirty;
    }
  }
  return lock;
}

/**
 * A husk pack's lock keeps bases and no per-target versions. `builtWith`
 * moves only when the sources differ from the ones it last recorded, so a
 * mattstack bump alone changes nothing committed.
 */
function huskLockOf(resolved: Resolved, current: CompiledLock, base: BaseAttachmentPlan): CompiledLock {
  const sourcesHash = inputHash(resolved.packDir, base.base?.dir ?? null, "");
  const moved = current.sourcesHash !== sourcesHash;
  return {
    targets: {},
    bases: { ...current.bases, ...compiledLockOf(resolved, [], base).bases },
    mattstackSha: {},
    mattstackDirty: {},
    builtWith: moved ? resolved.pluginRoots.byName.mattstack?.version : current.builtWith,
    sourcesHash,
  };
}

/** A husk target keeps only its SKILL.md, reduced to a husk. */
function huskFiles(files: CompiledFile[], id: string): { files: CompiledFile[] } {
  const skillMd = files.find((f) => f.path === "SKILL.md");
  const text = skillMd === undefined ? "" : "content" in skillMd ? skillMd.content : readFileSync(skillMd.copyFrom, "utf8");
  return { files: [{ path: "SKILL.md", content: huskFor(text, id) }] };
}

/**
 * What a husk pack commits of a base unit: nothing, except a board fill's
 * husk, since the board opens a fill from the installed copy by path. Its
 * compiled.json keeps the copy marked as the base's and carries no map, so
 * skills_resolve reads the fill's pointers from the render.
 */
function huskEmitFiles(e: EmittedAttachment, id: string): CompiledFile[] | null {
  if (!e.board || !e.source) return null;
  return [...huskFiles(e.files, id).files, { path: PROVENANCE_FILE, content: JSON.stringify({ base: e.source.base, files: ["SKILL.md"] }, null, 2) + "\n" }];
}

const STAGE_COPY_DIR_RE = /^stage-[a-z0-9-]+--[a-z][a-z0-9-]*$/;

/**
 * Compiled stage copies no target claims any more. `verbSides` must be the
 * full target set from compileTargets: a --verb-scoped set would leave live
 * copies unclaimed, and the caller deletes what this returns.
 */
function staleStageCopies(packDir: string, verbSides: Record<string, Side>): { name: string; dir: string }[] {
  const stale: { name: string; dir: string }[] = [];
  for (const side of ["attachments", "skills"] as const) {
    const sideDir = join(packDir, side);
    if (!existsSync(sideDir)) continue;
    for (const entry of readdirSync(sideDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !STAGE_COPY_DIR_RE.test(entry.name) || Object.hasOwn(verbSides, entry.name)) continue;
      const dir = join(sideDir, entry.name);
      if (hasCompiledHeader(dir)) stale.push({ name: entry.name, dir });
    }
  }
  return stale;
}

/**
 * The real-write path shared by skillsCompile and compilePackAll: compiles
 * every target, writes on success (sweeping a stale other-side dir first),
 * and scans for misplaced entries. `write` false is skillsCompile's
 * --dry-run -- outcomes and misplaced are still computed so both callers see
 * what a real run would do, but writeCompiledVerb never runs. No printing
 * and no process.exit here: callers own how outcomes/failures/misplaced
 * become human or JSON output and how the process exits.
 */
function performCompile(resolved: Resolved, verbFilter: string[] | null, write: boolean, units: UnitPlan, renderInto: string | null = null): {
  outcomes: { target: CompileTarget; outcome: CompileOutcome }[];
  failures: string[];
  misplaced: string[];
  writes: CompileWrites;
  emitted: EmittedRow[];
  staleCopies: string[];
  removedCopies: string[];
  fieldContract: string[];
  unclaimedBlockKeys: string[];
  missing: MissingMarker[];
  unusedParams: string[];
  /** The closure found two units claiming one key: a full compile writes every unit from one table again. */
  pointerConflict: boolean;
} {
  // A render writes a fresh tree: nothing in the pack is swept, owned or bookkept.
  const intoPack = renderInto === null;
  const husks = intoPack && resolved.husks;
  const outRoot = renderInto ?? resolved.packDir;
  if (write && intoPack) refuseUnlessPackOwned(resolved.packDir);
  const publicSet = resolved.surface ? new Set(resolved.surface.public) : null;
  const { targets, verbSides, knownTargetDirs, base: plan, identity } = units;
  // Lint accepts a relative path to any KNOWN target, not only emitted ones: a
  // scoped compile still renders {{verb.path}} to siblings it is not writing.
  const emittedTargetDirs = knownTargetDirs;

  // Every target is compiled before any is written: a run that aborts midway
  // leaves already-emitted verbs referencing stage dirs that never landed.
  const planned = plannedAttachmentsOf(plan);
  let outcomes: { target: CompileTarget; outcome: CompileOutcome }[] = targets.map(
    (target) => ({ target, outcome: tryCompileVerb(target, resolved, emittedTargetDirs, verbSides, planned, identity) }),
  );
  const failures = outcomes.flatMap(({ outcome }) => (outcome.ok ? [] : [outcome.message]));
  let emits = plan.emits;
  let pointerConflict = false;
  if (failures.length === 0 && identity) {
    try {
      const compiled = outcomes.flatMap(({ target, outcome }) => (outcome.ok ? [{ leaf: target.verb.name, ...outcome.result }] : []));
      const closed = attachMaps({ packDir: resolved.packDir, identity, units: unitTableOf(verbSides, plan.emits.map((e) => e.name)), compiled, emits: plan.emits });
      emits = closed.emits;
      outcomes = outcomes.map(({ target, outcome }) => ({
        target,
        outcome: outcome.ok ? { ok: true, result: { ...outcome.result, files: withMapFile(outcome.result.files, closed.maps.get(target.verb.name)) } } : outcome,
      }));
    } catch (err) {
      if (!(err instanceof PointerConflictError)) throw err;
      failures.push(err.message);
      pointerConflict = true;
    }
  }
  // A target that failed stopped partway, so the missing list is only whole once every target compiled.
  const missing = failures.length === 0 ? missingOf(resolved.teamContext) : [];
  failures.push(...teamInputErrors(resolved, verbSides, planned));
  let fieldContract: string[] = [];
  if (verbFilter === null && failures.length === 0 && missing.length === 0) {
    const routed = routeFieldContract(fieldContractErrors(compiledDocsOf(outcomes, plan.emits), resolved.stageEntries));
    failures.push(...routed.errors);
    // --json has no failures key, so an error-routed line rides here too or the exit-1 envelope never says why.
    fieldContract = [...routed.warnings, ...routed.errors];
  }
  const unclaimedBlockKeys = verbFilter === null && failures.length === 0 ? unclaimedBlockKeyErrors(resolved) : [];
  failures.push(...unclaimedBlockKeys);
  const unusedParams = verbFilter === null && failures.length === 0 && missing.length === 0 ? unusedParamsOf(resolved.teamContext) : [];

  const blocked = failures.length > 0 || missing.length > 0;
  const writing = write && !blocked;
  const writes: CompileWrites = { written: [], removed: [] };
  const staleCopies = blocked || !intoPack ? [] : staleStageCopies(resolved.packDir, verbSides);
  if (writing) {
    // Stale folders go before any verb writes: an internal verb may now own a freed attachments/<name>.
    if (intoPack) {
      for (const s of plan.stale) removeEmittedUnit(resolved.packDir, s.name, writes);
      for (const rel of plan.retired) removeCompiledDir(resolved.packDir, join(resolved.packDir, "attachments", rel), writes);
    }
    const idOf = (leaf: string) => unitId(identity?.name ?? resolved.team, leaf);
    for (const e of emits) {
      // A husk pack's base copies live only in each member's render.
      const husk = husks ? huskEmitFiles(e, idOf(e.name)) : null;
      if (!husks) writeCompiledVerb(outRoot, join(outRoot, "attachments", e.name), e, writes);
      else if (husk !== null) writeCompiledVerb(outRoot, join(outRoot, "attachments", e.name), { files: husk }, writes);
      else if (existsSync(join(resolved.packDir, "attachments", e.name))) removeEmittedUnit(resolved.packDir, e.name, writes);
    }
    if (intoPack) for (const name of plan.staleDoors) removeCompiledDir(resolved.packDir, join(resolved.packDir, "skills", name), writes);
    // A render serves a door's id from its base unit, so a rendered door would never be read.
    if (intoPack) for (const door of plan.doors) writeCompiledVerb(outRoot, join(outRoot, "skills", door.name), husks ? huskFiles(door.files, idOf(door.name)) : door, writes);
    for (const { target, outcome } of outcomes) {
      if (!outcome.ok) continue;
      const { verb, isPublic } = target;
      // A pack's own engine source may live at attachments/<verb>/ while
      // its door compiles into skills/<verb>/: the other side is only stale when
      // it carries the compiler header, never when it is the hand-written source.
      const stale = otherSideDir(resolved.packDir, verb.name, isPublic);
      if (intoPack && existsSync(stale) && !isHandWrittenDir(stale)) removeCompiledDir(resolved.packDir, stale, writes);
      writeCompiledVerb(outRoot, outDirFor(outRoot, verb.name, isPublic), husks ? huskFiles(outcome.result.files, idOf(verb.name)) : outcome.result, writes);
    }
  }
  if (writing && intoPack) {
    for (const copy of staleCopies) removeCompiledDir(resolved.packDir, copy.dir, writes);
    // A scoped compile sees only its own targets' markers, so it never lowers a floor a full compile raised for the rest.
    const keptRaise = verbFilter !== null && floorAtLeast(readFloor(readIfPresent, resolved.packDir), TEAM_MARKERS_MIN_ENGINE);
    const floor = floorWrite(resolved, readIfPresent, true, resolved.teamContext?.sawMarker === true || keptRaise, outcomes.length > 0 || emits.length > 0, husks);
    writes.written.push(...floor.written);
    writes.removed.push(...floor.removed);
    const current = readLock(resolved.packDir, readIfPresent);
    // A pack that turned husks off no longer records when its sources last changed.
    const next = husks ? huskLockOf(resolved, current, plan) : { ...mergeLock(current, compiledLockOf(resolved, outcomes, plan)), builtWith: undefined, sourcesHash: undefined };
    const lock = lockWrite(resolved.packDir, next, readIfPresent, true);
    writes.written.push(...lock.written);
    if (verbFilter === null) {
      const manifest = pipelinesWrite(resolved, readIfPresent, true);
      writes.written.push(...manifest.written);
      writes.removed.push(...manifest.removed);
    }
  }

  const misplaced: string[] = [];
  if (publicSet) {
    // Prediction must match what the write pass leaves behind: a target's
    // stale compiler-headed other-side dir gets swept by the real run, so
    // a dry-run must not call it misplaced. A failure-aborted run sweeps
    // nothing, so it gets no such credit -- its stale dirs stay on disk.
    const wouldBeSwept = new Set<string>();
    if (!write && !blocked) {
      for (const name of plan.staleDoors) wouldBeSwept.add(name);
      for (const { target, outcome } of outcomes) {
        if (!outcome.ok) continue;
        const stale = otherSideDir(resolved.packDir, target.verb.name, target.isPublic);
        if (existsSync(stale) && !isHandWrittenDir(stale)) wouldBeSwept.add(target.verb.name);
      }
    }
    for (const name of enumerateRegistered(resolved.packDir).keys()) {
      if (!publicSet.has(name) && !wouldBeSwept.has(name)) misplaced.push(name);
    }
  }

  // A retired folder's file that the base copy rewrites is written, not removed.
  const rewritten = new Set(writes.written);
  writes.removed = writes.removed.filter((path) => !rewritten.has(path));

  const emitted: EmittedRow[] = [
    ...plan.retired.map((name) => ({ name, removed: true as const, why: "retired" as const })),
    ...plan.emits.map((e) => ({ name: e.name, base: plan.base!.name, files: e.files.filter((f) => f.path !== PROVENANCE_FILE).length, warnings: e.warnings })),
    ...plan.kept.map((name) => ({ name, base: plan.base!.name, kept: true as const })),
    ...plan.stale.map((s) => ({ name: s.name, removed: true as const, why: s.why })),
  ];

  const staleNames = staleCopies.map((c) => c.name);
  return { outcomes, failures, misplaced, writes, emitted, staleCopies: staleNames, removedCopies: writing ? staleNames : [], fieldContract, unclaimedBlockKeys, missing, unusedParams, pointerConflict };
}

function floorAtLeast(floor: string | null, version: string): boolean {
  return floor !== null && compareVersions(floor, version) >= 0;
}

/** Params first, then sections, each by name, so the refusal and the envelope read the same on every run. */
function missingOf(team: TeamContext | null): MissingMarker[] {
  if (!team) return [];
  const byName = (a: MissingMarker, b: MissingMarker) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const all = [...team.missing.values()].map((m) => ({ ...m, askedBy: [...m.askedBy].sort() }));
  return [...all.filter((m) => m.kind === "param").sort(byName), ...all.filter((m) => m.kind === "section").sort(byName)];
}

function unusedParamsOf(team: TeamContext | null): string[] {
  if (!team) return [];
  return Object.keys(team.values.params).filter((key) => !team.used.has(key)).sort();
}

export type CompiledRow = { name: string; side: Side; files: number; warnings: string[] };

export type EmittedRow =
  | { name: string; base: string; files: number; warnings?: string[] }
  | { name: string; base: string; kept: true }
  | { name: string; removed: true; why: "dropped" | "no-base" | "retired" };

const countOf = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The field-contract lines a report shows as a warning: the pack author's words stay exact. */
function fieldContractBlocks(lines: string[], hint: string): Block[] {
  if (lines.length === 0) return [];
  return [out.line("warn", `field contract: ${countOf(lines.length, "warning", "warnings")}`, hint), out.callout("note", ...lines)];
}

export function compileBlocks(rows: CompiledRow[], writing: boolean, emitted: EmittedRow[] = [], fieldContract: string[] = []): Block[] {
  if (rows.length === 0 && emitted.length === 0) return [out.line("skipped", "Nothing to compile", "this pack has no verbs")];
  const removedWhy = (why: "dropped" | "no-base" | "retired") =>
    why === "dropped" ? "its base no longer has it" : why === "no-base" ? "this pack no longer extends a base" : "left by a verb this pack no longer compiles";
  const copies = emitted.flatMap((row) => "kept" in row
    ? [out.line("skipped", row.name, `your own copy; the one in ${row.base} is not copied`)]
    : "removed" in row
    ? [writing
      ? out.line("done", `Removed ${row.name}`, removedWhy(row.why))
      : out.line("pending", row.name, `would remove; ${removedWhy(row.why)}`)]
    : [
      writing
        ? out.line(row.warnings?.length ? "warn" : "done", `Copied ${row.name}`, `from ${row.base}, ${countOf(row.files, "file", "files")}`)
        : out.line("pending", row.name, `would copy ${countOf(row.files, "file", "files")} from ${row.base}`),
      ...(row.warnings?.length ? [out.callout("note", ...row.warnings)] : []),
    ]);
  return [...copies, ...rows.flatMap((row) => [
    writing
      ? out.line(row.warnings.some((w) => !w.startsWith("note: ")) ? "warn" : "done", `Compiled ${row.name}`, `${countOf(row.files, "file", "files")} in ${row.side}/`)
      : out.line("pending", row.name, `would write ${countOf(row.files, "file", "files")}`),
    // compile.ts writes its surface-internal notes with their own "note: " label.
    ...(row.warnings.length > 0 ? [out.callout("note", ...row.warnings.map((w) => w.replace(/^note: /, "")))] : []),
  ]), ...fieldContractBlocks(fieldContract, "advisory; the compile is not blocked")];
}

export function staleCopyBlocks(names: string[], writing: boolean): Block[] {
  const why = "no pipeline overrides its fills any more";
  return names.map((name) => writing ? out.line("done", `Removed ${name}`, why) : out.line("pending", name, `would remove; ${why}`));
}

// Field-contract lines only run once every verb compiled, so a failure list is all one kind or all the other.
export function compileFailure(failures: string[], staleEngine = false, pointerConflict = false): out.FailureInput {
  const title = failures.every((f) => f.startsWith("field contract: "))
    ? countOf(failures.length, "field-contract error", "field-contract errors")
    : `${countOf(failures.length, "verb", "verbs")} did not compile`;
  if (staleEngine) return { title, why: STALE_ENGINE_WHY, next: out.cmd(STALE_ENGINE_NEXT), details: failures.join("\n") };
  if (pointerConflict) return { title, next: ["Compile the whole pack, with no --verb: ", out.cmd("rt skills compile")], details: failures.join("\n") };
  return { title, details: failures.join("\n") };
}

export function missingValuesFailure(pack: string, missing: MissingMarker[]): out.FailureInput & { details: string } {
  const bases = [...new Set(missing.flatMap((m) => m.askedBy.map((where) => where.split(":")[0]!)))];
  const params = missing.filter((m) => m.kind === "param");
  const details = [
    ...(params.length > 0 ? [`pack/params.jsonc: ${params.map((m) => `${m.name} (${m.askedBy.join(", ")})`).join(", ")}`] : []),
    ...missing.filter((m) => m.kind === "section").map((m) => `${m.file} (${m.askedBy.join(", ")})`),
  ];
  return {
    title: `The ${pack} pack is missing values the ${bases.join(", ")} pack asks for`,
    next: ["Add them, then run ", out.cmd(`rt skills compile --pack ${pack}`)],
    details: details.join("\n"),
  };
}

/** For a verb that compiles in memory to show or compare text: a hole must never reach the screen. */
function refuseMissingValues(resolved: Resolved): void {
  const missing = missingOf(resolved.teamContext);
  if (missing.length === 0) return;
  const shown = missingValuesFailure(resolved.team, missing);
  throw new SkillsUsageError(`${shown.title}\n${shown.details}`, shown);
}

export function unusedParamBlocks(keys: string[]): Block[] {
  return keys.map((key) => out.line("warn", `pack/params.jsonc: ${key} is not asked for by any base text this pack compiles`));
}

export function misplacedFailure(names: string[]): out.FailureInput {
  return {
    title: names.length === 1 ? `${names[0]} is in the wrong folder` : `${names.length} skills are in the wrong folder`,
    why: "A skill's folder has to match whether it is public or internal.",
    next: out.cmd("rt skills surface apply"),
    ...(names.length > 1 ? { details: names.join("\n") } : {}),
  };
}

export async function skillsCompile(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const flags = parseFlags(args);

    // Flag-shape errors before resolve(): pack resolution can open a picker
    // and shell out, and cancelling the picker would swallow the diagnostic.
    if (flags.preview && (flags.verbs?.length ?? 0) !== 1) {
      throw new SkillsUsageError("--preview needs a single --verb", usageFailure("Which verb should be previewed?", "rt skills compile --preview --verb <name>"));
    }
    if (flags.preview && flags.json) {
      throw new SkillsUsageError("--preview and --json cannot be combined (--preview prints the compiled body; --json compiles, writes, and reports)", {
        title: "A preview prints the compiled skill, so it cannot also print JSON",
        next: out.cmd("rt skills compile --preview --verb <name>"),
      });
    }

    if (flags.preview) out.payloadOnStdout();

    const resolved = await resolve(flags);

    const chainErrors = pipelineErrors(resolved);
    if (chainErrors.length > 0) throw new SkillsUsageError(chainErrors.join("\n"));

    const units = planUnits(resolved, flags.verbs);
    const { targets, verbSides, knownTargetDirs, identity } = units;
    const plan = refuseBaseErrors(units.base);

    if (flags.preview) {
      // Lint accepts a relative path to any KNOWN target, not only emitted ones: a
      // scoped compile still renders {{verb.path}} to siblings it is not writing.
      const emittedTargetDirs = knownTargetDirs;
      const planned = plannedAttachmentsOf(plan);
      await withViewMaps(resolved, (mapsFrom) => {
        for (const target of targets) {
          const { verb } = target;
          const outcome = tryCompileVerb(target, resolved, emittedTargetDirs, verbSides, planned, identity);
          if (!outcome.ok) {
            // A lint-erroring verb has no previewable body -- say so on stderr
            // and leave stdout empty rather than silently producing nothing.
            out.fail({ title: `${verb.name} did not compile, so there is nothing to preview`, details: outcome.message });
            process.exitCode = 1;
            return;
          }
          refuseMissingValues(resolved);
          // The body is the product here: no summary lines and no warnings
          // interleaved, so the output pipes straight into a file or a preview pane.
          const files = closedViewFiles(resolved, target, outcome.result.files, outcome.result.pointers, verbSides, planned, mapsFrom);
          const main = files.find((f) => "content" in f && f.path.endsWith("SKILL.md"));
          if (!main || !("content" in main)) throw new SkillsUsageError(`verb "${verb.name}": produced no SKILL.md`);
          out.payload(`${main.content}\n`);
        }
      });
      // The post-loop misplaced scan below walks the whole pack rather than the
      // requested verb, so letting --preview reach it would put a misplaced
      // skill anywhere on stdout, where the caller reads the compiled body.
      return;
    }

    let compiledResult: ReturnType<typeof performCompile>;
    try {
      compiledResult = performCompile(resolved, flags.verbs, !flags.dryRun, units);
    } catch (err) {
      if (!(err instanceof SkillsRefusal) || !flags.json) throw err;
      const shown = skillsFailure(err);
      out.note(out.line("refused", shown.title), ...(shown.why ? [out.callout("why", shown.why)] : []));
      out.json({ pack: resolved.team, packDir: resolved.packDir, manifestPath: resolved.manifestPath, repoKey: resolved.repoKey, written: false, verbs: targets.map(target => ({ name: target.verb.name, status: "errored", files: [], warnings: [], errors: [err.message], side: target.isPublic ? "skills" : "attachments" })), misplaced: [] });
      process.exit(2);
    }
    const { outcomes, failures, misplaced, emitted, staleCopies, removedCopies, fieldContract, unclaimedBlockKeys, missing, unusedParams } = compiledResult;
    if (failures.length > 0 && !flags.json) {
      out.fail(compileFailure(failures, outcomes.some(({ outcome }) => !outcome.ok && outcome.staleEngine === true), compiledResult.pointerConflict));
      process.exit(1);
    }
    if (missing.length > 0 && !flags.json) {
      out.fail(missingValuesFailure(resolved.team, missing));
      process.exit(1);
    }

    const writing = failures.length === 0 && missing.length === 0 && !flags.dryRun;

    if (flags.json) {
      const rows: CompileVerbRow[] = outcomes.map(({ target, outcome }) => {
        const side: Side = target.isPublic ? "skills" : "attachments";
        // A husk pack writes only each target's husk, so the row lists that.
        const files = outcome.ok && resolved.husks ? huskFiles(outcome.result.files, unitId(units.identity?.name ?? resolved.team, target.verb.name)).files : outcome.ok ? outcome.result.files : [];
        return outcome.ok
          ? { name: target.verb.name, status: "compiled", files: files.map((f) => ({ path: f.path })), warnings: outcome.result.warnings, errors: [], side }
          : { name: target.verb.name, status: "errored", files: [], warnings: [], errors: [outcome.message], side };
      });
      // An errored or misplaced verb is a failed compile: exit non-zero so a
      // caller reading the code (not just the payload) sees it, matching the
      // non-JSON path's exits. `written` stays honest on an empty target set.
      if (failures.length > 0 || misplaced.length > 0 || missing.length > 0) process.exitCode = 1;
      const written = writing && (outcomes.length > 0 || emitted.some((row) => !("kept" in row)));
      // Only when present: a pack with no team values keeps its envelope's exact bytes.
      out.json({
        pack: resolved.team, packDir: resolved.packDir, manifestPath: resolved.manifestPath, repoKey: resolved.repoKey, written, verbs: rows, misplaced, fieldContract,
        ...(unusedParams.length > 0 ? { unusedParams } : {}),
        ...(missing.length > 0 ? { missing } : {}),
        ...(unclaimedBlockKeys.length > 0 ? { unclaimedBlockKeys } : {}),
        ...(removedCopies.length > 0 ? { removedCopies } : {}),
      });
      return;
    }

    const compiled: CompiledRow[] = outcomes.flatMap(({ target, outcome }) =>
      outcome.ok ? [{ name: target.verb.name, side: target.isPublic ? ("skills" as const) : ("attachments" as const), files: outcome.result.files.length, warnings: outcome.result.warnings }] : [],
    );
    out.print(...compileBlocks(compiled, writing, emitted, fieldContract), ...staleCopyBlocks(staleCopies, writing), ...unusedParamBlocks(unusedParams));

    if (misplaced.length > 0) {
      out.fail(misplacedFailure(misplaced));
      process.exitCode = 1;
    }
  });
}

/**
 * Compiles every target of a pack with bindings built in memory and writes
 * what a compile would write in the pack (targets, base copies and unit maps;
 * no doors, since a render serves a door's id from its base unit) under
 * `outRoot` instead, at the same relative paths. The pack itself
 * is never written. `mattstack` is the engine version the compile used.
 */
export async function renderPackInto(opts: { packDir: string; manifestText: string; repoKey: string; outRoot: string; mattstackDir?: string; pluginRoots?: PluginRoots }): Promise<{ ok: true; mattstack: string } | { ok: false; errors: string[] }> {
  const flags: Flags = {
    ...parseFlags(["--pack-dir", opts.packDir, ...(opts.mattstackDir ? ["--mattstack-dir", opts.mattstackDir] : [])]),
    manifestText: opts.manifestText,
    repoKey: opts.repoKey,
    ...(opts.pluginRoots ? { pluginRoots: opts.pluginRoots } : {}),
  };
  try {
    const resolved = await resolve(flags);
    const chainErrors = pipelineErrors(resolved);
    if (chainErrors.length > 0) return { ok: false, errors: chainErrors };
    const units = planUnits(resolved, null);
    if (units.base.errors.length > 0) return { ok: false, errors: units.base.errors };
    const { failures, missing } = performCompile(resolved, null, true, units, opts.outRoot);
    if (missing.length > 0) {
      const shown = missingValuesFailure(resolved.team, missing);
      return { ok: false, errors: [shown.title, ...shown.details.split("\n")] };
    }
    if (failures.length > 0) return { ok: false, errors: failures };
    const mattstack = resolved.pluginRoots.byName.mattstack?.version;
    if (mattstack === undefined) return { ok: false, errors: ["no mattstack plugin is installed to render with"] };
    return { ok: true, mattstack };
  } catch (err) {
    if (err instanceof SkillsUsageError || err instanceof PackIdentityError) return { ok: false, errors: [err.message] };
    throw err;
  }
}

/**
 * The in-process compile call for the later sync chain, and for any --json
 * caller that must fold a recompile's outcome into its own single envelope
 * instead of letting skillsCompile print a second, unparseable line: no
 * printing, no process.exit. `verbs` scopes the compile the way --verb does
 * (default null: full pack); `write` false previews without touching disk
 * (default true). `ok` is false on chain errors, lint failures, misplaced
 * verbs or missing team values -- each named in `errors`, the values also
 * as `missing` -- with no partial write on failure, exactly as the handler
 * behaves today.
 */
export async function compilePackAll(opts: { pack?: string; packDir?: string; manifest?: string; repo?: string; mattstackDir?: string; verbs?: string[] | null; write?: boolean }): Promise<{ ok: boolean; errors: string[]; missing?: MissingMarker[] } & CompileWrites> {
  const args: string[] = [];
  if (opts.pack) args.push("--pack", opts.pack);
  if (opts.packDir) args.push("--pack-dir", opts.packDir);
  if (opts.manifest) args.push("--manifest", opts.manifest);
  if (opts.repo) args.push("--repo", opts.repo);
  if (opts.mattstackDir) args.push("--mattstack-dir", opts.mattstackDir);
  const resolved = await resolve(parseFlags(args));
  const chainErrors = pipelineErrors(resolved);
  if (chainErrors.length > 0) return { ok: false, errors: chainErrors, written: [], removed: [] };
  let units: UnitPlan;
  try {
    units = planUnits(resolved, opts.verbs ?? null);
  } catch (err) {
    if (!(err instanceof PackIdentityError)) throw err;
    return { ok: false, errors: [err.message], written: [], removed: [] };
  }
  if (units.base.errors.length > 0) return { ok: false, errors: units.base.errors, written: [], removed: [] };
  try {
    const { failures, misplaced, writes, missing } = performCompile(resolved, opts.verbs ?? null, opts.write ?? true, units);
    if (missing.length > 0) {
      const shown = missingValuesFailure(resolved.team, missing);
      return { ok: false, errors: [shown.title, ...shown.details.split("\n")], missing, ...writes };
    }
    const errors = [...failures, ...misplaced.map((name) => `misplaced: ${name}`)];
    return { ok: errors.length === 0, errors, ...writes };
  } catch (err) {
    if (!(err instanceof SkillsRefusal)) throw err;
    return { ok: false, errors: [err.message], written: [], removed: [] };
  }
}

type CheckVerbStatus = "in-sync" | "stale" | "never-compiled";
type CheckVerbRow = {
  name: string;
  status: CheckVerbStatus;
  staleFiles: string[];
  orphanFiles: string[];
  side: Side;
  staleBecause?: DriftCause[];
};

export type InstalledInfo = {
  plugin: string;
  marketplace: string;
  version: string | null;
  sourceVersion: string;
  status: "current" | "lagging" | "missing";
};

/**
 * The installed plugin cache lags a source checkout until the next `rt
 * skills sync`; nothing about drift (source vs. compiled output) implies
 * anything about this second, independent dimension.
 */
export function installedInfoFor(
  resolved: { packDir: string; pluginRoots: PluginRoots },
  packs: PackInfo[],
): InstalledInfo | null {
  const self = packPluginIdentity(resolved.packDir);
  if (!self || resolved.pluginRoots.list.length === 0) return null;
  const marketplace = packs.find((p) => p.dir === resolved.packDir)?.marketplace ?? null;
  if (!marketplace) return null;
  const version = installedVersionFor(resolved.pluginRoots.list, `${self.name}@${marketplace}`);
  const status = version === null ? "missing" : version === self.version ? "current" : "lagging";
  return { plugin: self.name, marketplace, version, sourceVersion: self.version, status };
}

type AttachmentCheckRow = {
  name: string;
  base: string | null;
  status: "in-sync" | "stale" | "never-compiled" | "orphaned";
  staleFiles: string[];
  orphanFiles: string[];
  /** Set on a base reference skill's public entry at skills/<name>, which shares its name with the copy. */
  side?: "skills";
};

export type CheckPayload = {
  pack: string;
  packDir: string;
  verbs: CheckVerbRow[];
  chainErrors: string[];
  installed: InstalledInfo | null;
  drift: boolean;
  mcpLint: LintHit[];
  scriptLint: LintHit[];
  strictLint: boolean;
  attachments: AttachmentCheckRow[];
  baseErrors: string[];
  /** A verb whose compile would refuse: no row can say so, so it rides here and counts as drift. */
  compileErrors: string[];
  /** Field-contract lines that only warn: they neither mark drift nor change the exit code. */
  fieldContract: string[];
  /** Compiled stage copies no pipeline needs any more; compile removes them. In check --json only when non-empty. */
  staleCopies: string[];
  /** Pipeline overrides materialize dropped because a later layer's stage list no longer has their stage. A warning only; in check --json only when non-empty. */
  droppedOverrides?: DroppedOverride[];
  /** Whether the pack extends a base; tells an orphan whose base dropped it from one left by a removed extends. Not part of check --json. */
  extendsBase: boolean;
  /** Cross-skill paths in hand-authored skills that resolve to nothing; they fail the check. In check --json only when non-empty. */
  skillPaths?: BlockDiagnostic[];
  /** Hand-authored skills whose frontmatter does not parse as YAML; they fail the check. In check --json only when non-empty. */
  skillFrontmatter?: BlockDiagnostic[];
  /** Compiled bodies on disk whose `@keys` resolve to no file, or that still hold `${CLAUDE_SKILL_DIR}`; they fail the check. In check --json only when non-empty. */
  pointerErrors?: BlockDiagnostic[];
  /** The same rows in what this compile would write, so they come from the pack's sources and no recompile clears them. Not part of check --json. */
  sourcePointerErrors?: BlockDiagnostic[];
  /** Two units claiming one key: check cannot trust any map then. --json carries it in compileErrors. */
  pointerConflicts?: string[];
  /** Each target whose compile failed in this check, its message only: what lends a stale map to a conflict. Not part of check --json. */
  targetCompileErrors?: string[];
  /** A husk pack's render of its working tree and its husks' rules: bodies too large, tokens left in any rendered file, rules naming a cache-only folder. In check --json only when non-empty. */
  renderErrors?: BlockDiagnostic[];
};

/** A hand-written skill's own fault: no compile fixes it, so it fails check apart from `drift`, which sync reads as "recompile". */
export function handSkillFailures(payload: Pick<CheckPayload, "skillPaths" | "skillFrontmatter">): BlockDiagnostic[] {
  return [...(payload.skillFrontmatter ?? []), ...(payload.skillPaths ?? [])];
}

/**
 * What fails a check apart from `drift`: hand-written skills, and compiled
 * pointers that lead nowhere in what a recompile would write. A pointer row
 * only on disk is drift, which a recompile clears.
 */
export function checkFailures(
  payload: Pick<CheckPayload, "skillPaths" | "skillFrontmatter" | "sourcePointerErrors" | "pointerConflicts" | "renderErrors">,
): { handSkills: BlockDiagnostic[]; pointers: BlockDiagnostic[]; conflicts: string[] } {
  // A render row and the in-memory scan can name the same token in the same file.
  const seen = new Set<string>();
  const pointers: BlockDiagnostic[] = [];
  for (const d of [...(payload.sourcePointerErrors ?? []), ...(payload.renderErrors ?? [])]) {
    const key = `${d.file}:${d.line}:${d.col}:${d.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pointers.push(d);
  }
  return { handSkills: handSkillFailures(payload), pointers, conflicts: payload.pointerConflicts ?? [] };
}

/** The registered skills compile does not produce, each checked from its own folder. */
function handWrittenSkills(packDir: string, compiledNames: ReadonlySet<string>): { dir: string; file: string; text: string }[] {
  const found: { dir: string; file: string; text: string }[] = [];
  for (const entry of enumerateRegistered(packDir).values()) {
    const skillMd = join(entry.dir, "SKILL.md");
    if (compiledNames.has(entry.name) || isCompiledDir(entry.dir) || !existsSync(skillMd)) continue;
    found.push({ dir: entry.dir, file: relativePath(packDir, skillMd).split(sep).join("/"), text: readFileSync(skillMd, "utf8") });
  }
  return found;
}

function brokenSkillPaths(skills: { dir: string; file: string; text: string }[], packDir: string): BlockDiagnostic[] {
  return skills.flatMap((s) => brokenSkillPathDiagnostics(s.text, s.file, { skillDir: s.dir, pluginRoot: packDir }));
}

function badSkillFrontmatter(skills: { file: string; text: string }[]): BlockDiagnostic[] {
  return skills.flatMap((s) => {
    const bad = frontmatterYamlError(s.text);
    return bad ? [{ file: s.file, line: bad.line, col: bad.col, code: "bad-frontmatter", message: `frontmatter is not valid YAML: ${bad.reason}` }] : [];
  });
}

/** Files a run leaves beside the copy (a script's __pycache__, a git-ignored output) are not drift, matching the verb rows. */
function leftovers(packDir: string, name: string, side: Side = "attachments"): string[] {
  const rel = join(side, name);
  const files = listFilesRecursive(join(packDir, rel)).filter((f) => !isSkippedAttachmentPath(f));
  const ignored = gitIgnoredFiles(packDir, files.map((f) => join(rel, f)));
  return files.filter((f) => !ignored.has(join(rel, f))).sort();
}

function attachmentRows(packDir: string, plan: BaseAttachmentPlan): AttachmentCheckRow[] {
  const rows: AttachmentCheckRow[] = [];
  const copies = [...plan.emits.map((unit) => ({ unit, side: "attachments" as const })), ...plan.doors.map((unit) => ({ unit, side: "skills" as const }))];
  for (const { unit: emit, side } of copies) {
    const dir = join(packDir, side, emit.name);
    const base = plan.base!.name;
    const sideField = side === "skills" ? { side } : {};
    if (!existsSync(dir)) {
      rows.push({ name: emit.name, base, status: "never-compiled", staleFiles: [], orphanFiles: [], ...sideField });
      continue;
    }
    const staleFiles: string[] = [];
    for (const file of emit.files) {
      const dest = join(dir, file.path);
      if (!existsSync(dest)) {
        staleFiles.push(file.path);
        continue;
      }
      if (file.path === PROVENANCE_FILE && "content" in file) {
        if (maskProvenanceVersion(readFileSync(dest, "utf8")) !== maskProvenanceVersion(file.content)) staleFiles.push(file.path);
        continue;
      }
      if ("content" in file) {
        if (!readFileSync(dest).equals(Buffer.from(file.content))) staleFiles.push(file.path);
        continue;
      }
      const executable = (path: string) => (statSync(path).mode & 0o111) !== 0;
      if (!readFileSync(dest).equals(readFileSync(file.copyFrom)) || executable(dest) !== executable(file.copyFrom)) staleFiles.push(file.path);
    }
    const expected = new Set(emit.files.map((f) => f.path));
    const orphanFiles = leftovers(packDir, emit.name, side).filter((f) => !expected.has(f));
    rows.push({ name: emit.name, base, status: staleFiles.length > 0 || orphanFiles.length > 0 ? "stale" : "in-sync", staleFiles, orphanFiles, ...sideField });
  }
  for (const s of plan.stale) {
    rows.push({ name: s.name, base: null, status: "orphaned", staleFiles: [], orphanFiles: leftovers(packDir, s.name) });
  }
  for (const name of plan.staleDoors) {
    rows.push({ name, base: null, status: "orphaned", staleFiles: [], orphanFiles: leftovers(packDir, name, "skills"), side: "skills" });
  }
  return rows;
}

/** What a husk pack commits of its base: a husk per door and per board fill, and no other copies, so another copy still on disk is one compile removes. */
function huskRowPlan(packDir: string, plan: BaseAttachmentPlan, idOf: (leaf: string) => string): BaseAttachmentPlan {
  const husked = plan.emits.flatMap((e) => {
    const files = huskEmitFiles(e, idOf(e.name));
    return files === null ? [] : [{ ...e, files }];
  });
  const lingering = plan.emits.filter((e) => !e.board && existsSync(join(packDir, "attachments", e.name))).map((e) => ({ name: e.name, why: "dropped" as const }));
  return { ...plan, emits: husked, doors: plan.doors.map((door) => ({ name: door.name, files: huskFiles(door.files, idOf(door.name)).files })), stale: [...plan.stale, ...lingering] };
}

async function computeCheck(flags: Flags): Promise<CheckPayload> {
  const resolved = await resolve(flags);

  let anyStale = false;
  const rows: CheckVerbRow[] = [];
  const compileErrors: string[] = [];
  let fieldContract: string[] = [];

  // Pack-level staleness: the stage list a compiled orchestrator carries no
  // longer folds, so recompiling would refuse. No row can express that, so
  // --json carries it alongside them instead of leaving the exit code alone
  // to say a payload of current rows is a failure.
  const chainErrors = pipelineErrors(resolved);
  if (chainErrors.length > 0) anyStale = true;

  const unitPlan = planUnits(resolved, flags.verbs);
  const { targets, verbSides, knownTargetDirs, identity, base: basePlan } = unitPlan;
  const husks = resolved.husks;
  const idOf = (leaf: string) => unitId(identity?.name ?? resolved.team, leaf);
  // Lint accepts a relative path to any KNOWN target, not only emitted ones: a
  // scoped compile still renders {{verb.path}} to siblings it is not writing.
  const emittedTargetDirs = knownTargetDirs;
  const planned = plannedAttachmentsOf(basePlan);
  const units = unitTableOf(verbSides, basePlan.emits.map((e) => e.name));
  // chainErrors already names why these cannot run a pipeline; compiling them would only repeat it as a placeholder error.
  const noPipeline = new Set(tableVerbs(resolved).filter((verb) => verbPipeline(verb, resolved.pipelines).error !== null).map((verb) => verb.name));

  const compiled: { target: CompileTarget; outcome: CompileOutcome }[] = [];
  let neverCompiled = false;
  let compileFailed = false;
  // A unit's map reads the maps of the units it reaches, so every target compiles before any is compared.
  const slots: ({ target: CompileTarget; result: CompileResult } | { row: CheckVerbRow })[] = [];
  // A target with no folder yet still compiles in memory, so the source scan reads all a recompile would write.
  const unwritten: { target: CompileTarget; result: CompileResult }[] = [];
  let freshWhole = true;
  const targetCompileErrors: string[] = [];
  for (const target of targets) {
    const { verb, isPublic } = target;
    const outDir = outDirFor(resolved.packDir, verb.name, isPublic);
    const side: Side = isPublic ? "skills" : "attachments";

    if (!existsSync(outDir)) {
      anyStale = true;
      neverCompiled = true;
      slots.push({ row: { name: verb.name, status: "never-compiled", staleFiles: [], orphanFiles: [], side } });
      const inMemory = tryCompileVerb(target, resolved, emittedTargetDirs, verbSides, planned, identity);
      if (inMemory.ok) unwritten.push({ target, result: inMemory.result });
      else freshWhole = false;
      continue;
    }
    if (!target.isStage && noPipeline.has(verb.name)) {
      freshWhole = false;
      continue;
    }

    const outcome = tryCompileVerb(target, resolved, emittedTargetDirs, verbSides, planned, identity);
    if (!outcome.ok) {
      anyStale = true;
      compileFailed = true;
      freshWhole = false;
      compileErrors.push(outcome.message);
      targetCompileErrors.push(outcome.message);
      continue;
    }
    compiled.push({ target, outcome });
    slots.push({ target, result: outcome.result });
  }

  let plan = basePlan;
  let maps = new Map<string, PointerMap>();
  const pointerConflicts: string[] = [];
  const results = [...slots.flatMap((slot) => ("result" in slot ? [slot] : [])), ...unwritten];
  if (identity) {
    try {
      const closed = attachMaps({ packDir: resolved.packDir, identity, units, compiled: results.map(({ target, result }) => ({ leaf: target.verb.name, ...result })), emits: basePlan.emits });
      plan = { ...basePlan, emits: closed.emits };
      maps = closed.maps;
    } catch (err) {
      if (!(err instanceof PointerConflictError)) throw err;
      anyStale = true;
      compileErrors.push(err.message);
      pointerConflicts.push(err.message);
    }
  }
  const filesOf = (target: CompileTarget, result: CompileResult) => withMapFile(result.files, maps.get(target.verb.name));

  for (const slot of slots) {
    if ("row" in slot) {
      rows.push(slot.row);
      continue;
    }
    const { target } = slot;
    const full = filesOf(target, slot.result);
    const result = { ...slot.result, files: husks ? huskFiles(full, idOf(target.verb.name)).files : full };
    const { verb, isPublic } = target;
    const outDir = outDirFor(resolved.packDir, verb.name, isPublic);
    const side: Side = isPublic ? "skills" : "attachments";
    const staleFiles: string[] = [];
    const orphanFiles: string[] = [];
    const expectedPaths = new Set(result.files.map((f) => f.path));
    const causes: DriftCause[] = [];
    const addCause = (cause: DriftCause) => {
      if (!causes.includes(cause)) causes.push(cause);
    };

    for (const file of result.files) {
      const dest = join(outDir, file.path);
      const expected = "content" in file ? Buffer.from(file.content) : readFileSync(file.copyFrom);
      // SKILL.md carries the compiler's own version/sha stamps -- a version bump or
      // a fresh checkout sha with no inlined body change is not drift worth flagging.
      if (file.path.endsWith("SKILL.md")) {
        const maskedExpected = maskProvenance(expected.toString("utf8"));
        const maskedOnDisk = existsSync(dest) ? maskProvenance(readFileSync(dest, "utf8")) : null;
        if (maskedOnDisk === null || maskedOnDisk !== maskedExpected) {
          staleFiles.push(file.path);
          if (maskedOnDisk === null) addCause("structure");
          else for (const cause of skillMdDriftCauses(maskedOnDisk, maskedExpected)) addCause(cause);
        }
      } else {
        const stale = !existsSync(dest) || !readFileSync(dest).equals(expected);
        if (stale) {
          staleFiles.push(file.path);
          // A unit's map moves with the bodies it was read from, so its own drift names no cause of its own.
          if (file.path !== MAP_FILE) addCause("vendored");
        }
      }
    }

    // A file left behind by an earlier compile: writeCompiledVerb would delete it on
    // the next real compile, so "current" here would be a false clean bill of health.
    const onDiskFiles = listFilesRecursive(outDir);
    const outRel = relativePath(resolved.packDir, outDir);
    const ignored = gitIgnoredFiles(resolved.packDir, onDiskFiles.map((f) => join(outRel, f)));
    for (const onDisk of onDiskFiles) {
      if (expectedPaths.has(onDisk) || ignored.has(join(outRel, onDisk))) continue;
      orphanFiles.push(onDisk);
    }

    if (staleFiles.length > 0 || orphanFiles.length > 0) {
      anyStale = true;
      rows.push({ name: verb.name, status: "stale", staleFiles, orphanFiles, side, staleBecause: causes });
    } else {
      rows.push({ name: verb.name, status: "in-sync", staleFiles, orphanFiles, side });
    }
  }

  // With a value missing, the text compared above has holes, so a stale row says nothing a compile would fix.
  const missing = missingOf(resolved.teamContext);
  if (missing.length > 0) {
    const shown = missingValuesFailure(resolved.team, missing);
    compileErrors.push(shown.title, ...shown.details.split("\n"));
    anyStale = true;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.status === "stale") rows.splice(i, 1);
  }
  const teamPaths = teamInputErrors(resolved, verbSides, planned);
  if (teamPaths.length > 0) anyStale = true;
  compileErrors.push(...teamPaths);

  if (flags.verbs === null && !neverCompiled && !compileFailed && chainErrors.length === 0) {
    const unclaimed = unclaimedBlockKeyErrors(resolved);
    if (unclaimed.length > 0) anyStale = true;
    compileErrors.push(...unclaimed);
  }

  if (flags.verbs === null && !neverCompiled && !compileFailed && missing.length === 0) {
    const routed = routeFieldContract(fieldContractErrors(compiledDocsOf(compiled, plan.emits), resolved.stageEntries));
    if (routed.errors.length > 0) anyStale = true;
    compileErrors.push(...routed.errors);
    fieldContract = routed.warnings;
  }

  // The settings/marketplace walk in discoverPacks() is skipped when no plugin
  // is actually installed (fixture mode's list is always empty): there is
  // nothing to compare against, so it would only cost a real filesystem scan
  // for a null result.
  const installed = resolved.pluginRoots.list.length === 0 ? null : installedInfoFor(resolved, discoverPacks());
  const rules = deriveRules(mcpTools(), listAgentSafe(TREE).map((l) => ({ path: l.path, deniedFlags: l.node.agentDeniedFlags, noCwd: l.node.agentNoCwd })));
  const mcpLint = lintPackDir(resolved.packDir, rules);
  const scriptLint = lintPackScripts(resolved.packDir, rules);
  const strictLint = packStrictLint(resolved.packDir);

  if (flags.verbs === null && floorWrite(resolved, readIfPresent, false, resolved.teamContext?.sawMarker === true, targets.length > 0 || plan.emits.length > 0, husks).stale) {
    compileErrors.push("pack/requires.json is out of date with the engine's floor");
    anyStale = true;
  }
  if (flags.verbs === null && pipelinesWrite(resolved, readIfPresent, false).stale) {
    compileErrors.push("pack/pipelines.json is out of date with the pack's pipelines");
    anyStale = true;
  }

  const baseErrors = plan.errors;
  const attachments = (flags.verbs === null && baseErrors.length === 0 ? attachmentRows(resolved.packDir, husks ? huskRowPlan(resolved.packDir, plan, idOf) : plan) : []).filter((row) => missing.length === 0 || row.status !== "stale");
  if (baseErrors.length > 0 || attachments.some((row) => row.status !== "in-sync")) anyStale = true;
  const staleCopies = staleStageCopies(resolved.packDir, verbSides).map((c) => c.name);
  if (staleCopies.length > 0) anyStale = true;
  const droppedOverrides = resolved.manifestText !== null ? readManifestDropped(resolved.manifestText) : [];
  const handSkills = flags.verbs === null ? handWrittenSkills(resolved.packDir, new Set(Object.keys(verbSides))) : [];
  const skillPaths = brokenSkillPaths(handSkills, resolved.packDir);
  const skillFrontmatter = badSkillFrontmatter(handSkills);
  const unitDirs = [...targets.map((t) => units[t.verb.name]!), ...(flags.verbs === null ? plan.emits.map((e) => `attachments/${e.name}`) : [])];
  const pointerErrors = pointerErrorsIn(unitsOnDisk(resolved.packDir, unitDirs), units, fileCheckFor(resolved.packDir, []));
  // What this run would write: a row here comes from the sources, so a recompile cannot clear it.
  // Without every unit compiled, or with the maps in conflict, the scan has nothing whole to read.
  const fresh = [
    ...results.map(({ target, result }) => ({ dir: units[target.verb.name]!, files: filesOf(target, result) })),
    ...plan.emits.map((e) => ({ dir: `attachments/${e.name}`, files: e.files })),
  ];
  const sourcePointerErrors = identity && freshWhole && pointerConflicts.length === 0 ? pointerErrorsIn(unitsInMemory(fresh), units, fileCheckFor(resolved.packDir, fresh)) : [];

  const renderErrors: BlockDiagnostic[] = [];
  if (husks && flags.verbs === null) {
    const want = serializeLock(huskLockOf(resolved, readLock(resolved.packDir, readIfPresent), plan));
    if (readIfPresent(join(resolved.packDir, LOCK_REL)) !== want) {
      compileErrors.push("pack/compiled.lock.json is out of date with the pack's sources");
      anyStale = true;
    }
    const husked = [
      ...results.map(({ target, result }) => ({ dir: units[target.verb.name]!, files: huskFiles(result.files, idOf(target.verb.name)).files })),
      ...plan.doors.map((door) => ({ dir: `skills/${door.name}`, files: huskFiles(door.files, idOf(door.name)).files })),
      ...plan.emits.flatMap((e) => {
        const files = huskEmitFiles(e, idOf(e.name));
        return files === null ? [] : [{ dir: `attachments/${e.name}`, files }];
      }),
    ];
    for (const { dir, files } of husked) for (const f of files) if ("content" in f) renderErrors.push(...huskToolPathErrors(`${dir}/${f.path}`, f.content));
    const render = await withWorkingRender(resolved, ({ dir, errors }) => ({ errors, rows: errors.length > 0 ? [] : renderedTreeErrors(dir) }));
    if (render.errors.length > 0) {
      compileErrors.push(...render.errors);
      anyStale = true;
    }
    renderErrors.push(...render.rows);
  }

  return {
    pack: resolved.team, packDir: resolved.packDir, verbs: rows, chainErrors, installed, drift: anyStale, mcpLint, scriptLint, strictLint, attachments, baseErrors, compileErrors, fieldContract, staleCopies, droppedOverrides, extendsBase: plan.base !== null, skillPaths, skillFrontmatter,
    // A husk carries no pointers: the rows that matter come from the render.
    pointerErrors: husks ? [] : pointerErrors, sourcePointerErrors, pointerConflicts, targetCompileErrors, renderErrors,
  };
}

export async function checkPack(opts: { pack?: string; packDir?: string; manifest?: string; repo?: string; mattstackDir?: string }): Promise<CheckPayload> {
  const args: string[] = [];
  if (opts.pack) args.push("--pack", opts.pack);
  if (opts.packDir) args.push("--pack-dir", opts.packDir);
  if (opts.manifest) args.push("--manifest", opts.manifest);
  if (opts.repo) args.push("--repo", opts.repo);
  if (opts.mattstackDir) args.push("--mattstack-dir", opts.mattstackDir);
  return computeCheck(parseFlags(args));
}

export function installedCacheBlocks(installed: InstalledInfo): Block[] {
  const next = out.callout("next", out.cmd("rt skills sync"));
  if (installed.status === "lagging") {
    return [out.line("stale", "The installed copy is behind the source", `${installed.version} installed, ${installed.sourceVersion} in the source`), next];
  }
  if (installed.status === "missing") {
    return [out.line("pending", "This pack is not installed here", `${installed.plugin}@${installed.marketplace}`), next];
  }
  return [];
}

function driftCauseWords(cause: DriftCause): string {
  return cause === "team" ? "team values" : cause;
}

export function checkBlocks(payload: CheckPayload, strictFlag: boolean): Block[] {
  const blocks: Block[] = payload.chainErrors.map((chainError) => out.line("failed", chainError));
  for (const { key, layer } of payload.droppedOverrides ?? []) {
    blocks.push(out.line("warn", `Override ${key} from ${layer} is ignored`, "a later layer's stage list no longer has that stage"));
  }
  let stale = false;
  for (const row of payload.verbs) {
    if (row.status === "never-compiled") {
      stale = true;
      blocks.push(out.line("stale", row.name, "never compiled"));
    } else if (row.status === "stale") {
      stale = true;
      const files = [...row.staleFiles, ...row.orphanFiles.map((f) => `${f} (orphan)`)].join(", ");
      const causes = row.staleBecause ?? [];
      blocks.push(out.line("stale", row.name, causes.length > 0 ? `${causes.map(driftCauseWords).join(", ")} moved: ${files}` : `changed since the last compile: ${files}`));
    } else {
      blocks.push(out.line("done", row.name, "current"));
    }
  }
  for (const row of payload.attachments) {
    if (row.status === "in-sync") {
      blocks.push(out.line("done", row.name, `copied from ${row.base}, current`));
      continue;
    }
    stale = true;
    if (row.status === "never-compiled") {
      blocks.push(out.line("stale", row.name, `not copied from ${row.base} yet`));
    } else if (row.status === "orphaned") {
      const why = row.side === "skills" ? "compile removes this public entry" : payload.extendsBase ? "its base no longer has it" : "this pack no longer extends a base";
      blocks.push(out.line("stale", row.name, why));
    } else {
      const files = [...row.staleFiles, ...row.orphanFiles.map((f) => `${f} (orphan)`)].join(", ");
      blocks.push(out.line("stale", row.name, `changed since the last compile: ${files}`));
    }
  }
  for (const name of payload.staleCopies) {
    stale = true;
    blocks.push(out.line("stale", `stale stage copy ${name}: run rt skills compile`));
  }
  blocks.push(...payload.baseErrors.map((baseError) => out.line("failed", baseError)));
  blocks.push(...payload.compileErrors.map((compileError) => out.line("failed", compileError)));
  if (payload.compileErrors.length > 0) stale = true;
  if (stale) blocks.push(out.callout("next", out.cmd("rt skills compile")));
  const skillFrontmatter = payload.skillFrontmatter ?? [];
  if (skillFrontmatter.length > 0) {
    blocks.push(out.verbatim(skillFrontmatter.map(formatDiagnostic), "standard skills, frontmatter"));
    blocks.push(out.line("failed", `skill frontmatter: ${countOf(skillFrontmatter.length, "file does", "files do")} not parse as YAML`, "fix the YAML at that line"));
  }
  const skillPaths = payload.skillPaths ?? [];
  if (skillPaths.length > 0) {
    blocks.push(out.verbatim(skillPaths.map(formatDiagnostic), "standard skills, paths"));
    blocks.push(out.line("failed", `skill paths: ${countOf(skillPaths.length, "path points", "paths point")} at nothing`, "fix the path in the skill"));
  }
  const pointerErrors = payload.pointerErrors ?? [];
  if (pointerErrors.length > 0) {
    blocks.push(out.verbatim(pointerErrors.map(formatDiagnostic), "compiled skills, pointers"));
    blocks.push(out.line("failed", `pointers: ${countOf(pointerErrors.length, "pointer problem", "pointer problems")}`, "fix it in the source, then compile again"));
  }
  const renderErrors = payload.renderErrors ?? [];
  if (renderErrors.length > 0) {
    blocks.push(out.verbatim(renderErrors.map(formatDiagnostic), "rendered skills"));
    blocks.push(out.line("failed", `rendered skills: ${countOf(renderErrors.length, "problem", "problems")}`, "fix it in the source, then compile again"));
  }
  blocks.push(...fieldContractBlocks(payload.fieldContract, "advisory; it never fails a check"));
  if (payload.installed) blocks.push(...installedCacheBlocks(payload.installed));

  if (payload.mcpLint.length === 0) {
    blocks.push(out.line("done", "mcp lint", "clean"));
  } else {
    const policy = payload.strictLint
      ? "this pack is strict, so they fail a strict check and the sync"
      : strictFlag
        ? "they fail a strict check"
        : "advisory; they fail a strict check";
    blocks.push(out.verbatim(payload.mcpLint.map(formatHit), "mcp lint"));
    blocks.push(out.line(strictFlag ? "failed" : "warn", `mcp lint: ${countOf(payload.mcpLint.length, "hit", "hits")}`, policy));
  }
  if (payload.scriptLint.length > 0) {
    blocks.push(out.verbatim(payload.scriptLint.map(formatHit), "pack scripts, advisory"));
    blocks.push(out.line("warn", `pack scripts: ${countOf(payload.scriptLint.length, "hit", "hits")}`, "advisory"));
  }
  return blocks;
}

export async function skillsCheck(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const flags = parseFlags(args);
    const payload = await computeCheck(flags);

    const failures = checkFailures(payload);
    if (payload.drift || failures.handSkills.length + failures.pointers.length + failures.conflicts.length > 0 || (payload.pointerErrors?.length ?? 0) > 0) process.exitCode = 1;
    if (flags.strict && payload.mcpLint.length > 0) process.exitCode = 1;

    if (flags.json) {
      const { pack, packDir, verbs, chainErrors, installed, mcpLint, scriptLint, strictLint, attachments, baseErrors, compileErrors, fieldContract, staleCopies, droppedOverrides = [], skillPaths = [], skillFrontmatter = [], pointerErrors = [], renderErrors = [] } = payload;
      // Only when present: the envelope's existing keys are frozen, and a clean pack keeps its exact bytes.
      out.json({
        pack, packDir, verbs, chainErrors, installed, mcpLint, scriptLint, strictLint, attachments, baseErrors, compileErrors, fieldContract,
        ...(staleCopies.length > 0 ? { staleCopies } : {}),
        ...(droppedOverrides.length > 0 ? { droppedOverrides } : {}),
        ...(skillPaths.length > 0 ? { skillPaths } : {}),
        ...(skillFrontmatter.length > 0 ? { skillFrontmatter } : {}),
        ...(pointerErrors.length > 0 ? { pointerErrors } : {}),
        ...(renderErrors.length > 0 ? { renderErrors } : {}),
      });
      return;
    }
    out.print(...checkBlocks(payload, flags.strict));
  });
}

function skillsFlagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

export function packsBlocks(rows: Array<{ name: string; dir: string; layout: string }>): Block[] {
  if (rows.length === 0) {
    return [out.line("pending", "No packs found"), out.callout("note", NO_PACKS_WHY)];
  }
  return [out.table(rows.map((row) => [out.strong(row.name), row.layout, out.dim(row.dir)]), ["Pack", "Layout", "Folder"])];
}

export async function skillsPacks(args: string[]): Promise<void> {
  const json = args.includes("--json");
  // --settings-path is a test-only escape hatch (hidden from the command
  // tree), mirroring --pack-dir/--mattstack-dir: it lets tests point
  // discoverPacks at a fixture claude settings.json instead of the real
  // ~/.claude/settings.json.
  const settingsPath = skillsFlagValue(args, "--settings-path");
  const packs = discoverPacks(settingsPath ? { settingsPath } : {});
  const rows = packs.map((p) => {
    const team = teamOfPackDir(p.dir);
    // The org whose copy holds a team pack, so a caller can ask that org's `rt team status`.
    return { name: p.name, dir: p.dir, layout: p.layout, team, org: team === null ? null : (orgOfPackDir(p.dir)?.org ?? null) };
  });

  if (json) {
    out.json({ packs: rows });
    return;
  }
  out.print(...packsBlocks(rows));
}

// ─── rt skills composition ─────────────────────────────────────────────────

type OriginFields = Partial<Origin>;

/** One value a prop keeps for the default pipeline; a prop no layer binds keeps its non-empty `default` as layer "default". */
type CompositionPropValue = {
  boundTo: string;
  layer: string;
  // Fill fields (registered/inlined/fillVersion/fillSourcePath) are the
  // PLUGIN's version, not the fill's own -- AttachmentSource.version is
  // assigned pluginRoot.version, so every fill from one plugin reports an
  // identical value that moves only when the plugin bumps, never when the
  // fill itself is edited. A version timeline keyed on this number shows
  // one step for an entire plugin, not per part.
  fillSourcePath: string | null;
  fillVersion: string | null;
  registered: boolean | null;
  inlined: boolean | null;
  resolveError?: string;
} & OriginFields;

type CompositionPropSpec = { name: string; merge: "add" | "replace"; contract: string | null; required: boolean; default: string | null };

type CompositionProp = CompositionPropSpec & { values: CompositionPropValue[] };

type CompositionVerb = {
  name: string;
  engine: string;
  engineRef: string | null;
  plugin: string | null;
  description: string;
  public: boolean;
  sourcePath: string | null;
  artifactPath: string;
  /** Keyed by block id; only blocks that declare a prop appear. */
  props: Record<string, CompositionProp[]>;
  includes: string[];
  engineError?: string;
  /** The pipeline a work verb runs, when its stub names one. */
  pipeline?: string;
};

type CompositionBinderKind = "verb" | "stage" | "skill" | "external";
type CompositionBinderOverride = { pipeline: string; boundTo: string; layer: string | null };
type CompositionBinder = {
  ref: string;
  verb: string | null;
  kind: CompositionBinderKind;
  /**
   * `layer` names the bindings layer that set the prop's last value.
   * `boundTo` is "" when only pipeline overrides bind the prop; `overrides` is
   * present only when a pipeline overrides it.
   */
  props: ({ name: string; boundTo: string; layer: string | null; overrides?: CompositionBinderOverride[] } & OriginFields)[];
};

type CompositionFill = { binding: string; provides: string; sourcePath: string; registered: boolean } & OriginFields;

type CompositionTarget = {
  name: string;
  kind: "verb" | "stage";
  public: boolean;
  artifactPath: string;
  templatePath: string | null;
  /** `file` is the block file, relative to its plugin; line numbers count that file's frontmatter, so they open it at the right line. */
  placeholders: { kind: string; arg: string | null; file: string; line: number }[];
  /** The props the template's blocks declare, keyed by block id, so a stage's props are known without a roster entry. */
  props: Record<string, CompositionPropSpec[]>;
  engineError: string | null;
  /** A stage copy's own stage and the pipeline it was compiled for; absent on every other target. */
  engine?: string;
  pipeline?: string;
};

export type CompositionPayload = {
  pack: string;
  packDir: string;
  /**
   * The manifest that supplies these bindings, absolute -- the file to edit to
   * rebind a prop. For a team pack it lives in a registered repo under
   * `~/.mattstack/repos/<repoName>/`, whose dir name is the repo, not the
   * pack, so it cannot be reconstructed from `pack`; a standalone pack's is
   * its own `<packDir>/pack/skills.jsonc`. Null when the pack has no roster
   * (nothing to bind).
   */
  manifestPath: string | null;
  verbs: CompositionVerb[];
  fills: CompositionFill[];
  binders: CompositionBinder[];
  /**
   * Work type -> its ordered stage refs, straight from the manifest. This is
   * the payload's only record of order: binders[].kind says a ref IS a stage
   * but not where it runs, and a stage ref is otherwise indistinguishable
   * from any other mattstack: binder. A consumer wanting execution order has
   * nowhere else to get it.
   */
  pipelines: Record<string, string[]>;
  /** Every compile target, roster verbs and pipeline stages both, where `verbs` is the roster only. */
  targets: CompositionTarget[];
  /** The org base this pack extends, null when none. */
  extends: { name: string; version: string | null } | null;
};

/**
 * Per-verb degradation: loadStepSource throws before any prop is read (no
 * mattstack root, engine not found or not a block tree, or the root not typed
 * "pipeline-step") -- any one of those would otherwise blank the whole
 * composition payload before a single verb is emitted. engineRef/plugin/sourcePath are derived
 * from the loaded step, so a failed load genuinely has no bindings key: null
 * is the honest value, and the verb still appears rather than vanishing.
 */
function buildCompositionVerb(verb: VerbDef, resolved: Resolved, publicSet: Set<string> | null): CompositionVerb {
  const isPublic = !publicSet || publicSet.has(verb.name);
  const artifactPath = outDirFor(resolved.packDir, verb.name, isPublic);
  const pipelineField = verb.pipeline === undefined ? {} : { pipeline: verb.pipeline };

  let step;
  try {
    step = loadStepSource(verb.engine, resolved.pluginRoots);
  } catch (err) {
    return {
      name: verb.name,
      engine: verb.engine,
      engineRef: null,
      plugin: null,
      description: verb.description,
      public: isPublic,
      sourcePath: null,
      artifactPath,
      props: {},
      includes: [],
      engineError: (err as Error).message,
      ...pipelineField,
    };
  }

  const engineRef = `${step.plugin}:${verb.engine}`;
  const stepPluginDir = resolved.pluginRoots.byName[step.plugin]?.dir ?? null;
  const sourcePath = stepPluginDir ? join(stepPluginDir, step.srcPath) : null;
  const layered = resolved.manifestText !== null ? layeredFromManifest(resolved.manifestText).layered : {};

  const fillBodies: string[] = [];
  const value = (prop: string, { layer, value: boundTo }: LayerValue): CompositionPropValue => {
    // Per-value degradation: loadAttachment throws on an unresolvable binding
    // and on a fill missing metadata.provides -- one dangling binding must
    // not take down every other prop's data, let alone the whole payload.
    try {
      const fill = loadAttachment(boundTo, prop, resolved.pluginRoots);
      const inlined = isInlined(fill, resolved.internalRoster);
      // A reference-mode fill's body never reaches the compiled output, so its
      // own {{include}} lines resolve nothing a compile emits either.
      if (inlined) fillBodies.push(fill.body);
      const fillPluginDir = resolved.pluginRoots.byName[fill.plugin]?.dir ?? null;
      return {
        boundTo,
        layer,
        fillSourcePath: fillPluginDir ? join(fillPluginDir, fill.srcPath) : null,
        fillVersion: fill.version,
        registered: fill.registered,
        inlined,
        ...originFor(resolved.pluginRoots, fill.plugin, fill.dir),
      };
    } catch (err) {
      return { boundTo, layer, fillSourcePath: null, fillVersion: null, registered: null, inlined: null, resolveError: (err as Error).message };
    }
  };

  const props: Record<string, CompositionProp[]> = {};
  for (const block of walk(step.tree)) {
    if (block.props.length === 0) continue;
    const layers = effectiveBindings(layered, undefined, `${step.plugin}:${block.id}`);
    props[block.id] = block.props.map((spec) => {
      const { kept } = keptLayers(spec, layers[spec.name] ?? []);
      const values = kept.length > 0 || !spec.default ? kept : [{ layer: "default", value: spec.default }];
      return { ...propSpecOf(spec), values: values.map((v) => value(spec.name, v)) };
    });
  }

  return {
    name: verb.name,
    engine: verb.engine,
    engineRef,
    plugin: step.plugin,
    description: verb.description,
    public: isPublic,
    sourcePath,
    artifactPath,
    props,
    includes: dedupePreserveOrder([...includeNamesIn(step.tree), ...includeNames(fillBodies)]),
    ...pipelineField,
  };
}

function propSpecOf(spec: PropSpec): CompositionPropSpec {
  return { name: spec.name, merge: spec.merge, contract: spec.contract, required: spec.default === null, default: spec.default };
}

/** A shared engine's binder names the verb that runs the default pipeline; with no default, the verb naming no pipeline, else the first listed. */
function binderVerbs(roster: VerbDef[], pipelines: Record<string, string[]>): Map<string, string> {
  const fallback = defaultPipeline(pipelines);
  const rank = (verb: VerbDef): number =>
    fallback !== null ? ((verb.pipeline ?? fallback) === fallback ? 0 : 1) : verb.pipeline === undefined ? 0 : 1;
  const chosen = new Map<string, VerbDef>();
  for (const verb of roster) {
    const ref = `mattstack:${verb.engine}`;
    const held = chosen.get(ref);
    if (!held || rank(verb) < rank(held)) chosen.set(ref, verb);
  }
  return new Map([...chosen].map(([ref, verb]) => [ref, verb.name]));
}

/**
 * verbs[] is roster-shaped and therefore an incomplete binding universe:
 * measured against a live pack, stubs.jsonc's verbs and the manifest's
 * binding keys intersect on a minority -- the rest are pipeline stages,
 * cross-plugin keys (e.g. board:review), and mattstack skills that bind
 * fills without being a roster verb or a pipeline stage. binders[] inverts
 * every key in Resolved.bindings and every pipeline override's key instead,
 * so an inverse index built from it
 * (rather than from verbs[]) doesn't render genuinely-bound fills as
 * orphaned.
 *
 * `verb` is set by matching a roster entry's `mattstack:<engine>` against
 * the ref -- loadStepSource hardcodes plugin: "mattstack" as a literal, so
 * this is a cheap string match needing no plugin resolution and no
 * successful step load. Kind is derived from ref membership in the
 * manifest's own pipelines block (never from string heuristics like
 * includes("stage-"), which breaks the day a stage is renamed): a match
 * there is "stage"; a roster match is "verb"; a remaining mattstack: ref is
 * "skill" (a plugin skill binding fills without being either); anything
 * else is cross-plugin, "external".
 */
function buildBinders(resolved: Resolved, pipelines: Record<string, string[]>): CompositionBinder[] {
  const stageRefs = new Set(Object.values(pipelines).flat());
  const verbByEngineRef = binderVerbs(resolved.fullRoster, pipelines);

  const overridesByPipeline = Object.entries(resolved.pipelineBindings);
  const refs = new Set(Object.keys(resolved.bindings));
  for (const [, overrides] of overridesByPipeline) for (const ref of Object.keys(overrides)) refs.add(ref);

  return [...refs].map((ref) => {
    const verbName = verbByEngineRef.get(engineRefOf(ref)) ?? null;
    const kind: CompositionBinderKind = verbName
      ? "verb"
      : stageRefs.has(engineRefOf(ref))
        ? "stage"
        : ref.startsWith("mattstack:")
          ? "skill"
          : "external";
    const defaults = Object.hasOwn(resolved.bindings, ref) ? resolved.bindings[ref]! : {};
    const propOverrides = (name: string): CompositionBinderOverride[] =>
      overridesByPipeline.flatMap(([pipeline, overrides]) => {
        const props = Object.hasOwn(overrides, ref) ? overrides[ref]! : {};
        if (!Object.hasOwn(props, name)) return [];
        return [{ pipeline, boundTo: props[name]!, layer: resolved.provenance[pipelineBindingKey(pipeline, ref, name)] ?? null }];
      });
    const propNames = new Set(Object.keys(defaults));
    for (const [, overrides] of overridesByPipeline) {
      if (Object.hasOwn(overrides, ref)) for (const name of Object.keys(overrides[ref]!)) propNames.add(name);
    }
    return {
      ref,
      verb: verbName,
      kind,
      props: [...propNames].map((name) => {
        const overrides = propOverrides(name);
        const base = Object.hasOwn(defaults, name)
          ? { name, boundTo: defaults[name]!, layer: resolved.provenance[`${ref} ${name}`] ?? null, ...bindingOrigin(resolved.pluginRoots, defaults[name]!) }
          : { name, boundTo: "", layer: null };
        return overrides.length > 0 ? { ...base, overrides } : base;
      }),
    };
  });
}

/** A binder prop names its fill only by binding, so its origin is found where a verb prop's is: the dir loadAttachment resolves. */
function bindingOrigin(roots: PluginRoots, boundTo: string): Partial<Origin> {
  const plugin = boundTo.split(":")[0] ?? "";
  try {
    return originFor(roots, plugin, loadAttachment(boundTo, "binder", roots).dir);
  } catch {
    return originOf(roots, plugin);
  }
}

/** A `{{pipeline.table}}` expands to a `verb.path` per row, so a stage flipping public or internal still lists the work verb for rebuild. */
function compositionPlaceholders(step: StepSource, target: CompileTarget, resolved: Resolved): CompositionTarget["placeholders"] {
  return walk(step.tree).flatMap((block) =>
    findPlaceholders(block.text).flatMap((p) => {
      const at = { file: block.relPath, line: block.textStartLine + p.line - 1 };
      if (p.kind.startsWith("props.")) return [{ kind: "prop", arg: `${block.id}.${p.kind.slice("props.".length)}`, ...at }];
      if (p.kind !== "pipeline.table" || target.isStage) return [{ kind: p.kind, arg: p.arg, ...at }];
      const { pipeline } = verbPipeline(target.verb, resolved.pipelines);
      const entries = pipeline === null ? undefined : resolved.stageEntries[pipeline];
      if (!entries) return [{ kind: p.kind, arg: p.arg, ...at }];
      return entries.map((e) => ({ kind: "verb.path", arg: e.name, ...at }));
    }),
  );
}

function buildCompositionTargets(resolved: Resolved, plan: CompilePlan): CompositionTarget[] {
  return plan.targets.map((t) => {
    let step: StepSource | null = null;
    let engineError: string | null = null;
    try {
      step = loadStepSource(t.verb.engine, resolved.pluginRoots);
    } catch (err) {
      engineError = (err as Error).message;
    }
    return {
      name: t.verb.name,
      kind: t.isStage ? "stage" : "verb",
      public: t.isPublic,
      artifactPath: join(outDirFor(resolved.packDir, t.verb.name, t.isPublic), "SKILL.md"),
      templatePath: step ? step.tree.root.path : null,
      placeholders: step ? compositionPlaceholders(step, t, resolved) : [],
      props: step
        ? Object.fromEntries(walk(step.tree).filter((b) => b.props.length > 0).map((b) => [b.id, b.props.map(propSpecOf)]))
        : {},
      engineError,
      ...(t.isStage && t.verb.pipeline !== undefined ? { engine: t.verb.engine, pipeline: t.verb.pipeline } : {}),
    };
  });
}

/**
 * Nothing else in rt enumerates the universe of fills.
 * invocableRoster walks only skills/ and the manifest's skills roots (never
 * attachments/, where fills live); enumerateSkillEntries covers one pack's attachments/ only, with
 * bare names and no provides. This walks every plugin root's skills/ AND
 * attachments/ and keeps only entries carrying frontmatter metadata.provides
 * -- that field is what makes an entry a fill rather than a roster/verb
 * skill.
 */
function enumerateFills(pluginRoots: PluginRoots): CompositionFill[] {
  const fills: CompositionFill[] = [];

  for (const [pluginName, root] of Object.entries(pluginRoots.byName)) {
    for (const registered of [true, false] as const) {
      const rootDir = join(root.dir, registered ? "skills" : "attachments");
      for (const entry of enumerateSkillEntries(rootDir).values()) {
        const skillMdPath = join(entry.dir, "SKILL.md");
        let provides = "";
        try {
          const { frontmatter } = stripFrontmatter(readFileSync(skillMdPath, "utf8"));
          const metadata = frontmatter.metadata && typeof frontmatter.metadata === "object"
            ? (frontmatter.metadata as Record<string, unknown>)
            : {};
          provides = typeof metadata.provides === "string" ? metadata.provides : "";
        } catch {
          continue; // unreadable SKILL.md: not a usable fill
        }
        if (!provides) continue; // no metadata.provides: a roster/verb skill, not a fill
        fills.push({ binding: `${pluginName}:${entry.name}`, provides, sourcePath: skillMdPath, registered, ...originFor(pluginRoots, pluginName, entry.dir) });
      }
    }
  }

  return fills.sort((a, b) => a.binding.localeCompare(b.binding));
}

export function compositionBlocks(payload: CompositionPayload): Block[] {
  const verbs = payload.verbs.map((verb) =>
    verb.engineError
      ? out.line("failed", verb.name, verb.engineError)
      : out.tree(
          [out.strong(verb.name), "  ", out.dim(`${verb.engineRef ?? verb.engine}, ${verb.public ? "public" : "internal"}`)],
          Object.entries(verb.props).flatMap(([block, props]) =>
            props.map((prop) => {
              const name = `${block}.${prop.name}`;
              if (prop.values.length === 0) return [name, "not bound"];
              const bound = prop.values.map((v) => (v.resolveError ? `error: ${v.resolveError}` : v.boundTo)).join(", ");
              return [name, bound, out.dim(prop.values.map((v) => v.layer).join(", "))];
            }),
          ),
        ),
  );
  return [out.section(`Pack ${payload.pack}`, undefined, ...verbs), out.kv("Fills", String(payload.fills.length)), out.kv("Binders", String(payload.binders.length))];
}

export async function skillsComposition(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    // composition never takes --verb: resolved.roster is selectVerbs-filtered,
    // and binders[]/fills[] are always complete, so a filtered verbs[] would
    // contradict them inside the same payload. Use fullRoster unconditionally.
    const flags = parseFlags(args);
    const resolved = await resolve(flags);
    const publicSet = resolved.surface ? new Set(resolved.surface.public) : null;
    // A rosterless pack (e.g. the mattstack plugin itself) short-circuits
    // resolve(): bindings is {} and pluginRoots is empty, so verbs/binders/fills
    // all come back empty here too -- that is correct, not a failure.
    const pipelines = resolved.pipelines;

    const verbs = resolved.fullRoster.map((verb) => buildCompositionVerb(verb, resolved, publicSet));
    const fills = enumerateFills(resolved.pluginRoots);
    const binders = buildBinders(resolved, pipelines);
    const compilePlan = compileTargets(resolved, publicSet, null);
    const targets = buildCompositionTargets(resolved, compilePlan);
    const basePlan = resolved.fullRoster.length > 0 ? basePlanFor(resolved, compilePlan.verbSides) : null;
    const base = basePlan?.base ?? null;
    // Only base text records a missing value, so a pack with no org base skips the in-memory compile.
    if (basePlan && resolved.teamContext && resolved.teamContext.basePlugins.size > 0) {
      const planned = plannedAttachmentsOf(basePlan);
      for (const target of compilePlan.targets) tryCompileVerb(target, resolved, compilePlan.knownTargetDirs, compilePlan.verbSides, planned, identityIfAny(resolved));
    }
    refuseMissingValues(resolved);

    const payload: CompositionPayload = {
      pack: resolved.team,
      packDir: resolved.packDir,
      manifestPath: resolved.manifestPath,
      verbs,
      fills,
      binders,
      pipelines,
      targets,
      extends: base ? { name: base.name, version: base.version } : null,
    };

    if (flags.json) {
      out.json(payload);
      return;
    }
    out.print(...compositionBlocks(payload));
  });
}

// ─── rt skills anatomy ─────────────────────────────────────────────────────

/** A file's line count as an editor shows it: the trailing newline ends the last line rather than starting another. */
function fileLineCount(text: string): number {
  if (text === "") return 0;
  const count = text.split("\n").length;
  return text.endsWith("\n") ? count - 1 : count;
}

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function spanText(span: [number, number] | null): string {
  return span ? `${span[0]}-${span[1]}` : "-";
}

export async function skillsAnatomy(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const at = args.indexOf("--skill");
    if (at < 0) throw new SkillsUsageError("rt skills anatomy needs --skill <name>", usageFailure("Which skill?", "rt skills anatomy --skill <name>"));
    const skill = requireFlagValue("--skill", args[at + 1]);
    const flags = parseFlags([...args.slice(0, at), ...args.slice(at + 2)]);
    const resolved = await resolve(flags);
    const publicSet = resolved.surface ? new Set(resolved.surface.public) : null;
    const plan = compileTargets(resolved, publicSet, null);
    const target = plan.targets.find((t) => t.verb.name === skill);
    if (!target) {
      throw new SkillsUsageError(`no skill named "${skill}" in pack ${resolved.team}`, {
        title: `The ${resolved.team} pack has no skill called ${skill}`,
        next: out.cmd(`rt skills surface list --pack ${resolved.team}`),
      });
    }

    const basePlan = requireBasePlan(resolved, plan.verbSides);
    const planned = plannedAttachmentsOf(basePlan);
    const result = compileVerb(target, resolved, plan.knownTargetDirs, plan.verbSides, planned, identityIfAny(resolved));
    refuseMissingValues(resolved);
    const files = await withViewMaps(resolved, (mapsFrom) => closedViewFiles(resolved, target, result.files, result.pointers, plan.verbSides, planned, mapsFrom));
    const main = files.find((f) => "content" in f && f.path === "SKILL.md");
    if (!main || !("content" in main)) throw new SkillsUsageError(`${skill}: produced no SKILL.md`);
    const fresh = main.content;
    const { step, includes, values } = result.anatomy;
    const renderedPath = join(outDirFor(resolved.packDir, skill, target.isPublic), "SKILL.md");
    const committed = readIfExists(renderedPath);
    // A husk pack commits only the husk: the parts come from the working tree, and the husk alone says whether a compile is due.
    const huskDue = resolved.husks && committed !== null && committed !== huskFor(fresh, unitId(identityIfAny(resolved)?.name ?? resolved.team, skill));
    const onDisk = resolved.husks ? null : committed;
    const shown = onDisk ?? fresh;

    const built = builtVersionsOf(onDisk ?? "", readLock(resolved.packDir).targets[lockTarget(resolved.packDir, skill, target.isPublic)]);
    const builtVersion = (key: string) => built.parts.get(key)?.at(-1) ?? null;
    const sources: Record<string, AnatomySource> = {};
    // A tree include renders through block seams of its own, so only a flat include has an include part.
    for (const [name, inc] of Object.entries(includes)) {
      if (inc.tree) continue;
      const key = `include:${name}`;
      sources[key] = { ref: `${inc.plugin}:${name}`, path: join(inc.dir, "SKILL.md"), version: inc.version, builtVersion: builtVersion(key), lines: inc.body.split("\n").length, ...originFor(resolved.pluginRoots, inc.plugin, inc.dir) };
    }
    // An add prop renders one part per value under the same key, so each part takes its value's source in order.
    const propSources = new Map<string, AnatomySource[]>();
    for (const [id, props] of values) {
      for (const [name, value] of props) {
        const key = `prop:${id}.${name}`;
        propSources.set(key, value.sources.map(({ fill }, i) => ({
          ref: fill.binding,
          path: join(fill.dir, fill.file ?? "SKILL.md"),
          version: fill.version,
          builtVersion: built.parts.get(key)?.[i] ?? null,
          lines: fill.body.split("\n").length,
          ...originFor(resolved.pluginRoots, fill.plugin, fill.dir),
        })));
      }
    }
    const team = resolved.teamContext?.values;
    if (team) {
      for (const extent of partExtents(fresh)) {
        if (!extent.key.startsWith("section:")) continue;
        const name = extent.key.slice("section:".length);
        sources[extent.key] = { ref: `${team.plugin}:pack/sections/${name}.md`, path: join(resolved.packDir, "pack", "sections", `${name}.md`), version: team.version, builtVersion: builtVersion(extent.key), lines: extent.text.split("\n").length };
      }
    }
    const changedKeys = onDisk ? changedPartKeys(onDisk, fresh) : new Set<string>();
    // check masks the compiler's version and sha stamps before comparing, and so must this, or the two disagree.
    const staleBecause: DriftCause[] = onDisk ? skillMdDriftCauses(maskProvenance(onDisk), maskProvenance(fresh)) : huskDue ? ["structure"] : [];
    const status = committed === null ? "never-compiled" : staleBecause.length > 0 ? "stale" : "in-sync";
    const parts = partsFromMarkers(shown, sources, changedKeys).map((part) => {
      if (part.kind !== "prop") return part;
      const source = propSources.get(`prop:${part.name}`)?.shift();
      return source ? { ...part, source } : part;
    });
    const templatePath = step.tree.root.path;

    const payload: AnatomyPayload = {
      pack: resolved.team,
      skill,
      kind: target.isStage ? "stage" : "verb",
      public: target.isPublic,
      description: (target.isStage ? step.description : target.verb.description) || null,
      template: {
        ref: `${step.plugin}:${step.name}`,
        path: templatePath,
        version: step.version,
        builtVersion: onDisk ? built.root : null,
        lines: fileLineCount(readFileSync(templatePath, "utf8")),
        ...originFor(resolved.pluginRoots, step.plugin, step.dir),
      },
      rendered: { path: renderedPath, exists: committed !== null, lines: fileLineCount(shown), ...(resolved.husks ? { husk: true as const, text: fresh } : {}) },
      status,
      staleBecause,
      parts,
      links: linksIn(shown),
    };

    if (flags.json) {
      out.json(payload);
      return;
    }
    out.print(out.table(
      payload.parts.map((p) => [p.kind, p.name ?? "", spanText(p.templateLines), spanText(p.renderedLines)]),
      ["Part", "Name", "Template lines", "Rendered lines"],
    ));
  });
}

// ─── rt skills blocks ──────────────────────────────────────────────────────

const KIND_GLYPH: Record<PayloadBlock["kind"], string> = { step: "○", question: "◇", gate: "⚑", note: "▤", shared: "⧉" };

export function blocksTree(payload: BlocksPayload): Block {
  const rows = payload.blocks.slice(1).map((b) => [`${"  ".repeat(b.depth - 1)}${KIND_GLYPH[b.kind]} ${b.label}`]);
  return out.tree(payload.skill, rows);
}

/** The console reads the code: `not-a-block-tree` draws the hand-written fallback, `stale-engine` a note to update the plugin. */
function refuseNotABlockTree(skill: string, json: boolean, staleEngine = false): void {
  const err = staleEngine
    ? new UserActionableError("stale-engine", "The installed mattstack plugin is older than this rt", {}, {
        why: `Its copy of the ${skill} skill is one SKILL.md file, and this rt reads only block trees. ${STALE_ENGINE_UPDATE}`,
        next: STALE_ENGINE_NEXT,
      })
    : new UserActionableError("not-a-block-tree", `The ${skill} skill is not built from blocks`, {}, { why: "It is written as one SKILL.md file, not a folder of block files." });
  if (json) out.json(userErrorPayload(err));
  else out.fail(failureFor(err));
  process.exitCode = 1;
}

export async function skillsBlocks(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const at = args.indexOf("--skill");
    if (at < 0) throw new SkillsUsageError("rt skills blocks needs --skill <name>", usageFailure("Which skill?", "rt skills blocks --skill <name>"));
    const skill = requireFlagValue("--skill", args[at + 1]);
    const flags = parseFlags([...args.slice(0, at), ...args.slice(at + 2)]);
    const resolved = await resolve(flags);
    const publicSet = resolved.surface ? new Set(resolved.surface.public) : null;
    const plan = compileTargets(resolved, publicSet, null);
    const target = plan.targets.find((t) => t.verb.name === skill);
    if (!target) {
      if (enumerateRegistered(resolved.packDir).has(skill)) return refuseNotABlockTree(skill, flags.json);
      throw new SkillsUsageError(`no skill named "${skill}" in pack ${resolved.team}`, {
        title: `The ${resolved.team} pack has no skill called ${skill}`,
        next: out.cmd(`rt skills surface list --pack ${resolved.team}`),
      });
    }

    // Before compiling, so an engine with no block tree answers not-a-block-tree rather than a load error.
    try {
      loadStepSource(target.verb.engine, resolved.pluginRoots);
    } catch (err) {
      if (err instanceof NotABlockTreeError) return refuseNotABlockTree(skill, flags.json, true);
      if (err instanceof BlockError) throw new SkillsUsageError(err.message);
      throw new SkillsUsageError(`skill "${skill}": ${(err as Error).message}`);
    }

    const basePlan = requireBasePlan(resolved, plan.verbSides);
    const planned = plannedAttachmentsOf(basePlan);
    const result = compileVerb(target, resolved, plan.knownTargetDirs, plan.verbSides, planned, identityIfAny(resolved));
    refuseMissingValues(resolved);
    const files = await withViewMaps(resolved, (mapsFrom) => closedViewFiles(resolved, target, result.files, result.pointers, plan.verbSides, planned, mapsFrom));
    const main = files.find((f) => "content" in f && f.path === "SKILL.md");
    if (!main || !("content" in main)) throw new SkillsUsageError(`${skill}: produced no SKILL.md`);
    const { step, includes, values } = result.anatomy;
    const tree = step.tree;

    const payload = buildBlocksPayload({
      pack: resolved.team,
      skill,
      kind: target.isStage ? "stage" : "verb",
      plugin: step.plugin,
      tree,
      includes: Object.fromEntries(Object.entries(includes).flatMap(([name, inc]) => (inc.tree ? [[name, inc.tree] as const] : []))),
      values,
      compiled: main.content,
      base: basePlan.base?.name ?? null,
    });
    if (flags.json) {
      out.json(payload);
      return;
    }
    out.print(blocksTree(payload));
  });
}

// ─── rt skills changes ─────────────────────────────────────────────────────

const GIT_TIMEOUT_MS = 5000;
const GIT_WRITE_TIMEOUT_MS = 60_000;

/**
 * The console polls `changes`, so a read must never take index.lock: a plain
 * `git status` refreshes the index and would lock out a concurrent add or
 * commit. `core.quotePath=false` keeps non-ASCII names literal; paths with
 * spaces or quotes still arrive quoted, which parsePorcelain undoes.
 */
function runGit(packDir: string, args: string[], opts: { timeoutMs?: number; env?: Record<string, string | undefined> } = {}) {
  return runCapture(["git", "--no-optional-locks", "-c", "core.quotePath=false", ...args], {
    cwd: packDir,
    stderr: "pipe",
    timeoutMs: opts.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(opts.env ? { env: opts.env } : {}),
  });
}

/** HEAD's copy of a pack-relative file, or null when HEAD has none (a new file, or a repo with no commits yet). */
async function committedText(packDir: string, team: string, rel: string): Promise<string | null> {
  const res = await runGit(packDir, ["show", `HEAD:./${rel}`]);
  if (res.exitCode === -1) throw new SkillsUsageError(`pack ${team}: ${describeGitFailure(res)}`);
  return res.exitCode === 0 ? res.stdout : null;
}

/** The in-scope files with their content ids, the binding and surface edits, and the signature over all of them. */
async function signedChanges(packDir: string, team: string, inScope: PendingFile[]): Promise<{ files: HashedFile[]; signature: string } & PackSideChanges> {
  const files = await withHashes(packDir, inScope, async (paths) => {
    const res = await runGit(packDir, ["hash-object", "--", ...paths]);
    if (res.exitCode !== 0) throw new SkillsUsageError(`pack ${team}: ${describeGitFailure(res)}`);
    return res.stdout;
  });
  const side = await packSideChanges(packDir, (rel) => committedText(packDir, team, rel));
  return { files, ...side, signature: pendingSignature({ files, ...side }) };
}

/**
 * Every pending file with a side inside the pack, pack-relative, whether or
 * not it is in the pack's scope. The status covers the whole repo, because one
 * limited to the pack directory cannot pair a rename whose source lies outside
 * it and shows the destination as a plain add; the other side of such a
 * rename is spelled as a path that climbs out of the pack.
 */
async function readPackPending(packDir: string, team: string): Promise<PendingFile[]> {
  const prefixRes = await runGit(packDir, ["rev-parse", "--show-prefix"]);
  if (prefixRes.exitCode !== 0) {
    if (isNotARepo(prefixRes)) {
      throw new SkillsUsageError(`pack ${team} is not inside a git checkout, so there is no way to tell what changed`, {
        title: `The ${team} pack is not inside a git checkout`,
        why: "Without git, rt cannot tell what changed.",
        details: packDir,
      });
    }
    throw new SkillsUsageError(`pack ${team}: ${describeGitFailure(prefixRes)}`);
  }
  const statusRes = await runGit(packDir, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (statusRes.exitCode !== 0) throw new SkillsUsageError(`pack ${team}: ${describeGitFailure(statusRes)}`);
  return packRelative(parsePorcelain(statusRes.stdout), prefixRes.stdout.trim()).filter(touchesPack);
}

function shownPath(f: PendingFile): string {
  return f.from === undefined ? f.path : `${f.from} -> ${f.path}`;
}

/** The trial branch the pack's org copy is on; the data branch, a member's pack or a paused clone has none. */
function trialBranchOf(packDir: string): string | undefined {
  const at = orgOfPackDir(packDir);
  if (at === null) return undefined;
  const [data, trial] = approvedBranches(createRealProbes(), at.org, at.root);
  const branch = currentBranchSync(at.root);
  return trial !== undefined && branch === trial && branch !== data ? trial : undefined;
}

export async function skillsChanges(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const flags = parseFlags(args);
    const { team, packDir } = await resolvePack(flags);

    const all = await readPackPending(packDir, team);
    const outsideScope = all.filter((f) => !fullyInScope(f));
    const signed = await signedChanges(packDir, team, all.filter(fullyInScope));
    const payload: ChangesPayload = {
      pack: team,
      packDir,
      dirty: all.length > 0,
      files: signed.files,
      outsideScope,
      bindings: signed.bindings,
      surface: signed.surface,
      signature: signed.signature,
    };
    const trial = trialBranchOf(packDir);
    if (trial !== undefined) payload.trialBranch = trial;

    if (flags.json) {
      out.json(payload);
      return;
    }
    if (!payload.dirty) {
      out.print(out.line("done", `Pack ${team} has nothing waiting to sync`));
      return;
    }
    const fileRows = (group: string, rows: PendingFile[]) => (rows.length > 0 ? [{ group }, ...rows.map((f) => [f.status, shownPath(f)])] : []);
    const blocks = [
      out.line("pending", `Pack ${team} has changes that are not synced yet`, trial === undefined ? undefined : `On the trial branch ${trial}: a sync pushes them there, not to the data branch`),
      out.table([...fileRows("Pack files", payload.files), ...fileRows("Other files", outsideScope)], ["Status", "Path"]),
    ];
    if (payload.bindings.length > 0) {
      blocks.push(out.table(payload.bindings.map((b) => [b.pipeline === undefined ? `${b.engineRef} ${b.slot}` : `${b.pipeline}: ${b.engineRef} ${b.slot}`, b.from ?? "(none)", b.to ?? "(none)"]), ["Binding", "Was", "Now"]));
    }
    if (payload.surface.length > 0) {
      blocks.push(out.table(payload.surface.map((c) => [c.skill, c.from, c.to]), ["Skill", "Was", "Now"]));
    }
    out.print(...blocks);
  });
}

// ─── rt skills discard ─────────────────────────────────────────────────────

export type DiscardPayload = { pack: string; packDir: string; discarded: PendingFile[] };

export type DiscardIo = {
  interactive: () => boolean;
  confirm: (message: string) => Promise<boolean>;
  sharedCheckout: () => string | null;
};

const REAL_DISCARD_IO: DiscardIo = {
  interactive,
  confirm: async (message) => (await import("../lib/ui/prompts.ts")).confirm({ message, destructive: true }),
  sharedCheckout: () => resolveSharedCheckout(homedir(), existsSync, readDevModeConfig().sourcePath ?? null),
};

/**
 * Every path, tracked or not, is one the pending read listed, named to git
 * literally: tracked files are restored, both sides of a rename included, and
 * untracked files are cleaned one by one, so a file that lands after the read
 * is never touched. Git never sees a bare `.`, a whole pack root or a path
 * outside the pack's scope.
 */
async function discardPending(packDir: string, team: string, pending: PendingFile[]): Promise<PendingFile[]> {
  const fail = (res: GitRun) => new SkillsUsageError(`pack ${team}: ${describeGitFailure(res)}`);
  const tracked = pending.filter((f) => f.status !== "??");
  const untracked = pending.filter((f) => f.status === "??");
  const discarded = [...tracked];

  if (tracked.length > 0) {
    const res = await runGit(packDir, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...literalPathspecs(tracked)], { timeoutMs: GIT_WRITE_TIMEOUT_MS });
    if (res.exitCode !== 0) throw fail(res);
  }

  if (untracked.length > 0) {
    const dryRun = await runGit(packDir, ["clean", "-n", "--", ...literalPathspecs(untracked)], { env: { ...childEnv(), LC_ALL: "C" } });
    if (dryRun.exitCode !== 0) throw fail(dryRun);
    const doomed = parseCleanDryRun(dryRun.stdout);
    if (doomed.length > 0) {
      const res = await runGit(packDir, ["clean", "-f", "--", ...literalPathspecs(doomed)], { timeoutMs: GIT_WRITE_TIMEOUT_MS });
      if (res.exitCode !== 0) throw fail(res);
      pruneEmptiedDirs(packDir, doomed.map((f) => f.path));
      discarded.push(...doomed);
    }
  }
  return discarded;
}

function changedUnderDiscard(message: string, title: string, next: string): SkillsUsageError {
  return new SkillsUsageError(`${message}, so nothing was thrown away`, {
    title,
    why: "rt threw nothing away. Look over the changes again, then discard.",
    next: out.cmd(next),
  });
}

/** Takes `--expect <signature>` out of the arguments; parseFlags is shared by every skills verb, and only discard takes it. */
function takeExpect(args: string[]): { expect: string | null; rest: string[] } {
  const i = args.indexOf("--expect");
  if (i === -1) return { expect: null, rest: args };
  const value = args[i + 1];
  if (value === undefined || !SIGNATURE_RE.test(value)) {
    throw new SkillsUsageError(
      "--expect needs the signature that rt skills changes --json prints",
      usageFailure("Which signature?", "rt skills discard --pack <name> --expect <signature>", "Pass the signature rt skills changes --json printed for the changes you looked at."),
    );
  }
  return { expect: value, rest: [...args.slice(0, i), ...args.slice(i + 2)] };
}

export async function skillsDiscard(args: string[], _ctx: CommandContext = {}, io: DiscardIo = REAL_DISCARD_IO): Promise<void> {
  await withCleanErrors(args, async () => {
    const { expect, rest } = takeExpect(args);
    const flags = parseFlags(rest);
    if (!flags.team) {
      throw new SkillsUsageError(
        "rt skills discard needs --pack <name>; it throws work away, so it never guesses which pack",
        usageFailure("Which pack?", "rt skills discard --pack <name>", "This throws work away, so it never guesses the pack."),
      );
    }
    const { team, packDir } = await resolvePack(flags);
    const shared = io.sharedCheckout();
    if (insideCheckout(packDir, shared)) {
      throw new SkillsUsageError(`pack ${team} is in the shared checkout at ${shared}, which rt never writes to; changes there go through a pull request`, {
        title: `The ${team} pack is in the shared checkout, which rt never changes`,
        why: "Changes there go through a pull request.",
        ...(shared ? { details: shared } : {}),
      });
    }

    let pending = (await readPackPending(packDir, team)).filter(fullyInScope);
    const prompting = pending.length > 0 && !flags.json && io.interactive();
    const signature = expect !== null || prompting ? (await signedChanges(packDir, team, pending)).signature : null;
    if (expect !== null && signature !== expect) {
      throw changedUnderDiscard(`pack ${team} changed since its pending changes were shown`, `The ${team} pack changed since its changes were shown`, `rt skills changes --pack ${team}`);
    }
    if (prompting) {
      out.print(
        out.line("pending", `Pack ${team} has ${pending.length === 1 ? "1 change" : `${pending.length} changes`} that are not synced yet`),
        out.table(pending.map((f) => [f.status, shownPath(f)]), ["Status", "Path"]),
      );
      if (!(await io.confirm("Throw these away? This cannot be undone."))) {
        out.print(out.line("skipped", `Kept every change in pack ${team}`));
        return;
      }
      // The list stayed on screen while the person decided; anything that
      // moved since is not what they said yes to.
      const now = (await readPackPending(packDir, team)).filter(fullyInScope);
      if ((await signedChanges(packDir, team, now)).signature !== signature) {
        throw changedUnderDiscard(`pack ${team} changed while you were deciding`, `The ${team} pack changed while you were deciding`, `rt skills discard --pack ${team}`);
      }
      pending = now;
    }
    const payload: DiscardPayload = { pack: team, packDir, discarded: await discardPending(packDir, team, pending) };

    if (flags.json) {
      out.json(payload);
      return;
    }
    if (payload.discarded.length === 0) {
      out.print(out.line("done", `Pack ${team} has nothing to throw away`));
      return;
    }
    const count = payload.discarded.length;
    out.print(
      out.line("done", `Threw away ${count} ${count === 1 ? "change" : "changes"} in pack ${team}`),
      out.table(payload.discarded.map((f) => [f.status, shownPath(f)]), ["Status", "Path"]),
    );
  });
}

/**
 * A registered-repo sweep treats a skip (mattstack plugin not installed yet)
 * as the normal fresh-machine outcome and exits 0. A single --dir checkout
 * keeps merge-manifests.sh's contract, which its wrapper relays: 0 written,
 * 2 nothing declared for it, 1 failed or nothing could be written.
 */
function materializeExitCode(result: MaterializeSkillsResult, single: boolean): number {
  if (result.skipped) return single ? 1 : 0;
  if (single && result.repos[0]?.noManifest) return 2;
  return result.repos.some((r) => !r.ok && !r.noManifest) ? 1 : 0;
}

export function materializeBlocks(result: MaterializeSkillsResult): Block[] {
  if (result.skipped) return [out.line("skipped", "Nothing was written", result.reason)];
  return result.repos.flatMap((r) => [
    out.line(r.ok ? "done" : r.noManifest ? "skipped" : "failed", r.name, r.detail),
    ...(r.migrated ? [out.callout("note", ["Renamed the old merged file to ", out.dim(r.migrated)])] : []),
    ...(r.pruned?.length ? [out.callout("note", `${setAsideLine(r.pruned.length)}: ${r.pruned.join(", ")}`)] : []),
  ]);
}

export async function skillsMaterialize(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const flag = (name: string) => (args.includes(name) ? requireFlagValue(name, skillsFlagValue(args, name)) : undefined);
  let repo: string | undefined;
  let dir: string | undefined;
  await withCleanErrors(args, async () => {
    repo = flag("--repo");
    dir = flag("--dir");
  });

  try {
    const result = await materializeSkills(createRealProbes(), { repo, dir });
    if (result.skipped && result.waiting) refuseLayoutWaiting(new UserActionableError("org-layout-waiting", result.reason), json);
    if (json) out.json(envelope(result));
    else out.print(...materializeBlocks(result));
    const code = materializeExitCode(result, dir !== undefined);
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    if (err instanceof UserActionableError) exitUserError(err, json);
    throw err;
  }
}

// ─── rt skills surface -- list / set / apply / palette ────────────────

type SurfaceFlags = {
  team: string | null;
  dryRun: boolean;
  packDir: string | null;
  mattstackDir: string | null;
  manifest: string | null;
  repo: string | null;
  json: boolean;
};

export type SurfaceRow = {
  name: string;
  kind: "compiled" | "hand-authored" | "missing";
  status: "public" | "internal";
  base?: string;
  /** A base fill: built into other skills, so it cannot be switched on. */
  fill?: true;
  /** The base pack's own file, for a row copied from one. */
  basePath?: string;
  path?: string;
  disableModelInvocation?: "on" | "off" | "locked";
};

/** A skill rt installs exactly as it sits in the pack reads as standard; --json keeps `hand-authored`. */
function kindLabel(kind: SurfaceRow["kind"]): string {
  if (kind === "missing") return "(no files on disk)";
  return kind === "hand-authored" ? "standard" : kind;
}

function parseSurfaceFlags(args: string[]): { flags: SurfaceFlags; rest: string[] } {
  let team: string | null = null;
  let dryRun = false;
  let packDir: string | null = null;
  let mattstackDir: string | null = null;
  let manifest: string | null = null;
  let repo: string | null = null;
  let json = false;
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--pack":
      case "--team": team = args[++i] ?? team; break;
      case "--dry-run": dryRun = true; break;
      case "--pack-dir": packDir = requireFlagValue("--pack-dir", args[++i]); break;
      case "--mattstack-dir": mattstackDir = args[++i] ?? null; break;
      case "--manifest": manifest = args[++i] ?? null; break;
      case "--repo": repo = requireFlagValue("--repo", args[++i]); break;
      case "--json": json = true; break;
      default: rest.push(a);
    }
  }

  return { flags: { team, dryRun, packDir, mattstackDir, manifest, repo, json }, rest };
}

/** Pins the pack on the flags so the compile delegation and the printed header name the same pack the user picked. */
async function resolveSurfacePaths(flags: SurfaceFlags): Promise<{ packDir: string; pack?: PackInfo }> {
  const target = await resolvePack(flags);
  flags.team = target.team;
  flags.packDir = target.packDir;
  return { packDir: target.packDir, pack: target.pack };
}

/** A block tree is engine source, never compile output, so it is never swept as a stale compiled dir. */
function isHandWrittenDir(dir: string): boolean {
  return isBlockTree(dir) || (existsSync(join(dir, "SKILL.md")) && !isCompiledDir(dir));
}

function isCompiledDir(dir: string): boolean {
  return isEmittedAttachmentDir(dir) || hasCompiledHeader(dir);
}

/** Stub verb names are always compile targets; a materialized dir carrying the compiler header is one too, even if its verb was since retired from stubs.jsonc, and so is a dir carrying compile's compiled.json, a base attachment compile copied in. */
function classify(name: string, dir: string | null, verbNames: Set<string>): "compiled" | "hand-authored" {
  if (verbNames.has(name)) return "compiled";
  if (dir && isCompiledDir(dir)) return "compiled";
  return "hand-authored";
}

/** An engine a team pack compiles from: published as-is, its placeholders would ship unfilled. */
function isTemplate(name: string, dir: string | undefined, verbNames: Set<string>, stageNames: Set<string>): boolean {
  if (!dir || verbNames.has(name) || stageNames.has(name) || isCompiledDir(dir)) return false;
  const skillMd = join(dir, "SKILL.md");
  if (!existsSync(skillMd)) return false;
  return stripFrontmatter(readFileSync(skillMd, "utf8")).frontmatter.type === "pipeline-step";
}

function templateRefusal(name: string): SkillsRefusal {
  const title = `${name} is a template`;
  const why = "Team packs build skills from it. Switch on the skill a team pack builds from it instead.";
  return new SkillsRefusal(`${title}. ${why}`, { title, why });
}

function collectRegistry(packDir: string, verbNames: Set<string>) {
  const skillEntries = enumerateRegistered(packDir);
  const attachmentEntries = enumerateSkillEntries(join(packDir, "attachments"));
  const skillsNames = new Set(skillEntries.keys());
  const attachmentNames = new Set(attachmentEntries.keys());
  const allNames = new Set<string>([...skillsNames, ...attachmentNames, ...verbNames]);
  return { skillsNames, attachmentNames, allNames, skillEntries, attachmentEntries };
}

/** The set `set`'s first use bootstraps surface.jsonc from -- so the first edit is a delta from reality, not a cliff. */
function defaultPublicSet(skillsNames: Set<string>, verbNames: Set<string>): Set<string> {
  return new Set<string>([...skillsNames, ...verbNames]);
}

/**
 * No stages, not an error, when: the pack is rosterless (no verbs to pipeline),
 * or it has a roster but no manifest was discoverable (--manifest absent and
 * `findDefaultManifest` can't find one) -- the surface verbs must keep working
 * in both cases. A manifest that *is* found but fails to parse still throws.
 */
function stageNamesFor(flags: SurfaceFlags, packDir: string): Set<string> {
  if (readVerbRoster(packDir).length === 0) return new Set();
  const mattstackRoot = flags.mattstackDir ?? mattstackHome();
  const team = flags.team ?? packNameFor(packDir);
  let manifest: string;
  if (flags.manifest) {
    manifest = flags.manifest;
  } else {
    try {
      manifest = findDefaultManifest(mattstackRoot, team, packDir, flags.repo);
    } catch (err) {
      if (err instanceof SkillsUsageError) return new Set();
      throw err;
    }
  }
  try {
    return new Set(stageRoster(readManifestPipelines(manifest), readManifestPipelineLayered(manifest), readManifestLayered(manifest)).map((v) => v.name));
  } catch (err) {
    throw new SkillsUsageError((err as Error).message);
  }
}

function baseSourcePath(packDir: string, copyDir: string, base: string): string | null {
  const org = orgOfPackDir(packDir);
  if (!org) return null;
  const path = join(org.root, "mattstack", "org", "packs", base, "attachments", relativePath(join(packDir, "attachments"), copyDir), "SKILL.md");
  return existsSync(path) ? path : null;
}

export function computeRows(
  packDir: string,
  verbNames: Set<string>,
  surface: SurfaceConfig | null,
  stageNames: Set<string>,
): { source: string; rows: SurfaceRow[] } {
  const { skillsNames, allNames, skillEntries, attachmentEntries } = collectRegistry(packDir, verbNames);
  const publicSet = surface ? new Set(surface.public) : defaultPublicSet(skillsNames, verbNames);
  const surfacePath = surfaceFileFor(packDir);
  const source = surface && surfacePath
    ? surfacePath.slice(packDir.length + 1)
    : "no surface file yet, worked out from where each skill sits";

  const names = new Set<string>([...allNames, ...publicSet, ...stageNames]);
  const shown = [...names].sort().filter((name) => skillEntries.has(name) || !isTemplate(name, attachmentEntries.get(name)?.dir, verbNames, stageNames));
  const rows = shown.map((name) => {
    const copyDir = attachmentEntries.get(name)?.dir ?? null;
    const dir = skillEntries.get(name)?.dir ?? copyDir;
    const isStage = stageNames.has(name);
    const origin = dir ? originOfDir(dir) : {};
    const base = "origin" in origin ? origin.base : null;
    const fill = base !== null && copyDir !== null && sourceProvidesContract(join(copyDir, "SKILL.md"));
    const basePath = base !== null && copyDir !== null ? baseSourcePath(packDir, copyDir, base) : null;
    return {
      name,
      kind: isStage ? ("compiled" as const) : allNames.has(name) ? classify(name, dir, verbNames) : ("missing" as const),
      status: (!fill && publicSet.has(name) ? "public" : "internal") as "public" | "internal",
      ...(base === null ? {} : { base }),
      ...(fill ? { fill: true as const } : {}),
      ...(basePath ? { basePath } : {}),
      ...(dir && existsSync(join(dir, "SKILL.md")) ? { path: join(dir, "SKILL.md") } : {}),
    };
  });

  return { source, rows };
}

function writeSurfaceConfig(packDir: string, publicList: string[]): void {
  // Write back wherever the pack already keeps its surface (pack/ for team packs,
  // the plugin root for packs without a pack/ dir); new packs get pack/.
  const path = surfaceFileFor(packDir) ?? join(packDir, "pack", "surface.jsonc");
  mkdirSync(dirname(path), { recursive: true });
  // The leading comment block is the pack's own record (ratification notes,
  // what lives where); a rewrite carries it forward.
  const existing = existsSync(path) ? leadingCommentBlock(readFileSync(path, "utf8")) : "";
  const header = existing || "// surface.jsonc -- names this pack's public skills/ directories.";
  const json = JSON.stringify({ public: publicList }, null, 2);
  writeFileSync(path, `${header}\n${json}\n`);
}

function compileArgs(flags: SurfaceFlags, packDir: string): string[] {
  const args = ["--pack", flags.team ?? packNameFor(packDir), "--pack-dir", packDir];
  if (flags.mattstackDir) args.push("--mattstack-dir", flags.mattstackDir);
  if (flags.manifest) args.push("--manifest", flags.manifest);
  if (flags.repo) args.push("--repo", flags.repo);
  if (flags.dryRun) args.push("--dry-run");
  return args;
}

function isInsideGitWorkTree(dir: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Files git ignores inside a compiled dir (a __pycache__ from running the
 * verb's scripts in place, editor droppings) were never written by a compile
 * and are not drift. Outside a git checkout there are no ignore rules, so
 * every stray file counts. Paths are pack-relative, as git check-ignore
 * reports them.
 */
function gitIgnoredFiles(packDir: string, relPaths: string[]): Set<string> {
  if (relPaths.length === 0 || !isInsideGitWorkTree(packDir)) return new Set();
  const res = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd: packDir,
    input: relPaths.join("\0") + "\0",
    encoding: "utf8",
  });
  // exit 1 means nothing matched; any other non-zero status is a git error
  if (res.status !== 0) return new Set();
  return new Set(res.stdout.split("\0").filter(Boolean));
}

type PlannedMove = { fromRel: string; toRel: string };

/**
 * The source is the entry's real dir: a registered skill may live under any
 * plugin.json root (plugin/skills/<name>), not only skills/. A grouped skill
 * keeps its group on the other side.
 */
function planMove(packDir: string, entry: SkillEntry, to: "skills" | "attachments"): PlannedMove {
  return {
    fromRel: relativePath(canonicalPath(packDir), canonicalPath(entry.dir)),
    toRel: entry.group ? join(to, entry.group, entry.name) : join(to, entry.name),
  };
}

/** git mv keeps rename history for the common case; fixtures (and any non-git pack dir) fall back to a plain rename. */
function moveHandAuthoredDir(packDir: string, move: PlannedMove): string | null {
  const { fromRel, toRel } = move;
  mkdirSync(dirname(join(packDir, toRel)), { recursive: true });

  if (isInsideGitWorkTree(packDir)) {
    execFileSync("git", ["mv", fromRel, toRel], { cwd: packDir, stdio: "pipe" });
    return null;
  }

  renameSync(join(packDir, fromRel), join(packDir, toRel));
  return "this pack is not a git repo, so no git history follows it";
}

export function surfaceBlocks(team: string | null, source: string, rows: SurfaceRow[]): Block[] {
  if (rows.length === 0) return [out.line("pending", "No skills are registered in this pack")];
  return [out.section(`Pack ${team ?? ""}`.trim(), source, out.table(rows.map((row) => [out.strong(row.name), row.status, out.dim(kindLabel(row.kind))]), ["Skill", "Surface", "Kind"]))];
}

async function runList(flags: SurfaceFlags): Promise<void> {
  const { packDir, pack } = await resolveSurfacePaths(flags);
  const verbNames = new Set(readVerbRoster(packDir).map((v) => v.name));
  const surface = readSurface(packDir);
  const stageNames = stageNamesFor(flags, packDir);
  const computed = computeRows(packDir, verbNames, surface, stageNames);
  const { source } = computed;
  let rows = computed.rows;
  try {
    rows = withDisableModelInvocation(rows, disableModelInvocationPlugin(packDir, flags, pack)?.key ?? null);
  } catch {
    // the listing is the Console's whole view of the pack: a skill's choice is decoration and never fails it
  }

  if (flags.json) {
    out.json({ pack: flags.team, packDir, rows });
    return;
  }

  out.print(...surfaceBlocks(flags.team, source, rows));
}

type ApplyResult = { moved: string[]; recorded: string[]; compileErrors: string[] };

async function runApply(flags: SurfaceFlags, desiredPublic?: ReadonlySet<string>): Promise<ApplyResult> {
  const { packDir } = await resolveSurfacePaths(flags);
  if (!flags.dryRun) refuseUnlessPackOwned(packDir);
  const verbNames = new Set(readVerbRoster(packDir).map((v) => v.name));
  const surface = readSurface(packDir);
  const stageNames = stageNamesFor(flags, packDir);
  const { skillsNames, attachmentNames, skillEntries, attachmentEntries } = collectRegistry(packDir, verbNames);
  const publicSet = desiredPublic ?? (surface ? new Set(surface.public) : defaultPublicSet(skillsNames, verbNames));

  const candidates = [...new Set<string>([...skillsNames, ...attachmentNames])].sort();
  const moved: string[] = [];
  const blocks: Block[] = [];

  for (const name of candidates) {
    const currentlyUnderSkills = skillsNames.has(name);
    const entry = (currentlyUnderSkills ? skillEntries : attachmentEntries).get(name)!;
    const dir = entry.dir;
    // Stages and compiled entries are regenerated by the compile step, never git-mv'd
    if (stageNames.has(name)) continue;
    if (classify(name, dir, verbNames) === "compiled") continue;
    if (!currentlyUnderSkills && isTemplate(name, dir, verbNames, stageNames)) continue;

    const wantPublic = publicSet.has(name);
    if (currentlyUnderSkills === wantPublic) continue;

    const move = planMove(packDir, entry, currentlyUnderSkills ? "attachments" : "skills");
    const route = `${dirname(move.fromRel)}/ -> ${dirname(move.toRel)}/`;
    moved.push(name);

    if (flags.dryRun) {
      if (!flags.json) blocks.push(out.line("pending", name, `would move ${route}`));
      continue;
    }

    let note: string | null;
    try {
      note = moveHandAuthoredDir(packDir, move);
    } catch (err) {
      if (!flags.json && blocks.length > 0) out.print(...blocks);
      throw err;
    }
    if (!flags.json) blocks.push(out.line("done", name, `moved ${route}${note ? ` (${note})` : ""}`));
  }

  // surface.jsonc only ever names the public side -- internal is the absence
  // of an entry, indistinguishable from never-touched, so there is nothing to
  // reconcile or announce for a stage the surface doesn't list. A listed
  // stage with neither side on disk has nothing to git-mv either; the
  // trailing compile below is what actually places it.
  const recorded: string[] = [];
  for (const name of [...stageNames].sort()) {
    if (!publicSet.has(name)) continue;
    if (existsSync(outDirFor(packDir, name, true)) || existsSync(otherSideDir(packDir, name, true))) continue;
    recorded.push(name);
    if (!flags.json) {
      blocks.push(out.line("pending", name, flags.dryRun ? "would be recorded; written to skills/ on the next compile" : "recorded; written to skills/ on the next compile"));
    }
  }

  if (!flags.json && moved.length === 0 && recorded.length === 0) blocks.push(out.line("skipped", "Nothing needs to move"));

  if (!flags.json && blocks.length > 0) out.print(...blocks);

  if (flags.json) {
    // The recompile runs through compilePackAll, not skillsCompile, so its
    // report folds into the caller's single envelope instead of a second
    // stdout line rt_verb's single JSON.parse would then fail on.
    const compileResult = await compilePackAll({
      pack: flags.team ?? undefined,
      packDir,
      manifest: flags.manifest ?? undefined,
      repo: flags.repo ?? undefined,
      mattstackDir: flags.mattstackDir ?? undefined,
      write: !flags.dryRun,
    });
    if (!compileResult.ok) process.exitCode = 1;
    return { moved, recorded, compileErrors: compileResult.errors };
  }

  await skillsCompile(compileArgs(flags, packDir));
  return { moved, recorded, compileErrors: [] };
}

/**
 * Every name lands in ONE surface.jsonc write and ONE apply. Each apply
 * git-mv's directories and recompiles the whole pack, so calling this per name
 * would leave a partially-moved pack behind any failure after the first --
 * and would pay for the pack's full compile once per name.
 */
async function runSet(names: string[], want: "public" | "internal", flags: SurfaceFlags): Promise<void> {
  const { packDir } = await resolveSurfacePaths(flags);
  if (!flags.dryRun) refuseUnlessPackOwned(packDir);
  const verbNames = new Set(readVerbRoster(packDir).map((v) => v.name));
  const { skillsNames, allNames, attachmentEntries } = collectRegistry(packDir, verbNames);
  const stageNames = stageNamesFor(flags, packDir);
  const surface = readSurface(packDir);

  // Validated before anything is written: an unknown name in a list of ten
  // must not leave the other nine applied. A declared-but-never-compiled
  // stage passes here even with no directory on either side, and a listed
  // name whose files are gone can still come off the list.
  for (const name of names) {
    const delisting = want === "internal" && surface?.public.includes(name) === true;
    if (!allNames.has(name) && !stageNames.has(name) && !delisting) {
      throw new SkillsUsageError(
        `"${name}" is not a known skill or verb in this pack (checked skills/, attachments/, stubs.jsonc)`,
      );
    }
  }

  if (want === "public") {
    for (const name of names) {
      const dir = attachmentEntries.get(name)?.dir;
      const origin = dir ? originOfDir(dir) : {};
      if (dir && "origin" in origin && sourceProvidesContract(join(dir, "SKILL.md"))) {
        const title = `${name} is a fill from ${origin.base}`;
        const why = "Fills are built into other skills, so it stays internal.";
        throw new SkillsRefusal(`${title}. ${why}`, { title, why });
      }
      if (isTemplate(name, dir, verbNames, stageNames)) throw templateRefusal(name);
    }
  }

  const publicSet = surface ? new Set(surface.public) : defaultPublicSet(skillsNames, verbNames);

  for (const name of names) {
    if (want === "public") publicSet.add(name);
    else publicSet.delete(name);
  }

  if (!flags.dryRun) writeSurfaceConfig(packDir, [...publicSet].sort());
  if (!flags.json) out.print(...names.map((name) => out.line("done", name, want)));

  const result = await runApply(flags, flags.dryRun ? publicSet : undefined);
  if (flags.json) {
    out.json({
      ok: result.compileErrors.length === 0,
      dryRun: flags.dryRun,
      set: names.map((name) => ({ name, want })),
      moved: result.moved,
      recorded: result.recorded,
      compileErrors: result.compileErrors,
    });
  }
}

export type SurfaceDelta = { toPublic: string[]; toInternal: string[] };

export type PaletteAction =
  | { kind: "no-changes" }
  | { kind: "write"; delta: SurfaceDelta }
  | { kind: "declined"; delta: SurfaceDelta };

/**
 * Pure decision seam for the palette's accept path. The picker's checked set
 * round-trips honestly, so confirming with nothing marked yields an empty
 * selection -- read as "every currently-public name goes internal", not as a
 * leftover row. Called once (confirmed=false) to compute the delta for the
 * pre-write preview, and again with the real answer once the user has seen it.
 */
export function decidePaletteAction(
  previousPublic: Set<string>,
  resultRows: { name: string; status: "public" | "internal" }[],
  confirmed: boolean,
): PaletteAction {
  const toPublic: string[] = [];
  const toInternal: string[] = [];

  for (const row of resultRows) {
    const was = previousPublic.has(row.name);
    const now = row.status === "public";
    if (was === now) continue;
    if (now) toPublic.push(row.name);
    else toInternal.push(row.name);
  }
  toPublic.sort();
  toInternal.sort();

  if (toPublic.length === 0 && toInternal.length === 0) return { kind: "no-changes" };
  const delta = { toPublic, toInternal };
  return confirmed ? { kind: "write", delta } : { kind: "declined", delta };
}

function deltaBlock(delta: SurfaceDelta): Block {
  return out.changes([
    ...delta.toPublic.map((name) => ({ op: "+" as const, name, hint: "becomes public" })),
    ...delta.toInternal.map((name) => ({ op: "-" as const, name, hint: "becomes internal" })),
  ]);
}

async function runPalette(flags: SurfaceFlags): Promise<void> {
  const { packDir } = await resolveSurfacePaths(flags);
  const verbNames = new Set(readVerbRoster(packDir).map((v) => v.name));
  const surface = readSurface(packDir);
  const stageNames = stageNamesFor(flags, packDir);
  const { skillsNames } = collectRegistry(packDir, verbNames);
  const previousPublic = surface ? new Set(surface.public) : defaultPublicSet(skillsNames, verbNames);
  const { source, rows } = computeRows(packDir, verbNames, surface, stageNames);

  if (rows.length === 0) {
    out.print(...surfaceBlocks(flags.team, source, rows));
    return;
  }

  if (!process.stdin.isTTY) {
    out.print(...surfaceBlocks(flags.team, source, rows), out.callout("next", [out.cmd("rt skills surface set <name> --public"), " (or ", out.cmd("--internal"), ")"]));
    return;
  }

  refuseUnlessPackOwned(packDir);
  const { filterableMultiselect } = await import("../lib/pick-wrappers.ts");
  const editable = rows.filter((row) => row.fill !== true);
  const options = editable.map((row) => ({
    value: row.name,
    label: row.name,
    hint: `${row.status.padEnd(9)}${kindLabel(row.kind)}`,
  }));
  const initialValues = editable.filter((row) => row.status === "public").map((row) => row.name);

  const selected = await filterableMultiselect({
    message: "rt skills surface",
    breadcrumb: ["rt", "skills", "surface"],
    options,
    initialValues,
  });

  if (selected === null) return;

  const selectedSet = new Set(selected);

  const resultRows = rows.map((row) => ({
    name: row.name,
    status: (selectedSet.has(row.name) ? "public" : "internal") as "public" | "internal",
  }));

  const preview = decidePaletteAction(previousPublic, resultRows, false);
  if (preview.kind === "no-changes") {
    out.print(out.line("skipped", "No changes"));
    return;
  }

  out.print(deltaBlock(preview.delta));
  const { confirm } = await import("../lib/ui/prompts.ts");
  const confirmed = await confirm({ message: "Apply these changes?", initialValue: false });
  const decision = decidePaletteAction(previousPublic, resultRows, confirmed);

  if (decision.kind !== "write") {
    out.print(out.line("skipped", "No changes made"));
    return;
  }

  writeSurfaceConfig(packDir, [...selectedSet].sort());
  out.print(out.line("done", "Saved which skills are public", `${selectedSet.size} public`));

  await runApply(flags);
}

export async function skillsSurface(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const mode = args[0];

    if (mode === "list") {
      const { flags, rest } = parseSurfaceFlags(args.slice(1));
      if (rest.length) throw new SkillsUsageError(`unrecognized argument "${rest[0]}"`);
      await runList(flags);
      return;
    }

    if (mode === "apply") {
      const { flags, rest } = parseSurfaceFlags(args.slice(1));
      if (rest.length) throw new SkillsUsageError(`unrecognized argument "${rest[0]}"`);
      let result: ApplyResult;
      try {
        result = await runApply(flags);
      } catch (err) {
        if (!(err instanceof SkillsRefusal) || !flags.json) throw err;
        out.json({ ok: false, dryRun: flags.dryRun, moved: [], recorded: [], compileErrors: [err.message] });
        process.exit(2);
      }
      if (flags.json) {
        out.json({ ok: result.compileErrors.length === 0, dryRun: flags.dryRun, moved: result.moved, recorded: result.recorded, compileErrors: result.compileErrors });
      }
      return;
    }

    if (mode === "set") {
      // Names run up to the first flag, so one invocation carries a whole
      // one-direction change.
      const names: string[] = [];
      for (const a of args.slice(1)) {
        if (a.startsWith("--")) break;
        names.push(a);
      }
      if (names.length === 0) {
        throw new SkillsUsageError("set requires a skill name: rt skills surface set <name...> --public|--internal", usageFailure("Which skill?", "rt skills surface set <name> --public"));
      }
      const duplicate = names.find((n, i) => names.indexOf(n) !== i);
      if (duplicate) throw new SkillsUsageError(`"${duplicate}" named more than once`);
      const { flags, rest } = parseSurfaceFlags(args.slice(1 + names.length));
      let want: "public" | "internal" | null = null;
      for (const a of rest) {
        if (a === "--public") want = "public";
        else if (a === "--internal") want = "internal";
        else throw new SkillsUsageError(`unrecognized argument "${a}"`);
      }
      if (!want) {
        throw new SkillsUsageError(
          "set requires --public or --internal",
          usageFailure("Should it be public or internal?", "rt skills surface set <name> --public", "Say which with --public or --internal."),
        );
      }
      try {
        await runSet(names, want, flags);
      } catch (err) {
        if (!(err instanceof SkillsRefusal) || !flags.json) throw err;
        out.json({ ok: false, dryRun: flags.dryRun, set: names.map(name => ({ name, want })), moved: [], recorded: [], compileErrors: [err.message] });
        process.exit(2);
      }
      return;
    }

    if (mode !== undefined && !mode.startsWith("--")) {
      throw new SkillsUsageError(`unrecognized subcommand "${mode}" (expected list, set, or apply)`);
    }

    const { flags, rest } = parseSurfaceFlags(args);
    if (rest.length) throw new SkillsUsageError(`unrecognized argument "${rest[0]}"`);
    // The palette is an interactive picker with no --json shape of its own;
    // a --json caller gets a clean usage error instead of the picker's
    // no-tty prose or a silent hang.
    if (flags.json) {
      out.json({ ok: false, error: "rt skills surface --json needs a mode: list, set <name...> --public|--internal, or apply" });
      process.exitCode = 1;
      return;
    }
    await runPalette(flags);
  });
}

// ─── rt skills disable-model-invocation -- a member's own choices of skills to disable model invocation on, kept in the user setting and applied to the installed copy ──

/** The `<plugin>@<marketplace>` the pack installs as, or null for a pack Claude Code never installs. */
function disableModelInvocationPlugin(packDir: string, flags: SurfaceFlags, discovered?: PackInfo): { key: string } | null {
  let pack = discovered;
  if (!pack && !flags.mattstackDir) {
    const real = canonicalPath(packDir);
    const packs = discoverPacks();
    pack = packs.find((p) => p.dir === real) ?? packs.find((p) => p.name === flags.team);
  }
  return pack?.marketplace ? { key: `${pack.name}@${pack.marketplace}` } : null;
}

function disableModelInvocationEligible(row: SurfaceRow): boolean {
  return row.status === "public" && row.path !== undefined;
}

const pluginOf = (key: string): string => key.slice(0, key.lastIndexOf("@"));

function withDisableModelInvocation(rows: SurfaceRow[], key: string | null): SurfaceRow[] {
  if (key === null) return rows;
  let chosen: string[] = [];
  try {
    chosen = readDisableModelInvocationChoices()[key] ?? [];
  } catch {
    // an unreadable setting shows every skill as off
  }
  return rows.map((row) => {
    if (!disableModelInvocationEligible(row) || neverDisabled(pluginOf(key), row.name)) return row;
    let locked = false;
    try {
      const source = readFileSync(row.path!, "utf8");
      if (providesContract(source)) return row;
      locked = sourceSetsDisableModelInvocation(source);
    } catch {
      // a source that cannot be read is not locked
    }
    return { ...row, disableModelInvocation: locked ? "locked" : chosen.includes(row.name) ? "on" : "off" };
  });
}

function skillOfWarning(warning: string): string | null {
  return /[\\/]([^\\/]+)[\\/]SKILL\.md: /.exec(warning)?.[1] ?? null;
}

function warningLines(warnings: string[]): Block[] {
  const seen = new Set<string>();
  const lines: Block[] = [];
  for (const w of warnings) {
    const name = skillOfWarning(w);
    const text = name ? `The installed copy of ${name} could not be changed` : w;
    const reason = name ? w.slice(w.indexOf("SKILL.md: ") + "SKILL.md: ".length) : undefined;
    const id = `${text}|${reason ?? ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    lines.push(out.line("warn", text, reason));
  }
  return lines;
}

function disableModelInvocationRefusal(title: string, why?: string): SkillsRefusal {
  return new SkillsRefusal(why ? `${title}. ${why}` : title, { title, ...(why ? { why } : {}) });
}

type DisableModelInvocationTarget = { key: string; rows: SurfaceRow[]; source: string };

async function disableModelInvocationTarget(flags: SurfaceFlags): Promise<DisableModelInvocationTarget> {
  const { packDir, pack } = await resolveSurfacePaths(flags);
  const plugin = disableModelInvocationPlugin(packDir, flags, pack);
  if (plugin === null) {
    throw disableModelInvocationRefusal("This pack is not installed from a marketplace", "Only an installed pack's skills can have model invocation disabled.");
  }
  const verbNames = new Set(readVerbRoster(packDir).map((v) => v.name));
  const { source, rows } = computeRows(packDir, verbNames, readSurface(packDir), stageNamesFor(flags, packDir));
  return { key: plugin.key, rows: withDisableModelInvocation(rows, plugin.key), source };
}

function sourceProvidesContract(path: string): boolean {
  try {
    return providesContract(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
}

function refuseDisableModelInvocationName(name: string, row: SurfaceRow | undefined, key: string): SkillsRefusal | null {
  if (!row) return disableModelInvocationRefusal(`${name} is not a skill in this pack`);
  if (neverDisabled(pluginOf(key), name) || (row.path !== undefined && sourceProvidesContract(row.path))) return disableModelInvocationRefusal(`${name} cannot have model invocation disabled`, "It stays invocable because other skills name it.");
  if (row.status !== "public") return disableModelInvocationRefusal(`${name} is an internal skill`, "Only public skills can have model invocation disabled.");
  if (row.path === undefined) return disableModelInvocationRefusal(`${name} has no files in this pack`);
  if (row.disableModelInvocation === "locked") return disableModelInvocationRefusal(`${name} already has model invocation disabled`, "The pack sets that itself, so you cannot change it here.");
  return null;
}

async function runDisableModelInvocationList(args: string[]): Promise<void> {
  const { flags, rest } = parseSurfaceFlags(args);
  if (rest.length) throw new SkillsUsageError(`unrecognized argument "${rest[0]}"`);
  const { rows, source } = await disableModelInvocationTarget(flags);
  const shown = rows.filter((r) => r.disableModelInvocation !== undefined).map((r) => ({ name: r.name, disableModelInvocation: r.disableModelInvocation! }));
  if (flags.json) {
    out.json({ pack: flags.team, rows: shown });
    return;
  }
  if (shown.length === 0) {
    out.print(out.line("pending", "This pack has no public skills to choose from"));
    return;
  }
  const label = { on: "model invocation disabled", off: "Claude can invoke it", locked: "set by the pack" } as const;
  out.print(out.section(`Pack ${flags.team ?? ""}`.trim(), source, out.table(shown.map((r) => [out.strong(r.name), r.disableModelInvocation === "off" ? label.off : out.dim(label[r.disableModelInvocation])]), ["Skill", "Runs"])));
}

const setNeedsName = () => new SkillsUsageError("set requires a skill name", usageFailure("Which skill?", "rt skills disable-model-invocation set <name> --on --pack <pack>"));

/** The palette over the skills a member may change, with each one's current state; null when they cancel. */
async function pickDisableModelInvocationNames(rows: SurfaceRow[], on: boolean): Promise<string[] | null> {
  const choices = rows.filter((r) => r.disableModelInvocation === "on" || r.disableModelInvocation === "off");
  if (choices.length === 0) throw setNeedsName();
  const { filterableMultiselect } = await import("../lib/pick-wrappers.ts");
  return filterableMultiselect({
    message: on ? "Disable model invocation" : "Let Claude invoke them again",
    breadcrumb: ["rt", "skills", "disable-model-invocation"],
    options: choices.map((r) => ({ value: r.name, label: r.name, hint: r.disableModelInvocation === "on" ? "model invocation disabled" : "Claude can invoke it" })),
  });
}

/** Reapply only helps a file that was read-only; any other reason needs the file itself fixed. */
function unappliedCallouts(warnings: string[], names: string[]): Block[] {
  const blocking = warnings.filter((w) => {
    const skill = skillOfWarning(w);
    return skill !== null && names.includes(skill);
  });
  const readOnly = blocking.some((w) => /SKILL\.md: read-only/.test(w));
  return [
    out.callout("why", "Your choice is saved. Claude still sees the installed copy as it was."),
    ...(readOnly ? [out.callout("next", ["After the file can be written, run ", out.cmd("rt skills disable-model-invocation reapply")])] : []),
  ];
}

async function runDisableModelInvocationSet(args: string[]): Promise<void> {
  const { flags, rest } = parseSurfaceFlags(args);
  let names: string[] = [];
  let on = false;
  let off = false;
  for (const a of rest) {
    if (a === "--on") on = true;
    else if (a === "--off") off = true;
    else if (a.startsWith("--")) throw new SkillsUsageError(`unrecognized argument "${a}"`);
    else names.push(a);
  }
  const canPick = process.stdin.isTTY === true && !flags.json && !process.env.RT_BATCH;
  if (names.length === 0 && !canPick) throw setNeedsName();
  if (on === off) {
    throw new SkillsUsageError(
      "set requires one of --on and --off",
      usageFailure("Should model invocation be disabled?", "rt skills disable-model-invocation set <name> --on --pack <pack>", "Say which with --on or --off."),
    );
  }
  const duplicate = names.find((n, i) => names.indexOf(n) !== i);
  if (duplicate) throw new SkillsUsageError(`"${duplicate}" named more than once`);
  if (flags.dryRun) throw new SkillsUsageError("set does not take --dry-run", usageFailure("This does not have a dry run", "rt skills disable-model-invocation set <name> --on --pack <pack>", "Leave out --dry-run."));

  try {
    const { key, rows } = await disableModelInvocationTarget(flags);
    if (names.length === 0) {
      const picked = await pickDisableModelInvocationNames(rows, on);
      if (picked === null) return;
      if (picked.length === 0) {
        out.print(out.line("skipped", "No changes made"));
        return;
      }
      names = picked;
    }
    for (const name of names) {
      const refusal = refuseDisableModelInvocationName(name, rows.find((r) => r.name === name), key);
      if (refusal) throw refusal;
    }
    if (userStoreUnreadableFor(DISABLE_MODEL_INVOCATION_SETTING)) {
      throw disableModelInvocationRefusal("Your settings file could not be read", "Nothing was changed, so your other choices are safe. Fix the file, then try again.");
    }

    const choices = readDisableModelInvocationChoices();
    const before = choices[key] ?? [];
    const after = on ? [...before, ...names.filter((n) => !before.includes(n))] : before.filter((n) => !names.includes(n));
    const changedSetting = after.length !== before.length || after.some((n, i) => n !== before[i]);
    if (changedSetting) setSetting(DISABLE_MODEL_INVOCATION_SETTING, { ...choices, [key]: after }, "user");

    const result = reconcileDisableModelInvocation({ configDirs: disableModelInvocationConfigDirs(process.env, disableModelInvocationHome()), choices: { [key]: after } });
    const applied = !result.warnings.some((w) => {
      const skill = skillOfWarning(w);
      return skill === null ? w.startsWith(`${key}: `) : names.includes(skill);
    });

    if (flags.json) {
      out.json({ names, on, applied, warnings: result.warnings });
      return;
    }
    const subject = names.join(", ");
    out.print(
      out.line("done", on ? `${subject} has model invocation disabled` : `Claude can invoke ${subject} again`),
      ...warningLines(result.warnings),
      ...(applied ? [] : unappliedCallouts(result.warnings, names)),
      ...(result.changed.length > 0 ? [reloadPluginsCallout()] : []),
    );
  } catch (err) {
    if (!(err instanceof SkillsRefusal) || !flags.json) throw err;
    out.json({ ok: false, error: skillsFailure(err).title });
    process.exit(2);
  }
}

export const reloadPluginsCallout = (): Block => out.callout("next", ["Run ", out.cmd("/reload-plugins"), " in any Claude session that is already running"]);

function runDisableModelInvocationReapply(args: string[]): void {
  let json = false;
  for (const a of args) {
    if (a === "--json") json = true;
    else throw new SkillsUsageError(`unrecognized argument "${a}"`);
  }
  let choices: Record<string, string[]> | null = null;
  try {
    // An unreadable store reads as empty, which must not strip marks a good store still chooses.
    if (!userStoreUnreadableFor(DISABLE_MODEL_INVOCATION_SETTING)) choices = readDisableModelInvocationChoices();
  } catch {
    // a session-start hook runs this: a broken settings store must not fail it
  }
  const configDirs = disableModelInvocationConfigDirs(process.env, disableModelInvocationHome());
  const result = choices === null
    ? { changed: [], warnings: [] }
    : reconcileDisableModelInvocation({ configDirs, choices: withInstalledPlugins(configDirs, choices) });
  if (json) {
    out.json({ changed: result.changed, warnings: result.warnings });
    return;
  }
  if (result.warnings.length > 0) out.note(...warningLines(result.warnings));
}

export const skillsDisableModelInvocationList = (args: string[]): Promise<void> => skillsDisableModelInvocation(["list", ...args]);
export const skillsDisableModelInvocationSet = (args: string[]): Promise<void> => skillsDisableModelInvocation(["set", ...args]);
export const skillsDisableModelInvocationReapply = (args: string[]): Promise<void> => skillsDisableModelInvocation(["reapply", ...args]);

export async function skillsDisableModelInvocation(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    const mode = args[0];
    if (mode === "list") return runDisableModelInvocationList(args.slice(1));
    if (mode === "set") return runDisableModelInvocationSet(args.slice(1));
    if (mode === "reapply") return runDisableModelInvocationReapply(args.slice(1));
    throw new SkillsUsageError(
      mode ? `unrecognized subcommand "${mode}" (expected list, set, or reapply)` : "disable-model-invocation needs a mode: list, set, or reapply",
      usageFailure("What should it do?", "rt skills disable-model-invocation list --pack <pack>", "Use list, set or reapply."),
    );
  });
}

// ─── rt skills bind -- write bindings.<engineRef>[/<block path>].<prop> = <fill>, preserving manifest comments ──

type BindFlags = {
  team: string | null;
  manifest: string | null;
  repo: string | null;
  dryRun: boolean;
  packDir: string | null;
  mattstackDir: string | null;
  json: boolean;
  pipeline: string | null;
  unset: boolean;
};

function parseBindFlags(args: string[]): BindFlags {
  let team: string | null = null;
  let manifest: string | null = null;
  let repo: string | null = null;
  let dryRun = false;
  let packDir: string | null = null;
  let mattstackDir: string | null = null;
  let json = false;
  let pipeline: string | null = null;
  let unset = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--pack":
      case "--team": team = args[++i] ?? team; break;
      case "--manifest": manifest = args[++i] ?? null; break;
      case "--repo": repo = requireFlagValue("--repo", args[++i]); break;
      case "--dry-run": dryRun = true; break;
      case "--pack-dir": packDir = requireFlagValue("--pack-dir", args[++i]); break;
      case "--mattstack-dir": mattstackDir = args[++i] ?? null; break;
      case "--json": json = true; break;
      case "--pipeline": pipeline = requireFlagValue("--pipeline", args[++i]); break;
      case "--unset": unset = true; break;
      default:
        throw new SkillsUsageError(`unrecognized argument "${a}"`);
    }
  }

  return { team, manifest, repo, dryRun, packDir, mattstackDir, json, pipeline, unset };
}

type PickedBind = { verbName: string; blockPath: string; propName: string; fill: string; flagArgs: string[] };

/** Split `skills bind` args into positionals and flag args (bind's flags: --dry-run/--json/--unset boolean, plus the value-taking --pack/--team/--manifest/--repo/--pack-dir/--mattstack-dir/--pipeline). Keeps the &lt;verb&gt; &lt;block&gt; &lt;prop&gt; &lt;fill&gt; count right even when flags are interleaved. */
function separateBindArgs(args: string[]): { positionals: string[]; flagArgs: string[] } {
  const valued = new Set(["--pack", "--team", "--manifest", "--repo", "--pack-dir", "--mattstack-dir", "--pipeline"]);
  const positionals: string[] = [];
  const flagArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--dry-run" || a === "--json" || a === "--unset") {
      flagArgs.push(a);
    } else if (valued.has(a)) {
      flagArgs.push(a);
      if (i + 1 < args.length) flagArgs.push(args[++i]!);
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flagArgs };
}

/** `mattstack:stage-evidence` names the stage `stage-evidence` the way a manifest's binding key does. */
function splitPluginPrefix(name: string): { plugin: string | null; name: string } {
  const colon = name.indexOf(":");
  return colon === -1 ? { plugin: null, name } : { plugin: name.slice(0, colon), name: name.slice(colon + 1) };
}

/** The engine's blocks are found by id (`ship/flow/x`) or by their path under the engine root (`flow/x`). */
function findBindBlock(tree: BlockTree, path: string): BlockNode | null {
  return tree.byId.get(path) ?? tree.byId.get(`${tree.root.id}/${path}`) ?? null;
}

function propList(block: BlockNode): string {
  return block.props.map((p) => p.name).join(", ") || "none";
}

/**
 * TTY-only chained pickers for an omitted <verb>/<block>/<prop>/<fill>, resolved
 * left to right from the pack's roster + manifest. Returns null when nothing needs
 * picking (all four positionals present) or a step's candidate set is empty, so
 * skillsBind falls through to its existing error -- the non-TTY / --json paths
 * never call this and stay byte-for-byte unchanged.
 */
async function pickBindArgs(args: string[]): Promise<PickedBind | null> {
  const { positionals, flagArgs } = separateBindArgs(args);
  if (positionals.length >= 4) return null;

  const bindFlags = parseBindFlags(flagArgs);
  const resolved = await resolve({
    team: bindFlags.team,
    verbs: null,
    manifest: bindFlags.manifest,
    repo: bindFlags.repo,
    dryRun: bindFlags.dryRun,
    preview: false,
    packDir: bindFlags.packDir,
    mattstackDir: bindFlags.mattstackDir,
    json: false,
    strict: false,
  });

  const { filterableSelect } = await import("../lib/pick-wrappers.ts");

  let verbName = positionals[0];
  if (!verbName) {
    const seen = new Set<string>();
    const options = [];
    for (const v of resolved.fullRoster) {
      seen.add(v.name);
      options.push({ value: v.name, label: v.name, hint: `verb  -> ${v.engine}` });
    }
    for (const s of resolved.stages) {
      if (seen.has(s.name) || s.pipeline !== undefined) continue;
      options.push({ value: s.name, label: s.name, hint: `stage  -> ${s.engine}` });
    }
    if (options.length === 0) return null;
    const picked = await filterableSelect({ message: "which verb?", options, stderr: true });
    if (picked === null) process.exit(0);
    verbName = picked;
  }

  const typed = splitPluginPrefix(verbName);
  const verb = typed.plugin === null
    ? resolved.fullRoster.find((v) => v.name === verbName) ?? resolved.stages.find((v) => v.name === verbName)
    : resolved.stages.find((v) => v.name === typed.name);
  if (!verb) return null;

  let step;
  try {
    step = loadStepSource(verb.engine, resolved.pluginRoots);
  } catch {
    return null;
  }
  const tree = step.tree;

  let blockPath = positionals[1];
  if (!blockPath) {
    const options = walk(tree).filter((b) => b.props.length > 0).map((b) => ({ value: b.id, label: b.id, hint: b.props.map((p) => p.name).join(" ") }));
    if (options.length === 0) return null;
    const picked = await filterableSelect({ message: `which block on "${verbName}"?`, options, stderr: true });
    if (picked === null) process.exit(0);
    blockPath = picked;
  }
  const block = findBindBlock(tree, blockPath);
  if (!block) return null;

  let propName = positionals[2];
  if (!propName) {
    const options = block.props.map((p) => ({ value: p.name, label: p.name, hint: `${p.merge}${p.contract ? `  ${p.contract}` : ""}${p.default === null ? "  required" : ""}` }));
    if (options.length === 0) return null;
    const picked = await filterableSelect({ message: `which prop on "${block.id}"?`, options, stderr: true });
    if (picked === null) process.exit(0);
    propName = picked;
  }

  const spec = block.props.find((p) => p.name === propName);
  if (!spec) return null;

  let fill = positionals[3];
  if (!fill) {
    const options = enumerateFills(resolved.pluginRoots)
      .filter((f) => spec.contract === null || f.provides === spec.contract)
      .map((f) => ({ value: f.binding, label: f.binding, hint: `${f.provides}  ${f.registered ? "registered" : "attachment"}` }));
    if (options.length === 0) return null;
    const picked = await filterableSelect({ message: `which fill for "${block.id}.${propName}"${spec.contract ? ` (${spec.contract})` : ""}?`, options, stderr: true });
    if (picked === null) process.exit(0);
    fill = picked;
  }

  return { verbName, blockPath, propName, fill, flagArgs };
}

export type RegenerateOutcome = { ok: true } | { ok: false; detail: string };

/** `regenerated` is absent when no regenerate was attempted (fixture mode, or a single manifest write). */
export type BindOutcome = {
  fragmentUpdated: string | null;
  shadowedBy: string | null;
  regenerated?: boolean;
  regenerateDetail?: string;
  /** An unset's fill the prop reads in the written manifest; absent when that manifest was not rebuilt. */
  to?: string;
};

/**
 * A team pack's pack/skills.jsonc is the fragment materialize layers into the
 * per-pack manifest, so a manifest-only write is undone by the next materialize
 * and never reaches a teammate. A standalone pack's fragment IS its manifest.
 * Every edit is computed before any write lands, so a fragment read or edit
 * failure leaves the manifest untouched.
 */
export async function applyBind(opts: {
  manifestPath: string;
  packDir: string;
  /** The binding key: `<engineRef>` for the engine's root block, `<engineRef>/<block path>` for any other. */
  key: string;
  prop: string;
  fill: string;
  pipeline: string | null;
  /** Removes this pack's override at the prop instead of writing `fill`; needs `pipeline`. */
  unset?: boolean;
  fixtureMode: boolean;
  materialize: () => Promise<RegenerateOutcome>;
}): Promise<BindOutcome> {
  const formattingOptions = { insertSpaces: true, tabSize: 2 };
  const unsetPipeline = opts.unset ? opts.pipeline : null;
  if (opts.unset && unsetPipeline === null) throw new SkillsUsageError("--unset removes a pipeline override; name the pipeline with --pipeline");
  const overrideKey = opts.pipeline === null ? `${opts.key} ${opts.prop}` : pipelineBindingKey(opts.pipeline, opts.key, opts.prop);
  const edit = (text: string) => {
    if (unsetPipeline !== null) return removePipelineOverride(text, unsetPipeline, opts.key, opts.prop);
    if (opts.pipeline === null) {
      return applyEdits(text, modify(text, ["bindings", opts.key, opts.prop], opts.fill, { formattingOptions }));
    }
    const pipelinePath = ["pipelines", opts.pipeline];
    const root = parseTree(text);
    const current = root ? findNodeAtLocation(root, pipelinePath) : undefined;
    // A plain-list pipeline has no key for bindings; it becomes the object form first.
    const objectForm = current?.type === "array"
      ? applyEdits(text, modify(text, pipelinePath, { stages: getNodeValue(current) }, { formattingOptions }))
      : text;
    return applyEdits(objectForm, modify(objectForm, [...pipelinePath, "bindings", opts.key, opts.prop], opts.fill, { formattingOptions }));
  };
  // A manifest edited in place gets no materialize to rewrite its header, so an unset drops the override's provenance line itself.
  const editManifest = (text: string) => (unsetPipeline === null ? edit(text) : dropProvenanceLine(edit(text), overrideKey));
  const afterUnset = (outcome: BindOutcome): BindOutcome => {
    if (unsetPipeline === null) return outcome;
    const overrides = readManifestPipelineBindings(opts.manifestPath)[unsetPipeline];
    const stillOverridden = overrides?.[opts.key]?.[opts.prop] !== undefined;
    const shadowedBy = stillOverridden ? readManifestProvenance(readFileSync(opts.manifestPath, "utf8"))[overrideKey] ?? "another layer" : null;
    const to = lastWinsBindings(readManifestBindings(opts.manifestPath), overrides, opts.key)[opts.prop] || "(unbound)";
    return { ...outcome, shadowedBy, to };
  };
  const writeManifestOnly = (): BindOutcome => {
    writeFileSync(opts.manifestPath, editManifest(readFileSync(opts.manifestPath, "utf8")));
    return afterUnset({ fragmentUpdated: null, shadowedBy: null });
  };

  const fragmentPath = join(opts.packDir, "pack", "skills.jsonc");
  if (!existsSync(fragmentPath)) return writeManifestOnly();
  const fragmentReal = realpathSync(fragmentPath);
  const packDirReal = realpathSync(opts.packDir);
  const fragmentIsManifest = fragmentReal === realpathSync(opts.manifestPath);
  if (fragmentReal !== packDirReal && !fragmentReal.startsWith(packDirReal + sep)) {
    if (fragmentIsManifest) {
      throw new SkillsUsageError(`the bindings file ${fragmentPath} resolves outside the pack (${fragmentReal}); nothing written`);
    }
    out.note(out.line("warn", "The pack's bindings file points outside the pack, so it was left alone", fragmentPath));
    return writeManifestOnly();
  }
  if (fragmentIsManifest) return writeManifestOnly();

  const fragmentAfter = edit(readFileSync(fragmentPath, "utf8"));
  if (opts.fixtureMode) {
    const manifestAfter = editManifest(readFileSync(opts.manifestPath, "utf8"));
    writeFileSync(fragmentPath, fragmentAfter);
    writeFileSync(opts.manifestPath, manifestAfter);
    return afterUnset({ fragmentUpdated: fragmentPath, shadowedBy: null });
  }
  writeFileSync(fragmentPath, fragmentAfter);
  const regen = await opts.materialize();
  if (!regen.ok) {
    return { fragmentUpdated: fragmentPath, shadowedBy: null, regenerated: false, regenerateDetail: regen.detail };
  }
  if (unsetPipeline !== null) return afterUnset({ fragmentUpdated: fragmentPath, shadowedBy: null, regenerated: true });

  const landed = opts.pipeline === null
    ? readManifestBindings(opts.manifestPath)[opts.key]?.[opts.prop]
    : readManifestPipelineBindings(opts.manifestPath)[opts.pipeline]?.[opts.key]?.[opts.prop];
  if (landed === opts.fill) {
    return { fragmentUpdated: fragmentPath, shadowedBy: null, regenerated: true };
  }
  const provenance = readManifestProvenance(readFileSync(opts.manifestPath, "utf8"));
  return { fragmentUpdated: fragmentPath, shadowedBy: provenance[overrideKey] ?? "another layer", regenerated: true };
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : resolvePath(p));
  return real(a) === real(b);
}

/** Judged by this pack file's own PackOutcome: a sibling pack failing in the same repo leaves this file regenerated. */
export function regenerateOutcomeFor(result: MaterializeSkillsResult, manifestPath: string): RegenerateOutcome {
  if (result.skipped) return { ok: false, detail: result.reason };
  const outcomes = result.repos.flatMap((row) => row.packs ?? []);
  if (outcomes.some((o) => o.ok && samePath(o.path, manifestPath))) return { ok: true };
  const pack = manifestPack(manifestPath);
  const failed = outcomes.find((o) => !o.ok && o.pack === pack);
  if (failed && !failed.ok) return { ok: false, detail: `${failed.pack}: ${failed.detail}` };
  const rowErrors = result.repos.filter((row) => !row.ok && !row.noManifest && !row.packs);
  if (rowErrors.length > 0) return { ok: false, detail: rowErrors.map((row) => `${row.name}: ${row.detail}`).join("; ") };
  return { ok: false, detail: `no registered repo wrote ${manifestPath}` };
}

export async function regeneratePackFile(manifestPath: string): Promise<RegenerateOutcome> {
  const p = createRealProbes();
  // The missing-engine skip is the actionable reason, so it outranks an unmatched checkout.
  if (!findEnginePackDir(p)) return regenerateOutcomeFor(await materializeSkills(p, {}), manifestPath);
  const dir = await registeredCheckoutForSlug(p, manifestRepoKey(manifestPath));
  if (!dir) return { ok: false, detail: `no registered repo wrote ${manifestPath}` };
  return regenerateOutcomeFor(await materializeSkills(p, { dir }), manifestPath);
}

/** `target` is `<block id>.<prop>`, the name compile's diagnostics and composition use. */
export function bindBlocks(b: {
  verb: string;
  target: string;
  from: string;
  to: string;
  dryRun: boolean;
  fragmentUpdated: string | null;
  basePack: string | null;
  unset?: { pipeline: string; stillOverriddenBy: string | null; rebuilt?: boolean };
}): Block[] {
  const unsetText = (u: NonNullable<typeof b.unset>): string => {
    if (u.rebuilt === false) return `Removed this pack's ${u.pipeline} override.`;
    return u.stillOverriddenBy
      ? `Removed this pack's ${u.pipeline} override, but ${u.stillOverriddenBy}'s override still applies.`
      : `Removed the ${u.pipeline} override, so this prop falls back to the default.`;
  };
  const unsetNote = !b.unset || b.dryRun ? [] : [out.callout("note", unsetText(b.unset))];
  return [
    out.line(b.dryRun ? "pending" : "done", `${b.verb} ${b.target}`, `${b.from} -> ${b.to}`),
    ...unsetNote,
    ...(b.fragmentUpdated ? [out.callout("note", ["Also saved in the pack's own bindings file: ", out.dim(b.fragmentUpdated)])] : []),
    ...(b.basePack ? [out.callout("note", `${b.basePack} is a base pack. Packs that extend it pick this up once it is published and their bindings are rebuilt.`)] : []),
  ];
}

export function shadowWarning(verb: string, target: string, layer: string, manifestPath: string): Block[] {
  return [
    out.line("warn", `${verb} ${target} is still decided by the ${layer} layer`, "your change is saved, but that layer wins"),
    out.callout("note", ["The winning value is in ", out.dim(manifestPath)]),
  ];
}

function bindUsageError(): SkillsUsageError {
  return new SkillsUsageError("bind requires: rt skills bind <verb> <block> <prop> <fill>", usageFailure("Bind which verb, block, prop and fill?", "rt skills bind <verb> <block> <prop> <fill> [--pipeline <name>]"));
}

export async function skillsBind(args: string[]): Promise<void> {
  await withCleanErrors(args, async () => {
    // Positionals, not raw args, so an interleaved flag (bind verb --pack x block
    // prop fill) doesn't read as a filled <block>/<prop>/<fill> and skip the picker.
    const { positionals, flagArgs } = separateBindArgs(args);
    let [verbName, blockPath, propName, fill] = positionals;
    // Three positionals may be the old <verb> <slot> <fill>; whether the middle one names a replaced slot is known once the engine loads.
    let slotForm: string | null = null;
    let rest = flagArgs;
    const unset = flagArgs.includes("--unset");
    if (unset) {
      if (parseBindFlags(flagArgs).pipeline === null) throw new SkillsUsageError("--unset removes a pipeline override; name the pipeline with --pipeline");
      if (fill !== undefined) throw new SkillsUsageError("--unset takes no fill");
      if (!verbName || !blockPath || !propName) {
        throw new SkillsUsageError("bind --unset requires: rt skills bind <verb> <block> <prop> --pipeline <name> --unset", usageFailure("Remove the override on which verb, block and prop?", "rt skills bind <verb> <block> <prop> --pipeline <name> --unset"));
      }
    } else {
      if ((!verbName || !blockPath || !propName || !fill) && process.stdin.isTTY && !args.includes("--json") && !process.env.RT_BATCH) {
        const picked = await pickBindArgs(args);
        if (picked) {
          verbName = picked.verbName;
          blockPath = picked.blockPath;
          propName = picked.propName;
          fill = picked.fill;
          rest = picked.flagArgs;
        }
      }
      if (!verbName || !blockPath || !propName || !fill) {
        if (positionals.length !== 3) throw bindUsageError();
        slotForm = positionals[1]!;
      }
    }

    const bindFlags = parseBindFlags(rest);
    const resolved = await resolve({
      team: bindFlags.team,
      verbs: null,
      manifest: bindFlags.manifest,
      repo: bindFlags.repo,
      dryRun: bindFlags.dryRun,
      preview: false,
      packDir: bindFlags.packDir,
      mattstackDir: bindFlags.mattstackDir,
      json: false,
      strict: false,
      bind: true,
    });
    const pipeline = bindFlags.pipeline;
    if (pipeline !== null && !Object.hasOwn(resolved.pipelines, pipeline)) {
      throw new SkillsUsageError(`pipeline "${pipeline}" is not declared in this pack's manifest`);
    }
    const pipelineProblem = pipeline === null ? null : pipelineNameError(pipeline);
    if (pipelineProblem) throw new SkillsUsageError(pipelineProblem);

    const typedName = verbName!;
    const { plugin: typedPlugin, name: bareName } = splitPluginPrefix(typedName);
    verbName = bareName;
    // Roster verb wins on a name collision -- resolve() lets compileTargets reject
    // that collision pack-wide, so bind's own tie-break only ever matters for --dry-run.
    const rosterVerb = typedPlugin === null ? resolved.fullRoster.find((v) => v.name === verbName) : undefined;
    const verb = rosterVerb ?? resolved.stages.find((v) => v.name === verbName);
    if (!verb && typedPlugin !== null && resolved.fullRoster.some((v) => v.name === verbName)) {
      throw new SkillsUsageError(`"${typedName}": a roster verb takes no plugin prefix; bind ${verbName}`);
    }
    if (!rosterVerb && verb?.pipeline !== undefined) {
      throw new SkillsUsageError(`${verbName} is a compiled copy; bind ${verb.engine} --pipeline ${verb.pipeline} instead`);
    }
    if (!verb && resolved.base && resolved.fullRoster.length === 0) {
      const fragment = join(resolved.packDir, "pack", "skills.jsonc");
      throw new SkillsUsageError(
        `pack "${resolved.team}" is a base pack with no verbs of its own, so bind cannot check the prop; edit ${fragment} directly`,
        {
          title: `${resolved.team} is a base pack with no verbs of its own, so rt cannot check the prop`,
          why: "Edit its bindings file by hand.",
          details: fragment,
        },
      );
    }
    if (!verb) {
      const knownVerbs = resolved.fullRoster.map((v) => v.name).sort();
      const knownStages = resolved.stages.map((v) => v.name).sort();
      throw new SkillsUsageError(
        `"${typedName}" is neither a roster verb nor a pipeline stage (verbs: ${knownVerbs.join(", ") || "none"}; stages: ${knownStages.join(", ") || "none"})`,
      );
    }

    let step;
    try {
      step = loadStepSource(verb.engine, resolved.pluginRoots);
    } catch (err) {
      if (err instanceof BlockError) throw new SkillsUsageError(err.message);
      if (err instanceof NotABlockTreeError) throw new StaleEngineError(`verb "${verbName}": ${err.message}`);
      throw new SkillsUsageError(`verb "${verbName}": ${(err as Error).message}`);
    }
    const tree = step.tree;

    if (typedPlugin !== null && typedPlugin !== step.plugin) {
      throw new SkillsUsageError(`"${typedName}" names plugin ${typedPlugin}, but ${verbName} comes from ${step.plugin}; bind ${verbName} or ${step.plugin}:${verbName}`);
    }
    const engineRef = `${step.plugin}:${verb.engine}`;
    if (pipeline !== null && !resolved.pipelines[pipeline]!.includes(engineRef)) {
      throw new SkillsUsageError(`${verbName} is not a stage of pipeline "${pipeline}"`);
    }

    if (slotForm !== null) {
      if (tree.root.props.some((p) => p.name === slotForm)) {
        const words = [verbName, tree.root.id, slotForm, positionals[2]!, ...rest.filter((a) => a !== "--json")];
        const rootForm = ["rt skills bind", ...words.map(shellQuote)].join(" ");
        throw new SkillsUsageError(`"${slotForm}" is a prop of ${verbName}'s root block "${tree.root.id}"; name the block too: ${rootForm}`, {
          title: `Name the block before the prop: ${slotForm} is a prop of ${verbName}'s root block`,
          next: out.cmd(rootForm),
        });
      }
      if (replacedSlots(tree).includes(slotForm) && !findBindBlock(tree, slotForm)) throw new SkillsUsageError(oldSlotBindingMessage(engineRef, slotForm, tree));
      throw bindUsageError();
    }
    const block = findBindBlock(tree, blockPath!);
    if (!block) {
      const withProps = walk(tree).filter((b) => b.props.length > 0).map((b) => b.id);
      throw new SkillsUsageError(`block "${blockPath}" is not in verb "${verbName}"'s engine (blocks with props: ${withProps.join(", ") || "none"})`);
    }
    const spec = block.props.find((p) => p.name === propName);
    if (!spec) {
      throw new SkillsUsageError(`block "${block.id}" declares no prop "${propName}" (its props: ${propList(block)})`);
    }
    const key = `${step.plugin}:${block.id}`;
    const target = `${block.id}.${spec.name}`;

    const unsetPipeline = unset ? pipeline : null;
    if (unsetPipeline !== null) {
      if (resolved.pipelineBindings[unsetPipeline]?.[key]?.[spec.name] === undefined) {
        throw new SkillsUsageError(`${unsetPipeline} has no override for ${verbName} ${target}`);
      }
      const layer = resolved.provenance[pipelineBindingKey(unsetPipeline, key, spec.name)];
      if (layer !== undefined && layer !== "pack") {
        throw new SkillsUsageError(`${unsetPipeline}'s override for ${verbName} ${target} comes from ${layer}; remove it there`);
      }
    } else {
      // loadAttachment throws a plain Error on an unresolvable binding or a fill
      // missing metadata.provides -- wrap it so it exits clean like every other
      // validation failure here, instead of surfacing as an uncaught crash.
      let attachment;
      try {
        attachment = loadAttachment(fill ?? "", spec.name, resolved.pluginRoots);
      } catch (err) {
        throw new SkillsUsageError((err as Error).message);
      }

      if (spec.contract !== null && attachment.provides !== spec.contract) {
        throw new SkillsUsageError(
          `fill "${fill}" provides "${attachment.provides}", but prop "${target}" demands "${spec.contract}"`,
        );
      }
    }

    if (!resolved.manifestPath) {
      throw new SkillsUsageError(`pack "${resolved.team}" has no manifest to bind into`);
    }

    const oldValue = pipeline === null
      ? resolved.bindings[key]?.[spec.name] ?? "(unbound)"
      : lastWinsBindings(resolved.bindings, resolved.pipelineBindings[pipeline], key)[spec.name] || "(unbound)";
    // Before the write, an unset can only predict the default fill: provenance names the winning layer, not a lower one under it.
    const predictedTo = unset ? resolved.bindings[key]?.[spec.name] || "(unbound)" : fill ?? "";
    const pipelineField = pipeline === null ? {} : { pipeline };
    const unsetField = unset ? { unset: true } : {};
    const label = pipeline === null ? verbName : `${pipeline}: ${verbName}`;
    if (!bindFlags.dryRun) {
      try {
        refuseUnlessPackOwned(resolved.packDir);
      } catch (err) {
        if (!(err instanceof SkillsRefusal) || !bindFlags.json) throw err;
        out.json({ ok: false, verb: verbName, block: block.id, prop: spec.name, ...pipelineField, from: oldValue, to: predictedTo, ...unsetField, fragmentUpdated: null, shadowedBy: null, compileErrors: [err.message] });
        process.exit(2);
      }
    }
    const unsetNote = (stillOverriddenBy: string | null) => (unsetPipeline === null ? {} : { unset: { pipeline: unsetPipeline, stillOverriddenBy } });
    const bound = { verb: label, target, from: oldValue, to: predictedTo, dryRun: bindFlags.dryRun, fragmentUpdated: null as string | null, basePack: null as string | null, ...unsetNote(null) };

    if (bindFlags.dryRun) {
      if (bindFlags.json) out.json({ ok: true, dryRun: true, verb: verbName, block: block.id, prop: spec.name, ...pipelineField, from: oldValue, to: predictedTo, ...unsetField });
      else out.print(...bindBlocks(bound));
      return;
    }

    const manifestPath = resolved.manifestPath;
    const { fragmentUpdated, shadowedBy, regenerated, regenerateDetail, to: landedTo } = await applyBind({
      manifestPath,
      packDir: resolved.packDir,
      key,
      prop: spec.name,
      fill: fill ?? "",
      pipeline,
      unset,
      fixtureMode: bindFlags.mattstackDir !== null,
      materialize: () => regeneratePackFile(manifestPath),
    });
    const to = landedTo ?? predictedTo;
    const written = { ...bound, to, ...unsetNote(shadowedBy) };
    if (resolved.base) {
      if (bindFlags.json) {
        out.json({ ok: true, verb: verbName, block: block.id, prop: spec.name, ...pipelineField, from: oldValue, to, ...unsetField, fragmentUpdated, shadowedBy, base: true });
        return;
      }
      out.print(...bindBlocks({ ...written, basePack: resolved.team }));
      return;
    }
    // A recompile here would read the stale bindings file and bake the old fill in.
    if (regenerated === false) {
      process.exitCode = 1;
      if (bindFlags.json) {
        out.json({ ok: false, verb: verbName, block: block.id, prop: spec.name, ...pipelineField, from: oldValue, to, ...unsetField, fragmentUpdated, shadowedBy, regenerated, regenerateDetail });
        return;
      }
      out.print(...bindBlocks({ ...written, fragmentUpdated, ...(written.unset ? { unset: { ...written.unset, rebuilt: false } } : {}) }));
      out.fail({ title: "The bindings file was not rebuilt, so nothing was recompiled", ...(regenerateDetail ? { why: regenerateDetail } : {}), next: out.cmd("rt skills materialize") });
      return;
    }
    if (shadowedBy && !unset) out.note(...shadowWarning(label, target, shadowedBy, manifestPath));

    // A stage's bound fills feed every orchestrator's compiled allowed-tools union
    // (stageAllowedToolsFor) -- scoping to `--verb <stage>` would leave every
    // orchestrator's SKILL.md stale, so a stage bind recompiles the whole pack.
    // Verbs on one engine share its binding key, so they all read the new fill.
    const verbFilter = rosterVerb ? resolved.fullRoster.filter((v) => v.engine === rosterVerb.engine).map((v) => v.name) : null;

    if (bindFlags.json) {
      // The recompile runs through compilePackAll, not skillsCompile, so its
      // report folds into this one envelope instead of a second stdout line
      // rt_verb's single JSON.parse would then fail on.
      const compileResult = await compilePackAll({
        pack: resolved.team,
        packDir: resolved.packDir,
        manifest: resolved.manifestPath,
        mattstackDir: bindFlags.mattstackDir ?? undefined,
        verbs: verbFilter,
      });
      if (!compileResult.ok) process.exitCode = 1;
      out.json({
        ok: compileResult.ok,
        verb: verbName,
        block: block.id,
        prop: spec.name,
        ...pipelineField,
        from: oldValue,
        to,
        ...unsetField,
        fragmentUpdated,
        shadowedBy,
        ...(regenerated === undefined ? {} : { regenerated }),
        ...(regenerateDetail === undefined ? {} : { regenerateDetail }),
        compileErrors: compileResult.errors,
      });
      return;
    }

    out.print(...bindBlocks({ ...written, fragmentUpdated }));
    const surfaceFlags: SurfaceFlags = {
      team: resolved.team,
      dryRun: false,
      packDir: resolved.packDir,
      mattstackDir: bindFlags.mattstackDir,
      manifest: resolved.manifestPath,
      repo: null,
      json: false,
    };
    const recompileArgs = [...compileArgs(surfaceFlags, resolved.packDir), ...(verbFilter ?? []).flatMap((name) => ["--verb", name])];
    await skillsCompile(recompileArgs);
  });
}
