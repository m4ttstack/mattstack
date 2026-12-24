import { createHash } from 'node:crypto';

import type { Attempt, Discussion, ReviewScope } from '../../../packages/rt-client/src/index.ts';
import { filterHumanThreads } from '../../human-threads.ts';
import type { TypedHandlers } from '../handlers/types.ts';

export function reviewScope(
  headSha: string,
  self: string,
  discussions: Discussion[],
  person?: string,
  round = 1
): ReviewScope {
  if (!headSha || !self) throw Error('Missing MR head or author');
  const answered = new Set<string>();
  const approvals = new Map<string, string>();
  let lastOverview = '';
  for (const d of discussions) {
    for (const n of d.notes) {
      if (n.system) {
        if (n.body.trim() === 'approved this merge request') approvals.set(n.author.username, n.createdAt);
        if (n.body.trim() === 'unapproved this merge request') approvals.delete(n.author.username);
        continue;
      }
      if (n.author.username !== self) continue;
      if (d.resolvable === false && n.createdAt > lastOverview) lastOverview = n.createdAt;
      if (/^gh-issue-comment-\d+$/.test(d.id)) {
        const match = n.body
          .trimEnd()
          .match(/(?:^|\n)<!-- mattstack-reply-to: (gh-(?:review|issue-comment)-\d+) -->$/);
        if (match) answered.add(match[1]!);
      }
    }
  }
  const threads = filterHumanThreads(discussions)
    .discussions.filter(d => {
      const first = d.notes[0]!;
      if (
        /^\s*<!--[^>]*linkback/i.test(first.body) ||
        first.author.bot ||
        first.author.username === self ||
        (person && first.author.username !== person)
      )
        return false;
      if (/^gh-(review|issue-comment)-\d+$/.test(d.id)) return !answered.has(d.id);
      if (person && d.resolvable === false)
        return (
          first.createdAt > (approvals.get(first.author.username) ?? '') &&
          first.createdAt >= lastOverview &&
          !d.notes.some(n => n.author.username === self)
        );
      return true;
    })
    .map(d => ({
      id: d.id,
      notes: d.notes.map(n => ({ id: n.id, author: n.author.username, body: n.body })),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const revision = createHash('sha256')
    .update(JSON.stringify([round, headSha, threads]))
    .digest('hex');
  return { headSha, threads, revision };
}

export function scopeReader(get: TypedHandlers['mr:get'], refresh: TypedHandlers['discussions:refresh']) {
  return async (a: Attempt, round: number) => {
    const payload = { repoName: a.key.repo, iid: a.key.iid };
    const [mr, notes] = await Promise.all([get(payload), refresh(payload)]);
    if (!mr.ok) throw Error(mr.error);
    if (!notes.ok) throw Error(notes.error);
    return reviewScope(
      mr.data.mr.sha ?? '',
      mr.data.mr.author.username,
      notes.data.discussions,
      a.person,
      round
    );
  };
}
