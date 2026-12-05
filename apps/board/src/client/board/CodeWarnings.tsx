import type { CodeWarning, CodeWarningKind } from '../../code/runner.ts';

const LABEL: Record<string, string> = {
  'board.code.ready': 'ready',
  'board.code.authorTurn': 'waiting on author',
  'board.code.reviewerTurn': 'reviewer turn',
};

/** Warnings that are not a failure: incomplete code is not running and
    the built-in function applies in full; code that no longer type-checks still
    runs. */
const STATE: Partial<Record<CodeWarningKind, string>> = {
  incomplete: 'is not running',
  types: 'has a type error',
};

/** Runner messages often end without a full stop; the fallback line follows. */
const sentence = (message: string) =>
  /[.!?]$/.test(message.trim()) ? message : `${message}.`;

/** What follows the message. A failing ready function keeps the built-in reason
    but plans nothing, so Set to ready sets the MR ready and skips the
    team's actions. */
function detailAfter(w: CodeWarning): string {
  if (w.kind === 'types') return ' It still runs.';
  if (w.kind === 'incomplete') return '';
  return w.key === 'board.code.ready'
    ? " Using the built-in function for now. Set to ready skips the team's actions."
    : ' Using the built-in function for now.';
}

/** One banner per team code warning: a function that fell back or is not
    running. */
export function CodeWarnings({ warnings }: { warnings: CodeWarning[] }) {
  return (
    <>
      {warnings.map(w => (
        <div
          key={`${w.key}:${w.kind}`}
          className="tui-banner"
          data-intent={STATE[w.kind] ? 'warn' : 'bad'}
          role={STATE[w.kind] ? 'status' : 'alert'}
        >
          <p className="tui-banner-title">
            ⚠ {LABEL[w.key] ?? w.key} code {STATE[w.kind] ?? 'failed'}
          </p>
          <p className="tui-banner-detail">
            {sentence(w.message)}
            {detailAfter(w)}
          </p>
        </div>
      ))}
    </>
  );
}
