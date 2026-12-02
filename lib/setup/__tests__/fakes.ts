/**
 * Shared in-memory Probes fake for setup validator/step tests. Every write
 * (files, symlinks, exec argv, tray/fetch calls) lands in `.calls` so tests
 * assert on what a step actually did without touching the real machine.
 */

import { execSync } from "child_process";
import { mkdirSync } from "fs";
import { basename, dirname, join } from "path";
import type { TrayClient } from "../../daemon-client.ts";
import { MEMBER_PATH_SENTINEL } from "../member-path.ts";
import { createRealProbes, type ExecResult, type Probes } from "../probes.ts";

export type ExecScript = (argv: string[], opts?: Parameters<Probes["exec"]>[1]) => ExecResult | Promise<ExecResult>;

export interface FakeProbesOpts {
  files?: Record<string, string>;
  dirs?: Record<string, string[]>;
  links?: Record<string, string>;
  /** Paths whose reads fail although the path exists (root-owned, mode 0000, an ELOOPing chain, a transient EMFILE) — register them in `files` too, and readFile/readPrefix return null the way the real probe does for every one of those errors. */
  unreadable?: string[];
  /** Explicit fileSize() overrides, keyed by the queried path — for simulating a large binary without storing megabytes of fake content. */
  sizes?: Record<string, number>;
  /** Starting fileMode() for a path seeded via `files`... a fixture that never goes through writeFile/chmod has no other way to carry a non-default mode into a test. */
  modes?: Record<string, number>;
  /** statPath() answers, keyed by the queried path. A path absent from this map reads as null (cannot be stat'd), same as the real probe for anything missing. */
  statPaths?: Record<string, { isDirectory: boolean; writable: boolean } | null>;
  exec?: ExecScript;
  fetch?: Probes["fetch"];
  tray?: TrayClient;
  daemon?: Probes["daemon"];
  env?: Record<string, string>;
  home?: string;
  now?: Date;
  runRt?: Probes["runRt"];
}

export function fakeProbes(opts: FakeProbesOpts = {}): Probes & {
  calls: {
    exec: string[][];
    fetch: string[];
    fetchInits: Array<{ url: string; init?: Parameters<Probes["fetch"]>[1] }>;
    tray: string[];
    writes: Record<string, string>;
    removed: string[];
    symlinks: Record<string, string>;
    modes: Record<string, number>;
    renames: Array<[string, string]>;
  };
} {
  const files = { ...(opts.files ?? {}) };
  const dirs: Record<string, string[]> = { ...(opts.dirs ?? {}) };
  const links = { ...(opts.links ?? {}) };
  const unreadable = new Set(opts.unreadable ?? []);
  // Current mode per path, separate from `calls.modes` (an audit trail of
  // write/chmod calls a test asserts against): this tracks what fileMode()
  // should answer right now, seeded for fixture files and carried across
  // writeFile/chmod/rename/removeFile the way the real inode's mode would be.
  const liveModes: Record<string, number> = { ...(opts.modes ?? {}) };

  const calls = {
    exec: [] as string[][],
    fetch: [] as string[],
    fetchInits: [] as Array<{ url: string; init?: Parameters<Probes["fetch"]>[1] }>,
    tray: [] as string[],
    writes: {} as Record<string, string>,
    removed: [] as string[],
    symlinks: {} as Record<string, string>,
    modes: {} as Record<string, number>,
    renames: [] as Array<[string, string]>,
  };

  const defaultTray: TrayClient = async () => ({ status: 0, json: null });
  const tray = opts.tray ?? defaultTray;

  // Resolves through `links` the way real existsSync/statSync do: a symlink
  // whose target isn't itself a tracked file/dir (or another link) is
  // dangling and does NOT exist, even though the link entry itself is
  // present. Depth-capped against a link cycle, which real fs would ELOOP on.
  function resolveThroughLinks(path: string, depth = 0): string | null {
    if (depth > 10) return null;
    const target = links[path];
    if (target === undefined) return path in files || path in dirs ? path : null;
    return resolveThroughLinks(target, depth + 1);
  }

  const probes: Probes = {
    async exec(argv, execOpts) {
      calls.exec.push(argv);
      if (opts.exec) return opts.exec(argv, execOpts);
      return { code: 0, stdout: "", stderr: "" };
    },

    /** The same `exec` script, its stderr replayed through `onStderr` before the result returns. */
    async execStreaming(argv, { onStderr, ...execOpts }) {
      const result = await probes.exec(argv, execOpts);
      if (result.stderr) onStderr(result.stderr);
      return result;
    },

    exists(path) {
      return resolveThroughLinks(path) !== null;
    },

    statPath(path) {
      // A dir seeded via `dirs` must stat like the directory it claims to be,
      // or `exists` and `statPath` answer differently about the same fixture
      // and a test author debugs the fake instead of the code.
      if (opts.statPaths && path in opts.statPaths) return opts.statPaths[path]!;
      if (path in dirs) return { isDirectory: true, writable: true };
      return null;
    },

    fileSize(path) {
      const override = opts.sizes?.[path];
      if (override !== undefined) return override;
      const resolved = resolveThroughLinks(path);
      if (resolved === null || resolved in dirs) return null; // dangling, or a directory — never a file size
      return Buffer.byteLength(files[resolved] ?? "", "utf8");
    },

    fileMode(path) {
      const resolved = resolveThroughLinks(path);
      if (resolved === null || resolved in dirs) return null;
      return liveModes[resolved] ?? null;
    },

    readFile(path) {
      if (unreadable.has(path)) return null;
      // Through `links`, like exists/fileSize/readFileBounded already do: real
      // readFileSync follows symlinks, and a fake that does not makes a
      // symlinked fixture read as unreadable rather than as its target.
      const resolved = resolveThroughLinks(path);
      return resolved === null ? null : files[resolved] ?? null;
    },

    // Mirrors the real bounded (4096-byte) prefix read, through `links`
    // exactly like fileSize does -- a symlinked fixture (e.g. `p.symlink`
    // registering an rt bundle target) must resolve here too, not just for
    // real files planted via `files`.
    readPrefix(path) {
      if (unreadable.has(path)) return null;
      const resolved = resolveThroughLinks(path);
      if (resolved === null || resolved in dirs) return null;
      return (files[resolved] ?? "").slice(0, 4096);
    },

    readDir(path) {
      // A copy, not the live array: real readdirSync snapshots the directory
      // at call time, so a caller iterating the result while also removing
      // entries (e.g. reconcile()) must not see the list mutate under it.
      return [...(dirs[path] ?? [])];
    },

    listDir(path) {
      if (unreadable.has(path) || !(path in dirs)) throw Object.assign(new Error(`ENOENT: cannot list ${path}`), { code: "ENOENT" });
      return [...dirs[path]!];
    },

    readlink(path) {
      return links[path] ?? null;
    },

    writeFile(path, content, mode) {
      // Real writeFileSync applies `mode` only to a freshly created inode, so
      // a path that already exists keeps whatever mode it had — the reason a
      // secrets-bearing file needs an explicit chmod to be tightened.
      const created = !(path in files);
      files[path] = content;
      calls.writes[path] = content;
      if (mode !== undefined && created) {
        calls.modes[path] = mode;
        liveModes[path] = mode;
      }
      // Mirrors real writeFileSync: the new entry must show up in a
      // subsequent readDir(parent), same as mkdirp does for child dirs.
      const parent = dirname(path);
      const parentList = dirs[parent] ?? (dirs[parent] = []);
      const base = basename(path);
      if (!parentList.includes(base)) parentList.push(base);
    },

    appendFile(path, content) {
      probes.writeFile(path, (files[path] ?? "") + content);
    },

    copyFile(from, to) {
      if (!(from in files)) throw Object.assign(new Error(`ENOENT: no such file or directory, copyfile '${from}' -> '${to}'`), { code: "ENOENT" });
      files[to] = files[from]!;
      const parentList = dirs[dirname(to)] ?? (dirs[dirname(to)] = []);
      if (!parentList.includes(basename(to))) parentList.push(basename(to));
    },

    rename(from, to) {
      calls.renames.push([from, to]);
      if (from in dirs) {
        // Real renameSync fails when the target's parent is missing; creating it here would hide a caller's missing mkdirp.
        if (!(dirname(to) in dirs)) throw Object.assign(new Error(`ENOENT: no such file or directory, rename '${from}' -> '${to}'`), { code: "ENOENT" });
        // A directory moves with everything under it, and its entry in the parent listing moves too.
        const prefix = `${from}/`;
        for (const key of Object.keys(dirs)) {
          if (key === from || key.startsWith(prefix)) {
            dirs[`${to}${key.slice(from.length)}`] = dirs[key]!;
            delete dirs[key];
          }
        }
        for (const key of Object.keys(files)) {
          if (key.startsWith(prefix)) {
            files[`${to}${key.slice(from.length)}`] = files[key]!;
            delete files[key];
          }
        }
        const fromParent = dirs[dirname(from)];
        if (fromParent) {
          const at = fromParent.indexOf(basename(from));
          if (at >= 0) fromParent.splice(at, 1);
        }
        const toParent = dirs[dirname(to)]!;
        if (!toParent.includes(basename(to))) toParent.push(basename(to));
        return;
      }
      if (files[from] !== undefined) {
        files[to] = files[from]!;
        calls.writes[to] = files[from]!;
        delete files[from];
        delete calls.writes[from];
      }
      // The inode moves, and its mode with it: without this the destination's
      // mode is unassertable and a rename that widens a file reads as clean.
      if (calls.modes[from] !== undefined) {
        calls.modes[to] = calls.modes[from]!;
        delete calls.modes[from];
      }
      if (liveModes[from] !== undefined) {
        liveModes[to] = liveModes[from]!;
        delete liveModes[from];
      }
    },

    chmod(path, mode) {
      calls.modes[path] = mode;
      liveModes[path] = mode;
    },

    removeFile(path) {
      // Real unlinkSync removes a symlink at `path` too — a fake that only
      // cleared `files` left `exists(path)` true after a
      // removeFile(p); symlink(t, p) repair, passing an "it was cleared"
      // assertion for the wrong reason.
      delete files[path];
      delete links[path];
      delete liveModes[path];
      const parent = dirname(path);
      const parentList = dirs[parent];
      if (parentList) {
        const base = basename(path);
        const i = parentList.indexOf(base);
        if (i >= 0) parentList.splice(i, 1);
      }
      calls.removed.push(path);
    },

    removeDir(path) {
      // rm -rf semantics: every nested files/dirs/links entry under `path`
      // goes too, not just the `dirs[path]` key itself.
      const prefix = `${path}/`;
      delete dirs[path];
      for (const key of Object.keys(dirs)) if (key.startsWith(prefix)) delete dirs[key];
      for (const key of Object.keys(files)) if (key.startsWith(prefix)) delete files[key];
      for (const key of Object.keys(links)) if (key.startsWith(prefix)) delete links[key];
      calls.removed.push(path);
    },

    symlink(target, path) {
      links[path] = target;
      calls.symlinks[path] = target;
      // Mirrors real symlinkSync: the new entry must show up in a subsequent
      // readDir(parent), same as writeFile and mkdirp do for their entries.
      const parent = dirname(path);
      const parentList = dirs[parent] ?? (dirs[parent] = []);
      const base = basename(path);
      if (!parentList.includes(base)) parentList.push(base);
    },

    mkdirp(path, mode) {
      if (!(path in dirs)) dirs[path] = [];
      // A subsequent readDir(parent) must see the new dir, same as real mkdirSync.
      const parent = dirname(path);
      if (parent !== path) {
        const parentList = dirs[parent] ?? (dirs[parent] = []);
        const base = basename(path);
        if (!parentList.includes(base)) parentList.push(base);
      }
      if (mode !== undefined) calls.modes[path] = mode;
    },

    mkdirExclusive(path) {
      if (resolveThroughLinks(path) !== null) return false;
      dirs[path] = [];
      const parentList = dirs[dirname(path)] ?? (dirs[dirname(path)] = []);
      if (!parentList.includes(basename(path))) parentList.push(basename(path));
      return true;
    },

    sleepSync() {},

    async fetch(url, init) {
      calls.fetch.push(url);
      calls.fetchInits.push({ url, init });
      if (opts.fetch) return opts.fetch(url, init);
      return { status: 0, body: "", headers: {} };
    },

    // The wrapper isn't itself generic, so TS can't match it structurally
    // against TrayClient's `<T>(...) => Promise<TrayReply<T>>` signature —
    // it's still exactly that signature at every call site since json stays
    // `unknown` either way.
    tray: (async (path, init) => {
      calls.tray.push(path);
      return tray(path, init);
    }) as TrayClient,

    async daemon(cmd, payload, timeoutMs) {
      if (opts.daemon) return opts.daemon(cmd, payload, timeoutMs);
      return null;
    },

    env: opts.env ?? {},

    home: opts.home ?? "/fake-home",

    now() {
      return opts.now ?? new Date("2026-01-01T00:00:00Z");
    },

    runRt:
      opts.runRt ??
      (async () => ({ code: 0, stdout: "", stderr: "" })),
  };

  return { ...probes, calls };
}

/**
 * Simulates a REACHABLE app: an unregistered route answers 404, matching
 * real `trayRequest` (lib/daemon-client.ts), which returns status 0 only for
 * a transport failure (no socket — nobody home) and 404 for a route the app
 * genuinely doesn't have. A fake that answered 0 for both let a step pointed
 * at a wrong/stale tray path test green by reading as "app not running"
 * instead of the real "app running, route doesn't exist" — use
 * `fakeProbes({ home })`'s own bare default (no `tray` option) to simulate
 * an actually-unreachable app.
 */
export function fakeTray(routes: Record<string, (body?: unknown, init?: Parameters<TrayClient>[1]) => { status: number; json: unknown }>): TrayClient {
  return (async (path, init = { method: "GET" }) => {
    const key = `${init.method} ${path}`;
    const handler = routes[key];
    if (!handler) return { status: 404, json: null };
    return handler(init.body, init);
  }) as TrayClient;
}

export const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
export const missing = (bin: string): ExecResult => ({ code: 127, stdout: "", stderr: `ENOENT: ${bin}` });

/** Answers the member's login-shell PATH probe (lib/setup/member-path.ts) with `path`, or as a shell that printed nothing when `path` is null; any other argv goes to `rest`. */
export function memberShell(path: string | null, rest: ExecScript = () => ok()): ExecScript {
  return (argv, opts) => {
    if (!argv.some((arg) => arg.includes(MEMBER_PATH_SENTINEL))) return rest(argv, opts);
    return path === null ? ok("") : ok(`Last login: today\n${MEMBER_PATH_SENTINEL}${path}${MEMBER_PATH_SENTINEL}\n`);
  };
}

/** A real repo on disk, for checks that ask git itself (`isReusableCloneOf`), which the in-memory fake cannot model. */
export function gitRepo(path: string, remotes: Record<string, string>, extraConfig: [string, string][] = []): void {
  mkdirSync(path, { recursive: true });
  execSync(`git init -q ${JSON.stringify(path)}`);
  for (const [name, url] of Object.entries(remotes)) execSync(`git -C ${JSON.stringify(path)} remote add ${name} ${url}`);
  for (const [key, value] of extraConfig) execSync(`git -C ${JSON.stringify(path)} config ${key} ${value}`);
}

/** Answers `git -C <dir> show <ref>:<path>` from `files` at `<dir>/<path>`, every ref reading as the working tree; null for any other argv. */
export function gitShowFromFiles(files: Record<string, string>, argv: string[]): ExecResult | null {
  if (argv.length !== 5 || argv[0] !== "git" || argv[1] !== "-C" || argv[3] !== "show") return null;
  const spec = argv[4]!;
  const at = spec.indexOf(":");
  const path = spec.slice(at + 1);
  const content = files[join(argv[2]!, path)];
  if (content === undefined) return { code: 128, stdout: "", stderr: `fatal: path '${path}' does not exist in '${spec.slice(0, at)}'` };
  return { code: 0, stdout: content, stderr: "" };
}

/** Real filesystem probes rooted at `home`, with a fake exec that records any clone attempt instead of running it. */
export function realFsProbes(home: string): Probes & { clones: string[][] } {
  const clones: string[][] = [];
  const exec = async (argv: string[]) => (argv.includes("clone") && clones.push(argv), ok());
  return { ...createRealProbes(), home, clones, exec, execStreaming: exec };
}
