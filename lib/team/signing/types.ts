export { SIGNED_LAYOUT, scopeDirName, type ScopeId } from "../../../packages/rt-client/src/settings/signed-org.ts";
import type { ScopeId } from "../../../packages/rt-client/src/settings/signed-org.ts";

/** A forge username (GitHub allows 39 characters, GitLab 255): it reaches a forge API path and an allowed-signers file, so nothing else may pass. */
export const FORGE_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,254})$/;

export type OrgIdentity = { host: string; path: string };

export type FileEntry = { path: string; mode: "100644" | "100755"; sha256: string };

export type ManifestBody = {
  v: 1;
  org: OrgIdentity;
  branch: string;
  scope: ScopeId;
  seq: number;
  prev: string | null;
  files: FileEntry[];
  signer: { username: string; fingerprint: string };
  /**
   * A team manifest only: the hash of the org link that added (or re-added) the team. Every link of one team generation
   * names the same one, so a retired generation's root can never root the re-created team.
   */
  generation?: string;
};

export type Manifest = { body: ManifestBody; sig: string };

/** `unknown`: the check could not run this time (an outage, a rate limit, an expired token). */
export type Tri = "yes" | "no" | "unknown";

/** `unreadable`: this Mac can never read the answer, such as a read-only member asking for someone else's repo permission. */
export type Access = Tri | "unreadable";

export type LiveChecks = {
  keyListed(username: string, publicKey: string): Promise<Tri>;
  forgeKeys(username: string): Promise<string[] | "unknown">;
  pushAccess(username: string): Promise<Access>;
  repoAdmin(username: string): Promise<Access>;
  /** Whether the forge's push record shows `commit` was ever the branch tip, read back as far as the push whose tip is `since` or an ancestor of it. */
  wasTip(commit: string, since: string): Promise<Access>;
};

export type AcceptedLink = { manifestHash: string; seq: number; commit: string };

/**
 * `start` is where the walked history begins: the conversion or creating commit, or for an anchored Mac the anchor's
 * mark, moved back to where a held scope's anchored manifest first appears; it moves only on a relocation, where it
 * becomes the new mark. `foreign` lists commits on walked merges' foreign sides.
 */
export type TrustState = {
  start: string;
  mark: string;
  foreign: string[];
  scopes: Partial<Record<ScopeId, AcceptedLink>>;
  anchored: Partial<Record<ScopeId, { manifestHash: string; seq: number }>>;
};

/** Every held kind keeps the scope at `at`, its last accepted link; only `tampered` may lead to a revert. */
export type Outcome =
  | { kind: "accepted"; link: AcceptedLink }
  | { kind: "unverifiable"; at: AcceptedLink | null }
  /** `link`: the held link itself, the newest one whose signer lost access; absent from a record written before it existed. */
  | { kind: "stale-signer"; at: AcceptedLink | null; tip: string; link?: AcceptedLink }
  | { kind: "tampered"; at: AcceptedLink | null; reason: string }
  | { kind: "rewound" }
  | { kind: "cant-bridge"; at: AcceptedLink | null; reason: string }
  | { kind: "waiting"; at: AcceptedLink | null };
