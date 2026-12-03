/**
 * Pins the root of the org chain this Mac's trust record accepted (`rt team pin-root`), for an org whose pin the forge
 * refused when it was created or converted. Only a Mac with a record can tell which commit is the org's first signed state.
 */

import { UserActionableError } from "../errors.ts";
import { parseMarker } from "./org-marker.ts";
import { MARKER_REL } from "./signing/authority.ts";
import { gitAt, type Git } from "./signing/git.ts";
import { acceptedRoot, type PinWrite } from "./signing/root-pin.ts";
import { loadTrustRecord, type TrustRecord } from "./signing/trust-store.ts";

export type PinRoot = (commit: string) => Promise<PinWrite>;

async function read(git: Git, args: string[]): Promise<string | null> {
  const r = await git.run(args);
  return r.code === 0 ? r.stdout : null;
}

/** The commit pinned, or the forge's reason when it refused the write or keeps no pin. Throws when this Mac cannot tell the root. */
export async function pinAcceptedRoot(dir: string, pin: PinRoot): Promise<{ root: string; refused?: string; unsupported?: string }> {
  const git = gitAt(dir);
  const head = (await read(git, ["rev-parse", "HEAD"]))?.trim() ?? "";
  const marker = parseMarker(head === "" ? null : await read(git, ["show", `${head}:${MARKER_REL}`]));
  const branch = (await read(git, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() ?? "";
  if (marker.kind !== "org" || branch === "") throw new UserActionableError("pin-root-not-org", "This Mac's copy of the org has no org data on a branch", {}, { next: "rt team pull" });
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(marker.org, branch);
  } catch {
    record = null;
  }
  if (record === null) throw new UserActionableError("pin-root-no-record", "This Mac doesn't trust the org's signed data yet, so it can't tell which commit is the org's first signed state", {}, { why: "Run it from a Mac that trusts the org." });
  const root = await acceptedRoot(git, record, head);
  if (root === null) throw new UserActionableError("pin-root-unknown", "rt can't tell which commit holds the org's first signed state from this Mac", {}, { why: "The history this Mac accepted doesn't reach it in this copy, or more than one commit holds it and none is where this Mac started. Pull the org and try again, or run it from the Mac that created or converted the org.", next: "rt team pull" });
  const r = await pin(root).catch((err: unknown) => ({ refused: err instanceof Error ? err.message : String(err) }));
  if (r === "written") return { root };
  return "unsupported" in r ? { root, unsupported: r.unsupported } : { root, refused: r.refused };
}
