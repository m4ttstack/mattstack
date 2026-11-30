// Preloaded (via `bun --preload`) into the subprocess server.ts boots by
// server-slack-post-channel.test.ts, so slack.ts's real `https://slack.com/api/*`
// calls resolve locally instead of over the network. Each mocked channel name
// maps to its own distinguishable channel id, so a test can tell which channel
// name the caller resolved purely from the id embedded in the response.
import { appendFileSync } from 'fs';

const realFetch = globalThis.fetch;

const CHANNEL_IDS: Record<string, string> = {
  'code-review': 'C_DEFAULT',
  'acme-channel': 'C_ACME',
  'other-channel': 'C_OTHER',
  'outside-channel': 'C_OUTSIDE',
  'flaky-channel': 'C_FLAKY',
  'ours-channel': 'C_OURS',
};
/** Channels the token's user has not joined; posting there fails. */
const NOT_MEMBER = new Set(['C_OUTSIDE']);
/** Channels whose posts fail even though the user is in them. */
const POST_FAILS = new Set(['C_FLAKY']);

function ok(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: true, ...data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function slackApi(method: string, params: Record<string, string>): Response {
  switch (method) {
    case 'auth.test':
      return ok({ url: 'https://mockteam.slack.com/' });
    case 'conversations.list':
      return ok({
        channels: Object.entries(CHANNEL_IDS).map(([name, id]) => ({
          id,
          name,
          is_member: !NOT_MEMBER.has(id),
        })),
        response_metadata: { next_cursor: '' },
      });
    case 'conversations.history': {
      // SLACK_MOCK_MR_URL: the one MR url this test's channel index should
      // already show a review-request message for.
      const mrUrl = process.env.SLACK_MOCK_MR_URL;
      // SLACK_MOCK_HISTORY: JSON of channel id to the MR urls someone has
      // already posted there by hand.
      const byChannel = JSON.parse(
        process.env.SLACK_MOCK_HISTORY ?? '{}'
      ) as Record<string, string[]>;
      const urls = [
        ...(mrUrl ? [mrUrl] : []),
        ...(byChannel[params.channel!] ?? []),
      ];
      return ok({
        messages: urls.map((u, i) => ({
          ts: `100.00000${i + 1}`,
          user: 'U1',
          text: `please review ${u}`,
        })),
        has_more: false,
      });
    }
    case 'reactions.get':
      return ok({ message: { reactions: [] } });
    case 'chat.postMessage':
      if (NOT_MEMBER.has(params.channel!) || POST_FAILS.has(params.channel!))
        return new Response(
          JSON.stringify({ ok: false, error: 'not_in_channel' }),
          { headers: { 'content-type': 'application/json' } }
        );
      // SLACK_MOCK_POST_LOG: a file the test reads to see what was sent.
      if (process.env.SLACK_MOCK_POST_LOG)
        appendFileSync(
          process.env.SLACK_MOCK_POST_LOG,
          `${JSON.stringify(params)}\n`
        );
      return ok({ ts: '200.000001' });
    default:
      return ok({});
  }
}

globalThis.fetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1]
) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request).url;
  if (!url.startsWith('https://slack.com/api/'))
    return realFetch(input as never, init);
  // A token Slack has revoked: every method answers token_revoked.
  if (
    new Headers(init?.headers).get('authorization') === 'Bearer revoked-token'
  )
    return new Response(JSON.stringify({ ok: false, error: 'token_revoked' }), {
      headers: { 'content-type': 'application/json' },
    });
  const method = url.slice('https://slack.com/api/'.length).split('?')[0]!;
  // SLACK_MOCK_HISTORY_DELAY_MS: slows the channel index read, so two posts
  // for one MR overlap while each checks for an earlier message.
  if (
    method === 'conversations.history' &&
    process.env.SLACK_MOCK_HISTORY_DELAY_MS
  )
    await new Promise(r =>
      setTimeout(r, Number(process.env.SLACK_MOCK_HISTORY_DELAY_MS))
    );
  const params: Record<string, string> = init?.body
    ? (JSON.parse(init.body as string) as Record<string, string>)
    : Object.fromEntries(new URL(url).searchParams);
  // A token Slack accepts that lacks groups:read: it can list public
  // channels, but the private channels the sweep also lists are refused.
  if (
    new Headers(init?.headers).get('authorization') ===
      'Bearer scopeless-token' &&
    (params.types ?? '').includes('private_channel')
  )
    return new Response(JSON.stringify({ ok: false, error: 'missing_scope' }), {
      headers: { 'content-type': 'application/json' },
    });
  return slackApi(method, params);
}) as typeof fetch;
