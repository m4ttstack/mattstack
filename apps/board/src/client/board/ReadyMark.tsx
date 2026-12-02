import { Hand } from 'lucide-react';

import { Tooltip } from '@mattstack/tui-kit';
import { readyMatches } from '../../code/legacy.ts';
import { readySignal, type ReadyConfig, type ReadyRow } from '../../ready.ts';

export { readyMatches };

/** Line 0's ready flag, leading the header's flags: a raised hand and
    "ready" in the accent blue, so it reads as waiting for reviewers rather
    than as an approval. */
export function ReadyMark({
  mr,
  ready,
}: {
  mr: ReadyRow;
  ready?: ReadyConfig;
}) {
  if (!ready || readySignal(mr, ready) === null) return null;
  const tip = `ready for review: ${readyMatches(mr, ready).join(', ')}`;
  return (
    <Tooltip tip={tip}>
      <span className="tui-flag" data-flag="ready" title="" aria-label={tip}>
        <Hand size={12} aria-hidden />
        ready
      </span>
    </Tooltip>
  );
}
