import type { EngineInterface, Timer } from 'claude-code'

import type { Todo } from '../types'
import { BEAT_MS, POLL_MS, beat, consume, isAlive, readInbox, send } from './forward'
import type { Message } from './forward'
import { TITLE, checkKind } from './items'
import { deliver, retryReplies, tell } from './report'
import { addNotice, addTodo, isLeaving, isListSaved, listTodos, patchSame, patchTodo, removeTodos, savedOrSave } from './store'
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

// A pane prompt waits out a busy turn, so a message that prompts the agent is delivered beside the polls, by file name:
// `delivering` while its prompt is on its way, `taken` once the agent has it. A poll that read the file before its
// delivery ended must not deliver it again, and names are never reused, so `taken` is never pruned.
const delivering = new Set<string>()
const taken = new Set<string>()

// Messages whose prompt the agent already took, by file name, though their stub has not settled yet: a retry only
// settles it. Kept in memory, like `taken`.
const told = new Set<string>()

const toldFor = (name: string) => ({ isTold: told.has(name), mark: () => void told.add(name) })

// The stubs with a delivery on its way, so a second message for one waits until the first has settled it, in order.
const busyStubs = new Set<string>()

function inBackground($: EngineInterface, session: string, name: string, stubId: string, deliver: () => Promise<boolean>): void {
  const stub = `${session}:${stubId}`
  if (delivering.has(name) || busyStubs.has(stub)) return
  delivering.add(name)
  busyStubs.add(stub)
  void deliver()
    .then(async isTaken => {
      if (!isTaken) return
      taken.add(name)
      await consume($, session, name)
    })
    .catch(() => {})
    .finally(() => {
      delivering.delete(name)
      busyStubs.delete(stub)
    })
}

// True once the message is handled and its file may go; false leaves it for a later poll.
async function handle($: EngineInterface, session: string, name: string, message: Message): Promise<boolean> {
  if (taken.has(name)) return true
  switch (message.kind) {
    case 'reply': {
      const stub = (await listTodos($)).find(t => t.id === message.itemId && t.forwardedTo)
      // A settled stub has had its one answer; anything after it would be a second.
      // Nothing left to do for it, once the list that says so is saved.
      if (!stub || stub.status === 'done' || stub.status === 'skipped' || stub.status === 'failed') return savedOrSave($)
      if (message.id && stub.seenReplies?.includes(message.id)) return savedOrSave($)
      inBackground($, session, name, stub.id, () => deliver($, stub, message.outcome, message.log, toldFor(name), message.id))
      return false
    }
    case 'returned': {
      const stub = (await listTodos($)).find(t => t.id === message.itemId && t.forwardedTo)
      if (!stub) return savedOrSave($)
      const text = `#${stub.id} ${JSON.stringify(stub.title)}: the session that started you ended, so this step is back in your own ${TITLE} pane.`
      inBackground($, session, name, stub.id, async () => {
        const told = toldFor(name)
        if (!told.isTold) {
          if (!(await tell($, text))) return false
          told.mark()
        }
        // A /resume while the prompt waited out a busy turn leaves this message for when its session is back.
        if (!(await patchSame($, session, stub, { forwardedTo: undefined }))) return false
        await openPane($)
        return true
      })
      return false
    }
    case 'add': {
      const { from, itemId, label, input } = message
      // Already here: it goes once the list holding it is saved, so a restart cannot lose it.
      if ((await listTodos($)).some(t => isSame(t, from, itemId))) return savedOrSave($)
      const missing = checkKind(input)
      if (missing) {
        $.ui.log(`dropped #${itemId} from ${from}: ${missing}`, { to: 'debug' })
        return true
      }
      await addTodo($, { ...input, title: `[${label}] ${input.title}` }, { from: { session: from, itemId, label } })
      await openPane($)
      return isListSaved($)
    }
    case 'withdraw': {
      // Its run is stopped before the item goes: one that will not stop keeps the item and the message for the next tick.
      const match = (await listTodos($)).filter(t => isSame(t, message.from, message.itemId))
      if (match.length === 0) return savedOrSave($)
      try {
        await cleanup($, match)
      } catch {
        $.ui.log(`could not stop #${match[0]?.id} for its withdraw; trying again next tick`, { to: 'debug' })
        return false
      }
      await removeTodos($, t => isSame(t, message.from, message.itemId))
      await clampScroll($)
      return isListSaved($)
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

// A session that quit or crashed hands nothing back, so its stubs come back here once it has been gone this long.
// A minute rides out a quick quit and resume under the same id (an account hop).
const GONE_MS = 60_000
// When each target was first seen without a heartbeat, by session id.
const goneSince = new Map<string, number>()

// A session just seen alive (the add that forwarded to it) starts any later outage on a fresh minute.
export function noteAlive(session: string): void {
  goneSince.delete(session)
}

async function reclaimStubs($: EngineInterface, session: string): Promise<void> {
  const stubs = (await listTodos($)).filter(t => t.forwardedTo && (t.status === 'open' || t.status === 'confirming'))
  const now = await $.clock.now()
  const checked = new Map<string, boolean>()
  for (const t of stubs) {
    const to = t.forwardedTo ?? ''
    if (!checked.has(to)) checked.set(to, await isAlive($, to))
    if (checked.get(to)) continue
    const since = goneSince.get(to) ?? now
    goneSince.set(to, since)
    const stub = `${session}:${t.id}`
    if (now - since < GONE_MS || busyStubs.has(stub)) continue
    busyStubs.add(stub)
    const text = `#${t.id} ${JSON.stringify(t.title)}: the session that started you has stopped, so this step is back in your own ${TITLE} pane.`
    // The withdraw goes first: the shepherd may yet be resumed with its copy, or be back already, and the withdraw
    // waiting in its inbox keeps the step in one pane. One that cannot be sent leaves the stub forwarded for a later tick.
    // Once the withdraw is out the step is the worker's again whatever the prompt does: a refused prompt leaves a
    // notice for the next one that goes in.
    void send($, to, { kind: 'withdraw', from: session, itemId: t.id })
      .then(async () => {
        if (!(await patchSame($, session, t, { forwardedTo: undefined }))) return
        await openPane($)
        if (!(await tell($, text))) await addNotice($, `[${TITLE}] ${text}`)
      })
      .catch(() => {})
      .finally(() => busyStubs.delete(stub))
  }
  // Only a target still gone, with stubs still waiting on it, keeps its clock: a later outage starts a fresh minute.
  for (const to of goneSince.keys()) if (checked.get(to) !== false) goneSince.delete(to)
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
      // readInbox already moved every malformed message aside, so a failure here is operational: the message stays
      // for the next tick, and the ones behind it still run.
      const isHandled = await handle($, session, name, message).catch(() => {
        $.ui.log(`could not handle message ${name}; trying again next tick`, { to: 'debug' })
        return false
      })
      // A file that will not go stays for the next tick, whose dedup or settled-stub check drops it then.
      if (isHandled) await consume($, session, name).catch(() => $.ui.log(`could not remove message ${name}`, { to: 'debug' }))
    }
    await markSenders($)
    await retryReplies($, session, await listTodos($))
    await reclaimStubs($, session)
  } catch {
    // The next tick tries again.
  } finally {
    isPolling = false
  }
}
