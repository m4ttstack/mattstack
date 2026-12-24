import { expect, test } from 'bun:test';

import type { MRDetail } from '@mattstack/glance';
import { linkedTicketTitle } from '../ticket-title.ts';

const marker = '<!-- linear-linkback -->';
const url = 'https://linear.app/demo/issue/DEMO-42/recover-expired-sessions';
const link = '<a href="' + url + '">DEMO-42 Recover expired sessions</a>';
const short = marker + '\n<p>' + link + '</p>';
const summary =
  marker +
  '\n<details>\n<summary>' +
  link +
  '</summary>\n' +
  link.replace('Recover expired sessions', 'Ignore this description') +
  '</details>';

const gitlab = { id: 'gitlab:user:7', username: 'group_42_bot_deadbeef' };
function discussions(...bodies: string[]) {
  return bodies.map(body => ({
    notes: [{ body, author: gitlab }],
  })) as MRDetail['discussions'];
}

test('both Linear formats yield the issue title alone', () => {
  for (const body of [summary, short]) {
    expect(linkedTicketTitle(discussions(body), 'DEMO-42')).toBe(
      'Recover expired sessions'
    );
  }
  expect(linkedTicketTitle(discussions(short, summary), 'DEMO-42')).toBe(
    'Recover expired sessions'
  );
});

test('case and whitespace are flexible and entities decode once', () => {
  const body = short.replace(
    'DEMO-42 Recover expired sessions',
    'demo-42   A &amp; B &#39; &#x2b; &amp;lt;  '
  );
  expect(linkedTicketTitle(discussions(body), 'DEMO-42')).toBe(
    "A & B ' + &lt;"
  );
});

test('malformed, unrelated or ambiguous notes supply no title', () => {
  for (const body of [
    link,
    short.replace(marker, ''),
    short.replace('https:', 'http:'),
    short.replace('linear.app', 'linear.app.invalid'),
    short.replace('issue/DEMO-42', 'issue/OTHER-42'),
    short.replace('>DEMO-42', '>DEMO-420'),
    short.replace(' Recover expired sessions', ''),
    short.replace('expired', '<b>expired</b>'),
    short.replace(url, 'bad url'),
    summary.replace('<summary>', '<summary>other text'),
  ])
    expect(linkedTicketTitle(discussions(body), 'DEMO-42')).toBeUndefined();
  expect(linkedTicketTitle(discussions(short), null)).toBeUndefined();
  expect(
    linkedTicketTitle(
      discussions(short, short.replace('Recover', 'Fix')),
      'DEMO-42'
    )
  ).toBeUndefined();
});

test('an unterminated link with a long blank title does not mask a later valid note', () => {
  const broken = short.split(' Recover')[0]! + ' '.repeat(10000);
  expect(linkedTicketTitle(discussions(broken, short), 'DEMO-42')).toBe(
    'Recover expired sessions'
  );
});

test('literal and decoded line breaks cannot add lines to the row', () => {
  const body = short.replace(
    'Recover expired sessions',
    'Recover\r\n  expired&#13;&#10;sessions&#x2028;now'
  );
  expect(linkedTicketTitle(discussions(body), 'DEMO-42')).toBe(
    'Recover expired sessions now'
  );
});

test('only linkbacks from supported bot accounts supply or conflict with a title', () => {
  const github = { id: 'github:user:1', username: 'linear[bot]', bot: true };
  const note = (author: Partial<typeof github> | null, body = short) =>
    [{ notes: [{ body, author }] }] as MRDetail['discussions'];
  for (const author of [
    github,
    { ...gitlab, username: 'project_7_bot_abcdef' },
  ]) {
    expect(linkedTicketTitle(note(author), 'DEMO-42')).toBe(
      'Recover expired sessions'
    );
  }
  for (const author of [
    null,
    { ...gitlab, username: 'linear' },
    { ...gitlab, username: 'group_42_bot_fake' },
    { ...github, bot: false },
    { ...github, username: 'other[bot]' },
    { ...github, username: gitlab.username },
  ]) {
    const fake = note(author, short.replace('Recover', 'Change'));
    expect(linkedTicketTitle(fake, 'DEMO-42')).toBeUndefined();
    expect(linkedTicketTitle([...fake, ...discussions(short)], 'DEMO-42')).toBe(
      'Recover expired sessions'
    );
  }
});
