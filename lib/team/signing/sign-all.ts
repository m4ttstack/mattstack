import { readFileSync, rmSync } from "fs";
import { dirname } from "path";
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

async function stage(git: Git, path: string, text: string): Promise<void> {
  const r = await git.bytes(["hash-object", "-w", "--stdin"], text);
  if (r.code !== 0) throw new Error(`git hash-object failed (exit ${r.code})`);
  await must(git, ["update-index", "--add", "--cacheinfo", `100644,${new TextDecoder().decode(r.stdout).trim()},${path}`]);
}

/** Puts an index entry back as `git ls-files -s` printed it, or removes it when it printed nothing. */
async function restoreEntry(git: Git, path: string, lsFiles: string): Promise<void> {
  const m = /^(\d+) ([0-9a-f]+) \d\t/.exec(lsFiles);
  if (m === null) await must(git, ["update-index", "--force-remove", "--", path]);
  else await must(git, ["update-index", "--add", "--cacheinfo", `${m[1]},${m[2]},${path}`]);
}

/** The marker with `layout` set, keeping its one-line header and every other key. */
function markerWithLayout(text: string, layout: number): string {
  const header = text.startsWith("//") ? `${text.split("\n")[0]}\n` : "";
  return `${header}${JSON.stringify({ ...(JSON.parse(stripJsonc(text)) as Record<string, unknown>), layout }, null, 2)}\n`;
}

/**
 * Stages the key directory, the marker at `markerLayout` and every scope's manifest at seq 1, signed by `signer`, and
 * checks the staged files out, so the next commit signs the org into being. A team's first link names the org link
 * signed here, the one that adds it. Refuses, before signing anything, a scope holding a file signing cannot cover.
 */
export async function signAllScopes(o: { git: Git; identity: OrgIdentity; branch: string; signer: Signer; keys: KeyDirectory; markerLayout: 6 }): Promise<{ manifests: Manifest[]; tree: string }> {
  const { git } = o;
  const marker = await git.run(["show", `:${MARKER_REL}`]);
  if (marker.code !== 0) throw new Error(`the index holds no ${MARKER_REL} to mark as layout ${o.markerLayout}`);
  // Every entry this call may stage, as it was, so a failure anywhere leaves the index as the caller had it.
  const before = new Map<string, string>();
  const remember = async (path: string) => {
    if (!before.has(path)) before.set(path, (await must(git, ["ls-files", "-s", "--", path])).trim());
  };
  try {
    await remember(KEYS_REL);
    await remember(MARKER_REL);
    await stage(git, KEYS_REL, `${JSON.stringify(o.keys, null, 2)}\n`);
    await stage(git, MARKER_REL, markerWithLayout(marker.stdout, o.markerLayout));
    const snaps = await scopesAt(git, (await must(git, ["write-tree"])).trim());
    const broken = [...snaps].filter(([, s]) => s.violations.length > 0);
    if (broken.length > 0) throw new Error(`rt cannot sign ${broken.map(([scope, s]) => `${scope} (${s.violations.join("; ")})`).join(", ")}`);
    const order = [...snaps.keys()].sort((a, b) => (a === "org" ? -1 : b === "org" ? 1 : a.localeCompare(b)));
    for (const scope of order) await remember(manifestPath(scope));
    const manifests: Manifest[] = [];
    let org: Manifest | null = null;
    for (const scope of order) {
      const m = await signScope({ org: o.identity, branch: o.branch, scope, prev: null, entries: snaps.get(scope)!.entries, signer: o.signer, generation: org === null ? undefined : manifestHash(org) });
      if (scope === "org") org = m;
      await stage(git, manifestPath(scope), serializeManifest(m));
      manifests.push(m);
    }
    await must(git, ["checkout-index", "-f", "--", KEYS_REL, MARKER_REL, ...order.map(manifestPath)]);
    // The tree the manifests describe, read before anything else can stage: what commitSignedState commits.
    const tree = (await must(git, ["write-tree"])).trim();
    return { manifests, tree };
  } catch (err) {
    // The failure that stopped signing is the one reported; a restore that also fails leaves that entry staged.
    for (const [path, entry] of before) await restoreEntry(git, path, entry).catch(() => undefined);
    throw err;
  }
}

const COMMIT_TIMEOUT_MS = 30_000;

/**
 * Commits what the index holds as one signed state of the org and returns the commit: the one place an org is signed
 * into being (create, the conversion, a recovery), since commitSigned needs a record those steps have not written yet.
 */
export async function commitSignedState(git: Git, dir: string, message: string, o: { tree: string; branch: string; parent: string | null }): Promise<string> {
  // The exact tree that was signed, never the live index, which another process may have staged into meanwhile. gitAt's
  // command line, with stderr kept and a longer limit for a signing commit; a commit stuck on a prompt fails, never hangs.
  const r = await runCapture(["git", "--no-replace-objects", "-C", dir, "-c", "core.hooksPath=/dev/null", "commit-tree", o.tree, ...(o.parent === null ? [] : ["-p", o.parent]), "-m", message], { env: childEnv(), stderr: "pipe", timeoutMs: COMMIT_TIMEOUT_MS });
  if (r.timedOut) throw new Error(`git commit-tree did not finish within ${COMMIT_TIMEOUT_MS / 1000} s; it may be waiting on a prompt, such as a commit-signing passphrase`);
  if (r.exitCode !== 0) throw new Error(`git commit-tree failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim()}`);
  const commit = r.stdout.trim();
  // Moves the branch only while it still sits where the signing started, so a commit made meanwhile is never lost.
  const moved = await git.run(["update-ref", `refs/heads/${o.branch}`, commit, o.parent ?? ""]);
  if (moved.code !== 0) throw new Error(`the ${o.branch} branch moved while rt signed the org, so rt did not commit`);
  return commit;
}

/**
 * Takes back `commit` only while it is still HEAD and the copy holds no changes, so a commit or an edit made during a slow
 * step is never reset away; false when it left the copy alone.
 */
export async function dropSignedStateIfUnchanged(git: Git, commit: string, to: string): Promise<boolean> {
  if ((await must(git, ["rev-parse", "HEAD"])).trim() !== commit) return false;
  if ((await must(git, ["status", "--porcelain", "--untracked-files=no"])).trim() !== "") return false;
  await dropSignedState(git, to);
  return true;
}

/** Takes back a signed state commitSignedState made that was not published: the clone goes back to `to`. */
export async function dropSignedState(git: Git, to: string): Promise<void> {
  await must(git, ["reset", "-q", "--hard", to]);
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
