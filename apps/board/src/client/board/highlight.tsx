import type { ReactNode } from 'react';

import { LinearLogo } from './icons.tsx';
import type { RowMatch } from './search.ts';

interface Hit {
  start: number;
  end: number;
}

// Case folding can expand a character (for example İ). Keep offsets into
// the original text so that highlighting never changes the displayed label.
function originalOffsets(text: string) {
  const offsets: Hit[] = [];
  let i = 0;
  for (const char of text) {
    const span = { start: i, end: i + char.length };
    for (let j = 0; j < char.toLowerCase().length; j++) offsets.push(span);
    i += char.length;
  }
  return offsets;
}

function ranges(text: string, terms: string[], prefixOnly: boolean) {
  const lower = text.toLowerCase();
  const offsets = lower.length === text.length ? null : originalOffsets(text);
  const hits: Hit[] = [];
  for (const term of terms) {
    if (!term) continue;
    for (
      let i = lower.indexOf(term);
      i !== -1;
      i = lower.indexOf(term, i + 1)
    ) {
      const start = offsets?.[i]?.start ?? i;
      const last = i + term.length - 1;
      const end = offsets?.[last]?.end ?? last + 1;
      hits.push({ start, end });
      if (prefixOnly) break;
    }
  }
  hits.sort((a, b) => a.start - b.start);
  const merged: Hit[] = [];
  for (const hit of hits) {
    const prev = merged.at(-1);
    if (prev && hit.start < prev.end) prev.end = Math.max(prev.end, hit.end);
    else merged.push(hit);
  }
  return merged;
}

// Render literal text nodes, including for user-supplied punctuation and markup.
// In a clipped title keep the term that explains the match between two flexible ends.
export function highlight(
  text: string,
  terms?: string[],
  {
    focus,
    prefixOnly = false,
  }: { focus?: string | true; prefixOnly?: boolean } = {}
): ReactNode {
  if (!terms?.length) return text;
  const hits = ranges(text, terms, prefixOnly);
  if (!hits.length) return text;
  const pieces: ReactNode[] = [];
  let from = 0;
  for (const { start, end } of hits) {
    pieces.push(
      text.slice(from, start),
      <mark key={start} className="tui-search-hit">
        {text.slice(start, end)}
      </mark>
    );
    from = end;
  }
  pieces.push(text.slice(from));
  if (!focus) return pieces;
  const index =
    focus === true
      ? 0
      : hits.findIndex(({ start, end }) =>
          text.slice(start, end).toLowerCase().includes(focus)
        );
  const center = 2 * Math.max(0, index) + 1;
  // A flex item collapses leading and trailing spaces. Keep the original
  // word boundaries with the match, outside the colored mark, so that
  // clipping either side cannot join words or add space to a substring.
  const before = pieces[center - 1] as string;
  const after = pieces[center + 1] as string;
  const left = before.match(/[^\S\r\n\f]$/)?.[0];
  const right = after.match(/^[^\S\r\n\f]/)?.[0];
  if (left) pieces[center - 1] = before.slice(0, -1);
  if (right) pieces[center + 1] = after.slice(1);
  return (
    <span className="tui-hit-context" title={text}>
      <span>
        <bdi>{pieces.slice(0, center)}</bdi>
      </span>
      <span>
        {left}
        {pieces[center]}
        {right}
      </span>
      <span>{pieces.slice(center + 1)}</span>
    </span>
  );
}

export function TicketMatchLine({ match }: { match: RowMatch }) {
  if (!match.explanation) return null;
  const { title, term } = match.explanation;
  return (
    <span className="tui-ticket-match">
      <span
        role="img"
        aria-label="Linear ticket"
        title="Unverified ticket title from a bot comment"
      >
        <LinearLogo />
      </span>
      {highlight(title, match.terms, { focus: term })}
    </span>
  );
}
