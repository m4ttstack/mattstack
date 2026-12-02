import { Hand } from 'lucide-react';

import { Tooltip } from '@mattstack/tui-kit';
import { mrNouns, type ForgeKind } from '../../mr-ref.ts';
import type { ShowItem } from '../../view.ts';
import { showLabel, type ShowMenuModel } from './Controls.tsx';

/** A long enough hover that sweeping across the row doesn't flash tips. */
const TIP_DELAY_MS = 1000;

/** What each chip covers, in a person's words, in one short line. Ready and
    Waiting on author name the team's check, since team code decides them. */
export function showTip(item: ShowItem, forge: ForgeKind = 'gitlab'): string {
  switch (item) {
    case 'ready':
      return "Rows your team's ready check marks ready.";
    case 'notPosted':
      return "Rows your team's ready check does not mark ready yet.";
    case 'authorTurn':
      return "Rows where your team's turn check says the author moves next.";
    case 'myDrafts':
      return `Show or hide your own draft ${mrNouns(forge)}. Other users’ drafts are never shown.`;
    case 'mine':
      return `Show or hide your own ${mrNouns(forge)}, to see only your teammates’ work.`;
  }
}

/** The Show picker: one checkbox chip per offered item, always in view, so
    what the board shows and how much each choice covers read without
    opening anything. */
export function ShowChips({ show }: { show: ShowMenuModel }) {
  return (
    <div className="tui-show">
      <div
        className="tui-show-chips"
        role="group"
        aria-label="show on the board"
      >
        {show.offered.map(item => {
          const on = !show.off.includes(item);
          const tip = showTip(item, show.forge);
          return (
            <Tooltip key={item} tip={tip} delay={TIP_DELAY_MS}>
              <label
                className="tui-show-chip"
                data-on={on || undefined}
                data-empty={show.counts[item] === 0 || undefined}
                aria-description={tip}
              >
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => show.toggle(item)}
                />
                {item === 'ready' && (
                  <span className="tui-show-chip-icon" aria-hidden="true">
                    <Hand size={14} strokeWidth={2.25} aria-hidden />
                  </span>
                )}
                <span className="tui-show-chip-label">
                  {showLabel(item, show.channel, show.prs, show.forge)}
                </span>
                <span className="tui-show-chip-count">{show.counts[item]}</span>
              </label>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}
