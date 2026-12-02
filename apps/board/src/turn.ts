import { resolveTurnConfig } from './code/legacy.ts';

export { authorTurn, resolveTurnConfig, reviewerTurn } from './code/legacy.ts';

export const AUTHOR_SIGNALS = [
  'threads',
  'changesRequested',
  'conflicts',
  'rebase',
  'ciFailing',
  'readyToMerge',
] as const;
export type AuthorSignal = (typeof AUTHOR_SIGNALS)[number];

export const REVIEWER_SIGNALS = [
  'assigned',
  'approvalReset',
  'repliedThreads',
] as const;
export type ReviewerSignal = (typeof REVIEWER_SIGNALS)[number];

export interface TurnConfig {
  author: AuthorSignal[];
  reviewer: ReviewerSignal[];
}

export const ALL_TURN: TurnConfig = {
  author: [...AUTHOR_SIGNALS],
  reviewer: [...REVIEWER_SIGNALS],
};

/** The board.turn value after flipping one signal. Only the touched side is
    written, in canonical order; an untouched side and any other stored key
    stay as they were, so an unset side still means every signal. */
export function toggleTurnSignal<T extends string>(
  raw: unknown,
  side: 'author' | 'reviewer',
  all: readonly T[],
  signal: T
): Record<string, unknown> {
  const stored =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const current: readonly string[] = resolveTurnConfig(raw)[side];
  const next = all.filter(x =>
    x === signal ? !current.includes(signal) : current.includes(x)
  );
  return { ...stored, [side]: next };
}
