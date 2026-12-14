import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { MARKER } from "../../shell-integration.ts";
import { applyExpectations } from "../expectations.ts";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { DAEMON_CONFIG_PATH } from "../../daemon-config.ts";
import { DEV_MODE_TAG } from "../../dev-mode.ts";
import { LOGIN_ITEMS_SETTINGS_ACTION } from "../permissions.ts";
import { setSetting } from "../../settings/write.ts";
import { homeBackupRow, isTeamSyncFirstPullPending, ORG_FOLDER_ROW_ID, oneTeamRow, orgFolderRow, ORG_LAYOUT_ROW_ID, orgLayoutRow, ORG_SPARSE_ROW_ID, orgSparseRow, ORG_BRANCH_ROW_ID, orgBranchRow, ORG_DATA_BRANCH_ROW_ID, orgDataBranchRow, ORG_MAIN_ROW_ID, orgMainRow, ORG_UNPUBLISHED_PACKS_ROW_ID, orgUnpublishedPacksRow, rtHealthRows, teamSyncRow } from "../validators/rt-health.ts";
import { fakeProbes, memberShell, ok, missing } from "./fakes.ts";
import type { ExecScript } from "./fakes.ts";
import { createRealProbes } from "../probes.ts";
import type { Probes } from "../probes.ts";
import type { TeamSnapshotEntry } from "../../daemon/team-snapshots.ts";
import { ORG_LAYOUT } from "../../team/org-marker.ts";
import { fixtureBrand } from "../../../packages/brand/test/fixture.ts";
import { brand } from "../../../packages/brand/src/index.ts";

const ROW_ORDER = [
  "tool.rt",
  "tool.rt-link",
  "tool.legacy-dirs",
  "tool.intercepts",
  "tool.app",
  "tool.vsix",
  "tool.extension",
  "tool.shell",
  "tool.daemon",
  "tool.flavor",
  "home.backup",
];

async function pickRow(rowsP: ReturnType<typeof rtHealthRows>, id: string) {
  const rows = await rowsP;
  const r = rows.find((row) => row.id === id);
  if (!r) throw new Error(`no row ${id}`);
  return r;
}

describe("rtHealthRows — row order", () => {
  test("ids match the table order regardless of status", async () => {
    const rows = await rtHealthRows(fakeProbes({ home: "/nonexistent-rt-health-order-fixture" }), { ci: false });
    expect(rows.map((r) => r.id)).toEqual(ROW_ORDER);
  });
});

describe("rtHealthRows — tool.rt", () => {
  test("rt --version ok -> ready with stdout as detail", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "rt" ? ok("rt 1.2.3\n") : ok());
    const r = await pickRow(rtHealthRows(fakeProbes({ exec }), { ci: false }), "tool.rt");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("rt 1.2.3");
    expect(r.required).toBe(true);
  });

  test("rt --version's flavor line stays out of the detail", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "rt" ? ok("rt 1.2.3\nprod  mattstack.app · /x/rt\n") : ok());
    const r = await pickRow(rtHealthRows(fakeProbes({ exec }), { ci: false }), "tool.rt");
    expect(r.detail).toBe("rt 1.2.3");
  });

  test("rt not on PATH (exit 127) -> missing, link-bundled action", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "rt" ? missing("rt") : ok());
    const r = await pickRow(rtHealthRows(fakeProbes({ exec }), { ci: false }), "tool.rt");
    expect(r.status).toBe("missing");
    expect(r.detail).toBe("rt is not on your PATH yet");
    expect(r.action).toEqual({ type: "link-bundled", label: `Use ${brand.displayName}'s`, tool: "rt" });
  });

  // ~/.local/bin joins PATH only in Install's own path step, so before Install
  // the link is the only rt a clean Mac can have; the row must accept it.
  test("rt not on PATH but linked at ~/.local/bin/rt -> ready via the link", async () => {
    const exec: ExecScript = (argv) => {
      if (argv[0] === "rt") return missing("rt");
      if (argv[0] === "/home/x/.local/bin/rt" && argv[1] === "--version") return ok("rt v2.8.1\n");
      return ok();
    };
    const p = fakeProbes({ home: "/home/x", exec });
    p.writeFile("/home/x/.local/bin/rt", "");
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.rt");
    expect(r.status).toBe("ready");
    expect(r.detail).toContain("rt v2.8.1");
    expect(r.detail).toContain("PATH");
  });

  test("rt on PATH reads as its version line, or as rt alone when it printed nothing", async () => {
    const versioned: ExecScript = (argv) => (argv[0] === "rt" ? ok("rt v2.8.1\nprod  mattstack.app · /x/rt\n") : ok());
    expect((await pickRow(rtHealthRows(fakeProbes({ exec: versioned }), { ci: false }), "tool.rt")).detail).toBe("rt v2.8.1");
    const silent: ExecScript = (argv) => (argv[0] === "rt" ? ok("") : ok());
    expect((await pickRow(rtHealthRows(fakeProbes({ exec: silent }), { ci: false }), "tool.rt")).detail).toBe("rt");
  });

  test("rt reached through the link reads with its version, or as rt alone when it printed nothing, never with a leading space", async () => {
    const viaLink = (stdout: string): ExecScript => (argv) => {
      if (argv[0] === "rt") return missing("rt");
      if (argv[0] === "/home/x/.local/bin/rt" && argv[1] === "--version") return ok(stdout);
      return ok();
    };
    const linked = (stdout: string) => {
      const p = fakeProbes({ home: "/home/x", exec: viaLink(stdout) });
      p.writeFile("/home/x/.local/bin/rt", "");
      return p;
    };
    expect((await pickRow(rtHealthRows(linked("rt v2.8.1\n"), { ci: false }), "tool.rt")).detail).toBe("rt v2.8.1 at ~/.local/bin, which Install added to your PATH");
    expect((await pickRow(rtHealthRows(linked(""), { ci: false }), "tool.rt")).detail).toBe("rt at ~/.local/bin, which Install added to your PATH");
  });

  test("rt exists but crashes (exit 1) -> error, not missing", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "rt" ? { code: 1, stdout: "", stderr: "boom" } : ok());
    const r = await pickRow(rtHealthRows(fakeProbes({ exec }), { ci: false }), "tool.rt");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("1");
    expect(r.status).not.toBe("missing");
  });

  test("rt exec times out (probe code 124) -> error naming the code", async () => {
    const exec: ExecScript = (argv) => (argv[0] === "rt" ? { code: 124, stdout: "", stderr: "" } : ok());
    const r = await pickRow(rtHealthRows(fakeProbes({ exec }), { ci: false }), "tool.rt");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("124");
  });
});

/**
 * appBundlePath() ultimately reads the `mattstack.appPath` MACHINE setting
 * via real fs (lib/settings — not a Probes seam), so these rows need a real
 * temp HOME with that setting actually written, mirroring
 * lib/deps/__tests__/resolve.test.ts's established pattern. Everything else
 * about the bundle (does a given path "exist") stays on the fakeProbes
 * seam via the injected `exists` callback.
 */
describe("rtHealthRows — rows that resolve the app bundle", () => {
  const origHome = process.env.HOME;
  let home: string;
  let appRoot: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rt-health-home-"));
    process.env.HOME = home;
    appRoot = join(home, "Applications", "mattstack.app");
    setSetting("mattstack.appPath", appRoot, "machine");
  });

  afterEach(() => {
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
  });

  function bundleProbe(extra: Parameters<typeof fakeProbes>[0] = {}): ReturnType<typeof fakeProbes> {
    return fakeProbes({ home, ...extra, dirs: { [appRoot]: [], ...(extra.dirs ?? {}) } });
  }

  describe("tool.rt-link", () => {
    test("readlink matches the bundle's Contents/MacOS/rt -> ready", async () => {
      const linkedPath = join(home, ".local", "bin", "rt");
      const p = bundleProbe({ links: { [linkedPath]: join(appRoot, "Contents", "MacOS", "rt") } });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.rt-link");
      expect(r.status).toBe("ready");
      expect(r.detail).toBe(`Linked into ${brand.bundleName("prod")}`);
      expect(r.required).toBe(false);
      expect(r.optionalNote).not.toBeNull();
    });

    test("readlink points elsewhere -> needs-you, with a one-shot link-bundled action (never a run through the full apply chain)", async () => {
      const linkedPath = join(home, ".local", "bin", "rt");
      const p = bundleProbe({ links: { [linkedPath]: "/opt/homebrew/bin/rt" } });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.rt-link");
      expect(r.status).toBe("needs-you");
      expect(r.detail).toContain(`Not a link into ${brand.bundleName("prod")}`);
      expect(r.action).toEqual({ type: "link-bundled", label: `Use ${brand.displayName}'s`, tool: "rt" });
    });

    test("the dev app's source wrapper at ~/.local/bin/rt -> skipped, the dev app owns it", async () => {
      const linkedPath = join(home, ".local", "bin", "rt");
      const p = bundleProbe({ files: { [linkedPath]: `#!/bin/sh\n${DEV_MODE_TAG}\nexit 0\n` } });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.rt-link");
      expect(r.status).toBe("skipped");
      expect(r.detail).toContain("The dev app's source wrapper");
      expect(r.detail).not.toContain("dev mode");
    });
  });

  describe("tool.app", () => {
    test("app present -> ready, detail carries path and version, recheck on-activate", async () => {
      const exec: ExecScript = (argv) => (argv[0] === "/usr/libexec/PlistBuddy" ? ok("1.2.3\n") : ok());
      const p = bundleProbe({ exec });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.app");
      expect(r.status).toBe("ready");
      expect(r.detail).toContain(appRoot);
      expect(r.detail).toContain("1.2.3");
      expect(r.required).toBe(true);
      expect(r.recheck).toBe("on-activate");
    });

    test("legacy rt-tray.app also present -> detail names the exact hit path(s), like verify does", async () => {
      const legacyPath = join(home, "Applications", "rt-tray.app");
      const p = bundleProbe({ dirs: { [legacyPath]: [] } });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.app");
      expect(r.status).toBe("ready");
      expect(r.detail).toContain("An old copy is still present");
      expect(r.detail).toContain(legacyPath);
    });
  });

  describe("tool.vsix", () => {
    test("a bundle carrying only rt-context.vsix -> skipped, naming the missing file", async () => {
      const vsix = join(appRoot, "Contents", "Resources", "rt-context.vsix");
      const p = bundleProbe({ files: { [vsix]: "" } });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.vsix");
      expect(r.status).toBe("skipped");
      expect(r.detail).toContain("skill-blocks");
    });

    test("both vsix files in the bundle -> ready", async () => {
      const resources = join(appRoot, "Contents", "Resources");
      const p = bundleProbe({ files: { [join(resources, "rt-context.vsix")]: "", [join(resources, "skill-blocks.vsix")]: "" } });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.vsix");
      expect(r.status).toBe("ready");
      expect(r.detail).toBe("Both editor extensions ship in the app");
      expect(r.required).toBe(false);
      expect(r.optionalNote).not.toBeNull();
    });

    test("vsix absent from an otherwise-present bundle -> skipped", async () => {
      const p = bundleProbe();
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.vsix");
      expect(r.status).toBe("skipped");
      expect(r.detail).toContain("This build does not ship the editor extensions");
    });
  });
});

describe("rtHealthRows — no app installed", () => {
  test("tool.app -> missing", async () => {
    const p = fakeProbes({ home: "/nonexistent-rt-health-no-app" });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.app");
    expect(r.status).toBe("missing");
    expect(r.detail).toBe(`${brand.bundleName("prod")} is not in /Applications or ~/Applications`);
  });

  test("tool.vsix -> skipped, no app", async () => {
    const p = fakeProbes({ home: "/nonexistent-rt-health-no-app" });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.vsix");
    expect(r.status).toBe("skipped");
    expect(r.detail).toBe(`${brand.bundleName("prod")} not found`);
  });

  test("tool.rt-link -> skipped for lack of an app, not the dev-mode reason", async () => {
    const p = fakeProbes({ home: "/nonexistent-rt-health-no-app" });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.rt-link");
    expect(r.status).toBe("skipped");
    expect(r.detail).toContain("nothing to link into");
    expect(r.detail).not.toContain("dev mode");
  });
});

/**
 * legacyDirsPresent()/shimReport()/staleIntercepts()/localBinDir() resolve
 * HOME at call time (mirrors lib/rt-paths.ts's home()), so — like
 * lib/__tests__/rt-paths.test.ts — these rows are testable by overriding
 * process.env.HOME per test.
 */
describe("rtHealthRows — tool.legacy-dirs", () => {
  const origHome = process.env.HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rt-health-legacy-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
  });

  test("no legacy dirs -> ready", async () => {
    const r = await pickRow(rtHealthRows(fakeProbes({ home }), { ci: false }), "tool.legacy-dirs");
    expect(r.status).toBe("ready");
    expect(r.required).toBe(true);
  });

  test("a real ~/.rt dir -> invalid, singular phrasing, with a merge-by-hand remedy (R-T7-b)", async () => {
    mkdirSync(join(home, ".rt"), { recursive: true });
    const r = await pickRow(rtHealthRows(fakeProbes({ home }), { ci: false }), "tool.legacy-dirs");
    expect(r.status).toBe("invalid");
    expect(r.detail).toContain("Old folder still present");
    expect(r.detail).not.toContain("dirs present");
    expect(r.detail).toContain("~/.mattstack/rt");
    // A required row must never be a dead end: an "invalid" verdict here
    // carries an action a person can actually follow.
    expect(r.action).not.toBeNull();
    expect(r.action?.type).toBe("steps");
    if (r.action?.type === "steps") {
      expect(r.action.steps.length).toBeGreaterThan(0);
    }
  });

  test("two real legacy dirs (~/.rt and ~/.shepherdr) -> invalid, plural phrasing", async () => {
    mkdirSync(join(home, ".rt"), { recursive: true });
    mkdirSync(join(home, ".shepherdr"), { recursive: true });
    const r = await pickRow(rtHealthRows(fakeProbes({ home }), { ci: false }), "tool.legacy-dirs");
    expect(r.status).toBe("invalid");
    expect(r.detail).toContain("Old folders still present");
  });
});

describe("rtHealthRows — tool.intercepts", () => {
  const origHome = process.env.HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "rt-health-intercepts-"));
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
  });

  test("no rules declared -> ready and says it is not needed, never a pending-looking skipped", async () => {
    const r = await pickRow(rtHealthRows(fakeProbes({ home }), { ci: false }), "tool.intercepts");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("Not needed: your team has no intercepts");
    expect(r.action).toBeNull();
    expect(r.required).toBe(false);
    expect(r.optionalNote).not.toBeNull();
  });

  test("a broken shim (a directory sitting where a file should be) -> tool.intercepts degrades to an error row, never rejects rtHealthRows() (finding #9)", async () => {
    const { writeInterceptRules } = await import("../../endpoint/shim.ts");
    writeInterceptRules([{ command: "ghosttool", repo: "acme", repoRemote: null, matches: [] }]);
    // shimReport()'s `existsSync(path) ? readFileSync(path,'utf8') : null`
    // (shim.ts) throws EISDIR when `path` exists but is a directory — a
    // real instance of the existsSync-then-readFileSync race the review
    // flagged, reproduced without mocking the shared shim.ts module (which
    // other test files import too — mocking it process-wide was found to
    // race lib/endpoint/__tests__/shim.test.ts when the full suite runs).
    mkdirSync(join(home, ".local", "bin", "ghosttool"), { recursive: true });

    await expect(rtHealthRows(fakeProbes({ home }), { ci: false })).resolves.toBeTruthy();
    const r = await pickRow(rtHealthRows(fakeProbes({ home }), { ci: false }), "tool.intercepts");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("check failed");
  });

  /** One installed, current shim, so only PATH can decide the row. */
  async function installCurrentShim(): Promise<void> {
    const { renderInterceptShim, shimPath, writeInterceptRules } = await import("../../endpoint/shim.ts");
    writeInterceptRules([{ command: "ghosttool", repo: "acme", repoRemote: null, matches: [] }]);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(shimPath("ghosttool"), renderInterceptShim("ghosttool"), { mode: 0o755 });
  }

  // The app's own PATH (launchd's) lacks ~/.local/bin in every case below.
  const appEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" };

  test("the member's shell has ~/.local/bin on PATH -> ready, whatever the app's own PATH is", async () => {
    await installCurrentShim();
    const p = fakeProbes({ home, env: appEnv, exec: memberShell(`${home}/.local/bin:/usr/bin`) });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.intercepts");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("1 installed and up to date");
  });

  test("the member's shell lacks ~/.local/bin -> needs-you with the shell fix, never Re-install shims", async () => {
    await installCurrentShim();
    const p = fakeProbes({ home, env: { ...appEnv, PATH: `${home}/.local/bin:/usr/bin` }, exec: memberShell("/usr/bin:/bin") });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.intercepts");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe(`Installed, but ${home}/.local/bin is not on your shell's PATH, so intercepts will not fire`);
    expect(r.action).toEqual({ type: "run", label: "Set up PATH", verb: ["setup", "apply", "--only", "path.link"] });
  });

  test("the shell probe fails -> error with a Re-check, never a verdict from the app's PATH", async () => {
    await installCurrentShim();
    const p = fakeProbes({ home, env: appEnv, exec: memberShell(null) });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.intercepts");
    expect(r.status).toBe("error");
    expect(r.detail).toBe("Installed, but rt could not read your shell's PATH to check that intercepts will fire");
    expect(r.action).toEqual({ type: "run", label: "Re-check", verb: ["setup", "status"] });
  });

  test("a missing shim still offers Re-install shims, and names the shell's PATH problem beside it", async () => {
    const { writeInterceptRules } = await import("../../endpoint/shim.ts");
    writeInterceptRules([{ command: "ghosttool", repo: "acme", repoRemote: null, matches: [] }]);
    const p = fakeProbes({ home, env: appEnv, exec: memberShell("/usr/bin:/bin") });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.intercepts");
    expect(r.status).toBe("needs-you");
    expect(r.action).toEqual({ type: "run", label: "Re-install shims", verb: ["intercept", "install"] });
    expect(r.detail).toStartWith("Not installed yet: ghosttool. Run rt intercept install");
  });

  test("a file rt did not make at the shim path -> names it and gives steps, never Re-install shims, which would leave it alone", async () => {
    const { writeInterceptRules } = await import("../../endpoint/shim.ts");
    writeInterceptRules([{ command: "ghosttool", repo: "acme", repoRemote: null, matches: [] }]);
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "ghosttool"), "Ïúíþ real binary", { mode: 0o755 });
    const p = fakeProbes({ home, env: appEnv, exec: memberShell(`${bin}:/usr/bin`) });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.intercepts");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe(`rt did not make ${bin}/ghosttool, so rt left it alone, and ghosttool intercepts can't fire. Move it aside, then reinstall the shims`);
    expect(r.action).toEqual({
      type: "steps",
      label: "Show steps…",
      steps: [
        `Move it aside: mv ${bin}/ghosttool ${bin}/ghosttool.not-rt`,
        "If it was ghosttool itself, install ghosttool somewhere else on your PATH, such as with Homebrew",
        "Run: rt intercept install",
      ],
    });
  });
});

describe("rtHealthRows — tool.shell (fully Probes-driven)", () => {
  test("no SHELL set -> skipped, since there is no login shell to integrate with", async () => {
    const p = fakeProbes({ home: "/fake-home" });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.shell");
    expect(r.status).toBe("skipped");
    expect(r.detail).toBe("No login shell set");
    expect(r.action).toBeNull();
  });

  test("an unrecognized shell is skipped, never a Finish gate", async () => {
    const p = fakeProbes({ home: "/fake-home", env: { SHELL: "/bin/tcsh" } });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.shell");
    expect(r.status).toBe("skipped");
    expect(r.detail).toBe("No shell integration for tcsh");
    const gated = applyExpectations([{ id: "rt", title: "rt", rows: [r] }])[0]!.rows[0]!;
    expect(gated.finishGated).not.toBe(true);
  });

  test("zsh rc file contains rtcd -> ready", async () => {
    const p = fakeProbes({ home: "/fake-home", env: { SHELL: "/bin/zsh" }, files: { "/fake-home/.zshrc": "alias rtcd='rt-cd'\n" } });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.shell");
    expect(r.status).toBe("ready");
    expect(r.detail).toContain(".zshrc");
  });

  test("an old rt block with no end marker that rt can bound -> needs-you, with a row action that runs path.link to update it", async () => {
    const p = fakeProbes({ home: "/fake-home", env: { SHELL: "/bin/zsh" }, files: { "/fake-home/.zshrc": `\n${MARKER}\nexport PATH="$HOME/.local/bin:$PATH"\nexport MEMBER_VAR=placeholder\n` } });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.shell");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("An old rt block in /fake-home/.zshrc needs updating");
    expect(r.action).toEqual({ type: "run", label: "Update shell block", verb: ["setup", "apply", "--only", "path.link"] });
  });

  test("an old rt block rt cannot bound -> needs-you naming the rc file to fix by hand, re-check only (path.link would refuse it)", async () => {
    const p = fakeProbes({ home: "/fake-home", env: { SHELL: "/bin/zsh" }, files: { "/fake-home/.zshrc": `\n${MARKER}\nexport PATH="$HOME/.local/bin:$PATH"\n\n${MARKER}\n` } });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.shell");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Remove the old rt block from /fake-home/.zshrc by hand, then Re-check");
    expect(r.action).toEqual({ type: "run", label: "Re-check", verb: ["setup", "status"] });
  });

  test("known shell, rc file exists but has no rtcd -> needs-you, with a row action that runs path.link (the step that writes it)", async () => {
    const p = fakeProbes({ home: "/fake-home", env: { SHELL: "/bin/zsh" }, files: { "/fake-home/.zshrc": "# nothing here\n" } });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.shell");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Shell integration not added yet");
    expect(r.action).toEqual({ type: "run", label: "Add to shell", verb: ["setup", "apply", "--only", "path.link"] });
  });
});

describe("rtHealthRows — tool.extension (checkRtContextExtension over p.home)", () => {
  test("no editor dirs -> skipped", async () => {
    const p = fakeProbes({ home: "/nonexistent-rt-health-extension-fixture" });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("skipped");
    expect(r.required).toBe(false);
    expect(r.optionalNote).not.toBeNull();
  });

  test("Antigravity missing skill-blocks -> needs-you, naming it", async () => {
    const home = "/fake-home-rt-health-antigravity";
    const p = fakeProbes({
      home,
      files: { [join(home, "Applications/Antigravity.app/Contents/Resources/app/bin/antigravity")]: "" },
      dirs: { [join(home, ".antigravity/extensions")]: ["local.rt-context-0.1.0"] },
    });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Antigravity is missing skill-blocks. Run rt settings extension");
  });

  const AG_HOME = "/fake-home-rt-health-product-json";
  const AG_APP = join(AG_HOME, "Applications/Antigravity.app");
  const AG_CLI = join(AG_APP, "Contents/Resources/app/bin/antigravity");
  const AG_PRODUCT = join(AG_APP, "Contents/Resources/app/product.json");
  const BOTH = ["local.rt-context-0.1.0", "local.skill-blocks-0.1.0"];

  test("an editor with neither extension -> needs-you, though another editor has both", async () => {
    const codeCli = join(AG_HOME, "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code");
    const p = fakeProbes({
      home: AG_HOME,
      files: { [codeCli]: "", [AG_CLI]: "" },
      dirs: { [join(AG_HOME, ".vscode/extensions")]: BOTH, [join(AG_HOME, ".antigravity/extensions")]: [] },
    });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Not installed in Antigravity. Run rt settings extension");
  });

  test("both kinds of gap are named together", async () => {
    const codeCli = join(AG_HOME, "Applications/Visual Studio Code.app/Contents/Resources/app/bin/code");
    const p = fakeProbes({
      home: AG_HOME,
      files: { [codeCli]: "", [AG_CLI]: "" },
      dirs: { [join(AG_HOME, ".vscode/extensions")]: ["local.rt-context-0.1.0"] },
    });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Visual Studio Code is missing skill-blocks; not installed in Antigravity. Run rt settings extension");
  });

  test("product.json's dataFolderName picks the folder checked", async () => {
    const p = fakeProbes({
      home: AG_HOME,
      files: { [AG_CLI]: "", [AG_PRODUCT]: JSON.stringify({ nameShort: "Antigravity", dataFolderName: ".antigravity-ide" }) },
      dirs: { [join(AG_HOME, ".antigravity-ide/extensions")]: BOTH, [join(AG_HOME, ".antigravity/extensions")]: [] },
    });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("Installed in Antigravity");
  });

  test("an unreadable product.json falls back to the editor table's folder", async () => {
    const p = fakeProbes({
      home: AG_HOME,
      files: { [AG_CLI]: "", [AG_PRODUCT]: JSON.stringify({ dataFolderName: ".antigravity-ide" }) },
      unreadable: [AG_PRODUCT],
      dirs: { [join(AG_HOME, ".antigravity/extensions")]: BOTH },
    });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("ready");
  });

  test("a product.json with no dataFolderName, or broken JSON, falls back to the table", async () => {
    for (const body of [JSON.stringify({ nameShort: "Antigravity" }), "{not json"]) {
      const p = fakeProbes({
        home: AG_HOME,
        files: { [AG_CLI]: "", [AG_PRODUCT]: body },
        dirs: { [join(AG_HOME, ".antigravity/extensions")]: BOTH },
      });
      const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
      expect(r.status).toBe("ready");
    }
  });

  test("product.json settles an editor the table has no folder for", async () => {
    const cli = join(AG_HOME, "Applications/Cursor Personal.app/Contents/Resources/app/bin/cursor");
    const product = join(AG_HOME, "Applications/Cursor Personal.app/Contents/Resources/app/product.json");
    const p = fakeProbes({
      home: AG_HOME,
      files: { [cli]: "", [product]: JSON.stringify({ dataFolderName: ".cursor-personal" }) },
      dirs: { [join(AG_HOME, ".cursor-personal/extensions")]: ["local.rt-context-0.1.0"] },
    });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.extension");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toBe("Cursor Personal is missing skill-blocks. Run rt settings extension");
  });
});

/**
 * DAEMON_CONFIG_PATH is a module-load const bound under the shared preload
 * HOME (see lib/daemon-config.ts's own comment on RT_DIR). Save/restore
 * whatever was there before this describe ran rather than just deleting on
 * afterEach, so this file can never leave that fixture in a state a
 * different test file didn't expect.
 */
describe("rtHealthRows — tool.daemon", () => {
  let preExisting: string | null = null;

  beforeAll(() => {
    preExisting = existsSync(DAEMON_CONFIG_PATH) ? readFileSync(DAEMON_CONFIG_PATH, "utf8") : null;
  });

  afterEach(() => {
    rmSync(DAEMON_CONFIG_PATH, { force: true });
    if (preExisting !== null) {
      mkdirSync(dirname(DAEMON_CONFIG_PATH), { recursive: true });
      writeFileSync(DAEMON_CONFIG_PATH, preExisting);
    }
  });

  test("not installed -> missing", async () => {
    rmSync(DAEMON_CONFIG_PATH, { force: true });
    const r = await pickRow(rtHealthRows(fakeProbes(), { ci: false }), "tool.daemon");
    expect(r.status).toBe("missing");
    expect(r.detail).toBe("Not registered yet");
    expect(r.action).toEqual({ type: "run", label: "Register services", verb: ["setup", "apply", "--only", "services.register"] });
    expect(r.required).toBe(true);
    expect(r.recheck).toBe("on-activate");
  });

  function markInstalled(): void {
    mkdirSync(dirname(DAEMON_CONFIG_PATH), { recursive: true });
    writeFileSync(DAEMON_CONFIG_PATH, JSON.stringify({ installed: true, installedAt: new Date().toISOString(), mode: "smappservice" }));
  }

  const readyDaemon: Probes["daemon"] = async (cmd) => {
    if (cmd === "ping") return { ok: true };
    if (cmd === "status") return { ok: true, data: { pid: 4242, uptime: 65_000, watchedRepos: 3 } };
    if (cmd === "worktrees") return { ok: true, data: [] };
    return null;
  };
  const launchdOk: ExecScript = (argv) => (argv[0] === "launchctl" ? ok("PID\tStatus\tLabel\n1\t0\tcom.mattstack.daemon\n") : ok());
  const launchdMissing: ExecScript = (argv) => (argv[0] === "launchctl" ? { code: 0, stdout: "Could not find service", stderr: "" } : ok());

  test("no marker but the daemon answers (the app registered it at launch) -> ready, not missing", async () => {
    rmSync(DAEMON_CONFIG_PATH, { force: true });
    const r = await pickRow(rtHealthRows(fakeProbes({ daemon: readyDaemon, exec: launchdOk }), { ci: false }), "tool.daemon");
    expect(r.status).toBe("ready");
    expect(r.detail).toContain("registered with launchd");
  });

  test("installed, ping unreachable, ci:false -> needs-you, the SAME Login Items action permissions.ts uses (finding #10)", async () => {
    markInstalled();
    const r = await pickRow(rtHealthRows(fakeProbes({ daemon: async () => null }), { ci: false }), "tool.daemon");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("Login Items");
    expect(r.action).toBe(LOGIN_ITEMS_SETTINGS_ACTION);
  });

  test("installed, ping unreachable, ci:true -> needs-you mentioning CI", async () => {
    markInstalled();
    const r = await pickRow(rtHealthRows(fakeProbes({ daemon: async () => null }), { ci: true }), "tool.daemon");
    expect(r.status).toBe("needs-you");
    expect(r.detail).toContain("CI");
  });

  test("installed, ping ok, launchd registered, worktrees responding -> ready, recheck on-activate", async () => {
    markInstalled();
    const r = await pickRow(rtHealthRows(fakeProbes({ daemon: readyDaemon, exec: launchdOk }), { ci: false }), "tool.daemon");
    expect(r.status).toBe("ready");
    expect(r.detail).toContain("pid 4242");
    expect(r.detail).toContain("uptime 65s");
    expect(r.detail).toContain("watching 3 repos");
    expect(r.detail).toContain("registered with launchd");
    expect(r.detail).toContain("worktrees endpoint responding");
    expect(r.recheck).toBe("on-activate");
  });

  test("installed, ping ok, but NOT registered with launchd -> invalid, naming the failing fact (R-T7-a)", async () => {
    markInstalled();
    const r = await pickRow(rtHealthRows(fakeProbes({ daemon: readyDaemon, exec: launchdMissing }), { ci: false }), "tool.daemon");
    expect(r.status).toBe("invalid");
    expect(r.detail).toContain("not registered with launchd");
  });

  test("installed, ping ok, launchd registered, but the worktrees endpoint is down -> error (could not determine), never invalid", async () => {
    // worktrees === null is the daemon-client's own transport-failure
    // sentinel — "the probe never produced an answer", not "the endpoint
    // said no" — so this must read as could-not-determine, not a
    // determined negative.
    markInstalled();
    const daemon: Probes["daemon"] = async (cmd) => {
      if (cmd === "ping") return { ok: true };
      if (cmd === "status") return { ok: true, data: { pid: 1, uptime: 1000, watchedRepos: 0 } };
      if (cmd === "worktrees") return null; // dead endpoint
      return null;
    };
    const r = await pickRow(rtHealthRows(fakeProbes({ daemon, exec: launchdOk }), { ci: false }), "tool.daemon");
    expect(r.status).toBe("error");
    expect(r.detail).toContain("worktrees endpoint check failed");
  });

  test("installed, ping ok, but launchctl itself times out -> error (could not determine), never invalid", async () => {
    markInstalled();
    const daemon: Probes["daemon"] = async (cmd) => {
      if (cmd === "ping") return { ok: true };
      if (cmd === "status") return { ok: true, data: { pid: 1, uptime: 1000, watchedRepos: 0 } };
      if (cmd === "worktrees") return { ok: true };
      return null;
    };
    const r = await pickRow(
      rtHealthRows(fakeProbes({ daemon, exec: async (argv) => (argv[0] === "launchctl" ? { code: 124, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }) }), { ci: false }),
      "tool.daemon",
    );
    expect(r.status).toBe("error");
    expect(r.detail).toContain("launchctl check failed");
    expect(r.detail).not.toContain("not registered with launchd");
  });
});

describe("rtHealthRows — tool.flavor", () => {
  afterEach(() => { process.env.MATTSTACK_FLAVOR = "prod"; });

  test("the other app's daemon answering this CLI: invalid, names both flavors and the app to open", async () => {
    process.env.MATTSTACK_FLAVOR = "dev";
    const daemon = (async (cmd: string) => (cmd === "ping" ? { ok: true, flavor: "prod", pid: 9 } : null)) as Probes["daemon"];
    const r = await pickRow(rtHealthRows(fakeProbes({ home: "/home/x", daemon }), { ci: false }), "tool.flavor");
    expect(r.status).toBe("invalid");
    expect(r.detail).toContain("prod daemon");
    expect(r.detail).toContain("dev CLI");
    expect(r.detail).toContain(`Open ${brand.bundleName("dev")}, quitting it first if it is running`);
    expect(r.detail).not.toContain("dev-mode");
    expect(r.required).toBe(true);
  });

  test("the app to open is the one on disk, under either of a brand's names", async () => {
    process.env.MATTSTACK_FLAVOR = "prod";
    const daemon = (async (cmd: string) => (cmd === "ping" ? { ok: true, flavor: "dev", pid: 9 } : null)) as Probes["daemon"];
    const p = Object.assign(fakeProbes({ home: "/home/x", daemon, dirs: { "/Applications/other.app": [] } }), { brand: fixtureBrand({ nextNames: ["other"] }) });
    const r = await pickRow(rtHealthRows(p, { ci: false }), "tool.flavor");
    expect(r.detail).toContain("Open other.app, quitting it first if it is running");
  });

  test("an app on disk under a name outside the brand is never the one to open", async () => {
    process.env.MATTSTACK_FLAVOR = "prod";
    const daemon = (async (cmd: string) => (cmd === "ping" ? { ok: true, flavor: "dev", pid: 9 } : null)) as Probes["daemon"];
    const r = await pickRow(rtHealthRows(fakeProbes({ home: "/home/x", daemon, dirs: { "/Applications/other.app": [] } }), { ci: false }), "tool.flavor");
    expect(r.detail).toContain(`Open ${brand.bundleName("prod")}, quitting it first if it is running`);
    expect(r.detail).not.toContain("other.app");
  });

  test("daemon down: row passes with 'n/a' daemon leg (clean-room gate must survive)", async () => {
    process.env.MATTSTACK_FLAVOR = "dev";
    const r = await pickRow(rtHealthRows(fakeProbes({ home: "/home/x", daemon: async () => null }), { ci: false }), "tool.flavor");
    expect(r.status).toBe("ready");
    expect(r.detail).toContain("no daemon");
  });

  test("CLI and daemon agree: ready", async () => {
    process.env.MATTSTACK_FLAVOR = "dev";
    const daemon = (async (cmd: string) => (cmd === "ping" ? { ok: true, flavor: "dev" } : null)) as Probes["daemon"];
    const r = await pickRow(rtHealthRows(fakeProbes({ home: "/home/x", daemon }), { ci: false }), "tool.flavor");
    expect(r.status).toBe("ready");
    expect(r.detail).toBe("dev CLI and daemon");
  });
});

/**
 * Real git, never a fake exec script — this is exactly the `@{u}` trap
 * home-snapshot.test.ts guards against: a clone configures upstream and
 * would pass even against a broken `@{u}` implementation, so every repo
 * here is built by hand (`git init` -> commit -> attach remote -> push).
 */
describe("rtHealthRows — home.backup (real git)", () => {
  /** The daemon's push record is diagnostic only — every state below is asserted against no record first, since that is what a machine whose daemon has never run reports. */
  const NO_RECORD = () => null;
  const REAL_EXEC: Probes["exec"] = createRealProbes().exec;
  const createdRoots: string[] = [];
  afterAll(() => {
    for (const root of createdRoots) {
      try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
  });

  function initRepo(repoDir: string): void {
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
    execFileSync("git", ["config", "user.email", "rt@example.test"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "rt test"], { cwd: repoDir });
  }

  function freshRepoDir(prefix: string): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    createdRoots.push(root);
    const repoDir = join(root, "user");
    initRepo(repoDir);
    return repoDir;
  }

  /** `committerDate` lets a test build a commit that is genuinely stale (outside the push window) without sleeping; set on both dates so `git log --format=%cI` and `%aI` agree. */
  async function commit(repoDir: string, message: string, opts?: { committerDate?: string }): Promise<void> {
    writeFileSync(join(repoDir, `${message}.txt`), message);
    execFileSync("git", ["add", "-A"], { cwd: repoDir });
    const env = opts?.committerDate ? { ...process.env, GIT_COMMITTER_DATE: opts.committerDate, GIT_AUTHOR_DATE: opts.committerDate } : process.env;
    execFileSync("git", ["commit", "-q", "-m", message], { cwd: repoDir, env });
  }

  async function localOnlyRepo(): Promise<string> {
    const repoDir = freshRepoDir("rt-health-backup-localonly-");
    await commit(repoDir, "seed");
    return repoDir;
  }

  async function attachRemote(repoDir: string): Promise<void> {
    const originDir = join(dirname(repoDir), "origin.git");
    execFileSync("git", ["init", "--bare", "-q", originDir]);
    execFileSync("git", ["remote", "add", "origin", originDir], { cwd: repoDir });
  }

  /** `git init` -> commit -> `git remote add` -> `git push origin HEAD` — never a clone (a clone arrives with upstream configured and would mask a broken `@{u}` implementation). */
  async function pushedRepo(): Promise<string> {
    const repoDir = await localOnlyRepo();
    await attachRemote(repoDir);
    execFileSync("git", ["push", "-q", "origin", "HEAD"], { cwd: repoDir });
    return repoDir;
  }

  test("RT-56: a git that times out on the remote check never reads as local only", async () => {
    const repo = await localOnlyRepo();
    await attachRemote(repo);
    const stalls: Probes["exec"] = (argv, opts) =>
      argv[0] === "git" && argv[1] === "remote" && argv.length === 2
        ? Promise.resolve({ code: 124, stdout: "", stderr: "" })
        : REAL_EXEC(argv, opts);
    const row = await homeBackupRow(repo, stalls, NO_RECORD);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("Could not tell whether a remote is set");
  });

  test("no remote: local only is a choice, so it reads ready and keeps a way to add a remote", async () => {
    const row = await homeBackupRow(await localOnlyRepo());
    expect(row.status).toBe("ready");
    expect(row.required).toBe(false);
    expect(row.detail).toBe("Local only: this Mac holds the only copy of your settings");
    expect(row.action).not.toBeNull();
  });

  test("no remote: the action is a form that runs rt home remote set with a URL field, and offers to create the repo", async () => {
    const row = await homeBackupRow(await localOnlyRepo());
    expect(row.action).toEqual({
      type: "form",
      label: "Add remote…",
      verb: ["home", "remote", "set"],
      fields: [{ name: "url", label: "Remote URL", secret: false, hint: "An empty private repo you own, e.g. https://github.com/you/mattstack-home.git" }],
      alternatives: [{ id: "create", label: "Create a private repo for me" }],
    });
  });

  test("remote attached but never pushed: needs-you, not ready", async () => {
    const repo = await localOnlyRepo();
    await attachRemote(repo);
    const row = await homeBackupRow(repo);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("Remote set, nothing pushed yet");
  });

  // RT-139: the daemon commits and schedules a trailing push (pushDelaySec,
  // default 60s). A fresh commit is genuinely queued, not a failure to push,
  // and the row must not alarm with no remedy for the minute it takes.
  test("commits ahead of the ref, freshly committed, no recorded failure: ready, queued for the daemon's own push delay, not a false alarm (RT-139)", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later");
    const row = await homeBackupRow(repo, REAL_EXEC, NO_RECORD);
    expect(row.status).toBe("ready");
    expect(row.detail).toContain("1 commit ");
    expect(row.detail).toContain("waiting to back up");
    expect(row.detail).not.toContain("backed up");
    expect(row.action).toBeNull();
  });

  // A record with no failure (ok:true, or no record at all) reads the same:
  // freshness is what decides "queued" vs "needs-you", not the record.
  test("commits ahead of the ref, freshly committed, ok:true record: ready, the record isn't what makes this ready (RT-139)", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later");
    const row = await homeBackupRow(repo, REAL_EXEC, () => ({ at: Date.now(), ok: true }));
    expect(row.status).toBe("ready");
    expect(row.detail).toContain("waiting to back up");
  });

  // A commit whose committer date is well outside the push window (here,
  // decades old) is not "the daemon just hasn't gotten to it yet". The
  // daemon is not doing what it said it would, so this stays an alarm.
  test("commits ahead of the ref, stale (older than the push window), no recorded failure: needs-you (RT-139)", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later", { committerDate: "2000-01-01T00:00:00Z" });
    const row = await homeBackupRow(repo, REAL_EXEC, NO_RECORD);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toContain("1 commit ");
    expect(row.detail).not.toContain("queued for backup");
  });

  // A committer date is whatever clock wrote it, so it can land in the
  // future (skew, or a hand-set GIT_COMMITTER_DATE). An upper bound alone
  // reads that as freshly queued and keeps saying so until the future
  // arrives, which is the one answer this row must never give about a
  // backup that is not happening.
  test("commits ahead of the ref, committer date in the future: needs-you, never queued (RT-139)", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later", { committerDate: new Date(Date.now() + 365 * 24 * 60 * 60_000).toISOString() });
    const row = await homeBackupRow(repo, REAL_EXEC, NO_RECORD);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toContain("1 commit ");
    expect(row.detail).not.toContain("queued for backup");
  });

  // RT-139: the window is read off rt.homeSnapshot.pushDelaySec, the same
  // key the daemon's own schedulePush() reads, so a user who raises the
  // delay does not recreate the false alarm this row exists to avoid.
  test("commits ahead of the ref, stale under the default window but fresh under a raised pushDelaySec setting: ready (RT-139)", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later", { committerDate: new Date(Date.now() - 5 * 60_000).toISOString() });
    setSetting("rt.homeSnapshot", { enabled: true, debounceSec: 20, pushDelaySec: 1800, janitorThresholdHours: 6, janitorIntervalMin: 30 }, "machine");
    try {
      const row = await homeBackupRow(repo, REAL_EXEC, NO_RECORD);
      expect(row.status).toBe("ready");
      expect(row.detail).toContain("waiting to back up");
    } finally {
      setSetting("rt.homeSnapshot", { enabled: true, debounceSec: 20, pushDelaySec: 60, janitorThresholdHours: 6, janitorIntervalMin: 30 }, "machine");
    }
  });

  test("pushed and nothing ahead, no daemon record: ready, and names the COMMIT — the ref tip's committer date is not a push time", async () => {
    const row = await homeBackupRow(await pushedRepo(), REAL_EXEC, NO_RECORD);
    expect(row.status).toBe("ready");
    expect(row.detail).toStartWith("Backed up, last commit ");
    expect(row.detail).not.toContain("pushed");
    expect(row.action).toBeNull();
  });

  test("pushed and nothing ahead, with a recorded successful push: says pushed, off the record's real timestamp", async () => {
    const row = await homeBackupRow(await pushedRepo(), REAL_EXEC, () => ({ at: Date.now() - 5 * 60_000, ok: true }));
    expect(row.status).toBe("ready");
    expect(row.detail).toBe("Backed up, last pushed 5m ago");
  });

  // RT-139: freshness is not the only guard here. A stale, genuinely unpushed
  // commit (outside the push window) must stay needs-you even when a record
  // wrongly claims success; the tracking ref, not the record, is the evidence.
  test("a record claiming a successful push never turns a stale needs-you row green: the tracking ref stays the only evidence", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later", { committerDate: "2000-01-01T00:00:00Z" });
    const row = await homeBackupRow(repo, REAL_EXEC, () => ({ at: Date.now(), ok: true }));
    expect(row.status).toBe("needs-you");
    expect(row.detail).toContain("1 commit ");
  });

  test("commits ahead with a recorded push failure: names why, which nothing else on the machine surfaces", async () => {
    const repo = await pushedRepo();
    await commit(repo, "later");
    const row = await homeBackupRow(repo, REAL_EXEC, () => ({
      at: Date.now(),
      ok: false,
      error: "remote: Permission to acme/home.git denied to matt.\nfatal: unable to access\n",
    }));
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("1 commit not pushed. The last push failed: remote: Permission to acme/home.git denied to matt.");
  });

  test("a repo with no remote never consults the record — local-only is a state, not a push failure", async () => {
    const row = await homeBackupRow(await localOnlyRepo(), REAL_EXEC, () => {
      throw new Error("readLastPush must not be reached on the local-only path");
    });
    expect(row.detail).toBe("Local only: this Mac holds the only copy of your settings");
  });

  test("unborn branch (remote attached before any commit ever landed): needs-you, never crashes on a missing ref", async () => {
    const repoDir = freshRepoDir("rt-health-backup-unborn-");
    await attachRemote(repoDir);
    const row = await homeBackupRow(repoDir);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("No commits yet, so nothing is versioned or backed up");
  });

  test("unborn branch, no remote: never claims settings are versioned on this machine when nothing is committed", async () => {
    const repoDir = freshRepoDir("rt-health-backup-unborn-local-");
    const row = await homeBackupRow(repoDir);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("No commits yet, so nothing is versioned or backed up");
  });

  test("a non-origin remote reads as local-only: every push and ref comparison downstream is origin-only", async () => {
    const repoDir = freshRepoDir("rt-health-backup-upstream-only-");
    await commit(repoDir, "seed");
    const otherDir = join(dirname(repoDir), "upstream.git");
    execFileSync("git", ["init", "--bare", "-q", otherDir]);
    execFileSync("git", ["remote", "add", "upstream", otherDir], { cwd: repoDir });

    const row = await homeBackupRow(repoDir);
    expect(row.detail).toBe("Local only: this Mac holds the only copy of your settings");
  });

  test("remote configured, nothing pushed: the remedy names the push, not just the remote add", async () => {
    const repo = await localOnlyRepo();
    await attachRemote(repo);
    const row = await homeBackupRow(repo);
    expect((row.action as { steps: string[] } | null)?.steps.join("\n")).toContain("push origin HEAD");
  });

  test("no home repo at this path yet: needs-you, never claims settings are versioned when there's nothing there", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "rt-health-backup-norepo-")));
    createdRoots.push(dir);
    const row = await homeBackupRow(dir);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("No home repo yet, so nothing is backed up");
    expect(row.action).toEqual({ type: "run", label: "Create home repo", verb: ["setup", "apply", "--only", "home.init"] });
  });

  test("rev-list check fails (timeout/corrupt store): needs-you, could-not-determine — never falls through to ready on evidence that never arrived", async () => {
    const repo = await pushedRepo();
    const realExec = createRealProbes().exec;
    const flakyExec: Probes["exec"] = async (argv, opts) => {
      if (argv[0] === "git" && argv[1] === "rev-list") return { code: 128, stdout: "", stderr: "fatal: bad object" };
      return realExec(argv, opts);
    };
    const row = await homeBackupRow(repo, flakyExec);
    expect(row.status).toBe("needs-you");
    expect(row.detail).toBe("Could not tell whether the remote is up to date");
  });

  test("rtHealthRows wires home.backup off p.home/.mattstack/user, not p.home/user — catches a dropped .mattstack segment", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-health-backup-wiring-")));
    createdRoots.push(root);
    const repoDir = join(root, ".mattstack", "user");
    initRepo(repoDir);
    await commit(repoDir, "seed");
    await attachRemote(repoDir);
    execFileSync("git", ["push", "-q", "origin", "HEAD"], { cwd: repoDir });

    const rows = await rtHealthRows(fakeProbes({ home: root, exec: createRealProbes().exec }), { ci: false });
    const r = rows.find((x) => x.id === "home.backup");
    expect(r).toBeDefined();
    // A path join that drops ".mattstack" (or joins nothing at all) points
    // at a directory that never exists, which reads as "needs-you" — only
    // the correct join lands on the real, pushed repo built above.
    expect(r?.status).toBe("ready");
    expect(r?.required).toBe(false);
  });
});

describe("oneTeamRow", () => {
  test("no team or one team: no row", () => {
    expect(oneTeamRow([])).toBeNull();
    expect(oneTeamRow(["acme"])).toBeNull();
  });

  test("two zones: a fault naming both and the fix, with steps to clear it", () => {
    const r = oneTeamRow(["globex", "acme"]);

    expect(r?.id).toBe("team.one-per-machine");
    expect(r?.status).toBe("needs-you");
    expect(r?.required).toBe(false);
    expect(r?.detail).toBe(
      `this machine has 2 team zones (acme, globex); ${brand.displayName} supports one team per machine today. Remove the extra zone, or wait for multi-team support.`,
    );
    expect(r?.action?.type).toBe("steps");
  });

  test("rtHealthRows carries the row when the machine has two zones", async () => {
    const teams = join("/home/two", ".mattstack", "orgs");
    const p = fakeProbes({
      home: "/home/two",
      dirs: { [teams]: ["acme", "globex"] },
      files: {
        [join(teams, "acme", "mattstack", "org", "settings.org.jsonc")]: "{}",
        [join(teams, "globex", "mattstack", "org", "settings.org.jsonc")]: "{}",
      },
    });

    const r = await pickRow(rtHealthRows(p, { ci: false }, () => undefined), "team.one-per-machine");

    expect(r.detail).toContain("acme, globex");
  });
});

describe("org.folder row", () => {
  const marker = (org: string) => JSON.stringify({ role: "org", org });

  test("ready when the one org's marker matches its folder and teams/ is empty", () => {
    const p = fakeProbes({
      home: "/h",
      files: { "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": marker("acme") },
      dirs: { "/h/.mattstack/orgs": ["acme"], "/h/.mattstack/teams": [] },
    });
    const r = orgFolderRow(p, ["acme"]);
    expect(r?.id).toBe(ORG_FOLDER_ROW_ID);
    expect(r?.status).toBe("ready");
  });

  test("an unmarked folder under teams/ is ignored", () => {
    const p = fakeProbes({
      home: "/h",
      files: { "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": marker("acme") },
      dirs: { "/h/.mattstack/orgs": ["acme"], "/h/.mattstack/teams": ["stray"], "/h/.mattstack/teams/stray": [] },
    });
    expect(orgFolderRow(p, ["acme"])?.status).toBe("ready");
  });

  test("needs-you when a marked clone still sits under teams/", () => {
    const p = fakeProbes({
      home: "/h",
      files: { "/h/.mattstack/teams/acme/mattstack/mattstack.jsonc": marker("acme") },
      dirs: { "/h/.mattstack/orgs": [], "/h/.mattstack/teams": ["acme"] },
    });
    const r = orgFolderRow(p, []);
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("has not moved yet");
    expect(r?.action).toMatchObject({ type: "steps", steps: ["Run: rt setup update --force"] });
  });

  test("error when a marker names a different org than its folder", () => {
    const p = fakeProbes({
      home: "/h",
      files: { "/h/.mattstack/orgs/widgets/mattstack/mattstack.jsonc": marker("acme") },
      dirs: { "/h/.mattstack/orgs": ["widgets"], "/h/.mattstack/teams": [] },
    });
    const r = orgFolderRow(p, ["widgets"]);
    expect(r?.status).toBe("error");
    expect(r?.detail).toContain("~/.mattstack/orgs/widgets");
    expect(r?.detail).toContain("~/.mattstack/orgs/acme");
    expect(r?.action).toMatchObject({ type: "steps", steps: ["Run: rt setup update --force"] });
  });

  test("a one-team-layout clone under orgs/ with a mismatched folder reads as error even though discoverOrgs misses it", () => {
    const p = fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/widgets/mattstack/mattstack.jsonc": JSON.stringify({ role: "team", org: "acme" }),
        "/h/.mattstack/orgs/widgets/.git/config": '[remote "origin"]\n\turl = https://gitlab.example.com/acme/org.git\n',
      },
      dirs: { "/h/.mattstack/orgs": ["widgets"], "/h/.mattstack/teams": [] },
    });
    const r = orgFolderRow(p, []);
    expect(r?.status).toBe("error");
    expect(r?.detail).toContain("widgets");
    expect(r?.detail).toContain("acme");
  });

  test("error lists every mismatched org with both paths", () => {
    const p = fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/widgets/mattstack/mattstack.jsonc": marker("acme"),
        "/h/.mattstack/orgs/gadgets/mattstack/mattstack.jsonc": marker("dev1"),
      },
      dirs: { "/h/.mattstack/orgs": ["widgets", "gadgets"], "/h/.mattstack/teams": [] },
    });
    const r = orgFolderRow(p, ["widgets", "gadgets"]);
    expect(r?.status).toBe("error");
    for (const path of ["~/.mattstack/orgs/widgets", "~/.mattstack/orgs/acme", "~/.mattstack/orgs/gadgets", "~/.mattstack/orgs/dev1"]) {
      expect(r?.detail).toContain(path);
    }
    expect(r?.action).toMatchObject({ type: "steps", steps: ["Run: rt setup update --force"] });
  });

  test("an old role: team marker with an org field under teams/ reads needs-you", () => {
    const p = fakeProbes({
      home: "/h",
      files: { "/h/.mattstack/teams/acme/mattstack/mattstack.jsonc": JSON.stringify({ role: "team", org: "acme" }) },
      dirs: { "/h/.mattstack/orgs": [], "/h/.mattstack/teams": ["acme"] },
    });
    expect(orgFolderRow(p, [])?.status).toBe("needs-you");
  });

  test.each([
    ["another role", JSON.stringify({ role: "member", org: "acme" })],
    ["no role", JSON.stringify({ org: "acme" })],
    ["an org that fails the slug rule", JSON.stringify({ role: "org", org: "Acme Org" })],
    ["a malformed marker", "{ role: org"],
  ])("a marker with %s under teams/ is ignored", (_label, text) => {
    const p = fakeProbes({
      home: "/h",
      files: { "/h/.mattstack/teams/acme/mattstack/mattstack.jsonc": text },
      dirs: { "/h/.mattstack/orgs": [], "/h/.mattstack/teams": ["acme"] },
    });
    expect(orgFolderRow(p, [])).toBeNull();
  });

  test("error when a renamed old copy under teams/ holds an org already under orgs/", () => {
    const p = fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": marker("acme"),
        "/h/.mattstack/teams/acme-old/mattstack/mattstack.jsonc": marker("acme"),
      },
      dirs: { "/h/.mattstack/orgs": ["acme"], "/h/.mattstack/teams": ["acme-old"] },
    });
    const r = orgFolderRow(p, ["acme"]);
    expect(r?.status).toBe("error");
    expect(r?.detail).toContain("~/.mattstack/teams/acme-old");
  });

  test("error when the same clone sits in both roots", () => {
    const p = fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": marker("acme"),
        "/h/.mattstack/teams/acme/mattstack/mattstack.jsonc": marker("acme"),
      },
      dirs: { "/h/.mattstack/orgs": ["acme"], "/h/.mattstack/teams": ["acme"] },
    });
    expect(orgFolderRow(p, ["acme"])?.status).toBe("error");
  });

  test("null on a Mac with no org and nothing under teams/", () => {
    const p = fakeProbes({ home: "/h", dirs: { "/h/.mattstack/orgs": [], "/h/.mattstack/teams": [] } });
    expect(orgFolderRow(p, [])).toBeNull();
  });

  test("rtHealthRows carries the row right after the one-team row", async () => {
    const orgs = join("/h", ".mattstack", "orgs");
    const p = fakeProbes({
      home: "/h",
      dirs: { [orgs]: ["acme", "widgets"] },
      files: {
        [join(orgs, "acme", "mattstack", "org", "settings.org.jsonc")]: "{}",
        [join(orgs, "widgets", "mattstack", "org", "settings.org.jsonc")]: "{}",
      },
    });
    const ids = (await rtHealthRows(p, { ci: false }, () => undefined)).map((r) => r.id);
    expect(ids.slice(-2)).toEqual(["team.one-per-machine", ORG_FOLDER_ROW_ID]);
  });
});

describe("teamSyncRow", () => {
  const now = () => 1_000_000;

  const inSync = { slug: "acme", lastPullAt: 900_000, lastPushError: null, conflicted: null };
  test("a hand edit this Mac may not push is named", async () => {
    const entry = { ...inSync, pullOnly: true, unownedDirty: ["mattstack/org/settings.org.jsonc"] };
    const r = await teamSyncRow(["acme"], async () => [entry as never], now, 300);
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toBe("acme: changed on this Mac but not yours to push: mattstack/org/settings.org.jsonc. Undo the change, or ask who owns it to make it");
  });
  test("the same edit is named as the reason a pull stopped", async () => {
    const entry = { ...inSync, pullOnly: true, lastPullSkipped: "error: Your local changes would be overwritten", unownedDirty: ["mattstack/org/settings.org.jsonc"] };
    const r = await teamSyncRow(["acme"], async () => [entry as never], now, 300);
    expect(r?.detail).toBe("acme: a pull stopped on a change that is not yours to push: mattstack/org/settings.org.jsonc. Undo the change, then pull again");
  });
  test("a marketplace held for a new pack's share asks for the publish that releases it", async () => {
    const entry = { ...inSync, heldBack: [".claude-plugin/marketplace.json"] };
    const r = await teamSyncRow(["acme"], async () => [entry as never], now, 300);
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toBe("acme: a new pack is not shared yet, so its marketplace entry stays on this Mac");
    expect(r?.action).toEqual({ type: "steps", label: "Show steps…", steps: ["Run: rt team publish --team acme"] });
  });
  test("a hold reads first, ahead of the push failure it causes", async () => {
    const entry = { ...inSync, heldBack: [".claude-plugin/marketplace.json"], lastPushError: "! [rejected] main -> main (fetch first)" };
    const r = await teamSyncRow(["acme"], async () => [entry as never], now, 300);
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toBe("acme: a new pack is not shared yet, so its marketplace entry stays on this Mac; acme: pushes are failing: ! [rejected] main -> main (fetch first)");
    expect(r?.action).toEqual({ type: "steps", label: "Show steps…", steps: ["Run: rt team publish --team acme"] });
  });
  test("an entry from a daemon that predates the field reads as nothing stray", async () => {
    expect((await teamSyncRow(["acme"], async () => [inSync as never], now, 300))?.status).toBe("ready");
  });
  test("no teams: no row", async () => {
    expect(await teamSyncRow([], async () => [], now, 300)).toBeNull();
  });

  test("daemon unreachable: missing", async () => {
    const r = await teamSyncRow(["acme"], async () => null, now, 300);
    expect(r?.status).toBe("missing");
    expect(r?.detail).toContain("daemon");
  });

  test("every clone pulled within the interval and nothing pending: ready", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPushError: null, conflicted: null } as never],
      now,
      300,
    );
    expect(r?.status).toBe("ready");
    expect(r?.required).toBe(false);
    expect(r?.kind).toBe("tool");
    expect(r?.recheck).toBe("on-activate");
  });

  test("a hand-edited pullIntervalSec cannot break staleness: an out-of-range or non-numeric value still reads a fresh clone as ready and a dead one as needs-you", async () => {
    const clone = (lastPullAt: number) => [{ slug: "acme", lastPullAt, lastPushError: null, conflicted: null } as never];
    for (const bad of [0, -5, Number.NaN, "abc" as unknown as number]) {
      expect((await teamSyncRow(["acme"], async () => clone(now() - 60_000), now, bad))?.status).toBe("ready");
      expect((await teamSyncRow(["acme"], async () => clone(now() - 86_400_000), now, bad))?.status).toBe("needs-you");
    }
  });

  test("a clone the daemon isn't watching is named directly", async () => {
    const r = await teamSyncRow(["acme"], async () => [], now, 300);
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("acme");
    expect(r?.detail).toContain("not watched");
  });

  // The supervisor drops every instance while the setting is off, so the
  // status list is empty for exactly the same reason a clone with no origin
  // would be. Reporting the setting is the only reading that is true.
  test("snapshots disabled by settings: ready, naming the setting, never accusing the clone of a missing origin", async () => {
    let statusReads = 0;
    const r = await teamSyncRow(
      ["acme"],
      async () => {
        statusReads++;
        return [];
      },
      now,
      300,
      false,
    );
    expect(r?.status).toBe("ready");
    expect(r?.detail).toContain("team sync is disabled in settings");
    expect(r?.detail).not.toContain("not watched");
    expect(r?.detail).not.toContain("origin");
    expect(statusReads).toBe(0);
  });

  test("snapshots enabled: an empty status list still reads as an unwatched clone", async () => {
    const r = await teamSyncRow(["acme"], async () => [], now, 300, true);
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("not watched");
  });

  test("a conflict names the clone and is needs-you", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPushError: null, conflicted: { at: 1, detail: "CONFLICT settings.team.jsonc" } } as never],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("acme");
    expect(r?.detail).toContain("rebase");
  });

  test("a held pack on one clone keeps another clone's conflict steps", async () => {
    const r = await teamSyncRow(
      ["acme", "beta"],
      async () => [
        { slug: "acme", lastPullAt: 900_000, lastPushError: null, conflicted: null, heldBack: ["marketplace.json"] } as never,
        { slug: "beta", repoDir: "/orgs/beta", lastPullAt: 900_000, lastPushError: null, conflicted: { at: 1, detail: "CONFLICT x" } } as never,
      ],
      now,
      300,
    );
    const steps = r?.action?.type === "steps" ? r.action.steps : [];
    expect(steps).toContain("Run: rt team publish --team acme");
    expect(steps).toContain("The beta clone is at /orgs/beta");
  });

  test("a pushing clone in conflict leads with reset and pull, and offers publish only for the member's own edit", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", repoDir: "/orgs/acme", lastPullAt: 900_000, lastPushError: null, conflicted: { at: 1, detail: "CONFLICT settings.team.jsonc" } } as never],
      now,
      300,
    );
    expect(r?.detail).not.toContain("rebase it and run rt team publish");
    expect(r?.detail).toContain("reset it to origin unless the commit ahead of origin is a team edit you meant to share");
    expect(r?.action).toEqual({
      type: "steps",
      label: "Show steps…",
      steps: [
        "The acme clone is at /orgs/acme",
        "If the commit ahead of origin is not a team edit you meant to share, reset the clone to origin, then run: rt team pull --team acme",
        "If it is your edit, rebase it onto origin, then run: rt team publish --team acme",
      ],
    });
  });

  test("a pull-only clone in conflict is told to reset or ask the owner, never to run rt team publish (it would refuse)", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        { slug: "acme", lastPullAt: 900_000, lastPushError: null, conflicted: { at: 1, detail: "CONFLICT settings.team.jsonc" }, pullOnly: true } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("acme");
    expect(r?.detail).not.toContain("rt team publish");
    expect(r?.detail).toContain("reset it to origin or ask an org admin");
  });

  test("a standing fetch error is needs-you even when the last successful pull was recent", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPullError: "remote: HTTP Basic: Access denied", lastPushError: null, conflicted: null } as never],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("fetches are failing");
  });

  test("an empty-string fetch error still trips needs-you (lastPullError != null, not truthiness)", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPullError: "", lastPushError: null, conflicted: null } as never],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("fetch failed");
  });

  test("an empty-string push error still trips needs-you (lastPushError != null, not truthiness): same redactCredentials(stderr) shape as the fetch error", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPushError: "", conflicted: null } as never],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("push failed");
  });

  // The row reads outcomes, not queue depth: a push the engine has scheduled
  // but not yet sent is the normal state seconds after any store edit.
  test("a push still pending, with nothing failing, is ready", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, pushPending: true, lastPushError: null, conflicted: null } as never],
      now,
      300,
    );
    expect(r?.status).toBe("ready");
  });

  test("a stale pull (older than two intervals) or a standing push error is needs-you", async () => {
    const stale = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 0, lastPushError: null, conflicted: null } as never],
      now,
      300,
    );
    expect(stale?.status).toBe("needs-you");
    expect(stale?.detail).toBe("Waiting for a first pull: acme");

    const failing = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPushError: "denied", conflicted: null } as never],
      now,
      300,
    );
    expect(failing?.status).toBe("needs-you");
    expect(failing?.detail).toContain("denied");
  });

  // verify re-reads on the marker, so a clone with a real problem beside the
  // fresh one must not be able to buy the whole checklist a settle budget.
  test("the first-pull marker is dropped as soon as any other problem shares the row", async () => {
    const r = await teamSyncRow(
      ["acme", "beta"],
      async () => [
        { slug: "acme", lastPullAt: 0, lastPushError: null, conflicted: null } as never,
        { slug: "beta", lastPullAt: 900_000, lastPushError: "denied", conflicted: null } as never,
      ],
      now,
      300,
    );
    expect(isTeamSyncFirstPullPending(r!.detail)).toBe(false);
    expect(r?.detail).toContain("acme: not pulled yet");
    expect(r?.detail).toContain("beta: pushes are failing: denied");
  });

  test("a pull skipped this tick is not a failure, but it is named in the ready detail without changing the status", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [{ slug: "acme", lastPullAt: 900_000, lastPushError: null, conflicted: null, lastPullSkipped: "dirty src/" } as never],
      now,
      300,
    );
    expect(r?.status).toBe("ready");
    expect(r?.detail).toContain("Last pull skipped: dirty src/");
  });

  test("a pull-only clone that is up to date is ready, and says why it never pushes", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        { slug: "acme", lastPullAt: 900_000, lastPushError: null, lastPullError: null, conflicted: null, lastPullSkipped: null, pullOnly: true } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("ready");
    expect(r?.detail).toContain("Pull-only");
  });

  test("a pull-only clone is never judged on push failures (it has no push to fail)", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        {
          slug: "acme",
          lastPullAt: 900_000,
          lastPushError: "some stale push error",
          lastPullError: null,
          conflicted: null,
          pullOnly: true,
          lastPullSkipped: null,
        } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("ready");
    expect(r?.detail).not.toContain("push failing");
  });

  test("a pull-only clone that is fetch-failing is needs-you, not silenced by the push-check skip", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        {
          slug: "acme",
          lastPullAt: 900_000,
          lastPushError: null,
          lastPullError: "remote: HTTP Basic: Access denied",
          conflicted: null,
          pullOnly: true,
          lastPullSkipped: null,
        } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("fetches are failing");
  });

  // The engine sets BOTH fields on a failed fetch: the stderr becomes lastPullError and is
  // returned as a skip, whose detail pullNow copies into lastPullSkipped. A fixture that sets
  // only lastPullError cannot catch the pull-only branch swallowing the diagnosis.
  test("a pull-only clone whose fetch failed reports the fetch error, not a refused fast-forward", async () => {
    const denied = "remote: HTTP Basic: Access denied";
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        {
          slug: "acme",
          lastPullAt: 900_000,
          lastPushError: null,
          lastPullError: denied,
          conflicted: null,
          pullOnly: true,
          lastPullSkipped: denied,
        } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("fetches are failing");
    expect(r?.detail).not.toContain("cannot fast-forward");
  });

  test("a pull-only clone that has never pulled is needs-you, not silenced by the push-check skip", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        { slug: "acme", lastPullAt: 0, lastPushError: null, lastPullError: null, conflicted: null, pullOnly: true, lastPullSkipped: null } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("acme");
  });

  test("a pull-only clone whose last pull is stale is needs-you, not silenced by the push-check skip", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        {
          slug: "acme",
          lastPullAt: now() - 86_400_000,
          lastPushError: null,
          lastPullError: null,
          conflicted: null,
          pullOnly: true,
          lastPullSkipped: null,
        } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("last pull");
  });

  test("a pull-only clone that cannot fast-forward is needs-you, and is never reset", async () => {
    const r = await teamSyncRow(
      ["acme"],
      async () => [
        {
          slug: "acme",
          lastPullAt: 900_000,
          lastPushError: null,
          lastPullError: null,
          conflicted: null,
          pullOnly: true,
          lastPullSkipped: "local changes would be overwritten by merge",
        } as never,
      ],
      now,
      300,
    );
    expect(r?.status).toBe("needs-you");
    expect(r?.detail).toContain("acme");
    expect(r?.detail).toContain("fast-forward");
  });
});

describe("rtHealthRows: team.sync wiring", () => {
  const SNAPSHOT_SETTINGS = { enabled: true, debounceSec: 20, pushDelaySec: 60, janitorThresholdHours: 6, janitorIntervalMin: 30, pullIntervalSec: 300 };

  test("no team cloned: no team.sync row, row order unchanged", async () => {
    const rows = await rtHealthRows(fakeProbes({ home: "/fake-home" }), { ci: false });
    expect(rows.find((r) => r.id === "team.sync")).toBeUndefined();
  });

  // buildGroup turns a throw out of rtHealthRows into a single group-error
  // row, so a settings read on a machine with nothing to sync would put
  // tool.rt, tool.daemon, tool.app and home.backup at the mercy of a
  // hand-edited rt.teamSnapshot.
  test("no team cloned: rt.teamSnapshot is never read", async () => {
    let reads = 0;
    const rows = await rtHealthRows(fakeProbes({ home: "/fake-home" }), { ci: false }, () => {
      reads++;
      throw new Error("rt.teamSnapshot must not be read when nothing is cloned");
    });
    expect(reads).toBe(0);
    expect(rows.map((r) => r.id)).toEqual(ROW_ORDER);
  });

  test("a cloned team: rt.teamSnapshot is read once, and its pullIntervalSec decides staleness", async () => {
    let reads = 0;
    const at = new Date("2026-01-01T00:00:00Z");
    const p = fakeProbes({
      home: "/fake-home",
      now: at,
      files: { "/fake-home/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}" },
      dirs: { "/fake-home/.mattstack/orgs": ["acme"] },
      daemon: async (cmd) => {
        if (cmd === "team:snapshot-status") return { ok: true, data: [{ slug: "acme", lastPullAt: at.getTime() - 300_000, lastPushError: null, conflicted: null }] };
        return null;
      },
    });
    const rows = await rtHealthRows(p, { ci: false }, () => {
      reads++;
      return { ...SNAPSHOT_SETTINGS, pullIntervalSec: 30 };
    });
    expect(reads).toBe(1);
    // 5 minutes since the last pull is well past two 30s intervals; it would
    // read ready against the 300s default.
    expect(rows.find((r) => r.id === "team.sync")?.status).toBe("needs-you");
  });

  test("rt.teamSnapshot.enabled=false: the row reports the setting instead of a permanent unwatched-clone verdict", async () => {
    const p = fakeProbes({
      home: "/fake-home",
      files: { "/fake-home/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}" },
      dirs: { "/fake-home/.mattstack/orgs": ["acme"] },
      daemon: async (cmd) => (cmd === "team:snapshot-status" ? { ok: true, data: [] } : null),
    });
    const rows = await rtHealthRows(p, { ci: false }, () => ({ ...SNAPSHOT_SETTINGS, enabled: false }));
    const r = rows.find((x) => x.id === "team.sync");
    expect(r?.status).toBe("ready");
    expect(r?.detail).toContain("team sync is disabled in settings");
  });

  test("a cloned team reads status through p.daemon and produces a team.sync row", async () => {
    const p = fakeProbes({
      home: "/fake-home",
      files: { "/fake-home/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}" },
      dirs: { "/fake-home/.mattstack/orgs": ["acme"] },
      daemon: async (cmd) => {
        if (cmd === "team:snapshot-status") return { ok: true, data: [{ slug: "acme", lastPullAt: Date.now(), lastPushError: null, conflicted: null }] };
        return null;
      },
    });
    const rows = await rtHealthRows(p, { ci: false });
    const r = rows.find((x) => x.id === "team.sync");
    expect(r).toBeDefined();
    expect(r?.status).toBe("ready");
  });

  test("daemon unreachable for the snapshot-status call: team.sync reads missing", async () => {
    const p = fakeProbes({
      home: "/fake-home",
      files: { "/fake-home/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}" },
      dirs: { "/fake-home/.mattstack/orgs": ["acme"] },
      daemon: async () => null,
    });
    const rows = await rtHealthRows(p, { ci: false });
    const r = rows.find((x) => x.id === "team.sync");
    expect(r?.status).toBe("missing");
  });
});

describe("orgLayoutRow", () => {
  const legacy = JSON.stringify({ role: "team", namespace: "widgets", org: "acme" });
  const converted = JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT });
  const status = (hold: { layout: number; reads: number } | { moved: string } | null) => async () => [{ slug: "acme", layoutHold: hold } as unknown as TeamSnapshotEntry];
  /** A clean clone on main with nothing unpushed, unless `git` answers otherwise. */
  const cleanOnMain = (argv: string[]) =>
    argv.includes("symbolic-ref") ? ok("main\n") : argv.includes("rev-list") ? ok("0\n") : ok("");
  const at = (marker: string, store: boolean, git: (argv: string[]) => ReturnType<typeof ok> = cleanOnMain) =>
    fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/acme/.git/config": "",
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": marker,
        ...(store ? { "/h/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}" } : {}),
      },
      dirs: { "/h/.mattstack/orgs": ["acme"] },
      exec: (argv) => git(argv),
    });

  test("null with no clone", async () => {
    expect(await orgLayoutRow(fakeProbes({ home: "/h" }), status(null))).toBeNull();
  });
  test("ready names the org and layout", async () => {
    const r = await orgLayoutRow(at(converted, true), status(null));
    expect(r).toMatchObject({ id: ORG_LAYOUT_ROW_ID, status: "ready", detail: `acme on layout ${ORG_LAYOUT}` });
  });
  test("a ready layout 3 clone says layout 3", async () => {
    const r = await orgLayoutRow(at(JSON.stringify({ role: "org", org: "acme", layout: 3 }), true), status(null));
    expect(r).toMatchObject({ status: "ready", detail: "acme on layout 3" });
  });
  test("a one-team clone is skipped with the waiting sentence and no action", async () => {
    const r = await orgLayoutRow(at(legacy, false), status(null));
    expect(r).toMatchObject({ status: "skipped", detail: "Your org has not moved to its new layout yet. rt finishes the move when it does." });
    expect(r?.action ?? null).toBeNull();
  });
  test("a clone above ORG_LAYOUT is needs-you with the update step", async () => {
    const r = await orgLayoutRow(at(JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT + 1 }), true), status(null));
    expect(r).toMatchObject({ status: "needs-you", detail: `Your org uses layout ${ORG_LAYOUT + 1} and this app reads up to ${ORG_LAYOUT}. Update the app.` });
    expect(r?.action).toMatchObject({ type: "steps", steps: [`Update ${brand.displayName} from its menu bar icon, then reopen Setup status`] });
  });
  test("a daemon hold reads needs-you even though the clone itself is ready", async () => {
    const r = await orgLayoutRow(at(converted, true), status({ layout: ORG_LAYOUT + 1, reads: ORG_LAYOUT }));
    expect(r).toMatchObject({ status: "needs-you", detail: `Your org uses layout ${ORG_LAYOUT + 1} and this app reads up to ${ORG_LAYOUT}. Update the app.` });
  });
  test("a moved hold is skipped with the moved sentence and no action", async () => {
    const r = await orgLayoutRow(at(JSON.stringify({ role: "org", org: "acme", layout: 3 }), true), status({ moved: "mattstack" }));
    expect(r).toMatchObject({ status: "skipped", detail: "Your org's data moved to the mattstack branch. rt switches this Mac over when your copy has no unsaved changes." });
    expect(r?.action ?? null).toBeNull();
  });
  test("a daemon that is not running does not hide a ready clone", async () => {
    const r = await orgLayoutRow(at(converted, true), async () => null);
    expect(r?.status).toBe("ready");
  });
  test("a moved hold on a dirty clone is needs-you naming the files, with the rt team pull remedy", async () => {
    const dirty = (argv: string[]) => (argv.includes("status") ? ok(" M mattstack/org/settings.org.jsonc\n") : cleanOnMain(argv));
    const r = await orgLayoutRow(at(JSON.stringify({ role: "org", org: "acme", layout: 3 }), true, dirty), status({ moved: "mattstack" }));
    expect(r).toMatchObject({ status: "needs-you", detail: "Your org's data moved to the mattstack branch. Your copy of the org has unsaved changes: mattstack/org/settings.org.jsonc" });
    expect(r?.action).toMatchObject({ type: "steps", steps: ["Save or discard those changes, then run rt team pull"] });
  });
  test("a moved hold with unpublished commits on the org's data stays calm: the move carries them", async () => {
    const ahead = (argv: string[]) => (argv.includes("rev-list") ? ok("abc\ndef\n") : argv.includes("diff-tree") ? ok("mattstack/org/settings.org.jsonc\n") : cleanOnMain(argv));
    const r = await orgLayoutRow(at(JSON.stringify({ role: "org", org: "acme", layout: 3 }), true, ahead), status({ moved: "mattstack" }));
    expect(r).toMatchObject({ status: "skipped", detail: "Your org's data moved to the mattstack branch. rt switches this Mac over when your copy has no unsaved changes." });
  });
  test("a moved hold with commits outside the org's data names an org admin, never rt team publish", async () => {
    const ahead = (argv: string[]) => (argv.includes("rev-list") ? ok("abc\n") : argv.includes("diff-tree") ? ok("apps/x/readme.md\n") : cleanOnMain(argv));
    const r = await orgLayoutRow(at(JSON.stringify({ role: "org", org: "acme", layout: 3 }), true, ahead), status({ moved: "mattstack" }));
    expect(r).toMatchObject({ status: "needs-you", detail: "Your org's data moved to the mattstack branch. rt could not carry 1 unpublished commit to the org's data branch, because it changes files outside the org's data" });
    expect(r?.action).toMatchObject({ type: "steps", steps: ["Ask an org admin to help move it"] });
  });
});

describe("orgSparseRow", () => {
  const STORE = JSON.stringify({
    "mattstack.org": { admins: ["dev1"] },
    "mattstack.roster": [{ username: "dev3", teams: ["widgets"] }],
  });
  const probes = (git: (argv: string[]) => ReturnType<typeof ok>) =>
    fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/acme/.git/config": "",
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }),
        "/h/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": STORE,
        "/h/.mattstack/rt/teams/acme.json": JSON.stringify({ forgeUsername: "dev3" }),
      },
      dirs: { "/h/.mattstack/orgs": ["acme"] },
      exec: (argv) => git(argv),
    });
  const checkedOut = "H mattstack/teams/gadgets/settings.team.jsonc\nH mattstack/teams/widgets/settings.team.jsonc\n";
  const git = (gadgets: "clean" | "dirty" | "ignored") => (argv: string[]) => {
    if (argv.includes("ls-files")) return ok(checkedOut);
    if (argv.includes("symbolic-ref")) return ok("main\n");
    if (argv.includes("status") && argv.includes("mattstack/teams/gadgets")) {
      return ok(gadgets === "dirty" ? " M mattstack/teams/gadgets/settings.team.jsonc\n!! mattstack/teams/gadgets/x.local\n" : gadgets === "ignored" ? "!! mattstack/teams/gadgets/x.local\n" : "");
    }
    return ok("");
  };

  test("null with no clone", async () => {
    expect(await orgSparseRow(fakeProbes({ home: "/h" }))).toBeNull();
  });
  test("ready when no team folder this Mac left holds changes", async () => {
    const r = await orgSparseRow(probes(git("clean")));
    expect(r).toMatchObject({ id: ORG_SPARSE_ROW_ID, status: "ready", required: false });
    expect(r?.finishGated ?? false).toBe(false);
  });
  test("needs-you naming a team this Mac left that still holds changes", async () => {
    const r = await orgSparseRow(probes(git("dirty")));
    expect(r).toMatchObject({
      status: "needs-you",
      detail: "You're no longer on gadgets, but your copy has changes there. Publish or discard them and rt removes the folder.",
    });
  });
  test("a team folder holding only ignored files asks to move or delete them, since publishing cannot clear them", async () => {
    const r = await orgSparseRow(probes(git("ignored")));
    expect(r).toMatchObject({
      status: "needs-you",
      detail: "You're no longer on gadgets, but your copy has files there rt would delete. Move or delete them and rt removes the folder.",
    });
  });
});

describe("orgUnpublishedPacksRow", () => {
  const NOW = new Date("2026-01-01T12:00:00Z");
  const sevenHoursAgo = Math.floor(NOW.getTime() / 1000) - 7 * 3600;
  const WIDGETS_REF = "refs/mattstack/janitor/mattstack/teams/widgets/plugin";
  const probes = (opts: { refs?: string; dirty?: Record<string, string>; refsCode?: number }) =>
    fakeProbes({
      home: "/h",
      now: NOW,
      files: {
        "/h/.mattstack/orgs/acme/.git/config": "",
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }),
        "/h/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}",
      },
      dirs: { "/h/.mattstack/orgs": ["acme"] },
      exec: (argv) => {
        if (argv.includes("for-each-ref")) return { code: opts.refsCode ?? 0, stdout: opts.refs ?? "", stderr: opts.refsCode ? "fatal: bad" : "" };
        if (argv.includes("status")) return ok(opts.dirty?.[argv.at(-1)!] ?? "");
        return ok("");
      },
    });
  const noDaemon = async () => null;
  const blocked = (packs: string[]) => async () => [{ slug: "acme", pullBlockedBy: packs } as TeamSnapshotEntry];

  test("null with no org clone", async () => {
    expect(await orgUnpublishedPacksRow(fakeProbes({ home: "/h" }), noDaemon)).toBeNull();
  });

  test("ready with no saved copies, never required or finish-gated", async () => {
    const r = await orgUnpublishedPacksRow(probes({}), noDaemon);
    expect(r).toMatchObject({ id: ORG_UNPUBLISHED_PACKS_ROW_ID, status: "ready", required: false, recheck: "on-activate" });
    expect(r?.finishGated ?? false).toBe(false);
  });

  test("ready when a saved zone is clean again, published or thrown away", async () => {
    const r = await orgUnpublishedPacksRow(probes({ refs: `${WIDGETS_REF} ${sevenHoursAgo}\n` }), noDaemon);
    expect(r).toMatchObject({ status: "ready" });
  });

  test("needs-you naming the pack, how long it has waited, and the publish or discard steps", async () => {
    const r = await orgUnpublishedPacksRow(probes({
      refs: `${WIDGETS_REF} ${sevenHoursAgo}\n`,
      dirty: { "mattstack/teams/widgets/plugin/": " M mattstack/teams/widgets/plugin/SKILL.md\0" },
    }), noDaemon);
    expect(r).toMatchObject({
      status: "needs-you",
      detail: "The widgets pack has unpublished changes from 7 hours ago. rt saved a copy on this Mac and published nothing.",
      action: { type: "steps", steps: ["Publish widgets: rt skills sync --pack widgets --commit-pending", "Or throw away the widgets changes: rt skills discard --pack widgets"] },
    });
  });

  test("a folder of base packs names each pack that holds a change, with a hand commit to publish it and a one-at-a-time note", async () => {
    const r = await orgUnpublishedPacksRow(probes({
      refs: `refs/mattstack/janitor/mattstack/org/packs ${sevenHoursAgo}\n`,
      dirty: { "mattstack/org/packs/": "?? mattstack/org/packs/base/a.md\0 M mattstack/org/packs/core/b.md\0" },
    }), noDaemon);
    expect(r?.detail).toBe("The base pack has unpublished changes from 7 hours ago. The core pack has unpublished changes from 7 hours ago. rt saved a copy on this Mac and published nothing.");
    const steps = (r?.action as { steps: string[] }).steps;
    expect(steps[0]).toBe("Publish base: commit its folder by hand in your copy of the org, and rt pushes the commit");
    expect(steps.some((s) => s.includes("rt skills sync --pack base"))).toBe(false);
    expect(steps.at(-1)).toContain("one pack before the next");
  });

  test("a pack holding back the pull is named even before rt saved a copy", async () => {
    const r = await orgUnpublishedPacksRow(probes({}), blocked(["widgets"]));
    expect(r).toMatchObject({
      status: "needs-you",
      detail: "The widgets pack has unpublished changes. Your copy of the org is not taking updates until the widgets pack is published or thrown away.",
    });
  });

  test("error when the saved copies cannot be read", async () => {
    expect(await orgUnpublishedPacksRow(probes({ refsCode: 128 }), noDaemon)).toMatchObject({ status: "error" });
  });
});

describe("orgBranchRow", () => {
  const ADMIN_STORE = JSON.stringify({ "mattstack.org": { admins: ["dev1"] } });
  const probes = (branch: string | null, marker: Record<string, unknown>, local: Record<string, unknown> = { forgeUsername: "dev1" }, opts: { store?: string; home?: string } = {}) => {
    const home = opts.home ?? "/h";
    return fakeProbes({
      home,
      files: {
        [`${home}/.mattstack/orgs/acme/.git/config`]: "",
        [`${home}/.mattstack/orgs/acme/mattstack/mattstack.jsonc`]: JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT, ...marker }),
        [`${home}/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc`]: opts.store ?? ADMIN_STORE,
        [`${home}/.mattstack/rt/teams/acme.json`]: JSON.stringify(local),
      },
      dirs: { [`${home}/.mattstack/orgs`]: ["acme"] },
      exec: (argv) => (argv.includes("symbolic-ref") ? (branch === null ? { code: 1, stdout: "", stderr: "" } : ok(`${branch}\n`)) : ok("")),
    });
  };

  test("null with no clone", async () => {
    expect(await orgBranchRow(fakeProbes({ home: "/h" }))).toBeNull();
  });
  test("ready on the data branch, and never required or finish-gated", async () => {
    const r = await orgBranchRow(probes("mattstack", { dataBranch: "mattstack" }));
    expect(r).toMatchObject({ id: ORG_BRANCH_ROW_ID, status: "ready", required: false });
    expect(r?.finishGated ?? false).toBe(false);
  });
  test("ready on a trial branch this Mac chose", async () => {
    const r = await orgBranchRow(probes("try", { dataBranch: "mattstack" }, { trialBranch: "try" }));
    expect(r).toMatchObject({ status: "ready" });
  });
  test("ready on a trial whose marker names itself, and the way back names the recorded data branch", async () => {
    expect(await orgBranchRow(probes("try", { dataBranch: "try" }, { forgeUsername: "dev1", trialBranch: "try", dataBranch: "mattstack" }))).toMatchObject({ status: "ready" });
    const off = await orgBranchRow(probes("scratch", { dataBranch: "try" }, { forgeUsername: "dev1", trialBranch: "try", dataBranch: "mattstack" }));
    expect(off?.action).toMatchObject({ type: "steps", steps: ["rt team branch use mattstack"] });
  });
  test("needs-you on any other branch, naming it and the way back", async () => {
    const r = await orgBranchRow(probes("scratch", { dataBranch: "mattstack" }));
    expect(r).toMatchObject({ status: "needs-you", detail: "Auto-commit is paused: your copy of the org is on scratch." });
    expect(r?.action).toMatchObject({ type: "steps", steps: ["rt team branch use mattstack"] });
  });
  test("needs-you on a detached HEAD", async () => {
    const r = await orgBranchRow(probes(null, { dataBranch: "mattstack" }));
    expect(r).toMatchObject({ status: "needs-you", detail: "Auto-commit is paused: your copy of the org has no branch checked out." });
    expect(r?.action).toMatchObject({ type: "steps", steps: ["rt team branch use mattstack"] });
  });
  test("a pre-layout-4 clone on main is ready", async () => {
    expect(await orgBranchRow(probes("main", { layout: 3 }))).toMatchObject({ status: "ready" });
  });
  test("a member, who cannot run rt team branch use, is given the git switch back to the data branch", async () => {
    const member = JSON.stringify({ "mattstack.org": { admins: ["dev9"] } });
    const r = await orgBranchRow(probes("scratch", { dataBranch: "mattstack" }, { forgeUsername: "dev1" }, { store: member }));
    expect(r?.action).toMatchObject({ type: "steps", steps: ["git -C /h/.mattstack/orgs/acme switch mattstack"] });
    const spaced = await orgBranchRow(probes("scratch", { dataBranch: "mattstack" }, { forgeUsername: "dev1" }, { store: member, home: "/Users/dev one" }));
    expect(spaced?.action).toMatchObject({ type: "steps", steps: ["git -C '/Users/dev one/.mattstack/orgs/acme' switch mattstack"] });
  });
  test("an org owner keeps rt team branch use", async () => {
    const owner = JSON.stringify({ "mattstack.org": { owners: ["dev1"] } });
    const r = await orgBranchRow(probes("scratch", { dataBranch: "mattstack" }, { forgeUsername: "dev1" }, { store: owner }));
    expect(r?.action).toMatchObject({ type: "steps", steps: ["rt team branch use mattstack"] });
  });

  /** A copy someone switched to main: the pointer is all it holds, so no org store and no role. */
  const onMain = (pointerAt: string, local: Record<string, unknown> = { forgeUsername: "dev1" }) => fakeProbes({
    home: "/h",
    files: {
      "/h/.mattstack/orgs/acme/.git/config": "",
      [`/h/.mattstack/orgs/acme/${pointerAt}`]: `// header\n${JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT, dataBranch: "mattstack" })}`,
      "/h/.mattstack/rt/teams/acme.json": JSON.stringify(local),
    },
    dirs: { "/h/.mattstack/orgs": ["acme"] },
    exec: (argv) => (argv.includes("symbolic-ref") ? ok("main\n") : ok("")),
  });
  test("a copy switched to main holding only the root pointer is told to switch to the data branch", async () => {
    const r = await orgBranchRow(onMain(".mattstack.jsonc"));
    expect(r).toMatchObject({ status: "needs-you", detail: "Auto-commit is paused: your copy of the org is on main." });
    expect(r?.action).toMatchObject({ type: "steps", steps: ["git -C /h/.mattstack/orgs/acme switch mattstack"] });
  });
  test("a copy switched to main holding only the old folder pointer is told the same", async () => {
    const r = await orgBranchRow(onMain("mattstack/mattstack.jsonc"));
    expect(r?.action).toMatchObject({ type: "steps", steps: ["git -C /h/.mattstack/orgs/acme switch mattstack"] });
  });
  test("the fix names the data branch the team record holds before the pointer's", async () => {
    const r = await orgBranchRow(onMain(".mattstack.jsonc", { forgeUsername: "dev1", dataBranch: "orgdata" }));
    expect(r?.action).toMatchObject({ type: "steps", steps: ["git -C /h/.mattstack/orgs/acme switch orgdata"] });
  });
});

describe("org.data-branch and org.main", () => {
  const store = (admins: string[]) => JSON.stringify({ "mattstack.org": { admins } });
  const probes = (admins = ["dev1"]) => fakeProbes({
    home: "/h",
    files: {
      "/h/.mattstack/orgs/acme/.git/config": "",
      "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT, dataBranch: "mattstack" }),
      "/h/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": store(admins),
      "/h/.mattstack/rt/teams/acme.json": JSON.stringify({ forgeUsername: "dev1" }),
    },
    dirs: { "/h/.mattstack/orgs": ["acme"] },
  });

  test("ready while the forge has the data branch", async () => {
    expect(await orgDataBranchRow(probes(), async () => ({ kind: "present", branch: "mattstack", sha: "a".repeat(40) }))).toMatchObject({ id: ORG_DATA_BRANCH_ROW_ID, status: "ready", detail: "The mattstack branch is on the forge", required: false });
  });
  test("a branch gone from the forge is needs-you on every Mac: an admin gets the restore verb, a member asks for it", async () => {
    const gone = async () => ({ kind: "gone" as const, branch: "mattstack", local: "a".repeat(40) });
    const admin = await orgDataBranchRow(probes(), gone);
    expect(admin).toMatchObject({ status: "needs-you", detail: "The org's data branch is gone from the forge, and your copy still has it." });
    expect(admin?.action).toMatchObject({ type: "steps", steps: ["rt team restore-data-branch"] });
    const member = await orgDataBranchRow(probes(["dev9"]), gone);
    expect(member).toMatchObject({ status: "needs-you", detail: "The org's data branch is gone from the forge, and your copy still has it." });
    expect(member?.action).toMatchObject({ steps: ["Ask an org admin to run rt team restore-data-branch"] });
  });
  test("a forge rt cannot reach is a calm skipped row, and an org with no data branch has no row", async () => {
    expect(await orgDataBranchRow(probes(), async () => ({ kind: "unknown", branch: "mattstack", log: "x" }))).toMatchObject({ status: "skipped" });
    expect(await orgDataBranchRow(probes(), async () => null)).toBeNull();
  });

  test("org files merged onto main turn the merge row needs-you with the revert step", async () => {
    const r = await orgMainRow(probes(), async () => ({ kind: "merged", files: ["mattstack/org/settings.org.jsonc"] }));
    expect(r).toMatchObject({ id: ORG_MAIN_ROW_ID, status: "needs-you", detail: "Org data was merged into main. Revert that commit. main now holds mattstack/org/settings.org.jsonc." });
    expect((r?.action as { steps: string[] }).steps.some((s) => s.includes("git revert -m 1"))).toBe(true);
  });
  test("a main holding only the pointer reads ready", async () => {
    expect(await orgMainRow(probes(), async () => ({ kind: "clean" }))).toMatchObject({ status: "ready", detail: "main holds only the org's pointer" });
  });
  test("the merge row shows only on an admin's Mac", async () => {
    let asked = false;
    expect(await orgMainRow(probes(["dev9"]), async () => { asked = true; return { kind: "clean" }; })).toBeNull();
    expect(asked).toBe(false);
  });
});

describe("team.sync for a clone waiting on its layout", () => {
  const waiting = (entry: Record<string, unknown>) => {
    const calls: string[] = [];
    const p = fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/acme/.git/config": "",
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": JSON.stringify({ role: "team", namespace: "widgets", org: "acme" }),
      },
      dirs: { "/h/.mattstack/orgs": ["acme"] },
      daemon: async (cmd) => {
        calls.push(cmd);
        return { ok: true, data: [{ slug: "acme", enabled: true, pullOnly: true, unownedDirty: [], conflicted: null, lastPullError: null, lastPushError: null, lastPullAt: 1_000_000, lastPullSkipped: null, layoutHold: null, ...entry }] } as never;
      },
    });
    return { p, calls };
  };
  const build = (p: ReturnType<typeof fakeProbes>) => rtHealthRows({ ...p, now: () => new Date(1_000_000) }, { ci: false }, () => ({ enabled: true, pullIntervalSec: 300 }) as never);

  test("a failing fetch draws team.sync with that error", async () => {
    const { p } = waiting({ lastPullError: "fatal: Authentication failed" });
    const r = (await build(p)).find((row) => row.id === "team.sync");
    expect(r).toMatchObject({ status: "needs-you", detail: "acme: fetches are failing: fatal: Authentication failed" });
  });
  test("a clean entry draws team.sync calm", async () => {
    const { p } = waiting({});
    const r = (await build(p)).find((row) => row.id === "team.sync");
    expect(r).toMatchObject({ status: "ready", detail: "1 clone in sync. Pull-only, never pushes: acme" });
  });
  test("the daemon status is read once per build", async () => {
    const { p, calls } = waiting({});
    const rows = await build(p);
    expect(rows.find((row) => row.id === "org.layout")?.status).toBe("skipped");
    expect(calls.filter((c) => c === "team:snapshot-status").length).toBe(1);
  });
});

describe("held layout and row position", () => {
  const entry = (extra: Record<string, unknown>) => ({ slug: "widgets", enabled: true, pullOnly: true, unownedDirty: [], conflicted: null, lastPullError: null, lastPushError: null, lastPullAt: 1000, ...extra }) as unknown as TeamSnapshotEntry;
  test("team.sync does not call a held pull-only clone stuck or tell it to reset", async () => {
    const sentence = `Your org uses layout ${ORG_LAYOUT + 1} and this app reads up to ${ORG_LAYOUT}. Update the app.`;
    const r = await teamSyncRow(["widgets"], async () => [entry({ lastPullSkipped: sentence, layoutHold: { layout: ORG_LAYOUT + 1, reads: ORG_LAYOUT } })], () => 1000, 300, true);
    expect(r?.detail).not.toContain("reset it to origin");
    expect(r?.detail).not.toContain("cannot fast-forward");
    expect(r?.status).toBe("ready");
  });
  test("team.sync does not report a moved hold as a skipped pull", async () => {
    const sentence = "Your org's data moved to the mattstack branch. rt switches this Mac over when your copy has no unsaved changes.";
    const r = await teamSyncRow(["widgets"], async () => [entry({ pullOnly: false, lastPullSkipped: sentence, layoutHold: { moved: "mattstack" } })], () => 1000, 300, true);
    expect(r?.status).toBe("ready");
    expect(r?.detail).not.toContain("Last pull skipped");
  });
  test("org.layout sits right after org.folder", async () => {
    const p = fakeProbes({
      home: "/h",
      files: {
        "/h/.mattstack/orgs/acme/.git/config": "",
        "/h/.mattstack/orgs/acme/mattstack/mattstack.jsonc": JSON.stringify({ role: "org", org: "acme", layout: ORG_LAYOUT }),
        "/h/.mattstack/orgs/acme/mattstack/org/settings.org.jsonc": "{}",
      },
      dirs: { "/h/.mattstack/orgs": ["acme"] },
    });
    const ids = (await rtHealthRows(p, { ci: false }, () => ({ enabled: false }) as never)).map((r) => r.id);
    expect(ids.indexOf("org.layout")).toBe(ids.indexOf("org.folder") + 1);
    expect(ids.indexOf("org.sparse")).toBe(ids.indexOf("org.layout") + 1);
    expect(ids.indexOf("org.branch")).toBe(ids.indexOf("org.sparse") + 1);
    expect(ids.indexOf("org.unpublished-packs")).toBe(ids.indexOf("org.branch") + 1);
    expect(ids.indexOf("org.folder")).toBeGreaterThan(-1);
  });
});
