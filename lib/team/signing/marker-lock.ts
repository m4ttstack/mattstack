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

/** Whether the run a marker names (`<time> <pid>-<random>`) is still running; text rt never writes counts as gone. */
export function markerAlive(text: string): boolean {
  const pid = Number(/^\d+ (\d+)-/.exec(text)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One holder at a time, across processes, as `rt team keys` holds its lock: announce, then check. A run with no other
 * live marker in the folder `dir` writes its own (aside, then renamed in, so it always appears whole) and looks again.
 * Any other live marker then means another run may be inside, so this one withdraws and retries after a jittered
 * pause. Two runs cannot both get in: whichever announced second sees the first. A marker whose run has exited is
 * removed; a marker that is there but cannot be read counts as live. No run ever touches another live run's marker.
 */
export async function withMarkerLock<T>(io: MarkerIo, dir: string, fn: () => T | Promise<T>, o: { tries: number; waitMs: number; busy: () => Error }): Promise<T> {
  io.mkdirp(dir);
  const me = `${process.pid}-${Math.random().toString(36).slice(2)}`;
  const mine = join(dir, me);
  const others = (): string[] => {
    const live: string[] = [];
    for (const name of io.readDir(dir)) {
      if (name.startsWith(".") || name === me) continue;
      const path = join(dir, name);
      const text = io.readFile(path);
      if (text === null) {
        if (io.exists(path)) live.push(name);
        continue;
      }
      if (markerAlive(text)) live.push(name);
      else io.removeFile(path);
    }
    return live;
  };
  const announce = (): void => {
    const aside = join(dir, `.tmp-${me}`);
    try {
      io.writeFile(aside, `${Date.now()} ${me}`);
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
      if (others().length > 0) {
        await pause();
        continue;
      }
      announce();
      if (others().length === 0) {
        held = true;
        break;
      }
      io.removeFile(mine);
      await pause();
    }
    if (!held) throw o.busy();
    return await fn();
  } finally {
    io.removeFile(mine);
  }
}
