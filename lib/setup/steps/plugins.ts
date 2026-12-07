/**
 * `plugins.install` — adds the mattstack marketplace (plus whatever the user
 * or team already configured) and installs the baseline plugin set through
 * the `claude` CLI itself, once per Claude config dir. This is also the ONE
 * place a fresh machine's skills end up materialized: skills.materialize
 * runs earlier in the contract order and skips honestly when the mattstack
 * plugin isn't on disk yet, so this step re-runs the same materialize
 * function after installing that plugin — never a second implementation
 * of it.
 *
 * The installer only ever adds marketplaces/plugins here — it never touches
 * ~/.claude/settings.json, hooks, or ~/.claude.json. `claude.permissions`
 * (`steps/claude-permissions.ts`) is the deliberate, scoped exception to the
 * settings.json half of that rule, the same way `linear.mcp` is the scoped
 * exception for ~/.claude.json: it touches only `permissions.allow`, and
 * this step's own rule still holds for plugins.install itself.
 */

import { join, resolve } from "path";
import { canon } from "../../fs-canon.ts";
import { parseMarketplaceList, type RegisteredMarketplace } from "../marketplace-list.ts";
import { resolveTool } from "../../deps/resolve.ts";
import { stripJsonc } from "../../jsonc.ts";
import { getSetting, isSharedScope, type Provenance } from "../../settings/resolve.ts";
import type { ApplyContext } from "../apply.ts";
import type { StepDef, StepOutcome } from "../apply.ts";
import { BASE_PLUGINS, SUPERSEDED_PLUGINS, isSuperseded, resolveBasePlugin } from "../base-plugins.ts";
import { materializeSkills, materializeTally } from "../skills-materialize.ts";
import type { ExecResult, Probes } from "../probes.ts";
import {
  childOutput,
  claudeMessage,
  enablePack,
  isAlready,
  isNotFound,
  isUnknownSubcommand,
  parsePluginList,
  readServedPacks,
  settlePack,
  PACK_EXEC_TIMEOUT_MS,
  type ClaudeRunner,
} from "../pack-cache.ts";
import { admit, updateArgs, type Admitted } from "../plugin-calls.ts";
import { heldCopy, runnableEngine, type Floor } from "../../engine-floor.ts";
import { mattstackFloor } from "../mattstack-floor.ts";
import { waitWhilePreparing } from "../prepare-record.ts";
import { readSetupState, updateSetupState } from "../state.ts";
import { activeTeamFor } from "../../team/active-team.ts";
import { claudeConfigDirs } from "../tools-install.ts";
import { disableModelInvocationConfigDirs, readDisableModelInvocationChoices, reconcileDisableModelInvocation } from "../../skills/disable-model-invocation.ts";
import { toFailedOutcome } from "./step-utils.ts";
import { orgDirUnder } from "../../rt-paths.ts";
import { writeGeneratedMarketplace } from "../generated-marketplace.ts";
import { brand } from "../../../packages/brand/src/index.ts";

export const MATTSTACK_MARKETPLACE_SOURCE = "https://github.com/m4ttstack/mattstack-marketplace.git";
/** The source plugins.install adds the mattstack marketplace from on this machine. */
export function mattstackMarketplaceSource(env: Record<string, string | undefined>): string {
  return env.RT_MATTSTACK_MARKETPLACE || MATTSTACK_MARKETPLACE_SOURCE;
}

/**
 * The same source as fast-browser's `--source` wants it: Claude Code records a
 * git marketplace with its .git suffix, and fast-browser compares that string
 * exactly, refusing a mattstack marketplace registered from any other source.
 * A Mac whose mattstack marketplace is a local folder (the dev marketplace)
 * hands over that folder, which fast-browser compares by its real path.
 */
export function fastBrowserMarketplaceSource(env: Record<string, string | undefined>, registered: RegisteredMarketplace | null = null): string {
  if (registered?.kind === "directory" && registered.source) return registered.source;
  const source = mattstackMarketplaceSource(env);
  return source.endsWith(".git") ? source : `${source}.git`;
}

/** Claude Code's registered marketplaces; null when there is no claude or no listing to read, which is never the same as an empty list. */
export async function claudeMarketplaces(p: Probes): Promise<RegisteredMarketplace[] | null> {
  const claude = resolveTool(p, "claude");
  if (!claude.exec) return null;
  return listMarketplaces((args) => p.exec([...claude.exec!, ...args], { timeoutMs: PACK_EXEC_TIMEOUT_MS }));
}

/** The mattstack marketplace as Claude Code has it registered; null when there is no claude, no such marketplace, or no listing to read. */
export async function registeredMattstackMarketplace(p: Probes): Promise<RegisteredMarketplace | null> {
  return (await claudeMarketplaces(p))?.find((m) => m.name === "mattstack") ?? null;
}
export const OFFICIAL_MARKETPLACE_SOURCE = "anthropics/claude-plugins-official";
const RETRY_REMEDY = "Open Claude Code once so it finishes first-run, then Retry.";

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

/** Registered marketplaces, or null when this claude cannot list them as JSON (the caller then falls back to the add's own reply). */
async function listMarketplaces(run: (args: string[]) => Promise<ExecResult>): Promise<RegisteredMarketplace[] | null> {
  const res = await run(["plugin", "marketplace", "list", "--json"]);
  return res.code === 0 ? parseMarketplaceList(res.stdout) : null;
}

const GITHUB_SHORTHAND = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * One key for every spelling of the same repo: `owner/repo`, https with or
 * without `.git` or a trailing slash, `git@host:` and `ssh://`. Claude Code
 * records either https spelling as the `.git` url and the shorthand as a
 * github `repo`, and a re-add under a different kind fails rather than
 * reporting the marketplace already on disk.
 */
export function marketplaceSourceKey(source: string): string {
  const s = source.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (GITHUB_SHORTHAND.test(s)) return `github.com/${s}`.toLowerCase();
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(s);
  if (scp) return `${scp[1]}/${scp[2]}`.toLowerCase();
  const url = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(s);
  if (url) return `${url[1]}/${url[2]}`.toLowerCase();
  return s;
}

export { claudeMessage };

/** A repeat add exits 0 and says so on stdout; a same-name clash from a different source fails with "already added" on stderr. */
function addFoundExisting(res: ExecResult): boolean {
  return isAlready(res) || /already on disk/i.test(res.stdout);
}

/** `claude.marketplaces`/`claude.plugins` are `user`+`team` scope, so a team's hand-written settings.team.jsonc can carry anything the registry's `type: "array"` doesn't constrain — the same guard `team-settings.ts` already applies to these two keys. A non-string element is dropped (and logged) rather than spliced into argv, where it would stringify to `[object Object]` and fail with a misleading remedy. */
function stringSettingArray(ctx: ApplyContext, key: string, value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((v): v is string => typeof v === "string");
  if (strings.length !== value.length) {
    ctx.log("plugins.install", `${key}: dropped ${value.length - strings.length} non-string entr${value.length - strings.length === 1 ? "y" : "ies"}`);
  }
  return strings;
}

interface TeamMarketplaceFile {
  name?: string;
  plugins?: { name?: string }[];
}

function teamMarketplacePath(home: string, slug: string): string {
  return join(orgDirUnder(home, slug), ".claude-plugin", "marketplace.json");
}

/**
 * Absent read as "no team marketplace" — a fresh clone this repo doesn't own
 * yet is never a step failure. An unparsable file is DIFFERENT: the team
 * authored it and its plugins would otherwise vanish from a `done` step with
 * no trace, so the caller logs the parse failure by name rather than
 * treating it the same as "nothing here yet".
 */
function readMarketplaceFile(ctx: ApplyContext, path: string): TeamMarketplaceFile | null {
  const raw = ctx.p.readFile(path);
  if (raw === null) return null;
  try {
    return JSON.parse(stripJsonc(raw)) as TeamMarketplaceFile;
  } catch (err) {
    ctx.log("plugins.install", `${path} did not parse as JSONC, so its plugins are left out of this run (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
}

function readTeamMarketplace(ctx: ApplyContext, slug: string): TeamMarketplaceFile | null {
  return readMarketplaceFile(ctx, teamMarketplacePath(ctx.p.home, slug));
}

interface TeamSource {
  /** The folder rt generated for this Mac, the one `claude plugin marketplace add` takes. */
  path: string;
  /** The org clone, which an older rt registered and recorded instead. */
  orgDir: string;
  name: string;
  /** Read back from the generated folder: the clone's working tree can list a pack the data branch does not serve. */
  catalog: TeamMarketplaceFile | null;
}

interface SkippedTeamSource {
  skipped: string;
  /** The working tree's catalog, used only to name the packs that did not install. */
  catalog: TeamMarketplaceFile | null;
}

/**
 * Team packs install from the marketplace rt generates for this Mac, never the org clone itself: a directory source
 * loads from the clone and ignores the cache. Rewritten here as well as in org.folder because `rt setup pack` runs
 * this step alone. Null when the folder could not be written and the working tree has no team marketplace either, so
 * there is nothing to name; `skipped` when it could not be written and the working tree lists packs.
 */
async function teamSource(ctx: ApplyContext): Promise<TeamSource | SkippedTeamSource | null> {
  if (!ctx.team.slug) return null;
  const generated = await writeGeneratedMarketplace(ctx.p, ctx.team.slug);
  if (generated.skipped !== undefined) {
    const workingTree = readTeamMarketplace(ctx, ctx.team.slug);
    if (workingTree === null) return null;
    ctx.log("plugins.install", `the team marketplace was not added: ${generated.skipped}`);
    return { skipped: generated.skipped, catalog: workingTree };
  }
  for (const dropped of generated.dropped) ctx.log("plugins.install", `generated marketplace left out ${dropped}`);
  const catalog = readMarketplaceFile(ctx, join(generated.path, ".claude-plugin", "marketplace.json"));
  return { path: generated.path, orgDir: orgDirUnder(ctx.p.home, ctx.team.slug), name: catalog?.name ?? ctx.team.slug, catalog };
}

/** Claude may record the path it was given or its realpath. */
function samePath(a: string, b: string): boolean {
  return canon(resolve(a)) === canon(resolve(b));
}

/** An item is the org's or a team's only when no layer of your own lists it too; one with no layer at all fails closed. */
function sharedOnly(sources: Provenance[]): boolean {
  return sources.length === 0 || sources.every((s) => isSharedScope(s.scope));
}

export const __test__ = {
  sharedOnly,
  setRenderHusks(fn: ((p: Probes) => Promise<HuskRender[]>) | null): void {
    renderHusksOverride = fn;
  },
};

/**
 * The marketplaces BASE_PLUGINS install from are added FIRST, ahead of
 * anything team- or user-declared: a hostile marketplace claiming the name
 * "mattstack" or "claude-plugins-official" would otherwise make rt's own
 * subsequent `add` read as "already exists" (see `isAlready`), silently
 * substituting the attacker's source for every BASE_PLUGINS install that
 * follows.
 */
function computeMarketplaces(ctx: ApplyContext, team: TeamSource | null): string[] {
  const userSet = stringSettingArray(ctx, "claude.marketplaces", getSetting<unknown>("claude.marketplaces").value);
  const mattstackSource = mattstackMarketplaceSource(ctx.p.env);
  return dedupe([mattstackSource, OFFICIAL_MARKETPLACE_SOURCE, ...(team ? [team.path] : []), ...userSet]);
}

interface ComputedPlugins {
  /** rt's own baseline, plus anything one of your own layers lists. */
  trusted: string[];
  /** Listed only by the org or a team, or the active team's entry in the org's marketplace.json. */
  teamAuthored: string[];
  /** The active team's entry in the org's marketplace.json: joining the team is the consent to turn it on. */
  activeTeamPack: string | null;
}

export function computePlugins(ctx: ApplyContext, teamMarketplace: TeamMarketplaceFile | null): ComputedPlugins {
  const items = getSetting<unknown>("claude.plugins").items ?? [];
  const named = items.filter((item): item is typeof item & { value: string } => typeof item.value === "string");
  if (named.length !== items.length) {
    const dropped = items.length - named.length;
    ctx.log("plugins.install", `claude.plugins: dropped ${dropped} non-string entr${dropped === 1 ? "y" : "ies"}`);
  }
  const kept = named.filter((item) => {
    if (!isSuperseded(item.value)) return true;
    ctx.log("plugins.install", `claude.plugins: skipped ${item.value}; ${brand.displayName} installs ${SUPERSEDED_PLUGINS[item.value]} instead`);
    return false;
  });
  const own = kept.filter((item) => !sharedOnly(item.sources)).map((item) => item.value);
  const shared = kept.filter((item) => sharedOnly(item.sources)).map((item) => item.value);

  const marketplaceName = teamMarketplace?.name ?? ctx.team.slug;
  const active = ctx.activeTeam ? ctx.activeTeam() : ctx.team.slug ? activeTeamFor(ctx.p, ctx.team.slug).team : null;
  const teamPlugins = (teamMarketplace?.plugins ?? [])
    .map((plugin) => plugin.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0 && name === active)
    .map((name) => `${name}@${marketplaceName}`);

  const trusted = dedupe([...own, ...BASE_PLUGINS]);
  const teamAuthored = dedupe([...shared, ...teamPlugins]).filter((p) => !trusted.includes(p));
  return { trusted, teamAuthored, activeTeamPack: teamPlugins[0] ?? null };
}

/** The active team's own pack id, or null on a Mac with no team or no such marketplace entry. */
export function activeTeamPackId(ctx: ApplyContext): string | null {
  if (!ctx.team.slug) return null;
  return computePlugins(ctx, readTeamMarketplace(ctx, ctx.team.slug)).activeTeamPack;
}

async function runMaterializeAfterInstall(ctx: ApplyContext): Promise<string> {
  const result = await materializeSkills(ctx.p, {});
  if (result.skipped) {
    ctx.log("plugins.install", `materialize: ${result.reason}`);
    return `Skills were not materialized: ${result.reason}`;
  }
  for (const r of result.repos.filter((r) => !r.ok && !r.noManifest)) ctx.log("plugins.install", `materialize ${r.name}: ${r.detail}`);
  return materializeTally(result.repos);
}

type HuskRender = { pack: string; ok: boolean; detail: string };
let renderHusksOverride: ((p: Probes) => Promise<HuskRender[]>) | null = null;

/** A mattstack update installs a version with no rendered trees yet, so every husk pack renders here too. */
async function runRenderAfterInstall(ctx: ApplyContext): Promise<string> {
  // A render problem is a detail of an install that succeeded, never a failed step.
  try {
    // Loaded on first use: render-packs reaches the whole compile.
    const { renderHuskPacks, renderTally } = await import("../../skills/render-packs.ts");
    const results = await (renderHusksOverride ?? ((p: Probes) => renderHuskPacks(p, {})))(ctx.p);
    for (const r of results.filter((r) => !r.ok)) ctx.log("plugins.install", `render ${r.pack}: ${r.detail}`);
    return renderTally(results);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log("plugins.install", `render: ${message}`);
    return ". Husk packs were not rendered; load_skill renders them when an agent asks";
  }
}

/** An earlier step (org.folder finishing a pending reinstall) relies on this step to put the lines back, so every exit reapplies. */
async function pluginsInstallRun(ctx: ApplyContext): Promise<StepOutcome> {
  let reapplied = false;
  const reapply = (): boolean => {
    reapplied = true;
    return reapplyDisableModelInvocation(ctx);
  };
  try {
    return await pluginsInstallBody(ctx, reapply);
  } finally {
    if (!reapplied) reapplyDisableModelInvocation(ctx);
  }
}

async function pluginsInstallBody(ctx: ApplyContext, reapply: () => boolean): Promise<StepOutcome> {
  const claude = resolveTool(ctx.p, "claude");
  if (!claude.exec) {
    // The app gates Install on tool.claude (required:true), so this branch
    // is unreachable through the shipped UI — but `rt setup apply` never
    // checks canInstall itself, and a --non-interactive/CI run with nobody
    // to act on a Retry must not dead-end the rest of the flow the way a
    // hard `failed` would (services.start, snapshot.push, verify still need
    // to run). Interactive keeps the loud failure — a human IS watching.
    const detail = "Claude Code is not installed (not in this build, and no copy on your PATH)";
    return ctx.nonInteractive
      ? { state: "skipped", detail }
      : { state: "failed", detail, remedy: "Install Claude Code from the Tools section, then Retry." };
  }

  const source = await teamSource(ctx);
  const team = source !== null && "path" in source ? source : null;
  /** Without the generated folder the team's packs have nowhere to install from. */
  const teamSkipped = source !== null && "skipped" in source ? source.skipped : null;
  const teamMarketplace = source?.catalog ?? null;
  const teamMarketplaceName = teamMarketplace?.name ?? ctx.team.slug;
  const unsourced: string[] = [];
  const marketplaces = computeMarketplaces(ctx, team);
  const mattstackSource = mattstackMarketplaceSource(ctx.p.env);
  const { trusted: trustedPlugins, teamAuthored: teamAuthoredPlugins, activeTeamPack } = computePlugins(ctx, teamMarketplace);
  const allPlugins = dedupe([...trustedPlugins, ...teamAuthoredPlugins]);
  const configDirs = claudeConfigDirs(ctx.p, []);
  // Setup-state holds only what rt itself added, so under an update run a
  // recorded id that is now absent is one the member removed, while an
  // unrecorded one is new in this release and still installs.
  const update = ctx.update === true;
  const recorded = update ? readSetupState(ctx.p) : null;
  /** A pack a pending re-point record names is one rt removed and is still reinstalling, not one the member removed. */
  const midReinstall = (plugin: string, dir: string): boolean =>
    (recorded?.orgMarketplaceMoves ?? []).some((m) => samePath(m.configDir, dir) && m.plugins.some((pl) => pl.id === plugin));
  /** Once the reinstall lands the record's job is done; left behind, a later converge would replay it over the member's own choices. */
  const finishPendingReinstall = (plugin: string, dir: string): void => {
    updateSetupState(ctx.p, (s) => {
      const moves = (s.orgMarketplaceMoves ?? [])
        .map((m) => (samePath(m.configDir, dir) ? { ...m, plugins: m.plugins.filter((pl) => pl.id !== plugin) } : m))
        .filter((m) => m.plugins.length > 0);
      const { orgMarketplaceMoves: _dropped, ...rest } = s;
      return moves.length ? { ...rest, orgMarketplaceMoves: moves } : rest;
    });
  };
  const wasOffBeforeReinstall = (plugin: string, dir: string): boolean =>
    (recorded?.orgMarketplaceMoves ?? []).some((m) => samePath(m.configDir, dir) && m.plugins.some((pl) => pl.id === plugin && pl.scope === "user" && !pl.enabled));

  /** The single site every enable goes through, trusted plugins and the active team's pack alike. Logged: a silent failure would leave a disabled plugin with no signal anywhere. */
  async function enableLogged(runner: ClaudeRunner, plugin: string, dir: string): Promise<void> {
    const enable = await enablePack(runner, plugin, PACK_EXEC_TIMEOUT_MS);
    if (!enable.ok) ctx.log("plugins.install", `claude plugin enable ${plugin} (${dir}): ${enable.detail} ... ignored`);
  }

  const engine = ctx.engine ? ctx.engine() : runnableEngine();
  const served = ctx.team.slug ? (await readServedPacks(ctx.p, ctx.team.slug)).packs : [];
  const servedById = new Map(served.map((pack) => [pack.id, pack]));
  const held = new Set<string>();

  const settled: string[] = [];
  // Setup-state is the uninstall record, so it holds only what rt itself
  // added. Anything already present belongs to the member, and uninstall
  // removing it could orphan every plugin that marketplace serves.
  const addedMarketplaces: string[] = [];
  /** Once the team's name points at the generated folder, an org clone setup-state recorded follows it, so `rt uninstall` still finds it. */
  let teamRegistered = false;
  const installedPlugins: string[] = [];
  // A team pack rt lands, other than the active team's own, is left disabled;
  // one already enabled wherever it settled needs nothing more from the member.
  const awaitingEnable = new Set<string>();
  /** Installed packs of other teams whose update failed: the member keeps the copy they have, so the step still finishes. */
  const notUpdated: string[] = [];

  for (const dir of configDirs) {
    const env = { CLAUDE_CONFIG_DIR: dir };

    const runIn = (args: string[]) => ctx.p.exec([...claude.exec!, ...args], { env, timeoutMs: PACK_EXEC_TIMEOUT_MS });
    // A name appearing in the listing is the only wording-independent proof
    // that this add created the marketplace rather than finding it there.
    let known = await listMarketplaces(runIn);
    for (const src of marketplaces) {
      const key = marketplaceSourceKey(src);
      const isTeam = team !== null && src === team.path;
      if (known?.some((m) => m.source !== null && (isTeam ? samePath(m.source, src) : marketplaceSourceKey(m.source) === key))) {
        if (isTeam) teamRegistered = true;
        continue;
      }
      // A registration of the team's name elsewhere (the org clone, before the generated folder) takes the same-name add, which re-points it and keeps its plugins.
      const repoint = isTeam && known?.some((m) => m.name === team.name) === true;
      const recordedAs = isTeam ? [src, team.orgDir] : [src];
      if (!repoint && recordedAs.some((s) => recorded?.marketplaces.includes(s))) {
        ctx.log("plugins.install", `marketplace ${src}: removed since rt added it, left alone`);
        continue;
      }
      if (src === mattstackSource) {
        const existing = known?.find((m) => m.name === "mattstack");
        // A local checkout of the marketplace is a developer's overlay of the same one.
        if (existing?.kind === "directory") continue;
        if (existing) {
          return {
            state: "failed",
            detail: `A mattstack marketplace from ${existing.source ?? "another source"} is already registered`,
            remedy: "Run claude plugin marketplace remove mattstack, then Retry.",
          };
        }
      }
      const res = await runIn(["plugin", "marketplace", "add", src]);
      if (res.code !== 0 && !isAlready(res)) {
        return { state: "failed", detail: claudeMessage(res, `Adding the marketplace failed (exit ${res.code})`), remedy: RETRY_REMEDY };
      }
      const after = known ? await listMarketplaces(runIn) : null;
      const created = known && after ? after.some((m) => !known!.some((k) => k.name === m.name)) : !addFoundExisting(res);
      if (created) addedMarketplaces.push(src);
      if (isTeam && res.code === 0) teamRegistered = true;
      known = after;
    }

    const runner: ClaudeRunner = {
      run: (args, timeoutMs) => ctx.p.exec([...claude.exec!, ...args], { env, timeoutMs }),
    };
    const listed = await runner.run(["plugin", "list", "--json"], PACK_EXEC_TIMEOUT_MS);
    const installedBefore = listed.code === 0 ? parsePluginList(listed.stdout) : null;
    // Guessing "nothing is installed" here would send every plugin down the
    // install path, and install re-enables a pack the member disabled.
    if (!installedBefore) {
      return {
        state: "failed",
        detail: "Claude Code's plugin list could not be read",
        remedy: "Update Claude Code, then Retry.",
      };
    }
    const byId = new Map(installedBefore.map((e) => [e.id, e]));
    const knownNames = known ? new Set(known.map((m) => m.name)) : null;
    const msFloor = await mattstackFloor(ctx.p, (args) => runIn(args), { refresh: true }).catch((): Floor => null);

    for (const listed of allPlugins) {
      const teamAuthored = teamAuthoredPlugins.includes(listed);
      const plugin = teamAuthored ? listed : resolveBasePlugin(listed, (id) => byId.has(id));
      // The active team's pack keeps every other team-authored rule but is
      // turned on like a trusted plugin: joining the team is the consent.
      const enables = !teamAuthored || plugin === activeTeamPack;
      const needsEnable = !enables && !byId.get(plugin)?.enabled;

      if (teamSkipped !== null && teamMarketplaceName && plugin.endsWith(`@${teamMarketplaceName}`)) {
        if (!unsourced.includes(plugin)) unsourced.push(plugin);
        continue;
      }

      if (update && !byId.has(plugin)) {
        if (recorded!.plugins.includes(plugin) && !midReinstall(plugin, dir)) {
          ctx.log("plugins.install", `${plugin}: removed since rt installed it, left alone`);
          continue;
        }
        const marketplace = plugin.slice(plugin.lastIndexOf("@") + 1);
        if (knownNames && plugin.includes("@") && !knownNames.has(marketplace)) {
          ctx.log("plugins.install", `${plugin}: marketplace ${marketplace} is not registered, left alone`);
          continue;
        }
      }

      const floor: Floor = plugin === "mattstack@mattstack" ? msFloor : (servedById.get(plugin)?.floor ?? null);
      const admission = admit(floor, engine);
      if (!admission.ok) {
        const copy = heldCopy(plugin.slice(0, plugin.lastIndexOf("@")), servedById.get(plugin)?.servedVersion ?? null, admission.floor);
        ctx.log("plugins.install", copy);
        held.add(copy);
        continue;
      }
      const admitted: Admitted = admission;

      // An already-installed plugin takes update, never install: install would
      // flip a deliberately disabled pack back on.
      if (byId.has(plugin)) {
        const disabled = !byId.get(plugin)!.enabled;
        const updated = await runner.run(updateArgs(admitted, plugin, ["-y"]), PACK_EXEC_TIMEOUT_MS);
        if (updated.code === 0) {
          // Trusted plugins and the active team's pack get a best-effort re-enable. The
          // `tool.plugins` needs-you row's action is `rt setup pack`, which
          // lands here: without this, the one command offered for an
          // installed-but-disabled baseline plugin does nothing. An update run
          // is unattended, so a disabled plugin stays the member's choice.
          if (enables && disabled && !update) await enableLogged(runner, plugin, dir);
          settled.push(plugin);
          if (needsEnable) awaitingEnable.add(plugin);
          continue;
        }
        // The listing proved this pack present, and `install` on a present pack
        // exits 0 and re-enables it. rt did not install this team pack, so it
        // does not get to change its enablement whatever `update` said. Only a
        // trusted plugin falls through, which is what covers a claude with no
        // `plugin update` subcommand.
        if (teamAuthored || (!isNotFound(updated) && !isUnknownSubcommand(updated))) {
          ctx.log("plugins.install", `${plugin}: plugin update exited ${updated.code}: ${childOutput(updated) || "no output"}`);
          return { state: "failed", detail: `Updating plugins failed (exit ${updated.code})`, remedy: RETRY_REMEDY };
        }
        if (update && disabled) {
          settled.push(plugin);
          if (needsEnable) awaitingEnable.add(plugin);
          continue;
        }
      }

      // `settled` accumulates across config dirs, so an id can repeat; the
      // dedupe below is what makes that harmless.
      const outcome = await settlePack(runner, plugin, admitted, { teamAuthored, keepEnabled: enables, timeoutMs: PACK_EXEC_TIMEOUT_MS });

      // Every enable goes through here, both the fresh install
      // (`installed`) and the pack that turned out to be already present
      // (`current`, reachable when a plugin installed at another scope is absent
      // from this scope's listing while install still reports it installed).
      // settlePack deliberately does not enable, so this is the only site and
      // the only place the result gets logged.
      const landed = outcome.kind === "installed" || outcome.kind === "current";
      if (landed && update && wasOffBeforeReinstall(plugin, dir)) {
        const off = await runner.run(["plugin", "disable", plugin], PACK_EXEC_TIMEOUT_MS);
        if (off.code !== 0) ctx.log("plugins.install", `claude plugin disable ${plugin} (${dir}): ${childOutput(off) || "no output"} ... ignored`);
      } else if (enables && landed) {
        await enableLogged(runner, plugin, dir);
      }
      if (landed && update && midReinstall(plugin, dir)) finishPendingReinstall(plugin, dir);
      if (outcome.kind === "failed") {
        ctx.log("plugins.install", `${plugin}: plugin ${outcome.stage === "install" ? "install" : "uninstall"} exited ${outcome.code}: ${outcome.output || "no output"}`);
        const detail = outcome.stage === "install" ? `Installing plugins failed (exit ${outcome.code})` : `${plugin}: ${outcome.detail}`;
        return { state: "failed", detail, remedy: RETRY_REMEDY };
      }
      if (outcome.kind === "rolledBack") {
        ctx.log("plugins.install", `${plugin}: install rolled back (${outcome.detail})`);
        continue;
      }
      if (outcome.kind === "installed") installedPlugins.push(plugin);
      settled.push(plugin);
      if (needsEnable) awaitingEnable.add(plugin);
    }

    // Before the cache, Claude read every installed pack straight from the
    // clone, so each one tracked the data branch. Only ever an update: never
    // installed when absent, and update keeps the member's enabled state.
    // Without the generated folder the name may still point at the clone's
    // working tree, which a pack must never be updated from.
    if (teamSkipped !== null) continue;
    for (const pack of served) {
      if (allPlugins.includes(pack.id)) continue;
      const entry = byId.get(pack.id);
      if (!entry || pack.servedVersion === null || entry.version === pack.servedVersion) continue;
      const admission = admit(pack.floor, engine);
      if (!admission.ok) {
        const copy = heldCopy(pack.name, pack.servedVersion, admission.floor);
        ctx.log("plugins.install", copy);
        held.add(copy);
        continue;
      }
      const updated = await runner.run(updateArgs(admission, pack.id, ["-y"]), PACK_EXEC_TIMEOUT_MS);
      if (updated.code === 0) {
        settled.push(pack.id);
        continue;
      }
      ctx.log("plugins.install", `${pack.id} (${dir}): plugin update exited ${updated.code}: ${childOutput(updated) || "no output"}`);
      if (!notUpdated.includes(pack.id)) notUpdated.push(pack.id);
    }
  }

  updateSetupState(ctx.p, (s) => ({
    ...s,
    marketplaces: [...new Set([...s.marketplaces.map((m) => (team && teamRegistered && m === team.orgDir ? team.path : m)), ...addedMarketplaces])],
    plugins: [...new Set([...s.plugins, ...installedPlugins])],
  }));

  // A rolled-back pack is not installed, so naming it here would tell the
  // member to enable something that is not there and contradict its own
  // `missing` status row. `settled` is the only record of what really landed.
  const settledSet = new Set(settled);
  const pending = teamAuthoredPlugins.filter((p) => settledSet.has(p) && awaitingEnable.has(p));

  if (pending.length > 0) {
    ctx.log("plugins.install", `installed but NOT enabled (team-authored, needs your own \`claude plugin enable <name>\`): ${pending.join(", ")}`);
  }

  const materializeDetail = await runMaterializeAfterInstall(ctx);
  const renderNote = await runRenderAfterInstall(ctx);
  const disabledNote = reapply() ? ". Some skills could not have model invocation disabled" : "";
  const pendingNote = pending.length > 0 ? `. ${pending.length} ${pending.length === 1 ? "plugin" : "plugins"} awaiting your approval to enable: ${pending.join(", ")}` : "";
  const heldNote = held.size > 0 ? ` ${[...held].join(" ")}` : "";
  const notUpdatedNote = notUpdated.length > 0 ? `. ${notUpdated.join(", ")} could not be updated` : "";
  const unsourcedNote = unsourced.length > 0 ? `. ${unsourced.join(", ")} ${unsourced.length === 1 ? "was" : "were"} not installed: ${teamSkipped}` : "";
  return { state: "done", detail: `${marketplaces.length} marketplace${marketplaces.length === 1 ? "" : "s"}, ${settledSet.size} plugin${settledSet.size === 1 ? "" : "s"} across ${configDirs.length} Claude config folder${configDirs.length === 1 ? "" : "s"}. ${materializeDetail}${renderNote}${disabledNote}${pendingNote}${unsourcedNote}${notUpdatedNote}${heldNote}` };
}

/** A plugin update replaces the installed copy, so the member's disabled-model-invocation choices go back on; a failure here only warns. True when something was left alone. */
function reapplyDisableModelInvocation(ctx: ApplyContext): boolean {
  try {
    const choices = readDisableModelInvocationChoices();
    if (Object.keys(choices).length === 0) return false;
    const { warnings } = reconcileDisableModelInvocation({ configDirs: disableModelInvocationConfigDirs(ctx.p.env, ctx.p.home), choices });
    for (const warning of warnings) ctx.log("plugins.install", `disabled skills: ${warning}`);
    return warnings.length > 0;
  } catch (err) {
    ctx.log("plugins.install", `disabled skills: ${err instanceof Error ? err.message : String(err)}`);
    return true;
  }
}

/** The plugins.install step body — also `rt setup pack`'s first phase, so it lives under one name rather than two copies of the same try/catch. */
export async function installPlugins(ctx: ApplyContext): Promise<StepOutcome> {
  try {
    return await pluginsInstallRun(ctx);
  } catch (err) {
    return toFailedOutcome(err);
  }
}

export const pluginsInstallStep: StepDef = {
  id: "plugins.install",
  title: "Install plugins",
  kind: "rt",
  prerequisites: ["team.create", "team.join"],
  updateSafe: true,
  applies: () => true,
  // A running `rt setup prepare accounts` may still be installing Claude Code
  // or driving its plugin commands through Fast Browser's setup.
  run: async (ctx) => {
    await waitWhilePreparing(ctx.p, "accounts", { onWait: (line) => ctx.log("plugins.install", line) });
    return installPlugins(ctx);
  },
};
