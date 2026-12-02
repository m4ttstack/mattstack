/**
 * SSH signing keys on forge accounts. Anyone's are public on both forges;
 * only the caller's own can be added or removed. On GitLab one key list
 * serves both uses, so a key counts as a signing key only when its
 * `usage_type` is `signing` or `auth_and_signing` (GitLab's default, which
 * an older GitLab that sends no `usage_type` also means; a GitLab before
 * 15.7 has no signing keys, so there every key counts). An expired GitLab
 * key no longer verifies, so it is not listed.
 */

import type { ExecResult, Probes } from "../../setup/probes.ts";
import { httpStatus, pagedList, parseJson } from "../forge-access.ts";
import { lookupGitlabUserId } from "../forge.ts";
import { cliOf, failureKind, failureText, forgeCall, type ForgeRef } from "./forge-call.ts";
import { bareKey } from "./sshsig.ts";

export { forgeRefOf, type ForgeRef } from "./forge-call.ts";

/** `usage`: GitLab's usage_type (absent on GitHub, whose signing keys are their own list). */
export type OwnSigningKey = { id: string; title: string; key: string; usage?: string };

/**
 * The token cannot manage signing keys at all. GitHub answers a token
 * without admin:ssh_signing_key with a 404 on `/user/ssh_signing_keys` (gh
 * adds a line naming the scope); GitLab answers a token without `api` with a
 * 403 naming insufficient_scope.
 */
function lacksKeyScope(ref: ForgeRef, r: Pick<ExecResult, "code" | "stdout" | "stderr">): boolean {
  const text = `${r.stdout}\n${r.stderr}`;
  if (ref.provider === "github") return /needs the "admin:ssh_signing_key" scope/i.test(text) || httpStatus(r) === 404;
  return /insufficient_scope/i.test(text) || httpStatus(r) === 403;
}

/** Plan 1's `bareKey`: the `<type> <base64>` part, comment dropped. */
export const normalizeKey: (publicKey: string) => string = bareKey;

const isSigning = (row: Record<string, unknown>) => row.usage_type === undefined || row.usage_type === "signing" || row.usage_type === "auth_and_signing";

function signingRows(ref: ForgeRef, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return ref.provider === "github" ? rows : rows.filter(isSigning);
}

function expired(row: Record<string, unknown>): boolean {
  if (typeof row.expires_at !== "string") return false;
  const at = Date.parse(row.expires_at);
  return !Number.isNaN(at) && at <= Date.now();
}

export async function listSigningKeys(p: Probes, ref: ForgeRef, username: string): Promise<string[] | "unknown"> {
  let path: string;
  if (ref.provider === "github") {
    path = `/users/${encodeURIComponent(username)}/ssh_signing_keys`;
  } else {
    const lookup = await lookupGitlabUserId(p, ref.host, username, ref.token);
    if (lookup.id === null) return lookup.reason === "unknown-handle" ? [] : "unknown";
    path = `users/${lookup.id}/keys`;
  }
  const r = await forgeCall(p, ref, { method: "GET", path, paginate: true });
  if (r.code !== 0) return failureKind(r) === "missing" ? [] : "unknown";
  const rows = pagedList(r.stdout, cliOf(ref));
  if (rows === null) return "unknown";
  return signingRows(ref, rows)
    .filter((row) => !expired(row))
    .flatMap((row) => (typeof row.key === "string" ? [normalizeKey(row.key)] : []));
}

/** "no-scope": the token can never list them (see lacksKeyScope); "unknown": ask again later. */
export async function listOwnSigningKeys(p: Probes, ref: ForgeRef): Promise<OwnSigningKey[] | "unknown" | "no-scope"> {
  const path = ref.provider === "github" ? "/user/ssh_signing_keys" : "user/keys";
  const r = await forgeCall(p, ref, { method: "GET", path, paginate: true });
  if (r.code !== 0) return failureKind(r) !== "transient" && lacksKeyScope(ref, r) ? "no-scope" : "unknown";
  const rows = pagedList(r.stdout, cliOf(ref));
  if (rows === null) return "unknown";
  return signingRows(ref, rows).flatMap((row) =>
      (typeof row.id === "number" || typeof row.id === "string") && typeof row.key === "string"
        ? [{ id: String(row.id), title: typeof row.title === "string" ? row.title : "", key: normalizeKey(row.key), ...(typeof row.usage_type === "string" ? { usage: row.usage_type } : {}) }]
        : [],
    );
}

/** `transient`: the forge did not answer (outage, timeout, expired token), so asking again may work. `scope`: the token can never add one. */
export async function addOwnSigningKey(p: Probes, ref: ForgeRef, title: string, publicKey: string): Promise<{ id: string } | { refused: string; transient: boolean; scope?: true }> {
  const key = normalizeKey(publicKey);
  const r =
    ref.provider === "github"
      ? await forgeCall(p, ref, { method: "POST", path: "/user/ssh_signing_keys", fields: [`title=${title}`, `key=${key}`] })
      : await forgeCall(p, ref, { method: "POST", path: "user/keys", fields: [`title=${title}`, `key=${key}`, "usage_type=signing"] });
  if (r.code !== 0) {
    const transient = failureKind(r) === "transient";
    return { refused: failureText(r), transient, ...(!transient && lacksKeyScope(ref, r) ? { scope: true as const } : {}) };
  }
  const id = (parseJson(r.stdout) as { id?: unknown } | null)?.id;
  if (typeof id !== "number" && typeof id !== "string") return { refused: "the forge added the key but sent back no id", transient: false };
  return { id: String(id) };
}

/**
 * True once the key is gone, including when it already was. A 404 alone
 * does not say so: GitHub also answers 404 to a token without
 * admin:ssh_signing_key, so a 404 counts only when the key list reads back
 * without that id.
 */
export async function removeOwnSigningKey(p: Probes, ref: ForgeRef, id: string): Promise<boolean> {
  const path = ref.provider === "github" ? `/user/ssh_signing_keys/${encodeURIComponent(id)}` : `user/keys/${encodeURIComponent(id)}`;
  const r = await forgeCall(p, ref, { method: "DELETE", path });
  if (r.code === 0) return true;
  if (failureKind(r) !== "missing") return false;
  const own = await listOwnSigningKeys(p, ref);
  return Array.isArray(own) && !own.some((key) => key.id === id);
}
