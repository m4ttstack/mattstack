/**
 * rt skills init [--repo <path>] [--team <name>] [--zone <org>] [--extends <base>] [--json]
 *
 * Scaffolds a zero-fill team pack named after its team folder (roster
 * `work` only, every domain prop unbound), adds the repo to the team's claim,
 * materializes, compiles, checks, and installs the pack plugin on this
 * machine, then commits the new pack with its marketplace entry and pushes
 * the org clone. Never changes a pack that has compiled output.
 */
import { execFileSync } from "child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { randomUUID } from "crypto";
import { homedir } from "os";
import { dirname, resolve } from "path";
import { activeTeam, readOrgRoles } from "../packages/rt-client/src/settings/active-team.ts";
import { currentOrg } from "../lib/settings/stores.ts";
import { readForgeUsername } from "../packages/rt-client/src/settings/team-local-read.ts";
import { roleOf, writeRefusalFor } from "../packages/rt-client/src/settings/org-roles.ts";
import { resolveClaudeBin } from "../lib/claude-bin.ts";
import type { CommandContext } from "../lib/command-tree.ts";
import { updateRepoIndexAsync, type IndexHealResult } from "../lib/repo-index.ts";
import { deriveRepoIdentity, serializeIdentity } from "../lib/settings/identity.ts";
import { envelope } from "../lib/setup/contract.ts";
import { failureFor, logFailureDetail, UserActionableError, userErrorPayload } from "../lib/errors.ts";
import { createRealProbes } from "../lib/setup/probes.ts";
import { writeGeneratedMarketplace } from "../lib/setup/generated-marketplace.ts";
import { materializeSkills, packVerdict, type MaterializeSkillsResult } from "../lib/setup/skills-materialize.ts";
import { createTeam } from "../lib/team/create.ts";
import { packShareBlocks, rememberPackShare, sharePack } from "../lib/team/share-pack.ts";
import { setSetting } from "../lib/settings/write.ts";
import { initPack, NEEDS_YOU_REFUSALS, POLICY_REFUSALS, type InitDeps, type InitOutcome, type InitRemedy } from "../lib/skills/init.ts";
import { loadStepSource, resolvePluginRoots } from "../lib/skills/sources.ts";
import { readFloor } from "../lib/engine-floor.ts";
import { textInput } from "../lib/ui/prompts.ts";
import * as ui from "../lib/ui/out.ts";
import type { Block, Segment } from "../lib/ui/protocol.ts";
import { checkFailures, checkPack, compilePackAll, type CheckPayload } from "./skills.ts";
import { formatDiagnostic } from "../lib/skills/blocks/diagnostics.ts";
import { claudeMissingBlocks } from "./skills-sync.ts";
import { childEnv } from "../lib/subprocess.ts";

export type InitArgs = { repo: string; repoGiven: boolean; zone: string | null; team: string | null; extendsBase: string | null; json: boolean };

/** The --json error for a failed init. A post-write failure carries its remedy, so a skill knows whether the pack folder is the run's own to delete. */
export function initJsonError(out: Extract<InitOutcome, { ok: false }>): UserActionableError {
  if (out.refused) {
    return new UserActionableError(out.code, [out.detail, out.why, out.next ? `Run ${out.next}` : undefined].filter(Boolean).join(". "), { refused: true, ...(out.wrote ? { wrote: out.wrote } : {}), ...(out.then ? { then: out.then } : {}) });
  }
  return new UserActionableError(out.code, out.detail, { refused: false, wrote: out.wrote, ...(out.remedy ? { remedy: out.remedy } : {}) });
}

/** The steps writeInitFile takes after it creates its temp file, swappable so a test can fail one. */
export type InitWriteOps = { write: (fd: number, text: string) => void; rename: (from: string, to: string) => void };
const INIT_WRITE_OPS: InitWriteOps = { write: (fd, text) => writeFileSync(fd, text), rename: renameSync };

/**
 * Writes through a temp file in the same folder and renames it over the target, so a failed write never leaves a truncated file.
 * The temp name is random and opened exclusively, and only a temp this call created is removed.
 */
export function writeInitFile(path: string, text: string, ops: InitWriteOps = INIT_WRITE_OPS): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx");
  try {
    try {
      ops.write(fd, text);
    } finally {
      closeSync(fd);
    }
    ops.rename(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export function parseInitArgs(args: string[]): InitArgs {
  const out: InitArgs = { repo: process.cwd(), repoGiven: false, zone: null, team: null, extendsBase: null, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (flag: string): string => {
      const v = args[++i];
      if (!v || v.startsWith("--")) throw new UserActionableError("usage", `${flag} needs a value`);
      return v;
    };
    switch (a) {
      case "--repo": out.repo = resolve(value(a)); out.repoGiven = true; break;
      case "--team": out.team = value(a); break;
      case "--zone": out.zone = value(a); break;
      case "--extends": out.extendsBase = value(a); break;
      case "--json": out.json = true; break;
      default: throw new UserActionableError("usage", `unrecognized argument "${a}"`);
    }
  }
  return out;
}

export function initOutcomeBlocks(o: Extract<InitOutcome, { ok: true }>): Block[] {
  return [
    ui.line("done", `Created the ${o.pack.name} pack`, o.pack.dir),
    ui.kv("Zone", o.pack.zone),
    ui.kv("Marketplace", o.pack.marketplace),
    ui.kv("Installed", `${o.installed.plugin} ${o.installed.version}`),
    ui.kv("Repo bindings", o.repo.manifest),
    ...packShareBlocks(o.pack.name, o.published),
    ui.callout("next", ["Run ", ui.cmd("/reload-plugins"), " in your Claude session, then try ", ui.cmd(o.tryNext)]),
  ];
}

export function initRefusalBlocks(o: Extract<InitOutcome, { ok: false; refused: true }>): Block[] {
  return [
    ui.line(NEEDS_YOU_REFUSALS.has(o.code) ? "needs-you" : "refused", o.detail),
    ...(o.why ? [ui.callout("why", o.why)] : []),
    ...(o.next ? [ui.callout("next", ui.cmd(o.next))] : []),
    ...(o.then && o.then.length > 0 ? [ui.callout("note", ["After that, run ", ...commandChain(o.then)])] : []),
    ...(o.wrote && o.wrote.length > 0 ? [ui.verbatim(o.wrote, o.code === "params-missing" ? "fill these in" : "written")] : []),
  ];
}

function remedyCell(r: InitRemedy): Array<string | Segment> {
  const commands = r.commands.flatMap((c, i) => (i === 0 ? [ui.cmd(c)] : [", then ", ui.cmd(c)]));
  return [r.folder ? "Delete the pack folder it started, then run " : "Run ", ...commands];
}

function commandChain(commands: string[]): Array<string | Segment> {
  return commands.flatMap((c, i) => (i === 0 ? [ui.cmd(c)] : [", then ", ui.cmd(c)]));
}

export function initFailure(o: Extract<InitOutcome, { ok: false }>): ui.FailureInput {
  if (o.refused) return { title: o.detail, ...(o.why ? { why: o.why } : {}), ...(o.next ? { next: ui.cmd(o.next) } : {}) };
  if (o.code === "compile-failed") {
    return {
      title: "The new pack did not compile",
      ...(o.why ? { why: o.why } : {}),
      next: o.next ? ui.cmd(o.next) : o.remedy ? remedyCell(o.remedy) : ["Fix it, then run ", ui.cmd("rt skills compile"), " and ", ui.cmd("rt skills check")],
    };
  }
  if (o.code === "hand-skill-failed") {
    return {
      title: "Hand-written skills in the new pack have problems a recompile cannot fix",
      next: ["Fix each file, then run ", ...commandChain(o.remedy?.commands ?? ["rt skills check"])],
    };
  }
  if (o.code === "pointer-failed") {
    return {
      title: "Compiled skills in the new pack have pointers that lead nowhere",
      why: "A recompile cannot fix them: they come from the pack's source files.",
      next: ["Fix them in the pack's source files, then run ", ...commandChain(o.remedy?.commands ?? ["rt skills compile", "rt skills check"])],
    };
  }
  const [title = o.detail, ...rest] = o.detail.split("\n");
  const details = [...rest, ...(o.remedy?.folder ? [`Pack folder: ${o.remedy.folder}`] : [])];
  return {
    title,
    ...(o.why ? { why: o.why } : {}),
    next: o.next ? ui.cmd(o.next) : (o.remedy ? remedyCell(o.remedy) : ["Fix it, then run ", ui.cmd("rt skills compile"), " and ", ui.cmd("rt skills check")]),
    ...(details.length > 0 ? { details: details.join("\n") } : {}),
  };
}

export function initFailureAfter(o: Extract<InitOutcome, { ok: false }>): Block[] {
  if (o.refused) return [];
  if (o.code === "hand-skill-failed") return [ui.verbatim(o.detail.split("\n"), "hand-written skill problems")];
  if (o.code === "pointer-failed") return [ui.verbatim(o.detail.split("\n"), "compiled skills, pointers")];
  if (o.code !== "compile-failed") return o.wrote.length > 0 ? [ui.verbatim(o.wrote, "written so far")] : [];
  const lines = [...o.detail.split("\n"), ...(o.remedy?.folder ? [`Pack folder: ${o.remedy.folder}`] : []), ...(o.wrote.length > 0 ? ["Written so far:", ...o.wrote] : [])];
  return [ui.verbatim(lines, "what did not compile")];
}

/** What init's check step reads from a check: what fails apart from drift rides beside it, so init refuses on it. */
export function initCheckOf(
  payload: Pick<CheckPayload, "drift" | "skillPaths" | "skillFrontmatter" | "sourcePointerErrors">,
): { drift: boolean; handErrors: string[]; pointerErrors: string[] } {
  // A pointer conflict always comes with drift, which init refuses on first.
  const { handSkills, pointers } = checkFailures(payload);
  return { drift: payload.drift, handErrors: handSkills.map(formatDiagnostic), pointerErrors: pointers.map(formatDiagnostic) };
}

export function initMaterializeVerdict(r: MaterializeSkillsResult, pack: string): { ok: boolean; detail: string; warnings: string[]; pruneWarnings: string[] } {
  if (r.skipped) return { ok: false, detail: r.reason, warnings: [], pruneWarnings: [] };
  const row = r.repos[0];
  if (!row) return { ok: false, detail: "no bindings file was written", warnings: [], pruneWarnings: [] };
  const pruneWarnings = row.pruneWarnings ?? [];
  const { written, failures, warnings } = packVerdict([row], pack);
  if (failures.length > 0) return { ok: false, detail: failures.join("; "), warnings, pruneWarnings };
  return { ok: written > 0, detail: row.detail, warnings, pruneWarnings };
}

export function repoListFailure(dir: string, indexed: Omit<Extract<IndexHealResult, { ok: false }>, "ok">): UserActionableError {
  return new UserActionableError("locate-failed", "rt could not add this repo to its list", {}, {
    why: indexed.why ?? indexed.error,
    ...(indexed.next ? { next: indexed.next } : {}),
    log: `${dir}: ${indexed.error}`,
  });
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function realDeps(opts: { json: boolean }): InitDeps {
  const p = createRealProbes();
  const claudeBin = resolveClaudeBin();
  const run = async (cmd: string, args: string[]) => {
    const proc = Bun.spawn([cmd, ...args], { env: childEnv(), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, stdout, stderr };
  };
  return {
    fs: {
      exists: (path) => existsSync(path),
      readFile: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
      writeFile: writeInitFile,
      mkdirp: (path) => mkdirSync(path, { recursive: true }),
      readDir: (path) => (existsSync(path) ? readdirSync(path) : []),
    },
    home: homedir(),
    gitRemote: async (dir) => {
      try {
        execFileSync("git", ["-C", dir, "rev-parse", "--git-dir"], { stdio: "pipe" });
      } catch {
        return { kind: "not-a-repo" };
      }
      try {
        const url = execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
        if (url) return { kind: "ok", url };
      } catch {
        // origin is unset or has no URL; fall through to the first remote.
      }
      let firstRemote: string | null = null;
      try {
        const remotes = execFileSync("git", ["-C", dir, "remote"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        firstRemote = remotes[0] ?? null;
      } catch {
        return { kind: "no-remote" };
      }
      if (!firstRemote) return { kind: "no-remote" };
      try {
        const url = execFileSync("git", ["-C", dir, "remote", "get-url", firstRemote], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
        return url ? { kind: "ok", url } : { kind: "no-remote" };
      } catch {
        return { kind: "no-remote" };
      }
    },
    isTTY: Boolean(process.stdin.isTTY) && !opts.json && !process.env.RT_BATCH,
    activeTeam: () => activeTeam().team,
    currentOrg: () => currentOrg(),
    mayWrite: (zone, relPath) => {
      const roles = readOrgRoles(zone.org);
      return writeRefusalFor(roleOf(readForgeUsername(zone.org), roles), roles, relPath);
    },
    promptZone: async () => ({
      name: await textInput({ message: "Org name (a new org will be created)", stderr: true }),
      remote: await textInput({ message: "Empty git remote URL for the org", stderr: true }),
    }),
    createZone: async (name, remote) => {
      const r = await createTeam(p, { name, remote, others: false });
      return { slug: r.slug, team: r.team, dir: r.dir };
    },
    declareClaim: (zone, projects) => setSetting("board.projects", projects, "team", { team: zone.team }),
    engineDescription: (engine) => {
      try {
        return loadStepSource(engine, resolvePluginRoots()).description;
      } catch {
        return null;
      }
    },
    engineFloor: () => {
      try {
        const dir = resolvePluginRoots().byName.mattstack?.dir;
        return dir ? readFloor((path) => (existsSync(path) ? readFileSync(path, "utf8") : null), dir) : null;
      } catch {
        return null;
      }
    },
    claude: claudeBin ? (args) => run(claudeBin, args) : null,
    registerRepo: async (dir) => {
      const identity = serializeIdentity(await deriveRepoIdentity(dir));
      const indexed = await updateRepoIndexAsync(identity, dir);
      if (!indexed.ok) throw repoListFailure(dir, indexed);
      return identity;
    },
    materialize: async (repoName, pack) => {
      const { ok, detail, warnings, pruneWarnings } = initMaterializeVerdict(await materializeSkills(p, { repo: repoName }), pack);
      for (const w of warnings) ui.note(ui.line("warn", "Another pack did not materialize", w));
      for (const w of pruneWarnings) ui.note(ui.line("warn", w));
      return { ok, detail };
    },
    // compilePackAll and checkPack resolve outside withCleanErrors, so a usage error from
    // pack resolution would escape as an uncaught throw and lose the `wrote` list.
    compile: async (packDir, manifest) => {
      try {
        return await compilePackAll({ packDir, manifest });
      } catch (err) {
        return { ok: false, errors: [message(err)] };
      }
    },
    check: async (packDir, manifest) => {
      try {
        return initCheckOf(await checkPack({ packDir, manifest }));
      } catch (err) {
        ui.note(ui.line("warn", "The check could not run", message(err)));
        return { drift: true };
      }
    },
    sharePack: (zone, paths) => sharePack(p, zone.org, zone.team, paths),
    rememberShare: (zone, paths) => rememberPackShare(p, zone.org, zone.team, paths),
    writeMarketplace: (zone) => writeGeneratedMarketplace(p, zone.org),
  };
}

export async function skillsInit(args: string[], _ctx: CommandContext = {}, deps?: InitDeps): Promise<void> {
  let parsed: InitArgs;
  try {
    parsed = parseInitArgs(args);
  } catch (err) {
    if (err instanceof UserActionableError) {
      if (args.includes("--json")) ui.json(envelope({ error: { code: "usage", message: err.message } }));
      else ui.fail({ title: err.message });
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  const resolvedDeps = deps ?? realDeps({ json: parsed.json });
  let out: InitOutcome;
  try {
    out = await initPack({ repoDir: parsed.repo, repoFlag: parsed.repoGiven ? parsed.repo : null, zone: parsed.zone, team: parsed.team, extendsBase: parsed.extendsBase }, resolvedDeps);
  } catch (err) {
    // A dep the pre-attempt setup calls directly (promptZone, createZone) can throw a
    // UserActionableError before initPack's own post-write attempt() wrapper is reached;
    // that must still refuse cleanly rather than crash to a bare stack.
    if (err instanceof UserActionableError) {
      if (parsed.json) {
        ui.json(userErrorPayload(new UserActionableError(err.code, err.message, { ...err.extra, refused: true })));
      } else if (err.code === "org-layout-waiting") {
        ui.note(ui.line("refused", err.message));
      } else {
        logFailureDetail(err);
        ui.fail(failureFor(err));
      }
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (parsed.json) {
    if (out.ok) ui.json(envelope(out));
    else ui.json(userErrorPayload(initJsonError(out)));
  } else if (out.ok) {
    ui.print(...initOutcomeBlocks(out));
  } else if (out.code === "claude-missing") {
    ui.note(...claudeMissingBlocks());
  } else if (out.refused && (POLICY_REFUSALS.has(out.code) || NEEDS_YOU_REFUSALS.has(out.code))) {
    ui.note(...initRefusalBlocks(out));
  } else {
    ui.fail(initFailure(out), ...initFailureAfter(out));
  }
  if (!out.ok) process.exitCode = out.refused ? 2 : 1;
}
