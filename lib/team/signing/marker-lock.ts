import { childEnv } from "../../subprocess.ts";
import { join } from "path";

/** What the lock needs from a file system; `readDir` throws when it cannot list, so a failed listing never reads as an empty lock. */
export type MarkerIo = {
  readDir(path: string): string[];
  exists(path: string): boolean;
  readFile(path: string): string | null;
  writeFile(path: string, data: string): void;
  mkdirp(path: string): void;
  rename(from: string, to: string): void;
  removeFile(path: string): void;
};

/** ps prints a start time to the second, so a matching holder is within this of its recorded start. */
const START_SLACK_MS = 3_000;

/**
 * When a running process started, from ps's elapsed time (`[[dd-]hh:]mm:ss`), which needs no time zone; null when ps
 * cannot say. Asynchronous: the daemon reaches this lock and never runs a child synchronously.
 */
async function processStartedAt(pid: number): Promise<number | null> {
  const child = Bun.spawn(["ps", "-o", "etime=", "-p", String(pid)], { env: childEnv(), stdout: "pipe", stderr: "ignore" });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) return null;
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (!m) return null;
  const [days, hours, minutes, seconds] = [m[1], m[2], m[3], m[4]].map((part) => Number(part ?? 0)) as [number, number, number, number];
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether the run a marker names (`<time> <pid>-<random> <process start>`) still holds it: its pid runs and, when the
 * marker recorded the process's start, the process on that pid started then too (a reused pid is another process).
 * Age never decides it, so a holder suspended for any length of time keeps its lock, as `rt team keys` does. Text rt
 * never writes counts as gone.
 */
export async function markerAlive(text: string): Promise<boolean> {
  const stamp = /^\d+ (\d+)-\S*(?: (\d+))?/.exec(text);
  if (stamp === null) return false;
  const pid = Number(stamp[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !processRunning(pid)) return false;
  if (stamp[2] === undefined) return true;
  const actual = await processStartedAt(pid);
  return actual === null || Math.abs(actual - Number(stamp[2])) < START_SLACK_MS;
}

/**
 * One holder at a time, across processes, as `rt team keys` holds its lock: announce, then check. A run with no other
 * live marker in the folder `dir` writes its own (aside, then renamed in, so it always appears whole) and looks again.
 * Any other live marker then means another run may be inside, so this one withdraws and retries after a jittered
 * pause. Two runs cannot both get in: whichever announced second sees the first. A marker whose run has exited (or
 * whose pid now runs a later process) is removed; a marker that is there but cannot be read counts as live. No run ever
 * touches another live run's marker.
 */
export async function withMarkerLock<T>(io: MarkerIo, dir: string, fn: () => T | Promise<T>, o: { tries: number; waitMs: number; busy: () => Error }): Promise<T> {
  io.mkdirp(dir);
  const me = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  // A fresh name on every announce: a withdrawn marker's path is never published again, so removing a dead marker can never hit a live one.
  let attempt = 0;
  let mine = "";
  const others = async (): Promise<string[]> => {
    const live: string[] = [];
    for (const name of io.readDir(dir)) {
      const path = join(dir, name);
      if (name.startsWith(".") || path === mine) continue;
      const text = io.readFile(path);
      if (text === null) {
        if (io.exists(path)) live.push(name);
        continue;
      }
      if (await markerAlive(text)) live.push(name);
      else io.removeFile(path);
    }
    return live;
  };
  const announce = (): void => {
    mine = join(dir, `${me}-${++attempt}`);
    const aside = join(dir, `.tmp-${me}-${attempt}`);
    try {
      io.writeFile(aside, `${Date.now()} ${me} ${Math.round(performance.timeOrigin)}`);
      io.rename(aside, mine);
    } catch (err) {
      io.removeFile(aside);
      throw err;
    }
  };
  const pause = () => Bun.sleep(o.waitMs * (0.5 + Math.random()));

  let held = false;
  try {
    for (let i = 0; i < o.tries && !held; i++) {
      if ((await others()).length > 0) {
        await pause();
        continue;
      }
      announce();
      if ((await others()).length === 0) {
        held = true;
        break;
      }
      io.removeFile(mine);
      await pause();
    }
    if (!held) throw o.busy();
    return await fn();
  } finally {
    if (mine) io.removeFile(mine);
  }
}
