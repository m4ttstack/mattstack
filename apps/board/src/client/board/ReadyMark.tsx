import { Hand } from 'lucide-react';

import { Tooltip } from '@mattstack/tui-kit';
import { codeOf, type RowCode } from '../../code/types.ts';

/** Line 0's ready flag, leading the header's flags: a raised hand and
    "ready" in the accent blue, so it reads as waiting for reviewers rather
    than as an approval. */
export function ReadyMark({ mr }: { mr: { code?: RowCode } }) {
  const reason = codeOf(mr).ready;
  if (reason === null) return null;
  const tip = `ready for review: ${reason}`;
  return (
    <Tooltip tip={tip}>
      <span className="tui-flag" data-flag="ready" title="" aria-label={tip}>
        <Hand size={12} aria-hidden />
        ready
      </span>
    </Tooltip>
  );
}
