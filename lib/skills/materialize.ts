import { dirname, join } from "path";
import { TEAM_NAME_RE } from "../settings/stores.ts";
import { warn } from "../ui/warn.ts";
import { isPackDir, parseRemote, readZonesFrom, zonePackDir, zoneTeamConfigReads, type InitFs, type RepoRef, type ZoneInfo } from "./init.ts";
import { FragmentError, isBlankOverridesText, mergeLayers, parseFragment, readManifestZone, renderManifest, type Fragment, type Layer } from "./manifest-merge.ts";
import { legacyManifestPath, packManifestPath } from "./manifest-paths.ts";
import { boardOnlyBaseFills, mergedBindings, retargetBoardFills } from "./board-fills.ts";

export type MaterializeFs = InitFs & { rename(from: string, to: string): void };

export type PackOutcome =
  | { pack: string; zone: string; ok: true; path: string; layers: string[] }
  | { pack: string; zone: string; ok: false; detail: string };

export type MaterializeRepoOutcome =
  | { kind: "no-remote" }
  | { kind: "undeclared"; repo: string }
  | { kind: "written"; repo: string; slug: string; packs: PackOutcome[]; migrated: string | null; pruned: string[]; pruneWarnings: string[] };

export type MaterializeDeps = {
  fs: MaterializeFs;
  mattstackRoot: string;
  enginePackDir: string;
};

function readFragment(fs: MaterializeFs, path: string): Fragment | null {
  const text = fs.readFile(path);
  return text === null ? null : parseFragment(text, path);
}

/** A pack's own fragment, parsed once: the base check and the merge read the same parse. */
type ClaimingPack = { name: string; own: Fragment | { error: string } };

/** The team's one pack at plugin/, when it is there and is not a base. */
function claimingPacksIn(fs: MaterializeFs, zone: ZoneInfo): ClaimingPack[] {
  const packDir = zonePackDir(zone);
  if (!isPackDir(fs, packDir)) return [];
  const path = join(packDir, "pack", "skills.jsonc");
  try {
    const own = readFragment(fs, path);
    if (!own) return [{ name: zone.team, own: { error: `${path} is missing` } }];
    return own.base === true ? [] : [{ name: zone.team, own }];
  } catch (err) {
    if (!(err instanceof FragmentError)) throw err;
    return [{ name: zone.team, own: { error: err.message } }];
  }
}

/** The org base pack a team pack extends, read from the org folder of the same clone. It is never installed. */
function baseLayer(deps: MaterializeDeps, zone: ZoneInfo, pack: string, name: string): Layer | { error: string } {
  const packsDir = join(zone.orgDir, "mattstack", "org", "packs");
  if (!TEAM_NAME_RE.test(name)) {
    const example = deps.fs.readDir(packsDir).sort().find((n) => TEAM_NAME_RE.test(n) && deps.fs.exists(join(packsDir, n, "pack", "skills.jsonc"))) ?? "<base folder name>";
    return { error: `${pack} extends "${name}", which is not a base pack name; name the folder under the org's packs, for example "extends": "${example}"` };
  }
  const dir = join(packsDir, name);
  const fragmentPath = join(dir, "pack", "skills.jsonc");
  const fragment = readFragment(deps.fs, fragmentPath);
  if (!fragment) return { error: `${pack} extends ${name}, but the org has no base pack called ${name}` };
  if (fragment.base !== true) return { error: `${pack} extends ${name}, but the org's ${name} pack is not marked as a base pack` };
  if (fragment.extends) return { error: `${pack} extends ${name}, which extends ${fragment.extends}; a base pack cannot extend another` };
  return { label: `base:${name}`, fragment };
}

/** The plugin name a Mac installs the pack under, which is how the board finds a fill the pack carries; null without one. */
function packPluginName(fs: MaterializeFs, pluginJson: string): string | null {
  const text = fs.readFile(pluginJson);
  if (text === null) return null;
  try {
    const name = (JSON.parse(text) as { name?: unknown }).name;
    return typeof name === "string" && name !== "" ? name : null;
  } catch {
    return null;
  }
}

type PackMerge = { merged: ReturnType<typeof mergeLayers>; layers: Layer[]; dropped: DroppedNote[] } | { error: string };

/** A binding the merge ignored, with the sentence a person reads about it. */
export type DroppedNote = { key: string; layer: string; title: string };

/** Throws FragmentError; the callers turn it into their own failure shape. */
function mergePack(deps: MaterializeDeps, zone: ZoneInfo, pack: string, own: Fragment, defaults: Layer | null, override: Layer | null): PackMerge {
  const layers: Layer[] = [];
  if (defaults) layers.push(defaults);
  if (own.extends !== undefined) {
    const base = baseLayer(deps, zone, pack, own.extends);
    if ("error" in base) return { error: base.error };
    layers.push(base);
  }
  layers.push({ label: "pack", fragment: own });
  if (override) layers.push(override);

  const merged = mergeLayers(layers);
  const dropped = merged.dropped.map(({ key, layer, reason }) => ({
    key,
    layer,
    title: `${key} from ${layer} is ignored: the pipeline ${reason === "removed" ? "no longer lists" : "does not list"} that stage`,
  }));
  const base = layers.find((l) => l.label.startsWith("base:"));
  if (base) {
    const baseName = base.label.slice("base:".length);
    const fills = boardOnlyBaseFills(baseName, mergedBindings(base.fragment, own));
    if (fills.size > 0) {
      const pluginJson = join(zonePackDir(zone), ".claude-plugin", "plugin.json");
      const plugin = packPluginName(deps.fs, pluginJson);
      if (!plugin) return { error: `${pack} carries board fills from ${baseName}, but ${pluginJson} names no plugin for the board to find them under` };
      retargetBoardFills(merged, baseName, fills, plugin);
    }
  }
  return { merged, layers, dropped };
}

function engineDefaults(deps: MaterializeDeps): Layer | null {
  const fragment = readFragment(deps.fs, join(deps.enginePackDir, "pack", "skills.jsonc"));
  return fragment ? { label: "default", fragment } : null;
}

/**
 * A pack's bindings as every member of its team gets them: engine defaults,
 * the base and the pack's own fragment, keyed to the zone's first project.
 * Never reads the personal overrides layer or any repo's bindings file.
 */
export function teamBindings(deps: MaterializeDeps, zone: ZoneInfo, pack: string): { text: string; repoKey: string; dropped: DroppedNote[] } | { error: string } {
  const project = zone.projects[0];
  if (project === undefined) return { error: `${zone.slug} lists no board.projects, so ${pack} has no repo to render for` };
  const ref = zone.host === null ? null : parseRemote(`https://${zone.host}/${project}`);
  if (!ref) return { error: `${zone.slug} has no forge host for ${project}, so ${pack} has no repo to render for` };
  const ownPath = join(zonePackDir(zone), "pack", "skills.jsonc");
  try {
    const own = readFragment(deps.fs, ownPath);
    if (!own) return { error: `${ownPath} is missing` };
    const result = mergePack(deps, zone, pack, own, engineDefaults(deps), null);
    if ("error" in result) return result;
    return { text: renderManifest(result.merged, { repo: `${ref.host}/${ref.path}`, pack, zone: zone.slug }), repoKey: ref.slug, dropped: result.dropped };
  } catch (err) {
    if (err instanceof FragmentError) return { error: err.message };
    throw err;
  }
}

function materializePack(deps: MaterializeDeps, zone: ZoneInfo, pack: string, own: Fragment, repo: string, slug: string, defaults: Layer | null, override: Layer | null): PackOutcome {
  try {
    const result = mergePack(deps, zone, pack, own, defaults, override);
    if ("error" in result) return { pack, zone: zone.slug, ok: false, detail: result.error };
    for (const { key, layer, title } of result.dropped) warn("skills", title, { context: { pack, key, layer }, show: { title } });
    const path = packManifestPath(deps.mattstackRoot, slug, pack);
    const text = renderManifest(result.merged, { repo, pack, zone: zone.slug });
    deps.fs.mkdirp(dirname(path));
    const tmp = `${path}.tmp`;
    deps.fs.writeFile(tmp, text);
    deps.fs.rename(tmp, path);
    return { pack, zone: zone.slug, ok: true, path, layers: result.layers.map((l) => l.label) };
  } catch (err) {
    if (err instanceof FragmentError) return { pack, zone: zone.slug, ok: false, detail: err.message };
    throw err;
  }
}

/**
 * Sets aside (renames to `.stale`, never deletes) a bindings file this run did
 * not write, but only when the team its header records (`<org>/<team>`) is on
 * disk with settings that parse, and that team no longer has a pack of that
 * name claiming this repo. A file whose team folder or org clone is absent,
 * whose team settings do not parse (not pulled yet, mid-sync, an unreadable
 * mount), or whose header records no such zone is left alone, as is every
 * pack this run claimed, ok or failed, so a broken pack keeps its last good
 * bindings. It touches only `<root>/repos/<slug>/packs/<pack>/skills.jsonc`,
 * for a folder named like a pack: never a pack source, never a team folder. A
 * pack directory caught mid-checkout (its pack/skills.jsonc momentarily absent)
 * reads as no longer claiming, so its file can be set aside until the next
 * materialize rewrites it.
 */
function setAsideStale(deps: MaterializeDeps, ref: RepoRef, owned: Set<string>, allZones: ZoneInfo[]): { pruned: string[]; warnings: string[] } {
  const pruned: string[] = [];
  const warnings: string[] = [];
  const packsDir = join(deps.mattstackRoot, "repos", ref.slug, "packs");
  for (const pack of deps.fs.readDir(packsDir).sort()) {
    if (owned.has(pack) || !TEAM_NAME_RE.test(pack)) continue;
    const path = packManifestPath(deps.mattstackRoot, ref.slug, pack);
    if (dirname(dirname(path)) !== packsDir) continue;
    const text = deps.fs.readFile(path);
    const recorded = text === null ? null : readManifestZone(text);
    const zone = recorded === null ? undefined : allZones.find((z) => z.slug === recorded);
    if (!zone || !zoneTeamConfigReads(deps.fs, zone.dir)) continue;
    const stillClaims = zone.host === ref.host && zone.projects.includes(ref.path) &&
      claimingPacksIn(deps.fs, zone).some((c) => c.name === pack);
    if (stillClaims) continue;
    try {
      deps.fs.rename(path, `${path}.stale`);
      pruned.push(`${path}.stale`);
    } catch (err) {
      warnings.push(`could not set aside ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { pruned, warnings };
}

export function materializeRepo(deps: MaterializeDeps, remote: string | null): MaterializeRepoOutcome {
  const ref = remote ? parseRemote(remote) : null;
  if (!ref) return { kind: "no-remote" };
  const repo = `${ref.host}/${ref.path}`;

  const allZones = readZonesFrom(deps.fs, join(deps.mattstackRoot, "orgs"), { home: dirname(deps.mattstackRoot) });
  const zones = allZones.filter((z) => z.host === ref.host && z.projects.includes(ref.path));
  if (zones.length === 0) return { kind: "undeclared", repo };

  let defaults: Layer | null = null;
  let override: Layer | null = null;
  let sharedError: string | null = null;
  try {
    defaults = engineDefaults(deps);
    const overridePath = join(deps.mattstackRoot, "user", "skills", "overrides.jsonc");
    const overrideText = deps.fs.readFile(overridePath);
    if (overrideText !== null && !isBlankOverridesText(overrideText)) override = { label: "override", fragment: parseFragment(overrideText, overridePath) };
  } catch (err) {
    if (!(err instanceof FragmentError)) throw err;
    sharedError = err.message;
  }

  const claims = zones.map((zone) => ({ zone, claiming: claimingPacksIn(deps.fs, zone) }));
  const zonesByPack = new Map<string, string[]>();
  for (const { zone, claiming } of claims) {
    for (const { name } of claiming) zonesByPack.set(name, [...(zonesByPack.get(name) ?? []), zone.slug]);
  }

  const packs: PackOutcome[] = [];
  for (const { zone, claiming } of claims) {
    for (const { name: pack, own } of claiming) {
      const holders = zonesByPack.get(pack)!;
      if (holders.length > 1) {
        const detail = `pack "${pack}" is in ${holders.length} zones (${[...holders].sort().join(", ")}) that all claim ${repo}; they would all write one file, so declare the repo in only one of them`;
        packs.push({ pack, zone: zone.slug, ok: false, detail });
        continue;
      }
      if (sharedError !== null) packs.push({ pack, zone: zone.slug, ok: false, detail: sharedError });
      else if ("error" in own) packs.push({ pack, zone: zone.slug, ok: false, detail: own.error });
      else packs.push(materializePack(deps, zone, pack, own, repo, ref.slug, defaults, override));
    }
  }
  packs.sort((a, b) => a.pack.localeCompare(b.pack) || a.zone.localeCompare(b.zone));

  let migrated: string | null = null;
  const legacy = legacyManifestPath(deps.mattstackRoot, ref.slug);
  if (packs.some((p) => p.ok) && deps.fs.exists(legacy)) {
    migrated = `${legacy}.migrated`;
    deps.fs.rename(legacy, migrated);
  }

  const { pruned, warnings } = setAsideStale(deps, ref, new Set(packs.map((p) => p.pack)), allZones);
  return { kind: "written", repo, slug: ref.slug, packs, migrated, pruned, pruneWarnings: warnings };
}
