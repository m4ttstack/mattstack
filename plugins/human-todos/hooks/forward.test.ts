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
