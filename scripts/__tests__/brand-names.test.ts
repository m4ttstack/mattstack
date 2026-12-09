import { describe, expect, test } from "bun:test";
import { brand } from "../../packages/brand/src/index.ts";
import { isGuardedLine, nameHits, repoHits, rewriteNames, rewriteRepo } from "../lib/brand-names.ts";

const NAMES = ["newname", "mattstack"];
const OWNER = "m4ttstack";

describe("nameHits", () => {
  for (const line of [
    "open mattstack",
    "mattstack-dev.app",
    "mattstack-1.2.0.zip",
    "Mattstack is ready",
    "newname://open",
    "newname-menubar.png",
    "mattstack://join",
    "open mattstack, then the plugin",
    "mattstack.app",
    "mattstack.dmg",
    "Mattstack.",
    "every mattstack-owned unit",
    "mattstack-<version>.dmg",
    "mattstack-dev-1.2.0.zip",
    "/Applications/mattstack.app",
  ]) {
    test(`hit: ${line}`, () => expect(nameHits(line, NAMES, OWNER).length).toBeGreaterThan(0));
  }

  for (const line of [
    "~/.mattstack/rt",
    String.raw`const RE = /^mattstack\/teams\/([^/]+)$/;`,
    String.raw`if (/^mattstack\.org@[1-9]\d*$/.test(key))`,
    "board.mattstack",
    "mattstack:wrap-up",
    "@mattstack/ui",
    "docs.mattstack.dev",
    "MATTSTACK_HOME",
    "com.mattstack.app",
    "mattstack-checks",
    "mattstack-marketplace",
    "mattstack-age-key",
    `${brand.assets}/app-icon`,
    "mattstackHome()",
    "MattstackCore",
    "github.com/m4ttstack/mattstack",
    "the mattstack plugin",
    "the Mattstack skills plugin",
    "the mattstack marketplace",
    "the mattstack MCP server",
    "the mattstack engine",
    '- "plugins/mattstack/**"',
    "mattstack/teams/<team>/plugin/",
    "mattstack.roster",
    "mattstack.activeTeam",
    "Prefixes: `mattstack.*`",
    "claude plugin install mattstack@mattstack",
    "npm i @mattstack",
    "mattstack-host-signal",
    "mattstack-embed-assets",
    "rt:mattstack-release",
    "mattstack-home",
    "mattstack-team-acme",
    "x-mattstack-edge",
    "the plugin-mattstack job",
    "# mattstack-dev-mode",
    "clone to ~/Documents/GitHub/mattstack",
    "the `mattstack` plugin and its `mattstack:` prefix",
    "the 'mattstack' plugin",
  ]) {
    test(`no hit: ${line}`, () => expect(nameHits(line, NAMES, OWNER)).toEqual([]));
  }

  test("reports the name and where it starts", () => {
    expect(nameHits("run Mattstack now", NAMES, OWNER)).toEqual([{ name: "mattstack", index: 4 }]);
  });
});

describe("repoHits", () => {
  test("a repo slug in a URL", () => {
    expect(repoHits("see github.com/m4ttstack/mattstack/releases", ["mattstack"], OWNER).length).toBe(1);
  });
  test("a clone URL ending in .git", () => {
    expect(repoHits("git clone https://github.com/m4ttstack/mattstack.git", ["mattstack"], OWNER).length).toBe(1);
  });
  test("another repo that starts with the name", () => {
    expect(repoHits("m4ttstack/mattstack-marketplace", ["mattstack"], OWNER)).toEqual([]);
    expect(repoHits("m4ttstack/mattstack-skills", ["mattstack"], OWNER)).toEqual([]);
  });
  test("a URL-encoded slug (a repo identity) is a hit, and its name is not a product name", () => {
    expect(repoHits('"remote:github.com%2Fm4ttstack%2Fmattstack"', ["mattstack"], OWNER).length).toBe(1);
    expect(nameHits('"remote:github.com%2Fm4ttstack%2Fmattstack"', ["mattstack"], OWNER)).toEqual([]);
  });
  test("a JSON-escaped slug is a hit", () => {
    expect(repoHits(String.raw`"https:\/\/github.com\/m4ttstack\/mattstack\/releases"`, ["mattstack"], OWNER).length).toBe(1);
  });
  test("a repo slug followed by a path or .git is still a hit", () => {
    expect(repoHits("github.com/m4ttstack/mattstack/tree/main", ["mattstack"], OWNER).length).toBe(1);
    expect(repoHits("m4ttstack/mattstack.git", ["mattstack"], OWNER).length).toBe(1);
  });
});

describe("rewriting", () => {
  test("a line mixing an identity and the product name changes only the product word", () => {
    expect(rewriteNames("run mattstack, state in ~/.mattstack", "mattstack", "newname", OWNER)).toBe(
      "run newname, state in ~/.mattstack"
    );
  });
  test("a repo slug is not a product name", () => {
    expect(rewriteNames("clone m4ttstack/mattstack to run mattstack", "mattstack", "newname", OWNER)).toBe(
      "clone m4ttstack/mattstack to run newname"
    );
  });
  test("a repo rename changes only the slug", () => {
    expect(rewriteRepo("clone m4ttstack/mattstack to run mattstack", "mattstack", "newrepo", OWNER)).toBe(
      "clone m4ttstack/newrepo to run mattstack"
    );
  });
  test("case is kept", () => {
    expect(rewriteNames("mattstack Mattstack MATTSTACK", "mattstack", "newname", OWNER)).toBe("newname Newname NEWNAME");
  });
  test("every line of a multi-line text", () => {
    expect(rewriteNames("open mattstack\nquit mattstack", "mattstack", "newname", OWNER)).toBe("open newname\nquit newname");
  });
});

describe("isGuardedLine", () => {
  test("a comment in code is not guarded", () => {
    expect(isGuardedLine("lib/x.ts", "// mattstack does X")).toBe(false);
  });
  test("a string in code is guarded", () => {
    expect(isGuardedLine("lib/x.ts", 'title: "mattstack"')).toBe(true);
  });
  test("a shell comment is not guarded", () => {
    expect(isGuardedLine("rt-tray/build.sh", "# builds mattstack.app")).toBe(false);
  });
  test("a CSS comment is not guarded, a CSS string is", () => {
    expect(isGuardedLine("a/board.css", "/* the mattstack section */")).toBe(false);
    expect(isGuardedLine("a/board.css", " * mattstack panel head")).toBe(false);
    expect(isGuardedLine("a/board.css", ".x[data-fill='mattstack'],")).toBe(true);
  });
  test("a regex literal in code is guarded", () => {
    expect(isGuardedLine("lib/x.ts", "const re = /\\/mattstack-dev\\.app/;")).toBe(true);
  });
  test("division in code is not a regex literal", () => {
    expect(isGuardedLine("lib/x.ts", "const half = mattstack / 2;")).toBe(false);
  });
  test("JSX prose with no quote is guarded", () => {
    expect(isGuardedLine("apps/x/src/A.tsx", "Open mattstack to continue")).toBe(true);
  });
  test("a JSX label that is only the name is guarded, alone on its line or inside a tag", () => {
    expect(isGuardedLine("apps/x/src/A.tsx", "          mattstack")).toBe(true);
    expect(isGuardedLine("apps/x/src/A.tsx", "<span>mattstack</span>")).toBe(true);
    expect(isGuardedLine("apps/x/src/A.tsx", "  <Title order={3}>Mattstack</Title>")).toBe(true);
  });
  test("outside JSX, a bare name or a comparison is still code", () => {
    expect(isGuardedLine("lib/x.ts", "  mattstack")).toBe(false);
    expect(isGuardedLine("apps/x/src/A.tsx", "  {mattstack}")).toBe(false);
    expect(isGuardedLine("apps/x/src/A.tsx", "// <span>mattstack</span>")).toBe(false);
  });
});
