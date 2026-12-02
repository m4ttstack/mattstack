// Code settings: a team's function lives as a .ts and .js pair in its code
// folder. Readers take the pair only from the served org state, so code
// nobody signed never runs; writers write the clone and leave the push to
// the caller.
import { createHash } from "crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { assertNotRealStoreInTest } from "../test-isolation.ts";
import { activeTeam } from "./active-team.ts";
import { orgDir, teamFolderRel } from "./paths.ts";
import { getDef } from "./registry-machinery.ts";
import { currentOrg, TEAM_NAME_RE } from "./stores.ts";
import { orgIsSigned, servedTeamRoot } from "./trust-serve.ts";
import { assertSharedWriteAllowed, refuseUnlessOwned } from "./write.ts";

export type { CodeMeta } from "./registry-machinery.ts";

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

export function readCode(key: string, opts: { team?: string } = {}): CodeRead {
  assertCodeKey(key);
  if (opts.team !== undefined) assertTeam(opts.team);
  const org = currentOrg();
  if (org === null) return { kind: "none" };
  const team = opts.team ?? activeTeam().team;
  if (team === null) return { kind: "none" };
  if (!orgIsSigned(org)) return { kind: "unsigned" };
  const root = servedTeamRoot(org, team);
  if (root === null) return { kind: "held" };
  const ts = readOrNull(join(root, codeFileRel(team, key, "ts")));
  const js = readOrNull(join(root, codeFileRel(team, key, "js")));
  if (ts === null && js === null) return { kind: "none" };
  if (js === null) return { kind: "incomplete", ts, why: "no-js" };
  if (ts === null) return { kind: "incomplete", ts: null, why: "no-ts" };
  if (headerHash(js) !== createHash("sha256").update(ts).digest("hex")) return { kind: "incomplete", ts, why: "stale" };
  return { kind: "ok", ts, js, team };
}

/** The clone paths of the pair, after the checks every writer makes. */
function writablePair(key: string, team: string): { ts: string; js: string } {
  assertTeam(team);
  assertCodeKey(key);
  assertSharedWriteAllowed("team");
  const org = currentOrg();
  if (org === null) throw new Error("rt: this Mac has no org, so there is no team code to change");
  const ts = join(orgDir(org), codeFileRel(team, key, "ts"));
  const js = join(orgDir(org), codeFileRel(team, key, "js"));
  for (const path of [ts, js]) {
    assertNotRealStoreInTest(path);
    refuseUnlessOwned(org, path);
  }
  return { ts, js };
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/** Writes the source and its compiled file together; the caller pushes. */
export function writeCode(key: string, team: string, ts: string, js: string): void {
  const paths = writablePair(key, team);
  writeAtomic(paths.ts, ts);
  writeAtomic(paths.js, js);
}

export function removeCode(key: string, team: string): void {
  const paths = writablePair(key, team);
  rmSync(paths.js, { force: true });
  rmSync(paths.ts, { force: true });
}
