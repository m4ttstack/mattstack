/**
 * Where rendered husk-pack trees live and how a reader picks one. Kept apart
 * from render-cache.ts, which loads the compile, so the resolver and run
 * provenance can read the cache without it.
 */
import { basename, dirname, join, normalize } from "node:path";
import { stripJsonc } from "../jsonc.ts";
import { teamPackRel } from "../../packages/rt-client/src/settings/paths.ts";
import { servedTeamNames, servedTeamRootUnder } from "../team/served.ts";
import { compareVersions, ENGINE_PACK_REF, findInstalledPluginDir, findPluginVersionDirs } from "./installed-plugins.ts";

export type RenderStamp = { rtBuild: string; mattstack: string; inputHash: string };

export const STAMP_FILE = "render.json";

/** Siblings a render in flight writes and then renames away. */
export const IN_FLIGHT_RE = /\.(tmp|old)-/;

type TreeFs = { exists(p: string): boolean; readDir(p: string): string[] };

/** Where every member's rendered trees live: `~/.mattstack/rt/rendered`. */
export function renderRoot(home: string): string {
  return join(home, ".mattstack", "rt", "rendered");
}

export function treeDir(root: string, org: string, plugin: string, packVersion: string, mattstack: string): string {
  return join(root, org, plugin, packVersion, mattstack);
}

export function parseStamp(text: string | null): RenderStamp | null {
  if (text === null) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return null;
    const { rtBuild, mattstack, inputHash } = raw;
    return typeof rtBuild === "string" && typeof mattstack === "string" && typeof inputHash === "string" ? { rtBuild, mattstack, inputHash } : null;
  } catch {
    return null;
  }
}

/** A pack opts into husks with `"husks": true` in its own `pack/skills.jsonc`. */
export function isHuskPack(readFile: (p: string) => string | null, packDir: string): boolean {
  const text = readFile(join(packDir, "pack", "skills.jsonc"));
  if (text === null) return false;
  try {
    return (JSON.parse(stripJsonc(text)) as { husks?: unknown } | null)?.husks === true;
  } catch {
    return false;
  }
}

type RegistryFs = TreeFs & { readFile(p: string): string | null };

/**
 * The installed husk a rendered unit stands in for: `<copy>/<unitPath>` when
 * it is there, else any husk of the unit's name, since a door's husk sits in
 * `skills/` while the render serves its id from the base unit.
 */
export function installedHuskIn(fs: TreeFs, copy: string, unitPath: string): string | null {
  const leaf = unitPath.slice(unitPath.lastIndexOf("/") + 1);
  const attachments = join(copy, "attachments");
  const candidates = [join(copy, unitPath), join(copy, "skills", leaf), join(attachments, leaf), ...fs.readDir(attachments).map((group) => join(attachments, group, leaf))];
  return candidates.find((c) => fs.exists(c)) ?? null;
}

/** The render tree (`<root>/<org>/<plugin>/<version>/<mattstack>`) a folder sits in; null outside the render root. */
export function renderTreeOfDir(dir: string, home: string): string | null {
  const root = renderRoot(home);
  const text = normalize(dir);
  if (!text.startsWith(`${root}/`)) return null;
  const [org, plugin, version, mattstack] = text.slice(root.length + 1).split("/");
  return org && plugin && version && mattstack ? join(root, org, plugin, version, mattstack) : null;
}

/**
 * For a folder inside a render tree (`<root>/<org>/<plugin>/<version>/<mattstack>/<unit>`),
 * the installed husk of that unit at that pack version; null outside the
 * render root, without exactly one installed copy, or when that copy's
 * marketplace belongs to another org.
 */
export function installedHuskForTreeDir(fs: RegistryFs, home: string, dir: string): string | null {
  const root = renderRoot(home);
  const text = normalize(dir);
  if (!text.startsWith(`${root}/`)) return null;
  const [org, plugin, version, , ...unit] = text.slice(root.length + 1).split("/");
  if (!org || !plugin || !version || unit.length === 0) return null;
  const copies = findPluginVersionDirs(fs, home, plugin, version);
  if (copies.length !== 1) return null;
  const copyOrg = orgOfInstalledCopy(fs, home, copies[0]!);
  return copyOrg === null || copyOrg === org ? installedHuskIn(fs, copies[0]!, unit.join("/")) : null;
}

/**
 * True when any org clone on this Mac carries a team pack that opts into
 * husks, read from files alone, so the daemon asks before it loads the
 * compile. Layouts 3 to 5 keep a team's pack at `mattstack/teams/<team>/plugin`.
 */
export function anyHuskPack(fs: RegistryFs, home: string): boolean {
  const orgs = join(home, ".mattstack", "orgs");
  return fs.readDir(orgs).some((org) => {
    // A team's served folder: a husk opt-in nobody signed does not make the daemon load the compile.
    return servedTeamNames(home, org, fs.readDir(join(orgs, org, "mattstack", "teams"))).some((team) => {
      const root = servedTeamRootUnder(home, org, team);
      return root !== null && isHuskPack(fs.readFile, join(root, teamPackRel(team)));
    });
  });
}

function manifestVersion(fs: RegistryFs, dir: string): string | null {
  try {
    const version = (JSON.parse(fs.readFile(join(dir, ".claude-plugin", "plugin.json")) ?? "null") as { version?: unknown } | null)?.version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

/**
 * The mattstack plugin Claude Code loads, from its install registry
 * (`installed_plugins.json`), the user install first: renders, the resolver
 * and run provenance all name the installed mattstack through this, so they
 * agree on which tree is current. Without a registry entry, the newest
 * version folder in the plugin cache.
 */
export function activeMattstack(fs: RegistryFs, home: string): { dir: string; version: string } | null {
  try {
    const parsed = JSON.parse(fs.readFile(join(home, ".claude", "plugins", "installed_plugins.json")) ?? "null") as { plugins?: Record<string, unknown> } | null;
    const raw = parsed?.plugins?.[ENGINE_PACK_REF];
    const entries = (Array.isArray(raw) ? raw : []).filter((e): e is { installPath: string; scope?: unknown } => typeof e?.installPath === "string" && fs.exists(e.installPath));
    const entry = entries.find((e) => e.scope === "user") ?? entries[0];
    if (entry) {
      const version = manifestVersion(fs, entry.installPath);
      if (version !== null) return { dir: entry.installPath, version };
    }
  } catch {
    // an unreadable registry falls back to the cache folders
  }
  const dir = findInstalledPluginDir(fs, home, ENGINE_PACK_REF);
  if (dir === null) return null;
  return { dir, version: manifestVersion(fs, dir) ?? dir.slice(dir.lastIndexOf("/") + 1) };
}

/**
 * The org whose marketplace is `marketplace`, the name its team packs
 * install under: the one rt generates for the org, or the clone's own,
 * which carry the same name. Null when no org on this Mac has it.
 */
export function orgOfMarketplace(fs: RegistryFs, home: string, marketplace: string): string | null {
  const roots = [join(home, ".mattstack", "rt", "marketplaces"), join(home, ".mattstack", "orgs")];
  const names = (path: string) => {
    try {
      return (JSON.parse(stripJsonc(fs.readFile(path) ?? "null")) as { name?: unknown } | null)?.name === marketplace;
    } catch {
      return false;
    }
  };
  const orgs = [...new Set(roots.flatMap((root) => fs.readDir(root)))].sort();
  return orgs.find((org) => roots.some((root) => names(join(root, org, ".claude-plugin", "marketplace.json")))) ?? null;
}

/** The org an installed copy (`<cache>/<market>/<plugin>/<version>`) renders under, found from its marketplace. */
export function orgOfInstalledCopy(fs: RegistryFs, home: string, copy: string): string | null {
  return orgOfMarketplace(fs, home, basename(dirname(dirname(copy))));
}

/**
 * The rendered tree a reader uses for one installed pack version: the
 * installed mattstack's tree when there is one, else the newest. Only a
 * folder holding its stamp counts. With `org`, only that org's trees; a
 * caller that cannot tell the org reads any.
 */
export function pickRenderTree(fs: TreeFs, root: string, plugin: string, packVersion: string, mattstack: string | null, org: string | null = null): string | null {
  for (const each of org === null ? fs.readDir(root).sort() : [org]) {
    const versionDir = join(root, each, plugin, packVersion);
    const trees = fs.readDir(versionDir).filter((name) => !IN_FLIGHT_RE.test(name) && fs.exists(join(versionDir, name, STAMP_FILE)));
    if (trees.length === 0) continue;
    const chosen = mattstack !== null && trees.includes(mattstack) ? mattstack : trees.reduce((best, v) => (compareVersions(v, best) > 0 ? v : best));
    return join(versionDir, chosen);
  }
  return null;
}
