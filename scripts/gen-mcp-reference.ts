#!/usr/bin/env bun
/**
 * Regenerates plugins/mattstack/attachments/mcp-tools/reference.md from this
 * checkout's rt, as plugins/mattstack/tests/test-mcp-tools-reference.sh checks it.
 *
 *   bun scripts/gen-mcp-reference.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "plugins/mattstack/attachments/mcp-tools/reference.md");

// rt reads ~/.mattstack, so it runs under a throwaway HOME.
const home = mkdtempSync(join(tmpdir(), "mcp-reference-"));
try {
  const env = { HOME: home, PATH: process.env.PATH ?? "", RT_SKIP_SETUP: "1", RT_BATCH: "1" };
  const tools = Bun.spawnSync(["bun", join(ROOT, "cli.ts"), "mcp", "tools", "--json"], { cwd: ROOT, env, stderr: "inherit" });
  if (tools.exitCode !== 0) throw new Error(`rt mcp tools --json failed (exit ${tools.exitCode})`);
  const gen = Bun.spawnSync(["bun", join(ROOT, "plugins/mattstack/scripts/gen-mcp-tools.ts")], { cwd: ROOT, env, stdin: tools.stdout, stderr: "inherit" });
  if (gen.exitCode !== 0) throw new Error(`gen-mcp-tools.ts failed (exit ${gen.exitCode})`);
  writeFileSync(OUT, gen.stdout);
} finally {
  rmSync(home, { recursive: true, force: true });
}
