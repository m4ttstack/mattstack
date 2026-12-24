import { expect, test } from 'bun:test';

import type { BoardMRWithReview } from '../../types.ts';
import { searchRows } from '../search.ts';

function mr(
  iid: number,
  overrides: Partial<BoardMRWithReview> = {}
): BoardMRWithReview {
  return {
    iid,
    title: 'Retry failed callbacks',
    ticketTitle: 'Recover expired sessions',
    sourceBranch: 'feature/DEMO-42-fix',
    webUrl: 'https://gitlab.example.com/demo/web/-/merge_requests/' + iid,
    repositoryId: 'gitlab:1',
    ...overrides,
  } as BoardMRWithReview;
}

const a = mr(187);
const other = mr(187, {
  repositoryId: 'github:2',
  webUrl: 'https://github.com/demo/api/pull/187',
  provider: 'github',
  ticketTitle: undefined,
});

test('all words must match one row, with the missing reason shown only for a ticket-title hit', () => {
  for (const term of [
    'RETRY',
    'CALLBACK',
    'demo',
    'demo42',
    'dEmO-4',
    '42',
    '18',
    '!187',
    '  187   retry ',
    'demo-42 retry',
  ]) {
    const result = searchRows([a], [a], term);
    expect(result.rows).toEqual([a]);
    expect(result.matches.get(a)?.explanation).toBeUndefined();
  }
  const match = searchRows(
    [a, other],
    [a, other],
    '  EXPIRED  retry sessions '
  );
  expect(match.rows).toEqual([a]);
  expect(match.rows[0]).toBe(a);
  expect(match.matches.get(a)?.explanation).toEqual({
    title: 'Recover expired sessions',
    term: 'expired',
  });
  for (const miss of [
    'expired unknown',
    '#187',
    '!18',
    '!1870',
    '.*',
    '2',
    '87',
    'https://[',
  ]) {
    expect(searchRows([a], [a], miss).rows).toEqual([]);
  }
  const plain = mr(7, {
    title: 'Fix OAuth2 [401] retry',
    sourceBranch: 'fix',
    ticketTitle: undefined,
  });
  expect(searchRows([plain], [plain], 'oauth2 [401]').rows).toEqual([plain]);
});

test('blank queries preserve the input and matches elsewhere never duplicate visible links', () => {
  const view = [other, a];
  const blank = searchRows([a, other], view, '   ');
  expect(blank.rows).toBe(view);
  expect(blank.elsewhere).toEqual([]);
  const second = mr(187, {
    repositoryId: 'gitlab:3',
    webUrl: 'https://gitlab.example.com/demo/api/-/merge_requests/187',
  });
  const result = searchRows([a, other, second, { ...a }, second], [a], '!187');
  expect(result.rows).toEqual([a]);
  expect(result.elsewhere).toEqual([second]);
  expect(searchRows([a, other], view, '187').rows).toEqual(view);
});

test('whole URLs distinguish projects, forge references and complete issue IDs', () => {
  for (const suffix of ['/unknown', '/diffs/188', '0/diffs', '/files'])
    expect(searchRows([a], [a], a.webUrl + suffix).rows).toEqual([]);
  const longer = mr(188, { sourceBranch: 'demo-420' });
  const all = [a, other, longer];
  for (const query of [
    a.webUrl + '/?view=diff#note_1',
    a.webUrl + '#note_42',
    a.webUrl + '/diffs?view=parallel',
    a.webUrl + '/commits/',
    a.webUrl + '/pipelines',
  ])
    expect(searchRows(all, all, query).rows).toEqual([a]);
  for (const query of [
    other.webUrl + '?query=hey',
    other.webUrl + '/files#diff-7',
    other.webUrl + '/changes#diff-7',
    other.webUrl + '/commits',
    other.webUrl + '/checks',
    '#187',
  ])
    expect(searchRows(all, all, query).rows).toEqual([other]);
  for (const query of [
    'https://linear.app/demo/issue/DEMO-42/slug',
    'https://linear.app/issue/demo-42',
  ])
    expect(searchRows(all, all, query).rows).toEqual([a, other]);
  expect(
    searchRows(all, all, 'https://example.com/issue/DEMO-42').rows
  ).toEqual([]);
});

test('reuse requires agreement in the same repository and only lasts while the source is loaded', () => {
  const b = mr(2, { ticketTitle: undefined });
  const conflict = mr(3, { ticketTitle: 'Something else' });
  const hits = (all: BoardMRWithReview[]) =>
    searchRows(all, all, 'expired').rows;
  expect(hits([a, b, other])).toEqual([a, b]);
  expect(hits([b, other])).toEqual([]);
  expect(hits([a, b, conflict])).toEqual([a]);
  const noRepo = { ...a, repositoryId: '' };
  expect(hits([noRepo, { ...b, repositoryId: '' }])).toEqual([noRepo]);
});
