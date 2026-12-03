// Code settings: a team's function lives as a .ts and .js pair in its code
// folder. Readers take the pair only from the served org state, so code
// nobody signed never runs; writers write the clone and leave the push to
// the caller.
import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { assertNotRealStoreInTest } from "../test-isolation.ts";
import { activeTeamIn } from "./active-team.ts";
import { orgDir, teamFolderRel } from "./paths.ts";
import { getDef } from "./registry-machinery.ts";
import { explainSetting } from "./resolve.ts";
import { currentOrg, TEAM_NAME_RE } from "./stores.ts";
import { grantedHeadTeamRoot, orgIsSigned, signedTeamRoot } from "./trust-serve.ts";
import { assertSharedWriteAllowed, refuseUnlessOwned, SettingsOwnershipRefusal, SharedStoreWriteRefused } from "./write.ts";

export type CodeRead =
  | { kind: "ok"; ts: string; js: string; team: string }
  | { kind: "none" }
  | { kind: "unsigned" }
  | { kind: "held" }
  | { kind: "incomplete"; ts: string | null; why: "no-js" | "no-ts" | "stale" };

const HEADER_PREFIX = "// source-sha256: ";

function assertTeam(team: string): void {
  if (!TEAM_NAME_RE.test(team)) throw new Error(`rt: "${team}" is not a team name`);
}

function assertCodeKey(key: string): void {
  if (getDef(key)?.type !== "code") throw new Error(`rt: "${key}" is not a code setting`);
}

/** The pair's path as git names it in the org clone. */
export function codeFileRel(team: string, key: string, ext: "ts" | "js"): string {
  assertTeam(team);
  assertCodeKey(key);
  return `${teamFolderRel(team)}/code/${key}.${ext}`;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** The source hash a compiled file's first line records; the compiler in @mattstack/code-settings writes it. */
function headerHash(js: string): string | null {
  const end = js.indexOf("\n");
  const first = end === -1 ? js : js.slice(0, end);
  if (!first.startsWith(HEADER_PREFIX)) return null;
  const hash = first.slice(HEADER_PREFIX.length).trim();
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

const pairMatches = (ts: string, js: string) => headerHash(js) === createHash("sha256").update(ts).digest("hex");

export function readCode(key: string, opts: { team?: string } & CodeOrgOpts = {}): CodeRead {
  assertCodeKey(key);
  if (opts.team !== undefined) assertTeam(opts.team);
  const org = opts.org ?? currentOrg();
  if (org === null) return { kind: "none" };
  const team = opts.team ?? activeTeamIn(org).team;
  if (team === null) return { kind: "none" };
  if (!orgIsSigned(org)) return { kind: "unsigned" };
  // The signed copy, never the clone: a save not yet pushed must not run, even at the granted HEAD.
  const root = signedTeamRoot(org, team);
  if (root === null || !existsSync(root)) return { kind: "held" };
  const ts = readOrNull(join(root, codeFileRel(team, key, "ts")));
  const js = readOrNull(join(root, codeFileRel(team, key, "js")));
  if (ts === null && js === null) return { kind: "none" };
  if (js === null) return { kind: "incomplete", ts, why: "no-js" };
  if (ts === null) return { kind: "incomplete", ts: null, why: "no-ts" };
  if (!pairMatches(ts, js)) return { kind: "incomplete", ts, why: "stale" };
  return { kind: "ok", ts, js, team };
}

class NoOrgForCode extends Error {}

/** The clone paths of the pair, after the checks every writer makes. */
/** A caller that writes and then pushes names the org once, so both act on the same one. */
export type CodeOrgOpts = { org?: string };

function clonePair(key: string, team: string, org: string): { ts: string; js: string } {
  return { ts: join(orgDir(org), codeFileRel(team, key, "ts")), js: join(orgDir(org), codeFileRel(team, key, "js")) };
}

function writablePair(key: string, team: string, opts: CodeOrgOpts = {}): { ts: string; js: string } {
  assertTeam(team);
  assertCodeKey(key);
  assertSharedWriteAllowed("team");
  const org = opts.org ?? currentOrg();
  if (org === null) throw new NoOrgForCode("rt: this Mac has no org, so there is no team code to change");
  const { ts, js } = clonePair(key, team, org);
  for (const path of [ts, js]) {
    assertNotRealStoreInTest(path);
    refuseUnlessOwned(org, path);
  }
  return { ts, js };
}

export type CodeWriteRefusal = { kind: "role" | "paused" | "no-org"; message: string };

/** Why this Mac may not change the team's code, or null when it may; the same checks a write makes, without writing. */
export function codeWriteRefusal(key: string, team: string, opts: CodeOrgOpts = {}): CodeWriteRefusal | null {
  assertTeam(team);
  assertCodeKey(key);
  try {
    writablePair(key, team, opts);
    return null;
  } catch (err) {
    if (err instanceof SettingsOwnershipRefusal) return { kind: "role", message: err.message };
    if (err instanceof SharedStoreWriteRefused) return { kind: "paused", message: err.message };
    if (err instanceof NoOrgForCode) return { kind: "no-org", message: err.message };
    throw err;
  }
}

/** Both temp files land before either is renamed, so a failed write leaves no stray file and at most a pair readers see as stale. */
function writePair(paths: { ts: string; js: string }, ts: string, js: string): void {
  mkdirSync(dirname(paths.ts), { recursive: true });
  const suffix = `${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const temps = { ts: `${paths.ts}.${suffix}`, js: `${paths.js}.${suffix}` };
  try {
    writeFileSync(temps.ts, ts);
    writeFileSync(temps.js, js);
    renameSync(temps.js, paths.js);
    renameSync(temps.ts, paths.ts);
  } catch (err) {
    for (const temp of [temps.ts, temps.js]) {
      try {
        unlinkSync(temp);
      } catch {
        // never written, or already renamed
      }
    }
    throw err;
  }
}

/** Writes the source and its compiled file together; the caller pushes. */
export function writeCode(key: string, team: string, ts: string, js: string, opts: CodeOrgOpts = {}): void {
  const paths = writablePair(key, team, opts);
  if (!pairMatches(ts, js)) throw new Error(`rt: the compiled ${key} does not match its source, so it was not saved`);
  writePair(paths, ts, js);
}

/** Removes the pair; true when there was a file to remove. The caller pushes. */
export function removeCode(key: string, team: string, opts: CodeOrgOpts = {}): boolean {
  const paths = writablePair(key, team, opts);
  const present = existsSync(paths.ts) || existsSync(paths.js);
  rmSync(paths.js, { force: true });
  rmSync(paths.ts, { force: true });
  return present;
}

/** The old board settings a team converts to code, as the team's own store holds them: no user layer, no default. */
export type TeamBoardSettings = { ready: unknown; readyActions: unknown; turn: unknown };

/** What `rt settings code convert` reads: each old board key as the team resolves it without the user layer (the team's store, else the org's), undefined where neither holds one. */
export function teamBoardSettings(opts: { team?: string } = {}): TeamBoardSettings {
  const read = (key: string): unknown => {
    const rows = explainSetting(key, { team: opts.team });
    const row = rows.find((r) => r.scope === "team" && r.present) ?? rows.find((r) => r.scope === "org" && r.present);
    return row?.value;
  };
  return { ready: read("board.ready"), readyActions: read("board.readyActions"), turn: read("board.turn") };
}

/** The board code keys that replace each old board key once a team has code for them. */
const REPLACED_BY: Record<string, string[]> = {
  "board.ready": ["board.code.ready"],
  "board.readyActions": ["board.code.readyActions"],
  "board.turn": ["board.code.authorTurn", "board.code.reviewerTurn"],
};

/** Every code key that can replace `key`, whatever code a team has; empty for a key no code replaces. */
export function codeReplaceable(key: string): string[] {
  return [...(REPLACED_BY[key] ?? [])];
}

/** The code keys whose team code replaces `key` for `team` (only running code counts); empty when none does or a read fails. */
export function codeReplacing(key: string, team: string | null): string[] {
  const replacedBy = REPLACED_BY[key];
  if (!replacedBy || team === null || !TEAM_NAME_RE.test(team)) return [];
  return replacedBy.filter((codeKey) => {
    try {
      return readCode(codeKey, { team }).kind === "ok";
    } catch {
      return false;
    }
  });
}

/**
 * The clone's pair when it differs from what HEAD holds: a save not committed yet (its push failed before the
 * daemon's round committed it), or `{ ts: null }` for such a removal. Judged only while the team is served from the
 * tree at its granted HEAD, where the signed copy is HEAD's content; a held team, a missing copy, or a HEAD that moved
 * past its grant read null, since there the clone is not known to be this Mac's edit. A save the daemon committed but
 * could not push also moves HEAD past the grant, so it reads null too: telling it from a pull needs the local signing
 * plan 4 adds, which serves such a save from its own link.
 */
export function unpublishedCode(key: string, team: string, opts: CodeOrgOpts = {}): { ts: string | null } | null {
  assertTeam(team);
  assertCodeKey(key);
  const org = opts.org ?? currentOrg();
  if (org === null || !orgIsSigned(org)) return null;
  const root = grantedHeadTeamRoot(org, team);
  if (root === null || !existsSync(root)) return null;
  const signedTs = readOrNull(join(root, codeFileRel(team, key, "ts")));
  const signedJs = readOrNull(join(root, codeFileRel(team, key, "js")));
  const clone = clonePair(key, team, org);
  const ts = readOrNull(clone.ts);
  const js = readOrNull(clone.js);
  return ts === signedTs && js === signedJs ? null : { ts };
}

/** Whether the clone holds either half of a key's pair, served or not: code saved on this Mac that is not pushed yet still counts. */
export function codeInClone(key: string, team: string, opts: CodeOrgOpts = {}): boolean {
  assertTeam(team);
  assertCodeKey(key);
  const org = opts.org ?? currentOrg();
  if (org === null) return false;
  const { ts, js } = clonePair(key, team, org);
  return existsSync(ts) || existsSync(js);
}
