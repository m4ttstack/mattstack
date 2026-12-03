// The actions "Set to ready" carries out, in order. None by default.
// Each is one of: { kind: 'clearDraft' }, { kind: 'label', names },
// { kind: 'slack' }, { kind: 'reviewers', usernames },
// { kind: 'githubTeam', slug }, { kind: 'notifyPeers' }.
export default function (mr: CodeMR, ctx: CodeCtx): ReadyPlan {
  return [];
}
