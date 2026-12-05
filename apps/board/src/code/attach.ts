/// <reference path="./api.d.ts" />
// Wires the code runner into the board server: the team code it reads, the
// runner fixture mode uses, and the code attached to every served row.
import { loadSandbox } from '@mattstack/code-settings/sandbox';
import { readCode, type CodeRead } from '@mattstack/rt-client';
import { builtinRowCode } from './builtin.ts';
import {
  createCodeRunner,
  rowKey,
  type CodeRunner,
  type CodeWarning,
} from './runner.ts';
import type { ServedRow } from './to-code-mr.ts';
import { NO_CODE, type RowCode } from './types.ts';

const warnedKeys = new Set<string>();

function warnOnce(key: string, err: unknown): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(`board: ${key} unavailable, using the built-in function`, err);
}

/** Logs a broken read once and lets the runner see it: the runner runs the
    built-in function for that key. */
function readCodeLogged(key: string): CodeRead {
  try {
    return readCode(key);
  } catch (err) {
    warnOnce(key, err);
    throw err;
  }
}

export function createBoardCodeRunner(): CodeRunner {
  return createCodeRunner({
    readCode: readCodeLogged,
    sandbox: loadSandbox,
  });
}

/** Fixture mode runs no team code: every row gets the built-in results. */
export function fixtureCodeRunner(): CodeRunner {
  return createCodeRunner({
    readCode: () => ({ kind: 'none' }),
    sandbox: () => Promise.reject(new Error('fixture mode runs no team code')),
  });
}

export function codeCtx(o: {
  me: string | null;
  members: readonly { username: string }[];
  now?: Date;
}): CodeCtx {
  return {
    me: o.me,
    now: (o.now ?? new Date()).toISOString(),
    roster: o.members.map(m => m.username),
  };
}

/** `readyCanMatch` says whether the Ready and Not ready chips can mean
    anything: team code cannot be inspected, so it is true when team code
    answered ready; otherwise the built-in function, which reads a Slack
    post, decides, so it is whether this board posts to Slack. */
export async function attachCode<T extends ServedRow>(
  runner: CodeRunner,
  rows: T[],
  ctx: CodeCtx,
  opts: { slackEnabled?: boolean } = {}
): Promise<{
  mrs: (T & { code: RowCode })[];
  codeWarnings: CodeWarning[];
  readyCanMatch: boolean;
}> {
  let evaluation: Awaited<ReturnType<CodeRunner['evaluate']>>;
  try {
    evaluation = await runner.evaluate(rows, ctx);
  } catch (err) {
    // A host-side failure must not take the snapshot down with it.
    const message = err instanceof Error ? err.message : String(err);
    console.error('board: code evaluate failed', err);
    const codeWarnings: CodeWarning[] = [
      {
        key: 'board.code',
        kind: 'threw',
        message: `The board could not run its code checks: ${message}`,
        ownersOnly: false,
      },
    ];
    // The built-in results still stand; only when those fail too does a row
    // show nothing.
    try {
      return {
        mrs: rows.map(row => ({ ...row, code: builtinRowCode(row, ctx) })),
        codeWarnings,
        readyCanMatch: !!opts.slackEnabled,
      };
    } catch {
      return {
        mrs: rows.map(row => ({ ...row, code: NO_CODE })),
        codeWarnings,
        readyCanMatch: false,
      };
    }
  }
  const { byUrl, warnings, teamKeys } = evaluation;
  return {
    mrs: rows.map((row, i) => ({
      ...row,
      code: byUrl.get(rowKey(row, i)) ?? NO_CODE,
    })),
    codeWarnings: warnings,
    readyCanMatch: teamKeys.has('board.code.ready') || !!opts.slackEnabled,
  };
}

export type ReadyPlanAnswer =
  | { ok: true; plan: ReadyPlan; skipped?: string }
  | { ok: false; message: string };

/** The plan Set to ready carries out for one served row: the actions of
    the team's ready function, or the built-in function's plan. While the team's
    ready code fails the plan is empty and `skipped` says why, so the click
    still sets the MR ready and runs none of the team's actions. */
export async function readyPlanFor(
  runner: CodeRunner,
  loadRow: () => Promise<ServedRow>,
  ctx: CodeCtx
): Promise<ReadyPlanAnswer> {
  let answer: Awaited<ReturnType<CodeRunner['runOne']>>;
  try {
    answer = await runner.runOne('board.code.ready', await loadRow(), ctx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: `The board could not work out the ready plan: ${message}`,
    };
  }
  return answer.ok
    ? { ok: true, plan: (answer.value as ReadyConfig).actions }
    : {
        ok: true,
        plan: [],
        // The failure may be from another row, recorded by an earlier run.
        skipped:
          answer.warning.kind === 'load'
            ? `ready actions skipped: the team's ready code could not run (${answer.warning.message})`
            : `ready actions skipped: the team's ready code is failing (last error: ${answer.warning.message})`,
      };
}
