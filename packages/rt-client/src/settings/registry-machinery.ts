/**
 * The settings schema registry machinery (RT-47/RT-50): lookup and
 * validation over a static table describing every known settings key.
 *
 * This module is pure data plumbing — no file IO, no daemon dependency, safe
 * to import anywhere (including the daemon thread). The def TABLE itself
 * lives in registry-defs.ts (rt's rows today; a later task adds the rest of
 * the suite); this file only knows how to look a def up and check a value
 * against it.
 *
 * `migrated: true` means the reader for this key goes through the resolver.
 * `migrated: false` keys still appear in `rt settings list` (so the full
 * settings map is visible even before a key's reader has been ported), but
 * `set` on them refuses — see the spec's "Schema registry" section for why
 * writing a value nothing reads is the dishonesty class this design bans.
 *
 * `migrated` is omitted entirely (not `undefined` written out) for suite keys
 * outside rt's wave-1 legacy-file migration — deck/board/gitq/mattstack/claude
 * defs have no legacy file to migrate FROM, so the flag is meaningless for
 * them. `isMigrated()` is the one place that turns absence into "yes,
 * resolver-backed" — every other module must call it rather than testing
 * `def.migrated` directly, or a suite key's absent flag reads as `false` and
 * `set` refuses it.
 */

import { REGISTRY } from "./registry-defs.ts";
import LOCK from "./schema.lock.json" with { type: "json" };
import { layerJsonSchema, type JsonSchema } from "./schema.ts";
import { MIGRATION_STEPS, RENAMES } from "./migrations/index.ts";

export type SettingScope = "user" | "team" | "org" | "machine";

/** One link of a key's migration chain: reads the value at `version`, returns it at `version + 1`. */
export interface MigrationStep {
  version: number;
  up: (value: unknown) => unknown;
}

/** A code setting's function: where it runs and its signature, named by the host's global types. */
export type CodeMeta = {
  host: "board" | "shim" | "vscode";
  params: string[];
  returns: string;
  timeoutMs?: number;
  memoryBytes?: number;
};

export interface SettingDef {
  key: string;
  /** "code": the value is a .ts and .js file pair in the scope's code folder, never a store entry. */
  type: "string" | "number" | "boolean" | "object" | "array" | "code";
  code?: CodeMeta;
  scopes: SettingScope[];
  default?: unknown;
  /** What a reader gets with nothing set, for a key with no `default`. */
  defaultNote?: string;
  merge: "replace" | "deep" | "add";
  teamLocked?: boolean;
  secret?: boolean;
  repoScoped?: boolean;
  /** Only the repo rungs (and the registry default) may hold it: a value in a
      global team/user/machine section is refused on read and write. Implies
      repoScoped. */
  repoOnly?: boolean;
  migrated?: boolean;
  legacyFile?: string;
  pathGuardFields?: string[];
  /** JSON Schema of the value a reader receives (merged, for deep keys); attached from the lock. */
  schema?: JsonSchema;
  /** For deep-merge keys: `schema` with every object property optional, so one layer can be partial. */
  layerSchema?: JsonSchema;
  /** Bumped only on a breaking schema change; the lock file records it. Default 1. */
  storeVersion?: number;
  /** Steps from each older readable version, ascending; the last reaches storeVersion. */
  migrateFrom?: MigrationStep[];
  /** Keys whose store names hold older versions of this key. */
  renamedFrom?: string[];
  description: string;
  /** One short line per value of an enum key, keyed by the value. */
  optionDescriptions?: Record<string, string>;
}

type LockFile = Record<string, { storeVersion: number; schema: JsonSchema }>;

function attachSchemas(defs: readonly SettingDef[]): SettingDef[] {
  const lock = LOCK as LockFile;
  return defs.map((def) => {
    const entry = lock[def.key];
    if (!entry) return def;
    const withSchema: SettingDef = { ...def, schema: entry.schema, storeVersion: entry.storeVersion };
    if (def.merge === "deep" && def.type === "object") withSchema.layerSchema = layerJsonSchema(entry.schema);
    return withSchema;
  });
}

function attachMigrations(def: SettingDef): SettingDef {
  const renamedFrom = RENAMES[def.key];
  const owners = new Set([def.key, ...(renamedFrom ?? [])]);
  const steps = MIGRATION_STEPS.filter((s) => owners.has(s.key))
    .map(({ version, up }) => ({ version, up }))
    .sort((a, b) => a.version - b.version);
  if (steps.length === 0 && renamedFrom === undefined) return def;
  return { ...def, ...(steps.length > 0 ? { migrateFrom: steps } : {}), ...(renamedFrom ? { renamedFrom: [...renamedFrom] } : {}) };
}

const DEFS: readonly SettingDef[] = attachSchemas(REGISTRY).map(attachMigrations);
const BY_KEY: Map<string, SettingDef> = new Map(DEFS.map((def) => [def.key, def]));

/**
 * Keys this suite once registered and no longer reads. A machine that still
 * carries one upgrades with no manual step: it is skipped silently, never
 * reported as "from a newer rt".
 */
const RETIRED_KEYS: ReadonlySet<string> = new Set(["chat.handle", "mattstack.mode", "board.switchboardUrl", "board.defaultPack", "board.members", "rt.sdmEnrichment", "panes.relocationAutoAccept", "rt.runaway", "gitq.board", "board.ready", "board.readyActions", "board.turn"]);

export function isRetiredKey(key: string): boolean {
  return RETIRED_KEYS.has(key);
}

/** Looks up a def by its flat namespaced key (e.g. "rt.roles"). */
export function getDef(key: string): SettingDef | undefined {
  return BY_KEY.get(key);
}

/** Every registered def, in registry declaration order. */
export function allDefs(): SettingDef[] {
  return [...DEFS];
}

/** True unless `def.migrated` is explicitly `false` — see the module doc. */
export function isMigrated(def: SettingDef): boolean {
  return def.migrated !== false;
}

const PATH_LIKE = /^[/~]/;

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Checks whether `value` is a legal value for `def`: the JSON-ish type
 * matches def.type, and (when def.pathGuardFields is set) no guarded field
 * anywhere in the value looks like an absolute path or home-relative path
 * literal — those are only legal in the machine store's own file contents,
 * never as a shared-scope value (spec: "No path type exists ... enforced for
 * wave-1 keys on the hook field specifically").
 */
export function validateValue(def: SettingDef, value: unknown): { ok: true } | { ok: false; reason: string } {
  const typeCheck = checkType(def.type, value);
  if (!typeCheck.ok) return typeCheck;

  if (def.pathGuardFields && def.pathGuardFields.length > 0) {
    const violation = findPathGuardViolation(value, def.pathGuardFields);
    if (violation) {
      return {
        ok: false,
        reason: `field "${violation.field}" looks like a path literal ("${violation.value}"); path literals are only legal in the machine store`,
      };
    }
  }

  return { ok: true };
}

function checkType(type: SettingDef["type"], value: unknown): { ok: true } | { ok: false; reason: string } {
  switch (type) {
    case "string":
      return typeof value === "string" ? { ok: true } : { ok: false, reason: `expected string, got ${typeOf(value)}` };
    case "number":
      return typeof value === "number" ? { ok: true } : { ok: false, reason: `expected number, got ${typeOf(value)}` };
    case "boolean":
      return typeof value === "boolean" ? { ok: true } : { ok: false, reason: `expected boolean, got ${typeOf(value)}` };
    case "array":
      return Array.isArray(value) ? { ok: true } : { ok: false, reason: `expected array, got ${typeOf(value)}` };
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value)
        ? { ok: true }
        : { ok: false, reason: `expected object, got ${typeOf(value)}` };
    case "code":
      return { ok: false, reason: "a code setting lives in the team's code folder, not in a settings file" };
  }
}

/**
 * Walks a value looking for any object field named in `guardFields` whose
 * string value looks like a path literal (leading `/` or `~`). Recurses
 * through plain objects and arrays; best-effort (spec: "enforced for wave-1
 * keys on the hook field specifically, best-effort elsewhere").
 */
function findPathGuardViolation(
  value: unknown,
  guardFields: string[],
): { field: string; value: string } | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findPathGuardViolation(item, guardFields);
      if (hit) return hit;
    }
    return null;
  }

  if (value !== null && typeof value === "object") {
    for (const [field, fieldValue] of Object.entries(value as Record<string, unknown>)) {
      if (guardFields.includes(field) && typeof fieldValue === "string" && PATH_LIKE.test(fieldValue)) {
        return { field, value: fieldValue };
      }
      const hit = findPathGuardViolation(fieldValue, guardFields);
      if (hit) return hit;
    }
  }

  return null;
}
