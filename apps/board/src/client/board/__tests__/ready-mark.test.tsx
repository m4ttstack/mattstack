import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { readyMatches } from '../../../code/legacy.ts';
import { NO_CODE } from '../../../code/types.ts';
import type { ReadyConfig } from '../../../ready.ts';
import { ReadyMark } from '../ReadyMark.tsx';
import { readyActionOptions } from '../row-actions.ts';

const cfg: ReadyConfig = {
  signals: ['label', 'slackPost', 'notDraft'],
  labels: ['Ready For Review'],
  actions: [{ kind: 'label', names: ['Ready For Review'] }, { kind: 'slack' }],
};

test('readyMatches names every signal the row shows, labels by name, in the team order', () => {
  expect(
    readyMatches(
      {
        isDraft: false,
        labels: ['ready for review', 'backend'],
        slack: { posted: true },
      },
      cfg
    )
  ).toEqual(['ready for review label', 'posted in Slack', 'out of draft']);
});

test('readyMatches under an and/or rule names only the leaves the row shows', () => {
  const rule: ReadyConfig = {
    ...cfg,
    signals: ['notDraft', 'label', 'slackPost'],
    rule: { and: ['notDraft', { or: ['label', 'slackPost'] }] },
  };
  expect(
    readyMatches({ isDraft: false, labels: [], slack: { posted: true } }, rule)
  ).toEqual(['out of draft', 'posted in Slack']);
});

test("the ready flag renders as a header flag with the row's reason in its tip", () => {
  const html = renderToStaticMarkup(
    <ReadyMark
      mr={{ code: { ...NO_CODE, ready: 'posted in Slack, out of draft' } }}
    />
  );
  expect(html).toContain('data-flag="ready"');
  expect(html).toContain('lucide-hand');
  expect(html).toContain(
    'aria-label="ready for review: posted in Slack, out of draft"'
  );
});

test("the flag follows the row's code, not its fields", () => {
  const posted = { isDraft: false, slack: { posted: true } };
  const draftReady = {
    isDraft: true,
    code: { ...NO_CODE, ready: 'team says so' },
  };
  expect(
    renderToStaticMarkup(<ReadyMark mr={{ ...posted, code: NO_CODE }} />)
  ).toBe('');
  expect(
    renderToStaticMarkup(
      <ReadyMark mr={draftReady} />
    )
  ).toContain('ready for review: team says so');
});

test('no ready flag on a row from an older server with no code', () => {
  expect(renderToStaticMarkup(<ReadyMark mr={{}} />)).toBe('');
});

test('the ready actions flyout: clear draft first on a draft, then each team action once with its hint', () => {
  const twoLabels: ReadyConfig = {
    ...cfg,
    actions: [
      { kind: 'label', names: ['Ready For Review'] },
      { kind: 'label', names: ['QA'] },
      { kind: 'slack' },
    ],
  };
  expect(
    readyActionOptions(
      { isDraft: true, slackChannel: 'team-mrs' },
      twoLabels.actions
    )
  ).toEqual([
    { value: 'clearDraft', label: 'clear draft', glyph: expect.anything() },
    {
      value: 'label',
      label: 'add label',
      hint: 'Ready For Review, QA',
      glyph: expect.anything(),
    },
    {
      value: 'slack',
      label: 'post to team channel',
      hint: '#team-mrs',
      glyph: expect.anything(),
    },
  ]);
  expect(
    readyActionOptions({ isDraft: false, slackChannel: null }, cfg.actions).map(
      o => o.value
    )
  ).toEqual(['label', 'slack']);
});

test('the flyout hints every reviewer and team across actions, and offers clear draft only on a draft', () => {
  const many: ReadyConfig = {
    ...cfg,
    actions: [
      { kind: 'clearDraft' },
      { kind: 'reviewers', usernames: ['ana'] },
      { kind: 'reviewers', usernames: ['bo'] },
      { kind: 'githubTeam', slug: 'web' },
      { kind: 'githubTeam', slug: 'api' },
    ],
  };
  const opts = readyActionOptions({ isDraft: false }, many.actions);
  expect(opts.map(o => [o.value, o.hint])).toEqual([
    ['reviewers', 'ana, bo'],
    ['githubTeam', 'web, api'],
  ]);
});
