/** Why a run of commits folds: they only moved version stamps, or they are
    the daemon's automatic snapshots of the org copy. */
export type FoldReason = 'version' | 'snapshot';

export type HistoryRow<C> =
  | { kind: 'commit'; commit: C }
  | { kind: 'fold'; reason: FoldReason; commits: C[] };

/** The subjects rt's home snapshot writes: `snapshot: …`, and
    `snapshot (manual): …` or `snapshot (janitor): …`. */
const SNAPSHOT = /^snapshot(?: \([a-z]+\))?: /;

export const isSnapshot = (subject: string) => SNAPSHOT.test(subject);

/** Each run of two or more consecutive commits with the same fold reason
    becomes one fold, in log order; every other commit stays its own row. */
export function foldRuns<C extends { sha: string; fold: FoldReason | null }>(
  commits: C[]
): HistoryRow<C>[] {
  const rows: HistoryRow<C>[] = [];
  let run: C[] = [];
  const flush = () => {
    const reason = run[0]?.fold;
    if (run.length > 1 && reason)
      rows.push({ kind: 'fold', reason, commits: run });
    else if (run.length === 1) rows.push({ kind: 'commit', commit: run[0]! });
    run = [];
  };
  for (const commit of commits) {
    if (run.length > 0 && commit.fold !== run[0]!.fold) flush();
    if (commit.fold) {
      run.push(commit);
      continue;
    }
    rows.push({ kind: 'commit', commit });
  }
  flush();
  return rows;
}
