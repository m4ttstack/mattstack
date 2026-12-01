// An in-memory file tree with the shell commands the forwarding mailbox runs (mv, rm -f, mkdir -p).
// The harness wires it to engine events; src unit tests hand it to a stand-in `$`.

export type FileEntry = { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }
export type Ran = { exitCode: number; stdout: string; stderr: string }

export function fakeFiles() {
  const files = new Map<string, string>()
  const runs: string[][] = []
  const ok: Ran = { exitCode: 0, stdout: '', stderr: '' }
  const operands = (argv: readonly string[]) => argv.slice(1).filter(a => a !== '--' && !/^-[a-z]+$/.test(a))

  return {
    files,
    runs,
    put: (path: string, text: string) => {
      files.set(path, text)
    },
    write: (path: string, text: string) => {
      files.set(path, text)
    },
    read: (path: string): string | undefined => files.get(path),
    // undefined for a folder holding nothing, as a missing folder lists.
    list: (dir: string): FileEntry[] | undefined => {
      const prefix = `${dir.replace(/\/+$/, '')}/`
      const seen = new Map<string, FileEntry>()
      for (const [path, text] of files) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        const slash = rest.indexOf('/')
        const name = slash === -1 ? rest : rest.slice(0, slash)
        if (!seen.has(name)) seen.set(name, { name, kind: slash === -1 ? 'file' : 'dir', size: slash === -1 ? text.length : 0, mtimeMs: 0, isLink: false })
      }
      return seen.size === 0 ? undefined : [...seen.values()]
    },
    // undefined for a command it does not stand for.
    run: (argv: readonly string[]): Ran | undefined => {
      const [head] = argv
      if (head !== 'mv' && head !== 'rm' && head !== 'mkdir') return undefined
      runs.push([...argv])
      const args = operands(argv)
      if (head === 'mv') {
        const [from, to] = args
        const text = from === undefined ? undefined : files.get(from)
        if (text === undefined || to === undefined) return { exitCode: 1, stdout: '', stderr: `mv: ${from}: No such file or directory` }
        files.delete(from as string)
        files.set(to, text)
        return ok
      }
      if (head === 'rm') for (const path of args) files.delete(path)
      return ok
    },
  }
}
