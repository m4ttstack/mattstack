/**
 * The team-pack half of Claude Code plugin management: what the team clone
 * serves, what is installed, and the per-pack sequence that converges one to
 * the other. Lives apart from `steps/plugins.ts` so the daemon and the status
 * validator can both use it without importing a setup step.
 */

import { isAbsolute, join, posix } from "path";
import { resolveTool } from "../deps/resolve.ts";
import { stripJsonc } from "../jsonc.ts";
import { activeTeamFor } from "../team/active-team.ts";
import { FLOOR_REL, readFloor, runnableEngine } from "../engine-floor.ts";
import { packRefs, readRef, refForPath } from "./generated-marketplace.ts";
import { admit, installArgs, PACK_EXEC_TIMEOUT_MS, updateArgs, type Admitted } from "./plugin-calls.ts";
import type { ExecResult, Probes } from "./probes.ts";
import { claudeConfigDirs } from "./tools-install.ts";
import type { Logger } from "pino";
import { orgDirUnder } from "../rt-paths.ts";

export interface ServedPack {
  id: string;
  name: string;
  servedVersion: string | null;
  floor: string | null;
}

/** `error` is non-null only for a marketplace.json that exists and did not parse. */
export interface ServedPacks {
  packs: ServedPack[];
  error: string | null;
}

export interface InstalledPack {
  id: string;
  version: string | null;
  enabled: boolean;
  /** `user`, `project`, `local` or `managed` as Claude Code reports it; absent when the entry carries none. */
  scope?: string;
}

interface MarketplaceEntry {
  name?: unknown;
  source?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The parse boundary: any element missing a string `id` rejects the whole
 * payload, rather than dropping just that element. A schema violation anywhere
 * means the shape cannot be trusted, so the honest answer is "could not be
 * read", not a silently incomplete list. A missing `enabled` or `version` is
 * not such a violation: both are normalized.
 */
export function parsePluginList(stdout: string): InstalledPack[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const entries: InstalledPack[] = [];
  for (const item of parsed) {
    if (!isPlainObject(item) || typeof item.id !== "string") return null;
    entries.push({
      id: item.id,
      version: typeof item.version === "string" ? item.version : null,
      enabled: item.enabled === true,
      ...(typeof item.scope === "string" ? { scope: item.scope } : {}),
    });
  }
  return entries;
}

function teamCloneDir(home: string, slug: string): string {
  return orgDirUnder(home, slug);
}

function parseVersion(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(stripJsonc(raw)) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/** The pack's folder as git names it inside the clone; null for a source git cannot show. */
function sourceRel(source: string): string | null {
  if (isAbsolute(source)) return null;
  const rel = posix.normalize(source).replace(/\/+$/, "");
  if (rel === ".") return "";
  if (rel === ".." || rel.startsWith("../")) return null;
  return rel;
}

type Shown = { kind: "text"; text: string } | { kind: "missing" } | { kind: "unreadable" };

/** git's own wording under LC_ALL=C for a path or ref the commit does not have; any other failure says nothing about the file. */
/** "cannot change to" is a clone that does not exist yet (onboarding plans before the join): no packs, not a fault. */
const NOT_AT_REF = /does not exist in|exists on disk, but not in|invalid object name|cannot change to|not a git repository/;

async function showAt(p: Pick<Probes, "exec">, clone: string, ref: string, path: string): Promise<Shown> {
  const res = await p.exec(["git", "-C", clone, "show", `${ref}:${path}`], { env: { LC_ALL: "C" }, timeoutMs: PACK_EXEC_TIMEOUT_MS });
  if (res.code === 0) return { kind: "text", text: res.stdout };
  return NOT_AT_REF.test(res.stderr) ? { kind: "missing" } : { kind: "unreadable" };
}

/**
 * A null `servedVersion` means rt cannot read a version for that pack (an
 * object-form source, a plugin.json missing or unparsable at the ref, or a
 * manifest or floor git could not read). Callers must treat that as
 * "outside the converge", never as a version mismatch.
 *
 * The org file, each version and each floor are read at the ref Claude
 * installs from through the generated marketplace (packRefs: the data branch,
 * or on a signed org each scope's accepted pin): a working tree ahead of it
 * must not read as an update Claude can never land.
 *
 * `only` unset serves every entry; a name serves that pack alone; null serves
 * none, for a Mac on no team.
 */
export async function readServedPacks(p: Pick<Probes, "readFile" | "home" | "exec">, slug: string, opts: { only?: string | null } = {}): Promise<ServedPacks> {
  const clone = teamCloneDir(p.home, slug);
  const path = join(clone, ".claude-plugin", "marketplace.json");
  // A signed org's packs are read where they install from: each scope's pin, never the tip.
  const refs = packRefs(p, slug);
  const ref = refs.marketplace;
  if (ref === null) return { packs: [], error: null };
  const pluginRef = refForPath(refs);
  const shown = await showAt(p, clone, readRef(refs, ref), ".claude-plugin/marketplace.json");
  if (shown.kind === "missing") return { packs: [], error: null };
  if (shown.kind === "unreadable") return { packs: [], error: `git could not read ${path} on ${ref}` };

  let parsed: { name?: unknown; plugins?: unknown };
  try {
    parsed = JSON.parse(stripJsonc(shown.text)) as { name?: unknown; plugins?: unknown };
  } catch {
    return { packs: [], error: `${path} on ${ref} did not parse` };
  }

  const marketplace = typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : slug;
  const entries = Array.isArray(parsed.plugins) ? (parsed.plugins as MarketplaceEntry[]) : [];
  const wanted = entries.filter(
    (entry): entry is MarketplaceEntry & { name: string } =>
      isPlainObject(entry) && typeof entry.name === "string" && entry.name.length > 0 && (opts.only === undefined || entry.name === opts.only),
  );
  if (wanted.length === 0) return { packs: [], error: null };
  const packs = await Promise.all(
    wanted.map(async (entry): Promise<ServedPack> => {
      const id = `${entry.name}@${marketplace}`;
      const unknown = { id, name: entry.name, servedVersion: null, floor: null };
      const rel = typeof entry.source === "string" ? sourceRel(entry.source) : null;
      if (rel === null) return unknown;
      const at = (file: string): string => (rel === "" ? file : `${rel}/${file}`);
      const packRef = pluginRef(rel);
      if (packRef === null) return unknown;
      const [manifest, floorShown] = await Promise.all([showAt(p, clone, readRef(refs, packRef), at(".claude-plugin/plugin.json")), showAt(p, clone, readRef(refs, packRef), at(FLOOR_REL))]);
      if (manifest.kind === "unreadable" || floorShown.kind === "unreadable") return unknown;
      const floor = readFloor(() => (floorShown.kind === "text" ? floorShown.text : null), `${packRef}:${rel === "" ? "." : rel}`);
      return { id, name: entry.name, servedVersion: parseVersion(manifest.kind === "text" ? manifest.text : null), floor };
    }),
  );
  return { packs, error: null };
}

/** Measured against a real-world pack (1.1 MB, 106 files): install 0.86s, disable 0.40s, uninstall 0.41s. */
export const SETTLE_EXEC_TIMEOUT_MS = 30_000;
/** Three settlement execs. A settlement never starts without this much budget left, so it can never abort part-way and strand a pack installed-and-enabled. */
export const SETTLEMENT_MAX_MS = 3 * SETTLE_EXEC_TIMEOUT_MS;
export { PACK_EXEC_TIMEOUT_MS };
/** 30s fetch + this must stay under commands/team.ts PULL_TIMEOUT_MS (180_000). */
export const CONVERGE_BUDGET_MS = 120_000;

export interface ClaudeRunner {
  run(args: string[], timeoutMs: number): Promise<ExecResult>;
}

export type SettleOutcome =
  | { kind: "installed"; id: string }
  | { kind: "current"; id: string }
  | { kind: "rolledBack"; id: string; detail: string }
  /** `stage` and `code` let plugins.install keep its exact contract wording for a clean install failure. Only these two stages can fail terminally: a failed `disable` becomes a rollback, never a failure of its own. */
  | { kind: "failed"; id: string; detail: string; stage: "install" | "rollback"; code: number; output: string };

/** A child's stderr then stdout, each trimmed, for the log behind a short on-screen failure. */
export function childOutput(res: ExecResult): string {
  return [res.stderr.trim(), res.stdout.trim()].filter((s) => s.length > 0).join("\n");
}

/** Anchored to known "already done" phrasing in stderr only: an unanchored match over stdout+stderr would let a genuinely failing call (whose output merely mentions the word "already" in passing) read as success. */
export function isAlready(res: ExecResult): boolean {
  return /already (installed|added|exists)/i.test(res.stderr);
}

/** Enabling a plugin that is already on exits 1 with "is already enabled" on stderr (claude 2.1.284). */
export function isAlreadyEnabled(res: ExecResult): boolean {
  return /already enabled/i.test(res.stderr);
}

export function isUnknownSubcommand(res: { stdout: string; stderr: string }): boolean {
  return /unknown (sub)?command/i.test(`${res.stdout}\n${res.stderr}`);
}

/** Claude's own first line of output, so a failed row says what claude said rather than just its exit code. */
export function claudeMessage(res: ExecResult, fallback: string): string {
  const line = `${res.stderr}\n${res.stdout}`
    .split("\n")
    .map((l) => l.replace(/^[\s✘✖×]+/, "").trim())
    .find((l) => l.length > 0);
  return line ?? fallback;
}

/** Best-effort: an older claude without the subcommand counts as ok, since it must never fail an otherwise-good install. */
export async function enablePack(runner: ClaudeRunner, id: string, timeoutMs: number): Promise<{ ok: boolean; detail: string | null }> {
  const res = await runner.run(["plugin", "enable", id], timeoutMs);
  if (res.code === 0 || isAlready(res) || isAlreadyEnabled(res) || isUnknownSubcommand(res)) return { ok: true, detail: null };
  return { ok: false, detail: claudeMessage(res, `exited ${res.code}`) };
}

function isAlreadyDisabled(res: ExecResult): boolean {
  return /already disabled/i.test(res.stderr);
}

/** `claude plugin uninstall` on an absent pack says "not found in installed plugins", which this matches. */
function isAlreadyGone(res: ExecResult): boolean {
  return /not installed|not found/i.test(`${res.stdout}\n${res.stderr}`);
}

/**
 * Installs a pack and, for a team-authored one, settles its enable state by
 * undoing the install rather than leaving the pack enabled. A trusted pack, or
 * the active team's own pack (`keepEnabled`), is installed and handed straight
 * back; its enable belongs to the caller. The invariant every branch preserves:
 * on return the pack is installed-and-settled or not installed, never
 * installed-and-enabled for any other team-authored pack.
 */
export async function settlePack(
  runner: ClaudeRunner,
  id: string,
  admitted: Admitted,
  opts: { teamAuthored: boolean; keepEnabled?: boolean; timeoutMs?: number },
): Promise<SettleOutcome> {
  // SETTLE_EXEC_TIMEOUT_MS is the converge budget's arithmetic, not a property
  // of the sequence: a caller with no budget of its own passes its own timeout.
  const timeoutMs = opts.timeoutMs ?? SETTLE_EXEC_TIMEOUT_MS;
  const install = await runner.run(installArgs(admitted, id), timeoutMs);

  if (install.code !== 0) {
    // A pack that already exists appeared underneath this run, so rt did not
    // install it and does not get to change its enablement. Today's claude
    // never reaches here: install on an installed plugin exits 0 and re-enables
    // it, so nothing above may rely on this branch to protect a present pack.
    if (isAlready(install)) return { kind: "current", id };
    // SIGKILL can land after the install wrote its records, so a timeout cannot
    // be read as "nothing happened"; undo it before reporting failure.
    if (install.code === 124) {
      const undo = await runner.run(["plugin", "uninstall", id], timeoutMs);
      const detail = `install timed out; rollback ${undo.code === 0 || isAlreadyGone(undo) ? "ok" : `failed: ${undo.stderr.trim()}`}`;
      return { kind: "failed", id, detail, stage: "install", code: install.code, output: childOutput(install) };
    }
    return { kind: "failed", id, detail: install.stderr.trim() || `install exited ${install.code}`, stage: "install", code: install.code, output: childOutput(install) };
  }

  // A trusted plugin or the active team's pack is installed and handed back.
  // Enabling it is the caller's job, so every enable rule (and its logging)
  // lives in one place; for any other team pack this function is "install a
  // pack and make sure it is not left enabled".
  if (!opts.teamAuthored || opts.keepEnabled) return { kind: "installed", id };

  const disable = await runner.run(["plugin", "disable", id], timeoutMs);
  if (disable.code === 0 || isAlreadyDisabled(disable)) return { kind: "installed", id };

  const undo = await runner.run(["plugin", "uninstall", id], timeoutMs);
  const why = disable.stderr.trim() || `disable exited ${disable.code}`;
  if (undo.code === 0 || isAlreadyGone(undo)) return { kind: "rolledBack", id, detail: why };
  return { kind: "failed", id, detail: `${why}; rollback failed: ${undo.stderr.trim()}`, stage: "rollback", code: undo.code, output: childOutput(undo) };
}

export interface ConvergeResult {
  updated: { id: string; to: string | null }[];
  installed: string[];
  /** Installed, then disable failed, so the install was undone. */
  rolledBack: { id: string; detail: string }[];
  current: string[];
  skipped: { id: string; reason: string }[];
  failed: { id: string; detail: string }[];
  /** Served above this Mac's engine: an installed pack keeps its version, an absent one stays absent. */
  held: { id: string; to: string | null; floor: string; engine: string | null }[];
}

function emptyResult(): ConvergeResult {
  return { updated: [], installed: [], rolledBack: [], current: [], skipped: [], failed: [], held: [] };
}

export function isNotFound(res: ExecResult): boolean {
  return /not found|not installed/i.test(res.stderr);
}

/**
 * Brings the Claude plugin cache in line with what the team clone serves.
 * Never installs a pack whose served version it cannot read: that version is
 * the only evidence the pack is a local directory copy, which is what the
 * settlement's timeouts were measured against. Every pack the org serves that
 * a config dir already has is updated, whichever team it belongs to; only the
 * active team's pack is installed when absent, and turned on when it is. A Mac
 * on no team installs none.
 */
export async function convergePackCache(
  p: Probes,
  slug: string,
  log: Logger,
  opts: { now?: () => number; activeTeam?: () => string | null; engine?: () => string | null } = {},
): Promise<ConvergeResult> {
  const now = opts.now ?? Date.now;
  const result = emptyResult();
  const engine = (opts.engine ?? runnableEngine)();

  const claude = resolveTool(p, "claude");
  if (!claude.exec) {
    result.skipped.push({ id: "*", reason: "claude not found" });
    return result;
  }

  const team = (opts.activeTeam ?? (() => activeTeamFor(p, slug).team))();
  const servedPacks = await readServedPacks(p, slug);
  if (servedPacks.error) {
    result.failed.push({ id: "*", detail: servedPacks.error });
    return result;
  }
  if (servedPacks.packs.length === 0) return result;

  const deadline = now() + CONVERGE_BUDGET_MS;
  // Every exec is capped by what is left, not by PACK_EXEC_TIMEOUT_MS alone: a
  // call started with milliseconds of budget left would otherwise run the full
  // 60s and carry the round trip past commands/team.ts's client timeout.
  const budgetLeft = (): number => Math.max(0, deadline - now());

  for (const dir of claudeConfigDirs(p, [])) {
    const before = { updated: result.updated.length, installed: result.installed.length, rolledBack: result.rolledBack.length };
    const env = { CLAUDE_CONFIG_DIR: dir };
    const runner: ClaudeRunner = {
      run: (args, timeoutMs) => p.exec([...claude.exec!, ...args], { env, timeoutMs }),
    };

    const listBudget = budgetLeft();
    if (listBudget === 0) {
      for (const pack of servedPacks.packs) result.skipped.push({ id: pack.id, reason: "converge budget exhausted" });
      continue;
    }

    const listed = await runner.run(["plugin", "list", "--json"], Math.min(PACK_EXEC_TIMEOUT_MS, listBudget));
    const installed = listed.code === 0 ? parsePluginList(listed.stdout) : null;
    if (!installed) {
      const detail = listed.code === 0 ? "claude plugin list --json could not be read" : `claude plugin list exited ${listed.code}`;
      for (const pack of servedPacks.packs) result.failed.push({ id: pack.id, detail });
      continue;
    }
    const byId = new Map(installed.map((entry) => [entry.id, entry]));

    for (const pack of servedPacks.packs) {
      const entry = byId.get(pack.id);
      if (!entry && pack.name !== team) continue;
      if (pack.servedVersion === null) {
        result.skipped.push({ id: pack.id, reason: "version unknown" });
        continue;
      }
      if (entry && entry.version === null) {
        result.skipped.push({ id: pack.id, reason: "version unknown" });
        continue;
      }
      if (entry && entry.version === pack.servedVersion) {
        result.current.push(pack.id);
        continue;
      }
      const admission = admit(pack.floor, engine);
      if (!admission.ok) {
        if (!result.held.some((h) => h.id === pack.id)) result.held.push({ id: pack.id, to: pack.servedVersion, floor: admission.floor, engine });
        continue;
      }
      const updateBudget = budgetLeft();
      if (updateBudget === 0) {
        result.skipped.push({ id: pack.id, reason: "converge budget exhausted" });
        continue;
      }

      const updated = await runner.run(updateArgs(admission, pack.id, ["-y"]), Math.min(PACK_EXEC_TIMEOUT_MS, updateBudget));
      if (updated.code === 0) {
        result.updated.push({ id: pack.id, to: pack.servedVersion });
        continue;
      }
      // A listing entry is proof the pack is present, which outranks any
      // absence wording `update` produced: `install` on a present pack exits 0
      // and re-enables it, so a spurious match here would revert a member's
      // deliberate enable. Only a pack the listing never carried may settle.
      if (entry || !isNotFound(updated)) {
        result.failed.push({ id: pack.id, detail: updated.stderr.trim() || `update exited ${updated.code}` });
        continue;
      }

      // The settlement is atomic against the budget: start it only with room
      // for all three of its calls, so it can never stop after the install.
      if (deadline - now() < SETTLEMENT_MAX_MS) {
        result.skipped.push({ id: pack.id, reason: "settlement did not fit the remaining budget" });
        continue;
      }

      const outcome = await settlePack(runner, pack.id, admission, { teamAuthored: true, keepEnabled: true });
      if (outcome.kind === "installed") {
        result.installed.push(outcome.id);
        const enabled = await enablePack(runner, outcome.id, SETTLE_EXEC_TIMEOUT_MS);
        if (!enabled.ok) log.warn({ slug, id: outcome.id, configDir: dir, detail: enabled.detail }, "pack enable failed");
      }
      else if (outcome.kind === "current") result.current.push(outcome.id);
      else if (outcome.kind === "rolledBack") result.rolledBack.push({ id: outcome.id, detail: outcome.detail });
      else result.failed.push({ id: outcome.id, detail: outcome.detail });
    }

    // Per dir, with that dir's own deltas: the config dir is the point of this
    // line. The daemon's env is launchd's, not the shell's, so which dir it
    // acted on is the only way to compare it with the dir the CLI manages.
    // Silent when nothing moved: a converging pull that changed nothing is not an event.
    const moved = result.updated.length - before.updated + result.installed.length - before.installed + result.rolledBack.length - before.rolledBack;
    if (moved > 0) {
      log.info(
        {
          slug,
          configDir: dir,
          updated: result.updated.length - before.updated,
          installed: result.installed.length - before.installed,
          rolledBack: result.rolledBack.length - before.rolledBack,
        },
        "pack cache converged",
      );
    }
  }

  // Outside the per-dir loop: the result accumulates, so warning inside it would
  // re-warn earlier dirs' entries on every iteration.
  for (const entry of result.rolledBack) log.warn({ slug, id: entry.id, detail: entry.detail }, "pack install rolled back");
  for (const entry of result.failed) log.warn({ slug, id: entry.id, detail: entry.detail }, "pack converge failed");

  return result;
}
