/** What Set to ready can carry out: the actions the team's ready code
    returns, and the row's Ready actions menu. */
export type ReadyAction =
  | { kind: 'clearDraft' }
  | { kind: 'label'; names: string[] }
  | { kind: 'slack' }
  | { kind: 'reviewers'; usernames: string[] }
  | { kind: 'githubTeam'; slug: string }
  | { kind: 'notifyPeers' };
export type ReadyActionKind = ReadyAction['kind'];
export const READY_ACTION_KINDS: readonly ReadyActionKind[] = [
  'clearDraft',
  'label',
  'slack',
  'reviewers',
  'githubTeam',
  'notifyPeers',
];
