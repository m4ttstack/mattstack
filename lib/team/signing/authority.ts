import { isDeepStrictEqual } from "node:util";
import { rolesFrom, sameUser, type OrgRoles } from "../../../packages/rt-client/src/settings/active-team.ts";
import { hasMalformedOrgBlock, orgStoreChangeRefusal } from "../../../packages/rt-client/src/settings/org-store-guard.ts";
import { isOrgAdmin, roleOf } from "../../../packages/rt-client/src/settings/org-roles.ts";
import { ORG_STORE_REL } from "../../../packages/rt-client/src/settings/paths.ts";
import { parseStoreTextStrict } from "../../../packages/rt-client/src/settings/stores.ts";
import { KEYS_REL } from "./manifest.ts";
import { FORGE_HANDLE_RE } from "./types.ts";

export type KeyDirectory = Record<string, string[]>;

/** `layout` is the marker's layout at that commit. */
/** `keysMalformed`: keys.json is present but not a map of usernames to key lists, so `keys` reads empty and the link is refused. */
export type OrgState = { roles: OrgRoles; keys: KeyDirectory; storeText: string | null; layout: number; keysMalformed?: boolean };

export const MARKER_REL = "mattstack/mattstack.jsonc";

const EMPTY_ROLES: OrgRoles = { owners: [], admins: [], teams: {} };

/** The layout a marker's text names, or null: the one reading of it, so the pull and the bootstrap agree on what is signed. */
export function markerLayoutOf(text: string | null): number | null {
  const layout = text === null ? undefined : parseStoreTextStrict(MARKER_REL, text)?.global.layout;
  return typeof layout === "number" ? layout : null;
}

/** The org state the files at one commit (or index tree) describe; each text is null when its file is absent or unreadable. */
export function orgStateFrom(texts: { store: string | null; marker: string | null; keys: string | null }): OrgState {
  const store = texts.store === null ? null : parseStoreTextStrict(ORG_STORE_REL, texts.store);
  const layout = markerLayoutOf(texts.marker);
  const keys = parseKeyDirectoryStrict(texts.keys);
  return { roles: store === null ? EMPTY_ROLES : rolesFrom(store), keys: keys ?? {}, keysMalformed: keys === null, storeText: texts.store, layout: typeof layout === "number" ? layout : 0 };
}

export type LinkKind = "normal" | "self-service" | "recovery";

/** Null for a keys.json that is present but malformed; an absent one is an empty directory. */
export function parseKeyDirectoryStrict(text: string | null): KeyDirectory | null {
  if (text === null) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: KeyDirectory = {};
  for (const [user, keys] of Object.entries(raw)) {
    if (!FORGE_HANDLE_RE.test(user) || !Array.isArray(keys) || !keys.every((k) => typeof k === "string")) return null;
    out[user] = keys;
  }
  return out;
}

export function parseKeyDirectory(text: string | null): KeyDirectory {
  return parseKeyDirectoryStrict(text) ?? {};
}

function bare(key: string): string {
  return key.trim().split(/\s+/).slice(0, 2).join(" ");
}

/** Forge usernames are case-insensitive, so a directory's entries are merged by lowercase name. */
function entries(keys: KeyDirectory): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [user, list] of Object.entries(keys)) {
    const set = out.get(user.toLowerCase()) ?? new Set<string>();
    for (const k of list) set.add(bare(k));
    out.set(user.toLowerCase(), set);
  }
  return out;
}

function changedUsers(prior: KeyDirectory, next: KeyDirectory): string[] {
  const a = entries(prior);
  const b = entries(next);
  return [...new Set([...a.keys(), ...b.keys()])].filter((u) => !isDeepStrictEqual([...(a.get(u) ?? [])].sort(), [...(b.get(u) ?? [])].sort()));
}

function holdsRole(user: string, roles: OrgRoles): boolean {
  const kind = roleOf(user, roles).kind;
  return kind !== "member" && kind !== "unknown";
}

/**
 * Self-service: a role holder changing only their own key entry, whichever key signed it (a new Mac's key, or a listed key
 * removing a lost Mac's). signerKeyFor then decides whether the directory or the forge vouches for the signing key.
 */
export function classifyOrgLink(o: { prior: OrgState; next: OrgState; signer: string; changedPaths: string[] }): LinkKind {
  if (!holdsRole(o.signer, o.prior.roles)) return "recovery";
  const changed = changedUsers(o.prior.keys, o.next.keys);
  const onlyOwnEntry =
    changed.length > 0 &&
    o.changedPaths.every((p) => p === KEYS_REL) &&
    changed.every((u) => sameUser(u, o.signer)) &&
    isDeepStrictEqual(o.prior.roles, o.next.roles) &&
    o.prior.storeText === o.next.storeText &&
    o.prior.layout === o.next.layout;
  if (onlyOwnEntry) return "self-service";
  // Any other org link from a signer who is not an org admin or owner (a team owner) can only be a recovery: a repo admin
  // may recover whatever role they hold, under the same live checks.
  return isOrgAdmin(roleOf(o.signer, o.prior.roles)) ? "normal" : "recovery";
}

export function keyChangeRefusal(o: { prior: OrgState; next: OrgState; signer: string }): string | null {
  const signerRole = roleOf(o.signer, o.prior.roles);
  for (const user of changedUsers(o.prior.keys, o.next.keys)) {
    if (sameUser(user, o.signer)) continue;
    const ownerEntry = roleOf(user, o.prior.roles).kind === "org-owner" || roleOf(user, o.next.roles).kind === "org-owner";
    if (ownerEntry && signerRole.kind !== "org-owner") return `Only an org owner, or ${user} themselves, can change ${user}'s signing keys.`;
    if (!isOrgAdmin(signerRole)) return `Only an org admin or owner, or ${user} themselves, can change ${user}'s signing keys.`;
  }
  return null;
}

/** A store that does not parse, or a malformed roles block, is refused for every kind of link, and a recovery must leave an org owner; only a normal link's other rules depend on the signer's role. */
export function orgLinkRefusal(o: { prior: OrgState; next: OrgState; signer: string; kind: LinkKind }): string | null {
  const after = parseStoreTextStrict(ORG_STORE_REL, o.next.storeText ?? "");
  if (after === null) return "The org's settings store does not parse.";
  if (hasMalformedOrgBlock(after)) return "The org's admins and owners must each be a list of usernames, and its teams a group of named teams.";
  if (o.next.keysMalformed) return "The org's signing keys file must map each username to a list of keys.";
  if (o.kind === "recovery" && effectiveOwners(o.next.roles).length === 0) return "A recovery link must name at least one org owner.";
  if (o.kind !== "normal") return null;
  const role = roleOf(o.signer, o.prior.roles);
  if (!isOrgAdmin(role)) return `${o.signer} is not an org admin or owner, so they cannot sign a change to the org's shared files.`;
  const before = parseStoreTextStrict(ORG_STORE_REL, o.prior.storeText ?? "");
  if (before === null) return "The org's settings store does not parse.";
  return orgStoreChangeRefusal(role, before, after, o.prior.layout) ?? keyChangeRefusal(o);
}

/** With no owners listed the admins are the org owners (roleOf), so they count as owners here too. */
function effectiveOwners(roles: OrgRoles): string[] {
  return roles.owners.length > 0 ? roles.owners : roles.admins;
}

export function promotedOwners(prior: OrgRoles, next: OrgRoles): string[] {
  const before = effectiveOwners(prior);
  return effectiveOwners(next).filter((u) => !before.some((b) => sameUser(b, u)));
}

export function teamLinkRefusal(o: { org: OrgState; team: string; signer: string }): string | null {
  if (!Object.hasOwn(o.org.roles.teams, o.team)) return `The org does not list a team named ${o.team}.`;
  const role = roleOf(o.signer, o.org.roles);
  if (isOrgAdmin(role) || (role.kind === "owner" && role.teams.includes(o.team))) return null;
  return `${o.signer} does not own the ${o.team} team and is not an org admin or owner.`;
}

/** `directoryFingerprints`: the fingerprints of the signer's keys in the prior accepted directory. */
export function signerKeyFor(o: { kind: LinkKind; directoryFingerprints: string[]; fingerprint: string }): "directory" | "forge" {
  if (o.kind === "normal") return "directory";
  return o.kind === "self-service" && o.directoryFingerprints.includes(o.fingerprint) ? "directory" : "forge";
}
