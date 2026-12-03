/**
 * The conversion to signed org data (layout 6): an admin's review of what is about to be signed, then one commit that
 * writes the key directory and signs every scope at seq 1, the admin's own trust record, and a push.
 * `scripts/move-to-signed-data.ts` is its shell; tests drive it through the `forgeKeys`, `confirm` and `push` seams.
 */

import { rolesFrom, type OrgRoles } from "../../packages/rt-client/src/settings/active-team.ts";
import { isOrgAdmin, roleOf } from "../../packages/rt-client/src/settings/org-roles.ts";
import { ORG_STORE_REL } from "../../packages/rt-client/src/settings/paths.ts";
import { parseStoreTextStrict } from "../../packages/rt-client/src/settings/stores.ts";
import { runCapture, childEnv } from "../subprocess.ts";
import * as out from "../ui/out.ts";
import type { Block } from "../ui/protocol.ts";
import { gitWithRtCredential } from "./git-credential.ts";
import { shellQuote } from "./org-branch.ts";
import { showMarkerAt } from "./org-layout.ts";
import { parseMarker } from "./org-marker.ts";
import { withoutUrls } from "./redact.ts";
import { orgIdentityOf } from "./signing/anchor.ts";
import { MARKER_REL, markerLayoutOf, type KeyDirectory } from "./signing/authority.ts";
import { gitAt, type Git } from "./signing/git.ts";
import { scopeOf } from "./signing/scopes.ts";
import { commitSignedState, forgetSignedOrigin, recordSignedOrigin, settleSignedCheckout, signAllScopes, takeBackSignedState } from "./signing/sign-all.ts";
import { acceptedRoot } from "./signing/root-pin.ts";
import { bareKey, type Signer } from "./signing/sshsig.ts";
import { loadTrustRecord, writeFileDurably, type TrustRecord } from "./signing/trust-store.ts";
import { manifestPath, parseManifest } from "./signing/manifest.ts";
import { trustOrgDir } from "../../packages/rt-client/src/settings/trust-paths.ts";
import { readFileSync, rmSync } from "fs";
import { join } from "path";
import { SIGNED_LAYOUT, type OrgIdentity, type ScopeId } from "./signing/types.ts";

/** The layout a conversion starts from: block packs. */
export const CONVERTIBLE_LAYOUT = 5;

/** A conversion that declines by policy; the script prints it as a refusal and exits 2. */
export class SignedConversionRefusal extends Error {
  constructor(message: string, readonly why?: string, readonly next?: string) {
    super(message);
  }
}

export type ConversionPlan = {
  dir: string;
  org: string;
  branch: string;
  identity: OrgIdentity;
  admin: string;
  head: string;
  roles: OrgRoles;
  /** The newest commit whose roles block differs from its first parent's; null when no commit holds the org store. */
  rolesChange: { commit: string; author: string } | null;
  scopes: { scope: ScopeId; files: { path: string; author: string }[] }[];
  keys: KeyDirectory;
  /** Owners and admins the forge lists no signing key for: they sign once they register one. */
  keyless: string[];
};

export type ForgeKeys = (username: string) => Promise<string[] | "unknown">;

async function read(git: Git, args: string[]): Promise<string | null> {
  const r = await git.run(args);
  return r.code === 0 ? r.stdout : null;
}

function rolesAt(text: string | null): OrgRoles | null {
  const store = text === null ? null : parseStoreTextStrict(ORG_STORE_REL, text);
  return store === null ? null : rolesFrom(store);
}

const sameRoles = (a: OrgRoles | null, b: OrgRoles | null) => JSON.stringify(a) === JSON.stringify(b);

async function lastRolesChange(git: Git, head: string): Promise<ConversionPlan["rolesChange"]> {
  const log = (await read(git, ["log", "--format=%H%x09%an", head, "--", ORG_STORE_REL])) ?? "";
  for (const row of log.split("\n").filter((l) => l !== "")) {
    const [commit, author] = row.split("\t") as [string, string];
    const at = rolesAt(await read(git, ["show", `${commit}:${ORG_STORE_REL}`]));
    const before = rolesAt(await read(git, ["show", `${commit}^:${ORG_STORE_REL}`]));
    if (!sameRoles(at, before)) return { commit, author };
  }
  return null;
}

/** The review must show every file it signs, so a read that fails refuses rather than showing fewer. */
async function mustList(git: Git, args: string[]): Promise<string> {
  const out = await read(git, args);
  if (out === null) throw new SignedConversionRefusal("rt could not list the files the review shows, so nothing was signed", "git could not read the reviewed commit's files or history on this clone. Check it with git fsck, then run this again.");
  return out;
}

/** Each tracked file's last author, from one pass over the history. */
async function lastAuthors(git: Git, head: string): Promise<Map<string, string>> {
  const log = await mustList(git, ["-c", "core.quotePath=false", "log", "--format=%x01%an", "--name-only", head]);
  const authors = new Map<string, string>();
  let author = "";
  for (const line of log.split("\n")) {
    if (line.startsWith("\x01")) author = line.slice(1);
    else if (line !== "" && !authors.has(line)) authors.set(line, author);
  }
  return authors;
}

/**
 * Everything the review shows and the write needs, read from the clone's HEAD; writes nothing. Refuses a clone not on
 * layout 5, an admin who is not an admin or org owner there, a detached HEAD, a remote with no forge identity, and a
 * forge whose key list cannot be read for someone.
 */
export async function planSignedConversion(o: { dir: string; admin: string; forgeKeys: ForgeKeys; rtCredential?: boolean }): Promise<ConversionPlan> {
  const git = gitAt(o.dir);
  // One commit feeds the whole review, so HEAD moving while the forge answers never mixes two states.
  const head = (await read(git, ["rev-parse", "HEAD"]))?.trim() ?? "";
  if (head === "") throw new SignedConversionRefusal("The clone has no commit to sign");
  const marker = parseMarker(await read(git, ["show", `${head}:${MARKER_REL}`]));
  if (marker.kind !== "org") throw new SignedConversionRefusal("This is not a mattstack org repo", `${MARKER_REL} at HEAD does not name an org.`);
  if (marker.layout === SIGNED_LAYOUT) {
    if ((await unpublishedConversion(o.dir)) !== null) {
      throw new SignedConversionRefusal("This Mac signed the org but never published the conversion", "Run the script again with --write: it publishes the conversion if origin has not moved since, or takes it back so you can convert again.", `bun scripts/move-to-signed-data.ts ${shellQuote(o.dir)} --admin ${shellQuote(o.admin)} --write`);
    }
    throw new SignedConversionRefusal("This org's data is already signed");
  }
  if (marker.layout !== CONVERTIBLE_LAYOUT) throw new SignedConversionRefusal(`This org is on layout ${marker.layout}`, `Signing starts from layout ${CONVERTIBLE_LAYOUT}. Move the org there first.`);
  const roles = rolesAt(await read(git, ["show", `${head}:${ORG_STORE_REL}`]));
  if (roles === null) throw new SignedConversionRefusal("The org store cannot be read", `${ORG_STORE_REL} at HEAD is missing or has a syntax error. Fix it, then run this again.`);
  if (!isOrgAdmin(roleOf(o.admin, roles))) throw new SignedConversionRefusal(`${o.admin} is not an admin or owner of this org`, "Only an org admin or owner signs the org's data into being.");
  const branch = (await read(git, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() ?? "";
  if (branch === "") throw new SignedConversionRefusal("The clone has no branch checked out", "Check out the org's data branch.");
  // origin's main names the data branch every Mac reads (layout 4 and up), or holds the data itself; a trial names itself.
  // Fetched now: rt's own clones often track the data branch alone.
  const fetchMain = await gitArgs(o.dir, ["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], o.rtCredential ?? false);
  const fetched = await runCapture(fetchMain.argv, { env: fetchMain.env, stderr: "pipe" });
  // The root pointer first, then the marker in the folder, as every reader takes them.
  const shown = fetched.exitCode === 0 ? await showMarkerAt(async (spec) => {
    const r = await runCapture(["git", "-C", o.dir, "show", spec], { env: childEnv(), stderr: "pipe" });
    return { code: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }, "refs/remotes/origin/main") : null;
  const pointer = parseMarker(shown !== null && shown.code === 0 ? shown.stdout : null);
  if (pointer.kind !== "org") throw new SignedConversionRefusal("rt could not read which branch holds the org's data", fetched.exitCode === 0 ? "origin's main holds no readable pointer or marker." : withoutUrls(fetched.stderr.trim()) || "Fetching origin's main failed.");
  const dataBranch = pointer.dataBranch ?? "main";
  if (branch !== dataBranch) {
    throw new SignedConversionRefusal(`This copy is on ${branch}, not the org's data branch ${dataBranch}`, "The conversion signs the branch every Mac reads, so it runs there.", `rt team branch use ${dataBranch}`);
  }
  const remote = (await read(git, ["config", "--get", "remote.origin.url"]))?.trim() ?? "";
  const identity = orgIdentityOf(remote);
  if (identity === null) throw new SignedConversionRefusal("rt signs org data only on a GitHub or GitLab repo", "The org's origin is not a repo rt can check signing keys on.");

  const people = [...new Set([...roles.owners, ...roles.admins, ...Object.values(roles.teams).flatMap((t) => t.owners)])].sort();
  const keys: KeyDirectory = {};
  const keyless: string[] = [];
  for (const person of people) {
    const listed = await o.forgeKeys(person);
    if (listed === "unknown") throw new SignedConversionRefusal(`rt could not read ${person}'s signing keys from the forge`, "Every owner's and admin's keys go into the key directory, so rt will not convert without them. Try again in a moment.");
    if (listed.length === 0) keyless.push(person);
    else keys[person] = [...new Set(listed.map(bareKey))];
  }

  const teams = Object.keys(roles.teams).sort();
  const authors = await lastAuthors(git, head);
  const files = (await mustList(git, ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", head])).split("\n").filter((l) => l !== "");
  const byScope = new Map<ScopeId, { path: string; author: string }[]>([["org", []], ...teams.map((t) => [`team:${t}` as ScopeId, []] as [ScopeId, { path: string; author: string }[]])]);
  for (const path of files) byScope.get(scopeOf(path, teams))!.push({ path, author: authors.get(path) ?? "unknown" });
  return {
    dir: o.dir,
    org: marker.org,
    branch,
    identity,
    admin: o.admin,
    head,
    roles,
    rolesChange: await lastRolesChange(git, head),
    scopes: [...byScope].map(([scope, f]) => ({ scope, files: f })),
    keys,
    keyless,
  };
}

const names = (list: string[]) => (list.length === 0 ? "nobody" : list.join(", "));

/** The review, roles block first: who is an owner or admin and who last changed that, then each scope's files and who last changed each. */
export function conversionReviewBlocks(plan: ConversionPlan): Block[] {
  const r = plan.roles;
  const changed = plan.rolesChange === null ? "no commit set it" : `last changed in ${plan.rolesChange.commit.slice(0, 12)} by ${plan.rolesChange.author}`;
  const blocks: Block[] = [
    out.section(
      "Roles",
      changed,
      out.kv("org owners", r.owners.length > 0 ? names(r.owners) : `${names(r.admins)} (the admins, while no owners are named)`),
      out.kv("admins", names(r.admins)),
      ...Object.entries(r.teams).sort(([a], [b]) => a.localeCompare(b)).map(([team, t]) => out.kv(`${team} team owners`, names(t.owners))),
    ),
  ];
  for (const s of plan.scopes) {
    const title = s.scope === "org" ? "The org's shared files" : `The ${s.scope.slice("team:".length)} team's files`;
    blocks.push(out.section(title, `${s.files.length} file${s.files.length === 1 ? "" : "s"}`, out.table(s.files.map((f) => [f.path, f.author]), ["file", "last changed by"])));
  }
  blocks.push(out.section("Key directory", undefined, ...Object.entries(plan.keys).map(([u, k]) => out.kv(u, `${k.length} signing key${k.length === 1 ? "" : "s"}`))));
  if (plan.keyless.length > 0) blocks.push(out.callout("note", `No signing key yet for ${plan.keyless.join(", ")}. They can sign once they run `, out.cmd("rt team keys register")));
  return blocks;
}

/**
 * Whether origin holds `commit`: its tip is it, or builds on it (a teammate's push that followed). Only git's own "not
 * an ancestor" (exit 1) is a no; any other failure is unknown, and never reads as one.
 */
async function landedOn(git: Git, commit: string, tip: string | null): Promise<"yes" | "no" | "unknown"> {
  if (tip === null || tip === "") return "unknown";
  if (tip === commit) return "yes";
  const r = await git.run(["merge-base", "--is-ancestor", commit, tip]);
  return r.code === 0 ? "yes" : r.code === 1 ? "no" : "unknown";
}

/** The branch HEAD names, or "" when detached. */
async function branchOf(git: Git): Promise<string> {
  return (await read(git, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() ?? "";
}

/** `rtCredential`: name `rt git credential` as the helper, so git uses rt's forge token for origin's host. */
async function gitArgs(dir: string, args: string[], rtCredential: boolean): Promise<{ argv: [string, ...string[]]; env: Record<string, string> }> {
  const remote = (await read(gitAt(dir), ["config", "--get", "remote.origin.url"]))?.trim() ?? null;
  const made = gitWithRtCredential(["-C", dir, ...args], rtCredential, { ...childEnv(), GIT_TERMINAL_PROMPT: "0" }, { remote });
  return { argv: made.argv as [string, ...string[]], env: made.env };
}

/**
 * Pushes `commit`, the one signed and recorded, never whatever HEAD reads by then, and only while origin's branch is
 * still `parent`, the commit it was signed on: origin rewound behind it in the meantime refuses, never restored.
 */
async function gitPush(dir: string, branch: string, rtCredential: boolean, commit: string, parent: string): Promise<void> {
  const { argv, env } = await gitArgs(dir, ["push", "-q", `--force-with-lease=refs/heads/${branch}:${parent}`, "origin", `${commit}:refs/heads/${branch}`], rtCredential);
  const r = await runCapture(argv, { env, stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git push failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
}

/** Origin's tip of `branch`, fetched now. */
async function fetchOriginTip(dir: string, branch: string, rtCredential: boolean): Promise<string> {
  const { argv, env } = await gitArgs(dir, ["fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], rtCredential);
  const r = await runCapture(argv, { env, stderr: "pipe" });
  if (r.exitCode !== 0) throw new SignedConversionRefusal("rt could not read origin after the review, so nothing was signed", r.stderr.trim() || `git fetch failed (exit ${r.exitCode})`);
  const tip = await runCapture(["git", "-C", dir, "rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`], { env: childEnv(), stderr: "pipe" });
  return tip.stdout.trim();
}

/**
 * Asks through `confirm`, reads origin again, then signs every scope in one commit with the admin's key, writes the
 * admin's trust record and pushes. Refuses before asking when the forge does not list the admin's own key, since every
 * existing Mac bootstraps by checking the conversion against the keys the forge lists; refuses after asking, signing
 * nothing, when origin moved past what the review showed; a push that fails, and did not land on origin after all,
 * takes the commit, the record and the bootstrap marker back, so a rerun converts what origin holds then.
 */
export async function writeSignedConversion(o: {
  plan: ConversionPlan;
  signer: Signer;
  confirm: (plan: ConversionPlan) => Promise<boolean>;
  push?: (dir: string, branch: string) => Promise<void>;
  originTip?: (dir: string, branch: string) => Promise<string>;
  rtCredential?: boolean;
  /** Pins the published conversion as the org's root on the forge; only a repo admin can, so a refusal is reported. */
  pinRoot?: PinRoot;
}): Promise<{ commit: string; record: TrustRecord; pinRefused?: string } | { declined: true }> {
  const { plan, signer } = o;
  const rtCredential = o.rtCredential ?? false;
  if (!(plan.keys[plan.admin] ?? []).includes(bareKey(signer.publicKey))) {
    throw new SignedConversionRefusal("The forge does not list this Mac's signing key for you yet", "Every Mac in the org checks the conversion against the keys the forge lists, so register this Mac's key first.", "rt team keys register");
  }
  const git = gitAt(plan.dir);
  // What is signed is HEAD, so it must still be exactly the commit the review showed, with nothing staged to carry over.
  const head = (await read(git, ["rev-parse", "HEAD"]))?.trim();
  const status = await read(git, ["status", "--porcelain", "--untracked-files=all"]);
  if (head !== plan.head || status !== "") {
    throw new SignedConversionRefusal("The clone changed since the review", "Run the script again so the review shows what will be signed.");
  }
  if (!(await o.confirm(plan))) return { declined: true };
  // The review can sit open for a while; a teammate's push meanwhile would be rewound by this conversion.
  const originTip = o.originTip ?? ((d: string, b: string) => fetchOriginTip(d, b, rtCredential));
  if ((await originTip(plan.dir, plan.branch)) !== plan.head) {
    throw new SignedConversionRefusal("Someone published to the org since the review, so nothing was signed", "Run the script again so the review shows what is there now.");
  }
  // A commit made while the admin confirmed would move the branch past what was reviewed, so it refuses here too.
  if ((await read(git, ["rev-parse", "HEAD"]))?.trim() !== plan.head || (await branchOf(git)) !== plan.branch || (await read(git, ["status", "--porcelain", "--untracked-files=all"])) !== "") {
    throw new SignedConversionRefusal("The clone changed while you confirmed, so nothing was signed", "Run the script again so the review shows what will be signed.");
  }
  // On record, with the exact tree signed, before the commit exists, so a stop before its trust record is saved can still
  // be found and finished; a failure before the commit takes it back.
  let signedAt: string;
  try {
    const { tree } = await signAllScopes({ git, base: plan.head, identity: plan.identity, branch: plan.branch, signer, keys: plan.keys, markerLayout: SIGNED_LAYOUT });
    writeIntent(plan.org, { branch: plan.branch, parent: plan.head, admin: plan.admin, tree });
    signedAt = await commitSignedState(git, plan.dir, `org: sign the org's data (layout ${SIGNED_LAYOUT})`, { tree, branch: plan.branch, parent: plan.head });
  } catch (err) {
    clearIntent(plan.org);
    throw err;
  }
  const record = await recordSignedOrigin({ git, org: plan.org, identity: plan.identity, branch: plan.branch, commit: signedAt });
  try {
    await (o.push ?? ((d, b) => gitPush(d, b, rtCredential, signedAt, plan.head)))(plan.dir, plan.branch);
  } catch (err) {
    // A push can land and still report an error (a connection dropped after the ref moved): origin then holds the conversion.
    // When origin cannot be read either, the outcome is unknown: the conversion stays, and a rerun with --write settles it.
    const landed = await landedOn(git, signedAt, await originTip(plan.dir, plan.branch).catch(() => null));
    if (landed === "unknown") {
      throw new SignedConversionRefusal("rt could not tell whether the push landed, so the conversion stays on this Mac", `${err instanceof Error ? err.message : String(err)}. Run the script again with --write once origin answers: it publishes the conversion, or takes it back if origin moved.`);
    }
    if (landed === "yes") {
      clearIntent(plan.org);
      return { commit: signedAt, record, ...(await pinned(o.pinRoot, signedAt)) };
    }
    // A commit made while the push was pending, or a change to a file the conversion wrote, keeps the conversion instead.
    if (!(await takeBackSignedState(git, { branch: plan.branch, commit: signedAt, to: plan.head }))) {
      throw new SignedConversionRefusal("The push did not go through, and the clone has changes made since, so rt left the conversion in place", `${err instanceof Error ? err.message : String(err)}. Move those changes aside or discard them, keeping the conversion commit where it is, then run the script again with --write: it publishes the conversion, or takes it back if origin moved.`);
    }
    clearIntent(plan.org);
    const undone = await forgetSignedOrigin(plan.org, plan.branch, signedAt).then(() => "", (e: unknown) => ` rt could not take back this Mac's record of it (${e instanceof Error ? e.message : String(e)}).`);
    throw new SignedConversionRefusal("The push did not go through, so rt took the conversion back", `${err instanceof Error ? err.message : String(err)}. Nothing changed on origin; run the script again.${undone}`);
  }
  clearIntent(plan.org);
  return { commit: signedAt, record, ...(await pinned(o.pinRoot, signedAt)) };
}

export type PinRoot = (commit: string) => Promise<"written" | { refused: string }>;

/**
 * Pins the root of the org chain this Mac's trust record accepted, for an org whose pin was refused when it was created
 * or converted. Refuses on a Mac with no record for the clone's org and branch, or whose accepted chain does not reach a
 * root in the clone's history.
 */
export async function pinAcceptedRoot(dir: string, pin: PinRoot): Promise<{ root: string; refused?: string }> {
  const git = gitAt(dir);
  const head = (await read(git, ["rev-parse", "HEAD"]))?.trim() ?? "";
  const marker = parseMarker(head === "" ? null : await read(git, ["show", `${head}:${MARKER_REL}`]));
  const branch = await branchOf(git);
  if (marker.kind !== "org" || branch === "") throw new SignedConversionRefusal("This is not a mattstack org clone on a branch", "Run it on the org clone rt reads.");
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(marker.org, branch);
  } catch {
    record = null;
  }
  if (record === null) throw new SignedConversionRefusal("This Mac has no trust record for the org, so it cannot tell which commit is the org's first signed state", "Run it from a Mac that trusts the org's signed data.", "rt team pull");
  const root = await acceptedRoot(git, record, head);
  if (root === null) throw new SignedConversionRefusal("rt cannot tell which commit holds the org's first signed state from this Mac", "The chain this Mac accepted does not reach it in this clone, or more than one commit holds it and none is this Mac's own start. Pull the org and run this again, or run it from the Mac that converted or created the org.", "rt team pull");
  const r = await pin(root).catch((err: unknown) => ({ refused: err instanceof Error ? err.message : String(err) }));
  return r === "written" ? { root } : { root, refused: r.refused };
}

/** Pins a published conversion's commit as the org's root; a refusal comes back as `pinRefused`, the conversion stands. */
async function pinned(pin: PinRoot | undefined, commit: string): Promise<{ pinRefused?: string }> {
  if (pin === undefined) return {};
  const r = await pin(commit).catch((err: unknown) => ({ refused: err instanceof Error ? err.message : String(err) }));
  return r === "written" ? {} : { pinRefused: r.refused };
}

/**
 * A conversion this Mac signed and recorded but never published (stopped between its commit and its push): this Mac's
 * record starts at a layout 6 commit that HEAD is or builds on, and origin's branch does not hold it. Null otherwise.
 */
export async function unpublishedConversion(dir: string, o: { rebuild?: boolean } = {}): Promise<{ org: string; branch: string; head: string } | null> {
  const git = gitAt(dir);
  const marker = parseMarker(await read(git, ["show", `HEAD:${MARKER_REL}`]));
  const branch = (await read(git, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() ?? "";
  const head = (await read(git, ["rev-parse", "HEAD"]))?.trim() ?? "";
  if (marker.kind !== "org" || marker.layout !== SIGNED_LAYOUT || branch === "" || head === "") return null;
  let record: TrustRecord | null;
  try {
    record = loadTrustRecord(marker.org, branch);
  } catch {
    record = null;
  }
  if (record === null) {
    // Only --write rebuilds a missing record; planning (the dry run) names the stopped conversion and writes nothing.
    const intended = await intentCommit(git, marker.org, branch, head);
    if (intended === null) return null;
    if (!o.rebuild) return { org: marker.org, branch, head: intended };
    record = await recordFromIntent(git, marker.org, branch, intended);
  }
  // HEAD is the conversion, or holds commits made on top of it, which stay where they are.
  if (record === null || (record.state.start !== head && (await git.run(["merge-base", "--is-ancestor", record.state.start, head])).code !== 0)) return null;
  const start = record.state.start;
  const origin = (await read(git, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]))?.trim();
  if (origin !== undefined && origin !== "" && (await git.run(["merge-base", "--is-ancestor", start, origin])).code === 0) return null;
  return { org: marker.org, branch, head: start };
}

/**
 * Finishes a stopped conversion: publishes it when origin still sits at the commit it was signed on, and otherwise takes
 * it back, commit, record and marker, so the script converts what origin holds now.
 */
export async function resumeSignedConversion(o: { dir: string; org: string; branch: string; head: string; push?: (dir: string, branch: string) => Promise<void>; originTip?: (dir: string, branch: string) => Promise<string>; rtCredential?: boolean; pinRoot?: PinRoot }): Promise<{ published: string; pinRefused?: string } | { rolledBack: true }> {
  const rtCredential = o.rtCredential ?? false;
  const git = gitAt(o.dir);
  // A stop between the branch moving and the copy following leaves the copy on the parent; it catches up first.
  await settleSignedCheckout(git, { branch: o.branch, commit: o.head });
  const originTip = o.originTip ?? ((d: string, b: string) => fetchOriginTip(d, b, rtCredential));
  const parent = (await read(git, ["rev-parse", `${o.head}^`]))?.trim() ?? "";
  const tip = await originTip(o.dir, o.branch);
  const landed = await landedOn(git, o.head, tip);
  if (landed === "yes") {
    clearIntent(o.org);
    return { published: o.head, ...(await pinned(o.pinRoot, o.head)) };
  }
  if (landed === "unknown" && tip !== "" && tip !== parent) throw new SignedConversionRefusal("rt could not tell whether origin holds the stopped conversion, so it stays on this Mac", "Run the script again with --write once git and origin answer.");
  if (tip === parent) {
    try {
      await (o.push ?? ((d, b) => gitPush(d, b, rtCredential, o.head, parent)))(o.dir, o.branch);
      clearIntent(o.org);
      return { published: o.head, ...(await pinned(o.pinRoot, o.head)) };
    } catch (err) {
      if ((await landedOn(git, o.head, await originTip(o.dir, o.branch).catch(() => null))) === "yes") {
        clearIntent(o.org);
        return { published: o.head, ...(await pinned(o.pinRoot, o.head)) };
      }
      throw new SignedConversionRefusal("The push did not go through, so the conversion is still waiting on this Mac", `${err instanceof Error ? err.message : String(err)}. Run the script again with --write to retry.`);
    }
  }
  // Taken back only while the branch is still the stopped conversion and the files it wrote are as it wrote them.
  if (!(await takeBackSignedState(git, { branch: o.branch, commit: o.head, to: parent }))) {
    throw new SignedConversionRefusal("Origin moved since the stopped conversion, but the clone has changes or commits made since, so rt left it as it is", "Move those changes aside or discard them, keeping the conversion commit where it is, then run the script again with --write.");
  }
  await forgetSignedOrigin(o.org, o.branch, o.head);
  clearIntent(o.org);
  return { rolledBack: true };
}

/** What a conversion is about to sign: the branch, the commit it builds on, and the admin who signs. */
type Intent = { branch: string; parent: string; admin: string; tree: string };

function intentPath(org: string): string {
  return join(trustOrgDir(org), "conversion-pending");
}

function writeIntent(org: string, intent: Intent): void {
  writeFileDurably(intentPath(org), `${JSON.stringify(intent)}\n`);
}

function clearIntent(org: string): void {
  rmSync(intentPath(org), { force: true });
}

function readIntent(org: string): Intent | null {
  try {
    const i = JSON.parse(readFileSync(intentPath(org), "utf8")) as Partial<Intent>;
    const sha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40,64}$/.test(v);
    return typeof i.branch === "string" && sha(i.parent) && typeof i.admin === "string" && sha(i.tree) ? { branch: i.branch, parent: i.parent, admin: i.admin, tree: i.tree } : null;
  } catch {
    return null;
  }
}

/**
 * The commit a conversion that stopped before saving its record made, found from its intent: the one commit on the
 * intent's parent, on its branch, whose tree is exactly the tree the intent signed, at layout 6, with its org link signed
 * by the intent's admin, which HEAD is or builds on. Any other layout 6 commit is none.
 */
async function intentCommit(git: Git, org: string, branch: string, head: string): Promise<string | null> {
  const intent = readIntent(org);
  if (intent === null || intent.branch !== branch) return null;
  const path = ((await read(git, ["rev-list", "--ancestry-path", "--reverse", `${intent.parent}..${head}`])) ?? "").split("\n").filter((l) => l !== "");
  const commit = path[0];
  if (commit === undefined || (await read(git, ["rev-parse", `${commit}^`]))?.trim() !== intent.parent) return null;
  if ((await read(git, ["rev-parse", `${commit}^{tree}`]))?.trim() !== intent.tree) return null;
  if (markerLayoutOf(await read(git, ["show", `${commit}:${MARKER_REL}`])) !== SIGNED_LAYOUT) return null;
  const link = parseManifest((await read(git, ["show", `${commit}:${manifestPath("org")}`])) ?? "");
  if (link === null || link.body.signer.username.toLowerCase() !== intent.admin.toLowerCase()) return null;
  return commit;
}

/** Writes the record the stopped conversion at `commit` (from intentCommit) would have written. */
async function recordFromIntent(git: Git, org: string, branch: string, commit: string): Promise<TrustRecord | null> {
  const identity = orgIdentityOf((await read(git, ["config", "--get", "remote.origin.url"]))?.trim() ?? "");
  if (identity === null) return null;
  try {
    return await recordSignedOrigin({ git, org, identity, branch, commit });
  } catch {
    return null;
  }
}

/** Takes back a conversion's intent, for a caller that rolled its commit back itself. */
export function clearConversionIntent(org: string): void {
  clearIntent(org);
}
