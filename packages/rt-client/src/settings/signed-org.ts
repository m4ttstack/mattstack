/** Names shared by the org repo's signing (lib/team/signing) and the rt-client readers that serve accepted state. */

export type ScopeId = "org" | `team:${string}`;

/** The org layout at which every scope is signed. A literal on purpose: it never follows ORG_LAYOUT. */
export const SIGNED_LAYOUT = 6;

/** A folder name for per-scope storage: `org`, or `team-<name>`. */
export function scopeDirName(scope: ScopeId): string {
  return scope === "org" ? "org" : `team-${scope.slice("team:".length)}`;
}
