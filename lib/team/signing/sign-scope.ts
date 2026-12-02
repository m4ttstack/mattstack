import { manifestHash, pathOrder, signedBytes } from "./manifest.ts";
import type { ScopeSnapshot } from "./scopes.ts";
import type { Signer } from "./sshsig.ts";
import type { FileEntry, Manifest, ManifestBody, OrgIdentity, ScopeId } from "./types.ts";

export type SignInput = { org: OrgIdentity; branch: string; scope: ScopeId; prev: Manifest | null; entries: FileEntry[]; signer: Signer };

/** `parse` is for a caller whose manifest blob did not parse; checkShape itself never returns it. */
export type ShapeFailure = "files" | "identity" | "seq" | "prev" | "violation" | "parse";

export function buildBody(o: SignInput): ManifestBody {
  return {
    v: 1,
    org: { host: o.org.host, path: o.org.path },
    branch: o.branch,
    scope: o.scope,
    seq: o.prev === null ? 1 : o.prev.body.seq + 1,
    prev: o.prev === null ? null : manifestHash(o.prev),
    files: [...o.entries].sort((a, b) => pathOrder(a.path, b.path)),
    signer: { username: o.signer.username, fingerprint: o.signer.fingerprint },
  };
}

export async function signScope(o: SignInput): Promise<Manifest> {
  const body = buildBody(o);
  return { body, sig: await o.signer.sign(signedBytes(body)) };
}

function sameFiles(a: FileEntry[], b: FileEntry[]): boolean {
  return a.length === b.length && a.every((f, i) => f.path === b[i]!.path && f.mode === b[i]!.mode && f.sha256 === b[i]!.sha256);
}

export function checkShape(o: { manifest: Manifest; snapshot: ScopeSnapshot; org: OrgIdentity; branch: string; scope: ScopeId; previous: Manifest | null }): ShapeFailure | null {
  const b = o.manifest.body;
  if (o.snapshot.violations.length > 0) return "violation";
  if (b.v !== 1 || b.org.host !== o.org.host || b.org.path !== o.org.path || b.branch !== o.branch || b.scope !== o.scope) return "identity";
  if (b.seq !== (o.previous === null ? 1 : o.previous.body.seq + 1)) return "seq";
  if (b.prev !== (o.previous === null ? null : manifestHash(o.previous))) return "prev";
  if (!sameFiles(b.files, o.snapshot.entries)) return "files";
  return null;
}
