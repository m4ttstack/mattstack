/**
 * Claude Code loads a directory-source plugin from its source folder and
 * ignores the cache, so nothing rt applies to an installed team pack would
 * reach a session. A git-subdir source loads from the cache instead, but its
 * url must be a real URL, so the committed org marketplace.json cannot carry
 * one that works on every member's Mac. rt writes a per-Mac copy carrying the
 * org marketplace's own name, with one git-subdir entry per team pack
 * pointing at this Mac's org clone, and registers that folder under the same
 * name. The org file is read at the data branch, never the working tree, so
 * the copy lists only what a member can install.
 */

import { join } from "path";
import { pathToFileURL } from "url";
import { stripJsonc } from "../jsonc.ts";
import { generatedMarketplaceDir, orgDirUnder } from "../rt-paths.ts";
import { warn } from "../ui/warn.ts";
import { knownDataBranch } from "../team/org-branch.ts";
import { rolesFrom } from "../../packages/rt-client/src/settings/active-team.ts";
import { orgIsSigned, trustRecordBranchOf } from "../../packages/rt-client/src/settings/trust-serve.ts";
import type { ScopeId } from "../../packages/rt-client/src/settings/signed-org.ts";
import { parseStoreText } from "../settings/stores.ts";
import { servedOrgStoreFile } from "../team/served.ts";
import { gitAt } from "../team/signing/git.ts";
import { acceptedPinRef, loadTrustRecord, syncPinTags, withTrustLock, type TrustRecord } from "../team/signing/trust-store.ts";
import { PACK_EXEC_TIMEOUT_MS } from "./plugin-calls.ts";
import type { Probes } from "./probes.ts";

export interface RenderedMarketplace {
  /** The generated marketplace.json text, or null when the org file did not parse or has no name. */
  json: string | null;
  /** Entries left out, each with its reason: the org file is only supposed to carry `./<rel>` sources. */
  dropped: string[];
}

/** The ref each plugin installs from, by its folder in the org repo; null drops a plugin whose scope is held. */
export type PluginRef = (path: string) => string | null;

/**
 * `shaFor` names the commit a pin tag stands for: Claude Code checks out `sha` when an entry carries both, so a tag moved
 * by anything but rt (a fetch, a hand edit) cannot change what installs (generated-marketplace-pin.test.ts proves it).
 */
export function renderGeneratedMarketplace(orgFile: string, cloneDir: string, ref: string | PluginRef, heldWhy: (path: string) => string = () => "held: not yet trusted", shaFor: (ref: string) => string | undefined = () => undefined): RenderedMarketplace {
  const refFor: PluginRef = typeof ref === "string" ? () => ref : ref;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(stripJsonc(orgFile)) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return { json: null, dropped: [] };
    parsed = value as Record<string, unknown>;
  } catch {
    return { json: null, dropped: [] };
  }
  if (typeof parsed.name !== "string" || parsed.name === "") return { json: null, dropped: [] };

  const url = pathToFileURL(cloneDir).href;
  const dropped: string[] = [];
  const plugins: unknown[] = [];
  for (const entry of Array.isArray(parsed.plugins) ? parsed.plugins : []) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const name = typeof e.name === "string" ? e.name : "(unnamed)";
    if (typeof e.source !== "string" || !e.source.startsWith("./") || e.source.length <= 2) {
      dropped.push(`${name}: its source is not a ./ folder in the org repo`);
      continue;
    }
    const path = e.source.slice(2).replace(/\/+$/, "");
    if (path.split("/").includes("..")) {
      dropped.push(`${name}: its source climbs out of the org repo`);
      continue;
    }
    const pinned = refFor(path);
    if (pinned === null) {
      dropped.push(`${name}: ${heldWhy(path)}`);
      continue;
    }
    const sha = shaFor(pinned);
    plugins.push({ ...e, source: { source: "git-subdir", url, path, ref: pinned, ...(sha === undefined ? {} : { sha }) } });
  }

  const owner = parsed.owner && typeof parsed.owner === "object" ? parsed.owner : { name: parsed.name };
  return { json: `${JSON.stringify({ ...parsed, owner, plugins }, null, 2)}\n`, dropped };
}

/** The org's data branch; `main` for a layout 3 org, which has none. */
export function generatedMarketplaceRef(p: Pick<Probes, "readFile" | "home">, cloneDir: string): string {
  return knownDataBranch(p, cloneDir) ?? "main";
}

/**
 * Where a team pack installs from. Unsigned: the data branch for everything, as before. Signed: the org scope's pin tag
 * for the org's marketplace.json and any folder no accepted team owns, each listed team's own pin tag; null for a
 * scope this Mac holds. The tags point at each scope's accepted commit, or this Mac's unpushed one, as the resolver does;
 * `commits` maps each pin tag to that commit.
 */
export type PackRefs = { marketplace: string | null; teams: Record<string, string | null>; others: string | null; commits: Record<string, string> };

export function packRefs(p: Pick<Probes, "readFile" | "home">, org: string): PackRefs {
  if (!orgIsSigned(org, p.home)) {
    const branch = generatedMarketplaceRef(p, orgDirUnder(p.home, org));
    return { marketplace: branch, teams: {}, others: branch, commits: {} };
  }
  return signedPackRefs(p, org, signedRecord(p, org));
}

function signedPackRefs(p: Pick<Probes, "readFile" | "home">, org: string, record: TrustRecord | null): PackRefs {
  if (record === null) return { marketplace: null, teams: {}, others: null, commits: {} };
  const commits: Record<string, string> = {};
  const pin = (scope: ScopeId): string | null => {
    const commit = record.local[scope]?.commit ?? record.state.scopes[scope]?.commit;
    if (commit === undefined) return null;
    commits[acceptedPinRef(scope)] = commit;
    return acceptedPinRef(scope);
  };
  const teams: Record<string, string | null> = {};
  for (const team of listedTeams(p, org)) teams[team] = pin(`team:${team}`);
  return { marketplace: pin("org"), teams, others: pin("org"), commits };
}

function signedRecord(p: Pick<Probes, "home">, org: string): TrustRecord | null {
  const branch = trustRecordBranchOf(org, p.home);
  try {
    return branch === null ? null : loadTrustRecord(org, branch, p.home);
  } catch {
    return null;
  }
}

/** The teams the served org roles list; a pack folder of any other team belongs to the org scope. */
function listedTeams(p: Pick<Probes, "readFile" | "home">, org: string): string[] {
  const file = servedOrgStoreFile(p.home, org);
  const raw = file === null ? null : p.readFile(file);
  return raw === null || file === null ? [] : Object.keys(rolesFrom(parseStoreText(file, raw)).teams).sort();
}

/** What rt itself reads a pack ref at: a pin's commit, never its short name, which a ref under refs/ would outrank. */
export function readRef(refs: PackRefs, ref: string): string {
  return refs.commits[ref] ?? ref;
}

/** `mattstack/teams/<team>/...` names its team; any other folder is the org scope's. */
export function refForPath(refs: PackRefs): PluginRef {
  return (path) => {
    const team = /^mattstack\/teams\/([^/]+)\//.exec(`${path}/`)?.[1];
    return team !== undefined && Object.hasOwn(refs.teams, team) ? refs.teams[team]! : refs.others;
  };
}

/**
 * A held org scope serves no packs: a marketplace written before (an unsigned org, or an accepted state since lost)
 * keeps its name and drops every plugin, so Claude Code's next update installs nothing from the tip.
 */
function clearServedPacks(p: Pick<Probes, "readFile" | "writeFile" | "rename" | "mkdirp">, path: string, o: { held: boolean; why: string }): GeneratedMarketplaceResult {
  const file = join(path, ".claude-plugin", "marketplace.json");
  const result = (changed: boolean): GeneratedMarketplaceResult => ({ path, changed, skipped: o.why, ...(o.held ? { held: true as const } : {}), dropped: [] });
  const raw = p.readFile(file);
  if (raw === null) return result(false);
  let existing: Record<string, unknown>;
  try {
    existing = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    existing = {};
  }
  if (typeof existing.name !== "string" || existing.name === "") return result(false);
  const json = `${JSON.stringify({ ...existing, plugins: [] }, null, 2)}\n`;
  if (raw === json) return result(false);
  const tmp = `${file}.tmp-${process.pid}`;
  p.writeFile(tmp, json);
  p.rename(tmp, file);
  return result(true);
}

export interface GeneratedMarketplaceResult {
  /** The generated folder, the one `claude plugin marketplace add` takes. */
  path: string;
  changed: boolean;
  /** Set when no packs were served: the clone has no such ref or file, the file did not parse, or (with `held`) the org scope is held. */
  skipped?: string;
  /** The org scope is held on a signed org: any earlier copy was emptied of plugins (`changed` says whether it was rewritten). */
  held?: true;
  /** The org file is absent at the ref: an org that serves no packs, not a fault. */
  missing?: true;
  dropped: string[];
}

export async function writeGeneratedMarketplace(
  p: Pick<Probes, "exec" | "readFile" | "writeFile" | "rename" | "mkdirp" | "home">,
  org: string,
): Promise<GeneratedMarketplaceResult> {
  const path = generatedMarketplaceDir(p.home, org);
  const cloneDir = orgDirUnder(p.home, org);
  let refs: PackRefs;
  let stuck = new Set<string>();
  if (orgIsSigned(org, p.home)) {
    // One read of the record, under its lock: the refs and the tags they name come from the same state, and no walk
    // re-points the tags between. The tags are rt's own and re-pointed first, so a tag a fetch brought in never installs.
    const branch = trustRecordBranchOf(org, p.home);
    const read = async (): Promise<{ refs: PackRefs; stuck: Set<string> }> => {
      const record = signedRecord(p, org);
      const failed = record === null ? [] : await syncPinTags(gitAt(cloneDir), record);
      return { refs: signedPackRefs(p, org, record), stuck: new Set(failed.map((ref) => ref.slice("refs/tags/".length))) };
    };
    ({ refs, stuck } = branch === null ? { refs: signedPackRefs(p, org, null), stuck } : await withTrustLock(org, branch, read));
  } else {
    refs = packRefs(p, org);
  }
  if (stuck.size > 0) warn("generated-marketplace", `git could not point ${[...stuck].join(", ")} at the accepted commits, so those packs are not served until it can`, { context: { org } });
  const ref = refs.marketplace;
  if (ref === null) return clearServedPacks(p, path, { held: true, why: "this Mac holds the org's own settings, so it serves no team packs yet" });
  if (stuck.has(ref)) return clearServedPacks(p, path, { held: false, why: `the org's pin ${ref} could not be moved to the accepted commit, so no team packs are served until it can` });
  const shown = await p.exec(["git", "-C", cloneDir, "show", `${readRef(refs, ref)}:.claude-plugin/marketplace.json`], { env: { LC_ALL: "C" }, timeoutMs: PACK_EXEC_TIMEOUT_MS });
  if (shown.code !== 0) {
    const missing = /does not exist in|exists on disk, but not in|invalid object name/.test(shown.stderr);
    return { path, changed: false, skipped: `the org repo has no .claude-plugin/marketplace.json on ${ref}`, dropped: [], ...(missing ? { missing: true } : {}) };
  }

  const pinned = refForPath(refs);
  const rendered = renderGeneratedMarketplace(
    shown.stdout,
    cloneDir,
    (path) => {
      const r = pinned(path);
      return r !== null && stuck.has(r) ? null : r;
    },
    (path) => (pinned(path) === null ? "held: not yet trusted" : "held: its pin could not be moved to the accepted commit"),
    (r) => refs.commits[r],
  );
  if (rendered.json === null) return { path, changed: false, skipped: `the org repo's marketplace.json on ${ref} did not parse`, dropped: [] };

  const file = join(path, ".claude-plugin", "marketplace.json");
  if (p.readFile(file) === rendered.json) return { path, changed: false, dropped: rendered.dropped };
  p.mkdirp(join(path, ".claude-plugin"));
  const tmp = `${file}.tmp-${process.pid}`;
  p.writeFile(tmp, rendered.json);
  p.rename(tmp, file);
  return { path, changed: true, dropped: rendered.dropped };
}
