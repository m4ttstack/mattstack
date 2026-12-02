/**
 * Which `ref` a git-subdir plugin source can take, proven against the installed Claude Code under a throwaway HOME
 * and config folder. Claude Code clones with `--branch`, so a branch or tag name works and a bare commit sha or a
 * non-branch ref does not; rt pins a signed org's packs with a tag for that reason, and an update after the tag moves
 * lands the newer commit. With both a tag and a `sha`, Claude Code checks out the sha, so rt names the accepted commit
 * too. Skipped where no `claude` is on PATH (CI).
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const claude = Bun.which("claude");

/** A setup git call; a failure throws, so it never reads as a pin form failing. */
function sh(cwd: string, ...argv: string[]): string {
  const r = Bun.spawnSync(argv, { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`);
  return new TextDecoder().decode(r.stdout).trim();
}

function claudeEnv(root: string, label: string): Record<string, string> {
  const home = join(root, `home-${label}`);
  return { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", CLAUDE_CONFIG_DIR: join(home, ".claude") };
}

function installedSkill(root: string, label: string): string | null {
  const skills = filesUnder(join(root, `home-${label}`, ".claude", "plugins", "cache")).filter((f) => f.endsWith("SKILL.md"));
  return skills.length === 0 ? null : skills.map((f) => readFileSync(f, "utf8")).join("\n");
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
function installAt(root: string, ref: string, label: string, sha?: string): string | null {
  const home = join(root, `home-${label}`);
  const market = join(root, `market-${label}`);
  mkdirSync(join(market, ".claude-plugin"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(market, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: `m${label}`, owner: { name: "t" }, plugins: [{ name: "p", source: { source: "git-subdir", url: `file://${join(root, "repo")}`, path: "packs/p", ref, ...(sha === undefined ? {} : { sha }) } }] }));
  const env = claudeEnv(root, label);
  Bun.spawnSync([claude!, "plugin", "marketplace", "add", market], { cwd: root, env, stdout: "ignore", stderr: "ignore", timeout: 60_000 });
  const installed = Bun.spawnSync([claude!, "plugin", "install", `p@m${label}`], { cwd: root, env, stdout: "ignore", stderr: "ignore", timeout: 120_000 });
  if (installed.exitCode !== 0) return null;
  const skill = filesUnder(join(home, ".claude", "plugins")).find((f) => f.endsWith("SKILL.md"));
  return skill === undefined ? null : readFileSync(skill, "utf8");
}

describe.skipIf(claude === null)("git-subdir pin forms", () => {
  test("a tag pins the plugin to its commit, and moving the tag lands the newer commit on update", () => {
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
      skill("v2");
      sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qam", "two");
      sh(repo, "git", "tag", "mattstack/accepted/team-p", "HEAD~1");
      expect(installAt(root, "mattstack/accepted/team-p", "tag")).toContain("hi v1");
      // Moving the tag to a newer accepted commit with a new version lands through Claude Code's own update.
      writeFileSync(join(repo, "packs", "p", ".claude-plugin", "plugin.json"), '{"name":"p","version":"1.0.1"}\n');
      sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qam", "three");
      sh(repo, "git", "tag", "-f", "mattstack/accepted/team-p", "HEAD");
      const env = claudeEnv(root, "tag");
      Bun.spawnSync([claude!, "plugin", "marketplace", "update", "mtag"], { cwd: root, env, stdout: "ignore", stderr: "ignore", timeout: 60_000 });
      Bun.spawnSync([claude!, "plugin", "update", "p@mtag"], { cwd: root, env, stdout: "ignore", stderr: "ignore", timeout: 120_000 });
      expect(installedSkill(root, "tag")).toContain("hi v2");
      // A bare sha and a refs/mattstack/accepted/* ref failed to install on Claude Code 2.1.334 (the plan's Step 1,
      // ledgered); they are not asserted, since a Claude Code that learns either form changes nothing for rt.
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);

  test("with both a tag and a sha, Claude Code installs the sha, so a tag moved behind rt's back cannot change what installs", () => {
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
      const accepted = sh(repo, "git", "rev-parse", "HEAD");
      skill("v2");
      sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qam", "two");
      sh(repo, "git", "tag", "mattstack/accepted/team-p", "HEAD");
      expect(installAt(root, "mattstack/accepted/team-p", "sha", accepted)).toContain("hi v1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});
