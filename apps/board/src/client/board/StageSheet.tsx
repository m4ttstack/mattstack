import { Fragment, useMemo, useState, type ReactNode } from 'react';

import {
  optionValue,
  type GateDomain,
  type GateSelections,
} from '@mattstack/gate-kit';
import type { GateItemDisplay } from '@mattstack/gate-kit/react';
import { Button, Markdown } from '@mattstack/tui-kit';
import type { GateRow } from '../../gates/store.ts';
import { gateContext, gateOrigin } from '../../gates/wait-meta.ts';
import type { BoardMRWithReview } from '../types.ts';
import { Disclosure, DisclosureHead } from './Disclosure.tsx';
import { ago } from './format.ts';
import { parseGateCtx, type GateCtx } from './gate-ctx.ts';
import type { GateFormState } from './GateForm.tsx';
import { MrCard } from './MrCard.tsx';
import { mrRef } from './MrLinks.tsx';
import { ReplyChoiceBody, SeverityPill, ThreadCard } from './RespondCards.tsx';
import { subjectRef } from './RespondGateHeader.tsx';
import { withSeps } from './Sep.tsx';
import { useSheetKeys } from './sheet-keys.ts';
import { sheetAnswers } from './sheet-payload.ts';
import {
  Choices,
  KeyCap,
  Note,
  ProseContext,
  reserveDock,
  SheetLost,
  SheetRows,
  SUBMIT_KEYS,
  type ChoiceState,
  type RowChip,
} from './SheetParts.tsx';
import { humanizeLabel, splitPaneScreen, stageDisplay } from './stage-gate.ts';

type Selection = string | string[] | undefined;

function answered(v: Selection): boolean {
  return Array.isArray(v) ? v.length > 0 : typeof v === 'string' && v !== '';
}

function written(
  q: GateItemDisplay,
  v: Selection,
  note: string | undefined
): boolean {
  return q.writeIn === true && !answered(v) && (note ?? '').trim() !== '';
}

const CHIP_LABEL_MAX = 24;

/** A pick by its option's name, or its value when the name would not fit
    the dock's chip. */
function shortPick(q: GateItemDisplay, value: string): RowChip {
  const choice = q.choices.find(c => c.value === value);
  const label = choice?.label ?? value;
  return {
    text: label.length <= CHIP_LABEL_MAX ? label : value,
    intent: 'accent',
    title: label,
  };
}

function pickChip(q: GateItemDisplay, v: Selection, note?: string): RowChip {
  if (written(q, v, note))
    return { text: 'wrote in', intent: 'accent', title: note!.trim() };
  if (q.multiple) {
    if (!Array.isArray(v)) return { text: '…', intent: 'muted' };
    if (v.length === 0) return { text: 'none', intent: 'muted' };
    if (v.length > 1) return { text: `${v.length} picked`, intent: 'accent' };
    return shortPick(q, v[0]!);
  }
  return typeof v === 'string' && v
    ? shortPick(q, v)
    : { text: '…', intent: 'muted' };
}

function dockRef(gate: GateRow, mr?: BoardMRWithReview): string {
  return mr ? mrRef(mr) : subjectRef(gate.subject);
}

/** When and where the gate opened: the rail's meta line, which also keeps a
    context card with no prose from standing empty. */
function openedMeta(gate: GateRow, mr?: BoardMRWithReview): ReactNode {
  const { worktree, paneId } = gateOrigin(gate) ?? {};
  return withSeps([
    mr ? null : gate.subject,
    `opened ${ago(new Date(gate.openedAt).toISOString(), Date.now())} ago`,
    worktree?.split('/').filter(Boolean).pop(),
    paneId,
  ]);
}

/** A multi's picks in its options' order: toggles record click order, but
    the wire answer lists them as the options do. */
function inOptionOrder(
  display: GateItemDisplay[],
  selections: GateSelections
): GateSelections {
  const ordered: GateSelections = { ...selections };
  for (const q of display) {
    const v = selections[q.name];
    if (!q.multiple || !Array.isArray(v)) continue;
    const picked = new Set(v);
    ordered[q.name] = q.choices
      .map(c => c.value)
      .filter(value => picked.has(value));
  }
  return ordered;
}

/** One question's card: its head, its own context (a thread card, a reply,
    or prose), its choices, and whatever the host puts under them. A
    read-only card shows a recorded answer with every input disabled. */
function QuestionCard({
  q,
  qctx,
  picks,
  readOnly = false,
  locked = false,
  replyText,
  children,
}: {
  q: GateItemDisplay;
  qctx: GateCtx | null;
  picks: ChoiceState;
  readOnly?: boolean;
  /** Read-only because this seat may not answer, not because it already
      did: the choices render out of reach. */
  locked?: boolean;
  /** The reply as posted, when it differs from a reply context's draft. */
  replyText?: string;
  children?: ReactNode;
}) {
  const thread = qctx?.shape === 'thread@1' ? qctx : null;
  const replies = qctx?.shape === 'replies@1' ? qctx.replies : null;
  const reply = qctx?.shape === 'reply@1' ? qctx : null;
  return (
    <section
      className="tui-gate-question"
      data-gate-ctx={thread ? 'thread' : replies ? 'replies' : undefined}
      data-readonly={readOnly || locked || undefined}
      data-locked={locked || undefined}
      aria-label={q.prompt}
    >
      <div className="tui-gate-question-head">
        <span className="tui-gate-question-label">{q.prompt}</span>
        {thread && <SeverityPill severity={thread.severity} />}
      </div>
      {thread ? (
        <ThreadCard ctx={thread} />
      ) : reply ? (
        <div className="tui-thread-card">
          <ReplyChoiceBody
            entry={{ ...reply, text: replyText ?? reply.text }}
            showFile={reply.file !== q.prompt}
          />
        </div>
      ) : (
        <ProseContext q={q} structured={qctx !== null} />
      )}
      <Choices
        q={q}
        form={picks}
        disabled={readOnly || locked}
        renderLabel={
          replies
            ? (value, chip) => {
                const entry = replies.find(r => r.thread === value);
                return entry ? (
                  <ReplyChoiceBody entry={entry}>{chip}</ReplyChoiceBody>
                ) : undefined;
              }
            : undefined
        }
      />
      {children}
    </section>
  );
}

/** The rail's decision context: an optional lead, the gate's prose context
    and when and where it opened. */
function ContextCard({
  gate,
  mr,
  context,
  children,
}: {
  gate: GateRow;
  mr?: BoardMRWithReview;
  context?: string;
  children?: ReactNode;
}) {
  return (
    <div className="tui-sheet-context-card">
      <span className="tui-sheet-context-label">decision context</span>
      {children}
      {context && (
        <div className="tui-sheet-context-reasoning">
          <Markdown unstyled linkTargetBlank>
            {context}
          </Markdown>
        </div>
      )}
      <p className="tui-sheet-context-meta">{openedMeta(gate, mr)}</p>
    </div>
  );
}

/** Every gate that is neither a respond nor a review gate: all of its
    questions at once in the main column, decided in any order; the rail
    holds the MR, the gate's context, and the docked answer. */
function StageSheetBody({
  gate,
  mr,
  form,
  context,
  readOnly,
  onContinue,
}: {
  gate: GateRow;
  mr?: BoardMRWithReview;
  form: GateFormState;
  /** The gate's own context as prose, when it has any. */
  context?: string;
  /** Shows this notice over the questions, which render out of reach,
      and drops everything that would answer the gate. */
  readOnly?: string;
  /** Retires a gate answered elsewhere from the queue. */
  onContinue: () => void;
}) {
  const display = useMemo(() => form.display.map(stageDisplay), [form.display]);
  const questionCtx = useMemo(
    () => new Map(gate.questions.map(q => [q.id, parseGateCtx(q.context)])),
    [gate.questions]
  );
  // The daemon rejects an answer that leaves any question out, and the
  // board has no way to answer one with no options.
  const answerable =
    display.length > 0 && gate.questions.every(q => q.options.length > 0);
  const payload = answerable
    ? sheetAnswers(
        gate,
        new Set(display.map(q => q.name)),
        inOptionOrder(display, form.selections),
        form.notes
      )
    : null;
  const done = display.filter(
    q =>
      answered(form.selections[q.name]) ||
      written(q, form.selections[q.name], form.notes[q.name])
  ).length;
  const count = display.length;
  const canSubmit = !readOnly && !form.lost && !form.busy && payload !== null;
  useSheetKeys({
    onSubmit: canSubmit ? () => void form.submit(payload) : undefined,
  });

  return (
    <div className="tui-sheet-body">
      <section className="tui-sheet-main">
        {readOnly && (
          <div className="tui-banner" role="note">
            {readOnly}
          </div>
        )}
        <div className="tui-sheet-list-head">
          <span className="tui-sheet-list-title">
            {humanizeLabel(gate.label)}: {count}{' '}
            {count === 1 ? 'question' : 'questions'}
          </span>
          <span className="tui-sheet-list-tally">
            {done} of {count} answered
          </span>
        </div>
        <div className="tui-respond-list">
          {display.map(q => (
            <QuestionCard
              key={q.name}
              q={q}
              qctx={questionCtx.get(q.name) ?? null}
              picks={form}
              locked={!!readOnly}
            >
              {!readOnly && <Note q={q} form={form} />}
            </QuestionCard>
          ))}
        </div>
      </section>
      <aside className="tui-sheet-rail">
        {form.lost ? (
          <SheetLost gate={gate} lost={form.lost} onContinue={onContinue} />
        ) : (
          <>
            <div className="tui-sheet-rail-scroll">
              {mr && <MrCard mr={mr} />}
              <ContextCard gate={gate} mr={mr} context={context} />
            </div>
            <div className="tui-sheet-dock" ref={reserveDock}>
              <div className="tui-sheet-dock-head">
                <h3 className="tui-sheet-dock-heading">
                  Answers on {dockRef(gate, mr)}
                </h3>
                {!readOnly && (
                  <button
                    type="button"
                    className="tui-sheet-reset"
                    onClick={() => form.resetAll()}
                  >
                    reset
                  </button>
                )}
              </div>
              <SheetRows
                card="answers"
                rows={display.map(q => ({
                  key: q.name,
                  text: q.prompt,
                  title: q.prompt,
                  chips: [
                    pickChip(q, form.selections[q.name], form.notes[q.name]),
                  ],
                }))}
              />
              {readOnly ? null : (
                <>
                  {!answerable && (
                    <p className="tui-sheet-dock-next">
                      This gate needs an answer the board can't give; answer it
                      in its pane.
                    </p>
                  )}
                  <Button
                    type="button"
                    variant="filled"
                    intent="accent"
                    size="lg"
                    className="tui-sheet-submit"
                    disabled={!canSubmit}
                    onClick={() => void form.submit(payload)}
                  >
                    {form.busy ? 'submitting…' : 'submit'}
                    {!form.busy && <KeyCap keys={SUBMIT_KEYS} onFill />}
                  </Button>
                  {form.failed && (
                    <span className="tui-gate-error">
                      submit failed... nothing was sent, try again
                    </span>
                  )}
                  {form.focusError && (
                    <span className="tui-gate-error">{form.focusError}</span>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

/** Falls back to the raw option string for a value this map doesn't know,
    so an unexpected daemon option still renders rather than vanishing. */
const PANE_ACTION_LABELS: Record<string, string> = {
  'focus-pane': 'focus pane',
  resume: 'resume',
  clear: 'clear',
  dismiss: 'dismiss',
  'log-in': 'log in',
  'logged-in': "I've logged in",
};

const actionLabel = (value: string) => PANE_ACTION_LABELS[value] ?? value;

/** `meta` comes off the facility gate row untyped. */
function paneReason(
  gate: GateRow
): 'blocked' | 'gone' | 'login-expired' | undefined {
  const reason = gate.meta?.reason;
  return reason === 'blocked' || reason === 'gone' || reason === 'login-expired'
    ? reason
    : undefined;
}

/** A pane-attention notice: the prompt the pane is stopped on, read as the
    terminal drew it, and one action per option on its single question.
    `focus-pane` answers the gate AND jumps into the pane: through
    `onFocusPane` when the gate names a domain and an MR, else the
    `/gate/focus` POST. */
function PaneSheetBody({
  gate,
  mr,
  form,
  onFocusPane,
  onContinue,
}: {
  gate: GateRow;
  mr?: BoardMRWithReview;
  form: GateFormState;
  onFocusPane: (mr: BoardMRWithReview, domain: GateDomain) => void;
  /** Retires a gate answered elsewhere from the queue. */
  onContinue: () => void;
}) {
  const [earlierOpen, setEarlierOpen] = useState(false);
  const screen = gateContext(gate) ?? '';
  const { prompt, earlier } = useMemo(() => splitPaneScreen(screen), [screen]);
  const reason = paneReason(gate);
  const gone = reason === 'gone';
  const login = reason === 'login-expired';
  const loginSent = login && typeof gate.meta?.loginStartedAt === 'number';
  const question = gate.questions[0];
  const questionId = question?.id ?? 'action';
  const values = (question?.options ?? []).map(optionValue);
  const preferred = login
    ? loginSent
      ? 'logged-in'
      : 'log-in'
    : gone
      ? 'resume'
      : 'focus-pane';
  const primary = values.includes(preferred) ? preferred : values[0];
  const others = values.filter(v => v !== primary);
  const paneRef =
    typeof gate.meta?.paneRef === 'string' ? gate.meta.paneRef : undefined;

  const answer = (value: string) => {
    void form.submit({ answers: { [questionId]: value } });
    if (value !== 'focus-pane' && value !== 'log-in') return;
    if (gate.domain && mr) onFocusPane(mr, gate.domain);
    else void form.focusGate();
  };
  useSheetKeys({
    onSubmit:
      primary !== undefined && !form.lost && !form.busy
        ? () => answer(primary)
        : undefined,
  });

  return (
    <div className="tui-sheet-body">
      <section className="tui-sheet-main">
        <div className="tui-sheet-list-head">
          <span className="tui-sheet-list-title">
            {login
              ? 'Claude login expired'
              : gone
                ? 'The pane is gone'
                : 'Pane waiting on a prompt'}
          </span>
        </div>
        <section className="tui-gate-question" aria-label="pane screen">
          <div className="tui-gate-question-head">
            <span className="tui-gate-question-label">
              {gone
                ? 'Its last screen'
                : login
                  ? 'Its screen'
                  : 'Claude Code is asking'}
            </span>
          </div>
          {prompt ? (
            <pre className="tui-pane-screen">{prompt}</pre>
          ) : (
            <p className="tui-thread-nothing">The pane sent no screen text.</p>
          )}
        </section>
        {earlier && (
          <div className="tui-pane-earlier">
            <DisclosureHead
              open={earlierOpen}
              label="earlier pane output"
              onToggle={() => setEarlierOpen(o => !o)}
            >
              <span>earlier pane output</span>
            </DisclosureHead>
            <Disclosure open={earlierOpen}>
              <pre className="tui-pane-screen">{earlier}</pre>
            </Disclosure>
          </div>
        )}
      </section>
      <aside className="tui-sheet-rail">
        {form.lost ? (
          <SheetLost gate={gate} lost={form.lost} onContinue={onContinue} />
        ) : (
          <>
            <div className="tui-sheet-rail-scroll">
              {mr && <MrCard mr={mr} />}
              <div className="tui-sheet-context-card">
                <span className="tui-sheet-context-label">
                  decision context
                </span>
                <p className="tui-sheet-context-reasoning">
                  {loginSent
                    ? 'Finish logging in from this pane. Every waiting pane on this account resumes once the login works; choose "I\'ve logged in" if it already has.'
                    : login
                      ? 'The Claude login expired, so every pane on this account stopped. Log in once from this pane and they all resume.'
                      : gone
                        ? "The agent's pane is gone."
                        : 'The agent stopped on a prompt only its pane can answer.'}
                </p>
                {(paneRef || reason) && (
                  <div className="tui-respond-chips">
                    {paneRef && (
                      <span className="tui-respond-chip" data-chip="pane">
                        {paneRef}
                      </span>
                    )}
                    {reason && (
                      <span
                        className="tui-respond-chip"
                        data-hue={gone ? undefined : 'amber'}
                        data-chip="reason"
                      >
                        {reason}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="tui-sheet-dock" ref={reserveDock}>
              <div className="tui-sheet-dock-head">
                <h3 className="tui-sheet-dock-heading">
                  Pane on {dockRef(gate, mr)}
                </h3>
              </div>
              {primary !== undefined && (
                <Button
                  type="button"
                  variant="filled"
                  intent="accent"
                  size="lg"
                  className="tui-sheet-submit"
                  disabled={form.busy}
                  onClick={() => answer(primary)}
                >
                  {actionLabel(primary)}
                  {!form.busy && <KeyCap keys={SUBMIT_KEYS} onFill />}
                </Button>
              )}
              {others.length > 0 && (
                <div className="tui-sheet-text-actions">
                  {others.map(value => (
                    <Fragment key={value}>
                      <button
                        type="button"
                        className="tui-sheet-text-action"
                        disabled={form.busy}
                        onClick={() => answer(value)}
                      >
                        {actionLabel(value)}
                      </button>
                    </Fragment>
                  ))}
                </div>
              )}
              {form.failed && (
                <span className="tui-gate-error">
                  submit failed... nothing was sent, try again
                </span>
              )}
              {form.focusError && (
                <span className="tui-gate-error">{form.focusError}</span>
              )}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

export {
  ContextCard,
  dockRef,
  paneReason,
  PaneSheetBody,
  pickChip,
  QuestionCard,
  StageSheetBody,
};
