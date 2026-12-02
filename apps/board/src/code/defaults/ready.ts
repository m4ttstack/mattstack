// Ready once the MR has been posted in Slack. Return a short reason to show
// on the Ready mark, or null when the MR is not ready.
export default function (mr: CodeMR, ctx: CodeCtx): string | null {
  return mr.slack.posted ? 'posted in Slack' : null;
}
