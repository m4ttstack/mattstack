import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { LOCK_REL, readLock } from "../../lib/skills/compiled-lock.ts";
import { inputHash } from "../../lib/skills/render.ts";
import { HUSKS_MIN_ENGINE } from "../../lib/skills/team-params.ts";
import { captureSkills, seedTwoVerbPack, setTwoVerbPackVersion } from "../../lib/skills/__tests__/helpers.ts";
import { childEnv } from "../../lib/subprocess.ts";
import { renderPlain } from "../../lib/ui/out-plain.ts";
import * as out from "../../lib/ui/out.ts";
import { originOfDir } from "../../lib/skills/origin.ts";
import { ORG_LAYOUT } from "../../lib/team/org-marker.ts";
import { compileBlocks, compileFailure, misplacedFailure, skillsCompile, staleEngineFailure } from "../skills.ts";
import { brand } from "../../packages/brand/src/index.ts";

const PIPELINE_FIX = join(import.meta.dir, "..", "..", "lib", "skills", "__tests__", "fixtures", "compile-native");

test("a compile lists each verb, with its warnings under it", () => {
  expect(
    renderPlain(
      compileBlocks(
        [
          { name: "watch-ci", side: "skills", files: 3, warnings: ["slot forge is bound but unused"] },
          { name: "ship", side: "attachments", files: 1, warnings: [] },
        ],
        true,
      ),
    ),
  ).toBe("[warning] Compiled watch-ci  3 files in skills/\n  note: slot forge is bound but unused\n[ok] Compiled ship  1 file in attachments/\n");
});

test("a row with only informational notes is done, and the note is not labelled twice", () => {
  expect(
    renderPlain(compileBlocks([{ name: "watch-ci", side: "skills", files: 1, warnings: ["note: acme:qa-gates is surface-internal; inlined"] }], true)),
  ).toBe("[ok] Compiled watch-ci  1 file in skills/\n  note: acme:qa-gates is surface-internal; inlined\n");
});

test("two warnings are one note, one line each", () => {
  expect(renderPlain(compileBlocks([{ name: "watch-ci", side: "skills", files: 2, warnings: ["first thing", "note: second thing"] }], true))).toBe(
    "[warning] Compiled watch-ci  2 files in skills/\n  note: first thing\n        second thing\n",
  );
});

test("a dry run says what it would write", () => {
  expect(renderPlain(compileBlocks([{ name: "watch-ci", side: "skills", files: 3, warnings: [] }], false))).toBe("[not yet] watch-ci  would write 3 files\n");
});

test("an empty compile says so", () => {
  expect(renderPlain(compileBlocks([], true))).toBe("[skipped] Nothing to compile  this pack has no verbs\n");
});

test("compile failures are one failure with every message under it", () => {
  expect(renderPlain([out.failure(compileFailure(['verb "a": slot "forge" has no binding', 'verb "b": engine not found']))])).toBe(
    '2 verbs did not compile\n  verb "a": slot "forge" has no binding\n  verb "b": engine not found\n',
  );
  expect(compileFailure(["only one"]).title).toBe("1 verb did not compile");
});

test("a compile that met an engine with no block tree names the plugin update", () => {
  const line = 'verb "ship": loadStepSource: engine "ship" at /x/ship has no index.block.md; an engine is a block tree';
  expect(renderPlain([out.failure(compileFailure([line], true))])).toBe(
    "1 verb did not compile\n" +
      `  why: Its skills are single SKILL.md files, and this rt compiles only block trees. Update the plugin, or update the ${brand.displayName} app, which updates it.\n` +
      "  next: claude plugin update mattstack@mattstack\n" +
      `  ${line}\n`,
  );
  expect(renderPlain([out.failure(staleEngineFailure(line))])).toStartWith("The installed mattstack plugin is older than this rt\n");
});

test("a misplaced skill names the fix", () => {
  expect(renderPlain([out.failure(misplacedFailure(["helper"]))])).toBe(
    "helper is in the wrong folder\n  why: A skill's folder has to match whether it is public or internal.\n  next: rt skills surface apply\n",
  );
  expect(renderPlain([out.failure(misplacedFailure(["a", "b"]))])).toBe(
    "2 skills are in the wrong folder\n  why: A skill's folder has to match whether it is public or internal.\n  next: rt skills surface apply\n  a\n  b\n",
  );
});

test("field-contract failures are titled as such, not counted as verbs, and keep their exact words", () => {
  const line = 'field contract: attachments/stage-plan/SKILL.md:3 reads "extra.plan-verdict", which nothing in this pack writes';
  expect(renderPlain([out.failure(compileFailure([line]))])).toBe(`1 field-contract error\n  ${line}\n`);
  expect(compileFailure([line, line]).title).toBe("2 field-contract errors");
});

describe("the compiled lock", () => {
  const made: string[] = [];
  afterEach(() => {
    for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
    process.exitCode = 0;
  });

  async function compile(flags: string[]): Promise<void> {
    const io = captureSkills();
    try {
      await skillsCompile(flags);
    } finally {
      io.restore();
    }
    expect(Number(process.exitCode ?? 0)).toBe(0);
  }

  const inRepo = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: "pipe", env: childEnv() }).toString();

  test("a version-only bump changes only plugin.json and the lock", async () => {
    const { packDir, flags } = seedTwoVerbPack(made);
    inRepo(packDir, "init", "-q");
    await compile(flags);
    expect(readLock(packDir).targets["skills/alpha"]).toEqual({ acme: "0.4.11", mattstack: "1.0.0" });
    expect(readFileSync(join(packDir, "skills", "alpha", "SKILL.md"), "utf8")).toContain("For guide, invoke the `acme:guide` skill when this flow needs it.");
    inRepo(packDir, "add", "-A");
    inRepo(packDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "compile");

    setTwoVerbPackVersion(packDir, "0.4.12");
    await compile(flags);
    expect(inRepo(packDir, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" M .claude-plugin/plugin.json", ` M ${LOCK_REL}`]);
    expect(readLock(packDir).targets["skills/beta"]).toEqual({ acme: "0.4.12", mattstack: "1.0.0" });
  });

  const commitAll = (dir: string, message: string) => {
    inRepo(dir, "add", "-A");
    inRepo(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", message);
  };

  /** The compile-native fixture: a keyed pack with a `work` pipeline, compiled against a mattstack dir beside it. */
  function seedPipelinePack(): { pack: string; ms: string; flags: string[] } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-lock-pipeline-")));
    made.push(root);
    cpSync(PIPELINE_FIX, root, { recursive: true });
    const pack = join(root, "pack");
    const ms = join(root, "mattstack-home");
    return { pack, ms, flags: ["--pack-dir", pack, "--mattstack-dir", ms, "--manifest", join(ms, "repos", "my-repo", "skills.jsonc")] };
  }

  test("a version-only bump changes only plugin.json and the lock, with keys and a pipeline", async () => {
    const { pack, flags } = seedPipelinePack();
    inRepo(pack, "init", "-q");
    await compile(flags);
    const work = readFileSync(join(pack, "skills", "work", "SKILL.md"), "utf8");
    expect(work).toContain('"feature": "--repo my-repo --work-type feature --pipeline feature"');
    expect(work).toContain('"read": "@stage-plan/SKILL.md"');
    commitAll(pack, "compile");
    writeFileSync(join(pack, "NOTES.md"), "another team's change\n");
    commitAll(pack, "unrelated");

    writeFileSync(join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "acme", version: "0.1.1" }));
    await compile(flags);
    expect(inRepo(pack, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" M .claude-plugin/plugin.json", ` M ${LOCK_REL}`]);
  });

  test("mattstack compiled from a checkout keeps its sha and dirty bit beside the plain version", async () => {
    const { pack, ms, flags } = seedPipelinePack();
    inRepo(ms, "init", "-q");
    commitAll(ms, "mattstack");
    const head = inRepo(ms, "rev-parse", "--short", "HEAD").trim();
    await compile(flags);
    let lock = readLock(pack);
    expect(lock.targets["skills/work"]?.mattstack).toBe("1.0.0");
    expect(lock.mattstackSha["skills/work"]).toBe(head);
    expect(lock.mattstackDirty["skills/work"]).toBe(0);

    writeFileSync(join(ms, "plugins", "mattstack", "WIP.md"), "uncommitted\n");
    await compile(flags);
    lock = readLock(pack);
    expect(lock.mattstackSha["skills/work"]).toBe(head);
    expect(lock.mattstackDirty["skills/work"]).toBe(1);
  });

  test("a --verb compile leaves other targets' lock entries alone", async () => {
    const { packDir, flags } = seedTwoVerbPack(made);
    await compile(flags);
    setTwoVerbPackVersion(packDir, "0.4.12");
    await compile([...flags, "--verb", "alpha"]);
    const lock = readLock(packDir);
    expect(lock.targets["skills/alpha"]).toEqual({ acme: "0.4.12", mattstack: "1.0.0" });
    expect(lock.targets["skills/beta"]).toEqual({ acme: "0.4.11", mattstack: "1.0.0" });
    expect(readFileSync(join(packDir, "skills", "beta", "SKILL.md"), "utf8")).not.toContain("version=");
  });

  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  function seedOrgBasePack(): { packDir: string; baseDir: string; flags: string[] } {
    const mattstackDir = realpathSync(mkdtempSync(join(tmpdir(), "rt-org-base-")));
    made.push(mattstackDir);
    put(join(mattstackDir, "plugins", "mattstack", ".claude-plugin", "plugin.json"), JSON.stringify({ version: "1.0.0" }));
    const orgRoot = join(mattstackDir, "orgs", "acme");
    put(join(orgRoot, ".git", "config"), "");
    put(join(orgRoot, "mattstack", "mattstack.jsonc"), JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }));
    const baseDir = join(orgRoot, "mattstack", "org", "packs", "acme-base");
    put(join(baseDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "acme-base", version: "0.1.0" }));
    put(join(baseDir, "pack", "skills.jsonc"), JSON.stringify({ base: true }));
    put(join(baseDir, "attachments", "dev-servers", "SKILL.md"), "---\nname: dev-servers\ndescription: Servers\n---\nServers.\n");
    const packDir = join(orgRoot, "mattstack", "teams", "widgets", "plugin");
    put(join(packDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "widgets", version: "0.4.11" }));
    put(join(packDir, "pack", "skills.jsonc"), JSON.stringify({ extends: "acme-base" }));
    return { packDir, baseDir, flags: ["--team", "widgets", "--pack-dir", packDir, "--mattstack-dir", mattstackDir] };
  }

  const setBaseVersion = (baseDir: string, version: string) =>
    put(join(baseDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "acme-base", version }));

  test("an org base bump changes only the lock", async () => {
    const { packDir, baseDir, flags } = seedOrgBasePack();
    inRepo(packDir, "init", "-q");
    await compile(flags);
    expect(readLock(packDir).bases).toEqual({ "acme-base": "0.1.0" });
    expect(JSON.parse(readFileSync(join(packDir, "attachments", "dev-servers", "compiled.json"), "utf8"))).not.toHaveProperty("version");
    inRepo(packDir, "add", "-A");
    inRepo(packDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "compile");

    setBaseVersion(baseDir, "0.2.0");
    await compile(flags);
    expect(inRepo(packDir, "status", "--porcelain").split("\n").filter(Boolean)).toEqual([` M ${LOCK_REL}`]);
    expect(readLock(packDir).bases).toEqual({ "acme-base": "0.2.0" });
    expect(originOfDir(join(packDir, "attachments", "dev-servers"))).toEqual({ origin: "base", base: "acme-base", baseVersion: "0.2.0" });
  });

  test("a compile that emits no base copy keeps the base version", async () => {
    const { packDir, baseDir, flags } = seedOrgBasePack();
    await compile(flags);
    rmSync(join(baseDir, "attachments"), { recursive: true });
    setBaseVersion(baseDir, "0.2.0");
    await compile(flags);
    expect(readLock(packDir).bases).toEqual({ "acme-base": "0.1.0" });
  });

  const optIn = (pack: string) => put(join(pack, "pack", "skills.jsonc"), JSON.stringify({ husks: true }));
  const setMattstackVersion = (ms: string, version: string) =>
    put(join(ms, "plugins", "mattstack", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mattstack", version }));
  const status = (dir: string) => inRepo(dir, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).sort();
  const husk = (id: string) => `Before anything else, call \`mcp__mattstack__load_skill {skill: "${id}", dir: "<this skill's directory>"}\`.`;

  function filesOf(dir: string, prefix = ""): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? filesOf(join(dir, e.name), `${prefix}${e.name}/`) : [`${prefix}${e.name}`]);
  }

  test("a husk pack commits only husks", async () => {
    const { pack, flags } = seedPipelinePack();
    await compile(flags);
    expect(existsSync(join(pack, "attachments", "stage-plan", "parts"))).toBe(true);
    optIn(pack);
    await compile(flags);

    const units = [...filesOf(join(pack, "skills")).map((f) => `skills/${f}`), ...filesOf(join(pack, "attachments")).map((f) => `attachments/${f}`)].sort();
    expect(units).toEqual([
      "attachments/plan-policy/SKILL.md",
      "attachments/stage-implement/SKILL.md",
      "attachments/stage-plan/SKILL.md",
      "attachments/stage-ship/SKILL.md",
      "skills/work/SKILL.md",
    ]);
    const work = readFileSync(join(pack, "skills", "work", "SKILL.md"), "utf8");
    expect(work).toContain(husk("acme:work"));
    expect(work).toContain('  - "mcp__mattstack__load_skill"');
    expect(work).not.toContain("@stage-plan");
    expect(readFileSync(join(pack, "attachments", "stage-plan", "SKILL.md"), "utf8")).toContain(husk("acme:stage-plan"));
    expect(readFileSync(join(pack, "attachments", "plan-policy", "SKILL.md"), "utf8")).toContain("policy text");

    const lock = readLock(pack);
    expect(lock.targets).toEqual({});
    expect(lock.builtWith).toBe("1.0.0");
    expect(lock.sourcesHash).toBe(inputHash(pack, null, ""));
    expect(JSON.parse(readFileSync(join(pack, "pack", "requires.json"), "utf8"))).toEqual({ minEngine: HUSKS_MIN_ENGINE });
  });

  test("a husk compile's --json lists the files it wrote for each verb", async () => {
    const { pack, flags } = seedPipelinePack();
    optIn(pack);
    const io = captureSkills();
    try {
      await skillsCompile([...flags, "--json"]);
    } finally {
      io.restore();
    }
    expect(Number(process.exitCode ?? 0)).toBe(0);
    const rows = (JSON.parse(io.stdout()) as { verbs: { name: string; side: string; files: { path: string }[] }[] }).verbs;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.files.map((f) => f.path)).toEqual(filesOf(join(pack, row.side, row.name)));
  });

  test("a husk compile leaves inputHash unchanged", async () => {
    const { pack, flags } = seedPipelinePack();
    optIn(pack);
    const before = inputHash(pack, null, "");
    await compile(flags);
    expect(inputHash(pack, null, "")).toBe(before);
  });

  test("a door becomes a husk for its base unit", async () => {
    const { packDir, flags } = seedOrgBasePack();
    put(join(packDir, "pack", "skills.jsonc"), JSON.stringify({ extends: "acme-base", husks: true }));
    put(join(packDir, "pack", "surface.jsonc"), JSON.stringify({ public: ["dev-servers"] }));
    await compile(flags);
    await compile(flags);
    expect(filesOf(join(packDir, "skills"))).toEqual(["dev-servers/SKILL.md"]);
    expect(existsSync(join(packDir, "attachments"))).toBe(false);
    const door = readFileSync(join(packDir, "skills", "dev-servers", "SKILL.md"), "utf8");
    expect(door).toContain('description: "Servers"');
    expect(door).toContain(husk("widgets:dev-servers"));
    expect(readLock(packDir).bases).toEqual({ "acme-base": "0.1.0" });

    put(join(packDir, "pack", "surface.jsonc"), JSON.stringify({ public: [] }));
    await compile(flags);
    expect(existsSync(join(packDir, "skills", "dev-servers"))).toBe(false);
  });

  test("an ordinary fill edit leaves pack/requires.json unchanged", async () => {
    const { pack, flags } = seedPipelinePack();
    optIn(pack);
    inRepo(pack, "init", "-q");
    await compile(flags);
    commitAll(pack, "compile");
    const policy = join(pack, "attachments", "plan-policy", "SKILL.md");
    writeFileSync(policy, readFileSync(policy, "utf8").replace("policy text", "sharper policy text"));
    await compile(flags);
    expect(status(pack)).toEqual([" M attachments/plan-policy/SKILL.md", ` M ${LOCK_REL}`]);
  });

  test("a mattstack version bump changes no committed file in a husk pack", async () => {
    const { pack, ms, flags } = seedPipelinePack();
    optIn(pack);
    inRepo(pack, "init", "-q");
    await compile(flags);
    commitAll(pack, "compile");
    setMattstackVersion(ms, "1.0.1");
    await compile(flags);
    expect(status(pack)).toEqual([]);
  });

  test("turning husks off drops builtWith and sourcesHash from the lock", async () => {
    const { pack, flags } = seedPipelinePack();
    optIn(pack);
    await compile(flags);
    expect(readLock(pack).builtWith).toBe("1.0.0");
    put(join(pack, "pack", "skills.jsonc"), JSON.stringify({ husks: false }));
    await compile(flags);
    const lock = readLock(pack);
    expect(lock.builtWith).toBeUndefined();
    expect(lock.sourcesHash).toBeUndefined();
    expect(lock.targets["skills/work"]).toEqual({ mattstack: "1.0.0" });
    expect(readFileSync(join(pack, "skills", "work", "SKILL.md"), "utf8")).toContain('"read": "@stage-plan/SKILL.md"');
  });

  test("builtWith moves only when a source changes", async () => {
    const { pack, ms, flags } = seedPipelinePack();
    optIn(pack);
    await compile(flags);
    expect(readLock(pack).builtWith).toBe("1.0.0");
    setMattstackVersion(ms, "1.0.1");
    await compile(flags);
    expect(readLock(pack).builtWith).toBe("1.0.0");
    put(join(pack, "attachments", "plan-policy", "SKILL.md"), readFileSync(join(pack, "attachments", "plan-policy", "SKILL.md"), "utf8") + "\nmore\n");
    await compile(flags);
    expect(readLock(pack).builtWith).toBe("1.0.1");
    expect(readLock(pack).sourcesHash).toBe(inputHash(pack, null, ""));
  });
});
