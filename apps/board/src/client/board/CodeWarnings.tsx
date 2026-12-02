import type { CodeWarning } from '../../code/runner.ts';

const LABEL: Record<string, string> = {
  'board.code.ready': 'ready',
  'board.code.authorTurn': 'waiting on author',
  'board.code.reviewerTurn': 'reviewer turn',
};

/** One banner per team code warning: a function that fell back, or the
    owners' note that the team's old settings can move to code. */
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
            data-intent="bad"
            role="alert"
          >
            <p className="tui-banner-title">
              ⚠ {LABEL[w.key] ?? w.key} code failed
            </p>
            <p className="tui-banner-detail">
              {w.message} Using the old settings for now.
              {w.key === 'board.code.ready' && ' Set to ready does nothing.'}
            </p>
          </div>
        )
      )}
    </>
  );
}
