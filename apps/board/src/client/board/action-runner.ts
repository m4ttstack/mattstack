/** Performs the row menu's actions: one MR with today's toasts, or many with
    one summary toast and one reload. Each request's endpoint and wording is
    described once here; launches keep their own flow (launch-flow.ts) and
    are reached through deps.launch. DOM-free, like launch-flow.ts. */
import type { BoardMR } from '../../data.ts';
import type { MrAction } from '../../mr-action.ts';
import { forgeWord, mrNoun } from '../../mr-ref.ts';
import type { ActionResult } from '../api.ts';
import type { ActiveRun, AskKind } from '../types.ts';
import { noteNotSent, whyNoNote } from './asks/ask-copy.ts';
import type { ToastHandle } from './launch-flow.ts';
import { mrRef } from './MrLinks.tsx';
import { NO_PEOPLE, type People } from './people.ts';
import type {
  ActionRequest,
  Lane,
  LaunchFlow,
  RunOpts,
} from './row-actions.ts';

export interface LaunchOpts {
  note?: string;
  intent?: 'launch' | 'focus';
  quiet?: boolean;
  /** The person a response answers. */
  person?: string;
}

export interface RunnerDeps {
  post: (
    path: string,
    payload: Record<string, unknown>
  ) => Promise<ActionResult>;
  launch: (
    flow: LaunchFlow,
    mr: BoardMR,
    opts: LaunchOpts
  ) => Promise<ActionResult | undefined>;
  /** The peer already reviewing this MR, for flows that would double it. */
  presence: (flow: LaunchFlow, mr: BoardMR) => string | null;
  /** The live work run a doctor launch would collide with; absent, none is. */
  activeRun?: (flow: LaunchFlow, mr: BoardMR) => ActiveRun | null;
  addToast: (text: string) => void;
  startToast: (text: string) => ToastHandle;
  reload: (fresh: boolean) => void;
  /** A fired merge holds its row at "merging…" until the MR leaves the
      board; only a refusal lets go, so merge never reappears mid-flight. */
  merging: { start: (url: string) => void; fail: (url: string) => void };
  /** Names people in toasts; absent, toasts name them by handle. */
  people?: People;
}

export type RunnableRequest = Extract<
  ActionRequest,
  {
    kind:
      | 'launch'
      | 'mr'
      | 'draft'
      | 'ready'
      | 'react'
      | 'ask'
      | 'refresh'
      | 'resolve-latch'
      | 'flock';
  }
>;
type PostRequest = Exclude<RunnableRequest, { kind: 'launch' }>;

const RUNNABLE = new Set<ActionRequest['kind']>([
  'launch',
  'mr',
  'draft',
  'ready',
  'react',
  'ask',
  'refresh',
  'resolve-latch',
  'flock',
]);

export function isRunnable(req: ActionRequest): req is RunnableRequest {
  return RUNNABLE.has(req.kind);
}

interface Done {
  mr: BoardMR;
  result: ActionResult;
}

interface Wording {
  fresh: boolean;
  manyDone: (done: Done[]) => string;
  manyFail: (list: string) => string;
}

const NAMED = 4;

const ASK_NOUN: Record<AskKind, string> = {
  review: 'a review',
  're-review': 'a follow-up review',
  respond: 'replies',
};

/** A toast's MR list: the first few by number, the rest as a count. */
function iids(mrs: readonly BoardMR[]): string {
  const named = mrs
    .slice(0, NAMED)
    .map(m => mrRef(m))
    .join(', ');
  return mrs.length > NAMED ? `${named} +${mrs.length - NAMED} more` : named;
}

const on = (done: Done[]) => iids(done.map(d => d.mr));

/** The forge never answered; its reason says whether the write may still land. */
const isUnanswered = (r: ActionResult | undefined): boolean =>
  r?.status === 504 && !!r.body?.reason;

const noAnswer = (list: string, r: ActionResult, grouped = false) =>
  grouped
    ? `no answer for ${list} (${r.body?.reason})`
    : `no answer for ${list}; ${r.body?.reason}`;

const unanswered = (mr: BoardMR, r: ActionResult) => noAnswer(mrRef(mr), r);

const queuedWord = (mr: BoardMR, r: ActionResult) => {
  const position = r.body?.mergeQueued?.position;
  return `${mrRef(mr)} joined the merge queue${position == null ? '' : ` at position ${position}`}`;
};

interface PostSpec extends Wording {
  path: string;
  payload: (mr: BoardMR, url: string) => Record<string, unknown>;
  pending?: (mr: BoardMR) => string;
  done?: (mr: BoardMR, r: ActionResult) => string | undefined;
  fail: (mr: BoardMR, r: ActionResult) => string;
}

const MR_WORDING: Record<
  MrAction,
  { pending: string; done: string; manyDone: string; manyVerb: string }
> = {
  merge: {
    pending: 'merging',
    done: 'merge accepted',
    manyDone: 'merge accepted on',
    manyVerb: 'merge',
  },
  rebase: {
    pending: 'rebasing',
    done: 'rebase started',
    manyDone: 'rebase started on',
    manyVerb: 'rebase',
  },
  setAutoMerge: {
    pending: 'arming auto-merge on',
    done: 'auto-merge armed for',
    manyDone: 'auto-merge armed on',
    manyVerb: 'arm auto-merge on',
  },
  cancelAutoMerge: {
    pending: 'canceling auto-merge on',
    done: 'auto-merge canceled for',
    manyDone: 'auto-merge canceled on',
    manyVerb: 'cancel auto-merge on',
  },
};

const LAUNCH_WORDING: Record<LaunchFlow, { done: string; noun: string }> = {
  review: { done: 'review started on', noun: 'review' },
  're-review': {
    done: 'follow-up review started on',
    noun: 'follow-up review',
  },
  'resume-review': { done: 'review resumed on', noun: 'review' },
  respond: { done: 'response started on', noun: 'response' },
  'resume-respond': { done: 'response resumed on', noun: 'response' },
  doctor: { done: 'doctor called on', noun: 'doctor' },
  rebase: { done: 'rebase ran on', noun: 'rebase' },
};

async function post(
  req: PostRequest,
  spec: PostSpec,
  mr: BoardMR,
  url: string,
  deps: RunnerDeps
): Promise<ActionResult> {
  const merge = req.kind === 'mr' && req.action === 'merge';
  if (merge) deps.merging.start(url);
  const result = await deps.post(spec.path, spec.payload(mr, url));
  if (merge && (result.ok ? !!result.body?.mergeQueued : !isUnanswered(result)))
    deps.merging.fail(url);
  return result;
}

function postSpec(req: PostRequest, people: People): PostSpec {
  switch (req.kind) {
    case 'mr': {
      const w = MR_WORDING[req.action];
      return {
        path: '/mr/action',
        payload: (mr, url) => ({ mrUrl: url, iid: mr.iid, action: req.action }),
        pending: mr => `${w.pending} ${mrRef(mr)}…`,
        done: (mr, r) =>
          r.body?.mergeQueued ? queuedWord(mr, r) : `${w.done} ${mrRef(mr)}`,
        fail: (mr, r) =>
          isUnanswered(r)
            ? unanswered(mr, r)
            : r.body?.reason
              ? `couldn't ${w.manyVerb} ${mrRef(mr)}: ${r.body.reason}`
              : `couldn't ${req.action} ${mrRef(mr)} (${r.status})`,
        fresh: true,
        manyDone: done => {
          const queued = done.filter(d => d.result.body?.mergeQueued);
          const landed = done.filter(d => !d.result.body?.mergeQueued);
          return [
            ...(landed.length ? [`${w.manyDone} ${on(landed)}`] : []),
            ...(queued.length
              ? [`${iids(queued.map(d => d.mr))} joined the merge queue`]
              : []),
          ].join('; ');
        },
        manyFail: list => `couldn't ${w.manyVerb} ${list}`,
      };
    }
    case 'draft': {
      const verb = req.draft ? 'draft' : 'ready';
      return {
        path: '/draft',
        payload: (mr, url) => ({ mrUrl: url, iid: mr.iid, draft: req.draft }),
        pending: mr => `marking ${mrRef(mr)} ${verb}…`,
        done: mr =>
          req.draft
            ? `${mrRef(mr)} is back to draft`
            : `${mrRef(mr)} is ready for review`,
        fail: (mr, r) =>
          isUnanswered(r)
            ? unanswered(mr, r)
            : `couldn't mark ${mrRef(mr)} ${verb}${r.body?.reason ? `: ${r.body.reason}` : ` (${r.status})`}`,
        fresh: true,
        manyDone: done => `marked ${verb} on ${on(done)}`,
        manyFail: list => `couldn't mark ${list} ${verb}`,
      };
    }
    case 'ready': {
      type Step = { kind: string; status: string; note?: string };
      const word: Record<string, string> = {
        clearDraft: 'cleared draft',
        label: 'added label',
        slack: 'posted to the team channel',
        reviewers: 'assigned reviewers',
        githubTeam: 'requested the GitHub team',
        notifyPeers: 'notified teammates',
      };
      const stepsOf = (r: ActionResult): Step[] =>
        (r.body as { steps?: Step[] } | undefined)?.steps ?? [];
      /** Why the team's actions did not run while its ready code fails. */
      const skippedOf = (r: ActionResult): string | null =>
        (r.body as { skipped?: string } | undefined)?.skipped ?? null;
      // A done step with a note made no new write ("already in slack", "no
      // teammates on mattstack"), so the note says what happened.
      const ran = (r: ActionResult) =>
        stepsOf(r)
          .filter(s => s.status === 'done')
          .map(s => s.note ?? word[s.kind] ?? s.kind);
      const failed = (r: ActionResult) =>
        stepsOf(r)
          .filter(s => s.status === 'failed')
          .map(
            s =>
              `${word[s.kind] ?? s.kind} failed${s.note ? ` (${s.note})` : ''}`
          );
      const summary = (mr: BoardMR, r: ActionResult) => {
        const head = `${mrRef(mr)}: ${ran(r).join(', ') || 'nothing to do'}`;
        const notes = [...failed(r), ...(skippedOf(r) ? [skippedOf(r)] : [])];
        return notes.length ? `${head}; ${notes.join('; ')}` : head;
      };
      const clean = (r: ActionResult) =>
        failed(r).length === 0 && skippedOf(r) === null;
      return {
        path: '/ready',
        payload: (mr, url) => ({
          mrUrl: url,
          iid: mr.iid,
          ...(req.action ? { action: req.action } : {}),
        }),
        pending: mr => `setting ${mrRef(mr)} ready…`,
        done: summary,
        fail: (mr, r) => {
          if (isUnanswered(r)) return unanswered(mr, r);
          const why = r.body?.reason ?? (r.text.trim() || null);
          return `couldn't set ${mrRef(mr)} ready${why ? `: ${why}` : ` (${r.status})`}`;
        },
        fresh: true,
        manyDone: done => {
          const whole = done.filter(d => clean(d.result));
          const partial = done.filter(d => !clean(d.result));
          return [
            ...(whole.length ? [`ran ready actions on ${on(whole)}`] : []),
            ...partial.map(d => summary(d.mr, d.result)),
          ].join('; ');
        },
        manyFail: list => `couldn't set ${list} ready`,
      };
    }
    case 'react': {
      const done = req.remove ? 'unmarked' : 'marked';
      const verb = req.remove ? 'unmark' : 'add';
      return {
        path: '/slack/react',
        payload: (_mr, url) => ({
          mrUrl: url,
          emoji: req.emoji,
          remove: req.remove,
        }),
        done: mr => `${done} ${req.glyph} on ${mrRef(mr)}`,
        fail: (mr, r) =>
          `couldn't ${verb} ${req.glyph} for ${mrRef(mr)} (${r.status})`,
        fresh: false,
        manyDone: ok => `${done} ${req.glyph} on ${on(ok)}`,
        manyFail: list => `couldn't ${verb} ${req.glyph} for ${list}`,
      };
    }
    case 'flock':
      return {
        path: '/flock/open',
        payload: (mr, url) => ({
          mrUrl: url,
          iid: mr.iid,
          action: req.action,
          ...(req.saved ?? {}),
        }),
        pending: mr =>
          `opening ${mrRef(mr)} in flock${req.action === 'resume' ? '' : ' (a missing worktree is created first)'}…`,
        done: (mr, r) =>
          r.body?.focused
            ? `focused ${mrRef(mr)}'s running session`
            : r.body?.provisioned
              ? `created ${mrRef(mr)}'s worktree and opened it in flock; setup keeps running`
              : `opened ${mrRef(mr)} in flock`,
        fail: (mr, r) =>
          `couldn't open ${mrRef(mr)} in flock${r.text ? `: ${r.text}` : ` (${r.status})`}`,
        fresh: false,
        manyDone: done => `opened ${on(done)} in flock`,
        manyFail: list => `couldn't open ${list} in flock`,
      };
    case 'refresh':
      return {
        path: '/mr/refresh',
        payload: (mr, url) => ({ mrUrl: url, iid: mr.iid }),
        pending: mr => `refreshing ${mrRef(mr)} from ${forgeWord(mr)}…`,
        done: mr => `refreshed ${mrRef(mr)}`,
        fail: (mr, r) =>
          `couldn't refresh ${mrRef(mr)} (${r.status})${r.text ? `: ${r.text}` : ''}`,
        fresh: true,
        manyDone: done => `refreshed ${on(done)}`,
        manyFail: list => `couldn't refresh ${list}`,
      };
    case 'resolve-latch': {
      const what = (mr: BoardMR) =>
        `${people.short(req.reviewer)}'s agent for a follow-up review of ${mrRef(mr)} through the ${mrNoun(mr)} thread`;
      return {
        path: '/discussions/resolve',
        payload: mr => ({
          repo: mr.rtRepo,
          iid: mr.iid,
          discussionId: req.discussionId,
          author: mr.author.username,
          resolved: true,
        }),
        pending: mr => `asking ${what(mr)}…`,
        done: mr => `asked ${what(mr)}`,
        fail: (mr, r) =>
          `couldn't resolve ${people.short(req.reviewer)}'s latch on ${mrRef(mr)}: ${
            (r.body as { error?: string } | null)?.error ?? (r.text || r.status)
          }`,
        fresh: true,
        manyDone: done => `asked for follow-up reviews on ${on(done)}`,
        manyFail: list => `couldn't ask for follow-up reviews on ${list}`,
      };
    }
    case 'ask': {
      const reviewer = req.reviewer ?? '';
      const name = people.short(reviewer);
      return {
        path: '/nudge',
        payload: (mr, url) => ({
          mrUrl: url,
          iid: mr.iid,
          reviewer,
          kind: req.ask,
          ...(req.note ? { note: req.note } : {}),
        }),
        pending: mr =>
          `requesting ${ASK_NOUN[req.ask]} of ${mrRef(mr)} from ${name}…`,
        done: (_mr, r) => {
          const why = r.body?.noteReason;
          const queued = r.body?.queued
            ? `switchboard unreachable... queued the ask to ${name}`
            : undefined;
          if (!why) return queued;
          return queued
            ? `${queued}. ${noteNotSent('Queued', why, name)}`
            : noteNotSent('Sent', why, name);
        },
        // A 409 carries the relay's own reason in plain text; that is the
        // whole point of the failure, so it wins over the status.
        fail: (mr, r) =>
          r.text.trim() ||
          `couldn't request ${ASK_NOUN[req.ask]} for ${mrRef(mr)} (${r.status})`,
        fresh: false,
        manyDone: done => `asked ${name} on ${on(done)}`,
        manyFail: list => `couldn't ask ${name} on ${list}`,
      };
    }
  }
}

export async function runOne(
  req: RunnableRequest,
  mr: BoardMR,
  deps: RunnerDeps,
  note?: string
): Promise<ActionResult | undefined> {
  if (req.kind === 'launch')
    return deps.launch(req.flow, mr, {
      note,
      intent: req.intent,
      person: req.person,
    });
  const url = mr.webUrl;
  if (!url) return undefined;
  const spec = postSpec(req, deps.people ?? NO_PEOPLE);
  const pending = spec.pending?.(mr);
  const toast = pending
    ? deps.startToast(pending)
    : { done: deps.addToast, fail: deps.addToast, note: deps.addToast };
  const result = await post(req, spec, mr, url, deps);
  if (!result.ok) {
    const text = spec.fail(mr, result);
    // An unanswered write may still land, so it must not read as failed.
    if (isUnanswered(result)) toast.note(text);
    else toast.fail(text);
    // A GitLab refusal means the row was out of date; show what GitLab says now.
    if (spec.fresh) deps.reload(true);
    return result;
  }
  toast.done(spec.done?.(mr, result) ?? spec.manyDone([{ mr, result }]));
  deps.reload(spec.fresh);
  return result;
}

export const BULK_CONCURRENCY = 4;

export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return out;
}

function bulkPlan(
  req: RunnableRequest,
  people: People
): Wording & {
  run: (mr: BoardMR, deps: RunnerDeps) => Promise<ActionResult | undefined>;
} {
  if (req.kind === 'launch') {
    const w = LAUNCH_WORDING[req.flow];
    return {
      run: (mr, deps) => deps.launch(req.flow, mr, { quiet: true }),
      fresh: false,
      manyDone: done => `${w.done} ${on(done)}`,
      manyFail: list => `couldn't launch ${w.noun} for ${list}`,
    };
  }
  const spec = postSpec(req, people);
  return {
    run: (mr, deps) =>
      mr.webUrl
        ? post(req, spec, mr, mr.webUrl, deps)
        : Promise.resolve(undefined),
    fresh: spec.fresh,
    manyDone: spec.manyDone,
    manyFail: spec.manyFail,
  };
}

export async function runMany(
  req: RunnableRequest,
  targets: readonly BoardMR[],
  deps: RunnerDeps,
  skipped = 0,
  presenceSkipped: ReadonlyArray<{ mr: BoardMR; reviewer: string }> = [],
  runSkipped: ReadonlyArray<{ mr: BoardMR; run: ActiveRun }> = []
): Promise<void> {
  const presenceNote = presenceSkipped
    .map(
      s =>
        `skipped ${mrRef(s.mr)}, ${(deps.people ?? NO_PEOPLE).short(s.reviewer)} is reviewing`
    )
    .join(', ');
  const runNotes = runSkipped.map(
    s =>
      `skipped ${mrRef(s.mr)}, ${s.run.name ? `${s.run.name}'s run` : 'a work run'} is active`
  );
  const skipNotes = [...(presenceNote ? [presenceNote] : []), ...runNotes];
  // A stale picker snapshot (runBulk's pickTargets.get(pick) ?? []) can reach
  // here empty; an empty run has nothing to reload, but its skip notes
  // still have to be said.
  if (targets.length === 0) {
    if (skipNotes.length) deps.addToast(skipNotes.join('; '));
    return;
  }
  const plan = bulkPlan(req, deps.people ?? NO_PEOPLE);
  const results = await mapLimit(targets, BULK_CONCURRENCY, mr =>
    plan.run(mr, deps)
  );
  const done: Done[] = [];
  const failed: Array<{ mr: BoardMR; result: ActionResult | undefined }> = [];
  const unansweredRows: Done[] = [];
  targets.forEach((mr, i) => {
    const result = results[i];
    if (result?.ok) done.push({ mr, result });
    else if (result && isUnanswered(result))
      unansweredRows.push({ mr, result });
    else failed.push({ mr, result });
  });
  const parts: string[] = [];
  if (done.length) parts.push(plan.manyDone(done));
  const wordless = done.filter(d => d.result.body?.noteReason);
  if (wordless[0])
    parts.push(
      `${iids(wordless.map(d => d.mr))} went without your note, ${whyNoNote(
        wordless[0].result.body!.noteReason!,
        (deps.people ?? NO_PEOPLE).short(
          req.kind === 'ask' ? (req.reviewer ?? '') : ''
        )
      )}`
    );
  if (unansweredRows[0])
    parts.push(noAnswer(on(unansweredRows), unansweredRows[0].result, true));
  if (failed.length) {
    const only = failed.length === 1 ? failed[0]?.result : undefined;
    parts.push(
      plan.manyFail(iids(failed.map(f => f.mr))) +
        (only ? ` (${only.body?.reason ?? only.status})` : '')
    );
  }
  if (skipped > 0) parts.push(`${skipped} didn't need it`);
  parts.push(...skipNotes);
  deps.addToast(parts.join('; '));
  deps.reload(plan.fresh);
}

export function runBulk(
  entry: {
    request: ActionRequest;
    targets: readonly BoardMR[];
    /** How many MRs are checked; the ones not targeted were skipped. */
    selected?: number;
    pickTargets?: ReadonlyMap<string, readonly BoardMR[]>;
  },
  opts: RunOpts,
  deps: RunnerDeps
): Promise<void> | undefined {
  const req = entry.request;
  if (!isRunnable(req)) return undefined;
  const skipped = (targets: readonly BoardMR[]) =>
    Math.max(0, (entry.selected ?? targets.length) - targets.length);
  if (req.kind === 'ask') {
    if (!opts.pick) return undefined;
    const targets = entry.pickTargets?.get(opts.pick) ?? [];
    return runMany(
      { ...req, reviewer: opts.pick },
      targets,
      deps,
      skipped(targets)
    );
  }
  if (req.kind === 'launch') {
    const presenceSkipped: Array<{ mr: BoardMR; reviewer: string }> = [];
    const runSkipped: Array<{ mr: BoardMR; run: ActiveRun }> = [];
    const targets = entry.targets.filter(m => {
      const reviewer =
        req.flow === 'review' || req.flow === 're-review'
          ? deps.presence(req.flow, m)
          : null;
      if (reviewer) presenceSkipped.push({ mr: m, reviewer });
      const run =
        req.flow === 'doctor' || req.flow === 'rebase'
          ? (deps.activeRun?.(req.flow, m) ?? null)
          : null;
      if (run) runSkipped.push({ mr: m, run });
      return !reviewer && !run;
    });
    return runMany(
      req,
      targets,
      deps,
      skipped(entry.targets),
      presenceSkipped,
      runSkipped
    );
  }
  return runMany(req, entry.targets, deps, skipped(entry.targets));
}

/** The one-row menu's own effects that are not requests to run. */
export interface RowHandlers {
  copy: (mr: BoardMR) => void;
  note: (mr: BoardMR) => void;
  open: (url: string) => void;
  /** Opens the chooser for an MR posted to several channels. */
  slackPosts: (mr: BoardMR) => void;
  viewReport: (mr: BoardMR, lane: 'review' | 'respond') => void;
  dismiss: (mr: BoardMR, lane: Lane) => void;
  standDown: (mr: BoardMR, on: boolean) => void;
  dropReview: (mr: BoardMR) => void;
  postSlack: (mr: BoardMR, channel?: string) => void;
  help: (mr: BoardMR) => void;
}

export function dispatchRowAction(
  req: ActionRequest,
  mr: BoardMR,
  opts: RunOpts,
  deps: RunnerDeps,
  h: RowHandlers
): Promise<ActionResult | undefined> | undefined {
  switch (req.kind) {
    case 'copy':
      h.copy(mr);
      return undefined;
    case 'note':
      h.note(mr);
      return undefined;
    case 'open':
      if (req.url) h.open(req.url);
      return undefined;
    case 'slack-posts':
      h.slackPosts(mr);
      return undefined;
    case 'view-report':
      h.viewReport(mr, req.lane);
      return undefined;
    case 'dismiss':
      h.dismiss(mr, req.lane);
      return undefined;
    case 'stand-down':
      h.standDown(mr, req.on);
      return undefined;
    case 'drop-review':
      h.dropReview(mr);
      return undefined;
    case 'post-slack':
      h.postSlack(mr, opts.channel);
      return undefined;
    case 'help':
      h.help(mr);
      return undefined;
    case 'ask':
      return runOne({ ...req, reviewer: opts.pick ?? req.reviewer }, mr, deps);
    case 'ready':
      return runOne(
        opts.pick
          ? { ...req, action: opts.pick as NonNullable<typeof req.action> }
          : req,
        mr,
        deps
      );
    case 'launch':
      return runOne(
        { ...req, person: opts.pick ?? req.person },
        mr,
        deps,
        opts.note
      );
    default:
      return runOne(req, mr, deps, opts.note);
  }
}
