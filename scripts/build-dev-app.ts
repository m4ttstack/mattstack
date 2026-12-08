#!/usr/bin/env bun
/**
 * Rebuild the dev app, two ways:
 *
 *   bun scripts/build-dev-app.ts --local [--yes]
 *     Build this working tree (uncommitted changes included) and stage it.
 *     The running mattstack-dev shows "New build · Restart"; clicking it swaps
 *     the staged build into /Applications and relaunches.
 *
 *   bun scripts/build-dev-app.ts [--ref <branch|tag|sha>] [--yes]
 *     Rebuild /Applications/mattstack-dev.app from a pushed ref of
 *     m4ttstack/mattstack (default main) and relaunch it now: the dev-bundle leg of
 *     `rt release update-machine`, alone.
 *
 * Without --yes either form prints what it would do and exits. Builds run in
 * a scratch copy, never in a checkout's rt-tray/.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { createRealUpdateMachineSeams } from "../commands/release.ts";
import { UserActionableError } from "../lib/errors.ts";
import { notify } from "../lib/notifier.ts";
import { devTrayAppPath } from "../lib/rt-paths.ts";
import { runCapture } from "../lib/subprocess.ts";
import { devAppStagePaths, stageLocalDevApp } from "../lib/release/dev-app-stage.ts";
import { rebuildGuard } from "../lib/release/signing-identity.ts";
import { assertDevAppRef, runDevAppRebuild } from "../lib/release/update-machine.ts";
import { brand } from "../packages/brand/src/index.ts";

const USAGE = "usage: bun scripts/build-dev-app.ts [--local | --ref <branch|tag|sha>] [--yes]";

// Every argument is accounted for: an unrecognized one (a typo'd flag) would
// otherwise let a --yes run rebuild main instead of the ref that was meant.
function parseArgs(argv: string[]): { ref: string | null; local: boolean; yes: boolean } | null {
  let ref: string | null = null;
  let local = false;
  let yes = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--yes") yes = true;
    else if (a === "--local") local = true;
    else if (a === "--ref" && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) ref = argv[++i]!;
    else if (a.startsWith("--ref=")) ref = a.slice("--ref=".length);
    else return null;
  }
  if (local && ref !== null) return null;
  return { ref, local, yes };
}

const parsed = parseArgs(process.argv.slice(2));
if (!parsed) {
  console.error(USAGE);
  process.exit(2);
}

if (
  parsed.yes &&
  !(await rebuildGuard({
    exec: (argv) => runCapture(argv, { stderr: "pipe", timeoutMs: 30_000 }),
    notify: (title, message) => notify(title, message, undefined, "general", undefined, "dev-app-rebuild-needs-cert"),
    print: (line) => console.error(line),
  }))
) {
  process.exit(1);
}

if (parsed.local) {
  if (!parsed.yes) {
    console.log(
      `would build this working tree (uncommitted changes included) and stage it at ${devAppStagePaths(homedir()).stagedDir}; ${brand.devName} then offers "New build · Restart"; pass --yes to do it`,
    );
    process.exit(0);
  }
  const scratch = mkdtempSync(join(tmpdir(), "rt-dev-app-local-"));
  let code = 1;
  try {
    const result = await stageLocalDevApp(
      {
        home: homedir(),
        runningApp: devTrayAppPath(),
        now: () => new Date(),
        scratchDir: () => scratch,
        pathExists: existsSync,
        listDir: (path) => {
          try {
            return readdirSync(path);
          } catch {
            return [];
          }
        },
        readBytes: (path) => {
          try {
            return statSync(path).isFile() ? readFileSync(path) : null;
          } catch {
            return null;
          }
        },
        log: (line) => console.log(line),
        readLink: (path) => {
          try {
            return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
          } catch {
            return null;
          }
        },
        writeFile: (path, content) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, content);
        },
        // The long steps stream, so a terminal or the tray's build log shows
        // progress for the minutes they run and keeps their errors in full.
        exec: async (argv, opts) => {
          const streamed =
            argv.includes("rt-tray/build.sh") ||
            argv.includes("scripts/fetch-deps.sh") ||
            argv.includes("scripts/build-apps.ts") ||
            (argv[0] === "bun" && argv[1] === "install");
          if (!streamed) return runCapture(argv, { stderr: "pipe", timeoutMs: 600_000, ...opts });
          const proc = Bun.spawn(argv, { cwd: opts?.cwd, stdout: "inherit", stderr: "inherit" });
          // A hung step would otherwise leave the tray showing building… forever.
          const timer = opts?.timeoutMs ? setTimeout(() => proc.kill(), opts.timeoutMs) : undefined;
          const exitCode = await proc.exited;
          clearTimeout(timer);
          return { stdout: "", stderr: proc.signalCode ? `killed after ${opts?.timeoutMs}ms` : "", exitCode };
        },
      },
      process.cwd(),
    );
    if (result.outcome === "running") {
      const cleared = result.clearedStaged ? "; cleared the other build that was staged" : "";
      console.log(`✓ already running this build (${result.stamp}); nothing to stage${cleared}`);
    } else {
      const from = result.outcome === "cached" ? " from the build cache, nothing rebuilt" : "";
      console.log(
        `✓ staged ${result.stagedPath} (${result.stamp})${from}; restart it from ${brand.devName}'s "New build · Restart"`,
      );
    }
    code = 0;
  } catch (err) {
    if (!(err instanceof UserActionableError)) throw err;
    console.error(`✗ ${err.message}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(code);
}

const ref = parsed.ref ?? "main";
try {
  assertDevAppRef(ref);
} catch (err) {
  console.error(`✗ ${(err as Error).message}`);
  process.exit(2);
}

if (!parsed.yes) {
  console.log(
    `would rebuild ${devTrayAppPath()} from ${brand.repoSlug} ${ref} in a scratch clone, kill and replace the running dev app, relaunch it, and restart the deck helper; pass --yes to do it`,
  );
  process.exit(0);
}

const seams = await createRealUpdateMachineSeams({});
let code = 1;
try {
  const { sha, result } = await runDevAppRebuild(seams, ref);
  console.log(`${result.status === "ok" ? "✓" : "✗"} ${result.label} (${ref} at ${sha.slice(0, 12)}): ${result.detail}`);
  code = result.status === "ok" ? 0 : 1;
} catch (err) {
  if (!(err instanceof UserActionableError)) throw err;
  console.error(`✗ ${err.message}`);
} finally {
  rmSync(seams.workDir, { recursive: true, force: true });
}
process.exit(code);
