import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";
import { __test__ as bundleLayoutTest } from "../../bundle-layout.ts";
import { linkPath } from "../../deps/links.ts";
import { __resetCapturedFlavor, captureProcessFlavor } from "../../flavor.ts";
import {
  MARKER,
  ZSHENV_MARKER,
  detectShell,
  installShellIntegration,
  installZshenvPrecedence,
  shellRcPath,
} from "../../shell-integration.ts";
import type { SecretsSeams } from "../../secrets/store.ts";
import type { RelayClient } from "../../team/relay-client.ts";
import type { ApplyContext } from "../apply.ts";
import { awaitNeed, SERVICE_PLISTS } from "../need.ts";
import { PORTLESS_LAUNCHD_PLIST } from "../steps/services.ts";
import { isSetupFinished, readSetupState, updateSetupState } from "../state.ts";
import { fakeProbes, fakeTray, ok } from "./fakes.ts";
import type { Probes } from "../probes.ts";
import { computeUninstallActions, runUninstall, RT_CONTEXT_EXTENSION_ID, SKILL_BLOCKS_EXTENSION_ID, type UninstallAction, type UninstallSeams } from "../uninstall.ts";
import type { ApplyEvent } from "../contract.ts";
import { claudeRulesDir } from "../../claude-rules/paths.ts";
import { fixtureBrand } from "../../../packages/brand/test/fixture.ts";
import { brand } from "../../../packages/brand/src/index.ts";

// ─── shared fakes (mirrors steps-b/c.test.ts's trivial no-ops) ─────────────

const fakeSecrets: SecretsSeams = {
  ageKeySeam: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
  execSeam: {
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    fileExists: () => false,
    statFile: () => null,
    readFile: () => "",
    writeFile: () => {},
    ensureDir: () => {},
    chmod: () => {},
    fsyncAndRename: () => {},
    removeFile: () => {},
  },
};

const fakeRelay: RelayClient = {
  create: async () => ({ id: "", creatorSecret: "" }),
  fetch: async () => "gone",
  redeem: async () => "already",
  reply: async () => {},
  readReply: async () => "none",
  delete: async () => {},
};

function makeCtx(p: Probes, overrides: Partial<ApplyContext> = {}): { ctx: ApplyContext; logs: { id: string; line: string }[]; events: ApplyEvent[] } {
  const logs: { id: string; line: string }[] = [];
  const events: ApplyEvent[] = [];
  const ctx: ApplyContext = {
    p,
    emit: (ev) => events.push(ev),
    log(id, line) {
      logs.push({ id, line });
    },
    intent: null,
    team: { slug: "", name: "", mode: "none" },
    snapshot: null,
    reqs: [],
    nonInteractive: false,
    teamOfOne: false,
    appPath: null,
    ci: false,
    secrets: fakeSecrets,
    teamSecrets: () => fakeSecrets,
    relay: fakeRelay,
    secretPresence: { has: async () => null },
    redact: () => {},
    async need() {
      return "no-app";
    },
    ...overrides,
  };
  return { ctx, logs, events };
}

/** Routes ctx.need through a real `awaitNeed` over `fakeTray`, mirroring steps-b.test.ts's own helper. */
function needViaTray(routes: Record<string, (body?: unknown) => { status: number; json: unknown }>): ApplyContext["need"] {
  return async (id) => awaitNeed(fakeTray(routes), id, { timeoutMs: 30, pollMs: 1 });
}

const APP_BUNDLE_ROOT = "/Applications/mattstack.app";

/** A no-editors seam by default — every test that cares about extension.uninstall overrides it explicitly. */
const noEditorSeams: UninstallSeams = { detectEditors: () => [] };

describe("rt uninstall", () => {
  // resolveTool/appBundlePath/processFlavor all fall through to real fs/env
  // regardless of the Probes seam (same posture as steps-b/c.test.ts) — a
  // real per-test temp HOME, never the real machine's.
  const origHome = process.env.HOME;
  const origShell = process.env.SHELL;
  let home: string;

  beforeEach(() => {
    bundleLayoutTest.resetBundleLayoutMemo();
    home = realpathSync(mkdtempSync(join(tmpdir(), "rt-uninstall-home-")));
    process.env.HOME = home;
    // shell.remove finds the rc file from SHELL; an earlier file in the same run may have left it unrecognised.
    process.env.SHELL = "/bin/zsh";
  });

  afterEach(() => {
    process.env.HOME = origHome;
    if (origShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = origShell;
    rmSync(home, { recursive: true, force: true });
    bundleLayoutTest.resetBundleLayoutMemo();
  });

  /** A tool resolvable via a fake PATH entry (never the real bundle dance — deck/claude only need to be "resolvable", not "bundled", for uninstall). */
  function pathTool(name: string): { env: Record<string, string>; files: Record<string, string> } {
    return { env: { PATH: "/fake/bin" }, files: { [`/fake/bin/${name}`]: `${name}-binary` } };
  }

  function bareProbes(overrides: Partial<Parameters<typeof fakeProbes>[0]> = {}): ReturnType<typeof fakeProbes> {
    return fakeProbes({ home, ...overrides });
  }

  // ─── computeUninstallActions ────────────────────────────────────────────

  describe("computeUninstallActions", () => {
    test("a from-scratch machine: only services.unregister — nothing else to remove", () => {
      const actions = computeUninstallActions(bareProbes(), { keepData: true }, noEditorSeams);
      expect(actions.map((a) => a.id)).toEqual(["services.unregister"]);
      expect(actions[0]).toEqual({ id: "services.unregister", title: "Stop and remove the rt daemon and deck services", kind: "app" });
    });

    test("a fully-installed machine, keepData true: every id except data, in contract order", () => {
      const dir = join(home, ".local", "bin");
      const p = bareProbes({
        ...pathTool("deck"),
        files: { ...pathTool("deck").files, [PORTLESS_LAUNCHD_PLIST]: "<plist/>" },
        links: { [join(dir, "gitq")]: `${APP_BUNDLE_ROOT}/Contents/Helpers/gitq` },
        dirs: { [dir]: ["gitq"], [APP_BUNDLE_ROOT]: [] },
      });
      installShellIntegration();
      updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor"], plugins: ["mattstack@mattstack"], marketplaces: ["https://x/market"] }));

      const actions = computeUninstallActions(p, { keepData: true }, noEditorSeams);
      expect(actions.map((a) => a.id)).toEqual([
        "deck.managed-remove",
        "services.unregister",
        "proxy.remove",
        "path.unlink",
        "shell.remove",
        "extension.uninstall",
        "plugins.uninstall",
        "app.trash",
      ]);
    });

    test("--delete-data (keepData:false): data appears right before app.trash", () => {
      const p = bareProbes({ dirs: { [APP_BUNDLE_ROOT]: [] } });
      const actions = computeUninstallActions(p, { keepData: false }, noEditorSeams);
      expect(actions.map((a) => a.id)).toEqual(["services.unregister", "data", "app.trash"]);
    });

    test("deck.managed-remove: gated on deck being resolvable at all, not just bundled", () => {
      const withoutDeck = computeUninstallActions(bareProbes(), { keepData: true }, noEditorSeams);
      expect(withoutDeck.some((a) => a.id === "deck.managed-remove")).toBe(false);

      const withDeck = computeUninstallActions(bareProbes(pathTool("deck")), { keepData: true }, noEditorSeams);
      expect(withDeck.some((a) => a.id === "deck.managed-remove")).toBe(true);
    });

    test("deck.managed-remove runs before services.unregister, which stops deck itself", () => {
      const ids = computeUninstallActions(bareProbes(pathTool("deck")), { keepData: true }, noEditorSeams).map((a) => a.id);
      expect(ids.indexOf("deck.managed-remove")).toBe(0);
      expect(ids.indexOf("services.unregister")).toBe(1);
    });

    test("proxy.remove: gated on the portless LaunchDaemon plist existing", () => {
      const p = bareProbes({ files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>" } });
      const actions = computeUninstallActions(p, { keepData: true }, noEditorSeams);
      expect(actions.some((a) => a.id === "proxy.remove")).toBe(true);
      expect(actions.find((a) => a.id === "proxy.remove")).toEqual({ id: "proxy.remove", title: "Remove the local HTTPS proxy (admin prompt)", kind: "privileged" });
    });

    test("path.unlink: gated on at least one our-link existing in ~/.local/bin — a foreign file there doesn't count", () => {
      const dir = join(home, ".local", "bin");
      const foreignOnly = bareProbes({ links: { [join(dir, "rt")]: "/usr/local/bin/some-other-rt" }, dirs: { [dir]: ["rt"] } });
      expect(computeUninstallActions(foreignOnly, { keepData: true }, noEditorSeams).some((a) => a.id === "path.unlink")).toBe(false);

      const ourLink = bareProbes({ links: { [join(dir, "gitq")]: `${APP_BUNDLE_ROOT}/Contents/Helpers/gitq` }, dirs: { [dir]: ["gitq"] } });
      expect(computeUninstallActions(ourLink, { keepData: true }, noEditorSeams).some((a) => a.id === "path.unlink")).toBe(true);
    });

    test("shell.remove: gated on the rc file actually carrying the marker", () => {
      const p = bareProbes();
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "shell.remove")).toBe(false);

      installShellIntegration();
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "shell.remove")).toBe(true);
    });

    test("extension.uninstall: gated on setup-state OR a live detectEditors() seam result", () => {
      const p = bareProbes();
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "extension.uninstall")).toBe(false);

      updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor"] }));
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "extension.uninstall")).toBe(true);

      const freshP = bareProbes();
      const seams: UninstallSeams = { detectEditors: () => [{ name: "Cursor", cliPath: "/x/cli", appPath: "/x" }] };
      expect(computeUninstallActions(freshP, { keepData: true }, seams).some((a) => a.id === "extension.uninstall")).toBe(true);
    });

    test("plugins.uninstall: gated on setup-state recording plugins or marketplaces", () => {
      const p = bareProbes();
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "plugins.uninstall")).toBe(false);

      updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "plugins.uninstall")).toBe(true);
    });

    test("plugins.uninstall: a generated team marketplace folder alone gates it", () => {
      const p = bareProbes({ dirs: { [join(home, ".mattstack", "rt", "marketplaces")]: ["acme"] } });
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "plugins.uninstall")).toBe(true);
    });

    test("app.trash: gated on appBundlePath resolving", () => {
      expect(computeUninstallActions(bareProbes(), { keepData: true }, noEditorSeams).some((a) => a.id === "app.trash")).toBe(false);
      const p = bareProbes({ dirs: { [APP_BUNDLE_ROOT]: [] } });
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "app.trash")).toBe(true);
    });
  });

  // ─── runUninstall: NDJSON shape + stayed ────────────────────────────────

  describe("runUninstall — NDJSON shape and stayed", () => {
    test("emits plan/step/step/.../done, one 'running' then one terminal event per action", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      const { ctx, events } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      const result = await runUninstall(ctx, actions);
      expect(result.ok).toBe(true);
      expect(events.map((e) => e.event)).toEqual(["plan", "step", "step", "done"]);
      expect((events[1] as { state: string }).state).toBe("running");
      expect((events[2] as { state: string }).state).toBe("done");
    });

    test("stayed includes \"~/.mattstack (kept)\" whenever the data action isn't in the run", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      const result = await runUninstall(ctx, actions);
      expect(result.stayed).toContain("~/.mattstack (kept)");
    });

    test("stayed omits the kept note when data IS in the run", async () => {
      const actions: UninstallAction[] = [{ id: "data", title: "x", kind: "rt" }];
      const p = bareProbes(); // the data dir doesn't exist -> skipped, not failed
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, actions);
      expect(result.stayed).not.toContain("~/.mattstack (kept)");
    });

    test("a run that keeps the data takes Finish off the record, so a reinstalled app opens setup again", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      updateSetupState(p, (s) => ({ ...s, finishedAt: "2026-09-30T00:00:00.000Z", lastApplyOk: true, lastUpdate: { version: "2.15.0", at: "x" }, links: ["rt"] }));
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      const result = await runUninstall(ctx, actions);

      expect(result.ok).toBe(true);
      const state = readSetupState(p);
      expect(isSetupFinished(state)).toBe(false);
      expect(state.lastApplyOk).toBeUndefined();
      expect(state.lastUpdate).toBeUndefined();
      expect(state.links).toEqual(["rt"]);
    });

    test("a run that keeps the data takes the Install stamp off the record, so the reinstalled app's rows wait for Install again", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      updateSetupState(p, (s) => ({ ...s, installRanAt: "2026-10-29T10:00:00.000Z" }));
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      await runUninstall(ctx, actions);

      expect(readSetupState(p).installRanAt).toBeUndefined();
    });

    test("a run that keeps the data takes the Flock stamp off the record, so a reinstalled app installs Flock again", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      updateSetupState(p, (s) => ({ ...s, flockInstalledAt: "2026-11-01T00:00:00.000Z" }));
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      await runUninstall(ctx, actions);

      expect(readSetupState(p).flockInstalledAt).toBeUndefined();
    });

    test("a run that keeps the data takes the last run off the record, so a reinstalled app's form never finishes on it", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      updateSetupState(p, (s) => ({ ...s, run: { startedAt: "2026-10-29T10:00:00.000Z", done: ["home.init", "verify"], endedAt: "2026-10-29T10:10:00.000Z", ok: true } }));
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      await runUninstall(ctx, actions);

      expect(readSetupState(p).run).toBeUndefined();
    });

    test("a legacy Mac with only daemon.json comes out of a kept-data run unfinished", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes({ files: { [join(home, ".mattstack", "rt", "daemon.json")]: "{}" } });
      expect(isSetupFinished(readSetupState(p))).toBe(true);
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      await runUninstall(ctx, actions);

      expect(isSetupFinished(readSetupState(p))).toBe(false);
    });

    test("nothing recorded: a kept-data run writes no state file", async () => {
      const actions: UninstallAction[] = [{ id: "services.unregister", title: "x", kind: "app" }];
      const p = bareProbes();
      const { ctx } = makeCtx(p, { need: async () => ({ ok: true, detail: "done" }) });

      await runUninstall(ctx, actions);

      expect(p.exists(join(home, ".mattstack", "rt", "setup-state.json"))).toBe(false);
    });

    test("a failed run leaves Finish on record: the Mac is still set up", async () => {
      const actions: UninstallAction[] = [{ id: "proxy.remove", title: "x", kind: "privileged" }];
      const p = bareProbes({ files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>" } });
      updateSetupState(p, (s) => ({ ...s, finishedAt: "2026-09-30T00:00:00.000Z" }));
      const { ctx } = makeCtx(p, { need: async () => "app-gone" });

      const result = await runUninstall(ctx, actions);

      expect(result.ok).toBe(false);
      expect(isSetupFinished(readSetupState(p))).toBe(true);
    });

    test("a failed action stops the run — later actions never execute", async () => {
      const actions: UninstallAction[] = [
        { id: "proxy.remove", title: "x", kind: "privileged" },
        { id: "app.trash", title: "y", kind: "rt" },
      ];
      const p = bareProbes({ files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>" } });
      const { ctx, events } = makeCtx(p, { need: async () => "app-gone" });

      const result = await runUninstall(ctx, actions);
      expect(result.ok).toBe(false);
      expect(result.failed).toBe("proxy.remove");
      expect(events.filter((e) => e.event === "step" && (e as { id: string }).id === "app.trash")).toEqual([]);
    });

    describe("plugins.uninstall removes the shared Claude rules link rt made", () => {
      const actions: UninstallAction[] = [{ id: "plugins.uninstall", title: "x", kind: "rt" }];
      const link = () => join(home, ".claude", "rules", "mattstack");

      test("rt's link is removed", async () => {
        const p = bareProbes({ ...pathTool("claude"), links: { [link()]: claudeRulesDir(home) }, dirs: { [claudeRulesDir(home)]: [] } });
        updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
        await runUninstall(makeCtx(p).ctx, actions);
        expect(p.calls.removed).toContain(link());
      });

      test("a rules/mattstack rt did not make stays", async () => {
        const p = bareProbes({ ...pathTool("claude"), dirs: { [link()]: ["own.md"] }, files: { [join(link(), "own.md")]: "mine" } });
        updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
        await runUninstall(makeCtx(p).ctx, actions);
        expect(p.calls.removed.some((r) => r.startsWith(link()))).toBe(false);
      });

      test("a cswap session sharing ~/.claude's plugins folder loses its link too", async () => {
        const acct = join(home, ".claude-swap-backup", "sessions", "work");
        mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
        mkdirSync(acct, { recursive: true });
        symlinkSync(join(home, ".claude", "plugins"), join(acct, "plugins"));
        const acctLink = join(acct, "rules", "mattstack");
        const p = bareProbes({ ...pathTool("claude"), links: { [link()]: claudeRulesDir(home), [acctLink]: claudeRulesDir(home) }, dirs: { [claudeRulesDir(home)]: [], [join(home, ".claude-swap-backup", "sessions")]: ["work"] }, statPaths: { [acct]: { isDirectory: true, writable: true } } });
        updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
        await runUninstall(makeCtx(p).ctx, actions);
        expect(p.calls.removed).toContain(acctLink);
      });

      test("a link elsewhere stays", async () => {
        const p = bareProbes({ ...pathTool("claude"), links: { [link()]: join(home, "elsewhere") } });
        updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
        await runUninstall(makeCtx(p).ctx, actions);
        expect(p.calls.removed).not.toContain(link());
      });
    });

    describe("plugins.uninstall turns back on the stock superpowers the swap turned off", () => {
      const actions: UninstallAction[] = [{ id: "plugins.uninstall", title: "x", kind: "rt" }];
      const recorded = () => [{ configDir: join(home, ".claude"), id: "superpowers@claude-plugins-official" }];
      const uninstallDetail = (events: ApplyEvent[]) => {
        const ended = events.findLast((e) => e.event === "step" && e.id === "plugins.uninstall" && e.state !== "running");
        return ended && ended.event === "step" ? ended.detail : undefined;
      };

      test("the recorded copy is re-enabled in its folder, after mattstack's superpowers is removed, and the record is cleared", async () => {
        const calls: { argv: string[]; dir?: string }[] = [];
        const p = bareProbes({
          ...pathTool("claude"),
          exec: async (argv: string[], opts?: { env?: Record<string, string> }) => {
            calls.push({ argv: argv.slice(1), dir: opts?.env?.CLAUDE_CONFIG_DIR });
            return { code: 0, stdout: "[]", stderr: "" };
          },
        });
        updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded() }));
        const { ctx, events } = makeCtx(p);

        const result = await runUninstall(ctx, actions);
        expect(result.ok).toBe(true);
        const uninstallAt = calls.findIndex((c) => c.argv[1] === "uninstall" && c.argv[2] === "superpowers@mattstack");
        const enableAt = calls.findIndex((c) => c.argv[1] === "enable" && c.argv[2] === "superpowers@claude-plugins-official");
        expect(uninstallAt).toBeGreaterThanOrEqual(0);
        expect(enableAt).toBeGreaterThan(uninstallAt);
        expect(calls[enableAt]!.dir).toBe(join(home, ".claude"));
        expect(calls[enableAt]!.argv).toEqual(["plugin", "enable", "superpowers@claude-plugins-official", "--scope", "user"]);
        expect(readSetupState(p).superpowersDisabled ?? []).toEqual([]);
        expect(uninstallDetail(events)).toContain("turned superpowers@claude-plugins-official back on");
      });

      test("a recorded copy the member already removed is a note, not a failed uninstall", async () => {
        const p = bareProbes({
          ...pathTool("claude"),
          exec: async (argv: string[]) =>
            argv[2] === "enable" ? { code: 1, stdout: "", stderr: 'Plugin "superpowers@claude-plugins-official" not found' } : { code: 0, stdout: "[]", stderr: "" },
        });
        updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded() }));
        const { ctx, logs } = makeCtx(p);

        expect((await runUninstall(ctx, actions)).ok).toBe(true);
        expect(readSetupState(p).superpowersDisabled ?? []).toEqual([]);
        expect(logs.some((l) => l.id === "plugins.uninstall" && l.line.includes("superpowers@claude-plugins-official") && l.line.includes("no longer installed"))).toBe(true);
      });

      test("a recorded copy the member already turned back on counts as done, and its record is cleared", async () => {
        const p = bareProbes({
          ...pathTool("claude"),
          exec: async (argv: string[]) =>
            argv[2] === "enable" ? { code: 1, stdout: "", stderr: 'Plugin "superpowers@claude-plugins-official" is already enabled' } : { code: 0, stdout: "[]", stderr: "" },
        });
        updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded() }));
        const { ctx } = makeCtx(p);

        expect((await runUninstall(ctx, actions)).ok).toBe(true);
        expect(readSetupState(p).superpowersDisabled ?? []).toEqual([]);
      });

      test("uninstall forgets the swap once its copies are back on, so a reinstall that kept ~/.mattstack swaps again", async () => {
        const p = bareProbes({ ...pathTool("claude"), exec: async () => ({ code: 0, stdout: "[]", stderr: "" }) });
        updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded(), superpowersSkillsCarried: ["superpowers@claude-plugins-official"], migrations: ["2026-10-01-other", "2026-11-18-superpowers-fork-swap"] }));
        const { ctx } = makeCtx(p);

        expect((await runUninstall(ctx, actions)).ok).toBe(true);
        expect(readSetupState(p).migrations).toEqual(["2026-10-01-other"]);
        expect(readSetupState(p).superpowersSkillsCarried).toBeUndefined();
      });

      test("a re-enable that really fails keeps its record and the swap's migration and names the error, so Retry can try again", async () => {
        const p = bareProbes({
          ...pathTool("claude"),
          exec: async (argv: string[]) => (argv[2] === "enable" ? { code: 1, stdout: "", stderr: "settings file is locked" } : { code: 0, stdout: "[]", stderr: "" }),
        });
        updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded(), migrations: ["2026-11-18-superpowers-fork-swap"] }));
        const { ctx, events } = makeCtx(p);

        expect((await runUninstall(ctx, actions)).ok).toBe(false);
        expect(uninstallDetail(events)).toContain("settings file is locked");
        expect(readSetupState(p).superpowersDisabled).toEqual(recorded());
        expect(readSetupState(p).migrations).toEqual(["2026-11-18-superpowers-fork-swap"]);
      });

      test("a fork removal that fails keeps the stock copy off and both records, so Retry finishes the job", async () => {
        const calls: string[][] = [];
        const p = bareProbes({
          ...pathTool("claude"),
          exec: async (argv: string[]) => {
            calls.push(argv.slice(1));
            if (argv[2] === "uninstall") return { code: 1, stdout: "", stderr: "boom" };
            if (argv[2] === "list") return { code: 0, stdout: JSON.stringify([{ id: "superpowers@mattstack", enabled: true, scope: "user" }]), stderr: "" };
            return { code: 0, stdout: "[]", stderr: "" };
          },
        });
        updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded() }));
        const { ctx } = makeCtx(p);

        expect((await runUninstall(ctx, actions)).ok).toBe(false);
        expect(calls.some((a) => a[1] === "enable")).toBe(false);
        expect(readSetupState(p).superpowersDisabled).toEqual(recorded());
        expect(readSetupState(p).plugins).toEqual(["superpowers@mattstack"]);
      });

      test("a fork the member installed themselves keeps the stock copy off, so two never end up on", async () => {
        const calls: string[][] = [];
        const p = bareProbes({
          ...pathTool("claude"),
          exec: async (argv: string[]) => {
            calls.push(argv.slice(1));
            if (argv[2] === "list") return { code: 0, stdout: JSON.stringify([{ id: "superpowers@mattstack", enabled: true, scope: "user" }]), stderr: "" };
            return { code: 0, stdout: "[]", stderr: "" };
          },
        });
        updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"], superpowersDisabled: recorded() }));
        const { ctx, logs } = makeCtx(p);

        expect((await runUninstall(ctx, actions)).ok).toBe(true);
        expect(calls.some((a) => a[1] === "enable")).toBe(false);
        expect(readSetupState(p).superpowersDisabled ?? []).toEqual([]);
        expect(logs.some((l) => l.line.includes("superpowers@mattstack is still on"))).toBe(true);
      });

      for (const [what, listing] of [
        ["fails", { code: 1, stdout: "", stderr: "claude crashed" }],
        ["cannot be read", { code: 0, stdout: "not json", stderr: "" }],
      ] as const) {
        test(`a plugin listing that ${what} keeps the stock copy off and its records, and fails so Retry checks again`, async () => {
          const calls: string[][] = [];
          const p = bareProbes({
            ...pathTool("claude"),
            exec: async (argv: string[]) => {
              calls.push(argv.slice(1));
              return argv[2] === "list" ? listing : { code: 0, stdout: "[]", stderr: "" };
            },
          });
          updateSetupState(p, (s) => ({ ...s, plugins: ["superpowers@mattstack"], superpowersDisabled: recorded(), migrations: ["2026-11-18-superpowers-fork-swap"] }));
          const { ctx } = makeCtx(p);

          expect((await runUninstall(ctx, actions)).ok).toBe(false);
          expect(calls.some((a) => a[1] === "enable")).toBe(false);
          expect(readSetupState(p).superpowersDisabled).toEqual(recorded());
          expect(readSetupState(p).migrations).toEqual(["2026-11-18-superpowers-fork-swap"]);
        });
      }

      test("a record alone gates plugins.uninstall", () => {
        const p = bareProbes();
        updateSetupState(p, (s) => ({ ...s, superpowersDisabled: recorded() }));
        expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "plugins.uninstall")).toBe(true);
      });
    });

    test("no action may crash the run: a library throw is caught and reported as a failed outcome, done still emitted", async () => {
      const actions: UninstallAction[] = [{ id: "plugins.uninstall", title: "x", kind: "rt" }];
      const p = bareProbes({
        ...pathTool("claude"),
        exec: () => {
          throw new Error("boom");
        },
      });
      updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
      const { ctx, events } = makeCtx(p);

      const result = await runUninstall(ctx, actions);
      expect(result.ok).toBe(false);
      const done = events.find((e) => e.event === "done");
      expect(done).toBeDefined();
    });
  });

  // ─── services.unregister ────────────────────────────────────────────────

  describe("services.unregister", () => {
    test("requests app-unregister-services with the daemon plist (deck not resolvable)", async () => {
      let captured: unknown;
      const p = bareProbes();
      const { ctx } = makeCtx(p, {
        need: async (id, request) => {
          captured = request;
          return { ok: true, detail: "unregistered" };
        },
      });

      const result = await runUninstall(ctx, [{ id: "services.unregister", title: "x", kind: "app" }]);
      expect(result.ok).toBe(true);
      expect(captured).toEqual({ type: "app-unregister-services", plists: [SERVICE_PLISTS[0]] });
    });

    test("no-app + nonInteractive -> skipped (not a failure)", async () => {
      const p = bareProbes();
      const { ctx } = makeCtx(p, { nonInteractive: true, need: async () => "no-app" });
      const result = await runUninstall(ctx, [{ id: "services.unregister", title: "x", kind: "app" }]);
      expect(result.ok).toBe(true);
    });

    test("timeout -> the run fails at this action, with a retry remedy", async () => {
      const p = bareProbes();
      const { ctx, events } = makeCtx(p, {
        need: needViaTray({ "GET /setup/need/services.unregister": () => ({ status: 200, json: { state: "pending" } }) }),
      });
      const result = await runUninstall(ctx, [{ id: "services.unregister", title: "x", kind: "app" }]);
      expect(result.ok).toBe(false);
      expect(result.failed).toBe("services.unregister");
      const stepEvents = events.filter((e) => e.event === "step") as { state: string; remedy?: string }[];
      expect(stepEvents.at(-1)?.remedy).toBe(`Retry with ${brand.bundleName("prod")} running`);
    });
  });

  // ─── deck.managed-remove ────────────────────────────────────────────────

  describe("deck.managed-remove", () => {
    type FetchInit = Parameters<Probes["fetch"]>[1];

    afterEach(() => {
      __resetCapturedFlavor();
    });

    function deckUp(answer: { status: number; body: string }, dirs: Record<string, string[]> = {}): { p: ReturnType<typeof fakeProbes>; seen: { url: string; init: FetchInit }[] } {
      const seen: { url: string; init: FetchInit }[] = [];
      const p = bareProbes({
        ...pathTool("deck"),
        dirs,
        files: { ...pathTool("deck").files, [join(home, ".mattstack", "deck", "api.json")]: JSON.stringify({ port: 4100 }) },
        fetch: async (url, init) => {
          if (url.endsWith("/healthz")) return { status: 200, body: "ok", headers: {} };
          seen.push({ url, init });
          return { status: answer.status, body: answer.body, headers: {} };
        },
        exec: async () => ok(""),
      });
      return { p, seen };
    }

    function lastStep(events: ApplyEvent[]): { state: string; detail?: string; remedy?: string } | undefined {
      return events.filter((e) => e.event === "step").at(-1) as { state: string; detail?: string; remedy?: string } | undefined;
    }

    const action: UninstallAction[] = [{ id: "deck.managed-remove", title: "x", kind: "rt" }];

    test("deck not running (no api.json) -> skipped, no exec, no fetch", async () => {
      const p = bareProbes(pathTool("deck"));
      const { ctx, events } = makeCtx(p);
      const result = await runUninstall(ctx, action);
      expect(result.ok).toBe(true);
      expect(lastStep(events)).toMatchObject({ state: "skipped", detail: "Deck is not running, so there is nothing to remove from it" });
      expect(p.calls.exec).toEqual([]);
      expect(p.calls.fetch).toEqual([]);
    });

    test("healthy deck: exactly one POST to the managed remove, naming no app, and no deck CLI exec", async () => {
      const { p, seen } = deckUp({ status: 200, body: JSON.stringify({ ok: true, removed: ["board", "chat", "console"], failed: [] }) });
      const { ctx, events } = makeCtx(p);
      const result = await runUninstall(ctx, action);
      expect(result.ok).toBe(true);
      expect(seen.map((s) => [s.url, s.init?.method])).toEqual([["http://127.0.0.1:4100/api/v1/apps/managed/remove", "POST"]]);
      expect(seen[0]!.init?.body).toBeUndefined();
      expect(p.calls.exec).toEqual([]);
      expect(lastStep(events)).toMatchObject({ state: "done", detail: "Removed board, chat, console" });
    });

    test("nothing registered -> done, says so", async () => {
      const { p } = deckUp({ status: 200, body: JSON.stringify({ ok: true, removed: [], failed: [] }) });
      const { ctx, events } = makeCtx(p);
      expect((await runUninstall(ctx, action)).ok).toBe(true);
      expect(lastStep(events)).toMatchObject({ state: "done", detail: `No ${brand.displayName} apps in deck` });
    });

    test("partial teardown (ok:false) -> failed, names what was removed and what was kept, and where to look when Retry keeps failing", async () => {
      const { p } = deckUp({ status: 200, body: JSON.stringify({ ok: false, removed: ["board"], failed: ["chat", "console"] }) });
      const { ctx, events } = makeCtx(p);
      expect((await runUninstall(ctx, action)).ok).toBe(false);
      expect(lastStep(events)).toMatchObject({
        state: "failed",
        detail: "Removed board. Could not remove chat, console",
        remedy: "Retry. If chat, console stays, deck's own page shows what to fix first",
      });
    });

    for (const [flavor, otherApp] of [
      ["prod", "/Applications/mattstack-dev.app"],
      ["dev", "/Applications/mattstack.app"],
    ] as const) {
      test(`${flavor} uninstall with ${basename(otherApp)} still installed: keeps deck's rows for it, never calls the managed remove`, async () => {
        captureProcessFlavor({ MATTSTACK_FLAVOR: flavor });
        const { p, seen } = deckUp({ status: 200, body: JSON.stringify({ ok: true, removed: ["board"], failed: [] }) }, { [otherApp]: [] });
        const { ctx, events } = makeCtx(p);

        const result = await runUninstall(ctx, action);

        expect(result.ok).toBe(true);
        expect(seen).toEqual([]);
        expect(lastStep(events)).toMatchObject({ state: "skipped", detail: `Kept for ${basename(otherApp)}, which shares deck's app list` });
        expect(result.stayed).toContain(`deck's ${brand.displayName} apps (kept for ${basename(otherApp)})`);
      });
    }

    for (const [label, answer, detail] of [
      ["a 500", { status: 500, body: "{}" }, "Deck answered 500"],
      ["no answer (status 0)", { status: 0, body: "" }, "Deck did not answer"],
      ["a 200 that is not JSON", { status: 200, body: "<html>" }, "Deck answered 200"],
      ["a 200 without the name arrays", { status: 200, body: JSON.stringify({ ok: true }) }, "Deck answered 200"],
    ] as const) {
      test(`${label} -> failed with Retry, never done`, async () => {
        const { p } = deckUp(answer);
        const { ctx, events } = makeCtx(p);
        expect((await runUninstall(ctx, action)).ok).toBe(false);
        expect(lastStep(events)).toMatchObject({ state: "failed", detail, remedy: "Retry" });
      });
    }

    test("dev uninstall with the prod app installed: names it and keeps deck's rows", async () => {
      captureProcessFlavor({ MATTSTACK_FLAVOR: "dev" });
      const { p, seen } = deckUp({ status: 200, body: JSON.stringify({ ok: true, removed: ["board"], failed: [] }) }, { "/Applications/mattstack.app": [] });
      const { ctx, events } = makeCtx(p);

      const result = await runUninstall(ctx, action);

      expect(seen).toEqual([]);
      expect(lastStep(events)).toMatchObject({ state: "skipped", detail: "Kept for mattstack.app, which shares deck's app list" });
    });

    test("dev uninstall plan with the prod app installed leaves it", async () => {
      captureProcessFlavor({ MATTSTACK_FLAVOR: "dev" });
      const execCalls: string[][] = [];
      const p = bareProbes({ dirs: { "/Applications/mattstack.app": [] }, exec: async (argv) => { execCalls.push(argv); return ok(""); } });
      const { ctx } = makeCtx(p);

      await runUninstall(ctx, [{ id: "app.trash", title: "x", kind: "rt" }]);

      expect(execCalls.flat().join(" ")).not.toContain("/Applications/mattstack.app");
    });

    describe("a brand with a next name", () => {
      const two = fixtureBrand({ nextNames: ["other"] });
      const APP = `${brand.name}.app`;

      test("dev uninstall with both prod copies installed: names other.app and keeps deck's rows", async () => {
        captureProcessFlavor({ MATTSTACK_FLAVOR: "dev" });
        const { p, seen } = deckUp({ status: 200, body: JSON.stringify({ ok: true, removed: ["board"], failed: [] }) }, { "/Applications/other.app": [], [`/Applications/${APP}`]: [] });
        const { ctx, events } = makeCtx(Object.assign(p, { brand: two }));

        await runUninstall(ctx, action);

        expect(seen).toEqual([]);
        expect(lastStep(events)).toMatchObject({ state: "skipped", detail: "Kept for other.app, which shares deck's app list" });
      });

      test("dev uninstall plan with both prod copies installed trashes neither", async () => {
        captureProcessFlavor({ MATTSTACK_FLAVOR: "dev" });
        const execCalls: string[][] = [];
        const p = Object.assign(bareProbes({ dirs: { "/Applications/other.app": [], [`/Applications/${APP}`]: [] }, exec: async (argv) => { execCalls.push(argv); return ok(""); } }), { brand: two });
        const { ctx, events } = makeCtx(p);

        await runUninstall(ctx, [{ id: "app.trash", title: "x", kind: "rt" }]);

        expect(lastStep(events)).toMatchObject({ state: "skipped", detail: "No app found" });
        expect(execCalls.flat().join(" ")).not.toContain("/Applications/other.app");
        expect(execCalls.flat().join(" ")).not.toContain(`/Applications/${APP}`);
      });

      test("prod uninstall with both prod copies installed trashes other.app and leaves the current app", async () => {
        captureProcessFlavor({ MATTSTACK_FLAVOR: "prod" });
        const execCalls: string[][] = [];
        const p = Object.assign(bareProbes({ dirs: { "/Applications/other.app": [], [`/Applications/${APP}`]: [] }, exec: async (argv) => { execCalls.push(argv); return ok(""); } }), { brand: two });
        const { ctx } = makeCtx(p);

        await runUninstall(ctx, [{ id: "app.trash", title: "x", kind: "rt" }]);

        const trashed = execCalls.filter((a) => a[0] === "osascript").map((a) => a[2]);
        expect(trashed).toEqual(['tell application "Finder" to delete POSIX file "/Applications/other.app"']);
      });
    });

    test("the action's title names mattstack's apps, not two of them", () => {
      const actions = computeUninstallActions(bareProbes(pathTool("deck")), { keepData: true }, noEditorSeams);
      expect(actions.find((a) => a.id === "deck.managed-remove")?.title).toBe(`Remove ${brand.displayName}'s apps from deck`);
    });
  });

  // ─── proxy.remove ───────────────────────────────────────────────────────

  describe("proxy.remove", () => {
    test("not installed -> skipped, never calls ctx.need", async () => {
      let needCalled = false;
      const p = bareProbes();
      const { ctx } = makeCtx(p, {
        need: async () => {
          needCalled = true;
          return { ok: true, detail: "" };
        },
      });
      const result = await runUninstall(ctx, [{ id: "proxy.remove", title: "x", kind: "privileged" }]);
      expect(result.ok).toBe(true);
      expect(needCalled).toBe(false);
    });

    test("installed: requests app-privileged proxy-remove", async () => {
      let captured: unknown;
      const p = bareProbes({ files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>" } });
      const { ctx } = makeCtx(p, {
        need: async (id, request) => {
          captured = request;
          return { ok: true, detail: "removed" };
        },
      });
      const result = await runUninstall(ctx, [{ id: "proxy.remove", title: "x", kind: "privileged" }]);
      expect(result.ok).toBe(true);
      expect(captured).toEqual({ type: "app-privileged", op: "proxy-remove" });
    });

    test("app-gone -> the action fails with the retry remedy", async () => {
      const p = bareProbes({ files: { [PORTLESS_LAUNCHD_PLIST]: "<plist/>" } });
      const { ctx } = makeCtx(p, { need: async () => "app-gone" });
      const result = await runUninstall(ctx, [{ id: "proxy.remove", title: "x", kind: "privileged" }]);
      expect(result.ok).toBe(false);
    });
  });

  // ─── path.unlink ────────────────────────────────────────────────────────

  describe("path.unlink", () => {
    test("nothing to remove -> done, 'nothing to remove'", async () => {
      const p = bareProbes();
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "path.unlink", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
    });

    test("removes DEFAULT_EXPOSED our-links plus any extra our-link, but NEVER a foreign file — ownership refusal", async () => {
      const dir = join(home, ".local", "bin");
      const p = bareProbes({
        links: {
          [join(dir, "gitq")]: `${APP_BUNDLE_ROOT}/Contents/Helpers/gitq`, // ours, in DEFAULT_EXPOSED
          [join(dir, "herdr")]: `${APP_BUNDLE_ROOT}/Contents/Helpers/herdr`, // ours, outside DEFAULT_EXPOSED
          [join(dir, "rt")]: "/usr/local/bin/some-other-rt", // NOT ours — a real user binary at this slot
        },
        dirs: { [dir]: ["gitq", "herdr", "rt"] },
      });
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "path.unlink", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(p.calls.removed).toContain(join(dir, "gitq"));
      expect(p.calls.removed).toContain(join(dir, "herdr"));
      expect(p.calls.removed).not.toContain(join(dir, "rt"));
      expect(p.readlink(join(dir, "rt"))).toBe("/usr/local/bin/some-other-rt"); // the foreign file survives untouched
    });
  });

  // ─── shell.remove ───────────────────────────────────────────────────────

  describe("shell.remove", () => {
    test("removes exactly the rc block and the zshenv precedence block it installed", async () => {
      installShellIntegration();
      installZshenvPrecedence();
      const rcPath = shellRcPath(detectShell())!;
      expect(readFileSync(rcPath, "utf8")).toContain(MARKER);
      expect(readFileSync(join(home, ".zshenv"), "utf8")).toContain(ZSHENV_MARKER);

      const p = bareProbes();
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "shell.remove", title: "x", kind: "rt" }]);

      expect(result.ok).toBe(true);
      expect(readFileSync(rcPath, "utf8")).not.toContain(MARKER);
      expect(readFileSync(join(home, ".zshenv"), "utf8")).not.toContain(ZSHENV_MARKER);
    });

    test("a block written before END_MARKER existed can't be safely stripped -> reported in stayed, action still done (not failed)", async () => {
      const rcPath = shellRcPath(detectShell())!;
      writeFileSync(rcPath, `${MARKER}\nexport PATH="$HOME/.local/bin:$PATH"\n`); // no END_MARKER

      const p = bareProbes();
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "shell.remove", title: "x", kind: "rt" }]);

      expect(result.ok).toBe(true);
      expect(result.stayed).toContain("The rt block in your shell startup file needs removing by hand (an older rt wrote it without a marker)");
      expect(readFileSync(rcPath, "utf8")).toContain(MARKER); // untouched — never guessed at the extent
    });

    test("idempotent: a second run on an already-clean rc file is still done, nothing to strip", async () => {
      installShellIntegration();
      const p = bareProbes();
      const { ctx: first } = makeCtx(p);
      await runUninstall(first, [{ id: "shell.remove", title: "x", kind: "rt" }]);

      const { ctx: second } = makeCtx(p);
      const result = await runUninstall(second, [{ id: "shell.remove", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(result.stayed.some((s) => s.includes("manual"))).toBe(false);
    });
  });

  // ─── extension.uninstall ────────────────────────────────────────────────

  describe("extension.uninstall", () => {
    test("no editors -> skipped", async () => {
      const p = bareProbes();
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "extension.uninstall", title: "x", kind: "rt" }], noEditorSeams);
      expect(result.ok).toBe(true);
    });

    test("no editors, but setup-state still records a stale entry -> skip clears it, so the action doesn't haunt every future plan", async () => {
      const p = bareProbes();
      updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "extension.uninstall", title: "x", kind: "rt" }], noEditorSeams);
      expect(result.ok).toBe(true);
      expect(readSetupState(p).extensionEditors).toEqual([]);
      expect(computeUninstallActions(p, { keepData: true }, noEditorSeams).some((a) => a.id === "extension.uninstall")).toBe(false);
    });

    test("uninstalls from every detected editor with the exact argv, clears them from setup-state", async () => {
      const execCalls: string[][] = [];
      const p = bareProbes({
        exec: async (argv) => {
          execCalls.push(argv);
          return ok("");
        },
      });
      updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor", "VS Code"] }));
      const seams: UninstallSeams = {
        detectEditors: () => [
          { name: "Cursor", cliPath: "/Applications/Cursor.app/cli", appPath: "/Applications/Cursor.app" },
          { name: "VS Code", cliPath: "/Applications/Code.app/cli", appPath: "/Applications/Code.app" },
        ],
      };
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "extension.uninstall", title: "x", kind: "rt" }], seams);
      expect(result.ok).toBe(true);
      expect(execCalls).toContainEqual(["/Applications/Cursor.app/cli", "--uninstall-extension", RT_CONTEXT_EXTENSION_ID]);
      expect(execCalls).toContainEqual(["/Applications/Code.app/cli", "--uninstall-extension", RT_CONTEXT_EXTENSION_ID]);
      expect(execCalls).toContainEqual(["/Applications/Cursor.app/cli", "--uninstall-extension", SKILL_BLOCKS_EXTENSION_ID]);
      expect(execCalls).toContainEqual(["/Applications/Code.app/cli", "--uninstall-extension", SKILL_BLOCKS_EXTENSION_ID]);
      expect(readSetupState(p).extensionEditors).toEqual([]);
    });

    test("the two extension ids are rt-context's and skill-blocks'", () => {
      expect(RT_CONTEXT_EXTENSION_ID).toBe("local.rt-context");
      expect(SKILL_BLOCKS_EXTENSION_ID).toBe("local.skill-blocks");
    });

    test("an editor where one of the two fails to uninstall stays recorded and the action fails", async () => {
      const p = bareProbes({
        exec: async (argv) => (argv[0] === "/x/cursor" && argv[2] === SKILL_BLOCKS_EXTENSION_ID ? { code: 1, stdout: "", stderr: "some real error" } : ok("")),
      });
      updateSetupState(p, (s) => ({ ...s, extensionEditors: ["Cursor", "Antigravity"] }));
      const seams: UninstallSeams = {
        detectEditors: () => [
          { name: "Cursor", cliPath: "/x/cursor", appPath: "/x" },
          { name: "Antigravity", cliPath: "/x/antigravity", appPath: "/y" },
        ],
      };
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "extension.uninstall", title: "x", kind: "rt" }], seams);
      expect(result.ok).toBe(false);
      expect(readSetupState(p).extensionEditors).toEqual(["Cursor"]);
    });

    test("an editor that genuinely fails -> the action fails with a manual-removal remedy", async () => {
      const p = bareProbes({ exec: async () => ({ code: 1, stdout: "", stderr: "some real error" }) });
      const seams: UninstallSeams = { detectEditors: () => [{ name: "Cursor", cliPath: "/x/cli", appPath: "/x" }] };
      const { ctx, events } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "extension.uninstall", title: "x", kind: "rt" }], seams);
      expect(result.ok).toBe(false);
      const stepEvents = events.filter((e) => e.event === "step") as { state: string; remedy?: string }[];
      expect(stepEvents.at(-1)?.remedy).toBe("Uninstall the extension manually, then Retry");
    });
  });

  // ─── plugins.uninstall ──────────────────────────────────────────────────

  describe("plugins.uninstall", () => {
    test("claude not resolvable -> skipped", async () => {
      const p = bareProbes({ env: {} });
      updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
    });

    test("nothing recorded in setup-state -> skipped, never execs", async () => {
      const p = bareProbes(pathTool("claude"));
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(p.calls.exec).toEqual([]);
    });

    const LISTED = JSON.stringify([
      { name: "mattstack", source: "git", url: "https://github.com/m4ttstack/mattstack-marketplace.git" },
      { name: "claude-plugins-official", source: "github", repo: "anthropics/claude-plugins-official" },
      { name: "mine", source: "git", url: "https://example.com/mine.git" },
    ]);

    function marketplaceProbes(listing: string | null, removeReply: (name: string) => { code: number; stdout: string; stderr: string } = () => ok("")) {
      const execCalls: string[][] = [];
      const p = bareProbes({
        ...pathTool("claude"),
        exec: async (argv) => {
          execCalls.push(argv);
          if (argv.slice(1).join(" ") === "plugin marketplace list --json") return listing === null ? { code: 1, stdout: "", stderr: "unknown option --json" } : ok(listing);
          if (argv[2] === "marketplace" && argv[3] === "remove") return removeReply(argv[4]!);
          return ok("");
        },
      });
      return { p, execCalls };
    }

    test("uninstalls exactly what setup-state recorded: 'claude plugin uninstall mattstack@mattstack'", async () => {
      const { p, execCalls } = marketplaceProbes(LISTED);
      updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"], marketplaces: ["https://github.com/m4ttstack/mattstack-marketplace.git"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(execCalls).toContainEqual(["/fake/bin/claude", "plugin", "uninstall", "mattstack@mattstack"]);
      expect(readSetupState(p).plugins).toEqual([]);
      expect(readSetupState(p).marketplaces).toEqual([]);
    });

    test("removes a recorded marketplace by the NAME claude lists for its source, never by the source", async () => {
      const { p, execCalls } = marketplaceProbes(LISTED);
      updateSetupState(p, (s) => ({ ...s, marketplaces: ["https://github.com/m4ttstack/mattstack-marketplace", "anthropics/claude-plugins-official"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      const removes = execCalls.filter((a) => a[3] === "remove").map((a) => a[4]);
      expect(removes).toEqual(["mattstack", "claude-plugins-official"]);
    });

    test("a recorded marketplace claude no longer lists is already gone: no remove, still done", async () => {
      const { p, execCalls } = marketplaceProbes(JSON.stringify([{ name: "mine", source: "git", url: "https://example.com/mine.git" }]));
      updateSetupState(p, (s) => ({ ...s, marketplaces: ["https://github.com/m4ttstack/mattstack-marketplace.git"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(execCalls.some((a) => a[3] === "remove")).toBe(false);
      expect(readSetupState(p).marketplaces).toEqual([]);
    });

    test("a remove racing another removal ('Marketplace ... not found') is idempotent", async () => {
      const { p } = marketplaceProbes(LISTED, (name) => ({ code: 1, stdout: "", stderr: `✘ Failed to remove marketplace: Marketplace '${name}' not found` }));
      updateSetupState(p, (s) => ({ ...s, marketplaces: ["https://github.com/m4ttstack/mattstack-marketplace.git"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
    });

    test("a real remove failure keeps that marketplace recorded so Retry retries it", async () => {
      const { p } = marketplaceProbes(LISTED, () => ({ code: 1, stdout: "", stderr: "✘ Failed to remove marketplace: EACCES" }));
      updateSetupState(p, (s) => ({ ...s, marketplaces: ["https://github.com/m4ttstack/mattstack-marketplace.git", "anthropics/claude-plugins-official"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(false);
      expect(readSetupState(p).marketplaces).toEqual(["https://github.com/m4ttstack/mattstack-marketplace.git", "anthropics/claude-plugins-official"]);
    });

    test("a same-named marketplace registered from another source is never removed", async () => {
      const { p, execCalls } = marketplaceProbes(JSON.stringify([{ name: "mattstack", source: "directory", path: "/Users/me/mattstack-marketplace" }]));
      updateSetupState(p, (s) => ({ ...s, marketplaces: ["mattstack"] }));
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(execCalls.some((a) => a[3] === "remove")).toBe(false);
    });

    test("an unreadable marketplace listing fails with claude's own words rather than guessing a name", async () => {
      const { p, execCalls } = marketplaceProbes(null);
      updateSetupState(p, (s) => ({ ...s, marketplaces: ["https://github.com/m4ttstack/mattstack-marketplace.git"] }));
      const { ctx, events } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(false);
      expect(execCalls.some((a) => a[3] === "remove")).toBe(false);
      const last = events.filter((e) => e.event === "step").at(-1) as { detail?: string };
      expect(last.detail).toContain("unknown option --json");
      expect(readSetupState(p).marketplaces).toEqual(["https://github.com/m4ttstack/mattstack-marketplace.git"]);
    });

    describe("the generated team marketplace", () => {
      const generated = () => join(home, ".mattstack", "rt", "marketplaces", "acme");
      const root = () => join(home, ".mattstack", "rt", "marketplaces");

      function generatedProbes(opts: { removeReply?: () => { code: number; stdout: string; stderr: string }; sessions?: string[] } = {}) {
        const execCalls: { argv: string[]; dir?: string }[] = [];
        const listing = JSON.stringify([
          { name: "acme-market", source: "directory", path: generated() },
          { name: "mine", source: "directory", path: "/Users/me/mine" },
        ]);
        const sessionsRoot = join(home, ".claude-swap-backup", "sessions");
        const p = bareProbes({
          ...pathTool("claude"),
          dirs: {
            [root()]: ["acme", ".DS_Store"],
            [generated()]: [".claude-plugin"],
            ...(opts.sessions ? { [sessionsRoot]: opts.sessions } : {}),
          },
          statPaths: Object.fromEntries((opts.sessions ?? []).map((s) => [join(sessionsRoot, s), { isDirectory: true, writable: true }])),
          exec: async (argv, execOpts) => {
            execCalls.push({ argv: argv.slice(1), dir: execOpts?.env?.CLAUDE_CONFIG_DIR });
            if (argv.slice(1).join(" ") === "plugin marketplace list --json") return ok(listing);
            if (argv[3] === "remove" && opts.removeReply) return opts.removeReply();
            return ok("");
          },
        });
        return { p, execCalls };
      }

      test("unregisters it by its listed name in every Claude config folder, then deletes the folder", async () => {
        const { p, execCalls } = generatedProbes({ sessions: ["work"] });
        const { ctx } = makeCtx(p);

        const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);

        expect(result.ok).toBe(true);
        const removes = execCalls.filter((c) => c.argv[2] === "remove");
        expect(removes.map((c) => c.argv)).toEqual([
          ["plugin", "marketplace", "remove", "acme-market"],
          ["plugin", "marketplace", "remove", "acme-market"],
        ]);
        expect(removes.map((c) => c.dir)).toEqual([join(home, ".claude"), join(home, ".claude-swap-backup", "sessions", "work")]);
        expect(p.calls.removed).toContain(generated());
        expect(p.calls.removed).not.toContain(join(root(), ".DS_Store"));
      });

      test("a registration that could not be removed keeps the folder for Retry", async () => {
        const { p } = generatedProbes({ removeReply: () => ({ code: 1, stdout: "", stderr: "EACCES" }) });
        const { ctx } = makeCtx(p);

        const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);

        expect(result.ok).toBe(false);
        expect(p.calls.removed).not.toContain(generated());
      });

      test("an unsafe home deletes nothing", async () => {
        const p = fakeProbes({
          home: "/",
          ...pathTool("claude"),
          dirs: { "/.mattstack/rt/marketplaces": ["acme"] },
          exec: async (argv) => (argv.slice(1).join(" ") === "plugin marketplace list --json" ? ok("[]") : ok("")),
        });
        const { ctx } = makeCtx(p);

        const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);

        expect(result.ok).toBe(false);
        expect(p.calls.removed).toEqual([]);
      });
    });

    test("a genuine failure (not 'already gone') fails the action with a retry remedy", async () => {
      const p = bareProbes({ ...pathTool("claude"), exec: async () => ({ code: 1, stdout: "", stderr: "internal error" }) });
      updateSetupState(p, (s) => ({ ...s, plugins: ["mattstack@mattstack"] }));
      const { ctx, events } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "plugins.uninstall", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(false);
      const stepEvents = events.filter((e) => e.event === "step") as { state: string; remedy?: string }[];
      expect(stepEvents.at(-1)?.remedy).toBe("Retry");
    });
  });

  // ─── data ────────────────────────────────────────────────────────────────

  describe("data", () => {
    test("directory doesn't exist -> skipped, never calls removeDir", async () => {
      const p = bareProbes();
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "data", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(p.calls.removed).toEqual([]);
    });

    test("happy path: removes exactly ~/.mattstack", async () => {
      const dataDir = join(home, ".mattstack");
      const p = bareProbes({ dirs: { [dataDir]: ["settings.json"] }, files: { [join(dataDir, "settings.json")]: "{}" } });
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "data", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(p.calls.removed).toContain(dataDir);
    });

    test("ownership refusal: an unsafe HOME (\"/\" or empty) refuses instead of deleting", async () => {
      const dataDir = "/.mattstack";
      const rootHomeProbes = fakeProbes({ home: "/", dirs: { [dataDir]: ["x"] } });
      const { ctx: rootCtx } = makeCtx(rootHomeProbes);
      const rootResult = await runUninstall(rootCtx, [{ id: "data", title: "x", kind: "rt" }]);
      expect(rootResult.ok).toBe(false);
      expect(rootHomeProbes.calls.removed).toEqual([]);

      const emptyHomeProbes = fakeProbes({ home: "", dirs: { ".mattstack": ["x"] } });
      const { ctx: emptyCtx } = makeCtx(emptyHomeProbes);
      const emptyResult = await runUninstall(emptyCtx, [{ id: "data", title: "x", kind: "rt" }]);
      expect(emptyResult.ok).toBe(false);
      expect(emptyHomeProbes.calls.removed).toEqual([]);
    });

    test("ownership refusal: a RELATIVE HOME refuses instead of resolving against process CWD", async () => {
      // A relative `home` (e.g. ".") would otherwise turn removeDir into
      // deleting ".mattstack" relative to wherever the process happens to be
      // running from, not this machine's real data — must refuse, not resolve.
      const p = fakeProbes({ home: ".", dirs: { ".mattstack": ["x"] } });
      const { ctx } = makeCtx(p);

      const result = await runUninstall(ctx, [{ id: "data", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(false);
      expect(p.calls.removed).toEqual([]);
    });
  });

  // ─── app.trash ──────────────────────────────────────────────────────────

  describe("app.trash", () => {
    test("no app bundle -> skipped", async () => {
      const p = bareProbes();
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "app.trash", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
    });

    test("happy path: osascript tells Finder to delete the bundle", async () => {
      const execCalls: string[][] = [];
      const p = bareProbes({ dirs: { [APP_BUNDLE_ROOT]: [] }, exec: async (argv) => { execCalls.push(argv); return ok(""); } });
      const { ctx } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "app.trash", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(true);
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]![0]).toBe("osascript");
      expect(execCalls[0]![1]).toBe("-e");
      expect(execCalls[0]![2]).toContain("Finder");
      expect(execCalls[0]![2]).toContain(APP_BUNDLE_ROOT);
    });

    test("osascript failure -> failed with a manual-drag remedy", async () => {
      const p = bareProbes({ dirs: { [APP_BUNDLE_ROOT]: [] }, exec: async () => ({ code: 1, stdout: "", stderr: "not authorized" }) });
      const { ctx, events } = makeCtx(p);
      const result = await runUninstall(ctx, [{ id: "app.trash", title: "x", kind: "rt" }]);
      expect(result.ok).toBe(false);
      const stepEvents = events.filter((e) => e.event === "step") as { state: string; remedy?: string }[];
      expect(stepEvents.at(-1)?.remedy).toBe(`Drag ${brand.bundleName("prod")} to the Trash yourself`);
    });
  });
});
