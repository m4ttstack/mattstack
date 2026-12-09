const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

// mattstack.app and Flock both ship universal builds.
for (const page of ["index.html", "join/index.html"]) {
  test(`${page}: every Apple silicon mention names Intel too`, () => {
    const mentions = readFileSync(join(__dirname, page), "utf8").match(/Apple silicon[^<.]*/g);
    assert.ok(mentions);
    for (const mention of mentions) assert.match(mention, /Intel/);
  });
}

const BRAND = JSON.parse(readFileSync(join(__dirname, "../../brand/brand.json"), "utf8"));
const SET_DIR = join(__dirname, "../..", BRAND.assets);
// Every page in the site's own folders; dist/ is build output, docs/ is design notes.
const PAGES = readdirSync(__dirname, { recursive: true })
  .filter((f) => f.endsWith(".html") && !/^(dist|node_modules|docs)\//.test(f))
  .sort();
const TOKENS_CSS = readFileSync(join(__dirname, "assets/tokens.css"), "utf8");
const vars = (block) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const blockAt = (text, at) => {
  const open = text.indexOf("{", at);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error(`unclosed block at ${at}`);
};

// tokens.css is generated from the active set, which the home pages read through it.
test("assets/tokens.css carries the active set's palettes", () => {
  assert.ok(existsSync(join(SET_DIR, "set.json")), `${BRAND.assets} is not an asset set: it has no set.json`);
  const set = JSON.parse(readFileSync(join(SET_DIR, "tokens.json"), "utf8"));
  const value = (t) => (typeof t === "string" ? t : t.value);
  const plain = (palette) => Object.fromEntries(Object.entries(palette).map(([k, t]) => [k, value(t)]));
  for (const surface of ["home", "join"]) {
    const scope = `:root[data-surface="${surface}"]`;
    const base = TOKENS_CSS.indexOf(`${scope} {`);
    assert.ok(base >= 0, `missing ${scope}`);
    const dark = vars(blockAt(TOKENS_CSS, base));
    assert.deepEqual(dark, plain(set.surfaces[surface].dark), `${surface} dark`);
    const media = TOKENS_CSS.indexOf("@media (prefers-color-scheme: light)", base);
    const next = TOKENS_CSS.indexOf(":root[data-surface=", base + scope.length);
    const light = media >= 0 && (next < 0 || media < next) ? vars(blockAt(TOKENS_CSS, media)) : {};
    assert.deepEqual({ ...dark, ...light }, plain(set.surfaces[surface].light), `${surface} light`);
  }
});

// The pages' colors live only in tokens.css, so a page without the link renders uncolored.
test("every page links tokens.css and names a surface it defines", () => {
  assert.ok(PAGES.includes("index.html"), "the page walk found no index.html");
  for (const page of PAGES) {
    const html = readFileSync(join(__dirname, page), "utf8");
    assert.ok(html.includes('href="/assets/tokens.css"'), `${page} does not link tokens.css`);
    const surface = /<html[^>]*\sdata-surface="([a-z]+)"/.exec(html)?.[1];
    assert.ok(surface, `${page} links tokens.css with no data-surface on <html>`);
    assert.ok(TOKENS_CSS.includes(`[data-surface="${surface}"]`), `${page}: tokens.css has no ${surface} surface`);
  }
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
      // Domains, the apps' .mattstack local domain, repo slugs and asset paths are identities a rebrand keeps.
      let prose = text
        .replace(/https?:\/\/[^\s"'`)]+/g, "")
        .replace(/(^|[^\w.])\.mattstack(?![\w.-])/g, "$1")
        .replace(/\/(assets|img)\/[\w.-]+/g, "");
      for (const repo of [brand.repo.name, ...(brand.previousRepos ?? [])]) prose = prose.replaceAll(`${brand.repo.owner}/${repo}`, "");
      for (const name of others) assert.doesNotMatch(prose, new RegExp(name, "i"), `${page} names ${name}`);
    }
    const cap = brand.displayName.charAt(0).toUpperCase() + brand.displayName.slice(1);
    const index = readFileSync(join(out, "index.html"), "utf8");
    assert.ok(index.includes(`${cap} apps run alongside yours at .mattstack`), "the deck card opens with the capitalized name");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// join/app.js reveals #open only for a valid invite; the button's own display must not override hidden.
test("join's Open button stays hidden until app.js reveals it", () => {
  const html = readFileSync(join(__dirname, "join/index.html"), "utf8");
  assert.match(html, /<button[^>]*id="open"[^>]*\shidden[\s>]/);
  assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});
