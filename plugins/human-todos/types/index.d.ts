export type TodoKind = 'task' | 'run' | 'terminal' | 'link' | 'image'

export type TodoStatus = 'open' | 'confirming' | 'running' | 'done' | 'failed' | 'skipped'

export type AddInput = {
  kind: TodoKind
  title: string
  detail?: string
  script?: string
  url?: string
  paths?: string[]
  cwd?: string
  // The Done button's own words for this item, e.g. "I've signed in"; plain Done when left out.
  doneLabel?: string
}

export type Todo = {
  id: string
  kind: TodoKind
  title: string
  detail?: string
  script?: string
  url?: string
  paths?: string[]
  cwd?: string
  doneLabel?: string
  status: TodoStatus
  exitCode?: number
  outputTail?: string
  liveTail?: string[]
  note?: string
  isStopping?: boolean
  runner?: 'herdr' | 'local'
  paneId?: string
  herdrSession?: string
  tabId?: string
  token?: string
  // The process group a herdr run's wrapper leads, which Force stop kills.
  pgid?: number
  logPath?: string
  // A stub for an item this session handed to the session named here; that session's pane shows it, this one's does not.
  forwardedTo?: string
  // An item another session handed to this one: whatever the person does with it goes back to `session` as its `itemId`.
  from?: { session: string; itemId: string; label: string }
  // The `from` session's heartbeat is stale: a reply waits until that session is resumed.
  isSenderGone?: boolean
  // Run results whose replies could not be written yet, oldest first; the poll sends them. `outcome` is report.ts's Outcome.
  pendingReplies?: { id: string; outcome: { kind: string } & Record<string, unknown>; log?: string | null }[]
  // On a stub: the ids of the replies already told, so a second copy of one is dropped.
  seenReplies?: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'human-todos': {
      todos: Shaped<Todo[]>
      nextId: number
      notices: string[]
      expanded: string[]
      composing: string | null
      loadedFor: string | null
      isSaveFailed: boolean
      frame: number
      herdrWorkspace: { session: string; id: string } | null
      runnerPref: 'auto' | 'herdr' | 'local'
      keysInPane: boolean
      scrollOffset: number
    }
  }
}
