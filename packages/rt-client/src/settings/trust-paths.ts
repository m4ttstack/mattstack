/**
 * Where each Mac keeps what it accepted of a signed org, outside the clone. The one source of these paths:
 * lib/team/signing writes here and the rt-client readers serve from here. HOME is read at call time, as in paths.ts.
 */

import { homedir } from "os";
import { join } from "path";
import { scopeDirName, type ScopeId } from "./signed-org.ts";

const MANIFEST_HASH_RE = /^[0-9a-f]{64}$/;

function home(): string {
  return process.env.HOME ?? homedir();
}

/** ~/.mattstack/rt/trust: one folder per org. */
export function trustRootDir(): string {
  return join(home(), ".mattstack", "rt", "trust");
}

/** ~/.mattstack/rt/trust/<org>: moved with the org on a rename. */
export function trustOrgDir(org: string): string {
  return trustOrgDirUnder(home(), org);
}

/** The `Under` forms take the home a caller carries (setup probes), so they never read the ambient HOME. */
export function trustOrgDirUnder(homeDir: string, org: string): string {
  return join(homeDir, ".mattstack", "rt", "trust", org);
}

/** The branch is URI-encoded so `a/org` never nests inside the folder of a branch named `a`; `.`, `..` and an empty name, which encoding leaves as they are, would name the folder itself or its parent, so they throw. */
function branchSegment(branch: string): string {
  if (branch === "" || branch === "." || branch === "..") throw new Error(`not a branch name: ${JSON.stringify(branch)}`);
  return encodeURIComponent(branch);
}

export function trustRecordPath(org: string, branch: string): string {
  return trustRecordPathUnder(home(), org, branch);
}

export function trustRecordPathUnder(homeDir: string, org: string, branch: string): string {
  return join(trustOrgDirUnder(homeDir, org), `${branchSegment(branch)}.json`);
}

/** The file inside a record lock that names its holder, so only the holder releases it. */
export const TRUST_LOCK_OWNER = "owner";

/** The mkdir lock every writer of one record takes, the org move included. */
export function trustLockPath(org: string, branch: string): string {
  return trustLockPathUnder(home(), org, branch);
}

export function trustLockPathUnder(homeDir: string, org: string, branch: string): string {
  return `${trustRecordPathUnder(homeDir, org, branch)}.lock`;
}

/** The record a trust folder's file name holds, or null for any other entry (a lock, the copies folder, a marker file). */
export function trustRecordBranch(fileName: string): string | null {
  if (!fileName.endsWith(".json")) return null;
  try {
    return decodeURIComponent(fileName.slice(0, -".json".length));
  } catch {
    return null;
  }
}

/**
 * Copies live under one `copies` folder, apart from the records, locks and marker files beside them, so no branch name
 * (`release.json`, `bootstrapped`) can name a folder that is one of those files.
 */
const COPIES = "copies";

/** Holds one folder per scope, each holding one folder per copied manifest hash. */
export function trustBranchDir(org: string, branch: string): string {
  return join(trustOrgDir(org), COPIES, branchSegment(branch));
}

export function trustScopeDir(org: string, branch: string, scope: ScopeId): string {
  return join(trustBranchDir(org, branch), scopeDirName(scope));
}

/** A scope's files as accepted, at the same relative paths as in the clone. Throws on anything but a sha256 hex, so a hash can never name another folder. */
export function trustCopyDir(org: string, branch: string, scope: ScopeId, manifestHash: string): string {
  return trustCopyDirUnder(home(), org, branch, scope, manifestHash);
}

export function trustCopyDirUnder(homeDir: string, org: string, branch: string, scope: ScopeId, manifestHash: string): string {
  if (!MANIFEST_HASH_RE.test(manifestHash)) throw new Error(`not a manifest hash: ${JSON.stringify(manifestHash)}`);
  return join(trustOrgDirUnder(homeDir, org), COPIES, branchSegment(branch), scopeDirName(scope), manifestHash);
}

/** These outlive a lost record, so they sit beside the records rather than in one. */
export function preBumpHeadPath(org: string): string {
  return join(trustOrgDir(org), "pre-bump-head");
}

export function bootstrappedPath(org: string): string {
  return join(trustOrgDir(org), "bootstrapped");
}

export function markerScanPath(org: string): string {
  return join(trustOrgDir(org), "marker-scan");
}
