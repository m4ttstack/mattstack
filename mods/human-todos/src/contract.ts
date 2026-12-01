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

type ToolNames = { add: string; list: string; withdraw: string }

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
- Use ${names.list} to see what is still open, and ${names.withdraw} when an item is no longer needed.`
}

// The tool call's event carries the engine's own fields beside the input; only the input travels to another session.
const INPUT_KEYS = ['kind', 'title', 'detail', 'script', 'url', 'paths', 'cwd', 'doneLabel'] as const

function addInput(event: AddInput): AddInput {
  return Object.fromEntries(INPUT_KEYS.filter(k => event[k] !== undefined).map(k => [k, event[k]])) as AddInput
}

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
  let names: ToolNames = { add: `${PREFIX}add`, list: `${PREFIX}list`, withdraw: `${PREFIX}withdraw` }

  on('session.start', async ($, e, next) => {
    const add = await $.tool.register({
      name: 'add',
      description: addDescription(TITLE),
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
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
        },
        required: ['kind', 'title'],
      },
    })
    const list = await $.tool.register({
      name: 'list',
      description: `List the items in the user's "${TITLE}" pane with their status.`,
      isDeferred: false,
    })
    const withdraw = await $.tool.register({
      name: 'withdraw',
      description: `Remove an item from the user's "${TITLE}" pane when it is no longer needed.`,
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    })
    names = { add: add.tool, list: list.tool, withdraw: withdraw.tool }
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

  // The engine's row draws a call's whole input, which the pane already shows. ctrl+o still has it all.
  on('ui.render', { component: 'ToolUse', props: { tool: 'mcp__human-todos__add' } }, ($, e, next) => {
    const { kind, title } = (e.props.input ?? {}) as { kind?: unknown; title?: unknown }
    if (e.props.isExpanded || typeof kind !== 'string' || typeof title !== 'string') return next(e)
    return next({ ...e, props: { ...e.props, input: { kind, title } } })
  })

  on('tool.call', { tool: 'mcp__human-todos__add' }, async ($, e) => {
    const asked = e as unknown as AddInput
    const input = asked.kind === 'run' && !asked.cwd?.trim() ? { ...asked, cwd: await $.session.cwd() } : asked
    const missing = checkKind(input)
    if (missing) return { deny: missing }
    const after = 'You will get a message when they act on it; carry on with other work meanwhile.'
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
        return { result: `Added #${stub.id} to the user's ${TITLE} pane. ${after}` }
      }
      try {
        await send($, target, { kind: 'add', from: await $.session.id(), label, itemId: stub.id, input: addInput(input) })
        return { result: `Added #${stub.id} to the ${TITLE} pane of the session that started you (it shows there as ${JSON.stringify(`[${label}] ${stub.title}`)}). ${after}` }
      } catch {
        await patchTodo($, stub.id, { forwardedTo: undefined })
        await openPane($)
        return { result: `Added #${stub.id} to the user's ${TITLE} pane. The session that started you could not take it, so it is in this pane. ${after}` }
      }
    }
    const todo = await addTodo($, input)
    await openPane($)
    const why = setting ? ' The session that started you is not running, so it is in this pane.' : ''
    return { result: `Added #${todo.id} to the user's ${TITLE} pane.${why} ${after}` }
  })

  on('tool.call', { tool: 'mcp__human-todos__list' }, async $ => {
    return { result: describe(await listTodos($)) }
  })

  on('tool.call', { tool: 'mcp__human-todos__withdraw' }, async ($, e) => {
    const id = String((e as unknown as { id: string | number }).id).replace(/^#/, '')
    let gone = await removeTodos($, t => t.id === id && !t.forwardedTo)
    if (gone.length === 0) {
      // A stub goes only once its withdraw is sent, so a failed send can be tried again.
      const stub = (await listTodos($)).find(t => t.id === id && t.forwardedTo)
      if (!stub?.forwardedTo) return { result: `No to-do #${id}.` }
      try {
        await send($, stub.forwardedTo, { kind: 'withdraw', from: await $.session.id(), itemId: stub.id })
      } catch {
        return { result: `Could not withdraw #${id} from the session that started you, so it is still there. Try again.` }
      }
      gone = await removeTodos($, t => t.id === id)
      if (gone.length === 0) return { result: `No to-do #${id}.` }
    }
    await clampScroll($)
    await cleanup($, gone).catch(() => $.ui.toast(`Could not tidy up after #${id}`))
    return { result: `Withdrew #${id}.` }
  })
}
