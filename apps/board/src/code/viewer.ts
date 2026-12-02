import { activeTeam, codeWriteRefusal } from '@mattstack/rt-client';
import type { CodeWarning } from './runner.ts';

/** The warnings this board's person can act on: an owner sees every one. */
export function visibleWarnings(
  warnings: CodeWarning[],
  owner: boolean
): CodeWarning[] {
  return owner ? warnings : warnings.filter(w => !w.ownersOnly);
}

/** Whether this Mac may write the active team's code: a pause on shared
    writes still counts, since an owner can act once it lifts. */
export function teamCodeOwner(): boolean {
  const { team } = activeTeam();
  if (!team) return false;
  try {
    const refusal = codeWriteRefusal('board.code.ready', team);
    return refusal === null || refusal.kind === 'paused';
  } catch {
    return false;
  }
}
