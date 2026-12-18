/**
 * What keeps failing in a repo's worktree pool, kept so a person hears about
 * it once and `rt worktree triage` can say why. The retry backoff lives with
 * freshen and replenish; this only counts and remembers. It is stored, not
 * held in memory, so a daemon restart neither forgets a failing pool nor
 * warns about it twice. Nothing here may throw into its callers: the pool's
 * own bookkeeping matters more than this record of it.
 */

import { getKvValue, setKvValueCritical } from "../state/index.ts";
import { warn } from "../ui/warn.ts";
import { loadRegistry } from "./registry.ts";

const NS = "worktree-pool-health";
export const POOL_WARN_AFTER = 3;
const REASON_MAX = 160;

export const CREATE_SUBJECT = "create";
export const GOLDEN_SUBJECT = "create:golden";
const TREE_PREFIX = "tree:";
export const treeSubject = (name: string): string => `${TREE_PREFIX}${name}`;

interface Failure { failures: number; reason: string; since: string; warned?: boolean }
type Failures = Record<string, Failure>;

export interface PoolProblem {
  repo: string;
  /** The tree that cannot refresh; null when the problem is building one. */
  tree: string | null;
  building: "member" | "golden" | null;
  failures: number;
  reason: string;
  since: string;
}

export interface PoolWarning { title: string; message: string }

const OFFLINE =
  /could not resolve host|temporary failure in name resolution|network is unreachable|no route to host|couldn't connect to server|connection timed out/i;

/** The one line of git's or a step's output that says what went wrong. */
export function failureLine(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("hint:"));
  const line = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines.at(-1) ?? "";
  return line.replace(/^(fatal|error):\s*/i, "");
}

/**
 * A setup step is team-written and may print or take a credential, so a
 * reason is redacted and capped before it is saved; it still never goes
 * into a notification, only into triage on this Mac.
 */
export function redactReason(text: string): string {
  const redacted = text
    .replace(/(\w+:\/\/)[^\s/@]+@/g, "$1***@")
    .replace(/\b(token|secret|password|passwd|pwd|api[_-]?key|auth(?:orization)?|bearer|credentials?)(["']?\s*[:=]\s*|\s+)["']?(?:(?:bearer|basic)\s+)?[^\s"',;]+/gi, "$1$2***")
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk-|AKIA)[A-Za-z0-9_\-]{8,}/g, "***")
    // A long run with a digit in it reads as a key; a path's slashes end a run.
    .replace(/(?=[A-Za-z+_\-]*\d)[A-Za-z0-9+_\-]{32,}={0,2}/g, "***");
  return redacted.length > REASON_MAX ? `${redacted.slice(0, REASON_MAX - 3)}...` : redacted;
}

/** A dropped write would repeat a warning or carry an old count into the next run of failures. */
function write(repo: string, all: Failures): void {
  if (!setKvValueCritical(NS, repo, all)) warn("pool-health", `could not save worktree pool failures for ${repo}`);
}

function guarded<T>(what: string, fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    warn("pool-health", `${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    return fallback;
  }
}

function read(repo: string): Failures {
  const raw = getKvValue<unknown>(NS, repo, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Failures) : {};
}

/**
 * Count one failure. `output` is what git or the step printed; a Mac that is
 * offline is not a broken pool, so that failure is not counted.
 */
/**
 * A setup step's command is team-written and may carry a credential in its
 * arguments, so a reason names only the program it ran.
 */
export function stepLabel(run: string): string {
  const program = run.trim().split(/\s+/).find((t) => !/^\w+=/.test(t)) ?? "";
  return `"${program.split("/").pop() || "?"}"`;
}

/** `network`: the failure was a fetch, so an offline Mac's failures are not counted. */
export function recordPoolFailure(repo: string, subject: string, what: string, output = "", opts: { network?: boolean } = {}): void {
  guarded("recording a pool failure", undefined, () => recordFailure(repo, subject, what, output, opts.network === true));
}

function recordFailure(repo: string, subject: string, what: string, output: string, network: boolean): void {
  if (network && OFFLINE.test(output)) return;
  const all = read(repo);
  const prior = all[subject];
  const detail = failureLine(output);
  all[subject] = {
    failures: (prior?.failures ?? 0) + 1,
    reason: redactReason(detail ? `${what}: ${detail}` : what),
    since: prior?.since ?? new Date().toISOString(),
    ...(prior?.warned ? { warned: true } : {}),
  };
  write(repo, all);
}

export function clearPoolFailure(repo: string, subject: string): void {
  guarded("clearing a pool failure", undefined, () => {
    const all = read(repo);
    if (!(subject in all)) return;
    delete all[subject];
    write(repo, all);
  });
}

/**
 * A new tree may take a name an old one used, so its record is cleared when
 * the build first claims the name, before the tree can go on deck.
 */
export function clearBeforeBuild(repo: string, tree: string): void {
  clearPoolFailure(repo, treeSubject(tree));
}

/** A finished build proves this kind of build works again. */
export function clearAfterBuild(repo: string, golden: boolean): void {
  clearPoolFailure(repo, golden ? GOLDEN_SUBJECT : CREATE_SUBJECT);
}

/** A tree that was claimed or disposed is no longer the pool's problem. */
function dropGoneTrees(repo: string): Failures {
  const all = read(repo);
  const pooled = new Set(
    loadRegistry(repo).filter((t) => t.kind === "main" || t.state === "on-deck").map((t) => treeSubject(t.name)),
  );
  const gone = Object.keys(all).filter((s) => s.startsWith(TREE_PREFIX) && !pooled.has(s));
  if (gone.length === 0) return all;
  for (const s of gone) delete all[s];
  write(repo, all);
  return all;
}

function problem(repo: string, subject: string, f: Failure): PoolProblem {
  return {
    repo,
    tree: subject.startsWith(TREE_PREFIX) ? subject.slice(TREE_PREFIX.length) : null,
    building: subject === CREATE_SUBJECT ? "member" : subject === GOLDEN_SUBJECT ? "golden" : null,
    failures: f.failures,
    reason: f.reason,
    since: f.since,
  };
}

export function poolProblems(repo: string): PoolProblem[] {
  return guarded("reading pool failures", [], () =>
    Object.entries(dropGoneTrees(repo))
      .filter(([, f]) => f.failures >= POOL_WARN_AFTER)
      .map(([subject, f]) => problem(repo, subject, f)));
}

function joinNames(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const SEE_WHY = "Run rt worktree triage to see why.";

/**
 * The warnings this repo owes a person now, each given out once until its
 * subject works again. Trees that cross the line together share one warning:
 * they nearly always fail for the same reason.
 */
export function takePoolWarnings(repo: string, label: string): PoolWarning[] {
  return guarded("taking pool warnings", [], () => takeWarnings(repo, label));
}

function takeWarnings(repo: string, label: string): PoolWarning[] {
  const all = dropGoneTrees(repo);
  const due = Object.entries(all).filter(([, f]) => f.failures >= POOL_WARN_AFTER && !f.warned);
  if (due.length === 0) return [];
  for (const [, f] of due) f.warned = true;
  write(repo, all);

  const problems = due.map(([subject, f]) => problem(repo, subject, f));
  const out: PoolWarning[] = [];
  const trees = problems.filter((p) => p.tree !== null);
  if (trees.length === 1) {
    out.push({ title: `${label}: ${trees[0]!.tree} can't refresh`, message: `${trees[0]!.failures} tries failed. ${SEE_WHY}` });
  } else if (trees.length > 1) {
    out.push({
      title: `${label}: ${joinNames(trees.map((p) => p.tree!))} can't refresh`,
      message: `At least ${Math.min(...trees.map((p) => p.failures))} tries failed for each. ${SEE_WHY}`,
    });
  }
  for (const p of problems) {
    if (!p.building) continue;
    out.push({
      title: p.building === "member" ? `${label}: can't build new worktrees` : `${label}: can't build golden, the copy new worktrees start from`,
      message: `${p.failures} tries failed. ${SEE_WHY}`,
    });
  }
  return out;
}
