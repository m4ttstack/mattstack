/// <reference path="./api.d.ts" />

/** The four functions' results, attached to each served row. */
export type RowCode = {
  ready: string | null;
  plan: ReadyPlan;
  authorTurn: AuthorReason | null;
  reviewerTurn: ReviewerReason | null;
};

export type CodeKey =
  | 'board.code.ready'
  | 'board.code.readyActions'
  | 'board.code.authorTurn'
  | 'board.code.reviewerTurn';

/** Each key's default file under defaults/ and its declared return type. */
export const CODE_KEYS: Record<CodeKey, { file: string; returns: string }> = {
  'board.code.ready': { file: 'ready', returns: 'string | null' },
  'board.code.readyActions': { file: 'readyActions', returns: 'ReadyPlan' },
  'board.code.authorTurn': {
    file: 'authorTurn',
    returns: 'AuthorReason | null',
  },
  'board.code.reviewerTurn': {
    file: 'reviewerTurn',
    returns: 'ReviewerReason | null',
  },
};

export const READY_REASON_MAX = 80;

/** A ready reason longer than the Ready mark can show is cut, not refused. */
export function capReadyReason(reason: string): string {
  return reason.length <= READY_REASON_MAX
    ? reason
    : `${reason.slice(0, READY_REASON_MAX - 3)}...`;
}

/** What a row from an older server, which sends no code, reads as. */
export const NO_CODE: RowCode = Object.freeze({
  ready: null,
  plan: Object.freeze([]) as unknown as ReadyPlan,
  authorTurn: null,
  reviewerTurn: null,
});

export function codeOf(row: { code?: RowCode }): RowCode {
  return row.code ?? NO_CODE;
}
