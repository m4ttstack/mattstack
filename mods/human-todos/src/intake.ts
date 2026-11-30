import type { EngineInterface, Timer } from 'claude-code'

import type { Todo } from '../types'
import { BEAT_MS, POLL_MS, beat, consume, isAlive, readInbox } from './forward'
import type { Message } from './forward'
import { TITLE, checkKind } from './items'
import { deliver, tell } from './report'
import { addTodo, isLeaving, listTodos, patchTodo, removeTodos } from './store'
import { clampScroll, cleanup, openPane } from './wiring'

let timers: Timer[] = []
let isPolling = false

// Every session runs this: the mod cannot tell a shepherd from a worker, and only a session with mail does anything.
export async function startForwarding($: EngineInterface): Promise<void> {
  if (timers.length > 0) return
  timers = [
    $.clock.every(POLL_MS, () => {
      void pollInbox($)
    }),
    $.clock.every(BEAT_MS, () => {
      void beatHere($)
    }),
  ]
  await beatHere($)
  await pollInbox($)
}

async function beatHere($: EngineInterface): Promise<void> {
  const session = await $.session.id()
  if (!isLeaving(session)) await beat($, session).catch(() => {})
}

const isSame = (t: Todo, session: string, itemId: string) => t.from?.session === session && t.from.itemId === itemId

// Replies whose prompt is still on its way, by file name. A pane prompt waits out a busy turn, so it runs beside the
// polls, and its file goes only once the agent took it.
const delivering = new Set<string>()

// True once the message is handled and its file may go; false leaves it for a later poll.
async function handle($: EngineInterface, session: string, name: string, message: Message): Promise<boolean> {
  switch (message.kind) {
    case 'reply': {
      const stub = (await listTodos($)).find(t => t.id === message.itemId && t.forwardedTo)
      if (!stub) return true
      if (delivering.has(name)) return false
      delivering.add(name)
      void deliver($, stub, message.outcome, message.log)
        .then(isTaken => (isTaken ? consume($, session, name) : undefined))
        .catch(() => {})
        .finally(() => delivering.delete(name))
      return false
    }
    case 'returned': {
      const stub = (await listTodos($)).find(t => t.id === message.itemId && t.forwardedTo)
      if (!stub) return true
      if (delivering.has(name)) return false
      delivering.add(name)
      const text = `#${stub.id} ${JSON.stringify(stub.title)}: the session that started you ended, so this step is back in your own ${TITLE} pane.`
      void tell($, text)
        .then(async isTaken => {
          if (!isTaken) return
          await patchTodo($, stub.id, { forwardedTo: undefined })
          await openPane($)
          await consume($, session, name)
        })
        .catch(() => {})
        .finally(() => delivering.delete(name))
      return false
    }
    case 'add': {
      const { from, itemId, label, input } = message
      if ((await listTodos($)).some(t => isSame(t, from, itemId))) return true
      const missing = checkKind(input)
      if (missing) {
        $.ui.log(`dropped #${itemId} from ${from}: ${missing}`, { to: 'debug' })
        return true
      }
      await addTodo($, { ...input, title: `[${label}] ${input.title}` }, { from: { session: from, itemId, label } })
      await openPane($)
      return true
    }
    case 'withdraw': {
      const gone = await removeTodos($, t => isSame(t, message.from, message.itemId))
      if (gone.length === 0) return true
      await clampScroll($)
      await cleanup($, gone).catch(() => $.ui.toast(`Could not tidy up after #${gone[0]?.id}`))
      return true
    }
    default:
      return false
  }
}

// A reply to a sender whose session is gone waits in its inbox until that session is resumed, so the person is told.
async function markSenders($: EngineInterface): Promise<void> {
  const forwarded = (await listTodos($)).filter(t => t.from)
  const alive = new Map<string, boolean>()
  for (const t of forwarded) {
    const session = t.from?.session ?? ''
    if (!alive.has(session)) alive.set(session, await isAlive($, session))
    const isGone = !alive.get(session)
    if ((t.isSenderGone ?? false) !== isGone) await patchTodo($, t.id, { isSenderGone: isGone })
  }
}

// A tick that finds the last poll still running skips, so a slow disk never handles one message twice.
export async function pollInbox($: EngineInterface): Promise<void> {
  if (isPolling) return
  isPolling = true
  try {
    // One session's mail per poll: a list switch mid-poll must not put one session's item in another's list.
    const session = await $.session.id()
    const isHere = async () => !isLeaving(session) && (await $.session.id()) === session
    if (!(await isHere())) return
    for (const { name, message } of await readInbox($, session)) {
      if (!(await isHere())) return
      if (await handle($, session, name, message)) await consume($, session, name)
    }
    await markSenders($)
  } catch {
    // The next tick tries again.
  } finally {
    isPolling = false
  }
}
