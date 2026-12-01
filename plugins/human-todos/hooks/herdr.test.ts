import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import type { Todo } from '../types'
import { BG, OWN, SESSION, herdrFake, press, startSession, words, world } from './test-world'

type On = Parameters<typeof world>[0]

const WITHDRAW = 'mcp__human-todos__withdraw'

const PANE = {
  plugin: 'human-todos',
  component: 'Pane',
  requestId: 'human-todos',
  surface: 'terminal',
  props: { title: 'Human Todos', isFocused: false, bodyColumns: 40, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const todo = (over: Partial<Todo>): Todo => ({ id: '1', kind: 'run', title: 'T', script: 'make', status: 'open', ...over })

const wrapperFor = (token: string, script: string, cwd = '/work') =>
  `zsh -c 'trap : INT; printf "__todo_pid_${token} %s\\n" $$; builtin cd -qP -- "$2" && zsh -lc "$1"; printf "\\n__todo_exit_${token} %s\\n" $?' todo '${script.replace(/'/g, `'\\''`)}' '${cwd}'`

// `gitDir` is what git answers for the session folder's shared git dir; left out, the folder is not in a git repo.
// `servers` are the herdr sessions running beside the visible one (mattstack's background server by default).
async function seeded($: Engine, on: On, list: Todo[], opts: { hasRt?: boolean; session?: boolean; gitDir?: string; servers?: Record<string, boolean> } = {}) {
  const w = world(on, { entries: { [`list:${SESSION}`]: { todos: list, nextId: 20, savedAt: 1_000_000 } } })
  const fake = herdrFake({ hasRt: opts.hasRt ?? true, ...(opts.servers && { servers: opts.servers }) })
  mock.env(on, { HOME: '/home/u' })
  const written = new Map<string, string>()
  on('fs.write', (_, e) => {
    written.set(e.path, e.text)
    return { value: undefined }
  })
  const opened: string[][] = []
  const toasts: string[] = []
  const ran: string[][] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  // The git commands the plugin ran, each through the login shell as herdr's are.
  const gitAsked: string[] = []
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    const command = e.argv.at(-1) ?? ''
    if (e.argv[0] === '/bin/zsh' && e.argv[1] === '-lc' && command.includes('git rev-parse')) {
      gitAsked.push(command)
      const answer = opts.gitDir ? { exitCode: 0, stdout: `${opts.gitDir}\n`, stderr: '' } : { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' }
      return { value: { ...answer, isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'open') {
      opened.push([...e.argv])
      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'rm') return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const reply = fake.run(e.argv.at(-1) ?? '')
    if (!reply) return { deny: `unexpected command ${e.argv.join(' ')}` }
    return { value: { ...reply, isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await startSession($)
  await $.command.run({ command: 'todos-runner', args: 'herdr' })
  const pane = await $.ui.mount(PANE)
  const run1 = async (id: string) => {
    const polls = w.clock.ticks(1000)
    await press(pane, id, 'run')
    await press(pane, id, 'confirm')
    while (w.clock.ticks(1000) === polls && item(id)?.status === 'running') await w.clock.settle()
  }
  const items = () => (w.store.get(`list:${SESSION}`) as { todos: Todo[] }).todos
  const item = (id: string) => items().find(t => t.id === id)
  const tokenOf = (id: string) => item(id)?.token ?? ''
  return { ...w, fake, pane, toasts, ran, gitAsked, written, opened, run1, item, tokenOf }
}

test('the first run creates a background workspace and names its tab; the second adds a tab to it', async ($, on) => {
  const { run1, fake, item } = await seeded($, on, [
    todo({ id: '1', title: 'Sign in' }),
    todo({ id: '2', title: 'x'.repeat(60) }),
  ])

  await run1('1')
  expect(fake.ran('herdr workspace create')).toEqual(["herdr workspace create --cwd '/work' --label 'Human Todos' --no-focus"])
  expect(fake.ran('herdr tab rename')).toEqual([`herdr tab rename '${item('1')?.tabId}' 'work #1 Sign in'`])
  expect(item('1')).toMatchObject({ status: 'running', runner: 'herdr', paneId: expect.any(String), tabId: expect.any(String) })

  await run1('2')
  expect(fake.ran('herdr workspace create')).toHaveLength(1)
  const ws = [...fake.workspaces][0]
  const label = `work #2 ${'x'.repeat(60)}`.slice(0, 40)
  expect(fake.ran('herdr tab create')).toEqual([`herdr tab create --workspace '${ws}' --cwd '/work' --label '${label}' --no-focus`])
  expect(label).toHaveLength(40)
  expect(item('2')?.tabId).not.toBe(item('1')?.tabId)
  expect(item('2')?.paneId).not.toBe(item('1')?.paneId)
})

test('with no stored workspace, a run reuses the "Human Todos" workspace another session left, and creates none', async ($, on) => {
  const { run1, fake, item } = await seeded($, on, [todo({ id: '1', title: 'Sign in' }), todo({ id: '2', title: 'Deploy' })])
  fake.addWorkspace('mattstack')
  const shared = fake.addWorkspace('Human Todos')

  await run1('1')
  await run1('2')

  expect(fake.ran('herdr workspace create')).toEqual([])
  expect(fake.ran('herdr tab create')).toEqual([
    `herdr tab create --workspace '${shared}' --cwd '/work' --label 'work #1 Sign in' --no-focus`,
    `herdr tab create --workspace '${shared}' --cwd '/work' --label 'work #2 Deploy' --no-focus`,
  ])
  expect(item('1')).toMatchObject({ status: 'running', runner: 'herdr' })
  // The id found is stored, so the second run asks for it by id instead of listing again.
  expect(fake.ran('herdr workspace list')).toHaveLength(1)
})

test('a stored workspace that is gone falls back to the "Human Todos" one herdr has', async ($, on) => {
  const { run1, fake } = await seeded($, on, [todo({ id: '1' }), todo({ id: '2' })])
  await run1('1')
  fake.workspaces.clear()
  const shared = fake.addWorkspace('Human Todos')

  await run1('2')

  expect(fake.ran('herdr workspace create')).toHaveLength(1)
  expect(fake.ran('herdr tab create')).toEqual([`herdr tab create --workspace '${shared}' --cwd '/work' --label 'work #2 T' --no-focus`])
})

test('a workspace is created only when herdr has none called "Human Todos"', async ($, on) => {
  const { run1, fake } = await seeded($, on, [todo({ id: '1' })])
  fake.addWorkspace('mattstack')
  fake.addWorkspace('Human Todos (old)')

  await run1('1')

  expect(fake.ran('herdr workspace create')).toEqual(["herdr workspace create --cwd '/work' --label 'Human Todos' --no-focus"])
})

test("outside a git repo a tab's label names the session's folder, not the run's cwd, so tabs from several sessions stay apart", async ($, on) => {
  const { run1, fake, item, gitAsked } = await seeded($, on, [todo({ id: '1', title: 'Deploy', cwd: '/elsewhere/other-repo' })])

  await run1('1')

  expect(gitAsked).toEqual(["cd '/work' && git rev-parse --path-format=absolute --git-common-dir"])
  expect(fake.labels.get(item('1')?.tabId ?? '')).toBe('work #1 Deploy')
})

test("in a git worktree a tab's label names the repo the worktree belongs to, not the worktree's folder", async ($, on) => {
  const { run1, fake, item, gitAsked } = await seeded($, on, [todo({ id: '1', title: 'Deploy' })], { gitDir: '/Users/me/src/mattstack/.git' })

  await run1('1')

  expect(gitAsked).toEqual(["cd '/work' && git rev-parse --path-format=absolute --git-common-dir"])
  expect(fake.labels.get(item('1')?.tabId ?? '')).toBe('mattstack #1 Deploy')
})

test('a run uses the item\'s cwd for its tab', async ($, on) => {
  const { run1, fake } = await seeded($, on, [todo({ cwd: '/elsewhere' })])

  await run1('1')

  expect(fake.ran('herdr workspace create')[0]).toContain("--cwd '/elsewhere'")
})

test('a stored workspace that herdr no longer knows is replaced', async ($, on) => {
  const { run1, fake, item } = await seeded($, on, [todo({ id: '1' }), todo({ id: '2' })])
  await run1('1')
  fake.workspaces.clear()

  await run1('2')

  expect(fake.ran('herdr workspace create')).toHaveLength(2)
  expect(fake.ran('herdr tab create')).toEqual([])
  expect(item('2')).toMatchObject({ status: 'running' })
})

test('the script is typed inside the wrapper with the item\'s token', async ($, on) => {
  const { run1, fake, item, tokenOf } = await seeded($, on, [todo({ script: 'make test' })])

  await run1('1')

  const typed = fake.panes.get(item('1')?.paneId ?? '')?.typed
  expect(tokenOf('1')).toMatch(/^[a-z0-9]{4,6}$/)
  expect(typed).toBe(wrapperFor(tokenOf('1'), 'make test'))
  expect(fake.ran('herdr pane run')).toHaveLength(1)
})

test('quotes, a dollar, a backslash and a newline in a script survive the wrapper', async ($, on) => {
  const body = `it's "q" $HOME \\ \\\\n\nsecond 'line'`
  const script = `cat <<'EOF'\n${body}\nEOF`
  const { run1, fake, item, tokenOf } = await seeded($, on, [todo({ script })])

  await run1('1')

  const typed = fake.panes.get(item('1')?.paneId ?? '')?.typed ?? ''
  expect(typed).toBe(wrapperFor(tokenOf('1'), script))
  const [shell, flag, inline, name, given] = words(typed)
  expect([shell, flag, name]).toEqual(['zsh', '-c', 'todo'])
  expect(inline).toBe(`trap : INT; printf "__todo_pid_${tokenOf('1')} %s\\n" $$; builtin cd -qP -- "$2" && zsh -lc "$1"; printf "\\n__todo_exit_${tokenOf('1')} %s\\n" $?`)
  expect(given).toBe(script)
})

test("the first poll records the process group the wrapper's pid line names, and that line is never output", async ($, on) => {
  const { run1, fake, item, clock } = await seeded($, on, [todo({})])
  await run1('1')
  const pane = item('1')?.paneId ?? ''
  fake.print(pane, 'one')

  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'running', pgid: fake.panes.get(pane)?.pid, liveTail: ['one'] })
  fake.finish(pane, 0)
  await clock.advance(1000)
  expect(item('1')).toMatchObject({ status: 'done', outputTail: 'one' })
})

test('each second the live tail is the last 3 lines after the echoed command, until the marker', async ($, on) => {
  const { run1, fake, item, clock } = await seeded($, on, [todo({})])
  await run1('1')
  const pane = item('1')?.paneId ?? ''
  fake.print(pane, 'one', '', 'two', 'three', 'four')

  await clock.advance(999)
  expect(item('1')?.liveTail).toEqual([])
  await clock.advance(1)
  expect(item('1')?.liveTail).toEqual(['two', 'three', 'four'])
  expect(fake.ran('herdr pane read')).toEqual([`herdr pane read '${pane}' --source recent-unwrapped --lines 400`])
})

test('the marker ends the run with its exit code and the output before it', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({})])
  await run1('1')
  const pane = item('1')?.paneId ?? ''
  fake.print(pane, 'building', 'done building')
  fake.finish(pane, 0)

  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'done', exitCode: 0, outputTail: 'building\ndone building' })
  expect(item('1')?.liveTail).toBeUndefined()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user ran #1 "T" from the pane: exit 0\. Output: \/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log$/)
  const reads = fake.ran('herdr pane read').length
  await clock.advance(3000)
  expect(fake.ran('herdr pane read')).toHaveLength(reads)
})

test('a non-zero exit fails the item', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({})])
  await run1('1')
  fake.print(item('1')?.paneId ?? '', 'boom')
  fake.finish(item('1')?.paneId ?? '', 3)

  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'failed', exitCode: 3 })
  expect(sent[0]).toContain('exit 3')
})

test('a reused tab runs the script in the folder Confirm showed, whatever folder its shell is in', async ($, on) => {
  const { run1, fake, item, tokenOf, clock, pane: ui } = await seeded($, on, [todo({ script: 'make', cwd: '/shown' })])
  await run1('1')
  const pane = item('1')?.paneId ?? ''
  await press(ui, '1', 'stop')
  await clock.advance(1000)
  await run1('1')
  expect(item('1')?.paneId).toBe(pane)
  expect(fake.panes.get(pane)?.typed).toBe(wrapperFor(tokenOf('1'), 'make', '/shown'))
})

test('a rerun reuses its tab and ignores the marker of the run before', async ($, on) => {
  const { run1, fake, item, clock, pane } = await seeded($, on, [todo({})])
  await run1('1')
  const tab = item('1')?.paneId ?? ''
  const first = item('1')?.token
  fake.print(tab, 'first run')
  await press(pane, '1', 'stop')
  await clock.advance(1000)
  expect(item('1')).toMatchObject({ status: 'open', note: 'Stopped' })

  await run1('1')
  fake.print(tab, 'second run')
  await clock.advance(1000)

  expect(fake.ran('herdr tab create')).toEqual([])
  expect(fake.ran('herdr workspace create')).toHaveLength(1)
  expect(item('1')?.token).not.toBe(first)
  expect(item('1')).toMatchObject({ status: 'running', paneId: tab })
  expect(item('1')?.liveTail).toEqual(['second run'])
})

test('two runs at once each have their own tab, token and exit code', async ($, on) => {
  const { run1, fake, item, tokenOf, clock, sent } = await seeded($, on, [todo({ id: '1', title: 'A' }), todo({ id: '2', title: 'B' })])
  await run1('1')
  await run1('2')
  expect(tokenOf('1')).not.toBe(tokenOf('2'))
  fake.print(item('1')?.paneId ?? '', 'from a')
  fake.print(item('2')?.paneId ?? '', 'from b')
  fake.finish(item('2')?.paneId ?? '', 4)

  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'running', liveTail: ['from a'] })
  expect(item('2')).toMatchObject({ status: 'failed', exitCode: 4, outputTail: 'from b' })
  fake.finish(item('1')?.paneId ?? '', 0)
  await clock.advance(1000)
  expect(item('1')).toMatchObject({ status: 'done', exitCode: 0, outputTail: 'from a' })
  expect(sent).toHaveLength(2)
  expect(sent[0]).toContain('#2 "B"')
  expect(sent[1]).toContain('#1 "A"')
})

test('no marker and an idle shell on 2 consecutive polls ends the run without an exit code', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({})])
  await run1('1')
  const pane = item('1')?.paneId ?? ''
  fake.print(pane, 'partial')
  fake.idle(pane)

  await clock.advance(1000)
  expect(item('1')).toMatchObject({ status: 'running' })
  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'open', note: 'Ended without an exit code.', outputTail: 'partial' })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] #1 "T" ended in its tab without reporting an exit code \(most likely stopped\)\. It is open again\. Output: (\(no output\)|\/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log)$/)
})

test('one idle poll followed by activity does not end the run', async ($, on) => {
  const { run1, fake, item, clock } = await seeded($, on, [todo({})])
  await run1('1')
  const pane = item('1')?.paneId ?? ''
  fake.idle(pane)
  await clock.advance(1000)

  const live = fake.panes.get(pane)
  if (live) live.isIdle = false
  await clock.advance(1000)
  if (live) live.isIdle = true
  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'running' })
})

test('a tab that is closed mid-run ends it after 2 failed reads, never spinning forever', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({})])
  await run1('1')
  fake.print(item('1')?.paneId ?? '', 'working')
  await clock.advance(1000)
  fake.closeTab(item('1')?.tabId ?? '')

  await clock.advance(1000)
  expect(item('1')).toMatchObject({ status: 'running' })
  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'open', note: 'Ended without an exit code.', outputTail: 'working' })
  expect(sent).toHaveLength(1)
  const reads = fake.ran('herdr pane read').length
  await clock.advance(5000)
  expect(fake.ran('herdr pane read')).toHaveLength(reads)
})

test('a read that fails once and then recovers does not end the run', async ($, on) => {
  const { run1, fake, item, clock } = await seeded($, on, [todo({})])
  await run1('1')
  const pane = fake.panes.get(item('1')?.paneId ?? '')
  if (!pane) throw new Error('no pane')

  pane.isAlive = false
  await clock.advance(1000)
  pane.isAlive = true
  await clock.advance(2000)
  pane.isAlive = false
  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'running' })
})

test('Stop sends ctrl+c to the tab, and the marker that follows reports stopped', async ($, on) => {
  const { run1, fake, item, clock, pane, sent, toasts } = await seeded($, on, [todo({})])
  await run1('1')
  fake.print(item('1')?.paneId ?? '', 'running')

  await press(pane, '1', 'stop')

  expect(toasts).toEqual(['Stopping #1'])
  expect(fake.ran('herdr pane send-keys')).toEqual([`herdr pane send-keys '${item('1')?.paneId}' ctrl+c`])
  expect(item('1')).toMatchObject({ status: 'running', isStopping: true })
  await clock.advance(1000)

  expect(item('1')).toMatchObject({ status: 'open', note: 'Stopped', outputTail: 'running\n^C' })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user stopped #1 "T" before it finished\. It is open again\. Output: (\(no output\)|\/home\/u\/Library\/Caches\/human-todos\/runs\/sess-1-1-\d+\.log)$/)
})

test("Force stop kills the process group of a script that ignores ctrl+c and reports it stopped", async ($, on) => {
  const { run1, fake, item, clock, pane, sent, toasts, ran } = await seeded($, on, [todo({ script: "trap '' INT TERM; sleep 60" })])
  fake.state.isCtrlCEnding = false
  await run1('1')
  const paneId = item('1')?.paneId ?? ''
  fake.print(paneId, 'waiting')
  await press(pane, '1', 'stop')
  await clock.advance(1000)
  expect(item('1')).toMatchObject({ status: 'running', isStopping: true })

  await press(pane, '1', 'forceStop')

  expect(ran).toContainEqual(['/bin/sh', '-c', `kill -KILL -- -${fake.panes.get(paneId)?.pid}`])
  expect(fake.panes.get(paneId)?.isKilled).toBe(true)
  expect(toasts).toEqual(['Stopping #1', 'Force stopping #1'])
  expect(item('1')).toMatchObject({ status: 'open', note: 'Stopped', outputTail: 'waiting', isStopping: false })
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatch(/^\[Human Todos\] The user stopped #1 "T" before it finished\. It is open again\. Output: /)
  expect(fake.ran('herdr pane send-keys')).toHaveLength(1)
  await clock.advance(5000)
  expect(sent).toHaveLength(1)
})

test('Force stop before any poll has recorded the process group reads it from the pane', async ($, on) => {
  const { run1, fake, item, pane, sent } = await seeded($, on, [todo({})])
  fake.state.isCtrlCEnding = false
  await run1('1')
  await press(pane, '1', 'stop')
  expect(item('1')?.pgid).toBeUndefined()

  await press(pane, '1', 'forceStop')

  expect(fake.panes.get(item('1')?.paneId ?? '')?.isKilled).toBe(true)
  expect(item('1')).toMatchObject({ status: 'open', note: 'Stopped' })
  expect(sent).toHaveLength(1)
})

test("a pid line that scrolled out before any poll leaves Force stop the pane's foreground group to kill", async ($, on) => {
  const { run1, fake, item, clock, pane, sent } = await seeded($, on, [todo({})])
  fake.state.isCtrlCEnding = false
  fake.state.printsPid = false
  await run1('1')
  await press(pane, '1', 'stop')
  await clock.advance(1000)
  expect(item('1')?.pgid).toBeUndefined()

  await press(pane, '1', 'forceStop')

  expect(fake.panes.get(item('1')?.paneId ?? '')?.isKilled).toBe(true)
  expect(item('1')).toMatchObject({ status: 'open', note: 'Stopped' })
  expect(sent).toHaveLength(1)
})

test("a recorded group that is no longer the pane's foreground job is never killed; Force stop sends ctrl+c again and says so", async ($, on) => {
  const { run1, fake, item, clock, pane, sent, toasts, ran } = await seeded($, on, [todo({})])
  fake.state.isCtrlCEnding = false
  await run1('1')
  await press(pane, '1', 'stop')
  await clock.advance(1000)
  const live = fake.panes.get(item('1')?.paneId ?? '')
  if (!live) throw new Error('no pane')
  expect(item('1')?.pgid).toBe(live.pid)
  live.pid = 9999

  await press(pane, '1', 'forceStop')

  expect(ran.some(argv => argv.at(-1)?.startsWith('kill'))).toBe(false)
  expect(fake.ran('herdr pane send-keys')).toHaveLength(2)
  expect(toasts).toEqual(['Stopping #1', 'Force stopping #1', 'No process found for #1, so Force stop sent ctrl+c again'])
  expect(item('1')).toMatchObject({ status: 'running', isStopping: true })
  expect(sent).toEqual([])
})

test("with no foreground job herdr can name, Force stop sends ctrl+c again and says so", async ($, on) => {
  const { run1, fake, item, clock, pane, sent, toasts, ran } = await seeded($, on, [todo({})])
  fake.state.isCtrlCEnding = false
  await run1('1')
  await press(pane, '1', 'stop')
  await clock.advance(1000)
  fake.state.isInfoRefused = true

  await press(pane, '1', 'forceStop')

  expect(ran.some(argv => argv.at(-1)?.startsWith('kill'))).toBe(false)
  expect(fake.ran('herdr pane send-keys')).toEqual([`herdr pane send-keys '${item('1')?.paneId}' ctrl+c`, `herdr pane send-keys '${item('1')?.paneId}' ctrl+c`])
  expect(toasts).toEqual(['Stopping #1', 'Force stopping #1', 'No process found for #1, so Force stop sent ctrl+c again'])
  expect(item('1')).toMatchObject({ status: 'running', isStopping: true })
  expect(sent).toEqual([])
})

test('a kill that fails leaves the run running and says so', async ($, on) => {
  const { run1, fake, item, clock, pane, sent, toasts } = await seeded($, on, [todo({})])
  fake.state.isCtrlCEnding = false
  fake.state.isKillRefused = true
  await run1('1')
  await press(pane, '1', 'stop')
  await clock.advance(1000)

  await press(pane, '1', 'forceStop')

  expect(toasts).toEqual(['Stopping #1', 'Force stopping #1', 'Could not force stop #1'])
  expect(item('1')).toMatchObject({ status: 'running', isStopping: true })
  expect(sent).toEqual([])
})

test('a Stop that herdr refuses puts the button back and says so', async ($, on) => {
  const { run1, fake, item, clock, pane, toasts, sent } = await seeded($, on, [todo({})])
  await run1('1')
  const live = fake.panes.get(item('1')?.paneId ?? '')
  if (!live) throw new Error('no pane')
  live.isAlive = false

  await press(pane, '1', 'stop')

  expect(toasts).toEqual(['Stopping #1', 'Could not stop #1'])
  expect(item('1')).toMatchObject({ status: 'running', isStopping: false })
  live.isAlive = true
  await clock.advance(1000)
  expect(sent).toEqual([])
})

type Node = { children?: unknown[] }
const shown = (node: unknown): string => (typeof node === 'string' ? node : ((node as Node).children ?? []).map(shown).join(''))

test("a click on a running run's Show, on the kit drawer, writes the run's output to a log and opens it", async ($, on) => {
  const { run1, fake, item, written, opened, toasts } = await seeded($, on, [todo({})])
  await run1('1')
  fake.print(item('1')!.paneId!, 'compiling', 'linked')
  expect(item('1')).toMatchObject({ status: 'running', herdrSession: BG, paneId: expect.any(String) })

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop', props: { ...PANE.props, isFocused: true } })
  const key = (await pane.find({ type: 'Client' }))!.key!
  const rows = (((await pane.drawn({ in: key })) as Node).children ?? []).map(shown)
  const y = rows.findIndex(r => /\bShow\b/.test(r) && !r.includes('Show all'))
  expect(y, rows.join('\n')).toBeGreaterThan(-1)
  const x = rows[y]!.indexOf('Show') + 1
  await pane.pointer({ type: 'down', x, y, button: 'left' })
  await pane.pointer({ type: 'up', x, y, button: 'left' })

  const log = '/home/u/Library/Caches/human-todos/sess-1-1-herdr.log'
  expect(toasts).toEqual([])
  expect(written.get(log)).toContain('linked')
  expect(opened).toEqual([['open', '-t', log]])
  await pane.unmount()
})

test("Show writes what the run's pane shows to a log and opens it, and clearing the item removes the log", async ($, on) => {
  const { run1, fake, item, pane, written, opened, ran, toasts } = await seeded($, on, [todo({})])
  await run1('1')
  fake.print(item('1')!.paneId!, 'compiling', 'linked')

  await press(pane, '1', 'show')

  const log = '/home/u/Library/Caches/human-todos/sess-1-1-herdr.log'
  expect(written.get(log)).toContain('linked')
  expect(opened).toEqual([['open', '-t', log]])
  expect(item('1')?.logPath).toBe(log)
  expect(fake.ran('herdr tab focus')).toEqual([])
  expect(fake.ran('herdr workspace focus')).toEqual([])
  expect(toasts).toEqual([])

  await $.tool.call({ tool: WITHDRAW, id: '1' })
  expect(ran).toContainEqual(['rm', '-f', '--', log])
})

test('Show on a pane herdr cannot read says so and opens nothing', async ($, on) => {
  const { run1, fake, pane, toasts, opened } = await seeded($, on, [todo({})])
  await run1('1')
  const real = fake.run
  fake.run = c => (c.includes('herdr pane read') ? { exitCode: 1, stdout: '', stderr: '' } : real(c))

  await press(pane, '1', 'show')

  expect(toasts).toEqual(['Could not show the output of #1: could not read the pane'])
  expect(opened).toEqual([])
})

test("every command for a run names mattstack's background server and drops HERDR_SOCKET_PATH, and none goes to the visible one", async ($, on) => {
  const { run1, fake, item, pane } = await seeded($, on, [todo({})])
  await run1('1')
  await press(pane, '1', 'show')
  await press(pane, '1', 'stop')

  expect(item('1')?.herdrSession).toBe(BG)
  const aimed = fake.sent.filter(s => !s.command.startsWith('herdr session list'))
  expect(aimed.length).toBeGreaterThan(5)
  for (const s of aimed) expect(s, s.command).toMatchObject({ dropsSocket: true, session: BG })
  expect(fake.sent.filter(s => s.command.startsWith('herdr session list')).every(s => s.dropsSocket)).toBe(true)
  expect(fake.sent.some(s => s.session === 'default')).toBe(false)
})

test("with the background server down, the plugin starts its own detached, runs there, and never stops or deletes a server", async ($, on) => {
  const { run1, fake, item } = await seeded($, on, [todo({})], { servers: {} })
  await run1('1')

  expect(fake.ran('nohup herdr --session')).toEqual([`nohup herdr --session '${OWN}' server >/dev/null 2>&1 </dev/null &!`])
  expect(fake.sent.find(s => s.command.startsWith('nohup'))).toMatchObject({ dropsSocket: true, session: OWN })
  expect(fake.servers.get(OWN)).toBe(true)
  expect(item('1')).toMatchObject({ status: 'running', herdrSession: OWN })
  expect(fake.sent.filter(s => s.command.startsWith('herdr pane run')).map(s => s.session)).toEqual([OWN])
  expect(fake.calls.some(c => /herdr session (stop|delete)/.test(c))).toBe(false)
})

test('a run already on a server stays on it: Stop goes there even after the background server came up', async ($, on) => {
  const { run1, fake, item, pane } = await seeded($, on, [todo({})], { servers: {} })
  await run1('1')
  fake.servers.set(BG, true)

  await press(pane, '1', 'stop')

  expect(item('1')?.herdrSession).toBe(OWN)
  expect(fake.sent.filter(s => s.command.startsWith('herdr pane send-keys')).map(s => s.session)).toEqual([OWN])
})

test("the shared workspace's id is kept with its server: after a switch each server uses its own Human Todos workspace", async ($, on) => {
  const { run1, fake } = await seeded($, on, [todo({ id: '1' }), todo({ id: '2' }), todo({ id: '3' })])
  await run1('1')
  fake.servers.set(BG, false)
  await run1('2')
  fake.servers.set(BG, true)
  await run1('3')

  const creates = fake.sent.filter(s => s.command.startsWith('herdr workspace create'))
  expect(creates.map(s => s.session)).toEqual([BG, OWN])
  const tabs = fake.sent.filter(s => s.command.startsWith('herdr tab create'))
  expect(tabs.map(s => s.session)).toEqual([BG])
  expect(tabs[0]?.command).toContain(`--workspace '${[...fake.workspaces][0]}'`)
})

test('withdrawing a running item closes its tab, stops its poller and reports nothing', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({})])
  await run1('1')
  const tab = item('1')?.tabId
  fake.print(item('1')?.paneId ?? '', 'x')
  fake.finish(item('1')?.paneId ?? '', 0)

  await $.tool.call({ tool: WITHDRAW, id: '1' })
  await clock.advance(5000)

  expect(fake.ran('herdr tab close')).toEqual([`herdr tab close '${tab}'`])
  expect(fake.ran('herdr pane read')).toEqual([])
  expect(sent).toEqual([])
})

test('a tab close herdr refuses counts as a failed cleanup', async ($, on) => {
  const { run1, fake, toasts } = await seeded($, on, [todo({})])
  await run1('1')
  fake.state.isCloseRefused = true

  await $.tool.call({ tool: WITHDRAW, id: '1' })
  expect(toasts).toContain('Could not tidy up after #1')
})

test('/clear closes the tab of every herdr item and its poller stays quiet', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({ id: '1' }), todo({ id: '2' })])
  await run1('1')
  await run1('2')
  const tabs = [item('1')?.tabId, item('2')?.tabId]
  fake.finish(item('1')?.paneId ?? '', 0)

  await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
  await clock.advance(5000)

  expect(fake.ran('herdr tab close')).toEqual(tabs.map(t => `herdr tab close '${t}'`))
  expect(fake.ran('herdr pane read')).toEqual([])
  expect(sent).toEqual([])
})

test('an in-session /resume leaves every tab open and stops watching until the session is resumed', async ($, on) => {
  const { run1, fake, item, clock, sent } = await seeded($, on, [todo({ id: '1' })])
  await run1('1')
  const reads = fake.ran('herdr pane read').length

  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  await clock.advance(5000)

  expect(fake.ran('herdr tab close')).toEqual([])
  expect(fake.ran('herdr pane read')).toHaveLength(reads)
  expect(item('1')).toMatchObject({ status: 'running', runner: 'herdr' })
  expect(sent).toEqual([])
})

test('a touch after /resume but before the session id changes loads nothing back and starts no poller', async ($, on) => {
  const { run1, fake, clock, store } = await seeded($, on, [todo({ id: '1' })])
  await run1('1')

  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  const reads = fake.ran('herdr pane read').length
  const listed = await $.tool.call({ tool: 'mcp__human-todos__list' })
  await clock.advance(5000)

  expect(listed.result).toBe('No to-dos.')
  expect(fake.ran('herdr pane read')).toHaveLength(reads)
  expect((store.get(`list:${SESSION}`) as { todos: Todo[] }).todos[0]).toMatchObject({ id: '1', status: 'running' })
})

test('clearing a finished item closes its tab too', async ($, on) => {
  const { run1, fake, item, clock, pane } = await seeded($, on, [todo({})])
  await run1('1')
  const tab = item('1')?.tabId
  fake.finish(item('1')?.paneId ?? '', 0)
  await clock.advance(1000)

  await pane.post({ type: 'clear' })

  expect(fake.ran('herdr tab close')).toEqual([`herdr tab close '${tab}'`])
})

test('a tab that cannot be created puts the item back and tells the person', async ($, on) => {
  const { run1, fake, item, toasts, sent } = await seeded($, on, [todo({})])
  fake.state.isCreateRefused = true

  await run1('1')

  expect(item('1')).toMatchObject({ status: 'open', note: 'Could not start' })
  expect(item('1')?.runner).toBeUndefined()
  expect(toasts).toEqual(['Could not start #1'])
  expect(sent).toEqual([])
})

test('a script that cannot be typed puts the item back and no poller runs', async ($, on) => {
  const { run1, fake, item, clock, toasts } = await seeded($, on, [todo({})])
  fake.state.isRunRefused = true

  await run1('1')
  await clock.advance(3000)

  expect(item('1')).toMatchObject({ status: 'open', note: 'Could not start' })
  expect(toasts).toEqual(['Could not start #1'])
  expect(fake.ran('herdr pane read')).toEqual([])
})

test('two runs started together share one workspace', async ($, on) => {
  const { fake, pane, clock } = await seeded($, on, [todo({ id: '1' }), todo({ id: '2' })])
  await press(pane, '1', 'run')
  await press(pane, '2', 'run')
  // A Client's posts in one tick reach the plugin as its last one, so the second press comes from another drawing.
  const other = await $.ui.mount({ ...PANE, surface: 'desktop' })

  await Promise.all([press(pane, '1', 'confirm'), press(other, '2', 'confirm')])
  await clock.settle()

  expect(fake.ran('herdr workspace create')).toHaveLength(1)
  expect(fake.ran('herdr tab create')).toHaveLength(1)
  await other.unmount()
})

test('a session that starts with a running herdr item watches it again', async ($, on) => {
  const w = world(on, {
    entries: {
      [`list:${SESSION}`]: {
        todos: [
          todo({ id: '1', status: 'running', runner: 'herdr', herdrSession: 'mattstack-bg', token: 'abc123', paneId: 'pane1', tabId: 'tab1' }),
          todo({ id: '2', status: 'running', runner: 'herdr', herdrSession: 'mattstack-bg', token: 'def456', paneId: 'pane2', tabId: 'tab2' }),
        ],
        nextId: 3,
        savedAt: 1_000_000,
      },
    },
  })
  const fake = herdrFake()
  on('process.run', (_, e) => {
    const reply = fake.run(e.argv.at(-1) ?? '')
    return reply ? { value: { ...reply, isStdoutTruncated: false, isStderrTruncated: false } } : { deny: 'no stand-in' }
  })
  fake.panes.set('pane1', { tab: 'tab1', lines: ['x', 'part', '__todo_exit_abc123 5'], isIdle: false, isAlive: true })
  fake.panes.set('pane2', { tab: 'tab2', lines: [], isIdle: false, isAlive: true, typed: wrapperFor('def456', 'make') })
  fake.print('pane2', wrapperFor('def456', 'make'), 'still going')
  await startSession($)
  const items = () => (w.store.get(`list:${SESSION}`) as { todos: Todo[] }).todos

  await w.clock.advance(1000)

  expect(items().find(t => t.id === '1')).toMatchObject({ status: 'failed', exitCode: 5 })
  expect(items().find(t => t.id === '2')).toMatchObject({ status: 'running', liveTail: ['still going'] })
  expect(w.sent).toHaveLength(1)
})

test('an in-session /resume into a session with a running herdr item watches it again', async ($, on) => {
  const w = world(on, {
    entries: {
      'list:sess-2': {
        todos: [todo({ id: '1', status: 'running', runner: 'herdr', herdrSession: 'mattstack-bg', token: 'abc123', paneId: 'pane1', tabId: 'tab1' })],
        nextId: 2,
        savedAt: 1_000_000,
      },
    },
  })
  const fake = herdrFake()
  on('process.run', (_, e) => {
    const reply = fake.run(e.argv.at(-1) ?? '')
    return reply ? { value: { ...reply, isStdoutTruncated: false, isStderrTruncated: false } } : { deny: 'no stand-in' }
  })
  fake.panes.set('pane1', { tab: 'tab1', lines: ['x', 'part', '__todo_exit_abc123 5'], isIdle: false, isAlive: true })
  await startSession($)

  await $.session.end({ reason: 'resume', sessionId: SESSION, resume: { id: 'sess-2' } })
  w.setSession('sess-2')
  await $.tool.call({ tool: 'mcp__human-todos__list' })
  await w.clock.advance(1000)

  expect((w.store.get('list:sess-2') as { todos: Todo[] }).todos[0]).toMatchObject({ status: 'failed', exitCode: 5 })
  expect(w.sent).toHaveLength(1)
})

test('a resumed herdr item can still be stopped', async ($, on) => {
  const w = world(on, {
    entries: {
      [`list:${SESSION}`]: {
        todos: [todo({ id: '1', status: 'running', runner: 'herdr', herdrSession: 'mattstack-bg', token: 'abc123', paneId: 'pane1', tabId: 'tab1' })],
        nextId: 2,
        savedAt: 1_000_000,
      },
    },
  })
  const fake = herdrFake()
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const reply = fake.run(e.argv.at(-1) ?? '')
    return reply ? { value: { ...reply, isStdoutTruncated: false, isStderrTruncated: false } } : { deny: 'no stand-in' }
  })
  fake.panes.set('pane1', { tab: 'tab1', lines: [wrapperFor('abc123', 'make')], isIdle: false, isAlive: true, typed: wrapperFor('abc123', 'make') })
  await startSession($)
  const pane = await $.ui.mount(PANE)

  await press(pane, '1', 'stop')
  await w.clock.advance(1000)

  const [item] = (w.store.get(`list:${SESSION}`) as { todos: Todo[] }).todos
  expect(item).toMatchObject({ status: 'open', note: 'Stopped' })
})
