/**
 * Decides what the unit shards and the path-gated jobs run for one CI event
 * and prints the answer for checks.yml and e2e.yml (docs/ci.md has the
 * table). Usage:
 *   bun scripts/ci/test-scope.ts             writes mode=, dirs=, always=, plugins=, macos=, go=, deck=, tray=, e2e=, glitter=, website= to $GITHUB_OUTPUT
 *   bun scripts/ci/test-scope.ts --explain   prints the decision and its reason only
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "fs";
import { spawnSync } from "child_process";
import { basename, dirname, extname, join, relative, resolve } from "path";

export const ROOT = resolve(import.meta.dirname, "..", "..");

export type Mode = "full" | "changed" | "skip";
// extra: tests a changed run adds by path, because --changed cannot select
// them from the diff (a snapshot's own test, the tests reading a changed
// non-TypeScript file).
export type Decision = { mode: Mode; reason: string; extra?: string[] };
// tests and graph (collectSources) resolve a reader that is not itself a
// test to the tests importing it; without them such a reader forces full.
export type ScopeInput = {
  event: string;
  changed: string[];
  sources: Map<string, string>;
  preloadImports: Set<string>;
  tests?: string[];
  graph?: Map<string, string[]>;
  // Every tracked file, so a source's bare name is known to be unique or not.
  tracked?: Set<string>;
};

const PRELOAD = "test-setup.ts";

// A leading "./" scopes bun test's substring filter to that directory (a bare
// name matches anywhere in the tree), so unitDirs returns the tokens as
// written in the script, "./" included: the CI dirs= output line needs them
// verbatim. Anything that walks the filesystem strips the prefix itself via
// unitDirPath below.
export function unitDirs(pkg: { scripts: Record<string, string> } = readPackage()): string[] {
  const script = pkg.scripts.test ?? "";
  const dirs = /^bun test ([\w./][\w./-]*(?: [\w./][\w./-]*)*)$/.exec(script)?.[1]?.trim();
  if (!dirs) throw new Error(`package.json test script is not a bare bun test run over directories: ${script}`);
  return dirs.split(/\s+/);
}

function unitDirPath(dir: string): string {
  return join(ROOT, dir.replace(/^\.\//, ""));
}

export function alwaysRun(): string[] {
  const files = unitDirs().flatMap((dir) => testFiles(unitDirPath(dir)));
  return files.filter((f) => /^no-.*\.test\.tsx?$/.test(basename(f))).sort();
}

// The always= GITHUB_OUTPUT line: "./" prefixed for the same reason as
// unitDirs, a bare path there is a substring filter over the whole tree.
export function alwaysRunPaths(): string[] {
  return alwaysRun().map((f) => `./${f}`);
}

function readPackage() {
  return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
}

function isDocs(f: string): boolean {
  return f.startsWith("docs/") || (/\.mdx?$/.test(f) && !f.startsWith("skills/"));
}

// The docs site's own tree. The unit tests that read it are no-* guards,
// which the guards job runs on every PR the shards skip, and static's
// docs:check covers the generated reference, so no source is checked
// against it: a test that names a page as data (docs-impact.test.ts) would
// otherwise send every page edit through the full suite.
function isWebsiteTree(f: string): boolean {
  return f.startsWith("sites/docs/");
}

function isProse(f: string): boolean {
  return isDocs(f) || isWebsiteTree(f);
}

const CHECKS_WORKFLOW = ".github/workflows/checks.yml";
const E2E_WORKFLOW = ".github/workflows/e2e.yml";
const SCOPE_SCRIPT = "scripts/ci/test-scope.ts";
const TRAY_COMPILE_SCRIPT = "scripts/ci/tray-compile.sh";

function isOtherCiConfig(f: string): boolean {
  return f.startsWith(".github/") && f !== CHECKS_WORKFLOW;
}

// The tray's tree outside the two directories the unit suite runs.
function isTrayTree(f: string): boolean {
  return f.startsWith("rt-tray/") && !f.startsWith("rt-tray/Tests/stub-rt/") && !f.startsWith("rt-tray/vm/run/helpers/");
}

// Repo metadata no test runs: what git and editors read.
const META_FILES = new Set([".gitignore", ".gitattributes", ".editorconfig", "LICENSE"]);

// Names common enough that a quoted basename is more often a fixture's
// own file than a read of this one.
const GENERIC_NAMES = new Set(["README.md", "index.md", "index.mdx", "CHANGELOG.md", "package.json"]);

function snapshotTest(f: string): string | undefined {
  const m = /^(.*\/)?__snapshots__\/(.+\.test\.tsx?)\.snap$/.exec(f);
  return m ? `${m[1] ?? ""}${m[2]}` : undefined;
}

function isFixture(f: string): boolean {
  return /(^|\/)(fixtures|__fixtures__)\//.test(f);
}

const APPS_PACKAGES = ["gate-kit", "server", "tokens", "tokyo", "tui-kit", "ui", "glance-react", "typescript-config"];
const APPS_ROOT_FILES = new Set([
  "turbo.json",
  "eslint.config.mjs",
  ".prettierrc",
  ".prettierignore",
  "tsconfig.tools.json",
  "vitest.config.ts",
  "scripts/turbo.sh",
  "scripts/set-platform-version.ts",
]);

// The apps' trees run under turbo in `static`; the unit shards never read
// them. Safe to skip only because //#turbo:test (scripts/turbo.sh, run every
// static) covers the rt tests that read apps/packages content
// (scripts/__tests__/turbo-inputs.test.ts, turbo-graph.test.ts, and the
// apps/*/skills guard in lib/__tests__/deps-lock-live.test.ts) -- without
// that root task, an apps-only PR would bypass the guards written for it.
function isAppsTree(f: string): boolean {
  return (
    f.startsWith("apps/") ||
    f.startsWith("sites/home/") ||
    APPS_PACKAGES.some((p) => f.startsWith(`packages/${p}/`)) ||
    f.startsWith("docs/apps/") ||
    f.startsWith("stories/") ||
    f.startsWith(".storybook/") ||
    f.startsWith("probe/") ||
    f.startsWith("docs/glance/") ||
    APPS_ROOT_FILES.has(f)
  );
}

// Imported plugins build and test in their own checks.yml jobs, keyed on
// the plugins= output; the unit shards run only for an rt test that reads
// a plugin file by repo path.
export function isPluginTree(f: string): boolean {
  return /^plugins\/[^/]+\//.test(f);
}

// Mods build into plugins/<name> (scripts/mods/build.ts); their tests run in
// static (mods:test) and in the plugin jobs, never in the unit shards.
export function isModTree(f: string): boolean {
  return f.startsWith("mods/") || f.startsWith("packages/mod-kit/");
}

const MOD_FIXTURE = "packages/mod-kit/test/fixture-mod/";
const BUILD_TEST = "scripts/mods/__tests__/build-lib.test.ts";

// A kit change can alter every built mod, so it names each plugin that has a
// mods/<name>/.
export function pluginDirs(changed: string[], root: string = ROOT): string[] {
  const out = new Set<string>();
  for (const f of changed) {
    const m = /^(plugins\/[^/]+)\//.exec(f);
    if (m) out.add(m[1]!);
    const mod = /^mods\/([^/]+)\//.exec(f);
    if (mod) out.add(`plugins/${mod[1]}`);
    if (f.startsWith("packages/mod-kit/")) {
      const dir = join(root, "mods");
      if (!existsSync(dir)) continue;
      for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) out.add(`plugins/${d.name}`);
    }
  }
  return [...out].sort();
}

// rt paths a plugin's own checks read through `rt`: plugin-mattstack runs
// `rt skills check` and diffs its mcp-tools reference against `rt mcp tools`,
// so a change to either surface can turn it red with no plugin file touched.
// Keys are repo path prefixes.
export const RT_PLUGIN_TRIGGERS: Record<string, string> = {
  "lib/mcp/": "plugins/mattstack",
  "commands/mcp.ts": "plugins/mattstack",
  "lib/skills/": "plugins/mattstack",
  "commands/skills": "plugins/mattstack",
  "lib/command-tree": "plugins/mattstack",
  "cli.ts": "plugins/mattstack",
};

export function rtTriggeredPluginDirs(changed: string[], root: string = ROOT): string[] {
  const out = new Set<string>();
  for (const f of changed) {
    for (const [prefix, dir] of Object.entries(RT_PLUGIN_TRIGGERS)) {
      if (f.startsWith(prefix) && existsSync(join(root, dir))) out.add(dir);
    }
  }
  return [...out].sort();
}

// The workflow that defines every plugin job, and this script that routes
// to them, can break any plugin job without touching a plugin file.
export const ALL_PLUGIN_TRIGGERS = [CHECKS_WORKFLOW, SCOPE_SCRIPT];

export function prPluginDirs(changed: string[], root: string = ROOT): string[] {
  if (changed.some((f) => ALL_PLUGIN_TRIGGERS.includes(f))) return existingPluginDirs(root);
  return [...new Set([...pluginDirs(changed, root), ...rtTriggeredPluginDirs(changed, root)])].sort();
}

const WEBSITE_TRIGGERS = [
  "sites/docs/",
  "scripts/gen-docs.ts",
  "scripts/check-docs.ts",
  "scripts/gen-rt-cool-redirects.ts",
  "scripts/check-rt-cool-redirects.ts",
  "scripts/lib/docs-",
  "lib/command-tree-def.ts",
  ...ALL_PLUGIN_TRIGGERS,
];

export function websiteChanged(changed: string[]): boolean {
  return changed.some((f) => WEBSITE_TRIGGERS.some((t) => f.startsWith(t)));
}

// The Go module cannot read outside ui/, and ui:test lives in package.json.
function goReads(f: string): boolean {
  return f.startsWith("ui/") || f === "package.json" || f === CHECKS_WORKFLOW || f === SCOPE_SCRIPT;
}

// deck's suite sees its own tree, the workspace packages it links and the
// root files turbo hashes for every task; turbo --affected narrows it from
// there. A root file is one with no directory.
function deckReads(f: string): boolean {
  if (f.startsWith("apps/deck/")) return true;
  if (f === "scripts/turbo.sh" || f === CHECKS_WORKFLOW || f === SCOPE_SCRIPT) return true;
  return (f.startsWith("packages/") || !f.includes("/")) && !isProse(f) && !isModTree(f);
}

// The tray compile reads the whole rt-tray/ tree (project.yml, Sources, the
// pre-build script) and its own script.
function trayReads(f: string): boolean {
  return f.startsWith("rt-tray/") || f === TRAY_COMPILE_SCRIPT || f === CHECKS_WORKFLOW || f === SCOPE_SCRIPT;
}

function isGoSource(f: string): boolean {
  return f.startsWith("ui/") && (f.endsWith(".go") || f === "ui/go.mod" || f === "ui/go.sum");
}

// rt's own TypeScript, outside the workspace packages: cli.ts reaches the
// packages through bare imports the relative walk does not follow, so only
// these can be judged by e2eReach.
function isRootPackageTs(f: string): boolean {
  return /\.tsx?$/.test(f) && !f.startsWith("packages/") && !f.startsWith("apps/") && f !== SCOPE_SCRIPT;
}

// What the e2e job cannot see: it compiles cli.ts, which imports nothing
// from the apps, plugins, tray or Go trees, and builds no rt-ui, so rt
// TypeScript cli.ts and the e2e tree never reach (a unit test, a script)
// cannot change it either. An apps package manifest still counts, since
// e2e/setup.ts rebuilds the binary on any packages/*/package.json change.
function e2eIgnores(f: string, reach?: ReadonlySet<string>): boolean {
  if (/^packages\/[^/]+\/package\.json$/.test(f)) return false;
  // A deleted module is in no walk, but a stale importer may still need it.
  if (reach && isRootPackageTs(f) && existsSync(join(ROOT, f)) && !reach.has(f)) return true;
  return (
    isProse(f) ||
    isAppsTree(f) ||
    isPluginTree(f) ||
    isModTree(f) ||
    f.startsWith("rt-tray/") ||
    f === TRAY_COMPILE_SCRIPT ||
    isGoSource(f) ||
    (f.startsWith(".github/") && f !== E2E_WORKFLOW)
  );
}

// Every input the glitter pty gate paints from, not just ui/: the driver,
// the command and git-core are TypeScript, and the two bugs the gate was
// written after (RT-221) had no Go diff.
export const GLITTER_TRIGGERS = [
  "cli.ts",
  "ui/",
  "lib/mission/",
  "lib/ui/",
  "lib/setup/",
  "commands/setup.ts",
  "lib/errors.ts",
  "lib/cli-logger.ts",
  "lib/secrets/",
  "commands/glitter.ts",
  "commands/settings",
  "lib/settings/",
  "packages/rt-client/src/settings/write.ts",
  "packages/git-core/",
  "e2e/pty/",
  "e2e/glitter-repo.ts",
  "e2e/interactive.ts",
  "e2e/harness.ts",
  "e2e/setup.ts",
  "e2e/socket-path.ts",
  "lib/daemon/socket-server.ts",
  "lib/daemon/socket-availability.ts",
  "test-setup.ts",
  E2E_WORKFLOW,
  "package.json",
  "commands/repos-reidentify.ts",
  "lib/command-tree.ts",
  "lib/plugins.ts",
  SCOPE_SCRIPT,
];

export type Jobs = { go: boolean; deck: boolean; tray: boolean; e2e: boolean; glitter: boolean; website: boolean };

// Which path-gated jobs a CI event runs. Anything but a pull request runs
// them all: the merge queue's tree is what lands and what releases cut from,
// so a wrong rule fails there rather than ships. Deck and the tray are the
// exception in the queue, following the batch's diff: they need GitHub's
// hosted macOS pool, which has left queue runs with no runner for hours, and
// main already passed them on any tree the batch leaves alone. An empty queue
// diff is one that could not be read. Without e2eReach, every rt TypeScript
// file counts.
export function jobsFor(event: string, changed: string[], reach?: ReadonlySet<string>): Jobs {
  if (event === "merge_group" && changed.length > 0) {
    return { go: true, deck: changed.some(deckReads), tray: changed.some(trayReads), e2e: true, glitter: true, website: true };
  }
  if (event !== "pull_request") return { go: true, deck: true, tray: true, e2e: true, glitter: true, website: true };
  return {
    go: changed.some(goReads),
    deck: changed.some(deckReads),
    tray: changed.some(trayReads),
    e2e: changed.some((f) => !e2eIgnores(f, reach)),
    glitter: changed.some((f) => GLITTER_TRIGGERS.some((t) => f.startsWith(t))),
    website: websiteChanged(changed),
  };
}

export function existingPluginDirs(root: string = ROOT): string[] {
  const dir = join(root, "plugins");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory())
    .map((name) => `plugins/${name}`)
    .sort();
}

// A file counts as read when its full repo path appears quoted (after a
// quote, a "../" prefix or `${ROOT}/`), or its name appears as a whole
// quoted segment (join(ROOT, ".github", "workflows", "release.yml")), so
// prose that mentions a file ("read AGENTS.md") or a longer path ending in
// its name ("apps/AGENTS.md") does not. Plugin files, generic names and
// ordinary apps files count by full path only: their basenames (SKILL.md,
// README.md, index.ts) are common enough to false-positive. A no-* guard
// never counts: the guards job runs every one whenever the shards do not
// run in full.
function readBy(sources: Map<string, string>, f: string, opts: { fullPathOnly?: boolean; testsOnly?: boolean } = {}): string[] {
  const fullOnly = opts.fullPathOnly || isPluginTree(f) || isModTree(f) || GENERIC_NAMES.has(basename(f));
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [new RegExp(`(["'\`]|\\}/|\\.\\./)${escape(f)}["'\`]`)];
  // The full path spelled as join() segments: "apps", "board", "server.ts".
  const segments = f.split("/");
  if (segments.length > 1) {
    patterns.push(new RegExp(`["'\`]${segments.map(escape).join(`["'\`]\\s*,\\s*["'\`]`)}["'\`]`));
  }
  if (!fullOnly) patterns.push(new RegExp(`(["'\`]|\\}/)${escape(basename(f))}["'\`]`));
  const readers: string[] = [];
  for (const [source, text] of sources) {
    if (/^no-.*\.test\.tsx?$/.test(basename(source))) continue;
    if (opts.testsOnly && !isTestFile(source)) continue;
    if (patterns.some((p) => p.test(text)) || readsRelative(source, text, f)) readers.push(source);
  }
  return readers;
}

// A path built from the reader's own directory: join(import.meta.dir, "..",
// "..", "daemon.ts") or `${import.meta.dir}/../x.ts`, resolved against the
// reader and compared whole, so a shared basename never false-positives.
function readsRelative(source: string, text: string, f: string): boolean {
  const dir = dirname(source);
  const joins = text.matchAll(/join\(\s*import\.meta\.dir((?:\s*,\s*["'`][^"'`$]+["'`])+)\s*\)/g);
  for (const m of joins) {
    const parts = [...(m[1] ?? "").matchAll(/["'`]([^"'`]+)["'`]/g)].map((p) => p[1] ?? "");
    if (join(dir, ...parts) === f) return true;
  }
  const templates = text.matchAll(/\$\{import\.meta\.dir\}\/([^"'`$\s]+)/g);
  for (const m of templates) if (join(dir, m[1] ?? "") === f) return true;
  return false;
}

const isTestFile = (f: string) => /\.test\.tsx?$/.test(basename(f));

function uniqueBasename(input: ScopeInput, f: string): boolean {
  const name = basename(f);
  const universe = input.tracked ?? new Set([...input.sources.keys(), ...(input.tests ?? [])]);
  for (const other of universe) {
    if (other !== f && basename(other) === name) return false;
  }
  return true;
}

// The tests a changed run must add so every reader of f runs: a reader that
// is a test runs itself; one that is not runs the tests importing it.
// Undefined when some reader cannot be traced to a test, which only the
// full suite covers.
function readerTests(input: ScopeInput, readers: string[]): string[] | undefined {
  const out: string[] = [];
  for (const reader of readers) {
    if (isTestFile(reader)) {
      out.push(reader);
      continue;
    }
    if (!input.tests || !input.graph) return undefined;
    const importing = selectedTests([reader], input.tests, input.graph);
    if (importing.length === 0) return undefined;
    out.push(...importing);
  }
  return out;
}

function invisible(input: ScopeInput, f: string): string | undefined {
  if (extname(f) !== ".ts") return "not typescript";
  if (f === PRELOAD) return "the preload";
  if (input.preloadImports.has(f)) return "imported by the preload";
  if (isFixture(f)) return "a fixture";
  if (f.startsWith("scripts/ci/")) return "the scope script";
  if (f.startsWith("packages/glance/") || f.startsWith("packages/code-settings/") || f.startsWith("packages/brand/"))
    return "a workspace package --changed cannot trace through a bare import";
  return undefined;
}

// A file in a tree the shards never run: docs, the docs site, the tray and its
// compile script, the apps and plugin trees, workflows other than checks.yml, repo metadata, and
// the e2e tree where no unit test imports it.
function outsideShards(input: ScopeInput, f: string): boolean {
  return (
    isAppsTree(f) ||
    isPluginTree(f) ||
    isModTree(f) ||
    isWebsiteTree(f) ||
    isOtherCiConfig(f) ||
    META_FILES.has(f) ||
    f === TRAY_COMPILE_SCRIPT ||
    (f.startsWith("e2e/") && !input.sources.has(f)) ||
    ((isDocs(f) || isTrayTree(f)) && !isFixture(f))
  );
}

// Only the finite named apps root files are ever read by hardcoded path; an
// ordinary apps source file's basename (index.ts, README.md) is common
// enough to false-positive against unrelated rt tests.
// Repo metadata is never checked either: tests that name ".gitignore" write
// their own.
// An ordinary apps file counts only by its full repo path.
function readersOf(input: ScopeInput, f: string): string[] {
  if (isWebsiteTree(f) || META_FILES.has(f)) return [];
  if (isAppsTree(f) && !APPS_ROOT_FILES.has(f)) return readBy(input.sources, f, { fullPathOnly: true });
  return readBy(input.sources, f);
}

// Files outside the shards that no unit test reads drop out before the
// rest decides, so a TypeScript change that also edits AGENTS.md still runs
// --changed rather than the full suite. A file a test does read adds that
// test to the run whole, since --changed cannot see a non-import read.
export function decide(input: ScopeInput): Decision {
  if (input.event !== "pull_request") return { mode: "full", reason: `${input.event} is not a pull request` };
  if (input.changed.length === 0) return { mode: "skip", reason: "no changed files" };
  // checks.yml defines the shards, and the scope test pins both gates'
  // wiring; that test reads them but is left out of the read set.
  const workflow = input.changed.find((f) => f === CHECKS_WORKFLOW || f === E2E_WORKFLOW);
  if (workflow) return { mode: "full", reason: `${workflow} is pinned by the scope test` };

  const rest: string[] = [];
  const extra = new Set<string>();
  let snapshots = 0;
  let read = 0;
  for (const f of input.changed) {
    if (f.startsWith(MOD_FIXTURE)) extra.add(BUILD_TEST);
    const test = snapshotTest(f);
    if (test && input.sources.has(test)) {
      extra.add(test);
      snapshots++;
      continue;
    }
    if (input.sources.has(f) || !outsideShards(input, f)) {
      // A test that reads a source file as text (a guard over daemon.ts's
      // wording) is not its importer, so --changed never selects it. Only a
      // test's own read counts here: the module registry names every command
      // file, and its importers are not about this one. The bare name counts
      // only when no other source shares it ("setup.ts" is five files).
      // An importer is left out: --changed already runs it.
      const readers = readBy(input.sources, f, { fullPathOnly: !uniqueBasename(input, f), testsOnly: true });
      for (const t of readers) if (!(input.graph?.get(t) ?? []).includes(f)) extra.add(t);
      rest.push(f);
      continue;
    }
    const by = readersOf(input, f);
    if (by.length === 0) continue;
    const tests = readerTests(input, by);
    if (!tests) return { mode: "full", reason: `${f} is read by ${by[0]}, which no unit test can be traced to` };
    for (const t of tests) extra.add(t);
    read++;
  }
  if (rest.length === 0 && extra.size === 0) {
    return { mode: "skip", reason: "only docs, the docs site, tray, apps, plugin, e2e or workflow files, none of it read by a unit test" };
  }

  for (const f of rest) {
    const why = invisible(input, f);
    if (why) return { mode: "full", reason: `${f} is ${why}, which --changed cannot see` };
  }
  const dropped = input.changed.length - rest.length - snapshots - read;
  const also = dropped ? `, plus ${dropped} file(s) no unit test reads` : "";
  const snaps = snapshots ? `, plus the tests of ${snapshots} snapshot(s)` : "";
  const readers = read ? `, plus ${read} file(s) read by a test, run whole` : "";
  return { mode: "changed", reason: `typescript only${also}${snaps}${readers}; --changed selects the importers`, extra: [...extra] };
}

const UNTIMED_TEST_MS = 1000;

// How many shards a --changed run needs: the selected tests' recorded
// weight against a full shard's, so a small change pays for one runner
// rather than three. The estimate only sets wall time; bun's own --changed
// still picks the tests.
export function shardCount(mode: Mode, selected: string[], timings: Record<string, number>): number {
  if (mode !== "changed") return 3;
  const total = Object.values(timings).reduce((a, b) => a + b, 0);
  const weight = selected.reduce((sum, f) => sum + (timings[f] ?? UNTIMED_TEST_MS), 0);
  if (total === 0) return 3;
  return Math.min(3, Math.max(1, Math.ceil(weight / (total / 3))));
}

// The unit tests whose relative-import closure reaches a changed file.
export function selectedTests(changed: string[], tests: string[], graph: Map<string, string[]>): string[] {
  const importers = new Map<string, string[]>();
  for (const [file, imports] of graph) {
    for (const imp of imports) (importers.get(imp) ?? importers.set(imp, []).get(imp)!).push(file);
  }
  const reached = new Set<string>();
  const queue = [...changed];
  while (queue.length) {
    const f = queue.shift()!;
    if (reached.has(f)) continue;
    reached.add(f);
    queue.push(...(importers.get(f) ?? []));
  }
  return tests.filter((t) => reached.has(t));
}

const MACOS_LIST = "scripts/ci/macos-only-tests.txt";

export function macosOnlyTests(file: string = join(ROOT, MACOS_LIST)): string[] {
  return readFileSync(file, "utf8").split("\n").filter(Boolean);
}

// selectedTests walks relative imports, so it cannot trace a change in a
// workspace package rt reaches through a bare import.
function isLinkedPackage(f: string): boolean {
  return f.startsWith("packages/") && !isAppsTree(f) && !isProse(f);
}

export type MacosSplit = { macos: string[]; extra: string[]; ubuntu: string[] };

// What one event's run owes the macOS job, and what is left for the ubuntu
// shards: a listed test runs only on macOS, whatever selected it.
export function splitForMacos(decision: Decision, changed: string[], selected: string[], list: string[]): MacosSplit {
  const listed = new Set(list);
  const others = (files: string[]) => files.filter((f) => !listed.has(f));
  const rest = { extra: others(decision.extra ?? []), ubuntu: others(selected) };
  if (decision.mode === "skip") return { macos: [], ...rest };
  if (decision.mode === "full" || changed.some(isLinkedPackage)) return { macos: list, ...rest };
  const reached = new Set(selected);
  return { macos: list.filter((f) => reached.has(f)), ...rest };
}

function readTimings(): Record<string, number> {
  const path = join(ROOT, "test-timings.json");
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8")).files ?? {};
}

// The unit test sources: every test file under the unit directories plus
// the preload, and the relative imports both reach. String presence in
// this text is what "a test reads this file" means. scripts/ci is left
// out so this script's own test, which names files on purpose, never
// widens the read set.
export function collectSources(): {
  sources: Map<string, string>;
  preloadImports: Set<string>;
  tests: string[];
  graph: Map<string, string[]>;
  tracked: Set<string>;
} {
  const preloadImports = new Set(walk([PRELOAD]).keys());
  preloadImports.delete(PRELOAD);
  const tests: string[] = [];
  for (const dir of unitDirs()) tests.push(...testFiles(unitDirPath(dir)));
  const graph = walk([PRELOAD, ...tests]);
  const sources = new Map<string, string>();
  for (const rel of graph.keys()) sources.set(rel, readFileSync(join(ROOT, rel), "utf8"));
  return { sources, preloadImports, tests, graph, tracked: trackedFiles() };
}

function trackedFiles(): Set<string> {
  const ls = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  if (ls.status !== 0) throw new Error(`git ls-files failed: ${ls.stderr}`);
  return new Set(ls.stdout.split("\0").filter(Boolean));
}

// Every TypeScript file the e2e job's compiled binary and its test run can
// reach: cli.ts, the e2e tree, and the bunfig preload bun test also loads.
export function e2eReach(): Set<string> {
  const roots = ["cli.ts", PRELOAD, ...e2eFiles(join(ROOT, "e2e"))];
  return new Set(walk(roots).keys());
}

function e2eFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) out.push(...e2eFiles(abs));
    else if (/\.tsx?$/.test(entry)) out.push(relative(ROOT, abs));
  }
  return out;
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

// Every file the roots reach through relative imports, roots included, with
// each one's direct relative imports. Only TypeScript is scanned; a JSON or
// shell file that a test imports is kept as text but has no imports of its
// own. The shebang some command modules start with is not syntax the
// transpiler accepts.
function walk(roots: string[]): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const queue = [...roots];
  while (queue.length) {
    const rel = queue.shift()!;
    if (graph.has(rel)) continue;
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) continue;
    const imports: string[] = [];
    graph.set(rel, imports);
    if (!/\.tsx?$/.test(rel)) continue;
    const text = readFileSync(abs, "utf8").replace(/^#!.*/, "");
    const transpiler = rel.endsWith(".tsx") ? transpilers.tsx : transpilers.ts;
    for (const imp of transpiler.scanImports(text)) {
      if (!imp.path.startsWith(".")) continue;
      const target = relative(ROOT, resolve(dirname(abs), imp.path));
      const file = existsSync(join(ROOT, target)) && statSync(join(ROOT, target)).isFile() ? target : `${target}.ts`;
      if (!existsSync(join(ROOT, file))) continue;
      imports.push(file);
      queue.push(file);
    }
  }
  return graph;
}

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const abs = join(dir, entry);
    if (relative(ROOT, abs) === "scripts/ci") continue;
    if (statSync(abs).isDirectory()) out.push(...testFiles(abs));
    else if (/\.test\.tsx?$/.test(entry)) out.push(relative(ROOT, abs));
  }
  return out;
}

// -z keeps a path git would otherwise quote (a space, a non-ASCII byte) as
// written, so the prefix rules above still match it.
export function diffArgs(base: string, head: string): string[] {
  return ["diff", "--no-renames", "--name-only", "-z", base, head];
}

export const CHANGED_ARGS = diffArgs("HEAD^1", "HEAD");

// A PR names its own paths, and every output below is one GITHUB_OUTPUT
// record a line, so a path with a line break could forge another record.
export function changedFiles(args: string[] = CHANGED_ARGS, cwd: string = ROOT): string[] {
  const diff = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr}`);
  const files = diff.stdout.split("\0").filter(Boolean);
  const broken = files.find((f) => /[\r\n]/.test(f));
  if (broken) throw new Error(`a changed path holds a line break, which the scope outputs cannot carry: ${JSON.stringify(broken)}`);
  return files;
}

// The conclusion of the last scheduled nightly-macos run on main that tested
// something: checks.yml's lookup passes over cancelled and skipped runs, so a
// red night holds until a later night passes. After a red one the queue runs
// deck and the tray in full, since main may hold a break the scope let through.
// An empty answer means no run in the lookup's window tested anything, which
// is a hosted macOS outage, so the scope stays on rather than send every batch
// back to the pool that is down.
const NIGHTLY_KEEPS_SCOPE = new Set(["success", ""]);

export function queueDiff(diff: string[], nightly: string): string[] {
  return NIGHTLY_KEEPS_SCOPE.has(nightly) ? diff : [];
}

if (import.meta.main) {
  const event = process.env.EVENT_NAME ?? process.env.GITHUB_EVENT_NAME ?? "push";
  const pr = event === "pull_request";
  const queueBase = event === "merge_group" ? process.env.MERGE_BASE_SHA || undefined : undefined;
  // A merge group's diff against the main tip it was built on is every PR in
  // the batch, however many commits deep.
  const nightly = process.env.NIGHTLY_MACOS ?? "unknown";
  const changed = pr ? changedFiles() : queueBase ? queueDiff(changedFiles(diffArgs(queueBase, "HEAD")), nightly) : [];
  if (queueBase) console.log(`queue diff: ${changed.length} file(s) against ${queueBase}, last nightly ${nightly || "none"}`);
  const scope = pr
    ? collectSources()
    : { sources: new Map<string, string>(), preloadImports: new Set<string>(), tests: [], graph: new Map<string, string[]>() };
  const decision = decide({ event, changed, ...scope });
  const selected =
    decision.mode === "changed" ? [...new Set([...selectedTests(changed, scope.tests, scope.graph), ...(decision.extra ?? [])])] : [];
  const split = splitForMacos(decision, changed, selected, macosOnlyTests());
  const count = shardCount(decision.mode, split.ubuntu, readTimings());
  const shards = JSON.stringify(Array.from({ length: count }, (_, i) => i + 1));
  const extra = split.extra.map((f) => `./${f}`).join(" ");
  const macos = split.macos.map((f) => `./${f}`).join(" ");
  const dirs = unitDirs().join(" ");
  const always = alwaysRunPaths().join(" ");
  console.log(`mode=${decision.mode} (${decision.reason})`);
  console.log(`shards=${shards}${decision.mode === "changed" ? ` (${split.ubuntu.length} tests reach the diff)` : ""}`);
  console.log(`extra=${extra}`);
  console.log(`macos=${macos}`);
  console.log(`dirs=${dirs}`);
  const plugins = (pr ? prPluginDirs(changed) : existingPluginDirs()).join(",");
  console.log(`always=${always}`);
  console.log(`plugins=${plugins}`);
  const jobs = jobsFor(event, changed, pr ? e2eReach() : undefined);
  const jobLines = Object.entries(jobs).map(([job, runs]) => `${job}=${runs}`);
  for (const line of jobLines) console.log(line);
  if (!process.argv.includes("--explain") && process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      [`mode=${decision.mode}`, `shards=${shards}`, `extra=${extra}`, `macos=${macos}`, `dirs=${dirs}`, `always=${always}`, `plugins=${plugins}`, ...jobLines, ""].join("\n"),
    );
  }
}
