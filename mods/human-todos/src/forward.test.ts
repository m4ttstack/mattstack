import { expect, mock, test } from 'bun:test'
import type { EngineInterface } from 'claude-code'

import { fakeFiles } from '../harness/files'

// The engine package exists only inside Claude Code; forward.ts reaches it through the store.
mock.module('claude-code', () => ({ atom: () => ({}), read: async () => undefined, update: async () => undefined }))
const { beat, consume, inboxRoot, isAlive, readInbox, send } = await import('./forward')

const ROOT = '/home/Library/Caches/human-todos/inbox'

// Stands for the engine calls the mailbox makes, over an in-memory file tree.
function stand(env: Record<string, string> = {}) {
  const fake = fakeFiles()
  const clock = { now: 1_000_000 }
  const logs: string[] = []
  const vars: Record<string, string> = { HOME: '/home', ...env }
  const $ = {
    env: { get: async (name: string) => vars[name] },
    fs: {
      write: async (path: string, text: string) => fake.write(path, text),
      read: async (path: string) => {
        const text = fake.read(path)
        if (text === undefined) throw new Error(`ENOENT ${path}`)
        return text
      },
      list: async (path: string) => {
        const entries = fake.list(path)
        if (!entries) throw new Error(`ENOENT ${path}`)
        return entries
      },
    },
    process: {
      run: async (argv: string[]) => {
        const ran = fake.run(argv)
        if (!ran) throw new Error(`unexpected command ${argv.join(' ')}`)
        return { ...ran, isStdoutTruncated: false, isStderrTruncated: false }
      },
    },
    clock: { now: async () => clock.now },
    session: { id: async () => 'sess-1' },
    ui: { log: (text: string) => void logs.push(text) },
  } as unknown as EngineInterface
  return { $, ...fake, clock, logs }
}

test('send writes one file into the target inbox, never a temp name', async () => {
  const { $, files } = stand()
  const message = { kind: 'withdraw' as const, from: 'sess-1', itemId: '3' }
  await send($, 'sess-9', message)

  const keys = [...files.keys()]
  expect(keys).toHaveLength(1)
  expect(keys[0]).toMatch(/^\/home\/Library\/Caches\/human-todos\/inbox\/sess-9\/\d+-[a-z0-9]+\.json$/)
  expect(JSON.parse(files.get(keys[0] as string) as string)).toEqual(message)
})

test('send names files so they sort in the order they were sent', async () => {
  const { $, files, clock } = stand()
  clock.now = 999
  await send($, 'sess-9', { kind: 'returned', itemId: '1' })
  clock.now = 1000
  await send($, 'sess-9', { kind: 'returned', itemId: '2' })

  const sorted = [...files.keys()].sort().map(k => (JSON.parse(files.get(k) as string) as { itemId: string }).itemId)
  expect(sorted).toEqual(['1', '2'])
})

test('readInbox returns messages oldest first', async () => {
  const { $, put } = stand()
  put(`${ROOT}/sess-1/100-a.json`, JSON.stringify({ kind: 'returned', itemId: '1' }))
  put(`${ROOT}/sess-1/050-b.json`, JSON.stringify({ kind: 'returned', itemId: '2' }))
  put(`${ROOT}/sess-1/.070-c.json.tmp`, '{"kind":"ret')
  put(`${ROOT}/sess-1/.alive`, '1')

  const read = await readInbox($, 'sess-1')
  expect(read.map(r => r.name)).toEqual(['050-b.json', '100-a.json'])
  expect(read[0]?.message).toEqual({ kind: 'returned', itemId: '2' })
})

test('readInbox moves an unreadable file to bad/', async () => {
  const { $, put, files, logs } = stand()
  put(`${ROOT}/sess-1/1-x.json`, '{nope')
  put(`${ROOT}/sess-1/2-y.json`, JSON.stringify({ kind: 'nonsense' }))

  expect(await readInbox($, 'sess-1')).toEqual([])
  expect(files.has(`${ROOT}/sess-1/bad/1-x.json`)).toBe(true)
  expect(files.has(`${ROOT}/sess-1/bad/2-y.json`)).toBe(true)
  expect(files.has(`${ROOT}/sess-1/1-x.json`)).toBe(false)
  expect(logs).toHaveLength(2)
})

test('readInbox of a missing inbox is empty', async () => {
  const { $ } = stand()
  expect(await readInbox($, 'sess-1')).toEqual([])
})

test('consume removes the file', async () => {
  const { $, put, files } = stand()
  put(`${ROOT}/sess-1/1-a.json`, JSON.stringify({ kind: 'returned', itemId: '1' }))
  await consume($, 'sess-1', '1-a.json')
  expect(files.size).toBe(0)
})

test('isAlive is true within 15 s of a beat and false after', async () => {
  const { $, clock } = stand()
  await beat($, 'sess-1')
  clock.now += 15_000
  expect(await isAlive($, 'sess-1')).toBe(true)
  clock.now += 1
  expect(await isAlive($, 'sess-1')).toBe(false)
  expect(await isAlive($, 'sess-2')).toBe(false)
})

test('inboxRoot ignores XDG_CACHE_HOME', async () => {
  const { $ } = stand({ XDG_CACHE_HOME: '/x' })
  expect(await inboxRoot($)).toBe(ROOT)
})
