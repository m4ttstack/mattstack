import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { check } from "prettier";
import { childEnv } from "../../lib/subprocess.ts";
import { rewrittenByRebrand } from "../brand-guard/areas.ts";
import { applyRename, GENERATORS, generateOrRollBack, planBrandEdit } from "../rebrand.ts";

const LANDING = {
  name: "mattstack",
  displayName: "mattstack",
  repo: { owner: "m4ttstack", name: "mattstack" },
  assets: "brand/mattstack",
  previousNames: [],
  previousRepos: [],
  nextNames: ["nextname"],
};

test("the rebrand regenerates the settings schema lock, whose descriptions read the brand", () => {
  expect(GENERATORS).toContainEqual(["cli.ts", "settings", "schema", "lock"]);
});

test("the rebrand rebuilds the plugins' hook bundles, which carry the brand", () => {
  expect(GENERATORS).toContainEqual(["scripts/mods/build.ts", "build", "--no-validate"]);
});

test("the rebrand regenerates the MCP tools reference and deck's board bundle, which carry the brand", () => {
  expect(GENERATORS).toContainEqual(["scripts/gen-mcp-reference.ts"]);
  expect(GENERATORS).toContainEqual(["run", "--cwd", "apps/deck", "build:board"]);
});

test("a generated file is regenerated, never also rewritten as text", () => {
  expect(rewrittenByRebrand("plugins/mattstack/attachments/mcp-tools/reference.md", () => "")).toBe(false);
});

test("the rebrand regenerates the rt command reference and rewrites only its hand-written pages", () => {
  expect(GENERATORS).toContainEqual(["scripts/gen-docs.ts"]);
  expect(rewrittenByRebrand("sites/docs/docs/rt/reference/dev/index.mdx", () => "")).toBe(false);
  expect(rewrittenByRebrand("sites/docs/docs/rt/reference/global.mdx", () => "")).toBe(true);
  expect(rewrittenByRebrand("sites/docs/docs/rt/reference/_partials/agent.mdx", () => "")).toBe(true);
});

describe("planBrandEdit", () => {
  test("a new name becomes current and the old one moves to previousNames", () => {
    const next = planBrandEdit(LANDING, { name: "Newname" });
    expect(next.name).toBe("newname");
    expect(next.displayName).toBe("Newname");
    expect(next.previousNames).toEqual(["mattstack"]);
    expect(next.nextNames).toEqual(["nextname"]);
  });

  test("a name from nextNames leaves it", () => {
    const next = planBrandEdit(LANDING, { name: "nextname" });
    expect(next.name).toBe("nextname");
    expect(next.nextNames).toEqual([]);
    expect(next.previousNames).toEqual(["mattstack"]);
  });

  test("a repo rename moves the old repo to previousRepos", () => {
    const next = planBrandEdit(LANDING, { repo: "newrepo" });
    expect(next.repo.name).toBe("newrepo");
    expect(next.previousRepos).toEqual(["mattstack"]);
    expect(next.name).toBe("mattstack");
  });
});

const SCRIPT = join(import.meta.dir, "..", "rebrand.ts");
const README = "Install mattstack to ~/.mattstack from github.com/m4ttstack/mattstack\n";
const IDENTITIES = [
  '- "plugins/mattstack/**"',
  "Set mattstack.activeTeam in mattstack/mattstack.jsonc",
  "claude plugin install mattstack@mattstack",
  "",
].join("\n");
const KEPT = "Open mattstack, a line kept on purpose\n";
const HISTORY = ["docs/superpowers/specs/x.md", "docs/apps/superpowers/y.md", "packages/p/CHANGELOG.md"];
let root = "";

const CLONE = [
  "$ git clone https://github.com/m4ttstack/mattstack.git",
  "$ cd mattstack   # the workspace root",
  "Work in ~/Documents/GitHub/mattstack/apps, beside ~/Documents/GitHub/mattstack-marketplace",
  "",
].join("\n");

function fixture(extra: Record<string, string> = {}): string {
  root = mkdtempSync(join(tmpdir(), "rebrand-"));
  const files: Record<string, string> = {
    "brand/brand.json": `${JSON.stringify(LANDING, null, 2)}\n`,
    "README.md": README,
    ".claude/rules/x.md": IDENTITIES,
    "docs/kept.md": KEPT,
    "docs/clone.md": CLONE,
    "scripts/brand-guard/allowlist/docs.txt":
      "# Lines kept on purpose\n# a test reason\ndocs/kept.md:Open mattstack, a line kept on purpose\n# the clone's folder\ndocs/clone.md:$ cd mattstack   # the workspace root\n",
    ...Object.fromEntries(HISTORY.map((f) => [f, "mattstack\n"])),
    ...extra,
  };
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, f)), { recursive: true });
    writeFileSync(join(root, f), body);
  }
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, env: childEnv() });
  git("init", "-q");
  git("add", "-A");
  return root;
}

function rebrand(...args: string[]) {
  const r = Bun.spawnSync(["bun", SCRIPT, ...args, "--root", root, "--no-generate"], { env: childEnv() });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const read = (f: string) => readFileSync(join(root, f), "utf8");

describe("bun scripts/rebrand.ts", () => {
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("--dry-run writes nothing", () => {
    fixture();
    const r = rebrand("Newname", "--dry-run");
    expect(r.code).toBe(0);
    expect(r.out).toContain("changed 1 lines in 1 files");
    expect(read("README.md")).toBe(README);
    expect(JSON.parse(read("brand/brand.json")).name).toBe("mattstack");
  });

  test("rewrites plain markdown and the brand file, never history, identities or the repo slug", () => {
    fixture();
    const r = rebrand("Newname");
    expect(r.code).toBe(0);
    expect(read("README.md")).toBe("Install newname to ~/.mattstack from github.com/m4ttstack/mattstack\n");
    for (const f of HISTORY) expect(read(f)).toBe("mattstack\n");
    expect(read(".claude/rules/x.md")).toBe(IDENTITIES);
    expect(read("docs/kept.md")).toBe(KEPT);
    expect(r.out).toContain("skipped docs/kept.md:1: Open mattstack, a line kept on purpose");
    const brand = JSON.parse(read("brand/brand.json"));
    expect(brand.name).toBe("newname");
    expect(brand.previousNames).toEqual(["mattstack"]);
  });

  test("the brand file it writes passes the format check", async () => {
    fixture();
    expect(rebrand("Newname").code).toBe(0);
    expect(await check(read("brand/brand.json"), { filepath: join(root, "brand/brand.json") })).toBe(true);
  });

  test("--repo with no value is refused", () => {
    fixture();
    const r = rebrand("Newname", "--repo");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--repo needs a value");
  });

  test("--repo rewrites the repo slug too", () => {
    fixture();
    expect(rebrand("--repo", "newrepo").code).toBe(0);
    expect(read("README.md")).toBe("Install mattstack to ~/.mattstack from github.com/m4ttstack/newrepo\n");
  });

  test("--repo moves the clone's folder with the slug, even on a line kept from the name rewrite", () => {
    fixture();
    expect(rebrand("--repo", "newrepo").code).toBe(0);
    expect(read("docs/clone.md")).toBe(
      [
        "$ git clone https://github.com/m4ttstack/newrepo.git",
        "$ cd newrepo   # the workspace root",
        "Work in ~/Documents/GitHub/newrepo/apps, beside ~/Documents/GitHub/mattstack-marketplace",
        "",
      ].join("\n"),
    );
  });

  test("a product-only rename leaves the clone's folder alone", () => {
    fixture();
    expect(rebrand("Newname").code).toBe(0);
    expect(read("docs/clone.md")).toBe(CLONE);
  });

  const ALLOWLIST = "scripts/brand-guard/allowlist/docs.txt";

  test("--repo drops the allowlist entry of a kept line it rewrote, with its now-empty reason", () => {
    fixture();
    expect(rebrand("--repo", "newrepo").code).toBe(0);
    expect(read(ALLOWLIST)).toBe("# Lines kept on purpose\n# a test reason\ndocs/kept.md:Open mattstack, a line kept on purpose\n");
  });

  test("--repo moves an entry with its line when the rewritten line still names the product", () => {
    fixture({
      "docs/open.md": "$ cd mattstack && open the mattstack app\n",
      [ALLOWLIST]: "# the app's name\ndocs/open.md:$ cd mattstack && open the mattstack app\n",
    });
    expect(rebrand("--repo", "newrepo").code).toBe(0);
    expect(read("docs/open.md")).toBe("$ cd newrepo && open the mattstack app\n");
    expect(read(ALLOWLIST)).toBe("# the app's name\ndocs/open.md:$ cd newrepo && open the mattstack app\n");
  });

  test("dropping the first group keeps the file's header line", () => {
    fixture({
      [ALLOWLIST]:
        "# Lines kept on purpose\n# the clone's folder\ndocs/clone.md:$ cd mattstack   # the workspace root\n# a test reason\ndocs/kept.md:Open mattstack, a line kept on purpose\n",
    });
    expect(rebrand("--repo", "newrepo").code).toBe(0);
    expect(read(ALLOWLIST)).toBe("# Lines kept on purpose\n# a test reason\ndocs/kept.md:Open mattstack, a line kept on purpose\n");
  });

  test("a product-only rename leaves the allowlist alone", () => {
    const before = fixture() && read(ALLOWLIST);
    expect(rebrand("Newname").code).toBe(0);
    expect(read(ALLOWLIST)).toBe(before);
  });

  test("--dry-run lists the allowlist change and writes nothing", () => {
    fixture();
    const before = read(ALLOWLIST);
    const r = rebrand("--repo", "newrepo", "--dry-run");
    expect(r.out).toContain("allowlist: dropped docs/clone.md:$ cd mattstack   # the workspace root");
    expect(read(ALLOWLIST)).toBe(before);
  });
});

describe("generateOrRollBack", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const readBrand = "JSON.parse(require('fs').readFileSync('brand/brand.json','utf8')).name";
  const writesName = ["-e", `require('fs').writeFileSync('gen.txt', ${readBrand})`];
  const failsOnNewname = ["-e", `process.exit(${readBrand} === 'newname' ? 3 : 0)`];

  function renamed() {
    dir = mkdtempSync(join(tmpdir(), "rebrand-gen-"));
    mkdirSync(join(dir, "brand"));
    writeFileSync(join(dir, "brand/brand.json"), JSON.stringify({ name: "newname" }));
    writeFileSync(join(dir, "README.md"), "Install newname\n");
    writeFileSync(join(dir, "gen.txt"), "mattstack");
    return new Map([
      ["brand/brand.json", JSON.stringify({ name: "mattstack" })],
      ["README.md", "Install mattstack\n"],
    ]);
  }

  test("a failed generator puts back what the rename wrote and regenerates under the old brand", () => {
    const originals = renamed();
    expect(() => generateOrRollBack(dir, [writesName, failsOnNewname], originals)).toThrow(/rolled back/);
    expect(readFileSync(join(dir, "brand/brand.json"), "utf8")).toBe(JSON.stringify({ name: "mattstack" }));
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("Install mattstack\n");
    expect(readFileSync(join(dir, "gen.txt"), "utf8")).toBe("mattstack");
  });

  test("when every generator passes, the rename stays", () => {
    const originals = renamed();
    generateOrRollBack(dir, [writesName], originals);
    expect(readFileSync(join(dir, "gen.txt"), "utf8")).toBe("newname");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("Install newname\n");
  });
});

describe("applyRename", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function tree(): void {
    dir = mkdtempSync(join(tmpdir(), "apply-rename-"));
    mkdirSync(join(dir, "brand"));
    writeFileSync(join(dir, "brand/brand.json"), "old brand\n");
    writeFileSync(join(dir, "README.md"), "old readme\n");
  }
  const unchanged = () => {
    expect(readFileSync(join(dir, "brand/brand.json"), "utf8")).toBe("old brand\n");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("old readme\n");
  };

  test("a formatter that throws leaves every file as it was", async () => {
    tree();
    const throws = async () => {
      throw new Error("prettier broke");
    };
    await expect(applyRename(dir, new Map([["README.md", "new readme\n"]]), "{}", throws)).rejects.toThrow("prettier broke");
    unchanged();
  });

  test("a write that fails puts back the files already written", async () => {
    tree();
    const rewrites = new Map([
      ["README.md", "new readme\n"],
      ["missing/dir/x.md", "cannot be written\n"],
    ]);
    await expect(applyRename(dir, rewrites, "{}", async (json) => json)).rejects.toThrow();
    unchanged();
  });

  test("a clean run writes the rewrites and the formatted brand file, and returns their originals", async () => {
    tree();
    const originals = await applyRename(dir, new Map([["README.md", "new readme\n"]]), "{}", async () => "formatted\n");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("new readme\n");
    expect(readFileSync(join(dir, "brand/brand.json"), "utf8")).toBe("formatted\n");
    expect(originals.get("README.md")).toBe("old readme\n");
    expect(originals.get("brand/brand.json")).toBe("old brand\n");
  });
});
