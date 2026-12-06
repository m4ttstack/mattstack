/**
 * During the horsey rename an install may be named horsey.app or
 * mattstack.app (and horsey-dev.app or mattstack-dev.app). Code that finds
 * the app by one of those names breaks the moment an install renames itself,
 * so every lookup goes through the either-name helpers in lib/rt-paths.ts
 * and their Swift twins. This fails on a TS or Swift source line that names
 * one app file as a path segment or a quoted name, or an /Applications/mattstack
 * path, unless the allowlist below says why that line may. Named no-* so it
 * runs on every PR.
 */

import { expect, test } from "bun:test";
import { resolve } from "path";
import { childEnv } from "../../lib/subprocess.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

const PATHSPECS = [
  "*.ts",
  "*.tsx",
  "*.swift",
  ":!*__tests__*",
  ":!*.test.ts",
  ":!*.test.tsx",
  ":!*Tests*",
  ":!docs",
  ":!sites",
];

const SEGMENT = /(?:^|[/"'`])(?:horsey|mattstack)(?:-dev)?\\?\.app(?=$|[/"'`])/;
const APPLICATIONS = /\/Applications\/(?:horsey|mattstack)/;
/** The name built from the executable's constant: `${TRAY_APP_NAME}.app`, TRAY_APP_NAME + ".app". */
const BUILT = /TRAY_APP_NAME\}?\s*\+?\s*["'`]?\.app/;
/** The single-name constants: a lookup through one finds only that name. */
const CONSTANT = /\b(?:DEV_)?TRAY_APP_BUNDLE\b(?!S)|\b(?:PROD|DEV)_APP_PATH\b/;
const GREP_TERMS = ["(horsey|mattstack)(-dev)?\\\\?\\.app", "/Applications/(horsey|mattstack)", "TRAY_APP_NAME", "TRAY_APP_BUNDLE", "_APP_PATH"];

const isLookup = (code: string) => SEGMENT.test(code) || APPLICATIONS.test(code) || BUILT.test(code) || CONSTANT.test(code);
const isImport = (code: string) => /^\s*(import|export)\s.*\bfrom\s/.test(code) || /^\s*import\s/.test(code);

interface Allowed {
  path: string;
  contains: string;
  reason: string;
}

const LISTS = "the either-name lists, new name first";
const WRITTEN = "the name a build or install writes, which stays mattstack until a later release";
const COPY = "copy, plan 3";

const ALLOWED: Allowed[] = [
  { path: "lib/rt-paths.ts", contains: 'TRAY_APP_BUNDLE = "mattstack.app"', reason: WRITTEN },
  { path: "lib/rt-paths.ts", contains: 'DEV_TRAY_APP_BUNDLE = "mattstack-dev.app"', reason: WRITTEN },
  { path: "lib/rt-paths.ts", contains: 'TRAY_APP_BUNDLES: readonly string[] = ["horsey.app", "mattstack.app"]', reason: LISTS },
  { path: "lib/rt-paths.ts", contains: 'DEV_TRAY_APP_BUNDLES: readonly string[] = ["horsey-dev.app", "mattstack-dev.app"]', reason: LISTS },
  { path: "lib/rt-paths.ts", contains: 'join(home(), "Applications", "mattstack.app")', reason: "legacyUserAppPath: the phase-1 install location post-install sweeps" },
  { path: "lib/release/app-swap.ts", contains: 'PROD_APP_PATH = "/Applications/mattstack.app"', reason: WRITTEN },
  { path: "lib/release/app-swap.ts", contains: 'DEV_APP_PATH = "/Applications/mattstack-dev.app"', reason: WRITTEN },
  { path: "lib/release/dev-app-stage.ts", contains: "`${scratch}/rt-tray/mattstack-dev.app`", reason: WRITTEN },
  { path: "lib/release/dev-app-stage.ts", contains: "`${incoming}/mattstack-dev.app`", reason: WRITTEN },
  { path: "lib/release/dev-app-stage.ts", contains: "`${paths.stagedDir}/mattstack-dev.app`", reason: WRITTEN },
  { path: "lib/release/dev-publish.ts", contains: 'join(input.bundleDir, "rt-tray", "mattstack-dev.app")', reason: WRITTEN },
  { path: "lib/release/dev-publish.ts", contains: '"rt-tray/mattstack-dev.app"', reason: WRITTEN },
  { path: "rt-tray/Sources-core/Flavor/FlavorLaunch.swift", contains: 'prodLinkSuffixes = ["/horsey.app/Contents/MacOS/rt", "/mattstack.app/Contents/MacOS/rt"]', reason: LISTS },
  { path: "rt-tray/Sources-core/Launch/StagedDevApp.swift", contains: 'names = ["horsey-dev.app", "mattstack-dev.app"]', reason: LISTS },
  { path: "lib/rt-paths.ts", contains: 'installedTrayAppPath("prod", exists) ?? join("/Applications", TRAY_APP_BUNDLE)', reason: "trayAppPath: where a fresh install goes once the either-name lookup finds nothing" },
  { path: "lib/rt-paths.ts", contains: 'installedTrayAppPath("dev", exists) ?? join("/Applications", DEV_TRAY_APP_BUNDLE)', reason: "devTrayAppPath: where a fresh install goes once the either-name lookup finds nothing" },
  { path: "lib/release/app-swap.ts", contains: 'return flavor === "dev" ? DEV_APP_PATH : PROD_APP_PATH;', reason: "installedAppPath: the fallback once neither name is in /Applications" },
  { path: "lib/release/app-swap.ts", contains: "destPath: string = DEV_APP_PATH", reason: "swapDevApp's default target; every caller passes the found path" },
  { path: "lib/dev/dev-app.ts", contains: 'p.exec(["ditto", app, DEV_APP_PATH]', reason: `${WRITTEN}: a fresh install when no dev app is on disk` },
  { path: "commands/flavor.ts", contains: "`${TRAY_APP_BUNDLE} is not installed, so there is no compiled rt", reason: COPY },
  { path: "commands/flavor.ts", contains: "title: `${TRAY_APP_BUNDLE} is not installed`", reason: COPY },
  { path: "lib/flavor.ts", contains: 'const app = flavor === "dev" ? "horsey-dev.app" : "horsey.app"', reason: "the version banner's words, never a lookup" },
  { path: "rt-tray/Sources-core/Flavor/FlavorHandoff.swift", contains: 'flavor == "dev" ? "horsey-dev.app" : "horsey.app"', reason: "bundleName feeds only the handoff sentences, never a lookup" },
  { path: "lib/setup/validators/rt-health.ts", contains: 'title: "horsey.app"', reason: "the app row's title, never a lookup" },
];

function isComment(code: string): boolean {
  const t = code.trimStart();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*");
}

interface Hit {
  path: string;
  line: number;
  code: string;
}

function hits(): Hit[] {
  const terms = GREP_TERMS.flatMap((t) => ["-e", t]);
  const r = Bun.spawnSync(["git", "grep", "-n", "-E", ...terms, "--", ...PATHSPECS], { cwd: ROOT, env: childEnv() });
  if (r.exitCode === 1) return [];
  if (r.exitCode !== 0) throw new Error(`git grep failed: ${r.stderr.toString()}`);
  return r.stdout
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((raw) => {
      const m = /^([^:]+):(\d+):(.*)$/.exec(raw)!;
      return { path: m[1]!, line: Number(m[2]), code: m[3]! };
    })
    .filter((h) => !isComment(h.code) && !isImport(h.code) && isLookup(h.code));
}

const allowedFor = (h: Hit) => ALLOWED.find((a) => a.path === h.path && h.code.includes(a.contains));

test("no source finds the app by one name", () => {
  const offenders = hits()
    .filter((h) => !allowedFor(h))
    .map((h) => `${h.path}:${h.line}: ${h.code.trim()}`);
  expect(offenders).toEqual([]);
});

test("every allowlist entry still matches a line", () => {
  const found = hits();
  const stale = ALLOWED.filter((a) => !found.some((h) => h.path === a.path && h.code.includes(a.contains))).map((a) => `${a.path}: ${a.contains}`);
  expect(stale).toEqual([]);
});

test("the pattern catches the shapes a lookup takes, and leaves prose and the setting key alone", () => {
  const caught = isLookup;
  expect(caught('const app = "mattstack.app";')).toBe(true);
  expect(caught("const p = `${bundleDir}/rt-tray/mattstack-dev.app`;")).toBe(true);
  expect(caught('join(dir, "mattstack-dev.app")')).toBe(true);
  expect(caught('open("/Applications/mattstack.app/Contents")')).toBe(true);
  expect(caught("runningApp: '/Applications/mattstack-dev.app',")).toBe(true);
  expect(caught('const dir = "/Applications/mattstack" + suffix;')).toBe(true);
  expect(caught("const app = `${DEV_TRAY_APP_NAME}.app`;")).toBe(true);
  expect(caught('const app = TRAY_APP_NAME + ".app";')).toBe(true);
  expect(caught("const re = /\\/mattstack-dev\\.app/;")).toBe(true);
  expect(isComment('#appPath = "/Applications/mattstack.app";')).toBe(false);
  expect(caught('existsSync(join("/Applications", TRAY_APP_BUNDLE))')).toBe(true);
  expect(caught("await seams.exec([\"test\", \"-d\", DEV_APP_PATH])")).toBe(true);
  expect(caught("open ${PROD_APP_PATH}")).toBe(true);
  expect(caught("installedTrayAppPath(\"dev\") ?? join(\"/Applications\", DEV_TRAY_APP_BUNDLE)")).toBe(true);
  expect(caught("for (const name of TRAY_APP_BUNDLES)")).toBe(false);
  expect(caught('existsSync("/Applications/horsey.app")')).toBe(true);
  expect(caught("const dev = 'horsey-dev.app';")).toBe(true);
  expect(caught("The horsey.app name is what plan 2 writes")).toBe(false);
  expect(caught('detail: "mattstack.app is not running"')).toBe(false);
  expect(caught('remedy: "Open mattstack.app, then Retry"')).toBe(false);
  expect(caught('getSetting<string>("mattstack.appPath")')).toBe(false);
  expect(caught("pkill -x ${TRAY_APP_NAME}")).toBe(false);
});
