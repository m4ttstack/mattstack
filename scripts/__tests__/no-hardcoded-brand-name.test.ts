/**
 * The brand name guard: code never spells the product or repo name, it reads
 * brand/brand.json (scripts/brand-guard/areas.ts has the rule per area). Plus
 * the either-name lookup rule: code finds an installed app through the
 * every-name helpers in lib/rt-paths.ts, never through a single-name constant.
 * Named no-* so it runs on every PR.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { childEnv } from "../../lib/subprocess.ts";
import { AREAS, areaFiles, areaOf, failing, fails, leftOver, remaining, rewrittenByRebrand, ROOT, staleAllowlist } from "../brand-guard/areas.ts";
import { rewriteNames, rewriteRepo } from "../lib/brand-names.ts";
import { brand } from "../../packages/brand/src/index.ts";

const IDENTITY_KEYS = ["name", "bin", "exports", "main", "module", "types", "files", "dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "scripts", "publisher"] as const;

/** The identity keys of a package.json that a rebrand to newname/newrepo would change, rewriting line by line as scripts/rebrand.ts does. */
function identityKeysTheRebrandChanges(text: string): string[] {
  const owner = brand.repo.owner;
  const after = text
    .split("\n")
    .map((line) => rewriteRepo(rewriteNames(line, brand.name, "newname", owner), brand.repo.name, "newrepo", owner))
    .join("\n");
  const a = JSON.parse(text) as Record<string, unknown>;
  const b = JSON.parse(after) as Record<string, unknown>;
  return IDENTITY_KEYS.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

const key = (c: { file: string; line: number; text: string }) => `${c.file}:${c.line}: ${c.text}`;

/** Allowlist entries with no `#` reason above them; the file's first line is its header, not a reason. */
function entriesWithoutReason(lines: string[]): string[] {
  let reason = false;
  const bare: string[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    if (line.startsWith("#")) reason = reason || i > 0;
    else if (!reason) bare.push(line);
  });
  return bare;
}

describe("no hard-coded brand name", () => {
  test("a rebrand would rewrite a package.json bin or script named for the product", () => {
    expect(identityKeysTheRebrandChanges(JSON.stringify({ name: "x", bin: { [brand.name]: "./x.ts" } }, null, 2))).toEqual(["bin"]);
  });

  test("a rebrand leaves every rewritten package.json's names, bins, exports, dependencies and scripts alone", () => {
    const files = AREAS.flatMap((a) => areaFiles(a)).filter((f) => f.endsWith("package.json") && rewrittenByRebrand(f, () => ""));
    expect(files.length).toBeGreaterThan(10);
    const changed = files.flatMap((f) => identityKeysTheRebrandChanges(readFileSync(join(ROOT, f), "utf8")).map((k) => `${f}: ${k}`));
    expect(changed).toEqual([]);
  });

  for (const area of AREAS) {
    test(`${area}: no line names the product or repo outside the allowlist`, () => {
      expect(remaining(area).map(key)).toEqual([]);
    });

    test(`${area}: every allowlist entry still matches a line, under a reason`, () => {
      expect(staleAllowlist(area)).toEqual([]);
      const path = join(ROOT, "scripts", "brand-guard", "allowlist", `${area}.txt`);
      let lines: string[] = [];
      try {
        lines = readFileSync(path, "utf8").split("\n");
      } catch {
        return;
      }
      expect(entriesWithoutReason(lines)).toEqual([]);
    });
  }

  test("tray: the project.yml lines scripts/gen-brand.ts writes are not scanned, its identities are", () => {
    const yml = failing("tray").filter((c) => c.file === "rt-tray/project.yml").map((c) => c.text);
    expect(yml.filter((t) => /^(CFBundleName|CFBundleDisplayName|CFBundleURLSchemes|SUFeedURL):/.test(t))).toEqual([]);
    expect(yml).toContain("PRODUCT_NAME: mattstack");
  });

  test("the allowlist is a multiset: a second copy of a kept line still fails", () => {
    const line = { file: "a.ts", line: 1, text: 'x = "mattstack"' };
    const copy = { ...line, line: 2 };
    expect(leftOver([line, copy], ['a.ts:x = "mattstack"']).map((c) => c.line)).toEqual([2]);
  });

  test("the pages the rebrand rewrites are checked in docs mode, so a rebrand leaves the guard green", () => {
    const page = () => `<h1>${brand.name}</h1>`;
    expect(rewrittenByRebrand("sites/home/index.html", page)).toBe(true);
    expect(rewrittenByRebrand("sites/home/index.html", () => "<h1>@@BRAND_NAME@@</h1>")).toBe(false);
    expect(rewrittenByRebrand("README.md", page)).toBe(true);
    expect(rewrittenByRebrand("lib/x.ts", page)).toBe(false);
    expect(rewrittenByRebrand("apps/chat/mattstack.deck.json", page)).toBe(true);
    expect(rewrittenByRebrand("apps/chat/mattstack.json", page)).toBe(true);
    expect(rewrittenByRebrand("apps/chat/index.html", page)).toBe(true);
    expect(rewrittenByRebrand("apps/chat/src/x.html", page)).toBe(false);
    expect(rewrittenByRebrand("packages/glance/package.json", page)).toBe(true);
    expect(rewrittenByRebrand("apps/chat/package.json", page)).toBe(true);
    expect(rewrittenByRebrand("extensions/vscode/rt-context/package.json", page)).toBe(true);
    expect(rewrittenByRebrand("plugins/mattstack/attachments/parameterized-skills/scripts/merge-manifests.sh", page)).toBe(true);
    expect(rewrittenByRebrand("plugins/mattstack/attachments/parameterized-skills/scripts/resolve-args.sh", page)).toBe(false);
    const other = brand.allNames.find((n) => n !== brand.name);
    expect(fails("sites/home/index.html", `<h1>${brand.name}</h1>`, true)).toBe(false);
    // Only a brand with a name in nextNames or previousNames has another name to catch.
    if (other !== undefined) expect(fails("sites/home/index.html", `<h1>${other}</h1>`, true)).toBe(true);
  });

  test("an entry above the first reason, under only the file's header, has no reason", () => {
    expect(entriesWithoutReason(["# Lines kept on purpose", "a.ts:x"])).toEqual(["a.ts:x"]);
    expect(entriesWithoutReason(["# Lines kept on purpose", "# why", "a.ts:x"])).toEqual([]);
  });

  test("areas: plain markdown is docs, history and tests are not scanned", () => {
    expect(areaOf("apps/boxscore/docs/superpowers/design/x/Settings.dc.html")).toBeUndefined();
    expect(areaOf("apps/boxscore/docs/superpowers/design/x/build.mjs")).toBeUndefined();
    expect(areaOf("apps/chat/design/artboards/Main.dc.html")).toBeUndefined();
    expect(areaOf("apps/chat/design/explorations/2026-09-02-at-a-glance/Main.dc.html")).toBeUndefined();
    expect(areaOf("apps/chat/src/app/App.tsx")).toBe("apps");
    expect(areaOf("plugins/mattstack/pack/compiled.lock.json")).toBeUndefined();
    expect(areaOf("plugins/mattstack/hooks/brand.ts")).toBeUndefined();
    expect(areaOf("plugins/mattstack/hooks/load-skill.ts")).toBe("plugins");
    expect(areaOf("packages/brand/README.md")).toBeUndefined();
    expect(areaOf("README.md")).toBe("docs");
    expect(areaOf("plugins/mattstack/plugin/skills/x/SKILL.md")).toBe("docs");
    expect(areaOf("docs/superpowers/specs/x.md")).toBeUndefined();
    expect(areaOf("docs/apps/superpowers/y.md")).toBeUndefined();
    expect(areaOf("packages/p/CHANGELOG.md")).toBeUndefined();
    expect(areaOf("lib/__tests__/x.test.ts")).toBeUndefined();
    expect(areaOf("brand/brand.json")).toBeUndefined();
    expect(areaOf("rt-tray/Sources-core/Brand.swift")).toBeUndefined();
    expect(areaOf("plugins/gate-form/hooks/band.js")).toBeUndefined();
    expect(areaOf("mods/gate-form/src/band.ts")).toBe("plugins");
    expect(areaOf("rt-tray/build.sh")).toBe("scripts");
    expect(areaOf("rt-tray/project.yml")).toBe("tray");
    expect(areaOf("sites/docs/docusaurus.config.ts")).toBe("sites");
    expect(areaOf("lib/setup/x.ts")).toBe("setup");
    expect(areaOf("scripts/brand-guard/allowlist/cli.txt")).toBeUndefined();
    // Generated, with its own freshness check.
    expect(areaOf("packages/rt-client/src/settings/schema.lock.json")).toBeUndefined();
    // Dated docs are records of what was, wherever they sit.
    expect(areaOf("docs/2026-11-01-org-tokens.md")).toBeUndefined();
    expect(areaOf("plugins/mattstack/docs/pre-release/2026-10-02-notes.md")).toBeUndefined();
    expect(areaOf("docs/apps/design/console/2026-10-10-layout.md")).toBeUndefined();
    expect(areaOf(".github/renovate-global.json5")).toBe("scripts");
  });
});

// ── The either-name lookup rule (folded in from no-single-app-name) ──────────

const PATHSPECS = ["*.ts", "*.tsx", "*.swift", ":!*__tests__*", ":!*.test.ts", ":!*.test.tsx", ":!*Tests*", ":!docs", ":!sites"];
/** The name built from the executable's constant: `${TRAY_APP_NAME}.app`, TRAY_APP_NAME + ".app". */
const BUILT = /TRAY_APP_NAME\}?\s*\+?\s*["'`]?\.app/;
/** The single-name constants: a lookup through one finds only that name. */
const CONSTANT = /\b(?:DEV_)?TRAY_APP_BUNDLE\b(?!S)|\b(?:PROD|DEV)_APP_PATH\b/;
const isLookup = (code: string) => BUILT.test(code) || CONSTANT.test(code);
/** The executable's name interpolated into a sentence, not built into a bundle name. */
const SAYS_EXECUTABLE = /\$\{(?:DEV_)?TRAY_APP_NAME\}(?!\s*\.app)/;
const isImport = (code: string) => /^\s*(import|export)\s.*\bfrom\s/.test(code) || /^\s*import\s/.test(code);
const isComment = (code: string) => /^\s*(\/\/|\*|\/\*)/.test(code);

const WRITTEN = "the name a build or install writes";
const LOOKUPS_ALLOWED: { path: string; contains: string; reason: string }[] = [
  { path: "lib/rt-paths.ts", contains: "export const TRAY_APP_BUNDLE =", reason: WRITTEN },
  { path: "lib/rt-paths.ts", contains: "export const DEV_TRAY_APP_BUNDLE =", reason: WRITTEN },
  { path: "lib/rt-paths.ts", contains: 'installedTrayAppPath("prod", exists) ?? join("/Applications", TRAY_APP_BUNDLE)', reason: "trayAppPath: where a fresh install goes once the every-name lookup finds nothing" },
  { path: "lib/rt-paths.ts", contains: 'installedTrayAppPath("dev", exists) ?? join("/Applications", DEV_TRAY_APP_BUNDLE)', reason: "devTrayAppPath: where a fresh install goes once the every-name lookup finds nothing" },
  { path: "lib/release/app-swap.ts", contains: "export const PROD_APP_PATH =", reason: WRITTEN },
  { path: "lib/release/app-swap.ts", contains: "export const DEV_APP_PATH =", reason: WRITTEN },
  { path: "lib/release/app-swap.ts", contains: 'return flavor === "dev" ? DEV_APP_PATH : PROD_APP_PATH;', reason: "installedAppPath: the fallback once no name is in /Applications" },
  { path: "lib/release/app-swap.ts", contains: "destPath: string = DEV_APP_PATH", reason: "swapDevApp's default target; every caller passes the found path" },
  { path: "lib/dev/dev-app.ts", contains: 'p.exec(["ditto", app, DEV_APP_PATH]', reason: `${WRITTEN}: a fresh install when no dev app is on disk` },
  { path: "commands/flavor.ts", contains: "`${TRAY_APP_BUNDLE} is not installed, so there is no compiled rt", reason: "copy naming the bundle" },
  { path: "commands/flavor.ts", contains: "title: `${TRAY_APP_BUNDLE} is not installed`", reason: "copy naming the bundle" },
];

function lookups(): { path: string; line: number; code: string }[] {
  const r = Bun.spawnSync(
    ["git", "grep", "-n", "-E", "-e", "TRAY_APP_NAME", "-e", "TRAY_APP_BUNDLE", "-e", "_APP_PATH", "--", ...PATHSPECS],
    { cwd: ROOT, env: childEnv() }
  );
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
    .filter((h) => !isComment(h.code) && !isImport(h.code) && (isLookup(h.code) || SAYS_EXECUTABLE.test(h.code)));
}

describe("installed apps are found by every name", () => {
  test("no source finds the app through a single-name constant", () => {
    const offenders = lookups()
      .filter((h) => isLookup(h.code))
      .filter((h) => !LOOKUPS_ALLOWED.some((a) => a.path === h.path && h.code.includes(a.contains)))
      .map((h) => `${h.path}:${h.line}: ${h.code.trim()}`);
    expect(offenders).toEqual([]);
  });

  test("every lookup allowlist entry still matches a line", () => {
    const found = lookups();
    expect(LOOKUPS_ALLOWED.filter((a) => !found.some((h) => h.path === a.path && h.code.includes(a.contains))).map((a) => a.contains)).toEqual([]);
  });

  test("no copy says the executable's name, which a rename keeps: copy reads brand.displayName", () => {
    const offenders = lookups()
      .filter((h) => SAYS_EXECUTABLE.test(h.code))
      .map((h) => `${h.path}:${h.line}: ${h.code.trim()}`);
    expect(offenders).toEqual([]);
  });

  test("the lookup rule catches the constant shapes and leaves the every-name lists alone", () => {
    expect(isLookup("const app = `${DEV_TRAY_APP_NAME}.app`;")).toBe(true);
    expect(isLookup('const app = TRAY_APP_NAME + ".app";')).toBe(true);
    expect(isLookup('existsSync(join("/Applications", TRAY_APP_BUNDLE))')).toBe(true);
    expect(isLookup('await seams.exec(["test", "-d", DEV_APP_PATH])')).toBe(true);
    expect(isLookup("for (const name of TRAY_APP_BUNDLES)")).toBe(false);
    expect(isLookup("pkill -x ${TRAY_APP_NAME}")).toBe(false);
  });
});
