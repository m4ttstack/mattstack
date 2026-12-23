import { latchKindOf, type Discussion } from '../packages/rt-client/src/index.ts';

const BOT_USERNAME = [/^(project|group)_\d+_bot/i, /^ghost$/i, /[-_]bot$/i, /\[bot\]$/i];

export function isBotUsername(username: string): boolean {
  return BOT_USERNAME.some(re => re.test(username));
}

export function filterHumanThreads(discussions: Discussion[]): {
  discussions: Discussion[];
  dropped: { resolved: number; system: number; bot: number; latch: number };
} {
  const dropped = { resolved: 0, system: 0, bot: 0, latch: 0 };
  const kept: Discussion[] = [];
  for (const d of discussions) {
    const first = d.notes[0];
    if (d.resolved === true) dropped.resolved++;
    else if (first && latchKindOf(first.body ?? '') !== null) dropped.latch++;
    else if (!first || first.system) dropped.system++;
    else if (isBotUsername(first.author.username)) dropped.bot++;
    else kept.push({ ...d, notes: d.notes.filter(n => !n.system) });
  }
  return { discussions: kept, dropped };
}
