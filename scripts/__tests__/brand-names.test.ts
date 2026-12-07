import { describe, expect, test } from "bun:test";
import { isGuardedLine, nameHits, repoHits, rewriteNames, rewriteRepo } from "../lib/brand-names.ts";

const NAMES = ["horsey", "mattstack"];
const OWNER = "m4ttstack";

describe("nameHits", () => {
  for (const line of [
    "open mattstack",
    "mattstack-dev.app",
    "mattstack-1.2.0.zip",
    "Mattstack is ready",
    "horsey://open",
    "mattstack://join",
    "open mattstack, then the plugin",
  ]) {
    test(`hit: ${line}`, () => expect(nameHits(line, NAMES, OWNER).length).toBeGreaterThan(0));
  }

  for (const line of [
    "~/.mattstack/rt",
    "board.mattstack",
    "mattstack:wrap-up",
    "@mattstack/ui",
    "docs.mattstack.dev",
    "MATTSTACK_HOME",
    "com.mattstack.app",
    "mattstack-checks",
    "mattstack-marketplace",
    "mattstack-age-key",
    "horsey-menubar.png",
    "brand/horsey/logos",
    "mattstackHome()",
    "MattstackCore",
    "github.com/m4ttstack/mattstack",
    "the mattstack plugin",
    "the Mattstack skills plugin",
    "the mattstack marketplace",
    "the mattstack MCP server",
    "the mattstack engine",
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
  test("JSX prose with no quote is guarded", () => {
    expect(isGuardedLine("apps/x/src/A.tsx", "Open mattstack to continue")).toBe(true);
  });
});
