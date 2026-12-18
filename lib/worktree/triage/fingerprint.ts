import { createHash } from "crypto";
import type { KeepRecord } from "../registry.ts";

export interface Fingerprint { headSha: string; dirtHash: string; mrState: string | null }

/**
 * The dirty files' names, plus a stamp of their content when there are any,
 * so an edit to a file that was already dirty, or a staged replacement under
 * the same name, changes the hash. A clean tree hashes as before, so a keep
 * recorded on one still holds.
 */
export function dirtHash(files: string[], content = ""): string {
  const names = [...files].sort().join("\0");
  return createHash("sha256").update(files.length > 0 && content ? `${names}\0\0${content}` : names).digest("hex").slice(0, 16);
}

export function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return a.headSha === b.headSha && a.dirtHash === b.dirtHash && (a.mrState ?? null) === (b.mrState ?? null);
}

export function keepStillHolds(kept: KeepRecord, now: Fingerprint): boolean {
  return sameFingerprint(kept, now);
}
