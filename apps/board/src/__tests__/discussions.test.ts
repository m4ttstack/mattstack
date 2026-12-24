import { describe, expect, test } from 'bun:test';

import type { MRDetail } from '@mattstack/glance';
import {
  hasQuietReview,
  isBotAuthor,
  isBotUsername,
  summarizeDiscussions,
  summarizeThreads,
  threadsOpenedBy,
  threadStarter,
  unresolvedReviewerCount,
  type GeneralComment,
} from '../discussions.ts';
import { armedLatchBody, spentLatchBody } from '../latch/markers.ts';

function note(
  username: string,
  opts: {
    resolvable?: boolean;
    resolved?: boolean;
    system?: boolean;
    body?: string;
    at?: string;
  } = {}
) {
  return {
    id: Math.floor(Math.random() * 1e6),
    body: opts.body ?? 'a comment',
    author: {
      id: `gitlab:user:${username}`,
      username,
      name: username,
      avatarUrl: null,
    },
    createdAt: opts.at ?? '2026-07-10T00:00:00Z',
    system: opts.system ?? false,
    type: 'DiscussionNote',
    resolvable: opts.resolvable ?? true,
    resolved: opts.resolved ?? false,
    position: null,
  };
}

function detail(
  discussions: Array<{ notes: ReturnType<typeof note>[]; resolved?: boolean }>
): MRDetail {
  return {
    mrIid: 1,
    repositoryId: 'gitlab:42',
    discussions: discussions.map((d, i) => ({
      id: `d${i}`,
      resolvable: null,
      resolved: d.resolved ?? null,
      notes: d.notes,
    })),
  } as unknown as MRDetail;
}

describe('summarizeThreads', () => {
  const AUTHOR = 'dorothy';

  test('excludes threads the author started solo (author commenting on their own MR)', () => {
    const d = detail([{ notes: [note('dorothy'), note('dorothy')] }]);
    expect(summarizeThreads(d, AUTHOR)).toEqual([]);
  });

  test('keeps a reviewer thread and marks it awaiting the author', () => {
    const d = detail([{ notes: [note('reviewer', { body: 'please fix' })] }]);
    const threads = summarizeThreads(d, AUTHOR);
    expect(threads).toHaveLength(1);
    expect(threads[0]!.status).toBe('awaiting');
  });

  test('marks a reviewer thread the author last replied to as replied', () => {
    const d = detail([
      { notes: [note('reviewer'), note('dorothy', { body: 'done' })] },
    ]);
    expect(summarizeThreads(d, AUTHOR)[0]!.status).toBe('replied');
  });

  test('marks resolved when the resolvable notes are resolved', () => {
    const d = detail([{ notes: [note('reviewer', { resolved: true })] }]);
    expect(summarizeThreads(d, AUTHOR)[0]!.status).toBe('resolved');
  });

  test('each thread carries its own discussion id through the actionable-first sort', () => {
    const d = detail([
      { notes: [note('reviewer', { resolved: true })] },
      { notes: [note('reviewer')] },
    ]);
    expect(
      summarizeThreads(d, AUTHOR).map(t => [t.status, t.discussionId])
    ).toEqual([
      ['awaiting', 'd1'],
      ['resolved', 'd0'],
    ]);
  });

  test('skips system notes and non-resolvable (bot) threads', () => {
    const d = detail([
      { notes: [note('bot', { resolvable: false, body: 'linear linkback' })] },
      { notes: [note('someone', { system: true })] },
    ]);
    expect(summarizeThreads(d, AUTHOR)).toEqual([]);
  });

  test('unresolvedReviewerCount counts only non-resolved reviewer threads', () => {
    const d = detail([
      { notes: [note('reviewer', { resolved: true })] }, // resolved
      { notes: [note('reviewer')] }, // awaiting
      { notes: [note('dorothy'), note('dorothy')] }, // author-only, excluded
    ]);
    expect(unresolvedReviewerCount(summarizeThreads(d, AUTHOR))).toBe(1);
  });
});

describe('summarizeDiscussions', () => {
  const AUTHOR = 'dorothy';

  test('surfaces general (non-resolvable) MR comments separately from threads', () => {
    const d = detail([
      { notes: [note('reviewer', { body: 'please fix' })] }, // resolvable thread
      {
        notes: [
          note('dorothy', {
            resolvable: false,
            body: 'pushed a fix, see abc123',
          }),
        ],
      }, // general comment
    ]);
    const { threads, comments } = summarizeDiscussions(d, AUTHOR);
    expect(threads).toHaveLength(1);
    expect(comments.map(c => c.body)).toEqual(['pushed a fix, see abc123']);
  });

  test('a general comment carries the discussion id a reply is addressed to', () => {
    const d = detail([
      { notes: [note('reviewer', { body: 'please fix' })] },
      { notes: [note('reviewer', { resolvable: false, body: 'lgtm' })] },
    ]);
    const { comments } = summarizeDiscussions(d, AUTHOR);
    expect(comments.map(c => c.discussionId)).toEqual(['d1']);
  });

  test('a later author general comment flips an awaiting thread to replied', () => {
    const d = detail([
      {
        notes: [
          note('reviewer', { body: 'please fix', at: '2026-07-10T00:00:00Z' }),
        ],
      }, // awaiting
      {
        notes: [
          note('dorothy', {
            resolvable: false,
            body: 'done',
            at: '2026-07-10T05:00:00Z',
          }),
        ],
      }, // later general comment
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR);
    expect(threads[0]!.status).toBe('replied');
  });

  test('an author general comment BEFORE the thread does not flip it', () => {
    const d = detail([
      {
        notes: [
          note('dorothy', {
            resolvable: false,
            body: 'heads up',
            at: '2026-07-10T00:00:00Z',
          }),
        ],
      }, // earlier general comment
      {
        notes: [
          note('reviewer', { body: 'new issue', at: '2026-07-10T05:00:00Z' }),
        ],
      }, // later awaiting thread
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR);
    expect(threads[0]!.status).toBe('awaiting');
  });

  test('drops automated linkback notes (e.g. Linear linkbacks) from general comments', () => {
    const d = detail([
      {
        notes: [
          note('bot', {
            resolvable: false,
            body: "<!-- linear-linkback --> <details><summary><a href='https://linear.app/demo/issue/ACME-1'>ACME-1 Recover sessions</a></summary>huge blob</details>",
          }),
          note('integration', {
            resolvable: false,
            body: "<!-- linear-linkback --> <p><a href='https://linear.app/issue/ACME-1'>ACME-1 Recover sessions</a></p>",
          }),
        ],
      },
      { notes: [note('dorothy', { resolvable: false, body: 'real comment' })] },
    ]);
    const { comments } = summarizeDiscussions(d, AUTHOR);
    expect(comments.map(c => c.body)).toEqual(['real comment']);
  });

  test('a linkback authored by the MR author does not count as a reply', () => {
    const d = detail([
      {
        notes: [
          note('reviewer', { body: 'please fix', at: '2026-07-10T00:00:00Z' }),
        ],
      }, // awaiting
      {
        notes: [
          note('dorothy', {
            resolvable: false,
            body: '<!-- linear-linkback --> <details>x</details>',
            at: '2026-07-10T05:00:00Z',
          }),
        ],
      },
    ]);
    expect(summarizeDiscussions(d, AUTHOR).threads[0]!.status).toBe('awaiting');
  });

  test('isBotUsername flags service accounts and delimited bot names, not real people', () => {
    expect(isBotUsername('project_1234_bot_abc')).toBe(true);
    expect(isBotUsername('group_9_bot_xyz')).toBe(true);
    expect(
      isBotUsername(
        'service_account_group_6451920_367c36ac02936601931578db2adf4465'
      )
    ).toBe(true);
    expect(isBotUsername('review-bot')).toBe(true);
    expect(isBotUsername('alert_bot')).toBe(true);
    expect(isBotUsername('ghost')).toBe(true);
    expect(isBotUsername('dorothy')).toBe(false);
    expect(isBotUsername('abbott')).toBe(false); // "bot" mid-word, not a bot
    expect(isBotUsername('m4ttheweric')).toBe(false);
    expect(isBotUsername(null)).toBe(false);
  });

  test("config botUsernames hides a named bot's general comments (username or display name)", () => {
    const d = detail([
      { notes: [note('mr_mr', { resolvable: false, body: 'auto note' })] },
      { notes: [note('dorothy', { resolvable: false, body: 'real' })] },
    ]);
    // note()'s name === username, so matching either config value drops it.
    expect(
      summarizeDiscussions(d, AUTHOR, ['mr_mr']).comments.map(c => c.body)
    ).toEqual(['real']);
    expect(
      summarizeDiscussions(d, AUTHOR, ['MR_MR']).comments.map(c => c.body)
    ).toEqual(['real']); // case-insensitive
    expect(
      summarizeDiscussions(d, AUTHOR, []).comments.map(c => c.body)
    ).toEqual(['auto note', 'real']); // not listed → kept
  });

  test('drops general comments authored by a bot', () => {
    const d = detail([
      {
        notes: [
          note('release-bot', { resolvable: false, body: 'pipeline passed' }),
        ],
      },
      { notes: [note('dorothy', { resolvable: false, body: 'real comment' })] },
    ]);
    expect(summarizeDiscussions(d, AUTHOR).comments.map(c => c.body)).toEqual([
      'real comment',
    ]);
  });

  test('drops a resolvable thread only bots took part in (e.g. a Danger diff note)', () => {
    const d = detail([
      { notes: [note('project_1234_bot_abc', { body: 'lz-string is old' })] },
      { notes: [note('mr_mr', { body: 'lint warning' })] },
      { notes: [note('reviewer', { body: 'please fix' })] },
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR, ['mr_mr']);
    expect(threads.map(t => t.notes[0]!.body)).toEqual(['please fix']);
  });

  test('a bot thread with only the author replying is still dropped', () => {
    const d = detail([
      {
        notes: [
          note('project_1234_bot_abc', { body: 'lz-string is old' }),
          note('dorothy', { body: 'it is fine' }),
        ],
      },
    ]);
    expect(summarizeDiscussions(d, AUTHOR).threads).toEqual([]);
  });

  test('a bot thread a human reviewer joined is kept', () => {
    const d = detail([
      {
        notes: [
          note('project_1234_bot_abc', { body: 'lz-string is old' }),
          note('reviewer', { body: 'agreed, swap it' }),
        ],
      },
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR);
    expect(threads).toHaveLength(1);
    expect(threads[0]!.status).toBe('awaiting');
  });

  test('summarizeThreads still returns just the (flipped) threads', () => {
    const d = detail([{ notes: [note('reviewer', { body: 'fix' })] }]);
    expect(summarizeThreads(d, AUTHOR)).toEqual(
      summarizeDiscussions(d, AUTHOR).threads
    );
  });
});

describe('latch exclusion', () => {
  const AUTHOR = 'dorothy';
  const IMG = '![re-review latch](/uploads/ab12/latch.png)';

  test('an armed latch is not counted as a reviewer thread', () => {
    const d = detail([
      { notes: [note('reviewer', { body: 'please fix' })] },
      { notes: [note('reviewer', { body: armedLatchBody(IMG) })] },
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR);
    expect(threads).toHaveLength(1);
    expect(unresolvedReviewerCount(threads)).toBe(1);
  });

  // A spent latch is a RESOLVED thread, so without the exclusion it lands in
  // threadSummary.resolved, which commentsAllResolved reads as a signal.
  test('a spent latch is not counted as a resolved thread', () => {
    const d = detail([
      {
        notes: [
          note('reviewer', { body: spentLatchBody(IMG), resolved: true }),
        ],
      },
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR);
    expect(threads).toHaveLength(0);
  });

  test('a latch is not counted as a general comment either', () => {
    const d = detail([
      {
        notes: [
          note('reviewer', { body: armedLatchBody(IMG), resolvable: false }),
        ],
      },
    ]);
    const { comments } = summarizeDiscussions(d, AUTHOR);
    expect(comments).toHaveLength(0);
  });
});

describe('threadsOpenedBy', () => {
  const AUTHOR = 'dorothy';
  test("keeps the threads whose first note is the reviewer's, whoever replied", () => {
    const d = detail([
      { notes: [note('me'), note(AUTHOR)] },
      { notes: [note('other'), note('me')] },
      { notes: [note('me')] },
    ]);
    const { threads } = summarizeDiscussions(d, AUTHOR);
    expect(threadsOpenedBy(threads, 'me')).toHaveLength(2);
    expect(threadsOpenedBy(threads, 'other')).toHaveLength(1);
    expect(threadsOpenedBy(threads, 'nobody')).toHaveLength(0);
  });
});

describe('threadStarter', () => {
  test('is the first human note, past any system note', () => {
    const d = detail([
      { notes: [note('gitlab', { system: true }), note('kim'), note('pat')] },
    ]);
    expect(threadStarter(d, 'd0')).toBe('kim');
  });

  test('is undefined for a discussion the MR does not have', () => {
    expect(threadStarter(detail([{ notes: [note('kim')] }]), 'd9')).toBe(
      undefined
    );
  });
});

describe('hasQuietReview', () => {
  const members = new Set(['sam', 'pat']);
  const ARMED_BODY = armedLatchBody(
    '![re-review latch](/uploads/ab12/latch.png)'
  );
  const SPENT_BODY = spentLatchBody(
    '![re-review latch](/uploads/ab12/latch.png)'
  );
  const comment = (username: string): GeneralComment => ({
    id: 1,
    name: username,
    username,
    at: '2026-09-01T00:00:00Z',
    body: 'x',
    discussionId: 'd1',
  });

  test("a roster member's plain note on someone else's MR counts", () => {
    expect(hasQuietReview(detail([]), [comment('sam')], 'pat', members)).toBe(
      true
    );
  });
  test("the author's own plain note does not", () => {
    expect(hasQuietReview(detail([]), [comment('pat')], 'pat', members)).toBe(
      false
    );
  });
  test("an outsider's plain note does not", () => {
    expect(hasQuietReview(detail([]), [comment('kit')], 'pat', members)).toBe(
      false
    );
  });
  test('an armed latch that is not resolved counts', () => {
    const d = detail([
      { notes: [note('sam', { body: ARMED_BODY })], resolved: false },
    ]);
    expect(hasQuietReview(d, [], 'pat', members)).toBe(true);
  });
  test('a resolved or spent latch does not', () => {
    const resolved = detail([
      { notes: [note('sam', { body: ARMED_BODY })], resolved: true },
    ]);
    expect(hasQuietReview(resolved, [], 'pat', members)).toBe(false);
    const spent = detail([
      { notes: [note('sam', { body: SPENT_BODY })], resolved: false },
    ]);
    expect(hasQuietReview(spent, [], 'pat', members)).toBe(false);
  });
});

describe('GitHub bots', () => {
  test('isBotUsername flags [bot] logins', () => {
    expect(isBotUsername('coderabbitai[bot]')).toBe(true);
    expect(isBotUsername('dependabot[bot]')).toBe(true);
    expect(isBotUsername('abbott')).toBe(false);
  });

  test('isBotAuthor honors the bot flag', () => {
    expect(isBotAuthor({ username: 'helper', bot: true }, new Set())).toBe(
      true
    );
    expect(isBotAuthor({ username: 'helper' }, new Set())).toBe(false);
  });

  test('drops a thread whose only non-author participant is a [bot]', () => {
    const d = detail([
      { notes: [note('coderabbitai[bot]', { body: 'nit' })] },
      { notes: [note('reviewer', { body: 'please fix' })] },
    ]);
    const { threads } = summarizeDiscussions(d, 'dorothy');
    expect(threads.map(t => t.notes[0]!.body)).toEqual(['please fix']);
  });
});
