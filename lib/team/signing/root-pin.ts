/**
 * The root pin: the commit of an org's first signed link, kept in a forge setting only a repo admin can write. On GitHub
 * it is a repository variable. On GitLab, where a project Maintainer can write project variables, it is a CI/CD variable
 * on the project's group, which only the group's Owners can read or write, keyed by the project's id; a project in a
 * personal namespace has no group, so it falls back to a project variable. A recovery from a Mac with no trust record
 * walks the signed history from the root this pin names, so someone with push access cannot hand it a history of their own.
 */

import type { Probes } from "../../setup/probes.ts";
import { parseJson } from "../forge-access.ts";
import { failureKind, failureText, forgeCall, repoPath, type ForgeRef } from "./forge-call.ts";
import { orgLinksBefore } from "./generation.ts";
import type { Git } from "./git.ts";
import type { TrustRecord } from "./trust-store.ts";
import type { Manifest } from "./types.ts";

export const ROOT_PIN_NAME = "MATTSTACK_SIGNED_ROOT";

/** Who the forge lets write the pin, and on GitLab also read it, for the copy a person reads. */
export const PIN_WRITERS = "on GitHub, someone with admin on the repo; on GitLab, an Owner of the project's group, or for a project in a personal namespace, a Maintainer";

export type RootPin = { kind: "pinned"; commit: string } | { kind: "absent" } | { kind: "unreadable"; why: string };

const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Where the pin lives: the variables collection and the variable's name in it. */
type PinPlace = { provider: ForgeRef["provider"]; variables: string; key: string };

async function pinPlace(p: Probes, ref: ForgeRef): Promise<PinPlace | { failed: string }> {
  if (ref.provider === "github") return { provider: "github", variables: `${repoPath(ref)}/actions/variables`, key: ROOT_PIN_NAME };
  const r = await forgeCall(p, ref, { method: "GET", path: repoPath(ref) });
  const project = r.code === 0 ? (parseJson(r.stdout) as { id?: unknown; namespace?: { id?: unknown; kind?: unknown } } | null) : null;
  const id = project?.id;
  const ns = project?.namespace;
  if (typeof id !== "number") return { failed: r.code === 0 ? "GitLab did not say which project this is" : failureText(r) };
  if (ns?.kind === "group" && typeof ns.id === "number") return { provider: "gitlab", variables: `groups/${ns.id}/variables`, key: `${ROOT_PIN_NAME}_${id}` };
  if (ns?.kind === "user") return { provider: "gitlab", variables: `${repoPath(ref)}/variables`, key: ROOT_PIN_NAME };
  return { failed: "GitLab did not say which group holds this project" };
}

export async function readRootPin(p: Probes, ref: ForgeRef): Promise<RootPin> {
  const place = await pinPlace(p, ref);
  if ("failed" in place) return { kind: "unreadable", why: place.failed };
  const r = await forgeCall(p, ref, { method: "GET", path: `${place.variables}/${place.key}` });
  if (r.code !== 0) return failureKind(r) === "missing" ? { kind: "absent" } : { kind: "unreadable", why: failureText(r) };
  const value = (parseJson(r.stdout) as { value?: unknown } | null)?.value;
  if (typeof value !== "string" || !SHA_RE.test(value.trim())) return { kind: "unreadable", why: `the forge's ${place.key} setting does not name a commit` };
  return { kind: "pinned", commit: value.trim() };
}

/** Sets the pin to `commit`, replacing one already there; the forge lets only a repo admin (a GitLab group Owner) write it. */
export async function writeRootPin(p: Probes, ref: ForgeRef, commit: string): Promise<"written" | { refused: string }> {
  const place = await pinPlace(p, ref);
  if ("failed" in place) return { refused: place.failed };
  const replace = place.provider === "github"
    ? await forgeCall(p, ref, { method: "PATCH", path: `${place.variables}/${place.key}`, body: { name: place.key, value: commit } })
    : await forgeCall(p, ref, { method: "PUT", path: `${place.variables}/${place.key}`, body: { value: commit } });
  if (replace.code === 0) return "written";
  if (failureKind(replace) !== "missing") return { refused: failureText(replace) };
  const body = place.provider === "github"
    ? { name: place.key, value: commit }
    : { key: place.key, value: commit, description: `mattstack: the first signed commit of the org data in ${ref.owner}/${ref.repo}` };
  const create = await forgeCall(p, ref, { method: "POST", path: place.variables, body });
  return create.code === 0 ? "written" : { refused: failureText(create) };
}

/**
 * A first org link (no prev) in the history. `commits` is every commit holding it, since someone with push access can
 * commit the same manifest again; `commit` is the one a recovery anchors at, which the pin chooses.
 */
export type RootLink = { commit: string; commits: string[]; manifest: Manifest; hash: string };

/** The history's first org links (no prev) up to `tip`. */
export async function rootLinks(git: Git, tip: string): Promise<RootLink[]> {
  return [...(await orgLinksBefore(git, tip)).values()].filter((l) => l.manifest.body.prev === null).map((l) => ({ commit: l.commits.at(-1)!, commits: l.commits, manifest: l.manifest, hash: l.hash }));
}

/**
 * The commit of the org chain `record` accepted where its root link was signed, followed back by prev hash through
 * `head`'s history: the record's own start when it holds that link, else the one commit holding it that is not on a merge
 * side the walk set aside. Never picked by date or by line, which a back-dated copy merged in can win. Null when the
 * chain breaks or more than one commit is left to choose from.
 */
export async function acceptedRoot(git: Git, record: TrustRecord, head: string): Promise<string | null> {
  const accepted = record.state.scopes.org;
  if (accepted === undefined) return null;
  const links = await orgLinksBefore(git, head);
  const seen = new Set<string>();
  for (let at = links.get(accepted.manifestHash); at !== undefined && !seen.has(at.hash); at = at.manifest.body.prev === null ? undefined : links.get(at.manifest.body.prev)) {
    seen.add(at.hash);
    if (at.manifest.body.prev !== null) continue;
    if (at.commits.includes(record.state.start)) return record.state.start;
    const foreign = new Set(record.state.foreign);
    const left = at.commits.filter((c) => !foreign.has(c));
    return left.length === 1 ? left[0]! : null;
  }
  return null;
}
