/**
 * Shared by the attack-*.test.ts and property-*.test.ts suites: an attacker's git plumbing (commits built without the
 * work tree, so any history shape can be pushed) and the two Macs every attack is judged on, one caught up and one away.
 */

import { test } from "bun:test";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { childEnv } from "../../../subprocess.ts";
import { checkedPull, type CheckedPull } from "../checked-pull.ts";
import { teamGeneration } from "../generation.ts";
import { manifestHash, manifestPath, serializeManifest } from "../manifest.ts";
import { scopesAt } from "../scopes.ts";
import { signScope } from "../sign-scope.ts";
import type { Signer } from "../sshsig.ts";
import type { LiveChecks, Manifest, OrgIdentity, Outcome, ScopeId, TrustState } from "../types.ts";
import { walk, type WalkResult } from "../walk.ts";
import type { ChainWorld } from "./chain-world.ts";
import { conversionState, headOf } from "./records.ts";

export const ORG_STORE = "mattstack/org/settings.org.jsonc";
export const TEAM_STORE = "mattstack/teams/widgets/settings.team.jsonc";

let indexCount = 0;

/** git in the world's clone; `index` names a scratch index so the real one and the work tree stay as they are. */
export function plumb(w: ChainWorld, args: string[], o: { index?: string; input?: string } = {}): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: w.root,
    env: { ...childEnv(), ...(o.index === undefined ? {} : { GIT_INDEX_FILE: o.index }) },
    encoding: "utf8",
    input: o.input,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

/** `parent`'s tree with `edits` applied (null removes a path), built in a scratch index. */
export function treeWith(w: ChainWorld, parent: string, edits: Record<string, string | null>): string {
  const index = join(w.home, `attack-index-${process.pid}-${++indexCount}`);
  try {
    plumb(w, ["read-tree", parent], { index });
    for (const [path, text] of Object.entries(edits)) {
      if (text === null) {
        plumb(w, ["update-index", "--force-remove", "--", path], { index });
      } else {
        const oid = plumb(w, ["hash-object", "-w", "--stdin"], { input: text });
        plumb(w, ["update-index", "--add", "--cacheinfo", `100644,${oid},${path}`], { index });
      }
    }
    return plumb(w, ["write-tree"], { index });
  } finally {
    rmSync(index, { force: true });
  }
}

export function commitTree(w: ChainWorld, tree: string, parents: string[], message = "attack"): string {
  return plumb(w, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message]);
}

/** A commit on `parent` with `edits` applied; neither the branch nor the work tree moves. */
export function commitWith(w: ChainWorld, parent: string, edits: Record<string, string | null>, message = "attack"): string {
  return commitTree(w, treeWith(w, parent, edits), [parent], message);
}

export type LinkSpec = {
  scope: ScopeId;
  signer: Signer;
  /** The link to chain on; "current" (the default) is the manifest `parent` holds. */
  prev?: Manifest | null | "current";
  generation?: string;
  /** Signed for another branch or org than the world's, as a replay from a trial copy or a fork would be. */
  branch?: string;
  identity?: OrgIdentity;
};

export async function manifestAtCommit(w: ChainWorld, scope: ScopeId, commit: string): Promise<Manifest | null> {
  try {
    return await w.manifest(scope, commit);
  } catch {
    return null;
  }
}

/**
 * A commit on `parent` with `edits` applied and each of `links` signed over the files that result, without the work
 * tree: what any account with push access can build and push.
 */
export async function signedCommit(w: ChainWorld, parent: string, o: { edits?: Record<string, string | null>; links: LinkSpec[]; message?: string; parents?: string[] }): Promise<{ commit: string; manifests: Manifest[] }> {
  const base = treeWith(w, parent, o.edits ?? {});
  const snaps = await scopesAt(w.git, base);
  const manifests: Manifest[] = [];
  const edits: Record<string, string> = {};
  for (const l of o.links) {
    const prev = l.prev === undefined || l.prev === "current" ? await manifestAtCommit(w, l.scope, parent) : l.prev;
    // A team's first link names the org link that added the team: one signed in this commit, else the one `parent`'s history holds.
    const orgLink = manifests.find((m) => m.body.scope === "org");
    const firstLink = l.scope !== "org" && prev === null;
    const generation = !firstLink ? undefined : (l.generation ?? (orgLink !== undefined ? manifestHash(orgLink) : ((await teamGeneration(w.git, parent, l.scope.slice("team:".length))) ?? undefined)));
    const m = await signScope({ org: l.identity ?? w.identity, branch: l.branch ?? w.branch, scope: l.scope, prev, entries: snaps.get(l.scope)?.entries ?? [], signer: l.signer, ...(generation === undefined ? {} : { generation }) });
    manifests.push(m);
    edits[manifestPath(l.scope)] = serializeManifest(m);
  }
  const tree = treeWith(w, base, edits);
  return { commit: commitTree(w, tree, o.parents ?? [parent], o.message ?? "signed"), manifests };
}

/** A JSON file's text with one change made to its parsed value. */
export function editedJson(w: ChainWorld, commit: string, path: string, mutate: (value: Record<string, unknown>) => void): string {
  let value: Record<string, unknown> = {};
  try {
    value = JSON.parse(plumb(w, ["cat-file", "blob", `${commit}:${path}`])) as Record<string, unknown>;
  } catch {
    value = {};
  }
  mutate(value);
  return `${JSON.stringify(value, null, 2)}\n`;
}

type Roles = { owners: string[]; admins: string[]; teams: Record<string, { owners: string[] }> };

export function rolesText(w: ChainWorld, commit: string, mutate: (roles: Roles) => void): string {
  return editedJson(w, commit, ORG_STORE, (store) => {
    const roles = (store["mattstack.org"] ?? { owners: [], admins: [], teams: {} }) as Roles;
    roles.owners ??= [];
    mutate(roles);
    store["mattstack.org"] = roles;
  });
}

export function titleText(w: ChainWorld, commit: string, title: string, team = "widgets"): string {
  return editedJson(w, commit, `mattstack/teams/${team}/settings.team.jsonc`, (store) => {
    store["board.title"] = title;
  });
}

export function keysText(w: ChainWorld, commit: string, mutate: (keys: Record<string, string[]>) => void): string {
  return editedJson(w, commit, "mattstack/org/keys.json", (keys) => mutate(keys as Record<string, string[]>));
}

/** A walk by a Mac that has accepted nothing since the conversion (one that was away), or from `state`. */
export function walkFrom(w: ChainWorld, tip: string, o: { state?: TrustState; live?: LiveChecks } = {}): Promise<WalkResult> {
  return (async () => walk({ git: w.git, identity: w.identity, branch: w.branch, state: o.state ?? (await conversionState(w)), tip, live: o.live ?? w.live }))();
}

/** [kind, seq of the accepted link or of the link the scope is held at]. */
export function ks(o: Outcome | undefined): [string, number | null] {
  if (o === undefined) return ["none", null];
  if (o.kind === "accepted") return [o.kind, o.link.seq];
  if (o.kind === "rewound") return [o.kind, null];
  return [o.kind, o.at?.seq ?? null];
}

/** The checked pull this Mac's daemon and `rt team pull` run, as `signer` (null for a member's Mac). */
export function pullAs(w: ChainWorld, signer: Signer | null, live: LiveChecks = w.live): Promise<CheckedPull> {
  return checkedPull({ p: w.p, org: "acme", dir: w.root, branch: w.branch, identity: w.identity, live, signer, fetch: async () => void w.git_("fetch", "-q", "origin") });
}

/**
 * Origin takes `tip` by a force push (all push access gives), and the clone goes back to `here` with a clean work tree,
 * as the Mac stood before the attacker pushed.
 */
export function pushAsAttacker(w: ChainWorld, tip: string, here: string = headOf(w)): void {
  w.git_("push", "-q", "-f", "origin", `${tip}:refs/heads/main`);
  w.git_("reset", "-q", "--hard", here);
  w.git_("checkout-index", "-f", "-a");
}

/** Whether this disk folds case in file names, as a Mac's does by default. */
export function diskFoldsCase(): boolean {
  const dir = mkdtempSync(join(tmpdir(), "rt-attack-case-"));
  try {
    writeFileSync(join(dir, "probe"), "");
    return existsSync(join(dir, "PROBE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * An attack that succeeds. Its test states the guarantee, so it fails, and bun counts the failure as expected; the name
 * carries the finding id. ATTACK_SHOW=1 runs these as plain tests, to show the one assertion each breaks on.
 */
export const finding = process.env.ATTACK_SHOW === "1" ? test : test.failing;

/** A finding that needs a disk that folds case, as a Mac's does; elsewhere the attack cannot be tried, so it is skipped by id. */
export const findingOnFoldingDisk = diskFoldsCase() ? finding : test.skip;

/** A small seeded generator (mulberry32), so a failing property run can be repeated from its seed. */
export function seeded(seed: number): { next: () => number; int: (n: number) => number; pick: <T>(items: readonly T[]) => T } {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return { next, int, pick: (items) => items[int(items.length)]! };
}
