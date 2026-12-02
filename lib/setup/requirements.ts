/**
 * Pack requirements reader: parses the active team's pack requirements at
 * orgs/<org>/mattstack/teams/<team>/plugin/requirements.jsonc, the only
 * pack this Mac installs, and the org's at
 * orgs/<org>/mattstack/org/requirements.jsonc, then folds them into one entry
 * so `rt setup` can draw their tools/integrations into the plan.
 */

import { join } from "path";
import type { Integration } from "./contract.ts";
import { INTEGRATIONS } from "./integrations.ts";
import { stripJsonc } from "../jsonc.ts";
import { activeTeamFor } from "../team/active-team.ts";
import type { Probes } from "./probes.ts";
import { orgDirUnder } from "../rt-paths.ts";
import { servedOrgPath, servedTeamDir } from "../team/served.ts";
import { TEAM_PACK_FOLDER, isUnconvertedTeamPack, remedySentence, unconvertedTeamPackError } from "../team/team-pack-path.ts";

export interface ToolRequirement {
  name: string;
  floor?: string;
  why: string;
  install?: ToolInstall;
  connect?: { integration: Integration } | { verb: string[]; label: string };
  optional?: boolean;
}

export type HostArch = "arm64" | "x86_64";

/** A team-pinned binary for one processor: rt downloads `url`, checks `sha256`, and installs `extract` (or the download itself when "") as ~/.local/bin/<name>. */
export interface ToolDownloadPin {
  url: string;
  sha256: string;
  extract: string;
}

export interface ToolInstall {
  /** A page the member opens to install it by hand. */
  url?: string;
  download?: Partial<Record<HostArch, ToolDownloadPin>>;
}

export interface PackRequirements {
  pack: string;
  tools: ToolRequirement[];
  integrations: Integration[];
  chrome?: { required: boolean; signedIntoApp?: string };
  workType?: string;
  error?: string;
  excludeOrg?: string[];
  orgOnly?: true;
  orgError?: string;
}

const REQUIREMENTS_FILE = "requirements.jsonc";

const KNOWN_INTEGRATION_IDS = new Set<Integration>(Object.keys(INTEGRATIONS) as Integration[]);

/** The active team's requirements with the org file folded in; [] when this Mac has no active team, the org slug is empty, or neither file declares any. */
export function readPackRequirements(p: Pick<Probes, "readDir" | "readFile" | "exists" | "home">, org: string, team?: string | null): PackRequirements[] {
  if (org === "") return [];
  const teamName = team === undefined ? activeTeamFor(p, org).team : team;
  if (teamName === null) return [];
  // The served state: a required tool nobody signed is never installed or run.
  const teamReq = readTeamRequirements(p, org, teamName);
  const orgFile = servedOrgPath(p.home, org, `mattstack/org/${REQUIREMENTS_FILE}`);
  if (orgFile === null || !p.exists(orgFile)) return teamReq === null ? [] : [teamReq];
  const text = p.readFile(orgFile);
  const orgReq = text === null
    ? { pack: "org", tools: [], integrations: [], error: `could not read ${orgFile}` }
    : parseRequirements("org", text);
  return [mergeOrgRequirements(teamReq, teamName, orgReq)];
}

function readTeamRequirements(p: Pick<Probes, "readDir" | "readFile" | "exists" | "home">, org: string, team: string): PackRequirements | null {
  const teamFolder = servedTeamDir(p.home, org, team);
  if (teamFolder === null) return null;
  // A throw here would fail the whole plan before any row draws, so the reader reports through `error`.
  if (isUnconvertedTeamPack(p, teamFolder, team)) {
    return { pack: team, tools: [], integrations: [], error: remedySentence(unconvertedTeamPackError(orgDirUnder(p.home, org), team)) };
  }
  const file = join(teamFolder, TEAM_PACK_FOLDER, REQUIREMENTS_FILE);
  if (!p.exists(file)) return null;
  const text = p.readFile(file);
  // A file that is there but cannot be read is reported, never skipped.
  if (text === null) return { pack: team, tools: [], integrations: [], error: `could not read ${file}` };
  return parseRequirements(team, text);
}

/** Org failures go on `orgError`: `error` fails the pack stage (lib/setup/pack.ts), and an org mistake must not block a team's own tools. */
export function mergeOrgRequirements(team: PackRequirements | null, teamName: string, org: PackRequirements): PackRequirements {
  const removed = new Set(team?.excludeOrg ?? []);
  const teamNames = new Set((team?.tools ?? []).map((t) => t.name));
  const kept = org.tools.filter((t) => !removed.has(t.name) && !teamNames.has(t.name));
  const dropped = new Set<string>(removed);
  for (const t of org.tools) {
    if (!kept.includes(t) && t.connect && "integration" in t.connect) dropped.add(t.connect.integration);
  }
  const integrations = [...new Set([...(team?.integrations ?? []), ...org.integrations.filter((i) => !dropped.has(i))])];
  const base: PackRequirements = team ?? { pack: teamName, tools: [], integrations: [], orgOnly: true };
  return { ...base, tools: [...(team?.tools ?? []), ...kept], integrations, ...(org.error ? { orgError: org.error.replaceAll(packLabel(org.pack), "") } : {}) };
}

function packLabel(packName: string): string {
  return `pack "${packName}": `;
}

/** The daemon runs `<name> --version` after a pull with no click, so a name carrying a path would run a file from the pulled clone. */
const BARE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Malformed entries and a dropped connect.integration are both reported through `error`, never silently — `index`/`packName` name which tool a pack author needs to fix, since two skipped entries in one file would otherwise render as identical, unactionable text. */
function parseToolRequirement(t: unknown, index: number, packName: string): { tool: ToolRequirement | null; error?: string } {
  if (typeof t !== "object" || t === null) return { tool: null, error: `${packLabel(packName)}tools[${index}] is malformed, skipped` };
  const o = t as Record<string, unknown>;
  if (typeof o.name !== "string" || typeof o.why !== "string") {
    return { tool: null, error: `${packLabel(packName)}tools[${index}] is malformed, skipped` };
  }
  if (!BARE_COMMAND.test(o.name)) {
    return { tool: null, error: `${packLabel(packName)}tools[${index}] name must be a plain command like "gh", with no path or spaces, skipped` };
  }

  const result: ToolRequirement = { name: o.name, why: o.why };
  if (typeof o.floor === "string") result.floor = o.floor;
  if (typeof o.optional === "boolean") result.optional = o.optional;

  let installError: string | undefined;
  if (typeof o.install === "object" && o.install !== null) {
    const i = o.install as Record<string, unknown>;
    const install: ToolInstall = {};
    if (typeof i.url === "string") install.url = i.url;
    if (i.download !== undefined) {
      const parsed = parseDownload(i.download);
      if (typeof parsed === "string") installError = `${packLabel(packName)}tool "${result.name}" install.download ${parsed}, so it has no one-click install`;
      else install.download = parsed;
    }
    result.install = install;
  }

  let connectError: string | undefined;
  if (typeof o.connect === "object" && o.connect !== null) {
    const c = o.connect as Record<string, unknown>;
    if (typeof c.integration === "string") {
      if (KNOWN_INTEGRATION_IDS.has(c.integration as Integration)) {
        result.connect = { integration: c.integration as Integration };
      } else {
        connectError = `${packLabel(packName)}tool "${result.name}" declares unknown integration "${c.integration}"`;
      }
    } else if (Array.isArray(c.verb) && c.verb.every((v) => typeof v === "string") && typeof c.label === "string") {
      result.connect = { verb: c.verb as string[], label: c.label };
    }
  }

  const errors = [installError, connectError].filter((e): e is string => e !== undefined);
  return { tool: result, error: errors.length > 0 ? errors.join("; ") : undefined };
}

const SHA256 = /^[0-9a-f]{64}$/;

/** The pins, or a phrase saying what is wrong with them. */
function parseDownload(d: unknown): Partial<Record<HostArch, ToolDownloadPin>> | string {
  if (typeof d !== "object" || d === null || Array.isArray(d)) return "must be an object keyed by arm64 and x86_64";
  const pins: Partial<Record<HostArch, ToolDownloadPin>> = {};
  for (const [arch, pin] of Object.entries(d as Record<string, unknown>)) {
    if (arch !== "arm64" && arch !== "x86_64") return `has an unknown processor "${arch}" (use arm64 or x86_64)`;
    if (typeof pin !== "object" || pin === null) return `${arch} must be an object with url and sha256`;
    const { url, sha256, extract = "" } = pin as Record<string, unknown>;
    if (typeof url !== "string" || !isHttps(url)) return `${arch}.url must be an https link`;
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) return `${arch}.sha256 must be 64 lowercase hex characters`;
    if (typeof extract !== "string" || extract.startsWith("/") || extract.split("/").includes("..")) {
      return `${arch}.extract must be a path inside the archive`;
    }
    pins[arch] = { url, sha256, extract };
  }
  return pins;
}

function isHttps(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname !== "";
  } catch {
    return false;
  }
}

/** stripJsonc + shape validation. Unknown integration ids and malformed tool entries are dropped, not fatal — the pack still yields whatever parsed, plus `error` naming what was dropped. Totally unparsable JSON or a non-object root yields empty tools/integrations with `error` set. */
export function parseRequirements(packName: string, text: string): PackRequirements {
  let raw: unknown;
  try {
    raw = JSON.parse(stripJsonc(text));
  } catch (e) {
    return { pack: packName, tools: [], integrations: [], error: `invalid JSON: ${(e as Error).message}` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { pack: packName, tools: [], integrations: [], error: "requirements.jsonc must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];

  const tools: ToolRequirement[] = [];
  if (Array.isArray(obj.tools)) {
    obj.tools.forEach((t, index) => {
      const { tool, error } = parseToolRequirement(t, index, packName);
      if (tool) tools.push(tool);
      if (error) errors.push(error);
    });
  }

  const integrations: Integration[] = [];
  if (Array.isArray(obj.integrations)) {
    for (const id of obj.integrations) {
      if (typeof id === "string" && KNOWN_INTEGRATION_IDS.has(id as Integration)) integrations.push(id as Integration);
      else errors.push(`unknown integration "${String(id)}"`);
    }
  }

  const result: PackRequirements = { pack: packName, tools, integrations };

  if (typeof obj.chrome === "object" && obj.chrome !== null) {
    const c = obj.chrome as Record<string, unknown>;
    if (typeof c.required === "boolean") {
      result.chrome = { required: c.required, ...(typeof c.signedIntoApp === "string" ? { signedIntoApp: c.signedIntoApp } : {}) };
    }
  }
  if (Array.isArray(obj.excludeOrg)) {
    result.excludeOrg = obj.excludeOrg.filter((n): n is string => typeof n === "string");
    if (result.excludeOrg.length !== obj.excludeOrg.length) errors.push("excludeOrg entries must be strings");
  }
  if (typeof obj.workType === "string") result.workType = obj.workType;
  if (errors.length > 0) result.error = errors.join("; ");

  return result;
}
