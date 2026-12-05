import { describe, expect, test } from "bun:test";
import { join } from "path";
import { bundleInDir, DEV_APP_ANCHOR, DEV_APP_PATH, installedAppPath, openDevApp, swapDevApp, type AppSwapSeams } from "../app-swap.ts";

function seams(script: (cmd: string) => { exitCode: number; stdout?: string }) {
  const cmds: string[] = [];
  const s: AppSwapSeams = {
    exec: async (argv) => {
      const cmd = argv.join(" ");
      cmds.push(cmd);
      const r = script(cmd);
      return { stdout: r.stdout ?? "", stderr: "", exitCode: r.exitCode };
    },
    sleep: async () => {},
  };
  return { s, cmds };
}

describe("swapDevApp", () => {
  test("not running: swaps without killing or opening", async () => {
    const { s, cmds } = seams(() => ({ exitCode: 0 }));
    const r = await swapDevApp(s, "/tmp/x/mattstack-dev.app");
    expect(r).toEqual({ ok: true, wasRunning: false, pid: null });
    expect(cmds.some((c) => c.startsWith("kill"))).toBe(false);
    expect(cmds).toContain(`ditto /tmp/x/mattstack-dev.app ${DEV_APP_PATH}`);
    expect(cmds.some((c) => c.includes("/usr/bin/open"))).toBe(false);
  });

  test("running: kills, swaps, reopens and reports the new pid", async () => {
    let opened = false;
    let killed = false;
    const { s } = seams((cmd) => {
      if (cmd.startsWith("pgrep")) return { exitCode: 0, stdout: !killed ? "111\n" : opened ? "222\n" : "" };
      if (cmd.startsWith("kill")) {
        killed = true;
        return { exitCode: 0 };
      }
      if (cmd.includes("/usr/bin/open")) {
        opened = true;
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    });
    expect(await swapDevApp(s, "/tmp/x/mattstack-dev.app")).toEqual({ ok: true, wasRunning: true, pid: 222 });
  });

  test("a failed ditto restores the previous app and reports it", async () => {
    const { s } = seams((cmd) => ({ exitCode: cmd.startsWith("ditto") ? 1 : 0 }));
    const r = await swapDevApp(s, "/tmp/x/mattstack-dev.app");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("restored the previous app");
  });
});

describe("either app name", () => {
  const onDisk = (...paths: string[]) => (cmd: string) => ({ exitCode: cmd.startsWith("test -d ") && paths.includes(cmd.slice(8)) ? 0 : 1 });

  test("installedAppPath picks the new name, then the old, then the default", async () => {
    expect(await installedAppPath(seams(onDisk("/Applications/horsey.app", "/Applications/mattstack.app")).s, "prod")).toBe("/Applications/horsey.app");
    expect(await installedAppPath(seams(onDisk("/Applications/mattstack.app")).s, "prod")).toBe("/Applications/mattstack.app");
    expect(await installedAppPath(seams(onDisk()).s, "prod")).toBe("/Applications/mattstack.app");
    expect(await installedAppPath(seams(onDisk("/Applications/horsey-dev.app")).s, "dev")).toBe("/Applications/horsey-dev.app");
    expect(await installedAppPath(seams(onDisk()).s, "dev")).toBe(DEV_APP_PATH);
  });

  test("installedAppPath finds a bundle in ~/Applications, after /Applications, as rt's own lookup does", async () => {
    const userDev = join(process.env.HOME!, "Applications", "horsey-dev.app");
    expect(await installedAppPath(seams(onDisk(userDev)).s, "dev")).toBe(userDev);
    expect(await installedAppPath(seams(onDisk(userDev, "/Applications/mattstack-dev.app")).s, "dev")).toBe("/Applications/mattstack-dev.app");
  });

  test("bundleInDir finds either name in a listing, new first, and null for neither", async () => {
    const listing = (out: string) => seams((cmd) => (cmd === "ls -1 /Volumes/x" ? { exitCode: 0, stdout: out } : { exitCode: 1 })).s;
    expect(await bundleInDir(listing("Applications\nmattstack.app\n"), "/Volumes/x", "prod")).toBe("/Volumes/x/mattstack.app");
    expect(await bundleInDir(listing("mattstack.app\nhorsey.app\n"), "/Volumes/x", "prod")).toBe("/Volumes/x/horsey.app");
    expect(await bundleInDir(listing("horsey-dev.app\n"), "/Volumes/x", "dev")).toBe("/Volumes/x/horsey-dev.app");
    expect(await bundleInDir(listing("horsey-dev.app\n"), "/Volumes/x", "prod")).toBeNull();
    expect(await bundleInDir(seams(() => ({ exitCode: 1 })).s, "/Volumes/x", "prod")).toBeNull();
  });

  test("DEV_APP_ANCHOR matches the executable under either dev name and nothing else in the bundle", () => {
    const re = new RegExp(DEV_APP_ANCHOR);
    expect(re.test("/Applications/horsey-dev.app/Contents/MacOS/mattstack-dev")).toBe(true);
    expect(re.test("/Applications/mattstack-dev.app/Contents/MacOS/mattstack-dev")).toBe(true);
    expect(re.test("tail -f /Applications/mattstack-dev.app/Contents/Resources/log")).toBe(false);
    expect(re.test("/Applications/horseyXdev.app/Contents/MacOS/x")).toBe(false);
    expect(re.test("/opt/apps/horsey-dev.app/Contents/MacOS/mattstack-dev")).toBe(true);
    expect(re.test("/Users/x/Applications/mattstack-dev.app/Contents/MacOS/mattstack-dev")).toBe(true);
    expect(re.test("/opt/apps/notmattstack-dev.app/Contents/MacOS/x")).toBe(false);
  });

  test("openDevApp opens the given bundle with an empty environment", () => {
    expect(openDevApp("/Applications/horsey-dev.app")).toEqual(["/usr/bin/env", "-i", "/usr/bin/open", "/Applications/horsey-dev.app"]);
  });

  test("swapDevApp installs over the destination it is given and reopens that one", async () => {
    let killed = false;
    const { s, cmds } = seams((cmd) => {
      if (cmd.startsWith("pgrep")) return { exitCode: 0, stdout: killed ? "" : "111\n" };
      if (cmd.startsWith("kill")) killed = true;
      return { exitCode: 0 };
    });
    await swapDevApp(s, "/tmp/x/horsey-dev.app", "/Applications/horsey-dev.app");
    expect(cmds).toContain("ditto /tmp/x/horsey-dev.app /Applications/horsey-dev.app");
    expect(cmds).toContain("/usr/bin/env -i /usr/bin/open /Applications/horsey-dev.app");
  });
});
