import { manifestHash, pathOrder, sameFiles, serializeManifest, signedBytes } from "./manifest.ts";
import { MAX_FILE_BYTES, type ScopeSnapshot } from "./scopes.ts";
import type { Signer } from "./sshsig.ts";
import type { FileEntry, Manifest, ManifestBody, OrgIdentity, ScopeId } from "./types.ts";

/** `generation`: for a team's first link, the hash of the org link that added the team; later links keep their prev's. */
export type SignInput = { org: OrgIdentity; branch: string; scope: ScopeId; prev: Manifest | null; entries: FileEntry[]; signer: Signer; generation?: string };

/** `parse` is for a caller whose manifest blob did not parse; checkShape itself never returns it. */
export type ShapeFailure = "files" | "identity" | "seq" | "prev" | "generation" | "violation" | "parse";

export function buildBody(o: SignInput): ManifestBody {
  const generation = o.scope === "org" ? undefined : (o.prev?.body.generation ?? o.generation);
  if (o.scope !== "org" && generation === undefined) throw new Error(`a first link for ${o.scope} needs the generation: the org link that added the team`);
  return {
    v: 1,
    org: { host: o.org.host, path: o.org.path },
    branch: o.branch,
    scope: o.scope,
    seq: o.prev === null ? 1 : o.prev.body.seq + 1,
    prev: o.prev === null ? null : manifestHash(o.prev),
    files: [...o.entries].sort((a, b) => pathOrder(a.path, b.path)),
    signer: { username: o.signer.username, fingerprint: o.signer.fingerprint },
    ...(generation === undefined ? {} : { generation }),
  };
}

/** Readers refuse a manifest over MAX_FILE_BYTES unread, so one that large is never signed. */
export async function signScope(o: SignInput): Promise<Manifest> {
  const body = buildBody(o);
  const tooLarge = (bytes: number) => new Error(`the scope's manifest would be ${bytes} bytes, too large for a signed file (${MAX_FILE_BYTES})`);
  const bodyBytes = Buffer.byteLength(serializeManifest({ body, sig: "" }), "utf8");
  if (bodyBytes > MAX_FILE_BYTES) throw tooLarge(bodyBytes);
  const m = { body, sig: await o.signer.sign(signedBytes(body)) };
  const bytes = Buffer.byteLength(serializeManifest(m), "utf8");
  if (bytes > MAX_FILE_BYTES) throw tooLarge(bytes);
  return m;
}

export function checkShape(o: { manifest: Manifest; snapshot: ScopeSnapshot; org: OrgIdentity; branch: string; scope: ScopeId; previous: Manifest | null }): ShapeFailure | null {
  const b = o.manifest.body;
  if (o.snapshot.violations.length > 0) return "violation";
  if (b.v !== 1 || b.org.host !== o.org.host || b.org.path !== o.org.path || b.branch !== o.branch || b.scope !== o.scope) return "identity";
  if (b.seq !== (o.previous === null ? 1 : o.previous.body.seq + 1)) return "seq";
  if (b.prev !== (o.previous === null ? null : manifestHash(o.previous))) return "prev";
  if (o.previous !== null && b.generation !== o.previous.body.generation) return "generation";
  if (!sameFiles(b.files, o.snapshot.entries)) return "files";
  return null;
}
