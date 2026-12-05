import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { NO_CODE } from '../../../code/types.ts';
import type { ReadyAction } from '../../../ready.ts';
import { ReadyMark } from '../ReadyMark.tsx';
import { readyActionOptions } from '../row-actions.ts';

const ACTIONS: ReadyAction[] = [
  { kind: 'label', names: ['Ready For Review'] },
  { kind: 'slack' },
];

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
  expect(renderToStaticMarkup(<ReadyMark mr={draftReady} />)).toContain(
    'ready for review: team says so'
  );
});

test('no ready flag on a row from an older server with no code', () => {
  expect(renderToStaticMarkup(<ReadyMark mr={{}} />)).toBe('');
});

test('the ready actions flyout: clear draft first on a draft, then each team action once with its hint', () => {
  const twoLabels: ReadyAction[] = [
    { kind: 'label', names: ['Ready For Review'] },
    { kind: 'label', names: ['QA'] },
    { kind: 'slack' },
  ];
  expect(
    readyActionOptions({ isDraft: true, slackChannel: 'team-mrs' }, twoLabels)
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
    readyActionOptions({ isDraft: false, slackChannel: null }, ACTIONS).map(
      o => o.value
    )
  ).toEqual(['label', 'slack']);
});

test('the flyout hints every reviewer and team across actions, and offers clear draft only on a draft', () => {
  const many: ReadyAction[] = [
    { kind: 'clearDraft' },
    { kind: 'reviewers', usernames: ['ana'] },
    { kind: 'reviewers', usernames: ['bo'] },
    { kind: 'githubTeam', slug: 'web' },
    { kind: 'githubTeam', slug: 'api' },
  ];
  const opts = readyActionOptions({ isDraft: false }, many);
  expect(opts.map(o => [o.value, o.hint])).toEqual([
    ['reviewers', 'ana, bo'],
    ['githubTeam', 'web, api'],
  ]);
});
