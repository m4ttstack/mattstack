import { childEnv, runCapture } from "../../subprocess.ts";

/** Reads git objects. `bytes` exists because `run` decodes stdout as text, which corrupts blob content. */
export type Git = {
  run(args: string[]): Promise<{ code: number; stdout: string }>;
  bytes(args: string[], stdin?: string): Promise<{ code: number; stdout: Uint8Array }>;
};

export type CommitRow = { sha: string; parents: string[] };
export type TreeEntry = { mode: string; type: string; oid: string; path: string };

const TIMEOUT_MS = 5_000;
/** A cat-file batch reads every blob of a scope in one process, so it gets longer than a single command. */
const BATCH_TIMEOUT_MS = 30_000;

export function gitAt(repoDir: string): Git {
  const prefix = ["git", "-C", repoDir, "-c", "core.hooksPath=/dev/null"] as const;
  return {
    async run(args) {
      const r = await runCapture([...prefix, ...args], { timeoutMs: TIMEOUT_MS, env: childEnv() });
      return { code: r.exitCode, stdout: r.stdout };
    },
    async bytes(args, stdin) {
      try {
        const proc = Bun.spawn([...prefix, ...args], {
          env: childEnv(),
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
  const out = await must(git, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  return out.split("\0").filter((rec) => rec !== "").map((rec) => {
    const tab = rec.indexOf("\t");
    const [mode, type, oid] = rec.slice(0, tab).split(" ") as [string, string, string];
    return { mode, type, oid, path: rec.slice(tab + 1) };
  });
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
