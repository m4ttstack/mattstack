import type { CodeWarning, CodeWarningKind } from '../../code/runner.ts';

const LABEL: Record<string, string> = {
  'board.code.ready': 'ready',
  'board.code.authorTurn': 'waiting on author',
  'board.code.reviewerTurn': 'reviewer turn',
};

/** Warnings that are not a failure: held or incomplete code is not
    running and the old settings apply in full; code that no longer
    type-checks still runs. */
const STATE: Partial<Record<CodeWarningKind, string>> = {
  held: 'is not running',
  incomplete: 'is not running',
  types: 'has a type error',
};

/** Runner messages often end without a full stop; the fallback line follows. */
const sentence = (message: string) =>
  /[.!?]$/.test(message.trim()) ? message : `${message}.`;

/** What follows the message. A failing ready function keeps the old reason
    but plans nothing, so Set to ready sets the MR ready and skips the
    team's actions. */
function detailAfter(w: CodeWarning): string {
  if (w.kind === 'types') return ' It still runs.';
  if (w.kind === 'held' || w.kind === 'incomplete') return '';
  return w.key === 'board.code.ready'
    ? " Using the old settings for now. Set to ready skips the team's actions."
    : ' Using the old settings for now.';
}

/** One banner per team code warning: a function that fell back or is not
    running, or the owners' note that the team's old settings can move to code. */
export function CodeWarnings({ warnings }: { warnings: CodeWarning[] }) {
  return (
    <>
      {warnings.map(w =>
        w.kind === 'convert' ? (
          <div key={`${w.key}:convert`} className="tui-banner" role="status">
            <p className="tui-banner-title">
              ready and turn settings can move to code
            </p>
            <p className="tui-banner-detail">
              run <code>rt settings code convert</code>
            </p>
          </div>
        ) : (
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
        )
      )}
    </>
  );
}
