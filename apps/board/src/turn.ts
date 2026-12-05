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
