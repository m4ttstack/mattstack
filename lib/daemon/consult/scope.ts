import type { Discussion, ReviewScope, Attempt } from "../../../packages/rt-client/src/index.ts";
import { filterHumanThreads } from "../../human-threads.ts";
import type { TypedHandlers } from "../handlers/types.ts";
import { createHash } from "node:crypto";

export function reviewScope(headSha:string, self:string, discussions:Discussion[], person?:string, round=1):ReviewScope {
  if (!headSha || !self) throw Error("Missing MR head or author");
  const answered = new Set<string>();
  let lastOverview = "";
  for (const d of discussions) {
    for (const n of d.notes) {
      if (n.system || n.author.username !== self) continue;
      if (d.resolvable === false && n === d.notes[0] && n.createdAt > lastOverview) lastOverview = n.createdAt;
      if (/^gh-issue-comment-\d+$/.test(d.id)) {
        const match = n.body.trimEnd().match(/(?:^|\n)<!-- mattstack-reply-to: (gh-(?:review|issue-comment)-\d+) -->$/);
        if (match) answered.add(match[1]!);
      }
    }
  }
  const threads = filterHumanThreads(discussions).discussions.filter(d => {
    const first = d.notes[0]!;
    if (first.author.bot || first.author.username === self || (person && first.author.username !== person)) return false;
    if (/^gh-(review|issue-comment)-\d+$/.test(d.id)) return !answered.has(d.id);
    if (person && d.resolvable === false)
      return first.createdAt >= lastOverview && !d.notes.some(n => n.author.username === self);
    return true;
  }).map(d => ({id:d.id, notes:d.notes.map(n => ({id:n.id, author:n.author.username, body:n.body}))}))
    .sort((a,b) => a.id.localeCompare(b.id));
  const revision = createHash("sha256").update(JSON.stringify([round, headSha, threads])).digest("hex");
  return {headSha, threads, revision};
}

export function scopeReader(get:TypedHandlers["mr:get"], refresh:TypedHandlers["discussions:refresh"]) {
  return async (a:Attempt, round:number) => {
    const payload={repoName:a.key.repo, iid:a.key.iid};
    const [mr,notes] = await Promise.all([get(payload),refresh(payload)]);
    if (!mr.ok) throw Error(mr.error);
    if (!notes.ok) throw Error(notes.error);
    return reviewScope(mr.data.mr.sha ?? "",mr.data.mr.author.username,notes.data.discussions,a.person,round);
  };
}
