import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../../lib/subprocess.ts";
import { AFTER_RENAME, copyTree, parseArgs, redrawWordmark, runStep, selfAllowlist, SUITES } from "../ci/rename-rehearsal.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: childEnv(), stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
}

test("copyTree carries an uncommitted edit and an untracked file, never an ignored one", () => {
  const src = mkdtempSync(join(tmpdir(), "rehearsal-src-"));
  const dest = mkdtempSync(join(tmpdir(), "rehearsal-dest-"));
  dirs.push(src, dest);
  git(src, "init", "-q");
  writeFileSync(join(src, ".gitignore"), "node_modules/\n");
  writeFileSync(join(src, "a.txt"), "committed");
  git(src, "add", ".");
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  writeFileSync(join(src, "a.txt"), "edited");
  writeFileSync(join(src, "b.txt"), "new");
  mkdirSync(join(src, "node_modules"));
  writeFileSync(join(src, "node_modules/x"), "ignored");

  copyTree(src, dest);

  expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("edited");
  expect(readFileSync(join(dest, "b.txt"), "utf8")).toBe("new");
  expect(existsSync(join(dest, "node_modules/x"))).toBe(false);
});

test("copyTree lays the tree over a checkout: replaces files and symlinks, never writes through a link", () => {
  const src = mkdtempSync(join(tmpdir(), "rehearsal-src-"));
  const dest = mkdtempSync(join(tmpdir(), "rehearsal-dest-"));
  dirs.push(src, dest);
  git(src, "init", "-q");
  writeFileSync(join(src, "target.txt"), "target");
  symlinkSync("target.txt", join(src, "link"));
  writeFileSync(join(src, "a.txt"), "edited");
  writeFileSync(join(dest, "target.txt"), "old target");
  symlinkSync("target.txt", join(dest, "link"));
  symlinkSync("target.txt", join(dest, "a.txt"));

  copyTree(src, dest);

  expect(readlinkSync(join(dest, "link"))).toBe("target.txt");
  expect(lstatSync(join(dest, "a.txt")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("edited");
  expect(readFileSync(join(dest, "target.txt"), "utf8")).toBe("target");
});

test("copyTree removes from a checkout the files deleted or git rm-ed in the working tree", () => {
  const src = mkdtempSync(join(tmpdir(), "rehearsal-src-"));
  const dest = mkdtempSync(join(tmpdir(), "rehearsal-dest-"));
  dirs.push(src, dest);
  git(src, "init", "-q");
  for (const f of ["keep.txt", "gone.txt", "removed.txt"]) writeFileSync(join(src, f), f);
  git(src, "add", ".");
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  for (const f of ["keep.txt", "gone.txt", "removed.txt"]) writeFileSync(join(dest, f), f);
  rmSync(join(src, "gone.txt"));
  git(src, "rm", "-q", "removed.txt");

  copyTree(src, dest);

  expect(existsSync(join(dest, "keep.txt"))).toBe(true);
  expect(existsSync(join(dest, "gone.txt"))).toBe(false);
  expect(existsSync(join(dest, "removed.txt"))).toBe(false);
});

test("copyTree keeps the executable bit", () => {
  const src = mkdtempSync(join(tmpdir(), "rehearsal-src-"));
  const dest = mkdtempSync(join(tmpdir(), "rehearsal-dest-"));
  dirs.push(src, dest);
  git(src, "init", "-q");
  writeFileSync(join(src, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });

  copyTree(src, dest);

  expect(statSync(join(dest, "run.sh")).mode & 0o111).toBe(0o111);
});

test("--suites with no suite is refused", () => {
  expect(() => parseArgs(["--suites", ""])).toThrow(/no suite/);
  expect(() => parseArgs(["--suites", "unit,nope"])).toThrow(/unknown suite: nope/);
  expect(parseArgs(["--suites", "unit,vm", "--keep"])).toEqual({ suites: ["unit", "vm"], name: "Zinnober", repo: "larkspur", keep: true });
});

test("every suite the spec names has steps", () => {
  expect(Object.keys(SUITES).sort()).toEqual(["apps", "deck-dom", "e2e", "mods", "plugins", "pty", "swift", "ui", "unit", "vm"]);
  for (const s of Object.values(SUITES)) expect(s.steps.length).toBeGreaterThan(0);
});

test("the split wordmark is redrawn to spell the new name, keeping its tags and the space before it", () => {
  expect(redrawWordmark("<span>matt<em>stack</em></span>", "Zinnober")).toBe("<span>Zinn<em>ober</em></span>");
  expect(redrawWordmark(">\n        matt<span>stack</span>\n", "Abc")).toBe(">\n        Ab<span>c</span>\n");
  expect(redrawWordmark("<p>no wordmark</p>", "Zinnober")).toBe("<p>no wordmark</p>");
});

test("the copy's guard keeps only the rehearsal's own lines that name its rename target", () => {
  const remaining = [
    { file: "scripts/ci/rename-rehearsal.ts", line: 186, text: 'let name = "Zinnober";' },
    { file: "scripts/other.ts", line: 3, text: 'const n = "zinnober";' },
  ];
  expect(selfAllowlist(remaining)).toEqual(['scripts/ci/rename-rehearsal.ts:let name = "Zinnober";']);
});

test("after the rename the workspace packages' dist folders are rebuilt", () => {
  expect(AFTER_RENAME).toContainEqual(["bun", "run", "postinstall"]);
});

test("only the plugins suite runs batch mode with setup skipped, as only checks.yml's plugin-mattstack job does", () => {
  expect(SUITES.plugins.env).toEqual({ RT_SKIP_SETUP: "1", RT_BATCH: "1" });
  for (const [id, s] of Object.entries(SUITES)) if (id !== "plugins") expect(s.env).toBeUndefined();
});

test("a step past its time limit is killed with its children, and its log names the step and the timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-step-"));
  dirs.push(dir);
  const log = join(dir, "unit.log");
  const pidFile = join(dir, "child.pid");
  const started = Date.now();
  const r = await runStep(["bash", "-c", `echo started; sleep 60 & echo $! > ${pidFile}; wait`], dir, {}, log, 1000);
  expect(Date.now() - started).toBeLessThan(15000);
  expect(r).toEqual({ code: null, timedOut: true });
  const text = readFileSync(log, "utf8");
  expect(text).toContain("$ bash -c echo started;");
  expect(text).toContain("started");
  expect(text).toContain("[timed out after 1s]");
  const child = Number(readFileSync(pidFile, "utf8"));
  await Bun.sleep(200);
  expect(() => process.kill(child, 0)).toThrow();
});

test("each step's output reaches the suite log as the step runs, after the steps before it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-step-"));
  dirs.push(dir);
  const log = join(dir, "e2e.log");
  expect(await runStep(["bash", "-c", "echo one"], dir, {}, log, 10000)).toEqual({ code: 0, timedOut: false });
  expect(await runStep(["bash", "-c", "echo two; exit 3"], dir, { STEP: "x" }, log, 10000)).toEqual({ code: 3, timedOut: false });
  const text = readFileSync(log, "utf8");
  expect(text.indexOf("one")).toBeLessThan(text.indexOf("two"));
  expect(text).toContain("[exit 3]");
});

test("--name and --repo with no value are refused", () => {
  expect(() => parseArgs(["--name"])).toThrow("--name needs a value");
  expect(() => parseArgs(["--repo", "--keep"])).toThrow("--repo needs a value");
});

test("the default repo name shares nothing with the product name, so a test that reads one for the other fails", () => {
  const { name, repo } = parseArgs([]);
  expect(repo.toLowerCase()).not.toContain(name.toLowerCase());
  expect(name.toLowerCase()).not.toContain(repo.toLowerCase());
});

test("the e2e and pty suites share one build of dist/rt instead of each building it", () => {
  expect(SUITES.e2e.needsRt).toBe(true);
  expect(SUITES.pty.needsRt).toBe(true);
  for (const s of Object.values(SUITES)) expect(s.steps.flat().join(" ")).not.toContain("--compile");
});
