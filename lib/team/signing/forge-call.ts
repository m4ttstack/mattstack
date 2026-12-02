/**
 * One forge call for the signing modules, and how its failure reads.
 * A failure is `transient` when asking again later may answer (timeout,
 * missing CLI, expired token, rate limit, single sign-on, 5xx, an
 * unrecognised error), `missing` on a 404 and `refused` on any other 4xx.
 */

import type { ExecResult, Probes } from "../../setup/probes.ts";
import { forgeApi, httpStatus, parseJson, type ApiCall } from "../forge-access.ts";
import { parseForgeRemote, splitOwnerRepo } from "../forge.ts";

export type ForgeRef = { provider: "github" | "gitlab"; host: string; owner: string; repo: string; token: string | null };

export function forgeRefOf(remote: string, token: string | null): ForgeRef | null {
  const parsed = parseForgeRemote(remote);
  // rt holds a github.com token only, so it never goes to another GitHub host.
  if (!parsed || (parsed.provider === "github" && parsed.host !== "github.com")) return null;
  const { owner, repo } = splitOwnerRepo(parsed.path);
  if (!owner || !repo) return null;
  return { provider: parsed.provider, host: parsed.host, owner, repo, token };
}

export const cliOf = (ref: ForgeRef): "gh" | "glab" => (ref.provider === "github" ? "gh" : "glab");

/** Every credential the CLI would read from the environment; blanked unless rt passes its own. */
const AMBIENT_TOKENS: Record<ForgeRef["provider"], readonly string[]> = {
  github: ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"],
  gitlab: ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"],
};

/**
 * The CLI's env pinned to this ref: its host named outright (an ambient
 * GH_HOST or GITLAB_HOST would send the call elsewhere) and, with no token of
 * rt's, ambient env tokens blanked, so only the CLI's own login for that host
 * can answer.
 */
export function forgeEnv(ref: ForgeRef): Record<string, string> {
  const blank = Object.fromEntries(AMBIENT_TOKENS[ref.provider].map((name) => [name, ""]));
  if (ref.provider === "github") return { ...blank, GH_HOST: "github.com", ...(ref.token ? { GH_TOKEN: ref.token } : {}) };
  // glab also reads GITLAB_API_HOST and its API protocol from the environment; pinned, so an ambient http or another server never sees the token.
  return { ...blank, GITLAB_HOST: ref.host, GITLAB_API_HOST: ref.host, GLAB_API_PROTOCOL: "https", API_PROTOCOL: "https", ...(ref.token ? { GITLAB_TOKEN: ref.token } : {}) };
}

export function forgeCall(p: Probes, ref: ForgeRef, call: ApiCall): Promise<ExecResult> {
  return forgeApi(p, cliOf(ref), forgeEnv(ref), call);
}

/** A GitLab user's id by name, through the pinned call: absent when GitLab knows no such user. */
export async function gitlabUserId(p: Probes, ref: ForgeRef, username: string): Promise<{ id: number } | "absent" | "unknown"> {
  const r = await forgeCall(p, ref, { method: "GET", path: `users?username=${encodeURIComponent(username)}` });
  if (r.code !== 0) return "unknown";
  const rows = parseJson(r.stdout);
  if (!Array.isArray(rows)) return "unknown";
  const id = (rows[0] as { id?: unknown } | undefined)?.id;
  return typeof id === "number" ? { id } : "absent";
}

/** GitHub's `/repos/<owner>/<repo>`, GitLab's `projects/<url-encoded path>`. */
export function repoPath(ref: ForgeRef): string {
  return ref.provider === "github" ? `/repos/${ref.owner}/${ref.repo}` : `projects/${encodeURIComponent(`${ref.owner}/${ref.repo}`)}`;
}

export type FailureKind = "transient" | "missing" | "refused";

export function failureKind(r: Pick<ExecResult, "code" | "stdout" | "stderr">): FailureKind {
  if (r.code === 124 || r.code === 127) return "transient";
  if (/rate limit|SAML|SSO enforcement/i.test(`${r.stdout}\n${r.stderr}`)) return "transient";
  const status = httpStatus(r);
  if (status === null || status === 401 || status === 429 || status >= 500) return "transient";
  if (status === 404) return "missing";
  return "refused";
}

/** The forge's message for a failed call, in one line. */
export function failureText(r: Pick<ExecResult, "code" | "stdout" | "stderr">): string {
  const line = r.stderr.trim().split("\n")[0]?.trim();
  return line || `the forge refused (exit ${r.code})`;
}
