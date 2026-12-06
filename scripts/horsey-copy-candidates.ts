#!/usr/bin/env bun
/**
 * Lists every line that says "mattstack" where a user would read it as the
 * product's name, per area, so the horsey text sweep can change each one by
 * hand. Kept forms (paths, hosts, packages, keys, skill prefixes, code
 * identifiers) are skipped by isCandidate; lines reviewed and kept on purpose
 * live in scripts/horsey-copy-allowlist/<area>.txt.
 *
 *   bun scripts/horsey-copy-candidates.ts [--area <name>] [--json]
 */

import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { childEnv } from "../lib/subprocess.ts";

const ROOT = resolve(import.meta.dir, "..");
const ALLOWLIST_DIR = join(ROOT, "scripts", "horsey-copy-allowlist");

export const AREAS = ["tray", "setup", "cli", "apps", "packages", "plugins", "docs"] as const;
export type Area = (typeof AREAS)[number];

export interface Candidate {
  file: string;
  line: number;
  text: string;
}

const SNAPSHOT = "rt-tray/Sources/Setup/Fast/FastSetupSnapshot.swift";
const PLUGIN_DIRS = ["plugins/", "skills/", "mods/", "marketplace/", "extensions/"];

const AREA_PATHS: Record<Area, { include: string[]; exclude?: (file: string) => boolean }> = {
  tray: { include: ["rt-tray/Sources*"], exclude: (f) => f === SNAPSHOT },
  setup: { include: ["lib/setup/", SNAPSHOT] },
  cli: {
    include: ["cli.ts", "commands/", "lib/", "packages/rt-client/src/", "ui/"],
    exclude: (f) => f.startsWith("lib/setup/") || isReadme(f),
  },
  apps: {
    include: ["apps/"],
    exclude: (f) => isReadme(f) || /\/generated\/|^apps\/console\/(src\/server|scripts)\/fixtures\//.test(f),
  },
  packages: {
    include: ["packages/"],
    exclude: (f) => isReadme(f) || f.startsWith("packages/rt-client/") || /\/(dist|generated|workshop)\//.test(f),
  },
  plugins: { include: PLUGIN_DIRS, exclude: (f) => isReadme(f) && !f.startsWith("marketplace/") && !f.startsWith("extensions/") },
  docs: {
    include: ["sites/docs/docs/", "README.md", "*README.md"],
    exclude: (f) => (!f.startsWith("sites/docs/docs/") && !isReadme(f)) || f.startsWith("marketplace/") || f.startsWith("extensions/"),
  },
};

const CODE_FILE = /\.(ts|tsx|js|mjs|cjs|swift|go)$/;
const COMMENT = /^\s*(\/\/|\/\*|\*)/;
const SHELL_COMMENT = /^\s*#/;
// JSX text and multi-line template lines carry no quote; read as prose when a word precedes the name and no code punctuation is on the line.
const UNQUOTED_PROSE = /[A-Za-z,] mattstack\b/i;
const CODE_PUNCTUATION = /[=;{}()]/;

const TEXT_FILE = /\.(ts|tsx|js|mjs|cjs|swift|go|md|mdx|json|jsonc|html|sh|plist|strings|txt|yml|yaml)$/;
const SKIPPED = /(^|\/)(__tests__|Tests|tests|test|e2e|node_modules)\/|\.(test|spec)\.|_test\.go$|(^|\/)docs\/superpowers\/|^apps\/[^/]+\/docs\/|(^|\/)(AGENTS|CLAUDE)\.md$|(^|\/)(bun\.lock|package-lock\.json|CHANGELOG\.md)$/;

function isReadme(file: string): boolean {
  return /(^|\/)README\.md$/.test(file);
}

/** A dotted key or file (`mattstack.org`, `mattstack.deck.json`, `mattstack.dev`), but not the app's file name. */
const KEPT_AFTER = /^(\/|\.(?!app\b)[A-Za-z]|-age-key|-signing-key|-notary|-bg|:[A-Za-z/]|_|@)/;
const KEPT_BEFORE = /([@.]|m4ttstack\/)$/;

/** True when a line names mattstack somewhere other than a kept form. */
export function isCandidate(line: string): boolean {
  const re = /mattstack/gi;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    const before = line.slice(0, m.index);
    const after = line.slice(m.index + m[0].length);
    if (/[A-Za-z0-9]$/.test(before) || /^[A-Za-z0-9]/.test(after)) continue;
    if (KEPT_BEFORE.test(before) || KEPT_AFTER.test(after)) continue;
    return true;
  }
  return false;
}

function areaFiles(area: Area): string[] {
  const spec = AREA_PATHS[area];
  const r = Bun.spawnSync(["git", "ls-files", "--", ...spec.include], { cwd: ROOT, env: childEnv() });
  if (r.exitCode !== 0) throw new Error(`git ls-files failed: ${r.stderr.toString()}`);
  return r.stdout
    .toString()
    .split("\n")
    .filter((f) => f && TEXT_FILE.test(f) && !SKIPPED.test(f) && !spec.exclude?.(f));
}

/** Every candidate line in an area, before the allowlist. */
export function candidates(area: Area): Candidate[] {
  const out: Candidate[] = [];
  for (const file of areaFiles(area)) {
    const path = join(ROOT, file);
    if (!existsSync(path)) continue;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((text, i) => {
        if (isCandidateLine(file, text)) out.push({ file, line: i + 1, text: text.trim() });
      });
  }
  return out;
}

/**
 * isCandidate for one line of a file. In code, only string literals reach a
 * user, so a comment or a line with no quote is skipped; a string that spans
 * lines without a quote on each line is missed.
 */
export function isCandidateLine(file: string, text: string): boolean {
  if (CODE_FILE.test(file) && COMMENT.test(text)) return false;
  if (CODE_FILE.test(file) && !/["'`]/.test(text) && (!UNQUOTED_PROSE.test(text) || CODE_PUNCTUATION.test(text))) return false;
  if (file.endsWith(".sh") && SHELL_COMMENT.test(text)) return false;
  return isCandidate(text);
}

/** The area's reviewed-and-kept entries, as `path:trimmed line text`; `#` lines are reasons. */
export function allowlist(area: Area): Set<string> {
  const path = join(ALLOWLIST_DIR, `${area}.txt`);
  if (!existsSync(path)) return new Set();
  return new Set(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#")),
  );
}

/** Candidates the allowlist does not cover: the sweep's remaining work. */
export function unreviewed(area: Area): Candidate[] {
  const kept = allowlist(area);
  return candidates(area).filter((c) => !kept.has(`${c.file}:${c.text}`));
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const areaIdx = args.indexOf("--area");
  const picked = areaIdx >= 0 ? (args[areaIdx + 1] ?? "") : undefined;
  if (picked !== undefined && !AREAS.includes(picked as Area)) {
    console.error(`${picked ? `unknown area ${picked}` : "--area needs a value"}; areas: ${AREAS.join(", ")}`);
    process.exit(2);
  }
  const areas = picked ? [picked as Area] : [...AREAS];
  const result = Object.fromEntries(areas.map((a) => [a, unreviewed(a)]));
  if (args.includes("--json")) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    for (const a of areas) {
      console.log(`${a}: ${result[a]!.length}`);
      if (picked) for (const c of result[a]!) console.log(`  ${c.file}:${c.line}: ${c.text}`);
    }
  }
}
