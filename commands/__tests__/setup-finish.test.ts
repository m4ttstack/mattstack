import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { setupFinish, REAL_AFTER_FINISH, type AfterFinish, type FinishDeps } from "../setup.ts";
import { logsDir } from "../../lib/rt-paths.ts";
import type { CapturedOut } from "../../lib/ui/__tests__/capture-out.ts";
import { fakeProbes } from "../../lib/setup/__tests__/fakes.ts";
import { isSetupFinished, readSetupState, updateSetupState } from "../../lib/setup/state.ts";
import { oweAppsRestart } from "../../lib/setup/steps/apps-restart.ts";
import { capturePlain, realJson } from "./helpers/json-line.ts";
import type { HerdrStartResult } from "../../lib/herdr/start.ts";
import { brand } from "../../packages/brand/src/index.ts";

function deps(): FinishDeps & { probes: ReturnType<typeof fakeProbes>; lines: string[] } {
  const lines: string[] = [];
  return {
    probes: fakeProbes({ now: new Date("2026-09-30T12:00:00.000Z") }),
    json: (v) => lines.push(JSON.stringify(v)),
    exit: (code: number) => {
      throw new Error(`exit ${code}`);
    },
    lines,
  };
}

function after(
  run: AfterFinish["update"] = async () => {},
  herdr: AfterFinish["startHerdr"] = async () => ({ state: "running", bin: "/bin/herdr" }),
  restart: AfterFinish["restartApps"] = async () => ({ state: "skipped", detail: "No apps to restart" }),
): AfterFinish & { calls: boolean[]; warnings: string[]; notified: string[]; order: string[] } {
  const calls: boolean[] = [];
  const warnings: string[] = [];
  const notified: string[] = [];
  const order: string[] = [];
  return {
    update: async (opts) => {
      order.push("update");
      calls.push(opts.json);
      await run(opts);
    },
    restartApps: async (p) => {
      order.push("restart");
      return restart(p);
    },
    startHerdr: async () => {
      order.push("herdr");
      return herdr();
    },
    warn: (_json, title, detail) => warnings.push(`${title}: ${detail}`),
    notify: (title, message) => notified.push(`${title}: ${message}`),
    calls,
    warnings,
    notified,
    order,
  };
}

let quiet: CapturedOut;
beforeEach(() => {
  quiet = capturePlain();
});
afterEach(() => quiet.restore());

describe("setupFinish", () => {
  test("records setup as finished on this Mac", async () => {
    const d = deps();
    const cap = capturePlain();
    try {
      await setupFinish([], {}, d, after());
      expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
      expect(cap.stdout()).toBe("[ok] Setup is finished on this Mac\n");
    } finally {
      cap.restore();
    }
    expect(d.lines).toEqual([]);
  });

  test("--json answers with the recorded moment", async () => {
    const d = deps();
    await setupFinish(["--json"], {}, d, after());
    expect(JSON.parse(d.lines[0]!)).toMatchObject({ contract: 1, ok: true, finishedAt: "2026-09-30T12:00:00.000Z" });
  });

  test("starts an update run once Finish is on record, so nothing waits for the next launch", async () => {
    const d = deps();
    let finishedWhenUpdateRan = false;
    const a = after(async () => {
      finishedWhenUpdateRan = isSetupFinished(readSetupState(d.probes));
    });
    await setupFinish(["--json"], {}, d, a);
    expect(a.calls).toEqual([true]);
    expect(finishedWhenUpdateRan).toBe(true);
    expect(d.lines).toHaveLength(1);
  });

  test("an update run that throws does not undo or fail the Finish", async () => {
    const d = deps();
    const a = after(async () => {
      throw new Error("boom");
    });
    await setupFinish([], {}, d, a);
    expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
    expect(a.warnings).toEqual(["The update after Finish did not finish: boom"]);
  });

  test("--json: a throwing update run leaves stdout as the one envelope and the warning in the log", async () => {
    const d = { ...deps(), json: realJson };
    const a = { ...after(async () => { throw new Error("update boom"); }), warn: REAL_AFTER_FINISH.warn };
    const cap = capturePlain();
    try {
      await setupFinish(["--json"], {}, d, a);
      const lines = cap.stdout().trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ contract: 1, ok: true });
      expect(cap.stderr()).toBe("");
    } finally {
      cap.restore();
    }
    const log = readdirSync(logsDir()).filter((f) => f.startsWith("cli.")).map((f) => readFileSync(`${logsDir()}/${f}`, "utf8")).join("");
    expect(log).toContain("The update after Finish did not finish: update boom");
  });

  test("human mode: the real warn path is a warning line on stdout", async () => {
    const d = deps();
    const a = { ...after(async () => { throw new Error("update boom"); }), warn: REAL_AFTER_FINISH.warn };
    const cap = capturePlain();
    try {
      await setupFinish([], {}, d, a);
      expect(cap.stdout()).toEndWith("[warning] The update after Finish did not finish  update boom\n");
    } finally {
      cap.restore();
    }
  });

  test("starts herdr after the update run, so a fresh join lands with herdr up", async () => {
    const d = deps();
    let finishedWhenHerdrStarted = false;
    const a = after(undefined, async () => {
      finishedWhenHerdrStarted = isSetupFinished(readSetupState(d.probes));
      return { state: "started", bin: "/bin/herdr" };
    });
    await setupFinish(["--json"], {}, d, a);
    expect(a.order).toEqual(["update", "herdr"]);
    expect(finishedWhenHerdrStarted).toBe(true);
    expect(a.warnings).toEqual([]);
    expect(a.notified).toEqual([]);
    expect(d.lines).toHaveLength(1);
  });

  test("human mode: a started herdr is reported", async () => {
    const d = deps();
    const a = after(undefined, async () => ({ state: "started", bin: "/bin/herdr" }));
    const cap = capturePlain();
    try {
      await setupFinish([], {}, d, a);
      expect(cap.stdout()).toBe("[ok] Setup is finished on this Mac\n[ok] Started herdr\n");
    } finally {
      cap.restore();
    }
  });

  test("a herdr that will not start is reported with a remedy, and Finish still stands", async () => {
    const d = deps();
    const failed: HerdrStartResult = { state: "failed", bin: "/bin/herdr", detail: "herdr server did not answer within 10s" };
    const a = after(undefined, async () => failed);
    await setupFinish(["--json"], {}, d, a);
    expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
    const expected = "herdr did not start: herdr server did not answer within 10s. Run rt herdr start to try again";
    expect(a.warnings).toEqual([expected]);
    expect(a.notified).toEqual([expected]);
    expect(d.lines).toHaveLength(1);
  });

  test("a missing herdr is reported with the install remedy", async () => {
    const d = deps();
    const a = after(undefined, async () => ({ state: "not-installed", bin: "/bin/herdr" }));
    await setupFinish([], {}, d, a);
    const expected = `herdr did not start: herdr isn't installed. Open ${brand.displayName} Setup to install it`;
    expect(a.warnings).toEqual([expected]);
    expect(a.notified).toEqual([expected]);
  });

  test("a herdr start that throws is reported, never fails the Finish", async () => {
    const d = deps();
    const a = after(undefined, async () => {
      throw new Error("spawn boom");
    });
    await setupFinish([], {}, d, a);
    expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
    expect(a.warnings).toEqual(["herdr did not start: spawn boom. Run rt herdr start to try again"]);
  });

  test("herdr still starts when the update run throws", async () => {
    const d = deps();
    const a = after(async () => {
      throw new Error("boom");
    });
    await setupFinish([], {}, d, a);
    expect(a.order).toEqual(["update", "herdr"]);
  });

  test("a notification that throws never fails the Finish", async () => {
    const d = deps();
    const a = {
      ...after(undefined, async () => ({ state: "failed", bin: "/bin/herdr", detail: "nope" }) as HerdrStartResult),
      notify: () => {
        throw new Error("disk full");
      },
    };
    await setupFinish([], {}, d, a);
    expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
    expect(a.warnings).toEqual(["herdr did not start: nope. Run rt herdr start to try again"]);
  });

  test("--json: a herdr that will not start leaves stdout as the one envelope and the warning in the log", async () => {
    const d = { ...deps(), json: realJson };
    const a = {
      ...after(undefined, async () => ({ state: "failed", bin: "/bin/herdr", detail: "json herdr boom" }) as HerdrStartResult),
      warn: REAL_AFTER_FINISH.warn,
    };
    const cap = capturePlain();
    try {
      await setupFinish(["--json"], {}, d, a);
      const lines = cap.stdout().trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ contract: 1, ok: true });
      expect(cap.stderr()).toBe("");
    } finally {
      cap.restore();
    }
    const log = readdirSync(logsDir()).filter((f) => f.startsWith("cli.")).map((f) => readFileSync(`${logsDir()}/${f}`, "utf8")).join("");
    expect(log).toContain("herdr did not start: json herdr boom");
  });

  test("no restart owed: Finish leaves the apps alone, since the whole run already restarted them", async () => {
    const d = deps();
    const a = after(undefined, undefined, async () => ({ state: "done", detail: "Restarted board" }));
    await setupFinish([], {}, d, a);
    expect(a.order).toEqual(["update", "herdr"]);
  });

  test("a restart owed by an --only fix: Finish restarts once, after the update run and with Finish on record", async () => {
    const d = deps();
    oweAppsRestart(d.probes);
    let finishedWhenRestarted = false;
    const a = after(undefined, undefined, async () => {
      finishedWhenRestarted = isSetupFinished(readSetupState(d.probes));
      return { state: "done", detail: "Restarted board, chat" };
    });
    const cap = capturePlain();
    try {
      await setupFinish([], {}, d, a);
      expect(cap.stdout()).toBe("[ok] Setup is finished on this Mac\n[ok] Restarted board, chat\n");
    } finally {
      cap.restore();
    }
    expect(a.order).toEqual(["update", "restart", "herdr"]);
    expect(finishedWhenRestarted).toBe(true);
    expect(a.warnings).toEqual([]);
  });

  test("an update run that settled the owed restart leaves Finish nothing to do", async () => {
    const d = deps();
    oweAppsRestart(d.probes);
    const a = after(async () => {
      updateSetupState(d.probes, ({ appsRestartOwed: _, ...s }) => s);
    });
    await setupFinish([], {}, d, a);
    expect(a.order).toEqual(["update", "herdr"]);
  });

  test("--json: a restart prints nothing past the one envelope", async () => {
    const d = deps();
    oweAppsRestart(d.probes);
    const a = after(undefined, undefined, async () => ({ state: "done", detail: "Restarted board" }));
    const cap = capturePlain();
    try {
      await setupFinish(["--json"], {}, d, a);
      expect(cap.stdout()).toBe("");
    } finally {
      cap.restore();
    }
    expect(d.lines).toHaveLength(1);
  });

  test("an app that did not restart is a caveat with its remedy, and Finish still stands", async () => {
    const d = deps();
    oweAppsRestart(d.probes);
    const a = after(undefined, undefined, async () => ({ state: "partial", detail: "Couldn't restart board", remedy: "Run deck restart board" }));
    await setupFinish(["--json"], {}, d, a);
    expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
    expect(a.warnings).toEqual(["Some apps did not restart: Couldn't restart board. Run deck restart board"]);
    expect(d.lines).toHaveLength(1);
  });

  test("a restart that throws never fails the Finish, and herdr still starts", async () => {
    const d = deps();
    oweAppsRestart(d.probes);
    const a = after(undefined, undefined, async () => {
      throw new Error("deck boom");
    });
    await setupFinish([], {}, d, a);
    expect(isSetupFinished(readSetupState(d.probes))).toBe(true);
    expect(a.warnings).toEqual(["Some apps did not restart: deck boom"]);
    expect(a.order).toEqual(["update", "restart", "herdr"]);
  });
});
