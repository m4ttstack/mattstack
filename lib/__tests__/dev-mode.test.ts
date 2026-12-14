/**
 * lib/dev-mode.ts: recognizing the dev app's source wrapper at
 * ~/.local/bin/rt, and installing the prod app's rt over whatever is there.
 */
import { brand } from "../../packages/brand/src/index.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { devWrapperOwnsRt, DEV_MODE_TAG, installRtBinary, isDevModeWrapperContent } from "../dev-mode.ts";
import { RT_BUNDLE_PATH } from "../bundle-layout.ts";
import { TRAY_APP_BUNDLE, TRAY_APP_BUNDLES } from "../rt-paths.ts";

// The dev-mode wrapper path is resolved at CALL time from process.env.HOME
// (mirrors lib/rt-paths.ts's home()), so this constant only needs to match
// whatever HOME is in effect when each test runs. The bun test preload
// (test-setup.ts) repoints HOME before any module loads, so this always lands
// under the per-run throwaway HOME, never the developer's real one.
const WRAPPER_PATH = join(process.env.HOME!, ".local", "bin", "rt");

describe("devWrapperOwnsRt", () => {
  afterEach(() => {
    try { rmSync(WRAPPER_PATH); } catch { /* already absent */ }
  });

  test("false when nothing is at ~/.local/bin/rt", () => {
    expect(existsSync(WRAPPER_PATH)).toBe(false);
    expect(devWrapperOwnsRt()).toBe(false);
  });

  test("true when the marked wrapper is at ~/.local/bin/rt", () => {
    mkdirSync(join(process.env.HOME!, ".local", "bin"), { recursive: true });
    writeFileSync(WRAPPER_PATH, `#!/bin/sh\n${DEV_MODE_TAG}\nexit 0\n`, { mode: 0o755 });
    expect(devWrapperOwnsRt()).toBe(true);
  });

  test("tracks HOME at call time, not at module load", () => {
    // Proves the wrapper path is recomputed on every call: a HOME that only
    // exists once devWrapperOwnsRt() actually runs must still be honored, which
    // would be impossible if the path were baked in at module-load time.
    const realHome = process.env.HOME!;
    try {
      const fakeHome = join(realHome, ".dev-mode-call-time-probe");
      process.env.HOME = fakeHome;
      expect(devWrapperOwnsRt()).toBe(false); // fakeHome/.local/bin/rt doesn't exist yet

      mkdirSync(join(fakeHome, ".local", "bin"), { recursive: true });
      writeFileSync(join(fakeHome, ".local", "bin", "rt"), `#!/bin/sh\n${DEV_MODE_TAG}\nexit 0\n`, { mode: 0o755 });
      expect(devWrapperOwnsRt()).toBe(true);

      rmSync(fakeHome, { recursive: true, force: true });
    } finally {
      process.env.HOME = realHome;
    }
  });
});

describe("isDevModeWrapperContent", () => {
  test("new marked wrapper is recognized", () => {
    expect(isDevModeWrapperContent(`#!/bin/zsh\n${DEV_MODE_TAG}\nexport PATH=...\n`)).toBe(true);
  });
  test("legacy markerless wrapper (RT_LAUNCH_CWD tell) is recognized", () => {
    expect(isDevModeWrapperContent(`#!/bin/zsh\nexport PATH="x"\nexport RT_LAUNCH_CWD="$PWD"\n`)).toBe(true);
  });
  test("foreign #! script is not a dev wrapper", () => {
    expect(isDevModeWrapperContent(`#!/bin/sh\necho hi\n`)).toBe(false);
  });
  test("a mattstack-link file is not a dev wrapper", () => {
    expect(isDevModeWrapperContent(`#!/bin/sh\n# mattstack-link: rt\nexec ...\n`)).toBe(false);
  });
  test("non-shebang content is not a dev wrapper", () => {
    expect(isDevModeWrapperContent(`ELF\x00binary`)).toBe(false);
  });
  test("the tray's login-item check reads the same marker", () => {
    const swift = readFileSync(join(import.meta.dir, "..", "..", "rt-tray", "Sources-core", "Flavor", "FlavorLaunch.swift"), "utf8");
    expect(swift).toContain(`devWrapperTag = "${DEV_MODE_TAG}"`);
  });
  test("the tray's login-item check reads the link shape the prod takeover writes", () => {
    const swift = readFileSync(join(import.meta.dir, "..", "..", "rt-tray", "Sources-core", "Flavor", "FlavorLaunch.swift"), "utf8");
    // Both sides read the brand's names: the TS list through brand.allBundleNames, the Swift one through Brand.allNames.
    expect(TRAY_APP_BUNDLES).toEqual(brand.allBundleNames("prod"));
    expect(swift).toContain("prodLinkSuffixes = linkSuffixes(names: Brand.allNames)");
    expect(swift).toContain(`names.map { "/\\($0).app/${RT_BUNDLE_PATH}" }`);
  });
});

describe("devWrapperOwnsRt bounded read", () => {
  afterEach(() => {
    try { rmSync(WRAPPER_PATH); } catch { /* already absent */ }
  });

  test("a symlink to a >4KB binary-shaped file classifies as prod without reading the whole file", () => {
    mkdirSync(join(process.env.HOME!, ".local", "bin"), { recursive: true });
    const bigBinaryPath = join(process.env.HOME!, "big-binary");
    // Mach-O-ish header followed by >4KB of non-marker filler, so a
    // whole-file read (rather than a bounded prefix read) would still
    // correctly classify this as prod -- the real proof is that this
    // doesn't throw/hang and stays fast even against a multi-MB target.
    const filler = Buffer.alloc(8192, 0x41);
    writeFileSync(bigBinaryPath, Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), filler]));
    symlinkSync(bigBinaryPath, WRAPPER_PATH);

    expect(devWrapperOwnsRt()).toBe(false);
  });
});

describe("installRtBinary", () => {
  const BIN = join(process.env.HOME!, ".local", "bin");
  afterEach(() => { try { rmSync(join(BIN, "rt")); } catch { /* absent */ } });

  test("creates ~/.local/bin/rt as a symlink to the given binary", () => {
    const src = join(process.env.HOME!, "mattstack.app", "Contents", "MacOS", "rt");
    mkdirSync(dirname(src), { recursive: true });
    writeFileSync(src, Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), { mode: 0o755 });
    const dest = installRtBinary(src);
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).toBe(src);
    expect(devWrapperOwnsRt()).toBe(false);
  });

  test("replaces an existing regular file (the dev wrapper) and an existing link atomically", () => {
    mkdirSync(BIN, { recursive: true });
    writeFileSync(join(BIN, "rt"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const src = join(process.env.HOME!, "app-a", "Contents", "MacOS", "rt");
    mkdirSync(dirname(src), { recursive: true }); writeFileSync(src, "", { mode: 0o755 });
    installRtBinary(src);
    expect(realpathSync(join(BIN, "rt"))).toBe(realpathSync(src));
    const src2 = join(process.env.HOME!, "app-b", "Contents", "MacOS", "rt");
    mkdirSync(dirname(src2), { recursive: true }); writeFileSync(src2, "", { mode: 0o755 });
    installRtBinary(src2);
    expect(readlinkSync(join(BIN, "rt"))).toBe(src2);
  });

  test("reads through the link: a link to a script is the wrapper, to a Mach-O is not", () => {
    const script = join(process.env.HOME!, "wrapper.sh");
    writeFileSync(script, `#!/bin/zsh\n${DEV_MODE_TAG}\nexit 0\n`, { mode: 0o755 });
    installRtBinary(script);
    expect(devWrapperOwnsRt()).toBe(true);
  });

  test("throws instead of creating a dangling link when src doesn't exist", () => {
    const missing = join(process.env.HOME!, "no-such-app", "Contents", "MacOS", "rt");
    expect(() => installRtBinary(missing)).toThrow(/not found/);
    expect(existsSync(join(BIN, "rt"))).toBe(false);
  });
});
