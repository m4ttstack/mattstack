import { describe, expect, test } from "bun:test";
import { join } from "path";
import { bundleInDir, DEV_APP_ANCHOR, DEV_APP_PATH, devAppAnchor, installedAppPath, openDevApp, swapDevApp, type AppSwapSeams } from "../app-swap.ts";
import { brand } from "../../../packages/brand/src/index.ts";
import { fixtureBrand } from "../../../packages/brand/test/fixture.ts";

const APP = `${brand.name}.app`;
const DEV = `${brand.name}-dev`;
const DEV_APP = `${DEV}.app`;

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
    const r = await swapDevApp(s, `/tmp/x/${DEV_APP}`);
    expect(r).toEqual({ ok: true, wasRunning: false, pid: null });
    expect(cmds.some((c) => c.startsWith("kill"))).toBe(false);
    expect(cmds).toContain(`ditto /tmp/x/${DEV_APP} ${DEV_APP_PATH}`);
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
    expect(await swapDevApp(s, `/tmp/x/${DEV_APP}`)).toEqual({ ok: true, wasRunning: true, pid: 222 });
  });

  test("finds, waits for and relaunches the app under the seams' brand, not the live one", async () => {
    const two = fixtureBrand({ nextNames: ["other"] });
    let opened = false;
    let killed = false;
    const { s, cmds } = seams((cmd) => {
      if (cmd.startsWith("pgrep")) {
        if (!cmd.includes("other-dev")) return { exitCode: 1 };
        return { exitCode: 0, stdout: !killed ? "111\n" : opened ? "222\n" : "" };
      }
      if (cmd.startsWith("kill")) killed = true;
      if (cmd.includes("/usr/bin/open")) opened = true;
      return { exitCode: 0 };
    });
    expect(await swapDevApp({ ...s, brand: two }, "/tmp/x/other-dev.app", "/Applications/other-dev.app")).toEqual({ ok: true, wasRunning: true, pid: 222 });
    expect(cmds).toContain("kill 111");
  });

  test("with no destination, the swap replaces and reopens the seams' brand's bundle, never the live one's", async () => {
    const renamed = fixtureBrand({ name: "other", displayName: "other" });
    const { s, cmds } = seams((cmd) => ({ exitCode: cmd.startsWith("pgrep") ? 1 : 0 }));
    expect(await swapDevApp({ ...s, brand: renamed }, "/tmp/x/other-dev.app")).toEqual({ ok: true, wasRunning: false, pid: null });
    expect(cmds.some((c) => c.includes("/Applications/other-dev.app"))).toBe(true);
    expect(cmds.some((c) => c.includes(`/Applications/${DEV_APP}`))).toBe(false);
  });

  test("a failed ditto restores the previous app and reports it", async () => {
    const { s } = seams((cmd) => ({ exitCode: cmd.startsWith("ditto") ? 1 : 0 }));
    const r = await swapDevApp(s, `/tmp/x/${DEV_APP}`);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("restored the previous app");
  });
});

describe("the brand's app names", () => {
  const onDisk = (...paths: string[]) => (cmd: string) => ({ exitCode: cmd.startsWith("test -d ") && paths.includes(cmd.slice(8)) ? 0 : 1 });

  test("installedAppPath finds the brand's name on disk, else the default", async () => {
    expect(await installedAppPath(seams(onDisk(`/Applications/${APP}`)).s, "prod")).toBe(`/Applications/${APP}`);
    expect(await installedAppPath(seams(onDisk()).s, "prod")).toBe(`/Applications/${APP}`);
    expect(await installedAppPath(seams(onDisk()).s, "dev")).toBe(DEV_APP_PATH);
  });

  test("installedAppPath finds a bundle in ~/Applications, after /Applications, as rt's own lookup does", async () => {
    const userDev = join(process.env.HOME!, "Applications", DEV_APP);
    expect(await installedAppPath(seams(onDisk(userDev)).s, "dev")).toBe(userDev);
    expect(await installedAppPath(seams(onDisk(userDev, `/Applications/${DEV_APP}`)).s, "dev")).toBe(`/Applications/${DEV_APP}`);
  });

  test("bundleInDir finds the brand's name in a listing, and null for another", async () => {
    const listing = (out: string) => seams((cmd) => (cmd === "ls -1 /Volumes/x" ? { exitCode: 0, stdout: out } : { exitCode: 1 })).s;
    expect(await bundleInDir(listing(`Applications\n${APP}\n`), "/Volumes/x", "prod")).toBe(`/Volumes/x/${APP}`);
    expect(await bundleInDir(listing(`${DEV_APP}\n`), "/Volumes/x", "dev")).toBe(`/Volumes/x/${DEV_APP}`);
    expect(await bundleInDir(listing(`${DEV_APP}\n`), "/Volumes/x", "prod")).toBeNull();
    expect(await bundleInDir(listing("other.app\n"), "/Volumes/x", "prod")).toBeNull();
    expect(await bundleInDir(seams(() => ({ exitCode: 1 })).s, "/Volumes/x", "prod")).toBeNull();
  });

  test("DEV_APP_ANCHOR matches the dev app's executable and nothing else in the bundle", () => {
    const re = new RegExp(DEV_APP_ANCHOR);
    expect(re.test(`/Applications/${DEV_APP}/Contents/MacOS/mattstack-dev`)).toBe(true);
    expect(re.test(`tail -f /Applications/${DEV_APP}/Contents/Resources/log`)).toBe(false);
    expect(re.test(`/Applications/${brand.name}Xdev.app/Contents/MacOS/x`)).toBe(false);
    expect(re.test(`/opt/apps/${DEV_APP}/Contents/MacOS/mattstack-dev`)).toBe(true);
    expect(re.test(`/Users/x/Applications/${DEV_APP}/Contents/MacOS/mattstack-dev`)).toBe(true);
    expect(re.test(`/opt/apps/not${DEV_APP}/Contents/MacOS/x`)).toBe(false);
  });

  describe("a brand with a next name", () => {
    const two = fixtureBrand({ nextNames: ["other"] });
    const withBrand = (s: AppSwapSeams) => ({ ...s, brand: two });

    test("installedAppPath picks the new name, then the current, then the default", async () => {
      expect(await installedAppPath(withBrand(seams(onDisk("/Applications/other.app", `/Applications/${APP}`)).s), "prod")).toBe("/Applications/other.app");
      expect(await installedAppPath(withBrand(seams(onDisk(`/Applications/${APP}`)).s), "prod")).toBe(`/Applications/${APP}`);
      expect(await installedAppPath(withBrand(seams(onDisk()).s), "prod")).toBe(`/Applications/${APP}`);
      expect(await installedAppPath(withBrand(seams(onDisk("/Applications/other-dev.app")).s), "dev")).toBe("/Applications/other-dev.app");
      expect(await installedAppPath(withBrand(seams(onDisk()).s), "dev")).toBe(DEV_APP_PATH);
    });

    test("bundleInDir finds either name in a listing, new first, and null for neither", async () => {
      const listing = (out: string) => withBrand(seams((cmd) => (cmd === "ls -1 /Volumes/x" ? { exitCode: 0, stdout: out } : { exitCode: 1 })).s);
      expect(await bundleInDir(listing(`Applications\n${APP}\n`), "/Volumes/x", "prod")).toBe(`/Volumes/x/${APP}`);
      expect(await bundleInDir(listing(`${APP}\nother.app\n`), "/Volumes/x", "prod")).toBe("/Volumes/x/other.app");
      expect(await bundleInDir(listing("other-dev.app\n"), "/Volumes/x", "dev")).toBe("/Volumes/x/other-dev.app");
      expect(await bundleInDir(listing("other-dev.app\n"), "/Volumes/x", "prod")).toBeNull();
      expect(await bundleInDir(listing("third.app\n"), "/Volumes/x", "prod")).toBeNull();
    });

    test("the live brand does not take the next name", async () => {
      expect(await installedAppPath(seams(onDisk("/Applications/other.app")).s, "prod")).toBe(`/Applications/${APP}`);
      const listing = seams((cmd) => (cmd === "ls -1 /Volumes/x" ? { exitCode: 0, stdout: "other.app\n" } : { exitCode: 1 })).s;
      expect(await bundleInDir(listing, "/Volumes/x", "prod")).toBeNull();
    });

    test("devAppAnchor matches the executable under either dev name and nothing else", () => {
      const re = new RegExp(devAppAnchor(two));
      expect(re.test("/Applications/other-dev.app/Contents/MacOS/x")).toBe(true);
      expect(re.test(`/opt/apps/${DEV_APP}/Contents/MacOS/x`)).toBe(true);
      expect(re.test("/Applications/otherXdev.app/Contents/MacOS/x")).toBe(false);
      expect(devAppAnchor()).toBe(DEV_APP_ANCHOR);
    });
  });

  test("openDevApp opens the given bundle with an empty environment", () => {
    expect(openDevApp(`/Users/x/Applications/${DEV_APP}`)).toEqual(["/usr/bin/env", "-i", "/usr/bin/open", `/Users/x/Applications/${DEV_APP}`]);
  });

  test("swapDevApp installs over the destination it is given and reopens that one", async () => {
    let killed = false;
    const { s, cmds } = seams((cmd) => {
      if (cmd.startsWith("pgrep")) return { exitCode: 0, stdout: killed ? "" : "111\n" };
      if (cmd.startsWith("kill")) killed = true;
      return { exitCode: 0 };
    });
    await swapDevApp(s, `/tmp/x/${DEV_APP}`, `/Users/x/Applications/${DEV_APP}`);
    expect(cmds).toContain(`ditto /tmp/x/${DEV_APP} /Users/x/Applications/${DEV_APP}`);
    expect(cmds).toContain(`/usr/bin/env -i /usr/bin/open /Users/x/Applications/${DEV_APP}`);
  });
});
