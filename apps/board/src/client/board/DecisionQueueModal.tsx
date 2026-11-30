import { useEffect, useId, useMemo, useRef, useState } from 'react';

import {
  answeredGateSummary,
  domainForKind,
  type GateDomain,
} from '@mattstack/gate-kit';
import { clearGateDraft, readGateDraft } from '@mattstack/gate-kit/react';
import { Button, CHECK_ICON, Chip, Icon } from '@mattstack/tui-kit';
import type { GateRow } from '../../gates/store.ts';
import { gateContext } from '../../gates/wait-meta.ts';
import type { BoardMRWithReview, ExecutorState } from '../types.ts';
import { AnsweredSheetBody } from './AnsweredSheet.tsx';
import { boardsInConsole } from './boards-gate.ts';
import { joinBullet } from './bullet.ts';
import { cleanTitle, signOff } from './format.ts';
import { parseGateCtx, type PlanCtx, type PostCtx } from './gate-ctx.ts';
import { useGateForm } from './GateForm.tsx';
import { GateSheet, type GateSheetQueue } from './GateSheet.tsx';
import { mrRef } from './MrLinks.tsx';
import { postPicks } from './respond-post.ts';
import { RespondSheetBody } from './RespondSheet.tsx';
import {
  reviewFindingIds,
  reviewPredecessor,
  seedReviewDraft,
} from './review-draft-seed.ts';
import { isReviewSheetGate, paneContext } from './review-gate.ts';
import { ReviewGateSheet, type AskQuestion } from './ReviewGateSheet.tsx';
import { Sep } from './Sep.tsx';
import { paneReason, PaneSheetBody, StageSheetBody } from './StageSheet.tsx';

/** One pip per queued gate. */
export type TriageGateState = 'done' | 'active' | 'todo';

/** The gate's own state chips, on the head's action strip. */
function GateStateChips({ gate }: { gate: GateRow }) {
  return (
    <>
      {gate.status === 'parked' && (
        <Chip intent="warn" variant="outline" uppercase data-gate="parked">
          parked
        </Chip>
      )}
      {gate.escalatedAt != null && (
        <Chip intent="warn" variant="outline" uppercase data-gate="escalated">
          escalated
        </Chip>
      )}
    </>
  );
}

/** The queue-hosted face of one gate, the only place a gate's form mounts.
    Every face renders in the full-screen `GateSheet`: a structured
    review-post gate routes to `ReviewGateSheet`, a plan@1 or post@1 respond
    gate to `RespondSheetBody`, a pane-attention notice to `PaneSheetBody`,
    every other open gate to `StageSheetBody`, and an answered gate to
    `AnsweredSheetBody`. Gate-level actions (focus pane) ride the head, and
    queue nav (previous gate, pips, count, next gate) sits in the head's
    right. The host owns the queue itself. */
function DecisionQueueModal({
  gate,
  mr,
  position,
  states,
  nextPeek,
  onClose,
  onNext,
  onBack,
  canBack = position > 1,
  canNext = position < states.length,
  onFocusPane,
  onDropReview,
  onAnswered,
  onContinue,
  onLostChange,
  readOnly: seatReadOnly,
  self,
  onAskQuestion,
}: {
  gate: GateRow & { executor?: ExecutorState };
  /** Absent for a non-MR gate (queueExtras) -- the strip and face below
      render off `gate` alone rather than crash on a missing MR. */
  mr?: BoardMRWithReview;
  /** 1-based place of the active gate in the queue. */
  position: number;
  /** One entry per queued gate, in queue order. */
  states: TriageGateState[];
  /** "!ref • title" glance at the gate after this one; omit on the last. */
  nextPeek?: string;
  onClose: () => void;
  onNext: () => void;
  /** Returns to the previous gate in queue order; a no-op at the first. */
  onBack: () => void;
  /** Whether each chevron has a gate to land on; answered gates leave the
      queue, so position alone overstates it. */
  canBack?: boolean;
  canNext?: boolean;
  onFocusPane: (mr: BoardMRWithReview, domain: GateDomain) => void;
  /** Closes the MR's review gates without posting. */
  onDropReview?: (mr: BoardMRWithReview) => Promise<unknown>;
  onAnswered: () => void;
  onContinue: () => void;
  /** Fires when the CAS-loss face flips on or off, so the host can hold the
      queue on this gate while it's showing. */
  onLostChange?: (lost: boolean) => void;
  /** Set when the seat cannot answer this gate (gateReadOnlyReason): the
      face shows the questions and says why, with no form to submit. */
  readOnly?: string | null;
  /** The seat's username, for the avatar beside "you" in a sheet. */
  self?: string | null;
  /** Types a question about one review finding into the review pane,
      through the board's launch flow; resolves whether the pane took it. */
  onAskQuestion?: AskQuestion;
}) {
  const paneGone = gate.executor === 'gone';
  const context = gateContext(gate);
  const headerCtx = useMemo((): PlanCtx | PostCtx | null => {
    const ctx = parseGateCtx(context);
    return ctx?.shape === 'plan@1' || ctx?.shape === 'post@1' ? ctx : null;
  }, [context]);
  const boards = useMemo(
    () => boardsInConsole(gate.gateId, context, window.location),
    [gate.gateId, context]
  );
  const proseContext = useMemo(
    () => (boards ? boards.context : paneContext(context)),
    [boards, context]
  );
  const readOnly = seatReadOnly ?? boards?.readOnly ?? null;
  // A respond-post gate whose contexts were all flattened to prose still
  // carries its per-thread questions; the sheet takes it without a reviewer.
  const sheetCtx = useMemo((): PlanCtx | PostCtx | null => {
    if (headerCtx) return headerCtx;
    if (gate.kind !== 'respond-post') return null;
    const picks = postPicks(gate.questions);
    return picks.length > 0
      ? { shape: 'post@1', reviewer: '', replies: picks.length, fixes: [] }
      : null;
  }, [headerCtx, gate.kind, gate.questions]);
  const isReviewSheet = useMemo(() => isReviewSheetGate(gate), [gate]);
  const answered = gate.status === 'answered';
  const actionable = gate.status === 'open' || gate.status === 'parked';
  // A review gate the agent re-raised after revising a finding starts from
  // the draft the reviewer left on the gate it superseded.
  const predecessor = isReviewSheet
    ? reviewPredecessor(gate, mr?.reviewRevision)
    : undefined;
  const form = useGateForm(gate, onAnswered, {
    readOnly: Boolean(readOnly),
    ...(predecessor
      ? {
          seed: () =>
            seedReviewDraft(readGateDraft(predecessor.previousGateId), {
              findingIds: reviewFindingIds(gate),
              previousFindingIds: predecessor.previousFindingIds,
              revisedIds: predecessor.changedIds,
            }),
        }
      : {}),
  });
  // The seed is read on the first render only, so a predecessor named later
  // was never read: its draft stays. The one read is done with once this
  // gate's own draft has saved; a save can fail on storage quota.
  const seededFrom = useRef(predecessor?.previousGateId);
  const seededGateId = useRef(gate.gateId);
  useEffect(() => {
    if (seededFrom.current && readGateDraft(seededGateId.current))
      clearGateDraft(seededFrom.current);
  }, []);
  const deliveryStuck = answered && gate.delivery?.outcome === 'stuck';
  const executionUnassigned = answered && gate.execution === 'unassigned';
  const reason = gate.kind === 'pane-attention' ? paneReason(gate) : undefined;
  const tag =
    reason === 'login-expired'
      ? 'login expired'
      : reason
        ? `pane ${reason}`
        : gate.label;

  useEffect(() => {
    onLostChange?.(form.lost !== null);
  }, [form.lost, onLostChange]);

  const queue: GateSheetQueue = {
    index: position - 1,
    total: states.length,
    states,
    canPrev: canBack,
    canNext,
    onPrev: onBack,
    onNext,
    nextPeek,
  };

  const actions = (stateChips: boolean) => (
    <>
      {/* A parked gate has no pane: the board closed it on park, and the
            recorded answer is what brings it back (resumeParkedGate). The
            button stays so the head never rearranges, disabled with the
            reason, as it is when the reconciler reports the pane gone. */}
      {gate.status === 'parked' ? (
        <Button
          type="button"
          variant="subtle"
          intent="accent"
          size="sm"
          disabled
          title="parked: answering this gate resumes its pane"
        >
          focus pane
        </Button>
      ) : (
        <Button
          type="button"
          variant="subtle"
          intent="accent"
          size="sm"
          disabled={!form.originFocusable || form.focusBusy || paneGone}
          title={
            paneGone
              ? 'pane is gone'
              : form.originFocusable
                ? 'jump into the pane behind this gate'
                : 'no origin on this gate'
          }
          onClick={() => void form.focusGate()}
        >
          focus pane
        </Button>
      )}
      {stateChips && <GateStateChips gate={gate} />}
    </>
  );

  if (readOnly) {
    return (
      <GateSheet
        variant="stage"
        ariaLabel="decision queue"
        queue={queue}
        tag={gate.label}
        onClose={onClose}
        actions={<GateStateChips gate={gate} />}
      >
        <StageSheetBody
          gate={gate}
          mr={mr}
          form={form}
          context={proseContext}
          readOnly={readOnly}
          onContinue={onContinue}
        />
      </GateSheet>
    );
  }

  // An answered review-post gate, stuck or not, goes to the answered sheet:
  // the review sheet only builds a fresh answer.
  if (isReviewSheet && actionable) {
    return (
      <ReviewGateSheet
        gate={gate}
        mr={mr}
        onAskQuestion={onAskQuestion}
        paneGone={paneGone}
        form={form}
        queue={queue}
        onClose={onClose}
        onContinue={onContinue}
        onFocusPane={onFocusPane}
        onDropReview={onDropReview}
        self={self}
      />
    );
  }

  if (sheetCtx && actionable) {
    return (
      <GateSheet
        variant="respond"
        ariaLabel="decision queue"
        queue={queue}
        tag={gate.label}
        onClose={onClose}
        actions={actions(headerCtx !== null)}
      >
        <RespondSheetBody
          gate={gate}
          mr={mr}
          ctx={sheetCtx}
          {...(headerCtx ? {} : { frame: proseContext ?? '' })}
          form={form}
          onContinue={onContinue}
        />
      </GateSheet>
    );
  }

  if (actionable && gate.kind === 'pane-attention') {
    return (
      <GateSheet
        variant="pane"
        ariaLabel="decision queue"
        queue={queue}
        tag={tag}
        onClose={onClose}
        actions={actions(true)}
      >
        <PaneSheetBody
          gate={gate}
          mr={mr}
          form={form}
          onFocusPane={onFocusPane}
          onContinue={onContinue}
        />
      </GateSheet>
    );
  }

  if (actionable) {
    return (
      <GateSheet
        variant="stage"
        ariaLabel="decision queue"
        queue={queue}
        tag={gate.label}
        onClose={onClose}
        actions={actions(true)}
      >
        <StageSheetBody
          gate={gate}
          mr={mr}
          form={form}
          context={proseContext}
          onContinue={onContinue}
        />
      </GateSheet>
    );
  }

  return (
    <GateSheet
      variant="answered"
      ariaLabel="decision queue"
      queue={queue}
      tag={tag}
      onClose={onClose}
      actions={actions(true)}
    >
      <AnsweredSheetBody
        gate={gate}
        mr={mr}
        form={form}
        state={
          deliveryStuck
            ? 'stuck'
            : executionUnassigned
              ? 'unassigned'
              : 'answered'
        }
        context={proseContext}
        respondCtx={headerCtx ?? undefined}
        onContinue={onContinue}
      />
    </GateSheet>
  );
}

/** One decided gate on the finished face. The outcome waits on the poll: a
    row that does not carry its answer yet reads plain "answered". A gate
    answered on another surface lands here too (the queue retires it), so
    its decider is named. */
function DecidedRow({ gate, mr }: { gate: GateRow; mr?: BoardMRWithReview }) {
  const outcome = gate.answers
    ? answeredGateSummary({
        subject: gate.subject,
        kind: gate.kind,
        status: gate.status,
        questions: gate.questions,
        answer: {
          answers: gate.answers,
          by: gate.answeredBy,
          answeredAt: gate.answeredAt,
        },
      }).outcome
    : null;
  const title = mr ? cleanTitle(mr.title) : null;
  // 'board' is the `by` gates/answer.ts stamps on this board's own answers.
  const by =
    outcome !== null && gate.answeredBy && gate.answeredBy !== 'board'
      ? `by ${gate.answeredBy}`
      : null;
  return (
    <li className="tui-triage-done-row">
      {mr && <span className="tui-triage-done-ref">{mrRef(mr)}</span>}
      <span className="tui-respond-chip">
        {domainForKind(gate.kind) ?? gate.kind.replaceAll('-', ' ')}
      </span>
      {title !== null ? (
        <span className="tui-triage-done-title" title={title}>
          {title}
        </span>
      ) : (
        <span className="tui-triage-done-subject" title={gate.subject}>
          {gate.subject}
        </span>
      )}
      <span
        className="tui-triage-done-outcome"
        title={outcome === null ? undefined : joinBullet([outcome, by])}
        data-pending={outcome === null ? 'true' : undefined}
      >
        {outcome ?? 'answered'}
        {by && (
          <span className="tui-triage-done-by">
            <Sep />
            {by}
          </span>
        )}
      </span>
    </li>
  );
}

/** The queue's terminal face, shown once no gate is left active: what this
    session decided, in the order it was decided. */
function DecisionQueueComplete({
  decided,
  onClose,
}: {
  decided: Array<{ gate: GateRow; mr?: BoardMRWithReview }>;
  onClose: () => void;
}) {
  const doneRef = useRef<HTMLButtonElement | null>(null);
  // GateSheet focuses itself on mount; a child's effect runs before its
  // parent's, so this lands after it and Enter closes.
  useEffect(() => {
    doneRef.current?.focus();
  }, []);
  const [hour] = useState(() => new Date().getHours());
  const recapId = useId();
  const count = decided.length;
  return (
    <GateSheet
      variant="triage"
      ariaLabel="decision queue complete"
      onClose={onClose}
    >
      <div className="tui-triage-sheet-body">
        <div className="tui-triage-done">
          <span className="tui-triage-done-badge">
            <Icon d={CHECK_ICON} width="22" height="22" />
          </span>
          <h2 className="tui-triage-done-heading">Queue cleared</h2>
          <p className="tui-triage-done-counts">
            {count === 1 ? '1 decision' : `${count} decisions`} this session.{' '}
            {signOff(hour)}
          </p>
          {count > 0 && (
            <section
              className="tui-sheet-context-card tui-triage-done-recap"
              aria-labelledby={recapId}
            >
              <span id={recapId} className="tui-sheet-context-label">
                decided this session
              </span>
              <ol className="tui-triage-done-list">
                {decided.map(({ gate, mr }) => (
                  <DecidedRow key={gate.gateId} gate={gate} mr={mr} />
                ))}
              </ol>
            </section>
          )}
          <Button
            ref={doneRef}
            type="button"
            className="tui-triage-done-action"
            variant="filled"
            intent="accent"
            size="lg"
            onClick={onClose}
          >
            done
          </Button>
        </div>
      </div>
    </GateSheet>
  );
}

export { DecisionQueueComplete, DecisionQueueModal };
