import { mrRef } from '../../mr-ref.ts';
import { extractTicketId, linearIssueId } from '../../ticket.ts';
import type { BoardMRWithReview as Row } from '../types.ts';

export interface TicketMatch {
  title: string;
  term: string;
}
export interface SearchResult {
  rows: Row[];
  elsewhere: Row[];
  explanations: Map<Row, TicketMatch>;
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
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch {
    return;
  }
}

function matchesRow(
  query: string,
  all: Row[],
  explanations: SearchResult['explanations']
): (row: Row) => boolean {
  if (/^https?:\/\//i.test(query) && !/\s/.test(query)) {
    const issue = linearIssueId(query);
    if (issue) return row => ticketOf(row) === issue;
    const url = canonicalLink(query);
    return row => !!url && !!row.webUrl && canonicalLink(row.webUrl) === url;
  }
  const terms = query.toLowerCase().split(/\s+/);
  const shared = sharedTitles(all);
  return row => {
    const id = ticketOf(row);
    const key = id?.toLowerCase() ?? '';
    const mrTitle = row.title.toLowerCase();
    const ticket =
      row.ticketTitle ??
      (id && row.repositoryId
        ? shared.get(row.repositoryId + '/' + id)
        : undefined);
    let reason: string | undefined;
    for (const term of terms) {
      if (/^[!#]\d+$/.test(term)) {
        if (mrRef(row) !== term) return false;
        continue;
      }
      if (mrTitle.includes(term)) continue;
      if (/^\d+$/.test(term)) {
        if (
          String(row.iid).startsWith(term) ||
          key.split('-')[1]?.startsWith(term)
        )
          continue;
      } else if (key.startsWith(term) || key.replace('-', '').startsWith(term))
        continue;
      if (!ticket?.toLowerCase().includes(term)) return false;
      reason ??= term;
    }
    if (reason && ticket)
      explanations.set(row, { title: ticket, term: reason });
    return true;
  };
}

export function searchRows(
  all: Row[],
  inView: Row[],
  query: string
): SearchResult {
  const explanations = new Map<Row, TicketMatch>();
  const text = query.trim();
  if (!text) return { rows: inView, elsewhere: [], explanations };
  const matches = matchesRow(text, all, explanations);
  const seen = new Set<string>();
  const uniqueMatch = (row: Row) => {
    if (row.webUrl) {
      if (seen.has(row.webUrl)) return false;
      seen.add(row.webUrl);
    }
    return matches(row);
  };
  // Preserve the original objects: stack nesting and the decision queue
  // both compare row identity. Only linked MRs can be opened elsewhere.
  const rows = inView.filter(uniqueMatch);
  const elsewhere = all.filter(row => row.webUrl && uniqueMatch(row));
  return { rows, elsewhere, explanations };
}
