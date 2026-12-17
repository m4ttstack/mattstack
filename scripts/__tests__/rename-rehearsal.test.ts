import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { childEnv } from "../../lib/subprocess.ts";
import { AFTER_RENAME, githubTokens, insideCopy, parseArgs, prepareCopy, redrawWordmark, rewriteWordmarks, runStep, runSuite, selfAllowlist, SUITES } from "../ci/rename-rehearsal.ts";
import { WORDMARK_FILES } from "../brand-guard/wordmarks.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: childEnv(), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

/** A repo with `files` committed, and the scratch dir and copy path prepareCopy takes. */
function repo(files: Record<string, string> = {}): { src: string; scratch: string; copy: string } {
  const src = mkdtempSync(join(tmpdir(), "rehearsal-src-"));
  const scratch = mkdtempSync(join(tmpdir(), "rehearsal-scratch-"));
  dirs.push(src, scratch);
  git(src, "init", "-q");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(src, rel, ".."), { recursive: true });
    writeFileSync(join(src, rel), text);
  }
  if (Object.keys(files).length > 0) {
    git(src, "add", "-A");
    git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  }
  return { src, scratch, copy: join(scratch, "tree") };
}

test("the copy carries uncommitted edits and untracked files, never ignored ones, and leaves the source's index alone", () => {
  const { src, scratch, copy } = repo({ ".gitignore": "node_modules/\n", "a.txt": "committed" });
  writeFileSync(join(src, "a.txt"), "edited");
  writeFileSync(join(src, "b.txt"), "new");
  mkdirSync(join(src, "node_modules"));
  writeFileSync(join(src, "node_modules/x"), "ignored");
  const before = git(src, "status", "--porcelain");

  prepareCopy(src, copy, scratch);

  expect(readFileSync(join(copy, "a.txt"), "utf8")).toBe("edited");
  expect(readFileSync(join(copy, "b.txt"), "utf8")).toBe("new");
  expect(existsSync(join(copy, "node_modules/x"))).toBe(false);
  expect(git(src, "status", "--porcelain")).toBe(before);
});

test("the copy drops files deleted or git rm-ed in the working tree", () => {
  const { src, scratch, copy } = repo({ "keep.txt": "k", "gone.txt": "g", "removed.txt": "r" });
  rmSync(join(src, "gone.txt"));
  git(src, "rm", "-q", "removed.txt");

  prepareCopy(src, copy, scratch);

  expect(existsSync(join(copy, "keep.txt"))).toBe(true);
  expect(existsSync(join(copy, "gone.txt"))).toBe(false);
  expect(existsSync(join(copy, "removed.txt"))).toBe(false);
});

test("the copy keeps the executable bit and symlinks, in a repo with no commit yet", () => {
  const { src, scratch, copy } = repo();
  writeFileSync(join(src, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("run.sh", join(src, "link"));

  prepareCopy(src, copy, scratch);

  expect(statSync(join(copy, "run.sh")).mode & 0o111).toBe(0o111);
  expect(readlinkSync(join(copy, "link"))).toBe("run.sh");
});

test("a directory turned into a symlink, or a symlink into a directory, never writes or deletes through the link", () => {
  const ext = mkdtempSync(join(tmpdir(), "rehearsal-ext-"));
  dirs.push(ext);
  writeFileSync(join(ext, "a.txt"), "outside");
  const { src, scratch, copy } = repo({ "d/a.txt": "committed" });
  symlinkSync(ext, join(src, "l"));
  git(src, "add", "-A");
  git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "link");
  rmSync(join(src, "d"), { recursive: true });
  symlinkSync(ext, join(src, "d"));
  rmSync(join(src, "l"));
  mkdirSync(join(src, "l"));
  writeFileSync(join(src, "l", "a.txt"), "inside");

  prepareCopy(src, copy, scratch);

  expect(readlinkSync(join(copy, "d"))).toBe(ext);
  expect(lstatSync(join(copy, "l")).isDirectory()).toBe(true);
  expect(readFileSync(join(copy, "l", "a.txt"), "utf8")).toBe("inside");
  expect(readFileSync(join(ext, "a.txt"), "utf8")).toBe("outside");
});

test("the wordmark rewrite refuses a wordmark file that resolves outside the copy", () => {
  const copy = mkdtempSync(join(tmpdir(), "rehearsal-copy-"));
  const ext = mkdtempSync(join(tmpdir(), "rehearsal-ext-"));
  dirs.push(copy, ext);
  writeFileSync(join(ext, "mark.html"), "<h1> mattstack<em>x</em></h1>");
  for (const [i, file] of WORDMARK_FILES.entries()) {
    mkdirSync(join(copy, file, ".."), { recursive: true });
    if (i === 0) symlinkSync(join(ext, "mark.html"), join(copy, file));
    else writeFileSync(join(copy, file), "<h1> mattstack<em>x</em></h1>");
  }

  expect(() => rewriteWordmarks(copy, "Zinnober")).toThrow("resolves outside the copy");
  expect(readFileSync(join(ext, "mark.html"), "utf8")).toBe("<h1> mattstack<em>x</em></h1>");
});

test("--suites with no suite is refused", () => {
  expect(() => parseArgs(["--suites", ""])).toThrow(/no suite/);
  expect(() => parseArgs(["--suites", "unit,nope"])).toThrow(/unknown suite: nope/);
  expect(parseArgs(["--suites", "unit,vm", "--keep"])).toEqual({ suites: ["unit", "vm"], name: "Zinnober", repo: "larkspur", keep: true, dir: undefined });
});

test("every suite the spec names has steps", () => {
  expect(Object.keys(SUITES).sort()).toEqual(["apps", "deck-dom", "e2e", "mods", "plugins", "pty", "swift", "ui", "unit", "vm"]);
  for (const s of Object.values(SUITES)) expect(s.steps.length).toBeGreaterThan(0);
});

test("the split wordmark is redrawn to spell the new name, keeping its tags and the space before it", () => {
  expect(redrawWordmark("<span>matt<em>stack</em></span>", "Zinnober")).toBe("<span>Zinn<em>ober</em></span>");
  expect(redrawWordmark("<b>matt<em>stack</em></b><h1>matt<em>stack</em></h1>", "Zinnober")).toBe("<b>Zinn<em>ober</em></b><h1>Zinn<em>ober</em></h1>");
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
  expect(() => parseArgs(["--dir"])).toThrow("--dir needs a value");
});

test("--dir puts the rehearsal's folder there, so CI never has to move TMPDIR under the suites", () => {
  expect(parseArgs(["--dir", "/runner/temp"]).dir).toBe("/runner/temp");
  expect(parseArgs([]).dir).toBeUndefined();
});

test("a relative --dir is made absolute, so the copy's alternates path resolves from its object dir", () => {
  expect(parseArgs(["--dir", "../rehearsal-temp"]).dir).toBe(resolve("../rehearsal-temp"));
});

test("the dep fetch gets whichever GitHub token the operator set, GITHUB_TOKEN included", () => {
  expect(githubTokens({ GH_TOKEN: "a" })).toEqual({ GH_TOKEN: "a" });
  expect(githubTokens({ GITHUB_TOKEN: "b" })).toEqual({ GITHUB_TOKEN: "b" });
  expect(githubTokens({ GH_TOKEN: "a", GITHUB_TOKEN: "b", HOME: "/h" })).toEqual({ GH_TOKEN: "a", GITHUB_TOKEN: "b" });
  expect(githubTokens({})).toEqual({});
});

test("the apps suite runs turbo at a concurrency a three-core Mac runner keeps inside the tests' timeouts", () => {
  expect(SUITES.apps.steps).toEqual([["scripts/turbo.sh", "test", "--continue", "--concurrency=2", "--output-logs=errors-only"]]);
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

test("an interrupted rehearsal kills the running step's process group and exits 130", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-int-"));
  dirs.push(dir);
  const pidFile = join(dir, "child.pid");
  const script = join(dir, "run.ts");
  writeFileSync(
    script,
    `import { runStep } from ${JSON.stringify(join(import.meta.dir, "../ci/rename-rehearsal.ts"))};\n` +
      `await runStep(["bash", "-c", "sleep 60 & echo $! > ${pidFile}; wait"], ${JSON.stringify(dir)}, {}, ${JSON.stringify(join(dir, "step.log"))}, 60000);\n`,
  );
  const proc = Bun.spawn(["bun", script], { env: childEnv(), stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 100 && !existsSync(pidFile); i++) await Bun.sleep(100);
  const child = Number(readFileSync(pidFile, "utf8"));
  proc.kill("SIGINT");
  expect(await proc.exited).toBe(130);
  await Bun.sleep(200);
  expect(() => process.kill(child, 0)).toThrow();
  expect(readFileSync(join(dir, "step.log"), "utf8")).toContain("[interrupted]");
});

test("a step sees the GitHub token only when it is passed in, and only the dep fetch gets it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-tok-"));
  dirs.push(dir);
  const log = join(dir, "s.log");
  const saved = process.env.GH_TOKEN;
  const savedRoot = process.env.RT_DEPS_ROOT;
  process.env.GH_TOKEN = "secret";
  process.env.RT_DEPS_ROOT = "/elsewhere";
  try {
    await runStep(["bash", "-c", "echo token=${GH_TOKEN:-none} root=${RT_DEPS_ROOT:-unset}"], dir, {}, log, 10000);
    await runStep(["bash", "-c", "echo token=${GH_TOKEN:-none}"], dir, { GH_TOKEN: "passed" }, log, 10000);
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved;
    if (savedRoot === undefined) delete process.env.RT_DEPS_ROOT;
    else process.env.RT_DEPS_ROOT = savedRoot;
  }
  const text = readFileSync(log, "utf8");
  expect(text).toContain("token=none root=unset");
  expect(text).toContain("token=passed");
  expect(text).not.toContain("token=secret");
  expect(SUITES.swift.tokenStep?.join(" ")).toContain("scripts/fetch-deps.sh");
  expect(SUITES.swift.prepare).toContain(SUITES.swift.tokenStep!);
  expect(Object.entries(SUITES).filter(([, s]) => s.tokenStep).map(([id]) => id)).toEqual(["swift"]);
});

test("the Swift suite fetches its deps into a cache of its own, outside the user's", () => {
  expect(SUITES.swift.prepare![0]!.join(" ")).toContain('RT_DEPS_CACHE="$PWD/../deps-cache" scripts/fetch-deps.sh arm64');
});

test("the snapshot's objects stay in the scratch dir: the source repo never stores uncommitted contents", () => {
  const { src, scratch, copy } = repo({ "a.txt": "committed" });
  writeFileSync(join(src, "b.txt"), "untracked secret");

  prepareCopy(src, copy, scratch);

  const head = git(copy, "rev-parse", "HEAD").trim();
  const blob = git(copy, "rev-parse", "HEAD:b.txt").trim();
  expect(readFileSync(join(copy, "b.txt"), "utf8")).toBe("untracked secret");
  for (const sha of [head, blob]) {
    expect(Bun.spawnSync(["git", "cat-file", "-e", sha], { cwd: src, env: childEnv() }).exitCode).not.toBe(0);
  }
});

test("insideCopy gives the real path of a file in the copy and refuses one that resolves outside it", () => {
  const copy = mkdtempSync(join(tmpdir(), "rehearsal-copy-"));
  const ext = mkdtempSync(join(tmpdir(), "rehearsal-ext-"));
  dirs.push(copy, ext);
  writeFileSync(join(ext, "allow.txt"), "outside");
  writeFileSync(join(copy, "real.txt"), "inside");
  symlinkSync(join(ext, "allow.txt"), join(copy, "allow.txt"));

  expect(insideCopy(copy, "real.txt")).toBe(join(realpathSync(copy), "real.txt"));
  expect(() => insideCopy(copy, "allow.txt")).toThrow("resolves outside the copy");
});

test("a kept copy keeps a staged edit after the source resets it and prunes the blob", () => {
  const { src, scratch, copy } = repo({ "a.txt": "committed" });
  writeFileSync(join(src, "a.txt"), "staged edit");
  git(src, "add", "a.txt");

  prepareCopy(src, copy, scratch);
  git(src, "reset", "-q", "--hard");
  git(src, "-c", "gc.reflogExpire=now", "-c", "gc.reflogExpireUnreachable=now", "gc", "-q", "--prune=now");

  expect(git(copy, "cat-file", "-p", "HEAD:a.txt")).toBe("staged edit");
});

test("a copy of a blobless clone reads an old tag's file, fetching it the way the source would", () => {
  const { src: full } = repo({ "a.txt": "old" });
  git(full, "tag", "v1");
  writeFileSync(join(full, "a.txt"), "new");
  git(full, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "next");
  git(full, "config", "uploadpack.allowFilter", "true");
  const parent = mkdtempSync(join(tmpdir(), "rehearsal-partial-"));
  dirs.push(parent);
  const src = join(parent, "src");
  git(parent, "clone", "-q", "--filter=blob:none", `file://${full}`, src);
  expect(git(src, "config", "remote.origin.promisor").trim()).toBe("true");
  const scratch = join(parent, "scratch");
  mkdirSync(scratch);

  prepareCopy(src, join(scratch, "tree"), scratch);

  expect(git(join(scratch, "tree"), "show", "v1:a.txt")).toBe("old");
});

test("a suite whose preparation fails runs none of its steps, and its log says why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-suite-"));
  dirs.push(dir);
  const log = join(dir, "s.log");
  writeFileSync(log, "");
  const ok = await runSuite({ prepare: [["bash", "-c", "exit 3"]], steps: [["bash", "-c", "echo ran-the-tests"]] }, dir, log, {});
  expect(ok).toBe(false);
  const text = readFileSync(log, "utf8");
  expect(text).not.toContain("ran-the-tests");
  expect(text).toContain("[skipped: the suite's preparation failed]");
});

test("a failed step still lets the suite's other steps run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-suite-"));
  dirs.push(dir);
  const log = join(dir, "s.log");
  writeFileSync(log, "");
  const ok = await runSuite({ steps: [["bash", "-c", "exit 1"], ["bash", "-c", "echo second-ran"]] }, dir, log, {});
  expect(ok).toBe(false);
  expect(readFileSync(log, "utf8")).toContain("second-ran");
});

test("the Swift and deck DOM suites prepare before they test", () => {
  expect(SUITES.swift.steps.map((s) => s.join(" "))).toEqual(["swift run --package-path rt-tray mattstack-checks"]);
  expect(SUITES["deck-dom"].prepare?.[0]?.join(" ")).toContain("playwright install chromium");
});
