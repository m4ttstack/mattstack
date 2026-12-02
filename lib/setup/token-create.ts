/**
 * The token scopes rt needs on each forge, and the forge's own new-token page
 * with them pre-checked. The required list feeds the Connect sheet's hint and
 * the scope check; the create link and GitHub's device sign-in also ask for
 * the recommended scopes (RECOMMENDED), which only warn when missing, and the
 * link pre-checks a few extras (LINK_EXTRAS) that nothing else reads.
 *
 * GitLab grants git abilities through API scopes (lib/gitlab/auth.rb):
 * `read_api` carries download_code but no API writes, and the board's
 * review, respond and doctor skills post discussions and replies on MRs as
 * the member, so a member needs `api` like the owner (whose home-repo push
 * and `rt team members sync` need it too). GitHub's classic `repo` covers
 * clone, push and PR review comments together. GitLab's `api` already
 * covers `/user/keys` for signing keys.
 */

import type { OrgRole } from "../../packages/rt-client/src/settings/org-roles.ts";
import type { ConnectField } from "./contract.ts";

export type ForgeProvider = "github" | "gitlab";
export type ForgeRole = "owner" | "member";

const SCOPES: Record<ForgeProvider, Record<ForgeRole, readonly string[]>> = {
  github: { owner: ["repo", "read:org"], member: ["repo", "read:org"] },
  gitlab: { owner: ["api"], member: ["api"] },
};

/**
 * Scopes rt asks new tokens for without requiring them, so a token people
 * already have keeps working. GitHub refuses an https push that changes
 * .github/workflows without `workflow`; owners and admins also need
 * `admin:ssh_signing_key` to put this Mac's signing key on their account,
 * which `rt team keys register` asks for when it is missing.
 */
const RECOMMENDED: Partial<Record<ForgeProvider, Record<ForgeRole, readonly string[]>>> = {
  github: { owner: ["workflow", "admin:ssh_signing_key"], member: ["workflow"] },
};

/** Scopes the create link pre-checks beyond the required ones; the check and the hint never read them. */
const LINK_EXTRAS: Partial<Record<ForgeProvider, readonly string[]>> = {
  gitlab: ["read_api", "read_user", "read_repository", "write_repository", "ai_features"],
};

/** A scope a token holds on the left satisfies every scope on the right. */
const IMPLIES: Record<string, readonly string[]> = {
  api: ["read_api", "read_user"],
  read_api: ["read_user"],
  "admin:org": ["write:org", "read:org"],
  "write:org": ["read:org"],
};

const REASONS: Partial<Record<ForgeProvider, Record<ForgeRole, Record<string, string>>>> = {
  gitlab: {
    owner: { api: "needs api for the home-repo push and members sync" },
    member: { api: "needs api to post board review comments" },
  },
};

export const TITLES: Record<ForgeProvider, string> = { github: "GitHub", gitlab: "GitLab" };
const TOKEN_NAME = "mattstack";

export function forgeRole(input: { intentMode: string | null; role: OrgRole["kind"] | null; hasTeam: boolean }): ForgeRole {
  if (input.intentMode === "create") return "owner";
  if (input.intentMode === "join") return "member";
  return input.hasTeam && (input.role === "org-owner" || input.role === "admin" || input.role === "owner") ? "owner" : "member";
}

export function forgeScopes(provider: ForgeProvider, role: ForgeRole): string[] {
  return [...SCOPES[provider][role]];
}

/** What the create link pre-checks: the required scopes plus the extras. */
export function linkScopes(provider: ForgeProvider, role: ForgeRole): string[] {
  return [...new Set([...forgeScopes(provider, role), ...(RECOMMENDED[provider]?.[role] ?? []), ...(LINK_EXTRAS[provider] ?? [])])];
}

export function tokenField(provider: ForgeProvider, role: ForgeRole): ConnectField {
  return { name: "token", label: `${TITLES[provider]} token`, secret: true, hint: forgeScopes(provider, role).join(", ") };
}

/** GitHub's link is always github.com: rt's validator dials api.github.com only, so GHE never holds a token here. */
export function tokenCreateLink(provider: ForgeProvider, role: ForgeRole, host: string | null): { label: string; url: string } {
  const scopes = linkScopes(provider, role).join(",");
  const params: Record<string, string> = provider === "github" ? { description: TOKEN_NAME, scopes } : { name: TOKEN_NAME, scopes };
  const query = new URLSearchParams(params).toString();
  const page = provider === "github" ? "https://github.com/settings/tokens/new" : `https://${host ?? "gitlab.com"}/-/user_settings/personal_access_tokens`;
  return { label: `Create a token on ${TITLES[provider]}…`, url: `${page}?${query}` };
}

/** Empty when the forge reported no scopes at all: a fine-grained GitHub token sends none, and silence is not a shortfall. */
export function missingScopes(provider: ForgeProvider, role: ForgeRole, scopesSeen: readonly string[]): string[] {
  if (scopesSeen.length === 0) return [];
  const held = new Set<string>();
  for (const scope of scopesSeen) {
    held.add(scope);
    for (const implied of IMPLIES[scope] ?? []) held.add(implied);
  }
  return forgeScopes(provider, role).filter((scope) => !held.has(scope));
}

/** Empty for a token that reports no scopes, as `missingScopes` is. */
export function missingRecommended(provider: ForgeProvider, scopesSeen: readonly string[], role: ForgeRole = "member"): string[] {
  if (scopesSeen.length === 0) return [];
  return (RECOMMENDED[provider]?.[role] ?? []).filter((scope) => !scopesSeen.includes(scope));
}

/** A clause that follows a "token works" detail, or nothing. */
export function recommendedScopeWarning(provider: ForgeProvider, scopesSeen: readonly string[]): string {
  const missing = missingRecommended(provider, scopesSeen);
  return missing.length ? `, but without ${missing.join(", ")} it can't push workflow changes` : "";
}

export function scopeShortfallDetail(provider: ForgeProvider, role: ForgeRole, missing: readonly string[]): string {
  const reasons = missing.map((scope) => REASONS[provider]?.[role][scope]).filter((reason): reason is string => reason !== undefined);
  const why = reasons.length ? ` (${reasons.join("; ")})` : "";
  return `This token is missing ${missing.join(", ")}${why}`;
}
