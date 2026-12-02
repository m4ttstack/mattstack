/**
 * One forge call for the signing modules, and how its failure reads.
 * A failure is `transient` when asking again later may answer (timeout,
 * missing CLI, expired token, rate limit, single sign-on, 5xx, an
 * unrecognised error), `missing` on a 404 and `refused` on any other 4xx.
 */

import type { ExecResult, Probes } from "../../setup/probes.ts";
import { forgeApi, httpStatus, type ApiCall } from "../forge-access.ts";
import { forgeAuthEnv, parseForgeRemote, splitOwnerRepo } from "../forge.ts";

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

export function forgeCall(p: Probes, ref: ForgeRef, call: ApiCall): Promise<ExecResult> {
  const env = forgeAuthEnv(ref.provider, ref.host, ref.token);
  // gh honours an ambient GH_HOST, which would send the token to another host.
  return forgeApi(p, cliOf(ref), ref.provider === "github" ? { ...env, GH_HOST: "github.com" } : env, call);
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
