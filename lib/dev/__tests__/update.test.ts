import { describe, expect, test } from "bun:test";
import { basename } from "path";
import { brand } from "../../../packages/brand/src/index.ts";
import { fakeProbes } from "../../setup/__tests__/fakes.ts";
import type { DevSeams, StageRunner } from "../seams.ts";
import { runDevUpdate, rtUiStale, type CloneSync } from "../update.ts";
import { mkdtempSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DEV_UPDATE_LOCK_MAX_AGE_MS, devUpdateLock } from "../update-lock.ts";

const PROD_BUNDLE = brand.bundleName("prod");
const DEV_BUNDLE = brand.bundleName("dev");
const CLONE = `/Users/collab/Documents/GitHub/${brand.repo.name}`;
const BUN = "/Users/collab/.bun/bin/bun";
const GO = "/opt/homebrew/bin/go";
const runner: StageRunner = async (_t, task) => task({ sub: () => {}, pause: (fn) => fn() });

function seams(opts: {
  flavor?: "dev" | "prod";
  source?: string | null;
  uiBinary?: boolean;
  newerUnderUi?: boolean;
  installedVersion?: string;
  releaseBuild?: boolean;
  cloneGone?: boolean;
}) {
  const files: Record<string, string> = {
    [`${CLONE}/cli.ts`]: "",
    [`${CLONE}/package.json`]: JSON.stringify({ packageManager: "bun@1.4.2" }),
    [`${CLONE}/ui/go.mod`]: "go 1.26.5\n",
    "/usr/bin/git": "",
    [BUN]: "",
    [GO]: "",
    [`/Applications/${DEV_BUNDLE}/Contents/Info.plist`]: "",
    [`/scratch/unpacked/${DEV_BUNDLE}/Contents/Info.plist`]: "",
  };
  if (opts.uiBinary !== false) files[`${CLONE}/ui/dist/rt-ui`] = "";
  if (opts.cloneGone) for (const k of Object.keys(files).filter((f) => f.startsWith(`${CLONE}/`))) delete files[k];
  const uiBuilds: { cwd?: string; path?: string }[] = [];
  const probes = fakeProbes({
    home: "/Users/collab",
    env: { PATH: "/usr/bin" },
    files,
    dirs: { [`/Applications/${DEV_BUNDLE}`]: ["Contents"] },
    fetch: async () => ({ status: 200, headers: {}, body: "abc123  mattstack-dev-2.23.0.zip\n" }),
    exec: (argv, execOpts) => {
      const a = argv.join(" ");
      if (a === `${BUN} run ui:build`) uiBuilds.push({ cwd: execOpts?.cwd, path: execOpts?.env?.PATH });
      if (a === "/usr/bin/git --version") return { code: 0, stdout: "git version 2.50.1", stderr: "" };
      if (a === `${BUN} --version`) return { code: 0, stdout: "1.4.2", stderr: "" };
      if (a === `${GO} version`) return { code: 0, stdout: "go version go1.26.5 darwin/arm64", stderr: "" };
      if (argv[0] === "find") return { code: 0, stdout: opts.newerUnderUi ? `${CLONE}/ui/cmd/rt-ui/main.go\n` : "", stderr: "" };
      if (a.includes("CFBundleShortVersionString")) return { code: 0, stdout: `${opts.installedVersion ?? "2.22.0"}\n`, stderr: "" };
      if (a.includes("MSDevReleaseBuild")) return opts.releaseBuild === false ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: "true\n", stderr: "" };
      if (a.includes(`api repos/${brand.repoSlug}/releases`)) {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify([
            {
              tag_name: "v2.23.0",
              draft: false,
              prerelease: false,
              assets: [
                { name: "mattstack-dev-2.23.0.zip", browser_download_url: "https://dl/z" },
                { name: "SHA256SUMS", browser_download_url: "https://dl/s" },
              ],
            },
          ]),
        };
      }
      if (argv[0] === "shasum") return { code: 0, stdout: "abc123  x\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const swapCmds: string[] = [];
  const s: DevSeams = {
    probes,
    swap: {
      exec: async (argv) => {
        swapCmds.push(argv.join(" "));
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      sleep: async () => {},
    },
    download: async () => {},
    scratchDir: () => "/scratch",
    flavor: opts.flavor ?? "dev",
    interactive: false,
    prodVersion: "dev",
    confirm: async () => false,
    repoRoot: () => "/Users/collab/Documents/GitHub",
    storedSourcePath: () => (opts.source === undefined ? CLONE : opts.source),
    saveSourcePath: () => {},
    installDevTool: async () => ({ via: "vendor", ok: true, detail: "" }),
    gh: () => ["gh"],
    devWrapperOwnsRt: () => true,
  };
  return { s, probes, swapCmds, uiBuilds };
}

describe("runDevUpdate", () => {
  test("from prod: refuses, pointing at setup", async () => {
    const { s } = seams({ flavor: "prod" });
    await expect(runDevUpdate(s, runner)).rejects.toMatchObject({ code: "dev-not-set-up", next: "rt dev setup" });
  });

  test("on dev with no stored clone: refuses, pointing at setup", async () => {
    const { s } = seams({ source: null });
    await expect(runDevUpdate(s, runner)).rejects.toMatchObject({ code: "dev-not-set-up", next: "rt dev setup" });
  });

  test("a stored clone with no cli.ts: refuses as gone, pointing at setup, before reading pins", async () => {
    const { s, probes } = seams({ cloneGone: true });
    await expect(runDevUpdate(s, runner)).rejects.toMatchObject({ code: "dev-clone-missing", next: "rt dev setup" });
    expect(probes.calls.exec).toEqual([]);
  });

  test("a hand run while the hourly run holds the lock refuses and touches nothing", async () => {
    const { s, probes } = seams({});
    await expect(runDevUpdate(s, runner, { lock: async () => "locked" })).rejects.toMatchObject({ code: "dev-update-running" });
    expect(probes.calls.exec).toEqual([]);
  });

  test("a hand run takes the lock around the whole run", async () => {
    const { s } = seams({});
    let inside = false;
    let ran = false;
    await runDevUpdate(s, async (t, task) => { ran ||= inside; return runner(t, task); }, {
      lock: async (fn) => { inside = true; try { return await fn(); } finally { inside = false; } },
    });
    expect(ran).toBe(true);
  });

  test("swaps in a newer release dev app, then re-registers the apps", async () => {
    const { s, probes, swapCmds } = seams({});
    const r = await runDevUpdate(s, runner);
    expect(r.stages.map((x) => x.status)).toEqual(["done", "skipped", "done", "done"]);
    expect(swapCmds.some((c) => c.startsWith("ditto") && c.endsWith(`/Applications/${DEV_BUNDLE}`))).toBe(true);
    expect(probes.calls.exec.map((a) => a.join(" "))).toContain(`/Applications/${DEV_BUNDLE}/Contents/Helpers/deck register --dir ${CLONE}/apps/board`);
  });

  test("a stale rt-ui binary is rebuilt with bun", async () => {
    const { s, uiBuilds } = seams({ newerUnderUi: true });
    const r = await runDevUpdate(s, runner);
    expect(r.stages[1]!.status).toBe("done");
    expect(uiBuilds).toEqual([{ cwd: CLONE, path: "/opt/homebrew/bin:/Users/collab/.bun/bin:/usr/bin" }]);
  });

  test("a locally built dev app is left alone", async () => {
    const { s, swapCmds } = seams({ releaseBuild: false });
    const r = await runDevUpdate(s, runner);
    expect(r.stages[2]!.status).toBe("skipped");
    expect(r.stages[2]!.hint).toContain("rt dev update --release");
    expect(swapCmds).toEqual([]);
  });

  test("--release replaces a locally built dev app, even one that reads newer", async () => {
    const { s, swapCmds } = seams({ releaseBuild: false, installedVersion: "2.99.0" });
    const r = await runDevUpdate(s, runner, { release: true });
    expect(r.stages[2]!.status).toBe("done");
    expect(swapCmds.some((c) => c.startsWith("ditto") && c.endsWith(`/Applications/${DEV_BUNDLE}`))).toBe(true);
  });

  test("--release on a release-built dev app that is current changes nothing", async () => {
    const { s, swapCmds } = seams({ installedVersion: "2.23.0" });
    const r = await runDevUpdate(s, runner, { release: true });
    expect(r.stages[2]!.status).toBe("skipped");
    expect(swapCmds).toEqual([]);
  });

  test("a clone that holds is left alone with its reason as a note, and the app is still installed", async () => {
    const { s, swapCmds } = seams({});
    const calls: string[] = [];
    const clone: CloneSync = {
      checkClone: async () => { calls.push("check"); return { ok: false, hold: "dirtyTree", detail: "Your clone has uncommitted changes." }; },
      fastForward: async () => { calls.push("ff"); return { exitCode: 0, stderr: "" }; },
      install: async () => { calls.push("install"); return { exitCode: 0, tail: "" }; },
    };
    const r = await runDevUpdate(s, runner, { clone });
    expect(calls).toEqual(["check"]);
    expect(r.stages[0]).toEqual({ status: "skipped", title: "Left your clone as it is", hint: "Your clone has uncommitted changes." });
    expect(swapCmds.some((c) => c.startsWith("ditto") && c.endsWith(`/Applications/${DEV_BUNDLE}`))).toBe(true);
  });

  test("a clone that passes and is behind is fast-forwarded before the tools are checked, then installed", async () => {
    const { s, probes } = seams({});
    const calls: string[] = [];
    const clone: CloneSync = {
      checkClone: async () => { calls.push("check"); return { ok: true, behind: 2 }; },
      fastForward: async () => { calls.push(`ff after ${probes.calls.exec.length} probes`); return { exitCode: 0, stderr: "" }; },
      install: async (_c, env, bun) => { calls.push(`install ${bun} ${env.PATH}`); return { exitCode: 0, tail: "" }; },
    };
    const r = await runDevUpdate(s, runner, { clone });
    expect(calls).toEqual(["check", "ff after 0 probes", "install /Users/collab/.bun/bin/bun /opt/homebrew/bin:/Users/collab/.bun/bin:/usr/bin"]);
    expect(r.stages[0]).toEqual({ status: "done", title: "Updated your clone", hint: "2 new commits" });
    expect(r.stages[2]).toEqual({ status: "done", title: "Installed your clone's packages" });
  });

  test("a clone that is up to date is not fast-forwarded, but its packages are still installed", async () => {
    const { s } = seams({});
    const calls: string[] = [];
    const clone: CloneSync = {
      checkClone: async () => { calls.push("check"); return { ok: true, behind: 0 }; },
      fastForward: async () => { calls.push("ff"); return { exitCode: 0, stderr: "" }; },
      install: async () => { calls.push("install"); return { exitCode: 0, tail: "" }; },
    };
    const r = await runDevUpdate(s, runner, { clone });
    expect(calls).toEqual(["check", "install"]);
    expect(r.stages[0]).toEqual({ status: "skipped", title: "Your clone is up to date" });
  });

  test("never pulls, rebases or checks out the clone on its own", async () => {
    const { s, probes } = seams({});
    await runDevUpdate(s, runner);
    const gitCalls = probes.calls.exec.filter((a) => basename(a[0]!) === "git");
    expect(gitCalls.length).toBeGreaterThan(0);
    const changing = ["pull", "rebase", "checkout", "fetch", "reset", "switch", "merge", "stash"];
    expect(gitCalls.filter((a) => changing.some((v) => a.includes(v)))).toEqual([]);
  });
});

describe("rtUiStale", () => {
  test("missing binary is stale", async () => expect(await rtUiStale(seams({ uiBinary: false }).s, CLONE)).toBe(true));
  test("a newer source file is stale", async () => expect(await rtUiStale(seams({ newerUnderUi: true }).s, CLONE)).toBe(true));
  test("fresh is not stale", async () => expect(await rtUiStale(seams({}).s, CLONE)).toBe(false));
});

describe("devUpdateLock", () => {
  test("a live run's lock still holds an hour in: the run's own timeouts add up past 30 minutes", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-dev-lock-"));
    const path = join(dir, "dev-update.lock");
    writeFileSync(path, "4242");
    const hourAgo = (Date.now() - 60 * 60_000) / 1000;
    utimesSync(path, hourAgo, hourAgo);
    expect(devUpdateLock(dir, { pid: 1, alive: (pid) => pid === 4242 }).acquire()).toBe(false);
  });

  test("the cap still frees a lock whose pid was reused long after its run died", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-dev-lock-"));
    const path = join(dir, "dev-update.lock");
    writeFileSync(path, "4242");
    const past = (Date.now() - DEV_UPDATE_LOCK_MAX_AGE_MS - 60_000) / 1000;
    utimesSync(path, past, past);
    expect(devUpdateLock(dir, { pid: 1, alive: () => true }).acquire()).toBe(true);
  });
});
