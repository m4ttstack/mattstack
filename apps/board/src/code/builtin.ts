/// <reference path="./api.d.ts" />
// The board's built-in functions, run on the host: what every key returns
// for a team with no code, and again whenever team code fails.
import authorTurn from './defaults/authorTurn.ts';
import ready from './defaults/ready.ts';
import reviewerTurn from './defaults/reviewerTurn.ts';
import { toCodeMR, type ServedRow } from './to-code-mr.ts';
import { capReadyReason, type RowCode } from './types.ts';

export function builtinRowCode(row: ServedRow, ctx: CodeCtx): RowCode {
  const mr = toCodeMR(row);
  const config = ready(mr, ctx);
  return {
    ready: config.ready === null ? null : capReadyReason(config.ready),
    plan: structuredClone(config.actions),
    authorTurn: authorTurn(mr, ctx),
    reviewerTurn: reviewerTurn(mr, ctx),
  };
}
