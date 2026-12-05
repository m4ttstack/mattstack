import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Todo } from '../types'
import { BG, OWN, SESSION, children, exits, hangs, herdrFake, isMailbox, press, startSession, world } from './test-world'
import type { Child } from './test-world'

type On = Parameters<typeof world>[0]
type Result = { exitCode: number; stdout: string; stderr: string }

const PID_PREFIX = 'print -u2 "__human_todo_pid__$$"; '

const SURFACES = ['terminal', 'desktop'] as const
const PLAIN_SURFACES = ['vscode', 'mobile'] as const

const PANE = {
  plugin: 'human-todos',
  component: 'Pane',
  requestId: 'human-todos',
  props: { title: 'Human Todos', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const BAND = {
  plugin: 'human-todos',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 80, scroll: { offset: 0, bodyRows: 10 } },
} as const

const LIST = 'mcp__human-todos__list'
const WITHDRAW = 'mcp__human-todos__withdraw'

const todo = (over: Partial<Todo>): Todo => ({ id: '1', kind: 'run', title: 'T', script: 'ls -la', status: 'open', ...over })

const texts = async (ui: { findAll: (q: { type: string }) => Promise<{ text: string }[]> }) => (await ui.findAll({ type: 'Text' })).map(t => t.text)
const buttons = async (ui: { findAll: (q: { type: string }) => Promise<{ key: string | undefined }[]> }) =>
  (await ui.findAll({ type: 'Button' })).map(b => b.key)

type Setup = {
  env?: Record<string, string>
  cwd?: string
  probeExit?: number
  // Holds the herdr probe (`herdr session list`) on the test's clock for this long, or refuses it outright; an exit code
  // that is not 0 is herdr not installed.
  probeHold?: number
  probeDeny?: boolean
  // Answers the child started for a script; omitted, nothing can start. It may hold on the test's clock.
  script?: (script: string) => Child
  // Answers any other command run beneath the plugin (the kill, the log removal); omitted, it is refused.
  run?: (argv: readonly string[]) => Partial<Result>
  // The exit code open answers with; omitted, it succeeds.
  openExit?: (argv: readonly string[]) => number
  // What fs.stat answers per path; a path left out is missing.
  stats?: Record<string, { kind: 'file' | 'dir' | 'other'; realPath?: string }>
}

// The world plus recorders for everything the actions reach beneath the plugin.
async function seeded($: Engine, on: On, list: Todo[], { env = {}, cwd, probeExit = 0, probeHold = 0, probeDeny = false, script, run, openExit, stats = {} }: Setup = {}) {
  const w = world(on, { entries: { [`list:${SESSION}`]: { todos: list, nextId: 20, savedAt: 1_000_000 } }, cwd })
  const events: string[] = []
  const ran: string[][] = []
  const copied: { text: string; surface?: string }[] = []
  on('ui.toast', (_, e) => {
    events.push(`toast: ${e.text}`)
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    events.push(`log: ${e.text}`)
    return { value: undefined }
  })
  on('ui.copy', (_, e) => {
    copied.push({ text: e.text, surface: e.surface })
    return { value: { isCopied: true as const } }
  })
  // The probe is `herdr session list`, asked for each run: herdr answers with the probe's exit code and, through the command
  // stand-in, the servers it has. Only the first ask is held.
  let lists = 0
  on('process.run', async (_, e) => {
    if (isMailbox(e.argv)) return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    ran.push([...e.argv])
    if (e.argv.join(' ').includes('herdr session list')) {
      if (probeDeny) return { deny: 'no herdr' }
      if (probeHold > 0 && lists++ === 0) await w.clock.sleep(probeHold)
      const listed = run?.(e.argv).stdout ?? ''
      return { value: { exitCode: probeExit, stdout: probeExit === 0 ? listed : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'open') return { value: { exitCode: openExit?.(e.argv) ?? 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (run === undefined) return { deny: 'no command stand-in' }
    return { value: { exitCode: 0, stdout: '', stderr: '', ...run(e.argv), isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const spawned = children(on, ({ argv }) => (script ? script((argv.at(-1) ?? '').replace(PID_PREFIX, '')) : undefined))
  const written = new Map<string, string>()
  on('fs.write', (_, e) => {
    if (!isMailbox(e.path)) written.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.stat', (_, e) => {
    const stat = stats[e.path]
    if (!stat) return { deny: 'ENOENT' }
    return { value: { size: 1, mtimeMs: 0, isLink: stat.realPath !== e.path, ...stat, ...(e.resolve ? {} : { realPath: undefined }) } }
  })
  mock.env(on, { HOME: '/home/u', ...env })
  await startSession($)
  return { ...w, events, ran, copied, spawned, written }
}

// A session start settles a confirming item back to open, so a test reaches confirming the way a person does.
const confirming = async (pane: Parameters<typeof press>[0], id = '1') => press(pane, id, 'run')

const mountPlain = ($: Engine) => $.ui.mount({ ...PANE, surface: 'vscode' })

// What the plain drawer shows for the same pane: the terminal draws a Client, so its look is read where the engine draws it.
async function plain<T>($: Engine, read: (ui: Awaited<ReturnType<typeof mountPlain>>) => Promise<T>): Promise<T> {
  const ui = await mountPlain($)
  try {
    return await read(ui)
  } finally {
    await ui.unmount()
  }
}

const logs = (events: string[]) => events.filter(e => e.startsWith('log: ')).map(e => e.slice(5))
const toasts = (events: string[]) => events.filter(e => e.startsWith('toast: ')).map(e => e.slice(7))
const state = async ($: Engine) => (await $.tool.call({ tool: LIST })).result

test('Run asks first: the item is confirming, nothing starts and the agent hears nothing', async ($, on) => {
  const { sent, ran, events } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'run')

  expect(await state($)).toMatch(/^#1 \[confirming\]/)
  expect(ran).toEqual([])
  expect(events).toEqual([])
  expect(sent).toEqual([])
  await pane.unmount()
})

test('a script with hidden characters from an older saved list neither runs nor copies', async ($, on) => {
  const { events, copied, spawned } = await seeded($, on, [todo({ kind: 'run', script: 'ls\x1b[2K' }), todo({ id: '2', kind: 'terminal', script: 'ls\u{202E}' })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await press(pane, '1', 'run')
  await press(pane, '2', 'copy')
  expect(await state($)).toContain('#1 [open]')
  expect(spawned).toEqual([])
  expect(copied).toEqual([])
  expect(toasts(events)).toEqual(['#1 has hidden characters in its script, so it cannot be used', '#2 has hidden characters in its script, so it cannot be used'])
  await pane.unmount()
})

test('a folder, link or image path with hidden characters from an older list neither runs nor opens', async ($, on) => {
  const { events, ran, spawned } = await seeded($, on, [
    todo({ kind: 'run', script: 'ls', cwd: '/w\u202e' }),
    todo({ id: '2', kind: 'link', url: 'https://a\u200b' }),
    todo({ id: '3', kind: 'image', paths: ['/a\u202e.png'] }),
  ])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await press(pane, '1', 'run')
  await press(pane, '2', 'open')
  await press(pane, '3', 'open')
  expect(await state($)).toContain('#1 [open]')
  expect(spawned).toEqual([])
  expect(ran.filter(argv => argv[0] === 'open')).toEqual([])
  expect(toasts(events)).toEqual(['#1 has hidden characters in its cwd, so it cannot be used', '#2 has hidden characters in its url, so it cannot be used', '#3 has hidden characters in its paths, so it cannot be used'])
  await pane.unmount()
})

test('Run on an older item with no folder, in a session folder with hidden characters, never asks', async ($, on) => {
  const { events } = await seeded($, on, [todo({ kind: 'run', script: 'ls' })], { cwd: '/w\u{202E}' })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await press(pane, '1', 'run')
  expect(await state($)).toContain('#1 [open]')
  expect(toasts(events)).toEqual(['#1 has hidden characters in its cwd, so it cannot be used'])
  await pane.unmount()
})

test('Run on an older item with no folder records the session folder, and one with a relative folder does not run', async ($, on) => {
  const w = await seeded($, on, [todo({ kind: 'run', script: 'ls' }), todo({ id: '2', kind: 'run', script: 'ls', cwd: '.' })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await press(pane, '1', 'run')
  await press(pane, '2', 'run')
  const saved = (w.store.get(`list:${SESSION}`) as { todos: Todo[] }).todos
  expect(saved.map(t => [t.status, t.cwd])).toEqual([['confirming', '/work'], ['open', '.']])
  expect(toasts(w.events)).toEqual(['#2 has no absolute folder to run in, so it cannot be run'])
  await pane.unmount()
})

test('a confirming item draws Confirm (primary) and Cancel, and the band counts it', async ($, on) => {
  await seeded($, on, [todo({ id: '1' }), todo({ id: '2' })])
  const first = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await press(first, '2', 'run')
  await first.unmount()
  for (const surface of PLAIN_SURFACES) {
    const pane = await $.ui.mount({ ...PANE, surface })
    expect(await buttons(pane)).toEqual(['close', 'run-1', 'copy-1', 'done-1', 'skip-1', 'confirm-2', 'cancel-2'])
    expect((await pane.find({ key: 'confirm-2' }))?.props.variant).toBe('primary')
    expect((await texts(pane)).join(' ').split('Are you sure you want to run this script?')).toHaveLength(2)
    expect((await pane.find({ key: 'cancel-2' }))?.props.variant).toBeUndefined()
    await pane.unmount()
  }
  const band = await $.ui.mount({ ...BAND, surface: 'vscode' })
  expect((await band.find({ type: 'Text', text: /Human Todo/ }))?.text).toBe('○ 2 Human Todos')
  await band.unmount()
})

test('Cancel returns a confirming item to open and tells the agent nothing', async ($, on) => {
  const { sent, ran } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await confirming(pane)
  await press(pane, '1', 'cancel')

  expect(await state($)).toMatch(/^#1 \[open\]/)
  expect(sent).toEqual([])
  expect(ran).toEqual([])
  await pane.unmount()
})

test('Confirm on the local runner runs the script and reports exit 0 with its output', async ($, on) => {
  const { sent, spawned } = await seeded($, on, [todo({})], { script: () => exits([{ stream: 'stdout', text: 'hello\n' }]) })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })

  await confirming(pane)
  await press(pane, '1', 'confirm')

  expect(spawned.map(s => s.argv)).toEqual([['/bin/zsh', '-lc', 'print -u2 "__human_todo_pid__$$"; ls -la']])
  expect(await state($)).toMatch(/^#1 \[done\]/)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user ran #1 "T" from the pane: exit 0\. Output: \/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log$/)
  await pane.unmount()
})

test('a script that exits non-zero fails the item and reports the exit code and tail', async ($, on) => {
  const { sent } = await seeded($, on, [todo({})], {
    script: () =>
      exits(
        [
          { stream: 'stdout', text: 'a\n' },
          { stream: 'stderr', text: 'boom\n' },
        ],
        3,
      ),
  })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })

  await confirming(pane)
  await press(pane, '1', 'confirm')

  expect(await state($)).toMatch(/^#1 \[failed\]/)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user ran #1 "T" from the pane: exit 3\. Output: \/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log$/)
  await pane.unmount()
})

test('Confirm shows the item running at once and the report follows when the runner finishes', async ($, on) => {
  const { clock, sent } = await seeded($, on, [todo({})], {
    script: async function* () {
      await clock.sleep(500)
      return yield* exits([{ stream: 'stdout', text: 'late\n' }])
    },
  })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })
  await confirming(pane)

  await press(pane, '1', 'confirm')

  expect(await state($)).toMatch(/^#1 \[running\]/)
  expect(sent).toEqual([])
  await clock.sleeping()
  await clock.advance(500)
  expect(await state($)).toMatch(/^#1 \[done\]/)
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user ran #1 "T" from the pane: exit 0\. Output: \/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log$/)
  await pane.unmount()
})

test('a runner that cannot start puts the item back to open with a note and a toast', async ($, on) => {
  const { events, sent } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })

  await confirming(pane)
  await press(pane, '1', 'confirm')

  expect(await state($)).toMatch(/^#1 \[open\]/)
  expect(await plain($, texts)).toContain('Could not start')
  expect(toasts(events)).toEqual(['Could not start #1'])
  expect(sent).toEqual([])
  await $.tool.call({ tool: WITHDRAW, id: '1' })
  expect(logs(events)).toEqual([])
  await pane.unmount()
})

test('Done tells the agent at once and carries a dismissal still waiting', async ($, on) => {
  const { sent, contexts } = await seeded($, on, [todo({ id: '1' }), todo({ id: '2', kind: 'task', title: 'U', script: undefined })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '2', 'skip')
  expect(await state($)).toBe('#1 [open] "T"\n    script: ls -la\n#2 [skipped] "U"')
  expect(sent).toEqual([])

  await press(pane, '1', 'done')
  await $.prompt.submit({ text: 'carry on' })

  expect(sent).toEqual(['[Human Todos] #1 "T": the user marked it done.\n[Human Todos] #2 "U": the user dismissed it.', 'carry on'])
  expect(contexts).toEqual([[], []])
})

test('a dismissal rides the person\'s next prompt as context, and only that one', async ($, on) => {
  const { sent, contexts } = await seeded($, on, [todo({ id: '1', kind: 'task', title: 'U', script: undefined })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'skip')
  await $.prompt.submit({ text: 'carry on' })
  await $.prompt.submit({ text: 'and again' })

  expect(sent).toEqual(['carry on', 'and again'])
  expect(contexts).toEqual([['[Human Todos] #1 "U": the user dismissed it.'], []])
  await pane.unmount()
})

test('a refused prompt keeps the dismissal waiting for the next one that gets through', async ($, on) => {
  const { sent, contexts, fail } = await seeded($, on, [todo({ id: '1', kind: 'task', title: 'U', script: undefined }), todo({ id: '2' })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const notice = '[Human Todos] #1 "U": the user dismissed it.'

  await press(pane, '1', 'skip')
  fail.submit = true
  await press(pane, '2', 'done')
  await $.prompt.submit({ text: 'refused too' }).catch(() => undefined)
  fail.submit = false
  await $.prompt.submit({ text: 'carry on' })

  expect(sent).toEqual(['carry on'])
  expect(contexts).toEqual([[notice]])
  await pane.unmount()
})

test('a pane prompt held by a busy turn carries a dismissal alone; a prompt typed meanwhile does not repeat it', async ($, on) => {
  const { sent, contexts, fail } = await seeded($, on, [todo({ id: '1', kind: 'task', title: 'U', script: undefined }), todo({ id: '2' })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  let release = () => {}
  fail.holdSubmit = new Promise<void>(resolve => (release = resolve))

  await press(pane, '1', 'skip')
  await press(pane, '2', 'done')
  await $.prompt.submit({ text: 'carry on' })
  release()
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(sent).toEqual(['carry on', '[Human Todos] #2 "T": the user marked it done.\n[Human Todos] #1 "U": the user dismissed it.'])
  expect(contexts).toEqual([[], []])
  await pane.unmount()
})

test('Clear finished keeps a dismissal waiting for the next prompt, saved with the list', async ($, on) => {
  const { store, contexts } = await seeded($, on, [todo({ id: '1', kind: 'task', title: 'U', script: undefined })])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const notice = '[Human Todos] #1 "U": the user dismissed it.'
  const saved = () => (store.get(`list:${SESSION}`) as { notices: string[] }).notices

  await press(pane, '1', 'skip')
  await pane.post({ type: 'clear' })
  expect(await state($)).toBe('No to-dos.')
  expect(saved()).toEqual([notice])

  await $.prompt.submit({ text: 'carry on' })
  expect(contexts).toEqual([[notice]])
  expect(saved()).toEqual([])
  await pane.unmount()
})

const herdrItem = (over: Partial<Todo> = {}) => todo({ status: 'running', runner: 'herdr', herdrSession: BG, token: 't', paneId: 'pane1', tabId: 'tab1', ...over })

// A herdr that already holds the tab the seeded running item points at.
function herdrWithTab() {
  const fake = herdrFake()
  fake.panes.set('pane1', { tab: 'tab1', lines: [], isIdle: false, isAlive: true })
  return { fake, run: (argv: readonly string[]) => fake.run(argv.at(-1) ?? '') ?? {} }
}

test('Stop shows a toast, marks the item stopping, then asks the runner to stop', async ($, on) => {
  const { fake, run } = herdrWithTab()
  const { events } = await seeded($, on, [herdrItem()], { run })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'stop')

  expect(events).toEqual(['toast: Stopping #1'])
  expect(fake.ran('herdr pane send-keys')).toEqual(["herdr pane send-keys 'pane1' ctrl+c"])
  expect(await plain($, texts)).toContain('⠋ Stopping… ')
  expect(await plain($, buttons)).toEqual(['close', 'show-1', 'forceStop-1'])
  await pane.unmount()
})

test('Force stop on a herdr item whose tab has no foreground job sends ctrl+c to the tab again and says so', async ($, on) => {
  const { fake, run } = herdrWithTab()
  fake.idle('pane1')
  const { events } = await seeded($, on, [herdrItem({ isStopping: true })], { run })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'forceStop')

  expect(events).toEqual(['toast: Force stopping #1', 'toast: No process found for #1, so Force stop sent ctrl+c again'])
  expect(fake.ran('herdr pane send-keys')).toEqual(["herdr pane send-keys 'pane1' ctrl+c"])
  await pane.unmount()
})

test('Force stop does nothing for an item that is not stopping', async ($, on) => {
  const { fake, run } = herdrWithTab()
  const { events } = await seeded($, on, [herdrItem()], { run })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'forceStop').catch(() => undefined)

  expect(events).toEqual([])
  expect(fake.ran('herdr pane send-keys')).toEqual([])
  await pane.unmount()
})

test("Show goes to the runner the item ran under: herdr's pane, read on the item's server", async ($, on) => {
  const { fake, run } = herdrWithTab()
  fake.print('pane1', 'building', 'done building')
  const { ran, written } = await seeded($, on, [herdrItem()], { run })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'show')

  expect(fake.sent.filter(s => s.command.startsWith('herdr pane read')).map(s => s.session)).toEqual([BG])
  const [log] = [...written.keys()]
  expect(log).toBe('/home/u/Library/Caches/human-todos/sess-1-1-herdr.log')
  expect(written.get(log!)).toContain('done building')
  expect(ran.filter(argv => argv[0] === 'open')).toEqual([['open', '-t', log]])
  expect(fake.ran('herdr tab focus')).toEqual([])
  await pane.unmount()
})

test('Open runs open for http(s) links only', async ($, on) => {
  const { ran, events } = await seeded($, on, [
    todo({ id: '1', kind: 'link', script: undefined, url: 'https://example.com/a' }),
    todo({ id: '2', kind: 'link', script: undefined, url: 'file:///etc/passwd' }),
  ])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'open')
  expect(ran).toEqual([['open', 'https://example.com/a']])
  await press(pane, '2', 'open')
  expect(ran).toHaveLength(1)
  expect(toasts(events)).toEqual(['Only http and https links open from here'])
  await pane.unmount()
})

test('Open on an image item opens every image in one open call, and tells the person when it fails', async ($, on) => {
  const { ran, events } = await seeded(
    $,
    on,
    [
      todo({ id: '1', kind: 'image', script: undefined, paths: ['/shots/light.png', '/shots/dark.png'] }),
      todo({ id: '2', kind: 'image', script: undefined, paths: ['/shots/broken.png'] }),
    ],
    {
      stats: {
        '/shots/light.png': { kind: 'file', realPath: '/shots/light.png' },
        '/shots/dark.png': { kind: 'file', realPath: '/real/dark.png' },
        '/shots/broken.png': { kind: 'file', realPath: '/shots/broken.png' },
      },
      openExit: argv => (argv.includes('/shots/broken.png') ? 1 : 0),
    },
  )
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await press(pane, '1', 'open')
  expect(ran).toEqual([['open', '/shots/light.png', '/real/dark.png']])
  expect(toasts(events)).toEqual([])
  await press(pane, '2', 'open')
  expect(toasts(events)).toEqual(['Could not open the images for #2'])
  expect(await state($)).toContain('#1 [open]')
  await pane.unmount()
})

test('Open opens nothing unless every path lands on an image file', async ($, on) => {
  const { ran, events } = await seeded(
    $,
    on,
    [
      todo({ id: '1', kind: 'image', script: undefined, paths: ['/shots/a.png', '/shots/app.png'] }),
      todo({ id: '2', kind: 'image', script: undefined, paths: ['/shots/folder.png'] }),
      todo({ id: '3', kind: 'image', script: undefined, paths: ['/shots/gone.png'] }),
    ],
    {
      stats: {
        '/shots/a.png': { kind: 'file', realPath: '/shots/a.png' },
        '/shots/app.png': { kind: 'file', realPath: '/tmp/run.command' },
        '/shots/folder.png': { kind: 'dir', realPath: '/shots/folder.png' },
      },
    },
  )
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  for (const id of ['1', '2', '3']) await press(pane, id, 'open')
  expect(ran.filter(argv => argv[0] === 'open')).toEqual([])
  expect(toasts(events)).toEqual([
    'Could not open #1: app.png is not an image file',
    'Could not open #2: folder.png is not an image file',
    'Could not open #3: gone.png is not an image file',
  ])
  await pane.unmount()
})

test('Copy puts the script on the clipboard of the surface that was pressed', async ($, on) => {
  const { copied } = await seeded($, on, [todo({ script: 'sudo ls' })])
  for (const surface of SURFACES) {
    const pane = await $.ui.mount({ ...PANE, surface })
    await press(pane, '1', 'copy')
    await pane.unmount()
  }

  expect(copied).toEqual([
    { text: 'sudo ls', surface: 'terminal' },
    { text: 'sudo ls', surface: 'desktop' },
  ])
})

test('Open log opens the log file the run writes', async ($, on) => {
  const { ran, written } = await seeded($, on, [todo({})], { script: hangs })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })
  await confirming(pane)
  await press(pane, '1', 'confirm')

  expect(await plain($, buttons)).toEqual(['close', 'openLog-1', 'stop-1'])
  await press(pane, '1', 'openLog')

  const [log] = [...written.keys()]
  expect(log).toMatch(/^\/home\/u\/Library\/Caches\/human-todos\/sess-1-1-[a-z0-9]+\.log$/)
  expect(ran.filter(argv => argv[0] === 'open')).toEqual([['open', '-t', log]])
  await pane.unmount()
})

test('withdrawing, clearing and /clear hand each item that ran to its runner, and skip those that never did', async ($, on) => {
  const fake = herdrFake()
  const { ran } = await seeded(
    $,
    on,
    [
      herdrItem({ id: '1', tabId: 'tabA' }),
      todo({ id: '2', status: 'done', runner: 'local', logPath: '/log/2' }),
      todo({ id: '3', status: 'failed', runner: 'herdr', herdrSession: BG, exitCode: 1, tabId: 'tabC' }),
      todo({ id: '4', kind: 'task', script: undefined }),
      todo({ id: '5', status: 'running', runner: 'local', logPath: '/log/5' }),
      herdrItem({ id: '6', token: 'u', tabId: 'tabF' }),
    ],
    { run: argv => fake.run(argv.at(-1) ?? '') ?? {} },
  )
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const removed = () => ran.filter(argv => argv[0] === 'rm').map(argv => argv[3])
  const closed = () => fake.ran('herdr tab close')

  await $.tool.call({ tool: WITHDRAW, id: '1' })
  expect(closed()).toEqual(["herdr tab close 'tabA'"])

  await $.tool.call({ tool: WITHDRAW, id: '4' })
  expect(closed()).toEqual(["herdr tab close 'tabA'"])
  expect(removed()).toEqual([])

  await pane.post({ type: 'clear' })
  expect(closed()).toEqual(["herdr tab close 'tabA'", "herdr tab close 'tabC'"])
  expect(removed()).toEqual(['/log/2'])

  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
  expect(closed()).toEqual(["herdr tab close 'tabA'", "herdr tab close 'tabC'", "herdr tab close 'tabF'"])
  expect(removed()).toEqual(['/log/2', '/log/5'])
  expect(await state($)).toBe('No to-dos.')
  await pane.unmount()
})

test('a local cleanup that fails at /clear is told to the person', async ($, on) => {
  const { events } = await seeded($, on, [todo({ status: 'done', runner: 'local', logPath: '/log/1' })])

  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })

  expect(toasts(events)).toEqual(['Could not tidy up after the cleared items'])
  expect(await state($)).toBe('No to-dos.')
})

test('a local cleanup that fails still closes the herdr tab the item once held', async ($, on) => {
  const fake = herdrFake()
  const run = (argv: readonly string[]) => {
    if (argv[0] === 'rm') throw new Error('rm refused')
    return fake.run(argv.at(-1) ?? '') ?? {}
  }
  const { events } = await seeded($, on, [todo({ status: 'done', runner: 'local', logPath: '/log/1', tabId: 'tabZ', herdrSession: BG })], { run })

  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })

  expect(fake.ran('herdr tab close')).toEqual(["herdr tab close 'tabZ'"])
  expect(toasts(events)).toEqual(['Could not tidy up after the cleared items'])
})

type Choice = { name: string; setup?: Setup; servers?: Record<string, boolean>; canStart?: boolean; pin?: string; started: 'herdr' | 'local'; on?: string }
const CHOICES: Choice[] = [
  { name: "auto runs on mattstack's background server while it runs", started: 'herdr', on: BG },
  { name: "auto starts the plugin's own server when the background one is not running, and runs there", servers: {}, started: 'herdr', on: OWN },
  { name: 'auto runs on the plugin\'s own server when it already runs', servers: { [BG]: false, [OWN]: true }, started: 'herdr', on: OWN },
  { name: 'auto runs in Claude Code when herdr is not installed', setup: { probeExit: 127 }, started: 'local' },
  { name: "auto runs in Claude Code when the plugin's own server will not start", servers: {}, canStart: false, started: 'local' },
  { name: 'a pinned herdr runs on the background server', pin: 'herdr', started: 'herdr', on: BG },
  { name: 'a pinned local runs in Claude Code with a server up, and never asks herdr', pin: 'local', started: 'local' },
]

for (const { name, setup = {}, servers, canStart = true, pin, started, on: server } of CHOICES) {
  test(name, async ($, on) => {
    const fake = herdrFake(servers ? { servers } : {})
    fake.state.canStart = canStart
    const { ran, spawned, clock } = await seeded($, on, [todo({})], { script: () => exits([]), run: argv => fake.run(argv.at(-1) ?? '') ?? {}, ...setup })
    if (pin) await $.command.run({ command: 'todos-runner', args: pin })
    const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

    await confirming(pane)
    await press(pane, '1', 'confirm')
    // A server that will not start is waited for, on the clock, before the run falls back.
    for (let n = 0; n < 60 && fake.ran('herdr pane run').length === 0 && !spawned.some(s => s.argv.at(-1)?.includes('ls -la')); n++) await clock.advance(250)

    expect(fake.ran('herdr pane run').length === 1).toBe(started === 'herdr')
    expect(spawned.some(s => s.argv.at(-1)?.includes('ls -la'))).toBe(started === 'local')
    if (server) expect(fake.sent.filter(s => s.command.startsWith('herdr pane run')).map(s => s.session)).toEqual([server])
    expect(ran.some(argv => argv.join(' ').includes('herdr session list'))).toBe(pin !== 'local')
    await pane.unmount()
  })
}

test("a pinned herdr with no server to run on and none it can start tells the person, and the item stays open", async ($, on) => {
  const fake = herdrFake({ servers: {} })
  fake.state.canStart = false
  const { events, clock, spawned } = await seeded($, on, [todo({})], { script: () => exits([]), run: argv => fake.run(argv.at(-1) ?? '') ?? {} })
  await $.command.run({ command: 'todos-runner', args: 'herdr' })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })

  await confirming(pane)
  await press(pane, '1', 'confirm')
  for (let n = 0; n < 60 && !(await state($)).includes('[open]'); n++) await clock.advance(250)

  expect(await state($)).toMatch(/^#1 \[open\]/)
  expect(toasts(events)).toEqual(['herdr is not running and could not be started, so #1 did not run'])
  expect(spawned).toEqual([])
  await pane.unmount()
})

test('/todos-runner sets the choice and, with no argument, reports it', async ($, on) => {
  world(on)
  await startSession($)

  expect(JSON.stringify(await $.command.run({ command: 'todos-runner', args: '' }))).toContain('Runner is auto.')
  expect(JSON.stringify(await $.command.run({ command: 'todos-runner', args: ' local ' }))).toContain('Run now uses local.')
  expect(JSON.stringify(await $.command.run({ command: 'todos-runner', args: '' }))).toContain('Runner is local.')
  expect(JSON.stringify(await $.command.run({ command: 'todos-runner', args: 'tmux' }))).toContain('Runner is local.')
  expect(JSON.stringify(await $.command.run({ command: 'todos-runner', args: 'auto' }))).toContain('Run now uses herdr when it is available')
})

test('the spinner advances every 100 ms while an item runs and rests when none does', async ($, on) => {
  const { clock } = await seeded($, on, [todo({ id: '1', script: 'first' }), todo({ id: '2' })], {
    script: async function* (script) {
      await clock.sleep(script === 'first' ? 450 : 10_000)
      return yield* exits([])
    },
  })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })

  await confirming(pane)
  await press(pane, '1', 'confirm')
  expect(await plain($, texts)).toContain('⠋ T')
  await clock.sleeping(1)
  await clock.advance(400)
  expect(await plain($, texts)).toContain('⠼ T')
  await clock.advance(50)
  expect(await state($)).toMatch(/^#1 \[done\]/)

  await clock.advance(1000)
  await confirming(pane, '2')
  await press(pane, '2', 'confirm')
  await clock.sleeping(2)
  await clock.advance(100)
  expect(await plain($, texts)).toContain('⠴ T')
  await pane.unmount()
})

test('a second Confirm during a slow herdr probe starts the run once', async ($, on) => {
  const fake = herdrFake()
  const { clock } = await seeded($, on, [todo({})], { probeHold: 1000, run: argv => fake.run(argv.at(-1) ?? '') ?? {} })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await confirming(pane)

  await press(pane, '1', 'confirm')
  expect(await state($)).toMatch(/^#1 \[running\]/)
  expect(await plain($, texts)).toContain('⠋ Running ')
  await clock.sleeping()
  await press(pane, '1', 'confirm').catch(() => undefined)
  await clock.advance(1000)

  expect(fake.ran('herdr pane run')).toHaveLength(1)
  expect(fake.ran('herdr workspace create')).toHaveLength(1)
  await pane.unmount()
})

test('a probe that fails to run falls back to the local runner', async ($, on) => {
  const { spawned, events } = await seeded($, on, [todo({})], { probeDeny: true, script: () => exits([]) })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await confirming(pane)

  await press(pane, '1', 'confirm')

  expect(spawned).toHaveLength(1)
  expect(await state($)).toMatch(/^#1 \[done\]/)
  expect(events).toEqual([])
  await pane.unmount()
})

test('a run starts clean: the last run\'s exit code, output and note are gone', async ($, on) => {
  const { store } = await seeded($, on, [todo({ exitCode: 3, outputTail: 'old', note: 'Stopped' })], { script: hangs })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })
  await confirming(pane)

  await press(pane, '1', 'confirm')

  const [item] = (store.get(`list:${SESSION}`) as { todos: Todo[] }).todos
  expect(item).toMatchObject({ status: 'running', runner: 'local' })
  expect(item?.exitCode).toBeUndefined()
  expect(item?.outputTail).toBeUndefined()
  expect(item?.note).toBeUndefined()
  await pane.unmount()
})

test('a refused message to the agent is told to the person, not dropped', async ($, on) => {
  const { events, sent, fail } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  fail.submit = true

  await press(pane, '1', 'done')

  expect(sent).toEqual([])
  expect(toasts(events)).toEqual(['Could not tell the agent about #1'])
  expect(logs(events)).toEqual(['could not send #1 to the agent'])
  await pane.unmount()
})

test('Send & Done settles the item while a busy turn still holds the message', async ($, on) => {
  const { store, sent, fail } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const list = () => store.get(`list:${SESSION}`) as { todos: Todo[] }
  let release = () => {}
  fail.holdSubmit = new Promise<void>(resolve => (release = resolve))
  await press(pane, '1', 'message')

  await pane.post({ type: 'send', id: '1', text: 'here it is', done: true }, { in: 'human-todos-pane' })
  for (let tick = 0; tick < 100 && list().todos[0]?.status !== 'done'; tick++) await new Promise(resolve => setTimeout(resolve, 0))

  expect(list().todos[0]?.status).toBe('done')
  release()
  for (let tick = 0; tick < 100 && sent.length === 0; tick++) await new Promise(resolve => setTimeout(resolve, 0))
  expect(sent).toEqual(['[Human Todos] #1 "T": the user marked it done and says: here it is'])
  await pane.unmount()
})

test('a dropped Send & Done still settles the item, and its words go with the next prompt', async ($, on) => {
  const { events, store, sent, fail } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const saved = () => (store.get(`list:${SESSION}`) as { todos: Todo[]; notices?: string[] })
  await press(pane, '1', 'message')
  fail.submit = true

  await pane.post({ type: 'send', id: '1', text: 'here it is', done: true }, { in: 'human-todos-pane' })
  for (let tick = 0; tick < 100 && !saved().notices?.length; tick++) await new Promise(resolve => setTimeout(resolve, 0))

  expect(sent).toEqual([])
  expect(saved().todos[0]?.status).toBe('done')
  expect(saved().notices).toEqual(['[Human Todos] #1 "T": the user marked it done and says: here it is'])
  expect(toasts(events)).toEqual(['Could not tell the agent about #1 yet; your message goes with the next prompt'])
  await pane.unmount()
})

test('Send pressed again while a busy turn holds the first message sends it once', async ($, on) => {
  const { events, store, sent, fail } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const status = () => (store.get(`list:${SESSION}`) as { todos: Todo[] }).todos[0]?.status
  let release = () => {}
  fail.holdSubmit = new Promise<void>(resolve => (release = resolve))
  await press(pane, '1', 'message')

  const first = pane.post({ type: 'send', id: '1', text: 'here it is', done: false }, { in: 'human-todos-pane' })
  // The hold is taken once the first Send's prompt is waiting, which is after it claimed the item; a slow machine can
  // need more than one tick to get there.
  for (let tick = 0; tick < 100 && fail.holdSubmit !== null; tick++) await new Promise(resolve => setTimeout(resolve, 0))
  await pane.post({ type: 'send', id: '1', text: 'here it is', done: false }, { in: 'human-todos-pane' })
  await pane.post({ type: 'send', id: '1', text: 'here it is', done: false }, { in: 'human-todos-pane' })

  const waiting = '#1 is already on its way to the agent; it goes in when the current turn ends'
  expect(toasts(events)).toEqual([waiting, waiting])
  release()
  await first
  // A post can return before the work it started has saved the item, so the test waits for the item itself.
  for (let tick = 0; tick < 100 && sent.length === 0; tick++) await new Promise(resolve => setTimeout(resolve, 0))

  expect(sent).toEqual(['[Human Todos] #1 "T": the user says: here it is'])
  expect(status()).toBe('open')
  await pane.unmount()
})

// One Client's posts in a tick collapse into the last, so the second Send comes from a second drawing of the pane.
test('two Sends posted in the same tick send the message once', async ($, on) => {
  const { events, sent, fail } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const other = await $.ui.mount({ ...PANE, surface: 'desktop' })
  let release = () => {}
  fail.holdSubmit = new Promise<void>(resolve => (release = resolve))
  await press(pane, '1', 'message')

  const posts = [
    pane.post({ type: 'send', id: '1', text: 'here it is', done: false }, { in: 'human-todos-pane' }),
    other.post({ type: 'send', id: '1', text: 'here it is', done: false }, { in: 'human-todos-pane' }),
  ]
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  await Promise.all(posts)
  for (let tick = 0; tick < 50; tick++) await new Promise(resolve => setTimeout(resolve, 0))

  expect(toasts(events)).toEqual(['#1 is already on its way to the agent; it goes in when the current turn ends'])
  expect(sent).toEqual(['[Human Todos] #1 "T": the user says: here it is'])
  await other.unmount()
  await pane.unmount()
})

test("a send held from the last session does not block the new session's item with the same number", async ($, on) => {
  const { events, store, sent, fail, setSession } = await seeded($, on, [todo({})])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  fail.holdSubmit = new Promise<void>(() => {})
  await press(pane, '1', 'message')
  void pane.post({ type: 'send', id: '1', text: 'old', done: false }, { in: 'human-todos-pane' })
  await new Promise(resolve => setTimeout(resolve, 0))

  store.set('list:sess-2', { todos: [todo({ title: 'New' })], nextId: 2, savedAt: 1_000_000 })
  setSession('sess-2')
  await state($)
  await pane.post({ type: 'send', id: '1', text: 'new', done: false }, { in: 'human-todos-pane' })

  expect(toasts(events)).toEqual([])
  expect(sent).toEqual(['[Human Todos] #1 "New": the user says: new'])
  await pane.unmount()
})

test('with the pane closed and nothing drawn, a finished run is still reported', async ($, on) => {
  const { clock, sent } = await seeded($, on, [todo({})], {
    script: async function* () {
      await clock.sleep(1000)
      return yield* exits([{ stream: 'stdout', text: 'ok\n' }])
    },
  })
  await $.command.run({ command: 'todos', args: '' })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run({ command: 'todos-runner', args: 'local' })
  await confirming(pane)
  await press(pane, '1', 'confirm')
  await pane.post({ type: 'hide' })
  await pane.unmount()

  await clock.sleeping()
  await clock.advance(1000)

  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user ran #1 "T" from the pane: exit 0\. Output: \/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log$/)
})

test('Stop during the herdr probe cancels the run: the item is open again and nothing launches', async ($, on) => {
  const fake = herdrFake()
  const { clock } = await seeded($, on, [todo({})], { probeHold: 1000, run: argv => fake.run(argv.at(-1) ?? '') ?? {} })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await confirming(pane)
  await press(pane, '1', 'confirm')
  expect(await state($)).toMatch(/^#1 \[running\]/)
  await clock.sleeping()

  await press(pane, '1', 'stop')
  await clock.advance(1000)

  expect(await state($)).toMatch(/^#1 \[open\]/)
  expect(await plain($, texts)).toContain('Stopped')
  expect(fake.ran('herdr pane run')).toEqual([])
  expect(fake.ran('herdr workspace create')).toEqual([])
  await pane.unmount()
})

test('two Confirm presses in the same tick start the run once', async ($, on) => {
  const { clock, spawned } = await seeded($, on, [todo({})], { script: () => exits([]), run: () => ({}) })
  await $.command.run({ command: 'todos-runner', args: 'local' })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // A Client's posts in one tick reach the plugin as its last one, so the second press comes from another drawing.
  const other = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await confirming(pane)

  await Promise.all([press(pane, '1', 'confirm'), press(other, '1', 'confirm')])
  await clock.settle()

  expect(spawned).toHaveLength(1)
  await pane.unmount()
  await other.unmount()
})

test('a herdr run that cannot be typed closes its tab and clears the item\'s pane and tab', async ($, on) => {
  const fake = herdrFake()
  fake.state.isRunRefused = true
  const { events, store } = await seeded($, on, [todo({})], { run: argv => fake.run(argv.at(-1) ?? '') ?? {} })
  await $.command.run({ command: 'todos-runner', args: 'herdr' })
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await confirming(pane)
  await press(pane, '1', 'confirm')

  const saved = (store.get(`list:${SESSION}`) as { todos: Todo[] }).todos[0]
  expect(saved).toMatchObject({ status: 'open', note: 'Could not start' })
  expect(saved?.paneId).toBeUndefined()
  expect(saved?.tabId).toBeUndefined()
  expect(fake.ran('herdr tab close')).toHaveLength(1)
  expect(toasts(events)).toEqual(['Could not start #1'])
  await pane.unmount()
})

test('withdrawing an item that now runs locally still closes the herdr tab it once held', async ($, on) => {
  const fake = herdrFake()
  const { ran } = await seeded($, on, [todo({ status: 'done', runner: 'local', logPath: '/log/1', tabId: 'tabZ', herdrSession: BG })], { run: argv => fake.run(argv.at(-1) ?? '') ?? {} })

  await $.tool.call({ tool: WITHDRAW, id: '1' })

  expect(fake.ran('herdr tab close')).toEqual(["herdr tab close 'tabZ'"])
  expect(ran.filter(argv => argv[0] === 'rm').map(argv => argv[3])).toEqual(['/log/1'])
})
