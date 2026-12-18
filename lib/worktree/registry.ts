import { existsSync } from "fs";
import { dirname } from "path";
import { canon } from "../fs-canon.ts";
import { GOLDEN_BRANCH } from "../../packages/rt-client/src/worktrees.ts";
import { legacyRepoFile } from "../legacy-repo-data.ts";
import { deleteKvValue, getKvValue, hasKvValue, importLegacyJsonFile, listKvValues, setKvValue, setKvValueCritical } from "../state/index.ts";

export interface KeepRecord { keptAt: string; headSha: string; dirtHash: string; mrState: string | null }

export type TreeKind = "main" | "ephemeral" | "unmanaged" | "golden";
export const GOLDEN_NAME = "golden";
/**
 * Namespaced, not a bare `golden`: a top-level name can collide with a branch
 * the user already has, and every path that gets rid of a half-built tree
 * deletes the branch it believes it owns.
 */
export { GOLDEN_BRANCH } from "../../packages/rt-client/src/worktrees.ts";

/**
 * Whether `branch` sits in a namespace rt creates and therefore may delete.
 * A tolerant cleanup path (scrapTree) has no other way to tell a ref it made
 * from one the user made at the same name.
 */
export function isRtOwnedBranch(branch: string | null | undefined): boolean {
  return typeof branch === "string" && (branch.startsWith("on-deck/") || branch === GOLDEN_BRANCH);
}
export type TreeState = "creating" | "on-deck" | "claimed" | "disposable";
export type DisposalMode = "merge" | "job";

export interface TreeRecord {
  name: string;
  path: string; // absolute
  kind: TreeKind;
  state?: TreeState; // ephemeral and golden only
  branch: string | null; // git ground truth, reconciled every pass
  owner?: string;
  disposal?: DisposalMode;
  createdAt: string; // ISO
  claimedAt?: string;
  lastActiveAt?: string; // ISO; bumped when the reconciler observes HEAD move (RT-129)
  lastSeenHeadSha?: string; // reconcile's own bookkeeping for the lastActiveAt diff, not a readiness signal
  readyAt?: string; // last successful full readiness (ISO)
  readyStamp?: string; // commit sha the ready steps last ran against
  readyPendingAt?: string; // ISO; claim-time steps queued to a background task (RT-96)
  handoff?: "pending" | "done"; // claim delivery marker; still "pending" after the handler replied means the provision died mid-flight (RT-99)
  readyFailure?: string; // failed step name from the last background settle
  disposableReason?: string;
  heldReason?: string; // why the merge reactor is not disposing a claimed tree whose MR merged
  releasedAt?: string; // ISO; a person released this job tree from its owner (triage Release); cleared by the next claim
  retryFailures?: number; // shared backoff counter (create/freshen)
  nextRetryAt?: string; // ISO; skip mutating work until then
  // Set only by a freshen failure that may have left the working tree out of
  // sync with readyStamp (a stash or fast-forward or ready step half-run); a
  // fetch failure never sets it, since nothing on disk was touched. Cleared
  // alongside retryFailures/nextRetryAt on the next successful freshen.
  // chooseCreateMode is the only reader: it is what "fit to clone from" means.
  treeMayBeInconsistent?: boolean;
  missCount?: number; // consecutive reconcile passes the path was absent from git ground truth (S063 hold)
  kept?: KeepRecord;
  leaving?: { why: string; since: string }; // the tree's session was asked to leave; since is ISO
}

const WORKTREE_REGISTRY_NS = "worktree-registry";

/** Retired storage location — kept only so a leftover pre-migration file can be imported once, then renamed out of the way. */
export function registryPath(repoName: string): string {
  return legacyRepoFile(repoName, "worktrees.json");
}

export interface Registry {
  loadRegistry(repoName: string): TreeRecord[];
  registryEpoch(repoName: string): number;
  saveRegistry(repoName: string, trees: TreeRecord[]): boolean;
  hasRegistry(repoName: string): boolean;
  deleteRegistry(repoName: string): void;
}

/**
 * R031: the epoch counter used to live as a bare module-scope `Map`. The
 * registry rows themselves are already durable (kv store / state.db), so the
 * only state a fresh instance needs to isolate is this in-process write
 * counter: two `createRegistry()` instances never see each other's bumps.
 */
export function createRegistry(): Registry {
  /**
   * Per-repo write counter, bumped by every `saveRegistry`.
   *
   * The registry has exactly one writer process (the daemon), but not one writer
   * *task*: provision, dispose, freshen and reconcile all interleave on the same
   * event loop. Anything that loads a whole-registry snapshot, awaits, and then
   * saves that snapshot back would silently overwrite whatever landed in between.
   * An in-memory counter is enough to detect that (no cross-process concern) and
   * lives here because `saveRegistry` is the seam every write already funnels
   * through. Callers compare `registryEpoch(repo)` captured right after their
   * load against its value in the same synchronous block as their save.
   */
  const epochs = new Map<string, number>();

  /**
   * A pre-Phase-2 worktrees.json carries fields no git repository has any
   * other record of — `kind: "ephemeral"`, claim/dispose `state`, `owner`,
   * `disposal`, `claimedAt`, `readyStamp`, `retryFailures`. Losing it makes
   * the reconciler re-adopt every tree as `unmanaged`, so imported trees are
   * returned as-is on first read, before any git-truth reconciliation runs.
   */
  function loadRegistry(repoName: string): TreeRecord[] {
    if (hasKvValue(WORKTREE_REGISTRY_NS, repoName)) {
      const raw = getKvValue<unknown>(WORKTREE_REGISTRY_NS, repoName, []);
      return Array.isArray(raw) ? (raw as TreeRecord[]) : [];
    }

    const result = importLegacyJsonFile<TreeRecord[]>(registryPath(repoName), (json) => {
      const parsed = json as { trees?: unknown } | null;
      const trees = Array.isArray(parsed?.trees) ? (parsed.trees as TreeRecord[]) : [];
      setKvValue(WORKTREE_REGISTRY_NS, repoName, trees);
      return trees;
    }, { verifyPersisted: () => hasKvValue(WORKTREE_REGISTRY_NS, repoName) });
    return result.imported ? result.value! : [];
  }

  /** How many times this repo's registry has been saved in this process. */
  function registryEpoch(repoName: string): number {
    return epochs.get(repoName) ?? 0;
  }

  /**
   * Critical write: retries on busy (runCriticalWrite via setKvValueCritical)
   * and reports whether the write landed. The epoch bumps only on a landed
   * write... a dropped write must not advance the epoch, or a concurrent
   * reconcile pass reading the epoch afterward would wrongly believe this
   * save happened.
   */
  function saveRegistry(repoName: string, trees: TreeRecord[]): boolean {
    // Folds in (and safely imports/renames) any legacy worktrees.json first —
    // every current call site loads before saving, but nothing enforced that,
    // and a save reached without a prior load would otherwise strand an
    // unread legacy file the moment this function's own write makes the store
    // non-empty. loadRegistry() is the no-op it looks like once already
    // migrated (one indexed point lookup).
    loadRegistry(repoName);
    const ok = setKvValueCritical(WORKTREE_REGISTRY_NS, repoName, trees);
    if (ok) epochs.set(repoName, registryEpoch(repoName) + 1);
    return ok;
  }

  /** Whether this repo has a registry row at all — distinct from an empty registry. */
  function hasRegistry(repoName: string): boolean {
    return hasKvValue(WORKTREE_REGISTRY_NS, repoName);
  }

  /** Drop a whole registry row. Only ever the retired half of a pair, after its records have been merged onto the survivor. */
  function deleteRegistry(repoName: string): void {
    deleteKvValue(WORKTREE_REGISTRY_NS, repoName);
    epochs.set(repoName, registryEpoch(repoName) + 1);
  }

  return { loadRegistry, registryEpoch, saveRegistry, hasRegistry, deleteRegistry };
}

let defaultRegistry: Registry | null = null;

function getDefaultRegistry(): Registry {
  return defaultRegistry ??= createRegistry();
}

export function loadRegistry(repoName: string): TreeRecord[] {
  return getDefaultRegistry().loadRegistry(repoName);
}

export function registryEpoch(repoName: string): number {
  return getDefaultRegistry().registryEpoch(repoName);
}

export function saveRegistry(repoName: string, trees: TreeRecord[]): boolean {
  return getDefaultRegistry().saveRegistry(repoName, trees);
}

export function hasRegistry(repoName: string): boolean {
  return getDefaultRegistry().hasRegistry(repoName);
}

export function deleteRegistry(repoName: string): void {
  getDefaultRegistry().deleteRegistry(repoName);
}

export function findByPath(
  trees: TreeRecord[],
  path: string
): TreeRecord | undefined {
  return trees.find((t) => t.path === path);
}

/**
 * Reverse lookup across every repo's registry: given an absolute worktree
 * path, find which repo owns it and the tree's name. Reads the kv store
 * directly (rather than looping `loadRepoIndex()`) so this module doesn't
 * import `../repo-index.ts`, which already imports `mergeRegistries` from
 * here.
 */
export function findTreeByPath(path: string): { repoName: string; tree: string } | null {
  const byRepo = listKvValues<TreeRecord[]>(WORKTREE_REGISTRY_NS);
  for (const [repoName, trees] of Object.entries(byRepo)) {
    const hit = trees.find((t) => t.path === path);
    if (hit) return { repoName, tree: hit.name };
  }
  return null;
}

export function findByBranch(trees: TreeRecord[], branch: string): TreeRecord[] {
  return trees.filter((t) => t.branch === branch);
}

/** Parity anchor with `WORKTREE_NAME_CURSOR_NS` in `lib/repo-index.ts`, which carries it through a repo rename. */
const NAME_CURSOR_NS = "worktree-name-cursor";

/** The pool name this repo's last tree was given; `pickName` continues after it. */
export function lastPickedName(repoName: string): string | undefined {
  const name = getKvValue<unknown>(NAME_CURSOR_NS, repoName, null);
  return typeof name === "string" ? name : undefined;
}

export function rememberPickedName(repoName: string, name: string): void {
  setKvValue(NAME_CURSOR_NS, repoName, name);
}

export function usedNames(trees: TreeRecord[]): Set<string> {
  return new Set(trees.map((t) => t.name));
}

const MANAGED_KINDS: ReadonlySet<TreeKind> = new Set<TreeKind>(["main", "ephemeral", "golden"]);

/**
 * Total order for two records of the same canonical path: a managed record
 * carries claim/ready state no git repository has another copy of, so it beats
 * `unmanaged`; within one class the later `createdAt` wins; an equal or
 * unparseable stamp keeps the winner side.
 */
function heldRecordWins(held: TreeRecord, challenger: TreeRecord): boolean {
  const heldManaged = MANAGED_KINDS.has(held.kind);
  const challengerManaged = MANAGED_KINDS.has(challenger.kind);
  if (heldManaged !== challengerManaged) return heldManaged;
  return !(Date.parse(challenger.createdAt) > Date.parse(held.createdAt));
}

/**
 * Union two registries of the SAME repo by canonical path — the collapse a
 * name/identity index pair needs, where each side owns half of one on-deck
 * pool. Name collisions across the two sides are left standing: the union is
 * by path, and a record's name is only ever consulted for display and for
 * `usedNames` disambiguation, both of which tolerate a duplicate.
 */
export function mergeRegistries(winner: TreeRecord[], loser: TreeRecord[]): TreeRecord[] {
  const byPath = new Map<string, TreeRecord>();
  const order: string[] = [];
  for (const rec of [...winner, ...loser]) {
    const key = canon(rec.path);
    const held = byPath.get(key);
    if (!held) {
      byPath.set(key, rec);
      order.push(key);
      continue;
    }
    if (!heldRecordWins(held, rec)) byPath.set(key, rec);
  }
  return order.map((key) => byPath.get(key)!);
}

/**
 * Whether `git worktree prune` (repo-wide) is safe to run: a `creating` row
 * has no git worktree yet, so it never counts against readability; any other
 * row whose parent dir can't be listed right now is a transient mount blip,
 * not evidence its worktree was removed, and a prune would register that
 * removal in git.
 */
export function poolRootsReadable(trees: TreeRecord[]): boolean {
  return trees.every((t) => t.state === "creating" || existsSync(dirname(t.path)));
}
