import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { orgDir } from "../src/settings/paths.ts";
import type { ScopeId } from "../src/settings/signed-org.ts";
import { trustCopyDir, trustRecordPath } from "../src/settings/trust-paths.ts";

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const HASH_1 = "1".repeat(64);
export const HASH_2 = "2".repeat(64);

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Points the org clone's HEAD at `sha` on `branch` with git's own files; no git runs. */
export function fakeHead(org: string, sha: string, branch = "main"): void {
  const git = join(orgDir(org), ".git");
  write(join(git, "HEAD"), `ref: refs/heads/${branch}\n`);
  write(join(git, "refs", "heads", branch), `${sha}\n`);
}

type Serve = { mode: "tree"; head: string } | { mode: "copy"; manifestHash: string } | { mode: "held" };

/** A trust record under the current HOME. `scopes` defaults to every served copy's hash as the accepted link. */
export function writeTrustRecord(org: string, o: { serve: Partial<Record<ScopeId, Serve>>; scopes?: Record<string, { manifestHash: string; seq: number; commit: string }>; local?: Record<string, unknown>; branch?: string }): void {
  const branch = o.branch ?? "main";
  const scopes = o.scopes ?? Object.fromEntries(Object.entries(o.serve).flatMap(([scope, s]) => (s?.mode === "copy" ? [[scope, { manifestHash: s.manifestHash, seq: 1, commit: SHA_A }]] : [])));
  write(
    trustRecordPath(org, branch),
    JSON.stringify({ v: 1, org, branch, identity: { host: "github.com", path: `${org}/org` }, state: { start: SHA_A, mark: SHA_A, foreign: [], scopes, anchored: {} }, local: o.local ?? {}, outcomes: {}, serve: o.serve, adopted: [], choices: [], updatedAt: new Date(0).toISOString() }),
  );
}

/** A copy folder holding `files` (relative paths as in the clone); objects are written as JSON. */
export function writeTrustCopy(org: string, scope: ScopeId, hash: string, files: Record<string, unknown>, branch = "main"): string {
  const dir = trustCopyDir(org, branch, scope, hash);
  for (const [rel, value] of Object.entries(files)) write(join(dir, rel), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  return dir;
}
