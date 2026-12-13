#!/usr/bin/env bun
/**
 * Renames a copy of the working tree (product and repo) and runs test suites in
 * it, so a test that pins the product or repo name shows up as a failure. The
 * nightly macOS workflow runs every suite; run it locally to reproduce.
 *
 *   bun scripts/ci/rename-rehearsal.ts --suites unit,apps [--keep] [--name Zinnober] [--repo larkspur]
 *
 * It never pushes, publishes or signs with a real identity.
 */
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { childEnv } from "../../lib/subprocess.ts";
import { WORDMARK, WORDMARK_FILES } from "../brand-guard/wordmarks.ts";

export type SuiteId = "unit" | "apps" | "mods" | "e2e" | "pty" | "ui" | "deck-dom" | "plugins" | "vm" | "swift";

/** The plugin hook tests checks.yml runs from plugins/mattstack. */
const PLUGIN_HOOK_TESTS = [
  "bash hooks/tests/test-pipeline-gate-stop.sh",
  "bash hooks/tests/test-progress-record.sh",
  "bash hooks/tests/test-account-record.sh",
  "sh tests/test-gate-stop-hook.sh",
  "bash hooks/tests/test-agent-effort-guard.sh",
  "bash hooks/tests/test-agent-effort-note.sh",
  "bash hooks/tests/test-superpowers-execution-note.sh",
  "bash hooks/tests/test-disable-model-invocation-reapply.sh",
  "bash tests/test-mcp-tools-reference.sh",
  "sh tests/test-lsp-registration.sh",
  "bash tests/test-work-progress.sh",
];

const PLUGINS = ["mattstack", "human-todos", "fresh-context", "gate-form", "kit-gallery"];

/** Builds dist/rt the way e2e.yml does: compiled, then signed ad hoc. */
const BUILD_RT: string[][] = [
  [
    "bun",
    "build",
    "--compile",
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-dotenv",
    "./cli.ts",
    "--outfile",
    "dist/rt",
    "--define",
    'RT_VERSION="e2e-test"',
  ],
  ["bash", "-c", "codesign --remove-signature dist/rt; codesign --force --sign - --entitlements scripts/entitlements.plist dist/rt"],
];

/** A cache of its own, beside the copy, so a concurrent rehearsal or tray build never shares a partial download. */
const FETCH_DEPS = ["bash", "-c", 'RT_DEPS_CACHE="$PWD/../deps-cache" scripts/fetch-deps.sh arm64'];

/** The workspace packages' dist folders are built at install, before the rename, so a rebuild carries the new name into them. */
export const AFTER_RENAME: string[][] = [["bun", "run", "postinstall"]];

const SELF = "scripts/ci/rename-rehearsal.ts";

/** The split wordmark redrawn to spell `name`, which a person does by hand after a real rename. */
export function redrawWordmark(text: string, name: string): string {
  const half = Math.ceil(name.length / 2);
  return text.replace(WORDMARK, (_m, lead: string, _a, tag: string) => `${lead}${name.slice(0, half)}<${tag}>${name.slice(half)}</${tag}>`);
}

/**
 * Allowlist entries for this script's own lines that the copy's guard still
 * flags: they name the rehearsal's target, which the rename made the brand.
 */
export function selfAllowlist(remaining: { file: string; text: string }[]): string[] {
  return remaining.filter((c) => c.file === SELF).map((c) => `${c.file}:${c.text}`);
}

/** Redraws each wordmark file in `copy` to spell `display`, refusing one that resolves outside the copy. */
export function rewriteWordmarks(copy: string, display: string): void {
  const root = realpathSync(copy);
  for (const file of WORDMARK_FILES) {
    const path = realpathSync(join(copy, file));
    if (!path.startsWith(`${root}/`)) throw new Error(`${file} resolves outside the copy (${path}); the rehearsal rewrites only files inside it`);
    writeFileSync(path, redrawWordmark(readFileSync(path, "utf8"), display));
  }
}

/** The hand steps of a rename, done in the copy: redraw the wordmarks and allowlist the rehearsal's own name. */
function finishRename(copy: string, logs: string): void {
  const display = run(["bun", "scripts/brand.ts", "get", "displayName"], copy);
  if (display.code !== 0) throw new Error(`reading the renamed display name failed: ${display.out}`);
  rewriteWordmarks(copy, display.stdout.trim());
  const guard = run(["bun", "scripts/brand-guard/areas.ts", "--area", "scripts", "--json"], copy);
  writeFileSync(join(logs, "guard.log"), guard.out);
  if (guard.code !== 0) throw new Error(`the guard failed in the copy; see ${join(logs, "guard.log")}`);
  const entries = selfAllowlist((JSON.parse(guard.stdout) as { scripts: { file: string; text: string }[] }).scripts);
  if (entries.length > 0) {
    appendFileSync(join(copy, "scripts/brand-guard/allowlist/scripts.txt"), `# the rename rehearsal's own target name, which its rename made the brand\n${entries.join("\n")}\n`);
  }
}

/** What no step inherits: the GitHub tokens, and deps paths a developer's shell may point at another build. */
const WITHHELD = ["GH_TOKEN", "GITHUB_TOKEN", "RT_DEPS_ROOT", "RT_DEPS_CACHE"];

function stepEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env = childEnv();
  for (const key of WITHHELD) delete env[key];
  return { ...env, ...extra };
}

/** A suite step's time limit: past it the step and its children are killed, so one hang cannot stall the suites after it. */
export const STEP_TIMEOUT_MS = 30 * 60_000;

function duration(ms: number): string {
  return ms >= 60_000 ? `${ms / 60_000}m` : `${ms / 1000}s`;
}

function interrupt(): void {
  process.exit(130);
}

/**
 * Runs one suite step in a process group of its own, appending the command,
 * its output and its result to `log` as it runs, so a step the job's own limit
 * kills still leaves its output behind.
 */
export async function runStep(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  log: string,
  timeoutMs: number = STEP_TIMEOUT_MS,
): Promise<{ code: number | null; timedOut: boolean }> {
  appendFileSync(log, `$ ${argv.join(" ")}\n`);
  const fd = openSync(log, "a");
  let timedOut = false;
  let killGroup: (() => void) | undefined;
  try {
    const proc = Bun.spawn(argv, { cwd, env: stepEnv(env), stdin: "ignore", stdout: fd, stderr: fd, detached: true });
    // The group is detached from the terminal, so an exit mid-step has to stop it from here, before anything removes the copy.
    killGroup = () => {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // the group is already gone
      }
      appendFileSync(log, "\n[interrupted]\n");
    };
    process.prependListener("exit", killGroup);
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // the group is already gone
      }
    }, timeoutMs);
    const code = await proc.exited;
    clearTimeout(timer);
    appendFileSync(log, timedOut ? `\n[timed out after ${duration(timeoutMs)}]\n\n` : `\n[exit ${code}]\n\n`);
    return { code: timedOut ? null : code, timedOut };
  } finally {
    if (killGroup) process.off("exit", killGroup);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    closeSync(fd);
  }
}

/** Builds dist/rt once, for every suite that drives the compiled binary. */
async function buildRt(copy: string, logs: string): Promise<boolean> {
  const log = join(logs, "build-rt.log");
  writeFileSync(log, "");
  for (const argv of BUILD_RT) {
    if ((await runStep(argv, copy, {}, log)).code !== 0) return false;
  }
  return true;
}

export const SUITES: Record<SuiteId, { label: string; steps: string[][]; cwd?: string; env?: Record<string, string>; needsRt?: boolean; tokenStep?: string[] }> = {
  // CI's unit shards pass the same timeout (checks.yml, unit-halves.sh).
  unit: { label: "rt unit", steps: [["bun", "run", "test", "--timeout", "20000"]] },
  apps: { label: "apps", steps: [["scripts/turbo.sh", "test", "--continue", "--output-logs=errors-only"]] },
  mods: { label: "mods", steps: [["bun", "run", "mods:test"]] },
  e2e: { label: "e2e", needsRt: true, steps: [["bash", "-c", 'RT_BINARY="$PWD/dist/rt" bun run test:e2e']] },
  pty: { label: "pty", needsRt: true, steps: [["bash", "-c", 'RT_BINARY="$PWD/dist/rt" bun run test:pty']] },
  ui: { label: "Go UI", steps: [["bun", "run", "ui:test"]] },
  "deck-dom": {
    label: "deck DOM",
    steps: [
      ["bash", "-c", "cd apps/deck && bunx playwright install chromium"],
      ["bun", "run", "--cwd", "apps/deck", "test:dom"],
    ],
  },
  plugins: {
    label: "plugins",
    // checks.yml's plugin-mattstack job sets these for its whole run; no other job does.
    env: { RT_SKIP_SETUP: "1", RT_BATCH: "1" },
    steps: [
      ["bash", "plugins/mattstack/plugin/skills/process-digraphs/test-check-dot.sh"],
      ...PLUGIN_HOOK_TESTS.map((t) => ["bash", "-c", `cd plugins/mattstack && ${t}`]),
      ["bash", "-c", "cd plugins/mattstack && bun test tests/desc-test.spec.ts"],
      ...PLUGINS.map((p) => ["claude", "plugin", "test", `plugins/${p}`]),
    ],
  },
  vm: { label: "VM shell", steps: [["bash", "rt-tray/vm/check-vm-scripts.sh"]] },
  swift: {
    label: "Swift checks",
    // fetch-deps falls back to gh for a public asset; no other step gets the token.
    tokenStep: FETCH_DEPS,
    steps: [FETCH_DEPS, ["swift", "run", "--package-path", "rt-tray", "mattstack-checks"]],
  },
};

function run(argv: string[], cwd: string, env: Record<string, string> = {}): { code: number; out: string; stdout: string } {
  const r = Bun.spawnSync(argv, { cwd, env: stepEnv(env), stdout: "pipe", stderr: "pipe" });
  const stdout = r.stdout.toString();
  return { code: r.exitCode ?? 1, out: stdout + r.stderr.toString(), stdout };
}

function lsZ(argv: string[], cwd: string): string[] | null {
  const r = run(argv, cwd);
  return r.code === 0 ? r.stdout.split("\0").filter(Boolean) : null;
}

/**
 * A commit of `src`'s working tree as git sees it (edits, deletions, untracked
 * files, symlinks and the executable bit, never an ignored file), written
 * through a scratch index so `src`'s own index is left alone.
 */
function snapshot(src: string, scratch: string): string {
  const index = join(scratch, "index");
  const real = run(["git", "rev-parse", "--path-format=absolute", "--git-path", "index"], src);
  // Starting from the real index keeps its stat cache, so only changed files are hashed.
  if (real.code === 0 && existsSync(real.stdout.trim())) copyFileSync(real.stdout.trim(), index);
  try {
    const env = { GIT_INDEX_FILE: index };
    const add = run(["git", "add", "-A"], src, env);
    if (add.code !== 0) throw new Error(`git add -A failed in ${src}: ${add.out}`);
    const tree = run(["git", "write-tree"], src, env);
    if (tree.code !== 0) throw new Error(`git write-tree failed in ${src}: ${tree.out}`);
    const head = run(["git", "rev-parse", "--verify", "--quiet", "HEAD"], src);
    const parent = head.code === 0 ? ["-p", head.stdout.trim()] : [];
    const commit = run(
      ["git", "-c", "user.name=rename rehearsal", "-c", "user.email=rehearsal@localhost", "commit-tree", tree.stdout.trim(), ...parent, "-m", "rename rehearsal snapshot"],
      src,
    );
    if (commit.code !== 0) throw new Error(`git commit-tree failed in ${src}: ${commit.out}`);
    return commit.stdout.trim();
  } finally {
    rmSync(index, { force: true });
  }
}

/** A git repo at `copy` checked out at a snapshot of `src`'s working tree; `scratch` holds the snapshot's index. */
export function prepareCopy(src: string, copy: string, scratch: string): void {
  const sha = snapshot(src, scratch);
  for (const argv of [
    ["git", "clone", "--quiet", "--shared", "--no-checkout", src, copy],
    ["git", "-C", copy, "checkout", "--quiet", "--detach", sha],
  ]) {
    const r = run(argv, src);
    if (r.code !== 0) throw new Error(`${argv.join(" ")} failed: ${r.out}`);
  }
}

export async function rehearse(opts: {
  suites: SuiteId[];
  name: string;
  repo: string;
  keep: boolean;
  src?: string;
}): Promise<{ suite: SuiteId; ok: boolean; log: string }[]> {
  const src = opts.src ?? resolve(import.meta.dir, "../..");
  const base = mkdtempSync(join(tmpdir(), "rehearsal-"));
  const copy = join(base, "tree");
  const logs = join(base, "logs");
  mkdirSync(logs);
  // An interrupt exits the process, which skips the finally below.
  const removeCopy = () => {
    if (!opts.keep) rmSync(copy, { recursive: true, force: true });
  };
  process.on("exit", removeCopy);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    try {
      prepareCopy(src, copy, base);
      const setup: [string, string[]][] = [
        ["install", ["bun", "install", "--frozen-lockfile"]],
        ["rebrand", ["bun", "scripts/rebrand.ts", opts.name, "--repo", opts.repo, "--root", copy]],
        ...AFTER_RENAME.map((argv): [string, string[]] => ["rebuild", argv]),
      ];
      for (const [label, argv] of setup) {
        const log = join(logs, `${label}.log`);
        if ((await runStep(argv, copy, {}, log)).code !== 0) throw new Error(`${label} failed in the copy; see ${log}`);
      }
      finishRename(copy, logs);
    } catch (e) {
      throw new Error(`${(e as Error).message}${opts.keep ? `; copy kept: ${copy}` : ""}`);
    }
    const results: { suite: SuiteId; ok: boolean; log: string }[] = [];
    let rtBuilt: boolean | undefined;
    for (const suite of opts.suites) {
      const { steps, cwd, env, needsRt, tokenStep } = SUITES[suite];
      const token: Record<string, string> = process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {};
      const log = join(logs, `${suite}.log`);
      writeFileSync(log, "");
      if (needsRt) {
        rtBuilt ??= await buildRt(copy, logs);
        if (!rtBuilt) {
          appendFileSync(log, `dist/rt did not build; see ${join(logs, "build-rt.log")}\n`);
          results.push({ suite, ok: false, log });
          continue;
        }
      }
      let ok = true;
      for (const argv of steps) {
        if ((await runStep(argv, join(copy, cwd ?? "."), { ...env, ...(argv === tokenStep ? token : {}) }, log)).code !== 0) ok = false;
      }
      results.push({ suite, ok, log });
    }
    return results;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    process.off("exit", removeCopy);
    removeCopy();
  }
}

export function parseArgs(argv: string[]): { suites: SuiteId[]; name: string; repo: string; keep: boolean } {
  let suites: SuiteId[] = Object.keys(SUITES) as SuiteId[];
  let name = "Zinnober";
  // Shares no letters' run with the name, so a test that reads brand.name where it means brand.repo.name fails.
  let repo = "larkspur";
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keep") keep = true;
    else if (a === "--suites") {
      const list = (argv[++i] ?? "").split(",").filter(Boolean);
      const unknown = list.filter((s) => !(s in SUITES));
      if (unknown.length) throw new Error(`unknown suite: ${unknown.join(", ")} (known: ${Object.keys(SUITES).join(", ")})`);
      if (list.length === 0) throw new Error(`--suites names no suite (known: ${Object.keys(SUITES).join(", ")})`);
      suites = list as SuiteId[];
    } else if (a === "--name" || a === "--repo") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${a} needs a value`);
      if (a === "--name") name = value;
      else repo = value;
    }
    else throw new Error(`unknown argument: ${a}`);
  }
  return { suites, name, repo, keep };
}

if (import.meta.main) {
  const args = parseArgs(Bun.argv.slice(2));
  const results = await rehearse(args);
  for (const r of results) console.log(r.ok ? `${r.suite} ok` : `${r.suite} FAILED ${r.log}`);
  console.log(`logs: ${dirname(results[0]?.log ?? "")}`);
  if (args.keep) console.log(`copy kept: ${join(dirname(dirname(results[0]?.log ?? "")), "tree")}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
