/// <reference path="./api.d.ts" />
// Runs the three board functions over the served rows: team code in the
// sandbox where a team has signed code, the old settings' computation
// everywhere else, and the old computation again whenever team code fails.
import { createHash } from 'node:crypto';

import { checkCode, type Diagnostic } from '@mattstack/code-settings/check';
import { CONVERSIONS } from '@mattstack/code-settings/convert';
import {
  DEFAULT_LIMITS,
  type BatchResult,
  type Sandbox,
} from '@mattstack/code-settings/sandbox';
import type { CodeRead } from '@mattstack/rt-client';
import { AUTHOR_SIGNALS, REVIEWER_SIGNALS } from '../turn.ts';
import { API_TEXT } from './api-text.generated.ts';
import { legacyRowCode, toAction, type LegacyRaw } from './legacy.ts';
import { toCodeMR, type ServedRow } from './to-code-mr.ts';
import {
  capReadyReason,
  CODE_KEYS,
  type CodeKey,
  type RowCode,
} from './types.ts';
import { CODE_API_VERSION } from './version.ts';

export type CodeWarningKind =
  | 'threw'
  | 'timeout'
  | 'memory'
  | 'load'
  | 'shape'
  | 'types'
  | 'incomplete'
  | 'held'
  | 'convert';

export type CodeWarning = {
  key: string;
  message: string;
  kind: CodeWarningKind;
  /** Only an owner can act on it: the board shows it to owners alone. */
  ownersOnly: boolean;
};

export type CodeRunnerDeps = {
  /** A throw reads as no code for running, and is never a convert prompt. */
  readCode: (key: string) => CodeRead;
  readLegacy: () => LegacyRaw;
  /** The old settings as the active team's own store holds them; drives the
      owners' convert warning. */
  readTeamLegacy?: () => LegacyRaw;
  sandbox: () => Promise<Sandbox>;
  /** Runs a saved file's type re-check off the request path. */
  schedule?: (fn: () => void) => void;
  /** Where a key's first fallback is logged; console.warn by default. */
  log?: (line: string) => void;
};

export type RunOneAnswer =
  | { ok: true; value: unknown; source: 'team' | 'legacy' }
  | { ok: false; warning: CodeWarning };

export type Evaluation = {
  byUrl: Map<string, RowCode>;
  warnings: CodeWarning[];
  /** The keys whose results came from team code on this run. */
  teamKeys: Set<CodeKey>;
  /** The old settings this run read, for what the board derives from them. */
  legacy: LegacyRaw;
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
    case 'board.code.authorTurn':
      return { authorTurn: value as AuthorReason | null };
    case 'board.code.reviewerTurn':
      return { reviewerTurn: value as ReviewerReason | null };
  }
}

/** A row's code as the value `key` returns. */
export function read(key: CodeKey, code: RowCode): unknown {
  switch (key) {
    case 'board.code.ready':
      return { ready: code.ready, actions: code.plan } satisfies ReadyConfig;
    case 'board.code.authorTurn':
      return code.authorTurn;
    case 'board.code.reviewerTurn':
      return code.reviewerTurn;
  }
}
const MESSAGE_CAP = 300;
const STALE_MS = 5 * 60_000;
const OWNERS_ONLY: ReadonlySet<CodeWarningKind> = new Set([
  'types',
  'incomplete',
  'convert',
]);
const GLOBALS = { CODE_API_VERSION };
const CONVERT_MESSAGE =
  "This team's ready and turn settings can move to code: rt settings code convert";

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

/** A failed check may say which part was wrong. */
type Valid = { ok: true; value: unknown } | { ok: false; why?: string };

const oneOf =
  (list: readonly string[]) =>
  (value: unknown): Valid =>
    value === null || (typeof value === 'string' && list.includes(value))
      ? { ok: true, value }
      : { ok: false };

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
        why: `action ${bad + 1} is not one of the board's actions`,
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
  'board.code.authorTurn': oneOf(AUTHOR_SIGNALS),
  'board.code.reviewerTurn': oneOf(REVIEWER_SIGNALS),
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
        `board: ${key} falls back to the old settings: ${ran.warning.message}`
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
      const raw = deps.readLegacy();
      const byUrl = new Map<string, RowCode>();
      rows.forEach((row, i) =>
        byUrl.set(rowKey(row, i), legacyRowCode(row, ctx, raw))
      );
      const warnings: CodeWarning[] = [];
      const teamKeys = new Set<CodeKey>();
      const now = Date.parse(ctx.now);
      const seat = `${ctx.me ?? ''}\0${ctx.roster.join(',')}`;
      let mrs: { url: string; mr: CodeMR; rowKey: string }[] | null = null;
      let sandbox: Sandbox | Error | null = null;
      const kinds = new Map<CodeKey, CodeRead['kind'] | 'unreadable'>();
      /** A failing ready function keeps the old reason and plans nothing,
          so Set to ready never carries out a plan the team's code replaced. */
      const failed = (key: CodeKey) => {
        if (key !== 'board.code.ready') return;
        for (const [url, code] of byUrl) byUrl.set(url, { ...code, plan: [] });
      };

      for (const key of KEYS) {
        const got = readCodeOf(key);
        const stored = got ?? { kind: 'none' as const };
        kinds.set(key, got === null ? 'unreadable' : got.kind);
        if (stored.kind === 'none' || stored.kind === 'unsigned') continue;
        if (stored.kind === 'held') {
          warnings.push(
            warning(
              key,
              'held',
              "Signed org data is holding this team's code, so the board falls back."
            )
          );
          continue;
        }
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
      // A key counts once its old value would convert to code and the team
      // has none: a held key may hold code, and an unsigned org takes none.
      // A read that threw may hide code, so it never counts as none.
      const without = CONVERSIONS.filter(c => kinds.get(c.key) === 'none');
      const signed = ![...kinds.values()].includes('unsigned');
      if (signed && without.length > 0 && deps.readTeamLegacy) {
        const teamRaw = deps.readTeamLegacy();
        if (without.some(c => c.generate(teamRaw) !== null))
          warnings.push(warning('board.code', 'convert', CONVERT_MESSAGE));
      }
      return { byUrl, warnings, teamKeys, legacy: raw };
    },

    async runOne(key, row, ctx) {
      const legacy = (): RunOneAnswer => ({
        ok: true,
        value: read(key, legacyRowCode(row, ctx, deps.readLegacy())),
        source: 'legacy',
      });
      const got = readCodeOf(key);
      if (got?.kind !== 'ok') return legacy();
      const state = stateFor(key, got.js);
      const now = Date.parse(ctx.now);
      // Failing code runs nothing at click time: the old plan is what the
      // team's code replaced, so the click says why instead.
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
