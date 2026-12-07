#!/usr/bin/env bun
/**
 * The brand name guard's areas: which tracked files each covers, which lines
 * fail, and the allowlist and baseline beside them.
 *
 * Code (everything outside PLAIN_MARKDOWN): a guarded line fails when it
 * names any of brand.allNames or repo slugs by the matching rule. Docs
 * (PLAIN_MARKDOWN): a line fails only when it names a name other than the
 * current one, or a previous repo, since the rebrand rewrites the rest.
 *
 *   bun scripts/brand-guard/areas.ts [--area <a>] [--json] [--write-baseline]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { childEnv } from "../../lib/subprocess.ts";
import { brand, deriveBrand } from "../../packages/brand/src/index.ts";
import { applyProjectYml } from "../gen-brand.ts";
import { isGuardedLine, nameHits, repoHits } from "../lib/brand-names.ts";

export const ROOT = resolve(import.meta.dir, "..", "..");
const GUARD_DIR = join(ROOT, "scripts", "brand-guard");

export const AREAS = ["tray", "setup", "cli", "apps", "packages", "plugins", "scripts", "sites", "docs"] as const;
export type Area = (typeof AREAS)[number];

export interface Candidate {
  file: string;
  line: number;
  text: string;
}

const SNAPSHOT = "rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift";
const MARKDOWN = /\.mdx?$/;
const CODE_TEXT = /\.(ts|tsx|js|mjs|cjs|swift|go|json|jsonc|html|css|sh|bash|plist|strings|txt|yml|yaml)$/;

/** Records of what was: never scanned, never rewritten, whatever the file type. */
// Design artboards, dated explorations and parity captures hold invented or frozen mock content, like history.
const HISTORY = /(^|\/)docs\/(.*\/)?superpowers\/|(^|\/)\.superpowers\/|(^|\/)(CHANGELOG|RELEASE_NOTES)\.md$|^apps\/[^/]+\/design\/(artboards|explorations)\/|^docs\/apps\/design\/[^/]+\/parity\//;
const TESTS = /(^|\/)(__tests__|Tests|tests|test|e2e|node_modules|fixtures)\/|\.(test|spec)\.|_test\.go$|^rt-tray\/vm\/check-vm-scripts\.sh$/;
const NOT_SCANNED =
  /^brand\/|^packages\/brand\/|^scripts\/brand-guard\/[^/]+\/|(^|\/)(dist|generated)\/|^plugins\/[^/]+\/hooks\/[^/]+\.js$|(^|\/)(bun\.lock|package-lock\.json)$|^rt-tray\/Sources-core\/Brand\.swift$|^plugins\/mattstack\/hooks\/brand\.ts$|^plugins\/[^/]+\/pack\/compiled\.lock\.json$/;

/** Every tracked .md/.mdx a person or agent reads raw, minus history, tests and fixtures. */
export function isPlainMarkdown(file: string): boolean {
  return MARKDOWN.test(file) && !HISTORY.test(file) && !TESTS.test(file);
}

const under = (...prefixes: string[]) => (f: string) => prefixes.some((p) => f.startsWith(p));

const AREA_OF: Record<Exclude<Area, "docs">, (f: string) => boolean> = {
  tray: (f) =>
    (f.startsWith("rt-tray/Sources") && f !== SNAPSHOT) ||
    ["rt-tray/Info.plist", "rt-tray/LaunchAgent.plist", "rt-tray/Package.swift", "rt-tray/project.yml"].includes(f) ||
    (f.startsWith("rt-tray/proxy-helper/") && !f.endsWith(".sh")),
  setup: (f) => f.startsWith("lib/setup/") || f === SNAPSHOT,
  cli: (f) => (f === "cli.ts" || under("commands/", "lib/", "packages/rt-client/src/", "ui/")(f)) && !f.startsWith("lib/setup/"),
  apps: (f) => f.startsWith("apps/") && !/^apps\/console\/(src\/server|scripts)\/fixtures\//.test(f),
  packages: (f) => f.startsWith("packages/") && !f.startsWith("packages/rt-client/") && !/\/workshop\//.test(f),
  plugins: under("plugins/", "skills/", "mods/", "marketplace/", "extensions/"),
  scripts: (f) =>
    under("scripts/", ".github/", ".storybook/")(f) || f === "package.json" || (f.startsWith("rt-tray/") && /\.(sh|bash)$/.test(f)),
  sites: (f) =>
    ((f.startsWith("sites/home/") || f.startsWith("sites/docs/")) && !f.startsWith("sites/docs/docs/")) ||
    (f.startsWith("docs/") && f.endsWith(".html")),
};

export function areaOf(file: string): Area | undefined {
  if (NOT_SCANNED.test(file) || TESTS.test(file) || HISTORY.test(file)) return undefined;
  if (MARKDOWN.test(file)) return isPlainMarkdown(file) ? "docs" : undefined;
  if (!CODE_TEXT.test(file)) return undefined;
  for (const area of AREAS) if (area !== "docs" && AREA_OF[area](file)) return area;
  return undefined;
}

let tracked: string[] | undefined;
function trackedFiles(): string[] {
  if (tracked) return tracked;
  const r = Bun.spawnSync(["git", "ls-files"], { cwd: ROOT, env: childEnv() });
  if (r.exitCode !== 0) throw new Error(`git ls-files failed: ${r.stderr.toString()}`);
  tracked = r.stdout.toString().split("\n").filter(Boolean);
  return tracked;
}

export function areaFiles(area: Area): string[] {
  return trackedFiles().filter((f) => areaOf(f) === area);
}

/** Whether a line names the product or the repo at all (the rebrand's and the allowlist's view). */
function namesBrand(file: string, text: string): boolean {
  if (!MARKDOWN.test(file) && !isGuardedLine(file, text)) return false;
  return nameHits(text, brand.allNames, brand.repo.owner).length > 0 || repoHits(text, brand.allRepoNames, brand.repo.owner).length > 0;
}

// An app's manifests and vite index.html, a workspace or extension package.json, and the plugin's
// legacy merge wrapper (it runs from an installed plugin, with no repo or bun): static text no code fills in.
const STATIC_TEXT =
  /^apps\/[^/]+\/(?:mattstack\.json|mattstack\.deck\.json|index\.html)$|^(?:apps|packages|mods|extensions\/vscode)\/[^/]+\/package\.json$|^plugins\/mattstack\/attachments\/parameterized-skills\/scripts\/merge-manifests\.sh$/;

/**
 * Files the rebrand rewrites, which the guard checks in docs mode: plain
 * markdown, STATIC_TEXT, and sites/home pages with no build step to fill the name.
 */
export function rewrittenByRebrand(file: string, content: () => string): boolean {
  if (areaOf(file) === "docs") return true;
  if (STATIC_TEXT.test(file)) return true;
  return areaOf(file) === "sites" && file.startsWith("sites/home/") && file.endsWith(".html") && !content().includes("@@BRAND_NAME@@");
}

/** Whether a line fails the guard, before the allowlist and baseline. Docs mode fails only on a non-current name or a previous repo. */
export function fails(file: string, text: string, docs = MARKDOWN.test(file)): boolean {
  if (docs) {
    const others = brand.allNames.filter((n) => n !== brand.name);
    return nameHits(text, others, brand.repo.owner).length > 0 || repoHits(text, brand.previousRepos, brand.repo.owner).length > 0;
  }
  return namesBrand(file, text);
}

const PROJECT_YML = "rt-tray/project.yml";

/** The project.yml lines scripts/gen-brand.ts writes: the ones a different brand would change. */
function generatedLines(yml: string): Set<number> {
  const probe = deriveBrand({
    assets: brand.assets,
    name: "zzprobe",
    displayName: "Zzprobe",
    repo: { owner: brand.repo.owner, name: "zzproberepo" },
    previousNames: [],
    previousRepos: [],
    nextNames: ["zzprobenext"],
  });
  const ours = applyProjectYml(yml, brand).split("\n");
  const theirs = applyProjectYml(yml, probe).split("\n");
  return new Set(ours.flatMap((line, i) => (line === theirs[i] ? [] : [i])));
}

const scans = new Map<string, Candidate[]>();

function scan(area: Area, mode: "candidates" | "failing", keep: (file: string, text: string, docs: boolean) => boolean): Candidate[] {
  const cacheKey = `${area}:${mode}`;
  const cached = scans.get(cacheKey);
  if (cached) return cached;
  const out: Candidate[] = [];
  for (const file of areaFiles(area)) {
    const path = join(ROOT, file);
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    const generated = file === PROJECT_YML ? generatedLines(content) : new Set<number>();
    const docs = rewrittenByRebrand(file, () => content);
    content.split("\n").forEach((text, i) => {
      if (!generated.has(i) && keep(file, text, docs)) out.push({ file, line: i + 1, text: text.trim() });
    });
  }
  scans.set(cacheKey, out);
  return out;
}

export const key = (c: { file: string; text: string }) => `${c.file}:${c.text.trim()}`;

/** Lines that name the brand in an area: what an allowlist entry must still match. */
export function candidates(area: Area): Candidate[] {
  return scan(area, "candidates", namesBrand);
}

/** Lines that fail the guard in an area, before the allowlist and baseline. */
export function failing(area: Area): Candidate[] {
  return scan(area, "failing", fails);
}

function entries(dir: string, area: Area, root = ROOT): string[] {
  const path = join(root, "scripts", "brand-guard", dir, `${area}.txt`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"));
}

/** Lines kept on purpose, as `path:trimmed line text`, one entry per copy of the line; a `#` line above says why. */
export function allowlist(area: Area, root = ROOT): string[] {
  return entries("allowlist", area, root);
}

/** Allowlist entries for every area of the checkout at `root`, for the rebrand to skip. */
export function allowlistAll(root = ROOT): Set<string> {
  return new Set(AREAS.flatMap((a) => allowlist(a, root)));
}

/** `lines` less one line per entry of each list in turn: both are multisets, so a second copy of a kept line still counts. */
export function leftOver(lines: Candidate[], ...lists: string[][]): Candidate[] {
  let rest = lines;
  for (const list of lists) {
    const left = new Map<string, number>();
    for (const e of list) left.set(e, (left.get(e) ?? 0) + 1);
    rest = rest.filter((c) => {
      const n = left.get(key(c)) ?? 0;
      if (n === 0) return true;
      left.set(key(c), n - 1);
      return false;
    });
  }
  return rest;
}

export function baseline(area: Area): string[] {
  return entries("baseline", area);
}

function notAllowed(area: Area): Candidate[] {
  return leftOver(failing(area), allowlist(area));
}

/** Failing lines not covered by the allowlist or the baseline. */
export function remaining(area: Area): Candidate[] {
  return leftOver(notAllowed(area), baseline(area));
}

/** Baseline entries no failing line uses any more. */
export function staleBaseline(area: Area): string[] {
  const live = new Map<string, number>();
  for (const c of notAllowed(area)) live.set(key(c), (live.get(key(c)) ?? 0) + 1);
  return baseline(area).filter((b) => {
    const n = live.get(b) ?? 0;
    if (n === 0) return true;
    live.set(b, n - 1);
    return false;
  });
}

/** Allowlist entries with no line naming the brand left to match (one line per entry). */
export function staleAllowlist(area: Area): string[] {
  const live = new Map<string, number>();
  for (const c of candidates(area)) live.set(key(c), (live.get(key(c)) ?? 0) + 1);
  return allowlist(area).filter((e) => {
    const n = live.get(e) ?? 0;
    if (n === 0) return true;
    live.set(e, n - 1);
    return false;
  });
}

export function writeBaseline(area: Area): number {
  const lines = notAllowed(area).map(key).sort();
  mkdirSync(join(GUARD_DIR, "baseline"), { recursive: true });
  writeFileSync(join(GUARD_DIR, "baseline", `${area}.txt`), lines.length ? `${lines.join("\n")}\n` : "");
  return lines.length;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const areaIdx = args.indexOf("--area");
  const picked = areaIdx >= 0 ? (args[areaIdx + 1] ?? "") : undefined;
  if (picked !== undefined && !AREAS.includes(picked as Area)) {
    process.stderr.write(`${picked ? `unknown area ${picked}` : "--area needs a value"}; areas: ${AREAS.join(", ")}\n`);
    process.exit(2);
  }
  const areas = picked ? [picked as Area] : [...AREAS];
  if (args.includes("--write-baseline")) {
    for (const a of areas) process.stdout.write(`${a}: ${writeBaseline(a)} baseline lines\n`);
  } else {
    // One area lists its whole work list (baseline included); all areas print counts.
    const result = Object.fromEntries(areas.map((a) => [a, picked ? notAllowed(a) : remaining(a)]));
    if (args.includes("--json")) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const a of areas) {
        process.stdout.write(`${a}: ${result[a]!.length}${picked ? "" : ` new, ${baseline(a).length} in the baseline`}\n`);
        if (picked) for (const c of result[a]!) process.stdout.write(`  ${c.file}:${c.line}: ${c.text}\n`);
      }
    }
  }
}
