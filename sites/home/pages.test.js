const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

// mattstack.app and Flock both ship universal builds.
for (const page of ["index.html", "join/index.html"]) {
  test(`${page}: every Apple silicon mention names Intel too`, () => {
    const mentions = readFileSync(join(__dirname, page), "utf8").match(/Apple silicon[^<.]*/g);
    assert.ok(mentions);
    for (const mention of mentions) assert.match(mention, /Intel/);
  });
}

// horsey.css carries tokens.json exactly: every color token in both themes,
// plus the type families, spacing and radius tokens.
test("assets/horsey.css matches brand/horsey/tokens.json", () => {
  const tokens = JSON.parse(readFileSync(join(__dirname, "../../brand/horsey/tokens.json"), "utf8"));
  const css = readFileSync(join(__dirname, "assets/horsey.css"), "utf8");
  const vars = (block) =>
    Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
  const blockAfter = (selector) => {
    const start = css.indexOf(selector);
    assert.ok(start >= 0, `missing ${selector}`);
    return css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  };
  const dark = vars(blockAfter(":root {"));
  const light = { ...dark, ...vars(blockAfter(':root[data-theme="light"] {')) };
  const media = { ...dark, ...vars(blockAfter(':root:not([data-theme="dark"]) {')) };
  assert.deepEqual(media, light, "prefers-color-scheme light and [data-theme=light] differ");

  const byName = Object.fromEntries(tokens.color.tokens.map((t) => [t.name, t.value]));
  const resolve = (theme, value) => {
    const ref = /^\{(.+)\}$/.exec(value);
    return (ref ? resolve(theme, byName[ref[1]][theme]) : value).toLowerCase();
  };
  for (const t of tokens.color.tokens) {
    assert.equal(dark[t.name], resolve("dark", t.value.dark), `--${t.name} (dark)`);
    assert.equal(light[t.name], resolve("light", t.value.light), `--${t.name} (light)`);
  }
  assert.equal(dark["font-mono"], tokens.type.families.mono);
  assert.equal(dark["font-sans"], tokens.type.families.sans);
  for (const t of [...tokens.spacing.tokens, ...tokens.radius.tokens]) assert.equal(dark[t.name], t.value, `--${t.name}`);
});

// build.sh fills the brand's names into the pages; asset files keep the asset set's name.
test("the built pages name the brand, and no other name outside asset paths", () => {
  const { execFileSync } = require("node:child_process");
  const { mkdtempSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const brand = JSON.parse(readFileSync(join(__dirname, "../../brand/brand.json"), "utf8"));
  const others = [...(brand.previousNames ?? []), ...(brand.nextNames ?? [])].filter((n) => n !== brand.name);
  const out = mkdtempSync(join(tmpdir(), "home-build-"));
  try {
    execFileSync("bash", [join(__dirname, "build.sh"), out], { stdio: "pipe" });
    const filled = {
      "index.html": `<title>${brand.displayName}</title>`,
      "join/index.html": `<title>Join ${brand.displayName}</title>`,
      "holding/index.html": `<title>${brand.displayName}</title>`,
      "join/app.js": `Install ${brand.displayName}, open it`,
    };
    for (const [page, slot] of Object.entries(filled)) {
      const text = readFileSync(join(out, page), "utf8");
      assert.ok(text.includes(slot), `${page} has ${slot}`);
      assert.doesNotMatch(text, /@@[A-Z_]+@@/, `${page} has an unfilled placeholder`);
      // Domains, repo slugs and asset paths are identities a rebrand keeps.
      let prose = text.replace(/https?:\/\/[^\s"'`)]+/g, "").replace(/\/(assets|img)\/[\w.-]+/g, "");
      for (const repo of [brand.repo.name, ...(brand.previousRepos ?? [])]) prose = prose.replaceAll(`${brand.repo.owner}/${repo}`, "");
      for (const name of others) assert.doesNotMatch(prose, new RegExp(name, "i"), `${page} names ${name}`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
