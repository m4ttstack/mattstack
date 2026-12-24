import { useId, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  GitPullRequest,
  X,
} from 'lucide-react';

import { TextField } from '@mattstack/tui-kit';
import { mrNouns, mrRef, type ForgeKind } from '../../mr-ref.ts';
import { extractTicketId } from '../../ticket.ts';
import { projectKeyOf } from '../../triage/stack.ts';
import { highlight, TicketMatchLine } from './highlight.tsx';
import { LinearLogo, SearchIcon } from './icons.tsx';
import { useBoardKey } from './queue-key.ts';
import type { SearchResult } from './search.ts';

export function OutsideMatches({
  result,
  query,
}: {
  result: SearchResult;
  query: string;
}) {
  const count = result.elsewhere.length;
  const [open, setOpen] = useState(false);
  const id = useId();
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <section className="tui-search-outside">
      <button
        type="button"
        className="tui-search-more"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <SearchIcon />
        <span>
          {count} {count === 1 ? 'match' : 'matches'} outside this view
        </span>
        <bdi className="tui-search-query" title={query}>
          {query}
        </bdi>
        <Chevron size={17} aria-hidden />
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
                  <GitPullRequest size={16} aria-hidden />
                  <span className="tui-search-result">
                    <span className="tui-search-title">
                      {highlight(
                        row.title,
                        inTitle
                          ? [...match.terms, ...match.ticket]
                          : match.terms
                      )}
                    </span>
                    <TicketMatchLine match={match} />
                    <span className="tui-search-facts">
                      <span>
                        {highlight(mrRef(row), match.reference, {
                          prefixOnly: true,
                        })}
                      </span>
                      {ticket && !inTitle && (
                        <span>
                          {!match.explanation && <LinearLogo />}
                          {highlight(ticket, match.ticket, {
                            prefixOnly: true,
                          })}
                        </span>
                      )}
                      <span>@{row.author.username}</span>
                      <span>{projectKeyOf(url).replace(/^\//, '')}</span>
                    </span>
                  </span>
                  <ArrowUpRight size={17} aria-hidden />
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function BoardSearch({
  query,
  onChange,
  count,
  total,
  forge,
}: {
  query: string;
  onChange: (query: string) => void;
  count: number;
  total: number;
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
        <span role="status" aria-live="polite">
          {query.trim() && `${count} of ${total}`}
        </span>
      </div>
    </div>
  );
}
