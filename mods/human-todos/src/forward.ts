import type { EngineInterface } from 'claude-code'

import type { AddInput, Todo } from '../types'
import { repoName } from './herdr'
import { newToken } from './items'
import type { Outcome } from './report'

// One file per message in the receiving session's inbox. For a run's outcome, `outputTail` is the sender's tail and
// `log` the sender's saved log, which the receiver can Read on the same Mac.
export type Message =
  | { kind: 'add'; from: string; label: string; itemId: string; input: AddInput }
  | { kind: 'withdraw'; from: string; itemId: string }
  // `id` names one result, so a copy that arrives twice (a resend whose first try landed) is told once.
  | { kind: 'reply'; itemId: string; outcome: Outcome; log?: string | null; id?: string }
  | { kind: 'returned'; itemId: string }

export const POLL_MS = 1000
export const BEAT_MS = 5000
const STALE_MS = 15_000
const ALIVE = '.alive'

// HOME alone, never XDG_CACHE_HOME: a worker started from the daemon's environment and a shepherd started from the
// person's shell must reach the same folder, and HOME is the one value both share.
export async function inboxRoot($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('no home folder for the inbox')
  return `${home}/Library/Caches/human-todos/inbox`
}

// A session id from the env or a message becomes a folder name, so it must be one plain path segment.
export const isSessionId = (id: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)

async function inboxOf($: EngineInterface, session: string): Promise<string> {
  if (!isSessionId(session)) throw new Error(`not a session id: ${JSON.stringify(session)}`)
  return `${await inboxRoot($)}/${session}`
}

// `$.fs` has no rename or remove, so those go through the shell's own commands.
async function run($: EngineInterface, argv: string[]): Promise<void> {
  const ran = await $.process.run(argv)
  if (ran.exitCode !== 0) throw new Error(`${argv[0]} failed: ${ran.stderr.trim()}`)
}

// A sender's messages are read in the order sent, so two in one millisecond (an add, then its withdraw) still sort right.
let lastStamp = 0

// Written under a hidden name and moved into place, so a reader never sees half a message. The padded time sorts as text.
export async function send($: EngineInterface, toSession: string, message: Message): Promise<void> {
  const folder = await inboxOf($, toSession)
  lastStamp = Math.max(await $.clock.now(), lastStamp + 1)
  const name = `${String(lastStamp).padStart(15, '0')}-${newToken()}.json`
  const temp = `${folder}/.${name}.tmp`
  await $.fs.write(temp, JSON.stringify(message))
  try {
    await run($, ['mv', '-f', '--', temp, `${folder}/${name}`])
  } catch (err) {
    await run($, ['rm', '-f', '--', temp]).catch(() => {})
    throw err
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

// Every field add reads, typed as AddInput has it, so a malformed add is set aside before anything handles it.
function isAddInput(v: unknown): v is AddInput {
  if (!isRecord(v) || typeof v.kind !== 'string' || typeof v.title !== 'string') return false
  const isOptionalText = (key: string) => v[key] === undefined || typeof v[key] === 'string'
  const isPaths = v.paths === undefined || (Array.isArray(v.paths) && v.paths.every(p => typeof p === 'string'))
  return isPaths && ['detail', 'script', 'url', 'cwd', 'doneLabel'].every(isOptionalText)
}

// The fields settle reads for each kind, so a reply missing one is set aside rather than told as "exit undefined".
function isOutcome(v: unknown): v is Outcome {
  if (!isRecord(v)) return false
  switch (v.kind) {
    case 'done':
    case 'skipped':
      return true
    case 'message':
      return typeof v.text === 'string' && typeof v.done === 'boolean'
    case 'ran':
      return typeof v.exitCode === 'number' && typeof v.outputTail === 'string'
    case 'stopped':
    case 'ended':
      return typeof v.outputTail === 'string'
    default:
      return false
  }
}

function isMessage(v: unknown): v is Message {
  if (!isRecord(v)) return false
  const isText = (key: string) => typeof v[key] === 'string'
  const isSender = typeof v.from === 'string' && isSessionId(v.from)
  switch (v.kind) {
    case 'add':
      return isSender && isText('label') && isText('itemId') && isAddInput(v.input)
    case 'withdraw':
      return isSender && isText('itemId')
    case 'reply':
      return isText('itemId') && isOutcome(v.outcome) && (v.log === undefined || v.log === null || typeof v.log === 'string') && (v.id === undefined || typeof v.id === 'string')
    case 'returned':
      return isText('itemId')
    default:
      return false
  }
}

export async function readInbox($: EngineInterface, session: string): Promise<{ name: string; message: Message }[]> {
  const folder = await inboxOf($, session)
  const entries = await $.fs.list(folder).catch(() => [])
  const names = entries
    .filter(e => e.kind === 'file' && e.name.endsWith('.json') && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort()
  const read: { name: string; message: Message }[] = []
  for (const name of names) {
    let text: string
    try {
      text = await $.fs.read(`${folder}/${name}`)
    } catch {
      continue
    }
    let message: unknown
    try {
      message = JSON.parse(text)
    } catch {
      message = undefined
    }
    if (isMessage(message)) {
      read.push({ name, message })
      continue
    }
    await quarantine($, session, name)
  }
  return read
}

// A message that cannot be read or handled moves aside, so it never blocks the ones behind it.
export async function quarantine($: EngineInterface, session: string, name: string): Promise<void> {
  const folder = await inboxOf($, session)
  $.ui.log(`moved unreadable message ${name} to bad/`, { to: 'debug' })
  await run($, ['mkdir', '-p', '--', `${folder}/bad`])
    .then(() => run($, ['mv', '-f', '--', `${folder}/${name}`, `${folder}/bad/${name}`]))
    .catch(() => {})
}

export async function consume($: EngineInterface, session: string, name: string): Promise<void> {
  const folder = await inboxOf($, session)
  await run($, ['rm', '-f', '--', `${folder}/${name}`])
}

export async function beat($: EngineInterface, session: string): Promise<void> {
  const folder = await inboxOf($, session)
  await $.fs.write(`${folder}/${ALIVE}`, String(await $.clock.now()))
}

// `session` is the one ending, which a session.end hook names: by then the current id may be the next session's.
export async function dropBeat($: EngineInterface, session: string): Promise<void> {
  // A write, not an rm: a session.end hook has a short time budget, and isAlive reads 0 as stale.
  await $.fs.write(`${await inboxOf($, session)}/${ALIVE}`, '0')
}

// Items still waiting on the person go back to the sessions that handed them over, before this list is left behind.
// All at once: a session.end hook has a short time budget, and one item after another can outrun it.
// Returns the items that went back.
export async function handBack($: EngineInterface, list: readonly Todo[]): Promise<Todo[]> {
  const waiting = list.filter(t => t.from && (t.status === 'open' || t.status === 'confirming' || t.status === 'running'))
  const sent = await Promise.all(
    waiting.map(t =>
      send($, t.from?.session ?? '', { kind: 'returned', itemId: t.from?.itemId ?? '' }).then(
        () => true,
        () => {
          $.ui.log(`could not hand #${t.id} back to ${t.from?.session}`, { to: 'debug' })
          return false
        },
      ),
    ),
  )
  return waiting.filter((_, n) => sent[n])
}

// The session this one hands its items to, as its parent set it; null when none is named, it names this session, or
// it is not a plain session id.
export async function forwardSetting($: EngineInterface): Promise<string | null> {
  const to = (await $.env.get('HUMAN_TODOS_FORWARD_TO').catch(() => undefined))?.trim()
  if (!to || !isSessionId(to) || to === (await $.session.id())) return null
  return to
}

export async function forwardTarget($: EngineInterface): Promise<string | null> {
  const to = await forwardSetting($)
  return to && (await isAlive($, to)) ? to : null
}

export async function forwardLabel($: EngineInterface): Promise<string> {
  return (await $.env.get('HUMAN_TODOS_FORWARD_LABEL').catch(() => undefined))?.trim() || repoName($)
}

export async function isAlive($: EngineInterface, session: string): Promise<boolean> {
  try {
    const at = Number((await $.fs.read(`${await inboxOf($, session)}/${ALIVE}`)).trim())
    return Number.isFinite(at) && (await $.clock.now()) - at <= STALE_MS
  } catch {
    return false
  }
}
