import { expect, test } from 'claude-code/testing'

import { SESSION, mailbox, startSession, world } from './test-world'

const ADD = 'mcp__human-todos__add'
const LIST = 'mcp__human-todos__list'
const WITHDRAW = 'mcp__human-todos__withdraw'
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
  expect(box.files.has(alive)).toBe(false)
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
  expect(box.files.has(`${box.inbox(SESSION)}/.alive`)).toBe(false)

  w.setSession('sess-2')
  await $.tool.call({ tool: LIST })
  await w.clock.advance(5000)
  expect(box.messages(SESSION)).toEqual([look])
  expect(box.files.has(`${box.inbox(SESSION)}/.alive`)).toBe(false)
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
