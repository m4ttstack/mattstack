import { expect, test } from 'claude-code/testing'

import { SESSION, children, exits, mailbox, pid, press, startSession, world } from './test-world'

const ADD = 'mcp__human-todos__add'
const LIST = 'mcp__human-todos__list'
const WITHDRAW = 'mcp__human-todos__withdraw'
const REPLACE = 'mcp__human-todos__replace'
const NOW = 1_000_000
const SHEPHERD = 'sess-9'

const forwarding = { HUMAN_TODOS_FORWARD_TO: SHEPHERD, HUMAN_TODOS_FORWARD_LABEL: 'board-79' }

test('add with a live target forwards and keeps a stub', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW)
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'image', title: 'Look', paths: ['/a.png'] })
  expect(added.result).toBe(
    'Added #1 to the Human Todos pane of the session that started you (it shows there as "[board-79] Look"). You will get a message when they act on it; carry on with other work meanwhile.',
  )
  expect(box.messages(SHEPHERD)).toEqual([{ kind: 'add', from: SESSION, label: 'board-79', itemId: '1', input: { kind: 'image', title: 'Look', paths: ['/a.png'] } }])
  expect(w.opened).toEqual([])
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Look" (in the shepherd\'s pane)\n    images: /a.png')
})

test('a forwarded run item carries the worker\'s folder', async ($, on) => {
  world(on, { cwd: '/work/tree' })
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW)
  await startSession($)

  await $.tool.call({ tool: ADD, kind: 'run', title: 'Build', script: 'make' })
  expect(box.messages(SHEPHERD)[0]).toMatchObject({ input: { kind: 'run', script: 'make', cwd: '/work/tree' } })
})

test('add with a stale target stays local and says so', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW - 16_000)
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'task', title: 'Sign in' })
  expect(added.result).toMatch(/^Added #1 to the user's Human Todos pane\. The session that started you is not running, so it is in this pane\./)
  expect(box.messages(SHEPHERD)).toEqual([])
  expect(w.opened.length).toBeGreaterThan(0)
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Sign in"')
})

test('add with the target set to this session\'s own id stays local', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: { HUMAN_TODOS_FORWARD_TO: SESSION } })
  box.alive(SESSION, NOW)
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'task', title: 'Sign in' })
  expect(added.result).toBe("Added #1 to the user's Human Todos pane. You will get a message when they act on it; carry on with other work meanwhile.")
  expect(box.messages(SESSION)).toEqual([])
  expect(w.opened.length).toBeGreaterThan(0)
})

test('add with no target behaves as before', async ($, on) => {
  world(on)
  const box = mailbox(on)
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'task', title: 'Sign in' })
  expect(added.result).toBe("Added #1 to the user's Human Todos pane. You will get a message when they act on it; carry on with other work meanwhile.")
  expect([...box.files.keys()].filter(k => k.includes('/inbox/') && !k.endsWith('/.alive'))).toEqual([])
})

test('the label falls back to the repo name', async ($, on) => {
  world(on, { cwd: '/repos/widgets' })
  const box = mailbox(on, {
    env: { HUMAN_TODOS_FORWARD_TO: SHEPHERD },
    run: argv => (argv[0] === '/bin/zsh' ? { exitCode: 128, stdout: '', stderr: 'not a repo' } : undefined),
  })
  box.alive(SHEPHERD, NOW)
  await startSession($)

  await $.tool.call({ tool: ADD, kind: 'task', title: 'Look' })
  expect(box.messages(SHEPHERD)[0]).toMatchObject({ label: 'widgets' })
})

test('withdraw on a stub removes it and sends withdraw', async ($, on) => {
  world(on)
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW)
  await startSession($)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Look' })

  expect((await $.tool.call({ tool: WITHDRAW, id: '1' })).result).toBe('Withdrew #1.')
  expect(box.messages(SHEPHERD).at(-1)).toEqual({ kind: 'withdraw', from: SESSION, itemId: '1' })
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})

test('replace on a stub withdraws it from the shepherd and forwards the new step', async ($, on) => {
  world(on)
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW)
  await startSession($)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Look' })

  const replaced = await $.tool.call({ tool: REPLACE, id: '1', kind: 'task', title: 'Look again' })
  expect(replaced.result).toBe(
    'Replaced #1 with #2 in the Human Todos pane of the session that started you (it shows there as "[board-79] Look again"). You will get a message when they act on it; carry on with other work meanwhile.',
  )
  expect(box.messages(SHEPHERD).slice(-2)).toEqual([
    { kind: 'withdraw', from: SESSION, itemId: '1' },
    { kind: 'add', from: SESSION, label: 'board-79', itemId: '2', input: { kind: 'task', title: 'Look again' } },
  ])
  expect((await $.tool.call({ tool: LIST })).result).toBe('#2 [open] "Look again" (in the shepherd\'s pane)')
})

const WORKER = 'sess-7'
const look = { kind: 'add', from: WORKER, label: 'board-79', itemId: '4', input: { kind: 'image', title: 'Look', paths: ['/a.png'] } }
type Saved = { todos: { id: string; title: string; status: string; from?: unknown; isSenderGone?: boolean; forwardedTo?: string }[] }

test('an add message becomes a labelled item and opens the pane', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  await w.clock.advance(1000)

  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "[board-79] Look"\n    images: /a.png')
  expect((w.store.get(`list:${SESSION}`) as Saved).todos[0]?.from).toEqual({ session: WORKER, itemId: '4', label: 'board-79' })
  expect(box.messages(SESSION)).toEqual([])
  expect(w.opened.length).toBeGreaterThan(0)
})

test('a message waiting when the session starts is taken at once', async ($, on) => {
  world(on)
  const box = mailbox(on)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  await startSession($)

  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "[board-79] Look"\n    images: /a.png')
})

test('every session writes its heartbeat while it runs and drops it when it ends', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  const alive = `${box.inbox(SESSION)}/.alive`
  expect(box.files.get(alive)).toBe(String(NOW))
  await w.clock.advance(5000)
  expect(box.files.get(alive)).toBe(String(NOW + 5000))

  await $.session.end({ reason: 'other', sessionId: SESSION })
  // Marked stale with a write: a session ending outside any herd starts no process for it.
  expect(box.files.get(alive)).toBe('0')
  expect(box.log.filter(l => !l.startsWith('write '))).toEqual([])
})

test('two overlapping polls add the item once', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  let release = () => {}
  box.hold.read = new Promise<void>(resolve => {
    release = resolve
  })
  await w.clock.advance(1000)
  await w.clock.advance(1000)
  release()
  await w.clock.advance(1000)

  expect((w.store.get(`list:${SESSION}`) as Saved).todos).toHaveLength(1)
})

test('a message delivered twice adds the item once', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look, '000000000000001-a.json')
  box.deliver(SESSION, look, '000000000000002-b.json')
  await w.clock.advance(1000)

  expect((w.store.get(`list:${SESSION}`) as Saved).todos).toHaveLength(1)
  expect(box.messages(SESSION)).toEqual([])
})

test('a withdraw message removes the matching item and runs cleanup', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  await w.clock.advance(1000)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Mine' })

  box.deliver(SESSION, { kind: 'withdraw', from: WORKER, itemId: '4' })
  await w.clock.advance(1000)
  expect((await $.tool.call({ tool: LIST })).result).toBe('#2 [open] "Mine"')
  expect(box.messages(SESSION)).toEqual([])
})

test('a forwarded item is not forwarded again', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: { HUMAN_TODOS_FORWARD_TO: 'sess-2' } })
  box.alive('sess-2', NOW)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  await w.clock.advance(1000)

  expect(box.messages('sess-2')).toEqual([])
  const item = (w.store.get(`list:${SESSION}`) as Saved).todos[0]
  expect(item).toMatchObject({ title: '[board-79] Look', status: 'open' })
  expect(item?.forwardedTo).toBeUndefined()
})

test('a session being left by /resume neither takes its mail nor beats until the next one loads', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  box.deliver(SESSION, look)
  await w.clock.advance(5000)

  expect(box.messages(SESSION)).toEqual([look])
  expect(box.files.get(`${box.inbox(SESSION)}/.alive`)).toBe('0')

  w.setSession('sess-2')
  await $.tool.call({ tool: LIST })
  await w.clock.advance(5000)
  expect(box.messages(SESSION)).toEqual([look])
  expect(box.files.get(`${box.inbox(SESSION)}/.alive`)).toBe('0')
  expect(box.files.has(`${box.inbox('sess-2')}/.alive`)).toBe(true)
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})

test('a stale sender heartbeat marks the item, a fresh one clears it', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW - 16_000)
  box.deliver(SESSION, look)
  await w.clock.advance(1000)
  expect((w.store.get(`list:${SESSION}`) as Saved).todos[0]?.isSenderGone).toBe(true)

  box.alive(WORKER, NOW + 1000)
  await w.clock.advance(1000)
  expect((w.store.get(`list:${SESSION}`) as Saved).todos[0]?.isSenderGone).toBe(false)
})

const PANE = {
  plugin: 'human-todos',
  component: 'Pane',
  requestId: 'human-todos',
  surface: 'terminal',
  props: { title: 'Human Todos', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

type Notices = { notices?: string[] }

test('Done and Dismiss on forwarded items reply to the worker instead of prompting', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  box.deliver(SESSION, { ...look, itemId: '5', input: { kind: 'task', title: 'Other' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)

  await press(pane, '1', 'done')
  await press(pane, '2', 'skip')
  await w.clock.settle()

  expect(w.sent).toEqual([])
  expect((w.store.get(`list:${SESSION}`) as Notices).notices ?? []).toEqual([])
  expect(box.messages(WORKER)).toMatchObject([
    { kind: 'reply', itemId: '4', outcome: { kind: 'done' } },
    { kind: 'reply', itemId: '5', outcome: { kind: 'skipped' } },
  ])
  expect(box.messages(WORKER).every(m => typeof m.id === 'string')).toBe(true)
  expect((w.store.get(`list:${SESSION}`) as Saved).todos.map(t => t.status)).toEqual(['done', 'skipped'])
})

type World = ReturnType<typeof world>

// A worker whose add went to the shepherd: stub #1 "Look".
async function worker($: { tool: { call: (input: Record<string, unknown>) => Promise<unknown> } }, w: World, box: ReturnType<typeof mailbox>) {
  box.alive(SHEPHERD, NOW)
  await startSession($ as never)
  await $.tool.call({ tool: ADD, kind: 'image', title: 'Look', paths: ['/a.png'] })
  return () => (w.store.get(`list:${SESSION}`) as Saved).todos[0]
}

test('the worker settles a reply against its own stub', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done.'])
  expect(stub()?.status).toBe('done')
  expect(box.messages(SESSION)).toEqual([])
})

test('a dismissal reply becomes a waiting notice, not a prompt', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'skipped' } })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual([])
  expect((w.store.get(`list:${SESSION}`) as Notices).notices).toEqual(['[Human Todos] #1 "Look": the user dismissed it.'])
  expect(stub()?.status).toBe('skipped')
  expect(box.messages(SESSION)).toEqual([])
})

test('a note reply arrives in the user\'s words', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'message', text: 'looks good', done: true } })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done and says: looks good'])
})

test('a run reply names the shepherd\'s log', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  const log = '/home/Library/Caches/human-todos/runs/sess-9-3-1.log'
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'ran', exitCode: 2, outputTail: 'nope' }, log })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual([`[Human Todos] The user ran #1 "Look" from the pane: exit 2. Output: ${log}`])
})

test('a reply for a withdrawn stub is consumed silently', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  await $.tool.call({ tool: WITHDRAW, id: '1' })
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual([])
  expect(box.messages(SESSION)).toEqual([])
})

test('a refused reply stays in the inbox and is delivered once later', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  w.fail.submit = true
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(w.sent).toEqual([])
  expect(box.messages(SESSION)).toHaveLength(1)
  expect(stub()?.status).toBe('open')

  w.fail.submit = false
  await w.clock.advance(1000)
  await w.clock.settle()
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done.'])
  expect(box.messages(SESSION)).toEqual([])
})

// A shepherd holding one open forwarded item (#1, the worker's #4) and one it already settled (#2, the worker's #5).
async function shepherd($: Parameters<typeof startSession>[0], w: World, box: ReturnType<typeof mailbox>) {
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  box.deliver(SESSION, { ...look, itemId: '5', input: { kind: 'task', title: 'Other' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  await press(pane, '2', 'done')
  await w.clock.settle()
}

const returned = (box: ReturnType<typeof mailbox>) => box.messages(WORKER).filter(m => m.kind === 'returned')

test('a clear hands open forwarded items back', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await shepherd($, w, box)

  await $.session.end({ reason: 'clear', sessionId: SESSION })
  expect(returned(box)).toEqual([{ kind: 'returned', itemId: '4' }])
})

test('a resume to another session hands them back too', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await shepherd($, w, box)

  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  expect(returned(box)).toEqual([{ kind: 'returned', itemId: '4' }])
})

test('the worker turns a returned stub into its own item and tells the agent', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.deliver(SESSION, { kind: 'returned', itemId: '1' })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the session that started you ended, so this step is back in your own Human Todos pane.'])
  expect(stub()?.forwardedTo).toBeUndefined()
  expect(w.opened.length).toBeGreaterThan(0)
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Look"\n    images: /a.png')
  expect(box.messages(SESSION)).toEqual([])
})

test('a refused return stays forwarded and in the inbox until a prompt is accepted', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.deliver(SESSION, { kind: 'returned', itemId: '1' })
  w.fail.submit = true
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(stub()?.forwardedTo).toBe(SHEPHERD)
  expect(box.messages(SESSION)).toHaveLength(1)

  w.fail.submit = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
  expect(stub()?.forwardedTo).toBeUndefined()
})

test('a reply whose delivery ends while a later poll holds its file is delivered once', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  let acceptSubmit = () => {}
  w.fail.holdSubmit = new Promise<void>(resolve => {
    acceptSubmit = resolve
  })
  await w.clock.advance(1000)
  // The next poll reads both files, then waits on removing the first while the reply's prompt is accepted.
  box.deliver(SESSION, { kind: 'withdraw', from: 'sess-x', itemId: '9' }, '000000000000000-a.json')
  let releaseRun = () => {}
  box.hold.run = new Promise<void>(resolve => {
    releaseRun = resolve
  })
  await w.clock.advance(1000)
  acceptSubmit()
  await w.clock.settle()
  releaseRun()
  await w.clock.settle()
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done.'])
})

// A shepherd running a forwarded run item locally: #1, the worker's #4, its script still going.
// `isKillRefused` has the engine refuse every kill, so the run cannot be stopped.
async function running($: Parameters<typeof startSession>[0], on: Parameters<typeof children>[0], { isKillRefused = false } = {}) {
  const w = world(on)
  const box = mailbox(on, {
    run: argv =>
      argv[0] !== '/bin/sh' || (isKillRefused && (argv.at(-1) ?? '').includes('kill -')) ? undefined : { exitCode: 0, stdout: '', stderr: '' },
  })
  children(on, () =>
    (async function* () {
      yield pid(4242)
      await new Promise<void>(() => {})
      return { code: 0, signal: null }
    })(),
  )
  await startSession($)
  await $.command.run({ command: 'todos-runner', args: 'local' })
  box.alive(WORKER, NOW)
  box.deliver(SESSION, { ...look, input: { kind: 'run', title: 'Build', script: 'make', cwd: '/w' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  await press(pane, '1', 'run')
  await press(pane, '1', 'confirm')
  await w.clock.settle()
  expect((w.store.get(`list:${SESSION}`) as Saved).todos[0]?.status).toBe('running')
  const stopped = () => box.log.findIndex(l => l.includes('kill -TERM'))
  const handed = () => box.log.findIndex(l => l.startsWith(`write ${box.inbox(WORKER)}/`))
  return { w, box, pane, stopped, handed }
}

test('a clear stops a running forwarded item before handing it back', async ($, on) => {
  const { box, stopped, handed } = await running($, on)
  await $.session.end({ reason: 'clear', sessionId: SESSION })

  expect(returned(box)).toEqual([{ kind: 'returned', itemId: '4' }])
  expect(stopped()).toBeGreaterThan(-1)
  expect(stopped()).toBeLessThan(handed())
})

test('a resume away stops a running forwarded item before handing it back', async ($, on) => {
  const { box, stopped, handed } = await running($, on)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })

  expect(returned(box)).toEqual([{ kind: 'returned', itemId: '4' }])
  expect(stopped()).toBeGreaterThan(-1)
  expect(stopped()).toBeLessThan(handed())
})

test('Done pressed twice while the reply is being written replies once', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  let releaseRun = () => {}
  box.hold.run = new Promise<void>(resolve => {
    releaseRun = resolve
  })

  const first = press(pane, '1', 'done')
  await w.clock.settle()
  await press(pane, '1', 'skip')
  releaseRun()
  await first
  await w.clock.settle()

  expect(box.messages(WORKER)).toMatchObject([{ kind: 'reply', itemId: '4', outcome: { kind: 'done' } }])
})

test('a reply for a stub already settled is consumed without a second prompt', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'skipped' } })
  await w.clock.advance(1000)
  await w.clock.settle()
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done.'])
  expect((w.store.get(`list:${SESSION}`) as Notices).notices ?? []).toEqual([])
  expect(box.messages(SESSION)).toEqual([])
})

test('a clear writes every hand-back at once rather than one after another', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  for (const itemId of ['4', '5', '6']) box.deliver(SESSION, { ...look, itemId })
  await w.clock.advance(1000)
  let releaseRun = () => {}
  box.hold.run = new Promise<void>(resolve => {
    releaseRun = resolve
  })

  const ended = $.session.end({ reason: 'clear', sessionId: SESSION })
  await w.clock.settle()
  expect(box.log.filter(l => l.startsWith(`write ${box.inbox(WORKER)}/`))).toHaveLength(3)
  releaseRun()
  await ended
  expect(returned(box).map(m => m.itemId).sort()).toEqual(['4', '5', '6'])
})

const RECLAIMED = '[Human Todos] #1 "Look": the session that started you has stopped, so this step is back in your own Human Todos pane.'

test('a worker takes its step back once the shepherd has been gone for a minute', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.alive(SHEPHERD, 0)
  await w.clock.advance(59_000)
  expect(stub()?.forwardedTo).toBe(SHEPHERD)
  expect(w.sent).toEqual([])

  await w.clock.advance(2000)
  await w.clock.settle()
  expect(w.sent).toEqual([RECLAIMED])
  expect(stub()?.forwardedTo).toBeUndefined()
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Look"\n    images: /a.png')

  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(w.sent).toEqual([RECLAIMED])
})

test('a shepherd back within the minute keeps the step', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.alive(SHEPHERD, 0)
  await w.clock.advance(30_000)
  box.alive(SHEPHERD, NOW + 10_000_000)
  await w.clock.advance(61_000)
  await w.clock.settle()

  expect(stub()?.forwardedTo).toBe(SHEPHERD)
  expect(w.sent).toEqual([])
})

test('a reclaimed step is withdrawn from the shepherd, so a resumed shepherd drops its copy', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.alive(SHEPHERD, 0)
  await w.clock.advance(61_000)
  await w.clock.settle()

  expect(box.messages(SHEPHERD).at(-1)).toEqual({ kind: 'withdraw', from: SESSION, itemId: '1' })
})

test('a shepherd gone again after a reclaim waits out a fresh minute', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.alive(SHEPHERD, 0)
  await w.clock.advance(61_000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)

  box.alive(SHEPHERD, NOW + 10_000_000)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Again' })
  box.alive(SHEPHERD, 0)
  await w.clock.advance(2000)
  await w.clock.settle()
  expect(w.sent).toHaveLength(1)
})

test('a withdraw that cannot reach the shepherd keeps the stub to try again', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.fail.mv = true

  expect((await $.tool.call({ tool: WITHDRAW, id: '1' })).result).toBe('Could not withdraw #1 from the session that started you, so it is still there. Try again.')
  expect(stub()?.forwardedTo).toBe(SHEPHERD)
  box.fail.mv = false
  expect((await $.tool.call({ tool: WITHDRAW, id: '1' })).result).toBe('Withdrew #1.')
})

test('a replace whose withdraw cannot reach the shepherd adds nothing', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.fail.mv = true

  expect((await $.tool.call({ tool: REPLACE, id: '1', kind: 'task', title: 'New' })).result).toBe(
    'Could not withdraw #1 from the session that started you, so it is still there and nothing was added. Try again.',
  )
  expect(stub()?.forwardedTo).toBe(SHEPHERD)
  expect((w.store.get(`list:${SESSION}`) as Saved).todos).toHaveLength(1)
})

test('one malformed message goes to bad/ and the rest of the inbox still flows', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, { ...look, itemId: '7', input: { kind: 'run', title: 'Bad', script: 5 } }, '000000000000001-a.json')
  box.deliver(SESSION, look, '000000000000002-b.json')
  await w.clock.advance(1000)

  expect((w.store.get(`list:${SESSION}`) as Saved).todos.map(t => t.title)).toEqual(['[board-79] Look'])
  expect(box.files.has(`${box.inbox(SESSION)}/bad/000000000000001-a.json`)).toBe(true)
  expect(box.messages(SESSION)).toEqual([])
})

test('a session id that is not one plain name is never used as a folder', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: { HUMAN_TODOS_FORWARD_TO: '../evil' } })
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'task', title: 'Sign in' })
  expect(added.result).toBe("Added #1 to the user's Human Todos pane. You will get a message when they act on it; carry on with other work meanwhile.")
  box.deliver(SESSION, { ...look, from: '../evil' }, '000000000000001-a.json')
  await w.clock.advance(1000)
  expect(box.files.has(`${box.inbox(SESSION)}/bad/000000000000001-a.json`)).toBe(true)
  expect([...box.files.keys()].some(k => k.includes('evil'))).toBe(false)
})

test('a resume away drops the steps it handed back from the list it leaves', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await shepherd($, w, box)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })

  expect((w.store.get(`list:${SESSION}`) as Saved).todos.map(t => t.id)).toEqual(['2'])
})

test('a reclaim whose withdraw cannot be sent keeps the step forwarded until it can', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.alive(SHEPHERD, 0)
  box.fail.mv = true
  await w.clock.advance(61_000)
  await w.clock.settle()
  expect(w.sent).toEqual([])
  expect(stub()?.forwardedTo).toBe(SHEPHERD)

  box.fail.mv = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(w.sent).toEqual([RECLAIMED])
  expect(stub()?.forwardedTo).toBeUndefined()
  expect(box.messages(SHEPHERD).at(-1)).toEqual({ kind: 'withdraw', from: SESSION, itemId: '1' })
})

test('a shepherd back while the reclaim prompt waits still drops its copy', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.alive(SHEPHERD, 0)
  let accept = () => {}
  w.fail.holdSubmit = new Promise<void>(resolve => {
    accept = resolve
  })
  await w.clock.advance(61_000)
  box.alive(SHEPHERD, NOW + 10_000_000)
  accept()
  await w.clock.settle()

  expect(w.sent).toEqual([RECLAIMED])
  expect(stub()?.forwardedTo).toBeUndefined()
  expect(box.messages(SHEPHERD).at(-1)).toEqual({ kind: 'withdraw', from: SESSION, itemId: '1' })
})

test('a return whose prompt is accepted after a /resume leaves the next session\'s item of the same number alone', async ($, on) => {
  const other = { id: '1', kind: 'task', title: 'Other', status: 'open', forwardedTo: SHEPHERD }
  const w = world(on, { entries: { 'list:sess-2': { todos: [other], nextId: 2, savedAt: NOW } } })
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'returned', itemId: '1' })
  let accept = () => {}
  w.fail.holdSubmit = new Promise<void>(resolve => {
    accept = resolve
  })
  await w.clock.advance(1000)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  w.setSession('sess-2')
  await $.tool.call({ tool: LIST })
  accept()
  await w.clock.settle()

  expect((w.store.get('list:sess-2') as Saved).todos[0]).toMatchObject({ title: 'Other', forwardedTo: SHEPHERD })
  expect(box.messages(SESSION)).toEqual([{ kind: 'returned', itemId: '1' }])
})

test('a run result whose reply cannot be sent is kept and sent on a later poll', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { run: argv => (argv[0] === '/bin/sh' ? { exitCode: 0, stdout: '', stderr: '' } : undefined) })
  children(on, () => exits([pid(7), { stream: 'stderr', text: 'nope\n' }], 2))
  await startSession($)
  await $.command.run({ command: 'todos-runner', args: 'local' })
  box.alive(WORKER, NOW)
  box.deliver(SESSION, { ...look, input: { kind: 'run', title: 'Build', script: 'make', cwd: '/w' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  box.fail.mv = true
  await press(pane, '1', 'run')
  await press(pane, '1', 'confirm')
  await w.clock.settle()
  expect((w.store.get(`list:${SESSION}`) as Saved).todos[0]?.status).toBe('failed')
  expect(box.messages(WORKER)).toEqual([])

  box.fail.mv = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(WORKER)).toMatchObject([{ kind: 'reply', itemId: '4', outcome: { kind: 'ran', exitCode: 2 } }])
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(WORKER)).toHaveLength(1)
})

test('a send whose move fails leaves no hidden temp file behind', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW)
  await startSession($)
  box.fail.mv = true
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Look' })

  expect([...box.files.keys()].filter(k => k.endsWith('.tmp'))).toEqual([])
  expect(w.opened.length).toBeGreaterThan(0)
})

test('a reply whose outcome lacks the fields its kind needs goes to bad/', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'ran', outputTail: 'x' } }, '000000000000001-a.json')
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'message', text: 5, done: true } }, '000000000000002-b.json')
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual([])
  expect(box.files.has(`${box.inbox(SESSION)}/bad/000000000000001-a.json`)).toBe(true)
  expect(box.files.has(`${box.inbox(SESSION)}/bad/000000000000002-b.json`)).toBe(true)
})

test('a reclaim whose prompt is refused still brings the step back, and the agent hears with its next prompt', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.alive(SHEPHERD, 0)
  w.fail.submit = true
  await w.clock.advance(61_000)
  await w.clock.settle()

  expect(stub()?.forwardedTo).toBeUndefined()
  expect(w.opened.length).toBeGreaterThan(0)
  expect((w.store.get(`list:${SESSION}`) as Notices).notices).toEqual([RECLAIMED])
  expect(box.messages(SHEPHERD).filter(m => m.kind === 'withdraw')).toHaveLength(1)
})

test('a message that cannot be removed does not hold up the ones behind it', async ($, on) => {
  const w = world(on)
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.fail.rm = true
  box.deliver(SESSION, look, '000000000000001-a.json')
  box.deliver(SESSION, { ...look, itemId: '5', input: { kind: 'task', title: 'Other' } }, '000000000000002-b.json')
  await w.clock.advance(1000)

  expect((w.store.get(`list:${SESSION}`) as Saved).todos.map(t => t.title)).toEqual(['[board-79] Look', '[board-79] Other'])
})

test('Clear finished keeps a finished run whose reply has not gone yet', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { run: argv => (argv[0] === '/bin/sh' ? { exitCode: 0, stdout: '', stderr: '' } : undefined) })
  children(on, () => exits([pid(7), { stream: 'stderr', text: 'nope\n' }], 2))
  await startSession($)
  await $.command.run({ command: 'todos-runner', args: 'local' })
  box.alive(WORKER, NOW)
  box.deliver(SESSION, { ...look, input: { kind: 'run', title: 'Build', script: 'make', cwd: '/w' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  box.fail.mv = true
  await press(pane, '1', 'run')
  await press(pane, '1', 'confirm')
  await w.clock.settle()
  await pane.post({ type: 'clear' }, { in: 'human-todos-pane' })
  await w.clock.settle()
  expect((w.store.get(`list:${SESSION}`) as Saved).todos).toHaveLength(1)

  box.fail.mv = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(WORKER)).toMatchObject([{ kind: 'reply', itemId: '4', outcome: { kind: 'ran', exitCode: 2 } }])
})

test('a reply accepted after a /resume stays in the inbox for its own session', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  let accept = () => {}
  w.fail.holdSubmit = new Promise<void>(resolve => {
    accept = resolve
  })
  await w.clock.advance(1000)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  w.setSession('sess-2')
  accept()
  await w.clock.settle()

  expect(box.messages(SESSION)).toEqual([{ kind: 'reply', itemId: '1', outcome: { kind: 'done' } }])
})

test('a withdraw whose run cannot be stopped keeps the shepherd item for the next poll', async ($, on) => {
  const { w, box } = await running($, on, { isKillRefused: true })
  box.deliver(SESSION, { kind: 'withdraw', from: WORKER, itemId: '4' })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect((w.store.get(`list:${SESSION}`) as Saved).todos[0]).toMatchObject({ status: 'running' })
  expect(box.messages(SESSION)).toEqual([{ kind: 'withdraw', from: WORKER, itemId: '4' }])
})

test('a resent run reply that fails again after Clear finished is still kept and sent later', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { run: argv => (argv[0] === '/bin/sh' ? { exitCode: 0, stdout: '', stderr: '' } : undefined) })
  children(on, () => exits([pid(7), { stream: 'stderr', text: 'nope\n' }], 2))
  await startSession($)
  await $.command.run({ command: 'todos-runner', args: 'local' })
  box.alive(WORKER, NOW)
  box.deliver(SESSION, { ...look, input: { kind: 'run', title: 'Build', script: 'make', cwd: '/w' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  box.fail.mv = true
  await press(pane, '1', 'run')
  await press(pane, '1', 'confirm')
  await w.clock.settle()

  // The retry's move waits while the person clears finished items, then fails.
  box.fail.mv = false
  let release = () => {}
  box.hold.run = new Promise<void>(resolve => {
    release = resolve
  })
  await w.clock.advance(1000)
  await pane.post({ type: 'clear' }, { in: 'human-todos-pane' })
  box.fail.mv = true
  release()
  await w.clock.settle()
  expect((w.store.get(`list:${SESSION}`) as Saved).todos).toHaveLength(1)

  box.fail.mv = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(WORKER)).toMatchObject([{ kind: 'reply', itemId: '4', outcome: { kind: 'ran', exitCode: 2 } }])
})

test('a reply told before a /resume is settled, not told again, when its session is back', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'done' } })
  let accept = () => {}
  w.fail.holdSubmit = new Promise<void>(resolve => {
    accept = resolve
  })
  await w.clock.advance(1000)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  w.setSession('sess-2')
  await $.tool.call({ tool: LIST })
  accept()
  await w.clock.settle()

  await $.session.end({ reason: 'resume', sessionId: 'sess-2', resume: { id: SESSION } })
  w.setSession(SESSION)
  await $.tool.call({ tool: LIST })
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done.'])
  expect(stub()?.status).toBe('done')
  expect(box.messages(SESSION)).toEqual([])
})

test('a return accepted after a /resume leaves an item that looks the same in the next session alone', async ($, on) => {
  const twin = { id: '1', kind: 'image', title: 'Look', paths: ['/a.png'], status: 'open', forwardedTo: SHEPHERD }
  const w = world(on, { entries: { 'list:sess-2': { todos: [twin], nextId: 2, savedAt: NOW } } })
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  box.deliver(SESSION, { kind: 'returned', itemId: '1' })
  let accept = () => {}
  w.fail.holdSubmit = new Promise<void>(resolve => {
    accept = resolve
  })
  await w.clock.advance(1000)
  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  w.setSession('sess-2')
  await $.tool.call({ tool: LIST })
  accept()
  await w.clock.settle()

  expect((w.store.get('list:sess-2') as Saved).todos[0]?.forwardedTo).toBe(SHEPHERD)
})

test('a reply delivered twice under one id is told once', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  const stopped = { kind: 'reply', itemId: '1', id: 'r-1', outcome: { kind: 'stopped', outputTail: 'half' }, log: '/l.log' }
  box.deliver(SESSION, stopped, '000000000000001-a.json')
  await w.clock.advance(1000)
  await w.clock.settle()
  box.deliver(SESSION, stopped, '000000000000002-b.json')
  await w.clock.advance(1000)
  await w.clock.settle()

  expect(w.sent).toEqual(['[Human Todos] The user stopped #1 "Look" before it finished. It is open again. Output: /l.log'])
  expect(stub()?.status).toBe('open')
  expect(box.messages(SESSION)).toEqual([])
})

test('a dismissal whose notice cannot be saved stays in the inbox until it can', async ($, on) => {
  const w = world(on)
  on('ui.toast', () => ({ value: undefined }))
  const box = mailbox(on, { env: forwarding })
  await worker($, w, box)
  w.fail.save = true
  box.deliver(SESSION, { kind: 'reply', itemId: '1', outcome: { kind: 'skipped' } })
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(SESSION)).toHaveLength(1)

  w.fail.save = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(SESSION)).toEqual([])
  expect((w.store.get(`list:${SESSION}`) as Notices).notices).toEqual(['[Human Todos] #1 "Look": the user dismissed it.'])
})

test('a forwarded add whose list cannot be saved stays in the inbox and lands once', async ($, on) => {
  const w = world(on)
  on('ui.toast', () => ({ value: undefined }))
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  w.fail.save = true
  box.deliver(SESSION, look)
  await w.clock.advance(1000)
  expect(box.messages(SESSION)).toHaveLength(1)

  w.fail.save = false
  await w.clock.advance(1000)
  expect(box.messages(SESSION)).toEqual([])
  expect((w.store.get(`list:${SESSION}`) as Saved).todos.map(t => t.title)).toEqual(['[board-79] Look'])
})

test('a reply whose settle cannot be saved stays in the inbox until it is', async ($, on) => {
  const w = world(on)
  on('ui.toast', () => ({ value: undefined }))
  const box = mailbox(on, { env: forwarding })
  const stub = await worker($, w, box)
  w.fail.save = true
  box.deliver(SESSION, { kind: 'reply', itemId: '1', id: 'r-1', outcome: { kind: 'done' } })
  await w.clock.advance(1000)
  await w.clock.settle()
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(SESSION)).toHaveLength(1)

  w.fail.save = false
  await w.clock.advance(1000)
  await w.clock.settle()
  expect(box.messages(SESSION)).toEqual([])
  expect(stub()?.status).toBe('done')
  expect(w.sent).toEqual(['[Human Todos] #1 "Look": the user marked it done.'])
})

test('an add whose stub cannot be saved stays in this pane', async ($, on) => {
  const w = world(on)
  on('ui.toast', () => ({ value: undefined }))
  const box = mailbox(on, { env: forwarding })
  box.alive(SHEPHERD, NOW)
  await startSession($)
  w.fail.save = true

  const added = await $.tool.call({ tool: ADD, kind: 'task', title: 'Look' })
  expect(added.result).toMatch(/^Added #1 to the user's Human Todos pane\./)
  expect(box.messages(SHEPHERD)).toEqual([])
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Look"')
  expect(w.opened.length).toBeGreaterThan(0)
})

test('a withdraw whose removal cannot be saved stays in the inbox until it is', async ($, on) => {
  const w = world(on)
  on('ui.toast', () => ({ value: undefined }))
  const box = mailbox(on)
  await startSession($)
  box.alive(WORKER, NOW)
  box.deliver(SESSION, look)
  await w.clock.advance(1000)
  w.fail.save = true
  box.deliver(SESSION, { kind: 'withdraw', from: WORKER, itemId: '4' })
  await w.clock.advance(1000)
  expect(box.messages(SESSION)).toHaveLength(1)

  w.fail.save = false
  await w.clock.advance(1000)
  expect(box.messages(SESSION)).toEqual([])
  expect((w.store.get(`list:${SESSION}`) as Saved).todos).toEqual([])
})

test('a /clear sends a finished run result still waiting to go before the list resets', async ($, on) => {
  const w = world(on)
  const box = mailbox(on, { run: argv => (argv[0] === '/bin/sh' ? { exitCode: 0, stdout: '', stderr: '' } : undefined) })
  children(on, () => exits([pid(7), { stream: 'stderr', text: 'nope\n' }], 2))
  await startSession($)
  await $.command.run({ command: 'todos-runner', args: 'local' })
  box.alive(WORKER, NOW)
  box.deliver(SESSION, { ...look, input: { kind: 'run', title: 'Build', script: 'make', cwd: '/w' } })
  await w.clock.advance(1000)
  const pane = await $.ui.mount(PANE)
  box.fail.mv = true
  await press(pane, '1', 'run')
  await press(pane, '1', 'confirm')
  await w.clock.settle()
  expect(box.messages(WORKER)).toEqual([])

  box.fail.mv = false
  await $.session.end({ reason: 'clear', sessionId: SESSION })
  expect(box.messages(WORKER)).toMatchObject([{ kind: 'reply', itemId: '4', outcome: { kind: 'ran', exitCode: 2 } }])
})
