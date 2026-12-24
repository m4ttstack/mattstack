export interface MrKey {
  repo: string;
  iid: number;
}
export interface Caller {
  sessionId: string;
  pane?: string;
}
export interface Owner {
  handle: string;
  name: string;
}
export interface Assignment {
  version: number;
  owner: Owner | null;
}
export interface OwnerCommands {
  'mr-owner:get': { payload: MrKey; data: Assignment };
  'mr-owner:claim': { payload: { key: MrKey; caller: Caller; created?: boolean }; data: Assignment };
  'mr-owner:set': { payload: { key: MrKey; handle: string | null; version: number }; data: Assignment };
}

export interface Registration {
  key: MrKey;
  responseId: string;
  agentId: string;
  mrUrl: string;
  person?: string;
}
export interface Attempt extends Registration {
  sessionId: string;
}
export interface ReviewScope {
  headSha: string;
  threads: { id: string; notes: { id: number; author: string; body: string }[] }[];
  revision: string;
}
export interface Projection extends Assignment {
  key: MrKey;
  /** Most recent registration, including a retired attempt eligible for explicit resume. */
  latestResponseId?: string;
  responseId?: string;
  result?: PublicResult;
}
export interface ConsultCommands {
  'consult:begin': {
    payload: { caller: Caller; input: Assessment | { consultationId: string } };
    data: ConsultResult;
  };
  'consult:open': { payload: { caller: Caller; input: { consultationId: string } }; data: Assessment };
  'consult:reply': {
    payload: { caller: Caller; input: { consultationId: string; reply: OwnerReply } };
    data: { accepted: boolean };
  };
  'consult:register': { payload: Registration & { resume?: boolean }; data: Attempt };
  'consult:retire': { payload: { responseId: string }; data: boolean };
  'consult:scope': { payload: { responseId: string; round: number }; data: ReviewScope };
  'consult:project': { payload: { keys: MrKey[] }; data: Projection[] };
}

export interface AssessmentRow {
  threadId: string;
  comment: string;
  verdict: string;
  action: 'fix' | 'reply' | 'skip';
  reason: string;
  draft?: string;
}
export interface Assessment {
  responseId: string;
  revision: string;
  rows: AssessmentRow[];
  parent?: string;
}
export type OwnerReply =
  | { agreeAll: true }
  | { agreeRest: true; exceptions: { threadId: string; reason: string; evidence?: string }[] };
export type ConsultFailure =
  | 'identity_unavailable'
  | 'owner_signed_out'
  | 'no_transcript'
  | 'resume_failed'
  | 'identity_mismatch'
  | 'delivery_failed';
export type ConsultResult = { consultationId: string; owner?: string } & (
  | { status: 'waiting'; next: 'wait'; phase: 'sent' | 'resuming' | 'acknowledged' }
  | { status: 'answered'; next: 'reconcile'; reply: OwnerReply }
  | { status: 'skipped'; next: 'continue'; reason: 'no_owner' | 'no_feedback' }
  | { status: 'failed'; next: 'continue'; reason: ConsultFailure; explanation: string }
  | { status: 'stale'; next: 'reassess'; reason: 'head_changed' | 'feedback_changed' }
);
export type PublicResult =
  | Exclude<ConsultResult, { status: 'answered' }>
  | Omit<Extract<ConsultResult, { status: 'answered' }>, 'reply'>;
