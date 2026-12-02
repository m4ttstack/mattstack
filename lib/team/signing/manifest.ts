import { TEAM_NAME_RE } from "../../../packages/rt-client/src/settings/stores.ts";
import { canonicalBytes, sha256Hex } from "./canonical.ts";
import { FORGE_HANDLE_RE, type FileEntry, type Manifest, type ManifestBody, type ScopeId } from "./types.ts";

export const KEYS_REL = "mattstack/org/keys.json";

const HEX64 = /^[0-9a-f]{64}$/;
const MODES: readonly string[] = ["100644", "100755"];
const BODY_KEYS = ["v", "org", "branch", "scope", "seq", "prev", "files", "signer"] as const;

export function manifestPath(scope: ScopeId): string {
  return scope === "org" ? "mattstack/manifest.json" : `mattstack/teams/${scope.slice("team:".length)}/manifest.json`;
}

/** The scope whose manifest sits at `path`, or null for any other path. */
export function scopeOfManifestPath(path: string): ScopeId | null {
  if (path === manifestPath("org")) return "org";
  const team = /^mattstack\/teams\/([^/]+)\/manifest\.json$/.exec(path)?.[1];
  return team !== undefined && TEAM_NAME_RE.test(team) && manifestPath(`team:${team}`) === path ? `team:${team}` : null;
}

/** The paths whose mode or content differ between two file lists. */
export function changedPaths(a: FileEntry[], b: FileEntry[]): string[] {
  const key = (f: FileEntry) => `${f.mode} ${f.sha256}`;
  const before = new Map(a.map((f) => [f.path, key(f)]));
  const after = new Map(b.map((f) => [f.path, key(f)]));
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)).sort();
}

export function sameFiles(a: FileEntry[], b: FileEntry[]): boolean {
  return changedPaths(a, b).length === 0;
}

/** Byte order of the UTF-8 paths, the order git lists a tree in. */
export function pathOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function signedBytes(body: ManifestBody): Uint8Array {
  return canonicalBytes(body);
}

export function manifestHash(m: Manifest): string {
  return sha256Hex(canonicalBytes(m));
}

export function serializeManifest(m: Manifest): string {
  return `${JSON.stringify(m, null, 2)}\n`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function exactKeys(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (!isRecord(v)) return false;
  const have = Object.keys(v);
  return have.length === keys.length && keys.every((k) => Object.hasOwn(v, k));
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

function isScope(v: unknown): v is ScopeId {
  return v === "org" || (typeof v === "string" && v.startsWith("team:") && TEAM_NAME_RE.test(v.slice("team:".length)));
}

function isFiles(v: unknown): v is FileEntry[] {
  if (!Array.isArray(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const f = v[i];
    if (!exactKeys(f, ["path", "mode", "sha256"])) return false;
    if (!nonEmpty(f.path) || f.path.includes("\0") || !MODES.includes(f.mode as string) || typeof f.sha256 !== "string" || !HEX64.test(f.sha256)) return false;
    if (i > 0 && pathOrder((v[i - 1] as FileEntry).path, f.path) >= 0) return false;
  }
  return true;
}

/** ssh-keygen's armor: base64 in lines of 70, one trailing newline. Any other wrapping of the same signature would hash as another link. */
function canonicalArmor(sig: string): boolean {
  const m = /^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)\n-----END SSH SIGNATURE-----\n$/.exec(sig);
  if (m === null) return false;
  const flat = m[1]!.replaceAll("\n", "");
  return flat !== "" && m[1] === (flat.match(/.{1,70}/g) ?? []).join("\n");
}

export function parseManifest(text: string): Manifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!exactKeys(raw, ["body", "sig"]) || typeof raw.sig !== "string" || !canonicalArmor(raw.sig)) return null;
  const b = raw.body;
  if (!isRecord(b) || !isScope(b.scope)) return null;
  if (!exactKeys(b, b.scope === "org" ? BODY_KEYS : [...BODY_KEYS, "generation"])) return null;
  if (b.scope !== "org" && (typeof b.generation !== "string" || !HEX64.test(b.generation))) return null;
  if (b.v !== 1 || !nonEmpty(b.branch)) return null;
  if (!exactKeys(b.org, ["host", "path"]) || !nonEmpty(b.org.host) || !nonEmpty(b.org.path)) return null;
  if (typeof b.seq !== "number" || !Number.isSafeInteger(b.seq) || b.seq < 1) return null;
  if (b.seq === 1 ? b.prev !== null : typeof b.prev !== "string" || !HEX64.test(b.prev)) return null;
  if (!isFiles(b.files)) return null;
  if (!exactKeys(b.signer, ["username", "fingerprint"]) || typeof b.signer.username !== "string" || !FORGE_HANDLE_RE.test(b.signer.username) || !nonEmpty(b.signer.fingerprint)) return null;
  return raw as Manifest;
}
