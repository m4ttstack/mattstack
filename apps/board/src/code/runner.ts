/// <reference path="./api.d.ts" />
// Runs the two board functions over the served rows: team code in the
// sandbox where a team has code, the built-in functions everywhere else,
// and the built-in functions again whenever team code fails.
import { createHash } from 'node:crypto';

import { checkCode, type Diagnostic } from '@mattstack/code-settings/check';
import {
  DEFAULT_LIMITS,
  type BatchResult,
  type Sandbox,
} from '@mattstack/code-settings/sandbox';
import type { CodeRead } from '@mattstack/rt-client';
import type { ReadyAction } from '../ready.ts';
import { AUTHOR_SIGNALS, REVIEWER_SIGNALS } from '../turn.ts';
import { API_TEXT } from './api-text.generated.ts';
import { builtinRowCode } from './builtin.ts';
import { toCodeMR, type ServedRow } from './to-code-mr.ts';
import {
  capReadyReason,
  CODE_KEYS,
  type CodeKey,
  type RowCode,
} from './types.ts';
import { CODE_API_VERSION } from './version.ts';

export type CodeWarningKind =
  'threw' | 'timeout' | 'memory' | 'load' | 'shape' | 'types' | 'incomplete';

export type CodeWarning = {
  key: string;
  message: string;
  kind: CodeWarningKind;
  /** Only an owner can act on it: the board shows it to owners alone. */
  ownersOnly: boolean;
};

export type CodeRunnerDeps = {
  /** A throw reads as no code. */
  readCode: (key: string) => CodeRead;
  sandbox: () => Promise<Sandbox>;
  /** Runs a saved file's type re-check off the request path. */
  schedule?: (fn: () => void) => void;
  /** Where a key's first fallback is logged; console.warn by default. */
  log?: (line: string) => void;
};

export type RunOneAnswer =
  | { ok: true; value: unknown; source: 'team' | 'builtin' }
  | { ok: false; warning: CodeWarning };

export type Evaluation = {
  byUrl: Map<string, RowCode>;
  warnings: CodeWarning[];
  /** The keys whose results came from team code on this run. */
  teamKeys: Set<CodeKey>;
};

export type CodeRunner = {
  evaluate(rows: ServedRow[], ctx: CodeCtx): Promise<Evaluation>;
  runOne(key: CodeKey, row: ServedRow, ctx: CodeCtx): Promise<RunOneAnswer>;
};

const KEYS = Object.keys(CODE_KEYS) as CodeKey[];

/** The RowCode fields a key's checked value fills. */
export function fill(key: CodeKey, value: unknown): Partial<RowCode> {
  switch (key) {
    case 'board.code.ready': {
      const config = value as ReadyConfig;
      return { ready: config.ready, plan: config.actions };
    }
    case 'board.code.turn': {
      const turn = value as TurnConfig;
      return { authorTurn: turn.author, reviewerTurn: turn.reviewer };
    }
  }
}

/** A row's code as the value `key` returns. */
export function read(key: CodeKey, code: RowCode): unknown {
  switch (key) {
    case 'board.code.ready':
      return { ready: code.ready, actions: code.plan } satisfies ReadyConfig;
    case 'board.code.turn':
      return {
        author: code.authorTurn,
        reviewer: code.reviewerTurn,
      } satisfies TurnConfig;
  }
}
const MESSAGE_CAP = 300;
const STALE_MS = 5 * 60_000;
const OWNERS_ONLY: ReadonlySet<CodeWarningKind> = new Set([
  'types',
  'incomplete',
]);
const GLOBALS = { CODE_API_VERSION };

export const isCodeKey = (key: unknown): key is CodeKey =>
  typeof key === 'string' && (KEYS as string[]).includes(key);

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
/** A row's key in byUrl: its url, or its place in the run when it has none,
    so two rows without a url never share a result. */
export const rowKey = (row: ServedRow, index: number) =>
  row.webUrl || `\0row:${index}`;
const urlOf = (row: ServedRow) => row.webUrl ?? '';

function cap(message: string): string {
  return message.length <= MESSAGE_CAP
    ? message
    : `${message.slice(0, MESSAGE_CAP - 3)}...`;
}

export function warning(
  key: string,
  kind: CodeWarningKind,
  message: string
): CodeWarning {
  return {
    key,
    kind,
    message: cap(message),
    ownersOnly: OWNERS_ONLY.has(kind),
  };
}

const INCOMPLETE: Record<'no-js' | 'no-ts' | 'stale', string> = {
  'no-js':
    "The compiled file is missing, so the board falls back. Save the code again on the console's settings page.",
  'no-ts':
    "The source file is missing, so the board falls back. Save the code again on the console's settings page.",
  stale:
    "The compiled file does not match its source, so the board falls back. Save the code again on the console's settings page.",
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const nonEmptyStrings = (v: unknown): v is string[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every(s => typeof s === 'string' && s.length > 0);

/** One action from the board's menu with only its own fields, or null. */
export function toAction(raw: unknown): ReadyAction | null {
  if (!isRecord(raw)) return null;
  switch (raw.kind) {
    case 'clearDraft':
    case 'slack':
    case 'notifyPeers':
      return { kind: raw.kind };
    case 'label':
      // GitLab takes labels as one comma-separated string, so a comma would split a name.
      return nonEmptyStrings(raw.names) &&
        raw.names.every(n => !n.includes(','))
        ? { kind: 'label', names: raw.names }
        : null;
    case 'reviewers':
      return nonEmptyStrings(raw.usernames)
        ? { kind: 'reviewers', usernames: raw.usernames }
        : null;
    case 'githubTeam':
      return typeof raw.slug === 'string' && raw.slug.length > 0
        ? { kind: 'githubTeam', slug: raw.slug }
        : null;
    default:
      return null;
  }
}

/** A failed check may say which part was wrong. */
type Valid = { ok: true; value: unknown } | { ok: false; why?: string };

const oneOf = (list: readonly string[], value: unknown): boolean =>
  value === null || (typeof value === 'string' && list.includes(value));

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Each key's return check. A plan keeps only the menu's fields, and one
    action outside the menu makes the whole result the wrong shape. */
const VALIDATE: Record<CodeKey, (value: unknown) => Valid> = {
  'board.code.ready': value => {
    if (!isPlainObject(value)) return { ok: false, why: 'it is not an object' };
    const keys = Object.keys(value);
    if (
      keys.length !== 2 ||
      !keys.includes('ready') ||
      !keys.includes('actions')
    )
      return { ok: false, why: 'it needs exactly ready and actions' };
    const { ready, actions } = value;
    if (ready !== null && typeof ready !== 'string')
      return { ok: false, why: 'ready is not a string or null' };
    if (!Array.isArray(actions))
      return { ok: false, why: 'actions is not a list' };
    const plan = actions.map(toAction);
    const bad = plan.findIndex(item => item === null);
    if (bad >= 0)
      return {
        ok: false,
        why: `action ${bad + 1} is not a valid board action`,
      };
    return {
      ok: true,
      value: {
        // A blank reason would draw a Ready mark with nothing to say: not ready.
        ready:
          ready === null || ready.trim() === '' ? null : capReadyReason(ready),
        actions: plan as ReadyPlan,
      } satisfies ReadyConfig,
    };
  },
  'board.code.turn': value => {
    if (!isPlainObject(value)) return { ok: false, why: 'it is not an object' };
    const keys = Object.keys(value);
    if (
      keys.length !== 2 ||
      !keys.includes('author') ||
      !keys.includes('reviewer')
    )
      return { ok: false, why: 'it needs exactly author and reviewer' };
    const { author, reviewer } = value;
    if (!oneOf(AUTHOR_SIGNALS, author))
      return { ok: false, why: 'author is not an author reason or null' };
    if (!oneOf(REVIEWER_SIGNALS, reviewer))
      return { ok: false, why: 'reviewer is not a reviewer reason or null' };
    return {
      ok: true,
      value: { author, reviewer } as TurnConfig,
    };
  },
};

function describe(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function runWithRetry(
  sandbox: Sandbox,
  js: string,
  inputs: CodeMR[],
  ctx: CodeCtx
): BatchResult {
  const once = () => sandbox.runBatch(js, inputs, ctx, DEFAULT_LIMITS, GLOBALS);
  const first = once();
  return !first.ok && first.kind === 'timeout' ? once() : first;
}

/** Runs `js` as `key` over `mrs` with the board's limits and return checks:
    a first timeout is retried once, and any failure is one warning. */
export function runCandidate(
  key: CodeKey,
  sandbox: Sandbox,
  js: string,
  mrs: { url: string; mr: CodeMR }[],
  ctx: CodeCtx
): { ok: true; values: unknown[] } | { ok: false; warning: CodeWarning } {
  let result: BatchResult;
  try {
    result = runWithRetry(
      sandbox,
      js,
      mrs.map(m => m.mr),
      ctx
    );
  } catch (err) {
    // A host-side throw (the runtime would not start) is this key's failure.
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      warning: warning(key, 'threw', `The code sandbox failed: ${message}`),
    };
  }
  if (!result.ok)
    return { ok: false, warning: warning(key, result.kind, result.error) };
  const values: unknown[] = [];
  for (const [i, raw] of result.values.entries()) {
    const checked = VALIDATE[key](raw);
    if (!checked.ok)
      return {
        ok: false,
        warning: warning(
          key,
          'shape',
          `Returned ${describe(raw)} for ${mrs[i]!.url}, which is not ${CODE_KEYS[key].returns}${checked.why ? `: ${checked.why}` : ''}`
        ),
      };
    values.push(checked.value);
  }
  return { ok: true, values };
}

type KeyState = {
  jsHash: string;
  failure: CodeWarning | null;
  /** When the failure was recorded (ctx.now); it expires STALE_MS later. */
  failedAt: number;
  cache: Map<string, { value: unknown; at: number }>;
};

type TypeState = { tsHash: string; warning: CodeWarning | null };

export function createCodeRunner(deps: CodeRunnerDeps): CodeRunner {
  const schedule =
    deps.schedule ??
    ((fn: () => void) => {
      setTimeout(fn, 0).unref?.();
    });
  const keys = new Map<CodeKey, KeyState>();
  const log = deps.log ?? ((line: string) => console.warn(line));

  function readCodeOf(key: CodeKey): CodeRead | null {
    try {
      return deps.readCode(key);
    } catch {
      return null;
    }
  }
  const types = new Map<CodeKey, TypeState>();

  function stateFor(key: CodeKey, js: string): KeyState {
    const jsHash = hash(js);
    let state = keys.get(key);
    if (state?.jsHash !== jsHash) {
      state = { jsHash, failure: null, failedAt: 0, cache: new Map() };
      keys.set(key, state);
    }
    return state;
  }

  // A saved .ts is checked against today's CodeMR once per change; a
  // failure warns owners but never stops the function.
  function recheckTypes(key: CodeKey, ts: string): CodeWarning | null {
    const tsHash = hash(ts);
    const known = types.get(key);
    if (known?.tsHash === tsHash) return known.warning;
    types.set(key, { tsHash, warning: null });
    schedule(() => {
      let diagnostics: Diagnostic[];
      try {
        diagnostics = checkCode(ts, API_TEXT, {
          params: ['CodeMR', 'CodeCtx'],
          returns: CODE_KEYS[key].returns,
        });
      } catch {
        return;
      }
      const current = types.get(key);
      if (current?.tsHash !== tsHash || diagnostics.length === 0) return;
      const first = diagnostics[0]!;
      current.warning = warning(
        key,
        'types',
        `The saved code no longer type-checks: line ${first.line}: ${first.message}`
      );
    });
    return null;
  }

  /** Whether the key is still on its recorded failure at `now`: a failure
      holds for STALE_MS, so a key retries at most once per window, and a
      transient timeout or one bad row recovers on its own. */
  function failing(state: KeyState, now: number): boolean {
    if (!state.failure) return false;
    if (Number.isFinite(now) && now - state.failedAt > STALE_MS) {
      state.failure = null;
      return false;
    }
    return true;
  }

  /** Runs one key's code over `mrs`; a failure is the key's warning until it expires. */
  function runKey(
    key: CodeKey,
    state: KeyState,
    sandbox: Sandbox,
    js: string,
    mrs: { url: string; mr: CodeMR }[],
    ctx: CodeCtx
  ): { ok: true; values: unknown[] } | { ok: false; warning: CodeWarning } {
    const ran = runCandidate(key, sandbox, js, mrs, ctx);
    if (!ran.ok) {
      // Once per failure: later runs take the fallback until it expires.
      state.failure = ran.warning;
      state.failedAt = Date.parse(ctx.now);
      log(
        `board: ${key} falls back to the built-in function: ${ran.warning.message}`
      );
    }
    return ran;
  }

  async function loadSandbox(): Promise<Sandbox | Error> {
    try {
      return await deps.sandbox();
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  return {
    async evaluate(rows, ctx) {
      const byUrl = new Map<string, RowCode>();
      rows.forEach((row, i) =>
        byUrl.set(rowKey(row, i), builtinRowCode(row, ctx))
      );
      const warnings: CodeWarning[] = [];
      const teamKeys = new Set<CodeKey>();
      const now = Date.parse(ctx.now);
      const seat = `${ctx.me ?? ''}\0${ctx.roster.join(',')}`;
      let mrs: { url: string; mr: CodeMR; rowKey: string }[] | null = null;
      let sandbox: Sandbox | Error | null = null;
      /** A failing ready function keeps the built-in reason and plans
          nothing, so Set to ready never carries out a plan the team's code
          replaced. */
      const failed = (key: CodeKey) => {
        if (key !== 'board.code.ready') return;
        for (const [url, code] of byUrl) byUrl.set(url, { ...code, plan: [] });
      };

      for (const key of KEYS) {
        const stored = readCodeOf(key) ?? { kind: 'none' as const };
        if (stored.kind === 'none') continue;
        if (stored.kind === 'incomplete') {
          warnings.push(warning(key, 'incomplete', INCOMPLETE[stored.why]));
          continue;
        }
        const typesWarning = recheckTypes(key, stored.ts);
        if (typesWarning) warnings.push(typesWarning);
        const state = stateFor(key, stored.js);
        if (failing(state, now)) {
          warnings.push(state.failure!);
          failed(key);
          continue;
        }
        sandbox ??= await loadSandbox();
        // Another run may have failed this key while this one waited.
        if (failing(state, now)) {
          warnings.push(state.failure!);
          failed(key);
          continue;
        }
        if (sandbox instanceof Error) {
          // One load warning, under the first key with code: ready leads
          // CODE_KEYS, so a failing ready function's banner says so.
          if (!warnings.some(w => w.kind === 'load'))
            warnings.push(
              warning(
                key,
                'load',
                `The code sandbox did not start: ${sandbox.message}`
              )
            );
          failed(key);
          continue;
        }
        mrs ??= rows.map((row, i) => {
          const mr = toCodeMR(row);
          return {
            url: rowKey(row, i),
            mr,
            rowKey: hash(`${JSON.stringify(mr)}\0${seat}`),
          };
        });
        const fresh = (entry: { at: number } | undefined) =>
          entry !== undefined &&
          Number.isFinite(now) &&
          now - entry.at <= STALE_MS;
        const pending = mrs.filter(m => !fresh(state.cache.get(m.rowKey)));
        if (pending.length > 0) {
          const ran = runKey(key, state, sandbox, stored.js, pending, ctx);
          if (!ran.ok) {
            state.cache.clear();
            warnings.push(ran.warning);
            failed(key);
            continue;
          }
          pending.forEach((m, i) =>
            state.cache.set(m.rowKey, { value: ran.values[i], at: now })
          );
        }
        // A /member evaluate sees one author's rows, so rows outside this
        // run keep their entries until they go stale.
        const kept = new Map<string, { value: unknown; at: number }>();
        for (const [rowKey, entry] of state.cache)
          if (fresh(entry)) kept.set(rowKey, entry);
        for (const m of mrs) {
          const entry = state.cache.get(m.rowKey)!;
          kept.set(m.rowKey, entry);
          const code = byUrl.get(m.url)!;
          byUrl.set(m.url, { ...code, ...fill(key, entry.value) });
        }
        state.cache = kept;
        teamKeys.add(key);
      }
      return { byUrl, warnings, teamKeys };
    },

    async runOne(key, row, ctx) {
      const got = readCodeOf(key);
      if (got?.kind !== 'ok')
        return {
          ok: true,
          value: read(key, builtinRowCode(row, ctx)),
          source: 'builtin',
        };
      const state = stateFor(key, got.js);
      const now = Date.parse(ctx.now);
      // Failing code runs nothing at click time: the built-in plan is what
      // the team's code replaced, so the click says why instead.
      if (failing(state, now)) return { ok: false, warning: state.failure! };
      const sandbox = await loadSandbox();
      if (failing(state, now)) return { ok: false, warning: state.failure! };
      if (sandbox instanceof Error)
        return {
          ok: false,
          warning: warning(
            key,
            'load',
            `The code sandbox did not start: ${sandbox.message}`
          ),
        };
      const ran = runKey(
        key,
        state,
        sandbox,
        got.js,
        [{ url: urlOf(row), mr: toCodeMR(row) }],
        ctx
      );
      if (!ran.ok) {
        state.cache.clear();
        return { ok: false, warning: ran.warning };
      }
      return { ok: true, value: ran.values[0], source: 'team' };
    },
  };
}
