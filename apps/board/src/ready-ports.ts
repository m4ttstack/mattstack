import type { ReadyPorts, StepOutcome } from './ready-actions.ts';

type Row = { title: string; isDraft: boolean };

export interface ReadyPortDeps<M extends Row> {
  setDraft(mr: M, draft: boolean): Promise<StepOutcome & { title?: string }>;
  addLabels(mr: M, names: string[]): Promise<StepOutcome>;
  postTeam(mr: M): Promise<StepOutcome>;
  addReviewers(mr: M, usernames: string[]): Promise<StepOutcome>;
  requestTeam(mr: M, slug: string): Promise<StepOutcome>;
  notifyPeers(mr: M): Promise<StepOutcome>;
}

/** Ports for one MR. Once draft is cleared, later steps see the row as
    ready: on GitLab the draft state is the title prefix, so a Slack post
    built from the snapshot would announce the old "Draft:" title. */
export function readyPortsFor<M extends Row>(
  mr: M,
  deps: ReadyPortDeps<M>
): ReadyPorts {
  let current = mr;
  return {
    clearDraft: async () => {
      const outcome = await deps.setDraft(current, false);
      if (outcome.ok)
        current = {
          ...current,
          isDraft: false,
          ...(outcome.title !== undefined && { title: outcome.title }),
        };
      return outcome;
    },
    addLabels: names => deps.addLabels(current, names),
    postTeam: () => deps.postTeam(current),
    addReviewers: usernames => deps.addReviewers(current, usernames),
    requestTeam: slug => deps.requestTeam(current, slug),
    notifyPeers: () => deps.notifyPeers(current),
  };
}
