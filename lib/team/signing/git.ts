import { childEnv, runCapture } from "../../subprocess.ts";

/** Reads git objects. `bytes` exists because `run` decodes stdout as text, which corrupts blob content. */
export type Git = {
  run(args: string[]): Promise<{ code: number; stdout: string }>;
  bytes(args: string[], stdin?: string): Promise<{ code: number; stdout: Uint8Array }>;
  /** The same repo with `indexFile` as its index, so staging into it never touches the live index. */
  withIndex?(indexFile: string): Git;
};

export type CommitRow = { sha: string; parents: string[] };
/** `size` is null for an entry that is not a blob; `utf8` is false for a path whose bytes are not valid UTF-8 (`path` is then lossy). */
export type TreeEntry = { mode: string; type: string; oid: string; size: number | null; path: string; utf8: boolean };

const TIMEOUT_MS = 5_000;
/** A cat-file batch reads every blob of a scope in one process, so it gets longer than a single command. */
const BATCH_TIMEOUT_MS = 30_000;

export function gitAt(repoDir: string, indexFile?: string): Git {
  const prefix = ["git", "--no-replace-objects", "-C", repoDir, "-c", "core.hooksPath=/dev/null"] as const;
  const env = () => (indexFile === undefined ? childEnv() : { ...childEnv(), GIT_INDEX_FILE: indexFile });
  return {
    withIndex: (file) => gitAt(repoDir, file),
    async run(args) {
      const r = await runCapture([...prefix, ...args], { timeoutMs: TIMEOUT_MS, env: env() });
      return { code: r.exitCode, stdout: r.stdout };
    },
    async bytes(args, stdin) {
      try {
        const proc = Bun.spawn([...prefix, ...args], {
          env: env(),
          stdin: stdin !== undefined ? new Blob([stdin]) : "ignore",
          stdout: "pipe",
          stderr: "ignore",
          timeout: BATCH_TIMEOUT_MS,
          killSignal: "SIGKILL",
        });
        const [buf, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
        return { code: proc.signalCode !== null ? -1 : code, stdout: new Uint8Array(buf) };
      } catch {
        return { code: -1, stdout: new Uint8Array() };
      }
    },
  };
}

async function must(git: Git, args: string[]): Promise<string> {
  const r = await git.run(args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code})`);
  return r.stdout;
}

export async function lsTree(git: Git, commit: string): Promise<TreeEntry[]> {
  const r = await git.bytes(["ls-tree", "-r", "-l", "-z", "--full-tree", commit]);
  if (r.code !== 0) throw new Error(`git ls-tree failed (exit ${r.code})`);
  // ignoreBOM keeps a leading U+FEFF in a path, so a renamed file never reads as the signed name.
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const lossy = new TextDecoder("utf-8", { ignoreBOM: true });
  const out: TreeEntry[] = [];
  let at = 0;
  while (at < r.stdout.length) {
    let end = r.stdout.indexOf(0, at);
    if (end < 0) end = r.stdout.length;
    const rec = r.stdout.subarray(at, end);
    at = end + 1;
    const tab = rec.indexOf(9);
    if (tab < 0) throw new Error("git ls-tree returned a malformed record");
    const [mode, type, oid, size] = lossy.decode(rec.subarray(0, tab)).split(/ +/) as [string, string, string, string];
    let path: string;
    let utf8 = true;
    try {
      path = strict.decode(rec.subarray(tab + 1));
    } catch {
      path = lossy.decode(rec.subarray(tab + 1));
      utf8 = false;
    }
    out.push({ mode, type, oid, size: /^[0-9]+$/.test(size) ? Number(size) : null, path, utf8 });
  }
  return out;
}

/** Every requested blob's bytes, in request order, from one `cat-file --batch` process. */
export async function blobs(git: Git, oids: string[]): Promise<Uint8Array[]> {
  if (oids.length === 0) return [];
  const r = await git.bytes(["cat-file", "--batch"], `${oids.join("\n")}\n`);
  if (r.code !== 0) throw new Error(`git cat-file failed (exit ${r.code})`);
  const out: Uint8Array[] = [];
  let at = 0;
  for (const oid of oids) {
    const nl = r.stdout.indexOf(10, at);
    if (nl < 0) throw new Error(`git cat-file returned nothing for ${oid}`);
    const header = new TextDecoder().decode(r.stdout.subarray(at, nl)).split(" ");
    if (header[0] !== oid || header[1] !== "blob" || header.length !== 3 || !/^[0-9]+$/.test(header[2]!)) throw new Error(`git cat-file could not read blob ${oid}`);
    const size = Number(header[2]);
    const end = nl + 1 + size;
    if (!Number.isSafeInteger(size) || size < 0 || end >= r.stdout.length || r.stdout[end] !== 10) throw new Error(`git cat-file returned a short or malformed record for ${oid}`);
    out.push(r.stdout.slice(nl + 1, end));
    at = end + 1;
  }
  return out;
}

/** The most blob bytes one `eachBlob` batch holds in memory. */
const BATCH_BYTES = 32 * 1024 * 1024;

export type BlobRef = { oid: string; size: number };

/** `<commit>:<path>` blob ids and sizes in one cat-file process; null where the path is absent, not a blob, or over `maxSize`. */
export async function blobRefs(git: Git, specs: string[], maxSize: number): Promise<(BlobRef | null)[]> {
  if (specs.length === 0) return [];
  const r = await git.bytes(["cat-file", "--batch-check"], `${specs.join("\n")}\n`);
  if (r.code !== 0) throw new Error(`git cat-file --batch-check failed (exit ${r.code})`);
  const lines = new TextDecoder().decode(r.stdout).split("\n").filter((l) => l !== "");
  if (lines.length !== specs.length) throw new Error("git cat-file --batch-check returned a short answer");
  return lines.map((l) => {
    if (!/^[0-9a-f]{40,64} blob \d+$/.test(l)) return null;
    const [oid, , size] = l.split(" ") as [string, string, string];
    return Number(size) <= maxSize ? { oid, size: Number(size) } : null;
  });
}

/** Calls `visit` with each blob in request order, reading at most BATCH_BYTES per cat-file batch, so a long history is never held whole. */
export async function eachBlob(git: Git, refs: BlobRef[], visit: (bytes: Uint8Array, i: number) => void): Promise<void> {
  let start = 0;
  while (start < refs.length) {
    let end = start;
    let bytes = 0;
    while (end < refs.length && (end === start || bytes + refs[end]!.size <= BATCH_BYTES)) bytes += refs[end++]!.size;
    (await blobs(git, refs.slice(start, end).map((r) => r.oid))).forEach((b, i) => visit(b, start + i));
    start = end;
  }
}

export async function blob(git: Git, oid: string): Promise<Uint8Array> {
  const [bytes] = await blobs(git, [oid]);
  return bytes!;
}

export async function isAncestor(git: Git, a: string, b: string): Promise<boolean> {
  const r = await git.run(["merge-base", "--is-ancestor", a, b]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Error(`git merge-base --is-ancestor failed (exit ${r.code})`);
}

export async function mergeBase(git: Git, a: string, b: string): Promise<string | null> {
  const r = await git.run(["merge-base", a, b]);
  if (r.code === 0) return r.stdout.trim();
  if (r.code === 1) return null;
  throw new Error(`git merge-base failed (exit ${r.code})`);
}

function rows(out: string): CommitRow[] {
  return out.split("\n").filter((l) => l !== "").map((l) => {
    const [sha, ...parents] = l.split(" ");
    return { sha: sha!, parents };
  });
}

export async function revList(git: Git, args: string[]): Promise<CommitRow[]> {
  return rows(await must(git, ["rev-list", "--parents", ...args]));
}

export async function ancestryPath(git: Git, from: string, to: string): Promise<CommitRow[]> {
  return revList(git, ["--ancestry-path", "--topo-order", "--reverse", `${from}..${to}`]);
}
