#!/usr/bin/env bun
/**
 * A whole rename in one command: edits brand/brand.json, regenerates what is
 * generated from it, and rewrites the old name in the files no code fills in
 * (rewrittenByRebrand in scripts/brand-guard/areas.ts), skipping allowlisted lines.
 *
 *   bun scripts/rebrand.ts [<NewName>] [--repo <name>] [--dry-run] [--no-generate] [--root <dir>]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { format, resolveConfig } from "prettier";
import { childEnv } from "../lib/subprocess.ts";
import { type BrandFile, deriveBrand, validateBrandFile } from "../packages/brand/src/index.ts";
import { AREAS, allowlistAll, namesBrand, rewrittenByRebrand } from "./brand-guard/areas.ts";
import { rewriteCloneDir, rewriteNames, rewriteRepo } from "./lib/brand-names.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
/** What `bun <argv>` regenerates from the brand file, in order. */
export const GENERATORS: readonly string[][] = [
  ["scripts/gen-brand.ts"],
  ["scripts/gen-brand-assets.ts"],
  ["scripts/gen-splash-horse.ts"],
  ["cli.ts", "settings", "schema", "lock"],
  ["scripts/mods/build.ts", "build", "--no-validate"],
  ["scripts/gen-mcp-reference.ts"],
  ["scripts/gen-docs.ts"],
  ["run", "--cwd", "apps/deck", "build:board"],
];

/** The brand file after a rename: the new name or repo becomes current, the old one moves to the previous list. */
export function planBrandEdit(file: BrandFile, args: { name?: string; repo?: string }): BrandFile {
  let next: BrandFile = { ...file, repo: { ...file.repo } };
  if (args.name) {
    const name = args.name.toLowerCase();
    const moved = name === file.name ? file.previousNames : [...file.previousNames.filter((n) => n !== name), file.name];
    next = { ...next, name, displayName: args.name, previousNames: moved, nextNames: file.nextNames.filter((n) => n !== name) };
  }
  if (args.repo && args.repo !== file.repo.name) {
    next = {
      ...next,
      repo: { ...next.repo, name: args.repo },
      previousRepos: [...file.previousRepos.filter((r) => r !== args.repo), file.repo.name],
    };
  }
  return validateBrandFile(next);
}

function runGenerator(root: string, gen: readonly string[]): boolean {
  return Bun.spawnSync(["bun", ...gen], { cwd: root, env: childEnv(), stdout: "inherit", stderr: "inherit" }).exitCode === 0;
}

/**
 * Runs the generators in order. When one fails, puts back every file the
 * rename wrote (`originals`, keyed by path under `root`) and runs the
 * generators that ran again under the old brand, so the tree is left as it was.
 */
export function generateOrRollBack(root: string, generators: readonly (readonly string[])[], originals: ReadonlyMap<string, string>): void {
  const failed = generators.findIndex((gen) => !runGenerator(root, gen));
  if (failed === -1) return;
  for (const [file, text] of originals) writeFileSync(join(root, file), text);
  const notRestored = generators.slice(0, failed + 1).filter((gen) => !runGenerator(root, gen));
  const what = `bun ${generators[failed]!.join(" ")} failed`;
  if (notRestored.length === 0) throw new Error(`${what}, so the rename was rolled back`);
  throw new Error(
    `${what}; the rename was rolled back, but ${notRestored.map((g) => `bun ${g.join(" ")}`).join(", ")} also failed under the old brand, so their output may be stale`,
  );
}

async function formatBrandJson(json: string, path: string): Promise<string> {
  // CI's format check covers brand.json, and JSON.stringify expands what prettier keeps on one line.
  return format(json, { ...(await resolveConfig(path)), filepath: path });
}

/**
 * Writes the rewritten files and the brand file, all or nothing: the brand file
 * is formatted before anything is written, and a failed write puts back every
 * file already written. Returns each written file's original text.
 */
export async function applyRename(
  root: string,
  rewrites: ReadonlyMap<string, string>,
  brandJson: string,
  formatJson: (json: string, path: string) => Promise<string> = formatBrandJson,
): Promise<Map<string, string>> {
  const brandPath = join(root, "brand", "brand.json");
  const writes = new Map(rewrites).set("brand/brand.json", await formatJson(brandJson, brandPath));
  const originals = new Map<string, string>();
  try {
    for (const [file, text] of writes) {
      const path = join(root, file);
      // Recorded before the write: writeFileSync truncates first, so a write that fails partway must still be put back.
      originals.set(file, readFileSync(path, "utf8"));
      writeFileSync(path, text);
    }
  } catch (err) {
    for (const [file, text] of originals) writeFileSync(join(root, file), text);
    throw err;
  }
  return originals;
}

/**
 * Each allowlist file `moved` changes, as its new text. `moved` maps an entry
 * to its rewritten line's entry, or to null to drop it; a reason left heading
 * no entry goes with the last entry under it. Line 0 is the file's header, which
 * the guard never counts as a reason, so it stays.
 */
export function rewriteAllowlist(root: string, moved: ReadonlyMap<string, string | null>): Map<string, string> {
  const out = new Map<string, string>();
  if (moved.size === 0) return out;
  for (const area of AREAS) {
    const file = join("scripts", "brand-guard", "allowlist", `${area}.txt`);
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const lines = readFileSync(path, "utf8").split("\n");
    const isEntry = (l: string) => l.trim() !== "" && !l.startsWith("#");
    const next = lines.map((l) => (isEntry(l) && moved.has(l) ? moved.get(l)! : l));
    if (next.every((l, i) => l === lines[i])) continue;
    const keep = next.map((l) => l !== null);
    for (let i = 0; i < lines.length; ) {
      if (!lines[i]!.startsWith("#")) {
        i++;
        continue;
      }
      const start = i;
      while (i < lines.length && lines[i]!.startsWith("#")) i++;
      let entries = 0;
      let left = 0;
      for (let j = i; j < lines.length && isEntry(lines[j]!); j++) {
        entries++;
        if (next[j] !== null) left++;
      }
      if (entries > 0 && left === 0) for (let j = Math.max(start, 1); j < i; j++) keep[j] = false;
    }
    out.set(file, next.filter((_, i) => keep[i]).join("\n"));
  }
  return out;
}

/** Files the rebrand rewrites: the tracked files rewrittenByRebrand accepts. */
function rewritable(root: string): string[] {
  const r = Bun.spawnSync(["git", "ls-files"], { cwd: root, env: childEnv() });
  if (r.exitCode !== 0) throw new Error(`git ls-files failed in ${root}: ${r.stderr.toString()}`);
  return r.stdout
    .toString()
    .split("\n")
    .filter((f) => existsSync(join(root, f)) && rewrittenByRebrand(f, () => readFileSync(join(root, f), "utf8")));
}

function parseArgs(argv: string[]) {
  const opts = { name: undefined as string | undefined, repo: undefined as string | undefined, dryRun: false, generate: true, root: REPO_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--no-generate") opts.generate = false;
    else if (a === "--repo") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--repo needs a value");
      opts.repo = value;
    }
    else if (a === "--root") opts.root = resolve(argv[++i] ?? "");
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else opts.name = a;
  }
  if (!opts.name && !opts.repo) throw new Error("usage: bun scripts/rebrand.ts [<NewName>] [--repo <name>] [--dry-run] [--no-generate] [--root <dir>]");
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const brandPath = join(opts.root, "brand", "brand.json");
  const raw = JSON.parse(readFileSync(brandPath, "utf8")) as Record<string, unknown>;
  const before = validateBrandFile(raw);
  const after = planBrandEdit(before, { name: opts.name, repo: opts.repo });
  const owner = before.repo.owner;

  const kept = allowlistAll(opts.root);
  const afterBrand = deriveBrand(after);
  const moved = new Map<string, string | null>();
  let lines = 0;
  const changedFiles: string[] = [];
  const skipped: string[] = [];
  const rewrites = new Map<string, string>();
  for (const file of rewritable(opts.root)) {
    const path = join(opts.root, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    let changed = 0;
    const out = text.split("\n").map((line, i) => {
      let next = line;
      // The allowlist keeps a line from the name rewrite only: a line kept for
      // naming the product still follows a repo rename.
      if (after.name !== before.name) next = rewriteNames(next, before.name, after.name, owner);
      if (next !== line && kept.has(`${file}:${line.trim()}`)) {
        skipped.push(`${file}:${i + 1}: ${line.trim()}`);
        next = line;
      }
      if (after.repo.name !== before.repo.name) {
        next = rewriteCloneDir(rewriteRepo(next, before.repo.name, after.repo.name, owner), before.repo.name, after.repo.name);
      }
      if (next === line) return line;
      // Only the repo rewrite changes a kept line, and its entry would match nothing once it does.
      const entry = `${file}:${line.trim()}`;
      if (kept.has(entry)) moved.set(entry, namesBrand(file, next, afterBrand) ? `${file}:${next.trim()}` : null);
      changed++;
      return next;
    });
    if (!changed) continue;
    lines += changed;
    changedFiles.push(file);
    rewrites.set(file, out.join("\n"));
  }

  for (const [file, text] of rewriteAllowlist(opts.root, moved)) rewrites.set(file, text);

  if (!opts.dryRun) {
    const $schema = typeof raw.$schema === "string" ? { $schema: raw.$schema } : {};
    const originals = await applyRename(opts.root, rewrites, JSON.stringify({ ...$schema, ...after }, null, 2));
    if (opts.generate) generateOrRollBack(opts.root, GENERATORS, originals);
  }

  process.stdout.write(`brand/brand.json: ${before.name} (${before.repo.name}) -> ${after.name} (${after.repo.name})\n`);
  for (const f of changedFiles) process.stdout.write(`  ${f}\n`);
  for (const s of skipped) process.stdout.write(`skipped ${s}\n`);
  for (const [from, to] of moved) process.stdout.write(to === null ? `allowlist: dropped ${from}\n` : `allowlist: ${from} -> ${to}\n`);
  process.stdout.write(`${opts.dryRun ? "dry run: " : ""}changed ${lines} lines in ${changedFiles.length} files\n`);
  // The rebuilt hook bundles and plugins/mattstack/hooks/brand.ts change those plugins, and CI fails a changed plugin with an unchanged version.
  if (!opts.dryRun) process.stdout.write("bump the version of every plugin under plugins/ that changed\n");
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`rebrand: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  });
}
