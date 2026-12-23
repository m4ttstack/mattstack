import { useId, useRef, useState } from 'react';
import { X } from 'lucide-react';

import { TextField } from '@mattstack/tui-kit';
import { mrNouns, mrRef, type ForgeKind } from '../../mr-ref.ts';
import { extractTicketId } from '../../ticket.ts';
import { projectKeyOf } from '../../triage/stack.ts';
import { highlight, TicketMatchLine } from './highlight.tsx';
import { SearchIcon } from './icons.tsx';
import { useBoardKey } from './queue-key.ts';
import type { SearchResult } from './search.ts';

function Elsewhere({ result }: { result: SearchResult }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <>
      <button
        type="button"
        className="tui-search-more"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        {result.elsewhere.length} more elsewhere
      </button>
      {open && (
        <ul id={id} className="tui-search-elsewhere">
          {result.elsewhere.map(row => {
            const url = row.webUrl!;
            const match = result.matches.get(row)!;
            const ticket = extractTicketId(row.sourceBranch, row.title);
            const inTitle =
              ticket &&
              row.title
                .toUpperCase()
                .match(/\b[A-Z]+-\d+\b/g)
                ?.includes(ticket);
            return (
              <li key={url}>
                <a href={url} target="_blank" rel="noopener noreferrer">
                  <span>
                    @{row.author.username} ·{' '}
                    {projectKeyOf(url).replace(/^\//, '')}{' '}
                    {highlight(mrRef(row), match.reference, {
                      prefixOnly: true,
                    })}
                    {ticket &&
                      !inTitle &&
                      (match.ticket.length > 0 || match.explanation) && (
                        <>
                          {' '}
                          ·{' '}
                          {highlight(ticket, match.ticket, {
                            prefixOnly: true,
                          })}
                        </>
                      )}
                  </span>{' '}
                  {highlight(
                    row.title,
                    inTitle ? [...match.terms, ...match.ticket] : match.terms
                  )}
                  <TicketMatchLine match={match} />
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

export function BoardSearch({
  query,
  onChange,
  result,
  total,
  scopeKey,
  forge,
}: {
  query: string;
  onChange: (query: string) => void;
  result: SearchResult;
  total: number;
  scopeKey: string;
  forge: ForgeKind;
}) {
  const input = useRef<HTMLInputElement>(null);
  const label = `Search ${mrNouns(forge)} and tickets`;
  useBoardKey('/', () => {
    input.current?.focus();
    input.current?.select();
  });
  return (
    <div className="tui-board-search">
      <div className="tui-search-field">
        <SearchIcon />
        <TextField
          inputRef={input}
          role="searchbox"
          aria-label={label}
          placeholder={label}
          aria-keyshortcuts="/"
          value={query}
          autoComplete="off"
          spellCheck={false}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing || e.key !== 'Escape') return;
            e.preventDefault();
            if (query) onChange('');
            else e.currentTarget.blur();
          }}
        />
        {query ? (
          <button
            type="button"
            className="tui-search-clear"
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              onChange('');
              input.current?.focus();
            }}
          >
            <X size={15} strokeWidth={2.25} aria-hidden />
          </button>
        ) : (
          <kbd aria-hidden="true">/</kbd>
        )}
      </div>
      <span role="status" aria-live="polite">
        {query.trim() && `${result.rows.length} of ${total}`}
      </span>
      {result.elsewhere.length > 0 && (
        <Elsewhere key={JSON.stringify([scopeKey, query])} result={result} />
      )}
    </div>
  );
}
