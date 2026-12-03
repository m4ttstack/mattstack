import { randomUUID } from "crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";
import { childEnv, runCapture } from "../../subprocess.ts";
import { bootstrappedPath, trustRecordPath } from "../../../packages/rt-client/src/settings/trust-paths.ts";
import { stripJsonc } from "../../jsonc.ts";
import { MARKER_REL, type KeyDirectory } from "./authority.ts";
import type { Git } from "./git.ts";
import { KEYS_REL, manifestHash, manifestPath, parseManifest, sameFiles, serializeManifest } from "./manifest.ts";
import { scopesAt } from "./scopes.ts";
import { signScope } from "./sign-scope.ts";
import type { Signer } from "./sshsig.ts";
import { applyWalk, forgetRecordStartingAt, loadTrustRecord, readTrustRecordText, StaleWalkError, syncDir, UNREADABLE, writeFileDurably, type TrustRecord } from "./trust-store.ts";
import type { AcceptedLink, Manifest, OrgIdentity, Outcome, ScopeId, TrustState } from "./types.ts";

async function must(git: Git, args: string[]): Promise<string> {
  const r = await git.run(args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code})`);
  return r.stdout;
}

/** Stages `text` at `path` in the index `git` uses. */
export async function stageText(git: Git, path: string, text: string): Promise<void> {
  const r = await git.bytes(["hash-object", "-w", "--stdin"], text);
  if (r.code !== 0) throw new Error(`git hash-object failed (exit ${r.code})`);
  await must(git, ["update-index", "--add", "--cacheinfo", `100644,${new TextDecoder().decode(r.stdout).trim()},${path}`]);
}

/**
 * Runs `fn` on a private index read from `base` (empty for null), removed afterwards, so what is staged and signed is
 * exactly `base` plus what `fn` stages: never the live index, which another process may stage into, nor the checkout.
 */
export async function withPrivateIndex<T>(git: Git, base: string | null, fn: (ix: Git) => Promise<T>): Promise<T> {
  if (git.withIndex === undefined) throw new Error("rt signs an org's data only through a private index, which this git cannot use");
  const file = join((await must(git, ["rev-parse", "--absolute-git-dir"])).trim(), `rt-sign-${process.pid}-${randomUUID()}.index`);
  const ix = git.withIndex(file);
  try {
    await must(ix, base === null ? ["read-tree", "--empty"] : ["read-tree", base]);
    return await fn(ix);
  } finally {
    rmSync(file, { force: true });
    rmSync(`${file}.lock`, { force: true });
  }
}

/** The marker with `layout` set, keeping its one-line header and every other key. */
function markerWithLayout(text: string, layout: number): string {
  const header = text.startsWith("//") ? `${text.split("\n")[0]}\n` : "";
  return `${header}${JSON.stringify({ ...(JSON.parse(stripJsonc(text)) as Record<string, unknown>), layout }, null, 2)}\n`;
}

/**
 * Signs `base` (the commit the signing builds on; null for an org with no commit yet), plus the checkout's copy of the
 * `add` paths, with the key directory, the marker at `markerLayout` and every scope's manifest at seq 1, signed by
 * `signer`, and returns the tree that holds them for commitSignedState, with `from`, the tree it started from (`base`
 * plus `add`), which is what the checkout holds before the commit. It works in a private index, so neither the live
 * index nor the checkout changes, and a stop at any point leaves nothing to undo. A team's first link names the org link
 * signed here, the one that adds it. Refuses, before signing anything, a scope holding a file signing cannot cover.
 */
export async function signAllScopes(o: { git: Git; base: string | null; add?: string[]; identity: OrgIdentity; branch: string; signer: Signer; keys: KeyDirectory; markerLayout: 6 }): Promise<{ manifests: Manifest[]; tree: string; from: string }> {
  return withPrivateIndex(o.git, o.base, async (ix) => {
    if (o.add !== undefined && o.add.length > 0) await must(ix, ["update-index", "--add", "--", ...o.add]);
    const from = (await must(ix, ["write-tree"])).trim();
    const marker = await ix.run(["show", `:${MARKER_REL}`]);
    if (marker.code !== 0) throw new Error(`there is no ${MARKER_REL} to mark as layout ${o.markerLayout}`);
    await stageText(ix, KEYS_REL, `${JSON.stringify(o.keys, null, 2)}\n`);
    await stageText(ix, MARKER_REL, markerWithLayout(marker.stdout, o.markerLayout));
    const snaps = await scopesAt(ix, (await must(ix, ["write-tree"])).trim());
    const broken = [...snaps].filter(([, s]) => s.violations.length > 0);
    if (broken.length > 0) throw new Error(`rt cannot sign ${broken.map(([scope, s]) => `${scope} (${s.violations.join("; ")})`).join(", ")}`);
    const order = [...snaps.keys()].sort((a, b) => (a === "org" ? -1 : b === "org" ? 1 : a.localeCompare(b)));
    const manifests: Manifest[] = [];
    let org: Manifest | null = null;
    for (const scope of order) {
      const m = await signScope({ org: o.identity, branch: o.branch, scope, prev: null, entries: snaps.get(scope)!.entries, signer: o.signer, generation: org === null ? undefined : manifestHash(org) });
      if (scope === "org") org = m;
      await stageText(ix, manifestPath(scope), serializeManifest(m));
      manifests.push(m);
    }
    return { manifests, tree: (await must(ix, ["write-tree"])).trim(), from };
  });
}

const COMMIT_TIMEOUT_MS = 30_000;

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Moves the checkout from `from` to `to` the way a checkout of `to` would: paths that differ between them take `to`'s
 * copy, and every other staged or unstaged change stays. Null once moved; otherwise the paths with changes of their
 * own that stopped it, with the index and the checkout left as they were.
 */
async function moveCheckout(git: Git, from: string | null, to: string | null): Promise<string[] | null> {
  await git.run(["update-index", "-q", "--refresh"]);
  if ((await git.run(["read-tree", "-m", "-u", from ?? EMPTY_TREE, to ?? EMPTY_TREE])).code === 0) return null;
  const changed = (await must(git, ["diff-tree", "-r", "--name-only", "--no-renames", from ?? EMPTY_TREE, to ?? EMPTY_TREE])).split("\n").filter((l) => l !== "");
  const status = changed.length === 0 ? "" : await must(git, ["status", "--porcelain", "--untracked-files=all", "--no-renames", "--", ...changed]);
  return status.split("\n").filter((l) => l.trim() !== "").map((l) => l.slice(3));
}

/** The lock git takes to change HEAD: HEAD.lock, or the reftable stack's lock on a reftable repo. */
async function headLockPath(git: Git): Promise<string> {
  const gitDir = (await must(git, ["rev-parse", "--absolute-git-dir"])).trim();
  const reftable = (await git.run(["rev-parse", "--show-ref-format"])).stdout.trim() === "reftable";
  return reftable ? join(gitDir, "reftable", "tables.list.lock") : join(gitDir, "HEAD.lock");
}

const lockedError = (lock: string) => new Error(`another git process holds ${lock}, so rt did not commit; if no git is running, remove it (rm ${lock}) and run this again`);

/** Signals that end a run while it holds a git lock, which is removed on the way out so git is not left blocked. */
const LOCK_SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * moveCheckout while `branch` is checked out, holding the lock git takes to change HEAD (HEAD.lock, or the reftable
 * stack's lock), so a checkout in another terminal cannot switch branch until the copy has moved: the move depends on
 * the HEAD it read, through git. "moved" when HEAD names another branch; `locked` when another git holds the lock.
 * Either way nothing changed.
 */
export async function moveCheckoutOn(git: Git, branch: string, from: string | null, to: string | null): Promise<string[] | null | "moved" | { locked: string }> {
  const lock = await headLockPath(git);
  let fd: number;
  try {
    fd = openSync(lock, "wx");
  } catch {
    return { locked: lock };
  }
  const release = () => rmSync(lock, { force: true });
  const onSignal = (signal: NodeJS.Signals) => {
    release();
    for (const s of LOCK_SIGNALS) process.removeListener(s, onSignal);
    process.kill(process.pid, signal);
  };
  for (const s of LOCK_SIGNALS) process.on(s, onSignal);
  try {
    if ((await git.run(["symbolic-ref", "-q", "HEAD"])).stdout.trim() !== `refs/heads/${branch}`) return "moved";
    return await moveCheckout(git, from, to);
  } finally {
    for (const s of LOCK_SIGNALS) process.removeListener(s, onSignal);
    closeSync(fd);
    release();
  }
}

async function onBranch(git: Git, branch: string): Promise<boolean> {
  return (await git.run(["symbolic-ref", "-q", "HEAD"])).stdout.trim() === `refs/heads/${branch}`;
}

/**
 * Commits `tree`, the signed state signAllScopes returned, on `parent` and brings the checked-out branch and the checkout
 * to it: the one place an org is signed into being (create, the conversion, a recovery), since commitSigned needs a
 * record those steps have not written yet. The branch moves only while it still sits at `parent`, and the checkout
 * moves as a checkout would, so a commit or a change made meanwhile is never lost: a change to a file the signing
 * writes puts the branch back and refuses, so a rerun signs again from the start. `from` is the tree the checkout held
 * when the signing started (signAllScopes's `from`), when that is not `parent`'s, as for a new org's staged scaffold.
 */
export async function commitSignedState(git: Git, dir: string, message: string, o: { tree: string; branch: string; parent: string | null; from?: string }): Promise<string> {
  if (!(await onBranch(git, o.branch))) throw new Error(`the copy is not on the ${o.branch} branch, so rt did not commit`);
  // gitAt's command line, with stderr kept and a longer limit for a signing commit; a commit stuck on a prompt fails, never hangs.
  const r = await runCapture(["git", "--no-replace-objects", "-C", dir, "-c", "core.hooksPath=/dev/null", "commit-tree", o.tree, ...(o.parent === null ? [] : ["-p", o.parent]), "-m", message], { env: childEnv(), stderr: "pipe", timeoutMs: COMMIT_TIMEOUT_MS });
  if (r.timedOut) throw new Error(`git commit-tree did not finish within ${COMMIT_TIMEOUT_MS / 1000} s; it may be waiting on a prompt, such as a commit-signing passphrase`);
  if (r.exitCode !== 0) throw new Error(`git commit-tree failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`);
  const commit = r.stdout.trim();
  const ref = `refs/heads/${o.branch}`;
  if ((await git.run(["update-ref", ref, commit, o.parent ?? ""])).code !== 0) {
    const lock = await headLockPath(git);
    if (existsSync(lock)) throw lockedError(lock);
    throw new Error(`the ${o.branch} branch moved while rt signed the org, so rt did not commit`);
  }
  const blocked = await moveCheckoutOn(git, o.branch, o.from ?? o.parent, commit);
  if (blocked !== null) {
    await git.run(o.parent === null ? ["update-ref", "-d", ref, commit] : ["update-ref", ref, o.parent, commit]);
    if (blocked === "moved") throw new Error(`the copy switched off the ${o.branch} branch while rt signed the org, so rt did not commit`);
    if (!Array.isArray(blocked)) throw lockedError(blocked.locked);
    throw new Error(`${blocked.length > 0 ? blocked.join(", ") : "the copy"} changed while rt signed the org, so rt did not commit; commit or set aside those changes, then run it again`);
  }
  return commit;
}

/**
 * Finishes a commitSignedState that stopped after it moved the branch and before the copy followed: with `branch` checked
 * out at `commit` and the index still exactly the commit it was signed on, the copy moves to `commit` as a checkout would.
 * True once the index is the signed commit's; false, leaving everything alone, when the index holds changes of its own.
 */
export async function settleSignedCheckout(git: Git, o: { branch: string; commit: string }): Promise<boolean> {
  if (!(await onBranch(git, o.branch)) || (await must(git, ["rev-parse", "HEAD"])).trim() !== o.commit) return false;
  await git.run(["update-index", "-q", "--refresh"]);
  const index = (await must(git, ["write-tree"])).trim();
  const signed = (await must(git, ["rev-parse", `${o.commit}^{tree}`])).trim();
  if (index === signed) return true;
  const parent = await git.run(["rev-parse", "--verify", "-q", `${o.commit}^`]);
  // A first commit has no parent: the index then holds what was staged for it, and settles only when the commit holds all of it.
  const from = parent.code === 0 ? (await must(git, ["rev-parse", `${parent.stdout.trim()}^{tree}`])).trim() : index;
  if (index !== from) return false;
  if ((await must(git, ["diff-tree", "-r", "--name-only", "--diff-filter=D", from, signed])).trim() !== "") return false;
  return (await moveCheckoutOn(git, o.branch, from, o.commit)) === null;
}

/**
 * Takes back `commit`, a signed state commitSignedState made that was not published, while `branch` is checked out
 * there: the branch goes back to `to` and the files the commit changed go back with it, as a checkout would, keeping
 * every other change. False, leaving everything in place, when the branch moved on or one of those files changed since.
 */
export async function takeBackSignedState(git: Git, o: { branch: string; commit: string; to: string }): Promise<boolean> {
  if (!(await onBranch(git, o.branch))) return false;
  const ref = `refs/heads/${o.branch}`;
  if ((await git.run(["update-ref", ref, o.to, o.commit])).code !== 0) return false;
  if ((await moveCheckoutOn(git, o.branch, o.commit, o.to)) === null) return true;
  await git.run(["update-ref", ref, o.commit, o.to]);
  return false;
}

/**
 * This Mac's own trust record for an org it signed into being at `commit` (create, convert, recover) or bootstrapped
 * from (`expectAbsent`): every scope accepted at the manifest there, whatever its seq, served from the tree when HEAD is
 * `commit`. It is published in one compare-and-replace: it replaces the record that was there when it started (create,
 * convert and recover mean to), while `expectAbsent` throws StaleWalkError when a record appeared meanwhile (an anchor
 * accepted while a bootstrap waited on the forge). It marks the Mac bootstrapped, first as pending, so a stop before the
 * record is published leaves a Mac that can still bootstrap, and finally once it is; `bootstrap: false` (a trial, which
 * starts from a record the Mac already holds) leaves the marker alone. Refuses, writing nothing, a commit where a scope
 * has no manifest or its files do not match it.
 */
export async function recordSignedOrigin(o: { git: Git; org: string; identity: OrgIdentity; branch: string; commit: string; bootstrap?: boolean; expectAbsent?: boolean }): Promise<TrustRecord> {
  const { git, commit } = o;
  const scopes: TrustState["scopes"] = {};
  const outcomes: Partial<Record<ScopeId, Outcome>> = {};
  for (const [scope, snap] of await scopesAt(git, commit)) {
    const text = await git.run(["show", `${commit}:${manifestPath(scope)}`]);
    const m = text.code === 0 ? parseManifest(text.stdout) : null;
    if (m === null) throw new Error(`${commit} holds no readable ${scope} manifest, so rt will not record it as signed`);
    if (snap.violations.length > 0 || !sameFiles(m.body.files, snap.entries)) throw new Error(`the ${scope} files at ${commit} do not match its manifest`);
    const link: AcceptedLink = { manifestHash: manifestHash(m), seq: m.body.seq, commit };
    scopes[scope] = link;
    outcomes[scope] = { kind: "accepted", link };
  }
  let replacing: string | null;
  try {
    replacing = o.expectAbsent ? null : readTrustRecordText(o.org, o.branch);
  } catch {
    replacing = UNREADABLE;
  }
  let marked: string | null = null;
  try {
    marked = readFileSync(bootstrappedPath(o.org), "utf8");
  } catch {
    marked = null;
  }
  const marks = o.bootstrap !== false;
  // Pending only on a Mac not marked yet: a final marker stays final, so a stop here never turns it into a pending one.
  if (marks && (marked === null || marked.startsWith(PENDING_MARK))) writeFileDurably(bootstrappedPath(o.org), `${PENDING_MARK}${commit}\n`);
  const state: TrustState = { start: commit, mark: commit, foreign: [], scopes, anchored: {} };
  const seed: TrustRecord = { v: 1, org: o.org, branch: o.branch, identity: o.identity, state, local: {}, outcomes: {}, serve: {}, adopted: [], choices: [], updatedAt: new Date().toISOString() };
  const head = (await must(git, ["rev-parse", "HEAD"])).trim();
  let record: TrustRecord;
  try {
    record = await applyWalk({ git, record: seed, result: { outcomes, state }, tip: commit, head, replacing: { text: replacing, changed: () => new StaleWalkError(o.org, o.branch) } });
  } catch (err) {
    // Nothing was published, so the marker goes back as it was: a failure never uses up a Mac's one bootstrap. A
    // record another writer saved meanwhile (an anchor) means the Mac is anchored, and the marker stays, made final.
    if (marks) {
      let recorded = false;
      try {
        recorded = loadTrustRecord(o.org, o.branch) !== null;
      } catch {
        recorded = false;
      }
      if (recorded) writeFileDurably(bootstrappedPath(o.org), `${commit}\n`);
      else if (marked === null) rmSync(bootstrappedPath(o.org), { force: true });
      else writeFileDurably(bootstrappedPath(o.org), marked);
    }
    throw err;
  }
  if (marks) writeFileDurably(bootstrappedPath(o.org), `${commit}\n`);
  return record;
}

/** A marker written before the first record, made final once that record is published. */
export const PENDING_MARK = "pending ";

/** Undoes recordSignedOrigin for a signed commit that was then dropped: its record, served copies and bootstrap marker go, nothing else does. */
export async function forgetSignedOrigin(org: string, branch: string, commit: string): Promise<void> {
  await forgetRecordStartingAt(org, branch, commit);
  let marked = "";
  try {
    marked = readFileSync(bootstrappedPath(org), "utf8").trim();
  } catch {
    marked = "";
  }
  if (marked === commit || marked === `${PENDING_MARK}${commit}`) {
    rmSync(bootstrappedPath(org), { force: true });
    syncDir(dirname(bootstrappedPath(org)));
  }
}
