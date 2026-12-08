/**
 * The matching rule the brand guard and the rebrand share. The product name is
 * the same string as many identities, so it matches by token, never by line or
 * substring: a hit is the name with no letter, digit or `_` on either side,
 * case-insensitive (`-` does not end a hit), and a hit inside an EXCLUDED
 * match, or right after `<owner>/`, is not one.
 */
import { basename } from "node:path";
import { brand } from "../../packages/brand/src/index.ts";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const assets = escape(brand.assets);
const assetName = escape(basename(brand.assets));

/** Identities, publisher names, storage keys and asset file names: never the product name. */
export const EXCLUDED: readonly RegExp[] = Object.freeze([
  /\.mattstack/gi,
  /mattstack:(?=[A-Za-z`])/gi,
  /@mattstack\//gi,
  /(?:[a-z0-9-]+\.)*mattstack\.dev(?![A-Za-z0-9_])/gi,
  /MATTSTACK_/g,
  /com\.mattstack\./gi,
  /mattstack\.deck\.json/gi,
  /mattstack-(?:marketplace|checks|bg|age-key|signing-key|notary|deps|host-signal|embed-assets)(?![A-Za-z0-9_])/gi,
  // A path segment or dotted key (`plugins/mattstack/**`, `mattstack.activeTeam`, or escaped in a regex), never the repo slug or a bundle or disk image.
  /(?<!m4ttstack\\?\/)mattstack(?=\\?\/|\\?\.(?!(?:app|dmg)\b)[A-Za-z*])/gi,
  // A hyphen compound names a repo, job, image, header or skill (`mattstack-home`, `rt:mattstack-release`),
  // except the dev name (`mattstack-dev`, `mattstack-dev-1.2.zip`) and the prose adjectives below.
  /mattstack-(?!dev(?![A-Za-z]|-[A-Za-z])|(?:owned|tld|managed|connected|shipped|only|installed|hosted|gated)(?![A-Za-z]))(?=[A-Za-z])/gi,
  /plugin-mattstack(?![A-Za-z0-9_])/gi,
  // The last segment of a path (`~/Documents/GitHub/mattstack`), never the repo slug or a bundle.
  /(?<=\/)(?<!m4ttstack\/)mattstack(?=$|[\s"'`)\]},;:*#])/gi,
  // A plugin install spec or package scope (`mattstack@mattstack`, `@mattstack`).
  /mattstack@mattstack|mattstack(?=@)|@mattstack(?![A-Za-z0-9_])/gi,
  /mcp__plugin_mattstack_/gi,
  /mattstack fork/gi,
  /mattstack[`'"]? (?:skills )?(?:plugin|marketplace|mcp|engine)(?![A-Za-z0-9_])/gi,
  /m4ttstack/gi,
  new RegExp(`${assets}(?:/[^\\s"'\`)]*)?`, "g"),
  new RegExp(`${assetName}(?:-[a-z0-9@-]+)?\\.(?:css|svg|png|pen|json)`, "gi"),
]);

type Span = [number, number];

function excludedSpans(line: string): Span[] {
  const spans: Span[] = [];
  for (const re of EXCLUDED) {
    for (const m of line.matchAll(new RegExp(re.source, re.flags))) spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

const inside = (spans: Span[], start: number, end: number) => spans.some(([a, b]) => start >= a && end <= b);

function tokens(line: string, word: string): number[] {
  const out: number[] = [];
  // `%2F` is an encoded `/`, so a token may follow it.
  const re = new RegExp(`(?:(?<![A-Za-z0-9_])|(?<=%2F))${escape(word)}(?![A-Za-z0-9_])`, "gi");
  for (const m of line.matchAll(re)) out.push(m.index);
  return out;
}

/** Right after `<owner>/`, `<owner>\/` (JSON-escaped) or `<owner>%2F` (a URL-encoded repo identity). */
function afterOwner(line: string, index: number, owner: string): boolean {
  const before = line.slice(0, index).toLowerCase();
  const o = owner.toLowerCase();
  return before.endsWith(`${o}/`) || before.endsWith(`${o}\\/`) || before.endsWith(`${o}%2f`);
}

export function nameHits(line: string, names: readonly string[], owner: string): { name: string; index: number }[] {
  const spans = excludedSpans(line);
  const hits: { name: string; index: number }[] = [];
  for (const name of names) {
    for (const index of tokens(line, name)) {
      if (inside(spans, index, index + name.length) || afterOwner(line, index, owner)) continue;
      hits.push({ name, index });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

export function repoHits(line: string, repos: readonly string[], owner: string): { repo: string; index: number }[] {
  const spans = excludedSpans(line);
  const hits: { repo: string; index: number }[] = [];
  for (const repo of repos) {
    for (const index of tokens(line, repo)) {
      if (!afterOwner(line, index, owner) || line[index + repo.length] === "-" || inside(spans, index, index + repo.length)) continue;
      hits.push({ repo, index });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

const CODE_FILE = /\.(ts|tsx|js|mjs|cjs|swift|go)$/;
const COMMENT = /^\s*(\/\/|\/\*|\*)/;
const CSS_FILE = /\.css$/;
const HASH_COMMENT_FILE = /\.(sh|bash|ya?ml)$/;
const HASH_COMMENT = /^\s*#/;
// JSX text and multi-line template lines carry no quote; read as prose when a word precedes the name and no code punctuation is on the line.
const UNQUOTED_PROSE = new RegExp(`[A-Za-z,] (?:${brand.allNames.map(escape).join("|")})\\b`, "i");
const CODE_PUNCTUATION = /[=;{}()]/;
const JSX_FILE = /\.(tsx|jsx)$/;
// A JSX label with no other word: the name alone on its line, or between a tag's `>` and the next `<`.
const JSX_LABEL = new RegExp(
  `^\\s*(?:${brand.allNames.map(escape).join("|")})\\s*$|>[^<>{}]*\\b(?:${brand.allNames.map(escape).join("|")})\\b[^<>{}]*<`,
  "i",
);
// A regex literal opens after an operator or bracket and is not followed by a space (which would be division).
const QUOTE = /["'`]|(?:^|[=(,:!&|?{}[;\s])\/(?![/*\s])/;

/** Whether a line can reach a person: in code, comments and quote-less non-prose lines cannot. */
export function isGuardedLine(file: string, line: string): boolean {
  if ((CODE_FILE.test(file) || CSS_FILE.test(file)) && COMMENT.test(line)) return false;
  if (JSX_FILE.test(file) && JSX_LABEL.test(line)) return true;
  if (CODE_FILE.test(file) && !QUOTE.test(line) && (!UNQUOTED_PROSE.test(line) || CODE_PUNCTUATION.test(line))) return false;
  if (HASH_COMMENT_FILE.test(file) && HASH_COMMENT.test(line)) return false;
  return true;
}

function withCaseOf(sample: string, to: string): string {
  if (sample === sample.toUpperCase() && sample !== sample.toLowerCase()) return to.toUpperCase();
  if (sample[0] === sample[0]?.toUpperCase() && sample.slice(1) === sample.slice(1).toLowerCase()) {
    return to.charAt(0).toUpperCase() + to.slice(1).toLowerCase();
  }
  return to.toLowerCase();
}

function replaceAt(line: string, starts: number[], length: number, to: (sample: string) => string): string {
  let out = line;
  for (const start of [...starts].sort((a, b) => b - a)) {
    out = out.slice(0, start) + to(out.slice(start, start + length)) + out.slice(start + length);
  }
  return out;
}

/** Replaces each product-name hit of `from`, keeping its case pattern. */
export function rewriteNames(text: string, from: string, to: string, owner: string): string {
  return text
    .split("\n")
    .map((line) => replaceAt(line, nameHits(line, [from], owner).map((h) => h.index), from.length, (s) => withCaseOf(s, to)))
    .join("\n");
}

/** Replaces each repo-slug hit of `from` (right after `<owner>/`). */
export function rewriteRepo(text: string, from: string, to: string, owner: string): string {
  return text
    .split("\n")
    .map((line) => replaceAt(line, repoHits(line, [from], owner).map((h) => h.index), from.length, () => to))
    .join("\n");
}

/**
 * Replaces the clone's folder named after the repo: a `cd <from>` command and a
 * `GitHub/<from>` path. The name rule skips a path's last segment and the
 * allowlist keeps `cd <from>` from the name rewrite, so a repo rename moves them here.
 */
export function rewriteCloneDir(text: string, from: string, to: string): string {
  const f = escape(from);
  return text
    .split("\n")
    .map((line) =>
      line
        .replace(new RegExp(`^(\\s*(?:\\$\\s+)?cd\\s+)${f}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`), `$1${to}`)
        .replace(new RegExp(`(GitHub/)${f}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, "g"), `$1${to}`),
    )
    .join("\n");
}
