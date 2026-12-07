import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { childEnv } from "../../lib/subprocess.ts";
import { planBrandEdit } from "../rebrand.ts";

const LANDING = {
  name: "mattstack",
  displayName: "mattstack",
  repo: { owner: "m4ttstack", name: "mattstack" },
  assets: "brand/horsey",
  previousNames: [],
  previousRepos: [],
  nextNames: ["horsey"],
};

describe("planBrandEdit", () => {
  test("a new name becomes current and the old one moves to previousNames", () => {
    const next = planBrandEdit(LANDING, { name: "Newname" });
    expect(next.name).toBe("newname");
    expect(next.displayName).toBe("Newname");
    expect(next.previousNames).toEqual(["mattstack"]);
    expect(next.nextNames).toEqual(["horsey"]);
  });

  test("a name from nextNames leaves it", () => {
    const next = planBrandEdit(LANDING, { name: "horsey" });
    expect(next.name).toBe("horsey");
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
const HISTORY = ["docs/superpowers/specs/x.md", "docs/apps/superpowers/y.md", "packages/p/CHANGELOG.md"];
let root = "";

function fixture(): string {
  root = mkdtempSync(join(tmpdir(), "rebrand-"));
  const files: Record<string, string> = {
    "brand/brand.json": `${JSON.stringify(LANDING, null, 2)}\n`,
    "README.md": README,
    ...Object.fromEntries(HISTORY.map((f) => [f, "mattstack\n"])),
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
    const brand = JSON.parse(read("brand/brand.json"));
    expect(brand.name).toBe("newname");
    expect(brand.previousNames).toEqual(["mattstack"]);
  });

  test("--repo rewrites the repo slug too", () => {
    fixture();
    expect(rebrand("--repo", "newrepo").code).toBe(0);
    expect(read("README.md")).toBe("Install mattstack to ~/.mattstack from github.com/m4ttstack/newrepo\n");
  });
});
