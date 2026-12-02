/**
 * Which `ref` a git-subdir plugin source can take, proven against the installed Claude Code under a throwaway HOME
 * and config folder. Claude Code clones with `--branch`, so a branch or tag name works and a bare commit sha or a
 * non-branch ref does not; rt pins a signed org's packs with a tag for that reason. Skipped where no `claude` is on
 * PATH (CI).
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const claude = Bun.which("claude");

function sh(cwd: string, ...argv: string[]): string {
  const r = Bun.spawnSync(argv, { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
  return new TextDecoder().decode(r.stdout).trim();
}

function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? filesUnder(path) : [path];
    });
  } catch {
    return [];
  }
}

/** Installs plugin `p` from a marketplace whose git-subdir source pins `ref`; returns the installed skill text, or null when the install failed. */
function installAt(root: string, ref: string, label: string): string | null {
  const home = join(root, `home-${label}`);
  const market = join(root, `market-${label}`);
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: `m${label}`, owner: { name: "t" }, plugins: [{ name: "p", source: { source: "git-subdir", url: `file://${join(root, "repo")}`, path: "packs/p", ref } }] }));
  const env = { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", CLAUDE_CONFIG_DIR: join(home, ".claude") };
  Bun.spawnSync([claude!, "plugin", "marketplace", "add", market], { cwd: root, env, stdout: "ignore", stderr: "ignore", timeout: 60_000 });
  const installed = Bun.spawnSync([claude!, "plugin", "install", `p@m${label}`], { cwd: root, env, stdout: "ignore", stderr: "ignore", timeout: 120_000 });
  if (installed.exitCode !== 0) return null;
  const skill = filesUnder(join(home, ".claude", "plugins")).find((f) => f.endsWith("SKILL.md"));
  return skill === undefined ? null : readFileSync(skill, "utf8");
}

describe.skipIf(claude === null)("git-subdir pin forms", () => {
  test("a tag pins the plugin to its commit; a bare sha and a non-branch ref do not install", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-pin-proof-")));
    try {
      const repo = join(root, "repo");
      mkdirSync(join(repo, "packs", "p", ".claude-plugin"), { recursive: true });
      mkdirSync(join(repo, "packs", "p", "skills", "hello"), { recursive: true });
      writeFileSync(join(repo, "packs", "p", ".claude-plugin", "plugin.json"), '{"name":"p","version":"1.0.0"}\n');
      const skill = (v: string) => writeFileSync(join(repo, "packs", "p", "skills", "hello", "SKILL.md"), `---\nname: hello\ndescription: say hi\n---\nhi ${v}\n`);
      skill("v1");
      sh(repo, "git", "init", "-q", "-b", "main");
      sh(repo, "git", "add", "-A");
      sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "one");
      const first = sh(repo, "git", "rev-parse", "HEAD");
      skill("v2");
      sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qam", "two");
      sh(repo, "git", "tag", "mattstack/accepted/team-p", first);
      sh(repo, "git", "update-ref", "refs/mattstack/accepted/team-p", first);
      expect(installAt(root, "mattstack/accepted/team-p", "tag")).toContain("hi v1");
      expect(installAt(root, first, "sha")).toBeNull();
      expect(installAt(root, "refs/mattstack/accepted/team-p", "ref")).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 600_000);
});
