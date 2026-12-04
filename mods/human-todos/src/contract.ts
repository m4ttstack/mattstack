import type { EngineInterface, On } from 'claude-code'

import type { AddInput, Todo } from '../types'
import { dropBeat, forwardLabel, forwardSetting, handBack, isAlive, send } from './forward'
import { noteAlive, startForwarding } from './intake'
import { retryReplies } from './report'
import { resumeWatching } from './herdr'
import { pruneLogs } from './logs'
import { KINDS, TITLE, checkKind, describe } from './items'
import { addTodo, isListSaved, leaveList, listTodos, patchTodo, removeTodos, resetList, restoreList } from './store'
import { clampScroll, cleanup, openPane, release, syncSpinner } from './wiring'

const PREFIX = 'mcp__human-todos__'

type ToolNames = { add: string; list: string; withdraw: string; replace: string }

export function addDescription(paneTitle: string): string {
  return `Add a step only the user can do to their "${paneTitle}" pane, which stays beside the transcript while replies scroll away. Use it whenever you need the user to act: a command that needs sudo, a TTY, a login or a credential, a step in a browser or another app, or an account or physical action. Add the step as soon as you hit the wall, instead of only writing it in your reply, and keep working on anything else meanwhile. Never use it to get a refused command run: if a permission or policy refused a command, say so in your reply instead. Pick the kind: task (by hand), run (a command the pane runs for them and reports back), terminal (needs their terminal: sudo, password or login prompts), link (a web page), image (screenshots or other images for them to look at, opened in their default image app). You get a message when they finish, stop or run it, or write to you about it from the pane, and a dismissal comes with the next message, so never ask them to type "done".`
}

export function guidance(names: ToolNames): string {
  return `# To-dos for the user
When you need the user to do something you cannot do yourself (a command that needs their terminal, sudo, an interactive login or a credential; a step in a browser or another app; a physical or account action), add it with ${names.add} instead of only writing it in your reply. Long replies scroll away; the list stays in a "${TITLE}" pane beside the transcript. Never use it to get a refused command run: if a permission or policy refused a command, say so in your reply instead.
- Every item has a \`kind\`, which decides the buttons the user gets:
  - \`task\`: something they do by hand (an account setting, a physical step, a decision). Done or Dismiss.
  - \`run\`: a shell command that runs without a TTY. Give \`script\`; the pane offers Run and sends you the exit code and output.
  - \`terminal\`: a command that needs their terminal (sudo, a login or password prompt). Give \`script\`; the pane offers Copy.
  - \`link\`: a step on a web page. Give \`url\`; the pane offers Open.
  - \`image\`: images for the user to look at (screenshots, captures). Give \`paths\`, one absolute path per image; the pane offers Open, which opens them all in their default image app. Use it instead of running \`open\` yourself or wrapping \`open\` in a run script.
- Give \`doneLabel\` when finishing the step has a natural name ("I've signed in", "Approved it"); it replaces the Done button's word. It does not apply to \`run\` items, whose Done always reads "Done without running".
- When the user ticks or runs an item, or writes to you about it from the pane (optionally marking it done), you receive a message saying so. When they dismiss one, you hear it with the next message rather than right away. Do not ask them to type "done".
- Use ${names.list} to see what is still open.
- The pane holds only what the user still needs to act on. As soon as the work moves past an open item, withdraw it with ${names.withdraw}, without being asked: newer screenshots or a newer build stand in for the ones it shows, you did the step yourself, the user answered it in chat, or the plan changed so it no longer matters. Never leave a stale item for the user to dismiss.
- When an item is still needed but out of date (new screenshots of the same thing, new wording, a fixed script, a different kind), use ${names.replace}: it withdraws the old item and adds the new one in one call.`
}

export function replaceDescription(paneTitle: string): string {
  return `Replace an item in the user's "${paneTitle}" pane: withdraw the item named by id and add a new one in its place, in one call. Use it instead of withdraw followed by add when a step needs new wording, a fixed script or another kind. Takes the same fields as add. The new item gets a new id. If the new item is not valid, or the old one cannot be withdrawn, nothing changes.`
}

// The tool call's event carries the engine's own fields beside the input; only the input travels to another session.
const INPUT_KEYS = ['kind', 'title', 'detail', 'script', 'url', 'paths', 'cwd', 'doneLabel'] as const

function addInput(event: AddInput): AddInput {
  return Object.fromEntries(INPUT_KEYS.filter(k => event[k] !== undefined).map(k => [k, event[k]])) as AddInput
}

const ITEM_PROPERTIES = {
  kind: {
    type: 'string',
    enum: [...KINDS],
    description: 'task: done by hand. run: script the pane can Run (needs script). terminal: script that needs a TTY, offered as Copy (needs script). link: a web page step (needs url). image: images to look at, offered as Open (needs paths).',
  },
  title: { type: 'string', description: 'Short imperative, e.g. "Sign in to gcloud"' },
  detail: { type: 'string', description: 'Optional one or two lines of context' },
  script: { type: 'string', description: 'The shell command, for kind run or terminal (run uses zsh -lc)' },
  url: { type: 'string', description: 'The http(s) page, for kind link' },
  paths: {
    type: 'array',
    items: { type: 'string' },
    description: 'For kind image: one absolute path per image file (png, jpg, gif, webp, heic, tiff, bmp); Open opens them all in the default image app',
  },
  cwd: { type: 'string', description: 'For kind run: absolute path of the directory to run in; defaults to the session cwd' },
  doneLabel: {
    type: 'string',
    description: 'Optional words for the Done button, saying what finishing this step means, e.g. "I\'ve signed in" or "Approved it". Two to four words; plain Done when left out. Ignored for kind run, whose Done always reads "Done without running".',
  },
}

const AFTER = 'You will get a message when they act on it; carry on with other work meanwhile.'

// A run item with no folder runs where the session is, so Confirm can show the folder before anything runs.
async function prepare($: EngineInterface, asked: AddInput): Promise<{ input: AddInput } | { deny: string }> {
  const input = asked.kind === 'run' && !asked.cwd?.trim() ? { ...asked, cwd: await $.session.cwd() } : asked
  const missing = checkKind(input)
  return missing ? { deny: missing } : { input }
}

type Placed = { id: string; pane: string; why: string }

async function place($: EngineInterface, input: AddInput): Promise<Placed> {
  const here = `the user's ${TITLE} pane`
  const setting = await forwardSetting($)
  const target = setting && (await isAlive($, setting)) ? setting : null
  if (target) {
    const label = await forwardLabel($)
    noteAlive(target)
    const stub = await addTodo($, input, { forwardedTo: target })
    // A stub that is not saved would be gone after a restart while the shepherd still shows the step: it stays here.
    if (!(await isListSaved($))) {
      await patchTodo($, stub.id, { forwardedTo: undefined })
      await openPane($)
      return { id: stub.id, pane: here, why: '' }
    }
    try {
      await send($, target, { kind: 'add', from: await $.session.id(), label, itemId: stub.id, input: addInput(input) })
      return { id: stub.id, pane: `the ${TITLE} pane of the session that started you (it shows there as ${JSON.stringify(`[${label}] ${stub.title}`)})`, why: '' }
    } catch {
      await patchTodo($, stub.id, { forwardedTo: undefined })
      await openPane($)
      return { id: stub.id, pane: here, why: ' The session that started you could not take it, so it is in this pane.' }
    }
  }
  const todo = await addTodo($, input)
  await openPane($)
  return { id: todo.id, pane: here, why: setting ? ' The session that started you is not running, so it is in this pane.' : '' }
}

async function withdrawItem($: EngineInterface, id: string): Promise<'withdrew' | 'missing' | 'unsent'> {
  let gone = await removeTodos($, t => t.id === id && !t.forwardedTo)
  if (gone.length === 0) {
    // A stub goes only once its withdraw is sent, so a failed send can be tried again.
    const stub = (await listTodos($)).find(t => t.id === id && t.forwardedTo)
    if (!stub?.forwardedTo) return 'missing'
    try {
      await send($, stub.forwardedTo, { kind: 'withdraw', from: await $.session.id(), itemId: stub.id })
    } catch {
      return 'unsent'
    }
    gone = await removeTodos($, t => t.id === id)
    if (gone.length === 0) return 'missing'
  }
  await clampScroll($)
  await cleanup($, gone).catch(() => $.ui.toast(`Could not tidy up after #${id}`))
  return 'withdrew'
}

const idOf = (e: unknown) => String((e as { id: string | number }).id).replace(/^#/, '')

// A herdr run outlives a release, so a forwarded one is stopped, as a withdraw would, before its item goes back. One
// that will not stop stays here rather than run on while its worker takes the step back.
async function stopForwardedRuns($: EngineInterface, list: readonly Todo[]): Promise<Todo[]> {
  const runs = list.filter(t => t.from && t.status === 'running')
  try {
    await cleanup($, runs)
    return [...list]
  } catch {
    $.ui.toast('Could not stop the forwarded runs')
    return list.filter(t => !runs.includes(t))
  }
}

export function registerContract(on: On): void {
  let names: ToolNames = { add: `${PREFIX}add`, list: `${PREFIX}list`, withdraw: `${PREFIX}withdraw`, replace: `${PREFIX}replace` }

  on('session.start', async ($, e, next) => {
    const add = await $.tool.register({
      name: 'add',
      description: addDescription(TITLE),
      isDeferred: false,
      inputSchema: { type: 'object', properties: ITEM_PROPERTIES, required: ['kind', 'title'] },
    })
    const list = await $.tool.register({
      name: 'list',
      description: `List the items in the user's "${TITLE}" pane with their status.`,
      isDeferred: false,
    })
    const withdraw = await $.tool.register({
      name: 'withdraw',
      description: `Remove an item from the user's "${TITLE}" pane once the work has moved past it: you did it yourself, the user answered it in chat, newer screenshots or results stand in for it, or it no longer matters. Withdraw it unasked; the pane holds only what the user still needs to act on.`,
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    })
    const replace = await $.tool.register({
      name: 'replace',
      description: replaceDescription(TITLE),
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', description: 'The id of the item to replace, e.g. "3"' }, ...ITEM_PROPERTIES },
        required: ['id', 'kind', 'title'],
      },
    })
    names = { add: add.tool, list: list.tool, withdraw: withdraw.tool, replace: replace.tool }
    await $.command.register({ name: 'todos', description: `Open the ${TITLE} pane` })
    await $.command.register({
      name: 'todos-runner',
      description: 'Choose where Run executes scripts: auto, herdr or local',
      argumentHint: 'auto|herdr|local',
    })

    const started = await next(e)
    await restoreList($)
    await pruneLogs($)
    await resumeWatching($)
    await syncSpinner($)
    await startForwarding($)
    return started
  })

  on('session.end', async ($, e, next) => {
    const ended = await next(e)
    // The timers carry on: the next session in this process beats and polls under its own id.
    await dropBeat($, e.sessionId).catch(() => {})
    // Runs are stopped before items go back, so no late result follows an item its worker already took back. The hook
    // has a short time budget, so the hand-back comes before the slower tidying.
    if (e.reason === 'clear') {
      const dropped = await listTodos($)
      // A finished run's result still queued for its worker goes before the list it sits on is dropped.
      await retryReplies($, e.sessionId, dropped).catch(() => {})
      await resetList($)
      await clampScroll($)
      await release($).catch(() => $.ui.toast('Could not stop the runs of the cleared items'))
      await handBack($, await stopForwardedRuns($, dropped))
      await cleanup($, dropped).catch(() => $.ui.toast('Could not tidy up after the cleared items'))
    } else if (e.reason === 'resume' && e.resume?.id !== e.sessionId) {
      const left = await listTodos($)
      // Every run is marked gone before its first await, so none can touch the list once it is unloaded.
      await release($).catch(() => $.ui.toast('Could not stop the runs of the session you left'))
      const handed = await handBack($, await stopForwardedRuns($, left))
      // The list stays saved for this session, so what went back leaves it: a later resume must not bring it back too.
      await removeTodos($, t => handed.some(h => h.id === t.id))
      await leaveList($)
      await clampScroll($)
    }
    return ended
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    return {
      sections: [...composed.sections, { id: 'human-todos:guidance', text: guidance(names), scope: 'session' as const }],
    }
  })

  on('tool.check', { tool: 'mcp__human-todos__add' }, () => ({ decision: 'allow' as const }))
  on('tool.check', { tool: 'mcp__human-todos__list' }, () => ({ decision: 'allow' as const }))
  on('tool.check', { tool: 'mcp__human-todos__withdraw' }, () => ({ decision: 'allow' as const }))
  on('tool.check', { tool: 'mcp__human-todos__replace' }, () => ({ decision: 'allow' as const }))

  // The engine's row draws a call's whole input, which the pane already shows. ctrl+o still has it all.
  for (const tool of ['mcp__human-todos__add', 'mcp__human-todos__replace']) {
    on('ui.render', { component: 'ToolUse', props: { tool } }, (_, e, next) => {
      const { id, kind, title } = (e.props.input ?? {}) as { id?: unknown; kind?: unknown; title?: unknown }
      if (e.props.isExpanded || typeof kind !== 'string' || typeof title !== 'string') return next(e)
      return next({ ...e, props: { ...e.props, input: { ...(id !== undefined && { id }), kind, title } } })
    })
  }

  on('tool.call', { tool: 'mcp__human-todos__add' }, async ($, e) => {
    const prepared = await prepare($, e as unknown as AddInput)
    if ('deny' in prepared) return prepared
    const { id, pane, why } = await place($, prepared.input)
    return { result: `Added #${id} to ${pane}.${why} ${AFTER}` }
  })

  on('tool.call', { tool: 'mcp__human-todos__list' }, async $ => {
    return { result: describe(await listTodos($)) }
  })

  on('tool.call', { tool: 'mcp__human-todos__withdraw' }, async ($, e) => {
    const id = idOf(e)
    switch (await withdrawItem($, id)) {
      case 'missing':
        return { result: `No to-do #${id}.` }
      case 'unsent':
        return { result: `Could not withdraw #${id} from the session that started you, so it is still there. Try again.` }
      case 'withdrew':
        return { result: `Withdrew #${id}.` }
    }
  })

  // The new item is checked before the old one goes, so a bad replacement leaves the list as it was.
  on('tool.call', { tool: 'mcp__human-todos__replace' }, async ($, e) => {
    const old = idOf(e)
    const prepared = await prepare($, addInput(e as unknown as AddInput))
    if ('deny' in prepared) return prepared
    switch (await withdrawItem($, old)) {
      case 'missing':
        return { result: `No to-do #${old}, so nothing was added. Use ${names.add} for a new step.` }
      case 'unsent':
        return { result: `Could not withdraw #${old} from the session that started you, so it is still there and nothing was added. Try again.` }
      case 'withdrew': {
        const { id, pane, why } = await place($, prepared.input)
        return { result: `Replaced #${old} with #${id} in ${pane}.${why} ${AFTER}` }
      }
    }
  })
}
