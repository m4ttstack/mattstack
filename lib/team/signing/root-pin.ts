/**
 * The root pin: the commit of an org's first signed link, kept in a forge setting only a repo admin can write (a GitHub
 * repository variable, a GitLab project variable). A recovery from a Mac with no trust record walks the signed history
 * from the root this pin names, so someone with push access cannot hand it a history of their own.
 */

import type { Probes } from "../../setup/probes.ts";
import { parseJson } from "../forge-access.ts";
import { failureKind, failureText, forgeCall, repoPath, type ForgeRef } from "./forge-call.ts";
import { orgLinksBefore } from "./generation.ts";
import type { Git } from "./git.ts";
import type { TrustRecord } from "./trust-store.ts";
import type { Manifest } from "./types.ts";

export const ROOT_PIN_NAME = "MATTSTACK_SIGNED_ROOT";

export type RootPin = { kind: "pinned"; commit: string } | { kind: "absent" } | { kind: "unreadable"; why: string };

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const variables = (ref: ForgeRef) => `${repoPath(ref)}${ref.provider === "github" ? "/actions/variables" : "/variables"}`;

export async function readRootPin(p: Probes, ref: ForgeRef): Promise<RootPin> {
  const r = await forgeCall(p, ref, { method: "GET", path: `${variables(ref)}/${ROOT_PIN_NAME}` });
  if (r.code !== 0) return failureKind(r) === "missing" ? { kind: "absent" } : { kind: "unreadable", why: failureText(r) };
  const value = (parseJson(r.stdout) as { value?: unknown } | null)?.value;
  if (typeof value !== "string" || !SHA_RE.test(value.trim())) return { kind: "unreadable", why: `the forge's ${ROOT_PIN_NAME} setting does not name a commit` };
  return { kind: "pinned", commit: value.trim() };
}

/** Sets the pin to `commit`, replacing one already there; the forge lets only a repo admin write it. */
export async function writeRootPin(p: Probes, ref: ForgeRef, commit: string): Promise<"written" | { refused: string }> {
  const replace = ref.provider === "github"
    ? await forgeCall(p, ref, { method: "PATCH", path: `${variables(ref)}/${ROOT_PIN_NAME}`, body: { name: ROOT_PIN_NAME, value: commit } })
    : await forgeCall(p, ref, { method: "PUT", path: `${variables(ref)}/${ROOT_PIN_NAME}`, body: { value: commit } });
  if (replace.code === 0) return "written";
  if (failureKind(replace) !== "missing") return { refused: failureText(replace) };
  const create = await forgeCall(p, ref, { method: "POST", path: variables(ref), body: ref.provider === "github" ? { name: ROOT_PIN_NAME, value: commit } : { key: ROOT_PIN_NAME, value: commit } });
  return create.code === 0 ? "written" : { refused: failureText(create) };
}

/** A first org link (no prev) in the history, at the oldest commit that holds it. */
export type RootLink = { commit: string; manifest: Manifest; hash: string };

/** The history's first org links (no prev) up to `tip`, each at the oldest commit holding it. */
export async function rootLinks(git: Git, tip: string): Promise<RootLink[]> {
  return [...(await orgLinksBefore(git, tip)).values()].filter((l) => l.manifest.body.prev === null).map((l) => ({ commit: l.commits.at(-1)!, manifest: l.manifest, hash: l.hash }));
}

/** The root of the org chain `record` accepted, followed back by prev hash through `head`'s history; null when it breaks. */
export async function acceptedRoot(git: Git, record: TrustRecord, head: string): Promise<string | null> {
  const links = await orgLinksBefore(git, head);
  const seen = new Set<string>();
  for (let at = record.state.scopes.org === undefined ? undefined : links.get(record.state.scopes.org.manifestHash); at !== undefined && !seen.has(at.hash); at = at.manifest.body.prev === null ? undefined : links.get(at.manifest.body.prev)) {
    seen.add(at.hash);
    if (at.manifest.body.prev === null) return at.commits.at(-1)!;
  }
  return null;
}
