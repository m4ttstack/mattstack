/// <reference path="./api.d.ts" />
// Wires the code runner into the board server: the settings it reads, the
// runner fixture mode uses, and the code attached to every served row.
import { loadSandbox } from '@mattstack/code-settings/sandbox';
import {
  getSetting,
  readCode,
  teamBoardSettings,
  type CodeRead,
} from '@mattstack/rt-client';
import {
  legacyRowCode,
  readyCanMatch,
  resolveReadyRules,
  type LegacyRaw,
} from './legacy.ts';
import {
  createCodeRunner,
  rowKey,
  type CodeRunner,
  type CodeWarning,
} from './runner.ts';
import type { ServedRow } from './to-code-mr.ts';
import { NO_CODE, type RowCode } from './types.ts';

const LEGACY_KEYS = {
  ready: 'board.ready',
  readyActions: 'board.readyActions',
  turn: 'board.turn',
} as const;

const warnedKeys = new Set<string>();

/** Test-only: lets a test watch the once-per-key warning. */
export function resetLegacyWarnings(): void {
  warnedKeys.clear();
}

function warnOnce(key: string, err: unknown): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(`board: ${key} unavailable, using its default`, err);
}

/** Read per request, never cached, so a `rt settings set` lands on the next
    poll. A key that cannot be read reads as unset, which is its default. */
export function readLegacySettings(
  resolve: (key: string) => { value: unknown } = key =>
    getSetting<unknown>(key),
  warn: (key: string, err: unknown) => void = warnOnce
): LegacyRaw {
  const read = (key: string): unknown => {
    try {
      return resolve(key).value;
    } catch (err) {
      warn(key, err);
      return undefined;
    }
  };
  return {
    ready: read(LEGACY_KEYS.ready),
    readyActions: read(LEGACY_KEYS.readyActions),
    turn: read(LEGACY_KEYS.turn),
  };
}

const NOTHING_SET: LegacyRaw = {
  ready: undefined,
  readyActions: undefined,
  turn: undefined,
};

/** The old settings as the active team's own store holds them: what
    `rt settings code convert` reads. A store that cannot be read reads as
    nothing set, which asks owners for nothing. */
export function readTeamLegacySettings(
  read: () => LegacyRaw = () => teamBoardSettings(),
  warn: (key: string, err: unknown) => void = warnOnce
): LegacyRaw {
  try {
    return read();
  } catch (err) {
    warn('board.code', err);
    return NOTHING_SET;
  }
}

/** Logs a broken read once and lets the runner see it: the runner runs the
    old computation for that key and never reads it as a key without code. */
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
    readLegacy: () => readLegacySettings(),
    readTeamLegacy: () => readTeamLegacySettings(),
    sandbox: loadSandbox,
  });
}

/** Fixture mode reads no settings and runs no team code: every row gets the
    built-in results under default settings. */
export function fixtureCodeRunner(): CodeRunner {
  return createCodeRunner({
    readCode: () => ({ kind: 'none' }),
    readLegacy: () => ({
      ready: undefined,
      readyActions: undefined,
      turn: undefined,
    }),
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
    answered ready; otherwise it is the old rule's answer on this board. */
export async function attachCode<T extends ServedRow>(
  runner: CodeRunner,
  rows: T[],
  ctx: CodeCtx,
  opts: { slackEnabled?: boolean; readLegacy?: () => LegacyRaw } = {}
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
    // The old settings' results still stand; only when those cannot be read
    // either does a row show nothing.
    try {
      const raw = (opts.readLegacy ?? (() => readLegacySettings()))();
      return {
        mrs: rows.map(row => ({ ...row, code: legacyRowCode(row, ctx, raw) })),
        codeWarnings,
        readyCanMatch: readyCanMatch(
          resolveReadyRules(raw.ready, raw.readyActions),
          !!opts.slackEnabled
        ),
      };
    } catch {
      return {
        mrs: rows.map(row => ({ ...row, code: NO_CODE })),
        codeWarnings,
        readyCanMatch: false,
      };
    }
  }
  const { byUrl, warnings, teamKeys, legacy } = evaluation;
  return {
    mrs: rows.map((row, i) => ({
      ...row,
      code: byUrl.get(rowKey(row, i)) ?? NO_CODE,
    })),
    codeWarnings: warnings,
    readyCanMatch:
      teamKeys.has('board.code.ready') ||
      readyCanMatch(
        resolveReadyRules(legacy.ready, legacy.readyActions),
        !!opts.slackEnabled
      ),
  };
}

export type ReadyPlanAnswer =
  | { ok: true; plan: ReadyPlan; skipped?: string }
  | { ok: false; message: string };

/** The plan Set to ready carries out for one served row: the actions of
    the team's ready function, or the old settings' plan. While the team's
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
