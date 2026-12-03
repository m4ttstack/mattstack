// Ready once the MR has been posted in Slack. Return a short reason to show
// on the Ready mark, or null when the MR is not ready, and the actions
// "Set to ready" carries out, in order. None by default.
// Each action is one of: { kind: 'clearDraft' }, { kind: 'label', names },
// { kind: 'slack' }, { kind: 'reviewers', usernames },
// { kind: 'githubTeam', slug }, { kind: 'notifyPeers' }.
export default function (mr: CodeMR, ctx: CodeCtx): ReadyConfig {
  return { ready: mr.slack.posted ? 'posted in Slack' : null, actions: [] };
}
