import { Hand } from 'lucide-react';

import { Tooltip } from '@mattstack/tui-kit';
import { mrNouns, type ForgeKind } from '../../mr-ref.ts';
import {
  DEFAULT_READY,
  readyRule,
  type ReadyConfig,
  type ReadyRule,
  type ReadySignal,
} from '../../ready.ts';
import { ALL_TURN, type TurnConfig } from '../../turn.ts';
import type { ShowItem } from '../../view.ts';
import { showLabel, type ShowMenuModel } from './Controls.tsx';

/** A long enough hover that sweeping across the row doesn't flash tips. */
const TIP_DELAY_MS = 1000;

/** What each chip covers, in a person's words, in one short line. */
const READY_SIGNAL_TIP: Record<
  ReadySignal,
  (channel: string | null) => string
> = {
  label: () => 'labelled',
  slackPost: channel =>
    channel ? `posted in #${channel}` : 'posted in the team channel',
  reviewers: () => 'reviewers assigned',
  notDraft: () => 'out of draft',
};

const isSlackOnly = (ready: ReadyConfig) => {
  const rule = readyRule(ready);
  if (typeof rule === 'string') return rule === 'slackPost';
  return 'or' in rule && rule.or.length === 1 && rule.or[0] === 'slackPost';
};

/** Commas mark the top-level joins once a part is itself compound; from the
    third level down a part gets brackets. */
function rulePhrase(
  rule: ReadyRule,
  channel: string | null,
  depth: number
): string {
  if (typeof rule === 'string') return READY_SIGNAL_TIP[rule](channel);
  const [op, parts] = 'and' in rule ? ['and', rule.and] : ['or', rule.or];
  const compound = depth === 0 && parts.some(p => typeof p !== 'string');
  const joined = parts
    .map(p => rulePhrase(p, channel, depth + 1))
    .join(compound ? `, ${op} ` : ` ${op} `);
  return depth >= 2 ? `(${joined})` : joined;
}

function readyTip(ready: ReadyConfig, channel: string | null): string {
  if (ready.signals.length === 0)
    return 'Nothing counts as ready yet. Configure this behavior in settings.';
  if (isSlackOnly(ready)) return 'Posted to the team Slack channel.';
  return `Ready for review: ${rulePhrase(readyRule(ready), channel, 0)}.`;
}

export function showTip(
  item: ShowItem,
  turn: TurnConfig,
  forge: ForgeKind = 'gitlab',
  ready: ReadyConfig = DEFAULT_READY,
  channel: string | null = null
): string {
  switch (item) {
    case 'ready':
      return readyTip(ready, channel);
    case 'notPosted':
      return isSlackOnly(ready)
        ? 'Not posted to the team Slack channel.'
        : 'Not ready for review yet.';
    case 'authorTurn':
      return turn.author.length === 0
        ? 'Nothing counts as the author’s move yet. Configure this behavior in settings.'
        : `${mrNouns(forge)} waiting on the author to act. Configure this behavior in settings.`;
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
  const turn = show.turn ?? ALL_TURN;
  return (
    <div className="tui-show">
      <div
        className="tui-show-chips"
        role="group"
        aria-label="show on the board"
      >
        {show.offered.map(item => {
          const on = !show.off.includes(item);
          const tip = showTip(item, turn, show.forge, show.ready, show.channel);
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
