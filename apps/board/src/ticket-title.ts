import type { MRDetail } from '@mattstack/glance';
import { linearIssueId } from './ticket.ts';

// Keep this anchored to the integration's heading. The description can
// itself contain links to Linear issues, including this very issue.
// Require a non-space start so a malformed heading cannot split a run
// of spaces between the separator and the title in quadratically many steps.
const heading =
  /^\s*<!--\s*linear-linkback\s*-->\s*(<details>\s*<summary>|<p>)\s*<a\s+href=(["'])([^"']+)\2>\s*([a-z]+-\d+)\s+([^\s<][^<]*)<\/a>\s*(<\/summary>|<\/p>)/i;

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
function plainText(text: string): string {
  return (
    text
      .replace(
        /&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][\da-fA-F]+);/g,
        (raw, code: string) => {
          if (!code.startsWith('#')) return entities[code]!;
          const point = Number(code.slice(1).replace(/^x/i, '0x'));
          return point > 0 &&
            point <= 0x10ffff &&
            !(point >= 0xd800 && point <= 0xdfff)
            ? String.fromCodePoint(point)
            : raw;
        }
      )
      // A title occupies one line even when an entity decoded to a newline.
      .replace(/\s+/g, ' ')
      .trim()
  );
}

// GitLab exposes the generated group/project account, not which app
// owns it. A linkback is a search hint, never verified Linear metadata.
function isLinkbackBot(
  author: MRDetail['discussions'][number]['notes'][number]['author']
) {
  if (!author?.id || !author.username) return false;
  if (author.id.startsWith('github:user:'))
    return (
      author.bot === true && author.username.toLowerCase() === 'linear[bot]'
    );
  return (
    author.id.startsWith('gitlab:user:') &&
    /^(group|project)_\d+_bot_[a-f0-9]+$/i.test(author.username)
  );
}

export function linkedTicketTitle(
  discussions: MRDetail['discussions'],
  ticketId: string | null
): string | undefined {
  if (!ticketId) return;
  let title: string | undefined;
  for (const discussion of discussions) {
    for (const note of discussion.notes) {
      if (!isLinkbackBot(note.author)) continue;
      const match = heading.exec(note.body ?? '');
      if (
        !match ||
        match[4]!.toUpperCase() !== ticketId ||
        linearIssueId(match[3]!) !== ticketId
      )
        continue;
      if (
        (match[1]!.toLowerCase() === '<p>') !==
        (match[6]!.toLowerCase() === '</p>')
      )
        continue;
      const candidate = plainText(match[5]!);
      if (!candidate) continue;
      if (title && candidate !== title) return;
      title = candidate;
    }
  }
  return title;
}
