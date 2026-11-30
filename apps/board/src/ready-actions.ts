import type { ReadyAction, ReadyActionKind } from './ready.ts';

export type StepOutcome =
  { ok: true; note?: string } | { ok: false; error: string };

/** The writes ready actions make. The runner knows nothing of forges or Slack,
    so the Slack post can move out of the board without touching it. */
export interface ReadyPorts {
  clearDraft(): Promise<StepOutcome>;
  addLabels(names: string[]): Promise<StepOutcome>;
  postTeam(): Promise<StepOutcome>;
  addReviewers(usernames: string[]): Promise<StepOutcome>;
  requestTeam(slug: string): Promise<StepOutcome>;
}

export interface StepResult {
  kind: ReadyActionKind;
  status: 'done' | 'skipped' | 'failed';
  note?: string;
}

export class UnknownReadyAction extends Error {
  constructor(readonly which: ReadyActionKind) {
    super(`this team has no ${which} ready action`);
    this.name = 'UnknownReadyAction';
  }
}

const NOT_YET: ReadonlySet<ReadyActionKind> = new Set(['notifyPeers']);

async function attempt(
  kind: ReadyActionKind,
  run: () => Promise<StepOutcome>
): Promise<StepResult> {
  try {
    const outcome = await run();
    if (!outcome.ok) return { kind, status: 'failed', note: outcome.error };
    return outcome.note === undefined
      ? { kind, status: 'done' }
      : { kind, status: 'done', note: outcome.note };
  } catch (err) {
    return {
      kind,
      status: 'failed',
      note: err instanceof Error ? err.message : String(err),
    };
  }
}

function runOne(action: ReadyAction, ports: ReadyPorts): Promise<StepResult> {
  if (NOT_YET.has(action.kind))
    return Promise.resolve({
      kind: action.kind,
      status: 'skipped',
      note: 'not available yet',
    });
  switch (action.kind) {
    case 'label':
      return attempt('label', () => ports.addLabels(action.names));
    case 'slack':
      return attempt('slack', () => ports.postTeam());
    case 'reviewers':
      return attempt('reviewers', () => ports.addReviewers(action.usernames));
    case 'githubTeam':
      return attempt('githubTeam', () => ports.requestTeam(action.slug));
    default:
      return attempt(action.kind, () => ports.clearDraft());
  }
}

/** `all` clears draft first, then runs the team's actions in order; if the
    draft cannot be cleared nothing else runs, and nothing rolls back. One kind
    runs only that kind's entries and leaves draft alone. */
export async function runReadyActions(input: {
  actions: ReadyAction[];
  which: 'all' | ReadyActionKind;
  isDraft: boolean;
  ports: ReadyPorts;
}): Promise<StepResult[]> {
  const { actions, which, isDraft, ports } = input;
  const clearDraft = (): Promise<StepResult> =>
    isDraft
      ? attempt('clearDraft', () => ports.clearDraft())
      : Promise.resolve({
          kind: 'clearDraft',
          status: 'skipped',
          note: 'not a draft',
        });

  if (which === 'clearDraft') return [await clearDraft()];
  if (which !== 'all') {
    const chosen = actions.filter(a => a.kind === which);
    if (chosen.length === 0) throw new UnknownReadyAction(which);
    const steps: StepResult[] = [];
    for (const action of chosen) steps.push(await runOne(action, ports));
    return steps;
  }

  const rest = actions.filter(a => a.kind !== 'clearDraft');
  const first = await clearDraft();
  if (first.status === 'failed')
    return [
      first,
      ...rest.map((a): StepResult => ({
        kind: a.kind,
        status: 'skipped',
        note: 'draft not cleared',
      })),
    ];
  const steps: StepResult[] = [first];
  for (const action of rest) steps.push(await runOne(action, ports));
  return steps;
}
