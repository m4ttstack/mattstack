// Code settings: a team's function lives as a .ts and .js pair in its code
// folder in the org clone. Readers and writers both use the clone; writers
// leave the push to the caller.
import { execFile } from "child_process";
import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { assertNotRealStoreInTest } from "../test-isolation.ts";
import { activeTeamIn } from "./active-team.ts";
import { orgDir, teamFolderRel } from "./paths.ts";
import { getDef } from "./registry-machinery.ts";
import { currentOrg, TEAM_NAME_RE } from "./stores.ts";
import { assertSharedWriteAllowed, refuseUnlessOwned, SettingsOwnershipRefusal, SharedStoreWriteRefused } from "./write.ts";

export type CodeRead =
  | { kind: "ok"; ts: string; js: string; team: string }
  | { kind: "none" }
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
  const { ts: tsPath, js: jsPath } = clonePair(key, team, org);
  const ts = readOrNull(tsPath);
  const js = readOrNull(jsPath);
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

/** A file's text at HEAD in the clone; null when HEAD lacks it or git cannot read it. */
function atHead(dir: string, rel: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", dir, "show", `HEAD:${rel}`], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }, (err, stdout) => resolve(err === null ? stdout : null));
  });
}

/**
 * The clone's pair when it differs from what HEAD holds: a save not committed yet (its push failed before the
 * daemon's round committed it), or `{ ts: null }` for such a removal. Null when the clone matches HEAD or the clone
 * is not a git repo.
 */
export async function unpublishedCode(key: string, team: string, opts: CodeOrgOpts = {}): Promise<{ ts: string | null } | null> {
  assertTeam(team);
  assertCodeKey(key);
  const org = opts.org ?? currentOrg();
  if (org === null) return null;
  const dir = orgDir(org);
  const isRepo = await new Promise<boolean>((resolve) => {
    execFile("git", ["-C", dir, "rev-parse", "--verify", "-q", "HEAD"], { env: { ...process.env, LC_ALL: "C" } }, (err) => resolve(err === null));
  });
  if (!isRepo) return null;
  const pair = clonePair(key, team, org);
  const [headTs, headJs] = await Promise.all([atHead(dir, codeFileRel(team, key, "ts")), atHead(dir, codeFileRel(team, key, "js"))]);
  const ts = readOrNull(pair.ts);
  return ts === headTs && readOrNull(pair.js) === headJs ? null : { ts };
}
