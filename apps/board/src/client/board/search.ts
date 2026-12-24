import { mrRef } from '../../mr-ref.ts';
import { extractTicketId, linearIssueId } from '../../ticket.ts';
import type { BoardMRWithReview as Row } from '../types.ts';
import { rowTitle } from './format.ts';

interface TicketMatch {
  title: string;
  term: string;
}
export interface RowMatch {
  title: string;
  terms: string[];
  reference: string[];
  ticket: string[];
  explanation?: TicketMatch;
}
export interface SearchResult {
  rows: Row[];
  elsewhere: Row[];
  matches: Map<Row, RowMatch>;
}

function ticketOf(row: Row) {
  return extractTicketId(row.sourceBranch, row.title);
}

// Rebuild from the current rows, so replacing one member's data can both
// supply and withdraw a title. A conflict stays ambiguous for this pass.
function sharedTitles(rows: Row[]) {
  const titles = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.ticketTitle || !row.repositoryId) continue;
    const id = ticketOf(row);
    if (!id) continue;
    const key = row.repositoryId + '/' + id;
    const prior = titles.get(key);
    titles.set(
      key,
      prior === undefined || prior === row.ticketTitle ? row.ticketTitle : null
    );
  }
  return titles;
}

function canonicalLink(value: string) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return;
    const path = url.pathname
      .replace(/\/+$/, '')
      .replace(/(\/-\/merge_requests\/\d+)\/(?:diffs|commits|pipelines)$/, '$1')
      .replace(/(\/pull\/\d+)\/(?:files|changes|commits|checks)$/, '$1');
    return url.origin + path;
  } catch {
    return;
  }
}

// Keep the displayed spelling of ID matches, including separators omitted
// from the query. Titles can match anywhere, IDs only at a valid prefix.
function idPrefix(key: string, term: string): string | undefined {
  if (/^\d+$/.test(term)) {
    return key.split('-')[1]?.startsWith(term) ? term : undefined;
  }
  if (key.startsWith(term)) return term;
  if (key.replace('-', '').startsWith(term))
    return key.slice(0, term.length + 1);
}

function matchesRow(
  query: string,
  all: Row[],
  matches: SearchResult['matches']
): (row: Row) => boolean {
  const link = /^https?:\/\//i.test(query) && !/\s/.test(query);
  const issue = link ? linearIssueId(query) : undefined;
  const url = link && !issue ? canonicalLink(query) : undefined;
  const terms = link ? [] : [...new Set(query.toLowerCase().split(/\s+/))];
  const shared = link ? undefined : sharedTitles(all);
  return row => {
    const id = ticketOf(row);
    const ref = mrRef(row);
    const match: RowMatch = {
      title: rowTitle(row.title, id),
      terms: [],
      reference: [],
      ticket: [],
    };
    if (link) {
      if (issue) {
        if (issue !== id) return false;
        match.ticket.push(issue.toLowerCase());
      } else {
        if (!url || !row.webUrl || canonicalLink(row.webUrl) !== url)
          return false;
        match.reference.push(ref);
      }
    }
    const key = id?.toLowerCase() ?? '';
    const mrTitle = row.title.toLowerCase();
    const ticket =
      row.ticketTitle ??
      (id && row.repositoryId
        ? shared?.get(row.repositoryId + '/' + id)
        : undefined);
    for (const term of terms) {
      if (/^[!#]\d+$/.test(term)) {
        if (ref !== term) return false;
        match.reference.push(term);
        continue;
      }
      const number = /^\d+$/.test(term) && String(row.iid).startsWith(term);
      const prefix = idPrefix(key, term);
      if (number) match.reference.push(term);
      if (prefix) match.ticket.push(prefix);
      match.terms.push(term);
      if (number || prefix) continue;
      if (mrTitle.includes(term)) {
        // A stripped draft or ticket prefix can itself be the only hit.
        if (!match.title.toLowerCase().includes(term)) match.title = row.title;
        continue;
      }
      if (!ticket?.toLowerCase().includes(term)) return false;
      match.explanation ??= { title: ticket, term };
    }
    matches.set(row, match);
    return true;
  };
}

export function searchRows(
  all: Row[],
  inView: Row[],
  query: string
): SearchResult {
  const matches = new Map<Row, RowMatch>();
  const text = query.trim();
  if (!text) return { rows: inView, elsewhere: [], matches };
  const matchesQuery = matchesRow(text, all, matches);
  const seen = new Set<string>();
  const uniqueMatch = (row: Row) => {
    if (row.webUrl) {
      if (seen.has(row.webUrl)) return false;
      seen.add(row.webUrl);
    }
    return matchesQuery(row);
  };
  // Preserve the original objects: stack nesting and the decision queue
  // both compare row identity. Only linked MRs can be opened elsewhere.
  const rows = inView.filter(uniqueMatch);
  const elsewhere = all.filter(row => row.webUrl && uniqueMatch(row));
  return { rows, elsewhere, matches };
}
