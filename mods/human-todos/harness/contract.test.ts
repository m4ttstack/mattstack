import { expect, test } from 'claude-code/testing'

import { startSession, world } from './test-world'

const ADD = 'mcp__human-todos__add'
const LIST = 'mcp__human-todos__list'
const WITHDRAW = 'mcp__human-todos__withdraw'
const REPLACE = 'mcp__human-todos__replace'

test('session.start registers four tools that are not deferred', async ($, on) => {
  const { registered } = world(on)
  await startSession($)

  expect(registered.map(t => t.name)).toEqual(['add', 'list', 'withdraw', 'replace'])
  expect(registered.every(t => t.isDeferred === false)).toBe(true)
  const add = registered[0]!.inputSchema as { required: string[]; properties: { kind: { enum: string[] } } }
  expect(add.required).toEqual(['kind', 'title'])
  expect(add.properties.kind.enum).toEqual(['task', 'run', 'terminal', 'link', 'image'])
  const replace = registered[3]!.inputSchema as { required: string[]; properties: Record<string, unknown> }
  expect(replace.required).toEqual(['id', 'kind', 'title'])
  expect(Object.keys(replace.properties)).toEqual(['id', ...Object.keys(add.properties)])
})

test('replace withdraws the old item and adds the new one in one call', async ($, on) => {
  world(on)
  await startSession($)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Sign in' })
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Keep me' })

  const replaced = await $.tool.call({ tool: REPLACE, id: '#1', kind: 'run', title: 'Sign in again', script: 'gcloud auth login' })
  expect(replaced.result).toBe("Replaced #1 with #3 in the user's Human Todos pane. You will get a message when they act on it; carry on with other work meanwhile.")
  expect((await $.tool.call({ tool: LIST })).result).toBe('#2 [open] "Keep me"\n#3 [open] "Sign in again"\n    script: gcloud auth login')
})

test('replace with a bad new item keeps the old one', async ($, on) => {
  world(on)
  await startSession($)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'Sign in' })

  expect(await $.tool.call({ tool: REPLACE, id: '1', kind: 'run', title: 'x' })).toMatchObject({ deny: 'kind run needs a script.' })
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Sign in"')
})

test('replace of an id that is gone adds nothing', async ($, on) => {
  world(on)
  await startSession($)

  expect((await $.tool.call({ tool: REPLACE, id: '9', kind: 'task', title: 'x' })).result).toBe(`No to-do #9, so nothing was added. Use ${ADD} for a new step.`)
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})

test('a replaced run item with no cwd keeps the session folder', async ($, on) => {
  const w = world(on)
  await startSession($)
  await $.tool.call({ tool: ADD, kind: 'task', title: 'x' })
  await $.tool.call({ tool: REPLACE, id: '1', kind: 'run', title: 'y', script: 'ls' })
  const saved = w.store.get('list:sess-1') as { todos: { cwd?: string }[] }
  expect(saved.todos.map(t => t.cwd)).toEqual(['/work'])
})

test('add refuses a kind missing its field and adds nothing', async ($, on) => {
  world(on)
  await startSession($)

  const refused = await $.tool.call({ tool: ADD, kind: 'run', title: 'x' })
  expect(refused).toMatchObject({ deny: 'kind run needs a script.' })
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})

test('add, list and withdraw work the list', async ($, on) => {
  world(on)
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'run', title: 'Sign in', script: 'gcloud auth login' })
  expect(added.result).toMatch(/^Added #1 /)

  const listed = await $.tool.call({ tool: LIST })
  expect(listed.result).toBe('#1 [open] "Sign in"\n    script: gcloud auth login')

  const withdrawn = await $.tool.call({ tool: WITHDRAW, id: '1' })
  expect(withdrawn.result).toBe('Withdrew #1.')
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')

  expect((await $.tool.call({ tool: WITHDRAW, id: '9' })).result).toBe('No to-do #9.')

  await $.tool.call({ tool: ADD, kind: 'task', title: 'x' })
  await $.tool.call({ tool: ADD, kind: 'task', title: 'y' })
  expect((await $.tool.call({ tool: WITHDRAW, id: '#2' })).result).toBe('Withdrew #2.')
  expect((await $.tool.call({ tool: WITHDRAW, id: 3 as unknown as string })).result).toBe('Withdrew #3.')
})

test('add keeps an image item\'s paths and lists them', async ($, on) => {
  world(on)
  await startSession($)

  const added = await $.tool.call({ tool: ADD, kind: 'image', title: 'Look at the header', paths: ['/shots/light.png', '/shots/dark.png'] })
  expect(added.result).toMatch(/^Added #1 /)
  expect((await $.tool.call({ tool: LIST })).result).toBe('#1 [open] "Look at the header"\n    images: /shots/light.png, /shots/dark.png')
})

test('the four tools are allowed without a prompt; other tools pass through', async ($, on) => {
  world(on)
  on('tool.check', () => ({ decision: 'ask' }))
  await startSession($)

  for (const tool of [ADD, LIST, WITHDRAW, REPLACE]) {
    expect(await $.tool.check({ tool, input: {} })).toMatchObject({ decision: 'allow' })
  }
  expect(await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })).toMatchObject({ decision: 'ask' })
})

test('the system prompt gains one guidance section naming the registered add tool', async ($, on) => {
  world(on, { prefix: 'mcp__x__' })
  await startSession($)

  const { sections } = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
  const mine = sections.filter(s => s.id === 'human-todos:guidance')
  expect(mine).toHaveLength(1)
  expect(mine[0]?.scope).toBe('session')
  expect(mine[0]?.text).toContain('mcp__x__add')
  expect(mine[0]?.text).toContain('mcp__x__withdraw')
  expect(mine[0]?.text).toContain('mcp__x__replace')
})

test('add refuses a kind that is not one of the five', async ($, on) => {
  world(on)
  await startSession($)

  const refused = await $.tool.call({ tool: ADD, kind: 'bogus', title: 'x' })
  expect(refused).toMatchObject({ deny: 'kind bogus is not one of task, run, terminal, link, image.' })
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})

test('withdraw still answers when the runner cannot tidy up, and tells the person', async ($, on) => {
  const todo = { id: '1', kind: 'run', title: 't', script: 'ls', status: 'done', runner: 'local', logPath: '/log/1' }
  world(on, { entries: { 'list:sess-1': { todos: [todo], nextId: 2, savedAt: 1_000_000 } } })
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('process.run', () => ({ deny: 'no command stand-in' }))
  await startSession($)

  expect((await $.tool.call({ tool: WITHDRAW, id: '1' })).result).toBe('Withdrew #1.')
  expect(toasts).toEqual(['Could not tidy up after #1'])
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})

const ROW = (input: unknown, isExpanded = false) =>
  ({
    plugin: 'human-todos',
    component: 'ToolUse',
    requestId: 'toolu_1',
    props: { tool_use_id: 'toolu_1', tool: ADD, input, isRunning: false, isErrored: false, isInterrupted: false, isExpanded },
  }) as const

test('the add row shows the kind and title alone, and ctrl+o the whole call', async ($, on) => {
  const seen: unknown[] = []
  on('ui.render', { component: 'ToolUse' }, (_, e, next) => {
    seen.push(e.props.input)
    return next(e)
  })
  world(on)
  const input = { kind: 'run', title: 'Deploy', detail: 'To staging', script: 'one\ntwo\nthree' }
  for (const surface of ['terminal', 'desktop'] as const) {
    for (const [row, drawn] of [[ROW(input), { kind: 'run', title: 'Deploy' }], [ROW(input, true), input], [ROW({ kind: 'run' }), { kind: 'run' }]] as const) {
      const ui = await $.ui.mount({ ...row, surface } as never)
      expect(seen.at(-1)).toEqual(drawn)
      await ui.unmount()
    }
  }
})

test('a run item with no cwd keeps the folder the session is in, so Confirm shows where it runs', async ($, on) => {
  const w = world(on)
  await startSession($)
  await $.tool.call({ tool: ADD, kind: 'run', title: 'x', script: 'ls' })
  await $.tool.call({ tool: ADD, kind: 'run', title: 'y', script: 'ls', cwd: '/elsewhere' })
  await $.tool.call({ tool: ADD, kind: 'task', title: 'z' })
  await $.tool.call({ tool: ADD, kind: 'run', title: 'w', script: 'ls', cwd: ' ' })
  const saved = w.store.get('list:sess-1') as { todos: { cwd?: string }[] }
  expect(saved.todos.map(t => t.cwd)).toEqual(['/work', '/elsewhere', undefined, '/work'])
})

test('add refuses a run item whose session folder has hidden characters', async ($, on) => {
  world(on, { cwd: '/w\u{202E}' })
  await startSession($)
  expect(await $.tool.call({ tool: ADD, kind: 'run', title: 'x', script: 'ls' })).toMatchObject({ deny: expect.stringMatching(/^cwd has characters/) })
  expect((await $.tool.call({ tool: LIST })).result).toBe('No to-dos.')
})
