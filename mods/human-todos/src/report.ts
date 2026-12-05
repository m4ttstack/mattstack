import type { EngineInterface, PromptSubmitInput, PromptSubmitResult } from 'claude-code'

import type { Todo } from '../types'
import { send } from './forward'
import { TITLE, newToken, tail } from './items'
import { writeRunLog } from './logs'
import { syncSpinner } from './spinner'
import { addNotice, addNoticeIn, dropNotices, listNotices, patchSame, patchTodo } from './store'

// `spill` is the output a local run held before `outputTail`, as writeRunLog takes it.
export type Outcome =
  | { kind: 'done' | 'skipped' }
  | { kind: 'message'; text: string; done: boolean }
  | { kind: 'ran'; exitCode: number; outputTail: string; spill?: string | null }
  | { kind: 'stopped'; outputTail: string; spill?: string | null }
  | { kind: 'ended'; outputTail: string }

const SETTLED = { liveTail: undefined, isStopping: false }

// Where a run's whole output went, for the agent to Read: one line in the timeline, not a fenced dump.
// `log` is the file's path, `undefined` for no output, and `null` when there was output but it could not be saved.
const outputLine = (log: string | null | undefined) => (log === undefined ? '(no output)' : (log ?? '(the output could not be saved)'))

export function settle(todo: Todo, outcome: Outcome, log?: string | null): { patch: Partial<Todo>; text: string } {
  // The agent wrote these words, so they are escaped: none can close its quote and read as the user's.
  const who = `#${todo.id} ${JSON.stringify(todo.title)}`
  const output = `Output: ${outputLine(log)}`
  switch (outcome.kind) {
    case 'done':
      return { patch: { status: 'done' }, text: todo.kind !== 'run' && todo.doneLabel ? `${who}: the user pressed ${JSON.stringify(todo.doneLabel)} (done).` : `${who}: the user marked it done.` }
    case 'skipped':
      return { patch: { status: 'skipped' }, text: `${who}: the user dismissed it.` }
    case 'message':
      return outcome.done
        ? { patch: { status: 'done' }, text: `${who}: the user marked it done and says: ${outcome.text}` }
        : { patch: {}, text: `${who}: the user says: ${outcome.text}` }
    case 'ran': {
      const outputTail = tail(outcome.outputTail)
      return {
        patch: { ...SETTLED, status: outcome.exitCode === 0 ? 'done' : 'failed', exitCode: outcome.exitCode, outputTail },
        text: `The user ran ${who} from the pane: exit ${outcome.exitCode}. ${output}`,
      }
    }
    case 'stopped':
      return {
        patch: { ...SETTLED, status: 'open', outputTail: tail(outcome.outputTail), note: 'Stopped' },
        text: `The user stopped ${who} before it finished. It is open again. ${output}`,
      }
    case 'ended':
      return {
        patch: { ...SETTLED, status: 'open', outputTail: tail(outcome.outputTail), note: 'Ended without an exit code.' },
        text: `${who} ended in its tab without reporting an exit code (most likely stopped). It is open again. ${output}`,
      }
  }
}

async function savedOutput($: EngineInterface, todo: Todo, outcome: Outcome): Promise<string | null | undefined> {
  if (!('outputTail' in outcome)) return undefined
  try {
    return await writeRunLog($, todo.id, outcome.outputTail, 'spill' in outcome ? outcome.spill : undefined)
  } catch {
    return null
  }
}

// Dismissals reach the agent on the next prompt, the person's or the pane's own, so a dismissal never starts a turn.
// Each waits until a prompt carrying it is accepted. A slash command leaves them waiting: its context would ride the
// command, not reach the model as a turn's own words.
export function submitWithNotices(
  $: EngineInterface,
  e: PromptSubmitInput,
  next: (e: PromptSubmitInput) => Promise<PromptSubmitResult>,
): Promise<PromptSubmitResult> {
  if (e.command) return next(e)
  return carrying($, waiting => next(waiting.length ? { ...e, context: [...(e.context ?? []), ...waiting] } : e))
}

// The pane's own prompt skips its own submit hook, and a plugin's submit takes no context, so waiting dismissals join its text.
function submit($: EngineInterface, text: string): Promise<PromptSubmitResult> {
  return carrying($, waiting => $.prompt.submit({ text: [`[${TITLE}] ${text}`, ...waiting].join('\n') }))
}

// The notices a prompt still on its way carries. A pane prompt waits for a busy turn to end, so another prompt can
// overlap it; neither may carry the same notice. A refused or failed prompt hands its notices back.
const inFlight = new Set<string>()

async function carrying($: EngineInterface, send: (waiting: string[]) => Promise<PromptSubmitResult>): Promise<PromptSubmitResult> {
  const waiting = (await listNotices($)).filter(n => !inFlight.has(n))
  for (const n of waiting) inFlight.add(n)
  try {
    const result = await send(waiting)
    if (result.drop === undefined) await dropNotices($, waiting)
    return result
  } finally {
    for (const n of waiting) inFlight.delete(n)
  }
}

// An item another session handed over is settled by that session, in its own words: it hears the outcome, never this agent.
// The spill is this session's scratch file, already joined into `log`. The item settles only once the reply is written.
// The item settles only after the reply is written, so a second press in between finds it still open: one claim per item.
const replying = new Set<string>()

async function replyTo(
  $: EngineInterface,
  session: string,
  todo: Todo,
  from: NonNullable<Todo['from']>,
  outcome: Outcome,
  log: string | null | undefined,
): Promise<boolean> {
  const claim = `${session}:${todo.id}`
  if (replying.has(claim)) return false
  replying.add(claim)
  try {
    const { spill: _spill, ...rest } = outcome as Outcome & { spill?: unknown }
    const sent = rest as Outcome
    const replyId = newToken()
    // A run's outcome cannot be pressed again (the run is over): its item settles and the reply waits for a later poll.
    const isRunOutcome = outcome.kind === 'ran' || outcome.kind === 'stopped' || outcome.kind === 'ended'
    let isSent = true
    try {
      await sendReply($, from, replyId, sent, log)
    } catch {
      isSent = false
      $.ui.log(`could not reply to ${from.session} about #${todo.id}`, { to: 'debug' })
      if (!isRunOutcome) {
        $.ui.toast(`Could not tell the worker about #${todo.id}`)
        return false
      }
    }
    // A reply that could not go joins the queue behind any older one; one that went leaves the queue as it was.
    const queued = { id: replyId, outcome: sent, ...(log !== undefined && { log }) }
    const pending = (t: Todo) => (isSent ? {} : { pendingReplies: [...(t.pendingReplies ?? []), queued] })
    await patchSame($, session, todo, now => ({ ...settle(todo, outcome, log).patch, ...pending(now) }))
    await syncSpinner($)
    return isSent
  } finally {
    replying.delete(claim)
  }
}

function sendReply($: EngineInterface, from: NonNullable<Todo['from']>, id: string, outcome: Outcome, log: string | null | undefined): Promise<void> {
  return send($, from.session, { kind: 'reply', itemId: from.itemId, id, outcome, ...(log !== undefined && { log }) })
}

// Sends the run results whose replies could not be written when their runs ended.
// The replies being resent, by session and item, so overlapping polls send each once.
const resending = new Set<string>()

// Each reply stays on its item until it is placed, so nothing between (Clear finished, a session switch, a failed send)
// can lose it; they go oldest first and stop at the first that fails, so they arrive in order. A switch mid-send can
// leave one to be sent again; the worker drops a reply whose id it already told.
export async function retryReplies($: EngineInterface, session: string, list: readonly Todo[]): Promise<void> {
  for (const t of list) {
    const from = t.from
    const claim = `${session}:${t.id}`
    if (!from || !t.pendingReplies?.length || resending.has(claim)) continue
    resending.add(claim)
    try {
      for (const reply of t.pendingReplies) {
        await sendReply($, from, reply.id, reply.outcome as Outcome, reply.log)
        // Only that reply leaves the queue, by its id; any added since stays.
        await patchSame($, session, t, now => ({ pendingReplies: (now.pendingReplies ?? []).filter(r => r.id !== reply.id) }))
      }
    } catch {
      // The rest stay queued: the next poll tries again.
    } finally {
      resending.delete(claim)
    }
  }
}

// Settles a stub this session handed to another with the outcome that session's person chose, as report would a local
// item. True only once the agent has it (a prompt accepted, or a dismissal's notice stored), so a refused prompt is retried.
// `told` says whether an earlier try already reached the agent: the prompt is recorded as soon as it is accepted, so
// a retry after a failed settle (its session switched while the prompt waited) only settles the stub.
export async function deliver(
  $: EngineInterface,
  todo: Todo,
  outcome: Outcome,
  log: string | null | undefined,
  told: { isTold: boolean; mark: () => void },
  replyId?: string,
): Promise<boolean> {
  const session = await $.session.id()
  const { patch, text } = settle(todo, outcome, log)
  if (!told.isTold) {
    if (outcome.kind === 'skipped') {
      // The notice first, saved in this stub's own session: a stub settled with no notice behind it would drop the
      // dismissal, and one saved in another session would never reach this agent.
      if (!(await addNoticeIn($, session, `[${TITLE}] ${text}`))) return false
    } else if (!(await tell($, text))) {
      return false
    }
    told.mark()
  }
  const seen = replyId ? { seenReplies: [...(todo.seenReplies ?? []), replyId] } : {}
  return patchSame($, session, todo, { ...patch, ...seen })
}

// True once the agent took the prompt.
export async function tell($: EngineInterface, text: string): Promise<boolean> {
  const sent = await submit($, text).catch(() => ({ drop: 'failed' }))
  return !('drop' in sent && sent.drop !== undefined)
}

// False when a message did not reach the agent: the item is then left as it was, so the person can send it again.
export async function report($: EngineInterface, todo: Todo, outcome: Outcome): Promise<boolean> {
  const session = await $.session.id()
  const log = await savedOutput($, todo, outcome)
  // patchTodo matches by id alone, so after a session switch it would settle the new session's item of the same number.
  if ((await $.session.id()) !== session) return false
  if (todo.from) return replyTo($, session, todo, todo.from, outcome, log)
  const { patch, text } = settle(todo, outcome, log)
  const warn = () => {
    $.ui.log(`could not send #${todo.id} to the agent`, { to: 'debug' })
    $.ui.toast(`Could not tell the agent about #${todo.id}`)
  }
  // A plain message leaves the item open, so it waits for the prompt to enter and a dropped one keeps its draft.
  if (outcome.kind === 'message' && !outcome.done) {
    const sent = await submit($, text).catch(() => ({ drop: 'failed' }))
    if ('drop' in sent && sent.drop !== undefined) {
      warn()
      return false
    }
    await patchTodo($, todo.id, patch)
    await syncSpinner($)
    return true
  }
  await patchTodo($, todo.id, patch)
  await syncSpinner($)
  if (outcome.kind === 'skipped') {
    await addNotice($, `[${TITLE}] ${text}`)
    return true
  }
  // A prompt can wait unentered for as long as the session holds it, so Send & Done settles the item first, like Done.
  // A dropped one still carries the person's words: they ride the next prompt instead.
  if (outcome.kind === 'message') {
    void tell($, text)
      .then(async isTold => {
        if (isTold) return
        $.ui.log(`could not send #${todo.id} to the agent`, { to: 'debug' })
        await addNotice($, `[${TITLE}] ${text}`)
        $.ui.toast(`Could not tell the agent about #${todo.id} yet; your message goes with the next prompt`)
      })
      .catch(warn)
    return true
  }
  void submit($, text)
    .then(sent => {
      if (sent.drop !== undefined) warn()
    })
    .catch(warn)
  return true
}
