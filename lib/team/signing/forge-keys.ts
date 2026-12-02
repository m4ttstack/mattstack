/**
 * SSH signing keys on forge accounts. Anyone's are public on both forges;
 * only the caller's own can be added or removed. On GitLab one key list
 * serves both uses, so a key counts as a signing key only when its
 * `usage_type` is `signing` or `auth_and_signing` (GitLab's default, which
 * an older GitLab that sends no `usage_type` also means).
 */

import type { Probes } from "../../setup/probes.ts";
import { pagedList, parseJson } from "../forge-access.ts";
import { lookupGitlabUserId } from "../forge.ts";
import { cliOf, failureKind, failureText, forgeCall, type ForgeRef } from "./forge-call.ts";

export { forgeRefOf, type ForgeRef } from "./forge-call.ts";

export type OwnSigningKey = { id: string; title: string; key: string };

export function normalizeKey(publicKey: string): string {
  return publicKey.trim().split(/\s+/).slice(0, 2).join(" ");
}

const isSigning = (row: Record<string, unknown>) => row.usage_type === undefined || row.usage_type === "signing" || row.usage_type === "auth_and_signing";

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
  return rows.filter((row) => ref.provider === "github" || isSigning(row)).flatMap((row) => (typeof row.key === "string" ? [normalizeKey(row.key)] : []));
}

export async function listOwnSigningKeys(p: Probes, ref: ForgeRef): Promise<OwnSigningKey[] | "unknown"> {
  const path = ref.provider === "github" ? "/user/ssh_signing_keys" : "user/keys";
  const r = await forgeCall(p, ref, { method: "GET", path, paginate: true });
  if (r.code !== 0) return "unknown";
  const rows = pagedList(r.stdout, cliOf(ref));
  if (rows === null) return "unknown";
  return rows
    .filter((row) => ref.provider === "github" || isSigning(row))
    .flatMap((row) =>
      (typeof row.id === "number" || typeof row.id === "string") && typeof row.key === "string"
        ? [{ id: String(row.id), title: typeof row.title === "string" ? row.title : "", key: normalizeKey(row.key) }]
        : [],
    );
}

export async function addOwnSigningKey(p: Probes, ref: ForgeRef, title: string, publicKey: string): Promise<{ id: string } | { refused: string }> {
  const key = normalizeKey(publicKey);
  const r =
    ref.provider === "github"
      ? await forgeCall(p, ref, { method: "POST", path: "/user/ssh_signing_keys", fields: [`title=${title}`, `key=${key}`] })
      : await forgeCall(p, ref, { method: "POST", path: "user/keys", fields: [`title=${title}`, `key=${key}`, "usage_type=signing"] });
  if (r.code !== 0) return { refused: failureText(r) };
  const id = (parseJson(r.stdout) as { id?: unknown } | null)?.id;
  if (typeof id !== "number" && typeof id !== "string") return { refused: "the forge added the key but sent back no id" };
  return { id: String(id) };
}

/** True once the key is gone, including when it already was. */
export async function removeOwnSigningKey(p: Probes, ref: ForgeRef, id: string): Promise<boolean> {
  const path = ref.provider === "github" ? `/user/ssh_signing_keys/${encodeURIComponent(id)}` : `user/keys/${encodeURIComponent(id)}`;
  const r = await forgeCall(p, ref, { method: "DELETE", path });
  return r.code === 0 || failureKind(r) === "missing";
}
