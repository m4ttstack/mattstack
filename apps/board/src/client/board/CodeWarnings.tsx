import type { CodeWarning } from '../../code/runner.ts';
import { Sep } from './Sep.tsx';

const LABEL: Record<string, string> = {
  'board.code.ready': 'ready',
  'board.code.readyActions': 'ready actions',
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
            this team's ready and turn settings can move to team code
            <Sep />
            run <code>rt settings code convert</code>
          </div>
        ) : (
          <div
            key={`${w.key}:${w.kind}`}
            className="tui-banner"
            data-intent="bad"
            role="alert"
            title={w.message}
          >
            ⚠ team code for {LABEL[w.key] ?? w.key} isn't running, so the board
            uses the built-in rule
            <Sep />
            {w.message}
          </div>
        )
      )}
    </>
  );
}
