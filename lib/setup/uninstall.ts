/**
 * `rt uninstall` — reverses what `rt setup apply` did, action by action, over
 * the same NDJSON engine shape `rt setup apply` streams
 * (docs/superpowers/specs/2026-08-21-rt-setup-contract.md, "rt uninstall").
 *
 * This is the most destructive code in the program: every action either
 * unregisters something, deletes a link/file/directory, or hands mattstack.app
 * a privileged removal to perform. Each removal validates its target BEFORE
 * touching anything (refuse first, remove second) — a validation failure
 * reports `failed` and never partially deletes.
 */

import { existsSync, readFileSync, realpathSync } from "fs";
import { basename, isAbsolute, join, resolve } from "path";
import { claudeRulesDir, distinctConfigDirs, realPath } from "../claude-rules/paths.ts";
import { cswapConfigDirs } from "../cswap.ts";
import { markDaemonUninstalled } from "../daemon-config.ts";
import { otherFlavor, processFlavor } from "../flavor.ts";
import { DEFAULT_EXPOSED, isOurLink, unlink } from "../deps/links.ts";
import { appBundlePath, resolveTool } from "../deps/resolve.ts";
import { detectEditors, type DetectedEditor } from "../editors.ts";
import { generatedMarketplaceDir, generatedMarketplacesRoot, installedTrayAppPath, isGeneratedMarketplaceFolder } from "../rt-paths.ts";
import { detectShell, MARKER, removeShellIntegration, removeZshenvPrecedence, shellRcPath } from "../shell-integration.ts";
import type { ApplyContext, StepOutcome } from "./apply.ts";
import type { UninstallActionId, StepKind } from "./contract.ts";
import { needOutcome, toFailedOutcome } from "./steps/step-utils.ts";
import { deckIsHealthy, readDeckApiPort } from "./steps/deck.ts";
import { servicePlists } from "./need.ts";
import { PORTLESS_LAUNCHD_PLIST } from "./steps/services.ts";
import { parseMarketplaceList } from "./marketplace-list.ts";
import { superpowersForkSwapMigration } from "./migrations/superpowers-fork-swap.ts";
import { isAlreadyEnabled, parsePluginList } from "./pack-cache.ts";
import { SUPERPOWERS_FORK } from "./base-plugins.ts";
import { claudeMessage, marketplaceSourceKey } from "./steps/plugins.ts";
import { claudeConfigDirs } from "./tools-install.ts";
import type { Probes } from "./probes.ts";
import { isSetupFinished, readSetupState, updateSetupState } from "./state.ts";
import { brand } from "../../packages/brand/src/index.ts";

export interface UninstallAction {
  id: UninstallActionId;
  title: string;
  kind: StepKind;
}

/** The extension ids `--uninstall-extension` takes — `<publisher>.<name>` from each extensions/vscode/<name>/package.json. */
export const RT_CONTEXT_EXTENSION_ID = "local.rt-context";
export const SKILL_BLOCKS_EXTENSION_ID = "local.skill-blocks";
const RT_EXTENSION_IDS = [RT_CONTEXT_EXTENSION_ID, SKILL_BLOCKS_EXTENSION_ID];

export interface UninstallSeams {
  detectEditors: () => DetectedEditor[];
}

const REAL_UNINSTALL_SEAMS: UninstallSeams = { detectEditors };

function ourLinkNames(p: Probes): string[] {
  return p.readDir(join(p.home, ".local", "bin")).filter((name) => isOurLink(p, name));
}

/** Same shape `path.link`'s own repairShellWrapper/removeShellIntegration read — real fs, call-time HOME (never Probes; shell-integration.ts has no Probes seam of its own, see that module's docblock). */
function shellRcHasMarker(): boolean {
  const rcPath = shellRcPath(detectShell());
  if (!rcPath || !existsSync(rcPath)) return false;
  try {
    return readFileSync(rcPath, "utf8").includes(MARKER);
  } catch {
    return false;
  }
}

/**
 * The v1 uninstall action list, in the contract's fixed order. Every gate is
 * "is there really something here to remove" — a fresh or partially-installed
 * machine naturally produces a shorter list, never a placeholder action for
 * work that would be a no-op.
 */
export function computeUninstallActions(p: Probes, opts: { keepData: boolean }, seams: UninstallSeams = REAL_UNINSTALL_SEAMS): UninstallAction[] {
  const actions: UninstallAction[] = [];

  // Before services.unregister: that action unregisters deck's own agent, and
  // the managed remove needs a live deck to tear its apps down.
  if (resolveTool(p, "deck").chosen !== null) {
    actions.push({ id: "deck.managed-remove", title: `Remove ${brand.displayName}'s apps from deck`, kind: "rt" });
  }

  actions.push({ id: "services.unregister", title: "Stop and remove the rt daemon and deck services", kind: "app" });

  if (p.exists(PORTLESS_LAUNCHD_PLIST)) {
    actions.push({ id: "proxy.remove", title: "Remove the local HTTPS proxy (admin prompt)", kind: "privileged" });
  }

  if (ourLinkNames(p).length > 0) {
    actions.push({ id: "path.unlink", title: "Remove ~/.local/bin links", kind: "rt" });
  }

  if (shellRcHasMarker()) {
    actions.push({ id: "shell.remove", title: "Remove the shell rc block", kind: "rt" });
  }

  const state = readSetupState(p);

  if (state.extensionEditors.length > 0 || seams.detectEditors().length > 0) {
    actions.push({ id: "extension.uninstall", title: "Uninstall rt's editor extensions", kind: "rt" });
  }

  if (state.plugins.length > 0 || state.marketplaces.length > 0 || (state.superpowersDisabled ?? []).length > 0 || generatedMarketplaceFolders(p).length > 0) {
    actions.push({ id: "plugins.uninstall", title: "Uninstall the mattstack plugins from Claude Code", kind: "rt" });
  }

  if (!opts.keepData) {
    actions.push({ id: "data", title: "Delete ~/.mattstack (settings, teams, secrets)", kind: "rt" });
  }

  if (appBundlePath(p) !== null) {
    actions.push({ id: "app.trash", title: `Move ${brand.bundleName("prod")} to the Trash`, kind: "rt" });
  }

  return actions;
}

// ─── per-action bodies ──────────────────────────────────────────────────────

interface ActionResult {
  outcome: StepOutcome;
  /** Extra lines for the caller's `stayed` summary — a manual-removal case (shell.remove's un-markered block) that isn't itself a failure. */
  stayed?: string[];
}

async function servicesUnregisterRun(ctx: ApplyContext): Promise<ActionResult> {
  const { plists, deckOmitted } = servicePlists(processFlavor(), ctx.p);
  if (deckOmitted) ctx.log("services.unregister", "deck not bundled yet, so only the daemon is unregistered");

  const reply = await ctx.need("services.unregister", { type: "app-unregister-services", plists });
  const outcome = needOutcome(reply, ctx, {
    noAppDetail: `${brand.bundleName("prod")} is not running; open it to remove background services`,
    noAppRemedy: `Open ${brand.bundleName("prod")}, then Retry`,
    timeoutRemedy: `Retry with ${brand.bundleName("prod")} running`,
  });
  if (outcome.state === "done") markDaemonUninstalled();
  return { outcome };
}

/** Deck tears each app down in turn (launchd bootout, proxy route), so the bulk remove outlives the default probe timeout. */
const DECK_MANAGED_REMOVE_TIMEOUT_MS = 120_000;

function managedRemoveReply(body: string): { removed: string[]; failed: string[] } | null {
  let parsed: { removed?: unknown; failed?: unknown };
  try {
    parsed = JSON.parse(body) as { removed?: unknown; failed?: unknown };
  } catch {
    return null;
  }
  const names = (v: unknown): string[] | null => (Array.isArray(v) && v.every((n) => typeof n === "string") ? (v as string[]) : null);
  const removed = names(parsed.removed);
  const failed = names(parsed.failed);
  return removed !== null && failed !== null ? { removed, failed } : null;
}

/** Both flavors' decks read one registry, so while the other flavor's app is installed a managed remove would delete its rows and their dev links. */
function otherFlavorApp(p: Pick<Probes, "exists" | "brand">): string | null {
  return installedTrayAppPath(otherFlavor(processFlavor()), p.exists, p.brand);
}

async function deckManagedRemoveRun(ctx: ApplyContext): Promise<ActionResult> {
  const otherApp = otherFlavorApp(ctx.p);
  if (otherApp !== null) {
    const name = basename(otherApp);
    return { outcome: { state: "skipped", detail: `Kept for ${name}, which shares deck's app list` }, stayed: [`deck's ${brand.displayName} apps (kept for ${name})`] };
  }

  const port = readDeckApiPort(ctx);
  const healthy = port !== null && (await deckIsHealthy(ctx, port));
  if (!healthy) return { outcome: { state: "skipped", detail: "Deck is not running, so there is nothing to remove from it" } };

  const res = await ctx.p.fetch(`http://127.0.0.1:${port}/api/v1/apps/managed/remove`, { method: "POST", timeoutMs: DECK_MANAGED_REMOVE_TIMEOUT_MS });
  const reply = res.status === 200 ? managedRemoveReply(res.body) : null;
  if (reply === null) {
    const detail = res.status === 0 ? "Deck did not answer" : `Deck answered ${res.status}`;
    return { outcome: { state: "failed", detail, remedy: "Retry" } };
  }

  const removed = reply.removed.length > 0 ? `Removed ${reply.removed.join(", ")}` : `No ${brand.displayName} apps in deck`;
  if (reply.failed.length > 0) {
    const kept = reply.failed.join(", ");
    return { outcome: { state: "failed", detail: `${removed}. Could not remove ${kept}`, remedy: `Retry. If ${kept} stays, deck's own page shows what to fix first` } };
  }
  return { outcome: { state: "done", detail: removed } };
}

async function proxyRemoveRun(ctx: ApplyContext): Promise<ActionResult> {
  if (!ctx.p.exists(PORTLESS_LAUNCHD_PLIST)) return { outcome: { state: "skipped", detail: "The local proxy is not installed" } };

  const reply = await ctx.need("proxy.remove", { type: "app-privileged", op: "proxy-remove" });
  const outcome = needOutcome(reply, ctx, {
    noAppDetail: `${brand.bundleName("prod")} is not running; open it to remove the local proxy`,
    noAppRemedy: `Open ${brand.bundleName("prod")}, then Retry`,
    timeoutRemedy: `Retry with ${brand.bundleName("prod")} running`,
  });
  return { outcome };
}

async function pathUnlinkRun(ctx: ApplyContext): Promise<ActionResult> {
  const removed: string[] = [];
  const seen = new Set<string>();

  for (const tool of DEFAULT_EXPOSED) {
    seen.add(tool);
    if (unlink(ctx.p, tool).removed) removed.push(tool);
  }

  const dir = join(ctx.p.home, ".local", "bin");
  for (const name of ctx.p.readDir(dir)) {
    if (seen.has(name) || !isOurLink(ctx.p, name)) continue;
    if (unlink(ctx.p, name).removed) removed.push(name);
  }

  return { outcome: { state: "done", detail: removed.length > 0 ? `Removed ${removed.join(", ")}` : "Nothing to remove" } };
}

async function shellRemoveRun(): Promise<ActionResult> {
  const shellResult = removeShellIntegration();
  const zshenvResult = removeZshenvPrecedence();

  const stayed: string[] = [];
  if (shellResult.manual) stayed.push("The rt block in your shell startup file needs removing by hand (an older rt wrote it without a marker)");
  if (zshenvResult.manual) stayed.push("The PATH block in ~/.zshenv needs removing by hand (an older rt wrote it without a marker)");

  const detail = [
    shellResult.removed ? "Shell block removed" : shellResult.manual ? "Shell block needs removing by hand" : "No shell block found",
    zshenvResult.removed ? "zshenv block removed" : zshenvResult.manual ? "zshenv block needs removing by hand" : "No zshenv block found",
  ].join(". ");

  return { outcome: { state: "done", detail }, stayed: stayed.length > 0 ? stayed : undefined };
}

/** Same "nothing installed" tolerance the install side (`isAlready`) uses, inverted for uninstall's own phrasing. */
function isAlreadyGone(res: { stdout: string; stderr: string }): boolean {
  return /not installed|not found|no such extension|unknown extension/i.test(`${res.stdout}\n${res.stderr}`);
}

async function extensionUninstallRun(ctx: ApplyContext, seams: UninstallSeams = REAL_UNINSTALL_SEAMS): Promise<ActionResult> {
  const editors = seams.detectEditors();
  if (editors.length === 0) {
    // No editor exists to uninstall from — whatever setup-state recorded is
    // now stale by definition. Clear it here too, not just on the happy
    // path, so a deleted editor doesn't keep this action in every future
    // plan forever.
    updateSetupState(ctx.p, (s) => ({ ...s, extensionEditors: [] }));
    return { outcome: { state: "skipped", detail: "No editor found" } };
  }

  const uninstalled: string[] = [];
  const failed: string[] = [];
  for (const editor of editors) {
    const exits: number[] = [];
    for (const id of RT_EXTENSION_IDS) {
      const res = await ctx.p.exec([editor.cliPath, "--uninstall-extension", id]);
      if (res.code !== 0 && !isAlreadyGone(res)) exits.push(res.code);
    }
    if (exits.length === 0) uninstalled.push(editor.name);
    else failed.push(`${editor.name} (exit ${exits.join(", ")})`);
  }

  updateSetupState(ctx.p, (s) => ({ ...s, extensionEditors: s.extensionEditors.filter((e) => !uninstalled.includes(e)) }));

  if (failed.length > 0) {
    return { outcome: { state: "failed", detail: `Uninstalled from ${uninstalled.join(", ") || "none"}; failed in ${failed.join(", ")}`, remedy: "Uninstall the extension manually, then Retry" } };
  }
  return { outcome: { state: "done", detail: `Uninstalled from ${uninstalled.join(", ") || "none"}` } };
}

/** The per-org marketplace folders rt generated; a dotfile the Finder leaves is not one. */
function generatedMarketplaceFolders(p: Pick<Probes, "home" | "readDir">): string[] {
  return p.readDir(generatedMarketplacesRoot(p.home)).filter((name) => !name.startsWith(".")).map((name) => generatedMarketplaceDir(p.home, name));
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Unregisters each generated marketplace from every Claude config folder rt
 * registered it in, then deletes the folder. A folder whose registration
 * could not be removed stays, so Retry can still match it by path.
 */
async function removeGeneratedMarketplaces(ctx: ApplyContext, exec: string[], notes: string[]): Promise<number> {
  const folders = generatedMarketplaceFolders(ctx.p);
  if (folders.length === 0) return 0;
  const kept = new Set<string>();
  for (const dir of claudeConfigDirs(ctx.p, cswapConfigDirs(ctx.p))) {
    const run = (args: string[]) => ctx.p.exec([...exec, ...args], { env: { CLAUDE_CONFIG_DIR: dir } });
    const listing = await run(["plugin", "marketplace", "list", "--json"]);
    const listed = listing.code === 0 ? parseMarketplaceList(listing.stdout) : null;
    if (listed === null) {
      notes.push(`${dir}: could not list marketplaces (${claudeMessage(listing, `exited ${listing.code}`)})`);
      for (const folder of folders) kept.add(folder);
      continue;
    }
    for (const folder of folders) {
      const match = listed.find((m) => m.source !== null && realOrResolved(m.source) === realOrResolved(folder));
      if (!match) continue;
      const res = await run(["plugin", "marketplace", "remove", match.name]);
      if (res.code !== 0 && !isAlreadyGone(res)) {
        notes.push(`${dir}: marketplace remove ${match.name}: ${claudeMessage(res, `exited ${res.code}`)}`);
        kept.add(folder);
      }
    }
  }
  let removed = 0;
  for (const folder of folders) {
    if (kept.has(folder)) continue;
    if (!isGeneratedMarketplaceFolder(ctx.p.home, folder)) {
      notes.push(`Refusing to delete ${folder}: it is not a folder rt generated under ${generatedMarketplacesRoot(ctx.p.home)}`);
      continue;
    }
    ctx.p.removeDir(folder);
    removed++;
  }
  return removed;
}

/** Only a `rules/mattstack` that links to rt's rules folder is rt's; anything else there rt did not make, so rt leaves it alone. */
function removeClaudeRulesLinks(p: Probes): void {
  const target = realPath(claudeRulesDir(p.home));
  for (const dir of distinctConfigDirs(claudeConfigDirs(p, cswapConfigDirs(p)), "rules")) {
    const rules = join(dir, "rules");
    const link = join(rules, "mattstack");
    const current = p.readlink(link);
    if (current !== null && realPath(resolve(rules, current)) === target) p.removeFile(link);
  }
}

async function pluginsUninstallRun(ctx: ApplyContext): Promise<ActionResult> {
  removeClaudeRulesLinks(ctx.p);
  const claude = resolveTool(ctx.p, "claude");
  if (!claude.exec) return { outcome: { state: "skipped", detail: "Claude Code is not installed" } };

  const state = readSetupState(ctx.p);
  const reEnable = state.superpowersDisabled ?? [];
  if (state.plugins.length === 0 && state.marketplaces.length === 0 && reEnable.length === 0 && generatedMarketplaceFolders(ctx.p).length === 0) {
    return { outcome: { state: "skipped", detail: "Nothing recorded to remove" } };
  }

  const configDirs = claudeConfigDirs(ctx.p, []);
  const notes: string[] = [];
  const unresolved: string[] = [];
  // Kept on the record so Retry tries the removal again.
  const notRemoved = new Set<string>();

  for (const dir of configDirs) {
    const env = { CLAUDE_CONFIG_DIR: dir };
    for (const plugin of state.plugins) {
      const res = await ctx.p.exec([...claude.exec, "plugin", "uninstall", plugin], { env });
      if (res.code !== 0 && !isAlreadyGone(res)) {
        notes.push(`${dir}: uninstall ${plugin} exited ${res.code}`);
        notRemoved.add(plugin);
      }
    }
    if (state.marketplaces.length === 0) continue;
    // `marketplace remove` takes the registered name, and setup-state records
    // the source rt added, so the listing is the only map between the two.
    // A recorded source it no longer lists is already gone.
    const run = (args: string[]) => ctx.p.exec([...claude.exec!, ...args], { env });
    const listing = await run(["plugin", "marketplace", "list", "--json"]);
    const listed = listing.code === 0 ? parseMarketplaceList(listing.stdout) : null;
    if (listed === null) {
      notes.push(`${dir}: could not list marketplaces (${claudeMessage(listing, `exited ${listing.code}`)})`);
      unresolved.push(...state.marketplaces);
      continue;
    }
    for (const recorded of state.marketplaces) {
      const key = marketplaceSourceKey(recorded);
      const match = listed.find((m) => m.source !== null && marketplaceSourceKey(m.source) === key);
      if (!match) continue;
      const res = await run(["plugin", "marketplace", "remove", match.name]);
      if (res.code !== 0 && !isAlreadyGone(res)) {
        notes.push(`${dir}: marketplace remove ${match.name}: ${claudeMessage(res, `exited ${res.code}`)}`);
        unresolved.push(recorded);
      }
    }
  }

  // After mattstack's superpowers is gone, so the Mac keeps the superpowers it had before setup.
  const stillOff: typeof reEnable = [];
  const turnedOn: string[] = [];
  for (const entry of reEnable) {
    const env = { CLAUDE_CONFIG_DIR: entry.configDir };
    const listed = await ctx.p.exec([...claude.exec, "plugin", "list", "--json"], { env });
    const entries = listed.code === 0 ? parsePluginList(listed.stdout) : null;
    if (entries === null) {
      // Unknown is not gone: turning the stock copy on could put it beside the fork.
      notes.push(`${entry.configDir}: could not list plugins to check ${SUPERPOWERS_FORK} is gone before turning ${entry.id} back on (${claudeMessage(listed, `exited ${listed.code}`)})`);
      stillOff.push(entry);
      continue;
    }
    if (entries.some((e) => e.id === SUPERPOWERS_FORK && e.enabled)) {
      // Turning the stock copy on beside the fork would leave two superpowers serving the same skills.
      if (notRemoved.has(SUPERPOWERS_FORK)) stillOff.push(entry);
      else ctx.log("plugins.uninstall", `${entry.configDir}: left ${entry.id} off, since ${SUPERPOWERS_FORK} is still on there and rt did not install it`);
      continue;
    }
    const res = await ctx.p.exec([...claude.exec, "plugin", "enable", entry.id, "--scope", "user"], { env });
    if (res.code === 0 || isAlreadyEnabled(res)) {
      if (!turnedOn.includes(entry.id)) turnedOn.push(entry.id);
    } else if (isAlreadyGone(res)) {
      ctx.log("plugins.uninstall", `${entry.configDir}: ${entry.id} is no longer installed, so there was nothing to turn back on`);
    } else {
      notes.push(`${entry.configDir}: enable ${entry.id} (${claudeMessage(res, `exited ${res.code}`)})`);
      stillOff.push(entry);
    }
  }
  // A reinstall that kept ~/.mattstack must swap again, so the swap is forgotten once nothing it turned off is still off.
  const forgetSwap = (ids: string[]) => (stillOff.length === 0 ? ids.filter((id) => id !== superpowersForkSwapMigration.id) : ids);

  updateSetupState(ctx.p, (s) => {
    const { superpowersSkillsCarried: carried, ...rest } = s;
    const next = { ...rest, plugins: [...notRemoved], marketplaces: [...new Set(unresolved)], superpowersDisabled: stillOff, migrations: forgetSwap(s.migrations) };
    return stillOff.length === 0 || carried === undefined ? next : { ...next, superpowersSkillsCarried: carried };
  });
  const generated = await removeGeneratedMarketplaces(ctx, claude.exec, notes);

  if (notes.length > 0) return { outcome: { state: "failed", detail: notes.join("; "), remedy: "Retry" } };
  const generatedNote = generated > 0 ? `, and deleted ${generated} generated team marketplace folder${generated === 1 ? "" : "s"}` : "";
  const turnedOnNote = turnedOn.length > 0 ? `; turned ${turnedOn.join(", ")} back on` : "";
  return { outcome: { state: "done", detail: `Removed ${state.plugins.length} plugin${state.plugins.length === 1 ? "" : "s"} and ${state.marketplaces.length} marketplace${state.marketplaces.length === 1 ? "" : "s"} across ${configDirs.length} Claude config folder${configDirs.length === 1 ? "" : "s"}${generatedNote}${turnedOnNote}` } };
}

function mattstackDataDir(p: Pick<Probes, "home">): string {
  return join(p.home, ".mattstack");
}

/**
 * Refuses BEFORE removing anything: an unsafe `home` (empty, "/", or
 * relative — a relative HOME would turn `removeDir` into deleting
 * `.mattstack` relative to whatever the process's CWD happens to be, not
 * this machine's real data) would turn `removeDir` into deleting far more
 * than this machine's mattstack data. Validates both the input (`home`) and
 * the resolved target's shape (mirrors `appTrashRun`'s own target-shape
 * check below) — validate first, remove second.
 */
async function dataRun(ctx: ApplyContext): Promise<ActionResult> {
  const dir = mattstackDataDir(ctx.p);
  const homeUnsafe = !ctx.p.home || ctx.p.home.trim() === "" || ctx.p.home === "/" || !isAbsolute(ctx.p.home);
  if (homeUnsafe || basename(dir) !== ".mattstack") {
    return { outcome: { state: "failed", detail: `Refusing to delete ${dir}: HOME resolved to an unsafe value (${ctx.p.home})` } };
  }
  if (!ctx.p.exists(dir)) return { outcome: { state: "skipped", detail: `${dir} does not exist` } };

  ctx.p.removeDir(dir);
  return { outcome: { state: "done", detail: `Removed ${dir}` } };
}

/** Refuses BEFORE trashing anything: `appBundlePath` only ever resolves to a real ".app" bundle root, but this still validates the shape rather than trusting a computed path blindly. */
async function appTrashRun(ctx: ApplyContext): Promise<ActionResult> {
  const appPath = appBundlePath(ctx.p);
  if (!appPath) return { outcome: { state: "skipped", detail: "No app found" } };
  if (appPath === "/" || appPath.trim() === "" || !appPath.endsWith(".app")) {
    return { outcome: { state: "failed", detail: `Refusing to trash ${appPath}: it does not look like an app` } };
  }

  const script = `tell application "Finder" to delete POSIX file "${appPath.replace(/"/g, '\\"')}"`;
  const res = await ctx.p.exec(["osascript", "-e", script]);
  if (res.code !== 0) {
    return { outcome: { state: "failed", detail: `Could not move the app to the Trash (exit ${res.code}): ${(res.stderr || res.stdout).trim()}`, remedy: `Drag ${brand.bundleName("prod")} to the Trash yourself` } };
  }
  return { outcome: { state: "done", detail: `Moved ${appPath} to the Trash` } };
}

async function runAction(ctx: ApplyContext, id: UninstallActionId, seams: UninstallSeams): Promise<ActionResult> {
  switch (id) {
    case "services.unregister":
      return servicesUnregisterRun(ctx);
    case "deck.managed-remove":
      return deckManagedRemoveRun(ctx);
    case "proxy.remove":
      return proxyRemoveRun(ctx);
    case "path.unlink":
      return pathUnlinkRun(ctx);
    case "shell.remove":
      return shellRemoveRun();
    case "extension.uninstall":
      return extensionUninstallRun(ctx, seams);
    case "plugins.uninstall":
      return pluginsUninstallRun(ctx);
    case "data":
      return dataRun(ctx);
    case "app.trash":
      return appTrashRun(ctx);
    default:
      // "cron.uninstall" and any future id — never generated by
      // computeUninstallActions today, kept here only so the switch stays
      // exhaustive over UninstallActionId without a `never` cast.
      return { outcome: { state: "failed", detail: `No uninstall step for ${id}` } };
  }
}

function stepEventFields(outcome: StepOutcome): { detail?: string; remedy?: string } {
  if (outcome.state === "failed") return { detail: outcome.detail, ...(outcome.remedy !== undefined ? { remedy: outcome.remedy } : {}) };
  return outcome.detail !== undefined ? { detail: outcome.detail } : {};
}

/**
 * Runs `actions` in order, emitting the same NDJSON event shapes
 * `runApplyWith` does. No action may crash this run: every body above is
 * wrapped here too, so a library throwing a plain (non-`UserActionableError`)
 * exception still ends the run cleanly with a `failed` outcome and a `done`
 * event, never an uncaught rejection mid-uninstall.
 */
export async function runUninstall(ctx: ApplyContext, actions: UninstallAction[], seams: UninstallSeams = REAL_UNINSTALL_SEAMS): Promise<{ ok: boolean; failed?: UninstallActionId; stayed: string[] }> {
  ctx.emit({ event: "plan", steps: actions.map((a) => ({ id: a.id, title: a.title, kind: a.kind })) });

  const stayed: string[] = [];
  if (!actions.some((a) => a.id === "data")) stayed.push("~/.mattstack (kept)");

  let result: { ok: boolean; failed?: UninstallActionId } = { ok: true };

  for (const action of actions) {
    ctx.emit({ event: "step", id: action.id, state: "running" });

    let run: ActionResult;
    try {
      run = await runAction(ctx, action.id, seams);
    } catch (err) {
      run = { outcome: toFailedOutcome(err) };
    }

    if (run.stayed) stayed.push(...run.stayed);
    ctx.emit({ event: "step", id: action.id, state: run.outcome.state, ...stepEventFields(run.outcome) });

    if (run.outcome.state === "failed") {
      result = { ok: false, failed: action.id };
      break;
    }
  }

  if (result.ok && !actions.some((a) => a.id === "data")) clearFinish(ctx, actions.at(-1)?.id);

  ctx.emit({ event: "done", ok: result.ok, ...(result.failed !== undefined ? { failedStep: result.failed } : {}) });
  return { ...result, stayed };
}

/**
 * The kept ~/.mattstack still says setup finished, and mattstack.app reads
 * that at launch: a reinstalled app would skip setup on a Mac this run just
 * emptied. `lastApplyOk` goes with it, or setup would reopen at Done;
 * `lastUpdate`, or a reinstall of the same version would skip its update run;
 * `installRanAt`, or the reopened checklist would ask for rows only Install
 * can set up; `flockInstalledAt`, or a reinstalled app's update runs would
 * leave a missing Flock alone as one the member removed; and `run`, or the
 * reinstalled app's form would read the last run's ok as this setup's and
 * finish it.
 */
function clearFinish(ctx: ApplyContext, lastId: UninstallActionId | undefined): void {
  try {
    const state = readSetupState(ctx.p);
    if (!isSetupFinished(state) && state.lastApplyOk === undefined && state.lastUpdate === undefined && state.installRanAt === undefined && state.flockInstalledAt === undefined && state.run === undefined) return;
    updateSetupState(ctx.p, (s) => {
      const next = { ...s };
      delete next.finishedAt;
      delete next.lastApplyOk;
      delete next.lastUpdate;
      delete next.installRanAt;
      delete next.flockInstalledAt;
      delete next.run;
      return next;
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (lastId) ctx.emit({ event: "log", id: lastId, line: `warn: setup is still recorded as finished: ${message}` });
  }
}
