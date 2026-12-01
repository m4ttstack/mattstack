import { Hand } from 'lucide-react';

import { Tooltip } from '@mattstack/tui-kit';
import {
  readySignal,
  type ReadyConfig,
  type ReadyRow,
  type ReadySignal,
} from '../../ready.ts';

const SIGNAL_WORDS: Record<ReadySignal, string> = {
  label: 'label',
  slackPost: 'posted in Slack',
  reviewers: 'reviewers assigned',
  notDraft: 'out of draft',
};

/** Every ready signal this row shows, in the team's order, each worded for
    the marker's tooltip; a label signal names the labels that matched. */
export function readyMatches(mr: ReadyRow, cfg: ReadyConfig): string[] {
  return cfg.signals
    .filter(s => readySignal(mr, { ...cfg, signals: [s], rule: s }) !== null)
    .map(s => {
      if (s !== 'label') return SIGNAL_WORDS[s];
      const wanted = new Set(cfg.labels.map(l => l.toLowerCase()));
      const names = (mr.labels ?? []).filter(l => wanted.has(l.toLowerCase()));
      return `${names.join(', ')} label`;
    });
}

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
