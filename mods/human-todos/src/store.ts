import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { AddInput, Todo } from '../types'
import { resumeWatching } from './herdr'
import { toTodo } from './items'
import { syncSpinner } from './spinner'

export const todos = atom({ plugin: 'human-todos', key: 'todos' } as const, [] as Todo[], { shape: 'todos-1' })
export const nextId = atom({ plugin: 'human-todos', key: 'nextId' } as const, 1)
// Dismissals waiting for the next prompt to carry them. Kept apart from the items, so clearing or withdrawing one keeps its notice.
export const notices = atom({ plugin: 'human-todos', key: 'notices' } as const, [] as string[])
export const expanded = atom({ plugin: 'human-todos', key: 'expanded' } as const, [] as string[])
// The item whose message card is open, at most one at a time.
export const composing = atom({ plugin: 'human-todos', key: 'composing' } as const, null as string | null)
export const frame = atom({ plugin: 'human-todos', key: 'frame' } as const, 0)
// The shared workspace's id goes with the herdr server it is on, so a switch between servers never reuses an id from the other.
export const workspace = atom({ plugin: 'human-todos', key: 'herdrWorkspace' } as const, null as { session: string; id: string } | null)
export const loadedFor = atom({ plugin: 'human-todos', key: 'loadedFor' } as const, null as string | null)
export const isSaveFailed = atom({ plugin: 'human-todos', key: 'isSaveFailed' } as const, false)
export const runnerPref = atom({ plugin: 'human-todos', key: 'runnerPref' } as const, 'auto' as 'auto' | 'herdr' | 'local')
// Each message card's unsent text, by item id. Ids restart with a new list, so every list change empties it; a
// card that closes drops its own, since its field reopens empty.
export const drafts = new Map<string, string>()

const LIST_PREFIX = 'list:'
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

type SavedList = { todos: Todo[]; nextId: number; notices?: string[]; savedAt: number }

// The in-memory list stays the truth when the store refuses a write (it is capped), so the plugin keeps working and says so once.
// True once the list is saved; work that must survive a restart (a message from another session) waits for that.
// Saves run one after another, each reading the list when it runs: two at once could each read before the other's
// change and the later write would save the older list.
let saving: Promise<unknown> = Promise.resolve()

export function saveList($: EngineInterface): Promise<boolean> {
  const run = saving.then(() => saveNow($))
  saving = run.catch(() => {})
  return run
}

async function saveNow($: EngineInterface): Promise<boolean> {
  try {
    const entry: SavedList = {
      todos: await read($, todos),
      nextId: await read($, nextId),
      notices: await read($, notices),
      savedAt: await $.clock.now(),
    }
    // Work still in flight when a session is left must not save over the list it left behind.
    const owner = await read($, loadedFor)
    if (owner === null) return false
    await $.store.set(`${LIST_PREFIX}${owner}`, entry)
    await update($, isSaveFailed, () => false)
    return true
  } catch {
    if (await read($, isSaveFailed)) return false
    await update($, isSaveFailed, () => true)
    $.ui.toast('Could not save the to-do list; it will not survive a restart')
    return false
  }
}

// Whether the last write reached the store.
export async function isListSaved($: EngineInterface): Promise<boolean> {
  return !(await read($, isSaveFailed))
}

// True once what the list holds now is in the store. It always saves: an earlier save that succeeded may have read the
// list before the change this caller is about to acknowledge.
export function savedOrSave($: EngineInterface): Promise<boolean> {
  return saveList($)
}

// Writers and tools call this; a render must not, because the engine refuses a state write while drawing.
// An in-session /resume changes the session id without a session.start, so the list loads on the first touch under a new id.
// Two hooks can touch the list in one await, so they share a single load instead of each restoring over the other's write.
let loading: { id: string; done: Promise<void> } | undefined
// The session /resume is leaving: until another loads, a touch under its id stays unloaded and saves nothing.
let leaving: string | undefined
// loadedFor, mirrored where code that must not await reads it: inside an update, next to the write it guards.
let owner: string | null = null

// A session /resume is leaving keeps its list and mail where they are, for when it is resumed.
export function isLeaving(id: string): boolean {
  return id === leaving
}

// `loading` is read and set with no await between, so two callers can never both start a restore; one for another
// session finishes first, then the check runs again.
async function ensureLoaded($: EngineInterface): Promise<void> {
  for (;;) {
    const id = await $.session.id()
    if ((await read($, loadedFor)) === id || id === leaving) return
    const pending = loading
    if (pending) {
      // Back to the top whatever the outcome: the restore reads the session id itself, so it may have loaded another
      // session's list than the one it was started for, and one that failed is tried again by the next pass.
      await pending.done.catch(() => {})
      continue
    }
    // A restore may have finished while this pass read loadedFor; the mirror says so without an await.
    if (owner === id) return
    // Only the restore is guarded: what follows it (watching runs again) touches the list itself, and a wait on this
    // load from inside it would never end.
    const done = restoreList($).finally(() => {
      if (loading?.done === done) loading = undefined
    })
    loading = { id, done }
    await done
    await resumeWatching($)
    await syncSpinner($)
    return
  }
}


// A writer changes the list only while it is still the one loaded for the session it loaded it for: the check runs
// inside each write, so an in-session /resume that restores another list between them makes the write load again and
// retry rather than land in that other list. A session being left has no list of its own; after a few tries its write
// goes to whatever is loaded, which is then saved nowhere, as before.
async function boundWrite($: EngineInterface, write: (isMine: () => boolean) => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 3; tries++) {
    await ensureLoaded($)
    const session = await $.session.id()
    if (await write(() => owner === session && session !== leaving)) return
  }
  await write(() => true)
}

export async function addTodo($: EngineInterface, input: AddInput, extra: Pick<Todo, 'forwardedTo' | 'from'> = {}): Promise<Todo> {
  let todo: Todo | undefined
  await boundWrite($, async isMine => {
    let id = 0
    let isNumbered = false
    await update($, nextId, n => {
      if (!isMine()) return n
      isNumbered = true
      id = n
      return n + 1
    })
    if (!isNumbered) return false
    const made = { ...toTodo(String(id), input), ...extra }
    let isAdded = false
    await update($, todos, list => {
      if (!isMine()) return list
      isAdded = true
      return [...list, made]
    })
    if (isAdded) todo = made
    return isAdded
  })
  await saveList($)
  if (!todo) throw new Error('the to-do list could not take the item')
  return todo
}

export async function listTodos($: EngineInterface): Promise<Todo[]> {
  await ensureLoaded($)
  return read($, todos)
}

export async function patchTodo($: EngineInterface, id: string, change: Partial<Todo>): Promise<void> {
  await boundWrite($, async isMine => {
    let isApplied = false
    await update($, todos, list => {
      if (!isMine()) return list
      isApplied = true
      return list.map(t => (t.id === id ? { ...t, ...change } : t))
    })
    return isApplied
  })
  await saveList($)
}

// Each notice names its item and outcome, so the same text twice is one dismissal retried, kept once. True once saved.
export async function addNotice($: EngineInterface, text: string): Promise<boolean> {
  await boundWrite($, async isMine => {
    let isApplied = false
    await update($, notices, list => {
      if (!isMine()) return list
      isApplied = true
      return list.includes(text) ? list : [...list, text]
    })
    return isApplied
  })
  return saveList($)
}

// addNotice for work that outlives an await: the notice joins only `session`'s list, checked inside the write, and is
// saved under that session. False when that list is not the loaded one, or the save failed.
export async function addNoticeIn($: EngineInterface, session: string, text: string): Promise<boolean> {
  let isAdded = false
  await update($, notices, list => {
    if (owner !== session || session === leaving) return list
    isAdded = true
    return list.includes(text) ? list : [...list, text]
  })
  // A switch before the save would save the next session's list instead, so the owner is checked again after it.
  return isAdded && (await saveList($)) && owner === session
}

// For work that outlives an await (a prompt waiting out a busy turn): it changes the item only while `session`'s list
// is the one loaded, and only the item it started from. Ids restart in every list, so an id alone could name another
// session's item. The owner check runs inside the write, so no switch lands between them. `also` narrows the match
// further (the reply this write retires, say). False when nothing changed.
export async function patchSame(
  $: EngineInterface,
  session: string,
  was: Todo,
  change: Partial<Todo> | ((t: Todo) => Partial<Todo>),
  also: (t: Todo) => boolean = () => true,
): Promise<boolean> {
  const isSame = (t: Todo) =>
    t.id === was.id && t.title === was.title && t.forwardedTo === was.forwardedTo && t.from?.session === was.from?.session && t.from?.itemId === was.from?.itemId
  let isChanged = false
  await update($, todos, list => {
    if (owner !== session || session === leaving) return list
    return list.map(t => {
      if (!isSame(t) || !also(t)) return t
      isChanged = true
      return { ...t, ...(typeof change === 'function' ? change(t) : change) }
    })
  })
  return isChanged && (await saveList($))
}

export async function listNotices($: EngineInterface): Promise<string[]> {
  await ensureLoaded($)
  return read($, notices)
}

// Drops only the notices a prompt carried, so one added while it was in flight still waits.
export async function dropNotices($: EngineInterface, sent: readonly string[]): Promise<void> {
  if (sent.length === 0) return
  await update($, notices, list => list.filter(n => !sent.includes(n)))
  await saveList($)
}

export async function removeTodos($: EngineInterface, pick: (t: Todo) => boolean): Promise<Todo[]> {
  const removed: Todo[] = []
  await boundWrite($, async isMine => {
    let isApplied = false
    await update($, todos, list => {
      if (!isMine()) return list
      isApplied = true
      removed.length = 0
      for (const t of list) if (pick(t)) removed.push(t)
      return list.filter(t => !pick(t))
    })
    return isApplied
  })
  await saveList($)
  return removed
}

function isFresh(entry: SavedList | undefined, now: number): boolean {
  return typeof entry?.savedAt === 'number' && now - entry.savedAt <= MAX_AGE_MS
}

// Only a herdr run with its token, its pane and its server can be watched again; any other running item has nothing behind it.
// A run saved before runs went to a server of their own has no server, and its tab is on the visible one, which the plugin leaves alone.
function resume(t: Todo): Todo {
  if (t.status === 'confirming') return { ...t, status: 'open' }
  if (t.status === 'running' && !(t.runner === 'herdr' && t.token && t.paneId && t.herdrSession)) {
    const { liveTail: _tail, isStopping: _stopping, ...rest } = t
    return { ...rest, status: 'open', note: 'Ended without an exit code.' }
  }
  return t
}

export async function restoreList($: EngineInterface): Promise<void> {
  leaving = undefined
  drafts.clear()
  const now = await $.clock.now()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(LIST_PREFIX)) continue
    const entry = (await $.store.get(key)) as SavedList | undefined
    if (!isFresh(entry, now)) await $.store.delete(key)
  }

  const id = await $.session.id()
  // Nothing is loaded while the list is replaced: no owner, so a patch still pending from the last session cannot land
  // in this one, and no loadedFor, so a caller for either session waits for this restore instead of taking its list.
  owner = null
  await update($, loadedFor, () => null)
  const mine = (await $.store.get(`${LIST_PREFIX}${id}`)) as SavedList | undefined
  if (mine) {
    await update($, todos, () => mine.todos.map(resume))
    await update($, expanded, () => [])
    await update($, nextId, () => mine.nextId)
    await update($, notices, () => mine.notices ?? [])
  } else {
    await resetList($)
  }
  // Marked last, so a hook that sees the list loaded never sees it half loaded.
  await update($, loadedFor, () => id)
  owner = id
}

// The list stays saved under the session being left; the next touch loads whichever session is current.
export async function leaveList($: EngineInterface): Promise<void> {
  owner = null
  // A write that landed just before the leave is saved with the list it left; none can land after, with no owner.
  await saveList($)
  leaving = await $.session.id()
  await update($, loadedFor, () => null)
  await resetList($)
}

// A /clear resets the list too, so the owner goes with it; restoreList names the next one.
export async function resetList($: EngineInterface): Promise<void> {
  owner = null
  await update($, todos, () => [])
  await update($, expanded, () => [])
  await update($, composing, () => null)
  await update($, nextId, () => 1)
  await update($, notices, () => [])
  drafts.clear()
}

// Drawing is pure: a render reads what is loaded and leaves any restore to the next hook that may write.
export function peekTodos($: EngineInterface): Promise<Todo[]> {
  return read($, todos)
}

export async function readPane($: EngineInterface): Promise<{ list: Todo[]; openIds: string[]; spin: number; composing: string | null }> {
  const list = await read($, todos)
  // A message card belongs to an open item: once its item is done, skipped, running or withdrawn, the card is shut.
  const open = await read($, composing)
  const isLive = open !== null && list.some(t => t.id === open && t.status === 'open')
  return { list, openIds: await read($, expanded), spin: await read($, frame), composing: isLive ? open : null }
}

// Opening one item's message card closes any other; pressing its button again closes it.
export async function toggleComposing($: EngineInterface, id: string): Promise<void> {
  const open = await read($, composing)
  if (open !== null) drafts.delete(open)
  await update($, composing, () => (open === id ? null : id))
}

export async function closeComposing($: EngineInterface): Promise<void> {
  const open = await read($, composing)
  if (open !== null) drafts.delete(open)
  await update($, composing, () => null)
}

export async function bumpFrame($: EngineInterface): Promise<void> {
  await update($, frame, n => n + 1)
}

export function getRunnerPref($: EngineInterface): Promise<'auto' | 'herdr' | 'local'> {
  return read($, runnerPref)
}

export async function setRunnerPref($: EngineInterface, pref: 'auto' | 'herdr' | 'local'): Promise<void> {
  await update($, runnerPref, () => pref)
}

export async function getWorkspace($: EngineInterface, session: string): Promise<string | null> {
  const stored = await read($, workspace)
  return stored?.session === session ? stored.id : null
}

export async function setWorkspace($: EngineInterface, session: string, id: string): Promise<void> {
  await update($, workspace, () => ({ session, id }))
}

export async function toggleExpanded($: EngineInterface, id: string): Promise<void> {
  await update($, expanded, ids => (ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id]))
}
