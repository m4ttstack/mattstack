/**
 * Probes seam — the one boundary every setup validator/step calls through
 * instead of touching fs/exec/network/tray/daemon directly, so validators
 * and steps stay pure functions over injected state and tests never touch
 * the real machine.
 */

import { accessSync, appendFileSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "fs";
import { CrossOriginRedirectError, fetchSameOrigin } from "@mattstack/glance";
import { homedir } from "os";
import { join } from "path";
import { wellKnownBinDirs } from "../bundled-tool.ts";
import { daemonSocketQuery, trayRequest, type DaemonResponse, type TrayClient } from "../daemon-client.ts";
import { readWrapperPrefix } from "../dev-mode.ts";
import { UserActionableError } from "../errors.ts";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The signal that ended the child (e.g. "SIGTERM"), when one did. */
  signal?: string;
}

export interface ExecOpts {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  input?: string;
  inherit?: boolean;
}

export interface Probes {
  /** Never throws: a missing binary yields code 127 with stderr "ENOENT: <argv0>"; timeout yields 124. `inherit` hands the child the TTY (interactive logins) — stdout/stderr then come back empty. */
  exec(argv: string[], opts?: ExecOpts): Promise<ExecResult>;
  /** `exec`, handing stderr to `onStderr` as it arrives; the result still carries all of it. */
  execStreaming(argv: string[], opts: Omit<ExecOpts, "inherit"> & { onStderr: (chunk: string) => void }): Promise<ExecResult>;
  exists(path: string): boolean;
  /** isDirectory + writable-by-current-user, following symlinks; null when the path cannot be stat'd at all (missing, or unreadable). A path that cannot be stat'd is indistinguishable from one that is not there, and both mean "choose another". */
  statPath(path: string): { isDirectory: boolean; writable: boolean } | null;
  /** Byte size, following symlinks, only for a REGULAR file (a directory, a symlink to one, or anything missing/unreadable is null) — the cheap "is this actually a file worth reading" check callers need before decoding one. */
  fileSize(path: string): number | null;
  /** The permission bits (masked to 0o777), following symlinks, only for a REGULAR file (null otherwise). Lets a rewrite carry a file's existing mode across a temp-file-plus-rename instead of the rename silently adopting the temp file's own mode. */
  fileMode(path: string): number | null;
  readFile(path: string): string | null;
  /**
   * A bounded 4096-byte prefix of `path`, following symlinks -- never a
   * whole-file read. Exists for callers that must classify a file by its
   * head (e.g. dev-mode wrapper detection) where the target may be a symlink
   * to a multi-MB binary; `readFile` would read the whole thing.
   */
  readPrefix(path: string): string | null;
  readDir(path: string): string[];
  /** readDir that throws when the folder is missing or cannot be listed, for a caller that must never take a failed listing for an empty folder. */
  listDir(path: string): string[];
  readlink(path: string): string | null;
  writeFile(path: string, content: string, mode?: number): void;
  /** Adds `content` to the end of `path`, creating the file when it is missing. */
  appendFile(path: string, content: string): void;
  /** Atomic replace. The only safe way to rewrite a live config file: a partial writeFile over it leaves the user with a truncated one. */
  rename(from: string, to: string): void;
  /** Copies a file byte for byte, so a file that is not text survives where readFile and writeFile would decode it. */
  copyFile(from: string, to: string): void;
  /** Best-effort, like removeFile: a missing path is not an error. `writeFile`'s mode only takes effect on a freshly-created inode, so a secrets-bearing file that already exists looser needs an explicit chmod to tighten. */
  chmod(path: string, mode: number): void;
  removeFile(path: string): void;
  removeDir(path: string): void;
  symlink(target: string, path: string): void;
  mkdirp(path: string, mode?: number): void;
  /** Creates exactly `path` (its parent must exist): true when this call made it, false when it already existed. Other errors throw. */
  mkdirExclusive(path: string): boolean;
  /** Blocks the thread: for short lock-retry waits on sync paths only. */
  sleepSync(ms: number): void;
  /**
   * Never throws: network failure yields status 0, body "", headers {}. Header names are lowercased.
   * `redirect: "same-origin"` is for a request that carries a GitLab token, since fetch keeps
   * `PRIVATE-TOKEN` across origins: it follows a redirect only within the request's origin or an
   * http to https upgrade on the same host, and any other redirect yields status 0 with
   * `refusedRedirect` naming both hosts.
   */
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; redirect?: "same-origin" }): Promise<{ status: number; body: string; headers: Record<string, string>; refusedRedirect?: { from: string; to: string } }>;
  tray: TrayClient;
  daemon(cmd: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<DaemonResponse | null>;
  env: Record<string, string | undefined>;
  home: string;
  now(): Date;
  /**
   * Spawns this same rt (process.execPath) with args; stdin from `input`.
   * Never throws. Under `bun run cli.ts` (dev/test) `process.execPath` is the
   * `bun` binary, not `rt` — argv becomes `bun <args>`. That's only correct
   * for the compiled binary, which is the real target for every setup step
   * that calls this.
   */
  runRt(args: string[], opts?: { input?: string; timeoutMs?: number }): Promise<ExecResult>;
}

const DEFAULT_FETCH_TIMEOUT_MS = 5000;
/** Grace between SIGTERM and SIGKILL once timeoutMs elapses — long enough for a well-behaved child to exit on TERM, short enough to keep the 124 path bounded. */
const KILL_GRACE_MS = 200;

/** A listener that throws, or a chunk that arrives after the caller already has its 124, must not break exec's never-throws, settle-once contract. */
async function readStreaming(stream: ReadableStream<Uint8Array>, onChunk: (chunk: string) => void, delivering: () => boolean): Promise<string> {
  const decoder = new TextDecoder();
  const deliver = (chunk: string): void => {
    if (!chunk || !delivering()) return;
    try {
      onChunk(chunk);
    } catch {
      // The listener only narrates; the result below still carries every byte.
    }
  };
  let all = "";
  for await (const bytes of stream) {
    const chunk = decoder.decode(bytes, { stream: true });
    all += chunk;
    deliver(chunk);
  }
  const tail = decoder.decode();
  deliver(tail);
  return all + tail;
}

export async function execWithTimeout(argv: string[], opts?: ExecOpts & { onStderr?: (chunk: string) => void }): Promise<ExecResult> {
  const hasInput = opts?.input !== undefined && !opts?.inherit;

  // A local no-arg closure (rather than `Bun.spawn(argv, {...})` inline
  // under an explicitly-typed `let proc`) so TS infers `proc`'s type from
  // this specific literal options shape — pre-declaring `proc`'s type
  // against the generic `ReturnType<typeof Bun.spawn>` collapses `stdin` to
  // `number | FileSink`, losing the `FileSink` narrowing the write below needs.
  const trySpawn = () =>
    Bun.spawn(argv, {
      cwd: opts?.cwd,
      // Spread at call time (not a module-level snapshot) so a caller that
      // sets env vars right before invoking the probe sees them; opts.env
      // then overlays that copy of process.env.
      env: { ...process.env, ...opts?.env },
      stdin: opts?.inherit ? "inherit" : hasInput ? "pipe" : "ignore",
      stdout: opts?.inherit ? "inherit" : "pipe",
      stderr: opts?.inherit ? "inherit" : "pipe",
    });

  let proc: ReturnType<typeof trySpawn>;
  try {
    proc = trySpawn();
  } catch {
    // Bun.spawn throws synchronously (posix_spawn ENOENT) only for a
    // missing/unexecutable binary — narrowed to just the spawn call so a
    // later failure (stdin delivery, stream read) is never mislabeled 127.
    return { code: 127, stdout: "", stderr: `ENOENT: ${argv[0]}` };
  }

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    if (hasInput) {
      // stdin's static type is FileSink | undefined because the "pipe"
      // literal above is widened through the ternary; hasInput guarantees
      // stdin:"pipe" was actually passed, so it's defined at runtime.
      try {
        await proc.stdin!.write(opts!.input!);
        await proc.stdin!.end();
      } catch {
        // Best-effort delivery: a child that closes or never reads stdin
        // (e.g. `exit 0` fed a multi-MB payload) rejects the write/end with
        // EPIPE. That must never escape as an unhandled rejection — the
        // real outcome is whatever exit code the child produces below.
      }
    }

    let pastDeadline = false;
    const stdoutP = opts?.inherit ? Promise.resolve("") : new Response(proc.stdout as ReadableStream).text();
    const stderrP = opts?.inherit
      ? Promise.resolve("")
      : opts?.onStderr
        ? readStreaming(proc.stderr as ReadableStream<Uint8Array>, opts.onStderr, () => !pastDeadline)
        : new Response(proc.stderr as ReadableStream).text();
    const collected = Promise.all([stdoutP, stderrP, proc.exited]);

    const withSignal = (r: ExecResult): ExecResult => (proc.signalCode ? { ...r, signal: String(proc.signalCode) } : r);

    if (!opts?.timeoutMs) {
      const [stdout, stderr, code] = await collected;
      return withSignal({ code, stdout, stderr });
    }

    // A backgrounded grandchild can hold the stdout/stderr pipe open even
    // after the direct child is killed, and a child can trap SIGTERM
    // outright — either way `collected` may never settle, so it races the
    // deadline instead of being awaited unconditionally.
    const timedOut = new Promise<true>((resolve) => {
      deadlineTimer = setTimeout(() => {
        pastDeadline = true;
        resolve(true);
      }, opts.timeoutMs);
    });
    const raceResult = await Promise.race([
      collected.then((r) => ({ timedOut: false as const, r })),
      timedOut.then(() => ({ timedOut: true as const })),
    ]);

    if (!raceResult.timedOut) return withSignal({ code: raceResult.r[2], stdout: raceResult.r[0], stderr: raceResult.r[1] });

    try {
      proc.kill("SIGTERM");
    } catch {
      // already exited
    }
    // Escalate past a signal-trapping child; fire-and-forget — the caller
    // already has its 124 and isn't waiting on this.
    setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, KILL_GRACE_MS);
    // The abandoned stream/exit reads may still settle (or reject) later —
    // swallow so that doesn't surface as an unhandled rejection.
    collected.catch(() => {});

    return { code: 124, stdout: "", stderr: "" };
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

/**
 * The app spawns rt under launchd's minimal PATH, which holds neither
 * Homebrew's bin nor ~/.local/bin (where rt links and vendor-installs), so a
 * bare command resolves through `wellKnownBinDirs` when PATH has no copy.
 * PATH always wins; the fallback only replaces a lookup that would have failed.
 */
export function withWellKnownBinFallback(argv: string[], opts: { home: string; pathDirs: string[]; exists: (path: string) => boolean }): string[] {
  const cmd = argv[0];
  if (!cmd || cmd.includes("/")) return argv;
  if (opts.pathDirs.some((dir) => dir.length > 0 && opts.exists(join(dir, cmd)))) return argv;
  const local = join(opts.home, ".local", "bin");
  // rt's own links in ~/.local/bin must beat a Homebrew copy, matching the
  // child PATH withUserBinDirsOnPath builds.
  const found = [local, ...wellKnownBinDirs(opts.home).filter((dir) => dir !== local)]
    .map((dir) => join(dir, cmd))
    .find((path) => opts.exists(path));
  return found ? [found, ...argv.slice(1)] : argv;
}

/**
 * `env` with `~/.local/bin` first on PATH unless PATH already names it, and the
 * other `wellKnownBinDirs` last. A child's own lookups then see what a bare
 * exec sees: `fast-browser setup` looks for claude itself and refuses before it
 * installs anything when launchd's PATH hides Homebrew's copy.
 */
export function withUserBinDirsOnPath(env: Record<string, string>, home: string): Record<string, string> {
  const local = join(home, ".local", "bin");
  // An empty entry means the working directory, so the caller's entries pass through untouched.
  const current = env.PATH ? env.PATH.split(":") : [];
  const dirs = current.includes(local) ? current : [local, ...current];
  return { ...env, PATH: [...dirs, ...wellKnownBinDirs(home).filter((dir) => !dirs.includes(dir))].join(":") };
}

function realExec(argv: string[], opts?: ExecOpts & { onStderr?: (chunk: string) => void }): Promise<ExecResult> {
  const home = process.env.HOME ?? homedir();
  const resolved = withWellKnownBinFallback(argv, { home, pathDirs: (process.env.PATH ?? "").split(":"), exists: existsSync });
  const env = withUserBinDirsOnPath({ ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...opts?.env }, home);
  return execWithTimeout(resolved, { ...opts, env });
}

export function createRealProbes(): Probes {
  return {
    exec: realExec,
    execStreaming: realExec,

    exists(path) {
      return existsSync(path);
    },

    statPath(path) {
      let stat;
      try {
        stat = statSync(path);
      } catch {
        return null;
      }
      let writable = true;
      try {
        accessSync(path, constants.W_OK);
      } catch {
        writable = false;
      }
      return { isDirectory: stat.isDirectory(), writable };
    },

    fileSize(path) {
      try {
        const stat = statSync(path); // follows symlinks, unlike lstatSync — a symlink to a regular file sizes as that file
        return stat.isFile() ? stat.size : null;
      } catch {
        return null;
      }
    },

    fileMode(path) {
      try {
        const stat = statSync(path);
        return stat.isFile() ? stat.mode & 0o777 : null;
      } catch {
        return null;
      }
    },

    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },

    readPrefix(path) {
      return readWrapperPrefix(path);
    },

    readDir(path) {
      try {
        return readdirSync(path);
      } catch {
        return []; // missing or unreadable — matches the fake, and every other read on this seam
      }
    },

    listDir(path) {
      return readdirSync(path);
    },

    readlink(path) {
      try {
        return readlinkSync(path);
      } catch {
        return null; // not a symlink, or missing
      }
    },

    writeFile(path, content, mode) {
      writeFileSync(path, content, mode !== undefined ? { mode } : undefined);
    },

    appendFile(path, content) {
      appendFileSync(path, content);
    },

    rename(from, to) {
      renameSync(from, to);
    },

    copyFile(from, to) {
      copyFileSync(from, to);
    },

    chmod(path, mode) {
      try {
        chmodSync(path, mode);
      } catch {
        // best-effort
      }
    },

    removeFile(path) {
      try {
        unlinkSync(path);
      } catch {
        // best-effort
      }
    },

    removeDir(path) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    },

    symlink(target, path) {
      symlinkSync(target, path);
    },

    mkdirp(path, mode) {
      mkdirSync(path, { recursive: true, ...(mode !== undefined ? { mode } : {}) });
    },

    mkdirExclusive(path) {
      try {
        mkdirSync(path);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
    },

    sleepSync(ms) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },

    async fetch(url, init) {
      try {
        const request: RequestInit = {
          method: init?.method ?? "GET",
          headers: init?.headers,
          body: init?.body,
          signal: AbortSignal.timeout(init?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
        };
        const response = await (init?.redirect === "same-origin" ? fetchSameOrigin(url, request) : fetch(url, request));
        const body = await response.text();
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        return { status: response.status, body, headers };
      } catch (err) {
        if (err instanceof CrossOriginRedirectError) return { status: 0, body: "", headers: {}, refusedRedirect: { from: err.fromHost, to: err.toHost } };
        return { status: 0, body: "", headers: {} };
      }
    },

    tray: trayRequest,

    async daemon(cmd, payload, timeoutMs) {
      return daemonSocketQuery(cmd, payload, timeoutMs);
    },

    env: process.env,

    home: process.env.HOME ?? homedir(),

    now() {
      return new Date();
    },

    async runRt(args, opts) {
      return execWithTimeout([process.execPath, ...args], {
        input: opts?.input,
        timeoutMs: opts?.timeoutMs,
        env: { RT_SKIP_SETUP: "1" },
      });
    },
  };
}

/**
 * Reads a full stdin stream, JSON.parse'd. `stream` defaults to the process's
 * real stdin; tests inject a synthetic ReadableStream instead of piping a
 * child process. Empty input is a legitimate "nothing piped" case (null, not
 * an error) — only malformed JSON is user-actionable.
 */
export async function readStdinJson<T = unknown>(stream: ReadableStream<Uint8Array> = Bun.stdin.stream()): Promise<T | null> {
  const text = await new Response(stream).text();
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new UserActionableError("bad-stdin", "stdin did not contain valid JSON");
  }
}
